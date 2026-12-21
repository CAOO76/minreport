import type {
    BuyersSummary,
    ComplianceAlertCategory,
    DynamicCrossCheckFlag,
    DynamicFactSeverity,
    EnamiSummary,
    OfftakeSummary,
    RemediationTab,
} from '../../../contracts/mining-projects.contracts';
import { parseChileanDecimalNumber } from '../ChileanLegalDateParser';
import { RULE_CATALOG } from '../pillars/registry';
import {
    formatChileanDateDdMmYyyy,
    formatDateIso,
    normalizeMiningText,
    parseDateUtcMs,
    parseStrictIsoDateUtcMs,
    replaceIsoDatesWithChilean,
    sanitizeIdPart,
} from './alert-helpers';
import { inferAlertKindFromRuleCode } from './eligibility-summary';
import { computeOfftakeSummaryAndTms } from './offtake-helpers';
import { evaluateTgrScopeAlerts } from './tgr-patent-rules';
import {
    DAY_MS,
    type EvaluatedComplianceAlert,
    type EvaluateProjectAlertsPureInput,
    type PushAlertFn,
} from './types';

const DEDICATED_TYPED_EXPIRY_RULES = new Set([
    'INSTRUMENT_EXPIRED',
    'INSTRUMENT_EXPIRING_60D',
    'INSTRUMENT_EXPIRING_180D',
    'CLOSURE_PLAN_EXPIRED',
    'CLOSURE_PLAN_EXPIRING_60D',
    'CLOSURE_PLAN_EXPIRING_180D',
    'THIRD_PARTY_TITLE_EXPIRED',
    'THIRD_PARTY_TITLE_30D',
    'THIRD_PARTY_TITLE_90D',
    'EFFECTIVE_VALIDITY_TRUNCATED',
    'ENAMI_PADRON_EXPIRED',
    'ENAMI_PADRON_EXPIRING_30D',
]);

