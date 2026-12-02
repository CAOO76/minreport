import { z } from 'zod';

/**
 * MINREPORT · ACOPIOS — Contratos Soberanos V2 (Backend southamerica-west1)
 * Cumplimiento Ley N° 21.719 (cero PII, residencia exclusiva en Santiago) y CAS SHA-256.
 * Define los 3 ejes ortogonales de estado y el paquete de sesión de captura offline/cloud
 * con normalización interoperable Android (matriz SE3 / cols-rows) <-> Frontend <-> Backend.
 */

export const AcopiosLifecycleStatusSchema = z.enum([
    'CAPTURED_OFFLINE_VALID',
    'SYNCING_RAW_CAS',
    'CLOUD_3D_VERIFIED',
    'REJECTED_METROLOGY',
]);
export type AcopiosLifecycleStatus = z.infer<typeof AcopiosLifecycleStatusSchema>;

export const AcopiosMetrologyGradeSchema = z.enum([
    'VALID_IN_SITU',
    'LOW_CONFIDENCE_RECAPTURE',
    'REJECTED',
]);
export type AcopiosMetrologyGrade = z.infer<typeof AcopiosMetrologyGradeSchema>;

export const AcopiosReconciliationStatusSchema = z.enum([
    'PENDING_CLOUD',
    'AUTO_CONCILIATED',
    'REQUIRES_HITL_REVIEW',
]);
export type AcopiosReconciliationStatus = z.infer<typeof AcopiosReconciliationStatusSchema>;

export const WallConfinementModeSchema = z.enum(['NONE', 'SINGLE_WALL', 'BUNKER_3_WALLS']);
export type WallConfinementMode = z.infer<typeof WallConfinementModeSchema>;

const SAFE_SHA256_REGEX = /^[a-f0-9]{64}$/i;
const SAFE_SESSION_ID_REGEX = /^[A-Za-z0-9._-]{4,128}$/;

export const AprilTagScaleSchema = z.object({
    detected: z.boolean(),
    tagFamily: z.enum(['36h11', '16h5']),
    tagCount: z.number().int().nonnegative(),
    detectedTagIds: z.array(z.number().int().nonnegative()),
    referencePhysicalDistanceM: z.number().finite().nonnegative(),
    reconstructedDistanceM: z.number().finite().nonnegative(),
    scaleFactor: z.number().finite().positive(),
    confidence: z.number().finite().min(0).max(1),
    reprojectionErrorPx: z.number().finite().nonnegative(),
    evidenceKeyframeIndices: z.array(z.number().int().nonnegative()),
});
export type AprilTagScale = z.infer<typeof AprilTagScaleSchema>;

const NonBase64UrlSchema = z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine(
        (val) => !val.toLowerCase().startsWith('data:') && !val.toLowerCase().includes(';base64,'),
        'Prohibido Base64 en URLs CAS; debe ser ruta /api/media/blob/... o HTTPS.'
    );

/**
 * Convierte matriz de rotación 3x3 (row-major `r[0..8]`) a cuaternión unitario `(qx, qy, qz, qw)`
 * mediante el método estable de Shepperd.
 */
export function rotationMatrix3x3ToQuaternion(r: ReadonlyArray<number>): {
    qx: number;
    qy: number;
    qz: number;
    qw: number;
} {
    const m00 = r[0] ?? 1;
    const m01 = r[1] ?? 0;
    const m02 = r[2] ?? 0;
    const m10 = r[3] ?? 0;
    const m11 = r[4] ?? 1;
    const m12 = r[5] ?? 0;
    const m20 = r[6] ?? 0;
    const m21 = r[7] ?? 0;
    const m22 = r[8] ?? 1;

    const trace = m00 + m11 + m22;
    let qx = 0;
    let qy = 0;
    let qz = 0;
    let qw = 1;

    if (trace > 0) {
        const s = Math.sqrt(trace + 1.0) * 2;
        qw = 0.25 * s;
        qx = (m21 - m12) / s;
        qy = (m02 - m20) / s;
        qz = (m10 - m01) / s;
    } else if (m00 > m11 && m00 > m22) {
        const s = Math.sqrt(Math.max(1e-12, 1.0 + m00 - m11 - m22)) * 2;
        qw = (m21 - m12) / s;
        qx = 0.25 * s;
        qy = (m01 + m10) / s;
        qz = (m02 + m20) / s;
    } else if (m11 > m22) {
        const s = Math.sqrt(Math.max(1e-12, 1.0 + m11 - m00 - m22)) * 2;
        qw = (m02 - m20) / s;
        qx = (m01 + m10) / s;
        qy = 0.25 * s;
        qz = (m12 + m21) / s;
    } else {
        const s = Math.sqrt(Math.max(1e-12, 1.0 + m22 - m00 - m11)) * 2;
        qw = (m10 - m01) / s;
        qx = (m02 + m20) / s;
        qy = (m12 + m21) / s;
        qz = 0.25 * s;
    }

    const len = Math.hypot(qx, qy, qz, qw) || 1;
    return {
        qx: Number((qx / len).toFixed(6)),
        qy: Number((qy / len).toFixed(6)),
        qz: Number((qz / len).toFixed(6)),
        qw: Number((qw / len).toFixed(6)),
    };
}

const PoseSE3QuaternionSchema = z.object({
    tx: z.number().finite(),
    ty: z.number().finite(),
    tz: z.number().finite(),
    qx: z.number().finite(),
    qy: z.number().finite(),
    qz: z.number().finite(),
    qw: z.number().finite(),
    r: z.array(z.number().finite()).length(9).optional(),
    t: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]).optional(),
    timestampMs: z.number().finite().nonnegative().optional(),
});

