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

export interface BuildExtractPreviewResponseParams {
    extraction: Record<string, any>;
    tenantId: string;
    accountData: Record<string, any> | null | undefined;
    kycData?: Record<string, any> | null;
    casSha256: string;
    originalFilename?: string | null;
    documentKind?: string | null;
    hintCategory?: string | null;
    slotHint?: string | null;
    projectNameDraft?: string | null;
}

export interface ExtractPreviewResponsePayload {
    success: true;
    extraction: Record<string, any>;
    tgrPatent?: Record<string, any>;
    clarificationProposal?: {
        documentTitle: string;
        extractedSummary: string;
        verifiedEffectiveExpiryDate: string | null;
        verifiedGrantorOrHolderName: string | null;
        rolNacionalMinero?: string;
        surfaceHa?: number;
        suggestedResolutionStatus: ClarificationResolutionStatus;
    };
    ownershipMatch: OwnershipMatchResult | null;
    extractedMedia: unknown[];
    preliminaryAlerts: ReturnType<typeof evaluateProjectComplianceAlerts>['alerts'];
    preliminaryAlertsSummary: ReturnType<typeof MiningComplianceAlertsEngine.buildAlertsSummaryFromList>;
}

export function shouldLoadAccountKycForPreview(params: {
    extraction: Record<string, any>;
    documentKind?: string | null;
    hintCategory?: string | null;
}): boolean {
    const rawHintUpper = String(params.hintCategory || '').trim().toUpperCase();
    const isClarificationPreview =
        params.documentKind === 'ACLARACION_DOCUMENTAL' ||
        rawHintUpper === 'ACLARACION_DOCUMENTAL' ||
        params.extraction?.mode === 'CLARIFICATION_DOCUMENT';
    if (isClarificationPreview) return false;
    const isCdvPreview =
        params.documentKind === 'CDV' ||
        rawHintUpper === 'CDV' ||
        params.extraction?.documentCategory === 'CDV';
    const tenureProp = params.extraction?.structuredProposal?.tenure;
    return Boolean(
        isCdvPreview ||
            tenureProp?.registeredOwnerName ||
            tenureProp?.registeredOwnerTaxId
    );
}

/**
 * Constructor puro compartido para respuestas de pre-extracción (`POST /projects/documents/extract-preview`
 * síncrono y `GET /projects/documents/extract-preview/jobs/:jobId` asíncrono completado).
 * Garantiza paridad total (`ownershipMatch`, `preliminaryAlerts`, `preliminaryAlertsSummary`,
 * `extractedMedia`, `tgrPatent` y `clarificationProposal`) para PDFs > 5 MB o > 12 páginas.
 */
