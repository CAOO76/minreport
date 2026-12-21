import { PDFDocument } from 'pdf-lib';
import { z } from 'zod';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import {
    ResilientAIClient,
    type FileUriPart,
    type InlineMediaPart,
} from '../../resilient-ai-client';
import {
    canonicalizeConcessionsCovered,
    clampPageNumber,
    coerceNumberValue,
    isEmptyRawScalar,
    isPlainObjectRecord,
    normalizeCompactRolNacional,
    normalizeConcessionNameCanonical,
    normalizeIsoDateOrNull,
    parseDateMs,
    sanitizeStringArray,
    stripAccentsUpper,
} from './coercers';

/**
 * Constantes de segmentación por ventanas con solape (`pdf-lib`, 10–12 páginas por sub-PDF, `overlap = 2`).
 * Sin tope duro de páginas: el 100% del PDF se procesa con `stride = windowSize - overlap`.
 */
export const SEGMENTED_PDF_WINDOW_PAGES = 12;
export const SEGMENTED_PDF_OVERLAP_PAGES = 2;
export const SEGMENTED_WINDOWING_VERSION = 'w12o2_v2';
export const EPHEMERAL_PDF_WINDOWS_GCS_PREFIX = 'tmp/pdf-windows';
export const MAX_INLINE_WINDOW_BYTES = 15 * 1024 * 1024; // 15 MB por ventana inline
export const DEFAULT_WINDOW_CONCURRENCY = 3;
const SINGLE_PASS_MAX_PAGES = 12;
export const SINGLE_PASS_MAX_SCANNED_PAGES = 8;
const SINGLE_PASS_MAX_NATIVE_CHARS = 90_000;

export interface EphemeralWindowGcsStore {
    bucketName: string;
    uploadWindowPdf: (params: {
        objectPath: string;
        buffer: Buffer;
        contentType: 'application/pdf';
        metadata?: Record<string, string>;
    }) => Promise<string>;
    deleteWindowPdf: (objectPath: string) => Promise<void>;
}

export interface UploadedEphemeralWindowObject {
    windowIndex: number;
    objectPath: string;
    gcsUri: string;
    byteLength: number;
}

export function buildEphemeralWindowObjectPath(jobId: string, windowIndex: number): string {
    const safeJobId = String(jobId || 'adhoc')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 128);
    const safeIdx = Math.max(1, Math.floor(windowIndex));
    return `${EPHEMERAL_PDF_WINDOWS_GCS_PREFIX}/${safeJobId}/w${safeIdx}.pdf`;
}

export async function cleanupEphemeralWindowObjects(
    store: EphemeralWindowGcsStore | null | undefined,
    objects: UploadedEphemeralWindowObject[] | undefined
): Promise<{ deletedCount: number; failedCount: number }> {
    if (!store || !Array.isArray(objects) || objects.length === 0) {
        return { deletedCount: 0, failedCount: 0 };
    }
    const uniquePaths = Array.from(
        new Set(objects.map((o) => String(o?.objectPath || '').trim()).filter(Boolean))
    );
    if (uniquePaths.length === 0) {
        return { deletedCount: 0, failedCount: 0 };
    }
    const results = await Promise.allSettled(
        uniquePaths.map((objectPath) => store.deleteWindowPdf(objectPath))
    );
    let deletedCount = 0;
    let failedCount = 0;
    for (const r of results) {
        if (r.status === 'fulfilled') deletedCount += 1;
        else failedCount += 1;
    }
    return { deletedCount, failedCount };
}


export type PdfPageTextLike = Omit<ExtractedPdfPageText, 'effectiveBodyChars' | 'isVisualFirst'> &
    Partial<Pick<ExtractedPdfPageText, 'effectiveBodyChars' | 'isVisualFirst'>>;

export interface PdfWindowRange {
    windowIndex: number; // 1-based
    totalWindows: number;
    startPage: number; // 1-based inclusive
    endPage: number; // 1-based inclusive
}

export interface PdfExtractionWindow {
    windowIndex: number;
    totalWindows: number;
    startPage: number; // 1-based inclusive
    endPage: number; // 1-based inclusive
    pages: PdfPageTextLike[];
    tokenizedNativeText: string;
    isVisualFirst: boolean;
    pdfMediaPart?: InlineMediaPart;
    splitInlineMediaParts?: InlineMediaPart[];
    fileParts?: FileUriPart[];
    transport?: 'VERTEX_GCS_FILE_URI' | 'INLINE_WINDOW_PDF';
    ephemeralGcsObject?: UploadedEphemeralWindowObject;
    pngFallbackMedia?: InlineMediaPart[];
}

export interface WindowExecutionStats {
    pagesTotal: number;
    pagesDigested: number;
    pagesFailed: number;
    failedWindowRanges: Array<{ windowIndex: number; startPage: number; endPage: number; error?: string }>;
    truncatedCollections: string[];
    windowSize: number;
    overlap: number;
    totalWindows: number;
}


const VISUAL_FIRST_EFFECTIVE_BODY_THRESHOLD = 250;

function normalizeLineForRepeatDetection(line: string): string {
    return line
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\b(?:pagina|pag\.?)\s*\d+\s*(?:[|/|de]+\s*\d+)?/gi, 'PAGINA_N')
        .replace(/\b\d+\s*[|/]\s*\d+\b/g, 'N_DE_M')
        .replace(/\s+/g, ' ')
        .trim()
        .toUpperCase();
}

export function detectRepeatedInstitutionalLines(pages: PdfPageTextLike[]): Set<string> {
    const repeated = new Set<string>();
    if (!Array.isArray(pages) || pages.length < 2) return repeated;

    const linePageCounts = new Map<string, number>();
    for (const p of pages) {
        const seenInPage = new Set<string>();
        const lines = String(p.text || '').split(/\r?\n/);
        for (const rawLine of lines) {
            const norm = normalizeLineForRepeatDetection(rawLine);
            if (norm.length < 6) continue;
            if (!seenInPage.has(norm)) {
                seenInPage.add(norm);
                linePageCounts.set(norm, (linePageCounts.get(norm) || 0) + 1);
            }
        }
    }

    const minRepeatPages = Math.max(2, Math.ceil(pages.length * 0.5));
    for (const [normLine, count] of linePageCounts.entries()) {
        if (count >= minRepeatPages) {
            repeated.add(normLine);
        }
    }
    return repeated;
}

export function stripRepeatedInstitutionalLinesFromPageText(
    rawText: string,
    repeatedLines: Set<string>
): { cleanedText: string; effectiveBodyChars: number; strippedRepeatedCount: number } {
    const lines = String(rawText || '').split(/\r?\n/);
    const kept: string[] = [];
    let strippedRepeatedCount = 0;

    for (const rawLine of lines) {
        const norm = normalizeLineForRepeatDetection(rawLine);
        if (!norm) continue;
        if (repeatedLines.has(norm)) {
            strippedRepeatedCount += 1;
            continue;
        }
        kept.push(rawLine.trim());
    }

    const cleanedText = kept.join('\n').trim();
    const effectiveBodyChars = cleanedText.replace(/\s+/g, '').length;
    return { cleanedText, effectiveBodyChars, strippedRepeatedCount };
}

export function isPageVisualFirst(
    page: PdfPageTextLike,
    repeatedLines: Set<string>,
    totalPages: number
): boolean {
    const anyPage = page as PdfPageTextLike & {
        isVisualFirst?: boolean;
        effectiveBodyChars?: number;
    };
    if (typeof anyPage.isVisualFirst === 'boolean') {
        return anyPage.isVisualFirst;
    }
    if (typeof anyPage.effectiveBodyChars === 'number') {
        return anyPage.effectiveBodyChars < VISUAL_FIRST_EFFECTIVE_BODY_THRESHOLD || page.isScannedCandidate;
    }
    if (page.isScannedCandidate) return true;
    if (totalPages >= 2 && repeatedLines.size > 0) {
        const { effectiveBodyChars, strippedRepeatedCount } = stripRepeatedInstitutionalLinesFromPageText(
            page.text,
            repeatedLines
        );
        if (strippedRepeatedCount > 0 && effectiveBodyChars < VISUAL_FIRST_EFFECTIVE_BODY_THRESHOLD) {
            return true;
        }
    }
    return false;
}

export function hasMajorityVisualFirstPages(pages: PdfPageTextLike[]): boolean {
    if (!Array.isArray(pages) || pages.length === 0) return false;
    const repeatedLines = detectRepeatedInstitutionalLines(pages);
    let visualCount = 0;
    for (const p of pages) {
        if (isPageVisualFirst(p, repeatedLines, pages.length)) {
            visualCount += 1;
        }
    }
    return visualCount / pages.length > 0.5;
}

export function shouldUseSegmentedPdfWindows(
    pages: PdfPageTextLike[],
    rawNativeTotalChars: number
): boolean {
    const scannedCount = pages.filter((p) => p.isScannedCandidate).length;
    const repeatedLines = detectRepeatedInstitutionalLines(pages);
    let explicitOrFooterVisualCount = 0;
    for (const p of pages) {
        const anyPage = p as PdfPageTextLike & { isVisualFirst?: boolean; effectiveBodyChars?: number };
        if (typeof anyPage.isVisualFirst === 'boolean') {
            if (anyPage.isVisualFirst) explicitOrFooterVisualCount += 1;
            continue;
        }
        if (typeof anyPage.effectiveBodyChars === 'number' && anyPage.effectiveBodyChars < VISUAL_FIRST_EFFECTIVE_BODY_THRESHOLD) {
            explicitOrFooterVisualCount += 1;
            continue;
        }
        if (pages.length >= 2 && repeatedLines.size > 0) {
            const { effectiveBodyChars, strippedRepeatedCount } = stripRepeatedInstitutionalLinesFromPageText(
                p.text,
                repeatedLines
            );
            if (strippedRepeatedCount > 0 && effectiveBodyChars < VISUAL_FIRST_EFFECTIVE_BODY_THRESHOLD) {
                explicitOrFooterVisualCount += 1;
            }
        }
    }

    const majorityVisualFirst =
        pages.length > 0 && explicitOrFooterVisualCount / pages.length > 0.5;

    return (
        majorityVisualFirst ||
        pages.length > SINGLE_PASS_MAX_PAGES ||
        scannedCount > SINGLE_PASS_MAX_SCANNED_PAGES ||
        rawNativeTotalChars > SINGLE_PASS_MAX_NATIVE_CHARS
    );
}