const PoseSE3MatrixSchema = z.object({
    r: z.array(z.number().finite()).length(9),
    t: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
    timestampMs: z.number().finite().nonnegative().optional(),
    timestampNs: z.number().finite().nonnegative().optional(),
});

export const PoseSE3Schema = z
    .union([PoseSE3QuaternionSchema, PoseSE3MatrixSchema])
    .transform((pose) => {
        if ('tx' in pose) {
            return {
                tx: pose.tx,
                ty: pose.ty,
                tz: pose.tz,
                qx: pose.qx,
                qy: pose.qy,
                qz: pose.qz,
                qw: pose.qw,
                ...(pose.r ? { r: pose.r } : {}),
                ...(pose.t ? { t: pose.t } : { t: [pose.tx, pose.ty, pose.tz] as [number, number, number] }),
                ...(pose.timestampMs !== undefined ? { timestampMs: pose.timestampMs } : {}),
            };
        }
        const q = rotationMatrix3x3ToQuaternion(pose.r);
        const tsMs =
            pose.timestampMs !== undefined
                ? pose.timestampMs
                : pose.timestampNs !== undefined
                  ? Math.round(pose.timestampNs / 1e6)
                  : undefined;
        return {
            tx: pose.t[0],
            ty: pose.t[1],
            tz: pose.t[2],
            qx: q.qx,
            qy: q.qy,
            qz: q.qz,
            qw: q.qw,
            r: pose.r,
            t: pose.t,
            ...(tsMs !== undefined ? { timestampMs: tsMs } : {}),
        };
    });
export type PoseSE3 = z.infer<typeof PoseSE3Schema>;

export const CameraIntrinsicsSchema = z
    .object({
        fx: z.number().finite().positive(),
        fy: z.number().finite().positive(),
        cx: z.number().finite().nonnegative(),
        cy: z.number().finite().nonnegative(),
        widthPx: z.number().int().positive().max(16384).optional(),
        heightPx: z.number().int().positive().max(16384).optional(),
        width: z.number().int().positive().max(16384).optional(),
        height: z.number().int().positive().max(16384).optional(),
    })
    .superRefine((v, ctx) => {
        if (v.widthPx === undefined && v.width === undefined) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'intrinsics requiere widthPx o width.',
            });
        }
        if (v.heightPx === undefined && v.height === undefined) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'intrinsics requiere heightPx o height.',
            });
        }
    })
    .transform((v) => {
        const widthPx = (v.widthPx ?? v.width)!;
        const heightPx = (v.heightPx ?? v.height)!;
        return {
            fx: v.fx,
            fy: v.fy,
            cx: v.cx,
            cy: v.cy,
            widthPx,
            heightPx,
            width: widthPx,
            height: heightPx,
        };
    });
export type CameraIntrinsics = z.infer<typeof CameraIntrinsicsSchema>;

export const KeyframeCasEntrySchema = z
    .object({
        index: z.number().int().nonnegative().max(512),
        sha256: z
            .string()
            .regex(SAFE_SHA256_REGEX)
            .transform((val) => val.toLowerCase()),
        phashHex: z
            .string()
            .regex(/^[a-f0-9]{16}$/i)
            .nullable()
            .optional(),
        offlineCasRef: z.string().max(512).nullable().optional(),
        downloadUrl: NonBase64UrlSchema.optional(),
        remoteCasUrl: NonBase64UrlSchema.optional(),
        mimeType: z
            .preprocess(
                (val) => (val === 'image/jpg' ? 'image/jpeg' : val),
                z.enum(['image/webp', 'image/jpeg', 'image/png']).default('image/webp')
            ),
        originalBytes: z.number().int().nonnegative(),
        optimizedBytes: z.number().int().nonnegative(),
        savingsPct: z.number().finite().min(0).max(100),
        blurScore: z.number().finite().nonnegative().nullable().optional(),
        sharpnessScore: z.number().finite().nonnegative().nullable().optional(),
        angleDeg: z.number().finite().min(-360).max(360).nullable().optional(),
        azimuthDeg: z.number().finite().min(-360).max(360).nullable().optional(),
        displayRotationDeg: z.number().finite().min(-360).max(360).nullable().optional(),
        imuPitchDeg: z.number().finite().min(-180).max(180).nullable().optional(),
        pitchDeg: z.number().finite().min(-180).max(180).nullable().optional(),
        timestampNs: z.number().finite().nonnegative().nullable().optional(),
        poseSE3: PoseSE3Schema,
        intrinsics: CameraIntrinsicsSchema,
    })
    .superRefine((v, ctx) => {
        if (!v.downloadUrl && !v.remoteCasUrl) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'keyframe requiere downloadUrl o remoteCasUrl.',
            });
        }
    })
    .transform((v) => {
        const downloadUrl = (v.downloadUrl ?? v.remoteCasUrl)!;
        const resolvedAngleDeg = v.angleDeg ?? v.azimuthDeg ?? undefined;
        const resolvedBlurScore = v.blurScore ?? v.sharpnessScore ?? undefined;
        const resolvedImuPitch = v.imuPitchDeg ?? v.pitchDeg ?? undefined;
        return {
            index: v.index,
            sha256: v.sha256,
            ...(v.phashHex ? { phashHex: v.phashHex.toLowerCase() } : {}),
            ...(v.offlineCasRef ? { offlineCasRef: v.offlineCasRef } : {}),
            downloadUrl,
            remoteCasUrl: downloadUrl,
            mimeType: v.mimeType,
            originalBytes: v.originalBytes,
            optimizedBytes: v.optimizedBytes,
            savingsPct: v.savingsPct,
            ...(resolvedBlurScore !== undefined && resolvedBlurScore !== null
                ? { blurScore: resolvedBlurScore }
                : {}),
            ...(resolvedAngleDeg !== undefined && resolvedAngleDeg !== null
                ? { angleDeg: resolvedAngleDeg }
                : {}),
            ...(v.displayRotationDeg !== undefined && v.displayRotationDeg !== null
                ? { displayRotationDeg: v.displayRotationDeg }
                : {}),
            ...(resolvedImuPitch !== undefined && resolvedImuPitch !== null
                ? { imuPitchDeg: resolvedImuPitch }
                : {}),
            ...(v.timestampNs !== undefined && v.timestampNs !== null
                ? { timestampNs: v.timestampNs }
                : {}),
            poseSE3: v.poseSE3,
            intrinsics: v.intrinsics,
        };
    });
