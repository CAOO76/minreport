import {
    MiningDocumentCategorySchema,
    type MiningDocumentCategory,
} from '../../contracts/mining-projects.contracts';
import type { MediaAccessTier } from '../../contracts/media.contracts';
import {
    DEFAULT_LEGAL_SCAN_DPI,
    DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS,
    extractPdfPageTexts,
    renderPdfPageToPng,
    type ExtractedPdfPageText,
} from '../media/PdfPageExtractor';
import { createEphemeralLegalTokenizer } from '../privacy/ConfidentialityAirlockService';
import { ResilientAIClient, type InlineMediaPart } from '../resilient-ai-client';
import { evaluateCdvFreshnessStatus, runP1CdvExtractor } from './pillars/p1-cdv';
import { detectTgrDocumentSubtype, enrichTgrPatentFromRawText, runP2TgrDualExtractor } from './pillars/p2-tgr';
import { runP3ThirdPartyExtractor } from './pillars/p3-third-party';
import { runP4InstrumentExtractor } from './pillars/p4-instrument';
import { runClarificationDocumentExtractor, runP5KycLegalExtractor } from './pillars/p5-kyc-clarification';
import { runP6EnamiExtractor } from './pillars/p6-enami';
import { runP7OtherBuyersExtractor } from './pillars/p7-other-buyers';
import { evaluateOfftakeCrossCheckFlags } from './pillars/offtake-crosscheck';
import {
    PILLAR_AGENT_REGISTRY,
    resolvePillarAgentByCategory,
    type PillarAgentMetadata,
    type PillarId,
} from './pillars/registry';
import {
    BuyerContractAdaptiveAiSchema,
    ClarificationDocumentAiSchema,
    EnamiDocumentAiSchema,
    HybridInstrumentAiSchema,
    HybridThirdPartyAiSchema,
    LegalStructuredExtractionAiSchema,
    P1CdvOnlyAiSchema,
    P2TgrOnlyAiSchema,
    sanitizeMiningExtractionRawPayload,
    TgrPatentProposalSchema,
    type ClarificationExtractionBlock,
    type ExtractedLocationHints,
    type LegalDeterministicValidationReport,
    type LegalProposedField,
    type MiningDocumentExtractionContext,
    type MiningDocumentExtractionResult,
    type TgrPatentProposal,
} from './pillars/schemas';
import {
    detectRepeatedInstitutionalLines,
    extractElevationMetersFromText,
    hasMajorityVisualFirstPages,
    isPageVisualFirst,
    parseChileanUtmFlexible,
    rehydrateAndSanitizeLocationHints,
    SEGMENTED_WINDOWING_VERSION,
    shouldUseSegmentedPdfWindows,
    SINGLE_PASS_MAX_SCANNED_PAGES,
    stripRepeatedInstitutionalLinesFromPageText,
    type MiningExtractionSanitizeMode,
} from './pillars/shared';
import * as wgs84ProjectionModule from '../geo/wgs84UtmProjection';

export {
    BuyerContractAdaptiveAiSchema,
    ClarificationDocumentAiSchema,
    EnamiDocumentAiSchema,
    HybridInstrumentAiSchema,
    HybridThirdPartyAiSchema,
    LegalStructuredExtractionAiSchema,
    P1CdvOnlyAiSchema,
    P2TgrOnlyAiSchema,
    PILLAR_AGENT_REGISTRY,
    resolvePillarAgentByCategory,
    TgrPatentProposalSchema,
    detectTgrDocumentSubtype,
    enrichTgrPatentFromRawText,
    evaluateCdvFreshnessStatus,
    evaluateOfftakeCrossCheckFlags,
    rehydrateAndSanitizeLocationHints,
    sanitizeMiningExtractionRawPayload,
    type ClarificationExtractionBlock,
    type ExtractedLocationHints,
    type LegalDeterministicValidationReport,
    type LegalProposedField,
    type MiningDocumentExtractionContext,
    type MiningDocumentExtractionResult,
    type MiningExtractionSanitizeMode,
    type PillarAgentMetadata,
    type PillarId,
    type TgrPatentProposal,
};

