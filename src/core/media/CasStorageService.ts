import { FieldValue } from 'firebase-admin/firestore';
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
} from './MediaDigestorServer';
import { TenantMetricsService } from '../../services/tenant-metrics.service';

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
    tenantId?: string | null
): string {
    const cleanHash = String(sha256 || '').trim().toLowerCase();
    const normalizedScope = String(scope || 'GLOBAL_OEM').trim().toUpperCase();

    if (normalizedScope === 'TENANT_PRIVATE') {
        const safeTenant = String(tenantId || '')
            .trim()
            .replace(/[^a-zA-Z0-9_-]/g, '_');
        if (!safeTenant) {
            throw new Error('tenantId es obligatorio para media_registry con scope TENANT_PRIVATE.');
        }
        return `tenant_${safeTenant}_${cleanHash}`;
    }

    const safeScope = normalizedScope.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    return `${safeScope}_${cleanHash}`;
}

export type ExtendedDigestedMediaDescriptor = DigestedMediaDescriptor & {
    projectIds?: string[];
    rawInputSha256?: string;
    variant?: 'thumb' | 'full';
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
    variant?: 'thumb' | 'full';
    mediaClass?: string;
    mediaOrigin?: string;
    thumbSha256?: string;
    thumbDownloadUrl?: string;
    thumbStoragePath?: string;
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
            profile: data.profile || 'IMAGE_FIELD_EVIDENCE',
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
            ...(data.variant === 'thumb' || data.variant === 'full' ? { variant: data.variant } : {}),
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
        allowCrossTenantAudit: boolean = false
    ): Promise<{ docId: string; data: Record<string, any>; isLegacyFallback: boolean } | null> {
        const normalizedScope = String(scope || 'GLOBAL_OEM').trim().toUpperCase();
        if (normalizedScope === 'TENANT_PRIVATE' && (!tenantId || !tenantId.trim())) {
            if (!allowCrossTenantAudit) {
                return null;
            }
        } else {
            const compositeDocId = buildMediaRegistryDocId(cleanHash, normalizedScope, tenantId);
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

        // Fallback de solo lectura a `.doc(sha256)` para retrocompatibilidad con activos previos de OPERMAQ
        const legacySnap = await db.collection(this.REGISTRY_COLLECTION).doc(cleanHash).get();
        if (!legacySnap.exists) return null;

        const legacyData = legacySnap.data()!;
        if (!this.isLegacyDocAllowedForScope(legacyData, normalizedScope, tenantId, allowCrossTenantAudit)) {
            return null;
        }

        return { docId: cleanHash, data: legacyData, isLegacyFallback: true };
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
        tenantId?: string
    ): string {
        const cleanExt = extension.replace(/^\.+/, '').toLowerCase() || 'bin';
        if (scope === 'SYMBOLOGY_MASTER') {
            return `assets/symbology/cas/${sha256}.${cleanExt}`;
        }
        if (scope === 'GLOBAL_OEM') {
            return `cas_blobs/global_oem/${sha256}.${cleanExt}`;
        }
        if (!tenantId || !tenantId.trim()) {
            throw new Error('tenantId es obligatorio para blobs TENANT_PRIVATE en CAS.');
        }
        const safeTenant = this.sanitizeTenantIdForPath(tenantId);
        return `cas_blobs/tenants/${safeTenant}/${sha256}.${cleanExt}`;
    }

    public static buildGatewayUrl(
        scope: CasStorageScope,
        sha256: string,
        extension: string,
        tenantId?: string
    ): string {
        const cleanExt = extension.replace(/^\.+/, '').toLowerCase() || 'bin';
        if (scope === 'SYMBOLOGY_MASTER') {
            return `/api/media/blob/symbology/${sha256}.${cleanExt}`;
        }
        if (scope === 'GLOBAL_OEM') {
            return `/api/media/blob/global_oem/${sha256}.${cleanExt}`;
        }
        if (!tenantId || !tenantId.trim()) {
            throw new Error('tenantId es obligatorio para URLs TENANT_PRIVATE en CAS.');
        }
        const safeTenant = encodeURIComponent(tenantId.trim());
        return `/api/media/blob/tenant/${safeTenant}/${sha256}.${cleanExt}`;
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

        // Sin scope explícito: 1) tenant activo (si aplica), 2) ámbitos globales, 3) fallback legacy `.doc(sha256)`
        if (cleanTenant) {
            const tenantCompositeId = buildMediaRegistryDocId(cleanHash, 'TENANT_PRIVATE', cleanTenant);
            const tenantSnap = await db.collection(this.REGISTRY_COLLECTION).doc(tenantCompositeId).get();
            if (tenantSnap.exists) {
                return this.mapRegistryDataToDescriptor(cleanHash, tenantSnap.data()!, true);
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
        variant?: 'thumb' | 'full'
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
                snap = await compositeQuery.limit(150).get();
            } catch {
                const fallbackQuery: FirebaseFirestore.Query =
                    scope === 'TENANT_PRIVATE'
                        ? db.collection(this.REGISTRY_COLLECTION).where('tenantId', '==', cleanTenant)
                        : db.collection(this.REGISTRY_COLLECTION).where('scope', '==', scope);
                snap = await fallbackQuery.limit(150).get();
            }

            for (const docSnap of snap.docs) {
                const d = docSnap.data() || {};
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
                if (variant && d.variant && String(d.variant) !== variant) continue;
                if (variant === 'thumb' && !d.variant) continue;
                if (variant === 'full' && d.variant === 'thumb') continue;
                if (!d.phashHex) continue;
                const dist = MediaDigestorServer.hammingDistanceHex64(normalizedPhash, d.phashHex);
                if (dist <= maxHamming) {
                    const realSha = String(d.sha256 || docSnap.id).trim().toLowerCase();
                    await db
                        .collection(this.REGISTRY_COLLECTION)
                        .doc(docSnap.id)
                        .set(
                            {
                                refCount: FieldValue.increment(1),
                                lastReferencedAt: new Date().toISOString(),
                            },
                            { merge: true }
                        )
                        .catch(() => {});
                    return this.mapRegistryDataToDescriptor(realSha, d, true, realSha);
                }
            }
        } catch {
            // Si falta índice en emulador, no bloquear escritura
        }
        return null;
    }

    /**
     * Busca una entrada activa existente en `media_registry` por `rawInputSha256` dentro del mismo
     * ámbito/tenant (y perfil compatible) para evitar crear blobs CAS duplicados ante re-subidas del
     * mismo archivo crudo (ej. mismo CDV/PEC subido múltiples veces).
     */
    public static async findActiveByRawInputSha256(
        rawInputSha256: string,
        scope: CasStorageScope,
        tenantId?: string,
        profile?: ExtendedMediaDigestionProfile
    ): Promise<{ docId: string; data: Record<string, any> } | null> {
        const cleanRawHash = String(rawInputSha256 || '').trim().toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(cleanRawHash)) return null;

        const cleanTenant = String(tenantId || '').trim();
        if (scope === 'TENANT_PRIVATE' && !cleanTenant) {
            return null;
        }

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
                snap = await compositeQuery.limit(20).get();
            } catch {
                snap = await db
                    .collection(this.REGISTRY_COLLECTION)
                    .where('rawInputSha256', '==', cleanRawHash)
                    .limit(20)
                    .get();
            }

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

                if (profile && d.profile && String(d.profile) !== String(profile)) {
                    continue;
                }

                const existingSha = String(d.sha256 || '').trim().toLowerCase();
                if (!/^[a-f0-9]{64}$/.test(existingSha) || !d.storagePath || !d.downloadUrl) {
                    continue;
                }

                return { docId: docSnap.id, data: d };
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

        // 1. Verificar hit exacto SHA-256 (ID compuesto primero + fallback de solo lectura a `.doc(sha256)`)
        const existingLookup = await this.lookupRegistryDocWithFallback(
            cleanHash,
            options.scope,
            options.tenantId,
            false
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

        // 1.5. Verificar deduplicación activa por `rawInputSha256` dentro del mismo tenant/scope y perfil
        if (cleanRawInputHash) {
            const existingRawHit = await this.findActiveByRawInputSha256(
                cleanRawInputHash,
                options.scope,
                options.tenantId,
                digested.profile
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
            options.tenantId
        );
        const downloadUrl = this.buildGatewayUrl(
            options.scope,
            cleanHash,
            digested.extension,
            options.tenantId
        );

        const isPublicImmutable = options.scope === 'GLOBAL_OEM' || options.scope === 'SYMBOLOGY_MASTER';
        const isTechnicalDerivedImage =
            !isPublicImmutable &&
            digested.mimeType === 'image/webp' &&
            !isLegalMiningProfile &&
            resolvedAccessTier !== 'CONTRACTUAL_PRIVATE' &&
            (options.mediaOrigin === 'EXTRACTED_PROJECT_MEDIA' ||
                options.variant === 'thumb' ||
                options.variant === 'full' ||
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
        const registryDocId = buildMediaRegistryDocId(cleanHash, options.scope, options.tenantId);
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
            profile: digested.profile,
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
            profile: digested.profile,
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


