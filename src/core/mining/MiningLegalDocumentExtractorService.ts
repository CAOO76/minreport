import { z } from 'zod';
import {
    computeEffectiveLegalExpiryDate,
    DynamicContractDigestSchema,
    DynamicContractFactSchema,
    DynamicCrossCheckFlagSchema,
    DynamicExtractedDeadlineSchema,
    evaluateMiningTenureFlags,
    ExploitationTitleTypeSchema,
    InstrumentDigestSchema,
    MiningDocumentCategorySchema,
    TgrDocumentSubtypeSchema,
    type CdvFreshnessStatus,
    type DynamicContractDigest,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type ExtractedProjectMedia,
    type InstrumentDigest,
    type MiningDocumentCategory,
    type MiningProjectProfile,
    type MiningTenure,
    type MiningTenureEvaluationFlag,
} from '../../contracts/mining-projects.contracts';
import type { MediaAccessTier } from '../../contracts/media.contracts';
import { validateTaxId } from '../../utils/taxIdValidator';
import {
    DEFAULT_LEGAL_SCAN_DPI,
    DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS,
    extractPdfPageTexts,
    renderPdfPageToPng,
    type ExtractedPdfPageText,
} from '../media/PdfPageExtractor';
import { PdfVisualHarvester } from '../media/PdfVisualHarvester';
import { createEphemeralLegalTokenizer } from '../privacy/ConfidentialityAirlockService';
import { ResilientAIClient, type InlineMediaPart } from '../resilient-ai-client';

/**
 * MINING LEGAL DOCUMENT EXTRACTOR SERVICE v2.0 (Refactorización Proyectos y Faenas Mineras Chile)
 *
 * Pipeline soberano Ley N° 21.719 / Paid-Tier CDPA Zero-Training:
 * 1. Compuerta Nivel 0 (`ResilientAIClient.decide()` con `bypassCache: true`, `TENANT_PRIVATE`)
 *    para clasificar el PDF dentro de las 12 categorías legales/comerciales mineras de Chile.
 * 2. Carril A `TENANT_PRIVATE` (`useGoogleSearch: false`, `bypassCache: true`):
 *    - En páginas con texto nativo (`>= 160` chars): aplica Tokenizador Reversible Efímero en RAM
 *      (`RUT`, `TEL`, `EMAIL`, `UTM`, `GPS`, `CONTRACT`), re-hidrata tras validar Zod y destruye
 *      el mapa (`destroy()`) en bloque `finally`.
 *    - En páginas escaneadas (`< 160` chars): renderiza PNG `180 DPI` vía `PdfPageExtractor` (`mupdf` WASM).
 * 3. Modos de salida:
 *    - `DYNAMIC_OFFTAKE_DIGEST`: ENAMI y Poderes de Compra privados (cero formularios).
 *    - `HYBRID_THIRD_PARTY_CONTRACT`: Títulos habilitantes notariados de terceros (núcleo legal tipado +
 *      `executiveSummary` + `criticalFacts[]` + `privateEconomicFacts[]` + `extractedDeadlines[]`).
 *    - `HYBRID_SERNAGEOMIN_INSTRUMENT`: PEC / Proyecto Minero Menor / Declaración Minera (núcleo legal +
 *      `InstrumentDigest` + `executiveSummary` + `criticalFacts[]` + `extractedDeadlines[]` +
 *      cosecha óptica de planos y fotos WebP CAS vía `PdfVisualHarvester`).
 *    - `LEGAL_REGULATORY_KYC`: CDV (con `cdvFreshnessStatus`, `additionalFacts[]` y coordenadas UTM/dirección),
 *      Carpeta SII, Poderes RES/CBR y Patente TGR.
 */

const DYNAMIC_OFFTAKE_CATEGORIES = new Set<MiningDocumentCategory>([
    'ENAMI_PADRON',
    'ENAMI_CONTRACT',
    'PRIVATE_BUYER_CONTRACT',
    'MAQUILA_AGREEMENT',
]);

const HYBRID_INSTRUMENT_CATEGORIES = new Set<MiningDocumentCategory>([
    'RES_SERNAGEOMIN_DM',
    'RES_SERNAGEOMIN_PM',
]);

const DOCUMENT_CATEGORY_CRITERIA: Record<MiningDocumentCategory, string> = {
    CARPETA_SII:
        'Carpeta Tributaria Electrónica SII o e-RUT de empresa chilena (giros, inicio de actividades, domicilio tributario).',
    PODERES_RES_CBR:
        'Escritura o certificado de vigencia societaria y poderes (RES Tu Empresa en un Día Ley 20.659 con CVE, o CBR).',
    CDV: 'Certificado de Dominio Vigente (o Hipotecas/Mensura) del Conservador de Minas chileno (fojas, número, año, concesión).',
    CONTRATO_TERCERO:
        'Contrato notariado habilitante de terceros: arriendo, subarriendo, compraventa, promesa de compraventa, cesión, opción de compra Art. 169, pirquén, usufructo, comodato o mandato minero.',
    RES_SERNAGEOMIN_DM:
        'Resolución Exenta de Declaración Minera SERNAGEOMIN (<= 1.000 tpm, DS 132 Título XV / D.S. 1/2024) o Aviso Art. 21.',
    RES_SERNAGEOMIN_PM:
        'Resolución Exenta SERNAGEOMIN de PEC, Proyecto de Explotación, Proyecto Minero Menor (1.001-5.000 tpm), Método de Explotación, Plan de Cierre (Ley 20.551) o RCA ambiental.',
    PATENTE_TGR:
        'Comprobante de pago de Patente Minera en Tesorería General de la República (TGR / Formulario 40) o nómina rebaja art. 142 bis/ter.',
    ENAMI_PADRON:
        'Certificado o resolución de Padrón Minero ENAMI (Ventanilla Minera/Kairos, vigencia semestral, cupo TMS/mes, plantas).',
    ENAMI_CONTRACT: 'Contrato escrito de compraventa de minerales, tarifa especial o maquila suscrito con ENAMI.',
    PRIVATE_BUYER_CONTRACT:
        'Contrato de compra/venta de mineral, concentrado o precipitado con poder de compra privado, trader o fundición.',
    MAQUILA_AGREEMENT: 'Contrato de procesamiento o maquila en planta de beneficio de terceros.',
    OTRO: 'Otro documento minero, técnico o comercial que no encaja exactamente en las categorías anteriores.',
};

export type MiningExtractionSanitizeMode =
    | 'LEGAL_REGULATORY_KYC'
    | 'HYBRID_THIRD_PARTY_CONTRACT'
    | 'HYBRID_SERNAGEOMIN_INSTRUMENT'
    | 'DYNAMIC_OFFTAKE_DIGEST'
    | 'CLARIFICATION_DOCUMENT';

function isPlainObjectRecord(val: unknown): val is Record<string, any> {
    return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isEmptyRawScalar(val: unknown): boolean {
    return val === undefined || val === null || (typeof val === 'string' && val.trim() === '');
}

function mergeRawObjectsConservatively(objects: Record<string, any>[]): Record<string, any> {
    const merged: Record<string, any> = {};
    for (const obj of objects) {
        for (const [key, val] of Object.entries(obj)) {
            if (val === undefined) continue;
            const existing = merged[key];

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
                    merged[key] = mergeRawObjectsConservatively([existing, val]);
                } else if (!(key in merged) || isEmptyRawScalar(existing)) {
                    merged[key] = mergeRawObjectsConservatively([val]);
                }
                continue;
            }

            if (!(key in merged) || (isEmptyRawScalar(existing) && !isEmptyRawScalar(val))) {
                merged[key] = val;
            }
        }
    }
    return merged;
}

function unwrapRawExtractionRoot(raw: unknown): Record<string, any> {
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

function stripAccentsUpper(val: unknown): string {
    return String(val ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toUpperCase();
}

function stripCurrencySymbolsForNumeric(val: unknown): unknown {
    if (typeof val !== 'string') return val;
    return val.replace(/^\s*(?:\$|CLP|USD|EUR|UF|UTM)\s*/i, '').trim();
}

function coerceOptionalString(val: unknown, maxLen?: number): string | undefined {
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

function coerceBooleanValue(val: unknown): boolean | undefined {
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

function coerceNumberValue(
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

        const allowThousandsDot = opts?.allowThousandsDot !== false;
        let normalizedStr: string | undefined;

        if (allowThousandsDot && /^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
            normalizedStr = s.replace(/\./g, '').replace(',', '.');
        } else if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) {
            normalizedStr = s.replace(/,/g, '');
        } else if (/^-?\d+,\d+$/.test(s)) {
            normalizedStr = s.replace(',', '.');
        } else if (/^-?\d+(\.\d+)?$/.test(s)) {
            normalizedStr = s;
        }

        if (normalizedStr !== undefined) {
            const n = Number(normalizedStr);
            if (Number.isFinite(n)) parsed = n;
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

function normalizeIsoDateString(val: unknown): string | undefined {
    const s = coerceOptionalString(val);
    if (!s) return undefined;
    const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
    if (isoMatch) {
        const month = Number(isoMatch[2]);
        const day = Number(isoMatch[3]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
        }
        return undefined;
    }
    const clMatch = s.match(/^(\d{2})[\/\-](\d{2})[\/\-](\d{4})$/);
    if (clMatch) {
        const day = Number(clMatch[1]);
        const month = Number(clMatch[2]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            return `${clMatch[3]}-${clMatch[2]}-${clMatch[1]}`;
        }
    }
    return undefined;
}

function sanitizeOptionalDateField(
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

function clampPageNumber(val: unknown): number {
    const n = coerceNumberValue(val, { integer: true });
    if (n === undefined || n < 1) return 1;
    return Math.min(2000, n);
}

function clampConfidenceValue(val: unknown): number {
    const n = coerceNumberValue(val, { allowThousandsDot: false });
    if (n === undefined) return 0.85;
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

function normalizeRegistroTipoEnum(val: unknown): 'PROPIEDAD' | 'DESCUBRIMIENTOS' | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm.includes('DESCUBR')) return 'DESCUBRIMIENTOS';
    if (norm.includes('PROPIED')) return 'PROPIEDAD';
    return undefined;
}

function normalizeConcessionTypeEnum(val: unknown): 'EXPLOITATION' | 'EXPLORATION' | undefined {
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

function normalizeCrsDatumEnum(val: unknown): 'SIRGAS-Chile' | 'WGS84' | 'PSAD56' | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm.includes('SIRGAS')) return 'SIRGAS-Chile';
    if (norm.includes('WGS')) return 'WGS84';
    if (norm.includes('PSAD')) return 'PSAD56';
    return undefined;
}

function normalizePowerRegistryTypeEnum(val: unknown): 'RES' | 'CBR' | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm === 'RES' || norm.includes('EMPRESA EN UN DIA')) return 'RES';
    if (norm === 'CBR' || norm.includes('CONSERVADOR')) return 'CBR';
    return undefined;
}

function normalizePatentPayerPartyEnum(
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

function normalizeClosurePlanTypeEnum(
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

function normalizeRegulatoryStageEnum(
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

function normalizeInstrumentCategoryEnum(val: unknown): 'PEC' | 'DECLARACION_MINERA' | undefined {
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

const VALID_EXPLOITATION_TITLES = new Set<string>(ExploitationTitleTypeSchema.options);

function normalizeExploitationTitleTypeEnum(val: unknown, excludeOwned: boolean): string | undefined {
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

function sanitizeStringArray(raw: unknown, maxItems: number, maxItemLen: number): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
        const s = coerceOptionalString(item, maxItemLen);
        if (s) out.push(s);
        if (out.length >= maxItems) break;
    }
    return out;
}

function sanitizeProposedFieldsArray(raw: unknown): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (!isPlainObjectRecord(item)) continue;
        const label = coerceOptionalString(item.label, 160);
        const value = coerceOptionalString(item.value, 500);
        if (!label || !value) continue;

        const section = coerceOptionalString(item.section, 100) || 'GENERAL';
        const slug = label
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '');
        const fieldPath = coerceOptionalString(item.fieldPath, 120) || `proposed.${slug || i + 1}`.slice(0, 120);
        const unit = coerceOptionalString(item.unit, 40);
        const verbatimExcerpt = coerceOptionalString(item.verbatimExcerpt, 600) || value.slice(0, 600);

        const clean: Record<string, any> = {
            fieldPath,
            section,
            label,
            value,
            sourcePage: clampPageNumber(item.sourcePage),
            verbatimExcerpt,
            confidence: clampConfidenceValue(item.confidence),
        };
        if (unit) clean.unit = unit;
        out.push(clean);
        if (out.length >= 120) break;
    }
    return out;
}

function sanitizeDynamicFactsArray(raw: unknown, maxItems: number): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const label = coerceOptionalString(item.label, 160);
        const value = coerceOptionalString(item.value, 500);
        if (!label || !value) continue;

        const section = coerceOptionalString(item.section, 120) || 'GENERAL';
        const unit = coerceOptionalString(item.unit, 40);
        const factId = coerceOptionalString(item.factId, 80);
        const editedValue = coerceOptionalString(item.editedValue, 500);
        const hitlApproved = coerceBooleanValue(item.hitlApproved);
        const verbatimExcerpt = coerceOptionalString(item.verbatimExcerpt, 800) || value.slice(0, 600);

        const clean: Record<string, any> = {
            section,
            label,
            value,
            severity: normalizeSeverityEnum(item.severity),
            sourcePage: clampPageNumber(item.sourcePage),
            verbatimExcerpt,
            confidence: clampConfidenceValue(item.confidence),
        };
        if (factId) clean.factId = factId;
        if (unit) clean.unit = unit;
        if (hitlApproved !== undefined) clean.hitlApproved = hitlApproved;
        if (editedValue) clean.editedValue = editedValue;
        out.push(clean);
        if (out.length >= maxItems) break;
    }
    return out;
}

function sanitizeExtractedDeadlinesArray(raw: unknown, maxItems: number): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const label = coerceOptionalString(item.label, 180);
        const dueDate = normalizeIsoDateString(item.dueDate);
        if (!label || label.length < 2 || !dueDate) continue;

        const rawConsequence = coerceOptionalString(item.consequence, 300);
        const consequence = rawConsequence && rawConsequence.length >= 2 ? rawConsequence : label.slice(0, 300);
        const deadlineId = coerceOptionalString(item.deadlineId, 80);
        const hitlApproved = coerceBooleanValue(item.hitlApproved);

        const clean: Record<string, any> = {
            label,
            dueDate,
            leadAlertDays: clampLeadAlertDays(item.leadAlertDays),
            consequence,
            sourcePage: clampPageNumber(item.sourcePage),
        };
        if (deadlineId) clean.deadlineId = deadlineId;
        if (hitlApproved !== undefined) clean.hitlApproved = hitlApproved;
        out.push(clean);
        if (out.length >= maxItems) break;
    }
    return out;
}

function sanitizeCrossCheckFlagsArray(raw: unknown, maxItems: number): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const flagCode = coerceOptionalString(item.flagCode, 80);
        const message = coerceOptionalString(item.message, 400);
        if (!flagCode || flagCode.length < 2 || !message || message.length < 2) continue;

        const relatedEntity = coerceOptionalString(item.relatedEntity, 120);
        const sourcePage = coerceNumberValue(item.sourcePage, { integer: true, min: 1, max: 2000 });

        const clean: Record<string, any> = {
            flagCode,
            severity: normalizeSeverityEnum(item.severity),
            message,
        };
        if (relatedEntity) clean.relatedEntity = relatedEntity;
        if (sourcePage !== undefined) clean.sourcePage = sourcePage;
        out.push(clean);
        if (out.length >= maxItems) break;
    }
    return out;
}

function sanitizeLocationHintsRecord(raw: unknown): Record<string, any> | undefined {
    if (!isPlainObjectRecord(raw)) return undefined;
    const clean: Record<string, any> = {};

    const utmCoordinate = coerceOptionalString(raw.utmCoordinate, 160);
    if (utmCoordinate) clean.utmCoordinate = utmCoordinate;

    const utmZone = coerceNumberValue(raw.utmZone, { integer: true, min: 17, max: 20 });
    if (utmZone !== undefined) clean.utmZone = utmZone;

    const eastingM = coerceNumberValue(raw.eastingM, { positive: true });
    if (eastingM !== undefined) clean.eastingM = eastingM;

    const northingM = coerceNumberValue(raw.northingM, { positive: true });
    if (northingM !== undefined) clean.northingM = northingM;

    const lat = coerceNumberValue(raw.lat, { allowThousandsDot: false, min: -60, max: -15 });
    if (lat !== undefined) clean.lat = lat;

    const lng = coerceNumberValue(raw.lng, { allowThousandsDot: false, min: -80, max: -65 });
    if (lng !== undefined) clean.lng = lng;

    const address = coerceOptionalString(raw.address, 260);
    if (address) clean.address = address;

    const commune = coerceOptionalString(raw.commune, 100);
    if (commune) clean.commune = commune;

    const region = coerceOptionalString(raw.region, 100);
    if (region) clean.region = region;

    return Object.keys(clean).length > 0 ? clean : undefined;
}

function assignIfDefined(target: Record<string, any>, key: string, value: unknown): void {
    if (value !== undefined) {
        target[key] = value;
    }
}

