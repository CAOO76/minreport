import { Router, type Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import { db } from '../config/firebase';
import { evaluatePilotExpiration } from '../contracts/session.contracts';
import { AuditLedger } from '../core/audit-ledger';
import {
    AISwarmUnavailableError,
    ResilientAIClient,
    UngroundedEvidenceError,
} from '../core/resilient-ai-client';
import { CasStorageService } from '../core/media/CasStorageService';
import { MediaDigestorServer } from '../core/media/MediaDigestorServer';
import { requireAuth, type AuthRequest } from '../middleware/auth';
import {
    aiRateLimiter,
    extractClientIp,
    mutationRateLimiter,
} from '../middleware/rateLimiter';
import type { ScopedRequest } from '../middleware/sessionScope';
import {
    buildSpatialPointCloudGlbMesh,
    inspectGlbBinaryMetrics,
    type GlbSurfaceBuildResult,
} from '../modules/geolapp/glb-surface.builder';
import {
    computeSpatialStockpileVolume,
    SpatialVolumeValidationError,
    type SpatialSurfaceGrid,
} from '../modules/geolapp/spatial-volume.engine';
import { runSovereignCloudSfmMvs } from '../modules/geolapp/photogrammetry/cloud-sfm-mvs.service';
import type { AprilTagScaleDetectionResult } from '../modules/geolapp/photogrammetry/apriltag-scale.service';
import {
    checkDeviceCompatibilityOnDemand,
    DeviceCompatibilityValidationError,
    listRegisteredDeviceCompatibility,
} from '../modules/geolapp/device-compatibility.service';
import {
    AcopiosLifecycleStatusSchema,
    AcopiosMetrologyGradeSchema,
    AcopiosReconciliationStatusSchema,
    CaptureSessionPackageV2Schema,
    evaluateStockpileReconciliation,
    MeasurementGroundTruthInputSchema,
    SpatialTargetAnchorSchema,
    WalkRingPoseSchema,
    WallConfinementModeSchema,
    type AcopiosMetrologyGrade,
    type GroundTruthRecord,
    type GroundTruthReferenceMethod,
} from '../contracts/acopios.contracts';
import {
    CalibrationInsufficientSamplesError,
    computeDeviationMetrics,
    generateSovereignAiCalibrationDiagnosis,
    recomputeCalibrationProfileLOOCV,
} from '../modules/geolapp/calibration-learning.service';
import {
    generateAndStoreStaticSatelliteMap,
    isValidStaticMapCoordinatePair,
} from '../modules/geolapp/stockpile-static-map.service';
import { safeFetchExternal } from '../utils/ssrfGuard';

const router = Router();

const TENANT_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;
const STOCKPILE_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;

const CopperDomainSchema = z.enum([
    'OXIDO_CU',
    'MIXTO_CU',
    'SULFURO_SECUNDARIO_CU',
    'SULFURO_PRIMARIO_CU',
    'CONCENTRADO_CU',
    'BAJA_LEY_CU',
    'ESTERIL_RIPIOS',
]);

const StockpileStatusSchema = z.enum(['ACTIVE', 'ARCHIVED', 'CONCILIATED', 'CLOSED']);
const StockpileClosureReasonSchema = z.enum([
    'SHIPPED',
    'FIELD_REMOVED',
    'ZERO_VOLUME',
    'MANUAL_CLOSE',
]);

const CopperGovernanceAlertSchema = z.object({
    code: z.enum([
        'SULFIDE_AGING_WARNING',
        'SULFIDE_AGING_CRITICAL',
        'CONCENTRATE_TML_EXCEEDED',
    ]),
    severity: z.enum(['WARNING', 'CRITICAL', 'BLOCK']),
    message: z.string().max(500),
    residenceDays: z.number().finite().optional(),
    moisturePct: z.number().finite().optional(),
    tmlLimitPct: z.number().finite().optional(),
});

const RosinRammlerCurvePointSchema = z.object({
    size_mm: z.number().finite().positive(),
    passing_pct: z.number().finite().min(0).max(100),
});

const RosinRammlerHitlSchema = z
    .object({
        xc_mm: z.number().finite().positive(),
        uniformity_n: z.number().finite().positive(),
        p80_mm: z.number().finite().nonnegative(),
        p50_mm: z.number().finite().nonnegative(),
        p20_mm: z.number().finite().nonnegative(),
        oversize_count: z.number().int().nonnegative(),
        oversize_threshold_mm: z.number().finite().positive(),
        source: z.string().trim().min(1).max(80),
        max_boulder_mm: z.number().finite().nonnegative().optional(),
        curve: z.array(RosinRammlerCurvePointSchema).max(64).optional(),
    })
    .nullable()
    .optional();

const HitlPatchSchema = z.object({
    name: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(2500).optional(),
    clase: z.enum(['mineral', 'esteril', 'baja_ley']).nullable().optional(),
    status: StockpileStatusSchema.optional(),
    location_ref: z.string().trim().max(240).optional(),
    project_id: z.string().trim().max(128).nullable().optional(),
    project_name: z.string().trim().max(240).nullable().optional(),
    geo_point: z
        .object({
            latitude: z.number().finite().min(-90).max(90),
            longitude: z.number().finite().min(-180).max(180),
            altitude: z.number().finite().nullable(),
            accuracy: z.number().finite().nonnegative().optional(),
        })
        .optional(),
    static_map_url: z
        .string()
        .max(2048)
        .refine((val) => !val.startsWith('data:'), 'Prohibido Base64 en static_map_url')
        .optional(),
    static_map_sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    static_map_original_bytes: z.number().finite().nonnegative().optional(),
    static_map_optimized_bytes: z.number().finite().nonnegative().optional(),
    static_map_savings_pct: z.number().finite().min(0).max(100).optional(),
    initial_photo_url: z
        .string()
        .max(2048)
        .refine((val) => !val.startsWith('data:'), 'Prohibido Base64 en initial_photo_url')
        .optional(),
    thumbnail_url: z
        .string()
        .max(2048)
        .refine((val) => !val.startsWith('data:'), 'Prohibido Base64 en thumbnail_url')
        .optional(),
    last_photo_url: z
        .string()
        .max(2048)
        .refine((val) => !val.startsWith('data:'), 'Prohibido Base64 en last_photo_url')
        .optional(),
    last_volume_m3: z.number().finite().nonnegative().optional(),
    last_weight_t: z.number().finite().nonnegative().optional(),
    last_measured_at: z.number().finite().nonnegative().optional(),
    last_geometry_type: z.string().trim().max(80).optional(),
    last_delta_volumen_m3: z.number().finite().nullable().optional(),
    last_delta_volumen_pct: z.number().finite().nullable().optional(),
    closed_at: z.number().finite().nonnegative().nullable().optional(),
    closed_by: z.string().trim().max(160).nullable().optional(),
    closure_reason: StockpileClosureReasonSchema.nullable().optional(),
    closure_cause: z.string().trim().max(300).nullable().optional(),
    closure_origin: z.enum(['MOBILE_FIELD']).nullable().optional(),
    dispatch_reference: z.string().trim().max(240).nullable().optional(),
    dispatch_transport: z.string().trim().max(200).nullable().optional(),
    dispatch_destination: z.string().trim().max(200).nullable().optional(),
    dispatch_timestamp: z.number().finite().nonnegative().nullable().optional(),
    shipped_weight_t: z.number().finite().nonnegative().nullable().optional(),
    pre_closure_volume_m3: z.number().finite().nonnegative().nullable().optional(),
    volumen: z.number().finite().nonnegative().optional(),
    volume_m3: z.number().finite().nonnegative().optional(),
    weight_t: z.number().finite().nonnegative().optional(),
    peso_final_toneladas: z.number().finite().nonnegative().optional(),
    density_factor: z.number().finite().positive().max(25).optional(),
    tipo_granulometria: z.enum(['COLPAS', 'GRANSA', 'MIXTO', 'FINOS']).optional(),
    geometria: z.string().trim().max(80).optional(),
    peso_romana: z.number().finite().nonnegative().nullable().optional(),
    factor_real: z.number().finite().positive().max(25).optional(),
    copper_domain: CopperDomainSchema.optional(),
    moisture_pct: z.number().finite().min(0).max(100).nullable().optional(),
    tml_pct: z.number().finite().min(0).max(100).nullable().optional(),
    wet_weight_thm: z.number().finite().nonnegative().nullable().optional(),
    dry_weight_tms: z.number().finite().nonnegative().nullable().optional(),
    cu_total_pct: z.number().finite().min(0).max(100).nullable().optional(),
    cu_soluble_pct: z.number().finite().min(0).max(100).nullable().optional(),
    fine_cu_t: z.number().finite().nonnegative().nullable().optional(),
    residence_days: z.number().finite().nonnegative().nullable().optional(),
    copper_governance_alerts: z.array(CopperGovernanceAlertSchema).max(20).optional(),
    p80_mm: z.number().finite().nonnegative().nullable().optional(),
    rosin_rammler: RosinRammlerHitlSchema,
    mesh_url: z
        .string()
        .max(2048)
        .refine((val) => !val.startsWith('data:'), 'Prohibido Base64 en mesh_url')
        .nullable()
        .optional(),
    mesh_sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable()
        .optional(),
    tin_volume_m3: z.number().finite().nonnegative().nullable().optional(),
    footprint_area_m2: z.number().finite().nonnegative().nullable().optional(),
    lifecycle_status: AcopiosLifecycleStatusSchema.optional(),
    metrology_grade: AcopiosMetrologyGradeSchema.optional(),
    reconciliation_status: AcopiosReconciliationStatusSchema.optional(),
    active_volume_source: z.enum(['IN_SITU_OFFLINE', 'CLOUD_REFINED']).optional(),
    offline_in_situ_m3: z.number().finite().nonnegative().nullable().optional(),
    cloud_refined_m3: z.number().finite().nonnegative().nullable().optional(),
    metadata: z.record(z.unknown()).optional(),
});

const HitlDiffItemSchema = z.object({
    field: z.string().trim().min(1).max(120),
    current: z.string().max(1000),
    suggested: z.string().max(1000),
});

const HitlUpdateBodySchema = z.object({
    confirmationKeyword: z.literal('ACTUALIZAR'),
    patch: HitlPatchSchema,
    diffSummary: z.array(HitlDiffItemSchema).max(50).optional(),
});

function isInactiveMembershipStatus(status: unknown): boolean {
    const st = String(status || 'ACTIVE').trim().toUpperCase();
    return st === 'SUSPENDED' || st === 'REVOKED' || st === 'INACTIVE' || st === 'DELETED';
}

interface TenantDocAuthResult {
    authorized: boolean;
    status: number;
    error?: string;
    uid: string;
    emailLower: string;
    isSystemPrivileged: boolean;
}

interface CallerPrivilegeInfo {
    uid: string;
    emailLower: string;
    emailVerifiedOk: boolean;
    tokenRole: string;
    isDevRoot: boolean;
    isSuperAdmin: boolean;
}

function resolveCallerPrivilege(caller: Record<string, any> | undefined): CallerPrivilegeInfo {
    const safeCaller = caller || {};
    const uid = String(safeCaller.uid || '').trim();
    const emailLower = String(safeCaller.email || '').trim().toLowerCase();
    const emailVerifiedOk = safeCaller.email_verified !== false;
    const tokenRole = String(safeCaller.role || '').toUpperCase();

    const isDevRoot =
        safeCaller.isMasterDev === true ||
        tokenRole === 'DEV_ROOT' ||
        uid === 'dev-master-root-uid' ||
        (emailVerifiedOk && emailLower === 'dev@minreport.com');

    const isSuperAdmin =
        !isDevRoot &&
        (safeCaller.admin === true ||
            tokenRole === 'SUPER_ADMIN' ||
            uid === 'super-admin-uid' ||
            (emailVerifiedOk &&
                (emailLower === env.SUPER_ADMIN_EMAIL.toLowerCase() ||
                    emailLower === 'admin@minreport.com')));

    return {
        uid,
        emailLower,
        emailVerifiedOk,
        tokenRole,
        isDevRoot,
        isSuperAdmin,
    };
}

async function authorizeStockpileTenantMutation(
    req: AuthRequest,
    docTenantId: string
): Promise<TenantDocAuthResult> {
    const caller = req.user || {};
    const { uid, emailLower, tokenRole, isDevRoot, isSuperAdmin } = resolveCallerPrivilege(caller);

    if (!uid) {
        return {
            authorized: false,
            status: 401,
            error: 'No autorizado: token de sesion ausente.',
            uid: '',
            emailLower: '',
            isSystemPrivileged: false,
        };
    }

    if (!docTenantId || !TENANT_ID_REGEX.test(docTenantId)) {
        return {
            authorized: false,
            status: 403,
            error: 'TENANT_ACCESS_DENIED: El acopio no posee un tenantId valido.',
            uid,
            emailLower,
            isSystemPrivileged: false,
        };
    }

    let profileData: Record<string, any> | null = null;
    try {
        const userSnap = await db.collection('users').doc(uid).get();
        if (userSnap.exists) {
            profileData = userSnap.data() || null;
        }
    } catch {
        profileData = null;
    }

    const serverUserRole = String(profileData?.role || '').toUpperCase();

    const userAccountDisabled =
        String(profileData?.status || '').toUpperCase() === 'SUSPENDED' ||
        String(profileData?.status || '').toUpperCase() === 'REVOKED';

    const isTestPilot =
        !isDevRoot &&
        !isSuperAdmin &&
        !userAccountDisabled &&
        (tokenRole === 'TEST_PILOT' || serverUserRole === 'TEST_PILOT');

    if (isTestPilot) {
        const candidateExpiry = caller.pilotExpiresAt ?? profileData?.pilotExpiresAt;
        let isExpiredPilot = evaluatePilotExpiration(candidateExpiry);
        if (!isExpiredPilot) {
            const pilotsSnap = await db
                .collection('test_pilots')
                .where('userId', '==', uid)
                .get()
                .catch(() => null);
            if (pilotsSnap && !pilotsSnap.empty) {
                const docs = pilotsSnap.docs.map((d) => d.data() || {});
                const activeDocs = docs.filter((p) => String(p.status || '').toUpperCase() === 'ACTIVE');
                if (activeDocs.length > 0 && activeDocs.every((p) => evaluatePilotExpiration(p.expiresAt))) {
                    isExpiredPilot = true;
                }
            }
        }
        if (isExpiredPilot) {
            return {
                authorized: false,
                status: 403,
                error: 'Cuenta 3o TEST-PILOT expirada.',
                uid,
                emailLower,
                isSystemPrivileged: false,
            };
        }
    }

    const isSystemPrivileged = isDevRoot || isSuperAdmin || isTestPilot;
    if (isSystemPrivileged) {
        return {
            authorized: true,
            status: 200,
            uid,
            emailLower,
            isSystemPrivileged: true,
        };
    }

    if (userAccountDisabled || docTenantId === 'dev-master-sandbox') {
        return {
            authorized: false,
            status: 403,
            error: 'TENANT_ACCESS_DENIED',
            uid,
            emailLower,
            isSystemPrivileged: false,
        };
    }

    const headerAccountId = String(
        req.headers['x-active-account-id'] || req.headers['x-tenant-id'] || ''
    ).trim();
    if (headerAccountId && headerAccountId !== docTenantId) {
        return {
            authorized: false,
            status: 403,
            error: 'TENANT_ACCESS_DENIED: Conflicto con cabecera de cuenta activa.',
            uid,
            emailLower,
            isSystemPrivileged: false,
        };
    }

    const accSnap = await db.collection('accounts').doc(docTenantId).get();
    if (!accSnap.exists) {
        return {
            authorized: false,
            status: 403,
            error: 'TENANT_ACCESS_DENIED',
            uid,
            emailLower,
            isSystemPrivileged: false,
        };
    }

    const accountData = accSnap.data() || {};
    const accountStatus = String(accountData.status || 'ACTIVE').toUpperCase();
    if (
        accountStatus === 'PENDING_APPROVAL' ||
        accountStatus === 'REJECTED' ||
        accountStatus === 'SUSPENDED'
    ) {
        return {
            authorized: false,
            status: 403,
            error: `CUENTA_${accountStatus}: La cuenta organizacional no esta habilitada.`,
            uid,
            emailLower,
            isSystemPrivileged: false,
        };
    }

    const isOwner = String(accountData.ownerId || '') === uid;
    const hasProfileMembership =
        Array.isArray(profileData?.memberships) &&
        profileData!.memberships.some(
            (m: any) => m?.accountId === docTenantId && !isInactiveMembershipStatus(m?.status)
        );

    let hasMemberDoc = false;
    if (!isOwner && !hasProfileMembership) {
        const memberSnap = await db
            .collection('accounts')
            .doc(docTenantId)
            .collection('members')
            .doc(uid)
            .get()
            .catch(() => null);
        if (memberSnap?.exists) {
            const mData = memberSnap.data() || {};
            hasMemberDoc = !isInactiveMembershipStatus(mData.status);
        }
    }

    if (!isOwner && !hasProfileMembership && !hasMemberDoc) {
        return {
            authorized: false,
            status: 403,
            error: 'TENANT_ACCESS_DENIED',
            uid,
            emailLower,
            isSystemPrivileged: false,
        };
    }

    return {
        authorized: true,
        status: 200,
        uid,
        emailLower,
        isSystemPrivileged: false,
    };
}

/**
 * POST /api/geolapp/stockpiles/:id/hitl-update
 * Mutación oficial HITL con confirmación obligatoria "ACTUALIZAR", validación Zod,
 * aislamiento multi-tenant estricto y registro inmutable en AuditLedger.
 */
router.post(
    '/stockpiles/:id/hitl-update',
    requireAuth,
    mutationRateLimiter,
    async (req: AuthRequest, res: Response) => {
        try {
            const stockpileId = String(req.params.id || '').trim();
            if (!stockpileId || !STOCKPILE_ID_REGEX.test(stockpileId)) {
                return res.status(400).json({ error: 'Identificador de acopio invalido.' });
            }

            const parsedBody = HitlUpdateBodySchema.safeParse(req.body);
            if (!parsedBody.success) {
                return res.status(400).json({
                    error: 'Payload HITL invalido: requiere confirmationKeyword="ACTUALIZAR" y patch valido.',
                    details: parsedBody.error.flatten(),
                });
            }

            const sanitizedPatch: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(parsedBody.data.patch)) {
                if (value !== undefined) {
                    sanitizedPatch[key] = value;
                }
            }

            if (Object.keys(sanitizedPatch).length === 0) {
                return res.status(400).json({
                    error: 'El bloque patch debe incluir al menos un campo tecnico valido.',
                });
            }

            const docRef = db.collection('stockpiles').doc(stockpileId);
            const docSnap = await docRef.get();
            if (!docSnap.exists) {
                return res.status(404).json({ error: 'Acopio no encontrado.' });
            }

            const existingData = docSnap.data() || {};
            const docTenantId = String(existingData.tenantId || existingData.accountId || '').trim();
            const authz = await authorizeStockpileTenantMutation(req, docTenantId);

            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            const effectiveCopperDomain = String(
                sanitizedPatch.copper_domain ?? existingData.copper_domain ?? ''
            ).toUpperCase();
            const effectiveMoisture =
                typeof sanitizedPatch.moisture_pct === 'number'
                    ? sanitizedPatch.moisture_pct
                    : typeof existingData.moisture_pct === 'number'
                      ? existingData.moisture_pct
                      : null;
            const effectiveTml =
                typeof sanitizedPatch.tml_pct === 'number'
                    ? sanitizedPatch.tml_pct
                    : typeof existingData.tml_pct === 'number'
                      ? existingData.tml_pct
                      : null;

            const isClosingCycle = sanitizedPatch.status === 'CLOSED';
            const isReopeningCycle =
                existingData.status === 'CLOSED' && sanitizedPatch.status === 'ACTIVE';

            if (isClosingCycle) {
                if (sanitizedPatch.closure_origin !== 'MOBILE_FIELD') {
                    return res.status(403).json({
                        error: 'MOBILE_FIELD_ONLY_CLOSURE: El cierre de acopio solo puede ejecutarse en terreno desde la aplicación móvil MINREPORT.',
                    });
                }
                const effectiveReason = String(
                    sanitizedPatch.closure_reason || existingData.closure_reason || ''
                ).toUpperCase();
                if (effectiveReason === 'SHIPPED') {
                    const effectiveTransport = String(
                        sanitizedPatch.dispatch_transport ?? existingData.dispatch_transport ?? ''
                    ).trim();
                    const effectiveDestination = String(
                        sanitizedPatch.dispatch_destination ?? existingData.dispatch_destination ?? ''
                    ).trim();
                    const rawDispatchTs =
                        sanitizedPatch.dispatch_timestamp ?? existingData.dispatch_timestamp;
                    const effectiveDispatchTs =
                        typeof rawDispatchTs === 'number' &&
                        Number.isFinite(rawDispatchTs) &&
                        rawDispatchTs > 0
                            ? rawDispatchTs
                            : null;
                    if (effectiveTransport.length < 2) {
                        return res.status(400).json({
                            error: 'DISPATCH_TRANSPORT_REQUIRED: Debe indicar el transporte para cerrar por despacho.',
                        });
                    }
                    if (effectiveDestination.length < 2) {
                        return res.status(400).json({
                            error: 'DISPATCH_DESTINATION_REQUIRED: Debe indicar el destino para cerrar por despacho.',
                        });
                    }
                    if (!effectiveDispatchTs) {
                        return res.status(400).json({
                            error: 'DISPATCH_TIMESTAMP_REQUIRED: Debe indicar fecha y hora válidas de despacho.',
                        });
                    }
                }
                if (effectiveReason === 'FIELD_REMOVED') {
                    const effectiveCause = String(sanitizedPatch.closure_cause ?? '').trim();
                    if (effectiveCause.length < 3) {
                        return res.status(400).json({
                            error: 'CLOSURE_CAUSE_REQUIRED: Debe indicar la causa de eliminación en terreno (mínimo 3 caracteres).',
                        });
                    }
                }
            }

            if (isReopeningCycle && sanitizedPatch.closure_origin !== 'MOBILE_FIELD') {
                return res.status(403).json({
                    error: 'MOBILE_FIELD_ONLY_REOPEN: La reapertura del ciclo solo puede ejecutarse desde la aplicación móvil MINREPORT.',
                });
            }

            if (
                sanitizedPatch.status === 'CLOSED' &&
                sanitizedPatch.closure_reason === 'SHIPPED' &&
                effectiveCopperDomain === 'CONCENTRADO_CU' &&
                effectiveMoisture !== null &&
                effectiveTml !== null &&
                effectiveMoisture >= effectiveTml
            ) {
                return res.status(422).json({
                    error: 'IMSBC_TML_BLOCK: Humedad >= TML impide cerrar por embarque concentrado de cobre.',
                });
            }

            const now = Date.now();
            const updatePayload: Record<string, unknown> = {
                ...sanitizedPatch,
                ...(isReopeningCycle
                    ? {
                          closure_cause: null,
                          closure_origin: null,
                          dispatch_reference: null,
                          dispatch_transport: null,
                          dispatch_destination: null,
                          dispatch_timestamp: null,
                          shipped_weight_t: null,
                      }
                    : {}),
                updatedAt: now,
                lastHitlUpdatedBy: authz.uid,
                lastHitlUpdatedAt: now,
            };

            await docRef.set(updatePayload, { merge: true });

            const updatedAsset = {
                ...existingData,
                ...updatePayload,
                id: stockpileId,
                tenantId: docTenantId,
                accountId: docTenantId,
            };

            const auditAction =
                existingData.status !== 'CLOSED' && sanitizedPatch.status === 'CLOSED'
                    ? 'STOCKPILE_CYCLE_CLOSED'
                    : existingData.status === 'CLOSED' && sanitizedPatch.status === 'ACTIVE'
                      ? 'STOCKPILE_CYCLE_REOPENED'
                      : 'GEOLAPP_HITL_UPDATE';

            await AuditLedger.record({
                tenantId: docTenantId,
                actorUid: authz.uid,
                actorEmail: authz.emailLower || authz.uid,
                action: auditAction,
                module: 'stockpile',
                targetEntity: stockpileId,
                details: {
                    hitlConfirmed: true,
                    confirmationKeyword: parsedBody.data.confirmationKeyword,
                    patchedFields: Object.keys(sanitizedPatch),
                    diffSummary: parsedBody.data.diffSummary || [],
                    ...(sanitizedPatch.closure_reason
                        ? { closureReason: sanitizedPatch.closure_reason }
                        : {}),
                    ...(sanitizedPatch.closure_cause
                        ? { closureCause: sanitizedPatch.closure_cause }
                        : {}),
                    ...(sanitizedPatch.closure_origin
                        ? { closureOrigin: sanitizedPatch.closure_origin }
                        : {}),
                    ...(sanitizedPatch.dispatch_reference
                        ? { dispatchReference: sanitizedPatch.dispatch_reference }
                        : {}),
                    ...(sanitizedPatch.dispatch_transport
                        ? { dispatchTransport: sanitizedPatch.dispatch_transport }
                        : {}),
                    ...(sanitizedPatch.dispatch_destination
                        ? { dispatchDestination: sanitizedPatch.dispatch_destination }
                        : {}),
                    ...(typeof sanitizedPatch.dispatch_timestamp === 'number'
                        ? { dispatchTimestamp: sanitizedPatch.dispatch_timestamp }
                        : {}),
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                asset: updatedAsset,
            });
        } catch (error) {
            console.error('[GEOLAPP-CONTROLLER] Error en hitl-update:', error);
            return res.status(500).json({ error: 'Error interno procesando actualizacion HITL.' });
        }
    }
);

export function validateSovereignMast3rGpuUrl(rawUrl: string): URL {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();

    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw new Error('GEOLAPP_MAST3R_GPU_URL debe usar HTTPS sin credenciales.');
    }
    if (/(drive|colab|notebooklm|ngrok|localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?|metadata\.google)/i.test(host)) {
        throw new Error('GEOLAPP_MAST3R_GPU_URL bloqueada: servicio externo no soberano.');
    }

    const isSovereignCloudRunSantiago =
        host.endsWith('.run.app') &&
        (host.includes('southamerica-west1') || host.endsWith('-tl.a.run.app'));

    const isSovereignComputeOrVpcSantiago =
        host.includes('southamerica-west1') &&
        (host.endsWith('.internal') ||
            host.endsWith('.googleapis.com') ||
            host.endsWith('.cloudfunctions.net') ||
            host.endsWith('.googleusercontent.com') ||
            host.endsWith('.minreport.com') ||
            host.endsWith('.minreport.cl') ||
            host.endsWith('.minreport.app'));

    if (!isSovereignCloudRunSantiago && !isSovereignComputeOrVpcSantiago) {
        throw new Error(
            'GEOLAPP_MAST3R_GPU_URL debe residir exclusivamente en southamerica-west1 (Cloud Run, Compute Engine o VPC interno).'
        );
    }
    return parsed;
}

