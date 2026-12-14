import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
    signInWithEmailAndPassword,
} from 'firebase/auth';
import { Capacitor } from '@capacitor/core';
import { auth } from '../config/firebase';
import { useAuth } from '../context/AuthContext';
import { useMinReportSession, resolveSessionHomePath } from '../context/MinReportSessionContext';
import type { EduInstitution } from '../contracts';
import { evaluateCorporateEmailClient } from '../services/b2bProjectsService';
import { getApiUrl } from '../utils/network';
import BrandLogo from '../components/BrandLogo';
import { ThemeSwitch } from '../components/ThemeSwitch';
import { LanguageSwitch } from '../components/LanguageSwitch';
import M3CircularProgress from '../components/common/M3CircularProgress';
import M3LinearProgress from '../components/common/M3LinearProgress';
import M3Switch from '../components/common/M3Switch';
import SecureImage from '../components/common/SecureImage';
import CopyButton from '../components/common/CopyButton';

type AccessMode = 'LOGIN' | 'APPLY' | 'APPLY_SUCCESS';
type LoginStep = 1 | 2 | 3;
type ApplySegment = 'B2B' | 'EDU';
type OperationalTopology = '' | 'SINGLE_SITE_INTEGRATED' | 'MULTI_SITE_SEGREGATED';

const COUNTRY_CODE_CL = 'CL' as const;
const BASIC_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESERVED_MINREPORT_DOMAIN_REGEX = /@([a-z0-9-]+\.)*minreport\.com$/i;

function isReservedMinreportDomainEmail(raw?: string | null): boolean {
    return RESERVED_MINREPORT_DOMAIN_REGEX.test(String(raw || '').trim().toLowerCase());
}

interface OtpRequestResult {
    sent: boolean;
    isCooldown429?: boolean;
    expiresInSeconds?: number;
    error?: string;
}

