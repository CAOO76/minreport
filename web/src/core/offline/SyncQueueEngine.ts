/**
 * MINREPORT - MOTOR DE COLA DE SINCRONIZACION TRANSACCIONAL MULTI-TENANT (Capa 3 / EDGE-OPTIMIZER)
 * Valida aislamiento estricto por tenantId, refresca credenciales offline vía Refresh Token,
 * ejecuta drenado priorizado en 2 etapas (1º CAS Binarios -> Reescritura offline-cas:// -> 2º Firestore/IA)
 * y reintenta con retroceso exponencial + jitter en entornos subterráneos y rajo abierto.
 */

import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';
import { doc, setDoc } from 'firebase/firestore';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { z } from 'zod';
import { auth, db, storage as firebaseStorage } from '../../config/firebase';
import { CreateGeoReportStampBodySchema } from '../../contracts/geo.contracts';
import {
    normalizeUnifiedBoundingBox,
    normalizeWalkRingPoseToXyz,
    type CaptureSessionPackageV2,
} from '../../contracts/acopios.contracts';
import { getApiUrl } from '../../utils/network';
import { coreAuthFetch } from '../network/coreAuthFetch';
import { localCasFilesystem } from './LocalCasFilesystemService';
import { offlineStorage, FleetInspectionRecord, StockpileSurveyRecord } from './OfflineStorage';

export type SyncTaskType =
    | 'FLEET_INSPECTION'
    | 'TENANT_ASSET'
    | 'MINING_SITE_PROFILE'
    | 'STOCKPILE_SURVEY'
    | 'STOCKPILE_MEASUREMENT'
    | 'DEVICE_CALIBRATION'
    | 'OPERMAQ_API_MUTATION'
    | 'SUPPLY_PURCHASE_RECEIPT'
    | 'SUPPLY_API_MUTATION'
    | 'CAS_MEDIA_UPLOAD'
    | 'GEO_REPORT_STAMP'
    | 'GEOLAPP_SPATIAL_ANALYZE'
    | 'CAPTURE_SESSION_UPLOAD';

export interface CasMediaSyncPayload {
    sha256: string;
    module?: 'supply' | 'stockpile' | 'opermaq' | 'core';
    scope?: 'GLOBAL_OEM' | 'TENANT_PRIVATE' | 'SYMBOLOGY_MASTER';
    profile?: string;
    tenantId?: string;
    filename?: string;
}

export interface OpermaqApiMutationPayload {
    endpoint: string;
    method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body: unknown;
    tenantId?: string;
    eventName?: string;
}

export interface SupplyApiMutationPayload {
    endpoint: string;
    method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body: unknown;
    tenantId?: string;
    eventName?: string;
}

export interface SupplyPurchaseReceiptSyncPayload {
    endpoint?: string;
    method?: 'POST' | 'PUT' | 'PATCH';
    body: Record<string, unknown>;
    tenantId?: string;
    siteId?: string;
    sha256?: string;
    eventName?: string;
}

export interface CaptureSessionSyncPayload {
    sessionId: string;
    assetId: string;
    measurementId: string;
    tenantId?: string;
    locale?: 'es' | 'en' | 'pt';
}

export interface GeolappSpatialSyncPayload {
    assetId: string;
    measurementId?: string;
    tenantId?: string;
    sha256?: string;
    extraSha256s?: string[];
    photoUrl?: string;
    spatialPayloadSha256: string;
    locale?: 'es' | 'en' | 'pt';
}

export interface SyncTask<T = any> {
    id: string;
    type: SyncTaskType;
    payload: T;
    timestamp: string;
    attempts: number;
    status: 'PENDING' | 'SYNCING' | 'FAILED' | 'DEAD_LETTER' | 'COMPLETED';
    lastError?: string;
    httpStatus?: number;
    deadLetterAt?: string;
}

const NON_RETRYABLE_HTTP_STATUSES = new Set([400, 403, 404, 409, 422]);

export class NonRetryableSyncError extends Error {
    public readonly httpStatus: number;
    public readonly isDeadLetter = true;

    constructor(httpStatus: number, message: string) {
        super(message);
        this.name = 'NonRetryableSyncError';
        this.httpStatus = httpStatus;
    }
}

function extractNonRetryableHttpStatus(err: unknown): number | null {
    if (err instanceof NonRetryableSyncError) {
        return err.httpStatus;
    }
    const candidate = Number((err as any)?.httpStatus);
    if (Number.isInteger(candidate) && NON_RETRYABLE_HTTP_STATUSES.has(candidate)) {
        return candidate;
    }
    return null;
}

function resolveCasMediaExtension(
    mimeType?: string,
    filename?: string,
    profile?: string
): string {
    const lowerMime = String(mimeType || '').toLowerCase();
    const lowerName = String(filename || '').toLowerCase();
    const upperProfile = String(profile || '').toUpperCase();
    if (
        upperProfile === 'XML_DTE_DOCUMENT' ||
        lowerMime.includes('xml') ||
        lowerName.endsWith('.xml')
    ) {
        return 'xml';
    }
    if (lowerMime.includes('pdf') || lowerName.endsWith('.pdf')) return 'pdf';
    if (lowerMime.includes('gltf') || lowerName.endsWith('.glb')) return 'glb';
    if (lowerMime.includes('svg') || lowerName.endsWith('.svg')) return 'svg';
    if (lowerMime.includes('png') || lowerName.endsWith('.png')) return 'png';
    if (
        lowerMime.includes('jpeg') ||
        lowerMime.includes('jpg') ||
        lowerName.endsWith('.jpg') ||
        lowerName.endsWith('.jpeg')
    ) {
        return 'jpg';
    }
    return 'webp';
}

function isSupplyCasUpload(
    mediaPayload: CasMediaSyncPayload,
    casRecord: { profile?: string; filename?: string; mimeType?: string },
    allTasks: SyncTask[]
): boolean {
    if (mediaPayload.module === 'supply') return true;
    const profile = String(mediaPayload.profile || casRecord.profile || '').toUpperCase();
    if (profile === 'XML_DTE_DOCUMENT' || profile.startsWith('SUPPLY_')) return true;
    const filename = String(mediaPayload.filename || casRecord.filename || '').toLowerCase();
    if (
        filename.startsWith('dte_') ||
        filename.includes('receipt') ||
        filename.includes('boleta') ||
        filename.includes('factura') ||
        filename.endsWith('.xml')
    ) {
        return true;
    }
    return allTasks.some(
        (t) =>
            (t.type === 'SUPPLY_PURCHASE_RECEIPT' || t.type === 'SUPPLY_API_MUTATION') &&
            ((t.payload as any)?.sha256 === mediaPayload.sha256 ||
                JSON.stringify(t.payload || {}).includes(mediaPayload.sha256))
    );
}

async function parseResponseBodySafe(res: Response): Promise<unknown> {
    if (typeof res?.json !== 'function') return null;
    try {
        return await res.json();
    } catch {
        return null;
    }
}

function dispatchSyncSuccessEvent(task: SyncTask, eventName: string | undefined, result: unknown): void {
    if (!eventName || typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
        return;
    }
    window.dispatchEvent(
        new CustomEvent(eventName, {
            detail: {
                taskId: task.id,
                type: task.type,
                result,
            },
        })
    );
}

export const CAPTURE_SESSION_CAS_UPLOAD_CONCURRENCY = 5;
export const CAPTURE_SESSION_UPLOAD_TIMEOUT_MS = 120_000;
const CAS_PREFLIGHT_BATCH_MAX_HASHES = 64;

async function runWithBoundedConcurrency<T>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T) => Promise<void>
): Promise<void> {
    if (items.length === 0) return;
    const workerCount = Math.min(Math.max(1, concurrency), items.length);
    let nextIndex = 0;
    let firstError: unknown = null;

    await Promise.all(
        Array.from({ length: workerCount }, async () => {
            while (firstError === null) {
                const current = nextIndex;
                nextIndex += 1;
                if (current >= items.length) break;
                try {
                    await worker(items[current]);
                } catch (err) {
                    if (firstError === null) {
                        firstError = err;
                    }
                    break;
                }
            }
        })
    );

    if (firstError !== null) {
        throw firstError;
    }
}

export interface HydratedRawSpatialBundle {
    pointsM?: Array<[number, number, number]>;
    groundSamplesM?: Array<[number, number, number]>;
    walkRingPoses?: CaptureSessionPackageV2['walkRingPoses'];
    sectorsCovered?: number;
    sectorsTotal?: number;
    loopClosed?: boolean;
    anchorCenter?: { x: number; y: number; z: number } | null;
    targetAnchor?: CaptureSessionPackageV2['targetAnchor'];
    roiRadiusM?: number;
    coveragePct?: number;
    deviceModel?: string;
    calibrationId?: string;
    calibrationScaleFactor?: number;
    scannerEngineVersion?: string;
}

function normalizeCapturePayloadMimeType(rawMime?: string | null): 'image/webp' | 'image/jpeg' | 'image/png' {
    const lower = String(rawMime || '').toLowerCase().split(';')[0].trim();
    if (lower === 'image/png') return 'image/png';
    if (lower === 'image/jpeg' || lower === 'image/jpg') return 'image/jpeg';
    return 'image/webp';
}

function clampFiniteRange(value: unknown, min: number, max: number): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    return Math.min(max, Math.max(min, value));
}

function sanitizeFinitePoints3D(
    raw: unknown,
    maxPoints: number
): Array<[number, number, number]> | undefined {
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const valid: Array<[number, number, number]> = [];
    for (const pt of raw) {
        if (
            Array.isArray(pt) &&
            pt.length >= 3 &&
            typeof pt[0] === 'number' &&
            Number.isFinite(pt[0]) &&
            typeof pt[1] === 'number' &&
            Number.isFinite(pt[1]) &&
            typeof pt[2] === 'number' &&
            Number.isFinite(pt[2])
        ) {
            valid.push([pt[0], pt[1], pt[2]]);
        }
    }
    if (valid.length === 0) return undefined;
    if (valid.length <= maxPoints) return valid;
    const step = (valid.length - 1) / (maxPoints - 1);
    return Array.from({ length: maxPoints }, (_, i) => valid[Math.min(valid.length - 1, Math.round(i * step))]);
}

/**
 * Construye el cuerpo HTTP normalizado para `POST /api/geolapp/stockpiles/:id/capture-sessions`
 * alineado 1:1 con `src/contracts/acopios.contracts.ts` (backend) y el contrato Android/Web V2.
 */
