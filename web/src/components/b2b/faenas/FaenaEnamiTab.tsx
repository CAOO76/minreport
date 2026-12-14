import React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import ReportBlockEditable, { ReportFieldRow } from '../../common/ReportBlockEditable';
import CopyButton from '../../common/CopyButton';
import M3Switch from '../../common/M3Switch';
import { formatBytesCompact } from '../../../services/b2bProjectsService';
import type {
    DynamicContractDigest,
    EnamiReadinessItem,
    EnamiReadinessReport,
    MiningProjectProfile,
} from '../../../contracts/mining-projects.contracts';
import {
    FAENAS_INP,
    FAENAS_LBL,
    FAENAS_PRIMARY_BTN,
    type EnamiFormState,
} from './faenasFormTypes';

const ENAMI_CHECK_LABEL_KEY: Record<EnamiReadinessItem['key'], string> = {
    CDV_UNDER_90D: 'b2b_faenas.enami_check_cdv',
    TGR_PATENT_2Y: 'b2b_faenas.enami_check_tgr',
    SERNAGEOMIN_RESOLUTION: 'b2b_faenas.enami_check_sernageomin',
    THIRD_PARTY_CONTRACT: 'b2b_faenas.enami_check_third_party',
    CORPORATE_POWERS_KYC1: 'b2b_faenas.enami_check_powers',
    ENAMI_PADRON_ACTIVE: 'b2b_faenas.enami_check_padron',
};

export interface FaenaEnamiTabProps {
    project: MiningProjectProfile;
    enamiReport: EnamiReadinessReport | null;
    digests: DynamicContractDigest[];
    isEditing: boolean;
    onToggleEdit: () => void;
    form: EnamiFormState;
    setForm: React.Dispatch<React.SetStateAction<EnamiFormState>>;
    onSubmit: (e: React.FormEvent) => void;
}

