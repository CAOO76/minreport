import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import M3Switch from '../../common/M3Switch';
import {
    buildTenantCasPdfUrl,
    openPrivateCasDocument,
} from '../../common/SecureCasThumbnail';
import type {
    ComplianceAlert,
    DynamicContractDigest,
    DynamicContractFact,
    DynamicExtractedDeadline,
    MiningProjectProfile,
    MiningTenure,
    PillarFinding,
    ThirdPartyContractType,
} from '../../../contracts/mining-projects.contracts';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import {
    addYearsPreservingLeap,
    collectClarificationDocsForTab,
    computeDaysUntilIso,
    FAENAS_PRIMARY_BTN,
    formatCasTelemetry,
    formatIsoDatesInTextToChilean,
    formatIsoToChileanDate,
    isIsoDateExpired,
    isIssueStatusResolved,
    isPrivateEconomicFact,
    mergeAndFormatPillarIssues,
    type FaenaTab,
    type PdfJobProgressView,
} from './faenasFormTypes';
import { FaenaEmptyPillarState, FaenaSpecRow } from './FaenaSpecRow';

export interface ThirdPartyManualDraft {
    contractType: ThirdPartyContractType;
    grantorName: string;
    grantorTaxId: string;
    startDate: string;
    endDate: string;
    isIndefinite: boolean;
    hipotecasInscribed: boolean;
    hasCommercialFacultyEnami: boolean;
    notaryOrRegistryRef: string;
    repertorioNumber: string;
}

export interface FaenaTipoUsoTabProps {
    project: MiningProjectProfile;
    accountId: string;
    accountName?: string;
    accountTaxId?: string;
    tenures: MiningTenure[];
    digests?: DynamicContractDigest[];
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    readOnly?: boolean;
    hidePrivateEconomicTerms?: boolean;
    uploading?: boolean;
    reprocessing?: boolean;
    savingManual?: boolean;
    onUploadThirdPartyPdf?: (file: File, targetTenure?: MiningTenure | null) => Promise<void> | void;
    onSaveThirdPartyManual?: (
        draft: ThirdPartyManualDraft,
        targetTenure?: MiningTenure | null
    ) => Promise<void> | void;
    onConfirmThirdPartyRenewal?: (params: {
        tenure: MiningTenure;
        newEndDate: string;
        renewalNote?: string;
    }) => Promise<void> | void;
    onReprocess?: () => Promise<void> | void;
    findings?: PillarFinding[];
    alerts?: ComplianceAlert[];
    focusedFindingId?: string | null;
    pdfJobProgress?: PdfJobProgressView | null;
    onRetryPdfJob?: (jobId: string) => void;
    onJumpToTab?: (tab: FaenaTab, findingId?: string | null) => void;
}

const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed shrink-0';

const EDIT_LABEL_CLS =
    'block font-mono text-data-dense uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] mb-fib-8';

const EDIT_INPUT_CLS =
    'w-full min-h-[48px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] px-fib-13 py-fib-8 text-body-main font-mono text-[#0F172A] dark:text-[#F3F4F6] focus:outline-none focus:border-[#C68346] rounded-none shadow-none transition-colors disabled:opacity-50 select-text';

const THIRD_PARTY_CONTRACT_TYPES: ThirdPartyContractType[] = [
    'LEASE',
    'SUBLEASE',
    'EXPLOITATION_CONTRACT',
    'PURCHASE_OPTION_ART169',
    'UNILATERAL_PURCHASE_OPTION',
    'CESSION',
    'PROMISE_OF_SALE',
    'PURCHASE_SALE',
    'USUFRUCT',
    'COMODATO',
    'SPECIAL_MANDATE',
    'MANDATE_OR_CESSION',
    'OTHER_NOTARIZED_TITLE',
];

function addMonthsToIso(isoDate: string, monthsToAdd: number): string | null {
    const m = isoDate.slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m || !Number.isFinite(monthsToAdd) || monthsToAdd <= 0) return null;
    const baseYear = Number(m[1]);
    const baseMonth = Number(m[2]);
    const baseDay = Number(m[3]);
    const totalMonths = baseYear * 12 + (baseMonth - 1) + Math.round(monthsToAdd);
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonthIdx = ((totalMonths % 12) + 12) % 12;
    const maxDay = new Date(Date.UTC(targetYear, targetMonthIdx + 1, 0)).getUTCDate();
    const clampedDay = Math.min(baseDay, maxDay);
    return new Date(Date.UTC(targetYear, targetMonthIdx, clampedDay))
        .toISOString()
        .slice(0, 10);
}

function nextIsoDay(isoDate: string): string {
    const ms = Date.parse(`${isoDate.slice(0, 10)}T00:00:00.000Z`);
    if (!Number.isFinite(ms)) return new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    return new Date(ms + 86_400_000).toISOString().slice(0, 10);
}

function computeDefaultRenewalEndDate(
    startDate?: string | null,
    endDate?: string | null
): string {
    const todayIso = new Date().toISOString().slice(0, 10);
    const cleanStart = String(startDate || '').trim().slice(0, 10);
    const cleanEnd = String(endDate || '').trim().slice(0, 10);
    const hasStart = /^\d{4}-\d{2}-\d{2}$/.test(cleanStart);
    const hasEnd = /^\d{4}-\d{2}-\d{2}$/.test(cleanEnd);

    let durationMonths = 12;
    if (hasStart && hasEnd && cleanEnd > cleanStart) {
        const sy = Number(cleanStart.slice(0, 4));
        const sm = Number(cleanStart.slice(5, 7));
        const ey = Number(cleanEnd.slice(0, 4));
        const em = Number(cleanEnd.slice(5, 7));
        const diff = (ey - sy) * 12 + (em - sm);
        if (diff >= 1 && diff <= 120) {
            durationMonths = diff;
        }
    }

    const advance = (base: string): string => {
        if (durationMonths % 12 === 0) {
            return (
                addYearsPreservingLeap(base, durationMonths / 12) ||
                addYearsPreservingLeap(todayIso, 1) ||
                todayIso
            );
        }
        return (
            addMonthsToIso(base, durationMonths) ||
            addYearsPreservingLeap(todayIso, 1) ||
            todayIso
        );
    };

    let candidate = advance(hasEnd ? cleanEnd : todayIso);
    let guard = 0;
    while (candidate <= todayIso && guard < 20) {
        candidate = advance(candidate);
        guard += 1;
    }
    return candidate;
}

