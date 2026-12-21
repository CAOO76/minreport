import type { Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    computeEffectiveLegalExpiryDate,
    type MiningProjectProfile,
    type MiningTenure,
} from '../../contracts/mining-projects.contracts';
import { AuditLedger } from '../../core/audit-ledger';
import { CasStorageService } from '../../core/media/CasStorageService';
import { ProjectConsolidationEngine } from '../../core/mining/ProjectConsolidationEngine';
import {
    enqueuePillarPdfExtraction,
    getPdfIngestionJob,
} from '../../core/mining/pdf-ingestion/PdfIngestionJobService';
import {
    aiRateLimiter,
    extractClientIp,
    mutationRateLimiter,
} from '../../middleware/rateLimiter';
import { executeCommitHitl } from './CommitHitlOrchestrator';
import { registerReprocessCasRoute } from './documents-reprocess-cas.handler';
import {
    ExtractProjectDocumentRouteSchema,
    requireContractualAdmin,
    sendSafePdfExtractionError,
    type B2BScopedRequest,
} from './project-context';
import {
    buildPillarExtractionFirestoreDoc,
    enrichProjectListRecord,
    normalizeFieldProvenanceMap,
    resolveCanonicalPillarForExtraction,
} from './project-helpers';

/**
 * Rutas de reconciliación, reprocesamiento, eliminación documental, extracción
 * y confirmación HITL (`commit-hitl`).
 */

