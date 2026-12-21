import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {
    CasPreflightBatchRequestSchema,
    CasStorageScopeSchema,
    DigestUploadQuerySchema,
    MediaDigestionProfileSchema,
    type CasMediaDescriptor,
    type CasStorageScope,
    type MediaDigestionProfile,
} from '../contracts/media.contracts';
import { db } from '../config/firebase';
import { AuditLedger } from '../core/audit-ledger';
import {
    CasStorageService,
    type CasBlobStreamHandle,
    type ExtendedDigestedMediaDescriptor,
    type MediaAccessTier,
} from '../core/media/CasStorageService';
import type { ExtendedMediaDigestionProfile } from '../core/media/MediaDigestorServer';
import { resolveCoreMediaSessionScope, type ScopedRequest } from '../middleware/sessionScope';

// Alias transversal de compatibilidad sobre `resolveCoreMediaSessionScope` (sin gating `opermaq` para `CORE_BASE`)
const resolveMinReportSessionScope = resolveCoreMediaSessionScope;

/**
 * RUTAS TRANSVERSALES DEL DIGESTOR MULTIMEDIA Y CAS (`/api/media/*`)
 * Disponibles para MINREPORT Core, OPERMAQ, STOCKPILE CONTROL y SyncQueueEngine PWA.
 */

const mediaRouter = Router();

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 120 * 1024 * 1024, // Soporta manuales OEM crudos de hasta 120 MB para digestión server-side
    },
});

function sanitizeBlobFilename(rawName: string): { sha256: string; ext: string } | null {
    const match = String(rawName || '')
        .trim()
        .match(/^([a-f0-9]{64})\.([a-z0-9]{2,8})$/i);
    if (!match) return null;
    return {
        sha256: match[1].toLowerCase(),
        ext: match[2].toLowerCase(),
    };
}

function sanitizeSha256Param(rawParam: string): string | null {
    const match = String(rawParam || '')
        .trim()
        .match(/^([a-f0-9]{64})(?:\.[a-z0-9]{2,8})?$/i);
    return match ? match[1].toLowerCase() : null;
}

/**
 * Verifica si la sesión corresponde a 1º DEV (`DEV_ROOT`) o 2º ADMIN (`SUPER_ADMIN`)
 * para habilitar auditoría/lectura soberana de evidencia privada sin exigir `canCurateAI`.
 */
function canAuditAllPrivateBlobs(req: ScopedRequest): boolean {
    const ctx = req.opermaqContext;
    if (!ctx) return false;
    const tokenRole = String(req.user?.role || '').toUpperCase();
    const isDevRoot =
        ctx.accountTier === 1 || req.user?.isMasterDev === true || tokenRole === 'DEV_ROOT';
    const isSuperAdmin =
        ctx.accountTier === 2 || req.user?.admin === true || tokenRole === 'SUPER_ADMIN';
    return isDevRoot || isSuperAdmin;
}

export interface PrivateMediaAccessActor {
    uid: string;
    tenantId: string;
    accountTier: 1 | 2 | 3 | 4 | 5;
    role?: string;
    b2bScope?: string;
    assignedProjectIds?: string[];
    isSovereignAuditor?: boolean;
}

export interface PrivateMediaRegistryMeta {
    scope?: string;
    tenantId?: string;
    profile?: string;
    mimeType?: string;
    accessTier?: string;
    projectId?: string;
    projectIds?: string[];
    variant?: string;
    mediaClass?: string;
    mediaOrigin?: string;
    thumbSha256?: string;
    thumbStoragePath?: string;
}

export interface PrivateMediaAccessDecision {
    allowed: boolean;
    statusCode: 200 | 401 | 403 | 404;
    reason?: string;
    cacheControl: string;
}

/**
 * Determina si una entrada privada corresponde a una imagen WebP técnica derivada
 * (planos/mapas/fotos de `extractedMedia`), única categoría autorizada para caché
 * HTTP privado de 1h + `ETag` (`304`). PDFs legales y docs contractuales mantienen
 * `Cache-Control: private, no-store` estricto.
 */
