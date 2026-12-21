import {
    type FindingsSummary,
    type OperationalEligibility,
    type PillarFinding,
    type ProjectInstrumentSummary,
    type ProjectOwnershipSummary,
    type RegulatoryStage,
} from '../../contracts/mining-projects.contracts';
import {
    MiningComplianceAlertsEngine,
    evaluateProjectComplianceAlerts,
    type ReconcileProjectAlertsResult,
} from './MiningComplianceAlertsEngine';
import {
    buildDeterministicFindingId,
    offtakeFlagsToPillarFindings,
} from './pillars/offtake-crosscheck';
import { consolidateCommercialAndOfftake } from './consolidation/commercial-consolidation';
import { consolidateCorePillars } from './consolidation/core-pillars';
import { buildPassiveSnapshot } from './consolidation/geo-resolver';
import {
    cleanPositiveNumber,
    cleanString,
    normalizePillarRecords,
} from './consolidation/normalizers';
import type {
    ConsolidatedPureInput,
    ConsolidatedPureOutput,
    ConsolidationPillarSource,
    FieldProvenanceEntry,
    FieldProvenanceMap,
    NormalizedPillarRecord,
    ProjectConsolidationOptions,
    ProjectConsolidationResult,
} from './consolidation/types';

export type {
    ConsolidationPillarSource,
    FieldProvenanceEntry,
    FieldProvenanceMap,
    ProjectConsolidationOptions,
    ConsolidatedPureInput,
    ConsolidatedPureOutput,
    ProjectConsolidationResult,
};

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

    // Construir `findings` consolidados (offtake + alertas/conflictos evaluados) + `findingsSummary` + `realEligibility`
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
        pillarExtractions: input.pillarExtractions || [],
        offtakeDigests: input.offtakeDigests || [],
        offtakeCrossCheckFlags,
        nowMs,
    });

    const findingsMap = new Map<string, PillarFinding>();
    for (const flFinding of offtakeFlagsToPillarFindings(offtakeCrossCheckFlags, {
        pillarId: 'P8_GLOBAL',
    })) {
        findingsMap.set(flFinding.findingId, flFinding);
    }
    for (const pe of input.pillarExtractions || []) {
        if (Array.isArray(pe.data?.findings)) {
            for (const f of pe.data.findings as PillarFinding[]) {
                if (f && typeof f === 'object' && f.findingId && !findingsMap.has(f.findingId)) {
                    findingsMap.set(f.findingId, f);
                }
            }
        }
    }
    for (const a of alertEvalForConsolidation.alerts) {
        const pillarId = a.pillarId || 'P8_GLOBAL';
        const field = a.field || a.ruleCode.toLowerCase();
        const findingId = a.findingId || buildDeterministicFindingId(pillarId, a.ruleCode, field, []);
        if (!findingsMap.has(findingId)) {
            findingsMap.set(findingId, {
                findingId,
                kind: a.kind || 'WARNING',
                severity: a.severity,
                ruleCode: a.ruleCode,
                pillarId,
                field,
                sources: a.sourceEntityId ? [{ pillarId, documentId: a.sourceEntityId }] : [],
                sourcePage: null,
                remediationTab: a.remediationTab || 'OVERVIEW',
                blockingOperation: Boolean(a.blockingOperation ?? a.blocking),
                status:
                    a.status === 'CLARIFIED_PENDING_REVIEW'
                        ? 'CLARIFIED_PENDING_REVIEW'
                        : a.status === 'RESOLVED_BY_DOC'
                        ? 'RESOLVED_BY_DOC'
                        : 'OPEN',
                clarificationDocId: a.clarificationDocId ?? null,
                dueDate: a.dueDate ?? null,
                daysRemaining: a.daysRemaining ?? null,
                title: a.title.slice(0, 220),
            });
        }
    }

    const findings = Array.from(findingsMap.values());
    const findingsSummary = alertEvalForConsolidation.findingsSummary;
    const realEligibility = alertEvalForConsolidation.realEligibility;

    projectPatch.findings = findings;
    projectPatch.findingsSummary = findingsSummary;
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

        const [tenuresSnap, legalDocsSnap, pillarExtractionsSnap, offtakeSnap] = await Promise.all([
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

        const consolidated = consolidateProjectStatePure({
            tenantId: cleanTenantId,
            projectId: cleanProjectId,
            projectData,
            tenures,
            legalDocuments,
            pillarExtractions,
            offtakeDigests,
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
                nowMs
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
