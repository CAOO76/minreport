import {
    type PillarFinding,
    type ProjectInstrumentSummary,
    type ProjectOwnershipSummary,
} from '../../contracts/mining-projects.contracts';
import {
    MiningComplianceAlertsEngine,
    evaluateProjectComplianceAlerts,
    type ReconcileProjectAlertsResult,
} from './MiningComplianceAlertsEngine';
import { replaceIsoDatesWithChilean } from './alerts/alert-helpers';
import { offtakeFlagsToPillarFindings } from './pillars/offtake-crosscheck';
import {
    buildCanonicalFindingId,
    isRuleOwnedByComplianceEngine,
    resolveCanonicalFieldForRule,
    RULE_CATALOG,
} from './pillars/registry';
import { consolidateCommercialAndOfftake } from './consolidation/commercial-consolidation';
import { consolidateCorePillars } from './consolidation/core-pillars';
import { buildPassiveSnapshot } from './consolidation/geo-resolver';
import {
    cleanPositiveNumber,
    cleanString,
    normalizePillarRecords,
} from './consolidation/normalizers';
import type {
    ConsolidatedPureInput as BaseConsolidatedPureInput,
    ConsolidatedPureOutput as BaseConsolidatedPureOutput,
    ConsolidationPillarSource,
    FieldProvenanceEntry,
    FieldProvenanceMap,
    NormalizedPillarRecord,
    ProjectConsolidationOptions,
} from './consolidation/types';

export type ProjectComplianceAlertsEvaluation = ReturnType<typeof evaluateProjectComplianceAlerts>;

export interface ConsolidatedPureInput extends BaseConsolidatedPureInput {
    accountTaxId?: string | null;
}

export interface ConsolidatedPureOutput extends BaseConsolidatedPureOutput {
    alertEval: ProjectComplianceAlertsEvaluation;
}

export interface ProjectConsolidationResult extends ConsolidatedPureOutput {
    projectId: string;
    tenantId: string;
    reconciliation?: ReconcileProjectAlertsResult;
    consolidatedAtIso: string;
}

export type {
    ConsolidationPillarSource,
    FieldProvenanceEntry,
    FieldProvenanceMap,
    ProjectConsolidationOptions,
};

