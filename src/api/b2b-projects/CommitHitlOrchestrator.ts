import crypto from 'crypto';
import type { Response } from 'express';
import { z } from 'zod';
import { db } from '../../config/firebase';
import {
    CommitHitlDocumentPayloadSchema,
    computeEffectiveLegalExpiryDate,
    DynamicContractDigestSchema,
    EnamiPadronStatusSchema,
    ExtractedProjectMediaSchema,
    InstrumentDigestSchema,
    MiningDocumentCategorySchema,
    RegulatoryStageSchema,
    SernageominMetadataSchema,
    ThirdPartyContractTypeSchema,
    type EnamiPadronDocumentCategory,
    type ExtractedProjectMedia,
    type InstrumentDigest,
    type MiningDocumentCategory,
    type MiningTenure,
} from '../../contracts/mining-projects.contracts';
import { AuditLedger } from '../../core/audit-ledger';
import { CasStorageService } from '../../core/media/CasStorageService';
import { deriveInstrumentExpiryDate } from '../../core/mining/ChileanLegalDateParser';
import { MiningComplianceAlertsEngine } from '../../core/mining/MiningComplianceAlertsEngine';
import { ProjectConsolidationEngine } from '../../core/mining/ProjectConsolidationEngine';
import { StepUpOtpService } from '../../core/security/StepUpOtpService';
import { extractClientIp } from '../../middleware/rateLimiter';
import {
    applyCommitHitlCdv,
    applyCommitHitlTgrPatent,
    applyCommitHitlThirdPartyContract,
} from './commit-hitl-steps';
import {
    ENAMI_DOC_CATEGORIES,
    LOCATION_HINT_DOC_CATEGORIES,
    mergeEnamiPadronStatus,
    OFFTAKE_DOC_CATEGORIES,
    resolveExactGeoFixFromLocationHints,
    sanitizePayloadForOperations,
    segregateOfftakeFacts,
} from './offtake-geo-helpers';
import {
    buildPassiveModuleSnapshot,
    computeCanonicalRequestStepUpHash,
    type B2BScopedRequest,
} from './project-context';
import {
    buildInstrumentSummaryFromProject,
    buildOwnershipSummaryFromTenure,
    buildPillarExtractionFirestoreDoc,
    enrichProjectListRecord,
    extractPositivePageCount,
    inferIncomingTgrSubtype,
    normalizeFieldProvenanceMap,
    normalizeIsoDateOnly,
    resolveCanonicalPillarForExtraction,
    selectEligibleCoverMediaUrl,
} from './project-helpers';

const CommitHitlRoutePayloadSchema = CommitHitlDocumentPayloadSchema.extend({
    documentCategory: z.union([
        MiningDocumentCategorySchema,
        z.literal('ACLARACION_DOCUMENTAL'),
    ]),
});

/**
 * Orquestador de `POST /api/b2b/projects/:projectId/documents/commit-hitl`.
 * Pre-valida contratos y reglas legales antes de consumir Step-Up OTP, persiste `legal_documents`,
 * `commercial_offtake_digests`, `legal_private`, `mining_tenures`, `pillar_extractions`,
 * `compliance_alerts`, consolida P1..P7 -> P8 y registra auditoría en `AuditLedger`.
 */
