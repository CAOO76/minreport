import React from 'react';
import { useTranslation } from 'react-i18next';
import M3Switch from '../../common/M3Switch';
import M3LinearProgress from '../../common/M3LinearProgress';
import type { B2BScope, FieldSpecialization, MiningProjectProfile } from '../../../contracts';
import type { SupplyOperationalRole } from '../../../contracts/supply.contracts';
import { evaluateCorporateEmailClient } from '../../../services/b2bProjectsService';
import {
    COUNTRY_OPTIONS,
    FLAT_ICON_BTN,
    INP,
    LBL,
    SUPPLY_ROLE_OPTIONS,
} from './equipoTypes';

export interface EquipoCreateDrawerProps {
    scopeMode?: 'ADMIN' | 'OPERATIONS';
    accountProjects: MiningProjectProfile[];
    createRole: 'ADMIN' | 'OPERATOR' | 'VIEWER';
    setCreateRole: (val: 'ADMIN' | 'OPERATOR' | 'VIEWER') => void;
    createB2bScope: B2BScope;
    setCreateB2bScope: (val: B2BScope) => void;
    createFieldSpecialization: FieldSpecialization;
    setCreateFieldSpecialization: (val: FieldSpecialization) => void;
    createAssignedProjectIds: string[];
    setCreateAssignedProjectIds: React.Dispatch<React.SetStateAction<string[]>>;
    email: string;
    setEmail: (val: string) => void;
    displayName: string;
    setDisplayName: (val: string) => void;
    countryCode: string;
    setCountryCode: (val: string) => void;
    taxId: string;
    setTaxId: (val: string) => void;
    jobTitle: string;
    setJobTitle: (val: string) => void;
    modOpermaq: boolean;
    setModOpermaq: (val: boolean) => void;
    modStockpile: boolean;
    setModStockpile: (val: boolean) => void;
    modSupply: boolean;
    setModSupply: (val: boolean) => void;
    canViewBilling: boolean;
    setCanViewBilling: (val: boolean) => void;
    createPhoneE164: string;
    setCreatePhoneE164: (val: string) => void;
    createSupplyRole: SupplyOperationalRole;
    setCreateSupplyRole: (val: SupplyOperationalRole) => void;
    createCanDirectPurchase: boolean;
    setCreateCanDirectPurchase: (val: boolean) => void;
    createAllowCapex: boolean;
    setCreateAllowCapex: (val: boolean) => void;
    submitting: boolean;
    feedback: { type: 'ok' | 'err'; text: string } | null;
    onSubmit: (e: React.FormEvent) => void;
    onClose: () => void;
}

