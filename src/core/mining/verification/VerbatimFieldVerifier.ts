import { z } from 'zod';
import {
    addMonthsPreservingEnd,
    addYearsPreservingLeap,
    extractRelativeDurationFromText,
    parseChileanDateToIso,
    parseChileanDecimalNumber,
    parseSpanishInteger,
    sanitizeOcrDateText,
} from '../ChileanLegalDateParser';
import {
    createEphemeralLegalTokenizer,
} from '../../privacy/ConfidentialityAirlockService';
import {
    type AIInferenceRequest,
    ResilientAIClient,
    Type,
} from '../../resilient-ai-client';
import { validateChileanRut } from '../../../utils/taxIdValidator';

/**
 * Verificador determinista + segunda pasada focalizada sobre `verbatimExcerpt`
 * para campos críticos de faenas mineras (Ola 5).
 *
 * Reglas:
 * - Solo invoca el modelo en campos críticos (`expiryDate`, `authorizedMonthlyTpm`,
 *   `ownerTaxId`, `rolNacionalMinero`, montos CLP/USD) cuando la confianza real sea
 *   `< 0.80` o `null` y exista `verbatimExcerpt` no vacío.
 * - Ejecuta siempre una comprobación determinista previa (costo 0) y combina
 *   resultados en modo fail-closed.
 * - Tokeniza PII chilena de forma efímera (Ley N° 21.719) y desactiva búsqueda web
 *   externa (`useGoogleSearch: false`, `thinkingLevel: 'low'`).
 */

export const CRITICAL_CONFIDENCE_THRESHOLD = 0.8;

export type CriticalFieldKind =
    | 'expiryDate'
    | 'authorizedMonthlyTpm'
    | 'ownerTaxId'
    | 'rolNacionalMinero'
    | 'monetaryAmount'
    | 'usefulLifeYears'
    | 'surfaceHa';

export type VerificationSkipReason =
    | 'NOT_CRITICAL'
    | 'CONFIDENCE_SUFFICIENT'
    | 'MISSING_EXCERPT';

export type VerificationVerdict =
    | 'SKIPPED'
    | 'CONFIRMED'
    | 'DISCREPANCY'
    | 'INSUFFICIENT_EVIDENCE';

export type DeterministicCheckStatus =
    | 'MATCH'
    | 'MISMATCH'
    | 'INVALID_FORMAT'
    | 'INDETERMINATE';

export interface VerbatimCandidateField {
    fieldPath: string;
    label?: string;
    value: string;
    unit?: string | null;
    sourcePage?: number | null;
    verbatimExcerpt?: string | null;
    /** Confianza real reportada por la extracción (`null` cuando no fue declarada). */
    confidence: number | null;
}

export interface DeterministicCheckResult {
    kind: CriticalFieldKind;
    status: DeterministicCheckStatus;
    reasonCode: string;
    normalizedValue: string | null;
    matchedExcerptToken: string | null;
    detectedCurrency?: 'CLP' | 'USD' | null;
}

export const VerbatimModelVerdictSchema = z.object({
    verdict: z.enum(['CONFIRMED', 'DISCREPANCY', 'INSUFFICIENT_EVIDENCE']),
    excerptSupportsValue: z.boolean(),
    suggestedValue: z.string().trim().max(240).nullable().optional(),
    rationale: z.string().trim().max(400),
});

export type VerbatimModelVerdict = z.infer<typeof VerbatimModelVerdictSchema>;

export interface VerbatimModelInvokerInput {
    request: AIInferenceRequest;
    schema: typeof VerbatimModelVerdictSchema;
    fieldKind: CriticalFieldKind;
    fieldPath: string;
}

export type VerbatimModelInvoker = (
    input: VerbatimModelInvokerInput
) => Promise<VerbatimModelVerdict>;

export interface VerbatimFieldVerifierOptions {
    tenantId: string;
    confidenceThreshold?: number;
    modelInvoker?: VerbatimModelInvoker;
    isEduSandbox?: boolean;
    countryCode?: string;
}

export interface VerbatimVerificationResult {
    fieldPath: string;
    fieldKind: CriticalFieldKind | null;
    verdict: VerificationVerdict;
    triggered: boolean;
    modelCalled: boolean;
    skipReason: VerificationSkipReason | null;
    requiresManualReview: boolean;
    deterministicCheck: DeterministicCheckResult | null;
    modelVerdict: VerbatimModelVerdict | null;
    suggestedValue: string | null;
    reasonCode: string;
    rationale: string;
}

const VERBATIM_RESPONSE_SCHEMA = {
    type: Type.OBJECT,
    properties: {
        verdict: {
            type: Type.STRING,
            enum: ['CONFIRMED', 'DISCREPANCY', 'INSUFFICIENT_EVIDENCE'],
        },
        excerptSupportsValue: { type: Type.BOOLEAN },
        suggestedValue: { type: Type.STRING, nullable: true },
        rationale: { type: Type.STRING },
    },
    required: ['verdict', 'excerptSupportsValue', 'rationale'],
};

const MONETARY_FIELD_NAME_REGEX =
    /(?:amount|monto|totalpagado|pagadoclp|sancion|art149|tariff|tarifa|price|precio|canon|renta|garantia|multa|anticipo|valueclp|valueusd|feeclp|feeusd|clp|usd)/i;

const MONETARY_UNIT_REGEX = /\b(?:CLP|USD|US\$|PESOS?\s+CHILENOS?|D[OÓ]LARES?)\b|\$/i;

const CLP_MARKER_REGEX = /\bCLP\b|PESOS?\s+CHILENOS?|\$(?!\s*(?:US|USD))/i;
const USD_MARKER_REGEX = /\bUSD\b|\bUS\s*\$|\bU\.S\.\s*\$|D[OÓ]LAR(?:ES)?/i;

const SPANISH_DATE_PHRASE_REGEX =
    /\b(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre|ene|feb|mar|abr|may|jun|jul|ago|sep|sept|oct|nov|dic)\.?\s+(?:de|del)(?:\s+a[nñ]o)?\s+(\d{2,4})\b/gi;

const SPANISH_WORD_DATE_PHRASE_REGEX =
    /\b((?:un|uno|primero|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|diecis[eé]is|diecisiete|dieciocho|diecinueve|veinte|veinti(?:uno|un|d[oó]s|tr[eé]s|cuatro|cinco|s[eé]is|siete|ocho|nueve)|treinta(?:\s+y\s+uno)?))\s+(?:d[ií]as\s+del\s+mes\s+de|de)\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\s+(?:de|del)(?:\s+a[nñ]o)?\s+((?:dos\s*mil|mil\s+novecientos)(?:\s+[a-záéíóúñ]+){0,4}|\d{4})\b/gi;

