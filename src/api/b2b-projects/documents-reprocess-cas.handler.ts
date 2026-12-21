import type { Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    ReprocessCasResponseSchema,
    type DocumentSlotHint,
    type MiningDocumentCategory,
    type MiningProjectProfile,
    type MiningTenure,
    type ReprocessCasDocumentOutcome,
} from '../../contracts/mining-projects.contracts';
import { AuditLedger } from '../../core/audit-ledger';
import { SiteGeoIntelligenceService } from '../../core/geo/SiteGeoIntelligenceService';
import { CasStorageService } from '../../core/media/CasStorageService';
import { MiningLegalDocumentExtractorService } from '../../core/mining/MiningLegalDocumentExtractorService';
import { ProjectConsolidationEngine } from '../../core/mining/ProjectConsolidationEngine';
import { aiRateLimiter, extractClientIp } from '../../middleware/rateLimiter';
import {
    ENAMI_DOC_CATEGORIES,
    sanitizePayloadForOperations,
    segregateOfftakeFacts,
} from './offtake-geo-helpers';
import {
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
 * POST /api/b2b/projects/:projectId/reprocess-cas
 * Re-procesa idempotentemente todos los PDFs almacenados para la faena sin obligar
 * a re-subida manual, persiste evidencia canónica en `pillar_extractions/{docId}`, consolida P8
 * y refresca `SiteGeoIntelligenceService` si se resuelven coordenadas exactas.
 */
export function registerReprocessCasRoute(router: Router): void {
    router.post(
        '/projects/:projectId/reprocess-cas',
        requireContractualAdmin,
        aiRateLimiter,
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
                const projectData = projectSnap.data() || {};
                const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
                if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                    return res.status(403).json({ error: 'Acceso denegado.' });
                }

                const [legalDocsSnap, tenuresSnap, offtakeSnap] = await Promise.all([
                    projectRef.collection('legal_documents').limit(100).get().catch(() => ({ docs: [] })),
                    projectRef.collection('mining_tenures').limit(100).get().catch(() => ({ docs: [] })),
                    projectRef
                        .collection('commercial_offtake_digests')
                        .limit(100)
                        .get()
                        .catch(() => ({ docs: [] })),
                ]);

                const existingTenures = (tenuresSnap.docs || []).map(
                    (d: any) => ({ tenureId: d.id, ...(d.data() || {}) }) as Partial<MiningTenure>
                );

                interface ReprocessCandidate {
                    docId?: string;
                    fromLegalDocuments?: boolean;
                    legalDocId?: string;
                    fromOfftakeDigests?: boolean;
                    offtakeDigestId?: string;
                    pillar: string;
                    documentCategory: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL';
                    slotHint?: DocumentSlotHint;
                    casSha256: string;
                    downloadUrl?: string;
                    originalFilename?: string;
                    originalBytes?: number;
                    optimizedBytes?: number;
                    savingsPct?: number;
                    accessTier?: 'CONTRACTUAL_PRIVATE' | 'PROJECT_SCOPED' | 'TENANT_OPERATIONAL';
                }

                const offtakeDigestById = new Map<string, Record<string, any>>();
                for (const digSnap of offtakeSnap.docs || []) {
                    offtakeDigestById.set(digSnap.id, digSnap.data() || {});
                }

                const candidatesByKey = new Map<string, ReprocessCandidate>();
                const registerCandidate = (cand: ReprocessCandidate) => {
                    const cleanSha = String(cand.casSha256 || '').trim().toLowerCase();
                    if (!/^[a-f0-9]{64}$/.test(cleanSha)) return;
                    const key = `${cand.pillar}::${cleanSha}`;
                    const prev = candidatesByKey.get(key);
                    if (!prev) {
                        candidatesByKey.set(key, { ...cand, casSha256: cleanSha });
                    } else {
                        candidatesByKey.set(key, {
                            ...prev,
                            docId: prev.docId || cand.docId,
                            fromLegalDocuments: Boolean(prev.fromLegalDocuments || cand.fromLegalDocuments),
                            legalDocId: prev.legalDocId || cand.legalDocId,
                            fromOfftakeDigests: Boolean(prev.fromOfftakeDigests || cand.fromOfftakeDigests),
                            offtakeDigestId: prev.offtakeDigestId || cand.offtakeDigestId,
                            slotHint: prev.slotHint || cand.slotHint,
                            originalFilename: prev.originalFilename || cand.originalFilename,
                            downloadUrl: prev.downloadUrl || cand.downloadUrl,
                            originalBytes: prev.originalBytes ?? cand.originalBytes,
                            optimizedBytes: prev.optimizedBytes ?? cand.optimizedBytes,
                            savingsPct: prev.savingsPct ?? cand.savingsPct,
                        });
                    }
                };

                // 1. Recolectar desde `legal_documents`
                for (const docSnap of legalDocsSnap.docs || []) {
                    const d = docSnap.data() || {};
                    const cat = String(d.documentCategory || '').trim().toUpperCase();
                    if (!cat) continue;
                    const subtype = String(d.documentSubtype || '').trim().toUpperCase() || null;
                    const explicitSlot =
                        typeof d.slotHint === 'string' && d.slotHint.trim()
                            ? d.slotHint.trim()
                            : cat === 'PATENTE_TGR' && subtype
                            ? subtype
                            : undefined;
                    const pillar = resolveCanonicalPillarForExtraction({
                        documentCategory: cat,
                        slotHint: explicitSlot,
                        documentSubtype: subtype,
                    });
                    registerCandidate({
                        docId: docSnap.id,
                        fromLegalDocuments: true,
                        legalDocId: docSnap.id,
                        pillar,
                        documentCategory: cat as MiningDocumentCategory | 'ACLARACION_DOCUMENTAL',
                        slotHint: explicitSlot || pillar,
                        casSha256: d.casSha256,
                        downloadUrl: d.downloadUrl || undefined,
                        originalFilename: d.originalFilename || undefined,
                        originalBytes: typeof d.originalBytes === 'number' ? d.originalBytes : undefined,
                        optimizedBytes: typeof d.optimizedBytes === 'number' ? d.optimizedBytes : undefined,
                        savingsPct: typeof d.savingsPct === 'number' ? d.savingsPct : undefined,
                        accessTier: d.accessTier || 'PROJECT_SCOPED',
                    });
                }

                // 2. Recolectar desde `mining_tenures`
                for (const tSnap of tenuresSnap.docs || []) {
                    const t = tSnap.data() || {};
                    if (t.cdvCasSha256) {
                        registerCandidate({
                            pillar: 'P1_CDV',
                            documentCategory: 'CDV',
                            slotHint: 'P1_CDV',
                            casSha256: t.cdvCasSha256,
                            downloadUrl: t.cdvDownloadUrl || undefined,
                            originalFilename: t.cdvFileName || 'cdv.pdf',
                            originalBytes: t.cdvOriginalBytes,
                            optimizedBytes: t.cdvOptimizedBytes,
                            savingsPct: t.cdvSavingsPct,
                            accessTier: 'PROJECT_SCOPED',
                        });
                    }
                    if (t.tgrPatentCasSha256) {
                        registerCandidate({
                            pillar: 'P2_TGR_CERT',
                            documentCategory: 'PATENTE_TGR',
                            slotHint: 'CERTIFICADO_PAGO',
                            casSha256: t.tgrPatentCasSha256,
                            downloadUrl: t.tgrPatentDownloadUrl || undefined,
                            originalFilename: t.tgrPatentFileName || 'patente_tgr_certificado.pdf',
                            originalBytes: t.tgrPatentOriginalBytes,
                            optimizedBytes: t.tgrPatentOptimizedBytes,
                            savingsPct: t.tgrPatentSavingsPct,
                            accessTier: 'PROJECT_SCOPED',
                        });
                    }
                    if (t.tgrReceiptCasSha256) {
                        registerCandidate({
                            pillar: 'P2_TGR_RECEIPT',
                            documentCategory: 'PATENTE_TGR',
                            slotHint: 'COMPROBANTE_TRANSACCION',
                            casSha256: t.tgrReceiptCasSha256,
                            originalFilename: t.tgrReceiptFilename || 'comprobante_tgr.pdf',
                            originalBytes: t.tgrReceiptOriginalBytes,
                            optimizedBytes: t.tgrReceiptOptimizedBytes,
                            savingsPct: t.tgrReceiptSavingsPct,
                            accessTier: 'PROJECT_SCOPED',
                        });
                    }
                    if (t.thirdPartyContract?.contractCasSha256) {
                        registerCandidate({
                            pillar: 'P3_THIRD_PARTY',
                            documentCategory: 'CONTRATO_TERCERO',
                            slotHint: 'P3_THIRD_PARTY',
                            casSha256: t.thirdPartyContract.contractCasSha256,
                            downloadUrl: t.thirdPartyContract.downloadUrl || undefined,
                            originalFilename: t.thirdPartyContract.fileName || 'contrato_tercero.pdf',
                            originalBytes: t.thirdPartyContract.originalBytes,
                            optimizedBytes: t.thirdPartyContract.optimizedBytes,
                            savingsPct: t.thirdPartyContract.savingsPct,
                            accessTier: 'CONTRACTUAL_PRIVATE',
                        });
                    }
                }

                // 3. Recolectar desde `instrumentDigest` / `sernageomin`
                const instCas =
                    projectData.instrumentDigest?.casSha256 ||
                    projectData.sernageomin?.resolutionCasSha256 ||
                    null;
                if (instCas) {
                    const instCat: MiningDocumentCategory = 'RES_SERNAGEOMIN_PM';
                    registerCandidate({
                        pillar: 'P4_INSTRUMENT',
                        documentCategory: instCat,
                        slotHint: 'P4_INSTRUMENT',
                        casSha256: instCas,
                        downloadUrl: projectData.instrumentDigest?.downloadUrl || undefined,
                        originalFilename: projectData.instrumentDigest?.fileName || 'instrumento_sernageomin.pdf',
                        originalBytes: projectData.instrumentDigest?.originalBytes,
                        optimizedBytes: projectData.instrumentDigest?.optimizedBytes,
                        savingsPct: projectData.instrumentDigest?.savingsPct,
                        accessTier: 'PROJECT_SCOPED',
                    });
                }

                // 4. Recolectar desde `enamiPadron.documents` y `padronCasSha256`
                if (Array.isArray(projectData.enamiPadron?.documents)) {
                    for (const eDoc of projectData.enamiPadron.documents) {
                        if (!eDoc?.casSha256) continue;
                        registerCandidate({
                            pillar: 'P6_ENAMI',
                            documentCategory: (eDoc.category || 'ENAMI_PADRON') as MiningDocumentCategory,
                            slotHint: 'P6_ENAMI',
                            casSha256: eDoc.casSha256,
                            originalFilename: eDoc.fileName || 'enami.pdf',
                            originalBytes: eDoc.originalBytes,
                            optimizedBytes: eDoc.optimizedBytes,
                            savingsPct: eDoc.savingsPct,
                            accessTier: 'CONTRACTUAL_PRIVATE',
                        });
                    }
                }
                if (projectData.enamiPadron?.padronCasSha256) {
                    registerCandidate({
                        pillar: 'P6_ENAMI',
                        documentCategory: 'ENAMI_PADRON',
                        slotHint: 'P6_ENAMI',
                        casSha256: projectData.enamiPadron.padronCasSha256,
                        accessTier: 'CONTRACTUAL_PRIVATE',
                    });
                }

                // 5. Recolectar desde `commercial_offtake_digests`
                for (const digSnap of offtakeSnap.docs || []) {
                    const dg = digSnap.data() || {};
                    if (!dg.casSha256) continue;
                    const cat = (dg.documentCategory || 'PRIVATE_BUYER_CONTRACT') as MiningDocumentCategory;
                    const pillar = ENAMI_DOC_CATEGORIES.has(cat) ? 'P6_ENAMI' : 'P7_OFFTAKE';
                    registerCandidate({
                        docId: digSnap.id,
                        fromOfftakeDigests: true,
                        offtakeDigestId: digSnap.id,
                        pillar,
                        documentCategory: cat,
                        slotHint: pillar,
                        casSha256: dg.casSha256,
                        originalFilename: dg.originalFilename || undefined,
                        originalBytes: dg.originalBytes,
                        optimizedBytes: dg.optimizedBytes,
                        savingsPct: dg.savingsPct,
                        accessTier: 'CONTRACTUAL_PRIVATE',
                    });
                }

                let resourceAccountTaxId = ctx.accountData.taxId || ctx.accountData.rut || null;
                if (resourceTenantId !== ctx.tenantId) {
                    const resAccSnap = await db
                        .collection('accounts')
                        .doc(resourceTenantId)
                        .get()
                        .catch(() => null);
                    const resAccData = resAccSnap?.exists ? resAccSnap.data() || {} : {};
                    resourceAccountTaxId = resAccData.taxId || resAccData.rut || null;
                }

                const outcomes: ReprocessCasDocumentOutcome[] = [];
                let processedCount = 0;
                let skippedCount = 0;
                let errorCount = 0;

                for (const item of candidatesByKey.values()) {
                    const extractionDocId = `pext_${item.pillar.toLowerCase()}_${item.casSha256.slice(0, 16)}`;
                    try {
                        const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(
                            item.casSha256,
                            {
                                scope: 'TENANT_PRIVATE',
                                tenantId: resourceTenantId,
                            }
                        );
                        const blob = await CasStorageService.readCasBlob(
                            registryEntry?.storagePath || item.casSha256,
                            {
                                scope: 'TENANT_PRIVATE',
                                tenantId: resourceTenantId,
                            }
                        );
                        if (!blob || !blob.buffer.length) {
                            skippedCount += 1;
                            outcomes.push({
                                docId: extractionDocId,
                                pillar: item.pillar,
                                documentCategory: item.documentCategory,
                                casSha256: item.casSha256,
                                status: 'SKIPPED',
                                errorMessage: 'Archivo no disponible en almacenamiento privado.',
                            });
                            continue;
                        }

                        const extraction = await MiningLegalDocumentExtractorService.extractFromPdfBuffer(
                            blob.buffer,
                            {
                                db,
                                tenantId: resourceTenantId,
                                projectId,
                                actorUid: ctx.uid,
                                accountTaxId: resourceAccountTaxId,
                                project: { projectId, ...(projectData as Partial<MiningProjectProfile>) },
                                existingTenures,
                                casSha256: item.casSha256,
                                downloadUrl: item.downloadUrl || registryEntry?.downloadUrl,
                                originalFilename: item.originalFilename || registryEntry?.originalFilename,
                                originalBytes: item.originalBytes ?? registryEntry?.originalBytes ?? blob.buffer.length,
                                optimizedBytes: item.optimizedBytes ?? registryEntry?.optimizedBytes ?? blob.buffer.length,
                                savingsPct: item.savingsPct ?? registryEntry?.savingsPct ?? 0,
                                accessTier: item.accessTier || registryEntry?.accessTier || 'CONTRACTUAL_PRIVATE',
                                hintCategory:
                                    item.pillar === 'P4_INSTRUMENT'
                                        ? 'RES_SERNAGEOMIN_PM'
                                        : item.documentCategory,
                                slotHint: item.slotHint,
                                harvestVisuals: item.pillar === 'P4_INSTRUMENT',
                                forceReextract: req.body?.forceReextract === true,
                            }
                        );

                        const extractedAtIso = new Date().toISOString();
                        const pillarDoc = buildPillarExtractionFirestoreDoc({
                            extractionId: extractionDocId,
                            tenantId: resourceTenantId,
                            projectId,
                            pillar: item.pillar,
                            documentCategory: extraction.documentCategory || item.documentCategory,
                            slotHint: item.slotHint ?? null,
                            documentSubtype:
                                item.pillar === 'P2_TGR_RECEIPT'
                                    ? 'COMPROBANTE_TRANSACCION'
                                    : item.pillar === 'P2_TGR_CERT'
                                    ? 'CERTIFICADO_PAGO'
                                    : extraction.structuredProposal?.tgrPatent?.documentSubtype ?? null,
                            casSha256: item.casSha256,
                            rawInputSha256: registryEntry?.rawInputSha256 ?? null,
                            originalFilename: item.originalFilename || registryEntry?.originalFilename || null,
                            extractorVersion: 'v4.0',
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
                            .doc(extractionDocId)
                            .set(pillarDoc, { merge: false });

                        const targetLegalDocId =
                            item.legalDocId || (item.fromLegalDocuments ? item.docId : undefined);
                        if (item.fromLegalDocuments && targetLegalDocId) {
                            const rawFactsForLegal =
                                extraction.criticalFacts ||
                                extraction.additionalFacts ||
                                extraction.digest?.criticalFacts ||
                                [];
                            const isCommercialOrThirdParty =
                                item.pillar === 'P3_THIRD_PARTY' ||
                                item.pillar === 'P6_ENAMI' ||
                                item.pillar === 'P7_OFFTAKE';
                            const syncedLegalFacts = isCommercialOrThirdParty
                                ? segregateOfftakeFacts(rawFactsForLegal, []).operationalCriticalFacts
                                : rawFactsForLegal;
                            const syncedLegalDeadlines = Array.isArray(extraction.extractedDeadlines)
                                ? extraction.extractedDeadlines
                                : [];
                            const syncedLegalSummary =
                                extraction.executiveSummary ??
                                extraction.instrumentDigest?.executiveSummary ??
                                extraction.digest?.documentSummary ??
                                null;

                            await projectRef
                                .collection('legal_documents')
                                .doc(targetLegalDocId)
                                .set(
                                    {
                                        extractedDeadlines: syncedLegalDeadlines,
                                        extractedFacts: syncedLegalFacts,
                                        executiveSummary: syncedLegalSummary,
                                        ...(item.pillar === 'P4_INSTRUMENT' &&
                                        extraction.documentCategory &&
                                        extraction.documentCategory !== item.documentCategory
                                            ? { documentCategory: extraction.documentCategory }
                                            : {}),
                                        updatedAt: extractedAtIso,
                                    },
                                    { merge: true }
                                )
                                .catch(() => {});
                        }

                        const targetOfftakeDigestId =
                            item.offtakeDigestId || (item.fromOfftakeDigests ? item.docId : undefined);
                        if (
                            (item.pillar === 'P6_ENAMI' || item.pillar === 'P7_OFFTAKE') &&
                            item.fromOfftakeDigests &&
                            targetOfftakeDigestId
                        ) {
                            const existingDigest = offtakeDigestById.get(targetOfftakeDigestId) || {};
                            const rawDigestObj =
                                extraction.digest && typeof extraction.digest === 'object'
                                    ? (extraction.digest as Record<string, any>)
                                    : {};
                            const rawDigestFacts = Array.isArray(rawDigestObj.criticalFacts)
                                ? rawDigestObj.criticalFacts
                                : extraction.criticalFacts || extraction.additionalFacts || [];
                            const { operationalCriticalFacts: publicDigestFacts } = segregateOfftakeFacts(
                                rawDigestFacts,
                                Array.isArray(extraction.privateEconomicFacts)
                                    ? extraction.privateEconomicFacts
                                    : []
                            );
                            const publicDeadlines = Array.isArray(rawDigestObj.extractedDeadlines)
                                ? rawDigestObj.extractedDeadlines
                                : Array.isArray(extraction.extractedDeadlines)
                                ? extraction.extractedDeadlines
                                : [];

                            const mergedDigestCandidate: Record<string, any> = {
                                ...existingDigest,
                                ...rawDigestObj,
                                digestId: targetOfftakeDigestId,
                                projectId,
                                tenantId: resourceTenantId,
                                documentCategory:
                                    extraction.documentCategory ||
                                    rawDigestObj.documentCategory ||
                                    existingDigest.documentCategory ||
                                    item.documentCategory,
                                buyerEntityName:
                                    rawDigestObj.buyerEntityName ||
                                    existingDigest.buyerEntityName ||
                                    (item.pillar === 'P6_ENAMI' ? 'ENAMI' : 'Poder de Compra'),
                                modality:
                                    rawDigestObj.modality ||
                                    existingDigest.modality ||
                                    extraction.documentCategory ||
                                    item.documentCategory,
                                criticalFacts: publicDigestFacts,
                                extractedDeadlines: publicDeadlines,
                                ...(extraction.executiveSummary && !rawDigestObj.documentSummary
                                    ? { documentSummary: extraction.executiveSummary }
                                    : {}),
                                casSha256: item.casSha256,
                                updatedAt: extractedAtIso,
                            };
                            const sanitizedPublicDigest =
                                sanitizePayloadForOperations(mergedDigestCandidate);
                            delete (sanitizedPublicDigest as any).financialTerms;
                            delete (sanitizedPublicDigest as any).privateEconomicFacts;

                            await projectRef
                                .collection('commercial_offtake_digests')
                                .doc(targetOfftakeDigestId)
                                .set(sanitizedPublicDigest, { merge: false })
                                .catch(() => {});
                        }

                        if (
                            Array.isArray(extraction.privateEconomicFacts) &&
                            extraction.privateEconomicFacts.length > 0 &&
                            (item.pillar === 'P3_THIRD_PARTY' ||
                                item.pillar === 'P6_ENAMI' ||
                                item.pillar === 'P7_OFFTAKE')
                        ) {
                            const privId = `lpriv_${item.pillar.toLowerCase()}_${item.casSha256.slice(0, 12)}`;
                            await projectRef
                                .collection('legal_private')
                                .doc(privId)
                                .set(
                                    {
                                        recordId: privId,
                                        documentCategory: extraction.documentCategory || item.documentCategory,
                                        casSha256: item.casSha256,
                                        privateEconomicFacts: extraction.privateEconomicFacts,
                                        executiveSummary: extraction.executiveSummary ?? null,
                                        updatedAt: extractedAtIso,
                                    },
                                    { merge: true }
                                )
                                .catch(() => {});
                        }

                        processedCount += 1;
                        outcomes.push({
                            docId: extractionDocId,
                            pillar: item.pillar,
                            documentCategory: extraction.documentCategory || item.documentCategory,
                            casSha256: item.casSha256,
                            status: 'REPROCESSED',
                        });
                    } catch (docErr: any) {
                        errorCount += 1;
                        outcomes.push({
                            docId: extractionDocId,
                            pillar: item.pillar,
                            documentCategory: item.documentCategory,
                            casSha256: item.casSha256,
                            status: 'ERROR',
                            errorMessage: String(docErr?.message || 'Error re-procesando documento CAS.').slice(0, 380),
                        });
                    }
                }

                // Consolidación atómica P1..P7 -> P8 + alertas
                let consolidated = await ProjectConsolidationEngine.consolidateProject(
                    db,
                    resourceTenantId,
                    projectId
                );

                const postConsSnap = await projectRef.get();
                const postConsData = postConsSnap.data() || {};
                if (
                    consolidated.hasExactLocation &&
                    consolidated.locationPrecision !== 'COMMUNE_CENTROID' &&
                    postConsData.geoFix &&
                    typeof postConsData.geoFix.lat === 'number' &&
                    typeof postConsData.geoFix.lng === 'number'
                ) {
                    try {
                        const prevHipobaria = Boolean(postConsData.hipobariaDs594Active);
                        const refreshedIntel = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                            projectId,
                            tenantId: resourceTenantId,
                            lat: postConsData.geoFix.lat,
                            lng: postConsData.geoFix.lng,
                            altitudeM:
                                typeof postConsData.geoFix.altitudeM === 'number'
                                    ? postConsData.geoFix.altitudeM
                                    : typeof postConsData.elevationM === 'number'
                                    ? postConsData.elevationM
                                    : null,
                            utmCoordinate: postConsData.geoFix.utm?.formatted || null,
                            geoFixSource: consolidated.locationPrecision,
                            commune: postConsData.commune || null,
                            region: postConsData.region || null,
                            kmzCentroid: postConsData.kmzAsset?.centroid ?? null,
                            kmzAsset: postConsData.kmzAsset ?? null,
                            forceRefresh: true,
                        });
                        if (refreshedIntel && refreshedIntel.hipobariaDs594Active !== prevHipobaria) {
                            if (
                                typeof refreshedIntel.elevationM === 'number' &&
                                Number.isFinite(refreshedIntel.elevationM) &&
                                postConsData.geoFix
                            ) {
                                await projectRef
                                    .set(
                                        {
                                            geoFix: {
                                                ...postConsData.geoFix,
                                                altitudeM: refreshedIntel.elevationM,
                                            },
                                            elevationM: refreshedIntel.elevationM,
                                            hipobariaDs594Active: refreshedIntel.hipobariaDs594Active,
                                        },
                                        { merge: true }
                                    )
                                    .catch(() => null);
                            }
                            const postGeoConsolidated =
                                await ProjectConsolidationEngine.consolidateProject(
                                    db,
                                    resourceTenantId,
                                    projectId,
                                    { preserveManualGeoFix: true }
                                ).catch(() => null);
                            if (postGeoConsolidated) {
                                consolidated = postGeoConsolidated;
                            }
                        }
                    } catch (geoErr) {
                        console.warn('[B2B-PROJECTS] reprocess-cas geo refresh non-blocking warning:', geoErr);
                    }
                }

                const [finalProjectSnap, finalTenuresSnap, finalAlertsSnap, finalPillarExtSnap] =
                    await Promise.all([
                        projectRef.get(),
                        projectRef.collection('mining_tenures').limit(100).get(),
                        projectRef.collection('compliance_alerts').limit(100).get(),
                        projectRef.collection('pillar_extractions').limit(100).get().catch(() => null),
                    ]);

                const finalProject = enrichProjectListRecord({
                    projectId,
                    ...(finalProjectSnap.data() || postConsData),
                });
                const finalTenures = finalTenuresSnap.docs.map((d) => ({
                    tenureId: d.id,
                    ...(d.data() || {}),
                }));
                const finalAlerts = finalAlertsSnap.docs.map((d) => ({
                    alertId: d.id,
                    ...(d.data() || {}),
                }));
                const finalPillarExtractions = finalPillarExtSnap
                    ? finalPillarExtSnap.docs.map((d) => ({ extractionId: d.id, ...(d.data() || {}) }))
                    : [];

                await AuditLedger.record({
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_PROJECT_CAS_REPROCESSED',
                    module: 'b2b-core',
                    targetEntity: `project_profiles/${projectId}`,
                    details: {
                        projectId,
                        processedCount,
                        skippedCount,
                        errorCount,
                        totalCandidates: candidatesByKey.size,
                        locationPrecision: consolidated.locationPrecision,
                        hasExactLocation: consolidated.hasExactLocation,
                        effectiveLegalExpiryDate: consolidated.effectiveLegalExpiryDate,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                const schemaPayload = {
                    ok: true,
                    projectId,
                    tenantId: resourceTenantId,
                    processedCount,
                    skippedCount,
                    errorCount,
                    outcomes,
                    consolidatedAt: consolidated.consolidatedAtIso,
                    project: finalProject,
                    alertsSummary:
                        finalProject.alertsSummary ?? consolidated.reconciliation?.alertsSummary ?? null,
                    effectiveLegalExpiryDate:
                        consolidated.effectiveLegalExpiryDate ?? finalProject.effectiveLegalExpiryDate ?? null,
                };
                const validatedResponse = ReprocessCasResponseSchema.safeParse(schemaPayload);

                return res.status(200).json({
                    ...(validatedResponse.success ? validatedResponse.data : schemaPayload),
                    success: true,
                    project: finalProject,
                    tenures: finalTenures,
                    complianceAlerts: finalAlerts,
                    pillarExtractions: finalPillarExtractions,
                    fieldProvenance:
                        normalizeFieldProvenanceMap(consolidated.fieldProvenance) ||
                        finalProject.fieldProvenance ||
                        {},
                    enamiSummary: consolidated.enamiSummary,
                    buyersSummary: consolidated.buyersSummary,
                    offtakeSummary: consolidated.offtakeSummary,
                });
            } catch (err: any) {
                return sendSafePdfExtractionError(res, 'projects/reprocess-cas', err);
            }
        }
    );
}