function sanitizeStructuredProposalRecord(raw: unknown): Record<string, any> {
    if (!isPlainObjectRecord(raw)) return {};
    const out: Record<string, any> = {};

    if (isPlainObjectRecord(raw.kyc)) {
        const k = raw.kyc;
        const cleanKyc: Record<string, any> = {};
        assignIfDefined(cleanKyc, 'legalName', coerceOptionalString(k.legalName));
        assignIfDefined(cleanKyc, 'taxId', coerceOptionalString(k.taxId));
        if (Array.isArray(k.siiActivityCodes)) {
            const codes = sanitizeStringArray(k.siiActivityCodes, 40, 24);
            if (codes.length > 0) cleanKyc.siiActivityCodes = codes;
        }
        assignIfDefined(cleanKyc, 'legalAddressStreet', coerceOptionalString(k.legalAddressStreet));
        assignIfDefined(cleanKyc, 'legalAddressCommune', coerceOptionalString(k.legalAddressCommune));
        assignIfDefined(cleanKyc, 'legalAddressRegion', coerceOptionalString(k.legalAddressRegion));
        assignIfDefined(cleanKyc, 'repFullName', coerceOptionalString(k.repFullName));
        assignIfDefined(cleanKyc, 'repTaxId', coerceOptionalString(k.repTaxId));
        assignIfDefined(cleanKyc, 'powerRegistryType', normalizePowerRegistryTypeEnum(k.powerRegistryType));
        assignIfDefined(cleanKyc, 'cveOrFolio', coerceOptionalString(k.cveOrFolio));
        assignIfDefined(cleanKyc, 'powerIssueDate', sanitizeOptionalDateField(k.powerIssueDate));
        if (Object.keys(cleanKyc).length > 0) out.kyc = cleanKyc;
    }

    if (isPlainObjectRecord(raw.tenure)) {
        const t = raw.tenure;
        const cleanTenure: Record<string, any> = {};
        const isIndefinite = coerceBooleanValue(t.isIndefinite);
        assignIfDefined(cleanTenure, 'conservadorMinas', coerceOptionalString(t.conservadorMinas));
        assignIfDefined(cleanTenure, 'registroTipo', normalizeRegistroTipoEnum(t.registroTipo));
        assignIfDefined(cleanTenure, 'fojas', coerceOptionalString(t.fojas));
        assignIfDefined(cleanTenure, 'vuelta', coerceBooleanValue(t.vuelta));
        assignIfDefined(cleanTenure, 'numero', coerceOptionalString(t.numero));
        assignIfDefined(cleanTenure, 'anio', coerceNumberValue(t.anio, { integer: true, positive: true }));
        assignIfDefined(cleanTenure, 'concessionName', coerceOptionalString(t.concessionName));
        assignIfDefined(
            cleanTenure,
            'cantidadPertenencias',
            coerceNumberValue(t.cantidadPertenencias, { integer: true, positive: true })
        );
        assignIfDefined(cleanTenure, 'concessionType', normalizeConcessionTypeEnum(t.concessionType));
        assignIfDefined(cleanTenure, 'commune', coerceOptionalString(t.commune));
        assignIfDefined(cleanTenure, 'region', coerceOptionalString(t.region));
        assignIfDefined(cleanTenure, 'surfaceHa', coerceNumberValue(t.surfaceHa, { positive: true }));
        assignIfDefined(cleanTenure, 'rolNacionalMinero', coerceOptionalString(t.rolNacionalMinero));
        assignIfDefined(cleanTenure, 'crsDatum', normalizeCrsDatumEnum(t.crsDatum));
        assignIfDefined(cleanTenure, 'registeredOwnerName', coerceOptionalString(t.registeredOwnerName));
        assignIfDefined(cleanTenure, 'registeredOwnerTaxId', coerceOptionalString(t.registeredOwnerTaxId));
        assignIfDefined(cleanTenure, 'cdvIssueDate', sanitizeOptionalDateField(t.cdvIssueDate));
        assignIfDefined(
            cleanTenure,
            'exploitationTitleType',
            normalizeExploitationTitleTypeEnum(t.exploitationTitleType, false)
        );
        assignIfDefined(cleanTenure, 'customTitleLabel', coerceOptionalString(t.customTitleLabel));
        assignIfDefined(cleanTenure, 'thirdPartyGrantorName', coerceOptionalString(t.thirdPartyGrantorName));
        assignIfDefined(cleanTenure, 'thirdPartyGrantorTaxId', coerceOptionalString(t.thirdPartyGrantorTaxId));
        assignIfDefined(cleanTenure, 'thirdPartyStartDate', sanitizeOptionalDateField(t.thirdPartyStartDate));
        assignIfDefined(
            cleanTenure,
            'thirdPartyEndDate',
            sanitizeOptionalDateField(t.thirdPartyEndDate, {
                allowNullWhenIndefinite: true,
                isIndefinite: Boolean(isIndefinite),
            })
        );
        assignIfDefined(cleanTenure, 'isIndefinite', isIndefinite);
        assignIfDefined(cleanTenure, 'notaryOrRegistryRef', coerceOptionalString(t.notaryOrRegistryRef));
        assignIfDefined(cleanTenure, 'repertorioNumber', coerceOptionalString(t.repertorioNumber));
        assignIfDefined(cleanTenure, 'notarizationDate', sanitizeOptionalDateField(t.notarizationDate));
        assignIfDefined(cleanTenure, 'hipotecasInscribed', coerceBooleanValue(t.hipotecasInscribed));
        assignIfDefined(cleanTenure, 'hasCommercialFacultyEnami', coerceBooleanValue(t.hasCommercialFacultyEnami));
        assignIfDefined(cleanTenure, 'patentPayerParty', normalizePatentPayerPartyEnum(t.patentPayerParty));
        if (Object.keys(cleanTenure).length > 0) out.tenure = cleanTenure;
    }

    if (isPlainObjectRecord(raw.sernageomin)) {
        const s = raw.sernageomin;
        const cleanSern: Record<string, any> = {};
        assignIfDefined(cleanSern, 'regulatoryStage', normalizeRegulatoryStageEnum(s.regulatoryStage, true));
        assignIfDefined(cleanSern, 'regulatorySubRegime', coerceOptionalString(s.regulatorySubRegime));
        assignIfDefined(cleanSern, 'originalDocumentTitle', coerceOptionalString(s.originalDocumentTitle));
        assignIfDefined(cleanSern, 'resolutionNumber', coerceOptionalString(s.resolutionNumber));
        assignIfDefined(cleanSern, 'resolutionDate', sanitizeOptionalDateField(s.resolutionDate));
        assignIfDefined(cleanSern, 'expiryDate', sanitizeOptionalDateField(s.expiryDate));
        assignIfDefined(
            cleanSern,
            'authorizedMonthlyTpm',
            coerceNumberValue(s.authorizedMonthlyTpm, { nonnegative: true })
        );
        assignIfDefined(cleanSern, 'usefulLifeYears', coerceNumberValue(s.usefulLifeYears, { nonnegative: true }));
        assignIfDefined(cleanSern, 'extractionMethod', coerceOptionalString(s.extractionMethod));
        assignIfDefined(cleanSern, 'art21NoticeDate', sanitizeOptionalDateField(s.art21NoticeDate));
        assignIfDefined(cleanSern, 'closurePlanResolution', coerceOptionalString(s.closurePlanResolution));
        assignIfDefined(cleanSern, 'closurePlanType', normalizeClosurePlanTypeEnum(s.closurePlanType));
        assignIfDefined(cleanSern, 'rcaNumber', coerceOptionalString(s.rcaNumber));
        if (Object.keys(cleanSern).length > 0) out.sernageomin = cleanSern;
    }

    if (isPlainObjectRecord(raw.tgrPatent)) {
        const p = raw.tgrPatent;
        const cleanPatent: Record<string, any> = {};

        const subtypeNorm = stripAccentsUpper(p.documentSubtype);
        if (subtypeNorm === 'CERTIFICADO_PAGO' || subtypeNorm.includes('CERTIFICADO')) {
            cleanPatent.documentSubtype = 'CERTIFICADO_PAGO';
        } else if (
            subtypeNorm === 'COMPROBANTE_TRANSACCION' ||
            subtypeNorm.includes('COMPROBANTE') ||
            subtypeNorm.includes('TRANSACCION')
        ) {
            cleanPatent.documentSubtype = 'COMPROBANTE_TRANSACCION';
        }

        const dueDate = sanitizeOptionalDateField(p.dueDate);
        const paymentDate = sanitizeOptionalDateField(p.paymentDate);
        let periodStartDate = sanitizeOptionalDateField(p.periodStartDate);
        let periodEndDate = sanitizeOptionalDateField(p.periodEndDate);

        const rawYears = Array.isArray(p.paidYears)
            ? p.paidYears
                  .map((y: unknown) => coerceNumberValue(y, { integer: true, min: 2000, max: 2100 }))
                  .filter((y: number | undefined): y is number => y !== undefined)
            : [];
        let latestPaidYear = coerceNumberValue(p.latestPaidYear, {
            integer: true,
            min: 2000,
            max: 2100,
        });
        if (latestPaidYear === undefined && dueDate && /^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
            const dy = Number(dueDate.slice(0, 4));
            const dm = Number(dueDate.slice(5, 7));
            const derivedDueYear = dm <= 2 ? dy - 1 : dy;
            if (derivedDueYear >= 2000 && derivedDueYear <= 2100) {
                latestPaidYear = derivedDueYear;
            }
        }
        const yearsSet = new Set<number>(rawYears);
        if (latestPaidYear !== undefined) {
            yearsSet.add(latestPaidYear);
        }
        const sortedYears = Array.from(yearsSet).sort((a, b) => a - b);
        if (sortedYears.length > 0) {
            cleanPatent.paidYears = sortedYears;
            if (latestPaidYear === undefined) {
                latestPaidYear = sortedYears[sortedYears.length - 1];
            }
        }
        if (latestPaidYear !== undefined) {
            cleanPatent.latestPaidYear = latestPaidYear;
            if (!periodEndDate) {
                periodEndDate = `${latestPaidYear + 1}-02-28`;
            }
            if (!periodStartDate) {
                periodStartDate = `${latestPaidYear}-03-01`;
            }
        }

        const cleanFolioRaw = coerceOptionalString(p.folioNumber, 80);
        const cleanFolio =
            cleanFolioRaw && /^\d{1,3}(\.\d{3})+$/.test(cleanFolioRaw)
                ? cleanFolioRaw.replace(/\./g, '')
                : cleanFolioRaw;

        assignIfDefined(cleanPatent, 'certificateNumber', coerceOptionalString(p.certificateNumber, 64));
        assignIfDefined(cleanPatent, 'payerName', coerceOptionalString(p.payerName, 200));
        assignIfDefined(cleanPatent, 'ownerName', coerceOptionalString(p.ownerName, 180));
        assignIfDefined(cleanPatent, 'ownerTaxId', coerceOptionalString(p.ownerTaxId, 32));
        assignIfDefined(cleanPatent, 'rolNacionalMinero', coerceOptionalString(p.rolNacionalMinero, 64));
        assignIfDefined(cleanPatent, 'concessionName', coerceOptionalString(p.concessionName, 180));
        assignIfDefined(cleanPatent, 'concessionType', normalizeConcessionTypeEnum(p.concessionType));
        assignIfDefined(
            cleanPatent,
            'cantidadPertenencias',
            coerceNumberValue(p.cantidadPertenencias, { integer: true, positive: true, max: 10_000 })
        );
        assignIfDefined(cleanPatent, 'surfaceHa', coerceNumberValue(p.surfaceHa, { nonnegative: true }));
        assignIfDefined(cleanPatent, 'ubicacionPertenencia', coerceOptionalString(p.ubicacionPertenencia, 240));
        assignIfDefined(cleanPatent, 'commune', coerceOptionalString(p.commune, 100));
        assignIfDefined(cleanPatent, 'region', coerceOptionalString(p.region, 100));
        assignIfDefined(cleanPatent, 'regProvComunaCode', coerceOptionalString(p.regProvComunaCode, 24));
        assignIfDefined(cleanPatent, 'registroTipo', normalizeRegistroTipoEnum(p.registroTipo));
        assignIfDefined(cleanPatent, 'fojas', coerceOptionalString(p.fojas, 32));
        assignIfDefined(cleanPatent, 'numero', coerceOptionalString(p.numero, 32));
        assignIfDefined(cleanPatent, 'anio', coerceNumberValue(p.anio, { integer: true, min: 1900, max: 2100 }));
        assignIfDefined(cleanPatent, 'conservadorComuna', coerceOptionalString(p.conservadorComuna, 120));
        assignIfDefined(cleanPatent, 'folioNumber', cleanFolio);
        assignIfDefined(cleanPatent, 'dueDate', dueDate);
        assignIfDefined(cleanPatent, 'periodStartDate', periodStartDate);
        assignIfDefined(cleanPatent, 'periodEndDate', periodEndDate);
        assignIfDefined(cleanPatent, 'paymentDate', paymentDate);
        assignIfDefined(cleanPatent, 'tasaAnual', coerceOptionalString(p.tasaAnual, 64));
        assignIfDefined(
            cleanPatent,
            'valorUtm',
            coerceNumberValue(p.valorUtm, { nonnegative: true, max: 1_000_000 })
        );
        assignIfDefined(
            cleanPatent,
            'valorUtmMesPago',
            coerceNumberValue(stripCurrencySymbolsForNumeric(p.valorUtmMesPago), {
                nonnegative: true,
                max: 10_000_000,
            })
        );
        assignIfDefined(
            cleanPatent,
            'totalPagadoClp',
            coerceNumberValue(stripCurrencySymbolsForNumeric(p.totalPagadoClp), {
                nonnegative: true,
                max: 100_000_000_000,
            })
        );
        assignIfDefined(
            cleanPatent,
            'sancionArt149Clp',
            coerceNumberValue(stripCurrencySymbolsForNumeric(p.sancionArt149Clp), {
                nonnegative: true,
                max: 100_000_000_000,
            })
        );
        assignIfDefined(cleanPatent, 'reducedBenefit', coerceBooleanValue(p.reducedBenefit));
        assignIfDefined(cleanPatent, 'latePaymentWithSurcharge', coerceBooleanValue(p.latePaymentWithSurcharge));
        assignIfDefined(cleanPatent, 'bankInstitution', coerceOptionalString(p.bankInstitution, 120));
        assignIfDefined(cleanPatent, 'transactionId', coerceOptionalString(p.transactionId, 80));
        assignIfDefined(cleanPatent, 'currency', coerceOptionalString(p.currency, 16));

        if (Object.keys(cleanPatent).length > 0) out.tgrPatent = cleanPatent;
    }

    return out;
}

/**
 * Sanitiza respuestas crudas de Gemini sobre PDFs chilenos antes de validarlas con Zod:
 * desenvuelve wrappers array raíz `[{...}]`, limpia `null`/`""` en opcionales,
 * coerce números chilenos (`"120,5"`, `"1.500"`), booleanos en español (`"sí"`, `"vuelta"`),
 * enums tolerantes y sub-ítems incompletos.
 */
export function sanitizeMiningExtractionRawPayload(
    raw: unknown,
    mode: MiningExtractionSanitizeMode
): Record<string, any> {
    const src = unwrapRawExtractionRoot(raw);
    const out: Record<string, any> = {};

    assignIfDefined(out, 'summaryTitle', coerceOptionalString(src.summaryTitle, 220));
    assignIfDefined(out, 'executiveSummary', coerceOptionalString(src.executiveSummary, 4000));

    if (mode === 'LEGAL_REGULATORY_KYC') {
        out.proposedFields = sanitizeProposedFieldsArray(src.proposedFields);
        out.additionalFacts = sanitizeDynamicFactsArray(src.additionalFacts, 100);
        out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 40);
        assignIfDefined(out, 'locationHints', sanitizeLocationHintsRecord(src.locationHints));
        out.structuredProposal = sanitizeStructuredProposalRecord(src.structuredProposal);
        return out;
    }

    if (mode === 'HYBRID_THIRD_PARTY_CONTRACT') {
        const isIndefinite = coerceBooleanValue(src.isIndefinite);
        assignIfDefined(out, 'contractType', normalizeExploitationTitleTypeEnum(src.contractType, true));
        assignIfDefined(out, 'customTitleLabel', coerceOptionalString(src.customTitleLabel, 160));
        assignIfDefined(out, 'grantorName', coerceOptionalString(src.grantorName, 180));
        assignIfDefined(out, 'grantorTaxId', coerceOptionalString(src.grantorTaxId, 32));
        assignIfDefined(out, 'operatorName', coerceOptionalString(src.operatorName, 180));
        assignIfDefined(out, 'operatorTaxId', coerceOptionalString(src.operatorTaxId, 32));
        assignIfDefined(out, 'startDate', sanitizeOptionalDateField(src.startDate));
        assignIfDefined(
            out,
            'endDate',
            sanitizeOptionalDateField(src.endDate, {
                allowNullWhenIndefinite: true,
                isIndefinite: Boolean(isIndefinite),
            })
        );
        assignIfDefined(out, 'isIndefinite', isIndefinite);
        assignIfDefined(out, 'notaryOrRegistryRef', coerceOptionalString(src.notaryOrRegistryRef, 160));
        assignIfDefined(out, 'repertorioNumber', coerceOptionalString(src.repertorioNumber, 80));
        assignIfDefined(out, 'notarizationDate', sanitizeOptionalDateField(src.notarizationDate));
        assignIfDefined(out, 'hipotecasInscribed', coerceBooleanValue(src.hipotecasInscribed));
        assignIfDefined(out, 'hasCommercialFacultyEnami', coerceBooleanValue(src.hasCommercialFacultyEnami));
        assignIfDefined(out, 'patentPayerParty', normalizePatentPayerPartyEnum(src.patentPayerParty));
        out.criticalFacts = sanitizeDynamicFactsArray(src.criticalFacts, 160);
        out.privateEconomicFacts = sanitizeDynamicFactsArray(src.privateEconomicFacts, 100);
        out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 80);
        assignIfDefined(out, 'locationHints', sanitizeLocationHintsRecord(src.locationHints));
        return out;
    }

    if (mode === 'HYBRID_SERNAGEOMIN_INSTRUMENT') {
        assignIfDefined(out, 'instrumentCategory', normalizeInstrumentCategoryEnum(src.instrumentCategory));
        assignIfDefined(out, 'regulatoryStage', normalizeRegulatoryStageEnum(src.regulatoryStage, false));
        assignIfDefined(out, 'regulatorySubRegime', coerceOptionalString(src.regulatorySubRegime, 160));
        assignIfDefined(out, 'originalDocumentTitle', coerceOptionalString(src.originalDocumentTitle, 240));
        assignIfDefined(out, 'resolutionNumber', coerceOptionalString(src.resolutionNumber, 120));
        assignIfDefined(out, 'resolutionDate', sanitizeOptionalDateField(src.resolutionDate));
        assignIfDefined(out, 'expiryDate', sanitizeOptionalDateField(src.expiryDate));
        assignIfDefined(
            out,
            'authorizedMonthlyTpm',
            coerceNumberValue(src.authorizedMonthlyTpm, { nonnegative: true })
        );
        assignIfDefined(out, 'usefulLifeYears', coerceNumberValue(src.usefulLifeYears, { nonnegative: true }));
        assignIfDefined(out, 'extractionMethod', coerceOptionalString(src.extractionMethod, 160));
        assignIfDefined(out, 'closurePlanResolution', coerceOptionalString(src.closurePlanResolution, 120));
        assignIfDefined(out, 'closurePlanType', normalizeClosurePlanTypeEnum(src.closurePlanType));
        assignIfDefined(out, 'rcaNumber', coerceOptionalString(src.rcaNumber, 120));
        assignIfDefined(out, 'art21NoticeDate', sanitizeOptionalDateField(src.art21NoticeDate));
        out.mineralTargets = sanitizeStringArray(src.mineralTargets, 12, 40);
        out.criticalFacts = sanitizeDynamicFactsArray(src.criticalFacts, 180);
        out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 100);
        assignIfDefined(out, 'locationHints', sanitizeLocationHintsRecord(src.locationHints));
        return out;
    }

    if (mode === 'CLARIFICATION_DOCUMENT') {
        assignIfDefined(
            out,
            'documentTitle',
            coerceOptionalString(src.documentTitle ?? src.summaryTitle, 200)
        );
        assignIfDefined(out, 'executiveSummary', coerceOptionalString(src.executiveSummary, 1000));
        const cleanExpiry = normalizeIsoDateString(src.verifiedEffectiveExpiryDate);
        if (cleanExpiry) {
            out.verifiedEffectiveExpiryDate = cleanExpiry;
        } else if (src.verifiedEffectiveExpiryDate === null) {
            out.verifiedEffectiveExpiryDate = null;
        }
        const grantorOrHolder = coerceOptionalString(src.verifiedGrantorOrHolderName, 200);
        if (grantorOrHolder) {
            out.verifiedGrantorOrHolderName = grantorOrHolder;
        } else if (src.verifiedGrantorOrHolderName === null) {
            out.verifiedGrantorOrHolderName = null;
        }
        const rol = coerceOptionalString(src.rolNacionalMinero, 64);
        if (rol) {
            out.rolNacionalMinero = rol;
        } else if (src.rolNacionalMinero === null) {
            out.rolNacionalMinero = null;
        }
        const surf = coerceNumberValue(src.surfaceHa, { positive: true, max: 1_000_000 });
        if (surf !== undefined) {
            out.surfaceHa = surf;
        } else if (src.surfaceHa === null) {
            out.surfaceHa = null;
        }
        out.proposedFields = sanitizeProposedFieldsArray(src.proposedFields);
        out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 40);
        return out;
    }

    // DYNAMIC_OFFTAKE_DIGEST
    assignIfDefined(out, 'buyerEntityName', coerceOptionalString(src.buyerEntityName, 200));
    assignIfDefined(out, 'modality', coerceOptionalString(src.modality, 160));
    assignIfDefined(out, 'contractEndDate', sanitizeOptionalDateField(src.contractEndDate));
    assignIfDefined(
        out,
        'monthlyVolumeLimitTms',
        coerceNumberValue(src.monthlyVolumeLimitTms, { nonnegative: true })
    );
    assignIfDefined(out, 'enamiPadronNumber', coerceOptionalString(src.enamiPadronNumber));
    assignIfDefined(out, 'enamiIssueDate', sanitizeOptionalDateField(src.enamiIssueDate));
    assignIfDefined(out, 'enamiExpiryDate', sanitizeOptionalDateField(src.enamiExpiryDate));
    if (Array.isArray(src.enamiEnabledPlants)) {
        const plants = sanitizeStringArray(src.enamiEnabledPlants, 40, 120);
        if (plants.length > 0) out.enamiEnabledPlants = plants;
    }
    out.criticalFacts = sanitizeDynamicFactsArray(src.criticalFacts, 200);
    out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 100);
    out.aiCrossCheckFlags = sanitizeCrossCheckFlagsArray(src.aiCrossCheckFlags, 40);
    return out;
}

type TgrDocSubtype = 'CERTIFICADO_PAGO' | 'COMPROBANTE_TRANSACCION';

/**
 * Detecta determinísticamente si un texto TGR corresponde a:
 * - `CERTIFICADO_PAGO`: Certificado de Pago oficial (Formulario 40 con códigos 0003..0118 / `0013 ROL NACIONAL`).
 * - `COMPROBANTE_TRANSACCION`: Comprobante bancario de transacción TGR (`Rut - Rol`, `Institución Recaudadora`, `Identificador de Transacción`).
 */
