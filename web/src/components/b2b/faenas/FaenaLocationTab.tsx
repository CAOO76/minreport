import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
    CriticalPoiCategory,
    CriticalPoiItem,
    SiteEnvironmentalOperationsSnapshot,
    SiteGeoIntelligence,
} from '../../../contracts/mining-projects.contracts';
import type { CanonicalGeoFix } from '../../../contracts/geo.contracts';
import {
    b2bProjectsService,
    formatBytesCompact,
} from '../../../services/b2bProjectsService';
import { buildCanonicalGeoFix } from '../../../core/geo/wgs84UtmProjection';
import {
    loadSiteLocationCache,
    saveSiteLocationCache,
} from '../../../core/geo/siteLocationOfflineCache';
import { downloadDs132EmergencyCardPdf } from '../../../core/geo/emergencyCardPdfGenerator';
import { SovereignGeoMapLazy } from '../../geo/SovereignGeoMapLazy';
import { SitePhotorealistic3DStageLazy } from '../../geo/SitePhotorealistic3DStageLazy';
import { CopyButton } from '../../common/CopyButton';
import { M3LinearProgress } from '../../common/M3LinearProgress';
import {
    FaenaEnvironmentalPanel,
    type LocationPanelSubView,
} from './FaenaEnvironmentalPanel';
import { FaenaFuelPricesPanel } from './FaenaFuelPricesPanel';

/**
 * MINREPORT — SECCIÓN ESPECIAL UBICACIÓN (Inteligencia Territorial de Faenas)
 * - Macro-Layout Áureo 61.8% / 38.2% (`rounded-none`, `shadow-none`, `Atkinson Hyperlegible Next/Mono`).
 * - Visor Dual 2D (`SovereignGeoMapLazy`) / 3D (`SitePhotorealistic3DStageLazy` con desmontaje real al cambiar a 2D).
 * - Flujo `.kmz`/`.kml` bidireccional + Ficha PDF de Emergencia DS 132 + Caché Offline IndexedDB.
 * - ANSI/ISA-101 Color por Excepción (>= 85% neutro, `#C68346` foco/excepción, `#00AEEF` ruta/técnico).
 */

export interface FaenaLocationTabProps {
    projectId: string;
    projectName: string;
    accountId: string;
    coordinates?: { lat: number; lng: number } | null;
    utmCoordinate?: string | null;
    region?: string | null;
    commune?: string | null;
    readOnly?: boolean;
    onRequestRefreshProject?: () => Promise<void> | void;
}

type StageViewMode = '2D' | '3D';

const FLAT_ICON_BTN_CLASS =
    'bg-transparent border-0 outline-none p-1.5 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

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

