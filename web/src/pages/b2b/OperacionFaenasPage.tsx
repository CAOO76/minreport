import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import { cn } from '../../utils/cn';
import M3LinearProgress from '../../components/common/M3LinearProgress';
import { SovereignGeoMapLazy } from '../../components/geo/SovereignGeoMapLazy';
import { StaffService, type B2BMemberRecord } from '../../services/StaffService';
import { b2bProjectsService } from '../../services/b2bProjectsService';
import type {
    ComplianceAlert,
    MiningProjectProfile,
} from '../../contracts/mining-projects.contracts';

const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

export const OperacionFaenasPage: React.FC = () => {
    const { t } = useTranslation();
    const { user, currentAccount } = useAuth();
    const accountId = currentAccount?.id || '';

    const [projects, setProjects] = useState<MiningProjectProfile[]>([]);
    const [alerts, setAlerts] = useState<ComplianceAlert[]>([]);
    const [roster, setRoster] = useState<B2BMemberRecord[]>([]);
    const [selectedSiteId, setSelectedSiteId] = useState<string>('ALL_ASSIGNED');
    const [loading, setLoading] = useState(true);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    const loadData = useCallback(async () => {
        if (!accountId) return;
        setLoading(true);
        setErrorMsg(null);
        try {
            const [assignedRes, staffRes, alertsRes] = await Promise.all([
                b2bProjectsService.listAssignedProjects(accountId),
                StaffService.listMembers(accountId).catch(() => []),
                b2bProjectsService.listComplianceAlerts({ accountId }).catch(() => []),
            ]);
            setProjects(assignedRes.projects);
            const mergedAlerts =
                assignedRes.alerts && assignedRes.alerts.length > 0
                    ? assignedRes.alerts
                    : alertsRes;
            const assignedIds = new Set(assignedRes.projects.map((p) => p.projectId));
            setAlerts(mergedAlerts.filter((a) => assignedIds.has(a.projectId)));
            setRoster(staffRes);
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_operacion.err_load_assigned'));
        } finally {
            setLoading(false);
        }
    }, [accountId]);

    useEffect(() => {
        void loadData();
    }, [loadData]);

    const visibleProjects = useMemo(() => {
        if (selectedSiteId === 'ALL_ASSIGNED') return projects;
        return projects.filter((p) => p.projectId === selectedSiteId);
    }, [projects, selectedSiteId]);

    const visibleAlerts = useMemo(() => {
        if (selectedSiteId === 'ALL_ASSIGNED') return alerts;
        return alerts.filter((a) => a.projectId === selectedSiteId);
    }, [alerts, selectedSiteId]);

    const visibleRoster = useMemo(() => {
        if (selectedSiteId === 'ALL_ASSIGNED') return roster;
        return roster.filter((m) => {
            const ids = (m as any).assignedProjectIds as string[] | undefined;
            if (!Array.isArray(ids) || ids.length === 0) return false;
            return ids.includes(selectedSiteId);
        });
    }, [roster, selectedSiteId]);

    const selectedProjectObj = useMemo(
        () => projects.find((p) => p.projectId === selectedSiteId) || null,
        [projects, selectedSiteId]
    );

    const activeCount = useMemo(
        () => projects.filter((p) => p.operationalStatus === 'ACTIVE').length,
        [projects]
    );
    const criticalAlertsCount = useMemo(
        () => visibleAlerts.filter((a) => a.severity === 'CRITICAL').length,
        [visibleAlerts]
    );

    if (!currentAccount) return null;

    return (
        <div className="max-w-7xl mx-auto py-fib-21 px-fib-13 sm:px-fib-21 space-y-fib-21 font-sans select-none bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6]">
            {/* CABECERA ZERO-LAYER + SELECTOR CONTEXTUAL MULTI-FAENA */}
            <header className="border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-21 flex flex-col md:flex-row md:items-end justify-between gap-fib-13">
                <div>
                    <span className="block font-mono text-microcopy uppercase text-[#C68346] mb-fib-8">
                        {t('b2b_operacion.kicker')}
                    </span>
                    <h1 className="text-h1-header font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_operacion.title')}
                    </h1>
                </div>

                <div className="flex flex-wrap items-center gap-fib-13">
                    <select
                        aria-label={t('b2b_operacion.filter_aria')}
                        value={selectedSiteId}
                        onChange={(e) => setSelectedSiteId(e.target.value)}
                        className="min-h-[48px] px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#07090D] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none cursor-pointer"
                    >
                        <option value="ALL_ASSIGNED">
                            {t('b2b_operacion.filter_all', { count: projects.length })}
                        </option>
                        {projects.map((p) => (
                            <option key={p.projectId} value={p.projectId}>
                                {p.projectName} {p.projectCode ? `[${p.projectCode}]` : ''}
                            </option>
                        ))}
                    </select>
                    <button
                        type="button"
                        onClick={() => void loadData()}
                        title={t('b2b_faenas.btn_refresh')}
                        aria-label={t('b2b_faenas.btn_refresh')}
                        className={FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[20px]">refresh</span>
                    </button>
                </div>
            </header>

            {loading && <M3LinearProgress indeterminate ariaLabel={t('b2b_operacion.title')} />}

            {errorMsg && (
                <div className="p-fib-13 border border-[#C68346] bg-[#C68346]/10 font-mono text-data-dense text-[#C68346] rounded-none">
                    {errorMsg}
                </div>
            )}

            {/* KPIs OPERACIONALES TABULAR-NUMS */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-fib-13">
                <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 rounded-none">
                    <span className="block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_operacion.kpi_sites')}
                    </span>
                    <span className="block text-kpi-display font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                        {projects.length}
                    </span>
                </div>
                <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 rounded-none">
                    <span className="block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_operacion.kpi_active')}
                    </span>
                    <span className="block text-kpi-display font-mono tabular-nums text-[#00AEEF]">
                        {activeCount}
                    </span>
                </div>
                <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 rounded-none">
                    <span className="block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_operacion.kpi_alerts')}
                    </span>
                    <span
                        className={cn(
                            'block text-kpi-display font-mono tabular-nums',
                            criticalAlertsCount > 0
                                ? 'text-[#C68346]'
                                : 'text-[#0F172A] dark:text-[#F3F4F6]'
                        )}
                    >
                        {criticalAlertsCount}
                    </span>
                </div>
                <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 rounded-none">
                    <span className="block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_operacion.kpi_field_staff')}
                    </span>
                    <span className="block text-kpi-display font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                        {visibleRoster.length}
                    </span>
                </div>
            </div>

            {/* MACRO-LAYOUT PROPORCIÓN ÁUREA (61.8% FAENAS + NÓMINA / 38.2% ALERTAS) */}
            <div className="phi-elastic-grid items-start">
                <div className="space-y-fib-21 min-w-0">
                    {/* ESTADO REGULATORIO DE FAENAS ASIGNADAS */}
                    <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] rounded-none">
                        <header className="px-fib-21 py-fib-13 bg-[#F8FAFC] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between">
                            <h2 className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_operacion.sec_sites')}
                            </h2>
                            <span className="font-mono text-microcopy tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                {visibleProjects.length}
                            </span>
                        </header>
                        {!loading && visibleProjects.length === 0 ? (
                            <div className="p-fib-21 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                                {t('b2b_operacion.empty_sites')}
                            </div>
                        ) : (
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                {visibleProjects.map((proj) => {
                                    const isActing = Boolean(
                                        user?.uid &&
                                            proj.actingManagerUid === user.uid &&
                                            proj.primaryManagerUid !== user.uid
                                    );
                                    return (
                                        <div
                                            key={proj.projectId}
                                            className={cn(
                                                'p-fib-21 space-y-fib-8 border-l-[3px]',
                                                proj.operationalStatus === 'ACTIVE'
                                                    ? 'border-l-[#00AEEF]'
                                                    : 'border-l-[#C68346]'
                                            )}
                                        >
                                            <div className="flex flex-wrap items-center justify-between gap-fib-8">
                                                <div>
                                                    <h3 className="text-h2-section font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                                                        {proj.projectName}
                                                    </h3>
                                                    <p className="font-mono text-microcopy text-[#475569] dark:text-[#8A93A6] tabular-nums">
                                                        CL · {proj.commune || '—'},{' '}
                                                        {proj.region || '—'} ·{' '}
                                                        {t(
                                                            `b2b_faenas.stage_${proj.regulatoryStage}`
                                                        )}
                                                    </p>
                                                </div>
                                                <div className="flex items-center gap-fib-8 font-mono text-microcopy uppercase">
                                                    <span className="text-[#475569] dark:text-[#8A93A6]">
                                                        {isActing
                                                            ? t('b2b_operacion.acting_badge')
                                                            : t('b2b_operacion.primary_badge')}
                                                    </span>
                                                    <span
                                                        className={cn(
                                                            'font-bold',
                                                            proj.operationalStatus === 'ACTIVE'
                                                                ? 'text-[#00AEEF]'
                                                                : 'text-[#C68346]'
                                                        )}
                                                    >
                                                        {t(
                                                            `b2b_faenas.status_${proj.operationalStatus}`
                                                        )}
                                                    </span>
                                                </div>
                                            </div>
                                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-fib-8 font-mono text-microcopy tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                                <div>
                                                    {t('b2b_operacion.tpm_short')}:{' '}
                                                    <span className="text-[#0F172A] dark:text-[#F3F4F6]">
                                                        {proj.sernageomin?.authorizedMonthlyTpm ??
                                                            '—'}
                                                    </span>
                                                </div>
                                                <div>
                                                    {t('b2b_operacion.enami_short')}:{' '}
                                                    <span className="text-[#0F172A] dark:text-[#F3F4F6]">
                                                        {proj.enamiPadron?.enrolled
                                                            ? proj.enamiPadron.padronNumber ||
                                                              t(
                                                                  'b2b_operacion.enami_active_fallback'
                                                              )
                                                            : '—'}
                                                    </span>
                                                </div>
                                                <div>
                                                    {t('b2b_operacion.legal_expiry_short')}{' '}
                                                    <span className="text-[#0F172A] dark:text-[#F3F4F6]">
                                                        {proj.effectiveLegalExpiryDate || '—'}
                                                    </span>
                                                </div>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </section>

                    {/* MAPA SOBERANO SI HAY FAENA PUNTUAL SELECCIONADA */}
                    {selectedProjectObj?.geoFix && (
                        <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] p-fib-21 rounded-none">
                            <SovereignGeoMapLazy
                                fix={selectedProjectObj.geoFix}
                                interactive={false}
                                heightPx={240}
                                label={selectedProjectObj.projectName}
                            />
                        </section>
                    )}

                    {/* NÓMINA DE TERRENO ACOTADA A SUS FAENAS */}
                    <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] rounded-none">
                        <header className="px-fib-21 py-fib-13 bg-[#F8FAFC] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between">
                            <h2 className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_operacion.sec_roster')}
                            </h2>
                            <div className="flex items-center gap-fib-8">
                                <span className="font-mono text-microcopy tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                    {visibleRoster.length}
                                </span>
                                <Link
                                    to="/operacion/equipo"
                                    title={t('core_shell.nav_operacion_equipo')}
                                    aria-label={t('core_shell.nav_operacion_equipo')}
                                    className={FLAT_ICON_BTN}
                                >
                                    <span className="material-symbols-outlined text-[20px]">groups</span>
                                </Link>
                            </div>
                        </header>
                        {visibleRoster.length === 0 ? (
                            <div className="p-fib-21 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                                {t('b2b_operacion.empty_roster')}
                            </div>
                        ) : (
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                {visibleRoster.map((m) => {
                                    const isField =
                                        (m as any).b2bScope === 'FIELD_WORKER' ||
                                        String(m.email || '').endsWith('@internal.minreport.local');
                                    return (
                                        <div
                                            key={m.uid}
                                            className="px-fib-21 py-fib-13 flex flex-wrap items-center justify-between gap-fib-8 font-mono tabular-nums"
                                        >
                                            <div className="min-w-0">
                                                <div className="font-sans font-semibold text-data-dense text-[#0F172A] dark:text-[#F3F4F6]">
                                                    {m.fullName}
                                                </div>
                                                <div className="text-microcopy text-[#475569] dark:text-[#8A93A6]">
                                                    {m.jobTitle || m.role}
                                                    {m.taxId ? ` · CL ${m.taxId}` : ''}
                                                    {m.phoneE164 ? ` · ${m.phoneE164}` : ''}
                                                </div>
                                            </div>
                                            <span className="text-microcopy uppercase text-[#00AEEF]">
                                                {isField
                                                    ? t('b2b_operacion.channel_app')
                                                    : t('b2b_operacion.channel_web')}
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </section>
                </div>

                {/* ÁREA MENOR (38.2%): ALERTAS ACTIVAS DE MIS FAENAS */}
                <aside className="space-y-fib-21 min-w-0">
                    <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] rounded-none">
                        <header className="px-fib-21 py-fib-13 bg-[#F8FAFC] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between">
                            <h2 className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_operacion.sec_alerts')}
                            </h2>
                            <span className="font-mono text-microcopy tabular-nums text-[#C68346]">
                                {visibleAlerts.length}
                            </span>
                        </header>
                        {visibleAlerts.length === 0 ? (
                            <div className="p-fib-21 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                                {t('b2b_faenas.no_alerts')}
                            </div>
                        ) : (
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] max-h-[540px] overflow-y-auto">
                                {visibleAlerts.map((al) => (
                                    <div
                                        key={al.alertId}
                                        className={cn(
                                            'px-fib-13 py-fib-13 font-mono space-y-fib-8 border-l-[3px]',
                                            al.severity === 'CRITICAL'
                                                ? 'border-l-[#C68346]'
                                                : al.severity === 'ATTENTION'
                                                  ? 'border-l-[#00AEEF]'
                                                  : 'border-l-transparent'
                                        )}
                                    >
                                        <div className="flex items-center justify-between gap-fib-8 text-microcopy tabular-nums">
                                            <span className="uppercase text-[#475569] dark:text-[#8A93A6]">
                                                {al.category}
                                            </span>
                                            <span
                                                className={
                                                    al.severity === 'CRITICAL'
                                                        ? 'text-[#C68346] font-bold'
                                                        : 'text-[#00AEEF]'
                                                }
                                            >
                                                {al.dueDate} ({al.daysRemaining}d)
                                            </span>
                                        </div>
                                        <div className="text-data-dense font-sans text-[#0F172A] dark:text-[#F3F4F6]">
                                            {al.title}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>
                </aside>
            </div>
        </div>
    );
};

export default OperacionFaenasPage;
