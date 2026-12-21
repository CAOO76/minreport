import {
    ExploitationTitleTypeSchema,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type EnamiPadronModality,
    type EvidenceRef,
} from '../../../contracts/mining-projects.contracts';
import {
    addMonthsPreservingEnd,
    addYearsPreservingLeap,
    daysInMonth,
    extractRelativeDurationFromText,
    parseChileanDateToIso,
    parseChileanDecimalNumber,
    type TemporalAnchorKind,
} from '../ChileanLegalDateParser';

export type MiningExtractionSanitizeMode =
    | 'LEGAL_REGULATORY_KYC'
    | 'HYBRID_THIRD_PARTY_CONTRACT'
    | 'HYBRID_SERNAGEOMIN_INSTRUMENT'
    | 'DYNAMIC_OFFTAKE_DIGEST'
    | 'CLARIFICATION_DOCUMENT';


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

export function isEmptyRawScalar(val: unknown): boolean {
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
        decimalMode?: 'EXACT_DECIMAL' | 'CHILEAN_THOUSANDS';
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
        s = s.replace(
            /(?:toneladas\/mes|ton\/mes|t\/mes|tpm|tms|hectareas|hectarea|has\.?|ha\.?|m\.?s\.?n\.?m\.?|msnm|mts\.?|m\.?|pertenencias|pertenencia|pert\.?|clp|usd|uf|utm|meses|mes|anos|ano|%|sur|norte|s|n)$/i,
            ''
        );
        if (!s) return undefined;

        const n = parseChileanDecimalNumber(s, {
            decimalMode: opts?.decimalMode,
            allowThousandsDot: opts?.allowThousandsDot,
        });
        if (n !== null && Number.isFinite(n)) {
            parsed = n;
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
    return normalizeIsoDateString(str);
}

export function normalizeIsoDateOrNull(raw?: string | null): string | null {
    const clean = String(raw || '').trim();
    if (!clean) return null;
    const parsed = parseChileanDateToIso(clean);
    if (parsed) return parsed;
    const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
        const year = Number(match[1]);
        const month = Number(match[2]);
        const day = Number(match[3]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)) {
            return `${match[1]}-${match[2]}-${match[3]}`;
        }
    }
    return null;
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

export function parseRelativeTermRuleMetadata(
    relativeTermRule: string | null | undefined
): {
    amount: number;
    unit: 'years' | 'months';
    renewable: boolean;
    anchorKind: TemporalAnchorKind | null;
} | null {
    if (!relativeTermRule) return null;
    const match = extractRelativeDurationFromText(relativeTermRule);
    if (!match) return null;
    return {
        amount: match.amount,
        unit: match.unit,
        renewable: match.renewable,
        anchorKind: match.anchorKind,
    };
}

