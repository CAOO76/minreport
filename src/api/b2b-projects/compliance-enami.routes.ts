import crypto from 'crypto';
import type { Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    AssignProjectManagerSchema,
    computeEffectiveLegalExpiryDate,
    EnamiReadinessReportSchema,
    type EnamiReadinessItem,
} from '../../contracts/mining-projects.contracts';
import { AuditLedger } from '../../core/audit-ledger';
import { formatChileanDateDdMmYyyy } from '../../core/mining/alerts/alert-helpers';
import { StepUpOtpService } from '../../core/security/StepUpOtpService';
import { extractClientIp, mutationRateLimiter } from '../../middleware/rateLimiter';
import {
    buildPassiveModuleSnapshot,
    canAccessProject,
    computeCanonicalRequestStepUpHash,
    requireContractualAdmin,
    resolveEffectiveManagerUid,
    type B2BScopedRequest,
} from './project-context';

/**
 * Rutas de asignación de gerencia operativa, expediente cruzado ENAMI (`enami-readiness`)
 * y alertas de cumplimiento transversales (`/compliance/alerts`).
 */
export function registerComplianceEnamiRoutes(router: Router): void {
    router.post(
        '/projects/:projectId/assign-manager',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const parsed = AssignProjectManagerSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload de asignación de gerente operativo inválido.',
                        details: parsed.error.format(),
                    });
                }

                const { primaryManagerUid, actingManagerUid, actingValidUntil, reason, stepUpProof } =
                    parsed.data;

                if (actingManagerUid && !actingValidUntil) {
                    return res.status(400).json({
                        error: 'Al designar un gerente suplente (`actingManagerUid`) es obligatorio definir `actingValidUntil`.',
                        code: 'ACTING_VALID_UNTIL_REQUIRED',
                    });
                }

                const projectRef = db.collection('project_profiles').doc(projectId);
                const projectSnapPre = await projectRef.get();
                if (!projectSnapPre.exists) {
                    return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
                }
                const preProjectData = projectSnapPre.data() || {};
                const resourceTenantId = String(preProjectData.tenantId || '').trim() || ctx.tenantId;
                if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                    return res.status(403).json({ error: 'Acceso denegado.' });
                }

                const membersCol = db.collection('accounts').doc(resourceTenantId).collection('members');

                const [primarySnapPre, actingSnapPre] = await Promise.all([
                    membersCol.doc(primaryManagerUid).get(),
                    actingManagerUid ? membersCol.doc(actingManagerUid).get() : Promise.resolve(null),
                ]);

                if (!primarySnapPre.exists) {
                    return res.status(404).json({
                        error: 'El Gerente Operativo titular especificado no es miembro activo de la cuenta.',
                        code: 'MANAGER_MEMBER_NOT_FOUND',
                    });
                }
                const primaryMemberPre = primarySnapPre.data() || {};
                const primaryStatusPre = String(primaryMemberPre.status || 'ACTIVE').trim().toUpperCase();
                if (
                    primaryStatusPre === 'SUSPENDED' ||
                    primaryStatusPre === 'REVOKED' ||
                    primaryStatusPre === 'INACTIVE' ||
                    primaryStatusPre === 'DELETED'
                ) {
                    return res.status(403).json({
                        error: 'El Gerente Operativo titular especificado se encuentra inactivo o suspendido.',
                        code: 'MANAGER_MEMBER_INACTIVE',
                    });
                }
                if (
                    ctx.operationalTopology === 'MULTI_SITE_SEGREGATED' &&
                    String(primaryMemberPre.b2bScope || '').toUpperCase() === 'CONTRACTUAL_ADMIN'
                ) {
                    return res.status(409).json({
                        error: 'En modalidad MULTI_SITE_SEGREGATED un CONTRACTUAL_ADMIN no puede ser asignado como Gerente Operativo.',
                        code: 'MULTI_SITE_SEGREGATION_VIOLATION',
                    });
                }

                if (actingManagerUid && (!actingSnapPre || !actingSnapPre.exists)) {
                    return res.status(404).json({
                        error: 'El Gerente Operativo suplente especificado no es miembro activo de la cuenta.',
                        code: 'ACTING_MANAGER_NOT_FOUND',
                    });
                }
                if (actingManagerUid && actingSnapPre?.exists) {
                    const actingStatusPre = String(actingSnapPre.data()?.status || 'ACTIVE').trim().toUpperCase();
                    if (
                        actingStatusPre === 'SUSPENDED' ||
                        actingStatusPre === 'REVOKED' ||
                        actingStatusPre === 'INACTIVE' ||
                        actingStatusPre === 'DELETED'
                    ) {
                        return res.status(403).json({
                            error: 'El Gerente Operativo suplente especificado se encuentra inactivo o suspendido.',
                            code: 'ACTING_MANAGER_INACTIVE',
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
                    stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'MANAGER_ASSIGN',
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
                const assignmentId = `asgn_${crypto.randomBytes(6).toString('hex')}`;
                const effectiveManagerUid = resolveEffectiveManagerUid({
                    primaryManagerUid,
                    actingManagerUid: actingManagerUid ?? null,
                    actingValidUntil: actingValidUntil ?? null,
                });

                await db.runTransaction(async (tx) => {
                    const pSnap = await tx.get(projectRef);
                    const pData = pSnap.data() || {};
                    const prevPrimary = String(pData.primaryManagerUid || '').trim();
                    const prevActing = String(pData.actingManagerUid || '').trim();

                    const affectedUids = Array.from(
                        new Set(
                            [prevPrimary, prevActing, primaryManagerUid, actingManagerUid || ''].filter(Boolean)
                        )
                    );

                    const memberSnaps = new Map<string, FirebaseFirestore.DocumentSnapshot>();
                    const userSnaps = new Map<string, FirebaseFirestore.DocumentSnapshot>();
                    for (const mUid of affectedUids) {
                        const [mSnap, uSnap] = await Promise.all([
                            tx.get(membersCol.doc(mUid)),
                            tx.get(db.collection('users').doc(mUid)),
                        ]);
                        memberSnaps.set(mUid, mSnap);
                        userSnaps.set(mUid, uSnap);
                    }

                    const newActiveManagers = new Set(
                        [primaryManagerUid, actingManagerUid || ''].filter(Boolean)
                    );
                    const prevMembers = Array.isArray(pData.assignedMemberIds)
                        ? (pData.assignedMemberIds as string[])
                        : [];
                    const nextAssignedMembers = Array.from(
                        new Set([
                            ...prevMembers.filter(
                                (u) => (u !== prevPrimary && u !== prevActing) || newActiveManagers.has(u)
                            ),
                            ...Array.from(newActiveManagers),
                        ])
                    );

                    const updatedPassiveSnapshot = buildPassiveModuleSnapshot({
                        projectId,
                        tenantId: resourceTenantId,
                        projectName: String(pData.projectName || projectId),
                        operationalStatus: pData.operationalStatus || 'ACTIVE',
                        regulatoryStage: pData.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                        sernageomin: pData.sernageomin,
                        primaryManagerUid,
                        actingManagerUid: actingManagerUid ?? null,
                        effectiveManagerUid,
                        assignedMemberIds: nextAssignedMembers,
                    });

                    tx.set(
                        projectRef,
                        {
                            primaryManagerUid,
                            actingManagerUid: actingManagerUid ?? null,
                            actingValidUntil: actingManagerUid ? actingValidUntil ?? null : null,
                            effectiveManagerUid,
                            assignedMemberIds: nextAssignedMembers,
                            passiveModuleSnapshot: updatedPassiveSnapshot,
                            updatedAt: nowIso,
                        },
                        { merge: true }
                    );

                    tx.set(projectRef.collection('manager_assignments').doc(assignmentId), {
                        assignmentId,
                        projectId,
                        tenantId: resourceTenantId,
                        previousPrimaryManagerUid: prevPrimary || null,
                        previousActingManagerUid: prevActing || null,
                        primaryManagerUid,
                        actingManagerUid: actingManagerUid ?? null,
                        actingValidUntil: actingManagerUid ? actingValidUntil ?? null : null,
                        effectiveManagerUid,
                        reason: reason || '',
                        assignedByUid: ctx.uid,
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        createdAt: nowIso,
                    });

                    for (const mUid of affectedUids) {
                        const mSnap = memberSnaps.get(mUid);
                        const uSnap = userSnaps.get(mUid);
                        const mData = mSnap?.exists ? mSnap.data() || {} : {};
                        const currentIds = Array.isArray(mData.assignedProjectIds)
                            ? mData.assignedProjectIds.map((id: unknown) => String(id))
                            : [];

                        const nextIds = newActiveManagers.has(mUid)
                            ? Array.from(new Set([...currentIds, projectId]))
                            : currentIds.filter((id: string) => id !== projectId);

                        if (mSnap?.exists) {
                            tx.set(
                                membersCol.doc(mUid),
                                {
                                    assignedProjectIds: nextIds,
                                    updatedAt: nowIso,
                                },
                                { merge: true }
                            );
                        }

                        if (uSnap?.exists) {
                            const uData = uSnap.data() || {};
                            const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                            const updatedMemberships = memberships.map((m: any) => {
                                if (m?.accountId !== resourceTenantId) return m;
                                const uPrev = Array.isArray(m?.assignedProjectIds)
                                    ? m.assignedProjectIds.map((id: unknown) => String(id))
                                    : [];
                                const uNext = newActiveManagers.has(mUid)
                                    ? Array.from(new Set([...uPrev, projectId]))
                                    : uPrev.filter((id: string) => id !== projectId);
                                return {
                                    ...m,
                                    assignedProjectIds: mSnap?.exists ? nextIds : uNext,
                                    updatedAt: Date.now(),
                                };
                            });
                            tx.update(db.collection('users').doc(mUid), {
                                memberships: updatedMemberships,
                                updatedAt: Date.now(),
                            });
                        }
                    }
                });

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_PROJECT_MANAGER_ASSIGNED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}`,
                    details: {
                        projectId,
                        assignmentId,
                        primaryManagerUid,
                        actingManagerUid: actingManagerUid ?? null,
                        actingValidUntil: actingValidUntil ?? null,
                        effectiveManagerUid,
                        reason: reason || '',
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    assignmentId,
                    projectId,
                    primaryManagerUid,
                    actingManagerUid: actingManagerUid ?? null,
                    actingValidUntil: actingManagerUid ? actingValidUntil ?? null : null,
                    effectiveManagerUid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error asignando gerente operativo.' });
            }
        }
    );

    // ═══════════════════════════════════════════════════════════════════════════════
    // 6. EXPEDIENTE CRUZADO ENAMI (`enami-readiness`) Y ALERTAS DE CUMPLIMIENTO
    // ═══════════════════════════════════════════════════════════════════════════════

    router.get(
        '/projects/:projectId/enami-readiness',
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
                if (!canAccessProject(ctx, projectId, projectData)) {
                    return res.status(403).json({ error: 'Acceso denegado a esta faena.' });
                }

                const [tenuresSnap, legalDocsSnap, kycSnap, resAccSnap] = await Promise.all([
                    projectRef.collection('mining_tenures').limit(100).get(),
                    projectRef.collection('legal_documents').limit(100).get(),
                    db.collection('accounts').doc(resourceTenantId).collection('legal_private').doc('kyc').get(),
                    resourceTenantId !== ctx.tenantId
                        ? db.collection('accounts').doc(resourceTenantId).get().catch(() => null)
                        : Promise.resolve(null),
                ]);

                const nowMs = Date.now();
                const nowYear = new Date(nowMs).getUTCFullYear();
                const tenures = tenuresSnap.docs.map((d) => d.data() as Record<string, any>);
                const legalDocs = legalDocsSnap.docs.map((d) => d.data() as Record<string, any>);
                const kycData = kycSnap.exists ? kycSnap.data() || {} : null;
                const resAccountData = resAccSnap?.exists ? resAccSnap.data() || {} : ctx.accountData;
                const cleanTax = (v?: string | null) => String(v || '').replace(/[\s.-]/g, '').toUpperCase();
                const accountTaxClean = cleanTax(resAccountData.taxId || resAccountData.rut);

                const items: EnamiReadinessItem[] = [];

                // 1. CDV < 90 días
                const cdvDates = tenures
                    .map((t) => ({
                        issueDate: String(t.cdvIssueDate || '').slice(0, 10),
                        casSha256: t.cdvCasSha256 || null,
                        ms: Date.parse(`${String(t.cdvIssueDate || '').slice(0, 10)}T00:00:00.000Z`),
                    }))
                    .filter((x) => Number.isFinite(x.ms))
                    .sort((a, b) => b.ms - a.ms);

                if (cdvDates.length === 0) {
                    items.push({
                        key: 'CDV_UNDER_90D',
                        required: true,
                        ready: false,
                        severity: 'CRITICAL',
                        statusCode: 'MISSING',
                        casSha256: null,
                        expiryDate: null,
                        detail: 'Sin Certificado de Dominio Vigente (CDV) registrado en pertenencias.',
                    });
                } else {
                    const latestCdv = cdvDates[0];
                    const ageDays = Math.floor((nowMs - latestCdv.ms) / (24 * 60 * 60 * 1000));
                    const expiryIso = new Date(latestCdv.ms + 90 * 24 * 60 * 60 * 1000)
                        .toISOString()
                        .slice(0, 10);
                    const ready = ageDays < 90;
                    items.push({
                        key: 'CDV_UNDER_90D',
                        required: true,
                        ready,
                        severity: !ready ? 'CRITICAL' : ageDays >= 75 ? 'ATTENTION' : 'NOMINAL',
                        statusCode: !ready ? 'EXPIRED_OVER_90D' : ageDays >= 75 ? 'EXPIRING_75D' : 'VALID',
                        casSha256: ctx.canAdminB2B ? latestCdv.casSha256 : null,
                        expiryDate: expiryIso,
                        detail: ready
                            ? `CDV vigente (${ageDays} días de antigüedad; límite ENAMI 90 días).`
                            : `CDV excede límite ENAMI (${ageDays} días > 90 días).`,
                    });
                }

                // 2. Patente Minera TGR (últimos 2 años)
                const paidYearsSet = new Set<number>();
                for (const t of tenures) {
                    if (Array.isArray(t.tgrPatentPaidYears)) {
                        for (const y of t.tgrPatentPaidYears) {
                            const num = Number(y);
                            if (Number.isInteger(num)) paidYearsSet.add(num);
                        }
                    }
                }
                const tgrDoc = legalDocs.find((d) => d.documentCategory === 'PATENTE_TGR');
                const hasLast2Years =
                    (paidYearsSet.has(nowYear) && paidYearsSet.has(nowYear - 1)) ||
                    (paidYearsSet.has(nowYear - 1) && paidYearsSet.has(nowYear - 2) && new Date(nowMs).getUTCMonth() < 3);
                items.push({
                    key: 'TGR_PATENT_2Y',
                    required: true,
                    ready: hasLast2Years,
                    severity: hasLast2Years ? 'NOMINAL' : 'CRITICAL',
                    statusCode: hasLast2Years ? 'VALID' : 'INCOMPLETE',
                    casSha256: ctx.canAdminB2B ? tgrDoc?.casSha256 || null : null,
                    expiryDate: `${nowYear}-03-31`,
                    detail: hasLast2Years
                        ? `Patente TGR acreditada (${Array.from(paidYearsSet).sort().join(', ')}).`
                        : `Falta acreditar pago Patente Minera TGR de los últimos 2 años.`,
                });

                // 3. Resolución SERNAGEOMIN vigente
                const stage = String(projectData.regulatoryStage || 'DESIGN_NO_EXPLOITATION');
                const sernExp = String(projectData.sernageomin?.expiryDate || '').slice(0, 10) || null;
                const sernExpMs = sernExp ? Date.parse(`${sernExp}T23:59:59.999Z`) : null;
                const sernReady =
                    stage !== 'DESIGN_NO_EXPLOITATION' &&
                    (sernExpMs === null || (Number.isFinite(sernExpMs) && sernExpMs >= nowMs));
                items.push({
                    key: 'SERNAGEOMIN_RESOLUTION',
                    required: true,
                    ready: sernReady,
                    severity: sernReady ? 'NOMINAL' : 'CRITICAL',
                    statusCode:
                        stage === 'DESIGN_NO_EXPLOITATION'
                            ? 'DESIGN_ONLY'
                            : sernReady
                            ? 'VALID'
                            : 'EXPIRED',
                    casSha256: ctx.canAdminB2B ? projectData.sernageomin?.resolutionCasSha256 || null : null,
                    expiryDate: sernExp,
                    detail: sernReady
                        ? `Resolución SERNAGEOMIN vigente (${stage}).`
                        : `Requiere Resolución SERNAGEOMIN vigente (estado actual: ${stage}).`,
                });

                // 4. Contrato de Arrendamiento / Tercero
                const thirdPartyTenures = tenures.filter(
                    (t) =>
                        String(t.exploitationTitleType || 'OWNED') !== 'OWNED' ||
                        (accountTaxClean &&
                            cleanTax(t.registeredOwnerTaxId) &&
                            cleanTax(t.registeredOwnerTaxId) !== accountTaxClean)
                );
                if (thirdPartyTenures.length === 0) {
                    items.push({
                        key: 'THIRD_PARTY_CONTRACT',
                        required: false,
                        ready: true,
                        severity: 'NOMINAL',
                        statusCode: 'NOT_REQUIRED_OWNED',
                        casSha256: null,
                        expiryDate: null,
                        detail: 'Pertenencias de dominio propio de la empresa B2B.',
                    });
                } else {
                    const contractsValid = thirdPartyTenures.every((t) => {
                        const end = String(t.thirdPartyContract?.endDate || '').slice(0, 10);
                        const endMs = end ? Date.parse(`${end}T23:59:59.999Z`) : NaN;
                        return Number.isFinite(endMs) && endMs >= nowMs;
                    });
                    const earliestEnd = thirdPartyTenures.reduce<string | null>(
                        (acc, t) => computeEffectiveLegalExpiryDate(acc, t.thirdPartyContract?.endDate ?? null),
                        null
                    );
                    items.push({
                        key: 'THIRD_PARTY_CONTRACT',
                        required: true,
                        ready: contractsValid,
                        severity: contractsValid ? 'NOMINAL' : 'CRITICAL',
                        statusCode: contractsValid ? 'VALID' : 'MISSING_OR_EXPIRED',
                        casSha256: ctx.canAdminB2B
                            ? thirdPartyTenures[0]?.thirdPartyContract?.contractCasSha256 || null
                            : null,
                        expiryDate: earliestEnd,
                        detail: contractsValid
                            ? `Título de explotación por terceros vigente hasta ${formatChileanDateDdMmYyyy(earliestEnd)}.`
                            : 'Falta contrato de arrendamiento/explotación vigente para pertenencia de tercero.',
                    });
                }

                // 5. Vigencia Sociedad y Poderes (KYC Nivel 1)
                const rep = kycData?.legalRepresentative;
                const powerIssueIso = String(rep?.powerIssueDate || '').slice(0, 10) || null;
                const powerMs = powerIssueIso ? Date.parse(`${powerIssueIso}T00:00:00.000Z`) : NaN;
                const powerAgeDays = Number.isFinite(powerMs)
                    ? Math.floor((nowMs - powerMs) / (24 * 60 * 60 * 1000))
                    : null;
                const isCbrExpired = rep?.powerRegistryType === 'CBR' && powerAgeDays !== null && powerAgeDays > 60;
                const kycPowersReady = Boolean(rep?.cveOrFolio && powerIssueIso && !isCbrExpired);
                items.push({
                    key: 'CORPORATE_POWERS_KYC1',
                    required: true,
                    ready: kycPowersReady,
                    severity: kycPowersReady ? 'NOMINAL' : 'CRITICAL',
                    statusCode: !rep ? 'MISSING_KYC1' : isCbrExpired ? 'CBR_OVER_60D' : 'VALID',
                    casSha256: ctx.canAdminB2B ? rep?.powerDocCasSha256 || null : null,
                    expiryDate:
                        rep?.powerRegistryType === 'CBR' && Number.isFinite(powerMs)
                            ? new Date(powerMs + 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
                            : null,
                    detail: kycPowersReady
                        ? `Poderes societarios acreditados (${rep.powerRegistryType}).`
                        : isCbrExpired
                        ? `Vigencia CBR excede 60 días (${powerAgeDays} días).`
                        : 'Pendiente acreditar vigencia societaria y poderes en KYC Nivel 1 (/b2b/empresa).',
                });

                // 6. Padrón Minero ENAMI activo
                const padron = projectData.enamiPadron || {};
                const padronExp = String(padron.expiryDate || '').slice(0, 10) || null;
                const padronExpMs = padronExp ? Date.parse(`${padronExp}T23:59:59.999Z`) : NaN;
                const padronReady = Boolean(padron.enrolled) && Number.isFinite(padronExpMs) && padronExpMs >= nowMs;
                const padronDaysLeft = Number.isFinite(padronExpMs)
                    ? Math.floor((padronExpMs - nowMs) / (24 * 60 * 60 * 1000))
                    : null;
                const enamiMonthlyTms =
                    typeof padron.authorizedMonthlyTms === 'number' && Number.isFinite(padron.authorizedMonthlyTms)
                        ? padron.authorizedMonthlyTms
                        : null;
                const sernageominMonthlyTpm =
                    typeof projectData.sernageomin?.authorizedMonthlyTpm === 'number' &&
                    Number.isFinite(projectData.sernageomin.authorizedMonthlyTpm)
                        ? projectData.sernageomin.authorizedMonthlyTpm
                        : null;
                const quotaExceedsSernageomin = Boolean(
                    enamiMonthlyTms !== null &&
                        sernageominMonthlyTpm !== null &&
                        sernageominMonthlyTpm > 0 &&
                        enamiMonthlyTms > sernageominMonthlyTpm
                );
                const coordsCertPre1983Attached = Boolean(padron.coordsCertPre1983Attached);
                const enabledPlants: string[] = Array.isArray(padron.enabledPlants)
                    ? padron.enabledPlants
                    : [];
                const authorizedTransporters: string[] = Array.isArray(padron.authorizedTransporters)
                    ? padron.authorizedTransporters
                    : [];
                const plantQuotas: unknown[] = Array.isArray(padron.plantQuotas)
                    ? padron.plantQuotas
                    : [];

                const padronDetailParts: string[] = [];
                if (padronReady) {
                    padronDetailParts.push(
                        `Padrón ENAMI activo (${padron.padronNumber || 'EMPADRONADO'}, vence ${formatChileanDateDdMmYyyy(padronExp)}).`
                    );
                } else {
                    padronDetailParts.push('Padrón Minero ENAMI no registrado o vencido.');
                }
                if (quotaExceedsSernageomin) {
                    padronDetailParts.push(
                        `Cupo ENAMI (${enamiMonthlyTms} TMS/mes) excede capacidad SERNAGEOMIN (${sernageominMonthlyTpm} tpm).`
                    );
                }
                if (!coordsCertPre1983Attached && padron.enrolled) {
                    padronDetailParts.push('Certificado pre-1983 no adjunto.');
                }

                items.push({
                    key: 'ENAMI_PADRON_ACTIVE',
                    required: true,
                    ready: padronReady && !quotaExceedsSernageomin,
                    severity:
                        !padronReady || quotaExceedsSernageomin
                            ? 'CRITICAL'
                            : padronDaysLeft !== null && padronDaysLeft <= 30
                            ? 'ATTENTION'
                            : 'NOMINAL',
                    statusCode: !padron.enrolled
                        ? 'NOT_ENROLLED'
                        : quotaExceedsSernageomin
                        ? 'QUOTA_EXCEEDS_SERNAGEOMIN'
                        : padronReady
                        ? 'ACTIVE'
                        : 'EXPIRED',
                    casSha256: ctx.canAdminB2B ? padron.padronCasSha256 || null : null,
                    expiryDate: padronExp,
                    detail: padronDetailParts.join(' ').slice(0, 300),
                });

                const requiredItems = items.filter((i) => i.required);
                const readyCount = requiredItems.filter((i) => i.ready).length;

                const report = EnamiReadinessReportSchema.parse({
                    projectId,
                    tenantId: resourceTenantId,
                    overallReady: readyCount === requiredItems.length,
                    readyCount,
                    requiredCount: requiredItems.length,
                    items,
                    evaluatedAt: new Date(nowMs).toISOString(),
                });

                return res.status(200).json({
                    success: true,
                    report,
                    quotaVsSernageomin: {
                        enamiMonthlyTms,
                        sernageominMonthlyTpm,
                        exceedsCapacity: quotaExceedsSernageomin,
                    },
                    coordsCertPre1983Attached,
                    enabledPlants,
                    authorizedTransporters,
                    plantQuotas,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error evaluando expediente cruzado ENAMI.',
                });
            }
        }
    );

    router.get('/compliance/alerts', async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const filterProjectId = String(req.query.projectId || '').trim();
            const filterStatus = String(req.query.status || '').trim().toUpperCase();
            const filterSeverity = String(req.query.severity || '').trim().toUpperCase();

            const projectsSnap = await db
                .collection('project_profiles')
                .where('tenantId', '==', ctx.tenantId)
                .get();

            const authorizedProjects = projectsSnap.docs.filter((doc) => {
                if (filterProjectId && doc.id !== filterProjectId) return false;
                return canAccessProject(ctx, doc.id, doc.data() || {});
            });

            const alertArrays = await Promise.all(
                authorizedProjects.map(async (doc) => {
                    const snap = await doc.ref.collection('compliance_alerts').limit(100).get();
                    return snap.docs.map((a) => ({
                        alertId: a.id,
                        projectId: doc.id,
                        projectName: String(doc.data()?.projectName || ''),
                        ...(a.data() || {}),
                    }));
                })
            );

            const severityOrder: Record<string, number> = { CRITICAL: 0, ATTENTION: 1, NOMINAL: 2 };
            const alerts = alertArrays
                .flat()
                .filter((a: any) => {
                    if (filterStatus && String(a.status || 'OPEN').toUpperCase() !== filterStatus) {
                        return false;
                    }
                    if (filterSeverity && String(a.severity || '').toUpperCase() !== filterSeverity) {
                        return false;
                    }
                    return true;
                })
                .sort((a: any, b: any) => {
                    const sa = severityOrder[String(a.severity || 'NOMINAL')] ?? 3;
                    const sb = severityOrder[String(b.severity || 'NOMINAL')] ?? 3;
                    if (sa !== sb) return sa - sb;
                    return Number(a.daysRemaining ?? 9999) - Number(b.daysRemaining ?? 9999);
                });

            return res.status(200).json({
                success: true,
                count: alerts.length,
                alerts,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error consultando alertas de cumplimiento.' });
        }
    });
}
