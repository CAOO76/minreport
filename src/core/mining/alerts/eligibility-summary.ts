import type {
    DynamicFactSeverity,
    FindingsSummary,
    OperationalEligibility,
    PillarFindingKind,
    PillarFindingPillarId,
    PillarFindingsBucketKey,
    PillarFindingsBucketSummary,
    ProjectAlertsSummary,
    RemediationTab,
} from '../../../contracts/mining-projects.contracts';
import { validateChileanRut } from '../../../utils/taxIdValidator';
import {
    evaluateCdvFreshnessUnified,
    parseDateUtcMs,
    sortAlertsForSummary,
} from './alert-helpers';
import { extractDigestExpiryIso, extractDigestMonthlyTms } from './offtake-helpers';
import { DAY_MS, type EvaluatedComplianceAlert } from './types';

const RESOLVED_ALERT_STATUSES = new Set(['RESOLVED', 'RESOLVED_BY_DOC', 'RESOLVED_AUTO']);

export function isAlertStatusResolved(status?: string | null): boolean {
    return RESOLVED_ALERT_STATUSES.has(String(status || '').trim().toUpperCase());
}

export function inferAlertKindFromRuleCode(ruleCode: string): PillarFindingKind {
    const code = String(ruleCode || '').trim().toUpperCase();
    if (
        code.endsWith('_MISSING') ||
        code === 'INSTRUMENT_EXPIRY_UNVERIFIED' ||
        code === 'CLOSURE_PLAN_EXPIRY_UNVERIFIED' ||
        code === 'MISSING_PATENT_PAYER_CLAUSE' ||
        code === 'MISSING_ENAMI_COMMERCIAL_FACULTY'
    ) {
        return 'MISSING_CRITICAL';
    }
    if (code === 'TEMPORAL_CONFLICT_AMBIGUOUS' || code === 'CONFLICT_TEMPORAL_AMBIGUOUS') {
        return 'CONFLICT_TEMPORAL_AMBIGUOUS';
    }
    if (
        code.includes('CONFLICT') ||
        code.includes('MISMATCH') ||
        code === 'EFFECTIVE_VALIDITY_TRUNCATED' ||
        code === 'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY'
    ) {
        return 'CONFLICT_CROSS_PILLAR';
    }
    if (
        code === 'DM_EXCEEDS_1000_TPM_DS1_2024' ||
        code === 'CONCESSION_EXPLORATION_ONLY' ||
        code === 'EXPLORATION_CONCESSION_NO_EXPLOITATION' ||
        code === 'PROJECT_IN_DESIGN_NO_EXPLOITATION' ||
        code === 'ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN' ||
        code === 'COMERCIAL_QUOTA_EXCEEDS_TPM' ||
        code === 'OFFTAKE_QUOTA_EXCEEDS_SERNAGEOMIN_TPM' ||
        code === 'ENAMI_THIRD_PARTY_DURATION_UNDER_1Y' ||
        code === 'ART169_NOT_INSCRIBED' ||
        code === 'DS594_HYPOBARIA_3000M'
    ) {
        return 'REGULATORY_LIMIT';
    }
    if (code === 'INVALID_CHILEAN_RUT_MOD11') {
        return 'INVALID_FORMAT';
    }
    if (
        code.includes('EXPIRED') ||
        code.includes('EXPIRING') ||
        code.includes('AGING') ||
        code.includes('OBSOLETE') ||
        code.includes('OVERDUE') ||
        code.includes('DUE_') ||
        code.includes('DEADLINE')
    ) {
        return 'EXPIRY';
    }
    return 'WARNING';
}