export type KeyframeCasEntry = z.infer<typeof KeyframeCasEntrySchema>;

const WalkRingObjectSchema = z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    z: z.number().finite(),
    fx: z.number().finite().optional(),
    fy: z.number().finite().optional(),
    fz: z.number().finite().optional(),
    floorY: z.number().finite().optional(),
    ts: z.number().finite().nonnegative().optional(),
    timestampMs: z.number().finite().nonnegative().optional(),
});

const WalkRingTuplePoseSchema = z.object({
    t: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
    yawDeg: z.number().finite().optional(),
    floorY: z.number().finite().optional(),
    timestampMs: z.number().finite().nonnegative().optional(),
    timestampNs: z.number().finite().nonnegative().optional(),
});

const WalkRingRawTupleSchema = z.tuple([
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
]);

export const WalkRingPoseSchema = z
    .union([WalkRingObjectSchema, WalkRingTuplePoseSchema, WalkRingRawTupleSchema])
    .transform((entry) => {
        if (Array.isArray(entry)) {
            return { x: entry[0], y: entry[1], z: entry[2] };
        }
        if ('t' in entry) {
            const tsMs =
                entry.timestampMs !== undefined
                    ? entry.timestampMs
                    : entry.timestampNs !== undefined
                      ? Math.round(entry.timestampNs / 1e6)
                      : undefined;
            return {
                x: entry.t[0],
                y: entry.t[1],
                z: entry.t[2],
                ...(entry.floorY !== undefined ? { floorY: entry.floorY } : {}),
                ...(tsMs !== undefined ? { timestampMs: tsMs } : {}),
            };
        }
        const tsMs = entry.timestampMs ?? entry.ts;
        return {
            x: entry.x,
            y: entry.y,
            z: entry.z,
            ...(entry.floorY !== undefined ? { floorY: entry.floorY } : {}),
            ...(tsMs !== undefined ? { timestampMs: tsMs } : {}),
        };
    });
export type WalkRingPose = z.infer<typeof WalkRingPoseSchema>;

export const SpatialPoint3DSchema = z.tuple([
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
]);

export const SpatialTargetAnchorSourceSchema = z.enum([
    'ARCORE_ANCHOR',
    'RAY_HIT',
    'WALK_CENTER',
]);
export type SpatialTargetAnchorSource = z.infer<typeof SpatialTargetAnchorSourceSchema>;

export const SpatialTargetAnchorSchema = z.object({
    x: z.number().finite(),
    y: z.number().finite().optional(),
    z: z.number().finite(),
    source: SpatialTargetAnchorSourceSchema.optional(),
});
export const targetAnchorSchema = SpatialTargetAnchorSchema;
export type SpatialTargetAnchor = z.infer<typeof SpatialTargetAnchorSchema>;

