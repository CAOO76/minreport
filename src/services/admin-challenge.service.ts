import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import admin, { db, auth } from '../config/firebase';
import {
    env,
    getCanonicalAdminGatewayPath,
    getCanonicalApiUrl,
    getCanonicalWebUrl,
} from '../config/env';
import { getSecret, resolveSuperAdminPassword } from '../config/secrets';
import { constantTimeEqualStrings } from '../utils/security';
import {
    ensureSuperAdminAccount,
    SUPER_ADMIN_DEFAULT_EMAIL,
    SUPER_ADMIN_UID,
} from './bootstrap.service';
import { EmailService } from './EmailService';
import { computeShortTtlTimestamp, toEpochMillis } from '../core/retention-policy';

export interface AdminChallengeRecord {
    id: string;
    clientTokenHash: string;
    emailTokenHash: string;
    otpHash: string;
    status: 'PENDING_EMAIL' | 'EMAIL_CONFIRMED' | 'OTP_VERIFIED' | 'COMPLETED' | 'REVOKED';
    attemptsRemaining: number;
    ip: string;
    userAgent: string;
    createdAt: number;
    expiresAt: number;
    ttlExpiresAt?: FirebaseFirestore.Timestamp;
    confirmedAt?: number;
    verifiedAt?: number;
    stepTokenHash?: string;
}

export interface AdminCredentialsMeta {
    passwordHash: string;
    salt: string;
    passwordRotatedAt: number;
    rotationDays: number;
    lastWarningEmailAt?: number;
}

const CHALLENGE_COLLECTION = 'admin_challenges';
const META_COLLECTION = 'system_admin_meta';
const CREDENTIALS_DOC = 'credentials';
const ROTATION_DAYS = 30;
const TTL_MS = 600 * 1000; // 10 minutos (600s)

const sha256 = (data: string): string => {
    return crypto.createHash('sha256').update(data).digest('hex');
};

const hashPassword = (password: string, salt: string): string => {
    return crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
};

export const resolveSuperAdminEmail = (): string =>
    (process.env.SUPER_ADMIN_EMAIL || env.SUPER_ADMIN_EMAIL || SUPER_ADMIN_DEFAULT_EMAIL)
        .trim()
        .toLowerCase();

/**
 * Resuelve el correo de notificación OOB para 2º ADMIN con respaldo determinista a SUPER_ADMIN_EMAIL.
 */
const resolveAdminNotificationEmail = (): string =>
    (
        process.env.ADMIN_NOTIFICATION_EMAIL ||
        env.ADMIN_NOTIFICATION_EMAIL ||
        resolveSuperAdminEmail()
    )
        .trim()
        .toLowerCase();

/**
 * Servicio Soberano para la Pasarela Secreta 2º ADMIN MINREPORT (Zero-Trust & Out-of-Band Challenge)
 */
export class AdminChallengeService {
    private static async resolveFirebaseAuthApiKey(): Promise<string> {
        const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
        return (
            process.env.FIREBASE_API_KEY ||
            env.FIREBASE_API_KEY ||
            process.env.VITE_FIREBASE_API_KEY ||
            (await getSecret('FIREBASE_API_KEY')) ||
            (emulatorHost ? 'fake-api-key' : '')
        ).trim();
    }

