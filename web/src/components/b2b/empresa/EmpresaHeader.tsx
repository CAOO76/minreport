import React from 'react';
import { useTranslation } from 'react-i18next';
import { FLAT_ICON_BTN } from './empresaTypes';

export interface EmpresaHeaderProps {
    editing: boolean;
    canEdit: boolean;
    saveSuccess: boolean;
    passkeySupported: boolean;
    enrollingPasskey: boolean;
    onEnrollPasskey: () => void;
    onStartEdit: () => void;
    onCancelEdit: () => void;
}

export const EmpresaHeader: React.FC<EmpresaHeaderProps> = ({
    editing,
    canEdit,
    saveSuccess,
    passkeySupported,
    enrollingPasskey,
    onEnrollPasskey,
    onStartEdit,
    onCancelEdit,
}) => {
    const { t } = useTranslation();

    return (
        <header className="flex items-start justify-between border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-21 gap-fib-13">
            <div>
                <span className="text-microcopy font-mono uppercase text-[#C68346] block mb-fib-8">
                    {t('core_empresa.header_kicker')}
                </span>
                <h1 className="text-h1-header font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                    {t('core_empresa.header_title')}
                </h1>
            </div>

            <div className="flex items-center gap-fib-13">
                {saveSuccess && (
                    <span className="text-microcopy font-mono text-[#00AEEF] uppercase">
                        {t('core_empresa.badge_updated')}
                    </span>
                )}
                {canEdit && passkeySupported && (
                    <button
                        type="button"
                        onClick={onEnrollPasskey}
                        disabled={enrollingPasskey}
                        className="min-h-[48px] px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] hover:border-[#C68346] dark:hover:border-[#C68346] text-microcopy font-mono uppercase text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none transition-colors cursor-pointer disabled:opacity-50"
                    >
                        {enrollingPasskey
                            ? t('core_empresa.passkey_enrolling')
                            : t('core_empresa.btn_enroll_passkey')}
                    </button>
                )}
                {canEdit &&
                    (!editing ? (
                        <button
                            type="button"
                            onClick={onStartEdit}
                            title={t('core_empresa.btn_edit_enable')}
                            aria-label={t('core_empresa.btn_edit_enable')}
                            className={FLAT_ICON_BTN}
                        >
                            <span className="material-symbols-outlined text-[20px]">edit</span>
                        </button>
                    ) : (
                        <button
                            type="button"
                            onClick={onCancelEdit}
                            title={t('core_empresa.btn_edit_cancel')}
                            aria-label={t('core_empresa.btn_edit_cancel')}
                            className={FLAT_ICON_BTN}
                        >
                            <span className="material-symbols-outlined text-[20px]">close</span>
                        </button>
                    ))}
            </div>
        </header>
    );
};

export default EmpresaHeader;