export function buildCaptureSessionHttpPayload(
    session: CaptureSessionPackageV2,
    hydratedBundle: HydratedRawSpatialBundle | null,
    locale: 'es' | 'en' | 'pt' = 'es'
): Record<string, unknown> {
    const keyframes = session.keyframes.slice(0, 72).map((kf, idx) => {
        const resolvedUrl =
            isRemoteMediaUrl(kf.remoteCasUrl)
                ? kf.remoteCasUrl
                : isRemoteMediaUrl(kf.downloadUrl)
                  ? kf.downloadUrl
                  : kf.remoteCasUrl || kf.downloadUrl;
        const w = Math.min(
            16384,
            Math.max(1, Math.round(kf.intrinsics.width ?? kf.intrinsics.widthPx ?? 1280))
        );
        const h = Math.min(
            16384,
            Math.max(1, Math.round(kf.intrinsics.height ?? kf.intrinsics.heightPx ?? 960))
        );
        const safeSha = String(kf.sha256 || '').trim().toLowerCase();
        const safePitch = clampFiniteRange(kf.pitchDeg ?? kf.imuPitchDeg, -90, 90);
        const safeAngle = clampFiniteRange(kf.azimuthDeg, -360, 360);
        const safeDisplayRot = clampFiniteRange(kf.displayRotationDeg ?? 0, -360, 360) ?? 0;
        const safeBlur =
            typeof kf.sharpnessScore === 'number' && Number.isFinite(kf.sharpnessScore) && kf.sharpnessScore >= 0
                ? kf.sharpnessScore
                : undefined;

        return {
            ...kf,
            index: Number.isInteger(kf.index) && kf.index >= 0 ? Math.min(512, kf.index) : idx,
            sha256: safeSha,
            mimeType: normalizeCapturePayloadMimeType(kf.mimeType),
            originalBytes: Math.max(0, Math.round(kf.originalBytes || 0)),
            optimizedBytes: Math.max(0, Math.round(kf.optimizedBytes || 0)),
            savingsPct: clampFiniteRange(kf.savingsPct, 0, 100) ?? 0,
            displayRotationDeg: safeDisplayRot,
            ...(resolvedUrl ? { downloadUrl: resolvedUrl, remoteCasUrl: resolvedUrl } : {}),
            intrinsics: {
                fx: Math.max(1e-3, Number.isFinite(kf.intrinsics.fx) ? kf.intrinsics.fx : 960),
                fy: Math.max(1e-3, Number.isFinite(kf.intrinsics.fy) ? kf.intrinsics.fy : 960),
                cx: Math.max(0, Number.isFinite(kf.intrinsics.cx) ? kf.intrinsics.cx : w * 0.5),
                cy: Math.max(0, Number.isFinite(kf.intrinsics.cy) ? kf.intrinsics.cy : h * 0.5),
                width: w,
                height: h,
                widthPx: w,
                heightPx: h,
            },
            ...(safeAngle !== undefined ? { angleDeg: safeAngle, azimuthDeg: safeAngle } : {}),
            ...(safeBlur !== undefined ? { blurScore: safeBlur, sharpnessScore: safeBlur } : {}),
            ...(safePitch !== undefined ? { pitchDeg: safePitch, imuPitchDeg: safePitch } : {}),
        };
    });

    const sourceWalkRing =
        Array.isArray(session.walkRingPoses) && session.walkRingPoses.length > 0
            ? session.walkRingPoses
            : Array.isArray(hydratedBundle?.walkRingPoses)
              ? hydratedBundle.walkRingPoses
              : [];
    const normalizedWalkRing = sourceWalkRing.map((pose) => normalizeWalkRingPoseToXyz(pose));
    const walkRing =
        normalizedWalkRing.length > 2048
            ? Array.from({ length: 2048 }, (_, i) =>
                  normalizedWalkRing[
                      Math.min(
                          normalizedWalkRing.length - 1,
                          Math.round((i * (normalizedWalkRing.length - 1)) / 2047)
                      )
                  ]
              )
            : normalizedWalkRing;

    const inSitu = session.inSituMetrology;
    const groundSlopeDeg =
        clampFiniteRange(inSitu.groundSlopeDeg, 0, 90) ??
        clampFiniteRange(inSitu.groundPlane.slopeDeg, 0, 90) ??
        0;
    const sectorsCovered = Math.min(
        64,
        Math.max(
            0,
            Math.round(
                typeof inSitu.sectorsCovered === 'number' && Number.isFinite(inSitu.sectorsCovered)
                    ? inSitu.sectorsCovered
                    : typeof hydratedBundle?.sectorsCovered === 'number' &&
                        Number.isFinite(hydratedBundle.sectorsCovered)
                      ? hydratedBundle.sectorsCovered
                      : Math.round((inSitu.coveragePct / 100) * 16)
            )
        )
    );
    const sectorsTotal = Math.min(
        64,
        Math.max(
            1,
            Math.round(
                typeof inSitu.sectorsTotal === 'number' && Number.isFinite(inSitu.sectorsTotal)
                    ? inSitu.sectorsTotal
                    : typeof hydratedBundle?.sectorsTotal === 'number' &&
                        Number.isFinite(hydratedBundle.sectorsTotal)
                      ? hydratedBundle.sectorsTotal
                      : 16
            )
        )
    );
    const loopClosed =
        typeof inSitu.loopClosed === 'boolean'
            ? inSitu.loopClosed
            : typeof hydratedBundle?.loopClosed === 'boolean'
              ? hydratedBundle.loopClosed
              : inSitu.coveragePct >= 75;
    const computedAt =
        typeof inSitu.computedAt === 'number' && Number.isFinite(inSitu.computedAt) && inSitu.computedAt > 0
            ? Math.round(inSitu.computedAt)
            : session.capturedAt;

    const resolvedTargetAnchor =
        session.targetAnchor !== undefined
            ? session.targetAnchor
            : inSitu.targetAnchor !== undefined
              ? inSitu.targetAnchor
              : hydratedBundle?.targetAnchor !== undefined
                ? hydratedBundle.targetAnchor
                : undefined;

    const inSituMetrology = {
        ...inSitu,
        volumeM3: Number.isFinite(inSitu.volumeM3) ? Math.max(0, inSitu.volumeM3) : 0,
        uncertaintyPct: clampFiniteRange(inSitu.uncertaintyPct, 0, 100) ?? 15,
        toeScore: clampFiniteRange(inSitu.toeScore, 0, 100) ?? 0,
        occludedVolumePct: clampFiniteRange(inSitu.occludedVolumePct, 0, 100) ?? 0,
        zeroCellsInside:
            typeof inSitu.zeroCellsInside === 'number' && Number.isFinite(inSitu.zeroCellsInside)
                ? Math.max(0, Math.round(inSitu.zeroCellsInside))
                : 0,
        loopDriftPct: clampFiniteRange(inSitu.loopDriftPct, 0, 100) ?? 0,
        coveragePct: clampFiniteRange(inSitu.coveragePct, 0, 100) ?? 0,
        slopeAngleAvgDeg:
            inSitu.slopeAngleAvgDeg === null || inSitu.slopeAngleAvgDeg === undefined
                ? null
                : (clampFiniteRange(inSitu.slopeAngleAvgDeg, 0, 90) ?? null),
        slopeAngleLeftDeg:
            inSitu.slopeAngleLeftDeg === null || inSitu.slopeAngleLeftDeg === undefined
                ? null
                : (clampFiniteRange(inSitu.slopeAngleLeftDeg, 0, 90) ?? null),
        slopeAngleRightDeg:
            inSitu.slopeAngleRightDeg === null || inSitu.slopeAngleRightDeg === undefined
                ? null
                : (clampFiniteRange(inSitu.slopeAngleRightDeg, 0, 90) ?? null),
        dimensionsM: inSitu.dimensionsM ?? {
            a: Number(inSitu.baseLengthM.toFixed(2)),
            b: Number(inSitu.baseWidthM.toFixed(2)),
            h: Number(inSitu.heightMaxM.toFixed(2)),
        },
        groundPlane: {
            a: Number.isFinite(inSitu.groundPlane.a) ? inSitu.groundPlane.a : 0,
            b: Number.isFinite(inSitu.groundPlane.b) ? inSitu.groundPlane.b : 0,
            d: Number.isFinite(inSitu.groundPlane.d) ? inSitu.groundPlane.d : 0,
            slopeDeg: groundSlopeDeg,
        },
        groundSlopeDeg,
        sectorsCovered,
        sectorsTotal,
        loopClosed,
        computedAt,
        depthMode: String(inSitu.depthMode || session.depthMode || 'KNOWN_POSE_MVS_OFFLINE').slice(0, 48),
        engineVersion: String(inSitu.engineVersion || session.scannerEngineVersion || 'acopios-offline-v2').slice(0, 64),
        ...(resolvedTargetAnchor !== undefined ? { targetAnchor: resolvedTargetAnchor } : {}),
    };

    const rawMesh = session.localPreviewMesh;
    const sanitizedRgbB64 =
        typeof rawMesh?.rgbB64 === 'string' &&
        rawMesh.rgbB64.length > 0 &&
        rawMesh.rgbB64.length <= 120_000 &&
        !rawMesh.rgbB64.toLowerCase().startsWith('data:')
            ? rawMesh.rgbB64
            : undefined;
    const localPreviewMesh = rawMesh
        ? {
              ...rawMesh,
              nx: rawMesh.nx,
              nz: rawMesh.nz,
              cols: rawMesh.nx,
              rows: rawMesh.nz,
              heightsM: rawMesh.heightsM.map((h) => (Number.isFinite(h) && h >= 0 ? h : 0)),
              ...(sanitizedRgbB64 ? { rgbB64: sanitizedRgbB64 } : { rgbB64: undefined }),
              groundPlane: {
                  a: rawMesh.groundPlane?.a ?? inSitu.groundPlane.a,
                  b: rawMesh.groundPlane?.b ?? inSitu.groundPlane.b,
                  d: rawMesh.groundPlane?.d ?? inSitu.groundPlane.d,
                  slopeDeg:
                      clampFiniteRange(rawMesh.groundPlane?.slopeDeg, 0, 90) ?? groundSlopeDeg,
              },
              interpolatedMask: Array.isArray(rawMesh.confidenceMask)
                  ? rawMesh.confidenceMask.map((c) => (c === 1 ? 1 : 0))
                  : rawMesh.heightsM.map(() => 0),
              observedMask: Array.isArray(rawMesh.confidenceMask)
                  ? rawMesh.confidenceMask.map((c) => (c === 2 ? 1 : 0))
                  : rawMesh.heightsM.map((h) => (h > 0.015 ? 1 : 0)),
          }
        : null;

    const rawBundle = session.rawSpatialBundle
        ? {
              ...session.rawSpatialBundle,
              sha256: String(session.rawSpatialBundle.sha256 || '').trim().toLowerCase(),
              ...(session.rawSpatialBundle.remoteCasUrl
                  ? { remoteCasUrl: session.rawSpatialBundle.remoteCasUrl }
                  : {}),
          }
        : null;
    const sessionRecord = session as Record<string, unknown>;
    const pointsM =
        sanitizeFinitePoints3D(hydratedBundle?.pointsM, 25_000) ??
        sanitizeFinitePoints3D(sessionRecord.pointsM, 25_000);
    const groundSamplesM =
        sanitizeFinitePoints3D(hydratedBundle?.groundSamplesM, 8_000) ??
        sanitizeFinitePoints3D(sessionRecord.groundSamplesM, 8_000);

    const resolvedDeviceModel =
        (typeof session.deviceModel === 'string' && session.deviceModel.trim()
            ? session.deviceModel.trim().slice(0, 120)
            : typeof hydratedBundle?.deviceModel === 'string' && hydratedBundle.deviceModel.trim()
              ? hydratedBundle.deviceModel.trim().slice(0, 120)
              : undefined);
    const resolvedCalibrationId =
        (typeof sessionRecord.calibrationId === 'string' && sessionRecord.calibrationId.trim()
            ? sessionRecord.calibrationId.trim().slice(0, 128)
            : typeof hydratedBundle?.calibrationId === 'string' &&
                hydratedBundle.calibrationId.trim()
              ? hydratedBundle.calibrationId.trim().slice(0, 128)
              : undefined);
    const resolvedCalibrationScaleFactor =
        clampFiniteRange(sessionRecord.calibrationScaleFactor, 0.75, 1.25) ??
        clampFiniteRange(hydratedBundle?.calibrationScaleFactor, 0.75, 1.25) ??
        clampFiniteRange(inSitu.calibrationScaleFactor, 0.75, 1.25);
    const resolvedScannerEngineVersion =
        (typeof session.scannerEngineVersion === 'string' && session.scannerEngineVersion.trim()
            ? session.scannerEngineVersion.trim().slice(0, 64)
            : typeof hydratedBundle?.scannerEngineVersion === 'string' &&
                hydratedBundle.scannerEngineVersion.trim()
              ? hydratedBundle.scannerEngineVersion.trim().slice(0, 64)
              : undefined);
    const resolvedAnchorCenter =
        hydratedBundle?.anchorCenter ?? (sessionRecord.anchorCenter as HydratedRawSpatialBundle['anchorCenter']);
    const resolvedRoiRadiusM =
        clampFiniteRange(sessionRecord.roiRadiusM, 0.01, 150) ??
        clampFiniteRange(hydratedBundle?.roiRadiusM, 0.01, 150);

    return {
        ...session,
        ...(resolvedDeviceModel ? { deviceModel: resolvedDeviceModel } : {}),
        ...(resolvedCalibrationId ? { calibrationId: resolvedCalibrationId } : {}),
        ...(typeof resolvedCalibrationScaleFactor === 'number'
            ? { calibrationScaleFactor: resolvedCalibrationScaleFactor }
            : {}),
        ...(resolvedScannerEngineVersion
            ? { scannerEngineVersion: resolvedScannerEngineVersion }
            : {}),
        keyframes,
        walkRing,
        ...(walkRing.length > 0 ? { walkRingPoses: walkRing } : {}),
        inSituMetrology,
        localPreviewMesh,
        ...(rawBundle ? { rawSpatialBundle: rawBundle } : {}),
        ...(rawBundle
            ? {
                  rawBundleSha256: rawBundle.sha256,
                  ...(rawBundle.remoteCasUrl ? { rawBundleUrl: rawBundle.remoteCasUrl } : {}),
                  rawBundleOriginalBytes: rawBundle.originalBytes,
                  rawBundleOptimizedBytes: rawBundle.optimizedBytes,
                  rawBundleSavingsPct: rawBundle.savingsPct,
              }
            : {}),
        ...(pointsM ? { pointsM } : {}),
        ...(groundSamplesM ? { groundSamplesM } : {}),
        ...(resolvedAnchorCenter ? { anchorCenter: resolvedAnchorCenter } : {}),
        ...(resolvedTargetAnchor !== undefined ? { targetAnchor: resolvedTargetAnchor } : {}),
        ...(typeof resolvedRoiRadiusM === 'number' ? { roiRadiusM: resolvedRoiRadiusM } : {}),
        locale,
    };
}

