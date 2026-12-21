import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import {
    buildTenantCasPdfUrl,
    fetchPrivateCasBlobUrl,
    resolveCasHref,
} from '../../common/SecureCasThumbnail';
import {
    b2bProjectsService,
    type MiningProjectDetailResponse,
} from '../../../services/b2bProjectsService';
import type {
    ComplianceAlert,
    DynamicContractDigest,
    DynamicContractFact,
    DynamicExtractedDeadline,
    EnamiPadronDocumentCategory,
    EnamiReadinessReport,
    MiningProjectProfile,
    MiningTenure,
    PillarFinding,
} from '../../../contracts/mining-projects.contracts';
import {
    computeDaysUntilIso,
    evaluateCdvFreshness,
    evaluateTgrPatentClientStatus,
    formatCasTelemetry,
    formatIsoDatesInTextToChilean,
    formatIsoToChileanDate,
    isIsoDateExpired,
    isIssueStatusResolved,
    isPrivateCommercialFact,
    mergeAndFormatPillarIssues,
    type FaenaTab,
    type PdfJobProgressView,
} from './faenasFormTypes';
import { FaenaEmptyPillarState, FaenaSpecRow } from './FaenaSpecRow';

export interface FaenaEnamiTabProps {
    project: MiningProjectProfile;
    accountId: string;
    tenures: MiningTenure[];
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    digests?: DynamicContractDigest[];
    readOnly?: boolean;
    hidePrivateEconomicTerms?: boolean;
    uploading?: boolean;
    reprocessing?: boolean;
    onUploadEnamiPdf?: (
        file: File,
        category: 'ENAMI_PADRON' | 'ENAMI_CONTRACT' | 'ENAMI_CERTIFICATE' | 'ENAMI_ANEXO'
    ) => Promise<void> | void;
    onReprocess?: () => Promise<void> | void;
    onNavigateTab?: (tab: FaenaTab) => void;
    findings?: PillarFinding[];
    alerts?: ComplianceAlert[];
    focusedFindingId?: string | null;
    pdfJobProgress?: PdfJobProgressView | null;
    onRetryPdfJob?: (jobId: string) => void;
    onJumpToTab?: (tab: FaenaTab, findingId?: string | null) => void;
}

const ENAMI_CATEGORIES: ReadonlySet<string> = new Set([
    'ENAMI_PADRON',
    'ENAMI_CONTRACT',
    'ENAMI_CERTIFICATE',
    'ENAMI_ANEXO',
]);

const ENAMI_UPLOAD_OPTIONS: Array<{
    category: EnamiPadronDocumentCategory;
    labelKey: string;
}> = [
    { category: 'ENAMI_PADRON', labelKey: 'b2b_faenas.enami_doc_padron' },
    { category: 'ENAMI_CONTRACT', labelKey: 'b2b_faenas.enami_doc_contract' },
    { category: 'ENAMI_CERTIFICATE', labelKey: 'b2b_faenas.enami_doc_certificate' },
    { category: 'ENAMI_ANEXO', labelKey: 'b2b_faenas.enami_doc_anexo' },
];

const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0 disabled:opacity-40 disabled:cursor-not-allowed';

function computeAgeDays(isoDate?: string | null): number | null {
    const clean = String(isoDate || '').trim().slice(0, 10);
    if (!clean) return null;
    const ms = Date.parse(`${clean}T00:00:00.000Z`);
    if (!Number.isFinite(ms)) return null;
    return Math.max(0, Math.floor((Date.now() - ms) / (24 * 60 * 60 * 1000)));
}

