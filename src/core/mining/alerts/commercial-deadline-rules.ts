import type {
    BuyersSummary,
    ComplianceAlertCategory,
    DynamicCrossCheckFlag,
    DynamicFactSeverity,
    EnamiSummary,
    OfftakeSummary,
    RemediationTab,
} from '../../../contracts/mining-projects.contracts';
import { parseChileanDateToIso, parseChileanDecimalNumber } from '../ChileanLegalDateParser';
import { buildDeterministicFindingId } from '../pillars/offtake-crosscheck';
import {
    formatDateIso,
    parseDateUtcMs,
    parseStrictIsoDateUtcMs,
    sanitizeIdPart,
} from './alert-helpers';
import { inferAlertKindFromRuleCode } from './eligibility-summary';
import { computeOfftakeSummaryAndTms } from './offtake-helpers';
import { evaluateTgrScopeAlerts } from './tgr-patent-rules';
import {
    DAY_MS,
    type EvaluateProjectAlertsPureInput,
    type PushAlertFn,
} from './types';

export interface CommercialDeadlineRulesInput {
    input: EvaluateProjectAlertsPureInput;
    tenures: NonNullable<EvaluateProjectAlertsPureInput['tenures']>;
    legalDocuments: NonNullable<EvaluateProjectAlertsPureInput['legalDocuments']>;
    pillarExtractions: NonNullable<EvaluateProjectAlertsPureInput['pillarExtractions']>;
    data: Record<string, any>;
    enamiPadron: Record<string, any>;
    instrumentDigest: Record<string, any>;
    tenantId: string;
    projectId: string;
    pidKey: string;
    regulatoryStage: string;
    hasEnamiPillarActive: boolean;
    hasGlobalTgrDoc: boolean;
    hasRolInProjectOrDocs: boolean;
    sernMonthlyTpm: number;
    nowMs: number;
    todayUtcMs: number;
    currentYear: number;
    currentMonth: number;
    currentDay: number;
    pushAlert: PushAlertFn;
}

export interface CommercialDeadlineRulesOutput {
    offtakeDigests: NonNullable<EvaluateProjectAlertsPureInput['offtakeDigests']>;
    offtakeSummary: OfftakeSummary;
    enamiSummary: EnamiSummary;
    buyersSummary: BuyersSummary;
}