/**
 * Calcula los rangos de ventana con solape (`windowSize` 10–12, `overlap` default 2, `stride = windowSize - overlap`).
 * Garantiza cobertura del 100% de páginas `1..totalPages` sin omitir bordes entre ventanas ni generar ventanas redundantes.
 */
export function computePdfWindowRanges(
    totalPages: number,
    windowSize: number = SEGMENTED_PDF_WINDOW_PAGES,
    overlap: number = SEGMENTED_PDF_OVERLAP_PAGES
): PdfWindowRange[] {
    const safeTotal = Math.max(0, Math.floor(totalPages));
    if (safeTotal === 0) return [];
    const safeWin = Math.max(1, Math.min(12, Math.floor(windowSize || SEGMENTED_PDF_WINDOW_PAGES)));
    const safeOverlap =
        safeWin <= 1 ? 0 : Math.max(0, Math.min(safeWin - 1, Math.floor(overlap ?? SEGMENTED_PDF_OVERLAP_PAGES)));
    const stride = Math.max(1, safeWin - safeOverlap);

    const ranges: Array<{ startPage: number; endPage: number }> = [];
    for (let start = 1; start <= safeTotal; start += stride) {
        const end = Math.min(safeTotal, start + safeWin - 1);
        ranges.push({ startPage: start, endPage: end });
        if (end >= safeTotal) break;
    }

    const totalWindows = ranges.length;
    return ranges.map((r, idx) => ({
        windowIndex: idx + 1,
        totalWindows,
        startPage: r.startPage,
        endPage: r.endPage,
    }));
}

export interface SplitPdfChunk {
    startPage: number; // 1-based inclusive
    endPage: number; // 1-based inclusive
    buffer: Buffer;
}

/**
 * Divide recursivamente por la mitad un sub-PDF inline si supera `maxBytes` (default 15 MB),
 * hasta que cada parte sea `<= maxBytes` o contenga 1 sola página.
 */
export async function splitPdfBufferRecursively(
    masterPdfDoc: PDFDocument,
    zeroBasedIndices: number[],
    pageNumbers: number[],
    maxBytes: number = MAX_INLINE_WINDOW_BYTES,
    prebuiltBuffer?: Buffer
): Promise<SplitPdfChunk[]> {
    if (zeroBasedIndices.length === 0) return [];
    let currentBuffer = prebuiltBuffer;
    if (!currentBuffer) {
        const subPdf = await PDFDocument.create();
        const copiedPages = await subPdf.copyPages(masterPdfDoc, zeroBasedIndices);
        for (const cp of copiedPages) subPdf.addPage(cp);
        currentBuffer = Buffer.from(await subPdf.save({ useObjectStreams: true }));
    }

    if (currentBuffer.length <= maxBytes || zeroBasedIndices.length <= 1) {
        return [
            {
                startPage: pageNumbers[0],
                endPage: pageNumbers[pageNumbers.length - 1],
                buffer: currentBuffer,
            },
        ];
    }

    const mid = Math.ceil(zeroBasedIndices.length / 2);
    const left = await splitPdfBufferRecursively(
        masterPdfDoc,
        zeroBasedIndices.slice(0, mid),
        pageNumbers.slice(0, mid),
        maxBytes
    );
    const right = await splitPdfBufferRecursively(
        masterPdfDoc,
        zeroBasedIndices.slice(mid),
        pageNumbers.slice(mid),
        maxBytes
    );
    return [...left, ...right];
}

/**
 * Resuelve el transporte soberano por ventana:
 * - Producción (`USE_VERTEX_AI=true` + URI `gs://` en bucket GCS real): `fileData` vía Vertex AI `southamerica-west1`.
 * - Local / emulador: `inlineData` por ventana (subdividido recursivamente si supera 15 MB).
 */
export function resolveWindowMediaTransport(params: {
    useVertexAi?: boolean;
    gcsUri?: string | null;
    windowPdfBuffer?: Buffer | null;
    splitChunks?: SplitPdfChunk[];
    maxInlineBytes?: number;
}): {
    transport: 'VERTEX_GCS_FILE_URI' | 'INLINE_WINDOW_PDF';
    fileParts?: FileUriPart[];
    media?: InlineMediaPart[];
} {
    const useVertex =
        typeof params.useVertexAi === 'boolean'
            ? params.useVertexAi
            : process.env.USE_VERTEX_AI === 'true';
    const gcsUri = typeof params.gcsUri === 'string' ? params.gcsUri.trim() : '';

    if (useVertex && gcsUri.startsWith('gs://') && gcsUri.length > 6) {
        return {
            transport: 'VERTEX_GCS_FILE_URI',
            fileParts: [{ fileUri: gcsUri, mimeType: 'application/pdf' }],
            media: undefined,
        };
    }

    if (Array.isArray(params.splitChunks) && params.splitChunks.length > 0) {
        return {
            transport: 'INLINE_WINDOW_PDF',
            media: params.splitChunks.map((c) => ({
                mimeType: 'application/pdf',
                dataBase64: c.buffer.toString('base64'),
            })),
        };
    }

    if (params.windowPdfBuffer && params.windowPdfBuffer.length > 0) {
        return {
            transport: 'INLINE_WINDOW_PDF',
            media: [
                {
                    mimeType: 'application/pdf',
                    dataBase64: params.windowPdfBuffer.toString('base64'),
                },
            ],
        };
    }

    return {
        transport: 'INLINE_WINDOW_PDF',
    };
}

/**
 * Divide el PDF completo en ventanas de 10–12 páginas con solape (`overlap = 2`) usando `pdf-lib`.
 * Sin tope duro de páginas: `stride = windowSize - overlap`.
 * En producción (`USE_VERTEX_AI=true` + `ephemeralGcsStore` GCS real): recorta cada sub-PDF de ventana
 * con `copyPages`, lo sube a `tmp/pdf-windows/{jobId}/w{idx}.pdf` y envía ESE `gs://` recortado
 * (`1×` tokens, NUNCA el PDF maestro completo).
 * En modo local/emulador (sin Vertex o sin GCS real): usa `inlineData` por ventana y subdivide
 * recursivamente cualquier ventana `> 15 MB` hasta `<= 15 MB` o 1 página.
 */
