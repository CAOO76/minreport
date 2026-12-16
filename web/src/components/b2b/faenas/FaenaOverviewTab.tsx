import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import ReportBlockEditable, { ReportFieldRow } from '../../common/ReportBlockEditable';
import { SovereignGeoMapLazy } from '../../geo/SovereignGeoMapLazy';
import type {
    ComplianceAlert,
    MiningProjectProfile,
    MiningTenure,
    OperationalEligibility,
    ProjectOperationalStatus,
} from '../../../contracts/mining-projects.contracts';
import {
    extractUtmFromProject,
    FAENAS_FLAT_ICON_BTN,
    FAENAS_INP,
    FAENAS_LBL,
    FAENAS_PRIMARY_BTN,
    isIsoDateExpired,
    REGIONS_CL,
    resolveInstrumentCategory,
    type FaenaTab,
    type GeneralFormState,
} from './faenasFormTypes';

export interface FaenaOverviewTabProps {
    project: MiningProjectProfile;
    tenures?: MiningTenure[];
    alerts?: ComplianceAlert[];
    readOnly?: boolean;
    isEditing?: boolean;
    onToggleEdit?: () => void;
    onNavigateTab?: (tab: FaenaTab) => void;
    form?: GeneralFormState;
    setForm?: React.Dispatch<React.SetStateAction<GeneralFormState>>;
    onSubmit?: (e: React.FormEvent) => void;
}

