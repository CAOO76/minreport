import React from 'react';
import { useTranslation } from 'react-i18next';
import type { PillarFinding } from '../../../../contracts/mining-projects.contracts';
import { FLAT_ICON_BTN } from './shellTypes';

export interface FaenaConsolidationSummaryProps {
    blockingReasons: PillarFinding[];
    openGaps: PillarFinding[];
    onTriggerClarificationUpload: (findingId: string, ruleCode: string, title: string) => void;
}

export const FaenaConsolidationSummary: React.FC<FaenaConsolidationSummaryProps> = ({
    blockingReasons,
    openGaps,
    onTriggerClarificationUpload,
}) => {
    const { t } = useTranslation();
    if (blockingReasons.length === 0 && openGaps.length === 0) return null;

    return (
        <div className="space-y-fib-13 border-t border-b border-[#E2E8F0] dark:border-[#12151C] py-fib-13">
            {blockingReasons.length > 0 && (
                <div className="space-y-fib-8">
                    <div className="font-mono text-data-dense font-bold uppercase text-[#C68346]">
                        {t('b2b_faenas.consolidation_blocking_title', {
                            count: blockingReasons.length,
                        })}
                    </div>
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                        {blockingReasons.map((f) => (
                            <div
                                key={f.findingId}
                                className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-center justify-between gap-fib-8"
                            >
                                <span className="font-sans text-data-dense text-[#0F172A] dark:text-[#F3F4F6] min-w-0 break-words">
                                    {f.title}
                                </span>
                                <button
                                    type="button"
                                    onClick={() =>
                                        onTriggerClarificationUpload(
                                            f.findingId,
                                            f.ruleCode,
                                            f.title
                                        )
                                    }
                                    title={t('b2b_faenas.attach_clarification_aria')}
                                    aria-label={t('b2b_faenas.attach_clarification_aria')}
                                    className={FLAT_ICON_BTN}
                                >
                                    <span className="material-symbols-outlined text-[20px]">
                                        upload_file
                                    </span>
                                </button>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {openGaps.length > 0 && (
                <div className="space-y-fib-8">
                    <div className="font-mono text-data-dense font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_faenas.consolidation_open_gaps_title', {
                            count: openGaps.length,
                        })}
                    </div>
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                        {openGaps.slice(0, 8).map((f) => (
                            <div
                                key={f.findingId}
                                className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#94A3B8] dark:border-l-[#475569] flex items-center justify-between gap-fib-8"
                            >
                                <span className="font-sans text-data-dense text-[#0F172A] dark:text-[#F3F4F6] min-w-0 break-words">
                                    {f.title}
                                </span>
                                <button
                                    type="button"
                                    onClick={() =>
                                        onTriggerClarificationUpload(
                                            f.findingId,
                                            f.ruleCode,
                                            f.title
                                        )
                                    }
                                    title={t('b2b_faenas.attach_clarification_aria')}
                                    aria-label={t('b2b_faenas.attach_clarification_aria')}
                                    className={FLAT_ICON_BTN}
                                >
                                    <span className="material-symbols-outlined text-[20px]">
                                        upload_file
                                    </span>
                                </button>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
};