    /**
     * Valida la contraseña real almacenada en Firebase Auth / Identity Toolkit (emulador o producción)
     * en modo fail-closed cuando el hash local de rotación o el env var difieren.
     */
    private static async verifyPasswordViaFirebaseAuth(
        email: string,
        password: string
    ): Promise<{ valid: boolean; uid?: string }> {
        try {
            const apiKey = await this.resolveFirebaseAuthApiKey();
            if (!apiKey) {
                return { valid: false };
            }
            const cleanEmail = email.trim().toLowerCase();
            const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
            const signInUrl = emulatorHost
                ? `http://${emulatorHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`
                : `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`;

            const resp = await fetch(signInUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    email: cleanEmail,
                    password,
                    returnSecureToken: true,
                }),
            });

            if (!resp.ok) {
                return { valid: false };
            }

            const data: any = await resp.json().catch(() => null);
            const idToken = typeof data?.idToken === 'string' ? data.idToken.trim() : '';
            const returnedUid = typeof data?.localId === 'string' ? data.localId.trim() : '';
            const returnedEmail = typeof data?.email === 'string' ? data.email.trim().toLowerCase() : '';

            if (!idToken || !returnedUid || returnedEmail !== cleanEmail) {
                return { valid: false };
            }

            return { valid: true, uid: returnedUid };
        } catch {
            return { valid: false };
        }
    }

    /**
     * Asegura que exista el registro de credenciales con política de rotación de 30 días.
     * Nunca utiliza contraseñas maestras literales hardcodeadas en el código fuente.
     */
    static async ensureCredentialsMeta(): Promise<AdminCredentialsMeta | null> {
        const docRef = db.collection(META_COLLECTION).doc(CREDENTIALS_DOC);
        const snapshot = await docRef.get();

        if (snapshot.exists) {
            return snapshot.data() as AdminCredentialsMeta;
        }

        const configuredAdminPassword = (await resolveSuperAdminPassword())?.trim() || '';
        if (!configuredAdminPassword) {
            return null;
        }

        const salt = crypto.randomBytes(16).toString('hex');
        const passwordHash = hashPassword(configuredAdminPassword, salt);

        const initialMeta: AdminCredentialsMeta = {
            passwordHash,
            salt,
            passwordRotatedAt: Date.now(),
            rotationDays: ROTATION_DAYS,
        };

        await docRef.set(initialMeta);
        console.log('[ADMIN-CHALLENGE] Metadatos de rotación de credenciales 2º ADMIN inicializados (30 días de vigencia).');
        return initialMeta;
    }

    /**
     * Paso 1: Inicializa un reto efímero al presionar el Isotipo en la pasarela secreta ADMIN.
     */
    static async initChallenge(
        ip: string,
        userAgent: string
    ): Promise<{ challengeId: string; clientToken: string; expiresAt: number }> {
        await this.ensureCredentialsMeta();

        const challengeId = crypto.randomUUID();
        const clientToken = crypto.randomBytes(24).toString('hex');
        const emailToken = crypto.randomBytes(32).toString('hex');

        const otpNumber = crypto.randomInt(100000, 1000000);
        const otp = otpNumber.toString();
        const otpHash = sha256(otp);

        const createdAt = Date.now();
        const expiresAt = createdAt + TTL_MS;

        const record: AdminChallengeRecord = {
            id: challengeId,
            clientTokenHash: sha256(clientToken),
            emailTokenHash: sha256(emailToken),
            otpHash,
            status: 'PENDING_EMAIL',
            attemptsRemaining: 3,
            ip: ip || '127.0.0.1',
            userAgent: userAgent || 'Desconocido',
            createdAt,
            expiresAt,
            ttlExpiresAt: computeShortTtlTimestamp(TTL_MS, createdAt),
        };

        await db.collection(CHALLENGE_COLLECTION).doc(challengeId).set(record);

        const apiBase = getCanonicalApiUrl();
        const confirmLinkLocal = `${apiBase}/api/admin/auth/challenge/confirm?cid=${challengeId}&token=${emailToken}`;

        if (env.NODE_ENV !== 'production') {
            console.log(`[ADMIN-CHALLENGE] Solicitud creada [${challengeId}]. OTP Dinámico: [${otp}]`);
            console.log(`[ADMIN-CHALLENGE] Enlace de Confirmación: ${confirmLinkLocal}`);
        } else {
            console.log(`[ADMIN-CHALLENGE] Solicitud OOB creada [${challengeId}].`);
        }

        let logoAttachment: any = null;
        try {
            const logoPath = path.join(process.cwd(), 'web/public/branding/master_logotype.png');
            if (fs.existsSync(logoPath)) {
                logoAttachment = {
                    filename: 'master_logotype.png',
                    content: fs.readFileSync(logoPath).toString('base64'),
                    content_type: 'image/png',
                    contentType: 'image/png',
                    contentId: 'minreport-logo',
                    content_id: 'minreport-logo',
                };
            }
        } catch {
            // Continuar sin logo inline si no está disponible en el contenedor
        }

        const buildEmailHtml = (otpDisplay: string) => `
            <div style="font-family: 'Atkinson Hyperlegible Next', system-ui, sans-serif; padding: 21px 0; max-width: 480px; background: transparent;">
                <div style="margin-bottom: 21px;">
                    <img src="cid:minreport-logo" alt="MINREPORT" height="22" width="197" style="height: 22px; width: 197px; border: 0; outline: none; display: block;" />
                </div>
                <div style="font-family: 'Atkinson Hyperlegible Mono', monospace; font-size: 11px; letter-spacing: 0.15em; color: #C68346; text-transform: uppercase; font-weight: 700; margin-bottom: 8px;">
                    MINREPORT // ADMIN
                </div>
                <div style="font-family: 'Atkinson Hyperlegible Mono', monospace; font-size: 42px; font-weight: 700; letter-spacing: 0.25em; font-variant-numeric: tabular-nums; color: #0F172A; margin: 13px 0;">
                    ${otpDisplay}
                </div>
                <div style="font-family: 'Atkinson Hyperlegible Mono', monospace; font-size: 13px; color: #475569; margin-top: 13px;">
                    600s (10 min) // ${new Date().toISOString()}
                </div>
            </div>
        `;

        const targetEmail = resolveAdminNotificationEmail();

        try {
            await EmailService.sendEmail({
                from: 'MINREPORT Admin Gateway <no-reply@minreport.com>',
                to: targetEmail,
                subject: `MINREPORT // ADMIN // ${otp}`,
                html: buildEmailHtml(otp),
                attachments: logoAttachment ? [logoAttachment] : undefined,
                redactSensitiveOtp: true,
            });
        } catch (emailErr: any) {
            console.warn('[ADMIN-CHALLENGE] Aviso de despacho de email:', emailErr?.message || emailErr);
            try {
                await db.collection('system_emails').add({
                    to: targetEmail,
                    subject: '[RESPALDO ADMIN] Solicitud de acceso 2º ADMIN',
                    body: buildEmailHtml('[OTP_REDACTED]'),
                    challengeId,
                    otp: '[OTP_REDACTED]',
                    otpHash,
                    createdAt: admin.firestore.FieldValue.serverTimestamp(),
                });
            } catch { }
        }

        return {
            challengeId,
            clientToken,
            expiresAt,
        };
    }

    /**
     * Paso 2: Confirma el acceso desde el enlace en el email y redirige estrictamente a la ruta secreta canónica.
     */
    static async confirmChallenge(
        challengeId: string,
        token: string
    ): Promise<{ success: boolean; redirectUrl?: string; html?: string; status: number }> {
        const webBase = getCanonicalWebUrl();
        const adminPath = getCanonicalAdminGatewayPath();

        if (!challengeId || !token) {
            return {
                success: false,
                status: 302,
                redirectUrl: `${webBase}${adminPath}?error=${encodeURIComponent('Parámetros de confirmación incompletos.')}`,
            };
        }

        const docRef = db.collection(CHALLENGE_COLLECTION).doc(challengeId);
        const snapshot = await docRef.get();

        if (!snapshot.exists) {
            return {
                success: false,
                status: 302,
                redirectUrl: `${webBase}${adminPath}?error=${encodeURIComponent('Sesión efímera no encontrada o ya expirada.')}`,
            };
        }

        const record = snapshot.data() as AdminChallengeRecord;

        if (Date.now() > toEpochMillis(record.expiresAt)) {
            await docRef.update({ status: 'REVOKED' });
            return {
                success: false,
                status: 302,
                redirectUrl: `${webBase}${adminPath}?error=${encodeURIComponent('El enlace de confirmación ha caducado (600s / 10 min). Inicie una nueva solicitud.')}`,
            };
        }

        if (record.status === 'REVOKED') {
            return {
                success: false,
                status: 302,
                redirectUrl: `${webBase}${adminPath}?error=${encodeURIComponent('La sesión ha sido revocada por exceso de intentos o cancelación.')}`,
            };
        }

        if (!constantTimeEqualStrings(sha256(token), record.emailTokenHash)) {
            return {
                success: false,
                status: 302,
                redirectUrl: `${webBase}${adminPath}?error=${encodeURIComponent('Token de confirmación inválido.')}`,
            };
        }

        if (record.status === 'PENDING_EMAIL') {
            await docRef.update({
                status: 'EMAIL_CONFIRMED',
                confirmedAt: Date.now(),
            });
        }

        return {
            success: true,
            status: 302,
            redirectUrl: `${webBase}${adminPath}?cid=${encodeURIComponent(challengeId)}`,
        };
    }

    /**
     * Consulta silenciosa de estado por parte de la pasarela (sin exponer OTP).
     */
    static async getChallengeStatus(
        challengeId: string,
        clientToken: string
    ): Promise<{ status: string; attemptsRemaining: number }> {
        const docRef = db.collection(CHALLENGE_COLLECTION).doc(challengeId);
        const snapshot = await docRef.get();

        if (!snapshot.exists) {
            return { status: 'REVOKED', attemptsRemaining: 0 };
        }

        const record = snapshot.data() as AdminChallengeRecord;

        if (!constantTimeEqualStrings(sha256(clientToken), record.clientTokenHash)) {
            return { status: 'REVOKED', attemptsRemaining: 0 };
        }

        if (Date.now() > toEpochMillis(record.expiresAt) && record.status !== 'COMPLETED') {
            await docRef.update({ status: 'REVOKED' });
            return { status: 'REVOKED', attemptsRemaining: 0 };
        }

        return {
            status: record.status,
            attemptsRemaining: record.attemptsRemaining,
        };
    }

    /**
     * Paso 3: Validación del OTP de 6 dígitos ingresado físicamente en la pasarela.
     */
    static async verifyOtp(
        challengeId: string,
        clientToken: string,
        inputOtp: string
    ): Promise<{ success: boolean; stepToken?: string; error?: string; attemptsRemaining?: number }> {
        const docRef = db.collection(CHALLENGE_COLLECTION).doc(challengeId);
        const snapshot = await docRef.get();

        if (!snapshot.exists) {
            return { success: false, error: 'Sesión no encontrada' };
        }

        const record = snapshot.data() as AdminChallengeRecord & { otp?: string };

        if (!constantTimeEqualStrings(sha256(clientToken), record.clientTokenHash)) {
            return { success: false, error: 'Cliente no autorizado' };
        }

        if (Date.now() > toEpochMillis(record.expiresAt)) {
            await docRef.update({ status: 'REVOKED' });
            return { success: false, error: 'Sesión expirada' };
        }

        if (record.status !== 'EMAIL_CONFIRMED' && record.status !== 'PENDING_EMAIL') {
            return { success: false, error: 'Sesión no válida o ya utilizada' };
        }

        const cleanOtp = (inputOtp || '').trim();
        const expectedOtpHash = record.otpHash || (record.otp ? sha256(record.otp) : '');

        if (!cleanOtp || !expectedOtpHash || !constantTimeEqualStrings(sha256(cleanOtp), expectedOtpHash)) {
            const nextAttempts = record.attemptsRemaining - 1;
            if (nextAttempts <= 0) {
                await docRef.update({ status: 'REVOKED', attemptsRemaining: 0 });
                return { success: false, error: 'Límite de intentos superado. Sesión autodestruida.', attemptsRemaining: 0 };
            }
            await docRef.update({ attemptsRemaining: nextAttempts });
            return { success: false, error: 'Código dinámico incorrecto', attemptsRemaining: nextAttempts };
        }

        const stepToken = crypto.randomBytes(32).toString('hex');
        await docRef.update({
            status: 'OTP_VERIFIED',
            verifiedAt: Date.now(),
            stepTokenHash: sha256(stepToken),
        });

        return {
            success: true,
            stepToken,
        };
    }

    /**
     * Paso 4: Validación del Usuario 2º ADMIN y chequeo de rotación de clave cada 30 días.
     */
    static async verifyUser(
        challengeId: string,
        clientToken: string,
        stepToken: string,
        username: string
    ): Promise<{ valid: boolean; requiresPasswordRotation: boolean; daysRemaining: number; error?: string }> {
        const docRef = db.collection(CHALLENGE_COLLECTION).doc(challengeId);
        const snapshot = await docRef.get();

        if (!snapshot.exists) {
            return { valid: false, requiresPasswordRotation: false, daysRemaining: 0, error: 'Sesión no encontrada' };
        }

        const record = snapshot.data() as AdminChallengeRecord;

        if (
            !record.stepTokenHash ||
            !constantTimeEqualStrings(sha256(clientToken), record.clientTokenHash) ||
            !constantTimeEqualStrings(sha256(stepToken), record.stepTokenHash)
        ) {
            return { valid: false, requiresPasswordRotation: false, daysRemaining: 0, error: 'Permisos insuficientes' };
        }

        if (record.status !== 'OTP_VERIFIED') {
            return { valid: false, requiresPasswordRotation: false, daysRemaining: 0, error: 'Fase OTP pendiente' };
        }

        const expectedEmail = resolveSuperAdminEmail();
        const cleanUsername = (username || '').trim().toLowerCase();
        if (cleanUsername !== expectedEmail && cleanUsername !== SUPER_ADMIN_DEFAULT_EMAIL) {
            return { valid: false, requiresPasswordRotation: false, daysRemaining: 0, error: 'Identidad no autorizada' };
        }

        const creds = await this.ensureCredentialsMeta();
        if (!creds) {
            let existsInAuth = false;
            try {
                await auth.getUser(SUPER_ADMIN_UID);
                existsInAuth = true;
            } catch {
                try {
                    await auth.getUserByEmail(expectedEmail);
                    existsInAuth = true;
                } catch {
                    existsInAuth = false;
                }
            }
            if (!existsInAuth) {
                return {
                    valid: false,
                    requiresPasswordRotation: false,
                    daysRemaining: 0,
                    error: 'Credenciales maestras ADMIN no configuradas en Secret Manager / entorno.',
                };
            }
            return {
                valid: true,
                requiresPasswordRotation: false,
                daysRemaining: ROTATION_DAYS,
            };
        }

        const elapsedMs = Date.now() - creds.passwordRotatedAt;
        const maxMs = (creds.rotationDays || ROTATION_DAYS) * 24 * 60 * 60 * 1000;
        const requiresPasswordRotation = elapsedMs >= maxMs;
        const daysRemaining = Math.max(0, Math.ceil((maxMs - elapsedMs) / (24 * 60 * 60 * 1000)));

        return {
            valid: true,
            requiresPasswordRotation,
            daysRemaining,
        };
    }

    /**
     * Paso 5: Autenticación final en tiempo constante y emisión de token/claims `SUPER_ADMIN` (con rotación si venció).
     */
    static async loginFinal(
        challengeId: string,
        clientToken: string,
        stepToken: string,
        username: string,
        password: string,
        newPassword?: string
    ): Promise<{ success: boolean; token?: string; firebaseToken?: string; user?: any; error?: string }> {
        if (!password || !password.trim()) {
            return { success: false, error: 'Clave tradicional no autorizada' };
        }

        const docRef = db.collection(CHALLENGE_COLLECTION).doc(challengeId);
        const snapshot = await docRef.get();

        if (!snapshot.exists) {
            return { success: false, error: 'Sesión no encontrada' };
        }

        const record = snapshot.data() as AdminChallengeRecord;

        if (
            !record.stepTokenHash ||
            !constantTimeEqualStrings(sha256(clientToken), record.clientTokenHash) ||
            !constantTimeEqualStrings(sha256(stepToken), record.stepTokenHash)
        ) {
            return { success: false, error: 'Permisos insuficientes' };
        }

        if (record.status !== 'OTP_VERIFIED') {
            return { success: false, error: 'Fase OTP no completada' };
        }

        const expectedEmail = resolveSuperAdminEmail();
        const cleanUsername = (username || '').trim().toLowerCase();
        if (cleanUsername !== expectedEmail && cleanUsername !== SUPER_ADMIN_DEFAULT_EMAIL) {
            return { success: false, error: 'Identidad no autorizada' };
        }

        const resolveAdminUser = async () => {
            try {
                return await auth.getUser(SUPER_ADMIN_UID);
            } catch {
                try {
                    return await auth.getUserByEmail(expectedEmail);
                } catch {
                    await ensureSuperAdminAccount();
                    return await auth.getUser(SUPER_ADMIN_UID);
                }
            }
        };

        const credsRef = db.collection(META_COLLECTION).doc(CREDENTIALS_DOC);
        const creds = await this.ensureCredentialsMeta();
        const configuredAdminPassword = (await resolveSuperAdminPassword())?.trim() || '';

        const matchesStoredHash = creds
            ? constantTimeEqualStrings(hashPassword(password, creds.salt), creds.passwordHash)
            : false;

        const matchesEnvPassword = configuredAdminPassword
            ? constantTimeEqualStrings(password, configuredAdminPassword) ||
              constantTimeEqualStrings(password.trim(), configuredAdminPassword)
            : false;

        let userRecord: Awaited<ReturnType<typeof auth.getUser>> | undefined;
        let matchesFirebasePassword = false;

        if (!matchesStoredHash && !matchesEnvPassword) {
            const fbCheck = await this.verifyPasswordViaFirebaseAuth(expectedEmail, password);
            if (fbCheck.valid && fbCheck.uid) {
                userRecord = await resolveAdminUser();
                if (
                    fbCheck.uid === userRecord.uid ||
                    String(userRecord.email || '').trim().toLowerCase() === expectedEmail
                ) {
                    matchesFirebasePassword = true;
                }
            }
        }

        if (!matchesStoredHash && !matchesEnvPassword && !matchesFirebasePassword) {
            return { success: false, error: 'Clave tradicional no autorizada' };
        }

        let effectiveCreds = creds;
        if (!matchesStoredHash && (matchesEnvPassword || matchesFirebasePassword)) {
            const cleanPass = matchesEnvPassword ? password.trim() : password;
            const newSalt = crypto.randomBytes(16).toString('hex');
            const newHash = hashPassword(cleanPass, newSalt);
            effectiveCreds = {
                passwordHash: newHash,
                salt: newSalt,
                passwordRotatedAt: creds?.passwordRotatedAt ?? Date.now(),
                rotationDays: creds?.rotationDays || ROTATION_DAYS,
            };
            await credsRef.set(effectiveCreds, { merge: true }).catch(() => {});
        }
        const elapsedMs = effectiveCreds ? Date.now() - effectiveCreds.passwordRotatedAt : 0;
        const maxMs = (effectiveCreds?.rotationDays || ROTATION_DAYS) * 24 * 60 * 60 * 1000;
        const isExpired = elapsedMs >= maxMs;

        if (isExpired || (newPassword && newPassword.trim().length >= 8)) {
            if (!newPassword || newPassword.trim().length < 8) {
                return {
                    success: false,
                    error: 'La clave ha expirado. Se requiere ingresar una nueva clave de al menos 8 caracteres.',
                };
            }

            const cleanNewPassword = newPassword.trim();
            if (constantTimeEqualStrings(cleanNewPassword, password.trim())) {
                return { success: false, error: 'La nueva clave debe ser diferente a la anterior.' };
            }

            userRecord = await resolveAdminUser();

            const newSalt = crypto.randomBytes(16).toString('hex');
            const newHash = hashPassword(cleanNewPassword, newSalt);

            await credsRef.set(
                {
                    passwordHash: newHash,
                    salt: newSalt,
                    passwordRotatedAt: Date.now(),
                    rotationDays: ROTATION_DAYS,
                },
                { merge: true }
            );

            try {
                await auth.updateUser(userRecord.uid, { password: cleanNewPassword });
                console.log('[ADMIN-CHALLENGE] Clave 2º ADMIN actualizada en Firebase Auth.');
            } catch (authErr) {
                console.warn('[ADMIN-CHALLENGE] Aviso actualizando Firebase Auth password:', authErr);
            }

            try {
                const targetEmail = resolveAdminNotificationEmail();
                await EmailService.sendEmail({
                    from: 'MINREPORT Security <security@minreport.com>',
                    to: targetEmail,
                    subject: '[SEGURIDAD] Rotación de Clave Maestra ADMIN Confirmada',
                    html: `
                        <div style="background-color: #000000; color: #F3F4F6; font-family: 'Atkinson Hyperlegible Next', system-ui, sans-serif; padding: 34px; border: 1px solid #12151C;">
                            <h2 style="color: #C68346; margin-top: 0;">ROTACIÓN DE CLAVE 2º ADMIN CONFIRMADA</h2>
                            <p style="color: #8A93A6;">La clave de acceso para ${expectedEmail} ha sido renovada exitosamente.</p>
                            <p style="color: #8A93A6;">Próxima rotación obligatoria programada para dentro de ${ROTATION_DAYS} días.</p>
                            <p style="color: #5A6072; font-family: 'Atkinson Hyperlegible Mono', monospace; font-size: 11px;">Fecha: ${new Date().toISOString()}</p>
                        </div>
                    `,
                });
            } catch { }
        }

        if (!userRecord) {
            userRecord = await resolveAdminUser();
        }

        const uid = userRecord.uid;
        const mfaOtpAt = Math.floor(Date.now() / 1000);
        const adminClaims = {
            role: 'SUPER_ADMIN',
            accountTier: 2,
            classification: 'admin',
            admin: true,
            mfaOtpAt,
        };

        await auth.setCustomUserClaims(uid, adminClaims);
        await db.collection('users').doc(uid).set(
            {
                uid,
                email: expectedEmail,
                displayName: 'MINREPORT ADMIN',
                role: 'SUPER_ADMIN',
                accountTier: 2,
                classification: 'admin',
                status: 'ACTIVE',
                lastMfaOtpAt: mfaOtpAt,
                isMfaVerified: true,
                updatedAt: Date.now(),
            },
            { merge: true }
        );

        const customToken = await auth.createCustomToken(uid, adminClaims);

        let idToken = customToken;
        const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
        const resolvedApiKey = await this.resolveFirebaseAuthApiKey();
        const apiKey = resolvedApiKey || 'fake-api-key';
        const exchangeUrl = emulatorHost
            ? `http://${emulatorHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${apiKey}`
            : `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${apiKey}`;

        try {
            const exchangeResp = await fetch(exchangeUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: customToken, returnSecureToken: true }),
            });
            if (exchangeResp.ok) {
                const data: any = await exchangeResp.json();
                idToken = data.idToken || customToken;
            }
        } catch (e) {
            console.warn('[ADMIN-CHALLENGE] Token exchange warning:', e);
        }

        await docRef.update({ status: 'COMPLETED' });

        return {
            success: true,
            token: idToken,
            firebaseToken: customToken,
            user: {
                uid,
                email: expectedEmail,
                role: 'SUPER_ADMIN',
                accountTier: 2,
                classification: 'admin',
                admin: true,
            },
        };
    }
}