export function detectTgrDocumentSubtype(rawText: string): TgrDocSubtype | undefined {
    const upper = stripAccentsUpper(rawText);
    if (!upper) return undefined;

    const hasCertTitle = /CERTIFICADO\s+DE\s+PAGO/.test(upper);
    const hasRolNacionalCode =
        /ROL\s+NACIONAL/.test(upper) && /(?:^|[\s|;:])0013(?=$|[\s|;:])/.test(upper);
    const hasNroCertificado = /\bN(?:RO|°|º)?\.?\s*CERTIFICADO\b/.test(upper);
    const matrixCodeMatches =
        upper.match(/(?:^|[\s|;:])(0009|0016|0017|0029|0118)(?=$|[\s|;:])/g) || [];

    const hasCompTitle = /COMPROBANTE\s+DE\s+TRANSACCION/.test(upper);
    const hasBankOrTxId =
        /INSTITUCION\s+RECAUDADORA/.test(upper) ||
        /IDENTIFICADOR\s+DE\s+TRANSACCION/.test(upper);
    const hasRutRolForm40 =
        /\bRUT\s*[-–—/]\s*ROL\b/.test(upper) &&
        /\bFORMULARIO\b[\s:.\r\n]*40\b/.test(upper) &&
        !hasRolNacionalCode;

    if (
        hasCertTitle ||
        hasRolNacionalCode ||
        hasNroCertificado ||
        matrixCodeMatches.length >= 2 ||
        (matrixCodeMatches.length >= 1 && !hasCompTitle && !hasBankOrTxId)
    ) {
        return 'CERTIFICADO_PAGO';
    }

    if (hasCompTitle || hasBankOrTxId || hasRutRolForm40) {
        return 'COMPROBANTE_TRANSACCION';
    }

    return undefined;
}

function formatChileanRutIfValid(rawRut: string): string {
    const trimmed = String(rawRut || '').trim().toUpperCase();
    if (!trimmed) return '';
    const chk = validateTaxId(trimmed, 'CL');
    return chk.valid ? chk.formatted : trimmed;
}

function parseTgrDateValue(raw: string): string | undefined {
    const clean = String(raw || '').trim();
    if (!clean) return undefined;
    const iso = clean.match(/\b(20\d{2}|19\d{2})-(\d{2})-(\d{2})\b/);
    if (iso) {
        return `${iso[1]}-${iso[2]}-${iso[3]}`;
    }
    const cl = clean.match(/\b(\d{2})[/-](\d{2})[/-](20\d{2}|19\d{2})\b/);
    if (cl) {
        const day = Number(cl[1]);
        const month = Number(cl[2]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            return `${cl[3]}-${cl[2]}-${cl[1]}`;
        }
    }
    return undefined;
}

function cleanTgrFolioString(raw: string): string | undefined {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return undefined;
    const m = trimmed.match(/(\d{1,3}(?:\.\d{3})+|\d{5,12})/);
    if (!m) return undefined;
    return m[1].replace(/\./g, '');
}

interface TgrBoxSpec {
    code: string;
    labelPattern: RegExp;
}

const TGR_CERT_BOX_SPECS: readonly TgrBoxSpec[] = [
    { code: '0003', labelPattern: /^(?:N[°º]?\s*(?:DE\s+)?RUT|RUT)\b/i },
    { code: '0007', labelPattern: /^(?:ORDEN\s+O\s+FOLIO|FOLIO)\b/i },
    { code: '0008', labelPattern: /^NOMBRE\s+CIUDAD\b/i },
    { code: '0009', labelPattern: /^NOMBRE\s+PERTENEC\w*/i },
    { code: '0012', labelPattern: /^REG\s*\/?\s*PROV\s*\/?\s*COMUNA\b/i },
    { code: '0013', labelPattern: /^ROL\s+NACIONAL(?:\s+MINERO)?\b/i },
    { code: '0014', labelPattern: /^INICIO\s+PERIOD\.?\s*PAGO\b/i },
    { code: '0015', labelPattern: /^FECHA\s+VENCIMIENTO\b/i },
    { code: '0016', labelPattern: /^CANTIDAD\s+PERTENENCIAS(?:\s+TOTAL)?\b/i },
    { code: '0017', labelPattern: /^CANTIDAD\s+HECTAREA(?:S)?(?:\s+TOTAL)?\b/i },
    { code: '0018', labelPattern: /^NOMBRE\s+COMUNA\b/i },
    { code: '0019', labelPattern: /^UBICACION\s+PERTENEN\w*/i },
    { code: '0028', labelPattern: /^REG\.?\s*PROPIEDAD\s*(?:D\s*\/\s*P)?\b/i },
    { code: '0029', labelPattern: /^FOJAS\b/i },
    { code: '0031', labelPattern: /^NUMERO\b/i },
    { code: '0032', labelPattern: /^A[ÑN]O\b/i },
    { code: '0070', labelPattern: /^TASA\s+ANUAL\b/i },
    { code: '0075', labelPattern: /^VALOR\s+EXP\.?\s*EN\s+UTM\b/i },
    { code: '0077', labelPattern: /^VALOR\s+UTM\s+MES\s+DE\s+PAGO\b/i },
    { code: '0114', labelPattern: /^TERM\.?\s*PERIOD\.?\s*PAGO\b/i },
    { code: '0118', labelPattern: /^COMUNA\s+CONSERVADOR(?:\s+DE\s+MINAS)?\b/i },
];

const TGR_CERT_BOX_MAP = new Map<string, TgrBoxSpec>(TGR_CERT_BOX_SPECS.map((s) => [s.code, s]));

const TGR_CERT_LABEL_BEFORE_CODE_FRAGMENT =
    '(?:N[°º]?\\s*(?:DE\\s+)?RUT\\s+0003|ORDEN\\s+O\\s+FOLIO\\s+0007|NOMBRE\\s+CIUDAD\\s+0008|NOMBRE\\s+PERTENEC\\w*\\s+0009|REG\\s*/?\\s*PROV\\s*/?\\s*COMUNA\\s+0012|ROL\\s+NACIONAL(?:\\s+MINERO)?\\s+0013|INICIO\\s+PERIOD\\.?\\s*PAGO\\s+0014|FECHA\\s+VENCIMIENTO\\s+0015|CANTIDAD\\s+PERTENENCIAS(?:\\s+TOTAL)?\\s+0016|CANTIDAD\\s+HECTAREA(?:S)?(?:\\s+TOTAL)?\\s+0017|NOMBRE\\s+COMUNA\\s+0018|UBICACION\\s+PERTENEN\\w*\\s+0019|REG\\.?\\s*PROPIEDAD\\s*(?:D\\s*/\\s*P)?\\s+0028|FOJAS\\s+0029|NUMERO\\s+0031|A[ÑN]O\\s+0032|TASA\\s+ANUAL\\s+0070|VALOR\\s+EXP\\.?\\s*EN\\s+UTM\\s+0075|VALOR\\s+UTM\\s+MES\\s+DE\\s+PAGO\\s+0077|TERM\\.?\\s*PERIOD\\.?\\s*PAGO\\s+0114|COMUNA\\s+CONSERVADOR(?:\\s+DE\\s+MINAS)?\\s+0118)\\b';

const TGR_CERT_CODE_BEFORE_LABEL_FRAGMENT =
    '(?:0003|0007|0008|0009|0012|0013|0014|0015|0016|0017|0018|0019|0028|0029|0031|0032|0070|0075|0077|0114|0118)\\b(?:\\s*(?:N[°º]?\\s*(?:DE\\s+)?RUT|ORDEN\\s+O\\s+FOLIO|NOMBRE\\s+CIUDAD|NOMBRE\\s+PERTENEC\\w*|REG\\s*/?\\s*PROV\\s*/?\\s*COMUNA|ROL\\s+NACIONAL(?:\\s+MINERO)?|INICIO\\s+PERIOD\\.?\\s*PAGO|FECHA\\s+VENCIMIENTO|CANTIDAD\\s+PERTENENCIAS(?:\\s+TOTAL)?|CANTIDAD\\s+HECTAREA(?:S)?(?:\\s+TOTAL)?|NOMBRE\\s+COMUNA|UBICACION\\s+PERTENEN\\w*|REG\\.?\\s*PROPIEDAD\\s*(?:D\\s*/\\s*P)?|FOJAS|NUMERO|A[ÑN]O|TASA\\s+ANUAL|VALOR\\s+EXP\\.?\\s*EN\\s+UTM|VALOR\\s+UTM\\s+MES\\s+DE\\s+PAGO|TERM\\.?\\s*PERIOD\\.?\\s*PAGO|COMUNA\\s+CONSERVADOR(?:\\s+DE\\s+MINAS)?))?';

const TGR_CERT_STOP_BOUNDARY_FRAGMENT =
    '(?:FECHA\\s+PAGO|IDENT\\.?\\s*TRANSACCION|IDENTIFICADOR\\s+DE\\s+TRANSACCION|TOTAL\\s+PAGADO|TOTAL\\s+A\\s+PAGAR|SANCION\\s+ART\\.?\\s*149|N(?:RO|°|º)?\\.?\\s*CERTIFICADO|TIMBRE\\s+ELECTRONICO|FORMULARIO\\s*[:.]?\\s*40\\b|NOMBRE\\s*:)';

const TGR_CERT_BOUNDARY_REGEX = new RegExp(
    `(?:^|[\\s|;])(${TGR_CERT_LABEL_BEFORE_CODE_FRAGMENT}|${TGR_CERT_CODE_BEFORE_LABEL_FRAGMENT}|${TGR_CERT_STOP_BOUNDARY_FRAGMENT})`,
    'gi'
);

function parseTgrHeaderCell(cell: string): { code: string; inlineValue: string } | null {
    const codeFirst = cell.match(
        /^(0003|0007|0008|0009|0012|0013|0014|0015|0016|0017|0018|0019|0028|0029|0031|0032|0070|0075|0077|0114|0118)\b\s*(.*)$/
    );
    if (codeFirst) {
        const code = codeFirst[1];
        const spec = TGR_CERT_BOX_MAP.get(code);
        let rest = codeFirst[2].trim();
        if (spec) rest = rest.replace(spec.labelPattern, '').trim();
        return { code, inlineValue: rest };
    }
    const labelFirst = cell.match(
        /^(.+?)\s+(0003|0007|0008|0009|0012|0013|0014|0015|0016|0017|0018|0019|0028|0029|0031|0032|0070|0075|0077|0114|0118)\b\s*(.*)$/
    );
    if (labelFirst) {
        const code = labelFirst[2];
        const spec = TGR_CERT_BOX_MAP.get(code);
        if (spec && spec.labelPattern.test(labelFirst[1].trim())) {
            return { code, inlineValue: labelFirst[3].trim() };
        }
    }
    return null;
}