export function isTechnicalDerivedVisualEntry(entry: PrivateMediaRegistryMeta | null | undefined): boolean {
    if (!entry) return false;
    const mimeLower = String(entry.mimeType || '').trim().toLowerCase();
    const profileUpper = String(entry.profile || '').trim().toUpperCase();
    const tierUpper = String(entry.accessTier || '').trim().toUpperCase();
    if (mimeLower !== 'image/webp') return false;
    if (profileUpper === 'PDF_LEGAL_MINING') return false;
    if (tierUpper === 'CONTRACTUAL_PRIVATE') return false;
    const variantLower = String(entry.variant || '').trim().toLowerCase();
    const originUpper = String(entry.mediaOrigin || '').trim().toUpperCase();
    return (
        variantLower === 'thumb' ||
        variantLower === 'full' ||
        originUpper === 'EXTRACTED_PROJECT_MEDIA' ||
        Boolean(typeof entry.mediaClass === 'string' && entry.mediaClass.trim())
    );
}

function normalizeOptionalAccessTier(raw: unknown): MediaAccessTier | undefined {
    const val = String(raw || '').trim().toUpperCase();
    if (val === 'CONTRACTUAL_PRIVATE' || val === 'PROJECT_SCOPED' || val === 'TENANT_OPERATIONAL') {
        return val;
    }
    return undefined;
}

/**
 * Evaluación determinista Fail-Closed de acceso a blobs privados/legales contra `media_registry`:
 * - `CONTRACTUAL_PRIVATE` (o `PDF_LEGAL_MINING` sin tier explícito): solo `CONTRACTUAL_ADMIN` / `OWNER` / `SUPER_ADMIN` (`DEV_ROOT`).
 * - `PROJECT_SCOPED`: requiere `CONTRACTUAL_ADMIN`/`OWNER`/`SUPER_ADMIN` o pertenencia del `projectId` en `assignedProjectIds`.
 * - `TENANT_OPERATIONAL`: cualquier miembro autenticado del mismo `tenantId`.
 * - Imágenes WebP técnicas derivadas (`thumb`/`full` de planos/fotos): `Cache-Control: private, max-age=3600` + `ETag`.
 * - PDFs legales y demás documentos privados: siempre `Cache-Control: private, no-store`.
 */
export function evaluatePrivateMediaAccess(
    actor: PrivateMediaAccessActor | null | undefined,
    entry: PrivateMediaRegistryMeta | null | undefined
): PrivateMediaAccessDecision {
    if (!entry) {
        return {
            allowed: false,
            statusCode: 404,
            reason: 'MEDIA_REGISTRY_ENTRY_NOT_FOUND',
            cacheControl: 'private, no-store',
        };
    }

    const scopeUpper = String(entry.scope || '').trim().toUpperCase();
    const profileUpper = String(entry.profile || '').trim().toUpperCase();
    const isPrivate = scopeUpper === 'TENANT_PRIVATE' || profileUpper === 'PDF_LEGAL_MINING';
    const allowedCacheControl = isTechnicalDerivedVisualEntry(entry)
        ? 'private, max-age=3600'
        : 'private, no-store';

    if (!isPrivate) {
        return {
            allowed: true,
            statusCode: 200,
            cacheControl: 'public, max-age=31536000, immutable',
        };
    }

    if (!actor || !actor.uid) {
        return {
            allowed: false,
            statusCode: 401,
            reason: 'AUTH_REQUIRED',
            cacheControl: 'private, no-store',
        };
    }

    const actorRole = String(actor.role || '').trim().toUpperCase();
    const actorB2bScope = String(actor.b2bScope || '').trim().toUpperCase();
    const isSovereign =
        Boolean(actor.isSovereignAuditor) ||
        actor.accountTier === 1 ||
        actor.accountTier === 2 ||
        actorRole === 'SUPER_ADMIN' ||
        actorRole === 'DEV_ROOT';

    if (!isSovereign && entry.tenantId && entry.tenantId.trim() !== actor.tenantId.trim()) {
        return {
            allowed: false,
            statusCode: 403,
            reason: 'CROSS_TENANT_ACCESS_DENIED',
            cacheControl: 'private, no-store',
        };
    }

    const explicitTier = normalizeOptionalAccessTier(entry.accessTier);
    const effectiveTier: MediaAccessTier =
        explicitTier || (profileUpper === 'PDF_LEGAL_MINING' ? 'CONTRACTUAL_PRIVATE' : 'TENANT_OPERATIONAL');

    if (isSovereign) {
        return {
            allowed: true,
            statusCode: 200,
            cacheControl: allowedCacheControl,
        };
    }

    const isContractualAdminOrOwner =
        actorB2bScope === 'CONTRACTUAL_ADMIN' || actorRole === 'OWNER';

    if (effectiveTier === 'CONTRACTUAL_PRIVATE') {
        if (!isContractualAdminOrOwner) {
            return {
                allowed: false,
                statusCode: 403,
                reason: 'CONTRACTUAL_PRIVATE_ACCESS_DENIED',
                cacheControl: 'private, no-store',
            };
        }
        return {
            allowed: true,
            statusCode: 200,
            cacheControl: 'private, no-store',
        };
    }

    if (effectiveTier === 'PROJECT_SCOPED') {
        if (isContractualAdminOrOwner) {
            return {
                allowed: true,
                statusCode: 200,
                cacheControl: allowedCacheControl,
            };
        }
        const allowedEntryProjects = Array.from(
            new Set([
                ...(Array.isArray(entry.projectIds)
                    ? entry.projectIds.map((p) => String(p || '').trim()).filter(Boolean)
                    : []),
                ...(typeof entry.projectId === 'string' && entry.projectId.trim()
                    ? [entry.projectId.trim()]
                    : []),
            ])
        );
        const assigned = Array.isArray(actor.assignedProjectIds)
            ? actor.assignedProjectIds.map((p) => String(p || '').trim()).filter(Boolean)
            : [];
        const hasProjectAccess =
            allowedEntryProjects.length > 0 &&
            allowedEntryProjects.some((pid) => assigned.includes(pid));
        if (!hasProjectAccess) {
            return {
                allowed: false,
                statusCode: 403,
                reason: 'PROJECT_SCOPED_ACCESS_DENIED',
                cacheControl: 'private, no-store',
            };
        }
        return {
            allowed: true,
            statusCode: 200,
            cacheControl: allowedCacheControl,
        };
    }

    return {
        allowed: true,
        statusCode: 200,
        cacheControl: allowedCacheControl,
    };
}

