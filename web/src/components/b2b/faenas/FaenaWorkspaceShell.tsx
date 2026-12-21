import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../../context/AuthContext';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import type { HitlComparisonDiffItem } from '../../common/HitlDiffList';
import AdminStepUpOtpModal, {
    type AdminStepUpOtpConfirmResult,
} from '../AdminStepUpOtpModal';
import TopologyUpgradeDrawer from './TopologyUpgradeDrawer';
import FaenasListPanel from './FaenasListPanel';
import FaenaDraftCreateDialog from './FaenaDraftCreateDialog';
import FaenaOverviewTab, { resolveProjectRealEligibility } from './FaenaOverviewTab';
import FaenaDominioTab from './FaenaDominioTab';
import FaenaPatenteTab, { type TgrUploadSlotHint } from './FaenaPatenteTab';
import FaenaTipoUsoTab, { type ThirdPartyManualDraft } from './FaenaTipoUsoTab';
import FaenaInstrumentoTab from './FaenaInstrumentoTab';
import FaenaEnamiTab from './FaenaEnamiTab';
import FaenaPoderesCompraTab from './FaenaPoderesCompraTab';
import {
    extractCoordsFromProject,
    extractUtmFromProject,
    formatCasTelemetry,
    formatClpAmount,
    formatIsoToChileanDate,
    formatTgrInscriptionRef,
    isPrivateEconomicFact,
    resolveAlertTargetTab,
    resolveInstrumentCategory,
    resolveTgrDocumentSubtype,
    resolveTgrPaidYearsFromRaw,
    type FaenaTab,
    type GeneralFormState,
    type PdfJobProgressView,
    type PendingStepUpAction,
} from './faenasFormTypes';
import { StaffService, type B2BMemberRecord } from '../../../services/StaffService';
import {
    b2bProjectsService,
    evaluateCorporateEmailClient,
    type CommitHitlDocumentExtendedPayload,
    type MiningProjectDetailResponse,
    type PdfIngestionJobResponse,
} from '../../../services/b2bProjectsService';
import type {
    ComplianceAlert,
    DynamicContractDigest,
    DynamicContractFact,
    DynamicExtractedDeadline,
    MiningDocumentCategory,
    MiningProjectProfile,
    MiningTenure,
    OperationalTopology,
    PillarFinding,
    PillarFindingsBucketKey,
    UpdateMiningProjectPayload,
} from '../../../contracts/mining-projects.contracts';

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

type ContextualUploadKind =
    | 'CDV'
    | 'PATENTE_TGR'
    | 'CONTRATO_TERCERO'
    | 'INSTRUMENTO'
    | 'ENAMI_PADRON'
    | 'ENAMI_CONTRACT'
    | 'ENAMI_CERTIFICATE'
    | 'ENAMI_ANEXO'
    | 'PRIVATE_BUYER_CONTRACT'
    | 'MAQUILA_AGREEMENT';

type UploadingDocBucket =
    | 'CDV'
    | 'PATENTE_TGR'
    | 'CONTRATO_TERCERO'
    | 'INSTRUMENTO'
    | 'ENAMI'
    | 'PODERES_COMPRA'
    | null;

type StructuredPatchScope =
    | 'tenure'
    | 'tgrPatent'
    | 'enamiPadron'
    | 'thirdPartyContract'
    | 'sernageomin'
    | 'instrumentDigest';

const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0';

const FLAT_COPPER_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#C68346] hover:opacity-80 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0';

function hasNonEmptyValue(val: unknown): boolean {
    if (val === undefined || val === null) return false;
    if (typeof val === 'string') return val.trim().length > 0;
    if (typeof val === 'number') return Number.isFinite(val);
    if (typeof val === 'boolean') return true;
    if (Array.isArray(val)) return val.length > 0;
    return true;
}

