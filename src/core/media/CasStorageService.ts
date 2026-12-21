import { createHash } from 'crypto';
import { CloudTasksClient } from '@google-cloud/tasks';
import { FieldValue } from 'firebase-admin/firestore';
import { env } from '../../config/env';
import { db, storage } from '../../config/firebase';
import type {
    CasStorageScope,
    DigestedMediaDescriptor,
    MediaAccessTier,
} from '../../contracts/media.contracts';
export type { MediaAccessTier };
import {
    MediaDigestorServer,
    type DigestedBinaryOutput,
    type ExtendedMediaDigestionProfile,
    type MediaImageVariant,
} from './MediaDigestorServer';
import { TenantMetricsService } from '../../services/tenant-metrics.service';

export type CasMediaVariantKey = MediaImageVariant;
export type CasMediaFormatKey = 'webp' | 'avif' | 'png';

export interface CasVariantEntry {
    sha256: string;
    storagePath: string;
    downloadUrl?: string;
    mimeType: string;
    extension: string;
    bytes: number;
    width?: number;
    height?: number;
}

export type CasVariantsMap = Partial<
    Record<CasMediaVariantKey, Partial<Record<CasMediaFormatKey, CasVariantEntry>>>
>;

export interface AvifTranscodeZeroPiiPayload {
    sha256: string;
    tenantId: string;
    variant: CasMediaVariantKey;
}

export const AVIF_TRANSCODE_MIN_BYTES = 150_000;
const AVIF_TRANSCODE_DISPATCH_DEADLINE_SECONDS = 300;
const PHASH_NEAR_DUP_SCAN_LIMIT = 500;
const NON_FULL_VARIANT_KEYS: readonly CasMediaVariantKey[] = ['thumb', 'medium', 'hd_cad'];
const VALID_VARIANT_KEYS = new Set<CasMediaVariantKey>(['thumb', 'medium', 'full', 'hd_cad']);
const VALID_FORMAT_KEYS = new Set<CasMediaFormatKey>(['webp', 'avif', 'png']);

function resolveNonFullVariant(variant?: CasMediaVariantKey): CasMediaVariantKey | undefined {
    if (!variant || variant === 'full' || !VALID_VARIANT_KEYS.has(variant)) return undefined;
    return variant;
}

function normalizeVariantForMatch(raw: unknown): CasMediaVariantKey {
    const val = String(raw || '').trim().toLowerCase();
    if (val === 'thumb' || val === 'medium' || val === 'hd_cad' || val === 'full') {
        return val;
    }
    return 'full';
}

let avifTasksClient: Pick<CloudTasksClient, 'queuePath' | 'createTask'> | null = null;

export function setAvifTasksClientForTests(
    client: Pick<CloudTasksClient, 'queuePath' | 'createTask'> | null
): void {
    avifTasksClient = client;
}

export function buildZeroPiiAvifTranscodePayload(
    sha256: string,
    tenantId: string,
    variant: CasMediaVariantKey
): AvifTranscodeZeroPiiPayload {
    return {
        sha256: String(sha256 || '').trim().toLowerCase(),
        tenantId: String(tenantId || '').trim(),
        variant,
    };
}

function isCloudTasksAlreadyExistsError(err: any): boolean {
    if (!err) return false;
    if (err.code === 6 || err.code === 'ALREADY_EXISTS') return true;
    const msg = String(err.message || '').toUpperCase();
    return msg.includes('ALREADY_EXISTS') || msg.includes('ALREADY EXISTS');
}

function sanitizeVariantsMap(raw: unknown): CasVariantsMap | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const input = raw as Record<string, any>;
    const out: CasVariantsMap = {};
    let hasAny = false;
    for (const variantKey of Object.keys(input)) {
        if (!VALID_VARIANT_KEYS.has(variantKey as CasMediaVariantKey)) continue;
        const formatObj = input[variantKey];
        if (!formatObj || typeof formatObj !== 'object' || Array.isArray(formatObj)) continue;
        const cleanFormats: Partial<Record<CasMediaFormatKey, CasVariantEntry>> = {};
        let hasFormat = false;
        for (const fmtKey of Object.keys(formatObj)) {
            if (!VALID_FORMAT_KEYS.has(fmtKey as CasMediaFormatKey)) continue;
            const entry = formatObj[fmtKey];
            if (!entry || typeof entry !== 'object') continue;
            const sha = String(entry.sha256 || '').trim().toLowerCase();
            const storagePath = String(entry.storagePath || '').trim();
            if (!/^[a-f0-9]{64}$/.test(sha) || !storagePath) continue;
            cleanFormats[fmtKey as CasMediaFormatKey] = {
                sha256: sha,
                storagePath,
                ...(typeof entry.downloadUrl === 'string' && entry.downloadUrl.trim()
                    ? { downloadUrl: entry.downloadUrl.trim() }
                    : {}),
                mimeType: String(entry.mimeType || `image/${fmtKey}`).trim().toLowerCase(),
                extension: String(entry.extension || fmtKey).replace(/^\.+/, '').toLowerCase(),
                bytes: Math.max(0, Number(entry.bytes || 0)),
                ...(typeof entry.width === 'number' && entry.width > 0 ? { width: Math.round(entry.width) } : {}),
                ...(typeof entry.height === 'number' && entry.height > 0 ? { height: Math.round(entry.height) } : {}),
            };
            hasFormat = true;
        }
        if (hasFormat) {
            out[variantKey as CasMediaVariantKey] = cleanFormats;
            hasAny = true;
        }
    }
    return hasAny ? out : undefined;
}

function resolveFormatFromExtensionOrMime(extension?: string, mimeType?: string): CasMediaFormatKey | undefined {
    const ext = String(extension || '').replace(/^\.+/, '').trim().toLowerCase();
    if (ext === 'webp' || ext === 'avif' || ext === 'png') return ext;
    const mime = String(mimeType || '').trim().toLowerCase();
    if (mime === 'image/webp') return 'webp';
    if (mime === 'image/avif') return 'avif';
    if (mime === 'image/png') return 'png';
    return undefined;
}

/**
 * CAS STORAGE SERVICE v4.1 — Almacenamiento Direccionado por Contenido Multi-Tenant (SHA-256 + pHash 64-bit)
 *
 * Garantías de Economía y Seguridad:
 * 1. Cada archivo optimizado se guarda UNA SOLA VEZ en Cloud Storage (`southamerica-west1` / Emulador `:9195`):
 *    - `cas_blobs/global_oem/{sha256}.{ext}` (Conocimiento común OEM sanitizado)
 *    - `assets/symbology/cas/{sha256}.{ext}` (Simbología vectorial e ISO universal)
 *    - `cas_blobs/tenants/{tenantId}/{sha256}.{ext}` (Evidencia privada aislada por tenant)
 * 2. Aislamiento determinista en `media_registry`:
 *    - `buildMediaRegistryDocId(sha256, scope, tenantId)` genera `tenant_${tenantId}_${sha256}` para `TENANT_PRIVATE`
 *      y `${scope.toLowerCase()}_${sha256}` para ámbitos globales (`GLOBAL_OEM`, `SYMBOLOGY_MASTER`, `GLOBAL_CATALOG`, etc.).
 *    - Fallback de solo lectura a `.doc(sha256)` para retrocompatibilidad 100% con activos preexistentes.
 * 3. Streaming directo (`openCasBlobStream`) con 1 sola llamada `getMetadata()` sin cargar binarios pesados en RAM.
 */

export function buildMediaRegistryDocId(
    sha256: string,
    scope: CasStorageScope | string,
    tenantId?: string | null,
    variant?: CasMediaVariantKey
): string {
    const cleanHash = String(sha256 || '').trim().toLowerCase();
    const normalizedScope = String(scope || 'GLOBAL_OEM').trim().toUpperCase();
    const nonFull = resolveNonFullVariant(variant);
    const variantSuffix = nonFull ? `_${nonFull}` : '';

    if (normalizedScope === 'TENANT_PRIVATE') {
        const safeTenant = String(tenantId || '')
            .trim()
            .replace(/[^a-zA-Z0-9_-]/g, '_');
        if (!safeTenant) {
            throw new Error('tenantId es obligatorio para media_registry con scope TENANT_PRIVATE.');
        }
        return `tenant_${safeTenant}_${cleanHash}${variantSuffix}`;
    }

    const safeScope = normalizedScope.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    return `${safeScope}_${cleanHash}${variantSuffix}`;
}

export type ExtendedDigestedMediaDescriptor = DigestedMediaDescriptor & {
    digestionProfile?: ExtendedMediaDigestionProfile;
    projectIds?: string[];
    rawInputSha256?: string;
    variant?: CasMediaVariantKey;
    variants?: CasVariantsMap;
    mediaClass?: string;
    mediaOrigin?: string;
    thumbSha256?: string;
    thumbDownloadUrl?: string;
    thumbStoragePath?: string;
};

