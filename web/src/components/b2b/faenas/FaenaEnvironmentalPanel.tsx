import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
    OperationalGateEvaluation,
    SiteDailyAuditRecord,
    SiteEnvironmentalOperationsSnapshot,
    SiteSeismicEvent,
} from '../../../contracts/mining-projects.contracts';
import { b2bProjectsService } from '../../../services/b2bProjectsService';
import {
    downloadDailyOperationalBulletinPdf,
    downloadHistoricalAuditCertificatePdf,
} from '../../../core/geo/environmentalAuditPdfGenerator';
import { CopyButton } from '../../common/CopyButton';
import { M3LinearProgress } from '../../common/M3LinearProgress';

export type LocationPanelSubView = 'POIS' | 'CLIMATE' | 'SEISMIC' | 'FUEL';

export interface FaenaEnvironmentalPanelProps {
    projectId: string;
    projectName: string;
    accountId: string;
    utmFormatted: string;
    subView: Exclude<LocationPanelSubView, 'POIS' | 'FUEL'>;
    snapshot: SiteEnvironmentalOperationsSnapshot | null;
    loading: boolean;
    onRefreshSnapshot: () => void;
}

const FLAT_ICON_BTN_CLASS =
    'bg-transparent border-0 outline-none p-1.5 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

function getTodayIsoLocal(): string {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Santiago',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).formatToParts(new Date());
        const y = parts.find((p) => p.type === 'year')?.value;
        const m = parts.find((p) => p.type === 'month')?.value;
        const d = parts.find((p) => p.type === 'day')?.value;
        if (y && m && d) return `${y}-${m}-${d}`;
    } catch {
        // Fallback UTC
    }
    return new Date().toISOString().slice(0, 10);
}

function getGateTitleKey(code: OperationalGateEvaluation['code']): [string, string] {
    switch (code) {
        case 'CRANE_LIFT':
            return ['b2b_location.gate_crane', 'IZAJE / GRÚAS'];
        case 'BLASTING':
            return ['b2b_location.gate_blasting', 'TRONADURA (DS 132)'];
        case 'FIELD_CREW':
            return ['b2b_location.gate_crew', 'PERSONAL / UV'];
        case 'HAUL_ACCESS':
            return ['b2b_location.gate_access', 'ACCESOS / RAMPAS'];
        default:
            return ['b2b_location.gate_crew', code];
    }
}

function getGateIcon(code: OperationalGateEvaluation['code']): string {
    switch (code) {
        case 'CRANE_LIFT':
            return 'construction';
        case 'BLASTING':
            return 'warning';
        case 'FIELD_CREW':
            return 'wb_sunny';
        case 'HAUL_ACCESS':
            return 'directions';
        default:
            return 'info';
    }
}

