import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import CopyButton from '../../common/CopyButton';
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
    cleanTaxIdSimple,
    collectClarificationDocsForTab,
    evaluateCdvTgrMismatch,
    evaluateTgrPatentClientStatus,
    formatCasTelemetry,
    formatClpAmount,
    formatIsoToChileanDate,
    formatTgrInscriptionRef,
    type FaenaTab,
    type PdfJobProgressView,
} from './faenasFormTypes';
import { FaenaEmptyPillarState } from './FaenaSpecRow';

export type TgrUploadSlotHint = 'CERTIFICADO_PAGO' | 'COMPROBANTE_TRANSACCION';

export interface FaenaPatenteTabProps {
    project: MiningProjectProfile;
    accountId: string;
    tenures: MiningTenure[];
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    readOnly?: boolean;
    uploading?: boolean;
    reprocessing?: boolean;
    onUploadTgrPdf?: (
        file: File,
        slotHint: TgrUploadSlotHint,
        targetTenure?: MiningTenure | null
    ) => Promise<void> | void;
    /** Compatibilidad retroactiva con llamadas previas */
    onUploadTgrPatentPdf?: (file: File, targetTenure?: MiningTenure | null) => Promise<void> | void;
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

interface UnifiedTgrRow {
    key: string;
    label: string;
    value: string | null;
    origin: string;
    copyable?: boolean;
    mono?: boolean;
    isCriticalException?: boolean;
}

function isFindingActive(status?: string | null): boolean {
    return status !== 'RESOLVED_BY_DOC' && status !== 'RESOLVED_AUTO' && status !== 'RESOLVED';
}

export const FaenaPatenteTab: React.FC<FaenaPatenteTabProps> = ({
    project,
    accountId,
    tenures,
    legalDocuments = [],
    readOnly = false,
    uploading = false,
    reprocessing = false,
    onUploadTgrPdf,
    onUploadTgrPatentPdf,
    onReprocess,
    findings = [],
    alerts = [],
    focusedFindingId = null,
    pdfJobProgress = null,
    onRetryPdfJob,
}) => {
    const { t } = useTranslation();
    const certInputRef = useRef<HTMLInputElement>(null);
    const receiptInputRef = useRef<HTMLInputElement>(null);
    const focusedRef = useRef<HTMLDivElement>(null);
    const [selectedIdx, setSelectedIdx] = useState(0);
    const [pdfError, setPdfError] = useState<string | null>(null);

    useEffect(() => {
        if (focusedFindingId && focusedRef.current) {
            focusedRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }, [focusedFindingId]);

    const canUpload = !readOnly && Boolean(onUploadTgrPdf || onUploadTgrPatentPdf);
    const isBusy = uploading || reprocessing;

    const safeIdx = selectedIdx < tenures.length ? selectedIdx : 0;
    const tenure = tenures[safeIdx] || null;
    const tgrLegalDoc =
        legalDocuments.find((d) => d.documentCategory === 'PATENTE_TGR') || null;

    const tgrSha = tenure?.tgrPatentCasSha256 || tgrLegalDoc?.casSha256 || null;
    const receiptSha = tenure?.tgrReceiptCasSha256 || null;
    const isSoloComprobante =
        tenure?.tgrDocumentSubtype === 'COMPROBANTE_TRANSACCION' &&
        (!receiptSha || receiptSha === tgrSha) &&
        !tenure?.tgrCertificateNumber &&
        !tenure?.tgrFojas;

    const hasCertDoc = Boolean(
        !isSoloComprobante &&
            (tgrSha ||
                tenure?.tgrCertificateNumber ||
                tenure?.tgrFojas ||
                tenure?.tgrTasaAnual ||
                tenure?.tgrPayerName)
    );
    const hasReceiptDoc = Boolean(
        receiptSha ||
            (isSoloComprobante && tgrSha) ||
            tenure?.tgrReceiptTransactionId ||
            tenure?.tgrReceiptBankInstitution ||
            tenure?.tgrReceiptFolio ||
            tenure?.tgrReceiptPaymentDate
    );

    const certSha = hasCertDoc ? tgrSha : null;
    const certUrl = certSha
        ? tenure?.tgrPatentDownloadUrl || buildTenantCasPdfUrl(accountId || project.tenantId, certSha)
        : null;
    const certFileName = hasCertDoc
        ? tenure?.tgrPatentFileName ||
          tgrLegalDoc?.originalFilename ||
          (certSha ? `CERT_TGR_${certSha.slice(0, 8)}.pdf` : null)
        : null;

    const effectiveReceiptSha = receiptSha || (isSoloComprobante ? tgrSha : null);
    const receiptUrl = effectiveReceiptSha
        ? buildTenantCasPdfUrl(accountId || project.tenantId, effectiveReceiptSha)
        : null;
    const receiptFileName = hasReceiptDoc
        ? tenure?.tgrReceiptFilename ||
          (isSoloComprobante ? tenure?.tgrPatentFileName || tgrLegalDoc?.originalFilename : null) ||
          (effectiveReceiptSha ? `COMP_TGR_${effectiveReceiptSha.slice(0, 8)}.pdf` : null)
        : null;

    const primaryPdfUrl = certUrl || receiptUrl || null;
    const optimizationLine = formatCasTelemetry(
        tenure?.tgrPatentOriginalBytes ?? tgrLegalDoc?.originalBytes,
        tenure?.tgrPatentOptimizedBytes ?? tgrLegalDoc?.optimizedBytes,
        tenure?.tgrPatentSavingsPct ?? tgrLegalDoc?.savingsPct
    );

    const tgrDocsCount = (hasCertDoc ? 1 : 0) + (hasReceiptDoc ? 1 : 0);
    const tgrCompletenessPct = tgrDocsCount === 2 ? 100 : tgrDocsCount === 1 ? 50 : 0;

    const certTaxClean = cleanTaxIdSimple(tenure?.tgrPayerTaxId);
    const receiptTaxClean = cleanTaxIdSimple(tenure?.tgrReceiptPayerTaxId);
    const hasReceiptRutMismatch = Boolean(
        hasCertDoc &&
            hasReceiptDoc &&
            certTaxClean &&
            receiptTaxClean &&
            certTaxClean !== receiptTaxClean
    );

    const hasLateSurcharge = Boolean(
        tenure?.tgrLatePaymentWithSurcharge === true ||
            (typeof tenure?.tgrSancionArt149Clp === 'number' && tenure.tgrSancionArt149Clp > 0)
    );

    const paidYearsSet = new Set<number>();
    if (Array.isArray(tenure?.tgrPatentPaidYears)) {
        for (const y of tenure.tgrPatentPaidYears) {
            const n = Math.floor(Number(y));
            if (Number.isInteger(n) && n >= 2000 && n <= 2100) paidYearsSet.add(n);
        }
    }
    if (!hasReceiptRutMismatch && typeof tenure?.tgrReceiptPaidYear === 'number') {
        const n = Math.floor(Number(tenure.tgrReceiptPaidYear));
        if (Number.isInteger(n) && n >= 2000 && n <= 2100) paidYearsSet.add(n);
    }
    const paidYears = Array.from(paidYearsSet).sort((a, b) => a - b);
    const patentEval = evaluateTgrPatentClientStatus(paidYears);

    const hasTgrRecord = Boolean(
        hasCertDoc ||
            hasReceiptDoc ||
            paidYears.length > 0 ||
            tenure?.tgrPatentPaymentDate ||
            tenure?.tgrPatentFolio ||
            tenure?.tgrReceiptPaymentDate ||
            tenure?.tgrReceiptFolio ||
            tenure?.rolNacionalMinero?.trim()
    );
    const isOverdue =
        hasTgrRecord &&
        (patentEval.status === 'OVERDUE' || tenure?.tgrPatentStatus === 'OVERDUE');

    const cdvMismatch = evaluateCdvTgrMismatch(
        tenure?.concessionName,
        tenure?.commune,
        tenure?.tgrPatentConcessionName,
        tenure?.tgrPatentCommune
    );

    const clarificationItems = collectClarificationDocsForTab(
        'PATENTE',
        project,
        legalDocuments
    );

    const handleOpenPdfUrl = async (url?: string | null, page?: number) => {
        if (!url) return;
        setPdfError(null);
        try {
            const target =
                typeof page === 'number' && Number.isFinite(page) && page >= 1
                    ? `${url}#page=${Math.floor(page)}`
                    : url;
            await openPrivateCasDocument(target, accountId || project.tenantId);
        } catch {
            setPdfError(t('b2b_faenas.err_open_pdf'));
        }
    };

    const handleOpenClarificationPdf = async (casSha256: string) => {
        if (!casSha256) return;
        const url = buildTenantCasPdfUrl(accountId || project.tenantId, casSha256);
        await handleOpenPdfUrl(url);
    };

    const handleSlotFileChange =
        (slotHint: TgrUploadSlotHint) => (e: React.ChangeEvent<HTMLInputElement>) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
                setPdfError(t('b2b_faenas.reg_err_pdf_only'));
                return;
            }
            setPdfError(null);
            if (onUploadTgrPdf) {
                void onUploadTgrPdf(file, slotHint, tenure);
            } else if (onUploadTgrPatentPdf) {
                void onUploadTgrPatentPdf(file, tenure);
            }
        };

