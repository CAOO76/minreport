import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
    ComplianceAlert,
    CriticalPoiCategory,
    CriticalPoiItem,
    CreateSiteGisFeaturePayload,
    GeoRouteResponse,
    KmzGeometrySummary,
    OperationalGateEvaluation,
    PillarFinding,
    ProjectLocationPrecision,
    SiteEnvironmentalOperationsSnapshot,
    SiteGeoIntelligence,
    SiteGeoPrecision,
    SiteGisFeature,
    SiteGisFeatureKind,
    SiteWaypointCategory,
} from '../../../contracts/mining-projects.contracts';
import { isCriticalSiteGisFeature } from '../../../contracts/mining-projects.contracts';
import type { CanonicalGeoFix } from '../../../contracts/geo.contracts';
import { b2bProjectsService } from '../../../services/b2bProjectsService';
import {
    bearingToCardinal,
    computeElevationAndSlopeMetrics,
    computePolygonMetrics,
    computePolylineMetrics,
    decodeEncodedPolylineLatLng,
    detectBlastRadiusCollisions,
    generateBlastRadiusRing,
    type GeoElevationSample,
} from '../../../core/geo/gisMeasurementKernel';
import {
    buildCanonicalGeoFix,
    parseChileanUtmString,
    utmToWgs84WithDatum,
    wgs84ToUtm,
    type ChileanGeodeticDatum,
} from '../../../core/geo/wgs84UtmProjection';
import {
    loadSiteLocationCache,
    saveSiteLocationCache,
} from '../../../core/geo/siteLocationOfflineCache';
import { downloadDs132EmergencyCardPdf } from '../../../core/geo/emergencyCardPdfGenerator';
import { SovereignGeoMapLazy } from '../../geo/SovereignGeoMapLazy';
import type {
    SovereignGeoFeature,
    SovereignGeoTool,
    SovereignGeoVertex,
} from '../../geo/SovereignGeoMap';
import { SitePhotorealistic3DStageLazy } from '../../geo/SitePhotorealistic3DStageLazy';
import { CopyButton } from '../../common/CopyButton';
import { M3LinearProgress } from '../../common/M3LinearProgress';
import AdminStepUpOtpModal, {
    type AdminStepUpOtpConfirmResult,
} from '../AdminStepUpOtpModal';
import {
    FaenaEnvironmentalPanel,
    type LocationPanelSubView,
} from './FaenaEnvironmentalPanel';
import { FaenaFuelPricesPanel } from './FaenaFuelPricesPanel';
import { formatCasTelemetry } from './faenasFormTypes';

/**
 * MINREPORT — SECCIÓN UBICACIÓN DE FAENA (Minimalismo Operativo Absoluto · GEMINI.md §3)
 * - Macro-Layout Full-Bleed Áureo estricto 61.8% / 38.2% (`lg:border-l` hairline, cero cajas externas).
 * - Estado Dual Cero-Falsos:
 *   1. Sin Coordenadas Exactas (`COMMUNE_CENTROID` / `NONE`): sin pin urbano, sin 3D/clima/cota falsa,
 *      2 acciones únicas (`INGRESAR UTM / GPS` con modal vacío y `CARGAR KMZ / KML`) + tira `131|132|133`.
 *   2. Coordenadas Exactas Verificadas (`EXACT_KMZ | EXACT_UTM | EXACT_GPS`): 1 sola barra superior
 *      contextual `56px` Icon-First, visor `<SovereignGeoMapLazy embedBare />` / 3D, 1 sola cinta inferior
 *      unificada con clima vivo (`envSnapshot.currentWeather`) y 4 sub-tabs Icon-First puras.
 */

export interface FaenaLocationTabProps {
    projectId: string;
    projectName: string;
    accountId: string;
    coordinates?: { lat: number; lng: number } | null;
    utmCoordinate?: string | null;
    region?: string | null;
    commune?: string | null;
    locationPrecision?: ProjectLocationPrecision | null;
    hasExactLocation?: boolean | null;
    hasDocuments?: boolean;
    readOnly?: boolean;
    canEditOperationalGis?: boolean;
    findings?: PillarFinding[];
    alerts?: ComplianceAlert[];
    focusedFindingId?: string | null;
    onRequestRefreshProject?: () => Promise<void> | void;
    onReprocessCas?: () => Promise<void> | void;
}

type StageViewMode = '2D' | '3D';
type LocationEditMode = 'UTM' | 'WGS84';
type RailSubmenu = 'NONE' | 'ROUTE' | 'LAYERS';
type MapBasemapOption = 'google-hybrid' | 'google-satellite';

const WAYPOINT_CATEGORIES: readonly SiteWaypointCategory[] = [
    'BOCAMINA',
    'ACOPIO',
    'BOTADERO',
    'POLVORIN',
    'ZONA_SEGURIDAD',
    'ACCESO',
    'PLANTA',
];

function formatMetersMetric(m: number): string {
    if (!Number.isFinite(m) || m <= 0) return '0 m';
    if (m >= 1000) {
        return `${(m / 1000).toFixed(2).replace('.', ',')} km`;
    }
    return `${Math.round(m).toLocaleString('es-CL')} m`;
}

function formatAreaMetric(areaM2: number, areaHa: number): string {
    if (!Number.isFinite(areaM2) || areaM2 <= 0) return '0 m²';
    if (areaM2 < 10_000) {
        return `${Math.round(areaM2).toLocaleString('es-CL')} m²`;
    }
    return `${areaHa.toFixed(2).replace('.', ',')} ha`;
}

function formatDecimalComma(value: number, decimals: number = 1): string {
    if (!Number.isFinite(value)) return '0';
    return value.toFixed(decimals).replace('.', ',');
}

function mapToolToGisKind(tool: SovereignGeoTool): SiteGisFeatureKind | null {
    switch (tool) {
        case 'MEASURE':
        case 'FREE_TRACK':
            return 'FREE_TRACK';
        case 'AREA':
            return 'POLYGON';
        case 'BLAST_RADIUS':
            return 'BLAST_RADIUS';
        case 'ROAD_ROUTE':
            return 'ROAD_ROUTE';
        case 'WAYPOINT':
            return 'WAYPOINT';
        default:
            return null;
    }
}

function renderGisKindIcon(kind: SiteGisFeatureKind, className: string): React.ReactNode {
    switch (kind) {
        case 'WAYPOINT':
            return <span className={`material-symbols-outlined ${className}`}>place</span>;
        case 'FREE_TRACK':
            return <span className={`material-symbols-outlined ${className}`}>polyline</span>;
        case 'ROAD_ROUTE':
            return <span className={`material-symbols-outlined ${className}`}>route</span>;
        case 'POLYGON':
            return <span className={`material-symbols-outlined ${className}`}>square_foot</span>;
        case 'BLAST_RADIUS':
            return (
                <span className={`material-symbols-outlined ${className}`}>
                    radio_button_checked
                </span>
            );
    }
}

function formatFeatureShortMetric(feature: SiteGisFeature): string {
    if (feature.kind === 'BLAST_RADIUS') {
        const r = feature.radiusM ?? 0;
        const areaHa = (Math.PI * r * r) / 10_000;
        return `R ${Math.round(r)} m · ${formatDecimalComma(areaHa, 2)} ha`;
    }
    if (feature.kind === 'POLYGON') {
        const areaM2 = feature.metrics?.areaM2 ?? 0;
        const areaHa = feature.metrics?.areaHa ?? areaM2 / 10_000;
        return formatAreaMetric(areaM2, areaHa);
    }
    if (feature.kind === 'ROAD_ROUTE') {
        const distM = feature.metrics?.distanceM ?? 0;
        const km = distM / 1000;
        const min = feature.metrics?.durationMin;
        return typeof min === 'number' && Number.isFinite(min)
            ? `${formatDecimalComma(km, 1)} km · ${Math.round(min)} min`
            : `${formatDecimalComma(km, 1)} km`;
    }
    if (feature.kind === 'FREE_TRACK') {
        const distM = feature.metrics?.distanceM ?? 0;
        return formatMetersMetric(distM);
    }
    const v0 = feature.vertices[0];
    if (v0?.utmFormatted) return v0.utmFormatted;
    if (v0) return `${v0.lat.toFixed(5)}, ${v0.lng.toFixed(5)}`;
    return '--';
}

interface PendingLocationPayload {
    mode: LocationEditMode;
    eastingM?: number;
    northingM?: number;
    zone?: number;
    hemisphere?: 'S' | 'N';
    datum?: ChileanGeodeticDatum;
    lat?: number;
    lng?: number;
}

const FLAT_ICON_BTN_CLASS =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

const EMERGENCY_CATEGORIES: ReadonlySet<CriticalPoiCategory> = new Set([
    'HEALTH_URGENCY',
    'FIRE_RESCUE',
    'POLICE',
    'SERNAGEOMIN',
]);

const EMERGENCY_ORDER: CriticalPoiCategory[] = [
    'HEALTH_URGENCY',
    'FIRE_RESCUE',
    'POLICE',
    'SERNAGEOMIN',
];

const LOGISTICS_ORDER: CriticalPoiCategory[] = [
    'NEAREST_LOCALITY',
    'FUEL_DIESEL',
    'ENAMI_BUYER',
];

