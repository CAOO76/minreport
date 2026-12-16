import sharp from 'sharp';
import { z } from 'zod';
import type { MediaAccessTier } from '../../contracts/media.contracts';
import {
    ExtractedProjectMediaKindSchema,
    ExtractedProjectMediaSchema,
    type ExtractedProjectMedia,
    type ExtractedProjectMediaKind,
} from '../../contracts/mining-projects.contracts';
import { importEsm } from '../esm-loader';
import { ResilientAIClient, type InlineMediaPart } from '../resilient-ai-client';
import { CasStorageService } from './CasStorageService';
import { withMupdfSemaphore } from './MediaDigestorServer';
import { renderPdfPageToPng, type RenderedPdfPagePng } from './PdfPageExtractor';

/**
 * MINREPORT — PDF VISUAL HARVESTER CORE (Desacoplado de `opermaq`)
 *
 * Cosecha planos de ubicación, plantas de faena, perfiles de explotación, planos de cierre,
 * diagramas de proceso y fotografías de faena desde PDFs de PEC / Declaración Minera:
 * 1. Inspección determinista de páginas candidatas con `mupdf` WASM (`withMupdfSemaphore` + `destroy()`).
 * 2. Detección óptica `box_2d` `[ymin, xmin, ymax, xmax]` (escala `0..1000`) vía `ResilientAIClient`
 *    bajo cumplimiento estricto Ley N° 21.719 (`dataClassification: 'TENANT_PRIVATE'`,
 *    `bypassCache: true`, `useGoogleSearch: false`, `tenantId`).
 * 3. Recorte quirúrgico `sharp.extract` con margen de seguridad 1.5% + digestión WebP CAS
 *    (`IMAGE_TECHNICAL_HD` para planos/diagramas, `IMAGE_FIELD_EVIDENCE` para fotos de terreno)
 *    en `CasStorageService.digestAndStore` (`TENANT_PRIVATE`, `accessTier: 'PROJECT_SCOPED'`).
 * 4. Trazabilidad auditable obligatoria `originalBytes`, `optimizedBytes` y `savingsPct`.
 */

export interface CandidateVisualPage {
    pageIndex: number; // 0-based
    pageNumber: number; // 1-based
    hasEmbeddedImage: boolean;
    imageBlockCount: number;
    charCount: number;
    keywordHits: number;
    score: number;
}

export interface HarvestPdfVisualsInput {
    pdfBuffer: Buffer;
    tenantId: string;
    projectId?: string;
    actorUid?: string;
    originalFilename?: string;
    maxPagesToInspect?: number;
    maxCandidatePages?: number;
    maxAssets?: number;
    renderDpi?: number;
    accessTier?: MediaAccessTier;
}

export interface HarvestPdfVisualsResult {
    media: ExtractedProjectMedia[];
    inspectedPages: number;
    candidatePages: number[];
    renderedPages: number[];
}

const VISUAL_KEYWORDS_REGEX =
    /\b(plano|planos|ubicaci[oó]n|planta|perfil|secci[oó]n|corte|fotograf[ií]a|foto|imagen|figura|mapa|cierre|diagrama|l[aá]mina|croquis|botadero|rajo|galer[ií]a|escala|utm|pol[ií]gono|pertenencia|acceso)\b/gi;

const DetectedBoxSchema = z.object({
    batch_page_index: z.number().int().min(1).max(20),
    kind: ExtractedProjectMediaKindSchema,
    caption: z.string().trim().min(2).max(240),
    box_2d: z.tuple([
        z.number().min(0).max(1000),
        z.number().min(0).max(1000),
        z.number().min(0).max(1000),
        z.number().min(0).max(1000),
    ]),
});

const VisualDetectionResponseSchema = z.object({
    visuals: z.array(DetectedBoxSchema).max(24).default([]),
});

/**
 * Recorta una región normalizada `box_2d` `[ymin, xmin, ymax, xmax]` (`0..1000`) desde una imagen de página
 * con margen óptico de seguridad del 1.5% para no amputar cotas, leyendas ni norte geográfico.
 */
