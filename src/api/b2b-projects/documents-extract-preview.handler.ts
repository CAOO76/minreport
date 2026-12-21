import type { Response, Router } from 'express';
import { PDFDocument } from 'pdf-lib';
import { db } from '../../config/firebase';
import type {
    ClarificationResolutionStatus,
    MiningDocumentCategory,
    OwnershipMatchResult,
} from '../../contracts/mining-projects.contracts';
import { CasStorageService } from '../../core/media/CasStorageService';
import {
    evaluateProjectComplianceAlerts,
    MiningComplianceAlertsEngine,
} from '../../core/mining/MiningComplianceAlertsEngine';
import { MiningLegalDocumentExtractorService } from '../../core/mining/MiningLegalDocumentExtractorService';
import {
    enqueuePillarPdfExtraction,
    getPdfIngestionJob,
} from '../../core/mining/pdf-ingestion/PdfIngestionJobService';
import { aiRateLimiter } from '../../middleware/rateLimiter';
import {
    ExtractDocumentPreviewRouteSchema,
    requireContractualAdmin,
    sendSafePdfExtractionError,
    type B2BScopedRequest,
} from './project-context';
import {
    normalizeIsoDateOnly,
    resolveTenureOwnershipMatch,
} from './project-helpers';

export const EXTRACT_PREVIEW_MAX_SYNC_PAGES = 12;
export const EXTRACT_PREVIEW_MAX_SYNC_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * POST /api/b2b/projects/documents/extract-preview
 * Extracción stateless previa a la creación de `projectId`:
 * CDV (+ auto-cruce de titularidad contra `accounts/{tenantId}`), Título de Tercero ad-hoc,
 * o PEC/Declaración Minera (+ cosecha óptica WebP vía `PdfVisualHarvester`) + alertas preliminares.
 *
 * Para PDFs pesados (`> 12` páginas, `> 5 MB` o `req.body.async === true`), responde
 * `202 { jobId, status, ... }` vía `PdfIngestionJobService` evitando el timeout 60s de Hosting.
 */
