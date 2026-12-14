import crypto from 'crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { db } from '../config/firebase';
import { env } from '../config/env';
import {
    AssignProjectManagerSchema,
    CommitHitlDocumentPayloadSchema,
    ComplianceAlertSchema,
    computeEffectiveLegalExpiryDate,
    CreateMiningProjectPayloadSchema,
    DynamicContractDigestSchema,
    EnamiPadronStatusSchema,
    EnamiReadinessReportSchema,
    evaluateMiningTenureFlags,
    ExtractProjectDocumentPayloadSchema,
    MiningProjectProfileSchema,
    MiningTenureSchema,
    PassiveModuleSnapshotSchema,
    RegulatoryStageSchema,
    SernageominMetadataSchema,
    StepUpOtpSendSchema,
    StepUpOtpVerifySchema,
    UpdateB2BAccountProfilePayloadSchema,
    UpdateCorporateKycPayloadSchema,
    UpdateMiningProjectPayloadSchema,
    UpgradeTopologySchema,
    UpsertMiningTenurePayloadSchema,
    type B2BScope,
    type EnamiReadinessItem,
    type MiningProjectProfile,
    type MiningTenure,
    type OperationalTopology,
} from '../contracts/mining-projects.contracts';
import { evaluatePilotExpiration } from '../contracts/session.contracts';
import { AuditLedger } from '../core/audit-ledger';
import { CasStorageService } from '../core/media/CasStorageService';
import { MiningLegalDocumentExtractorService } from '../core/mining/MiningLegalDocumentExtractorService';
import { computeStepUpPayloadHash, StepUpOtpService } from '../core/security/StepUpOtpService';
import { requireAuth } from '../middleware/auth';
import {
    aiRateLimiter,
    authRateLimiter,
    extractClientIp,
    mutationRateLimiter,
} from '../middleware/rateLimiter';
import {
    evaluateCorporateEmailPolicy,
    type CorporateEmailAuditedException,
} from '../utils/corporateEmailPolicy';
import { validateTaxId } from '../utils/taxIdValidator';

/**
 * CONTROLADOR SOBERANO B2B CHILE & PROYECTOS MINEROS (`/api/b2b/*`)
 *
 * Implementa Fase 1 — MVP Registro B2B y Proyectos Mineros (Chile):
 * - Step-Up OTP 6 dígitos por email (`admin_stepup_otp_challenges`) + HITL `"ACTUALIZAR"` + `AuditLedger`.
 * - KYC Nivel 1 aislado server-authoritative en `accounts/{accountId}/legal_private/kyc`.
 * - Topología `SINGLE_SITE_INTEGRATED` (bloqueo 2ª faena) vs `MULTI_SITE_SEGREGATED` (conversión guiada).
 * - Registro legal de faenas (`project_profiles`), propiedad minera (`mining_tenures`), extracción IA
 *   sobre CAS (`MiningLegalDocumentExtractorService`), commit HITL 1 a 1 (`legal_documents`,
 *   `commercial_offtake_digests`, `legal_private`, `compliance_alerts`).
 * - Asignación atómica 1:N de Gerente Operativo Titular/Suplente (`runTransaction`) + Interfaz Única Multi-Faena.
 * - Expediente Cruzado Automático ENAMI (`enami-readiness`) y alertas de cumplimiento.
 */

const b2bProjectsRouter = Router();

interface ResolvedB2BContext {
    uid: string;
    email: string;
    tenantId: string;
    accountData: Record<string, any>;
    operationalTopology: OperationalTopology;
    maxSites: number;
    role: string;
    b2bScope?: B2BScope;
    assignedProjectIds: string[];
    isSuperAdmin: boolean;
    isDevRoot: boolean;
    isAccountOwner: boolean;
    canAdminB2B: boolean;
}

interface B2BScopedRequest extends Request {
    user?: any;
    b2bContext?: ResolvedB2BContext;
}

function normalizeTopology(raw: unknown): OperationalTopology {
    const val = String(raw || '').trim().toUpperCase();
    return val === 'MULTI_SITE_SEGREGATED' ? 'MULTI_SITE_SEGREGATED' : 'SINGLE_SITE_INTEGRATED';
}

function normalizeB2BScope(raw: unknown): B2BScope | undefined {
    const val = String(raw || '').trim().toUpperCase();
    if (
        val === 'CONTRACTUAL_ADMIN' ||
        val === 'OPERATIONS_MANAGER' ||
        val === 'FIELD_WORKER' ||
        val === 'SITE_AUDITOR'
    ) {
        return val;
    }
    return undefined;
}

function buildPassiveModuleSnapshot(
    project: Partial<MiningProjectProfile> & { projectId: string; tenantId: string; projectName: string }
) {
    return PassiveModuleSnapshotSchema.parse({
        projectId: project.projectId,
        tenantId: project.tenantId,
        projectName: project.projectName,
        operationalStatus: project.operationalStatus || 'ACTIVE',
        regulatoryStage: project.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
        authorizedMonthlyTpm: project.sernageomin?.authorizedMonthlyTpm ?? null,
        effectiveManagerUid:
            project.effectiveManagerUid ??
            project.actingManagerUid ??
            project.primaryManagerUid ??
            null,
        assignedMemberIds: Array.isArray(project.assignedMemberIds) ? project.assignedMemberIds : [],
        updatedAt: new Date().toISOString(),
    });
}

function resolveEffectiveManagerUid(params: {
    primaryManagerUid?: string | null;
    actingManagerUid?: string | null;
    actingValidUntil?: string | null;
    nowMs?: number;
}): string | null {
    const nowMs = params.nowMs ?? Date.now();
    const acting = String(params.actingManagerUid || '').trim();
    if (acting) {
        const untilRaw = String(params.actingValidUntil || '').trim();
        if (!untilRaw) return acting;
        const untilMs = Date.parse(untilRaw.length === 10 ? `${untilRaw}T23:59:59.999Z` : untilRaw);
        if (Number.isFinite(untilMs) && untilMs >= nowMs) {
            return acting;
        }
    }
    const primary = String(params.primaryManagerUid || '').trim();
    return primary || null;
}

/**
 * Middleware dedicado de resolución multi-tenant B2B Core (independiente de `opermaq` entitlements).
 */
async function resolveB2BRequestContext(
    req: B2BScopedRequest,
    res: Response,
    next: NextFunction
) {
    try {
        const user = req.user || {};
        const uid = String(user.uid || '').trim();
        if (!uid) {
            return res.status(401).json({ error: 'Sesión autenticada requerida.' });
        }

        const email = String(user.email || '').trim().toLowerCase();
        const emailVerifiedOk = user.email_verified !== false;
        const tokenRole = String(user.role || '').trim().toUpperCase();

        const isDevRoot =
            user.isMasterDev === true ||
            tokenRole === 'DEV_ROOT' ||
            uid === 'dev-master-root-uid' ||
            (emailVerifiedOk && email === 'dev@minreport.com');

        const isSuperAdmin =
            !isDevRoot &&
            (user.admin === true ||
                tokenRole === 'SUPER_ADMIN' ||
                uid === 'super-admin-uid' ||
                (emailVerifiedOk &&
                    (email === 'admin@minreport.com' || email === env.SUPER_ADMIN_EMAIL.toLowerCase())));

        const userSnap = await db.collection('users').doc(uid).get().catch(() => null);
        const userData = userSnap?.exists ? userSnap.data() || {} : {};
        const userRoleUpper = String(userData.role || '').trim().toUpperCase();
        const userClassLower = String(user.classification || userData.classification || '')
            .trim()
            .toLowerCase();
        const userStatusUpper = String(userData.status || 'ACTIVE').trim().toUpperCase();

        if (
            !isSuperAdmin &&
            !isDevRoot &&
            (userStatusUpper === 'SUSPENDED' ||
                userStatusUpper === 'REVOKED' ||
                userStatusUpper === 'INACTIVE' ||
                userStatusUpper === 'DELETED')
        ) {
            return res.status(403).json({
                error: `Usuario en estado ${userStatusUpper}.`,
                code: `USER_${userStatusUpper}`,
            });
        }

        const isEduUser =
            !isSuperAdmin &&
            !isDevRoot &&
            (user.isEduSandbox === true ||
                userData.isEduSandbox === true ||
                userClassLower === 'edu' ||
                tokenRole === 'STUDENT' ||
                tokenRole === 'PROFESSOR' ||
                userRoleUpper === 'STUDENT' ||
                userRoleUpper === 'PROFESSOR');
        if (isEduUser) {
            return res.status(403).json({
                error: 'Entorno 5º EDU aislado: acceso denegado al módulo B2B.',
                code: 'EDU_SANDBOX_FORBIDDEN',
            });
        }

        const isTestPilot =
            !isSuperAdmin &&
            !isDevRoot &&
            (tokenRole === 'TEST_PILOT' ||
                userRoleUpper === 'TEST_PILOT' ||
                user.isTestPilot === true ||
                userClassLower === 'test-pilot');

        if (isTestPilot) {
            const candidatePilotExpiry = user.pilotExpiresAt ?? userData.pilotExpiresAt;
            let isPilotExpired = evaluatePilotExpiration(candidatePilotExpiry);
            if (!isPilotExpired) {
                const pilotsSnap = await db
                    .collection('test_pilots')
                    .where('userId', '==', uid)
                    .get()
                    .catch(() => null);
                if (pilotsSnap && !pilotsSnap.empty) {
                    const docs = pilotsSnap.docs.map((d) => d.data() || {});
                    const activeDocs = docs.filter(
                        (p) => String(p.status || '').toUpperCase() === 'ACTIVE'
                    );
                    if (
                        activeDocs.length > 0 &&
                        activeDocs.every((p) => evaluatePilotExpiration(p.expiresAt))
                    ) {
                        isPilotExpired = true;
                    }
                }
            }
            if (isPilotExpired) {
                return res.status(403).json({
                    error: 'Cuenta 3º TEST-PILOT expirada.',
                    code: 'PILOT_ACCOUNT_EXPIRED',
                });
            }
        }

        const requestedTenantId = String(
            req.headers['x-active-account-id'] ||
                req.headers['x-tenant-id'] ||
                req.body?.tenantId ||
                req.body?.accountId ||
                req.query?.tenantId ||
                ''
        ).trim();

        const resolvedTenantId =
            requestedTenantId ||
            String(user.activeAccountId || '').trim() ||
            String(userData.lastActiveAccountId || '').trim() ||
            String(userData.primaryAccountId || '').trim() ||
            String(userData.memberships?.[0]?.accountId || '').trim();

        if (!resolvedTenantId) {
            return res.status(403).json({
                error: 'No se pudo determinar la cuenta B2B activa (X-Active-Account-Id).',
                code: 'TENANT_REQUIRED',
            });
        }

        if (isTestPilot && !resolvedTenantId.startsWith('pilot-')) {
            return res.status(403).json({
                error: 'Aislamiento TEST-PILOT: acceso denegado fuera del sandbox pilot-*.',
                code: 'PILOT_SANDBOX_ISOLATION',
            });
        }

        const accSnap = await db.collection('accounts').doc(resolvedTenantId).get();
        if (!accSnap.exists) {
            return res.status(404).json({
                error: 'Cuenta B2B no encontrada.',
                code: 'ACCOUNT_NOT_FOUND',
            });
        }

        const accountData = accSnap.data() || {};
        const accountType = String(accountData.type || '').trim().toUpperCase();
        const accountClass = String(accountData.classification || '').trim().toLowerCase();
        if (
            !isSuperAdmin &&
            !isDevRoot &&
            (accountData.isEduSandbox === true ||
                accountType === 'EDUCATIONAL' ||
                accountClass === 'edu')
        ) {
            return res.status(403).json({
                error: 'Entorno 5º EDU aislado: acceso denegado al módulo B2B.',
                code: 'EDU_SANDBOX_FORBIDDEN',
            });
        }

        if (isTestPilot) {
            const accountIsPilot =
                resolvedTenantId.startsWith('pilot-') ||
                accountData.isTestPilot === true ||
                accountClass === 'test-pilot';
            if (!accountIsPilot) {
                return res.status(403).json({
                    error: 'Aislamiento TEST-PILOT: cuenta fuera de sandbox autorizado.',
                    code: 'PILOT_SANDBOX_ISOLATION',
                });
            }
            if (accountData.pilotExpiresAt && evaluatePilotExpiration(accountData.pilotExpiresAt)) {
                return res.status(403).json({
                    error: 'Cuenta 3º TEST-PILOT expirada.',
                    code: 'PILOT_ACCOUNT_EXPIRED',
                });
            }
        }

        const accountStatus = String(accountData.status || 'ACTIVE').trim().toUpperCase();
        if (
            !isSuperAdmin &&
            !isDevRoot &&
            (accountStatus === 'PENDING_APPROVAL' ||
                accountStatus === 'SUSPENDED' ||
                accountStatus === 'REJECTED' ||
                accountStatus === 'REVOKED')
        ) {
            return res.status(403).json({
                error: `Cuenta organizacional en estado ${accountStatus}.`,
                code: `ACCOUNT_${accountStatus}`,
            });
        }

        const memberSnap = await db
            .collection('accounts')
            .doc(resolvedTenantId)
            .collection('members')
            .doc(uid)
            .get()
            .catch(() => null);
        const memberData = memberSnap?.exists ? memberSnap.data() || {} : null;

        const memberStatus = String(memberData?.status || 'ACTIVE').trim().toUpperCase();
        const isMemberInactive = Boolean(
            memberData &&
                (memberStatus === 'SUSPENDED' ||
                    memberStatus === 'REVOKED' ||
                    memberStatus === 'INACTIVE' ||
                    memberStatus === 'DELETED')
        );
        if (!isSuperAdmin && !isDevRoot && isMemberInactive) {
            return res.status(403).json({
                error: `Membresía organizacional en estado ${memberStatus}.`,
                code: 'MEMBER_INACTIVE',
            });
        }

        const rawMembershipEntry = Array.isArray(userData.memberships)
            ? userData.memberships.find((m: any) => m?.accountId === resolvedTenantId)
            : undefined;
        const membershipStatus = String(rawMembershipEntry?.status || 'ACTIVE').trim().toUpperCase();
        const membership =
            rawMembershipEntry &&
            membershipStatus !== 'SUSPENDED' &&
            membershipStatus !== 'REVOKED' &&
            membershipStatus !== 'INACTIVE' &&
            membershipStatus !== 'DELETED'
                ? rawMembershipEntry
                : undefined;

        const hasActiveMember = Boolean(memberData && !isMemberInactive);
        const isAccountOwner = String(accountData.ownerId || '').trim() === uid;

        if (!isSuperAdmin && !isDevRoot && !isAccountOwner && !hasActiveMember && !membership) {
            return res.status(403).json({
                error: 'Acceso denegado: el usuario no pertenece a la cuenta B2B solicitada.',
                code: 'TENANT_ACCESS_DENIED',
            });
        }

        const role = String(
            memberData?.role ||
                membership?.role ||
                (isAccountOwner ? 'OWNER' : '') ||
                tokenRole ||
                'OPERATOR'
        )
            .trim()
            .toUpperCase();

        const b2bScope =
            normalizeB2BScope(memberData?.b2bScope) ||
            normalizeB2BScope(membership?.b2bScope) ||
            normalizeB2BScope(user.b2bScope) ||
            (isAccountOwner || role === 'OWNER' ? 'CONTRACTUAL_ADMIN' : undefined);

        const rawAssigned: unknown[] = Array.isArray(memberData?.assignedProjectIds)
            ? memberData.assignedProjectIds
            : Array.isArray(membership?.assignedProjectIds)
            ? membership.assignedProjectIds
            : [];
        const assignedProjectIds: string[] = Array.from(
            new Set(rawAssigned.map((p) => String(p || '').trim()).filter((p): p is string => p.length > 0))
        );

        const operationalTopology = normalizeTopology(accountData.operationalTopology);
        const maxSites =
            typeof accountData.maxSites === 'number' && accountData.maxSites > 0
                ? Math.floor(accountData.maxSites)
                : operationalTopology === 'MULTI_SITE_SEGREGATED'
                ? 25
                : 1;

        const isExplicitNonAdminScope =
            b2bScope === 'OPERATIONS_MANAGER' ||
            b2bScope === 'FIELD_WORKER' ||
            b2bScope === 'SITE_AUDITOR';

        const canAdminB2B =
            isSuperAdmin ||
            isDevRoot ||
            isAccountOwner ||
            b2bScope === 'CONTRACTUAL_ADMIN' ||
            (!isExplicitNonAdminScope &&
                (role === 'OWNER' ||
                    (role === 'ADMIN' && operationalTopology === 'SINGLE_SITE_INTEGRATED')));

        req.b2bContext = {
            uid,
            email: email || String(memberData?.email || userData.email || '').trim().toLowerCase(),
            tenantId: resolvedTenantId,
            accountData,
            operationalTopology,
            maxSites,
            role,
            b2bScope,
            assignedProjectIds,
            isSuperAdmin,
            isDevRoot,
            isAccountOwner,
            canAdminB2B,
        };

        return next();
    } catch (err: any) {
        console.error('[B2B-PROJECTS] Error resolviendo contexto B2B:', err?.message);
        return res.status(500).json({ error: 'Error resolviendo contexto de cuenta B2B.' });
    }
}