export async function handleExtractProjectDocumentRequest(
    req: B2BScopedRequest,
    res: Response,
    deps?: {
        db?: any;
        casStorage?: Pick<typeof CasStorageService, 'resolveRegistryEntryBySha256' | 'readCasBlob'>;
        enqueue?: typeof enqueuePillarPdfExtraction;
        getJob?: typeof getPdfIngestionJob;
    }
): Promise<Response> {
    try {
        const effectiveDb = deps?.db ?? db;
        const effectiveCas = deps?.casStorage ?? CasStorageService;
        const effectiveEnqueue = deps?.enqueue ?? enqueuePillarPdfExtraction;
        const effectiveGetJob = deps?.getJob ?? getPdfIngestionJob;

        const ctx = req.b2bContext!;
        const projectId = String(req.params.projectId || '').trim();
        const parsed = ExtractProjectDocumentRouteSchema.safeParse(req.body || {});
        if (!parsed.success) {
            return res.status(400).json({
                error: 'Parámetros de extracción documental inválidos.',
                details: parsed.error.format(),
            });
        }

        const projectRef = effectiveDb.collection('project_profiles').doc(projectId);
        const projectSnap = await projectRef.get();
        if (!projectSnap.exists) {
            return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
        }
        const projectData = projectSnap.data() || {};
        const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
        if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
            return res.status(403).json({ error: 'Acceso denegado.' });
        }

        const {
            casSha256,
            originalFilename,
            originalBytes,
            optimizedBytes,
            savingsPct,
            hintCategory,
            slotHint,
            accessTier,
            forceReextract,
            asyncJob,
            runSync,
            windowSize,
            overlap,
        } = parsed.data;

        const registryEntry = await effectiveCas.resolveRegistryEntryBySha256(casSha256, {
            scope: 'TENANT_PRIVATE',
            tenantId: resourceTenantId,
        });
        if (!registryEntry) {
            return res.status(404).json({
                error: 'Documento PDF no encontrado en el repositorio privado de la cuenta.',
                code: 'CAS_DOCUMENT_NOT_FOUND',
            });
        }

        const shouldRunSync =
            typeof runSync === 'boolean' ? runSync : asyncJob === true ? false : undefined;
        const isSyncMode = shouldRunSync === true;

        // En ruta HTTP asíncrona (`!runSync`), NO se descarga el PDF completo desde CAS:
        // solo se valida `registryEntry` + `tenantId` y se responde `202` inmediato (`< 200 ms`).
        // El worker lee el blob desde CAS al ejecutar.
        let pdfBuffer: Buffer | undefined;
        let resourceAccountTaxId: string | null = null;
        let existingTenures: Array<Partial<MiningTenure>> = [];

        if (isSyncMode) {
            const blob = await effectiveCas.readCasBlob(registryEntry.storagePath, {
                scope: 'TENANT_PRIVATE',
                tenantId: resourceTenantId,
            });
            if (!blob || !blob.buffer.length) {
                return res.status(404).json({ error: 'Archivo PDF no disponible para procesamiento.' });
            }
            pdfBuffer = blob.buffer;

            resourceAccountTaxId = ctx.accountData.taxId || ctx.accountData.rut || null;
            if (resourceTenantId !== ctx.tenantId) {
                const resAccSnap = await effectiveDb
                    .collection('accounts')
                    .doc(resourceTenantId)
                    .get()
                    .catch(() => null);
                const resAccData = resAccSnap?.exists ? resAccSnap.data() || {} : {};
                resourceAccountTaxId = resAccData.taxId || resAccData.rut || null;
            }

            const tenuresSnap = await projectRef.collection('mining_tenures').limit(100).get();
            existingTenures = tenuresSnap.docs.map((d: any) => d.data() as Partial<MiningTenure>);
        }

        const enqueued = await effectiveEnqueue({
            db: effectiveDb,
            tenantId: resourceTenantId,
            projectId,
            actorUid: ctx.uid,
            ...(isSyncMode
                ? {
                      accountTaxId: resourceAccountTaxId,
                      project: { projectId, ...(projectData as Partial<MiningProjectProfile>) },
                      existingTenures,
                  }
                : {}),
            casSha256,
            rawInputSha256: registryEntry.rawInputSha256 ?? null,
            storagePath: registryEntry.storagePath,
            downloadUrl: registryEntry.downloadUrl,
            originalFilename: originalFilename || registryEntry.originalFilename,
            originalBytes: originalBytes ?? registryEntry.originalBytes,
            optimizedBytes: optimizedBytes ?? registryEntry.optimizedBytes,
            savingsPct: savingsPct ?? registryEntry.savingsPct ?? 0,
            accessTier: accessTier || registryEntry.accessTier || 'CONTRACTUAL_PRIVATE',
            hintCategory,
            slotHint: slotHint ?? undefined,
            harvestVisuals: true,
            forceReextract: Boolean(forceReextract),
            windowSize,
            overlap,
            ...(pdfBuffer ? { pdfBuffer } : {}),
            runSync: shouldRunSync,
        });

        const jobRecord = await effectiveGetJob(enqueued.jobId, {
            tenantId: resourceTenantId,
            db: effectiveDb,
            includeSpilled: true,
        });
        const extraction = (jobRecord?.result || null) as any;

        let extractionId: string | undefined = jobRecord?.extractionId || undefined;
        let resolvedPillar: string | undefined = jobRecord?.pillar || undefined;
        const hasPersistedPillarFromWorker = Boolean(extractionId && resolvedPillar);
        const isExtractableStatus =
            jobRecord?.status === 'COMPLETED' || jobRecord?.status === 'PARTIAL_WITH_ERRORS';

        if (!hasPersistedPillarFromWorker && extraction && isExtractableStatus) {
            resolvedPillar = resolveCanonicalPillarForExtraction({
                documentCategory: extraction.documentCategory || hintCategory,
                slotHint: slotHint ?? null,
                documentSubtype: extraction.structuredProposal?.tgrPatent?.documentSubtype ?? null,
                hasRolOrCert: Boolean(
                    extraction.structuredProposal?.tgrPatent?.rolNacionalMinero ||
                        extraction.structuredProposal?.tgrPatent?.certificateNumber
                ),
            });
            extractionId = `pext_${resolvedPillar.toLowerCase()}_${casSha256.toLowerCase().slice(0, 16)}`;
            const extractedAtIso = new Date().toISOString();
            const pillarExtractionDoc = buildPillarExtractionFirestoreDoc({
                extractionId,
                tenantId: resourceTenantId,
                projectId,
                pillar: resolvedPillar,
                documentCategory: extraction.documentCategory || hintCategory || 'OTRO',
                slotHint: slotHint ?? null,
                documentSubtype:
                    resolvedPillar === 'P2_TGR_RECEIPT'
                        ? 'COMPROBANTE_TRANSACCION'
                        : resolvedPillar === 'P2_TGR_CERT'
                        ? 'CERTIFICADO_PAGO'
                        : extraction.structuredProposal?.tgrPatent?.documentSubtype ?? null,
                casSha256,
                rawInputSha256: registryEntry.rawInputSha256 ?? null,
                originalFilename: originalFilename || registryEntry.originalFilename || null,
                extractorVersion: 'v5.0',
                extractedAtIso,
                structuredProposal: (extraction.structuredProposal || {}) as Record<string, any>,
                instrumentDigest: extraction.instrumentDigest ?? null,
                locationHints: (extraction.locationHints || null) as Record<string, any> | null,
                deadlines: extraction.extractedDeadlines || [],
                criticalFacts:
                    extraction.criticalFacts ||
                    extraction.additionalFacts ||
                    extraction.digest?.criticalFacts ||
                    [],
                privateEconomicFacts: extraction.privateEconomicFacts || [],
                extractedMedia:
                    extraction.extractedMedia || extraction.instrumentDigest?.extractedMedia || [],
                executiveSummary: extraction.executiveSummary ?? null,
                findings: Array.isArray(extraction.findings) ? extraction.findings : undefined,
                deterministicValidations:
                    (extraction.deterministicValidations as Record<string, any> | undefined) ?? null,
            });
            await projectRef
                .collection('pillar_extractions')
                .doc(extractionId)
                .set(pillarExtractionDoc, { merge: false })
                .catch((pErr: any) => {
                    console.warn('[B2B-PROJECTS] pillar_extractions write warning:', pErr);
                });
        }

        return res.status(202).json({
            success: true,
            jobId: enqueued.jobId,
            status: jobRecord?.status || enqueued.status,
            dispatchMode: enqueued.dispatchMode,
            alreadyRunning: Boolean(enqueued.alreadyRunning),
            pagesTotal: jobRecord?.pagesTotal ?? 0,
            pagesDigested: jobRecord?.pagesDigested ?? 0,
            pagesFailed: jobRecord?.pagesFailed ?? 0,
            failedWindowRanges: jobRecord?.failedWindowRanges || [],
            truncatedCollections: jobRecord?.truncatedCollections || [],
            ...(extractionId ? { extractionId, pillar: resolvedPillar } : {}),
            ...(extraction ? { extraction, result: extraction } : {}),
        });
    } catch (err: any) {
        return sendSafePdfExtractionError(res, 'projects/documents/extract', err);
    }
}

