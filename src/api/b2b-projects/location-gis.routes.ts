import crypto from 'crypto';
import type { Request, Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    CreateSiteGisFeaturePayloadSchema,
    DeleteSiteGisFeaturePayloadSchema,
    isCriticalSiteGisFeature,
    KmzGeometrySummarySchema,
    SiteGisFeatureSchema,
    UpdateSiteGisFeaturePayloadSchema,
    type KmzGeometrySummary,
    type SiteGisFeature,
    type SiteGisMetrics,
} from '../../contracts/mining-projects.contracts';
import { AuditLedger } from '../../core/audit-ledger';
import { generateSiteKmzBuffer, parseKmzOrKmlBuffer } from '../../core/geo/kmzProcessor';
import {
    resolveSiteCoordinates,
    SiteGeoIntelligenceService,
} from '../../core/geo/SiteGeoIntelligenceService';
import {
    buildCanonicalGeoFix,
    utmToWgs84WithDatum,
    wgs84ToUtm,
} from '../../core/geo/wgs84UtmProjection';
import { CasStorageService } from '../../core/media/CasStorageService';
import { MediaDigestorServer } from '../../core/media/MediaDigestorServer';
import { MiningComplianceAlertsEngine } from '../../core/mining/MiningComplianceAlertsEngine';
import { StepUpOtpService } from '../../core/security/StepUpOtpService';
import { extractClientIp, mutationRateLimiter } from '../../middleware/rateLimiter';
import {
    normalizeAndMeasureGisFeature,
    summarizeGisMetricsForAudit,
    UpdateProjectLocationPayloadSchema,
} from './offtake-geo-helpers';
import {
    canAccessProject,
    canMutateOperationalGis,
    computeCanonicalRequestStepUpHash,
    kmzUpload,
    requireContractualAdmin,
    type B2BScopedRequest,
} from './project-context';

/**
 * Rutas de georreferenciación, inteligencia territorial, ingesta/exportación KMZ
 * y capas operacionales GIS (`gis_features`).
 */