function requireContractualAdmin(req: B2BScopedRequest, res: Response, next: NextFunction) {
    const ctx = req.b2bContext;
    if (!ctx || !ctx.canAdminB2B) {
        return res.status(403).json({
            error: 'Acceso restringido a Administrador Contractual B2B (OWNER / CONTRACTUAL_ADMIN).',
            code: 'CONTRACTUAL_ADMIN_REQUIRED',
        });
    }
    return next();
}

function canAccessProject(ctx: ResolvedB2BContext, projectId: string, projectData?: Record<string, any>): boolean {
    if (ctx.canAdminB2B) return true;
    if (ctx.assignedProjectIds.includes(projectId)) return true;
    if (projectData) {
        const uid = ctx.uid;
        if (
            String(projectData.primaryManagerUid || '') === uid ||
            String(projectData.actingManagerUid || '') === uid ||
            String(projectData.effectiveManagerUid || '') === uid ||
            (Array.isArray(projectData.assignedMemberIds) && projectData.assignedMemberIds.includes(uid))
        ) {
            return true;
        }
    }
    return false;
}

function computeCanonicalRequestStepUpHash(
    req: Request
): { ok: true; payloadHash: string } | { ok: false; status: number; errorCode: string; error: string } {
    const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? { ...(req.body as Record<string, unknown>) }
            : {};
    delete rawBody.stepUpProof;
    delete rawBody.confirmationKeyword;
    delete rawBody.confirmKeyword;
    const payloadHash = computeStepUpPayloadHash(rawBody);
    const rawHeader = String(req.headers['x-stepup-payload-hash'] || '').trim().toLowerCase();
    if (rawHeader) {
        if (!/^[a-f0-9]{64}$/.test(rawHeader) || rawHeader !== payloadHash) {
            return {
                ok: false,
                status: 403,
                errorCode: 'STEPUP_CONTEXT_MISMATCH',
                error: 'El header X-StepUp-Payload-Hash no coincide con el payload canónico recibido.',
            };
        }
    }
    return { ok: true, payloadHash };
}

// Aplicar autenticación Firebase + contexto B2B a todas las rutas `/api/b2b/*`
b2bProjectsRouter.use(requireAuth, resolveB2BRequestContext);

// ═══════════════════════════════════════════════════════════════════════════════
// 1. STEP-UP OTP 6 DÍGITOS ADMIN B2B
// ═══════════════════════════════════════════════════════════════════════════════

function requireStepUpActorAccess(req: B2BScopedRequest, res: Response, next: NextFunction) {
    const ctx = req.b2bContext;
    if (!ctx) {
        return res.status(403).json({
            error: 'Acceso restringido a Administrador Contractual B2B (OWNER / CONTRACTUAL_ADMIN).',
            code: 'CONTRACTUAL_ADMIN_REQUIRED',
        });
    }
    const requestedActionType = String(req.body?.actionType || '').trim().toUpperCase();
    const isOpsManagerStaffStepUp =
        ctx.b2bScope === 'OPERATIONS_MANAGER' &&
        (requestedActionType === 'STAFF_MUTATION' ||
            (req.path.endsWith('/verify') && !requestedActionType));
    if (!ctx.canAdminB2B && !isOpsManagerStaffStepUp) {
        return res.status(403).json({
            error: 'Acceso restringido a Administrador Contractual B2B (OWNER / CONTRACTUAL_ADMIN).',
            code: 'CONTRACTUAL_ADMIN_REQUIRED',
        });
    }
    return next();
}

/**
 * POST /api/b2b/admin/stepup-otp/send
 */
b2bProjectsRouter.post(
    '/admin/stepup-otp/send',
    requireStepUpActorAccess,
    authRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = StepUpOtpSendSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Parámetros Step-Up OTP inválidos.',
                    details: parsed.error.format(),
                });
            }

            if (!ctx.email) {
                return res.status(400).json({
                    error: 'La cuenta administrativa requiere email corporativo verificado para Step-Up OTP.',
                });
            }

            const result = await StepUpOtpService.sendChallenge({
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: parsed.data.actionType,
                payloadHash: parsed.data.payloadHash,
                ipAddress: extractClientIp(req),
                channel: 'WEB',
            });

            return res.status(200).json({
                success: true,
                ...result,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error enviando código Step-Up OTP.' });
        }
    }
);

/**
 * POST /api/b2b/admin/stepup-otp/verify
 */
b2bProjectsRouter.post(
    '/admin/stepup-otp/verify',
    requireStepUpActorAccess,
    authRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = StepUpOtpVerifySchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Parámetros de verificación Step-Up OTP inválidos.',
                    details: parsed.error.format(),
                });
            }

            const result = await StepUpOtpService.verifyChallenge({
                challengeId: parsed.data.challengeId,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                code: parsed.data.code,
                actionType: parsed.data.actionType,
                payloadHash: parsed.data.payloadHash,
                ipAddress: extractClientIp(req),
                channel: 'WEB',
            });

            if (!result.ok) {
                return res.status(result.status).json({
                    error: result.error,
                    code: result.errorCode,
                });
            }

            return res.status(200).json({
                success: true,
                challengeId: result.challengeId,
                stepUpProof: result.stepUpProof,
                proofExpiresInSeconds: result.proofExpiresInSeconds,
                verifiedAt: result.verifiedAt,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error verificando código Step-Up OTP.' });
        }
    }
);

// ═══════════════════════════════════════════════════════════════════════════════
// 2. PERFIL CORPORATIVO B2B, KYC NIVEL 1 Y TOPOLOGÍA 1 ➔ >1 FAENA
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * PATCH /api/b2b/account/profile
 * Actualización server-authoritative del perfil legal/comercial de la cuenta B2B con Step-Up OTP (`ACCOUNT_PROFILE_UPDATE`),
 * validación Zod estricta, sincronización atómica `accounts/{tenantId}` + `tenants/{tenantId}` y sello en `AuditLedger`.
 */
b2bProjectsRouter.patch(
    '/account/profile',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = UpdateB2BAccountProfilePayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de perfil corporativo B2B inválido.',
                    details: parsed.error.format(),
                });
            }

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            const payload = parsed.data;
            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof: payload.stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'ACCOUNT_PROFILE_UPDATE',
                payloadHash: hashCheck.payloadHash,
                ipAddress: extractClientIp(req),
                channel: 'WEB',
            });
            if (!stepUpRes.ok) {
                return res.status(stepUpRes.status).json({
                    error: stepUpRes.error,
                    code: stepUpRes.errorCode,
                });
            }

            const nowIso = new Date().toISOString();
            const normalizedDomain = payload.email_domain.trim().toLowerCase();
            const accountPatch: Record<string, any> = {
                name: payload.name,
                legalName: payload.name,
                nombreFantasia: payload.nombreFantasia,
                tradeName: payload.nombreFantasia,
                giro: payload.giro,
                direccionComercial: payload.direccionComercial,
                commune: payload.commune,
                city: payload.city,
                region: payload.region,
                direccionSucursal: payload.direccionSucursal,
                postal_code: payload.postal_code,
                emailComercial: payload.emailComercial,
                emailTributario: payload.emailTributario,
                email_domain: normalizedDomain,
                telefonoPrincipal: payload.telefonoPrincipal,
                telefonoSecundario: payload.telefonoSecundario,
                updatedAt: nowIso,
                updatedByUid: ctx.uid,
                lastProfileStepUpChallengeId: stepUpRes.stepUpChallengeId,
            };

            if (payload.geoFix !== undefined) {
                accountPatch.geoFix = payload.geoFix;
            }
            if (payload.logoCleared || payload.corporateLogo === null) {
                accountPatch.corporateLogo = null;
                accountPatch.coBrandingLogoUrl = null;
            } else if (payload.corporateLogo) {
                accountPatch.corporateLogo = payload.corporateLogo;
                accountPatch.coBrandingLogoUrl = payload.corporateLogo.downloadUrl;
            }

            const accountRef = db.collection('accounts').doc(ctx.tenantId);
            const tenantRef = db.collection('tenants').doc(ctx.tenantId);

            await db.runTransaction(async (tx) => {
                const tenantSnap = await tx.get(tenantRef);
                tx.set(accountRef, accountPatch, { merge: true });
                if (tenantSnap.exists) {
                    tx.update(tenantRef, {
                        company_name: payload.name,
                        updatedAt: nowIso,
                    });
                } else {
                    tx.set(
                        tenantRef,
                        {
                            company_name: payload.name,
                            updatedAt: nowIso,
                        },
                        { merge: true }
                    );
                }
            });

            await AuditLedger.record({
                tenantId: ctx.tenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_ACCOUNT_PROFILE_UPDATED',
                module: 'b2b-core',
                targetEntity: `accounts/${ctx.tenantId}`,
                details: {
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    fieldsUpdated: Object.keys(accountPatch),
                    hasGeoFix: Boolean(payload.geoFix),
                    hasLogo: Boolean(payload.corporateLogo),
                    logoCleared: Boolean(payload.logoCleared),
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                account: {
                    id: ctx.tenantId,
                    ...accountPatch,
                },
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error actualizando perfil corporativo B2B.',
            });
        }
    }
);

