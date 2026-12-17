import {
    DynamicContractDigestSchema,
    type DynamicContractFact,
    type DynamicExtractedDeadline,
    type EnamiPadronModality,
    type MiningDocumentCategory,
} from '../../../contracts/mining-projects.contracts';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { type InlineMediaPart } from '../../resilient-ai-client';
import { evaluateOfftakeCrossCheckFlags } from './offtake-crosscheck';
import {
    DynamicOfftakeAiSchema,
    type MiningDocumentExtractionContext,
    type MiningDocumentExtractionResult,
} from './schemas';
import {
    enrichDeadlinesWithEvidenceRef,
    enrichFactsWithEvidenceRef,
    normalizeEnamiModalityEnum,
    normalizeIsoDateOrNull,
    rehydrateAndSanitizeLocationHints,
    runSegmentedOrSingleStructuredExtraction,
    stripAccentsUpper,
} from './shared';

const ECONOMIC_SENSITIVE_PATTERN =
    /\b(precio|tarifa|usd\s*\/\s*tms|tc\s*\/\s*rc|treatment\s+charge|refining\s+charge|maquila\s+usd|anticipo|adelanto|bono\s+precio|escala\s+de\s+pago)\b/i;

function segregateEnamiFacts(
    critical: DynamicContractFact[],
    privateEcon: DynamicContractFact[]
): { criticalFacts: DynamicContractFact[]; privateEconomicFacts: DynamicContractFact[] } {
    const cleanCritical: DynamicContractFact[] = [];
    const combinedPrivate: DynamicContractFact[] = [...privateEcon];
    const seenPrivate = new Set<string>(
        combinedPrivate.map((f) => `${stripAccentsUpper(f.label)}|${stripAccentsUpper(f.value)}`)
    );

    for (const f of critical) {
        const text = `${f.section} ${f.label} ${f.value}`;
        if (ECONOMIC_SENSITIVE_PATTERN.test(text) && !/\bcupo\b|\bplantas?\b|\bpadron\b/i.test(f.label)) {
            const sig = `${stripAccentsUpper(f.label)}|${stripAccentsUpper(f.value)}`;
            if (!seenPrivate.has(sig)) {
                seenPrivate.add(sig);
                combinedPrivate.push(f);
            }
            continue;
        }
        cleanCritical.push(f);
    }

    return { criticalFacts: cleanCritical, privateEconomicFacts: combinedPrivate };
}

function inferEnamiModality(
    rawEnamiModality: EnamiPadronModality | undefined,
    modalityText: string | undefined,
    docCategory: MiningDocumentCategory
): EnamiPadronModality {
    if (rawEnamiModality && rawEnamiModality !== 'NONE') return rawEnamiModality;
    const fromText = normalizeEnamiModalityEnum(modalityText);
    if (fromText && fromText !== 'NONE') return fromText;
    if (docCategory === 'ENAMI_CONTRACT') return 'CONTRATO_ESCRITO';
    if (docCategory === 'ENAMI_PADRON' || docCategory === 'ENAMI_CERTIFICATE' || docCategory === 'ENAMI_ANEXO') {
        return 'TARIFA_ENAMI_SONAMI';
    }
    return 'NONE';
}