    const amparoRange =
        patentEval.latestPaidYear !== null
            ? (() => {
                  const endIso =
                      tenure?.tgrPatentPeriodEndDate || patentEval.coveredUntil || '';
                  const endCl =
                      formatIsoToChileanDate(endIso) || `28-02-${patentEval.latestPaidYear + 1}`;
                  return `${patentEval.latestPaidYear} · 01-03-${patentEval.latestPaidYear} ➔ ${endCl}`;
              })()
            : null;

    const tgrLocationValue =
        [
            tenure?.tgrUbicacionPertenencia?.trim() || null,
            tenure?.tgrPatentCommune?.trim() || null,
            tenure?.region?.trim() || null,
        ]
            .filter(Boolean)
            .join(' · ') || null;

    const rolValue = tenure?.rolNacionalMinero?.trim() || null;
    const concessionValue = tenure?.tgrPatentConcessionName?.trim() || null;
    const surfaceValue =
        typeof tenure?.surfaceHa === 'number' && tenure.surfaceHa > 0
            ? `${tenure.surfaceHa.toLocaleString('es-CL')} ha`
            : null;
    const certSurfaceClaimsVal =
        [
            surfaceValue,
            typeof tenure?.tgrCantidadPertenencias === 'number' &&
            tenure.tgrCantidadPertenencias > 0
                ? `${tenure.tgrCantidadPertenencias} pert.`
                : null,
        ]
            .filter(Boolean)
            .join(' · ') || null;

