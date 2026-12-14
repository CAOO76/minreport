import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';

process.env.MOCK_EMAILS = 'true';
process.env.SUPER_ADMIN_EMAIL ||= 'admin@minreport.com';
process.env.SUPER_ADMIN_PASSWORD ||= 'TestSuperAdminPassword!2026';

import { auth, db } from '../../config/firebase';
import { getCanonicalAdminGatewayPath, DEFAULT_ADMIN_GATEWAY_PATH } from '../../config/env';
import {
    adminLogin,
    confirmAdminChallenge,
    getAdminChallengeStatus,
    initAdminChallenge,
    loginAdminChallengeFinal,
    verifyAdminChallengeOtp,
    verifyAdminChallengeUser,
} from '../../api/admin.controller';
import {
    lookupAccessIdentity,
    requestAccessPasswordReset,
    sendAccessEmailOtp,
    submitAccessOrgApplication,
    verifyAccessEmailOtp,
} from '../../api/access.controller';
import { EmailService } from '../../services/EmailService';

function createMockRes() {
    const resState: {
        statusCode: number;
        body: any;
        headers: Record<string, string>;
        redirectLocation?: string;
    } = {
        statusCode: 200,
        body: undefined,
        headers: {},
    };
    const res: Partial<Response> = {
        status(code: number) {
            resState.statusCode = code;
            return this as Response;
        },
        json(payload: any) {
            resState.body = payload;
            return this as Response;
        },
        send(payload: any) {
            resState.body = payload;
            return this as Response;
        },
        redirect(statusOrUrl: any, maybeUrl?: any) {
            if (typeof statusOrUrl === 'number') {
                resState.statusCode = statusOrUrl;
                resState.redirectLocation = String(maybeUrl || '');
            } else {
                resState.statusCode = 302;
                resState.redirectLocation = String(statusOrUrl);
            }
        },
        setHeader(k: string, v: any) {
            resState.headers[k.toLowerCase()] = String(v);
            return this as Response;
        },
    };
    return { res: res as Response, state: resState };
}

