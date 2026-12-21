import sharp from 'sharp';
import { z } from 'zod';
import type { MediaAccessTier } from '../../contracts/media.contracts';
import {
    ExtractedProjectMediaSchema,
    type ExtractedProjectMedia,
    type ExtractedProjectMediaClass,
    type ExtractedProjectMediaKind,
} from '../../contracts/mining-projects.contracts';
import { importEsm } from '../esm-loader';
import { ResilientAIClient, type InlineMediaPart } from '../resilient-ai-client';
import {
    CasStorageService,
    UNIFIED_PHASH_HAMMING_THRESHOLD,
} from './CasStorageService';
import { MediaDigestorServer, withMupdfSemaphore } from './MediaDigestorServer';
import {
    computeEffectivePageTexts,
    renderPdfPageToPng,
    type RenderedPdfPagePng,
} from './PdfPageExtractor';

/**
 * MINREPORT — PDF VISUAL HARVESTER CORE (Ola 1 — Cosecha Selectiva Sin Basura + Almacenamiento Dual)
 *
 * 1. Etapa 1 heurística determinista (`mupdf` WASM con `withMupdfSemaphore` + `destroy()`):
 *    - Ignora imágenes con `min(bw, bh) < 48 pt` o `aspectRatio > 6:1` (en `onImageBlock`, `fillImage` y `fillImageMask`).
 *    - Descarta firmas/logos/timbres repetidos en `>= 2` páginas del mismo PDF.
 *    - No invalida `isPureLegalText` por logos/timbres repetidos (evalúa solo imágenes significativas únicas).
 *    - Separa trazos ortogonales H/V de grilla de tabla vs trazos vectoriales CAD/plano.
 *    - No eleva `score` por keywords de tabla (`cuadro`, `vértice`, `coordenada`, `utm`, `escala`) sin geometría.
 * 2. Etapa 2 multimodal selectiva (150–180 DPI, default 160 DPI):
 *    - Enum cerrado incluyendo clases `REJECT` (`FULL_TEXT`, `LOGO`, `STAMP`, `COVER`, `QR`, `BLANK`, `REPEAT`).
 *    - Fail-closed: descarta todo `REJECT`, `confidence < 0.75` (o ausente) y todo `containsTable === true`
 *      (tablas van a JSON estructurado en `extractedTables[]`, nunca a screenshot).
 * 3. Recorte + calidad + `dHash` 64-bit EN MEMORIA ANTES de subir:
 *    - Área del bbox `0.06 <= area <= 0.88` (rechaza página completa `[0,0,1000,1000]` y micro-recortes).
 *    - `sharp.rotate()` + `sharp.trim()` + verificación de entropía/contraste (descarta zonas blancas/planas).
 *    - `dHash` 64-bit en memoria con Hamming `<= 6` unificado (`UNIFIED_PHASH_HAMMING_THRESHOLD`) antes de `digestAndStore`.
 * 4. Almacenamiento dual WebP (`thumb` 320px q=65 + `full` 1600px q=82) sin tope duro silencioso:
 *    - Procesa todas las páginas candidatas en lotes acotados (`MAX_BATCH_PAGES = 4`) y registra `visualPagesFailed[]`.
 */

export interface CandidateVisualPage {
    pageIndex: number; // 0-based
    pageNumber: number; // 1-based
    hasEmbeddedImage: boolean;
    imageBlockCount: number;
    repeatedImageCount?: number;
    vectorDrawOps?: number;
    orthogonalSegments?: number;
    nonOrthogonalSegments?: number;
    hasCadVectorDrawing?: boolean;
    isLikelyTableGrid?: boolean;
    textBlockCount?: number;
    isLandscapeSheet?: boolean;
    pageWidthPt?: number;
    pageHeightPt?: number;
    charCount: number;
    effectiveBodyChars?: number;
    keywordHits: number;
    score: number;
}

export interface HarvestedTableJson {
    sourcePage: number;
    caption: string;
    rows: Array<Record<string, unknown>>;
    bbox?: [number, number, number, number];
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
    visualPagesFailed: number[];
    extractedTables: HarvestedTableJson[];
}

// Solo keywords estrictamente espaciales/gráficas; excluye keywords de tabla (`cuadro`, `vértice`, `coordenada`, `utm`, `escala`)
const VISUAL_SPATIAL_KEYWORDS_REGEX =
    /(?:\b(?:plano|planos|ubicaci[oó]n|planta|perfil|perfiles|secci[oó]n|secciones|corte|cortes|fotograf[ií]a|fotograf[ií]as|foto|fotos|imagen|im[aá]genes|figura|figuras|gr[aá]fico|gr[aá]ficos|mapa|mapas|cierre|diagrama|diagramas|l[aá]mina|l[aá]minas|croquis|botadero|botaderos|escoria|escorial|rajo|labor|labores|portal|portales|galer[ií][a-záéíóúñ]*|ventilaci[oó]n[a-z]*|tronadura[a-z]*|rampa|rampas|pique|piques|mensura|mensuras|lindero|linderos|pol[ií]gono|acceso|accesos)\b|\bfig\.)/gi;

export const MIN_SIGNIFICANT_IMAGE_PT = 48;
export const MAX_IMAGE_ASPECT_RATIO = 6;
export const REPEATED_IMAGE_PAGE_THRESHOLD = 2;
export const MIN_VISUAL_RENDER_DPI = 150;
export const MAX_VISUAL_RENDER_DPI = 180;
export const DEFAULT_VISUAL_RENDER_DPI = 160;
export const CAD_SELECTIVE_MIN_DPI = 220;
export const CAD_SELECTIVE_MAX_DPI = 240;
export const MAX_CAD_RENDER_MEGAPIXELS = 12_000_000;
export const HD_CAD_SOURCE_THRESHOLD_PX = 1800;
export const CAD_FULL_MAX_DIM = 1600;
export const CAD_HD_MAX_DIM = 2400;

/**
 * Clases gráficas CAD / mapas / cortes / diagramas donde `.normalise()` está prohibido
 * (quema trazos 1px y achurados) y corresponde codificación `IMAGE_CAD_SHARP`.
 */
export const CAD_SHARP_MEDIA_CLASSES = new Set<string>([
    'MINE_LAYOUT_PLAN',
    'SITE_LOCATION_MAP',
    'CROSS_SECTION',
    'CLOSURE_PLAN',
    'PROCESS_DIAGRAM',
]);

export function isCadSharpMediaClass(mediaClass?: string | null): boolean {
    return CAD_SHARP_MEDIA_CLASSES.has(String(mediaClass || '').trim().toUpperCase());
}

/**
 * Calcula `renderDpi` selectivo `220–240 DPI` acotado por megapíxeles
 * únicamente para láminas horizontales con dibujo vectorial CAD real.
 */
export function computeSelectiveRenderDpi(
    cand: Pick<CandidateVisualPage, 'isLandscapeSheet' | 'hasCadVectorDrawing' | 'pageWidthPt' | 'pageHeightPt'>,
    baseDpi: number = DEFAULT_VISUAL_RENDER_DPI
): number {
    const safeBase = Math.max(MIN_VISUAL_RENDER_DPI, Math.min(MAX_VISUAL_RENDER_DPI, Math.round(baseDpi)));
    if (!cand.isLandscapeSheet || !cand.hasCadVectorDrawing) {
        return safeBase;
    }

    const wPt = Number(cand.pageWidthPt || 0);
    const hPt = Number(cand.pageHeightPt || 0);
    if (!Number.isFinite(wPt) || !Number.isFinite(hPt) || wPt <= 0 || hPt <= 0) {
        return CAD_SELECTIVE_MIN_DPI;
    }

    const areaPtSq = wPt * hPt;
    const maxSafeDpi = Math.floor(Math.sqrt((MAX_CAD_RENDER_MEGAPIXELS * 72 * 72) / areaPtSq));
    if (maxSafeDpi >= CAD_SELECTIVE_MAX_DPI) {
        return CAD_SELECTIVE_MAX_DPI;
    }
    if (maxSafeDpi >= CAD_SELECTIVE_MIN_DPI) {
        return maxSafeDpi;
    }
    return Math.max(safeBase, Math.min(CAD_SELECTIVE_MIN_DPI, maxSafeDpi));
}
export const MIN_VISUAL_CONFIDENCE = 0.75;
export const MIN_CROP_AREA_RATIO = 0.06;
export const MAX_CROP_AREA_RATIO = 0.98;
export const MIN_VISUAL_ENTROPY_BITS = 0.18;
export const MAX_VISUAL_WHITE_RATIO = 0.985;
export const MIN_VISUAL_STDDEV = 8;
export const MIN_VISUAL_DYNAMIC_RANGE = 24;
export const PHASH_DEDUP_MAX_HAMMING = UNIFIED_PHASH_HAMMING_THRESHOLD;

