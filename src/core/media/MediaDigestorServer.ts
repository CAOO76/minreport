import { createHash } from 'crypto';
import { PDFDocument, PDFName } from 'pdf-lib';
import sharp from 'sharp';
import type { MediaDigestionProfile } from '../../contracts/media.contracts';
import { importEsm } from '../esm-loader';

/**
 * MINREPORT MEDIA DIGESTOR SERVER v4.0 (Capa 2/5 — Optimización Universal Sin Pérdida Técnica)
 *
 * Procesa PDF, Imagen y SVG garantizando:
 * 1. Purga total de metadatos privados (EXIF, GPS, XMP, Autor, Productor).
 * 2. Huella criptográfica SHA-256 exacta + Huella perceptual `dHash` 64-bit (`pHashHex` 16 chars)
 *    para detectar cuasi-duplicados visuales aunque hayan sido recodificados.
 * 3. Compresión híbrida selectiva en PDF:
 *    - Fase 1: `pdf-lib` Object Streams (compresión estructural 100% sin pérdida vectorial).
 *    - Fase 2: `mupdf` WASM selectivo por página — rasteriza a 160 DPI JPEG 0.78 ÚNICAMENTE
 *      las páginas escaneadas pesadas sin capa textual (`< 160` caracteres), preservando
 *      intactos los diagramas vectoriales, planos CAD y textos buscables.
 * 4. Recorte óptico automático al canal alfa (`sharp.trim`) para simbología ISO/OEM.
 */

export type ExtendedMediaDigestionProfile =
    | MediaDigestionProfile
    | 'PDF_LEGAL_MINING'
    | 'IMAGE_CAD_SHARP';

export type MediaImageVariant = 'thumb' | 'medium' | 'full' | 'hd_cad';

export const PDF_SCANNED_TEXT_THRESHOLD_CHARS = 160;
export const PDF_RASTER_SCAN_MIN_AREA_RATIO = 0.65;
export const PDF_PHASE2_PAGE_BATCH_SIZE = 50;

const PDF_PAGE_NUMBER_ONLY_REGEX = /^(?:pag(?:ina)?|page)?\s*#(?:\s*(?:de|\||\/|-)\s*#)?$/i;
const PDF_INSTITUTIONAL_LINE_REGEX =
    /(?:sernageomin|antonino\s+toro|www\.|https?:|fono|telefono|casilla|direccion|servicio\s+nacional|ministerio|conservador|tesoreria)/i;

/**
 * Normaliza una línea de texto PDF para detección determinista de pies de página / encabezados
 * institucionales repetidos (sin crear dependencia circular con `PdfPageExtractor.ts`).
 */
export function normalizePdfInstitutionalLine(line: string): string {
    return String(line || '')
        .replace(/\u00a0/g, ' ')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\bpag(?:ina)?\.?\s*\d+\s*(?:de|\||\/|-)\s*\d+\b/g, 'pag #/#')
        .replace(/\bpage\.?\s*\d+\s*(?:of|\||\/|-)\s*\d+\b/g, 'pag #/#')
        .replace(/\b\d+\s*[|/]\s*\d+\b/g, '#/#')
        .replace(/\d+/g, '#')
        .trim();
}

/**
 * Determina el conjunto de líneas institucionales repetidas a partir de un conteo por página:
 * - Para PDFs de >= 3 páginas: líneas presentes en `>= 3` páginas o `>= 40%` de páginas.
 * - Para PDFs de 2 páginas: líneas presentes en ambas páginas con longitud/patrón institucional.
 */
export function collectRepeatedInstitutionalLines(
    linePageCounts: Map<string, number>,
    totalPages: number
): Set<string> {
    const repeated = new Set<string>();
    if (!Number.isFinite(totalPages) || totalPages < 2) {
        return repeated;
    }

    const minRatioPages = Math.max(2, Math.ceil(totalPages * 0.4));
    for (const [normLine, count] of linePageCounts.entries()) {
        if (!normLine) continue;
        const isPageNumber = PDF_PAGE_NUMBER_ONLY_REGEX.test(normLine);
        if (normLine.length < 6 && !isPageNumber) continue;

        if (totalPages === 2) {
            if (
                count >= 2 &&
                (normLine.length >= 8 || isPageNumber || PDF_INSTITUTIONAL_LINE_REGEX.test(normLine))
            ) {
                repeated.add(normLine);
            }
            continue;
        }

        if (count >= 3 || count >= minRatioPages) {
            repeated.add(normLine);
        }
    }
    return repeated;
}

/**
 * Helper puro equivalente a `PdfPageExtractor` para detectar líneas institucionales repetidas
 * a partir de los textos extraídos por página.
 */
export function detectRepeatedInstitutionalLinesForPdf(pageTexts: string[]): Set<string> {
    if (!Array.isArray(pageTexts) || pageTexts.length < 2) {
        return new Set<string>();
    }
    const linePageCounts = new Map<string, number>();
    for (const rawText of pageTexts) {
        const seenOnPage = new Set<string>();
        const lines = String(rawText || '').split(/\r?\n/);
        for (const rawLine of lines) {
            const norm = normalizePdfInstitutionalLine(rawLine);
            if (!norm || seenOnPage.has(norm)) continue;
            seenOnPage.add(norm);
            linePageCounts.set(norm, (linePageCounts.get(norm) || 0) + 1);
        }
    }
    return collectRepeatedInstitutionalLines(linePageCounts, pageTexts.length);
}

/**
 * Calcula la longitud de texto neto real de una página PDF descontando las líneas institucionales repetidas.
 */
export function computeNetPdfPageTextLength(rawText: string, repeatedLines: Set<string>): number {
    const text = String(rawText || '');
    if (!repeatedLines || repeatedLines.size === 0) {
        return text.trim().length;
    }
    const keptLines: string[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const norm = normalizePdfInstitutionalLine(rawLine);
        if (!norm || repeatedLines.has(norm)) continue;
        keptLines.push(rawLine.trim());
    }
    return keptLines.join('\n').trim().length;
}

export interface PdfPageRasterVectorAnalysis {
    pageAreaPt2: number;
    rasterCoverageRatio: number;
    maxSingleRasterAreaRatio: number;
    significantRasterCount: number;
    vectorPathOps: number;
    isRealScannedRaster: boolean;
}

export const AVIF_MIN_SAVINGS_FACTOR = 0.85;

/**
 * Compuerta estricta para aceptar variante AVIF generada en background:
 * solo se persiste cuando ahorra > 15% respecto del WebP existente.
 */
export function shouldAcceptAvifCandidate(avifBytes: number, webpBytes: number): boolean {
    return (
        Number.isFinite(avifBytes) &&
        Number.isFinite(webpBytes) &&
        avifBytes > 0 &&
        webpBytes > 0 &&
        avifBytes < webpBytes * AVIF_MIN_SAVINGS_FACTOR
    );
}

export interface DigestedBinaryOutput {
    buffer: Buffer;
    sha256: string;
    rawInputSha256?: string;
    phashHex?: string;
    mimeType: string;
    extension: string;
    profile: ExtendedMediaDigestionProfile;
    originalBytes: number;
    optimizedBytes: number;
    savingsRatio: number;
    savingsPct?: number;
    width?: number;
    height?: number;
    pageCount?: number;
    resampledPages?: number;
    preservedVectorPages?: number;
}

