import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import M3LinearProgress from '../../common/M3LinearProgress';
import { b2bProjectsService } from '../../../services/b2bProjectsService';
import type { MiningProjectProfile } from '../../../contracts/mining-projects.contracts';

export interface FaenaDraftCreateDialogProps {
    open: boolean;
    accountId: string;
    onCreated: (project: MiningProjectProfile) => void;
    onCancel: () => void;
}

const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0';

export const FaenaDraftCreateDialog: React.FC<FaenaDraftCreateDialogProps> = ({
    open,
    accountId,
    onCreated,
    onCancel,
}) => {
    const { t } = useTranslation();
    const inputId = useId();
    const inputRef = useRef<HTMLInputElement | null>(null);
    const [projectName, setProjectName] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    useEffect(() => {
        if (!open) return;
        setProjectName('');
        setErrorMsg(null);
        setSubmitting(false);
        const frame = window.requestAnimationFrame(() => {
            inputRef.current?.focus();
        });
        return () => window.cancelAnimationFrame(frame);
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !submitting) {
                onCancel();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [open, submitting, onCancel]);

    if (!open) return null;

    const trimmedName = projectName.trim();
    const canSubmit = trimmedName.length >= 2 && !submitting && Boolean(accountId);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!canSubmit) return;
        setSubmitting(true);
        setErrorMsg(null);
        try {
            const res = await b2bProjectsService.createDraftProject(accountId, {
                projectName: trimmedName,
            });
            onCreated(res.project);
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_faenas.err_authorized_op'));
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${inputId}-title`}
            className="fixed inset-0 z-[180] flex items-center justify-center p-fib-21 bg-black/75 select-none"
        >
            <div className="w-full max-w-lg bg-[#FFFFFF] dark:bg-[#07090D] border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none">
                <header className="h-14 px-fib-21 bg-[#FFFFFF] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                    <h2
                        id={`${inputId}-title`}
                        className="text-h1-header font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate"
                    >
                        {t('b2b_faenas.draft_title')}
                    </h2>
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={submitting}
                        title={t('b2b_faenas.reg_close_aria')}
                        aria-label={t('b2b_faenas.reg_close_aria')}
                        className={FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[22px]">close</span>
                    </button>
                </header>

                {submitting && (
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.draft_title')} />
                )}

                <form
                    onSubmit={handleSubmit}
                    autoComplete="off"
                    spellCheck={false}
                    className="p-fib-21 space-y-fib-21"
                >
                    <div>
                        <label
                            htmlFor={inputId}
                            className="block font-mono text-data-dense uppercase text-[#475569] dark:text-[#8A93A6] mb-fib-8"
                        >
                            {t('b2b_faenas.field_name')}
                        </label>
                        <input
                            ref={inputRef}
                            id={inputId}
                            type="text"
                            value={projectName}
                            onChange={(e) => setProjectName(e.target.value)}
                            disabled={submitting}
                            autoComplete="off"
                            spellCheck={false}
                            minLength={2}
                            maxLength={180}
                            required
                            className="w-full h-14 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] px-fib-13 text-body-main font-sans text-[#0F172A] dark:text-[#F3F4F6] focus:outline-none focus:border-[#C68346] rounded-none shadow-none transition-colors disabled:opacity-50 select-text"
                        />
                    </div>

                    {errorMsg && (
                        <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-sans text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                            {errorMsg}
                        </div>
                    )}

                    <div className="flex items-center justify-end gap-fib-13 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                        <button
                            type="button"
                            onClick={onCancel}
                            disabled={submitting}
                            className="min-h-[48px] px-fib-13 bg-transparent border-0 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] font-mono text-data-dense font-bold uppercase cursor-pointer rounded-none shadow-none transition-colors disabled:opacity-40"
                        >
                            {t('b2b_stepup.cancel_btn')}
                        </button>
                        <button
                            type="submit"
                            disabled={!canSubmit}
                            aria-label={t('b2b_faenas.draft_create_btn')}
                            className="min-h-[48px] px-fib-21 bg-[#C68346] hover:opacity-90 text-[#000000] font-mono text-data-dense font-bold uppercase border-0 cursor-pointer rounded-none shadow-none transition-opacity disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center justify-center gap-fib-8"
                        >
                            <span>{t('b2b_faenas.draft_create_btn')}</span>
                            <span
                                aria-hidden="true"
                                className="material-symbols-outlined text-[20px]"
                            >
                                arrow_forward
                            </span>
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};

export default FaenaDraftCreateDialog;