/**
 * MINING LEGAL DOCUMENT EXTRACTOR SERVICE v3.0 (Orquestador Modular P1..P7 + Ventanas Segmentadas)
 *
 * Pipeline soberano Ley N° 21.719 / Paid-Tier CDPA Zero-Training:
 * 1. Compuerta Nivel 0 (`ResilientAIClient.decide()` con `bypassCache: true`, `TENANT_PRIVATE`)
 *    para clasificar el PDF dentro de las 14 categorías legales/comerciales mineras de Chile.
 * 2. Eliminación de truncamientos duros (40 págs / 90k chars / 8 págs escaneadas):
 *    - Documentos `> 12` páginas, `> 8` páginas escaneadas o `> 90k` caracteres se procesan por
 *      **ventanas segmentadas** (`pdf-lib`, 12 páginas por sub-PDF) como `application/pdf` nativo
 *      multimodal vía `ResilientAIClient.generateStructured`, combinando resultados desde folio 1
 *      hasta notaría/cierre y anexos.
 * 3. Aislamiento estricto por pilar (`P1..P7`):
 *    - `P1_CDV`: Conservador de Minas (`concessions[]`, `gravamenes[]`, `cdvIssueDate`, `utmVertices[]`),
 *      sin heredar RUT desde TGR ni datos de terceros.
 *    - `P2_TGR_DUAL`: `COMPROBANTE_TRANSACCION` vs `CERTIFICADO_PAGO`, `enrichTgrPatentFromRawText`
 *      sobre texto nativo y OCR de escaneados, años bisiestos reales (29 feb).
 *    - `P3_THIRD_PARTY`: 100% de páginas, puebla `structuredProposal.thirdPartyContract` directamente
 *      (+ compatibilidad `tenure`), sin fallback hacia CDV.
 *    - `P4_INSTRUMENT`: `PEC` / `DECLARACION_MINERA` con derivación `deriveInstrumentExpiryDate`,
 *      cosecha visual CAS y metadatos completos (`rolNacionalMinero`, `concessionsCovered`, etc.).
 *    - `P6_ENAMI`: `ENAMI_PADRON`, `ENAMI_CONTRACT`, `ENAMI_CERTIFICATE`, `ENAMI_ANEXO` con
 *      `structuredProposal.enamiPadron` completo + `criticalFacts[]` / `privateEconomicFacts[]`.
 *    - `P7_OTHER_BUYERS`: `PRIVATE_BUYER_CONTRACT` y `MAQUILA_AGREEMENT` dinámico sin formato fijo,
 *      aislando precios/tarifas USD/TMS/TC/RC/anticipos estrictamente en `privateEconomicFacts[]`.
 */

const ENAMI_CATEGORIES = new Set<MiningDocumentCategory>([
    'ENAMI_PADRON',
    'ENAMI_CONTRACT',
    'ENAMI_CERTIFICATE',
    'ENAMI_ANEXO',
]);

const OTHER_BUYER_CATEGORIES = new Set<MiningDocumentCategory>([
    'PRIVATE_BUYER_CONTRACT',
    'MAQUILA_AGREEMENT',
]);

const HYBRID_INSTRUMENT_CATEGORIES = new Set<MiningDocumentCategory>([
    'RES_SERNAGEOMIN_DM',
    'RES_SERNAGEOMIN_PM',
]);