export const FaenaWorkspaceShell: React.FC<FaenaWorkspaceShellProps> = ({ mode }) => {
    const { t } = useTranslation();
    const { user, profile, currentAccount } = useAuth();
    const readOnly = mode === 'OPERACIONES';
    const accountId = currentAccount?.id || '';
    const accountTaxId = String((currentAccount as any)?.taxId || '');

    const [projects, setProjects] = useState<MiningProjectProfile[]>([]);
    const [topology, setTopology] = useState<OperationalTopology>(
        ((currentAccount as any)?.operationalTopology as OperationalTopology) ||
            'SINGLE_SITE_INTEGRATED'
    );
    const [selectedProjectId, setSelectedProjectId] = useState<string>('');
    const [detail, setDetail] = useState<MiningProjectDetailResponse | null>(null);
    const [alerts, setAlerts] = useState<ComplianceAlert[]>([]);
    const [members, setMembers] = useState<B2BMemberRecord[]>([]);

    const [loadingList, setLoadingList] = useState(true);
    const [loadingDetail, setLoadingDetail] = useState(false);
    const [reprocessingCas, setReprocessingCas] = useState(false);
    const [savingThirdPartyManual, setSavingThirdPartyManual] = useState(false);
    const [uploadingDocKind, setUploadingDocKind] = useState<UploadingDocBucket>(null);

    const [activeTab, setActiveTab] = useState<ShellTab>('OVERVIEW');
    const [focusedFindingId, setFocusedFindingId] = useState<string | null>(null);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
    const [lastTelemetryByTab, setLastTelemetryByTab] = useState<
        Partial<Record<ShellTab, string>>
    >({});
    const [pdfJobsByTab, setPdfJobsByTab] = useState<
        Partial<Record<ShellTab, PdfJobProgressView>>
    >({});

    const [draftDialogOpen, setDraftDialogOpen] = useState(false);
    const [showTopologyUpgrade, setShowTopologyUpgrade] = useState(false);
    const [upgradeManagerUid, setUpgradeManagerUid] = useState('');

    const createdDraftIdRef = useRef<string | null>(null);
    const clarificationInputRef = useRef<HTMLInputElement | null>(null);
    const pendingClarificationTargetRef = useRef<{
        findingId: string;
        ruleCode: string;
        title: string;
    } | null>(null);

    const [editingGeneral, setEditingGeneral] = useState(false);
    const [generalForm, setGeneralForm] = useState<GeneralFormState>({
        projectName: '',
        projectCode: '',
        region: '',
        commune: '',
        mineralTargets: '',
        operationalStatus: 'ACTIVE',
        geoFix: null,
    });

    const [pendingStepUp, setPendingStepUp] = useState<PendingStepUpAction | null>(null);
    const [executingStepUp, setExecutingStepUp] = useState(false);

    const loadProjectsAndAlerts = useCallback(async () => {
        if (!accountId) return;
        setLoadingList(true);
        setErrorMsg(null);
        try {
            if (readOnly) {
                const [assignedRes, staffRes, alertsRes] = await Promise.all([
                    b2bProjectsService.listAssignedProjects(accountId),
                    StaffService.listMembers(accountId).catch(() => []),
                    b2bProjectsService.listComplianceAlerts({ accountId }).catch(() => []),
                ]);
                setProjects(assignedRes.projects);
                if (assignedRes.operationalTopology) {
                    setTopology(assignedRes.operationalTopology);
                }
                const mergedAlerts =
                    assignedRes.alerts && assignedRes.alerts.length > 0
                        ? assignedRes.alerts
                        : alertsRes;
                const assignedIds = new Set(assignedRes.projects.map((p) => p.projectId));
                setAlerts(mergedAlerts.filter((a) => assignedIds.has(a.projectId)));
                setMembers(staffRes);
            } else {
                const [projRes, alertsRes, staffRes] = await Promise.all([
                    b2bProjectsService.listProjects(accountId),
                    b2bProjectsService.listComplianceAlerts({ accountId }).catch(() => []),
                    StaffService.listMembers(accountId).catch(() => []),
                ]);
                setProjects(projRes.projects);
                if (projRes.operationalTopology) {
                    setTopology(projRes.operationalTopology);
                }
                setAlerts(alertsRes);
                setMembers(staffRes);
            }
        } catch (err: any) {
            setErrorMsg(
                err?.message ||
                    (readOnly
                        ? t('b2b_operacion.err_load_assigned')
                        : t('b2b_faenas.err_load_projects'))
            );
        } finally {
            setLoadingList(false);
        }
    }, [accountId, readOnly, t]);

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
                const p = det.project;
                setGeneralForm({
                    projectName: p.projectName || '',
                    projectCode: p.projectCode || '',
                    region: p.region || '',
                    commune: p.commune || '',
                    mineralTargets: (p.mineralTargets || []).join(', '),
                    operationalStatus: p.operationalStatus || 'ACTIVE',
                    geoFix: p.geoFix || null,
                });
                // Sincronizar lista y alertas ante cualquier auto-saneamiento/reconciliación server-side
                setProjects((prev) =>
                    prev.some((item) => item.projectId === p.projectId)
                        ? prev.map((item) => (item.projectId === p.projectId ? p : item))
                        : [p, ...prev]
                );
                if (Array.isArray(det.alerts)) {
                    setAlerts((prev) => [
                        ...prev.filter((a) => a.projectId !== pid),
                        ...det.alerts!,
                    ]);
                }
            } catch (err: any) {
                setErrorMsg(err?.message || t('b2b_faenas.err_load_detail'));
            } finally {
                setLoadingDetail(false);
            }
        },
        [accountId, t]
    );

    const refreshAfterMutation = useCallback(
        async (pid: string) => {
            await Promise.all([loadProjectsAndAlerts(), loadProjectDetail(pid)]);
        },
        [loadProjectsAndAlerts, loadProjectDetail]
    );

    useEffect(() => {
        void loadProjectsAndAlerts();
    }, [loadProjectsAndAlerts]);

    useEffect(() => {
        setFocusedFindingId(null);
        setPdfJobsByTab({});
        setLastTelemetryByTab({});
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
    }, [selectedProjectId, loadProjectDetail]);

    const handleJumpToTab = useCallback(
        (tab: FaenaTab | ShellTab | 'SERNAGEOMIN' | 'COMPRADORES', findingId?: string | null) => {
            const target: ShellTab =
                tab === 'SERNAGEOMIN'
                    ? 'INSTRUMENTO'
                    : tab === 'COMPRADORES'
                      ? 'PODERES_COMPRA'
                      : tab;
            setActiveTab(target);
            setFocusedFindingId(findingId ?? null);
        },
        []
    );

    const handleNavigateTab = useCallback(
        (tab: FaenaTab | ShellTab | 'SERNAGEOMIN' | 'COMPRADORES') => {
            handleJumpToTab(tab, null);
        },
        [handleJumpToTab]
    );

    const updatePdfJobProgress = useCallback((tab: ShellTab, job: PdfIngestionJobResponse) => {
        setPdfJobsByTab((prev) => ({
            ...prev,
            [tab]: {
                jobId: job.jobId,
                status: job.status,
                pagesTotal: job.pagesTotal,
                pagesDigested: job.pagesDigested,
                pagesFailed: job.pagesFailed,
            },
        }));
    }, []);

    const handleRetryPdfJobForTab = useCallback(
        async (tab: ShellTab, jobId: string) => {
            if (!selectedProjectId || readOnly || !jobId) return;
            setErrorMsg(null);
            try {
                const initial = await b2bProjectsService.retryPdfIngestionJob(
                    selectedProjectId,
                    jobId,
                    { accountId }
                );
                updatePdfJobProgress(tab, initial);
                await b2bProjectsService.pollPdfIngestionJobUntilSettled(
                    selectedProjectId,
                    initial,
                    {
                        accountId,
                        onJobProgress: (prog) => updatePdfJobProgress(tab, prog),
                    }
                );
                await refreshAfterMutation(selectedProjectId);
            } catch (err: any) {
                setErrorMsg(err?.message || t('b2b_digest.err_extract'));
            }
        },
        [accountId, readOnly, refreshAfterMutation, selectedProjectId, t, updatePdfJobProgress]
    );

    const handleTriggerClarificationUpload = useCallback(
        (findingId: string, ruleCode: string, title: string) => {
            if (readOnly) return;
            pendingClarificationTargetRef.current = { findingId, ruleCode, title };
            clarificationInputRef.current?.click();
        },
        [readOnly]
    );

    const handleClarificationFileSelected = useCallback(
        async (e: React.ChangeEvent<HTMLInputElement>) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            const target = pendingClarificationTargetRef.current;
            pendingClarificationTargetRef.current = null;
            if (!file || !target || !selectedProjectId || !detail?.project || readOnly) return;

            setUploadingDocKind('CONTRATO_TERCERO');
            setErrorMsg(null);
            try {
                const uploaded = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                    accountId,
                    projectId: selectedProjectId,
                    accessTier: 'CONTRACTUAL_PRIVATE',
                });
                const commitPayload: Omit<
                    CommitHitlDocumentExtendedPayload,
                    'confirmationKeyword' | 'stepUpProof'
                > = {
                    documentCategory: 'OTRO',
                    slotHint: 'P5_CLARIFICATION',
                    accessTier: 'CONTRACTUAL_PRIVATE',
                    casSha256: uploaded.sha256,
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    approvedFacts: [],
                    approvedDeadlines: [],
                    approvedStructuredPatch: {
                        documentCategoryAlias: 'ACLARACION_DOCUMENTAL',
                        linkedFindingId: target.findingId,
                        linkedAlertCode: target.ruleCode,
                        documentTitle: file.name,
                    },
                };
                setPendingStepUp({
                    actionType: 'DOCUMENT_COMMIT_HITL',
                    title: t('b2b_faenas.attach_clarification_aria'),
                    description: `${target.title} · ${uploaded.filename}`,
                    payloadForHash: commitPayload,
                    execute: async (res) => {
                        await b2bProjectsService.commitHitlDocument(
                            selectedProjectId,
                            {
                                ...commitPayload,
                                confirmationKeyword: 'ACTUALIZAR',
                                stepUpProof: res.stepUpProof,
                            },
                            accountId
                        );
                        setNoticeMsg(t('b2b_faenas.clarification_attached_ok'));
                        await refreshAfterMutation(selectedProjectId);
                    },
                });
            } catch (err: any) {
                setErrorMsg(err?.message || t('b2b_digest.err_extract'));
            } finally {
                setUploadingDocKind(null);
            }
        },
        [accountId, detail?.project, readOnly, refreshAfterMutation, selectedProjectId, t]
    );

    const eligibleUpgradeManagers = useMemo(() => {
        return members.filter((m) => {
            if (user?.uid && m.uid === user.uid) return false;
            const scope = (m as any).b2bScope;
            if (scope === 'FIELD_WORKER') return false;
            if (!m.email || String(m.email).endsWith('@internal.minreport.local')) return false;
            return m.status !== 'SUSPENDED' && m.status !== 'REVOKED';
        });
    }, [members, user?.uid]);

    const handleRequestNewSite = () => {
        if (readOnly) return;
        setErrorMsg(null);
        setNoticeMsg(null);
        if (topology === 'SINGLE_SITE_INTEGRATED' && projects.length >= 1) {
            setShowTopologyUpgrade(true);
            setDraftDialogOpen(false);
            return;
        }
        setShowTopologyUpgrade(false);
        setDraftDialogOpen(true);
    };

    const handleSubmitTopologyUpgrade = (e: React.FormEvent) => {
        e.preventDefault();
        if (readOnly) return;
        setErrorMsg(null);
        if (!upgradeManagerUid) {
            setErrorMsg(t('b2b_faenas.err_select_manager'));
            return;
        }
        const selectedMember = eligibleUpgradeManagers.find((m) => m.uid === upgradeManagerUid);
        if (!selectedMember) {
            setErrorMsg(t('b2b_faenas.err_select_manager'));
            return;
        }
        if (selectedMember.email) {
            const emailPolicy = evaluateCorporateEmailClient(selectedMember.email);
            if (emailPolicy.blocked) {
                setErrorMsg(
                    t('b2b_topology.personal_email_blocked', { domain: emailPolicy.domain })
                );
                return;
            }
        }

        const bodyBase = {
            targetTopology: 'MULTI_SITE_SEGREGATED' as const,
            designatedManagerUid: upgradeManagerUid,
        };
        setPendingStepUp({
            actionType: 'TOPOLOGY_UPGRADE',
            title: t('b2b_topology.upgrade_title'),
            description: `${selectedMember.fullName} (${selectedMember.email})`,
            payloadForHash: bodyBase,
            execute: async (res) => {
                await b2bProjectsService.upgradeTopology(
                    {
                        ...bodyBase,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    },
                    accountId
                );
                setTopology('MULTI_SITE_SEGREGATED');
                setShowTopologyUpgrade(false);
                setUpgradeManagerUid('');
                setNoticeMsg(t('b2b_topology.upgrade_success'));
                await loadProjectsAndAlerts();
                setDraftDialogOpen(true);
            },
        });
    };

    const handleReprocessCas = useCallback(async () => {
        if (!selectedProjectId || readOnly || reprocessingCas) return;
        setReprocessingCas(true);
        setErrorMsg(null);
        setNoticeMsg(null);
        try {
            await b2bProjectsService.reprocessProjectCas(selectedProjectId, accountId);
            await refreshAfterMutation(selectedProjectId);
            setNoticeMsg(t('b2b_faenas.reprocess_cas_done'));
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_faenas.reprocess_cas_err'));
        } finally {
            setReprocessingCas(false);
        }
    }, [accountId, readOnly, refreshAfterMutation, reprocessingCas, selectedProjectId, t]);

    const projectAlerts = useMemo(() => {
        if (!selectedProjectId) return [];
        if (detail?.alerts && detail.alerts.length > 0) return detail.alerts;
        return alerts.filter((a) => a.projectId === selectedProjectId);
    }, [alerts, detail?.alerts, selectedProjectId]);

    const projectFindings = useMemo<PillarFinding[]>(() => {
        if (Array.isArray(detail?.findings) && detail.findings.length > 0) {
            return detail.findings;
        }
        const fromExtractions = (detail?.pillarExtractions || []).flatMap((ex) =>
            Array.isArray(ex.findings) ? ex.findings : []
        );
        return fromExtractions;
    }, [detail?.findings, detail?.pillarExtractions]);

    const handleConsolidateDraft = () => {
        if (readOnly || !selectedProjectId || !project) return;
        setErrorMsg(null);
        setNoticeMsg(null);

        const openFindings = projectFindings.filter(
            (f) => f.status !== 'RESOLVED_BY_DOC' && f.status !== 'RESOLVED_AUTO'
        );
        const blockingReasons = openFindings.filter((f) => f.blockingOperation === true);
        const openGaps = openFindings.filter(
            (f) =>
                !f.blockingOperation &&
                (f.kind === 'MISSING_CRITICAL' ||
                    f.kind === 'CONFLICT_CROSS_PILLAR' ||
                    f.severity === 'CRITICAL')
        );

        const payloadBase = {
            projectName: project.projectName,
            operationalStatus: project.operationalStatus || 'ACTIVE',
            activateDraft: true,
        };

        const nonBlockingSummary =
            blockingReasons.length > 0 || openGaps.length > 0 ? (
                <div className="space-y-fib-13 border-t border-b border-[#E2E8F0] dark:border-[#12151C] py-fib-13">
                    {blockingReasons.length > 0 && (
                        <div className="space-y-fib-8">
                            <div className="font-mono text-data-dense font-bold uppercase text-[#C68346]">
                                {t('b2b_faenas.consolidation_blocking_title', {
                                    count: blockingReasons.length,
                                })}
                            </div>
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                {blockingReasons.map((f) => (
                                    <div
                                        key={f.findingId}
                                        className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-center justify-between gap-fib-8"
                                    >
                                        <span className="font-sans text-data-dense text-[#0F172A] dark:text-[#F3F4F6] min-w-0 break-words">
                                            {f.title}
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                handleTriggerClarificationUpload(
                                                    f.findingId,
                                                    f.ruleCode,
                                                    f.title
                                                )
                                            }
                                            title={t('b2b_faenas.attach_clarification_aria')}
                                            aria-label={t('b2b_faenas.attach_clarification_aria')}
                                            className={FLAT_ICON_BTN}
                                        >
                                            <span className="material-symbols-outlined text-[20px]">
                                                upload_file
                                            </span>
                                        </button>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {openGaps.length > 0 && (
                        <div className="space-y-fib-8">
                            <div className="font-mono text-data-dense font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_faenas.consolidation_open_gaps_title', {
                                    count: openGaps.length,
                                })}
                            </div>
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                {openGaps.slice(0, 8).map((f) => (
                                    <div
                                        key={f.findingId}
                                        className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#94A3B8] dark:border-l-[#475569] flex items-center justify-between gap-fib-8"
                                    >
                                        <span className="font-sans text-data-dense text-[#0F172A] dark:text-[#F3F4F6] min-w-0 break-words">
                                            {f.title}
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                handleTriggerClarificationUpload(
                                                    f.findingId,
                                                    f.ruleCode,
                                                    f.title
                                                )
                                            }
                                            title={t('b2b_faenas.attach_clarification_aria')}
                                            aria-label={t('b2b_faenas.attach_clarification_aria')}
                                            className={FLAT_ICON_BTN}
                                        >
                                            <span className="material-symbols-outlined text-[20px]">
                                                upload_file
                                            </span>
                                        </button>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </div>
            ) : undefined;

        setPendingStepUp({
            actionType: 'PROJECT_UPDATE',
            title: t('b2b_faenas.draft_consolidate_btn'),
            description: project.projectName,
            payloadForHash: payloadBase,
            comparisonDiff: [
                {
                    id: 'draft_lifecycle_activate',
                    field: t('b2b_faenas.field_status'),
                    current: t('b2b_faenas.draft_badge'),
                    suggested: t(`b2b_faenas.status_${project.operationalStatus || 'ACTIVE'}`),
                },
            ],
            granularSelection: false,
            extraContent: nonBlockingSummary,
            execute: async (res) => {
                await b2bProjectsService.updateProject(
                    selectedProjectId,
                    {
                        ...payloadBase,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    } as UpdateMiningProjectPayload,
                    accountId
                );
                setNoticeMsg(t('b2b_faenas.saved_ok'));
                await refreshAfterMutation(selectedProjectId);
            },
        });
    };

    const handleSubmitGeneralUpdate = (e: React.FormEvent) => {
        e.preventDefault();
        if (readOnly || !selectedProjectId) return;
        const payloadBase = {
            projectName: generalForm.projectName.trim(),
            projectCode: generalForm.projectCode.trim(),
            region: generalForm.region.trim(),
            commune: generalForm.commune.trim(),
            mineralTargets: generalForm.mineralTargets
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            operationalStatus: generalForm.operationalStatus,
            geoFix: generalForm.geoFix,
        };
        setPendingStepUp({
            actionType: 'PROJECT_UPDATE',
            title: t('b2b_faenas.sec_general'),
            description: payloadBase.projectName,
            payloadForHash: payloadBase,
            execute: async (res) => {
                await b2bProjectsService.updateProject(
                    selectedProjectId,
                    {
                        ...payloadBase,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    },
                    accountId
                );
                setEditingGeneral(false);
                setNoticeMsg(t('b2b_faenas.saved_ok'));
                await refreshAfterMutation(selectedProjectId);
            },
        });
    };

    const handleSaveThirdPartyManual = async (
        draft: ThirdPartyManualDraft,
        targetTenure?: MiningTenure | null
    ) => {
        if (readOnly || !selectedProjectId || !detail?.project) return;
        setErrorMsg(null);
        setNoticeMsg(null);

        if (draft.contractType === 'PURCHASE_OPTION_ART169' && !draft.hipotecasInscribed) {
            setErrorMsg(t('b2b_faenas.art169_unregistered_warn'));
            return;
        }

        const baseTenure = targetTenure || detail.tenures[0] || null;
        const prevTp = baseTenure?.thirdPartyContract || null;

        const grantorNameClean =
            draft.grantorName.trim() || prevTp?.grantorName || 'Titular Tercero';
        const resolvedEndDate = draft.isIndefinite ? null : draft.endDate.trim() || null;
        const resolvedStartDate = draft.startDate.trim() || null;

        const nextThirdPartyContract = {
            ...(prevTp || {}),
            contractType: draft.contractType,
            grantorName: grantorNameClean.length >= 2 ? grantorNameClean : 'Titular Tercero',
            grantorTaxId: draft.grantorTaxId.trim(),
            startDate: resolvedStartDate,
            endDate: resolvedEndDate,
            isIndefinite: draft.isIndefinite,
            hipotecasInscribed: draft.hipotecasInscribed,
            hasCommercialFacultyEnami: draft.hasCommercialFacultyEnami,
            notaryOrRegistryRef: draft.notaryOrRegistryRef.trim(),
            repertorioNumber: draft.repertorioNumber.trim() || null,
        };

        const nextTenure: MiningTenure = {
            ...(baseTenure || {
                conservadorMinas: '',
                fojas: '',
                numero: '',
                concessionName: detail.project.projectName || '',
                concessionType: 'EXPLOITATION' as const,
                commune: detail.project.commune || '',
                region: detail.project.region || '',
                rolNacionalMinero: '',
                crsDatum: 'SIRGAS-Chile' as const,
                registeredOwnerName: '',
                registeredOwnerTaxId: '',
                tgrPatentPaidYears: [],
                tgrPatentReducedBenefit: false,
            }),
            ...(baseTenure?.tenureId ? { tenureId: baseTenure.tenureId } : {}),
            projectId: selectedProjectId,
            tenantId: accountId || detail.project.tenantId,
            exploitationTitleType: draft.contractType,
            thirdPartyContract: nextThirdPartyContract,
        };

        const diffItems: HitlComparisonDiffItem[] = [];
        const addDiffIfChanged = (
            id: string,
            field: string,
            prevVal: string,
            nextVal: string
        ) => {
            if (prevVal !== nextVal && nextVal.trim()) {
                diffItems.push({ id, field, current: prevVal, suggested: nextVal });
            }
        };

        addDiffIfChanged(
            'tp_man_type',
            t('b2b_faenas.field_title_type'),
            prevTp?.contractType ? t(`b2b_faenas.title_${prevTp.contractType}`) : '',
            t(`b2b_faenas.title_${draft.contractType}`)
        );
        addDiffIfChanged(
            'tp_man_grantor',
            t('b2b_faenas.field_grantor'),
            prevTp?.grantorName || '',
            nextThirdPartyContract.grantorName
        );
        addDiffIfChanged(
            'tp_man_rut',
            t('b2b_faenas.field_grantor_rut'),
            prevTp?.grantorTaxId || '',
            nextThirdPartyContract.grantorTaxId
        );
        addDiffIfChanged(
            'tp_man_start',
            t('b2b_faenas.field_contract_start'),
            prevTp?.startDate ? formatIsoToChileanDate(prevTp.startDate) || prevTp.startDate : '',
            resolvedStartDate ? formatIsoToChileanDate(resolvedStartDate) || resolvedStartDate : ''
        );
        addDiffIfChanged(
            'tp_man_end',
            t('b2b_faenas.field_contract_end'),
            prevTp?.isIndefinite
                ? t('b2b_faenas.field_indefinite')
                : prevTp?.endDate
                  ? formatIsoToChileanDate(prevTp.endDate) || prevTp.endDate
                  : '',
            draft.isIndefinite
                ? t('b2b_faenas.field_indefinite')
                : resolvedEndDate
                  ? formatIsoToChileanDate(resolvedEndDate) || resolvedEndDate
                  : ''
        );
        addDiffIfChanged(
            'tp_man_hipotecas',
            t('b2b_faenas.field_hipotecas'),
            prevTp?.hipotecasInscribed
                ? t('b2b_faenas.hipoteca_inscribed')
                : t('b2b_faenas.hipoteca_not_inscribed'),
            draft.hipotecasInscribed
                ? t('b2b_faenas.hipoteca_inscribed')
                : t('b2b_faenas.hipoteca_not_inscribed')
        );
        addDiffIfChanged(
            'tp_man_enami',
            t('b2b_faenas.field_enami_faculty'),
            prevTp?.hasCommercialFacultyEnami === true
                ? t('b2b_faenas.yes_label')
                : t('b2b_faenas.no_label'),
            draft.hasCommercialFacultyEnami
                ? t('b2b_faenas.yes_label')
                : t('b2b_faenas.no_label')
        );
        addDiffIfChanged(
            'tp_man_notary',
            t('b2b_faenas.field_notary_ref'),
            [prevTp?.notaryOrRegistryRef, prevTp?.repertorioNumber].filter(Boolean).join(' · '),
            [draft.notaryOrRegistryRef.trim(), draft.repertorioNumber.trim()]
                .filter(Boolean)
                .join(' · ')
        );

        const payloadBase = { tenure: nextTenure };
        setPendingStepUp({
            actionType: 'TENURE_UPSERT',
            title: t('b2b_faenas.sec_tipo_uso'),
            description: nextThirdPartyContract.grantorName,
            payloadForHash: payloadBase,
            comparisonDiff: diffItems,
            granularSelection: false,
            execute: async (res) => {
                setSavingThirdPartyManual(true);
                try {
                    await b2bProjectsService.upsertTenure(
                        selectedProjectId,
                        {
                            tenure: nextTenure,
                            confirmationKeyword: 'ACTUALIZAR',
                            stepUpProof: res.stepUpProof,
                        },
                        accountId
                    );
                    await b2bProjectsService
                        .reconcileProject(selectedProjectId, accountId)
                        .catch(() => null);
                    setNoticeMsg(t('b2b_faenas.saved_ok'));
                    await refreshAfterMutation(selectedProjectId);
                } finally {
                    setSavingThirdPartyManual(false);
                }
            },
        });
    };

    // Carga/renovación documental con preservación íntegra de structuredProposal, locationHints, extractedMedia y closurePlan*
    const handleContextualPdfUpload = async (
        kind: ContextualUploadKind,
        file: File,
        targetTenure?: MiningTenure | null,
        slotHint?: TgrUploadSlotHint
    ) => {
        if (readOnly || !selectedProjectId || !detail?.project) return;
        setErrorMsg(null);
        setNoticeMsg(null);

        const isEnamiKind =
            kind === 'ENAMI_PADRON' ||
            kind === 'ENAMI_CONTRACT' ||
            kind === 'ENAMI_CERTIFICATE' ||
            kind === 'ENAMI_ANEXO';
        const isOfftakeKind =
            kind === 'PRIVATE_BUYER_CONTRACT' || kind === 'MAQUILA_AGREEMENT';

        const uploadTab: ShellTab = isEnamiKind
            ? 'ENAMI'
            : isOfftakeKind
              ? 'PODERES_COMPRA'
              : kind === 'CDV'
                ? 'DOMINIO'
                : kind === 'PATENTE_TGR'
                  ? 'PATENTE'
                  : kind === 'CONTRATO_TERCERO'
                    ? 'TIPO_USO'
                    : 'INSTRUMENTO';

        setUploadingDocKind(
            isEnamiKind ? 'ENAMI' : isOfftakeKind ? 'PODERES_COMPRA' : kind
        );

        try {
            const accessTier: 'CONTRACTUAL_PRIVATE' | 'PROJECT_SCOPED' =
                kind === 'CONTRATO_TERCERO' || isEnamiKind || isOfftakeKind
                    ? 'CONTRACTUAL_PRIVATE'
                    : 'PROJECT_SCOPED';

            const currentInstCat = resolveInstrumentCategory(detail.project);
            let uploaded: {
                sha256: string;
                filename: string;
                originalBytes: number;
                optimizedBytes: number;
                savingsPct: number;
            };
            let ext: Awaited<ReturnType<typeof b2bProjectsService.extractProjectDocument>>;
            let extractedMediaList: NonNullable<typeof ext.extractedMedia> = [];

            if (isEnamiKind) {
                const res = await b2bProjectsService.uploadEnamiPdf(
                    selectedProjectId,
                    file,
                    kind,
                    accountId,
                    (job) => updatePdfJobProgress(uploadTab, job)
                );
                uploaded = res.uploaded;
                ext = res.extraction;
                extractedMediaList = ext.extractedMedia || [];
            } else if (isOfftakeKind) {
                const res = await b2bProjectsService.uploadOfftakePdf(
                    selectedProjectId,
                    file,
                    kind,
                    accountId,
                    (job) => updatePdfJobProgress(uploadTab, job)
                );
                uploaded = res.uploaded;
                ext = res.extraction;
                extractedMediaList = ext.extractedMedia || [];
            } else {
                const upRes = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                    accountId,
                    projectId: selectedProjectId,
                    accessTier,
                });
                uploaded = upRes;

                let previewDocumentKind:
                    | 'CDV'
                    | 'PATENTE_TGR'
                    | 'CONTRATO_TERCERO'
                    | 'PEC'
                    | 'DECLARACION_MINERA'
                    | undefined;
                if (kind === 'CDV') {
                    previewDocumentKind = 'CDV';
                } else if (kind === 'PATENTE_TGR') {
                    previewDocumentKind = 'PATENTE_TGR';
                } else if (kind === 'CONTRATO_TERCERO') {
                    previewDocumentKind = 'CONTRATO_TERCERO';
                } else {
                    // Nunca forzar PEC sobre PROYECTO_DISENO: respetar DM/PEC o dejar autodetección del extractor
                    if (currentInstCat === 'DECLARACION_MINERA') {
                        previewDocumentKind = 'DECLARACION_MINERA';
                    } else if (currentInstCat === 'PEC') {
                        previewDocumentKind = 'PEC';
                    } else if (detail.project.designTargetInstrument === 'DECLARACION_MINERA') {
                        previewDocumentKind = 'DECLARACION_MINERA';
                    } else if (detail.project.designTargetInstrument === 'PEC') {
                        previewDocumentKind = 'PEC';
                    } else {
                        previewDocumentKind = undefined;
                    }
                }

                const preview = await b2bProjectsService.extractDocumentPreview(
                    {
                        casSha256: uploaded.sha256,
                        ...(previewDocumentKind ? { documentKind: previewDocumentKind } : {}),
                        ...(kind === 'PATENTE_TGR' && slotHint ? { slotHint } : {}),
                        originalFilename: uploaded.filename,
                        originalBytes: uploaded.originalBytes,
                        optimizedBytes: uploaded.optimizedBytes,
                        savingsPct: uploaded.savingsPct,
                        projectNameDraft: detail.project.projectName,
                        harvestVisuals: kind === 'INSTRUMENTO',
                    },
                    accountId
                );
                ext = preview.extraction;
                extractedMediaList =
                    preview.extractedMedia?.length > 0
                        ? preview.extractedMedia
                        : ext.extractedMedia || ext.instrumentDigest?.extractedMedia || [];
            }

            // Segregación estricta: `approvedFacts` NUNCA mezcla `privateEconomicFacts`
            const rawCandidateFacts: DynamicContractFact[] = [
                ...(ext.instrumentDigest?.criticalFacts ||
                    ext.criticalFacts ||
                    ext.digest?.criticalFacts ||
                    ext.additionalFacts ||
                    []),
            ];
            const publicFacts: DynamicContractFact[] = rawCandidateFacts.filter(
                (f) => !isPrivateEconomicFact(f)
            );
            const privateEconFacts: DynamicContractFact[] = [
                ...(ext.privateEconomicFacts || []),
                ...rawCandidateFacts.filter((f) => isPrivateEconomicFact(f)),
            ];
            const deadlines: DynamicExtractedDeadline[] =
                ext.instrumentDigest?.extractedDeadlines ||
                ext.extractedDeadlines ||
                ext.digest?.extractedDeadlines ||
                [];

            const diffItems: HitlComparisonDiffItem[] = [];
            const structuredPatchFieldMap = new Map<
                string,
                { scope: StructuredPatchScope; keys: string[] }
            >();

            const pushStructuredPairs = (
                scope: StructuredPatchScope,
                pairs: Array<{
                    id: string;
                    label: string;
                    current: string;
                    suggested: unknown;
                    keys: string[];
                }>
            ) => {
                pairs.forEach((p) => {
                    if (hasNonEmptyValue(p.suggested)) {
                        diffItems.push({
                            id: p.id,
                            field: p.label,
                            current: p.current,
                            suggested: String(p.suggested),
                        });
                        structuredPatchFieldMap.set(p.id, {
                            scope,
                            keys: p.keys,
                        });
                    }
                });
            };

            const effectiveTenure = targetTenure || detail.tenures[0] || null;

            // 1. CDV — todos los campos extraídos (sin truncar)
            if (kind === 'CDV' && ext.structuredProposal?.tenure) {
                const rawT = ext.structuredProposal.tenure;
                const prevInsc = [
                    effectiveTenure?.fojas ? `Fs. ${effectiveTenure.fojas}` : null,
                    effectiveTenure?.numero ? `N° ${effectiveTenure.numero}` : null,
                    effectiveTenure?.anio ? `${effectiveTenure.anio}` : null,
                ]
                    .filter(Boolean)
                    .join(' · ');
                const nextInsc = [
                    rawT.fojas ? `Fs. ${rawT.fojas}` : null,
                    rawT.numero ? `N° ${rawT.numero}` : null,
                    rawT.anio ? `${rawT.anio}` : null,
                ]
                    .filter(Boolean)
                    .join(' · ');

                pushStructuredPairs('tenure', [
                    {
                        id: 'cdv_issue_date',
                        label: t('b2b_faenas.tenure_cdv_date'),
                        current:
                            formatIsoToChileanDate(effectiveTenure?.cdvIssueDate) || '',
                        suggested: rawT.cdvIssueDate
                            ? formatIsoToChileanDate(String(rawT.cdvIssueDate)) ||
                              String(rawT.cdvIssueDate)
                            : null,
                        keys: ['cdvIssueDate'],
                    },
                    {
                        id: 'cdv_owner_name',
                        label: t('b2b_faenas.tenure_owner_name'),
                        current: effectiveTenure?.registeredOwnerName || '',
                        suggested: rawT.registeredOwnerName,
                        keys: ['registeredOwnerName'],
                    },
                    {
                        id: 'cdv_owner_rut',
                        label: t('b2b_faenas.tenure_owner_rut'),
                        current: effectiveTenure?.registeredOwnerTaxId || '',
                        suggested: rawT.registeredOwnerTaxId,
                        keys: ['registeredOwnerTaxId'],
                    },
                    {
                        id: 'cdv_concession',
                        label: t('b2b_faenas.tenure_name'),
                        current: effectiveTenure?.concessionName || '',
                        suggested: rawT.concessionName,
                        keys: ['concessionName'],
                    },
                    {
                        id: 'cdv_concession_type',
                        label: t('b2b_faenas.tenure_type'),
                        current: effectiveTenure?.concessionType
                            ? t(`b2b_faenas.tenure_type_${effectiveTenure.concessionType}`)
                            : '',
                        suggested: rawT.concessionType
                            ? t(`b2b_faenas.tenure_type_${rawT.concessionType}`)
                            : null,
                        keys: ['concessionType'],
                    },
                    {
                        id: 'cdv_rol',
                        label: t('b2b_faenas.tenure_rol'),
                        current: effectiveTenure?.rolNacionalMinero || '',
                        suggested: rawT.rolNacionalMinero,
                        keys: ['rolNacionalMinero'],
                    },
                    {
                        id: 'cdv_conservador',
                        label: t('b2b_faenas.tenure_conservador'),
                        current: effectiveTenure?.conservadorMinas || '',
                        suggested: rawT.conservadorMinas,
                        keys: ['conservadorMinas'],
                    },
                    {
                        id: 'cdv_insc',
                        label: t('b2b_faenas.overview_conservador_insc'),
                        current: prevInsc,
                        suggested: nextInsc || null,
                        keys: ['fojas', 'numero', 'anio', 'registroTipo', 'vuelta'],
                    },
                    {
                        id: 'cdv_commune',
                        label: t('b2b_faenas.field_commune'),
                        current: effectiveTenure?.commune || detail.project.commune || '',
                        suggested: rawT.commune,
                        keys: ['commune'],
                    },
                    {
                        id: 'cdv_region',
                        label: t('b2b_faenas.field_region'),
                        current: effectiveTenure?.region || detail.project.region || '',
                        suggested: rawT.region,
                        keys: ['region'],
                    },
                    {
                        id: 'cdv_surface',
                        label: t('b2b_faenas.tenure_surface'),
                        current:
                            typeof effectiveTenure?.surfaceHa === 'number'
                                ? `${effectiveTenure.surfaceHa} ha`
                                : '',
                        suggested:
                            typeof rawT.surfaceHa === 'number'
                                ? `${rawT.surfaceHa} ha`
                                : rawT.surfaceHa,
                        keys: ['surfaceHa'],
                    },
                    {
                        id: 'cdv_datum',
                        label: t('b2b_faenas.tenure_datum'),
                        current: effectiveTenure?.crsDatum || '',
                        suggested: rawT.crsDatum,
                        keys: ['crsDatum'],
                    },
                ]);
            }

            // 2. PATENTE_TGR — respetando explícitamente slotHint
            const effectiveTgrSubtype: TgrUploadSlotHint | undefined =
                kind === 'PATENTE_TGR'
                    ? slotHint ||
                      (ext.structuredProposal?.tgrPatent
                          ? resolveTgrDocumentSubtype(ext.structuredProposal.tgrPatent)
                          : 'CERTIFICADO_PAGO')
                    : undefined;

            if (kind === 'PATENTE_TGR' && ext.structuredProposal?.tgrPatent) {
                const rawP = ext.structuredProposal.tgrPatent;
                const newYearsList = resolveTgrPaidYearsFromRaw(rawP);
                const newYears = newYearsList.length > 0 ? newYearsList.join(', ') : null;

                if (effectiveTgrSubtype === 'COMPROBANTE_TRANSACCION') {
                    const prevYear = effectiveTenure?.tgrReceiptPaidYear
                        ? String(effectiveTenure.tgrReceiptPaidYear)
                        : '';
                    pushStructuredPairs('tgrPatent', [
                        {
                            id: 'tgr_rec_0',
                            label: t('b2b_faenas.patent_payer_rut'),
                            current:
                                effectiveTenure?.tgrReceiptPayerTaxId ||
                                effectiveTenure?.tgrPayerTaxId ||
                                '',
                            suggested: rawP.ownerTaxId,
                            keys: ['ownerTaxId', 'tgrReceiptPayerTaxId', 'tgrPayerTaxId'],
                        },
                        {
                            id: 'tgr_rec_1',
                            label: t('b2b_faenas.patent_folio'),
                            current:
                                effectiveTenure?.tgrReceiptFolio ||
                                effectiveTenure?.tgrPatentFolio ||
                                '',
                            suggested: rawP.folioNumber,
                            keys: ['folioNumber', 'tgrReceiptFolio', 'tgrPatentFolio'],
                        },
                        {
                            id: 'tgr_rec_2',
                            label: t('b2b_faenas.patent_paid_years'),
                            current: prevYear,
                            suggested: newYears,
                            keys: ['paidYears', 'latestPaidYear', 'tgrReceiptPaidYear'],
                        },
                        {
                            id: 'tgr_rec_3',
                            label: t('b2b_faenas.patent_payment_date'),
                            current:
                                formatIsoToChileanDate(
                                    effectiveTenure?.tgrReceiptPaymentDate ||
                                        effectiveTenure?.tgrPatentPaymentDate
                                ) || '',
                            suggested: rawP.paymentDate
                                ? formatIsoToChileanDate(String(rawP.paymentDate)) ||
                                  String(rawP.paymentDate)
                                : null,
                            keys: ['paymentDate', 'tgrReceiptPaymentDate', 'tgrPatentPaymentDate'],
                        },
                        {
                            id: 'tgr_rec_4',
                            label: t('b2b_faenas.patent_total_paid_clp'),
                            current:
                                formatClpAmount(
                                    effectiveTenure?.tgrReceiptTotalPaidClp ??
                                        effectiveTenure?.tgrTotalPagadoClp
                                ) || '',
                            suggested: formatClpAmount(rawP.totalPagadoClp),
                            keys: ['totalPagadoClp', 'tgrReceiptTotalPaidClp', 'tgrTotalPagadoClp'],
                        },
                        {
                            id: 'tgr_rec_5',
                            label: t('b2b_faenas.patent_bank_institution'),
                            current: effectiveTenure?.tgrReceiptBankInstitution || '',
                            suggested: rawP.bankInstitution,
                            keys: ['bankInstitution', 'tgrReceiptBankInstitution'],
                        },
                        {
                            id: 'tgr_rec_6',
                            label: t('b2b_faenas.patent_transaction_id'),
                            current: effectiveTenure?.tgrReceiptTransactionId || '',
                            suggested: rawP.transactionId,
                            keys: ['transactionId', 'tgrReceiptTransactionId'],
                        },
                    ]);
                } else {
                    const prevYears = Array.isArray(effectiveTenure?.tgrPatentPaidYears)
                        ? effectiveTenure.tgrPatentPaidYears
                        : [];
                    const prevLatest =
                        prevYears.length > 0 ? String(Math.max(...prevYears)) : '';
                    const prevInsc = effectiveTenure
                        ? formatTgrInscriptionRef({
                              registroTipo: effectiveTenure.tgrRegistroTipo,
                              fojas: effectiveTenure.tgrFojas,
                              numero: effectiveTenure.tgrNumero,
                              anio: effectiveTenure.tgrAnio,
                              conservadorComuna: effectiveTenure.tgrConservadorComuna,
                          }) || ''
                        : '';
                    const newInsc = formatTgrInscriptionRef({
                        registroTipo: rawP.registroTipo,
                        fojas: rawP.fojas,
                        numero: rawP.numero,
                        anio: rawP.anio,
                        conservadorComuna: rawP.conservadorComuna,
                    });
                    pushStructuredPairs('tgrPatent', [
                        {
                            id: 'tgr_cert_0',
                            label: t('b2b_faenas.tenure_rol'),
                            current: effectiveTenure?.rolNacionalMinero || '',
                            suggested: rawP.rolNacionalMinero,
                            keys: ['rolNacionalMinero'],
                        },
                        {
                            id: 'tgr_cert_1',
                            label: t('b2b_faenas.patent_paid_years'),
                            current: prevLatest,
                            suggested: newYears,
                            keys: ['paidYears', 'latestPaidYear'],
                        },
                        {
                            id: 'tgr_cert_2',
                            label: t('b2b_faenas.tenure_surface'),
                            current:
                                typeof effectiveTenure?.surfaceHa === 'number'
                                    ? `${effectiveTenure.surfaceHa} ha`
                                    : '',
                            suggested:
                                typeof rawP.surfaceHa === 'number'
                                    ? `${rawP.surfaceHa} ha`
                                    : rawP.surfaceHa,
                            keys: ['surfaceHa'],
                        },
                        {
                            id: 'tgr_cert_3',
                            label: t('b2b_faenas.patent_inscription_tgr'),
                            current: prevInsc,
                            suggested: newInsc,
                            keys: [
                                'registroTipo',
                                'fojas',
                                'numero',
                                'anio',
                                'conservadorComuna',
                            ],
                        },
                        {
                            id: 'tgr_cert_4',
                            label: t('b2b_faenas.patent_folio'),
                            current: effectiveTenure?.tgrPatentFolio || '',
                            suggested: rawP.folioNumber,
                            keys: ['folioNumber'],
                        },
                        {
                            id: 'tgr_cert_5',
                            label: t('b2b_faenas.patent_payment_date'),
                            current:
                                formatIsoToChileanDate(effectiveTenure?.tgrPatentPaymentDate) || '',
                            suggested: rawP.paymentDate
                                ? formatIsoToChileanDate(String(rawP.paymentDate)) ||
                                  String(rawP.paymentDate)
                                : null,
                            keys: ['paymentDate'],
                        },
                        {
                            id: 'tgr_cert_6',
                            label: t('b2b_faenas.patent_total_paid'),
                            current: formatClpAmount(effectiveTenure?.tgrTotalPagadoClp) || '',
                            suggested: formatClpAmount(rawP.totalPagadoClp),
                            keys: ['totalPagadoClp'],
                        },
                        {
                            id: 'tgr_cert_7',
                            label: t('b2b_faenas.patent_tasa_rebaja'),
                            current: effectiveTenure?.tgrTasaAnual || '',
                            suggested: rawP.tasaAnual,
                            keys: ['tasaAnual'],
                        },
                        {
                            id: 'tgr_cert_8',
                            label: t('b2b_faenas.patent_sancion_art149'),
                            current: formatClpAmount(effectiveTenure?.tgrSancionArt149Clp) || '',
                            suggested: formatClpAmount(rawP.sancionArt149Clp),
                            keys: ['sancionArt149Clp'],
                        },
                        {
                            id: 'tgr_cert_9',
                            label: t('b2b_faenas.patent_cert_number'),
                            current: effectiveTenure?.tgrCertificateNumber || '',
                            suggested: rawP.certificateNumber,
                            keys: ['certificateNumber'],
                        },
                        {
                            id: 'tgr_cert_10',
                            label: t('b2b_faenas.patent_commune_region'),
                            current: effectiveTenure?.tgrPatentCommune || '',
                            suggested: rawP.commune,
                            keys: ['commune'],
                        },
                    ]);
                }
            }

            // 3. CONTRATO_TERCERO — todos los campos extraídos (sin truncar)
            if (kind === 'CONTRATO_TERCERO' && ext.structuredProposal?.thirdPartyContract) {
                const rawTp = ext.structuredProposal.thirdPartyContract as Record<string, any>;
                const prevTp = effectiveTenure?.thirdPartyContract;
                pushStructuredPairs('thirdPartyContract', [
                    {
                        id: 'tp_type',
                        label: t('b2b_faenas.field_title_type'),
                        current: prevTp?.contractType
                            ? t(`b2b_faenas.title_${prevTp.contractType}`)
                            : '',
                        suggested: rawTp.contractType
                            ? t(`b2b_faenas.title_${rawTp.contractType}`)
                            : null,
                        keys: ['contractType', 'exploitationTitleType'],
                    },
                    {
                        id: 'tp_grantor',
                        label: t('b2b_faenas.field_grantor'),
                        current: prevTp?.grantorName || '',
                        suggested: rawTp.grantorName,
                        keys: ['grantorName', 'thirdPartyGrantorName'],
                    },
                    {
                        id: 'tp_rut',
                        label: t('b2b_faenas.field_grantor_rut'),
                        current: prevTp?.grantorTaxId || '',
                        suggested: rawTp.grantorTaxId,
                        keys: ['grantorTaxId', 'thirdPartyGrantorTaxId'],
                    },
                    {
                        id: 'tp_start',
                        label: t('b2b_faenas.field_contract_start'),
                        current: formatIsoToChileanDate(prevTp?.startDate) || '',
                        suggested: rawTp.startDate
                            ? formatIsoToChileanDate(String(rawTp.startDate)) ||
                              String(rawTp.startDate)
                            : null,
                        keys: ['startDate', 'thirdPartyStartDate'],
                    },
                    {
                        id: 'tp_end',
                        label: t('b2b_faenas.field_contract_end'),
                        current: prevTp?.isIndefinite
                            ? t('b2b_faenas.field_indefinite')
                            : formatIsoToChileanDate(prevTp?.endDate) || '',
                        suggested:
                            rawTp.isIndefinite === true
                                ? t('b2b_faenas.field_indefinite')
                                : rawTp.endDate
                                  ? formatIsoToChileanDate(String(rawTp.endDate)) ||
                                    String(rawTp.endDate)
                                  : null,
                        keys: ['endDate', 'thirdPartyEndDate', 'isIndefinite'],
                    },
                    {
                        id: 'tp_notary',
                        label: t('b2b_faenas.field_notary_ref'),
                        current: prevTp?.notaryOrRegistryRef || '',
                        suggested: rawTp.notaryOrRegistryRef,
                        keys: ['notaryOrRegistryRef', 'repertorioNumber', 'notarizationDate'],
                    },
                    {
                        id: 'tp_hipotecas',
                        label: t('b2b_faenas.field_hipotecas'),
                        current:
                            typeof prevTp?.hipotecasInscribed === 'boolean'
                                ? prevTp.hipotecasInscribed
                                    ? t('b2b_faenas.hipoteca_inscribed')
                                    : t('b2b_faenas.hipoteca_not_inscribed')
                                : '',
                        suggested:
                            typeof rawTp.hipotecasInscribed === 'boolean'
                                ? rawTp.hipotecasInscribed
                                    ? t('b2b_faenas.hipoteca_inscribed')
                                    : t('b2b_faenas.hipoteca_not_inscribed')
                                : null,
                        keys: ['hipotecasInscribed'],
                    },
                    {
                        id: 'tp_enami',
                        label: t('b2b_faenas.field_enami_faculty'),
                        current:
                            typeof prevTp?.hasCommercialFacultyEnami === 'boolean'
                                ? prevTp.hasCommercialFacultyEnami
                                    ? t('b2b_faenas.yes_label')
                                    : t('b2b_faenas.no_label')
                                : '',
                        suggested:
                            typeof rawTp.hasCommercialFacultyEnami === 'boolean'
                                ? rawTp.hasCommercialFacultyEnami
                                    ? t('b2b_faenas.yes_label')
                                    : t('b2b_faenas.no_label')
                                : null,
                        keys: ['hasCommercialFacultyEnami'],
                    },
                    {
                        id: 'tp_payer',
                        label: t('b2b_faenas.field_patent_payer_party'),
                        current: prevTp?.patentPayerParty
                            ? t(`b2b_faenas.patent_payer_${prevTp.patentPayerParty}`)
                            : '',
                        suggested: rawTp.patentPayerParty
                            ? t(`b2b_faenas.patent_payer_${rawTp.patentPayerParty}`)
                            : null,
                        keys: ['patentPayerParty'],
                    },
                ]);
            }

            // 4. INSTRUMENTO (PEC / DM + Plan de Cierre Ley 20.551) — todos los campos extraídos
            const rawSern = (ext.structuredProposal?.sernageomin || {}) as Record<string, any>;
            const rawDigest = (ext.instrumentDigest || {}) as Record<string, any>;
            if (kind === 'INSTRUMENTO') {
                const prevSern = detail.project.sernageomin;
                const prevDig = detail.project.instrumentDigest;
                pushStructuredPairs('sernageomin', [
                    {
                        id: 'inst_res_num',
                        label: t('b2b_faenas.field_res_number'),
                        current: prevSern?.resolutionNumber || prevDig?.resolutionNumber || '',
                        suggested: rawSern.resolutionNumber || rawDigest.resolutionNumber,
                        keys: ['resolutionNumber'],
                    },
                    {
                        id: 'inst_res_date',
                        label: t('b2b_faenas.field_res_date'),
                        current:
                            formatIsoToChileanDate(
                                prevSern?.resolutionDate || prevDig?.resolutionDate
                            ) || '',
                        suggested:
                            rawSern.resolutionDate || rawDigest.resolutionDate
                                ? formatIsoToChileanDate(
                                      String(rawSern.resolutionDate || rawDigest.resolutionDate)
                                  ) || String(rawSern.resolutionDate || rawDigest.resolutionDate)
                                : null,
                        keys: ['resolutionDate'],
                    },
                    {
                        id: 'inst_expiry',
                        label: t('b2b_faenas.field_permit_expiry'),
                        current:
                            formatIsoToChileanDate(prevSern?.expiryDate || prevDig?.expiryDate) ||
                            '',
                        suggested:
                            rawSern.expiryDate || rawDigest.expiryDate
                                ? formatIsoToChileanDate(
                                      String(rawSern.expiryDate || rawDigest.expiryDate)
                                  ) || String(rawSern.expiryDate || rawDigest.expiryDate)
                                : null,
                        keys: ['expiryDate'],
                    },
                    {
                        id: 'inst_tpm',
                        label: t('b2b_faenas.field_tpm'),
                        current:
                            typeof prevSern?.authorizedMonthlyTpm === 'number'
                                ? `${prevSern.authorizedMonthlyTpm.toLocaleString('es-CL')} t/mes`
                                : '',
                        suggested:
                            typeof (rawSern.authorizedMonthlyTpm ?? rawDigest.authorizedMonthlyTpm) ===
                            'number'
                                ? `${Number(rawSern.authorizedMonthlyTpm ?? rawDigest.authorizedMonthlyTpm).toLocaleString('es-CL')} t/mes`
                                : null,
                        keys: ['authorizedMonthlyTpm'],
                    },
                    {
                        id: 'inst_useful_life',
                        label: t('b2b_faenas.field_useful_life'),
                        current:
                            typeof prevDig?.usefulLifeYears === 'number'
                                ? String(prevDig.usefulLifeYears)
                                : '',
                        suggested:
                            typeof rawDigest.usefulLifeYears === 'number'
                                ? String(rawDigest.usefulLifeYears)
                                : null,
                        keys: ['usefulLifeYears'],
                    },
                    {
                        id: 'inst_rol',
                        label: t('b2b_faenas.tenure_rol'),
                        current:
                            prevDig?.rolNacionalMinero ||
                            effectiveTenure?.rolNacionalMinero ||
                            '',
                        suggested: rawDigest.rolNacionalMinero || rawSern.rolNacionalMinero,
                        keys: ['rolNacionalMinero'],
                    },
                    {
                        id: 'inst_closure_res',
                        label: t('b2b_faenas.field_closure_plan_resolution'),
                        current:
                            prevSern?.closurePlanResolution ||
                            prevDig?.closurePlanResolution ||
                            '',
                        suggested:
                            rawSern.closurePlanResolution || rawDigest.closurePlanResolution,
                        keys: ['closurePlanResolution'],
                    },
                    {
                        id: 'inst_closure_date',
                        label: t('b2b_faenas.field_closure_plan_date'),
                        current:
                            formatIsoToChileanDate(
                                prevSern?.closurePlanResolutionDate ||
                                    prevDig?.closurePlanResolutionDate
                            ) || '',
                        suggested:
                            rawSern.closurePlanResolutionDate || rawDigest.closurePlanResolutionDate
                                ? formatIsoToChileanDate(
                                      String(
                                          rawSern.closurePlanResolutionDate ||
                                              rawDigest.closurePlanResolutionDate
                                      )
                                  ) ||
                                  String(
                                      rawSern.closurePlanResolutionDate ||
                                          rawDigest.closurePlanResolutionDate
                                  )
                                : null,
                        keys: ['closurePlanResolutionDate'],
                    },
                    {
                        id: 'inst_closure_expiry',
                        label: t('b2b_faenas.field_closure_plan_expiry'),
                        current:
                            formatIsoToChileanDate(
                                prevSern?.closurePlanExpiryDate ||
                                    prevDig?.closurePlanExpiryDate
                            ) || '',
                        suggested:
                            rawSern.closurePlanExpiryDate || rawDigest.closurePlanExpiryDate
                                ? formatIsoToChileanDate(
                                      String(
                                          rawSern.closurePlanExpiryDate ||
                                              rawDigest.closurePlanExpiryDate
                                      )
                                  ) ||
                                  String(
                                      rawSern.closurePlanExpiryDate ||
                                          rawDigest.closurePlanExpiryDate
                                  )
                                : null,
                        keys: ['closurePlanExpiryDate', 'closurePlanUsefulLifeYears'],
                    },
                    {
                        id: 'inst_rca',
                        label: t('b2b_faenas.field_rca_sea'),
                        current: prevSern?.rcaNumber || prevDig?.rcaNumber || '',
                        suggested: rawSern.rcaNumber || rawDigest.rcaNumber,
                        keys: ['rcaNumber'],
                    },
                ]);
            }

            // 5. ENAMI
            if (isEnamiKind && ext.structuredProposal?.enamiPadron) {
                const rawE = ext.structuredProposal.enamiPadron;
                const prevE = detail.project.enamiPadron;
                pushStructuredPairs('enamiPadron', [
                    {
                        id: 'enami_field_0',
                        label: t('b2b_faenas.enami_padron_number'),
                        current: prevE?.padronNumber || '',
                        suggested: rawE.padronNumber ? String(rawE.padronNumber) : null,
                        keys: ['padronNumber'],
                    },
                    {
                        id: 'enami_field_1',
                        label: t('b2b_faenas.enami_validity'),
                        current: formatIsoToChileanDate(prevE?.expiryDate) || '',
                        suggested: rawE.expiryDate
                            ? formatIsoToChileanDate(rawE.expiryDate) || rawE.expiryDate
                            : null,
                        keys: ['expiryDate'],
                    },
                    {
                        id: 'enami_field_2',
                        label: t('b2b_faenas.enami_monthly_quota'),
                        current:
                            typeof prevE?.authorizedMonthlyTms === 'number'
                                ? `${prevE.authorizedMonthlyTms.toLocaleString('es-CL')} TMS/mes`
                                : '',
                        suggested:
                            typeof rawE.authorizedMonthlyTms === 'number'
                                ? `${rawE.authorizedMonthlyTms.toLocaleString('es-CL')} TMS/mes`
                                : null,
                        keys: ['authorizedMonthlyTms'],
                    },
                    {
                        id: 'enami_field_3',
                        label: t('b2b_faenas.enami_modality'),
                        current: prevE?.modality && prevE.modality !== 'NONE' ? prevE.modality : '',
                        suggested:
                            rawE.modality && rawE.modality !== 'NONE' ? rawE.modality : null,
                        keys: ['modality'],
                    },
                    {
                        id: 'enami_field_4',
                        label: t('b2b_faenas.enami_plants'),
                        current: prevE?.enabledPlants?.join(', ') || '',
                        suggested:
                            Array.isArray(rawE.enabledPlants) && rawE.enabledPlants.length > 0
                                ? rawE.enabledPlants.join(', ')
                                : null,
                        keys: ['enabledPlants'],
                    },
                    {
                        id: 'enami_field_5',
                        label: t('b2b_faenas.enami_minerals'),
                        current: prevE?.authorizedMinerals?.join(', ') || '',
                        suggested:
                            Array.isArray(rawE.authorizedMinerals) &&
                            rawE.authorizedMinerals.length > 0
                                ? rawE.authorizedMinerals.join(', ')
                                : null,
                        keys: ['authorizedMinerals'],
                    },
                ]);
            }

            // Hechos públicos y económicos reservados (sin prefijo interno)
            const publicFactKeys: string[] = [];
            publicFacts.forEach((f, idx) => {
                const k = f.factId || `fact_${idx}`;
                publicFactKeys.push(k);
                diffItems.push({
                    id: k,
                    field: `${f.section} · ${f.label}`,
                    current: '',
                    suggested: `${f.value}${f.unit ? ` ${f.unit}` : ''}`,
                    sourcePage: f.sourcePage,
                    severity: f.severity,
                });
            });

            const privateFactKeys: string[] = [];
            privateEconFacts.forEach((f, idx) => {
                const k = `priv_${f.factId || idx}`;
                privateFactKeys.push(k);
                diffItems.push({
                    id: k,
                    field: `${f.section} · ${f.label}`,
                    current: '',
                    suggested: `${f.value}${f.unit ? ` ${f.unit}` : ''}`,
                    sourcePage: f.sourcePage,
                    severity: f.severity,
                });
            });

            const deadlineKeys: string[] = [];
            deadlines.forEach((d, idx) => {
                const k = d.deadlineId || `dl_${idx}`;
                deadlineKeys.push(k);
                diffItems.push({
                    id: k,
                    field: `${t('b2b_digest.deadline_prefix')} · ${d.label}`,
                    current: '',
                    suggested: `${formatIsoToChileanDate(d.dueDate) || d.dueDate.slice(0, 10)} (${d.consequence})`,
                    sourcePage: d.sourcePage,
                    severity: 'ATTENTION',
                });
            });

            // Resolver categoría final respetando autodetección DM vs PEC
            const resolveFinalInstrumentDocCategory = (): MiningDocumentCategory => {
                if (
                    ext.documentCategory === 'RES_SERNAGEOMIN_DM' ||
                    ext.instrumentDigest?.instrumentCategory === 'DECLARACION_MINERA' ||
                    rawSern.regulatoryStage === 'DECLARACION_MINERA'
                ) {
                    return 'RES_SERNAGEOMIN_DM';
                }
                if (
                    ext.documentCategory === 'RES_SERNAGEOMIN_PM' ||
                    ext.instrumentDigest?.instrumentCategory === 'PEC'
                ) {
                    return 'RES_SERNAGEOMIN_PM';
                }
                if (
                    currentInstCat === 'DECLARACION_MINERA' ||
                    detail.project.designTargetInstrument === 'DECLARACION_MINERA'
                ) {
                    return 'RES_SERNAGEOMIN_DM';
                }
                return 'RES_SERNAGEOMIN_PM';
            };

            const documentCategory: MiningDocumentCategory =
                isEnamiKind || isOfftakeKind
                    ? kind
                    : kind === 'CDV'
                      ? 'CDV'
                      : kind === 'PATENTE_TGR'
                        ? 'PATENTE_TGR'
                        : kind === 'CONTRATO_TERCERO'
                          ? 'CONTRATO_TERCERO'
                          : resolveFinalInstrumentDocCategory();

            const normalizedTgrPatch =
                kind === 'PATENTE_TGR' && ext.structuredProposal?.tgrPatent
                    ? {
                          tgrPatent: {
                              ...ext.structuredProposal.tgrPatent,
                              documentSubtype: effectiveTgrSubtype,
                          },
                      }
                    : {};

            // Consolidar campos closurePlan* entre sernageomin e instrumentDigest sin pérdida
            const mergedClosureSernageomin =
                kind === 'INSTRUMENTO'
                    ? {
                          ...rawSern,
                          ...(rawDigest.closurePlanResolution && !rawSern.closurePlanResolution
                              ? { closurePlanResolution: rawDigest.closurePlanResolution }
                              : {}),
                          ...(rawDigest.closurePlanResolutionDate &&
                          !rawSern.closurePlanResolutionDate
                              ? { closurePlanResolutionDate: rawDigest.closurePlanResolutionDate }
                              : {}),
                          ...(rawDigest.closurePlanExpiryDate && !rawSern.closurePlanExpiryDate
                              ? { closurePlanExpiryDate: rawDigest.closurePlanExpiryDate }
                              : {}),
                          ...(rawDigest.closurePlanUsefulLifeYears &&
                          !rawSern.closurePlanUsefulLifeYears
                              ? {
                                    closurePlanUsefulLifeYears:
                                        rawDigest.closurePlanUsefulLifeYears,
                                }
                              : {}),
                          ...(rawDigest.closurePlanType && !rawSern.closurePlanType
                              ? { closurePlanType: rawDigest.closurePlanType }
                              : {}),
                      }
                    : ext.structuredProposal?.sernageomin;

            const mergedInstrumentDigest = ext.instrumentDigest
                ? {
                      ...ext.instrumentDigest,
                      ...(extractedMediaList.length > 0
                          ? { extractedMedia: extractedMediaList }
                          : {}),
                      ...(mergedClosureSernageomin?.closurePlanResolution &&
                      !ext.instrumentDigest.closurePlanResolution
                          ? {
                                closurePlanResolution:
                                    mergedClosureSernageomin.closurePlanResolution,
                            }
                          : {}),
                      ...(mergedClosureSernageomin?.closurePlanResolutionDate &&
                      !ext.instrumentDigest.closurePlanResolutionDate
                          ? {
                                closurePlanResolutionDate:
                                    mergedClosureSernageomin.closurePlanResolutionDate,
                            }
                          : {}),
                      ...(mergedClosureSernageomin?.closurePlanExpiryDate &&
                      !ext.instrumentDigest.closurePlanExpiryDate
                          ? {
                                closurePlanExpiryDate:
                                    mergedClosureSernageomin.closurePlanExpiryDate,
                            }
                          : {}),
                      ...(mergedClosureSernageomin?.closurePlanUsefulLifeYears &&
                      !ext.instrumentDigest.closurePlanUsefulLifeYears
                          ? {
                                closurePlanUsefulLifeYears:
                                    mergedClosureSernageomin.closurePlanUsefulLifeYears,
                            }
                          : {}),
                  }
                : undefined;

            const baseStructuredPatch: Record<string, any> = {
                ...(ext.structuredProposal || {}),
                ...normalizedTgrPatch,
                ...(mergedClosureSernageomin ? { sernageomin: mergedClosureSernageomin } : {}),
                ...(mergedInstrumentDigest ? { instrumentDigest: mergedInstrumentDigest } : {}),
                ...(ext.locationHints ? { locationHints: ext.locationHints } : {}),
                ...(extractedMediaList.length > 0 ? { extractedMedia: extractedMediaList } : {}),
                ...(effectiveTenure?.tenureId
                    ? { tenureId: effectiveTenure.tenureId, targetTenureId: effectiveTenure.tenureId }
                    : {}),
            };

            const buildFilteredCommitPayload = (
                approvedMap: Record<string, boolean>
            ): Omit<CommitHitlDocumentExtendedPayload, 'confirmationKeyword' | 'stepUpProof'> => {
                const finalFacts = publicFacts.filter(
                    (_, idx) => approvedMap[publicFactKeys[idx]] !== false
                );
                const finalPrivateFacts = privateEconFacts.filter(
                    (_, idx) => approvedMap[privateFactKeys[idx]] !== false
                );
                const finalDeadlines = deadlines.filter(
                    (_, idx) => approvedMap[deadlineKeys[idx]] !== false
                );

                // Preservar íntegramente `structuredProposal` y remover solo claves desmarcadas explícitamente
                const clonedPatch: Record<string, any> = {
                    ...baseStructuredPatch,
                    ...(baseStructuredPatch.tenure
                        ? { tenure: { ...baseStructuredPatch.tenure } }
                        : {}),
                    ...(baseStructuredPatch.tgrPatent
                        ? { tgrPatent: { ...baseStructuredPatch.tgrPatent } }
                        : {}),
                    ...(baseStructuredPatch.enamiPadron
                        ? { enamiPadron: { ...baseStructuredPatch.enamiPadron } }
                        : {}),
                    ...(baseStructuredPatch.thirdPartyContract
                        ? { thirdPartyContract: { ...baseStructuredPatch.thirdPartyContract } }
                        : {}),
                    ...(baseStructuredPatch.sernageomin
                        ? { sernageomin: { ...baseStructuredPatch.sernageomin } }
                        : {}),
                    ...(baseStructuredPatch.instrumentDigest
                        ? { instrumentDigest: { ...baseStructuredPatch.instrumentDigest } }
                        : {}),
                };

                structuredPatchFieldMap.forEach((mapping, diffId) => {
                    if (approvedMap[diffId] === false) {
                        const bucket = clonedPatch[mapping.scope];
                        if (bucket && typeof bucket === 'object') {
                            mapping.keys.forEach((k) => {
                                delete bucket[k];
                            });
                        }
                        if (mapping.scope === 'sernageomin' && clonedPatch.instrumentDigest) {
                            mapping.keys.forEach((k) => {
                                delete clonedPatch.instrumentDigest[k];
                            });
                        }
                        if (mapping.scope === 'thirdPartyContract' && clonedPatch.tenure) {
                            mapping.keys.forEach((k) => {
                                delete clonedPatch.tenure[k];
                            });
                        }
                    }
                });

                if (finalPrivateFacts.length > 0) {
                    clonedPatch.privateEconomicFacts = finalPrivateFacts;
                } else {
                    delete clonedPatch.privateEconomicFacts;
                }

                let sanitizedDigest: DynamicContractDigest | undefined;
                if (ext.digest) {
                    sanitizedDigest = {
                        ...ext.digest,
                        projectId: selectedProjectId,
                        tenantId: accountId || detail.project.tenantId,
                        criticalFacts: finalFacts,
                        extractedDeadlines: finalDeadlines,
                        hitlConfirmed: false,
                    };
                }

                return {
                    documentCategory,
                    ...(kind === 'PATENTE_TGR' && effectiveTgrSubtype
                        ? { slotHint: effectiveTgrSubtype }
                        : {}),
                    accessTier,
                    casSha256: uploaded.sha256,
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    ...(sanitizedDigest ? { digest: sanitizedDigest } : {}),
                    approvedFacts: finalFacts,
                    approvedDeadlines: finalDeadlines,
                    approvedStructuredPatch: clonedPatch,
                    ...(ext.locationHints ? { locationHints: ext.locationHints } : {}),
                    ...(extractedMediaList.length > 0 ? { extractedMedia: extractedMediaList } : {}),
                    ...(finalPrivateFacts.length > 0
                        ? { privateEconomicFacts: finalPrivateFacts }
                        : {}),
                    ...(ext.executiveSummary ? { executiveSummary: ext.executiveSummary } : {}),
                };
            };

            const actionTitle = isEnamiKind
                ? t('b2b_faenas.tab_enami')
                : isOfftakeKind
                  ? t('b2b_faenas.tab_poderes_compra')
                  : kind === 'CDV'
                    ? t('b2b_faenas.btn_renew_cdv')
                    : kind === 'PATENTE_TGR'
                      ? t('b2b_faenas.btn_upload_tgr')
                      : kind === 'CONTRATO_TERCERO'
                        ? t('b2b_faenas.btn_upload_third_party')
                        : t('b2b_faenas.btn_upload_instrument');

            const telemetryLine = formatCasTelemetry(
                uploaded.originalBytes,
                uploaded.optimizedBytes,
                uploaded.savingsPct
            );
            if (telemetryLine) {
                setLastTelemetryByTab((prev) => ({
                    ...prev,
                    [uploadTab]: telemetryLine,
                }));
            }

            const basePayloadForOtp = buildFilteredCommitPayload({});
            const modalDescription = telemetryLine
                ? `${uploaded.filename} · ${telemetryLine}`
                : uploaded.filename;

            // Diálogo único unificado: revisión granular 1-a-1 + Step-Up OTP + "ACTUALIZAR"
            setPendingStepUp({
                actionType: 'DOCUMENT_COMMIT_HITL',
                title: actionTitle,
                description: modalDescription,
                payloadForHash: basePayloadForOtp,
                comparisonDiff: diffItems.length > 0 ? diffItems : undefined,
                granularSelection: diffItems.length > 0,
                resolvePayloadForHash:
                    diffItems.length > 0 ? buildFilteredCommitPayload : undefined,
                execute: async (res) => {
                    const finalCommitPayload =
                        diffItems.length > 0 && res.approvedMap
                            ? buildFilteredCommitPayload(res.approvedMap)
                            : basePayloadForOtp;
                    await b2bProjectsService.commitHitlDocument(
                        selectedProjectId,
                        {
                            ...finalCommitPayload,
                            confirmationKeyword: 'ACTUALIZAR',
                            stepUpProof: res.stepUpProof,
                        },
                        accountId
                    );
                    setNoticeMsg(
                        telemetryLine
                            ? `${t('b2b_faenas.saved_ok')} · ${telemetryLine}`
                            : t('b2b_faenas.saved_ok')
                    );
                    await refreshAfterMutation(selectedProjectId);
                },
            });
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_digest.err_extract'));
        } finally {
            setUploadingDocKind(null);
        }
    };

    const handleStepUpConfirmed = async (res: AdminStepUpOtpConfirmResult) => {
        if (!pendingStepUp) return;
        setExecutingStepUp(true);
        setErrorMsg(null);
        try {
            await pendingStepUp.execute(res);
            setPendingStepUp(null);
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_faenas.err_authorized_op'));
            throw err;
        } finally {
            setExecutingStepUp(false);
        }
    };

    const project = useMemo(
        () =>
            selectedProjectId
                ? detail?.project || projects.find((p) => p.projectId === selectedProjectId) || null
                : null,
        [detail?.project, projects, selectedProjectId]
    );

    const effectiveManagerName = useMemo(() => {
        const uid = project?.effectiveManagerUid || project?.primaryManagerUid || null;
        if (!uid) return null;
        return members.find((m) => m.uid === uid)?.fullName || null;
    }, [members, project?.effectiveManagerUid, project?.primaryManagerUid]);

    const canEditOperationalGis = useMemo(() => {
        if (mode === 'ADMIN') return true;
        const activeMembership = (profile?.memberships || []).find(
            (m) => m.accountId === accountId
        );
        const activeMember = user?.uid
            ? members.find((m) => m.uid === user.uid)
            : undefined;
        const rawScope = String(
            (activeMember as any)?.b2bScope ||
                (activeMembership as any)?.b2bScope ||
                (profile as any)?.b2bScope ||
                (currentAccount as any)?.b2bScope ||
                ''
        )
            .trim()
            .toUpperCase();
        if (rawScope === 'FIELD_WORKER' || rawScope === 'SITE_AUDITOR') {
            return false;
        }
        if (rawScope === 'OPERATIONS_MANAGER' || rawScope === 'CONTRACTUAL_ADMIN') {
            return true;
        }
        const rawRole = String(
            activeMembership?.role || profile?.role || (activeMember as any)?.role || ''
        )
            .trim()
            .toUpperCase();
        return (
            rawRole === 'DEV_ROOT' ||
            rawRole === 'SUPER_ADMIN' ||
            rawRole === 'OWNER' ||
            rawRole === 'ADMIN' ||
            rawRole === 'GENERAL_ADMIN' ||
            rawRole === 'SUBSCRIPTION_ADMIN'
        );
    }, [accountId, currentAccount, members, mode, profile, user?.uid]);

    const hasDocuments = useMemo(() => {
        if (!project) return false;
        if ((detail?.legalDocuments?.length ?? 0) > 0) return true;
        if ((detail?.digests?.length ?? 0) > 0) return true;
        if (project.instrumentDigest?.casSha256 || project.sernageomin?.resolutionCasSha256) {
            return true;
        }
        if (
            (detail?.tenures || []).some(
                (ten) =>
                    Boolean(ten.cdvCasSha256) ||
                    Boolean(ten.tgrPatentCasSha256) ||
                    Boolean(ten.tgrReceiptCasSha256) ||
                    Boolean(ten.thirdPartyContract?.contractCasSha256)
            )
        ) {
            return true;
        }
        return false;
    }, [detail?.digests, detail?.legalDocuments, detail?.tenures, project]);

    if (!currentAccount) return null;

    // ── VISTA 1: LISTADO FULL-BLEED DE FAENAS ─────────────────────────────────
    if (!selectedProjectId) {
        return (
            <div className="w-full h-full min-h-0 flex flex-col overflow-hidden bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] font-sans select-none rounded-none shadow-none">
                {errorMsg && (
                    <div className="shrink-0 px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] flex items-center justify-between gap-fib-13 font-sans text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                        <span className="min-w-0 truncate">{errorMsg}</span>
                        <button
                            type="button"
                            onClick={() => setErrorMsg(null)}
                            title={t('core_common.close')}
                            aria-label={t('core_common.close')}
                            className={FLAT_ICON_BTN}
                        >
                            <span className="material-symbols-outlined text-[20px]">close</span>
                        </button>
                    </div>
                )}

                {noticeMsg && (
                    <div className="shrink-0 px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#00AEEF] flex items-center justify-between gap-fib-13 font-sans text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                        <span className="min-w-0 truncate">{noticeMsg}</span>
                        <button
                            type="button"
                            onClick={() => setNoticeMsg(null)}
                            title={t('core_common.close')}
                            aria-label={t('core_common.close')}
                            className={FLAT_ICON_BTN}
                        >
                            <span className="material-symbols-outlined text-[20px]">close</span>
                        </button>
                    </div>
                )}

                {!readOnly && showTopologyUpgrade && (
                    <div className="shrink-0 px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                        <TopologyUpgradeDrawer
                            members={eligibleUpgradeManagers}
                            upgradeManagerUid={upgradeManagerUid}
                            onChangeManagerUid={setUpgradeManagerUid}
                            onSubmit={handleSubmitTopologyUpgrade}
                            onClose={() => setShowTopologyUpgrade(false)}
                        />
                    </div>
                )}

                <div className="flex-1 min-h-0 overflow-y-auto flex flex-col">
                    <div className="flex-1 min-h-0">
                        <FaenasListPanel
                            projects={projects}
                            alerts={alerts}
                            loading={loadingList}
                            canCreate={!readOnly}
                            title={readOnly ? t('b2b_operacion.title') : t('b2b_faenas.title')}
                            onSelectProject={(pid) => {
                                setErrorMsg(null);
                                setNoticeMsg(null);
                                setSelectedProjectId(pid);
                            }}
                            onRequestNewSite={readOnly ? undefined : handleRequestNewSite}
                        />
                    </div>

                    {readOnly && members.length > 0 && (
                        <footer className="shrink-0 px-fib-21 py-fib-13 flex items-center justify-between border-t border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense uppercase text-[#475569] dark:text-[#8A93A6]">
                            <span className="tabular-nums">
                                {t('b2b_operacion.sec_roster')}: {members.length}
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
                        open={draftDialogOpen}
                        accountId={accountId}
                        onCancel={() => setDraftDialogOpen(false)}
                        onCreated={(createdProject) => {
                            setDraftDialogOpen(false);
                            createdDraftIdRef.current = createdProject.projectId;
                            setProjects((prev) => [
                                createdProject,
                                ...prev.filter((p) => p.projectId !== createdProject.projectId),
                            ]);
                            setSelectedProjectId(createdProject.projectId);
                            void loadProjectsAndAlerts();
                        }}
                    />
                )}

                {!readOnly && (
                    <AdminStepUpOtpModal
                        open={Boolean(pendingStepUp)}
                        accountId={accountId}
                        actionType={pendingStepUp?.actionType || 'OTHER'}
                        title={pendingStepUp?.title}
                        description={pendingStepUp?.description}
                        payloadForHash={pendingStepUp?.payloadForHash}
                        comparisonDiff={pendingStepUp?.comparisonDiff}
                        granularSelection={pendingStepUp?.granularSelection}
                        beforeVerify={pendingStepUp?.beforeVerify}
                        resolvePayloadForHash={pendingStepUp?.resolvePayloadForHash}
                        extraContent={pendingStepUp?.extraContent}
                        loading={executingStepUp}
                        onConfirmed={handleStepUpConfirmed}
                        onCancel={() => {
                            if (!executingStepUp) setPendingStepUp(null);
                        }}
                    />
                )}
            </div>
        );
    }

    // ── VISTA 2: FICHA FULL-BLEED DE FAENA (8 PESTAÑAS DE PRIMER NIVEL) ──────
    const isDraft = project?.lifecycleState === 'DRAFT';
    const eligibility = project
        ? resolveProjectRealEligibility(project, projectAlerts)
        : 'DESIGN_ONLY';
    const isBlockedLegal = !isDraft && eligibility === 'BLOCKED_LEGAL';
    const openCriticalCount = projectAlerts.filter(
        (a) => a.status !== 'RESOLVED' && a.severity === 'CRITICAL'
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
          ].filter(Boolean)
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

    const TAB_TO_BUCKET: Partial<Record<ShellTab, PillarFindingsBucketKey>> = {
        DOMINIO: 'P1_CDV',
        PATENTE: 'P2_TGR',
        TIPO_USO: 'P3_THIRD_PARTY',
        INSTRUMENTO: 'P4_SERNAGEOMIN',
        ENAMI: 'P6_ENAMI',
        PODERES_COMPRA: 'P7_COMPRADORES',
        UBICACION: 'UBICACION',
    };

    const getFindingsForTab = (tabId: ShellTab): PillarFinding[] =>
        projectFindings.filter((f) => f.remediationTab === tabId);

    const getAlertsForTab = (tabId: ShellTab): ComplianceAlert[] =>
        projectAlerts.filter(
            (a) => a.status !== 'RESOLVED' && resolveAlertTargetTab(a) === tabId
        );

    const getTabIndicatorStatus = (tabId: ShellTab): 'exception' | 'verified' | 'nominal' => {
        if (tabId === 'OVERVIEW') {
            if (eligibility === 'BLOCKED_LEGAL' || eligibility === 'ELIGIBLE_WITH_GAPS') {
                return 'exception';
            }
            if (eligibility === 'ELIGIBLE' && !isDraft) return 'verified';
            return 'nominal';
        }
        const bucketKey = TAB_TO_BUCKET[tabId];
        const bucket = bucketKey ? project?.findingsSummary?.byPillar?.[bucketKey] : undefined;
        const tabFindings = getFindingsForTab(tabId).filter(
            (f) => f.status !== 'RESOLVED_BY_DOC' && f.status !== 'RESOLVED_AUTO'
        );
        const tabAlerts = getAlertsForTab(tabId);
        const hasException =
            Boolean(
                bucket &&
                    (bucket.applicable !== false) &&
                    (bucket.criticalMissing > 0 || bucket.conflicts > 0 || bucket.blockingCount > 0)
            ) ||
            tabFindings.some(
                (f) =>
                    f.blockingOperation ||
                    f.severity === 'CRITICAL' ||
                    f.kind === 'MISSING_CRITICAL' ||
                    f.kind === 'CONFLICT_CROSS_PILLAR'
            ) ||
            tabAlerts.some((a) => a.blocking === true || a.severity === 'CRITICAL');
        if (hasException) return 'exception';
        if (
            bucket &&
            bucket.applicable !== false &&
            bucket.criticalMissing === 0 &&
            bucket.conflicts === 0 &&
            bucket.blockingCount === 0
        ) {
            return 'verified';
        }
        return 'nominal';
    };

    const coreDraftTabs: ShellTab[] = [
        'DOMINIO',
        'PATENTE',
        'TIPO_USO',
        'INSTRUMENTO',
        'UBICACION',
    ];
    const completedCoreCount = coreDraftTabs.filter(
        (tabId) => getTabIndicatorStatus(tabId) === 'verified'
    ).length;
    const nextIncompleteDraftTab: ShellTab | null =
        coreDraftTabs.find((tabId) => getTabIndicatorStatus(tabId) !== 'verified') || null;

    const activePdfJob = pdfJobsByTab[activeTab] ?? null;
    const activePdfJobPct =
        activePdfJob && activePdfJob.pagesTotal > 0
            ? Math.min(100, Math.round((activePdfJob.pagesDigested / activePdfJob.pagesTotal) * 100))
            : 0;
    const activePdfJobFailed = Boolean(
        activePdfJob && (activePdfJob.pagesFailed > 0 || activePdfJob.status === 'FAILED')
    );
    const activeTelemetryLine = lastTelemetryByTab[activeTab] ?? null;

    const isAnyBusy =
        loadingDetail ||
        reprocessingCas ||
        savingThirdPartyManual ||
        uploadingDocKind !== null;

    return (
        <div className="w-full h-full min-h-0 flex flex-col overflow-hidden bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] font-sans select-none rounded-none shadow-none">
            {/* Cabecera Contextual Única (56px, MBUX Zero-Layer) */}
            <header className="h-14 shrink-0 px-fib-21 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center justify-between gap-fib-13">
                <div className="flex items-center gap-fib-13 min-w-0">
                    <button
                        type="button"
                        onClick={() => {
                            setSelectedProjectId('');
                            setEditingGeneral(false);
                            setErrorMsg(null);
                            setNoticeMsg(null);
                        }}
                        title={t('b2b_faenas.back_to_list')}
                        aria-label={t('b2b_faenas.back_to_list')}
                        className={FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[22px]">arrow_back</span>
                    </button>
                    <div className="min-w-0">
                        <h1 className="text-h1-header font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate leading-tight">
                            {project?.projectName || '—'}
                        </h1>
                        {subtitleParts.length > 0 && (
                            <p className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#8A93A6] truncate leading-tight">
                                {subtitleParts.join(' · ')}
                            </p>
                        )}
                    </div>
                </div>

                <div className="flex items-center gap-fib-8 shrink-0">
                    {/* 1 único indicador real de estado/excepción (silencioso si nominal) */}
                    {isDraft ? (
                        <div className="inline-flex items-center gap-fib-8 font-mono text-data-dense font-bold uppercase tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                            <span className="material-symbols-outlined text-[20px] text-[#C68346]">
                                edit_note
                            </span>
                            <span>
                                {t('b2b_faenas.draft_progress_short', {
                                    done: completedCoreCount,
                                    total: coreDraftTabs.length,
                                })}
                            </span>
                            {nextIncompleteDraftTab && nextIncompleteDraftTab !== activeTab && (
                                <button
                                    type="button"
                                    onClick={() => handleJumpToTab(nextIncompleteDraftTab, null)}
                                    title={t('b2b_faenas.btn_go_remediate')}
                                    aria-label={t('b2b_faenas.btn_go_remediate')}
                                    className={FLAT_ICON_BTN}
                                >
                                    <span className="material-symbols-outlined text-[20px]">
                                        arrow_forward
                                    </span>
                                </button>
                            )}
                        </div>
                    ) : isBlockedLegal ? (
                        <span className="inline-flex items-center gap-fib-8 font-mono text-data-dense font-bold uppercase tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                            <span className="material-symbols-outlined text-[20px] text-[#C68346]">
                                warning
                            </span>
                            <span>{t('b2b_faenas.eligibility_blocked_short')}</span>
                        </span>
                    ) : eligibility === 'ELIGIBLE_WITH_GAPS' ? (
                        <span className="inline-flex items-center gap-fib-8 font-mono text-data-dense font-bold uppercase tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                            <span className="material-symbols-outlined text-[20px] text-[#C68346]">
                                warning
                            </span>
                            <span>
                                {openCriticalCount > 0
                                    ? `${t('b2b_faenas.eligibility_with_gaps_short')} (${openCriticalCount})`
                                    : t('b2b_faenas.eligibility_with_gaps_short')}
                            </span>
                        </span>
                    ) : openCriticalCount > 0 ? (
                        <span className="inline-flex items-center gap-fib-8 font-mono text-data-dense font-bold uppercase tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                            <span className="material-symbols-outlined text-[20px] text-[#C68346]">
                                warning
                            </span>
                            <span>
                                {t('b2b_faenas.alerts_critical_short', {
                                    count: openCriticalCount,
                                })}
                            </span>
                        </span>
                    ) : null}

                    {!readOnly && (
                        <>
                            <button
                                type="button"
                                onClick={() => void handleReprocessCas()}
                                disabled={isAnyBusy}
                                title={t('b2b_faenas.reprocess_cas_title')}
                                aria-label={t('b2b_faenas.reprocess_cas_title')}
                                className={FLAT_ICON_BTN}
                            >
                                <span className="material-symbols-outlined text-[22px]">
                                    refresh
                                </span>
                            </button>

                            {isDraft && (
                                <button
                                    type="button"
                                    onClick={handleConsolidateDraft}
                                    disabled={isAnyBusy}
                                    title={t('b2b_faenas.draft_consolidate_btn')}
                                    aria-label={t('b2b_faenas.draft_consolidate_btn')}
                                    className={FLAT_COPPER_ICON_BTN}
                                >
                                    <span className="material-symbols-outlined text-[24px]">
                                        done_all
                                    </span>
                                </button>
                            )}
                        </>
                    )}
                </div>
            </header>

            <input
                ref={clarificationInputRef}
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={(e) => void handleClarificationFileSelected(e)}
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
                            onClick={() => void handleRetryPdfJobForTab(activeTab, activePdfJob.jobId)}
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

            {errorMsg && (
                <div className="shrink-0 px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] flex items-center justify-between gap-fib-13 font-sans text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                    <span className="min-w-0 truncate">{errorMsg}</span>
                    <button
                        type="button"
                        onClick={() => setErrorMsg(null)}
                        title={t('core_common.close')}
                        aria-label={t('core_common.close')}
                        className={FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[20px]">close</span>
                    </button>
                </div>
            )}

            {noticeMsg && (
                <div className="shrink-0 px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#00AEEF] flex items-center justify-between gap-fib-13 font-sans text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                    <span className="min-w-0 truncate">{noticeMsg}</span>
                    <button
                        type="button"
                        onClick={() => setNoticeMsg(null)}
                        title={t('core_common.close')}
                        aria-label={t('core_common.close')}
                        className={FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[20px]">close</span>
                    </button>
                </div>
            )}

            {project && !loadingDetail && (
                <>
                    {/* Barra de 8 Pestañas de 1 Palabra (cero truncamiento) */}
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

                    {/* Lienzo Operativo Full-Bleed */}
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
                                managerDisplayName={effectiveManagerName}
                                isEditing={!readOnly && editingGeneral}
                                onToggleEdit={
                                    readOnly ? undefined : () => setEditingGeneral((v) => !v)
                                }
                                onNavigateTab={handleNavigateTab}
                                onJumpToTab={handleJumpToTab}
                                form={readOnly ? undefined : generalForm}
                                setForm={readOnly ? undefined : setGeneralForm}
                                onSubmit={readOnly ? undefined : handleSubmitGeneralUpdate}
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
                                pdfJobProgress={pdfJobsByTab.DOMINIO ?? null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) => void handleRetryPdfJobForTab('DOMINIO', jobId)
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                renewing={uploadingDocKind === 'CDV'}
                                reprocessing={reprocessingCas}
                                onRenewCdvPdf={
                                    readOnly
                                        ? undefined
                                        : (file, tenure) =>
                                              handleContextualPdfUpload('CDV', file, tenure)
                                }
                                onReprocess={readOnly ? undefined : handleReprocessCas}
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
                                pdfJobProgress={pdfJobsByTab.PATENTE ?? null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) => void handleRetryPdfJobForTab('PATENTE', jobId)
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                uploading={uploadingDocKind === 'PATENTE_TGR'}
                                reprocessing={reprocessingCas}
                                onUploadTgrPdf={
                                    readOnly
                                        ? undefined
                                        : (file, slotHint, tenure) =>
                                              handleContextualPdfUpload(
                                                  'PATENTE_TGR',
                                                  file,
                                                  tenure,
                                                  slotHint
                                              )
                                }
                                onReprocess={readOnly ? undefined : handleReprocessCas}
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
                                pdfJobProgress={pdfJobsByTab.TIPO_USO ?? null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) => void handleRetryPdfJobForTab('TIPO_USO', jobId)
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                hidePrivateEconomicTerms={readOnly}
                                uploading={uploadingDocKind === 'CONTRATO_TERCERO'}
                                reprocessing={reprocessingCas}
                                savingManual={savingThirdPartyManual}
                                onUploadThirdPartyPdf={
                                    readOnly
                                        ? undefined
                                        : (file, tenure) =>
                                              handleContextualPdfUpload(
                                                  'CONTRATO_TERCERO',
                                                  file,
                                                  tenure
                                              )
                                }
                                onSaveThirdPartyManual={
                                    readOnly ? undefined : handleSaveThirdPartyManual
                                }
                                onReprocess={readOnly ? undefined : handleReprocessCas}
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
                                pdfJobProgress={pdfJobsByTab.INSTRUMENTO ?? null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) =>
                                              void handleRetryPdfJobForTab('INSTRUMENTO', jobId)
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                uploading={uploadingDocKind === 'INSTRUMENTO'}
                                onUploadInstrumentPdf={
                                    readOnly
                                        ? undefined
                                        : (file) => handleContextualPdfUpload('INSTRUMENTO', file)
                                }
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
                                pdfJobProgress={pdfJobsByTab.ENAMI ?? null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) => void handleRetryPdfJobForTab('ENAMI', jobId)
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                hidePrivateEconomicTerms={readOnly}
                                uploading={uploadingDocKind === 'ENAMI'}
                                onUploadEnamiPdf={
                                    readOnly
                                        ? undefined
                                        : (file, category) =>
                                              handleContextualPdfUpload(category, file)
                                }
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
                                pdfJobProgress={pdfJobsByTab.PODERES_COMPRA ?? null}
                                onRetryPdfJob={
                                    readOnly
                                        ? undefined
                                        : (jobId) =>
                                              void handleRetryPdfJobForTab('PODERES_COMPRA', jobId)
                                }
                                onJumpToTab={handleJumpToTab}
                                readOnly={readOnly}
                                hidePrivateEconomicTerms={readOnly}
                                uploading={uploadingDocKind === 'PODERES_COMPRA'}
                                onUploadOfftakePdf={
                                    readOnly
                                        ? undefined
                                        : (file, category) =>
                                              handleContextualPdfUpload(category, file)
                                }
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
                                    hasDocuments={hasDocuments}
                                    findings={getFindingsForTab('UBICACION')}
                                    alerts={getAlertsForTab('UBICACION')}
                                    focusedFindingId={focusedFindingId}
                                    readOnly={readOnly}
                                    canEditOperationalGis={canEditOperationalGis}
                                    onReprocessCas={readOnly ? undefined : handleReprocessCas}
                                    onRequestRefreshProject={async () => {
                                        await refreshAfterMutation(project.projectId);
                                    }}
                                />
                            </Suspense>
                        )}
                    </div>
                </>
            )}

            {!readOnly && (
                <AdminStepUpOtpModal
                    open={Boolean(pendingStepUp)}
                    accountId={accountId}
                    actionType={pendingStepUp?.actionType || 'OTHER'}
                    title={pendingStepUp?.title}
                    description={pendingStepUp?.description}
                    payloadForHash={pendingStepUp?.payloadForHash}
                    comparisonDiff={pendingStepUp?.comparisonDiff}
                    granularSelection={pendingStepUp?.granularSelection}
                    beforeVerify={pendingStepUp?.beforeVerify}
                    resolvePayloadForHash={pendingStepUp?.resolvePayloadForHash}
                    extraContent={pendingStepUp?.extraContent}
                    loading={executingStepUp}
                    onConfirmed={handleStepUpConfirmed}
                    onCancel={() => {
                        if (!executingStepUp) setPendingStepUp(null);
                    }}
                />
            )}
        </div>
    );
};

export default FaenaWorkspaceShell;
