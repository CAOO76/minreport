import React, { useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import type {
    ComplianceAlert,
    DynamicContractDigest,
    MiningProjectProfile,
    MiningTenure,
    OperationalEligibility,
    PillarFinding,
    PillarFindingsBucketKey,
    PillarFindingSource,
    ProjectOperationalStatus,
} from '../../../contracts/mining-projects.contracts';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import {
    computeDaysUntilIso,
    deriveInstrumentExpiryLocal,
    evaluateCdvFreshness,
    evaluateTgrPatentClientStatus,
    extractUtmFromProject,
    FAENAS_PRIMARY_BTN,
    formatIsoDatesInTextToChilean,
    formatIsoToChileanDate,
    isConflictFindingKind,
    isIsoDateExpired,
    isIssueStatusResolved,
    isPrivateCommercialFact,
    mergeAndFormatPillarIssues,
    resolveAlertTargetTab,
    resolveInstrumentCategory,
    resolveProjectRealEligibility,
    type FaenaTab,
    type GeneralFormState,
} from './faenasFormTypes';
import { FaenaSpecRow } from './FaenaSpecRow';

export { resolveAlertTargetTab, resolveProjectRealEligibility };

export interface FaenaOverviewTabProps {
    project: MiningProjectProfile;
    tenures?: MiningTenure[];
    alerts?: ComplianceAlert[];
    findings?: PillarFinding[];
    digests?: DynamicContractDigest[];
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    readOnly?: boolean;
    hidePrivateEconomicTerms?: boolean;
    managerDisplayName?: string | null;
    isEditing?: boolean;
    onToggleEdit?: () => void;
    onNavigateTab?: (tab: FaenaTab) => void;
    onJumpToTab?: (tab: FaenaTab, findingId?: string | null) => void;
    onResolveTemporalConflict?: (
        finding: PillarFinding,
        candidate: PillarFindingSource,
        confirmationKeyword: 'ACTUALIZAR'
    ) => void | Promise<void>;
    form?: GeneralFormState;
    setForm?: React.Dispatch<React.SetStateAction<GeneralFormState>>;
    onSubmit?: (e: React.FormEvent) => void;
}

const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed shrink-0';

const EDIT_LABEL_CLS =
    'block font-mono text-data-dense uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] mb-fib-8';

const EDIT_INPUT_CLS =
    'w-full min-h-[48px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] px-fib-13 py-fib-8 text-body-main font-mono text-[#0F172A] dark:text-[#F3F4F6] focus:outline-none focus:border-[#C68346] rounded-none shadow-none transition-colors disabled:opacity-50 select-text';

function truncateExcerpt(raw?: string | null, maxLen = 140): string | null {
    if (typeof raw !== 'string') return null;
    const clean = raw.replace(/\s+/g, ' ').trim();
    if (!clean) return null;
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

type ExtendedInstrumentDigest = NonNullable<MiningProjectProfile['instrumentDigest']> & {
    notificationDate?: string | null;
};

type ExtendedSernageominMetadata = NonNullable<MiningProjectProfile['sernageomin']> & {
    notificationDate?: string | null;
};

const TEMPORAL_CONFLICT_FIELD_KEYS: Record<string, string> = {
    expirydate: 'b2b_faenas.field_permit_expiry',
    'sernageomin.expirydate': 'b2b_faenas.field_permit_expiry',
    'instrumentdigest.expirydate': 'b2b_faenas.field_permit_expiry',
    'instrumentsummary.expirydate': 'b2b_faenas.field_permit_expiry',
    resolutiondate: 'b2b_faenas.field_res_date',
    'sernageomin.resolutiondate': 'b2b_faenas.field_res_date',
    'instrumentdigest.resolutiondate': 'b2b_faenas.field_res_date',
    notificationdate: 'b2b_faenas.field_notification_date',
    'sernageomin.notificationdate': 'b2b_faenas.field_notification_date',
    'instrumentdigest.notificationdate': 'b2b_faenas.field_notification_date',
    art21noticedate: 'b2b_faenas.field_art21_notice',
    'sernageomin.art21noticedate': 'b2b_faenas.field_art21_notice',
    'instrumentdigest.art21noticedate': 'b2b_faenas.field_art21_notice',
    closureplanexpirydate: 'b2b_faenas.field_closure_plan_expiry',
    'sernageomin.closureplanexpirydate': 'b2b_faenas.field_closure_plan_expiry',
    'instrumentdigest.closureplanexpirydate': 'b2b_faenas.field_closure_plan_expiry',
    closureplanresolutiondate: 'b2b_faenas.field_closure_plan_date',
    'sernageomin.closureplanresolutiondate': 'b2b_faenas.field_closure_plan_date',
    'instrumentdigest.closureplanresolutiondate': 'b2b_faenas.field_closure_plan_date',
    closureplanauditduedate: 'b2b_faenas.field_closure_audit_due',
    'sernageomin.closureplanauditduedate': 'b2b_faenas.field_closure_audit_due',
    'instrumentdigest.closureplanauditduedate': 'b2b_faenas.field_closure_audit_due',
    authorizedmonthlytpm: 'b2b_faenas.field_tpm',
    'sernageomin.authorizedmonthlytpm': 'b2b_faenas.field_tpm',
    'instrumentdigest.authorizedmonthlytpm': 'b2b_faenas.field_tpm',
    resolutionnumber: 'b2b_faenas.field_res_number',
    'sernageomin.resolutionnumber': 'b2b_faenas.field_res_number',
    'instrumentdigest.resolutionnumber': 'b2b_faenas.field_res_number',
    enddate: 'b2b_faenas.field_contract_end',
    'thirdpartycontract.enddate': 'b2b_faenas.field_contract_end',
    startdate: 'b2b_faenas.field_contract_start',
    'thirdpartycontract.startdate': 'b2b_faenas.field_contract_start',
    notarizationdate: 'b2b_faenas.field_notary_ref',
    'thirdpartycontract.notarizationdate': 'b2b_faenas.field_notary_ref',
    cdvissuedate: 'b2b_faenas.tenure_cdv_date',
    'tenure.cdvissuedate': 'b2b_faenas.tenure_cdv_date',
    rolnacionalminero: 'b2b_faenas.tenure_rol',
    'tenure.rolnacionalminero': 'b2b_faenas.tenure_rol',
    'enamipadron.expirydate': 'b2b_faenas.enami_validity',
    'enamipadron.issuedate': 'b2b_faenas.enami_validity',
    'enamipadron.effectiveto': 'b2b_faenas.enami_effective_range',
    'enamipadron.effectivefrom': 'b2b_faenas.enami_effective_range',
    'enamipadron.corporategoodstandingdate': 'b2b_faenas.enami_corp_certs',
    'enamipadron.legalreppowersexpirydate': 'b2b_faenas.enami_corp_certs',
    powerissuedate: 'b2b_kyc.power_date',
    'kyc.powerissuedate': 'b2b_kyc.power_date',
    contractenddate: 'b2b_faenas.offtake_next_expiry',
    'effectivedates.endsat': 'b2b_faenas.offtake_next_expiry',
};

function resolveTemporalConflictFieldLabel(
    rawField: string | null | undefined,
    t: TFunction
): string {
    const clean = String(rawField || '').trim();
    if (!clean) return t('b2b_faenas.field_contract_validity');
    const lower = clean.toLowerCase();
    const directKey = TEMPORAL_CONFLICT_FIELD_KEYS[lower];
    if (directKey) return t(directKey);
    const leaf = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : lower;
    const leafKey = TEMPORAL_CONFLICT_FIELD_KEYS[leaf];
    if (leafKey) return t(leafKey);
    return t('b2b_faenas.field_contract_validity');
}

const MATRIX_ROWS_CONFIG: Array<{
    bucket: PillarFindingsBucketKey;
    pillarIds: readonly string[];
    defaultTab: FaenaTab;
    labelKey: string;
}> = [
    {
        bucket: 'P1_CDV',
        pillarIds: ['P1_CDV'],
        defaultTab: 'DOMINIO',
        labelKey: 'b2b_faenas.matrix_pillar_P1_CDV',
    },
    {
        bucket: 'P2_TGR',
        pillarIds: ['P2_TGR'],
        defaultTab: 'PATENTE',
        labelKey: 'b2b_faenas.matrix_pillar_P2_TGR',
    },
    {
        bucket: 'P3_THIRD_PARTY',
        pillarIds: ['P3_THIRD_PARTY'],
        defaultTab: 'TIPO_USO',
        labelKey: 'b2b_faenas.matrix_pillar_P3_THIRD_PARTY',
    },
    {
        bucket: 'P4_SERNAGEOMIN',
        pillarIds: ['P4_SERNAGEOMIN'],
        defaultTab: 'INSTRUMENTO',
        labelKey: 'b2b_faenas.matrix_pillar_P4_SERNAGEOMIN',
    },
    {
        bucket: 'P5_KYC',
        pillarIds: ['P5_KYC'],
        defaultTab: 'OVERVIEW',
        labelKey: 'b2b_faenas.matrix_pillar_P5_KYC',
    },
    {
        bucket: 'P6_ENAMI',
        pillarIds: ['P6_ENAMI'],
        defaultTab: 'ENAMI',
        labelKey: 'b2b_faenas.matrix_pillar_P6_ENAMI',
    },
    {
        bucket: 'P7_COMPRADORES',
        pillarIds: ['P7_COMPRADORES'],
        defaultTab: 'PODERES_COMPRA',
        labelKey: 'b2b_faenas.matrix_pillar_P7_COMPRADORES',
    },
    {
        bucket: 'UBICACION',
        pillarIds: ['P8_GLOBAL'],
        defaultTab: 'UBICACION',
        labelKey: 'b2b_faenas.matrix_pillar_UBICACION',
    },
];

interface MatrixRowView {
    bucket: PillarFindingsBucketKey;
    label: string;
    criticalPresent: number;
    criticalTotal: number;
    criticalMissing: number;
    conflicts: number;
    blockingCount: number;
    clarificationsPending: number;
    applicable: boolean;
    remediationTab: FaenaTab;
    focusFindingId: string | null;
}

interface OverviewSectionHeaderProps {
    code: string;
    title: string;
    targetTab: FaenaTab;
    onNavigateTab?: (tab: FaenaTab) => void;
    jumpLabel: string;
    hasException?: boolean;
}

const OverviewSectionHeader: React.FC<OverviewSectionHeaderProps> = ({
    code,
    title,
    targetTab,
    onNavigateTab,
    jumpLabel,
    hasException = false,
}) => {
    const cleanTitle = title.replace(/^0\d\s*·\s*/, '');
    return (
        <header
            className={cn(
                'min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] pl-fib-13 flex items-center justify-between gap-fib-8',
                hasException ? 'border-l-[#C68346]' : 'border-l-transparent'
            )}
        >
            <div className="flex items-baseline gap-fib-13 min-w-0">
                <span className="font-mono text-data-dense font-bold uppercase tabular-nums text-[#475569] dark:text-[#94A3B8] shrink-0">
                    {code}
                </span>
                <h3 className="text-body-main font-semibold uppercase tracking-wide text-[#0F172A] dark:text-[#F3F4F6] truncate">
                    {cleanTitle}
                </h3>
            </div>
            {onNavigateTab && (
                <button
                    type="button"
                    onClick={() => onNavigateTab(targetTab)}
                    title={jumpLabel}
                    aria-label={jumpLabel}
                    className={FLAT_ICON_BTN}
                >
                    <span className="material-symbols-outlined text-[20px]">arrow_forward</span>
                </button>
            )}
        </header>
    );
};

export const FaenaOverviewTab: React.FC<FaenaOverviewTabProps> = ({
    project,
    tenures = [],
    alerts = [],
    findings = [],
    digests = [],
    legalDocuments = [],
    readOnly = false,
    hidePrivateEconomicTerms = false,
    managerDisplayName = null,
    isEditing = false,
    onToggleEdit,
    onNavigateTab,
    onJumpToTab,
    onResolveTemporalConflict,
    form,
    setForm,
    onSubmit,
}) => {
    const { t, i18n } = useTranslation();
    const numberLocale = i18n.language?.startsWith('en')
        ? 'en-US'
        : i18n.language?.startsWith('pt')
          ? 'pt-BR'
          : 'es-CL';
    const formatNum = (n: number) => n.toLocaleString(numberLocale);
    const [selectedConflict, setSelectedConflict] = useState<{
        findingId: string;
        candidateIndex: number;
    } | null>(null);
    const [conflictKeyword, setConflictKeyword] = useState('');
    const [resolvingConflictId, setResolvingConflictId] = useState<string | null>(null);
    const [resolvedConflictIds, setResolvedConflictIds] = useState<string[]>([]);
    const [conflictNoticeId, setConflictNoticeId] = useState<string | null>(null);
    const jumpTo = (tab: FaenaTab, findingId?: string | null) => {
        if (onJumpToTab) {
            onJumpToTab(tab, findingId ?? null);
        } else {
            onNavigateTab?.(tab);
        }
    };
    const primaryTenure = tenures[0] || null;
    const instrumentCat = resolveInstrumentCategory(project);
    const utmFormatted = extractUtmFromProject(project);
    const elevationM = project.elevationM;
    const instrumentDigest =
        (project.instrumentDigest as ExtendedInstrumentDigest | null | undefined) || null;
    const sernaMeta =
        (project.sernageomin as ExtendedSernageominMetadata | null | undefined) || null;
    const ownershipSummary = project.ownershipSummary;

    const hasExactSiteCoords = Boolean(
        project.hasExactLocation !== false &&
            project.locationPrecision !== 'COMMUNE_CENTROID' &&
            project.locationPrecision !== 'NONE' &&
            (utmFormatted ||
                project.kmzAsset?.centroid ||
                (project.geoFix &&
                    typeof project.geoFix.lat === 'number' &&
                    typeof project.geoFix.lng === 'number' &&
                    (project.geoFix.lat !== 0 || project.geoFix.lng !== 0)))
    );

    const hipobariaActive = Boolean(
        hasExactSiteCoords &&
            (project.hipobariaDs594Active ||
                (typeof elevationM === 'number' && elevationM >= 3000))
    );

    const effectiveTpm =
        instrumentDigest?.authorizedMonthlyTpm ??
        project.instrumentSummary?.authorizedMonthlyTpm ??
        project.sernageomin?.authorizedMonthlyTpm ??
        null;
    const effectiveResolution =
        instrumentDigest?.resolutionNumber ||
        project.instrumentSummary?.resolutionNumber ||
        project.sernageomin?.resolutionNumber ||
        null;
    const explicitInstrumentExpiry =
        project.instrumentSummary?.expiryDate ||
        instrumentDigest?.expiryDate ||
        sernaMeta?.expiryDate ||
        null;
    const derivedInstrumentExpiry = explicitInstrumentExpiry
        ? explicitInstrumentExpiry
        : deriveInstrumentExpiryLocal({
              explicitExpiryDate: null,
              resolutionDate:
                  instrumentDigest?.resolutionDate ||
                  sernaMeta?.resolutionDate ||
                  null,
              notificationDate:
                  instrumentDigest?.notificationDate ||
                  sernaMeta?.notificationDate ||
                  null,
              usefulLifeYears: instrumentDigest?.usefulLifeYears ?? null,
          }).expiryDate;
    const effectiveInstrumentExpiry = explicitInstrumentExpiry || derivedInstrumentExpiry || null;

    const closurePlanExpiry =
        instrumentDigest?.closurePlanExpiryDate ||
        sernaMeta?.closurePlanExpiryDate ||
        null;
    const isClosurePlanExpired = isIsoDateExpired(closurePlanExpiry);

    const isInstrumentExpired =
        Boolean(project.instrumentSummary?.isExpired) ||
        isIsoDateExpired(effectiveInstrumentExpiry);

    const activeAlerts = useMemo(() => {
        const list = alerts.filter((a) => !isIssueStatusResolved(a.status));
        const merged = list.map((a) => ({
            ...a,
            title: formatIsoDatesInTextToChilean(a.title),
        }));
        const openFindingRuleCodes = new Set(
            findings
                .filter((f) => !isIssueStatusResolved(f.status))
                .map((f) => String(f.ruleCode || '').trim().toUpperCase())
        );

        const hasInstrumentExpiredAlert =
            merged.some((a) => String(a.ruleCode || '').trim().toUpperCase() === 'INSTRUMENT_EXPIRED') ||
            openFindingRuleCodes.has('INSTRUMENT_EXPIRED');
        if (isInstrumentExpired && !hasInstrumentExpiredAlert) {
            const expiryCl = effectiveInstrumentExpiry
                ? formatIsoToChileanDate(effectiveInstrumentExpiry) ||
                  formatIsoDatesInTextToChilean(effectiveInstrumentExpiry)
                : '';
            merged.push({
                alertId: 'synthetic-instrument-expired',
                tenantId: project.tenantId,
                projectId: project.projectId,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'INSTRUMENT_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'INSTRUMENTO',
                title: `${t('b2b_faenas.instrument_expired_alert', 'INSTRUMENTO VENCIDO')}${expiryCl ? ` (${expiryCl})` : ''}`,
                dueDate: effectiveInstrumentExpiry,
                daysRemaining: computeDaysUntilIso(effectiveInstrumentExpiry),
                status: 'OPEN',
            });
        }

        const hasClosureExpiryAlert =
            merged.some((a) => String(a.ruleCode || '').trim().toUpperCase() === 'CLOSURE_PLAN_EXPIRED') ||
            openFindingRuleCodes.has('CLOSURE_PLAN_EXPIRED');
        if (isClosurePlanExpired && !hasClosureExpiryAlert) {
            const closureCl = closurePlanExpiry
                ? formatIsoToChileanDate(closurePlanExpiry) ||
                  formatIsoDatesInTextToChilean(closurePlanExpiry)
                : '';
            merged.push({
                alertId: 'synthetic-closure-plan-expired',
                tenantId: project.tenantId,
                projectId: project.projectId,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'CLOSURE_PLAN_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'INSTRUMENTO',
                title: `${t('b2b_faenas.closure_plan_expired', { date: closureCl || '—' })}`,
                dueDate: closurePlanExpiry,
                daysRemaining: computeDaysUntilIso(closurePlanExpiry),
                status: 'OPEN',
            });
        }

        const hasHipobariaAlert =
            merged.some((a) => {
                const code = String(a.ruleCode || '').trim().toUpperCase();
                return (
                    a.category === 'DS594_HYPOBARIA' ||
                    code === 'DS594_HYPOBARIA_3000M' ||
                    code === 'DS594_HYPOBARIA'
                );
            }) ||
            openFindingRuleCodes.has('DS594_HYPOBARIA_3000M') ||
            openFindingRuleCodes.has('DS594_HYPOBARIA');
        if (hipobariaActive && !hasHipobariaAlert) {
            merged.push({
                alertId: 'synthetic-hipobaria-ds594',
                tenantId: project.tenantId,
                projectId: project.projectId,
                category: 'DS594_HYPOBARIA',
                ruleCode: 'DS594_HYPOBARIA_3000M',
                severity: 'ATTENTION',
                remediationTab: 'UBICACION',
                title: t('b2b_faenas.hipobaria_badge'),
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
            });
        }

        const cleaned = effectiveInstrumentExpiry
            ? merged.filter(
                  (a) =>
                      String(a.ruleCode || '').trim().toUpperCase() !==
                      'INSTRUMENT_EXPIRY_UNVERIFIED'
              )
            : merged;

        const rank = { CRITICAL: 0, ATTENTION: 1, NOMINAL: 2 } as const;
        return cleaned.sort((a, b) => {
            const ra = rank[a.severity] ?? 2;
            const rb = rank[b.severity] ?? 2;
            if (ra !== rb) return ra - rb;
            const da = typeof a.daysRemaining === 'number' ? a.daysRemaining : 99999;
            const db = typeof b.daysRemaining === 'number' ? b.daysRemaining : 99999;
            return da - db;
        });
    }, [
        alerts,
        closurePlanExpiry,
        effectiveInstrumentExpiry,
        findings,
        hipobariaActive,
        isClosurePlanExpired,
        isInstrumentExpired,
        project.projectId,
        project.tenantId,
        t,
    ]);

    const overviewIssues = useMemo(() => {
        const merged = mergeAndFormatPillarIssues(findings, activeAlerts, {
            suppressInstrumentExpiryUnverified: Boolean(effectiveInstrumentExpiry),
        });
        const alertById = new Map<string, ComplianceAlert>();
        const alertByRule = new Map<string, ComplianceAlert>();
        for (const al of activeAlerts) {
            if (al.findingId) alertById.set(al.findingId, al);
            alertById.set(al.alertId, al);
            const code = String(al.ruleCode || '').trim().toUpperCase();
            if (code && !alertByRule.has(code)) alertByRule.set(code, al);
        }
        const findingById = new Map<string, PillarFinding>();
        const findingByRule = new Map<string, PillarFinding>();
        for (const f of findings) {
            if (isIssueStatusResolved(f.status)) continue;
            findingById.set(f.findingId, f);
            const code = String(f.ruleCode || '').trim().toUpperCase();
            if (code && !findingByRule.has(code)) findingByRule.set(code, f);
        }

        const rank = { CRITICAL: 0, ATTENTION: 1, NOMINAL: 2 } as const;
        return merged
            .map((issue) => {
                const matchedFinding =
                    findingById.get(issue.id) ||
                    (issue.ruleCode ? findingByRule.get(issue.ruleCode) : undefined) ||
                    null;
                const matchedAlert =
                    alertById.get(issue.id) ||
                    (issue.ruleCode ? alertByRule.get(issue.ruleCode) : undefined) ||
                    null;
                const daysRemaining =
                    typeof matchedAlert?.daysRemaining === 'number'
                        ? matchedAlert.daysRemaining
                        : computeDaysUntilIso(issue.dueDate);
                const targetTab =
                    (matchedFinding?.remediationTab as FaenaTab | undefined) ||
                    (matchedAlert ? resolveAlertTargetTab(matchedAlert) : null) ||
                    resolveAlertTargetTab({ ruleCode: issue.ruleCode });
                return {
                    ...issue,
                    daysRemaining,
                    targetTab,
                    focusFindingId: matchedFinding?.findingId ?? null,
                };
            })
            .sort((a, b) => {
                const ra = rank[a.severity] ?? 2;
                const rb = rank[b.severity] ?? 2;
                if (ra !== rb) return ra - rb;
                const da = typeof a.daysRemaining === 'number' ? a.daysRemaining : 99999;
                const db = typeof b.daysRemaining === 'number' ? b.daysRemaining : 99999;
                return da - db;
            });
    }, [activeAlerts, effectiveInstrumentExpiry, findings]);

    const canEditBlock = !readOnly && Boolean(onToggleEdit) && Boolean(form) && Boolean(setForm);

    // ── Bloque 01: Dominio Vigente (CDV) ─────────────────────────────────────────
    const concessionAndInscription = useMemo(() => {
        const pertUnit = t('b2b_faenas.unit_pert', 'pert.');
        const concessions = tenures
            .map((tn) => {
                const name = tn.concessionName?.trim();
                if (!name) return null;
                return tn.cantidadPertenencias
                    ? `${name} (${tn.cantidadPertenencias.toLocaleString(numberLocale)} ${pertUnit})`
                    : name;
            })
            .filter(Boolean)
            .join(' · ');
        const insc = primaryTenure
            ? [
                  primaryTenure.conservadorMinas?.trim() || null,
                  primaryTenure.fojas?.trim()
                      ? `Fs. ${primaryTenure.fojas.trim()}${primaryTenure.vuelta ? ' vta.' : ''}`
                      : null,
                  primaryTenure.numero?.trim() ? `N° ${primaryTenure.numero.trim()}` : null,
                  primaryTenure.anio ? String(primaryTenure.anio) : null,
              ]
                  .filter(Boolean)
                  .join(' · ')
            : '';
        return [concessions || null, insc || null].filter(Boolean).join(' · ') || null;
    }, [numberLocale, primaryTenure, t, tenures]);

    const cdvOwnerDisplay = useMemo(() => {
        const name =
            primaryTenure?.registeredOwnerName?.trim() ||
            ownershipSummary?.registeredOwnerName?.trim() ||
            null;
        const taxId = primaryTenure?.registeredOwnerTaxId?.trim() || null;
        return [name, taxId].filter(Boolean).join(' · ') || null;
    }, [ownershipSummary?.registeredOwnerName, primaryTenure]);

    const cdvFreshness = evaluateCdvFreshness(
        primaryTenure?.cdvIssueDate || ownershipSummary?.cdvIssueDate
    );
    const cdvObsolete =
        cdvFreshness.level === 'OBSOLETE_90D' ||
        Boolean(ownershipSummary?.cdvObsolete) ||
        primaryTenure?.cdvFreshnessStatus === 'OBSOLETE_90D';
    const cdvMissing =
        !primaryTenure?.cdvCasSha256 &&
        !primaryTenure?.cdvIssueDate &&
        !ownershipSummary?.cdvIssueDate;
    const hasBlock01Data = Boolean(concessionAndInscription || cdvOwnerDisplay || !cdvMissing);

    const cdvAgeDisplay = useMemo(() => {
        const rawDate = primaryTenure?.cdvIssueDate || ownershipSummary?.cdvIssueDate;
        const formattedDate = formatIsoToChileanDate(rawDate);
        if (cdvFreshness.ageDays === null) return null;
        const statusText = cdvObsolete
            ? t('b2b_faenas.cdv_obsolete', { days: cdvFreshness.ageDays })
            : cdvFreshness.level === 'AGING_76_90' || cdvFreshness.level === 'AGING_61_75'
              ? t('b2b_faenas.cdv_aging', { days: cdvFreshness.ageDays })
              : t('b2b_faenas.cdv_valid', { days: cdvFreshness.ageDays });
        return formattedDate ? `${statusText} · ${formattedDate}` : statusText;
    }, [cdvFreshness, cdvObsolete, ownershipSummary?.cdvIssueDate, primaryTenure?.cdvIssueDate, t]);

    const block01HasException =
        cdvMissing ||
        cdvObsolete ||
        cdvFreshness.level === 'AGING_76_90' ||
        tenures.some((tn) => tn.concessionType === 'EXPLORATION') ||
        activeAlerts.some((a) => resolveAlertTargetTab(a) === 'DOMINIO' && a.severity === 'CRITICAL');

    // ── Bloque 02: Patente Minera (TGR) ──────────────────────────────────────────
    const rolVal = useMemo(() => {
        const fromTenures = Array.from(
            new Set(
                tenures
                    .map((tn) => tn.rolNacionalMinero?.trim())
                    .filter((v): v is string => Boolean(v))
            )
        );
        if (fromTenures.length > 0) return fromTenures.join(', ');
        return ownershipSummary?.rolNacionalMinero?.trim() || null;
    }, [ownershipSummary?.rolNacionalMinero, tenures]);

    const totalSurfaceAndClaims = useMemo(() => {
        let totalHa = 0;
        let hasHa = false;
        let totalPert = 0;
        let hasPert = false;
        for (const tn of tenures) {
            if (typeof tn.surfaceHa === 'number' && tn.surfaceHa > 0) {
                totalHa += tn.surfaceHa;
                hasHa = true;
            }
            const pert = tn.tgrCantidadPertenencias ?? tn.cantidadPertenencias;
            if (typeof pert === 'number' && pert > 0) {
                totalPert += pert;
                hasPert = true;
            }
        }
        const parts = [
            hasHa ? `${totalHa.toLocaleString(numberLocale)} ${t('b2b_faenas.unit_ha')}` : null,
            hasPert
                ? `${totalPert.toLocaleString(numberLocale)} ${t('b2b_faenas.unit_pert', 'pert.')}`
                : null,
        ].filter(Boolean);
        return parts.length > 0 ? parts.join(' · ') : null;
    }, [numberLocale, t, tenures]);

    const tgrPaidYears = useMemo(() => {
        const set = new Set<number>();
        for (const tn of tenures) {
            if (Array.isArray(tn.tgrPatentPaidYears)) {
                for (const y of tn.tgrPatentPaidYears) {
                    const n = Math.floor(Number(y));
                    if (Number.isInteger(n) && n >= 2000 && n <= 2100) set.add(n);
                }
            }
            if (typeof tn.tgrReceiptPaidYear === 'number') {
                const n = Math.floor(Number(tn.tgrReceiptPaidYear));
                if (Number.isInteger(n) && n >= 2000 && n <= 2100) set.add(n);
            }
        }
        return Array.from(set).sort((a, b) => a - b);
    }, [tenures]);

    const patentEval = evaluateTgrPatentClientStatus(tgrPaidYears);
    const hasTgrCert = tenures.some(
        (tn) =>
            Boolean(tn.tgrPatentCasSha256) &&
            tn.tgrDocumentSubtype !== 'COMPROBANTE_TRANSACCION'
    );
    const hasTgrReceipt = tenures.some(
        (tn) =>
            Boolean(tn.tgrReceiptCasSha256) ||
            (Boolean(tn.tgrPatentCasSha256) && tn.tgrDocumentSubtype === 'COMPROBANTE_TRANSACCION')
    );
    const hasBlock02Data = Boolean(rolVal || totalSurfaceAndClaims || hasTgrCert || hasTgrReceipt || patentEval.latestPaidYear !== null);

    const tgrAmparoDisplay = useMemo(() => {
        if (patentEval.latestPaidYear === null) return null;
        const fromCl =
            formatIsoToChileanDate(patentEval.coveredFrom) || `01-03-${patentEval.latestPaidYear}`;
        const untilCl =
            formatIsoToChileanDate(primaryTenure?.tgrPatentPeriodEndDate || patentEval.coveredUntil) ||
            `28-02-${patentEval.latestPaidYear + 1}`;
        const statusLabel =
            patentEval.status === 'OVERDUE'
                ? t('b2b_faenas.patent_diff_overdue', { year: patentEval.requiredYear })
                : t('b2b_faenas.patent_diff_valid', { year: patentEval.latestPaidYear });
        return `${statusLabel} (${fromCl} ➔ ${untilCl})`;
    }, [patentEval, primaryTenure?.tgrPatentPeriodEndDate, t]);

    const tgrDocsSummary = `${(hasTgrCert ? 1 : 0) + (hasTgrReceipt ? 1 : 0)}/2`;

    const block02HasException =
        patentEval.status === 'OVERDUE' ||
        patentEval.status === 'MISSING' ||
        !hasTgrCert ||
        activeAlerts.some((a) => resolveAlertTargetTab(a) === 'PATENTE' && a.severity === 'CRITICAL');

    // ── Bloque 03: Tipo de Uso / Contrato ────────────────────────────────────────
    const thirdPartyContract = primaryTenure?.thirdPartyContract || null;
    const hasExplicitOwnTenure =
        !thirdPartyContract &&
        Boolean(ownershipSummary?.isOwn || primaryTenure?.exploitationTitleType === 'OWNED');
    const hasAnyTenureRecord = Boolean(primaryTenure || thirdPartyContract || ownershipSummary?.isOwn);
    const isOwnUse = hasExplicitOwnTenure;
    const titleTypeCode =
        thirdPartyContract?.contractType || primaryTenure?.exploitationTitleType || null;
    const modalityDisplay = isOwnUse
        ? t('b2b_faenas.title_OWNED', 'PROPIO')
        : thirdPartyContract?.customTitleLabel ||
          (titleTypeCode ? t(`b2b_faenas.title_${titleTypeCode}`, titleTypeCode) : null);

    // Prohibido heredar titular CDV como otorgante de contrato tercero
    const grantorDisplay = isOwnUse
        ? ownershipSummary?.registeredOwnerName ||
          primaryTenure?.registeredOwnerName ||
          null
        : [
              thirdPartyContract?.grantorName?.trim() || null,
              thirdPartyContract?.grantorTaxId?.trim() || null,
          ]
              .filter(Boolean)
              .join(' · ') || null;

    const contractValidityDisplay = isOwnUse
        ? t('b2b_faenas.own_domain_validity', 'Dominio propio vigente')
        : thirdPartyContract?.isIndefinite
          ? `${thirdPartyContract.startDate ? `${formatIsoToChileanDate(thirdPartyContract.startDate)} ➔ ` : ''}${t('b2b_faenas.field_indefinite', 'INDEFINIDO')}`
          : [
                formatIsoToChileanDate(thirdPartyContract?.startDate),
                formatIsoToChileanDate(thirdPartyContract?.endDate),
            ]
                .filter(Boolean)
                .join(' ➔ ') || null;

    const activeRenewalIssue = useMemo(() => {
        const fromFinding = findings.find(
            (f) =>
                !isIssueStatusResolved(f.status) &&
                String(f.ruleCode || '').trim().toUpperCase() === 'RENEWAL_VERIFICATION_REQUIRED'
        );
        if (fromFinding) {
            return {
                id: fromFinding.findingId,
                title: formatIsoDatesInTextToChilean(fromFinding.title),
            };
        }
        const fromAlert = activeAlerts.find(
            (a) =>
                String(a.ruleCode || '').trim().toUpperCase() === 'RENEWAL_VERIFICATION_REQUIRED'
        );
        if (fromAlert) {
            return {
                id: fromAlert.findingId || fromAlert.alertId,
                title: formatIsoDatesInTextToChilean(fromAlert.title),
            };
        }
        return null;
    }, [activeAlerts, findings]);

    const contractExpired = !isOwnUse && isIsoDateExpired(thirdPartyContract?.endDate);
    const art169Blocked =
        !isOwnUse &&
        titleTypeCode === 'PURCHASE_OPTION_ART169' &&
        thirdPartyContract?.hipotecasInscribed !== true;
    const block03HasException =
        !hasAnyTenureRecord ||
        contractExpired ||
        art169Blocked ||
        Boolean(activeRenewalIssue) ||
        activeAlerts.some((a) => resolveAlertTargetTab(a) === 'TIPO_USO' && a.severity === 'CRITICAL');

    // ── Bloque 04: Permiso SERNAGEOMIN (PEC / DM + Plan de Cierre Ley 20.551) ────
    const instrumentSummaryDisplay = useMemo(() => {
        const catLabel = t(`b2b_faenas.instrument_subtype_${instrumentCat}`);
        const res = effectiveResolution ? `${t('b2b_faenas.field_resolution_prefix')} ${effectiveResolution}` : null;
        const tpm = effectiveTpm !== null ? `${effectiveTpm.toLocaleString(numberLocale)} ${t('b2b_faenas.unit_t_month')}` : null;
        return [catLabel, res, tpm].filter(Boolean).join(' · ') || null;
    }, [effectiveResolution, effectiveTpm, instrumentCat, numberLocale, t]);

    const closurePlanDisplay = useMemo(() => {
        const closureType =
            instrumentDigest?.closurePlanType || project.sernageomin?.closurePlanType || null;
        const closureRes =
            instrumentDigest?.closurePlanResolution ||
            project.sernageomin?.closurePlanResolution ||
            null;
        const closureExpCl = formatIsoToChileanDate(closurePlanExpiry);
        const typeLabel =
            closureType && closureType !== 'PENDING'
                ? t(`b2b_faenas.closure_${closureType}`)
                : null;
        const parts = [
            closureRes ? `${t('b2b_faenas.field_resolution_prefix')} ${closureRes}` : null,
            typeLabel,
            closureExpCl
                ? `${t('b2b_faenas.field_permit_expiry', 'Vencimiento')} ${closureExpCl}`
                : null,
        ].filter(Boolean);
        return parts.length > 0 ? parts.join(' · ') : null;
    }, [closurePlanExpiry, instrumentDigest, project.sernageomin, t]);

    const block04HasException =
        isInstrumentExpired ||
        isClosurePlanExpired ||
        !effectiveInstrumentExpiry ||
        !closurePlanDisplay ||
        activeAlerts.some(
            (a) => resolveAlertTargetTab(a) === 'INSTRUMENTO' && a.severity === 'CRITICAL'
        );

    // ── Bloque 05: Ubicación ─────────────────────────────────────────────────────
    const datumDisplay = primaryTenure?.crsDatum || (utmFormatted ? 'WGS84 / SIRGAS-Chile' : null);
    const exactCoordsDisplay = hasExactSiteCoords
        ? [
              utmFormatted ||
                  (project.geoFix
                      ? `${project.geoFix.lat.toFixed(5)}, ${project.geoFix.lng.toFixed(5)}`
                      : null),
              datumDisplay,
          ]
              .filter(Boolean)
              .join(' · ')
        : null;

    const elevationDisplay =
        hasExactSiteCoords && typeof elevationM === 'number' && Number.isFinite(elevationM)
            ? `${formatNum(Math.round(elevationM))} ${t('b2b_location.elevation_unit', 'm.s.n.m.')}${hipobariaActive ? ` · ${t('b2b_faenas.hipobaria_badge')}` : ''}`
            : null;

    const block05HasException =
        !hasExactSiteCoords ||
        hipobariaActive ||
        activeAlerts.some(
            (a) => resolveAlertTargetTab(a) === 'UBICACION' && a.severity === 'CRITICAL'
        );

    // ── Bloque 06 (Opcional): ENAMI ──────────────────────────────────────────────
    const enamiPadron = project.enamiPadron;
    const enamiSummary = project.enamiSummary;
    const enamiEffectiveTms =
        typeof enamiPadron?.authorizedMonthlyTms === 'number'
            ? enamiPadron.authorizedMonthlyTms
            : typeof enamiSummary?.totalMonthlyTms === 'number'
              ? enamiSummary.totalMonthlyTms
              : null;
    const enamiEffectiveExpiry =
        enamiPadron?.expiryDate || enamiSummary?.earliestExpiryDate || null;
    const hasEnamiLegalDocs = useMemo(
        () =>
            (legalDocuments || []).some((d) =>
                String(d.documentCategory || '').toUpperCase().startsWith('ENAMI_')
            ),
        [legalDocuments]
    );
    const showEnamiBlock = Boolean(
        enamiPadron?.enrolled ||
            (enamiPadron?.documents?.length ?? 0) > 0 ||
            Boolean(enamiPadron?.padronCasSha256) ||
            (enamiSummary?.activeContractCount ?? 0) > 0 ||
            hasEnamiLegalDocs
    );
    const enamiExpired = isIsoDateExpired(enamiEffectiveExpiry);
    const block06HasException =
        enamiExpired ||
        activeAlerts.some((a) => resolveAlertTargetTab(a) === 'ENAMI' && a.severity === 'CRITICAL');

    // ── Bloque 07 (Opcional): Compradores ────────────────────────────────────────
    const buyersSummary = project.buyersSummary ?? project.offtakeSummary;
    const offtakeDigests = useMemo(
        () =>
            digests.filter(
                (d) =>
                    d.documentCategory === 'PRIVATE_BUYER_CONTRACT' ||
                    d.documentCategory === 'MAQUILA_AGREEMENT'
            ),
        [digests]
    );
    const hasOfftakeLegalDocs = useMemo(
        () =>
            (legalDocuments || []).some((d) => {
                const cat = String(d.documentCategory || '').toUpperCase();
                return cat === 'PRIVATE_BUYER_CONTRACT' || cat === 'MAQUILA_AGREEMENT';
            }),
        [legalDocuments]
    );
    const showOfftakeBlock = Boolean(
        (buyersSummary?.activeContractCount ?? 0) > 0 ||
            (project.offtakeSummary?.activeContractCount ?? 0) > 0 ||
            offtakeDigests.length > 0 ||
            hasOfftakeLegalDocs
    );
    const offtakeBuyersDisplay = useMemo(() => {
        const names = new Set<string>();
        for (const b of buyersSummary?.buyers || []) {
            if (b.trim()) names.add(b.trim());
        }
        for (const b of project.offtakeSummary?.buyers || []) {
            if (b.trim()) names.add(b.trim());
        }
        for (const d of offtakeDigests) {
            if (d.buyerEntityName?.trim()) names.add(d.buyerEntityName.trim());
        }
        return Array.from(names).join(', ') || null;
    }, [buyersSummary?.buyers, offtakeDigests, project.offtakeSummary?.buyers]);

    const buyersEffectiveTms =
        typeof buyersSummary?.totalMonthlyTms === 'number'
            ? buyersSummary.totalMonthlyTms
            : typeof project.offtakeSummary?.totalMonthlyTms === 'number'
              ? project.offtakeSummary.totalMonthlyTms
              : null;

    const earliestOfftakeExpiry = useMemo(() => {
        if (buyersSummary?.earliestExpiryDate) {
            return buyersSummary.earliestExpiryDate;
        }
        if (project.offtakeSummary?.earliestExpiryDate) {
            return project.offtakeSummary.earliestExpiryDate;
        }
        const dates = offtakeDigests
            .flatMap((d) => d.extractedDeadlines || [])
            .map((dl) => dl.dueDate)
            .filter(Boolean)
            .sort();
        return dates[0] || null;
    }, [buyersSummary?.earliestExpiryDate, offtakeDigests, project.offtakeSummary?.earliestExpiryDate]);

    const operationalOfftakeHighlights = useMemo(() => {
        const highlights: string[] = [];
        for (const d of offtakeDigests) {
            for (const f of d.criticalFacts || []) {
                if (hidePrivateEconomicTerms && isPrivateCommercialFact(f)) {
                    continue;
                }
                if (isPrivateCommercialFact(f)) {
                    continue;
                }
                const val = f.editedValue || f.value;
                if (val) {
                    highlights.push(`${f.label}: ${val}${f.unit ? ` ${f.unit}` : ''}`);
                }
                if (highlights.length >= 3) break;
            }
            if (highlights.length >= 3) break;
        }
        return highlights.length > 0 ? highlights.join(' · ') : null;
    }, [hidePrivateEconomicTerms, offtakeDigests]);

    const offtakeExpired = isIsoDateExpired(earliestOfftakeExpiry);
    const block07HasException =
        offtakeExpired ||
        activeAlerts.some(
            (a) => resolveAlertTargetTab(a) === 'PODERES_COMPRA' && a.severity === 'CRITICAL'
        );

    // Prohibido caer a UID crudo: solo nombre humano real si está disponible
    const cleanManagerName = managerDisplayName?.trim() || null;

    const safeEditStatus: ProjectOperationalStatus =
        form?.operationalStatus === 'TEMP_SUSPENDED' || form?.operationalStatus === 'CLOSED'
            ? form.operationalStatus
            : 'ACTIVE';

    const editToggleLabel = isEditing
        ? t('core_common.report_close_edit', {
              title: t('b2b_faenas.sec_general'),
              defaultValue: 'Cerrar edición',
          })
        : t('core_common.report_edit_block', {
              title: t('b2b_faenas.sec_general'),
              defaultValue: 'Editar datos generales',
          });

    const criticalAlertsCount = overviewIssues.filter((a) => a.severity === 'CRITICAL').length;

    const realEligibility: OperationalEligibility = useMemo(
        () => resolveProjectRealEligibility(project, activeAlerts, findings),
        [activeAlerts, findings, project]
    );

    const eligibilityLabel =
        realEligibility === 'BLOCKED_LEGAL'
            ? t('b2b_faenas.eligibility_blocked_short')
            : realEligibility === 'ELIGIBLE_WITH_GAPS'
              ? t('b2b_faenas.eligibility_with_gaps_short')
              : realEligibility === 'DESIGN_ONLY'
                ? t('b2b_faenas.eligibility_design_short')
                : t('b2b_faenas.eligibility_eligible_short');

    const matrixRows: MatrixRowView[] = useMemo(() => {
        const openFindings = findings.filter((f) => !isIssueStatusResolved(f.status));
        const byPillarSummary = project.findingsSummary?.byPillar ?? null;
        const activeRuleCodes = new Set<string>([
            ...activeAlerts.map((a) => String(a.ruleCode || '').trim().toUpperCase()),
            ...openFindings.map((f) => String(f.ruleCode || '').trim().toUpperCase()),
        ]);
        const hasRule = (codes: string[]) => codes.some((c) => activeRuleCodes.has(c));

        const computeFallbackCompleteness = (
            bucketKey: PillarFindingsBucketKey,
            bucketFindingsCount: number
        ): {
            applicable: boolean;
            criticalPresent: number;
            criticalTotal: number;
            criticalMissing: number;
        } => {
            const checks: boolean[] = [];
            const push = (ok: boolean) => checks.push(Boolean(ok));

            if (bucketKey === 'P1_CDV') {
                const hasGlobalCdv = (legalDocuments || []).some(
                    (d) => d.documentCategory === 'CDV'
                );
                const hasCdvDoc = Boolean(
                    primaryTenure?.cdvIssueDate ||
                        primaryTenure?.cdvCasSha256 ||
                        primaryTenure?.cdvDownloadUrl ||
                        hasGlobalCdv
                );
                push(hasCdvDoc);
                push(
                    Boolean(primaryTenure?.cdvIssueDate) &&
                        cdvFreshness.level !== 'OBSOLETE_90D' &&
                        cdvFreshness.level !== 'MISSING'
                );
                push(Boolean(String(primaryTenure?.concessionName || '').trim()));
                push(
                    String(primaryTenure?.concessionType || 'EXPLOITATION').toUpperCase() ===
                        'EXPLOITATION'
                );
                push(Boolean(String(primaryTenure?.registeredOwnerName || '').trim()));
                push(
                    Boolean(
                        String(primaryTenure?.conservadorMinas || '').trim() &&
                            String(primaryTenure?.fojas || '').trim() &&
                            String(primaryTenure?.numero || '').trim() &&
                            primaryTenure?.anio
                    )
                );
                push(Boolean(String(primaryTenure?.commune || project.commune || '').trim()));
            } else if (bucketKey === 'P2_TGR') {
                const hasGlobalTgr = (legalDocuments || []).some(
                    (d) => d.documentCategory === 'PATENTE_TGR'
                );
                const hasCert = Boolean(primaryTenure?.tgrPatentCasSha256 || hasGlobalTgr);
                const hasRol = Boolean(
                    String(
                        primaryTenure?.rolNacionalMinero ||
                            instrumentDigest?.rolNacionalMinero ||
                            rolVal ||
                            ''
                    ).trim()
                );
                const hasSurfOrPert = Boolean(
                    (typeof primaryTenure?.surfaceHa === 'number' && primaryTenure.surfaceHa > 0) ||
                        (typeof primaryTenure?.cantidadPertenencias === 'number' &&
                            primaryTenure.cantidadPertenencias > 0) ||
                        totalSurfaceAndClaims
                );
                push(hasCert && !hasRule(['TGR_CERTIFICADO_MISSING']));
                push(hasRol && !hasRule(['ROL_NACIONAL_MINERO_MISSING']));
                push(!hasRule(['TGR_PATENT_OVERDUE', 'TGR_PATENT_MISSING']));
                push(hasSurfOrPert);
            } else if (bucketKey === 'P3_THIRD_PARTY') {
                const titleUpper = String(
                    primaryTenure?.exploitationTitleType || 'OWNED'
                ).toUpperCase();
                const needsThirdParty =
                    primaryTenure?.ownershipMatchStatus === 'THIRD_PARTY_REQUIRED' ||
                    titleUpper !== 'OWNED' ||
                    Boolean(thirdPartyContract);
                if (!needsThirdParty) {
                    return {
                        applicable: false,
                        criticalPresent: 0,
                        criticalTotal: 0,
                        criticalMissing: 0,
                    };
                }
                push(Boolean(thirdPartyContract));
                push(Boolean(String(thirdPartyContract?.grantorName || '').trim()));
                push(
                    Boolean(thirdPartyContract?.isIndefinite === true || thirdPartyContract?.endDate)
                );
                push(
                    Boolean(
                        thirdPartyContract?.patentPayerParty &&
                            String(thirdPartyContract.patentPayerParty).toUpperCase() !==
                                'UNSPECIFIED'
                    )
                );
                if (
                    titleUpper === 'PURCHASE_OPTION_ART169' ||
                    thirdPartyContract?.contractType === 'PURCHASE_OPTION_ART169'
                ) {
                    push(thirdPartyContract?.hipotecasInscribed === true);
                }
            } else if (bucketKey === 'P4_SERNAGEOMIN') {
                if (project.regulatoryStage === 'DESIGN_NO_EXPLOITATION') {
                    return {
                        applicable: false,
                        criticalPresent: 0,
                        criticalTotal: 0,
                        criticalMissing: 0,
                    };
                }
                const hasInst = Boolean(
                    sernaMeta?.resolutionCasSha256 ||
                        instrumentDigest?.casSha256 ||
                        effectiveResolution ||
                        effectiveInstrumentExpiry
                );
                const tpmNum = Number(effectiveTpm ?? 0);
                const closureTypeUpper = String(
                    sernaMeta?.closurePlanType || instrumentDigest?.closurePlanType || ''
                ).toUpperCase();
                const closureExempt = closureTypeUpper === 'EXEMPT_DM';
                const hasClosure =
                    closureExempt ||
                    Boolean(
                        sernaMeta?.closurePlanResolution ||
                            instrumentDigest?.closurePlanResolution ||
                            closurePlanExpiry
                    );
                push(hasInst && !hasRule(['INSTRUMENT_MISSING']));
                push(Boolean(String(effectiveResolution || '').trim()));
                push(Boolean(sernaMeta?.resolutionDate || instrumentDigest?.resolutionDate));
                push(
                    !hasRule([
                        'INSTRUMENT_EXPIRY_UNVERIFIED',
                        'INSTRUMENT_EXPIRED',
                        'INSTRUMENT_MISSING',
                    ]) && !isInstrumentExpired
                );
                push(tpmNum > 0 && !hasRule(['DM_EXCEEDS_1000_TPM_DS1_2024']));
                push(hasClosure && !hasRule(['CLOSURE_PLAN_MISSING']));
                if (!closureExempt && hasClosure) {
                    push(
                        !hasRule(['CLOSURE_PLAN_EXPIRY_UNVERIFIED', 'CLOSURE_PLAN_EXPIRED']) &&
                            !isClosurePlanExpired
                    );
                }
            } else if (bucketKey === 'P5_KYC') {
                const hasKycContext = Boolean(
                    enamiPadron?.corporateGoodStandingDate ||
                        enamiPadron?.legalRepPowersExpiryDate ||
                        hasRule(['INVALID_CHILEAN_RUT_MOD11', 'POWER_EXPIRED_90D']) ||
                        bucketFindingsCount > 0
                );
                if (!hasKycContext) {
                    return {
                        applicable: false,
                        criticalPresent: 0,
                        criticalTotal: 0,
                        criticalMissing: 0,
                    };
                }
                if (enamiPadron?.corporateGoodStandingDate || enamiPadron?.legalRepPowersExpiryDate) {
                    push(!hasRule(['ENAMI_CORP_CERT_EXPIRED_90D']));
                }
                if (hasRule(['INVALID_CHILEAN_RUT_MOD11', 'POWER_EXPIRED_90D'])) {
                    push(false);
                }
                if (checks.length === 0) {
                    push(bucketFindingsCount === 0);
                }
            } else if (bucketKey === 'P6_ENAMI') {
                if (!showEnamiBlock) {
                    return {
                        applicable: false,
                        criticalPresent: 0,
                        criticalTotal: 0,
                        criticalMissing: 0,
                    };
                }
                push(Boolean(String(enamiPadron?.padronNumber || '').trim()));
                push(Boolean(enamiEffectiveExpiry) && !hasRule(['ENAMI_PADRON_EXPIRED']) && !enamiExpired);
                push(Number(enamiEffectiveTms ?? 0) > 0);
                push(
                    Boolean(enamiPadron?.corporateGoodStandingDate) &&
                        !hasRule(['ENAMI_CORP_CERT_EXPIRED_90D'])
                );
            } else if (bucketKey === 'P7_COMPRADORES') {
                if (!showOfftakeBlock) {
                    return {
                        applicable: false,
                        criticalPresent: 0,
                        criticalTotal: 0,
                        criticalMissing: 0,
                    };
                }
                push(Boolean(offtakeBuyersDisplay));
                push(Boolean(earliestOfftakeExpiry));
                push(Number(buyersEffectiveTms ?? 0) > 0);
            } else if (bucketKey === 'UBICACION') {
                push(hasExactSiteCoords && !hasRule(['SITE_EXACT_COORDS_MISSING']));
                push(Boolean(String(project.commune || primaryTenure?.commune || '').trim()));
            }

            const criticalPresent = checks.filter(Boolean).length;
            const criticalTotal = checks.length;
            return {
                applicable: true,
                criticalPresent,
                criticalTotal,
                criticalMissing: Math.max(0, criticalTotal - criticalPresent),
            };
        };

        return MATRIX_ROWS_CONFIG.map((cfg) => {
            const bucket = byPillarSummary?.[cfg.bucket] ?? null;
            const bucketFindings = openFindings.filter((f) =>
                cfg.bucket === 'UBICACION'
                    ? f.remediationTab === 'UBICACION'
                    : cfg.pillarIds.includes(f.pillarId) || f.remediationTab === cfg.defaultTab
            );
            const bucketAlerts = activeAlerts.filter(
                (al) => resolveAlertTargetTab(al) === cfg.defaultTab
            );
            const findingConflictsCount = bucketFindings.filter((f) =>
                isConflictFindingKind(f.kind)
            ).length;
            const conflicts = Math.max(bucket?.conflicts ?? 0, findingConflictsCount);
            const fallbackStats = bucket
                ? null
                : computeFallbackCompleteness(cfg.bucket, bucketFindings.length);
            const criticalTotal = bucket?.criticalTotal ?? fallbackStats!.criticalTotal;
            const criticalPresent = bucket?.criticalPresent ?? fallbackStats!.criticalPresent;
            const criticalMissing = bucket?.criticalMissing ?? fallbackStats!.criticalMissing;
            const blockingCount =
                bucket?.blockingCount ??
                Math.max(
                    bucketFindings.filter((f) => f.blockingOperation).length,
                    bucketAlerts.filter((a) => a.blocking === true).length
                );
            const clarificationsPending =
                bucket?.clarificationsPending ??
                bucketFindings.filter((f) => f.status === 'CLARIFIED_PENDING_REVIEW').length;
            const applicable =
                bucket?.applicable !== undefined
                    ? bucket.applicable
                    : fallbackStats!.applicable ||
                      bucketFindings.length > 0 ||
                      bucketAlerts.length > 0;
            const priorityFinding =
                bucketFindings.find((f) => f.blockingOperation) ||
                bucketFindings.find((f) => f.severity === 'CRITICAL') ||
                bucketFindings[0] ||
                null;
            return {
                bucket: cfg.bucket,
                label: t(cfg.labelKey),
                criticalPresent,
                criticalTotal,
                criticalMissing,
                conflicts,
                blockingCount,
                clarificationsPending,
                applicable,
                remediationTab: (bucket?.remediationTab as FaenaTab) || cfg.defaultTab,
                focusFindingId: priorityFinding?.findingId ?? null,
            };
        });
    }, [
        activeAlerts,
        buyersEffectiveTms,
        cdvFreshness.level,
        closurePlanExpiry,
        earliestOfftakeExpiry,
        effectiveInstrumentExpiry,
        effectiveResolution,
        effectiveTpm,
        enamiEffectiveExpiry,
        enamiEffectiveTms,
        enamiExpired,
        enamiPadron?.corporateGoodStandingDate,
        enamiPadron?.legalRepPowersExpiryDate,
        enamiPadron?.padronNumber,
        findings,
        hasExactSiteCoords,
        instrumentDigest,
        isClosurePlanExpired,
        isInstrumentExpired,
        legalDocuments,
        offtakeBuyersDisplay,
        primaryTenure,
        project.commune,
        project.findingsSummary,
        project.regulatoryStage,
        rolVal,
        sernaMeta,
        showEnamiBlock,
        showOfftakeBlock,
        t,
        thirdPartyContract,
        totalSurfaceAndClaims,
    ]);

    const openTemporalConflicts = useMemo(
        () =>
            findings.filter(
                (f) =>
                    f.kind === 'CONFLICT_TEMPORAL_AMBIGUOUS' &&
                    !isIssueStatusResolved(f.status) &&
                    !resolvedConflictIds.includes(f.findingId)
            ),
        [findings, resolvedConflictIds]
    );

    const handleSelectConflictCandidate = (findingId: string, candidateIndex: number) => {
        if (readOnly) return;
        if (
            selectedConflict?.findingId === findingId &&
            selectedConflict.candidateIndex === candidateIndex
        ) {
            setSelectedConflict(null);
            setConflictKeyword('');
            return;
        }
        setSelectedConflict({ findingId, candidateIndex });
        setConflictKeyword('');
        setConflictNoticeId(null);
    };

    const handleConfirmConflictResolution = async (
        e: React.FormEvent,
        finding: PillarFinding,
        candidate: PillarFindingSource
    ) => {
        e.preventDefault();
        if (readOnly || conflictKeyword.trim().toUpperCase() !== 'ACTUALIZAR') return;
        setResolvingConflictId(finding.findingId);
        try {
            await onResolveTemporalConflict?.(finding, candidate, 'ACTUALIZAR');
            setResolvedConflictIds((prev) =>
                prev.includes(finding.findingId) ? prev : [...prev, finding.findingId]
            );
            setConflictNoticeId(finding.findingId);
            setSelectedConflict(null);
            setConflictKeyword('');
        } finally {
            setResolvingConflictId(null);
        }
    };

    return (
        <div className="flex flex-col lg:flex-row min-h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
            {/* 61.8% Área Mayor: Matriz de Completitud y Conflictos + Ficha Maestra + Bloques 01..07 */}
            <section className="w-full lg:w-[61.8%] min-w-0 bg-[#FFFFFF] dark:bg-[#000000] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-34">
                {/* Matriz de Completitud y Conflictos (8 filas hairline 1px, P1..P7 + UBICACIÓN) */}
                <section aria-label={t('b2b_faenas.sec_completeness_matrix')} className="space-y-fib-8">
                    <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                        <h2 className="text-body-main font-semibold uppercase tracking-wide text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {t('b2b_faenas.sec_completeness_matrix')}
                        </h2>
                        <span
                            data-testid="overview-real-eligibility"
                            className="inline-flex items-center gap-[6px] font-mono text-data-dense font-bold uppercase tabular-nums shrink-0"
                        >
                            <span
                                aria-hidden="true"
                                className={cn(
                                    'material-symbols-outlined text-[18px]',
                                    realEligibility === 'BLOCKED_LEGAL' ||
                                        realEligibility === 'ELIGIBLE_WITH_GAPS'
                                        ? 'text-[#C68346]'
                                        : realEligibility === 'ELIGIBLE'
                                          ? 'text-[#00AEEF]'
                                          : 'text-[#64748B] dark:text-[#8A93A6]'
                                )}
                            >
                                {realEligibility === 'ELIGIBLE'
                                    ? 'verified'
                                    : realEligibility === 'DESIGN_ONLY'
                                      ? 'architecture'
                                      : 'warning'}
                            </span>
                            <span className="text-[#0F172A] dark:text-[#F3F4F6]">
                                {eligibilityLabel}
                            </span>
                        </span>
                    </header>

                    <div className="overflow-x-auto">
                        <div className="min-w-[520px] divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                            <div className="grid grid-cols-[minmax(150px,1.4fr)_minmax(80px,0.7fr)_minmax(80px,0.7fr)_minmax(80px,0.7fr)_48px] gap-fib-8 py-fib-8 pl-fib-13 font-mono text-data-dense uppercase text-[#475569] dark:text-[#8A93A6]">
                                <span>{t('b2b_faenas.matrix_col_pillar')}</span>
                                <span className="text-right tabular-nums">
                                    {t('b2b_faenas.matrix_col_completeness')}
                                </span>
                                <span className="text-right tabular-nums">
                                    {t('b2b_faenas.matrix_col_conflicts')}
                                </span>
                                <span className="text-right tabular-nums">
                                    {t('b2b_faenas.matrix_col_clarifications')}
                                </span>
                                <span className="sr-only">{t('b2b_faenas.btn_go_remediate')}</span>
                            </div>

                            {matrixRows.map((row) => {
                                const hasException =
                                    row.applicable &&
                                    (row.criticalMissing > 0 ||
                                        row.conflicts > 0 ||
                                        row.blockingCount > 0);
                                const isVerified =
                                    row.applicable &&
                                    row.criticalMissing === 0 &&
                                    row.conflicts === 0 &&
                                    row.blockingCount === 0;
                                const isBlocking = row.blockingCount > 0;
                                return (
                                    <div
                                        key={row.bucket}
                                        data-testid={`matrix-row-${row.bucket}`}
                                        className={cn(
                                            'min-h-[48px] grid grid-cols-[minmax(150px,1.4fr)_minmax(80px,0.7fr)_minmax(80px,0.7fr)_minmax(80px,0.7fr)_48px] gap-fib-8 items-center pl-fib-13 border-l-[3px]',
                                            hasException
                                                ? 'border-l-[#C68346]'
                                                : 'border-l-transparent'
                                        )}
                                    >
                                        <div className="flex items-center gap-fib-8 min-w-0">
                                            {isBlocking ? (
                                                <span
                                                    aria-hidden="true"
                                                    className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0"
                                                >
                                                    warning
                                                </span>
                                            ) : isVerified ? (
                                                <span
                                                    aria-hidden="true"
                                                    className="material-symbols-outlined text-[18px] text-[#00AEEF] shrink-0"
                                                >
                                                    verified
                                                </span>
                                            ) : null}
                                            <span
                                                className={cn(
                                                    'font-mono text-data-dense font-semibold uppercase truncate',
                                                    row.applicable
                                                        ? 'text-[#0F172A] dark:text-[#F3F4F6]'
                                                        : 'text-[#64748B] dark:text-[#5A6072]'
                                                )}
                                            >
                                                {row.label}
                                            </span>
                                        </div>

                                        <span className="font-mono text-data-dense tabular-nums text-right text-[#0F172A] dark:text-[#F3F4F6]">
                                            {row.applicable
                                                ? `${row.criticalPresent}/${row.criticalTotal}`
                                                : '—'}
                                        </span>

                                        <span
                                            className={cn(
                                                'font-mono text-data-dense tabular-nums text-right',
                                                row.conflicts > 0
                                                    ? 'font-bold text-[#C68346]'
                                                    : 'text-[#475569] dark:text-[#8A93A6]'
                                            )}
                                        >
                                            {row.applicable ? row.conflicts : '—'}
                                        </span>

                                        <span className="font-mono text-data-dense tabular-nums text-right text-[#475569] dark:text-[#8A93A6]">
                                            {row.applicable ? row.clarificationsPending : '—'}
                                        </span>

                                        <button
                                            type="button"
                                            onClick={() =>
                                                jumpTo(row.remediationTab, row.focusFindingId)
                                            }
                                            title={t('b2b_faenas.matrix_jump_aria', {
                                                pillar: row.label,
                                            })}
                                            aria-label={t('b2b_faenas.matrix_jump_aria', {
                                                pillar: row.label,
                                            })}
                                            className={FLAT_ICON_BTN}
                                        >
                                            <span className="material-symbols-outlined text-[20px]">
                                                arrow_forward
                                            </span>
                                        </button>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                </section>

                {/* Conflictos Temporales Ambiguos — Resolución 1-clic con compuerta ACTUALIZAR */}
                {(openTemporalConflicts.length > 0 || conflictNoticeId !== null) && (
                    <section
                        aria-label={t('b2b_faenas.sec_temporal_conflicts')}
                        data-testid="temporal-conflicts-section"
                        className="space-y-fib-8"
                    >
                        <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] pl-fib-13 flex items-center justify-between gap-fib-8">
                            <h2 className="text-body-main font-semibold uppercase tracking-wide text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                {t('b2b_faenas.sec_temporal_conflicts')}
                            </h2>
                            <span className="inline-flex items-center gap-[6px] font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6] shrink-0">
                                {openTemporalConflicts.length > 0 ? (
                                    <span
                                        aria-hidden="true"
                                        className="material-symbols-outlined text-[18px] text-[#C68346]"
                                    >
                                        warning
                                    </span>
                                ) : (
                                    <span
                                        aria-hidden="true"
                                        className="material-symbols-outlined text-[18px] text-[#00AEEF]"
                                    >
                                        verified
                                    </span>
                                )}
                                <span>{openTemporalConflicts.length}</span>
                            </span>
                        </header>

                        {conflictNoticeId !== null && (
                            <div
                                data-testid="temporal-conflict-resolved-notice"
                                className="min-h-[48px] py-fib-8 pl-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#00AEEF] flex items-center gap-fib-8 font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6]"
                            >
                                <span
                                    aria-hidden="true"
                                    className="material-symbols-outlined text-[18px] text-[#00AEEF] shrink-0"
                                >
                                    verified
                                </span>
                                <span>{t('b2b_faenas.temporal_conflict_resolved_ok')}</span>
                            </div>
                        )}

                        {openTemporalConflicts.length > 0 && (
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                                {openTemporalConflicts.map((finding) => {
                                    const sources = finding.sources || [];
                                    const isGateOpen =
                                        !readOnly && selectedConflict?.findingId === finding.findingId;
                                    const selectedCandidate =
                                        isGateOpen && selectedConflict
                                            ? sources[selectedConflict.candidateIndex] || null
                                            : null;
                                    const isKeywordValid =
                                        conflictKeyword.trim().toUpperCase() === 'ACTUALIZAR';
                                    const isBusy = resolvingConflictId === finding.findingId;

                                    return (
                                        <div
                                            key={finding.findingId}
                                            data-testid={`temporal-conflict-${finding.findingId}`}
                                            className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] space-y-fib-13"
                                        >
                                            <div className="flex items-baseline justify-between gap-fib-13">
                                                <span className="text-body-main font-sans font-semibold text-[#0F172A] dark:text-[#F3F4F6] break-words">
                                                    {formatIsoDatesInTextToChilean(finding.title)}
                                                </span>
                                                <span className="font-mono text-data-dense text-[#475569] dark:text-[#8A93A6] shrink-0">
                                                    {resolveTemporalConflictFieldLabel(
                                                        finding.field,
                                                        t
                                                    )}
                                                </span>
                                            </div>

                                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                                {sources.map((src, idx) => {
                                                    const rawValue = src.value?.trim() || '';
                                                    const valueText = rawValue
                                                        ? formatIsoDatesInTextToChilean(rawValue)
                                                        : t(
                                                              'b2b_faenas.temporal_conflict_empty_value'
                                                          );
                                                    const pageLabel =
                                                        typeof src.sourcePage === 'number' &&
                                                        src.sourcePage > 0
                                                            ? t('b2b_faenas.temporal_conflict_page_short', {
                                                                  page: src.sourcePage,
                                                              })
                                                            : null;
                                                    const excerpt = truncateExcerpt(
                                                        src.verbatimExcerpt
                                                            ? formatIsoDatesInTextToChilean(
                                                                  src.verbatimExcerpt
                                                              )
                                                            : null
                                                    );
                                                    const isSelected =
                                                        isGateOpen &&
                                                        selectedConflict?.candidateIndex === idx;
                                                    const selectLabel = t(
                                                        'b2b_faenas.temporal_conflict_select_aria',
                                                        {
                                                            value: valueText,
                                                            page: pageLabel || '—',
                                                        }
                                                    );

                                                    return (
                                                        <div
                                                            key={`${finding.findingId}-src-${idx}`}
                                                            className={cn(
                                                                'min-h-[48px] py-fib-8 pl-fib-13 border-l-[3px] flex items-start justify-between gap-fib-13',
                                                                isSelected
                                                                    ? 'border-l-[#C68346] bg-[#F8FAFC] dark:bg-[#07090D]'
                                                                    : 'border-l-transparent'
                                                            )}
                                                        >
                                                            <div className="min-w-0 space-y-[4px]">
                                                                <div className="flex flex-wrap items-baseline gap-fib-8">
                                                                    <span className="font-mono text-body-main font-semibold tabular-nums text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                                                        {valueText}
                                                                    </span>
                                                                    {pageLabel && (
                                                                        <span className="font-mono text-data-dense font-bold tabular-nums text-[#C68346] shrink-0">
                                                                            {pageLabel}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                                {excerpt && (
                                                                    <p className="font-sans text-data-dense text-[#475569] dark:text-[#8A93A6] break-words">
                                                                        {excerpt}
                                                                    </p>
                                                                )}
                                                            </div>

                                                            {!readOnly && (
                                                                <button
                                                                    type="button"
                                                                    data-testid={`temporal-conflict-select-${finding.findingId}-${idx}`}
                                                                    onClick={() =>
                                                                        handleSelectConflictCandidate(
                                                                            finding.findingId,
                                                                            idx
                                                                        )
                                                                    }
                                                                    title={selectLabel}
                                                                    aria-label={selectLabel}
                                                                    aria-pressed={isSelected}
                                                                    className={cn(
                                                                        FLAT_ICON_BTN,
                                                                        'text-[#C68346] hover:opacity-80'
                                                                    )}
                                                                >
                                                                    <span className="material-symbols-outlined text-[20px]">
                                                                        check_circle
                                                                    </span>
                                                                </button>
                                                            )}
                                                        </div>
                                                    );
                                                })}
                                            </div>

                                            {isGateOpen && selectedCandidate && (
                                                <form
                                                    onSubmit={(e) =>
                                                        void handleConfirmConflictResolution(
                                                            e,
                                                            finding,
                                                            selectedCandidate
                                                        )
                                                    }
                                                    autoComplete="off"
                                                    spellCheck={false}
                                                    data-testid={`temporal-conflict-gate-${finding.findingId}`}
                                                    className="pl-fib-13 pt-fib-8 pb-fib-8 border-t border-l-[3px] border-t-[#E2E8F0] dark:border-t-[#12151C] border-l-[#C68346] bg-[#F8FAFC] dark:bg-[#07090D] flex flex-col sm:flex-row sm:items-end gap-fib-8"
                                                >
                                                    <div className="flex-1 min-w-0">
                                                        <label
                                                            htmlFor={`conflict-kw-${finding.findingId}`}
                                                            className={EDIT_LABEL_CLS}
                                                        >
                                                            {t('b2b_faenas.temporal_conflict_keyword_label')}
                                                        </label>
                                                        <input
                                                            id={`conflict-kw-${finding.findingId}`}
                                                            data-testid={`temporal-conflict-keyword-input-${finding.findingId}`}
                                                            type="text"
                                                            value={conflictKeyword}
                                                            onChange={(e) =>
                                                                setConflictKeyword(e.target.value)
                                                            }
                                                            placeholder="ACTUALIZAR"
                                                            autoComplete="off"
                                                            spellCheck={false}
                                                            disabled={isBusy}
                                                            className={EDIT_INPUT_CLS}
                                                        />
                                                    </div>

                                                    <div className="flex items-center gap-fib-8 shrink-0">
                                                        <button
                                                            type="submit"
                                                            data-testid={`temporal-conflict-confirm-btn-${finding.findingId}`}
                                                            disabled={!isKeywordValid || isBusy}
                                                            aria-label={t(
                                                                'b2b_faenas.temporal_conflict_confirm_aria'
                                                            )}
                                                            className={FAENAS_PRIMARY_BTN}
                                                        >
                                                            <span>ACTUALIZAR</span>
                                                        </button>
                                                        <button
                                                            type="button"
                                                            disabled={isBusy}
                                                            onClick={() => {
                                                                setSelectedConflict(null);
                                                                setConflictKeyword('');
                                                            }}
                                                            title={t(
                                                                'b2b_faenas.temporal_conflict_cancel_aria'
                                                            )}
                                                            aria-label={t(
                                                                'b2b_faenas.temporal_conflict_cancel_aria'
                                                            )}
                                                            className={FLAT_ICON_BTN}
                                                        >
                                                            <span className="material-symbols-outlined text-[20px]">
                                                                close
                                                            </span>
                                                        </button>
                                                    </div>
                                                </form>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </section>
                )}

                {/* Datos Maestros Operativos + Edición Quirúrgica por Lápiz */}
                <section className="space-y-fib-8">
                    <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                        <h2 className="text-body-main font-semibold uppercase tracking-wide text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {t('b2b_faenas.sec_general')}
                        </h2>
                        {canEditBlock && (
                            <button
                                type="button"
                                onClick={() => onToggleEdit?.()}
                                title={editToggleLabel}
                                aria-label={editToggleLabel}
                                className={cn(
                                    FLAT_ICON_BTN,
                                    isEditing && 'text-[#C68346]'
                                )}
                            >
                                <span className="material-symbols-outlined text-[20px]">
                                    {isEditing ? 'close' : 'edit'}
                                </span>
                            </button>
                        )}
                    </header>

                    {!isEditing || !canEditBlock || !form || !setForm ? (
                        <div>
                            <FaenaSpecRow
                                label={t('b2b_faenas.field_name')}
                                value={project.projectName}
                                mono={false}
                            />
                            {project.projectCode && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.field_code')}
                                    value={project.projectCode}
                                    copyable
                                />
                            )}
                            {(project.mineralTargets || []).length > 0 && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.field_mineral')}
                                    value={(project.mineralTargets || []).join(', ')}
                                    mono={false}
                                />
                            )}
                            {cleanManagerName && (
                                <FaenaSpecRow
                                    label={t(
                                        'b2b_faenas.field_primary_mgr',
                                        'Responsable de Operaciones'
                                    )}
                                    value={cleanManagerName}
                                    mono={false}
                                />
                            )}
                            <FaenaSpecRow
                                label={t('b2b_faenas.field_status')}
                                value={t(`b2b_faenas.status_${project.operationalStatus}`)}
                                exception={
                                    project.operationalStatus === 'ACTIVE' ? null : 'critical'
                                }
                            />
                        </div>
                    ) : (
                        <form
                            onSubmit={onSubmit}
                            autoComplete="off"
                            spellCheck={false}
                            className="space-y-fib-13 pt-fib-8"
                        >
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-fib-13">
                                <div>
                                    <label htmlFor="edit_site_name" className={EDIT_LABEL_CLS}>
                                        {t('b2b_faenas.field_name')}
                                    </label>
                                    <input
                                        id="edit_site_name"
                                        type="text"
                                        required
                                        value={form.projectName}
                                        onChange={(e) =>
                                            setForm((p) => ({ ...p, projectName: e.target.value }))
                                        }
                                        autoComplete="off"
                                        spellCheck={false}
                                        className={EDIT_INPUT_CLS}
                                    />
                                </div>
                                <div>
                                    <label htmlFor="edit_site_code" className={EDIT_LABEL_CLS}>
                                        {t('b2b_faenas.field_code')}
                                    </label>
                                    <input
                                        id="edit_site_code"
                                        type="text"
                                        value={form.projectCode}
                                        onChange={(e) =>
                                            setForm((p) => ({ ...p, projectCode: e.target.value }))
                                        }
                                        placeholder={t('b2b_faenas.ph_site_code')}
                                        autoComplete="off"
                                        spellCheck={false}
                                        className={EDIT_INPUT_CLS}
                                    />
                                </div>
                                <div>
                                    <label htmlFor="edit_site_mineral" className={EDIT_LABEL_CLS}>
                                        {t('b2b_faenas.field_mineral')}
                                    </label>
                                    <input
                                        id="edit_site_mineral"
                                        type="text"
                                        value={form.mineralTargets}
                                        onChange={(e) =>
                                            setForm((p) => ({
                                                ...p,
                                                mineralTargets: e.target.value,
                                            }))
                                        }
                                        placeholder={t('b2b_faenas.ph_mineral')}
                                        autoComplete="off"
                                        spellCheck={false}
                                        className={EDIT_INPUT_CLS}
                                    />
                                </div>
                                <div>
                                    <label htmlFor="edit_site_status" className={EDIT_LABEL_CLS}>
                                        {t('b2b_faenas.field_status')}
                                    </label>
                                    <select
                                        id="edit_site_status"
                                        value={safeEditStatus}
                                        onChange={(e) =>
                                            setForm((p) => ({
                                                ...p,
                                                operationalStatus: e.target
                                                    .value as ProjectOperationalStatus,
                                            }))
                                        }
                                        className={EDIT_INPUT_CLS}
                                    >
                                        <option value="ACTIVE">
                                            {t('b2b_faenas.status_ACTIVE')}
                                        </option>
                                        <option value="TEMP_SUSPENDED">
                                            {t('b2b_faenas.status_TEMP_SUSPENDED')}
                                        </option>
                                        <option value="CLOSED">
                                            {t('b2b_faenas.status_CLOSED')}
                                        </option>
                                    </select>
                                </div>
                            </div>

                            <div className="flex justify-end pt-fib-8">
                                <button type="submit" className={FAENAS_PRIMARY_BTN}>
                                    {t('b2b_faenas.btn_save_site')}
                                </button>
                            </div>
                        </form>
                    )}
                </section>

                {/* 01 · DOMINIO VIGENTE (CDV) */}
                <section>
                    <OverviewSectionHeader
                        code="01"
                        title={t('b2b_faenas.overview_block_01', '01 · DOMINIO VIGENTE (CDV)')}
                        targetTab="DOMINIO"
                        onNavigateTab={onNavigateTab}
                        jumpLabel={t('b2b_faenas.tab_dominio')}
                        hasException={block01HasException}
                    />
                    {!hasBlock01Data ? (
                        <FaenaSpecRow
                            label={t('b2b_faenas.sec_dominio')}
                            value={null}
                            exception="critical"
                        />
                    ) : (
                        <div>
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_name')}
                                value={concessionAndInscription}
                                mono={false}
                            />
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_owner_name')}
                                value={cdvOwnerDisplay}
                                mono={false}
                            />
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_cdv_status')}
                                value={cdvAgeDisplay}
                                exception={
                                    cdvMissing || cdvObsolete || cdvFreshness.level === 'AGING_76_90'
                                        ? 'critical'
                                        : null
                                }
                            />
                        </div>
                    )}
                </section>

                {/* 02 · PATENTE MINERA (TGR) */}
                <section>
                    <OverviewSectionHeader
                        code="02"
                        title={t('b2b_faenas.overview_block_02', '02 · PATENTE MINERA (TGR)')}
                        targetTab="PATENTE"
                        onNavigateTab={onNavigateTab}
                        jumpLabel={t('b2b_faenas.tab_patente')}
                        hasException={block02HasException}
                    />
                    {!hasBlock02Data ? (
                        <FaenaSpecRow
                            label={t('b2b_faenas.sec_patente')}
                            value={null}
                            exception="critical"
                        />
                    ) : (
                        <div>
                            <FaenaSpecRow
                                label={t('b2b_faenas.tenure_rol')}
                                value={
                                    [rolVal, totalSurfaceAndClaims].filter(Boolean).join(' · ') ||
                                    null
                                }
                                copyable={Boolean(rolVal)}
                            />
                            <FaenaSpecRow
                                label={t('b2b_faenas.patent_last_year_amparo')}
                                value={tgrAmparoDisplay}
                                exception={
                                    patentEval.status === 'OVERDUE' || patentEval.status === 'MISSING'
                                        ? 'critical'
                                        : null
                                }
                            />
                            <FaenaSpecRow
                                label={t('b2b_faenas.overview_tgr_completeness', 'Completitud TGR')}
                                value={tgrDocsSummary}
                                exception={!hasTgrCert || !hasTgrReceipt ? 'attention' : null}
                            />
                        </div>
                    )}
                </section>

                {/* 03 · TIPO DE USO / CONTRATO */}
                <section>
                    <OverviewSectionHeader
                        code="03"
                        title={t('b2b_faenas.overview_block_03', '03 · TIPO DE USO / CONTRATO')}
                        targetTab="TIPO_USO"
                        onNavigateTab={onNavigateTab}
                        jumpLabel={t('b2b_faenas.tab_tipo_uso')}
                        hasException={block03HasException}
                    />
                    <div>
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_title_type')}
                            value={modalityDisplay}
                            exception={!hasAnyTenureRecord ? 'critical' : null}
                        />
                        {grantorDisplay && (
                            <FaenaSpecRow
                                label={t('b2b_faenas.field_grantor')}
                                value={grantorDisplay}
                                mono={false}
                            />
                        )}
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_contract_validity')}
                            value={contractValidityDisplay}
                            exception={
                                !hasAnyTenureRecord ||
                                contractExpired ||
                                art169Blocked ||
                                Boolean(activeRenewalIssue)
                                    ? 'critical'
                                    : null
                            }
                            action={
                                activeRenewalIssue && (onJumpToTab || onNavigateTab) ? (
                                    <button
                                        type="button"
                                        data-testid="overview-renewal-jump-btn"
                                        onClick={() =>
                                            jumpTo('TIPO_USO', activeRenewalIssue.id)
                                        }
                                        title={t('b2b_faenas.confirm_renewal_btn')}
                                        aria-label={t('b2b_faenas.confirm_renewal_btn')}
                                        className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                    >
                                        <span className="material-symbols-outlined text-[20px]">
                                            autorenew
                                        </span>
                                    </button>
                                ) : undefined
                            }
                        />
                        {activeRenewalIssue && (
                            <div
                                data-testid="overview-renewal-verification-row"
                                className="min-h-[48px] pl-fib-13 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] border-l-[#C68346] flex items-center justify-between gap-fib-13"
                            >
                                <div className="flex items-center gap-fib-8 min-w-0">
                                    <span
                                        aria-hidden="true"
                                        className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0"
                                    >
                                        autorenew
                                    </span>
                                    <span className="font-mono text-data-dense font-semibold text-[#0F172A] dark:text-[#F3F4F6] break-words">
                                        {activeRenewalIssue.title ||
                                            t('b2b_faenas.renewal_verification_required_banner')}
                                    </span>
                                </div>
                                {(onJumpToTab || onNavigateTab) && (
                                    <button
                                        type="button"
                                        onClick={() =>
                                            jumpTo('TIPO_USO', activeRenewalIssue.id)
                                        }
                                        title={t('b2b_faenas.confirm_renewal_btn')}
                                        aria-label={t('b2b_faenas.confirm_renewal_btn')}
                                        className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                                    >
                                        <span className="material-symbols-outlined text-[20px]">
                                            arrow_forward
                                        </span>
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                </section>

                {/* 04 · PERMISO SERNAGEOMIN (PEC / DM + Plan de Cierre Ley 20.551) */}
                <section>
                    <OverviewSectionHeader
                        code="04"
                        title={t(
                            'b2b_faenas.overview_block_04',
                            '04 · PERMISO SERNAGEOMIN (PEC / DM)'
                        )}
                        targetTab="INSTRUMENTO"
                        onNavigateTab={onNavigateTab}
                        jumpLabel={t('b2b_faenas.tab_sernageomin')}
                        hasException={block04HasException}
                    />
                    <div>
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_instrument')}
                            value={instrumentSummaryDisplay}
                        />
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_permit_expiry')}
                            value={formatIsoToChileanDate(effectiveInstrumentExpiry)}
                            exception={
                                isInstrumentExpired || !effectiveInstrumentExpiry
                                    ? 'critical'
                                    : null
                            }
                        />
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_closure_plan', 'Plan de Cierre (Ley 20.551)')}
                            value={closurePlanDisplay}
                            exception={
                                isClosurePlanExpired || !closurePlanDisplay
                                    ? 'critical'
                                    : null
                            }
                        />
                    </div>
                </section>

                {/* 05 · UBICACIÓN (solo datos reales, cero prosa instructiva) */}
                <section>
                    <OverviewSectionHeader
                        code="05"
                        title={t('b2b_faenas.overview_block_05', '05 · UBICACIÓN')}
                        targetTab="UBICACION"
                        onNavigateTab={onNavigateTab}
                        jumpLabel={t('b2b_faenas.tab_ubicacion')}
                        hasException={block05HasException}
                    />
                    <div>
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_commune')}
                            value={
                                [project.commune, project.region].filter(Boolean).join(', ') || null
                            }
                            mono={false}
                        />
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_utm')}
                            value={exactCoordsDisplay}
                            copyable={hasExactSiteCoords}
                            fallback={t('core_common.pending_record', '[Pendiente de registro]')}
                            exception={!hasExactSiteCoords ? 'critical' : null}
                        />
                        {elevationDisplay && (
                            <FaenaSpecRow
                                label={t('b2b_faenas.field_elevation')}
                                value={elevationDisplay}
                                exception={hipobariaActive ? 'attention' : null}
                            />
                        )}
                    </div>
                </section>

                {/* 06 · ENAMI (Condicional) */}
                {showEnamiBlock && (
                    <section>
                        <OverviewSectionHeader
                            code="06"
                            title={t('b2b_faenas.overview_block_06', '06 · ENAMI')}
                            targetTab="ENAMI"
                            onNavigateTab={onNavigateTab}
                            jumpLabel={t('b2b_faenas.tab_enami', 'ENAMI')}
                            hasException={block06HasException}
                        />
                        <div>
                            <FaenaSpecRow
                                label={t('b2b_faenas.enami_padron_number', 'N° Padrón y Estado')}
                                value={
                                    [
                                        enamiPadron?.padronNumber?.trim() || null,
                                        formatIsoToChileanDate(enamiEffectiveExpiry),
                                    ]
                                        .filter(Boolean)
                                        .join(' · ') || null
                                }
                                copyable={Boolean(enamiPadron?.padronNumber?.trim())}
                                exception={enamiExpired ? 'critical' : null}
                            />
                            {enamiEffectiveTms !== null && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.enami_quota_tms', 'Cuota Autorizada')}
                                    value={`${formatNum(enamiEffectiveTms)} ${t('b2b_faenas.unit_tms_month')}`}
                                />
                            )}
                        </div>
                    </section>
                )}

                {/* 07 · COMPRADORES (Condicional) */}
                {showOfftakeBlock && (
                    <section>
                        <OverviewSectionHeader
                            code="07"
                            title={t('b2b_faenas.overview_block_07', '07 · COMPRADORES')}
                            targetTab="PODERES_COMPRA"
                            onNavigateTab={onNavigateTab}
                            jumpLabel={t('b2b_faenas.tab_poderes_compra', 'COMPRADORES')}
                            hasException={block07HasException}
                        />
                        <div>
                            <FaenaSpecRow
                                label={t('b2b_faenas.offtake_buyers', 'Comprador(es)')}
                                value={offtakeBuyersDisplay}
                                mono={false}
                            />
                            {buyersEffectiveTms !== null && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.offtake_quota_tms', 'Cuota Comprometida')}
                                    value={`${formatNum(buyersEffectiveTms)} ${t('b2b_faenas.unit_tms_month')}`}
                                />
                            )}
                            {earliestOfftakeExpiry && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.offtake_next_expiry', 'Próximo Vencimiento')}
                                    value={formatIsoToChileanDate(earliestOfftakeExpiry)}
                                    exception={offtakeExpired ? 'critical' : null}
                                />
                            )}
                            {operationalOfftakeHighlights && (
                                <FaenaSpecRow
                                    label={t('b2b_faenas.offtake_operational_cuts', 'Cortes Operativos')}
                                    value={operationalOfftakeHighlights}
                                    mono={false}
                                />
                            )}
                        </div>
                    </section>
                )}
            </section>

            {/* 38.2% Panel Derecho: Mesa Única de Alertas */}
            <aside className="w-full lg:w-[38.2%] min-w-0 lg:border-l border-t lg:border-t-0 border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-13">
                <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                    <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_faenas.sec_alerts')}
                    </h2>
                    {overviewIssues.length > 0 && (
                        <span className="inline-flex items-center gap-[6px] font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                            {criticalAlertsCount > 0 && (
                                <span
                                    aria-hidden="true"
                                    className="material-symbols-outlined text-[18px] text-[#C68346]"
                                >
                                    warning
                                </span>
                            )}
                            <span>{overviewIssues.length}</span>
                        </span>
                    )}
                </header>

                {overviewIssues.length === 0 ? (
                    <p className="py-fib-13 font-mono text-body-main text-[#475569] dark:text-[#94A3B8]">
                        {t('b2b_faenas.no_alerts')}
                    </p>
                ) : (
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                        {overviewIssues.map((al) => {
                            const isCrit = al.severity === 'CRITICAL';
                            const isAtt = al.severity === 'ATTENTION';
                            const days =
                                typeof al.daysRemaining === 'number' ? al.daysRemaining : null;
                            const isOverdue = days !== null && days < 0;
                            const dueText = formatIsoToChileanDate(al.dueDate) || '';

                            const timingParts: string[] = [];
                            if (dueText) timingParts.push(dueText);
                            if (isOverdue && days !== null) {
                                timingParts.push(
                                    t('b2b_faenas.days_overdue', { days: Math.abs(days) })
                                );
                            } else if (days !== null && days >= 0) {
                                timingParts.push(t('b2b_faenas.days_remaining', { days }));
                            }
                            const timingLabel = timingParts.join(' · ');

                            return (
                                <div
                                    key={al.id}
                                    className={cn(
                                        'pl-fib-13 py-fib-13 border-l-[3px] flex items-center justify-between gap-fib-8',
                                        isCrit || isAtt
                                            ? 'border-l-[#C68346]'
                                            : 'border-l-transparent'
                                    )}
                                >
                                    <div className="min-w-0 space-y-[4px]">
                                        <div className="flex items-start gap-fib-8">
                                            {isCrit && (
                                                <span
                                                    aria-hidden="true"
                                                    className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0 mt-[2px]"
                                                >
                                                    warning
                                                </span>
                                            )}
                                            <span className="text-body-main font-sans font-medium text-[#0F172A] dark:text-[#F3F4F6] leading-snug break-words">
                                                {al.title}
                                            </span>
                                        </div>
                                        {timingLabel && (
                                            <div className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                                                {timingLabel}
                                            </div>
                                        )}
                                    </div>

                                    {(onJumpToTab || onNavigateTab) && al.targetTab && (
                                        <button
                                            type="button"
                                            onClick={() =>
                                                jumpTo(al.targetTab!, al.focusFindingId)
                                            }
                                            title={t('b2b_faenas.btn_go_remediate')}
                                            aria-label={t('b2b_faenas.btn_go_remediate')}
                                            className={FLAT_ICON_BTN}
                                        >
                                            <span className="material-symbols-outlined text-[20px]">
                                                arrow_forward
                                            </span>
                                        </button>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </aside>
        </div>
    );
};

export default FaenaOverviewTab;