export function registerLocationGisRoutes(router: Router): void {
    router.get(
        '/projects/:projectId/location/intelligence',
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
                    return res.status(403).json({
                        error: 'Acceso denegado: la faena no está asignada a este usuario.',
                        code: 'PROJECT_ACCESS_DENIED',
                    });
                }

                const forceRefresh =
                    String(req.query.refresh || req.query.forceRefresh || '').trim() === '1' ||
                    String(req.query.refresh || req.query.forceRefresh || '')
                        .trim()
                        .toLowerCase() === 'true';

                const geoFix = projectData.geoFix || null;
                const kmzAsset = (projectData.kmzAsset || null) as KmzGeometrySummary | null;
                const utmQuery = String(req.query.utm || '').trim() || geoFix?.utm?.formatted || null;
                const latNum = typeof geoFix?.lat === 'number' ? geoFix.lat : null;
                const lngNum = typeof geoFix?.lng === 'number' ? geoFix.lng : null;

                const prevHipobaria = Boolean(projectData.hipobariaDs594Active);
                const intelligence = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                    projectId,
                    tenantId: resourceTenantId,
                    lat: latNum,
                    lng: lngNum,
                    altitudeM: typeof geoFix?.altitudeM === 'number' ? geoFix.altitudeM : projectData.elevationM ?? null,
                    utmCoordinate: utmQuery,
                    commune: projectData.commune || null,
                    region: projectData.region || null,
                    datum: geoFix?.utm?.datum || 'SIRGAS-Chile',
                    kmzCentroid: kmzAsset?.centroid ?? null,
                    kmzAsset,
                    forceRefresh,
                });

                if (!intelligence) {
                    return res.status(200).json({
                        success: true,
                        hasLocation: false,
                        intelligence: null,
                    });
                }

                if (intelligence.hipobariaDs594Active !== prevHipobaria) {
                    await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                        db,
                        resourceTenantId,
                        projectId
                    ).catch(() => null);
                }

                const isExactIntel = intelligence.precision !== 'COMMUNE_CENTROID';
                return res.status(200).json({
                    success: true,
                    hasLocation: isExactIntel,
                    hasExactLocation: isExactIntel,
                    intelligence,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error calculando inteligencia territorial de la faena.',
                });
            }
        }
    );

    router.patch(
        '/projects/:projectId/location',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const parsed = UpdateProjectLocationPayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Coordenadas o parámetros de ubicación inválidos.',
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
                let lat: number;
                let lng: number;
                try {
                    if (payload.mode === 'UTM') {
                        const converted = utmToWgs84WithDatum(
                            payload.eastingM!,
                            payload.northingM!,
                            payload.zone!,
                            payload.hemisphere || 'S',
                            payload.datum || 'SIRGAS_CHILE'
                        );
                        lat = converted.lat;
                        lng = converted.lng;
                    } else {
                        lat = payload.lat!;
                        lng = payload.lng!;
                    }
                } catch (coordErr: any) {
                    return res.status(400).json({
                        error: coordErr?.message || 'No fue posible proyectar las coordenadas indicadas.',
                        code: 'INVALID_GEODETIC_COORDINATES',
                    });
                }

                if (
                    !Number.isFinite(lat) ||
                    !Number.isFinite(lng) ||
                    lat < -80 ||
                    lat > 84 ||
                    lng < -180 ||
                    lng > 180
                ) {
                    return res.status(400).json({
                        error: 'Las coordenadas resultantes están fuera del rango geodésico UTM válido (-80..84 lat).',
                        code: 'COORDINATES_OUT_OF_RANGE',
                    });
                }

                const geoFix = buildCanonicalGeoFix({
                    lat,
                    lng,
                    source: 'MANUAL_INPUT',
                    ...(payload.altitudeM !== undefined ? { altitudeM: payload.altitudeM } : {}),
                    ...(payload.mode === 'UTM' && payload.zone ? { forcedZone: payload.zone } : {}),
                });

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

                const nowIso = new Date().toISOString();
                const manualPrecision = payload.mode === 'UTM' ? 'EXACT_UTM' : 'EXACT_GPS';
                const batch = db.batch();
                batch.set(
                    projectRef,
                    {
                        geoFix,
                        utmFormatted: geoFix.utm.formatted,
                        hasLocation: true,
                        hasExactLocation: true,
                        locationPrecision: manualPrecision,
                        updatedAt: nowIso,
                    },
                    { merge: true }
                );
                batch.delete(projectRef.collection('geo_intelligence').doc('current'));
                await batch.commit();

                const prevHipobaria = Boolean(projectData.hipobariaDs594Active);
                const kmzAsset = (projectData.kmzAsset || null) as KmzGeometrySummary | null;
                const intelligence = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                    projectId,
                    tenantId: resourceTenantId,
                    lat: geoFix.lat,
                    lng: geoFix.lng,
                    altitudeM: geoFix.altitudeM ?? projectData.elevationM ?? null,
                    utmCoordinate: geoFix.utm.formatted,
                    datum: 'SIRGAS-Chile',
                    geoFixSource: 'MANUAL_INPUT',
                    commune: projectData.commune || null,
                    region: projectData.region || null,
                    kmzCentroid: kmzAsset?.centroid ?? null,
                    kmzAsset,
                    forceRefresh: true,
                });

                if (intelligence && intelligence.hipobariaDs594Active !== prevHipobaria) {
                    await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                        db,
                        resourceTenantId,
                        projectId
                    ).catch(() => null);
                }

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_PROJECT_LOCATION_UPDATED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}`,
                    details: {
                        projectId,
                        mode: payload.mode,
                        datum: payload.datum,
                        lat: geoFix.lat,
                        lng: geoFix.lng,
                        utmFormatted: geoFix.utm.formatted,
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    geoFix,
                    intelligence,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error actualizando ubicación de la faena.',
                });
            }
        }
    );

    router.post(
        '/projects/:projectId/location/kmz',
        requireContractualAdmin,
        mutationRateLimiter,
        kmzUpload.single('file'),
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

                const uploadedFile = (req as Request & { file?: Express.Multer.File }).file;
                let rawBuffer: Buffer | null = null;
                let fileName = 'faena.kmz';

                if (uploadedFile && Buffer.isBuffer(uploadedFile.buffer) && uploadedFile.buffer.length > 0) {
                    rawBuffer = uploadedFile.buffer;
                    fileName = String(uploadedFile.originalname || 'faena.kmz').slice(0, 240);
                } else if (typeof req.body?.casSha256 === 'string' && /^[a-f0-9]{64}$/i.test(req.body.casSha256.trim())) {
                    const sha = req.body.casSha256.trim().toLowerCase();
                    const entry = await CasStorageService.resolveRegistryEntryBySha256(sha, {
                        scope: 'TENANT_PRIVATE',
                        tenantId: resourceTenantId,
                    });
                    if (!entry) {
                        return res.status(404).json({ error: 'Archivo KMZ no encontrado.', code: 'FILE_NOT_FOUND' });
                    }
                    const blob = await CasStorageService.readCasBlob(entry.storagePath, {
                        scope: 'TENANT_PRIVATE',
                        tenantId: resourceTenantId,
                    });
                    if (!blob?.buffer?.length) {
                        return res.status(404).json({ error: 'Binario KMZ no disponible.' });
                    }
                    rawBuffer = blob.buffer;
                    fileName = String(req.body.fileName || entry.originalFilename || 'faena.kmz').slice(0, 240);
                }

                if (!rawBuffer) {
                    return res.status(400).json({
                        error: 'Debe adjuntar un archivo .kmz o .kml válido en el campo multipart "file".',
                        code: 'KMZ_FILE_REQUIRED',
                    });
                }

                let parsedKmz;
                try {
                    parsedKmz = parseKmzOrKmlBuffer(rawBuffer);
                } catch (parseErr: any) {
                    return res.status(400).json({
                        error: parseErr?.message || 'Archivo KMZ/KML inválido o bloqueado por seguridad anti-XXE.',
                        code: 'KMZ_PARSE_FAILED',
                    });
                }

                const optimizedBuf = parsedKmz.optimizedGeoJsonBuffer;
                const sha256 = MediaDigestorServer.computeSha256Hex(optimizedBuf);
                const originalBytes = Math.max(rawBuffer.length, parsedKmz.originalBytes);
                const optimizedBytes = optimizedBuf.length;
                const savingsRatio =
                    originalBytes > 0
                        ? Math.max(0, Number(((originalBytes - optimizedBytes) / originalBytes).toFixed(4)))
                        : 0;
                const savingsPct = Number((savingsRatio * 100).toFixed(1));

                const casDescriptor = await CasStorageService.persistDigestedBinary(
                    {
                        buffer: optimizedBuf,
                        sha256,
                        mimeType: 'application/geo+json',
                        extension: 'geojson',
                        profile: 'SPATIAL_SESSION_BUNDLE',
                        originalBytes,
                        optimizedBytes,
                        savingsRatio,
                        savingsPct,
                    },
                    {
                        scope: 'TENANT_PRIVATE',
                        tenantId: resourceTenantId,
                        actorUid: ctx.uid,
                        originalFilename: fileName,
                        clientOriginalBytes: originalBytes,
                        accessTier: 'PROJECT_SCOPED',
                        projectId,
                        enablePerceptualDedup: false,
                    }
                );

                const kmzAsset = KmzGeometrySummarySchema.parse({
                    casSha256: casDescriptor.sha256,
                    downloadUrl: casDescriptor.downloadUrl,
                    fileName,
                    originalBytes: casDescriptor.originalBytes,
                    optimizedBytes: casDescriptor.optimizedBytes,
                    savingsPct: casDescriptor.savingsPct ?? savingsPct,
                    featureCount: parsedKmz.featureCount,
                    bbox: parsedKmz.bbox,
                    centroid: parsedKmz.centroid,
                    geoJson: parsedKmz.geoJson,
                });

                const nowIso = new Date().toISOString();
                const projectPatch: Record<string, any> = {
                    kmzAsset,
                    hasLocation: true,
                    hasExactLocation: true,
                    locationPrecision: 'EXACT_KMZ',
                    updatedAt: nowIso,
                };

                let nextGeoFix = projectData.geoFix || null;
                if (parsedKmz.centroid) {
                    try {
                        nextGeoFix = buildCanonicalGeoFix({
                            lat: parsedKmz.centroid.lat,
                            lng: parsedKmz.centroid.lng,
                            altitudeM: projectData.geoFix?.altitudeM ?? projectData.elevationM ?? null,
                            source: 'MANUAL_INPUT',
                        });
                        projectPatch.geoFix = nextGeoFix;
                    } catch {
                        // Mantener geoFix anterior si el centroide está fuera de rango UTM
                    }
                }

                await projectRef.set(projectPatch, { merge: true });

                const intelligence = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                    projectId,
                    tenantId: resourceTenantId,
                    lat: nextGeoFix?.lat ?? parsedKmz.centroid?.lat ?? null,
                    lng: nextGeoFix?.lng ?? parsedKmz.centroid?.lng ?? null,
                    altitudeM: nextGeoFix?.altitudeM ?? projectData.elevationM ?? null,
                    commune: projectData.commune || null,
                    region: projectData.region || null,
                    kmzCentroid: parsedKmz.centroid,
                    kmzAsset,
                    forceRefresh: true,
                });

                await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                    db,
                    resourceTenantId,
                    projectId
                ).catch(() => null);

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_PROJECT_KMZ_UPLOADED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}`,
                    details: {
                        projectId,
                        fileName,
                        casSha256: kmzAsset.casSha256,
                        originalBytes: kmzAsset.originalBytes,
                        optimizedBytes: kmzAsset.optimizedBytes,
                        savingsPct: kmzAsset.savingsPct,
                        featureCount: kmzAsset.featureCount,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    kmzAsset,
                    intelligence,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error procesando archivo KMZ/KML de la faena.',
                });
            }
        }
    );

    router.get(
        '/projects/:projectId/location/kmz/export',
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
                    return res.status(403).json({
                        error: 'Acceso denegado: la faena no está asignada a este usuario.',
                        code: 'PROJECT_ACCESS_DENIED',
                    });
                }

                const geoFix = projectData.geoFix || null;
                const kmzAsset = (projectData.kmzAsset || null) as KmzGeometrySummary | null;

                const resolvedPreCheck = await resolveSiteCoordinates({
                    lat: typeof geoFix?.lat === 'number' ? geoFix.lat : null,
                    lng: typeof geoFix?.lng === 'number' ? geoFix.lng : null,
                    altitudeM:
                        typeof geoFix?.altitudeM === 'number'
                            ? geoFix.altitudeM
                            : projectData.elevationM ?? null,
                    utmCoordinate: geoFix?.utm?.formatted || null,
                    geoFixSource: projectData.locationPrecision || geoFix?.source || null,
                    commune: projectData.commune || null,
                    region: projectData.region || null,
                    kmzCentroid: kmzAsset?.centroid ?? null,
                });
                if (!resolvedPreCheck) {
                    return res.status(404).json({
                        error: 'La faena no cuenta con coordenadas geográficas para exportar archivo KMZ.',
                        code: 'LOCATION_NOT_AVAILABLE',
                    });
                }
                if (resolvedPreCheck.precision === 'COMMUNE_CENTROID') {
                    return res.status(409).json({
                        error: 'Ingrese coordenadas exactas UTM/GPS o KMZ para exportar.',
                        code: 'EXACT_COORDINATES_REQUIRED',
                    });
                }

                const intelligence = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                    projectId,
                    tenantId: resourceTenantId,
                    lat: typeof geoFix?.lat === 'number' ? geoFix.lat : null,
                    lng: typeof geoFix?.lng === 'number' ? geoFix.lng : null,
                    altitudeM: typeof geoFix?.altitudeM === 'number' ? geoFix.altitudeM : projectData.elevationM ?? null,
                    geoFixSource: projectData.locationPrecision || geoFix?.source || null,
                    commune: projectData.commune || null,
                    region: projectData.region || null,
                    kmzCentroid: kmzAsset?.centroid ?? null,
                    kmzAsset,
                    forceRefresh: false,
                });

                if (!intelligence) {
                    return res.status(404).json({
                        error: 'La faena no cuenta con coordenadas geográficas para exportar archivo KMZ.',
                        code: 'LOCATION_NOT_AVAILABLE',
                    });
                }
                if (intelligence.precision === 'COMMUNE_CENTROID' || intelligence.hasExactLocation === false) {
                    return res.status(409).json({
                        error: 'Ingrese coordenadas exactas UTM/GPS o KMZ para exportar.',
                        code: 'EXACT_COORDINATES_REQUIRED',
                    });
                }

                const gisFeaturesSnap = await projectRef
                    .collection('gis_features')
                    .orderBy('createdAtIso', 'desc')
                    .limit(200)
                    .get()
                    .catch(() => null);
                const gisFeatures: SiteGisFeature[] = [];
                if (gisFeaturesSnap && !gisFeaturesSnap.empty) {
                    for (const d of gisFeaturesSnap.docs) {
                        const parsedFeature = SiteGisFeatureSchema.safeParse({
                            id: d.id,
                            ...(d.data() || {}),
                        });
                        if (parsedFeature.success) {
                            gisFeatures.push(parsedFeature.data);
                        }
                    }
                }

                const kmzBuffer = generateSiteKmzBuffer({
                    projectName: String(projectData.projectName || projectId),
                    projectId,
                    utmFormatted: intelligence.utmFormatted,
                    elevationM: intelligence.elevationM,
                    coordinates: intelligence.coordinates,
                    kmzGeoJson: kmzAsset?.geoJson ?? intelligence.kmzAsset?.geoJson ?? null,
                    criticalPois: intelligence.criticalPois,
                    gisFeatures,
                });

                const safeSlug =
                    String(projectData.projectName || projectId)
                        .normalize('NFD')
                        .replace(/[\u0300-\u036f]/g, '')
                        .replace(/[^a-zA-Z0-9_-]+/g, '_')
                        .replace(/^_+|_+$/g, '')
                        .slice(0, 60) || projectId;

                res.setHeader('Content-Type', 'application/vnd.google-earth.kmz');
                res.setHeader('Content-Disposition', `attachment; filename="minreport_${safeSlug}.kmz"`);
                res.setHeader('Cache-Control', 'private, no-store');
                res.setHeader('Content-Length', String(kmzBuffer.length));
                return res.status(200).send(kmzBuffer);
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error generando exportación KMZ de la faena.',
                });
            }
        }
    );

    router.get(
        '/projects/:projectId/location/gis-features',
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
                    return res.status(403).json({
                        error: 'Acceso denegado: la faena no está asignada a este usuario.',
                        code: 'PROJECT_ACCESS_DENIED',
                    });
                }

                const snap = await projectRef
                    .collection('gis_features')
                    .orderBy('createdAtIso', 'desc')
                    .limit(200)
                    .get();

                const features: SiteGisFeature[] = [];
                for (const doc of snap.docs) {
                    const parsed = SiteGisFeatureSchema.safeParse({
                        id: doc.id,
                        ...(doc.data() || {}),
                    });
                    if (parsed.success) {
                        features.push(parsed.data);
                    }
                }

                return res.status(200).json({
                    ok: true,
                    projectId,
                    features,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error leyendo capas operacionales de la faena.',
                });
            }
        }
    );

    router.post(
        '/projects/:projectId/location/gis-features',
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
                if (!canMutateOperationalGis(ctx, projectId, projectData)) {
                    return res.status(403).json({
                        error: 'Acceso restringido: no posee permisos para crear capas operacionales.',
                        code: 'GIS_MUTATION_FORBIDDEN',
                    });
                }

                const parsed = CreateSiteGisFeaturePayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Datos de capa operacional inválidos.',
                        code: 'INVALID_GIS_FEATURE_PAYLOAD',
                    });
                }
                const payload = parsed.data;

                if (payload.kind === 'POLYGON' && payload.vertices.length < 3) {
                    return res.status(400).json({
                        error: 'Un polígono requiere al menos 3 vértices.',
                        code: 'POLYGON_MIN_VERTICES',
                    });
                }
                if (
                    (payload.kind === 'FREE_TRACK' || payload.kind === 'ROAD_ROUTE') &&
                    payload.vertices.length < 2
                ) {
                    return res.status(400).json({
                        error: 'Un trazado o ruta requiere al menos 2 vértices.',
                        code: 'ROUTE_MIN_VERTICES',
                    });
                }
                if (payload.kind === 'BLAST_RADIUS' && !(typeof payload.radiusM === 'number' && payload.radiusM > 0)) {
                    return res.status(400).json({
                        error: 'Un radio de tronadura requiere un radio válido mayor a 0 metros.',
                        code: 'BLAST_RADIUS_REQUIRED',
                    });
                }

                const critical = isCriticalSiteGisFeature(payload.kind, payload.category ?? null);
                if (critical) {
                    if (payload.confirmationKeyword !== 'ACTUALIZAR' || !payload.stepUpProof) {
                        return res.status(403).json({
                            error: 'Esta capa operacional requiere verificación adicional y confirmación ACTUALIZAR.',
                            code: 'GIS_CRITICAL_STEPUP_REQUIRED',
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
                        actionType: 'GIS_FEATURE_CRITICAL',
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

                const measured = normalizeAndMeasureGisFeature({
                    kind: payload.kind,
                    vertices: payload.vertices,
                    radiusM: payload.radiusM ?? null,
                    encodedPolyline: payload.encodedPolyline ?? null,
                    clientMetrics: payload.metrics ?? null,
                });

                const featureId = `gis_${crypto.randomBytes(9).toString('hex')}`;
                const nowIso = new Date().toISOString();

                const feature = SiteGisFeatureSchema.parse({
                    id: featureId,
                    projectId,
                    tenantId: resourceTenantId,
                    kind: payload.kind,
                    name: payload.name,
                    category: payload.category ?? null,
                    radiusM: payload.kind === 'BLAST_RADIUS' ? payload.radiusM ?? null : null,
                    vertices: measured.vertices,
                    encodedPolyline: payload.encodedPolyline ?? null,
                    metrics: measured.metrics,
                    gradeAlert: measured.gradeAlert,
                    rampCriticalAlert: measured.rampCriticalAlert,
                    slopeAlert: measured.slopeAlert,
                    notes: payload.notes ?? null,
                    source: payload.source,
                    createdByUid: ctx.uid,
                    createdByRole: ctx.b2bScope || (ctx.canAdminB2B ? 'ADMIN' : undefined),
                    createdAtIso: nowIso,
                    updatedAtIso: nowIso,
                });

                await projectRef.collection('gis_features').doc(featureId).set(feature);

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_PROJECT_GIS_FEATURE_CREATED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}/gis_features/${featureId}`,
                    ipAddress: extractClientIp(req),
                    details: {
                        projectId,
                        featureId,
                        kind: feature.kind,
                        category: feature.category ?? null,
                        critical,
                        epsg: measured.epsg,
                        vertexCount: feature.vertices.length,
                        metrics: summarizeGisMetricsForAudit(feature.metrics),
                        source: feature.source,
                        channel: 'WEB',
                    },
                });

                return res.status(201).json({
                    ok: true,
                    feature,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error guardando capa operacional.',
                });
            }
        }
    );

    router.patch(
        '/projects/:projectId/location/gis-features/:featureId',
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const featureId = String(req.params.featureId || '').trim();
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
                if (!canMutateOperationalGis(ctx, projectId, projectData)) {
                    return res.status(403).json({
                        error: 'Acceso restringido: no posee permisos para actualizar capas operacionales.',
                        code: 'GIS_MUTATION_FORBIDDEN',
                    });
                }

                const featureRef = projectRef.collection('gis_features').doc(featureId);
                const existingSnap = await featureRef.get();
                if (!existingSnap.exists) {
                    return res.status(404).json({ error: 'Capa operacional no encontrada.' });
                }
                const existingParsed = SiteGisFeatureSchema.safeParse({
                    id: existingSnap.id,
                    ...(existingSnap.data() || {}),
                });
                if (!existingParsed.success) {
                    return res.status(409).json({ error: 'Registro de capa operacional inconsistente.' });
                }
                const existing = existingParsed.data;

                const parsed = UpdateSiteGisFeaturePayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Datos de actualización de capa operacional inválidos.',
                        code: 'INVALID_GIS_FEATURE_PAYLOAD',
                    });
                }
                const patch = parsed.data;

                const nextCategory = patch.category !== undefined ? patch.category : existing.category ?? null;
                const critical =
                    isCriticalSiteGisFeature(existing.kind, existing.category ?? null) ||
                    isCriticalSiteGisFeature(existing.kind, nextCategory);

                if (critical) {
                    if (patch.confirmationKeyword !== 'ACTUALIZAR' || !patch.stepUpProof) {
                        return res.status(403).json({
                            error: 'Esta modificación requiere verificación adicional y confirmación ACTUALIZAR.',
                            code: 'GIS_CRITICAL_STEPUP_REQUIRED',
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
                        stepUpProof: patch.stepUpProof,
                        uid: ctx.uid,
                        email: ctx.email,
                        tenantId: ctx.tenantId,
                        actionType: 'GIS_FEATURE_CRITICAL',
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

                const nextVertices = patch.vertices ?? existing.vertices;
                const nextRadiusM = patch.radiusM !== undefined ? patch.radiusM : existing.radiusM ?? null;
                const nextEncodedPolyline =
                    patch.encodedPolyline !== undefined
                        ? patch.encodedPolyline
                        : existing.encodedPolyline ?? null;

                if (existing.kind === 'POLYGON' && nextVertices.length < 3) {
                    return res.status(400).json({
                        error: 'Un polígono requiere al menos 3 vértices.',
                        code: 'POLYGON_MIN_VERTICES',
                    });
                }
                if (
                    (existing.kind === 'FREE_TRACK' || existing.kind === 'ROAD_ROUTE') &&
                    nextVertices.length < 2
                ) {
                    return res.status(400).json({
                        error: 'Un trazado o ruta requiere al menos 2 vértices.',
                        code: 'ROUTE_MIN_VERTICES',
                    });
                }
                if (existing.kind === 'BLAST_RADIUS' && !(typeof nextRadiusM === 'number' && nextRadiusM > 0)) {
                    return res.status(400).json({
                        error: 'Un radio de tronadura requiere un radio válido mayor a 0 metros.',
                        code: 'BLAST_RADIUS_REQUIRED',
                    });
                }

                const measured = normalizeAndMeasureGisFeature({
                    kind: existing.kind,
                    vertices: nextVertices,
                    radiusM: nextRadiusM,
                    encodedPolyline: nextEncodedPolyline,
                    clientMetrics: {
                        ...existing.metrics,
                        ...(patch.metrics || {}),
                    },
                });

                const updatedFeature = SiteGisFeatureSchema.parse({
                    ...existing,
                    name: patch.name ?? existing.name,
                    category: nextCategory,
                    radiusM: existing.kind === 'BLAST_RADIUS' ? nextRadiusM : null,
                    vertices: measured.vertices,
                    encodedPolyline: nextEncodedPolyline,
                    metrics: measured.metrics,
                    gradeAlert: measured.gradeAlert,
                    rampCriticalAlert: measured.rampCriticalAlert,
                    slopeAlert: measured.slopeAlert,
                    notes: patch.notes !== undefined ? patch.notes : existing.notes ?? null,
                    source: patch.source ?? existing.source,
                    updatedAtIso: new Date().toISOString(),
                });

                await featureRef.set(updatedFeature);

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_PROJECT_GIS_FEATURE_UPDATED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}/gis_features/${featureId}`,
                    ipAddress: extractClientIp(req),
                    details: {
                        projectId,
                        featureId,
                        kind: updatedFeature.kind,
                        category: updatedFeature.category ?? null,
                        critical,
                        epsg: measured.epsg,
                        vertexCount: updatedFeature.vertices.length,
                        metrics: summarizeGisMetricsForAudit(updatedFeature.metrics),
                        source: updatedFeature.source,
                        channel: 'WEB',
                    },
                });

                return res.status(200).json({
                    ok: true,
                    feature: updatedFeature,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error actualizando capa operacional.',
                });
            }
        }
    );

    router.delete(
        '/projects/:projectId/location/gis-features/:featureId',
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const featureId = String(req.params.featureId || '').trim();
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
                if (!canMutateOperationalGis(ctx, projectId, projectData)) {
                    return res.status(403).json({
                        error: 'Acceso restringido: no posee permisos para eliminar capas operacionales.',
                        code: 'GIS_MUTATION_FORBIDDEN',
                    });
                }

                const featureRef = projectRef.collection('gis_features').doc(featureId);
                const existingSnap = await featureRef.get();
                if (!existingSnap.exists) {
                    return res.status(404).json({ error: 'Capa operacional no encontrada.' });
                }
                const existingData = (existingSnap.data() || {}) as Record<string, any>;

                const parsed = DeleteSiteGisFeaturePayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Confirmación de eliminación inválida.',
                        code: 'INVALID_DELETE_PAYLOAD',
                    });
                }
                const body = parsed.data;
                if (body.confirmationKeyword !== 'ACTUALIZAR' || !body.stepUpProof) {
                    return res.status(403).json({
                        error: 'La eliminación de capas operacionales requiere verificación adicional y confirmación ACTUALIZAR.',
                        code: 'GIS_CRITICAL_STEPUP_REQUIRED',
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
                    stepUpProof: body.stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'GIS_FEATURE_CRITICAL',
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

                let epsg: string | null = null;
                const firstVertex = Array.isArray(existingData.vertices) ? existingData.vertices[0] : null;
                if (
                    firstVertex &&
                    typeof firstVertex.lat === 'number' &&
                    typeof firstVertex.lng === 'number' &&
                    firstVertex.lat >= -80 &&
                    firstVertex.lat <= 84
                ) {
                    try {
                        epsg = wgs84ToUtm(firstVertex.lat, firstVertex.lng).epsg;
                    } catch {
                        epsg = null;
                    }
                }

                await featureRef.delete();

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_PROJECT_GIS_FEATURE_DELETED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}/gis_features/${featureId}`,
                    ipAddress: extractClientIp(req),
                    details: {
                        projectId,
                        featureId,
                        kind: String(existingData.kind || ''),
                        category: existingData.category ?? null,
                        epsg,
                        metrics:
                            existingData.metrics && typeof existingData.metrics === 'object'
                                ? summarizeGisMetricsForAudit(existingData.metrics as SiteGisMetrics)
                                : {},
                        channel: 'WEB',
                    },
                });

                return res.status(200).json({
                    ok: true,
                    deleted: true,
                    featureId,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error eliminando capa operacional.',
                });
            }
        }
    );
}
