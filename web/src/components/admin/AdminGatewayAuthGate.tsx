import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { signInWithCustomToken } from 'firebase/auth';
import { auth } from '../../config/firebase';
import BrandLogo from '../BrandLogo';
import { ThemeSwitch } from '../ThemeSwitch';
import { LanguageSwitch } from '../LanguageSwitch';
import M3CircularProgress from '../common/M3CircularProgress';

type AdminAuthState = 'IDLE' | 'OTP' | 'USER' | 'PASSWORD' | 'PASSWORD_ROTATION';

function formatCountdownMmSs(seconds: number): string {
    const safe = Math.max(0, Math.floor(seconds));
    const mins = String(Math.floor(safe / 60)).padStart(2, '0');
    const secs = String(safe % 60).padStart(2, '0');
    return `${mins}:${secs}`;
}

export interface AdminGatewayAuthGateProps {
    apiBase: string;
    initialError?: string | null;
    onAuthenticated: (token: string) => void;
}

export const AdminGatewayAuthGate: React.FC<AdminGatewayAuthGateProps> = ({
    apiBase,
    initialError = null,
    onAuthenticated,
}) => {
    const { t } = useTranslation();

    const [authState, setAuthState] = useState<AdminAuthState>('IDLE');
    const [challengeId, setChallengeId] = useState<string>('');
    const [clientToken, setClientToken] = useState<string>('');
    const [stepToken, setStepToken] = useState<string>('');
    const [expiresAt, setExpiresAt] = useState<number>(0);
    const [timeLeft, setTimeLeft] = useState<number>(600);
    const [attemptsRemaining, setAttemptsRemaining] = useState<number>(3);

    const [otpDigits, setOtpDigits] = useState<string[]>(['', '', '', '', '', '']);
    const otpRefs = useRef<(HTMLInputElement | null)[]>([]);
    const [loginEmail, setLoginEmail] = useState<string>('');
    const [loginPassword, setLoginPassword] = useState<string>('');
    const [oldPassword, setOldPassword] = useState<string>('');
    const [newPassword, setNewPassword] = useState<string>('');
    const [confirmPassword, setConfirmPassword] = useState<string>('');
    const [showPassword, setShowPassword] = useState<boolean>(false);
    const [daysRemaining, setDaysRemaining] = useState<number>(30);

    const [loginLoading, setLoginLoading] = useState<boolean>(false);
    const [loginError, setLoginError] = useState<string | null>(initialError);

    useEffect(() => {
        if (initialError) {
            setLoginError(initialError);
        }
    }, [initialError]);

    useEffect(() => {
        if (authState === 'IDLE') return;

        const timer = setInterval(() => {
            const diff = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
            setTimeLeft(diff);

            if (diff <= 0) {
                clearInterval(timer);
                setAuthState('IDLE');
                setLoginError(t('core_superadmin.auth.session_expired_600'));
                setOtpDigits(['', '', '', '', '', '']);
            }
        }, 1000);

        return () => clearInterval(timer);
    }, [authState, expiresAt, t]);

    const handleInitChallenge = async () => {
        if (loginLoading || authState !== 'IDLE') return;
        setLoginError(null);
        setLoginLoading(true);

        try {
            const resp = await fetch(`${apiBase}/auth/challenge/init`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            });

            const data = await resp.json();
            if (!resp.ok) {
                throw new Error(data.error || t('core_superadmin.auth.challenge_init_failed'));
            }

            setChallengeId(data.challengeId);
            setClientToken(data.clientToken);
            setExpiresAt(data.expiresAt);
            setTimeLeft(600);
            setAttemptsRemaining(3);
            setOtpDigits(['', '', '', '', '', '']);
            setAuthState('OTP');
            setTimeout(() => {
                otpRefs.current[0]?.focus();
            }, 100);
        } catch (err: any) {
            setLoginError(err.message || t('core_superadmin.auth.challenge_start_error'));
        } finally {
            setLoginLoading(false);
        }
    };

    const handleVerifyOtp = async (code: string) => {
        setLoginError(null);
        setLoginLoading(true);

        try {
            const resp = await fetch(`${apiBase}/auth/challenge/verify-otp`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    challengeId,
                    clientToken,
                    otp: code,
                }),
            });

            const data = await resp.json();
            if (!resp.ok) {
                if (typeof data.attemptsRemaining === 'number' && data.attemptsRemaining <= 0) {
                    setAuthState('IDLE');
                    setLoginError(t('core_superadmin.auth.otp_attempts_exceeded'));
                    setOtpDigits(['', '', '', '', '', '']);
                } else {
                    setLoginError(
                        t('core_superadmin.auth.otp_invalid_remaining', {
                            count: data.attemptsRemaining ?? attemptsRemaining - 1,
                        })
                    );
                    if (typeof data.attemptsRemaining === 'number') {
                        setAttemptsRemaining(data.attemptsRemaining);
                    }
                    setOtpDigits(['', '', '', '', '', '']);
                    otpRefs.current[0]?.focus();
                }
                return;
            }

            setStepToken(data.stepToken);
            setAuthState('USER');
        } catch (err: any) {
            setLoginError(err.message || t('core_superadmin.auth.otp_validation_error'));
        } finally {
            setLoginLoading(false);
        }
    };

    const handleOtpChange = (index: number, val: string) => {
        const cleaned = val.replace(/\D/g, '');
        const digit = cleaned ? cleaned.slice(-1) : '';

        const newDigits = [...otpDigits];
        newDigits[index] = digit;
        setOtpDigits(newDigits);

        if (digit && index < 5) {
            otpRefs.current[index + 1]?.focus();
        }

        const fullOtp = newDigits.join('');
        if (fullOtp.length === 6 && !newDigits.includes('')) {
            void handleVerifyOtp(fullOtp);
        }
    };

    const handleOtpKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Backspace' && !otpDigits[index] && index > 0) {
            otpRefs.current[index - 1]?.focus();
        }
    };

    const handleOtpPaste = (e: React.ClipboardEvent) => {
        e.preventDefault();
        const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
        if (pasted.length > 0) {
            const newDigits = [...otpDigits];
            for (let i = 0; i < 6; i++) {
                newDigits[i] = pasted[i] || '';
            }
            setOtpDigits(newDigits);
            if (pasted.length === 6) {
                void handleVerifyOtp(pasted);
            } else {
                otpRefs.current[pasted.length]?.focus();
            }
        }
    };

    const handleVerifyUser = async (e: React.FormEvent) => {
        e.preventDefault();
        setLoginError(null);
        setLoginLoading(true);

        try {
            const cleanUser = loginEmail.trim().toLowerCase();
            const resp = await fetch(`${apiBase}/auth/challenge/verify-user`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    challengeId,
                    clientToken,
                    stepToken,
                    username: cleanUser,
                }),
            });

            const data = await resp.json();
            if (!resp.ok) {
                throw new Error(data.error || t('core_superadmin.auth.identity_unauthorized'));
            }

            setDaysRemaining(data.daysRemaining);
            if (data.requiresPasswordRotation) {
                setAuthState('PASSWORD_ROTATION');
            } else {
                setAuthState('PASSWORD');
            }
        } catch (err: any) {
            setLoginError(err.message || t('core_superadmin.auth.identity_unauthorized'));
        } finally {
            setLoginLoading(false);
        }
    };

    const handleLoginFinal = async (e: React.FormEvent) => {
        e.preventDefault();
        setLoginError(null);
        setLoginLoading(true);

        try {
            if (authState === 'PASSWORD_ROTATION') {
                if (!newPassword || newPassword.trim().length < 8) {
                    throw new Error(t('core_superadmin.auth.rotation_min_length'));
                }
                if (newPassword !== confirmPassword) {
                    throw new Error(t('core_superadmin.auth.rotation_mismatch'));
                }
                if (newPassword === oldPassword) {
                    throw new Error(t('core_superadmin.auth.rotation_same_key'));
                }
            }

            const payload: any = {
                challengeId,
                clientToken,
                stepToken,
                username: loginEmail.trim().toLowerCase(),
                password: authState === 'PASSWORD_ROTATION' ? oldPassword : loginPassword,
            };

            if (authState === 'PASSWORD_ROTATION') {
                payload.newPassword = newPassword.trim();
            }

            const resp = await fetch(`${apiBase}/auth/challenge/login-final`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });

            const data = await resp.json();
            if (!resp.ok) {
                throw new Error(data.error || t('core_superadmin.auth.invalid_credentials'));
            }

            let effectiveToken = data.token || data.firebaseToken;
            if (data.firebaseToken) {
                try {
                    const cred = await signInWithCustomToken(auth, data.firebaseToken);
                    effectiveToken = await cred.user.getIdToken(true);
                } catch (fbErr) {
                    console.warn('[ADMIN] Firebase sync warning:', fbErr);
                }
            }

            localStorage.setItem('admin_auth_token', effectiveToken);
            onAuthenticated(effectiveToken);
        } catch (err: any) {
            setLoginError(err.message || t('core_superadmin.auth.auth_failed'));
        } finally {
            setLoginLoading(false);
        }
    };

    const handleAbortChallenge = () => {
        setAuthState('IDLE');
        setChallengeId('');
        setClientToken('');
        setStepToken('');
        setOtpDigits(['', '', '', '', '', '']);
        setLoginError(null);
    };

    return (
        <div className="min-h-screen bg-white dark:bg-[#000000] text-slate-900 dark:text-[#F3F4F6] flex flex-col items-center justify-center p-6 antialiased select-none font-sans relative">
            <div className="absolute top-6 right-6 flex items-center gap-fib-8 z-50">
                <LanguageSwitch />
                <ThemeSwitch />
            </div>

            {authState === 'IDLE' && (
                <div className="flex flex-col items-center justify-center max-w-md text-center">
                    <button
                        type="button"
                        onClick={handleInitChallenge}
                        disabled={loginLoading}
                        aria-label={t('core_superadmin.auth.init_challenge_aria')}
                        className="bg-transparent border-0 outline-none p-4 cursor-pointer transition-transform duration-300 hover:scale-105 active:scale-95 disabled:opacity-50"
                    >
                        <BrandLogo variant="imagotypeVertical" className="h-36 w-auto object-contain pointer-events-none" />
                    </button>

                    {loginError && (
                        <div className="mt-6 p-fib-13 text-data-dense font-mono text-red-500 border border-red-500/20 bg-red-500/5 rounded-none max-w-sm text-center">
                            {loginError}
                        </div>
                    )}
                </div>
            )}

            {(authState === 'OTP' ||
                authState === 'USER' ||
                authState === 'PASSWORD' ||
                authState === 'PASSWORD_ROTATION') && (
                <div className="w-full max-w-md mx-auto space-y-6">
                    <div className="flex items-center justify-between border-b border-slate-200 dark:border-[#12151C] pb-3">
                        <div className="flex items-center gap-2">
                            <BrandLogo variant="isotype" className="h-6 w-auto object-contain" />
                        </div>
                        <span className="font-mono text-data-dense text-[#475569] dark:text-[#9CA3AF] tabular-nums">
                            {t('core_superadmin.auth.time_remaining_mmss', {
                                time: formatCountdownMmSs(timeLeft),
                            })}
                        </span>
                    </div>

                    {loginError && (
                        <div className="p-fib-13 bg-red-500/10 border border-red-500/30 text-red-600 dark:text-red-400 text-data-dense font-mono rounded-none">
                            {loginError}
                        </div>
                    )}

                    {authState === 'OTP' && (
                        <div className="bg-[#F8FAFC] dark:bg-[#07090D] border border-slate-200 dark:border-[#12151C] p-6 rounded-none space-y-6">
                            <div className="flex justify-center">
                                <span className="material-symbols-outlined text-[#C68346] text-2xl select-none">
                                    mark_email_read
                                </span>
                            </div>

                            <div className="flex justify-between gap-2" onPaste={handleOtpPaste}>
                                {otpDigits.map((digit, idx) => (
                                    <div key={idx}>
                                        <label htmlFor={`admin-otp-digit-${idx}`} className="sr-only">
                                            {t('core_superadmin.auth.otp_digit_label', { index: idx + 1 })}
                                        </label>
                                        <input
                                            id={`admin-otp-digit-${idx}`}
                                            ref={(el) => {
                                                otpRefs.current[idx] = el;
                                            }}
                                            type="text"
                                            inputMode="numeric"
                                            maxLength={1}
                                            aria-label={t('core_superadmin.auth.otp_digit_label', { index: idx + 1 })}
                                            value={digit}
                                            onChange={(e) => handleOtpChange(idx, e.target.value)}
                                            onKeyDown={(e) => handleOtpKeyDown(idx, e)}
                                            onPaste={handleOtpPaste}
                                            autoComplete="off"
                                            spellCheck={false}
                                            className="min-w-[48px] min-h-[56px] w-12 h-14 bg-white dark:bg-[#000000] border border-slate-300 dark:border-[#12151C] focus:border-[#C68346] text-slate-900 dark:text-[#F3F4F6] text-center text-2xl font-mono tabular-nums font-bold rounded-none outline-none transition-colors"
                                        />
                                    </div>
                                ))}
                            </div>

                            <div className="flex justify-between items-center text-data-dense font-mono text-[#475569] dark:text-[#9CA3AF]">
                                <span className="tabular-nums font-mono">{attemptsRemaining}/3</span>
                                <button
                                    type="button"
                                    onClick={handleAbortChallenge}
                                    className="min-w-[48px] min-h-[48px] flex items-center justify-center bg-transparent border-0 outline-none p-2 text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
                                    title={t('core_superadmin.common.cancel')}
                                    aria-label={t('core_superadmin.common.cancel')}
                                >
                                    <span className="material-symbols-outlined text-[20px]">close</span>
                                </button>
                            </div>
                        </div>
                    )}

                    {authState === 'USER' && (
                        <div className="bg-[#F8FAFC] dark:bg-[#07090D] border border-slate-200 dark:border-[#12151C] p-6 rounded-none space-y-4">
                            <form onSubmit={handleVerifyUser} autoComplete="off" spellCheck={false} className="space-y-4">
                                <div>
                                    <label htmlFor="admin-login-email" className="sr-only">
                                        {t('core_superadmin.auth.user_id_label')}
                                    </label>
                                    <div className="relative flex items-center">
                                        <span className="material-symbols-outlined absolute left-3 text-slate-400 dark:text-[#8A93A6] text-[20px] select-none pointer-events-none">
                                            person
                                        </span>
                                        <input
                                            id="admin-login-email"
                                            type="text"
                                            inputMode="email"
                                            aria-label={t('core_superadmin.auth.user_id_label')}
                                            value={loginEmail}
                                            onChange={(e) => setLoginEmail(e.target.value)}
                                            required
                                            autoFocus
                                            autoComplete="off"
                                            spellCheck={false}
                                            placeholder=""
                                            className="w-full min-h-[52px] bg-white dark:bg-[#000000] border border-slate-300 dark:border-[#12151C] focus:border-[#C68346] text-slate-900 dark:text-[#F3F4F6] pl-11 pr-3 py-3 text-body-main font-mono outline-none rounded-none transition-colors"
                                        />
                                    </div>
                                </div>

                                <button
                                    type="submit"
                                    disabled={loginLoading}
                                    title={t('core_superadmin.auth.verify_user_btn')}
                                    aria-label={t('core_superadmin.auth.verify_user_btn')}
                                    className="w-full min-h-[52px] py-3 bg-[#C68346] hover:bg-[#b0743e] text-[#000000] font-mono font-bold text-data-dense uppercase tracking-wider transition-colors disabled:opacity-50 cursor-pointer rounded-none outline-none flex items-center justify-center"
                                >
                                    {loginLoading ? (
                                        <M3CircularProgress
                                            size={18}
                                            strokeWidth={3}
                                            ariaLabel={t('core_superadmin.auth.processing')}
                                        />
                                    ) : (
                                        <span className="material-symbols-outlined text-[22px]">arrow_forward</span>
                                    )}
                                </button>
                            </form>
                        </div>
                    )}

                    {authState === 'PASSWORD' && (
                        <div className="bg-[#F8FAFC] dark:bg-[#07090D] border border-slate-200 dark:border-[#12151C] p-6 rounded-none space-y-4">
                            <form onSubmit={handleLoginFinal} autoComplete="off" spellCheck={false} className="space-y-4">
                                <div>
                                    <label htmlFor="admin-login-password" className="sr-only">
                                        {t('core_superadmin.auth.password_label')}
                                    </label>
                                    <div className="relative flex items-center">
                                        <span className="material-symbols-outlined absolute left-3 text-slate-400 dark:text-[#8A93A6] text-[20px] select-none pointer-events-none">
                                            key
                                        </span>
                                        <input
                                            id="admin-login-password"
                                            type={showPassword ? 'text' : 'password'}
                                            aria-label={t('core_superadmin.auth.password_label')}
                                            value={loginPassword}
                                            onChange={(e) => setLoginPassword(e.target.value)}
                                            required
                                            autoFocus
                                            autoComplete="off"
                                            spellCheck={false}
                                            placeholder=""
                                            className="w-full min-h-[52px] bg-white dark:bg-[#000000] border border-slate-300 dark:border-[#12151C] focus:border-[#C68346] text-slate-900 dark:text-[#F3F4F6] pl-11 pr-12 py-3 text-body-main font-mono outline-none rounded-none transition-colors"
                                        />
                                        <button
                                            type="button"
                                            onClick={() => setShowPassword((prev) => !prev)}
                                            title={
                                                showPassword
                                                    ? t('core_superadmin.auth.hide_key')
                                                    : t('core_superadmin.auth.show_key')
                                            }
                                            aria-label={
                                                showPassword
                                                    ? t('core_superadmin.auth.hide_key')
                                                    : t('core_superadmin.auth.show_key')
                                            }
                                            className="min-w-[48px] min-h-[48px] absolute right-0 bg-transparent border-0 outline-none p-2 text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer flex items-center justify-center"
                                        >
                                            <span className="material-symbols-outlined text-[20px] select-none">
                                                {showPassword ? 'visibility_off' : 'visibility'}
                                            </span>
                                        </button>
                                    </div>
                                </div>

                                <button
                                    type="submit"
                                    disabled={loginLoading}
                                    title={t('core_superadmin.auth.unlock_btn')}
                                    aria-label={t('core_superadmin.auth.unlock_btn')}
                                    className="w-full min-h-[52px] py-3 bg-[#C68346] hover:bg-[#b0743e] text-[#000000] font-mono font-bold text-data-dense uppercase tracking-wider transition-colors disabled:opacity-50 cursor-pointer rounded-none outline-none flex items-center justify-center"
                                >
                                    {loginLoading ? (
                                        <M3CircularProgress
                                            size={18}
                                            strokeWidth={3}
                                            ariaLabel={t('core_superadmin.auth.processing')}
                                        />
                                    ) : (
                                        <span className="material-symbols-outlined text-[22px]">lock_open</span>
                                    )}
                                </button>
                            </form>
                        </div>
                    )}

                    {authState === 'PASSWORD_ROTATION' && (
                        <div className="bg-[#F8FAFC] dark:bg-[#07090D] border border-[#C68346]/40 p-6 rounded-none space-y-4">
                            <div className="flex justify-between items-center py-1">
                                <span className="material-symbols-outlined text-[#C68346] text-2xl select-none">
                                    lock_reset
                                </span>
                                <span className="text-data-dense font-mono tabular-nums text-slate-500 dark:text-[#9CA3AF]">
                                    {t('core_superadmin.auth.days_remaining', { days: daysRemaining })}
                                </span>
                            </div>

                            <form onSubmit={handleLoginFinal} autoComplete="off" spellCheck={false} className="space-y-4">
                                <div>
                                    <label htmlFor="admin-old-password" className="sr-only">
                                        {t('core_superadmin.auth.current_key_label')}
                                    </label>
                                    <div className="relative flex items-center">
                                        <span className="material-symbols-outlined absolute left-3 text-slate-400 dark:text-[#8A93A6] text-[20px] select-none pointer-events-none">
                                            key
                                        </span>
                                        <input
                                            id="admin-old-password"
                                            type={showPassword ? 'text' : 'password'}
                                            aria-label={t('core_superadmin.auth.current_key_label')}
                                            value={oldPassword}
                                            onChange={(e) => setOldPassword(e.target.value)}
                                            required
                                            autoFocus
                                            autoComplete="off"
                                            spellCheck={false}
                                            placeholder=""
                                            className="w-full min-h-[52px] bg-white dark:bg-[#000000] border border-slate-300 dark:border-[#12151C] focus:border-[#C68346] text-slate-900 dark:text-[#F3F4F6] pl-11 pr-12 py-3 text-body-main font-mono outline-none rounded-none transition-colors"
                                        />
                                        <button
                                            type="button"
                                            onClick={() => setShowPassword((prev) => !prev)}
                                            title={
                                                showPassword
                                                    ? t('core_superadmin.auth.hide_key')
                                                    : t('core_superadmin.auth.show_key')
                                            }
                                            aria-label={
                                                showPassword
                                                    ? t('core_superadmin.auth.hide_key')
                                                    : t('core_superadmin.auth.show_key')
                                            }
                                            className="min-w-[48px] min-h-[48px] absolute right-0 bg-transparent border-0 outline-none p-2 text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer flex items-center justify-center"
                                        >
                                            <span className="material-symbols-outlined text-[20px] select-none">
                                                {showPassword ? 'visibility_off' : 'visibility'}
                                            </span>
                                        </button>
                                    </div>
                                </div>

                                <div>
                                    <label htmlFor="admin-new-password" className="sr-only">
                                        {t('core_superadmin.auth.new_key_label')}
                                    </label>
                                    <div className="relative flex items-center">
                                        <span className="material-symbols-outlined absolute left-3 text-slate-400 dark:text-[#8A93A6] text-[20px] select-none pointer-events-none">
                                            lock
                                        </span>
                                        <input
                                            id="admin-new-password"
                                            type={showPassword ? 'text' : 'password'}
                                            aria-label={t('core_superadmin.auth.new_key_label')}
                                            value={newPassword}
                                            onChange={(e) => setNewPassword(e.target.value)}
                                            required
                                            minLength={8}
                                            autoComplete="off"
                                            spellCheck={false}
                                            placeholder=""
                                            className="w-full min-h-[52px] bg-white dark:bg-[#000000] border border-slate-300 dark:border-[#12151C] focus:border-[#C68346] text-slate-900 dark:text-[#F3F4F6] pl-11 pr-3 py-3 text-body-main font-mono outline-none rounded-none transition-colors"
                                        />
                                    </div>
                                </div>

                                <div>
                                    <label htmlFor="admin-confirm-password" className="sr-only">
                                        {t('core_superadmin.auth.confirm_new_key_label')}
                                    </label>
                                    <div className="relative flex items-center">
                                        <span className="material-symbols-outlined absolute left-3 text-slate-400 dark:text-[#8A93A6] text-[20px] select-none pointer-events-none">
                                            verified_user
                                        </span>
                                        <input
                                            id="admin-confirm-password"
                                            type={showPassword ? 'text' : 'password'}
                                            aria-label={t('core_superadmin.auth.confirm_new_key_label')}
                                            value={confirmPassword}
                                            onChange={(e) => setConfirmPassword(e.target.value)}
                                            required
                                            minLength={8}
                                            autoComplete="off"
                                            spellCheck={false}
                                            placeholder=""
                                            className="w-full min-h-[52px] bg-white dark:bg-[#000000] border border-slate-300 dark:border-[#12151C] focus:border-[#C68346] text-slate-900 dark:text-[#F3F4F6] pl-11 pr-3 py-3 text-body-main font-mono outline-none rounded-none transition-colors"
                                        />
                                    </div>
                                </div>

                                <button
                                    type="submit"
                                    disabled={loginLoading}
                                    title={t('core_superadmin.auth.rotate_and_unlock_btn')}
                                    aria-label={t('core_superadmin.auth.rotate_and_unlock_btn')}
                                    className="w-full min-h-[52px] py-3 bg-[#C68346] hover:bg-[#b0743e] text-[#000000] font-mono font-bold text-data-dense uppercase tracking-wider transition-colors disabled:opacity-50 cursor-pointer rounded-none outline-none flex items-center justify-center"
                                >
                                    {loginLoading ? (
                                        <M3CircularProgress
                                            size={18}
                                            strokeWidth={3}
                                            ariaLabel={t('core_superadmin.auth.processing')}
                                        />
                                    ) : (
                                        <span className="material-symbols-outlined text-[22px]">lock_reset</span>
                                    )}
                                </button>
                            </form>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

export default AdminGatewayAuthGate;
