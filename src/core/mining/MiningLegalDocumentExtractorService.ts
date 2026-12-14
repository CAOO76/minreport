import { z } from 'zod';
import {
    computeEffectiveLegalExpiryDate,
    DynamicContractDigestSchema,
    DynamicContractFactSchema,
    DynamicCrossCheckFlagSchema,
    DynamicExtractedDeadlineSchema,
    evaluateMiningTenureFlags,
    MiningDocumentCategorySchema,
    type DynamicContractDigest,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type MiningDocumentCategory,
    type MiningProjectProfile,
    type MiningTenure,
    type MiningTenureEvaluationFlag,
} from '../../contracts/mining-projects.contracts';
import type { MediaAccessTier } from '../../contracts/media.contracts';
import { validateTaxId } from '../../utils/taxIdValidator';
import {
    DEFAULT_LEGAL_SCAN_DPI,
    DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS,
    extractPdfPageTexts,
    renderPdfPageToPng,
    type ExtractedPdfPageText,
} from '../media/PdfPageExtractor';
import { createEphemeralLegalTokenizer } from '../privacy/ConfidentialityAirlockService';
import { ResilientAIClient, type InlineMediaPart } from '../resilient-ai-client';

/**
 * MINING LEGAL DOCUMENT EXTRACTOR SERVICE v1.0 (Fase 1 — Proyectos Mineros Chile)
 *
 * Pipeline soberano Ley N° 21.719 / Paid-Tier CDPA Zero-Training:
 * 1. Compuerta Nivel 0 (`ResilientAIClient.decide()` con `bypassCache: true`, `TENANT_PRIVATE`)
 *    para clasificar el PDF dentro de las 12 categorías legales/comerciales mineras de Chile.
 * 2. Carril A `TENANT_PRIVATE` (`useGoogleSearch: false`, `bypassCache: true`):
 *    - En páginas con texto nativo (`>= 160` chars): aplica Tokenizador Reversible Efímero en RAM
 *      (6 patrones: `RUT`, `TEL`, `EMAIL`, `UTM`, `GPS`, `CONTRACT`), re-hidrata tras validar Zod
 *      y destruye el mapa (`destroy()`) en bloque `finally`.
 *    - En páginas escaneadas (`< 160` chars): renderiza PNG `180 DPI` vía `PdfPageExtractor` (`mupdf` WASM)
 *      y envía `InlineMediaPart[]` bajo CDPA Zero-Training sin caché ni logging.
 * 3. Dos modos de salida:
 *    - Modo Legal/Propiedad/SERNAGEOMIN/KYC: propuestas HITL tipadas + página + confianza + validaciones deterministas.
 *    - Modo Dinámico Caso a Caso (ENAMI y Otros Poderes de Compra — CERO formularios preestablecidos):
 *      genera `DynamicContractDigestSchema` (`criticalFacts[]` solo con hechos reales presentes en el PDF +
 *      `extractedDeadlines[]` + `crossCheckFlags[]` cruzando arriendo y tope SERNAGEOMIN).
 */

const DYNAMIC_OFFTAKE_CATEGORIES = new Set<MiningDocumentCategory>([
    'ENAMI_PADRON',
    'ENAMI_CONTRACT',
    'PRIVATE_BUYER_CONTRACT',
    'MAQUILA_AGREEMENT',
]);

