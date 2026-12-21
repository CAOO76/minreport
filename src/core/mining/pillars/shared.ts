import { PDFDocument } from 'pdf-lib';
import {
    DynamicContractFactSchema,
    DynamicCrossCheckFlagSchema,
    DynamicExtractedDeadlineSchema,
    EnamiPadronModalitySchema,
    EvidenceRefSchema,
    ExploitationTitleTypeSchema,
    InstrumentConcessionCoveredSchema,
    TgrDocumentSubtypeSchema,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type EnamiPadronModality,
    type EvidenceRef,
} from '../../../contracts/mining-projects.contracts';
import * as wgs84ProjectionModule from '../../geo/wgs84UtmProjection';
import { parseChileanUtmString } from '../../geo/wgs84UtmProjection';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { ResilientAIClient, type FileUriPart, type InlineMediaPart } from '../../resilient-ai-client';
import {
    addMonthsPreservingEnd,
    addYearsPreservingLeap,
    daysInMonth,
    parseChileanDateToIso,
    parseChileanDecimalNumber,
} from '../ChileanLegalDateParser';
import { z } from 'zod';

/**
 * Constantes de segmentación por ventanas con solape (`pdf-lib`, 10–12 páginas por sub-PDF, `overlap = 2`).
 * Sin tope duro de páginas: el 100% del PDF se procesa con `stride = windowSize - overlap`.
 */
export const SEGMENTED_PDF_WINDOW_PAGES = 12;
export const SEGMENTED_PDF_OVERLAP_PAGES = 2;
export const SEGMENTED_WINDOWING_VERSION = 'w12o2_v2';
export const MAX_INLINE_WINDOW_BYTES = 15 * 1024 * 1024; // 15 MB por ventana inline
export const DEFAULT_WINDOW_CONCURRENCY = 3;
const SINGLE_PASS_MAX_PAGES = 12;
export const SINGLE_PASS_MAX_SCANNED_PAGES = 8;
const SINGLE_PASS_MAX_NATIVE_CHARS = 90_000;

export type MiningExtractionSanitizeMode =
    | 'LEGAL_REGULATORY_KYC'
    | 'HYBRID_THIRD_PARTY_CONTRACT'
    | 'HYBRID_SERNAGEOMIN_INSTRUMENT'
    | 'DYNAMIC_OFFTAKE_DIGEST'
    | 'CLARIFICATION_DOCUMENT';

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

export function recordTruncatedCollection(
    collector: string[] | undefined,
    collectionName: string
): void {
    if (!collector) return;
    if (!collector.includes(collectionName)) {
        collector.push(collectionName);
    }
}

export function isPlainObjectRecord(val: unknown): val is Record<string, any> {
    return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isEmptyRawScalar(val: unknown): boolean {
    return val === undefined || val === null || (typeof val === 'string' && val.trim() === '');
}

export function assignIfDefined(target: Record<string, any>, key: string, value: unknown): void {
    if (value !== undefined) {
        target[key] = value;
    }
}

export function stripAccentsUpper(val: unknown): string {
    return String(val ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toUpperCase();
}

export function stripCurrencySymbolsForNumeric(val: unknown): unknown {
    if (typeof val !== 'string') return val;
    return val.replace(/^\s*(?:\$|CLP|USD|EUR|UF|UTM)\s*/i, '').trim();
}

export function coerceOptionalString(val: unknown, maxLen?: number): string | undefined {
    if (val === undefined || val === null) return undefined;
    let s = '';
    if (typeof val === 'string') {
        s = val.trim();
    } else if (typeof val === 'number') {
        if (!Number.isFinite(val)) return undefined;
        s = String(val);
    } else if (typeof val === 'boolean') {
        s = String(val);
    } else {
        return undefined;
    }
    if (!s) return undefined;
    return maxLen && s.length > maxLen ? s.slice(0, maxLen) : s;
}

export function coerceBooleanValue(val: unknown): boolean | undefined {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') {
        if (val === 1) return true;
        if (val === 0) return false;
        return undefined;
    }
    if (typeof val === 'string') {
        const norm = stripAccentsUpper(val);
        if (
            norm === 'TRUE' ||
            norm === '1' ||
            norm === 'SI' ||
            norm === 'YES' ||
            norm === 'VTA' ||
            norm === 'VTA.' ||
            norm === 'VUELTA' ||
            norm === 'CON VUELTA'
        ) {
            return true;
        }
        if (
            norm === 'FALSE' ||
            norm === '0' ||
            norm === 'NO' ||
            norm === 'SIN VUELTA' ||
            norm === 'FALSO'
        ) {
            return false;
        }
    }
    return undefined;
}

/**
 * Coerce numérico chileno/internacional utilizando `parseChileanDecimalNumber`
 * para preservar decimales (`"12.5" -> 12.5`, `"120,5" -> 120.5`, `"1.500" -> 1500`).
 */
export function coerceNumberValue(
    val: unknown,
    opts?: {
        integer?: boolean;
        allowThousandsDot?: boolean;
        min?: number;
        max?: number;
        positive?: boolean;
        nonnegative?: boolean;
    }
): number | undefined {
    let parsed: number | undefined;
    if (typeof val === 'number') {
        if (Number.isFinite(val)) parsed = val;
    } else if (typeof val === 'string') {
        let s = val
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .trim()
            .replace(/\s+/g, '');
        if (!s) return undefined;
        s = s.replace(/(ha|mts|m|tpm|tms|anos|ano|%|sur|norte|s|n)$/i, '');
        if (!s) return undefined;

        if (opts?.allowThousandsDot === false && /^-?\d+\.\d+$/.test(s)) {
            const n = Number(s);
            if (Number.isFinite(n)) parsed = n;
        } else {
            const n = parseChileanDecimalNumber(s);
            if (n !== null && Number.isFinite(n)) {
                parsed = n;
            }
        }
    }

    if (parsed === undefined || !Number.isFinite(parsed)) return undefined;
    const finalNum = opts?.integer ? Math.round(parsed) : parsed;
    if (opts?.positive && !(finalNum > 0)) return undefined;
    if (opts?.nonnegative && !(finalNum >= 0)) return undefined;
    if (opts?.min !== undefined && finalNum < opts.min) return undefined;
    if (opts?.max !== undefined && finalNum > opts.max) return undefined;
    return finalNum;
}

export function normalizeIsoDateString(val: unknown): string | undefined {
    const s = coerceOptionalString(val);
    if (!s) return undefined;
    const parsed = parseChileanDateToIso(s);
    if (parsed) return parsed;
    const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
    if (isoMatch) {
        const year = Number(isoMatch[1]);
        const month = Number(isoMatch[2]);
        const day = Number(isoMatch[3]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)) {
            return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
        }
    }
    return undefined;
}

export function sanitizeOptionalDateField(
    val: unknown,
    opts?: { allowNullWhenIndefinite?: boolean; isIndefinite?: boolean }
): string | null | undefined {
    if (val === null && opts?.allowNullWhenIndefinite && opts?.isIndefinite) {
        return null;
    }
    const str = coerceOptionalString(val);
    if (!str) return undefined;
    return normalizeIsoDateString(str) ?? str;
}

export function normalizeIsoDateOrNull(raw?: string | null): string | null {
    const clean = String(raw || '').trim();
    if (!clean) return null;
    const parsed = parseChileanDateToIso(clean);
    if (parsed) return parsed;
    const match = clean.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : null;
}