export interface SyncState {
    isOnline: boolean;
    isSyncing: boolean;
    pendingCount: number;
    lastSyncTimestamp: string | null;
    lastError: string | null;
}

type SyncStateListener = (state: SyncState) => void;

const TASK_PRIORITY: Record<SyncTaskType, number> = {
    CAS_MEDIA_UPLOAD: 1,
    MINING_SITE_PROFILE: 1,
    DEVICE_CALIBRATION: 2,
    STOCKPILE_SURVEY: 2,
    STOCKPILE_MEASUREMENT: 3,
    GEOLAPP_SPATIAL_ANALYZE: 4,
    CAPTURE_SESSION_UPLOAD: 4,
    SUPPLY_PURCHASE_RECEIPT: 4,
    TENANT_ASSET: 5,
    FLEET_INSPECTION: 5,
    OPERMAQ_API_MUTATION: 5,
    SUPPLY_API_MUTATION: 5,
    GEO_REPORT_STAMP: 5,
};

const FleetInspectionSyncSchema = z.object({
    id: z.string().min(1),
    tenantId: z.string().min(1, 'tenantId es obligatorio en FLEET_INSPECTION'),
    code: z.string().min(1),
    operator: z.string().optional().default('Operador'),
    status: z.enum(['OPERATIVO', 'MANTENCION', 'FUERA_SERVICIO']),
    horometerDelta: z.number().nonnegative().default(0),
    checklist: z.record(z.string(), z.boolean()).optional(),
    observations: z.string().optional(),
    timestamp: z.number().nonnegative(),
}).passthrough();

const TenantAssetSyncSchema = z.object({
    id: z.string().min(1),
    tenantId: z.string().min(1, 'tenantId es obligatorio en TENANT_ASSET'),
    code: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
}).passthrough();

const StockpileSurveySyncSchema = z.object({
    id: z.string().min(1),
    tenantId: z.string().min(1, 'tenantId es obligatorio en STOCKPILE_SURVEY'),
    tag: z.string().min(1),
    material: z.string().min(1).optional(),
    shape: z.enum(['elliptic-cone', 'truncated-elliptic-cone', 'perimeter-cone', 'windrow', 'toe-wall']).default('elliptic-cone'),
    volumeM3: z.number().nonnegative().default(0),
    density: z.number().nonnegative().optional().default(0),
    tonnage: z.number().nonnegative().default(0),
    confidence: z.number().min(0).max(100).default(0),
    lastSurvey: z.string().min(1),
    timestamp: z.number().nonnegative(),
}).passthrough();

export const StockpileMeasurementSyncSchema = z.object({
    id: z.string().min(1),
    assetId: z.string().min(1, 'assetId es obligatorio en STOCKPILE_MEASUREMENT'),
    tenantId: z.string().min(1, 'tenantId es obligatorio en STOCKPILE_MEASUREMENT'),
    volumen_m3: z.number().nonnegative().optional(),
    peso_t: z.number().nonnegative().optional(),
    shape: z.enum(['elliptic-cone', 'truncated-elliptic-cone', 'perimeter-cone', 'windrow', 'toe-wall']).optional(),
    device_model: z.string().trim().max(120).optional(),
    calibration_id: z.string().trim().max(128).optional(),
    calibration_scale_factor: z.number().finite().min(0.75).max(1.25).optional(),
    scanner_engine_version: z.string().trim().max(64).optional(),
    timestamp: z.number().nonnegative(),
}).passthrough();

function resolveActiveTenantId(candidate?: unknown): string {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
    }
    if (typeof window !== 'undefined') {
        const stored = localStorage.getItem('minreport_active_account_id');
        if (stored && stored.trim().length > 0) {
            return stored.trim();
        }
    }
    return '';
}

function isRemoteMediaUrl(url?: string | null): url is string {
    if (!url || typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('blob:') || trimmed.startsWith('offline-cas://') || trimmed.startsWith('data:')) {
        return false;
    }
    return (
        trimmed.startsWith('https://') ||
        trimmed.startsWith('http://') ||
        trimmed.startsWith('/api/media/cas/') ||
        trimmed.startsWith('/api/media/blob/')
    );
}

function extractOfflineCasSha256(url: string): string | null {
    if (!url.startsWith('offline-cas://')) return null;
    const clean = url.replace('offline-cas://', '').split('?')[0];
    const sha = clean.split('.')[0]?.trim();
    return sha || null;
}

function blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const raw = String(reader.result || '');
            const idx = raw.indexOf(',');
            resolve(idx >= 0 ? raw.slice(idx + 1) : raw);
        };
        reader.onerror = () => reject(new Error('No se pudo leer binario CAS para inferencia IA'));
        reader.readAsDataURL(blob);
    });
}

function isFirebaseAuthRevokedCode(err: unknown): boolean {
    const code = String((err as any)?.code || '');
    return (
        code === 'auth/user-token-expired' ||
        code === 'auth/user-disabled' ||
        code === 'auth/user-not-found' ||
        code === 'auth/invalid-user-token' ||
        code === 'auth/token-expired'
    );
}

class SyncQueueEngine {
    private isOnline: boolean = typeof navigator !== 'undefined' ? navigator.onLine : true;
    private isSyncing: boolean = false;
    private listeners: Set<SyncStateListener> = new Set();
    private lastSyncTimestamp: string | null = null;
    private lastError: string | null = null;
    private cachedPendingCount: number = 0;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;

    constructor() {
        if (typeof window !== 'undefined') {
            window.addEventListener('online', () => this.handleNetworkChange(true));
            window.addEventListener('offline', () => this.handleNetworkChange(false));
            void this.refreshPendingCount();
        }

        if (Capacitor.isNativePlatform()) {
            Network.getStatus()
                .then((status) => {
                    this.handleNetworkChange(Boolean(status.connected));
                })
                .catch(() => {});

            Network.addListener('networkStatusChange', (status) => {
                this.handleNetworkChange(Boolean(status.connected));
            }).catch(() => {});
        }
    }

    private clearRetryTimer(): void {
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
    }

    private handleNetworkChange(online: boolean): void {
        this.isOnline = online;
        if (!online) {
            this.clearRetryTimer();
        }
        this.notifyListeners();
        if (online) {
            void this.drainQueue();
        }
    }

    public async triggerReconnectSync(): Promise<void> {
        let detectedOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
        if (Capacitor.isNativePlatform()) {
            try {
                const status = await Network.getStatus();
                detectedOnline = Boolean(status.connected);
            } catch {
                // Mantener navigator.onLine
            }
        }
        this.isOnline = detectedOnline;
        this.notifyListeners();
        if (this.isOnline) {
            await this.drainQueue();
        }
    }

    public subscribe(listener: SyncStateListener): () => void {
        this.listeners.add(listener);
        listener(this.getState());
        return () => this.listeners.delete(listener);
    }

    public getState(): SyncState {
        return {
            isOnline: this.isOnline,
            isSyncing: this.isSyncing,
            pendingCount: this.cachedPendingCount,
            lastSyncTimestamp: this.lastSyncTimestamp,
            lastError: this.lastError,
        };
    }

    public isOnlineNow(): boolean {
        return this.isOnline;
    }

    public async saveOfflineKnowledge(key: string, value: unknown): Promise<void> {
        await offlineStorage.putOfflineMetadata(key, value);
    }

    public async getOfflineKnowledge<T = unknown>(key: string): Promise<T | null> {
        return offlineStorage.getOfflineMetadata<T>(key);
    }

    public async enqueueApiMutation(
        endpoint: string,
        body: unknown,
        eventName?: string,
        tenantId?: string,
        method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'POST'
    ): Promise<string> {
        const resolvedTenant = resolveActiveTenantId(
            tenantId || (body as any)?.tenantId || (body as any)?.accountId
        );
        return this.enqueueTask<OpermaqApiMutationPayload>('OPERMAQ_API_MUTATION', {
            endpoint,
            method,
            body,
            tenantId: resolvedTenant || undefined,
            eventName,
        });
    }

    public async enqueueSupplyApiMutation(
        endpoint: string,
        body: unknown,
        eventName?: string,
        tenantId?: string,
        method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'POST'
    ): Promise<string> {
        const resolvedTenant = resolveActiveTenantId(
            tenantId || (body as any)?.tenantId || (body as any)?.accountId
        );
        return this.enqueueTask<SupplyApiMutationPayload>('SUPPLY_API_MUTATION', {
            endpoint,
            method,
            body,
            tenantId: resolvedTenant || undefined,
            eventName,
        });
    }

    public async enqueueSupplyPurchaseReceipt(
        payload: SupplyPurchaseReceiptSyncPayload
    ): Promise<string> {
        const resolvedTenant = resolveActiveTenantId(
            payload.tenantId ||
                (payload.body as any)?.tenantId ||
                (payload.body as any)?.accountId
        );
        return this.enqueueTask<SupplyPurchaseReceiptSyncPayload>('SUPPLY_PURCHASE_RECEIPT', {
            ...payload,
            endpoint: payload.endpoint || '/api/supply/purchases',
            method: payload.method || 'POST',
            tenantId: resolvedTenant || undefined,
        });
    }

    private notifyListeners(): void {
        const state = this.getState();
        this.listeners.forEach((cb) => {
            try {
                cb(state);
            } catch (err) {
                console.error('[SYNC-ENGINE] Error en listener reactivo:', err);
            }
        });
    }

    public async refreshPendingCount(tenantId?: string): Promise<number> {
        try {
            const tasks = await offlineStorage.getAllSyncTasks();
            const pending = tasks.filter((t) => {
                const isPendingStatus = t.status === 'PENDING' || t.status === 'FAILED';
                if (!isPendingStatus) return false;
                if (!tenantId) return true;
                const taskTenant = t.payload?.tenantId || t.payload?.accountId;
                return !taskTenant || taskTenant === tenantId;
            });
            this.cachedPendingCount = pending.length;
            this.notifyListeners();
            return this.cachedPendingCount;
        } catch (e) {
            console.warn('[SYNC-ENGINE] No se pudo obtener recuento de tareas:', e);
            return this.cachedPendingCount;
        }
    }

    public async enqueue(request: {
        module?: string;
        entityType?: SyncTask['type'];
        type?: SyncTask['type'];
        targetCollection?: string;
        operation?: string;
        tenantId?: string;
        payload: Record<string, unknown>;
        id?: string;
    }): Promise<string> {
        const resolvedType: SyncTask['type'] =
            request.entityType ||
            request.type ||
            (request.targetCollection === 'inspections'
                ? 'FLEET_INSPECTION'
                : request.targetCollection === 'stockpile_measurements' ||
                    request.targetCollection === 'stockpiles/measurements' ||
                    (typeof request.targetCollection === 'string' &&
                        request.targetCollection.startsWith('stockpiles/') &&
                        request.targetCollection.endsWith('/measurements'))
                  ? 'STOCKPILE_MEASUREMENT'
                  : request.targetCollection === 'stockpiles'
                    ? 'STOCKPILE_SURVEY'
                    : 'TENANT_ASSET');

        const generatedId =
            request.id ||
            (typeof request.payload?.id === 'string' && request.payload.id) ||
            `${resolvedType.toLowerCase()}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

        const mergedPayload = {
            ...request.payload,
            id: generatedId,
            tenantId: resolveActiveTenantId(
                request.tenantId ||
                    (request.payload?.tenantId as string | undefined) ||
                    (request.payload?.accountId as string | undefined)
            ),
        };

        return this.enqueueTask(resolvedType, mergedPayload, generatedId);
    }

    public async enqueueTask<T>(type: SyncTask['type'], payload: T, customId?: string): Promise<string> {
        const enrichedPayload =
            payload && typeof payload === 'object'
                ? {
                      ...(payload as Record<string, unknown>),
                      tenantId: resolveActiveTenantId(
                          (payload as any).tenantId || (payload as any).accountId
                      ),
                  }
                : payload;

        const taskId = customId || `sync_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const task: SyncTask<T> = {
            id: taskId,
            type,
            payload: enrichedPayload as T,
            timestamp: new Date().toISOString(),
            attempts: 0,
            status: 'PENDING',
        };

        await offlineStorage.putSyncTask(task);
        await this.refreshPendingCount();

        if (this.isOnline && !this.isSyncing) {
            setTimeout(() => void this.drainQueue(), 100);
        }

        return taskId;
    }