export async function cropBox2dFromImage(
    pageImageBuffer: Buffer,
    pageWidth: number,
    pageHeight: number,
    box2d: [number, number, number, number]
): Promise<Buffer | null> {
    if (!Buffer.isBuffer(pageImageBuffer) || pageImageBuffer.length === 0) return null;
    if (!Number.isFinite(pageWidth) || !Number.isFinite(pageHeight) || pageWidth < 100 || pageHeight < 100) {
        return null;
    }

    const [rawYmin, rawXmin, rawYmax, rawXmax] = box2d;
    const ymin = Math.max(0, Math.min(1000, Number(rawYmin) || 0));
    const xmin = Math.max(0, Math.min(1000, Number(rawXmin) || 0));
    const ymax = Math.max(0, Math.min(1000, Number(rawYmax) || 1000));
    const xmax = Math.max(0, Math.min(1000, Number(rawXmax) || 1000));

    if (ymax - ymin < 40 || xmax - xmin < 40) return null;

    const padX = Math.round(pageWidth * 0.015);
    const padY = Math.round(pageHeight * 0.015);

    const left = Math.max(0, Math.floor((xmin / 1000) * pageWidth) - padX);
    const top = Math.max(0, Math.floor((ymin / 1000) * pageHeight) - padY);
    const right = Math.min(pageWidth, Math.ceil((xmax / 1000) * pageWidth) + padX);
    const bottom = Math.min(pageHeight, Math.ceil((ymax / 1000) * pageHeight) + padY);

    const cropW = right - left;
    const cropH = bottom - top;
    if (cropW < 96 || cropH < 96) return null;

    try {
        return await sharp(pageImageBuffer)
            .extract({ left, top, width: cropW, height: cropH })
            .png()
            .toBuffer();
    } catch {
        return null;
    }
}

/**
 * Inspecciona determinísticamente qué páginas del PDF contienen imágenes embebidas,
 * planos o láminas técnicas (`mupdf` WASM bajo `withMupdfSemaphore`), liberando
 * toda memoria lineal WASM en bloques `finally`.
 */