export async function buildSegmentedPdfWindows(params: {
    pdfBuffer: Buffer;
    pages: PdfPageTextLike[];
    tokenizer: EphemeralLegalTokenizer;
    windowSize?: number;
    overlap?: number;
    gcsUri?: string | null;
    maxInlineBytes?: number;
    useVertexAi?: boolean;
    jobId?: string;
    ephemeralGcsStore?: EphemeralWindowGcsStore | null;
    windowIndices?: number[];
    onWindowUploaded?: (obj: UploadedEphemeralWindowObject) => void | Promise<void>;
}): Promise<PdfExtractionWindow[]> {
    const windowSize = Math.max(1, Math.min(12, Math.floor(params.windowSize ?? SEGMENTED_PDF_WINDOW_PAGES)));
    const overlap =
        windowSize <= 1
            ? 0
            : Math.max(0, Math.min(windowSize - 1, Math.floor(params.overlap ?? SEGMENTED_PDF_OVERLAP_PAGES)));
    const maxInlineBytes = params.maxInlineBytes ?? MAX_INLINE_WINDOW_BYTES;
    const allPages = params.pages;
    if (allPages.length === 0) return [];

    const useVertex =
        typeof params.useVertexAi === 'boolean'
            ? params.useVertexAi
            : process.env.USE_VERTEX_AI === 'true';
    const ephemeralGcsStore = useVertex ? params.ephemeralGcsStore ?? null : null;
    const hasBuffer = Buffer.isBuffer(params.pdfBuffer) && params.pdfBuffer.length > 0;
    const hasMasterGcsUriOnly = Boolean(
        useVertex && !ephemeralGcsStore && !hasBuffer && params.gcsUri && params.gcsUri.trim().startsWith('gs://')
    );
    const ephemeralJobId = String(params.jobId || 'adhoc').trim() || 'adhoc';
    const allowedIndices =
        Array.isArray(params.windowIndices) && params.windowIndices.length > 0
            ? new Set(params.windowIndices.map((n) => Math.floor(n)))
            : null;

    const repeatedLines = detectRepeatedInstitutionalLines(allPages);

    let masterPdfDoc: PDFDocument | null = null;
    if (hasBuffer && !hasMasterGcsUriOnly) {
        try {
            masterPdfDoc = await PDFDocument.load(params.pdfBuffer, { ignoreEncryption: true });
        } catch {
            masterPdfDoc = null;
        }
    }

    const totalPdfPages = masterPdfDoc ? masterPdfDoc.getPageCount() : allPages.length;
    const windowRanges = computePdfWindowRanges(allPages.length, windowSize, overlap);
    const windows: PdfExtractionWindow[] = [];

    for (const range of windowRanges) {
        if (allowedIndices && !allowedIndices.has(range.windowIndex)) {
            continue;
        }

        const chunkPages = allPages.slice(range.startPage - 1, range.endPage);
        const startPage = chunkPages[0]?.pageNumber ?? range.startPage;
        const endPage = chunkPages[chunkPages.length - 1]?.pageNumber ?? range.endPage;

        let visualPagesInWindow = 0;
        const cleanNativeParts: string[] = [];
        for (const p of chunkPages) {
            const pageIsVisual = isPageVisualFirst(p, repeatedLines, allPages.length);
            if (pageIsVisual) {
                visualPagesInWindow += 1;
                continue;
            }
            const { cleanedText } = stripRepeatedInstitutionalLinesFromPageText(
                p.text,
                repeatedLines
            );
            const textToUse = repeatedLines.size > 0 ? cleanedText : p.text.trim();
            if (textToUse.length > 0) {
                cleanNativeParts.push(`--- PAGINA ${p.pageNumber} ---\n${textToUse}`);
            }
        }

        const windowIsVisualFirst =
            chunkPages.length > 0 && visualPagesInWindow / chunkPages.length > 0.5;

        let pdfMediaPart: InlineMediaPart | undefined;
        let splitInlineMediaParts: InlineMediaPart[] | undefined;
        let fileParts: FileUriPart[] | undefined;
        let ephemeralGcsObject: UploadedEphemeralWindowObject | undefined;
        let transport: 'VERTEX_GCS_FILE_URI' | 'INLINE_WINDOW_PDF' = 'INLINE_WINDOW_PDF';

        if (useVertex && ephemeralGcsStore && masterPdfDoc) {
            const validZeroBasedIndices: number[] = [];
            for (const p of chunkPages) {
                if (p.pageIndex >= 0 && p.pageIndex < totalPdfPages) {
                    validZeroBasedIndices.push(p.pageIndex);
                }
            }
            if (validZeroBasedIndices.length > 0) {
                const subPdf = await PDFDocument.create();
                const copiedPages = await subPdf.copyPages(masterPdfDoc, validZeroBasedIndices);
                for (const cp of copiedPages) subPdf.addPage(cp);
                const croppedBuffer = Buffer.from(await subPdf.save({ useObjectStreams: true }));
                const objectPath = buildEphemeralWindowObjectPath(ephemeralJobId, range.windowIndex);
                const uploadedUri = await ephemeralGcsStore.uploadWindowPdf({
                    objectPath,
                    buffer: croppedBuffer,
                    contentType: 'application/pdf',
                    metadata: {
                        jobId: ephemeralJobId,
                        windowIndex: String(range.windowIndex),
                        startPage: String(startPage),
                        endPage: String(endPage),
                        ephemeral: 'true',
                    },
                });
                ephemeralGcsObject = {
                    windowIndex: range.windowIndex,
                    objectPath,
                    gcsUri: uploadedUri,
                    byteLength: croppedBuffer.length,
                };
                if (params.onWindowUploaded) {
                    await params.onWindowUploaded(ephemeralGcsObject);
                }
                const resolved = resolveWindowMediaTransport({
                    useVertexAi: true,
                    gcsUri: uploadedUri,
                });
                transport = resolved.transport;
                fileParts = resolved.fileParts;
            }
        } else if (hasMasterGcsUriOnly) {
            const resolved = resolveWindowMediaTransport({
                useVertexAi: true,
                gcsUri: params.gcsUri,
            });
            transport = resolved.transport;
            fileParts = resolved.fileParts;
        } else if (masterPdfDoc) {
            const validZeroBasedIndices: number[] = [];
            const validPageNumbers: number[] = [];
            for (const p of chunkPages) {
                if (p.pageIndex >= 0 && p.pageIndex < totalPdfPages) {
                    validZeroBasedIndices.push(p.pageIndex);
                    validPageNumbers.push(p.pageNumber);
                }
            }
            if (validZeroBasedIndices.length > 0) {
                const splitChunks = await splitPdfBufferRecursively(
                    masterPdfDoc,
                    validZeroBasedIndices,
                    validPageNumbers,
                    maxInlineBytes
                );
                if (splitChunks.length === 1) {
                    pdfMediaPart = {
                        mimeType: 'application/pdf',
                        dataBase64: splitChunks[0].buffer.toString('base64'),
                    };
                } else {
                    splitInlineMediaParts = splitChunks.map((c) => ({
                        mimeType: 'application/pdf',
                        dataBase64: c.buffer.toString('base64'),
                    }));
                    pdfMediaPart = splitInlineMediaParts[0];
                }
            }
        }

        const hasPdfAttachment = Boolean(fileParts?.length || pdfMediaPart || splitInlineMediaParts?.length);
        const nativeChunkText =
            windowIsVisualFirst && hasPdfAttachment
                ? ''
                : cleanNativeParts.join('\n\n');
        const tokenizedNativeText = nativeChunkText
            ? params.tokenizer.tokenize(nativeChunkText).tokenizedText
            : '';

        windows.push({
            windowIndex: range.windowIndex,
            totalWindows: range.totalWindows,
            startPage,
            endPage,
            pages: chunkPages,
            tokenizedNativeText,
            isVisualFirst: windowIsVisualFirst,
            transport,
            ...(fileParts ? { fileParts } : {}),
            ...(ephemeralGcsObject ? { ephemeralGcsObject } : {}),
            ...(pdfMediaPart ? { pdfMediaPart } : {}),
            ...(splitInlineMediaParts ? { splitInlineMediaParts } : {}),
        });
    }

    return windows;
}

function mapWindowLocalPageToGlobal(
    rawPage: unknown,
    startPage: number,
    endPage: number
): number {
    const p = clampPageNumber(rawPage);
    if (p >= startPage && p <= endPage) return p;
    const windowLen = endPage - startPage + 1;
    if (startPage > 1 && p >= 1 && p <= windowLen) {
        return startPage + p - 1;
    }
    return startPage;
}

/**
 * Visitor recursivo que remapea TODO `sourcePage` y `evidenceRef.sourcePage` en cualquier profundidad
 * (cubre `instrument`, `thirdPartyContract`, `enamiPadron`, `plantQuotas`, `concessionsCovered`,
 * `amendments`, `extensions`, `dynamicSections`, `dynamicSections[].evidenceRef`, `keyClauses`,
 * `financialTerms`, `tables`, `deliverables`, `obligations`, `penalties`, `cdv.*`, `locationHints.*`, etc.).
 */
export function remapExtractionWindowPages(
    rawObj: Record<string, any>,
    startPage: number,
    endPage: number
): Record<string, any> {
    if (!isPlainObjectRecord(rawObj)) return rawObj;

    const visit = (node: unknown, seen: WeakSet<object>): any => {
        if (node === null || node === undefined) return node;
        if (typeof node !== 'object') return node;
        if (seen.has(node as object)) return node;

        if (Array.isArray(node)) {
            seen.add(node);
            return node.map((item) => visit(item, seen));
        }

        if (!isPlainObjectRecord(node)) return node;
        seen.add(node);

        const out: Record<string, any> = {};
        for (const [key, value] of Object.entries(node)) {
            if (key === 'sourcePage' && value !== undefined && value !== null) {
                const parsed = coerceNumberValue(value, { integer: true });
                if (parsed !== undefined && parsed >= 1) {
                    out[key] = mapWindowLocalPageToGlobal(parsed, startPage, endPage);
                    continue;
                }
            }
            if (key === 'evidenceRef' && isPlainObjectRecord(value)) {
                const clonedEv = visit(value, seen);
                if (
                    clonedEv.sourcePage === undefined ||
                    clonedEv.sourcePage === null
                ) {
                    const parentSp = coerceNumberValue(node.sourcePage, { integer: true });
                    if (parentSp !== undefined && parentSp >= 1) {
                        clonedEv.sourcePage = mapWindowLocalPageToGlobal(parentSp, startPage, endPage);
                    }
                }
                out[key] = clonedEv;
                continue;
            }
            out[key] = visit(value, seen);
        }

        // Sincronizar `sourcePage` con `evidenceRef.sourcePage` si uno de los dos existía
        if (
            isPlainObjectRecord(out.evidenceRef) &&
            typeof out.evidenceRef.sourcePage === 'number' &&
            out.sourcePage === undefined &&
            Object.prototype.hasOwnProperty.call(node, 'sourcePage')
        ) {
            out.sourcePage = out.evidenceRef.sourcePage;
        }
        return out;
    };

    return visit(rawObj, new WeakSet<object>());
}

function deduplicateObjectsBySignature(arr: any[], keyBuilder: (item: any) => string): any[] {
    const out: any[] = [];
    const seen = new Set<string>();
    for (const item of arr) {
        const key = keyBuilder(item);
        if (!key) {
            out.push(item);
            continue;
        }
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
    }
    return out;
}

const MUTABLE_CHRONOLOGICAL_FIELDS = new Set<string>([
    'expiryDate',
    'verifiedEffectiveExpiryDate',
    'rawExpiryText',
    'expiryBasis',
    'authorizedMonthlyTpm',
    'authorizedMonthlyTms',
    'monthlyVolumeLimitTms',
    'contractEndDate',
    'endDate',
    'enamiExpiryDate',
    'effectiveTo',
    'effectiveFrom',
    'closurePlanExpiryDate',
    'closurePlanResolution',
    'closurePlanResolutionDate',
    'closurePlanUsefulLifeYears',
    'closurePlanType',
    'closurePlanFinancialGuaranteeClpOrUf',
    'closurePlanAuditDueDate',
    'resolutionNumber',
    'resolutionDate',
    'notificationDate',
    'usefulLifeYears',
    'renewalRule',
    'surfaceHa',
    'cantidadPertenencias',
    'tariffScheduleRef',
    'isIndefinite',
    'hasCommercialFacultyEnami',
    'hipotecasInscribed',
    'patentPayerParty',
    'regulatoryStage',
    'regulatorySubRegime',
    'instrumentCategory',
    'enrolled',
    'modality',
    'enamiModality',
    'coordsCertPre1983Attached',
    'corporateGoodStandingDate',
    'legalRepPowersExpiryDate',
    'periodEndDate',
    'periodStartDate',
    'dueDate',
    'paymentDate',
    'latestPaidYear',
    'tasaAnual',
    'totalPagadoClp',
    'latePaymentWithSurcharge',
    'reducedBenefit',
]);

const AMENDMENT_SIGNAL_REGEX =
    /\b(?:PRORROGA\s+(?:DE|AL|DEL)\b|ADENDA\s+(?:N[°º]?\s*\d+|MODIFICATORIA|AL\s+CONTRATO)\b|ADDENDUM\b|MODIFICACION\s+(?:DE|AL|DEL)\s+(?:CONTRATO|RESOLUCION|PERMISO|ARRIENDO|CONCESION)\b|EXTIENDESE\s+(?:EL\s+PLAZO|LA\s+VIGENCIA)\b|ANEXO\s+MODIFICATORIO\b|AMPLIACION\s+DE\s+(?:PLAZO|CUPO)\b|RES(?:OLUCION)?\.?\s*EX(?:ENTA)?\.?\s*[^.;]{0,40}\bMODIFICA\b)/i;

const AMENDMENT_SUMMARY_REGEX =
    /(?:^|\.\s*)(?:la\s+presente\s+(?:adenda|prorroga|modificacion|ampliacion)|mediante\s+(?:el\s+presente\s+addendum|la\s+presente\s+adenda)|resolucion\s+que\s+(?:modifica|prorroga|extiende))\b/i;

const TEMPORAL_CONFLICT_SENSITIVE_FIELDS = new Set<string>([
    'expiryDate',
    'contractEndDate',
    'endDate',
    'enamiExpiryDate',
    'effectiveTo',
    'closurePlanExpiryDate',
    'isIndefinite',
    'resolutionDate',
]);