export const AccessPage: React.FC = () => {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const { user, loading: authLoading, isMfaVerified, markMfaVerified, signOut } = useAuth();
    const { session, isLoaded } = useMinReportSession();

    const requestedStep = searchParams.get('step');
    const requestedMode = searchParams.get('mode');

    const [mode, setMode] = useState<AccessMode>(requestedMode === 'apply' ? 'APPLY' : 'LOGIN');
    const [loginStep, setLoginStep] = useState<LoginStep>(requestedStep === 'otp' ? 3 : 1);

    // Estado flujo Login 3 Pasos (EMAIL -> CLAVE -> CÓDIGO 6 DÍGITOS)
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [passwordInvalid, setPasswordInvalid] = useState(false);
    const [resetSent, setResetSent] = useState(false);
    const [isShakingPassword, setIsShakingPassword] = useState(false);
    const [otpCode, setOtpCode] = useState('');
    const [otpRemainingSec, setOtpRemainingSec] = useState(0);
    const [otpInvalid, setOtpInvalid] = useState(false);
    const [isShakingOtp, setIsShakingOtp] = useState(false);
    const [maskedEmail, setMaskedEmail] = useState('');

    // Estado Alta B2B Chile / EDU (PENDING_APPROVAL)
    const [applySegment, setApplySegment] = useState<ApplySegment>('B2B');
    const [emailLockedFromLookup, setEmailLockedFromLookup] = useState(false);
    const [organizationName, setOrganizationName] = useState('');
    const [companyTaxId, setCompanyTaxId] = useState('');
    const [operationalTopology, setOperationalTopology] = useState<OperationalTopology>('');
    const [eduRole, setEduRole] = useState<'STUDENT' | 'PROFESSOR'>('STUDENT');
    const [eduInstitutions, setEduInstitutions] = useState<EduInstitution[]>([]);
    const [eduInstitutionsLoaded, setEduInstitutionsLoaded] = useState(false);
    const [selectedEduInstitutionId, setSelectedEduInstitutionId] = useState<string>('');
    const [fullName, setFullName] = useState('');
    const [contactPhone, setContactPhone] = useState('');
    const [applyEmail, setApplyEmail] = useState('');
    const [applyPassword, setApplyPassword] = useState('');
    const [showApplyPassword, setShowApplyPassword] = useState(false);
    const [acceptPrivacy, setAcceptPrivacy] = useState(false);
    const [applicationReceipt, setApplicationReceipt] = useState<{
        accountId: string;
        segment: ApplySegment;
    } | null>(null);

    // Mensajes y control de concurrencia
    const [busy, setBusy] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [infoMsg, setInfoMsg] = useState<string | null>(null);
    const otpDispatchingRef = useRef(false);
    const otpVerifyingRef = useRef(false);
    const emailInputRef = useRef<HTMLInputElement | null>(null);
    const passwordInputRef = useRef<HTMLInputElement | null>(null);
    const otpInputRef = useRef<HTMLInputElement | null>(null);

    const triggerPasswordDenyShake = () => {
        setIsShakingPassword(false);
        window.requestAnimationFrame(() => {
            setIsShakingPassword(true);
        });
    };

    const triggerOtpDenyShake = () => {
        setIsShakingOtp(false);
        window.requestAnimationFrame(() => {
            setIsShakingOtp(true);
        });
    };

    const selectedEduInstitution =
        eduInstitutions.find((inst) => inst.id === selectedEduInstitutionId) || null;

    const clearApplyFields = () => {
        setOrganizationName('');
        setCompanyTaxId('');
        setOperationalTopology('');
        setEduRole('STUDENT');
        setSelectedEduInstitutionId('');
        setFullName('');
        setContactPhone('');
        setApplyEmail('');
        setApplyPassword('');
        setShowApplyPassword(false);
        setAcceptPrivacy(false);
    };

    const clearAllInputs = () => {
        setEmail('');
        setPassword('');
        setShowPassword(false);
        setPasswordInvalid(false);
        setResetSent(false);
        setIsShakingPassword(false);
        setOtpCode('');
        setOtpRemainingSec(0);
        setOtpInvalid(false);
        setIsShakingOtp(false);
        setMaskedEmail('');
        setEmailLockedFromLookup(false);
        clearApplyFields();
        setApplicationReceipt(null);
        setErrorMsg(null);
        setInfoMsg(null);
    };

    useEffect(() => {
        if (requestedMode === 'apply') {
            setMode('APPLY');
            setEmailLockedFromLookup(false);
        }
    }, [requestedMode]);

    // Cargar padrón público de instituciones EDU acreditadas al postular en segmento EDU
    useEffect(() => {
        if (mode !== 'APPLY' || applySegment !== 'EDU' || eduInstitutionsLoaded) return;
        let active = true;
        fetch(getApiUrl('/api/auth/access/edu-institutions'))
            .then((res) => res.json().catch(() => ({})))
            .then((data) => {
                if (!active) return;
                if (Array.isArray(data?.institutions)) {
                    setEduInstitutions(data.institutions);
                }
                setEduInstitutionsLoaded(true);
            })
            .catch(() => {
                if (active) setEduInstitutionsLoaded(true);
            });
        return () => {
            active = false;
        };
    }, [mode, applySegment, eduInstitutionsLoaded]);

    // Redirigir automáticamente si la sesión ya está verificada completamente
    useEffect(() => {
        if (authLoading || !isLoaded) return;
        if (Capacitor.isNativePlatform()) {
            navigate('/mobile/login', { replace: true });
            return;
        }
        if (user && session && (isMfaVerified || session.isDevRoot)) {
            navigate(resolveSessionHomePath(session), { replace: true });
            return;
        }
        if (user && !isMfaVerified && mode === 'LOGIN' && !otpDispatchingRef.current) {
            setEmail((prev) => prev || user.email || '');
            setMaskedEmail((prev) => prev || user.email || '');
            setLoginStep(3);
        }
    }, [authLoading, isLoaded, user, session, isMfaVerified, mode, navigate]);

    // Contador regresivo de vigencia OTP en Paso 3
    useEffect(() => {
        if (mode !== 'LOGIN' || loginStep !== 3 || otpRemainingSec <= 0) return;
        const timer = window.setInterval(() => {
            setOtpRemainingSec((prev) => (prev > 0 ? prev - 1 : 0));
        }, 1000);
        return () => window.clearInterval(timer);
    }, [mode, loginStep, otpRemainingSec]);

    const requestDynamicEmailOtp = async (): Promise<OtpRequestResult> => {
        const currentUser = auth.currentUser;
        if (!currentUser) {
            return {
                sent: false,
                isCooldown429: false,
                error: t('core_access.err_no_firebase_session'),
            };
        }

        try {
            const idToken = await currentUser.getIdToken();
            const res = await fetch(getApiUrl('/api/auth/access/send-otp'), {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${idToken}`,
                },
                body: JSON.stringify({}),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                const isCooldown429 =
                    res.status === 429 && typeof data.retryAfterSeconds === 'number';
                if (isCooldown429) {
                    setOtpRemainingSec((prev) => (prev > 0 ? prev : data.retryAfterSeconds));
                    setMaskedEmail((prev) => prev || currentUser.email || email.trim().toLowerCase());
                }
                return {
                    sent: false,
                    isCooldown429,
                    error: data.error || t('core_access.err_send_otp'),
                };
            }
            const expiresIn = typeof data.expiresInSeconds === 'number' && data.expiresInSeconds > 0
                ? data.expiresInSeconds
                : 600;
            setMaskedEmail(data.maskedEmail || currentUser.email || email.trim().toLowerCase());
            setOtpRemainingSec(expiresIn);
            setOtpInvalid(false);
            setIsShakingOtp(false);
            return { sent: true, expiresInSeconds: expiresIn };
        } catch (err: any) {
            return {
                sent: false,
                isCooldown429: false,
                error: err?.message || t('core_access.err_send_otp'),
            };
        }
    };

    const handleStep1Lookup = async (e: React.FormEvent) => {
        e.preventDefault();
        setErrorMsg(null);
        setInfoMsg(null);

        const normalizedEmail = email.trim().toLowerCase();
        if (isReservedMinreportDomainEmail(normalizedEmail)) {
            setEmail('');
            setErrorMsg(null);
            setInfoMsg(null);
            window.requestAnimationFrame(() => {
                emailInputRef.current?.focus();
            });
            return;
        }
        if (!normalizedEmail || !BASIC_EMAIL_REGEX.test(normalizedEmail)) {
            setErrorMsg(t('core_access.err_invalid_email_format'));
            return;
        }

        setBusy(true);
        try {
            const res = await fetch(getApiUrl('/api/auth/access/lookup'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: normalizedEmail }),
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 403 && data?.code === 'RESERVED_DOMAIN_SILENT_BLOCK') {
                setEmail('');
                setErrorMsg(null);
                setInfoMsg(null);
                window.requestAnimationFrame(() => {
                    emailInputRef.current?.focus();
                });
                return;
            }
            if (!res.ok) {
                throw new Error(data.error || t('core_access.err_lookup_email'));
            }

            if (data.exists === true && data.nextStep === 'PASSWORD') {
                setEmail(normalizedEmail);
                setPassword('');
                setPasswordInvalid(false);
                setResetSent(false);
                setIsShakingPassword(false);
                setLoginStep(2);
                return;
            }

            if (data.nextStep === 'ACCOUNT_STATUS_BLOCKED') {
                const statusCode = String(data.accountStatus || '').toUpperCase();
                if (statusCode === 'PENDING_APPROVAL') {
                    setErrorMsg(t('core_access.err_account_pending_approval'));
                } else if (statusCode === 'SUSPENDED') {
                    setErrorMsg(t('core_access.err_account_suspended'));
                } else {
                    setErrorMsg(
                        t('core_access.err_account_status_blocked', {
                            status: statusCode || 'BLOCKED',
                        })
                    );
                }
                return;
            }

            if (
                data.nextStep === 'BLOCKED_PERSONAL_EMAIL' ||
                (data.exists === false && data.isPersonalDomain === true) ||
                (data.nextStep === 'APPLY_B2B' &&
                    (data.isPersonalDomain === true ||
                        evaluateCorporateEmailClient(normalizedEmail).blocked))
            ) {
                setErrorMsg(t('core_access.err_personal_domain_blocked'));
                return;
            }

            if (data.nextStep === 'APPLY_B2B' || data.nextStep === 'APPLY_EDU') {
                const targetSegment: ApplySegment = data.nextStep === 'APPLY_EDU' ? 'EDU' : 'B2B';
                clearApplyFields();
                setApplySegment(targetSegment);
                setApplyEmail(normalizedEmail);
                setEmailLockedFromLookup(true);
                setMode('APPLY');
                return;
            }

            setErrorMsg(t('core_access.err_lookup_email'));
        } catch (err: any) {
            setErrorMsg(err?.message || t('core_access.err_network_access'));
        } finally {
            setBusy(false);
        }
    };

    const handleStep2Password = async (e: React.FormEvent) => {
        e.preventDefault();
        setErrorMsg(null);
        setInfoMsg(null);

        const normalizedEmail = email.trim().toLowerCase();
        if (isReservedMinreportDomainEmail(normalizedEmail)) {
            setEmail('');
            setPassword('');
            setErrorMsg(null);
            setInfoMsg(null);
            setLoginStep(1);
            return;
        }

        setBusy(true);
        otpDispatchingRef.current = true;
        try {
            await signInWithEmailAndPassword(auth, normalizedEmail, password);
            setPassword('');

            const otpRes = await requestDynamicEmailOtp();
            if (otpRes.sent) {
                setOtpCode('');
                setOtpInvalid(false);
                setIsShakingOtp(false);
                setLoginStep(3);
            } else if (otpRes.isCooldown429) {
                setOtpCode('');
                setOtpInvalid(false);
                setIsShakingOtp(false);
                setLoginStep(3);
            } else {
                await signOut();
                setLoginStep(2);
                setErrorMsg(otpRes.error || t('core_access.err_send_otp'));
            }
        } catch (err: any) {
            if (
                err?.code === 'auth/invalid-credential' ||
                err?.code === 'auth/wrong-password'
            ) {
                setErrorMsg(null);
                setPassword('');
                setPasswordInvalid(true);
                triggerPasswordDenyShake();
                window.requestAnimationFrame(() => {
                    passwordInputRef.current?.focus();
                });
            } else if (err?.code === 'auth/user-not-found') {
                setErrorMsg(t('core_access.err_invalid_credentials'));
            } else {
                setErrorMsg(err?.message || t('core_access.err_auth_password'));
            }
        } finally {
            otpDispatchingRef.current = false;
            setBusy(false);
        }
    };

    const verifyOtpCode = async (cleanCode: string) => {
        if (otpVerifyingRef.current) return;
        setErrorMsg(null);
        setInfoMsg(null);

        if (cleanCode.length !== 6) {
            setOtpInvalid(true);
            triggerOtpDenyShake();
            window.requestAnimationFrame(() => {
                otpInputRef.current?.focus();
            });
            return;
        }

        otpVerifyingRef.current = true;
        setBusy(true);
        try {
            const currentUser = auth.currentUser;
            if (!currentUser) {
                clearAllInputs();
                setLoginStep(1);
                throw new Error(t('core_access.err_session_expired_step1'));
            }

            const idToken = await currentUser.getIdToken();
            const res = await fetch(getApiUrl('/api/auth/access/verify-otp'), {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${idToken}`,
                },
                body: JSON.stringify({ code: cleanCode }),
            });

            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                if (
                    data.code === 'OTP_EXPIRED' ||
                    data.code === 'OTP_LOCKED' ||
                    data.code === 'OTP_CONSUMED' ||
                    data.code === 'OTP_MISSING'
                ) {
                    setOtpRemainingSec(0);
                }
                setErrorMsg(null);
                setOtpCode('');
                setOtpInvalid(true);
                triggerOtpDenyShake();
                window.requestAnimationFrame(() => {
                    otpInputRef.current?.focus();
                });
                return;
            }

            markMfaVerified(data.mfaTicket);
            try {
                await currentUser.getIdToken(true);
            } catch {
                // La marca local sincronizada de sesión ya habilita el paso inmediato
            }

            const targetPath = data.redirectPath || resolveSessionHomePath(session);
            navigate(targetPath, { replace: true });
        } catch (err: any) {
            setErrorMsg(err?.message || t('core_access.err_otp_verify_failed'));
        } finally {
            otpVerifyingRef.current = false;
            setBusy(false);
        }
    };

    const handleStep3VerifyOtp = async (e: React.FormEvent) => {
        e.preventDefault();
        const cleanCode = otpCode.replace(/\D/g, '').slice(0, 6);
        await verifyOtpCode(cleanCode);
    };

    const handleResendOtp = async () => {
        if (busy || otpRemainingSec > 0) return;
        setErrorMsg(null);
        setInfoMsg(null);
        setBusy(true);
        try {
            const otpRes = await requestDynamicEmailOtp();
            if (otpRes.sent) {
                setOtpCode('');
                setOtpInvalid(false);
                window.requestAnimationFrame(() => {
                    otpInputRef.current?.focus();
                });
            } else {
                setErrorMsg(otpRes.error || t('core_access.err_resend_otp'));
            }
        } finally {
            setBusy(false);
        }
    };

    const handlePasswordResetRequest = async () => {
        const normalizedEmail = email.trim().toLowerCase();
        if (!normalizedEmail) {
            setErrorMsg(t('core_access.err_enter_email_reset'));
            return;
        }
        if (isReservedMinreportDomainEmail(normalizedEmail)) {
            setEmail('');
            setPassword('');
            setErrorMsg(null);
            setInfoMsg(null);
            return;
        }
        if (resetSent) return;
        setErrorMsg(null);
        setInfoMsg(null);
        setBusy(true);
        try {
            const res = await fetch(getApiUrl('/api/auth/access/password-reset'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: normalizedEmail }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                throw new Error(data.error || t('core_access.err_reset_failed'));
            }
            setResetSent(true);
        } catch (err: any) {
            setErrorMsg(err?.message || t('core_access.err_reset_failed'));
        } finally {
            setBusy(false);
        }
    };

    const handleResetToStep1 = async () => {
        if (auth.currentUser) {
            await signOut();
        }
        clearAllInputs();
        setMode('LOGIN');
        setLoginStep(1);
    };

    const handleSubmitApplication = async (e: React.FormEvent) => {
        e.preventDefault();
        setErrorMsg(null);
        setInfoMsg(null);

        const normalizedApplyEmail = applyEmail.trim().toLowerCase();
        if (isReservedMinreportDomainEmail(normalizedApplyEmail)) {
            setApplyEmail('');
            setErrorMsg(null);
            setInfoMsg(null);
            return;
        }
        if (!normalizedApplyEmail || !BASIC_EMAIL_REGEX.test(normalizedApplyEmail)) {
            setErrorMsg(t('core_access.err_invalid_email_format'));
            return;
        }

        if (applySegment === 'B2B') {
            if (!operationalTopology) {
                setErrorMsg(t('core_access.err_topology_required'));
                return;
            }
            const emailPolicy = evaluateCorporateEmailClient(normalizedApplyEmail);
            if (emailPolicy.blocked) {
                setErrorMsg(t('core_access.err_personal_domain_blocked'));
                return;
            }
        }

        if (!acceptPrivacy) {
            setErrorMsg(
                applySegment === 'B2B'
                    ? t('b2b_topology.privacy_and_dpa_required')
                    : t('core_access.err_privacy_required')
            );
            return;
        }

        setBusy(true);
        try {
            const payload =
                applySegment === 'B2B'
                    ? {
                          segment: 'B2B' as const,
                          countryCode: COUNTRY_CODE_CL,
                          businessName: organizationName.trim(),
                          companyTaxId: companyTaxId.trim(),
                          operationalTopology,
                          contactPhone: contactPhone.trim(),
                          fullName: fullName.trim(),
                          email: normalizedApplyEmail,
                          password: applyPassword,
                          acceptPrivacyPolicy: true,
                          acceptDpaArt15Bis: true,
                          dpaVersion: 'DPA-ART15-BIS-LEY21719-2026.1',
                      }
                    : {
                          segment: 'EDU' as const,
                          countryCode: COUNTRY_CODE_CL,
                          institutionName: organizationName.trim(),
                          eduInstitutionId:
                              selectedEduInstitutionId && selectedEduInstitutionId !== 'OTHER'
                                  ? selectedEduInstitutionId
                                  : undefined,
                          eduRole,
                          fullName: fullName.trim(),
                          contactPhone: contactPhone.trim() || undefined,
                          email: normalizedApplyEmail,
                          password: applyPassword,
                          acceptPrivacyPolicy: true,
                      };

            const res = await fetch(getApiUrl('/api/auth/access/apply'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });

            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                throw new Error(data.error || t('core_access.err_apply_failed'));
            }

            clearApplyFields();
            setApplicationReceipt({
                accountId: data.accountId || '',
                segment: applySegment,
            });
            setMode('APPLY_SUCCESS');
        } catch (err: any) {
            setErrorMsg(err?.message || t('core_access.err_apply_processing'));
        } finally {
            setBusy(false);
        }
    };

    const progressPercent = mode === 'APPLY' ? 50 : 100;
    const showProgress = mode === 'APPLY';

    return (
        <div className="min-h-screen bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] flex flex-col items-center justify-center p-fib-21 antialiased select-none font-atkinson relative">
            {/* Cabecera Mínima Superior Derecha */}
            <div className="absolute top-6 right-6 flex items-center gap-fib-8 z-50">
                <LanguageSwitch />
                <ThemeSwitch />
            </div>

            {/* Lienzo Plano Central Zero-Layer */}
            <div
                className={`w-full ${mode === 'APPLY' ? 'max-w-md' : 'max-w-sm'} mx-auto flex flex-col items-center space-y-fib-34`}
            >
                <BrandLogo
                    variant="imagotypeVertical"
                    className="h-28 md:h-32 w-auto object-contain pointer-events-none"
                />

                <div className="w-full space-y-fib-21">
                    {showProgress && (
                        <M3LinearProgress
                            value={progressPercent}
                            ariaLabel={t('core_access.progress_aria')}
                        />
                    )}

                    {/* Alerta ISA-101 #C68346 */}
                    {errorMsg && (
                        <div className="pl-fib-13 py-fib-8 border-l-[3px] border-[#C68346] bg-transparent text-[#0F172A] dark:text-[#F3F4F6] text-data-dense font-mono flex items-start gap-fib-8 rounded-none shadow-none">
                            <span className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0">
                                error
                            </span>
                            <span>{errorMsg}</span>
                        </div>
                    )}

                    {/* Confirmación Técnica #00AEEF */}
                    {infoMsg && (
                        <div className="pl-fib-13 py-fib-8 border-l-[3px] border-[#00AEEF] bg-transparent text-[#0F172A] dark:text-[#F3F4F6] text-data-dense font-mono flex items-start gap-fib-8 rounded-none shadow-none">
                            <span className="material-symbols-outlined text-[18px] text-[#00AEEF] shrink-0">
                                info
                            </span>
                            <span>{infoMsg}</span>
                        </div>
                    )}

                    {/* MODO LOGIN — 3 PASOS: EMAIL -> CLAVE -> CÓDIGO 6 DÍGITOS */}
                    {mode === 'LOGIN' && (
                        <div className="w-full space-y-fib-21">
                            {/* PASO 1: EMAIL */}
                            {loginStep === 1 && (
                                <form
                                    onSubmit={handleStep1Lookup}
                                    className="space-y-fib-21"
                                    autoComplete="off"
                                    spellCheck={false}
                                >
                                    <div className="space-y-fib-8">
                                        <label
                                            htmlFor="mr_access_step1_id"
                                            className="sr-only"
                                        >
                                            {t('core_access.label_email')}
                                        </label>
                                        <div className="relative">
                                            <span
                                                aria-hidden="true"
                                                className="material-symbols-outlined text-[20px] text-[#94A3B8] dark:text-[#5A6072] pointer-events-none select-none absolute left-fib-13 top-1/2 -translate-y-1/2"
                                            >
                                                mail
                                            </span>
                                            <input
                                                ref={emailInputRef}
                                                id="mr_access_step1_id"
                                                name="mr_field_id"
                                                type="text"
                                                inputMode="email"
                                                required
                                                aria-label={t('core_access.label_email')}
                                                value={email}
                                                onChange={(e) => {
                                                    const nextVal = e.target.value;
                                                    if (isReservedMinreportDomainEmail(nextVal)) {
                                                        setEmail('');
                                                        setErrorMsg(null);
                                                        setInfoMsg(null);
                                                        return;
                                                    }
                                                    setEmail(nextVal);
                                                }}
                                                autoComplete="off"
                                                autoCorrect="off"
                                                autoCapitalize="off"
                                                spellCheck={false}
                                                data-lpignore="true"
                                                data-1p-ignore="true"
                                                className="w-full min-h-[52px] pl-11 pr-fib-13 py-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] text-body-main font-mono outline-none rounded-none shadow-none select-text transition-colors"
                                            />
                                        </div>
                                    </div>

                                    <div className="flex justify-center">
                                        <button
                                            type="submit"
                                            disabled={busy}
                                            title={busy ? t('core_access.btn_verifying') : t('core_access.btn_continue_step2')}
                                            aria-label={busy ? t('core_access.btn_verifying') : t('core_access.btn_continue_step2')}
                                            className="min-w-[56px] min-h-[56px] flex items-center justify-center bg-transparent border-0 outline-none p-fib-8 text-[#C68346] hover:opacity-75 cursor-pointer disabled:opacity-40 rounded-none shadow-none transition-opacity"
                                        >
                                            {busy ? (
                                                <M3CircularProgress
                                                    size={22}
                                                    strokeWidth={3}
                                                    ariaLabel={t('core_access.btn_verifying')}
                                                />
                                            ) : (
                                                <span className="material-symbols-outlined text-[28px]">
                                                    login
                                                </span>
                                            )}
                                        </button>
                                    </div>
                                </form>
                            )}

                            {/* PASO 2: CLAVE */}
                            {loginStep === 2 && (
                                <form
                                    onSubmit={handleStep2Password}
                                    className="space-y-fib-21"
                                    autoComplete="off"
                                    spellCheck={false}
                                >
                                    <div className="py-fib-8 text-center">
                                        <span className="block text-body-main font-mono text-[#0F172A] dark:text-[#F3F4F6] truncate select-text">
                                            {email}
                                        </span>
                                    </div>

                                    <div className="space-y-fib-8">
                                        <label
                                            htmlFor="mr_access_step2_cred"
                                            className="sr-only"
                                        >
                                            {t('core_access.label_password')}
                                        </label>
                                        <div className="flex items-center gap-fib-8">
                                            <div
                                                onAnimationEnd={() => setIsShakingPassword(false)}
                                                className={`relative flex-1 ${isShakingPassword ? 'animate-mr-shake-deny' : ''}`}
                                            >
                                                <span
                                                    aria-hidden="true"
                                                    className="material-symbols-outlined text-[20px] text-[#94A3B8] dark:text-[#5A6072] pointer-events-none select-none absolute left-fib-13 top-1/2 -translate-y-1/2"
                                                >
                                                    lock
                                                </span>
                                                <input
                                                    ref={passwordInputRef}
                                                    id="mr_access_step2_cred"
                                                    name="mr_field_cred"
                                                    type={showPassword ? 'text' : 'password'}
                                                    enterKeyHint="go"
                                                    autoFocus
                                                    required
                                                    aria-label={t('core_access.label_password')}
                                                    value={password}
                                                    onChange={(e) => setPassword(e.target.value)}
                                                    autoComplete="new-password"
                                                    autoCorrect="off"
                                                    autoCapitalize="off"
                                                    spellCheck={false}
                                                    data-lpignore="true"
                                                    data-1p-ignore="true"
                                                    className={`w-full min-h-[52px] pl-11 pr-12 py-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border ${
                                                        passwordInvalid
                                                            ? 'border-[#C68346]'
                                                            : 'border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346]'
                                                    } text-[#0F172A] dark:text-[#F3F4F6] text-body-main font-mono outline-none rounded-none shadow-none transition-colors`}
                                                />
                                                <div className="absolute right-0 top-1/2 -translate-y-1/2 flex items-center justify-center min-w-[48px] min-h-[48px]">
                                                    {busy ? (
                                                        <M3CircularProgress
                                                            size={18}
                                                            strokeWidth={3}
                                                            ariaLabel={t('core_access.btn_validating_cred')}
                                                        />
                                                    ) : (
                                                        <button
                                                            type="button"
                                                            onClick={() => setShowPassword((prev) => !prev)}
                                                            title={
                                                                showPassword
                                                                    ? t('core_access.hide_password')
                                                                    : t('core_access.show_password')
                                                            }
                                                            aria-label={
                                                                showPassword
                                                                    ? t('core_access.hide_password')
                                                                    : t('core_access.show_password')
                                                            }
                                                            className="min-w-[48px] min-h-[48px] flex items-center justify-center p-fib-8 bg-transparent border-0 outline-none text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none"
                                                        >
                                                            <span className="material-symbols-outlined text-[20px]">
                                                                {showPassword ? 'visibility_off' : 'visibility'}
                                                            </span>
                                                        </button>
                                                    )}
                                                </div>
                                            </div>

                                            {passwordInvalid && (
                                                <button
                                                    type="button"
                                                    onClick={handlePasswordResetRequest}
                                                    disabled={busy || resetSent}
                                                    title={
                                                        resetSent
                                                            ? t('core_access.info_reset_sent')
                                                            : t('core_access.btn_reset_password')
                                                    }
                                                    aria-label={
                                                        resetSent
                                                            ? t('core_access.info_reset_sent')
                                                            : t('core_access.btn_reset_password')
                                                    }
                                                    className={`min-w-[48px] min-h-[48px] flex items-center justify-center bg-transparent border-0 outline-none p-fib-8 ${
                                                        resetSent
                                                            ? 'text-[#00AEEF] cursor-default'
                                                            : 'text-[#C68346] hover:opacity-75 cursor-pointer'
                                                    } disabled:opacity-75 rounded-none shadow-none transition-opacity shrink-0`}
                                                >
                                                    <span className="material-symbols-outlined text-[22px]">
                                                        {resetSent ? 'mark_email_read' : 'lock_reset'}
                                                    </span>
                                                </button>
                                            )}
                                        </div>
                                    </div>

                                    <button
                                        type="submit"
                                        disabled={busy}
                                        className="sr-only"
                                    >
                                        {t('core_access.btn_validate_send_otp')}
                                    </button>

                                    <div className="flex justify-center pt-fib-8">
                                        <button
                                            type="button"
                                            onClick={handleResetToStep1}
                                            disabled={busy}
                                            title={t('core_access.btn_cancel_session')}
                                            aria-label={t('core_access.btn_cancel_session')}
                                            className="min-w-[48px] min-h-[48px] flex items-center justify-center bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#C68346] transition-colors cursor-pointer disabled:opacity-40 rounded-none shadow-none"
                                        >
                                            <span className="material-symbols-outlined text-[22px]">
                                                close
                                            </span>
                                        </button>
                                    </div>
                                </form>
                            )}

                            {/* PASO 3: CÓDIGO 6 DÍGITOS */}
                            {loginStep === 3 && (
                                <form
                                    onSubmit={handleStep3VerifyOtp}
                                    className="space-y-fib-21"
                                    autoComplete="off"
                                    spellCheck={false}
                                >
                                    <div className="py-fib-8 text-center">
                                        <span className="block text-body-main font-mono text-[#0F172A] dark:text-[#F3F4F6] truncate select-text">
                                            {email || user?.email || maskedEmail}
                                        </span>
                                    </div>

                                    <div className="space-y-fib-8">
                                        <label
                                            htmlFor="mr_access_step3_otp"
                                            className="sr-only"
                                        >
                                            {t('core_access.label_otp_6')}
                                        </label>
                                        <div className="flex items-center gap-fib-8">
                                            <div
                                                onAnimationEnd={() => setIsShakingOtp(false)}
                                                className={`relative flex-1 ${isShakingOtp ? 'animate-mr-shake-deny' : ''}`}
                                            >
                                                <span
                                                    aria-hidden="true"
                                                    className="material-symbols-outlined text-[20px] text-[#94A3B8] dark:text-[#5A6072] pointer-events-none select-none absolute left-fib-13 top-1/2 -translate-y-1/2"
                                                >
                                                    pin
                                                </span>
                                                <input
                                                    ref={otpInputRef}
                                                    id="mr_access_step3_otp"
                                                    name="mr_field_otp"
                                                    type="text"
                                                    inputMode="numeric"
                                                    enterKeyHint="go"
                                                    maxLength={6}
                                                    autoFocus
                                                    required
                                                    disabled={busy || otpRemainingSec === 0}
                                                    aria-label={t('core_access.label_otp_6')}
                                                    value={otpCode}
                                                    onChange={(e) => {
                                                        const nextCode = e.target.value.replace(/\D/g, '').slice(0, 6);
                                                        setOtpCode(nextCode);
                                                        if (nextCode.length === 6 && otpRemainingSec > 0) {
                                                            void verifyOtpCode(nextCode);
                                                        }
                                                    }}
                                                    onPaste={(e) => {
                                                        const pasted = e.clipboardData
                                                            .getData('text')
                                                            .replace(/\D/g, '')
                                                            .slice(0, 6);
                                                        if (pasted) {
                                                            e.preventDefault();
                                                            setOtpCode(pasted);
                                                            if (pasted.length === 6 && otpRemainingSec > 0) {
                                                                void verifyOtpCode(pasted);
                                                            }
                                                        }
                                                    }}
                                                    autoComplete="off"
                                                    autoCorrect="off"
                                                    autoCapitalize="off"
                                                    spellCheck={false}
                                                    data-lpignore="true"
                                                    data-1p-ignore="true"
                                                    className={`w-full min-h-[56px] pl-11 pr-11 py-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border ${
                                                        otpInvalid
                                                            ? 'border-[#C68346]'
                                                            : 'border-[#E2E8F0] dark:border-[#12151C] focus:border-[#00AEEF]'
                                                    } text-[#0F172A] dark:text-[#F3F4F6] text-h1-header font-mono tabular-nums tracking-[0.35em] text-center outline-none rounded-none shadow-none select-text transition-colors disabled:opacity-50`}
                                                />
                                                {busy && (
                                                    <div className="absolute right-0 top-1/2 -translate-y-1/2 flex items-center justify-center min-w-[48px] min-h-[48px]">
                                                        <M3CircularProgress
                                                            size={18}
                                                            strokeWidth={3}
                                                            ariaLabel={t('core_access.btn_verifying_code')}
                                                        />
                                                    </div>
                                                )}
                                            </div>

                                            <div className="min-w-[48px] min-h-[48px] shrink-0 flex items-center justify-center">
                                                {otpRemainingSec > 0 ? (
                                                    <span
                                                        className={`font-mono tabular-nums text-data-dense ${
                                                            otpRemainingSec <= 30
                                                                ? 'text-[#C68346]'
                                                                : 'text-[#475569] dark:text-[#8A93A6]'
                                                        }`}
                                                    >
                                                        {otpRemainingSec}s
                                                    </span>
                                                ) : (
                                                    <button
                                                        type="button"
                                                        onClick={handleResendOtp}
                                                        disabled={busy}
                                                        title={t('core_access.btn_resend_code')}
                                                        aria-label={t('core_access.btn_resend_code')}
                                                        className="min-w-[48px] min-h-[48px] flex items-center justify-center bg-transparent border-0 outline-none p-fib-8 text-[#C68346] hover:opacity-75 cursor-pointer disabled:opacity-40 rounded-none shadow-none transition-opacity"
                                                    >
                                                        <span className="material-symbols-outlined text-[22px]">
                                                            refresh
                                                        </span>
                                                    </button>
                                                )}
                                            </div>
                                        </div>
                                    </div>

                                    <button
                                        type="submit"
                                        disabled={busy || otpCode.length !== 6 || otpRemainingSec === 0}
                                        className="sr-only"
                                    >
                                        {t('core_access.btn_verify_enter')}
                                    </button>

                                    <div className="flex justify-center pt-fib-8">
                                        <button
                                            type="button"
                                            onClick={handleResetToStep1}
                                            disabled={busy}
                                            title={t('core_access.btn_cancel_session')}
                                            aria-label={t('core_access.btn_cancel_session')}
                                            className="min-w-[48px] min-h-[48px] flex items-center justify-center bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#C68346] transition-colors cursor-pointer disabled:opacity-40 rounded-none shadow-none"
                                        >
                                            <span className="material-symbols-outlined text-[22px]">
                                                close
                                            </span>
                                        </button>
                                    </div>
                                </form>
                            )}
                        </div>
                    )}

                    {/* MODO ALTA CUENTA B2B CHILE / EDU (`PENDING_APPROVAL`) */}
                    {mode === 'APPLY' && (
                        <form
                            onSubmit={handleSubmitApplication}
                            className="space-y-fib-13 rounded-none shadow-none"
                            autoComplete="off"
                            spellCheck={false}
                        >
                            {/* Cabecera solo lectura con email consultado, indicador CL y retorno limpio */}
                            <div className="flex items-center justify-between gap-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-8">
                                <button
                                    type="button"
                                    onClick={handleResetToStep1}
                                    title={t('core_access.edit_email_title')}
                                    aria-label={t('core_access.edit_email_title')}
                                    className="min-w-[48px] min-h-[48px] flex items-center justify-center bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none shrink-0"
                                >
                                    <span className="material-symbols-outlined text-[20px]">
                                        arrow_back
                                    </span>
                                </button>

                                {emailLockedFromLookup && applyEmail && (
                                    <span className="text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6] truncate select-text flex-1">
                                        {applyEmail}
                                    </span>
                                )}

                                <span className="text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6] shrink-0">
                                    {applySegment === 'EDU'
                                        ? `${t('core_access.segment_edu')} · ${COUNTRY_CODE_CL}`
                                        : t('core_access.label_country_cl')}
                                </span>
                            </div>

                            {/* Selector Segmento solo si se ingresó directamente por URL (?mode=apply) sin lookup */}
                            {!emailLockedFromLookup && (
                                <div className="space-y-fib-13">
                                    <div className="grid grid-cols-2 gap-fib-8">
                                        <button
                                            type="button"
                                            onClick={() => setApplySegment('B2B')}
                                            className={`min-h-[48px] py-fib-8 px-fib-13 text-microcopy font-mono uppercase font-bold border cursor-pointer rounded-none shadow-none transition-colors ${
                                                applySegment === 'B2B'
                                                    ? 'bg-[#C68346] text-[#000000] border-[#C68346]'
                                                    : 'bg-transparent text-[#475569] dark:text-[#8A93A6] border-[#E2E8F0] dark:border-[#12151C]'
                                            }`}
                                        >
                                            {t('core_access.segment_b2b')}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setApplySegment('EDU')}
                                            className={`min-h-[48px] py-fib-8 px-fib-13 text-microcopy font-mono uppercase font-bold border cursor-pointer rounded-none shadow-none transition-colors ${
                                                applySegment === 'EDU'
                                                    ? 'bg-[#00AEEF] text-[#000000] border-[#00AEEF]'
                                                    : 'bg-transparent text-[#475569] dark:text-[#8A93A6] border-[#E2E8F0] dark:border-[#12151C]'
                                            }`}
                                        >
                                            {t('core_access.segment_edu')}
                                        </button>
                                    </div>

                                    <div className="space-y-fib-8">
                                        <label
                                            htmlFor="mr_apply_email_input"
                                            className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                                        >
                                            {t('core_access.label_email')}
                                        </label>
                                        <input
                                            id="mr_apply_email_input"
                                            name="mr_apply_mail"
                                            type="text"
                                            inputMode="email"
                                            required
                                            value={applyEmail}
                                            onChange={(e) => {
                                                const nextVal = e.target.value;
                                                if (isReservedMinreportDomainEmail(nextVal)) {
                                                    setApplyEmail('');
                                                    setErrorMsg(null);
                                                    setInfoMsg(null);
                                                    return;
                                                }
                                                setApplyEmail(nextVal);
                                            }}
                                            autoComplete="off"
                                            autoCorrect="off"
                                            autoCapitalize="off"
                                            spellCheck={false}
                                            data-lpignore="true"
                                            data-1p-ignore="true"
                                            className="w-full min-h-[48px] px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none select-text"
                                        />
                                        {applySegment === 'B2B' &&
                                            applyEmail.includes('@') &&
                                            evaluateCorporateEmailClient(applyEmail).blocked && (
                                                <p className="font-mono text-microcopy text-[#C68346]">
                                                    {t('core_access.err_personal_domain_blocked')}
                                                </p>
                                            )}
                                    </div>
                                </div>
                            )}

                            {/* Selector Institución Acreditada (solo EDU) */}
                            {applySegment === 'EDU' && (
                                <div className="space-y-fib-8">
                                    <label
                                        htmlFor="mr_apply_edu_inst"
                                        className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                                    >
                                        {t('core_access.edu_institution_label')}
                                    </label>
                                    <select
                                        id="mr_apply_edu_inst"
                                        name="mr_apply_edu_inst"
                                        value={selectedEduInstitutionId}
                                        onChange={(e) => {
                                            const nextId = e.target.value;
                                            setSelectedEduInstitutionId(nextId);
                                            if (!nextId || nextId === 'OTHER') {
                                                setOrganizationName('');
                                                return;
                                            }
                                            const match = eduInstitutions.find(
                                                (inst) => inst.id === nextId
                                            );
                                            if (match) {
                                                setOrganizationName(match.name);
                                            }
                                        }}
                                        className="w-full min-h-[48px] px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#00AEEF] text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none"
                                    >
                                        <option value="" />
                                        {eduInstitutions.map((inst) => (
                                            <option key={inst.id} value={inst.id}>
                                                {inst.name} ({inst.countryCode})
                                            </option>
                                        ))}
                                        <option value="OTHER">
                                            {t('core_access.edu_other_institution')}
                                        </option>
                                    </select>

                                    {selectedEduInstitution?.eduInstitutionLogo?.downloadUrl && (
                                        <div className="flex items-center gap-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                            <SecureImage
                                                src={
                                                    selectedEduInstitution.eduInstitutionLogo.downloadUrl.startsWith(
                                                        '/api/'
                                                    )
                                                        ? getApiUrl(
                                                              selectedEduInstitution
                                                                  .eduInstitutionLogo.downloadUrl
                                                          )
                                                        : selectedEduInstitution.eduInstitutionLogo
                                                              .downloadUrl
                                                }
                                                alt={selectedEduInstitution.name}
                                                className="h-8 max-w-[140px] object-contain"
                                            />
                                            <span className="text-microcopy font-mono uppercase text-[#00AEEF]">
                                                {selectedEduInstitution.name}
                                            </span>
                                        </div>
                                    )}

                                    <p className="text-microcopy font-mono tabular-nums text-[#00AEEF]">
                                        {t('core_access.edu_sandbox_limit', {
                                            max: selectedEduInstitution?.defaultMaxProjects ?? 3,
                                        })}
                                    </p>
                                </div>
                            )}

                            {/* Razón Social / Institución */}
                            <div className="space-y-fib-8">
                                <label
                                    htmlFor="mr_apply_org_input"
                                    className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                                >
                                    {applySegment === 'B2B'
                                        ? t('core_access.label_org_b2b')
                                        : t('core_access.label_org_edu')}
                                </label>
                                <input
                                    id="mr_apply_org_input"
                                    name="mr_apply_org"
                                    type="text"
                                    required
                                    value={organizationName}
                                    onChange={(e) => setOrganizationName(e.target.value)}
                                    autoComplete="off"
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    spellCheck={false}
                                    data-lpignore="true"
                                    data-1p-ignore="true"
                                    className="w-full min-h-[48px] px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none select-text"
                                />
                            </div>

                            {applySegment === 'B2B' ? (
                                <>
                                    {/* RUT Empresa + Teléfono +56 */}
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                                        <div className="space-y-fib-8">
                                            <label
                                                htmlFor="mr_apply_tax_input"
                                                className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                                            >
                                                {t('core_access.label_rut_cl')}
                                            </label>
                                            <input
                                                id="mr_apply_tax_input"
                                                name="mr_apply_tax"
                                                type="text"
                                                required
                                                value={companyTaxId}
                                                onChange={(e) => setCompanyTaxId(e.target.value)}
                                                autoComplete="off"
                                                autoCorrect="off"
                                                autoCapitalize="off"
                                                spellCheck={false}
                                                data-lpignore="true"
                                                data-1p-ignore="true"
                                                className="w-full min-h-[48px] px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] text-data-dense font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none select-text"
                                            />
                                        </div>
                                        <div className="space-y-fib-8">
                                            <label
                                                htmlFor="mr_apply_tel_input"
                                                className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                                            >
                                                {t('core_access.label_phone_cl')}
                                            </label>
                                            <input
                                                id="mr_apply_tel_input"
                                                name="mr_apply_tel"
                                                type="tel"
                                                required
                                                value={contactPhone}
                                                onChange={(e) => setContactPhone(e.target.value)}
                                                autoComplete="off"
                                                autoCorrect="off"
                                                autoCapitalize="off"
                                                spellCheck={false}
                                                data-lpignore="true"
                                                data-1p-ignore="true"
                                                className="w-full min-h-[48px] px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] text-data-dense font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none select-text"
                                            />
                                        </div>
                                    </div>

                                    {/* Selector Binario Explícito Obligatorio: 1 FAENA | >1 FAENA (sin pre-selección) */}
                                    <div className="space-y-fib-8">
                                        <span className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                                            {t('core_access.topology_label')}
                                        </span>
                                        <div className="grid grid-cols-2 gap-fib-8">
                                            <button
                                                type="button"
                                                aria-pressed={
                                                    operationalTopology === 'SINGLE_SITE_INTEGRATED'
                                                }
                                                onClick={() => {
                                                    setOperationalTopology('SINGLE_SITE_INTEGRATED');
                                                    setErrorMsg(null);
                                                }}
                                                className={`min-h-[48px] py-fib-8 px-fib-13 text-microcopy font-mono uppercase font-bold border cursor-pointer rounded-none shadow-none transition-colors ${
                                                    operationalTopology === 'SINGLE_SITE_INTEGRATED'
                                                        ? 'bg-[#C68346] text-[#000000] border-[#C68346]'
                                                        : 'bg-transparent text-[#475569] dark:text-[#8A93A6] border-[#E2E8F0] dark:border-[#12151C] hover:border-[#0F172A] dark:hover:border-[#F3F4F6]'
                                                }`}
                                            >
                                                {t('core_access.topology_single')}
                                            </button>
                                            <button
                                                type="button"
                                                aria-pressed={
                                                    operationalTopology === 'MULTI_SITE_SEGREGATED'
                                                }
                                                onClick={() => {
                                                    setOperationalTopology('MULTI_SITE_SEGREGATED');
                                                    setErrorMsg(null);
                                                }}
                                                className={`min-h-[48px] py-fib-8 px-fib-13 text-microcopy font-mono uppercase font-bold border cursor-pointer rounded-none shadow-none transition-colors ${
                                                    operationalTopology === 'MULTI_SITE_SEGREGATED'
                                                        ? 'bg-[#C68346] text-[#000000] border-[#C68346]'
                                                        : 'bg-transparent text-[#475569] dark:text-[#8A93A6] border-[#E2E8F0] dark:border-[#12151C] hover:border-[#0F172A] dark:hover:border-[#F3F4F6]'
                                                }`}
                                            >
                                                {t('core_access.topology_multi')}
                                            </button>
                                        </div>
                                    </div>
                                </>
                            ) : (
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                                    <div className="space-y-fib-8">
                                        <label
                                            htmlFor="mr_apply_edu_role"
                                            className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                                        >
                                            {t('core_access.edu_role_label')}
                                        </label>
                                        <select
                                            id="mr_apply_edu_role"
                                            name="mr_apply_edu_role"
                                            value={eduRole}
                                            onChange={(e) =>
                                                setEduRole(
                                                    e.target.value as 'STUDENT' | 'PROFESSOR'
                                                )
                                            }
                                            className="w-full min-h-[48px] px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#00AEEF] text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none"
                                        >
                                            <option value="STUDENT">
                                                {t('core_access.edu_role_student')}
                                            </option>
                                            <option value="PROFESSOR">
                                                {t('core_access.edu_role_professor')}
                                            </option>
                                        </select>
                                    </div>
                                    <div className="space-y-fib-8">
                                        <label
                                            htmlFor="mr_apply_tel_edu"
                                            className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                                        >
                                            {t('core_access.phone_label_edu')}
                                        </label>
                                        <input
                                            id="mr_apply_tel_edu"
                                            name="mr_apply_tel_edu"
                                            type="tel"
                                            value={contactPhone}
                                            onChange={(e) => setContactPhone(e.target.value)}
                                            autoComplete="off"
                                            autoCorrect="off"
                                            autoCapitalize="off"
                                            spellCheck={false}
                                            data-lpignore="true"
                                            data-1p-ignore="true"
                                            className="w-full min-h-[48px] px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] text-data-dense font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none select-text"
                                        />
                                    </div>
                                </div>
                            )}

                            {/* Nombre Titular + Clave */}
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                                <div className="space-y-fib-8">
                                    <label
                                        htmlFor="mr_apply_holder_input"
                                        className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                                    >
                                        {t('core_access.label_full_name')}
                                    </label>
                                    <input
                                        id="mr_apply_holder_input"
                                        name="mr_apply_holder"
                                        type="text"
                                        required
                                        value={fullName}
                                        onChange={(e) => setFullName(e.target.value)}
                                        autoComplete="off"
                                        autoCorrect="off"
                                        autoCapitalize="off"
                                        spellCheck={false}
                                        data-lpignore="true"
                                        data-1p-ignore="true"
                                        className="w-full min-h-[48px] px-fib-13 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none select-text"
                                    />
                                </div>
                                <div className="space-y-fib-8">
                                    <label
                                        htmlFor="mr_apply_cred_input"
                                        className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]"
                                    >
                                        {t('core_access.label_apply_password')}
                                    </label>
                                    <div className="relative">
                                        <input
                                            id="mr_apply_cred_input"
                                            name="mr_apply_cred"
                                            type={showApplyPassword ? 'text' : 'password'}
                                            required
                                            minLength={8}
                                            value={applyPassword}
                                            onChange={(e) => setApplyPassword(e.target.value)}
                                            autoComplete="new-password"
                                            autoCorrect="off"
                                            autoCapitalize="off"
                                            spellCheck={false}
                                            data-lpignore="true"
                                            data-1p-ignore="true"
                                            className="w-full min-h-[48px] pl-fib-13 pr-12 py-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6] outline-none rounded-none shadow-none"
                                        />
                                        <button
                                            type="button"
                                            onClick={() => setShowApplyPassword((prev) => !prev)}
                                            title={
                                                showApplyPassword
                                                    ? t('core_access.hide_password')
                                                    : t('core_access.show_password')
                                            }
                                            aria-label={
                                                showApplyPassword
                                                    ? t('core_access.hide_password')
                                                    : t('core_access.show_password')
                                            }
                                            className="min-w-[48px] min-h-[48px] flex items-center justify-center absolute right-0 top-1/2 -translate-y-1/2 p-fib-8 bg-transparent border-0 outline-none text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none"
                                        >
                                            <span className="material-symbols-outlined text-[20px]">
                                                {showApplyPassword ? 'visibility_off' : 'visibility'}
                                            </span>
                                        </button>
                                    </div>
                                </div>
                            </div>

                            {/* Consentimiento DPA Art. 15 bis Ley N° 21.719 */}
                            <div className="flex items-start gap-fib-13 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                                <M3Switch
                                    id="mr_apply_dpa_switch"
                                    checked={acceptPrivacy}
                                    onChange={setAcceptPrivacy}
                                    aria-label={
                                        applySegment === 'B2B'
                                            ? t('b2b_topology.privacy_and_dpa_consent')
                                            : t('core_access.privacy_consent')
                                    }
                                />
                                <label
                                    htmlFor="mr_apply_dpa_switch"
                                    className="text-microcopy font-mono text-[#475569] dark:text-[#8A93A6] leading-relaxed cursor-pointer"
                                >
                                    {applySegment === 'B2B'
                                        ? t('b2b_topology.privacy_and_dpa_consent')
                                        : t('core_access.privacy_consent')}
                                </label>
                            </div>

                            <button
                                type="submit"
                                disabled={busy}
                                className="w-full min-h-[52px] py-fib-13 px-fib-21 bg-[#C68346] hover:opacity-90 text-[#000000] text-microcopy font-mono font-bold uppercase tracking-wider flex items-center justify-center border-0 cursor-pointer disabled:opacity-50 rounded-none shadow-none transition-opacity"
                            >
                                {busy ? (
                                    <M3CircularProgress
                                        size={18}
                                        strokeWidth={3}
                                        ariaLabel={t('core_access.btn_submitting_apply')}
                                    />
                                ) : (
                                    <span>{t('core_access.btn_submit_apply')}</span>
                                )}
                            </button>
                        </form>
                    )}

                    {/* COMPROBANTE TÉCNICO PURO CLAVE-VALOR (`PENDING_APPROVAL`, CERO PROSA) */}
                    {mode === 'APPLY_SUCCESS' && applicationReceipt && (
                        <div className="space-y-fib-21 rounded-none shadow-none">
                            <div className="flex items-center gap-fib-8 text-[#00AEEF] pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                <span className="material-symbols-outlined text-[22px]">
                                    verified
                                </span>
                                <h2 className="text-h2-section font-mono uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                    {t('core_access.apply_success_title')}
                                </h2>
                            </div>

                            <dl className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] font-mono text-data-dense tabular-nums">
                                <div className="py-fib-13 flex items-center justify-between gap-fib-8">
                                    <dt className="text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                        {t('core_access.receipt_id')}
                                    </dt>
                                    <dd className="flex items-center gap-fib-8 select-text text-[#0F172A] dark:text-[#F3F4F6]">
                                        <span>
                                            {applicationReceipt.accountId ||
                                                t('core_access.pending_assignment')}
                                        </span>
                                        {applicationReceipt.accountId && (
                                            <CopyButton
                                                value={applicationReceipt.accountId}
                                                title={t('core_access.copy_request_id')}
                                            />
                                        )}
                                    </dd>
                                </div>
                                <div className="py-fib-13 flex items-center justify-between gap-fib-8">
                                    <dt className="text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                        {t('core_access.receipt_type')}
                                    </dt>
                                    <dd className="text-[#0F172A] dark:text-[#F3F4F6]">
                                        {applicationReceipt.segment === 'EDU'
                                            ? t('core_access.segment_label_edu')
                                            : t('core_access.segment_label_b2b')}
                                    </dd>
                                </div>
                                <div className="py-fib-13 flex items-center justify-between gap-fib-8">
                                    <dt className="text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                        {t('core_access.receipt_status')}
                                    </dt>
                                    <dd className="text-[#C68346]">
                                        {t('core_access.status_pending_approval')}
                                    </dd>
                                </div>
                            </dl>

                            <button
                                type="button"
                                onClick={handleResetToStep1}
                                className="w-full min-h-[48px] py-fib-13 px-fib-21 bg-transparent border border-[#E2E8F0] dark:border-[#12151C] hover:border-[#C68346] text-microcopy font-mono uppercase text-[#0F172A] dark:text-[#F3F4F6] cursor-pointer rounded-none shadow-none transition-colors"
                            >
                                {t('core_access.btn_back_to_login')}
                            </button>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

export default AccessPage;