export async function inspectPdfCandidateVisualPages(
    pdfBuffer: Buffer,
    maxPagesToInspect: number = 40
): Promise<{ totalPages: number; candidates: CandidateVisualPage[] }> {
    if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
        return { totalPages: 0, candidates: [] };
    }

    const safeMaxPages = Math.max(1, Math.min(120, Math.floor(maxPagesToInspect || 40)));

    return withMupdfSemaphore(async () => {
        const mupdfMod = await importEsm<any>('mupdf');
        const mupdf = mupdfMod.default || mupdfMod;
        let doc: any = null;
        let totalPages = 0;
        const candidates: CandidateVisualPage[] = [];

        try {
            doc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf');
            totalPages = Number(doc.countPages?.() || 0);
            const count = Math.min(totalPages, safeMaxPages);

            for (let i = 0; i < count; i++) {
                let page: any = null;
                let sText: any = null;
                try {
                    page = doc.loadPage(i);
                    let imageBlockCount = 0;
                    let text = '';
                    try {
                        sText = page.toStructuredText('preserve-images,preserve-whitespace');
                        text = String(sText.asText?.() || '');
                        if (typeof sText.walk === 'function') {
                            sText.walk({
                                onImageBlock() {
                                    imageBlockCount += 1;
                                },
                            });
                        }
                    } catch {
                        // Fallback sin preserve-images si la build WASM difiere
                        sText = page.toStructuredText?.('preserve-whitespace');
                        text = String(sText?.asText?.() || '');
                    }

                    const bounds = page.getBounds?.();
                    const pageW = Array.isArray(bounds) ? Math.abs((bounds[2] || 0) - (bounds[0] || 0)) : 0;
                    const pageH = Array.isArray(bounds) ? Math.abs((bounds[3] || 0) - (bounds[1] || 0)) : 0;
                    const isLandscapeSheet = pageW > pageH * 1.15;

                    const trimmedLen = text.trim().length;
                    const keywordMatches = text.match(VISUAL_KEYWORDS_REGEX);
                    const keywordHits = keywordMatches ? keywordMatches.length : 0;
                    const hasEmbeddedImage = imageBlockCount > 0;

                    let score = 0;
                    if (hasEmbeddedImage) score += 5 + Math.min(4, imageBlockCount);
                    if (keywordHits > 0) score += Math.min(5, keywordHits * 1.5);
                    if (isLandscapeSheet) score += 4; // Láminas de planos mineros suelen ser horizontales
                    if (trimmedLen > 0 && trimmedLen < 350 && (hasEmbeddedImage || keywordHits > 0 || isLandscapeSheet)) {
                        score += 2;
                    }
                    // Página escaneada o puramente gráfica sin texto
                    if (trimmedLen < 80) {
                        score += 2;
                    }

                    if (score >= 3) {
                        candidates.push({
                            pageIndex: i,
                            pageNumber: i + 1,
                            hasEmbeddedImage,
                            imageBlockCount,
                            charCount: trimmedLen,
                            keywordHits,
                            score,
                        });
                    }
                } catch {
                    // Ignorar página corrupta individual
                } finally {
                    try {
                        sText?.destroy?.();
                    } catch {
                        // noop
                    }
                    try {
                        page?.destroy?.();
                    } catch {
                        // noop
                    }
                }
            }
        } catch {
            return { totalPages, candidates: [] };
        } finally {
            try {
                doc?.destroy?.();
            } catch {
                // noop
            }
        }

        candidates.sort((a, b) => b.score - a.score || a.pageIndex - b.pageIndex);
        return { totalPages, candidates };
    });
}

function resolveDigestionProfileForKind(
    kind: ExtractedProjectMediaKind
): 'IMAGE_TECHNICAL_HD' | 'IMAGE_FIELD_EVIDENCE' {
    return kind === 'SITE_PHOTO' ? 'IMAGE_FIELD_EVIDENCE' : 'IMAGE_TECHNICAL_HD';
}

export class PdfVisualHarvester {
    private static readonly MAX_BATCH_PAGES = 4;