async function resolvePrivateMediaActor(
    req: ScopedRequest,
    targetTenantId?: string
): Promise<PrivateMediaAccessActor | null> {
    const ctx = req.opermaqContext as (NonNullable<ScopedRequest['opermaqContext']> & {
        b2bScope?: string;
        assignedProjectIds?: string[];
        role?: string;
    }) | undefined;
    if (!ctx) return null;

    const isSovereignAuditor = canAuditAllPrivateBlobs(req);
    const effectiveTenantId = String(targetTenantId || ctx.tenantId || '').trim();

    let role = String(ctx.role || req.user?.role || '').trim().toUpperCase();
    let b2bScope = String(ctx.b2bScope || req.user?.b2bScope || '').trim().toUpperCase();
    let assignedProjectIds: string[] = Array.isArray(ctx.assignedProjectIds)
        ? ctx.assignedProjectIds.map((p) => String(p))
        : Array.isArray(req.user?.assignedProjectIds)
        ? req.user.assignedProjectIds.map((p: unknown) => String(p))
        : [];

    if (!isSovereignAuditor && effectiveTenantId && effectiveTenantId !== 'dev-master-sandbox') {
        try {
            const [accSnap, memberSnap] = await Promise.all([
                db.collection('accounts').doc(effectiveTenantId).get(),
                db.collection('accounts').doc(effectiveTenantId).collection('members').doc(ctx.actorId).get(),
            ]);
            const accData = accSnap.exists ? accSnap.data() || {} : {};
            if (String(accData.ownerId || '').trim() === ctx.actorId) {
                role = 'OWNER';
            }
            if (memberSnap.exists) {
                const mData = memberSnap.data() || {};
                const mStatus = String(mData.status || 'ACTIVE').trim().toUpperCase();
                if (
                    mStatus === 'SUSPENDED' ||
                    mStatus === 'REVOKED' ||
                    mStatus === 'INACTIVE' ||
                    mStatus === 'DELETED'
                ) {
                    return null;
                }
                if (mData.role) {
                    role = String(mData.role).trim().toUpperCase();
                }
                if (mData.b2bScope) {
                    b2bScope = String(mData.b2bScope).trim().toUpperCase();
                }
                if (Array.isArray(mData.assignedProjectIds)) {
                    assignedProjectIds = mData.assignedProjectIds.map((p: unknown) => String(p));
                }
            }
        } catch {
            // Fail-closed: mantener los permisos ya verificados en contexto
        }
    }

    return {
        uid: ctx.actorId,
        tenantId: ctx.tenantId,
        accountTier: ctx.accountTier,
        role: role || undefined,
        b2bScope: b2bScope || undefined,
        assignedProjectIds,
        isSovereignAuditor,
    };
}

