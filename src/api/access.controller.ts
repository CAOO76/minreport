import crypto from 'crypto';
import { Request, Response } from 'express';
import { z } from 'zod';
import admin, { auth, db } from '../config/firebase';
import { env, getCanonicalAdminGatewayPath } from '../config/env';
import { AuditLedger } from '../core/audit-ledger';
import { computeShortTtlTimestamp, computeThirtyDayTtlTimestamp } from '../core/retention-policy';
import { AuthRequest } from '../middleware/auth';
import { extractClientIp } from '../middleware/rateLimiter';
import { EmailService } from '../services/EmailService';
import { classifyEmailDomain } from '../utils/domain-classifier';
import {
    computeRutAuditHash,
    evaluateCorporateEmailPolicy,
    isPersonalOrFreeEmailDomain,
    type CorporateEmailAuditedException,
} from '../utils/corporateEmailPolicy';
import { validateE164Phone, validateTaxId } from '../utils/taxIdValidator';
import { OperationalTopologySchema } from '../contracts/mining-projects.contracts';
import { evaluateSingleAccountBinding } from '../utils/singleAccountPolicy';

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_MS = 25 * 1000;
export const CURRENT_DPA_ART15_BIS_VERSION = 'DPA-ART15-BIS-LEY21719-2026.1';
const RESERVED_MINREPORT_DOMAIN_REGEX = /@([a-z0-9-]+\.)*minreport\.com$/i;

export function isReservedMinreportDomainEmail(email?: string | null): boolean {
    const normalized = String(email || '').trim().toLowerCase();
    return RESERVED_MINREPORT_DOMAIN_REGEX.test(normalized);
}

export const AccessLookupSchema = z.object({
    email: z.string().trim().email('Formato de correo inválido').max(254),
});

export const VerifyAccessOtpSchema = z.object({
    code: z
        .string()
        .trim()
        .regex(/^\d{6}$/, 'La clave dinámica debe contener exactamente 6 dígitos numéricos.'),
});

const B2BApplicationSchema = z.object({
    segment: z.literal('B2B'),
    countryCode: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z]{2,4}$/, 'Código de país ISO inválido (ej. CL, PE, BR, AR, US).')
        .default('CL'),
    businessName: z.string().trim().min(2, 'Razón social obligatoria.').max(180),
    tradeName: z.string().trim().max(180).optional().or(z.literal('')),
    companyTaxId: z.string().trim().min(3, 'Identificador tributario obligatorio.').max(32),
    siiActivityCodes: z.array(z.string().trim().min(2).max(16)).max(20).optional().default([]),
    legalAddress: z
        .object({
            street: z.string().trim().min(2).max(200),
            commune: z.string().trim().min(2).max(100),
            region: z.string().trim().min(2).max(100),
        })
        .optional(),
    operationalTopology: OperationalTopologySchema.default('SINGLE_SITE_INTEGRATED'),
    contactPhone: z.string().trim().min(7, 'Teléfono de contacto E.164 obligatorio.').max(24),
    fullName: z.string().trim().min(2, 'Nombre completo del titular obligatorio.').max(140),
    personalTaxId: z.string().trim().max(32).optional().or(z.literal('')),
    email: z.string().trim().email('Correo corporativo inválido.').max(254),
    corporateEmailExceptionId: z.string().trim().max(128).optional().or(z.literal('')),
    password: z.string().min(8, 'La clave debe tener al menos 8 caracteres.').max(128),
    acceptPrivacyPolicy: z.literal(true, {
        errorMap: () => ({
            message: 'Debe aceptar la política de privacidad bajo Ley N° 19.628 y Nueva Ley N° 21.719.',
        }),
    }),
    acceptDpaArt15Bis: z.boolean().optional(),
    dpaVersion: z.string().trim().min(3).max(64).optional().default(CURRENT_DPA_ART15_BIS_VERSION),
});

const EduApplicationSchema = z.object({
    segment: z.literal('EDU'),
    countryCode: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z]{2,4}$/, 'Código de país ISO inválido.')
        .default('CL'),
    institutionName: z.string().trim().min(2, 'Nombre de institución académica obligatorio.').max(180),
    eduInstitutionId: z.string().trim().max(128).optional().nullable(),
    eduRole: z.enum(['PROFESSOR', 'STUDENT']).default('STUDENT'),
    fullName: z.string().trim().min(2, 'Nombre completo obligatorio.').max(140),
    contactPhone: z.string().trim().max(24).optional().or(z.literal('')),
    email: z.string().trim().email('Correo académico inválido.').max(254),
    password: z.string().min(8, 'La clave debe tener al menos 8 caracteres.').max(128),
    credentialCasSha256: z
        .string()
        .trim()
        .regex(/^[a-f0-9]{64}$/i)
        .optional()
        .or(z.literal('')),
    acceptPrivacyPolicy: z.literal(true, {
        errorMap: () => ({
            message: 'Debe aceptar la política de privacidad bajo Ley N° 19.628 y Nueva Ley N° 21.719.',
        }),
    }),
});

export const AccessOrgApplicationSchema = z
    .discriminatedUnion('segment', [B2BApplicationSchema, EduApplicationSchema])
    .superRefine((data, ctx) => {
        if (data.segment === 'B2B') {
            const taxCheck = validateTaxId(data.companyTaxId, data.countryCode);
            if (!taxCheck.valid) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['companyTaxId'],
                    message: taxCheck.reason || 'Identificador tributario empresarial inválido para el país seleccionado.',
                });
            }
            if (data.personalTaxId && data.personalTaxId.trim().length > 0) {
                const personalCheck = validateTaxId(data.personalTaxId, data.countryCode);
                if (!personalCheck.valid) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ['personalTaxId'],
                        message: personalCheck.reason || 'Identificador personal inválido para el país seleccionado.',
                    });
                }
            }
            const phoneCheck = validateE164Phone(data.contactPhone);
            if (!phoneCheck.valid) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['contactPhone'],
                    message: phoneCheck.reason || 'Teléfono debe cumplir formato internacional E.164 (ej. +56912345678).',
                });
            }
            if (data.acceptDpaArt15Bis === false) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['acceptDpaArt15Bis'],
                    message: 'Debe aceptar el Anexo DPA (Art. 15 bis Ley N° 21.719) para operar como cliente B2B.',
                });
            }
            if (!data.corporateEmailExceptionId) {
                const emailPolicy = evaluateCorporateEmailPolicy(data.email);
                if (!emailPolicy.allowed) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ['email'],
                        message:
                            emailPolicy.reason ||
                            'Debe utilizar un correo corporativo institucional (se bloquean dominios particulares).',
                    });
                }
            }
        } else if (data.segment === 'EDU' && data.contactPhone && data.contactPhone.trim().length > 0) {
            const phoneCheck = validateE164Phone(data.contactPhone);
            if (!phoneCheck.valid) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['contactPhone'],
                    message: phoneCheck.reason || 'Teléfono debe cumplir formato internacional E.164 (ej. +56912345678).',
                });
            }
        }
    });

export type AccessOrgApplicationInput = z.infer<typeof AccessOrgApplicationSchema>;

/**
 * Genera una clave numérica criptográficamente aleatoria de 6 dígitos.
 */
