import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { StaffService, type B2BMemberRecord } from '../../../../services/StaffService';
import {
    b2bProjectsService,
    evaluateCorporateEmailClient,
    type MiningProjectDetailResponse,
} from '../../../../services/b2bProjectsService';
import type { AdminStepUpOtpConfirmResult } from '../../AdminStepUpOtpModal';
import type { HitlComparisonDiffItem } from '../../../common/HitlDiffList';
import type {
    ComplianceAlert,
    MiningProjectProfile,
    MiningTenure,
    OperationalTopology,
    PillarFinding,
    PillarFindingSource,
    ResolveTemporalConflictPayload,
    UpdateMiningProjectPayload,
} from '../../../../contracts/mining-projects.contracts';
import {
    formatIsoDatesInTextToChilean,
    formatIsoToChileanDate,
    isConflictFindingKind,
    isIssueStatusResolved,
    type GeneralFormState,
} from '../faenasFormTypes';
import { FaenaConsolidationSummary } from './FaenaConsolidationSummary';
import type { PendingStepUpActionWithKeyword, ShellTab } from './shellTypes';

export interface UseFaenaWorkspaceDataParams {
    t: TFunction;
    mode: 'ADMIN' | 'OPERACIONES';
    accountId: string;
    currentAccount: any;
    profile: any;
    userUid?: string;
}