export function registerReconcileAndDocumentRoutes(router: Router): void {
    router.post(
        '/projects/:projectId/reconcile',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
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
                const existingData = projectSnap.data() || {};
                const resourceTenantId = String(existingData.tenantId || '').trim() || ctx.tenantId;
                if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                    return res.status(403).json({ error: 'Acceso denegado.' });
                }

                const consolidated = await ProjectConsolidationEngine.consolidateProject(
                    db,
                    resourceTenantId,
                    projectId
                );

                const [freshProjectSnap, tenuresSnap, alertsSnap, pillarExtSnap] = await Promise.all([
                    projectRef.get(),
                    projectRef.collection('mining_tenures').limit(100).get(),
                    projectRef.collection('compliance_alerts').limit(100).get(),
                    projectRef.collection('pillar_extractions').limit(100).get().catch(() => null),
                ]);

                const freshProject = enrichProjectListRecord({
                    projectId,
                    ...(freshProjectSnap.data() || existingData),
                });
                const tenures = tenuresSnap.docs.map((d) => ({ tenureId: d.id, ...(d.data() || {}) }));
                const complianceAlerts = alertsSnap.docs.map((d) => ({ alertId: d.id, ...(d.data() || {}) }));
                const pillarExtractions = pillarExtSnap
                    ? pillarExtSnap.docs.map((d) => ({ extractionId: d.id, ...(d.data() || {}) }))
                    : [];
                const fieldProvenance =
                    normalizeFieldProvenanceMap(consolidated.fieldProvenance) ||
                    freshProject.fieldProvenance ||
                    {};

                return res.status(200).json({
                    success: true,
                    project: freshProject,
                    tenures,
                    complianceAlerts,
                    pillarExtractions,
                    fieldProvenance,
                    enamiSummary: consolidated.enamiSummary,
                    buyersSummary: consolidated.buyersSummary,
                    offtakeSummary: consolidated.offtakeSummary,
                    effectiveLegalExpiryDate: consolidated.effectiveLegalExpiryDate,
                    locationPrecision: consolidated.locationPrecision,
                    hasExactLocation: consolidated.hasExactLocation,
                    consolidatedAt: consolidated.consolidatedAtIso,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error reconciliando expediente de faena minera.',
                });
            }
        }
    );

    registerReprocessCasRoute(router);

    router.delete(
        '/projects/:projectId/documents/:documentId',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const documentId = String(req.params.documentId || '').trim();
                if (!projectId || !documentId) {
                    return res.status(400).json({ error: 'projectId y documentId son requeridos.' });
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

                const legalDocRef = projectRef.collection('legal_documents').doc(documentId);
                const pillarExtRef = projectRef.collection('pillar_extractions').doc(documentId);
                const [legalDocSnap, pillarExtSnap] = await Promise.all([
                    legalDocRef.get(),
                    pillarExtRef.get().catch(() => null),
                ]);

                if (!legalDocSnap.exists && !pillarExtSnap?.exists) {
                    return res.status(404).json({
                        error: 'Documento no encontrado en la faena.',
                        code: 'DOCUMENT_NOT_FOUND',
                    });
                }

                const legalDocData = legalDocSnap.exists ? legalDocSnap.data() || {} : null;
                const pillarExtData = pillarExtSnap?.exists ? pillarExtSnap.data() || {} : null;
                const targetCasSha256 = String(
                    legalDocData?.casSha256 || pillarExtData?.casSha256 || ''
                )
                    .trim()
                    .toLowerCase();
                const targetCategory = String(
                    legalDocData?.documentCategory || pillarExtData?.documentCategory || ''
                )
                    .trim()
                    .toUpperCase();
                const targetPillar =
                    String(pillarExtData?.pillar || '').trim().toUpperCase() ||
                    resolveCanonicalPillarForExtraction({
                        documentCategory: targetCategory,
                        slotHint: legalDocData?.slotHint || pillarExtData?.slotHint || null,
                        documentSubtype: legalDocData?.documentSubtype || pillarExtData?.documentSubtype || null,
                    });

                const [allLegalDocsSnap, allPillarExtSnap, tenuresSnap, digestsSnap] = await Promise.all([
                    projectRef.collection('legal_documents').limit(100).get().catch(() => ({ docs: [] })),
                    projectRef.collection('pillar_extractions').limit(100).get().catch(() => ({ docs: [] })),
                    projectRef.collection('mining_tenures').limit(100).get().catch(() => ({ docs: [] })),
                    projectRef
                        .collection('commercial_offtake_digests')
                        .limit(100)
                        .get()
                        .catch(() => ({ docs: [] })),
                ]);

                const isDeletedSernageominInstrument =
                    targetCategory === 'RES_SERNAGEOMIN_PM' ||
                    targetCategory === 'RES_SERNAGEOMIN_DM' ||
                    targetPillar === 'P4_INSTRUMENT';
                const hasOtherSernageominLegalDoc = (allLegalDocsSnap.docs || []).some((ld: any) => {
                    if (ld.id === documentId) return false;
                    const cat = String(ld.data()?.documentCategory || '').trim().toUpperCase();
                    return cat === 'RES_SERNAGEOMIN_PM' || cat === 'RES_SERNAGEOMIN_DM';
                });
                const shouldClearAllSernageominMetadata =
                    isDeletedSernageominInstrument && !hasOtherSernageominLegalDoc;

                const nowIso = new Date().toISOString();
                const batch = db.batch();
                if (legalDocSnap.exists) {
                    batch.delete(legalDocRef);
                }
                if (pillarExtSnap?.exists) {
                    batch.delete(pillarExtRef);
                }

                const deletedPillarExtIds = new Set<string>([documentId]);
                if (targetCasSha256) {
                    for (const pDoc of allPillarExtSnap.docs || []) {
                        if (deletedPillarExtIds.has(pDoc.id)) continue;
                        const pd = pDoc.data() || {};
                        const pdSha = String(pd.casSha256 || '').trim().toLowerCase();
                        const pdPillar = String(pd.pillar || '').trim().toUpperCase();
                        if (pdSha === targetCasSha256 && (!targetPillar || pdPillar === targetPillar)) {
                            batch.delete(projectRef.collection('pillar_extractions').doc(pDoc.id));
                            deletedPillarExtIds.add(pDoc.id);
                        }
                    }

                    for (const tDoc of tenuresSnap.docs || []) {
                        const td = tDoc.data() || {};
                        const tPatch: Record<string, any> = {};
                        if (String(td.cdvCasSha256 || '').trim().toLowerCase() === targetCasSha256) {
                            tPatch.cdvCasSha256 = null;
                            tPatch.cdvDownloadUrl = null;
                            tPatch.cdvFileName = null;
                            tPatch.cdvIssueDate = null;
                            tPatch.cdvFreshnessStatus = null;
                            tPatch.cdvAdditionalFacts = [];
                        }
                        if (String(td.tgrPatentCasSha256 || '').trim().toLowerCase() === targetCasSha256) {
                            tPatch.tgrPatentCasSha256 = null;
                            tPatch.tgrPatentDownloadUrl = null;
                            tPatch.tgrPatentFileName = null;
                            tPatch.tgrCertificateNumber = null;
                            tPatch.tgrPatentPaidYears = [];
                            tPatch.tgrPatentStatus = 'MISSING';
                        }
                        if (String(td.tgrReceiptCasSha256 || '').trim().toLowerCase() === targetCasSha256) {
                            tPatch.tgrReceiptCasSha256 = null;
                            tPatch.tgrReceiptFilename = null;
                            tPatch.tgrReceiptFolio = null;
                            tPatch.tgrReceiptPaidYear = null;
                            tPatch.tgrReceiptDueDate = null;
                            tPatch.tgrReceiptPaymentDate = null;
                            tPatch.tgrReceiptTotalPaidClp = null;
                            tPatch.tgrReceiptBankInstitution = null;
                            tPatch.tgrReceiptTransactionId = null;
                            tPatch.tgrReceiptPayerTaxId = null;
                        }
                        if (
                            String(td.thirdPartyContract?.contractCasSha256 || '')
                                .trim()
                                .toLowerCase() === targetCasSha256
                        ) {
                            tPatch.thirdPartyContract = null;
                            tPatch.exploitationTitleType = 'OWNED';
                        }
                        if (Object.keys(tPatch).length > 0) {
                            tPatch.updatedAt = nowIso;
                            batch.set(projectRef.collection('mining_tenures').doc(tDoc.id), tPatch, {
                                merge: true,
                            });
                        }
                    }

                    for (const dDoc of digestsSnap.docs || []) {
                        const dd = dDoc.data() || {};
                        if (String(dd.casSha256 || '').trim().toLowerCase() === targetCasSha256) {
                            batch.delete(projectRef.collection('commercial_offtake_digests').doc(dDoc.id));
                        }
                    }
                }

                // Si era el último instrumento SERNAGEOMIN, purgar también extracciones P4 remanentes para evitar datos fantasma en P8
                if (shouldClearAllSernageominMetadata) {
                    for (const pDoc of allPillarExtSnap.docs || []) {
                        if (deletedPillarExtIds.has(pDoc.id)) continue;
                        const pd = pDoc.data() || {};
                        const pdPillar = String(pd.pillar || '').trim().toUpperCase();
                        const pdCat = String(pd.documentCategory || '').trim().toUpperCase();
                        if (
                            pdPillar === 'P4_INSTRUMENT' ||
                            pdPillar === 'P4_SERNAGEOMIN' ||
                            pdCat === 'RES_SERNAGEOMIN_PM' ||
                            pdCat === 'RES_SERNAGEOMIN_DM'
                        ) {
                            batch.delete(projectRef.collection('pillar_extractions').doc(pDoc.id));
                            deletedPillarExtIds.add(pDoc.id);
                        }
                    }
                }

                const pCleanPatch: Record<string, any> = {};
                if (shouldClearAllSernageominMetadata) {
                    let remainingContractExpiry: string | null = null;
                    for (const tDoc of tenuresSnap.docs || []) {
                        const td = tDoc.data() || {};
                        const tpCas = String(td.thirdPartyContract?.contractCasSha256 || '')
                            .trim()
                            .toLowerCase();
                        if (targetCasSha256 && tpCas === targetCasSha256) continue;
                        remainingContractExpiry = computeEffectiveLegalExpiryDate(
                            remainingContractExpiry,
                            td.thirdPartyContract?.endDate ?? null
                        );
                    }
                    pCleanPatch.instrumentDigest = null;
                    pCleanPatch.instrumentSummary = null;
                    pCleanPatch.effectiveLegalExpiryDate = remainingContractExpiry;
                    pCleanPatch.effectiveLegalExpirySource = remainingContractExpiry
                        ? 'THIRD_PARTY_CONTRACT'
                        : null;
                    pCleanPatch.sernageomin = {
                        ...(projectData.sernageomin && typeof projectData.sernageomin === 'object'
                            ? projectData.sernageomin
                            : {}),
                        resolutionNumber: '',
                        resolutionDate: null,
                        expiryDate: null,
                        notificationDate: null,
                        usefulLifeYears: null,
                        closurePlanResolution: '',
                        closurePlanResolutionDate: null,
                        closurePlanExpiryDate: null,
                        closurePlanUsefulLifeYears: null,
                        closurePlanType: 'PENDING',
                        closurePlanAuditDueDate: null,
                        closurePlanFinancialGuaranteeClpOrUf: null,
                        authorizedMonthlyTpm: null,
                        amendments: [],
                        extensions: [],
                        siteCommuneDeclared: null,
                        resolutionCasSha256: null,
                    };
                } else if (
                    targetCasSha256 &&
                    (String(projectData.instrumentDigest?.casSha256 || '')
                        .trim()
                        .toLowerCase() === targetCasSha256 ||
                        String(projectData.sernageomin?.resolutionCasSha256 || '')
                            .trim()
                            .toLowerCase() === targetCasSha256)
                ) {
                    pCleanPatch.instrumentDigest = null;
                    if (projectData.sernageomin && typeof projectData.sernageomin === 'object') {
                        pCleanPatch.sernageomin = {
                            ...projectData.sernageomin,
                            resolutionCasSha256: null,
                        };
                    }
                }
                if (targetCasSha256 && Array.isArray(projectData.enamiPadron?.documents)) {
                    const remainingDocs = projectData.enamiPadron.documents.filter(
                        (ed: any) => String(ed?.casSha256 || '').trim().toLowerCase() !== targetCasSha256
                    );
                    if (remainingDocs.length !== projectData.enamiPadron.documents.length) {
                        pCleanPatch.enamiPadron = {
                            ...projectData.enamiPadron,
                            documents: remainingDocs,
                            ...(String(projectData.enamiPadron.padronCasSha256 || '')
                                .trim()
                                .toLowerCase() === targetCasSha256
                                ? { padronCasSha256: remainingDocs[0]?.casSha256 || null }
                                : {}),
                        };
                    }
                }
                if (Object.keys(pCleanPatch).length > 0) {
                    pCleanPatch.updatedAt = nowIso;
                    batch.set(projectRef, pCleanPatch, { merge: true });
                }

                await batch.commit();

                await ProjectConsolidationEngine.consolidateProject(
                    db,
                    resourceTenantId,
                    projectId
                ).catch(() => null);

                const [freshProjectSnap, freshTenuresSnap, freshLegalDocsSnap, freshAlertsSnap, freshPillarSnap] =
                    await Promise.all([
                        projectRef.get(),
                        projectRef.collection('mining_tenures').limit(100).get(),
                        projectRef.collection('legal_documents').limit(100).get(),
                        projectRef.collection('compliance_alerts').limit(100).get(),
                        projectRef.collection('pillar_extractions').limit(100).get().catch(() => null),
                    ]);

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_PROJECT_DOCUMENT_DELETED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}/legal_documents/${documentId}`,
                    details: {
                        projectId,
                        documentId,
                        documentCategory: targetCategory || null,
                        pillar: targetPillar || null,
                        casSha256: targetCasSha256 || null,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    deletedDocumentId: documentId,
                    project: enrichProjectListRecord({
                        projectId,
                        ...(freshProjectSnap.data() || projectData),
                    }),
                    tenures: freshTenuresSnap.docs.map((d) => ({ tenureId: d.id, ...(d.data() || {}) })),
                    legalDocuments: freshLegalDocsSnap.docs.map((d) => ({
                        documentId: d.id,
                        ...(d.data() || {}),
                    })),
                    complianceAlerts: freshAlertsSnap.docs.map((d) => ({
                        alertId: d.id,
                        ...(d.data() || {}),
                    })),
                    pillarExtractions: freshPillarSnap
                        ? freshPillarSnap.docs.map((d) => ({ extractionId: d.id, ...(d.data() || {}) }))
                        : [],
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error desvinculando documento de la faena.',
                });
            }
        }
    );

    router.post(
        '/projects/:projectId/documents/extract',
        requireContractualAdmin,
        aiRateLimiter,
        (req: B2BScopedRequest, res: Response) => handleExtractProjectDocumentRequest(req, res)
    );
}

export function registerCommitHitlRoute(router: Router): void {
    router.post(
        '/projects/:projectId/documents/commit-hitl',
        requireContractualAdmin,
        mutationRateLimiter,
        executeCommitHitl
    );
}