export function generateSixDigitOtp(): string {
    return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/**
 * Calcula digest SHA-256 determinista vinculado al UID del usuario.
 */
export function hashAccessOtp(uid: string, otp: string): string {
    return crypto
        .createHash('sha256')
        .update(`${uid.trim()}:${otp.trim()}`, 'utf8')
        .digest('hex');
}

/**
 * Comparación en tiempo constante del OTP contra su hash SHA-256 almacenado.
 */
export function verifyAccessOtpConstantTime(
    uid: string,
    candidateOtp: string,
    expectedHashHex: string
): boolean {
    if (!uid || !/^\d{6}$/.test(candidateOtp.trim()) || !/^[a-f0-9]{64}$/i.test(expectedHashHex)) {
        return false;
    }
    const candidateDigest = Buffer.from(hashAccessOtp(uid, candidateOtp), 'hex');
    const expectedDigest = Buffer.from(expectedHashHex.toLowerCase(), 'hex');
    if (candidateDigest.length !== expectedDigest.length || candidateDigest.length === 0) {
        return false;
    }
    return crypto.timingSafeEqual(candidateDigest, expectedDigest);
}

export interface StoredOtpChallengeRecord {
    otpHash: string;
    attempts?: number;
    consumed?: boolean;
    expiresAtMs: number;
}

export interface OtpEvaluationResult {
    ok: boolean;
    errorCode?: 'OTP_MISSING' | 'OTP_CONSUMED' | 'OTP_EXPIRED' | 'OTP_LOCKED' | 'OTP_INVALID';
    nextAttempts: number;
    shouldConsume: boolean;
}

/**
 * Evalúa puramente si un intento de clave dinámica OTP es válido considerando TTL,
 * uso único y bloqueo tras 5 intentos fallidos.
 */
export function evaluateOtpChallengeAttempt(
    challenge: StoredOtpChallengeRecord | null | undefined,
    uid: string,
    candidateOtp: string,
    nowMs: number = Date.now()
): OtpEvaluationResult {
    if (!challenge || !challenge.otpHash) {
        return { ok: false, errorCode: 'OTP_MISSING', nextAttempts: 0, shouldConsume: false };
    }
    if (challenge.consumed) {
        return {
            ok: false,
            errorCode: 'OTP_CONSUMED',
            nextAttempts: Number(challenge.attempts || 0),
            shouldConsume: true,
        };
    }
    const currentAttempts = Number(challenge.attempts || 0);
    if (currentAttempts >= OTP_MAX_ATTEMPTS) {
        return {
            ok: false,
            errorCode: 'OTP_LOCKED',
            nextAttempts: currentAttempts,
            shouldConsume: true,
        };
    }
    if (nowMs > Number(challenge.expiresAtMs || 0)) {
        return {
            ok: false,
            errorCode: 'OTP_EXPIRED',
            nextAttempts: currentAttempts,
            shouldConsume: true,
        };
    }

    const isMatch = verifyAccessOtpConstantTime(uid, candidateOtp, challenge.otpHash);
    if (isMatch) {
        return {
            ok: true,
            nextAttempts: currentAttempts,
            shouldConsume: true,
        };
    }

    const nextAttempts = currentAttempts + 1;
    const lockedNow = nextAttempts >= OTP_MAX_ATTEMPTS;
    return {
        ok: false,
        errorCode: lockedNow ? 'OTP_LOCKED' : 'OTP_INVALID',
        nextAttempts,
        shouldConsume: lockedNow,
    };
}

function isReservedSuperAdminIdentity(params: {
    emailLower?: string;
    uid?: string;
    claims?: Record<string, any> | null;
    profileRole?: string;
}): boolean {
    const emailLower = String(params.emailLower || '').trim().toLowerCase();
    const uid = String(params.uid || '').trim();
    const claimRole = String(params.claims?.role || '').trim().toUpperCase();
    const profileRole = String(params.profileRole || '').trim().toUpperCase();
    return (
        emailLower === 'admin@minreport.com' ||
        emailLower === env.SUPER_ADMIN_EMAIL.toLowerCase() ||
        uid === 'super-admin-uid' ||
        params.claims?.admin === true ||
        claimRole === 'SUPER_ADMIN' ||
        profileRole === 'SUPER_ADMIN'
    );
}

/**
 * Despachador canónico por nivel jerárquico MINREPORT (1º DEV -> 5º EDU).
 * Para 2º ADMIN despacha directo a la pasarela secreta configurable (`getCanonicalAdminGatewayPath`).
 * Para 4º CLIENTES B2B despacha directo a `/b2b/faenas` (ADMIN) u `/operacion/faenas` (OPERACIONES).
 */
export function resolveCanonicalHomePath(params: {
    accountTier?: 1 | 2 | 3 | 4 | 5;
    role?: string;
    b2bScope?: string | null;
}): string {
    const roleUpper = String(params.role || '').toUpperCase();
    const scopeUpper = String(params.b2bScope || '').toUpperCase();
    if (params.accountTier === 1 || roleUpper === 'DEV_ROOT') return '/dev';
    if (params.accountTier === 2 || roleUpper === 'SUPER_ADMIN') return getCanonicalAdminGatewayPath();
    if (params.accountTier === 3 || roleUpper === 'TEST_PILOT') return '/pilot';
    if (params.accountTier === 5 || roleUpper === 'STUDENT' || roleUpper === 'PROFESSOR') return '/dashboard';
    if (
        scopeUpper === 'OPERATIONS_MANAGER' ||
        scopeUpper === 'SITE_AUDITOR' ||
        (!scopeUpper && roleUpper === 'OPERATOR')
    ) {
        return '/operacion/faenas';
    }
    return '/b2b/faenas';
}

function maskEmailAddress(email: string): string {
    const [localPart = '', domain = ''] = email.split('@');
    if (!domain) return '***';
    const prefix = localPart.slice(0, 2);
    return `${prefix}***@${domain}`;
}

async function resolveVerifiedAccountTier(uid: string, token: Record<string, any>): Promise<{
    accountTier: 1 | 2 | 3 | 4 | 5;
    role: string;
    b2bScope?: string;
}> {
    const emailLower = String(token.email || '').toLowerCase();
    const tokenRole = String(token.role || '').toUpperCase();

    if (
        token.isMasterDev === true ||
        tokenRole === 'DEV_ROOT' ||
        uid === 'dev-master-root-uid' ||
        emailLower === 'dev@minreport.com'
    ) {
        return { accountTier: 1, role: 'DEV_ROOT' };
    }

    let profileData: Record<string, any> | null = null;
    try {
        const snap = await db.collection('users').doc(uid).get();
        if (snap.exists) profileData = snap.data() || null;
    } catch {
        profileData = null;
    }

    const serverRole = String(profileData?.role || '').toUpperCase();
    if (
        token.admin === true ||
        tokenRole === 'SUPER_ADMIN' ||
        serverRole === 'SUPER_ADMIN' ||
        uid === 'super-admin-uid' ||
        emailLower === 'admin@minreport.com' ||
        emailLower === env.SUPER_ADMIN_EMAIL.toLowerCase()
    ) {
        return { accountTier: 2, role: 'SUPER_ADMIN' };
    }

    if (tokenRole === 'TEST_PILOT' || serverRole === 'TEST_PILOT') {
        return { accountTier: 3, role: 'TEST_PILOT' };
    }

    const memberships = Array.isArray(profileData?.memberships) ? profileData!.memberships : [];
    const activeMemberships = memberships.filter((m: any) => {
        const st = String(m?.status || 'ACTIVE').trim().toUpperCase();
        return st !== 'DELETED' && st !== 'REJECTED' && st !== 'REVOKED';
    });
    const candidateMemberships = activeMemberships.length > 0 ? activeMemberships : memberships;
    const primaryMembership =
        candidateMemberships.find(
            (m: any) =>
                m?.accountId === (profileData?.primaryAccountId || profileData?.lastActiveAccountId)
        ) || candidateMemberships[0];
    const membershipType = String(primaryMembership?.type || '').toUpperCase();
    const classification = String(token.classification || profileData?.classification || '').toLowerCase();

    if (
        membershipType === 'EDUCATIONAL' ||
        classification === 'edu' ||
        serverRole === 'STUDENT' ||
        serverRole === 'PROFESSOR'
    ) {
        return { accountTier: 5, role: serverRole || 'STUDENT' };
    }

    const resolvedAccountId = String(
        primaryMembership?.accountId || profileData?.primaryAccountId || token.activeAccountId || ''
    ).trim();
    let resolvedB2bScope = String(
        primaryMembership?.b2bScope || profileData?.b2bScope || ''
    ).trim().toUpperCase();

    if (!resolvedB2bScope && resolvedAccountId) {
        try {
            const memberSnap = await db
                .collection('accounts')
                .doc(resolvedAccountId)
                .collection('members')
                .doc(uid)
                .get();
            if (memberSnap.exists) {
                resolvedB2bScope = String(memberSnap.data()?.b2bScope || '').trim().toUpperCase();
            }
        } catch {
            // Continuar con fallback de rol
        }
    }

    return {
        accountTier: 4,
        role: String(primaryMembership?.role || serverRole || 'OPERATOR'),
        ...(resolvedB2bScope ? { b2bScope: resolvedB2bScope } : {}),
    };
}

/**
 * Reclama en backend invitaciones `primaryOperator.status === 'PENDING'` tras autenticación OTP.
 * Regla soberana `1 Email = 1 Cuenta`: jamás adjunta una segunda cuenta si el UID ya pertenece a otra.
 */
async function claimPendingOperatorInvitationsServerSide(uid: string, emailLower: string): Promise<void> {
    if (!emailLower || emailLower === 'dev@minreport.com' || emailLower === 'admin@minreport.com') return;

    try {
        const pendingAccountsSnap = await db
            .collection('accounts')
            .where('primaryOperator.email', '==', emailLower)
            .where('primaryOperator.status', '==', 'PENDING')
            .limit(10)
            .get();

        if (pendingAccountsSnap.empty) return;

        const userRef = db.collection('users').doc(uid);
        const userSnap = await userRef.get();
        const existingData = userSnap.exists ? userSnap.data() || {} : {};
        const existingMemberships = Array.isArray(existingData.memberships)
            ? existingData.memberships.map(({ passwordHash: _ph, ...rest }: any) => rest)
            : [];

        const batch = db.batch();
        const mergedMemberships = [...existingMemberships];
        let modifiedMemberships = false;
        let hasUpdates = false;

        for (const accDoc of pendingAccountsSnap.docs) {
            const bindingCheck = evaluateSingleAccountBinding({
                existingMemberships: mergedMemberships,
                primaryAccountId: existingData.primaryAccountId,
                targetAccountId: accDoc.id,
            });
            if (!bindingCheck.ok) {
                console.warn(
                    `[ACCESS] Política 1 Email = 1 Cuenta: se omite invitación pendiente de ${accDoc.id}; UID ${uid} ya pertenece a ${bindingCheck.existingAccountId}.`
                );
                continue;
            }

            const accData = accDoc.data() || {};
            batch.update(accDoc.ref, {
                'primaryOperator.status': 'ACTIVE',
                'primaryOperator.uid': uid,
                updatedAt: Date.now(),
            });
            hasUpdates = true;

            if (!mergedMemberships.some((m: any) => m?.accountId === accDoc.id)) {
                mergedMemberships.push({
                    accountId: accDoc.id,
                    accountName: accData.name || accDoc.id,
                    role: 'ADMIN',
                    b2bScope: 'CONTRACTUAL_ADMIN',
                    type: accData.type || 'BUSINESS',
                    status: accData.status || 'ACTIVE',
                    joinedAt: Date.now(),
                });
                modifiedMemberships = true;
            }
            break;
        }

        if (!hasUpdates) return;

        if (modifiedMemberships) {
            const singleAccountId = mergedMemberships[0]?.accountId;
            batch.set(
                userRef,
                {
                    uid,
                    email: emailLower,
                    ...(singleAccountId ? { primaryAccountId: singleAccountId, lastActiveAccountId: singleAccountId } : {}),
                    memberships: mergedMemberships,
                    updatedAt: Date.now(),
                },
                { merge: true }
            );
        }

        await batch.commit();
    } catch (claimErr) {
        console.warn('[ACCESS] Advertencia al reclamar invitaciones pendientes en servidor:', claimErr);
    }
}

export type AccessLookupNextStep =
    | 'PASSWORD'
    | 'APPLY_B2B'
    | 'APPLY_EDU'
    | 'BLOCKED_PERSONAL_EMAIL'
    | 'ACCOUNT_STATUS_BLOCKED';

export type BlockedAccountStatus =
    | 'PENDING_APPROVAL'
    | 'SUSPENDED'
    | 'REVOKED'
    | 'REJECTED';

export interface AccessLookupAccountStatusEvaluationInput {
    userStatus?: unknown;
    memberships?: Array<{ accountId?: unknown; status?: unknown }> | null;
    primaryAccountId?: unknown;
    lastActiveAccountId?: unknown;
    accountStatusById?: Record<string, unknown>;
    authDisabled?: boolean;
}

export interface AccessLookupDecision {
    exists: boolean;
    nextStep: AccessLookupNextStep;
    domainType: 'edu' | 'corporate' | 'public';
    isPersonalDomain: boolean;
    accountStatus?: BlockedAccountStatus;
    requiresThreeFactorOtp: true;
}

export function normalizeBlockedAccountStatus(rawStatus: unknown): BlockedAccountStatus | null {
    const normalized = String(rawStatus || '').trim().toUpperCase();
    if (
        normalized === 'PENDING_APPROVAL' ||
        normalized === 'SUSPENDED' ||
        normalized === 'REVOKED' ||
        normalized === 'REJECTED'
    ) {
        return normalized;
    }
    return null;
}

/**
 * Evalúa determinísticamente si todas las membresías/cuentas del usuario (o su perfil/Auth)
 * se encuentran bloqueadas en estado PENDING_APPROVAL, SUSPENDED, REVOKED o REJECTED.
 */
export function evaluateBlockedAccountStatus(
    input: AccessLookupAccountStatusEvaluationInput
): BlockedAccountStatus | null {
    const userBlockedStatus = normalizeBlockedAccountStatus(input.userStatus);
    const accountStatusById = input.accountStatusById || {};
    const primaryAccountId = String(input.primaryAccountId || '').trim();
    const lastActiveAccountId = String(input.lastActiveAccountId || '').trim();

    if (
        userBlockedStatus === 'SUSPENDED' ||
        userBlockedStatus === 'REVOKED' ||
        userBlockedStatus === 'REJECTED'
    ) {
        return userBlockedStatus;
    }

    const rawMemberships = Array.isArray(input.memberships) ? input.memberships : [];
    const normalizedEntries: Array<{ accountId: string; membershipStatus: unknown }> = [];
    const seenAccountIds = new Set<string>();

    for (const m of rawMemberships) {
        const accId = String(m?.accountId || '').trim();
        if (!accId || seenAccountIds.has(accId)) continue;
        seenAccountIds.add(accId);
        normalizedEntries.push({ accountId: accId, membershipStatus: m?.status });
    }

    if (normalizedEntries.length === 0) {
        for (const fallbackId of [lastActiveAccountId, primaryAccountId]) {
            if (fallbackId && !seenAccountIds.has(fallbackId)) {
                seenAccountIds.add(fallbackId);
                normalizedEntries.push({ accountId: fallbackId, membershipStatus: input.userStatus });
            }
        }
    }

    if (normalizedEntries.length > 0) {
        const evaluated = normalizedEntries.map((entry) => {
            const accBlocked = normalizeBlockedAccountStatus(accountStatusById[entry.accountId]);
            const memBlocked = normalizeBlockedAccountStatus(entry.membershipStatus);
            const rawAccountStatus = String(accountStatusById[entry.accountId] || '').trim().toUpperCase();

            let effectiveBlocked: BlockedAccountStatus | null = accBlocked;
            if (!effectiveBlocked && memBlocked) {
                if (
                    memBlocked === 'PENDING_APPROVAL' &&
                    (rawAccountStatus === 'ACTIVE' || rawAccountStatus === 'APPROVED')
                ) {
                    effectiveBlocked = null;
                } else {
                    effectiveBlocked = memBlocked;
                }
            }
            return {
                accountId: entry.accountId,
                blockedStatus: effectiveBlocked,
            };
        });

        const allBlocked = evaluated.every((item) => item.blockedStatus !== null);
        if (allBlocked) {
            const preferred =
                evaluated.find((item) => item.accountId === lastActiveAccountId) ||
                evaluated.find((item) => item.accountId === primaryAccountId) ||
                evaluated[0];
            return preferred.blockedStatus;
        }

        if (input.authDisabled === true) {
            return 'SUSPENDED';
        }
        return null;
    }

    if (userBlockedStatus) {
        return userBlockedStatus;
    }

    if (input.authDisabled === true) {
        return 'SUSPENDED';
    }

    return null;
}

/**
 * Resuelve determinísticamente el siguiente paso del Login Minimalista Absoluto (Paso 1).
 */
export function resolveAccessLookupDecision(params: {
    email: string;
    exists: boolean;
    isPrivilegedBypass?: boolean;
    accountStatusInput?: AccessLookupAccountStatusEvaluationInput;
}): AccessLookupDecision {
    const emailLower = String(params.email || '').trim().toLowerCase();
    const domainInfo = classifyEmailDomain(emailLower);
    const personalDomain = !domainInfo.isAcademic && isPersonalOrFreeEmailDomain(emailLower);
    const domainType: 'edu' | 'corporate' | 'public' = domainInfo.isAcademic
        ? 'edu'
        : personalDomain || domainInfo.isPublic
            ? 'public'
            : 'corporate';

    if (params.exists) {
        if (!params.isPrivilegedBypass && params.accountStatusInput) {
            const blockedStatus = evaluateBlockedAccountStatus(params.accountStatusInput);
            if (blockedStatus) {
                return {
                    exists: true,
                    nextStep: 'ACCOUNT_STATUS_BLOCKED',
                    accountStatus: blockedStatus,
                    domainType,
                    isPersonalDomain: personalDomain,
                    requiresThreeFactorOtp: true,
                };
            }
        }
        return {
            exists: true,
            nextStep: 'PASSWORD',
            domainType,
            isPersonalDomain: personalDomain,
            requiresThreeFactorOtp: true,
        };
    }

    if (domainInfo.isAcademic) {
        return {
            exists: false,
            nextStep: 'APPLY_EDU',
            domainType: 'edu',
            isPersonalDomain: false,
            requiresThreeFactorOtp: true,
        };
    }

    if (personalDomain || domainInfo.isPublic) {
        return {
            exists: false,
            nextStep: 'BLOCKED_PERSONAL_EMAIL',
            domainType: 'public',
            isPersonalDomain: true,
            requiresThreeFactorOtp: true,
        };
    }

    return {
        exists: false,
        nextStep: 'APPLY_B2B',
        domainType: 'corporate',
        isPersonalDomain: false,
        requiresThreeFactorOtp: true,
    };
}

/**
 * POST /api/auth/access/lookup
 * Home Realm Discovery determinista sin exposición de PII ni enumeración de organizaciones.
 */
export const lookupAccessIdentity = async (req: Request, res: Response) => {
    try {
        const parsed = AccessLookupSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Correo inválido.' });
        }

        const emailLower = parsed.data.email.toLowerCase().trim();
        if (
            isReservedMinreportDomainEmail(emailLower) ||
            emailLower === 'dev@minreport.com' ||
            isReservedSuperAdminIdentity({ emailLower })
        ) {
            return res.status(403).json({
                code: 'RESERVED_DOMAIN_SILENT_BLOCK',
            });
        }

        let authUserRecord: admin.auth.UserRecord | null = null;
        try {
            authUserRecord = await auth.getUserByEmail(emailLower);
        } catch (err: any) {
            if (err?.code !== 'auth/user-not-found') {
                throw err;
            }
        }

        let userProfileData: Record<string, any> | null = null;
        if (authUserRecord?.uid) {
            const userSnap = await db.collection('users').doc(authUserRecord.uid).get();
            if (userSnap.exists) {
                userProfileData = userSnap.data() || null;
            }
        }
        if (!userProfileData) {
            const userQuery = await db.collection('users').where('email', '==', emailLower).limit(1).get();
            if (!userQuery.empty) {
                userProfileData = userQuery.docs[0].data() || null;
            }
        }

        const exists = Boolean(authUserRecord || userProfileData);

        if (exists) {
            const claims = (authUserRecord?.customClaims || {}) as Record<string, any>;
            const claimRole = String(claims.role || '').trim().toUpperCase();
            const profileRole = String(userProfileData?.role || '').trim().toUpperCase();
            const resolvedUid = String(authUserRecord?.uid || userProfileData?.uid || '').trim();

            const isDevRoot =
                isReservedMinreportDomainEmail(emailLower) ||
                emailLower === 'dev@minreport.com' ||
                resolvedUid === 'dev-master-root-uid' ||
                claims.isMasterDev === true ||
                claimRole === 'DEV_ROOT' ||
                profileRole === 'DEV_ROOT';

            const isSuperAdmin = isReservedSuperAdminIdentity({
                emailLower,
                uid: resolvedUid,
                claims,
                profileRole,
            });

            if (isDevRoot || isSuperAdmin) {
                return res.status(403).json({
                    code: 'RESERVED_DOMAIN_SILENT_BLOCK',
                });
            }

            const isTestPilot =
                claimRole === 'TEST_PILOT' ||
                profileRole === 'TEST_PILOT';

            const isPrivilegedBypass = isTestPilot;

            const accountStatusById: Record<string, unknown> = {};
            if (!isPrivilegedBypass && userProfileData) {
                const accountIdsToCheck = new Set<string>();
                if (Array.isArray(userProfileData.memberships)) {
                    for (const m of userProfileData.memberships) {
                        const accId = String(m?.accountId || '').trim();
                        if (accId) accountIdsToCheck.add(accId);
                    }
                }
                const primaryAccId = String(userProfileData.primaryAccountId || '').trim();
                const lastActiveAccId = String(userProfileData.lastActiveAccountId || '').trim();
                if (primaryAccId) accountIdsToCheck.add(primaryAccId);
                if (lastActiveAccId) accountIdsToCheck.add(lastActiveAccId);

                if (accountIdsToCheck.size > 0) {
                    const ids = Array.from(accountIdsToCheck).slice(0, 20);
                    await Promise.all(
                        ids.map(async (accId) => {
                            try {
                                const accSnap = await db.collection('accounts').doc(accId).get();
                                if (accSnap.exists) {
                                    const accData = accSnap.data() || {};
                                    accountStatusById[accId] = accData.status;
                                }
                            } catch {
                                // Fallback silencioso al estado en /users/{uid}
                            }
                        })
                    );
                }
            }

            const decision = resolveAccessLookupDecision({
                email: emailLower,
                exists: true,
                isPrivilegedBypass,
                accountStatusInput: {
                    userStatus: userProfileData?.status,
                    memberships: Array.isArray(userProfileData?.memberships) ? userProfileData.memberships : null,
                    primaryAccountId: userProfileData?.primaryAccountId,
                    lastActiveAccountId: userProfileData?.lastActiveAccountId,
                    accountStatusById,
                    authDisabled: authUserRecord?.disabled === true,
                },
            });

            return res.status(200).json({
                success: true,
                ...decision,
            });
        }

        const decision = resolveAccessLookupDecision({
            email: emailLower,
            exists: false,
        });

        return res.status(200).json({
            success: true,
            ...decision,
        });
    } catch (error: any) {
        console.error('[ACCESS] Error en lookupAccessIdentity:', error);
        return res.status(500).json({ error: 'No fue posible validar el identificador de acceso.' });
    }
};

