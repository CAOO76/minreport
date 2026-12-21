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
            | 'IMAGE_ISO_SYMBOL' = 'IMAGE_FIELD_EVIDENCE'
    ): Promise<DigestedBinaryOutput> {
        if (profile === 'IMAGE_CAD_SHARP') {
            return this.digestCadSharp(inputBuffer, { maxDim: 2400 });
        }

        const rawInputSha256 = this.computeSha256Hex(inputBuffer);
        const originalBytes = inputBuffer.length;
        const spec = IMAGE_PROFILE_SPECS[profile] || IMAGE_PROFILE_SPECS.IMAGE_FIELD_EVIDENCE;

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
            width: spec.maxDim,
            height: spec.maxDim,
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
     * Digestor Híbrido de PDFs (`PDF_HYBRID_OEM` y `PDF_LEGAL_MINING`):
     * - Fase 1: Compresión sin pérdida estructural con `pdf-lib` (`useObjectStreams: true`) + purga fail-closed de metadatos privados/XMP.
     * - Fase 2: Analiza página por página con `mupdf` WASM: conserva 100% intactas las páginas vectoriales/textuales (`>= 160` chars)
     *   y re-muestrea exclusivamente páginas escaneadas pesadas (`< 160` chars) a `160 DPI` (`PDF_HYBRID_OEM`) o `180 DPI` (`PDF_LEGAL_MINING`).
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
        const shouldInspectForHeavyScans = isLegalMining
            ? enableSelectiveRaster && bestBuffer.length > 200_000 && avgBytesPerPage > 120_000 && pageCount <= 450
            : enableSelectiveRaster && bestBuffer.length > 900_000 && avgBytesPerPage > 260_000 && pageCount <= 450;

        if (shouldInspectForHeavyScans) {
            try {
                await withMupdfSemaphore(async () => {
                    const mupdfMod = await importEsm<any>('mupdf');
                    const mupdf = mupdfMod.default || mupdfMod;
                    let muDoc: any = null;
                    try {
                        muDoc = mupdf.Document.openDocument(bestBuffer, 'application/pdf');
                        const hybridDoc = await PDFDocument.create();
                        this.applyDeterministicPdfMetadata(hybridDoc, isLegalMining);

                        const scale = targetDpi / 72;
                        const scaleMatrix = mupdf.Matrix.scale(scale, scale);

                        let candidateResampled = 0;
                        let candidatePreserved = 0;

                        for (let i = 0; i < pageCount; i++) {
                            const muPage = muDoc.loadPage(i);
                            let textLen = 0;
                            try {
                                const stext = muPage.toStructuredText('preserve-whitespace');
                                textLen = stext.asText().trim().length;
                                stext.destroy?.();
                            } catch {
                                textLen = 0;
                            }

                            // Solo rasterizamos si la página carece prácticamente de texto vectorial (< 160 chars),
                            // protegiendo 100% texto nativo seleccionable, planos CAD y escrituras digitales.
                            if (textLen < 160) {
                                const bounds = muPage.getBounds(); // [x0, y0, x1, y1] en puntos PDF (72 DPI)
                                const pageWidthPt = Math.max(72, bounds[2] - bounds[0]);
                                const pageHeightPt = Math.max(72, bounds[3] - bounds[1]);

                                const pixmap = muPage.toPixmap(scaleMatrix, mupdf.ColorSpace.DeviceRGB, false, true);
                                const pngBytes = Buffer.from(pixmap.asPNG());
                                pixmap.destroy?.();
                                muPage.destroy?.();

                                const jpegBytes = await sharp(pngBytes)
                                    .jpeg({ quality: isLegalMining ? 80 : 78, mozjpeg: true, progressive: true })
                                    .toBuffer();

                                const embeddedJpg = await hybridDoc.embedJpg(jpegBytes);
                                const newPage = hybridDoc.addPage([pageWidthPt, pageHeightPt]);
                                newPage.drawImage(embeddedJpg, {
                                    x: 0,
                                    y: 0,
                                    width: pageWidthPt,
                                    height: pageHeightPt,
                                });
                                candidateResampled++;
                            } else {
                                muPage.destroy?.();
                                const [copiedPage] = await hybridDoc.copyPages(srcDoc, [i]);
                                hybridDoc.addPage(copiedPage);
                                candidatePreserved++;
                            }
                        }

                        if (candidateResampled > 0) {
                            hybridDoc.setCreationDate(new Date(0));
                            hybridDoc.setModificationDate(new Date(0));
                            const phase2Uint8 = await hybridDoc.save({
                                useObjectStreams: true,
                                addDefaultPage: false,
                            });
                            const phase2Buffer = Buffer.from(
                                phase2Uint8.buffer,
                                phase2Uint8.byteOffset,
                                phase2Uint8.byteLength
                            );
                            if (phase2Buffer.length < bestBuffer.length * 0.94) {
                                bestBuffer = phase2Buffer;
                                resampledPages = candidateResampled;
                                preservedVectorPages = candidatePreserved;
                            }
                        }
                    } finally {
                        try {
                            muDoc?.destroy?.();
                        } catch {}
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
        options?: { enableSelectiveRaster?: boolean }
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
            return this.digestImage(inputBuffer, imgProfile);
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
