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
    filterPublicFactsForOperations,
    isPrivateEconomicSection,
    isPrivateEconomicText,
} from './privacy';
import {
    buildFindingFromCrossCheckFlag,
    buildMissingCriticalFinding,
    deduplicatePillarFindings,
} from './registry';
import {
    BuyerContractAdaptiveAiSchema,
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

function isolateAdaptiveEconomicFacts(
    critical: DynamicContractFact[],
    privateEcon: DynamicContractFact[]
): { criticalFacts: DynamicContractFact[]; privateEconomicFacts: DynamicContractFact[] } {
    const { publicFacts, privateFacts: detectedPrivate } = filterPublicFactsForOperations(critical);
    const isolatedPrivate: DynamicContractFact[] = [...privateEcon];
    const seenPrivate = new Set<string>(
        isolatedPrivate.map((f) => `${stripAccentsUpper(f.label)}|${stripAccentsUpper(f.value)}`)
    );

    for (const f of detectedPrivate) {
        const sig = `${stripAccentsUpper(f.label)}|${stripAccentsUpper(f.value)}`;
        if (!seenPrivate.has(sig)) {
            seenPrivate.add(sig);
            isolatedPrivate.push({ ...f, isPrivateEconomic: true });
        }
    }

    return { criticalFacts: publicFacts, privateEconomicFacts: isolatedPrivate };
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
        zodSchema: BuyerContractAdaptiveAiSchema,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                `Actúa como Abogado Minero y Analista Comercial de Poderes de Compra Privados y Maquilas en Chile (${effectiveCategory}). Pilar P7: Agente Adaptativo sin formato fijo.`,
                'REGLAS INVIOLABLES DE AISLAMIENTO P7:',
                '1. CERO FORMULARIOS PREESTABLECIDOS, CERO CAMPOS ENAMI Y TOLERANCIA CERO A ALUCINACIONES: descubre y extrae dinámicamente ÚNICAMENTE las secciones, cláusulas, tablas, entregables, obligaciones, penalidades y plazos realmente presentes en este documento.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<CONTRACT_1>>`, `<<EMAIL_1>>`, `<<TEL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`).',
                '3. Identifica en el JSON raíz:',
                '   - `buyerEntityName`: razón social del comprador, trader, fundición o planta de beneficio.',
                '   - `modality`: modalidad del contrato (ej. Compraventa de Concentrado, Maquila, Compraventa de Mineral Chancado, Precipitado).',
                '   - `contractTitle`, `contractTypeLabel`, `documentLanguage` (código ISO ej. "es", "en").',
                '   - `documentSummary`: resumen técnico breve (máx. 4 líneas, cero marketing).',
                '   - `effectiveDates`: `{ signedAt, startsAt, endsAt, renewalClause }` solo con fechas realmente presentes.',
                '   - `monthlyVolumeLimitTms` y `contractEndDate` (YYYY-MM-DD) solo si figuran explícitamente.',
                '4. Estructura adaptativa (incluye SOLO lo que exista literalmente en el PDF):',
                '   - `dynamicSections[]`: secciones reales del documento con `{ sectionId, heading, kind ("SCOPE"|"VOLUME"|"QUALITY_SPECS"|"DELIVERY"|"SAMPLING"|"PRICING"|"OBLIGATIONS"|"PENALTIES"|"GUARANTEES"|"TERMINATION"|"OTHER"), isPrivateEconomic, items[], evidenceRef }`.',
                '   - `keyClauses[]`: `{ clauseNumber, title, summary, obligationParty ("SELLER"|"BUYER"|"BOTH"|"OTHER"), isPrivateEconomic, sourcePage, verbatimExcerpt }`.',
                '   - `financialTerms[]`: AISLA AQUÍ todo precio, fórmula LME/COCHILCO, tarifa USD/TMS, TC/RC, maquila monetaria, descuentos, escaladores, bonos, fletes, regalías o anticipos con `{ label, value, unit, notes, sourcePage, verbatimExcerpt }`.',
                '   - `tables[]`: tablas técnicas o comerciales presentes con `{ title, headers[], rows[][], isPrivateEconomic, sourcePage }`.',
                '   - `deliverables[]`: `{ label, detail, frequency, sourcePage }`.',
                '   - `obligations[]`: `{ party ("SELLER"|"BUYER"|"BOTH"), summary, sourcePage }`.',
                '   - `penalties[]`: `{ trigger, consequence, isPrivateEconomic, sourcePage }`.',
                '5. Separa además hechos planos:',
                '   - `criticalFacts[]`: hechos operacionales no económicos (tonelajes, leyes, humedad, impurezas, entrega, pesaje, muestreo, vigencia, garantías), con `sourcePage` y `verbatimExcerpt`.',
                '   - `privateEconomicFacts[]`: hechos económicos confidenciales marcados con `isPrivateEconomic: true`.',
                '6. Extrae en `extractedDeadlines[]` todo hito o vencimiento temporal con fecha ISO `YYYY-MM-DD`, `leadAlertDays`, `consequence` y `sourcePage`.',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana.'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"buyerEntityName":"...","modality":"...","summaryTitle":"...","documentSummary":"","contractTitle":"...","contractTypeLabel":"...","documentLanguage":"es","effectiveDates":{"signedAt":"YYYY-MM-DD","startsAt":"YYYY-MM-DD","endsAt":"YYYY-MM-DD","renewalClause":""},"contractEndDate":"YYYY-MM-DD","monthlyVolumeLimitTms":1000,"dynamicSections":[],"keyClauses":[],"financialTerms":[],"tables":[],"deliverables":[],"obligations":[],"penalties":[],"criticalFacts":[],"privateEconomicFacts":[],"extractedDeadlines":[],"aiCrossCheckFlags":[]}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawAiData);

    const dynamicSections = (hydrated.dynamicSections || []).map((sec) => {
        const isPriv = isPrivateEconomicSection(sec);
        const enrichedItems = enrichFactsWithEvidenceRef(sec.items || [], `${sec.sectionId}_item`).map(
            (item) => ({
                ...item,
                ...(isPriv || isPrivateEconomicText(`${item.label} ${item.value} ${item.unit || ''}`)
                    ? { isPrivateEconomic: true }
                    : {}),
            })
        );
        return {
            ...sec,
            isPrivateEconomic: isPriv,
            items: enrichedItems,
        };
    });

    const keyClauses = (hydrated.keyClauses || []).map((cl) => ({
        ...cl,
        isPrivateEconomic: Boolean(cl.isPrivateEconomic) || isPrivateEconomicText(`${cl.title} ${cl.summary}`),
    }));

    const financialTerms = hydrated.financialTerms || [];

    const tables = (hydrated.tables || []).map((tb) => ({
        ...tb,
        isPrivateEconomic:
            Boolean(tb.isPrivateEconomic) ||
            isPrivateEconomicText(`${tb.title} ${(tb.headers || []).join(' ')}`),
    }));

    const penalties = (hydrated.penalties || []).map((pn) => ({
        ...pn,
        isPrivateEconomic:
            Boolean(pn.isPrivateEconomic) ||
            isPrivateEconomicText(`${pn.trigger} ${pn.consequence}`),
    }));

    const deliverables = hydrated.deliverables || [];
    const obligations = hydrated.obligations || [];

    const rawCritical = enrichFactsWithEvidenceRef(hydrated.criticalFacts || [], 'buyer_fact');
    const rawPrivateFromArray = enrichFactsWithEvidenceRef(
        hydrated.privateEconomicFacts || [],
        'buyer_econ'
    );
    const synthesizedFinancialFacts: DynamicContractFact[] = financialTerms.map((ft, idx) => ({
        factId: `buyer_fin_${idx + 1}`,
        section: 'ECONOMIA Y TARIFAS',
        label: ft.label,
        value: ft.value,
        unit: ft.unit ?? undefined,
        severity: 'NOMINAL',
        sourcePage: ft.sourcePage ?? 1,
        verbatimExcerpt: (ft.verbatimExcerpt || ft.notes || `${ft.label}: ${ft.value}`).slice(0, 600),
        confidence: null,
        isPrivateEconomic: true,
        hitlApproved: false,
    }));

    const { criticalFacts, privateEconomicFacts } = isolateAdaptiveEconomicFacts(rawCritical, [
        ...rawPrivateFromArray,
        ...synthesizedFinancialFacts,
    ]);

    const extractedDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'buyer_dl'
    );

    const rawBuyerName = hydrated.buyerEntityName?.trim() || '';
    const buyerEntityName = rawBuyerName || 'Comprador Privado';
    const modality = (hydrated.modality || hydrated.contractTypeLabel || effectiveCategory).trim();
    const contractEndDate = hydrated.contractEndDate || hydrated.effectiveDates?.endsAt || undefined;

    const crossCheckFlags = evaluateOfftakeCrossCheckFlags({
        project: ctx.project,
        existingTenures: ctx.existingTenures,
        contractEndDate,
        monthlyVolumeLimitTms: hydrated.monthlyVolumeLimitTms ?? undefined,
        extractedDeadlines,
        aiFlags: hydrated.aiCrossCheckFlags,
    });

    const digest = DynamicContractDigestSchema.parse({
        projectId: ctx.projectId,
        tenantId: ctx.tenantId,
        documentCategory: effectiveCategory,
        buyerEntityName,
        modality,
        summaryTitle: hydrated.summaryTitle || hydrated.contractTitle || `${buyerEntityName} — ${modality}`,
        ...(hydrated.documentSummary ? { documentSummary: hydrated.documentSummary } : {}),
        ...(typeof hydrated.monthlyVolumeLimitTms === 'number'
            ? { monthlyVolumeLimitTms: hydrated.monthlyVolumeLimitTms }
            : {}),
        ...(hydrated.contractTitle ? { contractTitle: hydrated.contractTitle } : {}),
        ...(hydrated.contractTypeLabel ? { contractTypeLabel: hydrated.contractTypeLabel } : {}),
        ...(hydrated.documentLanguage ? { documentLanguage: hydrated.documentLanguage } : {}),
        ...(hydrated.effectiveDates ? { effectiveDates: hydrated.effectiveDates } : {}),
        ...(dynamicSections.length > 0 ? { dynamicSections } : {}),
        ...(keyClauses.length > 0 ? { keyClauses } : {}),
        ...(financialTerms.length > 0 ? { financialTerms } : {}),
        ...(tables.length > 0 ? { tables } : {}),
        ...(deliverables.length > 0 ? { deliverables } : {}),
        ...(obligations.length > 0 ? { obligations } : {}),
        ...(penalties.length > 0 ? { penalties } : {}),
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

    const rawFindings = crossCheckFlags.map((flag) =>
        buildFindingFromCrossCheckFlag({
            pillarId: 'P7_COMPRADORES',
            flag,
            defaultRemediationTab: 'PODERES_COMPRA',
            casSha256: casMetadata.casSha256,
        })
    );
    if (!rawBuyerName) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P7_COMPRADORES',
                ruleCode: 'BUYER_ENTITY_NAME_MISSING',
                field: 'buyerEntityName',
                title: 'Contrato de compra sin razón social del comprador identificada.',
                remediationTab: 'PODERES_COMPRA',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!contractEndDate) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P7_COMPRADORES',
                ruleCode: 'BUYER_CONTRACT_EXPIRY_MISSING',
                field: 'contractEndDate',
                title: 'Contrato de compra sin fecha de término acreditada.',
                remediationTab: 'PODERES_COMPRA',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (typeof hydrated.monthlyVolumeLimitTms !== 'number' || hydrated.monthlyVolumeLimitTms <= 0) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P7_COMPRADORES',
                ruleCode: 'BUYER_VOLUME_LIMIT_MISSING',
                field: 'monthlyVolumeLimitTms',
                title: 'Contrato de compra sin cupo mensual declarado (TMS/mes).',
                remediationTab: 'PODERES_COMPRA',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    const findings = deduplicatePillarFindings(rawFindings);

    return {
        mode: 'DYNAMIC_OFFTAKE_DIGEST',
        documentCategory: effectiveCategory,
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle: digest.summaryTitle || buyerEntityName,
        executiveSummary: hydrated.documentSummary || undefined,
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
        extractedDeadlines: [
            ...extractedDeadlines,
            ...(contractEndDate && !extractedDeadlines.some((d) => d.dueDate === contractEndDate)
                ? [
                      {
                          deadlineId: `buyer_dl_end`,
                          label: 'Término vigencia contrato de compra',
                          dueDate: contractEndDate,
                          leadAlertDays: 60,
                          consequence: 'Expiración contractual con comprador privado.',
                          sourcePage: 1,
                          evidenceRef: {
                              sourcePage: 1,
                              verbatimExcerpt: `${buyerEntityName} (${contractEndDate})`.slice(0, 400),
                          },
                      },
                  ]
                : []),
        ],
        crossCheckFlags,
        findings,
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
}
