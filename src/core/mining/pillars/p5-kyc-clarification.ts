import {
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type MiningDocumentCategory,
    type PillarFinding,
} from '../../../contracts/mining-projects.contracts';
import { validateTaxId } from '../../../utils/taxIdValidator';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { type InlineMediaPart } from '../../resilient-ai-client';
import {
    buildFindingFromCrossCheckFlag,
    buildMissingCriticalFinding,
    deduplicatePillarFindings,
    P5KycOnlyAiSchema,
} from './registry';
import {
    ClarificationDocumentAiSchema,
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

export { P5KycOnlyAiSchema };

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

    const findings: PillarFinding[] = [];
    if (!cleanVerifiedExpiry && !cleanGrantor && !cleanRol && cleanSurface === null) {
        findings.push(
            buildMissingCriticalFinding({
                pillarId: 'P5_KYC',
                ruleCode: 'CLARIFICATION_UNVERIFIED_CONTENT',
                field: 'clarificationDocument',
                title: 'Documento aclaratorio sin fecha, titular, ROL ni superficie verificables.',
                remediationTab: 'OVERVIEW',
                severity: 'ATTENTION',
                kind: 'WARNING',
                casSha256: casMetadata.casSha256,
            })
        );
    }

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
        findings: deduplicatePillarFindings(findings),
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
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
        zodSchema: P5KycOnlyAiSchema,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                `Actúa como Especialista Legal-Corporativo en Chile (SII, RES/CBR, Poderes). Pilar P5 KYC. Categoría detectada: ${documentCategory}.`,
                'REGLAS ESTRICTAS DE AISLAMIENTO P5:',
                '1. TOLERANCIA CERO A ALUCINACIONES: extrae únicamente datos verificables presentes en el PDF.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                '3. Cada dato en `proposedFields[]` y `additionalFacts[]` debe indicar `sourcePage` (1-based), `verbatimExcerpt` y `confidence` (0..1).',
                '4. Completa ÚNICAMENTE `structuredProposal.kyc` (`legalName`, `taxId`, `siiActivityCodes`, `legalAddressStreet`, `legalAddressCommune`, `legalAddressRegion`, `repFullName`, `repTaxId`, `powerRegistryType`, `cveOrFolio`, `powerIssueDate`), usando fechas ISO `YYYY-MM-DD`. PROHIBIDO completar `tenure`, `sernageomin`, `tgrPatent`, `cdv`, `thirdPartyContract` o `enamiPadron`.',
                '5. Captura en `additionalFacts[]` cualquier anotación relevante, código de verificación digital o cláusula destacada.',
                '6. Si el documento contiene vencimientos temporales de poderes o vigencia social, extráelos en `extractedDeadlines[]`.',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana.'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"summaryTitle":"...","executiveSummary":"","proposedFields":[{"fieldPath":"kyc.legalName","section":"IDENTIDAD LEGAL","label":"Razón Social","value":"...","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"additionalFacts":[],"extractedDeadlines":[],"locationHints":{},"structuredProposal":{"kyc":{}}}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawLegalData);
    const kycProp = hydrated.structuredProposal?.kyc;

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
    checkRutField('kyc.taxId', kycProp?.taxId);
    checkRutField('kyc.repTaxId', kycProp?.repTaxId);

    const crossCheckFlags: DynamicCrossCheckFlag[] = [];
    for (const chk of taxIdChecks) {
        if (!chk.valid) {
            crossCheckFlags.push({
                flagCode: 'INVALID_CHILEAN_RUT_MOD11',
                severity: 'ATTENTION',
                message: `RUT detectado en ${chk.field} (${chk.value}) no supera validación Módulo-11; requiere verificación manual.`,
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
        kycProp?.legalAddressRegion
    );
    const locationHints: ExtractedLocationHints | undefined = rehydratedHints;

    const rawFindings: PillarFinding[] = crossCheckFlags.map((flag) =>
        buildFindingFromCrossCheckFlag({
            pillarId: 'P5_KYC',
            flag,
            defaultRemediationTab: 'OVERVIEW',
            casSha256: casMetadata.casSha256,
        })
    );
    if (documentCategory === 'CARPETA_SII') {
        if (!kycProp?.taxId) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P5_KYC',
                    ruleCode: 'KYC_TAX_ID_MISSING',
                    field: 'kyc.taxId',
                    title: 'Carpeta tributaria sin RUT de empresa identificado.',
                    remediationTab: 'OVERVIEW',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
        if (!kycProp?.legalName) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P5_KYC',
                    ruleCode: 'KYC_LEGAL_NAME_MISSING',
                    field: 'kyc.legalName',
                    title: 'Carpeta tributaria sin razón social identificada.',
                    remediationTab: 'OVERVIEW',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
    } else if (documentCategory === 'PODERES_RES_CBR') {
        if (!kycProp?.repFullName) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P5_KYC',
                    ruleCode: 'KYC_REP_NAME_MISSING',
                    field: 'kyc.repFullName',
                    title: 'Escritura de poderes sin representante legal identificado.',
                    remediationTab: 'OVERVIEW',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
        if (!kycProp?.repTaxId) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P5_KYC',
                    ruleCode: 'KYC_REP_TAX_ID_MISSING',
                    field: 'kyc.repTaxId',
                    title: 'Escritura de poderes sin RUT de representante legal identificado.',
                    remediationTab: 'OVERVIEW',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
    }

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
        locationHints,
        structuredProposal: kycProp ? { kyc: kycProp } : {},
        deterministicValidations: {
            tenureFlags: [],
            crossCheckFlags,
            effectiveLegalExpiryDate: ctx.project?.sernageomin?.expiryDate ?? null,
            taxIdChecks,
        },
        extractedDeadlines,
        crossCheckFlags,
        findings: deduplicatePillarFindings(rawFindings),
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
}