const DOCUMENT_CATEGORY_CRITERIA: Record<MiningDocumentCategory, string> = {
    CARPETA_SII: 'Carpeta Tributaria Electrónica SII o e-RUT de empresa chilena (giros, inicio de actividades, domicilio tributario).',
    PODERES_RES_CBR: 'Escritura o certificado de vigencia societaria y poderes (RES Tu Empresa en un Día Ley 20.659 con CVE, o CBR).',
    CDV: 'Certificado de Dominio Vigente (o Hipotecas/Mensura) del Conservador de Minas chileno (fojas, número, año, concesión).',
    CONTRATO_TERCERO: 'Contrato de arrendamiento minero, explotación/pirquén, opción de compra Art. 169, usufructo o cesión de pertenencias.',
    RES_SERNAGEOMIN_DM: 'Resolución Exenta de Declaración Minera SERNAGEOMIN (<= 1.000 tpm, DS 132 Título XV / DS 1/2024) o Aviso Art. 21.',
    RES_SERNAGEOMIN_PM: 'Resolución Exenta SERNAGEOMIN de Método de Explotación, Plan de Cierre (Ley 20.551) o RCA ambiental.',
    PATENTE_TGR: 'Comprobante de pago de Patente Minera en Tesorería General de la República (TGR) o nómina rebaja art. 142 bis/ter.',
    ENAMI_PADRON: 'Certificado o resolución de Padrón Minero ENAMI (Ventanilla Minera/Kairos, vigencia semestral, cupo TMS/mes, plantas).',
    ENAMI_CONTRACT: 'Contrato escrito de compraventa de minerales, tarifa especial o maquila suscrito con ENAMI.',
    PRIVATE_BUYER_CONTRACT: 'Contrato de compra/venta de mineral, concentrado o precipitado con poder de compra privado, trader o fundición.',
    MAQUILA_AGREEMENT: 'Contrato de procesamiento o maquila en planta de beneficio de terceros.',
    OTRO: 'Otro documento minero, técnico o comercial que no encaja exactamente en las categorías anteriores.',
};

const LegalProposedFieldSchema = z.object({
    fieldPath: z.string().trim().min(1).max(120),
    section: z.string().trim().min(1).max(100),
    label: z.string().trim().min(1).max(160),
    value: z.string().trim().min(1).max(500),
    unit: z.string().trim().max(40).optional(),
    sourcePage: z.number().int().min(1).max(2000),
    verbatimExcerpt: z.string().trim().min(1).max(600),
    confidence: z.number().min(0).max(1),
});

const LegalStructuredExtractionAiSchema = z.object({
    summaryTitle: z.string().trim().max(220).optional().default(''),
    proposedFields: z.array(LegalProposedFieldSchema).max(120).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(40).default([]),
    structuredProposal: z
        .object({
            kyc: z
                .object({
                    legalName: z.string().trim().optional(),
                    taxId: z.string().trim().optional(),
                    siiActivityCodes: z.array(z.string().trim()).optional(),
                    legalAddressStreet: z.string().trim().optional(),
                    legalAddressCommune: z.string().trim().optional(),
                    legalAddressRegion: z.string().trim().optional(),
                    repFullName: z.string().trim().optional(),
                    repTaxId: z.string().trim().optional(),
                    powerRegistryType: z.enum(['RES', 'CBR']).optional(),
                    cveOrFolio: z.string().trim().optional(),
                    powerIssueDate: z.string().trim().optional(),
                })
                .optional(),
            tenure: z
                .object({
                    conservadorMinas: z.string().trim().optional(),
                    fojas: z.string().trim().optional(),
                    numero: z.string().trim().optional(),
                    anio: z.number().int().optional(),
                    concessionName: z.string().trim().optional(),
                    concessionType: z.enum(['EXPLOITATION', 'EXPLORATION']).optional(),
                    commune: z.string().trim().optional(),
                    region: z.string().trim().optional(),
                    surfaceHa: z.number().positive().optional(),
                    rolNacionalMinero: z.string().trim().optional(),
                    crsDatum: z.enum(['SIRGAS-Chile', 'WGS84', 'PSAD56']).optional(),
                    registeredOwnerName: z.string().trim().optional(),
                    registeredOwnerTaxId: z.string().trim().optional(),
                    cdvIssueDate: z.string().trim().optional(),
                    exploitationTitleType: z
                        .enum([
                            'OWNED',
                            'LEASE',
                            'EXPLOITATION_CONTRACT',
                            'PURCHASE_OPTION_ART169',
                            'USUFRUCT',
                            'MANDATE_OR_CESSION',
                        ])
                        .optional(),
                    thirdPartyGrantorName: z.string().trim().optional(),
                    thirdPartyGrantorTaxId: z.string().trim().optional(),
                    thirdPartyStartDate: z.string().trim().optional(),
                    thirdPartyEndDate: z.string().trim().optional(),
                    notaryOrRegistryRef: z.string().trim().optional(),
                    hipotecasInscribed: z.boolean().optional(),
                })
                .optional(),
            sernageomin: z
                .object({
                    regulatoryStage: z
                        .enum([
                            'DESIGN_NO_EXPLOITATION',
                            'DECLARACION_MINERA',
                            'PROYECTO_MINERO_PEQUENA',
                            'REGIMEN_GENERAL_MEDIANA',
                        ])
                        .optional(),
                    resolutionNumber: z.string().trim().optional(),
                    resolutionDate: z.string().trim().optional(),
                    expiryDate: z.string().trim().optional(),
                    authorizedMonthlyTpm: z.number().nonnegative().optional(),
                    art21NoticeDate: z.string().trim().optional(),
                    closurePlanResolution: z.string().trim().optional(),
                    closurePlanType: z.enum(['EXEMPT_DM', 'SIMPLIFIED', 'GENERAL', 'PENDING']).optional(),
                    rcaNumber: z.string().trim().optional(),
                })
                .optional(),
            tgrPatent: z
                .object({
                    paidYears: z.array(z.number().int()).optional(),
                    reducedBenefit: z.boolean().optional(),
                    rolNacionalMinero: z.string().trim().optional(),
                })
                .optional(),
        })
        .optional()
        .default({}),
});