export async function runP6EnamiExtractor(params: {
    pdfBuffer: Buffer;
    pages: ExtractedPdfPageText[];
    singlePassMedia: InlineMediaPart[];
    rawNativeCombined: string;
    tokenizer: EphemeralLegalTokenizer;
    ctx: MiningDocumentExtractionContext;
    effectiveCategory: MiningDocumentCategory;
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
        effectiveCategory,
        classification,
        casMetadata,
        pageStats,
    } = params;

    const { data: rawAiData } = await runSegmentedOrSingleStructuredExtraction({
        tenantId: ctx.tenantId,
        pages,
        pdfBuffer,
        tokenizer,
        singlePassMedia,
        singlePassRawNativeText: rawNativeCombined,
        zodSchema: DynamicOfftakeAiSchema,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                `Actúa como Abogado Minero y Especialista Comercial ENAMI / Ventanilla Minera / Kairos en Chile. Pilar P6 (${effectiveCategory}).`,
                'REGLAS INVIOLABLES DE AISLAMIENTO P6 ENAMI:',
                '1. TOLERANCIA CERO A ALUCINACIONES: extrae ÚNICAMENTE hechos reales explícitamente presentes en el PDF.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<CONTRACT_1>>`, `<<EMAIL_1>>`, `<<TEL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`).',
                '3. Completa `structuredProposal`/`enamiPadron` y los campos de Padrón ENAMI en el JSON raíz:',
                '   - `enamiPadronNumber` / `enamiPadron.padronNumber`: número de padrón o código Kairos.',
                '   - `enamiIssueDate` / `enamiPadron.issueDate` y `enamiExpiryDate` / `enamiPadron.expiryDate` (ISO `YYYY-MM-DD`).',
                '   - `monthlyVolumeLimitTms` / `enamiPadron.authorizedMonthlyTms`: cupo mensual autorizado en TMS/mes.',
                '   - `enamiEnabledPlants` / `enamiPadron.enabledPlants`: plantas o poderes de compra habilitados (ej. Matta, Vallenar, Salado, Taltal, Paipote).',
                '   - `authorizedMinerals` / `enamiPadron.authorizedMinerals`: minerales autorizados (ej. Cu, Au, Ag, óxidos, sulfuros).',
                '   - `enamiModality` / `enamiPadron.modality`: "TARIFA_ENAMI_SONAMI" | "CONTRATO_ESCRITO" | "MAQUILA" | "NONE".',
                '   - `corporateGoodStandingDate` / `enamiPadron.corporateGoodStandingDate`: fecha certificado vigencia sociedad/CBR/RES (ISO).',
                '   - `legalRepPowersExpiryDate` / `enamiPadron.legalRepPowersExpiryDate`: fecha vigencia/vencimiento poderes representante legal (ISO).',
                '   - `coordsCertPre1983Attached` / `enamiPadron.coordsCertPre1983Attached`: true si acredita o adjunta certificado de coordenadas o pertenencia pre-1983.',
                '   - `authorizedTransporters` / `enamiPadron.authorizedTransporters`: transportistas o patentes autorizadas en Kairos/padrón.',
                '   - `kairosRef` / `enamiPadron.kairosRef`: referencia/folio Ventanilla Minera / Kairos.',
                '4. Separa estrictamente:',
                '   - `criticalFacts[]`: hechos operacionales, habilitaciones, cupos TMS/mes, plantas, minerales, vigencia, transportistas, requisitos de inscripción y cláusulas de entrega, con `sourcePage` y `verbatimExcerpt`.',
                '   - `privateEconomicFacts[]`: tarifas USD/TMS, descuentos, cargos de tratamiento/refinación (TC/RC), maquilas, bonos o anticipos, con `sourcePage` y `verbatimExcerpt`.',
                '5. Extrae en `extractedDeadlines[]` todo vencimiento temporal (vigencia padrón, renovación certificado vigencia sociedad, expiración poderes, vencimiento contrato/anexo) en formato ISO `YYYY-MM-DD`, `leadAlertDays`, `consequence` y `sourcePage`.',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana.'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"buyerEntityName":"ENAMI","modality":"Tarifa ENAMI-SONAMI","enamiModality":"TARIFA_ENAMI_SONAMI","summaryTitle":"...","contractEndDate":"YYYY-MM-DD","monthlyVolumeLimitTms":1000,"enamiPadronNumber":"","enamiIssueDate":"YYYY-MM-DD","enamiExpiryDate":"YYYY-MM-DD","enamiEnabledPlants":[],"authorizedMinerals":[],"corporateGoodStandingDate":"YYYY-MM-DD","legalRepPowersExpiryDate":"YYYY-MM-DD","coordsCertPre1983Attached":false,"authorizedTransporters":[],"kairosRef":"","enamiPadron":{"enrolled":true,"padronNumber":"","issueDate":"YYYY-MM-DD","expiryDate":"YYYY-MM-DD","authorizedMonthlyTms":1000,"enabledPlants":[],"authorizedMinerals":[],"modality":"TARIFA_ENAMI_SONAMI","corporateGoodStandingDate":"YYYY-MM-DD","legalRepPowersExpiryDate":"YYYY-MM-DD","coordsCertPre1983Attached":false,"authorizedTransporters":[],"kairosRef":""},"criticalFacts":[],"privateEconomicFacts":[],"extractedDeadlines":[],"aiCrossCheckFlags":[]}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawAiData);

    const ep = hydrated.enamiPadron;
    const padronNumber = (ep?.padronNumber || hydrated.enamiPadronNumber || '').trim();
    const issueDate = normalizeIsoDateOrNull(ep?.issueDate ?? hydrated.enamiIssueDate);
    const expiryDate = normalizeIsoDateOrNull(
        ep?.expiryDate ?? hydrated.enamiExpiryDate ?? hydrated.contractEndDate
    );
    const authorizedMonthlyTms =
        ep?.authorizedMonthlyTms ?? hydrated.monthlyVolumeLimitTms ?? null;
    const enabledPlants =
        ep?.enabledPlants && ep.enabledPlants.length > 0
            ? ep.enabledPlants
            : hydrated.enamiEnabledPlants || [];
    const authorizedMinerals =
        ep?.authorizedMinerals && ep.authorizedMinerals.length > 0
            ? ep.authorizedMinerals
            : hydrated.authorizedMinerals || [];
    const modalityCode = inferEnamiModality(
        ep?.modality ?? hydrated.enamiModality,
        hydrated.modality,
        effectiveCategory
    );
    const corporateGoodStandingDate = normalizeIsoDateOrNull(
        ep?.corporateGoodStandingDate ?? hydrated.corporateGoodStandingDate
    );
    const legalRepPowersExpiryDate = normalizeIsoDateOrNull(
        ep?.legalRepPowersExpiryDate ?? hydrated.legalRepPowersExpiryDate
    );
    const coordsCertPre1983Attached = Boolean(
        ep?.coordsCertPre1983Attached ?? hydrated.coordsCertPre1983Attached
    );
    const authorizedTransporters =
        ep?.authorizedTransporters && ep.authorizedTransporters.length > 0
            ? ep.authorizedTransporters
            : hydrated.authorizedTransporters || [];
    const kairosRef = (ep?.kairosRef || hydrated.kairosRef || '').trim();

    const enamiPadronStructured = {
        enrolled: ep?.enrolled ?? true,
        ...(padronNumber ? { padronNumber } : { padronNumber: '' }),
        issueDate,
        expiryDate,
        authorizedMonthlyTms,
        enabledPlants,
        authorizedMinerals,
        modality: modalityCode,
        corporateGoodStandingDate,
        legalRepPowersExpiryDate,
        coordsCertPre1983Attached,
        authorizedTransporters,
        ...(kairosRef ? { kairosRef } : { kairosRef: '' }),
    };

    const rawCritical = enrichFactsWithEvidenceRef(hydrated.criticalFacts || [], 'enami_fact');
    const rawPrivate = enrichFactsWithEvidenceRef(hydrated.privateEconomicFacts || [], 'enami_econ');
    const { criticalFacts, privateEconomicFacts } = segregateEnamiFacts(rawCritical, rawPrivate);

    const extractedDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'enami_dl'
    );

    const crossCheckFlags = evaluateOfftakeCrossCheckFlags({
        project: ctx.project,
        existingTenures: ctx.existingTenures,
        contractEndDate: expiryDate || hydrated.contractEndDate,
        monthlyVolumeLimitTms: authorizedMonthlyTms ?? undefined,
        extractedDeadlines,
        aiFlags: hydrated.aiCrossCheckFlags,
    });

    const buyerEntityName = hydrated.buyerEntityName || 'ENAMI';
    const modalityLabel = hydrated.modality || modalityCode;

    const digest = DynamicContractDigestSchema.parse({
        projectId: ctx.projectId,
        tenantId: ctx.tenantId,
        documentCategory: effectiveCategory,
        buyerEntityName,
        modality: modalityLabel,
        summaryTitle: hydrated.summaryTitle || `${buyerEntityName} — ${modalityLabel}`,
        criticalFacts,
        extractedDeadlines,
        crossCheckFlags,
        casSha256: casMetadata.casSha256,
        originalFilename: casMetadata.originalFilename,
        originalBytes: casMetadata.originalBytes,
        optimizedBytes: casMetadata.optimizedBytes,
        savingsPct: casMetadata.savingsPct,
        accessTier: casMetadata.accessTier,
        hitlConfirmed: false,
    });

    const rehydratedLocationHints = rehydrateAndSanitizeLocationHints(
        hydrated.locationHints,
        hydrated.locationHints?.region
    );

    return {
        mode: 'DYNAMIC_OFFTAKE_DIGEST',
        documentCategory: effectiveCategory,
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle: digest.summaryTitle || buyerEntityName,
        criticalFacts,
        privateEconomicFacts,
        locationHints: rehydratedLocationHints,
        structuredProposal: {
            enamiPadron: enamiPadronStructured,
        },
        proposedFields: criticalFacts.map((f) => ({
            fieldPath: `enamiPadron.criticalFacts.${f.factId}`,
            section: f.section,
            label: f.label,
            value: f.value,
            unit: f.unit,
            sourcePage: f.sourcePage,
            verbatimExcerpt: f.verbatimExcerpt,
            confidence: f.confidence,
        })),
        digest,
        extractedDeadlines,
        crossCheckFlags,
        casMetadata,
        pageStats,
    };
}
