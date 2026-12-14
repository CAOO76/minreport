import React, { useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { signInWithEmailAndPassword } from 'firebase/auth';
import { auth } from '../../config/firebase';
import { useMinReportSession } from '../../context/MinReportSessionContext';
import BrandLogo from '../../components/BrandLogo';
import M3CircularProgress from '../../components/common/M3CircularProgress';

const RESERVED_MINREPORT_DOMAIN_REGEX = /@([a-z0-9-]+\.)*minreport\.com$/i;

function isReservedMinreportDomainEmail(raw?: string | null): boolean {
    return RESERVED_MINREPORT_DOMAIN_REGEX.test(String(raw || '').trim().toLowerCase());
}

export const MobileLogin: React.FC = () => {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const { session, isLoaded } = useMinReportSession();

    const [identifier, setIdentifier] = useState('');
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    if (isLoaded && session) {
        return (
            <Navigate
                to={session.isDevRoot ? '/mobile/dev-home' : '/mobile/dashboard'}
                replace
            />
        );
    }

    const handleLogin = async (e: React.FormEvent) => {
        e.preventDefault();
        setError(null);
        setLoading(true);

        const cleanInput = identifier.trim().toLowerCase();

        if (isReservedMinreportDomainEmail(cleanInput)) {
            setIdentifier('');
            setPassword('');
            setError(null);
            setLoading(false);
            return;
        }

        if (!cleanInput.includes('@')) {
            setError(t('core_mobile.login_invalid_credentials'));
            setLoading(false);
            return;
        }

        try {
            await signInWithEmailAndPassword(auth, cleanInput, password);
            setPassword('');
            navigate('/mobile/dashboard');
        } catch (err: any) {
            console.error('[MOBILE-LOGIN] Error:', err);
            if (
                err.code === 'auth/invalid-credential' ||
                err.code === 'auth/user-not-found' ||
                err.code === 'auth/wrong-password' ||
                err.code === 'auth/invalid-email'
            ) {
                setError(t('core_mobile.login_invalid_credentials'));
            } else {
                setError(t('core_mobile.login_network_error'));
            }
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="min-h-screen w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] flex flex-col justify-between select-none font-atkinson antialiased">
            <header className="min-h-[56px] pt-[env(safe-area-inset-top)] px-fib-21 flex items-center justify-between border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                <div className="flex items-center">
                    <BrandLogo variant="imagotype" className="h-5 w-auto object-contain pointer-events-none" />
                </div>
            </header>

            <main className="w-full max-w-sm mx-auto my-auto p-fib-21 space-y-fib-21">
                <form
                    onSubmit={handleLogin}
                    autoComplete="off"
                    spellCheck={false}
                    className="space-y-fib-21 rounded-none shadow-none"
                >
                    {error && (
                        <div className="pl-fib-13 py-fib-8 border-l-[3px] border-[#C68346] bg-transparent text-[#0F172A] dark:text-[#F3F4F6] text-data-dense font-mono flex items-start gap-fib-8 rounded-none shadow-none">
                            <span className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0">
                                error
                            </span>
                            <span>{error}</span>
                        </div>
                    )}

                    <div className="space-y-fib-8">
                        <label
                            htmlFor="mobile-login-identifier"
                            className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                        >
                            {t('core_access.label_email')}
                        </label>
                        <input
                            id="mobile-login-identifier"
                            name="mr_mobile_id"
                            type="text"
                            inputMode="email"
                            aria-label={t('core_access.label_email')}
                            value={identifier}
                            onChange={(e) => {
                                const nextVal = e.target.value;
                                if (isReservedMinreportDomainEmail(nextVal)) {
                                    setIdentifier('');
                                    setPassword('');
                                    setError(null);
                                    return;
                                }
                                setIdentifier(nextVal);
                            }}
                            required
                            autoFocus
                            autoComplete="off"
                            autoCorrect="off"
                            autoCapitalize="off"
                            spellCheck={false}
                            data-lpignore="true"
                            data-1p-ignore="true"
                            className="w-full min-h-[52px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] px-fib-13 py-fib-13 font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none transition-colors select-text"
                        />
                    </div>

                    <div className="space-y-fib-8">
                        <label
                            htmlFor="mobile-login-password"
                            className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                        >
                            {t('core_access.label_password')}
                        </label>
                        <div className="relative">
                            <input
                                id="mobile-login-password"
                                name="mr_mobile_cred"
                                type={showPassword ? 'text' : 'password'}
                                aria-label={t('core_access.label_password')}
                                value={password}
                                onChange={(e) => setPassword(e.target.value)}
                                required
                                autoComplete="new-password"
                                autoCorrect="off"
                                autoCapitalize="off"
                                spellCheck={false}
                                data-lpignore="true"
                                data-1p-ignore="true"
                                className="w-full min-h-[52px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] pl-fib-13 pr-12 py-fib-13 font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none transition-colors"
                            />
                            <button
                                type="button"
                                onClick={() => setShowPassword(!showPassword)}
                                aria-label={showPassword ? t('core_mobile.hide_password') : t('core_mobile.show_password')}
                                title={showPassword ? t('core_mobile.hide_password') : t('core_mobile.show_password')}
                                className="min-w-[48px] min-h-[48px] flex items-center justify-center absolute right-0 top-1/2 -translate-y-1/2 bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none"
                            >
                                <span className="material-symbols-outlined text-[20px]">
                                    {showPassword ? 'visibility_off' : 'visibility'}
                                </span>
                            </button>
                        </div>
                    </div>

                    <button
                        type="submit"
                        disabled={loading}
                        title={loading ? t('core_mobile.login_validating') : t('core_mobile.login_submit')}
                        aria-label={loading ? t('core_mobile.login_validating') : t('core_mobile.login_submit')}
                        className="w-full min-h-[56px] py-fib-13 px-fib-21 bg-[#C68346] hover:opacity-90 text-[#000000] font-bold transition-opacity disabled:opacity-50 cursor-pointer rounded-none shadow-none outline-none border-0 flex items-center justify-center"
                    >
                        {loading ? (
                            <M3CircularProgress size={18} strokeWidth={3} ariaLabel={t('core_mobile.login_validating')} />
                        ) : (
                            <span className="material-symbols-outlined text-[20px]">
                                arrow_forward
                            </span>
                        )}
                    </button>
                </form>
            </main>
        </div>
    );
};

export default MobileLogin;