export const EquipoCreateDrawer: React.FC<EquipoCreateDrawerProps> = ({
    scopeMode = 'ADMIN',
    accountProjects,
    createRole,
    setCreateRole,
    createB2bScope,
    setCreateB2bScope,
    createFieldSpecialization,
    setCreateFieldSpecialization,
    createAssignedProjectIds,
    setCreateAssignedProjectIds,
    email,
    setEmail,
    displayName,
    setDisplayName,
    countryCode,
    setCountryCode,
    taxId,
    setTaxId,
    jobTitle,
    setJobTitle,
    modOpermaq,
    setModOpermaq,
    modStockpile,
    setModStockpile,
    modSupply,
    setModSupply,
    canViewBilling,
    setCanViewBilling,
    createPhoneE164,
    setCreatePhoneE164,
    createSupplyRole,
    setCreateSupplyRole,
    createCanDirectPurchase,
    setCreateCanDirectPurchase,
    createAllowCapex,
    setCreateAllowCapex,
    submitting,
    feedback,
    onSubmit,
    onClose,
}) => {
    const { t } = useTranslation();
    const activeCountry = COUNTRY_OPTIONS.find((c) => c.code === countryCode) || COUNTRY_OPTIONS[0];
    const emailEval = evaluateCorporateEmailClient(email);

    return (
        <aside className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none">
            <div className="px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center justify-between gap-fib-8">
                <h2 className="text-microcopy font-mono uppercase text-[#C68346]">
                    {t('core_equipo.create_title')}
                </h2>
                <button
                    type="button"
                    onClick={onClose}
                    title={t('b2b_equipo_ext.btn_close_create')}
                    aria-label={t('b2b_equipo_ext.btn_close_create')}
                    className={FLAT_ICON_BTN}
                >
                    <span className="material-symbols-outlined text-[20px]">close</span>
                </button>
            </div>

            <form
                onSubmit={onSubmit}
                autoComplete="off"
                spellCheck={false}
                className="p-fib-21 space-y-fib-13"
            >
                {scopeMode !== 'OPERATIONS' && (
                    <>
                        <div>
                            <span id="equipo_create_role_label" className={LBL}>
                                {t('core_equipo.label_seat_role')}
                            </span>
                            <div
                                className="grid grid-cols-3 gap-fib-8"
                                role="group"
                                aria-labelledby="equipo_create_role_label"
                            >
                                {(['ADMIN', 'OPERATOR', 'VIEWER'] as const).map((r) => (
                                    <button
                                        key={r}
                                        type="button"
                                        onClick={() => setCreateRole(r)}
                                        className={`min-h-[48px] py-fib-8 px-fib-8 text-microcopy font-mono uppercase border rounded-none shadow-none cursor-pointer transition-colors ${
                                            createRole === r
                                                ? 'border-[#C68346] bg-[#C68346] text-[#000000] font-bold'
                                                : 'border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] text-[#475569] dark:text-[#8A93A6] hover:border-[#C68346]'
                                        }`}
                                    >
                                        {t(`core_equipo.role_${r}`, r)}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div>
                            <label htmlFor="equipo_create_scope" className={LBL}>
                                {t('b2b_equipo_ext.scope_label')}
                            </label>
                            <select
                                id="equipo_create_scope"
                                value={createB2bScope}
                                onChange={(e) => {
                                    const nextScope = e.target.value as B2BScope;
                                    setCreateB2bScope(nextScope);
                                    if (nextScope === 'CONTRACTUAL_ADMIN') setCreateRole('ADMIN');
                                    else if (nextScope === 'SITE_AUDITOR') setCreateRole('VIEWER');
                                    else setCreateRole('OPERATOR');
                                }}
                                className={INP}
                            >
                                <option value="CONTRACTUAL_ADMIN">{t('b2b_equipo_ext.scope_CONTRACTUAL_ADMIN')}</option>
                                <option value="OPERATIONS_MANAGER">{t('b2b_equipo_ext.scope_OPERATIONS_MANAGER')}</option>
                                <option value="FIELD_WORKER">{t('b2b_equipo_ext.scope_FIELD_WORKER')}</option>
                                <option value="SITE_AUDITOR">{t('b2b_equipo_ext.scope_SITE_AUDITOR')}</option>
                            </select>
                        </div>
                    </>
                )}

                {createB2bScope === 'FIELD_WORKER' && (
                    <div>
                        <label htmlFor="equipo_create_field_spec" className={LBL}>
                            {t('b2b_equipo_ext.field_spec_label')}
                        </label>
                        <select
                            id="equipo_create_field_spec"
                            value={createFieldSpecialization}
                            onChange={(e) => setCreateFieldSpecialization(e.target.value as FieldSpecialization)}
                            className={INP}
                        >
                            <option value="STOCKPILE_FOREMAN">{t('b2b_equipo_ext.field_spec_STOCKPILE_FOREMAN')}</option>
                            <option value="EQUIPMENT_OPERATOR">{t('b2b_equipo_ext.field_spec_EQUIPMENT_OPERATOR')}</option>
                            <option value="MULTIPURPOSE_FIELD">{t('b2b_equipo_ext.field_spec_MULTIPURPOSE_FIELD')}</option>
                        </select>
                    </div>
                )}

                {accountProjects.length > 0 && createB2bScope !== 'CONTRACTUAL_ADMIN' && (
                    <div>
                        <span className={LBL}>{t('b2b_equipo_ext.assigned_projects_label')}</span>
                        <div className="max-h-36 overflow-y-auto border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                            {accountProjects.map((proj) => {
                                const checked = createAssignedProjectIds.includes(proj.projectId);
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
                                                setCreateAssignedProjectIds((prev) =>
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

                {createB2bScope === 'FIELD_WORKER' ? (
                    <div className="p-fib-13 border border-[#00AEEF]/40 bg-[#00AEEF]/5 font-mono text-microcopy text-[#00AEEF] rounded-none">
                        {t('b2b_equipo_ext.field_no_email_notice')}
                    </div>
                ) : (
                    <div>
                        <label htmlFor="equipo_create_email" className={LBL}>
                            {t('core_equipo.create_email_label')}
                        </label>
                        <input
                            id="equipo_create_email"
                            type="email"
                            required
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            placeholder={t('core_equipo.create_email_placeholder')}
                            autoComplete="off"
                            spellCheck={false}
                            className={INP}
                        />
                        {emailEval.blocked && (
                            <span className="block font-mono text-microcopy text-[#C68346] mt-fib-8">
                                {t('b2b_equipo_ext.personal_email_error')}
                            </span>
                        )}
                    </div>
                )}

                <div>
                    <label htmlFor="equipo_create_name" className={LBL}>
                        {t('core_equipo.create_name_label')}
                    </label>
                    <input
                        id="equipo_create_name"
                        type="text"
                        required
                        minLength={2}
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        placeholder={t('core_equipo.create_name_placeholder')}
                        autoComplete="off"
                        spellCheck={false}
                        className={INP}
                    />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                    <div>
                        <label htmlFor="equipo_create_country" className={LBL}>
                            {t('core_equipo.create_country_label')}
                        </label>
                        <select
                            id="equipo_create_country"
                            value={countryCode}
                            onChange={(e) => setCountryCode(e.target.value)}
                            className={INP}
                        >
                            {COUNTRY_OPTIONS.map((c) => (
                                <option key={c.code} value={c.code}>
                                    {t(`core_equipo.countries.${c.code}`, c.code)}
                                </option>
                            ))}
                        </select>
                    </div>
                    <div>
                        <label htmlFor="equipo_create_tax_id" className={LBL}>
                            {t('core_equipo.create_tax_id_label')}
                        </label>
                        <input
                            id="equipo_create_tax_id"
                            type="text"
                            value={taxId}
                            onChange={(e) => setTaxId(e.target.value)}
                            placeholder={activeCountry.taxPlaceholder}
                            autoComplete="off"
                            spellCheck={false}
                            className={INP}
                        />
                    </div>
                </div>

                <div>
                    <label htmlFor="equipo_create_job_title" className={LBL}>
                        {t('core_equipo.create_job_label')}
                    </label>
                    <input
                        id="equipo_create_job_title"
                        type="text"
                        value={jobTitle}
                        onChange={(e) => setJobTitle(e.target.value)}
                        placeholder={t('core_equipo.create_job_placeholder')}
                        autoComplete="off"
                        spellCheck={false}
                        className={INP}
                    />
                </div>

                {scopeMode !== 'OPERATIONS' && (
                    <div className="space-y-fib-8 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                        <span className={LBL}>{t('core_equipo.enabled_modules_label')}</span>
                        <div className="flex items-center justify-between p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                            <span className="text-data-dense font-mono">{t('core_shell.modules.opermaq.name')}</span>
                            <M3Switch
                                checked={createRole === 'ADMIN' ? true : modOpermaq}
                                disabled={createRole === 'ADMIN'}
                                onChange={setModOpermaq}
                                aria-label={t('core_equipo.aria_toggle_opermaq')}
                            />
                        </div>
                        <div className="flex items-center justify-between p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                            <span className="text-data-dense font-mono">{t('core_shell.modules.stockpile.name')}</span>
                            <M3Switch
                                checked={createRole === 'ADMIN' ? true : modStockpile}
                                disabled={createRole === 'ADMIN'}
                                onChange={setModStockpile}
                                aria-label={t('core_equipo.aria_toggle_stockpile')}
                            />
                        </div>
                        <div className="flex items-center justify-between p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                            <span className="text-data-dense font-mono">
                                {t('core_supply_console.supply_module_label')}
                            </span>
                            <M3Switch
                                checked={createRole === 'ADMIN' ? true : modSupply}
                                disabled={createRole === 'ADMIN'}
                                onChange={setModSupply}
                                aria-label={t('core_supply_console.aria_toggle_supply')}
                            />
                        </div>

                        {createRole === 'VIEWER' && (
                            <div className="flex items-center justify-between p-fib-13 border border-[#00AEEF]/40 bg-[#FFFFFF] dark:bg-[#000000]">
                                <div>
                                    <span className="text-data-dense font-mono block">
                                        {t('core_equipo.billing_access_title')}
                                    </span>
                                    <span className="text-microcopy font-mono text-[#475569] dark:text-[#8A93A6]">
                                        {t('core_equipo.billing_access_desc')}
                                    </span>
                                </div>
                                <M3Switch
                                    checked={canViewBilling}
                                    onChange={setCanViewBilling}
                                    aria-label={t('core_equipo.aria_toggle_billing_viewer')}
                                />
                            </div>
                        )}
                    </div>
                )}

                <div className="space-y-fib-8 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                    <span className={LBL}>{t('core_supply_console.section_supply_title')}</span>
                    <div>
                        <label htmlFor="equipo_create_phone" className={LBL}>
                            {t('core_supply_console.phone_e164_label')}
                        </label>
                        <input
                            id="equipo_create_phone"
                            type="tel"
                            value={createPhoneE164}
                            onChange={(e) => setCreatePhoneE164(e.target.value)}
                            placeholder={t('core_supply_console.phone_e164_placeholder')}
                            autoComplete="off"
                            spellCheck={false}
                            className={INP}
                        />
                    </div>

                    {scopeMode !== 'OPERATIONS' && (
                        <>
                            <div>
                                <label htmlFor="equipo_create_supply_role" className={LBL}>
                                    {t('core_supply_console.supply_role_label')}
                                </label>
                                <select
                                    id="equipo_create_supply_role"
                                    value={createSupplyRole}
                                    onChange={(e) => setCreateSupplyRole(e.target.value as SupplyOperationalRole)}
                                    className={INP}
                                >
                                    {SUPPLY_ROLE_OPTIONS.map((sr) => (
                                        <option key={sr} value={sr}>
                                            {t(`core_supply_console.role_${sr}`, sr)}
                                        </option>
                                    ))}
                                </select>
                            </div>

                            <div className="flex items-center justify-between p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                                <span className="text-microcopy font-mono uppercase">
                                    {t('core_supply_console.can_direct_purchase')}
                                </span>
                                <M3Switch
                                    checked={createCanDirectPurchase}
                                    onChange={setCreateCanDirectPurchase}
                                    aria-label={t('core_supply_console.aria_toggle_direct_purchase')}
                                />
                            </div>
                            <div className="flex items-center justify-between p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                                <span className="text-microcopy font-mono uppercase">
                                    {t('core_supply_console.allow_capex')}
                                </span>
                                <M3Switch
                                    checked={createAllowCapex}
                                    onChange={setCreateAllowCapex}
                                    aria-label={t('core_supply_console.aria_toggle_allow_capex')}
                                />
                            </div>
                        </>
                    )}
                </div>

                {feedback && (
                    <div
                        className={`p-fib-13 border text-data-dense font-mono ${
                            feedback.type === 'ok'
                                ? 'border-[#00AEEF]/40 bg-[#00AEEF]/5 text-[#00AEEF]'
                                : 'border-[#C68346] bg-[#C68346]/10 text-[#C68346]'
                        }`}
                    >
                        {feedback.text}
                    </div>
                )}

                {submitting && <M3LinearProgress indeterminate ariaLabel={t('core_equipo.creating_aria')} />}

                <button
                    type="submit"
                    disabled={submitting}
                    className="w-full min-h-[48px] py-fib-13 px-fib-21 bg-[#C68346] hover:opacity-90 text-[#000000] text-microcopy font-mono font-bold uppercase rounded-none shadow-none border-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
                >
                    {submitting ? t('core_equipo.btn_creating') : t('b2b_equipo_ext.btn_create_otp')}
                </button>
            </form>
        </aside>
    );
};

export default EquipoCreateDrawer;
