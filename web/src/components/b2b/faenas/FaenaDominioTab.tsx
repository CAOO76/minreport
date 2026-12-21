import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import {
    buildTenantCasPdfUrl,
    openPrivateCasDocument,
} from '../../common/SecureCasThumbnail';
import type {
    ComplianceAlert,
    MiningProjectProfile,
    MiningTenure,
    PillarFinding,
} from '../../../contracts/mining-projects.contracts';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import {
    collectClarificationDocsForTab,
    evaluateCdvFreshness,
    formatCasTelemetry,
    formatIsoDatesInTextToChilean,
    formatIsoToChileanDate,
    isIssueStatusResolved,
    mergeAndFormatPillarIssues,
    type FaenaTab,
    type PdfJobProgressView,
} from './faenasFormTypes';
import { FaenaEmptyPillarState, FaenaSpecRow } from './FaenaSpecRow';

interface CdvGravamenItem {
    kind?: string;
    tipo?: string;
    description?: string;
    detalle?: string;
    status?: string;
    vigente?: boolean;
    sourcePage?: number | null;
    inscriptionRef?: string | null;
}

type ExtendedMiningTenure = MiningTenure & {
    cdvGravamenes?: CdvGravamenItem[];
    cdv?: { gravamenes?: CdvGravamenItem[] };
};