export const InSituMetrologySchema = z
    .object({
        volumeM3: z.number().finite().nonnegative(),
        uncertaintyPct: z.number().finite().min(0).max(100),
        toeScore: z.number().finite().min(0).max(100),
        occludedVolumePct: z.number().finite().min(0).max(100).optional().default(0),
        zeroCellsInside: z.number().int().nonnegative().optional().default(0),
        loopDriftPct: z.number().finite().min(0).max(100).optional().default(0),
        groundSlopeDeg: z.number().finite().min(0).max(90).optional(),
        groundPlane: z
            .object({
                a: z.number().finite().optional().default(0),
                b: z.number().finite().optional().default(0),
                d: z.number().finite().optional().default(0),
                slopeDeg: z.number().finite().min(0).max(90).optional(),
            })
            .optional(),
        planeMismatchDeg: z.number().finite().min(0).max(90).optional().default(0),
        slopeAngleAvgDeg: z.number().finite().min(0).max(90).nullable().optional(),
        slopeAngleLeftDeg: z.number().finite().min(0).max(90).nullable().optional(),
        slopeAngleRightDeg: z.number().finite().min(0).max(90).nullable().optional(),
        dimensionsM: z
            .object({
                a: z.number().finite().nonnegative(),
                b: z.number().finite().nonnegative(),
                h: z.number().finite().nonnegative(),
            })
            .optional(),
        baseLengthM: z.number().finite().nonnegative().optional(),
        baseWidthM: z.number().finite().nonnegative().optional(),
        heightMaxM: z.number().finite().nonnegative().optional(),
        footprintAreaM2: z.number().finite().nonnegative().optional(),
        footprint_area_m2: z.number().finite().nonnegative().optional(),
        visualHullViews: z.number().int().nonnegative().nullable().optional(),
        depthSamplesCount: z.number().int().nonnegative().nullable().optional(),
        sigmaGroundM: z.number().finite().nonnegative().nullable().optional(),
        slopeProfile: z.enum(['NATURAL_REPOSE', 'STEEP_ALERT', 'VERTICAL_STRUCTURE']).nullable().optional(),
        slopeWarning: z.string().max(320).nullable().optional(),
        metrologyGrade: AcopiosMetrologyGradeSchema,
        metrologyReasons: z.array(z.string().trim().max(200)).max(20).optional().default([]),
        coveragePct: z.number().finite().min(0).max(100).optional().default(100),
        sectorsCovered: z.number().int().min(0).max(64).optional().default(8),
        sectorsTotal: z.number().int().min(1).max(64).optional().default(8),
        loopClosed: z.boolean().optional().default(true),
        wallConfinement: WallConfinementModeSchema.optional().default('NONE'),
        depthMode: z.string().trim().max(64).optional().default('KNOWN_POSE_MVS_OFFLINE'),
        hasScaleAnchor: z.boolean().optional().default(false),
        computedAt: z.number().finite().nonnegative().optional(),
        engineVersion: z.string().trim().min(1).max(64).optional().default('acopios-offline-v2'),
        targetAnchor: SpatialTargetAnchorSchema.nullable().optional(),
        calibrationId: z.string().trim().max(128).nullable().optional(),
        calibrationScaleFactor: z.number().finite().min(0.75).max(1.25).nullable().optional(),
        aprilTagScale: AprilTagScaleSchema.nullable().optional(),
        calibrationProfileId: z.string().trim().max(128).nullable().optional(),
        calibrationFactorApplied: z.number().finite().min(0.75).max(1.25).nullable().optional(),
    })
    .transform((m) => {
        const a = m.dimensionsM?.a ?? m.baseLengthM ?? 0;
        const b = m.dimensionsM?.b ?? m.baseWidthM ?? 0;
        const h = m.dimensionsM?.h ?? m.heightMaxM ?? 0;
        const computedSlopeFromPlane =
            m.groundPlane?.slopeDeg !== undefined
                ? m.groundPlane.slopeDeg
                : m.groundPlane
                  ? Number(
                        (
                            (Math.atan(Math.hypot(m.groundPlane.a, m.groundPlane.b)) * 180) /
                            Math.PI
                        ).toFixed(2)
                    )
                  : 0;
        const groundSlopeDeg = m.groundSlopeDeg ?? computedSlopeFromPlane;
        return {
            volumeM3: m.volumeM3,
            uncertaintyPct: m.uncertaintyPct,
            toeScore: m.toeScore,
            occludedVolumePct: m.occludedVolumePct,
            zeroCellsInside: m.zeroCellsInside,
            loopDriftPct: m.loopDriftPct,
            groundSlopeDeg,
            planeMismatchDeg: m.planeMismatchDeg,
            slopeAngleAvgDeg: m.slopeAngleAvgDeg ?? null,
            slopeAngleLeftDeg: m.slopeAngleLeftDeg ?? null,
            slopeAngleRightDeg: m.slopeAngleRightDeg ?? null,
            dimensionsM: { a, b, h },
            footprintAreaM2: m.footprintAreaM2 ?? m.footprint_area_m2,
            footprint_area_m2: m.footprint_area_m2 ?? m.footprintAreaM2,
            ...(m.visualHullViews !== undefined && m.visualHullViews !== null
                ? { visualHullViews: m.visualHullViews }
                : {}),
            ...(m.depthSamplesCount !== undefined && m.depthSamplesCount !== null
                ? { depthSamplesCount: m.depthSamplesCount }
                : {}),
            ...(m.sigmaGroundM !== undefined && m.sigmaGroundM !== null
                ? { sigmaGroundM: m.sigmaGroundM }
                : {}),
            ...(m.slopeProfile !== undefined && m.slopeProfile !== null
                ? { slopeProfile: m.slopeProfile }
                : {}),
            ...(m.slopeWarning !== undefined ? { slopeWarning: m.slopeWarning } : {}),
            metrologyGrade: m.metrologyGrade,
            metrologyReasons: m.metrologyReasons,
            coveragePct: m.coveragePct,
            sectorsCovered: m.sectorsCovered,
            sectorsTotal: m.sectorsTotal,
            loopClosed: m.loopClosed,
            wallConfinement: m.wallConfinement,
            depthMode: m.depthMode,
            hasScaleAnchor: m.hasScaleAnchor,
            computedAt: m.computedAt ?? Date.now(),
            engineVersion: m.engineVersion,
            ...(m.targetAnchor !== undefined ? { targetAnchor: m.targetAnchor } : {}),
            ...(m.calibrationId ? { calibrationId: m.calibrationId } : {}),
            ...(typeof m.calibrationScaleFactor === 'number'
                ? { calibrationScaleFactor: m.calibrationScaleFactor }
                : {}),
            ...(m.aprilTagScale !== undefined ? { aprilTagScale: m.aprilTagScale } : {}),
            ...(m.calibrationProfileId !== undefined
                ? { calibrationProfileId: m.calibrationProfileId }
                : {}),
            ...(m.calibrationFactorApplied !== undefined
                ? { calibrationFactorApplied: m.calibrationFactorApplied }
                : {}),
        };
    });
export type InSituMetrology = z.infer<typeof InSituMetrologySchema>;