const StaticMapRequestBodySchema = z.object({
    latitude: z.number().finite().min(-85).max(85).optional(),
    longitude: z.number().finite().min(-180).max(180).optional(),
    zoom: z.number().int().min(12).max(20).optional(),
});

/**
 * POST /api/geolapp/stockpiles/:id/static-map
 * Descarga server-side una imagen satelital estática (sin interacción cliente) leyendo
 * el secreto en Cloud Secret Manager y la consolida una sola vez en CAS (SHA-256).
 */
router.post(
    '/stockpiles/:id/static-map',
    requireAuth,
    mutationRateLimiter,
    async (req: AuthRequest, res: Response) => {
        try {
            const stockpileId = String(req.params.id || '').trim();
            if (!stockpileId || !STOCKPILE_ID_REGEX.test(stockpileId)) {
                return res.status(400).json({ error: 'Identificador de acopio invalido.' });
            }

            const parsedBody = StaticMapRequestBodySchema.safeParse(req.body || {});
            if (!parsedBody.success) {
                return res.status(400).json({
                    error: 'Parametros geograficos invalidos para mapa satelital estatico.',
                    details: parsedBody.error.flatten(),
                });
            }

            const docRef = db.collection('stockpiles').doc(stockpileId);
            const docSnap = await docRef.get();
            if (!docSnap.exists) {
                return res.status(404).json({ error: 'Acopio no encontrado.' });
            }

            const existingData = (docSnap.data() || {}) as Record<string, any>;
            const docTenantId = String(
                existingData.tenantId || existingData.accountId || ''
            ).trim();
            const authz = await authorizeStockpileTenantMutation(req, docTenantId);
            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            const latitude =
                typeof parsedBody.data.latitude === 'number'
                    ? parsedBody.data.latitude
                    : Number(existingData.geo_point?.latitude ?? existingData.location?.lat);
            const longitude =
                typeof parsedBody.data.longitude === 'number'
                    ? parsedBody.data.longitude
                    : Number(existingData.geo_point?.longitude ?? existingData.location?.lng);

            if (!isValidStaticMapCoordinatePair(latitude, longitude)) {
                return res.status(400).json({
                    error: 'INVALID_COORDINATES: Coordenadas GNSS validas requeridas (distintas de 0,0).',
                });
            }

            if (
                typeof existingData.static_map_url === 'string' &&
                existingData.static_map_url.trim().length > 0 &&
                !existingData.static_map_url.startsWith('data:')
            ) {
                return res.status(200).json({
                    ok: true,
                    available: true,
                    staticMapUrl: existingData.static_map_url,
                    sha256: existingData.static_map_sha256 || undefined,
                    originalBytes: existingData.static_map_original_bytes ?? undefined,
                    optimizedBytes: existingData.static_map_optimized_bytes ?? undefined,
                    savingsPct: existingData.static_map_savings_pct ?? undefined,
                });
            }

            const result = await generateAndStoreStaticSatelliteMap({
                stockpileId,
                tenantId: docTenantId,
                actorUid: authz.uid,
                latitude,
                longitude,
                zoom: parsedBody.data.zoom,
            });

            if (result.available && result.staticMapUrl) {
                await docRef.set(
                    {
                        static_map_url: result.staticMapUrl,
                        ...(result.sha256 ? { static_map_sha256: result.sha256 } : {}),
                        ...(result.originalBytes !== undefined
                            ? { static_map_original_bytes: result.originalBytes }
                            : {}),
                        ...(result.optimizedBytes !== undefined
                            ? { static_map_optimized_bytes: result.optimizedBytes }
                            : {}),
                        ...(result.savingsPct !== undefined
                            ? { static_map_savings_pct: result.savingsPct }
                            : {}),
                        updatedAt: Date.now(),
                    },
                    { merge: true }
                );
            }

            return res.status(200).json(result);
        } catch (error) {
            console.error('[GEOLAPP-CONTROLLER] Error generando static-map:', error);
            return res.status(500).json({ error: 'Error interno generando mapa satelital estatico.' });
        }
    }
);

const STOCKPILE_CLASSIFICATION_QUESTIONS = {
    is_stockpile_scene: {
        type: 'choice' as const,
        instructions: 'Indica si la escena corresponde realmente a un acopio de material granular/mineral/árido o a un objeto ajeno.',
        criteria: {
            ACOPIO_MINERAL_ARIDO: 'Montículo o acopio real de mineral, concentrado, ripio o áridos en cancha o bunker',
            NO_ES_ACOPIO: 'Objeto ajeno, caja, habitación, suelo plano sin pila o equipamiento sin acopio',
        },
    },
    geometry_type: {
        type: 'choice' as const,
        instructions: 'Identifica la forma geométrica dominante del acopio fotografiado o si no corresponde a un acopio minero/árido.',
        criteria: {
            CONO_ELIPTICO: 'Pila cónica con vértice agudo y huella circular o elíptica libre',
            CONO_ELIPTICO_TRUNCADO: 'Pila cónica o botadero con plataforma superior plana horizontal',
            PILA_LONGITUDINAL_WINDROW: 'Cordón o camellón alargado lineal con cabeceras redondeadas',
            ACOPIO_CONTRA_MURO: 'Acopio descargado contra muro de contención o pared trasera/bunker',
            INDETERMINADO: 'Objeto pequeño, caja, equipo, suelo vacío o escena que no corresponde a un acopio minero/árido',
        },
    },
    wall_confinement: {
        type: 'choice' as const,
        instructions: 'Si apoya contra muro, indica si es abierto en los extremos (1 muro) o bunker cerrado (3 muros).',
        criteria: {
            NONE: 'Acopio exento sin muros de contención',
            SINGLE_WALL: 'Apoyado contra 1 muro trasero con extremos laterales libres',
            BUNKER_3_WALLS: 'Confinado lateralmente dentro de bunker/cajón de 3 muros',
        },
    },
    tipo_granulometria: {
        type: 'choice' as const,
        instructions: 'Clasifica la granulometría visual dominante del material.',
        criteria: {
            COLPAS: 'Bloques y fragmentos gruesos predominantes (> 150 mm)',
            GRANSA: 'Material chancado intermedio uniforme',
            MIXTO: 'Mezcla heterogénea de colpas, gransa y finos',
            FINOS: 'Material fino arenoso o concentrado (< 12 mm)',
        },
    },
};

const TENANT_CAS_PHOTO_URL_REGEX =
    /^\/api\/media\/blob\/tenant\/([A-Za-z0-9._-]+)\/([a-f0-9]{64})\.(webp|jpg|jpeg|png)$/i;

export async function collectVisualMediaParts(params: {
    tenantId?: string;
    imageBase64?: string;
    imageMimeType?: string;
    extraImagesBase64?: string[];
    photoUrl?: string;
    maxExtra?: number;
}): Promise<Array<{ mimeType: string; dataBase64: string }>> {
    const mediaParts: Array<{ mimeType: string; dataBase64: string }> = [];

    if (params.imageBase64) {
        mediaParts.push({
            mimeType: params.imageMimeType || 'image/webp',
            dataBase64: params.imageBase64,
        });
    } else if (params.photoUrl) {
        const cleanUrl = params.photoUrl.trim();
        const casMatch = TENANT_CAS_PHOTO_URL_REGEX.exec(cleanUrl);
        if (casMatch) {
            const [, urlTenantId, sha256, ext] = casMatch;
            const requestedTenant = String(params.tenantId || '').trim();
            // Aislamiento multi-tenant estricto: solo leer blobs CAS del propio tenant autorizado
            if (requestedTenant && urlTenantId === requestedTenant) {
                try {
                    const storagePath = CasStorageService.buildStoragePath(
                        'TENANT_PRIVATE',
                        sha256.toLowerCase(),
                        ext.toLowerCase(),
                        requestedTenant
                    );
                    const blob = await CasStorageService.readCasBlob(storagePath, {
                        scope: 'TENANT_PRIVATE',
                        tenantId: requestedTenant,
                    });
                    if (blob && blob.buffer.length > 0 && blob.buffer.length <= 4 * 1024 * 1024) {
                        mediaParts.push({
                            mimeType:
                                blob.contentType && blob.contentType.startsWith('image/')
                                    ? blob.contentType
                                    : ext.toLowerCase() === 'png'
                                      ? 'image/png'
                                      : ext.toLowerCase() === 'webp'
                                        ? 'image/webp'
                                        : 'image/jpeg',
                            dataBase64: blob.buffer.toString('base64'),
                        });
                    }
                } catch {
                    // Continuar con manejo controlado si el blob CAS no está accesible
                }
            }
        } else if (
            /^https:\/\/(storage\.googleapis\.com|firebasestorage\.googleapis\.com)\//i.test(cleanUrl)
        ) {
            try {
                const imgRes = await safeFetchExternal(cleanUrl, {
                    method: 'GET',
                    maxBytes: 4 * 1024 * 1024,
                });
                if (imgRes.ok) {
                    const arr = Buffer.from(await imgRes.arrayBuffer());
                    mediaParts.push({
                        mimeType: imgRes.headers.get('content-type') || 'image/webp',
                        dataBase64: arr.toString('base64'),
                    });
                }
            } catch {
                // Continuar con manejo controlado si no fue descargable
            }
        }
    }

    if (Array.isArray(params.extraImagesBase64)) {
        for (const extra of params.extraImagesBase64.slice(0, params.maxExtra ?? 3)) {
            mediaParts.push({ mimeType: 'image/webp', dataBase64: extra });
        }
    }

    return mediaParts;
}

function estimateReferenceDensityByGranulometry(
    granulometry: 'COLPAS' | 'GRANSA' | 'MIXTO' | 'FINOS' | null | undefined,
    isNonStockpile?: boolean
): number | null {
    if (isNonStockpile || !granulometry) return null;
    switch (granulometry) {
        case 'COLPAS':
            return 1.55;
        case 'GRANSA':
            return 1.65;
        case 'MIXTO':
            return 1.75;
        case 'FINOS':
            return 1.9;
        default:
            return null;
    }
}