function buildInitialDraft(tenure: MiningTenure | null): ThirdPartyManualDraft {
    const tp = tenure?.thirdPartyContract;
    const rawType = tp?.contractType || tenure?.exploitationTitleType;
    const safeType: ThirdPartyContractType =
        rawType && rawType !== 'OWNED'
            ? (rawType as ThirdPartyContractType)
            : 'LEASE';
    return {
        contractType: safeType,
        grantorName: tp?.grantorName || '',
        grantorTaxId: tp?.grantorTaxId || '',
        startDate: tp?.startDate ? tp.startDate.slice(0, 10) : '',
        endDate: tp?.endDate ? tp.endDate.slice(0, 10) : '',
        isIndefinite: Boolean(tp?.isIndefinite),
        hipotecasInscribed: Boolean(tp?.hipotecasInscribed),
        hasCommercialFacultyEnami: tp?.hasCommercialFacultyEnami === true,
        notaryOrRegistryRef: tp?.notaryOrRegistryRef || '',
        repertorioNumber: tp?.repertorioNumber || '',
    };
}

export const FaenaTipoUsoTab: React.FC<FaenaTipoUsoTabProps> = ({
    project,
    accountId,
    accountName,
    accountTaxId,
    tenures,
    digests = [],
    legalDocuments = [],
    readOnly = false,
    hidePrivateEconomicTerms = false,
    uploading = false,
    reprocessing = false,
    savingManual = false,
    onUploadThirdPartyPdf,
    onSaveThirdPartyManual,
    onConfirmThirdPartyRenewal,
    onReprocess,
    findings = [],
    alerts = [],
    focusedFindingId = null,
    pdfJobProgress = null,
    onRetryPdfJob,
}) => {
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const focusedRef = useRef<HTMLDivElement>(null);
    const [pdfError, setPdfError] = useState<string | null>(null);
    const [editingManual, setEditingManual] = useState(false);
    const [summaryOpen, setSummaryOpen] = useState(false);
    const [manualDraft, setManualDraft] = useState<ThirdPartyManualDraft>(() =>
        buildInitialDraft(tenures[0] || null)
    );
    const [renewalEndDate, setRenewalEndDate] = useState<string>(() =>
        computeDefaultRenewalEndDate(
            tenures[0]?.thirdPartyContract?.startDate,
            tenures[0]?.thirdPartyContract?.endDate
        )
    );
    const [renewalNote, setRenewalNote] = useState<string>('');
    const [renewalError, setRenewalError] = useState<string | null>(null);

    useEffect(() => {
        if (focusedFindingId && focusedRef.current) {
            focusedRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }, [focusedFindingId]);

    const primaryTenure = tenures[0] || null;
    const thirdParty = primaryTenure?.thirdPartyContract || null;

    useEffect(() => {
        setRenewalEndDate(
            computeDefaultRenewalEndDate(thirdParty?.startDate, thirdParty?.endDate)
        );
        setRenewalNote('');
        setRenewalError(null);
    }, [
        primaryTenure?.tenureId,
        thirdParty?.startDate,
        thirdParty?.endDate,
        thirdParty?.lastRenewalConfirmedAt,
    ]);

    const thirdPartyDigest =
        digests.find((d) => d.documentCategory === 'CONTRATO_TERCERO') || null;
    const thirdPartyLegalDoc =
        legalDocuments.find((d) => d.documentCategory === 'CONTRATO_TERCERO') || null;

    const isOwn =
        !thirdParty &&
        Boolean(
            project.ownershipSummary?.isOwn || primaryTenure?.exploitationTitleType === 'OWNED'
        );

    const contractSha =
        thirdParty?.contractCasSha256 ||
        thirdPartyDigest?.casSha256 ||
        thirdPartyLegalDoc?.casSha256 ||
        null;
    const contractUrl =
        thirdParty?.downloadUrl ||
        (contractSha
            ? buildTenantCasPdfUrl(accountId || project.tenantId, contractSha)
            : null);
    const contractFileName =
        thirdParty?.fileName ||
        thirdPartyDigest?.originalFilename ||
        thirdPartyLegalDoc?.originalFilename ||
        (contractSha ? `TITULO_${contractSha.slice(0, 8)}.pdf` : null);

    const optimizationLine = formatCasTelemetry(
        thirdPartyDigest?.originalBytes ?? thirdPartyLegalDoc?.originalBytes,
        thirdPartyDigest?.optimizedBytes ?? thirdPartyLegalDoc?.optimizedBytes,
        thirdPartyDigest?.savingsPct ?? thirdPartyLegalDoc?.savingsPct
    );

    const hasThirdPartyRecord = Boolean(
        thirdParty || contractSha || thirdPartyDigest
    );

    const rawFacts: DynamicContractFact[] = useMemo(() => {
        if (thirdParty?.criticalFacts && thirdParty.criticalFacts.length > 0) {
            return thirdParty.criticalFacts;
        }
        return thirdPartyDigest?.criticalFacts || [];
    }, [thirdParty, thirdPartyDigest]);

    const { visibleFacts, hiddenEconomicCount } = useMemo(() => {
        if (!hidePrivateEconomicTerms) {
            return { visibleFacts: rawFacts, hiddenEconomicCount: 0 };
        }
        let hidden = 0;
        const filtered = rawFacts.filter((f) => {
            if (isPrivateEconomicFact(f.section, f.label)) {
                hidden += 1;
                return false;
            }
            return true;
        });
        return { visibleFacts: filtered, hiddenEconomicCount: hidden };
    }, [rawFacts, hidePrivateEconomicTerms]);

    const deadlines: DynamicExtractedDeadline[] = useMemo(() => {
        if (thirdParty?.extractedDeadlines && thirdParty.extractedDeadlines.length > 0) {
            return thirdParty.extractedDeadlines;
        }
        return thirdPartyDigest?.extractedDeadlines || [];
    }, [thirdParty, thirdPartyDigest]);

    const clarificationItems = useMemo(
        () => collectClarificationDocsForTab('TIPO_USO', project, legalDocuments),
        [project, legalDocuments]
    );

    const mergedIssues = useMemo(
        () => mergeAndFormatPillarIssues(findings, alerts),
        [findings, alerts]
    );

    const hasRenewalVerificationAlert = useMemo(
        () =>
            mergedIssues.some(
                (issue) =>
                    !isIssueStatusResolved(issue.status) &&
                    issue.ruleCode === 'RENEWAL_VERIFICATION_REQUIRED'
            ),
        [mergedIssues]
    );

    const showRenewalPanel = Boolean(
        !readOnly &&
            onConfirmThirdPartyRenewal &&
            primaryTenure &&
            thirdParty &&
            (!thirdParty.isIndefinite || hasRenewalVerificationAlert) &&
            (thirdParty.renewable === true || hasRenewalVerificationAlert)
    );

    const minRenewalDateIso = useMemo(() => {
        const todayIso = new Date().toISOString().slice(0, 10);
        const prevEnd = String(thirdParty?.endDate || '').trim().slice(0, 10);
        const anchor =
            /^\d{4}-\d{2}-\d{2}$/.test(prevEnd) && prevEnd > todayIso ? prevEnd : todayIso;
        return nextIsoDay(anchor);
    }, [thirdParty?.endDate]);

    const handleSubmitRenewal = (e: React.FormEvent) => {
        e.preventDefault();
        if (!primaryTenure || !onConfirmThirdPartyRenewal) return;
        const cleanDate = renewalEndDate.trim().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
            setRenewalError(
                t('b2b_errors.invalid_payload', {
                    defaultValue: 'Ingrese una fecha calendario válida.',
                })
            );
            return;
        }
        const todayIso = new Date().toISOString().slice(0, 10);
        const prevEnd = String(thirdParty?.endDate || '').trim().slice(0, 10);
        if (cleanDate <= todayIso) {
            setRenewalError(
                t('b2b_faenas.confirm_renewal_date_future_err', {
                    defaultValue: 'La nueva fecha de vigencia debe ser posterior a hoy.',
                })
            );
            return;
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(prevEnd) && cleanDate <= prevEnd) {
            const prevCl = formatIsoToChileanDate(prevEnd) || prevEnd;
            setRenewalError(
                t('b2b_faenas.confirm_renewal_date_after_err', {
                    date: prevCl,
                    defaultValue: `La nueva fecha debe ser posterior al término actual (${prevCl}).`,
                })
            );
            return;
        }
        setRenewalError(null);
        void onConfirmThirdPartyRenewal({
            tenure: primaryTenure,
            newEndDate: cleanDate,
            renewalNote: renewalNote.trim() || undefined,
        });
    };

    const jobPct =
        pdfJobProgress && pdfJobProgress.pagesTotal > 0
            ? Math.min(100, Math.round((pdfJobProgress.pagesDigested / pdfJobProgress.pagesTotal) * 100))
            : 0;
    const jobHasFailed = Boolean(pdfJobProgress && pdfJobProgress.pagesFailed > 0);
    const isBusy = uploading || reprocessing || savingManual;
    const canEditManual = !readOnly && Boolean(onSaveThirdPartyManual);

    const handleToggleManualEdit = () => {
        if (!editingManual) {
            setManualDraft(buildInitialDraft(primaryTenure));
        }
        setEditingManual((prev) => !prev);
    };

    const handleSubmitManual = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!onSaveThirdPartyManual) return;
        await onSaveThirdPartyManual(manualDraft, primaryTenure);
        setEditingManual(false);
    };

    const handleOpenClarificationPdf = async (casSha256: string) => {
        if (!casSha256) return;
        setPdfError(null);
        try {
            const url = buildTenantCasPdfUrl(accountId || project.tenantId, casSha256);
            await openPrivateCasDocument(url, accountId || project.tenantId);
        } catch {
            setPdfError(t('b2b_faenas.err_open_pdf'));
        }
    };

    const handleOpenPdf = async (page?: number) => {
        if (!contractUrl) return;
        setPdfError(null);
        try {
            const target =
                typeof page === 'number' && Number.isFinite(page) && page >= 1
                    ? `${contractUrl}#page=${Math.floor(page)}`
                    : contractUrl;
            await openPrivateCasDocument(target, accountId || project.tenantId);
        } catch {
            setPdfError(t('b2b_faenas.err_open_pdf'));
        }
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || !onUploadThirdPartyPdf) return;
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setPdfError(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setPdfError(null);
        void onUploadThirdPartyPdf(file, primaryTenure);
    };

    const renderPdfJobProgress = () => {
        if (!pdfJobProgress || pdfJobProgress.pagesTotal <= 0) return null;
        return (
            <div className="space-y-fib-8 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                <div className="flex items-center justify-between gap-fib-8 font-mono text-data-dense tabular-nums">
                    <span className={jobHasFailed ? 'text-[#C68346] font-semibold' : 'text-[#475569] dark:text-[#94A3B8]'}>
                        {t('b2b_faenas.pdf_job_progress_label', {
                            digested: pdfJobProgress.pagesDigested,
                            total: pdfJobProgress.pagesTotal,
                            defaultValue: `${pdfJobProgress.pagesDigested}/${pdfJobProgress.pagesTotal} pág.`,
                        })}
                    </span>
                    {jobHasFailed && onRetryPdfJob && (
                        <button
                            type="button"
                            onClick={() => onRetryPdfJob(pdfJobProgress.jobId)}
                            title={t('b2b_faenas.pdf_job_retry_aria', {
                                defaultValue: 'Reintentar páginas pendientes',
                            })}
                            aria-label={t('b2b_faenas.pdf_job_retry_aria', {
                                defaultValue: 'Reintentar páginas pendientes',
                            })}
                            className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                        >
                            <span className="material-symbols-outlined text-[20px]">
                                refresh
                            </span>
                        </button>
                    )}
                </div>
                <M3LinearProgress
                    value={jobPct}
                    ariaLabel={t('b2b_faenas.pdf_job_progress_label', {
                        digested: pdfJobProgress.pagesDigested,
                        total: pdfJobProgress.pagesTotal,
                        defaultValue: `${pdfJobProgress.pagesDigested}/${pdfJobProgress.pagesTotal} pág.`,
                    })}
                />
            </div>
        );
    };

    const renderPageRefButton = (page?: number | null) => {
        if (typeof page !== 'number' || !Number.isFinite(page) || page < 1) return null;
        const cleanPage = Math.floor(page);
        if (!contractUrl) {
            return (
                <span className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                    {t('b2b_faenas.page_ref_short', { page: cleanPage })}
                </span>
            );
        }
        return (
            <button
                type="button"
                onClick={() => void handleOpenPdf(cleanPage)}
                title={t('b2b_faenas.open_pdf_page_aria', { page: cleanPage })}
                aria-label={t('b2b_faenas.open_pdf_page_aria', { page: cleanPage })}
                className="min-h-[48px] px-fib-8 bg-transparent border-0 outline-none font-mono text-data-dense tabular-nums text-[#0F172A] dark:text-[#F3F4F6] hover:text-[#C68346] dark:hover:text-[#00AEEF] inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors shrink-0"
            >
                <span
                    aria-hidden="true"
                    className="material-symbols-outlined text-[18px] text-[#00AEEF]"
                >
                    open_in_new
                </span>
                <span>{t('b2b_faenas.page_ref_short', { page: cleanPage })}</span>
            </button>
        );
    };

    const renderFindingsAside = () => {
        if (mergedIssues.length === 0) return null;
        return (
            <section className="space-y-fib-8">
                <header className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                    <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                        {t('b2b_faenas.sec_pillar_findings', {
                            defaultValue: 'HALLAZGOS Y ALERTAS',
                        })}
                    </h3>
                    <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                        {mergedIssues.length}
                    </span>
                </header>
                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                    {mergedIssues.map((issue) => {
                        const active = !isIssueStatusResolved(issue.status);
                        const isFocused = Boolean(
                            focusedFindingId && focusedFindingId === issue.id
                        );
                        const isCritical =
                            active && (issue.blocking || issue.severity === 'CRITICAL');
                        return (
                            <div
                                key={issue.id}
                                ref={isFocused ? focusedRef : undefined}
                                data-finding-id={issue.id}
                                className={cn(
                                    'pl-fib-13 py-fib-13 border-l-[3px] flex items-start justify-between gap-fib-8',
                                    isCritical
                                        ? 'border-l-[#C68346]'
                                        : active
                                          ? 'border-l-[#94A3B8]'
                                          : 'border-l-[#00AEEF]',
                                    isFocused && 'outline outline-1 outline-[#C68346]'
                                )}
                            >
                                <div className="min-w-0 flex items-start gap-fib-8">
                                    <span
                                        aria-hidden="true"
                                        className={cn(
                                            'material-symbols-outlined text-[18px] shrink-0 mt-[2px]',
                                            isCritical
                                                ? 'text-[#C68346]'
                                                : !active
                                                  ? 'text-[#00AEEF]'
                                                  : 'text-[#475569] dark:text-[#94A3B8]'
                                        )}
                                    >
                                        {!active ? 'verified' : isCritical ? 'warning' : 'info'}
                                    </span>
                                    <span className="font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6] break-words">
                                        {issue.title}
                                    </span>
                                </div>
                                {renderPageRefButton(issue.sourcePage)}
                            </div>
                        );
                    })}
                </div>
            </section>
        );
    };

    const renderClarificationsAside = () => {
        if (clarificationItems.length === 0) return null;
        return (
            <section className="space-y-fib-8">
                <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                    {t('b2b_faenas.sec_clarification_docs')}
                </h3>
                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                    {clarificationItems.map((item) => {
                        const isResolved = item.resolutionStatus === 'RESOLVED_BY_DOC';
                        return (
                            <div
                                key={item.key}
                                className={cn(
                                    'pl-fib-13 py-fib-13 border-l-[3px] flex items-center justify-between gap-fib-8',
                                    isResolved ? 'border-l-transparent' : 'border-l-[#C68346]'
                                )}
                            >
                                <div className="min-w-0 space-y-[4px]">
                                    <div className="font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                        {item.title}
                                    </div>
                                    <div className="font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                        {isResolved
                                            ? t('b2b_faenas.clarification_status_resolved_short')
                                            : t('b2b_faenas.clarification_status_pending_short')}
                                    </div>
                                </div>
                                {item.casSha256 && (
                                    <button
                                        type="button"
                                        onClick={() =>
                                            void handleOpenClarificationPdf(item.casSha256)
                                        }
                                        title={t('b2b_faenas.btn_open_pdf')}
                                        aria-label={t('b2b_faenas.btn_open_pdf')}
                                        className={cn(FLAT_ICON_BTN, 'text-[#00AEEF]')}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            picture_as_pdf
                                        </span>
                                    </button>
                                )}
                            </div>
                        );
                    })}
                </div>
            </section>
        );
    };

    // ── Modo Propio (61.8% / 38.2% sin duplicar TITULARIDAD PROPIA en derecha) ────
    if (isOwn) {
        const ownerName =
            primaryTenure?.registeredOwnerName ||
            project.ownershipSummary?.registeredOwnerName ||
            accountName ||
            null;
        const ownerRut = primaryTenure?.registeredOwnerTaxId || accountTaxId || null;

        return (
            <div className="flex flex-col lg:flex-row min-h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
                {!readOnly && onUploadThirdPartyPdf && (
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept="application/pdf,.pdf"
                        onChange={handleFileChange}
                        className="hidden"
                    />
                )}

                <section className="w-full lg:w-[61.8%] min-w-0 bg-[#FFFFFF] dark:bg-[#000000] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                    {pdfError && (
                        <div className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] flex items-center gap-fib-8 font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                            <span
                                aria-hidden="true"
                                className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0"
                            >
                                warning
                            </span>
                            <span>{pdfError}</span>
                        </div>
                    )}

                    <div>
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_title_type')}
                            value={t('b2b_faenas.title_OWNED')}
                            exception="verified"
                        />
                        {ownerName && (
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_owner_name')}
                                value={ownerName}
                                mono={false}
                            />
                        )}
                        {ownerRut && (
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_owner_rut')}
                                value={ownerRut}
                                copyable
                            />
                        )}
                    </div>
                </section>

                <aside className="w-full lg:w-[38.2%] min-w-0 lg:border-l border-t lg:border-t-0 border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                    <section className="space-y-fib-13">
                        <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                {t('b2b_faenas.sec_instrument_pdf', 'DOCUMENTO FUENTE')}
                            </h2>
                            <div className="flex items-center gap-[4px] shrink-0">
                                {!readOnly && onUploadThirdPartyPdf && (
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => fileInputRef.current?.click()}
                                        title={t('b2b_faenas.btn_switch_third_party')}
                                        aria-label={t('b2b_faenas.btn_switch_third_party')}
                                        className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            upload_file
                                        </span>
                                    </button>
                                )}
                            </div>
                        </header>

                        {isBusy && (
                            <M3LinearProgress
                                indeterminate
                                ariaLabel={t('b2b_faenas.tab_tipo_uso')}
                            />
                        )}

                        {renderPdfJobProgress()}
                    </section>

                    {renderFindingsAside()}
                    {renderClarificationsAside()}
                </aside>
            </div>
        );
    }

    // ── Modo Tercero (61.8% / 38.2%) ─────────────────────────────────────────────
    const contractExpired = isIsoDateExpired(thirdParty?.endDate);
    const titleTypeKey =
        thirdParty?.contractType || primaryTenure?.exploitationTitleType || 'OTHER_NOTARIZED_TITLE';
    const titleLabel =
        thirdParty?.customTitleLabel ||
        t(`b2b_faenas.title_${titleTypeKey}`, titleTypeKey);

    const startCl =
        formatIsoToChileanDate(thirdParty?.startDate) ||
        (thirdParty?.startDate ? formatIsoDatesInTextToChilean(thirdParty.startDate) : null);
    const endCl =
        formatIsoToChileanDate(thirdParty?.endDate) ||
        (thirdParty?.endDate ? formatIsoDatesInTextToChilean(thirdParty.endDate) : null);

    const validityDisplay = thirdParty?.isIndefinite
        ? `${startCl ? `${startCl} ➔ ` : ''}${t('b2b_faenas.field_indefinite')}`
        : [startCl, endCl].filter(Boolean).join(' ➔ ') || null;

    const notaryDateCl =
        formatIsoToChileanDate(thirdParty?.notarizationDate) ||
        (thirdParty?.notarizationDate
            ? formatIsoDatesInTextToChilean(thirdParty.notarizationDate)
            : null);
    const lastRenewalConfirmedCl = formatIsoToChileanDate(thirdParty?.lastRenewalConfirmedAt);
    const notaryDisplay = [
        thirdParty?.notaryOrRegistryRef || null,
        thirdParty?.repertorioNumber ? `Rep. ${thirdParty.repertorioNumber}` : null,
        notaryDateCl,
    ]
        .filter(Boolean)
        .join(' · ');

    // Exponer operatorName / operatorTaxId reales desde P8 (sin fallback ciego a accountName)
    const operatorName = thirdParty?.operatorName?.trim() || null;
    const operatorTaxId = thirdParty?.operatorTaxId?.trim() || null;

    const enamiFacultyDisplay =
        thirdParty?.hasCommercialFacultyEnami === true
            ? t('b2b_faenas.yes_label')
            : thirdParty?.hasCommercialFacultyEnami === false
              ? t('b2b_faenas.no_label')
              : null;

    const patentPayerDisplay = thirdParty?.patentPayerParty
        ? t(`b2b_faenas.patent_payer_${thirdParty.patentPayerParty}`, thirdParty.patentPayerParty)
        : null;

    const art169MissingInscription =
        titleTypeKey === 'PURCHASE_OPTION_ART169' &&
        thirdParty &&
        thirdParty.hipotecasInscribed !== true;

    const exceptionLineParts: string[] = [];
    if (contractExpired) {
        exceptionLineParts.push(
            `${t('b2b_faenas.field_contract_validity')}: ${endCl || '—'}`
        );
    }
    if (art169MissingInscription) {
        exceptionLineParts.push(`${t('b2b_faenas.field_hipotecas')} (Art. 169)`);
    }
    const singleExceptionLine =
        exceptionLineParts.length > 0 ? exceptionLineParts.join(' · ') : null;

    const executiveSummaryText = thirdParty?.executiveSummary?.trim() || null;

    const completenessPct = !contractSha
        ? 0
        : contractExpired
          ? 0
          : thirdParty?.endDate || thirdParty?.isIndefinite
            ? 100
            : 50;

    const editLabel = editingManual
        ? t('core_common.report_close_edit', {
              title: t('b2b_faenas.third_party_title'),
              defaultValue: 'Cerrar edición',
          })
        : t('core_common.report_edit_block', {
              title: t('b2b_faenas.third_party_title'),
              defaultValue: 'Editar contrato de tercero',
          });

    return (
        <div className="flex flex-col lg:flex-row min-h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
            {!readOnly && onUploadThirdPartyPdf && (
                <input
                    ref={fileInputRef}
                    type="file"
                    accept="application/pdf,.pdf"
                    onChange={handleFileChange}
                    className="hidden"
                />
            )}

            {/* 61.8% Área Mayor: Ficha Contrato Tercero (solo datos reales) + Síntesis colapsable */}
            <section className="w-full lg:w-[61.8%] min-w-0 bg-[#FFFFFF] dark:bg-[#000000] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                {pdfError && (
                    <div className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] flex items-center gap-fib-8 font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                        <span
                            aria-hidden="true"
                            className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0"
                        >
                            warning
                        </span>
                        <span>{pdfError}</span>
                    </div>
                )}

                {singleExceptionLine && (
                    <div
                        role="alert"
                        className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8 font-mono text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6]"
                    >
                        <span
                            aria-hidden="true"
                            className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0"
                        >
                            warning
                        </span>
                        <span>{singleExceptionLine}</span>
                    </div>
                )}

                {!hasThirdPartyRecord && !editingManual ? (
                    <FaenaEmptyPillarState
                        message={t('core_common.pending_record', '[Pendiente de registro]')}
                        readOnly
                        extraAction={
                            canEditManual ? (
                                <button
                                    type="button"
                                    onClick={handleToggleManualEdit}
                                    title={editLabel}
                                    aria-label={editLabel}
                                    className={FLAT_ICON_BTN}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        edit
                                    </span>
                                </button>
                            ) : undefined
                        }
                    />
                ) : (
                    <>
                        <section className="space-y-fib-13">
                            <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                <h2 className="text-body-main font-semibold uppercase tracking-wide text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                    {t('b2b_faenas.third_party_title')}
                                </h2>
                                {canEditManual && (
                                    <button
                                        type="button"
                                        onClick={handleToggleManualEdit}
                                        title={editLabel}
                                        aria-label={editLabel}
                                        className={cn(
                                            FLAT_ICON_BTN,
                                            editingManual && 'text-[#C68346]'
                                        )}
                                    >
                                        <span className="material-symbols-outlined text-[20px]">
                                            {editingManual ? 'close' : 'edit'}
                                        </span>
                                    </button>
                                )}
                            </header>

                            {editingManual && canEditManual ? (
                                <form
                                    onSubmit={(e) => void handleSubmitManual(e)}
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="space-y-fib-13 pt-fib-8"
                                >
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-fib-13">
                                        <div>
                                            <label
                                                htmlFor="tp_contract_type"
                                                className={EDIT_LABEL_CLS}
                                            >
                                                {t('b2b_faenas.field_title_type')}
                                            </label>
                                            <select
                                                id="tp_contract_type"
                                                value={manualDraft.contractType}
                                                onChange={(e) =>
                                                    setManualDraft((p) => ({
                                                        ...p,
                                                        contractType: e.target
                                                            .value as ThirdPartyContractType,
                                                    }))
                                                }
                                                className={EDIT_INPUT_CLS}
                                            >
                                                {THIRD_PARTY_CONTRACT_TYPES.map((ct) => (
                                                    <option key={ct} value={ct}>
                                                        {t(`b2b_faenas.title_${ct}`, ct)}
                                                    </option>
                                                ))}
                                            </select>
                                        </div>

                                        <div>
                                            <label
                                                htmlFor="tp_grantor_name"
                                                className={EDIT_LABEL_CLS}
                                            >
                                                {t('b2b_faenas.field_grantor')}
                                            </label>
                                            <input
                                                id="tp_grantor_name"
                                                type="text"
                                                required
                                                value={manualDraft.grantorName}
                                                onChange={(e) =>
                                                    setManualDraft((p) => ({
                                                        ...p,
                                                        grantorName: e.target.value,
                                                    }))
                                                }
                                                autoComplete="off"
                                                spellCheck={false}
                                                className={EDIT_INPUT_CLS}
                                            />
                                        </div>

                                        <div>
                                            <label
                                                htmlFor="tp_grantor_rut"
                                                className={EDIT_LABEL_CLS}
                                            >
                                                {t('b2b_faenas.field_grantor_rut')}
                                            </label>
                                            <input
                                                id="tp_grantor_rut"
                                                type="text"
                                                value={manualDraft.grantorTaxId}
                                                onChange={(e) =>
                                                    setManualDraft((p) => ({
                                                        ...p,
                                                        grantorTaxId: e.target.value,
                                                    }))
                                                }
                                                autoComplete="off"
                                                spellCheck={false}
                                                className={EDIT_INPUT_CLS}
                                            />
                                        </div>

                                        <div>
                                            <label
                                                htmlFor="tp_notary_ref"
                                                className={EDIT_LABEL_CLS}
                                            >
                                                {t('b2b_faenas.field_notary_ref')}
                                            </label>
                                            <input
                                                id="tp_notary_ref"
                                                type="text"
                                                value={manualDraft.notaryOrRegistryRef}
                                                onChange={(e) =>
                                                    setManualDraft((p) => ({
                                                        ...p,
                                                        notaryOrRegistryRef: e.target.value,
                                                    }))
                                                }
                                                autoComplete="off"
                                                spellCheck={false}
                                                className={EDIT_INPUT_CLS}
                                            />
                                        </div>

                                        <div>
                                            <label
                                                htmlFor="tp_start_date"
                                                className={EDIT_LABEL_CLS}
                                            >
                                                {t('b2b_faenas.field_contract_start', 'Inicio Vigencia')}
                                            </label>
                                            <input
                                                id="tp_start_date"
                                                type="date"
                                                value={manualDraft.startDate}
                                                onChange={(e) =>
                                                    setManualDraft((p) => ({
                                                        ...p,
                                                        startDate: e.target.value,
                                                    }))
                                                }
                                                autoComplete="off"
                                                spellCheck={false}
                                                className={EDIT_INPUT_CLS}
                                            />
                                        </div>

                                        <div>
                                            <label
                                                htmlFor="tp_end_date"
                                                className={EDIT_LABEL_CLS}
                                            >
                                                {t('b2b_faenas.field_contract_end', 'Término Vigencia')}
                                            </label>
                                            <input
                                                id="tp_end_date"
                                                type="date"
                                                disabled={manualDraft.isIndefinite}
                                                value={
                                                    manualDraft.isIndefinite
                                                        ? ''
                                                        : manualDraft.endDate
                                                }
                                                onChange={(e) =>
                                                    setManualDraft((p) => ({
                                                        ...p,
                                                        endDate: e.target.value,
                                                    }))
                                                }
                                                autoComplete="off"
                                                spellCheck={false}
                                                className={EDIT_INPUT_CLS}
                                            />
                                        </div>
                                    </div>

                                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-y border-[#E2E8F0] dark:border-[#12151C]">
                                        <div className="py-fib-13 flex items-center justify-between gap-fib-13">
                                            <span className="font-mono text-data-dense uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                                {t('b2b_faenas.field_indefinite')}
                                            </span>
                                            <M3Switch
                                                checked={manualDraft.isIndefinite}
                                                onChange={(checked) =>
                                                    setManualDraft((p) => ({
                                                        ...p,
                                                        isIndefinite: checked,
                                                    }))
                                                }
                                                aria-label={t('b2b_faenas.field_indefinite')}
                                            />
                                        </div>

                                        <div className="py-fib-13 flex items-center justify-between gap-fib-13">
                                            <span className="font-mono text-data-dense uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                                {t('b2b_faenas.field_hipotecas')} (Art. 169)
                                            </span>
                                            <M3Switch
                                                checked={manualDraft.hipotecasInscribed}
                                                onChange={(checked) =>
                                                    setManualDraft((p) => ({
                                                        ...p,
                                                        hipotecasInscribed: checked,
                                                    }))
                                                }
                                                aria-label={t('b2b_faenas.field_hipotecas')}
                                            />
                                        </div>

                                        <div className="py-fib-13 flex items-center justify-between gap-fib-13">
                                            <span className="font-mono text-data-dense uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                                {t('b2b_faenas.field_enami_faculty')}
                                            </span>
                                            <M3Switch
                                                checked={manualDraft.hasCommercialFacultyEnami}
                                                onChange={(checked) =>
                                                    setManualDraft((p) => ({
                                                        ...p,
                                                        hasCommercialFacultyEnami: checked,
                                                    }))
                                                }
                                                aria-label={t('b2b_faenas.field_enami_faculty')}
                                            />
                                        </div>
                                    </div>

                                    <div className="flex justify-end pt-fib-8">
                                        <button
                                            type="submit"
                                            disabled={savingManual}
                                            className={FAENAS_PRIMARY_BTN}
                                        >
                                            {t('b2b_faenas.btn_save_site')}
                                        </button>
                                    </div>
                                </form>
                            ) : (
                                <div>
                                    {titleLabel && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_title_type')}
                                            value={titleLabel}
                                        />
                                    )}
                                    {thirdParty?.grantorName?.trim() && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_grantor')}
                                            value={thirdParty.grantorName}
                                            mono={false}
                                        />
                                    )}
                                    {thirdParty?.grantorTaxId?.trim() && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_grantor_rut')}
                                            value={thirdParty.grantorTaxId}
                                            copyable
                                        />
                                    )}
                                    {operatorName && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_operator_tenant')}
                                            value={operatorName}
                                            mono={false}
                                        />
                                    )}
                                    {operatorTaxId && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_operator_rut', {
                                                defaultValue: 'RUT Operador',
                                            })}
                                            value={operatorTaxId}
                                            copyable
                                        />
                                    )}
                                    {notaryDisplay && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_notary_ref')}
                                            value={notaryDisplay}
                                            mono={false}
                                        />
                                    )}
                                    {validityDisplay && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_contract_validity')}
                                            value={validityDisplay}
                                            exception={contractExpired ? 'critical' : null}
                                        />
                                    )}
                                    {thirdParty && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_hipotecas')}
                                            value={
                                                thirdParty.hipotecasInscribed
                                                    ? t('b2b_faenas.yes_label')
                                                    : t('b2b_faenas.no_label')
                                            }
                                            exception={art169MissingInscription ? 'critical' : null}
                                        />
                                    )}
                                    {enamiFacultyDisplay && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_enami_faculty')}
                                            value={enamiFacultyDisplay}
                                        />
                                    )}
                                    {patentPayerDisplay && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_patent_payer_party')}
                                            value={patentPayerDisplay}
                                        />
                                    )}
                                </div>
                            )}
                        </section>

                        {showRenewalPanel && !editingManual && (
                            <section
                                data-testid="third-party-renewal-panel"
                                className={cn(
                                    'pl-fib-13 py-fib-13 border-l-[3px] border-b border-[#E2E8F0] dark:border-[#12151C] space-y-fib-13 rounded-none shadow-none',
                                    hasRenewalVerificationAlert || contractExpired
                                        ? 'border-l-[#C68346]'
                                        : 'border-l-[#00AEEF]'
                                )}
                            >
                                <header className="flex flex-wrap items-center justify-between gap-fib-8">
                                    <div className="flex items-center gap-fib-8 min-w-0">
                                        <span
                                            aria-hidden="true"
                                            className={cn(
                                                'material-symbols-outlined text-[20px] shrink-0',
                                                hasRenewalVerificationAlert || contractExpired
                                                    ? 'text-[#C68346]'
                                                    : 'text-[#00AEEF]'
                                            )}
                                        >
                                            autorenew
                                        </span>
                                        <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                            {t(
                                                'b2b_faenas.confirm_renewal_title',
                                                'CONFIRMAR RENOVACIÓN DE VIGENCIA'
                                            )}
                                        </h3>
                                    </div>
                                    {lastRenewalConfirmedCl && (
                                        <span className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                                            {lastRenewalConfirmedCl}
                                        </span>
                                    )}
                                </header>

                                {hasRenewalVerificationAlert && (
                                    <div className="font-sans text-data-dense text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_faenas.renewal_verification_required_banner', {
                                            defaultValue:
                                                'Cláusula renovable vencida: confirme manualmente la nueva fecha de vigencia.',
                                        })}
                                    </div>
                                )}

                                <form
                                    onSubmit={handleSubmitRenewal}
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="space-y-fib-13"
                                >
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-fib-13">
                                        <div>
                                            <label
                                                htmlFor="tp_renewal_new_end_date"
                                                className={EDIT_LABEL_CLS}
                                            >
                                                {t(
                                                    'b2b_faenas.confirm_renewal_new_end_date',
                                                    'Nueva fecha de vigencia'
                                                )}
                                            </label>
                                            <input
                                                id="tp_renewal_new_end_date"
                                                type="date"
                                                required
                                                min={minRenewalDateIso}
                                                value={renewalEndDate}
                                                disabled={isBusy}
                                                onChange={(e) => {
                                                    setRenewalEndDate(e.target.value);
                                                    if (renewalError) setRenewalError(null);
                                                }}
                                                autoComplete="off"
                                                spellCheck={false}
                                                className={EDIT_INPUT_CLS}
                                            />
                                        </div>

                                        <div>
                                            <label
                                                htmlFor="tp_renewal_note"
                                                className={EDIT_LABEL_CLS}
                                            >
                                                {t(
                                                    'b2b_faenas.confirm_renewal_note',
                                                    'Nota / respaldo (opcional)'
                                                )}
                                            </label>
                                            <input
                                                id="tp_renewal_note"
                                                type="text"
                                                maxLength={300}
                                                value={renewalNote}
                                                disabled={isBusy}
                                                onChange={(e) => setRenewalNote(e.target.value)}
                                                autoComplete="off"
                                                spellCheck={false}
                                                className={EDIT_INPUT_CLS}
                                            />
                                        </div>
                                    </div>

                                    {renewalError && (
                                        <div
                                            role="alert"
                                            className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-sans text-data-dense text-[#0F172A] dark:text-[#F3F4F6]"
                                        >
                                            {renewalError}
                                        </div>
                                    )}

                                    <div className="flex justify-end">
                                        <button
                                            type="submit"
                                            disabled={isBusy || !renewalEndDate}
                                            className={FAENAS_PRIMARY_BTN}
                                        >
                                            <span
                                                aria-hidden="true"
                                                className="material-symbols-outlined text-[20px]"
                                            >
                                                autorenew
                                            </span>
                                            <span>
                                                {t(
                                                    'b2b_faenas.confirm_renewal_btn',
                                                    'CONFIRMAR RENOVACIÓN'
                                                )}
                                            </span>
                                        </button>
                                    </div>
                                </form>
                            </section>
                        )}

                        {/* Síntesis Operativa colapsada bajo toggle */}
                        {executiveSummaryText && !editingManual && (
                            <section className="border-b border-[#E2E8F0] dark:border-[#12151C]">
                                <button
                                    type="button"
                                    aria-expanded={summaryOpen}
                                    aria-label={t('b2b_faenas.toggle_summary_aria', {
                                        defaultValue: 'Mostrar u ocultar síntesis operativa',
                                    })}
                                    onClick={() => setSummaryOpen((prev) => !prev)}
                                    className="w-full min-h-[48px] py-fib-8 bg-transparent border-0 outline-none flex items-center justify-between gap-fib-8 cursor-pointer rounded-none shadow-none text-left"
                                >
                                    <span className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                        {t('b2b_faenas.field_executive_summary')}
                                    </span>
                                    <span
                                        aria-hidden="true"
                                        className="material-symbols-outlined text-[20px] text-[#475569] dark:text-[#94A3B8] shrink-0"
                                    >
                                        {summaryOpen ? 'expand_less' : 'expand_more'}
                                    </span>
                                </button>
                                {summaryOpen && (
                                    <p className="pb-fib-13 text-body-main font-sans leading-relaxed text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                        {executiveSummaryText}
                                    </p>
                                )}
                            </section>
                        )}

                        {hidePrivateEconomicTerms && hiddenEconomicCount > 0 && (
                            <div className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8 font-mono text-data-dense text-[#475569] dark:text-[#94A3B8]">
                                <span
                                    aria-hidden="true"
                                    className="material-symbols-outlined text-[18px] text-[#475569] dark:text-[#94A3B8] shrink-0"
                                >
                                    lock
                                </span>
                                <span>{t('b2b_faenas.private_economic_hidden')}</span>
                            </div>
                        )}

                        {visibleFacts.length > 0 && (
                            <section>
                                <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    {t('b2b_faenas.sec_dynamic_facts')}
                                </h3>
                                <div>
                                    {visibleFacts.map((fact, idx) => (
                                        <FaenaSpecRow
                                            key={fact.factId || `${fact.section}_${fact.label}_${idx}`}
                                            label={`${fact.section} · ${fact.label}`}
                                            value={`${formatIsoDatesInTextToChilean(fact.editedValue || fact.value)}${fact.unit ? ` ${fact.unit}` : ''}`}
                                            exception={
                                                fact.severity === 'CRITICAL'
                                                    ? 'critical'
                                                    : fact.severity === 'ATTENTION'
                                                      ? 'attention'
                                                      : null
                                            }
                                            action={renderPageRefButton(fact.sourcePage)}
                                        />
                                    ))}
                                </div>
                            </section>
                        )}
                    </>
                )}
            </section>

            {/* 38.2% Panel Derecho: Documento Fuente + Telemetría + Progreso + Hallazgos + Hitos */}
            <aside className="w-full lg:w-[38.2%] min-w-0 lg:border-l border-t lg:border-t-0 border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                <section className="space-y-fib-13">
                    <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                        <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {t('b2b_faenas.sec_instrument_pdf', 'DOCUMENTO FUENTE')}
                        </h2>
                        <div className="flex items-center gap-[4px] shrink-0">
                            {contractUrl && (
                                <button
                                    type="button"
                                    onClick={() => void handleOpenPdf()}
                                    title={t('b2b_faenas.btn_open_pdf')}
                                    aria-label={t('b2b_faenas.btn_open_pdf')}
                                    className={cn(FLAT_ICON_BTN, 'text-[#00AEEF]')}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        picture_as_pdf
                                    </span>
                                </button>
                            )}
                            {!readOnly && onUploadThirdPartyPdf && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => fileInputRef.current?.click()}
                                    title={t('b2b_faenas.btn_upload_third_party')}
                                    aria-label={t('b2b_faenas.btn_upload_third_party')}
                                    className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        upload_file
                                    </span>
                                </button>
                            )}
                            {!readOnly && onReprocess && contractSha && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void onReprocess()}
                                    title={t('b2b_faenas.reprocess_cas_title', 'Reprocesar documentos')}
                                    aria-label={t('b2b_faenas.reprocess_cas_title', 'Reprocesar documentos')}
                                    className={FLAT_ICON_BTN}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        refresh
                                    </span>
                                </button>
                            )}
                        </div>
                    </header>

                    {isBusy ? (
                        <M3LinearProgress
                            indeterminate
                            ariaLabel={t('b2b_faenas.tab_tipo_uso')}
                        />
                    ) : (
                        <M3LinearProgress
                            value={completenessPct}
                            ariaLabel={t('b2b_faenas.third_party_title')}
                        />
                    )}

                    <div className="space-y-[4px]">
                        <div className="font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6] break-words">
                            {contractFileName || (
                                <span className="text-[#64748B] dark:text-[#5A6072]">
                                    {t('core_common.pending_record', '[Pendiente de registro]')}
                                </span>
                            )}
                        </div>
                        {optimizationLine && (
                            <div className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                                {optimizationLine}
                            </div>
                        )}
                    </div>

                    {renderPdfJobProgress()}
                </section>

                {renderFindingsAside()}

                {deadlines.length > 0 && (
                    <section className="space-y-fib-8">
                        <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                            {t('b2b_faenas.sec_deadlines')}
                        </h3>
                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                            {deadlines.map((dl, idx) => {
                                const days = computeDaysUntilIso(dl.dueDate);
                                const expired = days !== null && days < 0;
                                const dlDateCl =
                                    formatIsoToChileanDate(dl.dueDate) ||
                                    formatIsoDatesInTextToChilean(dl.dueDate);
                                return (
                                    <div
                                        key={dl.deadlineId || `${dl.label}_${idx}`}
                                        className={cn(
                                            'pl-fib-13 py-fib-13 border-l-[3px] flex items-start justify-between gap-fib-8',
                                            expired ? 'border-l-[#C68346]' : 'border-l-transparent'
                                        )}
                                    >
                                        <div className="min-w-0 space-y-[4px]">
                                            <div className="flex items-start gap-fib-8">
                                                {expired && (
                                                    <span
                                                        aria-hidden="true"
                                                        className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0 mt-[2px]"
                                                    >
                                                        warning
                                                    </span>
                                                )}
                                                <span className="text-body-main font-sans text-[#0F172A] dark:text-[#F3F4F6] break-words">
                                                    {formatIsoDatesInTextToChilean(dl.label)}
                                                </span>
                                            </div>
                                            <div className="font-mono text-data-dense text-[#475569] dark:text-[#94A3B8]">
                                                {formatIsoDatesInTextToChilean(dl.consequence)}
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-fib-8 shrink-0">
                                            {renderPageRefButton(dl.sourcePage)}
                                            <span
                                                className={cn(
                                                    'font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6]',
                                                    expired && 'font-bold'
                                                )}
                                            >
                                                {dlDateCl}
                                            </span>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </section>
                )}

                {renderClarificationsAside()}
            </aside>
        </div>
    );
};

export default FaenaTipoUsoTab;
