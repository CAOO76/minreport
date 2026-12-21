import React, { useCallback, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import {
    b2bProjectsService,
    type CommitHitlDocumentExtendedPayload,
    type MiningProjectDetailResponse,
    type PdfIngestionJobResponse,
    type ReprocessProjectCasResult,
} from '../../../../services/b2bProjectsService';
import type {
    MiningTenure,
} from '../../../../contracts/mining-projects.contracts';
import type { TgrUploadSlotHint } from '../FaenaPatenteTab';
import type { ThirdPartyManualDraft } from '../FaenaTipoUsoTab';
import {
    formatCasTelemetry,
    type PdfJobProgressView,
} from '../faenasFormTypes';
import {
    buildThirdPartyManualDiff,
    isEnamiUploadKind,
    isOfftakeUploadKind,
} from './faenaDocDiffBuilders';
import { buildContextualDocumentReview } from './faenaCommitPayloadBuilder';
import type {
    ContextualUploadKind,
    PendingStepUpActionWithKeyword,
    ShellTab,
    UploadingDocBucket,
} from './shellTypes';

export interface UseFaenaDocumentsParams {
    t: TFunction;
    accountId: string;
    selectedProjectId: string;
    detail: MiningProjectDetailResponse | null;
    readOnly: boolean;
    refreshAfterMutation: (pid: string) => Promise<void>;
    reprocessProjectCasFn: (pid: string, accId: string) => Promise<ReprocessProjectCasResult>;
    setPendingStepUp: React.Dispatch<
        React.SetStateAction<PendingStepUpActionWithKeyword | null>
    >;
    setErrorMsg: React.Dispatch<React.SetStateAction<string | null>>;
    setNoticeMsg: React.Dispatch<React.SetStateAction<string | null>>;
}

export function useFaenaDocuments(params: UseFaenaDocumentsParams) {
    const {
        t,
        accountId,
        selectedProjectId,
        detail,
        readOnly,
        refreshAfterMutation,
        reprocessProjectCasFn,
        setPendingStepUp,
        setErrorMsg,
        setNoticeMsg,
    } = params;

    const [reprocessingCas, setReprocessingCas] = useState(false);
    const [savingThirdPartyManual, setSavingThirdPartyManual] = useState(false);
    const [uploadingDocKind, setUploadingDocKind] = useState<UploadingDocBucket>(null);
    const [lastTelemetryByTab, setLastTelemetryByTab] = useState<
        Partial<Record<ShellTab, string>>
    >({});
    const [pdfJobsByTab, setPdfJobsByTab] = useState<
        Partial<Record<ShellTab, PdfJobProgressView>>
    >({});

    const clarificationInputRef = useRef<HTMLInputElement | null>(null);
    const pendingClarificationTargetRef = useRef<{
        findingId: string;
        ruleCode: string;
        title: string;
    } | null>(null);

    const resetDocumentStateForSelection = useCallback(() => {
        setPdfJobsByTab({});
        setLastTelemetryByTab({});
    }, []);

    const clearPdfJobForTab = useCallback((tab: ShellTab) => {
        setPdfJobsByTab((prev) => {
            if (!prev[tab]) return prev;
            const next = { ...prev };
            delete next[tab];
            return next;
        });
    }, []);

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
                const settled = await b2bProjectsService.pollPdfIngestionJobUntilSettled(
                    selectedProjectId,
                    initial,
                    {
                        accountId,
                        onJobProgress: (prog) => updatePdfJobProgress(tab, prog),
                    }
                );
                if (
                    String(settled.status || '').toUpperCase() === 'COMPLETED' &&
                    settled.pagesFailed === 0
                ) {
                    clearPdfJobForTab(tab);
                }
                await refreshAfterMutation(selectedProjectId);
            } catch (err: any) {
                setErrorMsg(err?.message || t('b2b_digest.err_extract'));
            }
        },
        [
            accountId,
            clearPdfJobForTab,
            readOnly,
            refreshAfterMutation,
            selectedProjectId,
            setErrorMsg,
            t,
            updatePdfJobProgress,
        ]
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

            setUploadingDocKind('ACLARACION_DOCUMENTAL');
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
                    documentCategory: 'ACLARACION_DOCUMENTAL',
                    slotHint: 'ACLARACION_DOCUMENTAL',
                    accessTier: 'CONTRACTUAL_PRIVATE',
                    casSha256: uploaded.sha256,
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    linkedFindingId: target.findingId,
                    linkedAlertCode: target.ruleCode,
                    approvedFacts: [],
                    approvedDeadlines: [],
                    approvedStructuredPatch: {
                        documentCategoryAlias: 'ACLARACION_DOCUMENTAL',
                        linkedFindingId: target.findingId,
                        linkedAlertCode: target.ruleCode,
                        documentTitle: file.name,
                    },
                };
                setPendingStepUp((prevPending) => ({
                    actionType: 'DOCUMENT_COMMIT_HITL',
                    confirmationKeyword: 'ACTUALIZAR',
                    title: t('b2b_faenas.attach_clarification_aria'),
                    description: `${target.title} · ${uploaded.filename}`,
                    payloadForHash: commitPayload,
                    restoreOnFinish: prevPending?.restoreOnFinish ?? prevPending ?? null,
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
                }));
            } catch (err: any) {
                setErrorMsg(err?.message || t('b2b_digest.err_extract'));
            } finally {
                setUploadingDocKind(null);
            }
        },
        [
            accountId,
            detail?.project,
            readOnly,
            refreshAfterMutation,
            selectedProjectId,
            setErrorMsg,
            setNoticeMsg,
            setPendingStepUp,
            t,
        ]
    );

    const handleReprocessCas = useCallback(async () => {
        if (!selectedProjectId || readOnly || reprocessingCas) return;
        setReprocessingCas(true);
        setErrorMsg(null);
        setNoticeMsg(null);
        try {
            const res = await reprocessProjectCasFn(selectedProjectId, accountId);
            await refreshAfterMutation(selectedProjectId);
            const errorCount = typeof res?.errorCount === 'number' ? res.errorCount : 0;
            const skippedCount = typeof res?.skippedCount === 'number' ? res.skippedCount : 0;
            const processedCount =
                typeof res?.processedCount === 'number' ? res.processedCount : 0;
            if (errorCount > 0 || skippedCount > 0) {
                setErrorMsg(
                    t('b2b_faenas.reprocess_partial_warn', {
                        processed: processedCount,
                        skipped: skippedCount,
                        errors: errorCount,
                        defaultValue:
                            errorCount > 0
                                ? `Reproceso parcial: ${processedCount} procesados, ${skippedCount} omitidos, ${errorCount} con error.`
                                : `Reproceso parcial: ${processedCount} procesados y ${skippedCount} omitidos.`,
                    })
                );
            } else {
                setNoticeMsg(t('b2b_faenas.reprocess_cas_done'));
            }
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_faenas.reprocess_cas_err'));
        } finally {
            setReprocessingCas(false);
        }
    }, [
        accountId,
        readOnly,
        refreshAfterMutation,
        reprocessProjectCasFn,
        reprocessingCas,
        selectedProjectId,
        setErrorMsg,
        setNoticeMsg,
        t,
    ]);

    const handleSaveThirdPartyManual = useCallback(
        async (draft: ThirdPartyManualDraft, targetTenure?: MiningTenure | null) => {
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

            const diffItems = buildThirdPartyManualDiff({
                t,
                draft,
                prevTp,
                grantorName: nextThirdPartyContract.grantorName,
                grantorTaxId: nextThirdPartyContract.grantorTaxId,
                resolvedStartDate,
                resolvedEndDate,
            });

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
        },
        [
            accountId,
            detail?.project,
            detail?.tenures,
            readOnly,
            refreshAfterMutation,
            selectedProjectId,
            setErrorMsg,
            setNoticeMsg,
            setPendingStepUp,
            t,
        ]
    );

    const handleContextualPdfUpload = useCallback(
        async (
            kind: ContextualUploadKind,
            file: File,
            targetTenure?: MiningTenure | null,
            slotHint?: TgrUploadSlotHint
        ) => {
            if (readOnly || !selectedProjectId || !detail?.project) return;
            setErrorMsg(null);
            setNoticeMsg(null);

            const enamiMode = isEnamiUploadKind(kind);
            const offtakeMode = isOfftakeUploadKind(kind);

            const uploadTab: ShellTab = enamiMode
                ? 'ENAMI'
                : offtakeMode
                  ? 'PODERES_COMPRA'
                  : kind === 'CDV'
                    ? 'DOMINIO'
                    : kind === 'PATENTE_TGR'
                      ? 'PATENTE'
                      : kind === 'CONTRATO_TERCERO'
                        ? 'TIPO_USO'
                        : 'INSTRUMENTO';

            setUploadingDocKind(
                isEnamiUploadKind(kind)
                    ? 'ENAMI'
                    : isOfftakeUploadKind(kind)
                      ? 'PODERES_COMPRA'
                      : kind
            );

            try {
                const accessTier: 'CONTRACTUAL_PRIVATE' | 'PROJECT_SCOPED' =
                    kind === 'CONTRATO_TERCERO' || enamiMode || offtakeMode
                        ? 'CONTRACTUAL_PRIVATE'
                        : 'PROJECT_SCOPED';

                let uploaded: {
                    sha256: string;
                    filename: string;
                    originalBytes: number;
                    optimizedBytes: number;
                    savingsPct: number;
                };
                let ext: Awaited<ReturnType<typeof b2bProjectsService.extractProjectDocument>>;
                let extractedMediaList: NonNullable<typeof ext.extractedMedia> = [];
                const settledJobBox: { current: PdfIngestionJobResponse | null } = {
                    current: null,
                };
                const handleTabJobProgress = (job: PdfIngestionJobResponse) => {
                    settledJobBox.current = job;
                    updatePdfJobProgress(uploadTab, job);
                };

                if (isEnamiUploadKind(kind)) {
                    const res = await b2bProjectsService.uploadEnamiPdf(
                        selectedProjectId,
                        file,
                        kind,
                        accountId,
                        handleTabJobProgress
                    );
                    uploaded = res.uploaded;
                    ext = res.extraction;
                    extractedMediaList = ext.extractedMedia || [];
                } else if (isOfftakeUploadKind(kind)) {
                    const res = await b2bProjectsService.uploadOfftakePdf(
                        selectedProjectId,
                        file,
                        kind,
                        accountId,
                        handleTabJobProgress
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
                        previewDocumentKind = undefined;
                    }

                    const previewSlotHint =
                        kind === 'PATENTE_TGR' && slotHint
                            ? slotHint
                            : kind === 'INSTRUMENTO'
                              ? 'P4_INSTRUMENT'
                              : undefined;

                    const preview = await b2bProjectsService.extractDocumentPreview(
                        {
                            casSha256: uploaded.sha256,
                            ...(previewDocumentKind ? { documentKind: previewDocumentKind } : {}),
                            ...(previewSlotHint ? { slotHint: previewSlotHint } : {}),
                            originalFilename: uploaded.filename,
                            originalBytes: uploaded.originalBytes,
                            optimizedBytes: uploaded.optimizedBytes,
                            savingsPct: uploaded.savingsPct,
                            projectNameDraft: detail.project.projectName,
                            harvestVisuals: kind === 'INSTRUMENTO',
                        },
                        {
                            accountId,
                            projectId: selectedProjectId,
                            onJobProgress: handleTabJobProgress,
                        }
                    );
                    ext = preview.extraction;
                    extractedMediaList =
                        preview.extractedMedia?.length > 0
                            ? preview.extractedMedia
                            : ext.extractedMedia || ext.instrumentDigest?.extractedMedia || [];
                }

                const lastSettledJob = settledJobBox.current;
                if (
                    lastSettledJob &&
                    String(lastSettledJob.status || '').toUpperCase() === 'COMPLETED' &&
                    lastSettledJob.pagesFailed === 0
                ) {
                    clearPdfJobForTab(uploadTab);
                }

                const effectiveTenure = targetTenure || detail.tenures[0] || null;
                const { diffItems, actionTitle, basePayloadForOtp, buildFilteredCommitPayload } =
                    buildContextualDocumentReview({
                        t,
                        kind,
                        selectedProjectId,
                        accountId,
                        project: detail.project,
                        effectiveTenure,
                        slotHint,
                        accessTier,
                        uploaded,
                        ext,
                        extractedMediaList,
                    });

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

                const modalDescription = telemetryLine
                    ? `${uploaded.filename} · ${telemetryLine}`
                    : uploaded.filename;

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
                        clearPdfJobForTab(uploadTab);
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
        },
        [
            accountId,
            clearPdfJobForTab,
            detail?.project,
            detail?.tenures,
            readOnly,
            refreshAfterMutation,
            selectedProjectId,
            setErrorMsg,
            setNoticeMsg,
            setPendingStepUp,
            t,
            updatePdfJobProgress,
        ]
    );

    return {
        reprocessingCas,
        savingThirdPartyManual,
        uploadingDocKind,
        lastTelemetryByTab,
        pdfJobsByTab,
        clarificationInputRef,
        resetDocumentStateForSelection,
        handleRetryPdfJobForTab,
        handleTriggerClarificationUpload,
        handleClarificationFileSelected,
        handleReprocessCas,
        handleSaveThirdPartyManual,
        handleContextualPdfUpload,
    };
}