const IMAGE_PROFILE_SPECS: Record<
    | 'IMAGE_CAD_SHARP'
    | 'IMAGE_TECHNICAL_HD'
    | 'IMAGE_FIELD_EVIDENCE'
    | 'IMAGE_THUMBNAIL'
    | 'IMAGE_ISO_SYMBOL',
    {
        maxDim: number;
        quality: number;
        nearLossless?: boolean;
        smartSubsample?: boolean;
        effort?: number;
        autoTrimAlpha?: boolean;
    }
> = {
    IMAGE_CAD_SHARP: {
        maxDim: 2400,
        quality: 75,
        nearLossless: true,
        smartSubsample: true,
        effort: 4,
    },
    IMAGE_TECHNICAL_HD: { maxDim: 1600, quality: 82, effort: 4 },
    IMAGE_FIELD_EVIDENCE: { maxDim: 1280, quality: 78, effort: 4 },
    IMAGE_THUMBNAIL: { maxDim: 320, quality: 65, effort: 4 },
    IMAGE_ISO_SYMBOL: { maxDim: 512, quality: 92, nearLossless: true, autoTrimAlpha: true, effort: 4 },
};

const VARIANT_SPECS: Record<
    MediaImageVariant,
    { maxDim: number; quality: number; profile: ExtendedMediaDigestionProfile; isCad?: boolean }
> = {
    thumb: { maxDim: 320, quality: 65, profile: 'IMAGE_THUMBNAIL' },
    medium: { maxDim: 1024, quality: 78, profile: 'IMAGE_FIELD_EVIDENCE' },
    full: { maxDim: 1600, quality: 82, profile: 'IMAGE_TECHNICAL_HD' },
    hd_cad: { maxDim: 2400, quality: 75, profile: 'IMAGE_CAD_SHARP', isCad: true },
};

export interface ImageQualityMetrics {
    entropy: number;
    whiteRatio: number;
    stdDev: number;
    dynamicRange: number;
    width: number;
    height: number;
}

const MAX_MUPDF_CONCURRENCY = 2;
let activeMupdfTasks = 0;
const mupdfWaitQueue: Array<() => void> = [];

/**
 * Semáforo global para acotar instancias simultáneas de `mupdf` WASM (máx 2)
 * y prevenir agotamiento de memoria lineal WASM ante cargas concurrentes.
 */
export async function withMupdfSemaphore<T>(task: () => Promise<T>): Promise<T> {
    if (activeMupdfTasks >= MAX_MUPDF_CONCURRENCY) {
        await new Promise<void>((resolve) => {
            mupdfWaitQueue.push(resolve);
        });
    }
    activeMupdfTasks++;
    try {
        return await task();
    } finally {
        activeMupdfTasks = Math.max(0, activeMupdfTasks - 1);
        const next = mupdfWaitQueue.shift();
        if (next) next();
    }
}

export class MediaDigestorServer {
    public static computeSha256Hex(data: Buffer | Uint8Array | string): string {
        return createHash('sha256').update(data).digest('hex');
    }

    /**
     * Fija metadatos y generador de sufijos 100% deterministas en `pdf-lib` antes de `save()`
     * para garantizar que un mismo PDF de entrada produzca siempre los mismos bytes y el mismo SHA-256 CAS.
     */
    private static applyDeterministicPdfMetadata(doc: PDFDocument, isLegalMining: boolean): void {
        const epochZero = new Date(0);
        doc.setAuthor('');
        doc.setCreator('MINREPORT MediaDigestor v4.0');
        doc.setProducer('MINREPORT Industrial Core');
        doc.setSubject('');
        doc.setKeywords([]);
        doc.setCreationDate(epochZero);
        doc.setModificationDate(epochZero);
        if (isLegalMining) {
            doc.setTitle('');
        }
        try {
            doc.catalog.delete(PDFName.of('Metadata'));
        } catch {
            // Continuar si el catálogo no contiene stream XMP /Metadata
        }
        try {
            if (doc.context?.trailerInfo) {
                (doc.context.trailerInfo as any).ID = undefined;
            }
        } catch {
            // noop
        }
        try {
            let suffixSeq = 0;
            (doc.context as any).addRandomSuffix = (prefix: string, suffixLength: number = 4): string => {
                suffixSeq += 1;
                const width = Math.max(4, Math.min(10, Number(suffixLength) || 4));
                return `${prefix}-${String(suffixSeq).padStart(width, '0')}`;
            };
        } catch {
            // noop
        }
    }

    /**
     * Calcula un hash perceptual diferencial de 64 bits (`9x8` luminancia) en hexadecimal (16 chars).
     * Distancia de Hamming <= 5 identifica imágenes visualmente equivalentes pese a re-escalado o recodificación.
     */
    public static async computePerceptualHash64(imageBuffer: Buffer): Promise<string | undefined> {
        try {
            const raw9x8 = await sharp(imageBuffer)
                .grayscale()
                .resize(9, 8, { fit: 'fill', kernel: sharp.kernel.lanczos3 })
                .raw()
                .toBuffer();

            if (raw9x8.length < 72) return undefined;

            let bits = 0n;
            for (let row = 0; row < 8; row++) {
                const rowOffset = row * 9;
                for (let col = 0; col < 8; col++) {
                    const left = raw9x8[rowOffset + col];
                    const right = raw9x8[rowOffset + col + 1];
                    bits = (bits << 1n) | (left > right ? 1n : 0n);
                }
            }
            return bits.toString(16).padStart(16, '0');
        } catch {
            return undefined;
        }
    }

    /**
     * Distancia de Hamming entre dos hashes perceptuales hexadecimales de 64 bits (0..64)
     */
    public static hammingDistanceHex64(hashA?: string, hashB?: string): number {
        if (!hashA || !hashB || hashA.length !== 16 || hashB.length !== 16) {
            return 64;
        }
        try {
            let xor = BigInt(`0x${hashA}`) ^ BigInt(`0x${hashB}`);
            let dist = 0;
            while (xor > 0n) {
                dist += Number(xor & 1n);
                xor >>= 1n;
            }
            return dist;
        } catch {
            return 64;
        }
    }

    /**
     * Calcula métricas de entropía Shannon (bits 0..8), proporción de píxeles casi blancos,
     * desviación estándar y rango dinámico para descartar recortes vacíos o planos.
     */
    public static async computeImageQualityMetrics(imageBuffer: Buffer): Promise<ImageQualityMetrics> {
        const { data, info } = await sharp(imageBuffer, { failOn: 'none' })
            .grayscale()
            .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
            .raw()
            .toBuffer({ resolveWithObject: true });

        const total = data.length;
        if (total === 0) {
            return { entropy: 0, whiteRatio: 1, stdDev: 0, dynamicRange: 0, width: info.width, height: info.height };
        }

        const hist = new Uint32Array(256);
        let sum = 0;
        let whiteCount = 0;
        let minVal = 255;
        let maxVal = 0;
        for (let i = 0; i < total; i++) {
            const v = data[i];
            hist[v] += 1;
            sum += v;
            if (v >= 245) whiteCount += 1;
            if (v < minVal) minVal = v;
            if (v > maxVal) maxVal = v;
        }

        const mean = sum / total;
        let varianceSum = 0;
        let entropy = 0;
        for (let bin = 0; bin < 256; bin++) {
            const count = hist[bin];
            if (count === 0) continue;
            const p = count / total;
            entropy -= p * Math.log2(p);
            const diff = bin - mean;
            varianceSum += diff * diff * count;
        }

        return {
            entropy: Number(entropy.toFixed(4)),
            whiteRatio: Number((whiteCount / total).toFixed(4)),
            stdDev: Number(Math.sqrt(varianceSum / total).toFixed(2)),
            dynamicRange: maxVal - minVal,
            width: info.width,
            height: info.height,
        };
    }