export const LocalPreviewMeshSchema = z
    .object({
        format: z.enum(['dem_grid_v1', 'dem_grid_v2']).optional().default('dem_grid_v1'),
        originX: z.number().finite(),
        originZ: z.number().finite(),
        cellSizeM: z.number().finite().positive().max(5),
        nx: z.number().int().min(2).max(128).optional(),
        nz: z.number().int().min(2).max(128).optional(),
        cols: z.number().int().min(2).max(128).optional(),
        rows: z.number().int().min(2).max(128).optional(),
        heightsM: z.array(z.number().finite().nonnegative()).min(4).max(16384),
        rgbB64: z
            .string()
            .max(120_000)
            .refine(
                (v) => !v.toLowerCase().startsWith('data:'),
                'Prohibido prefijo data: en rgbB64; debe ser Base64 crudo de nx*nz*3 bytes.'
            )
            .nullable()
            .optional(),
        interpolatedMask: z.array(z.number().int().min(0).max(1)).max(16384).nullable().optional(),
        observedMask: z.array(z.number().int().min(0).max(1)).max(16384).nullable().optional(),
        confidenceMask: z.array(z.number().int().min(0).max(2)).max(16384).nullable().optional(),
        observationCount: z.array(z.number().int().nonnegative()).max(16384).nullable().optional(),
        slopeDegGrid: z.array(z.number().finite().nonnegative()).max(16384).nullable().optional(),
        groundPlane: z
            .object({
                a: z.number().finite(),
                b: z.number().finite(),
                d: z.number().finite(),
            })
            .nullable()
            .optional(),
        groundSlopeDeg: z.number().finite().min(0).max(90).nullable().optional(),
        byteLength: z.number().int().nonnegative().nullable().optional(),
    })
    .superRefine((grid, ctx) => {
        const nx = grid.nx ?? grid.cols;
        const nz = grid.nz ?? grid.rows;
        if (nx === undefined || nz === undefined) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'localPreviewMesh requiere (nx, nz) o (cols, rows).',
            });
            return;
        }
        const expected = nx * nz;
        if (grid.heightsM.length !== expected) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `heightsM.length (${grid.heightsM.length}) debe igualar nx*nz (${expected}).`,
            });
        }
    })
    .transform((grid) => {
        const nx = (grid.nx ?? grid.cols)!;
        const nz = (grid.nz ?? grid.rows)!;
        const interpolatedMask =
            grid.interpolatedMask ??
            (grid.confidenceMask
                ? grid.confidenceMask.map((c) => (c === 1 ? 1 : 0))
                : grid.observedMask
                  ? grid.observedMask.map((obs, idx) =>
                        obs === 0 && (grid.heightsM[idx] ?? 0) > 0.02 ? 1 : 0
                    )
                  : undefined);
        const observationCount =
            grid.observationCount ??
            (grid.confidenceMask
                ? grid.confidenceMask.map((c) => (c === 2 ? 2 : c === 1 ? 0 : 0))
                : grid.observedMask
                  ? grid.observedMask.map((obs) => (obs === 1 ? 2 : 0))
                  : undefined);
        const fallbackTanA =
            typeof grid.groundSlopeDeg === 'number' && grid.groundSlopeDeg > 0
                ? Number(Math.tan((grid.groundSlopeDeg * Math.PI) / 180).toFixed(6))
                : 0;
        const groundPlane = grid.groundPlane ?? { a: fallbackTanA, b: 0, d: 0 };

        return {
            format: grid.format ?? ('dem_grid_v1' as const),
            originX: grid.originX,
            originZ: grid.originZ,
            cellSizeM: grid.cellSizeM,
            nx,
            nz,
            heightsM: grid.heightsM,
            ...(typeof grid.rgbB64 === 'string' && grid.rgbB64.length > 0
                ? { rgbB64: grid.rgbB64 }
                : {}),
            ...(interpolatedMask ? { interpolatedMask } : {}),
            ...(observationCount ? { observationCount } : {}),
            ...(grid.slopeDegGrid ? { slopeDegGrid: grid.slopeDegGrid } : {}),
            groundPlane,
            ...(typeof grid.byteLength === 'number' ? { byteLength: grid.byteLength } : {}),
        };
    });
export type LocalPreviewMesh = z.infer<typeof LocalPreviewMeshSchema>;

const RawSpatialBundleAliasSchema = z.object({
    sha256: z.string().regex(SAFE_SHA256_REGEX).optional(),
    downloadUrl: NonBase64UrlSchema.optional(),
    remoteCasUrl: NonBase64UrlSchema.optional(),
    originalBytes: z.number().int().nonnegative().optional(),
    optimizedBytes: z.number().int().nonnegative().optional(),
    savingsPct: z.number().finite().min(0).max(100).optional(),
});

