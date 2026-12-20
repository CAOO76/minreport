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
    deriveInstrumentExpiryLocal,
    formatIsoToChileanDate,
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
    isDraft: boolean;
}

function resolveProjectAlerts(
    proj: MiningProjectProfile,
    allAlerts: ComplianceAlert[]
): ComputedRowAlerts {
    const summary = proj.alertsSummary;
    const ownership = proj.ownershipSummary;
    const isDraft = proj.lifecycleState === 'DRAFT';

    const projAlerts = allAlerts.filter(
        (a) => a.projectId === proj.projectId && a.status !== 'RESOLVED'
    );
    const summaryTopAlerts = Array.isArray(summary?.topAlerts) ? summary.topAlerts : [];

    const criticalFromList = projAlerts.filter((a) => a.severity === 'CRITICAL').length;
    const attentionFromList = projAlerts.filter((a) => a.severity === 'ATTENTION').length;

    const derivedInstrumentExpiry = deriveInstrumentExpiryLocal({
        explicitExpiryDate:
            proj.instrumentSummary?.expiryDate ||
            proj.instrumentDigest?.expiryDate ||
            proj.sernageomin?.expiryDate ||
            null,
        resolutionDate:
            proj.instrumentDigest?.resolutionDate ||
            proj.sernageomin?.resolutionDate ||
            null,
        notificationDate:
            proj.instrumentDigest?.art21NoticeDate ||
            proj.sernageomin?.art21NoticeDate ||
            null,
        usefulLifeYears: proj.instrumentDigest?.usefulLifeYears ?? null,
    }).expiryDate;

    const isClosurePlanExpired =
        isIsoDateExpired(proj.instrumentDigest?.closurePlanExpiryDate) ||
        isIsoDateExpired(proj.sernageomin?.closurePlanExpiryDate);

    const isInstrumentExpired =
        Boolean(proj.instrumentSummary?.isExpired) ||
        isIsoDateExpired(proj.instrumentSummary?.expiryDate) ||
        isIsoDateExpired(proj.instrumentDigest?.expiryDate) ||
        isIsoDateExpired(proj.sernageomin?.expiryDate) ||
        isIsoDateExpired(derivedInstrumentExpiry) ||
        isClosurePlanExpired;

    const isLegalExpired = isIsoDateExpired(
        proj.effectiveLegalExpiryDate || derivedInstrumentExpiry
    );

    const hasBlockingRuleAlert =
        projAlerts.some(
            (a) =>
                a.blocking === true ||
                a.ruleCode === 'INSTRUMENT_EXPIRED' ||
                a.ruleCode === 'INSTRUMENT_EXPIRY_UNVERIFIED' ||
                a.ruleCode === 'CLOSURE_PLAN_EXPIRED'
        ) ||
        summaryTopAlerts.some(
            (a) =>
                a.blocking === true ||
                a.ruleCode === 'INSTRUMENT_EXPIRED' ||
                a.ruleCode === 'INSTRUMENT_EXPIRY_UNVERIFIED' ||
                a.ruleCode === 'CLOSURE_PLAN_EXPIRED'
        );

    const explicitEligibility =
        proj.operationalEligibility || summary?.operationalEligibility;
    const hasBlockingFlag =
        !isDraft &&
        (isLegalExpired ||
            isInstrumentExpired ||
            hasBlockingRuleAlert ||
            (summary?.blockingCount ?? 0) > 0 ||
            proj.operationalStatus === 'TITLE_EXPIRED' ||
            explicitEligibility === 'BLOCKED_LEGAL');

    const eligibility: OperationalEligibility = hasBlockingFlag
        ? 'BLOCKED_LEGAL'
        : proj.regulatoryStage === 'DESIGN_NO_EXPLOITATION' ||
            explicitEligibility === 'DESIGN_ONLY'
          ? 'DESIGN_ONLY'
          : 'ELIGIBLE';
    const isBlockedLegal = eligibility === 'BLOCKED_LEGAL';

    const criticalCount = Math.max(
        summary?.criticalCount ?? 0,
        criticalFromList,
        hasBlockingFlag ? 1 : 0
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
        isDraft,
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
                if (a.alertMeta.isDraft !== b.alertMeta.isDraft) {
                    return a.alertMeta.isDraft ? -1 : 1;
                }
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

    const isFilteredSearch = Boolean(searchTerm.trim()) || activeFilter !== 'ALL';

    return (
        <div className="flex flex-col h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] font-sans select-none rounded-none shadow-none">
            {/* Cabecera Única Full-Bleed 56px estilo AssetList.tsx */}
            <header className="h-14 px-fib-13 sm:px-fib-21 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center justify-between gap-fib-13 sm:gap-fib-21 shrink-0">
                <h1 className="text-h1-header font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                    {title || t('b2b_faenas.title')}
                </h1>

                <div className="flex items-center justify-end gap-fib-13 flex-1 max-w-md">
                    <div className="relative flex-1 flex items-center border-b border-[#E2E8F0] dark:border-[#12151C] focus-within:border-[#C68346] rounded-none">
                        <span
                            aria-hidden="true"
                            className="material-symbols-outlined text-[18px] text-[#475569] dark:text-[#94A3B8]"
                        >
                            search
                        </span>
                        <input
                            type="text"
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            placeholder={t('b2b_faenas.search_placeholder')}
                            aria-label={t('b2b_faenas.search_placeholder')}
                            autoComplete="off"
                            spellCheck={false}
                            className="w-full min-h-[48px] px-fib-8 bg-transparent text-body-main font-sans text-[#0F172A] dark:text-[#F3F4F6] placeholder-[#64748B] dark:placeholder-[#5A6072] outline-none rounded-none select-text"
                        />
                        {searchTerm && (
                            <button
                                type="button"
                                onClick={() => setSearchTerm('')}
                                title={t('b2b_faenas.clear_search')}
                                aria-label={t('b2b_faenas.clear_search')}
                                className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0"
                            >
                                <span className="material-symbols-outlined text-[18px]">close</span>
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
                            className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#C68346] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none flex items-center justify-center shrink-0"
                        >
                            <span className="material-symbols-outlined text-[24px]">add</span>
                        </button>
                    )}
                </div>
            </header>

            {/* Strip hairline de filtro rápido (contextual, solo si hay > 1 faena) */}
            {projects.length > 1 && (
                <nav
                    aria-label={t('b2b_faenas.title')}
                    className="px-fib-13 sm:px-fib-21 flex items-center gap-fib-8 overflow-x-auto border-b border-[#E2E8F0] dark:border-[#12151C] shrink-0"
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
                                    'min-h-[48px] px-fib-13 font-mono text-data-dense uppercase tracking-[0.04em] tabular-nums whitespace-nowrap bg-transparent border-0 border-b-2 transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center gap-fib-8',
                                    isActive
                                        ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                        : 'border-transparent text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                )}
                            >
                                {isAlertsWithCrit && (
                                    <span
                                        aria-hidden="true"
                                        className="material-symbols-outlined text-[16px] text-[#C68346]"
                                    >
                                        warning
                                    </span>
                                )}
                                <span>{flt.label}</span>
                            </button>
                        );
                    })}
                </nav>
            )}

            {/* Lista plana full-bleed divide-y sin tarjeta externa */}
            <div className="flex-1 overflow-y-auto">
                {loading ? (
                    <div className="px-fib-13 sm:px-fib-21 py-fib-34">
                        <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.title')} />
                    </div>
                ) : visibleProjects.length === 0 ? (
                    <div className="px-fib-13 sm:px-fib-21 py-fib-55 text-center font-mono text-body-main text-[#64748B] dark:text-[#5A6072]">
                        {isFilteredSearch && projects.length > 0
                            ? t(
                                  'b2b_faenas.search_no_results',
                                  'Sin faenas coincidentes con el filtro actual.'
                              )
                            : t('b2b_faenas.sites_empty')}
                    </div>
                ) : (
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                        {visibleProjects.map(
                            ({ proj, alertMeta, instrumentCat, ownership, coverMediaUrl }) => {
                                const hasExceptionBar =
                                    alertMeta.isDraft ||
                                    alertMeta.isBlockedLegal ||
                                    alertMeta.criticalCount > 0 ||
                                    alertMeta.cdvObsolete;

                                const instrumentLabel = t(
                                    `b2b_faenas.instrument_subtype_${instrumentCat}`
                                );
                                const rolOrCode =
                                    ownership?.rolNacionalMinero || proj.projectCode || null;
                                const formattedExpiry = formatIsoToChileanDate(
                                    proj.effectiveLegalExpiryDate
                                );

                                // Línea 2: máximo 3 datos (Comuna · Instrumento · Vencimiento DD-MM-AAAA)
                                const metaSegments = [
                                    proj.commune?.trim() || proj.region?.trim() || null,
                                    instrumentLabel,
                                    formattedExpiry || null,
                                ]
                                    .filter((seg): seg is string => Boolean(seg))
                                    .slice(0, 3);

                                // Derecha: máximo 1 indicador por excepción (silencioso en nominal)
                                const rightIndicator = alertMeta.isDraft
                                    ? {
                                          icon: 'edit_note',
                                          label: t('b2b_faenas.draft_badge', 'BORRADOR'),
                                      }
                                    : alertMeta.isBlockedLegal
                                      ? {
                                            icon: 'warning',
                                            label: t(
                                                'b2b_faenas.eligibility_blocked_short',
                                                'BLOQUEADA'
                                            ),
                                        }
                                      : alertMeta.criticalCount > 0 || alertMeta.cdvObsolete
                                        ? {
                                              icon: 'warning',
                                              label:
                                                  alertMeta.criticalCount > 0
                                                      ? t('b2b_faenas.alerts_critical_short', {
                                                            count: alertMeta.criticalCount,
                                                        })
                                                      : t('b2b_faenas.cdv_obsolete_short'),
                                          }
                                        : null;

                                return (
                                    <div
                                        key={proj.projectId}
                                        className={cn(
                                            'w-full min-h-[64px] flex items-center justify-between gap-fib-8 border-l-[3px] bg-transparent hover:bg-[#F8FAFC] dark:hover:bg-[#07090D] transition-colors rounded-none shadow-none',
                                            hasExceptionBar
                                                ? 'border-l-[#C68346]'
                                                : 'border-l-transparent'
                                        )}
                                    >
                                        <button
                                            type="button"
                                            onClick={() => onSelectProject(proj.projectId)}
                                            className="flex-1 min-w-0 min-h-[64px] py-fib-13 pl-fib-13 sm:pl-fib-21 pr-fib-8 text-left bg-transparent border-0 outline-none cursor-pointer flex items-center gap-fib-13 rounded-none shadow-none"
                                        >
                                            {coverMediaUrl && (
                                                <SecureCasThumbnail
                                                    src={coverMediaUrl}
                                                    alt={proj.projectName}
                                                    tenantId={proj.tenantId}
                                                    fallbackIcon="image"
                                                    className="w-12 h-12 shrink-0"
                                                />
                                            )}

                                            <div className="min-w-0 flex-1 space-y-[4px]">
                                                <div className="flex flex-wrap items-baseline gap-x-fib-13 gap-y-[2px] min-w-0">
                                                    <span className="font-semibold text-[16px] leading-[1.35] text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                                        {proj.projectName}
                                                    </span>
                                                    {rolOrCode && (
                                                        <span className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8] shrink-0 select-text">
                                                            {rolOrCode}
                                                        </span>
                                                    )}
                                                </div>

                                                {metaSegments.length > 0 && (
                                                    <div className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8] truncate">
                                                        {metaSegments.join(' · ')}
                                                    </div>
                                                )}
                                            </div>
                                        </button>

                                        {/* Controles hermanos fuera del botón de fila (sin botones anidados) */}
                                        <div className="flex items-center gap-fib-8 pr-fib-13 sm:pr-fib-21 shrink-0">
                                            {rolOrCode && <CopyButton value={rolOrCode} />}

                                            {rightIndicator && (
                                                <button
                                                    type="button"
                                                    onClick={() => onSelectProject(proj.projectId)}
                                                    className="min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center gap-[6px] font-mono text-data-dense font-bold tabular-nums uppercase text-[#0F172A] dark:text-[#F3F4F6] cursor-pointer rounded-none shadow-none"
                                                >
                                                    <span
                                                        aria-hidden="true"
                                                        className="material-symbols-outlined text-[18px] text-[#C68346]"
                                                    >
                                                        {rightIndicator.icon}
                                                    </span>
                                                    <span>{rightIndicator.label}</span>
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                );
                            }
                        )}
                    </div>
                )}
            </div>
        </div>
    );
};

export default FaenasListPanel;
