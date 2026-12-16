import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import M3LinearProgress from '../common/M3LinearProgress';
import HitlDiffList, {
    getHitlDiffItemKey,
    type HitlComparisonDiffItem,
} from '../common/HitlDiffList';
import type { StepUpActionType } from '../../contracts/mining-projects.contracts';
import {
    b2bProjectsService,
    computeCanonicalPayloadHash,
} from '../../services/b2bProjectsService';

export interface AdminStepUpOtpConfirmResult {
    stepUpProof: string;
    challengeId: string;
    confirmationKeyword: 'ACTUALIZAR';
    approvedMap?: Record<string, boolean>;
    payloadHash?: string;
}

export interface AdminStepUpOtpModalProps {
    open: boolean;
    accountId?: string;
    actionType: StepUpActionType;
    /** Objeto de mutación que se vincula criptográficamente (SHA-256) al OTP de 6 dígitos */
    payloadForHash: unknown;
    title?: string;
    description?: string;
    comparisonDiff?: HitlComparisonDiffItem[];
    granularSelection?: boolean;
    loading?: boolean;
    onConfirmed: (result: AdminStepUpOtpConfirmResult) => void | Promise<void>;
    onCancel: () => void;
}

function formatSecondsCountdown(totalSec: number): string {
    const safe = Math.max(0, Math.floor(totalSec));
    const m = Math.floor(safe / 60);
    const s = safe % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const AdminStepUpOtpModal: React.FC<AdminStepUpOtpModalProps> = ({
    open,
    accountId,
    actionType,
    payloadForHash,
    title,
    description,
    comparisonDiff,
    granularSelection = false,
    loading = false,
    onConfirmed,
    onCancel,
}) => {
    const { t } = useTranslation();
    const baseId = useId();

    const [challengeId, setChallengeId] = useState<string>('');
    const [payloadHash, setPayloadHash] = useState<string>('');
    const [remainingSec, setRemainingSec] = useState<number>(0);
    const [otpCode, setOtpCode] = useState<string>('');
    const [typedKeyword, setTypedKeyword] = useState<string>('');
    const [sendingOtp, setSendingOtp] = useState<boolean>(false);
    const [sendFailed, setSendFailed] = useState<boolean>(false);
    const [verifyingOtp, setVerifyingOtp] = useState<boolean>(false);
    const [isShakingOtp, setIsShakingOtp] = useState<boolean>(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [approvedMap, setApprovedMap] = useState<Record<string, boolean>>({});

    const wasOpenRef = useRef<boolean>(false);
    const autoSentChallengeRef = useRef<boolean>(false);
    const sendingInFlightRef = useRef<boolean>(false);
    const isOpenRef = useRef<boolean>(open);
    isOpenRef.current = open;

    const payloadForHashRef = useRef<unknown>(payloadForHash);
    payloadForHashRef.current = payloadForHash;
    const actionTypeRef = useRef<StepUpActionType>(actionType);
    actionTypeRef.current = actionType;
    const accountIdRef = useRef<string | undefined>(accountId);
    accountIdRef.current = accountId;
    const comparisonDiffRef = useRef<HitlComparisonDiffItem[] | undefined>(comparisonDiff);
    comparisonDiffRef.current = comparisonDiff;

    const otpInputRef = useRef<HTMLInputElement | null>(null);
    const shakeTimerRef = useRef<number | null>(null);

    const hasDiff = Boolean(comparisonDiff && comparisonDiff.length > 0);
    const isGranular = Boolean(granularSelection && hasDiff);

    const triggerOtpDenyShake = useCallback(() => {
        if (shakeTimerRef.current !== null) {
            window.clearTimeout(shakeTimerRef.current);
            shakeTimerRef.current = null;
        }
        setIsShakingOtp(false);
        window.requestAnimationFrame(() => {
            setIsShakingOtp(true);
            shakeTimerRef.current = window.setTimeout(() => {
                setIsShakingOtp(false);
                shakeTimerRef.current = null;
            }, 450);
        });
    }, []);

    const handleSendOtp = useCallback(async () => {
        if (sendingInFlightRef.current) return;
        sendingInFlightRef.current = true;
        setSendingOtp(true);
        setSendFailed(false);
        setErrorMsg(null);
        try {
            const { challenge, payloadHash: computedHash } =
                await b2bProjectsService.sendStepUpOtpForObject(
                    actionTypeRef.current,
                    payloadForHashRef.current,
                    accountIdRef.current
                );
            if (!isOpenRef.current) return;
            setChallengeId(challenge.challengeId);
            setPayloadHash(computedHash);
            const ttl =
                typeof challenge.expiresInSeconds === 'number' && challenge.expiresInSeconds > 0
                    ? challenge.expiresInSeconds
                    : typeof challenge.ttlSeconds === 'number' && challenge.ttlSeconds > 0
                      ? challenge.ttlSeconds
                      : typeof challenge.expiresAt === 'number'
                        ? Math.max(1, Math.round((challenge.expiresAt - Date.now()) / 1000))
                        : typeof challenge.expiresAt === 'string'
                          ? Math.max(1, Math.round((Date.parse(challenge.expiresAt) - Date.now()) / 1000))
                          : 300;
            setRemainingSec(Number.isFinite(ttl) ? ttl : 300);
            setSendFailed(false);
            window.requestAnimationFrame(() => {
                otpInputRef.current?.focus();
            });
        } catch (err: any) {
            if (!isOpenRef.current) return;
            setSendFailed(true);
            setErrorMsg(err?.message || t('b2b_stepup.err_send'));
        } finally {
            sendingInFlightRef.current = false;
            setSendingOtp(false);
        }
    }, [t]);

    useEffect(() => {
        if (!open) {
            wasOpenRef.current = false;
            autoSentChallengeRef.current = false;
            if (shakeTimerRef.current !== null) {
                window.clearTimeout(shakeTimerRef.current);
                shakeTimerRef.current = null;
            }
            return;
        }

        if (!wasOpenRef.current) {
            wasOpenRef.current = true;
            setChallengeId('');
            setPayloadHash('');
            setRemainingSec(0);
            setOtpCode('');
            setTypedKeyword('');
            setErrorMsg(null);
            setSendFailed(false);
            setIsShakingOtp(false);

            const currentDiff = comparisonDiffRef.current;
            if (currentDiff && currentDiff.length > 0) {
                const init: Record<string, boolean> = {};
                currentDiff.forEach((item, idx) => {
                    init[getHitlDiffItemKey(item, idx)] = true;
                });
                setApprovedMap(init);
            } else {
                setApprovedMap({});
            }

            if (!autoSentChallengeRef.current) {
                autoSentChallengeRef.current = true;
                void handleSendOtp();
            }
        }
    }, [open, handleSendOtp]);

    useEffect(() => {
        if (!open || remainingSec <= 0) return;
        const timer = window.setInterval(() => {
            setRemainingSec((prev) => (prev > 0 ? prev - 1 : 0));
        }, 1000);
        return () => window.clearInterval(timer);
    }, [open, remainingSec > 0]);

    useEffect(() => {
        return () => {
            if (shakeTimerRef.current !== null) {
                window.clearTimeout(shakeTimerRef.current);
                shakeTimerRef.current = null;
            }
        };
    }, []);

    if (!open) return null;

    const diffKeys = (comparisonDiff || []).map((item, idx) => getHitlDiffItemKey(item, idx));
    const approvedCount = diffKeys.filter((k) => approvedMap[k] !== false).length;
    const isGranularValid = !isGranular || approvedCount > 0;
    const cleanOtp = otpCode.replace(/\D/g, '').slice(0, 6);
    const isOtpReady = Boolean(challengeId) && cleanOtp.length === 6 && remainingSec > 0;
    const isKeywordReady = typedKeyword.trim().toUpperCase() === 'ACTUALIZAR';
    const isBusy = sendingOtp || verifyingOtp || loading;
    const canConfirm = isOtpReady && isKeywordReady && isGranularValid && !isBusy;

    const toggleItem = (key: string) => {
        setApprovedMap((prev) => ({ ...prev, [key]: !(prev[key] !== false) }));
    };

    const setAllItems = (val: boolean) => {
        const next: Record<string, boolean> = {};
        for (const k of diffKeys) {
            next[k] = val;
        }
        setApprovedMap(next);
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!canConfirm) return;
        setErrorMsg(null);
        setVerifyingOtp(true);
        let verifyCompleted = false;
        try {
            const effectivePayloadHash =
                payloadHash || (await computeCanonicalPayloadHash(payloadForHash));
            const verifyRes = await b2bProjectsService.verifyStepUpOtp(
                {
                    challengeId,
                    code: cleanOtp,
                    actionType,
                    payloadHash: effectivePayloadHash,
                },
                accountId
            );
            if (!verifyRes.stepUpProof || (verifyRes.success === false && verifyRes.verified !== true)) {
                const invalidErr = new Error(t('b2b_stepup.err_verify')) as Error & {
                    code?: string;
                };
                invalidErr.code = 'STEPUP_INVALID_OTP';
                throw invalidErr;
            }
            verifyCompleted = true;
            let outApprovedMap: Record<string, boolean> | undefined;
            if (isGranular) {
                outApprovedMap = {};
                (comparisonDiff || []).forEach((item, idx) => {
                    const key = getHitlDiffItemKey(item, idx);
                    outApprovedMap![key] = approvedMap[key] !== false;
                });
            }
            await onConfirmed({
                stepUpProof: verifyRes.stepUpProof,
                challengeId: verifyRes.challengeId || challengeId,
                confirmationKeyword: 'ACTUALIZAR',
                approvedMap: outApprovedMap,
                payloadHash: effectivePayloadHash,
            });
        } catch (err: any) {
            const errCode = String(err?.code || '').toUpperCase();
            const errStatus = typeof err?.status === 'number' ? err.status : undefined;
            const errMessage = String(err?.message || '');
            const isSessionExpiredMsg = /sesi[oó]n expirada|session expired|sess[aã]o expirada/i.test(
                errMessage
            );
            const isInvalidOtp =
                errCode === 'STEPUP_INVALID_OTP' ||
                errMessage.toUpperCase().includes('STEPUP_INVALID_OTP') ||
                (!verifyCompleted && errStatus === 401 && !isSessionExpiredMsg);

            if (isInvalidOtp) {
                setErrorMsg(null);
                setOtpCode('');
                triggerOtpDenyShake();
                window.requestAnimationFrame(() => {
                    otpInputRef.current?.focus();
                });
            } else {
                setErrorMsg(err?.message || t('b2b_stepup.err_verify'));
            }
        } finally {
            setVerifyingOtp(false);
        }
    };

    const showRefreshButton =
        (Boolean(challengeId) && remainingSec <= 0) ||
        (!challengeId && !sendingOtp && sendFailed);

    return (
        <div
            className="fixed inset-0 z-[200] flex items-center justify-center p-fib-21 bg-black/75 select-none overflow-y-auto"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${baseId}-title`}
        >
            <div
                className={cn(
                    'w-full bg-[#FFFFFF] dark:bg-[#07090D] border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none my-auto',
                    isGranular ? 'max-w-xl' : 'max-w-sm'
                )}
            >
                <header className="flex items-center justify-between px-fib-21 h-[55px] bg-[#FFFFFF] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] gap-fib-8">
                    <h3
                        id={`${baseId}-title`}
                        className="min-w-0 font-mono text-microcopy font-bold uppercase tracking-[0.05em] text-[#0F172A] dark:text-[#F3F4F6] truncate"
                    >
                        {description || title || t('b2b_stepup.title_default')}
                    </h3>
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={isBusy}
                        aria-label={t('b2b_stepup.close_aria')}
                        title={t('b2b_stepup.close_aria')}
                        className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] cursor-pointer rounded-none shadow-none disabled:opacity-40 flex items-center justify-center shrink-0"
                    >
                        <span className="material-symbols-outlined text-[20px]">close</span>
                    </button>
                </header>

                {isBusy && (
                    <M3LinearProgress
                        indeterminate
                        ariaLabel={sendingOtp ? t('b2b_stepup.sending') : t('b2b_stepup.verifying')}
                    />
                )}

                <form
                    onSubmit={handleSubmit}
                    autoComplete="off"
                    spellCheck={false}
                    className="p-fib-21 space-y-fib-21"
                >
                    {isGranular && comparisonDiff && (
                        <HitlDiffList
                            items={comparisonDiff}
                            granularSelection={true}
                            approvedMap={approvedMap}
                            onToggleKey={toggleItem}
                            onSetAll={setAllItems}
                            headerLabel={t('b2b_stepup.diff_header')}
                            countLabel={t('b2b_stepup.selected_count', {
                                selected: approvedCount,
                                total: comparisonDiff.length,
                            })}
                            maxHeightClass="max-h-[32vh]"
                        />
                    )}

                    {/* Fila 1: Código dinámico de 6 dígitos + MM:SS / reenvío */}
                    <div
                        onAnimationEnd={() => setIsShakingOtp(false)}
                        className={cn(
                            'flex items-center gap-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] focus-within:border-[#00AEEF]',
                            isShakingOtp && 'animate-mr-shake-deny'
                        )}
                    >
                        <label htmlFor={`${baseId}-otp`} className="sr-only">
                            {t('b2b_stepup.otp_label')}
                        </label>
                        <input
                            ref={otpInputRef}
                            id={`${baseId}-otp`}
                            type="text"
                            inputMode="numeric"
                            maxLength={6}
                            value={otpCode}
                            disabled={!challengeId || isBusy || remainingSec <= 0}
                            onChange={(e) =>
                                setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                            }
                            onPaste={(e) => {
                                const pasted = e.clipboardData
                                    .getData('text')
                                    .replace(/\D/g, '')
                                    .slice(0, 6);
                                if (pasted) {
                                    e.preventDefault();
                                    setOtpCode(pasted);
                                }
                            }}
                            placeholder="000000"
                            aria-label={t('b2b_stepup.otp_label')}
                            autoComplete="off"
                            spellCheck={false}
                            className="text-center font-mono text-h2-section tabular-nums tracking-[0.35em] bg-transparent border-0 outline-none flex-1 min-h-[48px] text-[#0F172A] dark:text-[#F3F4F6] select-text placeholder:text-[#94A3B8] dark:placeholder:text-[#5A6072] disabled:opacity-40"
                        />
                        {challengeId && remainingSec > 0 ? (
                            <span className="shrink-0 font-mono text-microcopy tabular-nums text-[#475569] dark:text-[#8A93A6] pr-fib-8">
                                {formatSecondsCountdown(remainingSec)}
                            </span>
                        ) : showRefreshButton ? (
                            <button
                                type="button"
                                onClick={() => void handleSendOtp()}
                                disabled={isBusy}
                                aria-label={t('b2b_stepup.resend_aria')}
                                title={t('b2b_stepup.resend_aria')}
                                className="min-w-[48px] min-h-[48px] flex items-center justify-center shrink-0 bg-transparent border-0 outline-none p-1 text-[#C68346] hover:opacity-80 cursor-pointer disabled:opacity-40 rounded-none shadow-none transition-opacity"
                            >
                                <span className="material-symbols-outlined text-[20px]">
                                    refresh
                                </span>
                            </button>
                        ) : null}
                    </div>

                    {/* Fila 2: Palabra clave de autorización ACTUALIZAR */}
                    <div className="border-b border-[#E2E8F0] dark:border-[#12151C] focus-within:border-[#C68346]">
                        <label htmlFor={`${baseId}-kw`} className="sr-only">
                            {t('b2b_stepup.keyword_label')}
                        </label>
                        <input
                            id={`${baseId}-kw`}
                            type="text"
                            value={typedKeyword}
                            disabled={isBusy}
                            onChange={(e) => setTypedKeyword(e.target.value)}
                            placeholder="ACTUALIZAR"
                            aria-label={t('b2b_stepup.keyword_label')}
                            autoComplete="off"
                            spellCheck={false}
                            className="w-full min-h-[48px] bg-transparent border-0 outline-none font-mono text-body-main uppercase tracking-widest text-center text-[#0F172A] dark:text-[#F3F4F6] select-text placeholder:text-[#94A3B8] dark:placeholder:text-[#5A6072] disabled:opacity-40"
                        />
                    </div>

                    {errorMsg && (
                        <div
                            role="alert"
                            className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]"
                        >
                            {errorMsg}
                        </div>
                    )}

                    <div className="flex justify-end">
                        <button
                            type="submit"
                            disabled={!canConfirm}
                            aria-label={t('b2b_stepup.confirm_btn_aria')}
                            className={cn(
                                'min-h-[48px] px-fib-21 font-mono text-microcopy font-bold uppercase tracking-wider rounded-none shadow-none transition-colors',
                                canConfirm
                                    ? 'bg-[#C68346] border border-[#C68346] text-[#000000] cursor-pointer hover:opacity-90'
                                    : 'bg-transparent border border-[#E2E8F0] dark:border-[#12151C] text-[#94A3B8] dark:text-[#5A6072] cursor-not-allowed'
                            )}
                        >
                            {t('b2b_stepup.confirm_short')}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};

export default AdminStepUpOtpModal;