/**
 * GET /api/b2b/account/kyc
 */
b2bProjectsRouter.get(
    '/account/kyc',
    requireContractualAdmin,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const kycSnap = await db
                .collection('accounts')
                .doc(ctx.tenantId)
                .collection('legal_private')
                .doc('kyc')
                .get();

            const kyc = kycSnap.exists ? kycSnap.data() || null : null;

            return res.status(200).json({
                success: true,
                accountId: ctx.tenantId,
                operationalTopology: ctx.operationalTopology,
                maxSites: ctx.maxSites,
                account: {
                    legalName: ctx.accountData.legalName || ctx.accountData.companyName || '',
                    tradeName: ctx.accountData.tradeName || '',
                    taxId: ctx.accountData.taxId || ctx.accountData.rut || '',
                    countryCode: ctx.accountData.countryCode || 'CL',
                    siiActivityCodes: Array.isArray(ctx.accountData.siiActivityCodes)
                        ? ctx.accountData.siiActivityCodes
                        : [],
                    dpaVersion: ctx.accountData.dpaVersion || null,
                    dpaAcceptedAt: ctx.accountData.dpaAcceptedAt || null,
                    kycLevel1Completed: Boolean(kycSnap.exists),
                },
                kyc,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error consultando KYC corporativo.' });
        }
    }
);

/**
 * PATCH /api/b2b/account/kyc
 * Server-authoritative en `accounts/{accountId}/legal_private/kyc` con Step-Up OTP + "ACTUALIZAR" + AuditLedger.
 */
b2bProjectsRouter.patch(
    '/account/kyc',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = UpdateCorporateKycPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload KYC Nivel 1 inválido.',
                    details: parsed.error.format(),
                });
            }

            const { stepUpProof, kyc } = parsed.data;

            // Validar RUT Módulo-11 del Representante Legal
            const repRutCheck = validateTaxId(kyc.legalRepresentative.taxId, 'CL');
            if (!repRutCheck.valid) {
                return res.status(400).json({
                    error: repRutCheck.reason || 'RUT del Representante Legal inválido (Módulo-11).',
                    code: 'INVALID_REPRESENTATIVE_RUT',
                });
            }

            // Validar política Cero Emails Particulares en contacto comercial
            const auditedException: CorporateEmailAuditedException | null =
                ctx.accountData.corporateEmailException &&
                typeof ctx.accountData.corporateEmailException === 'object'
                    ? (ctx.accountData.corporateEmailException as CorporateEmailAuditedException)
                    : null;
            const emailPolicy = evaluateCorporateEmailPolicy(kyc.commercialContact.corporateEmail, {
                auditedException,
            });
            if (!emailPolicy.allowed) {
                return res.status(400).json({
                    error: emailPolicy.reason || 'El correo de contacto comercial debe ser corporativo.',
                    code: emailPolicy.code || 'PERSONAL_EMAIL_FORBIDDEN',
                });
            }

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'KYC_UPDATE',
                payloadHash: hashCheck.payloadHash,
                ipAddress: extractClientIp(req),
                channel: 'WEB',
            });
            if (!stepUpRes.ok) {
                return res.status(stepUpRes.status).json({
                    error: stepUpRes.error,
                    code: stepUpRes.errorCode,
                });
            }

            const nowIso = new Date().toISOString();
            const kycRecord = {
                ...kyc,
                accountId: ctx.tenantId,
                countryCode: 'CL' as const,
                legalRepresentative: {
                    ...kyc.legalRepresentative,
                    taxId: repRutCheck.formatted,
                },
                commercialContact: {
                    ...kyc.commercialContact,
                    corporateEmail: emailPolicy.normalizedEmail,
                },
                updatedAt: nowIso,
                updatedByUid: ctx.uid,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            };

            const batch = db.batch();
            const kycRef = db
                .collection('accounts')
                .doc(ctx.tenantId)
                .collection('legal_private')
                .doc('kyc');
            const accountRef = db.collection('accounts').doc(ctx.tenantId);

            batch.set(kycRef, kycRecord, { merge: true });
            batch.set(
                accountRef,
                {
                    ...(kyc.legalName ? { legalName: kyc.legalName } : {}),
                    ...(kyc.tradeName !== undefined ? { tradeName: kyc.tradeName } : {}),
                    ...(Array.isArray(kyc.siiActivityCodes) && kyc.siiActivityCodes.length > 0
                        ? { siiActivityCodes: kyc.siiActivityCodes }
                        : {}),
                    kycLevel1Completed: true,
                    kycUpdatedAt: nowIso,
                    updatedAt: nowIso,
                },
                { merge: true }
            );
            await batch.commit();

            await AuditLedger.record({
                tenantId: ctx.tenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_KYC_LEVEL1_UPDATED',
                module: 'b2b-core',
                targetEntity: `accounts/${ctx.tenantId}/legal_private/kyc`,
                details: {
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                    powerRegistryType: kyc.legalRepresentative.powerRegistryType,
                    hasSiiFolderCas: Boolean(kyc.siiFolderCasSha256),
                    hasPowerDocCas: Boolean(kyc.legalRepresentative.powerDocCasSha256),
                    kycStatus: kycRecord.kycStatus,
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                kyc: kycRecord,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error actualizando KYC Nivel 1.' });
        }
    }
);

/**
 * POST /api/b2b/account/kyc/extract
 * Extracción asistida por IA sobre Carpeta SII / Poderes RES-CBR ya digeridos en CAS (cero escritura hasta HITL).
 */
b2bProjectsRouter.post(
    '/account/kyc/extract',
    requireContractualAdmin,
    aiRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = ExtractProjectDocumentPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Parámetros de extracción KYC inválidos.',
                    details: parsed.error.format(),
                });
            }

            const { casSha256, originalFilename, originalBytes, optimizedBytes, savingsPct, hintCategory } =
                parsed.data;

            const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(casSha256, {
                scope: 'TENANT_PRIVATE',
                tenantId: ctx.tenantId,
            });
            if (!registryEntry) {
                return res.status(404).json({
                    error: 'Documento CAS no encontrado en el espacio privado de la cuenta.',
                    code: 'CAS_DOCUMENT_NOT_FOUND',
                });
            }

            const blob = await CasStorageService.readCasBlob(registryEntry.storagePath, {
                scope: 'TENANT_PRIVATE',
                tenantId: ctx.tenantId,
            });
            if (!blob || !blob.buffer.length) {
                return res.status(404).json({ error: 'Binario PDF CAS no disponible.' });
            }

            const extraction = await MiningLegalDocumentExtractorService.extractFromPdfBuffer(
                blob.buffer,
                {
                    tenantId: ctx.tenantId,
                    accountTaxId: ctx.accountData.taxId || ctx.accountData.rut || null,
                    casSha256,
                    originalFilename: originalFilename || registryEntry.originalFilename,
                    originalBytes: originalBytes ?? registryEntry.originalBytes,
                    optimizedBytes: optimizedBytes ?? registryEntry.optimizedBytes,
                    savingsPct: savingsPct ?? registryEntry.savingsPct ?? 0,
                    accessTier: 'CONTRACTUAL_PRIVATE',
                    hintCategory: hintCategory || 'CARPETA_SII',
                }
            );

            return res.status(200).json({
                success: true,
                extraction,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error extrayendo antecedentes KYC desde PDF CAS.' });
        }
    }
);

/**
 * POST /api/b2b/account/upgrade-topology
 * Conversión guiada `SINGLE_SITE_INTEGRATED` ➔ `MULTI_SITE_SEGREGATED`.
 */
b2bProjectsRouter.post(
    '/account/upgrade-topology',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = UpgradeTopologySchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Parámetros de conversión de topología inválidos.',
                    details: parsed.error.format(),
                });
            }

            const {
                targetTopology,
                designatedManagerUid,
                designatedManagerEmail,
                designatedManagerName,
                stepUpProof,
            } = parsed.data;

            if (designatedManagerEmail) {
                const auditedException: CorporateEmailAuditedException | null =
                    ctx.accountData.corporateEmailException &&
                    typeof ctx.accountData.corporateEmailException === 'object'
                        ? (ctx.accountData.corporateEmailException as CorporateEmailAuditedException)
                        : null;
                const emailPolicy = evaluateCorporateEmailPolicy(designatedManagerEmail, {
                    auditedException,
                });
                if (!emailPolicy.allowed) {
                    return res.status(400).json({
                        error:
                            emailPolicy.reason ||
                            'El Gerente Operativo designado requiere email corporativo registrado.',
                        code: emailPolicy.code || 'PERSONAL_EMAIL_FORBIDDEN',
                    });
                }
            }

            if (designatedManagerUid && designatedManagerUid === ctx.uid) {
                return res.status(400).json({
                    error: 'En MULTI_SITE_SEGREGATED la cuenta Gerente Operativo debe ser independiente del Administrador Contractual B2B.',
                    code: 'SEGREGATION_CONFLICT',
                });
            }

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'TOPOLOGY_UPGRADE',
                payloadHash: hashCheck.payloadHash,
                ipAddress: extractClientIp(req),
                channel: 'WEB',
            });
            if (!stepUpRes.ok) {
                return res.status(stepUpRes.status).json({
                    error: stepUpRes.error,
                    code: stepUpRes.errorCode,
                });
            }

            const nowIso = new Date().toISOString();
            const nextMaxSites = Math.max(ctx.maxSites, 10);

            const projectsSnap = await db
                .collection('project_profiles')
                .where('tenantId', '==', ctx.tenantId)
                .get();
            const existingProjectIds = projectsSnap.docs.map((d) => d.id);

            await db.runTransaction(async (tx) => {
                const accountRef = db.collection('accounts').doc(ctx.tenantId);
                const adminMemberRef = accountRef.collection('members').doc(ctx.uid);
                const designatedMemberRef = designatedManagerUid
                    ? accountRef.collection('members').doc(designatedManagerUid)
                    : null;
                const designatedUserRef = designatedManagerUid
                    ? db.collection('users').doc(designatedManagerUid)
                    : null;

                const adminMemberSnap = await tx.get(adminMemberRef);
                const designatedMemberSnap = designatedMemberRef
                    ? await tx.get(designatedMemberRef)
                    : null;
                const designatedUserSnap = designatedUserRef
                    ? await tx.get(designatedUserRef)
                    : null;

                tx.set(
                    accountRef,
                    {
                        operationalTopology: targetTopology,
                        maxSites: nextMaxSites,
                        topologyUpgradedAt: nowIso,
                        topologyUpgradedByUid: ctx.uid,
                        updatedAt: nowIso,
                    },
                    { merge: true }
                );

                if (adminMemberSnap.exists) {
                    tx.set(
                        adminMemberRef,
                        {
                            b2bScope: 'CONTRACTUAL_ADMIN',
                            updatedAt: nowIso,
                        },
                        { merge: true }
                    );
                }

                if (designatedMemberRef && designatedMemberSnap?.exists && designatedManagerUid) {
                    const prevAssigned = Array.isArray(designatedMemberSnap.data()?.assignedProjectIds)
                        ? designatedMemberSnap.data()!.assignedProjectIds
                        : [];
                    const mergedAssigned = Array.from(new Set([...prevAssigned, ...existingProjectIds]));
                    tx.set(
                        designatedMemberRef,
                        {
                            b2bScope: 'OPERATIONS_MANAGER',
                            assignedProjectIds: mergedAssigned,
                            ...(designatedManagerName ? { displayName: designatedManagerName } : {}),
                            updatedAt: nowIso,
                        },
                        { merge: true }
                    );

                    if (designatedUserRef && designatedUserSnap?.exists) {
                        const uData = designatedUserSnap.data() || {};
                        const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                        const updatedMemberships = memberships.map((m: any) =>
                            m?.accountId === ctx.tenantId
                                ? {
                                      ...m,
                                      b2bScope: 'OPERATIONS_MANAGER',
                                      operationalTopology: targetTopology,
                                      assignedProjectIds: mergedAssigned,
                                      updatedAt: Date.now(),
                                  }
                                : m
                        );
                        tx.update(designatedUserRef, {
                            memberships: updatedMemberships,
                            updatedAt: Date.now(),
                        });
                    }

                    for (const projDoc of projectsSnap.docs) {
                        const pData = projDoc.data() || {};
                        if (!pData.primaryManagerUid || pData.primaryManagerUid === ctx.uid) {
                            const prevMembers = Array.isArray(pData.assignedMemberIds)
                                ? (pData.assignedMemberIds as string[])
                                : [];
                            const nextAssignedMembers = Array.from(
                                new Set([...prevMembers, designatedManagerUid])
                            );
                            const nextEffective = resolveEffectiveManagerUid({
                                primaryManagerUid: designatedManagerUid,
                                actingManagerUid: pData.actingManagerUid,
                                actingValidUntil: pData.actingValidUntil,
                            });
                            const nextSnapshot = buildPassiveModuleSnapshot({
                                projectId: projDoc.id,
                                tenantId: ctx.tenantId,
                                projectName: String(pData.projectName || projDoc.id),
                                operationalStatus: pData.operationalStatus || 'ACTIVE',
                                regulatoryStage: pData.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                                sernageomin: pData.sernageomin,
                                primaryManagerUid: designatedManagerUid,
                                actingManagerUid: pData.actingManagerUid,
                                effectiveManagerUid: nextEffective,
                                assignedMemberIds: nextAssignedMembers,
                            });
                            tx.set(
                                projDoc.ref,
                                {
                                    primaryManagerUid: designatedManagerUid,
                                    effectiveManagerUid: nextEffective,
                                    assignedMemberIds: nextAssignedMembers,
                                    passiveModuleSnapshot: nextSnapshot,
                                    updatedAt: nowIso,
                                },
                                { merge: true }
                            );
                        }
                    }
                }
            });

            await AuditLedger.record({
                tenantId: ctx.tenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_TOPOLOGY_UPGRADED',
                module: 'b2b-core',
                targetEntity: `accounts/${ctx.tenantId}`,
                details: {
                    previousTopology: ctx.operationalTopology,
                    targetTopology,
                    nextMaxSites,
                    designatedManagerUid: designatedManagerUid || null,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                operationalTopology: targetTopology,
                maxSites: nextMaxSites,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error convirtiendo topología operacional.' });
        }
    }
);