/**
 * Umbral unificado `dHash` 64-bit Hamming (compartido por `PdfVisualHarvester` y `CasStorageService`).
 */
export const UNIFIED_PHASH_HAMMING_THRESHOLD = 6;

const ACCESS_TIER_RANK: Record<MediaAccessTier, number> = {
    TENANT_OPERATIONAL: 1,
    PROJECT_SCOPED: 2,
    CONTRACTUAL_PRIVATE: 3,
};

function normalizeAccessTier(raw: unknown): MediaAccessTier | undefined {
    const val = String(raw || '').trim().toUpperCase();
    if (val === 'CONTRACTUAL_PRIVATE' || val === 'PROJECT_SCOPED' || val === 'TENANT_OPERATIONAL') {
        return val;
    }
    return undefined;
}

export interface PersistDigestedOptions {
    scope: CasStorageScope;
    tenantId?: string;
    actorUid?: string;
    originalFilename?: string;
    clientOriginalBytes?: number;
    nearDuplicateHammingThreshold?: number;
    enablePerceptualDedup?: boolean;
    accessTier?: MediaAccessTier;
    projectId?: string;
    variant?: CasMediaVariantKey;
    variants?: CasVariantsMap;
    maxDim?: number;
    mediaClass?: string;
    mediaOrigin?: string;
    thumbSha256?: string;
    thumbDownloadUrl?: string;
    thumbStoragePath?: string;
    thumbBytes?: number;
    thumbWidth?: number;
    thumbHeight?: number;
    thumbMimeType?: string;
    thumbExtension?: string;
}

export interface CasBlobStreamHandle {
    stream: NodeJS.ReadableStream;
    contentType: string;
    cacheControl?: string;
    contentLength?: number;
    etag?: string;
    storagePath: string;
}

export class CasStorageService {
    private static readonly REGISTRY_COLLECTION = 'media_registry';

    public static readonly buildMediaRegistryDocId = buildMediaRegistryDocId;

    private static mapRegistryDataToDescriptor(
        fallbackSha256: string,
        data: Record<string, any>,
        deduplicatedHit: boolean,
        nearDuplicateOf?: string
    ): ExtendedDigestedMediaDescriptor {
        const resolvedSha = String(data.sha256 || fallbackSha256).trim().toLowerCase();
        const accessTier = normalizeAccessTier(data.accessTier);
        const projectIds = Array.from(
            new Set([
                ...(Array.isArray(data.projectIds)
                    ? data.projectIds.map((p: unknown) => String(p || '').trim()).filter(Boolean)
                    : []),
                ...(typeof data.projectId === 'string' && data.projectId.trim()
                    ? [data.projectId.trim()]
                    : []),
            ])
        );
        const projectId =
            (typeof data.projectId === 'string' && data.projectId.trim()) ||
            projectIds[0] ||
            undefined;
        const rawInputSha256 =
            typeof data.rawInputSha256 === 'string' && /^[a-f0-9]{64}$/i.test(data.rawInputSha256.trim())
                ? data.rawInputSha256.trim().toLowerCase()
                : undefined;
        return {
            sha256: resolvedSha,
            ...(rawInputSha256 ? { rawInputSha256 } : {}),
            phashHex: data.phashHex || undefined,
            scope: data.scope,
            tenantId: data.tenantId || undefined,
            profile:
                data.profile === 'IMAGE_CAD_SHARP'
                    ? 'IMAGE_TECHNICAL_HD'
                    : data.profile || 'IMAGE_FIELD_EVIDENCE',
            ...(data.digestionProfile === 'IMAGE_CAD_SHARP' || data.profile === 'IMAGE_CAD_SHARP'
                ? { digestionProfile: 'IMAGE_CAD_SHARP' as ExtendedMediaDigestionProfile }
                : {}),
            mimeType: data.mimeType || 'application/octet-stream',
            extension: data.extension || 'bin',
            originalFilename: data.originalFilename,
            originalBytes: Number(data.originalBytes || data.optimizedBytes || 0),
            optimizedBytes: Number(data.optimizedBytes || 0),
            savingsRatio: Number(data.savingsRatio || 0),
            savingsPct:
                typeof data.savingsPct === 'number'
                    ? Number(data.savingsPct)
                    : Number((Number(data.savingsRatio || 0) * 100).toFixed(1)),
            width: data.width || undefined,
            height: data.height || undefined,
            pageCount: data.pageCount || undefined,
            resampledPages: data.resampledPages ?? undefined,
            preservedVectorPages: data.preservedVectorPages ?? undefined,
            durationSec: data.durationSec ?? undefined,
            accessTier,
            projectId,
            ...(projectIds.length > 0 ? { projectIds } : {}),
            storagePath: data.storagePath,
            downloadUrl: data.downloadUrl,
            ...(VALID_VARIANT_KEYS.has(data.variant) ? { variant: data.variant as CasMediaVariantKey } : {}),
            ...(sanitizeVariantsMap(data.variants) ? { variants: sanitizeVariantsMap(data.variants) } : {}),
            ...(typeof data.mediaClass === 'string' && data.mediaClass.trim()
                ? { mediaClass: data.mediaClass.trim() }
                : {}),
            ...(typeof data.mediaOrigin === 'string' && data.mediaOrigin.trim()
                ? { mediaOrigin: data.mediaOrigin.trim() }
                : {}),
            ...(typeof data.thumbSha256 === 'string' && /^[a-f0-9]{64}$/i.test(data.thumbSha256.trim())
                ? { thumbSha256: data.thumbSha256.trim().toLowerCase() }
                : {}),
            ...(typeof data.thumbDownloadUrl === 'string' && data.thumbDownloadUrl.trim()
                ? { thumbDownloadUrl: data.thumbDownloadUrl.trim() }
                : {}),
            ...(typeof data.thumbStoragePath === 'string' && data.thumbStoragePath.trim()
                ? { thumbStoragePath: data.thumbStoragePath.trim() }
                : {}),
            deduplicatedHit,
            nearDuplicateOf,
            createdAt: data.createdAt || new Date().toISOString(),
        };
    }

    private static isLegacyDocAllowedForScope(
        data: Record<string, any>,
        requestedScope: CasStorageScope | string,
        requestedTenantId?: string,
        allowCrossTenantAudit: boolean = false
    ): boolean {
        const normalizedRequestedScope = String(requestedScope || '').trim().toUpperCase();
        const docScope = String(data.scope || '').trim().toUpperCase();

        if (docScope === 'TENANT_PRIVATE') {
            if (normalizedRequestedScope !== 'TENANT_PRIVATE') return false;
            if (allowCrossTenantAudit) return true;
            const cleanReqTenant = String(requestedTenantId || '').trim();
            const cleanDocTenant = String(data.tenantId || data.tenant_id || '').trim();
            return Boolean(cleanReqTenant && cleanDocTenant && cleanReqTenant === cleanDocTenant);
        }

        if (normalizedRequestedScope === 'TENANT_PRIVATE') {
            return false;
        }

        return !docScope || docScope === normalizedRequestedScope;
    }

    private static async lookupRegistryDocWithFallback(
        cleanHash: string,
        scope: CasStorageScope | string,
        tenantId?: string,
        allowCrossTenantAudit: boolean = false,
        variant?: CasMediaVariantKey
    ): Promise<{ docId: string; data: Record<string, any>; isLegacyFallback: boolean } | null> {
        const normalizedScope = String(scope || 'GLOBAL_OEM').trim().toUpperCase();
        const nonFullVariant = resolveNonFullVariant(variant);

        if (normalizedScope === 'TENANT_PRIVATE' && (!tenantId || !tenantId.trim())) {
            if (!allowCrossTenantAudit) {
                return null;
            }
        } else {
            const compositeDocId = buildMediaRegistryDocId(
                cleanHash,
                normalizedScope,
                tenantId,
                nonFullVariant
            );
            const compositeSnap = await db.collection(this.REGISTRY_COLLECTION).doc(compositeDocId).get();
            if (compositeSnap.exists) {
                const data = compositeSnap.data()!;
                if (
                    normalizedScope === 'TENANT_PRIVATE' &&
                    !allowCrossTenantAudit &&
                    data.tenantId &&
                    tenantId &&
                    String(data.tenantId).trim() !== tenantId.trim()
                ) {
                    return null;
                }
                return { docId: compositeDocId, data, isLegacyFallback: false };
            }
        }

        // Las variantes distintas de `full` (`hd_cad`, `thumb`, `medium`) jamás hacen fallback
        // al documento primario ni al legacy `.doc(sha256)` para evitar colisión/pisado.
        if (nonFullVariant) {
            return null;
        }

        // Fallback de solo lectura a `.doc(sha256)` para retrocompatibilidad con activos previos de OPERMAQ
        const legacySnap = await db.collection(this.REGISTRY_COLLECTION).doc(cleanHash).get();
        if (legacySnap.exists) {
            const legacyData = legacySnap.data()!;
            if (this.isLegacyDocAllowedForScope(legacyData, normalizedScope, tenantId, allowCrossTenantAudit)) {
                return { docId: cleanHash, data: legacyData, isLegacyFallback: true };
            }
        }

        // Si es una lectura sin variante explícita (ej. GET directo a blob `_thumb` / `_hd_cad`),
        // intentar resolver entradas registradas bajo sufijo de variante dentro del mismo tenant/scope.
        if (
            variant === undefined &&
            (normalizedScope !== 'TENANT_PRIVATE' || Boolean(tenantId && tenantId.trim()))
        ) {
            for (const candidateVar of NON_FULL_VARIANT_KEYS) {
                const varDocId = buildMediaRegistryDocId(cleanHash, normalizedScope, tenantId, candidateVar);
                const varSnap = await db.collection(this.REGISTRY_COLLECTION).doc(varDocId).get();
                if (!varSnap.exists) continue;
                const data = varSnap.data()!;
                if (
                    normalizedScope === 'TENANT_PRIVATE' &&
                    !allowCrossTenantAudit &&
                    data.tenantId &&
                    tenantId &&
                    String(data.tenantId).trim() !== tenantId.trim()
                ) {
                    continue;
                }
                return { docId: varDocId, data, isLegacyFallback: false };
            }
        }

        return null;
    }