export function parseDateMs(raw?: string | null): number | null {
    const iso = normalizeIsoDateOrNull(raw);
    if (!iso) return null;
    const ms = Date.parse(`${iso}T00:00:00.000Z`);
    return Number.isFinite(ms) ? ms : null;
}

export function computeLeapAwareYearEndFebDate(year: number): string {
    const febDays = daysInMonth(year, 2);
    return `${String(year).padStart(4, '0')}-02-${String(febDays).padStart(2, '0')}`;
}

export function deriveEndDateFromRelativeRule(
    startDateIso: string | null | undefined,
    relativeTermRule: string | null | undefined
): string | null {
    if (!startDateIso || !relativeTermRule) return null;
    const norm = stripAccentsUpper(relativeTermRule);
    const match = norm.match(/(\d+(?:[.,]\d+)?)\s*(ANOS?|MES(?:ES)?)/);
    if (!match) return null;
    const amount = parseChileanDecimalNumber(match[1]);
    if (amount === null || amount <= 0 || amount > 200) return null;
    if (match[2].startsWith('MES')) {
        return addMonthsPreservingEnd(startDateIso, Math.round(amount));
    }
    return addYearsPreservingLeap(startDateIso, amount);
}

export function clampPageNumber(val: unknown): number {
    const n = coerceNumberValue(val, { integer: true });
    if (n === undefined || n < 1) return 1;
    return n;
}

export function clampConfidenceValue(val: unknown): number | null {
    if (val === undefined || val === null) return null;
    if (typeof val === 'string' && val.trim() === '') return null;
    const n = coerceNumberValue(val, { allowThousandsDot: false });
    if (n === undefined) return null;
    return Math.min(1, Math.max(0, n));
}

function clampLeadAlertDays(val: unknown): number {
    const n = coerceNumberValue(val, { integer: true });
    if (n === undefined || n < 1) return 30;
    return Math.min(365, n);
}

function normalizeSeverityEnum(val: unknown): 'NOMINAL' | 'ATTENTION' | 'CRITICAL' {
    const norm = stripAccentsUpper(val);
    if (norm.includes('CRITIC') || norm === 'ALTA' || norm === 'HIGH') return 'CRITICAL';
    if (norm.includes('ATENC') || norm.includes('ATTENT') || norm.includes('WARN') || norm.includes('MED')) {
        return 'ATTENTION';
    }
    return 'NOMINAL';
}

export function normalizeRegistroTipoEnum(val: unknown): 'PROPIEDAD' | 'DESCUBRIMIENTOS' | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm.includes('DESCUBR')) return 'DESCUBRIMIENTOS';
    if (norm.includes('PROPIED')) return 'PROPIEDAD';
    return undefined;
}

export function normalizeConcessionTypeEnum(val: unknown): 'EXPLOITATION' | 'EXPLORATION' | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm.includes('EXPLOR') || norm.includes('PEDIMENT') || norm.includes('MANIFEST')) {
        return 'EXPLORATION';
    }
    if (norm.includes('EXPLOT') || norm.includes('PERTENENC')) {
        return 'EXPLOITATION';
    }
    return undefined;
}

export function normalizeCrsDatumEnum(val: unknown): 'SIRGAS-Chile' | 'WGS84' | 'PSAD56' | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm.includes('SIRGAS')) return 'SIRGAS-Chile';
    if (norm.includes('WGS')) return 'WGS84';
    if (norm.includes('PSAD')) return 'PSAD56';
    return undefined;
}

export function normalizePowerRegistryTypeEnum(val: unknown): 'RES' | 'CBR' | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm === 'RES' || norm.includes('EMPRESA EN UN DIA')) return 'RES';
    if (norm === 'CBR' || norm.includes('CONSERVADOR')) return 'CBR';
    return undefined;
}

export function normalizePatentPayerPartyEnum(
    val: unknown
): 'GRANTOR' | 'OPERATOR' | 'SHARED' | 'UNSPECIFIED' | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (
        norm === 'GRANTOR' ||
        norm.includes('ARRENDADOR') ||
        norm.includes('PROPIETARI') ||
        norm.includes('DUEN') ||
        norm.includes('CEDENT') ||
        norm.includes('CONCEDENT')
    ) {
        return 'GRANTOR';
    }
    if (
        norm === 'OPERATOR' ||
        norm.includes('ARRENDATARI') ||
        norm.includes('OPERADOR') ||
        norm.includes('EXPLOTADOR') ||
        norm.includes('CESIONARI')
    ) {
        return 'OPERATOR';
    }
    if (norm === 'SHARED' || norm.includes('COMPART') || norm.includes('AMBOS')) {
        return 'SHARED';
    }
    if (norm === 'UNSPECIFIED' || norm.includes('NO ESPECIF') || norm.includes('NO INDIC')) {
        return 'UNSPECIFIED';
    }
    return undefined;
}

export function normalizeClosurePlanTypeEnum(
    val: unknown
): 'EXEMPT_DM' | 'SIMPLIFIED' | 'GENERAL' | 'PENDING' | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm === 'EXEMPT_DM' || norm.includes('EXENT')) return 'EXEMPT_DM';
    if (norm === 'SIMPLIFIED' || norm.includes('SIMPLIF')) return 'SIMPLIFIED';
    if (norm === 'GENERAL' || norm.includes('REGIMEN GENERAL')) return 'GENERAL';
    if (norm === 'PENDING' || norm.includes('PENDIENT')) return 'PENDING';
    return undefined;
}

export function normalizeRegulatoryStageEnum(
    val: unknown,
    allowDesign: boolean
):
    | 'DESIGN_NO_EXPLOITATION'
    | 'DECLARACION_MINERA'
    | 'PROYECTO_MINERO_PEQUENA'
    | 'REGIMEN_GENERAL_MEDIANA'
    | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (allowDesign && (norm === 'DESIGN_NO_EXPLOITATION' || norm.includes('DISENO') || norm.includes('SIN EXPLOT'))) {
        return 'DESIGN_NO_EXPLOITATION';
    }
    if (norm === 'DECLARACION_MINERA' || norm === 'DM' || norm.includes('DECLARACION')) {
        return 'DECLARACION_MINERA';
    }
    if (
        norm === 'PROYECTO_MINERO_PEQUENA' ||
        norm.includes('PEQUENA') ||
        norm.includes('PROYECTO MINERO MENOR') ||
        norm === 'PEC'
    ) {
        return 'PROYECTO_MINERO_PEQUENA';
    }
    if (norm === 'REGIMEN_GENERAL_MEDIANA' || norm.includes('MEDIANA') || norm.includes('REGIMEN GENERAL')) {
        return 'REGIMEN_GENERAL_MEDIANA';
    }
    return undefined;
}

export function normalizeInstrumentCategoryEnum(val: unknown): 'PEC' | 'DECLARACION_MINERA' | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm === 'DECLARACION_MINERA' || norm === 'DM' || norm === 'RES_SERNAGEOMIN_DM' || norm.includes('DECLARACION')) {
        return 'DECLARACION_MINERA';
    }
    if (norm === 'PEC' || norm === 'RES_SERNAGEOMIN_PM' || norm.includes('PROYECTO') || norm.includes('EXPLOTACION')) {
        return 'PEC';
    }
    return undefined;
}