    const certInscriptionVal = tenure
        ? formatTgrInscriptionRef({
              registroTipo: tenure.tgrRegistroTipo,
              fojas: tenure.tgrFojas,
              numero: tenure.tgrNumero,
              anio: tenure.tgrAnio,
              conservadorComuna: tenure.tgrConservadorComuna,
          })
        : null;

    const payerVal =
        [
            tenure?.tgrPayerName?.trim() || null,
            tenure?.tgrPayerTaxId?.trim() || tenure?.tgrReceiptPayerTaxId?.trim() || null,
        ]
            .filter(Boolean)
            .join(' · ') || null;

    const folioVal =
        [
            tenure?.tgrReceiptFolio?.trim() || tenure?.tgrPatentFolio?.trim() || null,
            tenure?.tgrCertificateNumber?.trim()
                ? `Cert. ${tenure.tgrCertificateNumber.trim()}`
                : null,
        ]
            .filter(Boolean)
            .join(' · ') || null;

    const amparoAndYearsVal =
        [
            amparoRange,
            tenure?.tgrReceiptDueDate ? formatIsoToChileanDate(tenure.tgrReceiptDueDate) : null,
            paidYears.length > 0 ? `(${paidYears.join(', ')})` : null,
        ]
            .filter(Boolean)
            .join(' · ') || null;

