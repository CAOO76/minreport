import React from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { B2BMemberRecord } from '../../../services/StaffService';
import {
    FAENAS_FLAT_ICON_BTN,
    FAENAS_INP,
    FAENAS_LBL,
    FAENAS_PRIMARY_BTN,
} from './faenasFormTypes';

export interface TopologyUpgradeDrawerProps {
    members: B2BMemberRecord[];
    upgradeManagerUid: string;
    onChangeManagerUid: (uid: string) => void;
    onSubmit: (e: React.FormEvent) => void;
    onClose: () => void;
}

export const TopologyUpgradeDrawer: React.FC<TopologyUpgradeDrawerProps> = ({
    members,
    upgradeManagerUid,
    onChangeManagerUid,
    onSubmit,
    onClose,
}) => {
    const { t } = useTranslation();

    return (
        <form
            onSubmit={onSubmit}
            autoComplete="off"
            spellCheck={false}
            className="border border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 space-y-fib-13 rounded-none shadow-none"
        >
            <div className="flex items-center justify-between border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-8">
                <span className="font-mono text-data-dense uppercase font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                    {t('b2b_topology.upgrade_title')}
                </span>
                <button
                    type="button"
                    onClick={onClose}
                    title={t('core_common.close')}
                    aria-label={t('core_common.close')}
                    className={FAENAS_FLAT_ICON_BTN}
                >
                    <span className="material-symbols-outlined text-[20px]">close</span>
                </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-[61.8fr_38.2fr] gap-fib-13 items-end">
                <div>
                    <label htmlFor="upgrade_mgr_select" className={FAENAS_LBL}>
                        {t('b2b_faenas.field_primary_mgr')}
                    </label>
                    <select
                        id="upgrade_mgr_select"
                        value={upgradeManagerUid}
                        onChange={(e) => onChangeManagerUid(e.target.value)}
                        aria-label={t('b2b_faenas.select_existing_manager_hint')}
                        className={FAENAS_INP}
                    >
                        <option value="">—</option>
                        {members.map((m) => (
                            <option key={m.uid} value={m.uid}>
                                {m.fullName} ({m.email})
                            </option>
                        ))}
                    </select>
                </div>

                <div className="flex items-center justify-between md:justify-end gap-fib-13">
                    <Link
                        to="/b2b/equipo"
                        className="min-h-[48px] px-fib-13 py-fib-8 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] font-mono text-data-dense uppercase text-[#0F172A] dark:text-[#F3F4F6] hover:border-[#475569] dark:hover:border-[#8A93A6] inline-flex items-center rounded-none shadow-none transition-colors"
                    >
                        {t('b2b_faenas.manage_team_link')}
                    </Link>
                </div>
            </div>

            <div className="flex justify-end">
                <button type="submit" className={FAENAS_PRIMARY_BTN}>
                    {t('b2b_topology.upgrade_btn')}
                </button>
            </div>
        </form>
    );
};

export default TopologyUpgradeDrawer;
