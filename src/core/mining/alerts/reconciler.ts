import type {
    ComplianceAlertStatus,
    OperationalEligibility,
} from '../../../contracts/mining-projects.contracts';
import {
    buildAlertsSummaryFromList,
    buildFindingsSummaryAndRealEligibility,
} from './eligibility-summary';
import type {
    EvaluatedComplianceAlert,
    EvaluateProjectAlertsPureInput,
    ReconcileProjectAlertsResult,
} from './types';

export async function reconcileProjectAlertsImpl(
    evaluateProjectComplianceAlertsFn: (input: EvaluateProjectAlertsPureInput) => {
        alerts: EvaluatedComplianceAlert[];
        resolvedAlertIds: string[];
        resolvedByDocAlertIds: string[];
        resolvedByDocMap: Record<string, string>;
        alertsSummary: ReconcileProjectAlertsResult['alertsSummary'];
        findingsSummary: ReconcileProjectAlertsResult['findingsSummary'];
        realEligibility: ReconcileProjectAlertsResult['realEligibility'];
        effectiveLegalExpiryDate: string | null;
        offtakeSummary: ReconcileProjectAlertsResult['offtakeSummary'];
        enamiSummary: ReconcileProjectAlertsResult['enamiSummary'];
        buyersSummary: ReconcileProjectAlertsResult['buyersSummary'];
    },
    firestoreDb: FirebaseFirestore.Firestore | any,
    tenantId: string,
    projectId: string,
    nowMs: number = Date.now()
): Promise<ReconcileProjectAlertsResult> {
    const cleanTenantId = String(tenantId || '').trim();
    const cleanProjectId = String(projectId || '').trim();
    if (!cleanTenantId || !cleanProjectId) {
        throw new Error('reconcileProjectAlerts requiere tenantId y projectId.');
    }

    const nowIso = new Date(nowMs).toISOString();
    const projectRef = firestoreDb.collection('project_profiles').doc(cleanProjectId);
    const projectSnap = await projectRef.get();

    if (!projectSnap.exists) {
        const emptyFindings = buildFindingsSummaryAndRealEligibility({
            projectData: {},
            tenures: [],
            legalDocuments: [],
            offtakeDigests: [],
            alerts: [],
            evaluatedAtMs: nowMs,
        });
        return {
            projectId: cleanProjectId,
            tenantId: cleanTenantId,
            activeAlerts: [],
            resolvedAlertIds: [],
            resolvedByDocAlertIds: [],
            alertsSummary: buildAlertsSummaryFromList([], nowMs, undefined, emptyFindings),
            findingsSummary: emptyFindings.findingsSummary,
            realEligibility: emptyFindings.realEligibility,
            effectiveLegalExpiryDate: null,
            evaluatedAtMs: nowMs,
        };
    }

    const projectData = projectSnap.data() || {};
    const regulatoryStage = String(projectData.regulatoryStage || 'DESIGN_NO_EXPLOITATION')
        .trim()
        .toUpperCase();
    const docTenantId = String(projectData.tenantId || projectData.accountId || cleanTenantId).trim();
    if (docTenantId !== cleanTenantId) {
        throw new Error('TENANT_MISMATCH: El proyecto no pertenece al tenant especificado.');
    }

    const [tenuresSnap, legalDocsSnap, pillarExtractionsSnap, offtakeSnap, existingAlertsSnap, accountSnap] =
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
            projectRef
                .collection('compliance_alerts')
                .get()
                .catch(() => ({ docs: [] })),
            firestoreDb
                .collection('accounts')
                .doc(cleanTenantId)
                .get()
                .catch(() => null),
        ]);

    const tenures = (tenuresSnap.docs || []).map((d: any) => ({
        id: d.id,
        data: d.data() || {},
    }));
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

    const {
        alerts,
        resolvedAlertIds: clarificationResolvedIds,
        resolvedByDocAlertIds,
        resolvedByDocMap,
        alertsSummary,
        findingsSummary,
        realEligibility,
        effectiveLegalExpiryDate,
        offtakeSummary,
        enamiSummary,
        buyersSummary,
    } = evaluateProjectComplianceAlertsFn({
        projectId: cleanProjectId,
        tenantId: cleanTenantId,
        projectData,
        tenures,
        legalDocuments,
        pillarExtractions,
        offtakeDigests,
        offtakeCrossCheckFlags: Array.isArray(projectData.offtakeCrossCheckFlags)
            ? projectData.offtakeCrossCheckFlags
            : undefined,
        accountTaxId,
        nowMs,
    });

    const activeIdSet = new Set(alerts.map((a) => a.alertId));
    const alertsCol = projectRef.collection('compliance_alerts');

    // Persistir alertas activas (incl. `CLARIFIED_PENDING_REVIEW` con `clarificationDocId`)
    for (const alert of alerts) {
        const persistedStatus: ComplianceAlertStatus =
            alert.status === 'CLARIFIED_PENDING_REVIEW' ? 'CLARIFIED_PENDING_REVIEW' : 'OPEN';
        await alertsCol.doc(alert.alertId).set(
            {
                ...alert,
                status: persistedStatus,
                evaluatedAt: nowIso,
                updatedAt: nowIso,
                createdAt: nowIso,
            },
            { merge: true }
        );
    }

    // Marcar explícitamente alertas resueltas por `ACLARACION_DOCUMENTAL` (`RESOLVED_BY_DOC`)
    for (const docResolvedId of resolvedByDocAlertIds) {
        await alertsCol.doc(docResolvedId).set(
            {
                status: 'RESOLVED_BY_DOC',
                clarificationDocId: resolvedByDocMap[docResolvedId] || null,
                resolvedAt: nowIso,
                updatedAt: nowIso,
            },
            { merge: true }
        );
    }

    // Auto-resolver alertas previas cuya condición fue subsanada
    const resolvedAlertIds: string[] = [...clarificationResolvedIds];
    const seenResolved = new Set(resolvedAlertIds);
    for (const existingDoc of existingAlertsSnap.docs || []) {
        const existingData = existingDoc.data() || {};
        const prevStatus = String(existingData.status || 'OPEN').toUpperCase();
        if (
            (prevStatus === 'OPEN' ||
                prevStatus === 'ACKNOWLEDGED' ||
                prevStatus === 'CLARIFIED_PENDING_REVIEW') &&
            !activeIdSet.has(existingDoc.id) &&
            !seenResolved.has(existingDoc.id)
        ) {
            await alertsCol.doc(existingDoc.id).set(
                {
                    status: 'RESOLVED',
                    resolvedAt: nowIso,
                    updatedAt: nowIso,
                },
                { merge: true }
            );
            seenResolved.add(existingDoc.id);
            resolvedAlertIds.push(existingDoc.id);
        }
    }

    const resolvedEligibility: OperationalEligibility =
        alertsSummary.operationalEligibility ||
        (regulatoryStage === 'DESIGN_NO_EXPLOITATION'
            ? 'DESIGN_ONLY'
            : (alertsSummary.blockingCount ?? 0) > 0
            ? 'BLOCKED_LEGAL'
            : 'ELIGIBLE');

    const authorizedMonthlyTpmRaw =
        projectData.sernageomin?.authorizedMonthlyTpm ??
        projectData.instrumentDigest?.authorizedMonthlyTpm ??
        null;
    const authorizedMonthlyTpm =
        typeof authorizedMonthlyTpmRaw === 'number' && Number.isFinite(authorizedMonthlyTpmRaw)
            ? authorizedMonthlyTpmRaw
            : null;

    const passiveModuleSnapshot = {
        ...(projectData.passiveModuleSnapshot && typeof projectData.passiveModuleSnapshot === 'object'
            ? projectData.passiveModuleSnapshot
            : {}),
        projectId: cleanProjectId,
        tenantId: cleanTenantId,
        projectName: String(projectData.projectName || cleanProjectId),
        operationalStatus: projectData.operationalStatus || 'ACTIVE',
        regulatoryStage: projectData.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
        operationalEligibility: resolvedEligibility,
        realEligibility,
        authorizedMonthlyTpm,
        effectiveManagerUid:
            projectData.effectiveManagerUid ?? projectData.primaryManagerUid ?? null,
        assignedMemberIds: Array.isArray(projectData.assignedMemberIds)
            ? projectData.assignedMemberIds
            : [],
        updatedAt: nowIso,
    };

    const projectPatch: Record<string, any> = {
        alertsSummary,
        findingsSummary,
        operationalEligibility: resolvedEligibility,
        realEligibility,
        passiveModuleSnapshot,
        offtakeSummary,
        enamiSummary,
        buyersSummary,
        updatedAt: nowIso,
    };
    if (effectiveLegalExpiryDate !== null) {
        projectPatch.effectiveLegalExpiryDate = effectiveLegalExpiryDate;
    }

    await projectRef.set(projectPatch, { merge: true });

    return {
        projectId: cleanProjectId,
        tenantId: cleanTenantId,
        activeAlerts: alerts,
        resolvedAlertIds,
        resolvedByDocAlertIds,
        alertsSummary,
        findingsSummary,
        realEligibility,
        effectiveLegalExpiryDate,
        offtakeSummary,
        enamiSummary,
        buyersSummary,
        evaluatedAtMs: nowMs,
    };
}

