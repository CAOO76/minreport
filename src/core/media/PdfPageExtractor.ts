import { importEsm } from '../esm-loader';
import { withMupdfSemaphore } from './MediaDigestorServer';

/**
 * PDF PAGE EXTRACTOR CORE (Desacoplado de `opermaq`)
 *
 * Provee utilidades reutilizables y seguras sobre `mupdf` WASM con semáforo global
 * de concurrencia (`withMupdfSemaphore`) y liberación determinista de memoria lineal WASM
 * (`destroy()` en bloques `finally`).
 *
 * Utilizado por `MiningLegalDocumentExtractorService` (`b2b-core`) y módulos transversales
 * sin acoplar el núcleo B2B a `SegmentedDocumentProcessorService.ts`.
 */

export interface ExtractedPdfPageText {
    pageIndex: number; // 0-based
    pageNumber: number; // 1-based
    text: string;
    charCount: number;
    effectiveBodyChars?: number;
    isVisualFirst?: boolean;
    isScannedCandidate: boolean;
    effectiveBodyText?: string;
}

export interface ComputedPdfPageText extends ExtractedPdfPageText {
    effectiveBodyChars: number;
    isVisualFirst: boolean;
    effectiveBodyText: string;
}

export interface RenderedPdfPagePng {
    pngBuffer: Buffer;
    width: number;
    height: number;
    dpi: number;
    pageIndex: number;
}

export const DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS = 160;
export const DEFAULT_EFFECTIVE_BODY_THRESHOLD_CHARS = 250;
export const DEFAULT_MIN_CLEAN_UNICODE_BODY_CHARS = 40;
export const DEFAULT_LEGAL_SCAN_DPI = 180;

/**
 * Evalúa si el texto efectivo de una página corresponde a Unicode legible limpio
 * (ej. comprobantes TGR, certificados cortos o carátulas limpias con >= 40 chars)
 * o si presenta glifos corruptos / sin mapeo ToUnicode (`U+FFFD`, control, PUA o baja legibilidad).
 */
