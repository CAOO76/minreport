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
    isPrivateEconomicFact,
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
    deriveEndDateFromRelativeRule,
    enrichDeadlinesWithEvidenceRef,
    enrichFactsWithEvidenceRef,
    normalizeIsoDateOrNull,
    rehydrateAndSanitizeLocationHints,
    runSegmentedOrSingleStructuredExtraction,
    stripAccentsUpper,
} from './shared';

const EXPLICIT_MONETARY_EXCERPT_REGEX =
    /\b(?:c?USD|US\$|CLP|EUR)\s*[\d.,]+|\b\d[\d.,]*\s*(?:c?USD|US\$|USD\/TMS|USD\/t|CLP\/t|UF\/mes|¢\/lb)\b/i;

const SYNTHETIC_BUYER_PLACEHOLDER_REGEX =
    /^(?:COMPRADOR\s+PRIVADO|NO\s+DECLARADO|NO\s+ESPECIFICADO|PENDIENTE|DESCONOCIDO|N\/?A|-+)$/i;

function sanitizeBuyerEntityName(raw?: string | null): string {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    if (SYNTHETIC_BUYER_PLACEHOLDER_REGEX.test(stripAccentsUpper(trimmed))) {
        return '';
    }
    return trimmed;
}

function isolateAdaptiveEconomicFacts(
    critical: DynamicContractFact[],
    privateEcon: DynamicContractFact[]
): { criticalFacts: DynamicContractFact[]; privateEconomicFacts: DynamicContractFact[] } {
    const { publicFacts, privateFacts: detectedPrivate } = filterPublicFactsForOperations(critical);
    const cleanCritical: DynamicContractFact[] = [];
    const isolatedPrivate: DynamicContractFact[] = [];
    const seenPrivate = new Set<string>();

    const pushPrivate = (f: DynamicContractFact) => {
        const sig = `${stripAccentsUpper(f.label)}|${stripAccentsUpper(f.value)}`;
        if (!seenPrivate.has(sig)) {
            seenPrivate.add(sig);
            isolatedPrivate.push({ ...f, isPrivateEconomic: true });
        }
    };

    for (const f of privateEcon) {
        pushPrivate(f);
    }
    for (const f of detectedPrivate) {
        pushPrivate(f);
    }
    for (const f of publicFacts) {
        if (
            isPrivateEconomicFact(f) ||
            EXPLICIT_MONETARY_EXCERPT_REGEX.test(
                `${f.label} ${f.value} ${f.unit || ''} ${f.verbatimExcerpt || ''}`
            )
        ) {
            pushPrivate(f);
        } else {
            cleanCritical.push({ ...f, isPrivateEconomic: false });
        }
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

    const truncatedCollector: string[] = Array.isArray(ctx.truncatedCollections)
        ? [...ctx.truncatedCollections]
        : [];
    const { data: rawAiData, windowStats } = await runSegmentedOrSingleStructuredExtraction({
        tenantId: ctx.tenantId,
        pages,
        pdfBuffer,
        tokenizer,
        singlePassMedia,
        singlePassRawNativeText: rawNativeCombined,
        zodSchema: BuyerContractAdaptiveAiSchema,
        gcsUri: ctx.gcsUri,
        windowSize: ctx.windowSize,
        overlap: ctx.overlap,
        maxConcurrentWindows: ctx.maxConcurrentWindows,
        truncatedCollections: truncatedCollector,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                `Actúa como Abogado Minero y Analista Comercial de Poderes de Compra Privados y Maquilas en Chile (${effectiveCategory}). Pilar P7: Agente Adaptativo sin formato fijo.`,
                'REGLAS INVIOLABLES DE AISLAMIENTO P7:',
                '1. CERO FORMULARIOS PREESTABLECIDOS, CERO CAMPOS ENAMI Y TOLERANCIA CERO A ALUCINACIONES: descubre y extrae dinámicamente ÚNICAMENTE las secciones, cláusulas, tablas, entregables, obligaciones, penalidades y plazos realmente presentes en este documento.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<PPU_1>>`, `<<CONTRACT_1>>`, `<<EMAIL_1>>`, `<<TEL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`).',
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
        const enrichedItems = enrichFactsWithEvidenceRef(sec.items || [], `${sec.sectionId}_item`).map(
            (item) => {
                const itemIsPriv =
                    isPrivateEconomicFact(item) ||
                    isPrivateEconomicText(`${item.label} ${item.value} ${item.unit || ''}`);
                return {
                    ...item,
                    isPrivateEconomic: itemIsPriv,
                };
            }
        );
        const isPriv =
            isPrivateEconomicSection(sec) ||
            (enrichedItems.length > 0 && enrichedItems.every((item) => item.isPrivateEconomic));
        return {
            ...sec,
            isPrivateEconomic: isPriv,
            items: isPriv
                ? enrichedItems.map((item) => ({ ...item, isPrivateEconomic: true }))
                : enrichedItems,
        };
    });

    const keyClauses = (hydrated.keyClauses || []).map((cl) => ({
        ...cl,
        isPrivateEconomic:
            Boolean(cl.isPrivateEconomic) ||
            isPrivateEconomicText(`${cl.title} ${cl.summary} ${cl.verbatimExcerpt || ''}`),
    }));

    const financialTerms = hydrated.financialTerms || [];

    const tables = (hydrated.tables || []).map((tb) => {
        const headersText = (tb.headers || []).join(' ');
        const rowsText = (tb.rows || [])
            .map((row) => (Array.isArray(row) ? row.join(' ') : String(row ?? '')))
            .join(' ');
        return {
            ...tb,
            isPrivateEconomic:
                Boolean(tb.isPrivateEconomic) ||
                isPrivateEconomicText(`${tb.title} ${headersText} ${rowsText}`),
        };
    });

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
    ).map((f) => ({ ...f, isPrivateEconomic: true }));
    const synthesizedFinancialFacts: DynamicContractFact[] = financialTerms.map((ft, idx) => ({
        factId: `buyer_fin_${idx + 1}`,
        section: 'ECONOMIA Y TARIFAS',
        label: ft.label.slice(0, 160),
        value: ft.value.slice(0, 500),
        unit: ft.unit ? ft.unit.slice(0, 40) : undefined,
        severity: 'NOMINAL',
        sourcePage: ft.sourcePage ?? 1,
        verbatimExcerpt: (ft.verbatimExcerpt || ft.notes || `${ft.label}: ${ft.value}`).slice(0, 600),
        confidence: null,
        isPrivateEconomic: true,
        hitlApproved: false,
    }));

    const synthesizedPrivateSectionFacts: DynamicContractFact[] = [];
    for (let sIdx = 0; sIdx < dynamicSections.length; sIdx++) {
        const sec = dynamicSections[sIdx];
        if (sec.isPrivateEconomic) {
            if (sec.items.length > 0) {
                for (const item of sec.items) {
                    synthesizedPrivateSectionFacts.push({ ...item, isPrivateEconomic: true });
                }
            } else {
                const excerpt = (sec.evidenceRef?.verbatimExcerpt || sec.heading).slice(0, 600);
                synthesizedPrivateSectionFacts.push({
                    factId: `buyer_sec_econ_${sIdx + 1}`,
                    section: 'ECONOMIA Y TARIFAS',
                    label: sec.heading.slice(0, 160),
                    value: excerpt.slice(0, 500),
                    severity: 'NOMINAL',
                    sourcePage: sec.evidenceRef?.sourcePage ?? 1,
                    verbatimExcerpt: excerpt,
                    confidence: null,
                    isPrivateEconomic: true,
                    hitlApproved: false,
                });
            }
        } else {
            for (const item of sec.items) {
                if (item.isPrivateEconomic) {
                    synthesizedPrivateSectionFacts.push({ ...item, isPrivateEconomic: true });
                }
            }
        }
    }

    const synthesizedPrivateClauseFacts: DynamicContractFact[] = keyClauses
        .filter((cl) => cl.isPrivateEconomic)
        .map((cl, idx) => ({
            factId: `buyer_clause_econ_${idx + 1}`,
            section: 'CLAUSULAS ECONOMICAS',
            label: (cl.clauseNumber ? `Cláusula ${cl.clauseNumber}: ${cl.title}` : cl.title).slice(
                0,
                160
            ),
            value: cl.summary.slice(0, 500),
            severity: 'ATTENTION' as const,
            sourcePage: cl.sourcePage ?? 1,
            verbatimExcerpt: (cl.verbatimExcerpt || `${cl.title}: ${cl.summary}`).slice(0, 600),
            confidence: null,
            isPrivateEconomic: true,
            hitlApproved: false,
        }));

    const synthesizedPrivateTableFacts: DynamicContractFact[] = tables
        .filter((tb) => tb.isPrivateEconomic)
        .flatMap((tb, tIdx) => {
            const headers = tb.headers || [];
            const rows = tb.rows || [];
            if (rows.length === 0) {
                const headerSummary = headers.join(' | ') || tb.title;
                return [
                    {
                        factId: `buyer_table_econ_${tIdx + 1}`,
                        section: 'TABLAS ECONOMICAS',
                        label: tb.title.slice(0, 160),
                        value: headerSummary.slice(0, 500),
                        severity: 'NOMINAL' as const,
                        sourcePage: tb.sourcePage ?? 1,
                        verbatimExcerpt: `${tb.title}: ${headerSummary}`.slice(0, 600),
                        confidence: null,
                        isPrivateEconomic: true,
                        hitlApproved: false,
                    },
                ];
            }
            return rows.slice(0, 30).map((row, rIdx) => {
                const safeRow = Array.isArray(row) ? row : [String(row ?? '')];
                const rowLabel = safeRow[0]
                    ? `${tb.title} — ${safeRow[0]}`
                    : `${tb.title} (Fila ${rIdx + 1})`;
                const rowPairs = safeRow
                    .map((cell, cIdx) => (headers[cIdx] ? `${headers[cIdx]}: ${cell}` : cell))
                    .join(' | ');
                const rowVal =
                    (safeRow.length > 1 ? safeRow.slice(1).join(' | ') : safeRow[0] || '') ||
                    tb.title;
                return {
                    factId: `buyer_table_econ_${tIdx + 1}_${rIdx + 1}`,
                    section: 'TABLAS ECONOMICAS',
                    label: rowLabel.slice(0, 160),
                    value: rowVal.slice(0, 500),
                    severity: 'NOMINAL' as const,
                    sourcePage: tb.sourcePage ?? 1,
                    verbatimExcerpt: `${tb.title} | ${rowPairs}`.slice(0, 600),
                    confidence: null,
                    isPrivateEconomic: true,
                    hitlApproved: false,
                };
            });
        });

    const synthesizedPrivatePenaltyFacts: DynamicContractFact[] = penalties
        .filter((pn) => pn.isPrivateEconomic)
        .map((pn, idx) => ({
            factId: `buyer_penalty_econ_${idx + 1}`,
            section: 'PENALIDADES ECONOMICAS',
            label: pn.trigger.slice(0, 160),
            value: pn.consequence.slice(0, 500),
            severity: 'ATTENTION' as const,
            sourcePage: pn.sourcePage ?? 1,
            verbatimExcerpt: `${pn.trigger} -> ${pn.consequence}`.slice(0, 600),
            confidence: null,
            isPrivateEconomic: true,
            hitlApproved: false,
        }));

    // Expurgar estrictamente todo contenido privado del `digest` público (solo permanece en `privateEconomicFacts[]`)
    const publicDynamicSections = dynamicSections
        .filter((sec) => !sec.isPrivateEconomic)
        .map((sec) => ({
            ...sec,
            items: sec.items.filter((item) => !item.isPrivateEconomic),
        }));
    const publicKeyClauses = keyClauses.filter((cl) => !cl.isPrivateEconomic);
    const publicTables = tables
        .filter((tb) => !tb.isPrivateEconomic)
        .map((tb) => ({
            ...tb,
            rows: (tb.rows || []).filter(
                (row) => !isPrivateEconomicText(Array.isArray(row) ? row.join(' ') : String(row ?? ''))
            ),
        }));
    const publicPenalties = penalties.filter((pn) => !pn.isPrivateEconomic);

    const { criticalFacts, privateEconomicFacts } = isolateAdaptiveEconomicFacts(rawCritical, [
        ...rawPrivateFromArray,
        ...synthesizedFinancialFacts,
        ...synthesizedPrivateSectionFacts,
        ...synthesizedPrivateClauseFacts,
        ...synthesizedPrivateTableFacts,
        ...synthesizedPrivatePenaltyFacts,
    ]);

    const baseDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'buyer_dl'
    );

    const rawBuyerName = sanitizeBuyerEntityName(hydrated.buyerEntityName);
    const buyerEntityName = rawBuyerName;
    const modality = (hydrated.modality || hydrated.contractTypeLabel || effectiveCategory).trim();

    const startsAtIso = normalizeIsoDateOrNull(hydrated.effectiveDates?.startsAt);
    const signedAtIso = normalizeIsoDateOrNull(hydrated.effectiveDates?.signedAt);
    const explicitEndDate =
        normalizeIsoDateOrNull(hydrated.contractEndDate) ??
        normalizeIsoDateOrNull(hydrated.effectiveDates?.endsAt);

    let derivedRelativeEndDate: string | null = null;
    if (!explicitEndDate) {
        const relativeAnchorIso = startsAtIso ?? signedAtIso;
        if (relativeAnchorIso) {
            const candidateRuleTexts: string[] = [];
            if (hydrated.effectiveDates?.renewalClause) {
                candidateRuleTexts.push(hydrated.effectiveDates.renewalClause);
            }
            for (const f of criticalFacts) {
                if (/vigencia|plazo|duraci[oó]n|t[eé]rmino/i.test(`${f.section} ${f.label}`)) {
                    candidateRuleTexts.push(`${f.label}: ${f.value} ${f.verbatimExcerpt}`);
                }
            }
            for (const cl of publicKeyClauses) {
                if (/vigencia|plazo|duraci[oó]n|t[eé]rmino/i.test(cl.title)) {
                    candidateRuleTexts.push(`${cl.title}: ${cl.summary} ${cl.verbatimExcerpt || ''}`);
                }
            }
            if (hydrated.documentSummary) {
                candidateRuleTexts.push(hydrated.documentSummary);
            }
            for (const text of candidateRuleTexts) {
                const derived = deriveEndDateFromRelativeRule(relativeAnchorIso, text);
                if (derived) {
                    derivedRelativeEndDate = derived;
                    break;
                }
            }
        }
    }

    const contractEndDate = explicitEndDate ?? derivedRelativeEndDate ?? undefined;
    const normalizedEffectiveDates = hydrated.effectiveDates
        ? {
              ...hydrated.effectiveDates,
              ...(signedAtIso ? { signedAt: signedAtIso } : {}),
              ...(startsAtIso ? { startsAt: startsAtIso } : {}),
              ...(contractEndDate ? { endsAt: contractEndDate } : {}),
          }
        : contractEndDate
        ? { endsAt: contractEndDate }
        : undefined;

    const finalExtractedDeadlines: DynamicExtractedDeadline[] = [
        ...baseDeadlines,
        ...(contractEndDate && !baseDeadlines.some((d) => d.dueDate === contractEndDate)
            ? [
                  {
                      deadlineId: 'buyer_dl_end',
                      label: 'Término vigencia contrato de compra',
                      dueDate: contractEndDate,
                      leadAlertDays: 60,
                      consequence: 'Expiración contractual con comprador privado.',
                      sourcePage: 1,
                      evidenceRef: {
                          sourcePage: 1,
                          verbatimExcerpt: `${buyerEntityName || modality} (${contractEndDate})`.slice(0, 400),
                      },
                  },
              ]
            : []),
    ];

    const crossCheckFlags = evaluateOfftakeCrossCheckFlags({
        project: ctx.project,
        existingTenures: ctx.existingTenures,
        contractEndDate,
        monthlyVolumeLimitTms: hydrated.monthlyVolumeLimitTms ?? undefined,
        extractedDeadlines: finalExtractedDeadlines,
        aiFlags: hydrated.aiCrossCheckFlags,
    });

    const digest = DynamicContractDigestSchema.parse({
        projectId: ctx.projectId,
        tenantId: ctx.tenantId,
        documentCategory: effectiveCategory,
        buyerEntityName,
        modality,
        summaryTitle:
            hydrated.summaryTitle ||
            hydrated.contractTitle ||
            (buyerEntityName ? `${buyerEntityName} — ${modality}` : modality),
        ...(hydrated.documentSummary ? { documentSummary: hydrated.documentSummary } : {}),
        ...(typeof hydrated.monthlyVolumeLimitTms === 'number'
            ? { monthlyVolumeLimitTms: hydrated.monthlyVolumeLimitTms }
            : {}),
        ...(hydrated.contractTitle ? { contractTitle: hydrated.contractTitle } : {}),
        ...(hydrated.contractTypeLabel ? { contractTypeLabel: hydrated.contractTypeLabel } : {}),
        ...(hydrated.documentLanguage ? { documentLanguage: hydrated.documentLanguage } : {}),
        ...(normalizedEffectiveDates ? { effectiveDates: normalizedEffectiveDates } : {}),
        ...(publicDynamicSections.length > 0 ? { dynamicSections: publicDynamicSections } : {}),
        ...(publicKeyClauses.length > 0 ? { keyClauses: publicKeyClauses } : {}),
        ...(publicTables.length > 0 ? { tables: publicTables } : {}),
        ...(deliverables.length > 0 ? { deliverables } : {}),
        ...(obligations.length > 0 ? { obligations } : {}),
        ...(publicPenalties.length > 0 ? { penalties: publicPenalties } : {}),
        ...(Array.isArray(hydrated.supersedes) && hydrated.supersedes.length > 0
            ? { supersedes: hydrated.supersedes }
            : {}),
        ...(Array.isArray(hydrated.temporalConflicts) && hydrated.temporalConflicts.length > 0
            ? { temporalConflicts: hydrated.temporalConflicts }
            : {}),
        ...(Array.isArray(hydrated.expiryByConcession) && hydrated.expiryByConcession.length > 0
            ? { expiryByConcession: hydrated.expiryByConcession }
            : {}),
        ...(typeof hydrated.renewable === 'boolean' ? { renewable: hydrated.renewable } : {}),
        ...(hydrated.anchorKind ? { anchorKind: hydrated.anchorKind } : {}),
        criticalFacts,
        extractedDeadlines: finalExtractedDeadlines,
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
    const mergedTruncatedCollections = Array.from(
        new Set([
            ...truncatedCollector,
            ...(Array.isArray(windowStats?.truncatedCollections)
                ? windowStats.truncatedCollections
                : []),
            ...(Array.isArray((hydrated as any).truncatedCollections)
                ? ((hydrated as any).truncatedCollections as string[])
                : []),
        ])
    );

    return {
        mode: 'DYNAMIC_OFFTAKE_DIGEST',
        documentCategory: effectiveCategory,
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle: digest.summaryTitle || buyerEntityName || modality,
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
        extractedDeadlines: finalExtractedDeadlines,
        crossCheckFlags,
        findings,
        ...(Array.isArray(hydrated.supersedes) && hydrated.supersedes.length > 0
            ? { supersedes: hydrated.supersedes }
            : {}),
        ...(Array.isArray(hydrated.temporalConflicts) && hydrated.temporalConflicts.length > 0
            ? { temporalConflicts: hydrated.temporalConflicts }
            : {}),
        ...(Array.isArray(hydrated.expiryByConcession) && hydrated.expiryByConcession.length > 0
            ? { expiryByConcession: hydrated.expiryByConcession }
            : {}),
        ...(typeof hydrated.renewable === 'boolean' ? { renewable: hydrated.renewable } : {}),
        ...(hydrated.anchorKind ? { anchorKind: hydrated.anchorKind } : {}),
        ...(windowStats ? { windowStats } : {}),
        ...(mergedTruncatedCollections.length > 0
            ? { truncatedCollections: mergedTruncatedCollections }
            : {}),
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
}
