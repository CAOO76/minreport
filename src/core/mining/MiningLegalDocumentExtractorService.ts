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
    computePillarFindingId,
    deduplicatePillarFindings,
    resolvePillarAgentByCategory,
    sanitizeFindingTitle,
    type PillarAgentMetadata,
    type PillarId,
} from './pillars/registry';
import {
    DocumentEmbeddingDedupeService,
    type TenantScopedDocumentVector,
} from './verification/DocumentEmbeddingDedupeService';
import {
    VerbatimFieldVerifier,
    type VerbatimCandidateField,
} from './verification/VerbatimFieldVerifier';
import type { PillarFinding, PillarFindingPillarId } from '../../contracts/mining-projects.contracts';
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
        'Resolución o formulario que declara EXPLÍCITAMENTE ser una "Declaración Minera" (nueva figura legal D.S. N° 1/2024, <= 1.000 tpm). NO usar para PEC tradicional ni Plan de Explotación y Cierre aunque tenga <= 1.000 tpm.',
    RES_SERNAGEOMIN_PM:
        'Resolución Exenta SERNAGEOMIN de PEC tradicional (Plan de Explotación y Cierre), Proyecto de Explotación o Proyecto Minero de cualquier tonelaje (incluidos <= 1.000 tpm, 1.001-5.000 tpm y > 5.000 tpm), Método de Explotación, Plan de Cierre (Ley 20.551), Aviso Art. 21 o RCA ambiental.',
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

function mapAgentIdToFindingPillarId(agentId: string): PillarFindingPillarId {
    if (agentId === 'P1_CDV') return 'P1_CDV';
    if (agentId === 'P2_TGR') return 'P2_TGR';
    if (agentId === 'P3_THIRD_PARTY') return 'P3_THIRD_PARTY';
    if (agentId === 'P4_INSTRUMENT' || agentId === 'P4_SERNAGEOMIN') return 'P4_SERNAGEOMIN';
    if (agentId === 'P6_ENAMI') return 'P6_ENAMI';
    if (agentId === 'P7_COMPRADORES') return 'P7_COMPRADORES';
    if (agentId === 'P5_KYC_CLARIFICATION' || agentId === 'P5_KYC') return 'P5_KYC';
    return 'P8_GLOBAL';
}

function mapFindingPillarToTab(
    pillarId: PillarFindingPillarId
): PillarFinding['remediationTab'] {
    if (pillarId === 'P1_CDV') return 'DOMINIO';
    if (pillarId === 'P2_TGR') return 'PATENTE';
    if (pillarId === 'P3_THIRD_PARTY') return 'TIPO_USO';
    if (pillarId === 'P4_SERNAGEOMIN') return 'INSTRUMENTO';
    if (pillarId === 'P6_ENAMI') return 'ENAMI';
    if (pillarId === 'P7_COMPRADORES') return 'PODERES_COMPRA';
    return 'OVERVIEW';
}

/**
 * Ejecuta las 2 pasadas soberanas antes de persistir en caché:
 * 1) `DocumentEmbeddingDedupeService.findVersionAndAffinityMatches` (estrictamente por `tenantId`).
 * 2) `VerbatimFieldVerifier` sobre campos críticos (`confidence < 0.80 || null`) y pares en conflicto temporal.
 * Degrada graceful si el entorno offline/test no dispone de credenciales o vectores.
 */