export function inspectUnicodeBodyQuality(effectiveBodyText: string): {
    normalizedLength: number;
    isGarbled: boolean;
    hasCleanUnicodeBody: boolean;
} {
    const normalized = String(effectiveBodyText || '')
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const normalizedLength = normalized.length;
    if (normalizedLength === 0) {
        return { normalizedLength: 0, isGarbled: false, hasCleanUnicodeBody: false };
    }

    const nonWs = normalized.replace(/\s+/g, '');
    const totalNonWs = nonWs.length;
    if (totalNonWs === 0) {
        return { normalizedLength: 0, isGarbled: false, hasCleanUnicodeBody: false };
    }

    const corruptMatches = nonWs.match(/[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uE000-\uF8FF]/g);
    const corruptCount = corruptMatches ? corruptMatches.length : 0;
    const readableMatches = nonWs.match(/[\p{L}\p{N}.,;:\-–—/()°ºª$%@#&+*=?!'"«»[\]]/gu);
    const readableCount = readableMatches ? readableMatches.length : 0;
    const alnumMatches = nonWs.match(/[\p{L}\p{N}]/gu);
    const alnumCount = alnumMatches ? alnumMatches.length : 0;

    const corruptRatio = corruptCount / totalNonWs;
    const readableRatio = readableCount / totalNonWs;
    const alnumRatio = alnumCount / totalNonWs;

    const isGarbled =
        corruptRatio >= 0.05 ||
        (totalNonWs <= 100 && corruptCount >= 4) ||
        readableRatio < 0.7 ||
        alnumRatio < 0.35;

    const hasCleanUnicodeBody =
        !isGarbled &&
        normalizedLength >= DEFAULT_MIN_CLEAN_UNICODE_BODY_CHARS &&
        alnumCount >= 20;

    return { normalizedLength, isGarbled, hasCleanUnicodeBody };
}

/**
 * Normaliza una línea de texto PDF para detección determinista de pies de página / encabezados
 * institucionales repetidos (ej. "Antonino Toro 956 – Antofagasta ... Página 1 | 29").
 */
export function normalizePdfBoilerplateLine(line: string): string {
    return String(line || '')
        .replace(/\u00a0/g, ' ')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\bpag(?:ina)?\.?\s*\d+\s*(?:de|\||\/|-)\s*\d+\b/g, 'pag #/#')
        .replace(/\bpage\.?\s*\d+\s*(?:of|\||\/|-)\s*\d+\b/g, 'pag #/#')
        .replace(/\d+/g, '#')
        .trim();
}

/**
 * Descuenta líneas boilerplate repetidas en >= 50% de las páginas (trampa del pie de página SERNAGEOMIN)
 * para calcular `effectiveBodyChars`, `isVisualFirst` y `isScannedCandidate`.
 */
export function computeEffectivePageTexts(
    rawPages: Array<{ pageIndex: number; pageNumber: number; text: string }>,
    nativeTextThresholdChars: number = DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS
): ComputedPdfPageText[] {
    if (!Array.isArray(rawPages) || rawPages.length === 0) {
        return [];
    }

    const safeThreshold = Math.max(1, Math.floor(nativeTextThresholdChars || DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS));
    const totalPages = rawPages.length;
    const linePagePresence = new Map<string, Set<number>>();

    const pageLinesList = rawPages.map((p) => {
        const lines = String(p.text || '').split(/\r?\n/);
        const seenOnPage = new Set<string>();
        for (const rawLine of lines) {
            const norm = normalizePdfBoilerplateLine(rawLine);
            if (!norm || seenOnPage.has(norm)) continue;
            seenOnPage.add(norm);
            let pagesSet = linePagePresence.get(norm);
            if (!pagesSet) {
                pagesSet = new Set<number>();
                linePagePresence.set(norm, pagesSet);
            }
            pagesSet.add(p.pageIndex);
        }
        return lines;
    });

    const boilerplateLines = new Set<string>();
    if (totalPages >= 2) {
        const minRepeatedPages = Math.max(2, Math.ceil(totalPages * 0.5));
        for (const [normLine, pagesSet] of linePagePresence.entries()) {
            if (pagesSet.size < minRepeatedPages) continue;
            if (totalPages >= 3) {
                boilerplateLines.add(normLine);
            } else if (
                normLine.length >= 8 ||
                /^(?:pag(?:ina)?|page)?\s*#(?:\s*(?:de|\||\/|-)\s*#)?$/i.test(normLine) ||
                /(?:sernageomin|antonino\s+toro|www\.|https?:|fono|telefono|casilla|direccion)/i.test(normLine)
            ) {
                boilerplateLines.add(normLine);
            }
        }
    }

    return rawPages.map((p, idx) => {
        const rawText = String(p.text || '');
        const trimmedLen = rawText.trim().length;
        const lines = pageLinesList[idx] || [];
        const bodyLines =
            boilerplateLines.size > 0
                ? lines.filter((line) => {
                      const norm = normalizePdfBoilerplateLine(line);
                      return Boolean(norm) && !boilerplateLines.has(norm);
                  })
                : lines.filter((line) => line.trim().length > 0);
        const effectiveBodyText = bodyLines.join('\n').trim();
        const effectiveBodyChars = effectiveBodyText.length;
        const unicodeQuality = inspectUnicodeBodyQuality(effectiveBodyText);
        // No marcar isVisualFirst=true en páginas breves (< 250 chars) cuando exista texto Unicode legible limpio (>= 40 chars).
        // Reservar isVisualFirst=true para páginas realmente escaneadas (< 40 chars efectivos) o con glifos corruptos.
        const isVisualFirst = unicodeQuality.isGarbled || !unicodeQuality.hasCleanUnicodeBody;
        const isScannedCandidate = isVisualFirst || effectiveBodyChars < safeThreshold;

        return {
            pageIndex: p.pageIndex,
            pageNumber: p.pageNumber,
            text: rawText,
            charCount: trimmedLen,
            effectiveBodyChars,
            isVisualFirst,
            isScannedCandidate,
            effectiveBodyText,
        };
    });
}

/**
 * Extrae el texto nativo por página (`mupdf` WASM) de un buffer PDF sin tope duro de 500 páginas.
 * Si `maxPages` es `undefined`/`null`/`<= 0`/`Infinity`, inspecciona el 100% de las páginas del PDF.
 * Aplica detección anti-boilerplate (>= 50% de páginas) para calcular `effectiveBodyChars`
 * e `isVisualFirst`, liberando determinísticamente `sText`, `page` y `doc` en memoria WASM.
 */
export async function extractPdfPageTexts(
    buffer: Buffer,
    maxPages?: number,
    nativeTextThresholdChars: number = DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS
): Promise<ComputedPdfPageText[]> {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return [];
    }

    const explicitMax =
        typeof maxPages === 'number' && Number.isFinite(maxPages) && maxPages > 0
            ? Math.floor(maxPages)
            : null;
    const safeThreshold = Math.max(1, Math.floor(nativeTextThresholdChars || DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS));

    return withMupdfSemaphore(async () => {
        const mupdfMod = await importEsm<any>('mupdf');
        const mupdf = mupdfMod.default || mupdfMod;
        let doc: any = null;
        const rawPages: Array<{ pageIndex: number; pageNumber: number; text: string }> = [];

        try {
            doc = mupdf.Document.openDocument(buffer, 'application/pdf');
            const totalPages = Number(doc.countPages?.() || 0);
            const count = explicitMax !== null ? Math.min(totalPages, explicitMax) : totalPages;

            for (let i = 0; i < count; i++) {
                let page: any = null;
                let sText: any = null;
                try {
                    page = doc.loadPage(i);
                    sText = page.toStructuredText('preserve-whitespace');
                    const text = String(sText.asText() || '');
                    rawPages.push({
                        pageIndex: i,
                        pageNumber: i + 1,
                        text,
                    });
                } catch {
                    rawPages.push({
                        pageIndex: i,
                        pageNumber: i + 1,
                        text: '',
                    });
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
            return computeEffectivePageTexts(rawPages, safeThreshold);
        } finally {
            try {
                doc?.destroy?.();
            } catch {
                // noop
            }
        }

        return computeEffectivePageTexts(rawPages, safeThreshold);
    });
}

/**
 * Renderiza una página específica (0-based) de un buffer PDF a PNG usando `mupdf` WASM
 * (por defecto a `180 DPI` para máxima legibilidad OCR de timbres/folios/escrituras legales),
 * liberando determinísticamente la memoria lineal WASM al finalizar.
 */
export async function renderPdfPageToPng(
    buffer: Buffer,
    pageIndex: number,
    dpi: number = DEFAULT_LEGAL_SCAN_DPI
): Promise<RenderedPdfPagePng | null> {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return null;
    }

    const safePageIndex = Math.floor(Number(pageIndex));
    if (!Number.isFinite(safePageIndex) || safePageIndex < 0) {
        return null;
    }

    const safeDpi = Math.max(72, Math.min(360, Math.floor(Number(dpi) || DEFAULT_LEGAL_SCAN_DPI)));

    return withMupdfSemaphore(async () => {
        const mupdfMod = await importEsm<any>('mupdf');
        const mupdf = mupdfMod.default || mupdfMod;
        let doc: any = null;
        let page: any = null;
        let pixmap: any = null;

        try {
            doc = mupdf.Document.openDocument(buffer, 'application/pdf');
            const count = Number(doc.countPages?.() || 0);
            if (safePageIndex >= count) {
                return null;
            }

            page = doc.loadPage(safePageIndex);
            const scale = safeDpi / 72;
            const matrix = mupdf.Matrix.scale(scale, scale);
            pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true);
            const width = Number(pixmap.getWidth?.() || 0);
            const height = Number(pixmap.getHeight?.() || 0);
            const pngUint8: Uint8Array = pixmap.asPNG();

            return {
                pngBuffer: Buffer.from(pngUint8),
                width,
                height,
                dpi: safeDpi,
                pageIndex: safePageIndex,
            };
        } catch {
            return null;
        } finally {
            try {
                pixmap?.destroy?.();
            } catch {
                // noop
            }
            try {
                page?.destroy?.();
            } catch {
                // noop
            }
            try {
                doc?.destroy?.();
            } catch {
                // noop
            }
        }
    });
}
