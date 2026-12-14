import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MiningAICopilot } from '../components/ai/MiningAICopilot';
import { Link, Outlet, NavLink, useLocation } from 'react-router-dom';
import BrandLogo from '../components/BrandLogo';
import SecureImage from '../components/common/SecureImage';
import { LanguageSwitch } from '../components/LanguageSwitch';
import { ThemeSwitch } from '../components/ThemeSwitch';
import { useAuth } from '../context/AuthContext';
import { useMinReportSession } from '../context/MinReportSessionContext';
import { CORE_MODULES } from '../core/modules/module-registry';
import { getApiUrl } from '../utils/network';

const ClientLayout = () => {
    const { t } = useTranslation();
    const location = useLocation();
    const isFullBleedModule =
        location.pathname.startsWith('/opermaq') ||
        location.pathname.startsWith('/acopios') ||
        location.pathname.startsWith('/stockpile') ||
        location.pathname.startsWith('/geolapp') ||
        location.pathname.startsWith('/abastecimiento') ||
        location.pathname.startsWith('/supply');
    const [activeFloatingPanel, setActiveFloatingPanel] = useState<'none' | 'copilot'>('none');
    const { signOut: signOutContext, profile, currentAccount } = useAuth();
    const { session, hasModuleAccess } = useMinReportSession();

    const membership = profile?.memberships?.find((m: any) => m.accountId === currentAccount?.id);
    const isSubscriptionAdmin =
        membership?.role === 'SUBSCRIPTION_ADMIN' || membership?.role === 'BILLING_ONLY';
    const isEduSandbox = Boolean(session?.isEduSandbox || session?.accountTier === 5);

    const effectiveRole = session?.role || membership?.role;
    const operationalTopology = session?.operationalTopology || 'SINGLE_SITE_INTEGRATED';
    const b2bScope = session?.b2bScope;
    const isSegregatedMultiSite = operationalTopology === 'MULTI_SITE_SEGREGATED';
    const isSingleSiteIntegrated = !isSegregatedMultiSite;

    const isOpsManager =
        b2bScope === 'OPERATIONS_MANAGER' ||
        b2bScope === 'SITE_AUDITOR' ||
        (!b2bScope && !isSubscriptionAdmin && effectiveRole === 'OPERATOR');

    const isAdminOrOwner =
        !isSubscriptionAdmin &&
        Boolean(
            session?.isDevRoot ||
                session?.isSuperAdmin ||
                (!isOpsManager &&
                    (effectiveRole === 'OWNER' || effectiveRole === 'ADMIN'))
        );

    const isIntegratedDualHolder = Boolean(
        !isEduSandbox && isSingleSiteIntegrated && isAdminOrOwner
    );

    const activeB2BMode: 'ADMIN' | 'OPERATIONS' = isEduSandbox
        ? 'OPERATIONS'
        : isOpsManager
          ? 'OPERATIONS'
          : isIntegratedDualHolder && location.pathname.startsWith('/operacion')
            ? 'OPERATIONS'
            : 'ADMIN';

    const showOperationsNav = !isEduSandbox && !isSubscriptionAdmin && activeB2BMode === 'OPERATIONS';
    const showAdminNav =
        !isEduSandbox &&
        isAdminOrOwner &&
        activeB2BMode === 'ADMIN';
    const showBillingLinks =
        !isEduSandbox &&
        (showAdminNav || isSubscriptionAdmin);

    const companyLabel =
        currentAccount?.name ||
        (currentAccount as any)?.companyName ||
        session?.tenantName ||
        '';

    const navLinkClasses = ({ isActive }: { isActive: boolean }) =>
        `group relative min-w-[48px] min-h-[48px] w-12 h-12 flex items-center justify-center rounded-none shadow-none bg-transparent border-y-0 border-r-0 border-l-2 transition-colors mb-fib-8 cursor-pointer ${
            isActive
                ? 'border-l-[#C68346] text-[#C68346]'
                : 'border-l-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
        }`;

    return (
        <div className="flex flex-col h-screen bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] transition-colors select-none">
            {/* 1. BARRA SUPERIOR (HEADER ZERO-LAYER) */}
            <header className="h-16 bg-[#F8FAFC] dark:bg-[#07090D] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between px-fib-21 sticky top-0 z-50">
                <div className="flex items-center gap-fib-21 min-w-0">
                    <BrandLogo variant="logotype" className="h-7 w-auto object-contain shrink-0" />
                    {session?.coBrandingLogoUrl && (
                        <>
                            <div className="w-[1px] h-6 bg-[#E2E8F0] dark:bg-[#12151C] shrink-0" />
                            <SecureImage
                                src={
                                    session.coBrandingLogoUrl.startsWith('/api/')
                                        ? getApiUrl(session.coBrandingLogoUrl)
                                        : session.coBrandingLogoUrl
                                }
                                alt={
                                    session.coBrandingName ||
                                    session.tenantName ||
                                    t('core_shell.institutional_logo_alt', 'Logo institucional')
                                }
                                className="h-7 max-w-[140px] object-contain shrink-0"
                            />
                        </>
                    )}
                    {isEduSandbox && (
                        <span className="px-fib-13 py-fib-8 border border-[#00AEEF]/40 text-[#00AEEF] text-microcopy font-mono tabular-nums uppercase tracking-wider truncate">
                            {t('core_shell.edu_sandbox_banner', {
                                count: session?.maxProjects ?? 3,
                                defaultValue: `ENTORNO ACADÉMICO SANDBOX (EDU) · MÁX. ${session?.maxProjects ?? 3} PROYECTOS`,
                            })}
                        </span>
                    )}
                </div>

                <div className="flex items-center gap-fib-13 shrink-0">
                    {companyLabel && (
                        <span className="hidden md:inline-block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6] truncate max-w-[220px]">
                            {companyLabel}
                        </span>
                    )}

                    {!isEduSandbox && isIntegratedDualHolder && (
                        <div className="flex items-center border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000]">
                            <Link
                                to="/b2b/faenas"
                                className={`min-h-[36px] px-fib-13 inline-flex items-center font-mono text-microcopy uppercase transition-colors ${
                                    activeB2BMode === 'ADMIN'
                                        ? 'bg-[#C68346] text-[#000000] font-bold'
                                        : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                }`}
                            >
                                {t('core_shell.profile_admin_badge', 'ADMIN')}
                            </Link>
                            <Link
                                to="/operacion/faenas"
                                className={`min-h-[36px] px-fib-13 inline-flex items-center font-mono text-microcopy uppercase transition-colors border-l border-[#E2E8F0] dark:border-[#12151C] ${
                                    activeB2BMode === 'OPERATIONS'
                                        ? 'bg-[#C68346] text-[#000000] font-bold'
                                        : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                }`}
                            >
                                {t('core_shell.profile_ops_badge', 'OPERACIONES')}
                            </Link>
                        </div>
                    )}

                    {!isEduSandbox && !isIntegratedDualHolder && (
                        <span className="px-fib-8 py-fib-8 border border-[#E2E8F0] dark:border-[#12151C] font-mono text-microcopy uppercase text-[#C68346]">
                            {activeB2BMode === 'OPERATIONS'
                                ? t('core_shell.profile_ops_badge', 'OPERACIONES')
                                : t('core_shell.profile_admin_badge', 'ADMIN')}
                        </span>
                    )}

                    <LanguageSwitch />
                    <ThemeSwitch />
                </div>
            </header>

            {/* 2. SECCION INFERIOR (Sidebar + Escritorio) */}
            <div className="flex flex-1 overflow-hidden relative">
                <aside className="w-20 bg-[#F8FAFC] dark:bg-[#07090D] border-r border-[#E2E8F0] dark:border-[#12151C] flex flex-col items-center py-fib-21 z-30 relative transition-colors">
                    <div className="mb-fib-21">
                        <BrandLogo variant="isotype" className="h-10 w-10 object-contain" />
                    </div>

                    <nav
                        aria-label={t('core_shell.primary_nav_aria', 'Navegación principal')}
                        className="flex-1 flex flex-col gap-fib-8"
                    >
                        {isEduSandbox && (
                            <>
                                <NavLink
                                    to="/dashboard"
                                    className={navLinkClasses}
                                    title={t('core_shell.nav_dashboard', 'Panel Principal')}
                                >
                                    <span className="material-symbols-outlined text-2xl">dashboard</span>
                                    <span className="sr-only">{t('core_shell.nav_dashboard', 'Panel Principal')}</span>
                                </NavLink>
                                {CORE_MODULES.filter((mod) => hasModuleAccess(mod.id)).map((mod) => (
                                    <Fragment key={mod.id}>
                                        <div className="w-8 h-[1px] bg-[#CBD5E1] dark:bg-[#5A6072]/50 my-fib-8 mx-auto shrink-0" />
                                        {mod.clientNavItems.map((navItem) => {
                                            const navLabel = t(navItem.titleKey, navItem.title);
                                            return (
                                                <NavLink
                                                    key={navItem.to}
                                                    to={navItem.to}
                                                    end={navItem.end}
                                                    onClick={
                                                        navItem.resetEvent
                                                            ? () => window.dispatchEvent(new CustomEvent(navItem.resetEvent!))
                                                            : undefined
                                                    }
                                                    className={navLinkClasses}
                                                    title={navLabel}
                                                >
                                                    <span className="material-symbols-outlined text-2xl">{navItem.icon}</span>
                                                    <span className="sr-only">{navLabel}</span>
                                                </NavLink>
                                            );
                                        })}
                                    </Fragment>
                                ))}
                            </>
                        )}

                        {showOperationsNav && (
                            <>
                                <NavLink
                                    to="/operacion/faenas"
                                    className={navLinkClasses}
                                    title={t('core_shell.nav_operacion_faenas', 'Faenas Asignadas')}
                                >
                                    <span className="material-symbols-outlined text-2xl">terrain</span>
                                    <span className="sr-only">{t('core_shell.nav_operacion_faenas', 'Faenas Asignadas')}</span>
                                </NavLink>
                                <NavLink
                                    to="/operacion/equipo"
                                    className={navLinkClasses}
                                    title={t('core_shell.nav_operacion_equipo', 'Equipo Terreno')}
                                >
                                    <span className="material-symbols-outlined text-2xl">groups</span>
                                    <span className="sr-only">{t('core_shell.nav_operacion_equipo', 'Equipo Terreno')}</span>
                                </NavLink>
                            </>
                        )}

                        {showAdminNav && (
                            <>
                                <NavLink
                                    to="/b2b/faenas"
                                    className={navLinkClasses}
                                    title={t('core_shell.nav_faenas', 'Proyectos y Faenas Mineras')}
                                >
                                    <span className="material-symbols-outlined text-2xl">terrain</span>
                                    <span className="sr-only">{t('core_shell.nav_faenas', 'Proyectos y Faenas Mineras')}</span>
                                </NavLink>
                                <NavLink
                                    to="/b2b/equipo"
                                    className={navLinkClasses}
                                    title={t('core_shell.nav_team', 'Equipo y Accesos')}
                                >
                                    <span className="material-symbols-outlined text-2xl">groups</span>
                                    <span className="sr-only">{t('core_shell.nav_team', 'Equipo y Accesos')}</span>
                                </NavLink>
                            </>
                        )}

                        {showBillingLinks && (
                            <>
                                <div className="w-8 h-[1px] bg-[#CBD5E1] dark:bg-[#5A6072]/50 my-fib-8 mx-auto shrink-0" />
                                <NavLink
                                    to="/b2b/empresa"
                                    className={navLinkClasses}
                                    title={t('core_shell.nav_company', 'Datos de la Empresa')}
                                >
                                    <span className="material-symbols-outlined text-2xl">business</span>
                                    <span className="sr-only">{t('core_shell.nav_company', 'Datos de la Empresa')}</span>
                                </NavLink>
                                <NavLink
                                    to="/b2b/metricas"
                                    className={navLinkClasses}
                                    title={t('core_shell.nav_metrics', 'Métricas Operacionales')}
                                >
                                    <span className="material-symbols-outlined text-2xl">bar_chart</span>
                                    <span className="sr-only">{t('core_shell.nav_metrics', 'Métricas Operacionales')}</span>
                                </NavLink>
                                <NavLink
                                    to="/b2b/suscripcion"
                                    className={navLinkClasses}
                                    title={t('core_shell.nav_subscription', 'Contrato y Suscripción')}
                                >
                                    <span className="material-symbols-outlined text-2xl">receipt_long</span>
                                    <span className="sr-only">{t('core_shell.nav_subscription', 'Contrato y Suscripción')}</span>
                                </NavLink>
                            </>
                        )}

                    </nav>

                    <button
                        type="button"
                        onClick={() => signOutContext()}
                        className="min-w-[48px] min-h-[48px] w-12 h-12 flex items-center justify-center rounded-none transition-colors mt-auto text-[#475569] dark:text-[#8A93A6] hover:text-[#C68346] bg-transparent border-0 cursor-pointer"
                        title={t('auth.logout', 'Cerrar Sesión')}
                        aria-label={t('auth.logout', 'Cerrar Sesión')}
                    >
                        <span className="material-symbols-outlined text-2xl">logout</span>
                    </button>
                </aside>

                {/* ESCRITORIO */}
                <main className={`flex-1 flex flex-col ${isFullBleedModule ? 'p-0 overflow-hidden' : 'overflow-auto'} relative`}>
                    <div className={isFullBleedModule ? 'flex-1 min-h-0 flex flex-col overflow-hidden' : 'p-fib-34 flex-1'}>
                        <Outlet />
                    </div>
                </main>

                <MiningAICopilot
                    externalOpen={activeFloatingPanel === 'copilot'}
                    hideTrigger={activeFloatingPanel !== 'none'}
                    onOpenChange={(next) => setActiveFloatingPanel(next ? 'copilot' : 'none')}
                />
            </div>
        </div>
    );
};

export default ClientLayout;
