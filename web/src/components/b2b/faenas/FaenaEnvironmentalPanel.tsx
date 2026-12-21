import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
    OperationalGateEvaluation,
    OperationalGateStatus,
    SiteDailyAuditRecord,
    SiteEnvironmentalOperationsSnapshot,
    SiteSeismicEvent,
} from '../../../contracts/mining-projects.contracts';
import { b2bProjectsService } from '../../../services/b2bProjectsService';
import {
    downloadDailyOperationalBulletinPdf,
    downloadHistoricalAuditCertificatePdf,
} from '../../../core/geo/environmentalAuditPdfGenerator';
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
    onRefreshSnapshot?: () => void;
}

const FLAT_ICON_BTN_CLASS =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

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
        // Fallback ISO
    }
    return new Date().toISOString().slice(0, 10);
}

function formatChileDateTime(iso: string): string {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) {
        return iso.slice(0, 16).replace('T', ' ');
    }
    try {
        const parts = new Intl.DateTimeFormat('es-CL', {
            timeZone: 'America/Santiago',
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }).formatToParts(dt);
        const d = parts.find((p) => p.type === 'day')?.value;
        const m = parts.find((p) => p.type === 'month')?.value;
        const y = parts.find((p) => p.type === 'year')?.value;
        const hh = parts.find((p) => p.type === 'hour')?.value;
        const mm = parts.find((p) => p.type === 'minute')?.value;
        if (d && m && y && hh && mm) {
            return `${d}-${m}-${y} ${hh}:${mm}`;
        }
    } catch {
        // Fallback si Intl timeZone no está disponible
    }
    return iso.slice(0, 16).replace('T', ' ');
}

function formatIsoDateChile(dateIso: string): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateIso);
    if (!m) return dateIso;
    return `${m[3]}-${m[2]}-${m[1]}`;
}

function formatIsoDayMonth(dateIso: string): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateIso);
    if (!m) return dateIso.slice(5);
    return `${m[3]}-${m[2]}`;
}