    /**
     * Genera variantes WebP duales para activos visuales derivados de planos/fotos técnicas:
     * - `full`: máx. 1600px, q=82
     * - `thumb`: máx. 320px, q=65
     */
    public static async digestDualImageVariants(
        inputBuffer: Buffer
    ): Promise<{ full: DigestedBinaryOutput; thumb: DigestedBinaryOutput }> {
        const [full, thumb] = await Promise.all([
            this.digestImageVariant(inputBuffer, 'full'),
            this.digestImageVariant(inputBuffer, 'thumb'),
        ]);
        return { full, thumb };
    }

    /**
     * Estima si una imagen corresponde a un dibujo vectorial/CAD de pocos colores (<= 64 tonos RGB cuantizados)
     * para evaluar PNG-8 paletizado sin penalizar fotos ni escaneos complejos.
     */
    private static async isLowColorVectorCandidate(imageBuffer: Buffer): Promise<boolean> {
        try {
            const raw = await sharp(imageBuffer, { failOn: 'none' })
                .resize({ width: 128, height: 128, fit: 'inside', withoutEnlargement: true })
                .removeAlpha()
                .raw()
                .toBuffer();
            const buckets = new Set<number>();
            for (let i = 0; i + 2 < raw.length; i += 3) {
                const r = raw[i] >> 4;
                const g = raw[i + 1] >> 4;
                const b = raw[i + 2] >> 4;
                buckets.add((r << 8) | (g << 4) | b);
                if (buckets.size > 64) {
                    return false;
                }
            }
            return buckets.size > 0;
        } catch {
            return false;
        }
    }

    /**
     * Perfil especializado para planos CAD, mapas, cortes geológicos y cierres SERNAGEOMIN:
     * - `maxDim`: 2400px por defecto (o acotado si se solicita `full` 1600px)
     * - WebP `{ nearLossless: true, quality: 75, smartSubsample: true, effort: 4 }`
     * - Opción PNG-8 paletizado (64 colores) cuando es un dibujo vectorial de pocos colores y pesa menos.
     */
    public static async digestCadSharp(
        inputBuffer: Buffer,
        options?: { maxDim?: number; enablePng8Palette?: boolean }
    ): Promise<DigestedBinaryOutput> {
        const rawInputSha256 = this.computeSha256Hex(inputBuffer);
        const originalBytes = inputBuffer.length;
        const maxDim = Math.max(64, Math.min(4096, Math.floor(options?.maxDim ?? 2400)));
        const enablePng8 = options?.enablePng8Palette ?? true;

        const baseResized = await sharp(inputBuffer, { failOn: 'none' })
            .rotate()
            .resize({
                width: maxDim,
                height: maxDim,
                fit: 'inside',
                withoutEnlargement: true,
            })
            .png()
            .toBuffer({ resolveWithObject: true });

        const { data: webpBuffer, info: webpInfo } = await sharp(baseResized.data)
            .webp({
                nearLossless: true,
                quality: 75,
                smartSubsample: true,
                effort: 4,
            })
            .toBuffer({ resolveWithObject: true });

        let chosenBuffer = webpBuffer;
        let chosenMime = 'image/webp';
        let chosenExt = 'webp';
        let chosenWidth = webpInfo.width;
        let chosenHeight = webpInfo.height;

        if (enablePng8 && (await this.isLowColorVectorCandidate(baseResized.data))) {
            try {
                const { data: png8Buffer, info: png8Info } = await sharp(baseResized.data)
                    .png({
                        palette: true,
                        colours: 64,
                        dither: 0,
                        compressionLevel: 9,
                        effort: 7,
                    })
                    .toBuffer({ resolveWithObject: true });
                if (png8Buffer.length > 0 && png8Buffer.length < webpBuffer.length) {
                    chosenBuffer = png8Buffer;
                    chosenMime = 'image/png';
                    chosenExt = 'png';
                    chosenWidth = png8Info.width;
                    chosenHeight = png8Info.height;
                }
            } catch {
                // Conservar WebP nearLossless si PNG-8 paletizado falla en una entrada atípica
            }
        }

        const phashHex = await this.computePerceptualHash64(chosenBuffer);
        const sha256 = this.computeSha256Hex(chosenBuffer);
        const optimizedBytes = chosenBuffer.length;
        const savingsRatio =
            originalBytes > 0
                ? Math.max(0, Number(((originalBytes - optimizedBytes) / originalBytes).toFixed(4)))
                : 0;
        const savingsPct = Number((savingsRatio * 100).toFixed(1));

        return {
            buffer: chosenBuffer,
            sha256,
            rawInputSha256,
            phashHex,
            mimeType: chosenMime,
            extension: chosenExt,
            profile: 'IMAGE_CAD_SHARP',
            originalBytes,
            optimizedBytes,
            savingsRatio,
            savingsPct,
            width: chosenWidth,
            height: chosenHeight,
        };
    }

    /**
     * Genera un candidato AVIF (`4:2:0`, `effort: 2`, `quality: 52`) para uso EXCLUSIVO
     * en worker background asíncrono (NUNCA en ruta HTTP síncrona de upload).
     */
    public static async digestAvifAsyncCandidate(
        inputBuffer: Buffer,
        maxDim: number = 1600
    ): Promise<DigestedBinaryOutput> {
        const rawInputSha256 = this.computeSha256Hex(inputBuffer);
        const originalBytes = inputBuffer.length;
        const safeMaxDim = Math.max(64, Math.min(4096, Math.floor(maxDim || 1600)));

        const { data: avifBuffer, info } = await sharp(inputBuffer, { failOn: 'none' })
            .rotate()
            .resize({
                width: safeMaxDim,
                height: safeMaxDim,
                fit: 'inside',
                withoutEnlargement: true,
            })
            .avif({
                quality: 52,
                effort: 2,
                chromaSubsampling: '4:2:0',
            })
            .toBuffer({ resolveWithObject: true });

        const phashHex = await this.computePerceptualHash64(avifBuffer);
        const sha256 = this.computeSha256Hex(avifBuffer);
        const optimizedBytes = avifBuffer.length;
        const savingsRatio =
            originalBytes > 0
                ? Math.max(0, Number(((originalBytes - optimizedBytes) / originalBytes).toFixed(4)))
                : 0;
        const savingsPct = Number((savingsRatio * 100).toFixed(1));

        return {
            buffer: avifBuffer,
            sha256,
            rawInputSha256,
            phashHex,
            mimeType: 'image/avif',
            extension: 'avif',
            profile: 'IMAGE_FIELD_EVIDENCE',
            originalBytes,
            optimizedBytes,
            savingsRatio,
            savingsPct,
            width: info.width,
            height: info.height,
        };
    }

