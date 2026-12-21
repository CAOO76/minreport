import {
    computeEffectiveLegalExpiryDate,
    type BuyersSummary,
    type DynamicFactSeverity,
    type EnamiSummary,
    type FindingsSummary,
    type OfftakeSummary,
    type OperationalEligibility,
    type PillarFindingPillarId,
    type ProjectAlertsSummary,
} from '../../contracts/mining-projects.contracts';
import {
    deriveInstrumentExpiryDate,
    parseChileanDecimalNumber,
} from './ChileanLegalDateParser';
import {
    buildCanonicalFindingId,
    resolveCanonicalFieldForRule,
    RULE_CATALOG,
} from './pillars/registry';
import {
    cleanTaxId,
    evaluateCdvFreshnessUnified,
    formatChileanDateDdMmYyyy,
    formatDateIso,
    parseDateUtcMs,
    sanitizeIdPart,
    sortAlertsForSummary,
} from './alerts/alert-helpers';
import {
    applyClarificationResolutions,
    extractClarificationDocsFromLegalDocuments,
    suggestClarificationDocumentForAlert,
} from './alerts/clarifications';
import { evaluateCommercialAndDeadlineAlerts } from './alerts/commercial-deadline-rules';
import { evaluateCrossPillarAlerts } from './alerts/cross-pillar-rules';
import {
    buildAlertsSummaryFromList,
    buildFindingsSummaryAndRealEligibility,
    inferAlertKindFromRuleCode,
    inferPillarBucketForAlert,
} from './alerts/eligibility-summary';
import {
    reconcileProjectAlertsImpl,
    type EvaluatedComplianceResult,
} from './alerts/reconciler';
import { evaluateTenureComplianceAlerts } from './alerts/tenure-rules';
import {
    evaluateTgrPatentTaxPeriod,
    extractStringFact,
    parsePositiveNumericHint,
} from './alerts/tgr-patent-rules';
import {
    DAY_MS,
    type EvaluatedComplianceAlert,
    type EvaluateProjectAlertsPureInput,
    type ReconcileProjectAlertsResult,
    type TgrPatentTaxPeriodEvaluation,
} from './alerts/types';

export {
    evaluateCdvFreshnessUnified,
    suggestClarificationDocumentForAlert,
    evaluateTgrPatentTaxPeriod,
    inferAlertKindFromRuleCode,
    inferPillarBucketForAlert,
    buildFindingsSummaryAndRealEligibility,
    buildAlertsSummaryFromList,
    applyClarificationResolutions,
    type EvaluatedComplianceAlert,
    type TgrPatentTaxPeriodEvaluation,
    type ReconcileProjectAlertsResult,
    type EvaluateProjectAlertsPureInput,
};

/**
 * MINREPORT — MOTOR SÍNCRONO DETERMINISTA DE ALERTAS DE CUMPLIMIENTO MINERO (CHILE)
 *
 * Orquestador sobre los submódulos cohesivos de `src/core/mining/alerts/*`.
 */