function isExtractedMissingFindingContradictedByP8(
    ruleCode: string,
    ctx: {
        mergedTenure: Record<string, any>;
        mergedSern: Record<string, any>;
        mergedDigest: Record<string, any>;
        thirdPartyContractFinal: Record<string, any> | null;
        enamiPadron: Record<string, any> | null;
        projectData: Record<string, any>;
        projectPatch: Record<string, any>;
        buyersSummary: { buyers?: string[]; earliestExpiryDate?: string | null; totalMonthlyTms?: number | null };
    }
): boolean {
    const {
        mergedTenure,
        mergedSern,
        mergedDigest,
        thirdPartyContractFinal,
        enamiPadron,
        projectData,
        projectPatch,
        buyersSummary,
    } = ctx;

    switch (ruleCode) {
        case 'INSTRUMENT_RESOLUTION_MISSING':
            return Boolean(cleanString(mergedSern.resolutionNumber || mergedDigest.resolutionNumber));
        case 'INSTRUMENT_RESOLUTION_DATE_MISSING':
            return Boolean(cleanString(mergedSern.resolutionDate || mergedDigest.resolutionDate));
        case 'INSTRUMENT_TPM_MISSING':
            return cleanPositiveNumber(mergedSern.authorizedMonthlyTpm ?? mergedDigest.authorizedMonthlyTpm) !== null;
        case 'INSTRUMENT_COMMUNE_MISSING':
            return Boolean(
                cleanString(
                    mergedSern.siteCommuneDeclared ||
                        mergedDigest.siteCommuneDeclared ||
                        projectPatch.siteCommuneDeclared ||
                        projectPatch.commune ||
                        projectData.commune
                )
            );
        case 'CDV_ISSUE_DATE_MISSING':
            return Boolean(cleanString(mergedTenure.cdvIssueDate));
        case 'CDV_CONCESSION_NAME_MISSING':
            return Boolean(cleanString(mergedTenure.concessionName));
        case 'CDV_OWNER_NAME_MISSING':
            return Boolean(cleanString(mergedTenure.registeredOwnerName));
        case 'CDV_INSCRIPTION_KEYS_MISSING':
            return Boolean(
                cleanString(mergedTenure.conservadorMinas) &&
                    cleanString(mergedTenure.fojas) &&
                    cleanString(mergedTenure.numero) &&
                    mergedTenure.anio
            );
        case 'CDV_LOCATION_MISSING':
            return Boolean(cleanString(mergedTenure.commune || projectPatch.commune || projectData.commune));
        case 'TGR_FOLIO_MISSING':
            return Boolean(cleanString(mergedTenure.tgrPatentFolio));
        case 'TGR_PAID_YEARS_MISSING':
            return Array.isArray(mergedTenure.tgrPatentPaidYears) && mergedTenure.tgrPatentPaidYears.length > 0;
        case 'TGR_RECEIPT_FOLIO_MISSING':
            return Boolean(cleanString(mergedTenure.tgrReceiptFolio));
        case 'TGR_RECEIPT_PAYMENT_DATE_MISSING':
            return Boolean(cleanString(mergedTenure.tgrReceiptPaymentDate));
        case 'THIRD_PARTY_GRANTOR_MISSING':
            return Boolean(cleanString(thirdPartyContractFinal?.grantorName));
        case 'THIRD_PARTY_EXPIRY_MISSING':
            return Boolean(
                thirdPartyContractFinal?.isIndefinite === true ||
                    cleanString(thirdPartyContractFinal?.endDate)
            );
        case 'THIRD_PARTY_REGISTRY_REF_MISSING':
            return Boolean(
                cleanString(
                    thirdPartyContractFinal?.notaryOrRegistryRef ||
                        thirdPartyContractFinal?.repertorioNumber
                )
            );
        case 'ENAMI_PADRON_NUMBER_MISSING':
            return Boolean(cleanString(enamiPadron?.padronNumber));
        case 'ENAMI_EXPIRY_DATE_MISSING':
            return Boolean(cleanString(enamiPadron?.expiryDate));
        case 'ENAMI_QUOTA_MISSING':
            return cleanPositiveNumber(enamiPadron?.authorizedMonthlyTms) !== null;
        case 'ENAMI_CORP_CERT_MISSING':
            return Boolean(cleanString(enamiPadron?.corporateGoodStandingDate));
        case 'ENAMI_REP_POWERS_MISSING':
            return Boolean(cleanString(enamiPadron?.legalRepPowersExpiryDate));
        case 'BUYER_ENTITY_NAME_MISSING':
            return Array.isArray(buyersSummary.buyers) && buyersSummary.buyers.length > 0;
        case 'BUYER_CONTRACT_EXPIRY_MISSING':
            return Boolean(cleanString(buyersSummary.earliestExpiryDate));
        case 'BUYER_VOLUME_LIMIT_MISSING':
            return cleanPositiveNumber(buyersSummary.totalMonthlyTms) !== null;
        default:
            return false;
    }
}

/**
 * MINREPORT — MOTOR DETERMINISTA ÚNICO DE CONSOLIDACIÓN P8 (`ProjectConsolidationEngine`)
 *
 * Única fuente de verdad server-side para consolidar una faena minera con matriz de autoridad
 * estricta y trazabilidad `fieldProvenance` delegada en `src/core/mining/consolidation/*`.
 */