/**
 * POST /api/auth/access/send-otp (requireAuth)
 * Paso 3 obligatorio en escritorio B2B/EDU/ADMIN/PILOT: envía clave dinámica de 6 dígitos por email.
 */
export const sendAccessEmailOtp = async (req: AuthRequest, res: Response) => {
    try {
        const uid = String(req.user?.uid || '').trim();
        const emailLower = String(req.user?.email || '').trim().toLowerCase();

        if (!uid || !emailLower) {
            return res.status(401).json({ error: 'Sesión verificada requerida para generar clave dinámica.' });
        }
        if (
            isReservedMinreportDomainEmail(emailLower) ||
            emailLower === 'dev@minreport.com' ||
            uid === 'dev-master-root-uid' ||
            isReservedSuperAdminIdentity({ emailLower, uid, claims: req.user || null })
        ) {
            return res.status(403).json({
                code: 'RESERVED_DOMAIN_SILENT_BLOCK',
            });
        }

        const nowMs = Date.now();
        const challengeRef = db.collection('auth_otp_challenges').doc(uid);
        const existingSnap = await challengeRef.get();

        if (existingSnap.exists) {
            const existing = existingSnap.data() || {};
            const lastSentAtMs = Number(existing.lastSentAtMs || 0);
            const notConsumed = existing.consumed === false;
            const notExpired = nowMs < Number(existing.expiresAtMs || 0);
            if (notConsumed && notExpired && nowMs - lastSentAtMs < OTP_RESEND_COOLDOWN_MS) {
                const retryAfterSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - (nowMs - lastSentAtMs)) / 1000);
                return res.status(429).json({
                    error: `Espere ${retryAfterSec} segundos antes de solicitar otra clave dinámica.`,
                    retryAfterSeconds: retryAfterSec,
                });
            }
        }

        const otpCode = generateSixDigitOtp();
        const otpHash = hashAccessOtp(uid, otpCode);
        const expiresAtMs = nowMs + OTP_TTL_MS;

        await challengeRef.set({
            uid,
            email: emailLower,
            otpHash,
            attempts: 0,
            consumed: false,
            createdAtMs: nowMs,
            lastSentAtMs: nowMs,
            expiresAtMs,
            ttlExpiresAt: computeShortTtlTimestamp(OTP_TTL_MS, nowMs),
        });

        await EmailService.sendEmail({
            from: 'MINREPORT Access <no-reply@minreport.com>',
            to: emailLower,
            subject: 'Clave Dinámica de Acceso MINREPORT',
            redactSensitiveOtp: true,
            html: `
                <div style="font-family: 'Atkinson Hyperlegible Next', system-ui, sans-serif; max-width: 560px; background: #FFFFFF; color: #0F172A; border: 1px solid #E2E8F0; padding: 34px 21px;">
                    <div style="border-bottom: 1px solid #E2E8F0; padding-bottom: 13px; margin-bottom: 21px;">
                        <span style="font-size: 11px; font-weight: 700; letter-spacing: 0.08em; color: #C68346; text-transform: uppercase;">
                            MINREPORT · CONTROL DE ACCESO SOBERANO
                        </span>
                        <h2 style="font-size: 18px; color: #0F172A; margin: 8px 0 0 0; text-transform: uppercase;">
                            Clave Dinámica de Verificación (Paso 3)
                        </h2>
                    </div>
                    <p style="font-size: 14px; color: #475569; line-height: 1.5; margin: 0 0 21px 0;">
                        Ingrese el siguiente código numérico de un solo uso para habilitar su terminal operativa:
                    </p>
                    <div style="background: #F8FAFC; border: 1px solid #E2E8F0; border-left: 4px solid #C68346; padding: 21px; text-align: center; margin-bottom: 21px;">
                        <span style="font-family: 'Atkinson Hyperlegible Mono', monospace; font-size: 30px; font-weight: 700; letter-spacing: 0.25em; color: #0F172A;">
                            ${otpCode}
                        </span>
                    </div>
                    <p style="font-size: 11px; font-family: monospace; color: #475569; margin: 0;">
                        VIGENCIA: 10 MINUTOS · REGIÓN SOUTHAMERICA-WEST1 · NO COMPARTA ESTE CÓDIGO.
                    </p>
                </div>
            `,
        });

        return res.status(200).json({
            success: true,
            expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
            maskedEmail: maskEmailAddress(emailLower),
        });
    } catch (error: any) {
        console.error('[ACCESS] Error en sendAccessEmailOtp:', error);
        return res.status(500).json({ error: 'Error al despachar la clave dinámica por correo electrónico.' });
    }
};