export function evaluateProjectComplianceAlerts(
    input: EvaluateProjectAlertsPureInput
): {
    alerts: EvaluatedComplianceAlert[];
    resolvedAlertIds: string[];
    resolvedByDocAlertIds: string[];
    resolvedByDocMap: Record<string, string>;
    alertsSummary: ProjectAlertsSummary;
    findingsSummary: FindingsSummary;
    realEligibility: OperationalEligibility;
    effectiveLegalExpiryDate: string | null;
    offtakeSummary: OfftakeSummary;
    enamiSummary: EnamiSummary;
    buyersSummary: BuyersSummary;
} {
    const nowMs =
        typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const nowDate = new Date(nowMs);
    const currentYear = nowDate.getUTCFullYear();
    const currentMonth = nowDate.getUTCMonth() + 1; // 1..12
    const currentDay = nowDate.getUTCDate();
    const todayUtcMs = Date.UTC(currentYear, nowDate.getUTCMonth(), currentDay);

    const projectId = input.projectId;
    const tenantId = input.tenantId;
    const data = input.projectData || {};
    const operationalStatus = String(data.operationalStatus || 'ACTIVE').trim().toUpperCase();
    const regulatoryStage = String(data.regulatoryStage || 'DESIGN_NO_EXPLOITATION').trim().toUpperCase();

    if (operationalStatus === 'CLOSED') {
        const emptyFindings = buildFindingsSummaryAndRealEligibility({
            projectData: data,
            tenures: [],
            legalDocuments: [],
            offtakeDigests: [],
            alerts: [],
            evaluatedAtMs: nowMs,
            regulatoryStage,
        });
        return {
            alerts: [],
            resolvedAlertIds: [],
            resolvedByDocAlertIds: [],
            resolvedByDocMap: {},
            alertsSummary: buildAlertsSummaryFromList([], nowMs, regulatoryStage, emptyFindings),
            findingsSummary: emptyFindings.findingsSummary,
            realEligibility: emptyFindings.realEligibility,
            effectiveLegalExpiryDate: null,
            offtakeSummary: {
                activeContractCount: 0,
                buyers: [],
                totalMonthlyTms: null,
                earliestExpiryDate: null,
            },
            enamiSummary: {
                activeContractCount: 0,
                totalMonthlyTms: null,
                earliestExpiryDate: null,
                buyers: [],
                enabledPlants: [],
            },
            buyersSummary: {
                activeContractCount: 0,
                totalMonthlyTms: null,
                earliestExpiryDate: null,
                buyers: [],
            },
        };
    }

    const legalDocuments = Array.isArray(input.legalDocuments) ? input.legalDocuments : [];
    const pillarExtractions = Array.isArray(input.pillarExtractions) ? input.pillarExtractions : [];
    const clarificationDocsFromLegal = extractClarificationDocsFromLegalDocuments(legalDocuments);
    const clarificationDocs: Array<Record<string, any>> = [
        ...(Array.isArray(data.clarificationDocuments) ? data.clarificationDocuments : []),
        ...(Array.isArray(input.clarificationDocuments) ? input.clarificationDocuments : []),
        ...clarificationDocsFromLegal,
    ].filter((doc): doc is Record<string, any> => Boolean(doc && typeof doc === 'object'));

    const alerts: EvaluatedComplianceAlert[] = [];
    const seenIds = new Set<string>();
    const pushAlert = (alert: EvaluatedComplianceAlert) => {
        if (seenIds.has(alert.alertId)) return;
        seenIds.add(alert.alertId);
        const codeUpper = String(alert.ruleCode || '').trim().toUpperCase();
        const catalogEntry = RULE_CATALOG[codeUpper];
        const kind = alert.kind || catalogEntry?.kind || inferAlertKindFromRuleCode(codeUpper);
        const inferredBucket = inferPillarBucketForAlert(alert);
        const pillarId: PillarFindingPillarId =
            alert.pillarId ||
            catalogEntry?.pillarId ||
            (inferredBucket === 'UBICACION' ? 'P8_GLOBAL' : inferredBucket);
        const field = resolveCanonicalFieldForRule(codeUpper, alert.field);
        const findingId =
            alert.findingId ||
            buildCanonicalFindingId({
                ruleCode: codeUpper,
                pillarId,
                field,
                scopeEntityId: alert.sourceEntityId || null,
                dueDate: alert.dueDate || null,
            });
        alerts.push({
            ...alert,
            findingId,
            kind,
            pillarId,
            field,
            blockingOperation: alert.blockingOperation ?? alert.blocking,
        });
    };

    const pidKey = sanitizeIdPart(projectId);
    const sernageomin = (
        data.sernageomin && typeof data.sernageomin === 'object' ? data.sernageomin : {}
    ) as Record<string, any>;
    const instrumentDigest = (
        data.instrumentDigest && typeof data.instrumentDigest === 'object' ? data.instrumentDigest : {}
    ) as Record<string, any>;

    // 1. Instrumento PEC / Declaración Minera (faltante, vencido, sin vigencia acreditada o próximo a vencer)
    const instrumentLegalDoc = legalDocuments.find(
        (d) =>
            d.data?.documentCategory === 'RES_SERNAGEOMIN_DM' ||
            d.data?.documentCategory === 'RES_SERNAGEOMIN_PM'
    )?.data;
    const explicitInstrumentExpiryRaw =
        sernageomin.expiryDate ??
        instrumentDigest.expiryDate ??
        sernageomin.permitExpiryDate ??
        sernageomin.resolutionExpiryDate ??
        data.permitExpiryDate ??
        instrumentLegalDoc?.expiryDate;
    const instrumentResolutionDateRaw =
        sernageomin.resolutionDate ??
        instrumentDigest.resolutionDate ??
        data.resolutionDate ??
        instrumentLegalDoc?.resolutionDate;
    const instrumentNotificationDateRaw =
        sernageomin.notificationDate ??
        instrumentDigest.notificationDate ??
        instrumentLegalDoc?.notificationDate;
    const instrumentUsefulLifeRaw =
        instrumentDigest.usefulLifeYears ??
        sernageomin.usefulLifeYears ??
        data.usefulLifeYears ??
        instrumentLegalDoc?.usefulLifeYears;
    const instrumentRawText =
        [
            instrumentDigest.executiveSummary,
            sernageomin.executiveSummary,
            extractStringFact(instrumentDigest.criticalFacts, ['VIDA UTIL', 'VIGENCIA', 'PLAZO']),
        ]
            .filter(Boolean)
            .join('\n') || null;

    const derivedInstrumentExpiry = deriveInstrumentExpiryDate({
        explicitExpiryDate: explicitInstrumentExpiryRaw,
        resolutionDate: instrumentResolutionDateRaw,
        notificationDate: instrumentNotificationDateRaw,
        usefulLifeYears: instrumentUsefulLifeRaw,
        rawText: instrumentRawText,
    });
    const instrumentExpiryMs = derivedInstrumentExpiry.expiryDate
        ? parseDateUtcMs(derivedInstrumentExpiry.expiryDate)
        : null;
    const instrumentIsIndefinite =
        instrumentDigest.isIndefinite === true ||
        sernageomin.isIndefinite === true ||
        data.instrumentIsIndefinite === true;

    const instrumentLabel =
        regulatoryStage === 'DECLARACION_MINERA' ||
        instrumentDigest.instrumentCategory === 'DECLARACION_MINERA'
            ? 'Declaración Minera SERNAGEOMIN'
            : 'PEC / Resolución SERNAGEOMIN';

    const hasInstrumentLoaded = Boolean(
        instrumentDigest.casSha256 ||
            sernageomin.resolutionCasSha256 ||
            sernageomin.resolutionNumber ||
            sernageomin.resolutionDate ||
            instrumentDigest.resolutionNumber ||
            instrumentDigest.resolutionDate ||
            sernageomin.expiryDate ||
            instrumentDigest.expiryDate ||
            instrumentLegalDoc
    );

    if (regulatoryStage !== 'DESIGN_NO_EXPLOITATION' && !hasInstrumentLoaded) {
        const msg = `${instrumentLabel} no cargado: acredite Resolución SERNAGEOMIN o Declaración Minera vigente para operar.`;
        pushAlert({
            alertId: `${pidKey}_instrument_missing`,
            tenantId,
            projectId,
            category: 'SERNAGEOMIN_RESOLUTION',
            ruleCode: 'INSTRUMENT_MISSING',
            severity: 'CRITICAL',
            blocking: true,
            remediationTab: 'INSTRUMENTO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    } else if (
        regulatoryStage !== 'DESIGN_NO_EXPLOITATION' &&
        hasInstrumentLoaded &&
        instrumentExpiryMs === null &&
        !instrumentIsIndefinite
    ) {
        const msg = `${instrumentLabel} sin fecha de vencimiento acreditada ni vida útil computable.`;
        pushAlert({
            alertId: `${pidKey}_instrument_expiry_unverified`,
            tenantId,
            projectId,
            category: 'SERNAGEOMIN_RESOLUTION',
            ruleCode: 'INSTRUMENT_EXPIRY_UNVERIFIED',
            severity: 'CRITICAL',
            blocking: true,
            remediationTab: 'INSTRUMENTO',
            title: msg,
            summary: `${msg} Acredite fecha de vencimiento explícita o vida útil desde resolución/notificación (Art. 596 DS 132).`,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: { expiryBasis: derivedInstrumentExpiry.expiryBasis },
        });
    }

    if (instrumentExpiryMs !== null) {
        const daysRemaining = Math.floor((instrumentExpiryMs - todayUtcMs) / DAY_MS);
        const dueIso = formatDateIso(instrumentExpiryMs);
        const dueCl = formatChileanDateDdMmYyyy(dueIso);
        const expiryMeta = { expiryBasis: derivedInstrumentExpiry.expiryBasis };

        if (daysRemaining <= 0) {
            const msg = `${instrumentLabel} vencido (${dueCl}).`;
            pushAlert({
                alertId: `${pidKey}_instrument_expired`,
                tenantId,
                projectId,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'INSTRUMENT_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: expiryMeta,
            });
        } else if (daysRemaining <= 60) {
            const msg = `${instrumentLabel} vence en ${daysRemaining} días (${dueCl}).`;
            pushAlert({
                alertId: `${pidKey}_instrument_expiring_60d`,
                tenantId,
                projectId,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'INSTRUMENT_EXPIRING_60D',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: expiryMeta,
            });
        } else if (daysRemaining <= 180) {
            const msg = `${instrumentLabel} vence en ${daysRemaining} días (${dueCl}).`;
            pushAlert({
                alertId: `${pidKey}_instrument_expiring_180d`,
                tenantId,
                projectId,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'INSTRUMENT_EXPIRING_180D',
                severity: 'ATTENTION',
                blocking: false,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: expiryMeta,
            });
        }
    }

    // 1b. Plan de Cierre Ley 20.551 vencido (`CLOSURE_PLAN_EXPIRED`, CRITICAL + blocking)
    // Regla P3: NUNCA heredar `resolutionDate` del PEC cuando falte `closurePlanResolutionDate`.
    const explicitClosureExpiryRaw =
        sernageomin.closurePlanExpiryDate ??
        instrumentDigest.closurePlanExpiryDate ??
        data.closurePlanExpiryDate;
    const closureResDateRaw =
        sernageomin.closurePlanResolutionDate ??
        instrumentDigest.closurePlanResolutionDate ??
        null;
    const closureUsefulLifeRaw =
        sernageomin.closurePlanUsefulLifeYears ??
        instrumentDigest.closurePlanUsefulLifeYears;
    const hasClosurePlanEvidence = Boolean(
        explicitClosureExpiryRaw ||
            sernageomin.closurePlanResolutionDate ||
            instrumentDigest.closurePlanResolutionDate ||
            (closureUsefulLifeRaw !== undefined && closureUsefulLifeRaw !== null)
    );
    const closurePlanTypeUpper = String(
        sernageomin.closurePlanType || instrumentDigest.closurePlanType || ''
    )
        .trim()
        .toUpperCase();
    const closurePlanResolutionText = String(
        sernageomin.closurePlanResolution || instrumentDigest.closurePlanResolution || ''
    ).trim();
    const isClosurePlanExempt = closurePlanTypeUpper === 'EXEMPT_DM';

    const derivedClosureExpiry = hasClosurePlanEvidence
        ? deriveInstrumentExpiryDate({
              explicitExpiryDate: explicitClosureExpiryRaw,
              resolutionDate: closureResDateRaw,
              usefulLifeYears: closureUsefulLifeRaw,
          })
        : { expiryDate: null, expiryBasis: 'UNVERIFIED' as const };
    const closurePlanExpiryMs = derivedClosureExpiry.expiryDate
        ? parseDateUtcMs(derivedClosureExpiry.expiryDate)
        : null;

    const hasInstrumentDocumentOrResolution = Boolean(
        instrumentDigest.casSha256 ||
            sernageomin.resolutionCasSha256 ||
            sernageomin.resolutionNumber ||
            instrumentDigest.resolutionNumber ||
            instrumentLegalDoc ||
            closurePlanTypeUpper === 'PENDING'
    );
    const isInstrumentExpired =
        instrumentExpiryMs !== null && Math.floor((instrumentExpiryMs - todayUtcMs) / DAY_MS) <= 0;

    if (
        regulatoryStage !== 'DESIGN_NO_EXPLOITATION' &&
        hasInstrumentDocumentOrResolution &&
        !isInstrumentExpired &&
        !isClosurePlanExempt &&
        !closurePlanResolutionText &&
        closurePlanExpiryMs === null
    ) {
        const isDm =
            regulatoryStage === 'DECLARACION_MINERA' ||
            instrumentDigest.instrumentCategory === 'DECLARACION_MINERA';
        const msg =
            'Plan de Cierre Ley 20.551 no acreditado: registre resolución aprobatoria o exención aplicable.';
        pushAlert({
            alertId: `${pidKey}_closure_plan_missing`,
            tenantId,
            projectId,
            category: 'TEMP_SUSPENSION_CLOSURE',
            kind: 'MISSING_CRITICAL',
            ruleCode: 'CLOSURE_PLAN_MISSING',
            pillarId: 'P4_SERNAGEOMIN',
            field: 'closurePlanResolution',
            severity: isDm ? 'ATTENTION' : 'CRITICAL',
            blocking: false,
            blockingOperation: false,
            remediationTab: 'INSTRUMENTO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    } else if (
        regulatoryStage !== 'DESIGN_NO_EXPLOITATION' &&
        !isClosurePlanExempt &&
        closurePlanResolutionText &&
        closurePlanExpiryMs === null
    ) {
        const msg = `Plan de Cierre Ley 20.551 (${closurePlanResolutionText}) sin fecha de vencimiento verificada ni vida útil computable.`;
        pushAlert({
            alertId: `${pidKey}_closure_plan_expiry_unverified`,
            tenantId,
            projectId,
            category: 'TEMP_SUSPENSION_CLOSURE',
            kind: 'MISSING_CRITICAL',
            ruleCode: 'CLOSURE_PLAN_EXPIRY_UNVERIFIED',
            pillarId: 'P4_SERNAGEOMIN',
            field: 'closurePlanExpiryDate',
            severity: 'ATTENTION',
            blocking: false,
            blockingOperation: false,
            remediationTab: 'INSTRUMENTO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    }

    if (closurePlanExpiryMs !== null) {
        const closureDaysRemaining = Math.floor((closurePlanExpiryMs - todayUtcMs) / DAY_MS);
        const closureDueIso = formatDateIso(closurePlanExpiryMs);
        const closureDueCl = formatChileanDateDdMmYyyy(closureDueIso);
        const closureResRef = String(
            sernageomin.closurePlanResolution || instrumentDigest.closurePlanResolution || ''
        ).trim();
        const closureLabel = closureResRef
            ? `Plan de Cierre Ley 20.551 (${closureResRef})`
            : 'Plan de Cierre Ley 20.551';
        if (closureDaysRemaining <= 0) {
            const msg = `${closureLabel} vencido (${closureDueCl}).`;
            pushAlert({
                alertId: `${pidKey}_closure_plan_expired`,
                tenantId,
                projectId,
                category: 'TEMP_SUSPENSION_CLOSURE',
                ruleCode: 'CLOSURE_PLAN_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: `${msg} Requiere actualización o renovación aprobada por SERNAGEOMIN para operar legalmente.`,
                dueDate: closureDueIso,
                daysRemaining: closureDaysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { expiryBasis: derivedClosureExpiry.expiryBasis },
            });
        } else if (closureDaysRemaining <= 60) {
            const msg = `${closureLabel} vence en ${closureDaysRemaining} días (${closureDueCl}).`;
            pushAlert({
                alertId: `${pidKey}_closure_plan_expiring_60d`,
                tenantId,
                projectId,
                category: 'TEMP_SUSPENSION_CLOSURE',
                ruleCode: 'CLOSURE_PLAN_EXPIRING_60D',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: `${msg} Gestione actualización o prórroga ante SERNAGEOMIN antes del vencimiento.`,
                dueDate: closureDueIso,
                daysRemaining: closureDaysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { expiryBasis: derivedClosureExpiry.expiryBasis },
            });
        } else if (closureDaysRemaining <= 180) {
            const msg = `${closureLabel} vence en ${closureDaysRemaining} días (${closureDueCl}).`;
            pushAlert({
                alertId: `${pidKey}_closure_plan_expiring_180d`,
                tenantId,
                projectId,
                category: 'TEMP_SUSPENSION_CLOSURE',
                ruleCode: 'CLOSURE_PLAN_EXPIRING_180D',
                severity: 'ATTENTION',
                blocking: false,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: `${msg} Planifique revisión preventiva del Plan de Cierre Ley 20.551 ante SERNAGEOMIN.`,
                dueDate: closureDueIso,
                daysRemaining: closureDaysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { expiryBasis: derivedClosureExpiry.expiryBasis },
            });
        }
    }

    // 2..6. Propiedad Minera (`mining_tenures`): CDV, Contratos Terceros, Exploración, Vigencia Truncada, TGR (evaluación 1:N sin enmascaramiento)
    const tenures = Array.isArray(input.tenures) ? input.tenures : [];
    const normalizedAccountTax = cleanTaxId(input.accountTaxId);
    const enamiPadron = (
        data.enamiPadron && typeof data.enamiPadron === 'object' ? data.enamiPadron : {}
    ) as Record<string, any>;
    const enamiDocs = Array.isArray(enamiPadron.documents) ? enamiPadron.documents : [];
    const hasEnamiPillarActive = Boolean(
        enamiPadron.enrolled === true ||
            enamiDocs.length > 0 ||
            enamiPadron.padronCasSha256
    );
    const sernMonthlyTpm =
        parseChileanDecimalNumber(
            sernageomin.authorizedMonthlyTpm ??
                instrumentDigest.authorizedMonthlyTpm ??
                data.authorizedMonthlyTpm
        ) ?? 0;

    // 1c. Tope legal Declaración Minera D.S. N° 1/2024 (> 1.000 t/mes -> CRITICAL bloqueante)
    const isDeclaracionMinera =
        regulatoryStage === 'DECLARACION_MINERA' ||
        String(instrumentDigest.instrumentCategory || '').trim().toUpperCase() ===
            'DECLARACION_MINERA';
    if (isDeclaracionMinera && sernMonthlyTpm > 1000) {
        const msg = `Capacidad (${sernMonthlyTpm} t/mes) supera el tope D.S. N° 1/2024 de 1.000 t/mes para Declaración Minera; corresponde Proyecto Minero / PEC.`;
        pushAlert({
            alertId: `${pidKey}_dm_exceeds_1000_tpm_ds1_2024`,
            tenantId,
            projectId,
            category: 'SERNAGEOMIN_RESOLUTION',
            kind: 'REGULATORY_LIMIT',
            ruleCode: 'DM_EXCEEDS_1000_TPM_DS1_2024',
            pillarId: 'P4_SERNAGEOMIN',
            field: 'authorizedMonthlyTpm',
            severity: 'CRITICAL',
            blocking: true,
            blockingOperation: true,
            remediationTab: 'INSTRUMENTO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: {
                authorizedMonthlyTpm: sernMonthlyTpm,
                legalLimitTpm: 1000,
                decree: 'D.S. N° 1/2024',
            },
        });
    }

    let earliestContractEndIso: string | null = null;

    const hasRolInProjectOrDocs =
        String(data.rolNacionalMinero || '').trim().length > 0 ||
        String(instrumentDigest.rolNacionalMinero || '').trim().length > 0 ||
        extractStringFact(instrumentDigest.criticalFacts, ['ROL NACIONAL', 'ROL MINERO']).length > 0 ||
        legalDocuments.some(
            (d) =>
                String(
                    d.data?.rolNacionalMinero ||
                        d.data?.structuredProposal?.tenure?.rolNacionalMinero ||
                        d.data?.structuredProposal?.tgrPatent?.rolNacionalMinero ||
                        ''
                ).trim().length > 0 ||
                extractStringFact(d.data?.criticalFacts || d.data?.extractedFacts, [
                    'ROL NACIONAL',
                    'ROL MINERO',
                ]).length > 0
        );

    const hasSurfaceInProjectOrDocs =
        Number(data.totalSurfaceHa || data.surfaceHa || 0) > 0 ||
        Number(sernageomin.surfaceHa || 0) > 0 ||
        Number(instrumentDigest.surfaceHa || 0) > 0 ||
        parsePositiveNumericHint(
            extractStringFact(instrumentDigest.criticalFacts, ['SUPERFICIE', 'HECTAREA'])
        ) > 0 ||
        legalDocuments.some(
            (d) =>
                parsePositiveNumericHint(
                    d.data?.surfaceHa ??
                        d.data?.structuredProposal?.tenure?.surfaceHa ??
                        d.data?.structuredProposal?.tgrPatent?.surfaceHa
                ) > 0 ||
                parsePositiveNumericHint(
                    extractStringFact(d.data?.criticalFacts || d.data?.extractedFacts, [
                        'SUPERFICIE',
                        'HECTAREA',
                    ])
                ) > 0
        );

    const hasGlobalCdvDoc = legalDocuments.some((d) => d.data?.documentCategory === 'CDV');
    const hasGlobalTgrDoc =
        legalDocuments.some((d) => d.data?.documentCategory === 'PATENTE_TGR') ||
        Boolean(data.tgrPatentCasSha256 || data.tgrReceiptCasSha256);

    if (tenures.length === 0 && !hasGlobalCdvDoc) {
        const msg =
            'Certificado de Dominio Vigente (CDV) no cargado: acredite vigencia de la concesión en el Conservador de Minas.';
        pushAlert({
            alertId: `${pidKey}_cdv_missing`,
            tenantId,
            projectId,
            category: 'CDV_ENAMI_AGING',
            ruleCode: 'CDV_MISSING',
            severity: 'CRITICAL',
            blocking: true,
            remediationTab: 'DOMINIO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    }


    earliestContractEndIso = evaluateTenureComplianceAlerts({
        tenures,
        legalDocuments,
        data,
        tenantId,
        projectId,
        pidKey,
        regulatoryStage,
        normalizedAccountTax,
        hasEnamiPillarActive,
        hasGlobalCdvDoc,
        hasGlobalTgrDoc,
        hasRolInProjectOrDocs,
        hasSurfaceInProjectOrDocs,
        instrumentExpiryMs,
        instrumentLabel,
        earliestContractEndIso,
        nowMs,
        todayUtcMs,
        currentYear,
        currentMonth,
        currentDay,
        pushAlert,
    });

    const { offtakeDigests, offtakeSummary, enamiSummary, buyersSummary } =
        evaluateCommercialAndDeadlineAlerts({
            input,
            tenures,
            legalDocuments,
            pillarExtractions,
            data,
            enamiPadron,
            instrumentDigest,
            tenantId,
            projectId,
            pidKey,
            regulatoryStage,
            hasEnamiPillarActive,
            hasGlobalTgrDoc,
            hasRolInProjectOrDocs,
            sernMonthlyTpm,
            nowMs,
            todayUtcMs,
            currentYear,
            currentMonth,
            currentDay,
            existingAlerts: alerts,
            pushAlert,
        });

    evaluateCrossPillarAlerts({
        tenures,
        legalDocuments,
        pillarExtractions,
        data,
        sernageomin,
        instrumentDigest,
        tenantId,
        projectId,
        pidKey,
        regulatoryStage,
        pushAlert,
    });

    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
        computeEffectiveLegalExpiryDate(
            instrumentExpiryMs !== null ? formatDateIso(instrumentExpiryMs) : null,
            closurePlanExpiryMs !== null ? formatDateIso(closurePlanExpiryMs) : null
        ),
        earliestContractEndIso
    );

    const { activeAlerts, resolvedAlertIds, resolvedByDocAlertIds, resolvedByDocMap } =
        applyClarificationResolutions(alerts, clarificationDocs, todayUtcMs);

    const sortedActiveAlerts = sortAlertsForSummary(activeAlerts);
    const { findingsSummary, realEligibility } = buildFindingsSummaryAndRealEligibility({
        projectData: data,
        tenures,
        legalDocuments,
        offtakeDigests,
        alerts: sortedActiveAlerts,
        evaluatedAtMs: nowMs,
        regulatoryStage,
        accountTaxId: input.accountTaxId,
    });

    const alertsSummary = buildAlertsSummaryFromList(sortedActiveAlerts, nowMs, regulatoryStage, {
        findingsSummary,
        realEligibility,
    });

    return {
        alerts: sortedActiveAlerts,
        resolvedAlertIds,
        resolvedByDocAlertIds,
        resolvedByDocMap,
        alertsSummary,
        findingsSummary,
        realEligibility,
        effectiveLegalExpiryDate,
        offtakeSummary,
        enamiSummary,
        buyersSummary,
    };
}

export async function reconcileProjectAlerts(
    db: FirebaseFirestore.Firestore | any,
    tenantId: string,
    projectId: string,
    nowMs: number = Date.now(),
    precomputedEvaluation?: EvaluatedComplianceResult | null
): Promise<ReconcileProjectAlertsResult> {
    return reconcileProjectAlertsImpl(
        evaluateProjectComplianceAlerts,
        db,
        tenantId,
        projectId,
        nowMs,
        precomputedEvaluation
    );
}

export class MiningComplianceAlertsEngine {
    public static readonly evaluateProjectComplianceAlerts = evaluateProjectComplianceAlerts;
    public static readonly reconcileProjectAlerts = reconcileProjectAlerts;
    public static readonly buildAlertsSummaryFromList = buildAlertsSummaryFromList;
    public static readonly buildFindingsSummaryAndRealEligibility =
        buildFindingsSummaryAndRealEligibility;
    public static readonly evaluateCdvFreshnessUnified = evaluateCdvFreshnessUnified;
    public static readonly evaluateTgrPatentTaxPeriod = evaluateTgrPatentTaxPeriod;
    public static readonly applyClarificationResolutions = applyClarificationResolutions;
    public static readonly suggestClarificationDocumentForAlert =
        suggestClarificationDocumentForAlert;
}
