import React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';

export interface HitlComparisonDiffItem {
    id?: string;
    field: string;
    current: string;
    suggested: string;
    sourcePage?: number;
    confidence?: number;
    severity?: 'NOMINAL' | 'ATTENTION' | 'CRITICAL';
}

export function getHitlDiffItemKey(item: HitlComparisonDiffItem, idx: number): string {
    return item.id || `${item.field}__${idx}`;
}

export interface HitlDiffListProps {
    items: HitlComparisonDiffItem[];
    granularSelection?: boolean;
    approvedMap?: Record<string, boolean>;
    onToggleKey?: (key: string) => void;
    onSetAll?: (approved: boolean) => void;
    headerLabel?: string;
    countLabel?: string;
    maxHeightClass?: string;
    className?: string;
}

export const HitlDiffList: React.FC<HitlDiffListProps> = ({
    items,
    granularSelection = false,
    approvedMap = {},
    onToggleKey,
    onSetAll,
    headerLabel,
    countLabel,
    maxHeightClass = 'max-h-[55vh]',
    className,
}) => {
    const { t } = useTranslation();

    if (!items || items.length === 0) {
        return null;
    }

    const diffKeys = items.map((item, idx) => getHitlDiffItemKey(item, idx));
    const approvedCount = diffKeys.filter((k) => approvedMap[k] !== false).length;
    const selectAllLabel = t('core_common.hitl_select_all');
    const deselectAllLabel = t('core_common.hitl_deselect_all');

    return (
        <div
            className={cn(
                'border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] rounded-none shadow-none',
                className
            )}
        >
            <div className="px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                <span className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                    {headerLabel || t('core_common.hitl_diff_header')}
                </span>
                {granularSelection && (
                    <div className="flex items-center gap-fib-8 shrink-0">
                        <span className="font-mono text-microcopy tabular-nums text-[#00AEEF]">
                            {countLabel ?? `${approvedCount}/${items.length}`}
                        </span>
                        {onSetAll && (
                            <>
                                <button
                                    type="button"
                                    onClick={() => onSetAll(true)}
                                    title={selectAllLabel}
                                    aria-label={selectAllLabel}
                                    className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#00AEEF] cursor-pointer rounded-none shadow-none flex items-center justify-center transition-colors"
                                >
                                    <span className="material-symbols-outlined text-[18px]">done_all</span>
                                </button>
                                <button
                                    type="button"
                                    onClick={() => onSetAll(false)}
                                    title={deselectAllLabel}
                                    aria-label={deselectAllLabel}
                                    className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#C68346] cursor-pointer rounded-none shadow-none flex items-center justify-center transition-colors"
                                >
                                    <span className="material-symbols-outlined text-[18px]">deselect</span>
                                </button>
                            </>
                        )}
                    </div>
                )}
            </div>

            <div className={cn('divide-y divide-[#E2E8F0] dark:divide-[#12151C] overflow-y-auto', maxHeightClass)}>
                {items.map((item, idx) => {
                    const itemKey = getHitlDiffItemKey(item, idx);
                    const isChecked = approvedMap[itemKey] !== false;
                    const severityBorder =
                        item.severity === 'CRITICAL'
                            ? 'border-l-[3px] border-l-[#C68346]'
                            : item.severity === 'ATTENTION'
                              ? 'border-l-[3px] border-l-[#00AEEF]'
                              : 'border-l-[3px] border-l-transparent';

                    return (
                        <div
                            key={`${itemKey}__${idx}`}
                            className={cn(
                                'px-fib-13 py-fib-8 text-data-dense font-mono tabular-nums flex items-start gap-fib-8',
                                severityBorder,
                                granularSelection && !isChecked && 'opacity-45'
                            )}
                        >
                            {granularSelection && (
                                <button
                                    type="button"
                                    role="checkbox"
                                    aria-checked={isChecked}
                                    aria-label={item.field}
                                    onClick={() => onToggleKey?.(itemKey)}
                                    className="min-w-[48px] min-h-[48px] shrink-0 bg-transparent border-0 outline-none flex items-center justify-center cursor-pointer rounded-none shadow-none"
                                >
                                    <span
                                        className={cn(
                                            'w-5 h-5 border rounded-none shadow-none flex items-center justify-center transition-colors',
                                            isChecked
                                                ? 'border-[#00AEEF] bg-[#00AEEF]/15 text-[#00AEEF]'
                                                : 'border-[#E2E8F0] dark:border-[#12151C] bg-transparent text-transparent'
                                        )}
                                    >
                                        <span className="material-symbols-outlined text-[14px]">check</span>
                                    </span>
                                </button>
                            )}
                            <div className="min-w-0 flex-1 space-y-fib-8">
                                <div className="flex flex-wrap items-center justify-between gap-fib-8">
                                    <span className="text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                        {item.field}
                                    </span>
                                    <div className="flex items-center gap-fib-8 text-microcopy tabular-nums">
                                        {typeof item.sourcePage === 'number' && (
                                            <span className="text-[#475569] dark:text-[#8A93A6]">
                                                {t('core_common.hitl_page_short', {
                                                    page: item.sourcePage,
                                                })}
                                            </span>
                                        )}
                                        {typeof item.confidence === 'number' && (
                                            <span className="text-[#00AEEF]">
                                                {Math.round(
                                                    item.confidence <= 1
                                                        ? item.confidence * 100
                                                        : item.confidence
                                                )}
                                                %
                                            </span>
                                        )}
                                    </div>
                                </div>
                                <div className="flex flex-wrap items-center gap-fib-8">
                                    <span className="text-[#475569] dark:text-[#8A93A6] line-through">
                                        [{item.current}]
                                    </span>
                                    <span className="text-[#C68346]">➔</span>
                                    <span className="text-[#0F172A] dark:text-[#F3F4F6] font-bold">
                                        [{item.suggested}]
                                    </span>
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
};

export default HitlDiffList;