const DynamicOfftakeAiSchema = z.object({
    buyerEntityName: z.string().trim().min(1).max(200),
    modality: z.string().trim().min(1).max(160),
    summaryTitle: z.string().trim().max(220).optional(),
    contractEndDate: z.string().trim().optional(),
    monthlyVolumeLimitTms: z.number().nonnegative().optional(),
    enamiPadronNumber: z.string().trim().optional(),
    enamiIssueDate: z.string().trim().optional(),
    enamiExpiryDate: z.string().trim().optional(),
    enamiEnabledPlants: z.array(z.string().trim()).optional(),
    criticalFacts: z.array(DynamicContractFactSchema).max(200).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).default([]),
    aiCrossCheckFlags: z.array(DynamicCrossCheckFlagSchema).max(40).default([]),
});

export interface LegalProposedField extends z.infer<typeof LegalProposedFieldSchema> {}

export interface LegalDeterministicValidationReport {
    tenureFlags: MiningTenureEvaluationFlag[];
    crossCheckFlags: DynamicCrossCheckFlag[];
    effectiveLegalExpiryDate: string | null;
    taxIdChecks: Array<{ field: string; value: string; valid: boolean; normalized: string }>;
}

export interface MiningDocumentExtractionContext {
    tenantId: string;
    projectId?: string;
    accountTaxId?: string | null;
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
    casSha256: string;
    originalFilename?: string;
    originalBytes: number;
    optimizedBytes: number;
    savingsPct: number;
    accessTier?: MediaAccessTier;
    hintCategory?: MiningDocumentCategory;
    maxPages?: number;
}

export interface MiningDocumentExtractionResult {
    mode: 'LEGAL_REGULATORY_KYC' | 'DYNAMIC_OFFTAKE_DIGEST';
    documentCategory: MiningDocumentCategory;
    classificationConfidence: number;
    classificationEngine: string;
    summaryTitle: string;
    proposedFields: LegalProposedField[];
    structuredProposal?: z.infer<typeof LegalStructuredExtractionAiSchema>['structuredProposal'];
    deterministicValidations?: LegalDeterministicValidationReport;
    digest?: DynamicContractDigest;
    extractedDeadlines: DynamicExtractedDeadline[];
    crossCheckFlags: DynamicCrossCheckFlag[];
    casMetadata: {
        casSha256: string;
        originalFilename?: string;
        originalBytes: number;
        optimizedBytes: number;
        savingsPct: number;
        accessTier: MediaAccessTier;
    };
    pageStats: {
        totalPages: number;
        nativeTextPages: number;
        scannedPagesRendered: number;
        tokenizedPiiCount: number;
    };
}

function normalizeIsoDateOrNull(raw?: string | null): string | null {
    const clean = String(raw || '').trim();
    const match = clean.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : null;
}