function isIfNoneMatchHit(ifNoneMatchHeader: string | string[] | undefined, etagValue: string): boolean {
    if (!ifNoneMatchHeader) return false;
    const raw = Array.isArray(ifNoneMatchHeader) ? ifNoneMatchHeader.join(',') : String(ifNoneMatchHeader);
    const normalizedTarget = etagValue.replace(/^W\//i, '').trim();
    return raw
        .split(',')
        .map((part) => part.trim())
        .some((candidate) => candidate === '*' || candidate.replace(/^W\//i, '').trim() === normalizedTarget);
}

/**
 * Resuelve encabezados HTTP de caché para respuestas CAS y evalúa revalidación condicional `If-None-Match` (`304`).
 */
export function resolveCasCacheHeaders(options: {
    sha256: string;
    cacheControl: string;
    variant?: 'thumb' | 'full';
    ifNoneMatch?: string | string[];
}): { headers: Record<string, string>; notModified: boolean } {
    const isNoStore = options.cacheControl.includes('no-store');
    const headers: Record<string, string> = {
        'Cache-Control': options.cacheControl,
        'X-Content-Type-Options': 'nosniff',
    };
    if (isNoStore) {
        headers.Pragma = 'no-cache';
        return { headers, notModified: false };
    }
    const etagValue = options.variant ? `"${options.sha256}-${options.variant}"` : `"${options.sha256}"`;
    headers.ETag = etagValue;
    return {
        headers,
        notModified: isIfNoneMatchHit(options.ifNoneMatch, etagValue),
    };
}

function pipeCasStreamToResponse(
    req: Request,
    res: Response,
    blobStream: CasBlobStreamHandle,
    options: {
        sha256: string;
        cacheControl: string;
        variant?: 'thumb' | 'full';
        crossOriginResourcePolicy?: string;
    }
): Response | void {
    const { headers, notModified } = resolveCasCacheHeaders({
        sha256: options.sha256,
        cacheControl: options.cacheControl,
        variant: options.variant,
        ifNoneMatch: req.headers['if-none-match'],
    });
    res.setHeader('Content-Type', blobStream.contentType);
    for (const [key, val] of Object.entries(headers)) {
        res.setHeader(key, val);
    }
    if (options.crossOriginResourcePolicy) {
        res.setHeader('Cross-Origin-Resource-Policy', options.crossOriginResourcePolicy);
    }

    if (notModified) {
        const destroyable = blobStream.stream as NodeJS.ReadableStream & { destroy?: () => void };
        if (typeof destroyable.destroy === 'function') {
            destroyable.destroy();
        }
        return res.status(304).end();
    }

    if (typeof blobStream.contentLength === 'number') {
        res.setHeader('Content-Length', String(blobStream.contentLength));
    }

    res.status(200);
    blobStream.stream.on('error', (err) => {
        console.error('[MEDIA-CAS-STREAM] Error transmitiendo stream CAS:', err);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Error transmitiendo activo CAS.' });
        } else {
            res.destroy();
        }
    });
    res.on('close', () => {
        const destroyable = blobStream.stream as NodeJS.ReadableStream & { destroy?: () => void };
        if (typeof destroyable.destroy === 'function') {
            destroyable.destroy();
        }
    });
    blobStream.stream.pipe(res);
}

/**
 * GET /api/media/cas/:sha256
 * Entrega streaming directo desde Cloud Storage sin cargar archivos pesados (hasta 120 MB) en RAM,
 * validando aislamiento multi-tenant y auditoría soberana (`SUPER_ADMIN` / `DEV_ROOT`).
 */
mediaRouter.get(
    '/cas/:sha256',
    async (req: ScopedRequest, res: Response, next: NextFunction) => {
        if (req.headers.authorization?.startsWith('Bearer ')) {
            return resolveCoreMediaSessionScope(req, res, next);
        }
        return next();
    },
    async (req: ScopedRequest, res: Response) => {
        const sha256 = sanitizeSha256Param(String(req.params.sha256 || ''));
        if (!sha256) {
            return res.status(400).json({ error: 'Identificador SHA-256 CAS inválido.' });
        }

        const ctx = req.opermaqContext;
        const isSovereignAuditor = canAuditAllPrivateBlobs(req);
        const requestedScopeRaw = typeof req.query.scope === 'string' ? req.query.scope.trim() : '';
        const requestedTenantRaw =
            typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';

        if (
            requestedTenantRaw &&
            ctx &&
            !isSovereignAuditor &&
            requestedTenantRaw !== ctx.tenantId
        ) {
            return res.status(403).json({ error: 'Acceso denegado a evidencia privada de otra cuenta.' });
        }

        const effectiveTenantId = requestedTenantRaw || ctx?.tenantId || undefined;
        const entry = await CasStorageService.resolveRegistryEntryBySha256(sha256, {
            scope: requestedScopeRaw || undefined,
            tenantId: effectiveTenantId,
            allowCrossTenantAudit: isSovereignAuditor,
        });

        if (!entry) {
            if (!ctx && (!requestedScopeRaw || requestedScopeRaw.toUpperCase() === 'TENANT_PRIVATE')) {
                return res.status(404).json({ error: 'Activo CAS no encontrado.' });
            }
            return res.status(404).json({ error: 'Activo CAS no encontrado.' });
        }

        const isPrivateScope =
            String(entry.scope || '').toUpperCase() === 'TENANT_PRIVATE' ||
            String(entry.profile || '').toUpperCase() === 'PDF_LEGAL_MINING';
        const actor = isPrivateScope
            ? await resolvePrivateMediaActor(req, entry.tenantId || effectiveTenantId)
            : null;
        const accessDecision = evaluatePrivateMediaAccess(actor, entry);
        if (!accessDecision.allowed) {
            return res.status(accessDecision.statusCode).json({
                error:
                    accessDecision.statusCode === 401
                        ? 'No autorizado: Token de sesión MINREPORT requerido.'
                        : accessDecision.statusCode === 404
                        ? 'Activo CAS no encontrado.'
                        : 'Acceso denegado a documento privado/legal en CAS.',
                code: accessDecision.reason,
            });
        }

        const requestedVariant =
            String(req.query.variant || '').trim().toLowerCase() === 'thumb'
                ? 'thumb'
                : String(req.query.variant || '').trim().toLowerCase() === 'full'
                ? 'full'
                : undefined;
        const resolvedBlobPath =
            requestedVariant === 'thumb' && entry.thumbStoragePath
                ? entry.thumbStoragePath
                : entry.storagePath;
        const resolvedEtagSha =
            requestedVariant === 'thumb' && entry.thumbSha256 ? entry.thumbSha256 : sha256;

        const blobStream = await CasStorageService.openCasBlobStream(
            resolvedBlobPath,
            isPrivateScope
                ? {
                      scope: 'TENANT_PRIVATE',
                      tenantId: entry.tenantId || ctx?.tenantId,
                      allowCrossTenantAudit: isSovereignAuditor,
                  }
                : { scope: entry.scope }
        );
        if (!blobStream) {
            return res.status(404).json({ error: 'Binario CAS no encontrado en almacenamiento.' });
        }

        return pipeCasStreamToResponse(req, res, blobStream, {
            sha256: resolvedEtagSha,
            cacheControl: accessDecision.cacheControl,
            variant: requestedVariant,
            crossOriginResourcePolicy: isPrivateScope ? undefined : 'cross-origin',
        });
    }
);

/**
 * GET /api/media/blob/global_oem/:filename
 * Sirve activos OEM comunes sanitizados por stream con caché inmutable de 1 año.
 */
mediaRouter.get('/blob/global_oem/:filename', async (req: Request, res: Response) => {
    const parsed = sanitizeBlobFilename(String(req.params.filename));
    if (!parsed) {
        return res.status(400).json({ error: 'Identificador CAS inválido.' });
    }
    const storagePath = CasStorageService.buildStoragePath('GLOBAL_OEM', parsed.sha256, parsed.ext);
    const blobStream = await CasStorageService.openCasBlobStream(storagePath);
    if (!blobStream) {
        return res.status(404).json({ error: 'Activo CAS global no encontrado.' });
    }
    return pipeCasStreamToResponse(req, res, blobStream, {
        sha256: parsed.sha256,
        cacheControl: 'public, max-age=31536000, immutable',
        crossOriginResourcePolicy: 'cross-origin',
    });
});

/**
 * GET /api/media/blob/symbology/:filename
 * Sirve pictogramas vectoriales `.svg` e ISO universales por stream con caché inmutable de 1 año.
 */
mediaRouter.get('/blob/symbology/:filename', async (req: Request, res: Response) => {
    const parsed = sanitizeBlobFilename(String(req.params.filename));
    if (!parsed) {
        return res.status(400).json({ error: 'Identificador CAS de simbología inválido.' });
    }
    const storagePath = CasStorageService.buildStoragePath('SYMBOLOGY_MASTER', parsed.sha256, parsed.ext);
    const blobStream = await CasStorageService.openCasBlobStream(storagePath);
    if (!blobStream) {
        return res.status(404).json({ error: 'Símbolo CAS no encontrado.' });
    }
    return pipeCasStreamToResponse(req, res, blobStream, {
        sha256: parsed.sha256,
        cacheControl: 'public, max-age=31536000, immutable',
        crossOriginResourcePolicy: 'cross-origin',
    });
});

/**
 * GET /api/media/blob/tenant/:tenantId/:filename
 * Sirve evidencia privada multi-tenant por stream validando pertenencia al `tenantId`
 * o rol de auditoría soberana (`SUPER_ADMIN` / `DEV_ROOT`).
 */
mediaRouter.get(
    '/blob/tenant/:tenantId/:filename',
    resolveCoreMediaSessionScope,
    async (req: ScopedRequest, res: Response) => {
        const ctx = req.opermaqContext!;
        const requestedTenant = String(req.params.tenantId || '').trim();
        const parsed = sanitizeBlobFilename(String(req.params.filename));
        if (!parsed) {
            return res.status(400).json({ error: 'Identificador CAS inválido.' });
        }

        const isSovereignAuditor = canAuditAllPrivateBlobs(req);
        if (!isSovereignAuditor && requestedTenant !== ctx.tenantId) {
            return res.status(403).json({ error: 'Acceso denegado a evidencia privada de otra cuenta.' });
        }

        // Lookup fail-closed obligatorio contra `media_registry` para validar `accessTier` y `projectId`
        const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(parsed.sha256, {
            scope: 'TENANT_PRIVATE',
            tenantId: requestedTenant,
            allowCrossTenantAudit: isSovereignAuditor,
        });
        const actor = await resolvePrivateMediaActor(req, requestedTenant);
        const accessDecision = evaluatePrivateMediaAccess(actor, registryEntry);
        if (!accessDecision.allowed) {
            return res.status(accessDecision.statusCode).json({
                error:
                    accessDecision.statusCode === 404
                        ? 'Evidencia CAS no registrada o no encontrada.'
                        : 'Acceso denegado a documento privado/legal en CAS.',
                code: accessDecision.reason,
            });
        }

        const requestedVariant =
            String(req.query.variant || '').trim().toLowerCase() === 'thumb'
                ? 'thumb'
                : String(req.query.variant || '').trim().toLowerCase() === 'full'
                ? 'full'
                : undefined;
        const storagePath =
            (requestedVariant === 'thumb' && registryEntry?.thumbStoragePath
                ? registryEntry.thumbStoragePath
                : registryEntry?.storagePath) ||
            CasStorageService.buildStoragePath(
                'TENANT_PRIVATE',
                parsed.sha256,
                parsed.ext,
                requestedTenant
            );
        const resolvedEtagSha =
            requestedVariant === 'thumb' && registryEntry?.thumbSha256
                ? registryEntry.thumbSha256
                : parsed.sha256;
        const blobStream = await CasStorageService.openCasBlobStream(storagePath, {
            scope: 'TENANT_PRIVATE',
            tenantId: requestedTenant,
            allowCrossTenantAudit: isSovereignAuditor,
        });
        if (!blobStream) {
            return res.status(404).json({ error: 'Evidencia CAS no encontrada.' });
        }

        return pipeCasStreamToResponse(req, res, blobStream, {
            sha256: resolvedEtagSha,
            cacheControl: accessDecision.cacheControl,
            variant: requestedVariant,
        });
    }
);

/**
 * Resuelve el ámbito CAS efectivo aplicando autorización soberana por rol y perfil:
 * - GLOBAL_OEM reservado exclusivamente a 1º DEV (`canCurateAI`, nunca TEST-PILOT).
 * - SYMBOLOGY_MASTER habilitado para 1º DEV, 2º ADMIN y 4º B2B OWNER/ADMIN
 *   únicamente en perfiles de simbología/logo (`IMAGE_ISO_SYMBOL`, `VECTOR_SVG_CLEAN`).
 * - Cualquier otro rol o perfil degrada a TENANT_PRIVATE.
 */
function resolveEffectiveMediaScope(
    ctx: NonNullable<ScopedRequest['opermaqContext']>,
    requestedScope: CasStorageScope,
    profile?: ExtendedMediaDigestionProfile
): CasStorageScope {
    // PDF_LEGAL_MINING es exclusivo TENANT_PRIVATE: prohibida promoción a GLOBAL_OEM o SYMBOLOGY_MASTER
    if (profile === 'PDF_LEGAL_MINING') {
        return 'TENANT_PRIVATE';
    }

    const isDevCurator = ctx.capabilities.canCurateAI && ctx.accountTier !== 3;
    if (requestedScope === 'GLOBAL_OEM') {
        return isDevCurator ? 'GLOBAL_OEM' : 'TENANT_PRIVATE';
    }

    if (requestedScope === 'SYMBOLOGY_MASTER') {
        const isSymbologyProfile =
            profile === 'IMAGE_ISO_SYMBOL' || profile === 'VECTOR_SVG_CLEAN';
        const isB2BSymbologyAuthorized =
            ctx.accountTier === 4 &&
            !ctx.isEduSandbox &&
            ctx.capabilities.canManageFleet &&
            isSymbologyProfile;
        const isSymbologyAuthorized =
            isDevCurator || ctx.accountTier === 2 || isB2BSymbologyAuthorized;
        return isSymbologyAuthorized ? 'SYMBOLOGY_MASTER' : 'TENANT_PRIVATE';
    }

    return requestedScope;
}

export const CAS_PREFLIGHT_BATCH_CONCURRENCY = 8;

async function runBoundedConcurrency<T>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T) => Promise<void>
): Promise<void> {
    if (items.length === 0) return;
    const workerCount = Math.min(Math.max(1, concurrency), items.length);
    let nextIndex = 0;
    await Promise.all(
        Array.from({ length: workerCount }, async () => {
            while (true) {
                const current = nextIndex;
                nextIndex += 1;
                if (current >= items.length) break;
                await worker(items[current]);
            }
        })
    );
}