export const CaptureSessionPackageV2Schema = z
    .object({
        schemaVersion: z.literal('2.0').optional().default('2.0'),
        sessionId: z.string().trim().regex(SAFE_SESSION_ID_REGEX),
        measurementId: z.string().trim().regex(SAFE_SESSION_ID_REGEX).optional(),
        tenantId: z.string().trim().max(128).nullable().optional(),
        deviceModel: z.string().trim().max(120).nullable().optional(),
        device_model: z.string().trim().max(120).nullable().optional(),
        calibrationId: z.string().trim().max(128).nullable().optional(),
        calibration_id: z.string().trim().max(128).nullable().optional(),
        scannerEngineVersion: z.string().trim().max(64).nullable().optional(),
        scanner_engine_version: z.string().trim().max(64).nullable().optional(),
        rawBundleSha256: z.string().regex(SAFE_SHA256_REGEX).nullable().optional(),
        rawBundleUrl: NonBase64UrlSchema.nullable().optional(),
        rawBundleOriginalBytes: z.number().int().nonnegative().nullable().optional(),
        rawBundleOptimizedBytes: z.number().int().nonnegative().nullable().optional(),
        rawBundleSavingsPct: z.number().finite().min(0).max(100).nullable().optional(),
        rawSpatialBundle: RawSpatialBundleAliasSchema.nullable().optional(),
        capturedAt: z.number().finite().nonnegative(),
        locale: z.enum(['es', 'en', 'pt']).optional().default('es'),
        keyframes: z.array(KeyframeCasEntrySchema).max(72).optional().default([]),
        walkRing: z.array(WalkRingPoseSchema).max(4096).nullable().optional(),
        walkRingPoses: z.array(WalkRingPoseSchema).max(4096).nullable().optional(),
        pointsM: z.array(SpatialPoint3DSchema).max(25000).nullable().optional(),
        groundSamplesM: z.array(SpatialPoint3DSchema).max(8000).nullable().optional(),
        anchorCenter: z
            .object({
                x: z.number().finite(),
                y: z.number().finite(),
                z: z.number().finite(),
            })
            .nullable()
            .optional(),
        targetAnchor: SpatialTargetAnchorSchema.nullable().optional(),
        roiRadiusM: z.number().finite().positive().max(150).nullable().optional(),
        targetConstraint: z
            .object({
                anchorXZ: z.tuple([z.number().finite(), z.number().finite()]).optional(),
                radiusM: z.number().finite().positive().max(200).optional(),
                polygonXZ: z.array(z.tuple([z.number().finite(), z.number().finite()])).max(256).optional(),
                padReferenceY: z.number().finite().optional(),
            })
            .nullable()
            .optional(),
        visualHullViews: z.number().int().nonnegative().nullable().optional(),
        footprint_area_m2: z.number().finite().nonnegative().nullable().optional(),
        calibrationScaleFactor: z.number().finite().min(0.75).max(1.25).nullable().optional(),
        calibration_scale_factor: z.number().finite().min(0.75).max(1.25).nullable().optional(),
        aprilTagScale: AprilTagScaleSchema.nullable().optional(),
        apriltag_scale: AprilTagScaleSchema.nullable().optional(),
        calibrationProfileId: z.string().trim().max(128).nullable().optional(),
        calibration_profile_id: z.string().trim().max(128).nullable().optional(),
        calibrationFactorApplied: z.number().finite().min(0.75).max(1.25).nullable().optional(),
        calibration_factor_applied: z.number().finite().min(0.75).max(1.25).nullable().optional(),
        wallConfinement: WallConfinementModeSchema.optional().default('NONE'),
        inSituMetrology: InSituMetrologySchema,
        localPreviewMesh: LocalPreviewMeshSchema.nullable().optional(),
        primaryPhotoUrl: NonBase64UrlSchema.nullable().optional(),
        primaryPhotoSha256: z.string().regex(SAFE_SHA256_REGEX).nullable().optional(),
        primaryImageBase64: z.string().min(8).max(4_000_000).nullable().optional(),
        primaryImageMimeType: z.enum(['image/webp', 'image/jpeg', 'image/png']).nullable().optional(),
    })
    .transform((pkg) => {
        const rawWalkRing =
            pkg.walkRing && pkg.walkRing.length > 0
                ? pkg.walkRing
                : pkg.walkRingPoses ?? [];
        const walkRing =
            rawWalkRing.length > 2048
                ? Array.from({ length: 2048 }, (_, i) =>
                      rawWalkRing[
                          Math.min(
                              rawWalkRing.length - 1,
                              Math.round((i * (rawWalkRing.length - 1)) / 2047)
                          )
                      ]
                  )
                : rawWalkRing;
        const rawSpatialBundle = pkg.rawSpatialBundle ?? undefined;
        const localPreviewMesh = pkg.localPreviewMesh ?? undefined;
        const rawBundleSha256 = (pkg.rawBundleSha256 ?? rawSpatialBundle?.sha256)?.toLowerCase();
        const rawBundleUrl =
            pkg.rawBundleUrl ??
            rawSpatialBundle?.downloadUrl ??
            rawSpatialBundle?.remoteCasUrl;
        const rawBundleOriginalBytes =
            pkg.rawBundleOriginalBytes ?? rawSpatialBundle?.originalBytes ?? undefined;
        const rawBundleOptimizedBytes =
            pkg.rawBundleOptimizedBytes ?? rawSpatialBundle?.optimizedBytes ?? undefined;
        const rawBundleSavingsPct =
            pkg.rawBundleSavingsPct ?? rawSpatialBundle?.savingsPct ?? undefined;

        const deviceModel = (pkg.deviceModel ?? pkg.device_model) ?? undefined;
        const calibrationId = (pkg.calibrationId ?? pkg.calibration_id) ?? undefined;
        const calibrationScaleFactor =
            (pkg.calibrationScaleFactor ?? pkg.calibration_scale_factor) ?? undefined;
        const scannerEngineVersion =
            (pkg.scannerEngineVersion ?? pkg.scanner_engine_version) ?? undefined;
        const aprilTagScale = pkg.aprilTagScale ?? pkg.apriltag_scale ?? undefined;
        const calibrationProfileId =
            (pkg.calibrationProfileId ?? pkg.calibration_profile_id) ?? undefined;
        const calibrationFactorApplied =
            (pkg.calibrationFactorApplied ?? pkg.calibration_factor_applied) ?? undefined;

        return {
            schemaVersion: pkg.schemaVersion,
            sessionId: pkg.sessionId,
            measurementId: pkg.measurementId,
            tenantId: pkg.tenantId ?? undefined,
            deviceModel,
            calibrationId,
            scannerEngineVersion,
            rawBundleSha256,
            rawBundleUrl,
            rawBundleOriginalBytes,
            rawBundleOptimizedBytes,
            rawBundleSavingsPct,
            capturedAt: pkg.capturedAt,
            locale: pkg.locale,
            keyframes: pkg.keyframes,
            walkRing,
            pointsM: pkg.pointsM ?? undefined,
            groundSamplesM: pkg.groundSamplesM ?? undefined,
            anchorCenter: pkg.anchorCenter,
            ...(pkg.targetAnchor !== undefined ? { targetAnchor: pkg.targetAnchor } : {}),
            roiRadiusM: pkg.roiRadiusM ?? undefined,
            targetConstraint: pkg.targetConstraint ?? undefined,
            visualHullViews: pkg.visualHullViews ?? pkg.inSituMetrology.visualHullViews,
            footprint_area_m2: pkg.footprint_area_m2 ?? pkg.inSituMetrology.footprintAreaM2,
            calibrationScaleFactor,
            ...(aprilTagScale !== undefined ? { aprilTagScale } : {}),
            ...(calibrationProfileId !== undefined ? { calibrationProfileId } : {}),
            ...(calibrationFactorApplied !== undefined ? { calibrationFactorApplied } : {}),
            wallConfinement: pkg.wallConfinement,
            inSituMetrology: pkg.inSituMetrology,
            localPreviewMesh,
            primaryPhotoUrl: pkg.primaryPhotoUrl ?? undefined,
            primaryPhotoSha256: pkg.primaryPhotoSha256?.toLowerCase() ?? undefined,
            primaryImageBase64: pkg.primaryImageBase64 ?? undefined,
            primaryImageMimeType: pkg.primaryImageMimeType ?? undefined,
        };
    });
