import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import { ReportFieldRow } from '../../common/ReportBlockEditable';
import {
    buildTenantCasPdfUrl,
    openPrivateCasDocument,
} from '../../common/SecureCasThumbnail';
import type {
    MiningProjectProfile,
    MiningTenure,
} from '../../../contracts/mining-projects.contracts';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import {
    cleanTaxIdSimple,
    collectClarificationDocsForTab,
    evaluateCdvTgrMismatch,
    evaluateTgrPatentClientStatus,
    FAENAS_FLAT_ICON_BTN,
    formatCasTelemetry,
    formatClpAmount,
    formatIsoToChileanDate,
    formatTgrInscriptionRef,
} from './faenasFormTypes';

export interface FaenaPatenteTabProps {
    project: MiningProjectProfile;
    accountId: string;
    tenures: MiningTenure[];
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    readOnly?: boolean;
    uploading?: boolean;
    onUploadTgrPatentPdf?: (file: File, targetTenure?: MiningTenure | null) => Promise<void> | void;
}

export const FaenaPatenteTab: React.FC<FaenaPatenteTabProps> = ({
    project,
    accountId,
    tenures,
    legalDocuments = [],
    readOnly = false,
    uploading = false,
    onUploadTgrPatentPdf,
}) => {
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [selectedIdx, setSelectedIdx] = useState(0);
    const [pdfError, setPdfError] = useState<string | null>(null);

    const safeIdx = selectedIdx < tenures.length ? selectedIdx : 0;
    const tenure = tenures[safeIdx] || null;
    const tgrLegalDoc =
        legalDocuments.find((d) => d.documentCategory === 'PATENTE_TGR') || null;

    const tgrSha = tenure?.tgrPatentCasSha256 || tgrLegalDoc?.casSha256 || null;
    const receiptSha = tenure?.tgrReceiptCasSha256 || null;
    const isSoloComprobante =
        tenure?.tgrDocumentSubtype === 'COMPROBANTE_TRANSACCION' &&
        (!receiptSha || receiptSha === tgrSha);
    const showDedicatedReceiptSection = Boolean(
        receiptSha && (!isSoloComprobante || receiptSha !== tgrSha)
    );

    const effectiveMainSha = tgrSha || (!showDedicatedReceiptSection ? receiptSha : null);
    const tgrUrl =
        tenure?.tgrPatentDownloadUrl ||
        (effectiveMainSha
            ? buildTenantCasPdfUrl(accountId || project.tenantId, effectiveMainSha)
            : null);
    const tgrFileName =
        tenure?.tgrPatentFileName ||
        (isSoloComprobante ? tenure?.tgrReceiptFilename : null) ||
        tgrLegalDoc?.originalFilename ||
        (effectiveMainSha ? `TGR_${effectiveMainSha.slice(0, 8)}.pdf` : null);
    const tgrTrace = formatCasTelemetry(
        tenure?.tgrPatentOriginalBytes ??
            (isSoloComprobante ? tenure?.tgrReceiptOriginalBytes : undefined) ??
            tgrLegalDoc?.originalBytes,
        tenure?.tgrPatentOptimizedBytes ??
            (isSoloComprobante ? tenure?.tgrReceiptOptimizedBytes : undefined) ??
            tgrLegalDoc?.optimizedBytes,
        tenure?.tgrPatentSavingsPct ??
            (isSoloComprobante ? tenure?.tgrReceiptSavingsPct : undefined) ??
            tgrLegalDoc?.savingsPct
    );

    const receiptUrl = receiptSha
        ? buildTenantCasPdfUrl(accountId || project.tenantId, receiptSha)
        : null;
    const receiptFileName =
        tenure?.tgrReceiptFilename ||
        (receiptSha ? `TGR_${receiptSha.slice(0, 8)}.pdf` : null);
    const receiptTrace = formatCasTelemetry(
        tenure?.tgrReceiptOriginalBytes,
        tenure?.tgrReceiptOptimizedBytes,
        tenure?.tgrReceiptSavingsPct
    );

    const certTaxClean = cleanTaxIdSimple(tenure?.tgrPayerTaxId);
    const receiptTaxClean = cleanTaxIdSimple(tenure?.tgrReceiptPayerTaxId);
    const hasReceiptRutMismatch = Boolean(
        showDedicatedReceiptSection &&
            certTaxClean &&
            receiptTaxClean &&
            certTaxClean !== receiptTaxClean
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
        effectiveMainSha ||
            receiptSha ||
            paidYears.length > 0 ||
            tenure?.tgrPatentPaymentDate ||
            tenure?.tgrPatentFolio ||
            tenure?.tgrReceiptPaymentDate ||
            tenure?.tgrReceiptFolio
    );
    const isMissingPatent = !hasTgrRecord || patentEval.status === 'MISSING';
    const isOverdue =
        hasTgrRecord &&
        (patentEval.status === 'OVERDUE' || tenure?.tgrPatentStatus === 'OVERDUE');
    const isDueMarch = hasTgrRecord && patentEval.status === 'DUE_MARCH';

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

    const handleOpenClarificationPdf = async (casSha256: string) => {
        if (!casSha256) return;
        const url = buildTenantCasPdfUrl(accountId || project.tenantId, casSha256);
        await handleOpenPdfUrl(url);
    };

    const handleOpenPdfUrl = async (url?: string | null) => {
        if (!url) return;
        setPdfError(null);
        try {
            await openPrivateCasDocument(url, accountId || project.tenantId);
        } catch {
            setPdfError(t('b2b_faenas.err_open_pdf'));
        }
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || !onUploadTgrPatentPdf) return;
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setPdfError(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setPdfError(null);
        void onUploadTgrPatentPdf(file, tenure);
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
        tenure?.tgrPatentCommune
            ? [tenure.tgrPatentCommune, tenure.region].filter(Boolean).join(' · ')
            : null;

    const rolValue = tenure?.rolNacionalMinero?.trim() || null;
    const surfaceValue =
        typeof tenure?.surfaceHa === 'number' && tenure.surfaceHa > 0
            ? `${tenure.surfaceHa.toLocaleString('es-CL')} ha`
            : null;

    const certOwnerRutVal = [
        tenure?.tgrPayerName?.trim() || null,
        tenure?.tgrPayerTaxId?.trim() || null,
    ]
        .filter(Boolean)
        .join(' · ');
    const certInscriptionVal = tenure
        ? formatTgrInscriptionRef({
              registroTipo: tenure.tgrRegistroTipo,
              fojas: tenure.tgrFojas,
              numero: tenure.tgrNumero,
              anio: tenure.tgrAnio,
              conservadorComuna: tenure.tgrConservadorComuna,
          })
        : null;
    const certSurfaceClaimsVal = [
        surfaceValue,
        typeof tenure?.tgrCantidadPertenencias === 'number' && tenure.tgrCantidadPertenencias > 0
            ? `${tenure.tgrCantidadPertenencias} pert.`
            : null,
    ]
        .filter(Boolean)
        .join(' · ');
    const certTotalPaidVal = formatClpAmount(tenure?.tgrTotalPagadoClp);
    const certTasaRebajaVal = [
        tenure?.tgrTasaAnual?.trim() || null,
        hasTgrRecord && tenure?.tgrPatentReducedBenefit === true
            ? t('b2b_faenas.patent_reduced_art142_short')
            : null,
    ]
        .filter(Boolean)
        .join(' · ');
    const certSancionVal = formatClpAmount(tenure?.tgrSancionArt149Clp);

    const soloReceiptDueAmparoVal = [
        formatIsoToChileanDate(tenure?.tgrReceiptDueDate),
        tenure?.tgrReceiptPaidYear
            ? `${tenure.tgrReceiptPaidYear} · 01-03-${tenure.tgrReceiptPaidYear} ➔ 28-02-${tenure.tgrReceiptPaidYear + 1}`
            : amparoRange,
    ]
        .filter(Boolean)
        .join(' · ');
    const soloReceiptRut =
        tenure?.tgrReceiptPayerTaxId?.trim() || tenure?.tgrPayerTaxId?.trim() || null;
    const soloReceiptFolio =
        tenure?.tgrReceiptFolio?.trim() || tenure?.tgrPatentFolio?.trim() || null;
    const soloReceiptPayDate =
        tenure?.tgrReceiptPaymentDate?.slice(0, 10) ||
        tenure?.tgrPatentPaymentDate?.slice(0, 10) ||
        null;
    const soloReceiptTotalPaid = formatClpAmount(
        tenure?.tgrReceiptTotalPaidClp ?? tenure?.tgrTotalPagadoClp
    );

    const hasAnyCertFields = Boolean(
        certOwnerRutVal ||
            rolValue ||
            tenure?.tgrPatentConcessionName ||
            certInscriptionVal ||
            certSurfaceClaimsVal ||
            tenure?.tgrUbicacionPertenencia ||
            tgrLocationValue ||
            tenure?.tgrPatentFolio ||
            amparoRange ||
            paidYears.length > 0 ||
            tenure?.tgrPatentPaymentDate ||
            certTotalPaidVal ||
            certTasaRebajaVal ||
            certSancionVal ||
            tenure?.tgrCertificateNumber
    );

    const hasAnySoloReceiptFields = Boolean(
        soloReceiptRut ||
            soloReceiptFolio ||
            soloReceiptDueAmparoVal ||
            soloReceiptPayDate ||
            soloReceiptTotalPaid ||
            tenure?.tgrReceiptBankInstitution ||
            tenure?.tgrReceiptTransactionId
    );

    return (
        <div className="space-y-fib-21 rounded-none shadow-none">
            <header className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-13">
                <div className="min-w-0 space-y-[4px]">
                    <div className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] flex items-center gap-fib-8">
                        <span className="material-symbols-outlined text-[16px]">receipt_long</span>
                        <span>{t('b2b_faenas.sec_patente')}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                        <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[320px]">
                            {tgrFileName || t('b2b_faenas.tenure_empty')}
                        </span>
                        {tgrTrace && (
                            <span className="text-microcopy text-[#475569] dark:text-[#8A93A6] shrink-0">
                                {tgrTrace}
                            </span>
                        )}
                    </div>
                </div>

                <div className="flex items-center gap-fib-8 shrink-0">
                    {tgrUrl && (
                        <button
                            type="button"
                            onClick={() => void handleOpenPdfUrl(tgrUrl)}
                            title={t('b2b_faenas.btn_open_pdf')}
                            aria-label={t('b2b_faenas.btn_open_pdf')}
                            className={cn(FAENAS_FLAT_ICON_BTN, 'text-[#00AEEF]')}
                        >
                            <span className="material-symbols-outlined text-[20px]">
                                picture_as_pdf
                            </span>
                        </button>
                    )}

                    {!readOnly && onUploadTgrPatentPdf && (
                        <>
                            <input
                                ref={fileInputRef}
                                type="file"
                                accept="application/pdf,.pdf"
                                onChange={handleFileChange}
                                className="hidden"
                            />
                            <button
                                type="button"
                                disabled={uploading}
                                onClick={() => fileInputRef.current?.click()}
                                title={t('b2b_faenas.btn_upload_tgr')}
                                aria-label={t('b2b_faenas.btn_upload_tgr')}
                                className={cn(FAENAS_FLAT_ICON_BTN, 'text-[#C68346]')}
                            >
                                <span className="material-symbols-outlined text-[20px]">
                                    upload_file
                                </span>
                            </button>
                        </>
                    )}
                </div>
            </header>

            {uploading && (
                <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.tab_patente')} />
            )}

            {pdfError && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]">
                    {pdfError}
                </div>
            )}

            {tenures.length > 1 && (
                <div className="flex items-center gap-fib-8 overflow-x-auto border-b border-[#E2E8F0] dark:border-[#12151C]">
                    {tenures.map((item, idx) => (
                        <button
                            key={item.tenureId || `${item.concessionName}_${idx}`}
                            type="button"
                            onClick={() => setSelectedIdx(idx)}
                            className={cn(
                                'min-h-[40px] px-fib-13 font-mono text-microcopy uppercase whitespace-nowrap bg-transparent border-0 border-b-2 cursor-pointer rounded-none shadow-none transition-colors',
                                idx === safeIdx
                                    ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                    : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                            )}
                        >
                            {item.concessionName || `#${idx + 1}`}
                        </button>
                    ))}
                </div>
            )}

            {isMissingPatent && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-start gap-fib-8 font-mono text-data-dense text-[#C68346]">
                    <span className="material-symbols-outlined text-[18px] shrink-0">warning</span>
                    <span>{t('b2b_faenas.patent_missing_warn')}</span>
                </div>
            )}

            {isOverdue && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-start gap-fib-8 font-mono text-data-dense text-[#C68346]">
                    <span className="material-symbols-outlined text-[18px] shrink-0">gavel</span>
                    <span>
                        {t('b2b_faenas.patent_overdue_warn', {
                            year: patentEval.requiredYear,
                        })}
                    </span>
                </div>
            )}

            {isDueMarch && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#00AEEF] flex items-start gap-fib-8 font-mono text-data-dense text-[#00AEEF]">
                    <span className="material-symbols-outlined text-[18px] shrink-0">
                        receipt_long
                    </span>
                    <span>
                        {t('b2b_faenas.patent_due_march_warn', {
                            year: patentEval.requiredYear,
                        })}
                    </span>
                </div>
            )}

            {cdvMismatch.hasMismatch && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-start gap-fib-8 font-mono text-data-dense text-[#C68346]">
                    <span className="material-symbols-outlined text-[18px] shrink-0">warning</span>
                    <span>
                        {t('b2b_faenas.patent_cdv_mismatch_warn', {
                            tgrName: tenure?.tgrPatentConcessionName || '—',
                            cdvName: tenure?.concessionName || '—',
                        })}
                    </span>
                </div>
            )}

            {hasReceiptRutMismatch && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-start gap-fib-8 font-mono text-data-dense text-[#C68346]">
                    <span className="material-symbols-outlined text-[18px] shrink-0">warning</span>
                    <span>
                        {t('b2b_faenas.patent_receipt_rut_mismatch_warn', {
                            receiptRut: tenure?.tgrReceiptPayerTaxId || '—',
                            certRut: tenure?.tgrPayerTaxId || '—',
                        })}
                    </span>
                </div>
            )}

            {isSoloComprobante ? (
                hasAnySoloReceiptFields ? (
                    <div className="space-y-fib-8">
                        <div className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-microcopy uppercase tracking-wider text-[#00AEEF] flex items-center gap-fib-8">
                            <span className="material-symbols-outlined text-[16px]">
                                receipt_long
                            </span>
                            <span>{t('b2b_faenas.tgr_subtype_comprobante')}</span>
                        </div>
                        <div>
                            {soloReceiptRut && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.patent_payer_rut')}
                                    value={soloReceiptRut}
                                    copyable
                                />
                            )}
                            {soloReceiptFolio && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.patent_folio')}
                                    value={soloReceiptFolio}
                                    copyable
                                />
                            )}
                            {soloReceiptDueAmparoVal && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.patent_due_amparo')}
                                    value={soloReceiptDueAmparoVal}
                                />
                            )}
                            {soloReceiptPayDate && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.patent_payment_date')}
                                    value={soloReceiptPayDate}
                                />
                            )}
                            {soloReceiptTotalPaid && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.patent_total_paid_clp')}
                                    value={soloReceiptTotalPaid}
                                />
                            )}
                            {tenure?.tgrReceiptBankInstitution?.trim() && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.patent_bank_institution')}
                                    value={tenure.tgrReceiptBankInstitution.trim()}
                                    mono={false}
                                />
                            )}
                            {tenure?.tgrReceiptTransactionId?.trim() && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.patent_transaction_id')}
                                    value={tenure.tgrReceiptTransactionId.trim()}
                                    copyable
                                />
                            )}
                        </div>
                    </div>
                ) : (
                    <div className="py-fib-21 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                        {t('b2b_faenas.tenure_empty')}
                    </div>
                )
            ) : hasAnyCertFields ? (
                <div className="space-y-fib-8">
                    {(tenure?.tgrDocumentSubtype === 'CERTIFICADO_PAGO' ||
                        tenure?.tgrCertificateNumber) && (
                        <div className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-microcopy uppercase tracking-wider text-[#00AEEF] flex items-center gap-fib-8">
                            <span className="material-symbols-outlined text-[16px]">
                                receipt_long
                            </span>
                            <span>{t('b2b_faenas.tgr_subtype_certificado')}</span>
                        </div>
                    )}
                    <div>
                        {certOwnerRutVal && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_payer_owner_rut')}
                                value={certOwnerRutVal}
                                mono={false}
                            />
                        )}
                        {rolValue && (
                            <ReportFieldRow
                                label={t('b2b_faenas.tenure_rol')}
                                value={rolValue}
                                copyable
                            />
                        )}
                        {tenure?.tgrPatentConcessionName?.trim() && (
                            <ReportFieldRow
                                label={t('b2b_faenas.tenure_name')}
                                value={tenure.tgrPatentConcessionName.trim()}
                                mono={false}
                            />
                        )}
                        {certInscriptionVal && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_inscription_tgr')}
                                value={certInscriptionVal}
                            />
                        )}
                        {certSurfaceClaimsVal && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_surface_claims')}
                                value={certSurfaceClaimsVal}
                            />
                        )}
                        {tenure?.tgrUbicacionPertenencia?.trim() && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_ubicacion')}
                                value={tenure.tgrUbicacionPertenencia.trim()}
                                mono={false}
                            />
                        )}
                        {tgrLocationValue && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_commune_region')}
                                value={tgrLocationValue}
                                mono={false}
                            />
                        )}
                        {tenure?.tgrPatentFolio?.trim() && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_folio')}
                                value={tenure.tgrPatentFolio.trim()}
                                copyable
                            />
                        )}
                        {amparoRange && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_last_year_amparo')}
                                value={amparoRange}
                            />
                        )}
                        {paidYears.length > 0 && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_paid_years')}
                                value={paidYears.join(', ')}
                            />
                        )}
                        {tenure?.tgrPatentPaymentDate && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_payment_date')}
                                value={tenure.tgrPatentPaymentDate.slice(0, 10)}
                            />
                        )}
                        {certTotalPaidVal && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_total_paid')}
                                value={certTotalPaidVal}
                            />
                        )}
                        {certTasaRebajaVal && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_tasa_rebaja')}
                                value={certTasaRebajaVal}
                            />
                        )}
                        {certSancionVal && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_sancion_art149')}
                                value={certSancionVal}
                            />
                        )}
                        {tenure?.tgrCertificateNumber?.trim() && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_cert_number')}
                                value={tenure.tgrCertificateNumber.trim()}
                                copyable
                            />
                        )}
                    </div>
                </div>
            ) : (
                !showDedicatedReceiptSection && (
                    <div className="py-fib-21 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                        {t('b2b_faenas.tenure_empty')}
                    </div>
                )
            )}

            {showDedicatedReceiptSection && tenure && (
                <section className="pt-fib-21 border-t border-[#E2E8F0] dark:border-[#12151C] space-y-fib-13">
                    <div className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-13">
                        <div className="min-w-0 space-y-[4px]">
                            <div className="font-mono text-microcopy uppercase tracking-wider text-[#00AEEF] flex items-center gap-fib-8">
                                <span className="material-symbols-outlined text-[16px]">
                                    receipt_long
                                </span>
                                <span>{t('b2b_faenas.patent_receipt_section_title')}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                                <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[320px]">
                                    {receiptFileName}
                                </span>
                                {receiptTrace && (
                                    <span className="text-microcopy text-[#475569] dark:text-[#8A93A6] shrink-0">
                                        {receiptTrace}
                                    </span>
                                )}
                            </div>
                        </div>

                        {receiptUrl && (
                            <button
                                type="button"
                                onClick={() => void handleOpenPdfUrl(receiptUrl)}
                                title={t('b2b_faenas.btn_open_pdf')}
                                aria-label={t('b2b_faenas.btn_open_pdf')}
                                className={cn(FAENAS_FLAT_ICON_BTN, 'text-[#00AEEF] shrink-0')}
                            >
                                <span className="material-symbols-outlined text-[20px]">
                                    picture_as_pdf
                                </span>
                            </button>
                        )}
                    </div>

                    <div>
                        {tenure.tgrReceiptPayerTaxId?.trim() && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_payer_rut')}
                                value={tenure.tgrReceiptPayerTaxId.trim()}
                                copyable
                            />
                        )}
                        {tenure.tgrReceiptFolio?.trim() && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_folio')}
                                value={tenure.tgrReceiptFolio.trim()}
                                copyable
                            />
                        )}
                        {(tenure.tgrReceiptDueDate || tenure.tgrReceiptPaidYear) && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_due_amparo')}
                                value={[
                                    formatIsoToChileanDate(tenure.tgrReceiptDueDate),
                                    tenure.tgrReceiptPaidYear
                                        ? `${tenure.tgrReceiptPaidYear} · 01-03-${tenure.tgrReceiptPaidYear} ➔ 28-02-${tenure.tgrReceiptPaidYear + 1}`
                                        : null,
                                ]
                                    .filter(Boolean)
                                    .join(' · ')}
                            />
                        )}
                        {tenure.tgrReceiptPaymentDate && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_payment_date')}
                                value={tenure.tgrReceiptPaymentDate.slice(0, 10)}
                            />
                        )}
                        {formatClpAmount(tenure.tgrReceiptTotalPaidClp) && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_total_paid_clp')}
                                value={formatClpAmount(tenure.tgrReceiptTotalPaidClp)}
                            />
                        )}
                        {tenure.tgrReceiptBankInstitution?.trim() && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_bank_institution')}
                                value={tenure.tgrReceiptBankInstitution.trim()}
                                mono={false}
                            />
                        )}
                        {tenure.tgrReceiptTransactionId?.trim() && (
                            <ReportFieldRow
                                label={t('b2b_faenas.patent_transaction_id')}
                                value={tenure.tgrReceiptTransactionId.trim()}
                                copyable
                            />
                        )}
                    </div>
                </section>
            )}

            <footer className="pt-fib-13 border-t border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-8 font-mono text-data-dense">
                <div className="flex items-center gap-fib-8 text-[#475569] dark:text-[#8A93A6]">
                    <span className="material-symbols-outlined text-[16px]">gavel</span>
                    <span className="text-microcopy uppercase tracking-wider">
                        {t('b2b_faenas.patent_auction_radar_label')}
                    </span>
                </div>
                <span className="text-[#94A3B8] dark:text-[#5A6072]">
                    {t('b2b_faenas.design_pending_tag')}
                </span>
            </footer>

            {clarificationItems.length > 0 && (
                <section className="space-y-fib-8">
                    <h3 className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                        {t('b2b_faenas.sec_clarification_docs')}
                    </h3>
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                        {clarificationItems.map((item) => {
                            const isResolved = item.resolutionStatus === 'RESOLVED_BY_DOC';
                            const weightTrace = formatCasTelemetry(
                                item.originalBytes,
                                item.optimizedBytes,
                                item.savingsPct
                            );
                            return (
                                <div
                                    key={item.key}
                                    className={cn(
                                        'pl-fib-13 py-fib-8 border-l-[3px] flex flex-wrap items-center justify-between gap-fib-8',
                                        isResolved ? 'border-l-[#00AEEF]' : 'border-l-[#C68346]'
                                    )}
                                >
                                    <div className="min-w-0 space-y-[2px]">
                                        <div className="flex flex-wrap items-center gap-fib-8 font-mono text-data-dense">
                                            <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[300px]">
                                                {item.title}
                                            </span>
                                            <span
                                                className={cn(
                                                    'text-microcopy font-bold uppercase',
                                                    isResolved
                                                        ? 'text-[#00AEEF]'
                                                        : 'text-[#C68346]'
                                                )}
                                            >
                                                {isResolved
                                                    ? t(
                                                          'b2b_faenas.clarification_status_resolved_short'
                                                      )
                                                    : t(
                                                          'b2b_faenas.clarification_status_pending_short'
                                                      )}
                                            </span>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-fib-8 font-mono text-microcopy text-[#475569] dark:text-[#8A93A6] tabular-nums">
                                            <span>{item.linkedAlertCode}</span>
                                            {weightTrace && <span>{weightTrace}</span>}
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
                                            className={cn(
                                                FAENAS_FLAT_ICON_BTN,
                                                'text-[#00AEEF] shrink-0'
                                            )}
                                        >
                                            <span className="material-symbols-outlined text-[20px]">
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
        </div>
    );
};

export default FaenaPatenteTab;