function resolveAlertTargetTab(al: ComplianceAlert): FaenaTab | null {
    if (al.remediationTab) return al.remediationTab as FaenaTab;
    const rule = String(al.ruleCode || '').toUpperCase();
    if (
        al.category === 'TGR_PATENT' ||
        rule.startsWith('TGR_') ||
        rule.startsWith('ROL_')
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
    if (al.category === 'THIRD_PARTY_CONTRACT' || rule.startsWith('THIRD_PARTY_')) {
        return 'TIPO_USO';
    }
    if (al.category === 'SERNAGEOMIN_RESOLUTION' || rule.startsWith('INSTRUMENT_')) {
        return 'INSTRUMENTO';
    }
    if (al.category === 'DS594_HYPOBARIA') {
        return 'UBICACION';
    }
    return null;
}

export const FaenaOverviewTab: React.FC<FaenaOverviewTabProps> = ({
    project,
    tenures = [],
    alerts = [],
    readOnly = false,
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
    const hipobariaActive = Boolean(
        project.hipobariaDs594Active ||
            (typeof elevationM === 'number' && elevationM >= 3000)
    );
    const instrumentDigest = project.instrumentDigest;
    const ownershipSummary = project.ownershipSummary;

    const ownershipDisplay = useMemo(() => {
        if (ownershipSummary?.label) return ownershipSummary.label;
        const tType = ownershipSummary?.titleType || primaryTenure?.exploitationTitleType;
        if (tType) return t(`b2b_faenas.title_${tType}`, tType);
        return null;
    }, [ownershipSummary, primaryTenure, t]);

    const instrumentDisplay = useMemo(() => {
        const base = t(`b2b_faenas.tab_instrumento_${instrumentCat}`);
        if (instrumentDigest?.regulatorySubRegime) {
            return `${base} · ${instrumentDigest.regulatorySubRegime}`;
        }
        return base;
    }, [instrumentCat, instrumentDigest, t]);

    const effectiveTpm =
        instrumentDigest?.authorizedMonthlyTpm ?? project.sernageomin?.authorizedMonthlyTpm ?? null;
    const effectiveResolution =
        instrumentDigest?.resolutionNumber || project.sernageomin?.resolutionNumber || null;

    const activeAlerts = useMemo(() => {
        const list = alerts.filter((a) => a.status !== 'RESOLVED');
        const hasHipobariaAlert = list.some(
            (a) =>
                a.category === 'DS594_HYPOBARIA' ||
                a.ruleCode === 'HIPOBARIA_DS594' ||
                a.title.toUpperCase().includes('HIPOBARIA') ||
                a.title.includes('594')
        );
        const merged = [...list];
        if (hipobariaActive && !hasHipobariaAlert) {
            merged.push({
                alertId: 'synthetic-hipobaria-ds594',
                tenantId: project.tenantId,
                projectId: project.projectId,
                category: 'DS594_HYPOBARIA',
                ruleCode: 'HIPOBARIA_DS594',
                severity: 'ATTENTION',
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
    }, [alerts, hipobariaActive, project.projectId, project.tenantId, t]);

    const effectiveExpiryExpired = isIsoDateExpired(project.effectiveLegalExpiryDate);
    const canEditBlock = !readOnly && Boolean(onToggleEdit) && Boolean(form) && Boolean(setForm);

    const hasTgrDoc = Boolean(
        primaryTenure?.tgrPatentCasSha256 ||
            primaryTenure?.tgrPatentPaymentDate ||
            primaryTenure?.tgrPatentFolio ||
            (primaryTenure?.tgrPatentPaidYears && primaryTenure.tgrPatentPaidYears.length > 0)
    );
    const rolVal =
        project.ownershipSummary?.rolNacionalMinero?.trim() ||
        primaryTenure?.rolNacionalMinero?.trim() ||
        null;
    const surfaceVal =
        typeof primaryTenure?.surfaceHa === 'number' && primaryTenure.surfaceHa > 0
            ? `${primaryTenure.surfaceHa.toLocaleString('es-CL')} ha`
            : null;
    const tgrPendingFallback = !hasTgrDoc ? t('b2b_faenas.pending_tgr_patent') : undefined;

    const eligibility: OperationalEligibility = useMemo(() => {
        const explicit =
            project.operationalEligibility || project.alertsSummary?.operationalEligibility;
        if (explicit) return explicit;
        if (project.regulatoryStage === 'DESIGN_NO_EXPLOITATION') return 'DESIGN_ONLY';
        const hasBlockingAlert =
            activeAlerts.some((a) => a.blocking === true) ||
            (project.alertsSummary?.blockingCount ?? 0) > 0 ||
            project.operationalStatus === 'TITLE_EXPIRED' ||
            isIsoDateExpired(project.effectiveLegalExpiryDate) ||
            Boolean(project.instrumentSummary?.isExpired);
        return hasBlockingAlert ? 'BLOCKED_LEGAL' : 'ELIGIBLE';
    }, [project, activeAlerts]);

    const blockingReasons = useMemo(() => {
        const fromSummary = project.alertsSummary?.blockingReasons;
        if (Array.isArray(fromSummary) && fromSummary.length > 0) {
            return fromSummary;
        }
        return activeAlerts
            .filter((a) => a.blocking === true)
            .map((a) => ({
                ruleCode: a.ruleCode,
                title: a.title,
                remediationTab: a.remediationTab || resolveAlertTargetTab(a) || undefined,
            }));
    }, [project.alertsSummary?.blockingReasons, activeAlerts]);

    return (
        <div className="grid grid-cols-1 lg:grid-cols-[61.8fr_38.2fr] gap-fib-21 items-start">
            {/* 61.8% Protagonista: Resumen Ejecutivo de Producción */}
            <div className="min-w-0 space-y-fib-21">
                <ReportBlockEditable
                    flat
                    title={t('b2b_faenas.sec_general')}
                    isEditing={canEditBlock ? isEditing : false}
                    canEdit={canEditBlock}
                    onToggleEdit={() => onToggleEdit?.()}
                >
                    {!isEditing || !canEditBlock || !form || !setForm ? (
                        <div className="space-y-fib-21">
                            {eligibility === 'BLOCKED_LEGAL' && (
                                <div className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] space-y-fib-8">
                                    <div className="flex items-center gap-fib-8 font-mono text-microcopy font-bold uppercase text-[#C68346]">
                                        <span className="material-symbols-outlined text-[18px]">
                                            warning
                                        </span>
                                        <span>{t('b2b_faenas.eligibility_blocked')}</span>
                                    </div>
                                    {blockingReasons.length > 0 && (
                                        <div className="space-y-[4px]">
                                            {blockingReasons.map((reason) => {
                                                const targetTab = (reason.remediationTab ||
                                                    null) as FaenaTab | null;
                                                return (
                                                    <div
                                                        key={reason.ruleCode}
                                                        className="flex items-center justify-between gap-fib-8 font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6]"
                                                    >
                                                        <span className="truncate">
                                                            {reason.title}
                                                        </span>
                                                        {onNavigateTab && targetTab && (
                                                            <button
                                                                type="button"
                                                                onClick={() =>
                                                                    onNavigateTab(targetTab)
                                                                }
                                                                title={t(
                                                                    'b2b_faenas.btn_go_remediate'
                                                                )}
                                                                aria-label={t(
                                                                    'b2b_faenas.btn_go_remediate'
                                                                )}
                                                                className={cn(
                                                                    FAENAS_FLAT_ICON_BTN,
                                                                    'text-[#C68346]'
                                                                )}
                                                            >
                                                                <span className="material-symbols-outlined text-[18px]">
                                                                    arrow_forward
                                                                </span>
                                                            </button>
                                                        )}
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>
                            )}

                            <div>
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    <span className="text-microcopy font-mono uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] shrink-0">
                                        {t('b2b_faenas.field_operational_eligibility')}
                                    </span>
                                    <span
                                        className={cn(
                                            'text-data-dense font-mono font-bold uppercase tabular-nums',
                                            eligibility === 'BLOCKED_LEGAL'
                                                ? 'text-[#C68346]'
                                                : eligibility === 'ELIGIBLE'
                                                  ? 'text-[#00AEEF]'
                                                  : 'text-[#475569] dark:text-[#8A93A6]'
                                        )}
                                    >
                                        {eligibility === 'BLOCKED_LEGAL'
                                            ? t('b2b_faenas.eligibility_blocked')
                                            : eligibility === 'ELIGIBLE'
                                              ? t('b2b_faenas.eligibility_eligible')
                                              : t('b2b_faenas.eligibility_design')}
                                    </span>
                                </div>
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_name')}
                                    value={project.projectName}
                                    mono={false}
                                />
                                {project.projectCode && (
                                    <ReportFieldRow
                                        label={t('b2b_faenas.field_code')}
                                        value={project.projectCode}
                                        copyable
                                    />
                                )}
                                <ReportFieldRow
                                    label={t('b2b_faenas.tenure_rol')}
                                    value={rolVal}
                                    copyable={Boolean(rolVal)}
                                    fallback={tgrPendingFallback}
                                />
                                <ReportFieldRow
                                    label={t('b2b_faenas.tenure_surface')}
                                    value={surfaceVal}
                                    fallback={tgrPendingFallback}
                                />
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_commune')}
                                    value={
                                        [project.commune, project.region]
                                            .filter(Boolean)
                                            .join(', ') || null
                                    }
                                    mono={false}
                                />
                                {utmFormatted && (
                                    <ReportFieldRow
                                        label={t('b2b_faenas.field_utm')}
                                        value={utmFormatted}
                                        copyable
                                    />
                                )}
                                {typeof elevationM === 'number' && Number.isFinite(elevationM) && (
                                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                        <span className="text-microcopy font-mono uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] shrink-0">
                                            {t('b2b_faenas.field_elevation')}
                                        </span>
                                        <div className="flex items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                                            <span className="text-[#0F172A] dark:text-[#F3F4F6]">
                                                {Math.round(elevationM)} m
                                            </span>
                                            {hipobariaActive && (
                                                <span className="text-microcopy font-bold uppercase text-[#C68346]">
                                                    · {t('b2b_faenas.hipobaria_badge')}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                )}
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_ownership')}
                                    value={ownershipDisplay}
                                />
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_instrument')}
                                    value={instrumentDisplay}
                                />
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_tpm')}
                                    value={
                                        effectiveTpm !== null
                                            ? `${effectiveTpm.toLocaleString('es-CL')} t/mes`
                                            : null
                                    }
                                />
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_mineral')}
                                    value={(project.mineralTargets || []).join(', ') || null}
                                />
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_res_number')}
                                    value={effectiveResolution}
                                    copyable={Boolean(effectiveResolution)}
                                />
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    <span className="text-microcopy font-mono uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] shrink-0">
                                        {t('b2b_faenas.field_effective_expiry')}
                                    </span>
                                    <span
                                        className={cn(
                                            'text-data-dense font-mono tabular-nums',
                                            effectiveExpiryExpired
                                                ? 'text-[#C68346] font-bold'
                                                : project.effectiveLegalExpiryDate
                                                  ? 'text-[#0F172A] dark:text-[#F3F4F6] select-text'
                                                  : 'text-[#94A3B8] dark:text-[#5A6072]'
                                        )}
                                    >
                                        {project.effectiveLegalExpiryDate
                                            ? project.effectiveLegalExpiryDate.slice(0, 10)
                                            : t('b2b_faenas.sites_empty')}
                                    </span>
                                </div>
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8 py-fib-13">
                                    <span className="text-microcopy font-mono uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] shrink-0">
                                        {t('b2b_faenas.field_status')}
                                    </span>
                                    <span
                                        className={cn(
                                            'text-data-dense font-mono uppercase tabular-nums',
                                            project.operationalStatus === 'ACTIVE'
                                                ? 'text-[#0F172A] dark:text-[#F3F4F6]'
                                                : 'text-[#C68346] font-bold'
                                        )}
                                    >
                                        {t(`b2b_faenas.status_${project.operationalStatus}`)}
                                    </span>
                                </div>
                            </div>

                            {project.geoFix && (
                                <div className="pt-fib-8">
                                    <SovereignGeoMapLazy
                                        fix={project.geoFix}
                                        interactive={false}
                                        heightPx={220}
                                        label={project.projectName}
                                    />
                                </div>
                            )}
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
                                    <label htmlFor="edit_site_name" className={FAENAS_LBL}>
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
                                        className={FAENAS_INP}
                                    />
                                </div>
                                <div>
                                    <label htmlFor="edit_site_code" className={FAENAS_LBL}>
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
                                        className={FAENAS_INP}
                                    />
                                </div>
                                <div>
                                    <label htmlFor="edit_site_region" className={FAENAS_LBL}>
                                        {t('b2b_faenas.field_region')}
                                    </label>
                                    <select
                                        id="edit_site_region"
                                        value={form.region}
                                        onChange={(e) =>
                                            setForm((p) => ({ ...p, region: e.target.value }))
                                        }
                                        className={FAENAS_INP}
                                    >
                                        <option value="">—</option>
                                        {REGIONS_CL.map((r) => (
                                            <option key={r} value={r}>
                                                {r}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                                <div>
                                    <label htmlFor="edit_site_commune" className={FAENAS_LBL}>
                                        {t('b2b_faenas.field_commune')}
                                    </label>
                                    <input
                                        id="edit_site_commune"
                                        type="text"
                                        value={form.commune}
                                        onChange={(e) =>
                                            setForm((p) => ({ ...p, commune: e.target.value }))
                                        }
                                        autoComplete="off"
                                        spellCheck={false}
                                        className={FAENAS_INP}
                                    />
                                </div>
                                <div>
                                    <label htmlFor="edit_site_mineral" className={FAENAS_LBL}>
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
                                        className={FAENAS_INP}
                                    />
                                </div>
                                <div>
                                    <label htmlFor="edit_site_status" className={FAENAS_LBL}>
                                        {t('b2b_faenas.field_status')}
                                    </label>
                                    <select
                                        id="edit_site_status"
                                        value={form.operationalStatus}
                                        onChange={(e) =>
                                            setForm((p) => ({
                                                ...p,
                                                operationalStatus: e.target
                                                    .value as ProjectOperationalStatus,
                                            }))
                                        }
                                        className={FAENAS_INP}
                                    >
                                        <option value="ACTIVE">
                                            {t('b2b_faenas.status_ACTIVE')}
                                        </option>
                                        <option value="TEMP_SUSPENDED">
                                            {t('b2b_faenas.status_TEMP_SUSPENDED')}
                                        </option>
                                        <option value="TITLE_EXPIRED">
                                            {t('b2b_faenas.status_TITLE_EXPIRED')}
                                        </option>
                                        <option value="CLOSED">
                                            {t('b2b_faenas.status_CLOSED')}
                                        </option>
                                    </select>
                                </div>
                            </div>

                            <SovereignGeoMapLazy
                                fix={form.geoFix}
                                interactive={true}
                                heightPx={220}
                                label={form.projectName}
                                onSelectCoordinates={({ fix }) =>
                                    setForm((p) => ({ ...p, geoFix: fix }))
                                }
                            />

                            <div className="flex justify-end pt-fib-8">
                                <button type="submit" className={FAENAS_PRIMARY_BTN}>
                                    {t('b2b_faenas.btn_save_site')}
                                </button>
                            </div>
                        </form>
                    )}
                </ReportBlockEditable>
            </div>

            {/* 38.2% Excepciones y Cumplimiento: Alertas de la Faena (Lienzo plano, nominal silencioso) */}
            <aside className="min-w-0 space-y-fib-13">
                <header className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                    <h2 className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_faenas.sec_alerts')}
                    </h2>
                    {activeAlerts.length > 0 && (
                        <span
                            className={cn(
                                'font-mono text-microcopy font-bold tabular-nums',
                                activeAlerts.some((a) => a.severity === 'CRITICAL')
                                    ? 'text-[#C68346]'
                                    : 'text-[#00AEEF]'
                            )}
                        >
                            {activeAlerts.length}
                        </span>
                    )}
                </header>

                {activeAlerts.length === 0 ? (
                    <p className="py-fib-13 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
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
                            const dueText = al.dueDate ? al.dueDate.slice(0, 10) : '';

                            let timingLabel = '';
                            if (al.category === 'DS594_HYPOBARIA' || al.ruleCode === 'HIPOBARIA_DS594') {
                                timingLabel = 'DS 594';
                            } else if (isOverdue && days !== null) {
                                timingLabel = t('b2b_faenas.days_overdue', {
                                    days: Math.abs(days),
                                });
                            } else if (dueText && days !== null) {
                                timingLabel = `${dueText} · ${t('b2b_faenas.days_remaining', { days })}`;
                            } else if (dueText) {
                                timingLabel = dueText;
                            }

                            const targetTab = resolveAlertTargetTab(al);
                            return (
                                <div
                                    key={al.alertId}
                                    className={cn(
                                        'pl-fib-13 py-fib-13 space-y-fib-8 border-l-[3px]',
                                        isCrit
                                            ? 'border-l-[#C68346]'
                                            : isAtt
                                              ? 'border-l-[#00AEEF]'
                                              : 'border-l-transparent'
                                    )}
                                >
                                    <div className="flex items-center justify-between gap-fib-8 font-mono text-microcopy tabular-nums">
                                        <span className="uppercase text-[#475569] dark:text-[#8A93A6] truncate">
                                            {al.ruleCode || al.category}
                                        </span>
                                        <div className="flex items-center gap-fib-8 shrink-0">
                                            {timingLabel && (
                                                <span
                                                    className={cn(
                                                        'font-bold',
                                                        isCrit ? 'text-[#C68346]' : 'text-[#00AEEF]'
                                                    )}
                                                >
                                                    {timingLabel}
                                                </span>
                                            )}
                                            {onNavigateTab && targetTab && (
                                                <button
                                                    type="button"
                                                    onClick={() => onNavigateTab(targetTab)}
                                                    title={t('b2b_faenas.btn_go_remediate')}
                                                    aria-label={t('b2b_faenas.btn_go_remediate')}
                                                    className="min-w-[32px] min-h-[32px] bg-transparent border-0 outline-none p-1 text-[#475569] dark:text-[#8A93A6] hover:text-[#C68346] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center"
                                                >
                                                    <span className="material-symbols-outlined text-[16px]">
                                                        arrow_forward
                                                    </span>
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                    <div className="text-data-dense font-sans text-[#0F172A] dark:text-[#F3F4F6] leading-snug">
                                        {al.title}
                                    </div>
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
