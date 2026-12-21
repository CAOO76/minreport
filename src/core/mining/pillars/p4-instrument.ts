import {
    computeEffectiveLegalExpiryDate,
    InstrumentDigestSchema,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type ExtractedProjectMedia,
    type InstrumentDigest,
    type MiningDocumentCategory,
} from '../../../contracts/mining-projects.contracts';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { PdfVisualHarvester } from '../../media/PdfVisualHarvester';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { type InlineMediaPart } from '../../resilient-ai-client';
import {
    deriveInstrumentExpiryDate,
    formatIsoToChileanDateDdMmYyyy,
} from '../ChileanLegalDateParser';
import {
    HybridInstrumentAiSchema,
    type MiningDocumentExtractionContext,
    type MiningDocumentExtractionResult,
} from './schemas';
import {
    buildFindingFromCrossCheckFlag,
    buildMissingCriticalFinding,
    deduplicatePillarFindings,
} from './registry';
import {
    canonicalizeConcessionsCovered,
    enrichDeadlinesWithEvidenceRef,
    enrichFactsWithEvidenceRef,
    extractElevationMetersFromText,
    extractRolAndSurfaceFromFacts,
    normalizeIsoDateOrNull,
    parseDateMs,
    rehydrateAndSanitizeLocationHints,
    runSegmentedOrSingleStructuredExtraction,
    stripAccentsUpper,
} from './shared';

const FACT_STOPWORDS = new Set([
    'para', 'como', 'desde', 'hasta', 'sobre', 'entre', 'donde', 'tiene', 'debe', 'este', 'esta',
    'estos', 'estas', 'todo', 'toda', 'todos', 'todas', 'según', 'segun', 'tipo', 'valor', 'dato',
    'datos', 'ficha', 'faena', 'mina', 'minero', 'minera', 'proyecto', 'documento', 'pagina',
    'resolución', 'resolucion', 'exenta', 'chile', 'sernageomin', 'general', 'anexo',
]);

const CRITICAL_SHORT_TECH_TOKENS = new Set([
    'utm', 'rol', 'pec', 'cu', 'au', 'ag',
    'l1', 'l2', 'l3', 'l4', 'l5', 'l6',
    'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9',
]);