function parseStockpileDecisionChoices(decisionRes: any) {
    const rawGeomChoice =
        decisionRes?.answers?.geometry_type?.type === 'choice'
            ? decisionRes.answers.geometry_type.choice
            : 'CONO_ELIPTICO';
    const rawSceneChoice =
        decisionRes?.answers?.is_stockpile_scene?.type === 'choice'
            ? decisionRes.answers.is_stockpile_scene.choice
            : null;
    const legacyNoAcopioChoice =
        decisionRes?.answers?.copper_domain?.type === 'choice' &&
        decisionRes.answers.copper_domain.choice === 'NO_ES_ACOPIO' &&
        decisionRes.answers.copper_domain.confidence >= 0.45;

    const isNonStockpile =
        rawGeomChoice === 'INDETERMINADO' ||
        rawSceneChoice === 'NO_ES_ACOPIO' ||
        legacyNoAcopioChoice;

    const geometryType = (
        isNonStockpile
            ? 'INDETERMINADO'
            : [
                    'CONO_ELIPTICO',
                    'CONO_ELIPTICO_TRUNCADO',
                    'PILA_LONGITUDINAL_WINDROW',
                    'ACOPIO_CONTRA_MURO',
                ].includes(rawGeomChoice)
              ? rawGeomChoice
              : 'CONO_ELIPTICO'
    ) as
        | 'CONO_ELIPTICO'
        | 'CONO_ELIPTICO_TRUNCADO'
        | 'PILA_LONGITUDINAL_WINDROW'
        | 'ACOPIO_CONTRA_MURO'
        | 'INDETERMINADO';

    const rawWallChoice =
        decisionRes?.answers?.wall_confinement?.type === 'choice'
            ? decisionRes.answers.wall_confinement.choice
            : 'NONE';
    const wallConfinement = (
        isNonStockpile
            ? 'NONE'
            : ['NONE', 'SINGLE_WALL', 'BUNKER_3_WALLS'].includes(rawWallChoice)
              ? rawWallChoice
              : geometryType === 'ACOPIO_CONTRA_MURO'
                ? 'SINGLE_WALL'
                : 'NONE'
    ) as 'NONE' | 'SINGLE_WALL' | 'BUNKER_3_WALLS';

    const aiSuggestedGranulometry = isNonStockpile
        ? null
        : decisionRes?.answers?.tipo_granulometria?.type === 'choice' &&
            decisionRes.answers.tipo_granulometria.confidence >= 0.55
          ? decisionRes.answers.tipo_granulometria.choice
          : null;

    return {
        geometryType,
        wallConfinement,
        copperDomain: null,
        granulometry: null,
        aiSuggestedGranulometry,
        isNonStockpile,
    };
}

const DeviceCompatibilityCheckBodySchema = z.object({
    query: z.string().trim().min(2).max(120),
    forceRefresh: z.boolean().optional().default(false),
});

/**
 * GET /api/geolapp/device-compatibility
 * Retorna exclusivamente los dispositivos consultados on-demand y persistidos en `device_compatibility_registry`
 * (`southamerica-west1`). Cero listados predefinidos.
 */
async function handleListDeviceCompatibility(_req: AuthRequest, res: Response) {
    try {
        const registry = await listRegisteredDeviceCompatibility();
        return res.status(200).json({
            success: true,
            registry,
            catalog: registry,
        });
    } catch (error) {
        console.error('[MINREPORT-ACOPIOS] Error consultando device-compatibility:', error);
        return res.status(500).json({ error: 'Error consultando registro de compatibilidad.' });
    }
}

router.get('/device-compatibility', requireAuth, handleListDeviceCompatibility);

/**
 * POST /api/geolapp/device-compatibility/check
 * Motor On-Demand de compatibilidad móvil:
 * - Si el modelo ya fue consultado y persistido (`!forceRefresh`), responde en caché sin gastar búsqueda/IA.
 * - Si no existe en BD, evalúa con Gemini Grounded + Zod, calcula veredicto determinísticamente en servidor
 *   y persiste en `device_compatibility_registry` (`southamerica-west1`) + `AuditLedger`.
 */
async function handleCheckDeviceCompatibility(req: AuthRequest, res: Response) {
    try {
        const parsedBody = DeviceCompatibilityCheckBodySchema.safeParse(req.body || {});
        if (!parsedBody.success) {
            return res.status(400).json({
                error: 'Modelo inválido: ingrese entre 2 y 120 caracteres.',
                details: parsedBody.error.flatten(),
            });
        }

        const privilege = resolveCallerPrivilege(req.user);
        if (!privilege.uid) {
            return res.status(401).json({ error: 'No autorizado: sesion requerida.' });
        }

        const result = await checkDeviceCompatibilityOnDemand({
            query: parsedBody.data.query,
            forceRefresh: parsedBody.data.forceRefresh,
            actor: {
                uid: privilege.uid,
                email: privilege.emailLower || privilege.uid,
                tenantId: 'global',
                ipAddress: extractClientIp(req),
            },
        });

        return res.status(200).json({
            success: true,
            device: result.device,
            cached: result.cached,
            registry: result.registry,
        });
    } catch (error: any) {
        if (error instanceof DeviceCompatibilityValidationError) {
            return res.status(error.statusCode).json({
                error: error.message,
                code: error.code,
            });
        }
        if (error instanceof UngroundedEvidenceError) {
            return res.status(422).json({
                error: error.message,
                code: error.code,
            });
        }
        if (error instanceof AISwarmUnavailableError) {
            return res.status(503).json({ error: error.message });
        }
        console.error('[MINREPORT-ACOPIOS] Error verificando compatibilidad de dispositivo:', error);
        return res.status(500).json({ error: 'Error evaluando compatibilidad del dispositivo.' });
    }
}

router.post('/device-compatibility/check', requireAuth, aiRateLimiter, handleCheckDeviceCompatibility);

const SpatialPointTupleSchema = z.tuple([
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
]);

const SpatialAnalyzeBodySchema = z.object({
    measurementId: z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9._-]{1,128}$/)
        .optional(),
    tenantId: z.string().trim().max(128).optional(),
    scanId: z.string().trim().max(128).optional(),
    depthMode: z.enum(['RAW_DEPTH_ONLY', 'AUTOMATIC', 'VIO_POINTCLOUD']),
    coveragePct: z.number().finite().min(0).max(100),
    sectorsCovered: z.number().int().min(0).max(32),
    sectorsTotal: z.number().int().min(1).max(32).optional(),
    roiRadiusM: z.number().finite().positive().max(100).optional(),
    deviceModel: z.string().trim().max(120).optional(),
    scannerEngineVersion: z.string().trim().max(64).optional(),
    calibrationScaleFactor: z.number().finite().min(0.75).max(1.25).optional(),
    calibrationId: z.string().trim().max(128).optional(),
    calibrationPlaneNoiseRmsM: z.number().finite().nonnegative().max(1).optional(),
    deviceCalibratedAt: z.number().finite().nonnegative().optional(),
    keyframeCount: z.number().int().min(1).max(512),
    loopClosed: z.boolean(),
    anchorCenter: z
        .object({
            x: z.number().finite(),
            y: z.number().finite(),
            z: z.number().finite(),
        })
        .nullable()
        .optional(),
    targetAnchor: SpatialTargetAnchorSchema.nullable().optional(),
    pointsM: z.array(SpatialPointTupleSchema).min(20).max(25000),
    groundSamplesM: z.array(SpatialPointTupleSchema).max(8000).optional(),
    walkRingPoses: z
        .array(WalkRingPoseSchema)
        .max(4096)
        .transform((poses) =>
            poses.length > 2048
                ? Array.from({ length: 2048 }, (_, i) =>
                      poses[Math.min(poses.length - 1, Math.round((i * (poses.length - 1)) / 2047))]
                  )
                : poses
        )
        .optional(),
    wallConfinement: WallConfinementModeSchema.optional(),
    loopDriftPct: z.number().finite().min(0).max(100).optional(),
    hasScaleAnchor: z.boolean().optional(),
    crestClippedRatio: z.number().finite().min(0).max(1).optional(),
    imageBase64: z.string().min(8).max(4_000_000).optional(),
    imageMimeType: z.enum(['image/webp', 'image/jpeg', 'image/png']).optional(),
    extraImagesBase64: z.array(z.string().min(8).max(4_000_000)).max(5).optional(),
    photoUrl: z.string().trim().max(2048).optional(),
    locale: z.enum(['es', 'en', 'pt']).optional().default('es'),
});

const DeviceCalibrationBodySchema = z.object({
    scaleFactor: z.number().finite().min(0.85).max(1.15),
    referenceDistanceM: z.number().finite().positive().max(50),
    measuredDistanceM: z.number().finite().positive().max(50),
    planeNoiseRmsM: z.number().finite().nonnegative().max(1),
    imuPitchOffsetDeg: z.number().finite().min(-90).max(90),
    imuRollOffsetDeg: z.number().finite().min(-180).max(180),
    calibratedAt: z.number().finite().nonnegative(),
    tenantId: z.string().trim().max(128).optional(),
    deviceModel: z.string().trim().max(120).optional(),
    platform: z.string().trim().max(32).optional(),
});

function resolveScopedTenantId(req: AuthRequest, bodyTenantId?: string): string {
    const isDevCaller = resolveCallerPrivilege(req.user).isDevRoot;
    return String(
        bodyTenantId ||
            req.headers['x-active-account-id'] ||
            req.headers['x-tenant-id'] ||
            (isDevCaller ? 'dev-master-sandbox' : '')
    ).trim();
}

function clampCalibrationScale(value: number): number {
    if (!Number.isFinite(value)) return 1.0;
    return Math.min(1.25, Math.max(0.75, value));
}

interface ResolvedCalibrationProfile {
    profileId: string | null;
    volumeScaleFactor: number;
    linearScaleFactor: number;
    source: 'LOOCV_PROFILE' | 'DEVICE_CALIBRATION_FALLBACK' | 'NONE';
}

async function resolveApprovedCalibrationProfile(params: {
    tenantId: string;
    deviceModel?: string | null;
    fallbackScaleFactor?: number | null;
    fallbackCalibrationId?: string | null;
}): Promise<ResolvedCalibrationProfile> {
    const { tenantId, deviceModel, fallbackScaleFactor, fallbackCalibrationId } = params;
    if (tenantId) {
        try {
            const baseQuery = db
                .collection('stockpile_calibration_profiles')
                .where('tenantId', '==', tenantId);
            const snap = await (typeof (baseQuery as any).limit === 'function'
                ? baseQuery.limit(100).get()
                : baseQuery.get());

            const reqModel = String(deviceModel || '').trim().toLowerCase();
            const candidates = (snap?.docs || [])
                .map((docSnap: any) => {
                    const d = (typeof docSnap.data === 'function' ? docSnap.data() : {}) || {};
                    const status = String(d.status || '').trim().toUpperCase();
                    const docTenant = String(d.tenantId || d.accountId || '').trim();
                    const modelLower = String(d.deviceModel || '').trim().toLowerCase();
                    const rawScale = Number(d.volumeScaleFactor ?? d.scaleFactor ?? 1);
                    return {
                        profileId: String(d.profileId || docSnap.id || '').trim(),
                        status,
                        docTenant,
                        modelLower,
                        rawScale,
                        sortTs: Number(d.activatedAt ?? d.createdAt ?? 0),
                    };
                })
                .filter(
                    (p: any) =>
                        p.profileId.length > 0 &&
                        p.docTenant === tenantId &&
                        (p.status === 'APPROVED' || p.status === 'ACTIVE') &&
                        Number.isFinite(p.rawScale) &&
                        p.rawScale > 0
                );

            const exactMatches = reqModel
                ? candidates.filter((p: any) => p.modelLower === reqModel)
                : [];
            const allDeviceMatches = candidates.filter(
                (p: any) => p.modelLower === 'all_devices' || p.modelLower === ''
            );
            const pool = exactMatches.length > 0 ? exactMatches : allDeviceMatches;
            if (pool.length > 0) {
                pool.sort((a: any, b: any) => b.sortTs - a.sortTs);
                const best = pool[0];
                const volScale = Number(clampCalibrationScale(best.rawScale).toFixed(4));
                const linearScale = Number(
                    clampCalibrationScale(Math.cbrt(volScale)).toFixed(6)
                );
                return {
                    profileId: best.profileId,
                    volumeScaleFactor: volScale,
                    linearScaleFactor: linearScale,
                    source: 'LOOCV_PROFILE',
                };
            }
        } catch {
            // Continuar con respaldo de calibración de dispositivo si la colección no está disponible
        }
    }

    if (typeof fallbackScaleFactor === 'number' && Number.isFinite(fallbackScaleFactor)) {
        const clamped = Number(clampCalibrationScale(fallbackScaleFactor).toFixed(4));
        return {
            profileId: fallbackCalibrationId || null,
            volumeScaleFactor: clamped,
            linearScaleFactor: clamped,
            source: 'DEVICE_CALIBRATION_FALLBACK',
        };
    }

    return {
        profileId: fallbackCalibrationId || null,
        volumeScaleFactor: 1.0,
        linearScaleFactor: 1.0,
        source: 'NONE',
    };
}

async function loadTenantScopedKeyframeBuffer(
    kf: z.infer<typeof CaptureSessionPackageV2Schema>['keyframes'][number],
    tenantId: string
): Promise<Buffer | null> {
    const sha = String(kf.sha256 || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha)) return null;

    const candidateUrl = String(kf.remoteCasUrl || kf.downloadUrl || '').trim();
    if (candidateUrl) {
        const casMatch = TENANT_CAS_PHOTO_URL_REGEX.exec(candidateUrl);
        if (casMatch) {
            const [, urlTenantId, urlSha, urlExt] = casMatch;
            if (urlTenantId !== tenantId) {
                return null;
            }
            const directPath = CasStorageService.buildStoragePath(
                'TENANT_PRIVATE',
                urlSha.toLowerCase(),
                urlExt.toLowerCase(),
                tenantId
            );
            const directBlob = await CasStorageService.readCasBlob(directPath, {
                scope: 'TENANT_PRIVATE',
                tenantId,
            }).catch(() => null);
            if (
                directBlob &&
                directBlob.buffer.length > 0 &&
                directBlob.buffer.length <= 12 * 1024 * 1024
            ) {
                return directBlob.buffer;
            }
        }
    }

    const byHash = await CasStorageService.readCasBlob(sha, {
        scope: 'TENANT_PRIVATE',
        tenantId,
    }).catch(() => null);
    if (byHash && byHash.buffer.length > 0 && byHash.buffer.length <= 12 * 1024 * 1024) {
        return byHash.buffer;
    }

    const ext =
        kf.mimeType === 'image/png' ? 'png' : kf.mimeType === 'image/jpeg' ? 'jpg' : 'webp';
    const fallbackPath = CasStorageService.buildStoragePath('TENANT_PRIVATE', sha, ext, tenantId);
    const fallbackBlob = await CasStorageService.readCasBlob(fallbackPath, {
        scope: 'TENANT_PRIVATE',
        tenantId,
    }).catch(() => null);
    if (
        fallbackBlob &&
        fallbackBlob.buffer.length > 0 &&
        fallbackBlob.buffer.length <= 12 * 1024 * 1024
    ) {
        return fallbackBlob.buffer;
    }

    return null;
}

async function runSpatialStockpileAnalyze(params: {
    tenantId: string;
    actorUid: string;
    stockpileId?: string;
    body: z.infer<typeof SpatialAnalyzeBodySchema>;
}) {
    const { tenantId, actorUid, stockpileId, body } = params;

    const calProfile = await resolveApprovedCalibrationProfile({
        tenantId,
        deviceModel: body.deviceModel,
        fallbackScaleFactor: body.calibrationScaleFactor,
        fallbackCalibrationId: body.calibrationId,
    });

    const spatial = computeSpatialStockpileVolume({
        pointsM: body.pointsM,
        groundSamplesM: body.groundSamplesM,
        walkRingPoses: body.walkRingPoses,
        wallConfinement: body.wallConfinement,
        anchorCenter: body.anchorCenter,
        targetAnchor: body.targetAnchor ?? body.anchorCenter ?? undefined,
        coveragePct: body.coveragePct,
        sectorsCovered: body.sectorsCovered,
        sectorsTotal: body.sectorsTotal,
        roiRadiusM: body.roiRadiusM,
        calibrationScaleFactor: calProfile.linearScaleFactor,
        calibrationId: calProfile.profileId ?? body.calibrationId,
        calibrationPlaneNoiseRmsM: body.calibrationPlaneNoiseRmsM,
        deviceCalibratedAt: body.deviceCalibratedAt,
        loopClosed: body.loopClosed,
        loopDriftPct: body.loopDriftPct,
        hasScaleAnchor: body.hasScaleAnchor,
        crestClippedRatio: body.crestClippedRatio,
        depthMode: body.depthMode,
    });

    if (!(spatial.volumeM3 > 0)) {
        throw new SpatialVolumeValidationError(
            'El volumen cubicado desde la nube 3D debe ser > 0 m3.',
            'INVALID_POINT_CLOUD'
        );
    }

    const meshResult = buildSpatialPointCloudGlbMesh(spatial.surfaceGrid);
    const meshSource = 'ARCORE_VIO_DEPTH_SOUTH_AMERICA_WEST1' as const;

    const persistMeshPromise = (async () => {
        const digested = await MediaDigestorServer.digestAny(
            meshResult.glbBuffer,
            'model/gltf-binary',
            'MESH_3D_GLB'
        );
        return CasStorageService.persistDigestedBinary(digested, {
            scope: 'TENANT_PRIVATE',
            tenantId,
            actorUid,
            originalFilename: `${stockpileId || body.scanId || 'spatial'}_${body.measurementId || 'latest'}.glb`,
            clientOriginalBytes: meshResult.rawUnindexedBytes,
        });
    })();

    const visualClassifyPromise = (async () => {
        const mediaParts = await collectVisualMediaParts({
            tenantId,
            imageBase64: body.imageBase64,
            imageMimeType: body.imageMimeType,
            extraImagesBase64: body.extraImagesBase64,
            photoUrl: body.photoUrl,
            maxExtra: 5,
        });

        if (mediaParts.length === 0) {
            return {
                geometryType: 'CONO_ELIPTICO' as const,
                wallConfinement: 'NONE' as const,
                copperDomain: null,
                granulometry: null,
                aiSuggestedGranulometry: null,
                isNonStockpile: false,
                suggestedDensityTm3: null,
                reasoning: `Cubicación métrica 3D (${body.depthMode}, cobertura ${body.coveragePct}%, pie ${spatial.toeScore}/100).`,
            };
        }

        const contextLines = [
            `Dimensiones métricas reales de nube 3D: a=${spatial.dimensionsM.a}m, b=${spatial.dimensionsM.b}m, h=${spatial.dimensionsM.h}m`,
            `Volumen 3D ya calculado (NO modificar): ${spatial.volumeM3} m3`,
            `Talud medio medido: ${spatial.slopeAngleAvgDeg ?? 'N/A'}°`,
        ].join('\n');

        const decisionRes = await ResilientAIClient.decide({
            module: 'stockpile',
            tenantId,
            dataClassification: 'TENANT_PRIVATE',
            inputText: contextLines,
            media: mediaParts,
            questions: STOCKPILE_CLASSIFICATION_QUESTIONS,
        }).catch(() => null);

        const choices = parseStockpileDecisionChoices(decisionRes);
        const reasoning = choices.isNonStockpile
            ? 'Escena detectada como no correspondiente a acopio mineral/árido; sin asignación de densidad.'
            : `Cubicación métrica 3D (${body.depthMode}, cobertura ${body.coveragePct}%, pie ${spatial.toeScore}/100).`;

        return {
            geometryType: choices.geometryType,
            wallConfinement: choices.wallConfinement,
            copperDomain: null,
            granulometry: null,
            aiSuggestedGranulometry: choices.aiSuggestedGranulometry,
            isNonStockpile: choices.isNonStockpile,
            suggestedDensityTm3: estimateReferenceDensityByGranulometry(
                choices.aiSuggestedGranulometry,
                choices.isNonStockpile
            ),
            reasoning,
        };
    })();

    const [descriptor, visual] = await Promise.all([persistMeshPromise, visualClassifyPromise]);

    const savingsPct =
        typeof descriptor.savingsPct === 'number'
            ? descriptor.savingsPct
            : Number((descriptor.savingsRatio * 100).toFixed(1));

    const effectiveAnalyzeWall = body.wallConfinement || visual.wallConfinement || 'NONE';
    const analyzeHitlReasons: string[] = [];
    if (
        spatial.metrologyGrade === 'LOW_CONFIDENCE_RECAPTURE' ||
        spatial.metrologyGrade === 'REJECTED'
    ) {
        analyzeHitlReasons.push(
            `Grado metrológico Cloud ${spatial.metrologyGrade} prohíbe conciliación automática.`
        );
    }
    if (
        spatial.slopeAngleAvgDeg !== null &&
        Number.isFinite(spatial.slopeAngleAvgDeg) &&
        spatial.slopeAngleAvgDeg > 46 &&
        effectiveAnalyzeWall === 'NONE'
    ) {
        analyzeHitlReasons.push(
            `Talud Cloud (${spatial.slopeAngleAvgDeg}° > 46° sin muro) prohíbe conciliación automática.`
        );
    }
    const analyzeReconciliationStatus =
        analyzeHitlReasons.length > 0
            ? ('REQUIRES_HITL_REVIEW' as const)
            : ('AUTO_CONCILIATED' as const);

    return {
        result: {
            verified: true,
            scaleVerified: true,
            isNonStockpile: visual.isNonStockpile,
            volumeM3: spatial.volumeM3,
            weightT: 0,
            uncertaintyPct: spatial.uncertaintyPct,
            toeScore: spatial.toeScore,
            coveragePct: body.coveragePct,
            depthMode: body.depthMode,
            groundSlopeDeg: spatial.groundSlopeDeg,
            metrologyGrade: spatial.metrologyGrade,
            metrologyReasons: spatial.metrologyReasons,
            reconciliationStatus: analyzeReconciliationStatus,
            ...(analyzeHitlReasons.length > 0
                ? {
                      hitlGateReasons: analyzeHitlReasons,
                      hitlGateReason: analyzeHitlReasons.join(' '),
                  }
                : {}),
            geometryType: visual.geometryType,
            wallConfinement: visual.wallConfinement,
            copperDomain: null,
            granulometry: null,
            aiSuggestedGranulometry: visual.aiSuggestedGranulometry,
            suggestedDensityTm3: visual.suggestedDensityTm3,
            slopeAngleLeftDeg: spatial.slopeAngleLeftDeg,
            slopeAngleRightDeg: spatial.slopeAngleRightDeg,
            slopeAngleAvgDeg: spatial.slopeAngleAvgDeg,
            slopeWarning: spatial.slopeWarning,
            dimensionsM: spatial.dimensionsM,
            footprintAreaM2: spatial.footprintAreaM2,
            meshUrl: descriptor.downloadUrl,
            meshSha256: descriptor.sha256,
            meshSource,
            tinVolumeM3: meshResult.tinVolumeM3,
            calibrationProfileId: calProfile.profileId,
            calibrationFactorApplied: calProfile.volumeScaleFactor,
            reasoning: visual.reasoning,
        },
        persistence: {
            descriptor,
            meshResult,
            savingsPct,
            spatial,
            calProfile,
        },
    };
}