function parseDateMs(raw?: string | null): number | null {
    const iso = normalizeIsoDateOrNull(raw);
    if (!iso) return null;
    const ms = Date.parse(`${iso}T00:00:00.000Z`);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * Evalúa coherencia cruzada determinista para poderes de compra / contratos ENAMI y privados
 * contra vigencia del arriendo/título minero y tope mensual autorizado SERNAGEOMIN.
 */
export function evaluateOfftakeCrossCheckFlags(params: {
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
    contractEndDate?: string | null;
    monthlyVolumeLimitTms?: number | null;
    extractedDeadlines?: DynamicExtractedDeadline[];
    aiFlags?: DynamicCrossCheckFlag[];
}): DynamicCrossCheckFlag[] {
    const flags: DynamicCrossCheckFlag[] = [...(params.aiFlags || [])];
    const seenCodes = new Set<string>(flags.map((f) => f.flagCode));
    const pushUnique = (flag: DynamicCrossCheckFlag) => {
        if (!seenCodes.has(flag.flagCode)) {
            seenCodes.add(flag.flagCode);
            flags.push(flag);
        }
    };

    const project = params.project;
    const tenures = params.existingTenures || [];

    if (project?.regulatoryStage === 'DESIGN_NO_EXPLOITATION') {
        pushUnique({
            flagCode: 'PROJECT_IN_DESIGN_NO_EXPLOITATION',
            severity: 'CRITICAL',
            message:
                'La faena se encuentra en estado DESIGN_NO_EXPLOITATION (sin resolución SERNAGEOMIN vigente para entrega comercial).',
            relatedEntity: project.projectId,
        });
    }

    if (project?.operationalStatus === 'TITLE_EXPIRED') {
        pushUnique({
            flagCode: 'PROJECT_TITLE_EXPIRED',
            severity: 'CRITICAL',
            message:
                'La faena figura en estado TITLE_EXPIRED: título habilitante o permiso SERNAGEOMIN vencido.',
            relatedEntity: project.projectId,
        });
    }

    if (tenures.some((t) => t.concessionType === 'EXPLORATION')) {
        pushUnique({
            flagCode: 'EXPLORATION_CONCESSION_NO_EXPLOITATION',
            severity: 'CRITICAL',
            message:
                'Existe al menos una concesión de EXPLORACIÓN (pedimento/manifestación) en la faena que no habilita explotación.',
            relatedEntity: project?.projectId,
        });
    }

    // Cruce 1: vigencia del contrato comercial vs vigencia de arriendo/contrato tercero y effectiveLegalExpiryDate
    const leaseExpiryDates: string[] = [];
    for (const t of tenures) {
        if (t.thirdPartyContract?.endDate) {
            const iso = normalizeIsoDateOrNull(t.thirdPartyContract.endDate);
            if (iso) leaseExpiryDates.push(iso);
        }
        if (t.effectiveLegalExpiryDate) {
            const iso = normalizeIsoDateOrNull(t.effectiveLegalExpiryDate);
            if (iso) leaseExpiryDates.push(iso);
        }
    }
    if (project?.effectiveLegalExpiryDate) {
        const iso = normalizeIsoDateOrNull(project.effectiveLegalExpiryDate);
        if (iso) leaseExpiryDates.push(iso);
    }
    if (project?.sernageomin?.expiryDate) {
        const iso = normalizeIsoDateOrNull(project.sernageomin.expiryDate);
        if (iso) leaseExpiryDates.push(iso);
    }

    let earliestLegalExpiryIso: string | null = null;
    for (const iso of leaseExpiryDates) {
        earliestLegalExpiryIso = computeEffectiveLegalExpiryDate(earliestLegalExpiryIso, iso);
    }

    const candidateContractDates: Array<{ iso: string; sourcePage?: number }> = [];
    const directEnd = normalizeIsoDateOrNull(params.contractEndDate);
    if (directEnd) {
        candidateContractDates.push({ iso: directEnd });
    }
    for (const dl of params.extractedDeadlines || []) {
        const dlIso = normalizeIsoDateOrNull(dl.dueDate);
        if (dlIso) {
            candidateContractDates.push({ iso: dlIso, sourcePage: dl.sourcePage });
        }
    }

    const legalExpiryMs = parseDateMs(earliestLegalExpiryIso);
    if (legalExpiryMs !== null && candidateContractDates.length > 0) {
        for (const cand of candidateContractDates) {
            const candMs = parseDateMs(cand.iso);
            if (candMs !== null && candMs > legalExpiryMs) {
                pushUnique({
                    flagCode: 'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY',
                    severity: 'CRITICAL',
                    message: `La vigencia del contrato de compra/padrón (${cand.iso}) excede la expiración legal habilitante de la faena (${earliestLegalExpiryIso}).`,
                    relatedEntity: project?.projectId,
                    ...(cand.sourcePage ? { sourcePage: cand.sourcePage } : {}),
                });
                break;
            }
        }
    }

    // Cruce 2: cupo mensual del poder de compra vs tope SERNAGEOMIN autorizado (tpm)
    const authorizedTpm = Number(project?.sernageomin?.authorizedMonthlyTpm ?? 0);
    const contractMonthlyTms = Number(params.monthlyVolumeLimitTms ?? 0);
    if (authorizedTpm > 0 && contractMonthlyTms > authorizedTpm) {
        pushUnique({
            flagCode: 'OFFTAKE_QUOTA_EXCEEDS_SERNAGEOMIN_TPM',
            severity: 'CRITICAL',
            message: `Cupo mensual del poder de compra (${contractMonthlyTms} TMS/mes) excede el tope autorizado SERNAGEOMIN de la faena (${authorizedTpm} tpm).`,
            relatedEntity: project?.projectId,
        });
    }

    return flags;
}

export class MiningLegalDocumentExtractorService {
    private static readonly MAX_SCANNED_PAGES_TO_RENDER = 8;
    private static readonly MAX_NATIVE_TEXT_CHARS = 90_000;

    /**
     * Compuerta Nivel 0 (`ResilientAIClient.decide()` con `bypassCache: true`, `TENANT_PRIVATE`):
     * Clasifica el documento PDF en una de las 12 categorías legales/mineras de Chile.
     */
    public static async classifyDocument(params: {
        tenantId: string;
        pages: ExtractedPdfPageText[];
        scannedPreviewMedia: InlineMediaPart[];
        originalFilename?: string;
        hintCategory?: MiningDocumentCategory;
    }): Promise<{
        category: MiningDocumentCategory;
        confidence: number;
        engineUsed: string;
    }> {
        const previewNativeText = params.pages
            .slice(0, 4)
            .map((p) => `[PAG ${p.pageNumber}]\n${p.text.slice(0, 2200)}`)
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
                    if (parsedCat.data === 'OTRO' && params.hintCategory && conf < 0.65) {
                        return {
                            category: params.hintCategory,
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
                category: params.hintCategory || 'OTRO',
                confidence: 0.5,
                engineUsed: decisionRes.engineUsed,
            };
        } finally {
            tokenizer.destroy();
        }
    }

    /**
     * Pipeline principal de extracción soberana sobre un buffer PDF ya digerido en CAS.
     */
    public static async extractFromPdfBuffer(
        pdfBuffer: Buffer,
        ctx: MiningDocumentExtractionContext
    ): Promise<MiningDocumentExtractionResult> {
        const maxPages = Math.max(1, Math.min(80, ctx.maxPages || 40));
        const pages = await extractPdfPageTexts(pdfBuffer, maxPages, DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS);

        const nativePages = pages.filter((p) => !p.isScannedCandidate);
        const scannedPages = pages.filter((p) => p.isScannedCandidate);

        // Renderizar páginas escaneadas (< 160 chars) a 180 DPI PNG para OCR multimodal bajo CDPA Zero-Training
        const renderedScannedMedia: InlineMediaPart[] = [];
        const renderedPageNumbers: number[] = [];
        const scannedSubset = scannedPages.slice(0, this.MAX_SCANNED_PAGES_TO_RENDER);

        for (const sp of scannedSubset) {
            const rendered = await renderPdfPageToPng(pdfBuffer, sp.pageIndex, DEFAULT_LEGAL_SCAN_DPI);
            if (rendered && rendered.pngBuffer.length > 0) {
                renderedScannedMedia.push({
                    mimeType: 'image/png',
                    dataBase64: rendered.pngBuffer.toString('base64'),
                });
                renderedPageNumbers.push(sp.pageNumber);
            }
        }

        // Si el PDF devolvió 0 páginas con texto y 0 escaneadas (fallback defensivo página 0)
        if (pages.length === 0) {
            const firstPage = await renderPdfPageToPng(pdfBuffer, 0, DEFAULT_LEGAL_SCAN_DPI);
            if (firstPage && firstPage.pngBuffer.length > 0) {
                renderedScannedMedia.push({
                    mimeType: 'image/png',
                    dataBase64: firstPage.pngBuffer.toString('base64'),
                });
                renderedPageNumbers.push(1);
            }
        }

        // Compuerta Nivel 0: clasificación documental (`bypassCache: true`, `TENANT_PRIVATE`)
        const classification = await this.classifyDocument({
            tenantId: ctx.tenantId,
            pages,
            scannedPreviewMedia: renderedScannedMedia,
            originalFilename: ctx.originalFilename,
            hintCategory: ctx.hintCategory,
        });

        const documentCategory = classification.category;
        const casMetadata = {
            casSha256: ctx.casSha256,
            originalFilename: ctx.originalFilename,
            originalBytes: ctx.originalBytes,
            optimizedBytes: ctx.optimizedBytes,
            savingsPct: ctx.savingsPct,
            accessTier: ctx.accessTier || ('CONTRACTUAL_PRIVATE' as MediaAccessTier),
        };

        const rawNativeCombined = nativePages
            .map((p) => `--- PAGINA ${p.pageNumber} ---\n${p.text}`)
            .join('\n\n')
            .slice(0, this.MAX_NATIVE_TEXT_CHARS);

        const tokenizer = createEphemeralLegalTokenizer();

        try {
            const tokenizedNative = rawNativeCombined
                ? tokenizer.tokenize(rawNativeCombined)
                : { tokenizedText: '', tokenCount: 0, categories: [] };

            const scannedHeader =
                renderedPageNumbers.length > 0
                    ? `\n[PÁGINAS ESCANEADAS ADJUNTAS COMO IMÁGENES PNG 180 DPI EN ORDEN: ${renderedPageNumbers.join(', ')}]`
                    : '';

            const isDynamicOfftakeMode =
                DYNAMIC_OFFTAKE_CATEGORIES.has(documentCategory) ||
                (documentCategory === 'OTRO' &&
                    ctx.hintCategory &&
                    DYNAMIC_OFFTAKE_CATEGORIES.has(ctx.hintCategory));

            const pageStats = {
                totalPages: Math.max(pages.length, renderedPageNumbers.length),
                nativeTextPages: nativePages.length,
                scannedPagesRendered: renderedScannedMedia.length,
                tokenizedPiiCount: tokenizedNative.tokenCount,
            };

            // ── MODO B: DINÁMICO CASO A CASO (ENAMI & OTROS PODERES DE COMPRA — CERO FORMULARIOS) ──
            if (isDynamicOfftakeMode) {
                const prompt = [
                    `Actúa como Abogado Minero y Analista Comercial de Poderes de Compra en Chile (${documentCategory}).`,
                    'REGLAS INVIOLABLES:',
                    '1. CERO FORMULARIOS PREESTABLECIDOS y TOLERANCIA CERO A ALUCINACIONES: extrae ÚNICAMENTE hechos reales explícitamente presentes en el PDF.',
                    '2. NO inventes valores ausentes ni completes con supuestos. Si un dato no está en el documento, simplemente omítelo de `criticalFacts`.',
                    '3. Conserva EXACTAMENTE los marcadores de tokenización (ej. `<<RUT_1>>`, `<<CONTRACT_1>>`, `<<EMAIL_1>>`, `<<TEL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`) tal como aparecen en el texto.',
                    '4. Para cada hecho en `criticalFacts[]` incluye: `section`, `label`, `value`, `unit` (si aplica), `severity` ("NOMINAL" | "ATTENTION" | "CRITICAL"), `sourcePage` (número de página 1-based), `verbatimExcerpt` (cita literal exacta <= 300 chars) y `confidence` (0..1).',
                    '5. Captura en `criticalFacts[]` lo que realmente contenga este documento: comprador/poder de compra, mineral (Cu/Au/Ag), leyes mínimas o de corte, fórmula de precio (LME/COCHILCO/Tarifa ENAMI-SONAMI), maquila, deducciones, recuperación metalúrgica, penalidades por impurezas/humedad, cupos mensuales TMS/TMH, punto de entrega/plantas habilitadas, pesaje/muestreo/dirimencia, plazos de liquidación provisoria/final, anticipos, garantías, vigencia y causales de término.',
                    '6. Extrae en `extractedDeadlines[]` todo hito o vencimiento temporal con fecha ISO `YYYY-MM-DD`, `leadAlertDays`, `consequence` y `sourcePage`.',
                    '7. Si se declara un cupo mensual máximo en TMS/TMH, repórtalo en `monthlyVolumeLimitTms`; si hay fecha de término de contrato/padrón, repórtala en `contractEndDate` (YYYY-MM-DD).',
                    scannedHeader,
                    tokenizedNative.tokenizedText
                        ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNative.tokenizedText}\n"""`
                        : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                    '\nDevuelve ÚNICAMENTE JSON válido conforme al esquema solicitado:',
                    '{"buyerEntityName":"...","modality":"...","summaryTitle":"...","contractEndDate":"YYYY-MM-DD","monthlyVolumeLimitTms":1000,"enamiPadronNumber":"","enamiIssueDate":"","enamiExpiryDate":"","enamiEnabledPlants":[],"criticalFacts":[{"section":"...","label":"...","value":"...","unit":"","severity":"NOMINAL","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"extractedDeadlines":[{"label":"...","dueDate":"YYYY-MM-DD","leadAlertDays":30,"consequence":"...","sourcePage":1}],"aiCrossCheckFlags":[]}',
                ].join('\n');

                const { data: rawAiData } = await ResilientAIClient.generateStructured(
                    {
                        module: 'core',
                        tenantId: ctx.tenantId,
                        dataClassification: 'TENANT_PRIVATE',
                        countryCode: 'CL',
                        preferredTier: renderedScannedMedia.length > 0 ? 'PRIMARY' : 'SECONDARY',
                        temperature: 0,
                        useGoogleSearch: false,
                        bypassCache: true,
                        requireHITL: true,
                        media: renderedScannedMedia.length > 0 ? renderedScannedMedia : undefined,
                        prompt,
                    },
                    DynamicOfftakeAiSchema
                );

                // Re-hidratación determinista en RAM tras validación Zod
                const hydrated = tokenizer.rehydrateValue(rawAiData);

                const crossCheckFlags = evaluateOfftakeCrossCheckFlags({
                    project: ctx.project,
                    existingTenures: ctx.existingTenures,
                    contractEndDate: hydrated.contractEndDate || hydrated.enamiExpiryDate,
                    monthlyVolumeLimitTms: hydrated.monthlyVolumeLimitTms,
                    extractedDeadlines: hydrated.extractedDeadlines,
                    aiFlags: hydrated.aiCrossCheckFlags,
                });

                const criticalFacts: DynamicContractFact[] = hydrated.criticalFacts.map((f, idx) => ({
                    ...f,
                    factId: f.factId || `fact_${idx + 1}`,
                }));

                const extractedDeadlines: DynamicExtractedDeadline[] = hydrated.extractedDeadlines.map(
                    (d, idx) => ({
                        ...d,
                        deadlineId: d.deadlineId || `dl_${idx + 1}`,
                    })
                );

                const digest = DynamicContractDigestSchema.parse({
                    projectId: ctx.projectId,
                    tenantId: ctx.tenantId,
                    documentCategory,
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

                return {
                    mode: 'DYNAMIC_OFFTAKE_DIGEST',
                    documentCategory,
                    classificationConfidence: classification.confidence,
                    classificationEngine: classification.engineUsed,
                    summaryTitle: digest.summaryTitle || hydrated.buyerEntityName,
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

            // ── MODO A: LEGAL / PROPIEDAD MINERA / SERNAGEOMIN / KYC CHILE ──
            const prompt = [
                `Actúa como Especialista Legal-Regulatorio Minero en Chile (SII, RES/CBR, Conservador de Minas, SERNAGEOMIN, TGR). Categoría detectada: ${documentCategory}.`,
                'REGLAS ESTRICTAS:',
                '1. TOLERANCIA CERO A ALUCINACIONES: extrae únicamente datos verificables presentes en el PDF.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                '3. Cada dato en `proposedFields[]` debe indicar `fieldPath`, `section`, `label`, `value`, `sourcePage` (1-based), `verbatimExcerpt` y `confidence` (0..1).',
                '4. Completa `structuredProposal` solo en los sub-bloques aplicables al documento (`kyc`, `tenure`, `sernageomin`, `tgrPatent`), usando fechas ISO `YYYY-MM-DD`.',
                '5. En CDV/Mensura identifica explícitamente si `concessionType` es "EXPLOITATION" (pertenencia de explotación) o "EXPLORATION" (pedimento/concesión de exploración), el `crsDatum` ("SIRGAS-Chile" | "WGS84" | "PSAD56"), `rolNacionalMinero`, `registeredOwnerTaxId` y `cdvIssueDate`.',
                '6. Extrae en `extractedDeadlines[]` todo vencimiento de resolución SERNAGEOMIN, contrato de tercero o vigencia de poderes.',
                scannedHeader,
                tokenizedNative.tokenizedText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNative.tokenizedText}\n"""`
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE JSON válido:',
                '{"summaryTitle":"...","proposedFields":[{"fieldPath":"tenure.concessionName","section":"PROPIEDAD MINERA","label":"Concesión","value":"...","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"extractedDeadlines":[],"structuredProposal":{}}',
            ].join('\n');

            const { data: rawLegalData } = await ResilientAIClient.generateStructured(
                {
                    module: 'core',
                    tenantId: ctx.tenantId,
                    dataClassification: 'TENANT_PRIVATE',
                    countryCode: 'CL',
                    preferredTier: renderedScannedMedia.length > 0 ? 'PRIMARY' : 'SECONDARY',
                    temperature: 0,
                    useGoogleSearch: false,
                    bypassCache: true,
                    requireHITL: true,
                    media: renderedScannedMedia.length > 0 ? renderedScannedMedia : undefined,
                    prompt,
                },
                LegalStructuredExtractionAiSchema
            );

            // Re-hidratación determinista en RAM tras validación Zod
            const hydrated = tokenizer.rehydrateValue(rawLegalData);

            // Validaciones deterministas obligatorias (EXPLORATION, ownerTaxId !== account.taxId, CDV 75/90d, PSAD56, RUT Módulo-11)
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
            checkRutField('tenure.thirdPartyGrantorTaxId', hydrated.structuredProposal?.tenure?.thirdPartyGrantorTaxId);

            const tenureProp = hydrated.structuredProposal?.tenure;
            const sernageominProp = hydrated.structuredProposal?.sernageomin;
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
                                    grantorTaxId: tenureProp.thirdPartyGrantorTaxId || '0-0',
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

            return {
                mode: 'LEGAL_REGULATORY_KYC',
                documentCategory,
                classificationConfidence: classification.confidence,
                classificationEngine: classification.engineUsed,
                summaryTitle: hydrated.summaryTitle || `${documentCategory} (${ctx.originalFilename || casMetadata.casSha256.slice(0, 12)})`,
                proposedFields: hydrated.proposedFields,
                structuredProposal: hydrated.structuredProposal,
                deterministicValidations: {
                    tenureFlags,
                    crossCheckFlags,
                    effectiveLegalExpiryDate,
                    taxIdChecks,
                },
                extractedDeadlines: hydrated.extractedDeadlines,
                crossCheckFlags,
                casMetadata,
                pageStats,
            };
        } finally {
            // Destrucción obligatoria e inmediata del mapa reversible en RAM (Ley N° 21.719)
            tokenizer.destroy();
        }
    }
}