interface ChronologicalSignal {
    /** Fecha efectiva del documento (emisión/adenda/notaría). NUNCA incluye fechas futuras de vencimiento. */
    effectiveDocDateMs: number | null;
    effectiveDocDateIso: string | null;
    /** Fecha objetivo de vencimiento (newExpiryDate/extendedUntilDate/expiryDate). Separada estrictamente. */
    targetExpiryDateMs: number | null;
    targetExpiryDateIso: string | null;
    dateMs: number | null;
    dateIso: string | null;
    isAmendment: boolean;
    orderIndex: number;
    sourcePage: number | null;
    verbatimExcerpt: string | null;
}

function extractFieldExcerpt(obj: Record<string, any>, fieldKey: string): string | null {
    const raw =
        obj.rawExpiryText ||
        obj.executiveSummary ||
        obj.summaryTitle ||
        obj.originalDocumentTitle ||
        null;
    if (Array.isArray(obj.criticalFacts)) {
        const hit = obj.criticalFacts.find(
            (f: any) =>
                isPlainObjectRecord(f) &&
                typeof f.verbatimExcerpt === 'string' &&
                f.verbatimExcerpt.trim() &&
                stripAccentsUpper(`${f.label || ''} ${f.value || ''}`).includes(
                    stripAccentsUpper(fieldKey === 'endDate' || fieldKey === 'contractEndDate' ? 'VIGENCIA' : fieldKey)
                )
        );
        if (hit?.verbatimExcerpt) return String(hit.verbatimExcerpt).trim().slice(0, 800);
    }
    if (typeof raw === 'string' && raw.trim()) {
        return raw.trim().slice(0, 800);
    }
    return null;
}

const SYNTHETIC_TEMPORAL_META_KEYS = new Set<string>([
    '_windowStartPage',
    '_windowEndPage',
    '_syntheticEffectiveDocDateIso',
    '_syntheticIsAmendment',
    '_syntheticSourcePage',
]);

function extractChronologicalSignal(
    obj: Record<string, any>,
    windowOrderIndex: number
): ChronologicalSignal {
    const effectiveCandidates: string[] = [];
    const effectiveDateKeys = [
        'amendmentDate',
        'resolutionDate',
        'notarizationDate',
        'effectiveFrom',
        'enamiIssueDate',
        'cdvIssueDate',
        'paymentDate',
        'signedAt',
        'startsAt',
        'notificationDate',
    ];
    for (const k of effectiveDateKeys) {
        const iso = normalizeIsoDateOrNull(obj[k]);
        if (iso) effectiveCandidates.push(iso);
    }

    const expiryCandidates: string[] = [];
    const expiryDateKeys = [
        'newExpiryDate',
        'extendedUntilDate',
        'expiryDate',
        'contractEndDate',
        'endDate',
        'enamiExpiryDate',
        'effectiveTo',
        'closurePlanExpiryDate',
    ];
    for (const k of expiryDateKeys) {
        const iso = normalizeIsoDateOrNull(obj[k]);
        if (iso) expiryCandidates.push(iso);
    }

    let hasAmendmentList = false;
    let maxAmendmentPage: number | null = null;
    if (Array.isArray(obj.amendments) && obj.amendments.length > 0) {
        hasAmendmentList = true;
        for (const a of obj.amendments) {
            if (!isPlainObjectRecord(a)) continue;
            // SOLO fecha de resolución/adenda entra en effectiveDocDate
            const effIso = normalizeIsoDateOrNull(a.resolutionDate ?? a.amendmentDate);
            if (effIso) effectiveCandidates.push(effIso);
            // newExpiryDate entra EXCLUSIVAMENTE en targetExpiryDate
            const expIso = normalizeIsoDateOrNull(a.newExpiryDate);
            if (expIso) expiryCandidates.push(expIso);
            if (typeof a.sourcePage === 'number' && (maxAmendmentPage === null || a.sourcePage > maxAmendmentPage)) {
                maxAmendmentPage = a.sourcePage;
            }
        }
    }
    if (Array.isArray(obj.extensions) && obj.extensions.length > 0) {
        hasAmendmentList = true;
        for (const e of obj.extensions) {
            if (!isPlainObjectRecord(e)) continue;
            const effIso = normalizeIsoDateOrNull(e.resolutionDate ?? e.amendmentDate);
            if (effIso) effectiveCandidates.push(effIso);
            const expIso = normalizeIsoDateOrNull(e.extendedUntilDate);
            if (expIso) expiryCandidates.push(expIso);
            if (typeof e.sourcePage === 'number' && (maxAmendmentPage === null || e.sourcePage > maxAmendmentPage)) {
                maxAmendmentPage = e.sourcePage;
            }
        }
    }

    if (effectiveCandidates.length === 0 && typeof obj._syntheticEffectiveDocDateIso === 'string') {
        const inheritedIso = normalizeIsoDateOrNull(obj._syntheticEffectiveDocDateIso);
        if (inheritedIso) effectiveCandidates.push(inheritedIso);
    }

    let bestEffIso: string | null = null;
    let bestEffMs: number | null = null;
    for (const iso of effectiveCandidates) {
        const ms = parseDateMs(iso);
        if (ms !== null && (bestEffMs === null || ms > bestEffMs)) {
            bestEffMs = ms;
            bestEffIso = iso;
        }
    }

    let bestExpIso: string | null = null;
    let bestExpMs: number | null = null;
    for (const iso of expiryCandidates) {
        const ms = parseDateMs(iso);
        if (ms !== null && (bestExpMs === null || ms > bestExpMs)) {
            bestExpMs = ms;
            bestExpIso = iso;
        }
    }

    const titleText = stripAccentsUpper(
        `${obj.summaryTitle || ''} ${obj.originalDocumentTitle || ''} ${obj.rawExpiryText || ''}`
    );
    const summaryText = stripAccentsUpper(obj.executiveSummary || '');
    const isAmendment =
        obj.isAmendmentWindow === true ||
        obj._syntheticIsAmendment === true ||
        hasAmendmentList ||
        AMENDMENT_SIGNAL_REGEX.test(titleText) ||
        AMENDMENT_SUMMARY_REGEX.test(summaryText);

    const directPage = coerceNumberValue(
        obj._windowStartPage ?? obj.sourcePage ?? obj._syntheticSourcePage,
        { integer: true, min: 1 }
    );
    const rawExcerpt =
        typeof obj.verbatimExcerpt === 'string' && obj.verbatimExcerpt.trim()
            ? obj.verbatimExcerpt.trim().slice(0, 800)
            : typeof obj.rawExpiryText === 'string' && obj.rawExpiryText.trim()
            ? obj.rawExpiryText.trim().slice(0, 800)
            : null;

    return {
        effectiveDocDateMs: bestEffMs,
        effectiveDocDateIso: bestEffIso,
        targetExpiryDateMs: bestExpMs,
        targetExpiryDateIso: bestExpIso,
        dateMs: bestEffMs,
        dateIso: bestEffIso,
        isAmendment,
        orderIndex: windowOrderIndex,
        sourcePage: maxAmendmentPage ?? directPage ?? null,
        verbatimExcerpt: rawExcerpt,
    };
}

type SupersedeDecision =
    | { action: 'SUPERSEDE' }
    | { action: 'KEEP_EXISTING' }
    | { action: 'AMBIGUOUS_CONFLICT'; reason: 'UNDATED_AMENDMENT' | 'DATE_TIE' };

function shouldIncomingSupersede(
    existingMeta: ChronologicalSignal,
    incomingMeta: ChronologicalSignal,
    fieldKey: string,
    isBoolean: boolean
): SupersedeDecision {
    const isMutable = MUTABLE_CHRONOLOGICAL_FIELDS.has(fieldKey) || isBoolean;
    if (!isMutable) {
        if (
            incomingMeta.effectiveDocDateMs !== null &&
            existingMeta.effectiveDocDateMs !== null &&
            incomingMeta.effectiveDocDateMs > existingMeta.effectiveDocDateMs
        ) {
            return { action: 'SUPERSEDE' };
        }
        return { action: 'KEEP_EXISTING' };
    }

    const isTemporalSensitive = TEMPORAL_CONFLICT_SENSITIVE_FIELDS.has(fieldKey);

    // 1. Precedencia ESTRICTA por effectiveDocDate (NUNCA por fecha futura de vencimiento)
    if (incomingMeta.effectiveDocDateMs !== null && existingMeta.effectiveDocDateMs !== null) {
        if (incomingMeta.effectiveDocDateMs !== existingMeta.effectiveDocDateMs) {
            return incomingMeta.effectiveDocDateMs > existingMeta.effectiveDocDateMs
                ? { action: 'SUPERSEDE' }
                : { action: 'KEEP_EXISTING' };
        }
        // Empate exacto de fecha documental: NUNCA adivinar por orderIndex en campos temporales
        if (isTemporalSensitive) {
            return { action: 'AMBIGUOUS_CONFLICT', reason: 'DATE_TIE' };
        }
        if (incomingMeta.isAmendment !== existingMeta.isAmendment) {
            return incomingMeta.isAmendment ? { action: 'SUPERSEDE' } : { action: 'KEEP_EXISTING' };
        }
        // Sin adenda ni fecha posterior probada, preservar el valor ya extraído en Ventana 1
        return { action: 'KEEP_EXISTING' };
    }

    // 2. Ventana SIN fecha contra documento CON fecha explícita:
    //    Activar UNDATED_AMENDMENT estrictamente SOLO cuando la ventana entrante es adenda (`incomingMeta.isAmendment === true`).
    //    En ventanas normales de un mismo PDF > 12 págs (donde resolutionDate solo aparece en Ventana 1), preservar Ventana 1.
    if (incomingMeta.effectiveDocDateMs === null && existingMeta.effectiveDocDateMs !== null) {
        if (isTemporalSensitive && incomingMeta.isAmendment === true) {
            return { action: 'AMBIGUOUS_CONFLICT', reason: 'UNDATED_AMENDMENT' };
        }
        return { action: 'KEEP_EXISTING' };
    }

    // 3. Incoming CON fecha explícita contra existente SIN fecha
    if (incomingMeta.effectiveDocDateMs !== null && existingMeta.effectiveDocDateMs === null) {
        if (existingMeta.isAmendment && !incomingMeta.isAmendment && isTemporalSensitive) {
            return { action: 'AMBIGUOUS_CONFLICT', reason: 'UNDATED_AMENDMENT' };
        }
        return { action: 'SUPERSEDE' };
    }

    // 4. Ninguno tiene effectiveDocDateMs
    if (incomingMeta.isAmendment === true && !existingMeta.isAmendment && isTemporalSensitive) {
        return { action: 'AMBIGUOUS_CONFLICT', reason: 'UNDATED_AMENDMENT' };
    }
    if (isTemporalSensitive) {
        return { action: 'AMBIGUOUS_CONFLICT', reason: 'DATE_TIE' };
    }
    if (incomingMeta.isAmendment !== existingMeta.isAmendment) {
        return incomingMeta.isAmendment ? { action: 'SUPERSEDE' } : { action: 'KEEP_EXISTING' };
    }
    // Sin adenda ni fecha posterior probada, preservar el valor ya extraído en Ventana 1 (no sobrescribir por orderIndex)
    return { action: 'KEEP_EXISTING' };
}