export function inferPillarBucketForAlert(
    alert: Pick<EvaluatedComplianceAlert, 'ruleCode' | 'remediationTab' | 'category'>
): PillarFindingsBucketKey {
    const code = String(alert.ruleCode || '').trim().toUpperCase();
    if (code === 'INVALID_CHILEAN_RUT_MOD11' && alert.remediationTab === 'OVERVIEW') return 'P5_KYC';
    const tab = alert.remediationTab;
    if (tab === 'DOMINIO') return 'P1_CDV';
    if (tab === 'PATENTE') return 'P2_TGR';
    if (tab === 'TIPO_USO') return 'P3_THIRD_PARTY';
    if (tab === 'INSTRUMENTO') return 'P4_SERNAGEOMIN';
    if (tab === 'ENAMI') return 'P6_ENAMI';
    if (tab === 'PODERES_COMPRA') return 'P7_COMPRADORES';
    if (tab === 'UBICACION') return 'UBICACION';
    if (alert.category === 'CDV_ENAMI_AGING' || alert.category === 'CONCESSION_STATUS') return 'P1_CDV';
    if (alert.category === 'TGR_PATENT') return 'P2_TGR';
    if (alert.category === 'THIRD_PARTY_CONTRACT' || alert.category === 'THIRD_PARTY_TITLE') return 'P3_THIRD_PARTY';
    if (alert.category === 'SERNAGEOMIN_RESOLUTION' || alert.category === 'TEMP_SUSPENSION_CLOSURE') return 'P4_SERNAGEOMIN';
    if (alert.category === 'ENAMI_PADRON') return 'P6_ENAMI';
    if (alert.category === 'BUYER_CONTRACT_DEADLINE') return 'P7_COMPRADORES';
    if (alert.category === 'DS594_HYPOBARIA' || alert.category === 'SITE_LOCATION') return 'UBICACION';
    return 'P5_KYC';
}