function extractTgrCertCodeMap(rawText: string): Record<string, string> {
    const out: Record<string, string> = {};
    const lines = String(rawText || '')
        .split(/\r?\n/)
        .map((l) => l.trimEnd());

    // Pass 1: Filas multi-columna donde la línea i contiene varios encabezados `00XX LABEL` o `LABEL 00XX`
    // y la línea i+1 contiene los valores alineados por columnas (`\s{2,}` o `\t`).
    for (let i = 0; i < lines.length - 1; i++) {
        const headerLine = lines[i].trim();
        if (!headerLine) continue;
        const cells = headerLine
            .split(/\t|\s{2,}/)
            .map((c) => c.trim())
            .filter(Boolean);
        if (cells.length < 2) continue;

        const parsedHeaders: Array<{ code: string; inlineValue: string }> = [];
        for (const cell of cells) {
            const parsed = parseTgrHeaderCell(cell);
            if (!parsed) break;
            parsedHeaders.push(parsed);
        }

        if (parsedHeaders.length === cells.length && parsedHeaders.every((h) => !h.inlineValue)) {
            const nextLine = (lines[i + 1] || '').trim();
            if (!nextLine) continue;
            if (
                /^(?:0003|0007|0008|0009|0012|0013|0014|0015|0016|0017|0018|0019|0028|0029|0031|0032|0070|0075|0077|0114|0118)\b/.test(
                    nextLine
                )
            ) {
                continue;
            }
            const valCells = nextLine
                .split(/\t|\s{2,}/)
                .map((c) => c.trim())
                .filter(Boolean);
            if (valCells.length === parsedHeaders.length) {
                for (let j = 0; j < parsedHeaders.length; j++) {
                    const code = parsedHeaders[j].code;
                    let val = valCells[j];
                    // Manejar salto de línea de continuación para `0019` (ej. `COS MANTOS` / `BLANCOS`)
                    if (code === '0019' && j === parsedHeaders.length - 1 && i + 2 < lines.length) {
                        const cont = lines[i + 2].trim();
                        if (
                            cont &&
                            !/^(?:0\d{3}|FECHA|IDENT|TOTAL|SANCION|NRO|N°|NOMBRE|TIMBRE)/i.test(cont) &&
                            cont.split(/\t|\s{2,}/).length === 1
                        ) {
                            val = `${val} ${cont}`.trim();
                        }
                    }
                    if (val && !out[code]) out[code] = val;
                }
            }
        }
    }

    // Pass 2: Segmentación global por anclas TGR (soporta `00XX LABEL VAL`, `LABEL 00XX VAL`, saltos y multilínea en 0019)
    const normalizedText = String(rawText || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
    const anchors: Array<{ code?: string; start: number; end: number }> = [];
    const re = new RegExp(TGR_CERT_BOUNDARY_REGEX.source, 'gi');
    let match: RegExpExecArray | null;
    while ((match = re.exec(normalizedText)) !== null) {
        const full = match[1];
        const leadingOffset = match[0].length - full.length;
        const start = match.index + leadingOffset;
        const end = start + full.length;

        const labelBeforeCodeMatch = full.match(
            /\s+(0003|0007|0008|0009|0012|0013|0014|0015|0016|0017|0018|0019|0028|0029|0031|0032|0070|0075|0077|0114|0118)$/
        );
        if (labelBeforeCodeMatch) {
            anchors.push({ code: labelBeforeCodeMatch[1], start, end });
            continue;
        }

        const codeMatch = full.match(/^(\d{4})\b/);
        if (codeMatch) {
            const code = codeMatch[1];
            const afterCode = full.slice(4).trim();
            const spec = TGR_CERT_BOX_MAP.get(code);
            const hasLabel = Boolean(spec && afterCode && spec.labelPattern.test(afterCode));
            const atLineStart = start === 0 || normalizedText[start - 1] === '\n';
            // Evitar falsos positivos si un valor numérico (ej. fojas/número) coincide con un código sin etiqueta en mitad de línea
            if (!hasLabel && !atLineStart) continue;
            anchors.push({ code, start, end });
        } else {
            anchors.push({ start, end });
        }
    }

    for (let i = 0; i < anchors.length; i++) {
        const cur = anchors[i];
        if (!cur.code) continue;
        const nextStart = i + 1 < anchors.length ? anchors[i + 1].start : normalizedText.length;
        let segment = normalizedText
            .slice(cur.end, nextStart)
            .replace(/[\r\n]+/g, ' ')
            .replace(/^[|:\s-]+/, '')
            .replace(/[|\s]+$/, '')
            .replace(/\s+/g, ' ')
            .trim();
        const spec = TGR_CERT_BOX_MAP.get(cur.code);
        if (spec) {
            segment = segment.replace(spec.labelPattern, '').replace(/^[:\s-]+/, '').trim();
        }
        if (segment && !out[cur.code]) {
            out[cur.code] = segment;
        }
    }

    return out;
}

function enrichComprobanteTransaccion(
    clean: Record<string, any>,
    rawText: string,
    combinedEvidenceText: string,
    extraFields: Array<{ fieldPath?: string; label?: string; value?: string; verbatimExcerpt?: string }>
): Record<string, any> {
    const text = String(rawText || '');
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    // 1. `Rut - Rol` -> ÚNICAMENTE `ownerTaxId` (JAMÁS `rolNacionalMinero`)
    let rescuedRut: string | undefined;
    const inlineRutMatch = text.match(
        /\bRUT\s*[-–—/]\s*ROL\s*[:.]?\s*(?:\r?\n\s*)?(\d{1,2}(?:\.?\d{3}){2}-[\dkK]|\d{7,8}-[\dkK])\b/i
    );
    if (inlineRutMatch?.[1]) {
        rescuedRut = inlineRutMatch[1];
    } else if (/\bRUT\s*[-–—/]\s*ROL\b/i.test(text)) {
        for (const line of lines) {
            if (/Identificador\s+de\s+Transacc/i.test(line)) continue;
            const colRut = line.match(/^(\d{1,2}(?:\.?\d{3}){2}-[\dkK]|\d{7,8}-[\dkK])$/);
            if (colRut?.[1]) {
                rescuedRut = colRut[1];
                break;
            }
        }
    }
    if (!rescuedRut && extraFields.length > 0) {
        for (const field of extraFields) {
            const hint = `${field.fieldPath || ''} ${field.label || ''}`;
            if (/identificador|transacc/i.test(hint)) continue;
            if (!/\b(rut|rol)\b/i.test(hint)) continue;
            const m = String(field.value || '').match(/\b(\d{1,2}(?:\.?\d{3}){2}-[\dkK]|\d{7,8}-[\dkK])\b/);
            if (m?.[1]) {
                rescuedRut = m[1];
                break;
            }
        }
    }

    // Si la IA puso por error el RUT (u otro valor no 0013) en `rolNacionalMinero`, rescatar a `ownerTaxId` si aplica y ELIMINAR `rolNacionalMinero`
    if (!rescuedRut && !clean.ownerTaxId && typeof clean.rolNacionalMinero === 'string') {
        const chk = validateTaxId(clean.rolNacionalMinero, 'CL');
        if (chk.valid) {
            rescuedRut = clean.rolNacionalMinero;
        }
    }
    delete clean.rolNacionalMinero;

    if (rescuedRut) {
        clean.ownerTaxId = formatChileanRutIfValid(rescuedRut);
    } else if (clean.ownerTaxId) {
        clean.ownerTaxId = formatChileanRutIfValid(String(clean.ownerTaxId));
    }

    // 2. Folio (`Folio`)
    if (!clean.folioNumber && text) {
        const folioMatch = text.match(/\bFolio\s*[:.]?\s*(?:\r?\n\s*)?(\d{1,3}(?:\.\d{3})+|\d{5,12})\b/i);
        if (folioMatch?.[1]) {
            clean.folioNumber = cleanTgrFolioString(folioMatch[1]) || folioMatch[1].trim();
        } else if (/\bFolio\b/i.test(text) && /\bFormulario\b/i.test(text)) {
            const folioLine = lines.find((l) => /^\d{6,10}$/.test(l));
            if (folioLine) clean.folioNumber = folioLine;
        }
    } else if (typeof clean.folioNumber === 'string') {
        clean.folioNumber = cleanTgrFolioString(clean.folioNumber) || clean.folioNumber.trim();
    }

    // 3. Vencimiento (`dueDate`, `latestPaidYear`, `paidYears`, `periodStartDate`, `periodEndDate`)
    if (!clean.dueDate && text) {
        const vencInline = text.match(
            /\bVencimiento\s*[:.]?\s*(?:\r?\n\s*)?(\d{2}[/-]\d{2}[/-](?:20\d{2}|19\d{2}))\b/i
        );
        if (vencInline?.[1]) {
            const parsed = parseTgrDateValue(vencInline[1]);
            if (parsed) clean.dueDate = parsed;
        } else if (/\bVencimiento\b/i.test(text)) {
            const march31 = lines.find((l) => /^31[/-]03[/-]20\d{2}$/.test(l));
            const fallbackDate = march31 || lines.find((l) => /^\d{2}[/-]\d{2}[/-]20\d{2}$/.test(l));
            if (fallbackDate) {
                const parsed = parseTgrDateValue(fallbackDate);
                if (parsed) clean.dueDate = parsed;
            }
        }
    }
    if (clean.dueDate && clean.latestPaidYear === undefined) {
        const dy = Number(String(clean.dueDate).slice(0, 4));
        const dm = Number(String(clean.dueDate).slice(5, 7));
        const derivedYear = dm <= 2 ? dy - 1 : dy;
        if (Number.isInteger(derivedYear) && derivedYear >= 2000 && derivedYear <= 2100) {
            clean.latestPaidYear = derivedYear;
        }
    }
    if (clean.latestPaidYear !== undefined) {
        const yr = Number(clean.latestPaidYear);
        const prevYears = Array.isArray(clean.paidYears) ? clean.paidYears : [];
        clean.paidYears = Array.from(new Set([...prevYears, yr])).sort((a, b) => a - b);
        if (!clean.periodStartDate) clean.periodStartDate = `${yr}-03-01`;
        if (!clean.periodEndDate) clean.periodEndDate = `${yr + 1}-02-28`;
    }

    // 4. Fecha Pago (`paymentDate`)
    if (!clean.paymentDate && text) {
        const payMatch = text.match(
            /\bFecha\s+(?:de\s+)?Pago\s*[:.]?\s*(?:\r?\n\s*)?(\d{2}[/-]\d{2}[/-]20\d{2})\b/i
        );
        if (payMatch?.[1]) {
            const parsed = parseTgrDateValue(payMatch[1]);
            if (parsed) clean.paymentDate = parsed;
        } else if (/\bFecha\s+(?:de\s+)?Pago\b/i.test(text)) {
            const tsLine = lines.find((l) =>
                /^\d{2}[/-]\d{2}[/-]20\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(l)
            );
            if (tsLine) {
                const parsed = parseTgrDateValue(tsLine);
                if (parsed) clean.paymentDate = parsed;
            }
        }
    }

    // 5. Moneda de Pago (`currency`)
    if (!clean.currency && text) {
        const curInline = text.match(/\bMoneda(?:\s+de\s+Pago)?\s*[:.]?\s*([A-Z]{3})\b/i);
        if (curInline?.[1]) {
            clean.currency = curInline[1].toUpperCase();
        } else {
            const curLine = lines.find((l) => /^(CLP|USD|EUR|UF|UTM)$/.test(l));
            if (curLine) clean.currency = curLine;
        }
    }

    // 6. Total Pagado (`totalPagadoClp`)
    if (clean.totalPagadoClp === undefined && text) {
        const totalInline = text.match(
            /\bTotal\s+Pagado\s*[:.]?\s*(?:\r?\n\s*)?(?:\$\s*|CLP\s*)?(\d{1,3}(?:\.\d{3})+|\d+)\b/i
        );
        if (totalInline?.[1]) {
            const n = coerceNumberValue(totalInline[1], { nonnegative: true });
            if (n !== undefined) clean.totalPagadoClp = n;
        } else if (/\bTotal\s+Pagado\b/i.test(text)) {
            const amountLine = lines.find((l) => /^(?:\$\s*|CLP\s*)?\d{1,3}(?:\.\d{3})+$/.test(l));
            if (amountLine) {
                const n = coerceNumberValue(stripCurrencySymbolsForNumeric(amountLine), {
                    nonnegative: true,
                });
                if (n !== undefined) clean.totalPagadoClp = n;
            }
        }
    }

    // 7. Identificador de Transacción (`transactionId`)
    if (!clean.transactionId && text) {
        const txInline = text.match(
            /\bIdentificador\s+(?:de\s+)?Transacci[oó]n\s*[:.]?\s*(?:\r?\n\s*)?([A-Z0-9]{4,20}(?:-[A-Z0-9]{4,20})+|\d{10,24})\b/i
        );
        if (txInline?.[1]) {
            clean.transactionId = txInline[1].trim();
        } else {
            const txLine = lines.find((l) => /^\d{6,14}-\d{6,14}$/.test(l));
            if (txLine) clean.transactionId = txLine;
        }
    }

    // 8. Institución Recaudadora (`bankInstitution`)
    if (!clean.bankInstitution && text) {
        const bankInline = text.match(
            /\bInstituci[oó]n\s+Recaudadora\s*[:.]?\s*(?!Identificador\b)([^\r\n]+)$/im
        );
        if (bankInline?.[1]) {
            const cand = bankInline[1].trim();
            if (cand && !/^(?:Identificador|Fecha|Total|Moneda|Folio|Vencimiento)\b/i.test(cand)) {
                clean.bankInstitution = cand.slice(0, 120);
            }
        }
        if (!clean.bankInstitution && /\bInstituci[oó]n\s+Recaudadora\b/i.test(text)) {
            const tsIdx = lines.findIndex((l) =>
                /^\d{2}[/-]\d{2}[/-]20\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(l)
            );
            if (tsIdx >= 0 && tsIdx + 1 < lines.length) {
                const nextCand = lines[tsIdx + 1];
                if (
                    nextCand &&
                    !/^\d{6,14}-\d{6,14}$/.test(nextCand) &&
                    !/^(?:CLP|USD|\d+)$/.test(nextCand)
                ) {
                    clean.bankInstitution = nextCand.slice(0, 120);
                }
            }
        }
    }

    // 9. Recargo por pago fuera de plazo (`latePaymentWithSurcharge`)
    if (
        clean.paymentDate &&
        clean.dueDate &&
        /^\d{4}-\d{2}-\d{2}$/.test(String(clean.paymentDate)) &&
        /^\d{4}-\d{2}-\d{2}$/.test(String(clean.dueDate)) &&
        String(clean.paymentDate) > String(clean.dueDate)
    ) {
        clean.latePaymentWithSurcharge = true;
    }

    // 10. Cero `reducedBenefit: false` inventado en Comprobante de Transacción
    const hasRebajaMention = /(?:rebaj|142\s*(?:bis|ter)|pequeñ[ao]\s+miner|0[.,]1\s*utm)/i.test(
        combinedEvidenceText
    );
    if (!hasRebajaMention) {
        delete clean.reducedBenefit;
    }

    return clean;
}

function enrichCertificadoPago(
    clean: Record<string, any>,
    rawText: string,
    combinedEvidenceText: string
): Record<string, any> {
    const text = String(rawText || '');
    const codeMap = extractTgrCertCodeMap(text);

    // `Nombre:` -> `payerName` / `ownerName`
    const nombreMatch = text.match(/(?:^|\n)\s*Nombre\s*:\s*([^\r\n]+)/i);
    if (nombreMatch?.[1]) {
        const nombreVal = nombreMatch[1]
            .replace(/\s+(?:0003|0007|Orden\s+o\s+folio|N[°º]?\s*(?:de\s+)?Rut).*$/i, '')
            .trim();
        if (nombreVal) {
            if (!clean.payerName) clean.payerName = nombreVal.slice(0, 200);
            if (!clean.ownerName) clean.ownerName = nombreVal.slice(0, 180);
        }
    }

    // `0003` (N de Rut) -> `ownerTaxId`
    const rutRaw =
        codeMap['0003'] ||
        text.match(/\b0003\b[\s|]*(?:N[°º]?\s*(?:de\s+)?Rut)?\s*[:.]?\s*(\d{1,2}(?:\.?\d{3}){2}-[\dkK]|\d{7,8}-[\dkK])/i)?.[1];
    if (rutRaw) {
        const m = rutRaw.match(/(\d{1,2}(?:\.?\d{3}){2}-[\dkK]|\d{7,8}-[\dkK])/i);
        if (m?.[1]) {
            clean.ownerTaxId = formatChileanRutIfValid(m[1]);
        }
    } else if (clean.ownerTaxId) {
        clean.ownerTaxId = formatChileanRutIfValid(String(clean.ownerTaxId));
    }

    // `0007` (Orden o folio) -> `folioNumber`
    const folioRaw =
        codeMap['0007'] ||
        text.match(/\b0007\b[\s|]*(?:Orden\s+o\s+folio)?\s*[:.]?\s*(\d{1,3}(?:\.\d{3})+|\d{5,12})/i)?.[1];
    if (folioRaw) {
        const folioClean = cleanTgrFolioString(folioRaw);
        if (folioClean) clean.folioNumber = folioClean;
    } else if (typeof clean.folioNumber === 'string') {
        clean.folioNumber = cleanTgrFolioString(clean.folioNumber) || clean.folioNumber.trim();
    }

    // `0018` (Nombre comuna) / `0008` (NOMBRE CIUDAD) -> `commune`
    const communeRaw = codeMap['0018'] || codeMap['0008'];
    if (communeRaw && !clean.commune) {
        clean.commune = communeRaw.slice(0, 100);
    }

    // `0009` (NOMBRE PERTENEC) -> `concessionName`
    if (codeMap['0009'] && !clean.concessionName) {
        clean.concessionName = codeMap['0009'].slice(0, 180);
    }

    // `0012` (REG/PROV/COMUNA) -> `regProvComunaCode`
    if (codeMap['0012']) {
        const regCode = codeMap['0012'].match(/\b(\d{3,6})\b/)?.[1] || codeMap['0012'].slice(0, 24);
        if (regCode) clean.regProvComunaCode = regCode;
    }

    // `0013` (ROL NACIONAL) -> `rolNacionalMinero` (PRIORIDAD ABSOLUTA)
    const rol0013Raw =
        codeMap['0013'] ||
        text.match(/(?:0013\s+ROL\s+NACIONAL|ROL\s+NACIONAL\s+0013|0013)\s*[:.]?\s*(?:\r?\n\s*)?([0-9][0-9.-]{5,20}[0-9Kk]?)/i)?.[1];
    if (rol0013Raw) {
        const rolToken = rol0013Raw.match(/\b([0-9]{6,14}(?:-[0-9Kk])?|[0-9]{1,5}-[0-9]{3,8}-[0-9Kk])\b/)?.[1] || rol0013Raw.trim();
        if (rolToken) {
            clean.rolNacionalMinero = rolToken.toUpperCase().slice(0, 64);
        }
    }

    // `0014` (INICIO PERIOD.PAGO) -> `periodStartDate`
    if (codeMap['0014']) {
        const d = parseTgrDateValue(codeMap['0014']);
        if (d) clean.periodStartDate = d;
    }

    // `0114` (TERM.PERIOD.PAGO) -> `periodEndDate`
    if (codeMap['0114']) {
        const d = parseTgrDateValue(codeMap['0114']);
        if (d) clean.periodEndDate = d;
    }

    // `0015` (Fecha vencimiento) -> `dueDate`, `latestPaidYear`, `paidYears`
    if (codeMap['0015']) {
        const d = parseTgrDateValue(codeMap['0015']);
        if (d) {
            clean.dueDate = d;
            const dy = Number(d.slice(0, 4));
            const dm = Number(d.slice(5, 7));
            const dueYear = dm <= 2 ? dy - 1 : dy;
            if (Number.isInteger(dueYear) && dueYear >= 2000 && dueYear <= 2100) {
                clean.latestPaidYear = dueYear;
                const prevYears = Array.isArray(clean.paidYears) ? clean.paidYears : [];
                clean.paidYears = Array.from(new Set([...prevYears, dueYear])).sort((a, b) => a - b);
                if (!clean.periodStartDate) clean.periodStartDate = `${dueYear}-03-01`;
                if (!clean.periodEndDate) clean.periodEndDate = `${dueYear + 1}-02-28`;
            }
        }
    }

    // `0016` (CANTIDAD PERTENENCIAS TOTAL) -> `cantidadPertenencias`
    if (codeMap['0016']) {
        const n = coerceNumberValue(codeMap['0016'], { integer: true, positive: true, max: 10_000 });
        if (n !== undefined) clean.cantidadPertenencias = n;
    }

    // `0017` (CANTIDAD HECTAREA TOTAL) -> `surfaceHa`
    if (codeMap['0017']) {
        const n = coerceNumberValue(codeMap['0017'], { nonnegative: true });
        if (n !== undefined) clean.surfaceHa = n;
    }

    // `0019` (UBICACION PERTENEN) -> `ubicacionPertenencia`
    if (codeMap['0019']) {
        clean.ubicacionPertenencia = codeMap['0019'].slice(0, 240);
    }

    // `0028` (REG. PROPIEDAD D/P) -> `registroTipo`
    if (codeMap['0028']) {
        const val28 = stripAccentsUpper(codeMap['0028']);
        if (val28 === 'D' || val28.startsWith('D ') || val28.includes('DESCUBR')) {
            clean.registroTipo = 'DESCUBRIMIENTOS';
        } else if (val28 === 'P' || val28.startsWith('P ') || val28.includes('PROPIED')) {
            clean.registroTipo = 'PROPIEDAD';
        }
    }

    // `0029` (FOJAS) -> `fojas`
    if (codeMap['0029']) {
        const fojasVal = codeMap['0029'].match(/\b([0-9A-Za-z.-]{1,32})\b/)?.[1] || codeMap['0029'];
        if (fojasVal) clean.fojas = fojasVal.slice(0, 32);
    }

    // `0031` (NUMERO) -> `numero`
    if (codeMap['0031']) {
        const numVal = codeMap['0031'].match(/\b([0-9A-Za-z.-]{1,32})\b/)?.[1] || codeMap['0031'];
        if (numVal) clean.numero = numVal.slice(0, 32);
    }

    // `0032` (AÑO) -> `anio`
    if (codeMap['0032']) {
        const anioNum = coerceNumberValue(codeMap['0032'], { integer: true, min: 1900, max: 2100 });
        if (anioNum !== undefined) clean.anio = anioNum;
    }

    // `0070` (TASA ANUAL) -> `tasaAnual` + `reducedBenefit`
    if (codeMap['0070']) {
        clean.tasaAnual = codeMap['0070'].slice(0, 64);
    }
    if (clean.tasaAnual) {
        if (/(?:utm\s*\/\s*10|0[.,]1|1\s*\/\s*10|rebaj)/i.test(String(clean.tasaAnual))) {
            clean.reducedBenefit = true;
        }
    } else if (
        clean.reducedBenefit === false &&
        !/(?:rebaj|142\s*(?:bis|ter)|pequeñ[ao]\s+miner|0[.,]1\s*utm)/i.test(combinedEvidenceText)
    ) {
        delete clean.reducedBenefit;
    }

    // `0075` (VALOR EXP. EN UTM) -> `valorUtm`
    if (codeMap['0075']) {
        const n = coerceNumberValue(stripCurrencySymbolsForNumeric(codeMap['0075']), {
            nonnegative: true,
            max: 1_000_000,
        });
        if (n !== undefined) clean.valorUtm = n;
    }

    // `0077` (VALOR UTM MES DE PAGO) -> `valorUtmMesPago`
    if (codeMap['0077']) {
        const n = coerceNumberValue(stripCurrencySymbolsForNumeric(codeMap['0077']), {
            nonnegative: true,
            max: 10_000_000,
        });
        if (n !== undefined) clean.valorUtmMesPago = n;
    }

    // `0118` (COMUNA CONSERVADOR DE MINAS) -> `conservadorComuna`
    if (codeMap['0118']) {
        clean.conservadorComuna = codeMap['0118'].slice(0, 120);
    }

    // `Fecha pago` -> `paymentDate`
    const fechaPagoMatch = text.match(
        /\bFecha\s+(?:de\s+)?pago\s*[:.]?\s*(?:\r?\n\s*)?(\d{2}[/-]\d{2}[/-]20\d{2}|20\d{2}-\d{2}-\d{2})\b/i
    );
    if (fechaPagoMatch?.[1]) {
        const parsed = parseTgrDateValue(fechaPagoMatch[1]);
        if (parsed) clean.paymentDate = parsed;
    }

    // `Ident. transacción` -> `transactionId`
    const txMatch = text.match(
        /\bIdent(?:ificador|\.)?\s*(?:de\s+)?transacci[oó]n\s*[:.]?\s*(?:\r?\n\s*)?([A-Z0-9-]{6,40})\b/i
    );
    if (txMatch?.[1]) {
        clean.transactionId = txMatch[1].trim().slice(0, 80);
    }

    // `Total pagado` / `Total a Pagar` Cód. `94` -> `totalPagadoClp`
    const totalMatch = text.match(
        /\b(?:Total\s+pagado|Total\s+a\s+Pagar)(?:\s*\(?(?:C[oó]d\.?\s*)?94\)?)?\s*[:.]?\s*(?:\$\s*|CLP\s*)?(\d{1,3}(?:\.\d{3})+|\d+)\b/i
    );
    if (totalMatch?.[1]) {
        const n = coerceNumberValue(totalMatch[1], { nonnegative: true, max: 100_000_000_000 });
        if (n !== undefined) clean.totalPagadoClp = n;
    }

    // `Sancion Art. 149` Cód. `93` -> `sancionArt149Clp`
    const sancionMatch = text.match(
        /\bSanci[oó]n\s+Art\.?\s*149(?:\s*\(?(?:C[oó]d\.?\s*)?93\)?)?\s*[:.]?\s*(?:\$\s*|CLP\s*)?(\d{1,3}(?:\.\d{3})+|\d+)\b/i
    );
    if (sancionMatch?.[1]) {
        const n = coerceNumberValue(sancionMatch[1], { nonnegative: true, max: 100_000_000_000 });
        if (n !== undefined) {
            clean.sancionArt149Clp = n;
            if (n > 0) clean.latePaymentWithSurcharge = true;
        }
    }

    // `Nro. certificado` -> `certificateNumber`
    const certMatch = text.match(/\bN(?:ro|°|º)?\.?\s*certificado\s*[:.]?\s*(?:\r?\n\s*)?([A-Z0-9-]{6,64})\b/i);
    if (certMatch?.[1]) {
        clean.certificateNumber = certMatch[1].trim().slice(0, 64);
    }

    return clean;
}

/**
 * Enriquece y normaliza determinísticamente datos TGR Formulario 40 sobre texto nativo re-hidratado:
 * - Diferencia `CERTIFICADO_PAGO` vs `COMPROBANTE_TRANSACCION` vía `detectTgrDocumentSubtype`.
 * - En `COMPROBANTE_TRANSACCION`: `Rut - Rol` mapea ÚNICAMENTE a `ownerTaxId` (NUNCA `rolNacionalMinero`);
 *   rescata folio, vencimiento, fecha pago, total pagado, banco, transactionId, moneda y recargo por mora,
 *   omitiendo `reducedBenefit: false` inventado.
 * - En `CERTIFICADO_PAGO`: parsea la matriz oficial TGR (`0003`..`0118`, `0013` Rol Nacional con prioridad
 *   absoluta, `93` Sanción Art. 149, `94` Total pagado, `Nro. certificado`, `Fecha pago`, `Ident. transacción`).
 */
export function enrichTgrPatentFromRawText(
    tgrPatent: Record<string, any> | undefined,
    rawText: string,
    _isForm40Hint: boolean = true,
    extraFields: Array<{
        fieldPath?: string;
        label?: string;
        value?: string;
        verbatimExcerpt?: string;
    }> = []
): Record<string, any> {
    const clean: Record<string, any> = tgrPatent ? { ...tgrPatent } : {};
    const text = String(rawText || '');
    const combinedEvidenceText = [
        text,
        ...extraFields.flatMap((f) => [f.label || '', f.value || '', f.verbatimExcerpt || '']),
    ].join('\n');

    const detectedSubtype =
        detectTgrDocumentSubtype(text) ?? detectTgrDocumentSubtype(combinedEvidenceText);
    const inferredSubtype: TgrDocSubtype | undefined =
        detectedSubtype ||
        (clean.documentSubtype === 'CERTIFICADO_PAGO' ||
        clean.documentSubtype === 'COMPROBANTE_TRANSACCION'
            ? clean.documentSubtype
            : clean.certificateNumber ||
              clean.registroTipo ||
              clean.fojas ||
              clean.tasaAnual ||
              clean.valorUtm !== undefined ||
              clean.regProvComunaCode
            ? 'CERTIFICADO_PAGO'
            : clean.bankInstitution ||
              (clean.transactionId && !clean.certificateNumber && !clean.fojas)
            ? 'COMPROBANTE_TRANSACCION'
            : undefined);

    if (inferredSubtype) {
        clean.documentSubtype = inferredSubtype;
    }

    if (inferredSubtype === 'COMPROBANTE_TRANSACCION') {
        return enrichComprobanteTransaccion(clean, text, combinedEvidenceText, extraFields);
    }

    if (inferredSubtype === 'CERTIFICADO_PAGO') {
        return enrichCertificadoPago(clean, text, combinedEvidenceText);
    }

    // Fallback conservador cuando no hay señal clara de subtipo: nunca promover `ownerTaxId` ni `Rut - Rol` a `rolNacionalMinero`
    if (!clean.folioNumber && text) {
        const folioMatch = text.match(/\bFolio\s*[:.]?\s*(?:\r?\n\s*)?(\d{1,3}(?:\.\d{3})+|\d{5,12})\b/i);
        if (folioMatch?.[1]) {
            clean.folioNumber = cleanTgrFolioString(folioMatch[1]) || folioMatch[1].trim();
        }
    }
    if (!clean.paymentDate && text) {
        const payMatch = text.match(
            /\bFecha\s+(?:de\s+)?Pago\s*[:.]?\s*(?:\r?\n\s*)?(\d{2}[/-]\d{2}[/-]20\d{2})\b/i
        );
        if (payMatch?.[1]) {
            const parsed = parseTgrDateValue(payMatch[1]);
            if (parsed) clean.paymentDate = parsed;
        }
    }
    if (clean.ownerTaxId) {
        clean.ownerTaxId = formatChileanRutIfValid(String(clean.ownerTaxId));
    }
    const hasRebajaMention = /(?:rebaj|142\s*(?:bis|ter)|pequeñ[ao]\s+miner|0[.,]1\s*utm)/i.test(
        combinedEvidenceText
    );
    if (clean.reducedBenefit === false && !hasRebajaMention) {
        delete clean.reducedBenefit;
    }

    return clean;
}

export const TgrPatentProposalSchema = z.object({
    documentSubtype: TgrDocumentSubtypeSchema.optional(),
    certificateNumber: z.string().trim().max(64).optional(),
    payerName: z.string().trim().max(200).optional(),
    ownerName: z.string().trim().max(180).optional(),
    ownerTaxId: z.string().trim().max(32).optional(),
    rolNacionalMinero: z.string().trim().max(64).optional(),
    concessionName: z.string().trim().max(180).optional(),
    concessionType: z.enum(['EXPLOITATION', 'EXPLORATION']).optional(),
    cantidadPertenencias: z.number().int().positive().max(10_000).optional(),
    surfaceHa: z.number().nonnegative().optional(),
    ubicacionPertenencia: z.string().trim().max(240).optional(),
    commune: z.string().trim().max(100).optional(),
    region: z.string().trim().max(100).optional(),
    regProvComunaCode: z.string().trim().max(24).optional(),
    registroTipo: z.enum(['PROPIEDAD', 'DESCUBRIMIENTOS']).optional(),
    fojas: z.string().trim().max(32).optional(),
    numero: z.string().trim().max(32).optional(),
    anio: z.number().int().min(1900).max(2100).optional(),
    conservadorComuna: z.string().trim().max(120).optional(),
    folioNumber: z.string().trim().max(80).optional(),
    dueDate: z.string().trim().optional(),
    periodStartDate: z.string().trim().optional(),
    periodEndDate: z.string().trim().optional(),
    paymentDate: z.string().trim().optional(),
    latestPaidYear: z.number().int().min(2000).max(2100).optional(),
    paidYears: z.array(z.number().int().min(2000).max(2100)).optional(),
    tasaAnual: z.string().trim().max(64).optional(),
    valorUtm: z.number().nonnegative().max(1_000_000).optional(),
    valorUtmMesPago: z.number().nonnegative().max(10_000_000).optional(),
    totalPagadoClp: z.number().nonnegative().max(100_000_000_000).optional(),
    sancionArt149Clp: z.number().nonnegative().max(100_000_000_000).optional(),
    reducedBenefit: z.boolean().optional(),
    latePaymentWithSurcharge: z.boolean().optional(),
    bankInstitution: z.string().trim().max(120).optional(),
    transactionId: z.string().trim().max(80).optional(),
    currency: z.string().trim().max(16).optional(),
});
export type TgrPatentProposal = z.infer<typeof TgrPatentProposalSchema>;

const LegalProposedFieldSchema = z.object({
    fieldPath: z.string().trim().min(1).max(120),
    section: z.string().trim().min(1).max(100),
    label: z.string().trim().min(1).max(160),
    value: z.string().trim().min(1).max(500),
    unit: z.string().trim().max(40).optional(),
    sourcePage: z.number().int().min(1).max(2000),
    verbatimExcerpt: z.string().trim().min(1).max(600),
    confidence: z.number().min(0).max(1),
});

const ExtractedLocationHintsSchema = z.object({
    utmCoordinate: z.string().trim().max(160).optional(),
    utmZone: z.number().int().min(17).max(20).optional(),
    eastingM: z.number().positive().optional(),
    northingM: z.number().positive().optional(),
    lat: z.number().min(-60).max(-15).optional(),
    lng: z.number().min(-80).max(-65).optional(),
    address: z.string().trim().max(260).optional(),
    commune: z.string().trim().max(100).optional(),
    region: z.string().trim().max(100).optional(),
});

const LegalStructuredExtractionAiBaseSchema = z.object({
    summaryTitle: z.string().trim().max(220).optional().default(''),
    executiveSummary: z.string().trim().max(4000).optional(),
    proposedFields: z.array(LegalProposedFieldSchema).max(120).default([]),
    additionalFacts: z.array(DynamicContractFactSchema).max(100).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(40).default([]),
    locationHints: ExtractedLocationHintsSchema.optional(),
    structuredProposal: z
        .object({
            kyc: z
                .object({
                    legalName: z.string().trim().optional(),
                    taxId: z.string().trim().optional(),
                    siiActivityCodes: z.array(z.string().trim()).optional(),
                    legalAddressStreet: z.string().trim().optional(),
                    legalAddressCommune: z.string().trim().optional(),
                    legalAddressRegion: z.string().trim().optional(),
                    repFullName: z.string().trim().optional(),
                    repTaxId: z.string().trim().optional(),
                    powerRegistryType: z.enum(['RES', 'CBR']).optional(),
                    cveOrFolio: z.string().trim().optional(),
                    powerIssueDate: z.string().trim().optional(),
                })
                .optional(),
            tenure: z
                .object({
                    conservadorMinas: z.string().trim().optional(),
                    registroTipo: z.enum(['PROPIEDAD', 'DESCUBRIMIENTOS']).optional(),
                    fojas: z.string().trim().optional(),
                    vuelta: z.boolean().optional(),
                    numero: z.string().trim().optional(),
                    anio: z.number().int().optional(),
                    concessionName: z.string().trim().optional(),
                    cantidadPertenencias: z.number().int().positive().optional(),
                    concessionType: z.enum(['EXPLOITATION', 'EXPLORATION']).optional(),
                    commune: z.string().trim().optional(),
                    region: z.string().trim().optional(),
                    surfaceHa: z.number().positive().optional(),
                    rolNacionalMinero: z.string().trim().optional(),
                    crsDatum: z.enum(['SIRGAS-Chile', 'WGS84', 'PSAD56']).optional(),
                    registeredOwnerName: z.string().trim().optional(),
                    registeredOwnerTaxId: z.string().trim().optional(),
                    cdvIssueDate: z.string().trim().optional(),
                    exploitationTitleType: ExploitationTitleTypeSchema.optional(),
                    customTitleLabel: z.string().trim().optional(),
                    thirdPartyGrantorName: z.string().trim().optional(),
                    thirdPartyGrantorTaxId: z.string().trim().optional(),
                    thirdPartyStartDate: z.string().trim().optional(),
                    thirdPartyEndDate: z.string().trim().nullable().optional(),
                    isIndefinite: z.boolean().optional(),
                    notaryOrRegistryRef: z.string().trim().optional(),
                    repertorioNumber: z.string().trim().optional(),
                    notarizationDate: z.string().trim().optional(),
                    hipotecasInscribed: z.boolean().optional(),
                    hasCommercialFacultyEnami: z.boolean().optional(),
                    patentPayerParty: z.enum(['GRANTOR', 'OPERATOR', 'SHARED', 'UNSPECIFIED']).optional(),
                })
                .optional(),
            sernageomin: z
                .object({
                    regulatoryStage: z
                        .enum([
                            'DESIGN_NO_EXPLOITATION',
                            'DECLARACION_MINERA',
                            'PROYECTO_MINERO_PEQUENA',
                            'REGIMEN_GENERAL_MEDIANA',
                        ])
                        .optional(),
                    regulatorySubRegime: z.string().trim().optional(),
                    originalDocumentTitle: z.string().trim().optional(),
                    resolutionNumber: z.string().trim().optional(),
                    resolutionDate: z.string().trim().optional(),
                    expiryDate: z.string().trim().optional(),
                    authorizedMonthlyTpm: z.number().nonnegative().optional(),
                    usefulLifeYears: z.number().nonnegative().optional(),
                    extractionMethod: z.string().trim().optional(),
                    art21NoticeDate: z.string().trim().optional(),
                    closurePlanResolution: z.string().trim().optional(),
                    closurePlanType: z.enum(['EXEMPT_DM', 'SIMPLIFIED', 'GENERAL', 'PENDING']).optional(),
                    rcaNumber: z.string().trim().optional(),
                })
                .optional(),
            tgrPatent: TgrPatentProposalSchema.optional(),
        })
        .optional()
        .default({}),
});

export const LegalStructuredExtractionAiSchema = z.preprocess(
    (val) => sanitizeMiningExtractionRawPayload(val, 'LEGAL_REGULATORY_KYC'),
    LegalStructuredExtractionAiBaseSchema
);

const HybridThirdPartyAiBaseSchema = z.object({
    summaryTitle: z.string().trim().max(220).optional().default(''),
    executiveSummary: z.string().trim().max(4000).optional().default(''),
    contractType: ExploitationTitleTypeSchema.exclude(['OWNED']).optional().default('OTHER_NOTARIZED_TITLE'),
    customTitleLabel: z.string().trim().max(160).optional(),
    grantorName: z.string().trim().max(180).optional(),
    grantorTaxId: z.string().trim().max(32).optional(),
    operatorName: z.string().trim().max(180).optional(),
    operatorTaxId: z.string().trim().max(32).optional(),
    startDate: z.string().trim().nullable().optional(),
    endDate: z.string().trim().nullable().optional(),
    isIndefinite: z.boolean().optional().default(false),
    notaryOrRegistryRef: z.string().trim().max(160).optional(),
    repertorioNumber: z.string().trim().max(80).optional(),
    notarizationDate: z.string().trim().nullable().optional(),
    hipotecasInscribed: z.boolean().optional().default(false),
    hasCommercialFacultyEnami: z.boolean().nullable().optional(),
    patentPayerParty: z.enum(['GRANTOR', 'OPERATOR', 'SHARED', 'UNSPECIFIED']).optional().default('UNSPECIFIED'),
    criticalFacts: z.array(DynamicContractFactSchema).max(160).default([]),
    privateEconomicFacts: z.array(DynamicContractFactSchema).max(100).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(80).default([]),
    locationHints: ExtractedLocationHintsSchema.optional(),
});

export const HybridThirdPartyAiSchema = z.preprocess(
    (val) => sanitizeMiningExtractionRawPayload(val, 'HYBRID_THIRD_PARTY_CONTRACT'),
    HybridThirdPartyAiBaseSchema
);

const HybridInstrumentAiBaseSchema = z.object({
    summaryTitle: z.string().trim().max(220).optional().default(''),
    executiveSummary: z.string().trim().max(4000).optional().default(''),
    instrumentCategory: z.enum(['PEC', 'DECLARACION_MINERA']).optional(),
    regulatoryStage: z
        .enum(['DECLARACION_MINERA', 'PROYECTO_MINERO_PEQUENA', 'REGIMEN_GENERAL_MEDIANA'])
        .optional(),
    regulatorySubRegime: z.string().trim().max(160).optional(),
    originalDocumentTitle: z.string().trim().max(240).optional(),
    resolutionNumber: z.string().trim().max(120).optional(),
    resolutionDate: z.string().trim().nullable().optional(),
    expiryDate: z.string().trim().nullable().optional(),
    authorizedMonthlyTpm: z.number().nonnegative().nullable().optional(),
    usefulLifeYears: z.number().nonnegative().nullable().optional(),
    extractionMethod: z.string().trim().max(160).optional(),
    closurePlanResolution: z.string().trim().max(120).optional(),
    closurePlanType: z.enum(['EXEMPT_DM', 'SIMPLIFIED', 'GENERAL', 'PENDING']).optional(),
    rcaNumber: z.string().trim().max(120).optional(),
    art21NoticeDate: z.string().trim().nullable().optional(),
    mineralTargets: z.array(z.string().trim().max(40)).max(12).optional().default([]),
    criticalFacts: z.array(DynamicContractFactSchema).max(180).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).default([]),
    locationHints: ExtractedLocationHintsSchema.optional(),
});