function buildLocalFallbackIntelligence(props: FaenaLocationTabProps): SiteGeoIntelligence | null {
    if (
        !props.coordinates ||
        !Number.isFinite(props.coordinates.lat) ||
        !Number.isFinite(props.coordinates.lng)
    ) {
        return null;
    }
    try {
        const fix = buildCanonicalGeoFix({
            lat: props.coordinates.lat,
            lng: props.coordinates.lng,
            source: 'MANUAL_INPUT',
        });
        return {
            projectId: props.projectId,
            tenantId: props.accountId,
            coordinates: { lat: fix.lat, lng: fix.lng },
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
    readOnly = false,
    onRequestRefreshProject,
}) => {
    const { t } = useTranslation();
    const kmzInputRef = useRef<HTMLInputElement | null>(null);

    const [viewMode, setViewMode] = useState<StageViewMode>('2D');
    const [panelSubView, setPanelSubView] = useState<LocationPanelSubView>('POIS');
    const [intelligence, setIntelligence] = useState<SiteGeoIntelligence | null>(null);
    const [envSnapshot, setEnvSnapshot] = useState<SiteEnvironmentalOperationsSnapshot | null>(
        null
    );
    const [envLoading, setEnvLoading] = useState(false);
    const [selectedPoiId, setSelectedPoiId] = useState<string | null>(null);
    const [isFromOfflineCache, setIsFromOfflineCache] = useState(false);
    const [loading, setLoading] = useState(true);
    const [uploadingKmz, setUploadingKmz] = useState(false);
    const [exportingKmz, setExportingKmz] = useState(false);
    const [exportingPdf, setExportingPdf] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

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
                                      'No se pudo cargar la inteligencia territorial.'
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
        [accountId, commune, coordinates, projectId, projectName, region, t, utmCoordinate]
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
                if (snap) setEnvSnapshot(snap);
            } catch {
                // Degradación silenciosa sin bloquear el mapa ni POIs
            } finally {
                setEnvLoading(false);
            }
        },
        [accountId, projectId]
    );

    useEffect(() => {
        setSelectedPoiId(null);
        void loadIntelligence(false);
        void loadEnvironmental(false);
    }, [loadEnvironmental, loadIntelligence]);

    const activeCoordinates = useMemo(() => {
        if (intelligence?.coordinates) return intelligence.coordinates;
        if (
            coordinates &&
            Number.isFinite(coordinates.lat) &&
            Number.isFinite(coordinates.lng)
        ) {
            return coordinates;
        }
        return null;
    }, [coordinates, intelligence?.coordinates]);

    const canonicalFix = useMemo<CanonicalGeoFix | null>(() => {
        if (!activeCoordinates) return null;
        try {
            return buildCanonicalGeoFix({
                lat: activeCoordinates.lat,
                lng: activeCoordinates.lng,
                altitudeM: intelligence?.elevationM ?? null,
                source: 'BACKEND_GEOCODER',
            });
        } catch {
            return null;
        }
    }, [activeCoordinates, intelligence?.elevationM]);

    const criticalPois = useMemo<CriticalPoiItem[]>(
        () => intelligence?.criticalPois || [],
        [intelligence?.criticalPois]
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
        if (!intelligence) return;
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

    const externalGoogleMapsUrl = useMemo(() => {
        if (selectedPoi?.googleMapsDirectionsUrl) {
            return selectedPoi.googleMapsDirectionsUrl;
        }
        if (!activeCoordinates) return null;
        return `https://www.google.com/maps/search/?api=1&query=${activeCoordinates.lat.toFixed(
            6
        )},${activeCoordinates.lng.toFixed(6)}`;
    }, [activeCoordinates, selectedPoi?.googleMapsDirectionsUrl]);

    const utmDisplay =
        intelligence?.utmFormatted || utmCoordinate || canonicalFix?.utm.formatted || '';
    const elevationM = intelligence?.elevationM ?? null;
    const hipobariaActive = Boolean(
        intelligence?.hipobariaDs594Active ||
            (typeof elevationM === 'number' && elevationM >= 3000)
    );
    const isBusy = loading || uploadingKmz || exportingKmz || exportingPdf;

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
                className={`border-l-[3px] ${leftBorderClass} px-fib-13 py-fib-13 cursor-pointer transition-colors ${
                    isSelected
                        ? 'bg-[#F8FAFC] dark:bg-[#07090D]'
                        : 'bg-[#FFFFFF] dark:bg-[#000000] hover:bg-[#F8FAFC] dark:hover:bg-[#07090D]'
                } rounded-none shadow-none`}
            >
                <div className="flex items-start justify-between gap-fib-8">
                    <div className="flex items-start gap-fib-8 min-w-0 flex-1">
                        <span
                            className={`material-symbols-outlined text-[18px] mt-0.5 shrink-0 ${
                                exception.isAlert
                                    ? 'text-[#C68346]'
                                    : isSelected
                                      ? 'text-[#00AEEF]'
                                      : 'text-[#475569] dark:text-[#8A93A6]'
                            }`}
                        >
                            {getPoiCategoryIcon(poi.category)}
                        </span>
                        <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-fib-8 flex-wrap">
                                <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                                    {t(catKey, catFallback)}
                                </span>
                                {poi.open24h && (
                                    <span className="text-[10px] font-mono font-bold uppercase text-[#00AEEF]">
                                        {t('b2b_location.open_24h', '24H')}
                                    </span>
                                )}
                                {exception.isAlert && exception.reasonKey && (
                                    <span className="inline-flex items-center gap-1 text-[10px] font-mono font-bold uppercase text-[#C68346]">
                                        <span className="material-symbols-outlined text-[13px]">
                                            warning
                                        </span>
                                        {t(exception.reasonKey, exception.reasonDefault)}
                                    </span>
                                )}
                            </div>

                            <div className="text-data-dense font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate mt-0.5">
                                {poi.name}
                            </div>

                            <div className="flex items-center gap-fib-8 flex-wrap mt-0.5 text-[12px] font-mono tabular-nums">
                                <span
                                    className={
                                        exception.isAlert
                                            ? 'font-bold text-[#C68346]'
                                            : isSelected
                                              ? 'font-bold text-[#00AEEF]'
                                              : 'font-semibold text-[#0F172A] dark:text-[#F3F4F6]'
                                    }
                                >
                                    {formatDistanceMin(poi.distanceKm, poi.durationMin)}
                                </span>
                                {typeof poi.heavyVehicleDurationMin === 'number' &&
                                    Number.isFinite(poi.heavyVehicleDurationMin) && (
                                        <span className="text-[11px] text-[#475569] dark:text-[#8A93A6]">
                                            {t('b2b_location.heavy_vehicle_prefix', 'PESADO')}{' '}
                                            {Math.round(poi.heavyVehicleDurationMin)} min
                                        </span>
                                    )}
                                {poi.distanceSource === 'HAVERSINE_ESTIMATE' && (
                                    <span className="text-[10px] uppercase text-[#94A3B8] dark:text-[#5A6072]">
                                        {t('b2b_location.estimate_haversine', 'EST. LINEAL')}
                                    </span>
                                )}
                                {typeof poi.dieselPriceClp === 'number' &&
                                    Number.isFinite(poi.dieselPriceClp) && (
                                        <span className="text-[11px] text-[#00AEEF]">
                                            ${Math.round(poi.dieselPriceClp).toLocaleString('es-CL')}/L
                                        </span>
                                    )}
                            </div>

                            {poi.address && (
                                <div className="text-[11px] text-[#475569] dark:text-[#8A93A6] truncate mt-0.5">
                                    {poi.address}
                                </div>
                            )}

                            {phoneToShow && (
                                <div
                                    className="flex items-center gap-1 mt-1"
                                    onClick={(e) => e.stopPropagation()}
                                >
                                    <a
                                        href={sanitizeTelHref(phoneToShow)}
                                        title={t('b2b_location.call_aria', 'Llamar por teléfono')}
                                        aria-label={t(
                                            'b2b_location.call_aria',
                                            'Llamar por teléfono'
                                        )}
                                        className="inline-flex items-center gap-1 text-[12px] font-mono tabular-nums text-[#00AEEF] hover:underline select-text"
                                    >
                                        <span className="material-symbols-outlined text-[15px]">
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

                    {/* Acciones planas a la derecha (icon-first, sin cajas ni texto redundante) */}
                    <div
                        className="flex items-center gap-0.5 shrink-0"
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
                            className={`${FLAT_ICON_BTN_CLASS} ${
                                isSelected ? 'text-[#00AEEF]' : ''
                            }`}
                        >
                            <span className="material-symbols-outlined text-[18px]">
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
                                <span className="material-symbols-outlined text-[16px]">
                                    open_in_new
                                </span>
                            </a>
                        )}
                    </div>
                </div>
            </div>
        );
    };

    return (
        <div className="w-full grid grid-cols-1 lg:grid-cols-[minmax(0,61.8fr)_minmax(0,38.2fr)] gap-fib-21 select-none font-sans rounded-none shadow-none">
            {/* ── ÁREA MAYOR (61.8%): VISOR CARTOGRÁFICO 2D / 3D + BARRA DE HERRAMIENTAS + TELEMETRÍA ── */}
            <div className="min-w-0 flex flex-col border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] rounded-none shadow-none">
                {/* Barra superior plana de herramientas (Icon-First ad hoc, sin cajas ni prosa) */}
                <div className="px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between gap-fib-8">
                    <div className="flex items-center gap-fib-8">
                        <button
                            type="button"
                            onClick={() => setViewMode('2D')}
                            title={t('b2b_location.mode_2d_aria', 'Vista cartográfica 2D')}
                            aria-label={t('b2b_location.mode_2d_aria', 'Vista cartográfica 2D')}
                            aria-pressed={viewMode === '2D'}
                            className={`${FLAT_ICON_BTN_CLASS} ${
                                viewMode === '2D'
                                    ? 'text-[#C68346] border-b-2 border-[#C68346]'
                                    : ''
                            }`}
                        >
                            <span className="material-symbols-outlined text-[20px]">layers</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setViewMode('3D')}
                            disabled={!activeCoordinates}
                            title={t('b2b_location.mode_3d_aria', 'Vista fotorrealista 3D')}
                            aria-label={t('b2b_location.mode_3d_aria', 'Vista fotorrealista 3D')}
                            aria-pressed={viewMode === '3D'}
                            className={`${FLAT_ICON_BTN_CLASS} ${
                                viewMode === '3D'
                                    ? 'text-[#C68346] border-b-2 border-[#C68346]'
                                    : ''
                            }`}
                        >
                            <span className="material-symbols-outlined text-[20px]">
                                deployed_code
                            </span>
                        </button>

                        {intelligence?.kmzAsset && (
                            <span className="text-[11px] font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] ml-fib-8 truncate max-w-[240px]">
                                {t('b2b_location.kmz_loaded', 'KMZ')}{' '}
                                {formatBytesCompact(intelligence.kmzAsset.originalBytes)} ➔{' '}
                                {formatBytesCompact(intelligence.kmzAsset.optimizedBytes)} (-
                                {intelligence.kmzAsset.savingsPct.toFixed(0)}%)
                            </span>
                        )}
                    </div>

                    <div className="flex items-center gap-fib-8 shrink-0">
                        {!readOnly && (
                            <>
                                <input
                                    ref={kmzInputRef}
                                    type="file"
                                    accept=".kmz,.kml,application/vnd.google-earth.kmz,application/vnd.google-earth.kml+xml"
                                    autoComplete="off"
                                    spellCheck={false}
                                    onChange={handleKmzFileChange}
                                    className="hidden"
                                />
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
                                    <span className="material-symbols-outlined text-[20px]">
                                        upload_file
                                    </span>
                                </button>
                            </>
                        )}

                        <button
                            type="button"
                            onClick={handleExportKmz}
                            disabled={exportingKmz || !activeCoordinates}
                            title={t('b2b_location.export_kmz_aria', 'Exportar archivo KMZ')}
                            aria-label={t('b2b_location.export_kmz_aria', 'Exportar archivo KMZ')}
                            className={FLAT_ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[20px]">download</span>
                        </button>

                        <button
                            type="button"
                            onClick={handleExportEmergencyPdf}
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
                            <span className="material-symbols-outlined text-[20px]">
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
                                <span className="material-symbols-outlined text-[20px]">
                                    open_in_new
                                </span>
                            </a>
                        )}

                        <button
                            type="button"
                            onClick={() => void loadIntelligence(true)}
                            disabled={loading}
                            title={t(
                                'b2b_location.refresh_aria',
                                'Actualizar inteligencia territorial'
                            )}
                            aria-label={t(
                                'b2b_location.refresh_aria',
                                'Actualizar inteligencia territorial'
                            )}
                            className={FLAT_ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[20px]">refresh</span>
                        </button>
                    </div>
                </div>

                {/* Progreso lineal M3 (4px, rounded-none, sin texto efímero) */}
                {isBusy && (
                    <M3LinearProgress
                        indeterminate
                        ariaLabel={t(
                            'b2b_location.loading_intelligence',
                            'CARGANDO INTELIGENCIA TERRITORIAL'
                        )}
                    />
                )}

                {errorMessage && (
                    <div className="px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] text-[12px] font-mono text-[#C68346] flex items-center gap-fib-8">
                        <span className="material-symbols-outlined text-[16px]">warning</span>
                        <span className="truncate">{errorMessage}</span>
                    </div>
                )}

                {/* Visor Principal: desmontaje real de 3D al conmutar a 2D */}
                <div className="w-full">
                    {viewMode === '3D' && activeCoordinates ? (
                        <SitePhotorealistic3DStageLazy
                            coordinates={activeCoordinates}
                            elevationM={elevationM}
                            projectName={projectName}
                            accountId={accountId}
                            kmzGeoJson={intelligence?.kmzAsset?.geoJson ?? null}
                            criticalPois={criticalPois}
                            activeRoutePolyline={selectedPoi?.routePolyline ?? null}
                            selectedPoiId={selectedPoiId}
                            onSelectPoi={handleSelectPoi}
                            heightPx={440}
                            className="border-0"
                        />
                    ) : (
                        <SovereignGeoMapLazy
                            fix={canonicalFix}
                            interactive={true}
                            label={projectName}
                            kmzGeoJson={intelligence?.kmzAsset?.geoJson ?? null}
                            criticalPois={map2DPois}
                            activeRoutePolyline={selectedPoi?.routePolyline ?? null}
                            selectedPoiId={selectedPoiId}
                            onSelectPoi={handleSelectPoi}
                            autoFitBounds={true}
                            heightPx={440}
                            className="border-0"
                        />
                    )}
                </div>

                {/* Cinta inferior mono tabular-nums (UTM SIRGAS · Cota m.s.n.m. · Ruta activa · DS 594 · Offline) */}
                <div className="px-fib-13 py-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between gap-fib-13 flex-wrap text-[12px] font-mono tabular-nums">
                    <div className="flex items-center gap-fib-13 flex-wrap min-w-0">
                        <div className="inline-flex items-center gap-1 min-w-0">
                            <span className="text-[#0F172A] dark:text-[#F3F4F6] select-text truncate">
                                {utmDisplay ||
                                    t(
                                        'b2b_location.no_coordinates',
                                        '[Información técnica no declarada en ficha]'
                                    )}
                            </span>
                            {utmDisplay && <CopyButton value={utmDisplay} />}
                        </div>

                        <span className="inline-flex items-center gap-1 text-[#475569] dark:text-[#8A93A6]">
                            <span className="material-symbols-outlined text-[15px]">altitude</span>
                            {typeof elevationM === 'number' && Number.isFinite(elevationM)
                                ? `${Math.round(elevationM)} ${t('b2b_location.elevation_unit', 'm.s.n.m.')}`
                                : '-- m.s.n.m.'}
                        </span>

                        {intelligence?.weather &&
                            typeof intelligence.weather.temperatureC === 'number' &&
                            Number.isFinite(intelligence.weather.temperatureC) && (() => {
                                const w = intelligence.weather!;
                                const isWeatherAlert =
                                    w.freezingAlert || w.highWindAlert || w.stormAlert;
                                const weatherAlertCode = w.stormAlert
                                    ? t('b2b_location.weather_storm_alert', 'TORMENTA')
                                    : w.freezingAlert
                                      ? t('b2b_location.weather_freezing_alert', 'HELADA')
                                      : w.highWindAlert
                                        ? t('b2b_location.weather_high_wind_alert', 'VIENTO >=50')
                                        : '';
                                return (
                                    <span
                                        aria-label={t(
                                            'b2b_location.weather_aria',
                                            'Condición meteorológica en faena'
                                        )}
                                        title={w.conditionText || undefined}
                                        className={`inline-flex items-center gap-1 ${
                                            isWeatherAlert
                                                ? 'font-bold text-[#C68346]'
                                                : 'text-[#475569] dark:text-[#8A93A6]'
                                        }`}
                                    >
                                        <span className="material-symbols-outlined text-[15px]">
                                            device_thermostat
                                        </span>
                                        {`${Math.round(w.temperatureC!)}°C`}
                                        {typeof w.windKph === 'number' &&
                                        Number.isFinite(w.windKph)
                                            ? ` · ${Math.round(w.windKph)} km/h`
                                            : ''}
                                        {isWeatherAlert && weatherAlertCode
                                            ? ` · ${weatherAlertCode}`
                                            : ''}
                                    </span>
                                );
                            })()}

                        {selectedPoi && (
                            <span className="inline-flex items-center gap-1 text-[#00AEEF] font-bold">
                                <span className="material-symbols-outlined text-[15px]">
                                    directions
                                </span>
                                {formatDistanceMin(selectedPoi.distanceKm, selectedPoi.durationMin)}
                            </span>
                        )}

                        {envSnapshot?.solarWindow && (
                            <span className="inline-flex items-center gap-1 text-[#475569] dark:text-[#8A93A6]">
                                <span className="material-symbols-outlined text-[15px]">wb_sunny</span>
                                {envSnapshot.solarWindow.sunriseLocal}–
                                {envSnapshot.solarWindow.sunsetLocal}
                            </span>
                        )}
                    </div>

                    <div className="flex items-center gap-fib-13 shrink-0">
                        {envSnapshot?.operationalGates?.some(
                            (g) => g.code === 'CRANE_LIFT' && g.status === 'NO_GO'
                        ) && (
                            <span className="inline-flex items-center gap-1 font-bold uppercase text-[#C68346]">
                                <span className="material-symbols-outlined text-[15px]">
                                    warning
                                </span>
                                {t('b2b_location.crane_nogo_badge', 'IZAJE NO-GO')}
                            </span>
                        )}

                        {envSnapshot?.seismicEvents?.some(
                            (ev) => ev.postSeismicChecklistRequired
                        ) && (
                            <span className="inline-flex items-center gap-1 font-bold uppercase text-[#C68346]">
                                <span className="material-symbols-outlined text-[15px]">
                                    sensors
                                </span>
                                {t('b2b_location.post_seismic_badge', 'POST-SISMO')}
                            </span>
                        )}

                        {hipobariaActive && (
                            <span className="inline-flex items-center gap-1 font-bold uppercase text-[#C68346]">
                                <span className="material-symbols-outlined text-[15px]">
                                    warning
                                </span>
                                {t('b2b_location.hipobaria_alert', 'DS 594 HIPOBARIA')}
                            </span>
                        )}

                        {isFromOfflineCache && (
                            <span className="inline-flex items-center gap-1 uppercase text-[#C68346]">
                                <span className="material-symbols-outlined text-[15px]">
                                    cloud_off
                                </span>
                                {t('b2b_location.offline_cache_label', 'CACHÉ OFFLINE')}
                            </span>
                        )}
                    </div>
                </div>
            </div>

            {/* ── ÁREA MENOR (38.2%): CONMUTADOR ICON-FIRST (PUNTOS CRÍTICOS | CLIMA/AUDITORÍA | SISMOLOGÍA) ── */}
            <div className="min-w-0 flex flex-col border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] rounded-none shadow-none">
                <div className="px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between gap-fib-8">
                    <div className="flex items-center gap-fib-8">
                        <button
                            type="button"
                            onClick={() => setPanelSubView('POIS')}
                            aria-label={t('b2b_location.tab_pois_aria', 'Puntos críticos y emergencias')}
                            title={t('b2b_location.tab_pois_aria', 'Puntos críticos y emergencias')}
                            aria-pressed={panelSubView === 'POIS'}
                            className={`${FLAT_ICON_BTN_CLASS} ${
                                panelSubView === 'POIS'
                                    ? 'text-[#C68346] border-b-2 border-[#C68346]'
                                    : ''
                            }`}
                        >
                            <span className="material-symbols-outlined text-[19px]">
                                local_hospital
                            </span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setPanelSubView('CLIMATE')}
                            aria-label={t(
                                'b2b_location.tab_climate_aria',
                                'Clima, compuertas DS 132 y caja negra histórica'
                            )}
                            title={t(
                                'b2b_location.tab_climate_aria',
                                'Clima, compuertas DS 132 y caja negra histórica'
                            )}
                            aria-pressed={panelSubView === 'CLIMATE'}
                            className={`${FLAT_ICON_BTN_CLASS} ${
                                panelSubView === 'CLIMATE'
                                    ? 'text-[#C68346] border-b-2 border-[#C68346]'
                                    : ''
                            }`}
                        >
                            <span className="material-symbols-outlined text-[19px]">air</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setPanelSubView('SEISMIC')}
                            aria-label={t(
                                'b2b_location.tab_seismic_aria',
                                'Sismología y protocolo post-sismo'
                            )}
                            title={t(
                                'b2b_location.tab_seismic_aria',
                                'Sismología y protocolo post-sismo'
                            )}
                            aria-pressed={panelSubView === 'SEISMIC'}
                            className={`${FLAT_ICON_BTN_CLASS} ${
                                panelSubView === 'SEISMIC'
                                    ? 'text-[#C68346] border-b-2 border-[#C68346]'
                                    : ''
                            }`}
                        >
                            <span className="material-symbols-outlined text-[19px]">sensors</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setPanelSubView('FUEL')}
                            aria-label={t(
                                'b2b_location.tab_fuel_aria',
                                'Reporte de precios de combustibles'
                            )}
                            title={t(
                                'b2b_location.tab_fuel_aria',
                                'Reporte de precios de combustibles'
                            )}
                            aria-pressed={panelSubView === 'FUEL'}
                            className={`${FLAT_ICON_BTN_CLASS} ${
                                panelSubView === 'FUEL'
                                    ? 'text-[#C68346] border-b-2 border-[#C68346]'
                                    : ''
                            }`}
                        >
                            <span className="material-symbols-outlined text-[19px]">
                                local_gas_station
                            </span>
                        </button>
                    </div>
                    <span className="text-[11px] font-mono tabular-nums text-[#475569] dark:text-[#8A93A6]">
                        {panelSubView === 'POIS'
                            ? criticalPois.length
                            : panelSubView === 'SEISMIC'
                              ? envSnapshot?.seismicEvents?.length ?? 0
                              : panelSubView === 'FUEL'
                                ? 'CNE'
                                : envSnapshot?.dailyForecast7d?.length ?? 0}
                    </span>
                </div>

                {panelSubView === 'FUEL' ? (
                    <FaenaFuelPricesPanel
                        projectId={projectId}
                        projectName={projectName}
                        accountId={accountId}
                        utmFormatted={utmDisplay}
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
                        onRefreshSnapshot={() => void loadEnvironmental(true)}
                    />
                ) : (
                    <>
                        {/* Grupo 1: EMERGENCIAS Y AUTORIDAD */}
                        <div className="px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between">
                            <span className="text-microcopy font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                {t('b2b_location.group_emergency', 'EMERGENCIAS Y AUTORIDAD')}
                            </span>
                            <span className="text-[11px] font-mono tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                {emergencyPois.length}
                            </span>
                        </div>
                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                            {emergencyPois.length > 0 ? (
                                emergencyPois.map(renderPoiRow)
                            ) : (
                                <div className="px-fib-13 py-fib-13 text-data-dense font-mono text-[#94A3B8] dark:text-[#5A6072]">
                                    {t('b2b_location.no_pois', '[Pendiente de registro]')}
                                </div>
                            )}
                        </div>

                        {/* Grupo 2: LOGÍSTICA Y OPERACIÓN */}
                        <div className="px-fib-13 py-fib-8 border-y border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between">
                            <span className="text-microcopy font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                {t('b2b_location.group_logistics', 'LOGÍSTICA Y OPERACIÓN')}
                            </span>
                            <span className="text-[11px] font-mono tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                {logisticsPois.length}
                            </span>
                        </div>
                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                            {logisticsPois.length > 0 ? (
                                logisticsPois.map(renderPoiRow)
                            ) : (
                                <div className="px-fib-13 py-fib-13 text-data-dense font-mono text-[#94A3B8] dark:text-[#5A6072]">
                                    {t('b2b_location.no_pois', '[Pendiente de registro]')}
                                </div>
                            )}
                        </div>
                    </>
                )}
            </div>
        </div>
    );
};

export default FaenaLocationTab;
