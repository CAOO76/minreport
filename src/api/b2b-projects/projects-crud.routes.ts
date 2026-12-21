import crypto from 'crypto';
import type { Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    computeEffectiveLegalExpiryDate,
    CreateDraftProjectPayloadSchema,
    CreateMiningProjectPayloadSchema,
    MiningProjectProfileSchema,
    OfftakeSummarySchema,
    ResolveTemporalConflictPayloadSchema,
    UpdateMiningProjectPayloadSchema,
    type MiningProjectProfile,
} from '../../contracts/mining-projects.contracts';
import { AuditLedger } from '../../core/audit-ledger';
import { ProjectConsolidationEngine } from '../../core/mining/ProjectConsolidationEngine';
import { StepUpOtpService } from '../../core/security/StepUpOtpService';
import { extractClientIp, mutationRateLimiter } from '../../middleware/rateLimiter';
import {
    computeOfftakeSummaryFromDigests,
    sanitizeEnamiPadronForOperations,
    sanitizePayloadForOperations,
} from './offtake-geo-helpers';
import {
    buildPassiveModuleSnapshot,
    canAccessProject,
    computeCanonicalRequestStepUpHash,
    requireContractualAdmin,
    resolveEffectiveManagerUid,
    type B2BScopedRequest,
} from './project-context';
import {
    buildInstrumentSummaryFromProject,
    enrichProjectListRecord,
    normalizeIsoDateOnly,
    selectEligibleCoverMediaUrl,
} from './project-helpers';

const RESOLVED_ALERT_STATUSES = new Set(['RESOLVED', 'RESOLVED_BY_DOC', 'RESOLVED_AUTO']);

function isResolvedAlertStatus(status: unknown): boolean {
    return RESOLVED_ALERT_STATUSES.has(String(status || 'OPEN').trim().toUpperCase());
}

type TemporalConflictDomain = 'SERNAGEOMIN' | 'THIRD_PARTY' | 'ENAMI' | 'OFFTAKE';

const SERNAGEOMIN_TEMPORAL_FIELDS = new Set([
    'expiryDate',
    'resolutionDate',
    'notificationDate',
    'resolutionNumber',
    'authorizedMonthlyTpm',
    'usefulLifeYears',
    'art21NoticeDate',
    'closurePlanResolution',
    'closurePlanResolutionDate',
    'closurePlanExpiryDate',
    'closurePlanUsefulLifeYears',
    'closurePlanType',
    'closurePlanAuditDueDate',
    'rcaNumber',
    'financialGuaranteeExpiryDate',
    'quinquennialAuditDueDate',
    'isIndefinite',
]);

const THIRD_PARTY_TEMPORAL_FIELDS = new Set([
    'endDate',
    'contractEndDate',
    'startDate',
    'isIndefinite',
    'renewable',
    'inscriptionDate',
    'notificationDate',
    'notarizationDate',
    'grantorName',
    'grantorTaxId',
    'notaryOrRegistryRef',
    'repertorioNumber',
    'relativeTermRule',
]);

const ENAMI_TEMPORAL_FIELDS = new Set([
    'expiryDate',
    'enamiExpiryDate',
    'effectiveTo',
    'effectiveFrom',
    'issueDate',
    'authorizedMonthlyTms',
    'padronNumber',
    'corporateGoodStandingDate',
    'legalRepPowersExpiryDate',
    'contractNumber',
    'renewalRule',
]);

const OFFTAKE_TEMPORAL_FIELDS = new Set([
    'expiryDate',
    'endDate',
    'contractEndDate',
    'effectiveTo',
    'monthlyVolumeLimitTms',
    'buyerEntityName',
]);

const TEMPORAL_DATE_LEAF_FIELDS = new Set([
    'expiryDate',
    'resolutionDate',
    'notificationDate',
    'art21NoticeDate',
    'closurePlanResolutionDate',
    'closurePlanExpiryDate',
    'closurePlanAuditDueDate',
    'financialGuaranteeExpiryDate',
    'quinquennialAuditDueDate',
    'endDate',
    'contractEndDate',
    'startDate',
    'inscriptionDate',
    'notarizationDate',
    'enamiExpiryDate',
    'effectiveTo',
    'effectiveFrom',
    'issueDate',
    'corporateGoodStandingDate',
    'legalRepPowersExpiryDate',
]);

const TEMPORAL_NUMERIC_LEAF_FIELDS = new Set([
    'authorizedMonthlyTpm',
    'authorizedMonthlyTms',
    'usefulLifeYears',
    'closurePlanUsefulLifeYears',
    'monthlyVolumeLimitTms',
]);

const TEMPORAL_BOOLEAN_LEAF_FIELDS = new Set(['isIndefinite', 'renewable']);

function resolveTemporalConflictTarget(params: {
    rawField: string;
    matchedPillarId?: string | null;
}): { domain: TemporalConflictDomain; canonicalKey: string; leaf: string } | null {
    const cleanField = String(params.rawField || '').trim();
    if (!cleanField) return null;
    const segments = cleanField.split('.').filter(Boolean);
    if (segments.some((s) => s === '__proto__' || s === 'prototype' || s === 'constructor')) {
        return null;
    }

    const leaf = segments[segments.length - 1] || cleanField;
    const prefix = segments.length >= 2 ? segments.slice(0, -1).join('.').toLowerCase() : '';
    const pillarUpper = String(params.matchedPillarId || '').trim().toUpperCase();

    let domain: TemporalConflictDomain | null = null;
    if (prefix === 'sernageomin' || prefix === 'instrumentdigest') {
        domain = 'SERNAGEOMIN';
    } else if (prefix === 'thirdpartycontract' || prefix === 'tenure.thirdpartycontract') {
        domain = 'THIRD_PARTY';
    } else if (prefix === 'enamipadron' || prefix === 'enami') {
        domain = 'ENAMI';
    } else if (prefix === 'offtake' || prefix === 'digest' || prefix === 'commercialofftake') {
        domain = 'OFFTAKE';
    } else if (!prefix) {
        if (
            leaf === 'closurePlanExpiryDate' ||
            leaf === 'closurePlanResolutionDate' ||
            leaf === 'closurePlanUsefulLifeYears' ||
            leaf === 'closurePlanResolution' ||
            leaf === 'resolutionDate' ||
            leaf === 'resolutionNumber' ||
            leaf === 'authorizedMonthlyTpm' ||
            leaf === 'usefulLifeYears' ||
            leaf === 'art21NoticeDate'
        ) {
            domain = 'SERNAGEOMIN';
        } else if (leaf === 'enamiExpiryDate' || leaf === 'authorizedMonthlyTms' || leaf === 'padronNumber') {
            domain = 'ENAMI';
        } else if (
            pillarUpper === 'P3_THIRD_PARTY' ||
            ((leaf === 'contractEndDate' || leaf === 'endDate' || leaf === 'isIndefinite') &&
                pillarUpper !== 'P4_SERNAGEOMIN' &&
                pillarUpper !== 'P4_INSTRUMENT' &&
                pillarUpper !== 'P6_ENAMI' &&
                pillarUpper !== 'P7_COMPRADORES' &&
                pillarUpper !== 'P7_OFFTAKE')
        ) {
            domain = 'THIRD_PARTY';
        } else if (pillarUpper === 'P6_ENAMI') {
            domain = 'ENAMI';
        } else if (pillarUpper === 'P7_COMPRADORES' || pillarUpper === 'P7_OFFTAKE') {
            domain = 'OFFTAKE';
        } else {
            domain = 'SERNAGEOMIN';
        }
    }

    if (!domain) return null;

    if (domain === 'SERNAGEOMIN') {
        if (!SERNAGEOMIN_TEMPORAL_FIELDS.has(leaf)) return null;
        return { domain, canonicalKey: leaf, leaf };
    }
    if (domain === 'THIRD_PARTY') {
        if (!THIRD_PARTY_TEMPORAL_FIELDS.has(leaf)) return null;
        return { domain, canonicalKey: leaf === 'contractEndDate' ? 'endDate' : leaf, leaf };
    }
    if (domain === 'ENAMI') {
        if (!ENAMI_TEMPORAL_FIELDS.has(leaf)) return null;
        return { domain, canonicalKey: leaf === 'enamiExpiryDate' ? 'expiryDate' : leaf, leaf };
    }
    if (!OFFTAKE_TEMPORAL_FIELDS.has(leaf)) return null;
    return { domain, canonicalKey: leaf, leaf };
}