export async function executeCommitHitl(req: B2BScopedRequest, res: Response): Promise<any> {
    try {
        const ctx = req.b2bContext!;
        const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
        const projectId = String(req.params.projectId || '').trim();
        const parsed = CommitHitlRoutePayloadSchema.safeParse(rawBody);
        if (!parsed.success) {
            return res.status(400).json({
                error: 'Payload de confirmación documental inválido.',
                details: parsed.error.format(),
            });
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

        const payload = parsed.data;
        const patchObj =
            payload.approvedStructuredPatch &&
            typeof payload.approvedStructuredPatch === 'object' &&
            !Array.isArray(payload.approvedStructuredPatch)
                ? (payload.approvedStructuredPatch as Record<string, any>)
                : {};

        let validatedSernageominPatch: Record<string, any> | null = null;
        let validatedEnamiPatch: Record<string, any> | null = null;
        let validatedNextRegulatoryStage: string | null = null;
        let validatedInstrumentDigest: InstrumentDigest | null = null;

        if (payload.approvedStructuredPatch && typeof payload.approvedStructuredPatch === 'object') {
            if (patchObj.regulatoryStage !== undefined) {
                const stageParsed = RegulatoryStageSchema.safeParse(patchObj.regulatoryStage);
                if (!stageParsed.success) {
                    return res.status(400).json({
                        error: 'approvedStructuredPatch.regulatoryStage inválido.',
                        details: stageParsed.error.format(),
                    });
                }
                validatedNextRegulatoryStage = stageParsed.data;
            }
            if (patchObj.sernageomin !== undefined) {
                if (!patchObj.sernageomin || typeof patchObj.sernageomin !== 'object' || Array.isArray(patchObj.sernageomin)) {
                    return res.status(400).json({ error: 'approvedStructuredPatch.sernageomin debe ser un objeto válido.' });
                }
                const rawSernObj = patchObj.sernageomin as Record<string, unknown>;
                if (rawSernObj.regulatoryStage !== undefined) {
                    const stageParsed = RegulatoryStageSchema.safeParse(rawSernObj.regulatoryStage);
                    if (!stageParsed.success) {
                        return res.status(400).json({
                            error: 'approvedStructuredPatch.sernageomin.regulatoryStage inválido.',
                            details: stageParsed.error.format(),
                        });
                    }
                    validatedNextRegulatoryStage = stageParsed.data;
                }
                const sernParsed = SernageominMetadataSchema.partial().safeParse(rawSernObj);
                if (!sernParsed.success) {
                    return res.status(400).json({
                        error: 'approvedStructuredPatch.sernageomin inválido.',
                        details: sernParsed.error.format(),
                    });
                }
                validatedSernageominPatch = sernParsed.data;
            }
            if (patchObj.enamiPadron !== undefined) {
                if (!patchObj.enamiPadron || typeof patchObj.enamiPadron !== 'object' || Array.isArray(patchObj.enamiPadron)) {
                    return res.status(400).json({ error: 'approvedStructuredPatch.enamiPadron debe ser un objeto válido.' });
                }
                const enamiParsed = EnamiPadronStatusSchema.partial().safeParse(patchObj.enamiPadron);
                if (!enamiParsed.success) {
                    return res.status(400).json({
                        error: 'approvedStructuredPatch.enamiPadron inválido.',
                        details: enamiParsed.error.format(),
                    });
                }
                validatedEnamiPatch = enamiParsed.data;
            }
            if (patchObj.instrumentDigest !== undefined && patchObj.instrumentDigest !== null) {
                const digParsed = InstrumentDigestSchema.safeParse(patchObj.instrumentDigest);
                if (!digParsed.success) {
                    return res.status(400).json({
                        error: 'approvedStructuredPatch.instrumentDigest inválido.',
                        details: digParsed.error.format(),
                    });
                }
                validatedInstrumentDigest = digParsed.data;
            }

            if (validatedNextRegulatoryStage && validatedNextRegulatoryStage !== 'DESIGN_NO_EXPLOITATION') {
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
        }

        let preloadedMatchedTenure: { id: string; data: Record<string, any> } | null = null;
        if (
            payload.documentCategory === 'PATENTE_TGR' ||
            payload.documentCategory === 'CDV' ||
            payload.documentCategory === 'CONTRATO_TERCERO'
        ) {
            const tenuresSnap = await projectRef.collection('mining_tenures').limit(50).get();
            const requestedTenureId = typeof patchObj.tenureId === 'string' ? patchObj.tenureId.trim() : '';
            const matchedDoc = requestedTenureId
                ? tenuresSnap.docs.find((d) => d.id === requestedTenureId)
                : tenuresSnap.docs[0];
            if (matchedDoc) {
                preloadedMatchedTenure = { id: matchedDoc.id, data: matchedDoc.data() || {} };
            }
        }

        if (payload.documentCategory === 'CONTRATO_TERCERO' || patchObj.thirdPartyContract) {
            const tpPrePatch = (
                patchObj.thirdPartyContract && typeof patchObj.thirdPartyContract === 'object'
                    ? patchObj.thirdPartyContract
                    : patchObj.tenure && typeof patchObj.tenure === 'object'
                    ? patchObj.tenure
                    : patchObj
            ) as Record<string, any>;
            const existingTp = preloadedMatchedTenure?.data?.thirdPartyContract || {};
            const preRawType =
                tpPrePatch.contractType ||
                tpPrePatch.exploitationTitleType ||
                existingTp.contractType ||
                (preloadedMatchedTenure?.data?.exploitationTitleType &&
                preloadedMatchedTenure.data.exploitationTitleType !== 'OWNED'
                    ? preloadedMatchedTenure.data.exploitationTitleType
                    : undefined);
            if (tpPrePatch.contractType !== undefined || tpPrePatch.exploitationTitleType !== undefined) {
                const tpTypeCheck = ThirdPartyContractTypeSchema.safeParse(preRawType);
                if (!tpTypeCheck.success) {
                    return res.status(400).json({
                        error: 'Tipo de título de explotación por terceros inválido.',
                        details: tpTypeCheck.error.format(),
                    });
                }
            }
            const preResolvedType = ThirdPartyContractTypeSchema.safeParse(preRawType).success
                ? ThirdPartyContractTypeSchema.parse(preRawType)
                : 'OTHER_NOTARIZED_TITLE';
            const preHipotecasInscribed = Boolean(
                tpPrePatch.hipotecasInscribed ?? existingTp.hipotecasInscribed ?? false
            );
            if (preResolvedType === 'PURCHASE_OPTION_ART169' && !preHipotecasInscribed) {
                return res.status(400).json({
                    error: 'Opción de Compra Art. 169 del Código de Minería requiere inscripción en Registro de Hipotecas y Gravámenes.',
                    code: 'ART169_HIPOTECAS_REQUIRED',
                });
            }
        }

        const isEnamiCategory =
            payload.documentCategory !== 'ACLARACION_DOCUMENTAL' &&
            ENAMI_DOC_CATEGORIES.has(payload.documentCategory as MiningDocumentCategory);
        const isOfftakeCategory =
            payload.documentCategory !== 'ACLARACION_DOCUMENTAL' &&
            OFFTAKE_DOC_CATEGORIES.has(payload.documentCategory as MiningDocumentCategory);

        const rawClarificationBlock =
            rawBody.clarificationDocument &&
            typeof rawBody.clarificationDocument === 'object' &&
            !Array.isArray(rawBody.clarificationDocument)
                ? (rawBody.clarificationDocument as Record<string, any>)
                : patchObj.clarificationDocument &&
                  typeof patchObj.clarificationDocument === 'object' &&
                  !Array.isArray(patchObj.clarificationDocument)
                ? (patchObj.clarificationDocument as Record<string, any>)
                : null;

        const isClarificationDocument =
            payload.documentCategory === 'ACLARACION_DOCUMENTAL' ||
            String(payload.slotHint || '').trim().toUpperCase() === 'ACLARACION_DOCUMENTAL' ||
            String(patchObj.documentCategoryAlias || '').trim().toUpperCase() === 'ACLARACION_DOCUMENTAL' ||
            Boolean(
                rawBody.linkedFindingId ||
                    patchObj.linkedFindingId ||
                    rawBody.findingId ||
                    patchObj.findingId ||
                    rawBody.linkedAlertCode ||
                    patchObj.linkedAlertCode ||
                    rawBody.linkedAlertId ||
                    patchObj.linkedAlertId ||
                    rawClarificationBlock
            );

        const rawApprovedFacts = (payload.approvedFacts || payload.digest?.criticalFacts || []).filter(
            (f) => f.hitlApproved !== false
        );
        const rawApprovedDeadlines = (
            payload.approvedDeadlines ||
            payload.digest?.extractedDeadlines ||
            []
        ).filter((d) => d.hitlApproved !== false);

        const rawExtraPrivateFacts: unknown[] = [
            ...(Array.isArray(rawBody.privateEconomicFacts) ? rawBody.privateEconomicFacts : []),
            ...(Array.isArray(rawBody.digest?.privateEconomicFacts) ? rawBody.digest.privateEconomicFacts : []),
            ...(Array.isArray(patchObj.privateEconomicFacts) ? patchObj.privateEconomicFacts : []),
            ...(Array.isArray(patchObj.thirdPartyContract?.privateEconomicFacts)
                ? patchObj.thirdPartyContract.privateEconomicFacts
                : []),
        ];

        const { operationalCriticalFacts, privateEconomicFacts } = segregateOfftakeFacts(
            rawApprovedFacts.map((f) => ({
                ...f,
                value: f.editedValue?.trim() ? f.editedValue.trim() : f.value,
                hitlApproved: true,
            })),
            rawExtraPrivateFacts
        );

        let preValidatedDigestInput: Record<string, any> | null = null;
        if (!isClarificationDocument && (payload.digest || isEnamiCategory || isOfftakeCategory)) {
            const candidateDigestId =
                payload.digest?.digestId || `dig_${crypto.randomBytes(6).toString('hex')}`;
            const digestPreCheck = DynamicContractDigestSchema.safeParse({
                ...(payload.digest || {}),
                digestId: candidateDigestId,
                projectId,
                tenantId: resourceTenantId,
                documentCategory: payload.documentCategory,
                buyerEntityName:
                    payload.digest?.buyerEntityName || (isEnamiCategory ? 'ENAMI' : 'Poder de Compra'),
                modality: payload.digest?.modality || payload.documentCategory,
                criticalFacts: operationalCriticalFacts,
                extractedDeadlines: rawApprovedDeadlines.map((d) => ({ ...d, hitlApproved: true })),
                crossCheckFlags: payload.digest?.crossCheckFlags || [],
                casSha256: payload.casSha256,
                originalFilename: payload.originalFilename || payload.digest?.originalFilename,
                originalBytes: payload.originalBytes,
                optimizedBytes: payload.optimizedBytes,
                savingsPct: payload.savingsPct,
                accessTier: 'CONTRACTUAL_PRIVATE',
                hitlConfirmed: true,
            });
            if (!digestPreCheck.success) {
                return res.status(400).json({
                    error: 'Estructura de digest comercial inválida.',
                    details: digestPreCheck.error.format(),
                });
            }
            preValidatedDigestInput = digestPreCheck.data;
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
            actionType: 'DOCUMENT_COMMIT_HITL',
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
        const nowMs = Date.now();
        const docId = `ldoc_${crypto.randomBytes(6).toString('hex')}`;
        const batch = db.batch();

        const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(payload.casSha256, {
            scope: 'TENANT_PRIVATE',
            tenantId: resourceTenantId,
        }).catch(() => null);
        const casDownloadUrl =
            (typeof patchObj.downloadUrl === 'string' && patchObj.downloadUrl.trim()
                ? patchObj.downloadUrl.trim()
                : null) ||
            registryEntry?.downloadUrl ||
            null;

        const approvedFacts = operationalCriticalFacts;
        const approvedDeadlines = rawApprovedDeadlines;

        const hitlTgrPatch =
            payload.documentCategory === 'PATENTE_TGR'
                ? ((patchObj.tgrPatent && typeof patchObj.tgrPatent === 'object'
                      ? patchObj.tgrPatent
                      : patchObj) as Record<string, any>)
                : null;
        const hitlSlotUpper = String(payload.slotHint || '').trim().toUpperCase();
        const hitlTgrSubtype = hitlTgrPatch
            ? hitlSlotUpper === 'COMPROBANTE_TRANSACCION' || hitlSlotUpper === 'P2_TGR_RECEIPT'
                ? 'COMPROBANTE_TRANSACCION'
                : hitlSlotUpper === 'CERTIFICADO_PAGO' || hitlSlotUpper === 'P2_TGR_CERT'
                ? 'CERTIFICADO_PAGO'
                : inferIncomingTgrSubtype(hitlTgrPatch, patchObj.documentSubtype)
            : undefined;

        const hitlPageCount = extractPositivePageCount(rawBody) ?? extractPositivePageCount(patchObj);

        const effectiveLegalDocCategory = isClarificationDocument
            ? 'ACLARACION_DOCUMENTAL'
            : payload.documentCategory;
        const effectiveSlotHint = isClarificationDocument
            ? payload.slotHint && String(payload.slotHint).trim().toUpperCase() === 'ACLARACION_DOCUMENTAL'
                ? 'ACLARACION_DOCUMENTAL'
                : 'ACLARACION_DOCUMENTAL'
            : payload.slotHint ?? null;

        const hitlResolvedPillar = resolveCanonicalPillarForExtraction({
            documentCategory: effectiveLegalDocCategory,
            slotHint: effectiveSlotHint,
            documentSubtype: hitlTgrSubtype ?? null,
        });
        const canonicalExtractionId = `pext_${hitlResolvedPillar.toLowerCase()}_${payload.casSha256.toLowerCase().slice(0, 16)}`;
        const priorExtractionSnap = await projectRef
            .collection('pillar_extractions')
            .doc(canonicalExtractionId)
            .get()
            .catch(() => null);
        const priorExtractionData = priorExtractionSnap?.exists
            ? (priorExtractionSnap.data() as Record<string, any>)
            : null;

        const priorClarBlock =
            priorExtractionData?.clarificationDocument &&
            typeof priorExtractionData.clarificationDocument === 'object'
                ? (priorExtractionData.clarificationDocument as Record<string, any>)
                : null;

        const resolvedLinkedFindingId = isClarificationDocument
            ? String(
                  rawBody.linkedFindingId ??
                      patchObj.linkedFindingId ??
                      rawBody.findingId ??
                      patchObj.findingId ??
                      rawClarificationBlock?.findingId ??
                      rawClarificationBlock?.linkedFindingId ??
                      ''
              ).trim() || null
            : null;
        const resolvedLinkedAlertCode = isClarificationDocument
            ? String(
                  rawBody.linkedAlertCode ??
                      patchObj.linkedAlertCode ??
                      rawClarificationBlock?.linkedAlertCode ??
                      ''
              ).trim() || null
            : null;
        const resolvedLinkedAlertId = isClarificationDocument
            ? String(
                  rawBody.linkedAlertId ??
                      patchObj.linkedAlertId ??
                      rawClarificationBlock?.linkedAlertId ??
                      ''
              ).trim() || null
            : null;

        const resolvedClarDocTitle = isClarificationDocument
            ? String(
                  rawClarificationBlock?.documentTitle ??
                      patchObj.documentTitle ??
                      rawBody.documentTitle ??
                      priorClarBlock?.documentTitle ??
                      payload.originalFilename ??
                      'Documento Aclaratorio'
              ).trim()
            : null;
        const resolvedClarSummary = isClarificationDocument
            ? String(
                  rawClarificationBlock?.extractedSummary ??
                      rawClarificationBlock?.executiveSummary ??
                      patchObj.extractedSummary ??
                      patchObj.executiveSummary ??
                      rawBody.executiveSummary ??
                      priorClarBlock?.executiveSummary ??
                      priorExtractionData?.executiveSummary ??
                      ''
              ).trim() || null
            : null;
        const resolvedClarVerifiedExpiry = isClarificationDocument
            ? normalizeIsoDateOnly(
                  rawClarificationBlock?.verifiedEffectiveExpiryDate ??
                      patchObj.verifiedEffectiveExpiryDate ??
                      rawBody.verifiedEffectiveExpiryDate ??
                      priorClarBlock?.verifiedEffectiveExpiryDate
              ) ?? null
            : null;
        const resolvedClarVerifiedHolder = isClarificationDocument
            ? String(
                  rawClarificationBlock?.verifiedGrantorOrHolderName ??
                      patchObj.verifiedGrantorOrHolderName ??
                      rawBody.verifiedGrantorOrHolderName ??
                      priorClarBlock?.verifiedGrantorOrHolderName ??
                      ''
              ).trim() || null
            : null;
        const resolvedClarRol = isClarificationDocument
            ? String(
                  rawClarificationBlock?.rolNacionalMinero ??
                      patchObj.rolNacionalMinero ??
                      rawBody.rolNacionalMinero ??
                      priorClarBlock?.rolNacionalMinero ??
                      ''
              ).trim() || null
            : null;
        const rawClarSurface = isClarificationDocument
            ? rawClarificationBlock?.surfaceHa ??
              patchObj.surfaceHa ??
              rawBody.surfaceHa ??
              priorClarBlock?.surfaceHa
            : null;
        const resolvedClarSurface =
            typeof rawClarSurface === 'number' && Number.isFinite(rawClarSurface) && rawClarSurface > 0
                ? rawClarSurface
                : null;
        const rawClarResolutionStatus = isClarificationDocument
            ? String(
                  rawClarificationBlock?.resolutionStatus ??
                      patchObj.resolutionStatus ??
                      rawBody.resolutionStatus ??
                      ''
              )
                  .trim()
                  .toUpperCase()
            : '';
        const resolvedClarResolutionStatus: 'RESOLVED_BY_DOC' | 'ATTACHED_PENDING_REVIEW' =
            rawClarResolutionStatus === 'RESOLVED_BY_DOC'
                ? 'RESOLVED_BY_DOC'
                : rawClarResolutionStatus === 'ATTACHED_PENDING_REVIEW'
                ? 'ATTACHED_PENDING_REVIEW'
                : resolvedClarVerifiedExpiry ||
                  resolvedClarVerifiedHolder ||
                  resolvedClarRol ||
                  resolvedClarSurface !== null
                ? 'RESOLVED_BY_DOC'
                : 'ATTACHED_PENDING_REVIEW';

        const persistedClarificationDocument = isClarificationDocument
            ? {
                  clarificationId: String(rawClarificationBlock?.clarificationId || docId).trim(),
                  ...(resolvedLinkedFindingId
                      ? { findingId: resolvedLinkedFindingId, linkedFindingId: resolvedLinkedFindingId }
                      : {}),
                  ...(resolvedLinkedAlertCode ? { linkedAlertCode: resolvedLinkedAlertCode } : {}),
                  ...(resolvedLinkedAlertId ? { linkedAlertId: resolvedLinkedAlertId } : {}),
                  casSha256: payload.casSha256,
                  filename: payload.originalFilename || resolvedClarDocTitle || docId,
                  originalBytes: payload.originalBytes,
                  optimizedBytes: payload.optimizedBytes,
                  savingsPct: payload.savingsPct,
                  ...(resolvedClarDocTitle ? { documentTitle: resolvedClarDocTitle } : {}),
                  ...(resolvedClarSummary ? { extractedSummary: resolvedClarSummary } : {}),
                  ...(resolvedClarVerifiedExpiry !== null
                      ? { verifiedEffectiveExpiryDate: resolvedClarVerifiedExpiry }
                      : {}),
                  ...(resolvedClarVerifiedHolder !== null
                      ? { verifiedGrantorOrHolderName: resolvedClarVerifiedHolder }
                      : {}),
                  ...(resolvedClarRol !== null ? { rolNacionalMinero: resolvedClarRol } : {}),
                  ...(resolvedClarSurface !== null ? { surfaceHa: resolvedClarSurface } : {}),
                  resolutionStatus: resolvedClarResolutionStatus,
                  uploadedAtIso: nowIso,
              }
            : null;

        const legalDocRecord = {
            documentId: docId,
            projectId,
            tenantId: resourceTenantId,
            documentCategory: effectiveLegalDocCategory,
            ...(effectiveSlotHint ? { slotHint: effectiveSlotHint } : {}),
            ...(hitlTgrSubtype ? { documentSubtype: hitlTgrSubtype } : {}),
            ...(isClarificationDocument && persistedClarificationDocument
                ? {
                      clarificationId: persistedClarificationDocument.clarificationId,
                      ...(resolvedLinkedFindingId
                          ? {
                                findingId: resolvedLinkedFindingId,
                                linkedFindingId: resolvedLinkedFindingId,
                            }
                          : {}),
                      ...(resolvedLinkedAlertCode ? { linkedAlertCode: resolvedLinkedAlertCode } : {}),
                      ...(resolvedLinkedAlertId ? { linkedAlertId: resolvedLinkedAlertId } : {}),
                      ...(resolvedClarDocTitle ? { documentTitle: resolvedClarDocTitle } : {}),
                      ...(resolvedClarSummary ? { extractedSummary: resolvedClarSummary } : {}),
                      ...(resolvedClarVerifiedExpiry !== null
                          ? { verifiedEffectiveExpiryDate: resolvedClarVerifiedExpiry }
                          : {}),
                      ...(resolvedClarVerifiedHolder !== null
                          ? { verifiedGrantorOrHolderName: resolvedClarVerifiedHolder }
                          : {}),
                      ...(resolvedClarRol !== null ? { rolNacionalMinero: resolvedClarRol } : {}),
                      ...(resolvedClarSurface !== null ? { surfaceHa: resolvedClarSurface } : {}),
                      resolutionStatus: resolvedClarResolutionStatus,
                      clarificationDocument: persistedClarificationDocument,
                  }
                : {}),
            accessTier: payload.accessTier,
            casSha256: payload.casSha256,
            downloadUrl: casDownloadUrl,
            originalFilename: payload.originalFilename || '',
            originalBytes: payload.originalBytes,
            optimizedBytes: payload.optimizedBytes,
            savingsPct: payload.savingsPct,
            ...(hitlPageCount !== undefined ? { pageCount: hitlPageCount } : {}),
            extractedFacts: approvedFacts,
            extractedDeadlines: approvedDeadlines,
            hitlConfirmed: true,
            hitlConfirmedAt: nowIso,
            hitlConfirmedByUid: ctx.uid,
            stepUpChallengeId: stepUpRes.stepUpChallengeId,
            createdAt: nowIso,
            updatedAt: nowIso,
        };
        batch.set(projectRef.collection('legal_documents').doc(docId), legalDocRecord);

        let committedDigestId: string | null = null;
        if (preValidatedDigestInput) {
            const nextDigestId: string = String(
                preValidatedDigestInput.digestId ||
                    payload.digest?.digestId ||
                    `dig_${crypto.randomBytes(6).toString('hex')}`
            );
            committedDigestId = nextDigestId;

            const digestFinancialTerms = Array.isArray((preValidatedDigestInput as any).financialTerms)
                ? (preValidatedDigestInput as any).financialTerms
                : Array.isArray(rawBody.digest?.financialTerms)
                ? rawBody.digest.financialTerms
                : [];
            const privateDynamicSections = Array.isArray(
                (preValidatedDigestInput as any).dynamicSections
            )
                ? (preValidatedDigestInput as any).dynamicSections.filter(
                      (s: any) => s && typeof s === 'object' && s.isPrivateEconomic === true
                  )
                : [];
            const privateKeyClauses = Array.isArray((preValidatedDigestInput as any).keyClauses)
                ? (preValidatedDigestInput as any).keyClauses.filter(
                      (c: any) => c && typeof c === 'object' && c.isPrivateEconomic === true
                  )
                : [];
            const privateTables = Array.isArray((preValidatedDigestInput as any).tables)
                ? (preValidatedDigestInput as any).tables.filter(
                      (t: any) => t && typeof t === 'object' && t.isPrivateEconomic === true
                  )
                : [];
            const privatePenalties = Array.isArray((preValidatedDigestInput as any).penalties)
                ? (preValidatedDigestInput as any).penalties.filter(
                      (p: any) => p && typeof p === 'object' && p.isPrivateEconomic === true
                  )
                : [];

            // Purgar `financialTerms` y filas/hechos `isPrivateEconomic: true` antes de persistir en `commercial_offtake_digests`
            const sanitizedPublicDigest = sanitizePayloadForOperations({
                ...preValidatedDigestInput,
                digestId: nextDigestId,
                hitlConfirmedAt: nowIso,
                hitlConfirmedByUid: ctx.uid,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
                createdAt: payload.digest?.createdAt || nowIso,
                updatedAt: nowIso,
            });
            delete (sanitizedPublicDigest as any).financialTerms;
            const digestRecord = DynamicContractDigestSchema.parse(sanitizedPublicDigest);
            batch.set(
                projectRef.collection('commercial_offtake_digests').doc(nextDigestId),
                digestRecord
            );

            batch.set(projectRef.collection('legal_private').doc(nextDigestId), {
                recordId: nextDigestId,
                documentCategory: payload.documentCategory,
                buyerEntityName: digestRecord.buyerEntityName,
                casSha256: payload.casSha256,
                privateEconomicFacts,
                ...(digestFinancialTerms.length > 0 ? { financialTerms: digestFinancialTerms } : {}),
                ...(privateDynamicSections.length > 0
                    ? { privateDynamicSections }
                    : {}),
                ...(privateKeyClauses.length > 0 ? { privateKeyClauses } : {}),
                ...(privateTables.length > 0 ? { privateTables } : {}),
                ...(privatePenalties.length > 0 ? { privatePenalties } : {}),
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
                createdAt: nowIso,
                updatedAt: nowIso,
            });
        }

        let updatedTenureRecord: MiningTenure | null = null;
        let projectTenurePatch: Record<string, any> = {};

        if (
            payload.documentCategory === 'PATENTE_TGR' ||
            payload.documentCategory === 'CDV' ||
            payload.documentCategory === 'CONTRATO_TERCERO'
        ) {
            const requestedTenureId = typeof patchObj.tenureId === 'string' ? patchObj.tenureId.trim() : '';
            const targetTenureId =
                preloadedMatchedTenure?.id ||
                requestedTenureId ||
                `ten_${crypto.randomBytes(6).toString('hex')}`;
            const existingTenure: Record<string, any> = preloadedMatchedTenure?.data || {
                tenureId: targetTenureId,
                projectId,
                tenantId: resourceTenantId,
                conservadorMinas: '',
                registroTipo: null,
                fojas: '',
                vuelta: null,
                numero: '',
                anio: null,
                concessionName: '',
                cantidadPertenencias: null,
                concessionType: 'EXPLOITATION',
                commune: '',
                region: '',
                surfaceHa: null,
                rolNacionalMinero: '',
                crsDatum: 'SIRGAS-Chile',
                registeredOwnerName: '',
                registeredOwnerTaxId: '',
                cdvIssueDate: null,
                cdvFreshnessStatus: 'MISSING_DATE',
                tgrPatentPaidYears: [],
                tgrPatentReducedBenefit: false,
                exploitationTitleType: 'OWNED',
                thirdPartyContract: null,
                permitExpiryDate: projectData.sernageomin?.expiryDate ?? null,
                effectiveLegalExpiryDate: projectData.effectiveLegalExpiryDate ?? null,
                createdAt: nowIso,
            };

            const stepInput = {
                projectId,
                resourceTenantId,
                projectData,
                existingTenure,
                targetTenureId,
                patchObj,
                casSha256: payload.casSha256,
                casDownloadUrl,
                originalFilename: payload.originalFilename,
                originalBytes: payload.originalBytes,
                optimizedBytes: payload.optimizedBytes,
                savingsPct: payload.savingsPct,
                approvedFacts,
                approvedDeadlines,
                privateEconomicFacts,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
                nowIso,
                nowMs,
                batch,
                projectRef,
                ctx,
            };

            const stepRes =
                payload.documentCategory === 'PATENTE_TGR'
                    ? applyCommitHitlTgrPatent(stepInput)
                    : payload.documentCategory === 'CDV'
                    ? await applyCommitHitlCdv(stepInput)
                    : applyCommitHitlThirdPartyContract(stepInput);

            updatedTenureRecord = stepRes.updatedTenureRecord;
            projectTenurePatch = stepRes.projectTenurePatch;

            batch.set(
                projectRef.collection('mining_tenures').doc(targetTenureId),
                updatedTenureRecord,
                { merge: true }
            );
            const ownershipSummary = buildOwnershipSummaryFromTenure(updatedTenureRecord);
            if (ownershipSummary) {
                projectTenurePatch.ownershipSummary = ownershipSummary;
            }
            projectTenurePatch.updatedAt = nowIso;
        }

        const isSernageominCategory =
            payload.documentCategory === 'RES_SERNAGEOMIN_DM' ||
            payload.documentCategory === 'RES_SERNAGEOMIN_PM';

        const rawRootExtractedMedia: unknown[] = [
            ...(Array.isArray(rawBody.extractedMedia) ? rawBody.extractedMedia : []),
            ...(Array.isArray(patchObj.extractedMedia) ? patchObj.extractedMedia : []),
            ...(Array.isArray(validatedInstrumentDigest?.extractedMedia)
                ? validatedInstrumentDigest.extractedMedia
                : []),
            ...(Array.isArray(priorExtractionData?.extractedMedia)
                ? priorExtractionData.extractedMedia
                : []),
        ];
        const mergedExtractedMedia: ExtractedProjectMedia[] = [];
        const seenHitlMediaKeys = new Set<string>();
        for (const m of rawRootExtractedMedia) {
            const parsedM = ExtractedProjectMediaSchema.safeParse(m);
            if (!parsedM.success) continue;
            const k = `${parsedM.data.casSha256}_${parsedM.data.sourcePage}`;
            if (seenHitlMediaKeys.has(k)) continue;
            seenHitlMediaKeys.add(k);
            mergedExtractedMedia.push(parsedM.data);
        }

        if (validatedInstrumentDigest && mergedExtractedMedia.length > 0) {
            validatedInstrumentDigest = InstrumentDigestSchema.parse({
                ...validatedInstrumentDigest,
                extractedMedia: mergedExtractedMedia,
            });
        }

        const rawDocLocationHints =
            rawBody.locationHints ??
            patchObj.locationHints ??
            priorExtractionData?.locationHints ??
            (Array.isArray(validatedInstrumentDigest?.concessionVerticesUtm) &&
            validatedInstrumentDigest.concessionVerticesUtm.length > 0
                ? {
                      utmVertices: validatedInstrumentDigest.concessionVerticesUtm,
                      elevationM: validatedInstrumentDigest.elevationM ?? null,
                      region: projectData.region || undefined,
                      commune:
                          validatedInstrumentDigest.siteCommuneDeclared ||
                          projectData.commune ||
                          undefined,
                  }
                : null);

        const canBackfillGeoFromDoc =
            (projectData.geoFix === null ||
                projectData.geoFix === undefined ||
                String(projectData.locationPrecision || '').toUpperCase() === 'COMMUNE_CENTROID' ||
                String(projectData.locationPrecision || '').toUpperCase() === 'NONE') &&
            payload.documentCategory !== 'ACLARACION_DOCUMENTAL' &&
            LOCATION_HINT_DOC_CATEGORIES.has(payload.documentCategory as MiningDocumentCategory);
        const resolvedHintLocation = canBackfillGeoFromDoc
            ? resolveExactGeoFixFromLocationHints(rawDocLocationHints, projectData.region)
            : null;

        const shouldActivateDraft = rawBody.activateDraft === true || patchObj.activateDraft === true;

        const rawClosureResDate =
            normalizeIsoDateOnly(
                (validatedSernageominPatch as any)?.closurePlanResolutionDate ??
                    (patchObj.sernageomin as any)?.closurePlanResolutionDate ??
                    validatedInstrumentDigest?.closurePlanResolutionDate ??
                    (patchObj as any).closurePlanResolutionDate ??
                    rawBody.closurePlanResolutionDate
            ) ?? null;
        const rawClosureExpiryDate =
            normalizeIsoDateOnly(
                (validatedSernageominPatch as any)?.closurePlanExpiryDate ??
                    (patchObj.sernageomin as any)?.closurePlanExpiryDate ??
                    validatedInstrumentDigest?.closurePlanExpiryDate ??
                    (patchObj as any).closurePlanExpiryDate ??
                    rawBody.closurePlanExpiryDate
            ) ?? null;
        const rawClosureUsefulLifeRaw =
            (validatedSernageominPatch as any)?.closurePlanUsefulLifeYears ??
            (patchObj.sernageomin as any)?.closurePlanUsefulLifeYears ??
            validatedInstrumentDigest?.closurePlanUsefulLifeYears ??
            (patchObj as any).closurePlanUsefulLifeYears ??
            rawBody.closurePlanUsefulLifeYears;
        const rawClosureUsefulLife =
            typeof rawClosureUsefulLifeRaw === 'number' &&
            Number.isFinite(rawClosureUsefulLifeRaw) &&
            rawClosureUsefulLifeRaw > 0
                ? rawClosureUsefulLifeRaw
                : null;

        const hasClosurePatchFields = Boolean(
            rawClosureResDate || rawClosureExpiryDate || rawClosureUsefulLife !== null
        );

        if (
            validatedSernageominPatch ||
            validatedEnamiPatch ||
            isEnamiCategory ||
            validatedNextRegulatoryStage ||
            validatedInstrumentDigest ||
            isSernageominCategory ||
            resolvedHintLocation ||
            mergedExtractedMedia.length > 0 ||
            hasClosurePatchFields ||
            shouldActivateDraft ||
            Object.keys(projectTenurePatch).length > 0
        ) {
            const projectUpdate: Record<string, any> = {
                ...projectTenurePatch,
                ...(shouldActivateDraft ? { lifecycleState: 'ACTIVE' } : {}),
                updatedAt: nowIso,
            };
            let nextSernageomin = projectData.sernageomin || {};
            if (
                validatedSernageominPatch ||
                isSernageominCategory ||
                validatedInstrumentDigest ||
                hasClosurePatchFields
            ) {
                const sernMergedRaw: Record<string, any> = {
                    ...(projectData.sernageomin || {}),
                    ...(validatedSernageominPatch || {}),
                    ...(validatedInstrumentDigest?.resolutionNumber &&
                    !validatedSernageominPatch?.resolutionNumber
                        ? { resolutionNumber: validatedInstrumentDigest.resolutionNumber }
                        : {}),
                    ...(validatedInstrumentDigest?.resolutionDate &&
                    !validatedSernageominPatch?.resolutionDate
                        ? { resolutionDate: validatedInstrumentDigest.resolutionDate }
                        : {}),
                    ...(validatedInstrumentDigest?.expiryDate &&
                    !validatedSernageominPatch?.expiryDate
                        ? { expiryDate: validatedInstrumentDigest.expiryDate }
                        : {}),
                    ...(validatedInstrumentDigest?.authorizedMonthlyTpm !== undefined &&
                    validatedInstrumentDigest?.authorizedMonthlyTpm !== null &&
                    validatedSernageominPatch?.authorizedMonthlyTpm === undefined
                        ? { authorizedMonthlyTpm: validatedInstrumentDigest.authorizedMonthlyTpm }
                        : {}),
                    ...(validatedInstrumentDigest?.closurePlanResolution &&
                    !validatedSernageominPatch?.closurePlanResolution
                        ? { closurePlanResolution: validatedInstrumentDigest.closurePlanResolution }
                        : {}),
                    ...(rawClosureResDate ? { closurePlanResolutionDate: rawClosureResDate } : {}),
                    ...(rawClosureUsefulLife !== null
                        ? { closurePlanUsefulLifeYears: rawClosureUsefulLife }
                        : {}),
                    ...(rawClosureExpiryDate ? { closurePlanExpiryDate: rawClosureExpiryDate } : {}),
                    ...(validatedInstrumentDigest?.closurePlanType &&
                    (!validatedSernageominPatch?.closurePlanType ||
                        validatedSernageominPatch.closurePlanType === 'PENDING')
                        ? { closurePlanType: validatedInstrumentDigest.closurePlanType }
                        : {}),
                    ...(validatedInstrumentDigest?.rcaNumber && !validatedSernageominPatch?.rcaNumber
                        ? { rcaNumber: validatedInstrumentDigest.rcaNumber }
                        : {}),
                    ...(validatedInstrumentDigest?.art21NoticeDate &&
                    !validatedSernageominPatch?.art21NoticeDate
                        ? { art21NoticeDate: validatedInstrumentDigest.art21NoticeDate }
                        : {}),
                    ...(isSernageominCategory
                        ? {
                              resolutionCasSha256:
                                  validatedSernageominPatch?.resolutionCasSha256 || payload.casSha256,
                          }
                        : {}),
                };

                const incomingNotificationDate =
                    normalizeIsoDateOnly(
                        (rawBody.approvedStructuredPatch?.sernageomin as any)?.notificationDate ??
                            (rawBody.approvedStructuredPatch?.instrumentDigest as any)?.notificationDate ??
                            (validatedInstrumentDigest as any)?.notificationDate
                    ) ?? null;

                const derivedExpiry = deriveInstrumentExpiryDate({
                    explicitExpiryDate: sernMergedRaw.expiryDate,
                    resolutionDate: sernMergedRaw.resolutionDate,
                    notificationDate: incomingNotificationDate ?? sernMergedRaw.notificationDate ?? null,
                    usefulLifeYears:
                        validatedInstrumentDigest?.usefulLifeYears ??
                        (rawBody.approvedStructuredPatch?.sernageomin as any)?.usefulLifeYears ??
                        null,
                    rawText:
                        validatedInstrumentDigest?.executiveSummary ||
                        approvedFacts.map((f) => `${f.label}: ${f.value}`).join('\n') ||
                        null,
                });

                // Regla P3: NUNCA heredar `sernMergedRaw.resolutionDate` del PEC al Plan de Cierre
                const derivedClosureExpiry =
                    sernMergedRaw.closurePlanExpiryDate ||
                    sernMergedRaw.closurePlanResolutionDate ||
                    sernMergedRaw.closurePlanUsefulLifeYears
                        ? deriveInstrumentExpiryDate({
                              explicitExpiryDate: sernMergedRaw.closurePlanExpiryDate ?? null,
                              resolutionDate: sernMergedRaw.closurePlanResolutionDate ?? null,
                              usefulLifeYears: sernMergedRaw.closurePlanUsefulLifeYears ?? null,
                          }).expiryDate
                        : null;

                nextSernageomin = {
                    ...sernMergedRaw,
                    ...(incomingNotificationDate ? { notificationDate: incomingNotificationDate } : {}),
                    ...(derivedExpiry.expiryDate ? { expiryDate: derivedExpiry.expiryDate } : {}),
                    ...(derivedClosureExpiry ? { closurePlanExpiryDate: derivedClosureExpiry } : {}),
                };
                projectUpdate.sernageomin = nextSernageomin;
                if (nextSernageomin.expiryDate || derivedClosureExpiry) {
                    const instOrClosure = computeEffectiveLegalExpiryDate(
                        nextSernageomin.expiryDate ?? null,
                        derivedClosureExpiry
                    );
                    projectUpdate.effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                        instOrClosure,
                        projectTenurePatch.effectiveLegalExpiryDate ??
                            projectData.effectiveLegalExpiryDate ??
                            null
                    );
                }
                if (validatedInstrumentDigest) {
                    validatedInstrumentDigest = InstrumentDigestSchema.parse({
                        ...validatedInstrumentDigest,
                        expiryDate: validatedInstrumentDigest.expiryDate ?? derivedExpiry.expiryDate,
                        expiryBasis:
                            validatedInstrumentDigest.expiryDate &&
                            validatedInstrumentDigest.expiryBasis &&
                            validatedInstrumentDigest.expiryBasis !== 'UNVERIFIED'
                                ? validatedInstrumentDigest.expiryBasis
                                : derivedExpiry.expiryBasis,
                        ...(rawClosureResDate && !validatedInstrumentDigest.closurePlanResolutionDate
                            ? { closurePlanResolutionDate: rawClosureResDate }
                            : {}),
                        ...(rawClosureUsefulLife !== null &&
                        validatedInstrumentDigest.closurePlanUsefulLifeYears === undefined
                            ? { closurePlanUsefulLifeYears: rawClosureUsefulLife }
                            : {}),
                        ...(derivedClosureExpiry && !validatedInstrumentDigest.closurePlanExpiryDate
                            ? { closurePlanExpiryDate: derivedClosureExpiry }
                            : {}),
                    });
                }
            }
            if (
                validatedInstrumentDigest?.instrumentCategory === 'PEC' &&
                (validatedNextRegulatoryStage === 'DECLARACION_MINERA' ||
                    (!validatedNextRegulatoryStage &&
                        projectData.regulatoryStage === 'DECLARACION_MINERA'))
            ) {
                const resolvedTpm =
                    nextSernageomin.authorizedMonthlyTpm ??
                    validatedInstrumentDigest.authorizedMonthlyTpm ??
                    0;
                validatedNextRegulatoryStage =
                    typeof resolvedTpm === 'number' && resolvedTpm > 5000
                        ? 'REGIMEN_GENERAL_MEDIANA'
                        : 'PROYECTO_MINERO_PEQUENA';
            }
            if (validatedNextRegulatoryStage) {
                projectUpdate.regulatoryStage = validatedNextRegulatoryStage;
            }
            if (validatedInstrumentDigest) {
                projectUpdate.instrumentDigest = validatedInstrumentDigest;
                if (validatedInstrumentDigest.projectCode && !projectData.projectCode) {
                    projectUpdate.projectCode = validatedInstrumentDigest.projectCode;
                }
                if (
                    Array.isArray(validatedInstrumentDigest.mineralTargets) &&
                    validatedInstrumentDigest.mineralTargets.length > 0 &&
                    (!Array.isArray(projectData.mineralTargets) || projectData.mineralTargets.length === 0)
                ) {
                    projectUpdate.mineralTargets = validatedInstrumentDigest.mineralTargets;
                }
                if (!projectData.coverMediaUrl) {
                    const eligibleCover = selectEligibleCoverMediaUrl(
                        validatedInstrumentDigest.extractedMedia
                    );
                    if (eligibleCover) {
                        projectUpdate.coverMediaUrl = eligibleCover;
                    }
                }
            } else if (mergedExtractedMedia.length > 0 && projectData.instrumentDigest) {
                projectUpdate.instrumentDigest = {
                    ...projectData.instrumentDigest,
                    extractedMedia: mergedExtractedMedia,
                };
                if (!projectData.coverMediaUrl) {
                    const eligibleCover = selectEligibleCoverMediaUrl(mergedExtractedMedia);
                    if (eligibleCover) {
                        projectUpdate.coverMediaUrl = eligibleCover;
                    }
                }
            }
            if (isEnamiCategory) {
                projectUpdate.enamiPadron = mergeEnamiPadronStatus({
                    existing: projectData.enamiPadron,
                    patch: validatedEnamiPatch,
                    docCategory: payload.documentCategory as EnamiPadronDocumentCategory,
                    casSha256: payload.casSha256,
                    originalFilename: payload.originalFilename,
                    originalBytes: payload.originalBytes,
                    optimizedBytes: payload.optimizedBytes,
                    savingsPct: payload.savingsPct,
                    nowIso,
                });
            } else if (validatedEnamiPatch) {
                projectUpdate.enamiPadron = {
                    ...(projectData.enamiPadron || {}),
                    ...validatedEnamiPatch,
                    enrolled: true,
                    padronCasSha256: validatedEnamiPatch.padronCasSha256 || payload.casSha256,
                };
            }
            if (resolvedHintLocation) {
                projectUpdate.geoFix = resolvedHintLocation.geoFix;
                projectUpdate.utmFormatted = resolvedHintLocation.geoFix.utm.formatted;
                projectUpdate.hasLocation = true;
                projectUpdate.hasExactLocation = true;
                projectUpdate.locationPrecision = 'EXACT_UTM';
                if (resolvedHintLocation.elevationM !== undefined && resolvedHintLocation.elevationM !== null) {
                    projectUpdate.elevationM = resolvedHintLocation.elevationM;
                    projectUpdate.hipobariaDs594Active = resolvedHintLocation.elevationM >= 3000;
                }
                if (resolvedHintLocation.commune && !String(projectData.commune || '').trim()) {
                    projectUpdate.commune = resolvedHintLocation.commune;
                }
                if (resolvedHintLocation.region && !String(projectData.region || '').trim()) {
                    projectUpdate.region = resolvedHintLocation.region;
                }
                batch.delete(projectRef.collection('geo_intelligence').doc('current'));
            }
            const nextRegulatoryStage = (validatedNextRegulatoryStage ||
                projectData.regulatoryStage ||
                'DESIGN_NO_EXPLOITATION') as any;
            if (
                validatedSernageominPatch ||
                validatedNextRegulatoryStage ||
                validatedInstrumentDigest ||
                isSernageominCategory
            ) {
                projectUpdate.instrumentSummary = buildInstrumentSummaryFromProject({
                    regulatoryStage: nextRegulatoryStage,
                    designTargetInstrument: projectData.designTargetInstrument ?? null,
                    sernageomin: nextSernageomin,
                    instrumentDigest: validatedInstrumentDigest ?? projectData.instrumentDigest ?? null,
                });
            }
            projectUpdate.passiveModuleSnapshot = buildPassiveModuleSnapshot({
                projectId,
                tenantId: resourceTenantId,
                projectName: String(projectData.projectName || projectId),
                operationalStatus: projectData.operationalStatus || 'ACTIVE',
                regulatoryStage: nextRegulatoryStage,
                sernageomin: nextSernageomin,
                primaryManagerUid: projectData.primaryManagerUid,
                actingManagerUid: projectData.actingManagerUid,
                effectiveManagerUid: projectData.effectiveManagerUid,
                assignedMemberIds: projectData.assignedMemberIds,
            });
            batch.set(projectRef, projectUpdate, { merge: true });
        }

        const mergedStructuredForPillar: Record<string, any> = {
            ...(priorExtractionData?.structuredProposal &&
            typeof priorExtractionData.structuredProposal === 'object'
                ? priorExtractionData.structuredProposal
                : {}),
            ...(patchObj.tenure ? { tenure: patchObj.tenure } : {}),
            ...(patchObj.tgrPatent ? { tgrPatent: patchObj.tgrPatent } : {}),
            ...(patchObj.cdv ? { cdv: patchObj.cdv } : {}),
            ...(patchObj.thirdPartyContract ? { thirdPartyContract: patchObj.thirdPartyContract } : {}),
            ...(validatedSernageominPatch
                ? { sernageomin: validatedSernageominPatch }
                : patchObj.sernageomin
                ? { sernageomin: patchObj.sernageomin }
                : {}),
            ...(validatedEnamiPatch
                ? { enamiPadron: validatedEnamiPatch }
                : patchObj.enamiPadron
                ? { enamiPadron: patchObj.enamiPadron }
                : {}),
        };
        const hitlPillarExtractionDoc = buildPillarExtractionFirestoreDoc({
            extractionId: canonicalExtractionId,
            tenantId: resourceTenantId,
            projectId,
            pillar: hitlResolvedPillar,
            documentCategory: effectiveLegalDocCategory,
            slotHint: effectiveSlotHint ?? priorExtractionData?.slotHint ?? null,
            documentSubtype: hitlTgrSubtype ?? priorExtractionData?.documentSubtype ?? null,
            casSha256: payload.casSha256,
            rawInputSha256: registryEntry?.rawInputSha256 ?? priorExtractionData?.rawInputSha256 ?? null,
            originalFilename:
                payload.originalFilename ||
                priorExtractionData?.originalFilename ||
                registryEntry?.originalFilename ||
                null,
            extractorVersion: 'v4.0-hitl',
            extractedAtIso: nowIso,
            structuredProposal: mergedStructuredForPillar,
            instrumentDigest: validatedInstrumentDigest ?? priorExtractionData?.instrumentDigest ?? null,
            locationHints: rawDocLocationHints,
            geoCandidates: Array.isArray(rawBody.geoCandidates)
                ? rawBody.geoCandidates
                : priorExtractionData?.geoCandidates,
            deadlines: approvedDeadlines,
            criticalFacts: approvedFacts,
            privateEconomicFacts,
            extractedMedia: mergedExtractedMedia,
            executiveSummary:
                (typeof rawBody.executiveSummary === 'string' && rawBody.executiveSummary.trim()
                    ? rawBody.executiveSummary.trim()
                    : null) ??
                resolvedClarSummary ??
                validatedInstrumentDigest?.executiveSummary ??
                (typeof patchObj.executiveSummary === 'string' ? patchObj.executiveSummary : null) ??
                priorExtractionData?.executiveSummary ??
                null,
            findings: Array.isArray(rawBody.findings) ? rawBody.findings : undefined,
            deterministicValidations:
                rawBody.deterministicValidations && typeof rawBody.deterministicValidations === 'object'
                    ? rawBody.deterministicValidations
                    : priorExtractionData?.deterministicValidations &&
                      typeof priorExtractionData.deterministicValidations === 'object'
                    ? priorExtractionData.deterministicValidations
                    : null,
        });
        if (persistedClarificationDocument) {
            hitlPillarExtractionDoc.clarificationDocument = persistedClarificationDocument;
        }
        batch.set(
            projectRef.collection('pillar_extractions').doc(canonicalExtractionId),
            hitlPillarExtractionDoc,
            { merge: false }
        );

        // 100% de alertas delegadas al motor SSOT `ProjectConsolidationEngine.consolidateProject`
        // (sin escritura directa de alertas `dl_*` como `BUYER_CONTRACT_DEADLINE`).
        await batch.commit();

        const consolidationResult = await ProjectConsolidationEngine.consolidateProject(
            db,
            resourceTenantId,
            projectId
        ).catch(() => null);
        const alertsResult =
            consolidationResult?.reconciliation ??
            (await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                db,
                resourceTenantId,
                projectId
            ).catch(() => null));
        const registeredAlertIds = (alertsResult?.activeAlerts || []).map((a) => a.alertId);

        const freshProjectSnapAfterCommit = await projectRef.get().catch(() => null);
        const freshProjectAfterCommit = freshProjectSnapAfterCommit?.exists
            ? enrichProjectListRecord({
                  projectId,
                  ...(freshProjectSnapAfterCommit.data() || {}),
              })
            : undefined;

        await AuditLedger.record({
            tenantId: resourceTenantId,
            actorUid: ctx.uid,
            actorEmail: ctx.email,
            action: 'B2B_DOCUMENT_HITL_COMMITTED',
            module: 'b2b-core',
            targetEntity: `project_profiles/${projectId}/legal_documents/${docId}`,
            details: {
                projectId,
                documentId: docId,
                extractionId: canonicalExtractionId,
                digestId: committedDigestId,
                tenureId: updatedTenureRecord?.tenureId ?? null,
                documentCategory: effectiveLegalDocCategory,
                slotHint: effectiveSlotHint ?? null,
                ...(resolvedLinkedFindingId ? { linkedFindingId: resolvedLinkedFindingId } : {}),
                ...(resolvedLinkedAlertCode ? { linkedAlertCode: resolvedLinkedAlertCode } : {}),
                ...(resolvedLinkedAlertId ? { linkedAlertId: resolvedLinkedAlertId } : {}),
                activateDraft: shouldActivateDraft,
                casSha256: payload.casSha256,
                originalBytes: payload.originalBytes,
                optimizedBytes: payload.optimizedBytes,
                savingsPct: payload.savingsPct,
                approvedFactsCount: approvedFacts.length,
                registeredDeadlinesCount: approvedDeadlines.length,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
                channel: 'WEB',
            },
            ipAddress: extractClientIp(req),
        });

        const resolvedGeoOut = freshProjectAfterCommit?.geoFix ?? resolvedHintLocation?.geoFix ?? undefined;

        return res.status(200).json({
            success: true,
            documentId: docId,
            digestId: committedDigestId,
            ...(freshProjectAfterCommit ? { project: freshProjectAfterCommit } : {}),
            tenure: updatedTenureRecord,
            registeredAlertIds,
            alertsSummary: alertsResult?.alertsSummary ?? null,
            offtakeSummary: alertsResult?.offtakeSummary ?? consolidationResult?.offtakeSummary ?? null,
            enamiSummary: alertsResult?.enamiSummary ?? consolidationResult?.enamiSummary ?? null,
            buyersSummary: alertsResult?.buyersSummary ?? consolidationResult?.buyersSummary ?? null,
            operationalEligibility:
                alertsResult?.alertsSummary?.operationalEligibility ??
                freshProjectAfterCommit?.operationalEligibility ??
                null,
            ...(consolidationResult?.fieldProvenance
                ? { fieldProvenance: normalizeFieldProvenanceMap(consolidationResult.fieldProvenance) }
                : {}),
            ...(resolvedGeoOut ? { geoFix: resolvedGeoOut } : {}),
            stepUpChallengeId: stepUpRes.stepUpChallengeId,
        });
    } catch (err: any) {
        return res.status(500).json({
            error: err?.message || 'Error confirmando hechos documentales.',
        });
    }
}
