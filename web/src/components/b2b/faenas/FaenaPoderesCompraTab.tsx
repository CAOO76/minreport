import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import {
    buildTenantCasPdfUrl,
    fetchPrivateCasBlobUrl,
    resolveCasHref,
} from '../../common/SecureCasThumbnail';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import type {
    ComplianceAlert,
    DynamicContractDigest,
    DynamicContractFact,
    DynamicExtractedDeadline,
    MiningProjectProfile,
    PillarFinding,
} from '../../../contracts/mining-projects.contracts';
import {
    computeDaysUntilIso,
    formatCasTelemetry,
    formatIsoToChileanDate,
    isPrivateCommercialFact,
    isPrivateEconomicSection,
    isPrivateEconomicText,
    type FaenaTab,
    type PdfJobProgressView,
} from './faenasFormTypes';
import { FaenaEmptyPillarState, FaenaSpecRow } from './FaenaSpecRow';

export type OfftakeUploadCategory = 'PRIVATE_BUYER_CONTRACT' | 'MAQUILA_AGREEMENT';

export interface FaenaPoderesCompraTabProps {
    project: MiningProjectProfile;
    accountId: string;
    digests?: DynamicContractDigest[];
    privateLegalRecords?: MiningProjectDetailResponse['privateLegalRecords'];
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    readOnly?: boolean;
    hidePrivateEconomicTerms?: boolean;
    uploading?: boolean;
    reprocessing?: boolean;
    onUploadOfftakePdf?: (
        file: File,
        category: 'PRIVATE_BUYER_CONTRACT' | 'MAQUILA_AGREEMENT'
    ) => Promise<void> | void;
    onReprocess?: () => Promise<void> | void;
    findings?: PillarFinding[];
    alerts?: ComplianceAlert[];
    focusedFindingId?: string | null;
    pdfJobProgress?: PdfJobProgressView | null;
    onRetryPdfJob?: (jobId: string) => void;
    onJumpToTab?: (tab: FaenaTab, findingId?: string | null) => void;
}

const OFFTAKE_CATEGORIES: ReadonlySet<string> = new Set([
    'PRIVATE_BUYER_CONTRACT',
    'MAQUILA_AGREEMENT',
]);

const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0 disabled:opacity-40 disabled:cursor-not-allowed';

function isFindingActive(status?: string | null): boolean {
    return status !== 'RESOLVED_BY_DOC' && status !== 'RESOLVED_AUTO' && status !== 'RESOLVED';
}

async function openOfftakePdfAtPage(
    tenantId: string,
    casSha256: string,
    page?: number
): Promise<void> {
    const baseUrl = buildTenantCasPdfUrl(tenantId, casSha256);
    const isPrivate = baseUrl.includes('/api/media/blob/tenant/');
    const targetUrl = isPrivate
        ? await fetchPrivateCasBlobUrl(baseUrl, tenantId)
        : resolveCasHref(baseUrl);
    const suffix = typeof page === 'number' && page > 0 ? `#page=${Math.floor(page)}` : '';
    window.open(`${targetUrl}${suffix}`, '_blank', 'noopener,noreferrer');
}

function groupFactsBySection(
    facts: DynamicContractFact[],
    defaultSectionLabel: string
): Array<{ section: string; items: DynamicContractFact[] }> {
    const map = new Map<string, DynamicContractFact[]>();
    for (const f of facts) {
        const sec = (f.section || '').trim() || defaultSectionLabel;
        const list = map.get(sec);
        if (list) {
            list.push(f);
        } else {
            map.set(sec, [f]);
        }
    }
    return Array.from(map.entries()).map(([section, items]) => ({ section, items }));
}

function buildContractSelectorLabel(
    contract: DynamicContractDigest,
    duplicateBuyers: ReadonlySet<string>,
    defaultBuyerLabel: string
): string {
    const buyer = (contract.buyerEntityName || '').trim() || defaultBuyerLabel;
    if (!duplicateBuyers.has(buyer.toLowerCase())) {
        return buyer;
    }
    const disambiguator = (
        contract.contractTitle ||
        contract.contractTypeLabel ||
        contract.originalFilename ||
        contract.modality ||
        contract.casSha256.slice(0, 6)
    ).trim();
    return `${buyer} · ${disambiguator}`;
}

