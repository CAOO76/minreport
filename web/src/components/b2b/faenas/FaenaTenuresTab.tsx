import React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import ReportBlockEditable from '../../common/ReportBlockEditable';
import CopyButton from '../../common/CopyButton';
import M3Switch from '../../common/M3Switch';
import {
    computeEffectiveLegalExpiryDate,
    evaluateMiningTenureFlags,
    type ConcessionType,
    type ExploitationTitleType,
    type MiningCrsDatum,
    type MiningProjectProfile,
    type MiningTenure,
} from '../../../contracts/mining-projects.contracts';
import {
    FAENAS_INP,
    FAENAS_LBL,
    FAENAS_PRIMARY_BTN,
    type TenureFormState,
} from './faenasFormTypes';

export interface FaenaTenuresTabProps {
    project: MiningProjectProfile;
    tenures: MiningTenure[];
    accountTaxId: string;
    addingTenure: boolean;
    onToggleAdd: () => void;
    form: TenureFormState;
    setForm: React.Dispatch<React.SetStateAction<TenureFormState>>;
    isThirdParty: boolean;
    onSubmit: (e: React.FormEvent) => void;
}

export const FaenaTenuresTab: React.FC<FaenaTenuresTabProps> = ({
    project,
    tenures,
    accountTaxId,
    addingTenure,
    onToggleAdd,
    form,
    setForm,
    isThirdParty,
    onSubmit,
}) => {
    const { t } = useTranslation();

    return (
        <ReportBlockEditable
            title={t('b2b_faenas.sec_tenures')}
            code="CDV-TGR"
            isEditing={addingTenure}
            onToggleEdit={onToggleAdd}
        >
            <div className="space-y-fib-21">
                {tenures.length === 0 ? (
                    <div className="font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                        {t('b2b_faenas.sites_empty')}
                    </div>
                ) : (
                    <div className="space-y-fib-13">
                        {tenures.map((ten, idx) => {
                            const flags = evaluateMiningTenureFlags(ten, accountTaxId);
                            const effExp =
                                ten.effectiveLegalExpiryDate ||
                                computeEffectiveLegalExpiryDate(
                                    ten.permitExpiryDate || project.sernageomin?.expiryDate,
                                    ten.thirdPartyContract?.endDate
                                );
                            return (
                                <div
                                    key={ten.tenureId || idx}
                                    className={cn(
                                        'border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] p-fib-13 space-y-fib-8 rounded-none shadow-none border-l-[3px]',
                                        flags.some((f) => f.severity === 'CRITICAL')
                                            ? 'border-l-[#C68346]'
                                            : 'border-l-[#00AEEF]'
                                    )}
                                >
                                    <div className="flex flex-wrap items-center justify-between gap-fib-8">
                                        <span className="font-semibold text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                                            {ten.concessionName}
                                        </span>
                                        <span className="font-mono text-microcopy tabular-nums uppercase text-[#475569] dark:text-[#8A93A6]">
                                            {ten.conservadorMinas} · {t('b2b_faenas.tenure_fojas')}:{' '}
                                            {ten.fojas} · {t('b2b_faenas.tenure_numero')}:{' '}
                                            {ten.numero} ({ten.anio})
                                        </span>
                                    </div>
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-fib-8 font-mono text-microcopy tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                        <div className="flex items-center gap-fib-8">
                                            <span>ROL:</span>
                                            <span className="text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                                {ten.rolNacionalMinero || '—'}
                                            </span>
                                            {ten.rolNacionalMinero && (
                                                <CopyButton value={ten.rolNacionalMinero} />
                                            )}
                                        </div>
                                        <div>
                                            CRS:{' '}
                                            <span className="text-[#0F172A] dark:text-[#F3F4F6]">
                                                {ten.crsDatum}
                                            </span>
                                        </div>
                                        <div>
                                            HA:{' '}
                                            <span className="text-[#0F172A] dark:text-[#F3F4F6]">
                                                {ten.surfaceHa}
                                            </span>
                                        </div>
                                        <div>
                                            CDV:{' '}
                                            <span className="text-[#0F172A] dark:text-[#F3F4F6]">
                                                {ten.cdvIssueDate}
                                            </span>
                                        </div>
                                    </div>
                                    <div className="font-mono text-microcopy text-[#475569] dark:text-[#8A93A6]">
                                        {ten.registeredOwnerName} ({ten.registeredOwnerTaxId}) ·{' '}
                                        {t(`b2b_faenas.title_${ten.exploitationTitleType}`)}
                                        {effExp
                                            ? ` · ${t('b2b_faenas.legal_expiry_prefix')} ${effExp}`
                                            : ''}
                                    </div>
                                    {flags.map((fl) => (
                                        <div
                                            key={fl.code}
                                            className={cn(
                                                'p-fib-8 font-mono text-microcopy border rounded-none shadow-none',
                                                fl.severity === 'CRITICAL'
                                                    ? 'border-[#C68346] text-[#C68346]'
                                                    : 'border-[#00AEEF]/40 text-[#00AEEF]'
                                            )}
                                        >
                                            [{fl.code}] {fl.message}
                                        </div>
                                    ))}
                                </div>
                            );
                        })}
                    </div>
                )}

                {addingTenure && (
                    <form
                        onSubmit={onSubmit}
                        autoComplete="off"
                        spellCheck={false}
                        className="border-t border-[#E2E8F0] dark:border-[#12151C] pt-fib-21 space-y-fib-13"
                    >
                        <span className="block font-mono text-microcopy uppercase font-bold text-[#C68346]">
                            {t('b2b_faenas.tenure_add')}
                        </span>

                        {form.concessionType === 'EXPLORATION' && (
                            <div className="p-fib-13 border border-[#C68346] bg-[#C68346]/10 font-mono text-data-dense text-[#C68346] rounded-none shadow-none">
                                {t('b2b_faenas.tenure_exploration_warn')}
                            </div>
                        )}

                        {form.crsDatum === 'PSAD56' && (
                            <div className="p-fib-13 border border-[#00AEEF]/50 bg-[#00AEEF]/5 font-mono text-data-dense text-[#00AEEF] rounded-none shadow-none">
                                {t('b2b_faenas.tenure_datum_warn')}
                            </div>
                        )}

                        {isThirdParty && (
                            <div className="p-fib-13 border border-[#C68346] bg-[#C68346]/10 font-mono text-data-dense text-[#C68346] rounded-none shadow-none">
                                {t('b2b_faenas.tenure_third_party_warn')}
                            </div>
                        )}

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-fib-13">
                            <div>
                                <label htmlFor="ten_name" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_name')} *
                                </label>
                                <input
                                    id="ten_name"
                                    type="text"
                                    required
                                    value={form.concessionName}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            concessionName: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_type" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_type')}
                                </label>
                                <select
                                    id="ten_type"
                                    value={form.concessionType}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            concessionType: e.target.value as ConcessionType,
                                        }))
                                    }
                                    className={FAENAS_INP}
                                >
                                    <option value="EXPLOITATION">
                                        {t('b2b_faenas.tenure_type_EXPLOITATION')}
                                    </option>
                                    <option value="EXPLORATION">
                                        {t('b2b_faenas.tenure_type_EXPLORATION')}
                                    </option>
                                </select>
                            </div>
                            <div>
                                <label htmlFor="ten_cons" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_conservador')} *
                                </label>
                                <input
                                    id="ten_cons"
                                    type="text"
                                    required
                                    value={form.conservadorMinas}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            conservadorMinas: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_fojas" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_fojas')} *
                                </label>
                                <input
                                    id="ten_fojas"
                                    type="text"
                                    required
                                    value={form.fojas}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            fojas: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_num" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_numero')} *
                                </label>
                                <input
                                    id="ten_num"
                                    type="text"
                                    required
                                    value={form.numero}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            numero: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_anio" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_anio')} *
                                </label>
                                <input
                                    id="ten_anio"
                                    type="number"
                                    required
                                    value={form.anio}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            anio: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_rol" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_rol')}
                                </label>
                                <input
                                    id="ten_rol"
                                    type="text"
                                    value={form.rolNacionalMinero}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            rolNacionalMinero: e.target.value,
                                        }))
                                    }
                                    placeholder={t('b2b_faenas.ph_rol')}
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_datum" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_datum')}
                                </label>
                                <select
                                    id="ten_datum"
                                    value={form.crsDatum}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            crsDatum: e.target.value as MiningCrsDatum,
                                        }))
                                    }
                                    className={FAENAS_INP}
                                >
                                    <option value="SIRGAS-Chile">SIRGAS-Chile</option>
                                    <option value="WGS84">{t('b2b_faenas.crs_WGS84')}</option>
                                    <option value="PSAD56">{t('b2b_faenas.crs_PSAD56')}</option>
                                </select>
                            </div>
                            <div>
                                <label htmlFor="ten_ha" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_surface')} *
                                </label>
                                <input
                                    id="ten_ha"
                                    type="number"
                                    step="0.01"
                                    required
                                    value={form.surfaceHa}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            surfaceHa: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_owner_name" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_owner_name')} *
                                </label>
                                <input
                                    id="ten_owner_name"
                                    type="text"
                                    required
                                    value={form.registeredOwnerName}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            registeredOwnerName: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_owner_rut" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_owner_rut')} *
                                </label>
                                <input
                                    id="ten_owner_rut"
                                    type="text"
                                    required
                                    value={form.registeredOwnerTaxId}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            registeredOwnerTaxId: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_cdv_date" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_cdv_date')} *
                                </label>
                                <input
                                    id="ten_cdv_date"
                                    type="date"
                                    required
                                    value={form.cdvIssueDate}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            cdvIssueDate: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_tgr" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_tgr_year')}
                                </label>
                                <input
                                    id="ten_tgr"
                                    type="text"
                                    value={form.tgrPatentPaidYears}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            tgrPatentPaidYears: e.target.value,
                                        }))
                                    }
                                    placeholder={t('b2b_faenas.ph_tgr_years')}
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="ten_title_type" className={FAENAS_LBL}>
                                    {t('b2b_faenas.tenure_title_type')}
                                </label>
                                <select
                                    id="ten_title_type"
                                    value={form.exploitationTitleType}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            exploitationTitleType: e.target
                                                .value as ExploitationTitleType,
                                        }))
                                    }
                                    className={FAENAS_INP}
                                >
                                    <option value="OWNED">{t('b2b_faenas.title_OWNED')}</option>
                                    <option value="LEASE">{t('b2b_faenas.title_LEASE')}</option>
                                    <option value="EXPLOITATION_CONTRACT">
                                        {t('b2b_faenas.title_EXPLOITATION_CONTRACT')}
                                    </option>
                                    <option value="PURCHASE_OPTION_ART169">
                                        {t('b2b_faenas.title_PURCHASE_OPTION_ART169')}
                                    </option>
                                    <option value="USUFRUCT">{t('b2b_faenas.title_USUFRUCT')}</option>
                                    <option value="MANDATE_OR_CESSION">
                                        {t('b2b_faenas.title_MANDATE_OR_CESSION')}
                                    </option>
                                </select>
                            </div>
                            <div>
                                <label htmlFor="ten_permit_exp" className={FAENAS_LBL}>
                                    {t('b2b_faenas.field_permit_expiry')}
                                </label>
                                <input
                                    id="ten_permit_exp"
                                    type="date"
                                    value={form.permitExpiryDate}
                                    onChange={(e) =>
                                        setForm((p) => ({
                                            ...p,
                                            permitExpiryDate: e.target.value,
                                        }))
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={FAENAS_INP}
                                />
                            </div>
                        </div>

                        {form.exploitationTitleType !== 'OWNED' && (
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-fib-13 p-fib-13 border border-[#C68346]/50 bg-[#F8FAFC] dark:bg-[#000000] rounded-none shadow-none">
                                <div>
                                    <label htmlFor="ten_c_start" className={FAENAS_LBL}>
                                        {t('b2b_faenas.tenure_contract_start')} *
                                    </label>
                                    <input
                                        id="ten_c_start"
                                        type="date"
                                        required
                                        value={form.contractStartDate}
                                        onChange={(e) =>
                                            setForm((p) => ({
                                                ...p,
                                                contractStartDate: e.target.value,
                                            }))
                                        }
                                        autoComplete="off"
                                        spellCheck={false}
                                        className={FAENAS_INP}
                                    />
                                </div>
                                <div>
                                    <label htmlFor="ten_c_end" className={FAENAS_LBL}>
                                        {t('b2b_faenas.tenure_contract_end')} *
                                    </label>
                                    <input
                                        id="ten_c_end"
                                        type="date"
                                        required
                                        value={form.contractEndDate}
                                        onChange={(e) =>
                                            setForm((p) => ({
                                                ...p,
                                                contractEndDate: e.target.value,
                                            }))
                                        }
                                        autoComplete="off"
                                        spellCheck={false}
                                        className={FAENAS_INP}
                                    />
                                </div>
                                <div>
                                    <label htmlFor="ten_c_ref" className={FAENAS_LBL}>
                                        {t('b2b_faenas.tenure_contract_ref')}
                                    </label>
                                    <input
                                        id="ten_c_ref"
                                        type="text"
                                        value={form.notaryOrRegistryRef}
                                        onChange={(e) =>
                                            setForm((p) => ({
                                                ...p,
                                                notaryOrRegistryRef: e.target.value,
                                            }))
                                        }
                                        autoComplete="off"
                                        spellCheck={false}
                                        className={FAENAS_INP}
                                    />
                                </div>
                                {form.exploitationTitleType === 'PURCHASE_OPTION_ART169' && (
                                    <div className="md:col-span-3 min-h-[48px] flex items-center justify-between p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none">
                                        <span className="font-mono text-microcopy uppercase">
                                            {t('b2b_faenas.tenure_art169_label')}
                                        </span>
                                        <M3Switch
                                            checked={form.hipotecasInscribed}
                                            onChange={(v) =>
                                                setForm((p) => ({
                                                    ...p,
                                                    hipotecasInscribed: v,
                                                }))
                                            }
                                            aria-label={t('b2b_faenas.tenure_art169_aria')}
                                        />
                                    </div>
                                )}
                            </div>
                        )}

                        <div className="flex justify-end">
                            <button type="submit" className={FAENAS_PRIMARY_BTN}>
                                {t('b2b_faenas.btn_save_tenure')}
                            </button>
                        </div>
                    </form>
                )}
            </div>
        </ReportBlockEditable>
    );
};

export default FaenaTenuresTab;