export function normalizeEnamiModalityEnum(val: unknown): EnamiPadronModality | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm === 'NONE' || norm === 'NINGUNA') return 'NONE';
    if (norm === 'MAQUILA' || norm.includes('MAQUILA')) return 'MAQUILA';
    if (norm === 'CONTRATO_ESCRITO' || norm.includes('CONTRATO')) return 'CONTRATO_ESCRITO';
    if (
        norm === 'TARIFA_ENAMI_SONAMI' ||
        norm.includes('TARIFA') ||
        norm.includes('SONAMI') ||
        norm.includes('PADRON') ||
        norm.includes('VENTANILLA')
    ) {
        return 'TARIFA_ENAMI_SONAMI';
    }
    return undefined;
}

const VALID_EXPLOITATION_TITLES = new Set<string>(ExploitationTitleTypeSchema.options);

export function normalizeExploitationTitleTypeEnum(val: unknown, excludeOwned: boolean): string | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;

    if (VALID_EXPLOITATION_TITLES.has(norm)) {
        if (excludeOwned && norm === 'OWNED') return undefined;
        return norm;
    }

    if (norm.includes('SUBARRIEND') || norm.includes('SUBARREND') || norm.includes('SUBLEASE')) return 'SUBLEASE';
    if (norm.includes('ARRIEND') || norm.includes('ARREND') || norm.includes('LEASE')) return 'LEASE';
    if (norm.includes('PROMESA') || norm.includes('PROMISE')) return 'PROMISE_OF_SALE';
    if (norm.includes('COMPRAVENTA') || norm.includes('PURCHASE_SALE')) return 'PURCHASE_SALE';
    if (norm.includes('169')) return 'PURCHASE_OPTION_ART169';
    if (norm.includes('UNILATERAL')) return 'UNILATERAL_PURCHASE_OPTION';
    if (norm.includes('PIRQUEN') || norm.includes('CONTRATO DE EXPLOT')) return 'EXPLOITATION_CONTRACT';
    if (norm.includes('USUFRUCT')) return 'USUFRUCT';
    if (norm.includes('COMODATO')) return 'COMODATO';
    if (norm.includes('MANDATO ESPECIAL')) return 'SPECIAL_MANDATE';
    if (norm.includes('MANDATO')) return 'MANDATE_OR_CESSION';
    if (norm.includes('CESION') || norm.includes('CESSION')) return 'CESSION';
    if (!excludeOwned && (norm.includes('PROPI') || norm.includes('DUEN') || norm === 'OWNED')) return 'OWNED';
    if (norm.includes('OTRO') || norm.includes('OTHER')) return 'OTHER_NOTARIZED_TITLE';
    return undefined;
}

export function sanitizeStringArray(
    raw: unknown,
    maxItems: number,
    maxItemLen: number,
    truncatedCollections?: string[],
    collectionName?: string
): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        const s = coerceOptionalString(item, maxItemLen);
        if (s && !seen.has(s.toLowerCase())) {
            if (out.length >= maxItems) {
                if (collectionName) recordTruncatedCollection(truncatedCollections, collectionName);
                break;
            }
            seen.add(s.toLowerCase());
            out.push(s);
        }
    }
    return out;
}

export function buildEvidenceRef(raw: unknown, fallbackPage: number, fallbackExcerpt?: string): EvidenceRef {
    const src = isPlainObjectRecord(raw) ? raw : {};
    const sourcePage = clampPageNumber(src.sourcePage ?? fallbackPage);
    const verbatimExcerpt =
        coerceOptionalString(src.verbatimExcerpt ?? fallbackExcerpt, 400) || undefined;
    return {
        sourcePage,
        ...(verbatimExcerpt ? { verbatimExcerpt } : {}),
    };
}

export function sanitizeProposedFieldsArray(
    raw: unknown,
    truncatedCollections?: string[],
    collectionName: string = 'proposedFields'
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (!isPlainObjectRecord(item)) continue;
        const label = coerceOptionalString(item.label, 160);
        const value = coerceOptionalString(item.value, 500);
        if (!label || !value) continue;

        if (out.length >= 160) {
            recordTruncatedCollection(truncatedCollections, collectionName);
            break;
        }

        const section = coerceOptionalString(item.section, 100) || 'GENERAL';
        const slug = label
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '');
        const fieldPath = coerceOptionalString(item.fieldPath, 120) || `proposed.${slug || i + 1}`.slice(0, 120);
        const unit = coerceOptionalString(item.unit, 40);
        const sourcePage = clampPageNumber(item.sourcePage ?? item.evidenceRef?.sourcePage);
        const verbatimExcerpt =
            coerceOptionalString(item.verbatimExcerpt ?? item.evidenceRef?.verbatimExcerpt, 600) ||
            value.slice(0, 600);

        const clean: Record<string, any> = {
            fieldPath,
            section,
            label,
            value,
            sourcePage,
            verbatimExcerpt,
            confidence: clampConfidenceValue(item.confidence),
        };
        if (unit) clean.unit = unit;
        out.push(clean);
    }
    return out;
}

export function sanitizeDynamicFactsArray(
    raw: unknown,
    maxItems: number,
    truncatedCollections?: string[],
    collectionName: string = 'facts'
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const label = coerceOptionalString(item.label, 160);
        const value = coerceOptionalString(item.value, 500);
        if (!label || !value) continue;

        if (out.length >= maxItems) {
            recordTruncatedCollection(truncatedCollections, collectionName);
            break;
        }

        const section = coerceOptionalString(item.section, 120) || 'GENERAL';
        const unit = coerceOptionalString(item.unit, 40);
        const factId = coerceOptionalString(item.factId, 80);
        const editedValue = coerceOptionalString(item.editedValue, 500);
        const hitlApproved = coerceBooleanValue(item.hitlApproved);
        const sourcePage = clampPageNumber(item.sourcePage ?? item.evidenceRef?.sourcePage);
        const verbatimExcerpt =
            coerceOptionalString(item.verbatimExcerpt ?? item.evidenceRef?.verbatimExcerpt, 800) ||
            value.slice(0, 600);

        const clean: Record<string, any> = {
            section,
            label,
            value,
            severity: normalizeSeverityEnum(item.severity),
            sourcePage,
            verbatimExcerpt,
            confidence: clampConfidenceValue(item.confidence),
            evidenceRef: buildEvidenceRef(item.evidenceRef, sourcePage, verbatimExcerpt),
        };
        if (factId) clean.factId = factId;
        if (unit) clean.unit = unit;
        if (hitlApproved !== undefined) clean.hitlApproved = hitlApproved;
        if (editedValue) clean.editedValue = editedValue;
        out.push(clean);
    }
    return out;
}

export function sanitizeExtractedDeadlinesArray(
    raw: unknown,
    maxItems: number,
    truncatedCollections?: string[],
    collectionName: string = 'extractedDeadlines'
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const label = coerceOptionalString(item.label, 180);
        const dueDate = normalizeIsoDateString(item.dueDate);
        if (!label || label.length < 2 || !dueDate) continue;

        if (out.length >= maxItems) {
            recordTruncatedCollection(truncatedCollections, collectionName);
            break;
        }

        const rawConsequence = coerceOptionalString(item.consequence, 300);
        const consequence = rawConsequence && rawConsequence.length >= 2 ? rawConsequence : label.slice(0, 300);
        const deadlineId = coerceOptionalString(item.deadlineId, 80);
        const hitlApproved = coerceBooleanValue(item.hitlApproved);
        const sourcePage = clampPageNumber(item.sourcePage ?? item.evidenceRef?.sourcePage);
        const verbatimExcerpt = coerceOptionalString(
            item.evidenceRef?.verbatimExcerpt ?? item.verbatimExcerpt ?? consequence,
            400
        );

        const clean: Record<string, any> = {
            label,
            dueDate,
            leadAlertDays: clampLeadAlertDays(item.leadAlertDays),
            consequence,
            sourcePage,
            evidenceRef: buildEvidenceRef(item.evidenceRef, sourcePage, verbatimExcerpt),
        };
        if (deadlineId) clean.deadlineId = deadlineId;
        if (hitlApproved !== undefined) clean.hitlApproved = hitlApproved;
        out.push(clean);
    }
    return out;
}