function normalizeAffinityTokens(input: string): Set<string> {
    const tokens = String(input || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(/\s+/)
        .filter(
            (t) =>
                (t.length >= 4 || CRITICAL_SHORT_TECH_TOKENS.has(t)) &&
                !FACT_STOPWORDS.has(t)
        );
    return new Set(tokens);
}

function normalizeDeadlineLabelKey(label: string): string {
    return stripAccentsUpper(label)
        .replace(/[^A-Z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function hasEquivalentDeadline(
    deadlines: readonly DynamicExtractedDeadline[],
    label: string,
    dueDate: string
): boolean {
    const targetKey = normalizeDeadlineLabelKey(label);
    return deadlines.some(
        (d) => d.dueDate === dueDate && normalizeDeadlineLabelKey(d.label) === targetKey
    );
}

const CLASS_AFFINITY_PATTERNS: Record<string, RegExp> = {
    SITE_LOCATION_MAP: /(?:ubicaci|poligon|vertice|coordenada|utm|mensura|lindero|acceso|mapa|ruta|camino|comuna|pertenencia)/i,
    LOCATION_MAP: /(?:ubicaci|poligon|vertice|coordenada|utm|mensura|lindero|acceso|mapa|ruta|camino|comuna|pertenencia)/i,
    MINE_LAYOUT_PLAN: /(?:planta|layout|labor|rajo|rampa|pique|botadero|instalaci|cancha|polvorin|campamento|galeri)/i,
    PLAN_LAYOUT: /(?:planta|layout|labor|rajo|rampa|pique|botadero|instalaci|cancha|polvorin|campamento|galeri)/i,
    CLOSURE_PLAN: /(?:cierre|berma|20\.?551|estabilidad|senaletica|abandono|garantia)/i,
    CROSS_SECTION: /(?:perfil|corte|talud|banco|secci|geologi|manto|subterran)/i,
    PROCESS_DIAGRAM: /(?:proceso|flujo|diagrama|circuito|ventilaci|tronadura|chancado|lixivi|planta\s+de)/i,
    SITE_PHOTO: /(?:foto|fotografi|terreno|portal|boca\s*mina|frente|acopio|imagen)/i,
};

/**
 * Elimina referencias normativas históricas (ej. D.S. 132/2004, D.S. 72/1985, D.S. 248/2006,
 * D.S. 41/2012, D.S. N° 1/2024, Ley 20.551, Ley 18.248, Ley 19.880, Ley 17.798, D.L. 3.525/1980, D.S. 40)
 * para evitar que sus fechas contaminen la vigencia propia del instrumento.
 */
export function stripHistoricalStatutoryCitations(rawText: string): string {
    if (!rawText) return '';
    return String(rawText)
        .replace(
            /\b(?:D\.?\s*S\.?|Decreto\s+Supremo)\s*(?:N[°º]?\s*)?(?:132|72|248|41|1|40|594|148)\s*(?:\/\s*\d{2,4}|\s+de(?:l)?\s+\d{4})?(?:\s+del?\s+Ministerio\s+de\s+Miner[ií]a)?/gi,
            '[NORMA_CITADA]'
        )
        .replace(
            /\b(?:D\.?\s*L\.?|Decreto\s+Ley)\s*(?:N[°º]?\s*)?(?:3\.?525)(?:\s*(?:\/\s*\d{2,4}|\s+de(?:l)?\s+\d{4}))?/gi,
            '[DECRETO_LEY_CITADO]'
        )
        .replace(
            /\bLey\s*(?:N[°º]?\s*)?(?:20\.?551|18\.?248|19\.?300|19\.?880|17\.?798|20\.?659|21\.?719|19\.?628)(?:\s*(?:\/\s*\d{2,4}|\s+de(?:l)?\s+\d{4}))?/gi,
            '[LEY_CITADA]'
        )
        .replace(
            /\bC[oó]digo\s+de\s+Miner[ií]a(?:\s+de\s+\d{4})?/gi,
            '[CODIGO_CITADO]'
        );
}

/**
 * Vincula medios visuales a hechos por afinidad semántica (`factKeywords`, `caption`, `mediaClass`)
 * usando `sourcePage` solo como desempate cuando existe afinidad real (prohibido join ciego por página).
 */
export function computeLinkedMediaIdsForFact(
    fact: Pick<DynamicContractFact, 'section' | 'label' | 'value' | 'verbatimExcerpt' | 'sourcePage'>,
    mediaItems: ExtractedProjectMedia[]
): string[] {
    if (!Array.isArray(mediaItems) || mediaItems.length === 0) return [];
    const factText = `${fact.section || ''} ${fact.label || ''} ${fact.value || ''} ${fact.verbatimExcerpt || ''}`;
    const factNormalized = factText
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
    const factTokens = normalizeAffinityTokens(factText);
    if (factTokens.size === 0) return [];

    const scored: Array<{ mediaId: string; score: number }> = [];
    for (const m of mediaItems) {
        if (!m?.mediaId) continue;
        let score = 0;

        // 1) Coincidencia directa con `factKeywords` (+3 por keyword)
        const kwList = Array.isArray(m.factKeywords) ? m.factKeywords : [];
        for (const kw of kwList) {
            const kwTokens = normalizeAffinityTokens(kw);
            for (const tk of kwTokens) {
                if (factTokens.has(tk)) {
                    score += 3;
                    break;
                }
            }
        }

        // 2) Coincidencia con tokens del `caption` (+2 por token coincidente, tope +6)
        const captionTokens = normalizeAffinityTokens(m.caption || '');
        let captionHits = 0;
        for (const tk of captionTokens) {
            if (factTokens.has(tk)) {
                captionHits += 1;
                if (captionHits >= 3) break;
            }
        }
        score += captionHits * 2;

        // 3) Afinidad por clase técnica (`mediaClass` / `kind`)
        const classKey = String(m.mediaClass || m.kind || '').toUpperCase();
        const classRegex = CLASS_AFFINITY_PATTERNS[classKey];
        if (classRegex && classRegex.test(factNormalized)) {
            score += 2;
        }

        // Solo considerar `sourcePage` como refuerzo cuando YA existe afinidad semántica/clase
        if (score >= 2) {
            if (typeof m.sourcePage === 'number' && m.sourcePage === fact.sourcePage) {
                score += 1;
            }
            scored.push({ mediaId: m.mediaId, score });
        }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 5).map((entry) => entry.mediaId);
}

const EXPLICIT_PEC_REGEX =
    /\b(?:PLAN\s+DE\s+EXPLOTACION(?:\s+Y\s+CIERRE)?|PROYECTO\s+DE\s+EXPLOTACION(?:\s+Y\s+CIERRE)?|PROYECTO\s+MINERO(?:\s+MENOR)?|METODO\s+DE\s+EXPLOTACION|PEC|P\.E\.C\.?)\b/;

export function hasPositiveExplicitDeclaracionMinera(rawText: string): boolean {
    if (!rawText) return false;
    const normalized = stripAccentsUpper(rawText)
        .replace(
            /\bNO\s+(?:CORRESPONDE\s+A|CONSTITUYE|ES|SE\s+ACOGE\s+A)\s+(?:UNA\s+)?DECLARACION\s+MINERA\b/g,
            ' '
        )
        .replace(
            /\b(?:D\.?\s*S\.?|DECRETO\s+SUPREMO)\s*(?:N[°º]?\s*)?1\s*(?:\/\s*2024|\s+DE(?:L)?\s+2024)[^.\n;]{0,120}\b(?:REGULA|ESTABLECE|CREA|INCORPORA|INTRODUCE|DEFINE|NORMA|REGLAMENTA)\s+(?:LA\s+|EL\s+REGIMEN\s+DE\s+(?:LA\s+)?)?DECLARACION\s+MINERA\b/g,
            ' '
        )
        .replace(
            /\bQUE\s+(?:REGULA|ESTABLECE|CREA|INCORPORA|INTRODUCE|DEFINE|NORMA|REGLAMENTA)\s+(?:LA\s+|EL\s+REGIMEN\s+DE\s+(?:LA\s+)?)?DECLARACION\s+MINERA\b/g,
            ' '
        );
    return /\bDECLARACION\s+MINERA\b/.test(normalized);
}

export interface ResolvedDocumentInstrumentClassification {
    instrumentCategory: 'PEC' | 'DECLARACION_MINERA';
    regulatoryStage: 'DECLARACION_MINERA' | 'PROYECTO_MINERO_PEQUENA' | 'REGIMEN_GENERAL_MEDIANA';
    documentCategory: 'RES_SERNAGEOMIN_DM' | 'RES_SERNAGEOMIN_PM';
    closurePlanType: 'EXEMPT_DM' | 'SIMPLIFIED' | 'GENERAL' | 'PENDING' | null;
    regulatorySubRegime: string | null;
}

/**
 * Clasificación legal determinista PEC tradicional vs Declaración Minera (D.S. N° 1/2024).
 * Un PEC tradicional aplica a cualquier tonelaje (incluidos <= 1.000 t/mes).
 * `DECLARACION_MINERA` SOLO se asigna con evidencia textual explícita de "Declaración Minera",
 * nunca inferida por `authorizedMonthlyTpm <= 1000` ni por un hint previo `RES_SERNAGEOMIN_DM`.
 */
export function resolveDocumentInstrumentClassification(params: {
    originalDocumentTitle?: string | null;
    summaryTitle?: string | null;
    originalFilename?: string | null;
    executiveSummary?: string | null;
    rawNativeCombined?: string | null;
    criticalFacts?: Array<{
        section?: string;
        label?: string;
        value?: string;
        verbatimExcerpt?: string;
    }>;
    aiInstrumentCategory?: 'PEC' | 'DECLARACION_MINERA' | null;
    aiRegulatoryStage?:
        | 'DECLARACION_MINERA'
        | 'PROYECTO_MINERO_PEQUENA'
        | 'REGIMEN_GENERAL_MEDIANA'
        | null;
    aiClosurePlanType?: 'EXEMPT_DM' | 'SIMPLIFIED' | 'GENERAL' | 'PENDING' | null;
    closurePlanResolution?: string | null;
    regulatorySubRegime?: string | null;
    authorizedMonthlyTpm?: number | null;
}): ResolvedDocumentInstrumentClassification {
    const cleanClosureRes = String(params.closurePlanResolution || '').trim();
    const cleanSubRegime = String(params.regulatorySubRegime || '').trim() || null;

    const titleCorpus = [
        params.originalDocumentTitle,
        params.summaryTitle,
        params.originalFilename,
    ]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join(' ');

    const criticalFactsText = Array.isArray(params.criticalFacts)
        ? params.criticalFacts
              .map((f) =>
                  [f?.section, f?.label, f?.value, f?.verbatimExcerpt]
                      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
                      .join(' ')
              )
              .filter(Boolean)
        : [];

    // Excluir explícitamente `regulatorySubRegime` para evitar auto-confirmar alucinaciones del modelo
    const bodyCorpus = [
        titleCorpus,
        params.executiveSummary,
        params.rawNativeCombined,
        ...criticalFactsText,
    ]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join('\n');

    const titleNorm = stripAccentsUpper(titleCorpus);
    const bodyNorm = stripAccentsUpper(bodyCorpus);

    const titleHasPec = EXPLICIT_PEC_REGEX.test(titleNorm);
    const titleHasDm = hasPositiveExplicitDeclaracionMinera(titleCorpus);
    const bodyHasPec = EXPLICIT_PEC_REGEX.test(bodyNorm);
    const bodyHasDm = hasPositiveExplicitDeclaracionMinera(bodyCorpus);
    const hasRealDocText = bodyCorpus.trim().length > 0;

    let instrumentCategory: 'PEC' | 'DECLARACION_MINERA';
    if (titleHasPec && !titleHasDm) {
        instrumentCategory = 'PEC';
    } else if (titleHasDm && !titleHasPec) {
        instrumentCategory = 'DECLARACION_MINERA';
    } else if (bodyHasPec && !bodyHasDm) {
        instrumentCategory = 'PEC';
    } else if (bodyHasDm && !bodyHasPec) {
        instrumentCategory = 'DECLARACION_MINERA';
    } else if (bodyHasDm && bodyHasPec) {
        if (cleanClosureRes && !titleHasDm) {
            instrumentCategory = 'PEC';
        } else {
            instrumentCategory = params.aiInstrumentCategory || 'PEC';
        }
    } else if (
        params.aiInstrumentCategory === 'DECLARACION_MINERA' &&
        !cleanClosureRes &&
        !hasRealDocText
    ) {
        instrumentCategory = 'DECLARACION_MINERA';
    } else {
        instrumentCategory = 'PEC';
    }

    const tpm =
        typeof params.authorizedMonthlyTpm === 'number' && Number.isFinite(params.authorizedMonthlyTpm)
            ? params.authorizedMonthlyTpm
            : null;

    const regulatoryStage: ResolvedDocumentInstrumentClassification['regulatoryStage'] =
        instrumentCategory === 'DECLARACION_MINERA'
            ? 'DECLARACION_MINERA'
            : params.aiRegulatoryStage && params.aiRegulatoryStage !== 'DECLARACION_MINERA'
            ? params.aiRegulatoryStage
            : tpm !== null && tpm > 5000
            ? 'REGIMEN_GENERAL_MEDIANA'
            : 'PROYECTO_MINERO_PEQUENA';

    const documentCategory: ResolvedDocumentInstrumentClassification['documentCategory'] =
        instrumentCategory === 'DECLARACION_MINERA'
            ? 'RES_SERNAGEOMIN_DM'
            : 'RES_SERNAGEOMIN_PM';

    let closurePlanType: ResolvedDocumentInstrumentClassification['closurePlanType'] =
        params.aiClosurePlanType ?? null;
    if (instrumentCategory === 'PEC' && closurePlanType === 'EXEMPT_DM') {
        closurePlanType = cleanClosureRes
            ? tpm !== null && tpm > 10000
                ? 'GENERAL'
                : 'SIMPLIFIED'
            : 'PENDING';
    }

    const regulatorySubRegime =
        instrumentCategory === 'PEC' &&
        cleanSubRegime &&
        hasPositiveExplicitDeclaracionMinera(cleanSubRegime)
            ? null
            : cleanSubRegime;

    return {
        instrumentCategory,
        regulatoryStage,
        documentCategory,
        closurePlanType,
        regulatorySubRegime,
    };
}

export async function runP4InstrumentExtractor(params: {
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

    const truncatedCollections: string[] = Array.isArray(ctx.truncatedCollections)
        ? [...ctx.truncatedCollections]
        : [];

    const [aiRes, visualHarvest] = await Promise.all([
        runSegmentedOrSingleStructuredExtraction({
            tenantId: ctx.tenantId,
            pages,
            pdfBuffer,
            tokenizer,
            singlePassMedia,
            singlePassRawNativeText: rawNativeCombined,
            zodSchema: HybridInstrumentAiSchema,
            gcsUri: ctx.gcsUri,
            windowSize: ctx.windowSize,
            overlap: ctx.overlap,
            maxConcurrentWindows: ctx.maxConcurrentWindows,
            truncatedCollections,
            buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal, isVisualFirst }) =>
                [
                    'Actúa como Ingeniero de Minas Senior y Especialista SERNAGEOMIN / SEIA en Chile (DS 132 modificado por D.S. N° 1/2024, Ley 20.551 Cierre, DS 40 RSEIA). Pilar P4: Instrumento SERNAGEOMIN (PEC tradicional vs Declaración Minera D.S. N° 1/2024).',
                    'REGLAS INVIOLABLES DE AISLAMIENTO P4 (LECTURA VISUAL-FIRST SERNAGEOMIN):',
                    '1. TOLERANCIA CERO A ALUCINACIONES: extrae ÚNICAMENTE hechos reales presentes en el PDF. IGNORA domicilios institucionales de SERNAGEOMIN en pies de página (ej. "Av. Institucional 100 - Ciudad Regional").',
                    '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`).',
                    '3. Clasifica `instrumentCategory` ESTRICTAMENTE por la figura jurídica explícita en el documento: "PEC" cubre todo PEC tradicional (Plan de Explotación y Cierre), Proyecto de Explotación, Proyecto Minero o Método de Explotación de CUALQUIER tonelaje, incluidos <= 1.000 t/mes (ej. 500 t/mes). Usa "DECLARACION_MINERA" (nueva figura D.S. N° 1/2024) ÚNICAMENTE cuando el documento diga textualmente "Declaración Minera", NUNCA solo porque `authorizedMonthlyTpm <= 1000`. Para `regulatoryStage`, usa "DECLARACION_MINERA" solo para DM explícita; para PEC usa "PROYECTO_MINERO_PEQUENA" (<= 5.000 t/mes) o "REGIMEN_GENERAL_MEDIANA" (> 5.000 t/mes). Declara el nombre oficial del instrumento en `originalDocumentTitle` y el sub-régimen en `regulatorySubRegime`.',
                    '4. TABLA DE COORDENADAS UTM Y ALTITUD (LECTURA VISUAL EXHAUSTIVA):',
                    '   - Inspecciona visualmente TODAS las páginas y tablas de ubicación/coordenadas: extrae Boca Mina, vértices del polígono de la concesión (`L1..L6`, `V1..Vn`), campamento, polvorín, botadero, acopio.',
                    '   - Reporta cada punto en `concessionVerticesUtm[]` y `locationHints.utmVertices[]` con `{ label, kind ("BOCA_MINA"|"VERTEX"|"CAMPAMENTO"|"POLVORIN"|"BOTADERO"|"ACOPIO"), eastingM (6 dígitos 100000..900000), northingM (7 dígitos 1000000..10000000), zone ("19S"|"18S"), datum ("PSAD56"|"SAD69"|"WGS84"|"SIRGAS-Chile"; mapea "LA CANOA" a "PSAD56"), elevationM, sourcePage }`.',
                    '   - Reporta la altitud media de la faena en `elevationM` y `locationHints.elevationM` (ej. `1000` para `1.000 m.s.n.m.`) y el sector minero en `locationHints.siteSector` (ej. `SECTOR_EJEMPLO`).',
                    '   - Reporta la coordenada UTM principal (Boca Mina o centro de faena) en `locationHints.eastingM`, `locationHints.northingM`, `locationHints.utmZone`, `locationHints.datum` y `locationHints.utmCoordinate`.',
                    '5. IDENTIFICACIÓN TÉCNICA Y CONCESIONAL: extrae `rolNacionalMinero` (ej. `00000-0000-0`), `surfaceHa` (hectáreas, ej. `100`), `cantidadPertenencias` (entero, ej. `10`), `concessionsCovered[]` (`{concessionName, rolNacionalMinero, surfaceHa}`), `projectCode` (ej. `RPM-00.0_00000`), `mineralTargets[]` (ej. `["Óxidos de cobre"]`), `authorizedMonthlyTpm`, `extractionMethod`, `resolutionNumber`, `resolutionDate`, `notificationDate`, `expiryDate`, `usefulLifeYears`, `rawExpiryText`, `rcaNumber` y `art21NoticeDate`.',
                    '6. PLAN DE CIERRE LEY 20.551 (CRÍTICO): busca en Considerandos y Resuelvos toda referencia a Resolución Exenta que aprueba el Plan de Cierre (ej. `Res. Ex. 001/2020`), extrayendo `closurePlanResolution`, `closurePlanResolutionDate` (`YYYY-MM-DD`), `closurePlanUsefulLifeYears` (años de vida útil del Plan de Cierre, ej. `2`), `closurePlanExpiryDate` (`YYYY-MM-DD` si se indica), `closurePlanType` ("EXEMPT_DM"|"SIMPLIFIED"|"GENERAL"|"PENDING" — usa "EXEMPT_DM" ÚNICAMENTE si es una `DECLARACION_MINERA` explícita, nunca para un PEC tradicional; en Ley 20.551 Procedimiento Simplificado aplica hasta `<= 10.000 t/mes` y `GENERAL` sobre `> 10.000 t/mes`), `closurePlanFinancialGuaranteeClpOrUf` (garantía financiera literal en CLP o UF si existe) y `closurePlanAuditDueDate` (`YYYY-MM-DD` si figura auditoría quinquenal/periódica).',
                    '6b. MODIFICACIONES, PRÓRROGAS Y BASE DE VENCIMIENTO: extrae `amendments[]` (`{ resolutionNumber, resolutionDate, summary, newExpiryDate, newMonthlyTpm, sourcePage }`), `extensions[]` (`{ label, extendedUntilDate, resolutionNumber, sourcePage }`) y `expiryBasis` ("EXPLICITA_RESOLUCION" | "NOTIFICACION" | "INDEFINIDA_CONDICIONADA" | "EXPLICIT_DATE" | "COMPUTED_FROM_USEFUL_LIFE" | "RELATIVE_FROM_NOTIFICATION" | "UNVERIFIED").',
                    '7. COMUNA DECLARADA Y CONDICIONES RESOLUTORIAS: reporta en `siteCommuneDeclared` la comuna declarada en tablas técnicas/ubicación (aunque difiera de la cabecera, ej. `COMUNA_A` vs `COMUNA_B`), y en `contractConditionNote` cualquier cláusula que condicione la vigencia del PEC/DM a la duración del contrato de arriendo o título de tercero.',
                    '8. Redacta `executiveSummary` técnico y conciso (máx. 6 líneas, cero marketing) sintetizando resolución, capacidad mensual/anual, método de explotación, vida útil, mineral objetivo, plan de cierre y condiciones operativas clave.',
                    '9. Captura en `criticalFacts[]` hechos operativos/regulatorios clave (dotación/experto DS 132, explosivos DGMN/polvorín, botaderos, canchas de acopio, taludes, RCA/SEIA, garantía financiera Ley 20.551, coordenadas UTM de labores, compromisos y restricciones técnicas) con `sourcePage` y `verbatimExcerpt`.',
                    '10. Extrae en `extractedDeadlines[]` todos los vencimientos (fin vida útil PEC/DM, vencimiento Plan de Cierre Ley 20.551, tope 60 meses DM, renovación resolución, auditorías quinquenales, reportes SIMIN, garantía financiera) en formato ISO `YYYY-MM-DD`, con `sourcePage` y `consequence`.',
                    ...(isVisualFirst
                        ? [
                              '11. ALERTA VISUAL-FIRST: Este PDF tiene glifos no mapeados a Unicode; realiza inspección visual completa página por página sobre el PDF/PNG adjunto sin omitir tablas numéricas.',
                          ]
                        : []),
                    windowHeader,
                    tokenizedNativeText
                        ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                        : isPdfMultimodal
                        ? '\nDOCUMENTO PDF ADJUNTO: analiza visual e íntegramente todas las páginas y tablas de esta ventana.'
                        : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                    '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                    '{"summaryTitle":"...","executiveSummary":"...","instrumentCategory":"PEC","regulatoryStage":"PROYECTO_MINERO_PEQUENA","regulatorySubRegime":"...","originalDocumentTitle":"...","projectCode":"RPM-00.0_00000","rolNacionalMinero":"00000-0000-0","surfaceHa":100,"cantidadPertenencias":10,"concessionsCovered":[{"concessionName":"NOMBRE_CONCESION","rolNacionalMinero":"00000-0000-0","surfaceHa":100}],"resolutionNumber":"Res. Ex. 001/2020","resolutionDate":"YYYY-MM-DD","notificationDate":"YYYY-MM-DD","expiryDate":"YYYY-MM-DD","rawExpiryText":"","authorizedMonthlyTpm":500,"usefulLifeYears":3,"extractionMethod":"Subterránea / Rajo abierto","closurePlanResolution":"Res. Ex. 001/2020","closurePlanResolutionDate":"YYYY-MM-DD","closurePlanUsefulLifeYears":2,"closurePlanExpiryDate":"YYYY-MM-DD","closurePlanType":"SIMPLIFIED","elevationM":1000,"siteCommuneDeclared":"COMUNA_EJEMPLO","contractConditionNote":"...","concessionVerticesUtm":[{"label":"Boca Mina","kind":"BOCA_MINA","eastingM":300000,"northingM":7000000,"zone":"19S","datum":"PSAD56","elevationM":1000,"sourcePage":1}],"rcaNumber":"","art21NoticeDate":"YYYY-MM-DD","mineralTargets":["Óxidos de cobre"],"criticalFacts":[],"extractedDeadlines":[],"locationHints":{"utmCoordinate":"7.000.000 N - 300.000 E PSAD56 Huso 19","eastingM":300000,"northingM":7000000,"utmZone":19,"datum":"PSAD56","elevationM":1000,"siteSector":"SECTOR_EJEMPLO","commune":"COMUNA_EJEMPLO","region":"REGION_EJEMPLO","utmVertices":[]}}',
                ].join('\n'),
        }),
        ctx.harvestVisuals !== false
            ? PdfVisualHarvester.harvestVisualsFromPdf({
                  pdfBuffer,
                  tenantId: ctx.tenantId,
                  projectId: ctx.projectId,
                  actorUid: ctx.actorUid,
                  originalFilename: ctx.originalFilename,
                  accessTier: 'PROJECT_SCOPED',
              }).catch((err) => {
                  console.warn(
                      '[MINING-EXTRACTOR] Advertencia cosecha visual PDF:',
                      err?.message || err
                  );
                  return {
                      media: [] as ExtractedProjectMedia[],
                      inspectedPages: 0,
                      candidatePages: [],
                      renderedPages: [],
                      visualPagesFailed: [] as number[],
                      extractedTables: [] as Array<Record<string, unknown>>,
                  };
              })
            : Promise.resolve({
                  media: [] as ExtractedProjectMedia[],
                  inspectedPages: 0,
                  candidatePages: [],
                  renderedPages: [],
                  visualPagesFailed: [] as number[],
                  extractedTables: [] as Array<Record<string, unknown>>,
              }),
    ]);

    const hydrated = tokenizer.rehydrateValue(aiRes.data);

    const cleanResDate = normalizeIsoDateOrNull(hydrated.resolutionDate);
    const cleanNotificationDate = normalizeIsoDateOrNull(hydrated.notificationDate);
    const cleanArt21Date = normalizeIsoDateOrNull(hydrated.art21NoticeDate);
    const cleanClosureResDate = normalizeIsoDateOrNull(hydrated.closurePlanResolutionDate);

    // Derivación determinista de expiración vía `ChileanLegalDateParser.deriveInstrumentExpiryDate`
    // Pasa ÚNICAMENTE `validityClauseText` acotado (rawExpiryText + hechos de vigencia/vida útil/plazo del permiso),
    // excluyendo texto completo del documento, recursos Ley 19.880 y hechos del Plan de Cierre Ley 20.551.
    const validityFactIncludeRegex =
        /\b(?:vigencia|vida\s+[uú]til|plazo(?:\s+de\s+(?:vigencia|explotaci[oó]n|operaci[oó]n|permiso|autorizaci[oó]n))?|vencimiento|duraci[oó]n|t[eé]rmino\s+de\s+vigencia)\b/i;
    const validityFactExcludeRegex =
        /\b(?:plan\s+de\s+cierre|cierre\s+de\s+faena|ley\s*(?:n[°º]?\s*)?20\.?551|recurso\s+de\s+reposici[oó]n|recurso\s+jer[aá]rquico|impugnaci[oó]n|art(?:[ií]culo)?\.?\s*59|ley\s*(?:n[°º]?\s*)?19\.?880)\b/i;

    const validityFactsText = (hydrated.criticalFacts || [])
        .filter((f) => {
            const header = `${f.section || ''} ${f.label || ''}`;
            const full = `${header} ${f.value || ''} ${f.verbatimExcerpt || ''}`;
            return validityFactIncludeRegex.test(header) && !validityFactExcludeRegex.test(full);
        })
        .map((f) => `${f.label}: ${f.value} ${f.verbatimExcerpt}`)
        .join('\n');

    const sanitizedRawExpiryText = hydrated.rawExpiryText
        ? stripHistoricalStatutoryCitations(hydrated.rawExpiryText)
        : null;
    const validityClauseText = stripHistoricalStatutoryCitations(
        [hydrated.rawExpiryText, validityFactsText].filter(Boolean).join('\n')
    );

    const derivedExpiry = deriveInstrumentExpiryDate({
        explicitExpiryDate: hydrated.expiryDate,
        resolutionDate: cleanResDate,
        notificationDate: cleanNotificationDate,
        usefulLifeYears: hydrated.usefulLifeYears,
        anchorKind: hydrated.anchorKind ?? null,
        rawExpiryText: sanitizedRawExpiryText,
        rawText: validityClauseText || null,
    });

    const baseExpDate = derivedExpiry.expiryDate;
    const baseResDateMs = parseDateMs(cleanResDate);

    // Incorporar `amendments[].newExpiryDate` y `extensions[].extendedUntilDate` en la vigencia vigente
    const validAmendments = (Array.isArray(hydrated.amendments) ? hydrated.amendments : [])
        .map((a) => ({
            raw: a,
            newExpiryDate: normalizeIsoDateOrNull(a.newExpiryDate),
            resolutionDateMs: parseDateMs(a.resolutionDate),
        }))
        .filter((a) => {
            if (!a.newExpiryDate) return false;
            if (
                a.resolutionDateMs !== null &&
                baseResDateMs !== null &&
                a.resolutionDateMs < baseResDateMs
            ) {
                return false;
            }
            return true;
        })
        .sort((a, b) => {
            const resDiff = (a.resolutionDateMs ?? -Infinity) - (b.resolutionDateMs ?? -Infinity);
            if (resDiff !== 0) return resDiff;
            return (a.newExpiryDate || '').localeCompare(b.newExpiryDate || '');
        });

    const validExtensions = (Array.isArray(hydrated.extensions) ? hydrated.extensions : [])
        .map((ext) => ({
            raw: ext,
            extendedUntilDate: normalizeIsoDateOrNull(ext.extendedUntilDate),
        }))
        .filter((ext): ext is { raw: NonNullable<typeof hydrated.extensions>[number]; extendedUntilDate: string } =>
            Boolean(ext.extendedUntilDate)
        )
        .sort((a, b) => a.extendedUntilDate.localeCompare(b.extendedUntilDate));

    let cleanExpDate: string | null = baseExpDate;
    let expirySupersededByModification = false;

    if (validAmendments.length > 0) {
        const latestAmendment = validAmendments[validAmendments.length - 1];
        const amendDate = latestAmendment.newExpiryDate!;
        const isStrictlyNewerResolution =
            latestAmendment.resolutionDateMs !== null &&
            baseResDateMs !== null &&
            latestAmendment.resolutionDateMs > baseResDateMs;
        if (!cleanExpDate || isStrictlyNewerResolution || amendDate > cleanExpDate) {
            cleanExpDate = amendDate;
            expirySupersededByModification = true;
        }
    }
    if (validExtensions.length > 0) {
        const latestExtDate = validExtensions[validExtensions.length - 1].extendedUntilDate;
        if (!cleanExpDate || latestExtDate > cleanExpDate) {
            cleanExpDate = latestExtDate;
            expirySupersededByModification = true;
        }
    }

    const expiryBasis = expirySupersededByModification
        ? 'EXPLICIT_DATE'
        : derivedExpiry.expiryDate
        ? derivedExpiry.expiryBasis
        : derivedExpiry.expiryBasis !== 'UNVERIFIED'
        ? derivedExpiry.expiryBasis
        : hydrated.expiryBasis || derivedExpiry.expiryBasis;
    const resolvedRenewable =
        typeof hydrated.renewable === 'boolean' ? hydrated.renewable : derivedExpiry.renewable;
    const resolvedAnchorKind = hydrated.anchorKind ?? derivedExpiry.anchorKind ?? undefined;
    const cleanClosureAuditDueDate = normalizeIsoDateOrNull(hydrated.closurePlanAuditDueDate);

    // Derivación determinista de expiración del Plan de Cierre Ley 20.551
    // REGLA P3: NO heredar silenciosamente `cleanResDate` del instrumento principal si falta `closurePlanResolutionDate`.
    const closureFactsText = stripHistoricalStatutoryCitations(
        (hydrated.criticalFacts || [])
            .filter((f) => /cierre|20\.?551/i.test(`${f.section} ${f.label} ${f.value}`))
            .map((f) => `${f.label}: ${f.value} ${f.verbatimExcerpt}`)
            .join('\n')
    );
    const derivedClosureExpiry =
        hydrated.closurePlanResolution ||
        hydrated.closurePlanExpiryDate ||
        hydrated.closurePlanResolutionDate ||
        typeof hydrated.closurePlanUsefulLifeYears === 'number'
            ? deriveInstrumentExpiryDate({
                  explicitExpiryDate: hydrated.closurePlanExpiryDate,
                  resolutionDate: cleanClosureResDate,
                  usefulLifeYears: hydrated.closurePlanUsefulLifeYears,
                  rawText: closureFactsText || null,
              })
            : { expiryDate: null, expiryBasis: 'UNVERIFIED' as const };
    const cleanClosureExpDate = derivedClosureExpiry.expiryDate;

    const resolvedClassification = resolveDocumentInstrumentClassification({
        originalDocumentTitle: hydrated.originalDocumentTitle,
        summaryTitle: hydrated.summaryTitle,
        originalFilename: ctx.originalFilename,
        executiveSummary: hydrated.executiveSummary,
        rawNativeCombined,
        criticalFacts: hydrated.criticalFacts,
        aiInstrumentCategory: hydrated.instrumentCategory,
        aiRegulatoryStage: hydrated.regulatoryStage,
        aiClosurePlanType: hydrated.closurePlanType,
        closurePlanResolution: hydrated.closurePlanResolution,
        regulatorySubRegime: hydrated.regulatorySubRegime,
        authorizedMonthlyTpm: hydrated.authorizedMonthlyTpm,
    });
    const inferredInstrumentCategory: 'PEC' | 'DECLARACION_MINERA' =
        resolvedClassification.instrumentCategory;
    const inferredStage = resolvedClassification.regulatoryStage;

    const harvestedVisualMedia = Array.isArray(visualHarvest.media) ? visualHarvest.media : [];
    const visualPagesFailed: number[] = Array.isArray(visualHarvest.visualPagesFailed)
        ? Array.from(new Set(visualHarvest.visualPagesFailed.filter((p) => Number.isInteger(p) && p >= 1))).sort(
              (a, b) => a - b
          )
        : [];

    const criticalFacts: DynamicContractFact[] = enrichFactsWithEvidenceRef(
        hydrated.criticalFacts || [],
        'inst_fact'
    ).map((f) => {
        if (f.linkedMediaIds && f.linkedMediaIds.length > 0) return f;
        const linked = computeLinkedMediaIdsForFact(f, harvestedVisualMedia);
        return linked.length > 0 ? { ...f, linkedMediaIds: linked } : f;
    });
    const baseDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'inst_dl'
    );

    const extractedDeadlines: DynamicExtractedDeadline[] = [...baseDeadlines];
    const primaryExpiryLabel = `Vencimiento ${inferredInstrumentCategory} SERNAGEOMIN`;
    if (cleanExpDate && !hasEquivalentDeadline(extractedDeadlines, primaryExpiryLabel, cleanExpDate)) {
        const excerpt =
            hydrated.rawExpiryText ||
            hydrated.executiveSummary?.slice(0, 300) ||
            `${inferredInstrumentCategory} ${hydrated.resolutionNumber || ''} (${cleanResDate || ''})`.trim();
        extractedDeadlines.push({
            deadlineId: `inst_dl_${extractedDeadlines.length + 1}`,
            label: primaryExpiryLabel,
            dueDate: cleanExpDate,
            leadAlertDays: 90,
            consequence: 'Expiración de autorización de explotación SERNAGEOMIN.',
            sourcePage: 1,
            evidenceRef: {
                sourcePage: 1,
                verbatimExcerpt: excerpt.slice(0, 400),
            },
        });
    }

    const closureExpiryLabel = 'Vencimiento Plan de Cierre Ley 20.551';
    if (
        cleanClosureExpDate &&
        !extractedDeadlines.some(
            (d) =>
                d.dueDate === cleanClosureExpDate &&
                (/cierre/i.test(d.label) ||
                    normalizeDeadlineLabelKey(d.label) === normalizeDeadlineLabelKey(closureExpiryLabel))
        )
    ) {
        extractedDeadlines.push({
            deadlineId: `inst_dl_${extractedDeadlines.length + 1}`,
            label: closureExpiryLabel,
            dueDate: cleanClosureExpDate,
            leadAlertDays: 90,
            consequence: 'Expiración del Plan de Cierre aprobado por SERNAGEOMIN (Ley 20.551).',
            sourcePage: 1,
            evidenceRef: {
                sourcePage: 1,
                verbatimExcerpt: `${hydrated.closurePlanResolution || 'Plan de Cierre'} (${cleanClosureResDate || cleanResDate || ''}, vida útil ${hydrated.closurePlanUsefulLifeYears ?? ''} años)`.trim().slice(0, 400),
            },
        });
    }

    const closureAuditLabel = 'Auditoría Plan de Cierre Ley 20.551';
    if (
        cleanClosureAuditDueDate &&
        !hasEquivalentDeadline(extractedDeadlines, closureAuditLabel, cleanClosureAuditDueDate)
    ) {
        extractedDeadlines.push({
            deadlineId: `inst_dl_${extractedDeadlines.length + 1}`,
            label: closureAuditLabel,
            dueDate: cleanClosureAuditDueDate,
            leadAlertDays: 60,
            consequence: 'Auditoría periódica obligatoria del Plan de Cierre ante SERNAGEOMIN (Ley 20.551).',
            sourcePage: 1,
            evidenceRef: {
                sourcePage: 1,
                verbatimExcerpt: `Auditoría Plan de Cierre (${hydrated.closurePlanResolution || 'Ley 20.551'}): ${formatIsoToChileanDateDdMmYyyy(cleanClosureAuditDueDate)}`.slice(0, 400),
            },
        });
    }

    for (const amend of validAmendments) {
        const dueDate = amend.newExpiryDate!;
        const amendLabel = `Modificación ${amend.raw.resolutionNumber ? `${amend.raw.resolutionNumber} ` : ''}${inferredInstrumentCategory}`
            .trim()
            .slice(0, 180);
        if (!hasEquivalentDeadline(extractedDeadlines, amendLabel, dueDate)) {
            const page = amend.raw.sourcePage ?? 1;
            extractedDeadlines.push({
                deadlineId: `inst_dl_amend_${extractedDeadlines.length + 1}`,
                label: amendLabel,
                dueDate,
                leadAlertDays: 90,
                consequence: (
                    amend.raw.summary ||
                    `Nuevo vencimiento fijado por modificación ${inferredInstrumentCategory} SERNAGEOMIN.`
                ).slice(0, 300),
                sourcePage: page,
                evidenceRef: {
                    sourcePage: page,
                    verbatimExcerpt: `${amend.raw.resolutionNumber || amendLabel}: ${amend.raw.summary || formatIsoToChileanDateDdMmYyyy(dueDate)}`.slice(0, 400),
                },
            });
        }
    }

    for (const ext of validExtensions) {
        const dueDate = ext.extendedUntilDate;
        const extLabel = `Prórroga ${ext.raw.label || ext.raw.resolutionNumber || inferredInstrumentCategory}`
            .trim()
            .slice(0, 180);
        if (!hasEquivalentDeadline(extractedDeadlines, extLabel, dueDate)) {
            const page = ext.raw.sourcePage ?? 1;
            extractedDeadlines.push({
                deadlineId: `inst_dl_ext_${extractedDeadlines.length + 1}`,
                label: extLabel,
                dueDate,
                leadAlertDays: 90,
                consequence: `Vencimiento de prórroga ${ext.raw.resolutionNumber || ext.raw.label || inferredInstrumentCategory} ante SERNAGEOMIN.`.slice(
                    0,
                    300
                ),
                sourcePage: page,
                evidenceRef: {
                    sourcePage: page,
                    verbatimExcerpt: `${extLabel} hasta ${formatIsoToChileanDateDdMmYyyy(dueDate)}`.slice(0, 400),
                },
            });
        }
    }

    const instRolSurface = extractRolAndSurfaceFromFacts(criticalFacts);
    const resolvedRol = hydrated.rolNacionalMinero || instRolSurface.rolNacionalMinero || null;
    const resolvedSurfaceHa =
        typeof hydrated.surfaceHa === 'number' && hydrated.surfaceHa >= 0
            ? hydrated.surfaceHa
            : instRolSurface.surfaceHa ?? null;

    const mergedVertices = [
        ...(Array.isArray(hydrated.concessionVerticesUtm) ? hydrated.concessionVerticesUtm : []),
        ...(Array.isArray(hydrated.locationHints?.utmVertices) ? hydrated.locationHints.utmVertices : []),
    ];
    const fallbackElevationText = [
        hydrated.executiveSummary,
        ...criticalFacts.map((f) => `${f.label} ${f.value}`),
        rawNativeCombined,
    ]
        .filter(Boolean)
        .join(' ');
    const resolvedElevationM =
        typeof hydrated.elevationM === 'number'
            ? hydrated.elevationM
            : typeof hydrated.locationHints?.elevationM === 'number'
            ? hydrated.locationHints.elevationM
            : extractElevationMetersFromText(fallbackElevationText) ?? null;

    const rehydratedLocationHints = rehydrateAndSanitizeLocationHints(
        {
            ...(hydrated.locationHints || {}),
            ...(resolvedElevationM !== null ? { elevationM: resolvedElevationM } : {}),
            ...(mergedVertices.length > 0 ? { utmVertices: mergedVertices } : {}),
            ...(hydrated.siteCommuneDeclared && !hydrated.locationHints?.commune
                ? { commune: hydrated.siteCommuneDeclared }
                : {}),
        },
        hydrated.locationHints?.region,
        criticalFacts.map((f) => f.value).join(' ')
    );

    const rawCanonicalConcessions = canonicalizeConcessionsCovered(hydrated.concessionsCovered || []);
    const concessionsCovered =
        rawCanonicalConcessions.length === 1
            ? [
                  {
                      ...rawCanonicalConcessions[0],
                      ...(!rawCanonicalConcessions[0].rolNacionalMinero && resolvedRol
                          ? { rolNacionalMinero: resolvedRol }
                          : {}),
                      ...((rawCanonicalConcessions[0].surfaceHa === undefined ||
                          rawCanonicalConcessions[0].surfaceHa === null) &&
                      resolvedSurfaceHa !== null
                          ? { surfaceHa: resolvedSurfaceHa }
                          : {}),
                  },
              ]
            : rawCanonicalConcessions;

    const normalizedConcessionVertices = Array.isArray(rehydratedLocationHints?.utmVertices)
        ? rehydratedLocationHints.utmVertices.map((v: any) => {
              const rawKind = stripAccentsUpper(v.kind);
              const kind: 'BOCA_MINA' | 'VERTEX' | 'CAMPAMENTO' | 'CENTROID' | 'OTHER' | undefined =
                  rawKind === 'BOCA_MINA' ||
                  rawKind === 'VERTEX' ||
                  rawKind === 'CAMPAMENTO' ||
                  rawKind === 'CENTROID' ||
                  rawKind === 'OTHER'
                      ? (rawKind as 'BOCA_MINA' | 'VERTEX' | 'CAMPAMENTO' | 'CENTROID' | 'OTHER')
                      : rawKind.includes('BOCA')
                      ? 'BOCA_MINA'
                      : rawKind.includes('VERT')
                      ? 'VERTEX'
                      : rawKind.includes('CAMP')
                      ? 'CAMPAMENTO'
                      : rawKind.includes('CENTR')
                      ? 'CENTROID'
                      : rawKind
                      ? 'OTHER'
                      : undefined;
              return {
                  ...(v.label ? { label: v.label } : {}),
                  ...(kind ? { kind } : {}),
                  eastingM: v.eastingM,
                  northingM: v.northingM,
                  ...(v.zone ? { zone: v.zone } : {}),
                  ...(v.datum ? { datum: v.datum } : {}),
                  ...(v.elevationM !== undefined ? { elevationM: v.elevationM } : {}),
                  ...(v.sourcePage !== undefined ? { sourcePage: v.sourcePage } : {}),
              };
          })
        : [];

    const instrumentDigest: InstrumentDigest = InstrumentDigestSchema.parse({
        instrumentCategory: inferredInstrumentCategory,
        regulatorySubRegime: resolvedClassification.regulatorySubRegime,
        originalDocumentTitle:
            hydrated.originalDocumentTitle || hydrated.summaryTitle || ctx.originalFilename || null,
        resolutionNumber: hydrated.resolutionNumber || null,
        resolutionDate: cleanResDate,
        notificationDate: cleanNotificationDate,
        expiryDate: cleanExpDate,
        expiryBasis,
        ...(typeof resolvedRenewable === 'boolean' ? { renewable: resolvedRenewable } : {}),
        ...(resolvedAnchorKind ? { anchorKind: resolvedAnchorKind } : {}),
        authorizedMonthlyTpm:
            typeof hydrated.authorizedMonthlyTpm === 'number' ? hydrated.authorizedMonthlyTpm : null,
        usefulLifeYears:
            typeof hydrated.usefulLifeYears === 'number' ? hydrated.usefulLifeYears : null,
        rolNacionalMinero: resolvedRol,
        surfaceHa: resolvedSurfaceHa,
        ...(typeof hydrated.cantidadPertenencias === 'number'
            ? { cantidadPertenencias: hydrated.cantidadPertenencias }
            : {}),
        concessionsCovered,
        ...(Array.isArray(hydrated.expiryByConcession) && hydrated.expiryByConcession.length > 0
            ? { expiryByConcession: hydrated.expiryByConcession }
            : {}),
        mineralTargets: hydrated.mineralTargets || [],
        projectCode: hydrated.projectCode || null,
        closurePlanResolution: hydrated.closurePlanResolution || null,
        ...(cleanClosureResDate ? { closurePlanResolutionDate: cleanClosureResDate } : {}),
        ...(cleanClosureExpDate ? { closurePlanExpiryDate: cleanClosureExpDate } : {}),
        ...(typeof hydrated.closurePlanUsefulLifeYears === 'number'
            ? { closurePlanUsefulLifeYears: hydrated.closurePlanUsefulLifeYears }
            : {}),
        closurePlanType: resolvedClassification.closurePlanType,
        closurePlanFinancialGuaranteeClpOrUf:
            hydrated.closurePlanFinancialGuaranteeClpOrUf || null,
        closurePlanAuditDueDate: cleanClosureAuditDueDate,
        ...(Array.isArray(hydrated.amendments) && hydrated.amendments.length > 0
            ? { amendments: hydrated.amendments }
            : {}),
        ...(Array.isArray(hydrated.extensions) && hydrated.extensions.length > 0
            ? { extensions: hydrated.extensions }
            : {}),
        ...(Array.isArray(hydrated.supersedes) && hydrated.supersedes.length > 0
            ? { supersedes: hydrated.supersedes }
            : {}),
        ...(Array.isArray(hydrated.temporalConflicts) && hydrated.temporalConflicts.length > 0
            ? { temporalConflicts: hydrated.temporalConflicts }
            : {}),
        ...(normalizedConcessionVertices.length > 0
            ? { concessionVerticesUtm: normalizedConcessionVertices }
            : {}),
        ...(resolvedElevationM !== null ? { elevationM: resolvedElevationM } : {}),
        ...(hydrated.siteCommuneDeclared ? { siteCommuneDeclared: hydrated.siteCommuneDeclared } : {}),
        ...(hydrated.contractConditionNote
            ? { contractConditionNote: hydrated.contractConditionNote }
            : {}),
        rcaNumber: hydrated.rcaNumber || null,
        art21NoticeDate: cleanArt21Date,
        extractionMethod: hydrated.extractionMethod || null,
        executiveSummary: hydrated.executiveSummary || null,
        criticalFacts,
        extractedDeadlines,
        extractedMedia: harvestedVisualMedia,
        ...(visualPagesFailed.length > 0 ? { visualPagesFailed } : {}),
        casSha256: casMetadata.casSha256,
        downloadUrl: casMetadata.downloadUrl || null,
        fileName: casMetadata.originalFilename || null,
        originalBytes: casMetadata.originalBytes,
        optimizedBytes: casMetadata.optimizedBytes,
        savingsPct: casMetadata.savingsPct,
    });

    const crossCheckFlags: DynamicCrossCheckFlag[] = [];
    if (cleanExpDate) {
        const expMs = Date.parse(`${cleanExpDate}T23:59:59.999Z`);
        if (Number.isFinite(expMs) && Date.now() > expMs) {
            crossCheckFlags.push({
                flagCode: 'INSTRUMENT_EXPIRED',
                severity: 'CRITICAL',
                message: `${inferredInstrumentCategory} vencido el ${formatIsoToChileanDateDdMmYyyy(cleanExpDate)}. Requiere renovación inmediata ante SERNAGEOMIN.`,
                relatedEntity: ctx.projectId,
            });
        }
    } else {
        crossCheckFlags.push({
            flagCode: 'INSTRUMENT_EXPIRY_UNVERIFIED',
            severity: 'CRITICAL',
            message: `${inferredInstrumentCategory} sin fecha de vencimiento ni vida útil acreditada.`,
            relatedEntity: ctx.projectId,
        });
    }
    if (cleanClosureExpDate) {
        const closureExpMs = Date.parse(`${cleanClosureExpDate}T23:59:59.999Z`);
        if (Number.isFinite(closureExpMs) && Date.now() > closureExpMs) {
            crossCheckFlags.push({
                flagCode: 'CLOSURE_PLAN_EXPIRED',
                severity: 'CRITICAL',
                message: `Plan de Cierre Ley 20.551 (${hydrated.closurePlanResolution || 'SERNAGEOMIN'}) vencido el ${formatIsoToChileanDateDdMmYyyy(cleanClosureExpDate)}.`,
                relatedEntity: ctx.projectId,
            });
        }
    }
    if (
        inferredInstrumentCategory === 'DECLARACION_MINERA' &&
        typeof hydrated.authorizedMonthlyTpm === 'number' &&
        hydrated.authorizedMonthlyTpm > 1000
    ) {
        crossCheckFlags.push({
            flagCode: 'DM_EXCEEDS_1000_TPM_DS1_2024',
            severity: 'CRITICAL',
            message: `Capacidad (${hydrated.authorizedMonthlyTpm} t/mes) supera el tope D.S. N° 1/2024 de 1.000 t/mes para Declaración Minera; corresponde Proyecto Minero / PEC.`,
            relatedEntity: ctx.projectId,
        });
    }

    // Aislamiento P4: sin cruce anticipado contra `ctx.project.effectiveLegalExpiryDate` (vive en P8).
    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(cleanExpDate, cleanClosureExpDate);

    const rawFindings = crossCheckFlags.map((flag) =>
        buildFindingFromCrossCheckFlag({
            pillarId: 'P4_SERNAGEOMIN',
            flag,
            defaultRemediationTab: 'INSTRUMENTO',
            casSha256: casMetadata.casSha256,
            dueDate: flag.flagCode === 'INSTRUMENT_EXPIRED' ? cleanExpDate : flag.flagCode === 'CLOSURE_PLAN_EXPIRED' ? cleanClosureExpDate : undefined,
        })
    );
    if (!hydrated.resolutionNumber) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P4_SERNAGEOMIN',
                ruleCode: 'INSTRUMENT_RESOLUTION_MISSING',
                field: 'sernageomin.resolutionNumber',
                title: `${inferredInstrumentCategory} sin número de resolución SERNAGEOMIN.`,
                remediationTab: 'INSTRUMENTO',
                severity: 'CRITICAL',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!cleanResDate) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P4_SERNAGEOMIN',
                ruleCode: 'INSTRUMENT_RESOLUTION_DATE_MISSING',
                field: 'sernageomin.resolutionDate',
                title: `${inferredInstrumentCategory} sin fecha de resolución declarada.`,
                remediationTab: 'INSTRUMENTO',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (typeof hydrated.authorizedMonthlyTpm !== 'number' || hydrated.authorizedMonthlyTpm <= 0) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P4_SERNAGEOMIN',
                ruleCode: 'INSTRUMENT_TPM_MISSING',
                field: 'sernageomin.authorizedMonthlyTpm',
                title: `${inferredInstrumentCategory} sin capacidad mensual autorizada (t/mes).`,
                remediationTab: 'INSTRUMENTO',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    const isClosureExemptDm =
        resolvedClassification.closurePlanType === 'EXEMPT_DM' ||
        (inferredInstrumentCategory === 'DECLARACION_MINERA' &&
            resolvedClassification.closurePlanType === null);
    if (!hydrated.closurePlanResolution && !isClosureExemptDm) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P4_SERNAGEOMIN',
                ruleCode: 'CLOSURE_PLAN_MISSING',
                field: 'sernageomin.closurePlanResolution',
                title: 'Instrumento sin resolución de Plan de Cierre Ley 20.551 identificada.',
                remediationTab: 'INSTRUMENTO',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    } else if (hydrated.closurePlanResolution && !cleanClosureExpDate) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P4_SERNAGEOMIN',
                ruleCode: 'CLOSURE_PLAN_EXPIRY_UNVERIFIED',
                field: 'sernageomin.closurePlanExpiryDate',
                title: 'Plan de Cierre Ley 20.551 sin fecha de vencimiento ni vida útil acreditada.',
                remediationTab: 'INSTRUMENTO',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!hydrated.siteCommuneDeclared && !rehydratedLocationHints?.commune) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P4_SERNAGEOMIN',
                ruleCode: 'INSTRUMENT_COMMUNE_MISSING',
                field: 'sernageomin.siteCommuneDeclared',
                title: 'Instrumento SERNAGEOMIN sin comuna de faena declarada.',
                remediationTab: 'UBICACION',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    const findings = deduplicatePillarFindings(rawFindings);

    return {
        mode: 'HYBRID_SERNAGEOMIN_INSTRUMENT',
        documentCategory: resolvedClassification.documentCategory,
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle:
            hydrated.summaryTitle ||
            hydrated.originalDocumentTitle ||
            `${inferredInstrumentCategory} ${hydrated.resolutionNumber || ''}`.trim(),
        executiveSummary: hydrated.executiveSummary || undefined,
        proposedFields: criticalFacts.map((f) => ({
            fieldPath: `instrumentDigest.criticalFacts.${f.factId}`,
            section: f.section,
            label: f.label,
            value: f.value,
            unit: f.unit,
            sourcePage: f.sourcePage,
            verbatimExcerpt: f.verbatimExcerpt,
            confidence: f.confidence,
        })),
        criticalFacts,
        extractedMedia: harvestedVisualMedia,
        ...(visualPagesFailed.length > 0 ? { visualPagesFailed } : {}),
        instrumentDigest,
        locationHints: rehydratedLocationHints,
        structuredProposal: {
            sernageomin: {
                regulatoryStage: inferredStage,
                regulatorySubRegime: resolvedClassification.regulatorySubRegime ?? undefined,
                originalDocumentTitle: hydrated.originalDocumentTitle,
                resolutionNumber: hydrated.resolutionNumber,
                resolutionDate: cleanResDate || undefined,
                notificationDate: cleanNotificationDate || undefined,
                expiryDate: cleanExpDate || undefined,
                authorizedMonthlyTpm:
                    typeof hydrated.authorizedMonthlyTpm === 'number'
                        ? hydrated.authorizedMonthlyTpm
                        : undefined,
                usefulLifeYears:
                    typeof hydrated.usefulLifeYears === 'number'
                        ? hydrated.usefulLifeYears
                        : undefined,
                extractionMethod: hydrated.extractionMethod,
                art21NoticeDate: cleanArt21Date || undefined,
                closurePlanResolution: hydrated.closurePlanResolution,
                closurePlanResolutionDate: cleanClosureResDate || undefined,
                closurePlanExpiryDate: cleanClosureExpDate || undefined,
                closurePlanUsefulLifeYears:
                    typeof hydrated.closurePlanUsefulLifeYears === 'number'
                        ? hydrated.closurePlanUsefulLifeYears
                        : undefined,
                closurePlanType: resolvedClassification.closurePlanType ?? undefined,
                ...(hydrated.closurePlanFinancialGuaranteeClpOrUf
                    ? { closurePlanFinancialGuaranteeClpOrUf: hydrated.closurePlanFinancialGuaranteeClpOrUf }
                    : {}),
                ...(cleanClosureAuditDueDate
                    ? { closurePlanAuditDueDate: cleanClosureAuditDueDate }
                    : {}),
                ...(Array.isArray(hydrated.amendments) && hydrated.amendments.length > 0
                    ? { amendments: hydrated.amendments }
                    : {}),
                ...(Array.isArray(hydrated.extensions) && hydrated.extensions.length > 0
                    ? { extensions: hydrated.extensions }
                    : {}),
                rcaNumber: hydrated.rcaNumber,
                siteCommuneDeclared: hydrated.siteCommuneDeclared || undefined,
                contractConditionNote: hydrated.contractConditionNote || undefined,
            } as any,
            ...(resolvedRol || resolvedSurfaceHa !== null || typeof hydrated.cantidadPertenencias === 'number'
                ? {
                      tenure: {
                          ...(resolvedRol ? { rolNacionalMinero: resolvedRol } : {}),
                          ...(resolvedSurfaceHa !== null && resolvedSurfaceHa > 0
                              ? { surfaceHa: resolvedSurfaceHa }
                              : {}),
                          ...(typeof hydrated.cantidadPertenencias === 'number' && hydrated.cantidadPertenencias > 0
                              ? { cantidadPertenencias: hydrated.cantidadPertenencias }
                              : {}),
                      },
                  }
                : {}),
        },
        deterministicValidations: {
            tenureFlags: [],
            crossCheckFlags,
            effectiveLegalExpiryDate,
            taxIdChecks: [],
        },
        extractedDeadlines,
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
        ...(typeof resolvedRenewable === 'boolean' ? { renewable: resolvedRenewable } : {}),
        ...(resolvedAnchorKind ? { anchorKind: resolvedAnchorKind } : {}),
        ...(aiRes.windowStats ? { windowStats: aiRes.windowStats } : {}),
        ...(() => {
            const mergedTrunc = Array.from(
                new Set([
                    ...truncatedCollections,
                    ...(Array.isArray(hydrated.truncatedCollections) ? hydrated.truncatedCollections : []),
                    ...(Array.isArray(aiRes.windowStats?.truncatedCollections)
                        ? aiRes.windowStats.truncatedCollections
                        : []),
                ])
            );
            return mergedTrunc.length > 0 ? { truncatedCollections: mergedTrunc } : {};
        })(),
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
}
