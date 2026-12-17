import React, { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import M3Switch from '../../common/M3Switch';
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
    ThirdPartyContractType,
} from '../../../contracts/mining-projects.contracts';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import {
    collectClarificationDocsForTab,
    computeDaysUntilIso,
    FAENAS_PRIMARY_BTN,
    formatIsoToChileanDate,
    isIsoDateExpired,
    isPrivateEconomicFact,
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
    onReprocess?: () => Promise<void> | void;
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
    onReprocess,
}) => {
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [pdfError, setPdfError] = useState<string | null>(null);
    const [editingManual, setEditingManual] = useState(false);
    const [manualDraft, setManualDraft] = useState<ThirdPartyManualDraft>(() =>
        buildInitialDraft(tenures[0] || null)
    );

    const primaryTenure = tenures[0] || null;
    const thirdParty = primaryTenure?.thirdPartyContract || null;
    const thirdPartyDigest =
        digests.find((d) => d.documentCategory === 'CONTRATO_TERCERO') || null;
    const thirdPartyLegalDoc =
        legalDocuments.find((d) => d.documentCategory === 'CONTRATO_TERCERO') || null;

    const isOwn =
        Boolean(project.ownershipSummary?.isOwn) &&
        !thirdParty &&
        (!primaryTenure || primaryTenure.exploitationTitleType === 'OWNED');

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

    // ── Modo Propio (61.8% / 38.2%) ──────────────────────────────────────────────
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
                        <FaenaSpecRow
                            label={t('b2b_faenas.tenure_owner_name')}
                            value={ownerName}
                            mono={false}
                        />
                        <FaenaSpecRow
                            label={t('b2b_faenas.tenure_owner_rut')}
                            value={ownerRut}
                            copyable={Boolean(ownerRut)}
                        />
                    </div>
                </section>

                <aside className="w-full lg:w-[38.2%] min-w-0 lg:border-l border-t lg:border-t-0 border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                    <section className="space-y-fib-13">
                        <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                {t('b2b_faenas.third_party_title')}
                            </h2>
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
                        </header>

                        {isBusy && (
                            <M3LinearProgress
                                indeterminate
                                ariaLabel={t('b2b_faenas.tab_tipo_uso')}
                            />
                        )}

                        <div className="font-mono text-body-main text-[#475569] dark:text-[#94A3B8]">
                            {t('b2b_faenas.owned_verified_title')}
                        </div>
                    </section>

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
        formatIsoToChileanDate(thirdParty?.startDate) || thirdParty?.startDate?.slice(0, 10) || null;
    const endCl =
        formatIsoToChileanDate(thirdParty?.endDate) || thirdParty?.endDate?.slice(0, 10) || null;

    const validityDisplay = thirdParty?.isIndefinite
        ? `${startCl ? `${startCl} ➔ ` : ''}${t('b2b_faenas.field_indefinite')}`
        : [startCl, endCl].filter(Boolean).join(' ➔ ') || null;

    const notaryDateCl =
        formatIsoToChileanDate(thirdParty?.notarizationDate) ||
        thirdParty?.notarizationDate?.slice(0, 10) ||
        null;
    const notaryDisplay = [
        thirdParty?.notaryOrRegistryRef || null,
        thirdParty?.repertorioNumber ? `Rep. ${thirdParty.repertorioNumber}` : null,
        notaryDateCl,
    ]
        .filter(Boolean)
        .join(' · ');

    const operatorName =
        (thirdParty as { operatorName?: string | null } | null)?.operatorName?.trim() ||
        accountName ||
        null;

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

    const executiveSummaryText = thirdParty?.executiveSummary?.trim() || null;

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

            {/* 61.8% Área Mayor: Ficha Contrato Tercero + Edición Quirúrgica + Síntesis + Hechos */}
            <section className="w-full lg:w-[61.8%] min-w-0 bg-[#FFFFFF] dark:bg-[#000000] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-34">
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

                {!hasThirdPartyRecord && !editingManual ? (
                    <FaenaEmptyPillarState
                        uploadLabel={t('b2b_faenas.btn_upload_third_party')}
                        uploading={isBusy}
                        readOnly={readOnly}
                        onUpload={
                            !readOnly && onUploadThirdPartyPdf
                                ? () => fileInputRef.current?.click()
                                : undefined
                        }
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
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_title_type')}
                                        value={titleLabel}
                                    />
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_grantor')}
                                        value={thirdParty?.grantorName || null}
                                        mono={false}
                                    />
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_grantor_rut')}
                                        value={thirdParty?.grantorTaxId || null}
                                        copyable={Boolean(thirdParty?.grantorTaxId)}
                                    />
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_operator_tenant')}
                                        value={operatorName}
                                        mono={false}
                                    />
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_notary_ref')}
                                        value={notaryDisplay || null}
                                        mono={false}
                                    />
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_contract_validity')}
                                        value={validityDisplay}
                                        exception={contractExpired ? 'critical' : null}
                                    />
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_hipotecas')}
                                        value={
                                            thirdParty
                                                ? thirdParty.hipotecasInscribed
                                                    ? t('b2b_faenas.yes_label')
                                                    : t('b2b_faenas.no_label')
                                                : null
                                        }
                                        exception={art169MissingInscription ? 'critical' : null}
                                    />
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_enami_faculty')}
                                        value={enamiFacultyDisplay}
                                    />
                                    {patentPayerDisplay && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_patent_payer_party')}
                                            value={patentPayerDisplay}
                                        />
                                    )}
                                </div>
                            )}
                        </section>

                        {/* Bloque dedicado para Síntesis Operativa (executiveSummary) */}
                        {executiveSummaryText && !editingManual && (
                            <section className="space-y-fib-8">
                                <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    {t('b2b_faenas.field_executive_summary')}
                                </h3>
                                <p className="py-fib-8 text-body-main font-sans leading-relaxed text-[#0F172A] dark:text-[#F3F4F6] border-b border-[#E2E8F0] dark:border-[#12151C] select-text">
                                    {executiveSummaryText}
                                </p>
                            </section>
                        )}

                        {/* Nota discreta con icono lock si existen cláusulas económicas segregadas */}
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

                        {/* Cláusulas y Hechos Extraídos */}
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
                    </>
                )}
            </section>

            {/* 38.2% Panel Derecho: PDF Contrato + Cronograma de Hitos + Aclaraciones */}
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
                            ariaLabel={t('b2b_faenas.tab_tipo_uso')}
                        />
                    )}

                    <div className="font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6] break-words">
                        {contractFileName || (
                            <span className="text-[#64748B] dark:text-[#5A6072]">
                                {t('core_common.pending_record', '[Pendiente de registro]')}
                            </span>
                        )}
                    </div>
                </section>

                {/* Cronograma de Hitos y Vencimientos */}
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
                                    formatIsoToChileanDate(dl.dueDate) || dl.dueDate.slice(0, 10);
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
                                                    {dl.label}
                                                </span>
                                            </div>
                                            <div className="font-mono text-data-dense text-[#475569] dark:text-[#94A3B8]">
                                                {dl.consequence} · P.{dl.sourcePage}
                                            </div>
                                        </div>
                                        <span
                                            className={cn(
                                                'font-mono text-body-main tabular-nums shrink-0 text-[#0F172A] dark:text-[#F3F4F6]',
                                                expired && 'font-bold'
                                            )}
                                        >
                                            {dlDateCl}
                                        </span>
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