export function buildFindingsSummaryAndRealEligibility(params: {
    projectData: Record<string, any>;
    tenures: Array<{ id: string; data: Record<string, any> }>;
    legalDocuments?: Array<{ id: string; data: Record<string, any> }>;
    offtakeDigests?: Array<{ id: string; data: Record<string, any> }>;
    alerts: EvaluatedComplianceAlert[];
    evaluatedAtMs: number;
    regulatoryStage?: string | null;
    accountTaxId?: string | null;
}): {
    findingsSummary: FindingsSummary;
    realEligibility: OperationalEligibility;
} {
    const data = params.projectData || {};
    const tenures = params.tenures || [];
    const primaryTenure = tenures[0]?.data || {};
    const legalDocuments = params.legalDocuments || [];
    const offtakeDigests = params.offtakeDigests || [];
    const alerts = (params.alerts || []).filter((a) => !isAlertStatusResolved(a?.status));
    const normalizedStage = String(
        params.regulatoryStage ?? data.regulatoryStage ?? 'DESIGN_NO_EXPLOITATION'
    )
        .trim()
        .toUpperCase();
    const sern = (data.sernageomin && typeof data.sernageomin === 'object'
        ? data.sernageomin
        : {}) as Record<string, any>;
    const digest = (data.instrumentDigest && typeof data.instrumentDigest === 'object'
        ? data.instrumentDigest
        : {}) as Record<string, any>;
    const enamiPadron = (data.enamiPadron && typeof data.enamiPadron === 'object'
        ? data.enamiPadron
        : {}) as Record<string, any>;

    const makeEmptyBucket = (
        remediationTab: RemediationTab,
        applicable = true
    ): PillarFindingsBucketSummary => ({
        criticalPresent: 0,
        criticalTotal: 0,
        criticalMissing: 0,
        conflicts: 0,
        blockingCount: 0,
        clarificationsPending: 0,
        openFindingsCount: 0,
        remediationTab,
        applicable,
    });

    const byPillar: FindingsSummary['byPillar'] = {
        P1_CDV: makeEmptyBucket('DOMINIO', true),
        P2_TGR: makeEmptyBucket('PATENTE', true),
        P3_THIRD_PARTY: makeEmptyBucket('TIPO_USO', false),
        P4_SERNAGEOMIN: makeEmptyBucket('INSTRUMENTO', normalizedStage !== 'DESIGN_NO_EXPLOITATION'),
        P5_KYC: makeEmptyBucket('OVERVIEW', false),
        P6_ENAMI: makeEmptyBucket('ENAMI', false),
        P7_COMPRADORES: makeEmptyBucket('PODERES_COMPRA', false),
        UBICACION: makeEmptyBucket('UBICACION', true),
    };

    const countCheck = (key: PillarFindingsBucketKey, ok: boolean) => {
        const b = byPillar[key];
        b.criticalTotal += 1;
        if (ok) b.criticalPresent += 1;
        else b.criticalMissing += 1;
    };

    const hasAlertRule = (codes: string[]) =>
        alerts.some((a) => codes.includes(String(a.ruleCode || '').toUpperCase()));

    // P1: CDV / DOMINIO
    const hasGlobalCdvDoc = legalDocuments.some((d) => d.data?.documentCategory === 'CDV');
    const hasCdvDoc = Boolean(
        primaryTenure.cdvIssueDate || primaryTenure.cdvCasSha256 || primaryTenure.cdvDownloadUrl || hasGlobalCdvDoc
    );
    const cdvFresh = evaluateCdvFreshnessUnified(primaryTenure.cdvIssueDate, params.evaluatedAtMs);
    countCheck('P1_CDV', hasCdvDoc);
    countCheck('P1_CDV', Boolean(primaryTenure.cdvIssueDate) && cdvFresh !== 'OBSOLETE_90D' && cdvFresh !== 'MISSING_DATE');
    countCheck('P1_CDV', Boolean(String(primaryTenure.concessionName || '').trim()));
    countCheck('P1_CDV', String(primaryTenure.concessionType || 'EXPLOITATION').toUpperCase() === 'EXPLOITATION');
    countCheck('P1_CDV', Boolean(String(primaryTenure.registeredOwnerName || '').trim()));
    countCheck(
        'P1_CDV',
        Boolean(
            String(primaryTenure.conservadorMinas || '').trim() &&
                String(primaryTenure.fojas || '').trim() &&
                String(primaryTenure.numero || '').trim() &&
                primaryTenure.anio
        )
    );
    countCheck(
        'P1_CDV',
        Boolean(String(primaryTenure.commune || data.commune || '').trim())
    );

    // P2: TGR / PATENTE
    const hasGlobalTgr = legalDocuments.some((d) => d.data?.documentCategory === 'PATENTE_TGR') || Boolean(data.tgrPatentCasSha256);
    const hasTgrCert = Boolean(primaryTenure.tgrPatentCasSha256 || hasGlobalTgr);
    const hasRol = Boolean(
        String(primaryTenure.rolNacionalMinero || data.rolNacionalMinero || digest.rolNacionalMinero || '').trim()
    );
    const hasSurfaceOrPert = Boolean(
        Number(primaryTenure.surfaceHa || data.totalSurfaceHa || data.surfaceHa || 0) > 0 ||
            Number(primaryTenure.cantidadPertenencias || 0) > 0
    );
    countCheck('P2_TGR', hasTgrCert && !hasAlertRule(['TGR_CERTIFICADO_MISSING']));
    countCheck('P2_TGR', hasRol && !hasAlertRule(['ROL_NACIONAL_MINERO_MISSING']));
    countCheck('P2_TGR', !hasAlertRule(['TGR_PATENT_OVERDUE', 'TGR_PATENT_MISSING']));
    countCheck('P2_TGR', hasSurfaceOrPert);

    // P3: TIPO_USO (condicional cuando NO es propio)
    const titleType = String(primaryTenure.exploitationTitleType || 'OWNED').toUpperCase();
    const tp = primaryTenure.thirdPartyContract && typeof primaryTenure.thirdPartyContract === 'object'
        ? (primaryTenure.thirdPartyContract as Record<string, any>)
        : null;
    const needsThirdParty =
        primaryTenure.ownershipMatchStatus === 'THIRD_PARTY_REQUIRED' ||
        titleType !== 'OWNED' ||
        String(data.declaredOwnershipMode || '').toUpperCase() === 'THIRD_PARTY' ||
        Boolean(tp);
    byPillar.P3_THIRD_PARTY.applicable = needsThirdParty;
    if (needsThirdParty) {
        countCheck('P3_THIRD_PARTY', Boolean(tp));
        countCheck('P3_THIRD_PARTY', Boolean(String(tp?.grantorName || '').trim()));
        countCheck('P3_THIRD_PARTY', Boolean(tp?.isIndefinite === true || tp?.endDate));
        countCheck(
            'P3_THIRD_PARTY',
            Boolean(tp?.patentPayerParty && String(tp.patentPayerParty).toUpperCase() !== 'UNSPECIFIED')
        );
        if (titleType === 'PURCHASE_OPTION_ART169' || tp?.contractType === 'PURCHASE_OPTION_ART169') {
            countCheck('P3_THIRD_PARTY', tp?.hipotecasInscribed === true);
        }
    }

    // P4: SERNAGEOMIN (aplicable si no está en diseño sin explotación)
    if (normalizedStage !== 'DESIGN_NO_EXPLOITATION') {
        const hasInst = Boolean(
            sern.resolutionCasSha256 ||
                digest.casSha256 ||
                sern.resolutionNumber ||
                digest.resolutionNumber ||
                sern.expiryDate ||
                digest.expiryDate
        );
        const tpmVal = Number(sern.authorizedMonthlyTpm ?? digest.authorizedMonthlyTpm ?? 0);
        const closureExempt =
            String(sern.closurePlanType || digest.closurePlanType || '').toUpperCase() === 'EXEMPT_DM';
        const hasClosure =
            closureExempt ||
            Boolean(
                sern.closurePlanResolution ||
                    digest.closurePlanResolution ||
                    sern.closurePlanExpiryDate ||
                    digest.closurePlanExpiryDate
            );
        countCheck('P4_SERNAGEOMIN', hasInst && !hasAlertRule(['INSTRUMENT_MISSING']));
        countCheck('P4_SERNAGEOMIN', Boolean(String(sern.resolutionNumber || digest.resolutionNumber || '').trim()));
        countCheck('P4_SERNAGEOMIN', Boolean(sern.resolutionDate || digest.resolutionDate));
        countCheck(
            'P4_SERNAGEOMIN',
            !hasAlertRule(['INSTRUMENT_EXPIRY_UNVERIFIED', 'INSTRUMENT_EXPIRED', 'INSTRUMENT_MISSING'])
        );
        countCheck('P4_SERNAGEOMIN', tpmVal > 0 && !hasAlertRule(['DM_EXCEEDS_1000_TPM_DS1_2024']));
        countCheck('P4_SERNAGEOMIN', hasClosure && !hasAlertRule(['CLOSURE_PLAN_MISSING']));
        if (!closureExempt && hasClosure) {
            countCheck(
                'P4_SERNAGEOMIN',
                !hasAlertRule(['CLOSURE_PLAN_EXPIRY_UNVERIFIED', 'CLOSURE_PLAN_EXPIRED'])
            );
        }
    }

    // P5: KYC (aplicable cuando hay RUT de cuenta, vigencia societaria ENAMI o alertas KYC)
    const hasKycContext = Boolean(
        params.accountTaxId ||
            enamiPadron.corporateGoodStandingDate ||
            enamiPadron.legalRepPowersExpiryDate ||
            hasAlertRule(['INVALID_CHILEAN_RUT_MOD11'])
    );
    byPillar.P5_KYC.applicable = hasKycContext;
    if (hasKycContext) {
        if (params.accountTaxId) {
            countCheck('P5_KYC', validateChileanRut(params.accountTaxId).valid);
        }
        if (enamiPadron.corporateGoodStandingDate || enamiPadron.legalRepPowersExpiryDate) {
            countCheck('P5_KYC', !hasAlertRule(['ENAMI_CORP_CERT_EXPIRED_90D']));
        }
    }

    // P6: ENAMI (condicional)
    const hasEnamiDocs =
        enamiPadron.enrolled === true ||
        (Array.isArray(enamiPadron.documents) && enamiPadron.documents.length > 0) ||
        Boolean(enamiPadron.padronCasSha256) ||
        offtakeDigests.some((d) => String(d.data?.documentCategory || '').toUpperCase().startsWith('ENAMI_'));
    byPillar.P6_ENAMI.applicable = hasEnamiDocs;
    if (hasEnamiDocs) {
        countCheck('P6_ENAMI', Boolean(String(enamiPadron.padronNumber || '').trim()));
        countCheck('P6_ENAMI', Boolean(enamiPadron.expiryDate) && !hasAlertRule(['ENAMI_PADRON_EXPIRED']));
        countCheck('P6_ENAMI', Number(enamiPadron.authorizedMonthlyTms || 0) > 0);
        countCheck('P6_ENAMI', Boolean(enamiPadron.corporateGoodStandingDate) && !hasAlertRule(['ENAMI_CORP_CERT_EXPIRED_90D']));
    }

    // P7: COMPRADORES (condicional)
    const privateDigests = offtakeDigests.filter(
        (d) => !String(d.data?.documentCategory || '').toUpperCase().startsWith('ENAMI_')
    );
    byPillar.P7_COMPRADORES.applicable = privateDigests.length > 0;
    if (privateDigests.length > 0) {
        const allHaveBuyer = privateDigests.every((d) => Boolean(String(d.data?.buyerEntityName || '').trim()));
        const allHaveExpiry = privateDigests.every((d) => Boolean(extractDigestExpiryIso(d.data || {})));
        const allHaveTms = privateDigests.every((d) => {
            const v = extractDigestMonthlyTms(d.data || {});
            return v !== null && v > 0;
        });
        countCheck('P7_COMPRADORES', allHaveBuyer);
        countCheck('P7_COMPRADORES', allHaveExpiry);
        countCheck('P7_COMPRADORES', allHaveTms);
    }

    // UBICACION
    const hasExactCoords =
        data.hasExactLocation === true ||
        (data.geoFix &&
            typeof data.geoFix.lat === 'number' &&
            typeof data.geoFix.lng === 'number' &&
            String(data.locationPrecision || '').toUpperCase() !== 'COMMUNE_CENTROID' &&
            String(data.locationPrecision || '').toUpperCase() !== 'NONE');
    countCheck('UBICACION', Boolean(hasExactCoords) && !hasAlertRule(['SITE_EXACT_COORDS_MISSING']));
    countCheck('UBICACION', Boolean(String(data.commune || primaryTenure.commune || '').trim()));

    // Agregar conteos de alertas activas / conflictos / bloqueos / aclaraciones por bucket
    let blockingAlertsCount = 0;
    let criticalNonBlockingCount = 0;
    for (const a of alerts) {
        const bucketKey = inferPillarBucketForAlert(a);
        const b = byPillar[bucketKey];
        const kind = a.kind || inferAlertKindFromRuleCode(a.ruleCode);
        b.openFindingsCount = (b.openFindingsCount || 0) + 1;
        if (kind === 'CONFLICT_CROSS_PILLAR' || kind === 'CONFLICT_TEMPORAL_AMBIGUOUS') b.conflicts += 1;
        if (a.blocking || a.blockingOperation) {
            b.blockingCount += 1;
            blockingAlertsCount += 1;
        } else if (a.severity === 'CRITICAL') {
            criticalNonBlockingCount += 1;
        }
        if (a.status === 'CLARIFIED_PENDING_REVIEW' || a.metadata?.hasClarificationAttachment === true) {
            b.clarificationsPending += 1;
        }
    }

    let totalCriticalPresent = 0;
    let totalCriticalRequired = 0;
    let totalCriticalMissing = 0;
    let totalConflicts = 0;
    let totalBlocking = 0;
    let totalClarificationsPending = 0;

    for (const b of Object.values(byPillar)) {
        totalCriticalPresent += b.criticalPresent;
        totalCriticalRequired += b.criticalTotal;
        totalCriticalMissing += b.criticalMissing;
        totalConflicts += b.conflicts;
        totalBlocking += b.blockingCount;
        totalClarificationsPending += b.clarificationsPending;
    }

    const findingsSummary: FindingsSummary = {
        byPillar,
        totalCriticalPresent,
        totalCriticalRequired,
        totalCriticalMissing,
        totalConflicts,
        totalBlocking,
        totalClarificationsPending,
        evaluatedAtMs: params.evaluatedAtMs,
    };

    const realEligibility: OperationalEligibility =
        normalizedStage === 'DESIGN_NO_EXPLOITATION'
            ? 'DESIGN_ONLY'
            : blockingAlertsCount > 0
            ? 'BLOCKED_LEGAL'
            : totalCriticalMissing > 0 || totalConflicts > 0 || criticalNonBlockingCount > 0
            ? 'ELIGIBLE_WITH_GAPS'
            : 'ELIGIBLE';

    return { findingsSummary, realEligibility };
}