export function sanitizeCrossCheckFlagsArray(
    raw: unknown,
    maxItems: number,
    truncatedCollections?: string[],
    collectionName: string = 'aiCrossCheckFlags'
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const flagCode = coerceOptionalString(item.flagCode, 80);
        const message = coerceOptionalString(item.message, 400);
        if (!flagCode || flagCode.length < 2 || !message || message.length < 2) continue;

        if (out.length >= maxItems) {
            recordTruncatedCollection(truncatedCollections, collectionName);
            break;
        }

        const relatedEntity = coerceOptionalString(item.relatedEntity, 120);
        const sourcePage = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });

        const clean: Record<string, any> = {
            flagCode,
            severity: normalizeSeverityEnum(item.severity),
            message,
        };
        if (relatedEntity) clean.relatedEntity = relatedEntity;
        if (sourcePage !== undefined) clean.sourcePage = sourcePage;
        out.push(clean);
    }
    return out;
}

export function sanitizeConcessionsCoveredArray(
    raw: unknown,
    truncatedCollections?: string[],
    collectionName: string = 'concessionsCovered'
): Array<{
    concessionName: string;
    rolNacionalMinero?: string;
    surfaceHa?: number | null;
}> {
    if (!Array.isArray(raw)) return [];
    const out: Array<{ concessionName: string; rolNacionalMinero?: string; surfaceHa?: number | null }> = [];
    for (const item of raw) {
        if (typeof item === 'string') {
            const name = coerceOptionalString(item, 180);
            if (name) {
                if (out.length >= 60) {
                    recordTruncatedCollection(truncatedCollections, collectionName);
                    break;
                }
                out.push({ concessionName: name });
            }
            continue;
        }
        if (!isPlainObjectRecord(item)) continue;
        const concessionName = coerceOptionalString(item.concessionName ?? item.name, 180);
        if (!concessionName) continue;
        if (out.length >= 60) {
            recordTruncatedCollection(truncatedCollections, collectionName);
            break;
        }
        const rolNacionalMinero = coerceOptionalString(item.rolNacionalMinero ?? item.rol, 64);
        const surfaceHa = coerceNumberValue(item.surfaceHa, { nonnegative: true, max: 1_000_000 });
        out.push({
            concessionName,
            ...(rolNacionalMinero ? { rolNacionalMinero } : {}),
            ...(surfaceHa !== undefined ? { surfaceHa } : {}),
        });
    }
    return out;
}

const AIRLOCK_TOKEN_REGEX = /<<(UTM|GPS)_\d+>>/;

function normalizeUtmDatumLabel(raw: unknown): string | undefined {
    const s = coerceOptionalString(raw, 40);
    if (!s) return undefined;
    const up = stripAccentsUpper(s);
    if (up.includes('PSAD') || up.includes('LA CANOA') || up.includes('1956')) return 'PSAD56';
    if (up.includes('SAD') || up.includes('1969')) return 'SAD69';
    if (up.includes('SIRGAS')) return 'SIRGAS-Chile';
    if (up.includes('WGS')) return 'WGS84';
    return s;
}

function fixSwappedChileanUtmPair(
    eastingM: number | undefined,
    northingM: number | undefined
): { eastingM?: number; northingM?: number } {
    if (
        typeof eastingM === 'number' &&
        typeof northingM === 'number' &&
        eastingM > 1_000_000 &&
        eastingM <= 10_000_000 &&
        northingM >= 100_000 &&
        northingM <= 900_000
    ) {
        return { eastingM: northingM, northingM: eastingM };
    }
    return { eastingM, northingM };
}

/**
 * Parser UTM chileno resiliente: soporta tanto prefijo (`N 7.416.719 E 375.931`)
 * como sufijo (`7.416.719 N - 375.931 E`, `7.416.719 N / 375.930 E`, `7.416.719 N 375.931 E`)
 * y evita falsos positivos cuando un número de Este es capturado por el prefijo `N`.
 */
export function parseChileanUtmFlexible(
    raw: string,
    regionHint?: string | null
): ReturnType<typeof parseChileanUtmString> {
    if (typeof raw !== 'string' || !raw.trim() || AIRLOCK_TOKEN_REGEX.test(raw)) {
        return null;
    }

    // 1. Intentar extractor avanzado si `v4-w1-contracts-cas` ya expuso `extractAllChileanUtmCandidates`
    const extractAll = (wgs84ProjectionModule as Record<string, any>).extractAllChileanUtmCandidates;
    if (typeof extractAll === 'function') {
        try {
            const candidates = extractAll(raw, { hintRegion: regionHint });
            if (Array.isArray(candidates) && candidates.length > 0) {
                const valid = candidates.find(
                    (c: any) =>
                        typeof c?.eastingM === 'number' &&
                        typeof c?.northingM === 'number' &&
                        c.eastingM >= 100_000 &&
                        c.eastingM <= 900_000 &&
                        c.northingM >= 1_000_000 &&
                        c.northingM <= 10_000_000
                );
                if (valid) {
                    return {
                        eastingM: valid.eastingM,
                        northingM: valid.northingM,
                        zone: Number(valid.zone || 19),
                        hemisphere: valid.hemisphere === 'N' ? 'N' : 'S',
                        datum: valid.datum || 'WGS84',
                    };
                }
            }
        } catch {
            // fallback a parseo directo
        }
    }

    // 2. Detectar explícitamente formato sufijo chileno (`7.416.719 N [-/ ,] 375.931 E`) antes de
    //    que un regex de prefijo confunda `N 375.931` como Norte.
    const suffixMatch = raw.match(
        /(\d{1,2}\.?\d{3}\.?\d{3}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:N(?:orte)?)\s*(?:[-–—/,;\s]+)\s*(\d{3}\.?\d{3}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:E(?:ste)?)\b/i
    );
    if (suffixMatch) {
        const nVal = coerceNumberValue(suffixMatch[1], { positive: true });
        const eVal = coerceNumberValue(suffixMatch[2], { positive: true });
        if (
            nVal !== undefined &&
            eVal !== undefined &&
            nVal >= 1_000_000 &&
            nVal <= 10_000_000 &&
            eVal >= 100_000 &&
            eVal <= 900_000
        ) {
            const baseMeta = parseChileanUtmString(
                `NORTE ${nVal} ESTE ${eVal} ${raw.replace(suffixMatch[0], ' ')}`,
                regionHint
            );
            if (baseMeta) {
                return {
                    ...baseMeta,
                    eastingM: eVal,
                    northingM: nVal,
                };
            }
        }
    }

    const suffixEastFirst = raw.match(
        /(\d{3}\.?\d{3}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:E(?:ste)?)\s*(?:[-–—/,;\s]+)\s*(\d{1,2}\.?\d{3}\.?\d{3}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:N(?:orte)?)\b/i
    );
    if (suffixEastFirst) {
        const eVal = coerceNumberValue(suffixEastFirst[1], { positive: true });
        const nVal = coerceNumberValue(suffixEastFirst[2], { positive: true });
        if (
            nVal !== undefined &&
            eVal !== undefined &&
            nVal >= 1_000_000 &&
            nVal <= 10_000_000 &&
            eVal >= 100_000 &&
            eVal <= 900_000
        ) {
            const baseMeta = parseChileanUtmString(
                `ESTE ${eVal} NORTE ${nVal} ${raw.replace(suffixEastFirst[0], ' ')}`,
                regionHint
            );
            if (baseMeta) {
                return {
                    ...baseMeta,
                    eastingM: eVal,
                    northingM: nVal,
                };
            }
        }
    }

    // 3. Delegar a `parseChileanUtmString` verificando rango chileno real de northingM (> 1_000_000)
    const direct = parseChileanUtmString(raw, regionHint);
    if (
        direct &&
        direct.eastingM >= 100_000 &&
        direct.eastingM <= 900_000 &&
        direct.northingM >= 1_000_000 &&
        direct.northingM <= 10_000_000
    ) {
        return direct;
    }

    return null;
}

