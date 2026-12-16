import React, { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import { cn } from '../../utils/cn';
import M3LinearProgress from '../../components/common/M3LinearProgress';
import FaenasListPanel from '../../components/b2b/faenas/FaenasListPanel';
import FaenaOverviewTab from '../../components/b2b/faenas/FaenaOverviewTab';
import FaenaDominioTab from '../../components/b2b/faenas/FaenaDominioTab';
import FaenaPatenteTab from '../../components/b2b/faenas/FaenaPatenteTab';
import FaenaTipoUsoTab from '../../components/b2b/faenas/FaenaTipoUsoTab';
import FaenaInstrumentoTab from '../../components/b2b/faenas/FaenaInstrumentoTab';
import {
    extractCoordsFromProject,
    extractUtmFromProject,
    FAENAS_FLAT_ICON_BTN,
    hasProjectLocation,
    resolveInstrumentCategory,
    type FaenaTab,
} from '../../components/b2b/faenas/faenasFormTypes';
import { StaffService, type B2BMemberRecord } from '../../services/StaffService';
import {
    b2bProjectsService,
    type MiningProjectDetailResponse,
} from '../../services/b2bProjectsService';
import type {
    ComplianceAlert,
    MiningProjectProfile,
} from '../../contracts/mining-projects.contracts';

const FaenaLocationTabLazy = React.lazy(
    () => import('../../components/b2b/faenas/FaenaLocationTab')
);

export const OperacionFaenasPage: React.FC = () => {
    const { t } = useTranslation();
    const { currentAccount } = useAuth();
    const accountId = currentAccount?.id || '';
    const accountTaxId = String((currentAccount as any)?.taxId || '');

    const [projects, setProjects] = useState<MiningProjectProfile[]>([]);
    const [alerts, setAlerts] = useState<ComplianceAlert[]>([]);
    const [roster, setRoster] = useState<B2BMemberRecord[]>([]);
    const [selectedProjectId, setSelectedProjectId] = useState<string>('');
    const [detail, setDetail] = useState<MiningProjectDetailResponse | null>(null);
    const [activeTab, setActiveTab] = useState<FaenaTab>('OVERVIEW');
    const [loadingList, setLoadingList] = useState(true);
    const [loadingDetail, setLoadingDetail] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    const loadData = useCallback(async () => {
        if (!accountId) return;
        setLoadingList(true);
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
            setLoadingList(false);
        }
    }, [accountId, t]);

    const loadProjectDetail = useCallback(
        async (pid: string) => {
            if (!accountId || !pid) {
                setDetail(null);
                return;
            }
            setLoadingDetail(true);
            setErrorMsg(null);
            try {
                const det = await b2bProjectsService.getProjectDetail(pid, accountId);
                setDetail(det);
            } catch (err: any) {
                setErrorMsg(err?.message || t('b2b_faenas.err_load_detail'));
            } finally {
                setLoadingDetail(false);
            }
        },
        [accountId, t]
    );

    useEffect(() => {
        void loadData();
    }, [loadData]);

    useEffect(() => {
        if (selectedProjectId) {
            setActiveTab('OVERVIEW');
            void loadProjectDetail(selectedProjectId);
        } else {
            setDetail(null);
        }
    }, [selectedProjectId, loadProjectDetail]);

    const projectAlerts = useMemo(() => {
        if (!selectedProjectId) return [];
        if (detail?.alerts && detail.alerts.length > 0) return detail.alerts;
        return alerts.filter((a) => a.projectId === selectedProjectId);
    }, [alerts, detail?.alerts, selectedProjectId]);

    const selectedProjectRoster = useMemo(() => {
        if (!selectedProjectId) return roster;
        return roster.filter((m) => {
            const ids = (m as any).assignedProjectIds as string[] | undefined;
            if (!Array.isArray(ids) || ids.length === 0) return false;
            return ids.includes(selectedProjectId);
        });
    }, [roster, selectedProjectId]);

    if (!currentAccount) return null;

    // Vista 1: Listado de Faenas Asignadas (Cero cajas, nominal silencioso)
    if (!selectedProjectId) {
        return (
            <div className="max-w-7xl mx-auto py-fib-21 px-fib-13 sm:px-fib-21 space-y-fib-21 font-sans select-none bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6]">
                {errorMsg && (
                    <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]">
                        {errorMsg}
                    </div>
                )}

                <FaenasListPanel
                    projects={projects}
                    alerts={alerts}
                    loading={loadingList}
                    canCreate={false}
                    title={t('b2b_operacion.title')}
                    onSelectProject={setSelectedProjectId}
                />

                {/* Acceso directo al equipo de terreno asignado */}
                {roster.length > 0 && (
                    <div className="pt-fib-13 flex items-center justify-between border-t border-[#E2E8F0] dark:border-[#12151C] font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                        <span className="tabular-nums">
                            {t('b2b_operacion.sec_roster')}: {roster.length}
                        </span>
                        <Link
                            to="/operacion/equipo"
                            title={t('core_shell.nav_operacion_equipo')}
                            aria-label={t('core_shell.nav_operacion_equipo')}
                            className={FAENAS_FLAT_ICON_BTN}
                        >
                            <span className="material-symbols-outlined text-[20px]">groups</span>
                        </Link>
                    </div>
                )}
            </div>
        );
    }

    // Vista 2: Detalle Operacional de Faena (Mismas 5 pestañas base + 6ª UBICACIÓN, Solo Lectura)
    const project =
        detail?.project || projects.find((p) => p.projectId === selectedProjectId) || null;
    const instrumentCat = project ? resolveInstrumentCategory(project) : 'PROYECTO';
    const showLocationTab = project ? hasProjectLocation(project) : false;
    const openCriticalCount = projectAlerts.filter(
        (a) => a.status !== 'RESOLVED' && a.severity === 'CRITICAL'
    ).length;

    const tabs: Array<{ id: FaenaTab; label: string }> = [
        { id: 'OVERVIEW', label: t('b2b_faenas.tab_overview') },
        { id: 'DOMINIO', label: t('b2b_faenas.tab_dominio') },
        { id: 'PATENTE', label: t('b2b_faenas.tab_patente') },
        { id: 'TIPO_USO', label: t('b2b_faenas.tab_tipo_uso') },
        { id: 'INSTRUMENTO', label: t(`b2b_faenas.tab_instrumento_${instrumentCat}`) },
    ];
    if (showLocationTab) {
        tabs.push({ id: 'UBICACION', label: t('b2b_faenas.tab_ubicacion') });
    }

    const subtitleParts = project
        ? [
              'CL',
              [project.commune, project.region].filter(Boolean).join(', ') || null,
              t(`b2b_faenas.tab_instrumento_${instrumentCat}`),
              selectedProjectRoster.length > 0
                  ? `${selectedProjectRoster.length} ${t('b2b_operacion.sec_roster')}`
                  : null,
          ].filter(Boolean)
        : [];

    return (
        <div className="max-w-7xl mx-auto py-fib-21 px-fib-13 sm:px-fib-21 space-y-fib-21 font-sans select-none bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6]">
            {/* Cabecera Única con arrow_back */}
            <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                <div className="flex items-center gap-fib-13 min-w-0">
                    <button
                        type="button"
                        onClick={() => setSelectedProjectId('')}
                        title={t('b2b_faenas.back_to_list')}
                        aria-label={t('b2b_faenas.back_to_list')}
                        className={FAENAS_FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[20px]">arrow_back</span>
                    </button>
                    <div className="min-w-0">
                        <h1 className="text-h1-header font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {project?.projectName || '—'}
                        </h1>
                        {subtitleParts.length > 0 && (
                            <p className="font-mono text-microcopy tabular-nums text-[#475569] dark:text-[#8A93A6] truncate">
                                {subtitleParts.join(' · ')}
                            </p>
                        )}
                    </div>
                </div>

                {openCriticalCount > 0 && (
                    <span className="inline-flex items-center gap-[4px] font-mono text-microcopy font-bold uppercase tabular-nums text-[#C68346] shrink-0">
                        <span className="material-symbols-outlined text-[16px]">warning</span>
                        <span>
                            {t('b2b_faenas.alerts_critical_short', { count: openCriticalCount })}
                        </span>
                    </span>
                )}
            </header>

            {errorMsg && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]">
                    {errorMsg}
                </div>
            )}

            {loadingDetail && (
                <M3LinearProgress indeterminate ariaLabel={t('b2b_operacion.title')} />
            )}

            {project && !loadingDetail && (
                <div className="space-y-fib-21">
                    <nav
                        aria-label={project.projectName}
                        className="flex items-center overflow-x-auto border-b border-[#E2E8F0] dark:border-[#12151C]"
                    >
                        {tabs.map((tab) => (
                            <button
                                key={tab.id}
                                type="button"
                                onClick={() => setActiveTab(tab.id)}
                                className={cn(
                                    'min-h-[48px] px-fib-13 py-fib-8 font-mono text-microcopy uppercase whitespace-nowrap border-0 border-b-2 bg-transparent cursor-pointer rounded-none shadow-none transition-colors',
                                    activeTab === tab.id
                                        ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                        : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                )}
                            >
                                {tab.label}
                            </button>
                        ))}
                    </nav>

                    {activeTab === 'OVERVIEW' && (
                        <FaenaOverviewTab
                            project={project}
                            tenures={detail?.tenures || []}
                            alerts={projectAlerts}
                            onNavigateTab={(tab) => setActiveTab(tab)}
                            readOnly
                        />
                    )}

                    {activeTab === 'DOMINIO' && (
                        <FaenaDominioTab
                            project={project}
                            accountId={accountId}
                            tenures={detail?.tenures || []}
                            legalDocuments={detail?.legalDocuments || []}
                            readOnly
                        />
                    )}

                    {activeTab === 'PATENTE' && (
                        <FaenaPatenteTab
                            project={project}
                            accountId={accountId}
                            tenures={detail?.tenures || []}
                            legalDocuments={detail?.legalDocuments || []}
                            readOnly
                        />
                    )}

                    {activeTab === 'TIPO_USO' && (
                        <FaenaTipoUsoTab
                            project={project}
                            accountId={accountId}
                            accountName={currentAccount.name}
                            accountTaxId={accountTaxId}
                            tenures={detail?.tenures || []}
                            digests={detail?.digests || []}
                            legalDocuments={detail?.legalDocuments || []}
                            readOnly
                            hidePrivateEconomicTerms
                        />
                    )}

                    {activeTab === 'INSTRUMENTO' && (
                        <FaenaInstrumentoTab
                            project={project}
                            accountId={accountId}
                            legalDocuments={detail?.legalDocuments || []}
                            readOnly
                        />
                    )}

                    {activeTab === 'UBICACION' && showLocationTab && (
                        <Suspense
                            fallback={
                                <M3LinearProgress
                                    indeterminate
                                    ariaLabel={t('b2b_faenas.tab_ubicacion')}
                                />
                            }
                        >
                            <FaenaLocationTabLazy
                                projectId={project.projectId}
                                projectName={project.projectName}
                                accountId={accountId}
                                coordinates={extractCoordsFromProject(project)}
                                utmCoordinate={extractUtmFromProject(project)}
                                region={project.region || null}
                                commune={project.commune || null}
                                readOnly
                                onRequestRefreshProject={async () => {
                                    await loadProjectDetail(project.projectId);
                                }}
                            />
                        </Suspense>
                    )}
                </div>
            )}
        </div>
    );
};

export default OperacionFaenasPage;