function inferDefaultZoneFromRegion(region?: string | null): number {
    const norm = String(region || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase();
    if (
        norm &&
        /(NUBLE|BIOBIO|BIO[\s-]*BIO|ARAUCANIA|LOS RIOS|LOS LAGOS|AYSEN|AISEN|MAGALLANES)/.test(
            norm
        )
    ) {
        return 18;
    }
    return 19;
}

function getPoiCategoryIcon(category: CriticalPoiCategory): string {
    switch (category) {
        case 'HEALTH_URGENCY':
            return 'local_hospital';
        case 'FIRE_RESCUE':
            return 'local_fire_department';
        case 'POLICE':
            return 'local_police';
        case 'SERNAGEOMIN':
            return 'gavel';
        case 'FUEL_DIESEL':
            return 'local_gas_station';
        case 'NEAREST_LOCALITY':
            return 'location_city';
        case 'ENAMI_BUYER':
            return 'factory';
        default:
            return 'location_city';
    }
}

function getPoiCategoryI18nKey(category: CriticalPoiCategory): [string, string] {
    switch (category) {
        case 'HEALTH_URGENCY':
            return ['b2b_location.cat_health', 'URGENCIA / SALUD'];
        case 'FIRE_RESCUE':
            return ['b2b_location.cat_fire', 'BOMBEROS / RESCATE'];
        case 'POLICE':
            return ['b2b_location.cat_police', 'CARABINEROS'];
        case 'SERNAGEOMIN':
            return ['b2b_location.cat_sernageomin', 'SERNAGEOMIN'];
        case 'FUEL_DIESEL':
            return ['b2b_location.cat_fuel', 'SERVICENTRO DIÉSEL'];
        case 'NEAREST_LOCALITY':
            return ['b2b_location.cat_locality', 'LOCALIDAD BASE'];
        case 'ENAMI_BUYER':
            return ['b2b_location.cat_enami', 'PLANTA / PODER ENAMI'];
        default:
            return ['b2b_location.cat_locality', category];
    }
}

function getGateShortLabel(
    code: OperationalGateEvaluation['code'],
    t: (key: string, fallback: string) => string
): string {
    switch (code) {
        case 'CRANE_LIFT':
            return t('b2b_location.gate_crane_short', 'IZAJE');
        case 'BLASTING':
            return t('b2b_location.gate_blasting_short', 'TRONADURA');
        case 'FIELD_CREW':
            return t('b2b_location.gate_crew_short', 'PERSONAL');
        case 'HAUL_ACCESS':
            return t('b2b_location.gate_access_short', 'ACCESOS');
        default:
            return code;
    }
}

function evaluatePoiException(poi: CriticalPoiItem): {
    isAlert: boolean;
    reasonKey: string | null;
    reasonDefault: string;
} {
    if (
        poi.category === 'HEALTH_URGENCY' &&
        typeof poi.durationMin === 'number' &&
        poi.durationMin > 60
    ) {
        return {
            isAlert: true,
            reasonKey: 'b2b_location.urgency_gt60_alert',
            reasonDefault: 'URGENCIA > 60 MIN',
        };
    }
    if (
        poi.category === 'FUEL_DIESEL' &&
        typeof poi.distanceKm === 'number' &&
        poi.distanceKm > 50
    ) {
        return {
            isAlert: true,
            reasonKey: 'b2b_location.diesel_gt50_alert',
            reasonDefault: 'DIÉSEL > 50 KM',
        };
    }
    if (poi.hasUnpavedApproachWarning) {
        return {
            isAlert: true,
            reasonKey: 'b2b_location.unpaved_warning',
            reasonDefault: 'TRAMO HUELLA MINERA',
        };
    }
    return { isAlert: false, reasonKey: null, reasonDefault: '' };
}

function formatDistanceMin(
    distanceKm: number | null | undefined,
    durationMin: number | null | undefined
): string {
    const kmPart =
        typeof distanceKm === 'number' && Number.isFinite(distanceKm)
            ? `${distanceKm.toFixed(1).replace('.', ',')} km`
            : '-- km';
    const minPart =
        typeof durationMin === 'number' && Number.isFinite(durationMin)
            ? `${Math.round(durationMin)} min`
            : '-- min';
    return `${kmPart} · ${minPart}`;
}

function sanitizeTelHref(phone: string): string {
    return `tel:${phone.replace(/[^\d+]/g, '')}`;
}

function isExactGeoPrecision(
    precision: ProjectLocationPrecision | SiteGeoPrecision | null | undefined
): precision is Exclude<SiteGeoPrecision, 'COMMUNE_CENTROID'> {
    return precision === 'EXACT_KMZ' || precision === 'EXACT_UTM' || precision === 'EXACT_GPS';
}

function buildLocalFallbackIntelligence(props: FaenaLocationTabProps): SiteGeoIntelligence | null {
    if (
        !props.coordinates ||
        !Number.isFinite(props.coordinates.lat) ||
        !Number.isFinite(props.coordinates.lng)
    ) {
        return null;
    }
    if (
        props.hasExactLocation === false ||
        props.locationPrecision === 'COMMUNE_CENTROID' ||
        props.locationPrecision === 'NONE'
    ) {
        return null;
    }
    try {
        const normLat = Number(props.coordinates.lat.toFixed(6));
        const normLng = Number(props.coordinates.lng.toFixed(6));
        const fix = buildCanonicalGeoFix({
            lat: normLat,
            lng: normLng,
            source: 'MANUAL_INPUT',
        });
        const precision: SiteGeoPrecision = isExactGeoPrecision(props.locationPrecision)
            ? props.locationPrecision
            : props.utmCoordinate
              ? 'EXACT_UTM'
              : 'EXACT_GPS';
        return {
            projectId: props.projectId,
            tenantId: props.accountId,
            coordinates: { lat: fix.lat, lng: fix.lng },
            precision,
            hasExactLocation: true,
            utmFormatted: props.utmCoordinate || fix.utm.formatted,
            utmZone: fix.utm.zone,
            utmBand: fix.utm.band,
            epsg: fix.utm.epsg,
            datum: fix.utm.datum,
            elevationM: null,
            hipobariaDs594Active: false,
            addressFormatted: null,
            region: props.region || null,
            commune: props.commune || null,
            kmzAsset: null,
            criticalPois: [],
            google3DTilesAvailable: false,
            sourcesUsed: ['LOCAL_COORDINATES'],
            computedAtMs: Date.now(),
            expiresAtMs: Date.now() + 86_400_000,
        };
    } catch {
        return null;
    }
}

export const FaenaLocationTab: React.FC<FaenaLocationTabProps> = ({
    projectId,
    projectName,
    accountId,
    coordinates = null,
    utmCoordinate = null,
    region = null,
    commune = null,
    locationPrecision = null,
    hasExactLocation = null,
    hasDocuments = false,
    readOnly = false,
    canEditOperationalGis,
    findings = [],
    alerts = [],
    focusedFindingId = null,
    onRequestRefreshProject,
    onReprocessCas,
}) => {
    const [lastUploadedKmz, setLastUploadedKmz] = useState<KmzGeometrySummary | null>(null);
    const { t } = useTranslation();
    const effectiveCanEditOperationalGis =
        typeof canEditOperationalGis === 'boolean' ? canEditOperationalGis : !readOnly;
    const kmzInputRef = useRef<HTMLInputElement | null>(null);
    const viewerContainerRef = useRef<HTMLDivElement | null>(null);
    const routeReqIdRef = useRef(0);
    const elevReqIdRef = useRef(0);
    const focusNonceRef = useRef(0);

    const [viewMode, setViewMode] = useState<StageViewMode>('2D');
    const [basemapId, setBasemapId] = useState<MapBasemapOption>('google-hybrid');
    const [showUtmGrid, setShowUtmGrid] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [fullscreenHeightPx, setFullscreenHeightPx] = useState<number>(() =>
        typeof window !== 'undefined' ? Math.max(500, window.innerHeight) : 720
    );
    const [openRailMenu, setOpenRailMenu] = useState<RailSubmenu>('NONE');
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
    const [panelSubView, setPanelSubView] = useState<LocationPanelSubView>('POIS');
    const [intelligence, setIntelligence] = useState<SiteGeoIntelligence | null>(null);
    const [envSnapshot, setEnvSnapshot] = useState<SiteEnvironmentalOperationsSnapshot | null>(
        null
    );
    const [envLoading, setEnvLoading] = useState(false);
    const [fuelRefreshSignal, setFuelRefreshSignal] = useState(0);
    const [mapRefreshSignal, setMapRefreshSignal] = useState(0);
    const [selectedPoiId, setSelectedPoiId] = useState<string | null>(null);
    const [isFromOfflineCache, setIsFromOfflineCache] = useState(false);
    const [loading, setLoading] = useState(true);
    const [uploadingKmz, setUploadingKmz] = useState(false);
    const [exportingKmz, setExportingKmz] = useState(false);
    const [exportingPdf, setExportingPdf] = useState(false);
    const [reprocessingCas, setReprocessingCas] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    // Estado del modal de ingreso/edición in-situ de coordenadas UTM / WGS84
    const [coordModalOpen, setCoordModalOpen] = useState(false);
    const [coordMode, setCoordMode] = useState<LocationEditMode>('UTM');
    const [utmPasteText, setUtmPasteText] = useState('');
    const [eastingInput, setEastingInput] = useState('');
    const [northingInput, setNorthingInput] = useState('');
    const [zoneInput, setZoneInput] = useState<number>(() => inferDefaultZoneFromRegion(region));
    const [hemisphereInput, setHemisphereInput] = useState<'S' | 'N'>('S');
    const [datumInput, setDatumInput] = useState<ChileanGeodeticDatum>('SIRGAS_CHILE');
    const [latInput, setLatInput] = useState('');
    const [lngInput, setLngInput] = useState('');
    const [coordFormError, setCoordFormError] = useState<string | null>(null);

    // Estado del gate Step-Up OTP + palabra "ACTUALIZAR"
    const [stepUpOpen, setStepUpOpen] = useState(false);
    const [pendingLocationPayload, setPendingLocationPayload] =
        useState<PendingLocationPayload | null>(null);
    const [savingLocation, setSavingLocation] = useState(false);

    const loadIntelligence = useCallback(
        async (forceRefresh: boolean = false) => {
            setLoading(true);
            setErrorMessage(null);

            let hydratedFromCache: SiteGeoIntelligence | null = null;
            if (!forceRefresh && accountId && projectId) {
                try {
                    const cached = await loadSiteLocationCache(accountId, projectId);
                    if (cached?.data) {
                        hydratedFromCache = cached.data;
                        setIntelligence(cached.data);
                        setIsFromOfflineCache(true);
                    }
                } catch {
                    // Continuar con carga en línea
                }
            }

            const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
            if (isOffline) {
                if (!hydratedFromCache) {
                    const fallback = buildLocalFallbackIntelligence({
                        projectId,
                        projectName,
                        accountId,
                        coordinates,
                        utmCoordinate,
                        region,
                        commune,
                        locationPrecision,
                        hasExactLocation,
                    });
                    if (fallback) {
                        setIntelligence(fallback);
                        setIsFromOfflineCache(true);
                    }
                }
                setLoading(false);
                return;
            }

            try {
                const fresh = await b2bProjectsService.getLocationIntelligence(projectId, {
                    accountId,
                    refresh: forceRefresh,
                });
                setIntelligence(fresh);
                setIsFromOfflineCache(false);
                if (accountId && projectId) {
                    void saveSiteLocationCache(accountId, projectId, fresh).catch(() => {});
                }
            } catch (err) {
                if (!hydratedFromCache) {
                    const fallback = buildLocalFallbackIntelligence({
                        projectId,
                        projectName,
                        accountId,
                        coordinates,
                        utmCoordinate,
                        region,
                        commune,
                        locationPrecision,
                        hasExactLocation,
                    });
                    if (fallback) {
                        setIntelligence(fallback);
                        setIsFromOfflineCache(true);
                    } else {
                        setErrorMessage(
                            err instanceof Error && err.message
                                ? err.message
                                : t(
                                      'b2b_location.load_err',
                                      'No se pudo cargar la ubicación de la faena.'
                                  )
                        );
                    }
                } else {
                    setIsFromOfflineCache(true);
                }
            } finally {
                setLoading(false);
            }
        },
        [
            accountId,
            commune,
            coordinates,
            hasExactLocation,
            locationPrecision,
            projectId,
            projectName,
            region,
            t,
            utmCoordinate,
        ]
    );

    const loadEnvironmental = useCallback(
        async (forceRefresh: boolean = false) => {
            if (!projectId) return;
            const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
            if (isOffline) return;
            setEnvLoading(true);
            try {
                const snap = await b2bProjectsService.getLocationEnvironmental(projectId, {
                    accountId,
                    refresh: forceRefresh,
                });
                setEnvSnapshot(snap ?? null);
            } catch {
                // Degradación silenciosa sin bloquear el mapa ni emergencias
            } finally {
                setEnvLoading(false);
            }
        },
        [accountId, projectId]
    );

    useEffect(() => {
        setSelectedPoiId(null);
        void loadIntelligence(false);
    }, [loadIntelligence]);

    // Precisión efectiva y detección estricta de coordenadas exactas
    const effectivePrecision = useMemo<ProjectLocationPrecision | null>(() => {
        if (intelligence) {
            if (intelligence.hasExactLocation === false) return 'COMMUNE_CENTROID';
            if (intelligence.precision) return intelligence.precision;
        }
        if (hasExactLocation === false) {
            return locationPrecision === 'NONE' ? 'NONE' : 'COMMUNE_CENTROID';
        }
        if (locationPrecision) return locationPrecision;
        if (
            coordinates &&
            Number.isFinite(coordinates.lat) &&
            Number.isFinite(coordinates.lng)
        ) {
            return utmCoordinate ? 'EXACT_UTM' : 'EXACT_GPS';
        }
        return 'NONE';
    }, [coordinates, hasExactLocation, intelligence, locationPrecision, utmCoordinate]);

    const rawCoordinates = useMemo(() => {
        if (!effectivePrecision || effectivePrecision === 'COMMUNE_CENTROID' || effectivePrecision === 'NONE') {
            return null;
        }
        if (
            intelligence?.coordinates &&
            Number.isFinite(intelligence.coordinates.lat) &&
            Number.isFinite(intelligence.coordinates.lng)
        ) {
            return {
                lat: Number(intelligence.coordinates.lat.toFixed(6)),
                lng: Number(intelligence.coordinates.lng.toFixed(6)),
            };
        }
        if (
            coordinates &&
            Number.isFinite(coordinates.lat) &&
            Number.isFinite(coordinates.lng)
        ) {
            return {
                lat: Number(coordinates.lat.toFixed(6)),
                lng: Number(coordinates.lng.toFixed(6)),
            };
        }
        return null;
    }, [coordinates, effectivePrecision, intelligence?.coordinates]);

    const canonicalFix = useMemo<CanonicalGeoFix | null>(() => {
        if (!rawCoordinates) return null;
        try {
            return buildCanonicalGeoFix({
                lat: rawCoordinates.lat,
                lng: rawCoordinates.lng,
                altitudeM: intelligence?.elevationM ?? null,
                source: 'BACKEND_GEOCODER',
            });
        } catch {
            return null;
        }
    }, [rawCoordinates, intelligence?.elevationM]);

    const hasExactCoordinates = Boolean(
        effectivePrecision &&
            effectivePrecision !== 'COMMUNE_CENTROID' &&
            effectivePrecision !== 'NONE' &&
            canonicalFix
    );

    // Cargar entorno en vivo exclusivamente cuando hay coordenadas exactas verificadas
    useEffect(() => {
        if (hasExactCoordinates) {
            void loadEnvironmental(false);
        } else {
            setEnvSnapshot(null);
        }
    }, [hasExactCoordinates, loadEnvironmental]);

    // Retornar a 2D cuando desaparecen las coordenadas exactas verificadas
    useEffect(() => {
        if (!hasExactCoordinates && viewMode === '3D') {
            setViewMode('2D');
        }
    }, [hasExactCoordinates, viewMode]);

    // Cargar capas operacionales GIS guardadas de la faena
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

    // Fullscreen API + fallback CSS
    useEffect(() => {
        const handleFsChange = () => {
            const active =
                typeof document !== 'undefined' &&
                Boolean(document.fullscreenElement) &&
                document.fullscreenElement === viewerContainerRef.current;
            if (!active) {
                setIsFullscreen(false);
            }
        };
        const handleResize = () => {
            if (typeof window !== 'undefined') {
                setFullscreenHeightPx(Math.max(500, window.innerHeight));
            }
        };
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && isFullscreen) {
                if (typeof document !== 'undefined' && document.fullscreenElement) {
                    void document.exitFullscreen().catch(() => {});
                }
                setIsFullscreen(false);
            }
        };
        document.addEventListener('fullscreenchange', handleFsChange);
        window.addEventListener('resize', handleResize);
        window.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('fullscreenchange', handleFsChange);
            window.removeEventListener('resize', handleResize);
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [isFullscreen]);

    const handleToggleFullscreen = useCallback(() => {
        const next = !isFullscreen;
        const el = viewerContainerRef.current;
        if (next) {
            if (typeof window !== 'undefined') {
                setFullscreenHeightPx(Math.max(500, window.innerHeight));
            }
            setIsFullscreen(true);
            if (el && typeof el.requestFullscreen === 'function') {
                void el.requestFullscreen().catch(() => {
                    // Fallback CSS fixed inset-0 permanece activo
                });
            }
        } else {
            if (typeof document !== 'undefined' && document.fullscreenElement === el) {
                void document.exitFullscreen().catch(() => {});
            }
            setIsFullscreen(false);
        }
    }, [isFullscreen]);

    // Cálculo vial /api/geo/route (debounce 300ms) para ROAD_ROUTE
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

    // Perfil altimétrico 2D (debounce 400ms) — en 3D lo provee onTerrainSamplesReady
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

    const handleActivateTool = useCallback((tool: SovereignGeoTool) => {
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
    }, []);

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
    }, []);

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
        [gisFeatures]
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
        if (activeTool === 'AREA') {
            return draftVertices.length >= 3;
        }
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

        const basePayload: Omit<CreateSiteGisFeaturePayload, 'confirmationKeyword' | 'stepUpProof'> = {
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
    }, [accountId, effectiveCanEditOperationalGis, projectId, selectedGisFeature, t]);

    const renderElevationProfileSvg = () => {
        if (!showProfileChart || elevationSamples.length < 2) return null;
        const elevMetrics = computeElevationAndSlopeMetrics(elevationSamples);
        const minAlt = elevMetrics.minAltM ?? 0;
        const maxAlt = elevMetrics.maxAltM ?? minAlt + 1;
        const spanAlt = Math.max(1, maxAlt - minAlt);
        const maxDist = Math.max(1, elevationSamples[elevationSamples.length - 1].distM);
        const w = 600;
        const h = 44;
        const padY = 4;

        return (
            <div className="px-fib-13 py-1 border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] flex items-center gap-fib-13">
                <div className="flex flex-col text-data-dense font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] shrink-0 leading-tight">
                    <span>{Math.round(maxAlt)} m</span>
                    <span>{Math.round(minAlt)} m</span>
                </div>
                <svg
                    viewBox={`0 0 ${w} ${h}`}
                    preserveAspectRatio="none"
                    className="w-full h-[56px] select-none pointer-events-none"
                    aria-hidden="true"
                >
                    {elevationSamples.slice(1).map((curr, idx) => {
                        const prev = elevationSamples[idx];
                        const seg = elevMetrics.segmentGrades[idx];
                        const isAlert = Boolean(seg?.rampAlert || seg?.slopeAlert);
                        const x1 = (prev.distM / maxDist) * w;
                        const x2 = (curr.distM / maxDist) * w;
                        const y1 = padY + (1 - (prev.elevationM - minAlt) / spanAlt) * (h - padY * 2);
                        const y2 = padY + (1 - (curr.elevationM - minAlt) / spanAlt) * (h - padY * 2);
                        return (
                            <line
                                key={`${idx}-${curr.distM}`}
                                x1={x1}
                                y1={y1}
                                x2={x2}
                                y2={y2}
                                stroke={isAlert ? '#C68346' : '#00AEEF'}
                                strokeWidth={isAlert ? 3 : 2}
                            />
                        );
                    })}
                </svg>
            </div>
        );
    };

    const criticalPois = useMemo<CriticalPoiItem[]>(
        () => (hasExactCoordinates ? intelligence?.criticalPois || [] : []),
        [hasExactCoordinates, intelligence?.criticalPois]
    );

    const emergencyPois = useMemo(() => {
        return criticalPois
            .filter((p) => EMERGENCY_CATEGORIES.has(p.category))
            .sort((a, b) => {
                const ia = EMERGENCY_ORDER.indexOf(a.category);
                const ib = EMERGENCY_ORDER.indexOf(b.category);
                if (ia !== ib) return ia - ib;
                return (a.distanceKm ?? 99999) - (b.distanceKm ?? 99999);
            });
    }, [criticalPois]);

    const logisticsPois = useMemo(() => {
        return criticalPois
            .filter((p) => !EMERGENCY_CATEGORIES.has(p.category))
            .sort((a, b) => {
                const ia = LOGISTICS_ORDER.indexOf(a.category);
                const ib = LOGISTICS_ORDER.indexOf(b.category);
                if (ia !== ib) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
                return (a.distanceKm ?? 99999) - (b.distanceKm ?? 99999);
            });
    }, [criticalPois]);

    const selectedPoi = useMemo(
        () => criticalPois.find((p) => p.id === selectedPoiId) || null,
        [criticalPois, selectedPoiId]
    );

    const map2DPois = useMemo(
        () =>
            criticalPois.map((p) => ({
                id: p.id,
                category: p.category,
                name: p.name,
                lat: p.lat,
                lng: p.lng,
                isAlert: evaluatePoiException(p).isAlert,
            })),
        [criticalPois]
    );

    const handleSelectPoi = useCallback((poiId: string) => {
        setSelectedPoiId((prev) => (prev === poiId ? null : poiId));
    }, []);

    const openCoordinateModal = () => {
        if (readOnly) return;
        setCoordFormError(null);
        setUtmPasteText('');
        setCoordMode('UTM');
        if (hasExactCoordinates && canonicalFix) {
            setEastingInput(String(Math.round(canonicalFix.utm.eastingM)));
            setNorthingInput(String(Math.round(canonicalFix.utm.northingM)));
            setZoneInput(canonicalFix.utm.zone);
            setHemisphereInput(canonicalFix.utm.hemisphere);
            setDatumInput('SIRGAS_CHILE');
            setLatInput(canonicalFix.lat.toFixed(6));
            setLngInput(canonicalFix.lng.toFixed(6));
        } else {
            // Modal estrictamente VACÍO cuando no existen coordenadas exactas (jamás centroide comunal)
            setEastingInput('');
            setNorthingInput('');
            setZoneInput(inferDefaultZoneFromRegion(region));
            setHemisphereInput('S');
            setDatumInput('SIRGAS_CHILE');
            setLatInput('');
            setLngInput('');
        }
        setCoordModalOpen(true);
    };

    const handleUtmPasteChange = (rawVal: string) => {
        setUtmPasteText(rawVal);
        setCoordFormError(null);
        const parsed = parseChileanUtmString(rawVal, region);
        if (parsed) {
            setEastingInput(String(Math.round(parsed.eastingM * 100) / 100));
            setNorthingInput(String(Math.round(parsed.northingM * 100) / 100));
            setZoneInput(parsed.zone);
            setHemisphereInput(parsed.hemisphere);
            setDatumInput(parsed.datum);
        }
    };

    const liveCoordPreview = useMemo(() => {
        try {
            if (coordMode === 'UTM') {
                const east = Number(eastingInput.replace(',', '.'));
                const north = Number(northingInput.replace(',', '.'));
                if (
                    !Number.isFinite(east) ||
                    !Number.isFinite(north) ||
                    east < 100_000 ||
                    east > 900_000 ||
                    north < 0 ||
                    north > 10_000_000
                ) {
                    return null;
                }
                const wgs = utmToWgs84WithDatum(
                    east,
                    north,
                    zoneInput,
                    hemisphereInput,
                    datumInput
                );
                const fix = buildCanonicalGeoFix({
                    lat: Number(wgs.lat.toFixed(6)),
                    lng: Number(wgs.lng.toFixed(6)),
                    source: 'MANUAL_INPUT',
                    forcedZone: zoneInput,
                });
                return {
                    wgsText: `${fix.lat.toFixed(6)}, ${fix.lng.toFixed(6)}`,
                    utmText: fix.utm.formatted,
                };
            }
            const lat = Number(latInput.replace(',', '.'));
            const lng = Number(lngInput.replace(',', '.'));
            if (
                !Number.isFinite(lat) ||
                !Number.isFinite(lng) ||
                lat < -80 ||
                lat > 84 ||
                lng < -180 ||
                lng > 180
            ) {
                return null;
            }
            const normLat = Number(lat.toFixed(6));
            const normLng = Number(lng.toFixed(6));
            const utm = wgs84ToUtm(normLat, normLng);
            return {
                wgsText: `${normLat.toFixed(6)}, ${normLng.toFixed(6)}`,
                utmText: utm.formatted,
            };
        } catch {
            return null;
        }
    }, [
        coordMode,
        datumInput,
        eastingInput,
        hemisphereInput,
        latInput,
        lngInput,
        northingInput,
        zoneInput,
    ]);

    const handleSubmitCoordinateForm = (e: React.FormEvent) => {
        e.preventDefault();
        setCoordFormError(null);

        if (coordMode === 'UTM') {
            const east = Number(eastingInput.replace(',', '.'));
            const north = Number(northingInput.replace(',', '.'));
            if (!Number.isFinite(east) || east < 100_000 || east > 900_000) {
                setCoordFormError(
                    t(
                        'b2b_location.utm_easting_err',
                        'Ingrese coordenada Este válida entre 100.000 y 900.000 metros.'
                    )
                );
                return;
            }
            if (!Number.isFinite(north) || north < 0 || north > 10_000_000) {
                setCoordFormError(
                    t(
                        'b2b_location.utm_northing_err',
                        'Ingrese coordenada Norte válida entre 0 y 10.000.000 metros.'
                    )
                );
                return;
            }
            try {
                utmToWgs84WithDatum(east, north, zoneInput, hemisphereInput, datumInput);
            } catch {
                setCoordFormError(
                    t(
                        'b2b_location.utm_conversion_err',
                        'Las coordenadas UTM ingresadas no son válidas para el huso seleccionado.'
                    )
                );
                return;
            }

            setPendingLocationPayload({
                mode: 'UTM',
                eastingM: east,
                northingM: north,
                zone: zoneInput,
                hemisphere: hemisphereInput,
                datum: datumInput,
            });
            setStepUpOpen(true);
            return;
        }

        const lat = Number(latInput.replace(',', '.'));
        const lng = Number(lngInput.replace(',', '.'));
        if (!Number.isFinite(lat) || lat < -80 || lat > 84) {
            setCoordFormError(
                t('b2b_location.wgs_lat_err', 'Ingrese Latitud válida entre -80 y 84 grados.')
            );
            return;
        }
        if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
            setCoordFormError(
                t('b2b_location.wgs_lng_err', 'Ingrese Longitud válida entre -180 y 180 grados.')
            );
            return;
        }

        setPendingLocationPayload({
            mode: 'WGS84',
            lat,
            lng,
        });
        setStepUpOpen(true);
    };

    const handleLocationStepUpConfirmed = async (res: AdminStepUpOtpConfirmResult) => {
        if (!pendingLocationPayload) return;
        setSavingLocation(true);
        setErrorMessage(null);
        try {
            const result = await b2bProjectsService.updateProjectLocation(projectId, {
                ...pendingLocationPayload,
                confirmationKeyword: 'ACTUALIZAR',
                stepUpProof: res.stepUpProof,
            });
            if (result?.intelligence) {
                setIntelligence(result.intelligence);
                setIsFromOfflineCache(false);
                void saveSiteLocationCache(accountId, projectId, result.intelligence).catch(
                    () => {}
                );
            } else {
                await loadIntelligence(true);
            }
            setStepUpOpen(false);
            setCoordModalOpen(false);
            setPendingLocationPayload(null);
            if (onRequestRefreshProject) {
                await onRequestRefreshProject();
            }
            void loadEnvironmental(true);
            setFuelRefreshSignal((n) => n + 1);
        } catch (err) {
            setErrorMessage(
                err instanceof Error && err.message
                    ? err.message
                    : t(
                          'b2b_location.update_coords_err',
                          'No se pudieron guardar las coordenadas de la faena.'
                      )
            );
            throw err;
        } finally {
            setSavingLocation(false);
        }
    };

    const handleKmzFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || readOnly) return;

        setUploadingKmz(true);
        setErrorMessage(null);
        try {
            const res = await b2bProjectsService.uploadProjectKmz(projectId, file, {
                accountId,
            });
            if (res.kmzAsset) {
                setLastUploadedKmz(res.kmzAsset);
            }
            if (res.intelligence) {
                setIntelligence(res.intelligence);
                setIsFromOfflineCache(false);
                void saveSiteLocationCache(accountId, projectId, res.intelligence).catch(() => {});
            } else {
                await loadIntelligence(true);
            }
            if (onRequestRefreshProject) {
                await onRequestRefreshProject();
            }
            void loadEnvironmental(true);
            setFuelRefreshSignal((n) => n + 1);
        } catch (err) {
            setErrorMessage(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.kmz_upload_err', 'No se pudo procesar el archivo KMZ/KML.')
            );
        } finally {
            setUploadingKmz(false);
        }
    };

    const handleExportKmz = async () => {
        if (!hasExactCoordinates) return;
        setExportingKmz(true);
        setErrorMessage(null);
        try {
            const { blob, filename } = await b2bProjectsService.downloadProjectKmz(projectId, {
                accountId,
            });
            const url = URL.createObjectURL(blob);
            try {
                const a = document.createElement('a');
                a.href = url;
                a.download = filename || `${projectName || projectId}.kmz`;
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
            } finally {
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
        } catch (err) {
            setErrorMessage(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.kmz_export_err', 'No se pudo exportar el archivo KMZ.')
            );
        } finally {
            setExportingKmz(false);
        }
    };

    const handleExportEmergencyPdf = async () => {
        if (!hasExactCoordinates || !intelligence) return;
        setExportingPdf(true);
        setErrorMessage(null);
        try {
            await downloadDs132EmergencyCardPdf(intelligence, projectName);
        } catch (err) {
            setErrorMessage(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.pdf_export_err', 'No se pudo generar la ficha PDF DS 132.')
            );
        } finally {
            setExportingPdf(false);
        }
    };

    const handleRefreshAll = async () => {
        await loadIntelligence(true);
        setMapRefreshSignal((n) => n + 1);
        if (hasExactCoordinates) {
            void loadEnvironmental(true);
            setFuelRefreshSignal((n) => n + 1);
        }
    };

    const handleTriggerReprocess = async () => {
        if (!onReprocessCas || readOnly) return;
        setReprocessingCas(true);
        setErrorMessage(null);
        try {
            await onReprocessCas();
            await loadIntelligence(true);
        } catch (err) {
            setErrorMessage(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.load_err', 'No se pudo actualizar la ubicación de la faena.')
            );
        } finally {
            setReprocessingCas(false);
        }
    };

    const externalGoogleMapsUrl = useMemo(() => {
        if (!hasExactCoordinates || !rawCoordinates) return null;
        if (selectedPoi?.googleMapsDirectionsUrl) {
            return selectedPoi.googleMapsDirectionsUrl;
        }
        return `https://www.google.com/maps/search/?api=1&query=${rawCoordinates.lat.toFixed(
            6
        )},${rawCoordinates.lng.toFixed(6)}`;
    }, [hasExactCoordinates, rawCoordinates, selectedPoi?.googleMapsDirectionsUrl]);

    const utmDisplay = hasExactCoordinates
        ? canonicalFix?.utm.formatted || intelligence?.utmFormatted || utmCoordinate || ''
        : '';
    const wgsDisplay =
        hasExactCoordinates && canonicalFix
            ? `${canonicalFix.lat.toFixed(6)}, ${canonicalFix.lng.toFixed(6)}`
            : '';
    const elevationM = hasExactCoordinates ? intelligence?.elevationM ?? null : null;
    const hipobariaActive = Boolean(
        hasExactCoordinates &&
            (intelligence?.hipobariaDs594Active ||
                (typeof elevationM === 'number' && elevationM >= 3000))
    );
    const liveWeather = hasExactCoordinates ? envSnapshot?.currentWeather ?? null : null;
    const activeGateExceptions = useMemo(
        () =>
            hasExactCoordinates
                ? (envSnapshot?.operationalGates || []).filter(
                      (g) => g.status === 'NO_GO' || g.status === 'ATTENTION'
                  )
                : [],
        [envSnapshot?.operationalGates, hasExactCoordinates]
    );
    const communeDisplay = (commune || intelligence?.commune || '').trim();
    const activeKmzAsset = intelligence?.kmzAsset ?? lastUploadedKmz;
    const kmzSizeTelemetry = useMemo(() => {
        if (!activeKmzAsset) return null;
        return formatCasTelemetry(
            activeKmzAsset.originalBytes,
            activeKmzAsset.optimizedBytes,
            activeKmzAsset.savingsPct
        );
    }, [activeKmzAsset]);
    const locationExceptions = useMemo(() => {
        const openFindings = (findings || []).filter(
            (f) => f.status !== 'RESOLVED_BY_DOC' && f.status !== 'RESOLVED_AUTO'
        );
        if (openFindings.length > 0) {
            return openFindings.map((f) => ({
                id: f.findingId,
                title: f.title,
                isCritical: f.severity === 'CRITICAL' || f.blockingOperation,
                isNominal: f.severity === 'NOMINAL',
                sourcePage: f.sourcePage ?? null,
            }));
        }
        return (alerts || [])
            .filter((a) => a.status === 'OPEN' || a.status === 'CLARIFIED_PENDING_REVIEW')
            .map((a) => ({
                id: a.alertId,
                title: a.title,
                isCritical: a.severity === 'CRITICAL' || Boolean(a.blockingOperation),
                isNominal: false,
                sourcePage: null as number | null,
            }));
    }, [alerts, findings]);
    const renderKmzTelemetryLine = () => {
        if (!activeKmzAsset || !kmzSizeTelemetry) return null;
        return (
            <div
                aria-label={`${activeKmzAsset.fileName} ${kmzSizeTelemetry}`}
                className="px-fib-13 py-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center gap-fib-8 text-data-dense font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] min-w-0"
            >
                <span className="material-symbols-outlined text-[16px] shrink-0">
                    upload_file
                </span>
                <span className="truncate">{activeKmzAsset.fileName}</span>
                <span className="shrink-0">·</span>
                <span className="shrink-0 text-[#0F172A] dark:text-[#F3F4F6] select-text">
                    {kmzSizeTelemetry}
                </span>
            </div>
        );
    };
    const renderFindingsStrip = () => {
        if (locationExceptions.length === 0) return null;
        return (
            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                {locationExceptions.map((item) => {
                    const isFocused = Boolean(focusedFindingId && focusedFindingId === item.id);
                    const borderClass = item.isNominal
                        ? 'border-l-[#00AEEF]'
                        : item.isCritical
                          ? 'border-l-[#C68346]'
                          : 'border-l-[#475569] dark:border-l-[#8A93A6]';
                    return (
                        <div
                            key={item.id}
                            className={`px-fib-13 py-fib-13 border-l-[3px] ${borderClass} ${
                                isFocused
                                    ? 'bg-[#F8FAFC] dark:bg-[#07090D]'
                                    : 'bg-[#FFFFFF] dark:bg-[#000000]'
                            } flex items-center gap-fib-8 text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6]`}
                        >
                            <span
                                className={`material-symbols-outlined text-[18px] shrink-0 ${
                                    item.isNominal
                                        ? 'text-[#00AEEF]'
                                        : item.isCritical
                                          ? 'text-[#C68346]'
                                          : 'text-[#475569] dark:text-[#8A93A6]'
                                }`}
                            >
                                {item.isNominal ? 'verified' : 'warning'}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-semibold">
                                {item.title}
                            </span>
                            {typeof item.sourcePage === 'number' && (
                                <span className="shrink-0 tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                    P.{item.sourcePage}
                                </span>
                            )}
                        </div>
                    );
                })}
            </div>
        );
    };
    const isBusy =
        loading || uploadingKmz || exportingKmz || exportingPdf || savingLocation || reprocessingCas;

    const renderEmergencyStrip = () => (
        <div className="grid grid-cols-3 divide-x divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D]">
            <a
                href="tel:131"
                aria-label="SAMU 131"
                className="min-h-[56px] px-fib-8 py-fib-8 flex flex-col items-center justify-center hover:bg-[#FFFFFF] dark:hover:bg-[#000000] transition-colors rounded-none shadow-none"
            >
                <span className="inline-flex items-center gap-1 text-h2-section font-mono font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                    <span className="material-symbols-outlined text-[18px] text-[#C68346]">
                        call
                    </span>
                    131
                </span>
                <span className="text-data-dense font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                    SAMU
                </span>
            </a>
            <a
                href="tel:132"
                aria-label="BOMBEROS 132"
                className="min-h-[56px] px-fib-8 py-fib-8 flex flex-col items-center justify-center hover:bg-[#FFFFFF] dark:hover:bg-[#000000] transition-colors rounded-none shadow-none"
            >
                <span className="inline-flex items-center gap-1 text-h2-section font-mono font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                    <span className="material-symbols-outlined text-[18px] text-[#C68346]">
                        call
                    </span>
                    132
                </span>
                <span className="text-data-dense font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                    BOMBEROS
                </span>
            </a>
            <a
                href="tel:133"
                aria-label="CARABINEROS 133"
                className="min-h-[56px] px-fib-8 py-fib-8 flex flex-col items-center justify-center hover:bg-[#FFFFFF] dark:hover:bg-[#000000] transition-colors rounded-none shadow-none"
            >
                <span className="inline-flex items-center gap-1 text-h2-section font-mono font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                    <span className="material-symbols-outlined text-[18px] text-[#475569] dark:text-[#8A93A6]">
                        call
                    </span>
                    133
                </span>
                <span className="text-data-dense font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                    CARABINEROS
                </span>
            </a>
        </div>
    );

    const renderPoiRow = (poi: CriticalPoiItem) => {
        const isSelected = selectedPoiId === poi.id;
        const exception = evaluatePoiException(poi);
        const [catKey, catFallback] = getPoiCategoryI18nKey(poi.category);
        const phoneToShow = poi.phone || poi.emergencyNumber || null;

        const leftBorderClass = exception.isAlert
            ? 'border-l-[#C68346]'
            : isSelected
              ? 'border-l-[#00AEEF]'
              : 'border-l-transparent';

        return (
            <div
                key={poi.id}
                role="button"
                tabIndex={0}
                onClick={() => handleSelectPoi(poi.id)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectPoi(poi.id);
                    }
                }}
                className={`min-h-[48px] border-l-[3px] ${leftBorderClass} px-fib-13 py-fib-13 cursor-pointer transition-colors ${
                    isSelected
                        ? 'bg-[#FFFFFF] dark:bg-[#000000]'
                        : 'bg-[#F8FAFC] dark:bg-[#07090D] hover:bg-[#FFFFFF] dark:hover:bg-[#000000]'
                } rounded-none shadow-none`}
            >
                <div className="flex items-start justify-between gap-fib-8">
                    <div className="flex items-start gap-fib-13 min-w-0 flex-1">
                        <span
                            className={`material-symbols-outlined text-[22px] mt-0.5 shrink-0 ${
                                exception.isAlert
                                    ? 'text-[#C68346]'
                                    : isSelected
                                      ? 'text-[#00AEEF]'
                                      : 'text-[#475569] dark:text-[#8A93A6]'
                            }`}
                        >
                            {getPoiCategoryIcon(poi.category)}
                        </span>
                        <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-fib-8 flex-wrap">
                                <span className="text-data-dense font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                                    {t(catKey, catFallback)}
                                </span>
                                {poi.open24h && (
                                    <span className="text-data-dense font-mono font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_location.open_24h', '24H')}
                                    </span>
                                )}
                                {exception.isAlert && exception.reasonKey && (
                                    <span className="inline-flex items-center gap-1 text-data-dense font-mono font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                        <span className="material-symbols-outlined text-[16px] text-[#C68346]">
                                            warning
                                        </span>
                                        {t(exception.reasonKey, exception.reasonDefault)}
                                    </span>
                                )}
                            </div>

                            <div className="text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                {poi.name}
                            </div>

                            <div className="flex items-center gap-fib-13 flex-wrap text-body-main font-mono tabular-nums">
                                <span className="font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                                    {formatDistanceMin(poi.distanceKm, poi.durationMin)}
                                </span>
                                {typeof poi.heavyVehicleDurationMin === 'number' &&
                                    Number.isFinite(poi.heavyVehicleDurationMin) && (
                                        <span className="text-data-dense text-[#475569] dark:text-[#8A93A6]">
                                            {t(
                                                'b2b_location.heavy_vehicle_clear',
                                                'CAMIÓN PESADO'
                                            )}{' '}
                                            {Math.round(poi.heavyVehicleDurationMin)} min
                                        </span>
                                    )}
                                {poi.distanceSource === 'HAVERSINE_ESTIMATE' && (
                                    <span className="text-data-dense uppercase text-[#475569] dark:text-[#8A93A6]">
                                        {t('b2b_location.estimate_linear_clear', 'ESTIMADA')}
                                    </span>
                                )}
                                {typeof poi.dieselPriceClp === 'number' &&
                                    Number.isFinite(poi.dieselPriceClp) && (
                                        <span className="text-body-main font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                                            ${Math.round(poi.dieselPriceClp).toLocaleString('es-CL')}
                                            /L
                                        </span>
                                    )}
                            </div>

                            {poi.address && (
                                <div className="text-data-dense text-[#475569] dark:text-[#8A93A6] truncate">
                                    {poi.address}
                                </div>
                            )}

                            {phoneToShow && (
                                <div
                                    className="flex items-center gap-fib-8 pt-1 flex-wrap"
                                    onClick={(e) => e.stopPropagation()}
                                >
                                    <a
                                        href={sanitizeTelHref(phoneToShow)}
                                        title={t('b2b_location.call_aria', 'Llamar por teléfono')}
                                        aria-label={t(
                                            'b2b_location.call_aria',
                                            'Llamar por teléfono'
                                        )}
                                        className="min-h-[48px] inline-flex items-center gap-fib-8 text-h2-section font-mono font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6] hover:underline rounded-none shadow-none select-text"
                                    >
                                        <span className="material-symbols-outlined text-[20px] text-[#00AEEF]">
                                            call
                                        </span>
                                        {phoneToShow}
                                    </a>
                                    <CopyButton
                                        value={phoneToShow}
                                        title={t('b2b_location.copy_phone_aria', 'Copiar teléfono')}
                                    />
                                </div>
                            )}
                        </div>
                    </div>

                    {/* Acciones planas 48x48 a la derecha */}
                    <div
                        className="flex items-center shrink-0"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <button
                            type="button"
                            onClick={() => handleSelectPoi(poi.id)}
                            title={t(
                                'b2b_location.directions_aria',
                                'Trazar ruta hacia punto crítico'
                            )}
                            aria-label={t(
                                'b2b_location.directions_aria',
                                'Trazar ruta hacia punto crítico'
                            )}
                            className={FLAT_ICON_BTN_CLASS}
                        >
                            <span
                                className={`material-symbols-outlined text-[22px] ${
                                    isSelected ? 'text-[#00AEEF]' : ''
                                }`}
                            >
                                directions
                            </span>
                        </button>
                        {poi.googleMapsDirectionsUrl && (
                            <a
                                href={poi.googleMapsDirectionsUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                title={t(
                                    'b2b_location.open_route_gmaps_aria',
                                    'Abrir ruta en Google Maps'
                                )}
                                aria-label={t(
                                    'b2b_location.open_route_gmaps_aria',
                                    'Abrir ruta en Google Maps'
                                )}
                                className={FLAT_ICON_BTN_CLASS}
                            >
                                <span className="material-symbols-outlined text-[20px]">
                                    open_in_new
                                </span>
                            </a>
                        )}
                    </div>
                </div>
            </div>
        );
    };

    const allPoisOrdered = useMemo(
        () => [...emergencyPois, ...logisticsPois],
        [emergencyPois, logisticsPois]
    );

    return (
        <div className="w-full flex flex-col lg:flex-row select-none font-sans rounded-none shadow-none bg-[#FFFFFF] dark:bg-[#000000]">
            {/* Input oculto único compartido para carga KMZ/KML */}
            {!readOnly && (
                <input
                    ref={kmzInputRef}
                    type="file"
                    accept=".kmz,.kml,application/vnd.google-earth.kmz,application/vnd.google-earth.kml+xml"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={handleKmzFileChange}
                    className="hidden"
                />
            )}

            {!hasExactCoordinates ? (
                <>
                    {/* ══ ESTADO 1 — SIN COORDENADAS EXACTAS · ÁREA MAYOR (61.8%) ══ */}
                    <div className="w-full lg:w-[61.8%] min-w-0 flex flex-col bg-[#FFFFFF] dark:bg-[#000000]">
                        {isBusy && (
                            <M3LinearProgress
                                indeterminate
                                ariaLabel={t(
                                    'b2b_location.loading_intelligence',
                                    'ACTUALIZANDO UBICACIÓN'
                                )}
                            />
                        )}

                        {errorMessage && (
                            <div className="px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6] flex items-center gap-fib-8">
                                <span className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0">
                                    warning
                                </span>
                                <span className="truncate">{errorMessage}</span>
                            </div>
                        )}

                        {renderFindingsStrip()}

                        <div className="px-fib-21 py-fib-34 space-y-fib-21">
                            {/* Encabezado de excepción 1 línea con barra 3px cobre */}
                            <div className="border-l-[3px] border-l-[#C68346] pl-fib-13 flex items-center justify-between gap-fib-13">
                                <div className="flex items-center gap-fib-8 min-w-0">
                                    <span className="material-symbols-outlined text-[22px] text-[#C68346] shrink-0">
                                        warning
                                    </span>
                                    <h2 className="text-body-main font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                        {t(
                                            'b2b_location.exact_pending_header',
                                            'UBICACIÓN EXACTA PENDIENTE'
                                        )}
                                        {communeDisplay
                                            ? ` · ${t('b2b_location.commune_of', 'COMUNA DE')} ${communeDisplay.toUpperCase()}`
                                            : ''}
                                    </h2>
                                </div>
                                {!readOnly && hasDocuments && onReprocessCas && (
                                    <button
                                        type="button"
                                        onClick={() => void handleTriggerReprocess()}
                                        disabled={isBusy}
                                        title={t(
                                            'b2b_location.reextract_utm_aria',
                                            'Re-extraer coordenadas desde documentos cargados'
                                        )}
                                        aria-label={t(
                                            'b2b_location.reextract_utm_aria',
                                            'Re-extraer coordenadas desde documentos cargados'
                                        )}
                                        className={FLAT_ICON_BTN_CLASS}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            refresh
                                        </span>
                                    </button>
                                )}
                            </div>

                            {/* Únicamente 2 acciones limpias (>= 56px), jamás duplicadas */}
                            {!readOnly ? (
                                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-fib-13 pt-fib-8">
                                    <button
                                        type="button"
                                        onClick={openCoordinateModal}
                                        disabled={savingLocation}
                                        className="min-h-[56px] px-fib-21 border border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] hover:bg-[#F8FAFC] dark:hover:bg-[#07090D] text-body-main font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] inline-flex items-center justify-center gap-fib-13 transition-colors cursor-pointer rounded-none shadow-none disabled:opacity-40"
                                    >
                                        <span className="material-symbols-outlined text-[22px] text-[#C68346]">
                                            edit_location_alt
                                        </span>
                                        <span>
                                            {t(
                                                'b2b_location.enter_utm_gps_btn',
                                                'INGRESAR UTM / GPS'
                                            )}
                                        </span>
                                    </button>

                                    <button
                                        type="button"
                                        onClick={() => kmzInputRef.current?.click()}
                                        disabled={uploadingKmz}
                                        className="min-h-[56px] px-fib-21 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] hover:bg-[#F8FAFC] dark:hover:bg-[#07090D] text-body-main font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] inline-flex items-center justify-center gap-fib-13 transition-colors cursor-pointer rounded-none shadow-none disabled:opacity-40"
                                    >
                                        <span className="material-symbols-outlined text-[22px] text-[#475569] dark:text-[#8A93A6]">
                                            upload_file
                                        </span>
                                        <span>
                                            {t(
                                                'b2b_location.upload_kmz_kml_btn',
                                                'CARGAR KMZ / KML'
                                            )}
                                        </span>
                                    </button>
                                </div>
                            ) : (
                                <div className="text-body-main font-mono text-[#475569] dark:text-[#8A93A6]">
                                    {t(
                                        'b2b_location.pending_registration',
                                        '[Pendiente de registro]'
                                    )}
                                </div>
                            )}
                            {renderKmzTelemetryLine()}
                        </div>
                    </div>

                    {/* ══ ESTADO 1 — SIN COORDENADAS EXACTAS · ÁREA MENOR (38.2%) ══ */}
                    <aside className="w-full lg:w-[38.2%] min-w-0 flex flex-col border-t lg:border-t-0 lg:border-l border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D]">
                        {renderEmergencyStrip()}

                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                            <div className="px-fib-13 py-fib-13 flex items-center justify-between gap-fib-13">
                                <span className="inline-flex items-center gap-fib-8 text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                                    <span className="material-symbols-outlined text-[20px] text-[#475569] dark:text-[#8A93A6]">
                                        local_hospital
                                    </span>
                                    {t('b2b_location.cap_rescue_ds132', 'Rescate DS 132')}
                                </span>
                                <span className="text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                                    {t(
                                        'b2b_location.pending_registration',
                                        '[Pendiente de registro]'
                                    )}
                                </span>
                            </div>

                            <div className="px-fib-13 py-fib-13 flex items-center justify-between gap-fib-13">
                                <span className="inline-flex items-center gap-fib-8 text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                                    <span className="material-symbols-outlined text-[20px] text-[#475569] dark:text-[#8A93A6]">
                                        air
                                    </span>
                                    {t('b2b_location.cap_climate_crane', 'Clima e Izaje')}
                                </span>
                                <span className="text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                                    {t(
                                        'b2b_location.pending_registration',
                                        '[Pendiente de registro]'
                                    )}
                                </span>
                            </div>

                            <div className="px-fib-13 py-fib-13 flex items-center justify-between gap-fib-13">
                                <span className="inline-flex items-center gap-fib-8 text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                                    <span className="material-symbols-outlined text-[20px] text-[#475569] dark:text-[#8A93A6]">
                                        sensors
                                    </span>
                                    {t('b2b_location.cap_seismic_diesel', 'Sismos y Diésel')}
                                </span>
                                <span className="text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                                    {t(
                                        'b2b_location.pending_registration',
                                        '[Pendiente de registro]'
                                    )}
                                </span>
                            </div>
                        </div>
                    </aside>
                </>
            ) : (
                <>
                    {/* ══ ESTADO 2 — CON COORDENADAS EXACTAS · ÁREA MAYOR (61.8%) ══ */}
                    <div className="w-full lg:w-[61.8%] min-w-0 flex flex-col bg-[#FFFFFF] dark:bg-[#000000]">
                        {/* 1 SOLA barra superior contextual (56px, MBUX Zero-Layer, Icon-First puro 48x48) */}
                        <div className="h-14 px-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center justify-between gap-fib-8">
                            <div className="flex items-center shrink-0">
                                <button
                                    type="button"
                                    onClick={() => setViewMode('2D')}
                                    title={t('b2b_location.mode_2d_label', 'Mapa satelital 2D')}
                                    aria-label={t(
                                        'b2b_location.mode_2d_label',
                                        'Mapa satelital 2D'
                                    )}
                                    aria-pressed={viewMode === '2D'}
                                    className={`min-w-[48px] min-h-[48px] h-14 bg-transparent border-0 border-b-2 outline-none inline-flex items-center justify-center transition-colors cursor-pointer rounded-none shadow-none ${
                                        viewMode === '2D'
                                            ? 'border-[#0F172A] dark:border-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                            : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                    }`}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        satellite_alt
                                    </span>
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setViewMode('3D')}
                                    title={t('b2b_location.mode_3d_label', 'Vista 3D')}
                                    aria-label={t('b2b_location.mode_3d_label', 'Vista 3D')}
                                    aria-pressed={viewMode === '3D'}
                                    className={`min-w-[48px] min-h-[48px] h-14 bg-transparent border-0 border-b-2 outline-none inline-flex items-center justify-center transition-colors cursor-pointer rounded-none shadow-none ${
                                        viewMode === '3D'
                                            ? 'border-[#0F172A] dark:border-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                            : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                    }`}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        deployed_code
                                    </span>
                                </button>
                            </div>

                            <div className="flex items-center shrink-0">
                                {!readOnly && (
                                    <>
                                        <button
                                            type="button"
                                            onClick={openCoordinateModal}
                                            disabled={savingLocation}
                                            title={t(
                                                'b2b_location.edit_coords_btn',
                                                'Ingresar coordenadas UTM o WGS84'
                                            )}
                                            aria-label={t(
                                                'b2b_location.edit_coords_btn',
                                                'Ingresar coordenadas UTM o WGS84'
                                            )}
                                            className={FLAT_ICON_BTN_CLASS}
                                        >
                                            <span className="material-symbols-outlined text-[22px]">
                                                edit_location_alt
                                            </span>
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() => kmzInputRef.current?.click()}
                                            disabled={uploadingKmz}
                                            title={t(
                                                'b2b_location.upload_kmz_aria',
                                                'Cargar archivo KMZ o KML'
                                            )}
                                            aria-label={t(
                                                'b2b_location.upload_kmz_aria',
                                                'Cargar archivo KMZ o KML'
                                            )}
                                            className={FLAT_ICON_BTN_CLASS}
                                        >
                                            <span className="material-symbols-outlined text-[22px]">
                                                upload_file
                                            </span>
                                        </button>
                                    </>
                                )}

                                <button
                                    type="button"
                                    onClick={() => void handleExportKmz()}
                                    disabled={exportingKmz}
                                    title={t(
                                        'b2b_location.export_kmz_aria',
                                        'Exportar archivo KMZ'
                                    )}
                                    aria-label={t(
                                        'b2b_location.export_kmz_aria',
                                        'Exportar archivo KMZ'
                                    )}
                                    className={FLAT_ICON_BTN_CLASS}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        download
                                    </span>
                                </button>

                                <button
                                    type="button"
                                    onClick={() => void handleExportEmergencyPdf()}
                                    disabled={exportingPdf || !intelligence}
                                    title={t(
                                        'b2b_location.export_pdf_aria',
                                        'Descargar ficha de emergencia DS 132 en PDF'
                                    )}
                                    aria-label={t(
                                        'b2b_location.export_pdf_aria',
                                        'Descargar ficha de emergencia DS 132 en PDF'
                                    )}
                                    className={FLAT_ICON_BTN_CLASS}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        picture_as_pdf
                                    </span>
                                </button>

                                {externalGoogleMapsUrl && (
                                    <a
                                        href={externalGoogleMapsUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        title={t(
                                            'b2b_location.open_gmaps_aria',
                                            'Abrir ubicación en Google Maps'
                                        )}
                                        aria-label={t(
                                            'b2b_location.open_gmaps_aria',
                                            'Abrir ubicación en Google Maps'
                                        )}
                                        className={FLAT_ICON_BTN_CLASS}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            open_in_new
                                        </span>
                                    </a>
                                )}

                                <button
                                    type="button"
                                    onClick={() => void handleRefreshAll()}
                                    disabled={loading || envLoading}
                                    title={t(
                                        'b2b_location.refresh_aria',
                                        'Actualizar ubicación y servicios'
                                    )}
                                    aria-label={t(
                                        'b2b_location.refresh_aria',
                                        'Actualizar ubicación y servicios'
                                    )}
                                    className={FLAT_ICON_BTN_CLASS}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        refresh
                                    </span>
                                </button>
                            </div>
                        </div>

                        {(isBusy || envLoading) && (
                            <M3LinearProgress
                                indeterminate
                                ariaLabel={t(
                                    'b2b_location.loading_intelligence',
                                    'ACTUALIZANDO UBICACIÓN'
                                )}
                            />
                        )}

                        {errorMessage && (
                            <div className="px-fib-13 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6] flex items-center gap-fib-8">
                                <span className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0">
                                    warning
                                </span>
                                <span className="truncate">{errorMessage}</span>
                            </div>
                        )}

                        {renderFindingsStrip()}

                        {/* Visor Principal (500px o fullscreen, riel vertical plano Icon-First en borde izquierdo) */}
                        <div
                            ref={viewerContainerRef}
                            className={
                                isFullscreen
                                    ? 'fixed inset-0 z-[180] bg-[#FFFFFF] dark:bg-[#000000] flex flex-col'
                                    : 'relative w-full'
                            }
                        >
                            {/* Riel vertical plano Icon-First (borde izquierdo, targets >=48px, JSX literal) */}
                            <div
                                role="toolbar"
                                aria-orientation="vertical"
                                aria-label={t('b2b_location.layers_aria', 'Herramientas y capas')}
                                className="absolute top-2 left-2 z-20 w-12 bg-[#FFFFFF]/85 dark:bg-[#000000]/85 rounded-none shadow-none border-0 flex flex-col"
                            >
                                <button
                                    type="button"
                                    onClick={() => handleActivateTool('MEASURE')}
                                    title={t(
                                        'b2b_location.tool_measure_aria',
                                        'Medir distancia y pendiente'
                                    )}
                                    aria-label={t(
                                        'b2b_location.tool_measure_aria',
                                        'Medir distancia y pendiente'
                                    )}
                                    aria-pressed={activeTool === 'MEASURE'}
                                    className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                                        activeTool === 'MEASURE'
                                            ? 'border-l-[3px] border-l-[#0F172A] dark:border-l-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                            : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                    }`}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        straighten
                                    </span>
                                </button>

                                <button
                                    type="button"
                                    onClick={() => handleActivateTool('AREA')}
                                    title={t(
                                        'b2b_location.tool_area_aria',
                                        'Medir área y perímetro'
                                    )}
                                    aria-label={t(
                                        'b2b_location.tool_area_aria',
                                        'Medir área y perímetro'
                                    )}
                                    aria-pressed={activeTool === 'AREA'}
                                    className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                                        activeTool === 'AREA'
                                            ? 'border-l-[3px] border-l-[#0F172A] dark:border-l-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                            : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                    }`}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        square_foot
                                    </span>
                                </button>

                                <button
                                    type="button"
                                    onClick={() => handleActivateTool('BLAST_RADIUS')}
                                    title={t(
                                        'b2b_location.tool_blast_radius_aria',
                                        'Radio de seguridad DS 132'
                                    )}
                                    aria-label={t(
                                        'b2b_location.tool_blast_radius_aria',
                                        'Radio de seguridad DS 132'
                                    )}
                                    aria-pressed={activeTool === 'BLAST_RADIUS'}
                                    className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                                        activeTool === 'BLAST_RADIUS'
                                            ? 'border-l-[3px] border-l-[#C68346] text-[#C68346]'
                                            : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                    }`}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        radio_button_checked
                                    </span>
                                </button>

                                <div className="relative">
                                    <button
                                        type="button"
                                        onClick={() =>
                                            setOpenRailMenu((m) => (m === 'ROUTE' ? 'NONE' : 'ROUTE'))
                                        }
                                        title={t(
                                            'b2b_location.tool_route_menu_aria',
                                            'Trazar ruta o huella'
                                        )}
                                        aria-label={t(
                                            'b2b_location.tool_route_menu_aria',
                                            'Trazar ruta o huella'
                                        )}
                                        aria-expanded={openRailMenu === 'ROUTE'}
                                        className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                                            activeTool === 'FREE_TRACK' ||
                                            activeTool === 'ROAD_ROUTE'
                                                ? 'border-l-[3px] border-l-[#0F172A] dark:border-l-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                                : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                        }`}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            alt_route
                                        </span>
                                    </button>
                                    {openRailMenu === 'ROUTE' && (
                                        <div className="absolute left-12 top-0 flex flex-row bg-[#FFFFFF]/90 dark:bg-[#000000]/90 border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none">
                                            <button
                                                type="button"
                                                onClick={() => handleActivateTool('FREE_TRACK')}
                                                title={t(
                                                    'b2b_location.tool_free_track_aria',
                                                    'Huella libre'
                                                )}
                                                aria-label={t(
                                                    'b2b_location.tool_free_track_aria',
                                                    'Huella libre'
                                                )}
                                                className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none ${
                                                    activeTool === 'FREE_TRACK'
                                                        ? 'text-[#0F172A] dark:text-[#F3F4F6]'
                                                        : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                                }`}
                                            >
                                                <span className="material-symbols-outlined text-[22px]">
                                                    polyline
                                                </span>
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => handleActivateTool('ROAD_ROUTE')}
                                                title={t(
                                                    'b2b_location.tool_road_route_aria',
                                                    'Ruta vial real'
                                                )}
                                                aria-label={t(
                                                    'b2b_location.tool_road_route_aria',
                                                    'Ruta vial real'
                                                )}
                                                className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none ${
                                                    activeTool === 'ROAD_ROUTE'
                                                        ? 'text-[#0F172A] dark:text-[#F3F4F6]'
                                                        : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                                }`}
                                            >
                                                <span className="material-symbols-outlined text-[22px]">
                                                    route
                                                </span>
                                            </button>
                                        </div>
                                    )}
                                </div>

                                {effectiveCanEditOperationalGis && (
                                    <button
                                        type="button"
                                        onClick={() => handleActivateTool('WAYPOINT')}
                                        title={t(
                                            'b2b_location.tool_waypoint_aria',
                                            'Marcar punto operacional'
                                        )}
                                        aria-label={t(
                                            'b2b_location.tool_waypoint_aria',
                                            'Marcar punto operacional'
                                        )}
                                        aria-pressed={activeTool === 'WAYPOINT'}
                                        className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                                            activeTool === 'WAYPOINT'
                                                ? 'border-l-[3px] border-l-[#0F172A] dark:border-l-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                                : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                        }`}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            add_location_alt
                                        </span>
                                    </button>
                                )}

                                <div className="h-px w-full bg-[#E2E8F0] dark:bg-[#12151C]" />

                                <div className="relative">
                                    <button
                                        type="button"
                                        onClick={() =>
                                            setOpenRailMenu((m) =>
                                                m === 'LAYERS' ? 'NONE' : 'LAYERS'
                                            )
                                        }
                                        title={t(
                                            'b2b_location.layers_aria',
                                            'Capas del mapa'
                                        )}
                                        aria-label={t(
                                            'b2b_location.layers_aria',
                                            'Capas del mapa'
                                        )}
                                        aria-expanded={openRailMenu === 'LAYERS'}
                                        className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                                            openRailMenu === 'LAYERS' || showUtmGrid
                                                ? 'border-l-[3px] border-l-[#00AEEF] text-[#00AEEF]'
                                                : 'text-[#0F172A] dark:text-[#F3F4F6] hover:text-[#00AEEF]'
                                        }`}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            layers
                                        </span>
                                    </button>
                                    {openRailMenu === 'LAYERS' && (
                                        <div className="absolute left-12 top-0 flex flex-row bg-[#FFFFFF]/90 dark:bg-[#000000]/90 border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none">
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    setBasemapId((b) =>
                                                        b === 'google-hybrid'
                                                            ? 'google-satellite'
                                                            : 'google-hybrid'
                                                    )
                                                }
                                                title={
                                                    basemapId === 'google-hybrid'
                                                        ? t(
                                                              'b2b_location.basemap_satellite_aria',
                                                              'Satélite puro'
                                                          )
                                                        : t(
                                                              'b2b_location.basemap_hybrid_aria',
                                                              'Satélite híbrido'
                                                          )
                                                }
                                                aria-label={
                                                    basemapId === 'google-hybrid'
                                                        ? t(
                                                              'b2b_location.basemap_satellite_aria',
                                                              'Satélite puro'
                                                          )
                                                        : t(
                                                              'b2b_location.basemap_hybrid_aria',
                                                              'Satélite híbrido'
                                                          )
                                                }
                                                className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none ${
                                                    basemapId === 'google-hybrid'
                                                        ? 'text-[#00AEEF]'
                                                        : 'text-[#0F172A] dark:text-[#F3F4F6]'
                                                }`}
                                            >
                                                <span className="material-symbols-outlined text-[22px]">
                                                    satellite_alt
                                                </span>
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setShowUtmGrid((g) => !g)}
                                                title={t(
                                                    'b2b_location.utm_grid_toggle_aria',
                                                    'Alternar grilla UTM'
                                                )}
                                                aria-label={t(
                                                    'b2b_location.utm_grid_toggle_aria',
                                                    'Alternar grilla UTM'
                                                )}
                                                aria-pressed={showUtmGrid}
                                                className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none ${
                                                    showUtmGrid
                                                        ? 'text-[#00AEEF]'
                                                        : 'text-[#0F172A] dark:text-[#F3F4F6]'
                                                }`}
                                            >
                                                {showUtmGrid ? (
                                                    <span className="material-symbols-outlined text-[22px]">
                                                        grid_off
                                                    </span>
                                                ) : (
                                                    <span className="material-symbols-outlined text-[22px]">
                                                        grid_on
                                                    </span>
                                                )}
                                            </button>
                                        </div>
                                    )}
                                </div>

                                <button
                                    type="button"
                                    onClick={handleToggleFullscreen}
                                    title={
                                        isFullscreen
                                            ? t(
                                                  'b2b_location.fullscreen_exit_aria',
                                                  'Salir de pantalla completa'
                                              )
                                            : t(
                                                  'b2b_location.fullscreen_enter_aria',
                                                  'Pantalla completa'
                                              )
                                    }
                                    aria-label={
                                        isFullscreen
                                            ? t(
                                                  'b2b_location.fullscreen_exit_aria',
                                                  'Salir de pantalla completa'
                                              )
                                            : t(
                                                  'b2b_location.fullscreen_enter_aria',
                                                  'Pantalla completa'
                                              )
                                    }
                                    className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors"
                                >
                                    {isFullscreen ? (
                                        <span className="material-symbols-outlined text-[22px]">
                                            close_fullscreen
                                        </span>
                                    ) : (
                                        <span className="material-symbols-outlined text-[22px]">
                                            open_in_full
                                        </span>
                                    )}
                                </button>
                            </div>

                            {viewMode === '3D' && rawCoordinates ? (
                                <SitePhotorealistic3DStageLazy
                                    coordinates={rawCoordinates}
                                    elevationM={elevationM}
                                    projectName={projectName}
                                    accountId={accountId}
                                    kmzGeoJson={intelligence?.kmzAsset?.geoJson ?? null}
                                    criticalPois={criticalPois}
                                    activeRoutePolyline={
                                        activeTool === 'ROAD_ROUTE'
                                            ? routeResult?.encodedPolyline ?? null
                                            : selectedGisFeature?.encodedPolyline ??
                                              selectedPoi?.routePolyline ??
                                              null
                                    }
                                    selectedPoiId={selectedPoiId}
                                    onSelectPoi={handleSelectPoi}
                                    onFallbackTo2D={() => setViewMode('2D')}
                                    retrySignal={mapRefreshSignal}
                                    heightPx={isFullscreen ? fullscreenHeightPx : 500}
                                    className="border-0"
                                    focusRequest={focusRequest3D}
                                    activeTool={activeTool}
                                    draftVertices={draftVertices}
                                    draftBlastRadiusM={draftBlastRadiusM}
                                    gisFeatures={gisOverlays}
                                    onTerrainClick={handleTerrainVertexClick}
                                    onTerrainSamplesReady={handleTerrainSamplesReady}
                                    bannerOffsetLeftPx={64}
                                />
                            ) : (
                                <SovereignGeoMapLazy
                                    fix={canonicalFix}
                                    interactive={true}
                                    embedBare={true}
                                    basemapId={basemapId}
                                    label={projectName}
                                    kmzGeoJson={intelligence?.kmzAsset?.geoJson ?? null}
                                    criticalPois={map2DPois}
                                    activeRoutePolyline={
                                        activeTool === 'ROAD_ROUTE'
                                            ? routeResult?.encodedPolyline ?? null
                                            : selectedGisFeature?.encodedPolyline ??
                                              selectedPoi?.routePolyline ??
                                              null
                                    }
                                    selectedPoiId={selectedPoiId}
                                    onSelectPoi={handleSelectPoi}
                                    autoFitBounds={true}
                                    retrySignal={mapRefreshSignal}
                                    heightPx={isFullscreen ? fullscreenHeightPx : 500}
                                    className="border-0"
                                    showUtmGrid={showUtmGrid}
                                    activeTool={activeTool}
                                    draftVertices={draftVertices}
                                    draftBlastRadiusM={draftBlastRadiusM}
                                    gisFeatures={gisOverlays}
                                    selectedGisFeatureId={selectedGisFeatureId}
                                    onSelectGisFeature={handleSelectGisFeature}
                                    onMapClick={handleMapVertexClick}
                                    bannerOffsetLeftPx={64}
                                />
                            )}
                        </div>

                        {/* Cinta HUD tabular inferior (visible solo con herramienta activa o capa seleccionada) */}
                        {(activeTool !== 'NONE' || selectedGisFeature) && (
                            <div
                                className={`border-t border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] ${
                                    hudHasAlert ? 'border-l-[#C68346]' : 'border-l-[#00AEEF]'
                                } bg-[#FFFFFF] dark:bg-[#000000] rounded-none shadow-none`}
                            >
                                {(routeLoading || elevationLoading || savingGis) && (
                                    <M3LinearProgress
                                        indeterminate
                                        ariaLabel={t(
                                            'b2b_location.loading_intelligence',
                                            'ACTUALIZANDO'
                                        )}
                                    />
                                )}
                                <div className="min-h-[48px] px-fib-13 flex items-center justify-between gap-fib-8 flex-wrap">
                                    <div className="flex items-center gap-fib-13 flex-wrap min-w-0 font-mono tabular-nums text-body-main font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                                        {hudHasAlert && (
                                            <span className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0">
                                                warning
                                            </span>
                                        )}
                                        {selectedGisFeature && (
                                            <span className="text-data-dense uppercase text-[#475569] dark:text-[#8A93A6] truncate max-w-[180px]">
                                                {selectedGisFeature.name}
                                            </span>
                                        )}
                                        <span className="select-text">{hudSummaryText}</span>

                                        {/* Chips planos de radio de seguridad DS 132 */}
                                        {activeTool === 'BLAST_RADIUS' && (
                                            <div className="inline-flex items-center border border-[#E2E8F0] dark:border-[#12151C] divide-x divide-[#E2E8F0] dark:divide-[#12151C]">
                                                {([300, 500] as const).map((r) => (
                                                    <button
                                                        key={r}
                                                        type="button"
                                                        onClick={() => setDraftBlastRadiusM(r)}
                                                        className={`min-w-[48px] min-h-[48px] px-fib-13 font-mono text-data-dense font-bold cursor-pointer rounded-none shadow-none border-0 ${
                                                            draftBlastRadiusM === r
                                                                ? 'bg-[#0F172A] dark:bg-[#F3F4F6] text-[#FFFFFF] dark:text-[#000000]'
                                                                : 'bg-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                                        }`}
                                                    >
                                                        {r} m
                                                    </button>
                                                ))}
                                            </div>
                                        )}

                                        {/* Alerta colisión DS 132 */}
                                        {((activeTool === 'BLAST_RADIUS' &&
                                            (activeDraftMetrics.collisions || []).length > 0) ||
                                            selectedFeatureCollisions.length > 0) && (
                                            <span className="text-data-dense uppercase text-[#C68346]">
                                                {t(
                                                    'b2b_location.tool_blast_collision_alert',
                                                    'COLISIÓN DS 132'
                                                )}
                                            </span>
                                        )}

                                        {/* Selector compacto de categoría para Waypoint */}
                                        {activeTool === 'WAYPOINT' && (
                                            <select
                                                value={draftWaypointCategory}
                                                onChange={(e) =>
                                                    setDraftWaypointCategory(
                                                        e.target.value as SiteWaypointCategory
                                                    )
                                                }
                                                autoComplete="off"
                                                aria-label={t(
                                                    'b2b_location.tool_waypoint_aria',
                                                    'Categoría'
                                                )}
                                                className="min-h-[48px] px-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none"
                                            >
                                                {WAYPOINT_CATEGORIES.map((cat) => (
                                                    <option key={cat} value={cat}>
                                                        {t(`b2b_location.wp_cat_${cat}`, cat)}
                                                    </option>
                                                ))}
                                            </select>
                                        )}

                                        {selectedGisFeature?.kind === 'WAYPOINT' &&
                                            selectedGisFeature.category && (
                                                <span className="text-data-dense uppercase text-[#475569] dark:text-[#8A93A6]">
                                                    {t(
                                                        `b2b_location.wp_cat_${selectedGisFeature.category}`,
                                                        selectedGisFeature.category
                                                    )}
                                                </span>
                                            )}
                                    </div>

                                    <div className="flex items-center shrink-0">
                                        {activeTool !== 'NONE' && draftVertices.length > 0 && (
                                            <button
                                                type="button"
                                                onClick={handleUndoVertex}
                                                title={t('b2b_location.tool_undo_aria', 'Deshacer')}
                                                aria-label={t(
                                                    'b2b_location.tool_undo_aria',
                                                    'Deshacer'
                                                )}
                                                className={FLAT_ICON_BTN_CLASS}
                                            >
                                                <span className="material-symbols-outlined text-[22px]">
                                                    undo
                                                </span>
                                            </button>
                                        )}

                                        <button
                                            type="button"
                                            onClick={handleCopyHudMetrics}
                                            title={t(
                                                'b2b_location.tool_copy_aria',
                                                'Copiar métricas'
                                            )}
                                            aria-label={t(
                                                'b2b_location.tool_copy_aria',
                                                'Copiar métricas'
                                            )}
                                            className={FLAT_ICON_BTN_CLASS}
                                        >
                                            <span className="material-symbols-outlined text-[22px]">
                                                content_copy
                                            </span>
                                        </button>

                                        {elevationSamples.length >= 2 && (
                                            <button
                                                type="button"
                                                onClick={() => setShowProfileChart((v) => !v)}
                                                title={t(
                                                    'b2b_location.tool_profile_toggle_aria',
                                                    'Ver perfil altimétrico'
                                                )}
                                                aria-label={t(
                                                    'b2b_location.tool_profile_toggle_aria',
                                                    'Ver perfil altimétrico'
                                                )}
                                                aria-pressed={showProfileChart}
                                                className={FLAT_ICON_BTN_CLASS}
                                            >
                                                <span className="material-symbols-outlined text-[22px]">
                                                    height
                                                </span>
                                            </button>
                                        )}

                                        {effectiveCanEditOperationalGis && canSaveDraft && (
                                            <button
                                                type="button"
                                                onClick={() => setShowSaveDraftForm((v) => !v)}
                                                disabled={savingGis}
                                                title={t(
                                                    'b2b_location.tool_save_aria',
                                                    'Guardar capa'
                                                )}
                                                aria-label={t(
                                                    'b2b_location.tool_save_aria',
                                                    'Guardar capa'
                                                )}
                                                className={FLAT_ICON_BTN_CLASS}
                                            >
                                                <span className="material-symbols-outlined text-[22px] text-[#0F172A] dark:text-[#F3F4F6]">
                                                    save
                                                </span>
                                            </button>
                                        )}

                                        {effectiveCanEditOperationalGis && selectedGisFeature && (
                                            <button
                                                type="button"
                                                onClick={handleRequestDeleteSelectedGis}
                                                disabled={savingGis}
                                                title={t(
                                                    'b2b_location.tool_delete_aria',
                                                    'Eliminar capa'
                                                )}
                                                aria-label={t(
                                                    'b2b_location.tool_delete_aria',
                                                    'Eliminar capa'
                                                )}
                                                className={FLAT_ICON_BTN_CLASS}
                                            >
                                                <span className="material-symbols-outlined text-[22px] text-[#C68346]">
                                                    delete
                                                </span>
                                            </button>
                                        )}

                                        <button
                                            type="button"
                                            onClick={handleClearToolAndSelection}
                                            title={t('b2b_location.tool_clear_aria', 'Cerrar')}
                                            aria-label={t('b2b_location.tool_clear_aria', 'Cerrar')}
                                            className={FLAT_ICON_BTN_CLASS}
                                        >
                                            <span className="material-symbols-outlined text-[22px]">
                                                close
                                            </span>
                                        </button>
                                    </div>
                                </div>

                                {showSaveDraftForm && canSaveDraft && (
                                    <form
                                        onSubmit={(e) => {
                                            e.preventDefault();
                                            void handleSubmitSaveDraft();
                                        }}
                                        autoComplete="off"
                                        spellCheck={false}
                                        className="px-fib-13 py-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8"
                                    >
                                        <input
                                            type="text"
                                            value={draftName}
                                            onChange={(e) => setDraftName(e.target.value)}
                                            placeholder={t(
                                                'b2b_location.tool_feature_name_placeholder',
                                                'Nombre de capa'
                                            )}
                                            autoComplete="off"
                                            spellCheck={false}
                                            className="flex-1 min-w-0 min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                        />
                                        <button
                                            type="submit"
                                            disabled={savingGis || !draftName.trim()}
                                            aria-label={t(
                                                'b2b_location.tool_save_aria',
                                                'Guardar capa'
                                            )}
                                            className="min-w-[48px] min-h-[48px] px-fib-13 bg-[#0F172A] dark:bg-[#F3F4F6] text-[#FFFFFF] dark:text-[#000000] border-0 font-mono text-data-dense font-bold uppercase cursor-pointer rounded-none shadow-none disabled:opacity-40 inline-flex items-center justify-center"
                                        >
                                            <span className="material-symbols-outlined text-[20px]">
                                                save
                                            </span>
                                        </button>
                                    </form>
                                )}

                                {renderElevationProfileSvg()}
                            </div>
                        )}

                        {/* 1 SOLA cinta inferior unificada (Fila 1: UTM · WGS84 · Altitud | Fila 2: Clima vivo · Luz día · Excepciones ISA-101) */}
                        <div className="border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] divide-y divide-[#E2E8F0] dark:divide-[#12151C] font-mono tabular-nums">
                            {/* Fila 1: UTM · WGS84 · Altitud */}
                            <div className="px-fib-13 py-fib-13 flex items-center gap-fib-21 flex-wrap text-body-main">
                                <div className="inline-flex items-center gap-fib-8 min-w-0">
                                    <span className="text-data-dense font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                                        UTM
                                    </span>
                                    <span className="font-semibold text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                        {utmDisplay}
                                    </span>
                                    {utmDisplay && (
                                        <CopyButton
                                            value={utmDisplay}
                                            title={t('core_geo.copy_utm', 'Copiar UTM')}
                                        />
                                    )}
                                </div>

                                <div className="inline-flex items-center gap-fib-8 min-w-0">
                                    <span className="text-data-dense font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                                        WGS84
                                    </span>
                                    <span className="font-semibold text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                        {wgsDisplay}
                                    </span>
                                    {wgsDisplay && (
                                        <CopyButton
                                            value={wgsDisplay}
                                            title={t('core_geo.copy_wgs84', 'Copiar WGS84')}
                                        />
                                    )}
                                </div>

                                <div
                                    className={`inline-flex items-center gap-fib-8 ${
                                        hipobariaActive
                                            ? 'border-l-[3px] border-l-[#C68346] pl-fib-8'
                                            : ''
                                    }`}
                                >
                                    <span
                                        className={`material-symbols-outlined text-[18px] ${
                                            hipobariaActive
                                                ? 'text-[#C68346]'
                                                : 'text-[#475569] dark:text-[#8A93A6]'
                                        }`}
                                    >
                                        altitude
                                    </span>
                                    <span className="font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                                        {typeof elevationM === 'number' &&
                                        Number.isFinite(elevationM)
                                            ? `${Math.round(elevationM).toLocaleString('es-CL')} ${t('b2b_location.elevation_unit', 'm.s.n.m.')}`
                                            : '-- m.s.n.m.'}
                                    </span>
                                    {hipobariaActive && (
                                        <span className="text-data-dense font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                            {t('b2b_location.hipobaria_alert', 'DS 594 HIPOBARIA')}
                                        </span>
                                    )}
                                </div>
                            </div>

                            {/* Fila 2: Clima vivo (envSnapshot.currentWeather) · Luz día · Excepciones ISA-101 reales */}
                            {(liveWeather ||
                                envSnapshot?.solarWindow ||
                                selectedPoi ||
                                activeGateExceptions.length > 0 ||
                                envSnapshot?.seismicEvents?.some(
                                    (ev) => ev.postSeismicChecklistRequired
                                ) ||
                                isFromOfflineCache) && (
                                <div className="px-fib-13 py-fib-13 flex items-center justify-between gap-fib-13 flex-wrap text-body-main">
                                    <div className="flex items-center gap-fib-21 flex-wrap min-w-0">
                                        {liveWeather &&
                                            typeof liveWeather.temperatureC === 'number' &&
                                            Number.isFinite(liveWeather.temperatureC) && (
                                                <span
                                                    aria-label={t(
                                                        'b2b_location.weather_aria',
                                                        'Condición meteorológica en faena'
                                                    )}
                                                    title={liveWeather.conditionText || undefined}
                                                    className="inline-flex items-center gap-1.5 text-[#0F172A] dark:text-[#F3F4F6]"
                                                >
                                                    <span className="material-symbols-outlined text-[18px] text-[#475569] dark:text-[#8A93A6]">
                                                        device_thermostat
                                                    </span>
                                                    <span className="font-semibold">
                                                        {`${Math.round(liveWeather.temperatureC)}°C`}
                                                    </span>
                                                    {typeof liveWeather.windKph === 'number' &&
                                                        Number.isFinite(liveWeather.windKph) && (
                                                            <span className="text-[#475569] dark:text-[#8A93A6]">
                                                                ·{' '}
                                                                {Math.round(liveWeather.windKph)}
                                                                {typeof liveWeather.windGustKph ===
                                                                    'number' &&
                                                                Number.isFinite(
                                                                    liveWeather.windGustKph
                                                                ) &&
                                                                liveWeather.windGustKph >
                                                                    liveWeather.windKph
                                                                    ? ` / ${Math.round(
                                                                          liveWeather.windGustKph
                                                                      )}`
                                                                    : ''}{' '}
                                                                km/h
                                                            </span>
                                                        )}
                                                </span>
                                            )}

                                        {envSnapshot?.solarWindow && (
                                            <span className="inline-flex items-center gap-1.5 text-[#475569] dark:text-[#8A93A6]">
                                                <span className="material-symbols-outlined text-[18px]">
                                                    wb_sunny
                                                </span>
                                                {envSnapshot.solarWindow.sunriseLocal}–
                                                {envSnapshot.solarWindow.sunsetLocal}
                                            </span>
                                        )}

                                        {selectedPoi && (
                                            <span className="inline-flex items-center gap-1.5 font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                                                <span className="material-symbols-outlined text-[18px] text-[#00AEEF]">
                                                    directions
                                                </span>
                                                {formatDistanceMin(
                                                    selectedPoi.distanceKm,
                                                    selectedPoi.durationMin
                                                )}
                                            </span>
                                        )}
                                    </div>

                                    {/* Excepciones ISA-101 activas con summary/triggerMetric explícito */}
                                    <div className="flex items-center gap-fib-13 flex-wrap shrink-0">
                                        {activeGateExceptions.map((gate) => {
                                            const reasonText =
                                                gate.summary ||
                                                gate.triggerMetric ||
                                                gate.detail;
                                            return (
                                                <span
                                                    key={gate.code}
                                                    className="border-l-[3px] border-l-[#C68346] pl-fib-8 inline-flex items-center gap-1.5 font-bold uppercase text-data-dense text-[#0F172A] dark:text-[#F3F4F6]"
                                                >
                                                    <span className="material-symbols-outlined text-[18px] text-[#C68346]">
                                                        warning
                                                    </span>
                                                    <span>
                                                        {getGateShortLabel(gate.code, t)} ·{' '}
                                                        {reasonText}
                                                    </span>
                                                </span>
                                            );
                                        })}

                                        {envSnapshot?.seismicEvents?.some(
                                            (ev) => ev.postSeismicChecklistRequired
                                        ) && (
                                            <span className="border-l-[3px] border-l-[#C68346] pl-fib-8 inline-flex items-center gap-1.5 font-bold uppercase text-data-dense text-[#0F172A] dark:text-[#F3F4F6]">
                                                <span className="material-symbols-outlined text-[18px] text-[#C68346]">
                                                    sensors
                                                </span>
                                                {t(
                                                    'b2b_location.post_seismic_clear',
                                                    'REVISIÓN POST-SISMO'
                                                )}
                                            </span>
                                        )}

                                        {isFromOfflineCache && (
                                            <span className="inline-flex items-center gap-1.5 font-semibold uppercase text-data-dense text-[#475569] dark:text-[#8A93A6]">
                                                <span className="material-symbols-outlined text-[18px] text-[#C68346]">
                                                    cloud_off
                                                </span>
                                                {t(
                                                    'b2b_location.saved_local_clear',
                                                    'DATOS EN EQUIPO'
                                                )}
                                            </span>
                                        )}
                                    </div>
                                </div>
                            )}
                            {renderKmzTelemetryLine()}
                        </div>
                        {/* Lista compacta de capas operacionales guardadas */}
                        {gisFeatures.length > 0 && (
                            <div className="border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                <div className="px-fib-13 min-h-[48px] flex items-center justify-between text-data-dense font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                                    <span>
                                        {t(
                                            'b2b_location.tool_saved_layers_header',
                                            'CAPAS OPERACIONALES'
                                        )}
                                    </span>
                                    <span className="tabular-nums">{gisFeatures.length}</span>
                                </div>
                                {gisFeatures.map((feat) => {
                                    const isSel = selectedGisFeatureId === feat.id;
                                    const isCrit =
                                        Boolean(feat.gradeAlert) ||
                                        Boolean(feat.slopeAlert) ||
                                        isCriticalSiteGisFeature(feat.kind, feat.category ?? null);
                                    return (
                                        <button
                                            key={feat.id}
                                            type="button"
                                            onClick={() => handleSelectGisFeature(feat.id)}
                                            className={`w-full min-h-[48px] px-fib-13 py-fib-8 bg-transparent border-0 border-l-[3px] ${
                                                isSel
                                                    ? 'border-l-[#00AEEF] bg-[#F8FAFC] dark:bg-[#07090D]'
                                                    : isCrit
                                                      ? 'border-l-[#C68346]'
                                                      : 'border-l-transparent'
                                            } flex items-center justify-between gap-fib-13 text-left cursor-pointer rounded-none shadow-none hover:bg-[#F8FAFC] dark:hover:bg-[#07090D] transition-colors`}
                                        >
                                            <span className="inline-flex items-center gap-fib-8 min-w-0">
                                                {renderGisKindIcon(
                                                    feat.kind,
                                                    `text-[20px] shrink-0 ${
                                                        isCrit
                                                            ? 'text-[#C68346]'
                                                            : isSel
                                                              ? 'text-[#00AEEF]'
                                                              : 'text-[#475569] dark:text-[#8A93A6]'
                                                    }`
                                                )}
                                                <span className="text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                                    {feat.name}
                                                </span>
                                            </span>
                                            <span className="text-data-dense font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] shrink-0">
                                                {formatFeatureShortMetric(feat)}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>

                    {/* ══ ESTADO 2 — CON COORDENADAS EXACTAS · ÁREA MENOR (38.2%) ══ */}
                    <aside className="w-full lg:w-[38.2%] min-w-0 flex flex-col border-t lg:border-t-0 lg:border-l border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D]">
                        {/* 4 pestañas Icon-First puras (grid-cols-4, h-12 / 48px, cero truncamiento) */}
                        <div className="grid grid-cols-4 h-12 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D]">
                            <button
                                type="button"
                                onClick={() => setPanelSubView('POIS')}
                                title={t(
                                    'b2b_location.subview_emergencies',
                                    'EMERGENCIAS Y RESCATE'
                                )}
                                aria-label={t(
                                    'b2b_location.subview_emergencies',
                                    'EMERGENCIAS Y RESCATE'
                                )}
                                aria-pressed={panelSubView === 'POIS'}
                                className={`h-12 min-w-[48px] bg-transparent border-0 border-b-2 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                                    panelSubView === 'POIS'
                                        ? 'border-[#0F172A] dark:border-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                        : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                }`}
                            >
                                <span className="material-symbols-outlined text-[22px]">
                                    local_hospital
                                </span>
                            </button>

                            <button
                                type="button"
                                onClick={() => setPanelSubView('CLIMATE')}
                                title={t('b2b_location.ops_climate_header_short', 'CLIMA Y OPERACIÓN')}
                                aria-label={t(
                                    'b2b_location.ops_climate_header_short',
                                    'CLIMA Y OPERACIÓN'
                                )}
                                aria-pressed={panelSubView === 'CLIMATE'}
                                className={`h-12 min-w-[48px] bg-transparent border-0 border-b-2 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                                    panelSubView === 'CLIMATE'
                                        ? 'border-[#0F172A] dark:border-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                        : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                }`}
                            >
                                <span className="material-symbols-outlined text-[22px]">air</span>
                            </button>

                            <button
                                type="button"
                                onClick={() => setPanelSubView('SEISMIC')}
                                title={t('b2b_location.seismic_header_short', 'SISMOS · 250 KM')}
                                aria-label={t(
                                    'b2b_location.seismic_header_short',
                                    'SISMOS · 250 KM'
                                )}
                                aria-pressed={panelSubView === 'SEISMIC'}
                                className={`h-12 min-w-[48px] bg-transparent border-0 border-b-2 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                                    panelSubView === 'SEISMIC'
                                        ? 'border-[#0F172A] dark:border-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                        : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                }`}
                            >
                                <span className="material-symbols-outlined text-[22px]">
                                    sensors
                                </span>
                            </button>

                            <button
                                type="button"
                                onClick={() => setPanelSubView('FUEL')}
                                title={t('b2b_location.fuel_header_short', 'DIÉSEL CERCANO')}
                                aria-label={t('b2b_location.fuel_header_short', 'DIÉSEL CERCANO')}
                                aria-pressed={panelSubView === 'FUEL'}
                                className={`h-12 min-w-[48px] bg-transparent border-0 border-b-2 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                                    panelSubView === 'FUEL'
                                        ? 'border-[#0F172A] dark:border-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                        : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                }`}
                            >
                                <span className="material-symbols-outlined text-[22px]">
                                    local_gas_station
                                </span>
                            </button>
                        </div>

                        {panelSubView === 'FUEL' ? (
                            <FaenaFuelPricesPanel
                                projectId={projectId}
                                projectName={projectName}
                                accountId={accountId}
                                utmFormatted={utmDisplay}
                                hasExactLocation={hasExactCoordinates}
                                isApproxLocation={!hasExactCoordinates}
                                refreshSignal={fuelRefreshSignal}
                            />
                        ) : panelSubView !== 'POIS' ? (
                            <FaenaEnvironmentalPanel
                                projectId={projectId}
                                projectName={projectName}
                                accountId={accountId}
                                utmFormatted={utmDisplay}
                                subView={panelSubView}
                                snapshot={envSnapshot}
                                loading={envLoading}
                            />
                        ) : (
                            <>
                                {/* Encabezado completo de la subvista activa */}
                                <div className="px-fib-13 h-12 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                    <span className="text-data-dense font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t(
                                            'b2b_location.subview_emergencies',
                                            'EMERGENCIAS Y RESCATE'
                                        )}
                                    </span>
                                    <span className="text-data-dense font-mono font-bold tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                        {allPoisOrdered.length}
                                    </span>
                                </div>

                                {/* Tira 131 | 132 | 133 en 1 sola fila hairline */}
                                {renderEmergencyStrip()}

                                {/* Lista plana de POIs (Emergencias + Logística) */}
                                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                    {allPoisOrdered.length > 0 ? (
                                        allPoisOrdered.map(renderPoiRow)
                                    ) : (
                                        <div className="px-fib-13 py-fib-21 text-body-main font-mono text-[#475569] dark:text-[#8A93A6]">
                                            {t(
                                                'b2b_location.no_pois',
                                                '[Pendiente de registro]'
                                            )}
                                        </div>
                                    )}
                                </div>
                            </>
                        )}
                    </aside>
                </>
            )}

            {/* Modal in-situ para ingreso de coordenadas UTM / WGS84 */}
            {coordModalOpen && (
                <div
                    role="dialog"
                    aria-modal="true"
                    aria-label={t(
                        'b2b_location.coord_modal_title',
                        'INGRESAR COORDENADAS DE LA FAENA'
                    )}
                    className="fixed inset-0 z-[150] flex items-center justify-center p-fib-21 bg-black/75 overflow-y-auto"
                >
                    <div className="w-full max-w-lg bg-[#FFFFFF] dark:bg-[#07090D] border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none my-auto">
                        <header className="flex items-center justify-between px-fib-21 min-h-[55px] bg-[#FFFFFF] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] gap-fib-8">
                            <h3 className="font-mono text-body-main font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                {t(
                                    'b2b_location.coord_modal_title',
                                    'COORDENADAS EXACTAS DE FAENA'
                                )}
                            </h3>
                            <button
                                type="button"
                                onClick={() => setCoordModalOpen(false)}
                                disabled={savingLocation}
                                aria-label={t('b2b_location.close_modal_aria', 'Cerrar ventana')}
                                className={FLAT_ICON_BTN_CLASS}
                            >
                                <span className="material-symbols-outlined text-[22px]">
                                    close
                                </span>
                            </button>
                        </header>

                        <form
                            onSubmit={handleSubmitCoordinateForm}
                            autoComplete="off"
                            spellCheck={false}
                            className="p-fib-21 space-y-fib-13"
                        >
                            {/* Selector plano hairline UTM | WGS84 */}
                            <div className="grid grid-cols-2 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                <button
                                    type="button"
                                    onClick={() => {
                                        setCoordMode('UTM');
                                        setCoordFormError(null);
                                    }}
                                    className={`min-h-[48px] bg-transparent border-0 border-b-2 font-mono text-body-main font-bold uppercase cursor-pointer rounded-none shadow-none ${
                                        coordMode === 'UTM'
                                            ? 'border-[#0F172A] dark:border-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                            : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                    }`}
                                >
                                    {t('b2b_location.coord_mode_utm', 'COORDENADAS UTM')}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setCoordMode('WGS84');
                                        setCoordFormError(null);
                                    }}
                                    className={`min-h-[48px] bg-transparent border-0 border-b-2 font-mono text-body-main font-bold uppercase cursor-pointer rounded-none shadow-none ${
                                        coordMode === 'WGS84'
                                            ? 'border-[#0F172A] dark:border-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                            : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                    }`}
                                >
                                    {t('b2b_location.coord_mode_wgs84', 'LATITUD / LONGITUD')}
                                </button>
                            </div>

                            {coordMode === 'UTM' ? (
                                <>
                                    <div>
                                        <label
                                            htmlFor="faena-utm-paste"
                                            className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                        >
                                            {t(
                                                'b2b_location.utm_paste_label',
                                                'PEGAR TEXTO UTM COMPLETO (OPCIONAL)'
                                            )}
                                        </label>
                                        <input
                                            id="faena-utm-paste"
                                            type="text"
                                            value={utmPasteText}
                                            onChange={(e) => handleUtmPasteChange(e.target.value)}
                                            placeholder="7.416.719 N - 375.931 E PSAD56"
                                            autoComplete="off"
                                            spellCheck={false}
                                            className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-body-main font-mono text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                        />
                                    </div>

                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                                        <div>
                                            <label
                                                htmlFor="faena-utm-easting"
                                                className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                            >
                                                {t('b2b_location.utm_easting_label', 'ESTE (mE)')}
                                            </label>
                                            <input
                                                id="faena-utm-easting"
                                                type="text"
                                                inputMode="decimal"
                                                value={eastingInput}
                                                onChange={(e) => setEastingInput(e.target.value)}
                                                placeholder="375931"
                                                autoComplete="off"
                                                spellCheck={false}
                                                className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-h2-section font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                            />
                                        </div>

                                        <div>
                                            <label
                                                htmlFor="faena-utm-northing"
                                                className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                            >
                                                {t('b2b_location.utm_northing_label', 'NORTE (mN)')}
                                            </label>
                                            <input
                                                id="faena-utm-northing"
                                                type="text"
                                                inputMode="decimal"
                                                value={northingInput}
                                                onChange={(e) => setNorthingInput(e.target.value)}
                                                placeholder="7416719"
                                                autoComplete="off"
                                                spellCheck={false}
                                                className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-h2-section font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                            />
                                        </div>
                                    </div>

                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                                        <div>
                                            <span className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1">
                                                {t('b2b_location.utm_zone_label', 'HUSO UTM')}
                                            </span>
                                            <div className="grid grid-cols-2 border border-[#E2E8F0] dark:border-[#12151C] divide-x divide-[#E2E8F0] dark:divide-[#12151C]">
                                                {[18, 19].map((z) => {
                                                    const active =
                                                        zoneInput === z &&
                                                        hemisphereInput === 'S';
                                                    return (
                                                        <button
                                                            key={z}
                                                            type="button"
                                                            onClick={() => {
                                                                setZoneInput(z);
                                                                setHemisphereInput('S');
                                                            }}
                                                            className={`min-w-[48px] min-h-[48px] font-mono text-body-main font-bold border-0 border-b-2 cursor-pointer rounded-none shadow-none ${
                                                                active
                                                                    ? 'border-b-[#0F172A] dark:border-b-[#F3F4F6] bg-[#F8FAFC] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6]'
                                                                    : 'border-b-transparent bg-[#FFFFFF] dark:bg-[#07090D] text-[#475569] dark:text-[#8A93A6]'
                                                            }`}
                                                        >
                                                            {z}S
                                                        </button>
                                                    );
                                                })}
                                            </div>
                                        </div>

                                        <div>
                                            <label
                                                htmlFor="faena-utm-datum"
                                                className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                            >
                                                {t('b2b_location.utm_datum_label', 'DATUM GEODÉSICO')}
                                            </label>
                                            <select
                                                id="faena-utm-datum"
                                                value={datumInput}
                                                autoComplete="off"
                                                onChange={(e) =>
                                                    setDatumInput(
                                                        e.target.value as ChileanGeodeticDatum
                                                    )
                                                }
                                                className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF]"
                                            >
                                                <option value="SIRGAS_CHILE">SIRGAS-CHILE</option>
                                                <option value="WGS84">WGS84</option>
                                                <option value="PSAD56">PSAD56 (LA CANOA)</option>
                                                <option value="SAD69">SAD69</option>
                                            </select>
                                        </div>
                                    </div>
                                </>
                            ) : (
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                                    <div>
                                        <label
                                            htmlFor="faena-wgs-lat"
                                            className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                        >
                                            {t('b2b_location.wgs_lat_label', 'LATITUD')}
                                        </label>
                                        <input
                                            id="faena-wgs-lat"
                                            type="text"
                                            inputMode="decimal"
                                            value={latInput}
                                            onChange={(e) => setLatInput(e.target.value)}
                                            placeholder="-23.356000"
                                            autoComplete="off"
                                            spellCheck={false}
                                            className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-h2-section font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                        />
                                    </div>
                                    <div>
                                        <label
                                            htmlFor="faena-wgs-lng"
                                            className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                        >
                                            {t('b2b_location.wgs_lng_label', 'LONGITUD')}
                                        </label>
                                        <input
                                            id="faena-wgs-lng"
                                            type="text"
                                            inputMode="decimal"
                                            value={lngInput}
                                            onChange={(e) => setLngInput(e.target.value)}
                                            placeholder="-70.214000"
                                            autoComplete="off"
                                            spellCheck={false}
                                            className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-h2-section font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                        />
                                    </div>
                                </div>
                            )}

                            {liveCoordPreview && (
                                <div className="px-fib-13 py-fib-13 border-l-[3px] border-l-[#00AEEF] bg-[#F8FAFC] dark:bg-[#000000] text-body-main font-mono tabular-nums space-y-1">
                                    <div className="text-[#0F172A] dark:text-[#F3F4F6] font-bold">
                                        {liveCoordPreview.utmText}
                                    </div>
                                    <div className="text-[#475569] dark:text-[#8A93A6]">
                                        {liveCoordPreview.wgsText}
                                    </div>
                                </div>
                            )}

                            {coordFormError && (
                                <div
                                    role="alert"
                                    className="px-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6]"
                                >
                                    {coordFormError}
                                </div>
                            )}

                            <div className="flex items-center justify-end gap-fib-8 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                                <button
                                    type="button"
                                    onClick={() => setCoordModalOpen(false)}
                                    disabled={savingLocation}
                                    className="min-h-[48px] px-fib-13 bg-transparent border-0 text-body-main font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] cursor-pointer rounded-none shadow-none disabled:opacity-40"
                                >
                                    {t('b2b_location.btn_cancel', 'CANCELAR')}
                                </button>
                                <button
                                    type="submit"
                                    disabled={savingLocation}
                                    className="min-h-[48px] px-fib-21 bg-[#0F172A] dark:bg-[#F3F4F6] border-0 text-[#FFFFFF] dark:text-[#000000] font-mono text-body-main font-bold uppercase cursor-pointer rounded-none shadow-none hover:opacity-90 disabled:opacity-40"
                                >
                                    {t(
                                        'b2b_location.btn_confirm_coords',
                                        'AUTORIZAR Y GUARDAR'
                                    )}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* Gate criptográfico Step-Up OTP + palabra clave "ACTUALIZAR" */}
            <AdminStepUpOtpModal
                open={stepUpOpen}
                accountId={accountId}
                actionType="PROJECT_UPDATE"
                payloadForHash={pendingLocationPayload}
                title={t(
                    'b2b_location.stepup_location_title',
                    'ACTUALIZAR UBICACIÓN DE LA FAENA'
                )}
                loading={savingLocation}
                onConfirmed={handleLocationStepUpConfirmed}
                onCancel={() => {
                    if (!savingLocation) {
                        setStepUpOpen(false);
                        setPendingLocationPayload(null);
                    }
                }}
            />

            {/* Gate criptográfico Step-Up OTP para capas operacionales críticas (DS 132) y eliminación */}
            <AdminStepUpOtpModal
                open={Boolean(gisStepUp)}
                accountId={accountId}
                actionType="GIS_FEATURE_CRITICAL"
                payloadForHash={gisStepUp?.payloadForHash ?? {}}
                title={
                    gisStepUp?.title ||
                    t('b2b_location.tool_save_critical_title', 'GUARDAR CAPA CRÍTICA DS 132')
                }
                loading={savingGis}
                onConfirmed={async (res) => {
                    if (gisStepUp) {
                        await gisStepUp.execute(res);
                    }
                }}
                onCancel={() => {
                    if (!savingGis) {
                        setGisStepUp(null);
                    }
                }}
            />
        </div>
    );
};

export default FaenaLocationTab;