export type CaptureSessionPackageV2 = z.infer<typeof CaptureSessionPackageV2Schema>;

export const CloudRefinedMetrologySchema = z.object({
    volumeM3: z.number().finite().nonnegative(),
    tinVolumeM3: z.number().finite().nonnegative(),
    uncertaintyPct: z.number().finite().min(0).max(100),
    toeScore: z.number().finite().min(0).max(100),
    occludedVolumePct: z.number().finite().min(0).max(100),
    zeroCellsInside: z.number().int().nonnegative(),
    groundSlopeDeg: z.number().finite().min(0).max(90),
    slopeAngleAvgDeg: z.number().finite().min(0).max(90).nullable(),
    dimensionsM: z.object({
        a: z.number().finite().nonnegative(),
        b: z.number().finite().nonnegative(),
        h: z.number().finite().nonnegative(),
    }),
    footprintAreaM2: z.number().finite().nonnegative().optional(),
    footprint_area_m2: z.number().finite().nonnegative().optional(),
    meshUrl: NonBase64UrlSchema,
    meshSha256: z.string().regex(SAFE_SHA256_REGEX),
    meshSource: z.string().trim().min(1).max(80),
    aprilTagScale: AprilTagScaleSchema.nullable().optional(),
    calibrationProfileId: z.string().trim().max(128).nullable().optional(),
    calibrationFactorApplied: z.number().finite().min(0.75).max(1.25).nullable().optional(),
    computedAt: z.number().finite().nonnegative(),
    engineVersion: z.string().trim().min(1).max(64),
});
export type CloudRefinedMetrology = z.infer<typeof CloudRefinedMetrologySchema>;

export const ReconciliationRecordSchema = z.object({
    offlineInSituM3: z.number().finite().nonnegative(),
    cloudRefinedM3: z.number().finite().nonnegative(),
    deltaM3: z.number().finite(),
    deltaPct: z.number().finite(),
    tolerancePct: z.number().finite().positive(),
    withinTolerance: z.boolean(),
    status: AcopiosReconciliationStatusSchema,
    activeSource: z.enum(['IN_SITU_OFFLINE', 'CLOUD_REFINED']),
    evaluatedAt: z.number().finite().nonnegative(),
});
export type ReconciliationRecord = z.infer<typeof ReconciliationRecordSchema>;

/**
 * Evalúa determinísticamente la conciliación entre volumen offline in-situ y refinamiento cloud.
 * Regla soberana:
 * - Si |delta_pct| <= max(8%, inSituUncertaintyPct) => AUTO_CONCILIATED (promociona cloud_refined sin perder in_situ_offline).
 * - Si supera la banda => REQUIRES_HITL_REVIEW (conserva offline_in_situ_m3 como activo hasta confirmación "ACTUALIZAR").
 */
export function evaluateStockpileReconciliation(params: {
    offlineInSituM3: number;
    inSituUncertaintyPct: number;
    cloudRefinedM3: number;
    evaluatedAt?: number;
}): ReconciliationRecord {
    const offline = Number.isFinite(params.offlineInSituM3) ? Math.max(0, params.offlineInSituM3) : 0;
    const cloud = Number.isFinite(params.cloudRefinedM3) ? Math.max(0, params.cloudRefinedM3) : 0;
    const unc = Number.isFinite(params.inSituUncertaintyPct)
        ? Math.max(0, params.inSituUncertaintyPct)
        : 8;

    const tolerancePct = Number(Math.max(8, unc).toFixed(2));
    const deltaM3 = Number((cloud - offline).toFixed(2));
    const deltaPct =
        offline > 0
            ? Number((((cloud - offline) / offline) * 100).toFixed(2))
            : cloud > 0
              ? 100
              : 0;
    const withinTolerance = Math.abs(deltaPct) <= tolerancePct;

    return {
        offlineInSituM3: Number(offline.toFixed(2)),
        cloudRefinedM3: Number(cloud.toFixed(2)),
        deltaM3,
        deltaPct,
        tolerancePct,
        withinTolerance,
        status: withinTolerance ? 'AUTO_CONCILIATED' : 'REQUIRES_HITL_REVIEW',
        activeSource: withinTolerance ? 'CLOUD_REFINED' : 'IN_SITU_OFFLINE',
        evaluatedAt: params.evaluatedAt ?? Date.now(),
    };
}

// ─── SPRINT 3: GROUND-TRUTH REAL, DESVIACIONES, CALIBRACIÓN LOOCV & IA SOBERANA ───

export const GroundTruthReferenceMethodSchema = z.enum([
    'TAPE_MEASURE',
    'LASER_DISTOMETER',
    'TOTAL_STATION',
    'DRONE_LIDAR',
    'SCALE_TRUCK',
    'KNOWN_GEOMETRY',
]);
export type GroundTruthReferenceMethod = z.infer<typeof GroundTruthReferenceMethodSchema>;