// ═══════════════════════════════════════════════════════════════════════════════
// 3. PROYECTOS / FAENAS MINERAS (`project_profiles`) + INTERFAZ ÚNICA MULTI-FAENA
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/b2b/projects
 */
b2bProjectsRouter.get('/projects', async (req: B2BScopedRequest, res: Response) => {
    try {
        const ctx = req.b2bContext!;
        const snap = await db
            .collection('project_profiles')
            .where('tenantId', '==', ctx.tenantId)
            .get();

        const projects = snap.docs
            .map((d) => ({ projectId: d.id, ...(d.data() || {}) }))
            .filter((p) => canAccessProject(ctx, p.projectId, p))
            .sort((a: any, b: any) =>
                String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
            );

        return res.status(200).json({
            success: true,
            operationalTopology: ctx.operationalTopology,
            maxSites: ctx.maxSites,
            projects,
        });
    } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Error listando proyectos mineros.' });
    }
});

/**
 * GET /api/b2b/projects/assigned
 * Interfaz Única Multi-Faena para `OPERATIONS_MANAGER` (y vista integrada en `SINGLE_SITE_INTEGRATED`).
 * Nunca expone KYC, Rep. Legal, Carpeta SII ni tarifas privadas de poderes de compra.
 */
b2bProjectsRouter.get('/projects/assigned', async (req: B2BScopedRequest, res: Response) => {
    try {
        const ctx = req.b2bContext!;
        const snap = await db
            .collection('project_profiles')
            .where('tenantId', '==', ctx.tenantId)
            .get();

        const candidateDocs = snap.docs.filter((doc) => {
            const p = doc.data() || {};
            if (ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' && ctx.canAdminB2B) {
                return true;
            }
            if (ctx.assignedProjectIds.includes(doc.id)) return true;
            if (
                String(p.primaryManagerUid || '') === ctx.uid ||
                String(p.actingManagerUid || '') === ctx.uid ||
                String(p.effectiveManagerUid || '') === ctx.uid
            ) {
                return true;
            }
            return ctx.isSuperAdmin || ctx.isDevRoot;
        });

        const assignedProjects = await Promise.all(
            candidateDocs.map(async (doc) => {
                const p = doc.data() || {};
                const [alertsSnap, tenuresSnap, docsSnap] = await Promise.all([
                    doc.ref.collection('compliance_alerts').limit(50).get().catch(() => null),
                    doc.ref.collection('mining_tenures').limit(50).get().catch(() => null),
                    doc.ref.collection('legal_documents').limit(50).get().catch(() => null),
                ]);

                const alerts = (alertsSnap?.docs || [])
                    .map((a) => ({ alertId: a.id, ...(a.data() || {}) }))
                    .filter((a: any) => String(a.status || 'OPEN').toUpperCase() !== 'RESOLVED');

                const tenures = (tenuresSnap?.docs || []).map((t) => {
                    const td = t.data() || {};
                    return {
                        tenureId: t.id,
                        concessionName: td.concessionName || '',
                        concessionType: td.concessionType || 'EXPLOITATION',
                        rolNacionalMinero: td.rolNacionalMinero || '',
                        surfaceHa: td.surfaceHa || 0,
                        crsDatum: td.crsDatum || 'SIRGAS-Chile',
                        exploitationTitleType: td.exploitationTitleType || 'OWNED',
                        cdvIssueDate: td.cdvIssueDate || null,
                        effectiveLegalExpiryDate: td.effectiveLegalExpiryDate || null,
                    };
                });

                const operationalDocs = (docsSnap?.docs || [])
                    .map((d) => ({ documentId: d.id, ...(d.data() || {}) }))
                    .filter((d: any) => String(d.accessTier || '').toUpperCase() !== 'CONTRACTUAL_PRIVATE');

                return {
                    projectId: doc.id,
                    tenantId: ctx.tenantId,
                    projectName: p.projectName || '',
                    projectCode: p.projectCode || '',
                    countryCode: p.countryCode || 'CL',
                    region: p.region || '',
                    commune: p.commune || '',
                    mineralTargets: Array.isArray(p.mineralTargets) ? p.mineralTargets : [],
                    geoFix: p.geoFix || null,
                    regulatoryStage: p.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                    operationalStatus: p.operationalStatus || 'ACTIVE',
                    primaryManagerUid: p.primaryManagerUid || null,
                    actingManagerUid: p.actingManagerUid || null,
                    actingValidUntil: p.actingValidUntil || null,
                    effectiveManagerUid: resolveEffectiveManagerUid({
                        primaryManagerUid: p.primaryManagerUid,
                        actingManagerUid: p.actingManagerUid,
                        actingValidUntil: p.actingValidUntil,
                    }),
                    assignedMemberIds: Array.isArray(p.assignedMemberIds) ? p.assignedMemberIds : [],
                    sernageomin: p.sernageomin || null,
                    enamiPadron: p.enamiPadron || null,
                    effectiveLegalExpiryDate: p.effectiveLegalExpiryDate || null,
                    tenures,
                    operationalDocuments: operationalDocs,
                    openAlertsCount: alerts.length,
                    criticalAlertsCount: alerts.filter((a: any) => a.severity === 'CRITICAL').length,
                    alerts,
                };
            })
        );

        return res.status(200).json({
            success: true,
            operationalTopology: ctx.operationalTopology,
            b2bScope: ctx.b2bScope || null,
            projects: assignedProjects,
        });
    } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Error cargando cabina multi-faena.' });
    }
});

/**
 * POST /api/b2b/projects
 * Crea proyecto/faena minera validando bloqueo de 2ª faena en `SINGLE_SITE_INTEGRATED` + Step-Up OTP + "ACTUALIZAR".
 */