export const HybridInstrumentAiSchema = z.preprocess(
    (val) => sanitizeMiningExtractionRawPayload(val, 'HYBRID_SERNAGEOMIN_INSTRUMENT'),
    HybridInstrumentAiBaseSchema
);

const DynamicOfftakeAiBaseSchema = z.object({
    buyerEntityName: z.string().trim().min(1).max(200),
    modality: z.string().trim().min(1).max(160),
    summaryTitle: z.string().trim().max(220).optional(),
    contractEndDate: z.string().trim().optional(),
    monthlyVolumeLimitTms: z.number().nonnegative().optional(),
    enamiPadronNumber: z.string().trim().optional(),
    enamiIssueDate: z.string().trim().optional(),
    enamiExpiryDate: z.string().trim().optional(),
    enamiEnabledPlants: z.array(z.string().trim()).optional(),
    criticalFacts: z.array(DynamicContractFactSchema).max(200).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).default([]),
    aiCrossCheckFlags: z.array(DynamicCrossCheckFlagSchema).max(40).default([]),
});

export const DynamicOfftakeAiSchema = z.preprocess(
    (val) => sanitizeMiningExtractionRawPayload(val, 'DYNAMIC_OFFTAKE_DIGEST'),
    DynamicOfftakeAiBaseSchema
);

const ClarificationDocumentAiBaseSchema = z.object({
    documentTitle: z.string().trim().max(200).optional().default(''),
    executiveSummary: z.string().trim().max(1000).optional().default(''),
    verifiedEffectiveExpiryDate: z
        .string()
        .trim()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional(),
    verifiedGrantorOrHolderName: z.string().trim().max(200).nullable().optional(),
    rolNacionalMinero: z.string().trim().max(64).nullable().optional(),
    surfaceHa: z.number().nonnegative().max(1_000_000).nullable().optional(),
    proposedFields: z.array(LegalProposedFieldSchema).max(120).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(40).default([]),
});

export const ClarificationDocumentAiSchema = z.preprocess(
    (val) => sanitizeMiningExtractionRawPayload(val, 'CLARIFICATION_DOCUMENT'),
    ClarificationDocumentAiBaseSchema
);

export interface ClarificationExtractionBlock {
    documentTitle: string;
    executiveSummary: string;
    verifiedEffectiveExpiryDate: string | null;
    verifiedGrantorOrHolderName: string | null;
    rolNacionalMinero: string | null;
    surfaceHa: number | null;
}

export interface LegalProposedField extends z.infer<typeof LegalProposedFieldSchema> {}
export interface ExtractedLocationHints extends z.infer<typeof ExtractedLocationHintsSchema> {}

export interface LegalDeterministicValidationReport {
    tenureFlags: MiningTenureEvaluationFlag[];
    crossCheckFlags: DynamicCrossCheckFlag[];
    effectiveLegalExpiryDate: string | null;
    taxIdChecks: Array<{ field: string; value: string; valid: boolean; normalized: string }>;
    cdvFreshnessStatus?: CdvFreshnessStatus;
}

export interface MiningDocumentExtractionContext {
    tenantId: string;
    projectId?: string;
    actorUid?: string;
    accountTaxId?: string | null;
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
    casSha256: string;
    downloadUrl?: string;
    originalFilename?: string;
    originalBytes: number;
    optimizedBytes: number;
    savingsPct: number;
    accessTier?: MediaAccessTier;
    hintCategory?: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL';
    maxPages?: number;
    harvestVisuals?: boolean;
}

export interface MiningDocumentExtractionResult {
    mode:
        | 'LEGAL_REGULATORY_KYC'
        | 'DYNAMIC_OFFTAKE_DIGEST'
        | 'HYBRID_THIRD_PARTY_CONTRACT'
        | 'HYBRID_SERNAGEOMIN_INSTRUMENT'
        | 'CLARIFICATION_DOCUMENT';
    documentCategory: MiningDocumentCategory;
    classificationConfidence: number;
    classificationEngine: string;
    summaryTitle: string;
    executiveSummary?: string;
    proposedFields: LegalProposedField[];
    clarificationDocument?: ClarificationExtractionBlock;
    additionalFacts?: DynamicContractFact[];
    criticalFacts?: DynamicContractFact[];
    privateEconomicFacts?: DynamicContractFact[];
    cdvFreshnessStatus?: CdvFreshnessStatus;
    locationHints?: ExtractedLocationHints;
    extractedMedia?: ExtractedProjectMedia[];
    instrumentDigest?: InstrumentDigest;
    structuredProposal?: z.infer<typeof LegalStructuredExtractionAiSchema>['structuredProposal'];
    deterministicValidations?: LegalDeterministicValidationReport;
    digest?: DynamicContractDigest;
    extractedDeadlines: DynamicExtractedDeadline[];
    crossCheckFlags: DynamicCrossCheckFlag[];
    casMetadata: {
        casSha256: string;
        downloadUrl?: string;
        originalFilename?: string;
        originalBytes: number;
        optimizedBytes: number;
        savingsPct: number;
        accessTier: MediaAccessTier;
    };
    pageStats: {
        totalPages: number;
        nativeTextPages: number;
        scannedPagesRendered: number;
        tokenizedPiiCount: number;
    };
}