const VECTOR_DRAW_OPS_CAD_THRESHOLD = 25;
const CAD_NON_ORTHOGONAL_SEGMENTS_THRESHOLD = 10;
const TABLE_ORTHOGONAL_SEGMENTS_THRESHOLD = 8;
const PURE_LEGAL_TEXT_CHAR_THRESHOLD = 1500;
const MAX_SIGNATURE_PIXMAP_PIXELS = 64_000_000;

const CARTOGRAPHIC_OR_CAJETIN_REGEX =
    /\b(?:plano|planos|planta|perfil|perfiles|corte|cortes|secci[oó]n|secciones|croquis|diagrama|diagramas|l[aá]mina|l[aá]minas|simbolog[ií]a|leyenda|cajet[ií]n|norte\s+magn[eé]tico|escala\s+(?:gr[aá]fica|1\s*:\s*\d+)|proyecci[oó]n|datum|psad\s*-?\s*56|wgs\s*-?\s*84|sirgas|dibuj[oó]|revis[oó]|galer[ií]a|galer[ií]as|rampa|rampas|pique|piques|botadero|botaderos|rajo|rajos|chimenea|chimeneas|pol[ií]gono|mensura|mensuras|lindero|linderos|mapa|mapas|plan\s+de\s+cierre)\b/i;

const TABULAR_GRID_HEADER_REGEX =
    /\b(?:cuadro|tabla|v[eé]rtice|v[eé]rtices|coordenada|coordenadas|n[°º]\s*item|cronograma|presupuesto|listado|n[oó]mina|resumen\s+de\s+costos|detalle\s+de\s+patentes)\b/i;

export const REJECT_VISUAL_CLASSES = new Set([
    'REJECT',
    'FULL_TEXT',
    'LOGO',
    'STAMP',
    'COVER',
    'QR',
    'BLANK',
    'REPEAT',
]);

const DetectedVisualClassSchema = z.enum([
    'SITE_LOCATION_MAP',
    'MINE_LAYOUT_PLAN',
    'SITE_PHOTO',
    'CROSS_SECTION',
    'PROCESS_DIAGRAM',
    'CLOSURE_PLAN',
    // Alias legacy soportados en entrada y normalizados
    'LOCATION_MAP',
    'PLAN_LAYOUT',
    // Clases explícitas de rechazo (fail-closed)
    'REJECT',
    'FULL_TEXT',
    'LOGO',
    'STAMP',
    'COVER',
    'QR',
    'BLANK',
    'REPEAT',
]);

type DetectedVisualClass = z.infer<typeof DetectedVisualClassSchema>;

const DetectedBoxSchema = z.object({
    batch_page_index: z.number().int().min(1).max(20),
    mediaClass: DetectedVisualClassSchema.optional(),
    kind: DetectedVisualClassSchema.optional(),
    confidence: z.number().min(0).max(1).optional(),
    containsTable: z.boolean().default(false),
    tableData: z.array(z.record(z.string(), z.unknown())).max(200).optional(),
    factKeywords: z.array(z.string().trim().min(1).max(80)).max(24).default([]),
    caption: z.string().trim().min(2).max(240),
    box_2d: z.tuple([
        z.number().min(0).max(1000),
        z.number().min(0).max(1000),
        z.number().min(0).max(1000),
        z.number().min(0).max(1000),
    ]),
});

const VisualDetectionResponseSchema = z.object({
    visuals: z.array(DetectedBoxSchema).max(64).default([]),
});

export function isSignificantImageGeometry(bw: number, bh: number): boolean {
    if (!Number.isFinite(bw) || !Number.isFinite(bh) || bw <= 0 || bh <= 0) return false;
    if (Math.min(bw, bh) < MIN_SIGNIFICANT_IMAGE_PT) return false;
    const aspectRatio = Math.max(bw / bh, bh / bw);
    if (!Number.isFinite(aspectRatio) || aspectRatio > MAX_IMAGE_ASPECT_RATIO) return false;
    return true;
}

function normalizeDetectedClass(
    rawClass?: DetectedVisualClass,
    rawKind?: DetectedVisualClass
): { mediaClass: ExtractedProjectMediaClass; kind: ExtractedProjectMediaKind } | null {
    const candidate = String(rawClass || rawKind || '').trim().toUpperCase();
    if (!candidate || REJECT_VISUAL_CLASSES.has(candidate) || candidate.startsWith('REJECT')) {
        return null;
    }
    switch (candidate) {
        case 'SITE_LOCATION_MAP':
        case 'LOCATION_MAP':
            return { mediaClass: 'SITE_LOCATION_MAP', kind: 'LOCATION_MAP' };
        case 'MINE_LAYOUT_PLAN':
        case 'PLAN_LAYOUT':
            return { mediaClass: 'MINE_LAYOUT_PLAN', kind: 'PLAN_LAYOUT' };
        case 'SITE_PHOTO':
            return { mediaClass: 'SITE_PHOTO', kind: 'SITE_PHOTO' };
        case 'CROSS_SECTION':
            return { mediaClass: 'CROSS_SECTION', kind: 'CROSS_SECTION' };
        case 'PROCESS_DIAGRAM':
            return { mediaClass: 'PROCESS_DIAGRAM', kind: 'PROCESS_DIAGRAM' };
        case 'CLOSURE_PLAN':
            return { mediaClass: 'CLOSURE_PLAN', kind: 'CLOSURE_PLAN' };
        default:
            return null;
    }
}

/**
 * Calcula una firma determinista con huella perceptual de píxeles (9x8 dHash + 16x16 FNV-1a)
 * para TODA imagen con `toPixmap()` (incluidas imágenes `> 600px` como fotos o planos a tamaño completo),
 * evitando descartar falsamente como `repeatedSignatures` dos planos o fotos distintas con igual
 * tamaño y posición en páginas diferentes.
 */
