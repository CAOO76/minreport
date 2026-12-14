import React from 'react';
import { useTranslation } from 'react-i18next';
import M3LinearProgress from '../../common/M3LinearProgress';
import ReportBlockEditable, { ReportFieldRow } from '../../common/ReportBlockEditable';
import HitlConfirmModal, { type HitlComparisonDiffItem } from '../../common/HitlConfirmModal';
import AdminStepUpOtpModal, { type AdminStepUpOtpConfirmResult } from '../AdminStepUpOtpModal';
import type { CorporateKycLevel1, PowerRegistryType } from '../../../contracts/mining-projects.contracts';
import {
    evaluateCorporateEmailClient,
    formatBytesCompact,
    type LegalPdfCasUploadResult,
} from '../../../services/b2bProjectsService';
import { INP, LBL, type KycFormState } from './empresaTypes';

export interface KycAiProposalItem extends HitlComparisonDiffItem {
    id: string;
    formKey?: keyof KycFormState;
}

export interface EmpresaKycSectionProps {
    accountId: string;
    canEdit: boolean;
    kycData: CorporateKycLevel1 | null;
    kycLoading: boolean;
    kycEditing: boolean;
    onToggleEdit: () => void;
    kycUploadingDoc: 'SII' | 'POWER' | null;
    kycExtractingAi: boolean;
    kycSiiCasTrace: LegalPdfCasUploadResult | null;
    kycPowerCasTrace: LegalPdfCasUploadResult | null;
    kycError: string | null;
    kycSavedOk: boolean;
    kycForm: KycFormState;
    setKycForm: React.Dispatch<React.SetStateAction<KycFormState>>;
    fallbackCommercialContact: {
        fullName?: string;
        corporateEmail?: string;
        phoneE164?: string;
        jobTitle?: string;
    };
    kycAiProposals: KycAiProposalItem[];
    kycAiModalOpen: boolean;
    onOpenAiModal: () => void;
    onCloseAiModal: () => void;
    onApplyAiApprovedMap: (approvedMap?: Record<string, boolean>) => void;
    kycStepUpOpen: boolean;
    kycSaving: boolean;
    kycStepUpPayload: unknown;
    onRequestKycSave: (e: React.FormEvent) => void;
    onKycPdfUpload: (kind: 'SII' | 'POWER', e: React.ChangeEvent<HTMLInputElement>) => void;
    onKycStepUpConfirmed: (res: AdminStepUpOtpConfirmResult) => Promise<void>;
    onCloseStepUp: () => void;
}