export const MeasurementGroundTruthInputSchema = z
    .object({
        hitlConfirmation: z.literal('ACTUALIZAR'),
        realHeightM: z.number().finite().positive().max(500).optional(),
        realBaseLengthM: z.number().finite().positive().max(2000).optional(),
        realBaseWidthM: z.number().finite().positive().max(2000).optional(),
        realDiameterM: z.number().finite().positive().max(2000).optional(),
        realVolumeM3: z.number().finite().positive().max(50_000_000).optional(),
        realSlopeAngleDeg: z.number().finite().min(0).max(90).optional(),
        referenceMethod: GroundTruthReferenceMethodSchema,
        fieldNotes: z.string().trim().max(300).optional(),
    })
    .refine(
        (v) =>
            v.realHeightM !== undefined ||
            v.realBaseLengthM !== undefined ||
            v.realBaseWidthM !== undefined ||
            v.realDiameterM !== undefined ||
            v.realVolumeM3 !== undefined ||
            v.realSlopeAngleDeg !== undefined,
        {
            message:
                'Debe ingresar al menos una medida real (H, L, A, Ø, V o α) para registrar contraste.',
        }
    );
export type MeasurementGroundTruthInput = z.infer<typeof MeasurementGroundTruthInputSchema>;

export const MeasurementDeviationMetricsSchema = z.object({
    deltaHeightPct: z.number().finite().optional(),
    deltaLengthPct: z.number().finite().optional(),
    deltaWidthPct: z.number().finite().optional(),
    deltaDiameterPct: z.number().finite().optional(),
    deltaVolumePct: z.number().finite().optional(),
    deltaSlopeDeg: z.number().finite().optional(),
    maxAbsDeltaPct: z.number().finite().nonnegative(),
    statusBand: z.enum(['OPTIMAL', 'ALERT']),
});
export type MeasurementDeviationMetrics = z.infer<typeof MeasurementDeviationMetricsSchema>;

export const GroundTruthEstimatedSnapshotSchema = z.object({
    heightM: z.number().finite().nonnegative().optional(),
    baseLengthM: z.number().finite().nonnegative().optional(),
    baseWidthM: z.number().finite().nonnegative().optional(),
    diameterM: z.number().finite().nonnegative().optional(),
    volumeM3: z.number().finite().nonnegative().optional(),
    slopeAngleDeg: z.number().finite().min(0).max(90).optional(),
    footprintAreaM2: z.number().finite().nonnegative().optional(),
});
export type GroundTruthEstimatedSnapshot = z.infer<typeof GroundTruthEstimatedSnapshotSchema>;

export const GroundTruthRecordSchema = z.object({
    id: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    assetId: z.string().trim().min(1).max(128),
    assetName: z.string().trim().max(160).optional(),
    measurementId: z.string().trim().min(1).max(128),
    deviceModel: z.string().trim().max(120).optional(),
    isEduSandbox: z.boolean().optional().default(false),
    referenceMethod: GroundTruthReferenceMethodSchema,
    fieldNotes: z.string().trim().max(300).optional(),
    estimated: GroundTruthEstimatedSnapshotSchema,
    real: z.object({
        realHeightM: z.number().finite().positive().optional(),
        realBaseLengthM: z.number().finite().positive().optional(),
        realBaseWidthM: z.number().finite().positive().optional(),
        realDiameterM: z.number().finite().positive().optional(),
        realVolumeM3: z.number().finite().positive().optional(),
        realSlopeAngleDeg: z.number().finite().min(0).max(90).optional(),
    }),
    deviations: MeasurementDeviationMetricsSchema,
    createdAt: z.number().finite().nonnegative(),
    createdBy: z.string().trim().max(128).optional(),
    region: z.string().trim().max(64).optional().default('southamerica-west1'),
});
export type GroundTruthRecord = z.infer<typeof GroundTruthRecordSchema>;

export const CalibrationAiDiagnosisSchema = z.object({
    summary: z.string().trim().min(1).max(600),
    rootCauses: z.array(z.string().trim().min(1).max(240)).max(6),
    recommendedAction: z.enum([
        'ACTIVATE_PROFILE',
        'COLLECT_MORE_SAMPLES',
        'RECALIBRATE_DEVICE',
        'REVIEW_CAPTURE_PROTOCOL',
    ]),
    modelUsed: z.string().trim().min(1).max(120),
    generatedAt: z.number().finite().nonnegative(),
    deterministicFallback: z.boolean().optional(),
});
export type CalibrationAiDiagnosis = z.infer<typeof CalibrationAiDiagnosisSchema>;

export const CalibrationProfileSchema = z.object({
    profileId: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    deviceModel: z.string().trim().min(1).max(120),
    status: z.enum(['DRAFT', 'ACTIVE', 'APPROVED', 'SUPERSEDED']),
    sampleCount: z.number().int().nonnegative(),
    outliersExcluded: z.number().int().nonnegative().optional().default(0),
    volumeScaleFactor: z.number().finite().min(0.75).max(1.25),
    heightScaleFactor: z.number().finite().min(0.8).max(1.2),
    baseScaleFactor: z.number().finite().min(0.8).max(1.2),
    loocvMetrics: z.object({
        rawMapePct: z.number().finite().nonnegative(),
        calibratedMapePct: z.number().finite().nonnegative(),
        rmsePct: z.number().finite().nonnegative(),
        biasPct: z.number().finite(),
        improved: z.boolean(),
    }),
    aiDiagnosis: CalibrationAiDiagnosisSchema.optional(),
    createdAt: z.number().finite().nonnegative().optional(),
    activatedAt: z.number().finite().nonnegative().nullable().optional(),
    activatedBy: z.string().trim().max(128).nullable().optional(),
    region: z.string().trim().max(64).optional().default('southamerica-west1'),
});
export type CalibrationProfile = z.infer<typeof CalibrationProfileSchema>;