export function deriveEndDateFromRelativeRule(
    startDateIso: string | null | undefined,
    relativeTermRule: string | null | undefined,
    opts?: {
        notificationDate?: string | null;
        inscriptionDate?: string | null;
    }
): string | null {
    if (!relativeTermRule) return null;
    const match = extractRelativeDurationFromText(relativeTermRule);
    if (!match) return null;

    let anchorIso: string | null = null;
    if (match.anchorKind === 'NOTIFICATION' || match.fromNotification) {
        anchorIso = parseChileanDateToIso(opts?.notificationDate) ?? null;
        if (!anchorIso) return null; // fail-closed: nunca caer a startDateIso/resolutionDate
    } else if (match.anchorKind === 'INSCRIPTION') {
        anchorIso = parseChileanDateToIso(opts?.inscriptionDate) ?? null;
        if (!anchorIso) return null; // fail-closed
    } else {
        anchorIso = parseChileanDateToIso(startDateIso) ?? null;
        if (!anchorIso) return null;
    }

    if (match.unit === 'months') {
        return addMonthsPreservingEnd(anchorIso, Math.round(match.amount));
    }
    return addYearsPreservingLeap(anchorIso, match.amount);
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
    if (norm === 'DECLARACION_MINERA' || norm === 'DM' || norm.includes('DECLARACION MINERA')) {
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
    if (norm === 'DECLARACION_MINERA' || norm === 'DM' || norm === 'RES_SERNAGEOMIN_DM' || norm.includes('DECLARACION MINERA')) {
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
        if (!s) continue;
        const key = stripAccentsUpper(s).replace(/\s+/g, ' ');
        if (!seen.has(key)) {
            if (out.length >= maxItems) {
                if (collectionName) recordTruncatedCollection(truncatedCollections, collectionName);
                break;
            }
            seen.add(key);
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
        const isPrivateEconomic = coerceBooleanValue(item.isPrivateEconomic);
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
        if (isPrivateEconomic !== undefined) clean.isPrivateEconomic = isPrivateEconomic;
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

export interface CanonicalConcessionCoveredItem {
    concessionName: string;
    rolNacionalMinero?: string;
    surfaceHa?: number | null;
    expiryDate?: string | null;
    sourcePage?: number | null;
}

export function normalizeConcessionNameCanonical(raw?: string | null): string {
    const base = stripAccentsUpper(raw);
    if (!base) return '';
    let s = base;
    let prev = '';
    while (s !== prev) {
        prev = s;
        s = s
            .replace(
                /^(?:CONCESION(?:ES)?(?:\s+MINERA(?:S)?)?(?:\s+DE\s+(?:EXPLOTACION|EXPLORACION))?|PERTENENCIA(?:S)?(?:\s+MINERA(?:S)?)?|MINA(?:S)?)\b[\s:.\-–—"]*/i,
                ''
            )
            .trim();
    }
    s = s
        .replace(/["'`“”‘’()[\]{},.;:]+/g, ' ')
        .replace(/\s*[-–—/]\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return s || base.replace(/[^A-Z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function normalizeCompactRolNacional(raw?: string | null): string {
    const s = stripAccentsUpper(raw);
    if (!s) return '';
    return s.replace(/[\s\-–—./_]+/g, '');
}

/**
 * Canonicaliza y fusiona entradas de `concessionsCovered[]`:
 * - Normaliza nombres (`stripAccentsUpper`, sin prefijos `MINA`/`PERTENENCIA(S)`/`CONCESION` ni puntuación redundante)
 *   y ROL compacto (sin guiones/espacios).
 * - Fusiona entradas que coincidan por ROL canónico o donde una entrada sin ROL coincida por nombre canónico
 *   con otra (con o sin ROL), conservando el registro más completo (`rolNacionalMinero`, `surfaceHa`, `expiryDate`, `sourcePage`).
 */
export function canonicalizeConcessionsCovered<T extends CanonicalConcessionCoveredItem>(
    items: readonly T[]
): T[] {
    if (!Array.isArray(items) || items.length === 0) return [];
    const entries: Array<{ item: T; canonName: string; compactRol: string }> = [];

    const mergeInto = (
        targetEntry: { item: T; canonName: string; compactRol: string },
        incoming: T,
        incomingCanonName: string,
        incomingCompactRol: string
    ) => {
        const target = targetEntry.item;
        const targetHadRol = Boolean(targetEntry.compactRol);
        // Preferir ROL con formato oficial (ej. con guiones) si el destino no tiene o viene compacto
        if (incoming.rolNacionalMinero) {
            if (
                !target.rolNacionalMinero ||
                (incoming.rolNacionalMinero.includes('-') && !target.rolNacionalMinero.includes('-'))
            ) {
                target.rolNacionalMinero = incoming.rolNacionalMinero;
            }
            if (!targetEntry.compactRol && incomingCompactRol) {
                targetEntry.compactRol = incomingCompactRol;
            }
        }
        // Conservar el nombre más descriptivo cuando el destino carecía de ROL y el entrante sí lo aporta
        if (
            incoming.concessionName &&
            (!target.concessionName ||
                (!targetHadRol &&
                    incomingCompactRol &&
                    incoming.concessionName.length > target.concessionName.length))
        ) {
            target.concessionName = incoming.concessionName;
        }
        if (!targetEntry.canonName && incomingCanonName) {
            targetEntry.canonName = incomingCanonName;
        }
        if (
            (target.surfaceHa === undefined || target.surfaceHa === null) &&
            typeof incoming.surfaceHa === 'number' &&
            Number.isFinite(incoming.surfaceHa)
        ) {
            target.surfaceHa = incoming.surfaceHa;
        }
        if (!target.expiryDate && incoming.expiryDate) {
            target.expiryDate = incoming.expiryDate;
        }
        if (
            (target.sourcePage === undefined || target.sourcePage === null) &&
            typeof incoming.sourcePage === 'number' &&
            incoming.sourcePage >= 1
        ) {
            target.sourcePage = incoming.sourcePage;
        }
    };

    for (const rawItem of items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const concessionName = coerceOptionalString(rawItem.concessionName, 180);
        if (!concessionName) continue;
        const clone = { ...rawItem, concessionName } as T;
        const canonName = normalizeConcessionNameCanonical(concessionName);
        const compactRol = normalizeCompactRolNacional(clone.rolNacionalMinero);

        let match: { item: T; canonName: string; compactRol: string } | undefined;

        if (compactRol) {
            match = entries.find((e) => e.compactRol && e.compactRol === compactRol);
            if (!match && canonName) {
                match = entries.find((e) => e.canonName === canonName && !e.compactRol);
            }
        } else if (canonName) {
            const nameMatches = entries.filter((e) => e.canonName === canonName);
            if (nameMatches.length === 1) {
                match = nameMatches[0];
            } else if (nameMatches.length > 1) {
                match = nameMatches.find((e) => !e.compactRol);
            }
        }

        if (match) {
            mergeInto(match, clone, canonName, compactRol);
        } else {
            entries.push({ item: clone, canonName, compactRol });
        }
    }

    return entries.map((e) => e.item);
}

export function sanitizeConcessionsCoveredArray(
    raw: unknown,
    truncatedCollections?: string[],
    collectionName: string = 'concessionsCovered'
): Array<CanonicalConcessionCoveredItem> {
    if (!Array.isArray(raw)) return [];
    const sanitized: Array<CanonicalConcessionCoveredItem> = [];
    for (const item of raw) {
        if (typeof item === 'string') {
            const name = coerceOptionalString(item, 180);
            if (name) {
                sanitized.push({ concessionName: name });
            }
            continue;
        }
        if (!isPlainObjectRecord(item)) continue;
        const concessionName = coerceOptionalString(item.concessionName ?? item.name, 180);
        if (!concessionName) continue;
        const rolNacionalMinero = coerceOptionalString(item.rolNacionalMinero ?? item.rol, 64);
        const surfaceHa = coerceNumberValue(item.surfaceHa, { nonnegative: true, max: 1_000_000 });
        const expiryDate = normalizeIsoDateString(item.expiryDate);
        const sourcePage = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        sanitized.push({
            concessionName,
            ...(rolNacionalMinero ? { rolNacionalMinero } : {}),
            ...(surfaceHa !== undefined ? { surfaceHa } : {}),
            ...(expiryDate !== undefined ? { expiryDate } : {}),
            ...(sourcePage !== undefined ? { sourcePage } : {}),
        });
    }
    const canonical = canonicalizeConcessionsCovered(sanitized);
    if (canonical.length > 60) {
        recordTruncatedCollection(truncatedCollections, collectionName);
        return canonical.slice(0, 60);
    }
    return canonical;
}