export function extractElevationMetersFromText(raw?: string | null): number | undefined {
    if (typeof raw !== 'string' || !raw.trim()) return undefined;
    const m = raw.match(
        /(?:cota(?:\s+media)?|altitud(?:\s+media)?|altura(?:\s+media)?|elevaci[oó]n)?\s*[:=]?\s*(\d{1,2}\.\d{3}(?:,\d+)?|\d{3,4}(?:[.,]\d+)?)\s*(?:m\.?\s*s\.?\s*n\.?\s*m\.?|msnm)\b/i
    );
    if (!m?.[1]) return undefined;
    const n = coerceNumberValue(m[1], { min: -500, max: 7000 });
    return n !== undefined ? Math.round(n * 10) / 10 : undefined;
}

export function sanitizeUtmVerticesArray(
    raw: unknown,
    truncatedCollections?: string[],
    collectionName: string = 'utmVertices'
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    const seen = new Set<string>();

    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        let eastingM = coerceNumberValue(item.eastingM ?? item.este ?? item.east, { positive: true });
        let northingM = coerceNumberValue(item.northingM ?? item.norte ?? item.north, { positive: true });
        let zone = coerceOptionalString(item.zone ?? item.utmZone ?? item.huso, 16);
        let datum = normalizeUtmDatumLabel(item.datum);

        if ((eastingM === undefined || northingM === undefined) && (item.rawCoordinate || item.utmCoordinate)) {
            const rawCoord = coerceOptionalString(item.rawCoordinate ?? item.utmCoordinate, 200);
            if (rawCoord && !AIRLOCK_TOKEN_REGEX.test(rawCoord)) {
                const parsed = parseChileanUtmFlexible(rawCoord);
                if (parsed) {
                    eastingM = eastingM ?? parsed.eastingM;
                    northingM = northingM ?? parsed.northingM;
                    zone = zone ?? `${parsed.zone}${parsed.hemisphere}`;
                    datum = datum ?? normalizeUtmDatumLabel(parsed.datum);
                }
            }
        }

        const fixed = fixSwappedChileanUtmPair(eastingM, northingM);
        eastingM = fixed.eastingM;
        northingM = fixed.northingM;

        if (eastingM === undefined || northingM === undefined) continue;
        if (eastingM < 100_000 || eastingM > 900_000 || northingM < 1_000_000 || northingM > 10_000_000) {
            continue;
        }

        const label = coerceOptionalString(item.label ?? item.vertex ?? item.name ?? item.hito, 120);
        const kind = coerceOptionalString(item.kind ?? item.type ?? item.tipo, 60);
        const elevationM = coerceNumberValue(item.elevationM ?? item.cota ?? item.altitudeM, {
            min: -1000,
            max: 12000,
        });
        const sourcePage = coerceNumberValue(item.sourcePage ?? item.evidenceRef?.sourcePage, {
            integer: true,
            min: 1,
        });

        const sig = `${stripAccentsUpper(label)}|${Math.round(eastingM)}|${Math.round(northingM)}`;
        if (seen.has(sig)) continue;
        if (out.length >= 120) {
            recordTruncatedCollection(truncatedCollections, collectionName);
            break;
        }
        seen.add(sig);

        const clean: Record<string, any> = {
            eastingM,
            northingM,
        };
        if (label) clean.label = label;
        if (kind) clean.kind = kind;
        if (zone) clean.zone = zone;
        if (datum) clean.datum = datum;
        if (elevationM !== undefined) clean.elevationM = elevationM;
        if (sourcePage !== undefined) clean.sourcePage = sourcePage;

        out.push(clean);
    }

    return out;
}

/**
 * Sanitiza `locationHints` pre-rehidratación conservando placeholders del Airlock
 * (`<<UTM_*>>`, `<<GPS_*>>`) para que no se pierdan las coordenadas numéricas antes de rehidratar.
 */
export function sanitizeLocationHintsRecord(
    raw: unknown,
    truncatedCollections?: string[]
): Record<string, any> | undefined {
    if (!isPlainObjectRecord(raw)) return undefined;
    const clean: Record<string, any> = {};

    let utmCoordinate = coerceOptionalString(raw.utmCoordinate, 160);
    let gpsCoordinate = coerceOptionalString(raw.gpsCoordinate, 160);

    // Rescatar placeholders Airlock si el modelo los puso en campos numéricos
    for (const candidateVal of [raw.eastingM, raw.northingM]) {
        const s = coerceOptionalString(candidateVal, 160);
        if (s && AIRLOCK_TOKEN_REGEX.test(s) && !utmCoordinate) {
            utmCoordinate = s;
        }
    }
    for (const candidateVal of [raw.lat, raw.lng]) {
        const s = coerceOptionalString(candidateVal, 160);
        if (s && AIRLOCK_TOKEN_REGEX.test(s) && !gpsCoordinate) {
            gpsCoordinate = s;
        }
    }

    if (utmCoordinate) clean.utmCoordinate = utmCoordinate;
    if (gpsCoordinate) clean.gpsCoordinate = gpsCoordinate;

    const utmZone = coerceNumberValue(raw.utmZone, { integer: true, min: 17, max: 20 });
    if (utmZone !== undefined) clean.utmZone = utmZone;

    const fixedPair = fixSwappedChileanUtmPair(
        coerceNumberValue(raw.eastingM, { positive: true }),
        coerceNumberValue(raw.northingM, { positive: true })
    );
    if (fixedPair.eastingM !== undefined) clean.eastingM = fixedPair.eastingM;
    if (fixedPair.northingM !== undefined) clean.northingM = fixedPair.northingM;

    const lat = coerceNumberValue(raw.lat, { allowThousandsDot: false, min: -60, max: -15 });
    if (lat !== undefined) clean.lat = lat;

    const lng = coerceNumberValue(raw.lng, { allowThousandsDot: false, min: -80, max: -65 });
    if (lng !== undefined) clean.lng = lng;

    const datum = normalizeUtmDatumLabel(raw.datum);
    if (datum) clean.datum = datum;

    const address = coerceOptionalString(raw.address, 260);
    if (address) clean.address = address;

    const commune = coerceOptionalString(raw.commune, 100);
    if (commune) clean.commune = commune;

    const region = coerceOptionalString(raw.region, 100);
    if (region) clean.region = region;

    const elevationM = coerceNumberValue(raw.elevationM, { min: -1000, max: 12000 });
    if (elevationM !== undefined) clean.elevationM = elevationM;

    const siteSector = coerceOptionalString(raw.siteSector, 160);
    if (siteSector) clean.siteSector = siteSector;

    const utmVertices = sanitizeUtmVerticesArray(raw.utmVertices, truncatedCollections, 'locationHints.utmVertices');
    if (utmVertices.length > 0) clean.utmVertices = utmVertices;

    return Object.keys(clean).length > 0 ? clean : undefined;
}

