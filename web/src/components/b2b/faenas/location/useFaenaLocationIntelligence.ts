import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import type {
    KmzGeometrySummary,
    ProjectLocationPrecision,
    SiteEnvironmentalOperationsSnapshot,
    SiteGeoIntelligence,
} from '../../../../contracts/mining-projects.contracts';
import type { CanonicalGeoFix } from '../../../../contracts/geo.contracts';
import { b2bProjectsService } from '../../../../services/b2bProjectsService';
import {
    buildCanonicalGeoFix,
    parseChileanUtmString,
    utmToWgs84WithDatum,
    wgs84ToUtm,
    type ChileanGeodeticDatum,
} from '../../../../core/geo/wgs84UtmProjection';
import {
    loadSiteLocationCache,
    saveSiteLocationCache,
} from '../../../../core/geo/siteLocationOfflineCache';
import { downloadDs132EmergencyCardPdf } from '../../../../core/geo/emergencyCardPdfGenerator';
import type { AdminStepUpOtpConfirmResult } from '../../AdminStepUpOtpModal';
import {
    buildLocalFallbackIntelligence,
    inferDefaultZoneFromRegion,
    type LocationEditMode,
    type PendingLocationPayload,
} from './locationHelpers';

export interface UseFaenaLocationIntelligenceParams {
    t: TFunction;
    projectId: string;
    projectName: string;
    accountId: string;
    coordinates: { lat: number; lng: number } | null;
    utmCoordinate: string | null;
    region: string | null;
    commune: string | null;
    locationPrecision: ProjectLocationPrecision | null;
    hasExactLocation: boolean | null;
    readOnly: boolean;
    onRequestRefreshProject?: () => Promise<void> | void;
    onReprocessCas?: () => Promise<void> | void;
}

export function useFaenaLocationIntelligence(params: UseFaenaLocationIntelligenceParams) {
    const {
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
    } = params;

    const kmzInputRef = useRef<HTMLInputElement | null>(null);
    const [lastUploadedKmz, setLastUploadedKmz] = useState<KmzGeometrySummary | null>(null);
    const [intelligence, setIntelligence] = useState<SiteGeoIntelligence | null>(null);
    const [envSnapshot, setEnvSnapshot] = useState<SiteEnvironmentalOperationsSnapshot | null>(
        null
    );
    const [envLoading, setEnvLoading] = useState(false);
    const [fuelRefreshSignal, setFuelRefreshSignal] = useState(0);
    const [mapRefreshSignal, setMapRefreshSignal] = useState(0);
    const [isFromOfflineCache, setIsFromOfflineCache] = useState(false);
    const [loading, setLoading] = useState(true);
    const [uploadingKmz, setUploadingKmz] = useState(false);
    const [exportingKmz, setExportingKmz] = useState(false);
    const [exportingPdf, setExportingPdf] = useState(false);
    const [reprocessingCas, setReprocessingCas] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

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
        if (
            !effectivePrecision ||
            effectivePrecision === 'COMMUNE_CENTROID' ||
            effectivePrecision === 'NONE'
        ) {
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

    useEffect(() => {
        if (hasExactCoordinates) {
            void loadEnvironmental(false);
        } else {
            setEnvSnapshot(null);
        }
    }, [hasExactCoordinates, loadEnvironmental]);

    const openCoordinateModal = useCallback(() => {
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
            setEastingInput('');
            setNorthingInput('');
            setZoneInput(inferDefaultZoneFromRegion(region));
            setHemisphereInput('S');
            setDatumInput('SIRGAS_CHILE');
            setLatInput('');
            setLngInput('');
        }
        setCoordModalOpen(true);
    }, [canonicalFix, hasExactCoordinates, readOnly, region]);

    const handleUtmPasteChange = useCallback(
        (rawVal: string) => {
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
        },
        [region]
    );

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

    const handleSubmitCoordinateForm = useCallback(
        (e: React.FormEvent) => {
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

            setPendingLocationPayload({ mode: 'WGS84', lat, lng });
            setStepUpOpen(true);
        },
        [coordMode, datumInput, eastingInput, hemisphereInput, latInput, lngInput, northingInput, t, zoneInput]
    );

    const handleLocationStepUpConfirmed = useCallback(
        async (res: AdminStepUpOtpConfirmResult) => {
            if (!pendingLocationPayload) return;
            setSavingLocation(true);
            setErrorMessage(null);
            try {
                const result = await b2bProjectsService.updateProjectLocation(
                    projectId,
                    {
                        ...pendingLocationPayload,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    },
                    accountId
                );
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
        },
        [
            accountId,
            loadEnvironmental,
            loadIntelligence,
            onRequestRefreshProject,
            pendingLocationPayload,
            projectId,
            t,
        ]
    );

    const handleKmzFileChange = useCallback(
        async (e: React.ChangeEvent<HTMLInputElement>) => {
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
                    void saveSiteLocationCache(accountId, projectId, res.intelligence).catch(
                        () => {}
                    );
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
                        : t(
                              'b2b_location.kmz_upload_err',
                              'No se pudo procesar el archivo KMZ/KML.'
                          )
                );
            } finally {
                setUploadingKmz(false);
            }
        },
        [accountId, loadEnvironmental, loadIntelligence, onRequestRefreshProject, projectId, readOnly, t]
    );

    const handleExportKmz = useCallback(async () => {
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
    }, [accountId, hasExactCoordinates, projectId, projectName, t]);

    const handleExportEmergencyPdf = useCallback(async () => {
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
    }, [hasExactCoordinates, intelligence, projectName, t]);

    const handleRefreshAll = useCallback(async () => {
        await loadIntelligence(true);
        setMapRefreshSignal((n) => n + 1);
        if (hasExactCoordinates) {
            void loadEnvironmental(true);
            setFuelRefreshSignal((n) => n + 1);
        }
    }, [hasExactCoordinates, loadEnvironmental, loadIntelligence]);

    const handleTriggerReprocess = useCallback(async () => {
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
    }, [loadIntelligence, onReprocessCas, readOnly, t]);

    return {
        kmzInputRef,
        lastUploadedKmz,
        intelligence,
        envSnapshot,
        envLoading,
        fuelRefreshSignal,
        mapRefreshSignal,
        isFromOfflineCache,
        loading,
        uploadingKmz,
        exportingKmz,
        exportingPdf,
        reprocessingCas,
        errorMessage,
        setErrorMessage,
        coordModalOpen,
        setCoordModalOpen,
        coordMode,
        setCoordMode,
        utmPasteText,
        eastingInput,
        setEastingInput,
        northingInput,
        setNorthingInput,
        zoneInput,
        setZoneInput,
        hemisphereInput,
        setHemisphereInput,
        datumInput,
        setDatumInput,
        latInput,
        setLatInput,
        lngInput,
        setLngInput,
        coordFormError,
        setCoordFormError,
        stepUpOpen,
        setStepUpOpen,
        pendingLocationPayload,
        setPendingLocationPayload,
        savingLocation,
        rawCoordinates,
        canonicalFix,
        hasExactCoordinates,
        loadIntelligence,
        openCoordinateModal,
        handleUtmPasteChange,
        liveCoordPreview,
        handleSubmitCoordinateForm,
        handleLocationStepUpConfirmed,
        handleKmzFileChange,
        handleExportKmz,
        handleExportEmergencyPdf,
        handleRefreshAll,
        handleTriggerReprocess,
    };
}