const DOCUMENT_CATEGORY_CRITERIA: Record<MiningDocumentCategory, string> = {
    CARPETA_SII:
        'Carpeta Tributaria Electrónica SII o e-RUT de empresa chilena (giros, inicio de actividades, domicilio tributario).',
    PODERES_RES_CBR:
        'Escritura o certificado de vigencia societaria y poderes (RES Tu Empresa en un Día Ley 20.659 con CVE, o CBR).',
    CDV: 'Certificado de Dominio Vigente (o Hipotecas/Mensura) del Conservador de Minas chileno (fojas, número, año, concesión).',
    CONTRATO_TERCERO:
        'Contrato notariado habilitante de terceros: arriendo, subarriendo, compraventa, promesa de compraventa, cesión, opción de compra Art. 169, pirquén, usufructo, comodato o mandato minero.',
    RES_SERNAGEOMIN_DM:
        'Resolución Exenta de Declaración Minera SERNAGEOMIN (<= 1.000 tpm, DS 132 Título XV / D.S. 1/2024) o Aviso Art. 21.',
    RES_SERNAGEOMIN_PM:
        'Resolución Exenta SERNAGEOMIN de PEC, Proyecto de Explotación, Proyecto Minero Menor (1.001-5.000 tpm), Método de Explotación, Plan de Cierre (Ley 20.551) o RCA ambiental.',
    PATENTE_TGR:
        'Comprobante de pago de Patente Minera en Tesorería General de la República (TGR / Formulario 40) o nómina rebaja art. 142 bis/ter.',
    ENAMI_PADRON:
        'Certificado o resolución de Padrón Minero ENAMI (Ventanilla Minera/Kairos, vigencia semestral, cupo TMS/mes, plantas).',
    ENAMI_CONTRACT: 'Contrato escrito de compraventa de minerales, tarifa especial o maquila suscrito con ENAMI.',
    ENAMI_CERTIFICATE:
        'Certificado oficial emitido por ENAMI o requerido para inscripción/renovación en Padrón ENAMI (vigencia padrón, certificado pre-1983, habilitación Kairos).',
    ENAMI_ANEXO:
        'Anexo modificatorio, ampliación de cupo, incorporación de transportistas/plantas o adenda de contrato/padrón ENAMI.',
    PRIVATE_BUYER_CONTRACT:
        'Contrato de compra/venta de mineral, concentrado o precipitado con poder de compra privado, trader o fundición.',
    MAQUILA_AGREEMENT: 'Contrato de procesamiento o maquila en planta de beneficio de terceros.',
    OTRO: 'Otro documento minero, técnico o comercial que no encaja exactamente en las categorías anteriores.',
};

export function buildPillarExtractionCacheDocId(params: {
    casSha256: string;
    agentId: string;
    agentVersion: string;
    documentCategory: string;
    slotHint?: string | null;
    harvestVisuals?: boolean;
    windowingVersion?: string;
}): string {
    const normalizeToken = (val: string | null | undefined, fallback: string) =>
        String(val || fallback)
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, '_')
            .replace(/^_+|_+$/g, '') || fallback;

    const sha = normalizeToken(params.casSha256, 'nosha');
    const agent = normalizeToken(params.agentId, 'agent');
    const ver = normalizeToken(params.agentVersion, 'v1');
    const cat = normalizeToken(params.documentCategory, 'otro');
    const slot = normalizeToken(params.slotHint, 'noslot');
    const vis = params.harvestVisuals === false ? 'vis0' : 'vis1';
    const winVer = normalizeToken(params.windowingVersion, SEGMENTED_WINDOWING_VERSION);
    return `${sha}_${agent}_${ver}_${cat}_${slot}_${vis}_${winVer}`;
}