function parseZoneNumberFromHint(rawZone: unknown, regionHint?: string | null): number {
    if (typeof rawZone === 'number' && Number.isInteger(rawZone) && rawZone >= 17 && rawZone <= 20) {
        return rawZone;
    }
    const m = String(rawZone || '').match(/\b(17|18|19|20)\b/);
    if (m) return Number(m[1]);
    const norm = stripAccentsUpper(regionHint);
    if (/(NUBLE|BIOBIO|ARAUCANIA|LOS RIOS|LOS LAGOS|AYSEN|MAGALLANES)/.test(norm)) return 18;
    return 19;
}

/**
 * Ejecuta parseo geodésico de `locationHints` DESPUÉS de `tokenizer.rehydrateValue(...)`,
 * garantizando que `<<UTM_*>>` y `<<GPS_*>>` rehidratados recuperen `utmZone`, `eastingM`,
 * `northingM`, `lat`, `lng`, `elevationM`, `utmVertices` y `siteSector`.
 */
export function rehydrateAndSanitizeLocationHints(
    rehydratedHints: Record<string, any> | undefined,
    regionHint?: string | null,
    fallbackUtmText?: string | null
): Record<string, any> | undefined {
    const src = isPlainObjectRecord(rehydratedHints) ? { ...rehydratedHints } : {};
    const effectiveRegion = coerceOptionalString(src.region, 100) || coerceOptionalString(regionHint, 100);

    // 1. Parsear gpsCoordinate si viene rehidratado ("-23.6509, -70.3975")
    const gpsSources = [src.gpsCoordinate, src.utmCoordinate, src.address].filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0
    );
    for (const gpsStr of gpsSources) {
        if (src.lat !== undefined && src.lng !== undefined) break;
        const m = gpsStr.match(/([-+]?\d{1,2}\.\d{3,})\s*[,;\s]\s*([-+]?\d{1,3}\.\d{3,})/);
        if (m) {
            const parsedLat = coerceNumberValue(m[1], { allowThousandsDot: false, min: -60, max: -15 });
            const parsedLng = coerceNumberValue(m[2], { allowThousandsDot: false, min: -80, max: -65 });
            if (parsedLat !== undefined && parsedLng !== undefined) {
                src.lat = parsedLat;
                src.lng = parsedLng;
            }
        }
    }

    // 2. Sanitizar `utmVertices` rehidratados
    const sanitizedVertices = sanitizeUtmVerticesArray(src.utmVertices);
    if (sanitizedVertices.length > 0) {
        src.utmVertices = sanitizedVertices;
    }

    // 3. Parsear UTM rehidratado mediante `parseChileanUtmFlexible` (soporta N/E prefijo y sufijo)
    const utmCandidates = [src.utmCoordinate, src.address, fallbackUtmText].filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0 && !AIRLOCK_TOKEN_REGEX.test(v)
    );
    for (const utmStr of utmCandidates) {
        const parsedUtm = parseChileanUtmFlexible(utmStr, effectiveRegion);
        if (parsedUtm) {
            if (!src.utmCoordinate) {
                src.utmCoordinate =
                    utmStr.length <= 120 && !utmStr.includes('\n')
                        ? utmStr
                        : `${parsedUtm.eastingM} E, ${parsedUtm.northingM} N`;
            }
            if (src.utmZone === undefined) src.utmZone = parsedUtm.zone;
            if (src.eastingM === undefined) src.eastingM = parsedUtm.eastingM;
            if (src.northingM === undefined) src.northingM = parsedUtm.northingM;
            if (!src.datum) {
                src.datum = parsedUtm.datum === 'SIRGAS_CHILE' ? 'SIRGAS-Chile' : parsedUtm.datum;
            }
            break;
        }
    }

    // 4. Si aún faltan `eastingM`/`northingM`, derivar desde `utmVertices` (Boca Mina > centroide L1..Ln > primer vértice)
    if ((src.eastingM === undefined || src.northingM === undefined) && sanitizedVertices.length > 0) {
        const bocaMina = sanitizedVertices.find((v) =>
            /BOCA\s*MINA|PORTAL|ACCESO|LABOR|MINA\b/i.test(`${v.kind || ''} ${v.label || ''}`)
        );
        if (bocaMina) {
            src.eastingM = bocaMina.eastingM;
            src.northingM = bocaMina.northingM;
            src.utmZone = src.utmZone ?? parseZoneNumberFromHint(bocaMina.zone, effectiveRegion);
            if (!src.datum && bocaMina.datum) src.datum = bocaMina.datum;
            if (src.elevationM === undefined && typeof bocaMina.elevationM === 'number') {
                src.elevationM = bocaMina.elevationM;
            }
        } else {
            const polyVertices = sanitizedVertices.filter((v) =>
                /^(?:L|V|H|P)\s*\d+$|VERTICE|POLIGONO|CONCESION/i.test(`${v.label || ''} ${v.kind || ''}`)
            );
            const targetList = polyVertices.length >= 3 ? polyVertices : sanitizedVertices;
            const avgE = targetList.reduce((acc, v) => acc + v.eastingM, 0) / targetList.length;
            const avgN = targetList.reduce((acc, v) => acc + v.northingM, 0) / targetList.length;
            src.eastingM = Math.round(avgE * 100) / 100;
            src.northingM = Math.round(avgN * 100) / 100;
            src.utmZone = src.utmZone ?? parseZoneNumberFromHint(targetList[0]?.zone, effectiveRegion);
            if (!src.datum && targetList[0]?.datum) src.datum = targetList[0].datum;
        }
    }

    // 5. Rescatar altitud `elevationM` desde vértices o texto de respaldo (`1.350 m.s.n.m.`)
    if (src.elevationM === undefined || src.elevationM === null) {
        const vertexWithElev = sanitizedVertices.find(
            (v) => typeof v.elevationM === 'number' && Number.isFinite(v.elevationM)
        );
        if (vertexWithElev) {
            src.elevationM = vertexWithElev.elevationM;
        } else {
            const textElev = extractElevationMetersFromText(
                [src.address, fallbackUtmText].filter(Boolean).join(' ')
            );
            if (textElev !== undefined) {
                src.elevationM = textElev;
            }
        }
    }

    delete src.gpsCoordinate;
    return sanitizeLocationHintsRecord(src);
}

export function extractRolAndSurfaceFromFacts(
    facts: Array<{ label?: string; value?: string }> | undefined
): { rolNacionalMinero?: string; surfaceHa?: number } {
    if (!Array.isArray(facts) || facts.length === 0) return {};
    let rolNacionalMinero: string | undefined;
    let surfaceHa: number | undefined;
    for (const f of facts) {
        const label = stripAccentsUpper(f?.label);
        const val = String(f?.value || '').trim();
        if (!label || !val) continue;
        if (
            !rolNacionalMinero &&
            /\bROL\s+(?:NACIONAL(?:\s+MINERO)?|MINERO)\b/.test(label) &&
            !/\bRUT\b/.test(label)
        ) {
            rolNacionalMinero = val.slice(0, 64);
        }
        if (surfaceHa === undefined && /\b(?:SUPERFICIE|HECTAREA(?:S)?)\b/.test(label)) {
            const num = coerceNumberValue(val, { positive: true });
            if (num !== undefined) surfaceHa = num;
        }
    }
    return {
        ...(rolNacionalMinero ? { rolNacionalMinero } : {}),
        ...(surfaceHa !== undefined ? { surfaceHa } : {}),
    };
}

