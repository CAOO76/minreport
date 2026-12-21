import type { Response, Router } from 'express';
import { db } from '../../config/firebase';
import type { KmzGeometrySummary } from '../../contracts/mining-projects.contracts';
import {
    formatHistoryAsCsv,
    SiteEnvironmentalOperationsService,
} from '../../core/geo/SiteEnvironmentalOperationsService';
import {
    formatFuelReportAsCsv,
    SiteFuelPricesService,
} from '../../core/geo/SiteFuelPricesService';
import {
    resolveSiteCoordinates,
    SiteGeoIntelligenceService,
} from '../../core/geo/SiteGeoIntelligenceService';
import { canAccessProject, type B2BScopedRequest } from './project-context';

/**
 * Helper compartido para autorizar acceso multi-tenant + resolver coordenadas EXACTAS de faena.
 * Blindaje estricto COMMUNE_CENTROID: nunca consulta APIs externas ni escribe `environmental_history`
 * cuando no existen coordenadas exactas (`UTM`/`GPS`/`KMZ`).
 */
async function authorizeProjectEnvironmentalContext(
    req: B2BScopedRequest,
    res: Response,
    options: { blockExportWith409?: boolean } = {}
): Promise<{
    projectId: string;
    resourceTenantId: string;
    projectData: Record<string, any>;
    lat: number;
    lng: number;
    elevationM: number | null;
} | null> {
    const ctx = req.b2bContext!;
    const projectId = String(req.params.projectId || '').trim();
    const projectSnap = await db.collection('project_profiles').doc(projectId).get();
    if (!projectSnap.exists) {
        res.status(404).json({ error: 'Proyecto minero no encontrado.' });
        return null;
    }
    const projectData = projectSnap.data() || {};
    const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
    if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
        res.status(403).json({ error: 'Acceso denegado.' });
        return null;
    }
    if (!canAccessProject(ctx, projectId, projectData)) {
        res.status(403).json({
            error: 'Acceso denegado: la faena no está asignada a este usuario.',
            code: 'PROJECT_ACCESS_DENIED',
        });
        return null;
    }

    const geoFix = projectData.geoFix || null;
    const kmzAsset = (projectData.kmzAsset || null) as KmzGeometrySummary | null;
    const utmCoord = String(req.query.utm || '').trim() || geoFix?.utm?.formatted || null;
    const resolved = await resolveSiteCoordinates({
        lat: typeof geoFix?.lat === 'number' ? geoFix.lat : null,
        lng: typeof geoFix?.lng === 'number' ? geoFix.lng : null,
        altitudeM: typeof geoFix?.altitudeM === 'number' ? geoFix.altitudeM : projectData.elevationM ?? null,
        utmCoordinate: utmCoord,
        geoFixSource: projectData.locationPrecision || geoFix?.source || null,
        commune: projectData.commune || null,
        region: projectData.region || null,
        kmzCentroid: kmzAsset?.centroid ?? null,
    });
    if (!resolved || resolved.precision === 'COMMUNE_CENTROID') {
        if (options.blockExportWith409) {
            res.status(409).json({
                error: 'Ingrese coordenadas exactas UTM/GPS o KMZ para exportar.',
                code: 'EXACT_COORDINATES_REQUIRED',
            });
            return null;
        }
        res.status(200).json({
            success: true,
            hasLocation: false,
            hasExactLocation: false,
            reason: 'EXACT_COORDINATES_REQUIRED',
            snapshot: null,
            report: null,
            record: null,
            records: [],
            seismicEvents: [],
            stations: [],
        });
        return null;
    }

    const cachedGeo = await SiteGeoIntelligenceService.getCachedIntelligence(projectId).catch(
        () => null
    );
    const elevationM =
        typeof geoFix?.altitudeM === 'number'
            ? geoFix.altitudeM
            : typeof projectData.elevationM === 'number'
              ? projectData.elevationM
              : cachedGeo?.elevationM ?? null;

    return {
        projectId,
        resourceTenantId,
        projectData,
        lat: resolved.lat,
        lng: resolved.lng,
        elevationM,
    };
}

/**
 * Rutas ambientales, sismología, historial diario y precios de combustibles por faena.
 */