export function consolidateProjectStatePure(input: ConsolidatedPureInput): ConsolidatedPureOutput {
    const nowMs =
        typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const projectData = input.projectData || {};
    const tenures = Array.isArray(input.tenures) ? input.tenures : [];
    const primaryTenure = tenures[0];
    const existingTenure = primaryTenure?.data ? { ...primaryTenure.data } : {};

    const prevProvenance: FieldProvenanceMap =
        projectData.fieldProvenance && typeof projectData.fieldProvenance === 'object'
            ? { ...(projectData.fieldProvenance as FieldProvenanceMap) }
            : {};
    const fieldProvenance: FieldProvenanceMap = { ...prevProvenance };

    const setProv = (
        fieldPath: string,
        sourcePillar: ConsolidationPillarSource,
        casSha256?: string | null,
        sourcePage?: number | null,
        verbatimExcerpt?: string | null
    ) => {
        fieldProvenance[fieldPath] = {
            sourcePillar,
            ...(casSha256 ? { casSha256 } : {}),
            ...(typeof sourcePage === 'number' ? { sourcePage } : {}),
            ...(verbatimExcerpt ? { verbatimExcerpt: verbatimExcerpt.slice(0, 320) } : {}),
            updatedAtIso: nowIso,
        };
    };

    const records = normalizePillarRecords(input.pillarExtractions || [], input.legalDocuments || []);
    const latestByPillar = (p: ConsolidationPillarSource): NormalizedPillarRecord | undefined =>
        records.find((r) => r.pillar === p);

    const p1Cdv = latestByPillar('P1_CDV');
    const p2Cert = latestByPillar('P2_TGR_CERT');
    const p2Receipt = latestByPillar('P2_TGR_RECEIPT');
    const p3ThirdParty = latestByPillar('P3_THIRD_PARTY');
    const p4Instrument = latestByPillar('P4_INSTRUMENT');
    const p5Clarification = latestByPillar('P5_CLARIFICATION');
    const p6EnamiRecords = records.filter((r) => r.pillar === 'P6_ENAMI');
    const p7BuyerRecords = records.filter(
        (r) => r.pillar === 'P7_OFFTAKE' || r.pillar === 'P7_COMPRADORES'
    );
    const p6Enami = p6EnamiRecords[0];
    const p7Compradores = p7BuyerRecords[0];

    const projectPatch: Record<string, any> = {};
    const tenurePatch: Record<string, any> = {};


    const {
        rolByPillar,
        surfaceByPillar,
        pertenenciasByPillar,
        ownerByPillar,
        communeByPillar,
        mergedTenure,
        mergedSern,
        mergedDigest,
        instExpiryIso,
        thirdPartyContractFinal,
        effectiveLegalExpiryDate,
        effectiveLegalExpirySource,
        hasExactLocation,
        locationPrecision,
    } = consolidateCorePillars({
        projectData,
        existingTenure,
        projectPatch,
        tenurePatch,
        prevProvenance,
        p1Cdv,
        p2Cert,
        p2Receipt,
        p3ThirdParty,
        p4Instrument,
        nowIso,
        preserveManualGeoFix: input.preserveManualGeoFix,
        setProv,
    });

    const {
        enamiSummary,
        buyersSummary,
        offtakeSummary,
        offtakeCrossCheckFlags,
        mergedTenuresForCrossCheck,
    } = consolidateCommercialAndOfftake({
        projectId: input.projectId,
        tenantId: input.tenantId,
        projectData,
        existingTenure,
        projectPatch,
        tenurePatch,
        tenures,
        offtakeDigests: input.offtakeDigests,
        mergedSern,
        effectiveLegalExpiryDate,
        p5Clarification,
        p6Enami,
        p6EnamiRecords,
        p7Compradores,
        p7BuyerRecords,
        rolByPillar,
        surfaceByPillar,
        ownerByPillar,
        nowMs,
        setProv,
    });

    // ── 10. Resúmenes O(1) (`ownershipSummary`, `instrumentSummary`, `passiveModuleSnapshot`, `crossPillarEvidence`, `findings`, `findingsSummary`, `realEligibility`) ──
    const titleType = (cleanString(mergedTenure.exploitationTitleType) || 'OWNED') as any;
    const isOwn = titleType === 'OWNED';
    const ownershipSummary: ProjectOwnershipSummary = {
        isOwn,
        titleType,
        label: isOwn ? 'Concesión Propia' : String(thirdPartyContractFinal?.customTitleLabel || titleType),
        cdvIssueDate: cleanString(mergedTenure.cdvIssueDate) || null,
        registeredOwnerName: cleanString(mergedTenure.registeredOwnerName) || null,
        rolNacionalMinero: cleanString(mergedTenure.rolNacionalMinero) || null,
    };
    projectPatch.ownershipSummary = ownershipSummary;

    const instCategory = (cleanString(mergedDigest.instrumentCategory) ||
        (cleanString(projectPatch.regulatoryStage || projectData.regulatoryStage) === 'DECLARACION_MINERA'
            ? 'DECLARACION_MINERA'
            : cleanString(projectPatch.regulatoryStage || projectData.regulatoryStage) === 'DESIGN_NO_EXPLOITATION'
            ? 'PROYECTO_DISENO'
            : 'PEC')) as any;
    const instExpMs = instExpiryIso ? Date.parse(`${instExpiryIso}T23:59:59.999Z`) : null;
    const instrumentSummary: ProjectInstrumentSummary = {
        instrumentCategory: instCategory,
        label: cleanString(mergedDigest.originalDocumentTitle) || String(instCategory),
        resolutionNumber: cleanString(mergedSern.resolutionNumber || mergedDigest.resolutionNumber) || null,
        expiryDate: instExpiryIso,
        authorizedMonthlyTpm:
            cleanPositiveNumber(mergedSern.authorizedMonthlyTpm ?? mergedDigest.authorizedMonthlyTpm) ?? null,
        isExpired: instExpMs !== null && Number.isFinite(instExpMs) ? nowMs > instExpMs : false,
    };
    projectPatch.instrumentSummary = instrumentSummary;

    const crossPillarEvidence = {
        rolByPillar,
        communeByPillar,
        surfaceByPillar,
        pertenenciasByPillar,
        ownerByPillar,
    };
    projectPatch.crossPillarEvidence = crossPillarEvidence;

    // Filtrar `pillarExtractions` para considerar SOLO extracciones ganadoras (`latestByPillar`),
    // nunca extracciones históricas/reemplazadas.
    const winningRecords = [
        p1Cdv,
        p2Cert,
        p2Receipt,
        p3ThirdParty,
        p4Instrument,
        p5Clarification,
        p6Enami,
        p7Compradores,
    ].filter((r): r is NormalizedPillarRecord => Boolean(r));
    const winningRecordIds = new Set(winningRecords.map((r) => r.id));
    const winningPillarExtractions = (input.pillarExtractions || []).filter((pe) =>
        winningRecordIds.has(pe.id)
    );

    // Construir `findings` consolidados en una sola pasada SSOT (con `accountTaxId`) y 0 duplicados
    const alertEvalForConsolidation = evaluateProjectComplianceAlerts({
        projectId: input.projectId,
        tenantId: input.tenantId,
        projectData: {
            ...projectData,
            ...projectPatch,
            sernageomin: mergedSern,
            instrumentDigest: mergedDigest,
        },
        tenures: mergedTenuresForCrossCheck.map((td, idx) => ({
            id: tenures[idx]?.id || `ten_${input.projectId}_${idx}`,
            data: td,
        })),
        legalDocuments: input.legalDocuments || [],
        pillarExtractions: winningPillarExtractions,
        offtakeDigests: input.offtakeDigests || [],
        offtakeCrossCheckFlags,
        accountTaxId: input.accountTaxId ?? null,
        nowMs,
    });

    const findingsMap = new Map<string, PillarFinding>();
    const liveRuleFieldKeys = new Set<string>();
    const buildSemanticKey = (
        ruleCode: string,
        canonicalField: string,
        dueDate?: string | null,
        scopeEntityId?: string | null
    ): string => {
        const scopePart = String(dueDate || scopeEntityId || '').trim().toLowerCase();
        return `${ruleCode}|${canonicalField.toLowerCase()}|${scopePart}`;
    };

    // 1) Alertas vivas de `MiningComplianceAlertsEngine` (SSOT principal)
    for (const a of alertEvalForConsolidation.alerts) {
        const ruleCode = String(a.ruleCode || '').trim().toUpperCase();
        const catalogEntry = RULE_CATALOG[ruleCode];
        const pillarId = a.pillarId || catalogEntry?.pillarId || 'P8_GLOBAL';
        const canonicalField = resolveCanonicalFieldForRule(ruleCode, a.field);
        const dueDate = a.dueDate ?? null;
        const scopeEntityId = a.sourceEntityId ?? null;
        const semanticKey = buildSemanticKey(ruleCode, canonicalField, dueDate, scopeEntityId);
        if (findingsMap.has(semanticKey)) continue;

        const findingId =
            a.findingId ||
            buildCanonicalFindingId({
                ruleCode,
                pillarId,
                field: canonicalField,
                scopeEntityId,
                dueDate,
            });
        liveRuleFieldKeys.add(`${ruleCode}|${canonicalField.toLowerCase()}`);
        findingsMap.set(semanticKey, {
            findingId,
            kind: a.kind || catalogEntry?.kind || 'WARNING',
            severity: a.severity,
            ruleCode,
            pillarId,
            field: canonicalField,
            sources: scopeEntityId ? [{ pillarId, documentId: scopeEntityId }] : [],
            sourcePage: null,
            remediationTab: a.remediationTab || catalogEntry?.remediationTab || 'OVERVIEW',
            blockingOperation: Boolean(a.blockingOperation ?? a.blocking),
            status:
                a.status === 'CLARIFIED_PENDING_REVIEW'
                    ? 'CLARIFIED_PENDING_REVIEW'
                    : a.status === 'RESOLVED_BY_DOC'
                    ? 'RESOLVED_BY_DOC'
                    : 'OPEN',
            clarificationDocId: a.clarificationDocId ?? null,
            dueDate,
            daysRemaining: a.daysRemaining ?? null,
            title: replaceIsoDatesWithChilean(a.title).slice(0, 220),
        });
    }

    // 2) Fallback deduplicado de `offtakeCrossCheckFlags` si el proyecto no está cerrado ni resuelto
    if (String(projectData.operationalStatus || 'ACTIVE').trim().toUpperCase() !== 'CLOSED') {
        const resolvedIdSet = new Set(alertEvalForConsolidation.resolvedAlertIds || []);
        for (const flFinding of offtakeFlagsToPillarFindings(offtakeCrossCheckFlags, {
            pillarId: 'P8_GLOBAL',
        })) {
            const ruleCode = String(flFinding.ruleCode || '').trim().toUpperCase();
            const canonicalField = resolveCanonicalFieldForRule(ruleCode, flFinding.field);
            const semanticKey = buildSemanticKey(
                ruleCode,
                canonicalField,
                flFinding.dueDate ?? null,
                flFinding.sources?.[0]?.documentId ?? null
            );
            if (findingsMap.has(semanticKey) || liveRuleFieldKeys.has(`${ruleCode}|${canonicalField.toLowerCase()}`)) {
                continue;
            }
            const matchingResolved = Array.from(resolvedIdSet).some((id) =>
                id.toLowerCase().includes(ruleCode.toLowerCase())
            );
            if (matchingResolved) continue;
            findingsMap.set(semanticKey, {
                ...flFinding,
                field: canonicalField,
                title: replaceIsoDatesWithChilean(flFinding.title).slice(0, 220),
            });
        }
    }

    // 3) Heredar EXCLUSIVAMENTE hallazgos propios de extracción de extracciones ganadoras (`latestByPillar`),
    // sin regla dedicada en `MiningComplianceAlertsEngine` y que no contradigan el estado consolidado P8.
    const mergedEnamiPadron =
        (projectPatch.enamiPadron && typeof projectPatch.enamiPadron === 'object'
            ? projectPatch.enamiPadron
            : projectData.enamiPadron && typeof projectData.enamiPadron === 'object'
            ? projectData.enamiPadron
            : null) as Record<string, any> | null;

    for (const pe of winningPillarExtractions) {
        if (!Array.isArray(pe.data?.findings)) continue;
        for (const rawFinding of pe.data.findings as PillarFinding[]) {
            if (!rawFinding || typeof rawFinding !== 'object' || !rawFinding.ruleCode) continue;
            const rawStatus = String(rawFinding.status || 'OPEN').trim().toUpperCase();
            if (rawStatus === 'RESOLVED' || rawStatus === 'RESOLVED_BY_DOC' || rawStatus === 'RESOLVED_AUTO') {
                continue;
            }
            const ruleCode = String(rawFinding.ruleCode).trim().toUpperCase();
            if (isRuleOwnedByComplianceEngine(ruleCode)) continue;
            if (
                isExtractedMissingFindingContradictedByP8(ruleCode, {
                    mergedTenure,
                    mergedSern,
                    mergedDigest,
                    thirdPartyContractFinal,
                    enamiPadron: mergedEnamiPadron,
                    projectData,
                    projectPatch,
                    buyersSummary,
                })
            ) {
                continue;
            }

            const canonicalField = resolveCanonicalFieldForRule(ruleCode, rawFinding.field);
            const dueDate = rawFinding.dueDate ?? null;
            const scopeEntityId = rawFinding.sources?.[0]?.documentId ?? null;
            const semanticKey = buildSemanticKey(ruleCode, canonicalField, dueDate, scopeEntityId);
            if (findingsMap.has(semanticKey)) continue;
            if (!dueDate && !scopeEntityId && liveRuleFieldKeys.has(`${ruleCode}|${canonicalField.toLowerCase()}`)) {
                continue;
            }

            const catalogEntry = RULE_CATALOG[ruleCode];
            const pillarId = rawFinding.pillarId || catalogEntry?.pillarId || 'P8_GLOBAL';
            const findingId = buildCanonicalFindingId({
                ruleCode,
                pillarId,
                field: canonicalField,
                scopeEntityId,
                dueDate,
            });
            findingsMap.set(semanticKey, {
                ...rawFinding,
                findingId,
                ruleCode,
                pillarId,
                field: canonicalField,
                title: replaceIsoDatesWithChilean(rawFinding.title).slice(0, 220),
            });
        }
    }

    const findings = Array.from(findingsMap.values());
    const findingsSummary = alertEvalForConsolidation.findingsSummary;
    const realEligibility = alertEvalForConsolidation.realEligibility;

    projectPatch.findings = findings;
    projectPatch.findingsSummary = findingsSummary;
    projectPatch.alertsSummary = alertEvalForConsolidation.alertsSummary;
    if (alertEvalForConsolidation.alertsSummary.operationalEligibility) {
        projectPatch.operationalEligibility =
            alertEvalForConsolidation.alertsSummary.operationalEligibility;
    }
    projectPatch.realEligibility = realEligibility;
    projectPatch.fieldProvenance = fieldProvenance;
    projectPatch.lastConsolidatedAt = nowIso;
    projectPatch.updatedAt = nowIso;

    const mergedProjectForSnapshot = { ...projectData, ...projectPatch, projectId: input.projectId, tenantId: input.tenantId };
    projectPatch.passiveModuleSnapshot = buildPassiveSnapshot(mergedProjectForSnapshot, nowIso);

    const tenurePatches: ConsolidatedPureOutput['tenurePatches'] = [];
    if (Object.keys(tenurePatch).length > 0) {
        tenurePatch.updatedAt = nowIso;
        if (primaryTenure) {
            tenurePatches.push({
                tenureId: primaryTenure.id,
                patch: tenurePatch,
                isNew: false,
            });
        } else {
            tenurePatches.push({
                tenureId: `ten_${input.projectId}`,
                patch: {
                    projectId: input.projectId,
                    tenantId: input.tenantId,
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    crsDatum: 'SIRGAS-Chile',
                    ...tenurePatch,
                    createdAt: nowIso,
                },
                isNew: true,
            });
        }
    }

    return {
        projectPatch,
        tenurePatches,
        fieldProvenance,
        effectiveLegalExpiryDate,
        effectiveLegalExpirySource,
        locationPrecision,
        hasExactLocation,
        enamiSummary,
        buyersSummary,
        offtakeSummary,
        offtakeCrossCheckFlags,
        findings,
        findingsSummary,
        realEligibility,
        crossPillarEvidence,
        alertEval: alertEvalForConsolidation,
    };
}