/**
 * GET /api/media/cas-preflight/:sha256
 * Verifica en < 10ms si el hash SHA-256 ya reside en CAS para ahorrar 100% de ancho de banda de subida.
 */
mediaRouter.get('/cas-preflight/:sha256', resolveCoreMediaSessionScope, async (req: ScopedRequest, res: Response) => {
    try {
        const ctx = req.opermaqContext!;
        const sha256 = String(req.params.sha256 || '').trim().toLowerCase();
        const scopeParsed = CasStorageScopeSchema.safeParse(req.query.scope || 'TENANT_PRIVATE');
        const requestedScope = scopeParsed.success ? scopeParsed.data : 'TENANT_PRIVATE';
        const profileParsed = MediaDigestionProfileSchema.safeParse(req.query.profile);
        const effectiveScope = resolveEffectiveMediaScope(
            ctx,
            requestedScope,
            profileParsed.success ? profileParsed.data : undefined
        );

        const hit = await CasStorageService.preflightCheck(sha256, effectiveScope, ctx.tenantId);
        if (!hit) {
            return res.status(200).json({ exists: false });
        }
        return res.status(200).json({ exists: true, descriptor: hit });
    } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Error en preflight CAS.' });
    }
});

/**
 * POST /api/media/cas-preflight-batch
 * Verifica en lote (1..64 SHA-256) si los activos ya residen en CAS bajo aislamiento estricto de `ctx.tenantId`.
 */