/**
 * POST /api/auth/access/verify-otp (requireAuth)
 * Valida la clave dinámica de 6 dígitos y habilita el despacho determinista por `accountTier`.
 */
export const verifyAccessEmailOtp = async (req: AuthRequest, res: Response) => {
    try {
        const uid = String(req.user?.uid || '').trim();
        const emailLower = String(req.user?.email || '').trim().toLowerCase();

        if (!uid || !emailLower) {
            return res.status(401).json({ error: 'Sesión Firebase requerida para verificar OTP.' });
        }
        if (
            isReservedMinreportDomainEmail(emailLower) ||
            emailLower === 'dev@minreport.com' ||
            uid === 'dev-master-root-uid' ||
            isReservedSuperAdminIdentity({ emailLower, uid, claims: req.user || null })
        ) {
            return res.status(403).json({ code: 'RESERVED_DOMAIN_SILENT_BLOCK' });
        }

        const parsed = VerifyAccessOtpSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Código OTP inválido.' });
        }

        const nowMs = Date.now();
        const challengeRef = db.collection('auth_otp_challenges').doc(uid);

        const txResult = await db.runTransaction(async (tx) => {
            const snap = await tx.get(challengeRef);
            const data = snap.exists ? (snap.data() as StoredOtpChallengeRecord) : null;
            const evalResult = evaluateOtpChallengeAttempt(data, uid, parsed.data.code, nowMs);

            if (!snap.exists) {
                return evalResult;
            }

            if (evalResult.ok) {
                tx.update(challengeRef, {
                    consumed: true,
                    verifiedAtMs: nowMs,
                    ttlExpiresAt: computeThirtyDayTtlTimestamp(nowMs),
                });
            } else {
                tx.update(challengeRef, {
                    attempts: evalResult.nextAttempts,
                    consumed: evalResult.shouldConsume,
                });
            }

            return evalResult;
        });

        if (!txResult.ok) {
            const statusMap: Record<NonNullable<OtpEvaluationResult['errorCode']>, { status: number; msg: string }> = {
                OTP_MISSING: { status: 404, msg: 'No existe un desafío activo. Solicite una nueva clave dinámica.' },
                OTP_CONSUMED: { status: 401, msg: 'La clave dinámica ya fue utilizada. Solicite un nuevo código.' },
                OTP_EXPIRED: { status: 401, msg: 'La clave dinámica ha expirado (10 min). Solicite un nuevo código.' },
                OTP_LOCKED: { status: 429, msg: 'Límite de intentos excedido. Solicite una nueva clave dinámica.' },
                OTP_INVALID: {
                    status: 401,
                    msg: `Clave dinámica incorrecta (intento ${txResult.nextAttempts}/${OTP_MAX_ATTEMPTS}).`,
                },
            };
            const failure = statusMap[txResult.errorCode || 'OTP_INVALID'];
            return res.status(failure.status).json({
                error: failure.msg,
                code: txResult.errorCode,
            });
        }

        await claimPendingOperatorInvitationsServerSide(uid, emailLower);

        const mfaOtpAt = Math.floor(nowMs / 1000);
        try {
            const authUser = await auth.getUser(uid);
            if (!authUser.emailVerified && typeof (auth as any).updateUser === 'function') {
                await auth.updateUser(uid, { emailVerified: true }).catch(() => {});
            }
            const prevClaims = authUser.customClaims || {};
            await auth.setCustomUserClaims(uid, {
                ...prevClaims,
                mfaOtpAt,
            });
        } catch (claimErr) {
            console.warn('[ACCESS] No se pudieron actualizar customClaims mfaOtpAt:', claimErr);
        }

        const { accountTier, role, b2bScope } = await resolveVerifiedAccountTier(uid, req.user || {});
        const redirectPath = resolveCanonicalHomePath({ accountTier, role, b2bScope });
        const verifiedAtIso = new Date(nowMs).toISOString();

        // Persistir marca verificada de 3er factor OTP en perfil/sesión de usuario (obligatorio B2B)
        await db
            .collection('users')
            .doc(uid)
            .set(
                {
                    otpVerifiedAt: nowMs,
                    otpVerifiedAtIso: verifiedAtIso,
                    lastMfaOtpAt: mfaOtpAt,
                    isMfaVerified: true,
                    lastLoginChannel: 'WEB',
                    updatedAt: nowMs,
                },
                { merge: true }
            )
            .catch((persistErr) => {
                console.warn('[ACCESS] No se pudo persistir otpVerifiedAt en /users/{uid}:', persistErr);
            });

        await AuditLedger.record({
            tenantId: String(req.headers['x-active-account-id'] || req.user?.activeAccountId || 'auth-access'),
            actorUid: uid,
            actorEmail: emailLower,
            action: 'ACCESS_OTP_VERIFIED',
            module: 'auth',
            targetEntity: uid,
            details: {
                accountTier,
                redirectPath,
                otpVerifiedAt: nowMs,
                channel: 'WEB',
                threeFactorLoginEnforced: accountTier === 4,
            },
            ipAddress: extractClientIp(req),
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            verified: true,
            verifiedAt: verifiedAtIso,
            otpVerifiedAt: nowMs,
            accountTier,
            redirectPath,
            mfaTicket: `${uid}:${mfaOtpAt}`,
            threeFactorEnforced: accountTier === 4,
        });
    } catch (error: any) {
        console.error('[ACCESS] Error en verifyAccessEmailOtp:', error);
        return res.status(500).json({ error: 'Fallo al verificar la clave dinámica de acceso.' });
    }
};