    const rawAmount = tenure?.tgrReceiptTotalPaidClp ?? tenure?.tgrTotalPagadoClp;
    const currencyTag =
        tenure?.tgrCurrency && tenure.tgrCurrency.toUpperCase() !== 'CLP'
            ? tenure.tgrCurrency.toUpperCase()
            : null;
    const amountClpVal = formatClpAmount(rawAmount);
    const amountWithCurrency =
        amountClpVal && currencyTag ? `${amountClpVal} (${currencyTag})` : amountClpVal;

    const rateVal = [
        tenure?.tgrTasaAnual?.trim() || null,
        hasTgrRecord && tenure?.tgrPatentReducedBenefit === true
            ? t('b2b_faenas.patent_reduced_art142_short')
            : null,
        formatClpAmount(tenure?.tgrSancionArt149Clp)
            ? `${t('b2b_faenas.patent_sancion_art149')}: ${formatClpAmount(tenure?.tgrSancionArt149Clp)}`
            : null,
    ]
        .filter(Boolean)
        .join(' · ');
    const amountRateVal = [amountWithCurrency, rateVal || null].filter(Boolean).join(' · ') || null;

    const payDateIso = tenure?.tgrReceiptPaymentDate || tenure?.tgrPatentPaymentDate || null;
    const payDateCl = payDateIso
        ? formatIsoToChileanDate(payDateIso) || payDateIso.slice(0, 10)
        : null;
    const paymentDetailVal =
        [
            payDateCl,
            tenure?.tgrReceiptBankInstitution?.trim() || null,
            tenure?.tgrReceiptTransactionId?.trim() || null,
        ]
            .filter(Boolean)
            .join(' · ') || null;

    const certOriginLabel = t('b2b_faenas.tgr_origin_cert');
    const receiptOriginLabel = t('b2b_faenas.tgr_origin_receipt');
    const bothOriginLabel = t('b2b_faenas.tgr_origin_both');

    const unifiedRows: UnifiedTgrRow[] = [
        {
            key: 'rol',
            label: t('b2b_faenas.tenure_rol'),
            value: rolValue,
            origin: certOriginLabel,
            copyable: true,
        },
        {
            key: 'concession',
            label: t('b2b_faenas.tenure_name'),
            value: concessionValue,
            origin: certOriginLabel,
            mono: false,
            isCriticalException: cdvMismatch.hasMismatch,
        },
        {
            key: 'inscription',
            label: t('b2b_faenas.patent_inscription_tgr'),
            value: certInscriptionVal,
            origin: certOriginLabel,
        },
        {
            key: 'surface',
            label: t('b2b_faenas.patent_surface_claims'),
            value: certSurfaceClaimsVal,
            origin: certOriginLabel,
        },
        {
            key: 'location',
            label: t('b2b_faenas.patent_commune_region'),
            value: tgrLocationValue,
            origin: certOriginLabel,
            mono: false,
        },
        {
            key: 'folio',
            label: t('b2b_faenas.patent_folio'),
            value: folioVal,
            origin: tenure?.tgrReceiptFolio ? receiptOriginLabel : certOriginLabel,
            copyable: true,
        },
        {
            key: 'amparo',
            label: t('b2b_faenas.patent_last_year_amparo'),
            value: amparoAndYearsVal,
            origin: bothOriginLabel,
            isCriticalException: isOverdue,
        },
        {
            key: 'amount',
            label: t('b2b_faenas.tgr_field_amount_rate'),
            value: amountRateVal,
            origin:
                tenure?.tgrReceiptTotalPaidClp !== null &&
                tenure?.tgrReceiptTotalPaidClp !== undefined
                    ? receiptOriginLabel
                    : certOriginLabel,
            isCriticalException: hasLateSurcharge,
        },
        {
            key: 'payer',
            label: t('b2b_faenas.patent_payer_owner_rut'),
            value: payerVal,
            origin: tenure?.tgrPayerName ? certOriginLabel : receiptOriginLabel,
            copyable: true,
            mono: false,
            isCriticalException: hasReceiptRutMismatch,
        },
        {
            key: 'payment_detail',
            label: t('b2b_faenas.tgr_field_payment_detail'),
            value: paymentDetailVal,
            origin: receiptOriginLabel,
            copyable: Boolean(tenure?.tgrReceiptTransactionId),
        },
    ];