export async function handleCasPreflightBatch(req: ScopedRequest, res: Response) {
    try {
        const ctx = req.opermaqContext!;
        const parsed = CasPreflightBatchRequestSchema.safeParse(req.body || {});
        if (!parsed.success) {
            return res.status(400).json({
                error: 'Parámetros de preflight batch CAS inválidos.',
                details: parsed.error.format(),
            });
        }

        const { hashes, scope, profile } = parsed.data;
        const effectiveScope = resolveEffectiveMediaScope(ctx, scope, profile);
        const uniqueHashes = Array.from(new Set(hashes));
        const results: Record<string, { exists: boolean; descriptor?: ExtendedDigestedMediaDescriptor | CasMediaDescriptor }> = {};

        await runBoundedConcurrency(uniqueHashes, CAS_PREFLIGHT_BATCH_CONCURRENCY, async (sha256) => {
            const hit = await CasStorageService.preflightCheck(sha256, effectiveScope, ctx.tenantId);
            results[sha256] = hit ? { exists: true, descriptor: hit } : { exists: false };
        });

        return res.status(200).json({ results });
    } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Error en preflight batch CAS.' });
    }
}

mediaRouter.post('/cas-preflight-batch', resolveCoreMediaSessionScope, handleCasPreflightBatch);

/**
 * POST /api/media/digest-upload
 * Recibe un archivo multipart (`file`), aplica `MediaDigestorServer` según perfil y persiste en CAS.
 */