export function computeImageSignature(
    bw: number,
    bh: number,
    x0: number,
    y0: number,
    image: any,
    pageIndex?: number
): string {
    let pixelW = 0;
    let pixelH = 0;
    let contentTag = '';
    try {
        pixelW = Math.round(Number(image?.getWidth?.() || 0));
        pixelH = Math.round(Number(image?.getHeight?.() || 0));
        if (
            pixelW > 0 &&
            pixelH > 0 &&
            pixelW * pixelH <= MAX_SIGNATURE_PIXMAP_PIXELS &&
            typeof image?.toPixmap === 'function'
        ) {
            let pix: any = null;
            try {
                pix = image.toPixmap();
                const pixels = pix?.getPixels?.();
                const pW = Math.max(1, Math.round(Number(pix?.getWidth?.() || pixelW)));
                const pH = Math.max(1, Math.round(Number(pix?.getHeight?.() || pixelH)));
                if (pixels && typeof pixels.length === 'number' && pixels.length > 0) {
                    const nComp = Math.max(
                        1,
                        Math.round(
                            Number(pix?.getNumberOfComponents?.() || Math.floor(pixels.length / (pW * pH)) || 1)
                        )
                    );
                    const sampleLumaAt = (sx: number, sy: number): number => {
                        const px = Math.max(0, Math.min(pW - 1, sx));
                        const py = Math.max(0, Math.min(pH - 1, sy));
                        const base = (py * pW + px) * nComp;
                        if (base >= pixels.length) return 0;
                        if (nComp >= 3 && base + 2 < pixels.length) {
                            return (pixels[base] * 77 + pixels[base + 1] * 150 + pixels[base + 2] * 29) >> 8;
                        }
                        return pixels[base];
                    };

                    // 1) dHash perceptual 64-bit (grilla 9x8 en luminancia)
                    let dhashBits = 0n;
                    for (let row = 0; row < 8; row++) {
                        const sy = Math.floor(((row + 0.5) / 8) * pH);
                        for (let col = 0; col < 8; col++) {
                            const sxL = Math.floor(((col + 0.5) / 9) * pW);
                            const sxR = Math.floor(((col + 1.5) / 9) * pW);
                            const lumaL = sampleLumaAt(sxL, sy);
                            const lumaR = sampleLumaAt(sxR, sy);
                            dhashBits = (dhashBits << 1n) | (lumaL > lumaR ? 1n : 0n);
                        }
                    }
                    const dhashHex = dhashBits.toString(16).padStart(16, '0');

                    // 2) Hash FNV-1a sobre grilla espacial 16x16 (distingue detalles/colores en planos con marco igual)
                    let fnv = 2166136261;
                    const gridDim = 16;
                    for (let r = 0; r < gridDim; r++) {
                        const sy = Math.min(pH - 1, Math.floor(((r + 0.5) / gridDim) * pH));
                        for (let c = 0; c < gridDim; c++) {
                            const sx = Math.min(pW - 1, Math.floor(((c + 0.5) / gridDim) * pW));
                            const base = (sy * pW + sx) * nComp;
                            const channelsToHash = Math.min(3, nComp);
                            for (let ch = 0; ch < channelsToHash; ch++) {
                                if (base + ch < pixels.length) {
                                    fnv ^= pixels[base + ch];
                                    fnv = Math.imul(fnv, 16777619);
                                }
                            }
                        }
                    }
                    contentTag = `p${dhashHex}_${(fnv >>> 0).toString(16).padStart(8, '0')}`;
                }
            } finally {
                try {
                    pix?.destroy?.();
                } catch {
                    // noop
                }
            }
        }
    } catch {
        // Fallback geométrico
    }

    const qbW = Math.round(bw / 2) * 2;
    const qbH = Math.round(bh / 2) * 2;
    if (contentTag) {
        return `img_${pixelW}x${pixelH}_${qbW}x${qbH}_${contentTag}`;
    }
    const qX = Math.round(x0 / 8) * 8;
    const qY = Math.round(y0 / 8) * 8;
    // Fail-safe para imágenes > 600px sin pixmap accesible: nunca colapsar fotos/planos distintos como logo repetido
    const pageDisc =
        Math.max(pixelW, pixelH) > 600 && typeof pageIndex === 'number' && Number.isFinite(pageIndex)
            ? `_pg${pageIndex}`
            : '';
    return `geo_${pixelW}x${pixelH}_${qbW}x${qbH}@${qX},${qY}${pageDisc}`;
}

/**
 * Evalúa si una página con trazos ortogonales corresponde realmente a una grilla tabular pura
 * y NO a un plano minero ortogonal simple (exige evidencia adicional de tabla: alta densidad de
 * texto corto en múltiples filas/columnas o encabezado tabular explícito + ausencia de rasgos
 * cartográficos/cajetín).
 */
export function evaluateIsLikelyTableGridPage(params: {
    orthogonalSegments: number;
    nonOrthogonalSegments: number;
    textBlockCount: number;
    effectiveBodyChars: number;
    rawText: string;
    bodyText: string;
    isLandscapeSheet: boolean;
}): boolean {
    if (
        params.orthogonalSegments < TABLE_ORTHOGONAL_SEGMENTS_THRESHOLD ||
        params.nonOrthogonalSegments >= 8
    ) {
        return false;
    }

    const rawText = String(params.rawText || '');
    const bodyText = String(params.bodyText || '');
    const nonEmptyLines = bodyText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
    const shortLines = nonEmptyLines.filter((l) => l.length <= 60);
    const shortLineRatio = nonEmptyLines.length > 0 ? shortLines.length / nonEmptyLines.length : 0;
    const avgCharsPerBlock =
        params.textBlockCount > 0 ? params.effectiveBodyChars / params.textBlockCount : params.effectiveBodyChars;

    const hasHighShortTextDensity =
        (params.textBlockCount >= 8 && avgCharsPerBlock <= 55) ||
        (nonEmptyLines.length >= 8 && shortLineRatio >= 0.65 && params.effectiveBodyChars >= 80) ||
        (params.textBlockCount >= 6 && shortLines.length >= 6);

    const hasCartographicTraits = CARTOGRAPHIC_OR_CAJETIN_REGEX.test(rawText);
    const hasTabularHeader = TABULAR_GRID_HEADER_REGEX.test(rawText);

    // Proteger planos ortogonales con rasgos cartográficos o cajetín (solo marcar tabla si es grilla densa inequívoca)
    if (hasCartographicTraits) {
        return (
            !params.isLandscapeSheet &&
            hasTabularHeader &&
            params.textBlockCount >= 18 &&
            avgCharsPerBlock <= 35
        );
    }

    // Proteger láminas horizontales de ingeniería salvo grilla tabular densa pura sin rasgos cartográficos
    if (params.isLandscapeSheet) {
        return params.textBlockCount >= 18 && avgCharsPerBlock <= 35;
    }

    // Hoja vertical sin rasgos cartográficos ni cajetín: exigir evidencia tabular (densidad de celdas cortas o cabecera tabular)
    return hasHighShortTextDensity || hasTabularHeader;
}

function classifyPathSegments(path: any): { orthogonal: number; nonOrthogonal: number } {
    let orthogonal = 0;
    let nonOrthogonal = 0;
    if (!path || typeof path.walk !== 'function') {
        return { orthogonal: 0, nonOrthogonal: 0 };
    }
    let curX = 0;
    let curY = 0;
    let startX = 0;
    let startY = 0;
    let hasCur = false;

    const recordLine = (x1: number, y1: number, x2: number, y2: number) => {
        const dx = Math.abs(x2 - x1);
        const dy = Math.abs(y2 - y1);
        if (dx < 2 && dy < 2) return;
        if (dx <= 1.5 || dy <= 1.5) {
            orthogonal += 1;
        } else {
            nonOrthogonal += 1;
        }
    };

    try {
        path.walk({
            moveTo(x: number, y: number) {
                curX = x;
                curY = y;
                startX = x;
                startY = y;
                hasCur = true;
            },
            lineTo(x: number, y: number) {
                if (hasCur) {
                    recordLine(curX, curY, x, y);
                }
                curX = x;
                curY = y;
                hasCur = true;
            },
            curveTo(_x1: number, _y1: number, _x2: number, _y2: number, x3: number, y3: number) {
                nonOrthogonal += 1;
                curX = x3;
                curY = y3;
                hasCur = true;
            },
            closePath() {
                if (hasCur) {
                    recordLine(curX, curY, startX, startY);
                }
                curX = startX;
                curY = startY;
            },
        });
    } catch {
        return { orthogonal: 0, nonOrthogonal: 0 };
    }

    return { orthogonal, nonOrthogonal };
}

/**
 * Recorta una región normalizada `box_2d` `[ymin, xmin, ymax, xmax]` (`0..1000`) desde una imagen de página:
 * - Valida área `0.06 <= area <= 0.98` para láminas CAD/planos/mapas/fotos (rechaza `[0,0,1000,1000]`, clases REJECT y micro-recortes).
 * - Aplica `rotate()` (auto-orientación), `trim()` (recorte de bordes planos), y control de entropía/píxeles blancos.
 * - Omite `.normalise()` en clases CAD/mapa/corte/cierre/diagrama para preservar trazos 1px y texto UTM;
 *   lo aplica únicamente en `SITE_PHOTO` de bajo contraste (`dynamicRange < 170`).
 */