const NOTARIAL_STAMP_DATE_REGEX =
    /\b([0-9OlI]{1,2})\.?\s+(ene|feb|mar|abr|may|jun|jul|ago|sep|sept|set|oct|nov|dic)\.?\s+([0-9OlI]{2,4})\b/gi;

const NUMERIC_DATE_REGEX = /\b([0-9OlI]{4}-[0-9OlI]{1,2}-[0-9OlI]{1,2}|[0-9OlI]{1,2}[\/.-][0-9OlI]{1,2}[\/.-][0-9OlI]{2,4})\b/g;

const RUT_CANDIDATE_REGEX = /\b(\d{1,2}\.?\d{3}\.?\d{3}-[\dkK])\b/g;

const ROL_CANDIDATE_REGEX = /\b(\d{3,6}[\s.-]?\d{3,5}-[\dkK0-9])\b/gi;

const NUMBER_TOKEN_REGEX = /\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?/g;

function normalizeTextForComparison(raw: string): string {
    return String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toUpperCase();
}

function normalizeRolKey(raw: string): string {
    return String(raw || '')
        .toUpperCase()
        .replace(/[\s.]/g, '')
        .replace(/^0+/, '');
}

function normalizeRolCompactDigits(raw: string): string {
    return String(raw || '')
        .toUpperCase()
        .replace(/[\s.-]/g, '')
        .replace(/^0+/, '');
}

function detectCurrencyCode(text: string): 'CLP' | 'USD' | null {
    const hasUsd = USD_MARKER_REGEX.test(text);
    const hasClp = CLP_MARKER_REGEX.test(text);
    if (hasUsd && !hasClp) return 'USD';
    if (hasClp && !hasUsd) return 'CLP';
    return null;
}

const RUT_VALUE_SHAPE_REGEX = /\b\d{1,2}\.?\d{3}\.?\d{3}-[\dkK0-9]\b|^\d{7,8}-?[\dkK]$/;
const DURATION_VALUE_SHAPE_REGEX =
    /^(?:\d+(?:[.,]\d+)?|un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|quince|veinte|treinta|cuarenta|cincuenta|sesenta)\s*(?:a[ñn]os?|mes(?:es)?)$/i;

/**
 * Clasifica si un campo pertenece a la lista estricta de campos críticos verificables.
 * Soporta tanto rutas camelCase canónicas como etiquetas/rutas en español emitidas en `criticalFacts[]`.
 */