/**
 * GET /api/geolapp/device-calibrations
 * Lista el historial auditable append-only de calibraciones por tenant (`southamerica-west1`, sin PII).
 */
router.get(
    '/device-calibrations',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
        try {
            const queryTenant =
                typeof req.query?.tenantId === 'string' ? req.query.tenantId : undefined;
            const headerTenant = resolveScopedTenantId(req, queryTenant);
            const authz = await authorizeStockpileTenantMutation(req, headerTenant);
            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            const snap = await db
                .collection('device_calibrations')
                .where('tenantId', '==', headerTenant)
                .limit(100)
                .get();

            const calibrations = (snap?.docs || [])
                .map((docSnap) => {
                    const d = (typeof docSnap.data === 'function' ? docSnap.data() : {}) || {};
                    return {
                        calibrationId: String(d.calibrationId || docSnap.id || ''),
                        tenantId: String(d.tenantId || headerTenant),
                        actorUid: String(d.actorUid || ''),
                        scaleFactor: Number(d.scaleFactor ?? 1),
                        referenceDistanceM: Number(d.referenceDistanceM ?? 2),
                        measuredDistanceM: Number(d.measuredDistanceM ?? 2),
                        planeNoiseRmsM: Number(d.planeNoiseRmsM ?? 0),
                        imuPitchOffsetDeg: Number(d.imuPitchOffsetDeg ?? 0),
                        imuRollOffsetDeg: Number(d.imuRollOffsetDeg ?? 0),
                        calibratedAt: Number(d.calibratedAt || d.createdAt || 0),
                        ...(typeof d.deviceModel === 'string' && d.deviceModel
                            ? { deviceModel: d.deviceModel }
                            : {}),
                        ...(typeof d.platform === 'string' && d.platform
                            ? { platform: d.platform }
                            : {}),
                        region: String(d.region || 'southamerica-west1'),
                        createdAt: Number(d.createdAt || d.calibratedAt || 0),
                    };
                })
                .filter((item) => item.calibrationId.length > 0 && item.calibratedAt > 0)
                .sort((a, b) => b.calibratedAt - a.calibratedAt)
                .slice(0, 50);

            return res.status(200).json({
                success: true,
                calibrations,
            });
        } catch (error) {
            console.error('[MINREPORT-ACOPIOS] Error consultando device-calibrations:', error);
            return res.status(500).json({ error: 'Error consultando historial de calibraciones.' });
        }
    }
);

/**
 * POST /api/geolapp/device-calibration
 * Registra y audita la calibración métrica en terreno (`southamerica-west1`, sin PII).
 */
router.post(
    '/device-calibration',
    requireAuth,
    mutationRateLimiter,
    async (req: AuthRequest, res: Response) => {
        try {
            const parsedBody = DeviceCalibrationBodySchema.safeParse(req.body || {});
            if (!parsedBody.success) {
                return res.status(400).json({
                    error: 'Payload de calibracion de dispositivo invalido.',
                    details: parsedBody.error.flatten(),
                });
            }

            const headerTenant = resolveScopedTenantId(req, parsedBody.data.tenantId);
            const authz = await authorizeStockpileTenantMutation(req, headerTenant);
            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            const d = parsedBody.data;
            const docRef = db.collection('device_calibrations').doc();
            const calibrationId = docRef.id;
            const calibrationDoc = {
                calibrationId,
                tenantId: headerTenant,
                actorUid: authz.uid,
                scaleFactor: Number(d.scaleFactor.toFixed(4)),
                referenceDistanceM: Number(d.referenceDistanceM.toFixed(4)),
                measuredDistanceM: Number(d.measuredDistanceM.toFixed(4)),
                planeNoiseRmsM: Number(d.planeNoiseRmsM.toFixed(5)),
                imuPitchOffsetDeg: Number(d.imuPitchOffsetDeg.toFixed(2)),
                imuRollOffsetDeg: Number(d.imuRollOffsetDeg.toFixed(2)),
                calibratedAt: d.calibratedAt,
                ...(d.deviceModel ? { deviceModel: d.deviceModel } : {}),
                ...(d.platform ? { platform: d.platform } : {}),
                region: 'southamerica-west1',
                createdAt: Date.now(),
            };

            await docRef.set(calibrationDoc);

            await AuditLedger.record({
                tenantId: headerTenant,
                actorUid: authz.uid,
                actorEmail: authz.emailLower || authz.uid,
                action: 'DEVICE_SPATIAL_CALIBRATION_RECORDED',
                module: 'stockpile',
                targetEntity: calibrationId,
                details: {
                    scaleFactor: calibrationDoc.scaleFactor,
                    referenceDistanceM: calibrationDoc.referenceDistanceM,
                    measuredDistanceM: calibrationDoc.measuredDistanceM,
                    planeNoiseRmsM: calibrationDoc.planeNoiseRmsM,
                    ...(calibrationDoc.deviceModel ? { deviceModel: calibrationDoc.deviceModel } : {}),
                    calibratedAt: calibrationDoc.calibratedAt,
                },
                ipAddress: extractClientIp(req),
            }).catch(() => {});

            return res.status(200).json({
                calibrationId,
                calibrated: true,
                scaleFactor: calibrationDoc.scaleFactor,
                referenceDistanceM: calibrationDoc.referenceDistanceM,
                measuredDistanceM: calibrationDoc.measuredDistanceM,
                planeNoiseRmsM: calibrationDoc.planeNoiseRmsM,
                imuPitchOffsetDeg: calibrationDoc.imuPitchOffsetDeg,
                imuRollOffsetDeg: calibrationDoc.imuRollOffsetDeg,
                calibratedAt: calibrationDoc.calibratedAt,
                ...(calibrationDoc.deviceModel ? { deviceModel: calibrationDoc.deviceModel } : {}),
                ...(calibrationDoc.platform ? { platform: calibrationDoc.platform } : {}),
            });
        } catch (error) {
            console.error('[MINREPORT-ACOPIOS] Error en device-calibration:', error);
            return res.status(500).json({ error: 'Error registrando calibracion de dispositivo.' });
        }
    }
);

/**
 * POST /api/geolapp/spatial-analyze
 * Cubicación espacial métrica real desde ARCore VIO/Depth (preview o captura nueva).
 */
router.post(
    '/spatial-analyze',
    requireAuth,
    aiRateLimiter,
    async (req: AuthRequest, res: Response) => {
        try {
            const parsedBody = SpatialAnalyzeBodySchema.safeParse(req.body || {});
            if (!parsedBody.success) {
                return res.status(400).json({
                    error: 'Payload de análisis espacial 3D inválido.',
                    details: parsedBody.error.flatten(),
                });
            }

            const headerTenant = resolveScopedTenantId(req, parsedBody.data.tenantId);
            const authz = await authorizeStockpileTenantMutation(req, headerTenant);
            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            const { result } = await runSpatialStockpileAnalyze({
                tenantId: headerTenant,
                actorUid: authz.uid,
                body: parsedBody.data,
            });

            await AuditLedger.record({
                tenantId: headerTenant,
                actorUid: authz.uid,
                actorEmail: authz.emailLower || authz.uid,
                action: 'SPATIAL_STOCKPILE_3D_ANALYZE',
                module: 'stockpile',
                targetEntity: parsedBody.data.scanId || parsedBody.data.depthMode,
                details: {
                    volumeM3: result.volumeM3,
                    uncertaintyPct: result.uncertaintyPct,
                    toeScore: result.toeScore,
                    coveragePct: result.coveragePct,
                    depthMode: result.depthMode,
                    groundSlopeDeg: result.groundSlopeDeg,
                    meshSha256: result.meshSha256,
                    meshSource: result.meshSource,
                    calibrationProfileId: result.calibrationProfileId,
                    calibrationFactorApplied: result.calibrationFactorApplied,
                    isNonStockpile: result.isNonStockpile,
                    metrologyGrade: result.metrologyGrade,
                    reconciliationStatus: result.reconciliationStatus,
                    ...(result.hitlGateReasons ? { hitlGateReasons: result.hitlGateReasons } : {}),
                },
                ipAddress: extractClientIp(req),
            }).catch(() => {});

            return res.status(200).json(result);
        } catch (error: any) {
            if (error instanceof SpatialVolumeValidationError) {
                const rejectionCode = error.code || 'INVALID_POINT_CLOUD';
                return res.status(422).json({
                    error: rejectionCode,
                    rejectionCode,
                    message: error.message,
                });
            }
            console.error('[MINREPORT-ACOPIOS] Error en spatial-analyze:', error);
            return res.status(500).json({ error: 'Error ejecutando análisis espacial 3D.' });
        }
    }
);

/**
 * POST /api/geolapp/stockpiles/:id/spatial-analyze
 * Procesa nube métrica 3D ARCore VIO/Depth para un acopio existente y consolida `.glb` + métricas en Firestore.
 */
router.post(
    '/stockpiles/:id/spatial-analyze',
    requireAuth,
    aiRateLimiter,
    async (req: AuthRequest, res: Response) => {
        try {
            const stockpileId = String(req.params.id || '').trim();
            if (!stockpileId || !STOCKPILE_ID_REGEX.test(stockpileId)) {
                return res.status(400).json({ error: 'Identificador de acopio inválido.' });
            }

            const parsedBody = SpatialAnalyzeBodySchema.safeParse(req.body || {});
            if (!parsedBody.success) {
                return res.status(400).json({
                    error: 'Payload de análisis espacial 3D inválido.',
                    details: parsedBody.error.flatten(),
                });
            }

            const docRef = db.collection('stockpiles').doc(stockpileId);
            const docSnap = await docRef.get();
            if (!docSnap.exists) {
                return res.status(404).json({ error: 'Acopio no encontrado.' });
            }

            const existingData = (docSnap.data() || {}) as Record<string, any>;
            const docTenantId = String(
                existingData.tenantId || existingData.accountId || ''
            ).trim();
            const authz = await authorizeStockpileTenantMutation(req, docTenantId);
            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            const effectiveBody = {
                ...parsedBody.data,
                photoUrl:
                    parsedBody.data.photoUrl ||
                    (typeof existingData.last_photo_url === 'string'
                        ? existingData.last_photo_url
                        : existingData.initial_photo_url),
            };

            const { result, persistence } = await runSpatialStockpileAnalyze({
                tenantId: docTenantId,
                actorUid: authz.uid,
                stockpileId,
                body: effectiveBody,
            });

            const now = Date.now();
            const resolvedWeightT = result.isNonStockpile
                ? 0
                : result.weightT > 0
                  ? result.weightT
                  : typeof existingData.density_factor === 'number' && existingData.density_factor > 0
                    ? Math.round(result.volumeM3 * existingData.density_factor * 100) / 100
                    : 0;

            const symmetricMeshMetrics: Record<string, unknown> = {
                mesh_url: result.meshUrl,
                mesh_sha256: result.meshSha256,
                mesh_source: result.meshSource,
                tin_volume_m3: persistence.meshResult.tinVolumeM3,
                mesh_original_bytes: persistence.descriptor.originalBytes,
                mesh_optimized_bytes: persistence.descriptor.optimizedBytes,
                mesh_savings_pct: persistence.savingsPct,
                mesh_vertex_count: persistence.meshResult.vertexCount,
                mesh_triangle_count: persistence.meshResult.triangleCount,
                mesh_surface_area_m2: persistence.meshResult.surfaceAreaM2,
                footprint_area_m2: persistence.spatial.footprintAreaM2,
                mesh_bounding_box_m: persistence.meshResult.boundingBoxM,
                mesh_reconstructed_at: now,
            };

            const hardwareTelemetryPatch: Record<string, unknown> = {
                ...(effectiveBody.deviceModel ? { device_model: effectiveBody.deviceModel } : {}),
                ...(effectiveBody.calibrationId ? { calibration_id: effectiveBody.calibrationId } : {}),
                ...(typeof effectiveBody.calibrationScaleFactor === 'number'
                    ? { calibration_scale_factor: effectiveBody.calibrationScaleFactor }
                    : {}),
                ...(persistence.calProfile.profileId
                    ? { calibration_profile_id: persistence.calProfile.profileId }
                    : {}),
                calibration_factor_applied: persistence.calProfile.volumeScaleFactor,
                ...(effectiveBody.scannerEngineVersion
                    ? { scanner_engine_version: effectiveBody.scannerEngineVersion }
                    : {}),
                ...(effectiveBody.targetAnchor ? { target_anchor: effectiveBody.targetAnchor } : {}),
            };

            const analyzeStatus =
                result.reconciliationStatus === 'REQUIRES_HITL_REVIEW'
                    ? 'REQUIRES_HITL_REVIEW'
                    : 'AI_VERIFIED';

            const assetPatch: Record<string, unknown> = {
                analysis_status: analyzeStatus,
                reconciliation_status: result.reconciliationStatus,
                ...(result.hitlGateReason ? { reconciliation_hitl_reason: result.hitlGateReason } : {}),
                scale_anchor_type: 'ARCORE_VIO_DEPTH',
                volumen_m3: result.volumeM3,
                last_volume_m3: result.volumeM3,
                volumen: result.volumeM3,
                volume_m3: result.volumeM3,
                peso_t: resolvedWeightT,
                ...(resolvedWeightT > 0
                    ? {
                          last_weight_t: resolvedWeightT,
                          weight_t: resolvedWeightT,
                          peso_final_toneladas: resolvedWeightT,
                      }
                    : {}),
                ...symmetricMeshMetrics,
                ...hardwareTelemetryPatch,
                uncertainty_pct: result.uncertaintyPct,
                toe_score: result.toeScore,
                coverage_pct: result.coveragePct,
                depth_mode: result.depthMode,
                ground_slope_deg: result.groundSlopeDeg,
                detected_slope_angle_deg: result.slopeAngleAvgDeg,
                slope_warning: result.slopeWarning,
                last_geometry_type: result.geometryType,
                geometria: result.geometryType,
                wall_confinement: result.wallConfinement,
                metrology_grade: persistence.spatial.metrologyGrade,
                occluded_volume_pct: persistence.spatial.occludedVolumePct,
                zero_cells_inside: persistence.spatial.zeroCellsInside,
                updatedAt: now,
            };

            await docRef.set(assetPatch, { merge: true });

            if (effectiveBody.measurementId) {
                const measRef = docRef.collection('measurements').doc(effectiveBody.measurementId);
                await measRef.set(
                    {
                        analysis_status: analyzeStatus,
                        reconciliation_status: result.reconciliationStatus,
                        ...(result.hitlGateReason
                            ? { reconciliation_hitl_reason: result.hitlGateReason }
                            : {}),
                        scale_anchor_type: 'ARCORE_VIO_DEPTH',
                        volumen_m3: result.volumeM3,
                        peso_t: resolvedWeightT,
                        ...symmetricMeshMetrics,
                        ...hardwareTelemetryPatch,
                        uncertainty_pct: result.uncertaintyPct,
                        toe_score: result.toeScore,
                        coverage_pct: result.coveragePct,
                        depth_mode: result.depthMode,
                        ground_slope_deg: result.groundSlopeDeg,
                        detected_slope_angle_deg: result.slopeAngleAvgDeg,
                        slope_left_deg: result.slopeAngleLeftDeg,
                        slope_right_deg: result.slopeAngleRightDeg,
                        slope_warning: result.slopeWarning,
                        wall_confinement: result.wallConfinement,
                        metrology_grade: persistence.spatial.metrologyGrade,
                        occluded_volume_pct: persistence.spatial.occludedVolumePct,
                        zero_cells_inside: persistence.spatial.zeroCellsInside,
                        geometry: {
                            type: result.geometryType,
                            dimensions: result.dimensionsM,
                        },
                        updatedAt: now,
                    },
                    { merge: true }
                );
            }

            await AuditLedger.record({
                tenantId: docTenantId,
                actorUid: authz.uid,
                actorEmail: authz.emailLower || authz.uid,
                action: 'SPATIAL_STOCKPILE_3D_ANALYZE',
                module: 'stockpile',
                targetEntity: stockpileId,
                details: {
                    measurementId: effectiveBody.measurementId || null,
                    volumeM3: result.volumeM3,
                    weightT: resolvedWeightT,
                    uncertaintyPct: result.uncertaintyPct,
                    toeScore: result.toeScore,
                    coveragePct: result.coveragePct,
                    depthMode: result.depthMode,
                    groundSlopeDeg: result.groundSlopeDeg,
                    meshSha256: result.meshSha256,
                    meshSource: result.meshSource,
                    tinVolumeM3: persistence.meshResult.tinVolumeM3,
                    calibrationProfileId: persistence.calProfile.profileId,
                    calibrationFactorApplied: persistence.calProfile.volumeScaleFactor,
                    isNonStockpile: result.isNonStockpile,
                    metrologyGrade: result.metrologyGrade,
                    reconciliationStatus: result.reconciliationStatus,
                    ...(result.hitlGateReasons
                        ? {
                              hitlGateReasons: result.hitlGateReasons,
                              hitlGateReason: result.hitlGateReason,
                          }
                        : {}),
                },
                ipAddress: extractClientIp(req),
            }).catch(() => {});

            return res.status(200).json({
                ...result,
                weightT: resolvedWeightT,
            });
        } catch (error: any) {
            if (error instanceof SpatialVolumeValidationError) {
                const rejectionCode = error.code || 'INVALID_POINT_CLOUD';
                return res.status(422).json({
                    error: rejectionCode,
                    rejectionCode,
                    message: error.message,
                });
            }
            console.error('[MINREPORT-ACOPIOS] Error en stockpiles/:id/spatial-analyze:', error);
            return res.status(500).json({ error: 'Error ejecutando análisis espacial 3D en acopio.' });
        }
    }
);

