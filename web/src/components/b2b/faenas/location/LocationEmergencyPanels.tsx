import React from 'react';
import { useTranslation } from 'react-i18next';
import type {
    CriticalPoiItem,
    KmzGeometrySummary,
} from '../../../../contracts/mining-projects.contracts';
import { CopyButton } from '../../../common/CopyButton';
import {
    evaluatePoiException,
    FLAT_ICON_BTN_CLASS,
    formatDistanceMin,
    getPoiCategoryI18nKey,
    getPoiCategoryIcon,
    sanitizeTelHref,
} from './locationHelpers';

export interface LocationExceptionItem {
    id: string;
    title: string;
    isCritical: boolean;
    isNominal: boolean;
    sourcePage: number | null;
}

export const LocationKmzTelemetryLine: React.FC<{
    activeKmzAsset: KmzGeometrySummary | null | undefined;
    kmzSizeTelemetry: string | null;
}> = ({ activeKmzAsset, kmzSizeTelemetry }) => {
    if (!activeKmzAsset || !kmzSizeTelemetry) return null;
    return (
        <div
            aria-label={`${activeKmzAsset.fileName} ${kmzSizeTelemetry}`}
            className="px-fib-13 py-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center gap-fib-8 text-data-dense font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] min-w-0"
        >
            <span className="material-symbols-outlined text-[16px] shrink-0">upload_file</span>
            <span className="truncate">{activeKmzAsset.fileName}</span>
            <span className="shrink-0">·</span>
            <span className="shrink-0 text-[#0F172A] dark:text-[#F3F4F6] select-text">
                {kmzSizeTelemetry}
            </span>
        </div>
    );
};

export const LocationFindingsStrip: React.FC<{
    locationExceptions: LocationExceptionItem[];
    focusedFindingId: string | null;
}> = ({ locationExceptions, focusedFindingId }) => {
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
                        <span className="min-w-0 flex-1 truncate font-semibold">{item.title}</span>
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

export const LocationEmergencyStrip: React.FC = () => (
    <div className="grid grid-cols-3 divide-x divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D]">
        <a
            href="tel:131"
            aria-label="SAMU 131"
            className="min-h-[56px] px-fib-8 py-fib-8 flex flex-col items-center justify-center hover:bg-[#FFFFFF] dark:hover:bg-[#000000] transition-colors rounded-none shadow-none"
        >
            <span className="inline-flex items-center gap-1 text-h2-section font-mono font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                <span className="material-symbols-outlined text-[18px] text-[#C68346]">call</span>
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
                <span className="material-symbols-outlined text-[18px] text-[#C68346]">call</span>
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

export const LocationPoiRow: React.FC<{
    poi: CriticalPoiItem;
    isSelected: boolean;
    onSelect: (poiId: string) => void;
}> = ({ poi, isSelected, onSelect }) => {
    const { t } = useTranslation();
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
            role="button"
            tabIndex={0}
            onClick={() => onSelect(poi.id)}
            onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(poi.id);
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
                                        {t('b2b_location.heavy_vehicle_clear', 'CAMIÓN PESADO')}{' '}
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
                                        ${Math.round(poi.dieselPriceClp).toLocaleString('es-CL')}/L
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
                                    aria-label={t('b2b_location.call_aria', 'Llamar por teléfono')}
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

                <div className="flex items-center shrink-0" onClick={(e) => e.stopPropagation()}>
                    <button
                        type="button"
                        onClick={() => onSelect(poi.id)}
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