    /**
     * Cosecha planos, mapas de ubicación, perfiles, planos de cierre, diagramas de proceso
     * y fotografías de terreno desde un PDF de PEC o Declaración Minera, optimizándolos
     * a WebP en `CasStorageService` (`TENANT_PRIVATE`, `PROJECT_SCOPED`).
     */
    public static async harvestVisualsFromPdf(
        input: HarvestPdfVisualsInput
    ): Promise<HarvestPdfVisualsResult> {
        const cleanTenantId = String(input.tenantId || '').trim();
        if (!cleanTenantId) {
            throw new Error('PdfVisualHarvester requiere tenantId obligatorio (aislamiento TENANT_PRIVATE).');
        }
        if (!Buffer.isBuffer(input.pdfBuffer) || input.pdfBuffer.length === 0) {
            return { media: [], inspectedPages: 0, candidatePages: [], renderedPages: [] };
        }

        const maxPagesToInspect = Math.max(1, Math.min(120, input.maxPagesToInspect ?? 40));
        const maxCandidatePages = Math.max(1, Math.min(12, input.maxCandidatePages ?? 6));
        const maxAssets = Math.max(1, Math.min(16, input.maxAssets ?? 8));
        const renderDpi = Math.max(140, Math.min(280, input.renderDpi ?? 220));
        const accessTier: MediaAccessTier = input.accessTier || 'PROJECT_SCOPED';

        const inspection = await inspectPdfCandidateVisualPages(input.pdfBuffer, maxPagesToInspect);
        const selectedCandidates = inspection.candidates.slice(0, maxCandidatePages);
        if (selectedCandidates.length === 0) {
            return {
                media: [],
                inspectedPages: Math.min(inspection.totalPages, maxPagesToInspect),
                candidatePages: [],
                renderedPages: [],
            };
        }

        // Renderizar páginas candidatas a PNG (con semáforo `mupdf` WASM interno)
        const renderedPages: Array<{ pageNumber: number; render: RenderedPdfPagePng }> = [];
        for (const cand of selectedCandidates) {
            const rendered = await renderPdfPageToPng(input.pdfBuffer, cand.pageIndex, renderDpi);
            if (rendered && rendered.pngBuffer.length > 0) {
                renderedPages.push({ pageNumber: cand.pageNumber, render: rendered });
            }
        }

        if (renderedPages.length === 0) {
            return {
                media: [],
                inspectedPages: Math.min(inspection.totalPages, maxPagesToInspect),
                candidatePages: selectedCandidates.map((c) => c.pageNumber),
                renderedPages: [],
            };
        }

        const harvestedMedia: ExtractedProjectMedia[] = [];
        const seenSha256 = new Set<string>();
        const baseFilename = String(input.originalFilename || 'instrumento_minero')
            .replace(/\.[^.]+$/, '')
            .replace(/[^a-zA-Z0-9_-]/g, '_')
            .slice(0, 80);

        // Procesar páginas en lotes acotados para mantener baja latencia y precisión en `box_2d`
        for (
            let start = 0;
            start < renderedPages.length && harvestedMedia.length < maxAssets;
            start += this.MAX_BATCH_PAGES
        ) {
            const batch = renderedPages.slice(start, start + this.MAX_BATCH_PAGES);
            const mediaParts: InlineMediaPart[] = batch.map((item) => ({
                mimeType: 'image/png',
                dataBase64: item.render.pngBuffer.toString('base64'),
            }));

            const batchMapDescription = batch
                .map((item, idx) => `Imagen ${idx + 1} = Página PDF ${item.pageNumber}`)
                .join(', ');

            const prompt = [
                'Actúa como Ingeniero de Minas y Especialista en Topografía/Planos SERNAGEOMIN (Chile).',
                `Analiza las ${batch.length} imágenes adjuntas (${batchMapDescription}) de un documento técnico minero (PEC / Declaración Minera).`,
                'OBJETIVO: Detectar y delimitar mediante `box_2d` `[ymin, xmin, ymax, xmax]` (coordenadas enteras normalizadas 0..1000) ÚNICAMENTE activos visuales útiles para producción y operación de faena:',
                '- `PLAN_LAYOUT`: Plano de planta general de faena, rajo, labores subterráneas, botaderos o instalaciones.',
                '- `LOCATION_MAP`: Mapa de ubicación regional/comunal, plano de pertenencias mineras o accesos viales.',
                '- `CROSS_SECTION`: Perfil transversal/longitudinal, corte geológico o esquema de método de explotación (bancos/taludes/galerías).',
                '- `SITE_PHOTO`: Fotografía real de terreno, boca mina, rajo, frente de extracción, acopio o infraestructura.',
                '- `PROCESS_DIAGRAM`: Diagrama de flujo de proceso minero/metalúrgico o ventilación.',
                '- `CLOSURE_PLAN`: Plano de medidas de Plan de Cierre (bermas, cierres de accesos, señalética, estabilidad).',
                'PROHIBICIONES ESTRICTAS:',
                '1. NO incluyas logotipos, timbres notariales, firmas manuscritas, códigos QR ni tablas de texto puro.',
                '2. Si una página solo contiene texto legal sin planos ni fotografías, NO devuelvas entradas para esa página.',
                '3. `caption` debe ser técnico, conciso, en español (máx. 140 chars), reflejando solo lo visible en la imagen (cero alucinación).',
                '4. Devuelve ÚNICAMENTE JSON válido con la forma: {"visuals":[{"batch_page_index":1,"kind":"PLAN_LAYOUT","caption":"Plano general de labores e instalaciones","box_2d":[120,80,820,920]}]}',
            ].join('\n');

            let detectedVisuals: Array<z.infer<typeof DetectedBoxSchema>> = [];
            try {
                const { data } = await ResilientAIClient.generateStructured(
                    {
                        module: 'core',
                        tenantId: cleanTenantId,
                        dataClassification: 'TENANT_PRIVATE',
                        countryCode: 'CL',
                        preferredTier: 'SECONDARY',
                        temperature: 0,
                        useGoogleSearch: false,
                        bypassCache: true,
                        requireHITL: true,
                        media: mediaParts,
                        prompt,
                    },
                    VisualDetectionResponseSchema
                );
                detectedVisuals = Array.isArray(data?.visuals) ? data.visuals : [];
            } catch {
                // Fail-safe: no abortar la extracción legal completa si falla el lote óptico
                detectedVisuals = [];
            }

            for (let vIdx = 0; vIdx < detectedVisuals.length && harvestedMedia.length < maxAssets; vIdx++) {
                const det = detectedVisuals[vIdx];
                const batchEntry = batch[det.batch_page_index - 1];
                if (!batchEntry) continue;

                const croppedPng = await cropBox2dFromImage(
                    batchEntry.render.pngBuffer,
                    batchEntry.render.width,
                    batchEntry.render.height,
                    det.box_2d
                );
                if (!croppedPng || croppedPng.length === 0) continue;

                const profile = resolveDigestionProfileForKind(det.kind);
                try {
                    const { descriptor } = await CasStorageService.digestAndStore(
                        croppedPng,
                        'image/png',
                        profile,
                        {
                            scope: 'TENANT_PRIVATE',
                            tenantId: cleanTenantId,
                            actorUid: input.actorUid || 'system:pdf-visual-harvester',
                            accessTier,
                            projectId: input.projectId,
                            clientOriginalBytes: croppedPng.length,
                            originalFilename: `${baseFilename}_p${batchEntry.pageNumber}_${det.kind.toLowerCase()}_${vIdx + 1}.webp`,
                        }
                    );

                    if (seenSha256.has(descriptor.sha256)) continue;
                    seenSha256.add(descriptor.sha256);

                    const computedSavingsPct =
                        typeof descriptor.savingsPct === 'number'
                            ? descriptor.savingsPct
                            : descriptor.originalBytes > 0
                            ? Math.max(
                                  0,
                                  Math.round(
                                      (1 - descriptor.optimizedBytes / descriptor.originalBytes) * 1000
                                  ) / 10
                              )
                            : 0;

                    const mediaItem = ExtractedProjectMediaSchema.parse({
                        mediaId: `vis_p${batchEntry.pageNumber}_${descriptor.sha256.slice(0, 10)}`,
                        kind: det.kind,
                        caption: det.caption,
                        sourcePage: batchEntry.pageNumber,
                        casSha256: descriptor.sha256,
                        downloadUrl: descriptor.downloadUrl,
                        mimeType: descriptor.mimeType || 'image/webp',
                        originalBytes: descriptor.originalBytes,
                        optimizedBytes: descriptor.optimizedBytes,
                        savingsPct: computedSavingsPct,
                        ...(descriptor.width ? { width: descriptor.width } : {}),
                        ...(descriptor.height ? { height: descriptor.height } : {}),
                        ...(descriptor.phashHex ? { phashHex: descriptor.phashHex } : {}),
                    });

                    harvestedMedia.push(mediaItem);
                } catch {
                    // Continuar con siguientes recortes si uno falla
                }
            }
        }

        return {
            media: harvestedMedia,
            inspectedPages: Math.min(inspection.totalPages, maxPagesToInspect),
            candidatePages: selectedCandidates.map((c) => c.pageNumber),
            renderedPages: renderedPages.map((r) => r.pageNumber),
        };
    }
}

export const harvestVisualsFromPdf = PdfVisualHarvester.harvestVisualsFromPdf.bind(PdfVisualHarvester);