    private async probeBackendHealth(): Promise<boolean> {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 3500);
            try {
                const res = await fetch(getApiUrl('/health'), {
                    method: 'GET',
                    signal: controller.signal,
                });
                return res.ok;
            } finally {
                clearTimeout(timer);
            }
        } catch {
            return false;
        }
    }

    private async refreshAuthTokenSilently(): Promise<{ ok: boolean; revoked: boolean }> {
        const user = auth?.currentUser;
        if (!user) {
            return { ok: true, revoked: false };
        }
        try {
            const freshToken = await user.getIdToken(true);
            if (
                freshToken &&
                typeof window !== 'undefined' &&
                (user.uid === 'dev-master-root-uid' ||
                    user.email?.toLowerCase() === 'dev@minreport.com')
            ) {
                localStorage.setItem('dev_auth_token', freshToken);
            }
            return { ok: true, revoked: false };
        } catch (err) {
            if (isFirebaseAuthRevokedCode(err)) {
                return { ok: false, revoked: true };
            }
            return { ok: false, revoked: false };
        }
    }

    private async replaceOfflineCasStrings(
        input: unknown,
        casCache: Map<string, string | null>
    ): Promise<unknown> {
        if (typeof input === 'string') {
            const sha = extractOfflineCasSha256(input);
            if (!sha) return input;
            if (!casCache.has(sha)) {
                const cachedRemote = await offlineStorage
                    .getOfflineMetadata<string>(`cas_remote_url_${sha}`)
                    .catch(() => null);
                casCache.set(sha, isRemoteMediaUrl(cachedRemote) ? cachedRemote : null);
            }
            return casCache.get(sha) || input;
        }
        if (Array.isArray(input)) {
            const mapped = await Promise.all(
                input.map((item) => this.replaceOfflineCasStrings(item, casCache))
            );
            return mapped;
        }
        if (input && typeof input === 'object') {
            const entries = await Promise.all(
                Object.entries(input as Record<string, unknown>).map(async ([k, v]) => [
                    k,
                    await this.replaceOfflineCasStrings(v, casCache),
                ])
            );
            return Object.fromEntries(entries);
        }
        return input;
    }

    private containsPendingOfflineCasRef(input: unknown): boolean {
        if (typeof input === 'string') {
            return input.startsWith('offline-cas://');
        }
        if (Array.isArray(input)) {
            return input.some((item) => this.containsPendingOfflineCasRef(item));
        }
        if (input && typeof input === 'object') {
            return Object.values(input as Record<string, unknown>).some((v) =>
                this.containsPendingOfflineCasRef(v)
            );
        }
        return false;
    }

    private async rewriteOfflineCasUrlsInPendingTasks(
        sha256: string,
        remoteUrl: string
    ): Promise<void> {
        const tasks: SyncTask[] = await offlineStorage.getAllSyncTasks().catch(() => []);
        const casCache = new Map<string, string | null>([[sha256, remoteUrl]]);
        for (const task of tasks) {
            if (
                task.type !== 'STOCKPILE_SURVEY' &&
                task.type !== 'STOCKPILE_MEASUREMENT' &&
                task.type !== 'GEOLAPP_SPATIAL_ANALYZE' &&
                task.type !== 'CAPTURE_SESSION_UPLOAD' &&
                task.type !== 'SUPPLY_PURCHASE_RECEIPT' &&
                task.type !== 'SUPPLY_API_MUTATION'
            ) {
                continue;
            }
            const serialized = JSON.stringify(task.payload || {});
            if (!serialized.includes(`offline-cas://${sha256}`)) continue;
            const rewritten = await this.replaceOfflineCasStrings(task.payload, casCache);
            await offlineStorage.putSyncTask({
                ...task,
                payload: rewritten,
            });
        }
    }

    private scheduleBackoffRetry(attemptCount: number): void {
        this.clearRetryTimer();
        if (!this.isOnline) return;
        const exp = Math.min(Math.max(0, attemptCount), 4);
        const baseDelayMs = Math.min(32000, 2000 * Math.pow(2, exp));
        const jitterMs = Math.floor(Math.random() * 1000);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (this.isOnline && !this.isSyncing) {
                void this.drainQueue();
            }
        }, baseDelayMs + jitterMs);
    }

    private async hydrateAnalyzeMediaFromCas(
        sha256?: string,
        extraSha256s?: string[],
        photoUrl?: string
    ): Promise<{
        imageBase64?: string;
        imageMimeType?: string;
        extraImagesBase64: string[];
        resolvedPhotoUrl?: string;
    }> {
        let imageBase64: string | undefined;
        let imageMimeType: string | undefined;
        if (sha256) {
            const casRes = await localCasFilesystem.getBlob(sha256).catch(() => null);
            if (casRes?.blob) {
                imageBase64 = await blobToBase64(casRes.blob);
                imageMimeType = casRes.record.mimeType || casRes.blob.type;
            }
        }

        const casCache = new Map<string, string | null>();
        const resolvedPhotoUrl = photoUrl
            ? String(await this.replaceOfflineCasStrings(photoUrl, casCache))
            : undefined;

        const extraImagesBase64: string[] = [];
        if (Array.isArray(extraSha256s)) {
            for (const extraSha of extraSha256s.slice(0, 3)) {
                const extraRes = await localCasFilesystem.getBlob(extraSha).catch(() => null);
                if (extraRes?.blob) {
                    extraImagesBase64.push(await blobToBase64(extraRes.blob));
                }
            }
        }

        return { imageBase64, imageMimeType, extraImagesBase64, resolvedPhotoUrl };
    }

    private async hasPendingStockpileSurvey(assetId: string): Promise<boolean> {
        const queuedTasks: SyncTask[] = await offlineStorage.getAllSyncTasks().catch(() => []);
        return queuedTasks.some(
            (t) =>
                t.type === 'STOCKPILE_SURVEY' &&
                (t.status === 'PENDING' || t.status === 'FAILED' || t.status === 'SYNCING') &&
                (t.payload as any)?.id === assetId
        );
    }

    public async flushQueue(): Promise<void> {
        return this.drainQueue();
    }

    public async getDeadLetterTasks(tenantId?: string): Promise<SyncTask[]> {
        try {
            const tasks = await offlineStorage.getAllSyncTasks();
            return tasks.filter((t) => {
                if (t.status !== 'DEAD_LETTER') return false;
                if (!tenantId) return true;
                const taskTenant = t.payload?.tenantId || t.payload?.accountId;
                return !taskTenant || taskTenant === tenantId;
            });
        } catch {
            return [];
        }
    }

    public async drainQueue(): Promise<void> {
        if (this.isSyncing || !this.isOnline) return;

        this.clearRetryTimer();
        this.isSyncing = true;
        this.lastError = null;
        this.notifyListeners();

        let maxFailedAttempts = 0;
        let haltedByRevocation = false;

        try {
            const tokenCheck = await this.refreshAuthTokenSilently();
            if (tokenCheck.revoked) {
                this.lastError = 'AUTH_REVOKED_REENROLL_REQUIRED';
                haltedByRevocation = true;
                return;
            }

            await this.probeBackendHealth();

            const processedInCycle = new Set<string>();
            for (let pass = 0; pass < 4; pass++) {
                const refreshedTasks: SyncTask[] = await offlineStorage.getAllSyncTasks();
                // Excluye tareas en DEAD_LETTER (errores cliente 400/403/404/409/422) para evitar loops infinitos
                const pendingTasks = refreshedTasks
                    .filter(
                        (t) =>
                            !processedInCycle.has(t.id) &&
                            (t.status === 'PENDING' || t.status === 'FAILED')
                    )
                    .sort((a, b) => {
                        const pa = TASK_PRIORITY[a.type] ?? 9;
                        const pb = TASK_PRIORITY[b.type] ?? 9;
                        if (pa !== pb) return pa - pb;
                        return String(a.timestamp || '').localeCompare(String(b.timestamp || ''));
                    });

                if (pendingTasks.length === 0 || !this.isOnline) {
                    break;
                }

                for (const task of pendingTasks) {
                    if (!this.isOnline) {
                        break;
                    }
                    processedInCycle.add(task.id);

                    task.status = 'SYNCING';
                    task.attempts += 1;
                    await offlineStorage.putSyncTask(task);

                    try {
                        await this.executeTask(task);
                        await offlineStorage.deleteSyncTask(task.id);
                    } catch (err: any) {
                        const nonRetryableStatus = extractNonRetryableHttpStatus(err);
                        if (nonRetryableStatus !== null) {
                            console.error(
                                `[SYNC-ENGINE] Dead-letter HTTP ${nonRetryableStatus} en tarea ${task.id}:`,
                                err
                            );
                            task.status = 'DEAD_LETTER';
                            task.httpStatus = nonRetryableStatus;
                            task.deadLetterAt = new Date().toISOString();
                            const deadLetterError: string =
                                typeof err?.message === 'string' && err.message.trim().length > 0
                                    ? err.message
                                    : `HTTP ${nonRetryableStatus}`;
                            task.lastError = deadLetterError;
                            this.lastError = deadLetterError;
                            await offlineStorage.putSyncTask(task);

                            if (
                                typeof window !== 'undefined' &&
                                typeof window.dispatchEvent === 'function'
                            ) {
                                const payloadObj =
                                    task.payload && typeof task.payload === 'object'
                                        ? (task.payload as Record<string, unknown>)
                                        : null;
                                window.dispatchEvent(
                                    new CustomEvent('minreport:sync-dead-letter', {
                                        detail: {
                                            taskId: task.id,
                                            type: task.type,
                                            status: nonRetryableStatus,
                                            taskStatus: task.status,
                                            error: task.lastError,
                                            eventName:
                                                typeof payloadObj?.eventName === 'string'
                                                    ? payloadObj.eventName
                                                    : undefined,
                                        },
                                    })
                                );
                            }
                            continue;
                        }

                        console.error(`[SYNC-ENGINE] Fallo al procesar tarea ${task.id}:`, err);
                        task.status = 'FAILED';
                        if (typeof err?.httpStatus === 'number' && Number.isFinite(err.httpStatus)) {
                            task.httpStatus = err.httpStatus;
                        }
                        const failedMsg =
                            typeof err?.message === 'string' && err.message.trim().length > 0
                                ? err.message
                                : 'Error desconocido de red/servidor';
                        task.lastError = failedMsg;
                        this.lastError = failedMsg;
                        maxFailedAttempts = Math.max(maxFailedAttempts, task.attempts);
                        await offlineStorage.putSyncTask(task);

                        if (typeof navigator !== 'undefined' && !navigator.onLine) {
                            this.isOnline = false;
                            break;
                        }
                    }
                }
            }

            this.lastSyncTimestamp = new Date().toISOString();
        } catch (err: any) {
            this.lastError = err?.message || 'Fallo general al procesar cola de sincronizacion';
        } finally {
            this.isSyncing = false;
            const remaining = await this.refreshPendingCount();
            if (!haltedByRevocation && remaining > 0 && this.isOnline) {
                this.scheduleBackoffRetry(maxFailedAttempts);
            }
        }
    }

    private async executeTask(task: SyncTask): Promise<void> {
        switch (task.type) {
            case 'CAS_MEDIA_UPLOAD': {
                const mediaPayload = task.payload as CasMediaSyncPayload;
                const localRes = await localCasFilesystem.getBlob(mediaPayload.sha256);
                if (!localRes?.blob) {
                    break;
                }
                const casRecord = { ...localRes.record, blob: localRes.blob };
                const resolvedTenantId =
                    resolveActiveTenantId(mediaPayload.tenantId || casRecord.tenantId) ||
                    'offline-local';
                const resolvedProfile = String(
                    mediaPayload.profile || casRecord.profile || 'IMAGE_FIELD_EVIDENCE'
                );
                const resolvedFilename =
                    mediaPayload.filename || casRecord.filename || `${mediaPayload.sha256}.bin`;
                const resolvedExt = resolveCasMediaExtension(
                    casRecord.mimeType,
                    resolvedFilename,
                    resolvedProfile
                );
                const allQueuedTasks: SyncTask[] = await offlineStorage
                    .getAllSyncTasks()
                    .catch(() => []);
                const isSupplyMedia = isSupplyCasUpload(mediaPayload, casRecord, allQueuedTasks);
                let remoteUrl: string | null = null;

                if (resolvedProfile === 'XML_DTE_DOCUMENT' || resolvedExt === 'xml') {
                    try {
                        const form = new FormData();
                        form.append('file', casRecord.blob, resolvedFilename);
                        form.append('profile', 'XML_DTE_DOCUMENT');
                        form.append(
                            'scope',
                            mediaPayload.scope || casRecord.scope || 'TENANT_PRIVATE'
                        );
                        form.append(
                            'clientOriginalBytes',
                            String(casRecord.originalBytes || casRecord.blob.size)
                        );
                        const upRes = await coreAuthFetch('/api/media/digest-upload', {
                            method: 'POST',
                            headers: { 'X-Active-Account-Id': resolvedTenantId },
                            body: form,
                        });
                        if (upRes.ok) {
                            const upJson = (await parseResponseBodySafe(upRes)) as {
                                descriptor?: { downloadUrl?: string };
                            } | null;
                            if (isRemoteMediaUrl(upJson?.descriptor?.downloadUrl)) {
                                remoteUrl = upJson!.descriptor!.downloadUrl!;
                            }
                        }
                    } catch {
                        remoteUrl = null;
                    }
                } else {
                    try {
                        const { mediaDigestorClient } = await import('../media/MediaDigestorClient');
                        const { descriptor } = await mediaDigestorClient.digestAndUploadCas(
                            casRecord.blob,
                            {
                                profile: resolvedProfile as any,
                                scope:
                                    mediaPayload.scope ||
                                    (casRecord.scope as any) ||
                                    'TENANT_PRIVATE',
                                tenantId: resolvedTenantId,
                                filename: resolvedFilename,
                            }
                        );
                        if (isRemoteMediaUrl(descriptor?.downloadUrl)) {
                            remoteUrl = descriptor.downloadUrl;
                        }
                    } catch {
                        remoteUrl = null;
                    }
                }

                if (!remoteUrl && firebaseStorage) {
                    const storageFolder = isSupplyMedia ? 'supply' : 'stockpiles';
                    const storagePath = `tenants/${resolvedTenantId}/${storageFolder}/cas/${mediaPayload.sha256}.${resolvedExt}`;
                    const storageRef = ref(firebaseStorage, storagePath);
                    await uploadBytes(storageRef, casRecord.blob, {
                        contentType: casRecord.mimeType,
                        customMetadata: {
                            tenantId: resolvedTenantId,
                            sha256: mediaPayload.sha256,
                            module: isSupplyMedia ? 'supply' : 'stockpile',
                        },
                    });
                    remoteUrl = await getDownloadURL(storageRef);
                }

                if (!isRemoteMediaUrl(remoteUrl)) {
                    throw new Error(`CAS_MEDIA_UPLOAD diferido: sin URL remota para ${mediaPayload.sha256}`);
                }

                await offlineStorage.putOfflineMetadata(
                    `cas_remote_url_${mediaPayload.sha256}`,
                    remoteUrl
                );
                await this.rewriteOfflineCasUrlsInPendingTasks(mediaPayload.sha256, remoteUrl);
                break;
            }
            case 'FLEET_INSPECTION': {
                const raw = task.payload as Partial<FleetInspectionRecord> & Record<string, unknown>;
                const validated = FleetInspectionSyncSchema.parse({
                    ...raw,
                    tenantId: resolveActiveTenantId(raw.tenantId || raw.accountId),
                });
                const docRef = doc(db, 'inspections', validated.id);
                await setDoc(
                    docRef,
                    {
                        ...validated,
                        accountId: validated.tenantId,
                        syncedAt: new Date().toISOString(),
                        syncEngine: 'MINREPORT_WEB3_OFFLINE_v3',
                    },
                    { merge: true }
                );
                break;
            }
            case 'TENANT_ASSET': {
                const raw = task.payload as Record<string, unknown>;
                const validated = TenantAssetSyncSchema.parse({
                    ...raw,
                    tenantId: resolveActiveTenantId(raw.tenantId || raw.accountId),
                });

                const user = auth.currentUser;
                const devFallbackToken =
                    typeof window !== 'undefined'
                        ? localStorage.getItem('dev_auth_token') ||
                          localStorage.getItem('dev_vault_token')
                        : null;
                const idToken = user ? await user.getIdToken() : devFallbackToken;
                if (!idToken) {
                    throw new Error('Sesion requerida para drenar TENANT_ASSET offline');
                }

                const activeTenantId = resolveActiveTenantId(validated.tenantId);
                if (!activeTenantId) {
                    throw new Error('tenantId obligatorio para sincronizar TENANT_ASSET');
                }

                const rawRecord = validated as Record<string, unknown>;
                const makeOficial = String(
                    rawRecord.make_oficial || rawRecord.make || 'GENÉRICO'
                ).trim();
                const modelOficial = String(
                    rawRecord.model_oficial ||
                        rawRecord.model ||
                        validated.name ||
                        validated.code ||
                        validated.id
                ).trim();

                const apiBody = {
                    ...rawRecord,
                    make_oficial: makeOficial,
                    model_oficial: modelOficial,
                    categoria_equipo: String(
                        rawRecord.categoria_equipo || 'EQUIPAMIENTO INDUSTRIAL'
                    ),
                    isGlobalOnly: Boolean(rawRecord.isGlobalOnly),
                };

                const res = await fetch(getApiUrl('/api/assets/add-tenant-catalog'), {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${idToken}`,
                        'X-Active-Account-Id': activeTenantId,
                    },
                    body: JSON.stringify(apiBody),
                });

                if (!res.ok) {
                    throw new Error(
                        `HTTP ${res.status} al sincronizar TENANT_ASSET en /api/assets/add-tenant-catalog`
                    );
                }
                break;
            }
            case 'MINING_SITE_PROFILE': {
                const rawSite = (task.payload || {}) as Record<string, unknown>;
                const siteId = String(rawSite.id || '').trim();
                const activeTenantId = resolveActiveTenantId(rawSite.tenantId || rawSite.accountId);
                const siteName = String(rawSite.name || '').trim();
                if (!siteId || !activeTenantId || !siteName) {
                    throw new Error('id, tenantId y name obligatorios en MINING_SITE_PROFILE');
                }
                await setDoc(
                    doc(db, 'project_profiles', siteId),
                    {
                        ...rawSite,
                        id: siteId,
                        tenantId: activeTenantId,
                        accountId: activeTenantId,
                        name: siteName,
                        syncedAt: new Date().toISOString(),
                        syncEngine: 'MINREPORT_WEB3_OFFLINE_v3',
                    },
                    { merge: true }
                );
                break;
            }
            case 'STOCKPILE_SURVEY': {
                const casCache = new Map<string, string | null>();
                const resolvedRaw = (await this.replaceOfflineCasStrings(
                    task.payload,
                    casCache
                )) as Partial<StockpileSurveyRecord> & Record<string, unknown>;
                if (this.containsPendingOfflineCasRef(resolvedRaw)) {
                    throw new Error('Esperando subida CAS de fotografía antes de sincronizar acopio.');
                }
                const { measurements: _ignoredMeasurements, ...compactRaw } = resolvedRaw;
                const rawMaterial = String(resolvedRaw.material || resolvedRaw.clase || '').trim();
                const hasDeclaredMaterial =
                    rawMaterial.length > 0 && rawMaterial.toUpperCase() !== 'UNDECLARED';
                const { material: _droppedMaterial, ...compactWithoutMaterial } = compactRaw as Record<
                    string,
                    unknown
                >;
                const validated = StockpileSurveySyncSchema.parse({
                    ...compactWithoutMaterial,
                    id: String(resolvedRaw.id || resolvedRaw.surveyId || ''),
                    tenantId: resolveActiveTenantId(resolvedRaw.tenantId || resolvedRaw.accountId),
                    tag: String(resolvedRaw.tag || resolvedRaw.name || 'ACOPIO'),
                    ...(hasDeclaredMaterial ? { material: rawMaterial } : {}),
                    lastSurvey: String(
                        resolvedRaw.lastSurvey ||
                            resolvedRaw.surveyDate ||
                            new Date().toISOString()
                    ),
                    timestamp:
                        typeof resolvedRaw.timestamp === 'number'
                            ? resolvedRaw.timestamp
                            : Date.now(),
                });
                const docRef = doc(db, 'stockpiles', validated.id);
                await setDoc(
                    docRef,
                    {
                        ...validated,
                        accountId: validated.tenantId,
                        syncedAt: new Date().toISOString(),
                        syncEngine: 'MINREPORT_WEB3_OFFLINE_v3',
                    },
                    { merge: true }
                );
                break;
            }
            case 'STOCKPILE_MEASUREMENT': {
                const casCache = new Map<string, string | null>();
                const resolvedRaw = (await this.replaceOfflineCasStrings(
                    task.payload,
                    casCache
                )) as Record<string, unknown>;
                if (this.containsPendingOfflineCasRef(resolvedRaw)) {
                    throw new Error(
                        'Esperando subida CAS de fotografía antes de sincronizar medición.'
                    );
                }
                const validated = StockpileMeasurementSyncSchema.parse({
                    ...resolvedRaw,
                    id: String(resolvedRaw.id || resolvedRaw.measurementId || ''),
                    assetId: String(resolvedRaw.assetId || resolvedRaw.stockpileId || ''),
                    tenantId: resolveActiveTenantId(
                        resolvedRaw.tenantId || resolvedRaw.accountId
                    ),
                    timestamp:
                        typeof resolvedRaw.timestamp === 'number'
                            ? resolvedRaw.timestamp
                            : Date.now(),
                });
                const measRef = doc(
                    db,
                    'stockpiles',
                    validated.assetId,
                    'measurements',
                    validated.id
                );
                await setDoc(
                    measRef,
                    {
                        ...validated,
                        accountId: validated.tenantId,
                        syncedAt: new Date().toISOString(),
                        syncEngine: 'MINREPORT_WEB3_OFFLINE_v3',
                    },
                    { merge: true }
                );
                await offlineStorage
                    .saveStockpileMeasurement({
                        id: validated.id,
                        assetId: validated.assetId,
                        tenantId: validated.tenantId,
                        shape: validated.shape,
                        payload: validated as Record<string, unknown>,
                        timestamp: validated.timestamp,
                        synced: true,
                    })
                    .catch(() => {});
                break;
            }
            case 'CAPTURE_SESSION_UPLOAD': {
                const payload = task.payload as CaptureSessionSyncPayload;
                const activeTenantId = resolveActiveTenantId(payload.tenantId);
                if (!payload.sessionId || !payload.assetId || !activeTenantId) {
                    throw new NonRetryableSyncError(
                        400,
                        'sessionId, assetId y tenantId obligatorios en CAPTURE_SESSION_UPLOAD'
                    );
                }

                const session = await offlineStorage.getCaptureSession(payload.sessionId);
                if (!session) {
                    throw new NonRetryableSyncError(
                        404,
                        `Sesión de captura ${payload.sessionId} no encontrada en almacenamiento local`
                    );
                }

                session.lifecycle_status = 'SYNCING_RAW_CAS';
                await offlineStorage.saveCaptureSession(session).catch(() => {});

                // Etapa 1: Preflight SHA-256 en lote único + pool de subida concurrente acotada (`CONCURRENCY = 5`)
                type PendingCasItem = {
                    sha256: string;
                    profile: string;
                    filename: string;
                    assignUrl: (url: string) => void;
                };

                const pendingCasItems: PendingCasItem[] = [];
                for (let i = 0; i < session.keyframes.length; i++) {
                    const kf = session.keyframes[i];
                    if (isRemoteMediaUrl(kf.remoteCasUrl)) continue;
                    pendingCasItems.push({
                        sha256: kf.sha256,
                        profile: 'IMAGE_FIELD_EVIDENCE',
                        filename: `${session.sessionId}_kf_${kf.index}.webp`,
                        assignUrl: (url) => {
                            kf.remoteCasUrl = url;
                        },
                    });
                }

                if (session.rawSpatialBundle && !isRemoteMediaUrl(session.rawSpatialBundle.remoteCasUrl)) {
                    const bundleRef = session.rawSpatialBundle;
                    pendingCasItems.push({
                        sha256: bundleRef.sha256,
                        profile: 'SPATIAL_SESSION_BUNDLE',
                        filename: `${session.sessionId}_bundle.bin`,
                        assignUrl: (url) => {
                            bundleRef.remoteCasUrl = url;
                        },
                    });
                }

                let sessionCasDirty = false;
                try {
                    if (pendingCasItems.length > 0) {
                        // 1a) Resolver primero hits ya cacheados en metadatos offline
                        const unresolvedAfterCache: PendingCasItem[] = [];
                        await runWithBoundedConcurrency(
                            pendingCasItems,
                            CAPTURE_SESSION_CAS_UPLOAD_CONCURRENCY,
                            async (item) => {
                                const cachedUrl = await offlineStorage
                                    .getOfflineMetadata<string>(`cas_remote_url_${item.sha256}`)
                                    .catch(() => null);
                                if (isRemoteMediaUrl(cachedUrl)) {
                                    item.assignUrl(cachedUrl);
                                    sessionCasDirty = true;
                                } else {
                                    unresolvedAfterCache.push(item);
                                }
                            }
                        );

                        // 1b) Una sola llamada POST /api/media/cas-preflight-batch (fallback unitario ante 404/405/501)
                        let useUnitPreflightFallback = false;
                        const batchResolvedBySha = new Map<string, string>();
                        if (unresolvedAfterCache.length > 0) {
                            const uniquePendingHashes = Array.from(
                                new Set(
                                    unresolvedAfterCache
                                        .map((item) => item.sha256.trim().toLowerCase())
                                        .filter((sha) => /^[a-f0-9]{64}$/.test(sha))
                                )
                            );

                            for (
                                let offset = 0;
                                offset < uniquePendingHashes.length;
                                offset += CAS_PREFLIGHT_BATCH_MAX_HASHES
                            ) {
                                const chunk = uniquePendingHashes.slice(
                                    offset,
                                    offset + CAS_PREFLIGHT_BATCH_MAX_HASHES
                                );
                                try {
                                    const batchRes = await coreAuthFetch(
                                        '/api/media/cas-preflight-batch',
                                        {
                                            method: 'POST',
                                            headers: {
                                                'Content-Type': 'application/json',
                                                'X-Active-Account-Id': activeTenantId,
                                            },
                                            body: JSON.stringify({
                                                hashes: chunk,
                                                scope: 'TENANT_PRIVATE',
                                            }),
                                        }
                                    );
                                    if (
                                        batchRes.status === 404 ||
                                        batchRes.status === 405 ||
                                        batchRes.status === 501
                                    ) {
                                        useUnitPreflightFallback = true;
                                        break;
                                    }
                                    if (batchRes.ok) {
                                        const batchJson = (await parseResponseBodySafe(
                                            batchRes
                                        )) as {
                                            results?: Record<
                                                string,
                                                {
                                                    exists?: boolean;
                                                    descriptor?: { downloadUrl?: string };
                                                }
                                            >;
                                        } | null;
                                        const resultsMap = batchJson?.results || {};
                                        for (const sha of chunk) {
                                            const hit = resultsMap[sha];
                                            if (
                                                hit?.exists &&
                                                isRemoteMediaUrl(hit.descriptor?.downloadUrl)
                                            ) {
                                                const hitUrl = hit.descriptor!.downloadUrl!;
                                                batchResolvedBySha.set(sha, hitUrl);
                                                await offlineStorage
                                                    .putOfflineMetadata(
                                                        `cas_remote_url_${sha}`,
                                                        hitUrl
                                                    )
                                                    .catch(() => {});
                                            }
                                        }
                                    }
                                } catch {
                                    // Continuar con subida directa si el endpoint batch no respondió
                                    break;
                                }
                            }
                        }

                        const itemsToUpload: PendingCasItem[] = [];
                        for (const item of unresolvedAfterCache) {
                            const hitUrl = batchResolvedBySha.get(item.sha256.trim().toLowerCase());
                            if (hitUrl) {
                                item.assignUrl(hitUrl);
                                sessionCasDirty = true;
                            } else {
                                itemsToUpload.push(item);
                            }
                        }

                        // 1c) Subida de faltantes con pool de concurrencia acotada (CONCURRENCY = 5)
                        const inFlightUploads = new Map<string, Promise<string>>();
                        const uploadCasItem = (item: PendingCasItem): Promise<string> => {
                            const normalizedSha = item.sha256.trim().toLowerCase();
                            const existingPromise = inFlightUploads.get(normalizedSha);
                            if (existingPromise) return existingPromise;

                            const work = (async (): Promise<string> => {
                                if (useUnitPreflightFallback) {
                                    try {
                                        const preRes = await coreAuthFetch(
                                            `/api/media/cas-preflight/${encodeURIComponent(item.sha256)}`,
                                            {
                                                method: 'GET',
                                                headers: { 'X-Active-Account-Id': activeTenantId },
                                            }
                                        );
                                        if (preRes.ok) {
                                            const preJson = (await parseResponseBodySafe(
                                                preRes
                                            )) as {
                                                exists?: boolean;
                                                descriptor?: { downloadUrl?: string };
                                            } | null;
                                            if (
                                                preJson?.exists &&
                                                isRemoteMediaUrl(preJson.descriptor?.downloadUrl)
                                            ) {
                                                const hitUrl = preJson.descriptor!.downloadUrl!;
                                                await offlineStorage
                                                    .putOfflineMetadata(
                                                        `cas_remote_url_${item.sha256}`,
                                                        hitUrl
                                                    )
                                                    .catch(() => {});
                                                return hitUrl;
                                            }
                                        }
                                    } catch {
                                        // Continuar con subida directa si preflight unitario no respondió
                                    }
                                }

                                const localRes = await localCasFilesystem.getBlob(item.sha256);
                                if (!localRes?.blob) {
                                    throw new NonRetryableSyncError(
                                        404,
                                        `Blob CAS local ${item.sha256} ausente para sesión ${session.sessionId}`
                                    );
                                }

                                const form = new FormData();
                                form.append('file', localRes.blob, item.filename);
                                form.append('profile', item.profile);
                                form.append('scope', 'TENANT_PRIVATE');
                                form.append(
                                    'clientOriginalBytes',
                                    String(localRes.record.originalBytes || localRes.blob.size)
                                );

                                const upRes = await coreAuthFetch('/api/media/digest-upload', {
                                    method: 'POST',
                                    headers: { 'X-Active-Account-Id': activeTenantId },
                                    body: form,
                                });
                                const upJson = (await parseResponseBodySafe(upRes)) as {
                                    descriptor?: { downloadUrl?: string };
                                    error?: string;
                                } | null;

                                if (!upRes.ok || !isRemoteMediaUrl(upJson?.descriptor?.downloadUrl)) {
                                    const msg =
                                        upJson?.error ||
                                        `HTTP ${upRes.status} subiendo CAS ${item.sha256}`;
                                    if (NON_RETRYABLE_HTTP_STATUSES.has(upRes.status)) {
                                        throw new NonRetryableSyncError(upRes.status, msg);
                                    }
                                    throw new Error(msg);
                                }

                                const remoteUrl = upJson!.descriptor!.downloadUrl!;
                                await offlineStorage
                                    .putOfflineMetadata(`cas_remote_url_${item.sha256}`, remoteUrl)
                                    .catch(() => {});
                                return remoteUrl;
                            })();

                            inFlightUploads.set(normalizedSha, work);
                            return work;
                        };

                        if (itemsToUpload.length > 0) {
                            await runWithBoundedConcurrency(
                                itemsToUpload,
                                CAPTURE_SESSION_CAS_UPLOAD_CONCURRENCY,
                                async (item) => {
                                    const remoteUrl = await uploadCasItem(item);
                                    item.assignUrl(remoteUrl);
                                    sessionCasDirty = true;
                                }
                            );
                        }
                    }
                } finally {
                    if (sessionCasDirty) {
                        await offlineStorage.saveCaptureSession(session).catch(() => {});
                    }
                }

                // Hidratar pointsM/groundSamplesM desde rawSpatialBundle local para reconstrucción cloud determinista
                let hydratedBundle: HydratedRawSpatialBundle | null = null;
                if (session.rawSpatialBundle?.sha256) {
                    try {
                        const localBundleRes = await localCasFilesystem.getBlob(
                            session.rawSpatialBundle.sha256
                        );
                        if (localBundleRes?.blob) {
                            const parsedBundle = JSON.parse(
                                await localBundleRes.blob.text()
                            ) as HydratedRawSpatialBundle;
                            if (parsedBundle && typeof parsedBundle === 'object') {
                                hydratedBundle = parsedBundle;
                            }
                        }
                    } catch {
                        // Continuar sin hidratación si el bundle es binario o no legible como JSON
                    }
                }

                const requestBody = buildCaptureSessionHttpPayload(
                    session,
                    hydratedBundle,
                    (payload.locale || session.locale || 'es') as 'es' | 'en' | 'pt'
                );

                // Etapa 2: Envío idempotente de sesión completa a southamerica-west1 (timeout >= 90s para SfM+BA+MVS)
                const persistSyncErrorDiagnostic = async (diag: {
                    httpStatus: number;
                    code: string;
                    message: string;
                    markRejectedMetrology?: boolean;
                }) => {
                    const failedAt = Date.now();
                    const trimmedReason = diag.message.slice(0, 320);
                    if (diag.markRejectedMetrology) {
                        session.lifecycle_status = 'REJECTED_METROLOGY';
                        session.metrology_grade = 'REJECTED';
                    }
                    session.reconciliation = {
                        offlineInSituM3: session.inSituMetrology.volumeM3,
                        rejectionCode: diag.code.slice(0, 64),
                        rejectionReason: trimmedReason,
                    };
                    (session as unknown as Record<string, unknown>).syncDiagnostic = {
                        httpStatus: diag.httpStatus,
                        code: diag.code.slice(0, 64),
                        message: trimmedReason,
                        failedAt,
                    };
                    await offlineStorage.saveCaptureSession(session).catch(() => {});

                    const existingMeas = await offlineStorage
                        .getStockpileMeasurement(session.measurementId)
                        .catch(() => null);
                    if (existingMeas) {
                        await offlineStorage
                            .saveStockpileMeasurement({
                                ...existingMeas,
                                payload: {
                                    ...existingMeas.payload,
                                    ...(diag.markRejectedMetrology
                                        ? {
                                              lifecycle_status: 'REJECTED_METROLOGY',
                                              metrology_grade: 'REJECTED',
                                              rejection_code: diag.code.slice(0, 64),
                                              rejection_reason: trimmedReason,
                                          }
                                        : {
                                              sync_error_code: diag.code.slice(0, 64),
                                              sync_error_message: trimmedReason,
                                              sync_http_status: diag.httpStatus,
                                              sync_failed_at: failedAt,
                                          }),
                                },
                                synced: Boolean(diag.markRejectedMetrology),
                            })
                            .catch(() => {});
                    }

                    await offlineStorage
                        .putOfflineMetadata(`capture_session_sync_error_${session.sessionId}`, {
                            sessionId: session.sessionId,
                            assetId: session.assetId,
                            measurementId: session.measurementId,
                            httpStatus: diag.httpStatus,
                            code: diag.code,
                            message: trimmedReason,
                            failedAt,
                        })
                        .catch(() => {});

                    if (
                        typeof window !== 'undefined' &&
                        typeof window.dispatchEvent === 'function'
                    ) {
                        window.dispatchEvent(
                            new CustomEvent('minreport:capture-session-sync-error', {
                                detail: {
                                    taskId: task.id,
                                    sessionId: session.sessionId,
                                    assetId: session.assetId,
                                    measurementId: session.measurementId,
                                    httpStatus: diag.httpStatus,
                                    code: diag.code,
                                    message: trimmedReason,
                                },
                            })
                        );
                    }
                };

                const controller =
                    typeof AbortController !== 'undefined' ? new AbortController() : null;
                const timeoutHandle = controller
                    ? setTimeout(() => controller.abort(), CAPTURE_SESSION_UPLOAD_TIMEOUT_MS)
                    : null;

                let res: Response;
                try {
                    res = await coreAuthFetch(
                        `/api/geolapp/stockpiles/${encodeURIComponent(session.assetId)}/capture-sessions`,
                        {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'X-Active-Account-Id': activeTenantId,
                                'Idempotency-Key': session.sessionId,
                            },
                            body: JSON.stringify(requestBody),
                            ...(controller ? { signal: controller.signal } : {}),
                        }
                    );
                } catch (fetchErr: any) {
                    const isTimeout =
                        fetchErr?.name === 'AbortError' ||
                        /abort|timeout/i.test(String(fetchErr?.message || ''));
                    const code = isTimeout
                        ? 'TIMEOUT_CAPTURE_SESSION_UPLOAD'
                        : 'NETWORK_CAPTURE_SESSION_UPLOAD';
                    const message = isTimeout
                        ? `Timeout (>=${Math.round(CAPTURE_SESSION_UPLOAD_TIMEOUT_MS / 1000)}s) esperando reconstrucción 3D en Cloud Run`
                        : String(fetchErr?.message || 'Error de red enviando CAPTURE_SESSION_UPLOAD');
                    await persistSyncErrorDiagnostic({
                        httpStatus: isTimeout ? 504 : 0,
                        code,
                        message,
                    });
                    const wrapped = new Error(`${code}: ${message}`) as Error & { httpStatus?: number };
                    wrapped.httpStatus = isTimeout ? 504 : 0;
                    throw wrapped;
                } finally {
                    if (timeoutHandle !== null) {
                        clearTimeout(timeoutHandle);
                    }
                }

                if (res.status === 404) {
                    if (await this.hasPendingStockpileSurvey(session.assetId)) {
                        throw new Error('WAIT_STOCKPILE_SURVEY_SYNC');
                    }
                    const notFoundMsg = `Acopio ${session.assetId} no existe en servidor para sesión ${session.sessionId}`;
                    await persistSyncErrorDiagnostic({
                        httpStatus: 404,
                        code: 'ASSET_NOT_FOUND_404',
                        message: notFoundMsg,
                    });
                    throw new NonRetryableSyncError(404, notFoundMsg);
                }

                const resBody = (await parseResponseBodySafe(res)) as Record<string, any> | null;

                if (res.status === 422) {
                    const rejectionCode = String(
                        resBody?.rejectionCode || resBody?.error || 'METROLOGY_REJECTED'
                    );
                    const rejectionReason = String(
                        resBody?.message || resBody?.error || 'Rechazado por validación metrológica (HTTP 422)'
                    );
                    await persistSyncErrorDiagnostic({
                        httpStatus: 422,
                        code: rejectionCode,
                        message: rejectionReason,
                        markRejectedMetrology: true,
                    });
                    throw new NonRetryableSyncError(422, `${rejectionCode}: ${rejectionReason}`);
                }

                if (!res.ok) {
                    const baseDetail = resBody?.message || resBody?.error || `HTTP ${res.status}`;
                    const zodDetails =
                        resBody?.details && typeof resBody.details === 'object'
                            ? ` (${JSON.stringify(resBody.details).slice(0, 220)})`
                            : '';
                    const fullDetail = `${String(baseDetail)}${zodDetails}`;
                    const errMsg = `HTTP ${res.status} al sincronizar CAPTURE_SESSION_UPLOAD: ${fullDetail}`;
                    const errCode =
                        typeof resBody?.code === 'string' && resBody.code.trim()
                            ? resBody.code.trim()
                            : `HTTP_${res.status}_CAPTURE_SESSION_UPLOAD`;
                    await persistSyncErrorDiagnostic({
                        httpStatus: res.status,
                        code: errCode,
                        message: fullDetail,
                    });
                    if (NON_RETRYABLE_HTTP_STATUSES.has(res.status)) {
                        throw new NonRetryableSyncError(res.status, errMsg);
                    }
                    const retryableErr = new Error(errMsg) as Error & { httpStatus?: number };
                    retryableErr.httpStatus = res.status;
                    throw retryableErr;
                }

                // Cachear .glb remoto localmente para disponibilidad offline inmediata
                const remoteMeshUrl =
                    typeof resBody?.meshUrl === 'string'
                        ? resBody.meshUrl
                        : typeof resBody?.mesh_url === 'string'
                          ? resBody.mesh_url
                          : typeof resBody?.cloud_refined?.mesh_url === 'string'
                            ? resBody.cloud_refined.mesh_url
                            : null;
                const remoteMeshSha =
                    typeof resBody?.meshSha256 === 'string'
                        ? resBody.meshSha256
                        : typeof resBody?.mesh_sha256 === 'string'
                          ? resBody.mesh_sha256
                          : typeof resBody?.cloud_refined?.mesh_sha256 === 'string'
                            ? resBody.cloud_refined.mesh_sha256
                            : null;

                if (remoteMeshUrl && remoteMeshSha) {
                    try {
                        const glbRes = await coreAuthFetch(remoteMeshUrl, {
                            method: 'GET',
                            headers: { 'X-Active-Account-Id': activeTenantId },
                        });
                        if (glbRes.ok) {
                            const glbBuf = await glbRes.arrayBuffer();
                            if (glbBuf.byteLength >= 12) {
                                await localCasFilesystem.cacheRemoteGlb(
                                    remoteMeshSha,
                                    glbBuf,
                                    activeTenantId
                                );
                            }
                        }
                    } catch {
                        // El GLB quedará disponible por red si falla el pre-cacheo
                    }
                }

                const nextLifecycle =
                    resBody?.lifecycle_status === 'CLOUD_3D_VERIFIED' ||
                    resBody?.lifecycle_status === 'REJECTED_METROLOGY'
                        ? resBody.lifecycle_status
                        : 'CLOUD_3D_VERIFIED';
                const rawRecStatus = resBody?.reconciliation?.status ?? resBody?.reconciliation_status;
                const nextReconciliationStatus =
                    rawRecStatus === 'REQUIRES_HITL_REVIEW' || rawRecStatus === 'AUTO_CONCILIATED'
                        ? rawRecStatus
                        : 'AUTO_CONCILIATED';
                const cloudVolumeM3 =
                    typeof resBody?.cloud_refined?.volume_m3 === 'number'
                        ? resBody.cloud_refined.volume_m3
                        : typeof resBody?.cloud_refined_m3 === 'number'
                          ? resBody.cloud_refined_m3
                          : typeof resBody?.effectiveVolumeM3 === 'number'
                            ? resBody.effectiveVolumeM3
                            : typeof resBody?.volumeM3 === 'number'
                              ? resBody.volumeM3
                              : session.inSituMetrology.volumeM3;
                const deltaPct =
                    typeof resBody?.reconciliation?.deltaPct === 'number'
                        ? resBody.reconciliation.deltaPct
                        : typeof resBody?.reconciliation_delta_pct === 'number'
                          ? resBody.reconciliation_delta_pct
                          : session.inSituMetrology.volumeM3 > 0
                            ? Number(
                                  (
                                      ((cloudVolumeM3 - session.inSituMetrology.volumeM3) /
                                          session.inSituMetrology.volumeM3) *
                                      100
                                  ).toFixed(2)
                              )
                            : 0;

                session.lifecycle_status = nextLifecycle;
                session.reconciliation_status = nextReconciliationStatus;
                session.reconciliation = {
                    offlineInSituM3: session.inSituMetrology.volumeM3,
                    cloudRefinedM3: cloudVolumeM3,
                    deltaPct,
                    reconciledAt: Date.now(),
                };
                await offlineStorage.saveCaptureSession(session).catch(() => {});

                const existingMeas = await offlineStorage
                    .getStockpileMeasurement(session.measurementId)
                    .catch(() => null);
                if (existingMeas) {
                    const updatedPayload: Record<string, unknown> = {
                        ...existingMeas.payload,
                        lifecycle_status: nextLifecycle,
                        reconciliation_status: nextReconciliationStatus,
                        offline_in_situ_m3: session.inSituMetrology.volumeM3,
                        cloud_refined_m3: cloudVolumeM3,
                        reconciliation_delta_pct: deltaPct,
                        ...(nextReconciliationStatus === 'AUTO_CONCILIATED' && cloudVolumeM3 > 0
                            ? { volumen_m3: cloudVolumeM3 }
                            : {}),
                        ...(remoteMeshUrl ? { mesh_url: remoteMeshUrl } : {}),
                        ...(remoteMeshSha ? { mesh_sha256: remoteMeshSha } : {}),
                        ...(resBody?.meshSource || resBody?.mesh_source
                            ? { mesh_source: resBody.meshSource ?? resBody.mesh_source }
                            : {}),
                        ...(typeof (resBody?.tinVolumeM3 ?? resBody?.tin_volume_m3) === 'number'
                            ? { tin_volume_m3: resBody?.tinVolumeM3 ?? resBody?.tin_volume_m3 }
                            : {}),
                        ...(resBody?.boundingBoxM || resBody?.mesh_bounding_box_m
                            ? {
                                  mesh_bounding_box_m: normalizeUnifiedBoundingBox(
                                      resBody.boundingBoxM ?? resBody.mesh_bounding_box_m
                                  ),
                              }
                            : {}),
                    };
                    await offlineStorage
                        .saveStockpileMeasurement({
                            ...existingMeas,
                            payload: updatedPayload,
                            synced: true,
                        })
                        .catch(() => {});
                }

                dispatchSyncSuccessEvent(task, 'minreport:capture-session-synced', resBody);
                break;
            }
            case 'GEOLAPP_SPATIAL_ANALYZE': {
                const payload = task.payload as GeolappSpatialSyncPayload;
                const activeTenantId = resolveActiveTenantId(payload.tenantId);
                if (!payload.assetId || !activeTenantId || !payload.spatialPayloadSha256) {
                    throw new NonRetryableSyncError(
                        400,
                        'assetId, tenantId y spatialPayloadSha256 obligatorios en GEOLAPP_SPATIAL_ANALYZE'
                    );
                }

                const spatialRes = await localCasFilesystem
                    .getBlob(payload.spatialPayloadSha256)
                    .catch(() => null);
                if (!spatialRes?.blob) {
                    throw new NonRetryableSyncError(
                        404,
                        `Payload espacial CAS ${payload.spatialPayloadSha256} no encontrado`
                    );
                }
                const spatialJson = JSON.parse(await spatialRes.blob.text()) as Record<
                    string,
                    unknown
                >;

                const { imageBase64, imageMimeType, extraImagesBase64, resolvedPhotoUrl } =
                    await this.hydrateAnalyzeMediaFromCas(
                        payload.sha256,
                        payload.extraSha256s,
                        payload.photoUrl
                    );

                const res = await coreAuthFetch(
                    `/api/geolapp/stockpiles/${encodeURIComponent(payload.assetId)}/spatial-analyze`,
                    {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-Active-Account-Id': activeTenantId,
                        },
                        body: JSON.stringify({
                            ...spatialJson,
                            measurementId: payload.measurementId,
                            tenantId: activeTenantId,
                            imageBase64,
                            imageMimeType,
                            extraImagesBase64:
                                extraImagesBase64.length > 0 ? extraImagesBase64 : undefined,
                            photoUrl: isRemoteMediaUrl(resolvedPhotoUrl)
                                ? resolvedPhotoUrl
                                : undefined,
                            locale: payload.locale || 'es',
                        }),
                    }
                );

                if (res.status === 404) {
                    if (await this.hasPendingStockpileSurvey(payload.assetId)) {
                        throw new Error('WAIT_STOCKPILE_SURVEY_SYNC');
                    }
                    throw new NonRetryableSyncError(
                        404,
                        `Acopio ${payload.assetId} no encontrado en GEOLAPP_SPATIAL_ANALYZE`
                    );
                }

                const resBody = (await parseResponseBodySafe(res)) as Record<string, any> | null;

                if (res.status === 422) {
                    const rejectionCode = String(
                        resBody?.rejectionCode || resBody?.error || 'INVALID_POINT_CLOUD'
                    );
                    const rejectionReason = String(
                        resBody?.message || resBody?.error || 'Rechazado por validación física (HTTP 422)'
                    );
                    if (payload.measurementId) {
                        const existingMeas = await offlineStorage
                            .getStockpileMeasurement(payload.measurementId)
                            .catch(() => null);
                        if (existingMeas) {
                            await offlineStorage
                                .saveStockpileMeasurement({
                                    ...existingMeas,
                                    payload: {
                                        ...existingMeas.payload,
                                        lifecycle_status: 'REJECTED_METROLOGY',
                                        metrology_grade: 'REJECTED',
                                        rejection_code: rejectionCode,
                                        rejection_reason: rejectionReason,
                                    },
                                    synced: true,
                                })
                                .catch(() => {});
                        }
                    }
                    throw new NonRetryableSyncError(
                        422,
                        `${rejectionCode}: ${rejectionReason}`
                    );
                }

                if (!res.ok) {
                    const detail = resBody?.message || resBody?.error || `HTTP ${res.status}`;
                    const errMsg = `HTTP ${res.status} al ejecutar GEOLAPP_SPATIAL_ANALYZE: ${String(detail)}`;
                    if (NON_RETRYABLE_HTTP_STATUSES.has(res.status)) {
                        throw new NonRetryableSyncError(res.status, errMsg);
                    }
                    throw new Error(errMsg);
                }

                if (typeof resBody?.meshUrl === 'string' && typeof resBody?.meshSha256 === 'string') {
                    try {
                        const glbRes = await coreAuthFetch(resBody.meshUrl, {
                            method: 'GET',
                            headers: { 'X-Active-Account-Id': activeTenantId },
                        });
                        if (glbRes.ok) {
                            const glbBuf = await glbRes.arrayBuffer();
                            if (glbBuf.byteLength >= 12) {
                                await localCasFilesystem.cacheRemoteGlb(
                                    resBody.meshSha256,
                                    glbBuf,
                                    activeTenantId
                                );
                            }
                        }
                    } catch {
                        // Pre-cache opcional
                    }
                }
                dispatchSyncSuccessEvent(task, 'minreport:spatial-sync-complete', resBody);
                break;
            }
            case 'OPERMAQ_API_MUTATION': {
                const mutation = task.payload as OpermaqApiMutationPayload;
                const normalizedEndpoint = mutation.endpoint.startsWith('http')
                    ? mutation.endpoint
                    : mutation.endpoint.startsWith('/api/')
                      ? mutation.endpoint
                      : mutation.endpoint.startsWith('/')
                        ? `/api${mutation.endpoint}`
                        : `/api/${mutation.endpoint}`;

                const activeTenantId = resolveActiveTenantId(mutation.tenantId);
                if (!activeTenantId) {
                    throw new Error('tenantId obligatorio para sincronizar mutacion OPERMAQ');
                }

                const res = await coreAuthFetch(normalizedEndpoint, {
                    method: mutation.method || 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Active-Account-Id': activeTenantId,
                    },
                    body: JSON.stringify(mutation.body),
                });

                const resultBody = await parseResponseBodySafe(res);
                if (!res.ok) {
                    const detail =
                        (resultBody as Record<string, unknown> | null)?.error ||
                        (resultBody as Record<string, unknown> | null)?.message;
                    const errMsg = `HTTP ${res.status} al sincronizar ${mutation.endpoint}${detail ? `: ${String(detail)}` : ''}`;
                    if (NON_RETRYABLE_HTTP_STATUSES.has(res.status)) {
                        throw new NonRetryableSyncError(res.status, errMsg);
                    }
                    throw new Error(errMsg);
                }
                dispatchSyncSuccessEvent(task, mutation.eventName, resultBody);
                break;
            }
            case 'SUPPLY_PURCHASE_RECEIPT': {
                const receiptTask = task.payload as SupplyPurchaseReceiptSyncPayload;
                const casCache = new Map<string, string | null>();
                const resolvedBody = (await this.replaceOfflineCasStrings(
                    receiptTask.body,
                    casCache
                )) as Record<string, unknown>;
                if (this.containsPendingOfflineCasRef(resolvedBody)) {
                    throw new Error(
                        'Esperando subida CAS de evidencia de compra antes de sincronizar SUPPLY_PURCHASE_RECEIPT.'
                    );
                }

                const rawEndpoint = receiptTask.endpoint || '/api/supply/purchases';
                const normalizedEndpoint = rawEndpoint.startsWith('http')
                    ? rawEndpoint
                    : rawEndpoint.startsWith('/api/')
                      ? rawEndpoint
                      : rawEndpoint.startsWith('/')
                        ? `/api${rawEndpoint}`
                        : `/api/${rawEndpoint}`;

                const activeTenantId = resolveActiveTenantId(
                    receiptTask.tenantId ||
                        (resolvedBody as any)?.tenantId ||
                        (resolvedBody as any)?.accountId
                );
                if (!activeTenantId) {
                    throw new Error(
                        'tenantId obligatorio para sincronizar SUPPLY_PURCHASE_RECEIPT'
                    );
                }

                const res = await coreAuthFetch(normalizedEndpoint, {
                    method: receiptTask.method || 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Active-Account-Id': activeTenantId,
                    },
                    body: JSON.stringify(resolvedBody),
                });

                const resultBody = await parseResponseBodySafe(res);
                if (!res.ok) {
                    const detail =
                        (resultBody as Record<string, unknown> | null)?.error ||
                        (resultBody as Record<string, unknown> | null)?.message;
                    const errMsg = `HTTP ${res.status} al sincronizar SUPPLY_PURCHASE_RECEIPT en ${rawEndpoint}${detail ? `: ${String(detail)}` : ''}`;
                    if (NON_RETRYABLE_HTTP_STATUSES.has(res.status)) {
                        throw new NonRetryableSyncError(res.status, errMsg);
                    }
                    throw new Error(errMsg);
                }
                dispatchSyncSuccessEvent(task, receiptTask.eventName, resultBody);
                break;
            }
            case 'SUPPLY_API_MUTATION': {
                const mutation = task.payload as SupplyApiMutationPayload;
                const casCache = new Map<string, string | null>();
                const resolvedBody = await this.replaceOfflineCasStrings(mutation.body, casCache);
                if (this.containsPendingOfflineCasRef(resolvedBody)) {
                    throw new Error(
                        'Esperando subida CAS antes de sincronizar SUPPLY_API_MUTATION.'
                    );
                }

                const normalizedEndpoint = mutation.endpoint.startsWith('http')
                    ? mutation.endpoint
                    : mutation.endpoint.startsWith('/api/')
                      ? mutation.endpoint
                      : mutation.endpoint.startsWith('/')
                        ? `/api${mutation.endpoint}`
                        : `/api/${mutation.endpoint}`;

                const activeTenantId = resolveActiveTenantId(
                    mutation.tenantId ||
                        (resolvedBody as any)?.tenantId ||
                        (resolvedBody as any)?.accountId
                );
                if (!activeTenantId) {
                    throw new Error('tenantId obligatorio para sincronizar mutacion SUPPLY');
                }

                const res = await coreAuthFetch(normalizedEndpoint, {
                    method: mutation.method || 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Active-Account-Id': activeTenantId,
                    },
                    body: JSON.stringify(resolvedBody),
                });

                const resultBody = await parseResponseBodySafe(res);
                if (!res.ok) {
                    const detail =
                        (resultBody as Record<string, unknown> | null)?.error ||
                        (resultBody as Record<string, unknown> | null)?.message;
                    const errMsg = `HTTP ${res.status} al sincronizar ${mutation.endpoint}${detail ? `: ${String(detail)}` : ''}`;
                    if (NON_RETRYABLE_HTTP_STATUSES.has(res.status)) {
                        throw new NonRetryableSyncError(res.status, errMsg);
                    }
                    throw new Error(errMsg);
                }
                dispatchSyncSuccessEvent(task, mutation.eventName, resultBody);
                break;
            }
            case 'GEO_REPORT_STAMP': {
                const raw = (task.payload || {}) as Record<string, unknown>;
                const resolvedAccountId = resolveActiveTenantId(raw.accountId || raw.tenantId);
                const validated = CreateGeoReportStampBodySchema.parse({
                    accountId: resolvedAccountId || undefined,
                    moduleId: raw.moduleId,
                    entityType: raw.entityType,
                    entityId: raw.entityId,
                    fix: raw.fix,
                    label: raw.label,
                });

                const headers: Record<string, string> = {
                    'Content-Type': 'application/json',
                };
                if (validated.accountId) {
                    headers['X-Active-Account-Id'] = validated.accountId;
                }

                const res = await coreAuthFetch('/api/geo/report-stamp', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(validated),
                });

                if (!res.ok) {
                    const errJson = await res.json().catch(() => ({}));
                    throw new Error(
                        (errJson as any)?.error ||
                            `HTTP ${res.status} al sincronizar GEO_REPORT_STAMP en /api/geo/report-stamp`
                    );
                }
                break;
            }
            case 'DEVICE_CALIBRATION': {
                const raw = (task.payload || {}) as Record<string, any>;
                const tenantId = resolveActiveTenantId(raw.tenantId || raw.accountId);
                const headers: Record<string, string> = {
                    'Content-Type': 'application/json',
                };
                if (tenantId) {
                    headers['X-Active-Account-Id'] = tenantId;
                }

                const res = await coreAuthFetch('/api/geolapp/device-calibration', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        scaleFactor: Number(raw.scaleFactor ?? 1),
                        referenceDistanceM: Number(raw.referenceDistanceM ?? 2),
                        measuredDistanceM: Number(raw.measuredDistanceM ?? 2),
                        planeNoiseRmsM: Number(raw.planeNoiseRmsM ?? 0),
                        imuPitchOffsetDeg: Number(raw.imuPitchOffsetDeg ?? 0),
                        imuRollOffsetDeg: Number(raw.imuRollOffsetDeg ?? 0),
                        calibratedAt: Number(raw.calibratedAt ?? Date.now()),
                        ...(tenantId ? { tenantId } : {}),
                        ...(typeof raw.deviceModel === 'string' && raw.deviceModel
                            ? { deviceModel: raw.deviceModel.slice(0, 120) }
                            : {}),
                        ...(typeof raw.platform === 'string' && raw.platform
                            ? { platform: raw.platform.slice(0, 32) }
                            : {}),
                    }),
                });

                if (!res.ok) {
                    const errJson = await res.json().catch(() => ({}));
                    throw new Error(
                        (errJson as any)?.error ||
                            `HTTP ${res.status} al sincronizar DEVICE_CALIBRATION`
                    );
                }

                const savedJson = (await res.json().catch(() => ({}))) as {
                    calibrationId?: string;
                    calibratedAt?: number;
                };
                const targetCalAt = Number(raw.calibratedAt ?? 0);
                const resolvedCalId =
                    savedJson.calibrationId ||
                    (typeof raw.calibrationId === 'string' ? raw.calibrationId : undefined);

                const histRaw = await offlineStorage.getOfflineMetadata<Array<Record<string, any>>>(
                    'spatial_device_calibration_history_v1'
                );
                if (Array.isArray(histRaw)) {
                    const nextHist = histRaw.map((entry) =>
                        Number(entry?.calibratedAt) === targetCalAt
                            ? {
                                  ...entry,
                                  calibrationId: resolvedCalId || entry.calibrationId,
                                  syncedToCloud: true,
                              }
                            : entry
                    );
                    await offlineStorage.putOfflineMetadata(
                        'spatial_device_calibration_history_v1',
                        nextHist
                    );
                }
                const currentCached = await offlineStorage.getOfflineMetadata<Record<string, any>>(
                    'spatial_device_calibration'
                );
                if (currentCached && Number(currentCached.calibratedAt) === targetCalAt) {
                    await offlineStorage.putOfflineMetadata('spatial_device_calibration', {
                        ...currentCached,
                        calibrationId: resolvedCalId || currentCached.calibrationId,
                        syncedToCloud: true,
                    });
                }
                break;
            }
            default:
                throw new Error(`Tipo de tarea no soportado: ${(task as any).type}`);
        }
    }
}

export const syncQueueEngine = new SyncQueueEngine();
export const syncQueue = syncQueueEngine;
