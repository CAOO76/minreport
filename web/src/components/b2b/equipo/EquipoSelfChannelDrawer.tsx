import React from 'react';
import { useTranslation } from 'react-i18next';
import M3Switch from '../../common/M3Switch';
import M3LinearProgress from '../../common/M3LinearProgress';
import type { SupplyOperationalRole } from '../../../contracts/supply.contracts';
import { FLAT_ICON_BTN, INP, LBL, SUPPLY_ROLE_OPTIONS } from './equipoTypes';

export interface EquipoSelfChannelDrawerProps {
    selfPhoneE164: string;
    setSelfPhoneE164: (val: string) => void;
    selfOptInAccepted: boolean;
    setSelfOptInAccepted: (val: boolean) => void;
    canEditOwnSupplyProfile: boolean;
    selfSupplyRole: SupplyOperationalRole;
    setSelfSupplyRole: (val: SupplyOperationalRole) => void;
    selfCanDirectPurchase: boolean;
    setSelfCanDirectPurchase: (val: boolean) => void;
    selfAllowCapex: boolean;
    setSelfAllowCapex: (val: boolean) => void;
    submitting: boolean;
    error: string | null;
    onSubmit: (e: React.FormEvent) => void;
    onClose: () => void;
}

export const EquipoSelfChannelDrawer: React.FC<EquipoSelfChannelDrawerProps> = ({
    selfPhoneE164,
    setSelfPhoneE164,
    selfOptInAccepted,
    setSelfOptInAccepted,
    canEditOwnSupplyProfile,
    selfSupplyRole,
    setSelfSupplyRole,
    selfCanDirectPurchase,
    setSelfCanDirectPurchase,
    selfAllowCapex,
    setSelfAllowCapex,
    submitting,
    error,
    onSubmit,
    onClose,
}) => {
    const { t } = useTranslation();

    return (
        <form
            onSubmit={onSubmit}
            autoComplete="off"
            spellCheck={false}
            className="border border-[#00AEEF] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 rounded-none shadow-none space-y-fib-13"
        >
            <div className="flex items-center justify-between border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-13">
                <div>
                    <span className="text-microcopy font-mono uppercase text-[#00AEEF] block">
                        {t('core_supply_console.self_enroll_kicker')}
                    </span>
                    <h3 className="text-h2-section font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('core_supply_console.self_enroll_title')}
                    </h3>
                </div>
                <button
                    type="button"
                    onClick={onClose}
                    title={t('core_equipo.btn_close_edit')}
                    aria-label={t('core_equipo.btn_close_edit')}
                    className={FLAT_ICON_BTN}
                >
                    <span className="material-symbols-outlined text-[20px]">close</span>
                </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                <div>
                    <label htmlFor="equipo_self_phone" className={LBL}>
                        {t('core_supply_console.phone_e164_label')}
                    </label>
                    <input
                        id="equipo_self_phone"
                        type="tel"
                        value={selfPhoneE164}
                        onChange={(e) => setSelfPhoneE164(e.target.value)}
                        placeholder={t('core_supply_console.phone_e164_placeholder')}
                        autoComplete="off"
                        spellCheck={false}
                        className={INP}
                    />
                </div>

                <div className="flex items-center justify-between gap-fib-8 p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                    <span className="text-microcopy font-mono uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('core_supply_console.self_enroll_optin_label')}
                    </span>
                    <M3Switch
                        checked={selfOptInAccepted}
                        onChange={setSelfOptInAccepted}
                        aria-label={t('core_supply_console.self_enroll_optin_aria')}
                    />
                </div>
            </div>

            {canEditOwnSupplyProfile && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-fib-13 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                    <div>
                        <label htmlFor="equipo_self_supply_role" className={LBL}>
                            {t('core_supply_console.supply_role_label')}
                        </label>
                        <select
                            id="equipo_self_supply_role"
                            value={selfSupplyRole}
                            onChange={(e) => setSelfSupplyRole(e.target.value as SupplyOperationalRole)}
                            className={INP}
                        >
                            {SUPPLY_ROLE_OPTIONS.map((sr) => (
                                <option key={sr} value={sr}>
                                    {t(`core_supply_console.role_${sr}`, sr)}
                                </option>
                            ))}
                        </select>
                    </div>
                    <div className="flex items-center justify-between gap-fib-8 p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                        <span className="text-microcopy font-mono uppercase">
                            {t('core_supply_console.can_direct_purchase')}
                        </span>
                        <M3Switch
                            checked={selfCanDirectPurchase}
                            onChange={setSelfCanDirectPurchase}
                            aria-label={t('core_supply_console.aria_toggle_direct_purchase')}
                        />
                    </div>
                    <div className="flex items-center justify-between gap-fib-8 p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                        <span className="text-microcopy font-mono uppercase">
                            {t('core_supply_console.allow_capex')}
                        </span>
                        <M3Switch
                            checked={selfAllowCapex}
                            onChange={setSelfAllowCapex}
                            aria-label={t('core_supply_console.aria_toggle_allow_capex')}
                        />
                    </div>
                </div>
            )}

            {error && (
                <div className="p-fib-13 border border-[#C68346] bg-[#C68346]/10 text-data-dense font-mono text-[#C68346]">
                    {error}
                </div>
            )}

            {submitting && <M3LinearProgress indeterminate ariaLabel={t('core_equipo.saving_aria')} />}

            <div className="flex justify-end pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                <button
                    type="submit"
                    disabled={submitting}
                    className="min-h-[48px] px-fib-21 py-fib-13 bg-[#C68346] hover:opacity-90 text-[#000000] text-microcopy font-mono font-bold uppercase rounded-none shadow-none border-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
                >
                    {submitting ? t('core_equipo.btn_processing') : t('core_supply_console.self_enroll_save_btn')}
                </button>
            </div>
        </form>
    );
};

export default EquipoSelfChannelDrawer;