export function buildExtractPreviewResponsePayload(
    params: BuildExtractPreviewResponseParams
): ExtractPreviewResponsePayload {
    const { extraction, tenantId, accountData, kycData, casSha256 } = params;
    const rawHintUpper = String(params.hintCategory || '').trim().toUpperCase();
    const tenureProp = extraction.structuredProposal?.tenure;
    const tgrProp = extraction.structuredProposal?.tgrPatent;

    const isClarificationPreview =
        params.documentKind === 'ACLARACION_DOCUMENTAL' ||
        rawHintUpper === 'ACLARACION_DOCUMENTAL' ||
        extraction.mode === 'CLARIFICATION_DOCUMENT';
    const isTgrPreview =
        !isClarificationPreview &&
        (params.documentKind === 'PATENTE_TGR' ||
            rawHintUpper === 'PATENTE_TGR' ||
            extraction.documentCategory === 'PATENTE_TGR' ||
            Boolean(tgrProp));
    const isCdvPreview =
        !isClarificationPreview &&
        (params.documentKind === 'CDV' ||
            rawHintUpper === 'CDV' ||
            extraction.documentCategory === 'CDV');
    const isThirdPartyPreview =
        !isClarificationPreview &&
        (params.documentKind === 'CONTRATO_TERCERO' ||
            rawHintUpper === 'CONTRATO_TERCERO' ||
            rawHintUpper === 'TITULO_TERCERO' ||
            extraction.mode === 'HYBRID_THIRD_PARTY_CONTRACT' ||
            extraction.documentCategory === 'CONTRATO_TERCERO');
    const isInstrumentPreview =
        !isClarificationPreview &&
        (params.documentKind === 'PEC' ||
            params.documentKind === 'DECLARACION_MINERA' ||
            params.slotHint === 'P4_INSTRUMENT' ||
            rawHintUpper === 'RES_SERNAGEOMIN_PM' ||
            rawHintUpper === 'RES_SERNAGEOMIN_DM' ||
            extraction.mode === 'HYBRID_SERNAGEOMIN_INSTRUMENT');

    // Auto-cruce de titularidad si es CDV o entrega datos de titular registral
    let ownershipMatch: OwnershipMatchResult | null = null;
    if (
        !isClarificationPreview &&
        (isCdvPreview ||
            tenureProp?.registeredOwnerName ||
            tenureProp?.registeredOwnerTaxId)
    ) {
        ownershipMatch = resolveTenureOwnershipMatch(accountData, kycData ?? null, {
            registeredOwnerName: tenureProp?.registeredOwnerName,
            registeredOwnerTaxId: tenureProp?.registeredOwnerTaxId,
        });
    }

    // Evaluar alertas preliminares puras (cero escritura en Firestore)
    const previewProjectData: Record<string, any> = {
        projectName:
            params.projectNameDraft ||
            tenureProp?.concessionName ||
            tgrProp?.concessionName ||
            'Borrador Faena',
        regulatoryStage:
            extraction.structuredProposal?.sernageomin?.regulatoryStage ||
            (extraction.instrumentDigest?.instrumentCategory === 'PEC'
                ? 'PROYECTO_MINERO_PEQUENA'
                : extraction.instrumentDigest?.instrumentCategory === 'DECLARACION_MINERA'
                ? 'DECLARACION_MINERA'
                : params.documentKind === 'DECLARACION_MINERA'
                ? 'DECLARACION_MINERA'
                : params.documentKind === 'PEC'
                ? 'PROYECTO_MINERO_PEQUENA'
                : 'DESIGN_NO_EXPLOITATION'),
        operationalStatus: 'ACTIVE',
        sernageomin: extraction.structuredProposal?.sernageomin || {},
        instrumentDigest: extraction.instrumentDigest || null,
    };

    let clarificationProposal: ExtractPreviewResponsePayload['clarificationProposal'];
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
                params.originalFilename ||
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
    const explicitSlotUpper = String(params.slotHint || '').trim().toUpperCase();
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
                          ...(isCdvPreview ? { cdvCasSha256: casSha256 } : {}),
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
                                        tgrReceiptCasSha256: casSha256,
                                        tgrReceiptFilename: params.originalFilename || null,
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
                                        tgrPatentCasSha256: casSha256,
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
              tenantId,
              projectData: previewProjectData,
              tenures: previewTenures,
              accountTaxId: accountData?.taxId || accountData?.rut || null,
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

    const extractedMedia =
        Array.isArray(extraction.extractedMedia) && extraction.extractedMedia.length > 0
            ? extraction.extractedMedia
            : Array.isArray(extraction.instrumentDigest?.extractedMedia)
            ? extraction.instrumentDigest.extractedMedia
            : [];

    return {
        success: true,
        extraction,
        ...(isTgrPreview && tgrProp ? { tgrPatent: tgrProp } : {}),
        ...(clarificationProposal ? { clarificationProposal } : {}),
        ownershipMatch,
        extractedMedia,
        preliminaryAlerts: filteredPreliminaryAlerts,
        preliminaryAlertsSummary: filteredPreliminarySummary,
    };
}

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
                const job = await getPdfIngestionJob(jobId, {
                    tenantId: ctx.tenantId,
                    db,
                    includeSpilled: true,
                });
                if (!job) {
                    return res.status(404).json({
                        error: 'Trabajo de pre-extracción PDF no encontrado.',
                        code: 'PDF_JOB_NOT_FOUND',
                    });
                }

                let previewPayload: ExtractPreviewResponsePayload | null = null;
                if (
                    job.result &&
                    (job.status === 'COMPLETED' || job.status === 'PARTIAL_WITH_ERRORS')
                ) {
                    let kycData: Record<string, any> | null = null;
                    if (
                        shouldLoadAccountKycForPreview({
                            extraction: job.result,
                            documentKind: job.previewDocumentKind ?? null,
                            hintCategory: job.hintCategory ?? null,
                        })
                    ) {
                        const kycSnap = await db
                            .collection('accounts')
                            .doc(ctx.tenantId)
                            .collection('legal_private')
                            .doc('kyc')
                            .get()
                            .catch(() => null);
                        kycData = kycSnap?.exists ? kycSnap.data() || null : null;
                    }
                    previewPayload = buildExtractPreviewResponsePayload({
                        extraction: job.result,
                        tenantId: ctx.tenantId,
                        accountData: ctx.accountData,
                        kycData,
                        casSha256: job.casSha256,
                        originalFilename: job.originalFilename ?? null,
                        documentKind: job.previewDocumentKind ?? null,
                        hintCategory: job.hintCategory ?? null,
                        slotHint: job.slotHint ?? null,
                        projectNameDraft: job.previewProjectNameDraft ?? null,
                    });
                }

                return res.status(200).json({
                    ...(previewPayload
                        ? {
                              ...previewPayload,
                              result: previewPayload.extraction,
                          }
                        : job.result
                        ? { result: job.result, extraction: job.result }
                        : {}),
                    success: true,
                    jobId: job.jobId,
                    ...(job.projectId ? { projectId: job.projectId } : {}),
                    status: job.status,
                    pagesTotal: job.pagesTotal,
                    pagesDigested: job.pagesDigested,
                    pagesFailed: job.pagesFailed,
                    failedWindowRanges: job.failedWindowRanges || [],
                    truncatedCollections: job.truncatedCollections || [],
                    ...(job.resultSpilledToSubcollections
                        ? { resultSpilledToSubcollections: job.resultSpilledToSubcollections }
                        : {}),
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
                        accountTaxId: ctx.accountData.taxId || ctx.accountData.rut || null,
                        casSha256: payload.casSha256,
                        rawInputSha256: registryEntry.rawInputSha256 ?? null,
                        storagePath: registryEntry.storagePath,
                        downloadUrl: registryEntry.downloadUrl,
                        originalFilename: payload.originalFilename || registryEntry.originalFilename,
                        originalBytes: payload.originalBytes ?? registryEntry.originalBytes,
                        optimizedBytes: payload.optimizedBytes ?? registryEntry.optimizedBytes,
                        savingsPct: payload.savingsPct ?? registryEntry.savingsPct ?? 0,
                        accessTier: resolvedAccessTier,
                        hintCategory: resolvedHint,
                        slotHint: payload.slotHint ?? undefined,
                        previewDocumentKind: payload.documentKind ?? null,
                        previewProjectNameDraft: payload.projectNameDraft ?? null,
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
                        includeSpilled: false,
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

                let kycData: Record<string, any> | null = null;
                if (
                    shouldLoadAccountKycForPreview({
                        extraction,
                        documentKind: payload.documentKind ?? null,
                        hintCategory: payload.hintCategory ?? null,
                    })
                ) {
                    const kycSnap = await db
                        .collection('accounts')
                        .doc(ctx.tenantId)
                        .collection('legal_private')
                        .doc('kyc')
                        .get()
                        .catch(() => null);
                    kycData = kycSnap?.exists ? kycSnap.data() || null : null;
                }

                const previewPayload = buildExtractPreviewResponsePayload({
                    extraction,
                    tenantId: ctx.tenantId,
                    accountData: ctx.accountData,
                    kycData,
                    casSha256: payload.casSha256,
                    originalFilename: payload.originalFilename || registryEntry.originalFilename || null,
                    documentKind: payload.documentKind ?? null,
                    hintCategory: payload.hintCategory ?? null,
                    slotHint: payload.slotHint ?? null,
                    projectNameDraft: payload.projectNameDraft ?? null,
                });

                return res.status(200).json(previewPayload);
            } catch (err: any) {
                return sendSafePdfExtractionError(res, 'extract-preview', err);
            }
        }
    );
}
