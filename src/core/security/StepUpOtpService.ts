import crypto from 'crypto';
import { db } from '../../config/firebase';
import { AuditLedger, canonicalJsonStringify } from '../audit-ledger';
import { computeShortTtlTimestamp, computeThirtyDayTtlTimestamp } from '../retention-policy';
import { EmailService, maskEmailForLog } from '../../services/EmailService';
import type { AuditChannel, StepUpActionType } from '../../contracts/mining-projects.contracts';

/**
 * MINREPORT — Servicio Reutilizable de Step-Up OTP Dinámico de 6 Dígitos (Admin B2B)
 *
 * Colección Firestore: `admin_stepup_otp_challenges/{challengeId}`
 * - Código de 6 dígitos criptográfico vinculado a `{ uid, tenantId, actionType, payloadHash }`.
 * - TTL 5 minutos, máximo 5 intentos, consumo único (`consumedAt`).
 * - Comparación constant-time SHA-256 (`crypto.timingSafeEqual`).
 * - Emite `stepUpProof` efímero (5 min, consumo único) y sella cada etapa en `AuditLedger`.
 */

export const STEPUP_OTP_COLLECTION = 'admin_stepup_otp_challenges';
export const STEPUP_OTP_TTL_MS = 5 * 60 * 1000;
export const STEPUP_PROOF_TTL_MS = 5 * 60 * 1000;
export const STEPUP_OTP_MAX_ATTEMPTS = 5;
export const STEPUP_OTP_RESEND_COOLDOWN_MS = 25 * 1000;

export interface StepUpContextBinding {
    challengeId: string;
    uid: string;
    tenantId: string;
    actionType: StepUpActionType | string;
    payloadHash: string;
}

export interface StoredStepUpChallengeRecord {
    challengeId: string;
    uid: string;
    tenantId: string;
    email: string;
    actionType: string;
    payloadHash: string;
    otpHash: string;
    attempts: number;
    consumedAt: number | null;
    createdAtMs: number;
    expiresAtMs: number;
    proofHash?: string | null;
    proofExpiresAtMs?: number | null;
    proofConsumedAt?: number | null;
    channel?: AuditChannel;
}

export type StepUpOtpErrorCode =
    | 'STEPUP_MISSING'
    | 'STEPUP_CONSUMED'
    | 'STEPUP_EXPIRED'
    | 'STEPUP_LOCKED'
    | 'STEPUP_CONTEXT_MISMATCH'
    | 'STEPUP_INVALID_OTP';

export interface StepUpChallengeEvaluation {
    ok: boolean;
    errorCode?: StepUpOtpErrorCode;
    nextAttempts: number;
    shouldLock: boolean;
}

export type StepUpProofErrorCode =
    | 'STEPUP_PROOF_FORMAT_INVALID'
    | 'STEPUP_PROOF_MISSING'
    | 'STEPUP_OTP_NOT_VERIFIED'
    | 'STEPUP_PROOF_CONSUMED'
    | 'STEPUP_PROOF_EXPIRED'
    | 'STEPUP_PROOF_CONTEXT_MISMATCH'
    | 'STEPUP_PROOF_INVALID';

export interface StepUpProofEvaluation {
    ok: boolean;
    errorCode?: StepUpProofErrorCode;
    stepUpChallengeId?: string;
}

/**
 * Calcula hash SHA-256 canónico determinista de cualquier payload para vincular el desafío Step-Up.
 */