export const FaenaPoderesCompraTab: React.FC<FaenaPoderesCompraTabProps> = ({
    project,
    accountId,
    digests = [],
    privateLegalRecords = [],
    legalDocuments = [],
    readOnly = false,
    hidePrivateEconomicTerms = false,
    uploading = false,
    reprocessing = false,
    onUploadOfftakePdf,
    onReprocess,
    findings = [],
    alerts = [],
    focusedFindingId = null,
    pdfJobProgress = null,
    onRetryPdfJob,
}) => {
    const { t, i18n } = useTranslation();
    const numberLocale = i18n.language?.startsWith('en')
        ? 'en-US'
        : i18n.language?.startsWith('pt')
          ? 'pt-BR'
          : 'es-CL';
    const formatNum = (n: number) => n.toLocaleString(numberLocale);

    const fileInputRef = useRef<HTMLInputElement>(null);
    const focusedRef = useRef<HTMLDivElement>(null);
    const pendingUploadCategoryRef = useRef<OfftakeUploadCategory>('PRIVATE_BUYER_CONTRACT');
    const [specifyMaquila, setSpecifyMaquila] = useState(false);
    const [selectedContractKey, setSelectedContractKey] = useState<string>('ALL');
    const [expandedAccordions, setExpandedAccordions] = useState<Record<string, boolean>>({});
    const [pdfError, setPdfError] = useState<string | null>(null);

    const isBusy = uploading || reprocessing;
    const effectiveTenantId = accountId || project.tenantId;
    const defaultBuyerLabel = t('b2b_faenas.default_buyer_label');
    const defaultSectionLabel = t('b2b_faenas.default_section_general');

    useEffect(() => {
        if (focusedFindingId && focusedRef.current) {
            focusedRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }, [focusedFindingId]);

    const toggleAccordion = (accKey: string) => {
        setExpandedAccordions((prev) => ({ ...prev, [accKey]: !prev[accKey] }));
    };

    const offtakeContracts = useMemo(() => {
        const list: DynamicContractDigest[] = digests.filter((d) =>
            OFFTAKE_CATEGORIES.has(String(d.documentCategory))
        );
        const existingShas = new Set(list.map((d) => d.casSha256.toLowerCase()));

        for (const ld of legalDocuments) {
            if (!OFFTAKE_CATEGORIES.has(String(ld.documentCategory))) continue;
            if (!ld.casSha256 || existingShas.has(ld.casSha256.toLowerCase())) continue;
            existingShas.add(ld.casSha256.toLowerCase());
            list.push({
                digestId: ld.documentId || ld.docId || ld.casSha256.slice(0, 12),
                projectId: project.projectId,
                tenantId: effectiveTenantId,
                documentCategory: ld.documentCategory as OfftakeUploadCategory,
                buyerEntityName: ld.documentTitle || ld.originalFilename || defaultBuyerLabel,
                modality:
                    ld.documentCategory === 'MAQUILA_AGREEMENT'
                        ? t('b2b_faenas.offtake_opt_maquila')
                        : t('b2b_faenas.offtake_opt_sale'),
                summaryTitle: ld.documentTitle || ld.originalFilename,
                criticalFacts: [],
                extractedDeadlines: [],
                crossCheckFlags: [],
                casSha256: ld.casSha256,
                originalFilename: ld.originalFilename,
                originalBytes: ld.originalBytes,
                optimizedBytes: ld.optimizedBytes,
                savingsPct: ld.savingsPct,
                accessTier: 'CONTRACTUAL_PRIVATE',
                hitlConfirmed: true,
                createdAt: ld.createdAt,
            });
        }
        return list;
    }, [digests, legalDocuments, project.projectId, effectiveTenantId, defaultBuyerLabel, t]);

    const duplicateBuyerNames = useMemo(() => {
        const counts = new Map<string, number>();
        for (const c of offtakeContracts) {
            const key = ((c.buyerEntityName || '').trim() || defaultBuyerLabel).toLowerCase();
            counts.set(key, (counts.get(key) || 0) + 1);
        }
        const dups = new Set<string>();
        for (const [name, cnt] of counts.entries()) {
            if (cnt > 1) dups.add(name);
        }
        return dups;
    }, [offtakeContracts, defaultBuyerLabel]);

    const selectedContract = useMemo(() => {
        if (selectedContractKey === 'ALL') return null;
        return (
            offtakeContracts.find(
                (c, idx) => (c.digestId || `${c.casSha256}_${idx}`) === selectedContractKey
            ) || null
        );
    }, [offtakeContracts, selectedContractKey]);

    const isConsolidatedScope = !selectedContract;

    const summaryStats = useMemo(() => {
        const s = project.buyersSummary ?? project.offtakeSummary;
        const count = isConsolidatedScope ? (s?.activeContractCount ?? offtakeContracts.length) : 1;

        const buyers = isConsolidatedScope
            ? s?.buyers && s.buyers.length > 0
                ? s.buyers
                : Array.from(
                      new Set(offtakeContracts.map((c) => c.buyerEntityName).filter(Boolean))
                  )
            : selectedContract?.buyerEntityName
              ? [selectedContract.buyerEntityName]
              : [];

        let totalTms: number | null = null;
        if (isConsolidatedScope) {
            if (typeof s?.totalMonthlyTms === 'number') {
                totalTms = s.totalMonthlyTms;
            } else {
                const summed = offtakeContracts.reduce<number | null>((acc, c) => {
                    if (typeof c.monthlyVolumeLimitTms === 'number' && Number.isFinite(c.monthlyVolumeLimitTms)) {
                        return (acc ?? 0) + c.monthlyVolumeLimitTms;
                    }
                    return acc;
                }, null);
                totalTms = summed;
            }
        } else if (typeof selectedContract?.monthlyVolumeLimitTms === 'number') {
            totalTms = selectedContract.monthlyVolumeLimitTms;
        }

        let earliestExp: string | null = null;
        if (isConsolidatedScope) {
            earliestExp =
                s?.earliestExpiryDate ?? project.offtakeSummary?.earliestExpiryDate ?? null;
        }
        if (!earliestExp) {
            const sourceList = selectedContract ? [selectedContract] : offtakeContracts;
            const candidateDates = sourceList
                .flatMap((c) => [
                    c.effectiveDates?.endsAt || null,
                    ...(c.extractedDeadlines || []).map((dl) => dl.dueDate),
                ])
                .filter((d): d is string => Boolean(d && d.trim()))
                .sort();
            earliestExp = candidateDates[0] || null;
        }

        return { count, buyers, totalTms, earliestExp };
    }, [
        isConsolidatedScope,
        offtakeContracts,
        project.buyersSummary,
        project.offtakeSummary,
        selectedContract,
    ]);

    const sernaTpm =
        project.instrumentDigest?.authorizedMonthlyTpm ??
        project.sernageomin?.authorizedMonthlyTpm ??
        null;
    const p6EnamiTms =
        typeof project.enamiPadron?.authorizedMonthlyTms === 'number' &&
        Number.isFinite(project.enamiPadron.authorizedMonthlyTms)
            ? project.enamiPadron.authorizedMonthlyTms
            : null;
    const p7TotalConsolidatedTms = useMemo(() => {
        const s = project.buyersSummary ?? project.offtakeSummary;
        if (typeof s?.totalMonthlyTms === 'number' && Number.isFinite(s.totalMonthlyTms)) {
            return s.totalMonthlyTms;
        }
        return offtakeContracts.reduce<number | null>((acc, c) => {
            if (typeof c.monthlyVolumeLimitTms === 'number' && Number.isFinite(c.monthlyVolumeLimitTms)) {
                return (acc ?? 0) + c.monthlyVolumeLimitTms;
            }
            return acc;
        }, null);
    }, [project.buyersSummary, project.offtakeSummary, offtakeContracts]);

    const combinedQuotaTms =
        p6EnamiTms !== null && p7TotalConsolidatedTms !== null
            ? p6EnamiTms + p7TotalConsolidatedTms
            : null;
    const quotaExceedsTpm =
        summaryStats.totalTms !== null &&
        typeof sernaTpm === 'number' &&
        sernaTpm > 0 &&
        summaryStats.totalTms > sernaTpm;
    const combinedQuotaExceedsTpm =
        combinedQuotaTms !== null &&
        typeof sernaTpm === 'number' &&
        sernaTpm > 0 &&
        combinedQuotaTms > sernaTpm;

    const earliestDaysRemaining = computeDaysUntilIso(summaryStats.earliestExp);
    const earliestIsExpired = earliestDaysRemaining !== null && earliestDaysRemaining < 0;
    const earliestIsSoon =
        earliestDaysRemaining !== null &&
        earliestDaysRemaining >= 0 &&
        earliestDaysRemaining <= 30;
    const earliestHasException = earliestIsExpired || earliestIsSoon;
    const earliestFormatted = summaryStats.earliestExp
        ? formatIsoToChileanDate(summaryStats.earliestExp) ||
          summaryStats.earliestExp.slice(0, 10)
        : null;

    const optimizationLine = useMemo(() => {
        if (selectedContract) {
            return formatCasTelemetry(
                selectedContract.originalBytes,
                selectedContract.optimizedBytes,
                selectedContract.savingsPct
            );
        }
        let totalOrig = 0;
        let totalOpt = 0;
        let hasBytes = false;
        for (const c of offtakeContracts) {
            if (typeof c.originalBytes === 'number' && typeof c.optimizedBytes === 'number' && c.originalBytes > 0) {
                totalOrig += c.originalBytes;
                totalOpt += c.optimizedBytes;
                hasBytes = true;
            }
        }
        return hasBytes ? formatCasTelemetry(totalOrig, totalOpt) : null;
    }, [selectedContract, offtakeContracts]);

    const exceptionParts: string[] = [];
    if (earliestHasException && earliestFormatted) {
        exceptionParts.push(
            earliestIsExpired
                ? t('b2b_faenas.offtake_expiry_expired_banner', { date: earliestFormatted })
                : t('b2b_faenas.offtake_expiry_soon_banner', {
                      days: earliestDaysRemaining ?? 0,
                      date: earliestFormatted,
                  })
        );
    }
    if (combinedQuotaExceedsTpm && combinedQuotaTms !== null && sernaTpm !== null) {
        exceptionParts.push(
            t('b2b_faenas.combined_quota_exceeds_banner', {
                combined: formatNum(combinedQuotaTms),
                unit: t('b2b_faenas.unit_tms_month'),
                tpm: formatNum(sernaTpm),
                tpmUnit: t('b2b_faenas.unit_t_month'),
                defaultValue: `Cuota sumada (${formatNum(combinedQuotaTms)} ${t('b2b_faenas.unit_tms_month')}) supera capacidad autorizada (${formatNum(sernaTpm)} ${t('b2b_faenas.unit_t_month')})`,
            })
        );
    } else if (quotaExceedsTpm && summaryStats.totalTms !== null && sernaTpm !== null) {
        exceptionParts.push(
            t('b2b_faenas.offtake_quota_exceeds_banner', {
                quota: formatNum(summaryStats.totalTms),
                unit: t('b2b_faenas.unit_tms_month'),
                tpm: formatNum(sernaTpm),
                tpmUnit: t('b2b_faenas.unit_t_month'),
            })
        );
    }
    const singleExceptionLine = exceptionParts.length > 0 ? exceptionParts.join(' · ') : null;

    const mergedIssues = useMemo(
        () => [
            ...findings.map((f) => ({
                id: f.findingId,
                title: f.title,
                severity: f.severity,
                status: f.status,
                blocking: f.blockingOperation,
                sourcePage: f.sourcePage ?? null,
            })),
            ...alerts
                .filter((al) => !findings.some((f) => f.findingId === (al.findingId || al.alertId)))
                .map((al) => ({
                    id: al.findingId || al.alertId,
                    title: al.title,
                    severity: al.severity,
                    status: al.status,
                    blocking: Boolean(al.blockingOperation ?? al.blocking),
                    sourcePage: al.sourcePage ?? null,
                })),
        ],
        [findings, alerts]
    );

    const jobPct =
        pdfJobProgress && pdfJobProgress.pagesTotal > 0
            ? Math.min(100, Math.round((pdfJobProgress.pagesDigested / pdfJobProgress.pagesTotal) * 100))
            : 0;
    const jobHasFailed = Boolean(pdfJobProgress && pdfJobProgress.pagesFailed > 0);
    const completenessPct = offtakeContracts.length > 0 ? (earliestIsExpired ? 50 : 100) : 0;

    const handleTriggerUpload = (category?: OfftakeUploadCategory) => {
        pendingUploadCategoryRef.current =
            category ?? (specifyMaquila ? 'MAQUILA_AGREEMENT' : 'PRIVATE_BUYER_CONTRACT');
        fileInputRef.current?.click();
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || !onUploadOfftakePdf) return;
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setPdfError(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setPdfError(null);
        void onUploadOfftakePdf(file, pendingUploadCategoryRef.current);
    };

    const handleOpenDoc = async (casSha256: string, page?: number) => {
        setPdfError(null);
        try {
            await openOfftakePdfAtPage(effectiveTenantId, casSha256, page);
        } catch {
            setPdfError(t('b2b_faenas.err_open_pdf'));
        }
    };

    const findMatchingPrivateFacts = (
        contract: DynamicContractDigest
    ): DynamicContractFact[] => {
        if (hidePrivateEconomicTerms || !Array.isArray(privateLegalRecords)) return [];
        const matched = privateLegalRecords.filter(
            (rec) =>
                (contract.digestId && rec.recordId === contract.digestId) ||
                (rec.casSha256 &&
                    contract.casSha256 &&
                    rec.casSha256.toLowerCase() === contract.casSha256.toLowerCase())
        );
        return matched.flatMap((rec) =>
            Array.isArray(rec.privateEconomicFacts) ? rec.privateEconomicFacts : []
        );
    };

    const unmatchedPrivateRecords = useMemo(() => {
        if (hidePrivateEconomicTerms || !Array.isArray(privateLegalRecords)) return [];
        const contractIds = new Set(
            offtakeContracts.map((c) => c.digestId).filter(Boolean) as string[]
        );
        const contractShas = new Set(
            offtakeContracts.map((c) => c.casSha256.toLowerCase())
        );
        return privateLegalRecords.filter((rec) => {
            if (!OFFTAKE_CATEGORIES.has(String(rec.documentCategory || ''))) return false;
            const idMatched = rec.recordId && contractIds.has(rec.recordId);
            const shaMatched = rec.casSha256 && contractShas.has(rec.casSha256.toLowerCase());
            return !idMatched && !shaMatched && (rec.privateEconomicFacts?.length ?? 0) > 0;
        });
    }, [hidePrivateEconomicTerms, privateLegalRecords, offtakeContracts]);

    const undeclaredFallback = t('b2b_faenas.sites_empty');

    const partyLabel = (party?: string | null): string => {
        const key = String(party || 'OTHER').toUpperCase();
        if (key === 'SELLER') return t('b2b_faenas.offtake_party_SELLER');
        if (key === 'BUYER') return t('b2b_faenas.offtake_party_BUYER');
        if (key === 'BOTH') return t('b2b_faenas.offtake_party_BOTH');
        return t('b2b_faenas.offtake_party_OTHER');
    };

    const renderPageRefButton = (casSha256: string, page?: number | null) => {
        if (typeof page !== 'number' || !Number.isFinite(page) || page < 1) return undefined;
        return (
            <button
                type="button"
                onClick={() => void handleOpenDoc(casSha256, page)}
                title={t('b2b_faenas.open_pdf_page_aria', { page })}
                aria-label={t('b2b_faenas.open_pdf_page_aria', { page })}
                className="min-h-[48px] px-fib-8 bg-transparent border-0 outline-none font-mono text-data-dense tabular-nums text-[#0F172A] dark:text-[#F3F4F6] hover:text-[#C68346] dark:hover:text-[#00AEEF] inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors shrink-0"
            >
                <span className="material-symbols-outlined text-[18px] text-[#00AEEF]">
                    open_in_new
                </span>
                <span>{t('b2b_faenas.page_ref_short', { page })}</span>
            </button>
        );
    };

    const renderContractDetail = (contract: DynamicContractDigest, cKey: string) => {
        const isMaquila = contract.documentCategory === 'MAQUILA_AGREEMENT';
        const displayTitle = contract.contractTitle?.trim() || contract.buyerEntityName;
        const typeBadge =
            contract.contractTypeLabel?.trim() ||
            (isMaquila ? t('b2b_faenas.offtake_cat_maquila') : t('b2b_faenas.offtake_cat_sale'));

        const eff = contract.effectiveDates;
        const hasEffectiveDates = Boolean(
            eff?.signedAt || eff?.startsAt || eff?.endsAt || eff?.renewalClause
        );

        const visibleDynamicSections = (contract.dynamicSections || [])
            .filter((sec) => (hidePrivateEconomicTerms ? !isPrivateEconomicSection(sec) : true))
            .map((sec) => ({
                ...sec,
                items: (sec.items || []).filter((it) =>
                    hidePrivateEconomicTerms ? !isPrivateCommercialFact(it) : true
                ),
            }))
            .filter((sec) => sec.items.length > 0);

        const visibleKeyClauses = (contract.keyClauses || []).filter((cl) => {
            if (!hidePrivateEconomicTerms) return true;
            if (cl.isPrivateEconomic) return false;
            return !isPrivateEconomicText(`${cl.title} ${cl.summary}`);
        });

        const visibleTables = (contract.tables || []).filter((tbl) => {
            if (!hidePrivateEconomicTerms) return true;
            if (tbl.isPrivateEconomic) return false;
            return !isPrivateEconomicText(tbl.title);
        });

        const deliverables = contract.deliverables || [];
        const obligations = contract.obligations || [];

        const visiblePenalties = (contract.penalties || []).filter((pen) => {
            if (!hidePrivateEconomicTerms) return true;
            if (pen.isPrivateEconomic) return false;
            return !isPrivateEconomicText(`${pen.trigger} ${pen.consequence}`);
        });

        const financialTerms = hidePrivateEconomicTerms ? [] : contract.financialTerms || [];
        const deadlines: DynamicExtractedDeadline[] = contract.extractedDeadlines || [];

        const hasAdaptiveBody =
            visibleDynamicSections.length > 0 ||
            visibleKeyClauses.length > 0 ||
            visibleTables.length > 0 ||
            deliverables.length > 0 ||
            obligations.length > 0 ||
            visiblePenalties.length > 0;

        const safeLegacyFacts = (contract.criticalFacts || []).filter((f) =>
            hidePrivateEconomicTerms ? !isPrivateCommercialFact(f) : true
        );
        const groupedLegacySections = !hasAdaptiveBody
            ? groupFactsBySection(safeLegacyFacts, defaultSectionLabel)
            : [];

        const privateFacts = findMatchingPrivateFacts(contract);
        const hasAnyRenderableBody =
            hasEffectiveDates ||
            typeof contract.monthlyVolumeLimitTms === 'number' ||
            Boolean(contract.documentSummary?.trim()) ||
            hasAdaptiveBody ||
            groupedLegacySections.length > 0 ||
            deadlines.length > 0 ||
            financialTerms.length > 0 ||
            privateFacts.length > 0;

        const clausesOpen = Boolean(expandedAccordions[`${cKey}_clauses`]);
        const tablesOpen = Boolean(expandedAccordions[`${cKey}_tables`]);
        const penaltiesOpen = Boolean(expandedAccordions[`${cKey}_penalties`]);

        const firstClausePage = visibleKeyClauses.find((c) => typeof c.sourcePage === 'number' && c.sourcePage >= 1)?.sourcePage;
        const firstTablePage = visibleTables.find((tb) => typeof tb.sourcePage === 'number' && tb.sourcePage >= 1)?.sourcePage;
        const firstPenaltyPage = visiblePenalties.find((p) => typeof p.sourcePage === 'number' && p.sourcePage >= 1)?.sourcePage;

        return (
            <article
                key={cKey}
                className="space-y-fib-21 pb-fib-21 border-b border-[#E2E8F0] dark:border-[#12151C]"
            >
                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                    <div className="min-w-0 space-y-[4px]">
                        <div className="font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                            {typeBadge} · {contract.modality}
                        </div>
                        <h3 className="text-h2-section font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {displayTitle}
                        </h3>
                        {contract.contractTitle?.trim() &&
                            contract.buyerEntityName &&
                            contract.contractTitle.trim() !== contract.buyerEntityName.trim() && (
                                <div className="font-mono text-data-dense text-[#475569] dark:text-[#94A3B8] truncate">
                                    {contract.buyerEntityName}
                                </div>
                            )}
                    </div>
                    <button
                        type="button"
                        onClick={() => void handleOpenDoc(contract.casSha256, 1)}
                        title={t('b2b_faenas.btn_open_pdf')}
                        aria-label={`${t('b2b_faenas.btn_open_pdf')}: ${displayTitle}`}
                        className={cn(FLAT_ICON_BTN, 'text-[#00AEEF]')}
                    >
                        <span className="material-symbols-outlined text-[22px]">
                            picture_as_pdf
                        </span>
                    </button>
                </header>

                {/* Datos principales del contrato (incluye monthlyVolumeLimitTms y documentSummary) */}
                {(typeof contract.monthlyVolumeLimitTms === 'number' ||
                    contract.documentSummary?.trim() ||
                    hasEffectiveDates) && (
                    <section className="space-y-fib-8">
                        <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                            {t('b2b_faenas.offtake_effective_dates')}
                        </h4>
                        <div>
                            {typeof contract.monthlyVolumeLimitTms === 'number' && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.offtake_monthly_limit_tms', {
                                        defaultValue: 'Tope mensual',
                                    })}
                                    value={`${formatNum(contract.monthlyVolumeLimitTms)} ${t('b2b_faenas.unit_tms_month')}`}
                                    exception={
                                        typeof sernaTpm === 'number' &&
                                        sernaTpm > 0 &&
                                        contract.monthlyVolumeLimitTms > sernaTpm
                                            ? 'critical'
                                            : null
                                    }
                                />
                            )}
                            {eff?.signedAt && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.offtake_signed_at')}
                                    value={
                                        formatIsoToChileanDate(eff.signedAt) ||
                                        eff.signedAt.slice(0, 10)
                                    }
                                />
                            )}
                            {(eff?.startsAt || eff?.endsAt) && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.field_contract_validity')}
                                    value={
                                        [
                                            eff.startsAt
                                                ? formatIsoToChileanDate(eff.startsAt) ||
                                                  eff.startsAt.slice(0, 10)
                                                : null,
                                            eff.endsAt
                                                ? formatIsoToChileanDate(eff.endsAt) ||
                                                  eff.endsAt.slice(0, 10)
                                                : null,
                                        ]
                                            .filter(Boolean)
                                            .join(' ➔ ') || null
                                    }
                                />
                            )}
                            {eff?.renewalClause && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.offtake_renewal_clause')}
                                    value={eff.renewalClause}
                                    mono={false}
                                />
                            )}
                            {contract.documentSummary?.trim() && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.offtake_document_summary', {
                                        defaultValue: 'Resumen contractual',
                                    })}
                                    value={contract.documentSummary.trim()}
                                    mono={false}
                                />
                            )}
                        </div>
                    </section>
                )}

                {/* Secciones Dinámicas (open_in_new solo en cabecera de bloque) */}
                {visibleDynamicSections.length > 0 && (
                    <div className="space-y-fib-21">
                        {visibleDynamicSections.map((sec) => {
                            const secPage =
                                sec.evidenceRef?.sourcePage ??
                                sec.items.find((it) => typeof it.sourcePage === 'number' && it.sourcePage >= 1)?.sourcePage;
                            return (
                                <section key={sec.sectionId} className="space-y-fib-8">
                                    <div className="pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                        <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                            {sec.heading}
                                        </h4>
                                        {renderPageRefButton(contract.casSha256, secPage)}
                                    </div>
                                    <div>
                                        {sec.items.map((fact, fIdx) => (
                                            <FaenaSpecRow
                                                key={fact.factId || `${sec.sectionId}_${fIdx}`}
                                                label={fact.label}
                                                value={`${fact.editedValue || fact.value}${fact.unit ? ` ${fact.unit}` : ''}`}
                                                mono={false}
                                                fallback={undeclaredFallback}
                                                exception={
                                                    fact.severity === 'CRITICAL'
                                                        ? 'critical'
                                                        : fact.severity === 'ATTENTION'
                                                          ? 'attention'
                                                          : null
                                                }
                                            />
                                        ))}
                                    </div>
                                </section>
                            );
                        })}
                    </div>
                )}

                {/* Acordeón Hairline: Cláusulas Clave (open_in_new solo en cabecera) */}
                {visibleKeyClauses.length > 0 && (
                    <section className="border-b border-[#E2E8F0] dark:border-[#12151C]">
                        <div className="flex items-center justify-between gap-fib-8">
                            <button
                                type="button"
                                aria-expanded={clausesOpen}
                                onClick={() => toggleAccordion(`${cKey}_clauses`)}
                                className="flex-1 min-h-[48px] py-fib-8 bg-transparent border-0 outline-none flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none text-left"
                            >
                                <span
                                    aria-hidden="true"
                                    className="material-symbols-outlined text-[20px] text-[#475569] dark:text-[#94A3B8] shrink-0"
                                >
                                    {clausesOpen ? 'expand_less' : 'expand_more'}
                                </span>
                                <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                    {t('b2b_faenas.offtake_sec_clauses')}
                                </h4>
                                <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                    {visibleKeyClauses.length}
                                </span>
                            </button>
                            {renderPageRefButton(contract.casSha256, firstClausePage)}
                        </div>
                        {clausesOpen && (
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-t border-[#E2E8F0] dark:border-[#12151C]">
                                {visibleKeyClauses.map((cl, clIdx) => (
                                    <div key={`${cKey}_cl_${clIdx}`} className="py-fib-13 space-y-[4px]">
                                        <div className="flex flex-wrap items-baseline gap-x-fib-8 font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                            {cl.clauseNumber && (
                                                <span className="font-bold text-[#0F172A] dark:text-[#F3F4F6] tabular-nums">
                                                    {t('b2b_faenas.offtake_col_clause')}{' '}
                                                    {cl.clauseNumber}
                                                </span>
                                            )}
                                            <span>{cl.title}</span>
                                            {cl.obligationParty && (
                                                <span>· {partyLabel(cl.obligationParty)}</span>
                                            )}
                                        </div>
                                        <p className="text-body-main font-sans text-[#0F172A] dark:text-[#F3F4F6] leading-snug">
                                            {cl.summary}
                                        </p>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>
                )}

                {/* Acordeón Hairline: Tablas Variables (open_in_new solo en cabecera) */}
                {visibleTables.length > 0 && (
                    <section className="border-b border-[#E2E8F0] dark:border-[#12151C]">
                        <div className="flex items-center justify-between gap-fib-8">
                            <button
                                type="button"
                                aria-expanded={tablesOpen}
                                onClick={() => toggleAccordion(`${cKey}_tables`)}
                                className="flex-1 min-h-[48px] py-fib-8 bg-transparent border-0 outline-none flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none text-left"
                            >
                                <span
                                    aria-hidden="true"
                                    className="material-symbols-outlined text-[20px] text-[#475569] dark:text-[#94A3B8] shrink-0"
                                >
                                    {tablesOpen ? 'expand_less' : 'expand_more'}
                                </span>
                                <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                    {t('b2b_faenas.offtake_sec_tables')}
                                </h4>
                                <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                    {visibleTables.length}
                                </span>
                            </button>
                            {renderPageRefButton(contract.casSha256, firstTablePage)}
                        </div>
                        {tablesOpen && (
                            <div className="space-y-fib-21 py-fib-13 border-t border-[#E2E8F0] dark:border-[#12151C]">
                                {visibleTables.map((tbl, tIdx) => (
                                    <div key={`${cKey}_tbl_${tIdx}`} className="space-y-fib-8">
                                        <div className="font-mono text-data-dense font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                            {tbl.title}
                                        </div>
                                        <div className="overflow-x-auto">
                                            <table className="w-full text-left border-collapse">
                                                {tbl.headers.length > 0 && (
                                                    <thead>
                                                        <tr className="border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                                            {tbl.headers.map((h, hIdx) => (
                                                                <th
                                                                    key={hIdx}
                                                                    className="py-fib-8 pr-fib-13 whitespace-nowrap"
                                                                >
                                                                    {h}
                                                                </th>
                                                            ))}
                                                        </tr>
                                                    </thead>
                                                )}
                                                <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                                    {tbl.rows.map((row, rIdx) => (
                                                        <tr key={rIdx}>
                                                            {row.map((cell, cellIdx) => (
                                                                <td
                                                                    key={cellIdx}
                                                                    className="py-fib-13 pr-fib-13 font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6]"
                                                                >
                                                                    {cell}
                                                                </td>
                                                            ))}
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>
                )}

                {/* Acordeón Hairline: Penalidades (open_in_new solo en cabecera) */}
                {visiblePenalties.length > 0 && (
                    <section className="border-b border-[#E2E8F0] dark:border-[#12151C]">
                        <div className="flex items-center justify-between gap-fib-8">
                            <button
                                type="button"
                                aria-expanded={penaltiesOpen}
                                onClick={() => toggleAccordion(`${cKey}_penalties`)}
                                className="flex-1 min-h-[48px] py-fib-8 bg-transparent border-0 outline-none flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none text-left"
                            >
                                <span
                                    aria-hidden="true"
                                    className="material-symbols-outlined text-[20px] text-[#475569] dark:text-[#94A3B8] shrink-0"
                                >
                                    {penaltiesOpen ? 'expand_less' : 'expand_more'}
                                </span>
                                <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                    {t('b2b_faenas.offtake_sec_penalties')}
                                </h4>
                                <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                    {visiblePenalties.length}
                                </span>
                            </button>
                            {renderPageRefButton(contract.casSha256, firstPenaltyPage)}
                        </div>
                        {penaltiesOpen && (
                            <div className="overflow-x-auto border-t border-[#E2E8F0] dark:border-[#12151C]">
                                <table className="w-full text-left border-collapse">
                                    <thead>
                                        <tr className="border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                            <th className="py-fib-8 pr-fib-13">
                                                {t('b2b_faenas.offtake_col_trigger')}
                                            </th>
                                            <th className="py-fib-8">
                                                {t('b2b_faenas.offtake_col_consequence')}
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                        {visiblePenalties.map((pen, pIdx) => (
                                            <tr key={`${cKey}_pen_${pIdx}`}>
                                                <td className="py-fib-13 pr-fib-13 text-body-main font-medium text-[#0F172A] dark:text-[#F3F4F6]">
                                                    {pen.trigger}
                                                </td>
                                                <td className="py-fib-13 text-body-main text-[#475569] dark:text-[#94A3B8]">
                                                    {pen.consequence}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </section>
                )}

                {/* Entregables */}
                {deliverables.length > 0 && (
                    <section className="space-y-fib-8">
                        <div className="pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                {t('b2b_faenas.offtake_sec_deliverables')}
                            </h4>
                            {renderPageRefButton(
                                contract.casSha256,
                                deliverables.find((d) => typeof d.sourcePage === 'number' && d.sourcePage >= 1)?.sourcePage
                            )}
                        </div>
                        <div className="overflow-x-auto">
                            <table className="w-full text-left border-collapse">
                                <thead>
                                    <tr className="border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                        <th className="py-fib-8 pr-fib-13">
                                            {t('b2b_faenas.offtake_col_detail')}
                                        </th>
                                        <th className="py-fib-8">
                                            {t('b2b_faenas.offtake_col_frequency')}
                                        </th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    {deliverables.map((del, dIdx) => (
                                        <tr key={`${cKey}_del_${dIdx}`}>
                                            <td className="py-fib-13 pr-fib-13">
                                                <div className="text-body-main font-medium text-[#0F172A] dark:text-[#F3F4F6]">
                                                    {del.label}
                                                </div>
                                                <div className="text-data-dense text-[#475569] dark:text-[#94A3B8]">
                                                    {del.detail}
                                                </div>
                                            </td>
                                            <td className="py-fib-13 font-mono text-body-main text-[#475569] dark:text-[#94A3B8] whitespace-nowrap">
                                                {del.frequency || '—'}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </section>
                )}

                {/* Obligaciones */}
                {obligations.length > 0 && (
                    <section className="space-y-fib-8">
                        <div className="pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                {t('b2b_faenas.offtake_sec_obligations')}
                            </h4>
                            {renderPageRefButton(
                                contract.casSha256,
                                obligations.find((o) => typeof o.sourcePage === 'number' && o.sourcePage >= 1)?.sourcePage
                            )}
                        </div>
                        <div className="overflow-x-auto">
                            <table className="w-full text-left border-collapse">
                                <thead>
                                    <tr className="border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                        <th className="py-fib-8 pr-fib-13">
                                            {t('b2b_faenas.offtake_col_party')}
                                        </th>
                                        <th className="py-fib-8">
                                            {t('b2b_faenas.offtake_col_detail')}
                                        </th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    {obligations.map((ob, oIdx) => (
                                        <tr key={`${cKey}_ob_${oIdx}`}>
                                            <td className="py-fib-13 pr-fib-13 font-mono text-data-dense font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6] whitespace-nowrap">
                                                {partyLabel(ob.party)}
                                            </td>
                                            <td className="py-fib-13 text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                                                {ob.summary}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </section>
                )}

                {/* Fallback legacy: criticalFacts agrupado */}
                {groupedLegacySections.length > 0 && (
                    <div className="space-y-fib-21">
                        {groupedLegacySections.map((group) => {
                            const grpPage = group.items.find((f) => typeof f.sourcePage === 'number' && f.sourcePage >= 1)?.sourcePage;
                            return (
                                <section key={group.section} className="space-y-fib-8">
                                    <div className="pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                        <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                            {group.section}
                                        </h4>
                                        {renderPageRefButton(contract.casSha256, grpPage)}
                                    </div>
                                    <div>
                                        {group.items.map((fact, fIdx) => (
                                            <FaenaSpecRow
                                                key={fact.factId || `${group.section}_${fIdx}`}
                                                label={fact.label}
                                                value={`${fact.editedValue || fact.value}${fact.unit ? ` ${fact.unit}` : ''}`}
                                                mono={false}
                                                fallback={undeclaredFallback}
                                                exception={
                                                    fact.severity === 'CRITICAL'
                                                        ? 'critical'
                                                        : fact.severity === 'ATTENTION'
                                                          ? 'attention'
                                                          : null
                                                }
                                            />
                                        ))}
                                    </div>
                                </section>
                            );
                        })}
                    </div>
                )}

                {/* Tabla de Hitos y Vencimientos */}
                {deadlines.length > 0 && (
                    <section className="space-y-fib-8">
                        <div className="pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                {t('b2b_faenas.offtake_sec_deadlines')}
                            </h4>
                            {renderPageRefButton(
                                contract.casSha256,
                                deadlines.find((d) => typeof d.sourcePage === 'number' && d.sourcePage >= 1)?.sourcePage
                            )}
                        </div>
                        <div className="overflow-x-auto">
                            <table className="w-full text-left border-collapse">
                                <thead>
                                    <tr className="border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                        <th className="py-fib-8 pr-fib-13">
                                            {t('b2b_faenas.offtake_col_milestone')}
                                        </th>
                                        <th className="py-fib-8 pr-fib-13">
                                            {t('b2b_faenas.offtake_col_consequence')}
                                        </th>
                                        <th className="py-fib-8 text-right">
                                            {t('b2b_faenas.offtake_col_date')}
                                        </th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                    {deadlines.map((dl, dIdx) => {
                                        const days = computeDaysUntilIso(dl.dueDate);
                                        const isExpired = days !== null && days < 0;
                                        const isSoon = days !== null && days >= 0 && days <= 30;
                                        const isAlert = isExpired || isSoon;
                                        return (
                                            <tr
                                                key={dl.deadlineId || `${cKey}_dl_${dIdx}`}
                                                className={cn(
                                                    'border-l-[3px]',
                                                    isAlert
                                                        ? 'border-l-[#C68346]'
                                                        : 'border-l-transparent'
                                                )}
                                            >
                                                <td className="py-fib-13 pl-fib-13 pr-fib-13 text-body-main font-medium text-[#0F172A] dark:text-[#F3F4F6]">
                                                    {dl.label}
                                                </td>
                                                <td className="py-fib-13 pr-fib-13 text-data-dense text-[#475569] dark:text-[#94A3B8]">
                                                    {dl.consequence}
                                                </td>
                                                <td
                                                    className={cn(
                                                        'py-fib-13 font-mono text-body-main tabular-nums whitespace-nowrap text-right text-[#0F172A] dark:text-[#F3F4F6]',
                                                        isAlert && 'font-bold'
                                                    )}
                                                >
                                                    {formatIsoToChileanDate(dl.dueDate) ||
                                                        dl.dueDate.slice(0, 10)}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </section>
                )}

                {/* Condiciones Financieras */}
                {!hidePrivateEconomicTerms && financialTerms.length > 0 && (
                    <section className="space-y-fib-8 pt-fib-8">
                        <div className="pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] flex items-center gap-fib-8">
                                <span
                                    title={t('b2b_faenas.offtake_private_lock_aria')}
                                    aria-label={t('b2b_faenas.offtake_private_lock_aria')}
                                    className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0"
                                >
                                    lock
                                </span>
                                <span>{t('b2b_faenas.offtake_sec_financial_terms')}</span>
                            </h4>
                            {renderPageRefButton(
                                contract.casSha256,
                                financialTerms.find((f) => typeof f.sourcePage === 'number' && f.sourcePage >= 1)?.sourcePage
                            )}
                        </div>
                        <div>
                            {financialTerms.map((ft, ftIdx) => (
                                <FaenaSpecRow
                                    key={`${cKey}_ft_${ftIdx}`}
                                    label={ft.label}
                                    value={`${ft.value}${ft.unit ? ` ${ft.unit}` : ''}${ft.notes ? ` · ${ft.notes}` : ''}`}
                                    fallback={undeclaredFallback}
                                    exception="attention"
                                />
                            ))}
                        </div>
                    </section>
                )}

                {/* Hechos Económicos Privados */}
                {!hidePrivateEconomicTerms && privateFacts.length > 0 && (
                    <section className="space-y-fib-8 pt-fib-8">
                        <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8">
                            <span
                                title={t('b2b_faenas.offtake_private_lock_aria')}
                                aria-label={t('b2b_faenas.offtake_private_lock_aria')}
                                className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0"
                            >
                                lock
                            </span>
                            <span>{t('b2b_faenas.offtake_private_terms_title')}</span>
                        </h4>
                        <div>
                            {privateFacts.map((pf, pIdx) => (
                                <FaenaSpecRow
                                    key={pf.factId || `${cKey}_priv_${pIdx}`}
                                    label={`${pf.section} · ${pf.label}`}
                                    value={`${pf.editedValue || pf.value}${pf.unit ? ` ${pf.unit}` : ''}`}
                                    fallback={undeclaredFallback}
                                    exception="attention"
                                />
                            ))}
                        </div>
                    </section>
                )}

                {!hasAnyRenderableBody && (
                    <p className="text-body-main font-mono text-[#64748B] dark:text-[#5A6072]">
                        {t('core_common.pending_record', '[Pendiente de registro]')}
                    </p>
                )}
            </article>
        );
    };

    return (
        <div className="flex flex-col lg:flex-row min-h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
            {!readOnly && onUploadOfftakePdf && (
                <input
                    ref={fileInputRef}
                    type="file"
                    accept="application/pdf,.pdf"
                    onChange={handleFileChange}
                    className="hidden"
                />
            )}

            {/* 61.8% COLUMNA PRINCIPAL: VISTA ALL = 1 FILA RESUMEN POR CONTRATO · INDIVIDUAL = INFORME ADAPTATIVO */}
            <div className="w-full lg:w-[61.8%] min-w-0 px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                    <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_faenas.offtake_sec_title')}
                    </h2>
                    <span className="font-mono text-data-dense font-bold tabular-nums text-[#475569] dark:text-[#94A3B8]">
                        {offtakeContracts.length}
                    </span>
                </header>

                {isBusy && (
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.reg_digesting')} />
                )}

                {pdfError && (
                    <div className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                        {pdfError}
                    </div>
                )}

                {singleExceptionLine && (
                    <div
                        role="alert"
                        className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8 font-mono text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6]"
                    >
                        <span
                            aria-hidden="true"
                            className="material-symbols-outlined text-[20px] shrink-0 text-[#C68346]"
                        >
                            warning
                        </span>
                        <span>{singleExceptionLine}</span>
                    </div>
                )}

                {/* Selector 1:N hairline */}
                {offtakeContracts.length > 1 && (
                    <div
                        role="tablist"
                        className="flex items-center gap-fib-8 overflow-x-auto border-b border-[#E2E8F0] dark:border-[#12151C]"
                    >
                        <button
                            type="button"
                            role="tab"
                            aria-selected={selectedContractKey === 'ALL'}
                            onClick={() => setSelectedContractKey('ALL')}
                            className={cn(
                                'min-h-[48px] px-fib-13 font-mono text-data-dense uppercase whitespace-nowrap bg-transparent border-0 border-b-2 cursor-pointer rounded-none shadow-none transition-colors shrink-0',
                                selectedContractKey === 'ALL'
                                    ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                    : 'border-transparent text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                            )}
                        >
                            {t('b2b_faenas.offtake_all_contracts', {
                                count: offtakeContracts.length,
                            })}
                        </button>
                        {offtakeContracts.map((c, idx) => {
                            const key = c.digestId || `${c.casSha256}_${idx}`;
                            const selectorLabel = buildContractSelectorLabel(
                                c,
                                duplicateBuyerNames,
                                defaultBuyerLabel
                            );
                            return (
                                <button
                                    key={key}
                                    type="button"
                                    role="tab"
                                    aria-selected={selectedContractKey === key}
                                    onClick={() => setSelectedContractKey(key)}
                                    className={cn(
                                        'min-h-[48px] px-fib-13 font-mono text-data-dense uppercase whitespace-nowrap bg-transparent border-0 border-b-2 cursor-pointer rounded-none shadow-none transition-colors shrink-0',
                                        selectedContractKey === key
                                            ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                            : 'border-transparent text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                    )}
                                >
                                    {selectorLabel}
                                </button>
                            );
                        })}
                    </div>
                )}

                {offtakeContracts.length === 0 ? (
                    <FaenaEmptyPillarState
                        message={t('core_common.pending_record', '[Pendiente de registro]')}
                        readOnly
                    />
                ) : selectedContract ? (
                    renderContractDetail(
                        selectedContract,
                        selectedContract.digestId || selectedContract.casSha256
                    )
                ) : (
                    /* Vista ALL: 1 fila resumen por contrato */
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                        {offtakeContracts.map((contract, cIdx) => {
                            const cKey = contract.digestId || `${contract.casSha256}_${cIdx}`;
                            const isMaquila = contract.documentCategory === 'MAQUILA_AGREEMENT';
                            const displayTitle =
                                contract.contractTitle?.trim() || contract.buyerEntityName;
                            const typeBadge =
                                contract.contractTypeLabel?.trim() ||
                                (isMaquila
                                    ? t('b2b_faenas.offtake_cat_maquila')
                                    : t('b2b_faenas.offtake_cat_sale'));
                            const endIso = contract.effectiveDates?.endsAt || null;
                            const endDays = computeDaysUntilIso(endIso);
                            const isExpired = endDays !== null && endDays < 0;
                            const isSoon = endDays !== null && endDays >= 0 && endDays <= 30;
                            const limitExceeded =
                                typeof contract.monthlyVolumeLimitTms === 'number' &&
                                typeof sernaTpm === 'number' &&
                                sernaTpm > 0 &&
                                contract.monthlyVolumeLimitTms > sernaTpm;
                            const hasRowException = isExpired || isSoon || limitExceeded;

                            return (
                                <div
                                    key={cKey}
                                    className={cn(
                                        'pl-fib-13 py-fib-13 border-l-[3px] flex items-center justify-between gap-fib-13',
                                        hasRowException
                                            ? 'border-l-[#C68346]'
                                            : 'border-l-transparent'
                                    )}
                                >
                                    <div className="min-w-0 flex-1 space-y-[4px]">
                                        <div className="flex flex-wrap items-center gap-x-fib-13 gap-y-[2px]">
                                            <span className="text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                                {displayTitle}
                                            </span>
                                            <span className="font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                                {typeBadge}
                                            </span>
                                            {typeof contract.monthlyVolumeLimitTms === 'number' && (
                                                <span
                                                    className={cn(
                                                        'font-mono text-data-dense tabular-nums',
                                                        limitExceeded
                                                            ? 'text-[#C68346] font-bold'
                                                            : 'text-[#0F172A] dark:text-[#F3F4F6]'
                                                    )}
                                                >
                                                    {formatNum(contract.monthlyVolumeLimitTms)}{' '}
                                                    {t('b2b_faenas.unit_tms_month')}
                                                </span>
                                            )}
                                            {endIso && (
                                                <span
                                                    className={cn(
                                                        'font-mono text-data-dense tabular-nums',
                                                        isExpired || isSoon
                                                            ? 'text-[#C68346] font-bold'
                                                            : 'text-[#475569] dark:text-[#94A3B8]'
                                                    )}
                                                >
                                                    {formatIsoToChileanDate(endIso) ||
                                                        endIso.slice(0, 10)}
                                                </span>
                                            )}
                                        </div>
                                        {contract.documentSummary?.trim() && (
                                            <p className="text-data-dense font-sans text-[#475569] dark:text-[#94A3B8] truncate">
                                                {contract.documentSummary.trim()}
                                            </p>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-[4px] shrink-0">
                                        <button
                                            type="button"
                                            onClick={() =>
                                                void handleOpenDoc(contract.casSha256, 1)
                                            }
                                            title={t('b2b_faenas.btn_open_pdf')}
                                            aria-label={`${t('b2b_faenas.btn_open_pdf')}: ${displayTitle}`}
                                            className={cn(FLAT_ICON_BTN, 'text-[#00AEEF]')}
                                        >
                                            <span className="material-symbols-outlined text-[22px]">
                                                picture_as_pdf
                                            </span>
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setSelectedContractKey(cKey)}
                                            title={t('b2b_faenas.offtake_view_detail_aria', {
                                                name: displayTitle,
                                                defaultValue: `Ver informe de ${displayTitle}`,
                                            })}
                                            aria-label={t('b2b_faenas.offtake_view_detail_aria', {
                                                name: displayTitle,
                                                defaultValue: `Ver informe de ${displayTitle}`,
                                            })}
                                            className={FLAT_ICON_BTN}
                                        >
                                            <span className="material-symbols-outlined text-[22px]">
                                                arrow_forward
                                            </span>
                                        </button>
                                    </div>
                                </div>
                            );
                        })}

                        {!hidePrivateEconomicTerms &&
                            unmatchedPrivateRecords.map((rec) => (
                                <div key={rec.recordId} className="pt-fib-13 space-y-fib-8">
                                    <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] flex items-center gap-fib-8">
                                        <span
                                            title={t('b2b_faenas.offtake_private_lock_aria')}
                                            aria-label={t('b2b_faenas.offtake_private_lock_aria')}
                                            className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0"
                                        >
                                            lock
                                        </span>
                                        <span>
                                            {t('b2b_faenas.offtake_private_terms_title')} ·{' '}
                                            {rec.buyerEntityName || rec.recordId}
                                        </span>
                                    </h4>
                                    <div>
                                        {(rec.privateEconomicFacts || []).map((pf, pIdx) => (
                                            <FaenaSpecRow
                                                key={pf.factId || `${rec.recordId}_pf_${pIdx}`}
                                                label={`${pf.section} · ${pf.label}`}
                                                value={`${pf.editedValue || pf.value}${pf.unit ? ` ${pf.unit}` : ''}`}
                                                fallback={undeclaredFallback}
                                                exception="attention"
                                            />
                                        ))}
                                    </div>
                                </div>
                            ))}
                    </div>
                )}
            </div>

            {/* 38.2% PANEL DERECHO: DOCUMENTO FUENTE + SELECTOR + PROGRESO + HALLAZGOS + RESUMEN */}
            <aside className="w-full lg:w-[38.2%] min-w-0 border-t lg:border-t-0 lg:border-l border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                <section className="space-y-fib-13">
                    <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                        <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {t('b2b_faenas.sec_instrument_pdf', 'DOCUMENTO FUENTE')}
                        </h3>
                        <div className="flex items-center gap-[4px] shrink-0">
                            {selectedContract && (
                                <button
                                    type="button"
                                    onClick={() =>
                                        void handleOpenDoc(selectedContract.casSha256, 1)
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
                            {!readOnly && onUploadOfftakePdf && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => handleTriggerUpload()}
                                    title={t('b2b_faenas.offtake_upload_auto_aria')}
                                    aria-label={t('b2b_faenas.offtake_upload_auto_aria')}
                                    className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        upload_file
                                    </span>
                                </button>
                            )}
                            {!readOnly && onReprocess && offtakeContracts.length > 0 && (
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

                    {!readOnly && onUploadOfftakePdf && (
                        <button
                            type="button"
                            aria-pressed={specifyMaquila}
                            onClick={() => setSpecifyMaquila((prev) => !prev)}
                            disabled={isBusy}
                            title={t('b2b_faenas.offtake_specify_maquila_aria')}
                            aria-label={t('b2b_faenas.offtake_specify_maquila_aria')}
                            className={cn(
                                'w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border font-mono text-data-dense uppercase cursor-pointer rounded-none shadow-none transition-colors disabled:opacity-40 flex items-center justify-between gap-fib-8',
                                specifyMaquila
                                    ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                    : 'border-[#E2E8F0] dark:border-[#12151C] text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                            )}
                        >
                            <span>{t('b2b_faenas.offtake_opt_maquila')}</span>
                            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">
                                {specifyMaquila ? 'check_box' : 'check_box_outline_blank'}
                            </span>
                        </button>
                    )}

                    {optimizationLine && (
                        <div className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                            {optimizationLine}
                        </div>
                    )}

                    {isBusy ? (
                        <M3LinearProgress
                            indeterminate
                            ariaLabel={t('b2b_faenas.offtake_sec_title')}
                        />
                    ) : (
                        <M3LinearProgress
                            value={completenessPct}
                            ariaLabel={t('b2b_faenas.offtake_sec_title')}
                        />
                    )}

                    {pdfJobProgress && pdfJobProgress.pagesTotal > 0 && (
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
                    )}
                </section>

                {mergedIssues.length > 0 && (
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
                                const active = isFindingActive(issue.status);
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
                                        {issue.sourcePage !== null &&
                                            selectedContract &&
                                            renderPageRefButton(
                                                selectedContract.casSha256,
                                                issue.sourcePage
                                            )}
                                    </div>
                                );
                            })}
                        </div>
                    </section>
                )}

                <section className="space-y-fib-8">
                    <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] space-y-[4px]">
                        <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                            {t('b2b_faenas.offtake_sec_summary')}
                        </h3>
                        {offtakeContracts.length > 0 && (
                            <div className="font-mono text-data-dense text-[#475569] dark:text-[#94A3B8]">
                                {isConsolidatedScope
                                    ? t('b2b_faenas.offtake_scope_consolidated', {
                                          count: summaryStats.count,
                                      })
                                    : t('b2b_faenas.offtake_scope_selected')}
                            </div>
                        )}
                    </header>

                    <div>
                        <FaenaSpecRow
                            label={t('b2b_faenas.offtake_contracts_count')}
                            value={summaryStats.count}
                            fallback={undeclaredFallback}
                        />
                        {summaryStats.totalTms !== null && (
                            <FaenaSpecRow
                                label={t('b2b_faenas.offtake_quota_tms')}
                                value={`${formatNum(summaryStats.totalTms)} ${t('b2b_faenas.unit_tms_month')}`}
                                exception={quotaExceedsTpm || combinedQuotaExceedsTpm ? 'critical' : null}
                            />
                        )}
                        {earliestFormatted && (
                            <FaenaSpecRow
                                label={t('b2b_faenas.offtake_earliest_expiry')}
                                value={earliestFormatted}
                                exception={
                                    earliestIsExpired
                                        ? 'critical'
                                        : earliestIsSoon
                                          ? 'attention'
                                          : null
                                }
                            />
                        )}
                        {summaryStats.buyers.length > 0 && (
                            <FaenaSpecRow
                                label={t('b2b_faenas.offtake_buyers')}
                                value={summaryStats.buyers.join(', ')}
                                mono={false}
                            />
                        )}
                    </div>
                </section>
            </aside>
        </div>
    );
};

export default FaenaPoderesCompraTab;