export const FaenaEnamiTab: React.FC<FaenaEnamiTabProps> = ({
    project,
    enamiReport,
    digests,
    isEditing,
    onToggleEdit,
    form,
    setForm,
    onSubmit,
}) => {
    const { t } = useTranslation();

    return (
        <div className="space-y-fib-21">
            {/* Monitor Automático Habilitante ENAMI */}
            <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] rounded-none shadow-none">
                <div className="px-fib-21 py-fib-13 bg-[#F8FAFC] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between">
                    <h2 className="font-mono text-microcopy uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_faenas.sec_enami_monitor')}
                    </h2>
                    {enamiReport && (
                        <span
                            className={cn(
                                'font-mono text-microcopy tabular-nums font-bold uppercase',
                                enamiReport.overallReady
                                    ? 'text-[#00AEEF]'
                                    : 'text-[#C68346]'
                            )}
                        >
                            {enamiReport.readyCount}/{enamiReport.requiredCount}
                        </span>
                    )}
                </div>
                {enamiReport ? (
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                        {enamiReport.items.map((item) => (
                            <div
                                key={item.key}
                                className={cn(
                                    'px-fib-21 py-fib-13 flex items-center justify-between gap-fib-13 font-mono text-data-dense border-l-[3px]',
                                    item.ready
                                        ? 'border-l-[#00AEEF]'
                                        : item.required
                                          ? 'border-l-[#C68346]'
                                          : 'border-l-transparent'
                                )}
                            >
                                <div className="min-w-0">
                                    <div className="text-[#0F172A] dark:text-[#F3F4F6] text-microcopy uppercase font-bold">
                                        {ENAMI_CHECK_LABEL_KEY[item.key]
                                            ? t(ENAMI_CHECK_LABEL_KEY[item.key])
                                            : item.key}
                                    </div>
                                    <div className="text-microcopy font-sans text-[#475569] dark:text-[#8A93A6]">
                                        {item.detail}
                                    </div>
                                </div>
                                <span
                                    className={cn(
                                        'text-microcopy uppercase shrink-0 font-bold',
                                        item.ready ? 'text-[#00AEEF]' : 'text-[#C68346]'
                                    )}
                                >
                                    {item.statusCode}
                                </span>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="p-fib-21 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                        {t('b2b_faenas.sites_empty')}
                    </div>
                )}
            </section>

            {/* Padrón Minero ENAMI */}
            <ReportBlockEditable
                title={t('b2b_faenas.field_enami_padron')}
                code="ENAMI"
                isEditing={isEditing}
                onToggleEdit={onToggleEdit}
            >
                {!isEditing ? (
                    <div>
                        <ReportFieldRow
                            label={t('b2b_faenas.field_enami_padron')}
                            value={project.enamiPadron?.padronNumber}
                            copyable
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.field_enami_expiry')}
                            value={project.enamiPadron?.expiryDate}
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.field_enami_quota')}
                            value={project.enamiPadron?.authorizedMonthlyTms ?? null}
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.field_enami_plant')}
                            value={(project.enamiPadron?.enabledPlants || []).join(', ')}
                        />
                    </div>
                ) : (
                    <form
                        onSubmit={onSubmit}
                        autoComplete="off"
                        spellCheck={false}
                        className="space-y-fib-13"
                    >
                        <div className="min-h-[48px] flex items-center justify-between p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none">
                            <span className="font-mono text-microcopy uppercase">
                                {t('b2b_faenas.enami_enrolled_label')}
                            </span>
                            <M3Switch
                                checked={form.enrolled}
                                onChange={(v) =>
                                    setForm((p) => ({
                                        ...p,
                                        enrolled: v,
                                    }))
                                }
                                aria-label={t('b2b_faenas.enami_enrolled_aria')}
                            />
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-fib-13">
                            <div>
                                <label htmlFor="enami_padron_num" className={FAENAS_LBL}>
                                    {t('b2b_faenas.field_enami_padron')}
                                </label>
                                <input
                                    id="enami_padron_num"
                                    type="text"
                                    value={form.padronNumber}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            padronNumber: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="enami_expiry" className={FAENAS_LBL}>
                                    {t('b2b_faenas.field_enami_expiry')}
                                </label>
                                <input
                                    id="enami_expiry"
                                    type="date"
                                    value={form.expiryDate}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            expiryDate: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="enami_quota" className={FAENAS_LBL}>
                                    {t('b2b_faenas.field_enami_quota')}
                                </label>
                                <input
                                    id="enami_quota"
                                    type="number"
                                    min="0"
                                    value={form.authorizedMonthlyTms}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            authorizedMonthlyTms: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="enami_plants" className={FAENAS_LBL}>
                                    {t('b2b_faenas.field_enami_plant')}
                                </label>
                                <input
                                    id="enami_plants"
                                    type="text"
                                    value={form.enabledPlants}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            enabledPlants: e.target.value,
                                        }))
                                    }
                                    placeholder={t('b2b_faenas.ph_enami_plant')}
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                        </div>
                        <div className="flex justify-end">
                            <button type="submit" className={FAENAS_PRIMARY_BTN}>
                                {t('b2b_faenas.btn_save_site')}
                            </button>
                        </div>
                    </form>
                )}
            </ReportBlockEditable>

            {/* Contratos y Poderes de Compra Consolidados (Modo Informe) */}
            <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] rounded-none shadow-none">
                <div className="px-fib-21 py-fib-13 bg-[#F8FAFC] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between">
                    <h2 className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_faenas.sec_offtake_digests')}
                    </h2>
                    <span className="font-mono text-microcopy tabular-nums text-[#00AEEF]">
                        {digests.length}
                    </span>
                </div>
                {digests.length === 0 ? (
                    <div className="p-fib-21 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                        {t('b2b_faenas.sites_empty')}
                    </div>
                ) : (
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                        {digests.map((dg, idx) => (
                            <div
                                key={dg.digestId || dg.casSha256 || idx}
                                className="p-fib-21 space-y-fib-13"
                            >
                                <div className="flex flex-wrap items-center justify-between gap-fib-8">
                                    <div>
                                        <span className="font-mono text-microcopy uppercase text-[#00AEEF] block">
                                            {dg.documentCategory} · {dg.modality}
                                        </span>
                                        <h3 className="text-h2-section font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                                            {dg.buyerEntityName}
                                        </h3>
                                    </div>
                                    <span className="font-mono text-microcopy tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                        {t('b2b_kyc.cas_trace_line', {
                                            orig: formatBytesCompact(dg.originalBytes),
                                            opt: formatBytesCompact(dg.optimizedBytes),
                                            pct: dg.savingsPct.toFixed(1),
                                        })}
                                    </span>
                                </div>
                                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none">
                                    {dg.criticalFacts.map((cf, fi) => (
                                        <div
                                            key={cf.factId || fi}
                                            className="px-fib-13 py-fib-8 flex flex-wrap items-center justify-between gap-fib-8 font-mono text-data-dense tabular-nums"
                                        >
                                            <span className="text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                                {cf.section} · {cf.label}
                                            </span>
                                            <div className="flex items-center gap-fib-8">
                                                <span className="font-bold text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                                    {cf.value}
                                                    {cf.unit ? ` ${cf.unit}` : ''}
                                                </span>
                                                <CopyButton value={cf.value} />
                                                <span className="text-microcopy font-normal text-[#00AEEF]">
                                                    {t('b2b_digest.page_badge', {
                                                        page: cf.sourcePage,
                                                    })}
                                                </span>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </section>
        </div>
    );
};

export default FaenaEnamiTab;
