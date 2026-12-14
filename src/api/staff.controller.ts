import crypto from 'crypto';
import { Response, Router } from 'express';
import { db, auth } from '../config/firebase';
import { EmailService, maskEmailForLog } from '../services/EmailService';
import { env, getCanonicalWebUrl } from '../config/env';
import { generateSetupToken } from '../utils/security';
import { cleanRut, getRutVariants } from '../utils/rut';
import {
    validateE164Phone,
    validateTaxId,
    type TaxIdValidationResult,
} from '../utils/taxIdValidator';
import { requireAuth, AuthRequest } from '../middleware/auth';
import { extractClientIp } from '../middleware/rateLimiter';
import { AuditLedger } from '../core/audit-ledger';
import { computeShortTtlTimestamp } from '../core/retention-policy';
import { computeStepUpPayloadHash, StepUpOtpService } from '../core/security/StepUpOtpService';
import {
    type B2BSeatRole,
    RemoveB2BMemberPayloadSchema,
    SelfSupplyChannelPayloadSchema,
    UpdateB2BMemberPayloadSchema,
    UpsertB2BMemberPayloadSchema,
} from '../contracts/session.contracts';
import {
    type B2BScope,
    type FieldSpecialization,
    type OperationalTopology,
    PassiveModuleSnapshotSchema,
} from '../contracts/mining-projects.contracts';
import {
    buildInternalFieldWorkerEmail,
    computeRutAuditHash,
    evaluateCorporateEmailPolicy,
    isInternalFieldWorkerEmail,
    type CorporateEmailAuditedException,
} from '../utils/corporateEmailPolicy';
import { assertEmailNotBoundToOtherAccount } from '../utils/singleAccountPolicy';

const router = Router();

// Todas las rutas de gestión de personal interno exigen sesión verificada
router.use((req: AuthRequest, res: Response, next) => {
    if (req.user?.uid) {
        return next();
    }
    return requireAuth(req, res, next);
});

const ROLE_ORDER: Record<B2BSeatRole, number> = {
    OWNER: 0,
    ADMIN: 1,
    OPERATOR: 2,
    VIEWER: 3,
};

const MUTABLE_TARGET_ROLES = new Set(['ADMIN', 'OPERATOR', 'VIEWER']);
const PRIVILEGED_MUTATOR_ROLES = new Set(['DEV_ROOT', 'SUPER_ADMIN', 'OWNER', 'ADMIN']);
const VALID_B2B_SCOPES = new Set<B2BScope>([
    'CONTRACTUAL_ADMIN',
    'OPERATIONS_MANAGER',
    'FIELD_WORKER',
    'SITE_AUDITOR',
]);

export function resolveEffectiveB2BScope(rawScope: unknown, normalizedRole: B2BSeatRole): B2BScope {
    const upper = String(rawScope || '').trim().toUpperCase() as B2BScope;
    if (VALID_B2B_SCOPES.has(upper)) {
        return upper;
    }
    if (normalizedRole === 'OWNER' || normalizedRole === 'ADMIN') {
        return 'CONTRACTUAL_ADMIN';
    }
    if (normalizedRole === 'VIEWER') {
        return 'SITE_AUDITOR';
    }
    return 'FIELD_WORKER';
}

export function normalizeAssignedProjectIds(rawIds: unknown): string[] {
    if (!Array.isArray(rawIds)) return [];
    return Array.from(
        new Set(
            rawIds
                .map((id) => String(id || '').trim())
                .filter((id) => id.length > 0 && id.length <= 128)
        )
    );
}

/**
 * Valida coherencia entre `operationalTopology` y el `b2bScope`/`role` del asiento.
 * En `MULTI_SITE_SEGREGATED` se prohíbe mezclar `CONTRACTUAL_ADMIN` con `OPERATIONS_MANAGER`.
 */
export function validateTopologyScopeCoherence(params: {
    operationalTopology?: OperationalTopology | null;
    role: B2BSeatRole;
    b2bScope: B2BScope;
    existingB2BScope?: B2BScope | null;
    isTargetOwner?: boolean;
}): { ok: true } | { ok: false; code: string; error: string } {
    const topology: OperationalTopology =
        params.operationalTopology === 'MULTI_SITE_SEGREGATED'
            ? 'MULTI_SITE_SEGREGATED'
            : 'SINGLE_SITE_INTEGRATED';

    if (params.b2bScope === 'CONTRACTUAL_ADMIN' && params.role !== 'ADMIN' && params.role !== 'OWNER') {
        return {
            ok: false,
            code: 'SCOPE_ROLE_MISMATCH',
            error: 'El alcance CONTRACTUAL_ADMIN requiere rol ADMIN u OWNER.',
        };
    }

    if (topology === 'MULTI_SITE_SEGREGATED') {
        if (params.isTargetOwner && params.b2bScope === 'OPERATIONS_MANAGER') {
            return {
                ok: false,
                code: 'TOPOLOGY_SEGREGATION_VIOLATION',
                error: 'En modalidad MULTI_SITE_SEGREGATED el titular CONTRACTUAL_ADMIN no puede asumir rol OPERATIONS_MANAGER.',
            };
        }
        if (params.role === 'ADMIN' && params.b2bScope === 'OPERATIONS_MANAGER') {
            return {
                ok: false,
                code: 'TOPOLOGY_SEGREGATION_VIOLATION',
                error: 'En modalidad MULTI_SITE_SEGREGATED las cuentas ADMIN (CONTRACTUAL_ADMIN) y Gerente Operativo (OPERATIONS_MANAGER) deben estar 100% separadas.',
            };
        }
        if (
            (params.existingB2BScope === 'CONTRACTUAL_ADMIN' &&
                params.b2bScope === 'OPERATIONS_MANAGER') ||
            (params.existingB2BScope === 'OPERATIONS_MANAGER' &&
                params.b2bScope === 'CONTRACTUAL_ADMIN')
        ) {
            return {
                ok: false,
                code: 'TOPOLOGY_SEGREGATION_VIOLATION',
                error: 'En modalidad MULTI_SITE_SEGREGATED no está permitido reconvertir o mezclar una cuenta CONTRACTUAL_ADMIN con OPERATIONS_MANAGER.',
            };
        }
    }

    return { ok: true };
}

/**
 * Filtra server-side la nómina de integrantes para un `OPERATIONS_MANAGER`:
 * - Oculta por completo la PII de cuentas `CONTRACTUAL_ADMIN` / `OWNER` / `ADMIN`.
 * - Retorna únicamente al propio gerente y a personal operativo/terreno asignado a sus `assignedProjectIds`.
 */
export function filterMembersForOperationsManager<
    T extends {
        uid: string;
        role: string;
        b2bScope?: string;
        assignedProjectIds?: string[];
    },
>(members: T[], actorUid: string, actorAssignedProjectIds: string[]): T[] {
    const allowedProjects = new Set(normalizeAssignedProjectIds(actorAssignedProjectIds));
    return members.filter((member) => {
        const memberRoleUpper = String(member.role || '').trim().toUpperCase();
        const memberScope = resolveEffectiveB2BScope(
            member.b2bScope,
            normalizeLegacyB2BRole(memberRoleUpper, memberRoleUpper === 'OWNER')
        );
        if (
            memberScope === 'CONTRACTUAL_ADMIN' ||
            memberRoleUpper === 'OWNER' ||
            memberRoleUpper === 'ADMIN'
        ) {
            return false;
        }
        if (member.uid === actorUid) {
            return true;
        }
        if (allowedProjects.size === 0) {
            return false;
        }
        const memberProjects = normalizeAssignedProjectIds(member.assignedProjectIds);
        return memberProjects.some((projectId) => allowedProjects.has(projectId));
    });
}

export interface NormalizedSeatPermissions {
    allowedModules: {
        opermaq: boolean;
        stockpile: boolean;
        supply: boolean;
    };
    canViewBilling: boolean;
}

/**
 * Normaliza permisos de módulos y facturación según el rol B2B del asiento.
 * Compatibilidad retroactiva: si `supply` viene indefinido en asientos legacy,
 * queda en `true` para OWNER/ADMIN y `false` para OPERATOR/VIEWER.
 */
export function normalizeSeatPermissionsForRole(
    role: B2BSeatRole,
    allowedModules?: { opermaq?: boolean; stockpile?: boolean; supply?: boolean },
    canViewBilling?: boolean
): NormalizedSeatPermissions {
    if (role === 'OWNER' || role === 'ADMIN') {
        return {
            allowedModules: {
                opermaq: true,
                stockpile: true,
                supply: true,
            },
            canViewBilling: true,
        };
    }

    const normalizedModules = {
        opermaq: allowedModules?.opermaq ?? true,
        stockpile: allowedModules?.stockpile ?? false,
        supply: allowedModules?.supply ?? false,
    };

    if (role === 'OPERATOR') {
        return {
            allowedModules: normalizedModules,
            canViewBilling: false,
        };
    }

    return {
        allowedModules: normalizedModules,
        canViewBilling: Boolean(canViewBilling),
    };
}

export type WhatsAppOptInStatus = 'ACTIVE' | 'PENDING_DOUBLE_OPT_IN' | 'REVOKED' | 'UNSET';

export function resolveWhatsappOptInStatus(data: Record<string, any>): WhatsAppOptInStatus {
    const raw = String(data?.whatsappOptInStatus || '').trim().toUpperCase();
    if (
        raw === 'ACTIVE' ||
        raw === 'PENDING_DOUBLE_OPT_IN' ||
        raw === 'REVOKED' ||
        raw === 'UNSET'
    ) {
        if (raw === 'UNSET' && data?.whatsappOptInAt) return 'ACTIVE';
        return raw;
    }
    if (data?.whatsappOptInAt) return 'ACTIVE';
    if (data?.whatsappOptOutAt) return 'REVOKED';
    if (typeof data?.phoneE164 === 'string' && data.phoneE164.trim()) {
        return 'PENDING_DOUBLE_OPT_IN';
    }
    return 'UNSET';
}

