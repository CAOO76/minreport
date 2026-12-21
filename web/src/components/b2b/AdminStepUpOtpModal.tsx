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

export type AdminConfirmationKeyword = 'ACTUALIZAR' | 'RENOVAR';

export interface AdminStepUpOtpConfirmResult {
    stepUpProof: string;
    challengeId: string;
    confirmationKeyword: AdminConfirmationKeyword;
    approvedMap?: Record<string, boolean>;
    payloadHash?: string;
}

export interface AdminStepUpOtpModalProps {
    open: boolean;
    accountId?: string;
    actionType: StepUpActionType;
    /** Palabra clave requerida para autorizar la mutación (por defecto 'ACTUALIZAR'). */
    confirmationKeyword?: AdminConfirmationKeyword;
    /** Objeto de mutación que se vincula criptográficamente (SHA-256) al código de 6 dígitos */
    payloadForHash: unknown;
    title?: string;
    description?: string;
    comparisonDiff?: HitlComparisonDiffItem[];
    granularSelection?: boolean;
    loading?: boolean;
    /** Validación cliente previa a consumir el código; si devuelve un mensaje de error, detiene el envío sin quemar el código. */
    beforeVerify?: () => string | null;
    /** Permite reconstruir dinámicamente el payload que se firma con el código cuando la selección granular 1-a-1 cambia. */
    resolvePayloadForHash?: (approvedMap: Record<string, boolean>) => unknown;
    /** Contenido contextual opcional dentro del flujo de confirmación. */
    extraContent?: React.ReactNode;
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
    confirmationKeyword = 'ACTUALIZAR',
    payloadForHash,
    title,
    description,
    comparisonDiff,
    granularSelection = false,
    loading = false,
    beforeVerify,
    resolvePayloadForHash,
    extraContent,
    onConfirmed,
    onCancel,
}) => {
    const { t } = useTranslation();
    const baseId = useId();
    const expectedKeyword: AdminConfirmationKeyword =
        confirmationKeyword === 'RENOVAR' ? 'RENOVAR' : 'ACTUALIZAR';

    const [challengeId, setChallengeId] = useState<string>('');
    const [maskedEmail, setMaskedEmail] = useState<string>('');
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
    const [reviewConfirmed, setReviewConfirmed] = useState<boolean>(false);

    const wasOpenRef = useRef<boolean>(false);
    const autoSentChallengeRef = useRef<boolean>(false);
    const sendingInFlightRef = useRef<boolean>(false);
    const isOpenRef = useRef<boolean>(open);
    isOpenRef.current = open;

    const payloadForHashRef = useRef<unknown>(payloadForHash);
    payloadForHashRef.current = payloadForHash;
    const resolvePayloadForHashRef = useRef(resolvePayloadForHash);
    resolvePayloadForHashRef.current = resolvePayloadForHash;
    const approvedMapRef = useRef<Record<string, boolean>>(approvedMap);
    approvedMapRef.current = approvedMap;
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
            const effectivePayload = resolvePayloadForHashRef.current
                ? resolvePayloadForHashRef.current(approvedMapRef.current)
                : payloadForHashRef.current;
            const { challenge, payloadHash: computedHash } =
                await b2bProjectsService.sendStepUpOtpForObject(
                    actionTypeRef.current,
                    effectivePayload,
                    accountIdRef.current
                );
            if (!isOpenRef.current) return;
            setChallengeId(challenge.challengeId);
            setMaskedEmail(String(challenge.maskedEmail || '').trim());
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
            setErrorMsg(
                err?.message ||
                    t('b2b_stepup.err_send', {
                        defaultValue: 'No se pudo emitir el código de verificación por correo.',
                    })
            );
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
            setMaskedEmail('');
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
                approvedMapRef.current = init;
            } else {
                setApprovedMap({});
                approvedMapRef.current = {};
            }

            const deferOtpForReview = Boolean(
                granularSelection && currentDiff && currentDiff.length > 0 && resolvePayloadForHashRef.current
            );
            setReviewConfirmed(!deferOtpForReview);

            if (!deferOtpForReview && !autoSentChallengeRef.current) {
                autoSentChallengeRef.current = true;
                void handleSendOtp();
            }
        }
    }, [open, granularSelection, handleSendOtp]);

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
    const isKeywordReady = typedKeyword.trim().toUpperCase() === expectedKeyword;
    const isBusy = sendingOtp || verifyingOtp || loading;
    const canConfirm = isOtpReady && isKeywordReady && isGranularValid && !isBusy;

    const isAwaitingReviewAdvance = Boolean(
        isGranular && resolvePayloadForHash && !reviewConfirmed
    );

    const toggleItem = (key: string) => {
        if (!isAwaitingReviewAdvance && resolvePayloadForHash && challengeId) return;
        setApprovedMap((prev) => ({ ...prev, [key]: !(prev[key] !== false) }));
    };

    const setAllItems = (val: boolean) => {
        if (!isAwaitingReviewAdvance && resolvePayloadForHash && challengeId) return;
        const next: Record<string, boolean> = {};
        for (const k of diffKeys) {
            next[k] = val;
        }
        setApprovedMap(next);
    };

    const handleAdvanceToOtp = () => {
        if (!isGranularValid || isBusy) return;
        approvedMapRef.current = approvedMap;
        setReviewConfirmed(true);
        setErrorMsg(null);
        void handleSendOtp();
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!canConfirm) return;
        setErrorMsg(null);
        if (beforeVerify) {
            const preCheckError = beforeVerify();
            if (preCheckError) {
                setErrorMsg(preCheckError);
                return;
            }
        }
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
                confirmationKeyword: expectedKeyword,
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
                setErrorMsg(
                    t('b2b_faenas.otp_invalid_error', {
                        defaultValue:
                            'El código de 6 dígitos no es válido o venció. Revise su correo e intente nuevamente.',
                    })
                );
                setOtpCode('');
                triggerOtpDenyShake();
                window.requestAnimationFrame(() => {
                    otpInputRef.current?.focus();
                });
            } else {
                setErrorMsg(
                    err?.message ||
                        t('b2b_stepup.err_verify', {
                            defaultValue: 'Código de verificación inválido o expirado.',
                        })
                );
            }
        } finally {
            setVerifyingOtp(false);
        }
    };

    const showRefreshButton =
        (Boolean(challengeId) && remainingSec <= 0) ||
        (!challengeId && !sendingOtp && sendFailed);

    const primaryTitle = (title && title.trim()) || t('b2b_stepup.title_default');
    const secondaryDescription =
        description && description.trim() && description.trim() !== primaryTitle
            ? description.trim()
            : null;

    const otpFieldLabel = t('b2b_stepup.otp_label', {
        defaultValue: 'CÓDIGO DE VERIFICACIÓN (6 DÍGITOS)',
    });
    const keywordFieldLabel =
        expectedKeyword === 'RENOVAR'
            ? t('b2b_faenas.confirm_renewal_keyword_hint', {
                  defaultValue: 'ESCRIBA LA PALABRA RENOVAR PARA CONFIRMAR',
              })
            : `${t('b2b_stepup.keyword_label', {
                  defaultValue: 'PALABRA CLAVE DE AUTORIZACIÓN',
              })} (${expectedKeyword})`;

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
                    isGranular ? 'max-w-2xl' : 'max-w-lg'
                )}
            >
                <header className="flex items-start justify-between px-fib-21 py-fib-13 min-h-[55px] bg-[#FFFFFF] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] gap-fib-13">
                    <div className="min-w-0 flex-1 space-y-[4px]">
                        <h3
                            id={`${baseId}-title`}
                            className="font-sans text-h1-header font-semibold text-[#0F172A] dark:text-[#F3F4F6] break-words"
                        >
                            {primaryTitle}
                        </h3>
                        {secondaryDescription && (
                            <p className="font-sans text-data-dense text-[#475569] dark:text-[#8A93A6] break-words">
                                {secondaryDescription}
                            </p>
                        )}
                    </div>
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={isBusy}
                        aria-label={t('b2b_stepup.close_aria', {
                            defaultValue: 'Cerrar ventana de verificación',
                        })}
                        title={t('b2b_stepup.close_aria', {
                            defaultValue: 'Cerrar ventana de verificación',
                        })}
                        className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] cursor-pointer rounded-none shadow-none disabled:opacity-40 flex items-center justify-center shrink-0 transition-colors"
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
                    {hasDiff && comparisonDiff && (
                        <HitlDiffList
                            items={comparisonDiff}
                            granularSelection={isGranular && (isAwaitingReviewAdvance || !resolvePayloadForHash)}
                            approvedMap={approvedMap}
                            onToggleKey={toggleItem}
                            onSetAll={setAllItems}
                            headerLabel={t('b2b_stepup.diff_header', {
                                defaultValue: 'REVISIÓN DE CAMPOS',
                            })}
                            countLabel={t('b2b_stepup.selected_count', {
                                selected: approvedCount,
                                total: comparisonDiff.length,
                            })}
                            maxHeightClass="max-h-[42vh]"
                        />
                    )}

                    {extraContent}

                    {isAwaitingReviewAdvance ? (
                        <div className="flex flex-wrap items-center justify-end gap-fib-13 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                            <button
                                type="button"
                                onClick={onCancel}
                                disabled={isBusy}
                                className="min-h-[48px] px-fib-13 bg-transparent border-0 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] font-mono text-data-dense font-bold uppercase cursor-pointer rounded-none shadow-none transition-colors disabled:opacity-40"
                            >
                                {t('b2b_stepup.cancel_btn')}
                            </button>
                            <button
                                type="button"
                                onClick={handleAdvanceToOtp}
                                disabled={!isGranularValid || isBusy}
                                className={cn(
                                    'min-h-[48px] px-fib-21 font-mono text-data-dense font-bold uppercase tracking-wider rounded-none shadow-none transition-colors',
                                    isGranularValid && !isBusy
                                        ? 'bg-[#C68346] border border-[#C68346] text-[#000000] cursor-pointer hover:opacity-90'
                                        : 'bg-transparent border border-[#E2E8F0] dark:border-[#12151C] text-[#94A3B8] dark:text-[#5A6072] cursor-not-allowed'
                                )}
                            >
                                {t('b2b_faenas.btn_continue_auth')}
                            </button>
                        </div>
                    ) : (
                    <>
                    {challengeId && maskedEmail && (
                        <div className="flex flex-wrap items-baseline justify-between gap-fib-8 pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                            <span className="font-sans text-data-dense uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_stepup.sent_to')}
                            </span>
                            <span className="font-mono text-body-main font-semibold text-[#0F172A] dark:text-[#F3F4F6] select-text break-all">
                                {maskedEmail}
                            </span>
                        </div>
                    )}

                    {/* Fila 1: Código dinámico de 6 dígitos + MM:SS / reenvío */}
                    <div className="space-y-fib-8">
                        <label
                            htmlFor={`${baseId}-otp`}
                            className="block font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]"
                        >
                            {otpFieldLabel}
                        </label>
                        <div
                            onAnimationEnd={() => setIsShakingOtp(false)}
                            className={cn(
                                'flex items-center gap-fib-8 border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] px-fib-13 focus-within:border-[#00AEEF] rounded-none shadow-none',
                                isShakingOtp && 'animate-mr-shake-deny border-[#C68346]'
                            )}
                        >
                            <input
                                ref={otpInputRef}
                                id={`${baseId}-otp`}
                                type="text"
                                inputMode="numeric"
                                maxLength={6}
                                value={otpCode}
                                disabled={!challengeId || isBusy || remainingSec <= 0}
                                onChange={(e) => {
                                    if (errorMsg) setErrorMsg(null);
                                    setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                                }}
                                onPaste={(e) => {
                                    const pasted = e.clipboardData
                                        .getData('text')
                                        .replace(/\D/g, '')
                                        .slice(0, 6);
                                    if (pasted) {
                                        e.preventDefault();
                                        if (errorMsg) setErrorMsg(null);
                                        setOtpCode(pasted);
                                    }
                                }}
                                placeholder="000000"
                                aria-label={otpFieldLabel}
                                autoComplete="off"
                                spellCheck={false}
                                className="text-center font-mono text-h2-section tabular-nums tracking-[0.35em] bg-transparent border-0 outline-none flex-1 min-h-[48px] text-[#0F172A] dark:text-[#F3F4F6] select-text placeholder:text-[#94A3B8] dark:placeholder:text-[#5A6072] disabled:opacity-40 rounded-none shadow-none"
                            />
                            {challengeId && remainingSec > 0 ? (
                                <span className="shrink-0 font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#8A93A6] pr-fib-8">
                                    {formatSecondsCountdown(remainingSec)}
                                </span>
                            ) : showRefreshButton ? (
                                <button
                                    type="button"
                                    onClick={() => void handleSendOtp()}
                                    disabled={isBusy}
                                    aria-label={t('b2b_stepup.resend_aria', {
                                        defaultValue: 'Reenviar código por correo',
                                    })}
                                    title={t('b2b_stepup.resend_aria', {
                                        defaultValue: 'Reenviar código por correo',
                                    })}
                                    className="min-w-[48px] min-h-[48px] flex items-center justify-center shrink-0 bg-transparent border-0 outline-none p-fib-8 text-[#0F172A] dark:text-[#F3F4F6] hover:text-[#475569] dark:hover:text-[#8A93A6] cursor-pointer disabled:opacity-40 rounded-none shadow-none transition-colors"
                                >
                                    <span className="material-symbols-outlined text-[20px]">
                                        refresh
                                    </span>
                                </button>
                            ) : null}
                        </div>
                    </div>

                    {/* Fila 2: Palabra clave de autorización (ACTUALIZAR o RENOVAR) */}
                    <div className="space-y-fib-8">
                        <label
                            htmlFor={`${baseId}-kw`}
                            className="block font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]"
                        >
                            {keywordFieldLabel}
                        </label>
                        <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] px-fib-13 focus-within:border-[#C68346] rounded-none shadow-none">
                            <input
                                id={`${baseId}-kw`}
                                type="text"
                                value={typedKeyword}
                                disabled={isBusy}
                                onChange={(e) => setTypedKeyword(e.target.value)}
                                placeholder={expectedKeyword}
                                aria-label={keywordFieldLabel}
                                autoComplete="off"
                                spellCheck={false}
                                className="w-full min-h-[48px] bg-transparent border-0 outline-none font-mono text-body-main uppercase tracking-widest text-center text-[#0F172A] dark:text-[#F3F4F6] select-text placeholder:text-[#94A3B8] dark:placeholder:text-[#5A6072] disabled:opacity-40 rounded-none shadow-none"
                            />
                        </div>
                    </div>

                    {errorMsg && (
                        <div
                            role="alert"
                            aria-live="assertive"
                            className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-start gap-fib-8 font-sans text-body-main text-[#0F172A] dark:text-[#F3F4F6]"
                        >
                            <span
                                aria-hidden="true"
                                className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0 mt-[2px]"
                            >
                                warning
                            </span>
                            <span className="min-w-0 break-words">{errorMsg}</span>
                        </div>
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-fib-13">
                        {isGranular && resolvePayloadForHash && (
                            <button
                                type="button"
                                onClick={() => {
                                    setReviewConfirmed(false);
                                    setChallengeId('');
                                    setOtpCode('');
                                    setErrorMsg(null);
                                }}
                                disabled={isBusy}
                                className="min-h-[48px] px-fib-13 bg-transparent border-0 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] font-mono text-data-dense font-bold uppercase cursor-pointer rounded-none shadow-none transition-colors disabled:opacity-40"
                            >
                                {t('b2b_stepup.back_btn')}
                            </button>
                        )}
                        <button
                            type="submit"
                            disabled={!canConfirm}
                            aria-label={t('b2b_stepup.confirm_btn_aria', {
                                defaultValue: 'Verificar código de 6 dígitos y confirmar cambios',
                            })}
                            className={cn(
                                'min-h-[48px] px-fib-21 font-mono text-data-dense font-bold uppercase tracking-wider rounded-none shadow-none transition-colors',
                                canConfirm
                                    ? 'bg-[#C68346] border border-[#C68346] text-[#000000] cursor-pointer hover:opacity-90'
                                    : 'bg-transparent border border-[#E2E8F0] dark:border-[#12151C] text-[#94A3B8] dark:text-[#5A6072] cursor-not-allowed'
                            )}
                        >
                            {t('b2b_stepup.confirm_short')}
                        </button>
                    </div>
                    </>
                    )}
                </form>
            </div>
        </div>
    );
};

export default AdminStepUpOtpModal;