export const FaenaEnvironmentalPanel: React.FC<FaenaEnvironmentalPanelProps> = ({
    projectId,
    projectName,
    accountId,
    utmFormatted,
    subView,
    snapshot,
    loading,
    onRefreshSnapshot,
}) => {
    const { t } = useTranslation();
    const todayIso = getTodayIsoLocal();

    const [auditDate, setAuditDate] = useState<string>(todayIso);
    const [auditLoading, setAuditLoading] = useState(false);
    const [auditError, setAuditError] = useState<string | null>(null);
    const [auditResult, setAuditResult] = useState<{
        record: SiteDailyAuditRecord;
        seismicEvents: SiteSeismicEvent[];
    } | null>(null);
    const [exportingCsv, setExportingCsv] = useState(false);
    const [exportingBulletin, setExportingBulletin] = useState(false);
    const [exportingAuditPdf, setExportingAuditPdf] = useState(false);

    const handleQueryDate = async (e?: React.FormEvent) => {
        if (e) e.preventDefault();
        if (!auditDate) return;
        setAuditLoading(true);
        setAuditError(null);
        try {
            const res = await b2bProjectsService.getLocationAuditByDate(projectId, auditDate, {
                accountId,
            });
            setAuditResult({
                record: res.record!,
                seismicEvents: res.seismicEvents || [],
            });
        } catch (err) {
            setAuditError(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.audit_date_err', 'No se pudo consultar la fecha indicada.')
            );
        } finally {
            setAuditLoading(false);
        }
    };

    const handleExportCsv = async () => {
        setExportingCsv(true);
        setAuditError(null);
        try {
            const { blob, filename } = await b2bProjectsService.downloadLocationHistoryCsv(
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
            setAuditError(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.history_csv_err', 'Error exportando historial CSV.')
            );
        } finally {
            setExportingCsv(false);
        }
    };

    const handleExportBulletinPdf = async () => {
        if (!snapshot) return;
        setExportingBulletin(true);
        setAuditError(null);
        try {
            await downloadDailyOperationalBulletinPdf(snapshot, projectName);
        } catch (err) {
            setAuditError(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.bulletin_pdf_err', 'Error generando Boletín Diario UV.')
            );
        } finally {
            setExportingBulletin(false);
        }
    };

    const handleExportAuditCertificate = async () => {
        if (!auditResult?.record) return;
        setExportingAuditPdf(true);
        setAuditError(null);
        try {
            await downloadHistoricalAuditCertificatePdf(
                auditResult.record,
                auditResult.seismicEvents,
                projectName,
                utmFormatted
            );
        } catch (err) {
            setAuditError(
                err instanceof Error && err.message
                    ? err.message
                    : t('b2b_location.audit_pdf_err', 'Error generando Certificado PDF.')
            );
        } finally {
            setExportingAuditPdf(false);
        }
    };

    if (loading && !snapshot) {
        return (
            <div className="w-full rounded-none shadow-none">
                <M3LinearProgress
                    indeterminate
                    ariaLabel={t(
                        'b2b_location.loading_intelligence',
                        'CARGANDO TELEMETRÍA AMBIENTAL'
                    )}
                />
            </div>
        );
    }

    if (subView === 'SEISMIC') {
        const events = snapshot?.seismicEvents || [];
        const postSeismicActive = events.some((ev) => ev.postSeismicChecklistRequired);

        return (
            <div className="flex flex-col divide-y divide-[#E2E8F0] dark:divide-[#12151C] rounded-none shadow-none">
                <div className="px-fib-13 py-fib-8 bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between">
                    <span className="text-microcopy font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_location.seismic_header', 'SISMOLOGÍA · RADIO 250 KM')}
                    </span>
                    <div className="flex items-center gap-1">
                        <span className="text-[11px] font-mono tabular-nums text-[#475569] dark:text-[#8A93A6]">
                            {events.length}
                        </span>
                        <button
                            type="button"
                            onClick={onRefreshSnapshot}
                            disabled={loading}
                            aria-label={t('b2b_location.refresh_aria', 'Actualizar')}
                            title={t('b2b_location.refresh_aria', 'Actualizar')}
                            className={FLAT_ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[16px]">refresh</span>
                        </button>
                    </div>
                </div>

                {postSeismicActive && (
                    <div className="px-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000]">
                        <div className="flex items-center gap-1 text-[11px] font-mono font-bold uppercase text-[#C68346]">
                            <span className="material-symbols-outlined text-[15px]">warning</span>
                            {t(
                                'b2b_location.post_seismic_title',
                                'DS 132 · INSPECCIÓN POST-SISMO REQUERIDA'
                            )}
                        </div>
                        <div className="mt-1 text-[11px] font-mono text-[#475569] dark:text-[#8A93A6]">
                            {t(
                                'b2b_location.post_seismic_checklist',
                                '1. Taludes/planchones · 2. Fortificación · 3. Acopios · 4. Accesos'
                            )}
                        </div>
                    </div>
                )}

                {events.length === 0 ? (
                    <div className="px-fib-13 py-fib-13 text-data-dense font-mono text-[#94A3B8] dark:text-[#5A6072]">
                        {t(
                            'b2b_location.no_seismic_events',
                            'Sin eventos >= M2.5 en los últimos 7 días (CSN / USGS).'
                        )}
                    </div>
                ) : (
                    events.slice(0, 12).map((ev) => {
                        const isPost = ev.postSeismicChecklistRequired;
                        return (
                            <div
                                key={ev.eventId}
                                className={`border-l-[3px] ${
                                    isPost ? 'border-l-[#C68346]' : 'border-l-transparent'
                                } px-fib-13 py-fib-13 bg-[#FFFFFF] dark:bg-[#000000]`}
                            >
                                <div className="flex items-center justify-between gap-fib-8 font-mono tabular-nums">
                                    <span
                                        className={`text-[13px] font-bold ${
                                            isPost
                                                ? 'text-[#C68346]'
                                                : 'text-[#0F172A] dark:text-[#F3F4F6]'
                                        }`}
                                    >
                                        {ev.magnitudeType} {ev.magnitude.toFixed(1)}
                                    </span>
                                    <span className="text-[11px] text-[#475569] dark:text-[#8A93A6]">
                                        {ev.occurredAtIso.slice(0, 16).replace('T', ' ')} UTC
                                    </span>
                                </div>
                                <div className="text-data-dense text-[#0F172A] dark:text-[#F3F4F6] truncate mt-0.5">
                                    {ev.place}
                                </div>
                                <div className="flex items-center gap-fib-8 flex-wrap mt-0.5 text-[11px] font-mono tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                    <span>
                                        {t('b2b_location.epicenter_label', 'DIST')}{' '}
                                        {ev.epicentralDistanceKm.toFixed(1)} km
                                    </span>
                                    <span>
                                        {t('b2b_location.depth_label', 'PROF')}{' '}
                                        {ev.depthKm.toFixed(0)} km
                                    </span>
                                    <span className="text-[#00AEEF]">
                                        MMI {ev.estimatedMmi.toFixed(1)}
                                    </span>
                                    <span>{ev.sourceProvider}</span>
                                </div>
                            </div>
                        );
                    })
                )}
            </div>
        );
    }

    // Sub-vista: CLIMA Y OPERACIÓN + CAJA NEGRA HISTÓRICA
    const gates = snapshot?.operationalGates || [];
    const solar = snapshot?.solarWindow;
    const aq = snapshot?.airQuality;
    const geo = snapshot?.geologicalHazards;
    const hourly = snapshot?.hourlyForecast24h || [];
    const daily = snapshot?.dailyForecast7d || [];

    return (
        <div className="flex flex-col divide-y divide-[#E2E8F0] dark:divide-[#12151C] rounded-none shadow-none">
            {/* Cabecera acciones rápidas */}
            <div className="px-fib-13 py-fib-8 bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between gap-fib-8">
                <span className="text-microcopy font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                    {t('b2b_location.ops_climate_header', 'CLIMA Y COMPUERTAS DS 132')}
                </span>
                <div className="flex items-center gap-0.5 shrink-0">
                    <button
                        type="button"
                        onClick={() => void handleExportBulletinPdf()}
                        disabled={!snapshot || exportingBulletin}
                        title={t(
                            'b2b_location.bulletin_pdf_aria',
                            'Descargar Boletín Diario UV y Operación (PDF)'
                        )}
                        aria-label={t(
                            'b2b_location.bulletin_pdf_aria',
                            'Descargar Boletín Diario UV y Operación (PDF)'
                        )}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[18px]">description</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => void handleExportCsv()}
                        disabled={exportingCsv}
                        title={t(
                            'b2b_location.history_csv_aria',
                            'Exportar Caja Negra Ambiental CSV'
                        )}
                        aria-label={t(
                            'b2b_location.history_csv_aria',
                            'Exportar Caja Negra Ambiental CSV'
                        )}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[18px]">download</span>
                    </button>
                    <button
                        type="button"
                        onClick={onRefreshSnapshot}
                        disabled={loading}
                        title={t('b2b_location.refresh_aria', 'Actualizar')}
                        aria-label={t('b2b_location.refresh_aria', 'Actualizar')}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[18px]">refresh</span>
                    </button>
                </div>
            </div>

            {snapshot?.publicAlerts && snapshot.publicAlerts.length > 0 && (
                <div className="px-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000]">
                    {snapshot.publicAlerts.slice(0, 2).map((al) => (
                        <div
                            key={al.id}
                            className="flex items-center gap-1 text-[11px] font-mono font-bold text-[#C68346]"
                        >
                            <span className="material-symbols-outlined text-[14px]">warning</span>
                            <span className="truncate">{al.title}</span>
                        </div>
                    ))}
                </div>
            )}

            {/* 4 Compuertas Operativas */}
            <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-[#E2E8F0] dark:divide-[#12151C]">
                {gates.map((g) => {
                    const [titleKey, fallbackTitle] = getGateTitleKey(g.code);
                    const isAlert = g.status !== 'GO';
                    return (
                        <div
                            key={g.code}
                            className={`border-l-[3px] ${
                                isAlert ? 'border-l-[#C68346]' : 'border-l-transparent'
                            } px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]`}
                        >
                            <div className="flex items-center justify-between gap-1">
                                <span className="inline-flex items-center gap-1 text-[10px] font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                                    <span className="material-symbols-outlined text-[14px]">
                                        {getGateIcon(g.code)}
                                    </span>
                                    {t(titleKey, fallbackTitle)}
                                </span>
                                <span
                                    className={`text-[10px] font-mono font-bold uppercase ${
                                        isAlert ? 'text-[#C68346]' : 'text-[#00AEEF]'
                                    }`}
                                >
                                    {g.status === 'GO'
                                        ? t('b2b_location.gate_go', 'APTO')
                                        : g.status}
                                </span>
                            </div>
                            <div className="text-[11px] text-[#0F172A] dark:text-[#F3F4F6] mt-0.5 leading-snug">
                                {g.detail}
                            </div>
                            {g.nextGoWindowLocal && (
                                <div className="text-[10px] font-mono text-[#00AEEF] mt-0.5 tabular-nums">
                                    {t('b2b_location.next_go_window', 'VENTANA APTO')}:{' '}
                                    {g.nextGoWindowLocal}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            {/* Astronomía Solar + Calidad del Aire + Contexto Geológico/DGA */}
            <div className="px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] space-y-1 text-[11px] font-mono tabular-nums">
                {solar && (
                    <div className="flex items-center justify-between gap-2 text-[#475569] dark:text-[#8A93A6]">
                        <span className="inline-flex items-center gap-1 text-[#0F172A] dark:text-[#F3F4F6]">
                            <span className="material-symbols-outlined text-[14px]">wb_sunny</span>
                            {solar.sunriseLocal}–{solar.sunsetLocal} ({solar.daylightHours}h)
                        </span>
                        <span className="truncate">
                            {t('b2b_location.glare_short', 'RASANTE')} {solar.glareRiskMorningLocal}
                        </span>
                    </div>
                )}

                {aq && (
                    <div
                        className={`flex items-center justify-between gap-2 ${
                            aq.dustAlert
                                ? 'text-[#C68346] font-bold'
                                : 'text-[#475569] dark:text-[#8A93A6]'
                        }`}
                    >
                        <span>
                            UAQI {aq.universalAqi ?? '--'} · MP10 {aq.pm10UgM3 ?? '--'} · MP2.5{' '}
                            {aq.pm25UgM3 ?? '--'} µg/m³
                        </span>
                        {aq.dustAlert && (
                            <span>{t('b2b_location.dust_alert', 'ALERTA POLVO')}</span>
                        )}
                    </div>
                )}

                {geo && (
                    <div
                        className={`flex items-center justify-between gap-2 ${
                            geo.volcanoProximityAlert
                                ? 'text-[#C68346] font-bold'
                                : 'text-[#475569] dark:text-[#8A93A6]'
                        }`}
                    >
                        <span className="truncate">
                            {geo.nearestVolcanoName} ({geo.nearestVolcanoDistanceKm} km)
                        </span>
                        <span className="truncate">{geo.hydroBasinName}</span>
                    </div>
                )}
            </div>

            {/* Pronóstico horario próximo (24h, franjas cada 2h/compacto) */}
            {hourly.length > 0 && (
                <div className="px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000]">
                    <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] mb-1">
                        {t('b2b_location.hourly_24h_title', 'VENTANA HORARIA 24H (RÁFAGA · UV · IZAJE)')}
                    </div>
                    <div className="flex overflow-x-auto gap-1 pb-1 font-mono tabular-nums">
                        {hourly.slice(0, 12).map((h) => {
                            const craneBad = h.craneLiftGate !== 'GO';
                            return (
                                <div
                                    key={h.timeIso || h.localHourLabel}
                                    className={`shrink-0 px-2 py-1 border ${
                                        craneBad
                                            ? 'border-[#C68346] text-[#C68346]'
                                            : 'border-[#E2E8F0] dark:border-[#12151C] text-[#0F172A] dark:text-[#F3F4F6]'
                                    } text-[10px] rounded-none`}
                                >
                                    <div className="font-bold">{h.localHourLabel}</div>
                                    <div>
                                        {h.windGustKph ?? h.windKph ?? '--'} km/h
                                    </div>
                                    <div className="text-[#475569] dark:text-[#8A93A6]">
                                        UV {h.uvIndex ?? '--'} · {h.craneLiftGate}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* Pronóstico por día (hasta 7 días) */}
            {daily.length > 0 && (
                <div className="px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000]">
                    <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] mb-1">
                        {t('b2b_location.daily_forecast_title', 'PRONÓSTICO DIARIO (VIENTO · LLUVIA · UV)')}
                    </div>
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] font-mono tabular-nums text-[11px]">
                        {daily.map((d) => {
                            const hasLock =
                                d.craneLiftGate === 'NO_GO' ||
                                d.blastingGate === 'NO_GO' ||
                                d.haulAccessGate === 'NO_GO';
                            return (
                                <div
                                    key={d.dateIso}
                                    className={`py-1 flex items-center justify-between gap-2 ${
                                        hasLock
                                            ? 'text-[#C68346]'
                                            : 'text-[#0F172A] dark:text-[#F3F4F6]'
                                    }`}
                                >
                                    <span className="font-semibold">{d.dateIso.slice(5)}</span>
                                    <span>
                                        {d.tempMinC ?? '--'}/{d.tempMaxC ?? '--'}°C
                                    </span>
                                    <span>
                                        {d.gustMaxKph ?? d.windMaxKph ?? '--'} km/h
                                    </span>
                                    <span>{d.rainMm ?? 0}mm</span>
                                    <span>UV {d.uvMax ?? '--'}</span>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* Consulta de Auditoría Histórica por Fecha (Cualquier día desde 2000-01-01) */}
            <div className="px-fib-13 py-fib-13 bg-[#F8FAFC] dark:bg-[#07090D]">
                <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] mb-1">
                    {t('b2b_location.audit_date_title', 'AUDITORÍA HISTÓRICA (CUALQUIER FECHA)')}
                </div>
                <form
                    onSubmit={(e) => void handleQueryDate(e)}
                    autoComplete="off"
                    spellCheck={false}
                    className="flex items-center gap-fib-8"
                >
                    <input
                        type="date"
                        min="2000-01-01"
                        max={todayIso}
                        value={auditDate}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(e) => setAuditDate(e.target.value)}
                        aria-label={t('b2b_location.audit_date_aria', 'Seleccionar fecha a auditar')}
                        className="flex-1 min-w-0 px-2 py-1 text-[12px] font-mono tabular-nums bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none outline-none focus:border-[#00AEEF]"
                    />
                    <button
                        type="submit"
                        disabled={auditLoading || !auditDate}
                        title={t('b2b_location.audit_query_aria', 'Consultar registro histórico')}
                        aria-label={t('b2b_location.audit_query_aria', 'Consultar registro histórico')}
                        className={`${FLAT_ICON_BTN_CLASS} text-[#C68346]`}
                    >
                        <span className="material-symbols-outlined text-[18px]">search</span>
                    </button>
                    {auditResult?.record && (
                        <button
                            type="button"
                            onClick={() => void handleExportAuditCertificate()}
                            disabled={exportingAuditPdf}
                            title={t(
                                'b2b_location.audit_pdf_aria',
                                'Descargar Certificado de Auditoría PDF'
                            )}
                            aria-label={t(
                                'b2b_location.audit_pdf_aria',
                                'Descargar Certificado de Auditoría PDF'
                            )}
                            className={`${FLAT_ICON_BTN_CLASS} text-[#00AEEF]`}
                        >
                            <span className="material-symbols-outlined text-[18px]">
                                picture_as_pdf
                            </span>
                        </button>
                    )}
                </form>

                {auditLoading && (
                    <div className="mt-2">
                        <M3LinearProgress
                            indeterminate
                            ariaLabel={t(
                                'b2b_location.loading_audit_date',
                                'RECONSTRUYENDO REGISTRO HISTÓRICO'
                            )}
                        />
                    </div>
                )}

                {auditError && (
                    <div className="mt-1 text-[11px] font-mono text-[#C68346]">{auditError}</div>
                )}

                {auditResult?.record && (
                    <div className="mt-2 pt-2 border-t border-[#E2E8F0] dark:border-[#12151C] text-[11px] font-mono tabular-nums space-y-1">
                        <div className="flex items-center justify-between text-[#0F172A] dark:text-[#F3F4F6]">
                            <span className="font-bold">{auditResult.record.dateIso}</span>
                            <span className="text-[#00AEEF]">{auditResult.record.dataOrigin}</span>
                        </div>
                        <div className="text-[#475569] dark:text-[#8A93A6]">
                            {auditResult.record.weatherSummary.tempMinC ?? '--'}/
                            {auditResult.record.weatherSummary.tempMaxC ?? '--'}°C ·{' '}
                            {auditResult.record.weatherSummary.gustMaxKph ??
                                auditResult.record.weatherSummary.windMaxKph ??
                                '--'}{' '}
                            km/h · {auditResult.record.weatherSummary.rainMm ?? 0} mm · UV{' '}
                            {auditResult.record.weatherSummary.uvMax ?? '--'} ·{' '}
                            {t('b2b_location.quakes_count', 'SISMOS')}:{' '}
                            {auditResult.record.seismicEventsCount}
                        </div>
                        <div className="flex items-center gap-1 text-[10px] text-[#00AEEF]">
                            <span className="truncate select-text">
                                SHA256 {auditResult.record.recordSha256.slice(0, 16)}…
                            </span>
                            <CopyButton
                                value={auditResult.record.recordSha256}
                                title={t('b2b_location.copy_sha_aria', 'Copiar SHA-256')}
                            />
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};

export default FaenaEnvironmentalPanel;