mediaRouter.post(
    '/digest-upload',
    resolveCoreMediaSessionScope,
    upload.single('file'),
    async (req: ScopedRequest, res: Response) => {
        try {
            const ctx = req.opermaqContext!;
            const file = req.file;
            if (!file || !file.buffer) {
                return res.status(400).json({ error: 'No se recibió archivo (`file`) para digestión.' });
            }

            const rawProfile = String(req.body?.profile || req.query?.profile || '').trim();
            const isLegalMiningProfile = rawProfile === 'PDF_LEGAL_MINING';
            const rawRequestedScope = String(req.body?.scope || req.query?.scope || 'TENANT_PRIVATE')
                .trim()
                .toUpperCase();

            if (isLegalMiningProfile && rawRequestedScope !== 'TENANT_PRIVATE') {
                return res.status(403).json({
                    error: 'PDF_LEGAL_MINING es exclusivo de TENANT_PRIVATE y no puede almacenarse en GLOBAL_OEM ni SYMBOLOGY_MASTER.',
                    code: 'PDF_LEGAL_MINING_SCOPE_FORBIDDEN',
                });
            }

            const queryParsed = DigestUploadQuerySchema.safeParse({
                profile: rawProfile || undefined,
                scope: req.body?.scope || req.query?.scope,
                accessTier: req.body?.accessTier ?? req.query?.accessTier,
                projectId: req.body?.projectId ?? req.query?.projectId,
                clientOriginalBytes: req.body?.clientOriginalBytes ?? req.query?.clientOriginalBytes,
                enableSelectivePdfRaster:
                    req.body?.enableSelectivePdfRaster ?? req.query?.enableSelectivePdfRaster ?? 'true',
            });

            if (!queryParsed.success) {
                return res.status(400).json({
                    error: 'Parámetros de digestión inválidos.',
                    details: queryParsed.error.format(),
                });
            }

            const {
                profile: effectiveProfile,
                scope,
                accessTier,
                projectId,
                clientOriginalBytes,
                enableSelectivePdfRaster,
            } = queryParsed.data;
            const effectiveScope = resolveEffectiveMediaScope(ctx, scope, effectiveProfile);

            const { descriptor } = await CasStorageService.digestAndStore(
                file.buffer,
                file.mimetype || 'application/octet-stream',
                effectiveProfile,
                {
                    scope: effectiveScope,
                    tenantId: ctx.tenantId,
                    actorUid: ctx.actorId,
                    originalFilename: file.originalname,
                    clientOriginalBytes,
                    enableSelectiveRaster: enableSelectivePdfRaster,
                    accessTier,
                    projectId,
                }
            );

            await AuditLedger.record({
                tenantId: ctx.tenantId,
                actorUid: ctx.actorId,
                actorEmail: ctx.actorEmail,
                action: 'MEDIA_CAS_DIGESTED',
                module: 'core',
                targetEntity: descriptor.sha256,
                details: {
                    scope: effectiveScope,
                    profile: descriptor.profile,
                    accessTier: descriptor.accessTier || null,
                    projectId: descriptor.projectId || null,
                    originalBytes: descriptor.originalBytes,
                    optimizedBytes: descriptor.optimizedBytes,
                    savingsRatio: descriptor.savingsRatio,
                    savingsPct: descriptor.savingsPct ?? 0,
                    deduplicatedHit: descriptor.deduplicatedHit,
                },
            }).catch(() => {});

            return res.status(200).json({
                success: true,
                descriptor,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error procesando y optimizando archivo multimedia.',
            });
        }
    }
);

export default mediaRouter;