async function runTests(): Promise<void> {
    const repoRoot = path.resolve(__dirname, '../../..');

    // 1. Validacion de ruta secreta configurable (bloquea rutas publicas obvias)
    const prevGatewayPath = process.env.ADMIN_GATEWAY_PATH;
    try {
        delete process.env.ADMIN_GATEWAY_PATH;
        assert.equal(getCanonicalAdminGatewayPath(), DEFAULT_ADMIN_GATEWAY_PATH);

        for (const publicPath of ['/admin', '/access', '/login', '/', '/dev', '/pilot', '/dashboard']) {
            process.env.ADMIN_GATEWAY_PATH = publicPath;
            assert.equal(
                getCanonicalAdminGatewayPath(),
                DEFAULT_ADMIN_GATEWAY_PATH,
                `La ruta pública ${publicPath} no debe ser aceptada como pasarela ADMIN`
            );
        }

        process.env.ADMIN_GATEWAY_PATH = 'sec-vault-cl-994/';
        assert.equal(getCanonicalAdminGatewayPath(), '/sec-vault-cl-994');
    } finally {
        if (prevGatewayPath === undefined) delete process.env.ADMIN_GATEWAY_PATH;
        else process.env.ADMIN_GATEWAY_PATH = prevGatewayPath;
    }

    // 2. Bypass POST /api/admin/login debe estar completamente deshabilitado (403)
    {
        const { res, state } = createMockRes();
        await adminLogin(
            { body: { email: 'admin@minreport.com', password: process.env.SUPER_ADMIN_PASSWORD } } as Request,
            res
        );
        assert.equal(state.statusCode, 403, 'POST /api/admin/login debe retornar 403 siempre');
    }

    // 3. Portales publicos (/api/auth/access/*) deben rechazar silenciosamente cualquier *@minreport.com con 403 sin pistas
    for (const reservedEmail of [
        'admin@minreport.com',
        'dev@minreport.com',
        'usuario@minreport.com',
        'ops@sub.minreport.com',
    ]) {
        const { res, state } = createMockRes();
        await lookupAccessIdentity(
            { body: { email: reservedEmail }, headers: {}, ip: '127.0.0.1' } as unknown as Request,
            res
        );
        assert.equal(state.statusCode, 403, `${reservedEmail} debe ser bloqueado`);
        assert.equal(state.body?.code, 'RESERVED_DOMAIN_SILENT_BLOCK');
        assert.equal(state.body?.error, undefined, 'No debe emitir mensajes ni pistas en /lookup');
    }
    {
        const { res, state } = createMockRes();
        await sendAccessEmailOtp(
            { user: { uid: 'super-admin-uid', email: 'cualquiera@minreport.com', role: 'SUPER_ADMIN', admin: true } } as any,
            res
        );
        assert.equal(state.statusCode, 403);
        assert.equal(state.body?.code, 'RESERVED_DOMAIN_SILENT_BLOCK');
        assert.equal(state.body?.error, undefined);
    }
    {
        const { res, state } = createMockRes();
        await verifyAccessEmailOtp(
            {
                user: { uid: 'super-admin-uid', email: 'cualquiera@minreport.com', role: 'SUPER_ADMIN', admin: true },
                body: { code: '123456' },
            } as any,
            res
        );
        assert.equal(state.statusCode, 403);
        assert.equal(state.body?.code, 'RESERVED_DOMAIN_SILENT_BLOCK');
        assert.equal(state.body?.error, undefined);
    }
    {
        const { res, state } = createMockRes();
        await requestAccessPasswordReset(
            { body: { email: 'admin@minreport.com' }, headers: {}, ip: '127.0.0.1' } as unknown as Request,
            res
        );
        assert.equal(state.statusCode, 403);
        assert.equal(state.body?.code, 'RESERVED_DOMAIN_SILENT_BLOCK');
        assert.equal(state.body?.error, undefined);
    }
    {
        const { res, state } = createMockRes();
        await submitAccessOrgApplication(
            {
                body: {
                    segment: 'B2B',
                    countryCode: 'CL',
                    businessName: 'Minera Test SpA',
                    companyTaxId: '76.000.000-0',
                    operationalTopology: 'SINGLE_SITE_INTEGRATED',
                    contactPhone: '+56912345678',
                    fullName: 'Test Admin',
                    email: 'otro@minreport.com',
                    password: 'PasswordSegura123!',
                    acceptPrivacyPolicy: true,
                    acceptDpaArt15Bis: true,
                },
                headers: {},
                ip: '127.0.0.1',
            } as unknown as Request,
            res
        );
        assert.equal(state.statusCode, 403);
        assert.equal(state.body?.code, 'RESERVED_DOMAIN_SILENT_BLOCK');
        assert.equal(state.body?.error, undefined);
    }

    // 4. Flujo completo OOB de 5 fases + rotacion obligatoria 30d en AdminChallengeService (hermetico en memoria)
    const collections = new Map<string, Map<string, any>>();
    const getCol = (name: string) => {
        if (!collections.has(name)) collections.set(name, new Map<string, any>());
        return collections.get(name)!;
    };
    const authUsers = new Map<string, any>();
    const capturedEmails: Array<{ to: string; subject: string; html: string }> = [];

    const origCollection = db.collection.bind(db);
    const origGetUser = auth.getUser.bind(auth);
    const origGetUserByEmail = auth.getUserByEmail.bind(auth);
    const origCreateUser = auth.createUser.bind(auth);
    const origUpdateUser = auth.updateUser.bind(auth);
    const origSetClaims = auth.setCustomUserClaims.bind(auth);
    const origCreateCustomToken = auth.createCustomToken.bind(auth);
    const origSendEmail = EmailService.sendEmail;
    const origFetch = globalThis.fetch;

    try {
        (db as any).collection = (name: string) => {
            const store = getCol(name);
            return {
                doc(id: string) {
                    return {
                        id,
                        async get() {
                            const data = store.get(id);
                            return { exists: Boolean(data), id, data: () => (data ? { ...data } : undefined) };
                        },
                        async set(data: any, opts?: { merge?: boolean }) {
                            if (opts?.merge && store.has(id)) {
                                store.set(id, { ...store.get(id), ...data });
                            } else {
                                store.set(id, { ...data });
                            }
                        },
                        async update(patch: any) {
                            const prev = store.get(id) || {};
                            store.set(id, { ...prev, ...patch });
                        },
                    };
                },
                async add(data: any) {
                    const id = `auto-${store.size + 1}`;
                    store.set(id, { ...data });
                    return { id };
                },
            };
        };

        (auth as any).getUser = async (uid: string) => {
            const u = authUsers.get(uid);
            if (!u) {
                const err: any = new Error('User not found');
                err.code = 'auth/user-not-found';
                throw err;
            }
            return u;
        };
        (auth as any).getUserByEmail = async (email: string) => {
            for (const u of authUsers.values()) {
                if (u.email === email.toLowerCase()) return u;
            }
            const err: any = new Error('User not found');
            err.code = 'auth/user-not-found';
            throw err;
        };
        (auth as any).createUser = async (params: any) => {
            const rec = { ...params, uid: params.uid || 'super-admin-uid' };
            authUsers.set(rec.uid, rec);
            return rec;
        };
        (auth as any).updateUser = async (uid: string, patch: any) => {
            const existing = authUsers.get(uid);
            if (!existing) throw new Error('auth/user-not-found');
            authUsers.set(uid, { ...existing, ...patch });
            return authUsers.get(uid);
        };
        (auth as any).setCustomUserClaims = async (uid: string, claims: any) => {
            const existing = authUsers.get(uid) || { uid };
            authUsers.set(uid, { ...existing, customClaims: claims });
        };
        (auth as any).createCustomToken = async (uid: string) => `custom-tok-${uid}`;
        (EmailService as any).sendEmail = async (opts: any) => {
            capturedEmails.push({
                to: String(opts.to),
                subject: String(opts.subject),
                html: String(opts.html),
            });
            return { id: 'mock-email-id' };
        };
        const firebaseOnlyAdminPassword = 'FirebaseExistingAdminKey!2026';
        globalThis.fetch = (async (input: any, init?: any) => {
            const url = String(input || '');
            if (url.includes('accounts:signInWithPassword')) {
                const payload = init?.body ? JSON.parse(String(init.body)) : {};
                if (
                    String(payload.email || '').toLowerCase() === 'admin@minreport.com' &&
                    payload.password === firebaseOnlyAdminPassword
                ) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            idToken: 'fb-pass-id-token',
                            email: 'admin@minreport.com',
                            localId: 'super-admin-uid',
                        }),
                    };
                }
                return {
                    ok: false,
                    status: 400,
                    json: async () => ({ error: { message: 'INVALID_PASSWORD' } }),
                };
            }
            if (url.includes('accounts:signInWithCustomToken')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ idToken: 'mock-admin-id-token' }),
                };
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({ idToken: 'mock-admin-id-token' }),
            };
        }) as any;

        // Paso 1: initChallenge
        const initMock = createMockRes();
        await initAdminChallenge({ headers: { 'user-agent': 'UnitTestAgent' }, ip: '127.0.0.1' } as any, initMock.res);
        assert.equal(initMock.state.statusCode, 200);
        const { challengeId, clientToken } = initMock.state.body;
        assert.ok(challengeId && clientToken);
        assert.equal(capturedEmails.length, 1);
        assert.equal(capturedEmails[0].to, 'admin@minreport.com');
        const otpMatch = /MINREPORT \/\/ ADMIN \/\/ (\d{6})/.exec(capturedEmails[0].subject);
        assert.ok(otpMatch, 'El asunto debe contener el código OTP de 6 dígitos');
        const issuedOtp = otpMatch[1];

        // Status check validado por clientToken
        const statusBad = createMockRes();
        await getAdminChallengeStatus({ params: { id: challengeId }, query: { clientToken: 'wrong-client-tok' } } as any, statusBad.res);
        assert.equal(statusBad.state.body.status, 'REVOKED');

        const statusOk = createMockRes();
        await getAdminChallengeStatus({ params: { id: challengeId }, query: { clientToken } } as any, statusOk.res);
        assert.equal(statusOk.state.body.status, 'PENDING_EMAIL');

        // Confirm link redirige a la ruta secreta (nunca a /admin ni /access)
        const confirmFail = createMockRes();
        await confirmAdminChallenge({ query: { cid: challengeId, token: 'invalid-tok' } } as any, confirmFail.res);
        assert.equal(confirmFail.state.statusCode, 302);
        assert.ok(confirmFail.state.redirectLocation?.includes('/mr-admin-vault?error='));

        // Paso 3: OTP invalido decrementa intentos, valido entrega stepToken
        const wrongOtpRes = createMockRes();
        await verifyAdminChallengeOtp(
            { body: { challengeId, clientToken, otp: issuedOtp === '000000' ? '111111' : '000000' } } as Request,
            wrongOtpRes.res
        );
        assert.equal(wrongOtpRes.state.statusCode, 401);
        assert.equal(wrongOtpRes.state.body.attemptsRemaining, 2);

        const okOtpRes = createMockRes();
        await verifyAdminChallengeOtp({ body: { challengeId, clientToken, otp: issuedOtp } } as Request, okOtpRes.res);
        assert.equal(okOtpRes.state.statusCode, 200);
        const stepToken = okOtpRes.state.body.stepToken;
        assert.ok(stepToken);

        // Paso 4: verifyUser rechaza B2B/DEV y acepta admin@minreport.com
        const wrongUserRes = createMockRes();
        await verifyAdminChallengeUser(
            { body: { challengeId, clientToken, stepToken, username: 'dev@minreport.com' } } as Request,
            wrongUserRes.res
        );
        assert.equal(wrongUserRes.state.statusCode, 401);

        // Simular expiracion >= 30 dias para validar rotacion obligatoria
        const creds = getCol('system_admin_meta').get('credentials');
        assert.ok(creds);
        creds.passwordRotatedAt = Date.now() - 35 * 86_400_000;

        const okUserRes = createMockRes();
        await verifyAdminChallengeUser(
            { body: { challengeId, clientToken, stepToken, username: 'admin@minreport.com' } } as Request,
            okUserRes.res
        );
        assert.equal(okUserRes.state.statusCode, 200);
        assert.equal(okUserRes.state.body.requiresPasswordRotation, true);

        // Paso 5: loginFinal exige newPassword por expiracion, provisiona Auth en frio y emite token + claims SUPER_ADMIN
        const noRotationRes = createMockRes();
        await loginAdminChallengeFinal(
            {
                body: {
                    challengeId,
                    clientToken,
                    stepToken,
                    username: 'admin@minreport.com',
                    password: process.env.SUPER_ADMIN_PASSWORD,
                },
                headers: {},
                ip: '127.0.0.1',
            } as any,
            noRotationRes.res
        );
        assert.equal(noRotationRes.state.statusCode, 401);

        const rotatedLoginRes = createMockRes();
        await loginAdminChallengeFinal(
            {
                body: {
                    challengeId,
                    clientToken,
                    stepToken,
                    username: 'admin@minreport.com',
                    password: process.env.SUPER_ADMIN_PASSWORD,
                    newPassword: 'NewSuperAdminKey!2026',
                },
                headers: {},
                ip: '127.0.0.1',
            } as any,
            rotatedLoginRes.res
        );
        assert.equal(rotatedLoginRes.state.statusCode, 200, `loginFinal falló: ${JSON.stringify(rotatedLoginRes.state.body)}`);
        assert.equal(rotatedLoginRes.state.body.success, true);
        assert.equal(rotatedLoginRes.state.body.token, 'mock-admin-id-token');
        assert.equal(rotatedLoginRes.state.body.user?.role, 'SUPER_ADMIN');
        assert.equal(authUsers.get('super-admin-uid')?.customClaims?.admin, true);
        assert.equal(getCol('admin_challenges').get(challengeId)?.status, 'COMPLETED');

        // 4b. Contraseña incorrecta es rechazada (401), y clave real en Firebase Auth autentica y sincroniza hash
        const prevCredsSnapshot = { ...getCol('system_admin_meta').get('credentials') };
        const initFbMock = createMockRes();
        await initAdminChallenge({ headers: { 'user-agent': 'UnitTestAgent' }, ip: '127.0.0.1' } as any, initFbMock.res);
        assert.equal(initFbMock.state.statusCode, 200);
        const fbCid = initFbMock.state.body.challengeId;
        const fbClientTok = initFbMock.state.body.clientToken;
        const fbOtpMatch = /MINREPORT \/\/ ADMIN \/\/ (\d{6})/.exec(capturedEmails[capturedEmails.length - 1].subject);
        assert.ok(fbOtpMatch);

        const fbOtpRes = createMockRes();
        await verifyAdminChallengeOtp(
            { body: { challengeId: fbCid, clientToken: fbClientTok, otp: fbOtpMatch[1] } } as Request,
            fbOtpRes.res
        );
        assert.equal(fbOtpRes.state.statusCode, 200);
        const fbStepTok = fbOtpRes.state.body.stepToken;

        const wrongPassRes = createMockRes();
        await loginAdminChallengeFinal(
            {
                body: {
                    challengeId: fbCid,
                    clientToken: fbClientTok,
                    stepToken: fbStepTok,
                    username: 'admin@minreport.com',
                    password: 'CompletelyWrongPassword!999',
                },
                headers: {},
                ip: '127.0.0.1',
            } as any,
            wrongPassRes.res
        );
        assert.equal(wrongPassRes.state.statusCode, 401, 'Clave incorrecta debe ser rechazada con 401');

        const fbPassLoginRes = createMockRes();
        await loginAdminChallengeFinal(
            {
                body: {
                    challengeId: fbCid,
                    clientToken: fbClientTok,
                    stepToken: fbStepTok,
                    username: 'admin@minreport.com',
                    password: firebaseOnlyAdminPassword,
                },
                headers: {},
                ip: '127.0.0.1',
            } as any,
            fbPassLoginRes.res
        );
        assert.equal(
            fbPassLoginRes.state.statusCode,
            200,
            `loginFinal con clave Firebase Auth falló: ${JSON.stringify(fbPassLoginRes.state.body)}`
        );
        assert.equal(fbPassLoginRes.state.body.success, true);
        assert.equal(fbPassLoginRes.state.body.token, 'mock-admin-id-token');
        assert.equal(fbPassLoginRes.state.body.user?.role, 'SUPER_ADMIN');
        const syncedCreds = getCol('system_admin_meta').get('credentials');
        assert.notEqual(
            syncedCreds?.passwordHash,
            prevCredsSnapshot.passwordHash,
            'El hash PBKDF2 en system_admin_meta/credentials debe sincronizarse con la clave verificada'
        );
        assert.equal(getCol('admin_challenges').get(fbCid)?.status, 'COMPLETED');
    } finally {
        (db as any).collection = origCollection;
        (auth as any).getUser = origGetUser;
        (auth as any).getUserByEmail = origGetUserByEmail;
        (auth as any).createUser = origCreateUser;
        (auth as any).updateUser = origUpdateUser;
        (auth as any).setCustomUserClaims = origSetClaims;
        (auth as any).createCustomToken = origCreateCustomToken;
        (EmailService as any).sendEmail = origSendEmail;
        globalThis.fetch = origFetch;
    }

    // 5. Verificaciones estaticas de superficie publica y TTL
    const indexesJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'firestore.indexes.json'), 'utf8'));
    assert.ok(
        indexesJson.fieldOverrides.some(
            (o: any) => o.collectionGroup === 'admin_challenges' && o.fieldPath === 'ttlExpiresAt' && o.ttl === true
        ),
        'firestore.indexes.json debe definir TTL en admin_challenges.ttlExpiresAt'
    );

    const appSrc = fs.readFileSync(path.join(repoRoot, 'web/src/App.tsx'), 'utf8');
    const clientLayoutSrc = fs.readFileSync(path.join(repoRoot, 'web/src/layouts/ClientLayout.tsx'), 'utf8');
    const adminConsoleSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/pages/admin/SuperAdminConsole.tsx'),
        'utf8'
    );

    assert.equal(appSrc.includes('path="/admin"'), false, 'App.tsx no debe exponer ruta pública /admin');
    assert.equal(appSrc.includes('getAdminGatewayPath()'), true, 'App.tsx debe montar getAdminGatewayPath()');
    assert.equal(clientLayoutSrc.includes('to="/admin"'), false, 'ClientLayout.tsx no debe enlazar /admin');
    assert.equal(adminConsoleSrc.includes('noindex, nofollow'), true, 'SuperAdminConsole debe fijar noindex, nofollow');
    assert.equal(adminConsoleSrc.includes('AdminGatewayAuthGate'), true, 'SuperAdminConsole debe usar AdminGatewayAuthGate');
    assert.equal(adminConsoleSrc.includes('<Navigate to="/access"'), false, 'SuperAdminConsole jamás debe redirigir a /access');

    const accessPageSrc = fs.readFileSync(path.join(repoRoot, 'web/src/pages/AccessPage.tsx'), 'utf8');
    const mobileLoginSrc = fs.readFileSync(path.join(repoRoot, 'web/src/pages/mobile/MobileLogin.tsx'), 'utf8');
    assert.equal(accessPageSrc.includes('RESERVED_MINREPORT_DOMAIN_REGEX'), true);
    assert.equal(accessPageSrc.includes('err_restricted_portal_identity'), false, 'AccessPage no debe emitir advertencia visible');
    assert.equal(accessPageSrc.includes('err_dev_root_only'), false, 'AccessPage no debe emitir pistas DEV');
    assert.equal(mobileLoginSrc.includes('RESERVED_MINREPORT_DOMAIN_REGEX'), true);
    assert.equal(mobileLoginSrc.includes('login_dev_blocked'), false, 'MobileLogin no debe emitir advertencia visible');

    console.log('✅ [OK] Admin Gateway OOB: bloqueo en web pública, desafío OOB 5 fases, rotación 30d y ruta secreta verificados 100%.');
}

void runTests()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('[FAIL] Admin Gateway OOB:', err);
        process.exit(1);
    });