/**
 * POST /api/geolapp/stockpiles/:id/capture-sessions
 * Endpoint único idempotente V2 (Fase 2 MINREPORT · ACOPIOS):
 * - Idempotencia estricta por `sessionId` / `Idempotency-Key`.
 * - Validación Zod `CaptureSessionPackageV2Schema` con 3 ejes ortogonales.
 * - Preserva siempre `in_situ_offline` sin sobrescribir evidencia.
 * - Reconstrucción soberana en `southamerica-west1` (GPU `GEOLAPP_MAST3R_GPU_URL` o CPU determinista).
 * - Conciliación inmutable: `AUTO_CONCILIATED` si `|delta_pct| <= max(8%, uncertainty_pct)`,
 *   o `REQUIRES_HITL_REVIEW` sin sobrescribir `offline_in_situ_m3` + registro en `AuditLedger`.
 */
router.post(
    '/stockpiles/:id/capture-sessions',
    requireAuth,
    mutationRateLimiter,
    async (req: AuthRequest, res: Response) => {
        let diagnosticCtx: {
            stockpileId: string;
            sessionId: string;
            measurementId: string;
            docTenantId: string;
            actorUid: string;
            actorEmail: string;
            docRef: FirebaseFirestore.DocumentReference;
            sessionRef: FirebaseFirestore.DocumentReference;
            inSituOffline: Record<string, any>;
            hardwareTelemetryPatch: Record<string, unknown>;
            keyframesCount: number;
            walkRingCount: number;
            rawBundleSha256: string | null;
            capturedAt: number;
        } | null = null;

        const persistDiagnosticRejection = async (params: {
            rejectionCode: string;
            message: string;
            stage: string;
            aprilTagScale?: AprilTagScaleDetectionResult | null;
            calibrationProfileId?: string | null;
            calibrationFactorApplied?: number | null;
            ipAddress: string;
        }) => {
            if (!diagnosticCtx) return;
            const diagNow = Date.now();
            const offlineVol = Number(diagnosticCtx.inSituOffline?.volume_m3 ?? 0);
            const reconciliationDiag = {
                offlineInSituM3: offlineVol,
                cloudRefinedM3: null,
                deltaM3: null,
                deltaPct: null,
                reconciledAt: diagNow,
                rejectionCode: params.rejectionCode,
                rejectionReason: params.message.slice(0, 320),
            };
            const diagMeta = {
                code: params.rejectionCode,
                reason: params.message.slice(0, 320),
                stage: params.stage,
                timestamp: diagNow,
            };
            await diagnosticCtx.sessionRef
                .set(
                    {
                        sessionId: diagnosticCtx.sessionId,
                        measurementId: diagnosticCtx.measurementId,
                        stockpileId: diagnosticCtx.stockpileId,
                        tenantId: diagnosticCtx.docTenantId,
                        region: 'southamerica-west1',
                        lifecycle_status: 'REJECTED_METROLOGY',
                        metrology_grade: 'REJECTED',
                        reconciliation_status: 'REQUIRES_HITL_REVIEW',
                        reconciliation_rejection_code: params.rejectionCode,
                        reconciliation_rejection_reason: params.message.slice(0, 320),
                        reconciliation_diagnostic: diagMeta,
                        in_situ_offline: diagnosticCtx.inSituOffline,
                        cloud_refined: null,
                        reconciliation: reconciliationDiag,
                        ...(params.aprilTagScale !== undefined
                            ? { apriltag_scale: params.aprilTagScale }
                            : {}),
                        ...(params.calibrationProfileId !== undefined
                            ? { calibration_profile_id: params.calibrationProfileId }
                            : {}),
                        ...(params.calibrationFactorApplied !== undefined
                            ? { calibration_factor_applied: params.calibrationFactorApplied }
                            : {}),
                        keyframes_count: diagnosticCtx.keyframesCount,
                        walk_ring_count: diagnosticCtx.walkRingCount,
                        ...diagnosticCtx.hardwareTelemetryPatch,
                        capturedAt: diagnosticCtx.capturedAt,
                        updatedAt: diagNow,
                    },
                    { merge: true }
                )
                .catch(() => {});

            await diagnosticCtx.docRef
                .collection('measurements')
                .doc(diagnosticCtx.measurementId)
                .set(
                    {
                        sessionId: diagnosticCtx.sessionId,
                        lifecycle_status: 'REJECTED_METROLOGY',
                        metrology_grade: 'REJECTED',
                        reconciliation_status: 'REQUIRES_HITL_REVIEW',
                        reconciliation_rejection_code: params.rejectionCode,
                        reconciliation_rejection_reason: params.message.slice(0, 320),
                        reconciliation_diagnostic: diagMeta,
                        in_situ_offline: diagnosticCtx.inSituOffline,
                        reconciliation: reconciliationDiag,
                        ...(params.aprilTagScale !== undefined
                            ? { apriltag_scale: params.aprilTagScale }
                            : {}),
                        ...diagnosticCtx.hardwareTelemetryPatch,
                        updatedAt: diagNow,
                    },
                    { merge: true }
                )
                .catch(() => {});

            // Preserva siempre volumen comercial previo sin dejar sesión muda en PENDING_CLOUD
            await diagnosticCtx.docRef
                .set(
                    {
                        reconciliation_status: 'REQUIRES_HITL_REVIEW',
                        reconciliation_rejection_code: params.rejectionCode,
                        reconciliation_rejection_reason: params.message.slice(0, 320),
                        reconciliation_diagnostic: diagMeta,
                        last_session_id: diagnosticCtx.sessionId,
                        updatedAt: diagNow,
                    },
                    { merge: true }
                )
                .catch(() => {});

            await AuditLedger.record({
                tenantId: diagnosticCtx.docTenantId,
                actorUid: diagnosticCtx.actorUid,
                actorEmail: diagnosticCtx.actorEmail,
                action: 'STOCKPILE_CAPTURE_SESSION_REJECTED',
                module: 'stockpile',
                targetEntity: `${diagnosticCtx.stockpileId}/capture_sessions/${diagnosticCtx.sessionId}`,
                details: {
                    sessionId: diagnosticCtx.sessionId,
                    measurementId: diagnosticCtx.measurementId,
                    metrologyGrade: 'REJECTED',
                    reconciliationStatus: 'REQUIRES_HITL_REVIEW',
                    rejectionCode: params.rejectionCode,
                    reason: params.message.slice(0, 320),
                    stage: params.stage,
                    reasons: diagnosticCtx.inSituOffline.metrology_reasons,
                    rawBundleSha256: diagnosticCtx.rawBundleSha256,
                    ...(params.aprilTagScale ? { aprilTagScale: params.aprilTagScale } : {}),
                    ...(params.calibrationProfileId
                        ? { calibrationProfileId: params.calibrationProfileId }
                        : {}),
                    ...(typeof params.calibrationFactorApplied === 'number'
                        ? { calibrationFactorApplied: params.calibrationFactorApplied }
                        : {}),
                },
                ipAddress: params.ipAddress,
            }).catch(() => {});
        };

        try {
            const stockpileId = String(req.params.id || '').trim();
            if (!stockpileId || !STOCKPILE_ID_REGEX.test(stockpileId)) {
                return res.status(400).json({ error: 'Identificador de acopio inválido.' });
            }

            const parsedBody = CaptureSessionPackageV2Schema.safeParse(req.body || {});
            if (!parsedBody.success) {
                return res.status(400).json({
                    error: 'Payload CaptureSessionPackageV2 inválido.',
                    details: parsedBody.error.flatten(),
                });
            }

            const body = parsedBody.data;
            const idempotencyHeader = String(req.headers['idempotency-key'] || '').trim();
            if (idempotencyHeader && idempotencyHeader !== body.sessionId) {
                return res.status(400).json({
                    error: 'IDEMPOTENCY_KEY_MISMATCH: Idempotency-Key debe coincidir con sessionId.',
                });
            }

            const docRef = db.collection('stockpiles').doc(stockpileId);
            const docSnap = await docRef.get();
            if (!docSnap.exists) {
                return res.status(404).json({ error: 'Acopio no encontrado.' });
            }

            const existingData = (docSnap.data() || {}) as Record<string, any>;
            const docTenantId = String(
                existingData.tenantId || existingData.accountId || ''
            ).trim();
            const authz = await authorizeStockpileTenantMutation(req, docTenantId);
            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            const sessionId = body.sessionId;
            const measurementId = body.measurementId || sessionId;
            const sessionRef = docRef.collection('capture_sessions').doc(sessionId);
            const existingSessionSnap = await sessionRef.get();

            if (existingSessionSnap.exists) {
                const prev = (existingSessionSnap.data() || {}) as Record<string, any>;
                if (
                    prev.tenantId === docTenantId &&
                    (prev.lifecycle_status === 'CLOUD_3D_VERIFIED' ||
                        prev.lifecycle_status === 'REJECTED_METROLOGY')
                ) {
                    const prevCloudVol =
                        prev.cloud_refined_m3 ?? prev.cloud_refined?.volume_m3 ?? null;
                    const prevOfflineVol =
                        prev.offline_in_situ_m3 ?? prev.in_situ_offline?.volume_m3 ?? 0;
                    const prevEffectiveVol =
                        prev.active_volume_source === 'CLOUD_REFINED' && typeof prevCloudVol === 'number'
                            ? prevCloudVol
                            : prevOfflineVol;
                    const prevDeltaM3 =
                        prev.reconciliation_delta_m3 ?? prev.reconciliation?.deltaM3 ?? 0;
                    const prevDeltaPct =
                        prev.reconciliation_delta_pct ?? prev.reconciliation?.deltaPct ?? 0;
                    return res.status(200).json({
                        success: true,
                        idempotentHit: true,
                        sessionId,
                        measurementId: prev.measurementId || measurementId,
                        stockpileId,
                        lifecycle_status: prev.lifecycle_status,
                        metrology_grade: prev.metrology_grade,
                        reconciliation_status: prev.reconciliation_status,
                        active_volume_source: prev.active_volume_source || 'IN_SITU_OFFLINE',
                        effectiveVolumeM3: prevEffectiveVol,
                        volumeM3: prevEffectiveVol,
                        offline_in_situ_m3: prevOfflineVol,
                        cloud_refined_m3: prevCloudVol,
                        reconciliation_delta_m3: prevDeltaM3,
                        reconciliation_delta_pct: prevDeltaPct,
                        in_situ_offline: prev.in_situ_offline,
                        cloud_refined: prev.cloud_refined || null,
                        reconciliation: prev.reconciliation || null,
                        mesh_url: prev.mesh_url || null,
                        mesh_sha256: prev.mesh_sha256 || null,
                        mesh_source: prev.mesh_source || null,
                        apriltag_scale: prev.apriltag_scale ?? null,
                        calibration_profile_id: prev.calibration_profile_id ?? null,
                        calibration_factor_applied: prev.calibration_factor_applied ?? null,
                    });
                }
            }

            const now = Date.now();
            const resolvedTargetAnchor =
                body.targetAnchor ?? body.inSituMetrology.targetAnchor ?? undefined;
            const hardwareTelemetryPatch: Record<string, unknown> = {
                ...(body.deviceModel ? { device_model: body.deviceModel } : {}),
                ...(body.calibrationId ? { calibration_id: body.calibrationId } : {}),
                ...(typeof body.calibrationScaleFactor === 'number'
                    ? { calibration_scale_factor: body.calibrationScaleFactor }
                    : {}),
                ...(body.scannerEngineVersion
                    ? { scanner_engine_version: body.scannerEngineVersion }
                    : {}),
                ...(resolvedTargetAnchor ? { target_anchor: resolvedTargetAnchor } : {}),
            };
            const inSituOffline = {
                volume_m3: Number(body.inSituMetrology.volumeM3.toFixed(2)),
                uncertainty_pct: body.inSituMetrology.uncertaintyPct,
                toe_score: body.inSituMetrology.toeScore,
                occluded_volume_pct: body.inSituMetrology.occludedVolumePct,
                zero_cells_inside: body.inSituMetrology.zeroCellsInside,
                loop_drift_pct: body.inSituMetrology.loopDriftPct,
                ground_slope_deg: body.inSituMetrology.groundSlopeDeg,
                plane_mismatch_deg: body.inSituMetrology.planeMismatchDeg,
                slope_angle_avg_deg: body.inSituMetrology.slopeAngleAvgDeg ?? null,
                dimensions_m: body.inSituMetrology.dimensionsM,
                footprint_area_m2:
                    body.footprint_area_m2 ?? body.inSituMetrology.footprintAreaM2 ?? null,
                metrology_grade: body.inSituMetrology.metrologyGrade,
                metrology_reasons: body.inSituMetrology.metrologyReasons || [],
                coverage_pct: body.inSituMetrology.coveragePct,
                sectors_covered: body.inSituMetrology.sectorsCovered,
                loop_closed: body.inSituMetrology.loopClosed,
                wall_confinement: body.inSituMetrology.wallConfinement || body.wallConfinement || 'NONE',
                depth_mode: body.inSituMetrology.depthMode || 'KNOWN_POSE_MVS_OFFLINE',
                computed_at: body.inSituMetrology.computedAt,
                engine_version: body.inSituMetrology.engineVersion,
                raw_bundle_sha256: body.rawBundleSha256 || null,
                raw_bundle_url: body.rawBundleUrl || null,
            };

            diagnosticCtx = {
                stockpileId,
                sessionId,
                measurementId,
                docTenantId,
                actorUid: authz.uid,
                actorEmail: authz.emailLower || authz.uid,
                docRef,
                sessionRef,
                inSituOffline,
                hardwareTelemetryPatch,
                keyframesCount: body.keyframes.length,
                walkRingCount: body.walkRing.length,
                rawBundleSha256: body.rawBundleSha256 || null,
                capturedAt: body.capturedAt,
            };

            // Rechazo metrológico explícito: preserva evidencia cruda y emite diagnóstico explícito (cero sesiones mudas)
            if (body.inSituMetrology.metrologyGrade === 'REJECTED') {
                const rejectMsg =
                    inSituOffline.metrology_reasons.length > 0
                        ? `Sesión rechazada por compuerta metrológica: ${inSituOffline.metrology_reasons.join('; ')}`
                        : 'Sesión rechazada por compuerta metrológica; evidencia preservada sin corromper inventario.';
                await persistDiagnosticRejection({
                    rejectionCode: 'REJECTED_METROLOGY',
                    message: rejectMsg,
                    stage: 'IN_SITU_GATE',
                    aprilTagScale: body.aprilTagScale ?? null,
                    calibrationProfileId: body.calibrationProfileId ?? body.calibrationId ?? null,
                    calibrationFactorApplied: body.calibrationFactorApplied ?? body.calibrationScaleFactor ?? null,
                    ipAddress: extractClientIp(req),
                });

                return res.status(422).json({
                    error: 'REJECTED_METROLOGY',
                    rejectionCode: 'REJECTED_METROLOGY',
                    message: rejectMsg,
                    sessionId,
                    measurementId,
                    lifecycle_status: 'REJECTED_METROLOGY',
                    metrology_grade: 'REJECTED',
                    reconciliation_status: 'REQUIRES_HITL_REVIEW',
                });
            }

            // Reconstrucción 3D soberana en southamerica-west1 (GPU MASt3R -> SfM+MVS+AprilTag v4.0 -> CPU determinista)
            let meshResult: GlbSurfaceBuildResult | null = null;
            let meshSource = 'SOVEREIGN_CPU_DELAUNAY_SOUTH_AMERICA_WEST1';
            let cloudVolumeM3 = 0;
            let cloudUncertaintyPct = body.inSituMetrology.uncertaintyPct;
            let cloudToeScore = body.inSituMetrology.toeScore;
            let cloudOccludedPct = body.inSituMetrology.occludedVolumePct;
            let cloudZeroCellsInside = 0;
            let cloudGroundSlopeDeg = body.inSituMetrology.groundSlopeDeg;
            let cloudSlopeAvgDeg = body.inSituMetrology.slopeAngleAvgDeg ?? null;
            let cloudSlopeLeftDeg = body.inSituMetrology.slopeAngleLeftDeg ?? null;
            let cloudSlopeRightDeg = body.inSituMetrology.slopeAngleRightDeg ?? null;
            let cloudSlopeWarning: string | null = null;
            let cloudDimensionsM = body.inSituMetrology.dimensionsM;
            let cloudFootprintAreaM2: number | null =
                body.footprint_area_m2 ?? body.inSituMetrology.footprintAreaM2 ?? null;
            let cloudMetrologyGrade: AcopiosMetrologyGrade = body.inSituMetrology.metrologyGrade;
            let aprilTagScaleResult: AprilTagScaleDetectionResult | null =
                body.aprilTagScale ?? null;
            let sfmPartialDiagnostic: string | null = null;
            let sfmTelemetry: Record<string, unknown> | null = null;

            const calProfile = await resolveApprovedCalibrationProfile({
                tenantId: docTenantId,
                deviceModel: body.deviceModel,
                fallbackScaleFactor: body.calibrationScaleFactor,
                fallbackCalibrationId: body.calibrationId,
            });

            const configuredGpuUrl = String(process.env.GEOLAPP_MAST3R_GPU_URL || '').trim();
            if (configuredGpuUrl && body.keyframes.length >= 2) {
                let gpuUrl: URL;
                try {
                    gpuUrl = validateSovereignMast3rGpuUrl(configuredGpuUrl);
                } catch (err: any) {
                    return res.status(403).json({
                        error: `SOVEREIGN_REGION_VIOLATION: ${err?.message || 'Endpoint GPU no autorizado.'}`,
                    });
                }

                try {
                    const gpuResponse = await safeFetchExternal(gpuUrl.toString(), {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Accept: 'model/gltf-binary, application/octet-stream',
                        },
                        body: JSON.stringify({
                            stockpileId,
                            sessionId,
                            measurementId,
                            tenantId: docTenantId,
                            keyframes: body.keyframes,
                            walkRing: body.walkRing,
                            wallConfinement: body.wallConfinement,
                            ...(resolvedTargetAnchor ? { targetAnchor: resolvedTargetAnchor } : {}),
                        }),
                        timeoutMs: 30000,
                        maxBytes: 30 * 1024 * 1024,
                    });
                    if (gpuResponse.ok) {
                        const gpuBuf = Buffer.from(await gpuResponse.arrayBuffer());
                        if (
                            gpuBuf.length >= 28 &&
                            gpuBuf.readUInt32LE(0) === 0x46546c67 &&
                            gpuBuf.readUInt32LE(4) === 2
                        ) {
                            meshResult = inspectGlbBinaryMetrics(gpuBuf);
                            meshSource = 'MAST3R_GPU_SOUTH_AMERICA_WEST1';
                            cloudVolumeM3 = Number(meshResult.tinVolumeM3.toFixed(2));
                            cloudUncertaintyPct = Number(
                                Math.max(2.0, Math.min(body.inSituMetrology.uncertaintyPct, 4.5)).toFixed(1)
                            );
                        }
                    }
                } catch (gpuErr) {
                    console.warn(
                        '[MINREPORT-ACOPIOS] GPU soberana no disponible en capture-sessions; usando motor SfM+MVS / CPU:',
                        (gpuErr as Error)?.message
                    );
                }
            }

            const previewRgbBytes = (() => {
                const rawB64 = body.localPreviewMesh?.rgbB64;
                if (!rawB64 || !body.localPreviewMesh) return undefined;
                try {
                    const decoded = Buffer.from(rawB64, 'base64');
                    const expectedLen = body.localPreviewMesh.nx * body.localPreviewMesh.nz * 3;
                    return decoded.length === expectedLen ? new Uint8Array(decoded) : undefined;
                } catch {
                    return undefined;
                }
            })();

            // Motor Fotogramétrico Soberano SfM + BA + MVS + AprilTag 2B (cuando GPU no respondió y keyframes >= 4)
            let sfmPointsM: Array<[number, number, number]> = [];
            let aprilScaleApplied = 1.0;
            let aprilApplied = false;

            if (!meshResult && body.keyframes.length >= 4) {
                try {
                    const kfSubset = body.keyframes.slice(0, 48);
                    const loadedKfs: Array<{
                        index: number;
                        imageBuffer: Buffer;
                        pose: {
                            tx: number;
                            ty: number;
                            tz: number;
                            qx: number;
                            qy: number;
                            qz: number;
                            qw: number;
                            r?: number[];
                            t?: [number, number, number];
                        };
                        intrinsics: {
                            fx: number;
                            fy: number;
                            cx: number;
                            cy: number;
                            widthPx: number;
                            heightPx: number;
                        };
                    }> = [];

                    const BATCH_SIZE = 8;
                    for (let i = 0; i < kfSubset.length; i += BATCH_SIZE) {
                        const batch = kfSubset.slice(i, i + BATCH_SIZE);
                        const buffers = await Promise.all(
                            batch.map((kf) => loadTenantScopedKeyframeBuffer(kf, docTenantId))
                        );
                        for (let j = 0; j < batch.length; j++) {
                            const buf = buffers[j];
                            if (!buf) continue;
                            const kf = batch[j];
                            loadedKfs.push({
                                index: kf.index,
                                imageBuffer: buf,
                                pose: kf.poseSE3,
                                intrinsics: {
                                    fx: kf.intrinsics.fx,
                                    fy: kf.intrinsics.fy,
                                    cx: kf.intrinsics.cx,
                                    cy: kf.intrinsics.cy,
                                    widthPx: kf.intrinsics.widthPx,
                                    heightPx: kf.intrinsics.heightPx,
                                },
                            });
                        }
                    }

                    if (loadedKfs.length >= 4) {
                        const sfmResult = await runSovereignCloudSfmMvs({
                            keyframes: loadedKfs,
                            walkRing: body.walkRing.map((w) => ({ x: w.x, y: w.y, z: w.z })),
                            seedPointsM: Array.isArray(body.pointsM)
                                ? body.pointsM.slice(0, 2000).map(([x, y, z]) => ({ x, y, z }))
                                : undefined,
                            groundSamplesM: Array.isArray(body.groundSamplesM)
                                ? body.groundSamplesM.slice(0, 1000).map(([x, y, z]) => ({ x, y, z }))
                                : undefined,
                            maxKeyframes: 48,
                        });

                        aprilTagScaleResult = sfmResult.aprilTagScale;
                        if (
                            sfmResult.aprilTagScale.detected &&
                            sfmResult.aprilTagScale.confidence >= 0.7
                        ) {
                            aprilScaleApplied = clampCalibrationScale(
                                sfmResult.aprilTagScale.scaleFactor
                            );
                            aprilApplied = true;
                        }

                        sfmTelemetry = {
                            keyframeCount: sfmResult.keyframeCount,
                            refinedPoseCount: sfmResult.refinedPoseCount,
                            baMeanReprojErrorPx: sfmResult.baMeanReprojErrorPx,
                            mvsPointCount: sfmResult.mvsPointCount,
                            triangulatedFeatureCount: sfmResult.triangulatedFeatureCount,
                            reconstructedPointCount: sfmResult.reconstructedPointsM.length,
                            effectiveScaleMultiplier: sfmResult.effectiveScaleMultiplier,
                            durationMs: sfmResult.durationMs,
                        };

                        if (sfmResult.reconstructedPointsM.length > 0) {
                            // sfmResult.reconstructedPointsM ya viene escalado por sfmResult.effectiveScaleMultiplier
                            const ratioDiff =
                                sfmResult.effectiveScaleMultiplier > 0
                                    ? aprilScaleApplied / sfmResult.effectiveScaleMultiplier
                                    : 1.0;
                            sfmPointsM = sfmResult.reconstructedPointsM.map((p) => [
                                Number((p.x * ratioDiff).toFixed(4)),
                                Number((p.y * ratioDiff).toFixed(4)),
                                Number((p.z * ratioDiff).toFixed(4)),
                            ]);
                        } else {
                            sfmPartialDiagnostic =
                                'SfM/MVS completado sin puntos reconstruidos suficientes; respaldo con nube móvil.';
                        }
                    } else {
                        sfmPartialDiagnostic = `Keyframes WebP CAS disponibles insuficientes (${loadedKfs.length}/4); respaldo con nube móvil.`;
                    }
                } catch (sfmErr) {
                    sfmPartialDiagnostic = `Falla parcial SfM/MVS (${(sfmErr as Error)?.message || 'error interno'}); respaldo con nube móvil.`;
                    console.warn(
                        '[MINREPORT-ACOPIOS] Falla parcial en runSovereignCloudSfmMvs:',
                        (sfmErr as Error)?.message
                    );
                }
            }

            const calibrationProfileId = calProfile.profileId;
            const calibrationFactorApplied =
                calProfile.source !== 'NONE'
                    ? calProfile.volumeScaleFactor
                    : aprilApplied
                      ? Number(aprilScaleApplied.toFixed(4))
                      : 1.0;

            // Si existe perfil LOOCV aprobado aplica lineal cbrt(volumeScaleFactor); si no, aplica
            // device calibration solo si AprilTag 2B no fijó ya la escala física en escena
            const postAprilLinearCalScale =
                calProfile.source === 'LOOCV_PROFILE'
                    ? calProfile.linearScaleFactor
                    : !aprilApplied && calProfile.source === 'DEVICE_CALIBRATION_FALLBACK'
                      ? calProfile.linearScaleFactor
                      : 1.0;

            if (!meshResult) {
                const scalePt = (
                    pt: readonly [number, number, number],
                    s: number
                ): [number, number, number] =>
                    s === 1.0 ? [pt[0], pt[1], pt[2]] : [pt[0] * s, pt[1] * s, pt[2] * s];

                const mobilePointsScaled = Array.isArray(body.pointsM)
                    ? body.pointsM.map((pt) => scalePt(pt, aprilScaleApplied))
                    : [];

                let combinedPointsM: Array<[number, number, number]> = [];
                if (sfmPointsM.length > 0 && mobilePointsScaled.length > 0) {
                    const maxTotalPts = 24000;
                    const sfmCap = sfmPointsM.slice(0, 14000);
                    const mobBudget = Math.max(0, maxTotalPts - sfmCap.length);
                    const mobStride =
                        mobilePointsScaled.length > mobBudget && mobBudget > 0
                            ? Math.ceil(mobilePointsScaled.length / mobBudget)
                            : 1;
                    const mobSampled =
                        mobStride === 1
                            ? mobilePointsScaled
                            : mobilePointsScaled.filter((_, idx) => idx % mobStride === 0);
                    combinedPointsM = [...sfmCap, ...mobSampled];
                } else if (sfmPointsM.length > 0) {
                    combinedPointsM = sfmPointsM;
                } else {
                    combinedPointsM = mobilePointsScaled;
                }

                if (combinedPointsM.length >= 20) {
                    const scaledGroundSamples = Array.isArray(body.groundSamplesM)
                        ? body.groundSamplesM.map((pt) => scalePt(pt, aprilScaleApplied))
                        : undefined;
                    const scaledWalkRing = body.walkRing.map((w) => ({
                        ...w,
                        x: w.x * aprilScaleApplied,
                        y: w.y * aprilScaleApplied,
                        z: w.z * aprilScaleApplied,
                        ...(w.floorY !== undefined ? { floorY: w.floorY * aprilScaleApplied } : {}),
                    }));
                    const scaledAnchorCenter = body.anchorCenter
                        ? {
                              x: body.anchorCenter.x * aprilScaleApplied,
                              y: body.anchorCenter.y * aprilScaleApplied,
                              z: body.anchorCenter.z * aprilScaleApplied,
                          }
                        : undefined;
                    const rawTA = resolvedTargetAnchor ?? body.anchorCenter;
                    const scaledTargetAnchor = rawTA
                        ? {
                              ...rawTA,
                              x: rawTA.x * aprilScaleApplied,
                              ...(typeof rawTA.y === 'number' ? { y: rawTA.y * aprilScaleApplied } : {}),
                              z: rawTA.z * aprilScaleApplied,
                          }
                        : undefined;

                    const spatial = computeSpatialStockpileVolume({
                        pointsM: combinedPointsM,
                        groundSamplesM: scaledGroundSamples,
                        walkRingPoses: scaledWalkRing,
                        wallConfinement: body.wallConfinement,
                        anchorCenter: scaledAnchorCenter,
                        targetAnchor: scaledTargetAnchor,
                        roiRadiusM:
                            typeof body.roiRadiusM === 'number'
                                ? body.roiRadiusM * aprilScaleApplied
                                : undefined,
                        calibrationScaleFactor: postAprilLinearCalScale,
                        coveragePct: body.inSituMetrology.coveragePct,
                        sectorsCovered: body.inSituMetrology.sectorsCovered,
                        sectorsTotal: body.inSituMetrology.sectorsTotal,
                        loopClosed: body.inSituMetrology.loopClosed,
                        loopDriftPct: body.inSituMetrology.loopDriftPct,
                        hasScaleAnchor: body.inSituMetrology.hasScaleAnchor || aprilApplied,
                        depthMode:
                            sfmPointsM.length > 0
                                ? 'SOVEREIGN_CLOUD_SFM_MVS_V40'
                                : body.inSituMetrology.depthMode,
                    });
                    const matchingPreviewRgb =
                        previewRgbBytes &&
                        body.localPreviewMesh &&
                        spatial.surfaceGrid.nx === body.localPreviewMesh.nx &&
                        spatial.surfaceGrid.nz === body.localPreviewMesh.nz
                            ? previewRgbBytes
                            : undefined;
                    meshResult = buildSpatialPointCloudGlbMesh({
                        ...spatial.surfaceGrid,
                        ...(matchingPreviewRgb ? { rgbBytes: matchingPreviewRgb } : {}),
                    });
                    meshSource =
                        sfmPointsM.length > 0
                            ? 'SOVEREIGN_CLOUD_SFM_MVS_V40'
                            : 'SOVEREIGN_CPU_DELAUNAY_SOUTH_AMERICA_WEST1';
                    cloudVolumeM3 = spatial.volumeM3;
                    cloudUncertaintyPct =
                        sfmPointsM.length >= 200
                            ? Number(Math.min(spatial.uncertaintyPct, 6.5).toFixed(1))
                            : spatial.uncertaintyPct;
                    cloudToeScore = spatial.toeScore;
                    cloudOccludedPct = spatial.occludedVolumePct;
                    cloudZeroCellsInside = spatial.zeroCellsInside;
                    cloudGroundSlopeDeg = spatial.groundSlopeDeg;
                    cloudSlopeAvgDeg = spatial.slopeAngleAvgDeg;
                    cloudSlopeLeftDeg = spatial.slopeAngleLeftDeg;
                    cloudSlopeRightDeg = spatial.slopeAngleRightDeg;
                    cloudSlopeWarning = spatial.slopeWarning;
                    cloudDimensionsM = spatial.dimensionsM;
                    cloudFootprintAreaM2 = spatial.footprintAreaM2;
                    cloudMetrologyGrade = spatial.metrologyGrade;
                } else if (body.localPreviewMesh) {
                    const totalPreviewScale = aprilScaleApplied * postAprilLinearCalScale;
                    const previewGrid: SpatialSurfaceGrid & { rgbBytes?: Uint8Array } = {
                        originX: body.localPreviewMesh.originX * totalPreviewScale,
                        originZ: body.localPreviewMesh.originZ * totalPreviewScale,
                        cellSizeM: body.localPreviewMesh.cellSizeM * totalPreviewScale,
                        nx: body.localPreviewMesh.nx,
                        nz: body.localPreviewMesh.nz,
                        heightsM:
                            totalPreviewScale === 1.0
                                ? body.localPreviewMesh.heightsM
                                : body.localPreviewMesh.heightsM.map((h) => h * totalPreviewScale),
                        interpolatedMask: body.localPreviewMesh.interpolatedMask,
                        observationCount: body.localPreviewMesh.observationCount,
                        slopeDegGrid: body.localPreviewMesh.slopeDegGrid,
                        groundPlane: body.localPreviewMesh.groundPlane,
                        ...(previewRgbBytes ? { rgbBytes: previewRgbBytes } : {}),
                    };
                    meshResult = buildSpatialPointCloudGlbMesh(previewGrid);
                    meshSource = 'SOVEREIGN_DEM_GRID_SOUTH_AMERICA_WEST1';
                    cloudVolumeM3 = Number(meshResult.tinVolumeM3.toFixed(2));
                } else {
                    const insufMsg =
                        sfmPartialDiagnostic ||
                        'No se recibieron puntos 3D, grilla local ni reconstrucción SfM/MVS suficiente; prohibido generar malla sintética.';
                    await persistDiagnosticRejection({
                        rejectionCode: 'INSUFFICIENT_SPATIAL_DATA',
                        message: insufMsg,
                        stage: 'CLOUD_RECONSTRUCTION',
                        aprilTagScale: aprilTagScaleResult,
                        calibrationProfileId,
                        calibrationFactorApplied,
                        ipAddress: extractClientIp(req),
                    });
                    return res.status(422).json({
                        error: 'INSUFFICIENT_SPATIAL_DATA',
                        rejectionCode: 'INSUFFICIENT_SPATIAL_DATA',
                        lifecycle_status: 'REJECTED_METROLOGY',
                        metrology_grade: 'REJECTED',
                        reconciliation_status: 'REQUIRES_HITL_REVIEW',
                        message: insufMsg,
                    });
                }
            }

            const digestedMesh = await MediaDigestorServer.digestAny(
                meshResult.glbBuffer,
                'model/gltf-binary',
                'MESH_3D_GLB'
            );
            const descriptor = await CasStorageService.persistDigestedBinary(digestedMesh, {
                scope: 'TENANT_PRIVATE',
                tenantId: docTenantId,
                actorUid: authz.uid,
                originalFilename: `${stockpileId}_${sessionId}.glb`,
                clientOriginalBytes: meshResult.rawUnindexedBytes,
            });
            const savingsPct =
                typeof descriptor.savingsPct === 'number'
                    ? descriptor.savingsPct
                    : Number((descriptor.savingsRatio * 100).toFixed(1));

            // Clasificación visual opcional sin sobrescribir la metrología 3D
            const primaryPhotoUrl =
                body.primaryPhotoUrl ||
                body.keyframes[0]?.downloadUrl ||
                (typeof existingData.last_photo_url === 'string'
                    ? existingData.last_photo_url
                    : existingData.initial_photo_url);

            const mediaParts = await collectVisualMediaParts({
                tenantId: docTenantId,
                imageBase64: body.primaryImageBase64,
                imageMimeType: body.primaryImageMimeType,
                photoUrl: primaryPhotoUrl,
            });

            let visualChoices = parseStockpileDecisionChoices(null);
            if (mediaParts.length > 0) {
                const visualContext = [
                    `Dimensiones métricas reales de nube 3D: a=${cloudDimensionsM.a}m, b=${cloudDimensionsM.b}m, h=${cloudDimensionsM.h}m`,
                    `Volumen 3D ya calculado (NO modificar): ${cloudVolumeM3} m3`,
                    `Talud medio medido: ${cloudSlopeAvgDeg ?? 'N/A'}°`,
                ].join('\n');
                const decisionRes = await ResilientAIClient.decide({
                    module: 'stockpile',
                    tenantId: docTenantId,
                    dataClassification: 'TENANT_PRIVATE',
                    inputText: visualContext,
                    media: mediaParts,
                    questions: STOCKPILE_CLASSIFICATION_QUESTIONS,
                }).catch(() => null);
                visualChoices = parseStockpileDecisionChoices(decisionRes);
            }

            const rawReconciliation = evaluateStockpileReconciliation({
                offlineInSituM3: inSituOffline.volume_m3,
                inSituUncertaintyPct: inSituOffline.uncertainty_pct,
                cloudRefinedM3: cloudVolumeM3,
                evaluatedAt: now,
            });

            const effectiveWallConfinement = body.wallConfinement || 'NONE';
            const hitlGateReasons: string[] = [];
            if (
                cloudMetrologyGrade === 'LOW_CONFIDENCE_RECAPTURE' ||
                cloudMetrologyGrade === 'REJECTED'
            ) {
                hitlGateReasons.push(
                    `Grado metrológico Cloud ${cloudMetrologyGrade} prohíbe AUTO_CONCILIATED.`
                );
            }
            if (
                cloudSlopeAvgDeg !== null &&
                Number.isFinite(cloudSlopeAvgDeg) &&
                cloudSlopeAvgDeg > 46 &&
                effectiveWallConfinement === 'NONE'
            ) {
                hitlGateReasons.push(
                    `Talud Cloud (${cloudSlopeAvgDeg}° > 46° sin muro) prohíbe AUTO_CONCILIATED.`
                );
            }

            const reconciliation =
                hitlGateReasons.length > 0
                    ? {
                          ...rawReconciliation,
                          status: 'REQUIRES_HITL_REVIEW' as const,
                          activeSource: 'IN_SITU_OFFLINE' as const,
                          hitlGateReasons,
                          hitlGateReason: hitlGateReasons.join(' '),
                      }
                    : rawReconciliation;

            const effectiveVolumeM3 =
                reconciliation.activeSource === 'CLOUD_REFINED'
                    ? reconciliation.cloudRefinedM3
                    : reconciliation.offlineInSituM3;

            const resolvedWeightT =
                typeof existingData.density_factor === 'number' && existingData.density_factor > 0
                    ? Math.round(effectiveVolumeM3 * existingData.density_factor * 100) / 100
                    : 0;

            const calibrationAuditPatch: Record<string, unknown> = {
                calibration_profile_id: calibrationProfileId,
                calibration_factor_applied: calibrationFactorApplied,
                apriltag_scale: aprilTagScaleResult,
                ...(sfmTelemetry ? { sfm_mvs_telemetry: sfmTelemetry } : {}),
                ...(sfmPartialDiagnostic
                    ? {
                          reconciliation_diagnostic: {
                              code: 'PARTIAL_SFM_FALLBACK',
                              reason: sfmPartialDiagnostic,
                              stage: 'CLOUD_SFM_MVS',
                              timestamp: now,
                          },
                      }
                    : {}),
            };

            const symmetricMeshMetrics: Record<string, unknown> = {
                mesh_url: descriptor.downloadUrl,
                mesh_sha256: descriptor.sha256,
                mesh_source: meshSource,
                tin_volume_m3: meshResult.tinVolumeM3,
                mesh_original_bytes: descriptor.originalBytes,
                mesh_optimized_bytes: descriptor.optimizedBytes,
                mesh_savings_pct: savingsPct,
                mesh_vertex_count: meshResult.vertexCount,
                mesh_triangle_count: meshResult.triangleCount,
                mesh_surface_area_m2: meshResult.surfaceAreaM2,
                ...(cloudFootprintAreaM2 !== null ? { footprint_area_m2: cloudFootprintAreaM2 } : {}),
                mesh_bounding_box_m: meshResult.boundingBoxM,
                mesh_reconstructed_at: now,
            };

            const cloudRefined = {
                volume_m3: cloudVolumeM3,
                tin_volume_m3: meshResult.tinVolumeM3,
                uncertainty_pct: cloudUncertaintyPct,
                toe_score: cloudToeScore,
                occluded_volume_pct: cloudOccludedPct,
                zero_cells_inside: cloudZeroCellsInside,
                ground_slope_deg: cloudGroundSlopeDeg,
                slope_angle_avg_deg: cloudSlopeAvgDeg,
                dimensions_m: cloudDimensionsM,
                footprint_area_m2: cloudFootprintAreaM2,
                mesh_url: descriptor.downloadUrl,
                mesh_sha256: descriptor.sha256,
                mesh_source: meshSource,
                apriltag_scale: aprilTagScaleResult,
                calibration_profile_id: calibrationProfileId,
                calibration_factor_applied: calibrationFactorApplied,
                computed_at: now,
                engine_version: 'acopios-cloud-v4',
            };

            const lifecycleStatus = 'CLOUD_3D_VERIFIED' as const;
            const sessionDoc: Record<string, unknown> = {
                sessionId,
                measurementId,
                stockpileId,
                tenantId: docTenantId,
                region: 'southamerica-west1',
                lifecycle_status: lifecycleStatus,
                metrology_grade: cloudMetrologyGrade,
                reconciliation_status: reconciliation.status,
                active_volume_source: reconciliation.activeSource,
                offline_in_situ_m3: reconciliation.offlineInSituM3,
                cloud_refined_m3: reconciliation.cloudRefinedM3,
                reconciliation_delta_m3: reconciliation.deltaM3,
                reconciliation_delta_pct: reconciliation.deltaPct,
                in_situ_offline: inSituOffline,
                cloud_refined: cloudRefined,
                reconciliation,
                ...symmetricMeshMetrics,
                ...hardwareTelemetryPatch,
                ...calibrationAuditPatch,
                keyframes_count: body.keyframes.length,
                walk_ring_count: body.walkRing.length,
                raw_bundle_sha256: body.rawBundleSha256 || null,
                raw_bundle_url: body.rawBundleUrl || null,
                raw_bundle_original_bytes: body.rawBundleOriginalBytes ?? null,
                raw_bundle_optimized_bytes: body.rawBundleOptimizedBytes ?? null,
                raw_bundle_savings_pct: body.rawBundleSavingsPct ?? null,
                capturedAt: body.capturedAt,
                updatedAt: now,
            };

            await sessionRef.set(sessionDoc, { merge: true });

            // Persistencia simétrica completa en measurements/{measurementId}
            const measRef = docRef.collection('measurements').doc(measurementId);
            await measRef.set(
                {
                    sessionId,
                    lifecycle_status: lifecycleStatus,
                    metrology_grade: cloudMetrologyGrade,
                    reconciliation_status: reconciliation.status,
                    active_volume_source: reconciliation.activeSource,
                    analysis_status:
                        reconciliation.status === 'AUTO_CONCILIATED'
                            ? 'AI_VERIFIED'
                            : 'REQUIRES_HITL_REVIEW',
                    volumen_m3: effectiveVolumeM3,
                    offline_in_situ_m3: reconciliation.offlineInSituM3,
                    cloud_refined_m3: reconciliation.cloudRefinedM3,
                    reconciliation_delta_m3: reconciliation.deltaM3,
                    reconciliation_delta_pct: reconciliation.deltaPct,
                    peso_t: resolvedWeightT,
                    in_situ_offline: inSituOffline,
                    cloud_refined: cloudRefined,
                    reconciliation,
                    ...symmetricMeshMetrics,
                    ...hardwareTelemetryPatch,
                    ...calibrationAuditPatch,
                    uncertainty_pct:
                        reconciliation.activeSource === 'CLOUD_REFINED'
                            ? cloudUncertaintyPct
                            : inSituOffline.uncertainty_pct,
                    toe_score: cloudToeScore,
                    occluded_volume_pct: cloudOccludedPct,
                    zero_cells_inside: cloudZeroCellsInside,
                    coverage_pct: body.inSituMetrology.coveragePct,
                    depth_mode: body.inSituMetrology.depthMode,
                    ground_slope_deg: cloudGroundSlopeDeg,
                    detected_slope_angle_deg: cloudSlopeAvgDeg,
                    slope_left_deg: cloudSlopeLeftDeg,
                    slope_right_deg: cloudSlopeRightDeg,
                    slope_warning: cloudSlopeWarning,
                    wall_confinement: body.wallConfinement,
                    geometry: {
                        type: visualChoices.geometryType,
                        dimensions: cloudDimensionsM,
                    },
                    updatedAt: now,
                },
                { merge: true }
            );

            // Persistencia simétrica en stockpiles/{id}: si REQUIRES_HITL_REVIEW, NO sobrescribe offline_in_situ_m3
            const assetPatch: Record<string, unknown> = {
                lifecycle_status: lifecycleStatus,
                metrology_grade: cloudMetrologyGrade,
                reconciliation_status: reconciliation.status,
                active_volume_source: reconciliation.activeSource,
                analysis_status:
                    reconciliation.status === 'AUTO_CONCILIATED'
                        ? 'AI_VERIFIED'
                        : 'REQUIRES_HITL_REVIEW',
                offline_in_situ_m3: reconciliation.offlineInSituM3,
                cloud_refined_m3: reconciliation.cloudRefinedM3,
                reconciliation_delta_m3: reconciliation.deltaM3,
                reconciliation_delta_pct: reconciliation.deltaPct,
                volumen_m3: effectiveVolumeM3,
                last_volume_m3: effectiveVolumeM3,
                volumen: effectiveVolumeM3,
                volume_m3: effectiveVolumeM3,
                peso_t: resolvedWeightT,
                ...(resolvedWeightT > 0
                    ? {
                          last_weight_t: resolvedWeightT,
                          weight_t: resolvedWeightT,
                          peso_final_toneladas: resolvedWeightT,
                      }
                    : {}),
                ...symmetricMeshMetrics,
                ...hardwareTelemetryPatch,
                ...calibrationAuditPatch,
                uncertainty_pct:
                    reconciliation.activeSource === 'CLOUD_REFINED'
                        ? cloudUncertaintyPct
                        : inSituOffline.uncertainty_pct,
                toe_score: cloudToeScore,
                occluded_volume_pct: cloudOccludedPct,
                zero_cells_inside: cloudZeroCellsInside,
                coverage_pct: body.inSituMetrology.coveragePct,
                depth_mode: body.inSituMetrology.depthMode,
                ground_slope_deg: cloudGroundSlopeDeg,
                detected_slope_angle_deg: cloudSlopeAvgDeg,
                slope_warning: cloudSlopeWarning,
                last_geometry_type: visualChoices.geometryType,
                geometria: visualChoices.geometryType,
                wall_confinement: body.wallConfinement,
                last_session_id: sessionId,
                updatedAt: now,
            };
            await docRef.set(assetPatch, { merge: true });

            await AuditLedger.record({
                tenantId: docTenantId,
                actorUid: authz.uid,
                actorEmail: authz.emailLower || authz.uid,
                action: 'STOCKPILE_CLOUD_RECONCILIATION',
                module: 'stockpile',
                targetEntity: `${stockpileId}/capture_sessions/${sessionId}`,
                details: {
                    sessionId,
                    measurementId,
                    lifecycleStatus,
                    metrologyGrade: cloudMetrologyGrade,
                    reconciliationStatus: reconciliation.status,
                    activeSource: reconciliation.activeSource,
                    offlineInSituM3: reconciliation.offlineInSituM3,
                    cloudRefinedM3: reconciliation.cloudRefinedM3,
                    deltaM3: reconciliation.deltaM3,
                    deltaPct: reconciliation.deltaPct,
                    tolerancePct: reconciliation.tolerancePct,
                    meshSha256: descriptor.sha256,
                    meshSource,
                    calibration_profile_id: calibrationProfileId,
                    calibration_factor_applied: calibrationFactorApplied,
                    apriltag_scale: aprilTagScaleResult,
                    ...(sfmTelemetry ? { sfm_mvs_telemetry: sfmTelemetry } : {}),
                    ...(sfmPartialDiagnostic ? { partialDiagnostic: sfmPartialDiagnostic } : {}),
                    ...(hitlGateReasons.length > 0
                        ? {
                              hitlGateReasons,
                              hitlGateReason: hitlGateReasons.join(' '),
                          }
                        : {}),
                    rawBundleSha256: body.rawBundleSha256 || null,
                },
                ipAddress: extractClientIp(req),
            }).catch(() => {});

            return res.status(200).json({
                success: true,
                idempotentHit: false,
                sessionId,
                measurementId,
                stockpileId,
                lifecycle_status: lifecycleStatus,
                metrology_grade: cloudMetrologyGrade,
                reconciliation_status: reconciliation.status,
                active_volume_source: reconciliation.activeSource,
                effectiveVolumeM3,
                volumeM3: effectiveVolumeM3,
                offline_in_situ_m3: reconciliation.offlineInSituM3,
                cloud_refined_m3: reconciliation.cloudRefinedM3,
                reconciliation_delta_m3: reconciliation.deltaM3,
                reconciliation_delta_pct: reconciliation.deltaPct,
                weightT: resolvedWeightT,
                in_situ_offline: inSituOffline,
                cloud_refined: cloudRefined,
                reconciliation,
                ...symmetricMeshMetrics,
                ...calibrationAuditPatch,
            });
        } catch (error: any) {
            if (error instanceof SpatialVolumeValidationError) {
                const rejectionCode = error.code || 'INVALID_POINT_CLOUD';
                await persistDiagnosticRejection({
                    rejectionCode,
                    message: error.message,
                    stage: 'SPATIAL_SOLVER',
                    ipAddress: extractClientIp(req),
                });
                return res.status(422).json({
                    error: rejectionCode,
                    rejectionCode,
                    lifecycle_status: 'REJECTED_METROLOGY',
                    metrology_grade: 'REJECTED',
                    reconciliation_status: 'REQUIRES_HITL_REVIEW',
                    message: error.message,
                });
            }
            console.error('[MINREPORT-ACOPIOS] Error en POST capture-sessions:', error);
            return res.status(500).json({ error: 'Error interno procesando sesión de captura V2.' });
        }
    }
);

