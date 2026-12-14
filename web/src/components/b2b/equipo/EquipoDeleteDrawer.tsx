import React from 'react';
import { useTranslation } from 'react-i18next';
import M3LinearProgress from '../../common/M3LinearProgress';
import type { B2BMemberRecord } from '../../../services/StaffService';
import { FLAT_ICON_BTN } from './equipoTypes';

export interface EquipoDeleteDrawerProps {
    member: B2BMemberRecord;
    submitting: boolean;
    error: string | null;
    onConfirm: (e: React.FormEvent) => void;
    onClose: () => void;
}

export const EquipoDeleteDrawer: React.FC<EquipoDeleteDrawerProps> = ({
    member,
    submitting,
    error,
    onConfirm,
    onClose,
}) => {
    const { t } = useTranslation();

    return (
        <form
            onSubmit={onConfirm}
            autoComplete="off"
            spellCheck={false}
            className="border border-[#C68346] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 rounded-none shadow-none space-y-fib-13"
        >
            <div className="flex items-center justify-between border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-13">
                <div>
                    <span className="text-microcopy font-mono uppercase text-[#C68346] block">
                        {t('core_equipo.delete_kicker')}
                    </span>
                    <h3 className="text-h2-section font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                        {member.fullName} · <span className="font-mono text-data-dense select-text">{member.email}</span>
                    </h3>
                </div>
                <button
                    type="button"
                    onClick={onClose}
                    title={t('core_equipo.btn_cancel_delete')}
                    aria-label={t('core_equipo.btn_cancel_delete')}
                    className={FLAT_ICON_BTN}
                >
                    <span className="material-symbols-outlined text-[20px]">close</span>
                </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-fib-13 text-data-dense font-mono">
                <span className="text-[#475569] dark:text-[#8A93A6] uppercase text-microcopy">
                    {t('core_equipo.label_seat_role')}:{' '}
                    <span className="text-[#0F172A] dark:text-[#F3F4F6]">
                        {t(`core_equipo.role_${member.role}`, member.role)}
                    </span>
                </span>
                <span className="text-[#C68346] uppercase text-microcopy">
                    {t('b2b_equipo_ext.err_stepup_required')}
                </span>
            </div>

            {error && (
                <div className="p-fib-13 border border-[#C68346] bg-[#C68346]/10 text-data-dense font-mono text-[#C68346]">
                    {error}
                </div>
            )}

            {submitting && <M3LinearProgress indeterminate ariaLabel={t('core_equipo.revoking_aria')} />}

            <div className="flex items-center justify-end gap-fib-13 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                <button
                    type="button"
                    onClick={onClose}
                    disabled={submitting}
                    className="min-h-[48px] px-fib-21 py-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] text-microcopy font-mono uppercase rounded-none shadow-none cursor-pointer disabled:opacity-40"
                >
                    {t('core_common.cancel')}
                </button>
                <button
                    type="submit"
                    disabled={submitting}
                    className="min-h-[48px] px-fib-21 py-fib-13 bg-[#C68346] hover:opacity-90 text-[#000000] text-microcopy font-mono font-bold uppercase rounded-none shadow-none border-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
                >
                    {submitting ? t('core_equipo.btn_revoking') : t('core_equipo.btn_confirm_delete')}
                </button>
            </div>
        </form>
    );
};

export default EquipoDeleteDrawer;