export interface FaenaDominioTabProps {
    project: MiningProjectProfile;
    accountId: string;
    tenures: MiningTenure[];
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    readOnly?: boolean;
    renewing?: boolean;
    reprocessing?: boolean;
    onRenewCdvPdf?: (file: File, targetTenure?: MiningTenure | null) => Promise<void> | void;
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

export const FaenaDominioTab: React.FC<FaenaDominioTabProps> = ({
    project,
    accountId,
    tenures,
    legalDocuments = [],
    readOnly = false,
    renewing = false,
    reprocessing = false,
    onRenewCdvPdf,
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
    const [selectedIdx, setSelectedIdx] = useState(0);
    const [pdfError, setPdfError] = useState<string | null>(null);

    useEffect(() => {
        if (focusedFindingId && focusedRef.current) {
            focusedRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }, [focusedFindingId]);

    const safeIdx = selectedIdx < tenures.length ? selectedIdx : 0;
    const tenure = (tenures[safeIdx] as ExtendedMiningTenure | undefined) || null;
    const cdvLegalDoc =
        legalDocuments.find((d) => d.documentCategory === 'CDV') || null;

    const cdvSha = tenure?.cdvCasSha256 || cdvLegalDoc?.casSha256 || null;
    const cdvUrl =
        tenure?.cdvDownloadUrl ||
        (cdvSha ? buildTenantCasPdfUrl(accountId || project.tenantId, cdvSha) : null);
    const cdvFileName =
        tenure?.cdvFileName ||
        cdvLegalDoc?.originalFilename ||
        (cdvSha ? `CDV_${cdvSha.slice(0, 8)}.pdf` : null);

    const optimizationLine = formatCasTelemetry(
        tenure?.cdvOriginalBytes ?? cdvLegalDoc?.originalBytes,
        tenure?.cdvOptimizedBytes ?? cdvLegalDoc?.optimizedBytes,
        tenure?.cdvSavingsPct ?? cdvLegalDoc?.savingsPct
    );

    const hasCdvDocument = Boolean(cdvSha || tenure?.cdvIssueDate);
    const hasConservadorFields = Boolean(
        hasCdvDocument ||
            tenure?.conservadorMinas?.trim() ||
            tenure?.fojas?.trim() ||
            tenure?.numero?.trim() ||
            tenure?.registeredOwnerName?.trim()
    );

    const gravamenes: CdvGravamenItem[] = Array.isArray(tenure?.cdvGravamenes)
        ? tenure.cdvGravamenes
        : Array.isArray(tenure?.cdv?.gravamenes)
          ? tenure.cdv.gravamenes
          : [];
    const activeGravamenes = gravamenes.filter((g) => {
        if (g.vigente === false) return false;
        const st = String(g.status || '').toUpperCase();
        return st !== 'ALZADO' && st !== 'CANCELADO' && st !== 'RELEASED';
    });

    const freshness = evaluateCdvFreshness(tenure?.cdvIssueDate);
    const isObsolete =
        freshness.level === 'OBSOLETE_90D' || tenure?.cdvFreshnessStatus === 'OBSOLETE_90D';
    const isAgingCritical = freshness.level === 'AGING_76_90';
    const isAgingAttention =
        freshness.level === 'AGING_61_75' || tenure?.cdvFreshnessStatus === 'AGING_60D';

    // Escala progresiva realista de vigencia restante 0..90d sin saltos bruscos (100% en día 0 -> 0% en día >= 90)
    const freshnessProgressPct =
        freshness.ageDays === null || isObsolete
            ? 0
            : Math.max(0, Math.min(100, Math.round(((90 - freshness.ageDays) / 90) * 100)));

    const cdvFreshnessText =
        freshness.ageDays === null
            ? null
            : isObsolete
              ? t('b2b_faenas.cdv_obsolete', { days: freshness.ageDays })
              : isAgingCritical || isAgingAttention
                ? t('b2b_faenas.cdv_aging', { days: freshness.ageDays })
                : t('b2b_faenas.cdv_valid', { days: freshness.ageDays });

    const clarificationItems = collectClarificationDocsForTab(
        'DOMINIO',
        project,
        legalDocuments
    );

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
        if (!cdvUrl) return;
        setPdfError(null);
        try {
            const target =
                typeof page === 'number' && Number.isFinite(page) && page >= 1
                    ? `${cdvUrl}#page=${Math.floor(page)}`
                    : cdvUrl;
            await openPrivateCasDocument(target, accountId || project.tenantId);
        } catch {
            setPdfError(t('b2b_faenas.err_open_pdf'));
        }
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || !onRenewCdvPdf) return;
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setPdfError(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setPdfError(null);
        void onRenewCdvPdf(file, tenure);
    };

    const inscriptionRef = tenure
        ? [
              tenure.fojas ? `Fs. ${tenure.fojas}${tenure.vuelta ? ' vta.' : ''}` : null,
              tenure.numero ? `N° ${tenure.numero}` : null,
              tenure.anio ? String(tenure.anio) : null,
          ]
              .filter(Boolean)
              .join(' · ')
        : null;

    const locationDatumValue = tenure
        ? [tenure.commune, tenure.region, tenure.crsDatum].filter(Boolean).join(' · ') || null
        : null;

    const concessionNameValue = tenure?.concessionName?.trim()
        ? tenure.cantidadPertenencias
            ? `${tenure.concessionName} (${tenure.cantidadPertenencias})`
            : tenure.concessionName
        : null;

    const exceptionLineParts: string[] = [];
    if ((isObsolete || isAgingCritical) && cdvFreshnessText) {
        exceptionLineParts.push(cdvFreshnessText);
    }
    if (activeGravamenes.length > 0) {
        exceptionLineParts.push(
            t('b2b_faenas.cdv_gravamenes_alert', {
                count: activeGravamenes.length,
                defaultValue: `${activeGravamenes.length} gravamen(es) inscrito(s)`,
            })
        );
    }
    const singleExceptionLine = exceptionLineParts.length > 0 ? exceptionLineParts.join(' · ') : null;

    const mergedIssues = useMemo(
        () => mergeAndFormatPillarIssues(findings, alerts),
        [findings, alerts]
    );

    const jobPct =
        pdfJobProgress && pdfJobProgress.pagesTotal > 0
            ? Math.min(100, Math.round((pdfJobProgress.pagesDigested / pdfJobProgress.pagesTotal) * 100))
            : 0;
    const jobHasFailed = Boolean(pdfJobProgress && pdfJobProgress.pagesFailed > 0);
    const isBusy = renewing || reprocessing;

    return (
        <div className="flex flex-col lg:flex-row min-h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
            {!readOnly && onRenewCdvPdf && (
                <input
                    ref={fileInputRef}
                    type="file"
                    accept="application/pdf,.pdf"
                    onChange={handleFileChange}
                    className="hidden"
                />
            )}

            {/* 61.8% Área Mayor: Ficha Registral CDV (solo datos reales) + Gravámenes */}
            <section className="w-full lg:w-[61.8%] min-w-0 bg-[#FFFFFF] dark:bg-[#000000] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                {tenures.length > 1 && (
                    <nav
                        aria-label={t('b2b_faenas.sec_dominio')}
                        className="flex items-center gap-fib-8 overflow-x-auto border-b border-[#E2E8F0] dark:border-[#12151C]"
                    >
                        {tenures.map((item, idx) => (
                            <button
                                key={item.tenureId || `${item.concessionName}_${idx}`}
                                type="button"
                                onClick={() => setSelectedIdx(idx)}
                                className={cn(
                                    'min-h-[48px] px-fib-13 font-mono text-data-dense uppercase whitespace-nowrap bg-transparent border-0 border-b-2 cursor-pointer rounded-none shadow-none transition-colors',
                                    idx === safeIdx
                                        ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                        : 'border-transparent text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                )}
                            >
                                {item.concessionName || `#${idx + 1}`}
                            </button>
                        ))}
                    </nav>
                )}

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

                {!tenure || (!hasCdvDocument && !hasConservadorFields) ? (
                    <FaenaEmptyPillarState
                        message={t('core_common.pending_record', '[Pendiente de registro]')}
                        readOnly
                    />
                ) : (
                    <div className="space-y-fib-21">
                        <div>
                            {tenure.conservadorMinas?.trim() && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.tenure_conservador')}
                                    value={tenure.conservadorMinas}
                                    mono={false}
                                />
                            )}
                            {tenure.registroTipo && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.tenure_registro')}
                                    value={tenure.registroTipo}
                                />
                            )}
                            {inscriptionRef && (
                                <FaenaSpecRow
                                    label={`${t('b2b_faenas.tenure_fojas')} / ${t('b2b_faenas.tenure_numero')} / ${t('b2b_faenas.tenure_anio')}`}
                                    value={inscriptionRef}
                                    copyable
                                />
                            )}
                            {concessionNameValue && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.tenure_name')}
                                    value={concessionNameValue}
                                    mono={false}
                                />
                            )}
                            {tenure.concessionType && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.tenure_type')}
                                    value={t(`b2b_faenas.tenure_type_${tenure.concessionType}`)}
                                    exception={
                                        tenure.concessionType === 'EXPLORATION' ? 'critical' : null
                                    }
                                />
                            )}
                            {hasCdvDocument && Boolean(tenure.rolNacionalMinero?.trim()) && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.tenure_rol')}
                                    value={tenure.rolNacionalMinero}
                                    copyable
                                />
                            )}
                            {hasCdvDocument &&
                                typeof tenure.surfaceHa === 'number' &&
                                tenure.surfaceHa > 0 && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.tenure_surface')}
                                        value={`${formatNum(tenure.surfaceHa)} ${t('b2b_faenas.unit_ha')}`}
                                    />
                                )}
                            {locationDatumValue && (
                                <FaenaSpecRow
                                    label={`${t('b2b_faenas.field_commune')} / ${t('b2b_faenas.tenure_datum')}`}
                                    value={locationDatumValue}
                                />
                            )}
                            {tenure.registeredOwnerName?.trim() && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.tenure_owner_name')}
                                    value={tenure.registeredOwnerName}
                                    mono={false}
                                />
                            )}
                            {hasCdvDocument && Boolean(tenure.registeredOwnerTaxId?.trim()) && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.tenure_owner_rut')}
                                    value={tenure.registeredOwnerTaxId}
                                    copyable
                                />
                            )}
                            {tenure.cdvIssueDate && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.tenure_cdv_date')}
                                    value={
                                        formatIsoToChileanDate(tenure.cdvIssueDate) ||
                                        formatIsoDatesInTextToChilean(tenure.cdvIssueDate)
                                    }
                                />
                            )}
                        </div>

                        {gravamenes.length > 0 && (
                            <section className="space-y-fib-8">
                                <header className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                    <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_faenas.sec_cdv_gravamenes', {
                                            defaultValue: 'GRAVÁMENES E INSCRIPCIONES',
                                        })}
                                    </h3>
                                    <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                        {gravamenes.length}
                                    </span>
                                </header>
                                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    {gravamenes.map((grav, idx) => {
                                        const isCancelled =
                                            grav.vigente === false ||
                                            ['ALZADO', 'CANCELADO', 'RELEASED'].includes(
                                                String(grav.status || '').toUpperCase()
                                            );
                                        const kindLabel = grav.kind || grav.tipo || 'ANOTACION';
                                        const descText = grav.description || grav.detalle || '';
                                        const srcPage =
                                            typeof grav.sourcePage === 'number' &&
                                            grav.sourcePage >= 1
                                                ? grav.sourcePage
                                                : null;
                                        return (
                                            <div
                                                key={`${kindLabel}_${idx}`}
                                                className={cn(
                                                    'pl-fib-13 py-fib-13 border-l-[3px] flex items-start justify-between gap-fib-8',
                                                    isCancelled
                                                        ? 'border-l-transparent'
                                                        : 'border-l-[#C68346]'
                                                )}
                                            >
                                                <div className="min-w-0 space-y-[4px]">
                                                    <div className="flex items-center gap-fib-8 font-mono text-data-dense font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                                        {!isCancelled && (
                                                            <span
                                                                aria-hidden="true"
                                                                className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0"
                                                            >
                                                                warning
                                                            </span>
                                                        )}
                                                        <span>{kindLabel}</span>
                                                    </div>
                                                    {descText && (
                                                        <div className="text-body-main font-sans text-[#0F172A] dark:text-[#F3F4F6] break-words">
                                                            {formatIsoDatesInTextToChilean(descText)}
                                                        </div>
                                                    )}
                                                </div>
                                                {srcPage !== null && cdvUrl && (
                                                    <button
                                                        type="button"
                                                        onClick={() => void handleOpenPdf(srcPage)}
                                                        title={t('b2b_faenas.open_pdf_page_aria', {
                                                            page: srcPage,
                                                        })}
                                                        aria-label={t(
                                                            'b2b_faenas.open_pdf_page_aria',
                                                            { page: srcPage }
                                                        )}
                                                        className={cn(
                                                            FLAT_ICON_BTN,
                                                            'px-fib-8 font-mono text-data-dense tabular-nums gap-[4px]'
                                                        )}
                                                    >
                                                        <span className="material-symbols-outlined text-[18px] text-[#00AEEF]">
                                                            open_in_new
                                                        </span>
                                                        <span>
                                                            {t('b2b_faenas.page_ref_short', {
                                                                page: srcPage,
                                                            })}
                                                        </span>
                                                    </button>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            </section>
                        )}

                        {tenure.cdvAdditionalFacts && tenure.cdvAdditionalFacts.length > 0 && (
                            <section>
                                <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    {t('b2b_faenas.tenure_additional_facts')}
                                </h3>
                                <div>
                                    {tenure.cdvAdditionalFacts.map((fact, idx) => {
                                        const factPage =
                                            typeof fact.sourcePage === 'number' &&
                                            Number.isFinite(fact.sourcePage) &&
                                            fact.sourcePage >= 1
                                                ? Math.floor(fact.sourcePage)
                                                : null;
                                        return (
                                            <FaenaSpecRow
                                                key={fact.factId || `${fact.label}_${idx}`}
                                                label={fact.label}
                                                value={formatIsoDatesInTextToChilean(
                                                    `${fact.editedValue || fact.value}${fact.unit ? ` ${fact.unit}` : ''}`
                                                )}
                                                exception={
                                                    fact.severity === 'CRITICAL'
                                                        ? 'critical'
                                                        : fact.severity === 'ATTENTION'
                                                          ? 'attention'
                                                          : null
                                                }
                                                action={
                                                    factPage !== null ? (
                                                        cdvUrl ? (
                                                            <button
                                                                type="button"
                                                                onClick={() =>
                                                                    void handleOpenPdf(factPage)
                                                                }
                                                                title={t(
                                                                    'b2b_faenas.open_pdf_page_aria',
                                                                    { page: factPage }
                                                                )}
                                                                aria-label={t(
                                                                    'b2b_faenas.open_pdf_page_aria',
                                                                    { page: factPage }
                                                                )}
                                                                className={cn(
                                                                    FLAT_ICON_BTN,
                                                                    'px-fib-8 font-mono text-data-dense tabular-nums gap-[4px]'
                                                                )}
                                                            >
                                                                <span className="material-symbols-outlined text-[18px] text-[#00AEEF]">
                                                                    open_in_new
                                                                </span>
                                                                <span>
                                                                    {t(
                                                                        'b2b_faenas.page_ref_short',
                                                                        { page: factPage }
                                                                    )}
                                                                </span>
                                                            </button>
                                                        ) : (
                                                            <span className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                                                                {t('b2b_faenas.page_ref_short', {
                                                                    page: factPage,
                                                                })}
                                                            </span>
                                                        )
                                                    ) : undefined
                                                }
                                            />
                                        );
                                    })}
                                </div>
                            </section>
                        )}
                    </div>
                )}
            </section>

            {/* 38.2% Panel Derecho: Documento Fuente + Telemetría + Progreso + Hallazgos */}
            <aside className="w-full lg:w-[38.2%] min-w-0 lg:border-l border-t lg:border-t-0 border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                <section className="space-y-fib-13">
                    <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                        <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {t('b2b_faenas.sec_instrument_pdf', 'DOCUMENTO FUENTE')}
                        </h2>
                        <div className="flex items-center gap-[4px] shrink-0">
                            {cdvUrl && (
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
                            {!readOnly && onRenewCdvPdf && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => fileInputRef.current?.click()}
                                    title={t('b2b_faenas.btn_renew_cdv')}
                                    aria-label={t('b2b_faenas.btn_renew_cdv')}
                                    className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        upload_file
                                    </span>
                                </button>
                            )}
                            {!readOnly && onReprocess && cdvSha && (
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

                    {isBusy && (
                        <M3LinearProgress
                            indeterminate
                            ariaLabel={t('b2b_faenas.sec_dominio')}
                        />
                    )}

                    <div className="space-y-[4px]">
                        <div className="font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6] break-words">
                            {cdvFileName || (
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

                    {/* Indicador único M3LinearProgress 4px de frescura 0..90 días */}
                    {freshness.ageDays !== null && (
                        <div className="space-y-fib-8 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                            <div className="flex items-center justify-between gap-fib-8 font-mono text-data-dense tabular-nums">
                                <span className="inline-flex items-center gap-[6px] text-[#0F172A] dark:text-[#F3F4F6] font-semibold">
                                    <span
                                        aria-hidden="true"
                                        className={cn(
                                            'material-symbols-outlined text-[18px]',
                                            isObsolete || isAgingCritical || isAgingAttention
                                                ? 'text-[#C68346]'
                                                : 'text-[#00AEEF]'
                                        )}
                                    >
                                        {isObsolete || isAgingCritical || isAgingAttention
                                            ? 'warning'
                                            : 'verified'}
                                    </span>
                                    <span>{cdvFreshnessText}</span>
                                </span>
                                <span className="text-[#475569] dark:text-[#94A3B8]">
                                    {Math.min(freshness.ageDays, 90)}/90d
                                </span>
                            </div>
                            <M3LinearProgress
                                value={freshnessProgressPct}
                                ariaLabel={t('b2b_faenas.tenure_cdv_status')}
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
                                        {issue.sourcePage !== null && cdvUrl && (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    void handleOpenPdf(issue.sourcePage || undefined)
                                                }
                                                title={t('b2b_faenas.open_pdf_page_aria', {
                                                    page: issue.sourcePage,
                                                })}
                                                aria-label={t('b2b_faenas.open_pdf_page_aria', {
                                                    page: issue.sourcePage,
                                                })}
                                                className={cn(
                                                    FLAT_ICON_BTN,
                                                    'px-fib-8 font-mono text-data-dense tabular-nums'
                                                )}
                                            >
                                                {t('b2b_faenas.page_ref_short', {
                                                    page: issue.sourcePage,
                                                })}
                                            </button>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </section>
                )}

                {clarificationItems.length > 0 && (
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
                                                    ? t(
                                                          'b2b_faenas.clarification_status_resolved_short'
                                                      )
                                                    : t(
                                                          'b2b_faenas.clarification_status_pending_short'
                                                      )}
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
                )}
            </aside>
        </div>
    );
};

export default FaenaDominioTab;
