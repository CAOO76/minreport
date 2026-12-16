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
}

const FLAT_ICON_BTN_CLASS =
    'bg-transparent border-0 outline-none p-1.5 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

function formatClp(val: number | null | undefined): string {
    if (typeof val !== 'number' || !Number.isFinite(val)) return '--';
    return `$${Math.round(val).toLocaleString('es-CL')}`;
}

export const FaenaFuelPricesPanel: React.FC<FaenaFuelPricesPanelProps> = ({
    projectId,
    projectName,
    accountId,
    utmFormatted,
}) => {
    const { t } = useTranslation();
    const [report, setReport] = useState<SiteFuelPricesReport | null>(null);
    const [history, setHistory] = useState<SiteFuelPriceHistoryRecord[]>([]);
    const [loading, setLoading] = useState(true);
    const [exportingCsv, setExportingCsv] = useState(false);
    const [exportingPdf, setExportingPdf] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    const loadFuelData = useCallback(async () => {
        setLoading(true);
        setErrorMsg(null);
        try {
            const [rep, hist] = await Promise.all([
                b2bProjectsService.getLocationFuelPrices(projectId, { accountId }),
                b2bProjectsService
                    .getLocationFuelPriceHistory(projectId, { accountId, limit: 7 })
                    .catch(() => []),
            ]);
            setReport(rep);
            setHistory(hist);
        } catch (err) {
            setErrorMsg(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.fuel_load_err', 'Error cargando reporte de combustibles.')
            );
        } finally {
            setLoading(false);
        }
    }, [accountId, projectId, t]);

    useEffect(() => {
        void loadFuelData();
    }, [loadFuelData]);

    const handleExportCsv = async () => {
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
                    : t('b2b_location.fuel_csv_err', 'Error exportando CSV de combustibles.')
            );
        } finally {
            setExportingCsv(false);
        }
    };

    const handleExportPdf = async () => {
        if (!report) return;
        setExportingPdf(true);
        setErrorMsg(null);
        try {
            await downloadFuelPricesReportPdf(report, projectName, utmFormatted);
        } catch (err) {
            setErrorMsg(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.fuel_pdf_err', 'Error generando PDF de combustibles.')
            );
        } finally {
            setExportingPdf(false);
        }
    };

    if (loading && !report) {
        return (
            <div className="w-full rounded-none shadow-none">
                <M3LinearProgress
                    indeterminate
                    ariaLabel={t(
                        'b2b_location.loading_intelligence',
                        'CARGANDO REPORTE DE COMBUSTIBLES'
                    )}
                />
            </div>
        );
    }

    const sum = report?.summary;
    const stations = report?.stations || [];

    return (
        <div className="flex flex-col divide-y divide-[#E2E8F0] dark:divide-[#12151C] rounded-none shadow-none">
            {/* Cabecera del reporte */}
            <div className="px-fib-13 py-fib-8 bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between gap-fib-8">
                <span className="text-microcopy font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                    {t('b2b_location.fuel_header', 'PRECIOS COMBUSTIBLE · CNE / RADIO')}
                </span>
                <div className="flex items-center gap-0.5 shrink-0">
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
                        <span className="material-symbols-outlined text-[18px]">
                            picture_as_pdf
                        </span>
                    </button>
                    <button
                        type="button"
                        onClick={() => void handleExportCsv()}
                        disabled={!report || exportingCsv}
                        title={t(
                            'b2b_location.fuel_csv_aria',
                            'Exportar precios de combustibles CSV'
                        )}
                        aria-label={t(
                            'b2b_location.fuel_csv_aria',
                            'Exportar precios de combustibles CSV'
                        )}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[18px]">download</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => void loadFuelData()}
                        disabled={loading}
                        title={t('b2b_location.refresh_aria', 'Actualizar')}
                        aria-label={t('b2b_location.refresh_aria', 'Actualizar')}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[18px]">refresh</span>
                    </button>
                </div>
            </div>

            {errorMsg && (
                <div className="px-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] text-[11px] font-mono text-[#C68346]">
                    {errorMsg}
                </div>
            )}

            {/* Estado CNE sin credenciales */}
            {report && !report.cneConfigured && (
                <div className="px-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] text-[11px] font-mono text-[#C68346]">
                    {t(
                        'b2b_location.fuel_cne_missing_notice',
                        'TARIFAS CLP/L PENDIENTES: configurar credenciales gratuitas CNE (api.cne.cl). Estaciones cercanas activas:'
                    )}
                </div>
            )}

            {/* KPIs Diésel + Otros Octanajes + Ahorro 1.000 L */}
            {sum && report?.cneConfigured && (
                <div className="px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] space-y-1 font-mono tabular-nums">
                    <div className="grid grid-cols-3 gap-2 text-[11px]">
                        <div>
                            <div className="text-[10px] text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_location.fuel_diesel_min', 'DIÉSEL MÍN')}
                            </div>
                            <div className="font-bold text-[#00AEEF]">
                                {formatClp(sum.dieselMinClp)}/L
                            </div>
                        </div>
                        <div>
                            <div className="text-[10px] text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_location.fuel_diesel_avg', 'PROMEDIO')}
                            </div>
                            <div className="font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                                {formatClp(sum.dieselAvgClp)}/L
                            </div>
                        </div>
                        <div>
                            <div className="text-[10px] text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_location.fuel_savings_1000l', 'AHORRO 1.000L')}
                            </div>
                            <div className="font-bold text-[#00AEEF]">
                                {formatClp(sum.estimatedSavings1000LClp)}
                            </div>
                        </div>
                    </div>

                    <div className="text-[10px] text-[#475569] dark:text-[#8A93A6] flex items-center gap-3 flex-wrap pt-1 border-t border-[#E2E8F0] dark:border-[#12151C]">
                        <span>93: {formatClp(sum.gasoline93AvgClp)}</span>
                        <span>95: {formatClp(sum.gasoline95AvgClp)}</span>
                        <span>97: {formatClp(sum.gasoline97AvgClp)}</span>
                        <span>KE: {formatClp(sum.keroseneAvgClp)}</span>
                    </div>
                </div>
            )}

            {/* Listado de estaciones */}
            {stations.length === 0 ? (
                <div className="px-fib-13 py-fib-13 text-data-dense font-mono text-[#94A3B8] dark:text-[#5A6072]">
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
                            className={`border-l-[3px] ${leftBorder} px-fib-13 py-fib-13 bg-[#FFFFFF] dark:bg-[#000000]`}
                        >
                            <div className="flex items-start justify-between gap-fib-8">
                                <div className="min-w-0 flex-1">
                                    <div className="text-data-dense font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                        {st.name}
                                    </div>
                                    <div className="text-[11px] font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] flex items-center gap-2 flex-wrap mt-0.5">
                                        <span>{st.distanceKm.toFixed(1)} km</span>
                                        {st.dieselClp !== null && (
                                            <span
                                                className={
                                                    isBest
                                                        ? 'font-bold text-[#00AEEF]'
                                                        : isOverAvg
                                                          ? 'font-bold text-[#C68346]'
                                                          : 'font-semibold text-[#0F172A] dark:text-[#F3F4F6]'
                                                }
                                            >
                                                DIÉSEL {formatClp(st.dieselClp)}/L
                                            </span>
                                        )}
                                        {st.effectiveDieselClpPer1000L !== null && (
                                            <span>
                                                {t('b2b_location.fuel_effective_prefix', 'EFECT.')}{' '}
                                                {formatClp(st.effectiveDieselClpPer1000L)}/L
                                            </span>
                                        )}
                                    </div>
                                    {(st.gasoline93Clp !== null ||
                                        st.gasoline95Clp !== null ||
                                        st.gasoline97Clp !== null) && (
                                        <div className="text-[10px] font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] mt-0.5">
                                            93: {formatClp(st.gasoline93Clp)} · 95:{' '}
                                            {formatClp(st.gasoline95Clp)} · 97:{' '}
                                            {formatClp(st.gasoline97Clp)}
                                        </div>
                                    )}
                                    {st.address && (
                                        <div className="text-[11px] text-[#475569] dark:text-[#8A93A6] truncate mt-0.5">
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
                                    <span className="material-symbols-outlined text-[16px]">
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
                <div className="px-fib-13 py-fib-8 bg-[#F8FAFC] dark:bg-[#07090D]">
                    <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] mb-1">
                        {t('b2b_location.fuel_history_title', 'HISTORIAL DIÉSEL REGISTRADO')}
                    </div>
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] font-mono tabular-nums text-[11px]">
                        {history.slice(0, 5).map((rec) => (
                            <div
                                key={rec.dateIso}
                                className="py-1 flex items-center justify-between text-[#0F172A] dark:text-[#F3F4F6]"
                            >
                                <span>{rec.dateIso}</span>
                                <span className="text-[#00AEEF]">
                                    {formatClp(rec.summary.dieselMinClp)}–
                                    {formatClp(rec.summary.dieselMaxClp)}/L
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
