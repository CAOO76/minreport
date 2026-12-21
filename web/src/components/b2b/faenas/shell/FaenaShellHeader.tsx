import React from 'react';
import { useTranslation } from 'react-i18next';
import { FLAT_ICON_BTN, type ShellTab } from './shellTypes';

export interface FaenaShellHeaderProps {
    projectName: string;
    subtitleParts: string[];
    isDraft: boolean;
    isBlockedLegal: boolean;
    eligibility: string;
    openCriticalCount: number;
    completedCoreCount: number;
    totalCoreCount: number;
    nextIncompleteDraftTab: ShellTab | null;
    activeTab: ShellTab;
    readOnly: boolean;
    isAnyBusy: boolean;
    onBack: () => void;
    onJumpToTab: (tab: ShellTab, findingId?: string | null) => void;
    onReprocess: () => void;
    onConsolidateDraft: () => void;
}

export const FaenaShellHeader: React.FC<FaenaShellHeaderProps> = ({
    projectName,
    subtitleParts,
    isDraft,
    isBlockedLegal,
    eligibility,
    openCriticalCount,
    completedCoreCount,
    totalCoreCount,
    nextIncompleteDraftTab,
    activeTab,
    readOnly,
    isAnyBusy,
    onBack,
    onJumpToTab,
    onReprocess,
    onConsolidateDraft,
}) => {
    const { t } = useTranslation();

    return (
        <header className="h-14 shrink-0 px-fib-21 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center justify-between gap-fib-13">
            <div className="flex items-center gap-fib-13 min-w-0">
                <button
                    type="button"
                    onClick={onBack}
                    title={t('b2b_faenas.back_to_list')}
                    aria-label={t('b2b_faenas.back_to_list')}
                    className={FLAT_ICON_BTN}
                >
                    <span className="material-symbols-outlined text-[22px]">arrow_back</span>
                </button>
                <div className="min-w-0">
                    <h1 className="text-h1-header font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate leading-tight">
                        {projectName || '—'}
                    </h1>
                    {subtitleParts.length > 0 && (
                        <p className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#8A93A6] truncate leading-tight">
                            {subtitleParts.join(' · ')}
                        </p>
                    )}
                </div>
            </div>

            <div className="flex items-center gap-fib-8 shrink-0">
                {isDraft ? (
                    <div className="inline-flex items-center gap-fib-8 font-mono text-data-dense font-bold uppercase tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                        <span className="material-symbols-outlined text-[20px] text-[#C68346]">
                            edit_note
                        </span>
                        <span>
                            {t('b2b_faenas.draft_progress_short', {
                                done: completedCoreCount,
                                total: totalCoreCount,
                            })}
                        </span>
                        {nextIncompleteDraftTab && nextIncompleteDraftTab !== activeTab && (
                            <button
                                type="button"
                                onClick={() => onJumpToTab(nextIncompleteDraftTab, null)}
                                title={t('b2b_faenas.btn_go_remediate')}
                                aria-label={t('b2b_faenas.btn_go_remediate')}
                                className={FLAT_ICON_BTN}
                            >
                                <span className="material-symbols-outlined text-[20px]">
                                    arrow_forward
                                </span>
                            </button>
                        )}
                    </div>
                ) : isBlockedLegal ? (
                    <span className="inline-flex items-center gap-fib-8 font-mono text-data-dense font-bold uppercase tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                        <span className="material-symbols-outlined text-[20px] text-[#C68346]">
                            warning
                        </span>
                        <span>{t('b2b_faenas.eligibility_blocked_short')}</span>
                    </span>
                ) : eligibility === 'ELIGIBLE_WITH_GAPS' ? (
                    <span className="inline-flex items-center gap-fib-8 font-mono text-data-dense font-bold uppercase tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                        <span className="material-symbols-outlined text-[20px] text-[#C68346]">
                            warning
                        </span>
                        <span>
                            {openCriticalCount > 0
                                ? `${t('b2b_faenas.eligibility_with_gaps_short')} (${openCriticalCount})`
                                : t('b2b_faenas.eligibility_with_gaps_short')}
                        </span>
                    </span>
                ) : openCriticalCount > 0 ? (
                    <span className="inline-flex items-center gap-fib-8 font-mono text-data-dense font-bold uppercase tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                        <span className="material-symbols-outlined text-[20px] text-[#C68346]">
                            warning
                        </span>
                        <span>
                            {t('b2b_faenas.alerts_critical_short', {
                                count: openCriticalCount,
                            })}
                        </span>
                    </span>
                ) : null}

                {!readOnly && (
                    <>
                        <button
                            type="button"
                            onClick={onReprocess}
                            disabled={isAnyBusy}
                            title={t('b2b_faenas.reprocess_cas_title')}
                            aria-label={t('b2b_faenas.reprocess_cas_title')}
                            className={FLAT_ICON_BTN}
                        >
                            <span className="material-symbols-outlined text-[22px]">refresh</span>
                        </button>

                        {isDraft && (
                            <button
                                type="button"
                                onClick={onConsolidateDraft}
                                disabled={isAnyBusy}
                                title={t('b2b_faenas.draft_consolidate_btn')}
                                aria-label={t('b2b_faenas.draft_consolidate_btn')}
                                className="min-w-[48px] min-h-[48px] px-fib-13 bg-[#C68346] hover:opacity-90 text-[#000000] border-0 outline-none font-mono text-data-dense font-bold uppercase tracking-wider disabled:opacity-40 disabled:cursor-not-allowed transition-opacity cursor-pointer rounded-none shadow-none inline-flex items-center justify-center gap-fib-8 shrink-0"
                            >
                                <span
                                    aria-hidden="true"
                                    className="material-symbols-outlined text-[22px]"
                                >
                                    done_all
                                </span>
                                <span className="hidden sm:inline whitespace-nowrap">
                                    {t('b2b_faenas.draft_consolidate_btn')}
                                </span>
                            </button>
                        )}
                    </>
                )}
            </div>
        </header>
    );
};