export function computeStepUpPayloadHash(payload: unknown): string {
    const normalized =
        payload && typeof payload === 'object' && !Array.isArray(payload)
            ? canonicalJsonStringify(payload as Record<string, unknown>)
            : JSON.stringify(payload ?? null);
    return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Genera código numérico criptográficamente seguro de exactamente 6 dígitos.
 */
export function generateStepUpOtpCode(): string {
    return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/**
 * Digest SHA-256 que vincula el código OTP a `{ challengeId, uid, tenantId, actionType, payloadHash }`.
 */
export function hashStepUpOtp(params: StepUpContextBinding & { otp: string }): string {
    const canonical = [
        params.challengeId.trim(),
        params.uid.trim(),
        params.tenantId.trim(),
        String(params.actionType).trim().toUpperCase(),
        params.payloadHash.trim().toLowerCase(),
        params.otp.trim(),
    ].join('|');
    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Comparación en tiempo constante (SHA-256 + timingSafeEqual) del código Step-Up OTP.
 */
export function verifyStepUpOtpConstantTime(
    params: StepUpContextBinding & { candidateOtp: string; expectedHashHex: string }
): boolean {
    if (
        !params.challengeId ||
        !params.uid ||
        !params.tenantId ||
        !/^\d{6}$/.test(params.candidateOtp.trim()) ||
        !/^[a-f0-9]{64}$/i.test(params.expectedHashHex)
    ) {
        return false;
    }
    const candidateHex = hashStepUpOtp({
        challengeId: params.challengeId,
        uid: params.uid,
        tenantId: params.tenantId,
        actionType: params.actionType,
        payloadHash: params.payloadHash,
        otp: params.candidateOtp,
    });
    const candidateBuf = Buffer.from(candidateHex, 'hex');
    const expectedBuf = Buffer.from(params.expectedHashHex.toLowerCase(), 'hex');
    if (candidateBuf.length !== expectedBuf.length || candidateBuf.length === 0) {
        return false;
    }
    return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

/**
 * Hash SHA-256 para almacenar el token `stepUpProof` efímero sin texto plano en Firestore.
 */
export function hashStepUpProof(proofToken: string): string {
    return crypto.createHash('sha256').update(String(proofToken || '').trim(), 'utf8').digest('hex');
}

/**
 * Comparación en tiempo constante del `stepUpProof` contra su hash almacenado.
 */
export function verifyStepUpProofConstantTime(
    candidateProof: string,
    expectedProofHashHex: string
): boolean {
    const cleanProof = String(candidateProof || '').trim();
    if (!cleanProof || !/^[a-f0-9]{64}$/i.test(expectedProofHashHex)) {
        return false;
    }
    const candidateBuf = Buffer.from(hashStepUpProof(cleanProof), 'hex');
    const expectedBuf = Buffer.from(expectedProofHashHex.toLowerCase(), 'hex');
    if (candidateBuf.length !== expectedBuf.length || candidateBuf.length === 0) {
        return false;
    }
    return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

/**
 * Extrae `challengeId` desde un `stepUpProof` con formato `<challengeId>.<secretHex>`.
 */
export function parseStepUpProofChallengeId(stepUpProof: string): string | null {
    const clean = String(stepUpProof || '').trim();
    const dotIdx = clean.indexOf('.');
    if (dotIdx <= 4 || dotIdx >= clean.length - 16) {
        return null;
    }
    const challengeId = clean.slice(0, dotIdx);
    const secretPart = clean.slice(dotIdx + 1);
    if (!/^[a-zA-Z0-9_-]{6,120}$/.test(challengeId) || !/^[a-f0-9]{32,128}$/i.test(secretPart)) {
        return null;
    }
    return challengeId;
}

/**
 * Evalúa puramente un intento de verificación Step-Up OTP (TTL 5m, máx 5 intentos, consumo único, binding contexto).
 */
export function evaluateStepUpChallengeAttempt(
    challenge: StoredStepUpChallengeRecord | null | undefined,
    context: {
        uid: string;
        tenantId: string;
        actionType?: string;
        payloadHash?: string;
    },
    candidateOtp: string,
    nowMs: number = Date.now()
): StepUpChallengeEvaluation {
    if (!challenge || !challenge.otpHash) {
        return { ok: false, errorCode: 'STEPUP_MISSING', nextAttempts: 0, shouldLock: false };
    }
    if (challenge.consumedAt !== null && challenge.consumedAt !== undefined) {
        return {
            ok: false,
            errorCode: 'STEPUP_CONSUMED',
            nextAttempts: Number(challenge.attempts || 0),
            shouldLock: true,
        };
    }
    const currentAttempts = Number(challenge.attempts || 0);
    if (currentAttempts >= STEPUP_OTP_MAX_ATTEMPTS) {
        return {
            ok: false,
            errorCode: 'STEPUP_LOCKED',
            nextAttempts: currentAttempts,
            shouldLock: true,
        };
    }
    if (nowMs > Number(challenge.expiresAtMs || 0)) {
        return {
            ok: false,
            errorCode: 'STEPUP_EXPIRED',
            nextAttempts: currentAttempts,
            shouldLock: true,
        };
    }

    const uidMatches = challenge.uid === context.uid;
    const tenantMatches = challenge.tenantId === context.tenantId;
    const actionMatches =
        !context.actionType ||
        String(challenge.actionType).toUpperCase() === String(context.actionType).toUpperCase();
    const payloadMatches =
        !context.payloadHash ||
        String(challenge.payloadHash).toLowerCase() === String(context.payloadHash).toLowerCase();

    if (!uidMatches || !tenantMatches || !actionMatches || !payloadMatches) {
        return {
            ok: false,
            errorCode: 'STEPUP_CONTEXT_MISMATCH',
            nextAttempts: currentAttempts,
            shouldLock: false,
        };
    }

    const validOtp = verifyStepUpOtpConstantTime({
        challengeId: challenge.challengeId,
        uid: challenge.uid,
        tenantId: challenge.tenantId,
        actionType: challenge.actionType,
        payloadHash: challenge.payloadHash,
        candidateOtp,
        expectedHashHex: challenge.otpHash,
    });

    if (validOtp) {
        return { ok: true, nextAttempts: currentAttempts, shouldLock: false };
    }

    const nextAttempts = currentAttempts + 1;
    const lockedNow = nextAttempts >= STEPUP_OTP_MAX_ATTEMPTS;
    return {
        ok: false,
        errorCode: lockedNow ? 'STEPUP_LOCKED' : 'STEPUP_INVALID_OTP',
        nextAttempts,
        shouldLock: lockedNow,
    };
}

/**
 * Evalúa puramente la validez y consumo único de un `stepUpProof` efímero (5 min).
 */
export function evaluateStepUpProofValidation(
    challenge: StoredStepUpChallengeRecord | null | undefined,
    context: {
        uid: string;
        tenantId: string;
        actionType: string;
        payloadHash?: string;
    },
    candidateProof: string,
    nowMs: number = Date.now()
): StepUpProofEvaluation {
    if (!challenge) {
        return { ok: false, errorCode: 'STEPUP_PROOF_MISSING' };
    }
    if (!challenge.consumedAt || !challenge.proofHash) {
        return { ok: false, errorCode: 'STEPUP_OTP_NOT_VERIFIED' };
    }
    if (challenge.proofConsumedAt !== null && challenge.proofConsumedAt !== undefined) {
        return { ok: false, errorCode: 'STEPUP_PROOF_CONSUMED' };
    }
    if (nowMs > Number(challenge.proofExpiresAtMs || 0)) {
        return { ok: false, errorCode: 'STEPUP_PROOF_EXPIRED' };
    }

    const uidMatches = challenge.uid === context.uid;
    const tenantMatches = challenge.tenantId === context.tenantId;
    const actionMatches =
        String(challenge.actionType).toUpperCase() === String(context.actionType).toUpperCase();
    const payloadMatches =
        !context.payloadHash ||
        String(challenge.payloadHash).toLowerCase() === String(context.payloadHash).toLowerCase();

    if (!uidMatches || !tenantMatches || !actionMatches || !payloadMatches) {
        return { ok: false, errorCode: 'STEPUP_PROOF_CONTEXT_MISMATCH' };
    }

    const proofOk = verifyStepUpProofConstantTime(candidateProof, challenge.proofHash);
    if (!proofOk) {
        return { ok: false, errorCode: 'STEPUP_PROOF_INVALID' };
    }

    return { ok: true, stepUpChallengeId: challenge.challengeId };
}

export interface SendStepUpOtpParams {
    uid: string;
    email: string;
    tenantId: string;
    actionType: StepUpActionType;
    payloadHash: string;
    ipAddress?: string;
    channel?: AuditChannel;
}

export interface SendStepUpOtpResult {
    ok: true;
    challengeId: string;
    expiresInSeconds: number;
    maskedEmail: string;
}

export interface VerifyStepUpOtpParams {
    challengeId: string;
    uid: string;
    email: string;
    tenantId: string;
    code: string;
    actionType?: StepUpActionType;
    payloadHash?: string;
    ipAddress?: string;
    channel?: AuditChannel;
}

export type VerifyStepUpOtpResult =
    | {
          ok: true;
          challengeId: string;
          stepUpProof: string;
          proofExpiresInSeconds: number;
          verifiedAt: string;
      }
    | {
          ok: false;
          status: number;
          errorCode: StepUpOtpErrorCode;
          error: string;
      };

export interface ConsumeStepUpProofParams {
    stepUpProof: string;
    uid: string;
    email?: string;
    tenantId: string;
    actionType: StepUpActionType;
    payloadHash?: string;
    ipAddress?: string;
    channel?: AuditChannel;
}

export type ConsumeStepUpProofResult =
    | {
          ok: true;
          stepUpChallengeId: string;
      }
    | {
          ok: false;
          status: number;
          errorCode: StepUpProofErrorCode;
          error: string;
      };

export interface StepUpActionEmailCopy {
    subject: string;
    heading: string;
    intro: string;
}

const STEPUP_ACTION_EMAIL_COPY: Record<string, StepUpActionEmailCopy> = {
    THIRD_PARTY_RENEWAL_CONFIRM: {
        subject: 'Código de verificación MINREPORT — Confirmación de renovación de contrato',
        heading: 'Confirmación de renovación de contrato de terceros',
        intro: 'Ingrese el siguiente código de 6 dígitos junto con la palabra "RENOVAR" para confirmar la nueva fecha de vigencia del contrato de explotación.',
    },
    TEMPORAL_CONFLICT_RESOLVE: {
        subject: 'Código de verificación MINREPORT — Resolución de conflicto de vigencia',
        heading: 'Resolución de conflicto entre documentos',
        intro: 'Ingrese el siguiente código de 6 dígitos junto con la palabra "ACTUALIZAR" para confirmar el dato oficial seleccionado en el expediente de la faena.',
    },
    ACCOUNT_PROFILE_UPDATE: {
        subject: 'Código de verificación MINREPORT — Actualización de perfil de cuenta',
        heading: 'Actualización de perfil de cuenta',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar la actualización de los datos de la empresa.',
    },
    KYC_UPDATE: {
        subject: 'Código de verificación MINREPORT — Actualización de antecedentes legales',
        heading: 'Actualización de antecedentes legales',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar la actualización de la representación y antecedentes legales.',
    },
    TOPOLOGY_UPGRADE: {
        subject: 'Código de verificación MINREPORT — Cambio de estructura multi-faena',
        heading: 'Activación de operación multi-faena',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar el cambio de estructura operativa de la cuenta.',
    },
    PROJECT_CREATE: {
        subject: 'Código de verificación MINREPORT — Registro de nueva faena minera',
        heading: 'Registro de nueva faena minera',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar la creación de la faena minera.',
    },
    PROJECT_UPDATE: {
        subject: 'Código de verificación MINREPORT — Actualización de faena minera',
        heading: 'Actualización de ficha de faena minera',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar los cambios en el expediente de la faena.',
    },
    PROJECT_MUTATION: {
        subject: 'Código de verificación MINREPORT — Modificación en faena minera',
        heading: 'Modificación de expediente de faena',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar la operación solicitada en la faena minera.',
    },
    PROJECT_ONBOARDING_COMMIT: {
        subject: 'Código de verificación MINREPORT — Cierre de registro de faena minera',
        heading: 'Confirmación de registro de faena minera',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar el alta oficial del expediente de la faena.',
    },
    TENURE_UPSERT: {
        subject: 'Código de verificación MINREPORT — Registro de propiedad minera',
        heading: 'Actualización de propiedad minera',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar los cambios en la pertenencia minera o título habilitante.',
    },
    DOCUMENT_COMMIT_HITL: {
        subject: 'Código de verificación MINREPORT — Incorporación de documento oficial',
        heading: 'Confirmación de documento del expediente',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar la incorporación del documento revisado al expediente.',
    },
    MANAGER_ASSIGN: {
        subject: 'Código de verificación MINREPORT — Asignación de encargado de faena',
        heading: 'Asignación de responsable de faena',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar la asignación de responsables de la faena.',
    },
    STAFF_MUTATION: {
        subject: 'Código de verificación MINREPORT — Gestión de equipo de faena',
        heading: 'Actualización de personal asignado',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar los cambios en el equipo de la cuenta.',
    },
    GIS_FEATURE_CRITICAL: {
        subject: 'Código de verificación MINREPORT — Zona crítica en mapa de faena',
        heading: 'Modificación de zona crítica en mapa',
        intro: 'Ingrese el siguiente código de un solo uso para confirmar los cambios en zonas críticas de seguridad de la faena.',
    },
};

export function resolveStepUpEmailCopy(actionType: StepUpActionType | string): StepUpActionEmailCopy {
    const key = String(actionType || 'OTHER').trim().toUpperCase();
    return (
        STEPUP_ACTION_EMAIL_COPY[key] || {
            subject: 'Código de verificación MINREPORT — Autorización de operación',
            heading: 'Confirmación de operación administrativa',
            intro: 'Ingrese el siguiente código de un solo uso para autorizar la operación solicitada.',
        }
    );
}

export class StepUpOtpService {
    public static readonly COLLECTION_NAME = STEPUP_OTP_COLLECTION;

    /**
     * Crea un desafío Step-Up OTP de 6 dígitos en `admin_stepup_otp_challenges`,
     * envía el código al correo corporativo y sella el evento en `AuditLedger`.
     */
    public static async sendChallenge(params: SendStepUpOtpParams): Promise<SendStepUpOtpResult> {
        const uid = params.uid.trim();
        const emailLower = params.email.trim().toLowerCase();
        const tenantId = params.tenantId.trim();
        const actionType = params.actionType;
        const payloadHash = params.payloadHash.trim().toLowerCase();
        const channel: AuditChannel = params.channel || 'WEB';
        const nowMs = Date.now();

        const challengeId = `stepup_${crypto.randomBytes(12).toString('hex')}`;
        const otpCode = generateStepUpOtpCode();
        const otpHash = hashStepUpOtp({
            challengeId,
            uid,
            tenantId,
            actionType,
            payloadHash,
            otp: otpCode,
        });
        const expiresAtMs = nowMs + STEPUP_OTP_TTL_MS;

        const record: StoredStepUpChallengeRecord & { ttlExpiresAt: unknown } = {
            challengeId,
            uid,
            tenantId,
            email: emailLower,
            actionType,
            payloadHash,
            otpHash,
            attempts: 0,
            consumedAt: null,
            createdAtMs: nowMs,
            expiresAtMs,
            proofHash: null,
            proofExpiresAtMs: null,
            proofConsumedAt: null,
            channel,
            ttlExpiresAt: computeShortTtlTimestamp(STEPUP_OTP_TTL_MS + STEPUP_PROOF_TTL_MS, nowMs),
        };

        await db.collection(this.COLLECTION_NAME).doc(challengeId).set(record);

        const emailCopy = resolveStepUpEmailCopy(actionType);

        await EmailService.sendEmail({
            from: 'MINREPORT Security <no-reply@minreport.com>',
            to: emailLower,
            subject: emailCopy.subject,
            redactSensitiveOtp: true,
            html: `
                <div style="font-family: 'Atkinson Hyperlegible Next', system-ui, sans-serif; max-width: 560px; background: #FFFFFF; color: #0F172A; border: 1px solid #E2E8F0; padding: 34px 21px;">
                    <div style="border-bottom: 1px solid #E2E8F0; padding-bottom: 13px; margin-bottom: 21px;">
                        <span style="font-size: 11px; font-weight: 700; letter-spacing: 0.08em; color: #C68346; text-transform: uppercase;">
                            MINREPORT · VERIFICACIÓN DE SEGURIDAD
                        </span>
                        <h2 style="font-size: 18px; color: #0F172A; margin: 8px 0 0 0;">
                            ${emailCopy.heading}
                        </h2>
                    </div>
                    <p style="font-size: 14px; color: #475569; line-height: 1.5; margin: 0 0 21px 0;">
                        ${emailCopy.intro}
                    </p>
                    <div style="background: #F8FAFC; border: 1px solid #E2E8F0; border-left: 4px solid #C68346; padding: 21px; text-align: center; margin-bottom: 21px;">
                        <span style="font-family: 'Atkinson Hyperlegible Mono', monospace; font-size: 30px; font-weight: 700; letter-spacing: 0.25em; color: #0F172A;">
                            ${otpCode}
                        </span>
                    </div>
                    <p style="font-size: 11px; font-family: monospace; color: #475569; margin: 0;">
                        VIGENCIA: 5 MINUTOS · USO ÚNICO · SI NO SOLICITÓ ESTA OPERACIÓN, IGNORE ESTE CORREO.
                    </p>
                </div>
            `,
        });

        await AuditLedger.record({
            tenantId,
            actorUid: uid,
            actorEmail: emailLower,
            action: 'ADMIN_STEPUP_OTP_SENT',
            module: 'b2b-core',
            targetEntity: challengeId,
            details: {
                stepUpChallengeId: challengeId,
                actionType,
                payloadHash,
                channel,
                maskedEmail: maskEmailForLog(emailLower),
                ttlMinutes: 5,
            },
            ipAddress: params.ipAddress,
        }).catch(() => {});

        return {
            ok: true,
            challengeId,
            expiresInSeconds: Math.floor(STEPUP_OTP_TTL_MS / 1000),
            maskedEmail: maskEmailForLog(emailLower),
        };
    }

    /**
     * Verifica el código de 6 dígitos en transacción atómica, marca `consumedAt` y emite `stepUpProof` efímero (5 min).
     */
    public static async verifyChallenge(params: VerifyStepUpOtpParams): Promise<VerifyStepUpOtpResult> {
        const challengeId = params.challengeId.trim();
        const uid = params.uid.trim();
        const emailLower = params.email.trim().toLowerCase();
        const tenantId = params.tenantId.trim();
        const channel: AuditChannel = params.channel || 'WEB';
        const nowMs = Date.now();

        const challengeRef = db.collection(this.COLLECTION_NAME).doc(challengeId);
        const rawProofSecret = crypto.randomBytes(24).toString('hex');
        const stepUpProof = `${challengeId}.${rawProofSecret}`;
        const proofHash = hashStepUpProof(stepUpProof);
        const proofExpiresAtMs = nowMs + STEPUP_PROOF_TTL_MS;

        let resolvedActionType = String(params.actionType || 'OTHER');

        const evalResult = await db.runTransaction(async (tx) => {
            const snap = await tx.get(challengeRef);
            const data = snap.exists ? (snap.data() as StoredStepUpChallengeRecord) : null;
            if (data?.actionType) {
                resolvedActionType = data.actionType;
            }
            const evaluation = evaluateStepUpChallengeAttempt(
                data,
                {
                    uid,
                    tenantId,
                    actionType: params.actionType,
                    payloadHash: params.payloadHash,
                },
                params.code,
                nowMs
            );

            if (!snap.exists) {
                return evaluation;
            }

            if (evaluation.ok) {
                tx.update(challengeRef, {
                    consumedAt: nowMs,
                    proofHash,
                    proofExpiresAtMs,
                    proofConsumedAt: null,
                    ttlExpiresAt: computeThirtyDayTtlTimestamp(nowMs),
                });
            } else if (evaluation.errorCode === 'STEPUP_INVALID_OTP' || evaluation.errorCode === 'STEPUP_LOCKED') {
                tx.update(challengeRef, {
                    attempts: evaluation.nextAttempts,
                    ...(evaluation.shouldLock ? { consumedAt: nowMs } : {}),
                });
            }

            return evaluation;
        });

        if (!evalResult.ok) {
            const errorMap: Record<StepUpOtpErrorCode, { status: number; msg: string }> = {
                STEPUP_MISSING: { status: 404, msg: 'Desafío Step-Up OTP no encontrado.' },
                STEPUP_CONSUMED: { status: 401, msg: 'El código Step-Up OTP ya fue consumido. Solicite uno nuevo.' },
                STEPUP_EXPIRED: { status: 401, msg: 'El código Step-Up OTP ha expirado (5 min).' },
                STEPUP_LOCKED: { status: 429, msg: 'Máximo de 5 intentos alcanzado para este desafío Step-Up OTP.' },
                STEPUP_CONTEXT_MISMATCH: {
                    status: 403,
                    msg: 'El desafío Step-Up OTP no corresponde al usuario, cuenta o payload solicitado.',
                },
                STEPUP_INVALID_OTP: {
                    status: 401,
                    msg: `Código Step-Up OTP incorrecto (intento ${evalResult.nextAttempts}/${STEPUP_OTP_MAX_ATTEMPTS}).`,
                },
            };
            const failure = errorMap[evalResult.errorCode || 'STEPUP_INVALID_OTP'];
            return {
                ok: false,
                status: failure.status,
                errorCode: evalResult.errorCode || 'STEPUP_INVALID_OTP',
                error: failure.msg,
            };
        }

        await AuditLedger.record({
            tenantId,
            actorUid: uid,
            actorEmail: emailLower,
            action: 'ADMIN_STEPUP_OTP_VERIFIED',
            module: 'b2b-core',
            targetEntity: challengeId,
            details: {
                stepUpChallengeId: challengeId,
                actionType: resolvedActionType,
                channel,
                proofTtlMinutes: 5,
            },
            ipAddress: params.ipAddress,
        }).catch(() => {});

        return {
            ok: true,
            challengeId,
            stepUpProof,
            proofExpiresInSeconds: Math.floor(STEPUP_PROOF_TTL_MS / 1000),
            verifiedAt: new Date(nowMs).toISOString(),
        };
    }

    /**
     * Alias semántico de `consumeStepUpProof` para verificación y consumo único de `stepUpProof`.
     */
    public static async verifyStepUpProof(
        params: ConsumeStepUpProofParams
    ): Promise<ConsumeStepUpProofResult> {
        return this.consumeStepUpProof(params);
    }

    /**
     * Valida y consume en forma única un `stepUpProof` efímero (5 min) antes de ejecutar
     * una mutación protegida Admin B2B, registrando `stepUpChallengeId` y `channel` en `AuditLedger`.
     */
    public static async consumeStepUpProof(
        params: ConsumeStepUpProofParams
    ): Promise<ConsumeStepUpProofResult> {
        const challengeId = parseStepUpProofChallengeId(params.stepUpProof);
        if (!challengeId) {
            return {
                ok: false,
                status: 401,
                errorCode: 'STEPUP_PROOF_FORMAT_INVALID',
                error: 'Token stepUpProof ausente o con formato inválido.',
            };
        }

        const uid = params.uid.trim();
        const tenantId = params.tenantId.trim();
        const channel: AuditChannel = params.channel || 'WEB';
        const nowMs = Date.now();
        const challengeRef = db.collection(this.COLLECTION_NAME).doc(challengeId);

        const evalResult = await db.runTransaction(async (tx) => {
            const snap = await tx.get(challengeRef);
            const data = snap.exists ? (snap.data() as StoredStepUpChallengeRecord) : null;
            const evaluation = evaluateStepUpProofValidation(
                data,
                {
                    uid,
                    tenantId,
                    actionType: params.actionType,
                    payloadHash: params.payloadHash,
                },
                params.stepUpProof,
                nowMs
            );

            if (evaluation.ok && snap.exists) {
                tx.update(challengeRef, {
                    proofConsumedAt: nowMs,
                });
            }

            return evaluation;
        });

        if (!evalResult.ok) {
            const errorMap: Record<StepUpProofErrorCode, { status: number; msg: string }> = {
                STEPUP_PROOF_FORMAT_INVALID: { status: 401, msg: 'Token stepUpProof inválido.' },
                STEPUP_PROOF_MISSING: { status: 401, msg: 'Autorización Step-Up OTP inexistente.' },
                STEPUP_OTP_NOT_VERIFIED: { status: 401, msg: 'El código Step-Up OTP aún no ha sido verificado.' },
                STEPUP_PROOF_CONSUMED: {
                    status: 401,
                    msg: 'La autorización Step-Up OTP ya fue utilizada (consumo único).',
                },
                STEPUP_PROOF_EXPIRED: {
                    status: 401,
                    msg: 'La autorización Step-Up OTP expiró (5 min). Solicite un nuevo código.',
                },
                STEPUP_PROOF_CONTEXT_MISMATCH: {
                    status: 403,
                    msg: 'La autorización Step-Up OTP no coincide con el usuario, tenant o acción solicitada.',
                },
                STEPUP_PROOF_INVALID: { status: 401, msg: 'Firma de autorización Step-Up OTP inválida.' },
            };
            const failure = errorMap[evalResult.errorCode || 'STEPUP_PROOF_INVALID'];
            return {
                ok: false,
                status: failure.status,
                errorCode: evalResult.errorCode || 'STEPUP_PROOF_INVALID',
                error: failure.msg,
            };
        }

        await AuditLedger.record({
            tenantId,
            actorUid: uid,
            actorEmail: String(params.email || 'admin-b2b@minreport.local').trim().toLowerCase(),
            action: 'ADMIN_STEPUP_PROOF_CONSUMED',
            module: 'b2b-core',
            targetEntity: challengeId,
            details: {
                stepUpChallengeId: challengeId,
                actionType: params.actionType,
                payloadHash: params.payloadHash ?? null,
                channel,
            },
            ipAddress: params.ipAddress,
        }).catch(() => {});

        return {
            ok: true,
            stepUpChallengeId: challengeId,
        };
    }
}
