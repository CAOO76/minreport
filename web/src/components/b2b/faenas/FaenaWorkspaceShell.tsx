import React, { Suspense, useCallback, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../../context/AuthContext';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import AdminStepUpOtpModal from '../AdminStepUpOtpModal';
import TopologyUpgradeDrawer from './TopologyUpgradeDrawer';
import FaenasListPanel from './FaenasListPanel';
import FaenaDraftCreateDialog from './FaenaDraftCreateDialog';
import FaenaOverviewTab, { resolveProjectRealEligibility } from './FaenaOverviewTab';
import FaenaDominioTab from './FaenaDominioTab';
import FaenaPatenteTab from './FaenaPatenteTab';
import FaenaTipoUsoTab from './FaenaTipoUsoTab';
import FaenaInstrumentoTab from './FaenaInstrumentoTab';
import FaenaEnamiTab from './FaenaEnamiTab';
import FaenaPoderesCompraTab from './FaenaPoderesCompraTab';
import {
    extractCoordsFromProject,
    extractUtmFromProject,
    isIssueStatusResolved,
    resolveAlertTargetTab,
    type FaenaTab,
} from './faenasFormTypes';
import { b2bProjectsService } from '../../../services/b2bProjectsService';
import type {
    ComplianceAlert,
    PillarFinding,
} from '../../../contracts/mining-projects.contracts';
import {
    computeTabIndicatorStatus,
    CORE_DRAFT_TABS,
    FLAT_COPPER_ICON_BTN,
    FLAT_ICON_BTN,
    resolveShellTabTarget,
} from './shell/shellTypes';
import { FaenaShellHeader } from './shell/FaenaShellHeader';
import { useFaenaWorkspaceData } from './shell/useFaenaWorkspaceData';
import { useFaenaDocuments } from './shell/useFaenaDocuments';

const FaenaLocationTabLazy = React.lazy(() => import('./FaenaLocationTab'));

export interface FaenaWorkspaceShellProps {
    mode: 'ADMIN' | 'OPERACIONES';
}

type ShellTab =
    | 'OVERVIEW'
    | 'DOMINIO'
    | 'PATENTE'
    | 'TIPO_USO'
    | 'INSTRUMENTO'
    | 'ENAMI'
    | 'PODERES_COMPRA'
    | 'UBICACION';

export const FaenaWorkspaceShell: React.FC<FaenaWorkspaceShellProps> = ({ mode }) => {
    const { t } = useTranslation();
    const { user, profile, currentAccount } = useAuth();
    const readOnly = mode === 'OPERACIONES';
    const accountId = currentAccount?.id || '';
    const accountTaxId = String((currentAccount as any)?.taxId || '');

    const ws = useFaenaWorkspaceData({
        t,
        mode,
        accountId,
        currentAccount,
        profile,
        userUid: user?.uid,
    });

    const reprocessProjectCasFn = useCallback(
        (pid: string, accId: string) => b2bProjectsService.reprocessProjectCas(pid, accId),
        []
    );

    const docs = useFaenaDocuments({
        t,
        accountId,
        selectedProjectId: ws.selectedProjectId,
        detail: ws.detail,
        readOnly,
        refreshAfterMutation: ws.refreshAfterMutation,
        reprocessProjectCasFn,
        setPendingStepUp: ws.setPendingStepUp,
        setErrorMsg: ws.setErrorMsg,
        setNoticeMsg: ws.setNoticeMsg,
    });

    const {
        selectedProjectId,
        setFocusedFindingId,
        setEditingGeneral,
        setActiveTab,
        setDetail,
        createdDraftIdRef,
        loadProjectDetail,
    } = ws;
    const { resetDocumentStateForSelection } = docs;

    useEffect(() => {
        setFocusedFindingId(null);
        resetDocumentStateForSelection();
        if (selectedProjectId) {
            setEditingGeneral(false);
            if (createdDraftIdRef.current === selectedProjectId) {
                createdDraftIdRef.current = null;
                setActiveTab('DOMINIO');
            } else {
                setActiveTab('OVERVIEW');
            }
            void loadProjectDetail(selectedProjectId);
        } else {
            setDetail(null);
        }
    }, [
        selectedProjectId,
        loadProjectDetail,
        setFocusedFindingId,
        resetDocumentStateForSelection,
        setEditingGeneral,
        createdDraftIdRef,
        setActiveTab,
        setDetail,
    ]);

    const handleJumpToTab = useCallback(
        (tab: FaenaTab | ShellTab | 'SERNAGEOMIN' | 'COMPRADORES', findingId?: string | null) => {
            setActiveTab(resolveShellTabTarget(tab));
            setFocusedFindingId(findingId ?? null);
        },
        [setActiveTab, setFocusedFindingId]
    );

    const handleNavigateTab = useCallback(
        (tab: FaenaTab | ShellTab | 'SERNAGEOMIN' | 'COMPRADORES') => {
            handleJumpToTab(tab, null);
        },
        [handleJumpToTab]
    );

    if (!currentAccount) return null;

    // ── VISTA 1: LISTADO FULL-BLEED DE FAENAS ─────────────────────────────────
    if (!ws.selectedProjectId) {
        return (
            <div className="w-full h-full min-h-0 flex flex-col overflow-hidden bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] font-sans select-none rounded-none shadow-none">
                {ws.errorMsg && (
                    <div className="shrink-0 px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] flex items-center justify-between gap-fib-13 font-sans text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                        <span className="min-w-0 truncate">{ws.errorMsg}</span>
                        <button
                            type="button"
                            onClick={() => ws.setErrorMsg(null)}
                            title={t('core_common.close')}
                            aria-label={t('core_common.close')}
                            className={FLAT_ICON_BTN}
                        >
                            <span className="material-symbols-outlined text-[20px]">close</span>
                        </button>
                    </div>
                )}

                {ws.noticeMsg && (
                    <div className="shrink-0 px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#00AEEF] flex items-center justify-between gap-fib-13 font-sans text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                        <span className="min-w-0 truncate">{ws.noticeMsg}</span>
                        <button
                            type="button"
                            onClick={() => ws.setNoticeMsg(null)}
                            title={t('core_common.close')}
                            aria-label={t('core_common.close')}
                            className={FLAT_ICON_BTN}
                        >
                            <span className="material-symbols-outlined text-[20px]">close</span>
                        </button>
                    </div>
                )}

                {!readOnly && ws.showTopologyUpgrade && (
                    <div className="shrink-0 px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                        <TopologyUpgradeDrawer
                            members={ws.eligibleUpgradeManagers}
                            upgradeManagerUid={ws.upgradeManagerUid}
                            onChangeManagerUid={ws.setUpgradeManagerUid}
                            onSubmit={ws.handleSubmitTopologyUpgrade}
                            onClose={() => ws.setShowTopologyUpgrade(false)}
                        />
                    </div>
                )}

                <div className="flex-1 min-h-0 overflow-y-auto flex flex-col">
                    <div className="flex-1 min-h-0">
                        <FaenasListPanel
                            projects={ws.projects}
                            alerts={ws.alerts}
                            loading={ws.loadingList}
                            canCreate={!readOnly}
                            title={readOnly ? t('b2b_operacion.title') : t('b2b_faenas.title')}
                            onSelectProject={(pid) => {
                                ws.setErrorMsg(null);
                                ws.setNoticeMsg(null);
                                ws.setSelectedProjectId(pid);
                            }}
                            onRequestNewSite={readOnly ? undefined : ws.handleRequestNewSite}
                        />
                    </div>

                    {readOnly && ws.members.length > 0 && (
                        <footer className="shrink-0 px-fib-21 py-fib-13 flex items-center justify-between border-t border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense uppercase text-[#475569] dark:text-[#8A93A6]">
                            <span className="tabular-nums">
                                {t('b2b_operacion.sec_roster')}: {ws.members.length}
                            </span>
                            <Link
                                to="/operacion/equipo"
                                title={t('core_shell.nav_operacion_equipo')}
                                aria-label={t('core_shell.nav_operacion_equipo')}
                                className={FLAT_ICON_BTN}
                            >
                                <span className="material-symbols-outlined text-[20px]">
                                    groups
                                </span>
                            </Link>
                        </footer>
                    )}
                </div>

                {!readOnly && (
                    <FaenaDraftCreateDialog
                        open={ws.draftDialogOpen}
                        accountId={accountId}
                        onCancel={() => ws.setDraftDialogOpen(false)}
                        onCreated={(createdProject) => {
                            ws.setDraftDialogOpen(false);
                            ws.createdDraftIdRef.current = createdProject.projectId;
                            ws.setProjects((prev) => [
                                createdProject,
                                ...prev.filter((p) => p.projectId !== createdProject.projectId),
                            ]);
                            ws.setSelectedProjectId(createdProject.projectId);
                            void ws.loadProjectsAndAlerts();
                        }}
                    />
                )}

                {!readOnly && (
                    <AdminStepUpOtpModal
                        key={ws.stepUpModalKey}
                        open={Boolean(ws.pendingStepUp)}
                        accountId={accountId}
                        actionType={ws.pendingStepUp?.actionType || 'OTHER'}
                        confirmationKeyword={ws.pendingStepUp?.confirmationKeyword}
                        title={ws.pendingStepUp?.title}
                        description={ws.pendingStepUp?.description}
                        payloadForHash={ws.pendingStepUp?.payloadForHash}
                        comparisonDiff={ws.pendingStepUp?.comparisonDiff}
                        granularSelection={ws.pendingStepUp?.granularSelection}
                        beforeVerify={ws.pendingStepUp?.beforeVerify}
                        resolvePayloadForHash={ws.pendingStepUp?.resolvePayloadForHash}
                        extraContent={ws.pendingStepUp?.extraContent}
                        loading={ws.executingStepUp}
                        onConfirmed={ws.handleStepUpConfirmed}
                        onCancel={ws.handleCancelStepUp}
                    />
                )}
            </div>
        );
    }

    // ── VISTA 2: FICHA FULL-BLEED DE FAENA (8 PESTAÑAS DE PRIMER NIVEL) ──────
    const { project, projectAlerts, projectFindings, detail, activeTab, focusedFindingId } = ws;
    const isDraft = project?.lifecycleState === 'DRAFT';
    const eligibility = project
        ? resolveProjectRealEligibility(project, projectAlerts, projectFindings)
        : 'DESIGN_ONLY';
    const isBlockedLegal = !isDraft && eligibility === 'BLOCKED_LEGAL';
    const openCriticalCount = projectAlerts.filter(
        (a) => !isIssueStatusResolved(a.status) && a.severity === 'CRITICAL'
    ).length;

    const primaryRol =
        project?.ownershipSummary?.rolNacionalMinero ||
        detail?.tenures?.[0]?.rolNacionalMinero ||
        project?.instrumentDigest?.rolNacionalMinero ||
        project?.projectCode ||
        null;

    const subtitleParts = project
        ? [
              'CL',
              [project.commune, project.region].filter(Boolean).join(', ') || null,
              primaryRol,
          ].filter((s): s is string => Boolean(s))
        : [];

    const tabs: Array<{ id: ShellTab; label: string }> = [
        { id: 'OVERVIEW', label: t('b2b_faenas.tab_overview') },
        { id: 'DOMINIO', label: t('b2b_faenas.tab_dominio') },
        { id: 'PATENTE', label: t('b2b_faenas.tab_patente') },
        { id: 'TIPO_USO', label: t('b2b_faenas.tab_tipo_uso') },
        { id: 'INSTRUMENTO', label: t('b2b_faenas.tab_sernageomin') },
        { id: 'ENAMI', label: t('b2b_faenas.tab_enami') },
        { id: 'PODERES_COMPRA', label: t('b2b_faenas.tab_poderes_compra') },
        { id: 'UBICACION', label: t('b2b_faenas.tab_ubicacion') },
    ];

    const getFindingsForTab = (tabId: ShellTab): PillarFinding[] =>
        projectFindings.filter(
            (f) => f.remediationTab === tabId && !isIssueStatusResolved(f.status)
        );

    const getAlertsForTab = (tabId: ShellTab): ComplianceAlert[] =>
        projectAlerts.filter(
            (a) => !isIssueStatusResolved(a.status) && resolveAlertTargetTab(a) === tabId
        );

    const getTabIndicatorStatus = (tabId: ShellTab) =>
        computeTabIndicatorStatus({
            tabId,
            project,
            eligibility,
            isDraft,
            projectFindings,
            projectAlerts,
        });

    const completedCoreCount = CORE_DRAFT_TABS.filter(
        (tabId) => getTabIndicatorStatus(tabId) === 'verified'
    ).length;
    const nextIncompleteDraftTab: ShellTab | null =
        CORE_DRAFT_TABS.find((tabId) => getTabIndicatorStatus(tabId) !== 'verified') || null;

    const activePdfJob = docs.pdfJobsByTab[activeTab] ?? null;
    const activePdfJobPct =
        activePdfJob && activePdfJob.pagesTotal > 0
            ? Math.min(100, Math.round((activePdfJob.pagesDigested / activePdfJob.pagesTotal) * 100))
            : 0;
    const activePdfJobFailed = Boolean(
        activePdfJob && (activePdfJob.pagesFailed > 0 || activePdfJob.status === 'FAILED')
    );
    const activeTelemetryLine = docs.lastTelemetryByTab[activeTab] ?? null;

    const isAnyBusy =
        ws.loadingDetail ||
        ws.refreshingDetail ||
        docs.reprocessingCas ||
        docs.savingThirdPartyManual ||
        docs.uploadingDocKind !== null;

    return (
        <div className="w-full h-full min-h-0 flex flex-col overflow-hidden bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] font-sans select-none rounded-none shadow-none">
            <FaenaShellHeader
                projectName={project?.projectName || '—'}
                subtitleParts={subtitleParts}
                isDraft={isDraft}
                isBlockedLegal={isBlockedLegal}
                eligibility={eligibility}
                openCriticalCount={openCriticalCount}
                completedCoreCount={completedCoreCount}
                totalCoreCount={CORE_DRAFT_TABS.length}
                nextIncompleteDraftTab={nextIncompleteDraftTab}
                activeTab={activeTab}
                readOnly={readOnly}
                isAnyBusy={isAnyBusy}
                onBack={() => {
                    ws.setSelectedProjectId('');
                    ws.setEditingGeneral(false);
                    ws.setErrorMsg(null);
                    ws.setNoticeMsg(null);
                }}
                onJumpToTab={handleJumpToTab}
                onReprocess={() => void docs.handleReprocessCas()}
                onConsolidateDraft={() =>
                    ws.handleConsolidateDraft(docs.handleTriggerClarificationUpload)
                }
            />

            <input
                ref={docs.clarificationInputRef}
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={(e) => void docs.handleClarificationFileSelected(e)}
            />

            {activePdfJob && activePdfJob.pagesTotal > 0 ? (
                <div className="shrink-0 px-fib-21 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-13">
                    <div className="flex-1 min-w-0">
                        <M3LinearProgress
                            value={activePdfJobFailed ? Math.min(99, activePdfJobPct) : activePdfJobPct}
                            ariaLabel={t('b2b_faenas.pdf_job_progress_label', {
                                digested: activePdfJob.pagesDigested,
                                total: activePdfJob.pagesTotal,
                            })}
                        />
                    </div>
                    <span className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#8A93A6] shrink-0">
                        {t('b2b_faenas.pdf_job_progress_label', {
                            digested: activePdfJob.pagesDigested,
                            total: activePdfJob.pagesTotal,
                        })}
                    </span>
                    {activePdfJobFailed && !readOnly && (
                        <button
                            type="button"
                            onClick={() =>
                                void docs.handleRetryPdfJobForTab(activeTab, activePdfJob.jobId)
                            }
                            title={t('b2b_faenas.pdf_job_retry_aria')}
                            aria-label={t('b2b_faenas.pdf_job_retry_aria')}
                            className={FLAT_COPPER_ICON_BTN}
                        >
                            <span className="material-symbols-outlined text-[20px]">refresh</span>
                        </button>
                    )}
                </div>
            ) : isAnyBusy ? (
                <M3LinearProgress
                    indeterminate
                    ariaLabel={project?.projectName || t('b2b_faenas.title')}
                />
            ) : null}

            {activeTelemetryLine && (
                <div className="shrink-0 px-fib-21 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#8A93A6]">
                    {activeTelemetryLine}
                </div>
            )}

            {ws.errorMsg && (
                <div className="shrink-0 px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] flex items-center justify-between gap-fib-13 font-sans text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                    <span className="min-w-0 truncate">{ws.errorMsg}</span>
                    <button
                        type="button"
                        onClick={() => ws.setErrorMsg(null)}
                        title={t('core_common.close')}
                        aria-label={t('core_common.close')}
                        className={FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[20px]">close</span>
                    </button>
                </div>
            )}

            {ws.noticeMsg && (
                <div className="shrink-0 px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#00AEEF] flex items-center justify-between gap-fib-13 font-sans text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                    <span className="min-w-0 truncate">{ws.noticeMsg}</span>
                    <button
                        type="button"
                        onClick={() => ws.setNoticeMsg(null)}
                        title={t('core_common.close')}
                        aria-label={t('core_common.close')}
                        className={FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[20px]">close</span>
                    </button>
                </div>
            )}

            {project && (!ws.loadingDetail || Boolean(detail)) && (
                <>
                    <nav
                        aria-label={project.projectName}
                        className="shrink-0 min-h-[48px] px-fib-21 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] overflow-x-auto"
                    >
                        <div role="tablist" className="flex items-center gap-fib-8 min-w-max">
                            {tabs.map((tab) => {
                                const isActive = activeTab === tab.id;
                                const tabStatus = getTabIndicatorStatus(tab.id);
                                return (
                                    <button
                                        key={tab.id}
                                        type="button"
                                        role="tab"
                                        aria-selected={isActive}
                                        onClick={() => handleJumpToTab(tab.id, null)}
                                        className={cn(
                                            'min-h-[48px] px-fib-13 py-fib-8 font-mono text-data-dense uppercase whitespace-nowrap border-0 border-b-2 bg-transparent cursor-pointer rounded-none shadow-none transition-colors shrink-0 inline-flex items-center gap-fib-8',
                                            isActive
                                                ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                                : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                        )}
                                    >
                                        <span
                                            aria-hidden="true"
                                            className={cn(
                                                'w-[3px] h-4 shrink-0 block',
                                                tabStatus === 'exception'
                                                    ? 'bg-[#C68346]'
                                                    : tabStatus === 'verified'
                                                      ? 'bg-[#00AEEF]'
                                                      : 'bg-transparent'
                                            )}
                                        />
                                        <span>{tab.label}</span>
                                    </button>
                                );
                            })}
                        </div>
                    </nav>

                    <div className="flex-1 min-h-0 overflow-y-auto">
                        {activeTab === 'OVERVIEW' && (
                            <FaenaOverviewTab
                                project={project}
                                tenures={detail?.tenures || []}
                                alerts={projectAlerts}
                                findings={projectFindings}
                                digests={detail?.digests || []}
                                legalDocuments={detail?.legalDocuments || []}
                                readOnly={readOnly}
                                hidePrivateEconomicTerms={readOnly}
                                managerDisplayName={ws.effectiveManagerName}
                                isEditing={!readOnly && ws.editingGeneral}
                                onToggleEdit={
                                    readOnly ? undefined : () => ws.setEditingGeneral((v) => !v)
                                }
                                onNavigateTab={handleNavigateTab}
                                onJumpToTab={handleJumpToTab}
                                onResolveTemporalConflict={
                                    readOnly ? undefined : ws.handleResolveTemporalConflict
                                }
                                form={readOnly ? undefined : ws.generalForm}
                                setForm={readOnly ? undefined : ws.setGeneralForm}
                                onSubmit={readOnly ? undefined : ws.handleSubmitGeneralUpdate}
                            />
                        )}

                        {activeTab === 'DOMINIO' && (
                            <FaenaDominioTab
                                project={project}
                                accountId={accountId}
                                tenures={detail?.tenures || []}
                                legalDocuments={detail?.legalDocuments || []}
                                findings={getFindingsForTab('DOMINIO')}
                                alerts={getAlertsForTab('DOMINIO')}
                                focusedFindingId={focusedFindingId}
                                pdfJobProgress={null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) =>
                                              void docs.handleRetryPdfJobForTab('DOMINIO', jobId)
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                renewing={docs.uploadingDocKind === 'CDV'}
                                reprocessing={docs.reprocessingCas}
                                onRenewCdvPdf={
                                    readOnly
                                        ? undefined
                                        : (file, tenure) =>
                                              docs.handleContextualPdfUpload('CDV', file, tenure)
                                }
                                onReprocess={readOnly ? undefined : docs.handleReprocessCas}
                            />
                        )}

                        {activeTab === 'PATENTE' && (
                            <FaenaPatenteTab
                                project={project}
                                accountId={accountId}
                                tenures={detail?.tenures || []}
                                legalDocuments={detail?.legalDocuments || []}
                                findings={getFindingsForTab('PATENTE')}
                                alerts={getAlertsForTab('PATENTE')}
                                focusedFindingId={focusedFindingId}
                                pdfJobProgress={null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) =>
                                              void docs.handleRetryPdfJobForTab('PATENTE', jobId)
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                uploading={docs.uploadingDocKind === 'PATENTE_TGR'}
                                reprocessing={docs.reprocessingCas}
                                onUploadTgrPdf={
                                    readOnly
                                        ? undefined
                                        : (file, slotHint, tenure) =>
                                              docs.handleContextualPdfUpload(
                                                  'PATENTE_TGR',
                                                  file,
                                                  tenure,
                                                  slotHint
                                              )
                                }
                                onReprocess={readOnly ? undefined : docs.handleReprocessCas}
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
                                findings={getFindingsForTab('TIPO_USO')}
                                alerts={getAlertsForTab('TIPO_USO')}
                                focusedFindingId={focusedFindingId}
                                pdfJobProgress={null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) =>
                                              void docs.handleRetryPdfJobForTab('TIPO_USO', jobId)
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                hidePrivateEconomicTerms={readOnly}
                                uploading={docs.uploadingDocKind === 'CONTRATO_TERCERO'}
                                reprocessing={docs.reprocessingCas}
                                savingManual={docs.savingThirdPartyManual}
                                onUploadThirdPartyPdf={
                                    readOnly
                                        ? undefined
                                        : (file, tenure) =>
                                              docs.handleContextualPdfUpload(
                                                  'CONTRATO_TERCERO',
                                                  file,
                                                  tenure
                                              )
                                }
                                onSaveThirdPartyManual={
                                    readOnly ? undefined : docs.handleSaveThirdPartyManual
                                }
                                onConfirmThirdPartyRenewal={
                                    readOnly ? undefined : ws.handleConfirmThirdPartyRenewal
                                }
                                onReprocess={readOnly ? undefined : docs.handleReprocessCas}
                            />
                        )}

                        {activeTab === 'INSTRUMENTO' && (
                            <FaenaInstrumentoTab
                                project={project}
                                accountId={accountId}
                                legalDocuments={detail?.legalDocuments || []}
                                findings={getFindingsForTab('INSTRUMENTO')}
                                alerts={getAlertsForTab('INSTRUMENTO')}
                                focusedFindingId={focusedFindingId}
                                pdfJobProgress={null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) =>
                                              void docs.handleRetryPdfJobForTab(
                                                  'INSTRUMENTO',
                                                  jobId
                                              )
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                uploading={docs.uploadingDocKind === 'INSTRUMENTO'}
                                reprocessing={docs.reprocessingCas}
                                onUploadInstrumentPdf={
                                    readOnly
                                        ? undefined
                                        : (file) =>
                                              docs.handleContextualPdfUpload('INSTRUMENTO', file)
                                }
                                onReprocess={readOnly ? undefined : docs.handleReprocessCas}
                            />
                        )}

                        {activeTab === 'ENAMI' && (
                            <FaenaEnamiTab
                                project={project}
                                accountId={accountId}
                                tenures={detail?.tenures || []}
                                legalDocuments={detail?.legalDocuments || []}
                                digests={detail?.digests || []}
                                findings={getFindingsForTab('ENAMI')}
                                alerts={getAlertsForTab('ENAMI')}
                                focusedFindingId={focusedFindingId}
                                pdfJobProgress={null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) =>
                                              void docs.handleRetryPdfJobForTab('ENAMI', jobId)
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                hidePrivateEconomicTerms={readOnly}
                                uploading={docs.uploadingDocKind === 'ENAMI'}
                                reprocessing={docs.reprocessingCas}
                                onUploadEnamiPdf={
                                    readOnly
                                        ? undefined
                                        : (file, category) =>
                                              docs.handleContextualPdfUpload(category, file)
                                }
                                onReprocess={readOnly ? undefined : docs.handleReprocessCas}
                                onNavigateTab={handleNavigateTab}
                            />
                        )}

                        {activeTab === 'PODERES_COMPRA' && (
                            <FaenaPoderesCompraTab
                                project={project}
                                accountId={accountId}
                                digests={detail?.digests || []}
                                privateLegalRecords={
                                    readOnly ? [] : detail?.privateLegalRecords || []
                                }
                                legalDocuments={detail?.legalDocuments || []}
                                findings={getFindingsForTab('PODERES_COMPRA')}
                                alerts={getAlertsForTab('PODERES_COMPRA')}
                                focusedFindingId={focusedFindingId}
                                pdfJobProgress={null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) =>
                                              void docs.handleRetryPdfJobForTab(
                                                  'PODERES_COMPRA',
                                                  jobId
                                              )
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                hidePrivateEconomicTerms={readOnly}
                                uploading={docs.uploadingDocKind === 'PODERES_COMPRA'}
                                reprocessing={docs.reprocessingCas}
                                onUploadOfftakePdf={
                                    readOnly
                                        ? undefined
                                        : (file, category) =>
                                              docs.handleContextualPdfUpload(category, file)
                                }
                                onReprocess={readOnly ? undefined : docs.handleReprocessCas}
                            />
                        )}

                        {activeTab === 'UBICACION' && (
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
                                    locationPrecision={project.locationPrecision ?? null}
                                    hasExactLocation={project.hasExactLocation ?? null}
                                    hasDocuments={ws.hasDocuments}
                                    findings={getFindingsForTab('UBICACION')}
                                    alerts={getAlertsForTab('UBICACION')}
                                    focusedFindingId={focusedFindingId}
                                    readOnly={readOnly}
                                    canEditOperationalGis={ws.canEditOperationalGis}
                                    onReprocessCas={readOnly ? undefined : docs.handleReprocessCas}
                                    onRequestRefreshProject={async () => {
                                        await ws.refreshAfterMutation(project.projectId);
                                    }}
                                />
                            </Suspense>
                        )}
                    </div>
                </>
            )}

            {!readOnly && (
                <AdminStepUpOtpModal
                    key={ws.stepUpModalKey}
                    open={Boolean(ws.pendingStepUp)}
                    accountId={accountId}
                    actionType={ws.pendingStepUp?.actionType || 'OTHER'}
                    confirmationKeyword={ws.pendingStepUp?.confirmationKeyword}
                    title={ws.pendingStepUp?.title}
                    description={ws.pendingStepUp?.description}
                    payloadForHash={ws.pendingStepUp?.payloadForHash}
                    comparisonDiff={ws.pendingStepUp?.comparisonDiff}
                    granularSelection={ws.pendingStepUp?.granularSelection}
                    beforeVerify={ws.pendingStepUp?.beforeVerify}
                    resolvePayloadForHash={ws.pendingStepUp?.resolvePayloadForHash}
                    extraContent={ws.pendingStepUp?.extraContent}
                    loading={ws.executingStepUp}
                    onConfirmed={ws.handleStepUpConfirmed}
                    onCancel={ws.handleCancelStepUp}
                />
            )}
        </div>
    );
};

export default FaenaWorkspaceShell;
