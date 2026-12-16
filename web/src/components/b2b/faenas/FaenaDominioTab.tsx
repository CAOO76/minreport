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
    collectClarificationDocsForTab,
    evaluateCdvFreshness,
    FAENAS_FLAT_ICON_BTN,
    formatCasTelemetry,
} from './faenasFormTypes';

export interface FaenaDominioTabProps {
    project: MiningProjectProfile;
    accountId: string;
    tenures: MiningTenure[];
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    readOnly?: boolean;
    renewing?: boolean;
    onRenewCdvPdf?: (file: File, targetTenure?: MiningTenure | null) => Promise<void> | void;
}

export const FaenaDominioTab: React.FC<FaenaDominioTabProps> = ({
    project,
    accountId,
    tenures,
    legalDocuments = [],
    readOnly = false,
    renewing = false,
    onRenewCdvPdf,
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
    const cdvCasTrace = formatCasTelemetry(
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

    const freshness = evaluateCdvFreshness(tenure?.cdvIssueDate);
    const isObsolete =
        freshness.level === 'OBSOLETE_90D' || tenure?.cdvFreshnessStatus === 'OBSOLETE_90D';
    const isAgingCritical = freshness.level === 'AGING_76_90';
    const isAgingAttention =
        freshness.level === 'AGING_61_75' || tenure?.cdvFreshnessStatus === 'AGING_60D';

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

    return (
        <div className="space-y-fib-21 rounded-none shadow-none">
            {/* Barra Única de Documento PDF + Acciones Icon-First */}
            <header className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-13">
                <div className="min-w-0 space-y-[4px]">
                    <div className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_faenas.sec_dominio')}
                    </div>
                    <div className="flex flex-wrap items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                        <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[320px]">
                            {cdvFileName || t('b2b_faenas.tenure_empty')}
                        </span>
                        {cdvCasTrace && (
                            <span className="text-microcopy text-[#475569] dark:text-[#8A93A6] shrink-0">
                                {cdvCasTrace}
                            </span>
                        )}
                    </div>
                </div>

                <div className="flex items-center gap-fib-8 shrink-0">
                    {cdvUrl && (
                        <button
                            type="button"
                            onClick={() => void handleOpenPdf()}
                            title={t('b2b_faenas.btn_open_pdf')}
                            aria-label={t('b2b_faenas.btn_open_pdf')}
                            className={cn(FAENAS_FLAT_ICON_BTN, 'text-[#00AEEF]')}
                        >
                            <span className="material-symbols-outlined text-[20px]">
                                picture_as_pdf
                            </span>
                        </button>
                    )}

                    {!readOnly && onRenewCdvPdf && (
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
                                disabled={renewing}
                                onClick={() => fileInputRef.current?.click()}
                                title={t('b2b_faenas.btn_renew_cdv')}
                                aria-label={t('b2b_faenas.btn_renew_cdv')}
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

            {renewing && <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.reg_digesting')} />}

            {pdfError && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]">
                    {pdfError}
                </div>
            )}

            {/* Selector contextual si existen múltiples pertenencias registradas */}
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

            {/* Excepciones ISA-101 inmediatas (solo visibles si hay desviación) */}
            {!hasCdvDocument && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-start gap-fib-8 font-mono text-data-dense text-[#C68346]">
                    <span className="material-symbols-outlined text-[18px] shrink-0">warning</span>
                    <span>{t('b2b_faenas.cdv_missing_blocking_warn')}</span>
                </div>
            )}

            {tenure && hasCdvDocument && (isObsolete || isAgingCritical || isAgingAttention) && (
                <div
                    className={cn(
                        'pl-fib-13 py-fib-8 border-l-[3px] flex items-center gap-fib-8 font-mono text-data-dense tabular-nums',
                        isObsolete || isAgingCritical
                            ? 'border-l-[#C68346] text-[#C68346]'
                            : 'border-l-[#00AEEF] text-[#00AEEF]'
                    )}
                >
                    <span className="material-symbols-outlined text-[18px]">warning</span>
                    <span>{cdvFreshnessText}</span>
                </div>
            )}

            {tenure && hasConservadorFields && tenure.concessionType === 'EXPLORATION' && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-center gap-fib-8 font-mono text-data-dense text-[#C68346]">
                    <span className="material-symbols-outlined text-[18px]">warning</span>
                    <span>{t('b2b_faenas.tenure_exploration_warn')}</span>
                </div>
            )}

            {tenure && hasConservadorFields && tenure.crsDatum === 'PSAD56' && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#00AEEF] font-mono text-data-dense text-[#00AEEF]">
                    {t('b2b_faenas.tenure_datum_warn')}
                </div>
            )}

            {/* Ficha Registral en Modo Informe Técnico (Canal Conservador Puro) */}
            {!tenure || !hasConservadorFields ? (
                <div className="py-fib-34 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                    {t('b2b_faenas.tenure_empty')}
                </div>
            ) : (
                <div className="space-y-fib-21">
                    <div>
                        <ReportFieldRow
                            label={t('b2b_faenas.tenure_conservador')}
                            value={tenure.conservadorMinas}
                            mono={false}
                        />
                        {tenure.registroTipo && (
                            <ReportFieldRow
                                label={t('b2b_faenas.tenure_registro')}
                                value={tenure.registroTipo}
                            />
                        )}
                        <ReportFieldRow
                            label={`${t('b2b_faenas.tenure_fojas')} / ${t('b2b_faenas.tenure_numero')} / ${t('b2b_faenas.tenure_anio')}`}
                            value={inscriptionRef}
                            copyable={Boolean(inscriptionRef)}
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.tenure_name')}
                            value={
                                tenure.cantidadPertenencias
                                    ? `${tenure.concessionName} (${tenure.cantidadPertenencias})`
                                    : tenure.concessionName
                            }
                            mono={false}
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.tenure_type')}
                            value={t(`b2b_faenas.tenure_type_${tenure.concessionType}`)}
                        />
                        {hasCdvDocument && Boolean(tenure.rolNacionalMinero?.trim()) && (
                            <ReportFieldRow
                                label={t('b2b_faenas.tenure_rol')}
                                value={tenure.rolNacionalMinero}
                                copyable
                            />
                        )}
                        {hasCdvDocument &&
                            typeof tenure.surfaceHa === 'number' &&
                            tenure.surfaceHa > 0 && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.tenure_surface')}
                                    value={`${tenure.surfaceHa.toLocaleString('es-CL')} ha`}
                                />
                            )}
                        <ReportFieldRow
                            label={`${t('b2b_faenas.field_commune')} / ${t('b2b_faenas.tenure_datum')}`}
                            value={
                                [tenure.commune, tenure.region, tenure.crsDatum]
                                    .filter(Boolean)
                                    .join(' · ') || null
                            }
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.tenure_owner_name')}
                            value={tenure.registeredOwnerName}
                            mono={false}
                        />
                        {hasCdvDocument && Boolean(tenure.registeredOwnerTaxId?.trim()) && (
                            <ReportFieldRow
                                label={t('b2b_faenas.tenure_owner_rut')}
                                value={tenure.registeredOwnerTaxId}
                                copyable
                            />
                        )}
                        <ReportFieldRow
                            label={t('b2b_faenas.tenure_cdv_date')}
                            value={tenure.cdvIssueDate ? tenure.cdvIssueDate.slice(0, 10) : null}
                        />
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                            <span className="text-microcopy font-mono uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] shrink-0">
                                {t('b2b_faenas.tenure_cdv_status')}
                            </span>
                            <span
                                className={cn(
                                    'text-data-dense font-mono tabular-nums',
                                    isObsolete || isAgingCritical
                                        ? 'text-[#C68346] font-bold'
                                        : isAgingAttention
                                          ? 'text-[#00AEEF]'
                                          : 'text-[#0F172A] dark:text-[#F3F4F6]'
                                )}
                            >
                                {cdvFreshnessText || t('b2b_faenas.tenure_empty')}
                            </span>
                        </div>
                    </div>

                    {tenure.cdvAdditionalFacts && tenure.cdvAdditionalFacts.length > 0 && (
                        <div className="space-y-fib-8">
                            <h3 className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                {t('b2b_faenas.tenure_additional_facts')}
                            </h3>
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                {tenure.cdvAdditionalFacts.map((fact, idx) => (
                                    <div
                                        key={fact.factId || `${fact.label}_${idx}`}
                                        className={cn(
                                            'pl-fib-13 py-fib-8 border-l-[3px] flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8',
                                            fact.severity === 'CRITICAL'
                                                ? 'border-l-[#C68346]'
                                                : fact.severity === 'ATTENTION'
                                                  ? 'border-l-[#00AEEF]'
                                                  : 'border-l-transparent'
                                        )}
                                    >
                                        <span className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                            {fact.label}
                                        </span>
                                        <div className="flex items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                                            <span className="text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                                {fact.editedValue || fact.value}
                                                {fact.unit ? ` ${fact.unit}` : ''}
                                            </span>
                                            <span className="text-microcopy text-[#94A3B8] dark:text-[#5A6072]">
                                                P.{fact.sourcePage}
                                            </span>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </div>
            )}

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

export default FaenaDominioTab;