function coerceTemporalConflictValue(
    leaf: string,
    rawChosenValue: string
): { value: unknown; isIndefiniteWord: boolean; resolvedEndDate?: string | null } {
    const trimmed = String(rawChosenValue || '').trim();
    const isIndefiniteWord = /^indefinid[oa]$/i.test(trimmed);

    if (TEMPORAL_BOOLEAN_LEAF_FIELDS.has(leaf)) {
        if (leaf === 'isIndefinite') {
            const isoFromDateChoice = normalizeIsoDateOnly(trimmed);
            if (isoFromDateChoice) {
                return { value: false, isIndefiniteWord: false, resolvedEndDate: isoFromDateChoice };
            }
        }
        if (/^(?:true|1|si|sí|indefinid[oa])$/i.test(trimmed)) {
            return { value: true, isIndefiniteWord: leaf === 'isIndefinite' ? true : isIndefiniteWord };
        }
        if (/^(?:false|0|no)$/i.test(trimmed)) {
            return { value: false, isIndefiniteWord: false };
        }
        return { value: Boolean(trimmed), isIndefiniteWord };
    }

    if (TEMPORAL_NUMERIC_LEAF_FIELDS.has(leaf)) {
        const cleaned = trimmed.replace(/\./g, '').replace(',', '.');
        const num = Number(cleaned);
        if (Number.isFinite(num) && num >= 0) {
            return { value: num, isIndefiniteWord: false };
        }
        return { value: trimmed, isIndefiniteWord: false };
    }

    if (TEMPORAL_DATE_LEAF_FIELDS.has(leaf)) {
        if (isIndefiniteWord) {
            return { value: null, isIndefiniteWord: true };
        }
        const iso = normalizeIsoDateOnly(trimmed);
        return { value: iso ?? trimmed, isIndefiniteWord: false };
    }

    return { value: trimmed, isIndefiniteWord };
}

function doesTemporalFieldMatch(candidateField: unknown, requestedField: string, leaf: string): boolean {
    const candClean = String(candidateField || '').trim().toLowerCase();
    if (!candClean) return false;
    const reqLower = requestedField.trim().toLowerCase();
    const leafLower = leaf.trim().toLowerCase();
    if (candClean === reqLower || candClean === leafLower) return true;
    const candLeaf = candClean.split('.').pop() || candClean;
    if (candLeaf === leafLower) return true;
    if (
        (leafLower === 'enddate' || leafLower === 'contractenddate') &&
        (candLeaf === 'enddate' || candLeaf === 'contractenddate')
    ) {
        return true;
    }
    if (
        (leafLower === 'expirydate' || leafLower === 'enamiexpirydate') &&
        (candLeaf === 'expirydate' || candLeaf === 'enamiexpirydate')
    ) {
        return true;
    }
    return false;
}

function markTemporalConflictsListResolved(
    list: unknown,
    requestedField: string,
    leaf: string
): { updated: any[]; changed: boolean } {
    if (!Array.isArray(list)) return { updated: [], changed: false };
    let changed = false;
    const updated = list.map((tc: any) => {
        if (!tc || typeof tc !== 'object') return tc;
        if (doesTemporalFieldMatch(tc.field, requestedField, leaf) && tc.status !== 'RESOLVED') {
            changed = true;
            return { ...tc, status: 'RESOLVED' };
        }
        return tc;
    });
    return { updated, changed };
}

/**
 * Rutas CRUD principales de faenas mineras (`/projects`, `/projects/assigned`,
 * `/projects/draft`, `/projects/:projectId`).
 */

export function registerProjectsListRoute(router: Router): void {
    /**
     * GET /api/b2b/projects
     * Enriquecido O(1) con `alertsSummary`, `ownershipSummary`, `instrumentSummary`,
     * `hasLocation`, `elevationM`, `hipobariaDs594Active` y `coverMediaUrl`.
     */
    router.get('/projects', async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const snap = await db
                .collection('project_profiles')
                .where('tenantId', '==', ctx.tenantId)
                .get();

            const projects = snap.docs
                .map((d) => enrichProjectListRecord({ projectId: d.id, ...(d.data() || {}) }))
                .filter((p) => canAccessProject(ctx, p.projectId, p))
                .sort((a: any, b: any) =>
                    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
                );

            const responsePayload = {
                success: true,
                operationalTopology: ctx.operationalTopology,
                maxSites: ctx.maxSites,
                projects,
            };

            return res.status(200).json(
                ctx.canAdminB2B ? responsePayload : sanitizePayloadForOperations(responsePayload)
            );
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error listando proyectos mineros.' });
        }
    });
}

