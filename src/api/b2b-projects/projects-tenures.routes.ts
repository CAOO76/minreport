import crypto from 'crypto';
import type { Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    computeEffectiveLegalExpiryDate,
    evaluateMiningTenureFlags,
    MiningTenureSchema,
    UpsertMiningTenurePayloadSchema,
    type MiningTenure,
} from '../../contracts/mining-projects.contracts';
import { AuditLedger } from '../../core/audit-ledger';
import { MiningComplianceAlertsEngine } from '../../core/mining/MiningComplianceAlertsEngine';
import { evaluateCdvFreshnessStatus } from '../../core/mining/MiningLegalDocumentExtractorService';
import { StepUpOtpService } from '../../core/security/StepUpOtpService';
import { extractClientIp, mutationRateLimiter } from '../../middleware/rateLimiter';
import {
    computeCanonicalRequestStepUpHash,
    requireContractualAdmin,
    type B2BScopedRequest,
} from './project-context';
import { buildOwnershipSummaryFromTenure } from './project-helpers';

/**
 * Rutas de propiedad minera (`/projects/:projectId/tenures`, `/projects/:projectId/tenures/:tenureId`).
 */
export function registerProjectsTenuresRoutes(router: Router): void {
    router.post(
        '/projects/:projectId/tenures',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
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

                const parsed = UpsertMiningTenurePayloadSchema.safeParse({
                    ...(req.body || {}),
                    tenure: {
                        ...(req.body?.tenure || {}),
                        projectId,
                        tenantId: resourceTenantId,
                    },
                });
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload de propiedad minera (CDV / Tercero) inválido.',
                        details: parsed.error.format(),
                    });
                }

                const hashCheck = computeCanonicalRequestStepUpHash(req);
                if (!hashCheck.ok) {
                    return res.status(hashCheck.status).json({
                        error: hashCheck.error,
                        code: hashCheck.errorCode,
                    });
                }

                let resourceAccountTaxId = ctx.accountData.taxId || ctx.accountData.rut || null;
                if (resourceTenantId !== ctx.tenantId) {
                    const resAccSnap = await db.collection('accounts').doc(resourceTenantId).get().catch(() => null);
                    const resAccData = resAccSnap?.exists ? resAccSnap.data() || {} : {};
                    resourceAccountTaxId = resAccData.taxId || resAccData.rut || null;
                }

                const { tenure, stepUpProof } = parsed.data;
                const flags = evaluateMiningTenureFlags(tenure, resourceAccountTaxId);

                const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                    stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'TENURE_UPSERT',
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
                const tenureId = tenure.tenureId || `ten_${crypto.randomBytes(6).toString('hex')}`;
                const permitExpiryDate = tenure.permitExpiryDate ?? projectData.sernageomin?.expiryDate ?? null;
                const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    permitExpiryDate,
                    tenure.thirdPartyContract?.endDate ?? null
                );

                const tenureRecord: MiningTenure = MiningTenureSchema.parse({
                    ...tenure,
                    tenureId,
                    projectId,
                    tenantId: resourceTenantId,
                    permitExpiryDate,
                    effectiveLegalExpiryDate,
                    createdAt: tenure.createdAt || nowIso,
                    updatedAt: nowIso,
                });

                await projectRef.collection('mining_tenures').doc(tenureId).set(tenureRecord, { merge: true });

                const hasExpiredContract = flags.some((f) => f.code === 'CONTRACT_EXPIRED');
                const nextProjectExpiry = computeEffectiveLegalExpiryDate(
                    projectData.effectiveLegalExpiryDate ?? projectData.sernageomin?.expiryDate ?? null,
                    effectiveLegalExpiryDate
                );
                const ownershipSummary = buildOwnershipSummaryFromTenure(tenureRecord);
                const projectPatch: Record<string, any> = {
                    effectiveLegalExpiryDate: nextProjectExpiry,
                    ...(ownershipSummary ? { ownershipSummary } : {}),
                    ...(tenureRecord.commune && !projectData.commune ? { commune: tenureRecord.commune } : {}),
                    ...(tenureRecord.region && !projectData.region ? { region: tenureRecord.region } : {}),
                    updatedAt: nowIso,
                };
                if (hasExpiredContract && projectData.operationalStatus !== 'CLOSED') {
                    projectPatch.operationalStatus = 'TITLE_EXPIRED';
                }
                await projectRef.set(projectPatch, { merge: true });

                const alertsResult = await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                    db,
                    resourceTenantId,
                    projectId
                ).catch(() => null);

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_MINING_TENURE_UPSERTED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}/mining_tenures/${tenureId}`,
                    details: {
                        projectId,
                        tenureId,
                        concessionType: tenureRecord.concessionType,
                        exploitationTitleType: tenureRecord.exploitationTitleType,
                        effectiveLegalExpiryDate,
                        flagCodes: flags.map((f) => f.code),
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    tenure: tenureRecord,
                    flags,
                    effectiveLegalExpiryDate,
                    alertsSummary: alertsResult?.alertsSummary ?? null,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error registrando pertenencia minera.' });
            }
        }
    );

    router.patch(
        '/projects/:projectId/tenures/:tenureId',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const tenureId = String(req.params.tenureId || '').trim();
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

                const existingTenureSnap = await projectRef.collection('mining_tenures').doc(tenureId).get();
                const existingTenure = existingTenureSnap.exists ? existingTenureSnap.data() || {} : {};

                const parsed = UpsertMiningTenurePayloadSchema.safeParse({
                    ...(req.body || {}),
                    tenure: {
                        ...existingTenure,
                        ...(req.body?.tenure || {}),
                        tenureId,
                        projectId,
                        tenantId: resourceTenantId,
                    },
                });
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload de actualización de pertenencia inválido.',
                        details: parsed.error.format(),
                    });
                }

                const hashCheck = computeCanonicalRequestStepUpHash(req);
                if (!hashCheck.ok) {
                    return res.status(hashCheck.status).json({
                        error: hashCheck.error,
                        code: hashCheck.errorCode,
                    });
                }

                const { tenure, stepUpProof } = parsed.data;
                const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                    stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'TENURE_UPSERT',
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
                const permitExpiryDate = tenure.permitExpiryDate ?? projectData.sernageomin?.expiryDate ?? null;
                const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    permitExpiryDate,
                    tenure.thirdPartyContract?.endDate ?? null
                );
                const tenureRecord: MiningTenure = MiningTenureSchema.parse({
                    ...tenure,
                    tenureId,
                    projectId,
                    tenantId: resourceTenantId,
                    cdvFreshnessStatus: evaluateCdvFreshnessStatus(tenure.cdvIssueDate),
                    permitExpiryDate,
                    effectiveLegalExpiryDate,
                    createdAt: tenure.createdAt || existingTenure.createdAt || nowIso,
                    updatedAt: nowIso,
                });

                await projectRef.collection('mining_tenures').doc(tenureId).set(tenureRecord, { merge: true });

                const ownershipSummary = buildOwnershipSummaryFromTenure(tenureRecord);
                await projectRef.set(
                    {
                        effectiveLegalExpiryDate: computeEffectiveLegalExpiryDate(
                            projectData.sernageomin?.expiryDate ?? null,
                            effectiveLegalExpiryDate
                        ),
                        ...(ownershipSummary ? { ownershipSummary } : {}),
                        updatedAt: nowIso,
                    },
                    { merge: true }
                );

                const alertsResult = await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                    db,
                    resourceTenantId,
                    projectId
                ).catch(() => null);

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_MINING_TENURE_UPDATED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}/mining_tenures/${tenureId}`,
                    details: {
                        projectId,
                        tenureId,
                        effectiveLegalExpiryDate,
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    tenure: tenureRecord,
                    effectiveLegalExpiryDate,
                    alertsSummary: alertsResult?.alertsSummary ?? null,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error actualizando pertenencia minera.' });
            }
        }
    );
}