function getGateTitleKey(code: OperationalGateEvaluation['code']): [string, string] {
    switch (code) {
        case 'CRANE_LIFT':
            return ['b2b_location.gate_crane', 'IZAJE / GRÚAS'];
        case 'BLASTING':
            return ['b2b_location.gate_blasting', 'TRONADURA (DS 132)'];
        case 'FIELD_CREW':
            return ['b2b_location.gate_crew', 'PERSONAL / RADIACIÓN UV'];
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

function formatGateStatusLabel(
    status: OperationalGateStatus,
    t: (key: string, fallback: string) => string
): string {
    switch (status) {
        case 'GO':
            return t('b2b_location.gate_go', 'APTO');
        case 'ATTENTION':
            return t('b2b_location.gate_attention_clear', 'PRECAUCIÓN');
        case 'NO_GO':
            return t('b2b_location.gate_nogo_clear', 'DETENIDO');
        default:
            return t('b2b_location.gate_attention_clear', 'PRECAUCIÓN');
    }
}

function formatSeismicIntensityLabel(
    mmi: number,
    t: (key: string, fallback: string) => string
): string {
    if (mmi >= 5.5) {
        return t('b2b_location.seismic_intensity_strong', 'FUERTE');
    }
    if (mmi >= 3.5) {
        return t('b2b_location.seismic_intensity_moderate', 'MODERADA');
    }
    return t('b2b_location.seismic_intensity_light', 'LEVE');
}

function formatAuditOriginLabel(
    origin: SiteDailyAuditRecord['dataOrigin'],
    t: (key: string, fallback: string) => string
): string {
    switch (origin) {
        case 'LIVE_GOOGLE_WEATHER':
            return t('b2b_location.audit_origin_live', 'CLIMA EN VIVO');
        case 'HISTORICAL_ERA5_REANALYSIS':
            return t('b2b_location.audit_origin_hist', 'REGISTRO HISTÓRICO');
        case 'MIXED':
            return t('b2b_location.audit_origin_mixed', 'REGISTRO CONSOLIDADO');
        default:
            return t('b2b_location.audit_origin_hist', 'REGISTRO HISTÓRICO');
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
            if (!res.record) {
                setAuditResult(null);
                setAuditError(
                    t('b2b_location.audit_date_empty', '[Información técnica no declarada en ficha]')
                );
                return;
            }
            setAuditResult({
                record: res.record,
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
                    : t('b2b_location.history_csv_err', 'No se pudo descargar el historial.')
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
                    : t('b2b_location.bulletin_pdf_err', 'No se pudo generar el boletín diario.')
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
                    : t('b2b_location.audit_pdf_err', 'No se pudo generar el certificado.')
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
                        'CARGANDO DATOS OPERATIVOS'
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
                <div className="px-fib-13 h-12 bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between gap-fib-8">
                    <span className="text-data-dense font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_location.seismic_header_short', 'SISMOS · 250 KM')}
                    </span>
                    <span className="text-data-dense font-mono font-bold tabular-nums text-[#475569] dark:text-[#8A93A6]">
                        {events.length}
                    </span>
                </div>

                {postSeismicActive && (
                    <div className="px-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000]">
                        <div className="flex items-center gap-fib-8 text-body-main font-mono font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                            <span className="material-symbols-outlined text-[20px] text-[#C68346]">
                                warning
                            </span>
                            {t(
                                'b2b_location.post_seismic_title',
                                'DS 132 · REVISIÓN POST-SISMO REQUERIDA'
                            )}
                        </div>
                        <div className="mt-1 text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                            {t(
                                'b2b_location.post_seismic_checklist',
                                '1. Taludes y planchones · 2. Fortificación · 3. Acopios · 4. Accesos'
                            )}
                        </div>
                    </div>
                )}

                {events.length === 0 ? (
                    <div className="px-fib-13 py-fib-21 text-body-main font-mono text-[#475569] dark:text-[#8A93A6]">
                        {t(
                            'b2b_location.no_seismic_events_clear',
                            'Sin sismos de magnitud 2.5 o superior en los últimos 7 días.'
                        )}
                    </div>
                ) : (
                    events.slice(0, 12).map((ev) => {
                        const isPost = ev.postSeismicChecklistRequired;
                        const providerLabel =
                            ev.sourceProvider === 'CSN_CHILE'
                                ? t('b2b_location.seismic_csn', 'Centro Sismológico Nacional')
                                : t('b2b_location.seismic_intl', 'Red Sísmica Oficial');
                        return (
                            <div
                                key={ev.eventId}
                                className={`border-l-[3px] ${
                                    isPost ? 'border-l-[#C68346]' : 'border-l-transparent'
                                } px-fib-13 py-fib-13 bg-[#F8FAFC] dark:bg-[#07090D] space-y-1`}
                            >
                                <div className="flex items-center justify-between gap-fib-8 font-mono tabular-nums">
                                    <span className="inline-flex items-center gap-1.5 text-body-main font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                                        {isPost && (
                                            <span className="material-symbols-outlined text-[18px] text-[#C68346]">
                                                warning
                                            </span>
                                        )}
                                        {t('b2b_location.magnitude_label', 'Magnitud')}{' '}
                                        {ev.magnitude.toFixed(1)}
                                    </span>
                                    <span className="text-data-dense text-[#475569] dark:text-[#8A93A6]">
                                        {formatChileDateTime(ev.occurredAtIso)}
                                    </span>
                                </div>
                                <div className="text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                    {ev.place}
                                </div>
                                <div className="flex items-center gap-fib-13 flex-wrap text-data-dense font-mono tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                    <span>
                                        {t('b2b_location.epicenter_clear', 'Distancia')}:{' '}
                                        {ev.epicentralDistanceKm.toFixed(1)} km
                                    </span>
                                    <span>
                                        {t('b2b_location.depth_clear', 'Profundidad')}:{' '}
                                        {ev.depthKm.toFixed(0)} km
                                    </span>
                                    <span className="font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_location.intensity_clear', 'Intensidad')}:{' '}
                                        {formatSeismicIntensityLabel(ev.estimatedMmi, t)}
                                    </span>
                                    <span>{providerLabel}</span>
                                </div>
                            </div>
                        );
                    })
                )}
            </div>
        );
    }

    // Sub-vista: CLIMA Y OPERACIÓN
    const gates = snapshot?.operationalGates || [];
    const solar = snapshot?.solarWindow;
    const aq = snapshot?.airQuality;
    const geo = snapshot?.geologicalHazards;
    const hourly = snapshot?.hourlyForecast24h || [];
    const daily = snapshot?.dailyForecast7d || [];

    return (
        <div className="flex flex-col divide-y divide-[#E2E8F0] dark:divide-[#12151C] rounded-none shadow-none">
            {/* Cabecera acciones rápidas (sin botón refresh duplicado) */}
            <div className="px-fib-13 h-12 bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between gap-fib-8">
                <span className="text-data-dense font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                    {t('b2b_location.ops_climate_header_short', 'CLIMA Y OPERACIÓN')}
                </span>
                <div className="flex items-center shrink-0">
                    <button
                        type="button"
                        onClick={() => void handleExportBulletinPdf()}
                        disabled={!snapshot || exportingBulletin}
                        title={t(
                            'b2b_location.bulletin_pdf_aria',
                            'Descargar Boletín Diario de Operación (PDF)'
                        )}
                        aria-label={t(
                            'b2b_location.bulletin_pdf_aria',
                            'Descargar Boletín Diario de Operación (PDF)'
                        )}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">description</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => void handleExportCsv()}
                        disabled={exportingCsv}
                        title={t(
                            'b2b_location.history_csv_aria',
                            'Descargar historial climático en planilla'
                        )}
                        aria-label={t(
                            'b2b_location.history_csv_aria',
                            'Descargar historial climático en planilla'
                        )}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">download</span>
                    </button>
                </div>
            </div>

            {snapshot?.publicAlerts && snapshot.publicAlerts.length > 0 && (
                <div className="px-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] space-y-1">
                    {snapshot.publicAlerts.slice(0, 2).map((al) => (
                        <div
                            key={al.id}
                            className="flex items-center gap-fib-8 text-body-main font-mono font-bold text-[#0F172A] dark:text-[#F3F4F6]"
                        >
                            <span className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0">
                                warning
                            </span>
                            <span className="truncate">{al.title}</span>
                        </div>
                    ))}
                </div>
            )}

            {/* 4 Compuertas Operativas en lista plana hairline (Color por Excepción ISA-101) */}
            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                {gates.map((g) => {
                    const [titleKey, fallbackTitle] = getGateTitleKey(g.code);
                    const isAlert = g.status !== 'GO';
                    const primaryReason = g.summary || g.detail;
                    const showMetric =
                        Boolean(g.triggerMetric) &&
                        g.triggerMetric !== primaryReason &&
                        !primaryReason.includes(g.triggerMetric || '');
                    const showExtraDetail =
                        Boolean(g.summary) &&
                        Boolean(g.detail) &&
                        g.detail !== g.summary &&
                        isAlert;

                    return (
                        <div
                            key={g.code}
                            className={`border-l-[3px] ${
                                isAlert ? 'border-l-[#C68346]' : 'border-l-transparent'
                            } px-fib-13 py-fib-13 bg-[#F8FAFC] dark:bg-[#07090D]`}
                        >
                            <div className="flex items-center justify-between gap-fib-8">
                                <span className="inline-flex items-center gap-fib-8 text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                                    <span
                                        className={`material-symbols-outlined text-[18px] ${
                                            isAlert
                                                ? 'text-[#C68346]'
                                                : 'text-[#475569] dark:text-[#8A93A6]'
                                        }`}
                                    >
                                        {getGateIcon(g.code)}
                                    </span>
                                    {t(titleKey, fallbackTitle)}
                                </span>
                                <span className="inline-flex items-center gap-1 text-data-dense font-mono font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                    {isAlert ? (
                                        <span className="material-symbols-outlined text-[18px] text-[#C68346]">
                                            warning
                                        </span>
                                    ) : (
                                        <span className="material-symbols-outlined text-[18px] text-[#00AEEF]">
                                            check
                                        </span>
                                    )}
                                    {formatGateStatusLabel(g.status, t)}
                                </span>
                            </div>

                            <div className="text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6] mt-1 leading-snug">
                                {primaryReason}
                            </div>

                            {showMetric && (
                                <div className="text-data-dense font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] mt-1">
                                    {g.triggerMetric}
                                </div>
                            )}

                            {showExtraDetail && (
                                <div className="text-data-dense text-[#475569] dark:text-[#8A93A6] mt-1 leading-snug">
                                    {g.detail}
                                </div>
                            )}

                            {g.nextGoWindowLocal && (
                                <div className="text-data-dense font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6] mt-1 tabular-nums">
                                    {t('b2b_location.next_go_window_clear', 'PRÓXIMA HORA APTA')}:{' '}
                                    {g.nextGoWindowLocal}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            {/* Luz solar + Calidad del aire + Contexto territorial */}
            {(solar || aq || geo) && (
                <div className="px-fib-13 py-fib-13 bg-[#F8FAFC] dark:bg-[#07090D] space-y-fib-8 text-data-dense font-mono tabular-nums">
                    {solar && (
                        <div className="flex items-center justify-between gap-fib-8 flex-wrap text-[#475569] dark:text-[#8A93A6]">
                            <span className="inline-flex items-center gap-1.5 text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                                <span className="material-symbols-outlined text-[18px] text-[#475569] dark:text-[#8A93A6]">
                                    wb_sunny
                                </span>
                                {t('b2b_location.daylight_label', 'Luz día')}: {solar.sunriseLocal}–
                                {solar.sunsetLocal} ({solar.daylightHours}h)
                            </span>
                            <span>
                                {t('b2b_location.glare_clear', 'SOL DE FRENTE EN RUTA')}:{' '}
                                {solar.glareRiskMorningLocal}
                            </span>
                        </div>
                    )}

                    {aq && (
                        <div
                            className={`flex items-center justify-between gap-fib-8 flex-wrap ${
                                aq.dustAlert
                                    ? 'border-l-[3px] border-l-[#C68346] pl-fib-8 text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                    : 'text-[#475569] dark:text-[#8A93A6]'
                            }`}
                        >
                            <span>
                                {t('b2b_location.air_quality_clear', 'CALIDAD DEL AIRE')}:{' '}
                                {aq.dustAlert
                                    ? t('b2b_location.dust_alert', 'ALERTA POLVO')
                                    : t('b2b_location.air_normal', 'NORMAL')}{' '}
                                · MP10 {aq.pm10UgM3 ?? '--'} · MP2.5 {aq.pm25UgM3 ?? '--'} µg/m³
                            </span>
                        </div>
                    )}

                    {geo && (
                        <div
                            className={`flex items-center justify-between gap-fib-8 flex-wrap ${
                                geo.volcanoProximityAlert
                                    ? 'border-l-[3px] border-l-[#C68346] pl-fib-8 text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                    : 'text-[#475569] dark:text-[#8A93A6]'
                            }`}
                        >
                            <span className="truncate">
                                {t('b2b_location.nearest_volcano', 'Volcán cercano')}:{' '}
                                {geo.nearestVolcanoName} ({geo.nearestVolcanoDistanceKm} km)
                            </span>
                            <span className="truncate">{geo.hydroBasinName}</span>
                        </div>
                    )}
                </div>
            )}

            {/* Pronóstico horario próximo (24h) — tira hairline plana sin cajas bordeadas */}
            {hourly.length > 0 && (
                <div className="bg-[#F8FAFC] dark:bg-[#07090D]">
                    <div className="px-fib-13 pt-fib-13 pb-fib-8 text-data-dense font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_location.hourly_24h_clear', 'PRÓXIMAS 24 HORAS (VIENTO · UV · IZAJE)')}
                    </div>
                    <div className="flex overflow-x-auto divide-x divide-[#E2E8F0] dark:divide-[#12151C] border-t border-[#E2E8F0] dark:border-[#12151C] font-mono tabular-nums">
                        {hourly.slice(0, 12).map((h) => {
                            const craneBad = h.craneLiftGate !== 'GO';
                            return (
                                <div
                                    key={h.timeIso || h.localHourLabel}
                                    className={`shrink-0 px-fib-13 py-fib-13 border-t-[3px] ${
                                        craneBad
                                            ? 'border-t-[#C68346] bg-[#FFFFFF] dark:bg-[#000000]'
                                            : 'border-t-transparent bg-[#F8FAFC] dark:bg-[#07090D]'
                                    }`}
                                >
                                    <div className="font-bold text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                                        {h.localHourLabel}
                                    </div>
                                    <div className="text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                                        {h.windGustKph ?? h.windKph ?? '--'} km/h
                                    </div>
                                    <div className="text-data-dense text-[#475569] dark:text-[#8A93A6]">
                                        UV {h.uvIndex ?? '--'} ·{' '}
                                        {formatGateStatusLabel(h.craneLiftGate, t)}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* Pronóstico por día (hasta 7 días) */}
            {daily.length > 0 && (
                <div className="px-fib-13 py-fib-13 bg-[#F8FAFC] dark:bg-[#07090D]">
                    <div className="text-data-dense font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] mb-fib-8">
                        {t('b2b_location.daily_forecast_title', 'PRONÓSTICO DIARIO (VIENTO · LLUVIA · UV)')}
                    </div>
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] font-mono tabular-nums text-data-dense">
                        {daily.map((d) => {
                            const hasLock =
                                d.craneLiftGate === 'NO_GO' ||
                                d.blastingGate === 'NO_GO' ||
                                d.haulAccessGate === 'NO_GO';
                            return (
                                <div
                                    key={d.dateIso}
                                    className={`py-fib-8 border-l-[3px] pl-fib-8 flex items-center justify-between gap-fib-8 ${
                                        hasLock
                                            ? 'border-l-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                            : 'border-l-transparent text-[#0F172A] dark:text-[#F3F4F6]'
                                    }`}
                                >
                                    <span className="font-semibold">
                                        {formatIsoDayMonth(d.dateIso)}
                                    </span>
                                    <span>
                                        {d.tempMinC ?? '--'}/{d.tempMaxC ?? '--'}°C
                                    </span>
                                    <span>
                                        {d.gustMaxKph ?? d.windMaxKph ?? '--'} km/h
                                    </span>
                                    <span>{d.rainMm ?? 0} mm</span>
                                    <span>UV {d.uvMax ?? '--'}</span>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* Consulta de Registro Histórico por Fecha */}
            <div className="px-fib-13 py-fib-13 bg-[#F8FAFC] dark:bg-[#07090D]">
                <div className="text-data-dense font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] mb-fib-8">
                    {t('b2b_location.audit_date_clear', 'CONSULTA HISTÓRICA POR FECHA')}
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
                        aria-label={t('b2b_location.audit_date_aria', 'Seleccionar fecha a consultar')}
                        className="flex-1 min-w-0 min-h-[48px] px-fib-13 py-fib-8 text-body-main font-mono tabular-nums bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none outline-none focus:border-[#00AEEF]"
                    />
                    <button
                        type="submit"
                        disabled={auditLoading || !auditDate}
                        title={t('b2b_location.audit_query_aria', 'Consultar registro histórico')}
                        aria-label={t('b2b_location.audit_query_aria', 'Consultar registro histórico')}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px] text-[#C68346]">
                            search
                        </span>
                    </button>
                    {auditResult?.record && (
                        <button
                            type="button"
                            onClick={() => void handleExportAuditCertificate()}
                            disabled={exportingAuditPdf}
                            title={t(
                                'b2b_location.audit_pdf_aria',
                                'Descargar Certificado Histórico PDF'
                            )}
                            aria-label={t(
                                'b2b_location.audit_pdf_aria',
                                'Descargar Certificado Histórico PDF'
                            )}
                            className={FLAT_ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px] text-[#00AEEF]">
                                picture_as_pdf
                            </span>
                        </button>
                    )}
                </form>

                {auditLoading && (
                    <div className="mt-fib-8">
                        <M3LinearProgress
                            indeterminate
                            ariaLabel={t(
                                'b2b_location.loading_audit_date',
                                'CONSULTANDO REGISTRO HISTÓRICO'
                            )}
                        />
                    </div>
                )}

                {auditError && (
                    <div className="mt-fib-8 border-l-[3px] border-l-[#C68346] pl-fib-8 text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                        {auditError}
                    </div>
                )}

                {auditResult?.record && (
                    <div className="mt-fib-13 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C] text-data-dense font-mono tabular-nums space-y-1">
                        <div className="flex items-center justify-between text-[#0F172A] dark:text-[#F3F4F6]">
                            <span className="font-bold text-body-main">
                                {formatIsoDateChile(auditResult.record.dateIso)}
                            </span>
                            <span className="text-data-dense font-semibold text-[#475569] dark:text-[#8A93A6]">
                                {formatAuditOriginLabel(auditResult.record.dataOrigin, t)}
                            </span>
                        </div>
                        <div className="text-body-main text-[#475569] dark:text-[#8A93A6]">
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
                    </div>
                )}
            </div>
        </div>
    );
};

export default FaenaEnvironmentalPanel;
