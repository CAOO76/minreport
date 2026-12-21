import { z } from 'zod';
import {
    parseChileanDateToIso,
    parseChileanDecimalNumber,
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
    | 'monetaryAmount';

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
    /\b(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre|ene|feb|mar|abr|may|jun|jul|ago|sep|sept|oct|nov|dic)\s+(?:de|del)\s+(\d{4})\b/gi;

const NUMERIC_DATE_REGEX = /\b(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4})\b/g;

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

/**
 * Clasifica si un campo pertenece a la lista estricta de campos críticos verificables.
 */
export function classifyCriticalFieldKind(
    field: Pick<VerbatimCandidateField, 'fieldPath' | 'label' | 'unit' | 'value'>
): CriticalFieldKind | null {
    const pathClean = String(field.fieldPath || '').trim();
    const leaf = (pathClean.split('.').pop() || pathClean).replace(/\[\d+\]/g, '');
    const leafLower = leaf.toLowerCase();
    const pathLower = pathClean.toLowerCase();

    if (
        leafLower === 'expirydate' ||
        leafLower === 'verifiedeffectiveexpirydate' ||
        leafLower === 'contractenddate' ||
        leafLower === 'periodenddate' ||
        leafLower === 'duedate' ||
        pathLower.endsWith('.expirydate')
    ) {
        return 'expiryDate';
    }

    if (
        leafLower === 'authorizedmonthlytpm' ||
        leafLower === 'monthlytpm' ||
        pathLower.includes('authorizedmonthlytpm')
    ) {
        return 'authorizedMonthlyTpm';
    }

    if (
        leafLower === 'ownertaxid' ||
        leafLower === 'registeredownertaxid' ||
        leafLower === 'operatortaxid' ||
        leafLower === 'ownerrut' ||
        pathLower.endsWith('.ownertaxid')
    ) {
        return 'ownerTaxId';
    }

    if (
        leafLower === 'rolnacionalminero' ||
        leafLower === 'rolminero' ||
        pathLower.includes('rolnacionalminero')
    ) {
        return 'rolNacionalMinero';
    }

    const unitText = String(field.unit || '');
    const labelText = String(field.label || '');
    const valueText = String(field.value || '');
    const hasMonetaryUnit =
        MONETARY_UNIT_REGEX.test(unitText) ||
        /\b(?:CLP|USD|US\$)\b/i.test(valueText) ||
        /\b(?:CLP|USD|US\$)\b/i.test(labelText);

    if (hasMonetaryUnit || MONETARY_FIELD_NAME_REGEX.test(leafLower)) {
        if (hasMonetaryUnit || parseChileanDecimalNumber(valueText) !== null) {
            return 'monetaryAmount';
        }
    }

    return null;
}

function extractIsoDatesFromExcerpt(excerpt: string): Array<{ raw: string; iso: string }> {
    const results: Array<{ raw: string; iso: string }> = [];
    const seen = new Set<string>();

    const push = (raw: string) => {
        const iso = parseChileanDateToIso(raw);
        if (iso && !seen.has(iso)) {
            seen.add(iso);
            results.push({ raw, iso });
        }
    };

    for (const m of excerpt.matchAll(SPANISH_DATE_PHRASE_REGEX)) {
        push(m[0]);
    }
    for (const m of excerpt.matchAll(NUMERIC_DATE_REGEX)) {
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

function numbersMatchWithinTolerance(expected: number, candidate: number): boolean {
    const diff = Math.abs(expected - candidate);
    const tol = Math.max(0.01, Math.abs(expected) * 0.005);
    return diff <= tol;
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

    // authorizedMonthlyTpm y monetaryAmount
    const cleanedNumStr = rawValue.replace(/\b(?:CLP|USD|US\$|TPM|TMS|T\/MES)\b|\$/gi, '').trim();
    const targetNum = parseChileanDecimalNumber(cleanedNumStr);
    if (targetNum === null || !Number.isFinite(targetNum) || targetNum < 0) {
        return {
            kind,
            status: 'INVALID_FORMAT',
            reasonCode:
                kind === 'authorizedMonthlyTpm'
                    ? 'INVALID_TPM_NUMBER'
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

    const mentions = extractNumericMentions(excerpt);
    const matched = mentions.find((m) => numbersMatchWithinTolerance(targetNum, m.value));
    if (matched) {
        return {
            kind,
            status: 'MATCH',
            reasonCode:
                kind === 'authorizedMonthlyTpm'
                    ? 'TPM_CONFIRMED_IN_EXCERPT'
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
        const deterministicFailed =
            deterministicCheck.status === 'MISMATCH' ||
            deterministicCheck.status === 'INVALID_FORMAT';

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
            reasonCode =
                deterministicCheck.status === 'MATCH'
                    ? deterministicCheck.reasonCode
                    : 'MODEL_CONFIRMED_FROM_EXCERPT';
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
}