export function registerExtractPreviewRoute(router: Router): void {
    router.get(
        '/projects/documents/extract-preview/jobs/:jobId',
        requireContractualAdmin,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const jobId = String(req.params.jobId || '').trim();
                if (!jobId || jobId.length > 160) {
                    return res.status(400).json({ error: 'jobId válido requerido.' });
                }
                const job = await getPdfIngestionJob(jobId, { tenantId: ctx.tenantId, db });
                if (!job) {
                    return res.status(404).json({
                        error: 'Trabajo de pre-extracción PDF no encontrado.',
                        code: 'PDF_JOB_NOT_FOUND',
                    });
                }
                return res.status(200).json({
                    success: true,
                    jobId: job.jobId,
                    ...(job.projectId ? { projectId: job.projectId } : {}),
                    status: job.status,
                    pagesTotal: job.pagesTotal,
                    pagesDigested: job.pagesDigested,
                    pagesFailed: job.pagesFailed,
                    failedWindowRanges: job.failedWindowRanges || [],
                    truncatedCollections: job.truncatedCollections || [],
                    ...(job.result ? { result: job.result, extraction: job.result } : {}),
                    createdAt: job.createdAt,
                    updatedAt: job.updatedAt,
                    completedAt: job.completedAt ?? null,
                });
            } catch (err: any) {
                return sendSafePdfExtractionError(res, 'extract-preview/jobs/get', err);
            }
        }
    );

    router.post(
        '/projects/documents/extract-preview',
        requireContractualAdmin,
        aiRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const parsed = ExtractDocumentPreviewRouteSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Parámetros de pre-extracción documental inválidos.',
                        code: 'INVALID_EXTRACT_PREVIEW_PAYLOAD',
                    });
                }

                const payload = parsed.data;
                const requestedAsync = req.body?.async === true;
                const optionalProjectId =
                    typeof req.body?.projectId === 'string' && req.body.projectId.trim()
                        ? req.body.projectId.trim()
                        : undefined;

                const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(payload.casSha256, {
                    scope: 'TENANT_PRIVATE',
                    tenantId: ctx.tenantId,
                });
                if (!registryEntry) {
                    return res.status(404).json({
                        error: 'Documento PDF no encontrado en el repositorio privado de la cuenta.',
                        code: 'CAS_DOCUMENT_NOT_FOUND',
                    });
                }

                const rawHintUpper = String(payload.hintCategory || '').trim().toUpperCase();
                const kindToHint: Record<string, MiningDocumentCategory | 'ACLARACION_DOCUMENTAL'> = {
                    CDV: 'CDV',
                    PATENTE_TGR: 'PATENTE_TGR',
                    CONTRATO_TERCERO: 'CONTRATO_TERCERO',
                    TITULO_TERCERO: 'CONTRATO_TERCERO',
                    PEC: 'RES_SERNAGEOMIN_PM',
                    DECLARACION_MINERA: 'RES_SERNAGEOMIN_DM',
                    ACLARACION_DOCUMENTAL: 'ACLARACION_DOCUMENTAL',
                };
                const resolvedHint: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL' | undefined =
                    (payload.documentKind && kindToHint[payload.documentKind]) ||
                    (rawHintUpper && kindToHint[rawHintUpper]) ||
                    (payload.hintCategory as MiningDocumentCategory | undefined) ||
                    (payload.slotHint === 'P4_INSTRUMENT' ? 'RES_SERNAGEOMIN_PM' : undefined);
                const resolvedAccessTier =
                    payload.documentKind === 'PEC' ||
                    payload.documentKind === 'DECLARACION_MINERA' ||
                    payload.documentKind === 'PATENTE_TGR' ||
                    payload.slotHint === 'P4_INSTRUMENT'
                        ? 'PROJECT_SCOPED'
                        : 'CONTRACTUAL_PRIVATE';

                const respondAsyncPreviewJob = async (
                    knownPageCount: number,
                    preloadedBuffer?: Buffer
                ) => {
                    const enqueued = await enqueuePillarPdfExtraction({
                        db,
                        tenantId: ctx.tenantId,
                        projectId: optionalProjectId,
                        actorUid: ctx.uid,
                        casSha256: payload.casSha256,
                        storagePath: registryEntry.storagePath,
                        downloadUrl: registryEntry.downloadUrl,
                        originalFilename: payload.originalFilename || registryEntry.originalFilename,
                        originalBytes: payload.originalBytes ?? registryEntry.originalBytes,
                        optimizedBytes: payload.optimizedBytes ?? registryEntry.optimizedBytes,
                        savingsPct: payload.savingsPct ?? registryEntry.savingsPct ?? 0,
                        accessTier: resolvedAccessTier,
                        hintCategory: resolvedHint,
                        slotHint: payload.slotHint ?? undefined,
                        harvestVisuals: payload.harvestVisuals,
                        forceReextract: Boolean(payload.forceReextract),
                        ...(preloadedBuffer && process.env.NODE_ENV !== 'production'
                            ? { pdfBuffer: preloadedBuffer }
                            : {}),
                        runSync: false,
                    });
                    const jobRecord = await getPdfIngestionJob(enqueued.jobId, {
                        tenantId: ctx.tenantId,
                        db,
                    });
                    return res.status(202).json({
                        success: true,
                        async: true,
                        jobId: enqueued.jobId,
                        ...(optionalProjectId ? { projectId: optionalProjectId } : {}),
                        status: jobRecord?.status || enqueued.status,
                        dispatchMode: enqueued.dispatchMode,
                        alreadyRunning: Boolean(enqueued.alreadyRunning),
                        pagesTotal: jobRecord?.pagesTotal || knownPageCount,
                        pagesDigested: jobRecord?.pagesDigested ?? 0,
                        pagesFailed: jobRecord?.pagesFailed ?? 0,
                        failedWindowRanges: jobRecord?.failedWindowRanges || [],
                        truncatedCollections: jobRecord?.truncatedCollections || [],
                    });
                };

                const registryPageCount = Number((registryEntry as any).pageCount || 0);
                const registryKnownBytes = Math.max(
                    Number(registryEntry.optimizedBytes || 0),
                    Number(payload.optimizedBytes || 0)
                );
                if (
                    requestedAsync ||
                    registryPageCount > EXTRACT_PREVIEW_MAX_SYNC_PAGES ||
                    registryKnownBytes > EXTRACT_PREVIEW_MAX_SYNC_BYTES
                ) {
                    return await respondAsyncPreviewJob(registryPageCount);
                }

                const blob = await CasStorageService.readCasBlob(registryEntry.storagePath, {
                    scope: 'TENANT_PRIVATE',
                    tenantId: ctx.tenantId,
                });
                if (!blob || !blob.buffer.length) {
                    return res.status(404).json({ error: 'Archivo PDF no disponible para procesamiento.' });
                }

                let detectedPageCount = registryPageCount;
                if (blob.buffer.length > EXTRACT_PREVIEW_MAX_SYNC_BYTES) {
                    return await respondAsyncPreviewJob(detectedPageCount, blob.buffer);
                }
                try {
                    const pdfDoc = await PDFDocument.load(blob.buffer, { ignoreEncryption: true });
                    detectedPageCount = pdfDoc.getPageCount();
                } catch {
                    // Continuar con ruta estándar si el PDF no permite conteo rápido
                }
                if (detectedPageCount > EXTRACT_PREVIEW_MAX_SYNC_PAGES) {
                    return await respondAsyncPreviewJob(detectedPageCount, blob.buffer);
                }

                const extraction = await MiningLegalDocumentExtractorService.extractFromPdfBuffer(
                    blob.buffer,
                    {
                        db,
                        tenantId: ctx.tenantId,
                        actorUid: ctx.uid,
                        accountTaxId: ctx.accountData.taxId || ctx.accountData.rut || null,
                        casSha256: payload.casSha256,
                        downloadUrl: registryEntry.downloadUrl,
                        originalFilename: payload.originalFilename || registryEntry.originalFilename,
                        originalBytes: payload.originalBytes ?? registryEntry.originalBytes,
                        optimizedBytes: payload.optimizedBytes ?? registryEntry.optimizedBytes,
                        savingsPct: payload.savingsPct ?? registryEntry.savingsPct ?? 0,
                        accessTier: resolvedAccessTier,
                        hintCategory: resolvedHint,
                        slotHint: payload.slotHint ?? undefined,
                        harvestVisuals: payload.harvestVisuals,
                        forceReextract: Boolean(payload.forceReextract),
                    }
                );

                // Auto-cruce de titularidad si es CDV o entrega datos de titular registral
                let ownershipMatch: OwnershipMatchResult | null = null;
                const tenureProp = extraction.structuredProposal?.tenure;
                const tgrProp = extraction.structuredProposal?.tgrPatent;
                const isClarificationPreview =
                    payload.documentKind === 'ACLARACION_DOCUMENTAL' ||
                    rawHintUpper === 'ACLARACION_DOCUMENTAL' ||
                    extraction.mode === 'CLARIFICATION_DOCUMENT';
                const isTgrPreview =
                    !isClarificationPreview &&
                    (payload.documentKind === 'PATENTE_TGR' ||
                        rawHintUpper === 'PATENTE_TGR' ||
                        extraction.documentCategory === 'PATENTE_TGR' ||
                        Boolean(tgrProp));
                const isCdvPreview =
                    !isClarificationPreview &&
                    (payload.documentKind === 'CDV' ||
                        rawHintUpper === 'CDV' ||
                        extraction.documentCategory === 'CDV');
                const isThirdPartyPreview =
                    !isClarificationPreview &&
                    (payload.documentKind === 'CONTRATO_TERCERO' ||
                        rawHintUpper === 'CONTRATO_TERCERO' ||
                        rawHintUpper === 'TITULO_TERCERO' ||
                        extraction.mode === 'HYBRID_THIRD_PARTY_CONTRACT' ||
                        extraction.documentCategory === 'CONTRATO_TERCERO');
                const isInstrumentPreview =
                    !isClarificationPreview &&
                    (payload.documentKind === 'PEC' ||
                        payload.documentKind === 'DECLARACION_MINERA' ||
                        payload.slotHint === 'P4_INSTRUMENT' ||
                        rawHintUpper === 'RES_SERNAGEOMIN_PM' ||
                        rawHintUpper === 'RES_SERNAGEOMIN_DM' ||
                        extraction.mode === 'HYBRID_SERNAGEOMIN_INSTRUMENT');

                if (
                    !isClarificationPreview &&
                    (isCdvPreview ||
                        tenureProp?.registeredOwnerName ||
                        tenureProp?.registeredOwnerTaxId)
                ) {
                    const kycSnap = await db
                        .collection('accounts')
                        .doc(ctx.tenantId)
                        .collection('legal_private')
                        .doc('kyc')
                        .get()
                        .catch(() => null);
                    const kycData = kycSnap?.exists ? kycSnap.data() || null : null;
                    ownershipMatch = resolveTenureOwnershipMatch(ctx.accountData, kycData, {
                        registeredOwnerName: tenureProp?.registeredOwnerName,
                        registeredOwnerTaxId: tenureProp?.registeredOwnerTaxId,
                    });
                }

                // Evaluar alertas preliminares puras (cero escritura en Firestore)
                const previewProjectData: Record<string, any> = {
                    projectName:
                        payload.projectNameDraft ||
                        tenureProp?.concessionName ||
                        tgrProp?.concessionName ||
                        'Borrador Faena',
                    regulatoryStage:
                        extraction.structuredProposal?.sernageomin?.regulatoryStage ||
                        (extraction.instrumentDigest?.instrumentCategory === 'PEC'
                            ? 'PROYECTO_MINERO_PEQUENA'
                            : extraction.instrumentDigest?.instrumentCategory === 'DECLARACION_MINERA'
                            ? 'DECLARACION_MINERA'
                            : payload.documentKind === 'DECLARACION_MINERA'
                            ? 'DECLARACION_MINERA'
                            : payload.documentKind === 'PEC'
                            ? 'PROYECTO_MINERO_PEQUENA'
                            : 'DESIGN_NO_EXPLOITATION'),
                    operationalStatus: 'ACTIVE',
                    sernageomin: extraction.structuredProposal?.sernageomin || {},
                    instrumentDigest: extraction.instrumentDigest || null,
                };

                let clarificationProposal:
                    | {
                          documentTitle: string;
                          extractedSummary: string;
                          verifiedEffectiveExpiryDate: string | null;
                          verifiedGrantorOrHolderName: string | null;
                          rolNacionalMinero?: string;
                          surfaceHa?: number;
                          suggestedResolutionStatus: ClarificationResolutionStatus;
                      }
                    | undefined;

                if (isClarificationPreview) {
                    const clarDoc = extraction.clarificationDocument;
                    const todayIso = new Date().toISOString().slice(0, 10);
                    const hasFutureVerifiedExpiry = Boolean(
                        clarDoc?.verifiedEffectiveExpiryDate &&
                            clarDoc.verifiedEffectiveExpiryDate > todayIso
                    );
                    const hasClearGrantor = Boolean(
                        clarDoc?.verifiedGrantorOrHolderName &&
                            clarDoc.verifiedGrantorOrHolderName.trim().length >= 2
                    );
                    const hasClearRol = Boolean(
                        clarDoc?.rolNacionalMinero && clarDoc.rolNacionalMinero.trim().length >= 2
                    );
                    const hasClearSurface =
                        typeof clarDoc?.surfaceHa === 'number' && clarDoc.surfaceHa > 0;
                    const suggestedResolutionStatus: ClarificationResolutionStatus =
                        hasFutureVerifiedExpiry ||
                        hasClearGrantor ||
                        hasClearRol ||
                        hasClearSurface
                            ? 'RESOLVED_BY_DOC'
                            : 'ATTACHED_PENDING_REVIEW';

                    clarificationProposal = {
                        documentTitle:
                            clarDoc?.documentTitle ||
                            extraction.summaryTitle ||
                            payload.originalFilename ||
                            registryEntry.originalFilename ||
                            'Documento Aclaratorio',
                        extractedSummary:
                            clarDoc?.executiveSummary || extraction.executiveSummary || '',
                        verifiedEffectiveExpiryDate: clarDoc?.verifiedEffectiveExpiryDate ?? null,
                        verifiedGrantorOrHolderName: clarDoc?.verifiedGrantorOrHolderName ?? null,
                        ...(clarDoc?.rolNacionalMinero
                            ? { rolNacionalMinero: clarDoc.rolNacionalMinero }
                            : {}),
                        ...(typeof clarDoc?.surfaceHa === 'number'
                            ? { surfaceHa: clarDoc.surfaceHa }
                            : {}),
                        suggestedResolutionStatus,
                    };
                }

                const tgrPaidYears = Array.isArray(tgrProp?.paidYears) ? tgrProp.paidYears : [];
                const tgrLatestPaidYear =
                    typeof tgrProp?.latestPaidYear === 'number'
                        ? tgrProp.latestPaidYear
                        : tgrPaidYears.length > 0
                        ? Math.max(...tgrPaidYears)
                        : undefined;
                const explicitSlotUpper = String(payload.slotHint || '').trim().toUpperCase();
                const tgrPreviewSubtype = isTgrPreview
                    ? explicitSlotUpper === 'COMPROBANTE_TRANSACCION' || explicitSlotUpper === 'P2_TGR_RECEIPT'
                        ? 'COMPROBANTE_TRANSACCION'
                        : explicitSlotUpper === 'CERTIFICADO_PAGO' || explicitSlotUpper === 'P2_TGR_CERT'
                        ? 'CERTIFICADO_PAGO'
                        : tgrProp?.documentSubtype ||
                          (tgrProp?.bankInstitution && !tgrProp?.certificateNumber && !tgrProp?.fojas
                              ? 'COMPROBANTE_TRANSACCION'
                              : 'CERTIFICADO_PAGO')
                    : undefined;
                const isTgrPreviewReceipt = tgrPreviewSubtype === 'COMPROBANTE_TRANSACCION';
                const tgrPreviewPaymentDate = normalizeIsoDateOnly(tgrProp?.paymentDate);
                const tgrPreviewDueDate = normalizeIsoDateOnly(tgrProp?.dueDate);
                const tgrPreviewPeriodEndDate = normalizeIsoDateOnly(tgrProp?.periodEndDate);
                const previewTenures =
                    !isClarificationPreview && (tenureProp || isTgrPreview)
                        ? [
                              {
                                  id: 'preview_tenure',
                                  data: {
                                      concessionName: tenureProp?.concessionName || tgrProp?.concessionName || '',
                                      concessionType:
                                          tenureProp?.concessionType || tgrProp?.concessionType || 'EXPLOITATION',
                                      commune: tenureProp?.commune || tgrProp?.commune || '',
                                      region: tenureProp?.region || tgrProp?.region || '',
                                      rolNacionalMinero:
                                          tenureProp?.rolNacionalMinero ||
                                          (!isTgrPreviewReceipt ? tgrProp?.rolNacionalMinero : '') ||
                                          '',
                                      surfaceHa:
                                          tenureProp?.surfaceHa ??
                                          (!isTgrPreviewReceipt ? tgrProp?.surfaceHa : null) ??
                                          null,
                                      registeredOwnerName: tenureProp?.registeredOwnerName || '',
                                      registeredOwnerTaxId: tenureProp?.registeredOwnerTaxId || '',
                                      cdvIssueDate: tenureProp?.cdvIssueDate || null,
                                      ...(isCdvPreview ? { cdvCasSha256: payload.casSha256 } : {}),
                                      ...(isTgrPreview
                                          ? isTgrPreviewReceipt
                                              ? {
                                                    tgrDocumentSubtype: 'COMPROBANTE_TRANSACCION',
                                                    tgrPatentCasSha256: null,
                                                    tgrPatentPaidYears: tgrPaidYears,
                                                    patenteTgrPaidYear: tgrLatestPaidYear,
                                                    tgrPatentFolio: tgrProp?.folioNumber || null,
                                                    tgrPatentPaymentDate: tgrPreviewPaymentDate,
                                                    tgrPatentPeriodEndDate: tgrPreviewPeriodEndDate,
                                                    tgrPayerTaxId: tgrProp?.ownerTaxId || null,
                                                    tgrTotalPagadoClp: tgrProp?.totalPagadoClp ?? null,
                                                    tgrLatePaymentWithSurcharge:
                                                        tgrProp?.latePaymentWithSurcharge ?? null,
                                                    tgrReceiptCasSha256: payload.casSha256,
                                                    tgrReceiptFilename:
                                                        payload.originalFilename ||
                                                        registryEntry.originalFilename ||
                                                        null,
                                                    tgrReceiptFolio: tgrProp?.folioNumber || null,
                                                    tgrReceiptPaidYear: tgrLatestPaidYear ?? null,
                                                    tgrReceiptDueDate: tgrPreviewDueDate,
                                                    tgrReceiptPaymentDate: tgrPreviewPaymentDate,
                                                    tgrReceiptTotalPaidClp: tgrProp?.totalPagadoClp ?? null,
                                                    tgrReceiptBankInstitution:
                                                        tgrProp?.bankInstitution || null,
                                                    tgrReceiptTransactionId:
                                                        tgrProp?.transactionId || null,
                                                    tgrReceiptPayerTaxId: tgrProp?.ownerTaxId || null,
                                                }
                                              : {
                                                    tgrDocumentSubtype: 'CERTIFICADO_PAGO',
                                                    tgrPatentCasSha256: payload.casSha256,
                                                    tgrPatentPaidYears: tgrPaidYears,
                                                    patenteTgrPaidYear: tgrLatestPaidYear,
                                                    tgrPatentReducedBenefit: Boolean(tgrProp?.reducedBenefit),
                                                    tgrPatentConcessionName: tgrProp?.concessionName || null,
                                                    tgrPatentCommune: tgrProp?.commune || null,
                                                    tgrPatentPaymentDate: tgrPreviewPaymentDate,
                                                    tgrPatentPeriodEndDate: tgrPreviewPeriodEndDate,
                                                    tgrPatentFolio: tgrProp?.folioNumber || null,
                                                    tgrCertificateNumber: tgrProp?.certificateNumber || null,
                                                    tgrPayerName:
                                                        tgrProp?.payerName || tgrProp?.ownerName || null,
                                                    tgrPayerTaxId: tgrProp?.ownerTaxId || null,
                                                    tgrCantidadPertenencias:
                                                        tgrProp?.cantidadPertenencias ?? null,
                                                    tgrUbicacionPertenencia:
                                                        tgrProp?.ubicacionPertenencia || null,
                                                    tgrRegistroTipo: tgrProp?.registroTipo ?? null,
                                                    tgrFojas: tgrProp?.fojas || null,
                                                    tgrNumero: tgrProp?.numero || null,
                                                    tgrAnio: tgrProp?.anio ?? null,
                                                    tgrConservadorComuna:
                                                        tgrProp?.conservadorComuna || null,
                                                    tgrTasaAnual: tgrProp?.tasaAnual || null,
                                                    tgrValorUtm: tgrProp?.valorUtm ?? null,
                                                    tgrValorUtmMesPago: tgrProp?.valorUtmMesPago ?? null,
                                                    tgrTotalPagadoClp: tgrProp?.totalPagadoClp ?? null,
                                                    tgrSancionArt149Clp: tgrProp?.sancionArt149Clp ?? null,
                                                    tgrLatePaymentWithSurcharge:
                                                        tgrProp?.latePaymentWithSurcharge ?? null,
                                                }
                                          : {}),
                                      exploitationTitleType:
                                          tenureProp?.exploitationTitleType ||
                                          (ownershipMatch?.requiresThirdPartyDocument ? 'LEASE' : 'OWNED'),
                                      thirdPartyContract:
                                          extraction.mode === 'HYBRID_THIRD_PARTY_CONTRACT' && tenureProp
                                              ? {
                                                    contractType: tenureProp.exploitationTitleType || 'LEASE',
                                                    grantorName: tenureProp.thirdPartyGrantorName || '',
                                                    grantorTaxId: tenureProp.thirdPartyGrantorTaxId || '',
                                                    startDate: tenureProp.thirdPartyStartDate || null,
                                                    endDate: tenureProp.thirdPartyEndDate ?? null,
                                                    isIndefinite: Boolean(tenureProp.isIndefinite),
                                                    hipotecasInscribed: Boolean(tenureProp.hipotecasInscribed),
                                                }
                                              : null,
                                  },
                              },
                          ]
                        : [];

                const preliminaryEval = isClarificationPreview
                    ? {
                          alerts: [],
                          resolvedAlertIds: [],
                          alertsSummary: MiningComplianceAlertsEngine.buildAlertsSummaryFromList(
                              [],
                              Date.now(),
                              previewProjectData.regulatoryStage
                          ),
                          effectiveLegalExpiryDate: null,
                      }
                    : evaluateProjectComplianceAlerts({
                          projectId: 'preview',
                          tenantId: ctx.tenantId,
                          projectData: previewProjectData,
                          tenures: previewTenures,
                          accountTaxId: ctx.accountData.taxId || ctx.accountData.rut || null,
                      });

                const filteredPreliminaryAlerts = isClarificationPreview
                    ? []
                    : preliminaryEval.alerts.filter((al) => {
                          const code = String(al.ruleCode || '').trim().toUpperCase();
                          if (code === 'CDV_MISSING') return isCdvPreview;
                          if (
                              code === 'TGR_PATENT_MISSING' ||
                              code === 'TGR_CERTIFICADO_MISSING' ||
                              code === 'TGR_CERTIFICADO_VIGENTE_PENDING' ||
                              code === 'ROL_NACIONAL_MINERO_MISSING'
                          ) {
                              return isTgrPreview;
                          }
                          if (code === 'INSTRUMENT_MISSING') return isInstrumentPreview;
                          if (code === 'THIRD_PARTY_TITLE_MISSING') {
                              return isCdvPreview && !isThirdPartyPreview;
                          }
                          if (code.endsWith('_MISSING')) {
                              return false;
                          }
                          return true;
                      });

                const filteredPreliminarySummary = MiningComplianceAlertsEngine.buildAlertsSummaryFromList(
                    filteredPreliminaryAlerts,
                    preliminaryEval.alertsSummary.evaluatedAtMs,
                    previewProjectData.regulatoryStage
                );

                return res.status(200).json({
                    success: true,
                    extraction,
                    ...(isTgrPreview && tgrProp ? { tgrPatent: tgrProp } : {}),
                    ...(clarificationProposal ? { clarificationProposal } : {}),
                    ownershipMatch,
                    extractedMedia: extraction.extractedMedia || [],
                    preliminaryAlerts: filteredPreliminaryAlerts,
                    preliminaryAlertsSummary: filteredPreliminarySummary,
                });
            } catch (err: any) {
                return sendSafePdfExtractionError(res, 'extract-preview', err);
            }
        }
    );
}