export class MiningLegalDocumentExtractorService {
    /**
     * Compuerta Nivel 0 (`ResilientAIClient.decide()` con `bypassCache: true`, `TENANT_PRIVATE`):
     * Clasifica el documento PDF en una de las 14 categorías legales/mineras de Chile.
     */
    public static async classifyDocument(params: {
        tenantId: string;
        pages: ExtractedPdfPageText[];
        scannedPreviewMedia: InlineMediaPart[];
        originalFilename?: string;
        hintCategory?: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL';
    }): Promise<{
        category: MiningDocumentCategory;
        confidence: number;
        engineUsed: string;
    }> {
        const safeHintCategory: MiningDocumentCategory | undefined =
            params.hintCategory && params.hintCategory !== 'ACLARACION_DOCUMENTAL'
                ? params.hintCategory
                : undefined;
        const repeatedLines = detectRepeatedInstitutionalLines(params.pages);
        const previewNativeText = params.pages
            .slice(0, 4)
            .map((p) => {
                if (isPageVisualFirst(p, repeatedLines, params.pages.length)) {
                    return '';
                }
                const cleaned =
                    repeatedLines.size > 0
                        ? stripRepeatedInstitutionalLinesFromPageText(p.text, repeatedLines).cleanedText
                        : p.text;
                return cleaned.trim() ? `[PAG ${p.pageNumber}]\n${cleaned.slice(0, 2200)}` : '';
            })
            .filter(Boolean)
            .join('\n\n')
            .trim();

        const tokenizer = createEphemeralLegalTokenizer();
        try {
            const tokenizedPreview = previewNativeText
                ? tokenizer.tokenize(previewNativeText).tokenizedText
                : '';

            const filenameLine = params.originalFilename
                ? `Nombre de archivo (referencial): ${params.originalFilename.slice(0, 120)}`
                : '';
            const inputText = [filenameLine, tokenizedPreview].filter(Boolean).join('\n\n').slice(0, 12_000);

            const decisionMedia =
                params.scannedPreviewMedia.length > 0
                    ? params.scannedPreviewMedia.slice(0, 2).map((m) => ({
                          mimeType: m.mimeType,
                          dataBase64: m.dataBase64,
                          resolution: 'medium' as const,
                      }))
                    : undefined;

            const decisionRes = await ResilientAIClient.decide({
                module: 'core',
                tenantId: params.tenantId,
                dataClassification: 'TENANT_PRIVATE',
                countryCode: 'CL',
                bypassCache: true,
                inputText: inputText || 'Documento PDF escaneado adjunto (evaluar páginas renderizadas).',
                media: decisionMedia,
                questions: {
                    document_category: {
                        type: 'choice',
                        instructions:
                            'Clasifica este documento legal, regulatorio o comercial minero de Chile exactamente en una de las categorías disponibles.',
                        criteria: DOCUMENT_CATEGORY_CRITERIA,
                    },
                },
            });

            const answer = decisionRes.answers.document_category;
            if (answer && answer.type === 'choice') {
                const parsedCat = MiningDocumentCategorySchema.safeParse(answer.choice);
                if (parsedCat.success) {
                    const conf = Number(answer.confidence || 0);
                    if (parsedCat.data === 'OTRO' && safeHintCategory && conf < 0.65) {
                        return {
                            category: safeHintCategory,
                            confidence: conf,
                            engineUsed: decisionRes.engineUsed,
                        };
                    }
                    return {
                        category: parsedCat.data,
                        confidence: conf,
                        engineUsed: decisionRes.engineUsed,
                    };
                }
            }

            return {
                category: safeHintCategory || 'OTRO',
                confidence: 0.5,
                engineUsed: decisionRes.engineUsed,
            };
        } finally {
            tokenizer.destroy();
        }
    }