export class ProjectConsolidationEngine {
    public static readonly consolidateProjectStatePure = consolidateProjectStatePure;

    /**
     * Reconciliador único P8 server-side:
     * Lee todas las colecciones de la faena, aplica la matriz de autoridad estricta,
     * persiste atómicamente en `project_profiles` y `mining_tenures`, y dispara
     * `MiningComplianceAlertsEngine.reconcileProjectAlerts`.
     */
    public static async consolidateProject(
        db: FirebaseFirestore.Firestore | any,
        tenantId: string,
        projectId: string,
        opts: ProjectConsolidationOptions = {}
    ): Promise<ProjectConsolidationResult> {
        const cleanTenantId = String(tenantId || '').trim();
        const cleanProjectId = String(projectId || '').trim();
        if (!cleanTenantId || !cleanProjectId) {
            throw new Error('ProjectConsolidationEngine.consolidateProject requiere tenantId y projectId.');
        }

        const nowMs =
            typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
        const nowIso = new Date(nowMs).toISOString();

        const projectRef = db.collection('project_profiles').doc(cleanProjectId);
        const projectSnap = await projectRef.get();
        if (!projectSnap.exists) {
            throw new Error(`PROJECT_NOT_FOUND: No existe project_profiles/${cleanProjectId}.`);
        }

        const projectData = projectSnap.data() || {};
        const docTenantId = String(projectData.tenantId || projectData.accountId || cleanTenantId).trim();
        if (docTenantId !== cleanTenantId) {
            throw new Error('TENANT_MISMATCH: El proyecto no pertenece al tenant especificado.');
        }

        const [tenuresSnap, legalDocsSnap, pillarExtractionsSnap, offtakeSnap, accountSnap] =
            await Promise.all([
                projectRef
                    .collection('mining_tenures')
                    .get()
                    .catch(() => ({ docs: [] })),
                projectRef
                    .collection('legal_documents')
                    .get()
                    .catch(() => ({ docs: [] })),
                projectRef
                    .collection('pillar_extractions')
                    .get()
                    .catch(() => ({ docs: [] })),
                projectRef
                    .collection('commercial_offtake_digests')
                    .get()
                    .catch(() => ({ docs: [] })),
                db
                    .collection('accounts')
                    .doc(cleanTenantId)
                    .get()
                    .catch(() => null),
            ]);

        const tenures = (tenuresSnap.docs || []).map((d: any) => ({ id: d.id, data: d.data() || {} }));
        const legalDocuments = (legalDocsSnap.docs || []).map((d: any) => ({
            id: d.id,
            data: d.data() || {},
        }));
        const pillarExtractions = (pillarExtractionsSnap.docs || []).map((d: any) => ({
            id: d.id,
            data: d.data() || {},
        }));
        const offtakeDigests = (offtakeSnap.docs || []).map((d: any) => ({
            id: d.id,
            data: d.data() || {},
        }));
        const accountTaxId = accountSnap?.exists
            ? String(accountSnap.data()?.taxId || accountSnap.data()?.rut || '').trim() || null
            : null;

        const consolidated = consolidateProjectStatePure({
            tenantId: cleanTenantId,
            projectId: cleanProjectId,
            projectData,
            tenures,
            legalDocuments,
            pillarExtractions,
            offtakeDigests,
            accountTaxId,
            nowMs,
            preserveManualGeoFix: opts.preserveManualGeoFix,
        });

        // Persistencia atómica con `WriteBatch` si está disponible en Firestore SDK (fallback compatible con mock)
        if (typeof db.batch === 'function') {
            const batch = db.batch();
            batch.set(projectRef, consolidated.projectPatch, { merge: true });
            for (const tp of consolidated.tenurePatches) {
                const tenureRef = projectRef.collection('mining_tenures').doc(tp.tenureId);
                batch.set(tenureRef, tp.patch, { merge: true });
            }
            await batch.commit();
        } else {
            await projectRef.set(consolidated.projectPatch, { merge: true });
            for (const tp of consolidated.tenurePatches) {
                const tenureRef = projectRef.collection('mining_tenures').doc(tp.tenureId);
                await tenureRef.set(tp.patch, { merge: true });
            }
        }

        let reconciliation: ReconcileProjectAlertsResult | undefined;
        if (!opts.skipAlertReconciliation) {
            reconciliation = await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                db,
                cleanTenantId,
                cleanProjectId,
                nowMs,
                consolidated.alertEval
            );
        }

        return {
            projectId: cleanProjectId,
            tenantId: cleanTenantId,
            ...consolidated,
            reconciliation,
            consolidatedAtIso: nowIso,
        };
    }
}