function computeStaffCanonicalRequestStepUpHash(
    req: AuthRequest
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

async function stageProjectProfilesSyncForMemberInBatch(
    batch: FirebaseFirestore.WriteBatch,
    params: {
        accountId: string;
        memberUid: string;
        nextAssignedProjectIds: string[];
        isInactiveOrRemoved: boolean;
        nowIso: string;
    }
): Promise<void> {
    const projectsSnap = await db
        .collection('project_profiles')
        .where('tenantId', '==', params.accountId)
        .get()
        .catch(() => null);
    if (!projectsSnap || projectsSnap.empty) return;

    const nextAssignedSet = new Set(normalizeAssignedProjectIds(params.nextAssignedProjectIds));

    for (const projDoc of projectsSnap.docs) {
        const pData = projDoc.data() || {};
        const prevAssignedMembers = Array.isArray(pData.assignedMemberIds)
            ? pData.assignedMemberIds.map((u: unknown) => String(u || '').trim()).filter(Boolean)
            : [];
        const wasPresent = prevAssignedMembers.includes(params.memberUid);
        const isPrimary = String(pData.primaryManagerUid || '').trim() === params.memberUid;
        const isActing = String(pData.actingManagerUid || '').trim() === params.memberUid;

        let nextAssignedMembers = prevAssignedMembers;
        let nextPrimary = pData.primaryManagerUid ?? null;
        let nextActing = pData.actingManagerUid ?? null;
        let nextActingValidUntil = pData.actingValidUntil ?? null;
        let changed = false;

        if (params.isInactiveOrRemoved) {
            if (wasPresent) {
                nextAssignedMembers = prevAssignedMembers.filter((u) => u !== params.memberUid);
                changed = true;
            }
            if (isActing) {
                nextActing = null;
                nextActingValidUntil = null;
                changed = true;
            }
            if (isPrimary) {
                nextPrimary = null;
                changed = true;
            }
        } else {
            const shouldBeInProject = nextAssignedSet.has(projDoc.id) || isPrimary || isActing;
            if (shouldBeInProject && !wasPresent) {
                nextAssignedMembers = Array.from(new Set([...prevAssignedMembers, params.memberUid]));
                changed = true;
            } else if (!shouldBeInProject && wasPresent) {
                nextAssignedMembers = prevAssignedMembers.filter((u) => u !== params.memberUid);
                changed = true;
            }
        }

        if (!changed) continue;

        const nextEffectiveManager = nextActing || nextPrimary || null;
        const passiveModuleSnapshot = PassiveModuleSnapshotSchema.parse({
            projectId: projDoc.id,
            tenantId: String(pData.tenantId || params.accountId),
            projectName: String(pData.projectName || projDoc.id),
            operationalStatus: pData.operationalStatus || 'ACTIVE',
            regulatoryStage: pData.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
            authorizedMonthlyTpm: pData.sernageomin?.authorizedMonthlyTpm ?? null,
            effectiveManagerUid: nextEffectiveManager,
            assignedMemberIds: nextAssignedMembers,
            updatedAt: params.nowIso,
        });

        batch.set(
            projDoc.ref,
            {
                primaryManagerUid: nextPrimary,
                actingManagerUid: nextActing,
                actingValidUntil: nextActingValidUntil,
                effectiveManagerUid: nextEffectiveManager,
                assignedMemberIds: nextAssignedMembers,
                passiveModuleSnapshot,
                updatedAt: params.nowIso,
            },
            { merge: true }
        );
    }
}

function parseOptionalMemberPhoneE164(
    rawPhone: unknown
): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
    if (rawPhone === undefined) return { ok: true, value: undefined };
    if (rawPhone === null) return { ok: true, value: null };
    const trimmed = String(rawPhone).trim();
    if (!trimmed) return { ok: true, value: null };
    const phoneCheck = validateE164Phone(trimmed);
    if (!phoneCheck.valid) {
        return {
            ok: false,
            error:
                phoneCheck.reason ||
                'Teléfono E.164 inválido (se requiere prefijo internacional, ej. +56912345678).',
        };
    }
    return { ok: true, value: phoneCheck.normalized };
}

/**
 * Evalúa puramente si un actor puede mutar o remover un asiento B2B objetivo.
 * Protege siempre al titular OWNER de cualquier mutación o eliminación.
 */
export function canActorMutateTargetSeat(
    actorRole: string,
    isTargetOwner: boolean,
    targetRole: string
): boolean {
    const targetUpper = String(targetRole || '').trim().toUpperCase();
    if (isTargetOwner || targetUpper === 'OWNER') {
        return false;
    }
    const actorUpper = String(actorRole || '').trim().toUpperCase();
    return PRIVILEGED_MUTATOR_ROLES.has(actorUpper) && MUTABLE_TARGET_ROLES.has(targetUpper);
}

function normalizeLegacyB2BRole(rawRole: unknown, isOwnerFlag: boolean = false): B2BSeatRole {
    if (isOwnerFlag) return 'OWNER';
    const upper = String(rawRole || '').trim().toUpperCase();
    if (upper === 'OWNER') return 'OWNER';
    if (
        upper === 'ADMIN' ||
        upper === 'ADMINISTRADOR OPERATIVO' ||
        upper === 'SUBSCRIPTION_ADMIN' ||
        upper === 'BILLING_ONLY' ||
        upper === 'GENERAL_ADMIN'
    ) {
        return 'ADMIN';
    }
    if (upper === 'VIEWER') return 'VIEWER';
    return 'OPERATOR';
}

function isInactiveStatus(status: unknown): boolean {
    const st = String(status || 'ACTIVE').trim().toUpperCase();
    return st === 'SUSPENDED' || st === 'REVOKED' || st === 'INACTIVE' || st === 'DELETED';
}

function isReservedSystemEmail(emailLower: string): boolean {
    return (
        emailLower === 'dev@minreport.com' ||
        emailLower === 'admin@minreport.com' ||
        emailLower === env.SUPER_ADMIN_EMAIL.toLowerCase()
    );
}

interface StaffAuthzSuccess {
    ok: true;
    actorUid: string;
    actorEmail: string;
    actorRole: 'DEV_ROOT' | 'SUPER_ADMIN' | 'OWNER' | 'ADMIN' | 'OPERATIONS_MANAGER';
    actorB2BScope: B2BScope;
    actorAssignedProjectIds: string[];
    accountData: Record<string, any>;
}

interface StaffAuthzFailure {
    ok: false;
    status: number;
    error: string;
}

/**
 * Verifica que el solicitante sea OWNER/ADMIN de `accountId` (o DEV_ROOT / SUPER_ADMIN),
 * y opcionalmente autoriza `OPERATIONS_MANAGER` para consulta/enrolamiento acotado a sus faenas.
 */
async function authorizeStaffAccountAccess(
    req: AuthRequest,
    accountId: string,
    options: { allowOperationsManager?: boolean } = {}
): Promise<StaffAuthzSuccess | StaffAuthzFailure> {
    const caller = req.user;
    if (!caller?.uid) {
        return { ok: false, status: 401, error: 'No autorizado: sesión ausente.' };
    }

    const callerUid = String(caller.uid);
    const callerEmail = String(caller.email || '').toLowerCase();
    const emailVerifiedOk = caller.email_verified !== false;
    const tokenRole = String(caller.role || '').toUpperCase();

    const isDevRoot =
        caller.isMasterDev === true ||
        tokenRole === 'DEV_ROOT' ||
        callerUid === 'dev-master-root-uid' ||
        (emailVerifiedOk && callerEmail === 'dev@minreport.com');

    const isSuperAdmin =
        !isDevRoot &&
        (caller.admin === true ||
            tokenRole === 'SUPER_ADMIN' ||
            callerUid === 'super-admin-uid' ||
            (emailVerifiedOk &&
                (callerEmail === 'admin@minreport.com' ||
                    callerEmail === env.SUPER_ADMIN_EMAIL.toLowerCase())));

    const accountSnap = await db.collection('accounts').doc(accountId).get();
    if (!accountSnap.exists) {
        return { ok: false, status: 404, error: 'Cuenta corporativa no encontrada.' };
    }

    const accountData = accountSnap.data() || {};

    if (isDevRoot) {
        return {
            ok: true,
            actorUid: callerUid,
            actorEmail: callerEmail,
            actorRole: 'DEV_ROOT',
            actorB2BScope: 'CONTRACTUAL_ADMIN',
            actorAssignedProjectIds: [],
            accountData,
        };
    }

    if (isSuperAdmin) {
        return {
            ok: true,
            actorUid: callerUid,
            actorEmail: callerEmail,
            actorRole: 'SUPER_ADMIN',
            actorB2BScope: 'CONTRACTUAL_ADMIN',
            actorAssignedProjectIds: [],
            accountData,
        };
    }

    if (accountData.ownerId === callerUid) {
        return {
            ok: true,
            actorUid: callerUid,
            actorEmail: callerEmail,
            actorRole: 'OWNER',
            actorB2BScope: 'CONTRACTUAL_ADMIN',
            actorAssignedProjectIds: [],
            accountData,
        };
    }

    const adminAliases = new Set([
        'OWNER',
        'ADMIN',
        'ADMINISTRADOR OPERATIVO',
        'SUBSCRIPTION_ADMIN',
        'GENERAL_ADMIN',
    ]);

    const memberSnap = await db
        .collection('accounts')
        .doc(accountId)
        .collection('members')
        .doc(callerUid)
        .get();

    if (memberSnap.exists) {
        const memberData = memberSnap.data() || {};
        if (isInactiveStatus(memberData.status)) {
            return {
                ok: false,
                status: 403,
                error: 'MEMBRESIA_INACTIVA: El integrante no se encuentra activo en esta cuenta.',
            };
        }
        const memberRole = String(memberData.role || '').toUpperCase();
        const memberScope = String(memberData.b2bScope || '').toUpperCase();
        if (adminAliases.has(memberRole) && memberScope !== 'OPERATIONS_MANAGER') {
            return {
                ok: true,
                actorUid: callerUid,
                actorEmail: callerEmail,
                actorRole: memberRole === 'OWNER' ? 'OWNER' : 'ADMIN',
                actorB2BScope: 'CONTRACTUAL_ADMIN',
                actorAssignedProjectIds: normalizeAssignedProjectIds(memberData.assignedProjectIds),
                accountData,
            };
        }
        if (options.allowOperationsManager && memberScope === 'OPERATIONS_MANAGER') {
            return {
                ok: true,
                actorUid: callerUid,
                actorEmail: callerEmail,
                actorRole: 'OPERATIONS_MANAGER',
                actorB2BScope: 'OPERATIONS_MANAGER',
                actorAssignedProjectIds: normalizeAssignedProjectIds(memberData.assignedProjectIds),
                accountData,
            };
        }
        return {
            ok: false,
            status: 403,
            error: 'Prohibido: Se requiere rol OWNER o ADMIN sobre la cuenta objetivo.',
        };
    }

    const userSnap = await db.collection('users').doc(callerUid).get();
    if (userSnap.exists) {
        const memberships = userSnap.data()?.memberships;
        if (Array.isArray(memberships)) {
            const mem = memberships.find((m: any) => m?.accountId === accountId);
            const memRole = String(mem?.role || '').toUpperCase();
            const memScope = String(mem?.b2bScope || '').toUpperCase();
            if (mem && !isInactiveStatus(mem?.status)) {
                if (adminAliases.has(memRole) && memScope !== 'OPERATIONS_MANAGER') {
                    return {
                        ok: true,
                        actorUid: callerUid,
                        actorEmail: callerEmail,
                        actorRole: memRole === 'OWNER' ? 'OWNER' : 'ADMIN',
                        actorB2BScope: 'CONTRACTUAL_ADMIN',
                        actorAssignedProjectIds: normalizeAssignedProjectIds(mem?.assignedProjectIds),
                        accountData,
                    };
                }
                if (options.allowOperationsManager && memScope === 'OPERATIONS_MANAGER') {
                    return {
                        ok: true,
                        actorUid: callerUid,
                        actorEmail: callerEmail,
                        actorRole: 'OPERATIONS_MANAGER',
                        actorB2BScope: 'OPERATIONS_MANAGER',
                        actorAssignedProjectIds: normalizeAssignedProjectIds(mem?.assignedProjectIds),
                        accountData,
                    };
                }
            }
        }
    }

    return {
        ok: false,
        status: 403,
        error: 'Prohibido: Se requiere rol OWNER o ADMIN sobre la cuenta objetivo.',
    };
}