    /**
     * Pipeline principal de extracción soberana sobre un buffer PDF ya digerido en CAS.
     * Procesa el 100% de páginas sin truncamientos de 40 págs / 90k chars / 8 págs escaneadas.
     */
    public static async extractFromPdfBuffer(
        pdfBuffer: Buffer,
        ctx: MiningDocumentExtractionContext & { db?: any; forceReextract?: boolean }
    ): Promise<MiningDocumentExtractionResult> {
        const inspectCap =
            typeof ctx.maxPages === 'number' && Number.isFinite(ctx.maxPages) && ctx.maxPages > 0
                ? Math.floor(ctx.maxPages)
                : undefined;
        const pages = await extractPdfPageTexts(pdfBuffer, inspectCap, DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS);

        const repeatedLines = detectRepeatedInstitutionalLines(pages);
        const visualFirstPages = pages.filter((p) => isPageVisualFirst(p, repeatedLines, pages.length));
        const nativePages = pages.filter((p) => !isPageVisualFirst(p, repeatedLines, pages.length));
        const scannedPages = pages.filter(
            (p) => p.isScannedCandidate || isPageVisualFirst(p, repeatedLines, pages.length)
        );
        const majorityVisualFirst = hasMajorityVisualFirstPages(pages);

        const rawNativeCombined = pages
            .filter((p) => p.text.trim().length > 0)
            .map((p) => `--- PAGINA ${p.pageNumber} ---\n${p.text}`)
            .join('\n\n');

        const willUseSegmentedWindows = shouldUseSegmentedPdfWindows(pages, rawNativeCombined.length);

        // Para clasificación Nivel 0 y documentos cortos/visual-first, renderizar PNGs
        const previewScannedSubset = willUseSegmentedWindows
            ? (visualFirstPages.length > 0 ? visualFirstPages : pages).slice(0, 2)
            : scannedPages.slice(0, SINGLE_PASS_MAX_SCANNED_PAGES);

        const renderedScannedMedia: InlineMediaPart[] = [];
        for (const sp of previewScannedSubset) {
            const rendered = await renderPdfPageToPng(pdfBuffer, sp.pageIndex, DEFAULT_LEGAL_SCAN_DPI);
            if (rendered && rendered.pngBuffer.length > 0) {
                renderedScannedMedia.push({
                    mimeType: 'image/png',
                    dataBase64: rendered.pngBuffer.toString('base64'),
                });
            }
        }

        if (pages.length === 0) {
            const firstPage = await renderPdfPageToPng(pdfBuffer, 0, DEFAULT_LEGAL_SCAN_DPI);
            if (firstPage && firstPage.pngBuffer.length > 0) {
                renderedScannedMedia.push({
                    mimeType: 'image/png',
                    dataBase64: firstPage.pngBuffer.toString('base64'),
                });
            }
        }

        const isClarificationHint = ctx.hintCategory === 'ACLARACION_DOCUMENTAL';
        const classification = isClarificationHint
            ? {
                  category: 'OTRO' as MiningDocumentCategory,
                  confidence: 1,
                  engineUsed: 'CLARIFICATION_DOCUMENT_HINT',
              }
            : await this.classifyDocument({
                  tenantId: ctx.tenantId,
                  pages,
                  scannedPreviewMedia: renderedScannedMedia,
                  originalFilename: ctx.originalFilename,
                  hintCategory: ctx.hintCategory,
              });

        const documentCategory = classification.category;
        const casMetadata = {
            casSha256: ctx.casSha256,
            downloadUrl: ctx.downloadUrl,
            originalFilename: ctx.originalFilename,
            originalBytes: ctx.originalBytes,
            optimizedBytes: ctx.optimizedBytes,
            savingsPct: ctx.savingsPct,
            accessTier: ctx.accessTier || ('CONTRACTUAL_PRIVATE' as MediaAccessTier),
        };

        const tokenizer = createEphemeralLegalTokenizer();

        try {
            const fullTokenCount = rawNativeCombined
                ? tokenizer.tokenize(rawNativeCombined).tokenCount
                : 0;

            const pageStats = {
                totalPages: Math.max(pages.length, renderedScannedMedia.length),
                nativeTextPages: nativePages.length,
                scannedPagesRendered: willUseSegmentedWindows
                    ? Math.max(scannedPages.length, visualFirstPages.length)
                    : renderedScannedMedia.length,
                tokenizedPiiCount: fullTokenCount,
            };

            const applyDeterministicUtmFallback = (
                res: MiningDocumentExtractionResult
            ): MiningDocumentExtractionResult => {
                // Los comprobantes/certificados tributarios TGR nunca contienen coordenadas geodésicas UTM
                if (res.documentCategory === 'PATENTE_TGR') {
                    return res;
                }
                const hints = res.locationHints;
                const hasExactCoords = Boolean(
                    (typeof hints?.eastingM === 'number' && typeof hints?.northingM === 'number') ||
                        (typeof hints?.lat === 'number' && typeof hints?.lng === 'number') ||
                        (Array.isArray(hints?.utmVertices) && hints.utmVertices.length > 0)
                );
                if (hasExactCoords) return res;

                const cleanCorpus = [
                    majorityVisualFirst ? '' : rawNativeCombined,
                    res.executiveSummary || '',
                    ...(res.criticalFacts || []).map((f) => `${f.label}: ${f.value} ${f.verbatimExcerpt}`),
                    ...(res.additionalFacts || []).map((f) => `${f.label}: ${f.value} ${f.verbatimExcerpt}`),
                    ...(res.proposedFields || []).map((f) => `${f.label}: ${f.value} ${f.verbatimExcerpt}`),
                ]
                    .filter(Boolean)
                    .join('\n');
                if (!cleanCorpus.trim()) return res;

                const regionHint = hints?.region || ctx.project?.region || null;
                const extractAllFn = (wgs84ProjectionModule as Record<string, any>)
                    .extractAllChileanUtmCandidates;
                let rescuedVertices: Array<{
                    label?: string;
                    kind?: string;
                    eastingM: number;
                    northingM: number;
                    zone?: string;
                    datum?: string;
                    elevationM?: number | null;
                    sourcePage?: number | null;
                }> = [];

                if (typeof extractAllFn === 'function') {
                    try {
                        const cands = extractAllFn(cleanCorpus, { hintRegion: regionHint });
                        if (Array.isArray(cands) && cands.length > 0) {
                            rescuedVertices = cands
                                .filter(
                                    (c: any) =>
                                        typeof c?.eastingM === 'number' &&
                                        typeof c?.northingM === 'number' &&
                                        c.eastingM >= 100_000 &&
                                        c.eastingM <= 900_000 &&
                                        c.northingM >= 1_000_000 &&
                                        c.northingM <= 10_000_000
                                )
                                .slice(0, 40)
                                .map((c: any, idx: number) => ({
                                    label: c.label || `UTM_${idx + 1}`,
                                    kind: c.kind || 'TEXT_FALLBACK',
                                    eastingM: c.eastingM,
                                    northingM: c.northingM,
                                    zone: `${c.zone || 19}${c.hemisphere === 'N' ? 'N' : 'S'}`,
                                    datum: c.datum === 'SIRGAS_CHILE' ? 'SIRGAS-Chile' : c.datum || 'WGS84',
                                }));
                        }
                    } catch {
                        // noop
                    }
                }

                const parsedSingle = parseChileanUtmFlexible(cleanCorpus, regionHint);
                const rescuedElevation =
                    hints?.elevationM ?? extractElevationMetersFromText(cleanCorpus) ?? null;

                if (!parsedSingle && rescuedVertices.length === 0 && rescuedElevation === null) {
                    return res;
                }

                const nextHints = rehydrateAndSanitizeLocationHints(
                    {
                        ...(hints || {}),
                        ...(parsedSingle
                            ? {
                                  eastingM: parsedSingle.eastingM,
                                  northingM: parsedSingle.northingM,
                                  utmZone: parsedSingle.zone,
                                  datum:
                                      parsedSingle.datum === 'SIRGAS_CHILE'
                                          ? 'SIRGAS-Chile'
                                          : parsedSingle.datum,
                              }
                            : {}),
                        ...(rescuedVertices.length > 0 ? { utmVertices: rescuedVertices } : {}),
                        ...(rescuedElevation !== null ? { elevationM: rescuedElevation } : {}),
                    },
                    regionHint,
                    cleanCorpus
                );

                return nextHints ? { ...res, locationHints: nextHints } : res;
            };

            const hintCat: MiningDocumentCategory | undefined =
                ctx.hintCategory && ctx.hintCategory !== 'ACLARACION_DOCUMENTAL'
                    ? ctx.hintCategory
                    : undefined;

            const resolvedCategory: MiningDocumentCategory =
                documentCategory === 'OTRO' && hintCat
                    ? hintCat
                    : ctx.slotHint &&
                      /CERTIFICADO_PAGO|COMPROBANTE_TRANSACCION|P2_TGR/i.test(ctx.slotHint) &&
                      documentCategory === 'OTRO'
                    ? 'PATENTE_TGR'
                    : documentCategory;

            const isClarificationDocument =
                isClarificationHint ||
                (documentCategory === 'OTRO' && ctx.hintCategory === 'ACLARACION_DOCUMENTAL');

            const agentMeta = resolvePillarAgentByCategory(resolvedCategory);
            const cacheCategoryKey = isClarificationDocument ? 'ACLARACION_DOCUMENTAL' : resolvedCategory;
            const cacheDb = ctx.db;
            const cacheDocId =
                ctx.tenantId && ctx.casSha256
                    ? buildPillarExtractionCacheDocId({
                          casSha256: ctx.casSha256,
                          agentId: agentMeta.id,
                          agentVersion: agentMeta.version,
                          documentCategory: cacheCategoryKey,
                          slotHint: ctx.slotHint,
                          harvestVisuals: ctx.harvestVisuals,
                          windowingVersion: SEGMENTED_WINDOWING_VERSION,
                      })
                    : null;
            const cacheRef =
                cacheDb && typeof cacheDb.collection === 'function' && cacheDocId
                    ? cacheDb
                          .collection('accounts')
                          .doc(ctx.tenantId)
                          .collection('pillar_extraction_cache')
                          .doc(cacheDocId)
                    : null;

            const tryReadCache = async (): Promise<MiningDocumentExtractionResult | null> => {
                if (!cacheRef || ctx.forceReextract) return null;
                try {
                    const snap = await cacheRef.get();
                    if (!snap?.exists) return null;
                    const cached = snap.data()?.result;
                    if (!cached || typeof cached !== 'object') return null;
                    return cached as MiningDocumentExtractionResult;
                } catch (cacheErr) {
                    console.warn('[MINING-EXTRACTOR] Advertencia lectura caché SHA-256:', cacheErr);
                    return null;
                }
            };

            const tryWriteCache = async (
                result: MiningDocumentExtractionResult
            ): Promise<MiningDocumentExtractionResult> => {
                if (!cacheRef) return result;
                try {
                    await cacheRef.set(
                        {
                            tenantId: ctx.tenantId,
                            casSha256: ctx.casSha256.toLowerCase(),
                            pillarId: agentMeta.id,
                            agentVersion: agentMeta.version,
                            documentCategory: cacheCategoryKey,
                            slotHint: ctx.slotHint || null,
                            harvestVisuals: ctx.harvestVisuals !== false,
                            windowingVersion: SEGMENTED_WINDOWING_VERSION,
                            schemaName: agentMeta.schemaName,
                            cachedAt: new Date().toISOString(),
                            result,
                        },
                        { merge: true }
                    );
                } catch (cacheErr) {
                    console.warn('[MINING-EXTRACTOR] Advertencia escritura caché SHA-256:', cacheErr);
                }
                return result;
            };

            const cachedHit = await tryReadCache();
            if (cachedHit) {
                return cachedHit;
            }

            if (isClarificationDocument) {
                return tryWriteCache(
                    applyDeterministicUtmFallback(
                        await runClarificationDocumentExtractor({
                            pdfBuffer,
                            pages,
                            singlePassMedia: renderedScannedMedia,
                            rawNativeCombined,
                            tokenizer,
                            ctx,
                            classification,
                            casMetadata,
                            pageStats,
                        })
                    )
                );
            }

            // ── PILAR P6: AGENTE ESPECIAL ENAMI (`ENAMI_PADRON`, `ENAMI_CONTRACT`, `ENAMI_CERTIFICATE`, `ENAMI_ANEXO`) ──
            if (ENAMI_CATEGORIES.has(resolvedCategory)) {
                return tryWriteCache(
                    applyDeterministicUtmFallback(
                        await runP6EnamiExtractor({
                            pdfBuffer,
                            pages,
                            singlePassMedia: renderedScannedMedia,
                            rawNativeCombined,
                            tokenizer,
                            ctx,
                            effectiveCategory: resolvedCategory,
                            classification,
                            casMetadata,
                            pageStats,
                        })
                    )
                );
            }

            // ── PILAR P7: OTROS PODERES DE COMPRA / MAQUILA SIN FORMATO FIJO ──
            if (OTHER_BUYER_CATEGORIES.has(resolvedCategory)) {
                return tryWriteCache(
                    applyDeterministicUtmFallback(
                        await runP7OtherBuyersExtractor({
                            pdfBuffer,
                            pages,
                            singlePassMedia: renderedScannedMedia,
                            rawNativeCombined,
                            tokenizer,
                            ctx,
                            effectiveCategory: resolvedCategory,
                            classification,
                            casMetadata,
                            pageStats,
                        })
                    )
                );
            }

            // ── PILAR P3: CONTRATO / TÍTULO NOTARIADO DE TERCEROS (100% PÁGINAS, SIN FALLBACK A CDV) ──
            if (resolvedCategory === 'CONTRATO_TERCERO') {
                return tryWriteCache(
                    applyDeterministicUtmFallback(
                        await runP3ThirdPartyExtractor({
                            pdfBuffer,
                            pages,
                            singlePassMedia: renderedScannedMedia,
                            rawNativeCombined,
                            tokenizer,
                            ctx,
                            classification,
                            casMetadata,
                            pageStats,
                        })
                    )
                );
            }

            // ── PILAR P4: INSTRUMENTO SERNAGEOMIN (PEC / DECLARACIÓN MINERA + COSECHA VISUAL) ──
            if (HYBRID_INSTRUMENT_CATEGORIES.has(resolvedCategory)) {
                return tryWriteCache(
                    applyDeterministicUtmFallback(
                        await runP4InstrumentExtractor({
                            pdfBuffer,
                            pages,
                            singlePassMedia: renderedScannedMedia,
                            rawNativeCombined,
                            tokenizer,
                            ctx,
                            effectiveCategory: resolvedCategory,
                            classification,
                            casMetadata,
                            pageStats,
                        })
                    )
                );
            }

            // ── PILAR P2: PATENTE MINERA TGR DUAL (CERTIFICADO_PAGO vs COMPROBANTE_TRANSACCION) ──
            if (resolvedCategory === 'PATENTE_TGR') {
                return tryWriteCache(
                    applyDeterministicUtmFallback(
                        await runP2TgrDualExtractor({
                            pdfBuffer,
                            pages,
                            singlePassMedia: renderedScannedMedia,
                            rawNativeCombined,
                            tokenizer,
                            ctx,
                            classification,
                            casMetadata,
                            pageStats,
                        })
                    )
                );
            }

            // ── PILAR P1: CERTIFICADO DE DOMINIO VIGENTE (CDV CONSERVADOR DE MINAS) ──
            if (resolvedCategory === 'CDV') {
                return tryWriteCache(
                    applyDeterministicUtmFallback(
                        await runP1CdvExtractor({
                            pdfBuffer,
                            pages,
                            singlePassMedia: renderedScannedMedia,
                            rawNativeCombined,
                            tokenizer,
                            ctx,
                            classification,
                            casMetadata,
                            pageStats,
                        })
                    )
                );
            }

            // ── PILAR P5: KYC / CARPETA SII / PODERES RES-CBR / OTRO ──
            return tryWriteCache(
                applyDeterministicUtmFallback(
                    await runP5KycLegalExtractor({
                        pdfBuffer,
                        pages,
                        singlePassMedia: renderedScannedMedia,
                        rawNativeCombined,
                        tokenizer,
                        ctx,
                        documentCategory: resolvedCategory,
                        classification,
                        casMetadata,
                        pageStats,
                    })
                )
            );
        } finally {
            tokenizer.destroy();
        }
    }
}