export function classifyCriticalFieldKind(
    field: Pick<VerbatimCandidateField, 'fieldPath' | 'label' | 'unit' | 'value'>
): CriticalFieldKind | null {
    const pathClean = String(field.fieldPath || '').trim();
    const leaf = (pathClean.split('.').pop() || pathClean).replace(/\[\d+\]/g, '');
    const leafLower = leaf.toLowerCase();
    const pathLower = pathClean.toLowerCase();
    const unitText = String(field.unit || '');
    const labelText = String(field.label || '');
    const valueText = String(field.value || '').trim();
    const normContext = normalizeTextForComparison(`${pathClean} ${labelText}`);
    const normLeaf = normalizeTextForComparison(leaf);

    // 1. Rutas canónicas de fechas críticas
    if (
        leafLower === 'expirydate' ||
        leafLower === 'verifiedeffectiveexpirydate' ||
        leafLower === 'contractenddate' ||
        leafLower === 'periodenddate' ||
        leafLower === 'duedate' ||
        leafLower === 'closureplanexpirydate' ||
        leafLower === 'closureplanresolutiondate' ||
        leafLower === 'closureplanauditduedate' ||
        leafLower === 'enddate' ||
        leafLower === 'enamiexpirydate' ||
        leafLower === 'effectiveto' ||
        leafLower === 'resolutiondate' ||
        leafLower === 'notificationdate' ||
        leafLower === 'cdvissuedate' ||
        leafLower === 'legalreppowersexpirydate' ||
        pathLower.endsWith('.expirydate') ||
        pathLower.endsWith('.enddate') ||
        pathLower.endsWith('.closureplanexpirydate') ||
        pathLower.endsWith('.enamiexpirydate') ||
        pathLower.endsWith('.resolutiondate') ||
        pathLower.endsWith('.notificationdate') ||
        pathLower.endsWith('.verifiedeffectiveexpirydate')
    ) {
        return 'expiryDate';
    }

    // 2. Vida útil (canónico y español)
    if (
        leafLower === 'usefullifeyears' ||
        leafLower === 'closureplanusefullifeyears' ||
        pathLower.endsWith('.usefullifeyears') ||
        pathLower.endsWith('.closureplanusefullifeyears') ||
        /\bVIDA\s+UTIL\b/.test(normContext) ||
        /\bANOS\s+DE\s+VIDA\s+UTIL\b/.test(normContext)
    ) {
        if (parseChileanDateToIso(valueText) !== null) {
            return 'expiryDate';
        }
        return 'usefulLifeYears';
    }

    // 3. RUT / Tax ID (canónico y español, antes de ROL para no confundir Rol Único Tributario)
    if (
        leafLower === 'ownertaxid' ||
        leafLower === 'registeredownertaxid' ||
        leafLower === 'operatortaxid' ||
        leafLower === 'grantortaxid' ||
        leafLower === 'reptaxid' ||
        leafLower === 'ownerrut' ||
        leafLower === 'taxid' ||
        pathLower.endsWith('.ownertaxid') ||
        pathLower.endsWith('.taxid') ||
        /\bR\.?U\.?T\.?\b/.test(normContext) ||
        /\bROL\s+UNICO\s+TRIBUTARIO\b/.test(normContext) ||
        (/\bTITULAR\b/.test(normContext) &&
            (/\b(?:RUT|TAXID|TRIBUTARI[OA])\b/.test(normContext) || RUT_VALUE_SHAPE_REGEX.test(valueText)))
    ) {
        return 'ownerTaxId';
    }

    // 4. ROL Nacional Minero (canónico y español)
    if (
        leafLower === 'rolnacionalminero' ||
        leafLower === 'rolminero' ||
        pathLower.includes('rolnacionalminero') ||
        /\bROL\s+NACIONAL(?:\s+MINERO)?\b/.test(normContext) ||
        /\bROL\s+MINERO\b/.test(normContext)
    ) {
        return 'rolNacionalMinero';
    }

    // 5. Montos monetarios (evaluar antes de TPM/TMS para que tarifas "USD/TMS" clasifiquen como monto)
    const hasMonetaryUnit =
        MONETARY_UNIT_REGEX.test(unitText) ||
        /\b(?:CLP|USD|US\$)\b/i.test(valueText) ||
        /\b(?:CLP|USD|US\$)\b/i.test(labelText);

    if (hasMonetaryUnit || MONETARY_FIELD_NAME_REGEX.test(leafLower)) {
        if (hasMonetaryUnit || parseChileanDecimalNumber(valueText) !== null) {
            return 'monetaryAmount';
        }
    }

    // 6. Capacidad / Tonelaje / Cuota mensual (TPM / TMS)
    if (
        leafLower === 'authorizedmonthlytpm' ||
        leafLower === 'monthlytpm' ||
        leafLower === 'authorizedmonthlytms' ||
        leafLower === 'monthlytms' ||
        leafLower === 'monthlyvolumelimittms' ||
        leafLower === 'committedmonthlytms' ||
        leafLower === 'newmonthlytpm' ||
        pathLower.includes('authorizedmonthlytpm') ||
        pathLower.includes('authorizedmonthlytms') ||
        pathLower.includes('monthlyvolumelimittms') ||
        /\b(?:CAPACIDAD|TONELAJE|CUOTA\s+MENSUAL|CUPO\s+(?:MENSUAL|ENAMI|AUTORIZADO|TMS)|VOLUMEN\s+MENSUAL|EXTRACCION\s+MENSUAL|PRODUCCION\s+MENSUAL|LIMITE\s+MENSUAL)\b/.test(
            normContext
        ) ||
        /\b(?:TPM|TMS|T\/MES|TON\/MES)\b/i.test(unitText)
    ) {
        return 'authorizedMonthlyTpm';
    }

    // 7. Superficie en hectáreas (`surfaceHa` / español)
    if (
        leafLower === 'surfaceha' ||
        leafLower === 'hectares' ||
        leafLower === 'hectareas' ||
        pathLower.endsWith('.surfaceha') ||
        /\b(?:SUPERFICIE|HECTAREAS?|CABIDA)\b/.test(normContext) ||
        /^(?:HA|HAS\.?|HECTAREAS?)$/i.test(unitText.trim())
    ) {
        return 'surfaceHa';
    }

    // 8. Fechas / vigencia / resolución / plan de cierre en español
    if (
        /\bFECHA\s+(?:DE\s+)?(?:VENCIMIENTO|TERMINO|EXPIRACION|CADUCIDAD|RESOLUCION|NOTIFICACION|EMISION|PAGO|VIGENCIA|CIERRE|AUDITORIA)\b/.test(
            normContext
        ) ||
        /\bVENCIMIENTO\b/.test(normContext)
    ) {
        return 'expiryDate';
    }

    if (/\b(?:VIGENCIA|PLAZO\s+(?:MAXIMO|DE\s+VIGENCIA|DE\s+TERMINO|LIMITE|CONTRACTUAL))\b/.test(normContext)) {
        if (parseChileanDateToIso(valueText) === null && DURATION_VALUE_SHAPE_REGEX.test(valueText)) {
            return 'usefulLifeYears';
        }
        return 'expiryDate';
    }

    if (/\b(?:PLAN\s+DE\s+CIERRE|RESOLUCION)\b/.test(normContext)) {
        if (/\b(?:FECHA|VENCIMIENTO|VIGENCIA|PLAZO|TERMINO|AUDITORIA)\b/.test(normContext)) {
            if (parseChileanDateToIso(valueText) === null && DURATION_VALUE_SHAPE_REGEX.test(valueText)) {
                return 'usefulLifeYears';
            }
            return 'expiryDate';
        }
        if (parseChileanDateToIso(valueText) !== null) {
            return 'expiryDate';
        }
        if (DURATION_VALUE_SHAPE_REGEX.test(valueText) && /\bPLAN\s+DE\s+CIERRE\b/.test(normLeaf)) {
            return 'usefulLifeYears';
        }
    }

    return null;
}

function extractIsoDatesFromExcerpt(excerpt: string): Array<{ raw: string; iso: string }> {
    const results: Array<{ raw: string; iso: string }> = [];
    const seen = new Set<string>();
    const sanitized = sanitizeOcrDateText(excerpt);

    const push = (raw: string) => {
        const iso = parseChileanDateToIso(raw);
        if (iso && !seen.has(iso)) {
            seen.add(iso);
            results.push({ raw, iso });
        }
    };

    for (const m of sanitized.matchAll(SPANISH_WORD_DATE_PHRASE_REGEX)) {
        push(m[0]);
    }
    for (const m of sanitized.matchAll(SPANISH_DATE_PHRASE_REGEX)) {
        push(m[0]);
    }
    for (const m of sanitized.matchAll(NOTARIAL_STAMP_DATE_REGEX)) {
        push(m[0]);
    }
    for (const m of sanitized.matchAll(NUMERIC_DATE_REGEX)) {
        push(m[0]);
    }
    return results;
}

function extractNumericMentions(excerpt: string): Array<{ raw: string; value: number }> {
    const out: Array<{ raw: string; value: number }> = [];
    for (const m of excerpt.matchAll(NUMBER_TOKEN_REGEX)) {
        const raw = m[0];
        const parsed = parseChileanDecimalNumber(raw);
        if (parsed !== null && Number.isFinite(parsed)) {
            out.push({ raw, value: parsed });
        }
    }
    return out;
}