async function openPdfAtPage(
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

interface UploadedEnamiDocItem {
    key: string;
    category: EnamiPadronDocumentCategory;
    casSha256: string;
    fileName: string;
    uploadedIso: string | null;
    originalBytes?: number | null;
    optimizedBytes?: number | null;
    savingsPct?: number | null;
}

interface EnamiCrossCheckItem {
    id: string;
    title: string;
    detail: string;
    ok: boolean;
    targetTab?: FaenaTab;
    actionLabel: string;
    uploadCategory?: EnamiPadronDocumentCategory;
}

export const FaenaEnamiTab: React.FC<FaenaEnamiTabProps> = ({
    project,
    accountId,
    tenures,
    legalDocuments = [],
    digests = [],
    readOnly = false,
    hidePrivateEconomicTerms = false,
    uploading = false,
    reprocessing = false,
    onUploadEnamiPdf,
    onReprocess,
    onNavigateTab,
    findings = [],
    alerts = [],
    focusedFindingId = null,
    pdfJobProgress = null,
    onRetryPdfJob,
    onJumpToTab,
}) => {
    const { t, i18n } = useTranslation();
    const numberLocale =
        i18n.language?.startsWith('en')
            ? 'en-US'
            : i18n.language?.startsWith('pt')
              ? 'pt-BR'
              : 'es-CL';
    const formatNum = (n: number) => n.toLocaleString(numberLocale);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const focusedRef = useRef<HTMLDivElement>(null);
    const pendingCategoryRef = useRef<EnamiPadronDocumentCategory>('ENAMI_PADRON');
    const [selectedUploadCategory, setSelectedUploadCategory] =
        useState<EnamiPadronDocumentCategory>('ENAMI_PADRON');
    const [pdfError, setPdfError] = useState<string | null>(null);
    const [readiness, setReadiness] = useState<EnamiReadinessReport | null>(null);

    const navigateFn = onJumpToTab || onNavigateTab;
    const effectiveTenantId = accountId || project.tenantId;
    const padron = project.enamiPadron;
    const isBusy = uploading || reprocessing;

    useEffect(() => {
        if (focusedFindingId && focusedRef.current) {
            focusedRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }, [focusedFindingId]);

    useEffect(() => {
        let active = true;
        if (!project.projectId) return;
        b2bProjectsService
            .getEnamiReadiness(project.projectId, effectiveTenantId)
            .then((rep) => {
                if (active) setReadiness(rep);
            })
            .catch(() => {
                if (active) setReadiness(null);
            });
        return () => {
            active = false;
        };
    }, [project.projectId, project.updatedAt, effectiveTenantId]);

    const enamiDigests = useMemo(
        () => digests.filter((d) => ENAMI_CATEGORIES.has(String(d.documentCategory))),
        [digests]
    );

    const uploadedDocs = useMemo<UploadedEnamiDocItem[]>(() => {
        const byKey = new Map<string, UploadedEnamiDocItem>();

        const pushDoc = (
            cat: string,
            sha: string | null | undefined,
            name?: string | null,
            uploadedAt?: string | number | null,
            telemetry?: { originalBytes?: number | null; optimizedBytes?: number | null; savingsPct?: number | null }
        ) => {
            if (!sha || !ENAMI_CATEGORIES.has(cat)) return;
            const normCat = cat as EnamiPadronDocumentCategory;
            const cleanSha = sha.trim().toLowerCase();
            const key = `${cleanSha}::${normCat}`;
            const existing = byKey.get(key);
            const dateStr =
                typeof uploadedAt === 'string' && uploadedAt.trim()
                    ? uploadedAt.slice(0, 10)
                    : typeof uploadedAt === 'number' && Number.isFinite(uploadedAt)
                      ? new Date(uploadedAt).toISOString().slice(0, 10)
                      : null;
            byKey.set(key, {
                key,
                category: normCat,
                casSha256: cleanSha,
                fileName:
                    (name && name.trim()) ||
                    existing?.fileName ||
                    `${normCat}_${cleanSha.slice(0, 8)}.pdf`,
                uploadedIso: dateStr || existing?.uploadedIso || null,
                originalBytes: telemetry?.originalBytes ?? existing?.originalBytes ?? null,
                optimizedBytes: telemetry?.optimizedBytes ?? existing?.optimizedBytes ?? null,
                savingsPct: telemetry?.savingsPct ?? existing?.savingsPct ?? null,
            });
        };

        for (const doc of padron?.documents || []) {
            pushDoc(doc.category, doc.casSha256, doc.fileName, doc.uploadedAt);
        }
        for (const ld of legalDocuments) {
            pushDoc(
                String(ld.documentCategory),
                ld.casSha256,
                ld.originalFilename,
                ld.createdAt,
                {
                    originalBytes: ld.originalBytes,
                    optimizedBytes: ld.optimizedBytes,
                    savingsPct: ld.savingsPct,
                }
            );
        }
        for (const dig of enamiDigests) {
            pushDoc(
                String(dig.documentCategory),
                dig.casSha256,
                dig.originalFilename,
                dig.updatedAt || dig.createdAt,
                {
                    originalBytes: dig.originalBytes,
                    optimizedBytes: dig.optimizedBytes,
                    savingsPct: dig.savingsPct,
                }
            );
        }
        if (padron?.padronCasSha256) {
            pushDoc('ENAMI_PADRON', padron.padronCasSha256, null, null);
        }

        return Array.from(byKey.values());
    }, [padron, legalDocuments, enamiDigests]);

    const optimizationLine = useMemo(() => {
        let totalOrig = 0;
        let totalOpt = 0;
        let hasBytes = false;
        for (const doc of uploadedDocs) {
            if (typeof doc.originalBytes === 'number' && typeof doc.optimizedBytes === 'number' && doc.originalBytes > 0) {
                totalOrig += doc.originalBytes;
                totalOpt += doc.optimizedBytes;
                hasBytes = true;
            }
        }
        return hasBytes ? formatCasTelemetry(totalOrig, totalOpt) : null;
    }, [uploadedDocs]);

    const primaryDoc = useMemo(
        () => uploadedDocs.find((d) => d.category === 'ENAMI_PADRON') || uploadedDocs[0] || null,
        [uploadedDocs]
    );

    const { visibleFacts, deadlines } = useMemo(() => {
        const allFacts: Array<DynamicContractFact & { docSha: string; docTitle: string }> = [];
        const allDeadlines: Array<DynamicExtractedDeadline & { docSha: string; docTitle: string }> =
            [];
        for (const dig of enamiDigests) {
            const docTitle = dig.summaryTitle || dig.originalFilename || dig.buyerEntityName;
            for (const f of dig.criticalFacts || []) {
                if (hidePrivateEconomicTerms && isPrivateCommercialFact(f)) {
                    continue;
                }
                allFacts.push({ ...f, docSha: dig.casSha256, docTitle });
            }
            for (const dl of dig.extractedDeadlines || []) {
                allDeadlines.push({ ...dl, docSha: dig.casSha256, docTitle });
            }
        }
        return { visibleFacts: allFacts, deadlines: allDeadlines };
    }, [enamiDigests, hidePrivateEconomicTerms]);

    const handleTriggerUpload = (category: EnamiPadronDocumentCategory) => {
        pendingCategoryRef.current = category;
        fileInputRef.current?.click();
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || !onUploadEnamiPdf) return;
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setPdfError(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setPdfError(null);
        void onUploadEnamiPdf(file, pendingCategoryRef.current);
    };

    const handleOpenDoc = async (casSha256: string, page?: number) => {
        setPdfError(null);
        try {
            await openPdfAtPage(effectiveTenantId, casSha256, page);
        } catch {
            setPdfError(t('b2b_faenas.err_open_pdf'));
        }
    };

    const hasEnamiActivity = Boolean(
        padron?.enrolled ||
            uploadedDocs.length > 0 ||
            padron?.padronNumber?.trim() ||
            enamiDigests.length > 0
    );
    const expiryIso = padron?.expiryDate ? padron.expiryDate.slice(0, 10) : null;
    const expiryChilean = formatIsoToChileanDate(expiryIso);
    const issueChilean = formatIsoToChileanDate(padron?.issueDate);
    const expiryExpired = isIsoDateExpired(expiryIso);
    const daysToExpiry = computeDaysUntilIso(expiryIso);
    const expirySoon = daysToExpiry !== null && daysToExpiry >= 0 && daysToExpiry <= 30;

    const authorizedMonthlyTms =
        typeof padron?.authorizedMonthlyTms === 'number' &&
        Number.isFinite(padron.authorizedMonthlyTms)
            ? padron.authorizedMonthlyTms
            : null;
    const p7TotalTms =
        typeof project.buyersSummary?.totalMonthlyTms === 'number' &&
        Number.isFinite(project.buyersSummary.totalMonthlyTms)
            ? project.buyersSummary.totalMonthlyTms
            : typeof project.offtakeSummary?.totalMonthlyTms === 'number' &&
                Number.isFinite(project.offtakeSummary.totalMonthlyTms)
              ? project.offtakeSummary.totalMonthlyTms
              : null;
    const sernaTpm =
        project.instrumentDigest?.authorizedMonthlyTpm ??
        project.sernageomin?.authorizedMonthlyTpm ??
        null;

    const combinedQuotaTms =
        authorizedMonthlyTms !== null && p7TotalTms !== null
            ? authorizedMonthlyTms + p7TotalTms
            : null;
    const quotaExceedsTpm =
        authorizedMonthlyTms !== null &&
        typeof sernaTpm === 'number' &&
        sernaTpm > 0 &&
        authorizedMonthlyTms > sernaTpm;
    const combinedQuotaExceedsTpm =
        combinedQuotaTms !== null &&
        typeof sernaTpm === 'number' &&
        sernaTpm > 0 &&
        combinedQuotaTms > sernaTpm;

    const modalityLabel = useMemo(() => {
        const mod = padron?.modality || 'NONE';
        if (mod === 'TARIFA_ENAMI_SONAMI') return t('b2b_faenas.enami_mod_tarifa');
        if (mod === 'CONTRATO_ESCRITO') return t('b2b_faenas.enami_mod_contrato');
        if (mod === 'MAQUILA') return t('b2b_faenas.enami_mod_maquila');
        return null;
    }, [padron?.modality, t]);

    const crossChecks = useMemo<EnamiCrossCheckItem[]>(() => {
        const readinessMap = new Map((readiness?.items || []).map((item) => [item.key, item]));

        const cdvReadiness = readinessMap.get('CDV_UNDER_90D');
        const hasTenure = tenures.length > 0;
        const cdvResults = tenures.map((ten) => evaluateCdvFreshness(ten.cdvIssueDate));
        const allCdvValid =
            hasTenure &&
            cdvResults.every((r) => r.level !== 'MISSING' && r.level !== 'OBSOLETE_90D');
        const maxAge = cdvResults.reduce<number | null>(
            (acc, r) => (r.ageDays !== null ? Math.max(acc ?? 0, r.ageDays) : acc),
            null
        );
        const cdvOk = cdvReadiness ? cdvReadiness.ready : allCdvValid;
        const cdvDetail = cdvReadiness?.detail
            ? formatIsoDatesInTextToChilean(cdvReadiness.detail)
            : !hasTenure
              ? t('b2b_faenas.enami_chk_cdv_missing')
              : maxAge === null
                ? t('b2b_faenas.enami_chk_cdv_nodate')
                : maxAge > 90
                  ? t('b2b_faenas.enami_chk_cdv_old', { days: maxAge })
                  : t('b2b_faenas.enami_chk_cdv_ok', { days: maxAge });

        const tgrReadiness = readinessMap.get('TGR_PATENT_2Y');
        const paidYearSet = new Set<number>();
        for (const ten of tenures) {
            for (const y of ten.tgrPatentPaidYears || []) {
                const n = Math.floor(Number(y));
                if (Number.isInteger(n) && n >= 2000 && n <= 2100) paidYearSet.add(n);
            }
            if (typeof ten.tgrReceiptPaidYear === 'number') {
                const n = Math.floor(Number(ten.tgrReceiptPaidYear));
                if (Number.isInteger(n) && n >= 2000 && n <= 2100) paidYearSet.add(n);
            }
        }
        // Alineado con calendario tributario Art. 142-149 Código de Minería (ventana ene-feb: requiredYear = Y - 1)
        const tgrEval = evaluateTgrPatentClientStatus(Array.from(paidYearSet));
        const requiredYears = [tgrEval.requiredYear - 1, tgrEval.requiredYear];
        const localTgr2yOk =
            tgrEval.status === 'VALID' &&
            requiredYears.every((y) => paidYearSet.has(y));
        const tgrOk = tgrReadiness ? tgrReadiness.ready : localTgr2yOk;
        const tgrDetail = tgrReadiness?.detail
            ? formatIsoDatesInTextToChilean(tgrReadiness.detail)
            : localTgr2yOk
              ? t('b2b_faenas.enami_chk_tgr_ok', { years: requiredYears.join(', ') })
              : t('b2b_faenas.enami_chk_tgr_missing', { years: requiredYears.join(', ') });

        const thirdReadiness = readinessMap.get('THIRD_PARTY_CONTRACT');
        const isOwn =
            Boolean(project.ownershipSummary?.isOwn) &&
            tenures.every((ten) => ten.exploitationTitleType === 'OWNED');
        let thirdOk = true;
        let thirdDetail = t('b2b_faenas.enami_chk_third_own');
        if (!isOwn) {
            const tpTenures = tenures.filter(
                (ten) => ten.exploitationTitleType !== 'OWNED' || Boolean(ten.thirdPartyContract)
            );
            if (tpTenures.length === 0) {
                thirdOk = false;
                thirdDetail = t('b2b_faenas.enami_chk_third_missing');
            } else {
                const issues: string[] = [];
                for (const ten of tpTenures) {
                    const tp = ten.thirdPartyContract;
                    if (!tp) {
                        issues.push(t('b2b_faenas.enami_chk_third_missing'));
                        continue;
                    }
                    if (!tp.isIndefinite) {
                        const endMs = tp.endDate
                            ? Date.parse(`${tp.endDate.slice(0, 10)}T23:59:59.999Z`)
                            : NaN;
                        if (!Number.isFinite(endMs) || endMs < Date.now()) {
                            issues.push(t('b2b_faenas.enami_chk_third_expired'));
                        } else if (tp.startDate) {
                            const startMs = Date.parse(
                                `${tp.startDate.slice(0, 10)}T00:00:00.000Z`
                            );
                            const spanDays = (endMs - startMs) / (24 * 60 * 60 * 1000);
                            if (Number.isFinite(spanDays) && spanDays < 365) {
                                issues.push(t('b2b_faenas.enami_chk_third_under_1y'));
                            }
                        }
                    }
                    if (tp.hasCommercialFacultyEnami !== true) {
                        issues.push(t('b2b_faenas.enami_chk_third_no_faculty'));
                    }
                }
                if (issues.length > 0) {
                    thirdOk = false;
                    thirdDetail = issues[0];
                } else if (thirdReadiness && !thirdReadiness.ready) {
                    thirdOk = false;
                    thirdDetail = formatIsoDatesInTextToChilean(thirdReadiness.detail);
                } else {
                    thirdOk = true;
                    thirdDetail = t('b2b_faenas.enami_chk_third_ok');
                }
            }
        }

        const instReadiness = readinessMap.get('SERNAGEOMIN_RESOLUTION');
        const effectivePermitExp =
            project.instrumentDigest?.expiryDate || project.sernageomin?.expiryDate || null;
        const permitExpired = isIsoDateExpired(effectivePermitExp);
        const isDesign = project.regulatoryStage === 'DESIGN_NO_EXPLOITATION';
        const instValid =
            !isDesign && !permitExpired && (instReadiness ? instReadiness.ready : true);
        const p4Ok = instValid && !quotaExceedsTpm && !combinedQuotaExceedsTpm;
        const p4Detail = isDesign
            ? t('b2b_faenas.enami_chk_inst_design')
            : permitExpired
              ? t('b2b_faenas.enami_chk_inst_expired', {
                    date: formatIsoToChileanDate(effectivePermitExp) || '—',
                })
              : combinedQuotaExceedsTpm && combinedQuotaTms !== null && sernaTpm !== null
                ? t('b2b_faenas.combined_quota_exceeds_banner', {
                      combined: formatNum(combinedQuotaTms),
                      unit: t('b2b_faenas.unit_tms_month'),
                      tpm: formatNum(sernaTpm),
                      tpmUnit: t('b2b_faenas.unit_t_month'),
                      defaultValue: `Cuota sumada (${formatNum(combinedQuotaTms)} ${t('b2b_faenas.unit_tms_month')}) supera capacidad autorizada (${formatNum(sernaTpm)} ${t('b2b_faenas.unit_t_month')})`,
                  })
                : quotaExceedsTpm
                  ? t('b2b_faenas.enami_chk_quota_exceeds', {
                        enami: authorizedMonthlyTms !== null ? formatNum(authorizedMonthlyTms) : '',
                        tpm: sernaTpm !== null ? formatNum(sernaTpm) : '',
                    })
                  : t('b2b_faenas.enami_chk_inst_ok', {
                        tpm: sernaTpm
                            ? `${formatNum(sernaTpm)} ${t('b2b_faenas.unit_t_month')}`
                            : t('b2b_faenas.status_ok_short'),
                    });

        const kycReadiness = readinessMap.get('CORPORATE_POWERS_KYC1');
        const corpAge = computeAgeDays(padron?.corporateGoodStandingDate);
        const powersExpired = isIsoDateExpired(padron?.legalRepPowersExpiryDate);
        const hasCertDoc = uploadedDocs.some((d) => d.category === 'ENAMI_CERTIFICATE');
        const corpValidLocally =
            (corpAge !== null && corpAge <= 90 && !powersExpired) ||
            (hasCertDoc && !powersExpired && corpAge === null);
        const powersOk = corpValidLocally || Boolean(kycReadiness?.ready);
        let powersDetail = '';
        if (corpAge !== null && corpAge > 90) {
            powersDetail = t('b2b_faenas.enami_chk_corp_old', { days: corpAge });
        } else if (powersExpired) {
            powersDetail = t('b2b_faenas.enami_chk_powers_expired');
        } else if (corpAge !== null) {
            powersDetail = t('b2b_faenas.enami_chk_corp_ok', { days: corpAge });
        } else if (kycReadiness) {
            powersDetail = formatIsoDatesInTextToChilean(kycReadiness.detail);
        } else {
            powersDetail = t('b2b_faenas.enami_chk_corp_missing');
        }

        return [
            {
                id: 'CDV_90D',
                title: t('b2b_faenas.enami_rule_cdv'),
                detail: cdvDetail,
                ok: cdvOk,
                targetTab: 'DOMINIO',
                actionLabel: t('b2b_faenas.enami_go_dominio'),
            },
            {
                id: 'TGR_2Y',
                title: t('b2b_faenas.enami_rule_tgr'),
                detail: tgrDetail,
                ok: tgrOk,
                targetTab: 'PATENTE',
                actionLabel: t('b2b_faenas.enami_go_patente'),
            },
            {
                id: 'THIRD_1Y',
                title: t('b2b_faenas.enami_rule_third'),
                detail: thirdDetail,
                ok: thirdOk,
                targetTab: 'TIPO_USO',
                actionLabel: t('b2b_faenas.enami_go_tipo_uso'),
            },
            {
                id: 'SERN_TPM',
                title: t('b2b_faenas.enami_rule_inst'),
                detail: p4Detail,
                ok: p4Ok,
                targetTab: 'INSTRUMENTO',
                actionLabel: t('b2b_faenas.enami_go_instrumento'),
            },
            {
                id: 'CORP_90D',
                title: t('b2b_faenas.enami_rule_corp'),
                detail: powersDetail,
                ok: powersOk,
                uploadCategory: 'ENAMI_CERTIFICATE',
                actionLabel: t('b2b_faenas.enami_upload_cert_btn'),
            },
        ];
    }, [
        readiness,
        tenures,
        project,
        quotaExceedsTpm,
        combinedQuotaExceedsTpm,
        combinedQuotaTms,
        authorizedMonthlyTms,
        sernaTpm,
        padron,
        uploadedDocs,
        t,
    ]);

    const readyCheckCount = crossChecks.filter((c) => c.ok).length;
    const docsByCategory = useMemo(() => {
        const map = new Map<EnamiPadronDocumentCategory, UploadedEnamiDocItem[]>();
        for (const opt of ENAMI_UPLOAD_OPTIONS) {
            map.set(opt.category, []);
        }
        for (const doc of uploadedDocs) {
            const list = map.get(doc.category);
            if (list) list.push(doc);
        }
        return map;
    }, [uploadedDocs]);

    const coveredDocCount = ENAMI_UPLOAD_OPTIONS.filter(
        (opt) => (docsByCategory.get(opt.category)?.length ?? 0) > 0
    ).length;
    const docsCompletenessPct = Math.round((coveredDocCount / ENAMI_UPLOAD_OPTIONS.length) * 100);
    const plantQuotas = padron?.plantQuotas || [];
    const undeclaredFallback = t('b2b_faenas.sites_empty');

    const exceptionLineParts: string[] = [];
    if (expiryExpired) {
        exceptionLineParts.push(
            t('b2b_faenas.enami_expired_banner', { date: expiryChilean || '—' })
        );
    }
    if (combinedQuotaExceedsTpm && combinedQuotaTms !== null && sernaTpm !== null) {
        exceptionLineParts.push(
            t('b2b_faenas.combined_quota_exceeds_banner', {
                combined: formatNum(combinedQuotaTms),
                unit: t('b2b_faenas.unit_tms_month'),
                tpm: formatNum(sernaTpm),
                tpmUnit: t('b2b_faenas.unit_t_month'),
                defaultValue: `Cuota sumada (${formatNum(combinedQuotaTms)} ${t('b2b_faenas.unit_tms_month')}) supera capacidad autorizada (${formatNum(sernaTpm)} ${t('b2b_faenas.unit_t_month')})`,
            })
        );
    } else if (quotaExceedsTpm) {
        exceptionLineParts.push(
            t('b2b_faenas.enami_quota_banner', {
                enami: authorizedMonthlyTms !== null ? formatNum(authorizedMonthlyTms) : '',
                tpm: sernaTpm !== null ? formatNum(sernaTpm) : '',
            })
        );
    }
    const singleExceptionLine =
        exceptionLineParts.length > 0 ? exceptionLineParts.join(' · ') : null;

    const mergedIssues = useMemo(
        () => mergeAndFormatPillarIssues(findings, alerts),
        [findings, alerts]
    );

    const jobPct =
        pdfJobProgress && pdfJobProgress.pagesTotal > 0
            ? Math.min(100, Math.round((pdfJobProgress.pagesDigested / pdfJobProgress.pagesTotal) * 100))
            : 0;
    const jobHasFailed = Boolean(pdfJobProgress && pdfJobProgress.pagesFailed > 0);

    const padronNumberValue =
        [padron?.padronNumber?.trim(), padron?.kairosRef?.trim()].filter(Boolean).join(' · ') ||
        null;
    const validityValue = expiryChilean
        ? issueChilean
            ? `${issueChilean} ➔ ${expiryChilean}`
            : expiryChilean
        : issueChilean || null;
    const plantsValue =
        padron?.enabledPlants && padron.enabledPlants.length > 0
            ? padron.enabledPlants.join(', ')
            : null;
    const mineralsValue =
        padron?.authorizedMinerals && padron.authorizedMinerals.length > 0
            ? padron.authorizedMinerals.join(', ')
            : null;
    const corpCertsValue =
        [
            padron?.corporateGoodStandingDate
                ? `${t('b2b_faenas.enami_corp_soc_prefix')} ${formatIsoToChileanDate(padron.corporateGoodStandingDate)}`
                : null,
            padron?.legalRepPowersExpiryDate
                ? `${t('b2b_faenas.enami_corp_pod_prefix')} ${formatIsoToChileanDate(padron.legalRepPowersExpiryDate)}`
                : null,
            padron?.coordsCertPre1983Attached ? t('b2b_faenas.enami_coords_1983_yes') : null,
        ]
            .filter(Boolean)
            .join(' · ') || null;

    const renderPageRefButton = (docSha: string, page: number) => (
        <button
            type="button"
            onClick={() => void handleOpenDoc(docSha, page)}
            title={t('b2b_faenas.open_pdf_page_aria', { page })}
            aria-label={t('b2b_faenas.open_pdf_page_aria', { page })}
            className="min-h-[48px] px-fib-8 bg-transparent border-0 outline-none font-mono text-data-dense tabular-nums text-[#0F172A] dark:text-[#F3F4F6] hover:text-[#C68346] dark:hover:text-[#00AEEF] inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors shrink-0"
        >
            <span className="material-symbols-outlined text-[18px] text-[#00AEEF]">open_in_new</span>
            <span>{t('b2b_faenas.page_ref_short', { page })}</span>
        </button>
    );

    return (
        <div className="flex flex-col lg:flex-row min-h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
            <input
                ref={fileInputRef}
                type="file"
                accept="application/pdf,.pdf"
                onChange={handleFileChange}
                className="hidden"
            />

            {/* 61.8% COLUMNA PRINCIPAL: PADRÓN ENAMI (solo datos reales) + TABLA ÚNICA 4 SLOTS + HECHOS */}
            <div className="w-full lg:w-[61.8%] min-w-0 px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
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
                        className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8 text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6]"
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

                {/* Bloque A: Estado Padrón Minero ENAMI (oculta filas vacías hasta que exista padrón) */}
                {!hasEnamiActivity ? (
                    <FaenaEmptyPillarState
                        message={t('core_common.pending_record', '[Pendiente de registro]')}
                        readOnly
                    />
                ) : (
                    <>
                        <section className="space-y-fib-8">
                            <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                                <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                    {t('b2b_faenas.enami_sec_padron')}
                                </h2>
                                <span className="font-mono text-data-dense uppercase tabular-nums text-[#475569] dark:text-[#94A3B8]">
                                    {expiryExpired
                                        ? t('b2b_faenas.enami_status_expired')
                                        : expirySoon
                                          ? t('b2b_faenas.enami_status_expiring', {
                                                days: daysToExpiry,
                                            })
                                          : t('b2b_faenas.enami_status_active')}
                                </span>
                            </header>

                            <div>
                                {padronNumberValue && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_padron_number')}
                                        value={padronNumberValue}
                                        copyable={Boolean(padron?.padronNumber?.trim())}
                                    />
                                )}
                                {validityValue && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_validity')}
                                        value={validityValue}
                                        exception={
                                            expiryExpired
                                                ? 'critical'
                                                : expirySoon
                                                  ? 'attention'
                                                  : null
                                        }
                                    />
                                )}
                                {authorizedMonthlyTms !== null && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_monthly_quota')}
                                        value={`${formatNum(authorizedMonthlyTms)} ${t('b2b_faenas.unit_tms_month')}`}
                                        exception={quotaExceedsTpm || combinedQuotaExceedsTpm ? 'critical' : null}
                                    />
                                )}
                                {padron?.contractNumber && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_contract_number')}
                                        value={padron.contractNumber}
                                        copyable
                                    />
                                )}
                                {(padron?.effectiveFrom || padron?.effectiveTo) && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_effective_range')}
                                        value={[
                                            padron.effectiveFrom
                                                ? formatIsoToChileanDate(padron.effectiveFrom) ||
                                                  formatIsoDatesInTextToChilean(padron.effectiveFrom)
                                                : null,
                                            padron.effectiveTo
                                                ? formatIsoToChileanDate(padron.effectiveTo) ||
                                                  formatIsoDatesInTextToChilean(padron.effectiveTo)
                                                : null,
                                        ]
                                            .filter(Boolean)
                                            .join(' ➔ ')}
                                    />
                                )}
                                {padron?.renewalRule && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_renewal_rule')}
                                        value={padron.renewalRule}
                                        mono={false}
                                    />
                                )}
                                {padron?.tariffScheduleRef && !hidePrivateEconomicTerms && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_tariff_ref')}
                                        value={padron.tariffScheduleRef}
                                        mono={false}
                                    />
                                )}
                                {modalityLabel && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_modality')}
                                        value={modalityLabel}
                                        mono={false}
                                    />
                                )}
                                {plantsValue && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_plants')}
                                        value={plantsValue}
                                        mono={false}
                                    />
                                )}
                                {mineralsValue && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_minerals')}
                                        value={mineralsValue}
                                        mono={false}
                                    />
                                )}
                                {corpCertsValue && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_corp_certs')}
                                        value={corpCertsValue}
                                    />
                                )}
                                {padron?.authorizedTransporters &&
                                    padron.authorizedTransporters.length > 0 && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.enami_transporters')}
                                            value={padron.authorizedTransporters.join(', ')}
                                            mono={false}
                                        />
                                    )}
                            </div>
                        </section>

                        {/* Tabla Única Fusionada: 4 Slots Fijos ENAMI (checklist + documentos) */}
                        <section className="space-y-fib-8">
                            <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                    {t('b2b_faenas.enami_docs_checklist_title')}
                                </h3>
                                <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                    {coveredDocCount}/{ENAMI_UPLOAD_OPTIONS.length}
                                </span>
                            </header>
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                                {ENAMI_UPLOAD_OPTIONS.map((opt) => {
                                    const slotDocs = docsByCategory.get(opt.category) || [];
                                    const hasDoc = slotDocs.length > 0;
                                    return (
                                        <div
                                            key={opt.category}
                                            className={cn(
                                                'pl-fib-13 py-fib-13 border-l-[3px] space-y-fib-8',
                                                hasDoc ? 'border-l-[#00AEEF]' : 'border-l-transparent'
                                            )}
                                        >
                                            <div className="flex items-center justify-between gap-fib-8">
                                                <div className="flex items-center gap-fib-8 min-w-0">
                                                    <span
                                                        aria-hidden="true"
                                                        className={cn(
                                                            'material-symbols-outlined text-[18px] shrink-0',
                                                            hasDoc
                                                                ? 'text-[#00AEEF]'
                                                                : 'text-[#64748B] dark:text-[#5A6072]'
                                                        )}
                                                    >
                                                        {hasDoc ? 'check' : 'remove'}
                                                    </span>
                                                    <span className="font-mono text-data-dense font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                                        {t(opt.labelKey)}
                                                    </span>
                                                </div>
                                                {!readOnly && onUploadEnamiPdf && (
                                                    <button
                                                        type="button"
                                                        disabled={isBusy}
                                                        onClick={() => handleTriggerUpload(opt.category)}
                                                        title={t('b2b_faenas.enami_upload_btn_aria')}
                                                        aria-label={`${t('b2b_faenas.enami_upload_btn_aria')}: ${t(opt.labelKey)}`}
                                                        className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                                    >
                                                        <span className="material-symbols-outlined text-[20px]">
                                                            upload_file
                                                        </span>
                                                    </button>
                                                )}
                                            </div>
                                            {slotDocs.length > 0 && (
                                                <div className="pl-[26px] space-y-[4px]">
                                                    {slotDocs.map((doc) => (
                                                        <div
                                                            key={doc.key}
                                                            className="flex items-center justify-between gap-fib-8"
                                                        >
                                                            <div className="min-w-0">
                                                                <div className="text-body-main font-mono text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                                                    {doc.fileName}
                                                                </div>
                                                                {doc.uploadedIso && (
                                                                    <div className="font-mono text-data-dense tabular-nums text-[#64748B] dark:text-[#5A6072]">
                                                                        {formatIsoToChileanDate(doc.uploadedIso) ||
                                                                            formatIsoDatesInTextToChilean(doc.uploadedIso)}
                                                                    </div>
                                                                )}
                                                            </div>
                                                            <button
                                                                type="button"
                                                                onClick={() =>
                                                                    void handleOpenDoc(doc.casSha256, 1)
                                                                }
                                                                title={t('b2b_faenas.btn_open_pdf')}
                                                                aria-label={`${t('b2b_faenas.btn_open_pdf')}: ${doc.fileName}`}
                                                                className={cn(FLAT_ICON_BTN, 'text-[#00AEEF]')}
                                                            >
                                                                <span className="material-symbols-outlined text-[22px]">
                                                                    picture_as_pdf
                                                                </span>
                                                            </button>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </section>

                        {/* Cuotas por Planta / Poder (si existen) */}
                        {plantQuotas.length > 0 && (
                            <section className="space-y-fib-8">
                                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                    <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_faenas.enami_sec_plant_quotas')}
                                    </h3>
                                    <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                        {plantQuotas.length}
                                    </span>
                                </header>
                                <div className="overflow-x-auto">
                                    <table className="w-full text-left border-collapse">
                                        <thead>
                                            <tr className="border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                                <th className="py-fib-8 pr-fib-13">
                                                    {t('b2b_faenas.enami_col_plant')}
                                                </th>
                                                <th className="py-fib-8 pr-fib-13">
                                                    {t('b2b_faenas.enami_col_power')}
                                                </th>
                                                <th className="py-fib-8 pr-fib-13">
                                                    {t('b2b_faenas.enami_col_mineral')}
                                                </th>
                                                <th className="py-fib-8 text-right">
                                                    {t('b2b_faenas.enami_col_quota')}
                                                </th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                                            {plantQuotas.map((pq, idx) => (
                                                <tr key={`${pq.plantName}_${idx}`}>
                                                    <td className="py-fib-13 pr-fib-13 text-body-main font-medium text-[#0F172A] dark:text-[#F3F4F6]">
                                                        {pq.plantName}
                                                    </td>
                                                    <td className="py-fib-13 pr-fib-13 text-body-main text-[#475569] dark:text-[#94A3B8]">
                                                        {pq.buyerPower || '—'}
                                                    </td>
                                                    <td className="py-fib-13 pr-fib-13 text-body-main text-[#475569] dark:text-[#94A3B8]">
                                                        {pq.mineralType || '—'}
                                                    </td>
                                                    <td className="py-fib-13 text-right font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6] whitespace-nowrap">
                                                        {typeof pq.monthlyTms === 'number'
                                                            ? `${formatNum(pq.monthlyTms)} ${t('b2b_faenas.unit_tms_month')}`
                                                            : '—'}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </section>
                        )}

                        {/* Hechos Críticos de Contratos/Documentos ENAMI */}
                        {visibleFacts.length > 0 && (
                            <section className="space-y-fib-8">
                                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                    <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_faenas.sec_dynamic_facts')}
                                    </h3>
                                    <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                        {visibleFacts.length}
                                    </span>
                                </header>
                                <div>
                                    {visibleFacts.map((fact, idx) => (
                                        <FaenaSpecRow
                                            key={fact.factId || `${fact.docSha}_${idx}`}
                                            label={`${fact.section} · ${fact.label}`}
                                            value={formatIsoDatesInTextToChilean(
                                                `${fact.editedValue || fact.value}${fact.unit ? ` ${fact.unit}` : ''}`
                                            )}
                                            fallback={undeclaredFallback}
                                            exception={
                                                fact.severity === 'CRITICAL'
                                                    ? 'critical'
                                                    : fact.severity === 'ATTENTION'
                                                      ? 'attention'
                                                      : null
                                            }
                                            action={renderPageRefButton(fact.docSha, fact.sourcePage)}
                                        />
                                    ))}
                                </div>
                            </section>
                        )}

                        {/* Hitos y Vencimientos ENAMI */}
                        {deadlines.length > 0 && (
                            <section className="space-y-fib-8">
                                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_faenas.sec_deadlines')}
                                    </h3>
                                </header>
                                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    {deadlines.map((dl, idx) => {
                                        const days = computeDaysUntilIso(dl.dueDate);
                                        const alert = days !== null && days <= 30;
                                        return (
                                            <div
                                                key={dl.deadlineId || `${dl.docSha}_dl_${idx}`}
                                                className={cn(
                                                    'pl-fib-13 py-fib-13 border-l-[3px] flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8',
                                                    alert ? 'border-l-[#C68346]' : 'border-l-transparent'
                                                )}
                                            >
                                                <div className="min-w-0 space-y-[2px]">
                                                    <div className="text-body-main font-sans text-[#0F172A] dark:text-[#F3F4F6]">
                                                        {dl.label}
                                                    </div>
                                                    {dl.consequence && (
                                                        <div className="text-data-dense font-mono text-[#475569] dark:text-[#94A3B8]">
                                                            {dl.consequence}
                                                        </div>
                                                    )}
                                                </div>
                                                <div className="flex items-center gap-fib-13 shrink-0">
                                                    <span
                                                        className={cn(
                                                            'font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6]',
                                                            alert && 'font-bold'
                                                        )}
                                                    >
                                                        {formatIsoToChileanDate(dl.dueDate) ||
                                                            formatIsoDatesInTextToChilean(dl.dueDate)}
                                                    </span>
                                                    {renderPageRefButton(dl.docSha, dl.sourcePage)}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            </section>
                        )}
                    </>
                )}
            </div>

            {/* 38.2% PANEL DERECHO: DOCUMENTO FUENTE + SELECTOR + PROGRESO + HALLAZGOS + VALIDACIÓN CRUZADA */}
            <aside className="w-full lg:w-[38.2%] min-w-0 border-t lg:border-t-0 lg:border-l border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                <section className="space-y-fib-13">
                    <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                        <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {t('b2b_faenas.sec_instrument_pdf', 'DOCUMENTO FUENTE')}
                        </h2>
                        <div className="flex items-center gap-[4px] shrink-0">
                            {primaryDoc && (
                                <button
                                    type="button"
                                    onClick={() => void handleOpenDoc(primaryDoc.casSha256, 1)}
                                    title={t('b2b_faenas.btn_open_pdf')}
                                    aria-label={t('b2b_faenas.btn_open_pdf')}
                                    className={cn(FLAT_ICON_BTN, 'text-[#00AEEF]')}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        picture_as_pdf
                                    </span>
                                </button>
                            )}
                            {!readOnly && onUploadEnamiPdf && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => handleTriggerUpload(selectedUploadCategory)}
                                    title={t('b2b_faenas.enami_upload_btn_aria')}
                                    aria-label={t('b2b_faenas.enami_upload_btn_aria')}
                                    className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        upload_file
                                    </span>
                                </button>
                            )}
                            {!readOnly && onReprocess && uploadedDocs.length > 0 && (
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

                    {!readOnly && onUploadEnamiPdf && (
                        <select
                            value={selectedUploadCategory}
                            onChange={(e) =>
                                setSelectedUploadCategory(e.target.value as EnamiPadronDocumentCategory)
                            }
                            aria-label={t('b2b_faenas.enami_upload_category_aria')}
                            disabled={isBusy}
                            autoComplete="off"
                            className="w-full min-h-[48px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] focus:outline-none px-fib-13 py-fib-8 font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none cursor-pointer disabled:opacity-40"
                        >
                            {ENAMI_UPLOAD_OPTIONS.map((opt) => (
                                <option key={opt.category} value={opt.category}>
                                    {t(opt.labelKey)}
                                </option>
                            ))}
                        </select>
                    )}

                    {optimizationLine && (
                        <div className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                            {optimizationLine}
                        </div>
                    )}

                    {isBusy ? (
                        <M3LinearProgress
                            indeterminate
                            ariaLabel={t('b2b_faenas.enami_docs_checklist_title')}
                        />
                    ) : (
                        <M3LinearProgress
                            value={docsCompletenessPct}
                            ariaLabel={t('b2b_faenas.enami_docs_checklist_title')}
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
                                        {issue.sourcePage !== null &&
                                            primaryDoc &&
                                            renderPageRefButton(primaryDoc.casSha256, issue.sourcePage)}
                                    </div>
                                );
                            })}
                        </div>
                    </section>
                )}

                <section className="space-y-fib-8">
                    <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                        <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                            {t('b2b_faenas.enami_sec_crosscheck')}
                        </h3>
                        <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6] shrink-0">
                            {readyCheckCount}/{crossChecks.length}
                        </span>
                    </header>

                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                        {crossChecks.map((item) => (
                            <div
                                key={item.id}
                                className={cn(
                                    'pl-fib-13 py-fib-13 border-l-[3px] flex items-start justify-between gap-fib-8',
                                    item.ok ? 'border-l-transparent' : 'border-l-[#C68346]'
                                )}
                            >
                                <div className="flex items-start gap-fib-8 min-w-0">
                                    {!item.ok ? (
                                        <span
                                            aria-hidden="true"
                                            className="material-symbols-outlined text-[20px] shrink-0 mt-[2px] text-[#C68346]"
                                        >
                                            warning
                                        </span>
                                    ) : (
                                        <span
                                            aria-hidden="true"
                                            className="material-symbols-outlined text-[20px] shrink-0 mt-[2px] text-[#475569] dark:text-[#94A3B8]"
                                        >
                                            check
                                        </span>
                                    )}
                                    <div className="min-w-0 space-y-[4px]">
                                        <div className="font-mono text-data-dense font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                            {item.title}
                                        </div>
                                        <p className="font-sans text-body-main text-[#475569] dark:text-[#94A3B8] leading-snug">
                                            {item.detail}
                                        </p>
                                    </div>
                                </div>

                                {!item.ok && item.targetTab && navigateFn && (
                                    <button
                                        type="button"
                                        onClick={() => navigateFn(item.targetTab!)}
                                        title={item.actionLabel}
                                        aria-label={item.actionLabel}
                                        className={FLAT_ICON_BTN}
                                    >
                                        <span className="material-symbols-outlined text-[22px] text-[#C68346]">
                                            arrow_forward
                                        </span>
                                    </button>
                                )}

                                {!item.ok && item.uploadCategory && !readOnly && onUploadEnamiPdf && (
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => handleTriggerUpload(item.uploadCategory!)}
                                        title={item.actionLabel}
                                        aria-label={item.actionLabel}
                                        className={FLAT_ICON_BTN}
                                    >
                                        <span className="material-symbols-outlined text-[22px] text-[#C68346]">
                                            upload_file
                                        </span>
                                    </button>
                                )}
                            </div>
                        ))}
                    </div>
                </section>
            </aside>
        </div>
    );
};

export default FaenaEnamiTab;
