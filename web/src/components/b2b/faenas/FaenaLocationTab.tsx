import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
    ComplianceAlert,
    CriticalPoiItem,
    PillarFinding,
    ProjectLocationPrecision,
} from '../../../contracts/mining-projects.contracts';
import { SovereignGeoMapLazy } from '../../geo/SovereignGeoMapLazy';
import { SitePhotorealistic3DStageLazy } from '../../geo/SitePhotorealistic3DStageLazy';
import { M3LinearProgress } from '../../common/M3LinearProgress';
import AdminStepUpOtpModal from '../AdminStepUpOtpModal';
import {
    FaenaEnvironmentalPanel,
    type LocationPanelSubView,
} from './FaenaEnvironmentalPanel';
import { FaenaFuelPricesPanel } from './FaenaFuelPricesPanel';
import { formatCasTelemetry } from './faenasFormTypes';
import {
    EMERGENCY_CATEGORIES,
    EMERGENCY_ORDER,
    evaluatePoiException,
    FLAT_ICON_BTN_CLASS,
    LOGISTICS_ORDER,
    type MapBasemapOption,
    type RailSubmenu,
    type StageViewMode,
} from './location/locationHelpers';
import {
    LocationEmergencyStrip,
    LocationFindingsStrip,
    LocationPoiRow,
    type LocationExceptionItem,
} from './location/LocationEmergencyPanels';
import { LocationPendingState } from './location/LocationPendingState';
import { LocationViewerRail } from './location/LocationViewerRail';
import { LocationGisHudBar } from './location/LocationGisHudBar';
import { LocationBottomRibbon } from './location/LocationBottomRibbon';
import { LocationCoordModal } from './location/LocationCoordModal';
import { useFaenaLocationIntelligence } from './location/useFaenaLocationIntelligence';
import { useFaenaGisTools } from './location/useFaenaGisTools';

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
    const { t } = useTranslation();
    const effectiveCanEditOperationalGis =
        typeof canEditOperationalGis === 'boolean' ? canEditOperationalGis : !readOnly;
    const viewerContainerRef = useRef<HTMLDivElement | null>(null);

    const [viewMode, setViewMode] = useState<StageViewMode>('2D');
    const [basemapId, setBasemapId] = useState<MapBasemapOption>('google-hybrid');
    const [showUtmGrid, setShowUtmGrid] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [fullscreenHeightPx, setFullscreenHeightPx] = useState<number>(() =>
        typeof window !== 'undefined' ? Math.max(500, window.innerHeight) : 720
    );
    const [openRailMenu, setOpenRailMenu] = useState<RailSubmenu>('NONE');
    const [panelSubView, setPanelSubView] = useState<LocationPanelSubView>('POIS');
    const [selectedPoiId, setSelectedPoiId] = useState<string | null>(null);

    const loc = useFaenaLocationIntelligence({
        t,
        projectId,
        projectName,
        accountId,
        coordinates,
        utmCoordinate,
        region,
        commune,
        locationPrecision,
        hasExactLocation,
        readOnly,
        onRequestRefreshProject,
        onReprocessCas,
    });

    const gis = useFaenaGisTools({
        t,
        projectId,
        accountId,
        hasExactCoordinates: loc.hasExactCoordinates,
        viewMode,
        effectiveCanEditOperationalGis,
        setErrorMessage: loc.setErrorMessage,
        setOpenRailMenu,
    });

    const { loadIntelligence } = loc;
    useEffect(() => {
        setSelectedPoiId(null);
        void loadIntelligence(false);
    }, [loadIntelligence]);

    useEffect(() => {
        if (!loc.hasExactCoordinates && viewMode === '3D') {
            setViewMode('2D');
        }
    }, [loc.hasExactCoordinates, viewMode]);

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
                void el.requestFullscreen().catch(() => {});
            }
        } else {
            if (typeof document !== 'undefined' && document.fullscreenElement === el) {
                void document.exitFullscreen().catch(() => {});
            }
            setIsFullscreen(false);
        }
    }, [isFullscreen]);

    const criticalPois = useMemo<CriticalPoiItem[]>(
        () => (loc.hasExactCoordinates ? loc.intelligence?.criticalPois || [] : []),
        [loc.hasExactCoordinates, loc.intelligence?.criticalPois]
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

    const allPoisOrdered = useMemo(
        () => [...emergencyPois, ...logisticsPois],
        [emergencyPois, logisticsPois]
    );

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

    const externalGoogleMapsUrl = useMemo(() => {
        if (!loc.hasExactCoordinates || !loc.rawCoordinates) return null;
        if (selectedPoi?.googleMapsDirectionsUrl) {
            return selectedPoi.googleMapsDirectionsUrl;
        }
        return `https://www.google.com/maps/search/?api=1&query=${loc.rawCoordinates.lat.toFixed(
            6
        )},${loc.rawCoordinates.lng.toFixed(6)}`;
    }, [loc.hasExactCoordinates, loc.rawCoordinates, selectedPoi?.googleMapsDirectionsUrl]);

    const utmDisplay = loc.hasExactCoordinates
        ? loc.canonicalFix?.utm.formatted || loc.intelligence?.utmFormatted || utmCoordinate || ''
        : '';
    const wgsDisplay =
        loc.hasExactCoordinates && loc.canonicalFix
            ? `${loc.canonicalFix.lat.toFixed(6)}, ${loc.canonicalFix.lng.toFixed(6)}`
            : '';
    const elevationM = loc.hasExactCoordinates ? loc.intelligence?.elevationM ?? null : null;
    const hipobariaActive = Boolean(
        loc.hasExactCoordinates &&
            (loc.intelligence?.hipobariaDs594Active ||
                (typeof elevationM === 'number' && elevationM >= 3000))
    );
    const liveWeather = loc.hasExactCoordinates ? loc.envSnapshot?.currentWeather ?? null : null;
    const activeGateExceptions = useMemo(
        () =>
            loc.hasExactCoordinates
                ? (loc.envSnapshot?.operationalGates || []).filter(
                      (g) => g.status === 'NO_GO' || g.status === 'ATTENTION'
                  )
                : [],
        [loc.envSnapshot?.operationalGates, loc.hasExactCoordinates]
    );
    const communeDisplay = (commune || loc.intelligence?.commune || '').trim();
    const activeKmzAsset = loc.intelligence?.kmzAsset ?? loc.lastUploadedKmz;
    const kmzSizeTelemetry = useMemo(() => {
        if (!activeKmzAsset) return null;
        return formatCasTelemetry(
            activeKmzAsset.originalBytes,
            activeKmzAsset.optimizedBytes,
            activeKmzAsset.savingsPct
        );
    }, [activeKmzAsset]);

    const locationExceptions = useMemo<LocationExceptionItem[]>(() => {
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

    const isBusy =
        loc.loading ||
        loc.uploadingKmz ||
        loc.exportingKmz ||
        loc.exportingPdf ||
        loc.savingLocation ||
        loc.reprocessingCas;

    return (
        <div className="w-full flex flex-col lg:flex-row select-none font-sans rounded-none shadow-none bg-[#FFFFFF] dark:bg-[#000000]">
            {!readOnly && (
                <input
                    ref={loc.kmzInputRef}
                    type="file"
                    accept=".kmz,.kml,application/vnd.google-earth.kmz,application/vnd.google-earth.kml+xml"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={loc.handleKmzFileChange}
                    className="hidden"
                />
            )}

            {!loc.hasExactCoordinates ? (
                <LocationPendingState
                    isBusy={isBusy}
                    errorMessage={loc.errorMessage}
                    communeDisplay={communeDisplay}
                    readOnly={readOnly}
                    hasDocuments={hasDocuments}
                    hasReprocessHandler={Boolean(onReprocessCas)}
                    savingLocation={loc.savingLocation}
                    uploadingKmz={loc.uploadingKmz}
                    locationExceptions={locationExceptions}
                    focusedFindingId={focusedFindingId}
                    activeKmzAsset={activeKmzAsset}
                    kmzSizeTelemetry={kmzSizeTelemetry}
                    onOpenCoordinateModal={loc.openCoordinateModal}
                    onClickUploadKmz={() => loc.kmzInputRef.current?.click()}
                    onTriggerReprocess={() => void loc.handleTriggerReprocess()}
                />
            ) : (
                <>
                    <div className="w-full lg:w-[61.8%] min-w-0 flex flex-col bg-[#FFFFFF] dark:bg-[#000000]">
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
                                            onClick={loc.openCoordinateModal}
                                            disabled={loc.savingLocation}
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
                                            onClick={() => loc.kmzInputRef.current?.click()}
                                            disabled={loc.uploadingKmz}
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
                                    onClick={() => void loc.handleExportKmz()}
                                    disabled={loc.exportingKmz}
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
                                    onClick={() => void loc.handleExportEmergencyPdf()}
                                    disabled={loc.exportingPdf || !loc.intelligence}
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
                                    onClick={() => void loc.handleRefreshAll()}
                                    disabled={loc.loading || loc.envLoading}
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

                        {(isBusy || loc.envLoading) && (
                            <M3LinearProgress
                                indeterminate
                                ariaLabel={t(
                                    'b2b_location.loading_intelligence',
                                    'ACTUALIZANDO UBICACIÓN'
                                )}
                            />
                        )}

                        {loc.errorMessage && (
                            <div className="px-fib-13 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6] flex items-center gap-fib-8">
                                <span className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0">
                                    warning
                                </span>
                                <span className="truncate">{loc.errorMessage}</span>
                            </div>
                        )}

                        <LocationFindingsStrip
                            locationExceptions={locationExceptions}
                            focusedFindingId={focusedFindingId}
                        />

                        <div
                            ref={viewerContainerRef}
                            className={
                                isFullscreen
                                    ? 'fixed inset-0 z-[180] bg-[#FFFFFF] dark:bg-[#000000] flex flex-col'
                                    : 'relative w-full'
                            }
                        >
                            <LocationViewerRail
                                activeTool={gis.activeTool}
                                openRailMenu={openRailMenu}
                                setOpenRailMenu={setOpenRailMenu}
                                effectiveCanEditOperationalGis={effectiveCanEditOperationalGis}
                                basemapId={basemapId}
                                setBasemapId={setBasemapId}
                                showUtmGrid={showUtmGrid}
                                setShowUtmGrid={setShowUtmGrid}
                                isFullscreen={isFullscreen}
                                onActivateTool={gis.handleActivateTool}
                                onToggleFullscreen={handleToggleFullscreen}
                            />

                            {viewMode === '3D' && loc.rawCoordinates ? (
                                <SitePhotorealistic3DStageLazy
                                    coordinates={loc.rawCoordinates}
                                    elevationM={elevationM}
                                    projectName={projectName}
                                    accountId={accountId}
                                    kmzGeoJson={loc.intelligence?.kmzAsset?.geoJson ?? null}
                                    criticalPois={criticalPois}
                                    activeRoutePolyline={
                                        gis.activeTool === 'ROAD_ROUTE'
                                            ? gis.routeResult?.encodedPolyline ?? null
                                            : gis.selectedGisFeature?.encodedPolyline ??
                                              selectedPoi?.routePolyline ??
                                              null
                                    }
                                    selectedPoiId={selectedPoiId}
                                    onSelectPoi={handleSelectPoi}
                                    onFallbackTo2D={() => setViewMode('2D')}
                                    retrySignal={loc.mapRefreshSignal}
                                    heightPx={isFullscreen ? fullscreenHeightPx : 500}
                                    className="border-0"
                                    focusRequest={gis.focusRequest3D}
                                    activeTool={gis.activeTool}
                                    draftVertices={gis.draftVertices}
                                    draftBlastRadiusM={gis.draftBlastRadiusM}
                                    gisFeatures={gis.gisOverlays}
                                    onTerrainClick={gis.handleTerrainVertexClick}
                                    onTerrainSamplesReady={gis.handleTerrainSamplesReady}
                                    bannerOffsetLeftPx={64}
                                />
                            ) : (
                                <SovereignGeoMapLazy
                                    fix={loc.canonicalFix}
                                    interactive={true}
                                    embedBare={true}
                                    basemapId={basemapId}
                                    label={projectName}
                                    kmzGeoJson={loc.intelligence?.kmzAsset?.geoJson ?? null}
                                    criticalPois={map2DPois}
                                    activeRoutePolyline={
                                        gis.activeTool === 'ROAD_ROUTE'
                                            ? gis.routeResult?.encodedPolyline ?? null
                                            : gis.selectedGisFeature?.encodedPolyline ??
                                              selectedPoi?.routePolyline ??
                                              null
                                    }
                                    selectedPoiId={selectedPoiId}
                                    onSelectPoi={handleSelectPoi}
                                    autoFitBounds={true}
                                    retrySignal={loc.mapRefreshSignal}
                                    heightPx={isFullscreen ? fullscreenHeightPx : 500}
                                    className="border-0"
                                    showUtmGrid={showUtmGrid}
                                    activeTool={gis.activeTool}
                                    draftVertices={gis.draftVertices}
                                    draftBlastRadiusM={gis.draftBlastRadiusM}
                                    gisFeatures={gis.gisOverlays}
                                    selectedGisFeatureId={gis.selectedGisFeatureId}
                                    onSelectGisFeature={gis.handleSelectGisFeature}
                                    onMapClick={gis.handleMapVertexClick}
                                    bannerOffsetLeftPx={64}
                                />
                            )}
                        </div>

                        <LocationGisHudBar
                            activeTool={gis.activeTool}
                            selectedGisFeature={gis.selectedGisFeature}
                            hudHasAlert={gis.hudHasAlert}
                            hudSummaryText={gis.hudSummaryText}
                            routeLoading={gis.routeLoading}
                            elevationLoading={gis.elevationLoading}
                            savingGis={gis.savingGis}
                            draftVertices={gis.draftVertices}
                            draftBlastRadiusM={gis.draftBlastRadiusM}
                            setDraftBlastRadiusM={gis.setDraftBlastRadiusM}
                            draftCollisionsCount={gis.draftCollisionsCount}
                            selectedFeatureCollisionsCount={gis.selectedFeatureCollisionsCount}
                            draftWaypointCategory={gis.draftWaypointCategory}
                            setDraftWaypointCategory={gis.setDraftWaypointCategory}
                            elevationSamples={gis.elevationSamples}
                            showProfileChart={gis.showProfileChart}
                            setShowProfileChart={gis.setShowProfileChart}
                            effectiveCanEditOperationalGis={effectiveCanEditOperationalGis}
                            canSaveDraft={gis.canSaveDraft}
                            showSaveDraftForm={gis.showSaveDraftForm}
                            setShowSaveDraftForm={gis.setShowSaveDraftForm}
                            draftName={gis.draftName}
                            setDraftName={gis.setDraftName}
                            onUndoVertex={gis.handleUndoVertex}
                            onCopyHudMetrics={gis.handleCopyHudMetrics}
                            onSubmitSaveDraft={gis.handleSubmitSaveDraft}
                            onRequestDeleteSelectedGis={gis.handleRequestDeleteSelectedGis}
                            onClearToolAndSelection={gis.handleClearToolAndSelection}
                        />

                        <LocationBottomRibbon
                            utmDisplay={utmDisplay}
                            wgsDisplay={wgsDisplay}
                            elevationM={elevationM}
                            hipobariaActive={hipobariaActive}
                            envSnapshot={loc.envSnapshot}
                            liveWeather={liveWeather}
                            selectedPoi={selectedPoi}
                            activeGateExceptions={activeGateExceptions}
                            isFromOfflineCache={loc.isFromOfflineCache}
                            activeKmzAsset={activeKmzAsset}
                            kmzSizeTelemetry={kmzSizeTelemetry}
                            gisFeatures={gis.gisFeatures}
                            selectedGisFeatureId={gis.selectedGisFeatureId}
                            onSelectGisFeature={gis.handleSelectGisFeature}
                        />
                    </div>

                    <aside className="w-full lg:w-[38.2%] min-w-0 flex flex-col border-t lg:border-t-0 lg:border-l border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D]">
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
                                hasExactLocation={loc.hasExactCoordinates}
                                isApproxLocation={!loc.hasExactCoordinates}
                                refreshSignal={loc.fuelRefreshSignal}
                            />
                        ) : panelSubView !== 'POIS' ? (
                            <FaenaEnvironmentalPanel
                                projectId={projectId}
                                projectName={projectName}
                                accountId={accountId}
                                utmFormatted={utmDisplay}
                                subView={panelSubView}
                                snapshot={loc.envSnapshot}
                                loading={loc.envLoading}
                            />
                        ) : (
                            <>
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

                                <LocationEmergencyStrip />

                                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                    {allPoisOrdered.length > 0 ? (
                                        allPoisOrdered.map((poi) => (
                                            <LocationPoiRow
                                                key={poi.id}
                                                poi={poi}
                                                isSelected={selectedPoiId === poi.id}
                                                onSelect={handleSelectPoi}
                                            />
                                        ))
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

            <LocationCoordModal
                open={loc.coordModalOpen}
                savingLocation={loc.savingLocation}
                coordMode={loc.coordMode}
                setCoordMode={loc.setCoordMode}
                utmPasteText={loc.utmPasteText}
                onUtmPasteChange={loc.handleUtmPasteChange}
                eastingInput={loc.eastingInput}
                setEastingInput={loc.setEastingInput}
                northingInput={loc.northingInput}
                setNorthingInput={loc.setNorthingInput}
                zoneInput={loc.zoneInput}
                setZoneInput={loc.setZoneInput}
                hemisphereInput={loc.hemisphereInput}
                setHemisphereInput={loc.setHemisphereInput}
                datumInput={loc.datumInput}
                setDatumInput={loc.setDatumInput}
                latInput={loc.latInput}
                setLatInput={loc.setLatInput}
                lngInput={loc.lngInput}
                setLngInput={loc.setLngInput}
                liveCoordPreview={loc.liveCoordPreview}
                coordFormError={loc.coordFormError}
                onClearError={() => loc.setCoordFormError(null)}
                onClose={() => loc.setCoordModalOpen(false)}
                onSubmit={loc.handleSubmitCoordinateForm}
            />

            <AdminStepUpOtpModal
                open={loc.stepUpOpen}
                accountId={accountId}
                actionType="PROJECT_UPDATE"
                payloadForHash={loc.pendingLocationPayload}
                title={t(
                    'b2b_location.stepup_location_title',
                    'ACTUALIZAR UBICACIÓN DE LA FAENA'
                )}
                loading={loc.savingLocation}
                onConfirmed={loc.handleLocationStepUpConfirmed}
                onCancel={() => {
                    if (!loc.savingLocation) {
                        loc.setStepUpOpen(false);
                        loc.setPendingLocationPayload(null);
                    }
                }}
            />

            <AdminStepUpOtpModal
                open={Boolean(gis.gisStepUp)}
                accountId={accountId}
                actionType="GIS_FEATURE_CRITICAL"
                payloadForHash={gis.gisStepUp?.payloadForHash ?? {}}
                title={
                    gis.gisStepUp?.title ||
                    t('b2b_location.tool_save_critical_title', 'GUARDAR CAPA CRÍTICA DS 132')
                }
                loading={gis.savingGis}
                onConfirmed={async (res) => {
                    if (gis.gisStepUp) {
                        await gis.gisStepUp.execute(res);
                    }
                }}
                onCancel={() => {
                    if (!gis.savingGis) {
                        gis.setGisStepUp(null);
                    }
                }}
            />
        </div>
    );
};

export default FaenaLocationTab;