/**
 * Fusiona objetos extraídos de múltiples ventanas con solape aplicando:
 * - Precedencia cronológica estricta por `effectiveDocDate` (separada de `targetExpiryDate`).
 * - Una adenda SIN fecha nunca pisa un documento fechado; registra `temporalConflicts[]`.
 * - En empate de fecha no se adivina por `orderIndex`; registra `temporalConflicts[]`.
 * - Conservación de historial en `supersedes[]`, `temporalConflicts[]`, `amendments[]` y `expiryByConcession[]`.
 * - Deduplicación semántica en solape para todas las colecciones.
 */
export function mergeRawObjectsConservatively(
    objects: Record<string, any>[],
    opts?: { truncatedCollections?: string[] }
): Record<string, any> {
    const merged: Record<string, any> = {};
    const fieldMeta = new Map<string, ChronologicalSignal>();
    const supersedes: Array<Record<string, any>> = [];
    const seenSupersedes = new Set<string>();
    const temporalConflicts: Array<Record<string, any>> = [];
    const seenConflicts = new Set<string>();

    const recordSupersede = (
        field: string,
        prevVal: any,
        nextVal: any,
        prevMeta: ChronologicalSignal | undefined,
        nextMeta: ChronologicalSignal
    ) => {
        if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) return;
        const sig = `${field}|${JSON.stringify(prevVal)}|${JSON.stringify(nextVal)}`;
        if (seenSupersedes.has(sig)) return;
        seenSupersedes.add(sig);
        supersedes.push({
            field,
            previousValue: prevVal,
            newValue: nextVal,
            ...(prevMeta?.effectiveDocDateIso ? { previousDate: prevMeta.effectiveDocDateIso } : {}),
            ...(nextMeta.effectiveDocDateIso ? { newDate: nextMeta.effectiveDocDateIso } : {}),
            ...(prevMeta?.sourcePage ? { previousSourcePage: prevMeta.sourcePage } : {}),
            ...(nextMeta.sourcePage ? { newSourcePage: nextMeta.sourcePage } : {}),
            ...(prevMeta?.verbatimExcerpt ? { previousExcerpt: prevMeta.verbatimExcerpt } : {}),
            ...(nextMeta.verbatimExcerpt ? { newExcerpt: nextMeta.verbatimExcerpt } : {}),
        });
    };

    const recordTemporalConflict = (
        field: string,
        reason: 'UNDATED_AMENDMENT' | 'DATE_TIE',
        prevVal: any,
        nextVal: any,
        prevMeta: ChronologicalSignal | undefined,
        nextMeta: ChronologicalSignal
    ) => {
        const sig = `${field}|${reason}|${String(prevVal ?? '')}|${String(nextVal ?? '')}|${prevMeta?.sourcePage ?? ''}|${nextMeta.sourcePage ?? ''}`;
        if (seenConflicts.has(sig)) return;
        seenConflicts.add(sig);
        temporalConflicts.push({
            field,
            reason,
            existing: {
                value: prevVal === null || prevVal === undefined ? null : String(prevVal),
                effectiveDate: prevMeta?.effectiveDocDateIso ?? null,
                sourcePage: prevMeta?.sourcePage ?? null,
                verbatimExcerpt: prevMeta?.verbatimExcerpt ?? null,
                isAmendment: Boolean(prevMeta?.isAmendment),
            },
            incoming: {
                value: nextVal === null || nextVal === undefined ? null : String(nextVal),
                effectiveDate: nextMeta.effectiveDocDateIso ?? null,
                sourcePage: nextMeta.sourcePage ?? null,
                verbatimExcerpt: nextMeta.verbatimExcerpt ?? null,
                isAmendment: Boolean(nextMeta.isAmendment),
            },
            status: 'OPEN',
        });
    };

    for (let idx = 0; idx < objects.length; idx++) {
        const obj = objects[idx];
        if (!isPlainObjectRecord(obj)) continue;
        const incomingBaseMeta = extractChronologicalSignal(obj, idx);

        for (const [key, val] of Object.entries(obj)) {
            if (val === undefined || SYNTHETIC_TEMPORAL_META_KEYS.has(key)) continue;
            const existing = merged[key];

            if (key === 'supersedes' && Array.isArray(val)) {
                for (const s of val) {
                    if (!isPlainObjectRecord(s)) continue;
                    const sig = `${s.field}|${JSON.stringify(s.previousValue)}|${JSON.stringify(s.newValue)}`;
                    if (!seenSupersedes.has(sig)) {
                        seenSupersedes.add(sig);
                        supersedes.push(s);
                    }
                }
                continue;
            }

            if (key === 'temporalConflicts' && Array.isArray(val)) {
                for (const tc of val) {
                    if (!isPlainObjectRecord(tc)) continue;
                    const sig = `${tc.field}|${tc.reason}|${String(tc.existing?.value ?? '')}|${String(tc.incoming?.value ?? '')}|${tc.existing?.sourcePage ?? ''}|${tc.incoming?.sourcePage ?? ''}`;
                    if (!seenConflicts.has(sig)) {
                        seenConflicts.add(sig);
                        temporalConflicts.push(tc);
                    }
                }
                continue;
            }

            if (Array.isArray(val)) {
                if (Array.isArray(existing)) {
                    merged[key] = [...existing, ...val];
                } else if (!(key in merged) || isEmptyRawScalar(existing)) {
                    merged[key] = [...val];
                }
                continue;
            }

            if (isPlainObjectRecord(val)) {
                if (isPlainObjectRecord(existing)) {
                    const prevMeta = fieldMeta.get(key) ?? incomingBaseMeta;
                    const childMerged = mergeRawObjectsConservatively(
                        [
                            {
                                ...existing,
                                ...(prevMeta.effectiveDocDateIso
                                    ? { _syntheticEffectiveDocDateIso: prevMeta.effectiveDocDateIso }
                                    : {}),
                                ...(prevMeta.isAmendment ? { _syntheticIsAmendment: true } : {}),
                                ...(prevMeta.sourcePage ? { _syntheticSourcePage: prevMeta.sourcePage } : {}),
                            },
                            {
                                ...val,
                                ...(incomingBaseMeta.effectiveDocDateIso
                                    ? { _syntheticEffectiveDocDateIso: incomingBaseMeta.effectiveDocDateIso }
                                    : {}),
                                ...(incomingBaseMeta.isAmendment ? { _syntheticIsAmendment: true } : {}),
                                ...(incomingBaseMeta.sourcePage ? { _syntheticSourcePage: incomingBaseMeta.sourcePage } : {}),
                            },
                        ],
                        opts
                    );
                    merged[key] = childMerged;
                    if (
                        (incomingBaseMeta.effectiveDocDateMs ?? -Infinity) >
                            (prevMeta.effectiveDocDateMs ?? -Infinity) ||
                        (incomingBaseMeta.isAmendment &&
                            incomingBaseMeta.effectiveDocDateMs !== null)
                    ) {
                        fieldMeta.set(key, incomingBaseMeta);
                    }
                } else if (!(key in merged) || isEmptyRawScalar(existing)) {
                    merged[key] = mergeRawObjectsConservatively([val], opts);
                    fieldMeta.set(key, incomingBaseMeta);
                }
                continue;
            }

            const incomingFieldMeta: ChronologicalSignal = {
                ...incomingBaseMeta,
                verbatimExcerpt: incomingBaseMeta.verbatimExcerpt ?? extractFieldExcerpt(obj, key),
            };

            if (!(key in merged) || (isEmptyRawScalar(existing) && !isEmptyRawScalar(val))) {
                merged[key] = val;
                fieldMeta.set(key, incomingFieldMeta);
                continue;
            }

            if (!isEmptyRawScalar(val)) {
                const existingMeta = fieldMeta.get(key) ?? extractChronologicalSignal({}, 0);
                const isBool = typeof val === 'boolean' && typeof existing === 'boolean';
                if (existing === val) {
                    continue;
                }
                const decision = shouldIncomingSupersede(existingMeta, incomingFieldMeta, key, isBool);
                if (decision.action === 'SUPERSEDE') {
                    recordSupersede(key, existing, val, existingMeta, incomingFieldMeta);
                    merged[key] = val;
                    fieldMeta.set(key, incomingFieldMeta);
                } else if (decision.action === 'AMBIGUOUS_CONFLICT') {
                    recordTemporalConflict(key, decision.reason, existing, val, existingMeta, incomingFieldMeta);
                    // NUNCA sobrescribir el valor existente con una adenda sin fecha ni en empate
                }
            }
        }
    }

    if (supersedes.length > 0) {
        merged.supersedes = supersedes;
    }
    if (temporalConflicts.length > 0) {
        merged.temporalConflicts = temporalConflicts;
    }

    // Deduplicación semántica de colecciones tras combinar todas las ventanas con solape
    const normSig = (v: unknown) => stripAccentsUpper(v).replace(/\s+/g, ' ').trim();

    if (Array.isArray(merged.criticalFacts)) {
        merged.criticalFacts = deduplicateObjectsBySignature(
            merged.criticalFacts,
            (f) => `${normSig(f?.section)}|${normSig(f?.label)}|${normSig(f?.value)}`
        );
    }
    if (Array.isArray(merged.privateEconomicFacts)) {
        merged.privateEconomicFacts = deduplicateObjectsBySignature(
            merged.privateEconomicFacts,
            (f) => `${normSig(f?.section)}|${normSig(f?.label)}|${normSig(f?.value)}`
        );
    }
    if (Array.isArray(merged.additionalFacts)) {
        merged.additionalFacts = deduplicateObjectsBySignature(
            merged.additionalFacts,
            (f) => `${normSig(f?.section)}|${normSig(f?.label)}|${normSig(f?.value)}`
        );
    }
    if (Array.isArray(merged.proposedFields)) {
        merged.proposedFields = deduplicateObjectsBySignature(
            merged.proposedFields,
            (f) => `${normSig(f?.label)}|${normSig(f?.value)}|${f?.sourcePage || ''}`
        );
    }
    if (Array.isArray(merged.extractedDeadlines)) {
        merged.extractedDeadlines = deduplicateObjectsBySignature(
            merged.extractedDeadlines,
            (d) => `${normSig(d?.label)}|${String(d?.dueDate || '')}`
        );
    }
    if (Array.isArray(merged.amendments)) {
        merged.amendments = deduplicateObjectsBySignature(
            merged.amendments,
            (a) => `${normSig(a?.resolutionNumber)}|${normSig(a?.resolutionDate)}|${normSig(a?.summary)}`
        );
    }
    if (Array.isArray(merged.extensions)) {
        merged.extensions = deduplicateObjectsBySignature(
            merged.extensions,
            (e) => `${normSig(e?.label)}|${normSig(e?.extendedUntilDate)}|${normSig(e?.resolutionNumber)}`
        );
    }
    if (Array.isArray(merged.plantQuotas)) {
        merged.plantQuotas = deduplicateObjectsBySignature(
            merged.plantQuotas,
            (q) => `${normSig(q?.plantName)}|${normSig(q?.buyerPower)}|${String(q?.monthlyTms ?? '')}`
        );
    }
    if (Array.isArray(merged.dynamicSections)) {
        const buildSectionItemSig = (item: any): string => {
            if (!isPlainObjectRecord(item)) return JSON.stringify(item);
            const labelNorm = normSig(item.label);
            const valueNorm = normSig(item.value);
            if (!labelNorm && !valueNorm) return JSON.stringify(item);
            return `${normSig(item.section)}|${labelNorm}|${valueNorm}`;
        };
        const mergedSections: any[] = [];
        const sectionByHeading = new Map<string, any>();

        for (const rawSection of merged.dynamicSections) {
            if (!isPlainObjectRecord(rawSection)) {
                mergedSections.push(rawSection);
                continue;
            }
            const headingKey = normSig(rawSection.heading ?? rawSection.title ?? rawSection.titulo);
            const rawItems = Array.isArray(rawSection.items)
                ? rawSection.items
                : Array.isArray(rawSection.facts)
                ? rawSection.facts
                : [];
            const dedupedIncomingItems = deduplicateObjectsBySignature(rawItems, buildSectionItemSig);

            if (!headingKey) {
                mergedSections.push({ ...rawSection, items: dedupedIncomingItems });
                continue;
            }

            const existingSection = sectionByHeading.get(headingKey);
            if (!existingSection) {
                const cloned = { ...rawSection, items: dedupedIncomingItems };
                sectionByHeading.set(headingKey, cloned);
                mergedSections.push(cloned);
            } else {
                const combinedItems = deduplicateObjectsBySignature(
                    [...(Array.isArray(existingSection.items) ? existingSection.items : []), ...dedupedIncomingItems],
                    buildSectionItemSig
                );
                existingSection.items = combinedItems;
                existingSection.isPrivateEconomic = Boolean(
                    existingSection.isPrivateEconomic || rawSection.isPrivateEconomic
                );
                if (
                    (!existingSection.kind || normSig(existingSection.kind) === 'OTHER') &&
                    rawSection.kind &&
                    normSig(rawSection.kind) !== 'OTHER'
                ) {
                    existingSection.kind = rawSection.kind;
                }
                if (!existingSection.sectionId && rawSection.sectionId) {
                    existingSection.sectionId = rawSection.sectionId;
                }
                if (!existingSection.evidenceRef && rawSection.evidenceRef) {
                    existingSection.evidenceRef = rawSection.evidenceRef;
                }
            }
        }
        merged.dynamicSections = mergedSections;
    }
    if (Array.isArray(merged.keyClauses)) {
        merged.keyClauses = deduplicateObjectsBySignature(
            merged.keyClauses,
            (c) => `${normSig(c?.clauseNumber)}|${normSig(c?.title)}|${normSig(c?.summary).slice(0, 80)}`
        );
    }
    if (Array.isArray(merged.financialTerms)) {
        merged.financialTerms = deduplicateObjectsBySignature(
            merged.financialTerms,
            (t) => `${normSig(t?.label)}|${normSig(t?.value)}|${normSig(t?.unit)}`
        );
    }
    if (Array.isArray(merged.tables)) {
        const buildTableRowSig = (row: any): string => {
            if (Array.isArray(row)) {
                return row.map((cell) => normSig(cell)).join('\u001f');
            }
            return normSig(row);
        };
        const mergedTables: any[] = [];
        const tableBySig = new Map<string, any>();

        for (const rawTable of merged.tables) {
            if (!isPlainObjectRecord(rawTable)) {
                mergedTables.push(rawTable);
                continue;
            }
            const titleKey = normSig(rawTable.title ?? rawTable.titulo);
            const headersKey = Array.isArray(rawTable.headers)
                ? rawTable.headers.map(normSig).join(',')
                : '';
            const tableKey = titleKey || headersKey ? `${titleKey}|${headersKey}` : '';
            const incomingRows = Array.isArray(rawTable.rows)
                ? deduplicateObjectsBySignature(rawTable.rows, buildTableRowSig)
                : [];

            if (!tableKey) {
                mergedTables.push({ ...rawTable, rows: incomingRows });
                continue;
            }

            const existingTable = tableBySig.get(tableKey);
            if (!existingTable) {
                const cloned = { ...rawTable, rows: incomingRows };
                tableBySig.set(tableKey, cloned);
                mergedTables.push(cloned);
            } else {
                const combinedRows = deduplicateObjectsBySignature(
                    [...(Array.isArray(existingTable.rows) ? existingTable.rows : []), ...incomingRows],
                    buildTableRowSig
                );
                existingTable.rows = combinedRows;
                existingTable.isPrivateEconomic = Boolean(
                    existingTable.isPrivateEconomic || rawTable.isPrivateEconomic
                );
                if (
                    (!Array.isArray(existingTable.headers) || existingTable.headers.length === 0) &&
                    Array.isArray(rawTable.headers) &&
                    rawTable.headers.length > 0
                ) {
                    existingTable.headers = [...rawTable.headers];
                }
                if (existingTable.sourcePage === undefined && rawTable.sourcePage !== undefined) {
                    existingTable.sourcePage = rawTable.sourcePage;
                }
            }
        }
        merged.tables = mergedTables;
    }
    if (Array.isArray(merged.deliverables)) {
        merged.deliverables = deduplicateObjectsBySignature(
            merged.deliverables,
            (d) => `${normSig(d?.label)}|${normSig(d?.frequency)}|${normSig(d?.detail).slice(0, 80)}`
        );
    }
    if (Array.isArray(merged.obligations)) {
        merged.obligations = deduplicateObjectsBySignature(
            merged.obligations,
            (o) => `${normSig(o?.party)}|${normSig(o?.summary).slice(0, 100)}`
        );
    }
    if (Array.isArray(merged.penalties)) {
        merged.penalties = deduplicateObjectsBySignature(
            merged.penalties,
            (p) => `${normSig(p?.trigger)}|${normSig(p?.consequence).slice(0, 80)}`
        );
    }
    if (Array.isArray(merged.mineralTargets)) {
        merged.mineralTargets = sanitizeStringArray(
            merged.mineralTargets,
            12,
            40,
            opts?.truncatedCollections,
            'mineralTargets'
        );
    }
    if (Array.isArray(merged.enamiEnabledPlants)) {
        merged.enamiEnabledPlants = sanitizeStringArray(
            merged.enamiEnabledPlants,
            40,
            120,
            opts?.truncatedCollections,
            'enamiEnabledPlants'
        );
    }
    if (Array.isArray(merged.authorizedMinerals)) {
        merged.authorizedMinerals = sanitizeStringArray(
            merged.authorizedMinerals,
            20,
            80,
            opts?.truncatedCollections,
            'authorizedMinerals'
        );
    }
    if (Array.isArray(merged.authorizedTransporters)) {
        merged.authorizedTransporters = sanitizeStringArray(
            merged.authorizedTransporters,
            50,
            160,
            opts?.truncatedCollections,
            'authorizedTransporters'
        );
    }
    if (Array.isArray(merged.concessionsCovered)) {
        const rawRecords = merged.concessionsCovered
            .filter(
                (rawC: any) =>
                    isPlainObjectRecord(rawC) &&
                    typeof rawC.concessionName === 'string' &&
                    rawC.concessionName.trim().length > 0
            )
            .map((rawC: any) => ({ ...rawC, concessionName: String(rawC.concessionName).trim() }));

        const canonicalConcessions = canonicalizeConcessionsCovered(rawRecords);

        // Si distintas ventanas reportaron vencimientos diferentes para la misma concesión canónica,
        // preservar ambos en expiryByConcession[]
        for (const rawC of rawRecords) {
            if (!rawC.expiryDate) continue;
            const rawCompactRol = normalizeCompactRolNacional(rawC.rolNacionalMinero);
            const rawCanonName = normalizeConcessionNameCanonical(rawC.concessionName);
            const matchedCanon = canonicalConcessions.find((cc) => {
                const ccRol = normalizeCompactRolNacional(cc.rolNacionalMinero);
                const ccName = normalizeConcessionNameCanonical(cc.concessionName);
                if (rawCompactRol && ccRol) return rawCompactRol === ccRol;
                return Boolean(rawCanonName && ccName && rawCanonName === ccName);
            });
            if (matchedCanon && matchedCanon.expiryDate && matchedCanon.expiryDate !== rawC.expiryDate) {
                if (!Array.isArray(merged.expiryByConcession)) merged.expiryByConcession = [];
                merged.expiryByConcession.push({
                    concessionName: matchedCanon.concessionName,
                    ...(matchedCanon.rolNacionalMinero
                        ? { rolNacionalMinero: matchedCanon.rolNacionalMinero }
                        : {}),
                    ...(matchedCanon.surfaceHa !== undefined ? { surfaceHa: matchedCanon.surfaceHa } : {}),
                    expiryDate: matchedCanon.expiryDate,
                    ...(matchedCanon.sourcePage ? { sourcePage: matchedCanon.sourcePage } : {}),
                });
                merged.expiryByConcession.push({
                    concessionName: rawC.concessionName,
                    ...(rawC.rolNacionalMinero || matchedCanon.rolNacionalMinero
                        ? { rolNacionalMinero: rawC.rolNacionalMinero || matchedCanon.rolNacionalMinero }
                        : {}),
                    ...(rawC.surfaceHa !== undefined
                        ? { surfaceHa: rawC.surfaceHa }
                        : matchedCanon.surfaceHa !== undefined
                        ? { surfaceHa: matchedCanon.surfaceHa }
                        : {}),
                    expiryDate: rawC.expiryDate,
                    ...(rawC.sourcePage ? { sourcePage: rawC.sourcePage } : {}),
                });
            }
        }

        merged.concessionsCovered = canonicalConcessions;

        // Propagar expiryByConcession[] desde todas las concesiones cubiertas con vencimiento
        const derivedEntries = canonicalConcessions
            .filter((c) => Boolean(c.concessionName) && Boolean(c.expiryDate))
            .map((c) => ({
                concessionName: c.concessionName,
                ...(c.rolNacionalMinero ? { rolNacionalMinero: c.rolNacionalMinero } : {}),
                ...(c.surfaceHa !== undefined ? { surfaceHa: c.surfaceHa } : {}),
                expiryDate: c.expiryDate,
                ...(c.sourcePage ? { sourcePage: c.sourcePage } : {}),
            }));
        if (derivedEntries.length > 0) {
            merged.expiryByConcession = [
                ...(Array.isArray(merged.expiryByConcession) ? merged.expiryByConcession : []),
                ...derivedEntries,
            ];
        }
    }
    if (Array.isArray(merged.expiryByConcession)) {
        const validEntries = merged.expiryByConcession
            .filter(
                (e: any) =>
                    isPlainObjectRecord(e) &&
                    typeof e.concessionName === 'string' &&
                    e.concessionName.trim().length > 0
            )
            .map((e: any) => ({ ...e, concessionName: String(e.concessionName).trim() }));

        const groupedByExpiry = new Map<string, Array<Record<string, any>>>();
        for (const entry of validEntries) {
            const expKey = normalizeIsoDateOrNull(entry.expiryDate) || '';
            const bucket = groupedByExpiry.get(expKey) ?? [];
            bucket.push(entry);
            groupedByExpiry.set(expKey, bucket);
        }

        const coalescedExpiry: Array<Record<string, any>> = [];
        for (const [expKey, bucket] of groupedByExpiry.entries()) {
            if (!expKey) continue;
            coalescedExpiry.push(...canonicalizeConcessionsCovered(bucket as any));
        }

        const undatedBucket = groupedByExpiry.get('') ?? [];
        if (undatedBucket.length > 0) {
            const canonicalUndated = canonicalizeConcessionsCovered(undatedBucket as any);
            for (const u of canonicalUndated) {
                const uRol = normalizeCompactRolNacional(u.rolNacionalMinero);
                const uName = normalizeConcessionNameCanonical(u.concessionName);
                const existingDated = coalescedExpiry.filter((d) => {
                    const dRol = normalizeCompactRolNacional(d.rolNacionalMinero);
                    const dName = normalizeConcessionNameCanonical(d.concessionName);
                    if (uRol && dRol) return uRol === dRol;
                    if (uRol && !dRol) return Boolean(uName && dName && uName === dName);
                    return Boolean(uName && dName && uName === dName);
                });
                if (existingDated.length === 1) {
                    const target = existingDated[0];
                    if (!target.rolNacionalMinero && u.rolNacionalMinero) {
                        target.rolNacionalMinero = u.rolNacionalMinero;
                    }
                    if (
                        (target.surfaceHa === undefined || target.surfaceHa === null) &&
                        typeof u.surfaceHa === 'number'
                    ) {
                        target.surfaceHa = u.surfaceHa;
                    }
                    if (!target.sourcePage && u.sourcePage) {
                        target.sourcePage = u.sourcePage;
                    }
                } else if (existingDated.length === 0) {
                    coalescedExpiry.push(u);
                }
            }
        }
        merged.expiryByConcession = coalescedExpiry;
    }
    const buildUtmVertexSig = (v: any): string => {
        if (!isPlainObjectRecord(v)) return '';
        const label = normSig(v.label ?? v.vertex ?? v.name ?? v.hito);
        const eNum = typeof v.eastingM === 'number' && Number.isFinite(v.eastingM) ? Math.round(v.eastingM) : null;
        const nNum = typeof v.northingM === 'number' && Number.isFinite(v.northingM) ? Math.round(v.northingM) : null;
        if (eNum !== null && nNum !== null) {
            return `${label}|${eNum}|${nNum}`;
        }
        const rawCoord = normSig(v.rawCoordinate ?? v.utmCoordinate);
        if (rawCoord) {
            return `${label}|RAW:${rawCoord}`;
        }
        return label ? `${label}|P:${v.sourcePage ?? ''}` : '';
    };

    const deduplicateCdvConcessions = (rawList: any[]): any[] => {
        const out: any[] = [];
        for (const item of rawList) {
            if (!isPlainObjectRecord(item)) {
                out.push(item);
                continue;
            }
            const nameCanon = normalizeConcessionNameCanonical(item.concessionName ?? item.name);
            const rolCompact = normalizeCompactRolNacional(item.rolNacionalMinero);
            const fojasNorm = normSig(item.fojas);
            const numeroNorm = normSig(item.numero);
            const anioNorm = item.anio !== undefined && item.anio !== null ? String(item.anio) : '';
            const hasInscription = Boolean(fojasNorm || numeroNorm || anioNorm);

            const match = out.find((existing) => {
                if (!isPlainObjectRecord(existing)) return false;
                const exNameCanon = normalizeConcessionNameCanonical(existing.concessionName ?? existing.name);
                const exRolCompact = normalizeCompactRolNacional(existing.rolNacionalMinero);
                const exFojas = normSig(existing.fojas);
                const exNumero = normSig(existing.numero);
                const exAnio = existing.anio !== undefined && existing.anio !== null ? String(existing.anio) : '';
                const exHasInscription = Boolean(exFojas || exNumero || exAnio);

                if (hasInscription && exHasInscription) {
                    const sameInscription =
                        fojasNorm === exFojas && numeroNorm === exNumero && anioNorm === exAnio;
                    if (!sameInscription) {
                        return false;
                    }
                    return Boolean(
                        (rolCompact && exRolCompact && rolCompact === exRolCompact) ||
                            (nameCanon && exNameCanon && nameCanon === exNameCanon)
                    );
                }
                if (rolCompact && exRolCompact) {
                    return rolCompact === exRolCompact;
                }
                return Boolean(nameCanon && exNameCanon && nameCanon === exNameCanon);
            });

            if (!match) {
                out.push({ ...item });
            } else {
                for (const [k, v] of Object.entries(item)) {
                    if (v === undefined || v === null || v === '') continue;
                    if (isEmptyRawScalar(match[k])) {
                        match[k] = v;
                    }
                }
            }
        }
        return out;
    };

    const deduplicateCdvGravamenes = (rawList: any[]): any[] =>
        deduplicateObjectsBySignature(
            rawList,
            (g) =>
                `${normSig(g?.kind ?? g?.tipo)}|${normSig(g?.fojas)}|${normSig(g?.numero)}|${String(
                    g?.anio ?? ''
                )}|${normSig(g?.description ?? g?.detalle).slice(0, 120)}`
        );

    if (Array.isArray(merged.concessions)) {
        merged.concessions = deduplicateCdvConcessions(merged.concessions);
    }
    if (Array.isArray(merged.gravamenes)) {
        merged.gravamenes = deduplicateCdvGravamenes(merged.gravamenes);
    }
    if (Array.isArray(merged.utmVertices)) {
        merged.utmVertices = deduplicateObjectsBySignature(merged.utmVertices, buildUtmVertexSig);
    }
    if (isPlainObjectRecord(merged.cdv)) {
        const nextCdv = { ...merged.cdv };
        if (Array.isArray(nextCdv.concessions)) {
            nextCdv.concessions = deduplicateCdvConcessions(nextCdv.concessions);
        }
        if (Array.isArray(nextCdv.gravamenes)) {
            nextCdv.gravamenes = deduplicateCdvGravamenes(nextCdv.gravamenes);
        }
        if (Array.isArray(nextCdv.utmVertices)) {
            nextCdv.utmVertices = deduplicateObjectsBySignature(nextCdv.utmVertices, buildUtmVertexSig);
        }
        merged.cdv = nextCdv;
    }
    if (Array.isArray(merged.concessionVerticesUtm)) {
        merged.concessionVerticesUtm = deduplicateObjectsBySignature(
            merged.concessionVerticesUtm,
            buildUtmVertexSig
        );
    }
    if (isPlainObjectRecord(merged.locationHints) && Array.isArray(merged.locationHints.utmVertices)) {
        merged.locationHints = {
            ...merged.locationHints,
            utmVertices: deduplicateObjectsBySignature(
                merged.locationHints.utmVertices,
                buildUtmVertexSig
            ),
        };
    }

    return merged;
}

