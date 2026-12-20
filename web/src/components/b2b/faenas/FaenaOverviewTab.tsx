import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import type {
    ComplianceAlert,
    DynamicContractDigest,
    MiningProjectProfile,
    MiningTenure,
    OperationalEligibility,
    ProjectOperationalStatus,
} from '../../../contracts/mining-projects.contracts';
import {
    computeDaysUntilIso,
    deriveInstrumentExpiryLocal,
    evaluateCdvFreshness,
    evaluateTgrPatentClientStatus,
    extractUtmFromProject,
    FAENAS_PRIMARY_BTN,
    formatIsoToChileanDate,
    isIsoDateExpired,
    isPrivateCommercialFact,
    resolveInstrumentCategory,
    type FaenaTab,
    type GeneralFormState,
} from './faenasFormTypes';
import { FaenaSpecRow } from './FaenaSpecRow';

export interface FaenaOverviewTabProps {
    project: MiningProjectProfile;
    tenures?: MiningTenure[];
    alerts?: ComplianceAlert[];
    digests?: DynamicContractDigest[];
    readOnly?: boolean;
    hidePrivateEconomicTerms?: boolean;
    managerDisplayName?: string | null;
    isEditing?: boolean;
    onToggleEdit?: () => void;
    onNavigateTab?: (tab: FaenaTab) => void;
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

export function resolveAlertTargetTab(al: ComplianceAlert): FaenaTab | null {
    if (al.remediationTab) return al.remediationTab as FaenaTab;
    const rule = String(al.ruleCode || '').toUpperCase();
    if (al.category === 'ENAMI_PADRON' || rule.startsWith('ENAMI_')) {
        return 'ENAMI';
    }
    if (
        al.category === 'BUYER_CONTRACT_DEADLINE' ||
        rule.startsWith('COMERCIAL_') ||
        rule.startsWith('OFFTAKE_')
    ) {
        return 'PODERES_COMPRA';
    }
    if (
        al.category === 'TGR_PATENT' ||
        rule.startsWith('TGR_') ||
        rule.startsWith('ROL_') ||
        rule === 'CROSS_PILLAR_ROL_CONFLICT'
    ) {
        return 'PATENTE';
    }
    if (
        al.category === 'CDV_ENAMI_AGING' ||
        al.category === 'CONCESSION_STATUS' ||
        rule.startsWith('CDV_')
    ) {
        return 'DOMINIO';
    }
    if (
        al.category === 'THIRD_PARTY_CONTRACT' ||
        al.category === 'THIRD_PARTY_TITLE' ||
        rule.startsWith('THIRD_PARTY_') ||
        rule.startsWith('ART169_')
    ) {
        return 'TIPO_USO';
    }
    if (
        al.category === 'SERNAGEOMIN_RESOLUTION' ||
        rule.startsWith('INSTRUMENT_') ||
        rule === 'CLOSURE_PLAN_EXPIRED'
    ) {
        return 'INSTRUMENTO';
    }
    if (
        al.category === 'DS594_HYPOBARIA' ||
        al.category === 'SITE_LOCATION' ||
        rule === 'SITE_EXACT_COORDS_MISSING' ||
        rule === 'CROSS_PILLAR_COMMUNE_CONFLICT'
    ) {
        return 'UBICACION';
    }
    if (al.category === 'CROSS_PILLAR_CONFLICT') {
        return 'PATENTE';
    }
    return null;
}

export function resolveProjectRealEligibility(
    project: MiningProjectProfile,
    alerts: ComplianceAlert[] = []
): OperationalEligibility {
    const active = alerts.filter((a) => a.status !== 'RESOLVED');
    const summaryTop = Array.isArray(project.alertsSummary?.topAlerts)
        ? project.alertsSummary.topAlerts
        : [];

    const derivedExpiry = deriveInstrumentExpiryLocal({
        explicitExpiryDate:
            project.instrumentSummary?.expiryDate ||
            project.instrumentDigest?.expiryDate ||
            project.sernageomin?.expiryDate ||
            null,
        resolutionDate:
            project.instrumentDigest?.resolutionDate ||
            project.sernageomin?.resolutionDate ||
            null,
        notificationDate:
            project.instrumentDigest?.art21NoticeDate ||
            project.sernageomin?.art21NoticeDate ||
            null,
        usefulLifeYears: project.instrumentDigest?.usefulLifeYears ?? null,
    }).expiryDate;

    const isClosurePlanExpired =
        isIsoDateExpired(project.instrumentDigest?.closurePlanExpiryDate) ||
        isIsoDateExpired(project.sernageomin?.closurePlanExpiryDate);

    const hasRealExpiryOrBlocking =
        isIsoDateExpired(project.effectiveLegalExpiryDate) ||
        isIsoDateExpired(project.instrumentSummary?.expiryDate) ||
        isIsoDateExpired(project.instrumentDigest?.expiryDate) ||
        isIsoDateExpired(project.sernageomin?.expiryDate) ||
        isIsoDateExpired(derivedExpiry) ||
        isClosurePlanExpired ||
        Boolean(project.instrumentSummary?.isExpired) ||
        project.operationalStatus === 'TITLE_EXPIRED' ||
        active.some(
            (a) =>
                a.blocking === true ||
                a.ruleCode === 'INSTRUMENT_EXPIRED' ||
                a.ruleCode === 'INSTRUMENT_EXPIRY_UNVERIFIED' ||
                a.ruleCode === 'CLOSURE_PLAN_EXPIRED'
        ) ||
        summaryTop.some(
            (a) =>
                a.blocking === true ||
                a.ruleCode === 'INSTRUMENT_EXPIRED' ||
                a.ruleCode === 'INSTRUMENT_EXPIRY_UNVERIFIED' ||
                a.ruleCode === 'CLOSURE_PLAN_EXPIRED'
        ) ||
        (project.alertsSummary?.blockingCount ?? 0) > 0;

    const explicit =
        project.operationalEligibility || project.alertsSummary?.operationalEligibility;

    if (hasRealExpiryOrBlocking || explicit === 'BLOCKED_LEGAL') {
        return 'BLOCKED_LEGAL';
    }
    if (
        project.regulatoryStage === 'DESIGN_NO_EXPLOITATION' ||
        explicit === 'DESIGN_ONLY'
    ) {
        return 'DESIGN_ONLY';
    }
    return 'ELIGIBLE';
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
    digests = [],
    readOnly = false,
    hidePrivateEconomicTerms = false,
    managerDisplayName = null,
    isEditing = false,
    onToggleEdit,
    onNavigateTab,
    form,
    setForm,
    onSubmit,
}) => {
    const { t } = useTranslation();
    const primaryTenure = tenures[0] || null;
    const instrumentCat = resolveInstrumentCategory(project);
    const utmFormatted = extractUtmFromProject(project);
    const elevationM = project.elevationM;
    const instrumentDigest = project.instrumentDigest;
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
    const derivedInstrumentExpiry = deriveInstrumentExpiryLocal({
        explicitExpiryDate:
            instrumentDigest?.expiryDate ||
            project.instrumentSummary?.expiryDate ||
            project.sernageomin?.expiryDate ||
            null,
        resolutionDate:
            instrumentDigest?.resolutionDate ||
            project.sernageomin?.resolutionDate ||
            null,
        notificationDate:
            instrumentDigest?.art21NoticeDate ||
            project.sernageomin?.art21NoticeDate ||
            null,
        usefulLifeYears: instrumentDigest?.usefulLifeYears ?? null,
    }).expiryDate;
    const effectiveInstrumentExpiry =
        instrumentDigest?.expiryDate ||
        project.instrumentSummary?.expiryDate ||
        project.sernageomin?.expiryDate ||
        derivedInstrumentExpiry ||
        null;

    const closurePlanExpiry =
        instrumentDigest?.closurePlanExpiryDate ||
        project.sernageomin?.closurePlanExpiryDate ||
        null;
    const isClosurePlanExpired = isIsoDateExpired(closurePlanExpiry);

    const isInstrumentExpired =
        Boolean(project.instrumentSummary?.isExpired) ||
        isIsoDateExpired(effectiveInstrumentExpiry);

    const activeAlerts = useMemo(() => {
        const list = alerts.filter((a) => a.status !== 'RESOLVED');
        const merged = [...list];

        const hasInstrumentExpiryAlert = merged.some(
            (a) =>
                a.ruleCode === 'INSTRUMENT_EXPIRED' ||
                a.ruleCode === 'INSTRUMENT_EXPIRY_UNVERIFIED'
        );
        if (isInstrumentExpired && !hasInstrumentExpiryAlert) {
            merged.push({
                alertId: 'synthetic-instrument-expired',
                tenantId: project.tenantId,
                projectId: project.projectId,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'INSTRUMENT_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'INSTRUMENTO',
                title: `${t('b2b_faenas.instrument_expired_alert', 'INSTRUMENTO VENCIDO')}${effectiveInstrumentExpiry ? ` (${formatIsoToChileanDate(effectiveInstrumentExpiry) || effectiveInstrumentExpiry.slice(0, 10)})` : ''}`,
                dueDate: effectiveInstrumentExpiry,
                daysRemaining: computeDaysUntilIso(effectiveInstrumentExpiry),
                status: 'OPEN',
            });
        }

        const hasClosureExpiryAlert = merged.some(
            (a) => a.ruleCode === 'CLOSURE_PLAN_EXPIRED'
        );
        if (isClosurePlanExpired && !hasClosureExpiryAlert) {
            merged.push({
                alertId: 'synthetic-closure-plan-expired',
                tenantId: project.tenantId,
                projectId: project.projectId,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'CLOSURE_PLAN_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'INSTRUMENTO',
                title: `${t('b2b_faenas.closure_plan_expired', 'Plan de Cierre Ley 20.551 vencido')}${closurePlanExpiry ? ` (${formatIsoToChileanDate(closurePlanExpiry) || closurePlanExpiry.slice(0, 10)})` : ''}`,
                dueDate: closurePlanExpiry,
                daysRemaining: computeDaysUntilIso(closurePlanExpiry),
                status: 'OPEN',
            });
        }

        const hasHipobariaAlert = merged.some(
            (a) =>
                a.category === 'DS594_HYPOBARIA' ||
                a.ruleCode === 'HIPOBARIA_DS594' ||
                a.title.toUpperCase().includes('HIPOBARIA') ||
                a.title.includes('594')
        );
        if (hipobariaActive && !hasHipobariaAlert) {
            merged.push({
                alertId: 'synthetic-hipobaria-ds594',
                tenantId: project.tenantId,
                projectId: project.projectId,
                category: 'DS594_HYPOBARIA',
                ruleCode: 'HIPOBARIA_DS594',
                severity: 'ATTENTION',
                remediationTab: 'UBICACION',
                title: t('b2b_faenas.hipobaria_badge'),
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
            });
        }

        const rank = { CRITICAL: 0, ATTENTION: 1, NOMINAL: 2 } as const;
        return merged.sort((a, b) => {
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
        hipobariaActive,
        isClosurePlanExpired,
        isInstrumentExpired,
        project.projectId,
        project.tenantId,
        t,
    ]);

    const canEditBlock = !readOnly && Boolean(onToggleEdit) && Boolean(form) && Boolean(setForm);

    // ── Bloque 01: Dominio Vigente (CDV) ─────────────────────────────────────────
    const concessionAndInscription = useMemo(() => {
        const concessions = tenures
            .map((tn) => {
                const name = tn.concessionName?.trim();
                if (!name) return null;
                return tn.cantidadPertenencias
                    ? `${name} (${tn.cantidadPertenencias} pert.)`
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
    }, [primaryTenure, tenures]);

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
            hasHa ? `${totalHa.toLocaleString('es-CL')} ha` : null,
            hasPert ? `${totalPert.toLocaleString('es-CL')} pert.` : null,
        ].filter(Boolean);
        return parts.length > 0 ? parts.join(' · ') : null;
    }, [tenures]);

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
    const isOwnUse =
        !thirdPartyContract &&
        (Boolean(ownershipSummary?.isOwn) ||
            !primaryTenure ||
            primaryTenure.exploitationTitleType === 'OWNED');
    const titleTypeCode =
        thirdPartyContract?.contractType || primaryTenure?.exploitationTitleType || 'OWNED';
    const modalityDisplay = isOwnUse
        ? t('b2b_faenas.title_OWNED', 'PROPIO')
        : thirdPartyContract?.customTitleLabel ||
          t(`b2b_faenas.title_${titleTypeCode}`, titleTypeCode);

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

    const contractExpired = !isOwnUse && isIsoDateExpired(thirdPartyContract?.endDate);
    const art169Blocked =
        !isOwnUse &&
        titleTypeCode === 'PURCHASE_OPTION_ART169' &&
        thirdPartyContract?.hipotecasInscribed !== true;
    const block03HasException =
        contractExpired ||
        art169Blocked ||
        activeAlerts.some((a) => resolveAlertTargetTab(a) === 'TIPO_USO' && a.severity === 'CRITICAL');

    // ── Bloque 04: Permiso SERNAGEOMIN (PEC / DM + Plan de Cierre Ley 20.551) ────
    const instrumentSummaryDisplay = useMemo(() => {
        const catLabel = t(`b2b_faenas.instrument_subtype_${instrumentCat}`);
        const res = effectiveResolution ? `${t('b2b_faenas.field_resolution_prefix')} ${effectiveResolution}` : null;
        const tpm = effectiveTpm !== null ? `${effectiveTpm.toLocaleString('es-CL')} ${t('b2b_faenas.unit_t_month')}` : null;
        return [catLabel, res, tpm].filter(Boolean).join(' · ') || null;
    }, [effectiveResolution, effectiveTpm, instrumentCat, t]);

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
            closureRes ? `Res. ${closureRes}` : null,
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
            ? `${Math.round(elevationM).toLocaleString('es-CL')} m s.n.m.${hipobariaActive ? ` · ${t('b2b_faenas.hipobaria_badge')}` : ''}`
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
    const showEnamiBlock = Boolean(
        enamiPadron?.enrolled ||
            (enamiPadron?.documents?.length ?? 0) > 0 ||
            Boolean(enamiPadron?.padronCasSha256) ||
            (enamiSummary?.activeContractCount ?? 0) > 0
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
    const showOfftakeBlock = Boolean(
        (buyersSummary?.activeContractCount ?? 0) > 0 ||
            (project.offtakeSummary?.activeContractCount ?? 0) > 0 ||
            offtakeDigests.length > 0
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

    const criticalAlertsCount = activeAlerts.filter((a) => a.severity === 'CRITICAL').length;

    return (
        <div className="flex flex-col lg:flex-row min-h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
            {/* 61.8% Área Mayor: Ficha Maestra + Bloques Densos 01..07 */}
            <section className="w-full lg:w-[61.8%] min-w-0 bg-[#FFFFFF] dark:bg-[#000000] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-34">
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
                            exception={contractExpired || art169Blocked ? 'critical' : null}
                        />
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
                            exception={isInstrumentExpired ? 'critical' : null}
                        />
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_closure_plan', 'Plan de Cierre (Ley 20.551)')}
                            value={closurePlanDisplay}
                            exception={isClosurePlanExpired ? 'critical' : null}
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
                                    value={`${enamiEffectiveTms.toLocaleString('es-CL')} ${t('b2b_faenas.unit_tms_month')}`}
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
                                    value={`${buyersEffectiveTms.toLocaleString('es-CL')} ${t('b2b_faenas.unit_tms_month')}`}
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
                    {activeAlerts.length > 0 && (
                        <span className="inline-flex items-center gap-[6px] font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                            {criticalAlertsCount > 0 && (
                                <span
                                    aria-hidden="true"
                                    className="material-symbols-outlined text-[18px] text-[#C68346]"
                                >
                                    warning
                                </span>
                            )}
                            <span>{activeAlerts.length}</span>
                        </span>
                    )}
                </header>

                {activeAlerts.length === 0 ? (
                    <p className="py-fib-13 font-mono text-body-main text-[#475569] dark:text-[#94A3B8]">
                        {t('b2b_faenas.no_alerts')}
                    </p>
                ) : (
                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                        {activeAlerts.map((al) => {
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

                            const targetTab = resolveAlertTargetTab(al);
                            return (
                                <div
                                    key={al.alertId}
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

                                    {onNavigateTab && targetTab && (
                                        <button
                                            type="button"
                                            onClick={() => onNavigateTab(targetTab)}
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
