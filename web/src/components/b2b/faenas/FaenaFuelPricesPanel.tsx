import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
    SiteFuelPriceHistoryRecord,
    SiteFuelPricesReport,
} from '../../../contracts/mining-projects.contracts';
import { b2bProjectsService } from '../../../services/b2bProjectsService';
import { downloadFuelPricesReportPdf } from '../../../core/geo/environmentalAuditPdfGenerator';
import { M3LinearProgress } from '../../common/M3LinearProgress';

export interface FaenaFuelPricesPanelProps {
    projectId: string;
    projectName: string;
    accountId: string;
    utmFormatted: string;
    hasExactLocation?: boolean;
    isApproxLocation?: boolean;
    refreshSignal?: number;
}

const FLAT_ICON_BTN_CLASS =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

function formatClp(val: number | null | undefined, locale: string = 'es-CL'): string {
    if (typeof val !== 'number' || !Number.isFinite(val)) return '--';
    return `$${Math.round(val).toLocaleString(locale)}`;
}

function formatIsoDateChile(dateIso: string): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateIso);
    if (!m) return dateIso;
    return `${m[3]}-${m[2]}-${m[1]}`;
}

export const FaenaFuelPricesPanel: React.FC<FaenaFuelPricesPanelProps> = ({
    projectId,
    projectName,
    accountId,
    utmFormatted,
    hasExactLocation,
    isApproxLocation = false,
    refreshSignal = 0,
}) => {
    const { t, i18n } = useTranslation();
    const numberLocale = i18n.language?.startsWith('en')
        ? 'en-US'
        : i18n.language?.startsWith('pt')
          ? 'pt-BR'
          : 'es-CL';
    const fmtClp = (val: number | null | undefined) => formatClp(val, numberLocale);
    const effectiveHasExactLocation =
        typeof hasExactLocation === 'boolean' ? hasExactLocation : !isApproxLocation;

    const [report, setReport] = useState<SiteFuelPricesReport | null>(null);
    const [history, setHistory] = useState<SiteFuelPriceHistoryRecord[]>([]);
    const [loading, setLoading] = useState<boolean>(effectiveHasExactLocation);
    const [blockedByNoCoords, setBlockedByNoCoords] = useState<boolean>(!effectiveHasExactLocation);
    const [exportingCsv, setExportingCsv] = useState(false);
    const [exportingPdf, setExportingPdf] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    const loadFuelData = useCallback(async () => {
        if (!effectiveHasExactLocation) {
            setReport(null);
            setHistory([]);
            setBlockedByNoCoords(true);
            setLoading(false);
            return;
        }
        setLoading(true);
        setBlockedByNoCoords(false);
        setErrorMsg(null);
        try {
            const [rep, hist] = await Promise.all([
                b2bProjectsService.getLocationFuelPrices(projectId, { accountId }),
                b2bProjectsService
                    .getLocationFuelPriceHistory(projectId, { accountId, limit: 7 })
                    .catch(() => []),
            ]);
            if (!rep) {
                setReport(null);
                setHistory([]);
                setBlockedByNoCoords(true);
                return;
            }
            const rawMeta = rep as SiteFuelPricesReport & {
                hasExactLocation?: boolean;
                reason?: string;
            };
            if (
                rawMeta.hasExactLocation === false ||
                rawMeta.reason === 'EXACT_COORDINATES_REQUIRED'
            ) {
                setReport(null);
                setHistory([]);
                setBlockedByNoCoords(true);
                return;
            }
            setReport(rep);
            setHistory(hist);
        } catch (err) {
            setErrorMsg(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.fuel_load_err', 'No se pudo cargar el reporte de combustible.')
            );
        } finally {
            setLoading(false);
        }
    }, [accountId, effectiveHasExactLocation, projectId, t]);

    useEffect(() => {
        void loadFuelData();
    }, [loadFuelData, refreshSignal]);

    const handleExportCsv = async () => {
        if (!effectiveHasExactLocation || !report) return;
        setExportingCsv(true);
        setErrorMsg(null);
        try {
            const { blob, filename } = await b2bProjectsService.downloadLocationFuelPricesCsv(
                projectId,
                { accountId }
            );
            const url = URL.createObjectURL(blob);
            try {
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
            } finally {
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
        } catch (err) {
            setErrorMsg(
                err instanceof Error && err.message
                    ? err.message
                    : t(
                          'b2b_location.fuel_csv_err',
                          'No se pudo descargar la planilla de combustible.'
                      )
            );
        } finally {
            setExportingCsv(false);
        }
    };

    const handleExportPdf = async () => {
        if (!effectiveHasExactLocation || !report) return;
        setExportingPdf(true);
        setErrorMsg(null);
        try {
            await downloadFuelPricesReportPdf(report, projectName, utmFormatted);
        } catch (err) {
            setErrorMsg(
                err instanceof Error && err.message
                    ? err.message
                    : t(
                          'b2b_location.fuel_pdf_err',
                          'No se pudo generar el reporte de combustible.'
                      )
            );
        } finally {
            setExportingPdf(false);
        }
    };

    if (!effectiveHasExactLocation || blockedByNoCoords) {
        return (
            <div className="flex flex-col divide-y divide-[#E2E8F0] dark:divide-[#12151C] rounded-none shadow-none">
                <div className="px-fib-13 h-12 bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between gap-fib-8">
                    <span className="text-data-dense font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_location.fuel_header_short', 'DIÉSEL CERCANO')}
                    </span>
                </div>
                <div className="px-fib-13 py-fib-21 border-l-[3px] border-l-[#C68346] bg-[#F8FAFC] dark:bg-[#07090D] text-body-main font-mono text-[#475569] dark:text-[#8A93A6]">
                    {t('b2b_location.pending_registration', '[Pendiente de registro]')}
                </div>
            </div>
        );
    }

    if (loading && !report) {
        return (
            <div className="w-full rounded-none shadow-none">
                <M3LinearProgress
                    indeterminate
                    ariaLabel={t(
                        'b2b_location.loading_fuel_clear',
                        'CARGANDO PRECIOS DE COMBUSTIBLE'
                    )}
                />
            </div>
        );
    }

    const sum = report?.summary;
    const stations = report?.stations || [];

    return (
        <div className="flex flex-col divide-y divide-[#E2E8F0] dark:divide-[#12151C] rounded-none shadow-none">
            {/* Cabecera del reporte (sin botón refresh duplicado) */}
            <div className="px-fib-13 h-12 bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between gap-fib-8">
                <span className="text-data-dense font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                    {t('b2b_location.fuel_header_short', 'DIÉSEL CERCANO')}
                </span>
                <div className="flex items-center shrink-0">
                    <button
                        type="button"
                        onClick={() => void handleExportPdf()}
                        disabled={!report || exportingPdf}
                        title={t(
                            'b2b_location.fuel_pdf_aria',
                            'Descargar reporte de combustibles en PDF'
                        )}
                        aria-label={t(
                            'b2b_location.fuel_pdf_aria',
                            'Descargar reporte de combustibles en PDF'
                        )}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">
                            picture_as_pdf
                        </span>
                    </button>
                    <button
                        type="button"
                        onClick={() => void handleExportCsv()}
                        disabled={!report || exportingCsv}
                        title={t(
                            'b2b_location.fuel_csv_aria',
                            'Exportar precios de combustibles en planilla'
                        )}
                        aria-label={t(
                            'b2b_location.fuel_csv_aria',
                            'Exportar precios de combustibles en planilla'
                        )}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">download</span>
                    </button>
                </div>
            </div>

            {errorMsg && (
                <div className="px-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                    {errorMsg}
                </div>
            )}

            {/* Aviso cuando el servicio oficial de precios no está disponible */}
            {report && !report.cneConfigured && (
                <div className="px-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] flex items-center gap-fib-8 text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                    <span className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0">
                        warning
                    </span>
                    <span>
                        {t(
                            'b2b_location.fuel_prices_unavailable_clear',
                            'PRECIOS EN LÍNEA NO DISPONIBLES TEMPORALMENTE'
                        )}
                    </span>
                </div>
            )}

            {/* KPIs Diésel + Bencinas + Ahorro 1.000 L en tira plana hairline */}
            {sum && report?.cneConfigured && (
                <div className="bg-[#F8FAFC] dark:bg-[#07090D] font-mono tabular-nums">
                    <div className="grid grid-cols-3 divide-x divide-[#E2E8F0] dark:divide-[#12151C]">
                        <div className="px-fib-13 py-fib-13">
                            <div className="text-data-dense font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_location.fuel_diesel_min', 'DIÉSEL MÍN')}
                            </div>
                            <div className="text-h2-section font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                                {fmtClp(sum.dieselMinClp)}/L
                            </div>
                        </div>
                        <div className="px-fib-13 py-fib-13">
                            <div className="text-data-dense font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_location.fuel_diesel_avg', 'PROMEDIO')}
                            </div>
                            <div className="text-h2-section font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                                {fmtClp(sum.dieselAvgClp)}/L
                            </div>
                        </div>
                        <div className="px-fib-13 py-fib-13">
                            <div className="text-data-dense font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_location.fuel_savings_1000l', 'AHORRO 1.000L')}
                            </div>
                            <div className="text-h2-section font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                                {fmtClp(sum.estimatedSavings1000LClp)}
                            </div>
                        </div>
                    </div>

                    <div className="px-fib-13 py-fib-8 text-data-dense text-[#475569] dark:text-[#8A93A6] flex items-center gap-fib-13 flex-wrap border-t border-[#E2E8F0] dark:border-[#12151C]">
                        <span>
                            {t('b2b_location.gas_93', 'Bencina 93')}:{' '}
                            {fmtClp(sum.gasoline93AvgClp)}
                        </span>
                        <span>
                            {t('b2b_location.gas_95', 'Bencina 95')}:{' '}
                            {fmtClp(sum.gasoline95AvgClp)}
                        </span>
                        <span>
                            {t('b2b_location.gas_97', 'Bencina 97')}:{' '}
                            {fmtClp(sum.gasoline97AvgClp)}
                        </span>
                        <span>
                            {t('b2b_location.kerosene', 'Parafina')}:{' '}
                            {fmtClp(sum.keroseneAvgClp)}
                        </span>
                    </div>
                </div>
            )}

            {/* Listado plano hairline de estaciones */}
            {stations.length === 0 ? (
                <div className="px-fib-13 py-fib-21 text-body-main font-mono text-[#475569] dark:text-[#8A93A6]">
                    {t('b2b_location.no_pois', '[Información técnica no declarada en ficha]')}
                </div>
            ) : (
                stations.map((st) => {
                    const isBest =
                        Boolean(sum?.cheapestDieselStationId) &&
                        st.id === sum?.cheapestDieselStationId;
                    const isOverAvg =
                        typeof st.deltaVsAvgDieselClp === 'number' && st.deltaVsAvgDieselClp > 25;
                    const leftBorder = isBest
                        ? 'border-l-[#00AEEF]'
                        : isOverAvg
                          ? 'border-l-[#C68346]'
                          : 'border-l-transparent';

                    return (
                        <div
                            key={st.id}
                            className={`border-l-[3px] ${leftBorder} px-fib-13 py-fib-13 bg-[#F8FAFC] dark:bg-[#07090D]`}
                        >
                            <div className="flex items-start justify-between gap-fib-8">
                                <div className="min-w-0 flex-1 space-y-1">
                                    <div className="text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                        {st.name}
                                    </div>
                                    <div className="text-data-dense font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] flex items-center gap-fib-13 flex-wrap">
                                        <span>{st.distanceKm.toFixed(1)} km</span>
                                        {st.dieselClp !== null && (
                                            <span className="text-body-main font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                                                {t('b2b_location.fuel_diesel_label', 'DIÉSEL')}{' '}
                                                {fmtClp(st.dieselClp)}/L
                                            </span>
                                        )}
                                        {st.effectiveDieselClpPer1000L !== null && (
                                            <span>
                                                {t(
                                                    'b2b_location.fuel_effective_clear',
                                                    'COSTO REAL CON TRASLADO'
                                                )}
                                                : {fmtClp(st.effectiveDieselClpPer1000L)}/L
                                            </span>
                                        )}
                                    </div>
                                    {(st.gasoline93Clp !== null ||
                                        st.gasoline95Clp !== null ||
                                        st.gasoline97Clp !== null) && (
                                        <div className="text-data-dense font-mono tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                            {t('b2b_location.gas_93', 'Bencina 93')}:{' '}
                                            {fmtClp(st.gasoline93Clp)} ·{' '}
                                            {t('b2b_location.gas_95', 'Bencina 95')}:{' '}
                                            {fmtClp(st.gasoline95Clp)} ·{' '}
                                            {t('b2b_location.gas_97', 'Bencina 97')}:{' '}
                                            {fmtClp(st.gasoline97Clp)}
                                        </div>
                                    )}
                                    {st.address && (
                                        <div className="text-data-dense text-[#475569] dark:text-[#8A93A6] truncate">
                                            {st.address}
                                        </div>
                                    )}
                                </div>
                                <a
                                    href={st.googleMapsDirectionsUrl}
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
                            </div>
                        </div>
                    );
                })
            )}

            {/* Historial reciente de precios de combustibles */}
            {history.length > 0 && (
                <div className="px-fib-13 py-fib-13 bg-[#F8FAFC] dark:bg-[#07090D]">
                    <div className="text-data-dense font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] mb-fib-8">
                        {t('b2b_location.fuel_history_title', 'HISTORIAL DIÉSEL REGISTRADO')}
                    </div>
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] font-mono tabular-nums text-data-dense">
                        {history.slice(0, 5).map((rec) => (
                            <div
                                key={rec.dateIso}
                                className="py-fib-8 flex items-center justify-between text-[#0F172A] dark:text-[#F3F4F6]"
                            >
                                <span>{formatIsoDateChile(rec.dateIso)}</span>
                                <span className="font-bold">
                                    {fmtClp(rec.summary.dieselMinClp)}–
                                    {fmtClp(rec.summary.dieselMaxClp)}/L
                                </span>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
};

export default FaenaFuelPricesPanel;
