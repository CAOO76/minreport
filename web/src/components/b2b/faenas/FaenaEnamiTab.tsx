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
    DynamicContractDigest,
    DynamicContractFact,
    DynamicExtractedDeadline,
    EnamiPadronDocumentCategory,
    EnamiReadinessReport,
    MiningProjectProfile,
    MiningTenure,
} from '../../../contracts/mining-projects.contracts';
import {
    computeDaysUntilIso,
    evaluateCdvFreshness,
    formatIsoToChileanDate,
    isIsoDateExpired,
    isPrivateCommercialFact,
    type FaenaTab,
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
    onUploadEnamiPdf?: (
        file: File,
        category: 'ENAMI_PADRON' | 'ENAMI_CONTRACT' | 'ENAMI_CERTIFICATE' | 'ENAMI_ANEXO'
    ) => Promise<void> | void;
    onNavigateTab?: (tab: FaenaTab) => void;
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
    onUploadEnamiPdf,
    onNavigateTab,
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
    const pendingCategoryRef = useRef<EnamiPadronDocumentCategory>('ENAMI_PADRON');
    const [selectedUploadCategory, setSelectedUploadCategory] =
        useState<EnamiPadronDocumentCategory>('ENAMI_PADRON');
    const [pdfError, setPdfError] = useState<string | null>(null);
    const [readiness, setReadiness] = useState<EnamiReadinessReport | null>(null);

    const effectiveTenantId = accountId || project.tenantId;
    const padron = project.enamiPadron;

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
            uploadedAt?: string | number | null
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
                ld.createdAt
            );
        }
        for (const dig of enamiDigests) {
            pushDoc(
                String(dig.documentCategory),
                dig.casSha256,
                dig.originalFilename,
                dig.updatedAt || dig.createdAt
            );
        }
        if (padron?.padronCasSha256) {
            pushDoc('ENAMI_PADRON', padron.padronCasSha256, null, null);
        }

        return Array.from(byKey.values());
    }, [padron, legalDocuments, enamiDigests]);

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
    const sernaTpm =
        project.instrumentDigest?.authorizedMonthlyTpm ??
        project.sernageomin?.authorizedMonthlyTpm ??
        null;
    const quotaExceedsTpm =
        authorizedMonthlyTms !== null &&
        typeof sernaTpm === 'number' &&
        sernaTpm > 0 &&
        authorizedMonthlyTms > sernaTpm;

    const modalityLabel = useMemo(() => {
        const mod = padron?.modality || 'NONE';
        if (mod === 'TARIFA_ENAMI_SONAMI') return t('b2b_faenas.enami_mod_tarifa');
        if (mod === 'CONTRATO_ESCRITO') return t('b2b_faenas.enami_mod_contrato');
        if (mod === 'MAQUILA') return t('b2b_faenas.enami_mod_maquila');
        return null;
    }, [padron?.modality, t]);

    const categoryLabel = (cat: EnamiPadronDocumentCategory): string => {
        const found = ENAMI_UPLOAD_OPTIONS.find((o) => o.category === cat);
        return found ? t(found.labelKey) : cat;
    };

    const crossChecks = useMemo<EnamiCrossCheckItem[]>(() => {
        const readinessMap = new Map((readiness?.items || []).map((item) => [item.key, item]));

        // 1. CDV <= 90 días (P1)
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
            ? cdvReadiness.detail
            : !hasTenure
              ? t('b2b_faenas.enami_chk_cdv_missing')
              : maxAge === null
                ? t('b2b_faenas.enami_chk_cdv_nodate')
                : maxAge > 90
                  ? t('b2b_faenas.enami_chk_cdv_old', { days: maxAge })
                  : t('b2b_faenas.enami_chk_cdv_ok', { days: maxAge });

        // 2. Patentes TGR últimos 2 años (P2)
        const tgrReadiness = readinessMap.get('TGR_PATENT_2Y');
        const nowYear = new Date().getUTCFullYear();
        const requiredYears = [nowYear - 1, nowYear];
        const paidYearSet = new Set<number>();
        for (const ten of tenures) {
            for (const y of ten.tgrPatentPaidYears || []) {
                paidYearSet.add(Number(y));
            }
            if (typeof ten.tgrReceiptPaidYear === 'number') {
                paidYearSet.add(ten.tgrReceiptPaidYear);
            }
        }
        const localTgr2yOk = requiredYears.every((y) => paidYearSet.has(y));
        const tgrOk = tgrReadiness ? tgrReadiness.ready : localTgr2yOk;
        const tgrDetail = tgrReadiness?.detail
            ? tgrReadiness.detail
            : localTgr2yOk
              ? t('b2b_faenas.enami_chk_tgr_ok', { years: requiredYears.join(', ') })
              : t('b2b_faenas.enami_chk_tgr_missing', { years: requiredYears.join(', ') });

        // 3. Título Tercero >= 1 año + Facultad ENAMI (P3)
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
                    thirdDetail = thirdReadiness.detail;
                } else {
                    thirdOk = true;
                    thirdDetail = t('b2b_faenas.enami_chk_third_ok');
                }
            }
        }

        // 4. PEC / DM Vigente y Cuota <= TPM (P4)
        const instReadiness = readinessMap.get('SERNAGEOMIN_RESOLUTION');
        const effectivePermitExp =
            project.instrumentDigest?.expiryDate || project.sernageomin?.expiryDate || null;
        const permitExpired = isIsoDateExpired(effectivePermitExp);
        const isDesign = project.regulatoryStage === 'DESIGN_NO_EXPLOITATION';
        const instValid =
            !isDesign && !permitExpired && (instReadiness ? instReadiness.ready : true);
        const p4Ok = instValid && !quotaExceedsTpm;
        const p4Detail = isDesign
            ? t('b2b_faenas.enami_chk_inst_design')
            : permitExpired
              ? t('b2b_faenas.enami_chk_inst_expired', {
                    date: formatIsoToChileanDate(effectivePermitExp) || '—',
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

        // 5. Vigencia Sociedad / Poderes <= 90d (P6 / KYC1)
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
            powersDetail = kycReadiness.detail;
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
        authorizedMonthlyTms,
        sernaTpm,
        padron,
        uploadedDocs,
        t,
    ]);

    const readyCheckCount = crossChecks.filter((c) => c.ok).length;
    const presentDocCategories = useMemo(
        () => new Set<EnamiPadronDocumentCategory>(uploadedDocs.map((d) => d.category)),
        [uploadedDocs]
    );
    const coveredDocCount = ENAMI_UPLOAD_OPTIONS.filter((opt) =>
        presentDocCategories.has(opt.category)
    ).length;
    const plantQuotas = padron?.plantQuotas || [];
    const undeclaredFallback = t('b2b_faenas.sites_empty');

    const compactUploadControls = !readOnly && onUploadEnamiPdf && (
        <div className="flex items-center gap-fib-8 min-w-0">
            <select
                value={selectedUploadCategory}
                onChange={(e) =>
                    setSelectedUploadCategory(e.target.value as EnamiPadronDocumentCategory)
                }
                aria-label={t('b2b_faenas.enami_upload_category_aria')}
                disabled={uploading}
                autoComplete="off"
                className="min-h-[48px] max-w-[260px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] focus:outline-none px-fib-13 py-fib-8 font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none cursor-pointer disabled:opacity-40"
            >
                {ENAMI_UPLOAD_OPTIONS.map((opt) => (
                    <option key={opt.category} value={opt.category}>
                        {t(opt.labelKey)}
                    </option>
                ))}
            </select>
            <button
                type="button"
                disabled={uploading}
                onClick={() => handleTriggerUpload(selectedUploadCategory)}
                title={t('b2b_faenas.enami_upload_btn_aria')}
                aria-label={t('b2b_faenas.enami_upload_btn_aria')}
                className={FLAT_ICON_BTN}
            >
                <span className="material-symbols-outlined text-[24px] text-[#C68346]">
                    upload_file
                </span>
            </button>
        </div>
    );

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
        <div className="flex flex-col lg:flex-row min-h-full bg-[#FFFFFF] dark:bg-[#000000] rounded-none shadow-none">
            <input
                ref={fileInputRef}
                type="file"
                accept="application/pdf,.pdf"
                onChange={handleFileChange}
                className="hidden"
            />

            {/* 61.8% COLUMNA PRINCIPAL: PADRÓN ENAMI + DOCUMENTOS + HECHOS */}
            <div className="w-full lg:w-[61.8%] min-w-0 p-fib-21 lg:p-fib-34 space-y-fib-34">
                {uploading && (
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.reg_digesting')} />
                )}

                {pdfError && (
                    <div className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                        {pdfError}
                    </div>
                )}

                {/* Bloque A: Estado Padrón Minero ENAMI */}
                <section className="space-y-fib-13">
                    <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-13">
                        <div className="flex items-center gap-fib-13 min-w-0">
                            <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                {t('b2b_faenas.enami_sec_padron')}
                            </h2>
                            {hasEnamiActivity && (
                                <span className="font-mono text-data-dense uppercase tabular-nums text-[#475569] dark:text-[#94A3B8]">
                                    {expiryExpired
                                        ? t('b2b_faenas.enami_status_expired')
                                        : expirySoon
                                          ? t('b2b_faenas.enami_status_expiring', {
                                                days: daysToExpiry,
                                            })
                                          : t('b2b_faenas.enami_status_active')}
                                </span>
                            )}
                        </div>
                        {hasEnamiActivity && compactUploadControls}
                    </header>

                    {!hasEnamiActivity ? (
                        <FaenaEmptyPillarState
                            message={t('b2b_faenas.enami_empty_state')}
                            readOnly={true}
                            extraAction={compactUploadControls || undefined}
                        />
                    ) : (
                        <>
                            {(expiryExpired || quotaExceedsTpm) && (
                                <div
                                    role="alert"
                                    className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8 text-body-main font-mono text-[#0F172A] dark:text-[#F3F4F6]"
                                >
                                    <span
                                        aria-hidden="true"
                                        className="material-symbols-outlined text-[20px] shrink-0 text-[#C68346]"
                                    >
                                        warning
                                    </span>
                                    <span>
                                        {expiryExpired
                                            ? t('b2b_faenas.enami_expired_banner', {
                                                  date: expiryChilean || '—',
                                              })
                                            : t('b2b_faenas.enami_quota_banner', {
                                                  enami:
                                                      authorizedMonthlyTms !== null
                                                          ? formatNum(authorizedMonthlyTms)
                                                          : '',
                                                  tpm: sernaTpm !== null ? formatNum(sernaTpm) : '',
                                              })}
                                    </span>
                                </div>
                            )}

                            <div>
                                <FaenaSpecRow
                                    label={t('b2b_faenas.enami_padron_number')}
                                    value={
                                        [padron?.padronNumber?.trim(), padron?.kairosRef?.trim()]
                                            .filter(Boolean)
                                            .join(' · ') || null
                                    }
                                    copyable={Boolean(padron?.padronNumber?.trim())}
                                    fallback={undeclaredFallback}
                                />
                                <FaenaSpecRow
                                    label={t('b2b_faenas.enami_validity')}
                                    value={
                                        expiryChilean
                                            ? issueChilean
                                                ? `${issueChilean} ➔ ${expiryChilean}`
                                                : expiryChilean
                                            : issueChilean || null
                                    }
                                    fallback={undeclaredFallback}
                                    exception={
                                        expiryExpired
                                            ? 'critical'
                                            : expirySoon
                                              ? 'attention'
                                              : null
                                    }
                                />
                                <FaenaSpecRow
                                    label={t('b2b_faenas.enami_monthly_quota')}
                                    value={
                                        authorizedMonthlyTms !== null
                                            ? `${formatNum(authorizedMonthlyTms)} ${t('b2b_faenas.unit_tms_month')}`
                                            : null
                                    }
                                    fallback={undeclaredFallback}
                                    exception={quotaExceedsTpm ? 'critical' : null}
                                />
                                {padron?.contractNumber && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_contract_number')}
                                        value={padron.contractNumber}
                                        copyable
                                        fallback={undeclaredFallback}
                                    />
                                )}
                                {(padron?.effectiveFrom || padron?.effectiveTo) && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_effective_range')}
                                        value={
                                            [
                                                padron.effectiveFrom
                                                    ? formatIsoToChileanDate(padron.effectiveFrom) ||
                                                      padron.effectiveFrom
                                                    : null,
                                                padron.effectiveTo
                                                    ? formatIsoToChileanDate(padron.effectiveTo) ||
                                                      padron.effectiveTo
                                                    : null,
                                            ]
                                                .filter(Boolean)
                                                .join(' ➔ ') || null
                                        }
                                        fallback={undeclaredFallback}
                                    />
                                )}
                                {padron?.renewalRule && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_renewal_rule')}
                                        value={padron.renewalRule}
                                        mono={false}
                                        fallback={undeclaredFallback}
                                    />
                                )}
                                {padron?.tariffScheduleRef && !hidePrivateEconomicTerms && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_tariff_ref')}
                                        value={padron.tariffScheduleRef}
                                        mono={false}
                                        fallback={undeclaredFallback}
                                    />
                                )}
                                <FaenaSpecRow
                                    label={t('b2b_faenas.enami_modality')}
                                    value={modalityLabel}
                                    mono={false}
                                    fallback={undeclaredFallback}
                                />
                                <FaenaSpecRow
                                    label={t('b2b_faenas.enami_plants')}
                                    value={
                                        padron?.enabledPlants && padron.enabledPlants.length > 0
                                            ? padron.enabledPlants.join(', ')
                                            : null
                                    }
                                    mono={false}
                                    fallback={undeclaredFallback}
                                />
                                <FaenaSpecRow
                                    label={t('b2b_faenas.enami_minerals')}
                                    value={
                                        padron?.authorizedMinerals &&
                                        padron.authorizedMinerals.length > 0
                                            ? padron.authorizedMinerals.join(', ')
                                            : null
                                    }
                                    mono={false}
                                    fallback={undeclaredFallback}
                                />
                                {(padron?.corporateGoodStandingDate ||
                                    padron?.legalRepPowersExpiryDate ||
                                    padron?.coordsCertPre1983Attached) && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.enami_corp_certs')}
                                        value={
                                            [
                                                padron.corporateGoodStandingDate
                                                    ? `${t('b2b_faenas.enami_corp_soc_prefix')} ${formatIsoToChileanDate(padron.corporateGoodStandingDate)}`
                                                    : null,
                                                padron.legalRepPowersExpiryDate
                                                    ? `${t('b2b_faenas.enami_corp_pod_prefix')} ${formatIsoToChileanDate(padron.legalRepPowersExpiryDate)}`
                                                    : null,
                                                padron.coordsCertPre1983Attached
                                                    ? t('b2b_faenas.enami_coords_1983_yes')
                                                    : null,
                                            ]
                                                .filter(Boolean)
                                                .join(' · ') || null
                                        }
                                        fallback={undeclaredFallback}
                                    />
                                )}
                                {padron?.authorizedTransporters &&
                                    padron.authorizedTransporters.length > 0 && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.enami_transporters')}
                                            value={padron.authorizedTransporters.join(', ')}
                                            mono={false}
                                            fallback={undeclaredFallback}
                                        />
                                    )}
                            </div>
                        </>
                    )}
                </section>

                {/* Bloque A2: Cuotas por Planta / Poder (si existen) */}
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

                {/* Bloque B0: Cobertura compacta X/4 de documentos conocidos ENAMI */}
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
                            const hasDoc = presentDocCategories.has(opt.category);
                            return (
                                <div
                                    key={opt.category}
                                    className={cn(
                                        'pl-fib-13 py-fib-13 border-l-[3px] flex items-center justify-between gap-fib-8',
                                        hasDoc ? 'border-l-[#00AEEF]' : 'border-l-transparent'
                                    )}
                                >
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
                                        <span className="text-body-main text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                            {t(opt.labelKey)}
                                        </span>
                                    </div>
                                    {!hasDoc && !readOnly && onUploadEnamiPdf && (
                                        <button
                                            type="button"
                                            disabled={uploading}
                                            onClick={() => handleTriggerUpload(opt.category)}
                                            title={t('b2b_faenas.enami_upload_btn_aria')}
                                            aria-label={`${t('b2b_faenas.enami_upload_btn_aria')}: ${t(opt.labelKey)}`}
                                            className={FLAT_ICON_BTN}
                                        >
                                            <span className="material-symbols-outlined text-[20px] text-[#C68346]">
                                                upload_file
                                            </span>
                                        </button>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </section>

                {/* Bloque B: Lista Limpia de Documentos Subidos */}
                {uploadedDocs.length > 0 && (
                    <section className="space-y-fib-8">
                        <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                {t('b2b_faenas.enami_sec_docs_list')}
                            </h3>
                            <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                {uploadedDocs.length}
                            </span>
                        </header>

                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                            {uploadedDocs.map((doc) => (
                                <div
                                    key={doc.key}
                                    className="py-fib-13 flex items-center justify-between gap-fib-13"
                                >
                                    <div className="min-w-0 space-y-[4px]">
                                        <div className="font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                            {categoryLabel(doc.category)}
                                        </div>
                                        <div className="text-body-main font-mono text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                            {doc.fileName}
                                        </div>
                                        {doc.uploadedIso && (
                                            <div className="font-mono text-data-dense tabular-nums text-[#64748B] dark:text-[#5A6072]">
                                                {formatIsoToChileanDate(doc.uploadedIso) ||
                                                    doc.uploadedIso}
                                            </div>
                                        )}
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => void handleOpenDoc(doc.casSha256, 1)}
                                        title={t('b2b_faenas.btn_open_pdf')}
                                        aria-label={`${t('b2b_faenas.btn_open_pdf')}: ${doc.fileName}`}
                                        className={FLAT_ICON_BTN}
                                    >
                                        <span className="material-symbols-outlined text-[22px] text-[#00AEEF]">
                                            picture_as_pdf
                                        </span>
                                    </button>
                                </div>
                            ))}
                        </div>
                    </section>
                )}

                {/* Bloque C: Hechos Críticos de Contratos/Documentos ENAMI */}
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
                                    value={`${fact.editedValue || fact.value}${fact.unit ? ` ${fact.unit}` : ''}`}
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

                {/* Bloque D: Hitos y Vencimientos ENAMI */}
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
                                                    dl.dueDate.slice(0, 10)}
                                            </span>
                                            {renderPageRefButton(dl.docSha, dl.sourcePage)}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </section>
                )}
            </div>

            {/* 38.2% PANEL DERECHO: VALIDACIÓN CRUZADA EN DARK COCKPIT */}
            <aside className="w-full lg:w-[38.2%] min-w-0 border-t lg:border-t-0 lg:border-l border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 lg:p-fib-34 space-y-fib-13">
                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                    <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_faenas.enami_sec_crosscheck')}
                    </h2>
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

                            {!item.ok && item.targetTab && onNavigateTab && (
                                <button
                                    type="button"
                                    onClick={() => onNavigateTab(item.targetTab!)}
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
                                    disabled={uploading}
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
            </aside>
        </div>
    );
};

export default FaenaEnamiTab;
