import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import {
    isCriticalSiteGisFeature,
    type CreateSiteGisFeaturePayload,
    type GeoRouteResponse,
    type SiteGisFeature,
    type SiteWaypointCategory,
} from '../../../../contracts/mining-projects.contracts';
import type { CanonicalGeoFix } from '../../../../contracts/geo.contracts';
import { b2bProjectsService } from '../../../../services/b2bProjectsService';
import {
    bearingToCardinal,
    computeElevationAndSlopeMetrics,
    computePolygonMetrics,
    computePolylineMetrics,
    decodeEncodedPolylineLatLng,
    detectBlastRadiusCollisions,
    generateBlastRadiusRing,
    type GeoElevationSample,
} from '../../../../core/geo/gisMeasurementKernel';
import { wgs84ToUtm } from '../../../../core/geo/wgs84UtmProjection';
import type {
    SovereignGeoFeature,
    SovereignGeoTool,
    SovereignGeoVertex,
} from '../../../geo/SovereignGeoMap';
import type { AdminStepUpOtpConfirmResult } from '../../AdminStepUpOtpModal';
import {
    formatAreaMetric,
    formatDecimalComma,
    formatMetersMetric,
    mapToolToGisKind,
    type RailSubmenu,
    type StageViewMode,
} from './locationHelpers';

export interface UseFaenaGisToolsParams {
    t: TFunction;
    projectId: string;
    accountId: string;
    hasExactCoordinates: boolean;
    viewMode: StageViewMode;
    effectiveCanEditOperationalGis: boolean;
    setErrorMessage: (msg: string | null) => void;
    setOpenRailMenu: (menu: RailSubmenu) => void;
}

