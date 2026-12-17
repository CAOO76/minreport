import {
    DynamicContractDigestSchema,
    type DynamicContractFact,
    type DynamicExtractedDeadline,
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
    rehydrateAndSanitizeLocationHints,
    runSegmentedOrSingleStructuredExtraction,
    stripAccentsUpper,
} from './shared';

const PRIVATE_ECONOMIC_OFFTAKE_REGEX =
    /\b(precio|tarifa|usd\s*\/\s*tms|clp\s*\/\s*tms|tc\s*\/\s*rc|treatment\s+charge|refining\s+charge|cargo\s+de\s+fusi[oó]n|cargo\s+de\s+refinaci[oó]n|maquila\s*(?:usd|\$)|anticipo|adelanto|pr[eé]stamo|f[oó]rmula\s+de\s+precio|descuento\s+lme|cochilco|pagable|escalador)\b/i;

function isolateOfftakeEconomicFacts(
    critical: DynamicContractFact[],
    privateEcon: DynamicContractFact[]
): { criticalFacts: DynamicContractFact[]; privateEconomicFacts: DynamicContractFact[] } {
    const cleanCritical: DynamicContractFact[] = [];
    const isolatedPrivate: DynamicContractFact[] = [...privateEcon];
    const seenPrivate = new Set<string>(
        isolatedPrivate.map((f) => `${stripAccentsUpper(f.label)}|${stripAccentsUpper(f.value)}`)
    );

    for (const f of critical) {
        const probe = `${f.section} ${f.label} ${f.value}`;
        const isOperationalThreshold =
            /\b(cupo|tonelaje|tms\/mes|tmh\/mes|ley\s+de\s+corte|ley\s+m[ií]nima|humedad|penalidad|impureza|pesaje|muestreo|dirimencia|entrega|planta|garant[ií]a|vigencia)\b/i.test(
                f.label
            ) && !/\b(usd|clp|tarifa|precio|tc\s*\/\s*rc|anticipo)\b/i.test(`${f.label} ${f.value}`);

        if (PRIVATE_ECONOMIC_OFFTAKE_REGEX.test(probe) && !isOperationalThreshold) {
            const sig = `${stripAccentsUpper(f.label)}|${stripAccentsUpper(f.value)}`;
            if (!seenPrivate.has(sig)) {
                seenPrivate.add(sig);
                isolatedPrivate.push(f);
            }
            continue;
        }
        cleanCritical.push(f);
    }

    return { criticalFacts: cleanCritical, privateEconomicFacts: isolatedPrivate };
}

export async function runP7OtherBuyersExtractor(params: {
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
                `Actúa como Abogado Minero y Analista Comercial de Poderes de Compra Privados y Maquilas en Chile (${effectiveCategory}). Pilar P7: Agente Dinámico sin formato fijo.`,
                'REGLAS INVIOLABLES DE AISLAMIENTO P7:',
                '1. CERO FORMULARIOS PREESTABLECIDOS y TOLERANCIA CERO A ALUCINACIONES: descubre dinámicamente caso a caso las secciones y hechos reales explícitamente presentes en el PDF.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<CONTRACT_1>>`, `<<EMAIL_1>>`, `<<TEL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`).',
                '3. Identifica `buyerEntityName` (razón social del poder de compra privado, trader, fundición o planta de beneficio) y `modality` (ej. Compraventa de Concentrado, Maquila, Compraventa de Mineral Chancado, Precipitado).',
                '4. Separa ESTRICTAMENTE los hechos descubiertos en dos listas:',
                '   - `criticalFacts[]`: tonelaje/cupos `TMS/mes` o `TMH/mes`, minerales, leyes de corte / leyes mínimas, límites y penalidades de humedad/impurezas (As, Sb, Bi, Hg, Cl), puntos de entrega/pesaje/muestreo/dirimencia, vigencia, renovaciones, garantías de cumplimiento y causales de término; cada hecho con `section`, `label`, `value`, `unit`, `severity`, `sourcePage`, `verbatimExcerpt`, `confidence`.',
                '   - `privateEconomicFacts[]`: AISLA ESTRICTAMENTE aquí todo precio, fórmula de precio (LME/COCHILCO), tarifa USD/TMS, cargos de tratamiento/refinación (`TC/RC`), escaladores, maquila monetaria, bonos y anticipos/adelantos financieros, cada uno con `sourcePage` y `verbatimExcerpt`. NUNCA mezcles precios/tarifas/TC/RC/anticipos dentro de `criticalFacts[]`.',
                '5. Extrae en `extractedDeadlines[]` todo hito o vencimiento temporal con fecha ISO `YYYY-MM-DD`, `leadAlertDays`, `consequence` y `sourcePage`.',
                '6. Si se declara un cupo mensual máximo en TMS/TMH, repórtalo en `monthlyVolumeLimitTms`; si hay fecha de término del contrato, repórtala en `contractEndDate` (YYYY-MM-DD).',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana.'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"buyerEntityName":"...","modality":"...","summaryTitle":"...","contractEndDate":"YYYY-MM-DD","monthlyVolumeLimitTms":1000,"criticalFacts":[{"section":"...","label":"...","value":"...","unit":"","severity":"NOMINAL","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"privateEconomicFacts":[{"section":"ECONOMIA Y TARIFAS","label":"...","value":"...","unit":"USD/TMS","severity":"NOMINAL","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"extractedDeadlines":[{"label":"...","dueDate":"YYYY-MM-DD","leadAlertDays":30,"consequence":"...","sourcePage":1}],"aiCrossCheckFlags":[]}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawAiData);

    const rawCritical = enrichFactsWithEvidenceRef(hydrated.criticalFacts || [], 'buyer_fact');
    const rawPrivate = enrichFactsWithEvidenceRef(hydrated.privateEconomicFacts || [], 'buyer_econ');
    const { criticalFacts, privateEconomicFacts } = isolateOfftakeEconomicFacts(rawCritical, rawPrivate);

    const extractedDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'buyer_dl'
    );

    const crossCheckFlags = evaluateOfftakeCrossCheckFlags({
        project: ctx.project,
        existingTenures: ctx.existingTenures,
        contractEndDate: hydrated.contractEndDate,
        monthlyVolumeLimitTms: hydrated.monthlyVolumeLimitTms,
        extractedDeadlines,
        aiFlags: hydrated.aiCrossCheckFlags,
    });

    const digest = DynamicContractDigestSchema.parse({
        projectId: ctx.projectId,
        tenantId: ctx.tenantId,
        documentCategory: effectiveCategory,
        buyerEntityName: hydrated.buyerEntityName,
        modality: hydrated.modality,
        summaryTitle: hydrated.summaryTitle || `${hydrated.buyerEntityName} — ${hydrated.modality}`,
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
        summaryTitle: digest.summaryTitle || hydrated.buyerEntityName,
        criticalFacts,
        privateEconomicFacts,
        locationHints: rehydratedLocationHints,
        structuredProposal: {},
        proposedFields: criticalFacts.map((f) => ({
            fieldPath: `criticalFacts.${f.factId}`,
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