export function useFaenaWorkspaceData(params: UseFaenaWorkspaceDataParams) {
    const { t, mode, accountId, currentAccount, profile, userUid } = params;
    const readOnly = mode === 'OPERACIONES';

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
    const [refreshingDetail, setRefreshingDetail] = useState(false);

    const detailRef = useRef<MiningProjectDetailResponse | null>(null);
    detailRef.current = detail;

    const [activeTab, setActiveTab] = useState<ShellTab>('OVERVIEW');
    const [focusedFindingId, setFocusedFindingId] = useState<string | null>(null);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

    const [draftDialogOpen, setDraftDialogOpen] = useState(false);
    const [showTopologyUpgrade, setShowTopologyUpgrade] = useState(false);
    const [upgradeManagerUid, setUpgradeManagerUid] = useState('');

    const createdDraftIdRef = useRef<string | null>(null);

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

    const [pendingStepUp, setPendingStepUp] = useState<PendingStepUpActionWithKeyword | null>(null);
    const [executingStepUp, setExecutingStepUp] = useState(false);
    const stepUpKeyRef = useRef<{
        obj: PendingStepUpActionWithKeyword | null;
        seq: number;
    }>({ obj: null, seq: 0 });
    if (stepUpKeyRef.current.obj !== pendingStepUp) {
        stepUpKeyRef.current = {
            obj: pendingStepUp,
            seq: stepUpKeyRef.current.seq + 1,
        };
    }
    const stepUpModalKey = stepUpKeyRef.current.seq;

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
        async (pid: string, options?: { silent?: boolean }) => {
            if (!accountId || !pid) {
                setDetail(null);
                return;
            }
            const isInPlaceRefresh = Boolean(
                options?.silent ||
                    (detailRef.current && detailRef.current.project?.projectId === pid)
            );
            if (isInPlaceRefresh) {
                setRefreshingDetail(true);
            } else {
                setLoadingDetail(true);
            }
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
                if (isInPlaceRefresh) {
                    setRefreshingDetail(false);
                } else {
                    setLoadingDetail(false);
                }
            }
        },
        [accountId, t]
    );

    const refreshAfterMutation = useCallback(
        async (pid: string) => {
            await Promise.all([
                loadProjectsAndAlerts(),
                loadProjectDetail(pid, { silent: true }),
            ]);
        },
        [loadProjectsAndAlerts, loadProjectDetail]
    );

    useEffect(() => {
        void loadProjectsAndAlerts();
    }, [loadProjectsAndAlerts]);

    const eligibleUpgradeManagers = useMemo(() => {
        return members.filter((m) => {
            if (userUid && m.uid === userUid) return false;
            const scope = (m as any).b2bScope;
            if (scope === 'FIELD_WORKER') return false;
            if (!m.email || String(m.email).endsWith('@internal.minreport.local')) return false;
            return m.status !== 'SUSPENDED' && m.status !== 'REVOKED';
        });
    }, [members, userUid]);

    const handleRequestNewSite = useCallback(() => {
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
    }, [projects.length, readOnly, topology]);

    const handleSubmitTopologyUpgrade = useCallback(
        (e: React.FormEvent) => {
            e.preventDefault();
            if (readOnly) return;
            setErrorMsg(null);
            if (!upgradeManagerUid) {
                setErrorMsg(t('b2b_faenas.err_select_manager'));
                return;
            }
            const selectedMember = eligibleUpgradeManagers.find(
                (m) => m.uid === upgradeManagerUid
            );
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
        },
        [accountId, eligibleUpgradeManagers, loadProjectsAndAlerts, readOnly, t, upgradeManagerUid]
    );

    const project = useMemo(
        () =>
            selectedProjectId
                ? detail?.project || projects.find((p) => p.projectId === selectedProjectId) || null
                : null,
        [detail?.project, projects, selectedProjectId]
    );

    const projectAlerts = useMemo(() => {
        if (!selectedProjectId) return [];
        if (detail?.alerts && detail.alerts.length > 0) return detail.alerts;
        return alerts.filter((a) => a.projectId === selectedProjectId);
    }, [alerts, detail?.alerts, selectedProjectId]);

    const projectFindings = useMemo<PillarFinding[]>(() => {
        if (Array.isArray(detail?.findings) && detail.findings.length > 0) {
            return detail.findings;
        }
        return (detail?.pillarExtractions || []).flatMap((ex) =>
            Array.isArray(ex.findings) ? ex.findings : []
        );
    }, [detail?.findings, detail?.pillarExtractions]);

    const handleConsolidateDraft = useCallback(
        (onTriggerClarificationUpload: (findingId: string, ruleCode: string, title: string) => void) => {
            if (readOnly || !selectedProjectId || !project) return;
            setErrorMsg(null);
            setNoticeMsg(null);

            const openFindings = projectFindings.filter(
                (f) => !isIssueStatusResolved(f.status)
            );
            const blockingReasons = openFindings.filter((f) => f.blockingOperation === true);
            const openGaps = openFindings.filter(
                (f) =>
                    !f.blockingOperation &&
                    (f.kind === 'MISSING_CRITICAL' ||
                        isConflictFindingKind(f.kind) ||
                        f.severity === 'CRITICAL')
            );

            const payloadBase = {
                projectName: project.projectName,
                operationalStatus: project.operationalStatus || 'ACTIVE',
                activateDraft: true,
            };

            const nonBlockingSummary =
                blockingReasons.length > 0 || openGaps.length > 0
                    ? React.createElement(FaenaConsolidationSummary, {
                          blockingReasons,
                          openGaps,
                          onTriggerClarificationUpload,
                      })
                    : undefined;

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
        },
        [accountId, project, projectFindings, readOnly, refreshAfterMutation, selectedProjectId, t]
    );

    const handleSubmitGeneralUpdate = useCallback(
        (e: React.FormEvent) => {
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
        },
        [accountId, generalForm, readOnly, refreshAfterMutation, selectedProjectId, t]
    );

    const handleConfirmThirdPartyRenewal = useCallback(
        (params: { tenure: MiningTenure; newEndDate: string; renewalNote?: string }) => {
            if (readOnly || !selectedProjectId) return;
            const targetTenureId =
                params.tenure.tenureId || detailRef.current?.tenures?.[0]?.tenureId || '';
            if (!targetTenureId) {
                setErrorMsg(t('b2b_faenas.err_authorized_op'));
                return;
            }
            setErrorMsg(null);
            setNoticeMsg(null);

            const normalizedEndDate = params.newEndDate.trim().slice(0, 10);
            const cleanNote = params.renewalNote?.trim();
            const payloadBase: { newEndDate: string; renewalNote?: string } = {
                newEndDate: normalizedEndDate,
                ...(cleanNote ? { renewalNote: cleanNote } : {}),
            };

            const prevEndRaw = params.tenure.thirdPartyContract?.endDate || '';
            const prevEndFormatted = prevEndRaw
                ? formatIsoToChileanDate(prevEndRaw) || prevEndRaw
                : '';
            const nextEndFormatted =
                formatIsoToChileanDate(normalizedEndDate) || normalizedEndDate;

            const diffItems: HitlComparisonDiffItem[] = [
                {
                    id: 'tp_renewal_end_date',
                    field: t('b2b_faenas.confirm_renewal_new_end_date', 'Nueva fecha de vigencia'),
                    current: prevEndFormatted,
                    suggested: nextEndFormatted,
                },
                ...(cleanNote
                    ? [
                          {
                              id: 'tp_renewal_note',
                              field: t('b2b_faenas.confirm_renewal_note', 'Nota / respaldo'),
                              current: '',
                              suggested: cleanNote,
                          },
                      ]
                    : []),
            ];

            setPendingStepUp({
                actionType: 'THIRD_PARTY_RENEWAL_CONFIRM',
                confirmationKeyword: 'RENOVAR',
                title: t('b2b_faenas.confirm_renewal_title', 'Confirmar renovación de vigencia'),
                description: [
                    params.tenure.concessionName?.trim() || null,
                    params.tenure.thirdPartyContract?.grantorName?.trim() || null,
                ]
                    .filter(Boolean)
                    .join(' · '),
                payloadForHash: payloadBase,
                comparisonDiff: diffItems,
                granularSelection: false,
                execute: async (res) => {
                    await b2bProjectsService.confirmThirdPartyRenewal(
                        selectedProjectId,
                        targetTenureId,
                        {
                            ...payloadBase,
                            confirmationKeyword: 'RENOVAR',
                            stepUpProof: res.stepUpProof,
                        },
                        accountId
                    );
                    setNoticeMsg(
                        t('b2b_faenas.confirm_renewal_ok', 'Renovación de vigencia confirmada.')
                    );
                    await refreshAfterMutation(selectedProjectId);
                },
            });
        },
        [accountId, readOnly, refreshAfterMutation, selectedProjectId, t]
    );

    const handleResolveTemporalConflict = useCallback(
        (
            finding: PillarFinding,
            candidate: PillarFindingSource,
            _confirmationKeyword: 'ACTUALIZAR'
        ): Promise<void> => {
            if (readOnly || !selectedProjectId) return Promise.resolve();
            const chosenValue = String(candidate.value || '').trim();
            if (!chosenValue) return Promise.resolve();

            setErrorMsg(null);
            setNoticeMsg(null);

            const payloadBase: Omit<
                ResolveTemporalConflictPayload,
                'confirmationKeyword' | 'stepUpProof'
            > = {
                findingId: finding.findingId,
                field: finding.field,
                chosenValue,
                ...(typeof candidate.sourcePage === 'number' && candidate.sourcePage >= 1
                    ? { sourcePage: Math.floor(candidate.sourcePage) }
                    : {}),
                ...(candidate.casSha256 ? { casSha256: candidate.casSha256 } : {}),
            };

            const otherValues = (finding.sources || [])
                .map((s) => String(s.value || '').trim())
                .filter((v) => v && v !== chosenValue)
                .map((v) => formatIsoToChileanDate(v) || formatIsoDatesInTextToChilean(v));
            const formattedChosen =
                formatIsoToChileanDate(chosenValue) || formatIsoDatesInTextToChilean(chosenValue);

            const diffItems: HitlComparisonDiffItem[] = [
                {
                    id: `temporal_conflict_${finding.findingId}`,
                    field: formatIsoDatesInTextToChilean(finding.title || finding.field),
                    current: otherValues.join(' / '),
                    suggested: formattedChosen,
                    sourcePage: candidate.sourcePage ?? undefined,
                },
            ];

            return new Promise<void>((resolve, reject) => {
                setPendingStepUp({
                    actionType: 'TEMPORAL_CONFLICT_RESOLVE',
                    confirmationKeyword: 'ACTUALIZAR',
                    title: t('b2b_faenas.temporal_conflict_confirm_title', 'CONFIRMAR RESOLUCIÓN'),
                    description: formatIsoDatesInTextToChilean(finding.title || ''),
                    payloadForHash: payloadBase,
                    comparisonDiff: diffItems,
                    granularSelection: false,
                    onCancelAction: () => {
                        reject(new Error('CANCELLED'));
                    },
                    execute: async (res) => {
                        await b2bProjectsService.resolveTemporalConflict(
                            selectedProjectId,
                            finding.findingId,
                            {
                                ...payloadBase,
                                confirmationKeyword: 'ACTUALIZAR',
                                stepUpProof: res.stepUpProof,
                            },
                            accountId
                        );
                        setNoticeMsg(
                            t(
                                'b2b_faenas.resolve_conflict_ok',
                                'Resolución de conflicto temporal registrada.'
                            )
                        );
                        await refreshAfterMutation(selectedProjectId);
                        resolve();
                    },
                });
            });
        },
        [accountId, readOnly, refreshAfterMutation, selectedProjectId, t]
    );

    const handleStepUpConfirmed = useCallback(
        async (res: AdminStepUpOtpConfirmResult) => {
            const currentAction = pendingStepUp;
            if (!currentAction) return;
            setExecutingStepUp(true);
            setErrorMsg(null);
            try {
                await currentAction.execute(res);
                setPendingStepUp(currentAction.restoreOnFinish ?? null);
            } catch (err: any) {
                setErrorMsg(err?.message || t('b2b_faenas.err_authorized_op'));
                throw err;
            } finally {
                setExecutingStepUp(false);
            }
        },
        [pendingStepUp, t]
    );

    const handleCancelStepUp = useCallback(() => {
        if (executingStepUp) return;
        const currentAction = pendingStepUp;
        currentAction?.onCancelAction?.();
        setPendingStepUp(currentAction?.restoreOnFinish ?? null);
    }, [executingStepUp, pendingStepUp]);

    const effectiveManagerName = useMemo(() => {
        const uid = project?.effectiveManagerUid || project?.primaryManagerUid || null;
        if (!uid) return null;
        return members.find((m) => m.uid === uid)?.fullName || null;
    }, [members, project?.effectiveManagerUid, project?.primaryManagerUid]);

    const canEditOperationalGis = useMemo(() => {
        if (mode === 'ADMIN') return true;
        const activeMembership = (profile?.memberships || []).find(
            (m: any) => m.accountId === accountId
        );
        const activeMember = userUid ? members.find((m) => m.uid === userUid) : undefined;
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
    }, [accountId, currentAccount, members, mode, profile, userUid]);

    const hasDocuments = useMemo(() => {
        if (!project) return false;
        if ((detail?.legalDocuments?.length ?? 0) > 0) return true;
        if ((detail?.digests?.length ?? 0) > 0) return true;
        if (project.instrumentDigest?.casSha256 || project.sernageomin?.resolutionCasSha256) {
            return true;
        }
        return (detail?.tenures || []).some(
            (ten) =>
                Boolean(ten.cdvCasSha256) ||
                Boolean(ten.tgrPatentCasSha256) ||
                Boolean(ten.tgrReceiptCasSha256) ||
                Boolean(ten.thirdPartyContract?.contractCasSha256)
        );
    }, [detail?.digests, detail?.legalDocuments, detail?.tenures, project]);

    return {
        readOnly,
        projects,
        setProjects,
        selectedProjectId,
        setSelectedProjectId,
        detail,
        setDetail,
        alerts,
        members,
        loadingList,
        loadingDetail,
        refreshingDetail,
        activeTab,
        setActiveTab,
        focusedFindingId,
        setFocusedFindingId,
        errorMsg,
        setErrorMsg,
        noticeMsg,
        setNoticeMsg,
        draftDialogOpen,
        setDraftDialogOpen,
        showTopologyUpgrade,
        setShowTopologyUpgrade,
        upgradeManagerUid,
        setUpgradeManagerUid,
        createdDraftIdRef,
        editingGeneral,
        setEditingGeneral,
        generalForm,
        setGeneralForm,
        pendingStepUp,
        setPendingStepUp,
        stepUpModalKey,
        executingStepUp,
        loadProjectsAndAlerts,
        loadProjectDetail,
        refreshAfterMutation,
        eligibleUpgradeManagers,
        handleRequestNewSite,
        handleSubmitTopologyUpgrade,
        project,
        projectAlerts,
        projectFindings,
        handleConsolidateDraft,
        handleSubmitGeneralUpdate,
        handleConfirmThirdPartyRenewal,
        handleResolveTemporalConflict,
        handleStepUpConfirmed,
        handleCancelStepUp,
        effectiveManagerName,
        canEditOperationalGis,
        hasDocuments,
    };
}
