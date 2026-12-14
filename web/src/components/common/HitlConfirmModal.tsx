import React, { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import M3CircularProgress from './M3CircularProgress';
import HitlDiffList, {
    getHitlDiffItemKey,
    type HitlComparisonDiffItem,
} from './HitlDiffList';

export type { HitlComparisonDiffItem };

export interface HitlConfirmModalProps {
    open: boolean;
    title: string;
    description: string;
    keyword?: string;
    comparisonDiff?: HitlComparisonDiffItem[];
    granularSelection?: boolean;
    onApproveMap?: (approvedMap: Record<string, boolean>) => void;
    confirmLabel?: string;
    cancelLabel?: string;
    loading?: boolean;
    onConfirm: (approvedMap?: Record<string, boolean>) => void;
    onCancel: () => void;
}

export const HitlConfirmModal: React.FC<HitlConfirmModalProps> = ({
    open,
    title,
    description,
    keyword = 'ACTUALIZAR',
    comparisonDiff,
    granularSelection = false,
    onApproveMap,
    confirmLabel,
    cancelLabel,
    loading = false,
    onConfirm,
    onCancel,
}) => {
    const { t } = useTranslation();
    const [typedKeyword, setTypedKeyword] = useState('');
    const [approvedMap, setApprovedMap] = useState<Record<string, boolean>>({});
    const inputId = useId();
    const expectedKeyword = keyword.trim();
    const isGranular = Boolean(granularSelection || onApproveMap);
    const resolvedConfirmLabel = confirmLabel || t('core_common.confirm', 'CONFIRMAR');
    const resolvedCancelLabel = cancelLabel || t('core_common.cancel', 'CANCELAR');
    const closeAriaLabel = t('core_common.hitl_close_aria', 'Cerrar confirmación HITL');

    useEffect(() => {
        if (open) {
            setTypedKeyword('');
            if (comparisonDiff && comparisonDiff.length > 0) {
                const initial: Record<string, boolean> = {};
                comparisonDiff.forEach((item, idx) => {
                    initial[getHitlDiffItemKey(item, idx)] = true;
                });
                setApprovedMap(initial);
            } else {
                setApprovedMap({});
            }
        }
    }, [open, comparisonDiff]);

    if (!open) {
        return null;
    }

    const diffKeys = (comparisonDiff || []).map((item, idx) => getHitlDiffItemKey(item, idx));
    const approvedCount = diffKeys.filter((k) => approvedMap[k] !== false).length;
    const hasDiffItems = Boolean(comparisonDiff && comparisonDiff.length > 0);
    const hasGranularSelectionValid = !isGranular || !hasDiffItems || approvedCount > 0;

    const toggleDiffKey = (key: string) => {
        setApprovedMap((prev) => ({ ...prev, [key]: !(prev[key] !== false) }));
    };

    const setAllDiffKeys = (val: boolean) => {
        const next: Record<string, boolean> = {};
        for (const k of diffKeys) {
            next[k] = val;
        }
        setApprovedMap(next);
    };

    const normalizedTyped = typedKeyword.trim().toUpperCase();
    const normalizedExpected = expectedKeyword.toUpperCase();
    const isKeywordValid = normalizedTyped === normalizedExpected && expectedKeyword.length > 0;
    const isPartialMatch =
        !isKeywordValid &&
        normalizedTyped.length > 0 &&
        normalizedExpected.startsWith(normalizedTyped);

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (isKeywordValid && hasGranularSelectionValid && !loading) {
            if (isGranular) {
                const resultMap: Record<string, boolean> = {};
                (comparisonDiff || []).forEach((item, idx) => {
                    const key = getHitlDiffItemKey(item, idx);
                    resultMap[key] = approvedMap[key] !== false;
                });
                onApproveMap?.(resultMap);
                onConfirm(resultMap);
            } else {
                onConfirm();
            }
        }
    };

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center p-fib-21 bg-black/70 select-none overflow-y-auto"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${inputId}-title`}
        >
            <div className="w-full max-w-2xl bg-[#FFFFFF] dark:bg-[#07090D] border border-[#C68346] dark:border-[#C68346] rounded-none shadow-none my-auto">
                <header className="flex items-center justify-between px-fib-21 py-fib-13 bg-[#F8FAFC] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] gap-fib-8">
                    <div className="flex items-center gap-fib-8 min-w-0">
                        <span className="material-symbols-outlined text-[22px] text-[#C68346]">verified_user</span>
                        <h3
                            id={`${inputId}-title`}
                            className="text-h2-section font-semibold text-[#0F172A] dark:text-[#F3F4F6]"
                        >
                            {title}
                        </h3>
                    </div>
                    <div className="flex items-center gap-fib-8 shrink-0">
                        <button
                            type="button"
                            onClick={onCancel}
                            disabled={loading}
                            aria-label={closeAriaLabel}
                            title={closeAriaLabel}
                            className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none disabled:opacity-40 flex items-center justify-center"
                        >
                            <span className="material-symbols-outlined text-[20px]">close</span>
                        </button>
                    </div>
                </header>

                <form
                    onSubmit={handleSubmit}
                    autoComplete="off"
                    spellCheck={false}
                    className="p-fib-21 space-y-fib-21"
                >
                    <p className="text-body-main text-[#475569] dark:text-[#8A93A6]">
                        {description}
                    </p>

                    {comparisonDiff && comparisonDiff.length > 0 && (
                        <HitlDiffList
                            items={comparisonDiff}
                            granularSelection={isGranular}
                            approvedMap={approvedMap}
                            onToggleKey={toggleDiffKey}
                            onSetAll={setAllDiffKeys}
                        />
                    )}

                    <div className="space-y-fib-13">
                        <label
                            htmlFor={inputId}
                            className="block text-data-dense font-mono font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]"
                        >
                            {t('core_common.hitl_keyword_prompt', 'INGRESAR PALABRA CLAVE DE AUTORIZACIÓN:')}{' '}
                            <span className="text-[#C68346] select-text">{expectedKeyword}</span>
                        </label>

                        <input
                            id={inputId}
                            type="text"
                            value={typedKeyword}
                            onChange={(e) => setTypedKeyword(e.target.value)}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={loading}
                            placeholder={expectedKeyword}
                            className="w-full min-h-[52px] px-fib-13 py-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] focus:outline-none text-body-main font-mono tracking-widest tabular-nums text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none select-text uppercase"
                        />

                        {isKeywordValid && (
                            <p className="text-microcopy font-mono text-[#00AEEF]">
                                {t('core_common.hitl_keyword_ready', 'Palabra válida — listo para confirmar.')}
                            </p>
                        )}
                        {isPartialMatch && (
                            <p className="text-microcopy font-mono text-[#C68346]">
                                {expectedKeyword}
                            </p>
                        )}
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-fib-13 pt-fib-13 border-t border-[#E2E8F0] dark:border-[#12151C]">
                        <button
                            type="button"
                            onClick={onCancel}
                            disabled={loading}
                            className="min-h-[52px] px-fib-21 py-fib-13 bg-transparent border border-[#E2E8F0] dark:border-[#12151C] text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] font-mono text-data-dense font-semibold uppercase tracking-wider rounded-none shadow-none cursor-pointer disabled:opacity-40"
                        >
                            {resolvedCancelLabel}
                        </button>
                        <button
                            type="submit"
                            disabled={!isKeywordValid || !hasGranularSelectionValid || loading}
                            className={cn(
                                'min-h-[52px] px-fib-21 py-fib-13 font-mono text-data-dense font-bold uppercase tracking-wider rounded-none shadow-none flex items-center gap-fib-8 border transition-colors',
                                isKeywordValid && hasGranularSelectionValid && !loading
                                    ? 'bg-[#C68346] border-[#C68346] text-[#000000] cursor-pointer hover:opacity-90'
                                    : 'bg-[#E2E8F0] dark:bg-[#12151C] border-[#E2E8F0] dark:border-[#12151C] text-[#475569] dark:text-[#8A93A6] cursor-not-allowed'
                            )}
                        >
                            {loading && (
                                <M3CircularProgress
                                    size={16}
                                    ariaLabel={t('core_common.hitl_processing_aria', 'Procesando confirmación')}
                                />
                            )}
                            <span>{resolvedConfirmLabel}</span>
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};

export default HitlConfirmModal;