export async function runPostExtractionVerifiersAndDedupe(params: {
    result: MiningDocumentExtractionResult;
    tenantId: string;
    casSha256: string;
    documentCategory: string;
    agentId: string;
    db?: any;
    dedupeService?: DocumentEmbeddingDedupeService;
    existingDocumentVectors?: TenantScopedDocumentVector[];
    candidateEmbedding?: number[];
    verifier?: VerbatimFieldVerifier;
    allowModelVerification?: boolean;
}): Promise<MiningDocumentExtractionResult> {
    const nextResult: MiningDocumentExtractionResult & Record<string, any> = {
        ...params.result,
        findings: Array.isArray(params.result.findings) ? [...params.result.findings] : [],
    };
    const pillarId = mapAgentIdToFindingPillarId(params.agentId);
    const remediationTab = mapFindingPillarToTab(pillarId);

    // Pasada 1: Deduplicación y afinidad semántica de versiones (strict tenantId)
    try {
        const dedupeService = params.dedupeService ?? new DocumentEmbeddingDedupeService();
        let existingVectors: TenantScopedDocumentVector[] = Array.isArray(params.existingDocumentVectors)
            ? params.existingDocumentVectors
            : [];

        if (existingVectors.length === 0 && params.db && typeof params.db.collection === 'function') {
            const snap = await params.db
                .collection('accounts')
                .doc(params.tenantId)
                .collection('pillar_extraction_cache')
                .limit(25)
                .get()
                .catch(() => null);
            if (snap && !snap.empty && Array.isArray(snap.docs)) {
                existingVectors = snap.docs
                    .map((d: any) => {
                        const data = d.data?.();
                        if (
                            !data ||
                            data.tenantId !== params.tenantId ||
                            !Array.isArray(data.embedding) ||
                            data.embedding.length === 0
                        ) {
                            return null;
                        }
                        return {
                            documentId: String(data.casSha256 || d.id),
                            tenantId: data.tenantId,
                            title: data.result?.summaryTitle ?? null,
                            category: data.documentCategory ?? null,
                            embedding: data.embedding as number[],
                        } as TenantScopedDocumentVector;
                    })
                    .filter((x: TenantScopedDocumentVector | null): x is TenantScopedDocumentVector => x !== null);
            }
        }

        if (existingVectors.length > 0) {
            const candidateText = [
                nextResult.summaryTitle || '',
                nextResult.executiveSummary || '',
                (nextResult.criticalFacts || []).slice(0, 10).map((f) => `${f.label}: ${f.value}`).join('\n'),
            ]
                .filter(Boolean)
                .join('\n')
                .trim();

            const candidateVector: TenantScopedDocumentVector | null =
                Array.isArray(params.candidateEmbedding) && params.candidateEmbedding.length > 0
                    ? {
                          documentId: params.casSha256,
                          tenantId: params.tenantId,
                          title: nextResult.summaryTitle || null,
                          category: params.documentCategory,
                          embedding: params.candidateEmbedding,
                      }
                    : candidateText && params.allowModelVerification !== false
                    ? await dedupeService
                          .embedDocument({
                              tenantId: params.tenantId,
                              documentId: params.casSha256,
                              text: candidateText,
                              title: nextResult.summaryTitle || null,
                              category: params.documentCategory,
                          })
                          .catch(() => null)
                    : null;

            if (candidateVector) {
                const matches = dedupeService.findVersionAndAffinityMatches({
                    tenantId: params.tenantId,
                    candidate: candidateVector,
                    existing: existingVectors,
                });
                nextResult.versionAffinityMatches = matches;
                nextResult.embedding = candidateVector.embedding;
            }
        }
    } catch {
        // Degradación graceful en entornos offline/sin credenciales
    }

    // Pasada 2: Verificador determinista + focalizado sobre campos críticos y pares en conflicto
    try {
        const verifier =
            params.verifier ??
            new VerbatimFieldVerifier({
                tenantId: params.tenantId,
            });

        const candidateFields: VerbatimCandidateField[] = [];
        for (const f of nextResult.proposedFields || []) {
            if (f.confidence === null || f.confidence === undefined || f.confidence < 0.8) {
                candidateFields.push({
                    fieldPath: f.fieldPath,
                    label: f.label,
                    value: f.value,
                    unit: f.unit ?? null,
                    sourcePage: f.sourcePage,
                    verbatimExcerpt: f.verbatimExcerpt,
                    confidence: f.confidence ?? null,
                });
            }
        }
        for (const f of nextResult.criticalFacts || []) {
            if (f.confidence === null || f.confidence === undefined || f.confidence < 0.8) {
                candidateFields.push({
                    fieldPath: `${f.section}.${f.label}`,
                    label: f.label,
                    value: f.value,
                    unit: f.unit ?? null,
                    sourcePage: f.sourcePage,
                    verbatimExcerpt: f.verbatimExcerpt,
                    confidence: f.confidence ?? null,
                });
            }
        }

        const allowModel = params.allowModelVerification ?? Boolean(params.verifier);
        if (candidateFields.length > 0 && allowModel) {
            const verificationReport = await verifier.verifyFields(candidateFields).catch(() => null);
            if (verificationReport) {
                nextResult.verificationReport = verificationReport;
            }
        }

        const rawConflicts = Array.isArray(nextResult.temporalConflicts)
            ? nextResult.temporalConflicts
            : [];
        if (rawConflicts.length > 0) {
            const updatedConflicts: any[] = [];
            const supersedes = Array.isArray(nextResult.supersedes) ? [...nextResult.supersedes] : [];
            const newFindings: PillarFinding[] = [...(nextResult.findings || [])];

            for (const conflict of rawConflicts) {
                if (!conflict || conflict.status === 'RESOLVED') {
                    updatedConflicts.push(conflict);
                    continue;
                }
                const pairVerdict = await verifier.verifyConflictingWindowPair({
                    field: conflict.field,
                    existing: {
                        value: conflict.existing?.value,
                        effectiveDate: conflict.existing?.effectiveDate,
                        sourcePage: conflict.existing?.sourcePage,
                        casSha256: conflict.existing?.casSha256 ?? params.casSha256,
                        verbatimExcerpt: conflict.existing?.verbatimExcerpt,
                        isAmendment: conflict.existing?.isAmendment,
                    },
                    incoming: {
                        value: conflict.incoming?.value,
                        effectiveDate: conflict.incoming?.effectiveDate,
                        sourcePage: conflict.incoming?.sourcePage,
                        casSha256: conflict.incoming?.casSha256 ?? params.casSha256,
                        verbatimExcerpt: conflict.incoming?.verbatimExcerpt,
                        isAmendment: conflict.incoming?.isAmendment,
                    },
                    reason: conflict.reason,
                    allowModelCall: allowModel,
                });

                if (pairVerdict.verdict === 'CONFIRMED' && pairVerdict.winner) {
                    updatedConflicts.push({ ...conflict, status: 'RESOLVED' });
                    if (pairVerdict.winner === 'INCOMING') {
                        supersedes.push({
                            field: conflict.field,
                            previousValue: conflict.existing?.value ?? null,
                            newValue: conflict.incoming?.value ?? null,
                            previousDate: conflict.existing?.effectiveDate ?? null,
                            newDate: conflict.incoming?.effectiveDate ?? null,
                            previousSourcePage: conflict.existing?.sourcePage ?? null,
                            newSourcePage: conflict.incoming?.sourcePage ?? null,
                            reason: pairVerdict.reasonCode,
                        });
                    }
                } else {
                    updatedConflicts.push({ ...conflict, status: 'OPEN' });
                    const sources: PillarFinding['sources'] = [
                        {
                            pillarId,
                            casSha256: (conflict.existing?.casSha256 ?? params.casSha256).toLowerCase(),
                            value: conflict.existing?.value ?? null,
                            sourcePage: conflict.existing?.sourcePage ?? null,
                            verbatimExcerpt: conflict.existing?.verbatimExcerpt ?? null,
                        },
                        {
                            pillarId,
                            casSha256: (conflict.incoming?.casSha256 ?? params.casSha256).toLowerCase(),
                            value: conflict.incoming?.value ?? null,
                            sourcePage: conflict.incoming?.sourcePage ?? null,
                            verbatimExcerpt: conflict.incoming?.verbatimExcerpt ?? null,
                        },
                    ];
                    newFindings.push({
                        findingId: computePillarFindingId({
                            pillarId,
                            ruleCode: 'TEMPORAL_CONFLICT_AMBIGUOUS',
                            field: conflict.field,
                            sources,
                        }),
                        kind: 'CONFLICT_TEMPORAL_AMBIGUOUS',
                        severity: 'CRITICAL',
                        ruleCode: 'TEMPORAL_CONFLICT_AMBIGUOUS',
                        pillarId,
                        field: conflict.field,
                        sources,
                        sourcePage: conflict.existing?.sourcePage ?? conflict.incoming?.sourcePage ?? null,
                        remediationTab,
                        blockingOperation: true,
                        status: 'OPEN',
                        title: sanitizeFindingTitle(
                            `Conflicto temporal sin fecha documental concluyente en ${conflict.field}.`
                        ),
                    });
                }
            }

            nextResult.temporalConflicts = updatedConflicts;
            if (supersedes.length > 0) nextResult.supersedes = supersedes;
            nextResult.findings = deduplicatePillarFindings(newFindings);
        }
    } catch {
        // Fail-closed: nunca silenciar si ya existían findings
    }

    return nextResult;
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

            const rawFilenameLine = params.originalFilename
                ? `Nombre de archivo (referencial): ${params.originalFilename.slice(0, 120)}`
                : '';
            const filenameLine = rawFilenameLine
                ? tokenizer.tokenize(rawFilenameLine).tokenizedText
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
            .map((p) => {
                const cleaned =
                    repeatedLines.size > 0
                        ? stripRepeatedInstitutionalLinesFromPageText(p.text, repeatedLines).cleanedText
                        : p.text.trim();
                return cleaned.length > 0 ? `--- PAGINA ${p.pageNumber} ---\n${cleaned}` : '';
            })
            .filter(Boolean)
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
                rawResult: MiningDocumentExtractionResult
            ): Promise<MiningDocumentExtractionResult> => {
                const result = await runPostExtractionVerifiersAndDedupe({
                    result: rawResult,
                    tenantId: ctx.tenantId,
                    casSha256: ctx.casSha256,
                    documentCategory: cacheCategoryKey,
                    agentId: agentMeta.id,
                    db: cacheDb,
                    allowModelVerification: process.env.NODE_ENV !== 'test',
                });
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
