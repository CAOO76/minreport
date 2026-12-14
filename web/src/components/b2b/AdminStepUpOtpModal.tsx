import React, { useCallback, useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import M3CircularProgress from '../common/M3CircularProgress';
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
    const [maskedEmail, setMaskedEmail] = useState<string>('');
    const [remainingSec, setRemainingSec] = useState<number>(0);
    const [resendCooldownSec, setResendCooldownSec] = useState<number>(0);
    const [otpCode, setOtpCode] = useState<string>('');
    const [typedKeyword, setTypedKeyword] = useState<string>('');
    const [sendingOtp, setSendingOtp] = useState<boolean>(false);
    const [verifyingOtp, setVerifyingOtp] = useState<boolean>(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [approvedMap, setApprovedMap] = useState<Record<string, boolean>>({});

    const hasDiff = Boolean(comparisonDiff && comparisonDiff.length > 0);
    const isGranular = Boolean(granularSelection && hasDiff);

    useEffect(() => {
        if (open) {
            setChallengeId('');
            setPayloadHash('');
            setMaskedEmail('');
            setRemainingSec(0);
            setResendCooldownSec(0);
            setOtpCode('');
            setTypedKeyword('');
            setErrorMsg(null);
            if (comparisonDiff && comparisonDiff.length > 0) {
                const init: Record<string, boolean> = {};
                comparisonDiff.forEach((item, idx) => {
                    init[getHitlDiffItemKey(item, idx)] = true;
                });
                setApprovedMap(init);
            } else {
                setApprovedMap({});
            }
        }
    }, [open, comparisonDiff]);

    useEffect(() => {
        if (!open || (remainingSec <= 0 && resendCooldownSec <= 0)) return;
        const timer = window.setInterval(() => {
            setRemainingSec((prev) => (prev > 0 ? prev - 1 : 0));
            setResendCooldownSec((prev) => (prev > 0 ? prev - 1 : 0));
        }, 1000);
        return () => window.clearInterval(timer);
    }, [open, remainingSec > 0, resendCooldownSec > 0]);

    const handleSendOtp = useCallback(async () => {
        if (sendingOtp || resendCooldownSec > 0) return;
        setSendingOtp(true);
        setErrorMsg(null);
        try {
            const { challenge, payloadHash: computedHash } =
                await b2bProjectsService.sendStepUpOtpForObject(
                    actionType,
                    payloadForHash,
                    accountId
                );
            setChallengeId(challenge.challengeId);
            setPayloadHash(computedHash);
            setMaskedEmail(challenge.maskedEmail || '');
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
            setResendCooldownSec(challenge.resendCooldownSeconds ?? 25);
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_stepup.err_send'));
        } finally {
            setSendingOtp(false);
        }
    }, [accountId, actionType, payloadForHash, resendCooldownSec, sendingOtp, t]);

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
                throw new Error(t('b2b_stepup.err_verify'));
            }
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
            setErrorMsg(err?.message || t('b2b_stepup.err_verify'));
        } finally {
            setVerifyingOtp(false);
        }
    };

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center p-fib-21 bg-black/75 select-none overflow-y-auto"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${baseId}-title`}
        >
            <div className="w-full max-w-2xl bg-[#FFFFFF] dark:bg-[#07090D] border border-[#C68346] rounded-none shadow-none my-auto">
                <header className="flex items-center justify-between px-fib-21 py-fib-13 bg-[#F8FAFC] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] gap-fib-8">
                    <div className="min-w-0">
                        <span className="block font-mono text-microcopy uppercase tracking-wider text-[#C68346]">
                            {t('b2b_stepup.kicker')}
                        </span>
                        <h3
                            id={`${baseId}-title`}
                            className="text-h2-section font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate"
                        >
                            {title || t('b2b_stepup.title_default')}
                        </h3>
                    </div>
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={isBusy}
                        aria-label={t('b2b_stepup.close_aria')}
                        title={t('b2b_stepup.close_aria')}
                        className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] cursor-pointer rounded-none shadow-none disabled:opacity-40 flex items-center justify-center"
                    >
                        <span className="material-symbols-outlined text-[20px]">close</span>
                    </button>
                </header>

                {isBusy && (
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_stepup.verifying')} />
                )}

                <form
                    onSubmit={handleSubmit}
                    autoComplete="off"
                    spellCheck={false}
                    className="p-fib-21 space-y-fib-21"
                >
                    {description && (
                        <p className="text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                            {description}
                        </p>
                    )}

                    {hasDiff && comparisonDiff && (
                        <HitlDiffList
                            items={comparisonDiff}
                            granularSelection={isGranular}
                            approvedMap={approvedMap}
                            onToggleKey={toggleItem}
                            onSetAll={setAllItems}
                            headerLabel={t('b2b_stepup.diff_header')}
                            countLabel={
                                isGranular
                                    ? t('b2b_stepup.selected_count', {
                                          selected: approvedCount,
                                          total: comparisonDiff.length,
                                      })
                                    : undefined
                            }
                            maxHeightClass="max-h-[32vh]"
                        />
                    )}

                    {/* PASO 1: EMISIÓN DE CÓDIGO DINÁMICO 6D */}
                    <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] p-fib-13 space-y-fib-13 rounded-none shadow-none">
                        <div className="flex flex-wrap items-center justify-between gap-fib-8">
                            <span className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_stepup.step_send')}
                            </span>
                            {challengeId && (
                                <span
                                    className={cn(
                                        'font-mono text-microcopy tabular-nums uppercase',
                                        remainingSec > 0 ? 'text-[#00AEEF]' : 'text-[#C68346]'
                                    )}
                                >
                                    {remainingSec > 0
                                        ? `${t('b2b_stepup.expires_in')} ${formatSecondsCountdown(remainingSec)}`
                                        : t('b2b_stepup.expired')}
                                </span>
                            )}
                        </div>

                        {challengeId ? (
                            <div className="flex flex-wrap items-center justify-between gap-fib-13">
                                <div className="flex items-center gap-fib-8 min-w-0 font-mono text-data-dense">
                                    <span className="material-symbols-outlined text-[18px] text-[#00AEEF] shrink-0">
                                        mark_email_read
                                    </span>
                                    <span className="text-[#475569] dark:text-[#8A93A6] uppercase text-microcopy">
                                        {t('b2b_stepup.sent_to')}:
                                    </span>
                                    <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate select-text">
                                        {maskedEmail}
                                    </span>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => void handleSendOtp()}
                                    disabled={sendingOtp || resendCooldownSec > 0}
                                    className="min-h-[48px] px-fib-13 py-fib-8 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] hover:border-[#00AEEF] font-mono text-microcopy tabular-nums uppercase text-[#00AEEF] disabled:opacity-40 cursor-pointer rounded-none shadow-none"
                                >
                                    {resendCooldownSec > 0
                                        ? t('b2b_stepup.resend_cooldown', {
                                              sec: resendCooldownSec,
                                          })
                                        : t('b2b_stepup.resend_btn')}
                                </button>
                            </div>
                        ) : (
                            <button
                                type="button"
                                onClick={() => void handleSendOtp()}
                                disabled={sendingOtp}
                                aria-label={t('b2b_stepup.send_btn_aria')}
                                className="w-full min-h-[48px] px-fib-21 py-fib-13 bg-[#FFFFFF] dark:bg-[#07090D] border border-[#C68346] text-[#C68346] hover:bg-[#C68346] hover:text-[#000000] font-mono text-microcopy font-bold uppercase tracking-wider flex items-center justify-center gap-fib-8 cursor-pointer disabled:opacity-50 rounded-none shadow-none transition-colors"
                            >
                                {sendingOtp && (
                                    <M3CircularProgress
                                        size={16}
                                        ariaLabel={t('b2b_stepup.sending')}
                                    />
                                )}
                                <span>
                                    {sendingOtp
                                        ? t('b2b_stepup.sending')
                                        : t('b2b_stepup.send_btn')}
                                </span>
                            </button>
                        )}
                    </div>

                    {/* PASO 2: OTP 6 DÍGITOS + PALABRA CLAVE HITL "ACTUALIZAR" */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                        <div className="space-y-fib-8">
                            <label
                                htmlFor={`${baseId}-otp`}
                                className="block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]"
                            >
                                {t('b2b_stepup.otp_label')}
                            </label>
                            <input
                                id={`${baseId}-otp`}
                                type="text"
                                inputMode="numeric"
                                maxLength={6}
                                value={otpCode}
                                disabled={!challengeId || isBusy}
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
                                placeholder={t('b2b_stepup.otp_placeholder')}
                                autoComplete="off"
                                spellCheck={false}
                                className="w-full min-h-[52px] px-fib-13 py-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#00AEEF] text-[#0F172A] dark:text-[#F3F4F6] text-h2-section font-mono tabular-nums tracking-[0.35em] text-center outline-none rounded-none shadow-none select-text disabled:opacity-40"
                            />
                        </div>

                        <div className="space-y-fib-8">
                            <label
                                htmlFor={`${baseId}-kw`}
                                className="block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]"
                            >
                                {t('b2b_stepup.keyword_label')}:{' '}
                                <span className="text-[#C68346] select-text">ACTUALIZAR</span>
                            </label>
                            <input
                                id={`${baseId}-kw`}
                                type="text"
                                value={typedKeyword}
                                disabled={isBusy}
                                onChange={(e) => setTypedKeyword(e.target.value)}
                                placeholder={t('b2b_stepup.keyword_placeholder')}
                                autoComplete="off"
                                spellCheck={false}
                                className="w-full min-h-[52px] px-fib-13 py-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] text-body-main font-mono tracking-widest text-center uppercase outline-none rounded-none shadow-none select-text disabled:opacity-40"
                            />
                        </div>
                    </div>

                    {errorMsg && (
                        <div className="p-fib-13 border border-[#C68346] bg-[#C68346]/10 font-mono text-data-dense text-[#C68346] flex items-start gap-fib-8 rounded-none shadow-none">
                            <span className="material-symbols-outlined text-[18px] shrink-0">
                                warning
                            </span>
                            <span>{errorMsg}</span>
                        </div>
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-fib-13 pt-fib-13 border-t border-[#E2E8F0] dark:border-[#12151C]">
                        <button
                            type="button"
                            onClick={onCancel}
                            disabled={isBusy}
                            className="min-h-[48px] px-fib-21 py-fib-13 bg-transparent border border-[#E2E8F0] dark:border-[#12151C] text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] font-mono text-microcopy font-semibold uppercase tracking-wider rounded-none shadow-none cursor-pointer disabled:opacity-40"
                        >
                            {t('b2b_stepup.cancel_btn')}
                        </button>
                        <button
                            type="submit"
                            disabled={!canConfirm}
                            aria-label={t('b2b_stepup.confirm_btn_aria')}
                            className={cn(
                                'min-h-[48px] px-fib-21 py-fib-13 font-mono text-microcopy font-bold uppercase tracking-wider rounded-none shadow-none flex items-center gap-fib-8 border transition-colors',
                                canConfirm
                                    ? 'bg-[#C68346] border-[#C68346] text-[#000000] cursor-pointer hover:opacity-90'
                                    : 'bg-[#E2E8F0] dark:bg-[#12151C] border-[#E2E8F0] dark:border-[#12151C] text-[#475569] dark:text-[#8A93A6] cursor-not-allowed'
                            )}
                        >
                            {(verifyingOtp || loading) && (
                                <M3CircularProgress
                                    size={16}
                                    ariaLabel={t('b2b_stepup.verifying')}
                                />
                            )}
                            <span>
                                {verifyingOtp || loading
                                    ? t('b2b_stepup.verifying')
                                    : t('b2b_stepup.confirm_btn')}
                            </span>
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};

export default AdminStepUpOtpModal;
