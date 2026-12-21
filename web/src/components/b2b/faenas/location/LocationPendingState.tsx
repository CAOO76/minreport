import React from 'react';
import { useTranslation } from 'react-i18next';
import type { KmzGeometrySummary } from '../../../../contracts/mining-projects.contracts';
import { M3LinearProgress } from '../../../common/M3LinearProgress';
import {
    LocationEmergencyStrip,
    LocationFindingsStrip,
    LocationKmzTelemetryLine,
    type LocationExceptionItem,
} from './LocationEmergencyPanels';
import { FLAT_ICON_BTN_CLASS } from './locationHelpers';

export interface LocationPendingStateProps {
    isBusy: boolean;
    errorMessage: string | null;
    communeDisplay: string;
    readOnly: boolean;
    hasDocuments: boolean;
    hasReprocessHandler: boolean;
    savingLocation: boolean;
    uploadingKmz: boolean;
    locationExceptions: LocationExceptionItem[];
    focusedFindingId: string | null;
    activeKmzAsset: KmzGeometrySummary | null | undefined;
    kmzSizeTelemetry: string | null;
    onOpenCoordinateModal: () => void;
    onClickUploadKmz: () => void;
    onTriggerReprocess: () => void;
}

export const LocationPendingState: React.FC<LocationPendingStateProps> = ({
    isBusy,
    errorMessage,
    communeDisplay,
    readOnly,
    hasDocuments,
    hasReprocessHandler,
    savingLocation,
    uploadingKmz,
    locationExceptions,
    focusedFindingId,
    activeKmzAsset,
    kmzSizeTelemetry,
    onOpenCoordinateModal,
    onClickUploadKmz,
    onTriggerReprocess,
}) => {
    const { t } = useTranslation();

    return (
        <>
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

                <LocationFindingsStrip
                    locationExceptions={locationExceptions}
                    focusedFindingId={focusedFindingId}
                />

                <div className="px-fib-21 py-fib-34 space-y-fib-21">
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
                        {!readOnly && hasDocuments && hasReprocessHandler && (
                            <button
                                type="button"
                                onClick={onTriggerReprocess}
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

                    {!readOnly ? (
                        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-fib-13 pt-fib-8">
                            <button
                                type="button"
                                onClick={onOpenCoordinateModal}
                                disabled={savingLocation}
                                className="min-h-[56px] px-fib-21 border border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] hover:bg-[#F8FAFC] dark:hover:bg-[#07090D] text-body-main font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] inline-flex items-center justify-center gap-fib-13 transition-colors cursor-pointer rounded-none shadow-none disabled:opacity-40"
                            >
                                <span className="material-symbols-outlined text-[22px] text-[#C68346]">
                                    edit_location_alt
                                </span>
                                <span>
                                    {t('b2b_location.enter_utm_gps_btn', 'INGRESAR UTM / GPS')}
                                </span>
                            </button>

                            <button
                                type="button"
                                onClick={onClickUploadKmz}
                                disabled={uploadingKmz}
                                className="min-h-[56px] px-fib-21 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] hover:bg-[#F8FAFC] dark:hover:bg-[#07090D] text-body-main font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] inline-flex items-center justify-center gap-fib-13 transition-colors cursor-pointer rounded-none shadow-none disabled:opacity-40"
                            >
                                <span className="material-symbols-outlined text-[22px] text-[#475569] dark:text-[#8A93A6]">
                                    upload_file
                                </span>
                                <span>
                                    {t('b2b_location.upload_kmz_kml_btn', 'CARGAR KMZ / KML')}
                                </span>
                            </button>
                        </div>
                    ) : (
                        <div className="text-body-main font-mono text-[#475569] dark:text-[#8A93A6]">
                            {t('b2b_location.pending_registration', '[Pendiente de registro]')}
                        </div>
                    )}
                    <LocationKmzTelemetryLine
                        activeKmzAsset={activeKmzAsset}
                        kmzSizeTelemetry={kmzSizeTelemetry}
                    />
                </div>
            </div>

            <aside className="w-full lg:w-[38.2%] min-w-0 flex flex-col border-t lg:border-t-0 lg:border-l border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D]">
                <LocationEmergencyStrip />

                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                    <div className="px-fib-13 py-fib-13 flex items-center justify-between gap-fib-13">
                        <span className="inline-flex items-center gap-fib-8 text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                            <span className="material-symbols-outlined text-[20px] text-[#475569] dark:text-[#8A93A6]">
                                local_hospital
                            </span>
                            {t('b2b_location.cap_rescue_ds132', 'Rescate DS 132')}
                        </span>
                        <span className="text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                            {t('b2b_location.pending_registration', '[Pendiente de registro]')}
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
                            {t('b2b_location.pending_registration', '[Pendiente de registro]')}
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
                            {t('b2b_location.pending_registration', '[Pendiente de registro]')}
                        </span>
                    </div>
                </div>
            </aside>
        </>
    );
};
