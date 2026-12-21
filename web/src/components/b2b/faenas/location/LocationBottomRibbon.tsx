import React from 'react';
import { useTranslation } from 'react-i18next';
import {
    isCriticalSiteGisFeature,
    type CriticalPoiItem,
    type KmzGeometrySummary,
    type OperationalGateEvaluation,
    type SiteEnvironmentalOperationsSnapshot,
    type SiteGisFeature,
} from '../../../../contracts/mining-projects.contracts';
import { CopyButton } from '../../../common/CopyButton';
import { LocationKmzTelemetryLine } from './LocationEmergencyPanels';
import {
    formatDistanceMin,
    formatFeatureShortMetric,
    getGateShortLabel,
    renderGisKindIcon,
} from './locationHelpers';

export interface LocationBottomRibbonProps {
    utmDisplay: string;
    wgsDisplay: string;
    elevationM: number | null;
    hipobariaActive: boolean;
    envSnapshot: SiteEnvironmentalOperationsSnapshot | null;
    liveWeather: SiteEnvironmentalOperationsSnapshot['currentWeather'] | null;
    selectedPoi: CriticalPoiItem | null;
    activeGateExceptions: OperationalGateEvaluation[];
    isFromOfflineCache: boolean;
    activeKmzAsset: KmzGeometrySummary | null | undefined;
    kmzSizeTelemetry: string | null;
    gisFeatures: SiteGisFeature[];
    selectedGisFeatureId: string | null;
    onSelectGisFeature: (featureId: string) => void;
}

export const LocationBottomRibbon: React.FC<LocationBottomRibbonProps> = ({
    utmDisplay,
    wgsDisplay,
    elevationM,
    hipobariaActive,
    envSnapshot,
    liveWeather,
    selectedPoi,
    activeGateExceptions,
    isFromOfflineCache,
    activeKmzAsset,
    kmzSizeTelemetry,
    gisFeatures,
    selectedGisFeatureId,
    onSelectGisFeature,
}) => {
    const { t } = useTranslation();

    const showWeatherRow = Boolean(
        liveWeather ||
            envSnapshot?.solarWindow ||
            selectedPoi ||
            activeGateExceptions.length > 0 ||
            envSnapshot?.seismicEvents?.some((ev) => ev.postSeismicChecklistRequired) ||
            isFromOfflineCache
    );

    return (
        <>
            <div className="border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] divide-y divide-[#E2E8F0] dark:divide-[#12151C] font-mono tabular-nums">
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
                            hipobariaActive ? 'border-l-[3px] border-l-[#C68346] pl-fib-8' : ''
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
                            {typeof elevationM === 'number' && Number.isFinite(elevationM)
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

                {showWeatherRow && (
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
                                                    · {Math.round(liveWeather.windKph)}
                                                    {typeof liveWeather.windGustKph === 'number' &&
                                                    Number.isFinite(liveWeather.windGustKph) &&
                                                    liveWeather.windGustKph > liveWeather.windKph
                                                        ? ` / ${Math.round(liveWeather.windGustKph)}`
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

                        <div className="flex items-center gap-fib-13 flex-wrap shrink-0">
                            {activeGateExceptions.map((gate) => {
                                const reasonText =
                                    gate.summary || gate.triggerMetric || gate.detail;
                                return (
                                    <span
                                        key={gate.code}
                                        className="border-l-[3px] border-l-[#C68346] pl-fib-8 inline-flex items-center gap-1.5 font-bold uppercase text-data-dense text-[#0F172A] dark:text-[#F3F4F6]"
                                    >
                                        <span className="material-symbols-outlined text-[18px] text-[#C68346]">
                                            warning
                                        </span>
                                        <span>
                                            {getGateShortLabel(gate.code, t)} · {reasonText}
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
                                    {t('b2b_location.saved_local_clear', 'DATOS EN EQUIPO')}
                                </span>
                            )}
                        </div>
                    </div>
                )}
                <LocationKmzTelemetryLine
                    activeKmzAsset={activeKmzAsset}
                    kmzSizeTelemetry={kmzSizeTelemetry}
                />
            </div>

            {gisFeatures.length > 0 && (
                <div className="border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                    <div className="px-fib-13 min-h-[48px] flex items-center justify-between text-data-dense font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                        <span>
                            {t('b2b_location.tool_saved_layers_header', 'CAPAS OPERACIONALES')}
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
                                onClick={() => onSelectGisFeature(feat.id)}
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
        </>
    );
};