export function buildAlertsSummaryFromList(
    alerts: EvaluatedComplianceAlert[],
    evaluatedAtMs: number,
    regulatoryStage?: string | null,
    extra?: {
        findingsSummary?: FindingsSummary;
        realEligibility?: OperationalEligibility;
    }
): ProjectAlertsSummary {
    const activeOnly = (alerts || []).filter((a) => !isAlertStatusResolved(a?.status));
    const sorted = sortAlertsForSummary(activeOnly);
    let criticalCount = 0;
    let attentionCount = 0;
    let blockingCount = 0;
    let openGapsCount = 0;

    for (const a of sorted) {
        if (a.severity === 'CRITICAL') criticalCount += 1;
        else if (a.severity === 'ATTENTION') attentionCount += 1;
        if (a.blocking || a.blockingOperation) blockingCount += 1;
        else if (
            a.severity === 'CRITICAL' ||
            (a.kind || inferAlertKindFromRuleCode(a.ruleCode)) === 'MISSING_CRITICAL' ||
            (a.kind || inferAlertKindFromRuleCode(a.ruleCode)) === 'CONFLICT_CROSS_PILLAR' ||
            (a.kind || inferAlertKindFromRuleCode(a.ruleCode)) === 'CONFLICT_TEMPORAL_AMBIGUOUS'
        ) {
            openGapsCount += 1;
        }
    }

    const normalizedStage = String(regulatoryStage || '').trim().toUpperCase();
    const operationalEligibility: OperationalEligibility =
        normalizedStage === 'DESIGN_NO_EXPLOITATION'
            ? 'DESIGN_ONLY'
            : blockingCount > 0
            ? 'BLOCKED_LEGAL'
            : 'ELIGIBLE';

    const realEligibility: OperationalEligibility =
        extra?.realEligibility ||
        (normalizedStage === 'DESIGN_NO_EXPLOITATION'
            ? 'DESIGN_ONLY'
            : blockingCount > 0
            ? 'BLOCKED_LEGAL'
            : openGapsCount > 0
            ? 'ELIGIBLE_WITH_GAPS'
            : 'ELIGIBLE');

    const blockingReasons: NonNullable<ProjectAlertsSummary['blockingReasons']> = [];
    const seenBlockingKeys = new Set<string>();
    for (const a of sorted) {
        if (!(a.blocking || a.blockingOperation)) continue;
        const codeUpper = String(a.ruleCode || '').trim().toUpperCase();
        const titleTrimmed = a.title.slice(0, 240);
        const tab = a.remediationTab || '';
        const dueKey = a.dueDate || '';
        const semanticKey = dueKey
            ? `${codeUpper}|${tab}|${dueKey}`
            : `${codeUpper}|${tab}|${titleTrimmed.trim().toUpperCase()}`;
        if (seenBlockingKeys.has(semanticKey)) continue;
        seenBlockingKeys.add(semanticKey);
        blockingReasons.push({
            ruleCode: a.ruleCode,
            title: titleTrimmed,
            ...(a.remediationTab ? { remediationTab: a.remediationTab } : {}),
        });
        if (blockingReasons.length >= 20) break;
    }

    const topAlerts: NonNullable<ProjectAlertsSummary['topAlerts']> = [];
    const seenTopKeys = new Set<string>();
    for (const a of sorted) {
        const codeUpper = String(a.ruleCode || '').trim().toUpperCase();
        const tab = a.remediationTab || '';
        const dedupScope = a.dueDate || a.sourceEntityId || a.title.trim().toUpperCase();
        const semanticKey = `${codeUpper}|${tab}|${dedupScope}`;
        if (seenTopKeys.has(semanticKey) || seenTopKeys.has(`id:${a.alertId}`)) continue;
        seenTopKeys.add(semanticKey);
        seenTopKeys.add(`id:${a.alertId}`);
        topAlerts.push({
            alertId: a.alertId,
            category: a.category,
            ruleCode: a.ruleCode,
            severity: a.severity,
            blocking: Boolean(a.blocking || a.blockingOperation),
            ...(a.remediationTab ? { remediationTab: a.remediationTab } : {}),
            title: a.title,
            dueDate: a.dueDate,
            daysRemaining: a.daysRemaining,
        });
        if (topAlerts.length >= 6) break;
    }

    return {
        openCount: sorted.length,
        criticalCount,
        attentionCount,
        blockingCount,
        openGapsCount,
        operationalEligibility,
        realEligibility,
        ...(extra?.findingsSummary ? { findingsSummary: extra.findingsSummary } : {}),
        blockingReasons,
        topAlerts,
        evaluatedAtMs,
    };
}