function isMainInstrumentOrClosureExpiryDeadline(
    dl: Record<string, any>,
    normLabel: string,
    remediationTab: RemediationTab
): boolean {
    const dlId = String(dl.deadlineId || '').trim().toLowerCase();
    if (dlId === 'p8_dl_instrument_expiry' || dlId === 'p8_dl_closure_plan_expiry') {
        return true;
    }
    if (remediationTab !== 'INSTRUMENTO') return false;
    if (/\b(?:AUDITORIA|QUINQUENAL|GARANTIA|BOLETA|POLIZA|AVISO\s+ART\s*21)\b/.test(normLabel)) {
        return false;
    }
    const isExpiryWord =
        /\b(?:VENCIMIENTO|EXPIRACION|TERMINO|VIGENCIA|FIN\s+DE\s+VIDA\s+UTIL|CADUCIDAD|PLAZO\s+MAXIMO)\b/.test(
            normLabel
        );
    const isInstrumentTarget =
        /\b(?:PEC|DECLARACION\s+MINERA|SERNAGEOMIN|RESOLUCION|PERMISO|INSTRUMENTO|PROYECTO\s+DE\s+EXPLOTACION|PROYECTO\s+MINERO)\b/.test(
            normLabel
        );
    const isClosureTarget = /\b(?:PLAN\s+DE\s+CIERRE|LEY\s*20\s*551)\b/.test(normLabel);
    return (
        (isExpiryWord && (isInstrumentTarget || isClosureTarget)) ||
        (isClosureTarget && /\b(?:VENC|EXPIR|TERMIN|VIGENC|FIN)\b/.test(normLabel))
    );
}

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
    existingAlerts?: readonly EvaluatedComplianceAlert[];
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
        existingAlerts,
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
            const dueCl = formatChileanDateDdMmYyyy(dueIso);
            if (daysRemaining <= 0) {
                const msg = `Padrón Minero ENAMI vencido (${dueCl}): despacho a plantas ENAMI bloqueado.`;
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
                const msg = `Padrón Minero ENAMI vence en ${daysRemaining} días (${dueCl}).`;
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
                reasons.push(
                    `Poderes representante vencidos (${formatChileanDateDdMmYyyy(formatDateIso(powersExpMs))})`
                );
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

    const dedicatedTypedDueKeys = new Set<string>();
    for (const a of existingAlerts || []) {
        const code = String(a.ruleCode || '').trim().toUpperCase();
        if (!DEDICATED_TYPED_EXPIRY_RULES.has(code)) continue;
        if (a.remediationTab && a.dueDate) {
            dedicatedTypedDueKeys.add(`${a.remediationTab}|${a.dueDate.slice(0, 10)}`);
        }
    }

    const collectedDeadlines: Array<{
        dl: Record<string, any>;
        idx: number;
        sourceKind: 'legal_documents' | 'instrument_digest' | 'commercial_offtake_digests';
        sourceEntityId: string;
        remediationTab: RemediationTab;
        dueMs: number;
        dueIso: string;
        label: string;
        normalizedLabel: string;
    }> = [];
    const seenDeadlineSemanticKeys = new Set<string>();

    const collectDeadlineList = (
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
            const dueIso = formatDateIso(dueMs);
            const label = String(dl.label || 'Hito regulatorio / contractual').trim();
            const normalizedLabel = normalizeMiningText(label) || 'HITO';
            const dedupKey = `${remediationTab}|${normalizedLabel}|${dueIso}`;
            if (seenDeadlineSemanticKeys.has(dedupKey)) continue;
            seenDeadlineSemanticKeys.add(dedupKey);
            collectedDeadlines.push({
                dl,
                idx,
                sourceKind,
                sourceEntityId,
                remediationTab,
                dueMs,
                dueIso,
                label,
                normalizedLabel,
            });
        }
    };

    if (Array.isArray(instrumentDigest.extractedDeadlines)) {
        collectDeadlineList(instrumentDigest.extractedDeadlines, 'instrument_digest', 'instrument');
    }
    for (const docItem of legalDocuments) {
        if (Array.isArray(docItem.data?.extractedDeadlines)) {
            collectDeadlineList(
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
            collectDeadlineList(
                digest.data.extractedDeadlines,
                'commercial_offtake_digests',
                digest.id,
                digest.data?.documentCategory
            );
        }
    }

    for (const item of collectedDeadlines) {
        const { dl, idx, sourceKind, sourceEntityId, remediationTab, dueMs, dueIso, label, normalizedLabel } = item;
        const leadDays =
            typeof dl.leadAlertDays === 'number' && Number.isFinite(dl.leadAlertDays) && dl.leadAlertDays > 0
                ? Math.floor(dl.leadAlertDays)
                : 30;
        const daysRemaining = Math.floor((dueMs - todayUtcMs) / DAY_MS);
        if (daysRemaining > leadDays) continue;

        const isOfftake = sourceKind === 'commercial_offtake_digests';
        // Suprimir `LEGAL_DEADLINE_*` cuando ya existe alerta tipada dedicada para `(remediationTab, dueDate)`
        // o corresponde al vencimiento principal del instrumento SERNAGEOMIN / Plan de Cierre Ley 20.551.
        if (!isOfftake) {
            if (dedicatedTypedDueKeys.has(`${remediationTab}|${dueIso}`)) {
                continue;
            }
            if (isMainInstrumentOrClosureExpiryDeadline(dl, normalizedLabel, remediationTab)) {
                continue;
            }
        } else if (
            remediationTab === 'ENAMI' &&
            dedicatedTypedDueKeys.has(`${remediationTab}|${dueIso}`)
        ) {
            continue;
        }

        const dueCl = formatChileanDateDdMmYyyy(dueIso);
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
                ? `${label} vencido (${dueCl}).`
                : `${label} vence en ${daysRemaining} días (${dueCl}).`;

        pushAlert({
            alertId: `${pidKey}_${sanitizeIdPart(sourceEntityId)}_dl_${idx}`,
            tenantId,
            projectId,
            category,
            ruleCode,
            field: `${sourceKind}.${sanitizeIdPart(normalizedLabel)}`,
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
        const catalogEntry = RULE_CATALOG[codeUpper];
        const isBlockingFlag =
            catalogEntry?.blockingOperation ??
            (codeUpper === 'PROJECT_IN_DESIGN_NO_EXPLOITATION' ||
                codeUpper === 'PROJECT_TITLE_EXPIRED' ||
                codeUpper === 'EXPLORATION_CONCESSION_NO_EXPLOITATION' ||
                codeUpper === 'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY' ||
                codeUpper === 'OFFTAKE_QUOTA_EXCEEDS_SERNAGEOMIN_TPM');
        const targetTab: RemediationTab =
            codeUpper === 'PROJECT_IN_DESIGN_NO_EXPLOITATION'
                ? 'INSTRUMENTO'
                : codeUpper === 'PROJECT_TITLE_EXPIRED' ||
                  codeUpper === 'EXPLORATION_CONCESSION_NO_EXPLOITATION'
                ? 'DOMINIO'
                : buyersSummary.activeContractCount > 0
                ? 'PODERES_COMPRA'
                : 'ENAMI';
        const formattedMessage = replaceIsoDatesWithChilean(String(fl.message || codeUpper));
        pushAlert({
            alertId: `${pidKey}_offtake_${sanitizeIdPart(codeUpper)}`,
            tenantId,
            projectId,
            category:
                codeUpper === 'PROJECT_IN_DESIGN_NO_EXPLOITATION' ||
                codeUpper === 'PROJECT_TITLE_EXPIRED' ||
                codeUpper === 'EXPLORATION_CONCESSION_NO_EXPLOITATION'
                    ? 'CONCESSION_STATUS'
                    : 'BUYER_CONTRACT_DEADLINE',
            kind: catalogEntry?.kind || inferAlertKindFromRuleCode(codeUpper),
            ruleCode: codeUpper,
            pillarId:
                targetTab === 'ENAMI'
                    ? 'P6_ENAMI'
                    : targetTab === 'PODERES_COMPRA'
                    ? 'P7_COMPRADORES'
                    : catalogEntry?.pillarId || 'P8_GLOBAL',
            field: catalogEntry?.field || 'offtakeCrossCheckFlags',
            severity: fl.severity || 'CRITICAL',
            blocking: isBlockingFlag,
            blockingOperation: isBlockingFlag,
            remediationTab: targetTab,
            title: formattedMessage.slice(0, 220),
            summary: formattedMessage.slice(0, 400),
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