    public static async digestImageVariant(
        inputBuffer: Buffer,
        variant: MediaImageVariant,
        options?: { isCad?: boolean; quality?: number }
    ): Promise<DigestedBinaryOutput> {
        const spec = VARIANT_SPECS[variant] || VARIANT_SPECS.full;
        if (spec.isCad || (options?.isCad && (variant === 'full' || variant === 'hd_cad'))) {
            return this.digestCadSharp(inputBuffer, { maxDim: spec.maxDim });
        }

        const rawInputSha256 = this.computeSha256Hex(inputBuffer);
        const originalBytes = inputBuffer.length;
        const maxDim = spec.maxDim;
        const quality =
            typeof options?.quality === 'number' && Number.isFinite(options.quality)
                ? Math.max(10, Math.min(100, Math.floor(options.quality)))
                : spec.quality;
        const profile: ExtendedMediaDigestionProfile = spec.profile;

        const { data: webpBuffer, info } = await sharp(inputBuffer, { failOn: 'none' })
            .rotate()
            .resize({
                width: maxDim,
                height: maxDim,
                fit: 'inside',
                withoutEnlargement: true,
            })
            .webp({ quality, effort: 4 })
            .toBuffer({ resolveWithObject: true });

        const phashHex = await this.computePerceptualHash64(webpBuffer);
        const sha256 = this.computeSha256Hex(webpBuffer);
        const optimizedBytes = webpBuffer.length;
        const savingsRatio =
            originalBytes > 0
                ? Math.max(0, Number(((originalBytes - optimizedBytes) / originalBytes).toFixed(4)))
                : 0;
        const savingsPct = Number((savingsRatio * 100).toFixed(1));

        return {
            buffer: webpBuffer,
            sha256,
            rawInputSha256,
            phashHex,
            mimeType: 'image/webp',
            extension: 'webp',
            profile,
            originalBytes,
            optimizedBytes,
            savingsRatio,
            savingsPct,
            width: info.width,
            height: info.height,
        };
    }

