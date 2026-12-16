import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import CopyButton from '../../common/CopyButton';
import M3LinearProgress from '../../common/M3LinearProgress';
import SecureCasThumbnail from '../../common/SecureCasThumbnail';
import type {
    ComplianceAlert,
    MiningProjectProfile,
    OperationalEligibility,
} from '../../../contracts/mining-projects.contracts';
import {
    isIsoDateExpired,
    resolveInstrumentCategory,
    type FaenaListFilter,
} from './faenasFormTypes';

export interface FaenasListPanelProps {
    projects: MiningProjectProfile[];
    alerts?: ComplianceAlert[];
    loading: boolean;
    onSelectProject: (projectId: string) => void;
    onRequestNewSite?: () => void;
    title?: string;
    canCreate?: boolean;
}

interface ComputedRowAlerts {
    criticalCount: number;
    attentionCount: number;
    openCount: number;
    cdvObsolete: boolean;
    eligibility: OperationalEligibility;
    isBlockedLegal: boolean;
}

function resolveProjectAlerts(
    proj: MiningProjectProfile,
    allAlerts: ComplianceAlert[]
): ComputedRowAlerts {
    const summary = proj.alertsSummary;
    const ownership = proj.ownershipSummary;

    const projAlerts = allAlerts.filter(
        (a) => a.projectId === proj.projectId && a.status !== 'RESOLVED'
    );

    const criticalFromList = projAlerts.filter((a) => a.severity === 'CRITICAL').length;
    const attentionFromList = projAlerts.filter((a) => a.severity === 'ATTENTION').length;

    const explicitEligibility =
        proj.operationalEligibility || summary?.operationalEligibility;
    const hasBlockingFlag =
        explicitEligibility === 'BLOCKED_LEGAL' ||
        (summary?.blockingCount ?? 0) > 0 ||
        projAlerts.some((a) => a.blocking === true) ||
        proj.operationalStatus === 'TITLE_EXPIRED' ||
        isIsoDateExpired(proj.effectiveLegalExpiryDate) ||
        Boolean(proj.instrumentSummary?.isExpired);
    const eligibility: OperationalEligibility = explicitEligibility
        ? explicitEligibility
        : proj.regulatoryStage === 'DESIGN_NO_EXPLOITATION'
          ? 'DESIGN_ONLY'
          : hasBlockingFlag
            ? 'BLOCKED_LEGAL'
            : 'ELIGIBLE';
    const isBlockedLegal = eligibility === 'BLOCKED_LEGAL';

    const criticalCount = Math.max(
        summary?.criticalCount ?? 0,
        criticalFromList,
        proj.operationalStatus === 'TITLE_EXPIRED' ||
            isIsoDateExpired(proj.effectiveLegalExpiryDate) ||
            proj.instrumentSummary?.isExpired
            ? 1
            : 0
    );
    const attentionCount = Math.max(summary?.attentionCount ?? 0, attentionFromList);
    const openCount = Math.max(
        summary?.openCount ?? 0,
        projAlerts.length,
        criticalCount + attentionCount
    );
    const cdvObsolete = Boolean(ownership?.cdvObsolete);

    return {
        criticalCount,
        attentionCount,
        openCount,
        cdvObsolete,
        eligibility,
        isBlockedLegal,
    };
}

