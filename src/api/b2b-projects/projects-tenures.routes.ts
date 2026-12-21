import crypto from 'crypto';
import type { Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    computeEffectiveLegalExpiryDate,
    ConfirmThirdPartyRenewalPayloadSchema,
    evaluateMiningTenureFlags,
    MiningTenureSchema,
    UpsertMiningTenurePayloadSchema,
    type MiningTenure,
} from '../../contracts/mining-projects.contracts';
import { AuditLedger } from '../../core/audit-ledger';
import { formatChileanDateDdMmYyyy } from '../../core/mining/alerts/alert-helpers';
import { evaluateCdvFreshnessStatus } from '../../core/mining/MiningLegalDocumentExtractorService';
import { ProjectConsolidationEngine } from '../../core/mining/ProjectConsolidationEngine';
import { StepUpOtpService } from '../../core/security/StepUpOtpService';
import { extractClientIp, mutationRateLimiter } from '../../middleware/rateLimiter';
import {
    computeCanonicalRequestStepUpHash,
    requireContractualAdmin,
    type B2BScopedRequest,
} from './project-context';
import { buildOwnershipSummaryFromTenure, enrichProjectListRecord } from './project-helpers';

function parseStrictCalendarIsoDateUtcMs(iso: string): number | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
    if (!match) return null;
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (
        dt.getUTCFullYear() !== y ||
        dt.getUTCMonth() !== m - 1 ||
        dt.getUTCDate() !== d
    ) {
        return null;
    }
    return dt.getTime();
}

