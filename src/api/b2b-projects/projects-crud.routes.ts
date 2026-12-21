import crypto from 'crypto';
import type { Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    computeEffectiveLegalExpiryDate,
    CreateDraftProjectPayloadSchema,
    CreateMiningProjectPayloadSchema,
    MiningProjectProfileSchema,
    OfftakeSummarySchema,
    UpdateMiningProjectPayloadSchema,
    type MiningProjectProfile,
} from '../../contracts/mining-projects.contracts';
import { AuditLedger } from '../../core/audit-ledger';
import { deriveInstrumentExpiryDate } from '../../core/mining/ChileanLegalDateParser';
import { MiningComplianceAlertsEngine } from '../../core/mining/MiningComplianceAlertsEngine';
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
    selectEligibleCoverMediaUrl,
} from './project-helpers';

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
                        .filter((a: any) => String(a.status || 'OPEN').toUpperCase() !== 'RESOLVED');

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

            let projectData: Record<string, any> = projectSnap.data() || {};
            if (String(projectData.tenantId || '') !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado a proyecto de otra cuenta.' });
            }

            if (!canAccessProject(ctx, projectId, projectData)) {
                return res.status(403).json({
                    error: 'Acceso denegado: la faena no está asignada a este usuario.',
                    code: 'PROJECT_ACCESS_DENIED',
                });
            }

            const instrumentSummaryCheck = buildInstrumentSummaryFromProject(projectData);
            const derivedExpiryCheck = deriveInstrumentExpiryDate({
                explicitExpiryDate:
                    projectData.instrumentDigest?.expiryDate ||
                    projectData.sernageomin?.expiryDate ||
                    null,
                resolutionDate:
                    projectData.instrumentDigest?.resolutionDate ||
                    projectData.sernageomin?.resolutionDate ||
                    null,
                notificationDate:
                    projectData.instrumentDigest?.art21NoticeDate ||
                    projectData.sernageomin?.art21NoticeDate ||
                    null,
                usefulLifeYears: projectData.instrumentDigest?.usefulLifeYears ?? null,
            });
            const needsV3Reconcile =
                (instrumentSummaryCheck.isExpired &&
                    projectData.operationalEligibility !== 'BLOCKED_LEGAL') ||
                (instrumentSummaryCheck.instrumentCategory !== 'PROYECTO_DISENO' &&
                    !projectData.instrumentDigest?.expiryDate &&
                    Boolean(instrumentSummaryCheck.expiryDate)) ||
                (instrumentSummaryCheck.instrumentCategory !== 'PROYECTO_DISENO' &&
                    !projectData.instrumentDigest?.expiryDate &&
                    !projectData.sernageomin?.expiryDate &&
                    projectData.operationalEligibility === 'ELIGIBLE');

            if (needsV3Reconcile) {
                const patchData: Record<string, any> = {
                    instrumentSummary: instrumentSummaryCheck,
                };
                if (derivedExpiryCheck.expiryDate) {
                    if (projectData.instrumentDigest && !projectData.instrumentDigest.expiryDate) {
                        patchData.instrumentDigest = {
                            ...projectData.instrumentDigest,
                            expiryDate: derivedExpiryCheck.expiryDate,
                            expiryBasis:
                                projectData.instrumentDigest.expiryBasis ||
                                derivedExpiryCheck.expiryBasis,
                        };
                    }
                    if (projectData.sernageomin && !projectData.sernageomin.expiryDate) {
                        patchData.sernageomin = {
                            ...projectData.sernageomin,
                            expiryDate: derivedExpiryCheck.expiryDate,
                        };
                    }
                    patchData.effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                        projectData.effectiveLegalExpiryDate ?? null,
                        derivedExpiryCheck.expiryDate
                    );
                }
                if (instrumentSummaryCheck.isExpired) {
                    patchData.operationalEligibility = 'BLOCKED_LEGAL';
                }

                await projectRef.set(patchData, { merge: true }).catch(() => null);
                await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                    db,
                    String(projectData.tenantId || ctx.tenantId),
                    projectId
                ).catch(() => null);

                const refreshedSnap = await projectRef.get().catch(() => null);
                if (refreshedSnap?.exists) {
                    projectData = refreshedSnap.data() || projectData;
                }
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
            const complianceAlerts = alertsSnap.docs.map((d) => ({ alertId: d.id, ...(d.data() || {}) }));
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
                let effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    mergedSernageomin.expiryDate ?? null,
                    null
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
                if ((req.body as Record<string, any>)?.activateDraft === true) {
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

                const alertsResult = await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                    db,
                    resourceTenantId,
                    projectId
                ).catch(() => null);
                if (alertsResult?.alertsSummary) {
                    updatedProject.alertsSummary = alertsResult.alertsSummary;
                }

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_MINING_PROJECT_UPDATED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}`,
                    details: {
                        projectId,
                        regulatoryStage: updatedProject.regulatoryStage,
                        operationalStatus: updatedProject.operationalStatus,
                        effectiveLegalExpiryDate,
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    project: enrichProjectListRecord(updatedProject),
                    alertsSummary: alertsResult?.alertsSummary ?? updatedProject.alertsSummary ?? null,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error actualizando proyecto minero.' });
            }
        }
    );
}