/**
 * Prepara escrituras atómicas en `user_directory` exclusivamente para RUT chilenos válidos.
 */
async function stageChileanUserDirectoryUpsertInBatch(
    batch: FirebaseFirestore.WriteBatch,
    params: {
        taxCheck: TaxIdValidationResult;
        fullName: string;
        uid: string;
        accountId: string;
        authEmail: string;
        role: B2BSeatRole;
        accountName: string;
        status: string;
    }
): Promise<void> {
    const clean = cleanRut(params.taxCheck.normalized);
    const variants = getRutVariants(clean);
    const formattedRun = params.taxCheck.formatted;
    const nowIso = new Date().toISOString();

    const entry = {
        accountId: params.accountId,
        uid: params.uid,
        authEmail: params.authEmail,
        role: params.role,
        type: 'BUSINESS',
        accountName: params.accountName,
        status: params.status,
    };

    for (const variant of variants) {
        const ref = db.collection('user_directory').doc(variant);
        const snap = await ref.get();
        if (snap.exists) {
            const current = snap.data() || {};
            const filtered = (Array.isArray(current.accounts) ? current.accounts : []).filter(
                (a: any) => a?.accountId !== params.accountId
            );
            filtered.push(entry);
            batch.update(ref, {
                uid: params.uid,
                run: formattedRun,
                fullName: params.fullName,
                accounts: filtered,
                updatedAt: nowIso,
            });
        } else {
            batch.set(ref, {
                uid: params.uid,
                run: formattedRun,
                fullName: params.fullName,
                accounts: [entry],
                createdAt: nowIso,
                updatedAt: nowIso,
            });
        }
    }
}

async function stageChileanUserDirectoryRemovalInBatch(
    batch: FirebaseFirestore.WriteBatch,
    rawTaxId: string,
    accountId: string
): Promise<void> {
    if (!rawTaxId) return;
    const taxCheck = validateTaxId(rawTaxId, 'CL');
    if (!taxCheck.valid) return;

    const clean = cleanRut(taxCheck.normalized);
    const variants = getRutVariants(clean);
    const nowIso = new Date().toISOString();

    for (const variant of variants) {
        const ref = db.collection('user_directory').doc(variant);
        const snap = await ref.get();
        if (!snap.exists) continue;
        const current = snap.data() || {};
        const remaining = (Array.isArray(current.accounts) ? current.accounts : []).filter(
            (a: any) => a?.accountId !== accountId
        );
        if (remaining.length === 0) {
            batch.delete(ref);
        } else {
            batch.update(ref, {
                accounts: remaining,
                updatedAt: nowIso,
            });
        }
    }
}

/**
 * GET /api/staff/members?accountId={accountId}
 */
router.get('/members', async (req: AuthRequest, res: Response): Promise<any> => {
    try {
        const accountId = String(
            req.query.accountId || req.headers['x-active-account-id'] || req.headers['x-tenant-id'] || ''
        ).trim();

        if (!accountId) {
            return res.status(400).json({ error: 'El parámetro accountId es obligatorio.' });
        }

        const authz = await authorizeStaffAccountAccess(req, accountId, {
            allowOperationsManager: true,
        });
        if (!authz.ok) {
            return res.status(authz.status).json({ error: authz.error });
        }

        const { accountData } = authz;
        const isOpsManagerCaller = authz.actorRole === 'OPERATIONS_MANAGER';
        const ownerId = typeof accountData.ownerId === 'string' ? accountData.ownerId.trim() : '';
        const defaultCountryCode = String(accountData.countryCode || accountData.country || 'CL').toUpperCase();

        const membersSnap = await db.collection('accounts').doc(accountId).collection('members').get();
        const membersByUid = new Map<string, any>();

        for (const docSnap of membersSnap.docs) {
            const d = docSnap.data() || {};
            const uid = docSnap.id;
            const isOwner = Boolean(ownerId && uid === ownerId) || d.isOwner === true;
            const role = normalizeLegacyB2BRole(d.role, isOwner);
            const b2bScope = resolveEffectiveB2BScope(d.b2bScope, role);
            const assignedProjectIds = normalizeAssignedProjectIds(d.assignedProjectIds);
            const perms = normalizeSeatPermissionsForRole(role, d.allowedModules, d.canViewBilling);
            const memberEmail = String(d.email || '');

            membersByUid.set(uid, {
                uid,
                userId: String(d.userId || uid),
                email: memberEmail,
                isNoEmailFieldWorker: Boolean(
                    d.isNoEmailFieldWorker || isInternalFieldWorkerEmail(memberEmail)
                ),
                fullName: String(d.fullName || d.displayName || ''),
                taxId: String(d.taxId || d.run || d.rut || ''),
                countryCode: String(d.countryCode || defaultCountryCode).toUpperCase(),
                role,
                b2bScope,
                fieldSpecialization: (d.fieldSpecialization as FieldSpecialization) ?? null,
                assignedProjectIds,
                jobTitle: String(d.jobTitle || ''),
                allowedModules: perms.allowedModules,
                canViewBilling: perms.canViewBilling,
                phoneE164:
                    typeof d.phoneE164 === 'string' && d.phoneE164.trim()
                        ? d.phoneE164.trim()
                        : null,
                whatsappOptInAt: d.whatsappOptInAt ?? null,
                whatsappOptInStatus: resolveWhatsappOptInStatus(d),
                supplyProfile: d.supplyProfile ?? null,
                notificationPreferences: d.notificationPreferences ?? null,
                status: String(d.status || 'ACTIVE').toUpperCase(),
                invitedAt: d.invitedAt ?? d.joinedAt ?? null,
                updatedAt: d.updatedAt ?? d.invitedAt ?? d.joinedAt ?? null,
            });
        }

        if (!isOpsManagerCaller && ownerId && !membersByUid.has(ownerId)) {
            let ownerUserData: Record<string, any> = {};
            try {
                const ownerSnap = await db.collection('users').doc(ownerId).get();
                if (ownerSnap.exists) {
                    ownerUserData = ownerSnap.data() || {};
                }
            } catch {
                ownerUserData = {};
            }

            const perms = normalizeSeatPermissionsForRole('OWNER');
            const ownerPhone =
                typeof ownerUserData.phoneE164 === 'string' && ownerUserData.phoneE164.trim()
                    ? ownerUserData.phoneE164.trim()
                    : typeof accountData.mandatario?.phoneE164 === 'string' &&
                        accountData.mandatario.phoneE164.trim()
                      ? accountData.mandatario.phoneE164.trim()
                      : null;
            membersByUid.set(ownerId, {
                uid: ownerId,
                userId: ownerId,
                email: String(ownerUserData.email || accountData.mandatario?.email || ''),
                isNoEmailFieldWorker: false,
                fullName: String(
                    ownerUserData.fullName ||
                        ownerUserData.displayName ||
                        accountData.mandatario?.fullName ||
                        'Titular de Cuenta'
                ),
                taxId: String(ownerUserData.taxId || accountData.mandatario?.taxId || ''),
                countryCode: String(ownerUserData.countryCode || defaultCountryCode).toUpperCase(),
                role: 'OWNER' as B2BSeatRole,
                b2bScope: 'CONTRACTUAL_ADMIN' as B2BScope,
                fieldSpecialization: null,
                assignedProjectIds: [],
                jobTitle: String(accountData.mandatario?.jobTitle || 'Titular de Cuenta'),
                allowedModules: perms.allowedModules,
                canViewBilling: perms.canViewBilling,
                phoneE164: ownerPhone,
                whatsappOptInAt: ownerUserData.whatsappOptInAt ?? null,
                whatsappOptInStatus: resolveWhatsappOptInStatus({
                    ...ownerUserData,
                    phoneE164: ownerPhone,
                }),
                supplyProfile: ownerUserData.supplyProfile ?? null,
                notificationPreferences: ownerUserData.notificationPreferences ?? null,
                status: String(ownerUserData.status || accountData.status || 'ACTIVE').toUpperCase(),
                invitedAt: accountData.createdAt ?? null,
                updatedAt: accountData.updatedAt ?? accountData.createdAt ?? null,
            });
        }

        const allMembers = Array.from(membersByUid.values()).sort((a, b) => {
            const rankDiff = (ROLE_ORDER[a.role as B2BSeatRole] ?? 9) - (ROLE_ORDER[b.role as B2BSeatRole] ?? 9);
            if (rankDiff !== 0) return rankDiff;
            return String(a.fullName || a.email).localeCompare(String(b.fullName || b.email), 'es');
        });

        const members = isOpsManagerCaller
            ? filterMembersForOperationsManager(
                  allMembers,
                  authz.actorUid,
                  authz.actorAssignedProjectIds
              )
            : allMembers;

        return res.status(200).json({ members });
    } catch (error: any) {
        console.error('[Staff API] Error listando miembros:', error);
        return res.status(500).json({ error: error?.message || 'Error al listar integrantes de la cuenta' });
    }
});

/**
 * Handler unificado para POST /api/staff/members y alias POST /api/staff/create-worker
 */