/**
 * GET /api/geolapp/stockpiles/:id/capture-sessions/:sessionId
 * Consulta auditable de estado, evidencia in-situ y conciliación cloud de una sesión V2.
 */
router.get(
    '/stockpiles/:id/capture-sessions/:sessionId',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
        try {
            const stockpileId = String(req.params.id || '').trim();
            const sessionId = String(req.params.sessionId || '').trim();
            if (
                !stockpileId ||
                !STOCKPILE_ID_REGEX.test(stockpileId) ||
                !sessionId ||
                !STOCKPILE_ID_REGEX.test(sessionId)
            ) {
                return res.status(400).json({ error: 'Identificador de acopio o sesión inválido.' });
            }

            const docRef = db.collection('stockpiles').doc(stockpileId);
            const docSnap = await docRef.get();
            if (!docSnap.exists) {
                return res.status(404).json({ error: 'Acopio no encontrado.' });
            }

            const existingData = (docSnap.data() || {}) as Record<string, any>;
            const docTenantId = String(
                existingData.tenantId || existingData.accountId || ''
            ).trim();
            const authz = await authorizeStockpileTenantMutation(req, docTenantId);
            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            const sessionSnap = await docRef.collection('capture_sessions').doc(sessionId).get();
            if (!sessionSnap.exists) {
                return res.status(404).json({ error: 'Sesión de captura no encontrada.' });
            }

            const sessionData = (sessionSnap.data() || {}) as Record<string, any>;
            if (sessionData.tenantId && sessionData.tenantId !== docTenantId) {
                return res.status(403).json({ error: 'TENANT_ACCESS_DENIED' });
            }

            return res.status(200).json({
                success: true,
                session: sessionData,
            });
        } catch (error) {
            console.error('[MINREPORT-ACOPIOS] Error en GET capture-sessions/:sessionId:', error);
            return res.status(500).json({ error: 'Error consultando sesión de captura V2.' });
        }
    }
);

