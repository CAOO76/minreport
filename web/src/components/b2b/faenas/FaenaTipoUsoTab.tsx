import React, { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import { ReportFieldRow } from '../../common/ReportBlockEditable';
import {
    buildTenantCasPdfUrl,
    openPrivateCasDocument,
} from '../../common/SecureCasThumbnail';
import type {
    DynamicContractDigest,
    DynamicContractFact,
    DynamicExtractedDeadline,
    MiningProjectProfile,
    MiningTenure,
} from '../../../contracts/mining-projects.contracts';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import {
    collectClarificationDocsForTab,
    computeDaysUntilIso,
    FAENAS_FLAT_ICON_BTN,
    formatCasTelemetry,
    isIsoDateExpired,
    isPrivateEconomicFact,
} from './faenasFormTypes';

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
    onUploadThirdPartyPdf?: (file: File, targetTenure?: MiningTenure | null) => Promise<void> | void;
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
    onUploadThirdPartyPdf,
}) => {
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [pdfError, setPdfError] = useState<string | null>(null);

    const primaryTenure = tenures[0] || null;
    const thirdParty = primaryTenure?.thirdPartyContract || null;
    const thirdPartyDigest =
        digests.find((d) => d.documentCategory === 'CONTRATO_TERCERO') || null;
    const thirdPartyLegalDoc =
        legalDocuments.find((d) => d.documentCategory === 'CONTRATO_TERCERO') || null;

    const isOwn =
        Boolean(project.ownershipSummary?.isOwn) ||
        (!thirdParty &&
            (!primaryTenure || primaryTenure.exploitationTitleType === 'OWNED'));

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
    const contractCasTrace = formatCasTelemetry(
        thirdParty?.originalBytes ??
            thirdPartyDigest?.originalBytes ??
            thirdPartyLegalDoc?.originalBytes,
        thirdParty?.optimizedBytes ??
            thirdPartyDigest?.optimizedBytes ??
            thirdPartyLegalDoc?.optimizedBytes,
        thirdParty?.savingsPct ??
            thirdPartyDigest?.savingsPct ??
            thirdPartyLegalDoc?.savingsPct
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

    const renderClarificationSection = () => {
        if (clarificationItems.length === 0) return null;
        return (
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
                                                isResolved ? 'text-[#00AEEF]' : 'text-[#C68346]'
                                            )}
                                        >
                                            {isResolved
                                                ? t('b2b_faenas.clarification_status_resolved_short')
                                                : t('b2b_faenas.clarification_status_pending_short')}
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
                                        className={cn(FAENAS_FLAT_ICON_BTN, 'text-[#00AEEF] shrink-0')}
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
        );
    };

    const handleOpenPdf = async () => {
        if (!contractUrl) return;
        setPdfError(null);
        try {
            await openPrivateCasDocument(contractUrl, accountId || project.tenantId);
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

    if (isOwn) {
        const ownerName =
            primaryTenure?.registeredOwnerName ||
            project.ownershipSummary?.registeredOwnerName ||
            accountName ||
            null;
        const ownerRut = primaryTenure?.registeredOwnerTaxId || accountTaxId || null;

        return (
            <div className="space-y-fib-21 rounded-none shadow-none">
                <header className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                    <div className="pl-fib-13 border-l-[3px] border-l-[#00AEEF] flex items-center gap-fib-13 min-w-0">
                        <span className="material-symbols-outlined text-[20px] text-[#00AEEF] shrink-0">
                            verified
                        </span>
                        <div className="min-w-0">
                            <div className="font-mono text-microcopy font-bold uppercase tracking-wider text-[#00AEEF]">
                                {t('b2b_faenas.owned_verified_title')}
                            </div>
                            <div className="font-mono text-microcopy text-[#475569] dark:text-[#8A93A6] truncate">
                                {t('b2b_faenas.owned_absorbed_meta')}
                            </div>
                        </div>
                    </div>

                    {!readOnly && onUploadThirdPartyPdf && (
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
                                title={t('b2b_faenas.btn_switch_third_party')}
                                aria-label={t('b2b_faenas.btn_switch_third_party')}
                                className={FAENAS_FLAT_ICON_BTN}
                            >
                                <span className="material-symbols-outlined text-[20px]">
                                    upload_file
                                </span>
                            </button>
                        </>
                    )}
                </header>

                {uploading && (
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.reg_digesting')} />
                )}

                {pdfError && (
                    <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]">
                        {pdfError}
                    </div>
                )}

                <div>
                    <ReportFieldRow
                        label={t('b2b_faenas.field_title_type')}
                        value={t('b2b_faenas.title_OWNED')}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.tenure_owner_name')}
                        value={ownerName}
                        mono={false}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.tenure_owner_rut')}
                        value={ownerRut}
                        copyable={Boolean(ownerRut)}
                    />
                    {primaryTenure?.concessionName && (
                        <ReportFieldRow
                            label={t('b2b_faenas.tenure_name')}
                            value={primaryTenure.concessionName}
                            mono={false}
                        />
                    )}
                    {primaryTenure?.rolNacionalMinero && (
                        <ReportFieldRow
                            label={t('b2b_faenas.tenure_rol')}
                            value={primaryTenure.rolNacionalMinero}
                            copyable
                        />
                    )}
                </div>

                {renderClarificationSection()}
            </div>
        );
    }

    const contractExpired = isIsoDateExpired(thirdParty?.endDate);
    const titleTypeKey =
        thirdParty?.contractType || primaryTenure?.exploitationTitleType || 'OTHER_NOTARIZED_TITLE';
    const titleLabel =
        thirdParty?.customTitleLabel ||
        t(`b2b_faenas.title_${titleTypeKey}`, titleTypeKey);

    const validityDisplay = thirdParty?.isIndefinite
        ? `${thirdParty.startDate ? `${thirdParty.startDate.slice(0, 10)} ➔ ` : ''}${t('b2b_faenas.field_indefinite')}`
        : [
              thirdParty?.startDate ? thirdParty.startDate.slice(0, 10) : null,
              thirdParty?.endDate ? thirdParty.endDate.slice(0, 10) : null,
          ]
              .filter(Boolean)
              .join(' ➔ ') || null;

    const notaryDisplay = [
        thirdParty?.notaryOrRegistryRef || null,
        thirdParty?.repertorioNumber ? `Rep. ${thirdParty.repertorioNumber}` : null,
        thirdParty?.notarizationDate ? thirdParty.notarizationDate.slice(0, 10) : null,
    ]
        .filter(Boolean)
        .join(' · ');

    return (
        <div className="space-y-fib-21 rounded-none shadow-none">
            {/* Barra Única de Documento Tercero + Acciones Icon-First */}
            <header className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-13">
                <div className="min-w-0 space-y-[4px]">
                    <div className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_faenas.third_party_title')} · {titleLabel}
                    </div>
                    <div className="flex flex-wrap items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                        <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[320px]">
                            {contractFileName || t('b2b_faenas.tenure_empty')}
                        </span>
                        {contractCasTrace && (
                            <span className="text-microcopy text-[#475569] dark:text-[#8A93A6] shrink-0">
                                {contractCasTrace}
                            </span>
                        )}
                    </div>
                </div>

                <div className="flex items-center gap-fib-8 shrink-0">
                    {contractUrl && (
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

                    {!readOnly && onUploadThirdPartyPdf && (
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
                                title={t('b2b_faenas.btn_upload_third_party')}
                                aria-label={t('b2b_faenas.btn_upload_third_party')}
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
                <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.reg_digesting')} />
            )}

            {pdfError && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]">
                    {pdfError}
                </div>
            )}

            {contractExpired && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-center gap-fib-8 font-mono text-data-dense text-[#C68346]">
                    <span className="material-symbols-outlined text-[18px]">warning</span>
                    <span>
                        {t('b2b_faenas.status_TITLE_EXPIRED')} ·{' '}
                        {thirdParty?.endDate?.slice(0, 10)}
                    </span>
                </div>
            )}

            {/* Ficha Jurídica Base */}
            <div>
                <ReportFieldRow
                    label={t('b2b_faenas.field_title_type')}
                    value={titleLabel}
                />
                <ReportFieldRow
                    label={t('b2b_faenas.field_grantor')}
                    value={thirdParty?.grantorName || null}
                    mono={false}
                />
                <ReportFieldRow
                    label={t('b2b_faenas.field_grantor_rut')}
                    value={thirdParty?.grantorTaxId || null}
                    copyable={Boolean(thirdParty?.grantorTaxId)}
                />
                <ReportFieldRow
                    label={t('b2b_faenas.field_notary_ref')}
                    value={notaryDisplay || null}
                    mono={false}
                />
                <ReportFieldRow
                    label={t('b2b_faenas.field_contract_validity')}
                    value={validityDisplay}
                />
                <ReportFieldRow
                    label={t('b2b_faenas.field_effective_expiry')}
                    value={
                        project.effectiveLegalExpiryDate
                            ? project.effectiveLegalExpiryDate.slice(0, 10)
                            : null
                    }
                />
                <ReportFieldRow
                    label={t('b2b_faenas.field_hipotecas')}
                    value={
                        thirdParty
                            ? thirdParty.hipotecasInscribed
                                ? t('b2b_faenas.yes_label')
                                : t('b2b_faenas.no_label')
                            : null
                    }
                />
                {thirdParty?.executiveSummary && (
                    <ReportFieldRow
                        label={t('b2b_faenas.field_executive_summary')}
                        value={thirdParty.executiveSummary}
                        mono={false}
                    />
                )}
            </div>

            {/* Nota de segregación operacional para cláusulas económicas privadas */}
            {hidePrivateEconomicTerms && hiddenEconomicCount > 0 && (
                <div className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-microcopy text-[#94A3B8] dark:text-[#5A6072]">
                    {t('b2b_faenas.private_economic_hidden')}
                </div>
            )}

            {/* Cláusulas y Hechos Extraídos */}
            {visibleFacts.length > 0 && (
                <div className="space-y-fib-8">
                    <h3 className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                        {t('b2b_faenas.sec_dynamic_facts')}
                    </h3>
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                        {visibleFacts.map((fact, idx) => (
                            <div
                                key={fact.factId || `${fact.section}_${fact.label}_${idx}`}
                                className={cn(
                                    'pl-fib-13 py-fib-13 border-l-[3px] flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8',
                                    fact.severity === 'CRITICAL'
                                        ? 'border-l-[#C68346]'
                                        : fact.severity === 'ATTENTION'
                                          ? 'border-l-[#00AEEF]'
                                          : 'border-l-transparent'
                                )}
                            >
                                <div className="min-w-0">
                                    <span className="block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                        {fact.section} · {fact.label}
                                    </span>
                                </div>
                                <div className="flex items-center gap-fib-8 font-mono text-data-dense tabular-nums shrink-0">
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

            {/* Hitos y Vencimientos del Contrato */}
            {deadlines.length > 0 && (
                <div className="space-y-fib-8">
                    <h3 className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                        {t('b2b_faenas.sec_deadlines')}
                    </h3>
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                        {deadlines.map((dl, idx) => {
                            const days = computeDaysUntilIso(dl.dueDate);
                            const expired = days !== null && days < 0;
                            return (
                                <div
                                    key={dl.deadlineId || `${dl.label}_${idx}`}
                                    className={cn(
                                        'pl-fib-13 py-fib-13 border-l-[3px] flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8',
                                        expired ? 'border-l-[#C68346]' : 'border-l-transparent'
                                    )}
                                >
                                    <div className="min-w-0">
                                        <div className="text-data-dense font-sans text-[#0F172A] dark:text-[#F3F4F6]">
                                            {dl.label}
                                        </div>
                                        <div className="font-mono text-microcopy text-[#475569] dark:text-[#8A93A6]">
                                            {dl.consequence} · P.{dl.sourcePage}
                                        </div>
                                    </div>
                                    <span
                                        className={cn(
                                            'font-mono text-data-dense tabular-nums shrink-0',
                                            expired
                                                ? 'text-[#C68346] font-bold'
                                                : 'text-[#0F172A] dark:text-[#F3F4F6]'
                                        )}
                                    >
                                        {dl.dueDate.slice(0, 10)}
                                    </span>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {renderClarificationSection()}
        </div>
    );
};

export default FaenaTipoUsoTab;