b2bProjectsRouter.post(
    '/projects',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = CreateMiningProjectPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de creación de proyecto minero inválido.',
                    details: parsed.error.format(),
                });
            }

            const payload = parsed.data;

            // Regla de topología: en `SINGLE_SITE_INTEGRATED` se bloquea la creación de una 2ª faena
            const existingSnap = await db
                .collection('project_profiles')
                .where('tenantId', '==', ctx.tenantId)
                .get();
            const existingActive = existingSnap.docs.filter(
                (d) => String(d.data()?.operationalStatus || 'ACTIVE').toUpperCase() !== 'CLOSED'
            );

            if (ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' && existingActive.length >= 1) {
                return res.status(409).json({
                    error: 'La cuenta está configurada en modalidad 1 faena integrada (SINGLE_SITE_INTEGRATED). Complete la conversión a MULTI_SITE_SEGREGATED antes de registrar una segunda faena.',
                    code: 'TOPOLOGY_UPGRADE_REQUIRED',
                    currentTopology: ctx.operationalTopology,
                    existingActiveCount: existingActive.length,
                });
            }

            if (existingActive.length >= ctx.maxSites) {
                return res.status(409).json({
                    error: `Se alcanzó el límite de faenas activas (${ctx.maxSites}) configurado para la cuenta.`,
                    code: 'MAX_SITES_LIMIT_REACHED',
                    maxSites: ctx.maxSites,
                });
            }

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof: payload.stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'PROJECT_CREATE',
                payloadHash: hashCheck.payloadHash,
                ipAddress: extractClientIp(req),
                channel: 'WEB',
            });
            if (!stepUpRes.ok) {
                return res.status(stepUpRes.status).json({
                    error: stepUpRes.error,
                    code: stepUpRes.errorCode,
                });
            }

            const nowIso = new Date().toISOString();
            const projectId = `prj_${crypto.randomBytes(8).toString('hex')}`;
            const primaryManagerUid =
                payload.primaryManagerUid !== undefined
                    ? payload.primaryManagerUid
                    : ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED'
                    ? ctx.uid
                    : null;

            const sernageomin = {
                resolutionNumber: '',
                closurePlanResolution: '',
                closurePlanType: 'PENDING' as const,
                rcaNumber: '',
                ...(payload.sernageomin || {}),
            };
            const enamiPadron = {
                enrolled: false,
                padronNumber: '',
                enabledPlants: [] as string[],
                modality: 'NONE' as const,
                ...(payload.enamiPadron || {}),
            };

            const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                sernageomin.expiryDate ?? null,
                null
            );

            const projectDoc = MiningProjectProfileSchema.parse({
                projectId,
                tenantId: ctx.tenantId,
                projectName: payload.projectName,
                projectCode: payload.projectCode,
                countryCode: 'CL',
                region: payload.region,
                commune: payload.commune,
                mineralTargets: payload.mineralTargets,
                geoFix: payload.geoFix ?? null,
                regulatoryStage: payload.regulatoryStage,
                operationalStatus: payload.operationalStatus,
                primaryManagerUid,
                actingManagerUid: null,
                actingValidUntil: null,
                effectiveManagerUid: primaryManagerUid,
                assignedMemberIds: primaryManagerUid ? [primaryManagerUid] : [],
                sernageomin,
                enamiPadron,
                effectiveLegalExpiryDate,
                createdAt: nowIso,
                updatedAt: nowIso,
                createdByUid: ctx.uid,
            });

            const passiveModuleSnapshot = buildPassiveModuleSnapshot(projectDoc);
            const finalDoc: MiningProjectProfile = {
                ...projectDoc,
                passiveModuleSnapshot,
            };

            const projectRef = db.collection('project_profiles').doc(projectId);
            await db.runTransaction(async (tx) => {
                const memberRef = primaryManagerUid
                    ? db
                          .collection('accounts')
                          .doc(ctx.tenantId)
                          .collection('members')
                          .doc(primaryManagerUid)
                    : null;
                const userRef = primaryManagerUid
                    ? db.collection('users').doc(primaryManagerUid)
                    : null;

                const mSnap = memberRef ? await tx.get(memberRef) : null;
                const uSnap = userRef ? await tx.get(userRef) : null;

                tx.set(projectRef, finalDoc);

                if (memberRef && mSnap?.exists) {
                    const prev = Array.isArray(mSnap.data()?.assignedProjectIds)
                        ? mSnap.data()!.assignedProjectIds
                        : [];
                    const mergedAssigned = Array.from(new Set([...prev, projectId]));
                    tx.set(
                        memberRef,
                        {
                            assignedProjectIds: mergedAssigned,
                            updatedAt: nowIso,
                        },
                        { merge: true }
                    );

                    if (userRef && uSnap?.exists) {
                        const uData = uSnap.data() || {};
                        const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                        const updatedMemberships = memberships.map((m: any) => {
                            if (m?.accountId !== ctx.tenantId) return m;
                            const mPrev = Array.isArray(m?.assignedProjectIds)
                                ? m.assignedProjectIds
                                : [];
                            return {
                                ...m,
                                assignedProjectIds: Array.from(new Set([...mPrev, projectId])),
                                updatedAt: Date.now(),
                            };
                        });
                        tx.update(userRef, {
                            memberships: updatedMemberships,
                            updatedAt: Date.now(),
                        });
                    }
                } else if (userRef && uSnap?.exists) {
                    const uData = uSnap.data() || {};
                    const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                    const updatedMemberships = memberships.map((m: any) => {
                        if (m?.accountId !== ctx.tenantId) return m;
                        const mPrev = Array.isArray(m?.assignedProjectIds)
                            ? m.assignedProjectIds
                            : [];
                        return {
                            ...m,
                            assignedProjectIds: Array.from(new Set([...mPrev, projectId])),
                            updatedAt: Date.now(),
                        };
                    });
                    tx.update(userRef, {
                        memberships: updatedMemberships,
                        updatedAt: Date.now(),
                    });
                }
            });

            await AuditLedger.record({
                tenantId: ctx.tenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_MINING_PROJECT_CREATED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    projectName: finalDoc.projectName,
                    regulatoryStage: finalDoc.regulatoryStage,
                    operationalTopology: ctx.operationalTopology,
                    primaryManagerUid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(201).json({
                success: true,
                project: finalDoc,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error creando proyecto minero.' });
        }
    }
);

/**
 * GET /api/b2b/projects/:projectId
 */
b2bProjectsRouter.get('/projects/:projectId', async (req: B2BScopedRequest, res: Response) => {
    try {
        const ctx = req.b2bContext!;
        const projectId = String(req.params.projectId || '').trim();
        if (!projectId) {
            return res.status(400).json({ error: 'projectId requerido.' });
        }

        const projectRef = db.collection('project_profiles').doc(projectId);
        const projectSnap = await projectRef.get();
        if (!projectSnap.exists) {
            return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
        }

        const projectData = projectSnap.data() || {};
        if (String(projectData.tenantId || '') !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
            return res.status(403).json({ error: 'Acceso denegado a proyecto de otra cuenta.' });
        }

        if (!canAccessProject(ctx, projectId, projectData)) {
            return res.status(403).json({
                error: 'Acceso denegado: la faena no está asignada a este usuario.',
                code: 'PROJECT_ACCESS_DENIED',
            });
        }

        const [tenuresSnap, legalDocsSnap, digestsSnap, alertsSnap, assignmentsSnap] =
            await Promise.all([
                projectRef.collection('mining_tenures').limit(100).get(),
                projectRef.collection('legal_documents').limit(100).get(),
                ctx.canAdminB2B
                    ? projectRef.collection('commercial_offtake_digests').limit(100).get()
                    : Promise.resolve(null),
                projectRef.collection('compliance_alerts').limit(100).get(),
                projectRef.collection('manager_assignments').limit(50).get(),
            ]);

        const tenures = tenuresSnap.docs.map((d) => ({ tenureId: d.id, ...(d.data() || {}) }));
        const legalDocuments = legalDocsSnap.docs
            .map((d) => ({ documentId: d.id, ...(d.data() || {}) }))
            .filter(
                (doc: any) =>
                    ctx.canAdminB2B || String(doc.accessTier || '').toUpperCase() !== 'CONTRACTUAL_PRIVATE'
            );
        const offtakeDigests = digestsSnap
            ? digestsSnap.docs.map((d) => ({ digestId: d.id, ...(d.data() || {}) }))
            : [];
        const complianceAlerts = alertsSnap.docs.map((d) => ({ alertId: d.id, ...(d.data() || {}) }));
        const managerAssignments = assignmentsSnap.docs
            .map((d) => ({ assignmentId: d.id, ...(d.data() || {}) }))
            .sort((a: any, b: any) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

        return res.status(200).json({
            success: true,
            project: {
                projectId,
                ...projectData,
                effectiveManagerUid: resolveEffectiveManagerUid({
                    primaryManagerUid: projectData.primaryManagerUid,
                    actingManagerUid: projectData.actingManagerUid,
                    actingValidUntil: projectData.actingValidUntil,
                }),
            },
            tenures,
            legalDocuments,
            offtakeDigests,
            complianceAlerts,
            managerAssignments,
        });
    } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Error cargando detalle de faena.' });
    }
});

/**
 * PATCH /api/b2b/projects/:projectId
 */
b2bProjectsRouter.patch(
    '/projects/:projectId',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const parsed = UpdateMiningProjectPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de actualización de proyecto inválido.',
                    details: parsed.error.format(),
                });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const existing = projectSnap.data() || {};
            const resourceTenantId = String(existing.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const payload = parsed.data;
            const mergedSernageomin = {
                ...(existing.sernageomin || {}),
                ...(payload.sernageomin || {}),
            };
            const mergedEnami = {
                ...(existing.enamiPadron || {}),
                ...(payload.enamiPadron || {}),
            };
            const nextStage = payload.regulatoryStage ?? existing.regulatoryStage ?? 'DESIGN_NO_EXPLOITATION';

            // Validar bloqueo si se intenta pasar de DESIGN_NO_EXPLOITATION a explotación productiva con concesión EXPLORATION
            if (nextStage !== 'DESIGN_NO_EXPLOITATION') {
                const tenuresSnap = await projectRef.collection('mining_tenures').limit(50).get();
                const allExploration =
                    !tenuresSnap.empty &&
                    tenuresSnap.docs.every((d) => String(d.data()?.concessionType || '') === 'EXPLORATION');
                if (allExploration) {
                    return res.status(400).json({
                        error: 'No es posible activar fase de explotación cuando todas las pertenencias son de EXPLORACIÓN (pedimento/manifestación).',
                        code: 'EXPLORATION_CANNOT_EXPLOIT',
                    });
                }
            }

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof: payload.stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'PROJECT_UPDATE',
                payloadHash: hashCheck.payloadHash,
                ipAddress: extractClientIp(req),
                channel: 'WEB',
            });
            if (!stepUpRes.ok) {
                return res.status(stepUpRes.status).json({
                    error: stepUpRes.error,
                    code: stepUpRes.errorCode,
                });
            }

            // Recalcular effectiveLegalExpiryDate = min(permitExpiryDate, contratos terceros)
            const tenuresSnap = await projectRef.collection('mining_tenures').limit(100).get();
            let effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                mergedSernageomin.expiryDate ?? null,
                null
            );
            for (const tDoc of tenuresSnap.docs) {
                const endDate = tDoc.data()?.thirdPartyContract?.endDate ?? null;
                effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    effectiveLegalExpiryDate,
                    endDate
                );
            }

            const nowIso = new Date().toISOString();
            const updatedProject: Record<string, any> = {
                ...existing,
                tenantId: resourceTenantId,
                ...(payload.projectName !== undefined ? { projectName: payload.projectName } : {}),
                ...(payload.projectCode !== undefined ? { projectCode: payload.projectCode } : {}),
                ...(payload.region !== undefined ? { region: payload.region } : {}),
                ...(payload.commune !== undefined ? { commune: payload.commune } : {}),
                ...(payload.mineralTargets !== undefined ? { mineralTargets: payload.mineralTargets } : {}),
                ...(payload.geoFix !== undefined ? { geoFix: payload.geoFix } : {}),
                regulatoryStage: nextStage,
                operationalStatus: payload.operationalStatus ?? existing.operationalStatus ?? 'ACTIVE',
                sernageomin: mergedSernageomin,
                enamiPadron: mergedEnami,
                effectiveLegalExpiryDate,
                updatedAt: nowIso,
            };
            updatedProject.passiveModuleSnapshot = buildPassiveModuleSnapshot({
                projectId,
                tenantId: resourceTenantId,
                projectName: updatedProject.projectName,
                operationalStatus: updatedProject.operationalStatus,
                regulatoryStage: updatedProject.regulatoryStage,
                sernageomin: updatedProject.sernageomin,
                primaryManagerUid: updatedProject.primaryManagerUid,
                actingManagerUid: updatedProject.actingManagerUid,
                effectiveManagerUid: updatedProject.effectiveManagerUid,
                assignedMemberIds: updatedProject.assignedMemberIds,
            });

            await projectRef.set(updatedProject, { merge: true });

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_MINING_PROJECT_UPDATED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    regulatoryStage: updatedProject.regulatoryStage,
                    operationalStatus: updatedProject.operationalStatus,
                    effectiveLegalExpiryDate,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                project: updatedProject,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error actualizando proyecto minero.' });
        }
    }
);

// ═══════════════════════════════════════════════════════════════════════════════
// 4. PROPIEDAD MINERA (`mining_tenures`), EXTRACCIÓN IA Y COMMIT HITL 1 A 1
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * POST /api/b2b/projects/:projectId/tenures
 */