// ─── SPRINT 3: GROUND-TRUTH REAL, DESVIACIONES, CALIBRACIÓN LOOCV & IA SOBERANA ───

const RecomputeCalibrationBodySchema = z.object({
    tenantId: z.string().trim().max(128).optional(),
    deviceModel: z.string().trim().max(120).optional(),
});

const ActivateCalibrationBodySchema = z.object({
    hitlConfirmation: z.literal('ACTUALIZAR'),
    tenantId: z.string().trim().max(128).optional(),
});

function extractEstimatedFromMeasurementDoc(
    measData: Record<string, any>,
    assetData: Record<string, any>
) {
    const dims = (measData.geometry?.dimensions || {}) as Record<string, unknown>;
    const bbox = (measData.mesh_bounding_box_m || assetData.mesh_bounding_box_m || {}) as Record<
        string,
        unknown
    >;
    const pickPos = (...vals: unknown[]): number | undefined => {
        for (const v of vals) {
            if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
        }
        return undefined;
    };

    const baseLengthM = pickPos(dims.a, dims.d1, dims.baseLengthM, dims.lengthM, bbox.widthX, bbox.lengthM);
    const baseWidthM = pickPos(dims.b, dims.d2, dims.baseWidthM, dims.widthFromWallM, bbox.depthZ, bbox.widthM);
    const heightM = pickPos(dims.h, dims.heightM, dims.heightAtWallM, bbox.heightY, bbox.heightM);
    const diameterM =
        baseLengthM !== undefined && baseWidthM !== undefined
            ? Number(((baseLengthM + baseWidthM) / 2).toFixed(3))
            : baseLengthM ?? baseWidthM;
    const volumeM3 = pickPos(measData.volumen_m3, measData.offline_in_situ_m3, measData.tin_volume_m3);
    const slopeRaw = measData.detected_slope_angle_deg ?? assetData.detected_slope_angle_deg;
    const slopeAngleDeg =
        typeof slopeRaw === 'number' && Number.isFinite(slopeRaw) && slopeRaw >= 0 && slopeRaw <= 90
            ? slopeRaw
            : undefined;
    const footprintAreaM2 = pickPos(measData.footprint_area_m2, assetData.footprint_area_m2);

    return {
        ...(heightM !== undefined ? { heightM } : {}),
        ...(baseLengthM !== undefined ? { baseLengthM } : {}),
        ...(baseWidthM !== undefined ? { baseWidthM } : {}),
        ...(diameterM !== undefined ? { diameterM } : {}),
        ...(volumeM3 !== undefined ? { volumeM3 } : {}),
        ...(slopeAngleDeg !== undefined ? { slopeAngleDeg } : {}),
        ...(footprintAreaM2 !== undefined ? { footprintAreaM2 } : {}),
    };
}