    const populatedRows = unifiedRows.filter((row) => Boolean(row.value && row.value.trim()));

    const exceptionLineParts: string[] = [];
    if (isOverdue) {
        exceptionLineParts.push(
            t('b2b_faenas.patent_diff_overdue', { year: patentEval.requiredYear })
        );
    }
    if (hasLateSurcharge) {
        exceptionLineParts.push(
            t('b2b_faenas.patent_late_surcharge_banner', {
                defaultValue: 'Pago con recargo / sanción Art. 149',
            })
        );
    }
    if (hasReceiptRutMismatch) {
        exceptionLineParts.push(
            t('b2b_faenas.patent_receipt_rut_mismatch_warn', {
                receiptRut: tenure?.tgrReceiptPayerTaxId || '—',
                certRut: tenure?.tgrPayerTaxId || '—',
            })
        );
    }
    if (cdvMismatch.hasMismatch) {
        exceptionLineParts.push(
            t('b2b_faenas.patent_cdv_mismatch_warn', {
                tgrName: tenure?.tgrPatentConcessionName || '—',
                cdvName: tenure?.concessionName || '—',
            })
        );
    }
    const criticalExceptionLine =
        exceptionLineParts.length > 0 ? exceptionLineParts.join(' · ') : null;

    const mergedIssues = [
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
    ];

    const jobPct =
        pdfJobProgress && pdfJobProgress.pagesTotal > 0
            ? Math.min(100, Math.round((pdfJobProgress.pagesDigested / pdfJobProgress.pagesTotal) * 100))
            : 0;
    const jobHasFailed = Boolean(pdfJobProgress && pdfJobProgress.pagesFailed > 0);
    const missingCertForm40 = Boolean(tenures.length > 0 && !hasCertDoc);