function extractRolAndSurfaceFromCriticalFacts(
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

function normalizeIsoDateOrNull(raw?: string | null): string | null {
    const clean = String(raw || '').trim();
    const match = clean.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : null;
}

function parseDateMs(raw?: string | null): number | null {
    const iso = normalizeIsoDateOrNull(raw);
    if (!iso) return null;
    const ms = Date.parse(`${iso}T00:00:00.000Z`);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * Clasifica determinísticamente la frescura documental del Certificado de Dominio Vigente (CDV):
 * - `MISSING_DATE`: sin fecha de emisión declarada.
 * - `OBSOLETE_90D`: antigüedad > 90 días corridos (límite oficial SERNAGEOMIN / ENAMI).
 * - `AGING_60D`: antigüedad entre 61 y 90 días corridos (alerta preventiva/alta).
 * - `VALID`: antigüedad <= 60 días corridos.
 */
export function evaluateCdvFreshnessStatus(
    cdvIssueDate?: string | null,
    nowMs: number = Date.now()
): CdvFreshnessStatus {
    const issueMs = parseDateMs(cdvIssueDate);
    if (issueMs === null) return 'MISSING_DATE';
    const ageDays = Math.floor((nowMs - issueMs) / (24 * 60 * 60 * 1000));
    if (ageDays > 90) return 'OBSOLETE_90D';
    if (ageDays >= 61) return 'AGING_60D';
    return 'VALID';
}

/**
 * Evalúa coherencia cruzada determinista para poderes de compra / contratos ENAMI y privados
 * contra vigencia del arriendo/título minero y tope mensual autorizado SERNAGEOMIN.
 */
export function evaluateOfftakeCrossCheckFlags(params: {
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
    contractEndDate?: string | null;
    monthlyVolumeLimitTms?: number | null;
    extractedDeadlines?: DynamicExtractedDeadline[];
    aiFlags?: DynamicCrossCheckFlag[];
}): DynamicCrossCheckFlag[] {
    const flags: DynamicCrossCheckFlag[] = [...(params.aiFlags || [])];
    const seenCodes = new Set<string>(flags.map((f) => f.flagCode));
    const pushUnique = (flag: DynamicCrossCheckFlag) => {
        if (!seenCodes.has(flag.flagCode)) {
            seenCodes.add(flag.flagCode);
            flags.push(flag);
        }
    };

    const project = params.project;
    const tenures = params.existingTenures || [];

    if (project?.regulatoryStage === 'DESIGN_NO_EXPLOITATION') {
        pushUnique({
            flagCode: 'PROJECT_IN_DESIGN_NO_EXPLOITATION',
            severity: 'CRITICAL',
            message:
                'La faena se encuentra en estado DESIGN_NO_EXPLOITATION (sin resolución SERNAGEOMIN vigente para entrega comercial).',
            relatedEntity: project.projectId,
        });
    }

    if (project?.operationalStatus === 'TITLE_EXPIRED') {
        pushUnique({
            flagCode: 'PROJECT_TITLE_EXPIRED',
            severity: 'CRITICAL',
            message:
                'La faena figura en estado TITLE_EXPIRED: título habilitante o permiso SERNAGEOMIN vencido.',
            relatedEntity: project.projectId,
        });
    }

    if (tenures.some((t) => t.concessionType === 'EXPLORATION')) {
        pushUnique({
            flagCode: 'EXPLORATION_CONCESSION_NO_EXPLOITATION',
            severity: 'CRITICAL',
            message:
                'Existe al menos una concesión de EXPLORACIÓN (pedimento/manifestación) en la faena que no habilita explotación.',
            relatedEntity: project?.projectId,
        });
    }

    const leaseExpiryDates: string[] = [];
    for (const t of tenures) {
        if (t.thirdPartyContract?.endDate) {
            const iso = normalizeIsoDateOrNull(t.thirdPartyContract.endDate);
            if (iso) leaseExpiryDates.push(iso);
        }
        if (t.effectiveLegalExpiryDate) {
            const iso = normalizeIsoDateOrNull(t.effectiveLegalExpiryDate);
            if (iso) leaseExpiryDates.push(iso);
        }
    }
    if (project?.effectiveLegalExpiryDate) {
        const iso = normalizeIsoDateOrNull(project.effectiveLegalExpiryDate);
        if (iso) leaseExpiryDates.push(iso);
    }
    if (project?.sernageomin?.expiryDate) {
        const iso = normalizeIsoDateOrNull(project.sernageomin.expiryDate);
        if (iso) leaseExpiryDates.push(iso);
    }

    let earliestLegalExpiryIso: string | null = null;
    for (const iso of leaseExpiryDates) {
        earliestLegalExpiryIso = computeEffectiveLegalExpiryDate(earliestLegalExpiryIso, iso);
    }

    const candidateContractDates: Array<{ iso: string; sourcePage?: number }> = [];
    const directEnd = normalizeIsoDateOrNull(params.contractEndDate);
    if (directEnd) {
        candidateContractDates.push({ iso: directEnd });
    }
    for (const dl of params.extractedDeadlines || []) {
        const dlIso = normalizeIsoDateOrNull(dl.dueDate);
        if (dlIso) {
            candidateContractDates.push({ iso: dlIso, sourcePage: dl.sourcePage });
        }
    }

    const legalExpiryMs = parseDateMs(earliestLegalExpiryIso);
    if (legalExpiryMs !== null && candidateContractDates.length > 0) {
        for (const cand of candidateContractDates) {
            const candMs = parseDateMs(cand.iso);
            if (candMs !== null && candMs > legalExpiryMs) {
                pushUnique({
                    flagCode: 'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY',
                    severity: 'CRITICAL',
                    message: `La vigencia del contrato de compra/padrón (${cand.iso}) excede la expiración legal habilitante de la faena (${earliestLegalExpiryIso}).`,
                    relatedEntity: project?.projectId,
                    ...(cand.sourcePage ? { sourcePage: cand.sourcePage } : {}),
                });
                break;
            }
        }
    }

    const authorizedTpm = Number(project?.sernageomin?.authorizedMonthlyTpm ?? 0);
    const contractMonthlyTms = Number(params.monthlyVolumeLimitTms ?? 0);
    if (authorizedTpm > 0 && contractMonthlyTms > authorizedTpm) {
        pushUnique({
            flagCode: 'OFFTAKE_QUOTA_EXCEEDS_SERNAGEOMIN_TPM',
            severity: 'CRITICAL',
            message: `Cupo mensual del poder de compra (${contractMonthlyTms} TMS/mes) excede el tope autorizado SERNAGEOMIN de la faena (${authorizedTpm} tpm).`,
            relatedEntity: project?.projectId,
        });
    }

    return flags;
}

export class MiningLegalDocumentExtractorService {
    private static readonly MAX_SCANNED_PAGES_TO_RENDER = 8;
    private static readonly MAX_NATIVE_TEXT_CHARS = 90_000;

    /**
     * Compuerta Nivel 0 (`ResilientAIClient.decide()` con `bypassCache: true`, `TENANT_PRIVATE`):
     * Clasifica el documento PDF en una de las 12 categorías legales/mineras de Chile.
     */
    public static async classifyDocument(params: {
        tenantId: string;
        pages: ExtractedPdfPageText[];
        scannedPreviewMedia: InlineMediaPart[];
        originalFilename?: string;
        hintCategory?: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL';
    }): Promise<{
        category: MiningDocumentCategory;
        confidence: number;
        engineUsed: string;
    }> {
        const safeHintCategory: MiningDocumentCategory | undefined =
            params.hintCategory && params.hintCategory !== 'ACLARACION_DOCUMENTAL'
                ? params.hintCategory
                : undefined;
        const previewNativeText = params.pages
            .slice(0, 4)
            .map((p) => `[PAG ${p.pageNumber}]\n${p.text.slice(0, 2200)}`)
            .join('\n\n')
            .trim();

        const tokenizer = createEphemeralLegalTokenizer();
        try {
            const tokenizedPreview = previewNativeText
                ? tokenizer.tokenize(previewNativeText).tokenizedText
                : '';

            const filenameLine = params.originalFilename
                ? `Nombre de archivo (referencial): ${params.originalFilename.slice(0, 120)}`
                : '';
            const inputText = [filenameLine, tokenizedPreview].filter(Boolean).join('\n\n').slice(0, 12_000);

            const decisionMedia =
                params.scannedPreviewMedia.length > 0
                    ? params.scannedPreviewMedia.slice(0, 2).map((m) => ({
                          mimeType: m.mimeType,
                          dataBase64: m.dataBase64,
                          resolution: 'medium' as const,
                      }))
                    : undefined;

            const decisionRes = await ResilientAIClient.decide({
                module: 'core',
                tenantId: params.tenantId,
                dataClassification: 'TENANT_PRIVATE',
                countryCode: 'CL',
                bypassCache: true,
                inputText: inputText || 'Documento PDF escaneado adjunto (evaluar páginas renderizadas).',
                media: decisionMedia,
                questions: {
                    document_category: {
                        type: 'choice',
                        instructions:
                            'Clasifica este documento legal, regulatorio o comercial minero de Chile exactamente en una de las categorías disponibles.',
                        criteria: DOCUMENT_CATEGORY_CRITERIA,
                    },
                },
            });

            const answer = decisionRes.answers.document_category;
            if (answer && answer.type === 'choice') {
                const parsedCat = MiningDocumentCategorySchema.safeParse(answer.choice);
                if (parsedCat.success) {
                    const conf = Number(answer.confidence || 0);
                    if (parsedCat.data === 'OTRO' && safeHintCategory && conf < 0.65) {
                        return {
                            category: safeHintCategory,
                            confidence: conf,
                            engineUsed: decisionRes.engineUsed,
                        };
                    }
                    return {
                        category: parsedCat.data,
                        confidence: conf,
                        engineUsed: decisionRes.engineUsed,
                    };
                }
            }

            return {
                category: safeHintCategory || 'OTRO',
                confidence: 0.5,
                engineUsed: decisionRes.engineUsed,
            };
        } finally {
            tokenizer.destroy();
        }
    }

    /**
     * Pipeline principal de extracción soberana sobre un buffer PDF ya digerido en CAS.
     */
    public static async extractFromPdfBuffer(
        pdfBuffer: Buffer,
        ctx: MiningDocumentExtractionContext
    ): Promise<MiningDocumentExtractionResult> {
        const maxPages = Math.max(1, Math.min(80, ctx.maxPages || 40));
        const pages = await extractPdfPageTexts(pdfBuffer, maxPages, DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS);

        const nativePages = pages.filter((p) => !p.isScannedCandidate);
        const scannedPages = pages.filter((p) => p.isScannedCandidate);

        const renderedScannedMedia: InlineMediaPart[] = [];
        const renderedPageNumbers: number[] = [];
        const scannedSubset = scannedPages.slice(0, this.MAX_SCANNED_PAGES_TO_RENDER);

        for (const sp of scannedSubset) {
            const rendered = await renderPdfPageToPng(pdfBuffer, sp.pageIndex, DEFAULT_LEGAL_SCAN_DPI);
            if (rendered && rendered.pngBuffer.length > 0) {
                renderedScannedMedia.push({
                    mimeType: 'image/png',
                    dataBase64: rendered.pngBuffer.toString('base64'),
                });
                renderedPageNumbers.push(sp.pageNumber);
            }
        }

        if (pages.length === 0) {
            const firstPage = await renderPdfPageToPng(pdfBuffer, 0, DEFAULT_LEGAL_SCAN_DPI);
            if (firstPage && firstPage.pngBuffer.length > 0) {
                renderedScannedMedia.push({
                    mimeType: 'image/png',
                    dataBase64: firstPage.pngBuffer.toString('base64'),
                });
                renderedPageNumbers.push(1);
            }
        }

        const isClarificationHint = ctx.hintCategory === 'ACLARACION_DOCUMENTAL';
        const classification = isClarificationHint
            ? {
                  category: 'OTRO' as MiningDocumentCategory,
                  confidence: 1,
                  engineUsed: 'CLARIFICATION_DOCUMENT_HINT',
              }
            : await this.classifyDocument({
                  tenantId: ctx.tenantId,
                  pages,
                  scannedPreviewMedia: renderedScannedMedia,
                  originalFilename: ctx.originalFilename,
                  hintCategory: ctx.hintCategory,
              });

        const documentCategory = classification.category;
        const casMetadata = {
            casSha256: ctx.casSha256,
            downloadUrl: ctx.downloadUrl,
            originalFilename: ctx.originalFilename,
            originalBytes: ctx.originalBytes,
            optimizedBytes: ctx.optimizedBytes,
            savingsPct: ctx.savingsPct,
            accessTier: ctx.accessTier || ('CONTRACTUAL_PRIVATE' as MediaAccessTier),
        };

        const rawNativeCombined = nativePages
            .map((p) => `--- PAGINA ${p.pageNumber} ---\n${p.text}`)
            .join('\n\n')
            .slice(0, this.MAX_NATIVE_TEXT_CHARS);

        const tokenizer = createEphemeralLegalTokenizer();

        try {
            const tokenizedNative = rawNativeCombined
                ? tokenizer.tokenize(rawNativeCombined)
                : { tokenizedText: '', tokenCount: 0, categories: [] };

            const scannedHeader =
                renderedPageNumbers.length > 0
                    ? `\n[PÁGINAS ESCANEADAS ADJUNTAS COMO IMÁGENES PNG 180 DPI EN ORDEN: ${renderedPageNumbers.join(', ')}]`
                    : '';

            const pageStats = {
                totalPages: Math.max(pages.length, renderedPageNumbers.length),
                nativeTextPages: nativePages.length,
                scannedPagesRendered: renderedScannedMedia.length,
                tokenizedPiiCount: tokenizedNative.tokenCount,
            };

            const isClarificationDocument =
                isClarificationHint ||
                (documentCategory === 'OTRO' && ctx.hintCategory === 'ACLARACION_DOCUMENTAL');

            if (isClarificationDocument) {
                const prompt = [
                    'Actúa como Abogado Especialista en Derecho Minero Chileno y Cumplimiento SERNAGEOMIN / Conservador de Minas / TGR.',
                    'Analiza este documento aclaratorio o rectificatorio (ej. Anexo de Renovación de Arriendo, Poder / Ratificación SLM, Certificado de Vigencia, Resolución de Prórroga SERNAGEOMIN, Rectificatoria TGR).',
                    'REGLAS INVIOLABLES:',
                    '1. TOLERANCIA CERO A ALUCINACIONES: extrae ÚNICAMENTE hechos reales literalmente presentes en el PDF.',
                    '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                    '3. Completa:',
                    '   - `documentTitle`: título técnico exacto y conciso del documento aclaratorio.',
                    '   - `executiveSummary`: síntesis técnica y aséptica (máx. 4 líneas, cero marketing) de qué acredita o aclara el documento.',
                    '   - `verifiedEffectiveExpiryDate`: fecha ISO `YYYY-MM-DD` ÚNICAMENTE si el documento acredita explícitamente una nueva fecha de vigencia, prórroga o vencimiento; omítela si no figura.',
                    '   - `verifiedGrantorOrHolderName`: nombre o razón social del titular, mandante o apoderado que autoriza, otorga o ratifica, ÚNICAMENTE si consta expresamente.',
                    '   - `rolNacionalMinero`: ÚNICAMENTE si aparece literalmente impreso.',
                    '   - `surfaceHa`: superficie numérica positiva en hectáreas ÚNICAMENTE si consta expresamente.',
                    '   - `proposedFields[]`: hechos clave extraídos con `fieldPath`, `section`, `label`, `value`, `sourcePage`, `verbatimExcerpt` y `confidence`.',
                    '   - `extractedDeadlines[]`: hitos o plazos explícitos con fecha ISO `YYYY-MM-DD`, `leadAlertDays`, `consequence` y `sourcePage`.',
                    scannedHeader,
                    tokenizedNative.tokenizedText
                        ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNative.tokenizedText}\n"""`
                        : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                    '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                    '{"documentTitle":"...","executiveSummary":"...","verifiedEffectiveExpiryDate":"YYYY-MM-DD","verifiedGrantorOrHolderName":"...","rolNacionalMinero":"...","surfaceHa":100,"proposedFields":[{"fieldPath":"clarification.scope","section":"ACLARACION DOCUMENTAL","label":"Objeto","value":"...","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"extractedDeadlines":[]}',
                ].join('\n');

                const { data: rawClarification } = await ResilientAIClient.generateStructured(
                    {
                        module: 'core',
                        tenantId: ctx.tenantId,
                        dataClassification: 'TENANT_PRIVATE',
                        countryCode: 'CL',
                        preferredTier: renderedScannedMedia.length > 0 ? 'PRIMARY' : 'SECONDARY',
                        temperature: 0,
                        useGoogleSearch: false,
                        bypassCache: true,
                        requireHITL: true,
                        media: renderedScannedMedia.length > 0 ? renderedScannedMedia : undefined,
                        prompt,
                    },
                    ClarificationDocumentAiSchema
                );

                const hydrated = tokenizer.rehydrateValue(rawClarification);
                const fallbackRolSurface = extractRolAndSurfaceFromCriticalFacts(hydrated.proposedFields);
                const cleanVerifiedExpiry = normalizeIsoDateOrNull(hydrated.verifiedEffectiveExpiryDate);
                const cleanGrantor = hydrated.verifiedGrantorOrHolderName?.trim() || null;
                const cleanRol =
                    hydrated.rolNacionalMinero?.trim() || fallbackRolSurface.rolNacionalMinero || null;
                const cleanSurface =
                    typeof hydrated.surfaceHa === 'number' && hydrated.surfaceHa > 0
                        ? hydrated.surfaceHa
                        : fallbackRolSurface.surfaceHa ?? null;

                const clarificationDocument: ClarificationExtractionBlock = {
                    documentTitle:
                        hydrated.documentTitle?.trim() ||
                        ctx.originalFilename ||
                        'Documento Aclaratorio',
                    executiveSummary: hydrated.executiveSummary?.trim() || '',
                    verifiedEffectiveExpiryDate: cleanVerifiedExpiry,
                    verifiedGrantorOrHolderName: cleanGrantor,
                    rolNacionalMinero: cleanRol,
                    surfaceHa: cleanSurface,
                };

                const extractedDeadlines: DynamicExtractedDeadline[] = hydrated.extractedDeadlines.map(
                    (d, idx) => ({
                        ...d,
                        deadlineId: d.deadlineId || `clar_dl_${idx + 1}`,
                    })
                );

                return {
                    mode: 'CLARIFICATION_DOCUMENT',
                    documentCategory: 'OTRO',
                    classificationConfidence: classification.confidence,
                    classificationEngine: classification.engineUsed,
                    summaryTitle: clarificationDocument.documentTitle,
                    executiveSummary: clarificationDocument.executiveSummary || undefined,
                    proposedFields: hydrated.proposedFields,
                    clarificationDocument,
                    structuredProposal: {},
                    extractedDeadlines,
                    crossCheckFlags: [],
                    casMetadata,
                    pageStats,
                };
            }

            const isDynamicOfftakeMode =
                DYNAMIC_OFFTAKE_CATEGORIES.has(documentCategory) ||
                (documentCategory === 'OTRO' &&
                    ctx.hintCategory &&
                    ctx.hintCategory !== 'ACLARACION_DOCUMENTAL' &&
                    DYNAMIC_OFFTAKE_CATEGORIES.has(ctx.hintCategory));

            // ── MODO B: DINÁMICO CASO A CASO (ENAMI & OTROS PODERES DE COMPRA — CERO FORMULARIOS) ──
            if (isDynamicOfftakeMode) {
                const prompt = [
                    `Actúa como Abogado Minero y Analista Comercial de Poderes de Compra en Chile (${documentCategory}).`,
                    'REGLAS INVIOLABLES:',
                    '1. CERO FORMULARIOS PREESTABLECIDOS y TOLERANCIA CERO A ALUCINACIONES: extrae ÚNICAMENTE hechos reales explícitamente presentes en el PDF.',
                    '2. NO inventes valores ausentes ni completes con supuestos. Si un dato no está en el documento, simplemente omítelo de `criticalFacts`.',
                    '3. Conserva EXACTAMENTE los marcadores de tokenización (ej. `<<RUT_1>>`, `<<CONTRACT_1>>`, `<<EMAIL_1>>`, `<<TEL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`) tal como aparecen en el texto.',
                    '4. Para cada hecho en `criticalFacts[]` incluye: `section`, `label`, `value`, `unit` (si aplica), `severity` ("NOMINAL" | "ATTENTION" | "CRITICAL"), `sourcePage` (número de página 1-based), `verbatimExcerpt` (cita literal exacta <= 300 chars) y `confidence` (0..1).',
                    '5. Captura en `criticalFacts[]` lo que realmente contenga este documento: comprador/poder de compra, mineral (Cu/Au/Ag), leyes mínimas o de corte, fórmula de precio (LME/COCHILCO/Tarifa ENAMI-SONAMI), maquila, deducciones, recuperación metalúrgica, penalidades por impurezas/humedad, cupos mensuales TMS/TMH, punto de entrega/plantas habilitadas, pesaje/muestreo/dirimencia, plazos de liquidación provisoria/final, anticipos, garantías, vigencia y causales de término.',
                    '6. Extrae en `extractedDeadlines[]` todo hito o vencimiento temporal con fecha ISO `YYYY-MM-DD`, `leadAlertDays`, `consequence` y `sourcePage`.',
                    '7. Si se declara un cupo mensual máximo en TMS/TMH, repórtalo en `monthlyVolumeLimitTms`; si hay fecha de término de contrato/padrón, repórtala en `contractEndDate` (YYYY-MM-DD).',
                    scannedHeader,
                    tokenizedNative.tokenizedText
                        ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNative.tokenizedText}\n"""`
                        : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                    '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null) conforme al esquema solicitado:',
                    '{"buyerEntityName":"...","modality":"...","summaryTitle":"...","contractEndDate":"YYYY-MM-DD","monthlyVolumeLimitTms":1000,"enamiPadronNumber":"","enamiIssueDate":"","enamiExpiryDate":"","enamiEnabledPlants":[],"criticalFacts":[{"section":"...","label":"...","value":"...","unit":"","severity":"NOMINAL","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"extractedDeadlines":[{"label":"...","dueDate":"YYYY-MM-DD","leadAlertDays":30,"consequence":"...","sourcePage":1}],"aiCrossCheckFlags":[]}',
                ].join('\n');

                const { data: rawAiData } = await ResilientAIClient.generateStructured(
                    {
                        module: 'core',
                        tenantId: ctx.tenantId,
                        dataClassification: 'TENANT_PRIVATE',
                        countryCode: 'CL',
                        preferredTier: renderedScannedMedia.length > 0 ? 'PRIMARY' : 'SECONDARY',
                        temperature: 0,
                        useGoogleSearch: false,
                        bypassCache: true,
                        requireHITL: true,
                        media: renderedScannedMedia.length > 0 ? renderedScannedMedia : undefined,
                        prompt,
                    },
                    DynamicOfftakeAiSchema
                );

                const hydrated = tokenizer.rehydrateValue(rawAiData);

                const crossCheckFlags = evaluateOfftakeCrossCheckFlags({
                    project: ctx.project,
                    existingTenures: ctx.existingTenures,
                    contractEndDate: hydrated.contractEndDate || hydrated.enamiExpiryDate,
                    monthlyVolumeLimitTms: hydrated.monthlyVolumeLimitTms,
                    extractedDeadlines: hydrated.extractedDeadlines,
                    aiFlags: hydrated.aiCrossCheckFlags,
                });

                const criticalFacts: DynamicContractFact[] = hydrated.criticalFacts.map((f, idx) => ({
                    ...f,
                    factId: f.factId || `fact_${idx + 1}`,
                }));

                const extractedDeadlines: DynamicExtractedDeadline[] = hydrated.extractedDeadlines.map(
                    (d, idx) => ({
                        ...d,
                        deadlineId: d.deadlineId || `dl_${idx + 1}`,
                    })
                );

                const digest = DynamicContractDigestSchema.parse({
                    projectId: ctx.projectId,
                    tenantId: ctx.tenantId,
                    documentCategory,
                    buyerEntityName: hydrated.buyerEntityName,
                    modality: hydrated.modality,
                    summaryTitle: hydrated.summaryTitle || `${hydrated.buyerEntityName} — ${hydrated.modality}`,
                    criticalFacts,
                    extractedDeadlines,
                    crossCheckFlags,
                    casSha256: casMetadata.casSha256,
                    originalFilename: casMetadata.originalFilename,
                    originalBytes: casMetadata.originalBytes,
                    optimizedBytes: casMetadata.optimizedBytes,
                    savingsPct: casMetadata.savingsPct,
                    accessTier: casMetadata.accessTier,
                    hitlConfirmed: false,
                });

                return {
                    mode: 'DYNAMIC_OFFTAKE_DIGEST',
                    documentCategory,
                    classificationConfidence: classification.confidence,
                    classificationEngine: classification.engineUsed,
                    summaryTitle: digest.summaryTitle || hydrated.buyerEntityName,
                    criticalFacts,
                    proposedFields: criticalFacts.map((f) => ({
                        fieldPath: `criticalFacts.${f.factId}`,
                        section: f.section,
                        label: f.label,
                        value: f.value,
                        unit: f.unit,
                        sourcePage: f.sourcePage,
                        verbatimExcerpt: f.verbatimExcerpt,
                        confidence: f.confidence,
                    })),
                    digest,
                    extractedDeadlines,
                    crossCheckFlags,
                    casMetadata,
                    pageStats,
                };
            }

            // ── MODO C: EXTRACCIÓN HÍBRIDA AD-HOC — CONTRATO / TÍTULO NOTARIADO DE TERCEROS ──
            const isThirdPartyContract =
                documentCategory === 'CONTRATO_TERCERO' ||
                (documentCategory === 'OTRO' && ctx.hintCategory === 'CONTRATO_TERCERO');

            if (isThirdPartyContract) {
                const prompt = [
                    'Actúa como Abogado Especialista en Derecho Minero Chileno (Código de Minería Ley 18.248 Art. 169/171, DS 132 Art. 596, Reglamento ENAMI).',
                    'Analiza este documento notariado habilitante de explotación sobre pertenencias de terceros sin usar formularios rígidos.',
                    'REGLAS INVIOLABLES:',
                    '1. TOLERANCIA CERO A ALUCINACIONES: extrae ÚNICAMENTE hechos reales verificables presentes en el PDF.',
                    '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`).',
                    '3. Clasifica `contractType` entre: LEASE, SUBLEASE, CESSION, PURCHASE_SALE, PROMISE_OF_SALE, PURCHASE_OPTION_ART169, UNILATERAL_PURCHASE_OPTION, EXPLOITATION_CONTRACT, USUFRUCT, COMODATO, SPECIAL_MANDATE, MANDATE_OR_CESSION, OTHER_NOTARIZED_TITLE. Si es atípico o específico, pon el título exacto en `customTitleLabel`.',
                    '4. Redacta `executiveSummary` técnico y aséptico (máx. 5 líneas, cero prosa de marketing) resumiendo objeto, partes, vigencia y alcance operacional.',
                    '5. Separa los hechos dinámicos en:',
                    '   - `criticalFacts[]`: hechos legales/operativos visibles para operación (concesiones cubiertas, notaría/repertorio, facultades de explotar/vender ENAMI, responsable patente minera, restricciones técnicas, inscripción Hipotecas y Gravámenes, prórrogas, aviso de término).',
                    '   - `privateEconomicFacts[]`: cláusulas económicas confidenciales reservadas para ADMIN B2B (canon, renta mensual, regalía NSR, % sobre venta, anticipos, multas pecuniarias, garantías bancarias, precios de opción/compraventa).',
                    '6. Extrae en `extractedDeadlines[]` todo plazo, término de contrato, fecha de aviso de no renovación, ejercicio de opción o hito con fecha ISO `YYYY-MM-DD`.',
                    '7. Si el contrato indica explícitamente plazo indefinido o compraventa definitiva sin fecha término, marca `isIndefinite: true` y `endDate: null`.',
                    scannedHeader,
                    tokenizedNative.tokenizedText
                        ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNative.tokenizedText}\n"""`
                        : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                    '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                    '{"summaryTitle":"...","executiveSummary":"...","contractType":"LEASE","customTitleLabel":"","grantorName":"...","grantorTaxId":"","startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","isIndefinite":false,"notaryOrRegistryRef":"","repertorioNumber":"","notarizationDate":"YYYY-MM-DD","hipotecasInscribed":false,"hasCommercialFacultyEnami":true,"patentPayerParty":"OPERATOR","criticalFacts":[],"privateEconomicFacts":[],"extractedDeadlines":[],"locationHints":{}}',
                ].join('\n');

                const { data: rawThirdParty } = await ResilientAIClient.generateStructured(
                    {
                        module: 'core',
                        tenantId: ctx.tenantId,
                        dataClassification: 'TENANT_PRIVATE',
                        countryCode: 'CL',
                        preferredTier: renderedScannedMedia.length > 0 ? 'PRIMARY' : 'SECONDARY',
                        temperature: 0,
                        useGoogleSearch: false,
                        bypassCache: true,
                        requireHITL: true,
                        media: renderedScannedMedia.length > 0 ? renderedScannedMedia : undefined,
                        prompt,
                    },
                    HybridThirdPartyAiSchema
                );

                const hydrated = tokenizer.rehydrateValue(rawThirdParty);

                const taxIdChecks: LegalDeterministicValidationReport['taxIdChecks'] = [];
                if (hydrated.grantorTaxId?.trim()) {
                    const chk = validateTaxId(hydrated.grantorTaxId, 'CL');
                    taxIdChecks.push({
                        field: 'tenure.thirdPartyGrantorTaxId',
                        value: hydrated.grantorTaxId,
                        valid: chk.valid,
                        normalized: chk.normalized,
                    });
                }

                const criticalFacts: DynamicContractFact[] = hydrated.criticalFacts.map((f, idx) => ({
                    ...f,
                    factId: f.factId || `tp_fact_${idx + 1}`,
                }));
                const privateEconomicFacts: DynamicContractFact[] = hydrated.privateEconomicFacts.map((f, idx) => ({
                    ...f,
                    factId: f.factId || `tp_econ_${idx + 1}`,
                }));
                const extractedDeadlines: DynamicExtractedDeadline[] = hydrated.extractedDeadlines.map(
                    (d, idx) => ({
                        ...d,
                        deadlineId: d.deadlineId || `tp_dl_${idx + 1}`,
                    })
                );

                const cleanEndDate = normalizeIsoDateOrNull(hydrated.endDate);
                const cleanStartDate = normalizeIsoDateOrNull(hydrated.startDate);
                const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    ctx.project?.sernageomin?.expiryDate ?? null,
                    cleanEndDate
                );

                const crossCheckFlags: DynamicCrossCheckFlag[] = [];
                if (cleanEndDate) {
                    const endMs = Date.parse(`${cleanEndDate}T23:59:59.999Z`);
                    if (Number.isFinite(endMs) && Date.now() > endMs) {
                        crossCheckFlags.push({
                            flagCode: 'THIRD_PARTY_TITLE_EXPIRED',
                            severity: 'CRITICAL',
                            message: `El título habilitante de tercero venció el ${cleanEndDate}.`,
                            relatedEntity: ctx.projectId,
                        });
                    }
                }
                if (hydrated.hasCommercialFacultyEnami === false) {
                    crossCheckFlags.push({
                        flagCode: 'MISSING_ENAMI_COMMERCIAL_FACULTY',
                        severity: 'ATTENTION',
                        message:
                            'El título habilitante no acredita facultad expresa de comercialización en ENAMI / poderes de compra.',
                        relatedEntity: ctx.projectId,
                    });
                }
                if (hydrated.patentPayerParty === 'UNSPECIFIED') {
                    crossCheckFlags.push({
                        flagCode: 'MISSING_PATENT_PAYER_CLAUSE',
                        severity: 'ATTENTION',
                        message:
                            'El contrato no estipula expresamente quién paga la Patente Minera (requisito ENAMI).',
                        relatedEntity: ctx.projectId,
                    });
                }
                if (hydrated.contractType === 'PURCHASE_OPTION_ART169' && !hydrated.hipotecasInscribed) {
                    crossCheckFlags.push({
                        flagCode: 'ART169_NOT_INSCRIBED',
                        severity: 'CRITICAL',
                        message:
                            'Opción de compra Art. 169 C. Minería requiere inscripción en Registro de Hipotecas y Gravámenes.',
                        relatedEntity: ctx.projectId,
                    });
                }

                const proposedFields: LegalProposedField[] = [
                    ...criticalFacts.map((f) => ({
                        fieldPath: `thirdPartyContract.criticalFacts.${f.factId}`,
                        section: f.section,
                        label: f.label,
                        value: f.value,
                        unit: f.unit,
                        sourcePage: f.sourcePage,
                        verbatimExcerpt: f.verbatimExcerpt,
                        confidence: f.confidence,
                    })),
                ];

                const thirdPartyRolSurface = extractRolAndSurfaceFromCriticalFacts(criticalFacts);

                return {
                    mode: 'HYBRID_THIRD_PARTY_CONTRACT',
                    documentCategory: 'CONTRATO_TERCERO',
                    classificationConfidence: classification.confidence,
                    classificationEngine: classification.engineUsed,
                    summaryTitle:
                        hydrated.summaryTitle ||
                        hydrated.customTitleLabel ||
                        `Título Tercero (${hydrated.contractType})`,
                    executiveSummary: hydrated.executiveSummary || undefined,
                    proposedFields,
                    criticalFacts,
                    privateEconomicFacts,
                    locationHints: hydrated.locationHints,
                    structuredProposal: {
                        tenure: {
                            exploitationTitleType: hydrated.contractType,
                            customTitleLabel: hydrated.customTitleLabel,
                            thirdPartyGrantorName: hydrated.grantorName,
                            thirdPartyGrantorTaxId: hydrated.grantorTaxId,
                            thirdPartyStartDate: cleanStartDate || undefined,
                            thirdPartyEndDate: cleanEndDate,
                            isIndefinite: Boolean(hydrated.isIndefinite),
                            notaryOrRegistryRef: hydrated.notaryOrRegistryRef,
                            repertorioNumber: hydrated.repertorioNumber,
                            notarizationDate: normalizeIsoDateOrNull(hydrated.notarizationDate) || undefined,
                            hipotecasInscribed: Boolean(hydrated.hipotecasInscribed),
                            hasCommercialFacultyEnami: hydrated.hasCommercialFacultyEnami ?? undefined,
                            patentPayerParty: hydrated.patentPayerParty,
                            commune: hydrated.locationHints?.commune,
                            region: hydrated.locationHints?.region,
                            ...thirdPartyRolSurface,
                        },
                    },
                    deterministicValidations: {
                        tenureFlags: [],
                        crossCheckFlags,
                        effectiveLegalExpiryDate,
                        taxIdChecks,
                    },
                    extractedDeadlines,
                    crossCheckFlags,
                    casMetadata,
                    pageStats,
                };
            }

            // ── MODO D: EXTRACCIÓN HÍBRIDA AD-HOC — PEC / PROYECTO MINERO / DECLARACIÓN MINERA + COSECHA VISUAL CAS ──
            const isSernageominInstrument =
                HYBRID_INSTRUMENT_CATEGORIES.has(documentCategory) ||
                (documentCategory === 'OTRO' &&
                    ctx.hintCategory &&
                    ctx.hintCategory !== 'ACLARACION_DOCUMENTAL' &&
                    HYBRID_INSTRUMENT_CATEGORIES.has(ctx.hintCategory));

            if (isSernageominInstrument) {
                const effectiveCategory: MiningDocumentCategory = HYBRID_INSTRUMENT_CATEGORIES.has(
                    documentCategory
                )
                    ? documentCategory
                    : ctx.hintCategory && ctx.hintCategory !== 'ACLARACION_DOCUMENTAL'
                    ? ctx.hintCategory
                    : 'RES_SERNAGEOMIN_PM';

                const prompt = [
                    `Actúa como Ingeniero de Minas Senior y Especialista SERNAGEOMIN / SEIA en Chile (DS 132 modificado por D.S. N° 1/2024, Ley 20.551 Cierre, DS 40 RSEIA). Categoría: ${effectiveCategory}.`,
                    'REGLAS INVIOLABLES:',
                    '1. TOLERANCIA CERO A ALUCINACIONES: extrae ÚNICAMENTE hechos reales presentes en el PDF.',
                    '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`).',
                    '3. Clasifica `instrumentCategory` como "DECLARACION_MINERA" (<= 1.000 t/mes) o "PEC" (> 1.000 t/mes, incluyendo Proyecto Minero Menor 1.001-5.000 tpm, PEC Simplificado y Régimen General). Declara el nombre oficial del instrumento en `originalDocumentTitle` y el sub-régimen en `regulatorySubRegime` (ej. "Proyecto Minero Menor 1.001-5.000 tpm").',
                    '4. Redacta `executiveSummary` técnico y conciso (máx. 6 líneas, cero marketing) sintetizando resolución, capacidad mensual/anual, método de explotación, vida útil, mineral objetivo, plan de cierre y condiciones operativas clave.',
                    '5. Captura en `criticalFacts[]` los hechos operativos/regulatorios clave presentes en el documento: dotación/experto DS 132, explosivos DGMN/polvorín, botaderos, canchas de acopio, taludes, RCA/SEIA, garantía financiera Ley 20.551, coordenadas UTM de labores, compromisos y restricciones técnicas.',
                    '6. Extrae en `extractedDeadlines[]` todos los vencimientos (fin vida útil, tope 60 meses DM, renovación resolución, auditorías quinquenales, reportes SIMIN E-100/E-200/E-300, garantía financiera) en formato ISO `YYYY-MM-DD`.',
                    '7. Si el documento declara coordenadas UTM (SIRGAS/WGS84/PSAD56) o dirección/comuna/región de la faena, inclúyelas en `locationHints`.',
                    scannedHeader,
                    tokenizedNative.tokenizedText
                        ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNative.tokenizedText}\n"""`
                        : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                    '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                    '{"summaryTitle":"...","executiveSummary":"...","instrumentCategory":"PEC","regulatoryStage":"PROYECTO_MINERO_PEQUENA","regulatorySubRegime":"...","originalDocumentTitle":"...","resolutionNumber":"...","resolutionDate":"YYYY-MM-DD","expiryDate":"YYYY-MM-DD","authorizedMonthlyTpm":3500,"usefulLifeYears":5,"extractionMethod":"Rajo abierto / Subterránea","closurePlanResolution":"","closurePlanType":"SIMPLIFIED","rcaNumber":"","mineralTargets":["Cu"],"criticalFacts":[],"extractedDeadlines":[],"locationHints":{}}',
                ].join('\n');

                const [aiRes, visualHarvest] = await Promise.all([
                    ResilientAIClient.generateStructured(
                        {
                            module: 'core',
                            tenantId: ctx.tenantId,
                            dataClassification: 'TENANT_PRIVATE',
                            countryCode: 'CL',
                            preferredTier: renderedScannedMedia.length > 0 ? 'PRIMARY' : 'SECONDARY',
                            temperature: 0,
                            useGoogleSearch: false,
                            bypassCache: true,
                            requireHITL: true,
                            media: renderedScannedMedia.length > 0 ? renderedScannedMedia : undefined,
                            prompt,
                        },
                        HybridInstrumentAiSchema
                    ),
                    ctx.harvestVisuals !== false
                        ? PdfVisualHarvester.harvestVisualsFromPdf({
                              pdfBuffer,
                              tenantId: ctx.tenantId,
                              projectId: ctx.projectId,
                              actorUid: ctx.actorUid,
                              originalFilename: ctx.originalFilename,
                              accessTier: 'PROJECT_SCOPED',
                          }).catch((err) => {
                              console.warn('[MINING-EXTRACTOR] Advertencia cosecha visual PDF:', err?.message || err);
                              return { media: [] as ExtractedProjectMedia[], inspectedPages: 0, candidatePages: [], renderedPages: [] };
                          })
                        : Promise.resolve({
                              media: [] as ExtractedProjectMedia[],
                              inspectedPages: 0,
                              candidatePages: [],
                              renderedPages: [],
                          }),
                ]);

                const hydrated = tokenizer.rehydrateValue(aiRes.data);
                const cleanResDate = normalizeIsoDateOrNull(hydrated.resolutionDate);
                const cleanExpDate = normalizeIsoDateOrNull(hydrated.expiryDate);
                const cleanArt21Date = normalizeIsoDateOrNull(hydrated.art21NoticeDate);

                const inferredInstrumentCategory: 'PEC' | 'DECLARACION_MINERA' =
                    hydrated.instrumentCategory ||
                    (effectiveCategory === 'RES_SERNAGEOMIN_DM' ||
                    (typeof hydrated.authorizedMonthlyTpm === 'number' &&
                        hydrated.authorizedMonthlyTpm > 0 &&
                        hydrated.authorizedMonthlyTpm <= 1000)
                        ? 'DECLARACION_MINERA'
                        : 'PEC');

                const inferredStage =
                    hydrated.regulatoryStage ||
                    (inferredInstrumentCategory === 'DECLARACION_MINERA'
                        ? 'DECLARACION_MINERA'
                        : typeof hydrated.authorizedMonthlyTpm === 'number' &&
                          hydrated.authorizedMonthlyTpm > 5000
                        ? 'REGIMEN_GENERAL_MEDIANA'
                        : 'PROYECTO_MINERO_PEQUENA');

                const criticalFacts: DynamicContractFact[] = hydrated.criticalFacts.map((f, idx) => ({
                    ...f,
                    factId: f.factId || `inst_fact_${idx + 1}`,
                }));
                const extractedDeadlines: DynamicExtractedDeadline[] = hydrated.extractedDeadlines.map(
                    (d, idx) => ({
                        ...d,
                        deadlineId: d.deadlineId || `inst_dl_${idx + 1}`,
                    })
                );

                const instrumentDigest: InstrumentDigest = InstrumentDigestSchema.parse({
                    instrumentCategory: inferredInstrumentCategory,
                    regulatorySubRegime: hydrated.regulatorySubRegime || null,
                    originalDocumentTitle:
                        hydrated.originalDocumentTitle || hydrated.summaryTitle || ctx.originalFilename || null,
                    resolutionNumber: hydrated.resolutionNumber || null,
                    resolutionDate: cleanResDate,
                    expiryDate: cleanExpDate,
                    authorizedMonthlyTpm:
                        typeof hydrated.authorizedMonthlyTpm === 'number'
                            ? hydrated.authorizedMonthlyTpm
                            : null,
                    usefulLifeYears:
                        typeof hydrated.usefulLifeYears === 'number' ? hydrated.usefulLifeYears : null,
                    extractionMethod: hydrated.extractionMethod || null,
                    executiveSummary: hydrated.executiveSummary || null,
                    criticalFacts,
                    extractedDeadlines,
                    extractedMedia: visualHarvest.media,
                    casSha256: casMetadata.casSha256,
                    downloadUrl: casMetadata.downloadUrl || null,
                    fileName: casMetadata.originalFilename || null,
                    originalBytes: casMetadata.originalBytes,
                    optimizedBytes: casMetadata.optimizedBytes,
                    savingsPct: casMetadata.savingsPct,
                });

                const crossCheckFlags: DynamicCrossCheckFlag[] = [];
                if (cleanExpDate) {
                    const expMs = Date.parse(`${cleanExpDate}T23:59:59.999Z`);
                    if (Number.isFinite(expMs) && Date.now() > expMs) {
                        crossCheckFlags.push({
                            flagCode: 'INSTRUMENT_EXPIRED',
                            severity: 'CRITICAL',
                            message: `${inferredInstrumentCategory} vencido el ${cleanExpDate}. Requiere renovación inmediata ante SERNAGEOMIN.`,
                            relatedEntity: ctx.projectId,
                        });
                    }
                }
                if (
                    inferredInstrumentCategory === 'DECLARACION_MINERA' &&
                    typeof hydrated.authorizedMonthlyTpm === 'number' &&
                    hydrated.authorizedMonthlyTpm > 1000
                ) {
                    crossCheckFlags.push({
                        flagCode: 'DM_EXCEEDS_1000_TPM_DS1_2024',
                        severity: 'CRITICAL',
                        message: `Capacidad (${hydrated.authorizedMonthlyTpm} t/mes) supera el tope D.S. N° 1/2024 de 1.000 t/mes para Declaración Minera; corresponde Proyecto Minero / PEC.`,
                        relatedEntity: ctx.projectId,
                    });
                }

                const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    cleanExpDate,
                    ctx.project?.effectiveLegalExpiryDate ?? null
                );

                const instRolSurface = extractRolAndSurfaceFromCriticalFacts(criticalFacts);

                return {
                    mode: 'HYBRID_SERNAGEOMIN_INSTRUMENT',
                    documentCategory: effectiveCategory,
                    classificationConfidence: classification.confidence,
                    classificationEngine: classification.engineUsed,
                    summaryTitle:
                        hydrated.summaryTitle ||
                        hydrated.originalDocumentTitle ||
                        `${inferredInstrumentCategory} ${hydrated.resolutionNumber || ''}`.trim(),
                    executiveSummary: hydrated.executiveSummary || undefined,
                    proposedFields: criticalFacts.map((f) => ({
                        fieldPath: `instrumentDigest.criticalFacts.${f.factId}`,
                        section: f.section,
                        label: f.label,
                        value: f.value,
                        unit: f.unit,
                        sourcePage: f.sourcePage,
                        verbatimExcerpt: f.verbatimExcerpt,
                        confidence: f.confidence,
                    })),
                    criticalFacts,
                    extractedMedia: visualHarvest.media,
                    instrumentDigest,
                    locationHints: hydrated.locationHints,
                    structuredProposal: {
                        sernageomin: {
                            regulatoryStage: inferredStage,
                            regulatorySubRegime: hydrated.regulatorySubRegime,
                            originalDocumentTitle: hydrated.originalDocumentTitle,
                            resolutionNumber: hydrated.resolutionNumber,
                            resolutionDate: cleanResDate || undefined,
                            expiryDate: cleanExpDate || undefined,
                            authorizedMonthlyTpm:
                                typeof hydrated.authorizedMonthlyTpm === 'number'
                                    ? hydrated.authorizedMonthlyTpm
                                    : undefined,
                            usefulLifeYears:
                                typeof hydrated.usefulLifeYears === 'number'
                                    ? hydrated.usefulLifeYears
                                    : undefined,
                            extractionMethod: hydrated.extractionMethod,
                            art21NoticeDate: cleanArt21Date || undefined,
                            closurePlanResolution: hydrated.closurePlanResolution,
                            closurePlanType: hydrated.closurePlanType,
                            rcaNumber: hydrated.rcaNumber,
                        },
                        ...(Object.keys(instRolSurface).length > 0 ? { tenure: instRolSurface } : {}),
                    },
                    deterministicValidations: {
                        tenureFlags: [],
                        crossCheckFlags,
                        effectiveLegalExpiryDate,
                        taxIdChecks: [],
                    },
                    extractedDeadlines,
                    crossCheckFlags,
                    casMetadata,
                    pageStats,
                };
            }

            // ── MODO A: LEGAL / CDV / PATENTE TGR / PROPIEDAD MINERA / KYC CHILE ──
            const isTgrPatentMode =
                documentCategory === 'PATENTE_TGR' ||
                (documentCategory === 'OTRO' && ctx.hintCategory === 'PATENTE_TGR');
            const modeAPromptLines =
                isTgrPatentMode
                    ? [
                          'Actúa como Especialista Tributario y Legal Minero en Chile (Tesorería General de la República TGR, Formulario 40 de Patente Minera, Código de Minería Art. 142-149). Categoría: PATENTE_TGR.',
                          'REGLAS ESTRICTAS:',
                          '1. TOLERANCIA CERO A ALUCINACIONES: extrae únicamente datos literalmente presentes en el documento TGR Formulario 40.',
                          '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                          '3. Cada dato en `proposedFields[]` debe indicar `fieldPath`, `section`, `label`, `value`, `sourcePage` (1-based), `verbatimExcerpt` y `confidence` (0..1).',
                          '4. Clasifica `documentSubtype` dentro de `structuredProposal.tgrPatent`:',
                          '   - `"CERTIFICADO_PAGO"` si es Certificado de Pago oficial TGR (matriz de códigos `0003`..`0118`, `0013 ROL NACIONAL`, `Nro. certificado`).',
                          '   - `"COMPROBANTE_TRANSACCION"` si es Comprobante de Transacción bancaria TGR (`Rut - Rol`, `Institución Recaudadora`, `Identificador de Transacción`, `Formulario 40` sin `0013 ROL NACIONAL`).',
                          '5. REGLA CRÍTICA DE DIFERENCIACIÓN (`Rut - Rol` ≠ `Rol Nacional Minero`):',
                          '   - En `CERTIFICADO_PAGO`: el código `0013` (`ROL NACIONAL`) ES `rolNacionalMinero`, y el código `0003` (`N de Rut`) ES `ownerTaxId`. Extrae además `certificateNumber` (`Nro. certificado`), `payerName` / `ownerName` (`Nombre:`), `folioNumber` (`0007`), `commune` (`0018`/`0008`), `concessionName` (`0009`), `regProvComunaCode` (`0012`), `periodStartDate` (`0014`), `dueDate` (`0015`), `cantidadPertenencias` (`0016`), `surfaceHa` (`0017`), `ubicacionPertenencia` (`0019`), `registroTipo` (`0028` P->"PROPIEDAD" | D->"DESCUBRIMIENTOS"), `fojas` (`0029`), `numero` (`0031`), `anio` (`0032`), `tasaAnual` (`0070`), `valorUtm` (`0075`), `valorUtmMesPago` (`0077`), `periodEndDate` (`0114`), `conservadorComuna` (`0118`), `paymentDate` (`Fecha pago`), `transactionId` (`Ident. transacción`), `totalPagadoClp` (`Total pagado` Cód. 94) y `sancionArt149Clp` (`Sancion Art. 149` Cód. 93). Solo setea `reducedBenefit: true` si `0070` indica `UTM/10`, `0,1` o `1/10`.',
                          '   - En `COMPROBANTE_TRANSACCION`: el campo `Rut - Rol` (aunque venga tokenizado como `<<RUT_1>>`) ES el RUT del contribuyente/titular y va ÚNICAMENTE en `ownerTaxId` — JAMÁS lo pongas en `rolNacionalMinero` (omite `rolNacionalMinero` por completo en comprobantes bancarios). Extrae `folioNumber` (`Folio`), `dueDate` (`Vencimiento`), `paymentDate` (`Fecha Pago`), `totalPagadoClp` (`Total Pagado`), `bankInstitution` (`Institución Recaudadora`), `transactionId` (`Identificador de Transacción`), `currency` (`Moneda de Pago`), `latestPaidYear`, `paidYears`, `periodStartDate` y `periodEndDate`. OMITE `reducedBenefit` si no aparece mención expresa a rebaja Art. 142.',
                          '6. PROHIBIDO inventar datos de `structuredProposal.tenure` (fojas/vuelta/número/repertorio/`cdvIssueDate`) cuando el documento sea únicamente TGR.',
                          '7. Captura en `additionalFacts[]` detalles tributarios relevantes y en `extractedDeadlines[]` cualquier vencimiento explícito en formato ISO `YYYY-MM-DD`.',
                          scannedHeader,
                          tokenizedNative.tokenizedText
                              ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNative.tokenizedText}\n"""`
                              : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                          '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                          '{"summaryTitle":"...","executiveSummary":"","proposedFields":[{"fieldPath":"tgrPatent.documentSubtype","section":"PATENTE MINERA TGR","label":"Tipo Documento TGR","value":"CERTIFICADO_PAGO","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"additionalFacts":[],"extractedDeadlines":[],"locationHints":{},"structuredProposal":{"tgrPatent":{"documentSubtype":"CERTIFICADO_PAGO","certificateNumber":"...","payerName":"...","ownerName":"...","ownerTaxId":"...","rolNacionalMinero":"...","concessionName":"...","cantidadPertenencias":14,"surfaceHa":52,"ubicacionPertenencia":"...","commune":"...","regProvComunaCode":"...","registroTipo":"PROPIEDAD","fojas":"...","numero":"...","anio":2013,"conservadorComuna":"...","folioNumber":"...","dueDate":"YYYY-MM-DD","periodStartDate":"YYYY-MM-DD","periodEndDate":"YYYY-MM-DD","paymentDate":"YYYY-MM-DD","latestPaidYear":2025,"paidYears":[2025],"tasaAnual":"UTM/10","valorUtm":5.2,"valorUtmMesPago":68785,"totalPagadoClp":357682,"sancionArt149Clp":0,"transactionId":"..."}}}',
                      ]
                    : documentCategory === 'CDV'
                    ? [
                          'Actúa como Especialista Legal-Regulatorio Minero en Chile (Conservador de Minas, Código de Minería Ley 18.248). Categoría: CDV (Certificado de Dominio Vigente).',
                          'REGLAS ESTRICTAS:',
                          '1. TOLERANCIA CERO A ALUCINACIONES: extrae únicamente datos literalmente impresos en el Certificado de Dominio Vigente del Conservador de Minas.',
                          '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                          '3. Cada dato en `proposedFields[]` debe indicar `fieldPath`, `section`, `label`, `value`, `sourcePage` (1-based), `verbatimExcerpt` y `confidence` (0..1).',
                          '4. En `structuredProposal.tenure` identifica explícitamente los datos propios del Conservador de Minas: `conservadorMinas`, `registroTipo` ("PROPIEDAD" | "DESCUBRIMIENTOS"), `fojas`, `vuelta`, `numero`, `anio`, `concessionName`, `cantidadPertenencias`, `concessionType` ("EXPLOITATION" | "EXPLORATION"), `commune`, `region`, `crsDatum` ("SIRGAS-Chile" | "WGS84" | "PSAD56"), `registeredOwnerName` y `cdvIssueDate` (fecha ISO `YYYY-MM-DD`).',
                          '5. PROHIBIDO INVENTAR DATOS NO IMPRESOS: NO inventes ni estimes `rolNacionalMinero`, `surfaceHa` ni `registeredOwnerTaxId` si no figuran literalmente impresos en el texto del CDV (omítelos por completo si no están presentes).',
                          '6. Captura en `additionalFacts[]` toda anotación marginal relevante del CDV (gravámenes, hipotecas, prohibiciones, arriendos inscritos, servidumbres, sentencias constitutivas, código de verificación digital).',
                          '7. Si el documento contiene coordenadas UTM (Norte/Este/Huso) o dirección/sector de la concesión, repórtalas en `locationHints`, y extrae vencimientos explícitos en `extractedDeadlines[]`.',
                          scannedHeader,
                          tokenizedNative.tokenizedText
                              ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNative.tokenizedText}\n"""`
                              : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                          '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                          '{"summaryTitle":"...","executiveSummary":"","proposedFields":[{"fieldPath":"tenure.concessionName","section":"DOMINIO CONSERVADOR","label":"Concesión","value":"...","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"additionalFacts":[],"extractedDeadlines":[],"locationHints":{},"structuredProposal":{"tenure":{"conservadorMinas":"...","registroTipo":"PROPIEDAD","fojas":"...","vuelta":false,"numero":"...","anio":2024,"concessionName":"...","concessionType":"EXPLOITATION","commune":"...","region":"...","registeredOwnerName":"...","cdvIssueDate":"YYYY-MM-DD"}}}',
                      ]
                    : [
                          `Actúa como Especialista Legal-Regulatorio Minero en Chile (SII, RES/CBR, Conservador de Minas, SERNAGEOMIN, TGR). Categoría detectada: ${documentCategory}.`,
                          'REGLAS ESTRICTAS:',
                          '1. TOLERANCIA CERO A ALUCINACIONES: extrae únicamente datos verificables presentes en el PDF.',
                          '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                          '3. Cada dato en `proposedFields[]` debe indicar `fieldPath`, `section`, `label`, `value`, `sourcePage` (1-based), `verbatimExcerpt` y `confidence` (0..1).',
                          '4. Completa `structuredProposal` solo en los sub-bloques aplicables al documento (`kyc`, `tenure`, `sernageomin`, `tgrPatent`), usando fechas ISO `YYYY-MM-DD`.',
                          '5. Captura en `additionalFacts[]` cualquier anotación relevante, código de verificación digital o cláusula destacada.',
                          '6. Si el documento contiene coordenadas UTM (Norte/Este/Huso) o dirección/sector, repórtalas en `locationHints` y extrae vencimientos temporales en `extractedDeadlines[]`.',
                          scannedHeader,
                          tokenizedNative.tokenizedText
                              ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNative.tokenizedText}\n"""`
                              : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                          '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                          '{"summaryTitle":"...","executiveSummary":"","proposedFields":[{"fieldPath":"kyc.legalName","section":"IDENTIDAD LEGAL","label":"Razón Social","value":"...","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"additionalFacts":[],"extractedDeadlines":[],"locationHints":{},"structuredProposal":{}}',
                      ];
            const prompt = modeAPromptLines.join('\n');

            const { data: rawLegalData } = await ResilientAIClient.generateStructured(
                {
                    module: 'core',
                    tenantId: ctx.tenantId,
                    dataClassification: 'TENANT_PRIVATE',
                    countryCode: 'CL',
                    preferredTier: renderedScannedMedia.length > 0 ? 'PRIMARY' : 'SECONDARY',
                    temperature: 0,
                    useGoogleSearch: false,
                    bypassCache: true,
                    requireHITL: true,
                    media: renderedScannedMedia.length > 0 ? renderedScannedMedia : undefined,
                    prompt,
                },
                LegalStructuredExtractionAiSchema
            );

            const hydrated = tokenizer.rehydrateValue(rawLegalData);

            if (isTgrPatentMode) {
                const enrichedPatent = enrichTgrPatentFromRawText(
                    hydrated.structuredProposal?.tgrPatent,
                    rawNativeCombined,
                    true,
                    [...(hydrated.proposedFields || []), ...(hydrated.additionalFacts || [])]
                );
                if (Object.keys(enrichedPatent).length > 0) {
                    hydrated.structuredProposal = {
                        ...(hydrated.structuredProposal || {}),
                        tgrPatent: enrichedPatent,
                    };
                }
            }

            const taxIdChecks: LegalDeterministicValidationReport['taxIdChecks'] = [];
            const checkRutField = (field: string, val?: string) => {
                if (!val || !val.trim()) return;
                const res = validateTaxId(val, 'CL');
                taxIdChecks.push({
                    field,
                    value: val,
                    valid: res.valid,
                    normalized: res.normalized,
                });
            };
            checkRutField('kyc.taxId', hydrated.structuredProposal?.kyc?.taxId);
            checkRutField('kyc.repTaxId', hydrated.structuredProposal?.kyc?.repTaxId);
            checkRutField('tenure.registeredOwnerTaxId', hydrated.structuredProposal?.tenure?.registeredOwnerTaxId);
            checkRutField('tenure.thirdPartyGrantorTaxId', hydrated.structuredProposal?.tenure?.thirdPartyGrantorTaxId);
            checkRutField('tgrPatent.ownerTaxId', hydrated.structuredProposal?.tgrPatent?.ownerTaxId);

            const tenureProp = hydrated.structuredProposal?.tenure;
            const sernageominProp = hydrated.structuredProposal?.sernageomin;
            const tgrProp = hydrated.structuredProposal?.tgrPatent;

            const cdvFreshnessStatus: CdvFreshnessStatus | undefined =
                documentCategory === 'CDV' || tenureProp?.cdvIssueDate
                    ? evaluateCdvFreshnessStatus(tenureProp?.cdvIssueDate)
                    : undefined;

            const tenureFlags: MiningTenureEvaluationFlag[] = tenureProp
                ? evaluateMiningTenureFlags(
                      {
                          concessionType: tenureProp.concessionType || 'EXPLOITATION',
                          registeredOwnerTaxId: tenureProp.registeredOwnerTaxId || '',
                          exploitationTitleType: tenureProp.exploitationTitleType || 'OWNED',
                          thirdPartyContract: tenureProp.thirdPartyEndDate
                              ? {
                                    contractType:
                                        tenureProp.exploitationTitleType &&
                                        tenureProp.exploitationTitleType !== 'OWNED'
                                            ? tenureProp.exploitationTitleType
                                            : 'LEASE',
                                    grantorName: tenureProp.thirdPartyGrantorName || 'Tercero',
                                    grantorTaxId: tenureProp.thirdPartyGrantorTaxId || '',
                                    startDate: tenureProp.thirdPartyStartDate || '2000-01-01',
                                    endDate: tenureProp.thirdPartyEndDate,
                                    notaryOrRegistryRef: tenureProp.notaryOrRegistryRef || '',
                                    hipotecasInscribed: Boolean(tenureProp.hipotecasInscribed),
                                }
                              : null,
                          cdvIssueDate: tenureProp.cdvIssueDate || '',
                          crsDatum: tenureProp.crsDatum || 'SIRGAS-Chile',
                      },
                      ctx.accountTaxId
                  )
                : [];

            const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                sernageominProp?.expiryDate ?? ctx.project?.sernageomin?.expiryDate ?? null,
                tenureProp?.thirdPartyEndDate ?? null
            );

            const crossCheckFlags: DynamicCrossCheckFlag[] = tenureFlags.map((f) => ({
                flagCode: f.code,
                severity: f.severity,
                message: f.message,
                relatedEntity: ctx.projectId,
            }));

            if (cdvFreshnessStatus === 'AGING_60D' && !crossCheckFlags.some((f) => f.flagCode.startsWith('CDV_'))) {
                crossCheckFlags.push({
                    flagCode: 'CDV_AGING_60D',
                    severity: 'ATTENTION',
                    message:
                        'CDV con antigüedad entre 61 y 90 días: planificar renovación próxima para trámites SERNAGEOMIN/ENAMI.',
                    relatedEntity: ctx.projectId,
                });
            }

            for (const chk of taxIdChecks) {
                if (!chk.valid) {
                    crossCheckFlags.push({
                        flagCode: 'INVALID_CHILEAN_RUT_MOD11',
                        severity: 'ATTENTION',
                        message: `RUT detectado en ${chk.field} (${chk.value}) no supera validación Módulo-11; requiere revisión manual HITL.`,
                    });
                }
            }

            const additionalFacts: DynamicContractFact[] = (hydrated.additionalFacts || []).map((f, idx) => ({
                ...f,
                factId: f.factId || `cdv_fact_${idx + 1}`,
            }));

            const locationHints: ExtractedLocationHints | undefined =
                hydrated.locationHints ||
                (tenureProp?.commune || tenureProp?.region || tgrProp?.commune || tgrProp?.region
                    ? {
                          commune: tenureProp?.commune || tgrProp?.commune,
                          region: tenureProp?.region || tgrProp?.region,
                      }
                    : undefined);

            return {
                mode: 'LEGAL_REGULATORY_KYC',
                documentCategory,
                classificationConfidence: classification.confidence,
                classificationEngine: classification.engineUsed,
                summaryTitle:
                    hydrated.summaryTitle ||
                    `${documentCategory} (${ctx.originalFilename || casMetadata.casSha256.slice(0, 12)})`,
                executiveSummary: hydrated.executiveSummary || undefined,
                proposedFields: hydrated.proposedFields,
                additionalFacts,
                cdvFreshnessStatus,
                locationHints,
                structuredProposal: hydrated.structuredProposal,
                deterministicValidations: {
                    tenureFlags,
                    crossCheckFlags,
                    effectiveLegalExpiryDate,
                    taxIdChecks,
                    ...(cdvFreshnessStatus ? { cdvFreshnessStatus } : {}),
                },
                extractedDeadlines: hydrated.extractedDeadlines,
                crossCheckFlags,
                casMetadata,
                pageStats,
            };
        } finally {
            tokenizer.destroy();
        }
    }
}