b2bProjectsRouter.post(
    '/projects/:projectId/tenures',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const parsed = UpsertMiningTenurePayloadSchema.safeParse({
                ...(req.body || {}),
                tenure: {
                    ...(req.body?.tenure || {}),
                    projectId,
                    tenantId: resourceTenantId,
                },
            });
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de propiedad minera (CDV / Tercero) inválido.',
                    details: parsed.error.format(),
                });
            }

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            let resourceAccountTaxId = ctx.accountData.taxId || ctx.accountData.rut || null;
            if (resourceTenantId !== ctx.tenantId) {
                const resAccSnap = await db.collection('accounts').doc(resourceTenantId).get().catch(() => null);
                const resAccData = resAccSnap?.exists ? resAccSnap.data() || {} : {};
                resourceAccountTaxId = resAccData.taxId || resAccData.rut || null;
            }

            const { tenure, stepUpProof } = parsed.data;
            const flags = evaluateMiningTenureFlags(tenure, resourceAccountTaxId);

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'TENURE_UPSERT',
                payloadHash: hashCheck.payloadHash,
                ipAddress: extractClientIp(req),
                channel: 'WEB',
            });
            if (!stepUpRes.ok) {
                return res.status(stepUpRes.status).json({
                    error: stepUpRes.error,
                    code: stepUpRes.errorCode,
                });
            }

            const nowIso = new Date().toISOString();
            const tenureId = tenure.tenureId || `ten_${crypto.randomBytes(6).toString('hex')}`;
            const permitExpiryDate = tenure.permitExpiryDate ?? projectData.sernageomin?.expiryDate ?? null;
            const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                permitExpiryDate,
                tenure.thirdPartyContract?.endDate ?? null
            );

            const tenureRecord: MiningTenure = MiningTenureSchema.parse({
                ...tenure,
                tenureId,
                projectId,
                tenantId: resourceTenantId,
                permitExpiryDate,
                effectiveLegalExpiryDate,
                createdAt: tenure.createdAt || nowIso,
                updatedAt: nowIso,
            });

            await projectRef.collection('mining_tenures').doc(tenureId).set(tenureRecord, { merge: true });

            // Actualizar fecha legal vinculante en proyecto y estado TITLE_EXPIRED si el contrato está vencido
            const hasExpiredContract = flags.some((f) => f.code === 'CONTRACT_EXPIRED');
            const nextProjectExpiry = computeEffectiveLegalExpiryDate(
                projectData.effectiveLegalExpiryDate ?? projectData.sernageomin?.expiryDate ?? null,
                effectiveLegalExpiryDate
            );
            const projectPatch: Record<string, any> = {
                effectiveLegalExpiryDate: nextProjectExpiry,
                updatedAt: nowIso,
            };
            if (hasExpiredContract && projectData.operationalStatus !== 'CLOSED') {
                projectPatch.operationalStatus = 'TITLE_EXPIRED';
            }
            await projectRef.set(projectPatch, { merge: true });

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_MINING_TENURE_UPSERTED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}/mining_tenures/${tenureId}`,
                details: {
                    projectId,
                    tenureId,
                    concessionType: tenureRecord.concessionType,
                    exploitationTitleType: tenureRecord.exploitationTitleType,
                    effectiveLegalExpiryDate,
                    flagCodes: flags.map((f) => f.code),
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                tenure: tenureRecord,
                flags,
                effectiveLegalExpiryDate,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error registrando pertenencia minera.' });
        }
    }
);

/**
 * POST /api/b2b/projects/:projectId/documents/extract
 * Invoca `MiningLegalDocumentExtractorService` sobre un PDF CAS `sha256` ya digerido.
 */
b2bProjectsRouter.post(
    '/projects/:projectId/documents/extract',
    requireContractualAdmin,
    aiRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const parsed = ExtractProjectDocumentPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Parámetros de extracción documental inválidos.',
                    details: parsed.error.format(),
                });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const {
                casSha256,
                originalFilename,
                originalBytes,
                optimizedBytes,
                savingsPct,
                hintCategory,
                accessTier,
            } = parsed.data;

            const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(casSha256, {
                scope: 'TENANT_PRIVATE',
                tenantId: resourceTenantId,
            });
            if (!registryEntry) {
                return res.status(404).json({
                    error: 'Documento CAS no encontrado en el repositorio privado de la cuenta.',
                    code: 'CAS_DOCUMENT_NOT_FOUND',
                });
            }

            const blob = await CasStorageService.readCasBlob(registryEntry.storagePath, {
                scope: 'TENANT_PRIVATE',
                tenantId: resourceTenantId,
            });
            if (!blob || !blob.buffer.length) {
                return res.status(404).json({ error: 'Binario PDF CAS no disponible para extracción.' });
            }

            let resourceAccountTaxId = ctx.accountData.taxId || ctx.accountData.rut || null;
            if (resourceTenantId !== ctx.tenantId) {
                const resAccSnap = await db.collection('accounts').doc(resourceTenantId).get().catch(() => null);
                const resAccData = resAccSnap?.exists ? resAccSnap.data() || {} : {};
                resourceAccountTaxId = resAccData.taxId || resAccData.rut || null;
            }

            const tenuresSnap = await projectRef.collection('mining_tenures').limit(100).get();
            const existingTenures = tenuresSnap.docs.map((d) => d.data() as Partial<MiningTenure>);

            const extraction = await MiningLegalDocumentExtractorService.extractFromPdfBuffer(
                blob.buffer,
                {
                    tenantId: resourceTenantId,
                    projectId,
                    accountTaxId: resourceAccountTaxId,
                    project: { projectId, ...(projectData as Partial<MiningProjectProfile>) },
                    existingTenures,
                    casSha256,
                    originalFilename: originalFilename || registryEntry.originalFilename,
                    originalBytes: originalBytes ?? registryEntry.originalBytes,
                    optimizedBytes: optimizedBytes ?? registryEntry.optimizedBytes,
                    savingsPct: savingsPct ?? registryEntry.savingsPct ?? 0,
                    accessTier: accessTier || registryEntry.accessTier || 'CONTRACTUAL_PRIVATE',
                    hintCategory,
                }
            );

            return res.status(200).json({
                success: true,
                extraction,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error ejecutando extracción IA sobre documento legal/comercial.',
            });
        }
    }
);

/**
 * POST /api/b2b/projects/:projectId/documents/commit-hitl
 * Confirma hechos aprobados 1 a 1 + Step-Up OTP + `"ACTUALIZAR"` en `legal_documents` /
 * `commercial_offtake_digests` / `legal_private` + registra `extractedDeadlines` en `compliance_alerts`.
 */
b2bProjectsRouter.post(
    '/projects/:projectId/documents/commit-hitl',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const parsed = CommitHitlDocumentPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de confirmación HITL documental inválido.',
                    details: parsed.error.format(),
                });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const payload = parsed.data;

            // Pre-validar `approvedStructuredPatch` contra esquemas Zod y bloqueo `EXPLORATION_CANNOT_EXPLOIT` antes de consumir Step-Up
            let validatedSernageominPatch: Record<string, any> | null = null;
            let validatedEnamiPatch: Record<string, any> | null = null;
            let validatedNextRegulatoryStage: string | null = null;

            if (payload.approvedStructuredPatch && typeof payload.approvedStructuredPatch === 'object') {
                const patchObj = payload.approvedStructuredPatch as Record<string, any>;
                if (patchObj.regulatoryStage !== undefined) {
                    const stageParsed = RegulatoryStageSchema.safeParse(patchObj.regulatoryStage);
                    if (!stageParsed.success) {
                        return res.status(400).json({
                            error: 'approvedStructuredPatch.regulatoryStage inválido.',
                            details: stageParsed.error.format(),
                        });
                    }
                    validatedNextRegulatoryStage = stageParsed.data;
                }
                if (patchObj.sernageomin !== undefined) {
                    if (!patchObj.sernageomin || typeof patchObj.sernageomin !== 'object' || Array.isArray(patchObj.sernageomin)) {
                        return res.status(400).json({ error: 'approvedStructuredPatch.sernageomin debe ser un objeto válido.' });
                    }
                    const rawSernObj = patchObj.sernageomin as Record<string, unknown>;
                    if (rawSernObj.regulatoryStage !== undefined) {
                        const stageParsed = RegulatoryStageSchema.safeParse(rawSernObj.regulatoryStage);
                        if (!stageParsed.success) {
                            return res.status(400).json({
                                error: 'approvedStructuredPatch.sernageomin.regulatoryStage inválido.',
                                details: stageParsed.error.format(),
                            });
                        }
                        validatedNextRegulatoryStage = stageParsed.data;
                    }
                    const sernParsed = SernageominMetadataSchema.partial().safeParse(rawSernObj);
                    if (!sernParsed.success) {
                        return res.status(400).json({
                            error: 'approvedStructuredPatch.sernageomin inválido.',
                            details: sernParsed.error.format(),
                        });
                    }
                    validatedSernageominPatch = sernParsed.data;
                }
                if (patchObj.enamiPadron !== undefined) {
                    if (!patchObj.enamiPadron || typeof patchObj.enamiPadron !== 'object' || Array.isArray(patchObj.enamiPadron)) {
                        return res.status(400).json({ error: 'approvedStructuredPatch.enamiPadron debe ser un objeto válido.' });
                    }
                    const enamiParsed = EnamiPadronStatusSchema.partial().safeParse(patchObj.enamiPadron);
                    if (!enamiParsed.success) {
                        return res.status(400).json({
                            error: 'approvedStructuredPatch.enamiPadron inválido.',
                            details: enamiParsed.error.format(),
                        });
                    }
                    validatedEnamiPatch = enamiParsed.data;
                }

                if (
                    validatedNextRegulatoryStage &&
                    validatedNextRegulatoryStage !== 'DESIGN_NO_EXPLOITATION'
                ) {
                    const tenuresSnap = await projectRef.collection('mining_tenures').limit(50).get();
                    const allExploration =
                        !tenuresSnap.empty &&
                        tenuresSnap.docs.every(
                            (d) => String(d.data()?.concessionType || '') === 'EXPLORATION'
                        );
                    if (allExploration) {
                        return res.status(400).json({
                            error: 'No es posible activar fase de explotación cuando todas las pertenencias son de EXPLORACIÓN (pedimento/manifestación).',
                            code: 'EXPLORATION_CANNOT_EXPLOIT',
                        });
                    }
                }
            }

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof: payload.stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'DOCUMENT_COMMIT_HITL',
                payloadHash: hashCheck.payloadHash,
                ipAddress: extractClientIp(req),
                channel: 'WEB',
            });
            if (!stepUpRes.ok) {
                return res.status(stepUpRes.status).json({
                    error: stepUpRes.error,
                    code: stepUpRes.errorCode,
                });
            }

            const nowIso = new Date().toISOString();
            const nowMs = Date.now();
            const docId = `ldoc_${crypto.randomBytes(6).toString('hex')}`;
            const batch = db.batch();

            // 1. Puntero CAS liviano + trazabilidad de peso en `legal_documents`
            const legalDocRecord = {
                documentId: docId,
                projectId,
                tenantId: resourceTenantId,
                documentCategory: payload.documentCategory,
                accessTier: payload.accessTier,
                casSha256: payload.casSha256,
                originalFilename: payload.originalFilename || '',
                originalBytes: payload.originalBytes,
                optimizedBytes: payload.optimizedBytes,
                savingsPct: payload.savingsPct,
                hitlConfirmed: true,
                hitlConfirmedAt: nowIso,
                hitlConfirmedByUid: ctx.uid,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
                createdAt: nowIso,
                updatedAt: nowIso,
            };
            batch.set(projectRef.collection('legal_documents').doc(docId), legalDocRecord);

            // 2. Si es poder de compra / ENAMI / Maquila o incluye `digest`, persistir digest dinámico + `legal_private`
            let committedDigestId: string | null = null;
            const approvedFacts = (
                payload.approvedFacts ||
                payload.digest?.criticalFacts ||
                []
            ).filter((f) => f.hitlApproved !== false);

            const approvedDeadlines = (
                payload.approvedDeadlines ||
                payload.digest?.extractedDeadlines ||
                []
            ).filter((d) => d.hitlApproved !== false);

            if (
                payload.digest ||
                payload.documentCategory === 'ENAMI_PADRON' ||
                payload.documentCategory === 'ENAMI_CONTRACT' ||
                payload.documentCategory === 'PRIVATE_BUYER_CONTRACT' ||
                payload.documentCategory === 'MAQUILA_AGREEMENT'
            ) {
                committedDigestId = payload.digest?.digestId || `dig_${crypto.randomBytes(6).toString('hex')}`;
                const digestRecord = DynamicContractDigestSchema.parse({
                    ...(payload.digest || {}),
                    digestId: committedDigestId,
                    projectId,
                    tenantId: resourceTenantId,
                    documentCategory: payload.documentCategory,
                    buyerEntityName: payload.digest?.buyerEntityName || 'Poder de Compra',
                    modality: payload.digest?.modality || payload.documentCategory,
                    criticalFacts: approvedFacts.map((f) => ({
                        ...f,
                        value: f.editedValue?.trim() ? f.editedValue.trim() : f.value,
                        hitlApproved: true,
                    })),
                    extractedDeadlines: approvedDeadlines.map((d) => ({ ...d, hitlApproved: true })),
                    crossCheckFlags: payload.digest?.crossCheckFlags || [],
                    casSha256: payload.casSha256,
                    originalFilename: payload.originalFilename || payload.digest?.originalFilename,
                    originalBytes: payload.originalBytes,
                    optimizedBytes: payload.optimizedBytes,
                    savingsPct: payload.savingsPct,
                    accessTier: 'CONTRACTUAL_PRIVATE',
                    hitlConfirmed: true,
                    hitlConfirmedAt: nowIso,
                    hitlConfirmedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: payload.digest?.createdAt || nowIso,
                    updatedAt: nowIso,
                });

                batch.set(
                    projectRef.collection('commercial_offtake_digests').doc(committedDigestId),
                    digestRecord
                );

                // Confinar copia de términos comerciales sensibles en `legal_private`
                batch.set(projectRef.collection('legal_private').doc(committedDigestId), {
                    recordId: committedDigestId,
                    documentCategory: payload.documentCategory,
                    buyerEntityName: digestRecord.buyerEntityName,
                    casSha256: payload.casSha256,
                    criticalFacts: digestRecord.criticalFacts,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    updatedAt: nowIso,
                });
            }

            // 3. Aplicar parche estructurado validado (SERNAGEOMIN / Padrón ENAMI / RegulatoryStage) + regenerar `passiveModuleSnapshot`
            if (validatedSernageominPatch || validatedEnamiPatch || validatedNextRegulatoryStage) {
                const projectUpdate: Record<string, any> = { updatedAt: nowIso };
                let nextSernageomin = projectData.sernageomin || {};
                if (validatedSernageominPatch) {
                    nextSernageomin = {
                        ...(projectData.sernageomin || {}),
                        ...validatedSernageominPatch,
                        resolutionCasSha256:
                            validatedSernageominPatch.resolutionCasSha256 || payload.casSha256,
                    };
                    projectUpdate.sernageomin = nextSernageomin;
                    if (validatedSernageominPatch.expiryDate) {
                        projectUpdate.effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                            validatedSernageominPatch.expiryDate,
                            projectData.effectiveLegalExpiryDate ?? null
                        );
                    }
                }
                if (validatedNextRegulatoryStage) {
                    projectUpdate.regulatoryStage = validatedNextRegulatoryStage;
                }
                if (validatedEnamiPatch) {
                    projectUpdate.enamiPadron = {
                        ...(projectData.enamiPadron || {}),
                        ...validatedEnamiPatch,
                        enrolled: true,
                        padronCasSha256: validatedEnamiPatch.padronCasSha256 || payload.casSha256,
                    };
                }
                projectUpdate.passiveModuleSnapshot = buildPassiveModuleSnapshot({
                    projectId,
                    tenantId: resourceTenantId,
                    projectName: String(projectData.projectName || projectId),
                    operationalStatus: projectData.operationalStatus || 'ACTIVE',
                    regulatoryStage: (validatedNextRegulatoryStage ||
                        projectData.regulatoryStage ||
                        'DESIGN_NO_EXPLOITATION') as any,
                    sernageomin: nextSernageomin,
                    primaryManagerUid: projectData.primaryManagerUid,
                    actingManagerUid: projectData.actingManagerUid,
                    effectiveManagerUid: projectData.effectiveManagerUid,
                    assignedMemberIds: projectData.assignedMemberIds,
                });
                batch.set(projectRef, projectUpdate, { merge: true });
            }

            // 4. Registrar cada hito temporal aprobado (`extractedDeadlines[]`) en `compliance_alerts`
            const createdAlertIds: string[] = [];
            for (let i = 0; i < approvedDeadlines.length; i++) {
                const dl = approvedDeadlines[i];
                const dueMs = Date.parse(`${dl.dueDate.slice(0, 10)}T00:00:00.000Z`);
                const daysRemaining = Number.isFinite(dueMs)
                    ? Math.floor((dueMs - nowMs) / (24 * 60 * 60 * 1000))
                    : 0;
                const alertId = `dl_${(committedDigestId || docId).slice(0, 20)}_${i + 1}`;
                const alertRecord = ComplianceAlertSchema.parse({
                    alertId,
                    tenantId: resourceTenantId,
                    projectId,
                    category: 'BUYER_CONTRACT_DEADLINE',
                    ruleCode: daysRemaining <= 15 ? 'OFFTAKE_DEADLINE_CRITICAL' : 'OFFTAKE_DEADLINE_UPCOMING',
                    severity: daysRemaining <= 15 ? 'CRITICAL' : 'ATTENTION',
                    title: `${dl.label} (${dl.consequence})`,
                    dueDate: dl.dueDate.slice(0, 10),
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef: `${committedDigestId ? `commercial_offtake_digests/${committedDigestId}` : `legal_documents/${docId}`}#p${dl.sourcePage}`,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
                batch.set(projectRef.collection('compliance_alerts').doc(alertId), alertRecord, {
                    merge: true,
                });
                createdAlertIds.push(alertId);
            }

            await batch.commit();

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_DOCUMENT_HITL_COMMITTED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}/legal_documents/${docId}`,
                details: {
                    projectId,
                    documentId: docId,
                    digestId: committedDigestId,
                    documentCategory: payload.documentCategory,
                    casSha256: payload.casSha256,
                    originalBytes: payload.originalBytes,
                    optimizedBytes: payload.optimizedBytes,
                    savingsPct: payload.savingsPct,
                    approvedFactsCount: approvedFacts.length,
                    registeredDeadlinesCount: createdAlertIds.length,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                documentId: docId,
                digestId: committedDigestId,
                registeredAlertIds: createdAlertIds,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error confirmando hechos documentales HITL.',
            });
        }
    }
);

// ═══════════════════════════════════════════════════════════════════════════════
// 5. ASIGNACIÓN ATÓMICA 1:N GERENTE OPERATIVO TITULAR / SUPLENTE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * POST /api/b2b/projects/:projectId/assign-manager
 */
b2bProjectsRouter.post(
    '/projects/:projectId/assign-manager',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const parsed = AssignProjectManagerSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de asignación de gerente operativo inválido.',
                    details: parsed.error.format(),
                });
            }

            const { primaryManagerUid, actingManagerUid, actingValidUntil, reason, stepUpProof } =
                parsed.data;

            if (actingManagerUid && !actingValidUntil) {
                return res.status(400).json({
                    error: 'Al designar un gerente suplente (`actingManagerUid`) es obligatorio definir `actingValidUntil`.',
                    code: 'ACTING_VALID_UNTIL_REQUIRED',
                });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnapPre = await projectRef.get();
            if (!projectSnapPre.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const preProjectData = projectSnapPre.data() || {};
            const resourceTenantId = String(preProjectData.tenantId || '').trim() || ctx.tenantId;
            if (
                resourceTenantId !== ctx.tenantId &&
                !ctx.isSuperAdmin &&
                !ctx.isDevRoot
            ) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const membersCol = db.collection('accounts').doc(resourceTenantId).collection('members');

            // Validar membresía y segregación antes de consumir Step-Up OTP
            const [primarySnapPre, actingSnapPre] = await Promise.all([
                membersCol.doc(primaryManagerUid).get(),
                actingManagerUid ? membersCol.doc(actingManagerUid).get() : Promise.resolve(null),
            ]);

            if (!primarySnapPre.exists) {
                return res.status(404).json({
                    error: 'El Gerente Operativo titular especificado no es miembro activo de la cuenta.',
                    code: 'MANAGER_MEMBER_NOT_FOUND',
                });
            }
            const primaryMemberPre = primarySnapPre.data() || {};
            const primaryStatusPre = String(primaryMemberPre.status || 'ACTIVE').trim().toUpperCase();
            if (
                primaryStatusPre === 'SUSPENDED' ||
                primaryStatusPre === 'REVOKED' ||
                primaryStatusPre === 'INACTIVE' ||
                primaryStatusPre === 'DELETED'
            ) {
                return res.status(403).json({
                    error: 'El Gerente Operativo titular especificado se encuentra inactivo o suspendido.',
                    code: 'MANAGER_MEMBER_INACTIVE',
                });
            }
            if (
                ctx.operationalTopology === 'MULTI_SITE_SEGREGATED' &&
                String(primaryMemberPre.b2bScope || '').toUpperCase() === 'CONTRACTUAL_ADMIN'
            ) {
                return res.status(409).json({
                    error: 'En modalidad MULTI_SITE_SEGREGATED un CONTRACTUAL_ADMIN no puede ser asignado como Gerente Operativo.',
                    code: 'MULTI_SITE_SEGREGATION_VIOLATION',
                });
            }

            if (actingManagerUid && (!actingSnapPre || !actingSnapPre.exists)) {
                return res.status(404).json({
                    error: 'El Gerente Operativo suplente especificado no es miembro activo de la cuenta.',
                    code: 'ACTING_MANAGER_NOT_FOUND',
                });
            }
            if (actingManagerUid && actingSnapPre?.exists) {
                const actingStatusPre = String(actingSnapPre.data()?.status || 'ACTIVE').trim().toUpperCase();
                if (
                    actingStatusPre === 'SUSPENDED' ||
                    actingStatusPre === 'REVOKED' ||
                    actingStatusPre === 'INACTIVE' ||
                    actingStatusPre === 'DELETED'
                ) {
                    return res.status(403).json({
                        error: 'El Gerente Operativo suplente especificado se encuentra inactivo o suspendido.',
                        code: 'ACTING_MANAGER_INACTIVE',
                    });
                }
            }

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'MANAGER_ASSIGN',
                payloadHash: hashCheck.payloadHash,
                ipAddress: extractClientIp(req),
                channel: 'WEB',
            });
            if (!stepUpRes.ok) {
                return res.status(stepUpRes.status).json({
                    error: stepUpRes.error,
                    code: stepUpRes.errorCode,
                });
            }

            const nowIso = new Date().toISOString();
            const assignmentId = `asgn_${crypto.randomBytes(6).toString('hex')}`;
            const effectiveManagerUid = resolveEffectiveManagerUid({
                primaryManagerUid,
                actingManagerUid: actingManagerUid ?? null,
                actingValidUntil: actingValidUntil ?? null,
            });

            await db.runTransaction(async (tx) => {
                const pSnap = await tx.get(projectRef);
                const pData = pSnap.data() || {};
                const prevPrimary = String(pData.primaryManagerUid || '').trim();
                const prevActing = String(pData.actingManagerUid || '').trim();

                const affectedUids = Array.from(
                    new Set(
                        [prevPrimary, prevActing, primaryManagerUid, actingManagerUid || ''].filter(Boolean)
                    )
                );

                const memberSnaps = new Map<string, FirebaseFirestore.DocumentSnapshot>();
                const userSnaps = new Map<string, FirebaseFirestore.DocumentSnapshot>();
                for (const mUid of affectedUids) {
                    const [mSnap, uSnap] = await Promise.all([
                        tx.get(membersCol.doc(mUid)),
                        tx.get(db.collection('users').doc(mUid)),
                    ]);
                    memberSnaps.set(mUid, mSnap);
                    userSnaps.set(mUid, uSnap);
                }

                const newActiveManagers = new Set(
                    [primaryManagerUid, actingManagerUid || ''].filter(Boolean)
                );
                const prevMembers = Array.isArray(pData.assignedMemberIds)
                    ? (pData.assignedMemberIds as string[])
                    : [];
                const nextAssignedMembers = Array.from(
                    new Set([
                        ...prevMembers.filter(
                            (u) => (u !== prevPrimary && u !== prevActing) || newActiveManagers.has(u)
                        ),
                        ...Array.from(newActiveManagers),
                    ])
                );

                const updatedPassiveSnapshot = buildPassiveModuleSnapshot({
                    projectId,
                    tenantId: resourceTenantId,
                    projectName: String(pData.projectName || projectId),
                    operationalStatus: pData.operationalStatus || 'ACTIVE',
                    regulatoryStage: pData.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                    sernageomin: pData.sernageomin,
                    primaryManagerUid,
                    actingManagerUid: actingManagerUid ?? null,
                    effectiveManagerUid,
                    assignedMemberIds: nextAssignedMembers,
                });

                tx.set(
                    projectRef,
                    {
                        primaryManagerUid,
                        actingManagerUid: actingManagerUid ?? null,
                        actingValidUntil: actingManagerUid ? actingValidUntil ?? null : null,
                        effectiveManagerUid,
                        assignedMemberIds: nextAssignedMembers,
                        passiveModuleSnapshot: updatedPassiveSnapshot,
                        updatedAt: nowIso,
                    },
                    { merge: true }
                );

                // Historial inmutable `manager_assignments`
                tx.set(projectRef.collection('manager_assignments').doc(assignmentId), {
                    assignmentId,
                    projectId,
                    tenantId: resourceTenantId,
                    previousPrimaryManagerUid: prevPrimary || null,
                    previousActingManagerUid: prevActing || null,
                    primaryManagerUid,
                    actingManagerUid: actingManagerUid ?? null,
                    actingValidUntil: actingManagerUid ? actingValidUntil ?? null : null,
                    effectiveManagerUid,
                    reason: reason || '',
                    assignedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: nowIso,
                });

                // Actualizar `assignedProjectIds` atómicamente en `accounts/{id}/members/{uid}` y `users/{uid}.memberships[]`
                for (const mUid of affectedUids) {
                    const mSnap = memberSnaps.get(mUid);
                    const uSnap = userSnaps.get(mUid);
                    const mData = mSnap?.exists ? mSnap.data() || {} : {};
                    const currentIds = Array.isArray(mData.assignedProjectIds)
                        ? mData.assignedProjectIds.map((id: unknown) => String(id))
                        : [];

                    let nextIds: string[];
                    if (newActiveManagers.has(mUid)) {
                        nextIds = Array.from(new Set([...currentIds, projectId]));
                    } else {
                        nextIds = currentIds.filter((id: string) => id !== projectId);
                    }

                    if (mSnap?.exists) {
                        tx.set(
                            membersCol.doc(mUid),
                            {
                                assignedProjectIds: nextIds,
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        );
                    }

                    if (uSnap?.exists) {
                        const uData = uSnap.data() || {};
                        const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                        const updatedMemberships = memberships.map((m: any) => {
                            if (m?.accountId !== resourceTenantId) return m;
                            const uPrev = Array.isArray(m?.assignedProjectIds)
                                ? m.assignedProjectIds.map((id: unknown) => String(id))
                                : [];
                            const uNext = newActiveManagers.has(mUid)
                                ? Array.from(new Set([...uPrev, projectId]))
                                : uPrev.filter((id: string) => id !== projectId);
                            return {
                                ...m,
                                assignedProjectIds: mSnap?.exists ? nextIds : uNext,
                                updatedAt: Date.now(),
                            };
                        });
                        tx.update(db.collection('users').doc(mUid), {
                            memberships: updatedMemberships,
                            updatedAt: Date.now(),
                        });
                    }
                }
            });

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_PROJECT_MANAGER_ASSIGNED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    assignmentId,
                    primaryManagerUid,
                    actingManagerUid: actingManagerUid ?? null,
                    actingValidUntil: actingValidUntil ?? null,
                    effectiveManagerUid,
                    reason: reason || '',
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                assignmentId,
                projectId,
                primaryManagerUid,
                actingManagerUid: actingManagerUid ?? null,
                actingValidUntil: actingManagerUid ? actingValidUntil ?? null : null,
                effectiveManagerUid,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error asignando gerente operativo.' });
        }
    }
);

// ═══════════════════════════════════════════════════════════════════════════════
// 6. EXPEDIENTE CRUZADO ENAMI (`enami-readiness`) Y ALERTAS DE CUMPLIMIENTO
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/b2b/projects/:projectId/enami-readiness
 */
b2bProjectsRouter.get(
    '/projects/:projectId/enami-readiness',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }
            if (!canAccessProject(ctx, projectId, projectData)) {
                return res.status(403).json({ error: 'Acceso denegado a esta faena.' });
            }

            const [tenuresSnap, legalDocsSnap, kycSnap, resAccSnap] = await Promise.all([
                projectRef.collection('mining_tenures').limit(100).get(),
                projectRef.collection('legal_documents').limit(100).get(),
                db.collection('accounts').doc(resourceTenantId).collection('legal_private').doc('kyc').get(),
                resourceTenantId !== ctx.tenantId
                    ? db.collection('accounts').doc(resourceTenantId).get().catch(() => null)
                    : Promise.resolve(null),
            ]);

            const nowMs = Date.now();
            const nowYear = new Date(nowMs).getUTCFullYear();
            const tenures = tenuresSnap.docs.map((d) => d.data() as Record<string, any>);
            const legalDocs = legalDocsSnap.docs.map((d) => d.data() as Record<string, any>);
            const kycData = kycSnap.exists ? kycSnap.data() || {} : null;
            const resAccountData = resAccSnap?.exists ? resAccSnap.data() || {} : ctx.accountData;
            const cleanTax = (v?: string | null) => String(v || '').replace(/[\s.-]/g, '').toUpperCase();
            const accountTaxClean = cleanTax(resAccountData.taxId || resAccountData.rut);

            const items: EnamiReadinessItem[] = [];

            // 1. CDV < 90 días
            const cdvDates = tenures
                .map((t) => ({
                    issueDate: String(t.cdvIssueDate || '').slice(0, 10),
                    casSha256: t.cdvCasSha256 || null,
                    ms: Date.parse(`${String(t.cdvIssueDate || '').slice(0, 10)}T00:00:00.000Z`),
                }))
                .filter((x) => Number.isFinite(x.ms))
                .sort((a, b) => b.ms - a.ms);

            if (cdvDates.length === 0) {
                items.push({
                    key: 'CDV_UNDER_90D',
                    required: true,
                    ready: false,
                    severity: 'CRITICAL',
                    statusCode: 'MISSING',
                    casSha256: null,
                    expiryDate: null,
                    detail: 'Sin Certificado de Dominio Vigente (CDV) registrado en pertenencias.',
                });
            } else {
                const latestCdv = cdvDates[0];
                const ageDays = Math.floor((nowMs - latestCdv.ms) / (24 * 60 * 60 * 1000));
                const expiryIso = new Date(latestCdv.ms + 90 * 24 * 60 * 60 * 1000)
                    .toISOString()
                    .slice(0, 10);
                const ready = ageDays < 90;
                items.push({
                    key: 'CDV_UNDER_90D',
                    required: true,
                    ready,
                    severity: !ready ? 'CRITICAL' : ageDays >= 75 ? 'ATTENTION' : 'NOMINAL',
                    statusCode: !ready ? 'EXPIRED_OVER_90D' : ageDays >= 75 ? 'EXPIRING_75D' : 'VALID',
                    casSha256: ctx.canAdminB2B ? latestCdv.casSha256 : null,
                    expiryDate: expiryIso,
                    detail: ready
                        ? `CDV vigente (${ageDays} días de antigüedad; límite ENAMI 90 días).`
                        : `CDV excede límite ENAMI (${ageDays} días > 90 días).`,
                });
            }

            // 2. Patente Minera TGR (últimos 2 años)
            const paidYearsSet = new Set<number>();
            for (const t of tenures) {
                if (Array.isArray(t.tgrPatentPaidYears)) {
                    for (const y of t.tgrPatentPaidYears) {
                        const num = Number(y);
                        if (Number.isInteger(num)) paidYearsSet.add(num);
                    }
                }
            }
            const tgrDoc = legalDocs.find((d) => d.documentCategory === 'PATENTE_TGR');
            const hasLast2Years =
                (paidYearsSet.has(nowYear) && paidYearsSet.has(nowYear - 1)) ||
                (paidYearsSet.has(nowYear - 1) && paidYearsSet.has(nowYear - 2) && new Date(nowMs).getUTCMonth() < 3);
            items.push({
                key: 'TGR_PATENT_2Y',
                required: true,
                ready: hasLast2Years,
                severity: hasLast2Years ? 'NOMINAL' : 'CRITICAL',
                statusCode: hasLast2Years ? 'VALID' : 'INCOMPLETE',
                casSha256: ctx.canAdminB2B ? tgrDoc?.casSha256 || null : null,
                expiryDate: `${nowYear}-03-31`,
                detail: hasLast2Years
                    ? `Patente TGR acreditada (${Array.from(paidYearsSet).sort().join(', ')}).`
                    : `Falta acreditar pago Patente Minera TGR de los últimos 2 años.`,
            });

            // 3. Resolución SERNAGEOMIN vigente
            const stage = String(projectData.regulatoryStage || 'DESIGN_NO_EXPLOITATION');
            const sernExp = String(projectData.sernageomin?.expiryDate || '').slice(0, 10) || null;
            const sernExpMs = sernExp ? Date.parse(`${sernExp}T23:59:59.999Z`) : null;
            const sernReady =
                stage !== 'DESIGN_NO_EXPLOITATION' &&
                (sernExpMs === null || (Number.isFinite(sernExpMs) && sernExpMs >= nowMs));
            items.push({
                key: 'SERNAGEOMIN_RESOLUTION',
                required: true,
                ready: sernReady,
                severity: sernReady ? 'NOMINAL' : 'CRITICAL',
                statusCode:
                    stage === 'DESIGN_NO_EXPLOITATION'
                        ? 'DESIGN_ONLY'
                        : sernReady
                        ? 'VALID'
                        : 'EXPIRED',
                casSha256: ctx.canAdminB2B ? projectData.sernageomin?.resolutionCasSha256 || null : null,
                expiryDate: sernExp,
                detail: sernReady
                    ? `Resolución SERNAGEOMIN vigente (${stage}).`
                    : `Requiere Resolución SERNAGEOMIN vigente (estado actual: ${stage}).`,
            });

            // 4. Contrato de Arrendamiento / Tercero (solo si dueño CDV !== RUT B2B o título !== OWNED)
            const thirdPartyTenures = tenures.filter(
                (t) =>
                    String(t.exploitationTitleType || 'OWNED') !== 'OWNED' ||
                    (accountTaxClean &&
                        cleanTax(t.registeredOwnerTaxId) &&
                        cleanTax(t.registeredOwnerTaxId) !== accountTaxClean)
            );
            if (thirdPartyTenures.length === 0) {
                items.push({
                    key: 'THIRD_PARTY_CONTRACT',
                    required: false,
                    ready: true,
                    severity: 'NOMINAL',
                    statusCode: 'NOT_REQUIRED_OWNED',
                    casSha256: null,
                    expiryDate: null,
                    detail: 'Pertenencias de dominio propio de la empresa B2B.',
                });
            } else {
                const contractsValid = thirdPartyTenures.every((t) => {
                    const end = String(t.thirdPartyContract?.endDate || '').slice(0, 10);
                    const endMs = end ? Date.parse(`${end}T23:59:59.999Z`) : NaN;
                    return Number.isFinite(endMs) && endMs >= nowMs;
                });
                const earliestEnd = thirdPartyTenures.reduce<string | null>(
                    (acc, t) => computeEffectiveLegalExpiryDate(acc, t.thirdPartyContract?.endDate ?? null),
                    null
                );
                items.push({
                    key: 'THIRD_PARTY_CONTRACT',
                    required: true,
                    ready: contractsValid,
                    severity: contractsValid ? 'NOMINAL' : 'CRITICAL',
                    statusCode: contractsValid ? 'VALID' : 'MISSING_OR_EXPIRED',
                    casSha256: ctx.canAdminB2B
                        ? thirdPartyTenures[0]?.thirdPartyContract?.contractCasSha256 || null
                        : null,
                    expiryDate: earliestEnd,
                    detail: contractsValid
                        ? `Título de explotación por terceros vigente hasta ${earliestEnd}.`
                        : 'Falta contrato de arrendamiento/explotación vigente para pertenencia de tercero.',
                });
            }

            // 5. Vigencia Sociedad y Poderes (KYC Nivel 1)
            const rep = kycData?.legalRepresentative;
            const powerIssueIso = String(rep?.powerIssueDate || '').slice(0, 10) || null;
            const powerMs = powerIssueIso ? Date.parse(`${powerIssueIso}T00:00:00.000Z`) : NaN;
            const powerAgeDays = Number.isFinite(powerMs)
                ? Math.floor((nowMs - powerMs) / (24 * 60 * 60 * 1000))
                : null;
            const isCbrExpired = rep?.powerRegistryType === 'CBR' && powerAgeDays !== null && powerAgeDays > 60;
            const kycPowersReady = Boolean(rep?.cveOrFolio && powerIssueIso && !isCbrExpired);
            items.push({
                key: 'CORPORATE_POWERS_KYC1',
                required: true,
                ready: kycPowersReady,
                severity: kycPowersReady ? 'NOMINAL' : 'CRITICAL',
                statusCode: !rep ? 'MISSING_KYC1' : isCbrExpired ? 'CBR_OVER_60D' : 'VALID',
                casSha256: ctx.canAdminB2B ? rep?.powerDocCasSha256 || null : null,
                expiryDate:
                    rep?.powerRegistryType === 'CBR' && Number.isFinite(powerMs)
                        ? new Date(powerMs + 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
                        : null,
                detail: kycPowersReady
                    ? `Poderes societarios acreditados (${rep.powerRegistryType}).`
                    : isCbrExpired
                    ? `Vigencia CBR excede 60 días (${powerAgeDays} días).`
                    : 'Pendiente acreditar vigencia societaria y poderes en KYC Nivel 1 (/b2b/empresa).',
            });

            // 6. Padrón Minero ENAMI activo
            const padron = projectData.enamiPadron || {};
            const padronExp = String(padron.expiryDate || '').slice(0, 10) || null;
            const padronExpMs = padronExp ? Date.parse(`${padronExp}T23:59:59.999Z`) : NaN;
            const padronReady = Boolean(padron.enrolled) && Number.isFinite(padronExpMs) && padronExpMs >= nowMs;
            const padronDaysLeft = Number.isFinite(padronExpMs)
                ? Math.floor((padronExpMs - nowMs) / (24 * 60 * 60 * 1000))
                : null;
            items.push({
                key: 'ENAMI_PADRON_ACTIVE',
                required: true,
                ready: padronReady,
                severity: !padronReady
                    ? 'CRITICAL'
                    : padronDaysLeft !== null && padronDaysLeft <= 30
                    ? 'ATTENTION'
                    : 'NOMINAL',
                statusCode: !padron.enrolled ? 'NOT_ENROLLED' : padronReady ? 'ACTIVE' : 'EXPIRED',
                casSha256: ctx.canAdminB2B ? padron.padronCasSha256 || null : null,
                expiryDate: padronExp,
                detail: padronReady
                    ? `Padrón ENAMI activo (${padron.padronNumber || 'EMPADRONADO'}, vence ${padronExp}).`
                    : 'Padrón Minero ENAMI no registrado o vencido.',
            });

            const requiredItems = items.filter((i) => i.required);
            const readyCount = requiredItems.filter((i) => i.ready).length;

            const report = EnamiReadinessReportSchema.parse({
                projectId,
                tenantId: resourceTenantId,
                overallReady: readyCount === requiredItems.length,
                readyCount,
                requiredCount: requiredItems.length,
                items,
                evaluatedAt: new Date(nowMs).toISOString(),
            });

            return res.status(200).json({
                success: true,
                report,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error evaluando expediente cruzado ENAMI.',
            });
        }
    }
);

/**
 * GET /api/b2b/compliance/alerts
 */
b2bProjectsRouter.get('/compliance/alerts', async (req: B2BScopedRequest, res: Response) => {
    try {
        const ctx = req.b2bContext!;
        const filterProjectId = String(req.query.projectId || '').trim();
        const filterStatus = String(req.query.status || '').trim().toUpperCase();
        const filterSeverity = String(req.query.severity || '').trim().toUpperCase();

        const projectsSnap = await db
            .collection('project_profiles')
            .where('tenantId', '==', ctx.tenantId)
            .get();

        const authorizedProjects = projectsSnap.docs.filter((doc) => {
            if (filterProjectId && doc.id !== filterProjectId) return false;
            return canAccessProject(ctx, doc.id, doc.data() || {});
        });

        const alertArrays = await Promise.all(
            authorizedProjects.map(async (doc) => {
                const snap = await doc.ref.collection('compliance_alerts').limit(100).get();
                return snap.docs.map((a) => ({
                    alertId: a.id,
                    projectId: doc.id,
                    projectName: String(doc.data()?.projectName || ''),
                    ...(a.data() || {}),
                }));
            })
        );

        const severityOrder: Record<string, number> = { CRITICAL: 0, ATTENTION: 1, NOMINAL: 2 };
        const alerts = alertArrays
            .flat()
            .filter((a: any) => {
                if (filterStatus && String(a.status || 'OPEN').toUpperCase() !== filterStatus) {
                    return false;
                }
                if (filterSeverity && String(a.severity || '').toUpperCase() !== filterSeverity) {
                    return false;
                }
                return true;
            })
            .sort((a: any, b: any) => {
                const sa = severityOrder[String(a.severity || 'NOMINAL')] ?? 3;
                const sb = severityOrder[String(b.severity || 'NOMINAL')] ?? 3;
                if (sa !== sb) return sa - sb;
                return Number(a.daysRemaining ?? 9999) - Number(b.daysRemaining ?? 9999);
            });

        return res.status(200).json({
            success: true,
            count: alerts.length,
            alerts,
        });
    } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Error consultando alertas de cumplimiento.' });
    }
});

export default b2bProjectsRouter;