export function enrichFactsWithEvidenceRef(
    facts: DynamicContractFact[],
    idPrefix: string
): DynamicContractFact[] {
    return facts.map((f, idx) => {
        const sourcePage = clampPageNumber(f.sourcePage ?? f.evidenceRef?.sourcePage);
        const verbatimExcerpt =
            coerceOptionalString(f.evidenceRef?.verbatimExcerpt ?? f.verbatimExcerpt ?? f.value, 400) ||
            f.value.slice(0, 400);
        return {
            ...f,
            factId: f.factId || `${idPrefix}_${idx + 1}`,
            sourcePage,
            evidenceRef: {
                sourcePage,
                verbatimExcerpt,
            },
        };
    });
}

export function enrichDeadlinesWithEvidenceRef(
    deadlines: DynamicExtractedDeadline[],
    idPrefix: string
): DynamicExtractedDeadline[] {
    return deadlines.map((d, idx) => {
        const sourcePage = clampPageNumber(d.sourcePage ?? d.evidenceRef?.sourcePage);
        const verbatimExcerpt =
            coerceOptionalString(d.evidenceRef?.verbatimExcerpt ?? d.consequence ?? d.label, 400) ||
            d.label.slice(0, 400);
        return {
            ...d,
            deadlineId: d.deadlineId || `${idPrefix}_${idx + 1}`,
            sourcePage,
            evidenceRef: {
                sourcePage,
                verbatimExcerpt,
            },
        };
    });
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
        if (anyPage.isVisualFirst === true) {
            explicitOrFooterVisualCount += 1;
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
 * En modo `USE_VERTEX_AI=true` + `gcsUri` (`gs://`), evita serializar base64 inline.
 * En modo local/emulador, subdivide recursivamente cualquier ventana `> 15 MB` hasta `<= 15 MB` o 1 página.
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
    const hasGcsUri = Boolean(useVertex && params.gcsUri && params.gcsUri.trim().startsWith('gs://'));

    const repeatedLines = detectRepeatedInstitutionalLines(allPages);

    let masterPdfDoc: PDFDocument | null = null;
    if (!hasGcsUri && Buffer.isBuffer(params.pdfBuffer) && params.pdfBuffer.length > 0) {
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
            const { cleanedText, effectiveBodyChars } = stripRepeatedInstitutionalLinesFromPageText(
                p.text,
                repeatedLines
            );
            const textToUse = repeatedLines.size > 0 ? cleanedText : p.text.trim();
            if (textToUse.length > 0 && (repeatedLines.size === 0 || effectiveBodyChars >= VISUAL_FIRST_EFFECTIVE_BODY_THRESHOLD)) {
                cleanNativeParts.push(`--- PAGINA ${p.pageNumber} ---\n${textToUse}`);
            }
        }

        const windowIsVisualFirst =
            chunkPages.length > 0 && visualPagesInWindow / chunkPages.length > 0.5;

        let pdfMediaPart: InlineMediaPart | undefined;
        let splitInlineMediaParts: InlineMediaPart[] | undefined;
        let fileParts: FileUriPart[] | undefined;
        let transport: 'VERTEX_GCS_FILE_URI' | 'INLINE_WINDOW_PDF' = 'INLINE_WINDOW_PDF';

        if (hasGcsUri) {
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
    /PRORROGA|ADENDA|ADDENDUM|MODIFIC|RENOVACION|AMPLIACION|EXTIENDE|EXTIENDESE|ANEXO/i;

function extractChronologicalSignal(
    obj: Record<string, any>,
    windowOrderIndex: number
): { dateMs: number | null; dateIso: string | null; isAmendment: boolean; orderIndex: number; sourcePage: number | null } {
    const dateCandidates: string[] = [];
    const directDateKeys = [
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
    for (const k of directDateKeys) {
        const iso = normalizeIsoDateOrNull(obj[k]);
        if (iso) dateCandidates.push(iso);
    }

    let hasAmendmentList = false;
    let maxAmendmentPage: number | null = null;
    if (Array.isArray(obj.amendments) && obj.amendments.length > 0) {
        hasAmendmentList = true;
        for (const a of obj.amendments) {
            if (!isPlainObjectRecord(a)) continue;
            const iso = normalizeIsoDateOrNull(a.resolutionDate ?? a.amendmentDate ?? a.newExpiryDate);
            if (iso) dateCandidates.push(iso);
            if (typeof a.sourcePage === 'number' && (maxAmendmentPage === null || a.sourcePage > maxAmendmentPage)) {
                maxAmendmentPage = a.sourcePage;
            }
        }
    }
    if (Array.isArray(obj.extensions) && obj.extensions.length > 0) {
        hasAmendmentList = true;
        for (const e of obj.extensions) {
            if (!isPlainObjectRecord(e)) continue;
            const iso = normalizeIsoDateOrNull(e.resolutionDate ?? e.extendedUntilDate);
            if (iso) dateCandidates.push(iso);
            if (typeof e.sourcePage === 'number' && (maxAmendmentPage === null || e.sourcePage > maxAmendmentPage)) {
                maxAmendmentPage = e.sourcePage;
            }
        }
    }

    let bestIso: string | null = null;
    let bestMs: number | null = null;
    for (const iso of dateCandidates) {
        const ms = parseDateMs(iso);
        if (ms !== null && (bestMs === null || ms > bestMs)) {
            bestMs = ms;
            bestIso = iso;
        }
    }

    const titleText = stripAccentsUpper(
        `${obj.summaryTitle || ''} ${obj.originalDocumentTitle || ''} ${obj.executiveSummary || ''} ${obj.rawExpiryText || ''}`
    );
    const isAmendment =
        obj.isAmendmentWindow === true ||
        hasAmendmentList ||
        AMENDMENT_SIGNAL_REGEX.test(titleText);

    const directPage = coerceNumberValue(obj._windowStartPage ?? obj.sourcePage, { integer: true, min: 1 });
    return {
        dateMs: bestMs,
        dateIso: bestIso,
        isAmendment,
        orderIndex: windowOrderIndex,
        sourcePage: maxAmendmentPage ?? directPage ?? null,
    };
}

function shouldIncomingSupersede(
    existingMeta: ReturnType<typeof extractChronologicalSignal>,
    incomingMeta: ReturnType<typeof extractChronologicalSignal>,
    fieldKey: string,
    isBoolean: boolean
): boolean {
    const isMutable = MUTABLE_CHRONOLOGICAL_FIELDS.has(fieldKey) || isBoolean;
    if (!isMutable) {
        // Para campos no mutables, si la ventana entrante trae una fecha estrictamente más nueva o es adenda, prevalece
        if (incomingMeta.dateMs !== null && existingMeta.dateMs !== null && incomingMeta.dateMs > existingMeta.dateMs) {
            return true;
        }
        return false;
    }

    // 1. Precedencia por fecha documental / resolución / adenda más reciente
    if (incomingMeta.dateMs !== null && existingMeta.dateMs !== null) {
        if (incomingMeta.dateMs !== existingMeta.dateMs) {
            return incomingMeta.dateMs > existingMeta.dateMs;
        }
    } else if (incomingMeta.dateMs !== null && incomingMeta.isAmendment && !existingMeta.isAmendment) {
        return true;
    }

    // 2. Señal explícita de prórroga/adenda posterior
    if (incomingMeta.isAmendment !== existingMeta.isAmendment) {
        return incomingMeta.isAmendment;
    }

    // 3. Ventana posterior en el documento gana en campos mutables (ej. cláusula/prórroga final)
    return incomingMeta.orderIndex >= existingMeta.orderIndex;
}

/**
 * Fusiona objetos extraídos de múltiples ventanas con solape aplicando:
 * - Precedencia cronológica (`resolutionDate`/`amendmentDate`/fecha más reciente o adenda/prórroga posterior)
 *   para campos mutables y booleanos (sin sticky-`true` ciego).
 * - Conservación de historial en `supersedes[]` y `amendments[]`.
 * - Deduplicación semántica en solape para todas las colecciones.
 */
export function mergeRawObjectsConservatively(
    objects: Record<string, any>[],
    opts?: { truncatedCollections?: string[] }
): Record<string, any> {
    const merged: Record<string, any> = {};
    const fieldMeta = new Map<string, ReturnType<typeof extractChronologicalSignal>>();
    const supersedes: Array<Record<string, any>> = [];
    const seenSupersedes = new Set<string>();

    const recordSupersede = (
        field: string,
        prevVal: any,
        nextVal: any,
        prevMeta: ReturnType<typeof extractChronologicalSignal> | undefined,
        nextMeta: ReturnType<typeof extractChronologicalSignal>
    ) => {
        if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) return;
        const sig = `${field}|${JSON.stringify(prevVal)}|${JSON.stringify(nextVal)}`;
        if (seenSupersedes.has(sig)) return;
        seenSupersedes.add(sig);
        supersedes.push({
            field,
            previousValue: prevVal,
            newValue: nextVal,
            ...(prevMeta?.dateIso ? { previousDate: prevMeta.dateIso } : {}),
            ...(nextMeta.dateIso ? { newDate: nextMeta.dateIso } : {}),
            ...(prevMeta?.sourcePage ? { previousSourcePage: prevMeta.sourcePage } : {}),
            ...(nextMeta.sourcePage ? { newSourcePage: nextMeta.sourcePage } : {}),
        });
    };

    for (let idx = 0; idx < objects.length; idx++) {
        const obj = objects[idx];
        if (!isPlainObjectRecord(obj)) continue;
        const incomingMeta = extractChronologicalSignal(obj, idx);

        for (const [key, val] of Object.entries(obj)) {
            if (val === undefined || key === '_windowStartPage' || key === '_windowEndPage') continue;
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
                    const prevMeta = fieldMeta.get(key) ?? incomingMeta;
                    const childMerged = mergeRawObjectsConservatively(
                        [
                            { ...existing, ...(prevMeta.dateIso ? { resolutionDate: existing.resolutionDate ?? prevMeta.dateIso } : {}) },
                            { ...val, ...(incomingMeta.dateIso ? { resolutionDate: val.resolutionDate ?? incomingMeta.dateIso } : {}) },
                        ],
                        opts
                    );
                    if (!('resolutionDate' in existing) && !('resolutionDate' in val) && childMerged.resolutionDate) {
                        delete childMerged.resolutionDate;
                    }
                    merged[key] = childMerged;
                    if (
                        (incomingMeta.dateMs ?? -Infinity) >= (prevMeta.dateMs ?? -Infinity) ||
                        incomingMeta.isAmendment
                    ) {
                        fieldMeta.set(key, incomingMeta);
                    }
                } else if (!(key in merged) || isEmptyRawScalar(existing)) {
                    merged[key] = mergeRawObjectsConservatively([val], opts);
                    fieldMeta.set(key, incomingMeta);
                }
                continue;
            }

            if (!(key in merged) || (isEmptyRawScalar(existing) && !isEmptyRawScalar(val))) {
                merged[key] = val;
                fieldMeta.set(key, incomingMeta);
                continue;
            }

            if (!isEmptyRawScalar(val)) {
                const existingMeta = fieldMeta.get(key) ?? extractChronologicalSignal({}, 0);
                const isBool = typeof val === 'boolean' && typeof existing === 'boolean';
                if (shouldIncomingSupersede(existingMeta, incomingMeta, key, isBool)) {
                    if (existing !== val) {
                        recordSupersede(key, existing, val, existingMeta, incomingMeta);
                    }
                    merged[key] = val;
                    fieldMeta.set(key, incomingMeta);
                }
            }
        }
    }

    if (supersedes.length > 0) {
        merged.supersedes = supersedes;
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
        merged.dynamicSections = deduplicateObjectsBySignature(
            merged.dynamicSections,
            (s) => `${normSig(s?.kind)}|${normSig(s?.heading)}`
        );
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
        merged.tables = deduplicateObjectsBySignature(
            merged.tables,
            (t) => `${normSig(t?.title)}|${Array.isArray(t?.headers) ? t.headers.map(normSig).join(',') : ''}`
        );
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
        merged.concessionsCovered = deduplicateObjectsBySignature(
            merged.concessionsCovered,
            (c) => `${normSig(c?.concessionName)}|${normSig(c?.rolNacionalMinero)}`
        );
    }
    if (Array.isArray(merged.concessionVerticesUtm)) {
        merged.concessionVerticesUtm = deduplicateObjectsBySignature(
            merged.concessionVerticesUtm,
            (v) => `${normSig(v?.label)}|${Math.round(Number(v?.eastingM || 0))}|${Math.round(Number(v?.northingM || 0))}`
        );
    }
    if (isPlainObjectRecord(merged.locationHints) && Array.isArray(merged.locationHints.utmVertices)) {
        merged.locationHints = {
            ...merged.locationHints,
            utmVertices: deduplicateObjectsBySignature(
                merged.locationHints.utmVertices,
                (v) => `${normSig(v?.label)}|${Math.round(Number(v?.eastingM || 0))}|${Math.round(Number(v?.northingM || 0))}`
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
            {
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
            },
            params.zodSchema
        );
        return { data, usedSegmentedWindows: false };
    }

    const effectiveWindowSize = params.windowSize ?? SEGMENTED_PDF_WINDOW_PAGES;
    const effectiveOverlap = params.overlap ?? SEGMENTED_PDF_OVERLAP_PAGES;

    const windows = await buildSegmentedPdfWindows({
        pdfBuffer: params.pdfBuffer,
        pages: params.pages,
        tokenizer: params.tokenizer,
        windowSize: effectiveWindowSize,
        overlap: effectiveOverlap,
        gcsUri: params.gcsUri,
    });

    const failedWindowRanges: WindowExecutionStats['failedWindowRanges'] = [];
    const digestedPagesSet = new Set<number>();
    const failedPagesSet = new Set<number>();
    const orderedOutputs: Array<Record<string, any> | null> = new Array(windows.length).fill(null);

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
                    {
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
                    },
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

export {
    DynamicContractFactSchema,
    DynamicCrossCheckFlagSchema,
    DynamicExtractedDeadlineSchema,
    EnamiPadronModalitySchema,
    EvidenceRefSchema,
    ExploitationTitleTypeSchema,
    InstrumentConcessionCoveredSchema,
    TgrDocumentSubtypeSchema,
};