export function useFaenaGisTools(params: UseFaenaGisToolsParams) {
    const {
        t,
        projectId,
        accountId,
        hasExactCoordinates,
        viewMode,
        effectiveCanEditOperationalGis,
        setErrorMessage,
        setOpenRailMenu,
    } = params;

    const routeReqIdRef = useRef(0);
    const elevReqIdRef = useRef(0);
    const focusNonceRef = useRef(0);

    const [activeTool, setActiveTool] = useState<SovereignGeoTool>('NONE');
    const [draftVertices, setDraftVertices] = useState<SovereignGeoVertex[]>([]);
    const [draftBlastRadiusM, setDraftBlastRadiusM] = useState<300 | 500>(300);
    const [gisFeatures, setGisFeatures] = useState<SiteGisFeature[]>([]);
    const [selectedGisFeatureId, setSelectedGisFeatureId] = useState<string | null>(null);
    const [focusRequest3D, setFocusRequest3D] = useState<{
        lat: number;
        lng: number;
        radiusM?: number;
        nonce: number;
    } | null>(null);
    const [routeResult, setRouteResult] = useState<GeoRouteResponse | null>(null);
    const [routeLoading, setRouteLoading] = useState(false);
    const [elevationSamples, setElevationSamples] = useState<GeoElevationSample[]>([]);
    const [elevationLoading, setElevationLoading] = useState(false);
    const [showProfileChart, setShowProfileChart] = useState(false);
    const [showSaveDraftForm, setShowSaveDraftForm] = useState(false);
    const [draftName, setDraftName] = useState('');
    const [draftWaypointCategory, setDraftWaypointCategory] =
        useState<SiteWaypointCategory>('BOCAMINA');
    const [savingGis, setSavingGis] = useState(false);
    const [gisStepUp, setGisStepUp] = useState<{
        title: string;
        payloadForHash: unknown;
        execute: (res: AdminStepUpOtpConfirmResult) => Promise<void>;
    } | null>(null);

    const loadGisFeatures = useCallback(async () => {
        if (!projectId || !hasExactCoordinates) {
            setGisFeatures([]);
            return;
        }
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (isOffline) return;
        try {
            const list = await b2bProjectsService.listProjectGisFeatures(projectId, accountId);
            setGisFeatures(list);
        } catch {
            // Degradación silenciosa sin bloquear el visor
        }
    }, [accountId, hasExactCoordinates, projectId]);

    useEffect(() => {
        void loadGisFeatures();
    }, [loadGisFeatures]);

    useEffect(() => {
        if (activeTool !== 'ROAD_ROUTE' || draftVertices.length < 2) {
            routeReqIdRef.current += 1;
            setRouteResult(null);
            setRouteLoading(false);
            return;
        }
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (isOffline) {
            setRouteResult(null);
            setRouteLoading(false);
            return;
        }
        const reqId = ++routeReqIdRef.current;
        const timer = window.setTimeout(async () => {
            setRouteLoading(true);
            try {
                const origin = draftVertices[0];
                const destination = draftVertices[draftVertices.length - 1];
                const intermediates = draftVertices.slice(1, -1).slice(0, 10);
                const res = await b2bProjectsService.computeGeoRoute({
                    origin: { lat: origin.lat, lng: origin.lng },
                    destination: { lat: destination.lat, lng: destination.lng },
                    intermediates: intermediates.map((v) => ({ lat: v.lat, lng: v.lng })),
                });
                if (routeReqIdRef.current === reqId) {
                    setRouteResult(res);
                }
            } catch {
                if (routeReqIdRef.current === reqId) {
                    setRouteResult(null);
                }
            } finally {
                if (routeReqIdRef.current === reqId) {
                    setRouteLoading(false);
                }
            }
        }, 300);
        return () => window.clearTimeout(timer);
    }, [activeTool, draftVertices]);

    useEffect(() => {
        if (viewMode !== '2D') return;
        if ((activeTool !== 'MEASURE' && activeTool !== 'FREE_TRACK') || draftVertices.length < 2) {
            elevReqIdRef.current += 1;
            setElevationSamples([]);
            setElevationLoading(false);
            return;
        }
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (isOffline) {
            setElevationSamples([]);
            setElevationLoading(false);
            return;
        }
        const reqId = ++elevReqIdRef.current;
        const timer = window.setTimeout(async () => {
            setElevationLoading(true);
            try {
                const res = await b2bProjectsService.fetchGeoElevationProfile({
                    points: draftVertices.slice(0, 50).map((v) => ({ lat: v.lat, lng: v.lng })),
                    samples: 32,
                });
                if (elevReqIdRef.current === reqId) {
                    if (res.source === 'GOOGLE_ELEVATION' && res.samples.length >= 2) {
                        setElevationSamples(
                            res.samples.map((s) => ({
                                lat: s.lat,
                                lng: s.lng,
                                distM: s.distM,
                                elevationM: s.elevationM,
                            }))
                        );
                    } else {
                        setElevationSamples([]);
                    }
                }
            } catch {
                if (elevReqIdRef.current === reqId) {
                    setElevationSamples([]);
                }
            } finally {
                if (elevReqIdRef.current === reqId) {
                    setElevationLoading(false);
                }
            }
        }, 400);
        return () => window.clearTimeout(timer);
    }, [activeTool, draftVertices, viewMode]);

    const handleTerrainSamplesReady = useCallback(
        (samples: Array<{ lat: number; lng: number; distM: number; elevationM: number }>) => {
            setElevationSamples(samples);
        },
        []
    );

    const gisOverlays = useMemo<SovereignGeoFeature[]>(
        () =>
            gisFeatures.map((f) => ({
                id: f.id,
                kind: f.kind,
                name: f.name,
                category: f.category ?? undefined,
                radiusM: f.radiusM ?? undefined,
                vertices: f.vertices.map((v) => ({
                    lat: v.lat,
                    lng: v.lng,
                    altM: typeof v.altM === 'number' ? v.altM : undefined,
                })),
                encodedPolyline: f.encodedPolyline ?? null,
                gradeAlert: f.gradeAlert,
                slopeAlert: f.slopeAlert,
            })),
        [gisFeatures]
    );

    const selectedGisFeature = useMemo(
        () => gisFeatures.find((f) => f.id === selectedGisFeatureId) || null,
        [gisFeatures, selectedGisFeatureId]
    );

    const handleActivateTool = useCallback(
        (tool: SovereignGeoTool) => {
            setOpenRailMenu('NONE');
            setSelectedGisFeatureId(null);
            setShowSaveDraftForm(false);
            setShowProfileChart(false);
            setRouteResult(null);
            setElevationSamples([]);
            setDraftName('');
            setActiveTool((prev) => {
                if (prev === tool) {
                    setDraftVertices([]);
                    return 'NONE';
                }
                setDraftVertices([]);
                return tool;
            });
        },
        [setOpenRailMenu]
    );

    const handleClearToolAndSelection = useCallback(() => {
        setActiveTool('NONE');
        setOpenRailMenu('NONE');
        setDraftVertices([]);
        setSelectedGisFeatureId(null);
        setRouteResult(null);
        setElevationSamples([]);
        setShowProfileChart(false);
        setShowSaveDraftForm(false);
        setDraftName('');
    }, [setOpenRailMenu]);

    const handleUndoVertex = useCallback(() => {
        setDraftVertices((prev) => prev.slice(0, -1));
    }, []);

    const handleMapVertexClick = useCallback(
        (pt: { lat: number; lng: number; fix?: CanonicalGeoFix }) => {
            if (activeTool === 'NONE') return;
            setSelectedGisFeatureId(null);
            setShowSaveDraftForm(false);
            if (activeTool === 'BLAST_RADIUS' || activeTool === 'WAYPOINT') {
                setDraftVertices([{ lat: pt.lat, lng: pt.lng }]);
                return;
            }
            setDraftVertices((prev) => [...prev.slice(0, 49), { lat: pt.lat, lng: pt.lng }]);
        },
        [activeTool]
    );

    const handleTerrainVertexClick = useCallback(
        (pt: { lat: number; lng: number; altM?: number }) => {
            if (activeTool === 'NONE') return;
            setSelectedGisFeatureId(null);
            setShowSaveDraftForm(false);
            const nextPt: SovereignGeoVertex = {
                lat: pt.lat,
                lng: pt.lng,
                ...(typeof pt.altM === 'number' && Number.isFinite(pt.altM)
                    ? { altM: pt.altM }
                    : {}),
            };
            if (activeTool === 'BLAST_RADIUS' || activeTool === 'WAYPOINT') {
                setDraftVertices([nextPt]);
                return;
            }
            setDraftVertices((prev) => [...prev.slice(0, 49), nextPt]);
        },
        [activeTool]
    );

    const handleSelectGisFeature = useCallback(
        (featureId: string) => {
            const target = gisFeatures.find((f) => f.id === featureId);
            if (!target) return;
            setActiveTool('NONE');
            setOpenRailMenu('NONE');
            setDraftVertices([]);
            setShowSaveDraftForm(false);
            setShowProfileChart(false);
            setSelectedGisFeatureId(target.id);
            const v0 = target.vertices[0];
            if (v0) {
                focusNonceRef.current += 1;
                setFocusRequest3D({
                    lat: v0.lat,
                    lng: v0.lng,
                    radiusM: target.radiusM ?? undefined,
                    nonce: focusNonceRef.current,
                });
            }
        },
        [gisFeatures, setOpenRailMenu]
    );

    const activeDraftMetrics = useMemo(() => {
        if (activeTool === 'MEASURE' || activeTool === 'FREE_TRACK') {
            const line = computePolylineMetrics(draftVertices);
            const elev = computeElevationAndSlopeMetrics(elevationSamples);
            return { line, elev };
        }
        if (activeTool === 'AREA') {
            const poly = computePolygonMetrics(draftVertices);
            return { poly };
        }
        if (activeTool === 'BLAST_RADIUS') {
            const center = draftVertices[0];
            const ring = center ? generateBlastRadiusRing(center, draftBlastRadiusM) : null;
            const collisionCandidates = gisFeatures
                .filter((f) => f.kind === 'WAYPOINT' && f.vertices[0])
                .map((f) => ({
                    id: f.id,
                    name: f.name,
                    category: f.category ?? undefined,
                    lat: f.vertices[0].lat,
                    lng: f.vertices[0].lng,
                }));
            const collisions = center
                ? detectBlastRadiusCollisions(center, draftBlastRadiusM, collisionCandidates)
                : [];
            return { ring, collisions };
        }
        if (activeTool === 'WAYPOINT') {
            const v0 = draftVertices[0];
            let utmText = '';
            if (v0) {
                try {
                    utmText = wgs84ToUtm(v0.lat, v0.lng).formatted;
                } catch {
                    utmText = `${v0.lat.toFixed(5)}, ${v0.lng.toFixed(5)}`;
                }
            }
            return { utmText };
        }
        return {};
    }, [activeTool, draftBlastRadiusM, draftVertices, elevationSamples, gisFeatures]);

    const selectedFeatureCollisions = useMemo(() => {
        if (!selectedGisFeature || selectedGisFeature.kind !== 'BLAST_RADIUS') return [];
        const center = selectedGisFeature.vertices[0];
        const radiusM = selectedGisFeature.radiusM ?? 0;
        if (!center || radiusM <= 0) return [];
        const collisionCandidates = gisFeatures
            .filter((f) => f.kind === 'WAYPOINT' && f.id !== selectedGisFeature.id && f.vertices[0])
            .map((f) => ({
                id: f.id,
                name: f.name,
                category: f.category ?? undefined,
                lat: f.vertices[0].lat,
                lng: f.vertices[0].lng,
            }));
        return detectBlastRadiusCollisions(center, radiusM, collisionCandidates);
    }, [gisFeatures, selectedGisFeature]);

    const canSaveDraft = useMemo(() => {
        if (!effectiveCanEditOperationalGis || activeTool === 'NONE') return false;
        if (activeTool === 'WAYPOINT' || activeTool === 'BLAST_RADIUS') {
            return draftVertices.length >= 1;
        }
        if (activeTool === 'AREA') return draftVertices.length >= 3;
        if (activeTool === 'MEASURE' || activeTool === 'FREE_TRACK') {
            return draftVertices.length >= 2;
        }
        if (activeTool === 'ROAD_ROUTE') {
            return draftVertices.length >= 2 && Boolean(routeResult);
        }
        return false;
    }, [activeTool, draftVertices.length, effectiveCanEditOperationalGis, routeResult]);

    const hudSummaryText = useMemo(() => {
        if (selectedGisFeature) {
            if (selectedGisFeature.kind === 'BLAST_RADIUS') {
                const r = selectedGisFeature.radiusM ?? 0;
                const ha = (Math.PI * r * r) / 10_000;
                return `R ${Math.round(r)} m · ${formatDecimalComma(ha, 2)} ha`;
            }
            if (selectedGisFeature.kind === 'POLYGON') {
                const aM2 = selectedGisFeature.metrics?.areaM2 ?? 0;
                const aHa = selectedGisFeature.metrics?.areaHa ?? aM2 / 10_000;
                const pM = selectedGisFeature.metrics?.perimeterM ?? 0;
                return `${formatAreaMetric(aM2, aHa)} · ${formatMetersMetric(pM)}`;
            }
            if (selectedGisFeature.kind === 'ROAD_ROUTE') {
                const distM = selectedGisFeature.metrics?.distanceM ?? 0;
                const min = selectedGisFeature.metrics?.durationMin ?? 0;
                const heavy = selectedGisFeature.metrics?.heavyVehicleDurationMin;
                const base = `${formatDecimalComma(distM / 1000, 1)} km · ${Math.round(min)} min`;
                const heavyPart =
                    typeof heavy === 'number' && Number.isFinite(heavy)
                        ? ` · ${t('b2b_location.tool_heavy_short', 'PESADO')} ${Math.round(heavy)} min`
                        : '';
                const estPart =
                    selectedGisFeature.source === 'HAVERSINE_ESTIMATE'
                        ? ` · ${t('b2b_location.tool_route_haversine_short', 'EST.')}`
                        : '';
                return `${base}${heavyPart}${estPart}`;
            }
            if (selectedGisFeature.kind === 'FREE_TRACK') {
                const distM = selectedGisFeature.metrics?.distanceM ?? 0;
                const brg = selectedGisFeature.metrics?.bearingDeg ?? 0;
                const gain = selectedGisFeature.metrics?.elevationGainM;
                const maxG = selectedGisFeature.metrics?.maxGradePct;
                const elevPart =
                    typeof gain === 'number' && gain > 0
                        ? ` · Δ+${Math.round(gain)} m · ${formatDecimalComma(maxG ?? 0, 1)}%`
                        : '';
                return `${formatMetersMetric(distM)} · ${Math.round(brg)}° ${bearingToCardinal(brg)}${elevPart}`;
            }
            const v0 = selectedGisFeature.vertices[0];
            return v0?.utmFormatted || (v0 ? `${v0.lat.toFixed(5)}, ${v0.lng.toFixed(5)}` : '--');
        }

        if (activeTool === 'MEASURE' || activeTool === 'FREE_TRACK') {
            if (draftVertices.length < 2 || !activeDraftMetrics.line) {
                return draftVertices[0]
                    ? wgs84ToUtm(draftVertices[0].lat, draftVertices[0].lng).formatted
                    : '--';
            }
            const { distanceM, bearingDeg, overallCardinal } = activeDraftMetrics.line;
            const elev = activeDraftMetrics.elev;
            const elevPart =
                elev && elev.maxAltM !== null && elev.minAltM !== null
                    ? ` · Δ+${Math.round(elev.elevationGainM)} m · ${formatDecimalComma(elev.maxGradePct, 1)}%`
                    : '';
            return `${formatMetersMetric(distanceM)} · ${Math.round(bearingDeg)}° ${overallCardinal}${elevPart}`;
        }
        if (activeTool === 'AREA') {
            if (draftVertices.length < 3 || !activeDraftMetrics.poly) {
                return `${draftVertices.length}/3`;
            }
            return `${formatAreaMetric(activeDraftMetrics.poly.areaM2, activeDraftMetrics.poly.areaHa)} · ${formatMetersMetric(activeDraftMetrics.poly.perimeterM)}`;
        }
        if (activeTool === 'BLAST_RADIUS') {
            const ha = (Math.PI * draftBlastRadiusM * draftBlastRadiusM) / 10_000;
            return `R ${draftBlastRadiusM} m · ${formatDecimalComma(ha, 2)} ha`;
        }
        if (activeTool === 'ROAD_ROUTE') {
            if (!routeResult) return draftVertices.length < 2 ? `${draftVertices.length}/2` : '--';
            const base = `${formatDecimalComma(routeResult.distanceKm, 1)} km · ${Math.round(routeResult.durationMin)} min · ${t('b2b_location.tool_heavy_short', 'PESADO')} ${Math.round(routeResult.heavyVehicleDurationMin)} min`;
            return routeResult.source === 'HAVERSINE_ESTIMATE'
                ? `${base} · ${t('b2b_location.tool_route_haversine_short', 'EST.')}`
                : base;
        }
        if (activeTool === 'WAYPOINT') {
            return activeDraftMetrics.utmText || '--';
        }
        return '';
    }, [
        activeDraftMetrics,
        activeTool,
        draftBlastRadiusM,
        draftVertices,
        routeResult,
        selectedGisFeature,
        t,
    ]);

    const hudHasAlert = useMemo(() => {
        if (selectedGisFeature) {
            return Boolean(
                selectedGisFeature.gradeAlert ||
                    selectedGisFeature.slopeAlert ||
                    selectedGisFeature.category === 'POLVORIN' ||
                    selectedGisFeature.category === 'ZONA_SEGURIDAD' ||
                    selectedFeatureCollisions.length > 0
            );
        }
        if (activeTool === 'MEASURE' || activeTool === 'FREE_TRACK') {
            return Boolean(
                activeDraftMetrics.elev?.rampAlert || activeDraftMetrics.elev?.slopeAlert
            );
        }
        if (activeTool === 'BLAST_RADIUS') {
            return Boolean((activeDraftMetrics.collisions || []).length > 0);
        }
        if (activeTool === 'WAYPOINT') {
            return (
                draftWaypointCategory === 'POLVORIN' ||
                draftWaypointCategory === 'ZONA_SEGURIDAD'
            );
        }
        return false;
    }, [
        activeDraftMetrics.collisions,
        activeDraftMetrics.elev?.rampAlert,
        activeDraftMetrics.elev?.slopeAlert,
        activeTool,
        draftWaypointCategory,
        selectedFeatureCollisions.length,
        selectedGisFeature,
    ]);

    const handleCopyHudMetrics = useCallback(() => {
        const parts: string[] = [];
        if (hudSummaryText && hudSummaryText !== '--') parts.push(hudSummaryText);
        if (selectedGisFeature?.vertices[0]?.utmFormatted) {
            parts.push(selectedGisFeature.vertices[0].utmFormatted);
        } else if (draftVertices[0]) {
            try {
                parts.push(wgs84ToUtm(draftVertices[0].lat, draftVertices[0].lng).formatted);
            } catch {
                parts.push(`${draftVertices[0].lat.toFixed(6)}, ${draftVertices[0].lng.toFixed(6)}`);
            }
        }
        const text = parts.join(' | ');
        if (!text || typeof navigator === 'undefined' || !navigator.clipboard) return;
        void navigator.clipboard.writeText(text).catch(() => {});
    }, [draftVertices, hudSummaryText, selectedGisFeature]);

    const handleSubmitSaveDraft = useCallback(async () => {
        if (!effectiveCanEditOperationalGis || !canSaveDraft) return;
        const kind = mapToolToGisKind(activeTool);
        if (!kind) return;
        const cleanName = draftName.trim();
        if (!cleanName) return;

        const category: SiteWaypointCategory | null =
            kind === 'WAYPOINT' ? draftWaypointCategory : null;

        let verticesToSave = draftVertices.map((v) => ({
            lat: v.lat,
            lng: v.lng,
            ...(typeof v.altM === 'number' && Number.isFinite(v.altM) ? { altM: v.altM } : {}),
        }));
        let encodedPolyline: string | null = null;
        let source: CreateSiteGisFeaturePayload['source'] = 'MANUAL';
        let metrics: CreateSiteGisFeaturePayload['metrics'] = {};

        if (kind === 'ROAD_ROUTE' && routeResult) {
            encodedPolyline = routeResult.encodedPolyline ?? null;
            source = routeResult.source;
            metrics = {
                distanceM: routeResult.distanceM,
                durationMin: routeResult.durationMin,
                heavyVehicleDurationMin: routeResult.heavyVehicleDurationMin,
                hasUnpavedApproachWarning: routeResult.hasUnpavedApproachWarning,
            };
            if (encodedPolyline) {
                const decoded = decodeEncodedPolylineLatLng(encodedPolyline);
                if (decoded.length >= 2) {
                    const step = Math.max(1, Math.ceil(decoded.length / 450));
                    verticesToSave = decoded
                        .filter((_, idx) => idx === 0 || idx === decoded.length - 1 || idx % step === 0)
                        .slice(0, 500);
                }
            }
        } else if (kind === 'FREE_TRACK') {
            const line = computePolylineMetrics(draftVertices);
            const elev = computeElevationAndSlopeMetrics(elevationSamples);
            if (elevationSamples.length >= 2) {
                source = 'GOOGLE_ELEVATION';
            }
            metrics = {
                distanceM: line.distanceM,
                bearingDeg: line.bearingDeg,
                ...(elev.maxAltM !== null ? { elevationGainM: elev.elevationGainM } : {}),
                ...(elev.maxAltM !== null ? { elevationLossM: elev.elevationLossM } : {}),
                ...(elev.maxAltM !== null ? { maxGradePct: elev.maxGradePct } : {}),
                ...(elev.maxAltM !== null ? { maxSlopeDeg: elev.maxSlopeDeg } : {}),
            };
        } else if (kind === 'POLYGON') {
            const poly = computePolygonMetrics(draftVertices);
            metrics = {
                areaM2: poly.areaM2,
                areaHa: poly.areaHa,
                perimeterM: poly.perimeterM,
            };
        } else if (kind === 'BLAST_RADIUS') {
            const ring = generateBlastRadiusRing(draftVertices[0], draftBlastRadiusM);
            metrics = {
                areaM2: ring.areaM2,
                areaHa: ring.areaHa,
                perimeterM: ring.perimeterM,
            };
        }

        const basePayload: Omit<
            CreateSiteGisFeaturePayload,
            'confirmationKeyword' | 'stepUpProof'
        > = {
            kind,
            name: cleanName,
            ...(category ? { category } : {}),
            ...(kind === 'BLAST_RADIUS' ? { radiusM: draftBlastRadiusM } : {}),
            vertices: verticesToSave,
            ...(encodedPolyline ? { encodedPolyline } : {}),
            metrics,
            source,
        };

        const isCritical = isCriticalSiteGisFeature(kind, category);
        if (isCritical) {
            setGisStepUp({
                title: t('b2b_location.tool_save_critical_title', 'GUARDAR CAPA CRÍTICA DS 132'),
                payloadForHash: basePayload,
                execute: async (res) => {
                    setSavingGis(true);
                    setErrorMessage(null);
                    try {
                        const created = await b2bProjectsService.createProjectGisFeature(
                            projectId,
                            {
                                ...basePayload,
                                confirmationKeyword: 'ACTUALIZAR',
                                stepUpProof: res.stepUpProof,
                            },
                            res.payloadHash,
                            accountId
                        );
                        setGisFeatures((prev) => [created, ...prev]);
                        setGisStepUp(null);
                        setShowSaveDraftForm(false);
                        setDraftName('');
                        setActiveTool('NONE');
                        setDraftVertices([]);
                        setSelectedGisFeatureId(created.id);
                    } catch (err) {
                        setErrorMessage(
                            err instanceof Error && err.message
                                ? err.message
                                : t('b2b_location.load_err', 'Error guardando capa operacional.')
                        );
                        throw err;
                    } finally {
                        setSavingGis(false);
                    }
                },
            });
            return;
        }

        setSavingGis(true);
        setErrorMessage(null);
        try {
            const created = await b2bProjectsService.createProjectGisFeature(
                projectId,
                basePayload,
                undefined,
                accountId
            );
            setGisFeatures((prev) => [created, ...prev]);
            setShowSaveDraftForm(false);
            setDraftName('');
            setActiveTool('NONE');
            setDraftVertices([]);
            setSelectedGisFeatureId(created.id);
        } catch (err) {
            setErrorMessage(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.load_err', 'Error guardando capa operacional.')
            );
        } finally {
            setSavingGis(false);
        }
    }, [
        accountId,
        activeTool,
        canSaveDraft,
        draftBlastRadiusM,
        draftName,
        draftVertices,
        draftWaypointCategory,
        effectiveCanEditOperationalGis,
        elevationSamples,
        projectId,
        routeResult,
        setErrorMessage,
        t,
    ]);

    const handleRequestDeleteSelectedGis = useCallback(() => {
        if (!effectiveCanEditOperationalGis || !selectedGisFeature) return;
        const targetId = selectedGisFeature.id;
        setGisStepUp({
            title: t('b2b_location.tool_delete_title', 'ELIMINAR CAPA OPERACIONAL'),
            payloadForHash: {},
            execute: async (res) => {
                setSavingGis(true);
                setErrorMessage(null);
                try {
                    await b2bProjectsService.deleteProjectGisFeature(
                        projectId,
                        targetId,
                        {
                            confirmationKeyword: 'ACTUALIZAR',
                            stepUpProof: res.stepUpProof,
                        },
                        res.payloadHash,
                        accountId
                    );
                    setGisFeatures((prev) => prev.filter((f) => f.id !== targetId));
                    setSelectedGisFeatureId(null);
                    setGisStepUp(null);
                } catch (err) {
                    setErrorMessage(
                        err instanceof Error && err.message
                            ? err.message
                            : t('b2b_location.load_err', 'Error eliminando capa operacional.')
                    );
                    throw err;
                } finally {
                    setSavingGis(false);
                }
            },
        });
    }, [accountId, effectiveCanEditOperationalGis, projectId, selectedGisFeature, setErrorMessage, t]);

    return {
        activeTool,
        draftVertices,
        draftBlastRadiusM,
        setDraftBlastRadiusM,
        gisFeatures,
        selectedGisFeatureId,
        selectedGisFeature,
        focusRequest3D,
        routeResult,
        routeLoading,
        elevationSamples,
        elevationLoading,
        showProfileChart,
        setShowProfileChart,
        showSaveDraftForm,
        setShowSaveDraftForm,
        draftName,
        setDraftName,
        draftWaypointCategory,
        setDraftWaypointCategory,
        savingGis,
        gisStepUp,
        setGisStepUp,
        gisOverlays,
        draftCollisionsCount: (activeDraftMetrics.collisions || []).length,
        selectedFeatureCollisionsCount: selectedFeatureCollisions.length,
        canSaveDraft,
        hudSummaryText,
        hudHasAlert,
        handleTerrainSamplesReady,
        handleActivateTool,
        handleClearToolAndSelection,
        handleUndoVertex,
        handleMapVertexClick,
        handleTerrainVertexClick,
        handleSelectGisFeature,
        handleCopyHudMetrics,
        handleSubmitSaveDraft,
        handleRequestDeleteSelectedGis,
    };
}
