import {
    evaluateMiningTenureFlags,
    type CdvFreshnessStatus,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type MiningTenureEvaluationFlag,
} from '../../../contracts/mining-projects.contracts';
import { validateTaxId } from '../../../utils/taxIdValidator';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { type InlineMediaPart } from '../../resilient-ai-client';
import { formatIsoToChileanDateDdMmYyyy } from '../ChileanLegalDateParser';
import {
    P1CdvOnlyAiSchema,
    type ExtractedLocationHints,
    type LegalDeterministicValidationReport,
    type MiningDocumentExtractionContext,
    type MiningDocumentExtractionResult,
} from './schemas';
import {
    buildFindingFromCrossCheckFlag,
    buildMissingCriticalFinding,
    deduplicatePillarFindings,
} from './registry';
import {
    enrichDeadlinesWithEvidenceRef,
    enrichFactsWithEvidenceRef,
    normalizeIsoDateOrNull,
    parseChileanUtmFlexible,
    parseDateMs,
    rehydrateAndSanitizeLocationHints,
    runSegmentedOrSingleStructuredExtraction,
} from './shared';

/**
 * Clasifica determinísticamente la frescura documental del Certificado de Dominio Vigente (CDV):
 * - `MISSING_DATE`: sin fecha de emisión declarada.
 * - `OBSOLETE_90D`: antigüedad > 90 días corridos (límite oficial SERNAGEOMIN / ENAMI).
 * - `AGING_76_90`: antigüedad entre 76 y 90 días corridos (alerta crítica de renovación).
 * - `AGING_61_75`: antigüedad entre 61 y 75 días corridos (alerta preventiva).
 * - `VALID`: antigüedad <= 60 días corridos.
 */
export function evaluateCdvFreshnessStatus(
    cdvIssueDate?: string | null,
    nowMs: number = Date.now()
): CdvFreshnessStatus {
    const issueMs = parseDateMs(cdvIssueDate);
    if (issueMs === null) return 'MISSING_DATE';
    // Rechazar fechas futuras por error OCR (nunca clasificar como VALID)
    if (issueMs > nowMs) return 'MISSING_DATE';
    const ageDays = Math.floor((nowMs - issueMs) / (24 * 60 * 60 * 1000));
    if (ageDays > 90) return 'OBSOLETE_90D';
    if (ageDays >= 76) return 'AGING_76_90';
    if (ageDays >= 61) return 'AGING_61_75';
    return 'VALID';
}