/**
 * POST /api/auth/access/apply
 * Registro unificado simplificado Multi-País (`4º B2B` y `5º EDU`) siempre en estado `PENDING_APPROVAL`.
 */
export const submitAccessOrgApplication = async (req: Request, res: Response) => {
    try {
        const preCheckEmail =
            req.body && typeof req.body === 'object' && typeof req.body.email === 'string'
                ? req.body.email.trim().toLowerCase()
                : '';
        if (isReservedMinreportDomainEmail(preCheckEmail)) {
            return res.status(403).json({
                code: 'RESERVED_DOMAIN_SILENT_BLOCK',
            });
        }

        const parsed = AccessOrgApplicationSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({
                error: parsed.error.issues[0]?.message || 'Error de validación en los datos de postulación.',
                details: parsed.error.format(),
            });
        }

        const data = parsed.data;
        const emailLower = data.email.toLowerCase().trim();
        const clientIp = extractClientIp(req);

        if (
            isReservedMinreportDomainEmail(emailLower) ||
            emailLower === 'dev@minreport.com' ||
            emailLower === 'admin@minreport.com' ||
            emailLower === env.SUPER_ADMIN_EMAIL.toLowerCase()
        ) {
            return res.status(403).json({
                code: 'RESERVED_DOMAIN_SILENT_BLOCK',
            });
        }

        // Impedir sobreescribir cuentas ya existentes en Firebase Auth o /users desde endpoint público (1 Email = 1 Cuenta)
        try {
            await auth.getUserByEmail(emailLower);
            return res.status(409).json({
                code: 'EMAIL_ALREADY_BOUND_TO_ACCOUNT',
                error: 'ACCESO_EXISTENTE: Este correo ya se encuentra vinculado a una cuenta. Inicie sesión desde el acceso de 3 pasos.',
            });
        } catch (err: any) {
            if (err?.code !== 'auth/user-not-found') {
                throw err;
            }
        }

        const existingUserByEmail = await db
            .collection('users')
            .where('email', '==', emailLower)
            .limit(1)
            .get();
        if (!existingUserByEmail.empty) {
            const uData = existingUserByEmail.docs[0].data() || {};
            const hasBoundMembership =
                Array.isArray(uData.memberships) &&
                uData.memberships.some((m: any) => {
                    const st = String(m?.status || 'ACTIVE').trim().toUpperCase();
                    return m?.accountId && st !== 'DELETED' && st !== 'REJECTED' && st !== 'REVOKED';
                });
            if (hasBoundMembership || uData.primaryAccountId) {
                return res.status(409).json({
                    code: 'EMAIL_ALREADY_BOUND_TO_ACCOUNT',
                    error: 'ACCESO_EXISTENTE: Este correo ya se encuentra vinculado a una cuenta MINREPORT.',
                });
            }
        }

        const isEdu = data.segment === 'EDU';
        const countryCode = data.countryCode.toUpperCase();
        const domainInfo = classifyEmailDomain(emailLower);

        let normalizedTaxId = '';
        let formattedTaxId = '';
        let companyName = '';
        let phoneNormalized = '';
        let resolvedOperationalTopology: 'SINGLE_SITE_INTEGRATED' | 'MULTI_SITE_SEGREGATED' | undefined;
        let resolvedDpaVersion = CURRENT_DPA_ART15_BIS_VERSION;
        let verifiedEmailException: CorporateEmailAuditedException | null = null;
        let emailPolicyCode = 'CORPORATE_DOMAIN_ALLOWED';

        if (data.segment === 'B2B') {
            if (data.corporateEmailExceptionId) {
                const exSnap = await db
                    .collection('corporate_email_exceptions')
                    .doc(data.corporateEmailExceptionId)
                    .get();
                if (exSnap.exists) {
                    const exData = exSnap.data() || {};
                    const allowedEmail = String(exData.allowedEmail || '').trim().toLowerCase();
                    if (
                        exData.status === 'APPROVED' &&
                        exData.approvedBySuperAdminUid &&
                        !exData.consumedAt &&
                        allowedEmail === emailLower
                    ) {
                        verifiedEmailException = {
                            approvedBySuperAdminUid: String(exData.approvedBySuperAdminUid),
                            approvedAt: exData.approvedAt ?? Date.now(),
                            reason: String(exData.reason || 'Excepción SUPER_ADMIN'),
                            auditLedgerId: exData.auditLedgerId ? String(exData.auditLedgerId) : undefined,
                            allowedEmail,
                            consumedAt: null,
                        };
                    }
                }
            }

            const emailPolicy = evaluateCorporateEmailPolicy(emailLower, {
                auditedException: verifiedEmailException,
            });
            if (!emailPolicy.allowed) {
                return res.status(403).json({
                    error: emailPolicy.reason || 'Correo particular rechazado por política B2B.',
                    code: emailPolicy.code,
                });
            }
            emailPolicyCode = emailPolicy.code;
            resolvedOperationalTopology = data.operationalTopology || 'SINGLE_SITE_INTEGRATED';
            resolvedDpaVersion = data.dpaVersion || CURRENT_DPA_ART15_BIS_VERSION;

            const taxCheck = validateTaxId(data.companyTaxId, countryCode);
            normalizedTaxId = taxCheck.normalized;
            formattedTaxId = taxCheck.formatted;
            companyName = data.businessName.trim();
            phoneNormalized = validateE164Phone(data.contactPhone).normalized;

            const duplicateTaxSnap = await db
                .collection('accounts')
                .where('taxId', '==', normalizedTaxId)
                .where('status', 'in', ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE'])
                .limit(1)
                .get();

            if (!duplicateTaxSnap.empty) {
                return res.status(409).json({
                    error: 'ENTIDAD_EXISTENTE: Ya existe una postulación o cuenta B2B registrada con ese identificador tributario.',
                });
            }
        } else {
            companyName = data.institutionName.trim();
            phoneNormalized = data.contactPhone ? validateE164Phone(data.contactPhone).normalized : '';
        }

        let hydratedEduInst: { id: string; name: string; logo: any; defaultMaxProjects: number } | null = null;
        if (data.segment === 'EDU') {
            const requestedInstId = String(data.eduInstitutionId || '').trim();
            if (requestedInstId) {
                const instSnap = await db.collection('edu_institutions').doc(requestedInstId).get();
                if (instSnap.exists) {
                    const instData = instSnap.data() || {};
                    if (instData.status === 'ACTIVE') {
                        hydratedEduInst = {
                            id: instSnap.id,
                            name: String(instData.name || data.institutionName).trim(),
                            logo: instData.eduInstitutionLogo ?? null,
                            defaultMaxProjects: Number(instData.defaultMaxProjects || 3),
                        };
                    }
                }
            }
            companyName = hydratedEduInst ? hydratedEduInst.name : data.institutionName.trim();
        }

        const duplicateEmailSnap = await db
            .collection('tenants')
            .where('email', '==', emailLower)
            .where('status', 'in', ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE'])
            .limit(1)
            .get();

        if (!duplicateEmailSnap.empty) {
            return res.status(409).json({
                error: 'ACCESO_EXISTENTE: Ya existe una solicitud en curso para este correo.',
            });
        }

        const userRecord = await auth.createUser({
            email: emailLower,
            displayName: data.fullName.trim(),
            password: data.password,
            emailVerified: false,
        });
        const uid = userRecord.uid;

        const nowMs = Date.now();
        const accountRef = db.collection('accounts').doc();
        const accountId = accountRef.id;
        const assignedRole = isEdu ? data.eduRole : 'OWNER';
        const eduOperational = Boolean(isEdu && hydratedEduInst);

        const accountDoc: Record<string, any> = {
            id: accountId,
            name: companyName,
            type: isEdu ? 'EDUCATIONAL' : 'BUSINESS',
            classification: isEdu ? 'edu' : 'b2b',
            country: countryCode,
            countryCode,
            ...(normalizedTaxId ? { taxId: normalizedTaxId, taxIdFormatted: formattedTaxId } : {}),
            status: 'PENDING_APPROVAL',
            ownerId: uid,
            isEduSandbox: isEdu,
            hasInitialPassword: true,
            ...(!isEdu && resolvedOperationalTopology
                ? {
                      operationalTopology: resolvedOperationalTopology,
                      ...(data.segment === 'B2B' && data.tradeName ? { tradeName: data.tradeName.trim() } : {}),
                      ...(data.segment === 'B2B' && Array.isArray(data.siiActivityCodes) && data.siiActivityCodes.length > 0
                          ? { siiActivityCodes: data.siiActivityCodes }
                          : {}),
                      ...(data.segment === 'B2B' && data.legalAddress ? { legalAddress: data.legalAddress } : {}),
                      ...(verifiedEmailException ? { corporateEmailException: verifiedEmailException } : {}),
                      securityPolicy: {
                          requireThreeFactorLoginOtp: true,
                          requireAdminStepUpOtp: true,
                          blockPersonalEmailDomains: true,
                          emailPolicyCode,
                      },
                  }
                : {}),
            ...(isEdu ? { academicRole: data.eduRole } : {}),
            ...(hydratedEduInst
                ? {
                      eduInstitutionId: hydratedEduInst.id,
                      eduInstitutionName: hydratedEduInst.name,
                      eduInstitutionLogo: hydratedEduInst.logo,
                  }
                : {}),
            licensing: {
                maxUsers: isEdu ? 1 : 50,
                allowInternalUsers: !isEdu,
                isCommercial: !isEdu,
                watermarkRequired: isEdu,
            },
            contract: {
                plan: isEdu ? 'ACADEMIC_SANDBOX' : 'CORE_BASE',
                status: 'PENDING_APPROVAL',
                billingCycle: 'MENSUAL',
                activeModules: {
                    opermaq: eduOperational,
                    stockpile: false,
                    supply: false,
                },
            },
            entitlements: isEdu
                ? {
                      basePackage: 'ACADEMIC_SANDBOX',
                      addonModules: {
                          opermaq: { active: eduOperational, updatedAt: nowMs },
                          stockpile: { active: false, updatedAt: nowMs },
                          supply: { active: false, updatedAt: nowMs },
                      },
                      maxProjects: hydratedEduInst?.defaultMaxProjects ?? 3,
                  }
                : {
                      basePackage: 'CORE_BASE',
                      maxProjects: resolvedOperationalTopology === 'SINGLE_SITE_INTEGRATED' ? 1 : null,
                      addonModules: {
                          opermaq: { active: false },
                          stockpile: { active: false },
                          supply: { active: false },
                      },
                  },
            enabledPlugins: eduOperational ? ['opermaq'] : [],
            mandatario: {
                fullName: data.fullName.trim(),
                jobTitle: isEdu ? data.eduRole : 'OWNER',
            },
            ...(isEdu && data.credentialCasSha256 ? { credentialCasSha256: data.credentialCasSha256 } : {}),
            compliance: {
                law: 'Ley N° 19.628 y Nueva Ley N° 21.719 (Protección de Datos Personales Chile)',
                privacyPolicyVersion: '2026.2',
                termsAccepted: true,
                termsAcceptedAt: nowMs,
                ...(!isEdu
                    ? {
                          dpaArt15BisAccepted: true,
                          dpaArt15BisVersion: resolvedDpaVersion,
                          dpaArt15BisAcceptedAt: nowMs,
                          dpaRoleAllocation: 'CLIENT_CONTROLLER_MINREPORT_PROCESSOR',
                      }
                    : {}),
                region: 'southamerica-west1',
            },
            domainClassification: domainInfo.classification,
            createdAt: nowMs,
            updatedAt: nowMs,
        };

        if (data.segment === 'B2B' && data.corporateEmailExceptionId && verifiedEmailException) {
            const exceptionRef = db
                .collection('corporate_email_exceptions')
                .doc(data.corporateEmailExceptionId);
            await db.runTransaction(async (tx) => {
                const freshExSnap = await tx.get(exceptionRef);
                const freshEx = freshExSnap.exists ? freshExSnap.data() || {} : null;
                if (
                    !freshEx ||
                    freshEx.status !== 'APPROVED' ||
                    freshEx.consumedAt ||
                    String(freshEx.allowedEmail || '').trim().toLowerCase() !== emailLower
                ) {
                    throw new Error('CORPORATE_EMAIL_EXCEPTION_ALREADY_CONSUMED');
                }
                tx.update(exceptionRef, {
                    consumedAt: nowMs,
                    consumedByUid: uid,
                    consumedByAccountId: accountId,
                });
                tx.set(accountRef, accountDoc);
            });
        } else {
            await accountRef.set(accountDoc);
        }

        await accountRef.collection('legal_private').doc('kyc').set(
            {
                accountId,
                countryCode,
                legalName: companyName,
                ...(normalizedTaxId ? { taxId: normalizedTaxId } : {}),
                commercialContact: {
                    fullName: data.fullName.trim(),
                    corporateEmail: emailLower,
                    ...(phoneNormalized ? { phoneE164: phoneNormalized } : {}),
                    jobTitle: isEdu ? data.eduRole : 'OWNER',
                },
                mandatario: {
                    fullName: data.fullName.trim(),
                    email: emailLower,
                    ...(phoneNormalized ? { phone: phoneNormalized } : {}),
                    jobTitle: isEdu ? data.eduRole : 'OWNER',
                    ipAddress: clientIp,
                },
                kycStatus: 'DRAFT',
                createdAt: nowMs,
                updatedAt: nowMs,
            },
            { merge: true }
        );

        await accountRef.collection('members').doc(uid).set({
            id: uid,
            userId: uid,
            fullName: data.fullName.trim(),
            email: emailLower,
            role: assignedRole,
            ...(!isEdu
                ? {
                      b2bScope: 'CONTRACTUAL_ADMIN',
                      assignedProjectIds: [],
                  }
                : {}),
            status: 'PENDING_APPROVAL',
            countryCode,
            joinedAt: nowMs,
            isOwner: !isEdu,
        });

        await db.collection('users').doc(uid).set(
            {
                uid,
                email: emailLower,
                fullName: data.fullName.trim(),
                displayName: data.fullName.trim(),
                role: assignedRole,
                classification: isEdu ? 'edu' : 'b2b',
                countryCode,
                status: 'PENDING_APPROVAL',
                primaryAccountId: accountId,
                lastActiveAccountId: accountId,
                memberships: [
                    {
                        accountId,
                        accountName: companyName,
                        role: assignedRole,
                        ...(!isEdu && resolvedOperationalTopology
                            ? {
                                  operationalTopology: resolvedOperationalTopology,
                                  b2bScope: 'CONTRACTUAL_ADMIN',
                                  assignedProjectIds: [],
                              }
                            : {}),
                        type: isEdu ? 'EDUCATIONAL' : 'BUSINESS',
                        status: 'PENDING_APPROVAL',
                        countryCode,
                        joinedAt: nowMs,
                    },
                ],
                createdAt: nowMs,
                updatedAt: nowMs,
            },
            { merge: true }
        );

        await db.collection('tenants').doc(accountId).set({
            ...accountDoc,
            email: emailLower,
            company_name: companyName,
            ...(isEdu ? { institution_name: companyName } : {}),
            ...(normalizedTaxId ? { rut: normalizedTaxId } : {}),
            status: 'PENDING_APPROVAL',
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        await AuditLedger.record({
            tenantId: accountId,
            actorUid: uid,
            actorEmail: emailLower,
            action: 'SUBMIT_ACCESS_ORG_APPLICATION',
            module: isEdu ? 'edu' : 'b2b-core',
            targetEntity: accountId,
            details: {
                segment: data.segment,
                countryCode,
                role: assignedRole,
                status: 'PENDING_APPROVAL',
                channel: 'WEB',
                ...(!isEdu
                    ? {
                          operationalTopology: resolvedOperationalTopology,
                          dpaArt15BisAccepted: true,
                          dpaArt15BisVersion: resolvedDpaVersion,
                          emailPolicyCode,
                          rutHash: computeRutAuditHash(normalizedTaxId),
                      }
                    : {}),
            },
            ipAddress: clientIp,
        }).catch(() => {});

        return res.status(201).json({
            success: true,
            status: 'PENDING_APPROVAL',
            accountId,
            segment: data.segment,
            ...(resolvedOperationalTopology ? { operationalTopology: resolvedOperationalTopology } : {}),
            ...(!isEdu ? { dpaVersion: resolvedDpaVersion } : {}),
            message: 'Postulación registrada. Su cuenta permanece en revisión administrativa (2º ADMIN) antes de activar módulos.',
        });
    } catch (error: any) {
        console.error('[ACCESS] Error en submitAccessOrgApplication:', error);
        return res.status(500).json({ error: error?.message || 'Error procesando postulación de acceso.' });
    }
};

const PASSWORD_RESET_COOLDOWN_MS = 25 * 1000;
const STATIC_RESET_ALLOWED_ORIGINS = new Set<string>([
    'https://minreport-access.web.app',
    'https://minreport.com',
    'https://www.minreport.com',
    'https://minreport-8f2a8.web.app',
]);
const DEV_LOCAL_RESET_ORIGIN_REGEX =
    /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}):5173$/;

export function resolveSafeResetOrigin(req: Request): string {
    const fallback =
        (env.WEB_URL || '').trim().replace(/\/+$/, '') ||
        (env.NODE_ENV === 'production' ? 'https://minreport-access.web.app' : 'http://localhost:5173');
    const rawOrigin = String(req.headers.origin || '').trim().replace(/\/+$/, '');
    if (!rawOrigin) return fallback;

    const configuredWeb = (env.WEB_URL || '').trim().replace(/\/+$/, '');
    if (
        STATIC_RESET_ALLOWED_ORIGINS.has(rawOrigin) ||
        (configuredWeb && rawOrigin === configuredWeb) ||
        (env.NODE_ENV !== 'production' && DEV_LOCAL_RESET_ORIGIN_REGEX.test(rawOrigin))
    ) {
        return rawOrigin;
    }
    return fallback;
}

/**
 * POST /api/auth/access/password-reset
 * Genera enlace oficial con oobCode vía Firebase Admin SDK y lo despacha por EmailService (Resend)
 * hacia `/auth/action?mode=resetPassword&oobCode=...`, evitando dependencia del emulador cliente.
 */
export const requestAccessPasswordReset = async (req: Request, res: Response) => {
    try {
        const parsed = AccessLookupSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Correo inválido.' });
        }

        const emailLower = parsed.data.email.toLowerCase().trim();
        if (
            isReservedMinreportDomainEmail(emailLower) ||
            emailLower === 'dev@minreport.com' ||
            isReservedSuperAdminIdentity({ emailLower })
        ) {
            return res.status(403).json({
                code: 'RESERVED_DOMAIN_SILENT_BLOCK',
            });
        }

        const nowMs = Date.now();
        const emailHash = crypto.createHash('sha256').update(emailLower, 'utf8').digest('hex');
        const cooldownRef = db.collection('auth_password_reset_cooldowns').doc(emailHash);
        const cooldownSnap = await cooldownRef.get();
        if (cooldownSnap.exists) {
            const lastSentAtMs = Number(cooldownSnap.data()?.lastSentAtMs || 0);
            if (nowMs - lastSentAtMs < PASSWORD_RESET_COOLDOWN_MS) {
                const retryAfterSeconds = Math.ceil((PASSWORD_RESET_COOLDOWN_MS - (nowMs - lastSentAtMs)) / 1000);
                return res.status(429).json({
                    error: `Espere ${retryAfterSeconds} segundos antes de solicitar otro enlace.`,
                    retryAfterSeconds,
                });
            }
        }

        let userRecord: admin.auth.UserRecord;
        try {
            userRecord = await auth.getUserByEmail(emailLower);
        } catch (err: any) {
            if (err?.code === 'auth/user-not-found') {
                // Respuesta neutra sin enumeración de cuentas ni envío de correo
                return res.status(200).json({ success: true, cooldownSeconds: 25 });
            }
            throw err;
        }
        if (
            isReservedSuperAdminIdentity({
                emailLower,
                uid: userRecord.uid,
                claims: (userRecord.customClaims || {}) as Record<string, any>,
            })
        ) {
            return res.status(403).json({
                code: 'RESERVED_DOMAIN_SILENT_BLOCK',
            });
        }

        const rawFirebaseLink = await auth.generatePasswordResetLink(emailLower);
        const oobCode = new URL(rawFirebaseLink).searchParams.get('oobCode');
        if (!oobCode) {
            throw new Error('No fue posible extraer el código de restablecimiento.');
        }

        const origin = resolveSafeResetOrigin(req);
        const resetUrl = `${origin}/auth/action?mode=resetPassword&oobCode=${encodeURIComponent(oobCode)}`;

        await cooldownRef.set({
            lastSentAtMs: nowMs,
            ttlExpiresAt: computeShortTtlTimestamp(PASSWORD_RESET_COOLDOWN_MS, nowMs),
        });

        await EmailService.sendEmail({
            from: 'MINREPORT Access <no-reply@minreport.com>',
            to: emailLower,
            subject: 'Restablecimiento de Clave MINREPORT',
            html: `
                <div style="font-family: 'Atkinson Hyperlegible Next', system-ui, sans-serif; max-width: 560px; background: #FFFFFF; color: #0F172A; border: 1px solid #E2E8F0; padding: 34px 21px;">
                    <div style="border-bottom: 1px solid #E2E8F0; padding-bottom: 13px; margin-bottom: 21px;">
                        <span style="font-size: 11px; font-weight: 700; letter-spacing: 0.08em; color: #C68346; text-transform: uppercase;">
                            MINREPORT · CONTROL DE ACCESO SOBERANO
                        </span>
                        <h2 style="font-size: 18px; color: #0F172A; margin: 8px 0 0 0; text-transform: uppercase;">
                            Restablecimiento de Clave
                        </h2>
                    </div>
                    <p style="font-size: 14px; color: #475569; line-height: 1.5; margin: 0 0 21px 0;">
                        Utilice el siguiente enlace de un solo uso para definir una nueva clave en su cuenta MINREPORT:
                    </p>
                    <div style="margin-bottom: 21px;">
                        <a href="${resetUrl}" style="display: inline-block; background: #C68346; color: #000000; font-family: 'Atkinson Hyperlegible Mono', monospace; font-size: 13px; font-weight: 700; text-decoration: none; padding: 13px 21px; text-transform: uppercase;">
                            RESTABLECER CLAVE
                        </a>
                    </div>
                    <p style="font-size: 11px; font-family: 'Atkinson Hyperlegible Mono', monospace; color: #475569; word-break: break-all; margin: 0 0 13px 0;">
                        ${resetUrl}
                    </p>
                    <p style="font-size: 11px; font-family: monospace; color: #475569; margin: 0;">
                        REGIÓN SOUTHAMERICA-WEST1 · ENLACE DE UN SOLO USO.
                    </p>
                </div>
            `,
        });

        await AuditLedger.record({
            tenantId: String(req.headers['x-active-account-id'] || 'auth-access'),
            actorUid: userRecord.uid,
            actorEmail: emailLower,
            action: 'ACCESS_PASSWORD_RESET_REQUESTED',
            module: 'auth',
            targetEntity: userRecord.uid,
            details: {
                channel: 'WEB',
                origin,
            },
            ipAddress: extractClientIp(req),
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            cooldownSeconds: Math.floor(PASSWORD_RESET_COOLDOWN_MS / 1000),
        });
    } catch (error: any) {
        console.error('[ACCESS] Error en requestAccessPasswordReset:', error?.message || error);
        return res.status(500).json({ error: 'No fue posible emitir el correo de recuperación.' });
    }
};
