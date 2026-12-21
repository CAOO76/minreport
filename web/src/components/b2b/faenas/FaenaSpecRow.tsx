import React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import CopyButton from '../../common/CopyButton';
import M3LinearProgress from '../../common/M3LinearProgress';

const DEFAULT_UNDECLARED_FALLBACK = '[Información técnica no declarada en ficha]';

export interface FaenaSpecRowProps {
    label: string;
    value?: string | number | null;
    mono?: boolean;
    copyable?: boolean;
    fallback?: string;
    exception?: 'critical' | 'attention' | 'verified' | null;
    action?: React.ReactNode;
}

export const FaenaSpecRow: React.FC<FaenaSpecRowProps> = ({
    label,
    value,
    mono = true,
    copyable = false,
    fallback,
    exception = null,
    action,
}) => {
    const { t } = useTranslation();
    const resolvedFallback =
        fallback ?? t('b2b_faenas.tenure_empty', DEFAULT_UNDECLARED_FALLBACK);
    const rawStr = value === null || value === undefined ? '' : String(value).trim();
    const hasValue = rawStr.length > 0;

    const exceptionBorderClass =
        exception === 'critical'
            ? 'border-l-[3px] border-l-[#C68346] pl-fib-13'
            : exception === 'attention'
              ? 'border-l-[3px] border-l-[#94A3B8] dark:border-l-[#475569] pl-fib-13'
              : exception === 'verified'
                ? 'border-l-[3px] border-l-[#00AEEF] pl-fib-13'
                : null;

    return (
        <div
            className={cn(
                'grid grid-cols-1 sm:grid-cols-[minmax(180px,38.2%)_minmax(0,1fr)] gap-fib-8 sm:gap-fib-13 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] items-baseline rounded-none shadow-none',
                exceptionBorderClass
            )}
        >
            <span className="text-data-dense font-mono uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                {label}
            </span>

            <div className="flex items-center justify-between gap-fib-8 min-w-0">
                <div className="flex items-center gap-fib-8 min-w-0">
                    {exception === 'critical' && (
                        <span
                            aria-hidden="true"
                            className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0"
                        >
                            warning
                        </span>
                    )}
                    {exception === 'attention' && (
                        <span
                            aria-hidden="true"
                            className="material-symbols-outlined text-[18px] text-[#64748B] dark:text-[#8A93A6] shrink-0"
                        >
                            info
                        </span>
                    )}
                    {exception === 'verified' && (
                        <span
                            aria-hidden="true"
                            className="material-symbols-outlined text-[18px] text-[#00AEEF] shrink-0"
                        >
                            verified
                        </span>
                    )}
                    <span
                        className={cn(
                            'text-body-main tabular-nums break-words min-w-0',
                            mono && 'font-mono',
                            hasValue
                                ? cn(
                                      'text-[#0F172A] dark:text-[#F3F4F6] select-text',
                                      exception === 'critical' && 'font-semibold'
                                  )
                                : 'text-[#64748B] dark:text-[#5A6072] select-none'
                        )}
                    >
                        {hasValue ? rawStr : resolvedFallback}
                    </span>
                </div>

                {(copyable && hasValue) || action ? (
                    <div className="flex items-center gap-fib-8 shrink-0">
                        {copyable && hasValue && <CopyButton value={rawStr} />}
                        {action}
                    </div>
                ) : null}
            </div>
        </div>
    );
};

export interface FaenaEmptyPillarStateProps {
    message?: string;
    uploadLabel?: string;
    uploading?: boolean;
    readOnly?: boolean;
    onUpload?: () => void;
    extraAction?: React.ReactNode;
}

export const FaenaEmptyPillarState: React.FC<FaenaEmptyPillarStateProps> = ({
    message,
    uploadLabel,
    uploading = false,
    readOnly = false,
    onUpload,
    extraAction,
}) => {
    const { t } = useTranslation();
    const resolvedMessage =
        message ?? t('b2b_faenas.tenure_empty', DEFAULT_UNDECLARED_FALLBACK);
    const resolvedUploadLabel =
        uploadLabel ?? t('b2b_digest.btn_select_pdf', 'Seleccionar PDF');

    return (
        <div className="space-y-fib-13 rounded-none shadow-none">
            {uploading && (
                <M3LinearProgress indeterminate ariaLabel={resolvedUploadLabel} />
            )}
            <div className="py-fib-21 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                <span className="text-body-main font-mono text-[#64748B] dark:text-[#5A6072] select-none">
                    {resolvedMessage}
                </span>

                {(extraAction || (!readOnly && onUpload)) && (
                    <div className="flex items-center gap-fib-8 shrink-0">
                        {extraAction}
                        {!readOnly && onUpload && (
                            <button
                                type="button"
                                disabled={uploading}
                                onClick={onUpload}
                                title={resolvedUploadLabel}
                                aria-label={resolvedUploadLabel}
                                className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#C68346] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                                <span className="material-symbols-outlined text-[24px]">
                                    upload_file
                                </span>
                            </button>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
};

export default FaenaSpecRow;