export const FaenasListPanel: React.FC<FaenasListPanelProps> = ({
    projects,
    alerts = [],
    loading,
    onSelectProject,
    onRequestNewSite,
    title,
    canCreate = true,
}) => {
    const { t } = useTranslation();
    const [searchTerm, setSearchTerm] = useState('');
    const [activeFilter, setActiveFilter] = useState<FaenaListFilter>('ALL');

    const enrichedProjects = useMemo(() => {
        return projects.map((proj) => {
            const alertMeta = resolveProjectAlerts(proj, alerts);
            const instrumentCat = resolveInstrumentCategory(proj);
            return {
                proj,
                alertMeta,
                instrumentCat,
                ownership: proj.ownershipSummary ?? null,
                coverMediaUrl: proj.coverMediaUrl ?? null,
            };
        });
    }, [projects, alerts]);

    const alertProjectsCount = useMemo(
        () =>
            enrichedProjects.filter(
                (item) =>
                    item.alertMeta.isBlockedLegal ||
                    item.alertMeta.criticalCount > 0 ||
                    item.alertMeta.attentionCount > 0 ||
                    item.alertMeta.cdvObsolete
            ).length,
        [enrichedProjects]
    );

    const visibleProjects = useMemo(() => {
        const needle = searchTerm.trim().toLowerCase();
        return enrichedProjects
            .filter((item) => {
                if (activeFilter === 'ALERTS') {
                    if (
                        !item.alertMeta.isBlockedLegal &&
                        item.alertMeta.criticalCount === 0 &&
                        item.alertMeta.attentionCount === 0 &&
                        !item.alertMeta.cdvObsolete
                    ) {
                        return false;
                    }
                } else if (activeFilter === 'PEC' && item.instrumentCat !== 'PEC') {
                    return false;
                } else if (
                    activeFilter === 'DECLARACION_MINERA' &&
                    item.instrumentCat !== 'DECLARACION_MINERA'
                ) {
                    return false;
                } else if (activeFilter === 'PROYECTO' && item.instrumentCat !== 'PROYECTO') {
                    return false;
                }

                if (!needle) return true;
                const haystack = [
                    item.proj.projectName,
                    item.proj.projectCode,
                    item.proj.commune,
                    item.proj.region,
                    item.ownership?.label,
                    item.ownership?.registeredOwnerName,
                    item.ownership?.rolNacionalMinero,
                    item.proj.instrumentDigest?.resolutionNumber,
                    item.proj.sernageomin?.resolutionNumber,
                ]
                    .filter(Boolean)
                    .join(' ')
                    .toLowerCase();
                return haystack.includes(needle);
            })
            .sort((a, b) => {
                if (a.alertMeta.isBlockedLegal !== b.alertMeta.isBlockedLegal) {
                    return a.alertMeta.isBlockedLegal ? -1 : 1;
                }
                const aCrit = a.alertMeta.criticalCount + (a.alertMeta.cdvObsolete ? 1 : 0);
                const bCrit = b.alertMeta.criticalCount + (b.alertMeta.cdvObsolete ? 1 : 0);
                if (bCrit !== aCrit) return bCrit - aCrit;
                if (b.alertMeta.attentionCount !== a.alertMeta.attentionCount) {
                    return b.alertMeta.attentionCount - a.alertMeta.attentionCount;
                }
                return a.proj.projectName.localeCompare(b.proj.projectName, 'es');
            });
    }, [enrichedProjects, searchTerm, activeFilter]);

    const filterItems: Array<{ id: FaenaListFilter; label: string }> = [
        { id: 'ALL', label: t('b2b_faenas.filter_all') },
        {
            id: 'ALERTS',
            label:
                alertProjectsCount > 0
                    ? `${t('b2b_faenas.filter_alerts')} (${alertProjectsCount})`
                    : t('b2b_faenas.filter_alerts'),
        },
        { id: 'PEC', label: t('b2b_faenas.filter_pec') },
        { id: 'DECLARACION_MINERA', label: t('b2b_faenas.filter_dm') },
        { id: 'PROYECTO', label: t('b2b_faenas.filter_project') },
    ];

    return (
        <div className="flex flex-col bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] font-sans select-none rounded-none shadow-none">
            {/* Cabecera Única h-12 estilo AssetList.tsx (Cero Kicker, Cero Badge Topología) */}
            <header className="h-12 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center justify-between gap-[13px] sm:gap-[21px] shrink-0">
                <h1 className="text-[0.8125rem] font-mono font-bold uppercase tracking-[0.05em] text-[#0F172A] dark:text-[#F3F4F6] shrink-0">
                    {title || t('b2b_faenas.title')}
                </h1>

                <div className="flex items-center justify-end gap-[13px] flex-1 max-w-md">
                    <div className="relative flex-1 flex items-center border-b border-[#E2E8F0] dark:border-[#12151C] focus-within:border-[#C68346] rounded-none">
                        <span className="material-symbols-outlined text-[16px] text-[#94A3B8] dark:text-[#5A6072]">
                            search
                        </span>
                        <input
                            type="text"
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            placeholder={t('b2b_faenas.search_placeholder')}
                            autoComplete="off"
                            spellCheck={false}
                            className="w-full h-8 px-[8px] bg-transparent text-[13px] font-sans text-[#0F172A] dark:text-[#F3F4F6] placeholder-[#94A3B8] dark:placeholder-[#5A6072] outline-none rounded-none select-text"
                        />
                        {searchTerm && (
                            <button
                                type="button"
                                onClick={() => setSearchTerm('')}
                                title={t('b2b_faenas.clear_search')}
                                aria-label={t('b2b_faenas.clear_search')}
                                className="bg-transparent border-0 outline-none p-1 text-[#94A3B8] dark:text-[#5A6072] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center"
                            >
                                <span className="material-symbols-outlined text-[15px]">close</span>
                            </button>
                        )}
                    </div>

                    {canCreate && onRequestNewSite && (
                        <button
                            id="btn-faenas-add"
                            type="button"
                            onClick={onRequestNewSite}
                            title={t('b2b_faenas.btn_new_site')}
                            aria-label={t('b2b_faenas.btn_new_site')}
                            className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-1 text-[#C68346] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none flex items-center justify-center shrink-0"
                        >
                            <span className="material-symbols-outlined text-[22px]">add</span>
                        </button>
                    )}
                </div>
            </header>

            {/* Strip hairline de filtro rápido (contextual, solo si hay > 1 faena) */}
            {projects.length > 1 && (
                <nav
                    aria-label={t('b2b_faenas.title')}
                    className="flex items-center gap-[8px] overflow-x-auto border-b border-[#E2E8F0] dark:border-[#12151C]"
                >
                    {filterItems.map((flt) => {
                        const isActive = activeFilter === flt.id;
                        const isAlertsWithCrit =
                            flt.id === 'ALERTS' && alertProjectsCount > 0 && !isActive;
                        return (
                            <button
                                key={flt.id}
                                type="button"
                                onClick={() => setActiveFilter(flt.id)}
                                className={cn(
                                    'min-h-[40px] px-[13px] font-mono text-microcopy uppercase tracking-[0.05em] tabular-nums whitespace-nowrap bg-transparent border-0 border-b-2 transition-colors cursor-pointer rounded-none shadow-none',
                                    isActive
                                        ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                        : isAlertsWithCrit
                                          ? 'border-transparent text-[#C68346] hover:opacity-80'
                                          : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                )}
                            >
                                {flt.label}
                            </button>
                        );
                    })}
                </nav>
            )}

            {/* Lista plana divide-y sin tarjeta externa */}
            {loading ? (
                <div className="py-fib-34">
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.title')} />
                </div>
            ) : visibleProjects.length === 0 ? (
                <div className="py-fib-55 text-center font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                    {t('b2b_faenas.sites_empty')}
                </div>
            ) : (
                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                    {visibleProjects.map(
                        ({ proj, alertMeta, instrumentCat, ownership, coverMediaUrl }) => {
                            const hasCritical =
                                alertMeta.isBlockedLegal ||
                                alertMeta.criticalCount > 0 ||
                                alertMeta.cdvObsolete;
                            const hasAttention = !hasCritical && alertMeta.attentionCount > 0;

                            const ownershipText = ownership?.label
                                ? ownership.label
                                : ownership?.titleType
                                  ? t(`b2b_faenas.title_${ownership.titleType}`, ownership.titleType)
                                  : null;

                            const instrumentLabel = t(
                                `b2b_faenas.tab_instrumento_${instrumentCat}`
                            );
                            const locationParts = [proj.commune, proj.region]
                                .map((s) => (s || '').trim())
                                .filter(Boolean)
                                .join(', ');
                            const rolOrCode =
                                ownership?.rolNacionalMinero || proj.projectCode || null;

                            const metaSegments = [
                                'CL',
                                locationParts || null,
                                ownershipText,
                                instrumentLabel,
                                proj.effectiveLegalExpiryDate
                                    ? `${t('b2b_faenas.legal_expiry_prefix')} ${proj.effectiveLegalExpiryDate.slice(0, 10)}`
                                    : null,
                            ].filter(Boolean);

                            return (
                                <div
                                    key={proj.projectId}
                                    role="button"
                                    tabIndex={0}
                                    onClick={() => onSelectProject(proj.projectId)}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                            e.preventDefault();
                                            onSelectProject(proj.projectId);
                                        }
                                    }}
                                    className={cn(
                                        'w-full min-h-[60px] py-[13px] px-[13px] flex items-center justify-between gap-[13px] border-l-[3px] bg-transparent hover:bg-[#F8FAFC] dark:hover:bg-[#07090D] transition-colors cursor-pointer rounded-none shadow-none',
                                        hasCritical
                                            ? 'border-l-[#C68346]'
                                            : hasAttention
                                              ? 'border-l-[#00AEEF]'
                                              : 'border-l-transparent'
                                    )}
                                >
                                    <div className="flex items-center gap-[13px] min-w-0 flex-1">
                                        {coverMediaUrl && (
                                            <SecureCasThumbnail
                                                src={coverMediaUrl}
                                                alt={proj.projectName}
                                                tenantId={proj.tenantId}
                                                fallbackIcon="image"
                                                className="w-10 h-10"
                                            />
                                        )}
                                        <div className="min-w-0 flex-1 space-y-[4px]">
                                            <div className="flex items-center gap-[8px] min-w-0">
                                                <span className="font-semibold text-body-main text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                                    {proj.projectName}
                                                </span>
                                                {rolOrCode && (
                                                    <span className="inline-flex items-center gap-[4px] font-mono text-microcopy tabular-nums text-[#475569] dark:text-[#8A93A6] shrink-0 select-text">
                                                        <span>{rolOrCode}</span>
                                                        <CopyButton value={rolOrCode} />
                                                    </span>
                                                )}
                                            </div>
                                            <div className="font-mono text-microcopy tabular-nums text-[#475569] dark:text-[#8A93A6] truncate">
                                                {metaSegments.join(' · ')}
                                            </div>
                                        </div>
                                    </div>

                                    <div className="flex items-center gap-[13px] shrink-0">
                                        {alertMeta.isBlockedLegal ? (
                                            <span className="inline-flex items-center gap-[4px] font-mono text-microcopy font-bold tabular-nums uppercase text-[#C68346]">
                                                <span className="material-symbols-outlined text-[16px]">
                                                    warning
                                                </span>
                                                <span>{t('b2b_faenas.eligibility_blocked')}</span>
                                            </span>
                                        ) : (
                                            <>
                                                {alertMeta.eligibility === 'ELIGIBLE' && (
                                                    <span className="inline-flex items-center gap-[4px] font-mono text-microcopy font-bold tabular-nums uppercase text-[#00AEEF]">
                                                        <span className="material-symbols-outlined text-[16px]">
                                                            verified
                                                        </span>
                                                        <span>
                                                            {t('b2b_faenas.eligibility_eligible_short')}
                                                        </span>
                                                    </span>
                                                )}
                                                {(alertMeta.criticalCount > 0 ||
                                                    alertMeta.cdvObsolete) && (
                                                    <span className="inline-flex items-center gap-[4px] font-mono text-microcopy font-bold tabular-nums uppercase text-[#C68346]">
                                                        <span className="material-symbols-outlined text-[16px]">
                                                            warning
                                                        </span>
                                                        <span>
                                                            {alertMeta.criticalCount > 0
                                                                ? t(
                                                                      'b2b_faenas.alerts_critical_short',
                                                                      {
                                                                          count: alertMeta.criticalCount,
                                                                      }
                                                                  )
                                                                : t('b2b_faenas.cdv_obsolete_short')}
                                                        </span>
                                                    </span>
                                                )}
                                            </>
                                        )}
                                        {hasAttention && (
                                            <span className="inline-flex items-center gap-[4px] font-mono text-microcopy font-bold tabular-nums uppercase text-[#00AEEF]">
                                                <span>
                                                    {t('b2b_faenas.alerts_attention_short', {
                                                        count: alertMeta.attentionCount,
                                                    })}
                                                </span>
                                            </span>
                                        )}
                                        <span className="material-symbols-outlined text-[18px] text-[#94A3B8] dark:text-[#5A6072]">
                                            chevron_right
                                        </span>
                                    </div>
                                </div>
                            );
                        }
                    )}
                </div>
            )}
        </div>
    );
};

export default FaenasListPanel;