    return (
        <div className="flex flex-col lg:flex-row min-h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
            {canUpload && (
                <>
                    <input
                        ref={certInputRef}
                        type="file"
                        accept="application/pdf,.pdf"
                        onChange={handleSlotFileChange('CERTIFICADO_PAGO')}
                        className="hidden"
                    />
                    <input
                        ref={receiptInputRef}
                        type="file"
                        accept="application/pdf,.pdf"
                        onChange={handleSlotFileChange('COMPROBANTE_TRANSACCION')}
                        className="hidden"
                    />
                </>
            )}

            {/* 61.8% Área Mayor: Tabla Unificada Plana (solo filas con datos reales) */}
            <section className="w-full lg:w-[61.8%] min-w-0 bg-[#FFFFFF] dark:bg-[#000000] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                {tenures.length > 1 && (
                    <nav
                        aria-label={t('b2b_faenas.sec_patente')}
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

                {criticalExceptionLine && (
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
                        <span>{criticalExceptionLine}</span>
                    </div>
                )}

                {!hasTgrRecord || populatedRows.length === 0 ? (
                    <FaenaEmptyPillarState
                        message={t('core_common.pending_record', '[Pendiente de registro]')}
                        readOnly
                    />
                ) : (
                    <div>
                        <div className="hidden md:grid grid-cols-[minmax(160px,38.2%)_minmax(0,1fr)_auto] gap-fib-13 pb-fib-8 pl-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                            <span>{t('b2b_faenas.tgr_table_col_field')}</span>
                            <span>{t('b2b_faenas.tgr_table_col_value')}</span>
                            <span className="text-right">
                                {t('b2b_faenas.tgr_table_col_origin')}
                            </span>
                        </div>

                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                            {populatedRows.map((row) => {
                                const isException = Boolean(row.isCriticalException);
                                return (
                                    <div
                                        key={row.key}
                                        className={cn(
                                            'grid grid-cols-1 md:grid-cols-[minmax(160px,38.2%)_minmax(0,1fr)_auto] gap-fib-8 md:gap-fib-13 pl-fib-13 py-fib-13 items-baseline border-l-[3px]',
                                            isException
                                                ? 'border-l-[#C68346]'
                                                : 'border-l-transparent'
                                        )}
                                    >
                                        <span className="font-mono text-data-dense uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                            {row.label}
                                        </span>

                                        <div className="flex items-center justify-between gap-fib-8 min-w-0">
                                            <div className="flex items-center gap-fib-8 min-w-0">
                                                {isException && (
                                                    <span
                                                        aria-hidden="true"
                                                        className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0"
                                                    >
                                                        warning
                                                    </span>
                                                )}
                                                <span
                                                    className={cn(
                                                        'text-body-main tabular-nums break-words min-w-0 text-[#0F172A] dark:text-[#F3F4F6] select-text',
                                                        row.mono !== false && 'font-mono',
                                                        isException && 'font-semibold'
                                                    )}
                                                >
                                                    {row.value}
                                                </span>
                                            </div>
                                            {row.copyable && row.value && (
                                                <CopyButton value={row.value} />
                                            )}
                                        </div>

                                        <div className="md:text-right shrink-0">
                                            <span className="font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                                {row.origin}
                                            </span>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}
            </section>

            {/* 38.2% Panel Derecho: Documento Fuente + Telemetría + 2 Slots + Hallazgos */}
            <aside className="w-full lg:w-[38.2%] min-w-0 lg:border-l border-t lg:border-t-0 border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                <section className="space-y-fib-13">
                    <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                        <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {t('b2b_faenas.sec_instrument_pdf', 'DOCUMENTO FUENTE')}
                        </h2>
                        <div className="flex items-center gap-[4px] shrink-0">
                            <span className="font-mono text-data-dense font-bold tabular-nums text-[#475569] dark:text-[#94A3B8] mr-[4px]">
                                {tgrDocsCount}/2
                            </span>
                            {primaryPdfUrl && (
                                <button
                                    type="button"
                                    onClick={() => void handleOpenPdfUrl(primaryPdfUrl)}
                                    title={t('b2b_faenas.btn_open_pdf')}
                                    aria-label={t('b2b_faenas.btn_open_pdf')}
                                    className={cn(FLAT_ICON_BTN, 'text-[#00AEEF]')}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        picture_as_pdf
                                    </span>
                                </button>
                            )}
                            {canUpload && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => certInputRef.current?.click()}
                                    title={
                                        hasCertDoc
                                            ? t('b2b_faenas.tgr_btn_replace_cert')
                                            : t('b2b_faenas.tgr_btn_upload_cert')
                                    }
                                    aria-label={
                                        hasCertDoc
                                            ? t('b2b_faenas.tgr_btn_replace_cert')
                                            : t('b2b_faenas.tgr_btn_upload_cert')
                                    }
                                    className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                >
                                    <span className="material-symbols-outlined text-[22px]">
                                        upload_file
                                    </span>
                                </button>
                            )}
                            {!readOnly && onReprocess && hasTgrRecord && (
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

                    {optimizationLine && (
                        <div className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                            {optimizationLine}
                        </div>
                    )}

                    {isBusy ? (
                        <M3LinearProgress
                            indeterminate
                            ariaLabel={t('b2b_faenas.tab_patente')}
                        />
                    ) : (
                        <M3LinearProgress
                            value={tgrCompletenessPct}
                            ariaLabel={t('b2b_faenas.tgr_dual_title')}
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

                    {/* 2 Filas Hairline (#C68346 reservado exclusivamente a falta de Form. 40) */}
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                        {/* Fila 1: Certificado Form. 40 */}
                        <div
                            className={cn(
                                'pl-fib-13 py-fib-13 border-l-[3px] flex items-center justify-between gap-fib-8',
                                missingCertForm40
                                    ? 'border-l-[#C68346]'
                                    : hasCertDoc
                                      ? 'border-l-[#00AEEF]'
                                      : 'border-l-transparent'
                            )}
                        >
                            <div className="min-w-0 space-y-[4px]">
                                <div className="font-mono text-data-dense font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                    {t('b2b_faenas.tgr_slot_cert_title')}
                                </div>
                                <div
                                    className={cn(
                                        'font-mono text-body-main truncate',
                                        certFileName
                                            ? 'text-[#0F172A] dark:text-[#F3F4F6]'
                                            : 'text-[#64748B] dark:text-[#5A6072]'
                                    )}
                                >
                                    {certFileName ||
                                        t('core_common.pending_record', '[Pendiente de registro]')}
                                </div>
                            </div>
                            <div className="flex items-center gap-[4px] shrink-0">
                                {certUrl && (
                                    <button
                                        type="button"
                                        onClick={() => void handleOpenPdfUrl(certUrl)}
                                        title={t('b2b_faenas.btn_open_pdf')}
                                        aria-label={t('b2b_faenas.btn_open_pdf')}
                                        className={cn(FLAT_ICON_BTN, 'text-[#00AEEF]')}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            picture_as_pdf
                                        </span>
                                    </button>
                                )}
                                {canUpload && (
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => certInputRef.current?.click()}
                                        title={
                                            hasCertDoc
                                                ? t('b2b_faenas.tgr_btn_replace_cert')
                                                : t('b2b_faenas.tgr_btn_upload_cert')
                                        }
                                        aria-label={
                                            hasCertDoc
                                                ? t('b2b_faenas.tgr_btn_replace_cert')
                                                : t('b2b_faenas.tgr_btn_upload_cert')
                                        }
                                        className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            upload_file
                                        </span>
                                    </button>
                                )}
                            </div>
                        </div>

                        {/* Fila 2: Comprobante Transacción (neutro si vacío; cobre solo en mismatch RUT) */}
                        <div
                            className={cn(
                                'pl-fib-13 py-fib-13 border-l-[3px] flex items-center justify-between gap-fib-8',
                                hasReceiptRutMismatch
                                    ? 'border-l-[#C68346]'
                                    : hasReceiptDoc
                                      ? 'border-l-[#00AEEF]'
                                      : 'border-l-transparent'
                            )}
                        >
                            <div className="min-w-0 space-y-[4px]">
                                <div className="font-mono text-data-dense font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                    {t('b2b_faenas.tgr_slot_receipt_title')}
                                </div>
                                <div
                                    className={cn(
                                        'font-mono text-body-main truncate',
                                        receiptFileName
                                            ? 'text-[#0F172A] dark:text-[#F3F4F6]'
                                            : 'text-[#64748B] dark:text-[#5A6072]'
                                    )}
                                >
                                    {receiptFileName ||
                                        t('core_common.pending_record', '[Pendiente de registro]')}
                                </div>
                            </div>
                            <div className="flex items-center gap-[4px] shrink-0">
                                {receiptUrl && (
                                    <button
                                        type="button"
                                        onClick={() => void handleOpenPdfUrl(receiptUrl)}
                                        title={t('b2b_faenas.btn_open_pdf')}
                                        aria-label={t('b2b_faenas.btn_open_pdf')}
                                        className={cn(FLAT_ICON_BTN, 'text-[#00AEEF]')}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            picture_as_pdf
                                        </span>
                                    </button>
                                )}
                                {canUpload && (
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => receiptInputRef.current?.click()}
                                        title={
                                            hasReceiptDoc
                                                ? t('b2b_faenas.tgr_btn_replace_receipt')
                                                : t('b2b_faenas.tgr_btn_upload_receipt')
                                        }
                                        aria-label={
                                            hasReceiptDoc
                                                ? t('b2b_faenas.tgr_btn_replace_receipt')
                                                : t('b2b_faenas.tgr_btn_upload_receipt')
                                        }
                                        className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                    >
                                        <span className="material-symbols-outlined text-[22px]">
                                            upload_file
                                        </span>
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>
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
                                        {issue.sourcePage !== null && primaryPdfUrl && (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    void handleOpenPdfUrl(
                                                        primaryPdfUrl,
                                                        issue.sourcePage || undefined
                                                    )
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

export default FaenaPatenteTab;