/**
 * Rutas de propiedad minera (`/projects/:projectId/tenures`, `/projects/:projectId/tenures/:tenureId`,
 * `/projects/:projectId/tenures/:tenureId/confirm-renewal`).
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
                if (
                    hasExpiredContract &&
                    tenureRecord.thirdPartyContract?.renewable !== true &&
                    projectData.operationalStatus !== 'CLOSED'
                ) {
                    projectPatch.operationalStatus = 'TITLE_EXPIRED';
                }
                await projectRef.set(projectPatch, { merge: true });

                const consolidated = await ProjectConsolidationEngine.consolidateProject(
                    db,
                    resourceTenantId,
                    projectId
                ).catch(() => null);
                const resolvedAlertsSummary =
                    consolidated?.reconciliation?.alertsSummary ??
                    consolidated?.alertEval?.alertsSummary ??
                    null;
                const resolvedExpiry =
                    consolidated?.effectiveLegalExpiryDate ?? effectiveLegalExpiryDate;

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
                        effectiveLegalExpiryDate: resolvedExpiry,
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
                    effectiveLegalExpiryDate: resolvedExpiry,
                    alertsSummary: resolvedAlertsSummary,
                    findings: consolidated?.findings ?? [],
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

                const consolidated = await ProjectConsolidationEngine.consolidateProject(
                    db,
                    resourceTenantId,
                    projectId
                ).catch(() => null);
                const resolvedAlertsSummary =
                    consolidated?.reconciliation?.alertsSummary ??
                    consolidated?.alertEval?.alertsSummary ??
                    null;
                const resolvedExpiry =
                    consolidated?.effectiveLegalExpiryDate ?? effectiveLegalExpiryDate;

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
                        effectiveLegalExpiryDate: resolvedExpiry,
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    tenure: tenureRecord,
                    effectiveLegalExpiryDate: resolvedExpiry,
                    alertsSummary: resolvedAlertsSummary,
                    findings: consolidated?.findings ?? [],
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error actualizando pertenencia minera.' });
            }
        }
    );

    router.post(
        '/projects/:projectId/tenures/:tenureId/confirm-renewal',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const tenureId = String(req.params.tenureId || '').trim();
                if (!projectId || !tenureId) {
                    return res.status(400).json({ error: 'projectId y tenureId son requeridos.' });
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

                const tenureRef = projectRef.collection('mining_tenures').doc(tenureId);
                const tenureSnap = await tenureRef.get();
                if (!tenureSnap.exists) {
                    return res.status(404).json({ error: 'Pertenencia minera no encontrada.' });
                }
                const existingTenure = tenureSnap.data() || {};
                const existingContract =
                    existingTenure.thirdPartyContract &&
                    typeof existingTenure.thirdPartyContract === 'object'
                        ? (existingTenure.thirdPartyContract as Record<string, any>)
                        : null;
                if (!existingContract) {
                    return res.status(400).json({
                        error: 'La pertenencia minera no registra un contrato de terceros renovable.',
                        code: 'THIRD_PARTY_CONTRACT_REQUIRED',
                    });
                }

                const parsed = ConfirmThirdPartyRenewalPayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload de confirmación de renovación inválido. Ingrese una fecha válida, escriba "RENOVAR" y valide el código enviado por correo.',
                        details: parsed.error.format(),
                    });
                }

                const { newEndDate, renewalNote, stepUpProof } = parsed.data;
                const newEndMs = parseStrictCalendarIsoDateUtcMs(newEndDate);
                if (newEndMs === null) {
                    return res.status(400).json({
                        error: 'La nueva fecha de vencimiento no corresponde a una fecha calendario válida.',
                        code: 'INVALID_RENEWAL_DATE',
                    });
                }

                const previousEndDate = existingContract.endDate
                    ? String(existingContract.endDate).trim().slice(0, 10)
                    : null;
                const previousEndMs = previousEndDate
                    ? parseStrictCalendarIsoDateUtcMs(previousEndDate)
                    : null;
                const nowDate = new Date();
                const todayUtcMs = Date.UTC(
                    nowDate.getUTCFullYear(),
                    nowDate.getUTCMonth(),
                    nowDate.getUTCDate()
                );

                if (previousEndMs !== null && newEndMs <= previousEndMs) {
                    return res.status(400).json({
                        error: `La nueva fecha de vigencia (${formatChileanDateDdMmYyyy(newEndDate)}) debe ser posterior al vencimiento anterior (${formatChileanDateDdMmYyyy(previousEndDate)}).`,
                        code: 'RENEWAL_DATE_NOT_AFTER_PREVIOUS',
                    });
                }
                if (newEndMs <= todayUtcMs) {
                    return res.status(400).json({
                        error: 'La nueva fecha de vigencia debe ser posterior a la fecha actual.',
                        code: 'RENEWAL_DATE_NOT_FUTURE',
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
                    actionType: 'THIRD_PARTY_RENEWAL_CONFIRM',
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

                const nowIso = nowDate.toISOString();
                const previousConfirmations = Array.isArray(existingContract.renewalConfirmations)
                    ? existingContract.renewalConfirmations
                    : [];
                const nextConfirmationEntry = {
                    confirmedAt: nowIso,
                    confirmedByUid: ctx.uid,
                    ...(ctx.email ? { confirmedByEmail: ctx.email } : {}),
                    previousEndDate,
                    newEndDate,
                    ...(renewalNote ? { note: renewalNote } : {}),
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                };
                const updatedConfirmations = [
                    ...previousConfirmations,
                    nextConfirmationEntry,
                ].slice(-30);

                const updatedContract = {
                    ...existingContract,
                    endDate: newEndDate,
                    isIndefinite: false,
                    renewable: true,
                    lastRenewalConfirmedAt: nowIso,
                    lastRenewalConfirmedBy: ctx.email || ctx.uid,
                    renewalConfirmations: updatedConfirmations,
                };

                const permitExpiryDate =
                    existingTenure.permitExpiryDate ?? projectData.sernageomin?.expiryDate ?? null;
                const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    permitExpiryDate,
                    newEndDate
                );

                const candidateTenure = {
                    ...existingTenure,
                    tenureId,
                    projectId,
                    tenantId: resourceTenantId,
                    thirdPartyContract: updatedContract,
                    permitExpiryDate,
                    effectiveLegalExpiryDate,
                    updatedAt: nowIso,
                };
                const parsedTenure = MiningTenureSchema.safeParse(candidateTenure);
                const updatedTenureRecord = parsedTenure.success ? parsedTenure.data : candidateTenure;

                await tenureRef.set(updatedTenureRecord, { merge: true });

                // Sincronizar la nueva vigencia confirmada en extracciones P3 existentes para que P8 no revierta el `endDate`
                const [pillarExtSnap, legalDocsSnap] = await Promise.all([
                    projectRef.collection('pillar_extractions').get().catch(() => ({ docs: [] })),
                    projectRef.collection('legal_documents').get().catch(() => ({ docs: [] })),
                ]);
                for (const peDoc of pillarExtSnap.docs || []) {
                    const peData = peDoc.data() || {};
                    const pePillar = String(peData.pillar || '').trim().toUpperCase();
                    const peCat = String(peData.documentCategory || '').trim().toUpperCase();
                    if (pePillar === 'P3_THIRD_PARTY' || peCat === 'CONTRATO_TERCERO') {
                        const pePatch: Record<string, any> = {};
                        if (peData.structuredProposal?.thirdPartyContract) {
                            pePatch.structuredProposal = {
                                ...peData.structuredProposal,
                                thirdPartyContract: {
                                    ...peData.structuredProposal.thirdPartyContract,
                                    endDate: newEndDate,
                                    isIndefinite: false,
                                    renewable: true,
                                    lastRenewalConfirmedAt: nowIso,
                                    lastRenewalConfirmedBy: ctx.email || ctx.uid,
                                    renewalConfirmations: updatedConfirmations,
                                },
                            };
                        }
                        if (peData.thirdPartyContract) {
                            pePatch.thirdPartyContract = {
                                ...peData.thirdPartyContract,
                                endDate: newEndDate,
                                isIndefinite: false,
                                renewable: true,
                                lastRenewalConfirmedAt: nowIso,
                                lastRenewalConfirmedBy: ctx.email || ctx.uid,
                                renewalConfirmations: updatedConfirmations,
                            };
                        }
                        if (Object.keys(pePatch).length > 0) {
                            await projectRef
                                .collection('pillar_extractions')
                                .doc(peDoc.id)
                                .set(pePatch, { merge: true })
                                .catch(() => {});
                        }
                    }
                }
                for (const ldDoc of legalDocsSnap.docs || []) {
                    const ldData = ldDoc.data() || {};
                    const ldCat = String(ldData.documentCategory || '').trim().toUpperCase();
                    if (ldCat === 'CONTRATO_TERCERO') {
                        const ldPatch: Record<string, any> = {};
                        if (ldData.thirdPartyContract) {
                            ldPatch.thirdPartyContract = {
                                ...ldData.thirdPartyContract,
                                endDate: newEndDate,
                                isIndefinite: false,
                                renewable: true,
                                lastRenewalConfirmedAt: nowIso,
                                lastRenewalConfirmedBy: ctx.email || ctx.uid,
                                renewalConfirmations: updatedConfirmations,
                            };
                        }
                        if (ldData.structuredProposal?.thirdPartyContract) {
                            ldPatch.structuredProposal = {
                                ...ldData.structuredProposal,
                                thirdPartyContract: {
                                    ...ldData.structuredProposal.thirdPartyContract,
                                    endDate: newEndDate,
                                    isIndefinite: false,
                                    renewable: true,
                                    lastRenewalConfirmedAt: nowIso,
                                    lastRenewalConfirmedBy: ctx.email || ctx.uid,
                                    renewalConfirmations: updatedConfirmations,
                                },
                            };
                        }
                        if (Object.keys(ldPatch).length > 0) {
                            await projectRef
                                .collection('legal_documents')
                                .doc(ldDoc.id)
                                .set(ldPatch, { merge: true })
                                .catch(() => {});
                        }
                    }
                }

                // Si la faena había quedado en TITLE_EXPIRED solo por el ciclo anterior y el permiso SERNAGEOMIN sigue vigente, reactivar
                if (String(projectData.operationalStatus || '').trim().toUpperCase() === 'TITLE_EXPIRED') {
                    const sernExpIso = projectData.sernageomin?.expiryDate
                        ? String(projectData.sernageomin.expiryDate).slice(0, 10)
                        : null;
                    const sernExpMs = sernExpIso ? parseStrictCalendarIsoDateUtcMs(sernExpIso) : null;
                    if (sernExpMs === null || sernExpMs > todayUtcMs) {
                        await projectRef.set({ operationalStatus: 'ACTIVE', updatedAt: nowIso }, { merge: true });
                    }
                }

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_THIRD_PARTY_RENEWAL_CONFIRMED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}/mining_tenures/${tenureId}`,
                    details: {
                        projectId,
                        tenureId,
                        previousEndDate,
                        newEndDate,
                        note: renewalNote ?? null,
                        confirmationKeyword: 'RENOVAR',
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

                const [freshProjectSnap, freshTenureSnap, alertsSnap] = await Promise.all([
                    projectRef.get(),
                    tenureRef.get(),
                    projectRef.collection('compliance_alerts').get().catch(() => ({ docs: [] })),
                ]);

                const freshProject = enrichProjectListRecord({
                    projectId,
                    ...(freshProjectSnap.data() || projectData),
                });
                const freshTenure = {
                    tenureId,
                    ...(freshTenureSnap.data() || updatedTenureRecord),
                };
                const complianceAlerts = (alertsSnap.docs || []).map((d: any) => ({
                    alertId: d.id,
                    ...(d.data() || {}),
                }));
                const findings = consolidated.findings ?? freshProject.findings ?? [];

                return res.status(200).json({
                    success: true,
                    tenure: freshTenure,
                    project: freshProject,
                    complianceAlerts,
                    findings,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error confirmando renovación del contrato de terceros.',
                });
            }
        }
    );
}