function summarizeGroundTruthRecords(records: ReadonlyArray<GroundTruthRecord>) {
    const count = records.length;
    const alertCount = records.filter((r) => r.deviations.statusBand === 'ALERT').length;
    const deltas: number[] = [];
    for (const r of records) {
        const d =
            r.deviations.deltaVolumePct ??
            r.deviations.deltaHeightPct ??
            r.deviations.deltaDiameterPct ??
            r.deviations.deltaLengthPct ??
            r.deviations.deltaWidthPct;
        if (typeof d === 'number' && Number.isFinite(d)) deltas.push(d);
    }
    if (deltas.length === 0) {
        return { count, mapePct: null, rmsePct: null, biasPct: null, alertCount };
    }
    const mapePct = Number((deltas.reduce((a, b) => a + Math.abs(b), 0) / deltas.length).toFixed(2));
    const rmsePct = Number(
        Math.sqrt(deltas.reduce((a, b) => a + b * b, 0) / deltas.length).toFixed(2)
    );
    const biasPct = Number((deltas.reduce((a, b) => a + b, 0) / deltas.length).toFixed(2));
    return { count, mapePct, rmsePct, biasPct, alertCount };
}

/**
 * POST /api/geolapp/stockpiles/:id/measurements/:measId/ground-truth
 * Registra contraste de medidas reales (Ground-Truth) bajo confirmación HITL `"ACTUALIZAR"`.
 * NUNCA muta `volumen_m3` comercial de la medición; persiste en `stockpile_ground_truth` + `AuditLedger`.
 */
router.post(
    '/stockpiles/:id/measurements/:measId/ground-truth',
    requireAuth,
    mutationRateLimiter,
    async (req: AuthRequest, res: Response) => {
        try {
            const stockpileId = String(req.params.id || '').trim();
            const measId = String(req.params.measId || '').trim();
            if (
                !stockpileId ||
                !STOCKPILE_ID_REGEX.test(stockpileId) ||
                !measId ||
                !STOCKPILE_ID_REGEX.test(measId)
            ) {
                return res.status(400).json({ error: 'Identificador de acopio o medición inválido.' });
            }

            const parsedBody = MeasurementGroundTruthInputSchema.safeParse(req.body || {});
            if (!parsedBody.success) {
                return res.status(400).json({
                    error: 'Payload Ground-Truth inválido o falta confirmación HITL "ACTUALIZAR".',
                    details: parsedBody.error.flatten(),
                });
            }

            const stockpileRef = db.collection('stockpiles').doc(stockpileId);
            const stockpileSnap = await stockpileRef.get();
            if (!stockpileSnap.exists) {
                return res.status(404).json({ error: 'Acopio no encontrado.' });
            }

            const stockpileData = (stockpileSnap.data() || {}) as Record<string, any>;
            const docTenantId = String(
                stockpileData.tenantId || stockpileData.accountId || ''
            ).trim();
            const authz = await authorizeStockpileTenantMutation(req, docTenantId);
            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            const measSnap = await stockpileRef.collection('measurements').doc(measId).get();
            if (!measSnap.exists) {
                return res.status(404).json({ error: 'Medición no encontrada para este acopio.' });
            }

            const measData = (measSnap.data() || {}) as Record<string, any>;
            if (measData.tenantId && measData.tenantId !== docTenantId) {
                return res.status(403).json({ error: 'TENANT_ACCESS_DENIED' });
            }

            const input = parsedBody.data;
            const estimated = extractEstimatedFromMeasurementDoc(measData, stockpileData);
            const deviations = computeDeviationMetrics(estimated, input);
            const now = Date.now();
            const gtDocRef = db.collection('stockpile_ground_truth').doc();

            const isEduSandbox = Boolean(
                stockpileData.isEduSandbox ||
                    measData.isEduSandbox ||
                    docTenantId.toLowerCase().startsWith('edu-') ||
                    (req.user as Record<string, any> | undefined)?.isEduSandbox === true
            );
            const deviceModel = String(
                measData.device_model || stockpileData.device_model || ''
            ).trim();

            const record: GroundTruthRecord = {
                id: gtDocRef.id,
                tenantId: docTenantId,
                assetId: stockpileId,
                ...(typeof stockpileData.name === 'string' && stockpileData.name
                    ? { assetName: stockpileData.name.slice(0, 160) }
                    : {}),
                measurementId: measId,
                ...(deviceModel ? { deviceModel: deviceModel.slice(0, 120) } : {}),
                isEduSandbox,
                referenceMethod: input.referenceMethod,
                ...(input.fieldNotes ? { fieldNotes: input.fieldNotes } : {}),
                estimated,
                real: {
                    ...(input.realHeightM !== undefined ? { realHeightM: input.realHeightM } : {}),
                    ...(input.realBaseLengthM !== undefined
                        ? { realBaseLengthM: input.realBaseLengthM }
                        : {}),
                    ...(input.realBaseWidthM !== undefined
                        ? { realBaseWidthM: input.realBaseWidthM }
                        : {}),
                    ...(input.realDiameterM !== undefined
                        ? { realDiameterM: input.realDiameterM }
                        : {}),
                    ...(input.realVolumeM3 !== undefined
                        ? { realVolumeM3: input.realVolumeM3 }
                        : {}),
                    ...(input.realSlopeAngleDeg !== undefined
                        ? { realSlopeAngleDeg: input.realSlopeAngleDeg }
                        : {}),
                },
                deviations,
                createdAt: now,
                createdBy: authz.uid,
                region: 'southamerica-west1',
            };

            await gtDocRef.set({
                ...record,
                accountId: docTenantId,
            });

            await AuditLedger.record({
                tenantId: docTenantId,
                actorUid: authz.uid,
                actorEmail: authz.emailLower || authz.uid,
                action: 'STOCKPILE_GROUND_TRUTH_RECORDED',
                module: 'stockpile',
                targetEntity: `${stockpileId}/measurements/${measId}`,
                details: {
                    groundTruthId: record.id,
                    referenceMethod: record.referenceMethod,
                    maxAbsDeltaPct: record.deviations.maxAbsDeltaPct,
                    statusBand: record.deviations.statusBand,
                    deltaVolumePct: record.deviations.deltaVolumePct ?? null,
                    deviceModel: record.deviceModel || null,
                    isEduSandbox: record.isEduSandbox,
                },
                ipAddress: extractClientIp(req),
            }).catch(() => {});

            return res.status(201).json({
                success: true,
                record,
            });
        } catch (error) {
            console.error('[MINREPORT-ACOPIOS] Error en POST ground-truth:', error);
            return res.status(500).json({ error: 'Error registrando contraste Ground-Truth.' });
        }
    }
);

/**
 * GET /api/geolapp/ground-truth
 * Lista contrastes de medidas reales del tenant ordenados por `createdAt desc`.
 */
router.get('/ground-truth', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
        const queryTenant =
            typeof req.query?.tenantId === 'string' ? req.query.tenantId : undefined;
        const headerTenant = resolveScopedTenantId(req, queryTenant);
        const authz = await authorizeStockpileTenantMutation(req, headerTenant);
        if (!authz.authorized) {
            return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
        }

        const assetIdFilter =
            typeof req.query?.assetId === 'string' ? req.query.assetId.trim() : '';
        const measurementIdFilter =
            typeof req.query?.measurementId === 'string' ? req.query.measurementId.trim() : '';
        const deviceModelFilter =
            typeof req.query?.deviceModel === 'string'
                ? req.query.deviceModel.trim().toLowerCase()
                : '';

        const snap = await db
            .collection('stockpile_ground_truth')
            .where('tenantId', '==', headerTenant)
            .limit(200)
            .get();

        const records: GroundTruthRecord[] = (snap?.docs || [])
            .map((docSnap) => {
                const d = (typeof docSnap.data === 'function' ? docSnap.data() : {}) || {};
                return {
                    ...(d as GroundTruthRecord),
                    id: String(d.id || docSnap.id),
                    tenantId: String(d.tenantId || headerTenant),
                    region: String(d.region || 'southamerica-west1'),
                };
            })
            .filter((r) => {
                if (r.tenantId !== headerTenant) return false;
                if (assetIdFilter && r.assetId !== assetIdFilter) return false;
                if (measurementIdFilter && r.measurementId !== measurementIdFilter) return false;
                if (
                    deviceModelFilter &&
                    String(r.deviceModel || '')
                        .trim()
                        .toLowerCase() !== deviceModelFilter
                ) {
                    return false;
                }
                return true;
            })
            .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

        return res.status(200).json({
            success: true,
            records,
            summary: summarizeGroundTruthRecords(records),
        });
    } catch (error) {
        console.error('[MINREPORT-ACOPIOS] Error en GET ground-truth:', error);
        return res.status(500).json({ error: 'Error consultando contrastes Ground-Truth.' });
    }
});

/**
 * GET /api/geolapp/calibration-profiles
 * Lista perfiles de calibración LOOCV del tenant (`southamerica-west1`).
 */
router.get('/calibration-profiles', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
        const queryTenant =
            typeof req.query?.tenantId === 'string' ? req.query.tenantId : undefined;
        const headerTenant = resolveScopedTenantId(req, queryTenant);
        const authz = await authorizeStockpileTenantMutation(req, headerTenant);
        if (!authz.authorized) {
            return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
        }

        const snap = await db
            .collection('stockpile_calibration_profiles')
            .where('tenantId', '==', headerTenant)
            .limit(100)
            .get();

        const profiles = (snap?.docs || [])
            .map((docSnap) => {
                const d = (typeof docSnap.data === 'function' ? docSnap.data() : {}) || {};
                return {
                    ...d,
                    profileId: String(d.profileId || docSnap.id),
                    tenantId: String(d.tenantId || headerTenant),
                    region: String(d.region || 'southamerica-west1'),
                };
            })
            .filter((p) => p.tenantId === headerTenant)
            .sort((a: any, b: any) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

        return res.status(200).json({
            success: true,
            profiles,
        });
    } catch (error) {
        console.error('[MINREPORT-ACOPIOS] Error en GET calibration-profiles:', error);
        return res.status(500).json({ error: 'Error consultando perfiles de calibración.' });
    }
});

/**
 * POST /api/geolapp/calibration-profiles/recompute
 * Ejecuta LOOCV determinista + diagnóstico IA soberano (solo ratios anónimos) y guarda perfil `'DRAFT'`.
 */
router.post(
    '/calibration-profiles/recompute',
    requireAuth,
    aiRateLimiter,
    async (req: AuthRequest, res: Response) => {
        try {
            const parsedBody = RecomputeCalibrationBodySchema.safeParse(req.body || {});
            if (!parsedBody.success) {
                return res.status(400).json({
                    error: 'Parámetros inválidos para recomputar calibración LOOCV.',
                    details: parsedBody.error.flatten(),
                });
            }

            const headerTenant = resolveScopedTenantId(req, parsedBody.data.tenantId);
            const authz = await authorizeStockpileTenantMutation(req, headerTenant);
            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            const gtSnap = await db
                .collection('stockpile_ground_truth')
                .where('tenantId', '==', headerTenant)
                .limit(200)
                .get();

            const gtRecords: GroundTruthRecord[] = (gtSnap?.docs || [])
                .map((docSnap) => {
                    const d = (typeof docSnap.data === 'function' ? docSnap.data() : {}) || {};
                    return {
                        ...(d as GroundTruthRecord),
                        id: String(d.id || docSnap.id),
                        tenantId: String(d.tenantId || headerTenant),
                    };
                })
                .filter((r) => r.tenantId === headerTenant);

            const draftProfile = recomputeCalibrationProfileLOOCV(gtRecords, {
                tenantId: headerTenant,
                deviceModel: parsedBody.data.deviceModel,
                includeEduSandbox: false,
            });

            const methodCounts: Partial<Record<GroundTruthReferenceMethod, number>> = {};
            for (const r of gtRecords) {
                if (r.isEduSandbox) continue;
                methodCounts[r.referenceMethod] = (methodCounts[r.referenceMethod] || 0) + 1;
            }

            const aiDiagnosis = await generateSovereignAiCalibrationDiagnosis({
                tenantId: headerTenant,
                deviceModel: draftProfile.deviceModel,
                sampleCount: draftProfile.sampleCount,
                outliersExcluded: draftProfile.outliersExcluded ?? 0,
                volumeScaleFactor: draftProfile.volumeScaleFactor,
                heightScaleFactor: draftProfile.heightScaleFactor,
                baseScaleFactor: draftProfile.baseScaleFactor,
                rawMapePct: draftProfile.loocvMetrics.rawMapePct,
                calibratedMapePct: draftProfile.loocvMetrics.calibratedMapePct,
                rmsePct: draftProfile.loocvMetrics.rmsePct,
                biasPct: draftProfile.loocvMetrics.biasPct,
                improved: draftProfile.loocvMetrics.improved,
                referenceMethodCounts: methodCounts,
            });

            const persistedProfile = {
                ...draftProfile,
                aiDiagnosis,
                accountId: headerTenant,
                createdBy: authz.uid,
            };

            await db
                .collection('stockpile_calibration_profiles')
                .doc(draftProfile.profileId)
                .set(persistedProfile);

            await AuditLedger.record({
                tenantId: headerTenant,
                actorUid: authz.uid,
                actorEmail: authz.emailLower || authz.uid,
                action: 'STOCKPILE_CALIBRATION_PROFILE_RECOMPUTED',
                module: 'stockpile',
                targetEntity: draftProfile.profileId,
                details: {
                    deviceModel: draftProfile.deviceModel,
                    status: 'DRAFT',
                    sampleCount: draftProfile.sampleCount,
                    outliersExcluded: draftProfile.outliersExcluded ?? 0,
                    volumeScaleFactor: draftProfile.volumeScaleFactor,
                    heightScaleFactor: draftProfile.heightScaleFactor,
                    baseScaleFactor: draftProfile.baseScaleFactor,
                    loocvMetrics: draftProfile.loocvMetrics,
                    recommendedAction: aiDiagnosis.recommendedAction,
                },
                ipAddress: extractClientIp(req),
            }).catch(() => {});

            return res.status(201).json({
                success: true,
                profile: persistedProfile,
            });
        } catch (error) {
            if (error instanceof CalibrationInsufficientSamplesError) {
                return res.status(422).json({
                    error: error.code,
                    message: error.message,
                    validCount: error.validCount,
                    requiredCount: error.requiredCount,
                    outliersExcluded: error.outliersExcluded,
                });
            }
            console.error('[MINREPORT-ACOPIOS] Error en POST calibration-profiles/recompute:', error);
            return res.status(500).json({ error: 'Error recomputando perfil de calibración LOOCV.' });
        }
    }
);

/**
 * POST /api/geolapp/calibration-profiles/:profileId/activate
 * Promueve un perfil `'DRAFT'` a `'ACTIVE'` bajo confirmación HITL `'ACTUALIZAR'`
 * y marca cualquier perfil `'ACTIVE'` previo del mismo `(tenantId, deviceModel)` como `'SUPERSEDED'`.
 */
router.post(
    '/calibration-profiles/:profileId/activate',
    requireAuth,
    mutationRateLimiter,
    async (req: AuthRequest, res: Response) => {
        try {
            const profileId = String(req.params.profileId || '').trim();
            if (!profileId || !STOCKPILE_ID_REGEX.test(profileId)) {
                return res.status(400).json({ error: 'Identificador de perfil inválido.' });
            }

            const parsedBody = ActivateCalibrationBodySchema.safeParse(req.body || {});
            if (!parsedBody.success) {
                return res.status(400).json({
                    error: 'Confirmación HITL obligatoria: escriba exactamente "ACTUALIZAR".',
                    details: parsedBody.error.flatten(),
                });
            }

            const profileRef = db.collection('stockpile_calibration_profiles').doc(profileId);
            const profileSnap = await profileRef.get();
            if (!profileSnap.exists) {
                return res.status(404).json({ error: 'Perfil de calibración no encontrado.' });
            }

            const profileData = (profileSnap.data() || {}) as Record<string, any>;
            const docTenantId = String(profileData.tenantId || profileData.accountId || '').trim();
            const authz = await authorizeStockpileTenantMutation(req, docTenantId);
            if (!authz.authorized) {
                return res.status(authz.status).json({ error: authz.error || 'TENANT_ACCESS_DENIED' });
            }

            if (profileData.status === 'SUPERSEDED') {
                return res.status(409).json({
                    error: 'PROFILE_SUPERSEDED',
                    message: 'Un perfil reemplazado (SUPERSEDED) no puede reactivarse.',
                });
            }

            if (profileData.loocvMetrics && profileData.loocvMetrics.improved !== true) {
                return res.status(422).json({
                    error: 'CALIBRATION_NOT_IMPROVED',
                    message:
                        'Guardrail LOOCV: calibratedMapePct debe ser estrictamente menor que rawMapePct para activar.',
                });
            }

            const now = Date.now();
            const prevActiveSnap = await db
                .collection('stockpile_calibration_profiles')
                .where('tenantId', '==', docTenantId)
                .limit(100)
                .get();

            const supersededIds: string[] = [];
            for (const otherDoc of prevActiveSnap?.docs || []) {
                if (otherDoc.id === profileId) continue;
                const od = (typeof otherDoc.data === 'function' ? otherDoc.data() : {}) || {};
                if (
                    od.status === 'ACTIVE' &&
                    String(od.deviceModel || '') === String(profileData.deviceModel || '')
                ) {
                    await otherDoc.ref.set(
                        {
                            status: 'SUPERSEDED',
                            supersededAt: now,
                            supersededByProfileId: profileId,
                        },
                        { merge: true }
                    );
                    supersededIds.push(otherDoc.id);
                }
            }

            const activatedProfile = {
                ...profileData,
                profileId,
                tenantId: docTenantId,
                status: 'ACTIVE' as const,
                activatedAt: now,
                activatedBy: authz.uid,
            };

            await profileRef.set(
                {
                    status: 'ACTIVE',
                    activatedAt: now,
                    activatedBy: authz.uid,
                },
                { merge: true }
            );

            await AuditLedger.record({
                tenantId: docTenantId,
                actorUid: authz.uid,
                actorEmail: authz.emailLower || authz.uid,
                action: 'STOCKPILE_CALIBRATION_PROFILE_ACTIVATED',
                module: 'stockpile',
                targetEntity: profileId,
                details: {
                    deviceModel: profileData.deviceModel || 'ALL_DEVICES',
                    volumeScaleFactor: profileData.volumeScaleFactor,
                    heightScaleFactor: profileData.heightScaleFactor,
                    baseScaleFactor: profileData.baseScaleFactor,
                    loocvMetrics: profileData.loocvMetrics || null,
                    supersededIds,
                },
                ipAddress: extractClientIp(req),
            }).catch(() => {});

            return res.status(200).json({
                success: true,
                profile: activatedProfile,
                supersededIds,
            });
        } catch (error) {
            console.error('[MINREPORT-ACOPIOS] Error en POST calibration-profiles/:id/activate:', error);
            return res.status(500).json({ error: 'Error activando perfil de calibración.' });
        }
    }
);

export default router;
