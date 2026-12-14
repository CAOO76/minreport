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
    isScannedCandidate: boolean;
}

export interface RenderedPdfPagePng {
    pngBuffer: Buffer;
    width: number;
    height: number;
    dpi: number;
    pageIndex: number;
}

export const DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS = 160;
export const DEFAULT_LEGAL_SCAN_DPI = 180;

/**
 * Extrae el texto nativo por página (`mupdf` WASM) de un buffer PDF, acotado a `maxPages`,
 * liberando determinísticamente `sText`, `page` y `doc` en memoria WASM.
 */
export async function extractPdfPageTexts(
    buffer: Buffer,
    maxPages: number = 60,
    nativeTextThresholdChars: number = DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS
): Promise<ExtractedPdfPageText[]> {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return [];
    }

    const safeMaxPages = Math.max(1, Math.min(500, Math.floor(maxPages || 60)));
    const safeThreshold = Math.max(1, Math.floor(nativeTextThresholdChars || DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS));

    return withMupdfSemaphore(async () => {
        const mupdfMod = await importEsm<any>('mupdf');
        const mupdf = mupdfMod.default || mupdfMod;
        let doc: any = null;
        const out: ExtractedPdfPageText[] = [];

        try {
            doc = mupdf.Document.openDocument(buffer, 'application/pdf');
            const totalPages = Number(doc.countPages?.() || 0);
            const count = Math.min(totalPages, safeMaxPages);

            for (let i = 0; i < count; i++) {
                let page: any = null;
                let sText: any = null;
                try {
                    page = doc.loadPage(i);
                    sText = page.toStructuredText('preserve-whitespace');
                    const text = String(sText.asText() || '');
                    const trimmedLen = text.trim().length;
                    out.push({
                        pageIndex: i,
                        pageNumber: i + 1,
                        text,
                        charCount: trimmedLen,
                        isScannedCandidate: trimmedLen < safeThreshold,
                    });
                } catch {
                    out.push({
                        pageIndex: i,
                        pageNumber: i + 1,
                        text: '',
                        charCount: 0,
                        isScannedCandidate: true,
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
            return out;
        } finally {
            try {
                doc?.destroy?.();
            } catch {
                // noop
            }
        }

        return out;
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
