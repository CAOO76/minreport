import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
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
    collectClarificationDocsForTab,
    evaluateCdvFreshness,
    formatIsoToChileanDate,
} from './faenasFormTypes';
import { FaenaEmptyPillarState, FaenaSpecRow } from './FaenaSpecRow';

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
}) => {
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [selectedIdx, setSelectedIdx] = useState(0);
    const [pdfError, setPdfError] = useState<string | null>(null);

    const safeIdx = selectedIdx < tenures.length ? selectedIdx : 0;
    const tenure = tenures[safeIdx] || null;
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

    const hasCdvDocument = Boolean(cdvSha || tenure?.cdvIssueDate);
    const hasConservadorFields = Boolean(
        hasCdvDocument ||
            tenure?.conservadorMinas?.trim() ||
            tenure?.fojas?.trim() ||
            tenure?.numero?.trim() ||
            tenure?.registeredOwnerName?.trim()
    );

    const freshness = evaluateCdvFreshness(tenure?.cdvIssueDate);
    const isObsolete =
        freshness.level === 'OBSOLETE_90D' || tenure?.cdvFreshnessStatus === 'OBSOLETE_90D';
    const isAgingCritical = freshness.level === 'AGING_76_90';
    const isAgingAttention =
        freshness.level === 'AGING_61_75' || tenure?.cdvFreshnessStatus === 'AGING_60D';

    // Porcentaje de frescura vigente 0..90d: 100% si <= 60d (verificado), decae 61..90d, 0% si >90d
    const freshnessProgressPct =
        freshness.ageDays === null
            ? 0
            : isObsolete
              ? 0
              : freshness.ageDays <= 60
                ? 100
                : Math.max(5, Math.round(((90 - freshness.ageDays) / 90) * 100));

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

    const handleOpenPdf = async () => {
        if (!cdvUrl) return;
        setPdfError(null);
        try {
            await openPrivateCasDocument(cdvUrl, accountId || project.tenantId);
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

    const cdvFreshnessText =
        freshness.ageDays === null
            ? null
            : isObsolete
              ? t('b2b_faenas.cdv_obsolete', { days: freshness.ageDays })
              : isAgingCritical || isAgingAttention
                ? t('b2b_faenas.cdv_aging', { days: freshness.ageDays })
                : t('b2b_faenas.cdv_valid', { days: freshness.ageDays });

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

            {/* 61.8% Área Mayor: Ficha Registral CDV + Anotaciones Marginales */}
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

                {!tenure || (!hasCdvDocument && !hasConservadorFields) ? (
                    <FaenaEmptyPillarState
                        uploadLabel={t('b2b_faenas.btn_renew_cdv')}
                        uploading={isBusy}
                        readOnly={readOnly}
                        onUpload={
                            !readOnly && onRenewCdvPdf
                                ? () => fileInputRef.current?.click()
                                : undefined
                        }
                    />
                ) : (
                    <div className="space-y-fib-34">
                        <div>
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_conservador')}
                                value={tenure.conservadorMinas}
                                mono={false}
                            />
                            {tenure.registroTipo && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.tenure_registro')}
                                    value={tenure.registroTipo}
                                />
                            )}
                            <FaenaSpecRow
                                label={`${t('b2b_faenas.tenure_fojas')} / ${t('b2b_faenas.tenure_numero')} / ${t('b2b_faenas.tenure_anio')}`}
                                value={inscriptionRef}
                                copyable={Boolean(inscriptionRef)}
                            />
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_name')}
                                value={
                                    tenure.cantidadPertenencias
                                        ? `${tenure.concessionName} (${tenure.cantidadPertenencias})`
                                        : tenure.concessionName
                                }
                                mono={false}
                            />
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_type')}
                                value={t(`b2b_faenas.tenure_type_${tenure.concessionType}`)}
                                exception={
                                    tenure.concessionType === 'EXPLORATION' ? 'critical' : null
                                }
                            />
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
                                        value={`${tenure.surfaceHa.toLocaleString('es-CL')} ha`}
                                    />
                                )}
                            <FaenaSpecRow
                                label={`${t('b2b_faenas.field_commune')} / ${t('b2b_faenas.tenure_datum')}`}
                                value={
                                    [tenure.commune, tenure.region, tenure.crsDatum]
                                        .filter(Boolean)
                                        .join(' · ') || null
                                }
                            />
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_owner_name')}
                                value={tenure.registeredOwnerName}
                                mono={false}
                            />
                            {hasCdvDocument && Boolean(tenure.registeredOwnerTaxId?.trim()) && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.tenure_owner_rut')}
                                    value={tenure.registeredOwnerTaxId}
                                    copyable
                                />
                            )}
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_cdv_date')}
                                value={
                                    tenure.cdvIssueDate
                                        ? formatIsoToChileanDate(tenure.cdvIssueDate) ||
                                          tenure.cdvIssueDate.slice(0, 10)
                                        : null
                                }
                            />
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_cdv_status')}
                                value={cdvFreshnessText}
                                exception={
                                    isObsolete || isAgingCritical
                                        ? 'critical'
                                        : isAgingAttention
                                          ? 'attention'
                                          : null
                                }
                            />
                        </div>

                        {tenure.cdvAdditionalFacts && tenure.cdvAdditionalFacts.length > 0 && (
                            <section>
                                <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    {t('b2b_faenas.tenure_additional_facts')}
                                </h3>
                                <div>
                                    {tenure.cdvAdditionalFacts.map((fact, idx) => (
                                        <FaenaSpecRow
                                            key={fact.factId || `${fact.label}_${idx}`}
                                            label={fact.label}
                                            value={`${fact.editedValue || fact.value}${fact.unit ? ` ${fact.unit}` : ''}`}
                                            exception={
                                                fact.severity === 'CRITICAL'
                                                    ? 'critical'
                                                    : fact.severity === 'ATTENTION'
                                                      ? 'attention'
                                                      : null
                                            }
                                            action={
                                                <span className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                                                    P.{fact.sourcePage}
                                                </span>
                                            }
                                        />
                                    ))}
                                </div>
                            </section>
                        )}
                    </div>
                )}
            </section>

            {/* 38.2% Panel Derecho: PDF Fuente + Frescura 0..90d + Aclaraciones */}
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
                                    title={t('b2b_faenas.reprocess_cas_title', 'Re-procesar documento')}
                                    aria-label={t('b2b_faenas.reprocess_cas_title', 'Re-procesar documento')}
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

                    <div className="font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6] break-words">
                        {cdvFileName || (
                            <span className="text-[#64748B] dark:text-[#5A6072]">
                                {t('core_common.pending_record', '[Pendiente de registro]')}
                            </span>
                        )}
                    </div>

                    {/* Indicador M3LinearProgress 4px de frescura 0..90 días */}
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