    public static sanitizeTenantIdForPath(tenantId: string): string {
        return String(tenantId || '')
            .trim()
            .replace(/[^a-zA-Z0-9_-]/g, '_');
    }

    public static normalizeAndValidateStoragePath(rawPath: string): string | null {
        const trimmed = String(rawPath || '').trim();
        if (!trimmed) return null;
        if (
            trimmed.includes('\0') ||
            trimmed.includes('\\') ||
            trimmed.startsWith('/') ||
            trimmed.includes('..') ||
            /[\r\n]/.test(trimmed) ||
            /%(2e|2f|5c|00)/i.test(trimmed)
        ) {
            return null;
        }
        const segments = trimmed.split('/');
        if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
            return null;
        }
        return segments.join('/');
    }

    public static isTenantPrivateStoragePath(storagePath: string, tenantId: string): boolean {
        const cleanPath = this.normalizeAndValidateStoragePath(storagePath);
        if (!cleanPath) return false;
        const safeTenant = this.sanitizeTenantIdForPath(tenantId);
        if (!safeTenant) return false;
        return cleanPath.startsWith(`cas_blobs/tenants/${safeTenant}/`);
    }

    private static isAllowedPathForOptions(
        cleanPath: string,
        options?: {
            scope?: CasStorageScope | string;
            tenantId?: string;
            allowCrossTenantAudit?: boolean;
        }
    ): boolean {
        const normalizedScope = options?.scope ? String(options.scope).trim().toUpperCase() : '';
        const allowAudit = Boolean(options?.allowCrossTenantAudit);
        const rawTenant = options?.tenantId?.trim() || '';
        const safeTenant = rawTenant ? this.sanitizeTenantIdForPath(rawTenant) : '';

        if (normalizedScope === 'TENANT_PRIVATE' || rawTenant) {
            if (allowAudit) {
                return cleanPath.startsWith('cas_blobs/tenants/');
            }
            if (!safeTenant) {
                return false;
            }
            return cleanPath.startsWith(`cas_blobs/tenants/${safeTenant}/`);
        }

        if (cleanPath.startsWith('cas_blobs/tenants/')) {
            return allowAudit;
        }

        if (normalizedScope === 'GLOBAL_OEM') {
            return cleanPath.startsWith('cas_blobs/global_oem/');
        }
        if (normalizedScope === 'PUBLIC_SYMBOLOGY') {
            return cleanPath.startsWith('cas_blobs/symbology/');
        }
        if (normalizedScope === 'SYMBOLOGY_MASTER') {
            return (
                cleanPath.startsWith('assets/symbology/') ||
                cleanPath.startsWith('cas_blobs/symbology/')
            );
        }

        return true;
    }

    public static buildStoragePath(
        scope: CasStorageScope,
        sha256: string,
        extension: string,
        tenantId?: string,
        variant?: CasMediaVariantKey
    ): string {
        const cleanExt = extension.replace(/^\.+/, '').toLowerCase() || 'bin';
        const suffix = variant && VALID_VARIANT_KEYS.has(variant) ? `_${variant}` : '';
        if (scope === 'SYMBOLOGY_MASTER') {
            return `assets/symbology/cas/${sha256}${suffix}.${cleanExt}`;
        }
        if (scope === 'GLOBAL_OEM') {
            return `cas_blobs/global_oem/${sha256}${suffix}.${cleanExt}`;
        }
        if (!tenantId || !tenantId.trim()) {
            throw new Error('tenantId es obligatorio para blobs TENANT_PRIVATE en CAS.');
        }
        const safeTenant = this.sanitizeTenantIdForPath(tenantId);
        return `cas_blobs/tenants/${safeTenant}/${sha256}${suffix}.${cleanExt}`;
    }

    public static buildGatewayUrl(
        scope: CasStorageScope,
        sha256: string,
        extension: string,
        tenantId?: string,
        variant?: CasMediaVariantKey
    ): string {
        const cleanExt = extension.replace(/^\.+/, '').toLowerCase() || 'bin';
        const suffix = variant && VALID_VARIANT_KEYS.has(variant) ? `_${variant}` : '';
        if (scope === 'SYMBOLOGY_MASTER') {
            return `/api/media/blob/symbology/${sha256}${suffix}.${cleanExt}`;
        }
        if (scope === 'GLOBAL_OEM') {
            return `/api/media/blob/global_oem/${sha256}${suffix}.${cleanExt}`;
        }
        if (!tenantId || !tenantId.trim()) {
            throw new Error('tenantId es obligatorio para URLs TENANT_PRIVATE en CAS.');
        }
        const safeTenant = encodeURIComponent(tenantId.trim());
        return `/api/media/blob/tenant/${safeTenant}/${sha256}${suffix}.${cleanExt}`;
    }

    /**
     * Consulta rápida de pre-vuelo (`0 bytes` subidos si el SHA-256 ya está en CAS con acceso permitido)
     */
    public static async preflightCheck(
        sha256: string,
        scope: CasStorageScope,
        tenantId?: string
    ): Promise<ExtendedDigestedMediaDescriptor | null> {
        if (!/^[a-f0-9]{64}$/i.test(sha256)) return null;
        const cleanHash = sha256.toLowerCase();
        const found = await this.lookupRegistryDocWithFallback(cleanHash, scope, tenantId, false);
        if (!found) return null;
        return this.mapRegistryDataToDescriptor(cleanHash, found.data, true);
    }

    /**
     * Resuelve metadatos en `media_registry` por SHA-256 verificando primero ID compuesto multi-tenant/global
     * y aplicando fallback de solo lectura a `.doc(sha256)`.
     */
    public static async resolveRegistryEntryBySha256(
        sha256: string,
        options?: {
            scope?: CasStorageScope | string;
            tenantId?: string;
            allowCrossTenantAudit?: boolean;
        }
    ): Promise<ExtendedDigestedMediaDescriptor | null> {
        if (!/^[a-f0-9]{64}$/i.test(sha256)) return null;
        const cleanHash = sha256.toLowerCase();
        const allowAudit = Boolean(options?.allowCrossTenantAudit);
        const cleanTenant = options?.tenantId?.trim() || undefined;

        if (options?.scope) {
            const directHit = await this.lookupRegistryDocWithFallback(
                cleanHash,
                options.scope,
                cleanTenant,
                allowAudit
            );
            if (directHit) {
                return this.mapRegistryDataToDescriptor(cleanHash, directHit.data, true);
            }
            if (allowAudit && String(options.scope).toUpperCase() === 'TENANT_PRIVATE') {
                const auditQuery = await db
                    .collection(this.REGISTRY_COLLECTION)
                    .where('sha256', '==', cleanHash)
                    .limit(5)
                    .get();
                const privateDoc = auditQuery.docs.find(
                    (d) => String(d.data()?.scope || '').toUpperCase() === 'TENANT_PRIVATE'
                );
                if (privateDoc) {
                    return this.mapRegistryDataToDescriptor(cleanHash, privateDoc.data(), true);
                }
            }
            return null;
        }

        // Sin scope explícito: 1) tenant activo (si aplica), 2) ámbitos globales, 3) fallback legacy `.doc(sha256)`, 4) variantes != full
        if (cleanTenant) {
            const tenantCompositeId = buildMediaRegistryDocId(cleanHash, 'TENANT_PRIVATE', cleanTenant);
            const tenantSnap = await db.collection(this.REGISTRY_COLLECTION).doc(tenantCompositeId).get();
            if (tenantSnap.exists) {
                return this.mapRegistryDataToDescriptor(cleanHash, tenantSnap.data()!, true);
            }
            for (const candidateVar of NON_FULL_VARIANT_KEYS) {
                const varDocId = buildMediaRegistryDocId(cleanHash, 'TENANT_PRIVATE', cleanTenant, candidateVar);
                const varSnap = await db.collection(this.REGISTRY_COLLECTION).doc(varDocId).get();
                if (varSnap.exists) {
                    return this.mapRegistryDataToDescriptor(cleanHash, varSnap.data()!, true);
                }
            }
        }

        for (const globalScope of ['GLOBAL_OEM', 'SYMBOLOGY_MASTER'] as const) {
            const globalCompositeId = buildMediaRegistryDocId(cleanHash, globalScope);
            const globalSnap = await db.collection(this.REGISTRY_COLLECTION).doc(globalCompositeId).get();
            if (globalSnap.exists) {
                return this.mapRegistryDataToDescriptor(cleanHash, globalSnap.data()!, true);
            }
        }

        const legacySnap = await db.collection(this.REGISTRY_COLLECTION).doc(cleanHash).get();
        if (legacySnap.exists) {
            const legacyData = legacySnap.data()!;
            const legacyScope = String(legacyData.scope || '').toUpperCase();
            if (legacyScope === 'TENANT_PRIVATE') {
                const legacyTenant = String(legacyData.tenantId || legacyData.tenant_id || '').trim();
                if (allowAudit || (cleanTenant && legacyTenant && cleanTenant === legacyTenant)) {
                    return this.mapRegistryDataToDescriptor(cleanHash, legacyData, true);
                }
            } else {
                return this.mapRegistryDataToDescriptor(cleanHash, legacyData, true);
            }
        }

        if (allowAudit) {
            const auditSnap = await db
                .collection(this.REGISTRY_COLLECTION)
                .where('sha256', '==', cleanHash)
                .limit(1)
                .get();
            if (!auditSnap.empty) {
                return this.mapRegistryDataToDescriptor(cleanHash, auditSnap.docs[0].data(), true);
            }
        }

        return null;
    }

    /**
     * Busca cuasi-duplicados visuales por `phashHex` (distancia Hamming <= umbral unificado `6`)
     * dentro del mismo ámbito (`tenantId` + `projectId` opcional + `variant` opcional).
     */
    public static async findNearDuplicateByPhash(
        phashHex: string,
        scope: CasStorageScope,
        tenantId?: string,
        maxHamming: number = UNIFIED_PHASH_HAMMING_THRESHOLD,
        projectId?: string,
        variant?: CasMediaVariantKey
    ): Promise<ExtendedDigestedMediaDescriptor | null> {
        const normalizedPhash = String(phashHex || '').trim().toLowerCase();
        if (!normalizedPhash || normalizedPhash.length !== 16) return null;

        const cleanTenant = String(tenantId || '').trim();
        const cleanProjectId = String(projectId || '').trim();
        // Fail-closed multi-tenant: JAMÁS ejecutar búsqueda perceptual TENANT_PRIVATE sin tenantId explícito
        if (scope === 'TENANT_PRIVATE' && !cleanTenant) {
            return null;
        }
        // Evitar falsos positivos perceptuales en imágenes planas sin gradiente dentro de TENANT_PRIVATE
        if (
            scope === 'TENANT_PRIVATE' &&
            (normalizedPhash === '0000000000000000' || normalizedPhash === 'ffffffffffffffff')
        ) {
            return null;
        }

        try {
            // Alineado a los índices compuestos `(tenantId, scope, projectId, variant)` y `(scope, ...)`,
            // con fallback seguro a predicado simple si un mock en tests no soporta encadenar `.where()`
            // o aún no existe el índice en emulador.
            let snap: FirebaseFirestore.QuerySnapshot | null = null;
            try {
                let compositeQuery: FirebaseFirestore.Query =
                    scope === 'TENANT_PRIVATE'
                        ? db
                              .collection(this.REGISTRY_COLLECTION)
                              .where('tenantId', '==', cleanTenant)
                              .where('scope', '==', scope)
                        : db.collection(this.REGISTRY_COLLECTION).where('scope', '==', scope);
                if (scope === 'TENANT_PRIVATE' && cleanProjectId) {
                    compositeQuery = compositeQuery.where('projectId', '==', cleanProjectId);
                }
                if (variant) {
                    compositeQuery = compositeQuery.where('variant', '==', variant);
                }
                snap = await compositeQuery.limit(PHASH_NEAR_DUP_SCAN_LIMIT).get();
            } catch {
                const fallbackQuery: FirebaseFirestore.Query =
                    scope === 'TENANT_PRIVATE'
                        ? db.collection(this.REGISTRY_COLLECTION).where('tenantId', '==', cleanTenant)
                        : db.collection(this.REGISTRY_COLLECTION).where('scope', '==', scope);
                snap = await fallbackQuery.limit(PHASH_NEAR_DUP_SCAN_LIMIT).get();
            }

            const requestedVariant = normalizeVariantForMatch(variant);
            const matchedCandidates: Array<{
                docId: string;
                data: Record<string, any>;
                sha256: string;
                createdAt: string;
                dist: number;
            }> = [];

            for (const docSnap of snap.docs) {
                const d = docSnap.data() || {};
                if (d.status === 'DELETED' || d.deleted === true || d.active === false) continue;
                const docScope = String(d.scope || '').trim().toUpperCase();
                if (docScope !== scope) continue;
                if (scope === 'TENANT_PRIVATE') {
                    const docTenant = String(d.tenantId || d.tenant_id || '').trim();
                    if (!docTenant || docTenant !== cleanTenant) continue;
                    if (cleanProjectId) {
                        const docProjectId = String(d.projectId || '').trim();
                        const docProjectIds = Array.isArray(d.projectIds)
                            ? d.projectIds.map((p: unknown) => String(p || '').trim()).filter(Boolean)
                            : [];
                        if (docProjectId !== cleanProjectId && !docProjectIds.includes(cleanProjectId)) {
                            continue;
                        }
                    }
                }
                const docVariant = normalizeVariantForMatch(d.variant);
                if (docVariant !== requestedVariant) continue;
                if (!d.phashHex) continue;
                const dist = MediaDigestorServer.hammingDistanceHex64(normalizedPhash, d.phashHex);
                if (dist <= maxHamming) {
                    const realSha = String(d.sha256 || docSnap.id).trim().toLowerCase();
                    const createdAt =
                        typeof d.createdAt === 'string' && d.createdAt.trim()
                            ? d.createdAt.trim()
                            : '9999-12-31T23:59:59.999Z';
                    matchedCandidates.push({
                        docId: docSnap.id,
                        data: d,
                        sha256: realSha,
                        createdAt,
                        dist,
                    });
                }
            }

            if (matchedCandidates.length > 0) {
                // Orden determinista en memoria sin requerir índices compuestos adicionales en Firestore:
                // 1) menor distancia Hamming, 2) createdAt más antiguo, 3) sha256 asc, 4) docId asc.
                matchedCandidates.sort(
                    (a, b) =>
                        a.dist - b.dist ||
                        a.createdAt.localeCompare(b.createdAt) ||
                        a.sha256.localeCompare(b.sha256) ||
                        a.docId.localeCompare(b.docId)
                );
                const best = matchedCandidates[0];
                await db
                    .collection(this.REGISTRY_COLLECTION)
                    .doc(best.docId)
                    .set(
                        {
                            refCount: FieldValue.increment(1),
                            lastReferencedAt: new Date().toISOString(),
                        },
                        { merge: true }
                    )
                    .catch(() => {});
                return this.mapRegistryDataToDescriptor(best.sha256, best.data, true, best.sha256);
            }
        } catch {
            // Si falta índice en emulador, no bloquear escritura
        }
        return null;
    }

    /**
     * Busca una entrada activa existente en `media_registry` por `rawInputSha256` dentro del mismo
     * ámbito/tenant, perfil compatible y variante (`full` vs `hd_cad` vs `thumb` vs `medium`)
     * para evitar colisiones entre variantes derivadas del mismo archivo crudo.
     */
    public static async findActiveByRawInputSha256(
        rawInputSha256: string,
        scope: CasStorageScope,
        tenantId?: string,
        profile?: ExtendedMediaDigestionProfile,
        variant?: CasMediaVariantKey
    ): Promise<{ docId: string; data: Record<string, any> } | null> {
        const cleanRawHash = String(rawInputSha256 || '').trim().toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(cleanRawHash)) return null;

        const cleanTenant = String(tenantId || '').trim();
        if (scope === 'TENANT_PRIVATE' && !cleanTenant) {
            return null;
        }

        const requestedVariant = normalizeVariantForMatch(variant);

        try {
            // Alineado al índice compuesto `(scope, tenantId, rawInputSha256)`, con fallback seguro
            // si un mock en tests no soporta encadenar múltiples `.where()` o falta índice en emulador.
            let snap: FirebaseFirestore.QuerySnapshot | null = null;
            try {
                let compositeQuery: FirebaseFirestore.Query = db
                    .collection(this.REGISTRY_COLLECTION)
                    .where('scope', '==', scope);
                if (scope === 'TENANT_PRIVATE') {
                    compositeQuery = compositeQuery.where('tenantId', '==', cleanTenant);
                }
                compositeQuery = compositeQuery.where('rawInputSha256', '==', cleanRawHash);
                snap = await compositeQuery.limit(30).get();
            } catch {
                snap = await db
                    .collection(this.REGISTRY_COLLECTION)
                    .where('rawInputSha256', '==', cleanRawHash)
                    .limit(30)
                    .get();
            }

            const matched: Array<{ docId: string; data: Record<string, any>; createdAt: string; sha256: string }> = [];

            for (const docSnap of snap.docs) {
                const d = docSnap.data() || {};
                const docScope = String(d.scope || '').trim().toUpperCase();
                if (docScope !== scope) continue;

                if (scope === 'TENANT_PRIVATE') {
                    const docTenant = String(d.tenantId || d.tenant_id || '').trim();
                    if (!docTenant || docTenant !== cleanTenant) continue;
                }

                if (d.status === 'DELETED' || d.deleted === true || d.active === false) {
                    continue;
                }

                const docVariant = normalizeVariantForMatch(d.variant);
                if (docVariant !== requestedVariant) {
                    continue;
                }

                if (profile) {
                    if (profile === 'IMAGE_CAD_SHARP') {
                        const isDocCad =
                            String(d.digestionProfile || '') === 'IMAGE_CAD_SHARP' ||
                            String(d.profile || '') === 'IMAGE_CAD_SHARP';
                        if (!isDocCad) continue;
                    } else if (d.profile) {
                        if (String(d.profile) !== String(profile)) continue;
                        if (String(d.digestionProfile || '') === 'IMAGE_CAD_SHARP') continue;
                    }
                }

                const existingSha = String(d.sha256 || '').trim().toLowerCase();
                if (!/^[a-f0-9]{64}$/.test(existingSha) || !d.storagePath || !d.downloadUrl) {
                    continue;
                }

                matched.push({
                    docId: docSnap.id,
                    data: d,
                    sha256: existingSha,
                    createdAt:
                        typeof d.createdAt === 'string' && d.createdAt.trim()
                            ? d.createdAt.trim()
                            : '9999-12-31T23:59:59.999Z',
                });
            }

            if (matched.length > 0) {
                matched.sort(
                    (a, b) =>
                        a.createdAt.localeCompare(b.createdAt) ||
                        a.sha256.localeCompare(b.sha256) ||
                        a.docId.localeCompare(b.docId)
                );
                return { docId: matched[0].docId, data: matched[0].data };
            }
        } catch {
            // Si falta índice o el mock no soporta query por rawInputSha256, no bloquear persistencia
        }

        return null;
    }

    /**
     * Persiste un binario ya digerido por `MediaDigestorServer` en Cloud Storage CAS + `media_registry`
     */
    public static async persistDigestedBinary(
        digested: DigestedBinaryOutput,
        options: PersistDigestedOptions
    ): Promise<ExtendedDigestedMediaDescriptor> {
        const isLegalMiningProfile = digested.profile === 'PDF_LEGAL_MINING';
        if (isLegalMiningProfile && options.scope !== 'TENANT_PRIVATE') {
            const scopeErr = new Error(
                'PDF_LEGAL_MINING_SCOPE_FORBIDDEN: El perfil PDF_LEGAL_MINING es exclusivo de TENANT_PRIVATE y prohíbe promoción a GLOBAL_OEM o SYMBOLOGY_MASTER.'
            ) as Error & { code?: string };
            scopeErr.code = 'PDF_LEGAL_MINING_SCOPE_FORBIDDEN';
            throw scopeErr;
        }

        const cleanHash = digested.sha256.toLowerCase();
        const cleanRawInputHash =
            typeof digested.rawInputSha256 === 'string' &&
            /^[a-f0-9]{64}$/i.test(digested.rawInputSha256.trim())
                ? digested.rawInputSha256.trim().toLowerCase()
                : undefined;
        const cleanProjectId = options.projectId?.trim() || undefined;
        const resolvedAccessTier: MediaAccessTier | undefined =
            options.scope === 'TENANT_PRIVATE'
                ? normalizeAccessTier(options.accessTier) ||
                  (isLegalMiningProfile
                      ? cleanProjectId
                          ? 'PROJECT_SCOPED'
                          : 'CONTRACTUAL_PRIVATE'
                      : cleanProjectId
                      ? 'PROJECT_SCOPED'
                      : 'TENANT_OPERATIONAL')
                : undefined;

        const nonFullVariant = resolveNonFullVariant(options.variant);

        // 1. Verificar hit exacto SHA-256 (ID compuesto con sufijo de variante para variantes != full + fallback legacy)
        const existingLookup = await this.lookupRegistryDocWithFallback(
            cleanHash,
            options.scope,
            options.tenantId,
            false,
            options.variant
        );
        if (existingLookup) {
            const existingTier = normalizeAccessTier(existingLookup.data.accessTier);
            const effectiveTier =
                resolvedAccessTier &&
                (!existingTier || ACCESS_TIER_RANK[resolvedAccessTier] > ACCESS_TIER_RANK[existingTier])
                    ? resolvedAccessTier
                    : existingTier;
            const existingProjectIds = Array.isArray(existingLookup.data.projectIds)
                ? existingLookup.data.projectIds
                      .map((p: unknown) => String(p || '').trim())
                      .filter(Boolean)
                : [];
            const mergedProjectIds = Array.from(
                new Set([
                    ...existingProjectIds,
                    ...(typeof existingLookup.data.projectId === 'string' &&
                    existingLookup.data.projectId.trim()
                        ? [existingLookup.data.projectId.trim()]
                        : []),
                    ...(options.scope === 'TENANT_PRIVATE' && cleanProjectId ? [cleanProjectId] : []),
                ])
            );
            const effectiveProjectId =
                (typeof existingLookup.data.projectId === 'string' && existingLookup.data.projectId.trim()) ||
                cleanProjectId;

            if (!existingLookup.isLegacyFallback) {
                const updatePatch: Record<string, any> = {
                    refCount: FieldValue.increment(1),
                    lastReferencedAt: new Date().toISOString(),
                };
                if (effectiveTier && effectiveTier !== existingTier) {
                    updatePatch.accessTier = effectiveTier;
                }
                if (options.scope === 'TENANT_PRIVATE' && cleanProjectId) {
                    if (!existingLookup.data.projectId) {
                        updatePatch.projectId = cleanProjectId;
                    }
                    updatePatch.projectIds = FieldValue.arrayUnion(cleanProjectId);
                }
                if (cleanRawInputHash && !existingLookup.data.rawInputSha256) {
                    updatePatch.rawInputSha256 = cleanRawInputHash;
                }
                await db
                    .collection(this.REGISTRY_COLLECTION)
                    .doc(existingLookup.docId)
                    .set(updatePatch, { merge: true })
                    .catch(() => {});
            }
            return this.mapRegistryDataToDescriptor(
                cleanHash,
                {
                    ...existingLookup.data,
                    ...(cleanRawInputHash && !existingLookup.data.rawInputSha256
                        ? { rawInputSha256: cleanRawInputHash }
                        : {}),
                    ...(effectiveTier ? { accessTier: effectiveTier } : {}),
                    ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
                    ...(mergedProjectIds.length > 0 ? { projectIds: mergedProjectIds } : {}),
                },
                true
            );
        }

        // 1.5. Verificar deduplicación activa por `rawInputSha256` dentro del mismo tenant/scope, perfil y variante
        if (cleanRawInputHash) {
            const existingRawHit = await this.findActiveByRawInputSha256(
                cleanRawInputHash,
                options.scope,
                options.tenantId,
                digested.profile,
                options.variant
            );
            if (existingRawHit) {
                const existingSha = String(existingRawHit.data.sha256).trim().toLowerCase();
                const existingTier = normalizeAccessTier(existingRawHit.data.accessTier);
                const effectiveTier =
                    resolvedAccessTier &&
                    (!existingTier || ACCESS_TIER_RANK[resolvedAccessTier] > ACCESS_TIER_RANK[existingTier])
                        ? resolvedAccessTier
                        : existingTier;
                const existingProjectIds = Array.isArray(existingRawHit.data.projectIds)
                    ? existingRawHit.data.projectIds
                          .map((p: unknown) => String(p || '').trim())
                          .filter(Boolean)
                    : [];
                const mergedProjectIds = Array.from(
                    new Set([
                        ...existingProjectIds,
                        ...(typeof existingRawHit.data.projectId === 'string' &&
                        existingRawHit.data.projectId.trim()
                            ? [existingRawHit.data.projectId.trim()]
                            : []),
                        ...(options.scope === 'TENANT_PRIVATE' && cleanProjectId ? [cleanProjectId] : []),
                    ])
                );
                const effectiveProjectId =
                    (typeof existingRawHit.data.projectId === 'string' &&
                        existingRawHit.data.projectId.trim()) ||
                    cleanProjectId;

                const updatePatch: Record<string, any> = {
                    refCount: FieldValue.increment(1),
                    lastReferencedAt: new Date().toISOString(),
                };
                if (effectiveTier && effectiveTier !== existingTier) {
                    updatePatch.accessTier = effectiveTier;
                }
                if (options.scope === 'TENANT_PRIVATE' && cleanProjectId) {
                    if (!existingRawHit.data.projectId) {
                        updatePatch.projectId = cleanProjectId;
                    }
                    updatePatch.projectIds = FieldValue.arrayUnion(cleanProjectId);
                }
                await db
                    .collection(this.REGISTRY_COLLECTION)
                    .doc(existingRawHit.docId)
                    .set(updatePatch, { merge: true })
                    .catch(() => {});

                return this.mapRegistryDataToDescriptor(
                    existingSha,
                    {
                        ...existingRawHit.data,
                        ...(effectiveTier ? { accessTier: effectiveTier } : {}),
                        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
                        ...(mergedProjectIds.length > 0 ? { projectIds: mergedProjectIds } : {}),
                    },
                    true
                );
            }
        }

        // 2. Verificar cuasi-duplicado perceptual (`dHash` 64-bit) unificado Hamming <= 6
        if (options.enablePerceptualDedup !== false && digested.phashHex) {
            if (options.scope === 'GLOBAL_OEM' || options.scope === 'SYMBOLOGY_MASTER') {
                const nearHit = await this.findNearDuplicateByPhash(
                    digested.phashHex,
                    options.scope,
                    undefined,
                    options.nearDuplicateHammingThreshold ?? UNIFIED_PHASH_HAMMING_THRESHOLD,
                    undefined,
                    options.variant
                );
                if (nearHit) {
                    return nearHit;
                }
            } else if (options.scope === 'TENANT_PRIVATE' && options.tenantId?.trim()) {
                const nearHit = await this.findNearDuplicateByPhash(
                    digested.phashHex,
                    'TENANT_PRIVATE',
                    options.tenantId.trim(),
                    options.nearDuplicateHammingThreshold ?? UNIFIED_PHASH_HAMMING_THRESHOLD,
                    cleanProjectId,
                    options.variant
                );
                if (nearHit) {
                    return nearHit;
                }
            }
        }

        const storagePath = this.buildStoragePath(
            options.scope,
            cleanHash,
            digested.extension,
            options.tenantId,
            nonFullVariant
        );
        const downloadUrl = this.buildGatewayUrl(
            options.scope,
            cleanHash,
            digested.extension,
            options.tenantId,
            nonFullVariant
        );

        const isPublicImmutable = options.scope === 'GLOBAL_OEM' || options.scope === 'SYMBOLOGY_MASTER';
        const isTechnicalDerivedImage =
            !isPublicImmutable &&
            (digested.mimeType === 'image/webp' ||
                digested.mimeType === 'image/png' ||
                digested.mimeType === 'image/avif') &&
            !isLegalMiningProfile &&
            resolvedAccessTier !== 'CONTRACTUAL_PRIVATE' &&
            (options.mediaOrigin === 'EXTRACTED_PROJECT_MEDIA' ||
                options.variant === 'thumb' ||
                options.variant === 'medium' ||
                options.variant === 'full' ||
                options.variant === 'hd_cad' ||
                Boolean(options.mediaClass));
        const isStrictNoStorePrivate =
            !isPublicImmutable &&
            !isTechnicalDerivedImage &&
            (isLegalMiningProfile ||
                resolvedAccessTier === 'CONTRACTUAL_PRIVATE' ||
                resolvedAccessTier === 'PROJECT_SCOPED' ||
                digested.mimeType === 'application/pdf');
        const cacheControl = isPublicImmutable
            ? 'public, max-age=31536000, immutable'
            : isTechnicalDerivedImage
            ? 'private, max-age=3600'
            : isStrictNoStorePrivate
            ? 'private, no-store'
            : 'private, max-age=3600';

        const bucket = storage.bucket();
        const file = bucket.file(storagePath);
        await file.save(digested.buffer, {
            resumable: false,
            contentType: digested.mimeType,
            metadata: {
                cacheControl,
                metadata: {
                    sha256: cleanHash,
                    rawInputSha256: cleanRawInputHash || '',
                    phashHex: digested.phashHex || '',
                    profile: digested.profile,
                    scope: options.scope,
                    tenantId: options.tenantId || '',
                    accessTier: resolvedAccessTier || '',
                    projectId: cleanProjectId || '',
                },
            },
        });

        const nowIso = new Date().toISOString();
        const trueOriginalBytes = Math.max(
            Number(options.clientOriginalBytes || 0),
            Number(digested.originalBytes || 0),
            Number(digested.optimizedBytes || 0)
        );
        const finalOptimizedBytes = Number(digested.optimizedBytes || 0);
        const trueSavingsRatio =
            trueOriginalBytes > 0
                ? Math.max(
                      0,
                      Number(((trueOriginalBytes - finalOptimizedBytes) / trueOriginalBytes).toFixed(4))
                  )
                : Number(digested.savingsRatio || 0);
        const trueSavingsPct = Number((trueSavingsRatio * 100).toFixed(1));

        const initialProjectIds =
            options.scope === 'TENANT_PRIVATE' && cleanProjectId ? [cleanProjectId] : [];
        const registryDocId = buildMediaRegistryDocId(
            cleanHash,
            options.scope,
            options.tenantId,
            nonFullVariant
        );

        const initialVariants: CasVariantsMap = {
            ...(sanitizeVariantsMap(options.variants) || {}),
        };
        const selfFormat = resolveFormatFromExtensionOrMime(digested.extension, digested.mimeType);
        if (options.variant && selfFormat) {
            initialVariants[options.variant] = {
                ...(initialVariants[options.variant] || {}),
                [selfFormat]: {
                    sha256: cleanHash,
                    storagePath,
                    downloadUrl,
                    mimeType: digested.mimeType,
                    extension: digested.extension,
                    bytes: finalOptimizedBytes,
                    ...(digested.width ? { width: digested.width } : {}),
                    ...(digested.height ? { height: digested.height } : {}),
                },
            };
        }
        if (options.thumbSha256 && options.thumbStoragePath) {
            const cleanThumbSha = options.thumbSha256.trim().toLowerCase();
            let resolvedThumbBytes =
                typeof options.thumbBytes === 'number' &&
                Number.isFinite(options.thumbBytes) &&
                options.thumbBytes > 0
                    ? Math.round(options.thumbBytes)
                    : Number(initialVariants.thumb?.webp?.bytes || 0);
            let resolvedThumbWidth =
                typeof options.thumbWidth === 'number' && options.thumbWidth > 0
                    ? Math.round(options.thumbWidth)
                    : initialVariants.thumb?.webp?.width;
            let resolvedThumbHeight =
                typeof options.thumbHeight === 'number' && options.thumbHeight > 0
                    ? Math.round(options.thumbHeight)
                    : initialVariants.thumb?.webp?.height;
            let resolvedThumbMime = options.thumbMimeType || 'image/webp';
            let resolvedThumbExt = (options.thumbExtension || 'webp').replace(/^\.+/, '').toLowerCase();

            // Si no se proveyó `thumbBytes` explícito, resolver tamaño real desde `media_registry` o Storage (nunca registrar 0 silenciosamente)
            if (resolvedThumbBytes <= 0 && /^[a-f0-9]{64}$/.test(cleanThumbSha)) {
                try {
                    const thumbDoc =
                        (await this.lookupRegistryDocWithFallback(
                            cleanThumbSha,
                            options.scope,
                            options.tenantId,
                            false,
                            'thumb'
                        )) ||
                        (await this.lookupRegistryDocWithFallback(
                            cleanThumbSha,
                            options.scope,
                            options.tenantId,
                            false
                        ));
                    if (thumbDoc?.data) {
                        const docBytes = Number(thumbDoc.data.optimizedBytes || 0);
                        if (Number.isFinite(docBytes) && docBytes > 0) {
                            resolvedThumbBytes = Math.round(docBytes);
                        }
                        if (!resolvedThumbWidth && typeof thumbDoc.data.width === 'number' && thumbDoc.data.width > 0) {
                            resolvedThumbWidth = Math.round(thumbDoc.data.width);
                        }
                        if (!resolvedThumbHeight && typeof thumbDoc.data.height === 'number' && thumbDoc.data.height > 0) {
                            resolvedThumbHeight = Math.round(thumbDoc.data.height);
                        }
                        if (typeof thumbDoc.data.mimeType === 'string' && thumbDoc.data.mimeType.trim()) {
                            resolvedThumbMime = thumbDoc.data.mimeType.trim().toLowerCase();
                        }
                        if (typeof thumbDoc.data.extension === 'string' && thumbDoc.data.extension.trim()) {
                            resolvedThumbExt = thumbDoc.data.extension.replace(/^\.+/, '').trim().toLowerCase();
                        }
                    }
                } catch {
                    // Continuar al fallback de metadatos del blob
                }
            }

            if (resolvedThumbBytes <= 0) {
                try {
                    const [thumbMeta] = await bucket.file(options.thumbStoragePath).getMetadata();
                    const metaSize = Number(thumbMeta?.size || 0);
                    if (Number.isFinite(metaSize) && metaSize > 0) {
                        resolvedThumbBytes = Math.round(metaSize);
                    }
                } catch {
                    // Si el storage es mock sin metadata, conservar valor disponible
                }
            }

            const thumbFormat: CasMediaFormatKey =
                resolveFormatFromExtensionOrMime(resolvedThumbExt, resolvedThumbMime) || 'webp';
            initialVariants.thumb = {
                ...(initialVariants.thumb || {}),
                [thumbFormat]: {
                    sha256: cleanThumbSha,
                    storagePath: options.thumbStoragePath,
                    ...(options.thumbDownloadUrl ? { downloadUrl: options.thumbDownloadUrl } : {}),
                    mimeType: resolvedThumbMime,
                    extension: resolvedThumbExt || thumbFormat,
                    bytes: resolvedThumbBytes,
                    ...(resolvedThumbWidth ? { width: resolvedThumbWidth } : {}),
                    ...(resolvedThumbHeight ? { height: resolvedThumbHeight } : {}),
                },
            };
        }
        const hasInitialVariants = Object.keys(initialVariants).length > 0;

        const contractProfile =
            digested.profile === 'IMAGE_CAD_SHARP' ? 'IMAGE_TECHNICAL_HD' : digested.profile;

        const registryDoc: Record<string, any> = {
            sha256: cleanHash,
            rawInputSha256: cleanRawInputHash || null,
            phashHex: digested.phashHex || null,
            scope: options.scope,
            tenantId: options.scope === 'TENANT_PRIVATE' ? (options.tenantId || '').trim() : null,
            tenant_id: options.scope === 'TENANT_PRIVATE' ? (options.tenantId || '').trim() : null,
            accessTier: resolvedAccessTier || null,
            projectId: options.scope === 'TENANT_PRIVATE' && cleanProjectId ? cleanProjectId : null,
            projectIds: initialProjectIds,
            profile: contractProfile,
            ...(digested.profile === 'IMAGE_CAD_SHARP' ? { digestionProfile: 'IMAGE_CAD_SHARP' } : {}),
            mimeType: digested.mimeType,
            extension: digested.extension,
            originalFilename: (options.originalFilename || '').slice(0, 240),
            originalBytes: trueOriginalBytes,
            optimizedBytes: finalOptimizedBytes,
            savingsRatio: trueSavingsRatio,
            savingsPct: trueSavingsPct,
            width: digested.width || null,
            height: digested.height || null,
            pageCount: digested.pageCount || null,
            resampledPages: digested.resampledPages ?? null,
            preservedVectorPages: digested.preservedVectorPages ?? null,
            storagePath,
            downloadUrl,
            ...(options.variant ? { variant: options.variant } : {}),
            ...(hasInitialVariants ? { variants: initialVariants } : {}),
            ...(options.mediaClass ? { mediaClass: options.mediaClass } : {}),
            ...(options.mediaOrigin ? { mediaOrigin: options.mediaOrigin } : {}),
            ...(options.thumbSha256 ? { thumbSha256: options.thumbSha256 } : {}),
            ...(options.thumbDownloadUrl ? { thumbDownloadUrl: options.thumbDownloadUrl } : {}),
            ...(options.thumbStoragePath ? { thumbStoragePath: options.thumbStoragePath } : {}),
            refCount: 1,
            createdBy: options.actorUid || 'system',
            createdAt: nowIso,
            lastReferencedAt: nowIso,
        };

        await db.collection(this.REGISTRY_COLLECTION).doc(registryDocId).set(registryDoc, { merge: true });

        if (options.tenantId) {
            TenantMetricsService.recordCasDigestion({
                accountId: options.tenantId,
                originalBytes: trueOriginalBytes,
                optimizedBytes: finalOptimizedBytes,
            }).catch(() => {});
        }

        return {
            sha256: cleanHash,
            ...(cleanRawInputHash ? { rawInputSha256: cleanRawInputHash } : {}),
            phashHex: digested.phashHex,
            scope: options.scope,
            tenantId: options.tenantId,
            accessTier: resolvedAccessTier,
            projectId: options.scope === 'TENANT_PRIVATE' ? cleanProjectId : undefined,
            ...(initialProjectIds.length > 0 ? { projectIds: initialProjectIds } : {}),
            profile: contractProfile,
            ...(digested.profile === 'IMAGE_CAD_SHARP' ? { digestionProfile: 'IMAGE_CAD_SHARP' as ExtendedMediaDigestionProfile } : {}),
            mimeType: digested.mimeType,
            extension: digested.extension,
            originalFilename: options.originalFilename,
            originalBytes: trueOriginalBytes,
            optimizedBytes: finalOptimizedBytes,
            savingsRatio: trueSavingsRatio,
            savingsPct: trueSavingsPct,
            width: digested.width,
            height: digested.height,
            pageCount: digested.pageCount,
            resampledPages: digested.resampledPages,
            preservedVectorPages: digested.preservedVectorPages,
            storagePath,
            downloadUrl,
            ...(options.variant ? { variant: options.variant } : {}),
            ...(hasInitialVariants ? { variants: initialVariants } : {}),
            ...(options.mediaClass ? { mediaClass: options.mediaClass } : {}),
            ...(options.mediaOrigin ? { mediaOrigin: options.mediaOrigin } : {}),
            ...(options.thumbSha256 ? { thumbSha256: options.thumbSha256 } : {}),
            ...(options.thumbDownloadUrl ? { thumbDownloadUrl: options.thumbDownloadUrl } : {}),
            ...(options.thumbStoragePath ? { thumbStoragePath: options.thumbStoragePath } : {}),
            deduplicatedHit: false,
            createdAt: nowIso,
        };
    }

    /**
     * Pipeline completo en un paso: Digerir binario crudo + Persistir en CAS con deduplicación
     */
    public static async digestAndStore(
        rawBuffer: Buffer,
        mimeType: string,
        profile: ExtendedMediaDigestionProfile,
        options: PersistDigestedOptions & { enableSelectiveRaster?: boolean }
    ): Promise<{ descriptor: ExtendedDigestedMediaDescriptor; digested: DigestedBinaryOutput }> {
        if (profile === 'PDF_LEGAL_MINING' && options.scope !== 'TENANT_PRIVATE') {
            const scopeErr = new Error(
                'PDF_LEGAL_MINING_SCOPE_FORBIDDEN: El perfil PDF_LEGAL_MINING es exclusivo de TENANT_PRIVATE y prohíbe promoción a GLOBAL_OEM o SYMBOLOGY_MASTER.'
            ) as Error & { code?: string };
            scopeErr.code = 'PDF_LEGAL_MINING_SCOPE_FORBIDDEN';
            throw scopeErr;
        }
        const digested = await MediaDigestorServer.digestAny(rawBuffer, mimeType, profile, {
            enableSelectiveRaster: options.enableSelectiveRaster,
            variant: options.variant,
            maxDim: options.maxDim,
        });
        const descriptor = await this.persistDigestedBinary(digested, options);
        return { descriptor, digested };
    }

    private static async resolveEffectiveStoragePath(
        storagePathOrSha256: string,
        options?: {
            scope?: CasStorageScope | string;
            tenantId?: string;
            allowCrossTenantAudit?: boolean;
        }
    ): Promise<string | null> {
        const trimmed = String(storagePathOrSha256 || '').trim();
        if (!trimmed) return null;

        let candidatePath: string | null = null;
        if (!trimmed.includes('/') && !trimmed.includes('\\') && /^[a-f0-9]{64}$/i.test(trimmed)) {
            const entry = await this.resolveRegistryEntryBySha256(trimmed, options);
            candidatePath = entry?.storagePath || null;
        } else {
            candidatePath = trimmed;
        }

        if (!candidatePath) return null;

        const cleanPath = this.normalizeAndValidateStoragePath(candidatePath);
        if (!cleanPath) return null;

        if (!this.isAllowedPathForOptions(cleanPath, options)) {
            return null;
        }

        return cleanPath;
    }

    /**
     * Abre un stream de lectura directo desde Cloud Storage tras validar existencia/metadatos
     * con 1 sola llamada `getMetadata()`, evitando cargar binarios de hasta 120 MB en RAM.
     */
    public static async openCasBlobStream(
        storagePathOrSha256: string,
        options?: {
            scope?: CasStorageScope | string;
            tenantId?: string;
            allowCrossTenantAudit?: boolean;
        }
    ): Promise<CasBlobStreamHandle | null> {
        try {
            const resolvedPath = await this.resolveEffectiveStoragePath(storagePathOrSha256, options);
            if (!resolvedPath) return null;

            const file = storage.bucket().file(resolvedPath);
            const [metadata] = await file.getMetadata();
            const rawSize = metadata.size !== undefined ? Number(metadata.size) : undefined;
            const contentLength =
                typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
                    ? rawSize
                    : undefined;

            const stream = file.createReadStream();
            return {
                stream,
                contentType: metadata.contentType || 'application/octet-stream',
                cacheControl: metadata.cacheControl || undefined,
                contentLength,
                etag: metadata.etag || undefined,
                storagePath: resolvedPath,
            };
        } catch {
            return null;
        }
    }

    /**
     * Registra de forma atómica una variante derivada (`hd_cad`, `avif`, `medium`, etc.)
     * en `media_registry.variants[variant][format]` preservando las demás entradas.
     */
    public static async registerMediaVariant(input: {
        sha256: string;
        scope: CasStorageScope;
        tenantId?: string;
        variant: CasMediaVariantKey;
        format: CasMediaFormatKey;
        entry: CasVariantEntry;
    }): Promise<void> {
        const cleanHash = String(input.sha256 || '').trim().toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(cleanHash)) {
            throw new Error('SHA-256 inválido al registrar variante multimedia.');
        }
        const docId = buildMediaRegistryDocId(cleanHash, input.scope, input.tenantId);
        await db
            .collection(this.REGISTRY_COLLECTION)
            .doc(docId)
            .set(
                {
                    variants: {
                        [input.variant]: {
                            [input.format]: input.entry,
                        },
                    },
                    lastReferencedAt: new Date().toISOString(),
                },
                { merge: true }
            );
    }

    /**
     * Encola transcodificación AVIF asíncrona (Cloud Tasks OIDC en `CLOUD_TASKS_LOCATION` = `southamerica-east1`)
     * con payload ESTRICTAMENTE Zero-PII `{ sha256, tenantId, variant }`.
     *
     * Reglas:
     * - Exclusivo para fotos no-CAD (`SITE_PHOTO`) con `optimizedBytes > 150_000` en formato `image/webp`.
     * - CERO fallback silencioso `setImmediate` en producción (`NODE_ENV === 'production'`).
     */
    public static async enqueueAvifTranscodeIfEligible(input: {
        sha256: string;
        tenantId: string;
        variant: CasMediaVariantKey;
        optimizedBytes: number;
        mediaClass?: string;
        mimeType?: string;
    }): Promise<{
        enqueued: boolean;
        mode: 'CLOUD_TASKS_OIDC' | 'SKIPPED_INELIGIBLE' | 'SKIPPED_NON_PROD';
        reason?: string;
        payload?: AvifTranscodeZeroPiiPayload;
    }> {
        const cleanSha = String(input.sha256 || '').trim().toLowerCase();
        const cleanTenant = String(input.tenantId || '').trim();
        const upperClass = String(input.mediaClass || '').trim().toUpperCase();
        const lowerMime = String(input.mimeType || 'image/webp').trim().toLowerCase();

        if (!/^[a-f0-9]{64}$/.test(cleanSha) || !cleanTenant) {
            return { enqueued: false, mode: 'SKIPPED_INELIGIBLE', reason: 'INVALID_IDENTIFIER' };
        }
        if (upperClass && upperClass !== 'SITE_PHOTO') {
            return { enqueued: false, mode: 'SKIPPED_INELIGIBLE', reason: 'NON_PHOTO_MEDIA_CLASS' };
        }
        if (lowerMime !== 'image/webp') {
            return { enqueued: false, mode: 'SKIPPED_INELIGIBLE', reason: 'UNSUPPORTED_SOURCE_MIME' };
        }
        if (!Number.isFinite(input.optimizedBytes) || input.optimizedBytes <= AVIF_TRANSCODE_MIN_BYTES) {
            return { enqueued: false, mode: 'SKIPPED_INELIGIBLE', reason: 'BELOW_SIZE_THRESHOLD' };
        }

        const payload = buildZeroPiiAvifTranscodePayload(cleanSha, cleanTenant, input.variant);
        const nodeEnv = String(process.env.NODE_ENV || env.NODE_ENV || 'development').trim();

        if (nodeEnv !== 'production' && !avifTasksClient) {
            return {
                enqueued: false,
                mode: 'SKIPPED_NON_PROD',
                reason: 'CLOUD_TASKS_DISABLED_NON_PROD',
                payload,
            };
        }

        const gcpProjectId = String(process.env.GCP_PROJECT_ID || env.GCP_PROJECT_ID || '').trim();
        const cloudTasksLocation = String(
            process.env.CLOUD_TASKS_LOCATION || env.CLOUD_TASKS_LOCATION || 'southamerica-east1'
        ).trim();
        const queueName = String(
            process.env.MEDIA_TRANSCODE_QUEUE || env.PDF_INGESTION_QUEUE || 'pdf-ingestion-queue'
        ).trim();
        const workerServiceUrl = String(
            process.env.WORKER_SERVICE_URL || env.WORKER_SERVICE_URL || ''
        )
            .trim()
            .replace(/\/+$/, '');
        const workerSaEmail = String(process.env.WORKER_SA_EMAIL || env.WORKER_SA_EMAIL || '').trim();

        if (!gcpProjectId) {
            throw new Error('[CasStorageService] GCP_PROJECT_ID ausente para encolar AVIF.');
        }
        if (!workerServiceUrl || !workerServiceUrl.startsWith('https://')) {
            throw new Error(
                '[CasStorageService] WORKER_SERVICE_URL inválido o ausente en producción (sin fallback local).'
            );
        }
        if (!workerSaEmail) {
            throw new Error(
                '[CasStorageService] WORKER_SA_EMAIL ausente en producción (sin fallback local).'
            );
        }
        if (!cloudTasksLocation || cloudTasksLocation.toLowerCase() === 'southamerica-west1') {
            throw new Error(
                `[CasStorageService] CLOUD_TASKS_LOCATION inválido (${cloudTasksLocation}); southamerica-west1 no soporta Cloud Tasks.`
            );
        }
        if (!queueName) {
            throw new Error('[CasStorageService] Cola de Cloud Tasks ausente para transcodificación AVIF.');
        }

        const client = avifTasksClient || (avifTasksClient = new CloudTasksClient());
        const queuePath = client.queuePath(gcpProjectId, cloudTasksLocation, queueName);
        const targetUrl = `${workerServiceUrl}/api/media/internal/transcode-avif`;
        const nameHash = createHash('sha256')
            .update(`avif|${payload.tenantId}|${payload.sha256}|${payload.variant}`)
            .digest('hex')
            .slice(0, 20);
        const taskName = `${queuePath}/tasks/avif-${payload.sha256.slice(0, 12)}-${payload.variant}-${nameHash}`;

        try {
            await client.createTask({
                parent: queuePath,
                task: {
                    name: taskName,
                    dispatchDeadline: { seconds: AVIF_TRANSCODE_DISPATCH_DEADLINE_SECONDS },
                    httpRequest: {
                        httpMethod: 'POST',
                        url: targetUrl,
                        headers: { 'Content-Type': 'application/json' },
                        body: Buffer.from(JSON.stringify(payload)).toString('base64'),
                        oidcToken: {
                            serviceAccountEmail: workerSaEmail,
                            audience: workerServiceUrl,
                        },
                    },
                },
            });
            return { enqueued: true, mode: 'CLOUD_TASKS_OIDC', payload };
        } catch (err: any) {
            if (isCloudTasksAlreadyExistsError(err)) {
                return { enqueued: true, mode: 'CLOUD_TASKS_OIDC', reason: 'ALREADY_EXISTS', payload };
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            throw new Error(
                `[CasStorageService] Error encolando AVIF en Cloud Tasks (${cloudTasksLocation}/${queueName}); fallback local prohibido en producción: ${errMsg}`
            );
        }
    }

    /**
     * Lee los bytes de un blob CAS desde Cloud Storage (mantiene compatibilidad 100% con módulos internos)
     */
    public static async readCasBlob(
        storagePathOrSha256: string,
        options?: {
            scope?: CasStorageScope | string;
            tenantId?: string;
            allowCrossTenantAudit?: boolean;
        }
    ): Promise<{
        buffer: Buffer;
        contentType: string;
        cacheControl: string;
    } | null> {
        try {
            const resolvedPath = await this.resolveEffectiveStoragePath(storagePathOrSha256, options);
            if (!resolvedPath) return null;

            const file = storage.bucket().file(resolvedPath);
            const [metadata] = await file.getMetadata();
            const [buffer] = await file.download();

            return {
                buffer,
                contentType: metadata.contentType || 'application/octet-stream',
                cacheControl: metadata.cacheControl || 'public, max-age=31536000, immutable',
            };
        } catch {
            return null;
        }
    }
}


