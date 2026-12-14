import React from 'react';
import { useTranslation } from 'react-i18next';
import M3Switch from '../../common/M3Switch';
import M3LinearProgress from '../../common/M3LinearProgress';
import type { B2BScope, MiningProjectProfile } from '../../../contracts';
import type { SupplyOperationalRole } from '../../../contracts/supply.contracts';
import type { B2BMemberRecord } from '../../../services/StaffService';
import {
    deriveOptInStatus,
    FLAT_ICON_BTN,
    INP,
    LBL,
    optInStatusClass,
    SUPPLY_ROLE_OPTIONS,
} from './equipoTypes';

export interface EquipoEditDrawerProps {
    scopeMode?: 'ADMIN' | 'OPERATIONS';
    member: B2BMemberRecord;
    accountProjects: MiningProjectProfile[];
    editRole: 'ADMIN' | 'OPERATOR' | 'VIEWER';
    setEditRole: (val: 'ADMIN' | 'OPERATOR' | 'VIEWER') => void;
    editB2bScope: B2BScope;
    setEditB2bScope: (val: B2BScope) => void;
    editAssignedProjectIds: string[];
    setEditAssignedProjectIds: React.Dispatch<React.SetStateAction<string[]>>;
    editJobTitle: string;
    setEditJobTitle: (val: string) => void;
    editModOpermaq: boolean;
    setEditModOpermaq: (val: boolean) => void;
    editModStockpile: boolean;
    setEditModStockpile: (val: boolean) => void;
    editModSupply: boolean;
    setEditModSupply: (val: boolean) => void;
    editCanViewBilling: boolean;
    setEditCanViewBilling: (val: boolean) => void;
    editStatus: 'ACTIVE' | 'SUSPENDED';
    setEditStatus: (val: 'ACTIVE' | 'SUSPENDED') => void;
    editPhoneE164: string;
    setEditPhoneE164: (val: string) => void;
    editSupplyRole: SupplyOperationalRole;
    setEditSupplyRole: (val: SupplyOperationalRole) => void;
    editCanDirectPurchase: boolean;
    setEditCanDirectPurchase: (val: boolean) => void;
    editAllowCapex: boolean;
    setEditAllowCapex: (val: boolean) => void;
    submitting: boolean;
    error: string | null;
    onSubmit: (e: React.FormEvent) => void;
    onClose: () => void;
}