    /**
     * Sanitiza y minifica gráficos vectoriales `.svg` con `svgo` (0 scripts, 0 XSS, viewBox garantizado)
     */
    public static async digestSvg(svgInput: Buffer | string): Promise<DigestedBinaryOutput> {
        const rawStr = Buffer.isBuffer(svgInput) ? svgInput.toString('utf8') : String(svgInput);
        const rawInputSha256 = this.computeSha256Hex(
            Buffer.isBuffer(svgInput) ? svgInput : Buffer.from(rawStr, 'utf8')
        );
        const originalBytes = Buffer.byteLength(rawStr, 'utf8');

        // Purga defensiva anti-XSS antes de optimización AST
        let sanitized = rawStr
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
            .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
            .replace(/javascript\s*:/gi, '');

        try {
            const svgoMod = await importEsm<typeof import('svgo')>('svgo');
            const optimized = svgoMod.optimize(sanitized, {
                multipass: true,
                plugins: ['preset-default', 'removeDimensions', 'removeScripts'],
            });
            if (optimized?.data) {
                sanitized = optimized.data;
            }
        } catch (err: any) {
            console.warn('[MEDIA-DIGESTOR] Fallback de sanitización SVG sin AST:', err?.message);
        }

        // Garantizar xmlns para renderizado autónomo en `<img>` y PDFs
        if (!/xmlns\s*=\s*["']http:\/\/www\.w3\.org\/2000\/svg["']/i.test(sanitized)) {
            sanitized = sanitized.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
        }

        const outBuffer = Buffer.from(sanitized.trim(), 'utf8');
        const optimizedBytes = outBuffer.length;
        const sha256 = this.computeSha256Hex(outBuffer);
        const savingsRatio =
            originalBytes > 0 ? Math.max(0, Number(((originalBytes - optimizedBytes) / originalBytes).toFixed(4))) : 0;
        const savingsPct = Number((savingsRatio * 100).toFixed(1));

        return {
            buffer: outBuffer,
            sha256,
            rawInputSha256,
            mimeType: 'image/svg+xml',
            extension: 'svg',
            profile: 'VECTOR_SVG_CLEAN',
            originalBytes,
            optimizedBytes,
            savingsRatio,
            savingsPct,
        };
    }

    /**
     * Digestor XML DTE SII (`XML_DTE_DOCUMENT`):
     * Preserva intactos los bytes internos de `<TED>` y `<Signature>` (RSA-SHA1 / XMLDSig SII),
     * normalizando únicamente BOM UTF-8 y espacios/saltos de línea externos seguros a nivel de bytes.
     */
    public static async digestXmlDte(xmlInput: Buffer | string): Promise<DigestedBinaryOutput> {
        const rawBuffer = Buffer.isBuffer(xmlInput) ? xmlInput : Buffer.from(String(xmlInput || ''), 'utf8');
        const rawInputSha256 = this.computeSha256Hex(rawBuffer);
        const originalBytes = rawBuffer.length;

        let start = 0;
        let end = rawBuffer.length;

        // Remover BOM UTF-8 (EF BB BF) si existe al inicio del archivo
        if (
            end - start >= 3 &&
            rawBuffer[start] === 0xef &&
            rawBuffer[start + 1] === 0xbb &&
            rawBuffer[start + 2] === 0xbf
        ) {
            start += 3;
        }

        const isAsciiWhitespace = (b: number): boolean =>
            b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

        while (start < end && isAsciiWhitespace(rawBuffer[start])) {
            start += 1;
        }
        while (end > start && isAsciiWhitespace(rawBuffer[end - 1])) {
            end -= 1;
        }

        const outBuffer = Buffer.from(rawBuffer.subarray(start, end));
        if (outBuffer.length < 3 || outBuffer[0] !== 0x3c || outBuffer[outBuffer.length - 1] !== 0x3e) {
            const err = new Error(
                'INVALID_XML_DTE_DOCUMENT: Contenido XML DTE vacío o sin estructura XML válida.'
            ) as Error & { code?: string };
            err.code = 'INVALID_XML_DTE_DOCUMENT';
            throw err;
        }

        const optimizedBytes = outBuffer.length;
        const sha256 = this.computeSha256Hex(outBuffer);
        const savingsRatio =
            originalBytes > 0
                ? Math.max(0, Number(((originalBytes - optimizedBytes) / originalBytes).toFixed(4)))
                : 0;
        const savingsPct = Number((savingsRatio * 100).toFixed(1));

        return {
            buffer: outBuffer,
            sha256,
            rawInputSha256,
            mimeType: 'application/xml',
            extension: 'xml',
            profile: 'XML_DTE_DOCUMENT',
            originalBytes,
            optimizedBytes,
            savingsRatio,
            savingsPct,
        };
    }

    /**
     * Optimiza imágenes fotográficas, esquemas técnicos o recortes ISO hacia WebP limpio sin EXIF
     * (`IMAGE_CAD_SHARP` delega a `digestCadSharp` con nearLossless + opción PNG-8 paletizado).
     */
    public static async digestImage(
        inputBuffer: Buffer,
        profile:
            | 'IMAGE_CAD_SHARP'
            | 'IMAGE_TECHNICAL_HD'
            | 'IMAGE_FIELD_EVIDENCE'
            | 'IMAGE_THUMBNAIL'
            | 'IMAGE_ISO_SYMBOL' = 'IMAGE_FIELD_EVIDENCE',
        options?: { maxDim?: number }
    ): Promise<DigestedBinaryOutput> {
        if (profile === 'IMAGE_CAD_SHARP') {
            const cadMaxDim =
                typeof options?.maxDim === 'number' && Number.isFinite(options.maxDim) && options.maxDim > 0
                    ? Math.floor(options.maxDim)
                    : 2400;
            return this.digestCadSharp(inputBuffer, { maxDim: cadMaxDim });
        }

        const rawInputSha256 = this.computeSha256Hex(inputBuffer);
        const originalBytes = inputBuffer.length;
        const spec = IMAGE_PROFILE_SPECS[profile] || IMAGE_PROFILE_SPECS.IMAGE_FIELD_EVIDENCE;
        const resolvedMaxDim =
            typeof options?.maxDim === 'number' && Number.isFinite(options.maxDim) && options.maxDim > 0
                ? Math.max(64, Math.min(4096, Math.floor(options.maxDim)))
                : spec.maxDim;

        let pipeline = sharp(inputBuffer, { failOn: 'none' }).rotate(); // Auto-orienta según EXIF y descarta metadatos EXIF/GPS

        if (spec.autoTrimAlpha) {
            try {
                // Recorte óptico al contenido real eliminando márgenes muertos blancos/transparentes
                const trimmed = await pipeline
                    .ensureAlpha()
                    .trim({ threshold: 14 })
                    .extend({
                        top: 12,
                        bottom: 12,
                        left: 12,
                        right: 12,
                        background: { r: 0, g: 0, b: 0, alpha: 0 },
                    })
                    .toBuffer();
                pipeline = sharp(trimmed);
            } catch {
                pipeline = sharp(inputBuffer, { failOn: 'none' }).rotate();
            }
        }

        const resized = pipeline.resize({
            width: resolvedMaxDim,
            height: resolvedMaxDim,
            fit: 'inside',
            withoutEnlargement: true,
        });

        const { data: webpBuffer, info } = await resized
            .webp({
                quality: spec.quality,
                nearLossless: Boolean(spec.nearLossless),
                smartSubsample: Boolean(spec.smartSubsample),
                effort: spec.effort ?? 4,
            })
            .toBuffer({ resolveWithObject: true });

        const phashHex = await this.computePerceptualHash64(webpBuffer);
        const sha256 = this.computeSha256Hex(webpBuffer);
        const optimizedBytes = webpBuffer.length;
        const savingsRatio =
            originalBytes > 0 ? Math.max(0, Number(((originalBytes - optimizedBytes) / originalBytes).toFixed(4))) : 0;
        const savingsPct = Number((savingsRatio * 100).toFixed(1));

        return {
            buffer: webpBuffer,
            sha256,
            rawInputSha256,
            phashHex,
            mimeType: 'image/webp',
            extension: 'webp',
            profile,
            originalBytes,
            optimizedBytes,
            savingsRatio,
            savingsPct,
            width: info.width,
            height: info.height,
        };
    }

    /**
     * Inspecciona una página PDF con `mupdf.Device` (fallback `toStructuredText('preserve-images')`)
     * para distinguir páginas escaneadas reales (imagen raster de fondo cubriendo `>= 65%` del área)
     * vs planos CAD vectoriales puros (predominio de caminos vectoriales sin raster full-page).
     * Libera determinísticamente todo objeto WASM en bloques `finally`.
     */
    private static inspectPdfPageRasterVsVector(mupdf: any, muPage: any): PdfPageRasterVectorAnalysis {
        const bounds = muPage.getBounds?.();
        const px0 = Array.isArray(bounds) ? Number(bounds[0] || 0) : 0;
        const py0 = Array.isArray(bounds) ? Number(bounds[1] || 0) : 0;
        const px1 = Array.isArray(bounds) ? Number(bounds[2] || 0) : 0;
        const py1 = Array.isArray(bounds) ? Number(bounds[3] || 0) : 0;
        const minX = Math.min(px0, px1);
        const maxX = Math.max(px0, px1);
        const minY = Math.min(py0, py1);
        const maxY = Math.max(py0, py1);
        const pageW = Math.max(1, maxX - minX);
        const pageH = Math.max(1, maxY - minY);
        const pageAreaPt2 = pageW * pageH;

        const GRID_N = 25;
        const coverageGrid = new Uint8Array(GRID_N * GRID_N);
        let significantRasterCount = 0;
        let maxSingleRasterAreaRatio = 0;
        let vectorPathOps = 0;
        let deviceRan = false;

        const recordRasterBox = (
            rawX0: number,
            rawY0: number,
            rawX1: number,
            rawY1: number,
            pixelW: number,
            pixelH: number
        ) => {
            // Descartar fondos sólidos 1x1 / micro-patrones (< 32x32 px) estirados detrás de CAD vectorial
            if ((pixelW > 0 || pixelH > 0) && pixelW * pixelH < 1024) {
                return;
            }
            const x0 = Math.max(minX, Math.min(maxX, Math.min(rawX0, rawX1)));
            const x1 = Math.max(minX, Math.min(maxX, Math.max(rawX0, rawX1)));
            const y0 = Math.max(minY, Math.min(maxY, Math.min(rawY0, rawY1)));
            const y1 = Math.max(minY, Math.min(maxY, Math.max(rawY0, rawY1)));
            const visW = Math.max(0, x1 - x0);
            const visH = Math.max(0, y1 - y0);
            if (visW <= 0 || visH <= 0) return;

            significantRasterCount += 1;
            const singleRatio = (visW * visH) / pageAreaPt2;
            if (singleRatio > maxSingleRasterAreaRatio) {
                maxSingleRasterAreaRatio = singleRatio;
            }

            const colStart = Math.max(0, Math.min(GRID_N - 1, Math.floor(((x0 - minX) / pageW) * GRID_N)));
            const colEnd = Math.max(0, Math.min(GRID_N, Math.ceil(((x1 - minX) / pageW) * GRID_N)));
            const rowStart = Math.max(0, Math.min(GRID_N - 1, Math.floor(((y0 - minY) / pageH) * GRID_N)));
            const rowEnd = Math.max(0, Math.min(GRID_N, Math.ceil(((y1 - minY) / pageH) * GRID_N)));
            for (let r = rowStart; r < rowEnd; r++) {
                const cy = minY + ((r + 0.5) / GRID_N) * pageH;
                if (cy < y0 || cy > y1) continue;
                const rowOff = r * GRID_N;
                for (let c = colStart; c < colEnd; c++) {
                    const cx = minX + ((c + 0.5) / GRID_N) * pageW;
                    if (cx >= x0 && cx <= x1) {
                        coverageGrid[rowOff + c] = 1;
                    }
                }
            }
        };

        const recordImageFromCtm = (image: any, ctm: any) => {
            if (!Array.isArray(ctm) || ctm.length < 6) return;
            const pixelW = Math.round(Number(image?.getWidth?.() || 0));
            const pixelH = Math.round(Number(image?.getHeight?.() || 0));
            const a = Number(ctm[0] || 0);
            const b = Number(ctm[1] || 0);
            const c = Number(ctm[2] || 0);
            const d = Number(ctm[3] || 0);
            const e = Number(ctm[4] || 0);
            const f = Number(ctm[5] || 0);
            const xMin = Math.min(e, a + e, c + e, a + c + e);
            const xMax = Math.max(e, a + e, c + e, a + c + e);
            const yMin = Math.min(f, b + f, d + f, b + d + f);
            const yMax = Math.max(f, b + f, d + f, b + d + f);
            recordRasterBox(xMin, yMin, xMax, yMax, pixelW, pixelH);
        };

        if (typeof mupdf.Device === 'function' && typeof muPage.run === 'function') {
            let device: any = null;
            try {
                device = new mupdf.Device({
                    fillPath(path: any, _evenOdd: boolean, _ctm: any, colorspace: any) {
                        vectorPathOps += 1;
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
                        vectorPathOps += 1;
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
                        try {
                            recordImageFromCtm(image, ctm);
                        } finally {
                            try {
                                image?.destroy?.();
                            } catch {
                                // noop
                            }
                        }
                    },
                    fillImageMask(image: any, ctm: any, colorspace: any) {
                        try {
                            recordImageFromCtm(image, ctm);
                        } finally {
                            try {
                                image?.destroy?.();
                            } catch {
                                // noop
                            }
                            try {
                                colorspace?.destroy?.();
                            } catch {
                                // noop
                            }
                        }
                    },
                });
                muPage.run(device, mupdf.Matrix.identity);
                deviceRan = true;
            } catch {
                deviceRan = false;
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

        // Fallback seguro si `mupdf.Device` no corrió: inspeccionar bloques de imagen vía `toStructuredText`
        if (!deviceRan) {
            let stextImg: any = null;
            try {
                stextImg = muPage.toStructuredText?.('preserve-images');
                if (typeof stextImg?.walk === 'function') {
                    stextImg.walk({
                        onImageBlock(bbox: number[], _transform: any, image: any) {
                            try {
                                if (!Array.isArray(bbox) || bbox.length < 4) return;
                                const pixelW = Math.round(Number(image?.getWidth?.() || 0));
                                const pixelH = Math.round(Number(image?.getHeight?.() || 0));
                                recordRasterBox(
                                    Number(bbox[0] || 0),
                                    Number(bbox[1] || 0),
                                    Number(bbox[2] || 0),
                                    Number(bbox[3] || 0),
                                    pixelW,
                                    pixelH
                                );
                            } finally {
                                try {
                                    image?.destroy?.();
                                } catch {
                                    // noop
                                }
                            }
                        },
                        onVector() {
                            vectorPathOps += 1;
                        },
                    });
                }
            } catch {
                // Fail-safe: si no se puede verificar raster, jamás rasterizar
            } finally {
                try {
                    stextImg?.destroy?.();
                } catch {
                    // noop
                }
            }
        }

        let coveredCells = 0;
        for (let i = 0; i < coverageGrid.length; i++) {
            coveredCells += coverageGrid[i];
        }
        const unionCoverageRatio = coveredCells / (GRID_N * GRID_N);
        const rasterCoverageRatio = Math.min(1, Math.max(maxSingleRasterAreaRatio, unionCoverageRatio));
        const isRealScannedRaster =
            significantRasterCount > 0 && rasterCoverageRatio >= PDF_RASTER_SCAN_MIN_AREA_RATIO;

        return {
            pageAreaPt2,
            rasterCoverageRatio: Number(rasterCoverageRatio.toFixed(4)),
            maxSingleRasterAreaRatio: Number(Math.min(1, maxSingleRasterAreaRatio).toFixed(4)),
            significantRasterCount,
            vectorPathOps,
            isRealScannedRaster,
        };
    }

    /**
     * Digestor Híbrido de PDFs (`PDF_HYBRID_OEM` y `PDF_LEGAL_MINING`):
     * - Fase 1: Compresión sin pérdida estructural con `pdf-lib` (`useObjectStreams: true`) + purga fail-closed de metadatos privados/XMP.
     * - Fase 2: Analiza página por página en lotes acotados (`mupdf` WASM sin tope duro de 450 págs):
     *   descuenta pies/encabezados institucionales repetidos (`>= 3` págs o `>= 40%`), protege 100% los planos CAD
     *   vectoriales puros (sin raster de fondo `>= 65%` del área) y re-muestrea exclusivamente páginas escaneadas
     *   raster reales (`< 160` chars netos + cobertura raster `>= 65%`) a `160 DPI` (`PDF_HYBRID_OEM`) o `180 DPI` (`PDF_LEGAL_MINING`).
     */
    public static async digestPdf(
        pdfBuffer: Buffer,
        options: {
            enableSelectiveRaster?: boolean;
            targetScannedDpi?: number;
            profile?: 'PDF_HYBRID_OEM' | 'PDF_LEGAL_MINING';
        } = {}
    ): Promise<DigestedBinaryOutput> {
        const rawInputSha256 = this.computeSha256Hex(pdfBuffer);
        const originalBytes = pdfBuffer.length;
        const resolvedProfile: 'PDF_HYBRID_OEM' | 'PDF_LEGAL_MINING' =
            options.profile === 'PDF_LEGAL_MINING' ? 'PDF_LEGAL_MINING' : 'PDF_HYBRID_OEM';
        const isLegalMining = resolvedProfile === 'PDF_LEGAL_MINING';
        const enableSelectiveRaster = options.enableSelectiveRaster ?? true;
        const targetDpi = options.targetScannedDpi || (isLegalMining ? 180 : 160);

        let srcDoc: PDFDocument;
        try {
            srcDoc = await PDFDocument.load(pdfBuffer, {
                ignoreEncryption: false,
                updateMetadata: false,
            });
        } catch (err: any) {
            if (/encrypt/i.test(String(err?.message || ''))) {
                try {
                    const decryptedBuffer = await withMupdfSemaphore(async () => {
                        const mupdfMod = await importEsm<any>('mupdf');
                        const mupdf = mupdfMod.default || mupdfMod;
                        let muDoc: any = null;
                        let muOut: any = null;
                        try {
                            muDoc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf');
                            if (muDoc.needsPassword?.()) {
                                muDoc.authenticatePassword?.('');
                            }
                            if (muDoc.needsPassword?.() || !muDoc.isPDF?.()) {
                                throw new Error(
                                    'El PDF exige contraseña de apertura de usuario y no puede sanitizarse.'
                                );
                            }
                            const muPdf = muDoc.asPDF();
                            muOut = muPdf.saveToBuffer('encrypt=none,garbage=4,compress,clean');
                            return Buffer.from(muOut.asUint8Array());
                        } finally {
                            try {
                                muOut?.destroy?.();
                            } catch {
                                // ignore
                            }
                            try {
                                muDoc?.destroy?.();
                            } catch {
                                // ignore
                            }
                        }
                    });
                    srcDoc = await PDFDocument.load(decryptedBuffer, {
                        ignoreEncryption: false,
                        updateMetadata: false,
                    });
                } catch (decryptErr: any) {
                    const failErr = new Error(
                        `PDF_SANITIZATION_FAILED: No fue posible descifrar ni purgar metadatos XMP/Autor/Productor del PDF (${decryptErr?.message || err?.message || 'archivo cifrado con clave de apertura'}).`
                    ) as Error & { code?: string };
                    failErr.code = 'PDF_SANITIZATION_FAILED';
                    throw failErr;
                }
            } else {
                const failErr = new Error(
                    `PDF_SANITIZATION_FAILED: No fue posible parsear ni purgar metadatos XMP/Autor/Productor del PDF (${err?.message || 'archivo corrupto o cifrado'}).`
                ) as Error & { code?: string };
                failErr.code = 'PDF_SANITIZATION_FAILED';
                throw failErr;
            }
        }

        let pageCount = 0;
        let bestBuffer: Buffer;
        try {
            // Purgar metadatos privados de autoría, XMP y productor + fijar fechas epoch 0 deterministas (Ley N° 21.719)
            this.applyDeterministicPdfMetadata(srcDoc, isLegalMining);

            pageCount = srcDoc.getPageCount();
            const phase1Bytes = await srcDoc.save({
                useObjectStreams: true,
                addDefaultPage: false,
                objectsPerTick: 100,
            });
            // Jamás revertir al buffer crudo sin purgar aunque phase1 tenga leves bytes extra
            bestBuffer = Buffer.from(phase1Bytes.buffer, phase1Bytes.byteOffset, phase1Bytes.byteLength);
        } catch (err: any) {
            const failErr = new Error(
                `PDF_SANITIZATION_FAILED: Fallo al purgar metadatos XMP/Autor/Productor y re-serializar PDF (${err?.message || 'error interno pdf-lib'}).`
            ) as Error & { code?: string };
            failErr.code = 'PDF_SANITIZATION_FAILED';
            throw failErr;
        }

        let resampledPages = 0;
        let preservedVectorPages = pageCount;

        const avgBytesPerPage = bestBuffer.length / Math.max(1, pageCount);
        // Sin tope duro silencioso `pageCount <= 450`: procesa en lotes paginados acotados liberando memoria WASM
        const shouldInspectForHeavyScans = isLegalMining
            ? enableSelectiveRaster &&
              ((bestBuffer.length > 200_000 && avgBytesPerPage > 120_000) || bestBuffer.length > 4_000_000)
            : enableSelectiveRaster &&
              ((bestBuffer.length > 900_000 && avgBytesPerPage > 260_000) || bestBuffer.length > 10_000_000);

        if (shouldInspectForHeavyScans && pageCount > 0) {
            try {
                await withMupdfSemaphore(async () => {
                    const mupdfMod = await importEsm<any>('mupdf');
                    const mupdf = mupdfMod.default || mupdfMod;
                    const batchSize = PDF_PHASE2_PAGE_BATCH_SIZE;
                    const usePaginatedDocRecycle = pageCount > batchSize;
                    const cacheRawTexts = pageCount <= 450;
                    const cachedPageTexts: string[] = cacheRawTexts ? new Array(pageCount) : [];
                    const linePageCounts = new Map<string, number>();

                    const extractMuPageText = (muPage: any): string => {
                        let stext: any = null;
                        try {
                            stext = muPage.toStructuredText('preserve-whitespace');
                            return String(stext?.asText?.() || '');
                        } catch {
                            return '';
                        } finally {
                            try {
                                stext?.destroy?.();
                            } catch {
                                // noop
                            }
                        }
                    };

                    let sharedMuDoc: any = null;
                    try {
                        if (!usePaginatedDocRecycle) {
                            sharedMuDoc = mupdf.Document.openDocument(bestBuffer, 'application/pdf');
                        }

                        // Pasada 1: conteo de líneas institucionales repetidas en lotes acotados (liberando `muPage` por hoja)
                        for (let batchStart = 0; batchStart < pageCount; batchStart += batchSize) {
                            const batchEnd = Math.min(pageCount, batchStart + batchSize);
                            let muDoc: any = sharedMuDoc;
                            try {
                                if (usePaginatedDocRecycle) {
                                    muDoc = mupdf.Document.openDocument(bestBuffer, 'application/pdf');
                                }
                                for (let i = batchStart; i < batchEnd; i++) {
                                    let muPage: any = null;
                                    try {
                                        muPage = muDoc.loadPage(i);
                                        const rawText = extractMuPageText(muPage);
                                        if (cacheRawTexts) {
                                            cachedPageTexts[i] = rawText;
                                        }
                                        const seenOnPage = new Set<string>();
                                        for (const rawLine of rawText.split(/\r?\n/)) {
                                            const norm = normalizePdfInstitutionalLine(rawLine);
                                            if (!norm || seenOnPage.has(norm)) continue;
                                            seenOnPage.add(norm);
                                            linePageCounts.set(norm, (linePageCounts.get(norm) || 0) + 1);
                                        }
                                    } finally {
                                        try {
                                            muPage?.destroy?.();
                                        } catch {
                                            // noop
                                        }
                                    }
                                }
                            } finally {
                                if (usePaginatedDocRecycle) {
                                    try {
                                        muDoc?.destroy?.();
                                    } catch {
                                        // noop
                                    }
                                }
                            }
                        }

                        const repeatedLines = collectRepeatedInstitutionalLines(linePageCounts, pageCount);

                        // Pasada 2: rasterización selectiva EXCLUSIVA de páginas escaneadas reales
                        // (texto neto < 160 chars tras descontar pies institucionales + imagen raster de fondo >= 65% del área).
                        // Planos CAD vectoriales puros y texto nativo se copian 100% lossless sin rasterizar.
                        const scale = targetDpi / 72;
                        const scaleMatrix = mupdf.Matrix.scale(scale, scale);

                        let hybridDoc: PDFDocument | null = null;
                        let nextUnwrittenPage = 0;
                        let candidateResampled = 0;

                        const flushPreservedPagesRange = async (
                            targetDoc: PDFDocument,
                            fromInclusive: number,
                            toExclusive: number
                        ) => {
                            for (let startIdx = fromInclusive; startIdx < toExclusive; startIdx += batchSize) {
                                const endIdx = Math.min(toExclusive, startIdx + batchSize);
                                const indices: number[] = [];
                                for (let idx = startIdx; idx < endIdx; idx++) {
                                    indices.push(idx);
                                }
                                if (indices.length > 0) {
                                    const copied = await targetDoc.copyPages(srcDoc, indices);
                                    for (const cp of copied) {
                                        targetDoc.addPage(cp);
                                    }
                                }
                            }
                        };

                        for (let batchStart = 0; batchStart < pageCount; batchStart += batchSize) {
                            const batchEnd = Math.min(pageCount, batchStart + batchSize);
                            let muDoc: any = sharedMuDoc;
                            try {
                                if (usePaginatedDocRecycle) {
                                    muDoc = mupdf.Document.openDocument(bestBuffer, 'application/pdf');
                                }
                                for (let i = batchStart; i < batchEnd; i++) {
                                    let muPage: any = null;
                                    let pixmap: any = null;
                                    try {
                                        muPage = muDoc.loadPage(i);
                                        const rawText = cacheRawTexts
                                            ? cachedPageTexts[i] || ''
                                            : extractMuPageText(muPage);
                                        const netTextLen = computeNetPdfPageTextLength(rawText, repeatedLines);

                                        if (netTextLen < PDF_SCANNED_TEXT_THRESHOLD_CHARS) {
                                            const rasterCheck = this.inspectPdfPageRasterVsVector(mupdf, muPage);
                                            if (rasterCheck.isRealScannedRaster) {
                                                const bounds = muPage.getBounds(); // [x0, y0, x1, y1] en puntos PDF (72 DPI)
                                                const pageWidthPt = Math.max(72, Math.abs(bounds[2] - bounds[0]));
                                                const pageHeightPt = Math.max(72, Math.abs(bounds[3] - bounds[1]));

                                                pixmap = muPage.toPixmap(
                                                    scaleMatrix,
                                                    mupdf.ColorSpace.DeviceRGB,
                                                    false,
                                                    true
                                                );
                                                const pngBytes = Buffer.from(pixmap.asPNG());
                                                try {
                                                    pixmap.destroy?.();
                                                } catch {
                                                    // noop
                                                }
                                                pixmap = null;
                                                try {
                                                    muPage.destroy?.();
                                                } catch {
                                                    // noop
                                                }
                                                muPage = null;

                                                const jpegBytes = await sharp(pngBytes)
                                                    .jpeg({
                                                        quality: isLegalMining ? 80 : 78,
                                                        mozjpeg: true,
                                                        progressive: true,
                                                    })
                                                    .toBuffer();

                                                if (!hybridDoc) {
                                                    hybridDoc = await PDFDocument.create();
                                                    this.applyDeterministicPdfMetadata(hybridDoc, isLegalMining);
                                                }
                                                if (nextUnwrittenPage < i) {
                                                    await flushPreservedPagesRange(hybridDoc, nextUnwrittenPage, i);
                                                }

                                                const embeddedJpg = await hybridDoc.embedJpg(jpegBytes);
                                                const newPage = hybridDoc.addPage([pageWidthPt, pageHeightPt]);
                                                newPage.drawImage(embeddedJpg, {
                                                    x: 0,
                                                    y: 0,
                                                    width: pageWidthPt,
                                                    height: pageHeightPt,
                                                });
                                                nextUnwrittenPage = i + 1;
                                                candidateResampled += 1;
                                            }
                                        }
                                    } finally {
                                        try {
                                            pixmap?.destroy?.();
                                        } catch {
                                            // noop
                                        }
                                        try {
                                            muPage?.destroy?.();
                                        } catch {
                                            // noop
                                        }
                                    }
                                }
                            } finally {
                                if (usePaginatedDocRecycle) {
                                    try {
                                        muDoc?.destroy?.();
                                    } catch {
                                        // noop
                                    }
                                }
                            }
                        }

                        if (candidateResampled > 0 && hybridDoc) {
                            if (nextUnwrittenPage < pageCount) {
                                await flushPreservedPagesRange(hybridDoc, nextUnwrittenPage, pageCount);
                            }
                            hybridDoc.setCreationDate(new Date(0));
                            hybridDoc.setModificationDate(new Date(0));
                            const phase2Uint8 = await hybridDoc.save({
                                useObjectStreams: true,
                                addDefaultPage: false,
                                objectsPerTick: 100,
                            });
                            const phase2Buffer = Buffer.from(
                                phase2Uint8.buffer,
                                phase2Uint8.byteOffset,
                                phase2Uint8.byteLength
                            );
                            if (phase2Buffer.length < bestBuffer.length * 0.94) {
                                bestBuffer = phase2Buffer;
                                resampledPages = candidateResampled;
                                preservedVectorPages = Math.max(0, pageCount - candidateResampled);
                            }
                        }
                    } finally {
                        try {
                            sharedMuDoc?.destroy?.();
                        } catch {
                            // noop
                        }
                    }
                });
            } catch (err: any) {
                console.warn('[MEDIA-DIGESTOR] Fase 2 selectiva PDF omitida, conservando Fase 1 lossless:', err?.message);
            }
        }

        const optimizedBytes = bestBuffer.length;
        const sha256 = this.computeSha256Hex(bestBuffer);
        const savingsRatio =
            originalBytes > 0 ? Math.max(0, Number(((originalBytes - optimizedBytes) / originalBytes).toFixed(4))) : 0;
        const savingsPct = Number((savingsRatio * 100).toFixed(1));

        return {
            buffer: bestBuffer,
            sha256,
            rawInputSha256,
            mimeType: 'application/pdf',
            extension: 'pdf',
            profile: resolvedProfile,
            originalBytes,
            optimizedBytes,
            savingsRatio,
            savingsPct,
            pageCount,
            resampledPages,
            preservedVectorPages,
        };
    }

    /**
     * Punto de entrada polimórfico universal por tipo MIME / nombre de archivo
     */
    public static async digestAny(
        inputBuffer: Buffer,
        mimeType: string,
        requestedProfile?: ExtendedMediaDigestionProfile,
        options?: { enableSelectiveRaster?: boolean; variant?: MediaImageVariant; maxDim?: number }
    ): Promise<DigestedBinaryOutput> {
        const lowerMime = (mimeType || '').toLowerCase();

        if (requestedProfile === 'MESH_3D_GLB' || lowerMime.includes('gltf-binary')) {
            const isValidGlb =
                Buffer.isBuffer(inputBuffer) &&
                inputBuffer.length >= 12 &&
                inputBuffer.readUInt32LE(0) === 0x46546c67 &&
                inputBuffer.readUInt32LE(4) === 2;
            if (!isValidGlb) {
                throw new Error(
                    'Binario MESH_3D_GLB invalido: cabecera magic glTF 2.0 (0x46546c67 v2) ausente o corrupta.'
                );
            }
            const glbSha256 = this.computeSha256Hex(inputBuffer);
            return {
                buffer: inputBuffer,
                sha256: glbSha256,
                rawInputSha256: glbSha256,
                mimeType: 'model/gltf-binary',
                extension: 'glb',
                profile: 'MESH_3D_GLB',
                originalBytes: inputBuffer.length,
                optimizedBytes: inputBuffer.length,
                savingsRatio: 0,
                savingsPct: 0,
            };
        }

        if (requestedProfile === 'SPATIAL_SESSION_BUNDLE') {
            if (!Buffer.isBuffer(inputBuffer) || inputBuffer.length === 0) {
                throw new Error(
                    'Binario SPATIAL_SESSION_BUNDLE invalido: payload vacio.'
                );
            }
            const ext = lowerMime.includes('gzip')
                ? 'gz'
                : lowerMime.includes('json')
                ? 'json'
                : 'bin';
            const bundleSha256 = this.computeSha256Hex(inputBuffer);
            return {
                buffer: inputBuffer,
                sha256: bundleSha256,
                rawInputSha256: bundleSha256,
                mimeType: lowerMime || 'application/json',
                extension: ext,
                profile: 'SPATIAL_SESSION_BUNDLE',
                originalBytes: inputBuffer.length,
                optimizedBytes: inputBuffer.length,
                savingsRatio: 0,
                savingsPct: 0,
            };
        }

        if (lowerMime.includes('svg') || requestedProfile === 'VECTOR_SVG_CLEAN') {
            return this.digestSvg(inputBuffer);
        }

        if (requestedProfile === 'PDF_LEGAL_MINING') {
            return this.digestPdf(inputBuffer, {
                enableSelectiveRaster: options?.enableSelectiveRaster ?? true,
                targetScannedDpi: 180,
                profile: 'PDF_LEGAL_MINING',
            });
        }

        if (lowerMime.includes('pdf') || requestedProfile === 'PDF_HYBRID_OEM') {
            return this.digestPdf(inputBuffer, {
                enableSelectiveRaster: options?.enableSelectiveRaster ?? true,
                profile: 'PDF_HYBRID_OEM',
            });
        }

        if (
            requestedProfile === 'XML_DTE_DOCUMENT' ||
            lowerMime === 'application/xml' ||
            lowerMime === 'text/xml' ||
            lowerMime.includes('xml')
        ) {
            return this.digestXmlDte(inputBuffer);
        }

        if (lowerMime.startsWith('image/')) {
            const imgProfile =
                requestedProfile === 'IMAGE_CAD_SHARP' ||
                requestedProfile === 'IMAGE_TECHNICAL_HD' ||
                requestedProfile === 'IMAGE_FIELD_EVIDENCE' ||
                requestedProfile === 'IMAGE_THUMBNAIL' ||
                requestedProfile === 'IMAGE_ISO_SYMBOL'
                    ? requestedProfile
                    : 'IMAGE_FIELD_EVIDENCE';
            if (imgProfile === 'IMAGE_CAD_SHARP') {
                const resolvedCadMaxDim =
                    typeof options?.maxDim === 'number' &&
                    Number.isFinite(options.maxDim) &&
                    options.maxDim > 0
                        ? Math.floor(options.maxDim)
                        : options?.variant && VARIANT_SPECS[options.variant]
                        ? VARIANT_SPECS[options.variant].maxDim
                        : 2400;
                return this.digestCadSharp(inputBuffer, { maxDim: resolvedCadMaxDim });
            }
            return this.digestImage(inputBuffer, imgProfile, { maxDim: options?.maxDim });
        }

        // Video pre-digerido desde el cliente WebCodecs u otro binario optimizado: sellar SHA-256 sin inflación
        const sha256 = this.computeSha256Hex(inputBuffer);
        const ext = lowerMime.includes('mp4')
            ? 'mp4'
            : lowerMime.includes('webm')
            ? 'webm'
            : 'bin';

        return {
            buffer: inputBuffer,
            sha256,
            rawInputSha256: sha256,
            mimeType: lowerMime || 'application/octet-stream',
            extension: ext,
            profile: requestedProfile || 'VIDEO_FIELD_COMPACT',
            originalBytes: inputBuffer.length,
            optimizedBytes: inputBuffer.length,
            savingsRatio: 0,
            savingsPct: 0,
        };
    }
}