export function registerProjectsStaticAndCrudRoutes(router: Router): void {
    /**
     * GET /api/b2b/projects/assigned
     * Interfaz Única Multi-Faena para `OPERATIONS_MANAGER` (y vista integrada en `SINGLE_SITE_INTEGRATED`).
     */
    router.get('/projects/assigned', async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const snap = await db
                .collection('project_profiles')
                .where('tenantId', '==', ctx.tenantId)
                .get();

            const candidateDocs = snap.docs.filter((doc) => {
                const p = doc.data() || {};
                if (ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' && ctx.canAdminB2B) {
                    return true;
                }
                if (ctx.assignedProjectIds.includes(doc.id)) return true;
                if (
                    String(p.primaryManagerUid || '') === ctx.uid ||
                    String(p.actingManagerUid || '') === ctx.uid ||
                    String(p.effectiveManagerUid || '') === ctx.uid
                ) {
                    return true;
                }
                return ctx.isSuperAdmin || ctx.isDevRoot;
            });

            const assignedProjects = await Promise.all(
                candidateDocs.map(async (doc) => {
                    const p = doc.data() || {};
                    const [alertsSnap, tenuresSnap, docsSnap, digestsSnap] = await Promise.all([
                        doc.ref.collection('compliance_alerts').limit(50).get().catch(() => null),
                        doc.ref.collection('mining_tenures').limit(50).get().catch(() => null),
                        doc.ref.collection('legal_documents').limit(50).get().catch(() => null),
                        p.offtakeSummary
                            ? Promise.resolve(null)
                            : doc.ref
                                  .collection('commercial_offtake_digests')
                                  .limit(50)
                                  .get()
                                  .catch(() => null),
                    ]);

                    const alerts = (alertsSnap?.docs || [])
                        .map((a) => ({ alertId: a.id, ...(a.data() || {}) }))
                        .filter((a: any) => !isResolvedAlertStatus(a.status));

                    const tenures = (tenuresSnap?.docs || []).map((t) => {
                        const td = t.data() || {};
                        return {
                            tenureId: t.id,
                            concessionName: td.concessionName || '',
                            concessionType: td.concessionType || 'EXPLOITATION',
                            rolNacionalMinero: td.rolNacionalMinero || '',
                            surfaceHa: td.surfaceHa || 0,
                            crsDatum: td.crsDatum || 'SIRGAS-Chile',
                            exploitationTitleType: td.exploitationTitleType || 'OWNED',
                            cdvIssueDate: td.cdvIssueDate || null,
                            effectiveLegalExpiryDate: td.effectiveLegalExpiryDate || null,
                        };
                    });

                    const operationalDocs = (docsSnap?.docs || [])
                        .map((d) => ({ documentId: d.id, ...(d.data() || {}) }))
                        .filter((d: any) => String(d.accessTier || '').toUpperCase() !== 'CONTRACTUAL_PRIVATE');

                    const resolvedOfftakeSummary = p.offtakeSummary
                        ? OfftakeSummarySchema.parse(p.offtakeSummary)
                        : computeOfftakeSummaryFromDigests(
                              (digestsSnap?.docs || []).map((d) => d.data() || {})
                          );

                    const resolvedEnamiPadron = ctx.canAdminB2B
                        ? p.enamiPadron || null
                        : sanitizeEnamiPadronForOperations(p.enamiPadron);

                    return enrichProjectListRecord({
                        ...p,
                        projectId: doc.id,
                        tenantId: ctx.tenantId,
                        projectName: p.projectName || '',
                        projectCode: p.projectCode || '',
                        countryCode: p.countryCode || 'CL',
                        region: p.region || '',
                        commune: p.commune || '',
                        mineralTargets: Array.isArray(p.mineralTargets) ? p.mineralTargets : [],
                        geoFix: p.geoFix || null,
                        regulatoryStage: p.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                        operationalStatus: p.operationalStatus || 'ACTIVE',
                        primaryManagerUid: p.primaryManagerUid || null,
                        actingManagerUid: p.actingManagerUid || null,
                        actingValidUntil: p.actingValidUntil || null,
                        effectiveManagerUid: resolveEffectiveManagerUid({
                            primaryManagerUid: p.primaryManagerUid,
                            actingManagerUid: p.actingManagerUid,
                            actingValidUntil: p.actingValidUntil,
                        }),
                        assignedMemberIds: Array.isArray(p.assignedMemberIds) ? p.assignedMemberIds : [],
                        sernageomin: p.sernageomin || null,
                        enamiPadron: resolvedEnamiPadron,
                        offtakeSummary: resolvedOfftakeSummary,
                        enamiSummary: p.enamiSummary || null,
                        buyersSummary: p.buyersSummary || null,
                        effectiveLegalExpiryDate: p.effectiveLegalExpiryDate || null,
                        tenures,
                        operationalDocuments: operationalDocs,
                        openAlertsCount: alerts.length,
                        criticalAlertsCount: alerts.filter((a: any) => a.severity === 'CRITICAL').length,
                        alerts,
                    });
                })
            );

            const responsePayload = {
                success: true,
                operationalTopology: ctx.operationalTopology,
                b2bScope: ctx.b2bScope || null,
                projects: assignedProjects,
            };

            return res.status(200).json(
                ctx.canAdminB2B ? responsePayload : sanitizePayloadForOperations(responsePayload)
            );
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error cargando cabina multi-faena.' });
        }
    });

    /**
     * POST /api/b2b/projects/draft
     * Crea una faena en estado borrador (`lifecycleState: 'DRAFT'`) con 1 paso (sin OTP).
     */
    router.post(
        '/projects/draft',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const parsed = CreateDraftProjectPayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload de borrador de faena inválido.',
                        code: 'INVALID_DRAFT_PROJECT_PAYLOAD',
                        details: parsed.error.format(),
                    });
                }

                const payload = parsed.data;

                const existingSnap = await db
                    .collection('project_profiles')
                    .where('tenantId', '==', ctx.tenantId)
                    .get();
                const existingActive = existingSnap.docs.filter(
                    (d) => String(d.data()?.operationalStatus || 'ACTIVE').toUpperCase() !== 'CLOSED'
                );

                if (ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' && existingActive.length >= 1) {
                    return res.status(409).json({
                        error: 'La cuenta está configurada en modalidad 1 faena integrada (SINGLE_SITE_INTEGRATED). Complete la conversión a MULTI_SITE_SEGREGATED antes de registrar una segunda faena.',
                        code: 'TOPOLOGY_UPGRADE_REQUIRED',
                        currentTopology: ctx.operationalTopology,
                        existingActiveCount: existingActive.length,
                    });
                }

                if (existingActive.length >= ctx.maxSites) {
                    return res.status(409).json({
                        error: `Se alcanzó el límite de faenas activas (${ctx.maxSites}) configurado para la cuenta.`,
                        code: 'MAX_SITES_LIMIT_REACHED',
                        maxSites: ctx.maxSites,
                    });
                }

                const nowIso = new Date().toISOString();
                const projectId = `prj_${crypto.randomBytes(8).toString('hex')}`;
                const primaryManagerUid =
                    ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' ? ctx.uid : null;

                const draftDoc = MiningProjectProfileSchema.parse({
                    projectId,
                    tenantId: ctx.tenantId,
                    projectName: payload.projectName,
                    projectCode: '',
                    countryCode: 'CL',
                    region: payload.region || '',
                    commune: payload.commune || '',
                    mineralTargets: [],
                    geoFix: null,
                    regulatoryStage: payload.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                    operationalStatus: 'ACTIVE',
                    lifecycleState: 'DRAFT',
                    hasLocation: false,
                    hasExactLocation: false,
                    locationPrecision: 'NONE',
                    elevationM: null,
                    hipobariaDs594Active: false,
                    effectiveLegalExpiryDate: null,
                    primaryManagerUid,
                    actingManagerUid: null,
                    actingValidUntil: null,
                    effectiveManagerUid: primaryManagerUid,
                    assignedMemberIds: primaryManagerUid ? [primaryManagerUid] : [],
                    sernageomin: {
                        resolutionNumber: '',
                        closurePlanResolution: '',
                        closurePlanType: 'PENDING',
                        rcaNumber: '',
                    },
                    enamiPadron: {
                        enrolled: false,
                        padronNumber: '',
                        enabledPlants: [],
                        modality: 'NONE',
                    },
                    createdAt: nowIso,
                    updatedAt: nowIso,
                    createdByUid: ctx.uid,
                });

                const finalDraftDoc: MiningProjectProfile = {
                    ...draftDoc,
                    passiveModuleSnapshot: buildPassiveModuleSnapshot(draftDoc),
                };

                const projectRef = db.collection('project_profiles').doc(projectId);
                await projectRef.set(finalDraftDoc);

                if (primaryManagerUid) {
                    try {
                        const memberRef = db
                            .collection('accounts')
                            .doc(ctx.tenantId)
                            .collection('members')
                            .doc(primaryManagerUid);
                        const userRef = db.collection('users').doc(primaryManagerUid);
                        await db.runTransaction(async (tx) => {
                            const [mSnap, uSnap] = await Promise.all([tx.get(memberRef), tx.get(userRef)]);
                            if (mSnap.exists) {
                                const prev = Array.isArray(mSnap.data()?.assignedProjectIds)
                                    ? mSnap.data()!.assignedProjectIds
                                    : [];
                                tx.set(
                                    memberRef,
                                    { assignedProjectIds: Array.from(new Set([...prev, projectId])), updatedAt: nowIso },
                                    { merge: true }
                                );
                            }
                            if (uSnap.exists) {
                                const uData = uSnap.data() || {};
                                const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                                const updatedMemberships = memberships.map((m: any) => {
                                    if (m?.accountId !== ctx.tenantId) return m;
                                    const mPrev = Array.isArray(m?.assignedProjectIds) ? m.assignedProjectIds : [];
                                    return {
                                        ...m,
                                        assignedProjectIds: Array.from(new Set([...mPrev, projectId])),
                                        updatedAt: Date.now(),
                                    };
                                });
                                tx.update(userRef, { memberships: updatedMemberships, updatedAt: Date.now() });
                            }
                        });
                    } catch {
                        // No bloquear creación de borrador si aún no existe ficha de usuario/miembro
                    }
                }

                await AuditLedger.record({
                    tenantId: ctx.tenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_MINING_PROJECT_DRAFT_CREATED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}`,
                    details: {
                        projectId,
                        projectName: finalDraftDoc.projectName,
                        regulatoryStage: finalDraftDoc.regulatoryStage,
                        lifecycleState: 'DRAFT',
                        operationalTopology: ctx.operationalTopology,
                        primaryManagerUid,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(201).json({
                    success: true,
                    project: enrichProjectListRecord(finalDraftDoc),
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error creando borrador de faena.' });
            }
        }
    );

    router.post(
        '/projects',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const parsed = CreateMiningProjectPayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload de creación de proyecto minero inválido.',
                        details: parsed.error.format(),
                    });
                }

                const payload = parsed.data;

                const existingSnap = await db
                    .collection('project_profiles')
                    .where('tenantId', '==', ctx.tenantId)
                    .get();
                const existingActive = existingSnap.docs.filter(
                    (d) => String(d.data()?.operationalStatus || 'ACTIVE').toUpperCase() !== 'CLOSED'
                );

                if (ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' && existingActive.length >= 1) {
                    return res.status(409).json({
                        error: 'La cuenta está configurada en modalidad 1 faena integrada (SINGLE_SITE_INTEGRATED). Complete la conversión a MULTI_SITE_SEGREGATED antes de registrar una segunda faena.',
                        code: 'TOPOLOGY_UPGRADE_REQUIRED',
                        currentTopology: ctx.operationalTopology,
                        existingActiveCount: existingActive.length,
                    });
                }

                if (existingActive.length >= ctx.maxSites) {
                    return res.status(409).json({
                        error: `Se alcanzó el límite de faenas activas (${ctx.maxSites}) configurado para la cuenta.`,
                        code: 'MAX_SITES_LIMIT_REACHED',
                        maxSites: ctx.maxSites,
                    });
                }

                const hashCheck = computeCanonicalRequestStepUpHash(req);
                if (!hashCheck.ok) {
                    return res.status(hashCheck.status).json({
                        error: hashCheck.error,
                        code: hashCheck.errorCode,
                    });
                }

                const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                    stepUpProof: payload.stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'PROJECT_CREATE',
                    payloadHash: hashCheck.payloadHash,
                    ipAddress: extractClientIp(req),
                    channel: 'WEB',
                });
                if (!stepUpRes.ok) {
                    return res.status(stepUpRes.status).json({
                        error: stepUpRes.error,
                        code: stepUpRes.errorCode,
                    });
                }

                const nowIso = new Date().toISOString();
                const projectId = `prj_${crypto.randomBytes(8).toString('hex')}`;
                const primaryManagerUid =
                    payload.primaryManagerUid !== undefined
                        ? payload.primaryManagerUid
                        : ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED'
                        ? ctx.uid
                        : null;

                const sernageomin = {
                    resolutionNumber: '',
                    closurePlanResolution: '',
                    closurePlanType: 'PENDING' as const,
                    rcaNumber: '',
                    ...(payload.sernageomin || {}),
                };
                const enamiPadron = {
                    enrolled: false,
                    padronNumber: '',
                    enabledPlants: [] as string[],
                    modality: 'NONE' as const,
                    ...(payload.enamiPadron || {}),
                };

                const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    sernageomin.expiryDate ?? null,
                    null
                );

                const projectDoc = MiningProjectProfileSchema.parse({
                    projectId,
                    tenantId: ctx.tenantId,
                    projectName: payload.projectName,
                    projectCode: payload.projectCode,
                    countryCode: 'CL',
                    region: payload.region,
                    commune: payload.commune,
                    mineralTargets: payload.mineralTargets,
                    geoFix: payload.geoFix ?? null,
                    regulatoryStage: payload.regulatoryStage,
                    operationalStatus: payload.operationalStatus,
                    primaryManagerUid,
                    actingManagerUid: null,
                    actingValidUntil: null,
                    effectiveManagerUid: primaryManagerUid,
                    assignedMemberIds: primaryManagerUid ? [primaryManagerUid] : [],
                    sernageomin,
                    enamiPadron,
                    effectiveLegalExpiryDate,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                    createdByUid: ctx.uid,
                });

                const passiveModuleSnapshot = buildPassiveModuleSnapshot(projectDoc);
                const finalDoc: MiningProjectProfile = {
                    ...projectDoc,
                    passiveModuleSnapshot,
                };

                const projectRef = db.collection('project_profiles').doc(projectId);
                await db.runTransaction(async (tx) => {
                    const memberRef = primaryManagerUid
                        ? db
                              .collection('accounts')
                              .doc(ctx.tenantId)
                              .collection('members')
                              .doc(primaryManagerUid)
                        : null;
                    const userRef = primaryManagerUid
                        ? db.collection('users').doc(primaryManagerUid)
                        : null;

                    const mSnap = memberRef ? await tx.get(memberRef) : null;
                    const uSnap = userRef ? await tx.get(userRef) : null;

                    tx.set(projectRef, finalDoc);

                    if (memberRef && mSnap?.exists) {
                        const prev = Array.isArray(mSnap.data()?.assignedProjectIds)
                            ? mSnap.data()!.assignedProjectIds
                            : [];
                        const mergedAssigned = Array.from(new Set([...prev, projectId]));
                        tx.set(
                            memberRef,
                            {
                                assignedProjectIds: mergedAssigned,
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        );

                        if (userRef && uSnap?.exists) {
                            const uData = uSnap.data() || {};
                            const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                            const updatedMemberships = memberships.map((m: any) => {
                                if (m?.accountId !== ctx.tenantId) return m;
                                const mPrev = Array.isArray(m?.assignedProjectIds)
                                    ? m.assignedProjectIds
                                    : [];
                                return {
                                    ...m,
                                    assignedProjectIds: Array.from(new Set([...mPrev, projectId])),
                                    updatedAt: Date.now(),
                                };
                            });
                            tx.update(userRef, {
                                memberships: updatedMemberships,
                                updatedAt: Date.now(),
                            });
                        }
                    } else if (userRef && uSnap?.exists) {
                        const uData = uSnap.data() || {};
                        const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                        const updatedMemberships = memberships.map((m: any) => {
                            if (m?.accountId !== ctx.tenantId) return m;
                            const mPrev = Array.isArray(m?.assignedProjectIds)
                                ? m.assignedProjectIds
                                : [];
                            return {
                                ...m,
                                assignedProjectIds: Array.from(new Set([...mPrev, projectId])),
                                updatedAt: Date.now(),
                            };
                        });
                        tx.update(userRef, {
                            memberships: updatedMemberships,
                            updatedAt: Date.now(),
                        });
                    }
                });

                await AuditLedger.record({
                    tenantId: ctx.tenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_MINING_PROJECT_CREATED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}`,
                    details: {
                        projectId,
                        projectName: finalDoc.projectName,
                        regulatoryStage: finalDoc.regulatoryStage,
                        operationalTopology: ctx.operationalTopology,
                        primaryManagerUid,
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(201).json({
                    success: true,
                    project: finalDoc,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error creando proyecto minero.' });
            }
        }
    );

    /**
     * GET /api/b2b/projects/:projectId
     */
    router.get('/projects/:projectId', async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            if (!projectId) {
                return res.status(400).json({ error: 'projectId requerido.' });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }

            const projectData: Record<string, any> = projectSnap.data() || {};
            if (String(projectData.tenantId || '') !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado a proyecto de otra cuenta.' });
            }

            if (!canAccessProject(ctx, projectId, projectData)) {
                return res.status(403).json({
                    error: 'Acceso denegado: la faena no está asignada a este usuario.',
                    code: 'PROJECT_ACCESS_DENIED',
                });
            }

            const [
                tenuresSnap,
                legalDocsSnap,
                digestsSnap,
                alertsSnap,
                assignmentsSnap,
                privateSnap,
                pillarExtractionsSnap,
            ] = await Promise.all([
                projectRef.collection('mining_tenures').limit(100).get(),
                projectRef.collection('legal_documents').limit(100).get(),
                projectRef.collection('commercial_offtake_digests').limit(100).get(),
                projectRef.collection('compliance_alerts').limit(100).get(),
                projectRef.collection('manager_assignments').limit(50).get(),
                ctx.canAdminB2B
                    ? projectRef.collection('legal_private').limit(50).get().catch(() => null)
                    : Promise.resolve(null),
                projectRef.collection('pillar_extractions').limit(100).get().catch(() => null),
            ]);

            const tenures = tenuresSnap.docs.map((d) => {
                const td = { tenureId: d.id, ...(d.data() || {}) } as Record<string, any>;
                if (!ctx.canAdminB2B && td.thirdPartyContract) {
                    const { dynamicFactsRefId: _omitRef, ...safeContract } = td.thirdPartyContract;
                    td.thirdPartyContract = safeContract;
                }
                return td;
            });
            const legalDocuments = legalDocsSnap.docs
                .map((d) => ({ documentId: d.id, ...(d.data() || {}) }))
                .filter(
                    (doc: any) =>
                        ctx.canAdminB2B || String(doc.accessTier || '').toUpperCase() !== 'CONTRACTUAL_PRIVATE'
                );
            const offtakeDigests = digestsSnap
                ? digestsSnap.docs.map((d) => ({ digestId: d.id, ...(d.data() || {}) }))
                : [];
            const complianceAlerts = alertsSnap.docs
                .map((d) => ({ alertId: d.id, ...(d.data() || {}) }))
                .filter((a: any) => !isResolvedAlertStatus(a.status));
            const managerAssignments = assignmentsSnap.docs
                .map((d) => ({ assignmentId: d.id, ...(d.data() || {}) }))
                .sort((a: any, b: any) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
            const privateLegalRecords =
                ctx.canAdminB2B && privateSnap
                    ? privateSnap.docs.map((d) => ({ recordId: d.id, ...(d.data() || {}) }))
                    : [];
            const pillarExtractions = pillarExtractionsSnap
                ? pillarExtractionsSnap.docs
                      .map((d) => ({ extractionId: d.id, ...(d.data() || {}) }))
                      .sort((a: any, b: any) =>
                          String(b.extractedAt || b.updatedAt || '').localeCompare(
                              String(a.extractedAt || a.updatedAt || '')
                          )
                      )
                : [];

            const enrichedProject = enrichProjectListRecord({
                projectId,
                ...projectData,
                ...(ctx.canAdminB2B
                    ? {}
                    : { enamiPadron: sanitizeEnamiPadronForOperations(projectData.enamiPadron) }),
                effectiveManagerUid: resolveEffectiveManagerUid({
                    primaryManagerUid: projectData.primaryManagerUid,
                    actingManagerUid: projectData.actingManagerUid,
                    actingValidUntil: projectData.actingValidUntil,
                }),
            });

            const responsePayload = {
                success: true,
                project: enrichedProject,
                tenures,
                legalDocuments,
                offtakeDigests,
                complianceAlerts,
                managerAssignments,
                pillarExtractions,
                ...(Array.isArray(enrichedProject.findings) ? { findings: enrichedProject.findings } : {}),
                ...(enrichedProject.findingsSummary
                    ? { findingsSummary: enrichedProject.findingsSummary }
                    : {}),
                ...(enrichedProject.realEligibility
                    ? { realEligibility: enrichedProject.realEligibility }
                    : {}),
                ...(ctx.canAdminB2B ? { privateLegalRecords } : {}),
            };

            return res.status(200).json(
                ctx.canAdminB2B ? responsePayload : sanitizePayloadForOperations(responsePayload)
            );
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error cargando detalle de faena.' });
        }
    });

    router.patch(
        '/projects/:projectId',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const parsed = UpdateMiningProjectPayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload de actualización de proyecto inválido.',
                        details: parsed.error.format(),
                    });
                }

                const projectRef = db.collection('project_profiles').doc(projectId);
                const projectSnap = await projectRef.get();
                if (!projectSnap.exists) {
                    return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
                }
                const existing = projectSnap.data() || {};
                const resourceTenantId = String(existing.tenantId || '').trim() || ctx.tenantId;
                if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                    return res.status(403).json({ error: 'Acceso denegado.' });
                }

                const payload = parsed.data;
                const mergedSernageomin = {
                    ...(existing.sernageomin || {}),
                    ...(payload.sernageomin || {}),
                };
                const mergedEnami = {
                    ...(existing.enamiPadron || {}),
                    ...(payload.enamiPadron || {}),
                };
                const nextStage = payload.regulatoryStage ?? existing.regulatoryStage ?? 'DESIGN_NO_EXPLOITATION';

                if (nextStage !== 'DESIGN_NO_EXPLOITATION') {
                    const tenuresSnap = await projectRef.collection('mining_tenures').limit(50).get();
                    const allExploration =
                        !tenuresSnap.empty &&
                        tenuresSnap.docs.every((d) => String(d.data()?.concessionType || '') === 'EXPLORATION');
                    if (allExploration) {
                        return res.status(400).json({
                            error: 'No es posible activar fase de explotación cuando todas las pertenencias son de EXPLORACIÓN (pedimento/manifestación).',
                            code: 'EXPLORATION_CANNOT_EXPLOIT',
                        });
                    }
                }

                const hashCheck = computeCanonicalRequestStepUpHash(req);
                if (!hashCheck.ok) {
                    return res.status(hashCheck.status).json({
                        error: hashCheck.error,
                        code: hashCheck.errorCode,
                    });
                }

                const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                    stepUpProof: payload.stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'PROJECT_UPDATE',
                    payloadHash: hashCheck.payloadHash,
                    ipAddress: extractClientIp(req),
                    channel: 'WEB',
                });
                if (!stepUpRes.ok) {
                    return res.status(stepUpRes.status).json({
                        error: stepUpRes.error,
                        code: stepUpRes.errorCode,
                    });
                }

                const tenuresSnap = await projectRef.collection('mining_tenures').limit(100).get();
                const resolvedInstrumentExpiry =
                    mergedSernageomin.expiryDate ??
                    (payload.instrumentDigest !== undefined
                        ? payload.instrumentDigest?.expiryDate
                        : existing.instrumentDigest?.expiryDate) ??
                    null;
                const resolvedClosurePlanExpiry =
                    mergedSernageomin.closurePlanExpiryDate ??
                    (payload.instrumentDigest !== undefined
                        ? payload.instrumentDigest?.closurePlanExpiryDate
                        : existing.instrumentDigest?.closurePlanExpiryDate) ??
                    null;
                let effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    resolvedInstrumentExpiry,
                    resolvedClosurePlanExpiry
                );
                for (const tDoc of tenuresSnap.docs) {
                    const endDate = tDoc.data()?.thirdPartyContract?.endDate ?? null;
                    effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                        effectiveLegalExpiryDate,
                        endDate
                    );
                }

                const nowIso = new Date().toISOString();
                const updatedProject: Record<string, any> = {
                    ...existing,
                    tenantId: resourceTenantId,
                    ...(payload.projectName !== undefined ? { projectName: payload.projectName } : {}),
                    ...(payload.projectCode !== undefined ? { projectCode: payload.projectCode } : {}),
                    ...(payload.region !== undefined ? { region: payload.region } : {}),
                    ...(payload.commune !== undefined ? { commune: payload.commune } : {}),
                    ...(payload.mineralTargets !== undefined ? { mineralTargets: payload.mineralTargets } : {}),
                    ...(payload.geoFix !== undefined ? { geoFix: payload.geoFix } : {}),
                    ...(payload.designTargetInstrument !== undefined
                        ? { designTargetInstrument: payload.designTargetInstrument }
                        : {}),
                    ...(payload.designModuleStatus !== undefined
                        ? { designModuleStatus: payload.designModuleStatus }
                        : {}),
                    ...(payload.instrumentDigest !== undefined
                        ? { instrumentDigest: payload.instrumentDigest }
                        : {}),
                    ...(payload.kmzAsset !== undefined ? { kmzAsset: payload.kmzAsset } : {}),
                    ...(payload.elevationM !== undefined ? { elevationM: payload.elevationM } : {}),
                    ...(payload.hipobariaDs594Active !== undefined
                        ? { hipobariaDs594Active: payload.hipobariaDs594Active }
                        : {}),
                    ...(payload.coverMediaUrl !== undefined ? { coverMediaUrl: payload.coverMediaUrl } : {}),
                    regulatoryStage: nextStage,
                    operationalStatus: payload.operationalStatus ?? existing.operationalStatus ?? 'ACTIVE',
                    sernageomin: mergedSernageomin,
                    enamiPadron: mergedEnami,
                    effectiveLegalExpiryDate,
                    updatedAt: nowIso,
                };
                updatedProject.instrumentSummary = buildInstrumentSummaryFromProject(updatedProject);
                if (payload.activateDraft === true) {
                    updatedProject.lifecycleState = 'ACTIVE';
                }
                const patchHasExactCoords = Boolean(
                    (updatedProject.geoFix &&
                        typeof updatedProject.geoFix.lat === 'number' &&
                        typeof updatedProject.geoFix.lng === 'number' &&
                        String(updatedProject.locationPrecision || '').toUpperCase() !== 'COMMUNE_CENTROID') ||
                        updatedProject.kmzAsset?.centroid
                );
                updatedProject.hasExactLocation = patchHasExactCoords;
                updatedProject.hasLocation = patchHasExactCoords;
                updatedProject.locationPrecision = updatedProject.kmzAsset?.centroid
                    ? 'EXACT_KMZ'
                    : patchHasExactCoords
                    ? updatedProject.locationPrecision &&
                      updatedProject.locationPrecision !== 'COMMUNE_CENTROID' &&
                      updatedProject.locationPrecision !== 'NONE'
                        ? updatedProject.locationPrecision
                        : 'EXACT_GPS'
                    : String(updatedProject.commune || '').trim()
                    ? 'COMMUNE_CENTROID'
                    : 'NONE';
                if (!updatedProject.coverMediaUrl) {
                    const eligibleCover = selectEligibleCoverMediaUrl(
                        updatedProject.instrumentDigest?.extractedMedia
                    );
                    if (eligibleCover) {
                        updatedProject.coverMediaUrl = eligibleCover;
                    }
                }
                updatedProject.passiveModuleSnapshot = buildPassiveModuleSnapshot({
                    projectId,
                    tenantId: resourceTenantId,
                    projectName: updatedProject.projectName,
                    operationalStatus: updatedProject.operationalStatus,
                    regulatoryStage: updatedProject.regulatoryStage,
                    sernageomin: updatedProject.sernageomin,
                    primaryManagerUid: updatedProject.primaryManagerUid,
                    actingManagerUid: updatedProject.actingManagerUid,
                    effectiveManagerUid: updatedProject.effectiveManagerUid,
                    assignedMemberIds: updatedProject.assignedMemberIds,
                });

                await projectRef.set(updatedProject, { merge: true });

                const consolidated = await ProjectConsolidationEngine.consolidateProject(
                    db,
                    resourceTenantId,
                    projectId,
                    payload.geoFix ? { preserveManualGeoFix: true } : undefined
                ).catch(() => null);

                const freshProjectSnap = await projectRef.get().catch(() => null);
                const finalProjectData: Record<string, any> = freshProjectSnap?.exists
                    ? freshProjectSnap.data() || updatedProject
                    : {
                          ...updatedProject,
                          ...(consolidated?.projectPatch || {}),
                      };
                const resolvedAlertsSummary =
                    consolidated?.reconciliation?.alertsSummary ??
                    consolidated?.alertEval?.alertsSummary ??
                    finalProjectData.alertsSummary ??
                    null;
                const resolvedEffectiveExpiry =
                    consolidated?.effectiveLegalExpiryDate ??
                    finalProjectData.effectiveLegalExpiryDate ??
                    effectiveLegalExpiryDate;

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_MINING_PROJECT_UPDATED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}`,
                    details: {
                        projectId,
                        regulatoryStage: finalProjectData.regulatoryStage ?? updatedProject.regulatoryStage,
                        operationalStatus: finalProjectData.operationalStatus ?? updatedProject.operationalStatus,
                        effectiveLegalExpiryDate: resolvedEffectiveExpiry,
                        activateDraft: payload.activateDraft === true,
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    project: enrichProjectListRecord({ projectId, ...finalProjectData }),
                    alertsSummary: resolvedAlertsSummary,
                    ...(consolidated?.findings ? { findings: consolidated.findings } : {}),
                    ...(consolidated?.findingsSummary ? { findingsSummary: consolidated.findingsSummary } : {}),
                    ...(consolidated?.realEligibility ? { realEligibility: consolidated.realEligibility } : {}),
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error actualizando proyecto minero.' });
            }
        }
    );

    /**
     * POST /api/b2b/projects/:projectId/findings/:findingId/resolve-temporal-conflict
     * Resuelve persistentemente un conflicto temporal ambiguo (`TEMPORAL_CONFLICT_AMBIGUOUS`)
     * tras confirmación HITL (`ACTUALIZAR`) y verificación Step-Up OTP por correo (`TEMPORAL_CONFLICT_RESOLVE`).
     */
    router.post(
        '/projects/:projectId/findings/:findingId/resolve-temporal-conflict',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const paramFindingId = String(req.params.findingId || '').trim();
                if (!projectId || !paramFindingId) {
                    return res.status(400).json({ error: 'projectId y findingId son requeridos.' });
                }

                const projectRef = db.collection('project_profiles').doc(projectId);
                const projectSnap = await projectRef.get();
                if (!projectSnap.exists) {
                    return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
                }
                const projectData = projectSnap.data() || {};
                const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
                if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                    return res.status(403).json({ error: 'Acceso denegado.' });
                }

                const rawBody =
                    req.body && typeof req.body === 'object' && !Array.isArray(req.body)
                        ? (req.body as Record<string, any>)
                        : {};
                const parsed = ResolveTemporalConflictPayloadSchema.safeParse({
                    ...rawBody,
                    findingId: rawBody.findingId || paramFindingId,
                });
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload de resolución de conflicto temporal inválido.',
                        code: 'INVALID_TEMPORAL_CONFLICT_PAYLOAD',
                        details: parsed.error.format(),
                    });
                }

                const { findingId, field, chosenValue, sourcePage, casSha256, stepUpProof } = parsed.data;
                if (findingId !== paramFindingId) {
                    return res.status(400).json({
                        error: 'El findingId de la ruta no coincide con el payload.',
                        code: 'FINDING_ID_MISMATCH',
                    });
                }

                const [pillarExtractionsSnap, tenuresSnap, digestsSnap, alertsSnap] = await Promise.all([
                    projectRef.collection('pillar_extractions').get().catch(() => ({ docs: [] })),
                    projectRef.collection('mining_tenures').get().catch(() => ({ docs: [] })),
                    projectRef.collection('commercial_offtake_digests').get().catch(() => ({ docs: [] })),
                    projectRef.collection('compliance_alerts').get().catch(() => ({ docs: [] })),
                ]);

                // Identificar el pilar de origen del finding antes de validar el destino
                let matchedPillarId: string | null = null;
                if (Array.isArray(projectData.findings)) {
                    const hit = projectData.findings.find(
                        (f: any) => f && String(f.findingId || '').trim() === findingId
                    );
                    if (hit?.pillarId) matchedPillarId = String(hit.pillarId);
                }
                if (!matchedPillarId) {
                    for (const peDoc of pillarExtractionsSnap.docs || []) {
                        const peData = peDoc.data() || {};
                        const hit = Array.isArray(peData.findings)
                            ? peData.findings.find(
                                  (f: any) => f && String(f.findingId || '').trim() === findingId
                              )
                            : null;
                        if (hit?.pillarId) {
                            matchedPillarId = String(hit.pillarId);
                            break;
                        }
                        if (hit && peData.pillar) {
                            matchedPillarId = String(peData.pillar);
                            break;
                        }
                    }
                }

                const target = resolveTemporalConflictTarget({
                    rawField: field,
                    matchedPillarId,
                });
                if (!target) {
                    return res.status(400).json({
                        error: 'El campo indicado no es elegible para resolución de conflicto temporal.',
                        code: 'UNSUPPORTED_TEMPORAL_CONFLICT_FIELD',
                    });
                }

                const hashCheck = computeCanonicalRequestStepUpHash(req);
                if (!hashCheck.ok) {
                    return res.status(hashCheck.status).json({
                        error: hashCheck.error,
                        code: hashCheck.errorCode,
                    });
                }

                const stepUpRes = await StepUpOtpService.verifyStepUpProof({
                    stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'TEMPORAL_CONFLICT_RESOLVE',
                    payloadHash: hashCheck.payloadHash,
                    ipAddress: extractClientIp(req),
                    channel: 'WEB',
                });
                if (!stepUpRes.ok) {
                    return res.status(stepUpRes.status).json({
                        error: stepUpRes.error,
                        code: stepUpRes.errorCode,
                    });
                }

                const nowIso = new Date().toISOString();
                const {
                    value: coercedValue,
                    isIndefiniteWord,
                    resolvedEndDate,
                } = coerceTemporalConflictValue(target.leaf, chosenValue);

                const applyValueToObj = (
                    obj: Record<string, any>,
                    key: string,
                    domain: TemporalConflictDomain
                ): Record<string, any> => {
                    const next = { ...obj, [key]: coercedValue };
                    if (domain === 'SERNAGEOMIN') {
                        if (key === 'expiryDate') {
                            if (isIndefiniteWord) {
                                next.expiryDate = null;
                                next.isIndefinite = true;
                            } else if (typeof coercedValue === 'string' && coercedValue) {
                                next.isIndefinite = false;
                                if ('expiryBasis' in next || 'instrumentCategory' in next) {
                                    next.expiryBasis = 'EXPLICIT_DATE';
                                }
                            }
                        } else if (key === 'isIndefinite') {
                            if (coercedValue === true) {
                                next.expiryDate = null;
                            } else if (resolvedEndDate) {
                                next.expiryDate = resolvedEndDate;
                                if ('expiryBasis' in next || 'instrumentCategory' in next) {
                                    next.expiryBasis = 'EXPLICIT_DATE';
                                }
                            }
                        }
                    } else if (domain === 'THIRD_PARTY') {
                        if (key === 'endDate') {
                            if (isIndefiniteWord) {
                                next.endDate = null;
                                next.isIndefinite = true;
                            } else if (typeof coercedValue === 'string' && coercedValue) {
                                next.isIndefinite = false;
                            }
                        } else if (key === 'isIndefinite') {
                            if (coercedValue === true) {
                                next.endDate = null;
                            } else if (resolvedEndDate) {
                                next.endDate = resolvedEndDate;
                            }
                        }
                    } else if (domain === 'ENAMI') {
                        if (key === 'effectiveTo' && typeof coercedValue === 'string' && coercedValue) {
                            next.expiryDate = coercedValue;
                        }
                    }
                    return next;
                };

                const batch = db.batch();
                const projectPatch: Record<string, any> = { updatedAt: nowIso };

                // 1) Aplicar valor elegido al destino principal + marcar temporalConflicts en `instrumentDigest` / `thirdPartyContract`
                if (target.domain === 'SERNAGEOMIN') {
                    const nextSern = applyValueToObj(
                        projectData.sernageomin && typeof projectData.sernageomin === 'object'
                            ? projectData.sernageomin
                            : {},
                        target.canonicalKey,
                        'SERNAGEOMIN'
                    );
                    projectPatch.sernageomin = nextSern;

                    if (projectData.instrumentDigest && typeof projectData.instrumentDigest === 'object') {
                        let nextDigest = applyValueToObj(
                            projectData.instrumentDigest,
                            target.canonicalKey,
                            'SERNAGEOMIN'
                        );
                        const tcRes = markTemporalConflictsListResolved(
                            nextDigest.temporalConflicts,
                            field,
                            target.leaf
                        );
                        if (tcRes.changed) {
                            nextDigest = { ...nextDigest, temporalConflicts: tcRes.updated };
                        }
                        projectPatch.instrumentDigest = nextDigest;
                    }
                } else if (target.domain === 'THIRD_PARTY') {
                    const targetTenureDoc =
                        (tenuresSnap.docs || []).find((d: any) => d.data()?.thirdPartyContract) ||
                        (tenuresSnap.docs || [])[0];
                    if (targetTenureDoc) {
                        const td = targetTenureDoc.data() || {};
                        const prevContract =
                            td.thirdPartyContract && typeof td.thirdPartyContract === 'object'
                                ? td.thirdPartyContract
                                : {};
                        let nextContract = applyValueToObj(
                            prevContract,
                            target.canonicalKey,
                            'THIRD_PARTY'
                        );
                        const tcRes = markTemporalConflictsListResolved(
                            nextContract.temporalConflicts,
                            field,
                            target.leaf
                        );
                        if (tcRes.changed) {
                            nextContract = { ...nextContract, temporalConflicts: tcRes.updated };
                        }
                        batch.set(
                            projectRef.collection('mining_tenures').doc(targetTenureDoc.id),
                            {
                                thirdPartyContract: nextContract,
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        );
                    }
                } else if (target.domain === 'ENAMI') {
                    const nextEnami = applyValueToObj(
                        projectData.enamiPadron && typeof projectData.enamiPadron === 'object'
                            ? projectData.enamiPadron
                            : {},
                        target.canonicalKey,
                        'ENAMI'
                    );
                    projectPatch.enamiPadron = nextEnami;
                } else if (target.domain === 'OFFTAKE') {
                    const cleanTargetSha = String(casSha256 || '').trim().toLowerCase();
                    for (const dDoc of digestsSnap.docs || []) {
                        const dd = dDoc.data() || {};
                        const shaMatches =
                            cleanTargetSha &&
                            String(dd.casSha256 || '').trim().toLowerCase() === cleanTargetSha;
                        const tcRes = markTemporalConflictsListResolved(
                            dd.temporalConflicts,
                            field,
                            target.leaf
                        );
                        if (!shaMatches && !tcRes.changed && (digestsSnap.docs || []).length > 1) {
                            continue;
                        }
                        const digestPatch: Record<string, any> = { updatedAt: nowIso };
                        if (tcRes.changed) {
                            digestPatch.temporalConflicts = tcRes.updated;
                        }
                        if (
                            target.leaf === 'expiryDate' ||
                            target.leaf === 'endDate' ||
                            target.leaf === 'contractEndDate' ||
                            target.leaf === 'effectiveTo'
                        ) {
                            digestPatch.effectiveDates = {
                                ...(dd.effectiveDates && typeof dd.effectiveDates === 'object'
                                    ? dd.effectiveDates
                                    : {}),
                                endsAt: typeof coercedValue === 'string' ? coercedValue : null,
                            };
                        } else if (target.leaf === 'monthlyVolumeLimitTms' && typeof coercedValue === 'number') {
                            digestPatch.monthlyVolumeLimitTms = coercedValue;
                        } else if (target.leaf === 'buyerEntityName' && typeof coercedValue === 'string') {
                            digestPatch.buyerEntityName = coercedValue;
                        }
                        batch.set(
                            projectRef.collection('commercial_offtake_digests').doc(dDoc.id),
                            digestPatch,
                            { merge: true }
                        );
                    }
                }

                // También marcar resuelto cualquier conflicto en `instrumentDigest.temporalConflicts` si aún estaba abierto
                if (
                    !projectPatch.instrumentDigest &&
                    projectData.instrumentDigest &&
                    typeof projectData.instrumentDigest === 'object'
                ) {
                    const tcRes = markTemporalConflictsListResolved(
                        projectData.instrumentDigest.temporalConflicts,
                        field,
                        target.leaf
                    );
                    if (tcRes.changed) {
                        projectPatch.instrumentDigest = {
                            ...projectData.instrumentDigest,
                            temporalConflicts: tcRes.updated,
                        };
                    }
                }

                // 2) Marcar hallazgo en `project_profiles.findings` como `RESOLVED_BY_DOC`
                if (Array.isArray(projectData.findings)) {
                    let findingsChanged = false;
                    const updatedProjectFindings = projectData.findings.map((f: any) => {
                        if (!f || typeof f !== 'object') return f;
                        const matchesId = String(f.findingId || '').trim() === findingId;
                        const matchesConflict =
                            String(f.ruleCode || '').trim().toUpperCase() ===
                                'TEMPORAL_CONFLICT_AMBIGUOUS' &&
                            doesTemporalFieldMatch(f.field, field, target.leaf);
                        if ((matchesId || matchesConflict) && f.status !== 'RESOLVED_BY_DOC') {
                            findingsChanged = true;
                            return { ...f, status: 'RESOLVED_BY_DOC' };
                        }
                        return f;
                    });
                    if (findingsChanged) {
                        projectPatch.findings = updatedProjectFindings;
                    }
                }

                batch.set(projectRef, projectPatch, { merge: true });

                // 3) Sincronizar `pillar_extractions`: marcar `temporalConflicts` = RESOLVED, `findings` = RESOLVED_BY_DOC y aplicar `chosenValue` para que P8 no revierta el valor
                for (const peDoc of pillarExtractionsSnap.docs || []) {
                    const peData = peDoc.data() || {};
                    const pePillar = String(peData.pillar || '').trim().toUpperCase();
                    const pePatch: Record<string, any> = {};
                    let peChanged = false;

                    const rootTc = markTemporalConflictsListResolved(
                        peData.temporalConflicts,
                        field,
                        target.leaf
                    );
                    if (rootTc.changed) {
                        pePatch.temporalConflicts = rootTc.updated;
                        peChanged = true;
                    }

                    if (Array.isArray(peData.findings)) {
                        let peFindingsChanged = false;
                        const nextPeFindings = peData.findings.map((f: any) => {
                            if (!f || typeof f !== 'object') return f;
                            const matchesId = String(f.findingId || '').trim() === findingId;
                            const matchesConflict =
                                String(f.ruleCode || '').trim().toUpperCase() ===
                                    'TEMPORAL_CONFLICT_AMBIGUOUS' &&
                                doesTemporalFieldMatch(f.field, field, target.leaf);
                            if ((matchesId || matchesConflict) && f.status !== 'RESOLVED_BY_DOC') {
                                peFindingsChanged = true;
                                return { ...f, status: 'RESOLVED_BY_DOC' };
                            }
                            return f;
                        });
                        if (peFindingsChanged) {
                            pePatch.findings = nextPeFindings;
                            peChanged = true;
                        }
                    }

                    const sp =
                        peData.structuredProposal && typeof peData.structuredProposal === 'object'
                            ? { ...peData.structuredProposal }
                            : null;
                    let spChanged = false;

                    if (
                        target.domain === 'SERNAGEOMIN' &&
                        (pePillar === 'P4_INSTRUMENT' || pePillar === 'P4_SERNAGEOMIN' || peData.instrumentDigest)
                    ) {
                        if (peData.instrumentDigest && typeof peData.instrumentDigest === 'object') {
                            let nextPeDigest = applyValueToObj(
                                peData.instrumentDigest,
                                target.canonicalKey,
                                'SERNAGEOMIN'
                            );
                            const digTc = markTemporalConflictsListResolved(
                                nextPeDigest.temporalConflicts,
                                field,
                                target.leaf
                            );
                            if (digTc.changed) {
                                nextPeDigest = { ...nextPeDigest, temporalConflicts: digTc.updated };
                            }
                            pePatch.instrumentDigest = nextPeDigest;
                            peChanged = true;
                        }
                        if (sp?.sernageomin && typeof sp.sernageomin === 'object') {
                            sp.sernageomin = applyValueToObj(
                                sp.sernageomin,
                                target.canonicalKey,
                                'SERNAGEOMIN'
                            );
                            spChanged = true;
                        }
                    } else if (
                        target.domain === 'THIRD_PARTY' &&
                        (pePillar === 'P3_THIRD_PARTY' ||
                            sp?.thirdPartyContract ||
                            peData.thirdPartyContract)
                    ) {
                        if (sp?.thirdPartyContract && typeof sp.thirdPartyContract === 'object') {
                            let nextSpTp = applyValueToObj(
                                sp.thirdPartyContract,
                                target.canonicalKey,
                                'THIRD_PARTY'
                            );
                            const tpTc = markTemporalConflictsListResolved(
                                nextSpTp.temporalConflicts,
                                field,
                                target.leaf
                            );
                            if (tpTc.changed) {
                                nextSpTp = { ...nextSpTp, temporalConflicts: tpTc.updated };
                            }
                            sp.thirdPartyContract = nextSpTp;
                            spChanged = true;
                        }
                        if (peData.thirdPartyContract && typeof peData.thirdPartyContract === 'object') {
                            let nextRootTp = applyValueToObj(
                                peData.thirdPartyContract,
                                target.canonicalKey,
                                'THIRD_PARTY'
                            );
                            const tpTc = markTemporalConflictsListResolved(
                                nextRootTp.temporalConflicts,
                                field,
                                target.leaf
                            );
                            if (tpTc.changed) {
                                nextRootTp = { ...nextRootTp, temporalConflicts: tpTc.updated };
                            }
                            pePatch.thirdPartyContract = nextRootTp;
                            peChanged = true;
                        }
                    } else if (
                        target.domain === 'ENAMI' &&
                        (pePillar === 'P6_ENAMI' || sp?.enamiPadron)
                    ) {
                        if (sp?.enamiPadron && typeof sp.enamiPadron === 'object') {
                            sp.enamiPadron = applyValueToObj(
                                sp.enamiPadron,
                                target.canonicalKey,
                                'ENAMI'
                            );
                            spChanged = true;
                        }
                    }

                    if (spChanged && sp) {
                        pePatch.structuredProposal = sp;
                        peChanged = true;
                    }
                    if (peChanged) {
                        pePatch.updatedAt = nowIso;
                        batch.set(
                            projectRef.collection('pillar_extractions').doc(peDoc.id),
                            pePatch,
                            { merge: true }
                        );
                    }
                }

                // 4) Marcar alertas existentes en `compliance_alerts` que correspondan al hallazgo como `RESOLVED_BY_DOC`
                for (const aDoc of alertsSnap.docs || []) {
                    const ad = aDoc.data() || {};
                    const matchesId =
                        aDoc.id === findingId || String(ad.findingId || '').trim() === findingId;
                    const matchesConflict =
                        String(ad.ruleCode || '').trim().toUpperCase() ===
                            'TEMPORAL_CONFLICT_AMBIGUOUS' &&
                        doesTemporalFieldMatch(ad.field, field, target.leaf);
                    if ((matchesId || matchesConflict) && !isResolvedAlertStatus(ad.status)) {
                        batch.set(
                            projectRef.collection('compliance_alerts').doc(aDoc.id),
                            {
                                status: 'RESOLVED_BY_DOC',
                                resolvedAt: nowIso,
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        );
                    }
                }

                await batch.commit();

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_TEMPORAL_CONFLICT_RESOLVED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}/findings/${findingId}`,
                    details: {
                        projectId,
                        findingId,
                        field,
                        resolvedDomain: target.domain,
                        resolvedFieldKey: target.canonicalKey,
                        chosenValue: coercedValue,
                        sourcePage: sourcePage ?? null,
                        casSha256: casSha256 ?? null,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                const consolidated = await ProjectConsolidationEngine.consolidateProject(
                    db,
                    resourceTenantId,
                    projectId
                );

                const [freshProjectSnap, freshAlertsSnap] = await Promise.all([
                    projectRef.get(),
                    projectRef.collection('compliance_alerts').limit(100).get().catch(() => ({ docs: [] })),
                ]);

                const freshProject = enrichProjectListRecord({
                    projectId,
                    ...(freshProjectSnap.data() || projectData),
                });
                const complianceAlerts = (freshAlertsSnap.docs || [])
                    .map((d: any) => ({ alertId: d.id, ...(d.data() || {}) }))
                    .filter((a: any) => !isResolvedAlertStatus(a.status));
                const findings = consolidated.findings ?? freshProject.findings ?? [];

                return res.status(200).json({
                    success: true,
                    project: freshProject,
                    findings,
                    complianceAlerts,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error resolviendo conflicto temporal del expediente.',
                });
            }
        }
    );
}
