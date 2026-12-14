import React from 'react';
import { useTranslation } from 'react-i18next';
import CopyButton from '../../common/CopyButton';
import type { B2BMemberRecord } from '../../../services/StaffService';
import {
    deriveOptInStatus,
    FLAT_ICON_BTN,
    optInStatusClass,
    roleTextClass,
} from './equipoTypes';

export interface EquipoMemberRowProps {
    member: B2BMemberRecord;
    currentUserUid?: string;
    onOpenSelfEnrollment: (member: B2BMemberRecord) => void;
    onOpenEdit: (member: B2BMemberRecord) => void;
    onOpenDelete: (member: B2BMemberRecord) => void;
}

export const EquipoMemberRow: React.FC<EquipoMemberRowProps> = ({
    member,
    currentUserUid,
    onOpenSelfEnrollment,
    onOpenEdit,
    onOpenDelete,
}) => {
    const { t } = useTranslation();
    const undeclaredLabel = t('core_equipo.undeclared');
    const isOwner = member.role === 'OWNER';
    const isSelfRow = Boolean(currentUserUid && member.uid === currentUserUid);
    const opermaqEnabled = Boolean(member.allowedModules?.opermaq);
    const stockpileEnabled = Boolean(member.allowedModules?.stockpile);
    const supplyEnabled = Boolean(member.allowedModules?.supply);
    const billingEnabled = Boolean(member.canViewBilling);
    const memberStatus = String(member.status || 'ACTIVE').toUpperCase();
    const optInStatus = deriveOptInStatus(member);
    const isFieldInternalEmail = String(member.email || '').endsWith('@internal.minreport.local');
    const b2bScope = (member as { b2bScope?: string }).b2bScope;
    const assignedProjectIds = (member as { assignedProjectIds?: unknown[] }).assignedProjectIds;
    const assignedSitesCount = Array.isArray(assignedProjectIds) ? assignedProjectIds.length : 0;

    return (
        <tr className="hover:bg-[#FFFFFF]/60 dark:hover:bg-[#000000]/40 transition-colors">
            <td className="py-fib-13 px-fib-13 align-top">
                <div className="font-sans font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                    {member.fullName || undeclaredLabel}
                </div>
                <div className="flex items-center gap-fib-8 text-microcopy text-[#475569] dark:text-[#8A93A6] mt-fib-8">
                    {isFieldInternalEmail ? (
                        <span
                            className="inline-flex items-center gap-fib-8 text-[#00AEEF]"
                            aria-label={t('b2b_equipo_ext.channel_field_badge')}
                            title={t('b2b_equipo_ext.channel_field_badge')}
                        >
                            <span className="material-symbols-outlined text-[16px]">smartphone</span>
                        </span>
                    ) : (
                        <>
                            <span className="select-text">{member.email}</span>
                            <CopyButton value={member.email} title={t('core_equipo.copy_email')} />
                        </>
                    )}
                </div>
                {(b2bScope || assignedSitesCount > 0) && (
                    <div className="text-microcopy text-[#C68346] mt-fib-8 uppercase">
                        {b2bScope ? String(t(`b2b_equipo_ext.scope_${b2bScope}`, b2bScope)) : ''}
                        {assignedSitesCount > 0
                            ? `${b2bScope ? ' · ' : ''}${t('b2b_equipo_ext.sites_count_badge', { count: assignedSitesCount })}`
                            : ''}
                    </div>
                )}
                <div className="text-microcopy text-[#475569] dark:text-[#8A93A6] mt-fib-8">
                    {member.jobTitle ? member.jobTitle : undeclaredLabel}
                    {member.taxId ? ` · ${member.countryCode || 'CL'} ${member.taxId}` : ''}
                </div>
                {(member.phoneE164 || member.supplyProfile?.role) && (
                    <div className="text-microcopy mt-fib-8 flex flex-wrap items-center gap-fib-8">
                        {member.phoneE164 && (
                            <span className="inline-flex items-center gap-fib-8">
                                <span className="text-[#475569] dark:text-[#8A93A6] select-text">
                                    {member.phoneE164}
                                </span>
                                <CopyButton
                                    value={member.phoneE164}
                                    title={t('core_common.copy_value')}
                                />
                            </span>
                        )}
                        <span className={optInStatusClass(optInStatus)}>
                            {t(`core_supply_console.optin_${optInStatus}`)}
                        </span>
                        {member.supplyProfile?.role && (
                            <span className="text-[#475569] dark:text-[#8A93A6]">
                                · {t(`core_supply_console.role_${member.supplyProfile.role}`, member.supplyProfile.role)}
                            </span>
                        )}
                    </div>
                )}
            </td>
            <td className="py-fib-13 px-fib-13 align-top">
                <span className={roleTextClass(member.role)}>
                    {t(`core_equipo.role_${member.role}`, member.role)}
                </span>
            </td>
            <td className="py-fib-13 px-fib-13 align-top">
                <div className="space-y-fib-8 text-microcopy">
                    <div>
                        <span className="text-[#475569] dark:text-[#8A93A6]">
                            {t('b2b_equipo_ext.mod_opq_short')}:{' '}
                        </span>
                        <span className={opermaqEnabled ? 'text-[#00AEEF]' : 'text-[#475569] dark:text-[#8A93A6]'}>
                            {opermaqEnabled ? t('core_equipo.mod_on') : t('core_equipo.mod_off')}
                        </span>
                    </div>
                    <div>
                        <span className="text-[#475569] dark:text-[#8A93A6]">
                            {t('b2b_equipo_ext.mod_stk_short')}:{' '}
                        </span>
                        <span className={stockpileEnabled ? 'text-[#00AEEF]' : 'text-[#475569] dark:text-[#8A93A6]'}>
                            {stockpileEnabled ? t('core_equipo.mod_on') : t('core_equipo.mod_off')}
                        </span>
                    </div>
                    <div>
                        <span className="text-[#475569] dark:text-[#8A93A6]">
                            {t('core_supply_console.sup_short')}:{' '}
                        </span>
                        <span className={supplyEnabled ? 'text-[#00AEEF]' : 'text-[#475569] dark:text-[#8A93A6]'}>
                            {supplyEnabled ? t('core_equipo.mod_on') : t('core_equipo.mod_off')}
                        </span>
                    </div>
                </div>
            </td>
            <td className="py-fib-13 px-fib-13 align-top">
                <span
                    className={`text-microcopy ${
                        billingEnabled
                            ? 'text-[#00AEEF]'
                            : 'text-[#475569] dark:text-[#8A93A6]'
                    }`}
                >
                    {billingEnabled ? t('core_equipo.yes') : t('core_equipo.no')}
                </span>
            </td>
            <td className="py-fib-13 px-fib-13 align-top">
                <span
                    className={`text-microcopy ${
                        memberStatus === 'ACTIVE'
                            ? 'text-[#00AEEF]'
                            : 'text-[#C68346]'
                    }`}
                >
                    {t(`core_equipo.status_${memberStatus}`, memberStatus)}
                </span>
            </td>
            <td className="py-fib-13 px-fib-13 align-top text-right">
                <div className="inline-flex items-center gap-fib-8">
                    {isSelfRow && (
                        <button
                            type="button"
                            onClick={() => onOpenSelfEnrollment(member)}
                            title={t('core_supply_console.self_enroll_open_btn')}
                            aria-label={t('core_supply_console.self_enroll_open_btn')}
                            className={`${FLAT_ICON_BTN} hover:text-[#C68346]`}
                        >
                            <span className="material-symbols-outlined text-[18px]">tune</span>
                        </button>
                    )}
                    <button
                        type="button"
                        disabled={isOwner}
                        onClick={() => onOpenEdit(member)}
                        title={isOwner ? t('core_equipo.btn_owner_locked_edit') : t('core_equipo.btn_edit_member')}
                        aria-label={isOwner ? t('core_equipo.btn_owner_locked_edit') : t('core_equipo.btn_edit_member')}
                        className={FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[18px]">edit</span>
                    </button>
                    <button
                        type="button"
                        disabled={isOwner}
                        onClick={() => onOpenDelete(member)}
                        title={isOwner ? t('core_equipo.btn_owner_locked_delete') : t('core_equipo.btn_delete_member')}
                        aria-label={isOwner ? t('core_equipo.btn_owner_locked_delete') : t('core_equipo.btn_delete_member')}
                        className={`${FLAT_ICON_BTN} hover:text-[#C68346]`}
                    >
                        <span className="material-symbols-outlined text-[18px]">delete</span>
                    </button>
                </div>
            </td>
        </tr>
    );
};

export default EquipoMemberRow;
