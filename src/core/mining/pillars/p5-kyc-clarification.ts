import {
    computeEffectiveLegalExpiryDate,
    evaluateMiningTenureFlags,
    type CdvFreshnessStatus,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type MiningDocumentCategory,
    type MiningTenureEvaluationFlag,
} from '../../../contracts/mining-projects.contracts';
import { validateTaxId } from '../../../utils/taxIdValidator';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { type InlineMediaPart } from '../../resilient-ai-client';
import { evaluateCdvFreshnessStatus } from './p1-cdv';
import {
    ClarificationDocumentAiSchema,
    LegalStructuredExtractionAiSchema,
    type ClarificationExtractionBlock,
    type ExtractedLocationHints,
    type LegalDeterministicValidationReport,
    type MiningDocumentExtractionContext,
    type MiningDocumentExtractionResult,
} from './schemas';
import {
    enrichDeadlinesWithEvidenceRef,
    enrichFactsWithEvidenceRef,
    extractRolAndSurfaceFromFacts,
    normalizeIsoDateOrNull,
    rehydrateAndSanitizeLocationHints,
    runSegmentedOrSingleStructuredExtraction,
} from './shared';

export async function runClarificationDocumentExtractor(params: {
    pdfBuffer: Buffer;
    pages: ExtractedPdfPageText[];
    singlePassMedia: InlineMediaPart[];
    rawNativeCombined: string;
    tokenizer: EphemeralLegalTokenizer;
    ctx: MiningDocumentExtractionContext;
    classification: { confidence: number; engineUsed: string };
    casMetadata: MiningDocumentExtractionResult['casMetadata'];
    pageStats: MiningDocumentExtractionResult['pageStats'];
}): Promise<MiningDocumentExtractionResult> {
    const {
        pdfBuffer,
        pages,
        singlePassMedia,
        rawNativeCombined,
        tokenizer,
        ctx,
        classification,
        casMetadata,
        pageStats,
    } = params;

    const { data: rawClarification } = await runSegmentedOrSingleStructuredExtraction({
        tenantId: ctx.tenantId,
        pages,
        pdfBuffer,
        tokenizer,
        singlePassMedia,
        singlePassRawNativeText: rawNativeCombined,
        zodSchema: ClarificationDocumentAiSchema,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                'Actúa como Abogado Especialista en Derecho Minero Chileno y Cumplimiento SERNAGEOMIN / Conservador de Minas / TGR.',
                'Analiza este documento aclaratorio o rectificatorio (ej. Anexo de Renovación de Arriendo, Poder / Ratificación SLM, Certificado de Vigencia, Resolución de Prórroga SERNAGEOMIN, Rectificatoria TGR).',
                'REGLAS INVIOLABLES:',
                '1. TOLERANCIA CERO A ALUCINACIONES: extrae ÚNICAMENTE hechos reales literalmente presentes en el PDF.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                '3. Completa:',
                '   - `documentTitle`: título técnico exacto y conciso del documento aclaratorio.',
                '   - `executiveSummary`: síntesis técnica y aséptica (máx. 4 líneas, cero marketing) de qué acredita o aclara el documento.',
                '   - `verifiedEffectiveExpiryDate`: fecha ISO `YYYY-MM-DD` ÚNICAMENTE si el documento acredita explícitamente una nueva fecha de vigencia, prórroga o vencimiento; omítela si no figura.',
                '   - `verifiedGrantorOrHolderName`: nombre o razón social del titular, mandante o apoderado que autoriza, otorga o ratifica, ÚNICAMENTE si consta expresamente.',
                '   - `rolNacionalMinero`: ÚNICAMENTE si aparece literalmente impreso.',
                '   - `surfaceHa`: superficie numérica positiva en hectáreas ÚNICAMENTE si consta expresamente.',
                '   - `proposedFields[]`: hechos clave extraídos con `fieldPath`, `section`, `label`, `value`, `sourcePage`, `verbatimExcerpt` y `confidence`.',
                '   - `extractedDeadlines[]`: hitos o plazos explícitos con fecha ISO `YYYY-MM-DD`, `leadAlertDays`, `consequence` y `sourcePage`.',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana.'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"documentTitle":"...","executiveSummary":"...","verifiedEffectiveExpiryDate":"YYYY-MM-DD","verifiedGrantorOrHolderName":"...","rolNacionalMinero":"...","surfaceHa":100,"proposedFields":[{"fieldPath":"clarification.scope","section":"ACLARACION DOCUMENTAL","label":"Objeto","value":"...","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"extractedDeadlines":[]}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawClarification);
    const fallbackRolSurface = extractRolAndSurfaceFromFacts(hydrated.proposedFields);
    const cleanVerifiedExpiry = normalizeIsoDateOrNull(hydrated.verifiedEffectiveExpiryDate);
    const cleanGrantor = hydrated.verifiedGrantorOrHolderName?.trim() || null;
    const cleanRol = hydrated.rolNacionalMinero?.trim() || fallbackRolSurface.rolNacionalMinero || null;
    const cleanSurface =
        typeof hydrated.surfaceHa === 'number' && hydrated.surfaceHa > 0
            ? hydrated.surfaceHa
            : fallbackRolSurface.surfaceHa ?? null;

    const clarificationDocument: ClarificationExtractionBlock = {
        documentTitle:
            hydrated.documentTitle?.trim() || ctx.originalFilename || 'Documento Aclaratorio',
        executiveSummary: hydrated.executiveSummary?.trim() || '',
        verifiedEffectiveExpiryDate: cleanVerifiedExpiry,
        verifiedGrantorOrHolderName: cleanGrantor,
        rolNacionalMinero: cleanRol,
        surfaceHa: cleanSurface,
    };

    const extractedDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'clar_dl'
    );

    return {
        mode: 'CLARIFICATION_DOCUMENT',
        documentCategory: 'OTRO',
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle: clarificationDocument.documentTitle,
        executiveSummary: clarificationDocument.executiveSummary || undefined,
        proposedFields: hydrated.proposedFields,
        clarificationDocument,
        structuredProposal: {},
        extractedDeadlines,
        crossCheckFlags: [],
        casMetadata,
        pageStats,
    };
}

export async function runP5KycLegalExtractor(params: {
    pdfBuffer: Buffer;
    pages: ExtractedPdfPageText[];
    singlePassMedia: InlineMediaPart[];
    rawNativeCombined: string;
    tokenizer: EphemeralLegalTokenizer;
    ctx: MiningDocumentExtractionContext;
    documentCategory: MiningDocumentCategory;
    classification: { confidence: number; engineUsed: string };
    casMetadata: MiningDocumentExtractionResult['casMetadata'];
    pageStats: MiningDocumentExtractionResult['pageStats'];
}): Promise<MiningDocumentExtractionResult> {
    const {
        pdfBuffer,
        pages,
        singlePassMedia,
        rawNativeCombined,
        tokenizer,
        ctx,
        documentCategory,
        classification,
        casMetadata,
        pageStats,
    } = params;

    const { data: rawLegalData } = await runSegmentedOrSingleStructuredExtraction({
        tenantId: ctx.tenantId,
        pages,
        pdfBuffer,
        tokenizer,
        singlePassMedia,
        singlePassRawNativeText: rawNativeCombined,
        zodSchema: LegalStructuredExtractionAiSchema,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                `Actúa como Especialista Legal-Regulatorio Minero en Chile (SII, RES/CBR, Conservador de Minas, SERNAGEOMIN, TGR). Categoría detectada: ${documentCategory}.`,
                'REGLAS ESTRICTAS:',
                '1. TOLERANCIA CERO A ALUCINACIONES: extrae únicamente datos verificables presentes en el PDF.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                '3. Cada dato en `proposedFields[]` y `additionalFacts[]` debe indicar `sourcePage` (1-based), `verbatimExcerpt` y `confidence` (0..1).',
                '4. Completa `structuredProposal` solo en los sub-bloques aplicables al documento (`kyc`, `tenure`, `sernageomin`, `tgrPatent`), usando fechas ISO `YYYY-MM-DD`.',
                '5. Captura en `additionalFacts[]` cualquier anotación relevante, código de verificación digital o cláusula destacada.',
                '6. Si el documento contiene coordenadas UTM (Norte/Este/Huso) o dirección/sector, repórtalas en `locationHints` y extrae vencimientos temporales en `extractedDeadlines[]`.',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana.'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"summaryTitle":"...","executiveSummary":"","proposedFields":[{"fieldPath":"kyc.legalName","section":"IDENTIDAD LEGAL","label":"Razón Social","value":"...","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"additionalFacts":[],"extractedDeadlines":[],"locationHints":{},"structuredProposal":{}}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawLegalData);

    const taxIdChecks: LegalDeterministicValidationReport['taxIdChecks'] = [];
    const checkRutField = (field: string, val?: string) => {
        if (!val || !val.trim()) return;
        const res = validateTaxId(val, 'CL');
        taxIdChecks.push({
            field,
            value: val,
            valid: res.valid,
            normalized: res.normalized,
        });
    };
    checkRutField('kyc.taxId', hydrated.structuredProposal?.kyc?.taxId);
    checkRutField('kyc.repTaxId', hydrated.structuredProposal?.kyc?.repTaxId);
    checkRutField('tenure.registeredOwnerTaxId', hydrated.structuredProposal?.tenure?.registeredOwnerTaxId);
    checkRutField(
        'tenure.thirdPartyGrantorTaxId',
        hydrated.structuredProposal?.tenure?.thirdPartyGrantorTaxId
    );

    const tenureProp = hydrated.structuredProposal?.tenure;
    const sernageominProp = hydrated.structuredProposal?.sernageomin;
    const tgrProp = hydrated.structuredProposal?.tgrPatent;

    const cdvFreshnessStatus: CdvFreshnessStatus | undefined = tenureProp?.cdvIssueDate
        ? evaluateCdvFreshnessStatus(tenureProp.cdvIssueDate)
        : undefined;

    const tenureFlags: MiningTenureEvaluationFlag[] = tenureProp
        ? evaluateMiningTenureFlags(
              {
                  concessionType: tenureProp.concessionType || 'EXPLOITATION',
                  registeredOwnerTaxId: tenureProp.registeredOwnerTaxId || '',
                  exploitationTitleType: tenureProp.exploitationTitleType || 'OWNED',
                  thirdPartyContract: tenureProp.thirdPartyEndDate
                      ? {
                            contractType:
                                tenureProp.exploitationTitleType &&
                                tenureProp.exploitationTitleType !== 'OWNED'
                                    ? tenureProp.exploitationTitleType
                                    : 'LEASE',
                            grantorName: tenureProp.thirdPartyGrantorName || 'Tercero',
                            grantorTaxId: tenureProp.thirdPartyGrantorTaxId || '',
                            startDate: tenureProp.thirdPartyStartDate || '2000-01-01',
                            endDate: tenureProp.thirdPartyEndDate,
                            notaryOrRegistryRef: tenureProp.notaryOrRegistryRef || '',
                            hipotecasInscribed: Boolean(tenureProp.hipotecasInscribed),
                        }
                      : null,
                  cdvIssueDate: tenureProp.cdvIssueDate || '',
                  crsDatum: tenureProp.crsDatum || 'SIRGAS-Chile',
              },
              ctx.accountTaxId
          )
        : [];

    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
        sernageominProp?.expiryDate ?? ctx.project?.sernageomin?.expiryDate ?? null,
        tenureProp?.thirdPartyEndDate ?? null
    );

    const crossCheckFlags: DynamicCrossCheckFlag[] = tenureFlags.map((f) => ({
        flagCode: f.code,
        severity: f.severity,
        message: f.message,
        relatedEntity: ctx.projectId,
    }));

    for (const chk of taxIdChecks) {
        if (!chk.valid) {
            crossCheckFlags.push({
                flagCode: 'INVALID_CHILEAN_RUT_MOD11',
                severity: 'ATTENTION',
                message: `RUT detectado en ${chk.field} (${chk.value}) no supera validación Módulo-11; requiere revisión manual HITL.`,
            });
        }
    }

    const additionalFacts: DynamicContractFact[] = enrichFactsWithEvidenceRef(
        hydrated.additionalFacts || [],
        'kyc_fact'
    );
    const extractedDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'kyc_dl'
    );

    const rehydratedHints = rehydrateAndSanitizeLocationHints(
        hydrated.locationHints,
        hydrated.structuredProposal?.kyc?.legalAddressRegion || tenureProp?.region
    );
    const locationHints: ExtractedLocationHints | undefined =
        rehydratedHints ||
        (tenureProp?.commune || tenureProp?.region || tgrProp?.commune || tgrProp?.region
            ? {
                  commune: tenureProp?.commune || tgrProp?.commune,
                  region: tenureProp?.region || tgrProp?.region,
              }
            : undefined);

    return {
        mode: 'LEGAL_REGULATORY_KYC',
        documentCategory,
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle:
            hydrated.summaryTitle ||
            `${documentCategory} (${ctx.originalFilename || casMetadata.casSha256.slice(0, 12)})`,
        executiveSummary: hydrated.executiveSummary || undefined,
        proposedFields: hydrated.proposedFields,
        additionalFacts,
        cdvFreshnessStatus,
        locationHints,
        structuredProposal: hydrated.structuredProposal,
        deterministicValidations: {
            tenureFlags,
            crossCheckFlags,
            effectiveLegalExpiryDate,
            taxIdChecks,
            ...(cdvFreshnessStatus ? { cdvFreshnessStatus } : {}),
        },
        extractedDeadlines,
        crossCheckFlags,
        casMetadata,
        pageStats,
    };
}