export const EmpresaKycSection: React.FC<EmpresaKycSectionProps> = ({
    accountId,
    canEdit,
    kycData,
    kycLoading,
    kycEditing,
    onToggleEdit,
    kycUploadingDoc,
    kycExtractingAi,
    kycSiiCasTrace,
    kycPowerCasTrace,
    kycError,
    kycSavedOk,
    kycForm,
    setKycForm,
    fallbackCommercialContact,
    kycAiProposals,
    kycAiModalOpen,
    onOpenAiModal,
    onCloseAiModal,
    onApplyAiApprovedMap,
    kycStepUpOpen,
    kycSaving,
    kycStepUpPayload,
    onRequestKycSave,
    onKycPdfUpload,
    onKycStepUpConfirmed,
    onCloseStepUp,
}) => {
    const { t } = useTranslation();
    const contactEmailEval = evaluateCorporateEmailClient(kycForm.contactEmail);

    const readContactName =
        kycData?.commercialContact?.fullName || fallbackCommercialContact.fullName || '';
    const readContactEmail =
        kycData?.commercialContact?.corporateEmail || fallbackCommercialContact.corporateEmail || '';
    const readContactPhone =
        kycData?.commercialContact?.phoneE164 || fallbackCommercialContact.phoneE164 || '';
    const readContactTitle =
        kycData?.commercialContact?.jobTitle || fallbackCommercialContact.jobTitle || '';

    return (
        <>
            <ReportBlockEditable
                title={t('b2b_kyc.sec_title')}
                code={t('b2b_kyc.sec_code')}
                isEditing={kycEditing}
                canEdit={canEdit}
                onToggleEdit={onToggleEdit}
            >
                {kycLoading && (
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_kyc.sec_title')} />
                )}
                {kycSavedOk && (
                    <div className="mb-fib-13 p-fib-13 border border-[#00AEEF]/40 bg-[#00AEEF]/5 font-mono text-data-dense text-[#00AEEF] rounded-none">
                        {t('b2b_kyc.saved_ok')}
                    </div>
                )}
                {kycError && (
                    <div className="mb-fib-13 p-fib-13 border border-[#C68346] bg-[#C68346]/10 font-mono text-data-dense text-[#C68346] rounded-none">
                        {kycError}
                    </div>
                )}

                {!kycEditing ? (
                    <div className="grid grid-cols-1 lg:grid-cols-[61.8fr_38.2fr] gap-fib-21">
                        <div>
                            <span className="block font-mono text-microcopy uppercase text-[#C68346] mb-fib-8">
                                {t('b2b_kyc.rep_legal')}
                            </span>
                            <ReportFieldRow
                                label={t('b2b_kyc.rep_name')}
                                value={kycData?.legalRepresentative?.fullName}
                                mono={false}
                            />
                            <ReportFieldRow
                                label={t('b2b_kyc.rep_rut')}
                                value={kycData?.legalRepresentative?.taxId}
                                copyable
                            />
                            <ReportFieldRow
                                label={t('b2b_kyc.power_type')}
                                value={kycData?.legalRepresentative?.powerRegistryType}
                            />
                            <ReportFieldRow
                                label={t('b2b_kyc.cve_folio')}
                                value={kycData?.legalRepresentative?.cveOrFolio}
                                copyable
                            />
                            <ReportFieldRow
                                label={t('b2b_kyc.power_date')}
                                value={kycData?.legalRepresentative?.powerIssueDate}
                            />
                            <ReportFieldRow
                                label={t('b2b_kyc.sii_folder_cas')}
                                value={
                                    kycData?.siiFolderCasSha256
                                        ? `${kycData.siiFolderCasSha256.slice(0, 16)}…`
                                        : null
                                }
                            />
                            <ReportFieldRow
                                label={t('b2b_kyc.power_doc_cas')}
                                value={
                                    kycData?.legalRepresentative?.powerDocCasSha256
                                        ? `${kycData.legalRepresentative.powerDocCasSha256.slice(0, 16)}…`
                                        : null
                                }
                            />
                        </div>
                        <div>
                            <span className="block font-mono text-microcopy uppercase text-[#C68346] mb-fib-8">
                                {t('b2b_kyc.commercial_contact')}
                            </span>
                            <ReportFieldRow
                                label={t('b2b_kyc.contact_name')}
                                value={readContactName}
                                mono={false}
                            />
                            <ReportFieldRow
                                label={t('b2b_kyc.contact_email')}
                                value={readContactEmail}
                                copyable
                            />
                            <ReportFieldRow
                                label={t('b2b_kyc.contact_phone')}
                                value={readContactPhone}
                                copyable
                            />
                            <ReportFieldRow
                                label={t('b2b_kyc.contact_title')}
                                value={readContactTitle}
                                mono={false}
                            />
                        </div>
                    </div>
                ) : (
                    <form
                        onSubmit={onRequestKycSave}
                        autoComplete="off"
                        spellCheck={false}
                        className="space-y-fib-21"
                    >
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13 p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000]">
                            <div className="space-y-fib-8">
                                <label className="block cursor-pointer">
                                    <input
                                        type="file"
                                        accept=".pdf,application/pdf"
                                        disabled={Boolean(kycUploadingDoc)}
                                        onChange={(e) => onKycPdfUpload('SII', e)}
                                        aria-label={t('b2b_kyc.upload_sii_aria')}
                                        autoComplete="off"
                                        spellCheck={false}
                                        className="sr-only"
                                    />
                                    <span className="w-full min-h-[48px] px-fib-13 py-fib-8 border border-[#E2E8F0] dark:border-[#12151C] hover:border-[#C68346] bg-[#FFFFFF] dark:bg-[#07090D] font-mono text-microcopy uppercase flex items-center justify-center text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_kyc.btn_upload_sii')}
                                    </span>
                                </label>
                                {(kycUploadingDoc === 'SII' || kycExtractingAi) && (
                                    <M3LinearProgress indeterminate ariaLabel={t('b2b_kyc.extracting')} />
                                )}
                                {kycSiiCasTrace && (
                                    <span className="block font-mono text-microcopy tabular-nums text-[#00AEEF]">
                                        {t('b2b_kyc.cas_trace_line', {
                                            orig: formatBytesCompact(kycSiiCasTrace.originalBytes),
                                            opt: formatBytesCompact(kycSiiCasTrace.optimizedBytes),
                                            pct: kycSiiCasTrace.savingsPct.toFixed(1),
                                        })}
                                    </span>
                                )}
                            </div>

                            <div className="space-y-fib-8">
                                <label className="block cursor-pointer">
                                    <input
                                        type="file"
                                        accept=".pdf,application/pdf"
                                        disabled={Boolean(kycUploadingDoc)}
                                        onChange={(e) => onKycPdfUpload('POWER', e)}
                                        aria-label={t('b2b_kyc.upload_power_aria')}
                                        autoComplete="off"
                                        spellCheck={false}
                                        className="sr-only"
                                    />
                                    <span className="w-full min-h-[48px] px-fib-13 py-fib-8 border border-[#E2E8F0] dark:border-[#12151C] hover:border-[#C68346] bg-[#FFFFFF] dark:bg-[#07090D] font-mono text-microcopy uppercase flex items-center justify-center text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_kyc.btn_upload_power')}
                                    </span>
                                </label>
                                {kycUploadingDoc === 'POWER' && (
                                    <M3LinearProgress indeterminate ariaLabel={t('b2b_kyc.extracting')} />
                                )}
                                {kycPowerCasTrace && (
                                    <span className="block font-mono text-microcopy tabular-nums text-[#00AEEF]">
                                        {t('b2b_kyc.cas_trace_line', {
                                            orig: formatBytesCompact(kycPowerCasTrace.originalBytes),
                                            opt: formatBytesCompact(kycPowerCasTrace.optimizedBytes),
                                            pct: kycPowerCasTrace.savingsPct.toFixed(1),
                                        })}
                                    </span>
                                )}
                            </div>
                        </div>

                        {kycAiProposals.length > 0 && (
                            <div className="p-fib-13 border border-[#00AEEF] bg-[#00AEEF]/5 flex flex-wrap items-center justify-between gap-fib-13">
                                <span className="font-mono text-microcopy uppercase tabular-nums text-[#00AEEF]">
                                    {t('b2b_kyc.btn_extract_ai')} · {kycAiProposals.length}
                                </span>
                                <button
                                    type="button"
                                    onClick={onOpenAiModal}
                                    className="min-h-[48px] px-fib-13 py-fib-8 border border-[#00AEEF] bg-[#00AEEF] text-[#000000] font-mono text-microcopy font-bold uppercase rounded-none cursor-pointer hover:opacity-90"
                                >
                                    {t('b2b_kyc.btn_extract_ai')}
                                </button>
                            </div>
                        )}

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-fib-13">
                            <div>
                                <label htmlFor="kyc_rep_name" className={LBL}>
                                    {t('b2b_kyc.rep_name')} *
                                </label>
                                <input
                                    id="kyc_rep_name"
                                    type="text"
                                    required
                                    value={kycForm.repFullName}
                                    onChange={(e) =>
                                        setKycForm((p) => ({ ...p, repFullName: e.target.value }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="kyc_rep_rut" className={LBL}>
                                    {t('b2b_kyc.rep_rut')} *
                                </label>
                                <input
                                    id="kyc_rep_rut"
                                    type="text"
                                    required
                                    value={kycForm.repTaxId}
                                    onChange={(e) =>
                                        setKycForm((p) => ({ ...p, repTaxId: e.target.value }))
                                    }
                                    placeholder={t('b2b_kyc.rep_rut_placeholder')}
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={`${INP} font-mono tabular-nums`}
                                />
                            </div>
                            <div>
                                <label htmlFor="kyc_power_type" className={LBL}>
                                    {t('b2b_kyc.power_type')}
                                </label>
                                <select
                                    id="kyc_power_type"
                                    value={kycForm.powerRegistryType}
                                    onChange={(e) =>
                                        setKycForm((p) => ({
                                            ...p,
                                            powerRegistryType: e.target.value as PowerRegistryType,
                                        }))
                                    }
                                    className={INP}
                                >
                                    <option value="RES">{t('b2b_kyc.power_res')}</option>
                                    <option value="CBR">{t('b2b_kyc.power_cbr')}</option>
                                </select>
                            </div>
                            <div>
                                <label htmlFor="kyc_cve" className={LBL}>
                                    {t('b2b_kyc.cve_folio')} *
                                </label>
                                <input
                                    id="kyc_cve"
                                    type="text"
                                    required
                                    value={kycForm.cveOrFolio}
                                    onChange={(e) =>
                                        setKycForm((p) => ({ ...p, cveOrFolio: e.target.value }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={`${INP} font-mono`}
                                />
                            </div>
                            <div>
                                <label htmlFor="kyc_power_date" className={LBL}>
                                    {t('b2b_kyc.power_date')} *
                                </label>
                                <input
                                    id="kyc_power_date"
                                    type="date"
                                    required
                                    value={kycForm.powerIssueDate}
                                    onChange={(e) =>
                                        setKycForm((p) => ({ ...p, powerIssueDate: e.target.value }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={`${INP} font-mono tabular-nums`}
                                />
                            </div>
                            <div>
                                <label htmlFor="kyc_contact_name" className={LBL}>
                                    {t('b2b_kyc.contact_name')} *
                                </label>
                                <input
                                    id="kyc_contact_name"
                                    type="text"
                                    required
                                    value={kycForm.contactFullName}
                                    onChange={(e) =>
                                        setKycForm((p) => ({
                                            ...p,
                                            contactFullName: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="kyc_contact_email" className={LBL}>
                                    {t('b2b_kyc.contact_email')} *
                                </label>
                                <input
                                    id="kyc_contact_email"
                                    type="email"
                                    required
                                    value={kycForm.contactEmail}
                                    onChange={(e) =>
                                        setKycForm((p) => ({ ...p, contactEmail: e.target.value }))
                                    }
                                    placeholder={t('b2b_kyc.contact_email_placeholder')}
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={`${INP} font-mono`}
                                />
                                {contactEmailEval.blocked && (
                                    <span className="block font-mono text-microcopy text-[#C68346] mt-fib-8">
                                        {t('b2b_topology.personal_email_blocked', {
                                            domain: contactEmailEval.domain,
                                        })}
                                    </span>
                                )}
                            </div>
                            <div>
                                <label htmlFor="kyc_contact_phone" className={LBL}>
                                    {t('b2b_kyc.contact_phone')} *
                                </label>
                                <input
                                    id="kyc_contact_phone"
                                    type="tel"
                                    required
                                    value={kycForm.contactPhone}
                                    onChange={(e) =>
                                        setKycForm((p) => ({ ...p, contactPhone: e.target.value }))
                                    }
                                    placeholder={t('b2b_kyc.contact_phone_placeholder')}
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={`${INP} font-mono tabular-nums`}
                                />
                            </div>
                            <div>
                                <label htmlFor="kyc_contact_title" className={LBL}>
                                    {t('b2b_kyc.contact_title')}
                                </label>
                                <input
                                    id="kyc_contact_title"
                                    type="text"
                                    value={kycForm.contactJobTitle}
                                    onChange={(e) =>
                                        setKycForm((p) => ({
                                            ...p,
                                            contactJobTitle: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={INP}
                                />
                            </div>
                        </div>

                        <div className="flex justify-end">
                            <button
                                type="submit"
                                className="min-h-[48px] px-fib-21 py-fib-13 bg-[#C68346] hover:opacity-90 text-[#000000] font-mono text-microcopy font-bold uppercase border-0 cursor-pointer rounded-none transition-opacity"
                            >
                                {t('b2b_kyc.btn_save_kyc')}
                            </button>
                        </div>
                    </form>
                )}
            </ReportBlockEditable>

            <HitlConfirmModal
                open={kycAiModalOpen}
                title={t('b2b_kyc.btn_extract_ai')}
                description={t('b2b_kyc.sec_title')}
                keyword="ACTUALIZAR"
                comparisonDiff={kycAiProposals}
                granularSelection={true}
                onConfirm={onApplyAiApprovedMap}
                onCancel={onCloseAiModal}
            />

            <AdminStepUpOtpModal
                open={kycStepUpOpen}
                accountId={accountId}
                actionType="KYC_UPDATE"
                payloadForHash={kycStepUpPayload}
                title={t('b2b_kyc.btn_save_kyc')}
                description={t('b2b_kyc.sec_title')}
                loading={kycSaving}
                onConfirmed={onKycStepUpConfirmed}
                onCancel={onCloseStepUp}
            />
        </>
    );
};

export default EmpresaKycSection;