export function evaluateCommercialAndDeadlineAlerts(
    params: CommercialDeadlineRulesInput
): CommercialDeadlineRulesOutput {
    const {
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
        pushAlert,
    } = params;

    // 7. Patente Minera TGR cuando no hay pertenencias registradas (faena activa sin `tenures[]`)
    if (tenures.length === 0 && regulatoryStage !== 'DESIGN_NO_EXPLOITATION') {
        const projectTgrPaidYear = Number(data.patenteTgrPaidYear || 0);
        const projectRebajadaYear = Number(data.patenteTgrRebajadaRequestedYear || 0);
        const projectSurfaceHa = Number(data.totalSurfaceHa || data.surfaceHa || 0);
        evaluateTgrScopeAlerts({
            pushAlert,
            pidKey,
            scopeKey: null,
            scopeLabel: '',
            tenantId,
            projectId,
            sourceRef: `project_profiles/${projectId}`,
            nowMs,
            todayUtcMs,
            currentYear,
            currentMonth,
            currentDay,
            hasTgrDoc: hasGlobalTgrDoc,
            paidYear: projectTgrPaidYear,
            explicitOverdue: false,
            rebajadaRequestedYear: projectRebajadaYear,
            surfaceHa: projectSurfaceHa,
            hasRol: hasRolInProjectOrDocs,
            skipRolMissing: false,
        });
    }

    // 7b. Pilar Opcional ENAMI (`P6`): Padrón, Cupo vs TPM SERNAGEOMIN, Vigencia Sociedad / Poderes 90d
    const enamiMonthlyTms = hasEnamiPillarActive
        ? parseChileanDecimalNumber(enamiPadron.authorizedMonthlyTms) ?? 0
        : 0;
    if (hasEnamiPillarActive) {
        const padronExpMs = parseStrictIsoDateUtcMs(enamiPadron.expiryDate);
        if (padronExpMs !== null) {
            const daysRemaining = Math.floor((padronExpMs - todayUtcMs) / DAY_MS);
            const dueIso = formatDateIso(padronExpMs);
            if (daysRemaining <= 0) {
                const msg = `Padrón Minero ENAMI vencido (${dueIso}): despacho a plantas ENAMI bloqueado.`;
                pushAlert({
                    alertId: `${pidKey}_enami_padron_expired`,
                    tenantId,
                    projectId,
                    category: 'ENAMI_PADRON',
                    ruleCode: 'ENAMI_PADRON_EXPIRED',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'ENAMI',
                    title: msg,
                    summary: msg,
                    dueDate: dueIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef: `project_profiles/${projectId}`,
                    metadata: { blocksEnamiDispatch: true },
                });
            } else if (daysRemaining <= 30) {
                const msg = `Padrón Minero ENAMI vence en ${daysRemaining} días (${dueIso}).`;
                pushAlert({
                    alertId: `${pidKey}_enami_padron_expiring_30d`,
                    tenantId,
                    projectId,
                    category: 'ENAMI_PADRON',
                    ruleCode: 'ENAMI_PADRON_EXPIRING_30D',
                    severity: 'ATTENTION',
                    blocking: false,
                    remediationTab: 'ENAMI',
                    title: msg,
                    summary: msg,
                    dueDate: dueIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef: `project_profiles/${projectId}`,
                });
            }
        }

        if (sernMonthlyTpm > 0 && enamiMonthlyTms > sernMonthlyTpm) {
            const msg = `Cupo mensual ENAMI (${enamiMonthlyTms} TMS/mes) excede capacidad autorizada SERNAGEOMIN (${sernMonthlyTpm} tpm).`;
            pushAlert({
                alertId: `${pidKey}_enami_quota_exceeds_sernageomin`,
                tenantId,
                projectId,
                category: 'ENAMI_PADRON',
                ruleCode: 'ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'ENAMI',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: {
                    blocksEnamiDispatch: true,
                    authorizedMonthlyTms: enamiMonthlyTms,
                    authorizedMonthlyTpm: sernMonthlyTpm,
                },
            });
        }

        const corpDateMs = parseStrictIsoDateUtcMs(enamiPadron.corporateGoodStandingDate);
        const corpAgeDays =
            corpDateMs !== null ? Math.floor((todayUtcMs - corpDateMs) / DAY_MS) : null;
        const corpExpired = corpAgeDays !== null && corpAgeDays > 90;

        const powersExpMs = parseStrictIsoDateUtcMs(enamiPadron.legalRepPowersExpiryDate);
        const powersDaysRemaining =
            powersExpMs !== null ? Math.floor((powersExpMs - todayUtcMs) / DAY_MS) : null;
        const powersExpired = powersDaysRemaining !== null && powersDaysRemaining <= 0;

        if (corpExpired || powersExpired) {
            const reasons: string[] = [];
            if (corpExpired && corpAgeDays !== null) {
                reasons.push(`Vigencia sociedad (${corpAgeDays} días > 90 días)`);
            }
            if (powersExpired && powersExpMs !== null) {
                reasons.push(`Poderes representante vencidos (${formatDateIso(powersExpMs)})`);
            }
            const dueIso =
                powersExpired && powersExpMs !== null
                    ? formatDateIso(powersExpMs)
                    : corpDateMs !== null
                    ? formatDateIso(corpDateMs + 90 * DAY_MS)
                    : null;
            const daysRem =
                powersExpired && powersDaysRemaining !== null
                    ? powersDaysRemaining
                    : corpAgeDays !== null
                    ? 90 - corpAgeDays
                    : null;
            const msg = `Certificado de Vigencia de Sociedad / Poderes ENAMI caducado: ${reasons.join(' y ')}.`;
            pushAlert({
                alertId: `${pidKey}_enami_corp_cert_expired_90d`,
                tenantId,
                projectId,
                category: 'ENAMI_PADRON',
                ruleCode: 'ENAMI_CORP_CERT_EXPIRED_90D',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'ENAMI',
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining: daysRem,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { blocksEnamiDispatch: true },
            });
        }
    }

    // 8. Hitos temporales `extractedDeadlines[]` en `legal_documents`, `instrumentDigest` y `commercial_offtake_digests`
    const resolveDocRemediationTab = (
        sourceKind: 'legal_documents' | 'instrument_digest' | 'commercial_offtake_digests',
        docCategory?: unknown
    ): RemediationTab => {
        if (sourceKind === 'instrument_digest') return 'INSTRUMENTO';
        const cat = String(docCategory || '').trim().toUpperCase();
        if (sourceKind === 'commercial_offtake_digests') {
            if (cat.startsWith('ENAMI_')) return 'ENAMI';
            return 'PODERES_COMPRA';
        }
        if (cat === 'CDV') return 'DOMINIO';
        if (cat === 'PATENTE_TGR') return 'PATENTE';
        if (cat === 'CONTRATO_TERCERO') return 'TIPO_USO';
        if (cat === 'RES_SERNAGEOMIN_DM' || cat === 'RES_SERNAGEOMIN_PM') return 'INSTRUMENTO';
        if (
            cat === 'ENAMI_PADRON' ||
            cat === 'ENAMI_CONTRACT' ||
            cat === 'ENAMI_CERTIFICATE' ||
            cat === 'ENAMI_ANEXO'
        ) {
            return 'ENAMI';
        }
        if (cat === 'PRIVATE_BUYER_CONTRACT' || cat === 'MAQUILA_AGREEMENT') {
            return 'PODERES_COMPRA';
        }
        return 'OVERVIEW';
    };

    const evaluateDeadlineList = (
        deadlines: unknown[],
        sourceKind: 'legal_documents' | 'instrument_digest' | 'commercial_offtake_digests',
        sourceEntityId: string,
        docCategory?: unknown
    ) => {
        const remediationTab = resolveDocRemediationTab(sourceKind, docCategory);
        for (let idx = 0; idx < deadlines.length; idx++) {
            const dl = deadlines[idx] as Record<string, any> | undefined;
            if (!dl || typeof dl !== 'object') continue;
            const dueMs = parseDateUtcMs(dl.dueDate);
            if (dueMs === null) continue;
            const leadDays =
                typeof dl.leadAlertDays === 'number' && Number.isFinite(dl.leadAlertDays) && dl.leadAlertDays > 0
                    ? Math.floor(dl.leadAlertDays)
                    : 30;
            const daysRemaining = Math.floor((dueMs - todayUtcMs) / DAY_MS);
            if (daysRemaining > leadDays) continue;

            const dueIso = formatDateIso(dueMs);
            const label = String(dl.label || 'Hito regulatorio / contractual').trim();
            const isOfftake = sourceKind === 'commercial_offtake_digests';
            const category: ComplianceAlertCategory = isOfftake
                ? 'BUYER_CONTRACT_DEADLINE'
                : 'LEGAL_DOCUMENT_DEADLINE';
            const ruleCode =
                daysRemaining <= 0
                    ? isOfftake
                        ? 'OFFTAKE_DEADLINE_EXPIRED'
                        : 'LEGAL_DEADLINE_EXPIRED'
                    : daysRemaining <= 15
                    ? isOfftake
                        ? 'OFFTAKE_DEADLINE_CRITICAL'
                        : 'LEGAL_DEADLINE_CRITICAL'
                    : isOfftake
                    ? 'OFFTAKE_DEADLINE_UPCOMING'
                    : 'LEGAL_DEADLINE_UPCOMING';
            const severity: DynamicFactSeverity = daysRemaining <= 15 ? 'CRITICAL' : 'ATTENTION';
            const msg =
                daysRemaining <= 0
                    ? `${label} vencido (${dueIso}).`
                    : `${label} vence en ${daysRemaining} días (${dueIso}).`;

            pushAlert({
                alertId: `${pidKey}_${sanitizeIdPart(sourceEntityId)}_dl_${idx}`,
                tenantId,
                projectId,
                category,
                ruleCode,
                severity,
                blocking: daysRemaining <= 0,
                remediationTab,
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining,
                status: 'OPEN',
                sourceRef: `${sourceKind}/${sourceEntityId}`,
                sourceEntityId,
            });
        }
    };

    if (Array.isArray(instrumentDigest.extractedDeadlines)) {
        evaluateDeadlineList(instrumentDigest.extractedDeadlines, 'instrument_digest', 'instrument');
    }
    for (const docItem of legalDocuments) {
        if (Array.isArray(docItem.data?.extractedDeadlines)) {
            evaluateDeadlineList(
                docItem.data.extractedDeadlines,
                'legal_documents',
                docItem.id,
                docItem.data?.documentCategory
            );
        }
    }
    const offtakeDigests = Array.isArray(input.offtakeDigests) ? input.offtakeDigests : [];
    for (const digest of offtakeDigests) {
        if (Array.isArray(digest.data?.extractedDeadlines)) {
            evaluateDeadlineList(
                digest.data.extractedDeadlines,
                'commercial_offtake_digests',
                digest.id,
                digest.data?.documentCategory
            );
        }
    }

    const { offtakeSummary, enamiSummary, buyersSummary, p6DigestTms, p7DigestTms } =
        computeOfftakeSummaryAndTms(offtakeDigests, todayUtcMs);
    const p6CommittedTms = Math.max(enamiMonthlyTms, p6DigestTms);
    const totalCommittedCommercialTms = Number((p6CommittedTms + p7DigestTms).toFixed(3));
    if (
        sernMonthlyTpm > 0 &&
        totalCommittedCommercialTms > sernMonthlyTpm &&
        (p6CommittedTms > 0 || p7DigestTms > 0)
    ) {
        const msg = `Cupo comercial sumado P6+P7 (${totalCommittedCommercialTms} TMS/mes: ENAMI ${p6CommittedTms} + Compradores ${p7DigestTms}) supera capacidad autorizada SERNAGEOMIN (${sernMonthlyTpm} tpm).`;
        pushAlert({
            alertId: `${pidKey}_comercial_quota_exceeds_tpm`,
            tenantId,
            projectId,
            category: 'BUYER_CONTRACT_DEADLINE',
            kind: 'REGULATORY_LIMIT',
            ruleCode: 'COMERCIAL_QUOTA_EXCEEDS_TPM',
            pillarId: p7DigestTms > 0 ? 'P7_COMPRADORES' : 'P6_ENAMI',
            field: 'monthlyVolumeLimitTms',
            severity: 'ATTENTION',
            blocking: false,
            blockingOperation: false,
            remediationTab: p7DigestTms > 0 ? 'PODERES_COMPRA' : 'ENAMI',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: {
                p6CommittedTms,
                p7CommittedTms: p7DigestTms,
                committedMonthlyTms: totalCommittedCommercialTms,
                authorizedMonthlyTpm: sernMonthlyTpm,
            },
        });
    }

    // 8b. Persistir `offtakeCrossCheckFlags` calculados por P8 (antes efímeros)
    const persistedOfftakeFlags: DynamicCrossCheckFlag[] = [
        ...(Array.isArray(input.offtakeCrossCheckFlags) ? input.offtakeCrossCheckFlags : []),
        ...(Array.isArray(data.offtakeCrossCheckFlags) ? data.offtakeCrossCheckFlags : []),
    ];
    for (const fl of persistedOfftakeFlags) {
        if (!fl || typeof fl !== 'object' || !fl.flagCode) continue;
        const codeUpper = String(fl.flagCode).trim().toUpperCase();
        const isBlockingFlag =
            codeUpper === 'PROJECT_IN_DESIGN_NO_EXPLOITATION' ||
            codeUpper === 'PROJECT_TITLE_EXPIRED' ||
            codeUpper === 'EXPLORATION_CONCESSION_NO_EXPLOITATION';
        const targetTab: RemediationTab =
            codeUpper === 'PROJECT_IN_DESIGN_NO_EXPLOITATION'
                ? 'INSTRUMENTO'
                : codeUpper === 'PROJECT_TITLE_EXPIRED' ||
                  codeUpper === 'EXPLORATION_CONCESSION_NO_EXPLOITATION'
                ? 'DOMINIO'
                : buyersSummary.activeContractCount > 0
                ? 'PODERES_COMPRA'
                : 'ENAMI';
        pushAlert({
            alertId: `${pidKey}_offtake_${sanitizeIdPart(codeUpper)}`,
            tenantId,
            projectId,
            category: isBlockingFlag ? 'CONCESSION_STATUS' : 'BUYER_CONTRACT_DEADLINE',
            kind: inferAlertKindFromRuleCode(codeUpper),
            ruleCode: codeUpper,
            pillarId: 'P8_GLOBAL',
            field: 'offtakeCrossCheckFlags',
            severity: fl.severity || 'CRITICAL',
            blocking: isBlockingFlag,
            blockingOperation: isBlockingFlag,
            remediationTab: targetTab,
            title: String(fl.message || codeUpper).slice(0, 220),
            summary: String(fl.message || codeUpper).slice(0, 400),
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    }

    // 8c. Propagar taxIdChecks inválidos desde `pillarExtractions`
    for (const pe of pillarExtractions) {
        const checks = pe.data?.deterministicValidations?.taxIdChecks;
        if (!Array.isArray(checks)) continue;
        for (const chk of checks) {
            if (!chk || chk.valid !== false || !chk.value) continue;
            const field = String(chk.field || 'taxId');
            const msg = `RUT inválido según Módulo-11 en ${field} (${chk.value}).`;
            pushAlert({
                alertId: `${pidKey}_pe_invalid_rut_${sanitizeIdPart(field)}`,
                tenantId,
                projectId,
                category: 'CROSS_PILLAR_CONFLICT',
                kind: 'INVALID_FORMAT',
                ruleCode: 'INVALID_CHILEAN_RUT_MOD11',
                pillarId: 'P5_KYC',
                field,
                severity: 'ATTENTION',
                blocking: false,
                blockingOperation: false,
                remediationTab: 'OVERVIEW',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef: `pillar_extractions/${pe.id}`,
                sourceEntityId: pe.id,
            });
        }
    }


    return {
        offtakeDigests,
        offtakeSummary,
        enamiSummary,
        buyersSummary,
    };
}