export async function cropBox2dFromImage(
    pageImageBuffer: Buffer,
    pageWidth: number,
    pageHeight: number,
    box2d: [number, number, number, number],
    mediaClass?: ExtractedProjectMediaClass | string
): Promise<Buffer | null> {
    if (!Buffer.isBuffer(pageImageBuffer) || pageImageBuffer.length === 0) return null;
    if (!Number.isFinite(pageWidth) || !Number.isFinite(pageHeight) || pageWidth < 100 || pageHeight < 100) {
        return null;
    }

    const upperClass = String(mediaClass || '').trim().toUpperCase();
    if (upperClass && (REJECT_VISUAL_CLASSES.has(upperClass) || upperClass.startsWith('REJECT'))) {
        return null;
    }

    const [rawYmin, rawXmin, rawYmax, rawXmax] = box2d;
    const ymin = Math.max(0, Math.min(1000, Number(rawYmin) || 0));
    const xmin = Math.max(0, Math.min(1000, Number(rawXmin) || 0));
    const ymax = Math.max(0, Math.min(1000, Number(rawYmax) || 1000));
    const xmax = Math.max(0, Math.min(1000, Number(rawXmax) || 1000));

    if (ymax <= ymin || xmax <= xmin) return null;
    const areaRatio = ((ymax - ymin) / 1000) * ((xmax - xmin) / 1000);
    if (areaRatio < MIN_CROP_AREA_RATIO || areaRatio > MAX_CROP_AREA_RATIO) {
        return null;
    }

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
        const extracted = await sharp(pageImageBuffer)
            .rotate()
            .extract({ left, top, width: cropW, height: cropH })
            .png()
            .toBuffer();

        // Trim seguro de márgenes blancos uniformes de página sin recortar bordes de color de fotos/mapas
        let candidate = extracted;
        try {
            const trimmedRes = await sharp(extracted)
                .trim({ background: { r: 255, g: 255, b: 255 }, threshold: 10 })
                .png()
                .toBuffer({ resolveWithObject: true });
            if (trimmedRes.info.width >= 96 && trimmedRes.info.height >= 96) {
                candidate = trimmedRes.data;
            }
        } catch {
            candidate = extracted;
        }

        const metrics = await MediaDigestorServer.computeImageQualityMetrics(candidate);
        if (
            metrics.whiteRatio > MAX_VISUAL_WHITE_RATIO ||
            metrics.entropy < MIN_VISUAL_ENTROPY_BITS ||
            metrics.stdDev < MIN_VISUAL_STDDEV ||
            metrics.dynamicRange < MIN_VISUAL_DYNAMIC_RANGE
        ) {
            return null;
        }

        // Omitir `.normalise()` en clases CAD/mapa/corte/cierre/diagrama; mantener solo en `SITE_PHOTO` de bajo contraste
        const isSitePhoto = String(mediaClass || '').trim().toUpperCase() === 'SITE_PHOTO';
        if (isSitePhoto && !isCadSharpMediaClass(mediaClass) && metrics.dynamicRange < 170) {
            candidate = await sharp(candidate).normalise({ lower: 1, upper: 99 }).png().toBuffer();
        }

        return candidate;
    } catch {
        return null;
    }
}

interface RawPageInspection {
    pageIndex: number;
    pageNumber: number;
    imageSignatures: string[];
    deviceVectorOps: number;
    sTextVectorOps: number;
    orthogonalSegments: number;
    nonOrthogonalSegments: number;
    textBlockCount: number;
    isLandscapeSheet: boolean;
    pageWidthPt: number;
    pageHeightPt: number;
    text: string;
    trimmedLen: number;
}

/**
 * Inspecciona determinísticamente qué páginas del PDF contienen planos/mapas/fotos reales,
 * descartando logos/timbres `< 48pt`, tiras `aspectRatio > 6:1`, imágenes repetidas en `>= 2` páginas,
 * grillas de tablas ortogonales H/V y keywords de tabla sin geometría.
 */