export async function runP1CdvExtractor(params: {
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

    const truncatedCollections: string[] = Array.isArray(ctx.truncatedCollections)
        ? [...ctx.truncatedCollections]
        : [];

    const { data: rawLegalData, windowStats } = await runSegmentedOrSingleStructuredExtraction({
        tenantId: ctx.tenantId,
        pages,
        pdfBuffer,
        tokenizer,
        singlePassMedia,
        singlePassRawNativeText: rawNativeCombined,
        zodSchema: P1CdvOnlyAiSchema,
        gcsUri: ctx.gcsUri,
        windowSize: ctx.windowSize,
        overlap: ctx.overlap,
        maxConcurrentWindows: ctx.maxConcurrentWindows,
        truncatedCollections,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                'Actúa como Especialista Legal-Regulatorio Minero en Chile (Conservador de Minas, Código de Minería Ley 18.248). Pilar P1: CDV (Certificado de Dominio Vigente / Hipotecas / Mensura).',
                'REGLAS INVIOLABLES DE AISLAMIENTO P1:',
                '1. TOLERANCIA CERO A ALUCINACIONES: extrae únicamente datos literalmente impresos en este documento del Conservador de Minas.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                '3. Cada dato en `proposedFields[]` y `additionalFacts[]` debe indicar `sourcePage` (1-based), `verbatimExcerpt` y `confidence` (0..1).',
                '4. En `structuredProposal.tenure` identifica los datos de la concesión principal del Conservador: `conservadorMinas`, `registroTipo` ("PROPIEDAD" | "DESCUBRIMIENTOS"), `fojas`, `vuelta`, `numero`, `anio`, `concessionName`, `cantidadPertenencias` (entero, ej. 10), `surfaceHa` (hectáreas solo si consta en el CDV), `concessionType` ("EXPLOITATION" | "EXPLORATION"), `commune`, `region`, `siteSector` (sector o sierra minera literal, ej. "SECTOR_EJEMPLO"), `crsDatum` ("SIRGAS-Chile" | "WGS84" | "PSAD56"), `registeredOwnerName`, `registeredOwnerTaxId` (SOLO si está literalmente impreso en este CDV; si el CDV no imprime RUT, OMITIRLO) y `cdvIssueDate` (YYYY-MM-DD).',
                '5. En `structuredProposal.cdv` reporta:',
                '   - `cdvIssueDate`, `conservadorMinas`, `siteSector`.',
                '   - `concessions[]`: todas las concesiones/pertenencias inscritas en el certificado con `concessionName`, `concessionType`, `registroTipo`, `fojas`, `vuelta`, `numero`, `anio`, `cantidadPertenencias`, `surfaceHa`, `rolNacionalMinero`, `registeredOwnerName`, `registeredOwnerTaxId` (solo si impreso en el CDV), `commune`, `region`, `siteSector`, `crsDatum`, `sourcePage`, `verbatimExcerpt`.',
                '   - `gravamenes[]`: anotaciones marginales, hipotecas, prohibiciones, litigios, arriendos u opciones Art. 169 inscritos con `kind`, `description`, `beneficiary`, `fojas`, `numero`, `anio`, `active`, `sourcePage`, `verbatimExcerpt`.',
                '   - `utmVertices[]`: hitos o vértices UTM (Huso/Datum/Norte/Este) presentes en el acta o certificado con `label`, `rawCoordinate`, `utmZone`, `eastingM`, `northingM`, `datum`, `sourcePage`, `verbatimExcerpt`.',
                '6. AISLAMIENTO ABSOLUTO P1_CDV — PROHIBIDO INVENTAR O HEREDAR DATOS: NO inventes ni copies `rolNacionalMinero`, `surfaceHa` ni `registeredOwnerTaxId` desde otros documentos ni desde TGR si no aparecen literalmente impresos en este CDV. NUNCA completes `tgrPatent` ni `thirdPartyContract` en modo CDV.',
                '7. Si el documento contiene coordenadas UTM (Norte/Este/Huso), vértices (`utmVertices`), sector minero (`siteSector`, ej. "SECTOR_EJEMPLO"), comuna o región de la concesión, repórtalas en `locationHints`, y extrae vencimientos explícitos en `extractedDeadlines[]`.',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana.'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"summaryTitle":"...","executiveSummary":"","proposedFields":[{"fieldPath":"tenure.concessionName","section":"DOMINIO CONSERVADOR","label":"Concesión","value":"...","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"additionalFacts":[],"extractedDeadlines":[],"locationHints":{},"structuredProposal":{"tenure":{"conservadorMinas":"...","registroTipo":"PROPIEDAD","fojas":"...","vuelta":false,"numero":"...","anio":2024,"concessionName":"...","concessionType":"EXPLOITATION","commune":"...","region":"...","registeredOwnerName":"...","cdvIssueDate":"YYYY-MM-DD"},"cdv":{"cdvIssueDate":"YYYY-MM-DD","conservadorMinas":"...","concessions":[],"gravamenes":[],"utmVertices":[]}}}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawLegalData);

    // Aislamiento estricto P1_CDV garantizado por `P1CdvOnlyAiSchema`: jamás hereda bloques de TGR, Terceros, SERNAGEOMIN ni ENAMI
    const rawTenure: Record<string, any> = hydrated.structuredProposal?.tenure
        ? { ...hydrated.structuredProposal.tenure }
        : {};

    const rawCdv: Record<string, any> | undefined = hydrated.structuredProposal?.cdv
        ? { ...hydrated.structuredProposal.cdv }
        : rawTenure.concessionName
        ? {
              cdvIssueDate: rawTenure.cdvIssueDate,
              conservadorMinas: rawTenure.conservadorMinas,
              concessions: [
                  {
                      concessionName: rawTenure.concessionName,
                      ...(rawTenure.concessionType ? { concessionType: rawTenure.concessionType } : {}),
                      ...(rawTenure.registroTipo ? { registroTipo: rawTenure.registroTipo } : {}),
                      ...(rawTenure.fojas ? { fojas: rawTenure.fojas } : {}),
                      ...(rawTenure.vuelta !== undefined ? { vuelta: rawTenure.vuelta } : {}),
                      ...(rawTenure.numero ? { numero: rawTenure.numero } : {}),
                      ...(rawTenure.anio !== undefined ? { anio: rawTenure.anio } : {}),
                      ...(rawTenure.cantidadPertenencias !== undefined
                          ? { cantidadPertenencias: rawTenure.cantidadPertenencias }
                          : {}),
                      ...(rawTenure.surfaceHa !== undefined ? { surfaceHa: rawTenure.surfaceHa } : {}),
                      ...(rawTenure.rolNacionalMinero
                          ? { rolNacionalMinero: rawTenure.rolNacionalMinero }
                          : {}),
                      ...(rawTenure.registeredOwnerName
                          ? { registeredOwnerName: rawTenure.registeredOwnerName }
                          : {}),
                      ...(rawTenure.registeredOwnerTaxId
                          ? { registeredOwnerTaxId: rawTenure.registeredOwnerTaxId }
                          : {}),
                      ...(rawTenure.commune ? { commune: rawTenure.commune } : {}),
                      ...(rawTenure.region ? { region: rawTenure.region } : {}),
                      sourcePage: 1,
                      verbatimExcerpt: rawTenure.concessionName,
                  },
              ],
              gravamenes: [],
              utmVertices: [],
          }
        : undefined;

    const primaryCdvConcession = Array.isArray(rawCdv?.concessions) ? rawCdv.concessions[0] : undefined;
    if (!rawTenure.conservadorMinas && rawCdv?.conservadorMinas) {
        rawTenure.conservadorMinas = rawCdv.conservadorMinas;
    }
    if (primaryCdvConcession) {
        if (!rawTenure.concessionName && primaryCdvConcession.concessionName) {
            rawTenure.concessionName = primaryCdvConcession.concessionName;
        }
        if (!rawTenure.concessionType && primaryCdvConcession.concessionType) {
            rawTenure.concessionType = primaryCdvConcession.concessionType;
        }
        if (!rawTenure.registroTipo && primaryCdvConcession.registroTipo) {
            rawTenure.registroTipo = primaryCdvConcession.registroTipo;
        }
        if (!rawTenure.conservadorMinas && primaryCdvConcession.conservadorMinas) {
            rawTenure.conservadorMinas = primaryCdvConcession.conservadorMinas;
        }
        if (!rawTenure.fojas && primaryCdvConcession.fojas) {
            rawTenure.fojas = primaryCdvConcession.fojas;
        }
        if (rawTenure.vuelta === undefined && primaryCdvConcession.vuelta !== undefined) {
            rawTenure.vuelta = primaryCdvConcession.vuelta;
        }
        if (!rawTenure.numero && primaryCdvConcession.numero) {
            rawTenure.numero = primaryCdvConcession.numero;
        }
        if (rawTenure.anio === undefined && primaryCdvConcession.anio !== undefined) {
            rawTenure.anio = primaryCdvConcession.anio;
        }
        if (!rawTenure.commune && primaryCdvConcession.commune) {
            rawTenure.commune = primaryCdvConcession.commune;
        }
        if (!rawTenure.region && primaryCdvConcession.region) {
            rawTenure.region = primaryCdvConcession.region;
        }
        if (!rawTenure.registeredOwnerName && primaryCdvConcession.registeredOwnerName) {
            rawTenure.registeredOwnerName = primaryCdvConcession.registeredOwnerName;
        }
        if (!rawTenure.registeredOwnerTaxId && primaryCdvConcession.registeredOwnerTaxId) {
            rawTenure.registeredOwnerTaxId = primaryCdvConcession.registeredOwnerTaxId;
        }
        if (!rawTenure.rolNacionalMinero && primaryCdvConcession.rolNacionalMinero) {
            rawTenure.rolNacionalMinero = primaryCdvConcession.rolNacionalMinero;
        }
        if (rawTenure.cantidadPertenencias === undefined && primaryCdvConcession.cantidadPertenencias !== undefined) {
            rawTenure.cantidadPertenencias = primaryCdvConcession.cantidadPertenencias;
        }
        if (rawTenure.surfaceHa === undefined && primaryCdvConcession.surfaceHa !== undefined) {
            rawTenure.surfaceHa = primaryCdvConcession.surfaceHa;
        }
        if (!rawTenure.crsDatum && primaryCdvConcession.crsDatum) {
            rawTenure.crsDatum = primaryCdvConcession.crsDatum;
        }
        if (!rawTenure.siteSector && primaryCdvConcession.siteSector) {
            rawTenure.siteSector = primaryCdvConcession.siteSector;
        }
    }
    if (!rawTenure.commune && hydrated.locationHints?.commune) {
        rawTenure.commune = hydrated.locationHints.commune;
    }
    if (!rawTenure.region && hydrated.locationHints?.region) {
        rawTenure.region = hydrated.locationHints.region;
    }
    if (!rawTenure.siteSector && rawCdv?.siteSector) {
        rawTenure.siteSector = rawCdv.siteSector;
    }
    if (!rawTenure.siteSector && hydrated.locationHints?.siteSector) {
        rawTenure.siteSector = hydrated.locationHints.siteSector;
    }

    if (rawCdv) {
        if (Array.isArray(rawCdv.utmVertices)) {
            rawCdv.utmVertices = rawCdv.utmVertices.map((v: any) => {
                const utmText = v.rawCoordinate || '';
                const parsedUtm = utmText
                    ? parseChileanUtmFlexible(utmText, rawTenure.region || hydrated.locationHints?.region)
                    : null;
                return {
                    ...v,
                    ...(parsedUtm
                        ? {
                              utmZone: v.utmZone ?? parsedUtm.zone,
                              eastingM: v.eastingM ?? parsedUtm.eastingM,
                              northingM: v.northingM ?? parsedUtm.northingM,
                              datum:
                                  v.datum ??
                                  (parsedUtm.datum === 'SIRGAS_CHILE'
                                      ? 'SIRGAS-Chile'
                                      : parsedUtm.datum),
                          }
                        : {}),
                    evidenceRef: {
                        sourcePage: v.sourcePage,
                        ...(v.evidenceRef?.verbatimExcerpt || v.verbatimExcerpt
                            ? {
                                  verbatimExcerpt: String(
                                      v.evidenceRef?.verbatimExcerpt || v.verbatimExcerpt || ''
                                  ).slice(0, 400),
                              }
                            : {}),
                    },
                };
            });
        }
        if (Array.isArray(rawCdv.concessions)) {
            rawCdv.concessions = rawCdv.concessions.map((c: any) => ({
                ...c,
                evidenceRef: {
                    sourcePage: c.sourcePage,
                    ...(c.evidenceRef?.verbatimExcerpt || c.verbatimExcerpt
                        ? {
                              verbatimExcerpt: String(
                                  c.evidenceRef?.verbatimExcerpt || c.verbatimExcerpt || ''
                              ).slice(0, 400),
                          }
                        : {}),
                },
            }));
        }
        if (Array.isArray(rawCdv.gravamenes)) {
            rawCdv.gravamenes = rawCdv.gravamenes.map((g: any) => ({
                ...g,
                evidenceRef: {
                    sourcePage: g.sourcePage,
                    ...(g.evidenceRef?.verbatimExcerpt || g.verbatimExcerpt
                        ? {
                              verbatimExcerpt: String(
                                  g.evidenceRef?.verbatimExcerpt || g.verbatimExcerpt || ''
                              ).slice(0, 400),
                          }
                        : {}),
                },
            }));
        }
    }

    const firstUtmText = rawCdv?.utmVertices?.[0]?.rawCoordinate || null;
    const cdvVertexHints = Array.isArray(rawCdv?.utmVertices)
        ? rawCdv.utmVertices
              .filter(
                  (v: any) =>
                      typeof v.eastingM === 'number' &&
                      typeof v.northingM === 'number' &&
                      v.eastingM > 0 &&
                      v.northingM > 0
              )
              .map((v: any) => ({
                  label: v.label,
                  kind: 'CDV_VERTEX',
                  eastingM: v.eastingM as number,
                  northingM: v.northingM as number,
                  ...(v.utmZone ? { zone: `${v.utmZone}S` } : {}),
                  ...(v.datum ? { datum: v.datum } : {}),
                  sourcePage: v.sourcePage,
              }))
        : [];
    const mergedRawHints = {
        ...(hydrated.locationHints || {}),
        ...(rawTenure.siteSector && !hydrated.locationHints?.siteSector
            ? { siteSector: rawTenure.siteSector }
            : {}),
        ...(cdvVertexHints.length > 0 &&
        (!Array.isArray(hydrated.locationHints?.utmVertices) ||
            hydrated.locationHints.utmVertices.length === 0)
            ? { utmVertices: cdvVertexHints }
            : {}),
    };
    const rehydratedLocationHints = rehydrateAndSanitizeLocationHints(
        Object.keys(mergedRawHints).length > 0 ? mergedRawHints : undefined,
        rawTenure.region,
        firstUtmText
    );
    const locationHints: ExtractedLocationHints | undefined =
        rehydratedLocationHints ||
        (rawTenure.commune || rawTenure.region || rawTenure.siteSector
            ? {
                  ...(rawTenure.commune ? { commune: rawTenure.commune } : {}),
                  ...(rawTenure.region ? { region: rawTenure.region } : {}),
                  ...(rawTenure.siteSector ? { siteSector: rawTenure.siteSector } : {}),
              }
            : undefined);

    const nowMs = Date.now();
    const rawCdvIssueDate =
        normalizeIsoDateOrNull(rawTenure.cdvIssueDate) ||
        normalizeIsoDateOrNull(rawCdv?.cdvIssueDate) ||
        undefined;
    const rawCdvIssueMs = rawCdvIssueDate ? parseDateMs(rawCdvIssueDate) : null;
    const isFutureCdvIssueDate = Boolean(rawCdvIssueMs !== null && rawCdvIssueMs > nowMs);
    const cdvIssueDate = isFutureCdvIssueDate ? undefined : rawCdvIssueDate;
    if (isFutureCdvIssueDate) {
        delete rawTenure.cdvIssueDate;
        if (rawCdv) delete rawCdv.cdvIssueDate;
    } else if (cdvIssueDate && !rawTenure.cdvIssueDate) {
        rawTenure.cdvIssueDate = cdvIssueDate;
    }

    const structuredProposal: MiningDocumentExtractionResult['structuredProposal'] = {
        ...(Object.keys(rawTenure).length > 0 ? { tenure: rawTenure } : {}),
        ...(rawCdv
            ? {
                  cdv: {
                      ...rawCdv,
                      concessions: Array.isArray(rawCdv.concessions) ? rawCdv.concessions : [],
                      gravamenes: Array.isArray(rawCdv.gravamenes) ? rawCdv.gravamenes : [],
                      utmVertices: Array.isArray(rawCdv.utmVertices) ? rawCdv.utmVertices : [],
                      ...(cdvIssueDate ? { cdvIssueDate } : {}),
                      ...(rawTenure.conservadorMinas && !rawCdv.conservadorMinas
                          ? { conservadorMinas: rawTenure.conservadorMinas }
                          : {}),
                  },
              }
            : {}),
    };

    const taxIdChecks: LegalDeterministicValidationReport['taxIdChecks'] = [];
    const primaryTenureRutTrimmed =
        typeof rawTenure.registeredOwnerTaxId === 'string'
            ? rawTenure.registeredOwnerTaxId.trim()
            : '';
    const primaryTenureRutCheck = primaryTenureRutTrimmed
        ? validateTaxId(primaryTenureRutTrimmed, 'CL')
        : null;
    if (primaryTenureRutTrimmed && primaryTenureRutCheck) {
        taxIdChecks.push({
            field: 'tenure.registeredOwnerTaxId',
            value: primaryTenureRutTrimmed,
            valid: primaryTenureRutCheck.valid,
            normalized: primaryTenureRutCheck.normalized,
        });
    }
    if (Array.isArray(rawCdv?.concessions)) {
        rawCdv.concessions.forEach((concession: any, idx: number) => {
            const rawRut =
                typeof concession?.registeredOwnerTaxId === 'string'
                    ? concession.registeredOwnerTaxId.trim()
                    : '';
            if (!rawRut) return;
            const res = validateTaxId(rawRut, 'CL');
            if (
                idx === 0 &&
                primaryTenureRutCheck &&
                (res.normalized || rawRut.toUpperCase()) ===
                    (primaryTenureRutCheck.normalized || primaryTenureRutTrimmed.toUpperCase())
            ) {
                return;
            }
            taxIdChecks.push({
                field: `cdv.concessions[${idx}].registeredOwnerTaxId`,
                value: rawRut,
                valid: res.valid,
                normalized: res.normalized,
            });
        });
    }

    const cdvFreshnessStatus: CdvFreshnessStatus = evaluateCdvFreshnessStatus(
        rawCdvIssueDate,
        nowMs
    );

    // Aislamiento estricto P1: NO forzar `exploitationTitleType: 'OWNED'` ni cruzar contra `ctx.accountTaxId` (vive en P8).
    const tenureFlags: MiningTenureEvaluationFlag[] =
        Object.keys(rawTenure).length > 0
            ? evaluateMiningTenureFlags(
                  {
                      concessionType: rawTenure.concessionType || 'EXPLOITATION',
                      registeredOwnerTaxId: rawTenure.registeredOwnerTaxId || '',
                      exploitationTitleType: 'OTHER_NOTARIZED_TITLE',
                      thirdPartyContract: null,
                      cdvIssueDate: cdvIssueDate || '',
                      crsDatum: rawTenure.crsDatum || 'SIRGAS-Chile',
                  },
                  null,
                  nowMs
              )
            : [];

    // Aislamiento estricto P1: NO leer `ctx.project?.sernageomin?.expiryDate` (vive en P4/P8).
    const effectiveLegalExpiryDate: string | null = null;

    const crossCheckFlags: DynamicCrossCheckFlag[] = [];
    const flagFieldHints = new WeakMap<DynamicCrossCheckFlag, string>();

    // Evaluar CDV_AGING_76_90D (CRITICAL) y CDV_AGING_61_75D (ATTENTION) antes/sin bloqueo por CDV_AGING_ENAMI_WARNING.
    if (cdvFreshnessStatus === 'AGING_76_90') {
        crossCheckFlags.push({
            flagCode: 'CDV_AGING_76_90D',
            severity: 'CRITICAL',
            message:
                'CDV con antigüedad entre 76 y 90 días: renovación urgente requerida para trámites SERNAGEOMIN/ENAMI.',
            relatedEntity: ctx.projectId,
        });
    } else if (cdvFreshnessStatus === 'AGING_61_75') {
        crossCheckFlags.push({
            flagCode: 'CDV_AGING_61_75D',
            severity: 'ATTENTION',
            message:
                'CDV con antigüedad entre 61 y 75 días: planificar renovación próxima para trámites SERNAGEOMIN/ENAMI.',
            relatedEntity: ctx.projectId,
        });
    }

    for (const f of tenureFlags) {
        if (
            f.code === 'CDV_AGING_ENAMI_WARNING' &&
            (cdvFreshnessStatus === 'AGING_76_90' || cdvFreshnessStatus === 'AGING_61_75')
        ) {
            continue;
        }
        crossCheckFlags.push({
            flagCode: f.code,
            severity: f.severity,
            message: f.message,
            relatedEntity: ctx.projectId,
        });
    }

    const activeGravamenes = Array.isArray(rawCdv?.gravamenes)
        ? rawCdv.gravamenes.filter((g: any) => g?.active === true)
        : [];
    if (activeGravamenes.length > 0) {
        const kindsSummary = Array.from(
            new Set(
                activeGravamenes
                    .map((g: any) => String(g?.kind || '').trim())
                    .filter(Boolean)
            )
        )
            .slice(0, 3)
            .join(', ');
        const firstSourcePage = activeGravamenes.find(
            (g: any) => typeof g?.sourcePage === 'number' && g.sourcePage >= 1
        )?.sourcePage;
        const encumbranceFlag: DynamicCrossCheckFlag = {
            flagCode: 'CDV_ACTIVE_ENCUMBRANCE',
            severity: 'ATTENTION',
            message: `CDV registra ${activeGravamenes.length} gravamen o anotación vigente (${kindsSummary || 'hipoteca, prohibición o litigio'}): requiere revisión legal.`,
            relatedEntity: ctx.projectId,
            ...(typeof firstSourcePage === 'number' ? { sourcePage: firstSourcePage } : {}),
        };
        flagFieldHints.set(encumbranceFlag, 'cdv.gravamenes');
        crossCheckFlags.push(encumbranceFlag);
    }

    for (const chk of taxIdChecks) {
        if (!chk.valid) {
            const rutFlag: DynamicCrossCheckFlag = {
                flagCode: 'INVALID_CHILEAN_RUT_MOD11',
                severity: 'ATTENTION',
                message: `RUT detectado en ${chk.field} (${chk.value}) no supera validación Módulo-11; requiere verificación manual.`,
            };
            flagFieldHints.set(rutFlag, chk.field);
            crossCheckFlags.push(rutFlag);
        }
    }

    const additionalFacts: DynamicContractFact[] = enrichFactsWithEvidenceRef(
        hydrated.additionalFacts || [],
        'cdv_fact'
    );
    const extractedDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'cdv_dl'
    );

    const rawFindings = crossCheckFlags.map((flag) =>
        buildFindingFromCrossCheckFlag({
            pillarId: 'P1_CDV',
            flag,
            defaultRemediationTab: 'DOMINIO',
            defaultField: flagFieldHints.get(flag),
            casSha256: casMetadata.casSha256,
        })
    );
    if (isFutureCdvIssueDate && rawCdvIssueDate) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P1_CDV',
                ruleCode: 'CDV_MISSING_DATE',
                field: 'cdv.cdvIssueDate',
                title: `Fecha de emisión del CDV (${formatIsoToChileanDateDdMmYyyy(rawCdvIssueDate)}) es futura y requiere verificación documental.`,
                remediationTab: 'DOMINIO',
                severity: 'ATTENTION',
                kind: 'INVALID_FORMAT',
                casSha256: casMetadata.casSha256,
            })
        );
    } else if (!cdvIssueDate) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P1_CDV',
                ruleCode: 'CDV_MISSING_DATE',
                field: 'cdv.cdvIssueDate',
                title: 'CDV sin fecha de emisión declarada.',
                remediationTab: 'DOMINIO',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!rawTenure.concessionName && !primaryCdvConcession?.concessionName) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P1_CDV',
                ruleCode: 'CDV_CONCESSION_NAME_MISSING',
                field: 'tenure.concessionName',
                title: 'CDV sin nombre de concesión identificado.',
                remediationTab: 'DOMINIO',
                severity: 'CRITICAL',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!rawTenure.registeredOwnerName && !primaryCdvConcession?.registeredOwnerName) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P1_CDV',
                ruleCode: 'CDV_OWNER_NAME_MISSING',
                field: 'tenure.registeredOwnerName',
                title: 'CDV sin titular inscrito identificado.',
                remediationTab: 'DOMINIO',
                severity: 'CRITICAL',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!rawTenure.conservadorMinas || !rawTenure.fojas || !rawTenure.numero || !rawTenure.anio) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P1_CDV',
                ruleCode: 'CDV_INSCRIPTION_KEYS_MISSING',
                field: 'tenure.inscriptionKeys',
                title: 'CDV sin llaves registrales completas (Conservador, fojas, número y año).',
                remediationTab: 'DOMINIO',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!rawTenure.commune && !rawTenure.region) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P1_CDV',
                ruleCode: 'CDV_LOCATION_MISSING',
                field: 'tenure.commune',
                title: 'CDV sin comuna ni región declarada.',
                remediationTab: 'DOMINIO',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    const findings = deduplicatePillarFindings(rawFindings);
    const mergedTruncatedCollections = Array.from(
        new Set([
            ...truncatedCollections,
            ...(Array.isArray(hydrated.truncatedCollections) ? hydrated.truncatedCollections : []),
            ...(Array.isArray(windowStats?.truncatedCollections) ? windowStats.truncatedCollections : []),
        ])
    );

    return {
        mode: 'LEGAL_REGULATORY_KYC',
        documentCategory: 'CDV',
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle:
            hydrated.summaryTitle ||
            `CDV (${ctx.originalFilename || casMetadata.casSha256.slice(0, 12)})`,
        executiveSummary: hydrated.executiveSummary || undefined,
        proposedFields: hydrated.proposedFields,
        additionalFacts,
        cdvFreshnessStatus,
        locationHints,
        structuredProposal,
        deterministicValidations: {
            tenureFlags,
            crossCheckFlags,
            effectiveLegalExpiryDate,
            taxIdChecks,
            cdvFreshnessStatus,
        },
        extractedDeadlines,
        crossCheckFlags,
        findings,
        ...(windowStats ? { windowStats } : {}),
        ...(mergedTruncatedCollections.length > 0
            ? { truncatedCollections: mergedTruncatedCollections }
            : {}),
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
}
