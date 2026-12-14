import React from 'react';
import { useTranslation } from 'react-i18next';
import CopyButton from '../../common/CopyButton';
import { FLAT_ICON_BTN } from './equipoTypes';

export interface EquipoHeaderProps {
    accountId: string;
    scopeMode?: 'ADMIN' | 'OPERATIONS';
    createOpen: boolean;
    onToggleCreate: () => void;
    onOpenSelfEnrollment: () => void;
    onRefresh: () => void;
}

export const EquipoHeader: React.FC<EquipoHeaderProps> = ({
    accountId,
    scopeMode = 'ADMIN',
    createOpen,
    onToggleCreate,
    onOpenSelfEnrollment,
    onRefresh,
}) => {
    const { t } = useTranslation();

    return (
        <header className="border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-21 flex flex-col sm:flex-row sm:items-end justify-between gap-fib-13">
            <div>
                <span className="text-microcopy font-mono uppercase text-[#C68346] block mb-fib-8">
                    {scopeMode === 'OPERATIONS'
                        ? t('b2b_operacion.kicker')
                        : t('core_equipo.header_kicker')}
                </span>
                <h1 className="text-h1-header font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                    {scopeMode === 'OPERATIONS'
                        ? t('core_shell.nav_operacion_equipo')
                        : t('core_equipo.header_title')}
                </h1>
            </div>

            <div className="flex items-center gap-fib-13">
                <span className="text-microcopy font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] select-text">
                    {t('core_equipo.tenant_prefix')}: {accountId}
                </span>
                <CopyButton value={accountId} title={t('core_equipo.copy_tenant_id')} />
                <button
                    type="button"
                    onClick={onToggleCreate}
                    title={createOpen ? t('b2b_equipo_ext.btn_close_create') : t('b2b_equipo_ext.btn_add_member')}
                    aria-label={createOpen ? t('b2b_equipo_ext.btn_close_create') : t('b2b_equipo_ext.btn_add_member')}
                    className={`${FLAT_ICON_BTN} ${createOpen ? 'text-[#C68346] hover:text-[#C68346]' : 'hover:text-[#C68346]'}`}
                >
                    <span className="material-symbols-outlined text-[20px]">
                        {createOpen ? 'close' : 'person_add'}
                    </span>
                </button>
                {scopeMode !== 'OPERATIONS' && (
                    <button
                        type="button"
                        onClick={onOpenSelfEnrollment}
                        title={t('core_supply_console.self_enroll_open_btn')}
                        aria-label={t('core_supply_console.self_enroll_open_btn')}
                        className={`${FLAT_ICON_BTN} hover:text-[#C68346]`}
                    >
                        <span className="material-symbols-outlined text-[20px]">tune</span>
                    </button>
                )}
                <button
                    type="button"
                    onClick={onRefresh}
                    title={t('core_equipo.btn_refresh')}
                    aria-label={t('core_equipo.btn_refresh')}
                    className={FLAT_ICON_BTN}
                >
                    <span className="material-symbols-outlined text-[20px]">refresh</span>
                </button>
            </div>
        </header>
    );
};

export default EquipoHeader;