export const EquipoEditDrawer: React.FC<EquipoEditDrawerProps> = ({
    scopeMode = 'ADMIN',
    member,
    accountProjects,
    editRole,
    setEditRole,
    editB2bScope,
    setEditB2bScope,
    editAssignedProjectIds,
    setEditAssignedProjectIds,
    editJobTitle,
    setEditJobTitle,
    editModOpermaq,
    setEditModOpermaq,
    editModStockpile,
    setEditModStockpile,
    editModSupply,
    setEditModSupply,
    editCanViewBilling,
    setEditCanViewBilling,
    editStatus,
    setEditStatus,
    editPhoneE164,
    setEditPhoneE164,
    editSupplyRole,
    setEditSupplyRole,
    editCanDirectPurchase,
    setEditCanDirectPurchase,
    editAllowCapex,
    setEditAllowCapex,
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
            className="border border-[#C68346] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 rounded-none shadow-none space-y-fib-13"
        >
            <div className="flex items-center justify-between border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-13">
                <div>
                    <span className="text-microcopy font-mono uppercase text-[#C68346] block">
                        {t('core_equipo.edit_kicker')}
                    </span>
                    <h3 className="text-h2-section font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                        {member.fullName} · <span className="font-mono text-data-dense select-text">{member.email}</span>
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

            <div className={`grid grid-cols-1 ${scopeMode === 'OPERATIONS' ? 'sm:grid-cols-2' : 'sm:grid-cols-3'} gap-fib-13`}>
                {scopeMode !== 'OPERATIONS' && (
                    <div>
                        <label htmlFor="equipo_edit_role" className={LBL}>
                            {t('core_equipo.label_seat_role')}
                        </label>
                        <select
                            id="equipo_edit_role"
                            value={editRole}
                            onChange={(e) => setEditRole(e.target.value as 'ADMIN' | 'OPERATOR' | 'VIEWER')}
                            className={INP}
                        >
                            <option value="ADMIN">{t('core_equipo.role_ADMIN')}</option>
                            <option value="OPERATOR">{t('core_equipo.role_OPERATOR')}</option>
                            <option value="VIEWER">{t('core_equipo.role_VIEWER')}</option>
                        </select>
                    </div>
                )}
                <div>
                    <label htmlFor="equipo_edit_status" className={LBL}>
                        {t('core_equipo.label_status')}
                    </label>
                    <select
                        id="equipo_edit_status"
                        value={editStatus}
                        onChange={(e) => setEditStatus(e.target.value as 'ACTIVE' | 'SUSPENDED')}
                        className={INP}
                    >
                        <option value="ACTIVE">{t('core_equipo.status_ACTIVE')}</option>
                        <option value="SUSPENDED">{t('core_equipo.status_SUSPENDED')}</option>
                    </select>
                </div>
                <div>
                    <label htmlFor="equipo_edit_job_title" className={LBL}>
                        {t('core_equipo.label_job_title')}
                    </label>
                    <input
                        id="equipo_edit_job_title"
                        type="text"
                        value={editJobTitle}
                        onChange={(e) => setEditJobTitle(e.target.value)}
                        placeholder={t('core_equipo.edit_job_placeholder')}
                        autoComplete="off"
                        spellCheck={false}
                        className={INP}
                    />
                </div>
            </div>

            <div className={`grid grid-cols-1 ${scopeMode === 'OPERATIONS' ? '' : 'sm:grid-cols-2'} gap-fib-13 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]`}>
                {scopeMode !== 'OPERATIONS' && (
                    <div>
                        <label htmlFor="equipo_edit_scope" className={LBL}>
                            {t('b2b_equipo_ext.scope_label')}
                        </label>
                        <select
                            id="equipo_edit_scope"
                            value={editB2bScope}
                            onChange={(e) => setEditB2bScope(e.target.value as B2BScope)}
                            className={INP}
                        >
                            <option value="CONTRACTUAL_ADMIN">{t('b2b_equipo_ext.scope_CONTRACTUAL_ADMIN')}</option>
                            <option value="OPERATIONS_MANAGER">{t('b2b_equipo_ext.scope_OPERATIONS_MANAGER')}</option>
                            <option value="FIELD_WORKER">{t('b2b_equipo_ext.scope_FIELD_WORKER')}</option>
                            <option value="SITE_AUDITOR">{t('b2b_equipo_ext.scope_SITE_AUDITOR')}</option>
                        </select>
                    </div>
                )}
                {accountProjects.length > 0 && (
                    <div>
                        <span className={LBL}>{t('b2b_equipo_ext.assigned_projects_label')}</span>
                        <div className="max-h-36 overflow-y-auto border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                            {accountProjects.map((proj) => {
                                const checked = editAssignedProjectIds.includes(proj.projectId);
                                return (
                                    <div
                                        key={proj.projectId}
                                        className="flex items-center justify-between gap-fib-8 px-fib-13 py-fib-8 font-mono text-microcopy"
                                    >
                                        <span className="truncate text-[#0F172A] dark:text-[#F3F4F6]">
                                            {proj.projectName}
                                        </span>
                                        <M3Switch
                                            checked={checked}
                                            onChange={() =>
                                                setEditAssignedProjectIds((prev) =>
                                                    checked
                                                        ? prev.filter((id) => id !== proj.projectId)
                                                        : [...prev, proj.projectId]
                                                )
                                            }
                                            aria-label={proj.projectName}
                                        />
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-fib-13 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                <div className="flex items-center justify-between gap-fib-8 p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                    <span className="text-microcopy font-mono uppercase">
                        {t('core_shell.modules.opermaq.name')}
                    </span>
                    <M3Switch
                        checked={editRole === 'ADMIN' ? true : editModOpermaq}
                        disabled={editRole === 'ADMIN'}
                        onChange={setEditModOpermaq}
                        aria-label={t('core_equipo.aria_toggle_opermaq')}
                    />
                </div>
                <div className="flex items-center justify-between gap-fib-8 p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                    <span className="text-microcopy font-mono uppercase">
                        {t('core_shell.modules.stockpile.name')}
                    </span>
                    <M3Switch
                        checked={editRole === 'ADMIN' ? true : editModStockpile}
                        disabled={editRole === 'ADMIN'}
                        onChange={setEditModStockpile}
                        aria-label={t('core_equipo.aria_toggle_stockpile')}
                    />
                </div>
                <div className="flex items-center justify-between gap-fib-8 p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                    <span className="text-microcopy font-mono uppercase">
                        {t('core_supply_console.supply_module_label')}
                    </span>
                    <M3Switch
                        checked={editRole === 'ADMIN' ? true : editModSupply}
                        disabled={editRole === 'ADMIN'}
                        onChange={setEditModSupply}
                        aria-label={t('core_supply_console.aria_toggle_supply')}
                    />
                </div>
                <div className="flex items-center justify-between gap-fib-8 p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                    <span className="text-microcopy font-mono uppercase">{t('core_equipo.col_billing')}</span>
                    <M3Switch
                        checked={editRole === 'ADMIN' ? true : editRole === 'VIEWER' ? editCanViewBilling : false}
                        disabled={editRole !== 'VIEWER'}
                        onChange={setEditCanViewBilling}
                        aria-label={t('core_equipo.aria_toggle_billing')}
                    />
                </div>
            </div>

            <div className="space-y-fib-13 pt-fib-13 border-t border-[#E2E8F0] dark:border-[#12151C]">
                <div className="flex items-center justify-between">
                    <span className="text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                        {t('core_supply_console.section_supply_title')}
                    </span>
                    <span className={`text-microcopy font-mono uppercase ${optInStatusClass(deriveOptInStatus(member))}`}>
                        {t(`core_supply_console.optin_${deriveOptInStatus(member)}`)}
                    </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                    <div>
                        <label htmlFor="equipo_edit_phone" className={LBL}>
                            {t('core_supply_console.phone_e164_label')}
                        </label>
                        <input
                            id="equipo_edit_phone"
                            type="tel"
                            value={editPhoneE164}
                            onChange={(e) => setEditPhoneE164(e.target.value)}
                            placeholder={t('core_supply_console.phone_e164_placeholder')}
                            autoComplete="off"
                            spellCheck={false}
                            className={INP}
                        />
                    </div>
                    <div>
                        <label htmlFor="equipo_edit_supply_role" className={LBL}>
                            {t('core_supply_console.supply_role_label')}
                        </label>
                        <select
                            id="equipo_edit_supply_role"
                            value={editSupplyRole}
                            onChange={(e) => setEditSupplyRole(e.target.value as SupplyOperationalRole)}
                            className={INP}
                        >
                            {SUPPLY_ROLE_OPTIONS.map((sr) => (
                                <option key={sr} value={sr}>
                                    {t(`core_supply_console.role_${sr}`, sr)}
                                </option>
                            ))}
                        </select>
                    </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                    <div className="flex items-center justify-between gap-fib-8 p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                        <span className="text-microcopy font-mono uppercase">
                            {t('core_supply_console.can_direct_purchase')}
                        </span>
                        <M3Switch
                            checked={editCanDirectPurchase}
                            onChange={setEditCanDirectPurchase}
                            aria-label={t('core_supply_console.aria_toggle_direct_purchase')}
                        />
                    </div>
                    <div className="flex items-center justify-between gap-fib-8 p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                        <span className="text-microcopy font-mono uppercase">
                            {t('core_supply_console.allow_capex')}
                        </span>
                        <M3Switch
                            checked={editAllowCapex}
                            onChange={setEditAllowCapex}
                            aria-label={t('core_supply_console.aria_toggle_allow_capex')}
                        />
                    </div>
                </div>
            </div>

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
                    {submitting ? t('core_equipo.btn_processing') : t('b2b_equipo_ext.btn_save_changes_otp')}
                </button>
            </div>
        </form>
    );
};

export default EquipoEditDrawer;