export function registerLocationEnvironmentalRoutes(router: Router): void {
    router.get(
        '/projects/:projectId/location/environmental',
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const locCtx = await authorizeProjectEnvironmentalContext(req, res);
                if (!locCtx) return;

                const forceRefresh =
                    String(req.query.refresh || req.query.forceRefresh || '').trim() === '1' ||
                    String(req.query.refresh || req.query.forceRefresh || '')
                        .trim()
                        .toLowerCase() === 'true';

                const snapshot = await SiteEnvironmentalOperationsService.getOperationalSnapshot({
                    projectId: locCtx.projectId,
                    tenantId: locCtx.resourceTenantId,
                    lat: locCtx.lat,
                    lng: locCtx.lng,
                    elevationM: locCtx.elevationM,
                    region: locCtx.projectData.region || null,
                    commune: locCtx.projectData.commune || null,
                    forceRefresh,
                });

                return res.status(200).json({
                    success: true,
                    hasLocation: true,
                    snapshot,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error calculando telemetría ambiental y sísmica de la faena.',
                });
            }
        }
    );

    router.get(
        '/projects/:projectId/location/history',
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const locCtx = await authorizeProjectEnvironmentalContext(req, res);
                if (!locCtx) return;

                const fromRaw = String(req.query.from || '').trim();
                const toRaw = String(req.query.to || '').trim();
                const limitRaw = Number(req.query.limit || 90);
                const from = /^\d{4}-\d{2}-\d{2}$/.test(fromRaw) ? fromRaw : undefined;
                const to = /^\d{4}-\d{2}-\d{2}$/.test(toRaw) ? toRaw : undefined;
                const limit = Number.isFinite(limitRaw) ? limitRaw : 90;

                const history = await SiteEnvironmentalOperationsService.listEnvironmentalHistory(
                    locCtx.projectId,
                    { from, to, limit }
                );

                return res.status(200).json({
                    success: true,
                    hasLocation: true,
                    records: history.records,
                    seismicEvents: history.seismicEvents,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error consultando historial ambiental de la faena.',
                });
            }
        }
    );

    router.get(
        '/projects/:projectId/location/history/date',
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const dateIso = String(req.query.date || '').trim();
                if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso) || dateIso < '2000-01-01') {
                    return res.status(400).json({
                        error: 'Debe indicar una fecha válida (?date=YYYY-MM-DD, desde 2000-01-01).',
                        code: 'INVALID_AUDIT_DATE',
                    });
                }

                const locCtx = await authorizeProjectEnvironmentalContext(req, res);
                if (!locCtx) return;

                const result = await SiteEnvironmentalOperationsService.getOrBackfillDailyAuditRecord(
                    {
                        projectId: locCtx.projectId,
                        tenantId: locCtx.resourceTenantId,
                        lat: locCtx.lat,
                        lng: locCtx.lng,
                        elevationM: locCtx.elevationM,
                        region: locCtx.projectData.region || null,
                        commune: locCtx.projectData.commune || null,
                    },
                    dateIso
                );

                return res.status(200).json({
                    success: true,
                    hasLocation: true,
                    record: result?.record ?? null,
                    seismicEvents: result?.seismicEvents ?? [],
                });
            } catch (err: any) {
                return res.status(400).json({
                    error: err?.message || 'Error consultando fecha de auditoría ambiental.',
                });
            }
        }
    );

    router.get(
        '/projects/:projectId/location/history/export.csv',
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const locCtx = await authorizeProjectEnvironmentalContext(req, res, {
                    blockExportWith409: true,
                });
                if (!locCtx) return;

                const fromRaw = String(req.query.from || '').trim();
                const toRaw = String(req.query.to || '').trim();
                const history = await SiteEnvironmentalOperationsService.listEnvironmentalHistory(
                    locCtx.projectId,
                    {
                        from: /^\d{4}-\d{2}-\d{2}$/.test(fromRaw) ? fromRaw : undefined,
                        to: /^\d{4}-\d{2}-\d{2}$/.test(toRaw) ? toRaw : undefined,
                        limit: 365,
                    }
                );

                const csv = formatHistoryAsCsv(history.records);
                const safeSlug =
                    String(locCtx.projectData.projectName || locCtx.projectId)
                        .normalize('NFD')
                        .replace(/[\u0300-\u036f]/g, '')
                        .replace(/[^a-zA-Z0-9_-]+/g, '_')
                        .slice(0, 60) || locCtx.projectId;

                res.setHeader('Content-Type', 'text/csv; charset=utf-8');
                res.setHeader(
                    'Content-Disposition',
                    `attachment; filename="minreport_auditoria_ambiental_${safeSlug}.csv"`
                );
                res.setHeader('Cache-Control', 'private, no-store');
                return res.status(200).send(`\uFEFF${csv}`);
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error exportando historial ambiental CSV.',
                });
            }
        }
    );

    router.get(
        '/projects/:projectId/location/fuel-prices',
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const locCtx = await authorizeProjectEnvironmentalContext(req, res);
                if (!locCtx) return;

                const radiusRaw =
                    req.query.radiusKm !== undefined ? Number(req.query.radiusKm) : undefined;
                const radiusKm =
                    radiusRaw !== undefined && Number.isFinite(radiusRaw) && radiusRaw > 0
                        ? radiusRaw
                        : undefined;

                const report = await SiteFuelPricesService.getFuelPricesReport({
                    projectId: locCtx.projectId,
                    tenantId: locCtx.resourceTenantId,
                    lat: locCtx.lat,
                    lng: locCtx.lng,
                    ...(radiusKm !== undefined ? { radiusKm } : {}),
                });

                return res.status(200).json({
                    success: true,
                    hasLocation: true,
                    report,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error obteniendo reporte de precios de combustibles.',
                });
            }
        }
    );

    router.get(
        '/projects/:projectId/location/fuel-prices/history',
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const locCtx = await authorizeProjectEnvironmentalContext(req, res);
                if (!locCtx) return;

                const fromRaw = String(req.query.from || '').trim();
                const toRaw = String(req.query.to || '').trim();
                const limitRaw = Number(req.query.limit || 90);
                const records = await SiteFuelPricesService.listFuelPriceHistory(locCtx.projectId, {
                    from: /^\d{4}-\d{2}-\d{2}$/.test(fromRaw) ? fromRaw : undefined,
                    to: /^\d{4}-\d{2}-\d{2}$/.test(toRaw) ? toRaw : undefined,
                    limit: Number.isFinite(limitRaw) ? limitRaw : 90,
                });

                return res.status(200).json({
                    success: true,
                    hasLocation: true,
                    records,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error consultando historial de combustibles.',
                });
            }
        }
    );

    router.get(
        '/projects/:projectId/location/fuel-prices/export.csv',
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const locCtx = await authorizeProjectEnvironmentalContext(req, res, {
                    blockExportWith409: true,
                });
                if (!locCtx) return;

                const radiusRaw =
                    req.query.radiusKm !== undefined ? Number(req.query.radiusKm) : undefined;
                const radiusKm =
                    radiusRaw !== undefined && Number.isFinite(radiusRaw) && radiusRaw > 0
                        ? radiusRaw
                        : undefined;
                const report = await SiteFuelPricesService.getFuelPricesReport({
                    projectId: locCtx.projectId,
                    tenantId: locCtx.resourceTenantId,
                    lat: locCtx.lat,
                    lng: locCtx.lng,
                    ...(radiusKm !== undefined ? { radiusKm } : {}),
                });

                const csv = formatFuelReportAsCsv(report);
                const safeSlug =
                    String(locCtx.projectData.projectName || locCtx.projectId)
                        .normalize('NFD')
                        .replace(/[\u0300-\u036f]/g, '')
                        .replace(/[^a-zA-Z0-9_-]+/g, '_')
                        .slice(0, 60) || locCtx.projectId;

                res.setHeader('Content-Type', 'text/csv; charset=utf-8');
                res.setHeader(
                    'Content-Disposition',
                    `attachment; filename="minreport_combustibles_${safeSlug}_${report.dateIso}.csv"`
                );
                res.setHeader('Cache-Control', 'private, no-store');
                return res.status(200).send(`\uFEFF${csv}`);
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error exportando CSV de combustibles.',
                });
            }
        }
    );
}