async function handleUpsertMember(req: AuthRequest, res: Response): Promise<any> {
    try {
        const validation = UpsertB2BMemberPayloadSchema.safeParse(req.body);
        if (!validation.success) {
            return res.status(400).json({
                error: validation.error.issues[0]?.message || 'Validación de datos de integrante fallida',
                details: validation.error.format(),
            });
        }

        const {
            accountId,
            accountName,
            email,
            displayName,
            taxId,
            countryCode,
            role,
            b2bScope,
            fieldSpecialization,
            assignedProjectIds,
            jobTitle,
            allowedModules,
            canViewBilling,
            phoneE164,
            whatsappOptInAt,
            supplyProfile,
            notificationPreferences,
            stepUpProof,
        } = validation.data;

        const phoneCheck = parseOptionalMemberPhoneE164(phoneE164);
        if (!phoneCheck.ok) {
            return res.status(400).json({ error: phoneCheck.error });
        }

        const authz = await authorizeStaffAccountAccess(req, accountId, {
            allowOperationsManager: true,
        });
        if (!authz.ok) {
            return res.status(authz.status).json({ error: authz.error });
        }

        const { accountData } = authz;
        const accountType = String(accountData.type || '').toUpperCase();
        const accountClass = String(accountData.classification || '').toLowerCase();
        const licensing = accountData.licensing || {};

        if (
            licensing.allowInternalUsers === false ||
            accountType === 'EDUCATIONAL' ||
            accountClass === 'edu' ||
            accountData.isEduSandbox === true
        ) {
            return res.status(403).json({
                error: 'LICENCIA_RESTRINGIDA: Esta cuenta no permite dar de alta usuarios internos (entorno EDU / monousuario).',
            });
        }

        const operationalTopology: OperationalTopology =
            accountData.operationalTopology === 'MULTI_SITE_SEGREGATED'
                ? 'MULTI_SITE_SEGREGATED'
                : 'SINGLE_SITE_INTEGRATED';
        const effectiveB2BScope = resolveEffectiveB2BScope(b2bScope, role);
        const normalizedAssignedProjects = normalizeAssignedProjectIds(assignedProjectIds);

        // Un OPERATIONS_MANAGER solo puede enrolar FIELD_WORKER en sus propias faenas asignadas
        if (authz.actorRole === 'OPERATIONS_MANAGER') {
            if (effectiveB2BScope !== 'FIELD_WORKER' || role !== 'OPERATOR') {
                return res.status(403).json({
                    error: 'OPERATIONS_MANAGER solo puede enrolar personal de terreno (FIELD_WORKER / OPERATOR).',
                    code: 'OPS_MANAGER_SCOPE_RESTRICTED',
                });
            }
            const allowedSet = new Set(authz.actorAssignedProjectIds);
            if (
                normalizedAssignedProjects.length === 0 ||
                normalizedAssignedProjects.some((pid) => !allowedSet.has(pid))
            ) {
                return res.status(403).json({
                    error: 'OPERATIONS_MANAGER debe asignar el trabajador exclusivamente a sus faenas asignadas.',
                    code: 'OPS_MANAGER_PROJECT_OUT_OF_SCOPE',
                });
            }
        }

        const coherenceCheck = validateTopologyScopeCoherence({
            operationalTopology,
            role,
            b2bScope: effectiveB2BScope,
        });
        if (!coherenceCheck.ok) {
            return res.status(403).json({
                error: coherenceCheck.error,
                code: coherenceCheck.code,
            });
        }

        const trimmedTaxId = String(taxId || '').trim();
        let taxCheck: TaxIdValidationResult | null = null;
        if (trimmedTaxId.length > 0) {
            taxCheck = validateTaxId(trimmedTaxId, countryCode);
            if (!taxCheck.valid) {
                return res.status(400).json({
                    error: taxCheck.reason || `Identificador tributario inválido para país ${countryCode}.`,
                });
            }
        }

        const rawEmailTrimmed = String(email || '').trim().toLowerCase();
        let normalizedEmail = rawEmailTrimmed;
        let isNoEmailFieldWorker = false;

        if (effectiveB2BScope === 'FIELD_WORKER' && rawEmailTrimmed.length === 0) {
            // Enrolamiento de terreno sin correo corporativo: requiere RUT válido + teléfono E.164 (+56 en CL)
            if (!taxCheck?.valid) {
                return res.status(400).json({
                    error: 'Personal de terreno sin correo requiere RUT/identificador tributario válido.',
                    code: 'FIELD_WORKER_RUT_REQUIRED',
                });
            }
            if (!phoneCheck.value) {
                return res.status(400).json({
                    error: 'Personal de terreno sin correo requiere teléfono móvil E.164 válido (ej. +569XXXXXXXX).',
                    code: 'FIELD_WORKER_PHONE_REQUIRED',
                });
            }
            if (countryCode === 'CL' && !phoneCheck.value.startsWith('+56')) {
                return res.status(400).json({
                    error: 'Personal de terreno en Chile requiere teléfono +56 válido.',
                    code: 'FIELD_WORKER_CL_PHONE_REQUIRED',
                });
            }
            normalizedEmail = buildInternalFieldWorkerEmail(taxCheck.normalized);
            isNoEmailFieldWorker = true;
        } else {
            const auditedException = (accountData.corporateEmailException || null) as
                | CorporateEmailAuditedException
                | null;
            const emailPolicy = evaluateCorporateEmailPolicy(rawEmailTrimmed, {
                auditedException,
            });
            if (!emailPolicy.allowed) {
                return res.status(403).json({
                    error:
                        emailPolicy.reason ||
                        'Los roles corporativos web no permiten dominios de correo particulares.',
                    code: emailPolicy.code,
                });
            }
            normalizedEmail = emailPolicy.normalizedEmail;
        }

        if (isReservedSystemEmail(normalizedEmail)) {
            return res.status(403).json({
                error: 'OPERACION_PROHIBIDA: No es posible vincular cuentas maestras reservadas del sistema.',
            });
        }

        let userRecord;
        let isNewUser = false;
        try {
            userRecord = await auth.getUserByEmail(normalizedEmail);
        } catch (error: any) {
            if (error?.code !== 'auth/user-not-found') {
                throw error;
            }
            userRecord = await auth.createUser({
                email: normalizedEmail,
                emailVerified: false,
                displayName,
                disabled: false,
            });
            isNewUser = true;
        }

        if (!isNewUser) {
            const singleAccountCheck = await assertEmailNotBoundToOtherAccount({
                uid: userRecord.uid,
                emailLower: normalizedEmail,
                targetAccountId: accountId,
                actorUid: authz.actorUid,
                source: 'staff.upsertMember',
            });
            if (!singleAccountCheck.ok) {
                return res.status(singleAccountCheck.status).json({
                    error: singleAccountCheck.error,
                    code: singleAccountCheck.code,
                    existingAccountId: singleAccountCheck.existingAccountId,
                });
            }
        }

        const memberRef = db.collection('accounts').doc(accountId).collection('members').doc(userRecord.uid);
        const existingMemberSnap = await memberRef.get();
        const existingMemberData = existingMemberSnap.exists ? existingMemberSnap.data() || {} : {};

        const isTargetOwner =
            (typeof accountData.ownerId === 'string' && accountData.ownerId === userRecord.uid) ||
            existingMemberData.isOwner === true ||
            String(existingMemberData.role || '').toUpperCase() === 'OWNER';

        if (isTargetOwner) {
            return res.status(403).json({
                error: 'OPERACION_PROHIBIDA: No es posible sobrescribir el asiento titular OWNER.',
            });
        }

        if (existingMemberSnap.exists) {
            const existingNormalizedRole = normalizeLegacyB2BRole(existingMemberData.role, false);
            const existingScope = resolveEffectiveB2BScope(
                existingMemberData.b2bScope,
                existingNormalizedRole
            );
            if (authz.actorRole === 'OPERATIONS_MANAGER') {
                if (existingScope !== 'FIELD_WORKER') {
                    return res.status(403).json({
                        error: 'OPERATIONS_MANAGER solo puede actualizar personal de terreno (FIELD_WORKER) de sus faenas.',
                        code: 'OPS_MANAGER_SCOPE_RESTRICTED',
                    });
                }
                const allowedSet = new Set(authz.actorAssignedProjectIds);
                const existingAssigned = normalizeAssignedProjectIds(existingMemberData.assignedProjectIds);
                if (existingAssigned.length > 0 && !existingAssigned.some((pid) => allowedSet.has(pid))) {
                    return res.status(403).json({
                        error: 'OPERATIONS_MANAGER no puede modificar integrantes fuera de sus faenas asignadas.',
                        code: 'OPS_MANAGER_MEMBER_OUT_OF_SCOPE',
                    });
                }
            }
            const transitionCheck = validateTopologyScopeCoherence({
                operationalTopology,
                role,
                b2bScope: effectiveB2BScope,
                existingB2BScope: existingScope,
                isTargetOwner: false,
            });
            if (!transitionCheck.ok) {
                return res.status(403).json({
                    error: transitionCheck.error,
                    code: transitionCheck.code,
                });
            }
        }

        // Validar cupo maxUsers únicamente cuando es un miembro nuevo en la cuenta
        if (!existingMemberSnap.exists && typeof licensing.maxUsers === 'number' && licensing.maxUsers > 0) {
            const membersCountSnap = await db
                .collection('accounts')
                .doc(accountId)
                .collection('members')
                .count()
                .get();
            if (membersCountSnap.data().count >= licensing.maxUsers) {
                return res.status(403).json({
                    error: `LIMITE_USUARIOS_ALCANZADO: La cuenta alcanzó el máximo permitido de ${licensing.maxUsers} usuarios.`,
                });
            }
        }

        if (!stepUpProof) {
            return res.status(401).json({
                error: 'Autorización Step-Up OTP requerida para registrar o modificar integrantes.',
                code: 'STEPUP_PROOF_MISSING',
            });
        }
        const hashCheck = computeStaffCanonicalRequestStepUpHash(req);
        if (!hashCheck.ok) {
            return res.status(hashCheck.status).json({
                error: hashCheck.error,
                code: hashCheck.errorCode,
            });
        }
        const stepUpRes = await StepUpOtpService.consumeStepUpProof({
            stepUpProof,
            uid: authz.actorUid,
            email: authz.actorEmail || 'admin-b2b@minreport.local',
            tenantId: accountId,
            actionType: 'STAFF_MUTATION',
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

        const userProfileRef = db.collection('users').doc(userRecord.uid);
        const userProfileSnap = await userProfileRef.get();
        const existingUserData = userProfileSnap.exists ? userProfileSnap.data() || {} : {};

        const userStatusUpper = String(existingUserData.status || '').toUpperCase();
        const existingMemberStatusUpper = String(existingMemberData.status || '').toUpperCase();
        const needsSetupToken =
            !isNoEmailFieldWorker &&
            (isNewUser ||
                !userProfileSnap.exists ||
                userStatusUpper !== 'ACTIVE' ||
                existingMemberStatusUpper === 'PENDING');

        const memberStatus = isNoEmailFieldWorker
            ? existingMemberStatusUpper === 'SUSPENDED' || existingMemberStatusUpper === 'REVOKED'
                ? existingMemberStatusUpper
                : 'ACTIVE'
            : needsSetupToken
              ? 'PENDING'
              : 'ACTIVE';
        const effectiveModulesInput =
            authz.actorRole === 'OPERATIONS_MANAGER' && existingMemberSnap.exists
                ? existingMemberData.allowedModules || allowedModules
                : allowedModules;
        const normalizedPerms = normalizeSeatPermissionsForRole(role, effectiveModulesInput, canViewBilling);
        const nowMs = Date.now();
        const storedTaxId = taxCheck ? taxCheck.formatted : String(existingMemberData.taxId || existingMemberData.run || '');
        const previousPhoneE164 =
            typeof existingMemberData.phoneE164 === 'string' && existingMemberData.phoneE164.trim()
                ? existingMemberData.phoneE164.trim()
                : null;
        const resolvedPhoneE164 =
            phoneCheck.value !== undefined ? phoneCheck.value : previousPhoneE164;

        // Doble Opt-In Ley N° 21.719 (P0-06): alta o cambio de teléfono de un tercero JAMÁS otorga consentimiento unilateral.
        let resolvedWhatsappOptInAt: string | number | null = null;
        let resolvedWhatsappOptInStatus: WhatsAppOptInStatus = 'UNSET';
        if (!resolvedPhoneE164) {
            resolvedWhatsappOptInAt = null;
            resolvedWhatsappOptInStatus = 'UNSET';
        } else if (
            !existingMemberSnap.exists ||
            resolvedPhoneE164 !== previousPhoneE164 ||
            !existingMemberData.whatsappOptInAt
        ) {
            resolvedWhatsappOptInAt = null;
            resolvedWhatsappOptInStatus = 'PENDING_DOUBLE_OPT_IN';
        } else {
            resolvedWhatsappOptInAt = existingMemberData.whatsappOptInAt;
            resolvedWhatsappOptInStatus = resolveWhatsappOptInStatus(existingMemberData);
        }
        void whatsappOptInAt;

        const resolvedSupplyProfile =
            supplyProfile !== undefined ? supplyProfile : (existingMemberData.supplyProfile ?? null);
        const resolvedNotificationPreferences =
            notificationPreferences !== undefined
                ? notificationPreferences
                : (existingMemberData.notificationPreferences ?? null);

        const existingMemberships = (Array.isArray(existingUserData.memberships) ? existingUserData.memberships : [])
            .filter((m: any) => m?.accountId !== accountId)
            .map(({ passwordHash: _ph, ...rest }: any) => rest);

        const existingAssignedForMerge = normalizeAssignedProjectIds(existingMemberData.assignedProjectIds);
        const allowedManagerSet = new Set(authz.actorAssignedProjectIds);
        const preservedOtherManagerProjects =
            authz.actorRole === 'OPERATIONS_MANAGER' && existingMemberSnap.exists
                ? existingAssignedForMerge.filter((pid) => !allowedManagerSet.has(pid))
                : [];
        const resolvedAssignedProjects =
            assignedProjectIds !== undefined
                ? normalizeAssignedProjectIds([...preservedOtherManagerProjects, ...normalizedAssignedProjects])
                : existingAssignedForMerge;
        const resolvedFieldSpec: FieldSpecialization | null =
            effectiveB2BScope === 'FIELD_WORKER'
                ? (fieldSpecialization ?? (existingMemberData.fieldSpecialization as FieldSpecialization) ?? 'MULTI_ROLE')
                : null;

        existingMemberships.push({
            accountId,
            accountName,
            companyName: accountName,
            role,
            b2bScope: effectiveB2BScope,
            operationalTopology,
            ...(resolvedFieldSpec ? { fieldSpecialization: resolvedFieldSpec } : {}),
            assignedProjectIds: resolvedAssignedProjects,
            isNoEmailFieldWorker,
            jobTitle: jobTitle || '',
            countryCode,
            allowedModules: normalizedPerms.allowedModules,
            canViewBilling: normalizedPerms.canViewBilling,
            ...(resolvedPhoneE164 !== null ? { phoneE164: resolvedPhoneE164 } : {}),
            whatsappOptInAt: resolvedWhatsappOptInAt,
            whatsappOptInStatus: resolvedWhatsappOptInStatus,
            ...(resolvedSupplyProfile !== null ? { supplyProfile: resolvedSupplyProfile } : {}),
            ...(resolvedNotificationPreferences !== null
                ? { notificationPreferences: resolvedNotificationPreferences }
                : {}),
            type: 'BUSINESS',
            status: memberStatus,
            joinedAt: existingMemberData.invitedAt ?? nowMs,
            updatedAt: nowMs,
        });

        const batch = db.batch();

        batch.set(
            userProfileRef,
            {
                uid: userRecord.uid,
                email: normalizedEmail,
                isNoEmailFieldWorker,
                fullName: displayName,
                displayName,
                role: existingUserData.role || 'USER',
                classification: existingUserData.classification || 'b2b',
                countryCode: existingUserData.countryCode || countryCode,
                ...(storedTaxId ? { taxId: existingUserData.taxId || storedTaxId } : {}),
                ...(phoneCheck.value !== undefined
                    ? {
                          phoneE164: resolvedPhoneE164,
                          whatsappOptInAt: resolvedWhatsappOptInAt,
                          whatsappOptInStatus: resolvedWhatsappOptInStatus,
                      }
                    : {}),
                memberships: existingMemberships,
                status:
                    existingUserData.status === 'ACTIVE' || isNoEmailFieldWorker
                        ? 'ACTIVE'
                        : 'PENDING',
                updatedAt: nowMs,
            },
            { merge: true }
        );

        batch.set(
            memberRef,
            {
                uid: userRecord.uid,
                userId: userRecord.uid,
                email: normalizedEmail,
                isNoEmailFieldWorker,
                fieldActivationMode: isNoEmailFieldWorker
                    ? 'AUTO_ACTIVE_NO_WEB_LOGIN'
                    : 'WEB_SETUP_TOKEN',
                accessChannels: isNoEmailFieldWorker ? ['MOBILE_APP', 'WHATSAPP'] : ['WEB', 'MOBILE_APP'],
                fullName: displayName,
                taxId: storedTaxId,
                countryCode,
                role,
                b2bScope: effectiveB2BScope,
                fieldSpecialization: resolvedFieldSpec,
                assignedProjectIds: resolvedAssignedProjects,
                jobTitle: jobTitle || '',
                allowedModules: normalizedPerms.allowedModules,
                canViewBilling: normalizedPerms.canViewBilling,
                phoneE164: resolvedPhoneE164,
                whatsappOptInAt: resolvedWhatsappOptInAt,
                whatsappOptInStatus: resolvedWhatsappOptInStatus,
                supplyProfile: resolvedSupplyProfile,
                notificationPreferences: resolvedNotificationPreferences,
                status: memberStatus,
                invitedAt: existingMemberData.invitedAt ?? nowMs,
                updatedAt: nowMs,
            },
            { merge: true }
        );

        let setupLink: string | null = null;
        if (needsSetupToken && !isNoEmailFieldWorker) {
            const { rawToken, hashedToken, expiresAt } = generateSetupToken();
            const tokenTaxId = taxCheck ? taxCheck.normalized : '';
            const tokenRef = db.collection('setup_tokens').doc(rawToken);
            batch.set(tokenRef, {
                accountId,
                uid: userRecord.uid,
                taxId: tokenTaxId,
                hashedToken,
                expiresAt,
                ttlExpiresAt: computeShortTtlTimestamp(24 * 60 * 60 * 1000),
                used: false,
                createdAt: nowMs,
            });
            const baseUrl = getCanonicalWebUrl();
            setupLink = `${baseUrl}/setup-access?accountId=${encodeURIComponent(accountId)}&taxId=${encodeURIComponent(tokenTaxId)}&name=${encodeURIComponent(displayName)}&accountName=${encodeURIComponent(accountName)}&type=BUSINESS&token=${encodeURIComponent(rawToken)}`;
        }

        if (countryCode === 'CL' && taxCheck?.valid) {
            await stageChileanUserDirectoryUpsertInBatch(batch, {
                taxCheck,
                fullName: displayName,
                uid: userRecord.uid,
                accountId,
                authEmail: normalizedEmail,
                role,
                accountName,
                status: memberStatus,
            });
        }

        await stageProjectProfilesSyncForMemberInBatch(batch, {
            accountId,
            memberUid: userRecord.uid,
            nextAssignedProjectIds: resolvedAssignedProjects,
            isInactiveOrRemoved: isInactiveStatus(memberStatus),
            nowIso: new Date(nowMs).toISOString(),
        });

        await batch.commit();

        if (setupLink) {
            try {
                await EmailService.sendEmail({
                    from: 'MINREPORT Onboarding <no-reply@minreport.com>',
                    to: normalizedEmail,
                    subject: `Configuración de Acceso Operativo — ${accountName}`,
                    html: `
                        <div style="font-family: 'Atkinson Hyperlegible Next', system-ui, sans-serif; max-width: 600px; color: #334155; padding: 34px 21px;">
                            <div style="background: #F8FAFC; border-left: 4px solid #C68346; padding: 21px; margin-bottom: 21px;">
                                <p style="margin: 0; font-size: 15px; font-weight: 700; color: #0F172A; text-transform: uppercase;">
                                    ALTA DE ASIENTO B2B (${role}): ${displayName}
                                </p>
                                <p style="margin: 13px 0 0 0; font-size: 14px; line-height: 1.5;">
                                    Has sido registrado en <strong>${accountName}</strong>. Configura tu clave de acceso en las próximas 24 horas.
                                </p>
                            </div>
                            <div style="text-align: center; margin: 34px 0;">
                                <a href="${setupLink}" style="background: #0F172A; color: #FFFFFF; padding: 13px 34px; text-decoration: none; font-weight: 700; display: inline-block; font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em;">
                                    Configurar Credenciales
                                </a>
                            </div>
                        </div>
                    `,
                });
            } catch (emailError) {
                console.error('[Staff API] Error al enviar email de configuración:', emailError);
            }
        }

        await AuditLedger.record({
            tenantId: accountId,
            actorUid: authz.actorUid,
            actorEmail: authz.actorEmail || 'system@minreport.local',
            action: 'B2B_TEAM_MEMBER_UPSERTED',
            module: 'b2b-core',
            targetEntity: userRecord.uid,
            details: {
                memberEmail: isNoEmailFieldWorker ? '[INTERNAL_FIELD_ALIAS]' : maskEmailForLog(normalizedEmail),
                role,
                b2bScope: effectiveB2BScope,
                operationalTopology,
                assignedProjectIds: resolvedAssignedProjects,
                isNoEmailFieldWorker,
                rutHash: computeRutAuditHash(storedTaxId),
                channel: 'WEB',
                countryCode,
                allowedModules: normalizedPerms.allowedModules,
                canViewBilling: normalizedPerms.canViewBilling,
                hasPhoneE164: Boolean(resolvedPhoneE164),
                hasWhatsappOptIn: Boolean(resolvedWhatsappOptInAt),
                supplyRole: resolvedSupplyProfile?.role ?? null,
                isNewUser,
                status: memberStatus,
            },
            ipAddress: extractClientIp(req),
        });

        return res.status(201).json({
            uid: userRecord.uid,
            isNewUser,
            status: memberStatus,
            b2bScope: effectiveB2BScope,
            assignedProjectIds: resolvedAssignedProjects,
            isNoEmailFieldWorker,
            message: isNoEmailFieldWorker
                ? 'Personal de terreno enrolado sin email corporativo (identidad RUT + teléfono +56).'
                : isNewUser
                  ? 'Integrante creado y enlace de configuración enviado.'
                  : 'Membresía de integrante actualizada correctamente.',
        });
    } catch (error: any) {
        console.error('[Staff API] Error en alta/actualización de integrante:', error);
        return res.status(500).json({
            error: error?.message || 'Error al registrar integrante',
        });
    }
}

router.post('/members', handleUpsertMember);
router.post('/create-worker', handleUpsertMember);

/**
 * PATCH /api/staff/members/:memberUid
 */
router.patch('/members/:memberUid', async (req: AuthRequest, res: Response): Promise<any> => {
    try {
        const memberUid = String(req.params.memberUid || '').trim();
        if (!memberUid) {
            return res.status(400).json({ error: 'Identificador memberUid obligatorio.' });
        }

        const validation = UpdateB2BMemberPayloadSchema.safeParse(req.body);
        if (!validation.success) {
            return res.status(400).json({
                error: validation.error.issues[0]?.message || 'Validación HITL fallida (se requiere confirmación ACTUALIZAR).',
                details: validation.error.format(),
            });
        }

        const {
            accountId,
            role,
            b2bScope,
            fieldSpecialization,
            assignedProjectIds,
            jobTitle,
            allowedModules,
            canViewBilling,
            status,
            phoneE164,
            whatsappOptInAt,
            supplyProfile,
            notificationPreferences,
            stepUpProof,
        } = validation.data;

        const phoneCheck = parseOptionalMemberPhoneE164(phoneE164);
        if (!phoneCheck.ok) {
            return res.status(400).json({ error: phoneCheck.error });
        }

        const authz = await authorizeStaffAccountAccess(req, accountId);
        if (!authz.ok) {
            return res.status(authz.status).json({ error: authz.error });
        }

        const memberRef = db.collection('accounts').doc(accountId).collection('members').doc(memberUid);
        const memberSnap = await memberRef.get();
        const isAccountOwnerUid = Boolean(authz.accountData.ownerId && authz.accountData.ownerId === memberUid);

        if (!memberSnap.exists && !isAccountOwnerUid) {
            return res.status(404).json({ error: 'Integrante no encontrado en la cuenta corporativa.' });
        }

        const memberData = memberSnap.exists ? memberSnap.data() || {} : {};
        const isTargetOwner =
            isAccountOwnerUid ||
            memberData.isOwner === true ||
            String(memberData.role || '').toUpperCase() === 'OWNER';

        const currentNormalizedRole = normalizeLegacyB2BRole(memberData.role, isTargetOwner);
        if (!canActorMutateTargetSeat(authz.actorRole, isTargetOwner, currentNormalizedRole)) {
            return res.status(403).json({
                error: 'PROHIBIDO_MUTAR_OWNER: No está autorizado para modificar el asiento del titular o este nivel de rol.',
            });
        }

        const nextRole: B2BSeatRole = role ?? currentNormalizedRole;
        const currentScope = resolveEffectiveB2BScope(memberData.b2bScope, currentNormalizedRole);
        const nextB2BScope: B2BScope =
            b2bScope ?? (role ? resolveEffectiveB2BScope(undefined, nextRole) : currentScope);
        const accountTopology: OperationalTopology =
            authz.accountData.operationalTopology === 'MULTI_SITE_SEGREGATED'
                ? 'MULTI_SITE_SEGREGATED'
                : 'SINGLE_SITE_INTEGRATED';

        const patchCoherence = validateTopologyScopeCoherence({
            operationalTopology: accountTopology,
            role: nextRole,
            b2bScope: nextB2BScope,
            existingB2BScope: currentScope,
            isTargetOwner,
        });
        if (!patchCoherence.ok) {
            return res.status(403).json({
                error: patchCoherence.error,
                code: patchCoherence.code,
            });
        }

        if (!stepUpProof) {
            return res.status(401).json({
                error: 'Autorización Step-Up OTP requerida para actualizar integrantes.',
                code: 'STEPUP_PROOF_MISSING',
            });
        }
        const hashCheck = computeStaffCanonicalRequestStepUpHash(req);
        if (!hashCheck.ok) {
            return res.status(hashCheck.status).json({
                error: hashCheck.error,
                code: hashCheck.errorCode,
            });
        }
        const stepUpRes = await StepUpOtpService.consumeStepUpProof({
            stepUpProof,
            uid: authz.actorUid,
            email: authz.actorEmail || 'admin-b2b@minreport.local',
            tenantId: accountId,
            actionType: 'STAFF_MUTATION',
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

        const nextAssignedProjectIds =
            assignedProjectIds !== undefined
                ? normalizeAssignedProjectIds(assignedProjectIds)
                : normalizeAssignedProjectIds(memberData.assignedProjectIds);
        const nextFieldSpecialization: FieldSpecialization | null =
            nextB2BScope === 'FIELD_WORKER'
                ? (fieldSpecialization ?? (memberData.fieldSpecialization as FieldSpecialization) ?? 'MULTI_ROLE')
                : null;
        const rawAllowedFromBody =
            req.body?.allowedModules && typeof req.body.allowedModules === 'object'
                ? (req.body.allowedModules as Record<string, unknown>)
                : null;
        // Preservar `allowedModules.supply` existente cuando el caller omita la clave en el PATCH (cero revocación silenciosa)
        const nextModulesInput = allowedModules
            ? {
                  ...allowedModules,
                  supply:
                      rawAllowedFromBody && rawAllowedFromBody.supply !== undefined
                          ? allowedModules.supply
                          : typeof memberData.allowedModules?.supply === 'boolean'
                            ? memberData.allowedModules.supply
                            : allowedModules.supply,
              }
            : memberData.allowedModules;
        const nextBillingInput = canViewBilling !== undefined ? canViewBilling : memberData.canViewBilling;
        const normalizedPerms = normalizeSeatPermissionsForRole(nextRole, nextModulesInput, nextBillingInput);
        const nextJobTitle = jobTitle !== undefined ? jobTitle : String(memberData.jobTitle || '');
        const nextStatus = status ?? String(memberData.status || 'ACTIVE').toUpperCase();
        const existingPhoneE164 =
            typeof memberData.phoneE164 === 'string' && memberData.phoneE164.trim()
                ? memberData.phoneE164.trim()
                : null;
        const nextPhoneE164 =
            phoneCheck.value !== undefined ? phoneCheck.value : existingPhoneE164;

        // Doble Opt-In Ley N° 21.719 (P0-06): mutación administrativa de teléfono de tercero jamás otorga opt-in unilateral
        let nextWhatsappOptInAt: string | number | null = memberData.whatsappOptInAt ?? null;
        let nextWhatsappOptInStatus: WhatsAppOptInStatus = resolveWhatsappOptInStatus(memberData);
        if (!nextPhoneE164) {
            nextWhatsappOptInAt = null;
            nextWhatsappOptInStatus = 'UNSET';
        } else if (phoneCheck.value !== undefined && nextPhoneE164 !== existingPhoneE164) {
            nextWhatsappOptInAt = null;
            nextWhatsappOptInStatus = 'PENDING_DOUBLE_OPT_IN';
        } else if (!memberData.whatsappOptInAt) {
            nextWhatsappOptInAt = null;
            nextWhatsappOptInStatus =
                nextWhatsappOptInStatus === 'REVOKED' ? 'REVOKED' : 'PENDING_DOUBLE_OPT_IN';
        }
        void whatsappOptInAt;

        const nextSupplyProfile =
            supplyProfile !== undefined ? supplyProfile : (memberData.supplyProfile ?? null);
        const nextNotificationPreferences =
            notificationPreferences !== undefined
                ? notificationPreferences
                : (memberData.notificationPreferences ?? null);
        const nowMs = Date.now();

        const userRef = db.collection('users').doc(memberUid);
        const userSnap = await userRef.get();

        const batch = db.batch();
        batch.set(
            memberRef,
            {
                role: nextRole,
                b2bScope: nextB2BScope,
                fieldSpecialization: nextFieldSpecialization,
                assignedProjectIds: nextAssignedProjectIds,
                jobTitle: nextJobTitle,
                allowedModules: normalizedPerms.allowedModules,
                canViewBilling: normalizedPerms.canViewBilling,
                phoneE164: nextPhoneE164,
                whatsappOptInAt: nextWhatsappOptInAt,
                whatsappOptInStatus: nextWhatsappOptInStatus,
                supplyProfile: nextSupplyProfile,
                notificationPreferences: nextNotificationPreferences,
                status: nextStatus,
                updatedAt: nowMs,
            },
            { merge: true }
        );

        if (userSnap.exists) {
            const userData = userSnap.data() || {};
            const existingMemberships = (Array.isArray(userData.memberships) ? userData.memberships : []).map(
                ({ passwordHash: _ph, ...rest }: any) => rest
            );
            let matched = false;
            const updatedMemberships = existingMemberships.map((m: any) => {
                if (m?.accountId !== accountId) return m;
                matched = true;
                return {
                    ...m,
                    role: nextRole,
                    b2bScope: nextB2BScope,
                    operationalTopology: accountTopology,
                    fieldSpecialization: nextFieldSpecialization,
                    assignedProjectIds: nextAssignedProjectIds,
                    jobTitle: nextJobTitle,
                    allowedModules: normalizedPerms.allowedModules,
                    canViewBilling: normalizedPerms.canViewBilling,
                    phoneE164: nextPhoneE164,
                    whatsappOptInAt: nextWhatsappOptInAt,
                    whatsappOptInStatus: nextWhatsappOptInStatus,
                    supplyProfile: nextSupplyProfile,
                    notificationPreferences: nextNotificationPreferences,
                    status: nextStatus,
                    updatedAt: nowMs,
                };
            });
            if (!matched) {
                updatedMemberships.push({
                    accountId,
                    accountName: String(authz.accountData.name || accountId),
                    companyName: String(authz.accountData.name || accountId),
                    role: nextRole,
                    b2bScope: nextB2BScope,
                    operationalTopology: accountTopology,
                    fieldSpecialization: nextFieldSpecialization,
                    assignedProjectIds: nextAssignedProjectIds,
                    jobTitle: nextJobTitle,
                    allowedModules: normalizedPerms.allowedModules,
                    canViewBilling: normalizedPerms.canViewBilling,
                    phoneE164: nextPhoneE164,
                    whatsappOptInAt: nextWhatsappOptInAt,
                    whatsappOptInStatus: nextWhatsappOptInStatus,
                    supplyProfile: nextSupplyProfile,
                    notificationPreferences: nextNotificationPreferences,
                    type: 'BUSINESS',
                    status: nextStatus,
                    joinedAt: memberData.invitedAt ?? nowMs,
                    updatedAt: nowMs,
                });
            }
            const userPatch: Record<string, any> = {
                memberships: updatedMemberships,
                updatedAt: nowMs,
            };
            if (phoneCheck.value !== undefined) {
                userPatch.phoneE164 = nextPhoneE164;
                userPatch.whatsappOptInAt = nextWhatsappOptInAt;
                userPatch.whatsappOptInStatus = nextWhatsappOptInStatus;
            }
            batch.update(userRef, userPatch);
        }

        await stageProjectProfilesSyncForMemberInBatch(batch, {
            accountId,
            memberUid,
            nextAssignedProjectIds,
            isInactiveOrRemoved: isInactiveStatus(nextStatus),
            nowIso: new Date(nowMs).toISOString(),
        });

        await batch.commit();

        await AuditLedger.record({
            tenantId: accountId,
            actorUid: authz.actorUid,
            actorEmail: authz.actorEmail || 'system@minreport.local',
            action: 'B2B_TEAM_MEMBER_UPDATED',
            module: 'b2b-core',
            targetEntity: memberUid,
            details: {
                role: nextRole,
                b2bScope: nextB2BScope,
                assignedProjectIds: nextAssignedProjectIds,
                jobTitle: nextJobTitle,
                allowedModules: normalizedPerms.allowedModules,
                canViewBilling: normalizedPerms.canViewBilling,
                hasPhoneE164: Boolean(nextPhoneE164),
                hasWhatsappOptIn: Boolean(nextWhatsappOptInAt),
                supplyRole: nextSupplyProfile?.role ?? null,
                status: nextStatus,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
                channel: 'WEB',
            },
            ipAddress: extractClientIp(req),
        });

        return res.status(200).json({
            success: true,
            uid: memberUid,
        });
    } catch (error: any) {
        console.error('[Staff API] Error actualizando integrante:', error);
        return res.status(500).json({ error: error?.message || 'Error al actualizar integrante' });
    }
});

/**
 * PATCH /api/staff/me/supply-channel
 * Auto-enrolamiento soberano del propio titular (`OWNER`/`ADMIN`/`OPERATOR`) en su canal WhatsApp
 * y perfil de Abastecimiento sin `403`, bajo HITL `"ACTUALIZAR"` y Ley N° 21.719.
 * Bloquea explícitamente cualquier intento de mutar `role`, `status`, `isOwner` o `allowedModules`.
 */
router.patch('/me/supply-channel', async (req: AuthRequest, res: Response): Promise<any> => {
    try {
        const caller = req.user;
        if (!caller?.uid) {
            return res.status(401).json({ error: 'No autorizado: sesión ausente.' });
        }

        const rawBody = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
        const forbiddenPrivilegeKeys = ['role', 'status', 'isOwner', 'allowedModules', 'canViewBilling'];
        const attemptedPrivilegeKey = forbiddenPrivilegeKeys.find((k) => k in rawBody);
        if (attemptedPrivilegeKey) {
            return res.status(403).json({
                error: `PROHIBIDO: No está permitido modificar '${attemptedPrivilegeKey}' mediante auto-enrolamiento de canal.`,
                code: 'FORBIDDEN_SELF_PRIVILEGE_MUTATION',
            });
        }

        const validation = SelfSupplyChannelPayloadSchema.safeParse(rawBody);
        if (!validation.success) {
            return res.status(400).json({
                error:
                    validation.error.issues[0]?.message ||
                    'Validación HITL fallida (se requiere confirmationKeyword=ACTUALIZAR).',
                details: validation.error.format(),
            });
        }

        const {
            accountId: bodyAccountId,
            phoneE164,
            whatsappOptInAccepted,
            supplyProfile,
            notificationPreferences,
            stepUpProof,
        } = validation.data;

        const phoneCheck = parseOptionalMemberPhoneE164(phoneE164);
        if (!phoneCheck.ok) {
            return res.status(400).json({ error: phoneCheck.error });
        }

        const callerUid = String(caller.uid).trim();
        const callerEmail = String(caller.email || '').trim().toLowerCase();

        const userRef = db.collection('users').doc(callerUid);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? userSnap.data() || {} : {};

        const accountId = String(
            bodyAccountId ||
                req.headers['x-active-account-id'] ||
                req.headers['x-tenant-id'] ||
                caller.activeAccountId ||
                userData.lastActiveAccountId ||
                userData.primaryAccountId ||
                ''
        ).trim();

        if (!accountId) {
            return res.status(400).json({ error: 'El identificador accountId es obligatorio.' });
        }

        const accountSnap = await db.collection('accounts').doc(accountId).get();
        if (!accountSnap.exists) {
            return res.status(404).json({ error: 'Cuenta corporativa no encontrada.' });
        }
        const accountData = accountSnap.data() || {};

        const memberRef = db.collection('accounts').doc(accountId).collection('members').doc(callerUid);
        const memberSnap = await memberRef.get();
        const memberData = memberSnap.exists ? memberSnap.data() || {} : {};

        const userMembership = Array.isArray(userData.memberships)
            ? userData.memberships.find((m: any) => m?.accountId === accountId)
            : undefined;

        const isOwner =
            (typeof accountData.ownerId === 'string' && accountData.ownerId === callerUid) ||
            memberData.isOwner === true ||
            String(memberData.role || '').toUpperCase() === 'OWNER' ||
            String(userMembership?.role || '').toUpperCase() === 'OWNER';

        const isMemberPresent = isOwner || memberSnap.exists || Boolean(userMembership);
        if (!isMemberPresent) {
            return res.status(403).json({
                error: 'Prohibido: No posees membresía activa en la cuenta especificada.',
            });
        }

        if (memberSnap.exists && isInactiveStatus(memberData.status)) {
            return res.status(403).json({
                error: 'Prohibido: Tu membresía en esta cuenta se encuentra inactiva o suspendida.',
            });
        }

        const effectiveStatus = String(
            memberData.status || userMembership?.status || userData.status || 'ACTIVE'
        ).toUpperCase();
        if (isInactiveStatus(effectiveStatus)) {
            return res.status(403).json({
                error: 'Prohibido: Tu membresía en esta cuenta se encuentra inactiva o suspendida.',
            });
        }

        const effectiveSeatRole = normalizeLegacyB2BRole(
            memberData.role || userMembership?.role || caller.role,
            isOwner
        );
        if (effectiveSeatRole !== 'OWNER' && effectiveSeatRole !== 'ADMIN' && effectiveSeatRole !== 'OPERATOR') {
            return res.status(403).json({
                error: 'Prohibido: Solo titulares OWNER, ADMIN u OPERATOR pueden auto-enrolar canal WhatsApp.',
            });
        }

        if (supplyProfile !== undefined && effectiveSeatRole !== 'OWNER' && effectiveSeatRole !== 'ADMIN') {
            return res.status(403).json({
                error: 'Prohibido: Solo roles OWNER o ADMIN pueden modificar su propio supplyProfile.',
                code: 'FORBIDDEN_SUPPLY_PROFILE_SELF_MUTATION',
            });
        }

        const mutatesCriticalChannelOrPerms =
            phoneE164 !== undefined ||
            whatsappOptInAccepted !== undefined ||
            supplyProfile !== undefined;
        if (mutatesCriticalChannelOrPerms || stepUpProof) {
            if (!stepUpProof) {
                return res.status(401).json({
                    error: 'Autorización Step-Up OTP requerida para modificar canal WhatsApp o permisos de abastecimiento.',
                    code: 'STEPUP_PROOF_MISSING',
                });
            }
            const hashCheck = computeStaffCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }
            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof,
                uid: callerUid,
                email: callerEmail || 'admin-b2b@minreport.local',
                tenantId: accountId,
                actionType: 'STAFF_MUTATION',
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
        }

        const existingPhone =
            typeof memberData.phoneE164 === 'string' && memberData.phoneE164.trim()
                ? memberData.phoneE164.trim()
                : typeof userData.phoneE164 === 'string' && userData.phoneE164.trim()
                  ? userData.phoneE164.trim()
                  : null;
        const nextPhoneE164 = phoneCheck.value !== undefined ? phoneCheck.value : existingPhone;

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        let nextWhatsappOptInAt: string | number | null =
            memberData.whatsappOptInAt ?? userData.whatsappOptInAt ?? null;
        let nextWhatsappOptInStatus: WhatsAppOptInStatus = resolveWhatsappOptInStatus({
            ...userData,
            ...memberData,
            phoneE164: nextPhoneE164,
        });
        let nextWhatsappOptOutAt: string | null = memberData.whatsappOptOutAt ?? null;

        if (whatsappOptInAccepted === true) {
            if (!nextPhoneE164) {
                return res.status(400).json({
                    error: 'Debe registrar un teléfono E.164 válido para activar el consentimiento WhatsApp.',
                });
            }
            nextWhatsappOptInAt = nowIso;
            nextWhatsappOptInStatus = 'ACTIVE';
            nextWhatsappOptOutAt = null;
        } else if (whatsappOptInAccepted === false) {
            nextWhatsappOptInAt = null;
            nextWhatsappOptInStatus = 'REVOKED';
            nextWhatsappOptOutAt = nowIso;
        } else if (!nextPhoneE164) {
            nextWhatsappOptInAt = null;
            nextWhatsappOptInStatus = 'UNSET';
        } else if (phoneCheck.value !== undefined && nextPhoneE164 !== existingPhone) {
            nextWhatsappOptInAt = null;
            nextWhatsappOptInStatus = 'PENDING_DOUBLE_OPT_IN';
        }

        const nextSupplyProfile =
            supplyProfile !== undefined
                ? supplyProfile
                : (memberData.supplyProfile ?? userData.supplyProfile ?? null);

        const baseNotifPrefs =
            notificationPreferences !== undefined
                ? notificationPreferences
                : (memberData.notificationPreferences ?? userData.notificationPreferences ?? null);
        const nextNotificationPreferences =
            whatsappOptInAccepted === false && baseNotifPrefs
                ? { ...baseNotifPrefs, whatsappEnabled: false }
                : whatsappOptInAccepted === false
                  ? { emailEnabled: true, whatsappEnabled: false }
                  : baseNotifPrefs;

        const perms = normalizeSeatPermissionsForRole(
            effectiveSeatRole,
            memberData.allowedModules ?? userMembership?.allowedModules,
            memberData.canViewBilling ?? userMembership?.canViewBilling
        );

        const fullName = String(
            memberData.fullName ||
                memberData.displayName ||
                userData.fullName ||
                userData.displayName ||
                accountData.mandatario?.fullName ||
                callerEmail ||
                'Titular de Cuenta'
        ).trim();

        const batch = db.batch();

        batch.set(
            memberRef,
            {
                uid: callerUid,
                userId: callerUid,
                email: String(memberData.email || userData.email || callerEmail),
                fullName,
                role: effectiveSeatRole,
                ...(isOwner ? { isOwner: true } : {}),
                allowedModules: perms.allowedModules,
                canViewBilling: perms.canViewBilling,
                phoneE164: nextPhoneE164,
                whatsappOptInAt: nextWhatsappOptInAt,
                whatsappOptInStatus: nextWhatsappOptInStatus,
                whatsappOptOutAt: nextWhatsappOptOutAt,
                supplyProfile: nextSupplyProfile,
                notificationPreferences: nextNotificationPreferences,
                status: memberData.status || 'ACTIVE',
                updatedAt: nowMs,
            },
            { merge: true }
        );

        if (userSnap.exists) {
            const existingMemberships = (Array.isArray(userData.memberships) ? userData.memberships : []).map(
                ({ passwordHash: _ph, ...rest }: any) => rest
            );
            let matched = false;
            const updatedMemberships = existingMemberships.map((m: any) => {
                if (m?.accountId !== accountId) return m;
                matched = true;
                return {
                    ...m,
                    phoneE164: nextPhoneE164,
                    whatsappOptInAt: nextWhatsappOptInAt,
                    whatsappOptInStatus: nextWhatsappOptInStatus,
                    supplyProfile: nextSupplyProfile,
                    notificationPreferences: nextNotificationPreferences,
                    updatedAt: nowMs,
                };
            });
            if (!matched) {
                updatedMemberships.push({
                    accountId,
                    accountName: String(accountData.name || accountId),
                    companyName: String(accountData.name || accountId),
                    role: effectiveSeatRole,
                    allowedModules: perms.allowedModules,
                    canViewBilling: perms.canViewBilling,
                    phoneE164: nextPhoneE164,
                    whatsappOptInAt: nextWhatsappOptInAt,
                    whatsappOptInStatus: nextWhatsappOptInStatus,
                    supplyProfile: nextSupplyProfile,
                    notificationPreferences: nextNotificationPreferences,
                    type: 'BUSINESS',
                    status: 'ACTIVE',
                    joinedAt: nowMs,
                    updatedAt: nowMs,
                });
            }
            batch.update(userRef, {
                phoneE164: nextPhoneE164,
                whatsappOptInAt: nextWhatsappOptInAt,
                whatsappOptInStatus: nextWhatsappOptInStatus,
                supplyProfile: nextSupplyProfile,
                notificationPreferences: nextNotificationPreferences,
                memberships: updatedMemberships,
                updatedAt: nowMs,
            });
        }

        await batch.commit();

        await AuditLedger.record({
            tenantId: accountId,
            actorUid: callerUid,
            actorEmail: callerEmail || 'self@minreport.local',
            action: 'SUPPLY_MEMBER_SELF_ENROLLMENT',
            module: 'supply',
            targetEntity: callerUid,
            details: {
                seatRole: effectiveSeatRole,
                hasPhoneE164: Boolean(nextPhoneE164),
                whatsappOptInStatus: nextWhatsappOptInStatus,
                hasWhatsappOptIn: Boolean(nextWhatsappOptInAt),
                supplyRole: nextSupplyProfile?.role ?? null,
            },
            ipAddress: extractClientIp(req),
        });

        return res.status(200).json({
            success: true,
            uid: callerUid,
            accountId,
            phoneE164: nextPhoneE164,
            whatsappOptInAt: nextWhatsappOptInAt,
            whatsappOptInStatus: nextWhatsappOptInStatus,
            supplyProfile: nextSupplyProfile,
            notificationPreferences: nextNotificationPreferences,
        });
    } catch (error: any) {
        console.error('[Staff API] Error en auto-enrolamiento de canal Supply:', error);
        return res.status(500).json({
            error: error?.message || 'Error actualizando tu canal de Abastecimiento.',
        });
    }
});

/**
 * DELETE /api/staff/members/:memberUid
 */
router.delete('/members/:memberUid', async (req: AuthRequest, res: Response): Promise<any> => {
    try {
        const memberUid = String(req.params.memberUid || '').trim();
        if (!memberUid) {
            return res.status(400).json({ error: 'Identificador memberUid obligatorio.' });
        }

        const validation = RemoveB2BMemberPayloadSchema.safeParse({
            accountId: req.body?.accountId ?? req.query?.accountId,
            confirmationKeyword: req.body?.confirmationKeyword ?? req.query?.confirmationKeyword,
            stepUpProof: req.body?.stepUpProof ?? req.query?.stepUpProof,
        });

        if (!validation.success) {
            return res.status(400).json({
                error: validation.error.issues[0]?.message || 'Validación HITL fallida (se requiere accountId y confirmationKeyword=ACTUALIZAR).',
                details: validation.error.format(),
            });
        }

        const { accountId, stepUpProof } = validation.data;

        const authz = await authorizeStaffAccountAccess(req, accountId);
        if (!authz.ok) {
            return res.status(authz.status).json({ error: authz.error });
        }

        const memberRef = db.collection('accounts').doc(accountId).collection('members').doc(memberUid);
        const memberSnap = await memberRef.get();
        const isAccountOwnerUid = Boolean(authz.accountData.ownerId && authz.accountData.ownerId === memberUid);

        if (!memberSnap.exists && !isAccountOwnerUid) {
            return res.status(404).json({ error: 'Integrante no encontrado en la cuenta corporativa.' });
        }

        const memberData = memberSnap.exists ? memberSnap.data() || {} : {};
        const isTargetOwner =
            isAccountOwnerUid ||
            memberData.isOwner === true ||
            String(memberData.role || '').toUpperCase() === 'OWNER';

        const currentNormalizedRole = normalizeLegacyB2BRole(memberData.role, isTargetOwner);
        if (!canActorMutateTargetSeat(authz.actorRole, isTargetOwner, currentNormalizedRole)) {
            return res.status(403).json({
                error: 'PROHIBIDO_ELIMINAR_OWNER: El titular OWNER no puede ser removido de la cuenta.',
            });
        }

        if (!stepUpProof) {
            return res.status(401).json({
                error: 'Autorización Step-Up OTP requerida para desvincular integrantes.',
                code: 'STEPUP_PROOF_MISSING',
            });
        }
        const hashCheck = computeStaffCanonicalRequestStepUpHash(req);
        if (!hashCheck.ok) {
            return res.status(hashCheck.status).json({
                error: hashCheck.error,
                code: hashCheck.errorCode,
            });
        }
        const stepUpRes = await StepUpOtpService.consumeStepUpProof({
            stepUpProof,
            uid: authz.actorUid,
            email: authz.actorEmail || 'admin-b2b@minreport.local',
            tenantId: accountId,
            actionType: 'STAFF_MUTATION',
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

        const userRef = db.collection('users').doc(memberUid);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? userSnap.data() || {} : {};
        const nowMs = Date.now();

        const batch = db.batch();
        if (memberSnap.exists) {
            batch.delete(memberRef);
        }

        if (userSnap.exists) {
            const remainingMemberships = (Array.isArray(userData.memberships) ? userData.memberships : [])
                .filter((m: any) => m?.accountId !== accountId)
                .map(({ passwordHash: _ph, ...rest }: any) => rest);

            const userPatch: Record<string, any> = {
                memberships: remainingMemberships,
                updatedAt: nowMs,
            };

            if (userData.lastActiveAccountId === accountId) {
                userPatch.lastActiveAccountId = remainingMemberships[0]?.accountId ?? null;
            }
            if (userData.primaryAccountId === accountId) {
                userPatch.primaryAccountId = remainingMemberships[0]?.accountId ?? null;
            }

            batch.update(userRef, userPatch);
        }

        const candidateTaxId = String(memberData.taxId || memberData.run || userData.taxId || '').trim();
        const candidateCountry = String(
            memberData.countryCode || userData.countryCode || authz.accountData.countryCode || 'CL'
        ).toUpperCase();

        if (candidateCountry === 'CL' && candidateTaxId) {
            await stageChileanUserDirectoryRemovalInBatch(batch, candidateTaxId, accountId);
        }

        await stageProjectProfilesSyncForMemberInBatch(batch, {
            accountId,
            memberUid,
            nextAssignedProjectIds: [],
            isInactiveOrRemoved: true,
            nowIso: new Date(nowMs).toISOString(),
        });

        await batch.commit();

        // ARCO-P (Ley N° 21.719): purgar sesiones WhatsApp activas del integrante y anonimizar
        // datos de contacto personal en requisiciones y rendiciones conservando la integridad fiscal.
        const nowIso = new Date().toISOString();
        const removedEmailRaw = String(memberData.email || userData.email || '').trim().toLowerCase();
        const removedEmailHash = removedEmailRaw
            ? crypto.createHash('sha256').update(removedEmailRaw).digest('hex')
            : null;
        const removedEmailMasked = removedEmailRaw ? maskEmailForLog(removedEmailRaw) : null;

        const rawPhone = String(memberData.phoneE164 || userData.phoneE164 || '').trim();
        const phoneValidation = rawPhone ? validateE164Phone(rawPhone) : null;
        const normalizedPhone = phoneValidation?.valid ? phoneValidation.normalized : rawPhone || null;
        const phoneHash = normalizedPhone
            ? crypto.createHash('sha256').update(normalizedPhone).digest('hex')
            : null;
        const safeTenantSlug = accountId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
        const deterministicSessionId = normalizedPhone
            ? `wasess_${safeTenantSlug}_${crypto
                  .createHash('sha256')
                  .update(`${accountId}::${normalizedPhone}`)
                  .digest('hex')
                  .slice(0, 20)}`
            : null;

        let purgedWhatsappSessions = 0;
        let anonymizedRequisitions = 0;
        let anonymizedExpenseReports = 0;

        try {
            const deletedSessionIds = new Set<string>();
            const sessSnap = await db
                .collection('supply_whatsapp_sessions')
                .where('tenantId', '==', accountId)
                .get();
            for (const sDoc of sessSnap.docs) {
                const sData = sDoc.data() || {};
                const matchesMember =
                    sData.memberUid === memberUid ||
                    (normalizedPhone && sData.phoneE164 === normalizedPhone) ||
                    (rawPhone && sData.phoneE164 === rawPhone) ||
                    (phoneHash && sData.phoneHash === phoneHash) ||
                    (deterministicSessionId && sDoc.id === deterministicSessionId);
                if (matchesMember) {
                    await sDoc.ref.delete().catch(() => {});
                    deletedSessionIds.add(sDoc.id);
                    purgedWhatsappSessions += 1;
                }
            }
            if (deterministicSessionId && !deletedSessionIds.has(deterministicSessionId)) {
                const directSessRef = db.collection('supply_whatsapp_sessions').doc(deterministicSessionId);
                const directSessSnap = await directSessRef.get().catch(() => null);
                if (directSessSnap?.exists) {
                    await directSessRef.delete().catch(() => {});
                    purgedWhatsappSessions += 1;
                }
            }
        } catch (arcoSessErr) {
            console.warn('[Staff API][ARCO-P] Error purgando sesiones WhatsApp:', arcoSessErr);
        }

        try {
            const reqSnap = await db
                .collection('supply_requisitions')
                .where('tenantId', '==', accountId)
                .get();
            for (const rDoc of reqSnap.docs) {
                const rData = rDoc.data() || {};
                const matchesRequester =
                    rData.requesterUid === memberUid ||
                    (phoneHash && rData.requesterPhoneHash === phoneHash) ||
                    (normalizedPhone && rData.requesterPhoneE164 === normalizedPhone);
                if (matchesRequester) {
                    await rDoc.ref
                        .set(
                            {
                                requesterName: '[ANONIMIZADO_ARCO_P]',
                                requesterPhoneE164: null,
                                requesterPhoneMasked: null,
                                requesterPhoneHash: null,
                                arcoAnonymizedAt: nowIso,
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        )
                        .catch(() => {});
                    anonymizedRequisitions += 1;
                }
            }
        } catch (arcoReqErr) {
            console.warn('[Staff API][ARCO-P] Error anonimizando requisiciones:', arcoReqErr);
        }

        try {
            const expSnap = await db
                .collection('supply_expense_reports')
                .where('tenantId', '==', accountId)
                .get();
            for (const eDoc of expSnap.docs) {
                const eData = eDoc.data() || {};
                if (eData.custodianUid === memberUid) {
                    await eDoc.ref
                        .set(
                            {
                                custodianName: '[ANONIMIZADO_ARCO_P]',
                                arcoAnonymizedAt: nowIso,
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        )
                        .catch(() => {});
                    anonymizedExpenseReports += 1;
                }
            }
        } catch (arcoExpErr) {
            console.warn('[Staff API][ARCO-P] Error anonimizando rendiciones SII:', arcoExpErr);
        }

        await AuditLedger.record({
            tenantId: accountId,
            actorUid: authz.actorUid,
            actorEmail: authz.actorEmail || 'system@minreport.local',
            action: 'B2B_TEAM_MEMBER_REMOVED',
            module: 'b2b-core',
            targetEntity: memberUid,
            details: {
                removedEmailMasked,
                removedEmailHash,
                removedRole: currentNormalizedRole,
                arcoPurgedWhatsappSessions: purgedWhatsappSessions,
                arcoAnonymizedRequisitions: anonymizedRequisitions,
                arcoAnonymizedExpenseReports: anonymizedExpenseReports,
            },
            ipAddress: extractClientIp(req),
        });

        return res.status(200).json({
            success: true,
            uid: memberUid,
            arcoCleanup: {
                purgedWhatsappSessions,
                anonymizedRequisitions,
                anonymizedExpenseReports,
            },
        });
    } catch (error: any) {
        console.error('[Staff API] Error removiendo integrante:', error);
        return res.status(500).json({ error: error?.message || 'Error al eliminar integrante' });
    }
});

export default router;
