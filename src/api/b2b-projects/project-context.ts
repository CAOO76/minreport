import multer from 'multer';
import { z } from 'zod';
import type { NextFunction, Request, Response } from 'express';
import { db } from '../../config/firebase';
import { env } from '../../config/env';
import {
    ExtractDocumentPreviewPayloadSchema,
    ExtractProjectDocumentPayloadSchema,
    PassiveModuleSnapshotSchema,
    type B2BScope,
    type MiningProjectProfile,
    type OperationalTopology,
} from '../../contracts/mining-projects.contracts';
import { evaluatePilotExpiration } from '../../contracts/session.contracts';
import { computeStepUpPayloadHash } from '../../core/security/StepUpOtpService';

/**
 * Contexto compartido, constantes globales, schemas de ruta y guards RBAC/multi-tenant
 * del controlador soberano B2B Chile & Proyectos Mineros (`/api/b2b/*`).
 */

export const AUDIT_GLOBAL_GAP_RULE_CODES = new Set<string>([
    'CDV_MISSING',
    'CDV_OBSOLETE_90D',
    'TGR_PATENT_MISSING',
    'TGR_CERTIFICADO_MISSING',
    'ROL_NACIONAL_MINERO_MISSING',
    'THIRD_PARTY_TITLE_MISSING',
    'THIRD_PARTY_TITLE_EXPIRED',
    'MISSING_PATENT_PAYER_CLAUSE',
    'INSTRUMENT_MISSING',
    'INSTRUMENT_EXPIRED',
    'CLOSURE_PLAN_MISSING',
    'CLOSURE_PLAN_EXPIRY_UNVERIFIED',
    'CLOSURE_PLAN_EXPIRED',
    'DM_EXCEEDS_1000_TPM_DS1_2024',
    'INVALID_CHILEAN_RUT_MOD11',
    'SITE_EXACT_COORDS_MISSING',
    'ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN',
    'COMERCIAL_QUOTA_EXCEEDS_TPM',
]);

export const ExtractProjectDocumentRouteSchema = ExtractProjectDocumentPayloadSchema.extend({
    forceReextract: z.boolean().optional(),
    asyncJob: z.boolean().optional(),
    runSync: z.boolean().optional(),
    windowSize: z.number().int().min(4).max(20).optional(),
    overlap: z.number().int().min(0).max(5).optional(),
});

export const ExtractDocumentPreviewRouteSchema = ExtractDocumentPreviewPayloadSchema.extend({
    forceReextract: z.boolean().optional(),
});

export const PdfIngestionWorkerTaskPayloadSchema = z.object({
    jobId: z.string().trim().min(1).max(160),
    tenantId: z.string().trim().min(1).max(128),
    casSha256: z.string().regex(/^[a-f0-9]{64}$/i),
    onlyFailedWindows: z.boolean().optional(),
});

export const ExtractKycDocumentRouteSchema = ExtractProjectDocumentPayloadSchema.extend({
    forceReextract: z.boolean().optional(),
});

export const RetryPdfJobPayloadSchema = z.object({
    runSync: z.boolean().optional(),
});

export const kmzUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 25 * 1024 * 1024, // 25 MB máximo para .kmz/.kml
    },
});

export function sendSafePdfExtractionError(res: Response, contextLabel: string, err: any) {
    console.error(`[B2B-PROJECTS] ${contextLabel} error:`, err);
    const rawMessage = String(err?.message || '').trim();
    const isZodError =
        err?.name === 'ZodError' ||
        Array.isArray(err?.issues) ||
        rawMessage.startsWith('[');
    if (isZodError) {
        return res.status(422).json({
            error: 'No fue posible interpretar los datos del documento PDF. Verifique el archivo e intente nuevamente.',
            code: 'PDF_EXTRACTION_UNREADABLE',
        });
    }
    const status =
        typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
            ? err.statusCode
            : 500;
    return res.status(status).json({
        error: 'No fue posible procesar el documento PDF.',
        code: 'PDF_EXTRACTION_FAILED',
    });
}

export interface ResolvedB2BContext {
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

export interface B2BScopedRequest extends Request {
    user?: any;
    b2bContext?: ResolvedB2BContext;
}

export function normalizeTopology(raw: unknown): OperationalTopology {
    const val = String(raw || '').trim().toUpperCase();
    return val === 'MULTI_SITE_SEGREGATED' ? 'MULTI_SITE_SEGREGATED' : 'SINGLE_SITE_INTEGRATED';
}

export function normalizeB2BScope(raw: unknown): B2BScope | undefined {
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

export function buildPassiveModuleSnapshot(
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

export function resolveEffectiveManagerUid(params: {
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
export async function resolveB2BRequestContext(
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

export function requireContractualAdmin(req: B2BScopedRequest, res: Response, next: NextFunction) {
    const ctx = req.b2bContext;
    if (!ctx || !ctx.canAdminB2B) {
        return res.status(403).json({
            error: 'Acceso restringido a Administrador Contractual B2B (OWNER / CONTRACTUAL_ADMIN).',
            code: 'CONTRACTUAL_ADMIN_REQUIRED',
        });
    }
    return next();
}

export function canAccessProject(
    ctx: ResolvedB2BContext,
    projectId: string,
    projectData?: Record<string, any>
): boolean {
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

export function canMutateOperationalGis(
    ctx: ResolvedB2BContext,
    projectId: string,
    projectData?: Record<string, any>
): boolean {
    if (ctx.canAdminB2B) return true;
    return ctx.b2bScope === 'OPERATIONS_MANAGER' && canAccessProject(ctx, projectId, projectData);
}

export function computeCanonicalRequestStepUpHash(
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

export function requireStepUpActorAccess(req: B2BScopedRequest, res: Response, next: NextFunction) {
    const ctx = req.b2bContext;
    if (!ctx) {
        return res.status(403).json({
            error: 'Acceso restringido a Administrador Contractual B2B (OWNER / CONTRACTUAL_ADMIN).',
            code: 'CONTRACTUAL_ADMIN_REQUIRED',
        });
    }
    const requestedActionType = String(req.body?.actionType || '').trim().toUpperCase();
    const isOpsManagerScopedStepUp =
        ctx.b2bScope === 'OPERATIONS_MANAGER' &&
        (requestedActionType === 'STAFF_MUTATION' ||
            requestedActionType === 'GIS_FEATURE_CRITICAL' ||
            (req.path.endsWith('/verify') && !requestedActionType));
    if (!ctx.canAdminB2B && !isOpsManagerScopedStepUp) {
        return res.status(403).json({
            error: 'Acceso restringido a Administrador Contractual B2B (OWNER / CONTRACTUAL_ADMIN).',
            code: 'CONTRACTUAL_ADMIN_REQUIRED',
        });
    }
    return next();
}