function extractRelativeDurationsFromExcerpt(
    excerpt: string
): Array<{ amount: number; unit: 'years' | 'months' }> {
    const out: Array<{ amount: number; unit: 'years' | 'months' }> = [];
    const seen = new Set<string>();
    const add = (amount: number, unit: 'years' | 'months') => {
        if (!Number.isFinite(amount) || amount <= 0 || amount > 200) return;
        const key = `${amount}|${unit}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({ amount, unit });
    };

    const variants = [
        excerpt,
        excerpt.replace(/\([^)]*\)/g, ' '),
        excerpt.replace(/[()]/g, ' '),
    ];
    for (const v of variants) {
        const direct = extractRelativeDurationFromText(v);
        if (direct) {
            add(direct.amount, direct.unit);
        }
        const sanitized = sanitizeOcrDateText(v);
        const tokenRegex =
            /\b(\d+(?:[.,]\d+)?|(?:ciento\s+)?(?:treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa)(?:\s+y\s+(?:un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve))?|veinti(?:uno|un|una|dos|tr[eé]s|cuatro|cinco|s[eé]is|siete|ocho|nueve)|dieci(?:s[eé]is|siete|ocho|nueve)|veinte|diez|once|doce|trece|catorce|quince|cien|un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\s+(a[ñn]os?|mes(?:es)?)\b/gi;
        for (const m of sanitized.matchAll(tokenRegex)) {
            const rawNum = m[1];
            const parsed =
                parseChileanDecimalNumber(rawNum, { decimalMode: 'EXACT_DECIMAL' }) ??
                parseSpanishInteger(rawNum);
            if (parsed !== null) {
                const unit = /^mes/i.test(m[2]) ? 'months' : 'years';
                add(parsed, unit);
            }
        }
    }
    return out;
}

function numbersMatchWithinTolerance(expected: number, candidate: number): boolean {
    const diff = Math.abs(expected - candidate);
    const tol = Math.max(0.01, Math.abs(expected) * 0.005);
    return diff <= tol;
}

function valuesMatchNormalized(rawA: string, rawB: string): boolean {
    const a = String(rawA || '').trim();
    const b = String(rawB || '').trim();
    if (!a || !b) return false;
    if (normalizeTextForComparison(a) === normalizeTextForComparison(b)) {
        return true;
    }

    const isoA = parseChileanDateToIso(a);
    const isoB = parseChileanDateToIso(b);
    if (isoA && isoB) {
        return isoA === isoB;
    }

    const cleanNumericCandidate = (s: string): number | null => {
        const stripped = s
            .replace(
                /\b(?:CLP|USD|US\$|TPM|TMS|T\/MES|TON\/MES|TONELADAS?\s*(?:POR\s*|\/)?\s*MES|HECT[AÁ]REAS?|HAS?\.?|A[ÑN]OS?|MESES?)\b|\$/gi,
                ''
            )
            .trim();
        if (!/^-?\d{1,3}(?:\.\d{3})+(?:,\d+)?$|^-?\d+(?:[.,]\d+)?$/.test(stripped)) {
            return null;
        }
        return parseChileanDecimalNumber(stripped);
    };

    const numA = cleanNumericCandidate(a);
    const numB = cleanNumericCandidate(b);
    if (numA !== null && numB !== null) {
        return Math.abs(numA - numB) <= 1e-6;
    }

    return false;
}

/**
 * Verificación determinista pura sobre `verbatimExcerpt` (0 tokens).
 */
export function runDeterministicExcerptCheck(
    field: VerbatimCandidateField,
    kind: CriticalFieldKind
): DeterministicCheckResult {
    const rawValue = String(field.value || '').trim();
    const excerpt = String(field.verbatimExcerpt || '').trim();

    if (!excerpt) {
        return {
            kind,
            status: 'INDETERMINATE',
            reasonCode: 'MISSING_EXCERPT',
            normalizedValue: null,
            matchedExcerptToken: null,
        };
    }

    if (kind === 'expiryDate') {
        const targetIso = parseChileanDateToIso(rawValue);
        if (!targetIso) {
            return {
                kind,
                status: 'INVALID_FORMAT',
                reasonCode: 'INVALID_EXPIRY_DATE_VALUE',
                normalizedValue: null,
                matchedExcerptToken: null,
            };
        }
        const excerptDates = extractIsoDatesFromExcerpt(excerpt);
        const exact = excerptDates.find((d) => d.iso === targetIso);
        if (exact) {
            return {
                kind,
                status: 'MATCH',
                reasonCode: 'EXPIRY_DATE_CONFIRMED_IN_EXCERPT',
                normalizedValue: targetIso,
                matchedExcerptToken: exact.raw,
            };
        }
        if (excerptDates.length > 0) {
            const durations = extractRelativeDurationsFromExcerpt(excerpt);
            for (const baseDate of excerptDates) {
                for (const dur of durations) {
                    const derivedIso =
                        dur.unit === 'months'
                            ? addMonthsPreservingEnd(baseDate.iso, Math.round(dur.amount))
                            : addYearsPreservingLeap(baseDate.iso, dur.amount);
                    if (derivedIso && derivedIso === targetIso) {
                        return {
                            kind,
                            status: 'MATCH',
                            reasonCode: 'EXPIRY_DATE_DERIVED_FROM_EXCERPT',
                            normalizedValue: targetIso,
                            matchedExcerptToken: `${baseDate.raw} + ${dur.amount} ${dur.unit}`,
                        };
                    }
                }
            }
            return {
                kind,
                status: 'MISMATCH',
                reasonCode: 'EXPIRY_DATE_EXCERPT_MISMATCH',
                normalizedValue: targetIso,
                matchedExcerptToken: excerptDates[0].raw,
            };
        }
        return {
            kind,
            status: 'INDETERMINATE',
            reasonCode: 'NO_EXPLICIT_DATE_IN_EXCERPT',
            normalizedValue: targetIso,
            matchedExcerptToken: null,
        };
    }

    if (kind === 'ownerTaxId') {
        const rutVal = validateChileanRut(rawValue);
        if (!rutVal.valid) {
            return {
                kind,
                status: 'INVALID_FORMAT',
                reasonCode: 'INVALID_CHILEAN_RUT_MOD11',
                normalizedValue: rutVal.normalized || null,
                matchedExcerptToken: null,
            };
        }
        const excerptRuts: Array<{ raw: string; normalized: string }> = [];
        for (const m of excerpt.matchAll(RUT_CANDIDATE_REGEX)) {
            const check = validateChileanRut(m[1]);
            if (check.valid) {
                excerptRuts.push({ raw: m[1], normalized: check.normalized });
            }
        }
        const match = excerptRuts.find((r) => r.normalized === rutVal.normalized);
        if (match) {
            return {
                kind,
                status: 'MATCH',
                reasonCode: 'RUT_MOD11_CONFIRMED_IN_EXCERPT',
                normalizedValue: rutVal.formatted,
                matchedExcerptToken: match.raw,
            };
        }
        if (excerptRuts.length > 0) {
            return {
                kind,
                status: 'MISMATCH',
                reasonCode: 'RUT_EXCERPT_MISMATCH',
                normalizedValue: rutVal.formatted,
                matchedExcerptToken: excerptRuts[0].raw,
            };
        }
        return {
            kind,
            status: 'INDETERMINATE',
            reasonCode: 'NO_VALID_RUT_IN_EXCERPT',
            normalizedValue: rutVal.formatted,
            matchedExcerptToken: null,
        };
    }

    if (kind === 'rolNacionalMinero') {
        const targetKey = normalizeRolKey(rawValue);
        const targetCompact = normalizeRolCompactDigits(rawValue);
        if (!targetKey || !/^\d{3,6}-?\d{3,5}-?[\dK]$/i.test(targetKey)) {
            return {
                kind,
                status: 'INVALID_FORMAT',
                reasonCode: 'INVALID_ROL_FORMAT',
                normalizedValue: targetKey || null,
                matchedExcerptToken: null,
            };
        }
        const candidates = Array.from(excerpt.matchAll(ROL_CANDIDATE_REGEX)).map((m) => m[1]);
        const matched = candidates.find(
            (c) =>
                normalizeRolKey(c) === targetKey ||
                normalizeRolCompactDigits(c) === targetCompact
        );
        if (matched) {
            return {
                kind,
                status: 'MATCH',
                reasonCode: 'ROL_CONFIRMED_IN_EXCERPT',
                normalizedValue: targetKey,
                matchedExcerptToken: matched,
            };
        }
        const normalizedExcerpt = normalizeTextForComparison(excerpt).replace(/[\s.]/g, '');
        if (normalizedExcerpt.includes(targetKey)) {
            return {
                kind,
                status: 'MATCH',
                reasonCode: 'ROL_CONFIRMED_IN_EXCERPT',
                normalizedValue: targetKey,
                matchedExcerptToken: targetKey,
            };
        }
        if (candidates.length > 0) {
            return {
                kind,
                status: 'MISMATCH',
                reasonCode: 'ROL_EXCERPT_MISMATCH',
                normalizedValue: targetKey,
                matchedExcerptToken: candidates[0],
            };
        }
        return {
            kind,
            status: 'INDETERMINATE',
            reasonCode: 'NO_ROL_IN_EXCERPT',
            normalizedValue: targetKey,
            matchedExcerptToken: null,
        };
    }

    // authorizedMonthlyTpm, usefulLifeYears, surfaceHa y monetaryAmount
    const cleanedNumStr = rawValue
        .replace(
            /\b(?:CLP|USD|US\$|TPM|TMS|T\/MES|TON\/MES|TONELADAS?\s*(?:POR\s*|\/)?\s*MES|HECT[AÁ]REAS?|HAS?\.?|A[ÑN]OS?|MESES?)\b|\$/gi,
            ''
        )
        .trim();
    const targetNum =
        parseChileanDecimalNumber(cleanedNumStr) ??
        (kind === 'usefulLifeYears' ? parseSpanishInteger(cleanedNumStr) : null);
    if (targetNum === null || !Number.isFinite(targetNum) || targetNum < 0) {
        return {
            kind,
            status: 'INVALID_FORMAT',
            reasonCode:
                kind === 'authorizedMonthlyTpm'
                    ? 'INVALID_TPM_NUMBER'
                    : kind === 'usefulLifeYears'
                    ? 'INVALID_USEFUL_LIFE_NUMBER'
                    : kind === 'surfaceHa'
                    ? 'INVALID_SURFACE_HA'
                    : 'INVALID_MONETARY_AMOUNT',
            normalizedValue: null,
            matchedExcerptToken: null,
            detectedCurrency: kind === 'monetaryAmount' ? detectCurrencyCode(`${field.unit || ''} ${rawValue}`) : null,
        };
    }

    const expectedCurrency =
        kind === 'monetaryAmount'
            ? detectCurrencyCode(`${field.fieldPath} ${field.unit || ''} ${field.label || ''} ${rawValue}`)
            : null;
    const excerptCurrency =
        kind === 'monetaryAmount' ? detectCurrencyCode(excerpt) : null;

    if (
        kind === 'monetaryAmount' &&
        expectedCurrency &&
        excerptCurrency &&
        expectedCurrency !== excerptCurrency
    ) {
        return {
            kind,
            status: 'MISMATCH',
            reasonCode: 'MONETARY_CURRENCY_MISMATCH',
            normalizedValue: String(targetNum),
            matchedExcerptToken: excerptCurrency,
            detectedCurrency: excerptCurrency,
        };
    }

    if (kind === 'usefulLifeYears') {
        const durations = extractRelativeDurationsFromExcerpt(excerpt);
        const matchedDuration = durations.find((d) =>
            d.unit === 'years'
                ? numbersMatchWithinTolerance(targetNum, d.amount)
                : numbersMatchWithinTolerance(targetNum * 12, d.amount)
        );
        if (matchedDuration) {
            return {
                kind,
                status: 'MATCH',
                reasonCode: 'USEFUL_LIFE_CONFIRMED_IN_EXCERPT',
                normalizedValue: String(targetNum),
                matchedExcerptToken: `${matchedDuration.amount} ${matchedDuration.unit}`,
                detectedCurrency: null,
            };
        }
    }

    const mentions = extractNumericMentions(excerpt);
    const matched = mentions.find((m) => numbersMatchWithinTolerance(targetNum, m.value));
    if (matched) {
        return {
            kind,
            status: 'MATCH',
            reasonCode:
                kind === 'authorizedMonthlyTpm'
                    ? 'TPM_CONFIRMED_IN_EXCERPT'
                    : kind === 'usefulLifeYears'
                    ? 'USEFUL_LIFE_CONFIRMED_IN_EXCERPT'
                    : kind === 'surfaceHa'
                    ? 'SURFACE_HA_CONFIRMED_IN_EXCERPT'
                    : 'AMOUNT_CONFIRMED_IN_EXCERPT',
            normalizedValue: String(targetNum),
            matchedExcerptToken: matched.raw,
            detectedCurrency: expectedCurrency || excerptCurrency,
        };
    }
    if (mentions.length > 0) {
        return {
            kind,
            status: 'MISMATCH',
            reasonCode:
                kind === 'authorizedMonthlyTpm'
                    ? 'TPM_EXCERPT_MISMATCH'
                    : kind === 'usefulLifeYears'
                    ? 'USEFUL_LIFE_EXCERPT_MISMATCH'
                    : kind === 'surfaceHa'
                    ? 'SURFACE_HA_EXCERPT_MISMATCH'
                    : 'AMOUNT_EXCERPT_MISMATCH',
            normalizedValue: String(targetNum),
            matchedExcerptToken: mentions[0].raw,
            detectedCurrency: expectedCurrency || excerptCurrency,
        };
    }
    return {
        kind,
        status: 'INDETERMINATE',
        reasonCode:
            kind === 'authorizedMonthlyTpm'
                ? 'NO_TPM_NUMBER_IN_EXCERPT'
                : kind === 'usefulLifeYears'
                ? 'NO_USEFUL_LIFE_IN_EXCERPT'
                : kind === 'surfaceHa'
                ? 'NO_SURFACE_HA_IN_EXCERPT'
                : 'NO_AMOUNT_IN_EXCERPT',
        normalizedValue: String(targetNum),
        matchedExcerptToken: null,
        detectedCurrency: expectedCurrency || excerptCurrency,
    };
}

function buildDefaultModelInvoker(): VerbatimModelInvoker {
    return async ({ request, schema }) => {
        const { data } = await ResilientAIClient.generateStructured(request, schema);
        return data;
    };
}

function assertValidTenantId(tenantId: string): string {
    const clean = String(tenantId || '').trim();
    if (!clean) {
        throw new Error('TENANT_ID_REQUIRED: VerbatimFieldVerifier requiere tenantId válido.');
    }
    return clean;
}

export class VerbatimFieldVerifier {
    private readonly tenantId: string;
    private readonly confidenceThreshold: number;
    private readonly modelInvoker: VerbatimModelInvoker;
    private readonly isEduSandbox: boolean;
    private readonly countryCode: string;

    constructor(options: VerbatimFieldVerifierOptions) {
        this.tenantId = assertValidTenantId(options.tenantId);
        this.confidenceThreshold =
            typeof options.confidenceThreshold === 'number' &&
            Number.isFinite(options.confidenceThreshold)
                ? options.confidenceThreshold
                : CRITICAL_CONFIDENCE_THRESHOLD;
        this.modelInvoker = options.modelInvoker || buildDefaultModelInvoker();
        this.isEduSandbox = Boolean(options.isEduSandbox);
        this.countryCode = (options.countryCode || 'CL').trim().toUpperCase();
    }

    /**
     * Evalúa si un campo debe disparar la segunda pasada verificadora.
     */
    public shouldVerify(field: VerbatimCandidateField): {
        shouldRun: boolean;
        kind: CriticalFieldKind | null;
        skipReason: VerificationSkipReason | null;
    } {
        const kind = classifyCriticalFieldKind(field);
        if (!kind) {
            return { shouldRun: false, kind: null, skipReason: 'NOT_CRITICAL' };
        }

        const excerpt = String(field.verbatimExcerpt || '').trim();
        if (!excerpt) {
            return { shouldRun: false, kind, skipReason: 'MISSING_EXCERPT' };
        }

        const hasSufficientConfidence =
            typeof field.confidence === 'number' &&
            Number.isFinite(field.confidence) &&
            field.confidence >= this.confidenceThreshold;

        if (hasSufficientConfidence) {
            return { shouldRun: false, kind, skipReason: 'CONFIDENCE_SUFFICIENT' };
        }

        return { shouldRun: true, kind, skipReason: null };
    }

    /**
     * Ejecuta verificación determinista + segunda pasada focalizada en un campo candidato.
     */
    public async verifyField(
        field: VerbatimCandidateField
    ): Promise<VerbatimVerificationResult> {
        const gate = this.shouldVerify(field);
        if (!gate.shouldRun || !gate.kind) {
            return {
                fieldPath: field.fieldPath,
                fieldKind: gate.kind,
                verdict: 'SKIPPED',
                triggered: false,
                modelCalled: false,
                skipReason: gate.skipReason,
                requiresManualReview: false,
                deterministicCheck: null,
                modelVerdict: null,
                suggestedValue: null,
                reasonCode: `SKIPPED_${gate.skipReason || 'NOT_APPLICABLE'}`,
                rationale: 'Campo omitido de segunda pasada por reglas de elegibilidad.',
            };
        }

        const deterministicCheck = runDeterministicExcerptCheck(field, gate.kind);

        // Cortocircuito 0-tokens: MATCH o INVALID_FORMAT determinista retornan sin gastar llamada LLM
        if (deterministicCheck.status === 'MATCH') {
            return {
                fieldPath: field.fieldPath,
                fieldKind: gate.kind,
                verdict: 'CONFIRMED',
                triggered: true,
                modelCalled: false,
                skipReason: null,
                requiresManualReview: false,
                deterministicCheck,
                modelVerdict: null,
                suggestedValue: null,
                reasonCode: deterministicCheck.reasonCode,
                rationale: 'Valor confirmado determinísticamente contra la cita literal.',
            };
        }
        if (deterministicCheck.status === 'INVALID_FORMAT') {
            return {
                fieldPath: field.fieldPath,
                fieldKind: gate.kind,
                verdict: 'DISCREPANCY',
                triggered: true,
                modelCalled: false,
                skipReason: null,
                requiresManualReview: true,
                deterministicCheck,
                modelVerdict: null,
                suggestedValue: null,
                reasonCode: deterministicCheck.reasonCode,
                rationale: 'Formato inválido detectado determinísticamente en campo crítico.',
            };
        }

        const tokenizer = createEphemeralLegalTokenizer();
        let modelVerdict: VerbatimModelVerdict | null = null;

        try {
            const safeValue = tokenizer.tokenize(String(field.value || '').trim()).tokenizedText;
            const safeExcerpt = tokenizer.tokenize(
                String(field.verbatimExcerpt || '').trim().slice(0, 800)
            ).tokenizedText;
            const safeUnit = field.unit ? tokenizer.tokenize(String(field.unit)).tokenizedText : 'N/A';

            const prompt = [
                'Verifica exclusivamente si la cita textual respalda el valor propuesto.',
                `Tipo de campo: ${gate.kind}`,
                `Ruta de campo: ${field.fieldPath}`,
                `Unidad declarada: ${safeUnit}`,
                `Valor propuesto: ${safeValue}`,
                `Resultado control determinista: ${deterministicCheck.status} (${deterministicCheck.reasonCode})`,
                `Cita literal (fuente): "${safeExcerpt}"`,
                'Responde solo con JSON válido según el esquema. No inventes datos ausentes en la cita.',
            ].join('\n');

            const request: AIInferenceRequest = {
                prompt,
                systemInstruction:
                    'Eres un verificador estricto de evidencia documental minera. Contrasta valor propuesto contra cita literal sin inferir ni alucinar datos externos. Ante discrepancia o duda, responde DISCREPANCY o INSUFFICIENT_EVIDENCE.',
                module: 'core',
                tenantId: this.tenantId,
                isEduSandbox: this.isEduSandbox,
                countryCode: this.countryCode,
                preferredTier: 'SECONDARY',
                thinkingLevel: 'low',
                useGoogleSearch: false,
                useUrlContext: false,
                dataClassification: 'TENANT_PRIVATE',
                bypassCache: true,
                temperature: 0,
                maxOutputTokens: 512,
                responseMimeType: 'application/json',
                responseSchema: VERBATIM_RESPONSE_SCHEMA,
            };
            ResilientAIClient.markRequestPreSanitized(request);

            const rawVerdict = await this.modelInvoker({
                request,
                schema: VerbatimModelVerdictSchema,
                fieldKind: gate.kind,
                fieldPath: field.fieldPath,
            });

            modelVerdict = {
                verdict: rawVerdict.verdict,
                excerptSupportsValue: Boolean(rawVerdict.excerptSupportsValue),
                suggestedValue:
                    typeof rawVerdict.suggestedValue === 'string' && rawVerdict.suggestedValue.trim()
                        ? tokenizer.rehydrateString(rawVerdict.suggestedValue.trim())
                        : null,
                rationale: tokenizer.rehydrateString(rawVerdict.rationale.trim()),
            };
        } finally {
            tokenizer.destroy();
        }

        // Combinación fail-closed: un fallo determinista real nunca se degrada a CONFIRMED.
        // Nota: MATCH e INVALID_FORMAT ya hicieron cortocircuito 0-tokens antes de invocar al modelo.
        const deterministicFailed = deterministicCheck.status === 'MISMATCH';

        let finalVerdict: VerificationVerdict;
        let reasonCode: string;
        if (deterministicFailed || modelVerdict.verdict === 'DISCREPANCY') {
            finalVerdict = 'DISCREPANCY';
            reasonCode = deterministicFailed
                ? deterministicCheck.reasonCode
                : 'MODEL_DETECTED_EXCERPT_DISCREPANCY';
        } else if (
            modelVerdict.verdict === 'CONFIRMED' &&
            modelVerdict.excerptSupportsValue
        ) {
            finalVerdict = 'CONFIRMED';
            reasonCode = 'MODEL_CONFIRMED_FROM_EXCERPT';
        } else {
            finalVerdict = 'INSUFFICIENT_EVIDENCE';
            reasonCode = 'EXCERPT_INSUFFICIENT_FOR_CONFIRMATION';
        }

        const suggestedValue =
            finalVerdict === 'DISCREPANCY'
                ? modelVerdict.suggestedValue || null
                : null;

        return {
            fieldPath: field.fieldPath,
            fieldKind: gate.kind,
            verdict: finalVerdict,
            triggered: true,
            modelCalled: true,
            skipReason: null,
            requiresManualReview: finalVerdict !== 'CONFIRMED',
            deterministicCheck,
            modelVerdict,
            suggestedValue,
            reasonCode,
            rationale: modelVerdict.rationale,
        };
    }

    /**
     * Verifica un lote de campos y devuelve tanto resultados completos como solo los que requieren revisión.
     */
    public async verifyFields(fields: VerbatimCandidateField[]): Promise<{
        results: VerbatimVerificationResult[];
        modelCallsExecuted: number;
        discrepancies: VerbatimVerificationResult[];
    }> {
        const results: VerbatimVerificationResult[] = [];
        for (const field of fields) {
            results.push(await this.verifyField(field));
        }
        return {
            results,
            modelCallsExecuted: results.filter((r) => r.modelCalled).length,
            discrepancies: results.filter((r) => r.verdict === 'DISCREPANCY'),
        };
    }

    /**
     * Adjudica un par de ventanas en conflicto usando evidencia `verbatimExcerpt` y fechas efectivas.
     * Devuelve `CONFIRMED` únicamente cuando existe certeza determinista o de modelo verificada;
     * ante cualquier ambigüedad o ausencia de credencial devuelve `AMBIGUOUS` (fail-closed).
     */
    public async verifyConflictingWindowPair(params: {
        field: string;
        existing: {
            value: string | null | undefined;
            effectiveDate?: string | null;
            sourcePage?: number | null;
            casSha256?: string | null;
            verbatimExcerpt?: string | null;
            isAmendment?: boolean;
        };
        incoming: {
            value: string | null | undefined;
            effectiveDate?: string | null;
            sourcePage?: number | null;
            casSha256?: string | null;
            verbatimExcerpt?: string | null;
            isAmendment?: boolean;
        };
        reason?: string;
        allowModelCall?: boolean;
    }): Promise<{
        verdict: 'CONFIRMED' | 'AMBIGUOUS';
        winner: 'EXISTING' | 'INCOMING' | null;
        reasonCode: string;
        rationale: string;
        modelCalled: boolean;
    }> {
        const exVal = String(params.existing.value ?? '').trim();
        const inVal = String(params.incoming.value ?? '').trim();

        if (exVal && inVal && valuesMatchNormalized(exVal, inVal)) {
            return {
                verdict: 'CONFIRMED',
                winner: 'EXISTING',
                reasonCode: 'VALUES_EQUAL',
                rationale: 'Ambos candidatos reportan el mismo valor normalizado.',
                modelCalled: false,
            };
        }

        const exEffIso = parseChileanDateToIso(params.existing.effectiveDate);
        const inEffIso = parseChileanDateToIso(params.incoming.effectiveDate);
        if (exEffIso && inEffIso && exEffIso !== inEffIso) {
            const exMs = Date.parse(`${exEffIso}T00:00:00.000Z`);
            const inMs = Date.parse(`${inEffIso}T00:00:00.000Z`);
            if (Number.isFinite(exMs) && Number.isFinite(inMs) && exMs !== inMs) {
                return {
                    verdict: 'CONFIRMED',
                    winner: inMs > exMs ? 'INCOMING' : 'EXISTING',
                    reasonCode: 'STRICT_EFFECTIVE_DATE_ORDER',
                    rationale: `Prevalece el documento con fecha efectiva más reciente (${inMs > exMs ? inEffIso : exEffIso}).`,
                    modelCalled: false,
                };
            }
        }

        const exExcerpt = String(params.existing.verbatimExcerpt || '').trim();
        const inExcerpt = String(params.incoming.verbatimExcerpt || '').trim();

        // Verificar soporte determinista SOLO si no es un conflicto estructural indefinido vs fecha
        // ni un empate entre dos citas textuales reales.
        const isIndefiniteConflict =
            params.reason === 'INDEFINITE_VS_END_DATE' ||
            /indefinid/i.test(exVal) ||
            /indefinid/i.test(inVal);
        if (!isIndefiniteConflict && (exExcerpt || inExcerpt)) {
            const exDates = exExcerpt ? extractIsoDatesFromExcerpt(exExcerpt).map((d) => d.iso) : [];
            const inDates = inExcerpt ? extractIsoDatesFromExcerpt(inExcerpt).map((d) => d.iso) : [];
            const exTargetIso = parseChileanDateToIso(exVal);
            const inTargetIso = parseChileanDateToIso(inVal);
            const exMatchesOwn = Boolean(exTargetIso && exDates.includes(exTargetIso));
            const inMatchesOwn = Boolean(inTargetIso && inDates.includes(inTargetIso));

            if (exMatchesOwn && !inMatchesOwn && !inExcerpt && !params.incoming.isAmendment) {
                return {
                    verdict: 'CONFIRMED',
                    winner: 'EXISTING',
                    reasonCode: 'DETERMINISTIC_EXCERPT_ONLY_EXISTING',
                    rationale: 'Solo el valor existente cuenta con respaldo textual literal verificable.',
                    modelCalled: false,
                };
            }
            if (inMatchesOwn && !exMatchesOwn && !exExcerpt && !params.existing.isAmendment) {
                return {
                    verdict: 'CONFIRMED',
                    winner: 'INCOMING',
                    reasonCode: 'DETERMINISTIC_EXCERPT_ONLY_INCOMING',
                    rationale: 'Solo el valor entrante cuenta con respaldo textual literal verificable.',
                    modelCalled: false,
                };
            }
        }

        if (params.allowModelCall === false || (!exExcerpt && !inExcerpt)) {
            return {
                verdict: 'AMBIGUOUS',
                winner: null,
                reasonCode: params.reason || 'MISSING_CONFLICT_CERTAINTY',
                rationale: 'Evidencia temporal insuficiente para adjudicar automáticamente entre ambos candidatos.',
                modelCalled: false,
            };
        }

        const tokenizer = createEphemeralLegalTokenizer();
        try {
            const safeExVal = tokenizer.tokenize(exVal || 'N/A').tokenizedText;
            const safeInVal = tokenizer.tokenize(inVal || 'N/A').tokenizedText;
            const safeExExc = tokenizer.tokenize(exExcerpt.slice(0, 600)).tokenizedText;
            const safeInExc = tokenizer.tokenize(inExcerpt.slice(0, 600)).tokenizedText;

            const prompt = [
                'Adjudica un conflicto temporal entre dos citas de documentos mineros.',
                `Campo en conflicto: ${params.field}`,
                `Motivo detectado: ${params.reason || 'TEMPORAL_CONFLICT'}`,
                `Candidato A (EXISTING): valor="${safeExVal}", fecha_efectiva="${exEffIso || 'SIN_FECHA'}", pag=${params.existing.sourcePage ?? 'N/A'}, cita="${safeExExc}"`,
                `Candidato B (INCOMING): valor="${safeInVal}", fecha_efectiva="${inEffIso || 'SIN_FECHA'}", pag=${params.incoming.sourcePage ?? 'N/A'}, cita="${safeInExc}"`,
                'Regla estricta: solo responde CONFIRMED si una cita reemplaza explícitamente a la otra con fecha inequívoca y coloca el valor ganador en suggestedValue. Ante cualquier duda o falta de fecha, responde INSUFFICIENT_EVIDENCE.',
            ].join('\n');

            const request: AIInferenceRequest = {
                prompt,
                systemInstruction:
                    'Eres un verificador estricto de vigencia documental minera. Jamás adivines entre dos fechas ambiguas o empatadas.',
                module: 'core',
                tenantId: this.tenantId,
                isEduSandbox: this.isEduSandbox,
                countryCode: this.countryCode,
                preferredTier: 'SECONDARY',
                thinkingLevel: 'low',
                useGoogleSearch: false,
                useUrlContext: false,
                dataClassification: 'TENANT_PRIVATE',
                bypassCache: true,
                temperature: 0,
                maxOutputTokens: 512,
                responseMimeType: 'application/json',
                responseSchema: VERBATIM_RESPONSE_SCHEMA,
            };
            ResilientAIClient.markRequestPreSanitized(request);

            const rawVerdict = await this.modelInvoker({
                request,
                schema: VerbatimModelVerdictSchema,
                fieldKind: classifyCriticalFieldKind({
                    fieldPath: params.field,
                    value: exVal || inVal,
                }) ?? 'expiryDate',
                fieldPath: params.field,
            });

            if (rawVerdict.verdict === 'CONFIRMED' && rawVerdict.excerptSupportsValue && rawVerdict.suggestedValue) {
                const suggested = tokenizer.rehydrateString(rawVerdict.suggestedValue.trim());
                const matchesIn = valuesMatchNormalized(suggested, inVal);
                const matchesEx = valuesMatchNormalized(suggested, exVal);
                if (matchesIn && !matchesEx) {
                    return {
                        verdict: 'CONFIRMED',
                        winner: 'INCOMING',
                        reasonCode: 'MODEL_CONFIRMED_INCOMING',
                        rationale: tokenizer.rehydrateString(rawVerdict.rationale.trim()),
                        modelCalled: true,
                    };
                }
                if (matchesEx && !matchesIn) {
                    return {
                        verdict: 'CONFIRMED',
                        winner: 'EXISTING',
                        reasonCode: 'MODEL_CONFIRMED_EXISTING',
                        rationale: tokenizer.rehydrateString(rawVerdict.rationale.trim()),
                        modelCalled: true,
                    };
                }
            }

            return {
                verdict: 'AMBIGUOUS',
                winner: null,
                reasonCode: 'VERIFIER_AMBIGUOUS',
                rationale: tokenizer.rehydrateString(rawVerdict.rationale.trim()),
                modelCalled: true,
            };
        } catch {
            return {
                verdict: 'AMBIGUOUS',
                winner: null,
                reasonCode: 'VERIFIER_UNAVAILABLE_FAIL_CLOSED',
                rationale: 'No fue posible confirmar el conflicto de forma concluyente; requiere revisión manual.',
                modelCalled: false,
            };
        } finally {
            tokenizer.destroy();
        }
    }
}
