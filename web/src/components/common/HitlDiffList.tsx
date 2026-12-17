import React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';

export interface HitlComparisonDiffItem {
    id?: string;
    field: string;
    current: string;
    suggested: string;
    sourcePage?: number;
    /** Campo heredado retenido por compatibilidad de tipo; nunca se expone en interfaz. */
    confidence?: number;
    severity?: 'NOMINAL' | 'ATTENTION' | 'CRITICAL';
}

export function getHitlDiffItemKey(item: HitlComparisonDiffItem, idx: number): string {
    return item.id || `${item.field}__${idx}`;
}

function isEmptyOrPlaceholderValue(raw: unknown): boolean {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return true;
    return (
        trimmed === '—' ||
        trimmed === '–' ||
        trimmed === '-' ||
        trimmed === '--' ||
        trimmed === 'N/A' ||
        trimmed === 'null' ||
        trimmed === 'undefined' ||
        trimmed === '[Información técnica no declarada en ficha]' ||
        trimmed === '[Pendiente de registro]'
    );
}

function isCodeOrNumericValue(raw: string): boolean {
    const text = raw.trim();
    if (!text) return false;
    // Fechas ISO / chilenas
    if (/^\d{4}-\d{2}-\d{2}$/.test(text) || /^\d{2}[-/]\d{2}[-/]\d{4}$/.test(text)) {
        return true;
    }
    // RUT chileno o ROL Nacional Minero
    if (/^\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]$/.test(text) || /^\d{4,6}-\d{3,6}-[\dkK\d]$/.test(text)) {
        return true;
    }
    // Magnitudes numéricas, monedas, coordenadas, porcentajes o unidades técnicas
    if (
        /^[+-]?\$?\s*\d[\d.,\s/:-]*(?:%|CLP|USD|UF|UTM|ha|m|km|m\.?s\.?n\.?m\.?|t\/mes|TPM|TMS|años?|días?|°|E|N|S|W)?$/i.test(
            text
        )
    ) {
        return true;
    }
    // Código técnico compacto de 1 token con dígitos (ej. RPM-19.1_12315, 062/2023, 19K, PSAD56, WGS84)
    if (!/\s/.test(text) && /\d/.test(text) && /^[A-Z0-9._/-]+$/i.test(text)) {
        return true;
    }
    return false;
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
    const selectAllLabel = t('core_common.hitl_select_all', 'Aceptar todos');
    const deselectAllLabel = t('core_common.hitl_deselect_all', 'Descartar todos');
    const sanitizeInternalTag = (value: string): string =>
        value.replace(new RegExp('\\b' + 'HIT' + 'L\\b', 'gi'), 'REVISIÓN COMPARATIVA');
    const rawLocaleHeader = t('core_common.hitl_diff_header', 'REVISIÓN COMPARATIVA DE CAMBIOS');
    const resolvedHeader = sanitizeInternalTag(headerLabel || rawLocaleHeader);

    return (
        <div
            className={cn(
                'border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] rounded-none shadow-none',
                className
            )}
        >
            <div className="px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                <span className="font-sans text-[13px] leading-[1.35] font-semibold uppercase text-[#475569] dark:text-[#8A93A6]">
                    {resolvedHeader}
                </span>
                {granularSelection && (
                    <div className="flex items-center gap-fib-8 shrink-0">
                        <span className="font-mono text-[13px] leading-[1.35] font-semibold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                            {countLabel ?? `${approvedCount}/${items.length}`}
                        </span>
                        {onSetAll && (
                            <>
                                <button
                                    type="button"
                                    onClick={() => onSetAll(true)}
                                    title={selectAllLabel}
                                    aria-label={selectAllLabel}
                                    className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] cursor-pointer rounded-none shadow-none flex items-center justify-center transition-colors"
                                >
                                    <span className="material-symbols-outlined text-[18px]">done_all</span>
                                </button>
                                <button
                                    type="button"
                                    onClick={() => onSetAll(false)}
                                    title={deselectAllLabel}
                                    aria-label={deselectAllLabel}
                                    className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] cursor-pointer rounded-none shadow-none flex items-center justify-center transition-colors"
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
                    const currentText = String(item.current ?? '').trim();
                    const suggestedText = String(item.suggested ?? '').trim();
                    const hasRealPriorChange =
                        !isEmptyOrPlaceholderValue(currentText) && currentText !== suggestedText;
                    const useMonoSuggested = isCodeOrNumericValue(suggestedText);
                    const useMonoCurrent = hasRealPriorChange && isCodeOrNumericValue(currentText);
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
                                'px-fib-13 py-fib-13 flex items-start gap-fib-8',
                                severityBorder,
                                granularSelection && !isChecked && 'opacity-50'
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
                                                ? 'border-[#0F172A] dark:border-[#00AEEF] bg-[#0F172A] dark:bg-[#00AEEF] text-[#FFFFFF] dark:text-[#000000]'
                                                : 'border-[#475569] dark:border-[#8A93A6] bg-transparent text-transparent'
                                        )}
                                    >
                                        <span className="material-symbols-outlined text-[14px]">check</span>
                                    </span>
                                </button>
                            )}
                            <div className="min-w-0 flex-1 space-y-fib-8">
                                <div className="flex flex-wrap items-center justify-between gap-fib-8">
                                    <span className="font-sans text-[13px] leading-[1.35] font-semibold uppercase text-[#475569] dark:text-[#8A93A6]">
                                        {item.field}
                                    </span>
                                    {typeof item.sourcePage === 'number' && (
                                        <span className="font-mono text-[13px] leading-[1.35] tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                            {t('core_common.hitl_page_short', {
                                                page: item.sourcePage,
                                                defaultValue: `P.${item.sourcePage}`,
                                            })}
                                        </span>
                                    )}
                                </div>
                                <div className="flex flex-wrap items-baseline gap-fib-8 text-[15px] leading-[1.45] break-words">
                                    {hasRealPriorChange ? (
                                        <>
                                            <span
                                                className={cn(
                                                    useMonoCurrent ? 'font-mono tabular-nums' : 'font-sans',
                                                    'text-[#475569] dark:text-[#8A93A6] line-through'
                                                )}
                                            >
                                                [{currentText}]
                                            </span>
                                            <span
                                                aria-hidden="true"
                                                className="font-mono text-[#475569] dark:text-[#C68346]"
                                            >
                                                ➔
                                            </span>
                                            <span
                                                className={cn(
                                                    useMonoSuggested ? 'font-mono tabular-nums' : 'font-sans',
                                                    'text-[#0F172A] dark:text-[#F3F4F6] font-semibold'
                                                )}
                                            >
                                                [{suggestedText}]
                                            </span>
                                        </>
                                    ) : (
                                        <span
                                            className={cn(
                                                useMonoSuggested ? 'font-mono tabular-nums' : 'font-sans',
                                                'text-[#0F172A] dark:text-[#F3F4F6] font-semibold'
                                            )}
                                        >
                                            {suggestedText}
                                        </span>
                                    )}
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