export function unwrapRawExtractionRoot(raw: unknown): Record<string, any> {
    if (Array.isArray(raw)) {
        const objects = raw.filter(isPlainObjectRecord);
        if (objects.length === 0) return {};
        if (objects.length === 1) return { ...objects[0] };
        return mergeRawObjectsConservatively(objects);
    }
    if (isPlainObjectRecord(raw)) {
        return { ...raw };
    }
    return {};
}

export async function runWithBoundedConcurrency<T, R>(
    items: T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    const safeConcurrency = Math.max(1, Math.min(4, Math.floor(concurrency || DEFAULT_WINDOW_CONCURRENCY)));
    const results: R[] = new Array(items.length);
    let cursor = 0;

    const runWorker = async () => {
        while (true) {
            const idx = cursor++;
            if (idx >= items.length) break;
            results[idx] = await worker(items[idx], idx);
        }
    };

    const workers = Array.from({ length: Math.min(safeConcurrency, items.length) }, () => runWorker());
    await Promise.all(workers);
    return results;
}

export async function runSegmentedOrSingleStructuredExtraction<T>(params: {
    tenantId: string;
    pages: PdfPageTextLike[];
    pdfBuffer: Buffer;
    tokenizer: EphemeralLegalTokenizer;
    singlePassMedia: InlineMediaPart[];
    singlePassRawNativeText: string;
    zodSchema: z.ZodType<T, z.ZodTypeDef, any>;
    gcsUri?: string | null;
    windowSize?: number;
    overlap?: number;
    maxConcurrentWindows?: number;
    allowPartial?: boolean;
    truncatedCollections?: string[];
    jobId?: string;
    ephemeralGcsStore?: EphemeralWindowGcsStore | null;
    useVertexAi?: boolean;
    buildPrompt: (args: {
        windowHeader: string;
        tokenizedNativeText: string;
        isPdfMultimodal: boolean;
        hasImages: boolean;
        isVisualFirst?: boolean;
    }) => string;
}): Promise<{ data: T; usedSegmentedWindows: boolean; windowStats?: WindowExecutionStats }> {
    const useSegmented = shouldUseSegmentedPdfWindows(params.pages, params.singlePassRawNativeText.length);
    const truncatedCollections = params.truncatedCollections ?? [];

    if (!useSegmented) {
        const singlePassVisualFirst =
            params.singlePassMedia.length > 0 && hasMajorityVisualFirstPages(params.pages);
        const repeatedLines = detectRepeatedInstitutionalLines(params.pages);
        const cleanSinglePassText = singlePassVisualFirst
            ? ''
            : repeatedLines.size > 0
            ? params.pages
                  .map((p) => {
                      const { cleanedText } = stripRepeatedInstitutionalLinesFromPageText(
                          p.text,
                          repeatedLines
                      );
                      return cleanedText ? `--- PAGINA ${p.pageNumber} ---\n${cleanedText}` : '';
                  })
                  .filter(Boolean)
                  .join('\n\n')
            : params.singlePassRawNativeText;

        const tokenizedNative = cleanSinglePassText
            ? params.tokenizer.tokenize(cleanSinglePassText).tokenizedText
            : '';
        const renderedPagesList = params.pages
            .filter((p) => p.isScannedCandidate || (p as any).isVisualFirst === true)
            .slice(0, SINGLE_PASS_MAX_SCANNED_PAGES)
            .map((p) => p.pageNumber);
        const windowHeader = singlePassVisualFirst
            ? `\n[MODO VISUAL-FIRST ACTIVO — PÁGINAS ADJUNTAS EN IMÁGENES PNG 180 DPI (${renderedPagesList.join(', ') || 'todas'}): lee VISUALMENTE el 100% de tablas, coordenadas UTM, ROL Nacional Minero, hectáreas, pertenencias y resoluciones. IGNORA domicilios institucionales de pies de página.]`
            : renderedPagesList.length > 0
            ? `\n[PÁGINAS ESCANEADAS ADJUNTAS COMO IMÁGENES PNG 180 DPI EN ORDEN: ${renderedPagesList.join(', ')}]`
            : '';

        const prompt = params.buildPrompt({
            windowHeader,
            tokenizedNativeText: tokenizedNative,
            isPdfMultimodal: false,
            hasImages: params.singlePassMedia.length > 0,
            isVisualFirst: singlePassVisualFirst,
        });

        const transport = resolveWindowMediaTransport({
            gcsUri: params.gcsUri,
        });

        const { data } = await ResilientAIClient.generateStructured(
            ResilientAIClient.markRequestPreSanitized({
                module: 'core',
                tenantId: params.tenantId,
                dataClassification: 'TENANT_PRIVATE',
                countryCode: 'CL',
                preferredTier: params.singlePassMedia.length > 0 ? 'PRIMARY' : 'SECONDARY',
                temperature: 0,
                useGoogleSearch: false,
                bypassCache: true,
                requireHITL: true,
                fileParts: transport.fileParts,
                media:
                    !transport.fileParts && params.singlePassMedia.length > 0
                        ? params.singlePassMedia
                        : undefined,
                prompt,
            }),
            params.zodSchema
        );
        return { data, usedSegmentedWindows: false };
    }

    const effectiveWindowSize = params.windowSize ?? SEGMENTED_PDF_WINDOW_PAGES;
    const effectiveOverlap = params.overlap ?? SEGMENTED_PDF_OVERLAP_PAGES;
    const uploadedEphemeralObjects: UploadedEphemeralWindowObject[] = [];

    const windows = await buildSegmentedPdfWindows({
        pdfBuffer: params.pdfBuffer,
        pages: params.pages,
        tokenizer: params.tokenizer,
        windowSize: effectiveWindowSize,
        overlap: effectiveOverlap,
        gcsUri: params.gcsUri,
        jobId: params.jobId,
        ephemeralGcsStore: params.ephemeralGcsStore,
        useVertexAi: params.useVertexAi,
        onWindowUploaded: (obj) => {
            uploadedEphemeralObjects.push(obj);
        },
    });

    const failedWindowRanges: WindowExecutionStats['failedWindowRanges'] = [];
    const digestedPagesSet = new Set<number>();
    const failedPagesSet = new Set<number>();
    const orderedOutputs: Array<Record<string, any> | null> = new Array(windows.length).fill(null);

    try {
        await runWithBoundedConcurrency(
            windows,
            params.maxConcurrentWindows ?? DEFAULT_WINDOW_CONCURRENCY,
            async (win, idx) => {
                const visualNotice = win.isVisualFirst
                    ? ' MODO VISUAL-FIRST ESTRICTO: el texto nativo fue omitido por contener solo pies de página institucionales o glifos sin mapa Unicode. Lee VISUALMENTE cada página del PDF adjunto con foco exhaustivo en tablas de coordenadas UTM (Boca Mina, vértices L1..L6, datum PSAD-56/SAD-69/WGS84, huso, altitud m.s.n.m.), ROL Nacional Minero, hectáreas, cantidad de pertenencias, Plan de Cierre Ley 20.551 y condiciones de vigencia. IGNORA domicilios institucionales en pies de página.'
                    : '';
                const windowHeader = `\n[VENTANA SEGMENTADA ${win.windowIndex}/${win.totalWindows} (solape ${effectiveOverlap} págs) — PÁGINAS GLOBALES ${win.startPage} A ${win.endPage} DEL DOCUMENTO COMPLETO (INFORME DE FOLIO 1 AL CIERRE/ANEXOS). Reporta el número de página GLOBAL (${win.startPage}..${win.endPage}) en sourcePage.${visualNotice}]`;

                const filePartsPayload = win.fileParts && win.fileParts.length > 0 ? win.fileParts : undefined;
                const mediaPayload: InlineMediaPart[] | undefined = filePartsPayload
                    ? undefined
                    : win.splitInlineMediaParts && win.splitInlineMediaParts.length > 0
                    ? win.splitInlineMediaParts
                    : win.pdfMediaPart
                    ? [win.pdfMediaPart]
                    : params.singlePassMedia.length > 0
                    ? params.singlePassMedia
                    : undefined;

                const prompt = params.buildPrompt({
                    windowHeader,
                    tokenizedNativeText: win.tokenizedNativeText,
                    isPdfMultimodal: Boolean(filePartsPayload || win.pdfMediaPart || win.splitInlineMediaParts?.length),
                    hasImages: Boolean(mediaPayload && mediaPayload.length > 0),
                    isVisualFirst: win.isVisualFirst,
                });

                try {
                    const { data } = await ResilientAIClient.generateStructured(
                        ResilientAIClient.markRequestPreSanitized({
                            module: 'core',
                            tenantId: params.tenantId,
                            dataClassification: 'TENANT_PRIVATE',
                            countryCode: 'CL',
                            preferredTier: 'PRIMARY',
                            temperature: 0,
                            useGoogleSearch: false,
                            bypassCache: true,
                            requireHITL: true,
                            fileParts: filePartsPayload,
                            media: mediaPayload,
                            prompt,
                        }),
                        params.zodSchema
                    );

                    const remapped = remapExtractionWindowPages(
                        data as unknown as Record<string, any>,
                        win.startPage,
                        win.endPage
                    );
                    remapped._windowStartPage = win.startPage;
                    remapped._windowEndPage = win.endPage;
                    orderedOutputs[idx] = remapped;
                    for (let p = win.startPage; p <= win.endPage; p++) {
                        digestedPagesSet.add(p);
                    }
                } catch (err: any) {
                    if (!params.allowPartial) {
                        throw err;
                    }
                    failedWindowRanges.push({
                        windowIndex: win.windowIndex,
                        startPage: win.startPage,
                        endPage: win.endPage,
                        error: String(err?.message || err || 'WINDOW_EXTRACTION_FAILED'),
                    });
                    for (let p = win.startPage; p <= win.endPage; p++) {
                        failedPagesSet.add(p);
                    }
                }
            }
        );
    } finally {
        if (uploadedEphemeralObjects.length > 0 && params.ephemeralGcsStore) {
            await cleanupEphemeralWindowObjects(params.ephemeralGcsStore, uploadedEphemeralObjects);
        }
    }

    // Páginas que quedaron solo en ventanas fallidas cuentan como failed
    for (const dp of digestedPagesSet) {
        failedPagesSet.delete(dp);
    }

    const completedOutputs = orderedOutputs.filter(
        (x): x is Record<string, any> => x !== null
    );
    const mergedRaw = mergeRawObjectsConservatively(completedOutputs, { truncatedCollections });
    const mergedValidated = params.zodSchema.parse(mergedRaw);

    const windowStats: WindowExecutionStats = {
        pagesTotal: params.pages.length,
        pagesDigested: digestedPagesSet.size,
        pagesFailed: failedPagesSet.size,
        failedWindowRanges: failedWindowRanges.sort((a, b) => a.windowIndex - b.windowIndex),
        truncatedCollections,
        windowSize: effectiveWindowSize,
        overlap: effectiveOverlap,
        totalWindows: windows.length,
    };

    return { data: mergedValidated, usedSegmentedWindows: true, windowStats };
}