export async function inspectPdfCandidateVisualPages(
    pdfBuffer: Buffer,
    maxPagesToInspect?: number
): Promise<{ totalPages: number; candidates: CandidateVisualPage[] }> {
    if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
        return { totalPages: 0, candidates: [] };
    }

    const explicitMaxPages =
        typeof maxPagesToInspect === 'number' && Number.isFinite(maxPagesToInspect) && maxPagesToInspect > 0
            ? Math.floor(maxPagesToInspect)
            : Number.POSITIVE_INFINITY;

    return withMupdfSemaphore(async () => {
        const mupdfMod = await importEsm<any>('mupdf');
        const mupdf = mupdfMod.default || mupdfMod;
        let doc: any = null;
        let totalPages = 0;
        const rawPages: RawPageInspection[] = [];

        try {
            doc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf');
            totalPages = Number(doc.countPages?.() || 0);
            const count = Math.min(totalPages, explicitMaxPages);

            for (let i = 0; i < count; i++) {
                let page: any = null;
                let sText: any = null;
                try {
                    page = doc.loadPage(i);
                    const pageImageSignatures = new Set<string>();
                    let textBlockCount = 0;
                    let sTextVectorOps = 0;
                    let text = '';

                    try {
                        sText = page.toStructuredText('preserve-images,preserve-whitespace');
                        text = String(sText.asText?.() || '');
                        if (typeof sText.walk === 'function') {
                            sText.walk({
                                onImageBlock(bbox: number[], _transform: any, image: any) {
                                    try {
                                        const x0 = Array.isArray(bbox) ? Number(bbox[0] || 0) : 0;
                                        const y0 = Array.isArray(bbox) ? Number(bbox[1] || 0) : 0;
                                        const bw = Array.isArray(bbox)
                                            ? Math.abs(Number(bbox[2] || 0) - x0)
                                            : 0;
                                        const bh = Array.isArray(bbox)
                                            ? Math.abs(Number(bbox[3] || 0) - y0)
                                            : 0;
                                        if (isSignificantImageGeometry(bw, bh)) {
                                            pageImageSignatures.add(
                                                computeImageSignature(bw, bh, x0, y0, image, i)
                                            );
                                        }
                                    } finally {
                                        try {
                                            image?.destroy?.();
                                        } catch {
                                            // noop
                                        }
                                    }
                                },
                                beginTextBlock() {
                                    textBlockCount += 1;
                                },
                                onVector() {
                                    sTextVectorOps += 1;
                                },
                            });
                        }
                    } catch {
                        sText = page.toStructuredText?.('preserve-whitespace');
                        text = String(sText?.asText?.() || '');
                    }

                    let deviceVectorOps = 0;
                    let orthogonalSegments = 0;
                    let nonOrthogonalSegments = 0;

                    if (typeof mupdf.Device === 'function' && typeof page.run === 'function') {
                        let device: any = null;
                        try {
                            const inspectDeviceImage = (image: any, ctm: any) => {
                                try {
                                    if (!Array.isArray(ctm) || ctm.length < 6) return;
                                    const bw = Math.hypot(Number(ctm[0] || 0), Number(ctm[1] || 0));
                                    const bh = Math.hypot(Number(ctm[2] || 0), Number(ctm[3] || 0));
                                    const x0 = Number(ctm[4] || 0);
                                    const y0 = Number(ctm[5] || 0);
                                    if (isSignificantImageGeometry(bw, bh)) {
                                        pageImageSignatures.add(
                                            computeImageSignature(bw, bh, x0, y0, image, i)
                                        );
                                    }
                                } finally {
                                    try {
                                        image?.destroy?.();
                                    } catch {
                                        // noop
                                    }
                                }
                            };

                            device = new mupdf.Device({
                                fillPath(path: any, _evenOdd: boolean, _ctm: any, colorspace: any) {
                                    deviceVectorOps += 1;
                                    const segs = classifyPathSegments(path);
                                    orthogonalSegments += segs.orthogonal;
                                    nonOrthogonalSegments += segs.nonOrthogonal;
                                    try {
                                        path?.destroy?.();
                                    } catch {
                                        // noop
                                    }
                                    try {
                                        colorspace?.destroy?.();
                                    } catch {
                                        // noop
                                    }
                                },
                                strokePath(path: any, stroke: any, _ctm: any, colorspace: any) {
                                    deviceVectorOps += 1;
                                    const segs = classifyPathSegments(path);
                                    orthogonalSegments += segs.orthogonal;
                                    nonOrthogonalSegments += segs.nonOrthogonal;
                                    try {
                                        path?.destroy?.();
                                    } catch {
                                        // noop
                                    }
                                    try {
                                        stroke?.destroy?.();
                                    } catch {
                                        // noop
                                    }
                                    try {
                                        colorspace?.destroy?.();
                                    } catch {
                                        // noop
                                    }
                                },
                                fillImage(image: any, ctm: any) {
                                    inspectDeviceImage(image, ctm);
                                },
                                fillImageMask(image: any, ctm: any, colorspace: any) {
                                    try {
                                        inspectDeviceImage(image, ctm);
                                    } finally {
                                        try {
                                            colorspace?.destroy?.();
                                        } catch {
                                            // noop
                                        }
                                    }
                                },
                            });
                            page.run(device, mupdf.Matrix.identity);
                        } catch {
                            // No abortar inspección si una página tiene operadores gráficos atípicos
                        } finally {
                            try {
                                device?.close?.();
                            } catch {
                                // noop
                            }
                            try {
                                device?.destroy?.();
                            } catch {
                                // noop
                            }
                        }
                    }

                    const bounds = page.getBounds?.();
                    const pageW = Array.isArray(bounds) ? Math.abs((bounds[2] || 0) - (bounds[0] || 0)) : 0;
                    const pageH = Array.isArray(bounds) ? Math.abs((bounds[3] || 0) - (bounds[1] || 0)) : 0;
                    const isLandscapeSheet = pageW > pageH * 1.15;

                    rawPages.push({
                        pageIndex: i,
                        pageNumber: i + 1,
                        imageSignatures: Array.from(pageImageSignatures),
                        deviceVectorOps,
                        sTextVectorOps,
                        orthogonalSegments,
                        nonOrthogonalSegments,
                        textBlockCount,
                        isLandscapeSheet,
                        pageWidthPt: pageW,
                        pageHeightPt: pageH,
                        text,
                        trimmedLen: text.trim().length,
                    });
                } catch {
                    // Ignorar página corrupta individual en inspección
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

        // Pasada 1b: detectar firmas/logos/timbres repetidos en >= 2 páginas del mismo PDF
        const signaturePages = new Map<string, Set<number>>();
        for (const raw of rawPages) {
            for (const sig of raw.imageSignatures) {
                let set = signaturePages.get(sig);
                if (!set) {
                    set = new Set<number>();
                    signaturePages.set(sig, set);
                }
                set.add(raw.pageIndex);
            }
        }
        const repeatedSignatures = new Set<string>();
        for (const [sig, pagesSet] of signaturePages.entries()) {
            if (pagesSet.size >= REPEATED_IMAGE_PAGE_THRESHOLD) {
                repeatedSignatures.add(sig);
            }
        }

        // Descontar encabezados/pies institucionales repetidos (reutiliza `computeEffectivePageTexts`)
        const effectivePages = computeEffectivePageTexts(
            rawPages.map((p) => ({
                pageIndex: p.pageIndex,
                pageNumber: p.pageNumber,
                text: p.text,
            }))
        );
        const effectiveBodyByPage = new Map<number, { chars: number; text: string }>();
        for (const ep of effectivePages) {
            effectiveBodyByPage.set(ep.pageIndex, {
                chars: ep.effectiveBodyChars,
                text: ep.effectiveBodyText,
            });
        }

        // Pasada 2: scoring estricto sin logos repetidos, sin grillas de tabla y sin keywords solos
        const candidates: CandidateVisualPage[] = [];
        for (const raw of rawPages) {
            const uniqueImageSigs = raw.imageSignatures.filter((sig) => !repeatedSignatures.has(sig));
            const repeatedImageCount = raw.imageSignatures.length - uniqueImageSigs.length;
            const effectiveImageCount = uniqueImageSigs.length;
            const hasEmbeddedImage = effectiveImageCount > 0;

            const bodyInfo = effectiveBodyByPage.get(raw.pageIndex);
            const effectiveBodyChars = bodyInfo ? bodyInfo.chars : raw.trimmedLen;
            const bodyText = bodyInfo ? bodyInfo.text : raw.text;

            const vectorDrawOps = Math.max(raw.deviceVectorOps, raw.sTextVectorOps);
            const isLikelyTableGrid = evaluateIsLikelyTableGridPage({
                orthogonalSegments: raw.orthogonalSegments,
                nonOrthogonalSegments: raw.nonOrthogonalSegments,
                textBlockCount: raw.textBlockCount,
                effectiveBodyChars,
                rawText: raw.text,
                bodyText,
                isLandscapeSheet: raw.isLandscapeSheet,
            });
            const hasCadVectorDrawing =
                raw.nonOrthogonalSegments >= CAD_NON_ORTHOGONAL_SEGMENTS_THRESHOLD ||
                (vectorDrawOps >= VECTOR_DRAW_OPS_CAD_THRESHOLD && !isLikelyTableGrid);

            // `isPureLegalText` usa exclusivamente imágenes NO repetidas y significativas + geometría CAD real
            const isPureLegalText =
                effectiveBodyChars > PURE_LEGAL_TEXT_CHAR_THRESHOLD &&
                !hasEmbeddedImage &&
                !raw.isLandscapeSheet &&
                !hasCadVectorDrawing;
            if (isPureLegalText) {
                continue;
            }

            // Sin geometría visual real (imagen única significativa, trazos CAD o lámina horizontal),
            // jamás promover página de texto/tabla por keywords sueltas.
            if (!hasEmbeddedImage && !hasCadVectorDrawing && !raw.isLandscapeSheet) {
                continue;
            }

            const keywordMatches = bodyText.match(VISUAL_SPATIAL_KEYWORDS_REGEX);
            const keywordHits = keywordMatches ? keywordMatches.length : 0;

            let score = 0;
            if (hasEmbeddedImage) score += 5 + Math.min(4, effectiveImageCount);
            if (hasCadVectorDrawing) {
                score +=
                    5 +
                    (raw.nonOrthogonalSegments >= 40 || vectorDrawOps >= 100
                        ? 3
                        : vectorDrawOps >= 50
                        ? 2
                        : 0);
            }
            if (raw.isLandscapeSheet) score += 4;
            if (keywordHits > 0) {
                score += Math.min(5, keywordHits * 1.5);
            }
            if ((hasEmbeddedImage || hasCadVectorDrawing) && effectiveBodyChars > 0 && keywordHits > 0) {
                score += 1.5;
            }
            if (
                raw.textBlockCount >= 8 &&
                effectiveBodyChars / raw.textBlockCount < 60 &&
                (hasCadVectorDrawing || raw.isLandscapeSheet)
            ) {
                score += 1.5;
            }
            if (
                effectiveBodyChars < 350 &&
                (hasEmbeddedImage || hasCadVectorDrawing || raw.isLandscapeSheet)
            ) {
                score += 2;
            }

            if (score >= 3) {
                candidates.push({
                    pageIndex: raw.pageIndex,
                    pageNumber: raw.pageNumber,
                    hasEmbeddedImage,
                    imageBlockCount: effectiveImageCount,
                    repeatedImageCount,
                    vectorDrawOps,
                    orthogonalSegments: raw.orthogonalSegments,
                    nonOrthogonalSegments: raw.nonOrthogonalSegments,
                    hasCadVectorDrawing,
                    isLikelyTableGrid,
                    textBlockCount: raw.textBlockCount,
                    isLandscapeSheet: raw.isLandscapeSheet,
                    pageWidthPt: raw.pageWidthPt,
                    pageHeightPt: raw.pageHeightPt,
                    charCount: raw.trimmedLen,
                    effectiveBodyChars,
                    keywordHits,
                    score,
                });
            }
        }

        candidates.sort((a, b) => b.score - a.score || a.pageIndex - b.pageIndex);
        return { totalPages, candidates };
    });
}

export class PdfVisualHarvester {
    private static readonly MAX_BATCH_PAGES = 4;

    /**
     * Cosecha planos, mapas de ubicación, perfiles, planos de cierre, diagramas de proceso
     * y fotografías de terreno desde un PDF minero en almacenamiento dual WebP (`thumb` 320px q=65 + `full` 1600px q=82).
     */
    public static async harvestVisualsFromPdf(
        input: HarvestPdfVisualsInput
    ): Promise<HarvestPdfVisualsResult> {
        const cleanTenantId = String(input.tenantId || '').trim();
        if (!cleanTenantId) {
            throw new Error('PdfVisualHarvester requiere tenantId obligatorio (aislamiento TENANT_PRIVATE).');
        }
        if (!Buffer.isBuffer(input.pdfBuffer) || input.pdfBuffer.length === 0) {
            return {
                media: [],
                inspectedPages: 0,
                candidatePages: [],
                renderedPages: [],
                visualPagesFailed: [],
                extractedTables: [],
            };
        }

        // Sin topes duros silenciosos (300/40/48); solo acota si el llamador lo solicita explícitamente
        const maxPagesToInspect =
            typeof input.maxPagesToInspect === 'number' &&
            Number.isFinite(input.maxPagesToInspect) &&
            input.maxPagesToInspect > 0
                ? Math.floor(input.maxPagesToInspect)
                : Number.POSITIVE_INFINITY;
        const maxCandidatePages =
            typeof input.maxCandidatePages === 'number' &&
            Number.isFinite(input.maxCandidatePages) &&
            input.maxCandidatePages > 0
                ? Math.floor(input.maxCandidatePages)
                : Number.POSITIVE_INFINITY;
        const maxAssets =
            typeof input.maxAssets === 'number' &&
            Number.isFinite(input.maxAssets) &&
            input.maxAssets > 0
                ? Math.floor(input.maxAssets)
                : Number.POSITIVE_INFINITY;
        const renderDpi = Math.max(
            MIN_VISUAL_RENDER_DPI,
            Math.min(MAX_VISUAL_RENDER_DPI, input.renderDpi ?? DEFAULT_VISUAL_RENDER_DPI)
        );
        const accessTier: MediaAccessTier = input.accessTier || 'PROJECT_SCOPED';

        const inspection = await inspectPdfCandidateVisualPages(input.pdfBuffer, maxPagesToInspect);
        const selectedCandidates = Number.isFinite(maxCandidatePages)
            ? inspection.candidates.slice(0, maxCandidatePages)
            : inspection.candidates;
        const inspectedPages = Number.isFinite(maxPagesToInspect)
            ? Math.min(inspection.totalPages, maxPagesToInspect)
            : inspection.totalPages;

        if (selectedCandidates.length === 0) {
            return {
                media: [],
                inspectedPages,
                candidatePages: [],
                renderedPages: [],
                visualPagesFailed: [],
                extractedTables: [],
            };
        }

        const harvestedMedia: ExtractedProjectMedia[] = [];
        const extractedTables: HarvestedTableJson[] = [];
        const renderedPageNumbers: number[] = [];
        const visualPagesFailedSet = new Set<number>();
        const seenSha256 = new Set<string>();
        const seenPhashes: string[] = [];
        const baseFilename = String(input.originalFilename || 'instrumento_minero')
            .replace(/\.[^.]+$/, '')
            .replace(/[^a-zA-Z0-9_-]/g, '_')
            .slice(0, 80);

        for (
            let start = 0;
            start < selectedCandidates.length && harvestedMedia.length < maxAssets;
            start += this.MAX_BATCH_PAGES
        ) {
            const candidateBatch = selectedCandidates.slice(start, start + this.MAX_BATCH_PAGES);
            const batch: Array<{ pageNumber: number; render: RenderedPdfPagePng }> = [];
            for (const cand of candidateBatch) {
                try {
                    const effectiveDpi = computeSelectiveRenderDpi(cand, renderDpi);
                    const rendered = await renderPdfPageToPng(input.pdfBuffer, cand.pageIndex, effectiveDpi);
                    if (rendered && rendered.pngBuffer.length > 0) {
                        batch.push({ pageNumber: cand.pageNumber, render: rendered });
                        renderedPageNumbers.push(cand.pageNumber);
                    } else {
                        visualPagesFailedSet.add(cand.pageNumber);
                    }
                } catch (err: any) {
                    visualPagesFailedSet.add(cand.pageNumber);
                    console.warn(
                        `[PDF-VISUAL-HARVESTER] Error renderizando página ${cand.pageNumber}:`,
                        err?.message || err
                    );
                }
            }
            if (batch.length === 0) continue;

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
                'OBJETIVO: Clasificar con enum cerrado y delimitar mediante `box_2d` `[ymin, xmin, ymax, xmax]` (coordenadas enteras 0..1000) ÚNICAMENTE activos visuales útiles para operación de faena:',
                '- `SITE_LOCATION_MAP`: Mapa de ubicación regional/comunal, plano de mensura, pertenencias, linderos o accesos viales.',
                '- `MINE_LAYOUT_PLAN`: Plano de planta general de faena, rajo, labores subterráneas, rampas, piques, botaderos o instalaciones.',
                '- `SITE_PHOTO`: Fotografía real de terreno, boca mina, portal, rajo, frente de extracción, acopio o infraestructura.',
                '- `CROSS_SECTION`: Perfil transversal/longitudinal, corte geológico, sección de galería o método de explotación.',
                '- `PROCESS_DIAGRAM`: Diagrama de flujo de proceso minero/metalúrgico, circuito de ventilación, tronadura o gráfico técnico.',
                '- `CLOSURE_PLAN`: Plano de medidas de Plan de Cierre (bermas, cierres de accesos, señalética, estabilidad).',
                'CLASES DE RECHAZO OBLIGATORIAS (devolver si aplica, con `confidence` real):',
                '- `REJECT` | `FULL_TEXT` | `LOGO` | `STAMP` | `COVER` | `QR` | `BLANK` | `REPEAT`.',
                'REGLAS ESTRICTAS:',
                '1. `confidence` real entre `0.0` y `1.0`. Si tienes duda (< 0.75), baja la confianza o usa `REJECT`.',
                '2. Si una región es una tabla de texto/coordenadas/cuotas, marca `containsTable: true` y extrae filas en `tableData` JSON estructurado (NO se guardará como captura de pantalla).',
                '3. NO devuelvas página completa `[0,0,1000,1000]`: acota `box_2d` al gráfico/plano real (área útil `0.06` a `0.96` en planos o láminas de mensura a hoja completa).',
                '4. Incluye `factKeywords` (máx. 10 palabras técnicas en español visibles en el plano/foto para vincular a hechos).',
                '5. `caption` técnico, conciso, en español (máx. 140 chars), reflejando solo lo visible.',
                '6. Devuelve ÚNICAMENTE JSON válido: {"visuals":[{"batch_page_index":1,"mediaClass":"MINE_LAYOUT_PLAN","confidence":0.92,"containsTable":false,"factKeywords":["rajo","rampa","botadero"],"caption":"Plano general de labores","box_2d":[120,80,820,920]}]}',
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
            } catch (err: any) {
                for (const item of batch) {
                    visualPagesFailedSet.add(item.pageNumber);
                }
                console.warn(
                    `[PDF-VISUAL-HARVESTER] Fallo lote multimodal páginas [${batch
                        .map((b) => b.pageNumber)
                        .join(', ')}]:`,
                    err?.message || err
                );
                continue;
            }

            for (let vIdx = 0; vIdx < detectedVisuals.length && harvestedMedia.length < maxAssets; vIdx++) {
                const det = detectedVisuals[vIdx];
                const batchEntry = batch[det.batch_page_index - 1];
                if (!batchEntry) continue;

                // Tablas → JSON estructurado, nunca screenshot
                if (det.containsTable === true) {
                    if (Array.isArray(det.tableData) && det.tableData.length > 0) {
                        extractedTables.push({
                            sourcePage: batchEntry.pageNumber,
                            caption: det.caption,
                            rows: det.tableData,
                            bbox: det.box_2d,
                        });
                    }
                    continue;
                }

                // Fail-closed: descartar cualquier clase REJECT / no reconocida o confidence < 0.75 (o ausente)
                const normalized = normalizeDetectedClass(det.mediaClass, det.kind);
                if (!normalized) continue;
                const confidence =
                    typeof det.confidence === 'number' && Number.isFinite(det.confidence)
                        ? det.confidence
                        : null;
                if (confidence === null || confidence < MIN_VISUAL_CONFIDENCE) continue;

                const croppedPng = await cropBox2dFromImage(
                    batchEntry.render.pngBuffer,
                    batchEntry.render.width,
                    batchEntry.render.height,
                    det.box_2d,
                    normalized.mediaClass
                );
                if (!croppedPng || croppedPng.length === 0) continue;

                // dHash 64-bit y SHA-256 EN MEMORIA ANTES de invocar `digestAndStore` (0 blobs huérfanos)
                const rawSha256 = MediaDigestorServer.computeSha256Hex(croppedPng);
                if (seenSha256.has(rawSha256)) continue;

                const candidatePhash = await MediaDigestorServer.computePerceptualHash64(croppedPng);
                const hasValidPhash =
                    typeof candidatePhash === 'string' && candidatePhash.trim().length === 16;
                const normalizedPhash = hasValidPhash ? candidatePhash!.trim().toLowerCase() : '';
                if (
                    normalizedPhash &&
                    seenPhashes.some(
                        (prev) =>
                            MediaDigestorServer.hammingDistanceHex64(prev, normalizedPhash) <=
                            PHASH_DEDUP_MAX_HAMMING
                    )
                ) {
                    continue;
                }

                // Dedupe perceptual previo en DB (`tenantId + projectId`, Hamming <= 6) antes de subir thumb
                let existingNearHit: any = null;
                if (normalizedPhash) {
                    try {
                        existingNearHit = await CasStorageService.findNearDuplicateByPhash(
                            normalizedPhash,
                            'TENANT_PRIVATE',
                            cleanTenantId,
                            PHASH_DEDUP_MAX_HAMMING,
                            input.projectId,
                            'full'
                        );
                    } catch {
                        existingNearHit = null;
                    }
                }

                seenSha256.add(rawSha256);
                if (normalizedPhash) {
                    seenPhashes.push(normalizedPhash);
                }

                if (existingNearHit?.sha256 && existingNearHit?.downloadUrl) {
                    const reusedSavingsPct =
                        typeof existingNearHit.savingsPct === 'number'
                            ? existingNearHit.savingsPct
                            : 0;
                    const existingHasRealThumb = Boolean(
                        existingNearHit.thumbStoragePath ||
                            existingNearHit.variants?.thumb?.webp?.storagePath ||
                            existingNearHit.variants?.thumb?.png?.storagePath
                    );
                    const existingMediumFallback =
                        existingNearHit.variants?.medium?.webp?.downloadUrl ||
                        existingNearHit.variants?.medium?.png?.downloadUrl ||
                        undefined;
                    const reusedThumbUrl =
                        existingNearHit.thumbDownloadUrl ||
                        (existingHasRealThumb
                            ? `${existingNearHit.downloadUrl}${existingNearHit.downloadUrl.includes('?') ? '&' : '?'}variant=thumb`
                            : existingMediumFallback || existingNearHit.downloadUrl || undefined);
                    harvestedMedia.push(
                        ExtractedProjectMediaSchema.parse({
                            mediaId: `vis_p${batchEntry.pageNumber}_${String(existingNearHit.sha256).slice(0, 10)}`,
                            kind: normalized.kind,
                            mediaClass: normalized.mediaClass,
                            confidence,
                            containsTable: false,
                            ...(Array.isArray(det.factKeywords) && det.factKeywords.length > 0
                                ? { factKeywords: det.factKeywords }
                                : {}),
                            bbox: det.box_2d,
                            caption: det.caption,
                            sourcePage: batchEntry.pageNumber,
                            casSha256: existingNearHit.sha256,
                            downloadUrl: existingNearHit.downloadUrl,
                            ...(reusedThumbUrl ? { thumbDownloadUrl: reusedThumbUrl } : {}),
                            variant: 'full',
                            mimeType: existingNearHit.mimeType || 'image/webp',
                            originalBytes: existingNearHit.originalBytes || croppedPng.length,
                            optimizedBytes: existingNearHit.optimizedBytes || croppedPng.length,
                            savingsPct: reusedSavingsPct,
                            ...(existingNearHit.width ? { width: existingNearHit.width } : {}),
                            ...(existingNearHit.height ? { height: existingNearHit.height } : {}),
                            ...(existingNearHit.phashHex ? { phashHex: existingNearHit.phashHex } : {}),
                        })
                    );
                    continue;
                }

                const stemName = `${baseFilename}_p${batchEntry.pageNumber}_${normalized.mediaClass.toLowerCase()}_${vIdx + 1}`;
                try {
                    // 1) Variante `thumb` (320px, q=65) — dedup perceptual desactivado para no colisionar con `full`
                    let thumbDesc: any = null;
                    try {
                        const thumbRes = await CasStorageService.digestAndStore(
                            croppedPng,
                            'image/png',
                            'IMAGE_THUMBNAIL',
                            {
                                scope: 'TENANT_PRIVATE',
                                tenantId: cleanTenantId,
                                actorUid: input.actorUid || 'system:pdf-visual-harvester',
                                accessTier,
                                projectId: input.projectId,
                                clientOriginalBytes: croppedPng.length,
                                originalFilename: `${stemName}_thumb.webp`,
                                enablePerceptualDedup: false,
                                variant: 'thumb',
                                mediaClass: normalized.mediaClass,
                                mediaOrigin: 'EXTRACTED_PROJECT_MEDIA',
                            }
                        );
                        thumbDesc = thumbRes?.descriptor || null;
                    } catch {
                        thumbDesc = null;
                    }

                    // 2) Variante `full`:
                    //    - Clases CAD/mapa/corte/cierre/diagrama -> `IMAGE_CAD_SHARP` acotado a `1600px`
                    //      (reservando `2400px` exclusivamente para `hd_cad` cuando max(origW, origH) > 1800px)
                    //    - `SITE_PHOTO` -> `IMAGE_FIELD_EVIDENCE` (WebP q=78) + cola AVIF async si > 150 KB
                    const isCadClass = isCadSharpMediaClass(normalized.mediaClass);
                    const fullProfile = isCadClass ? 'IMAGE_CAD_SHARP' : 'IMAGE_FIELD_EVIDENCE';

                    const { descriptor } = await CasStorageService.digestAndStore(
                        croppedPng,
                        'image/png',
                        fullProfile,
                        {
                            scope: 'TENANT_PRIVATE',
                            tenantId: cleanTenantId,
                            actorUid: input.actorUid || 'system:pdf-visual-harvester',
                            accessTier,
                            projectId: input.projectId,
                            clientOriginalBytes: croppedPng.length,
                            originalFilename: `${stemName}_full.webp`,
                            nearDuplicateHammingThreshold: PHASH_DEDUP_MAX_HAMMING,
                            variant: 'full',
                            ...(isCadClass ? { maxDim: CAD_FULL_MAX_DIM } : {}),
                            mediaClass: normalized.mediaClass,
                            mediaOrigin: 'EXTRACTED_PROJECT_MEDIA',
                            ...(thumbDesc?.sha256 ? { thumbSha256: thumbDesc.sha256 } : {}),
                            ...(thumbDesc?.downloadUrl ? { thumbDownloadUrl: thumbDesc.downloadUrl } : {}),
                            ...(thumbDesc?.storagePath ? { thumbStoragePath: thumbDesc.storagePath } : {}),
                            ...(typeof thumbDesc?.optimizedBytes === 'number' && thumbDesc.optimizedBytes > 0
                                ? { thumbBytes: thumbDesc.optimizedBytes }
                                : {}),
                            ...(typeof thumbDesc?.width === 'number' && thumbDesc.width > 0
                                ? { thumbWidth: thumbDesc.width }
                                : {}),
                            ...(typeof thumbDesc?.height === 'number' && thumbDesc.height > 0
                                ? { thumbHeight: thumbDesc.height }
                                : {}),
                            ...(thumbDesc?.mimeType ? { thumbMimeType: thumbDesc.mimeType } : {}),
                            ...(thumbDesc?.extension ? { thumbExtension: thumbDesc.extension } : {}),
                        }
                    );

                    // Variante `hd_cad` (exclusivamente 2400w) en láminas CAD de alta resolución (> 1800px)
                    if (isCadClass) {
                        try {
                            const cropMeta = await sharp(croppedPng).metadata();
                            const maxOrigDim = Math.max(cropMeta.width || 0, cropMeta.height || 0);
                            if (maxOrigDim > HD_CAD_SOURCE_THRESHOLD_PX) {
                                const { descriptor: hdDesc } = await CasStorageService.digestAndStore(
                                    croppedPng,
                                    'image/png',
                                    'IMAGE_CAD_SHARP',
                                    {
                                        scope: 'TENANT_PRIVATE',
                                        tenantId: cleanTenantId,
                                        actorUid: input.actorUid || 'system:pdf-visual-harvester',
                                        accessTier,
                                        projectId: input.projectId,
                                        clientOriginalBytes: croppedPng.length,
                                        originalFilename: `${stemName}_hd_cad.webp`,
                                        enablePerceptualDedup: false,
                                        variant: 'hd_cad',
                                        maxDim: CAD_HD_MAX_DIM,
                                        mediaClass: normalized.mediaClass,
                                        mediaOrigin: 'EXTRACTED_PROJECT_MEDIA',
                                    }
                                );
                                if (hdDesc?.storagePath && descriptor?.storagePath) {
                                    const hdExt = String(hdDesc.extension || 'webp')
                                        .replace(/^\.+/, '')
                                        .toLowerCase();
                                    const hdFormat: 'webp' | 'png' =
                                        hdExt === 'png' || hdDesc.mimeType === 'image/png' ? 'png' : 'webp';
                                    await CasStorageService.registerMediaVariant({
                                        sha256: descriptor.sha256,
                                        scope: 'TENANT_PRIVATE',
                                        tenantId: cleanTenantId,
                                        variant: 'hd_cad',
                                        format: hdFormat,
                                        entry: {
                                            sha256: hdDesc.sha256,
                                            storagePath: hdDesc.storagePath,
                                            downloadUrl: hdDesc.downloadUrl,
                                            mimeType: hdDesc.mimeType,
                                            extension: hdExt,
                                            bytes: hdDesc.optimizedBytes,
                                            ...(hdDesc.width ? { width: hdDesc.width } : {}),
                                            ...(hdDesc.height ? { height: hdDesc.height } : {}),
                                        },
                                    }).catch(() => {});
                                }
                            }
                        } catch {
                            // No abortar la cosecha si `hd_cad` falla en una lámina puntual
                        }
                    } else if (
                        normalized.mediaClass === 'SITE_PHOTO' &&
                        descriptor.optimizedBytes > 150_000
                    ) {
                        await CasStorageService.enqueueAvifTranscodeIfEligible({
                            sha256: descriptor.sha256,
                            tenantId: cleanTenantId,
                            variant: 'full',
                            optimizedBytes: descriptor.optimizedBytes,
                            mediaClass: normalized.mediaClass,
                            mimeType: descriptor.mimeType,
                        }).catch(() => {});
                    }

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

                    // Cero URL `?variant=thumb` rota: solo emitirla si existe thumb real; en caso contrario caer limpiamente a medium o full
                    const hasExistingThumbOnDescriptor = Boolean(
                        descriptor.thumbStoragePath ||
                            descriptor.variants?.thumb?.webp?.storagePath ||
                            descriptor.variants?.thumb?.png?.storagePath
                    );
                    const mediumFallbackUrl =
                        descriptor.variants?.medium?.webp?.downloadUrl ||
                        descriptor.variants?.medium?.png?.downloadUrl ||
                        undefined;

                    let resolvedThumbUrl: string | undefined;
                    if (
                        thumbDesc?.sha256 &&
                        thumbDesc?.downloadUrl &&
                        thumbDesc.sha256 !== descriptor.sha256
                    ) {
                        resolvedThumbUrl = `${descriptor.downloadUrl}${descriptor.downloadUrl.includes('?') ? '&' : '?'}variant=thumb`;
                    } else if (hasExistingThumbOnDescriptor && descriptor.thumbDownloadUrl) {
                        resolvedThumbUrl = descriptor.thumbDownloadUrl;
                    } else if (hasExistingThumbOnDescriptor && descriptor.downloadUrl) {
                        resolvedThumbUrl = `${descriptor.downloadUrl}${descriptor.downloadUrl.includes('?') ? '&' : '?'}variant=thumb`;
                    } else if (mediumFallbackUrl) {
                        resolvedThumbUrl = mediumFallbackUrl;
                    } else {
                        resolvedThumbUrl = descriptor.downloadUrl || undefined;
                    }

                    const mediaItem = ExtractedProjectMediaSchema.parse({
                        mediaId: `vis_p${batchEntry.pageNumber}_${descriptor.sha256.slice(0, 10)}`,
                        kind: normalized.kind,
                        mediaClass: normalized.mediaClass,
                        confidence,
                        containsTable: false,
                        ...(Array.isArray(det.factKeywords) && det.factKeywords.length > 0
                            ? { factKeywords: det.factKeywords }
                            : {}),
                        bbox: det.box_2d,
                        caption: det.caption,
                        sourcePage: batchEntry.pageNumber,
                        casSha256: descriptor.sha256,
                        downloadUrl: descriptor.downloadUrl,
                        ...(resolvedThumbUrl ? { thumbDownloadUrl: resolvedThumbUrl } : {}),
                        variant: 'full',
                        mimeType: descriptor.mimeType || 'image/webp',
                        originalBytes: descriptor.originalBytes,
                        optimizedBytes: descriptor.optimizedBytes,
                        savingsPct: computedSavingsPct,
                        ...(descriptor.width ? { width: descriptor.width } : {}),
                        ...(descriptor.height ? { height: descriptor.height } : {}),
                        ...(descriptor.phashHex || normalizedPhash
                            ? { phashHex: descriptor.phashHex || normalizedPhash }
                            : {}),
                    });

                    harvestedMedia.push(mediaItem);
                } catch (err: any) {
                    visualPagesFailedSet.add(batchEntry.pageNumber);
                    console.warn(
                        `[PDF-VISUAL-HARVESTER] Fallo persistiendo recorte pág ${batchEntry.pageNumber}:`,
                        err?.message || err
                    );
                }
            }
        }

        return {
            media: harvestedMedia,
            inspectedPages,
            candidatePages: selectedCandidates.map((c) => c.pageNumber),
            renderedPages: renderedPageNumbers,
            visualPagesFailed: Array.from(visualPagesFailedSet).sort((a, b) => a - b),
            extractedTables,
        };
    }
}

export const harvestVisualsFromPdf = PdfVisualHarvester.harvestVisualsFromPdf.bind(PdfVisualHarvester);
