import sharp from 'sharp';
import { z } from 'zod';
import { db } from '../../config/firebase';
import { AuditLedger } from '../audit-ledger';
import { CasStorageService } from '../media/CasStorageService';
import { MediaDigestorServer } from '../media/MediaDigestorServer';
import { ResilientAIClient } from '../resilient-ai-client';
import { validateChileanRut, validateTaxId } from '../../utils/taxIdValidator';

/**
 * CONFIDENTIALITY AIRLOCK SERVICE v4.0 (Zero-Trust Commons Gatekeeper — ISO 27001)
 *
 * Garantiza que todo aporte de usuarios (B2B, EDU, TEST-PILOT) enriquezca el núcleo
 * común (`COMMONS`) de MINREPORT sin jamás filtrar datos privados entre empresas:
 *
 * 1. Sanitización Determinista Regex: Purga RUTs chilenos, correos, teléfonos, coordenadas GPS,
 *    órdenes de compra/contratos, precios y patentes/códigos internos de flota.
 * 2. Segregación Agéntica (`UNIVERSAL_OEM` vs `TENANT_PRIVATE`): Separa especificaciones
 *    universales del modelo de máquina respecto a reglamentos internos de faena, frecuencias radiales
 *    o procedimientos exclusivos del cliente.
 * 3. Redacción Óptica (`box_2d` + `sharp`): Purga EXIF/GPS y desenfoca rostros, patentes,
 *    credenciales o logotipos corporativos del cliente antes de promover una imagen a `GLOBAL_OEM`.
 */

const AirlockClassificationSchema = z.object({
    contains_universal_oem_knowledge: z.boolean(),
    sanitized_universal_markdown: z.string(),
    target_pillar_hint: z
        .enum([
            'ficha_tecnica',
            'manual_operaciones',
            'pauta_mantencion',
            'matriz_riesgos',
            'checklist_pre_op',
        ])
        .optional(),
    contains_tenant_private_rules: z.boolean(),
    tenant_private_notes: z.string(),
    detected_sensitive_categories: z.array(z.string()).default([]),
});

const SensitiveVisualBoxesSchema = z.object({
    sensitive_regions: z
        .array(
            z.object({
                label: z.enum(['FACE', 'LICENSE_PLATE', 'CLIENT_LOGO', 'ID_BADGE', 'DOCUMENT_PII']),
                box_2d: z.tuple([z.number(), z.number(), z.number(), z.number()]),
            })
        )
        .default([]),
});

export interface AirlockEvaluationResult {
    originalRedactedPreview: string;
    containsUniversalOem: boolean;
    sanitizedUniversalMarkdown: string;
    targetPillarHint?:
        | 'ficha_tecnica'
        | 'manual_operaciones'
        | 'pauta_mantencion'
        | 'matriz_riesgos'
        | 'checklist_pre_op';
    containsTenantPrivate: boolean;
    tenantPrivateNotes: string;
    detectedSensitiveCategories: string[];
}

export type EphemeralLegalTokenCategory = 'RUT' | 'PPU' | 'TEL' | 'EMAIL' | 'UTM' | 'GPS' | 'CONTRACT';

export interface EphemeralLegalTokenizeResult {
    tokenizedText: string;
    tokenCount: number;
    categories: EphemeralLegalTokenCategory[];
}

export interface EphemeralLegalTokenizer {
    tokenize: (rawText: string) => EphemeralLegalTokenizeResult;
    rehydrateString: (text: string) => string;
    rehydrateValue: <T>(value: T) => T;
    getStats: () => {
        tokenCount: number;
        categories: EphemeralLegalTokenCategory[];
        destroyed: boolean;
    };
    destroy: () => void;
}

const EPHEMERAL_PLACEHOLDER_REGEX = /<<(RUT|PPU|TEL|EMAIL|UTM|GPS|CONTRACT)_(\d+)>>/g;

const NON_RUT_PRECEDING_CONTEXT_REGEX =
    /(?:FOLIO|RESOLUCI[OÓ]N(?:\s+EXENTA)?|RES\.?\s*(?:EX\.?)?|ROL(?:\s+NACIONAL(?:\s+MINERO)?)?|DECRETO(?:\s+SUPREMO)?|OFICIO(?:\s+ORD\.?)?|EXPEDIENTE|REPERTORIO|FOJAS|FACTURA|BOLETA|GU[IÍ]A|PADR[OÓ]N|PATENTE|COMPROBANTE|UTM|COORD(?:ENADA)?S?|TRANSACCI[OÓ]N|IDENTIFICADOR(?:\s+DE\s+TRANSACCI[OÓ]N)?)\s*(?:N[°º.]?\s*)?[:#_-]?\s*$/i;

const EXPLICIT_RUT_PRECEDING_CONTEXT_REGEX =
    /(?:(?<![A-Za-z0-9])R\.?U\.?T\.?|(?<![A-Za-z0-9])R\.?U\.?N\.?|(?<![A-Za-z0-9])C\.?I\.?|C[EÉ]DULA(?:\s+DE\s+IDENTIDAD)?|(?<![A-Za-z0-9])TAX\s*ID|IDENTIFICADOR\s+TRIBUTARIO)\s*(?:N[°º.]?\s*)?[:#_-]?\s*$/i;

const NON_PHONE_PRECEDING_CONTEXT_REGEX =
    /(?:FOLIO|RESOLUCI[OÓ]N(?:\s+EXENTA)?|RES\.?\s*(?:EX\.?)?|ROL(?:\s+NACIONAL(?:\s+MINERO)?)?|DECRETO(?:\s+SUPREMO)?|OFICIO(?:\s+ORD\.?)?|EXPEDIENTE|REPERTORIO|FOJAS|FACTURA|BOLETA|GU[IÍ]A|PADR[OÓ]N|COMPROBANTE|TRANSACCI[OÓ]N|OPERACI[OÓ]N|ORDEN(?:\s+DE\s+COMPRA)?|OC|PO|CUENTA|CTA|C[OÓ]DIGO|IDENTIFICADOR(?:\s+DE\s+TRANSACCI[OÓ]N)?|LOTE|SERIE|CHASIS|UTM|NORTE|ESTE)\s*(?:N[°º.]?\s*)?[:#_-]?\s*$/i;

const PHONE_PRECEDING_CONTEXT_REGEX =
    /(?<![A-Za-z])(?:tel(?:[eé]fonos?)?|fonos?|cel(?:ular(?:es)?)?|m[oó]vil(?:es)?|whatsapp|wsp|contactos?|llamar|llamada|phone|mobile|fijo|anexo|central\s+telef[oó]nica)(?![A-Za-z])/i;

const PPU_LINE_CONTEXT_REGEX =
    /(?<![A-Za-z])(?:placa\s+patente|patentes?\s+vehicular(?:es)?|ppu|matr[ií]culas?\s+vehicular(?:es)?|transportistas?|veh[ií]culos?|camionetas?|cami[oó]n(?:es)?|furg[oó]n(?:es)?|tracto(?:\s+cami[oó]n)?|remolques?|semirremolques?|ramplas?|tolvas?|flota)(?![A-Za-z])/i;

const PPU_DIRECT_LABEL_REGEX =
    /(?<![A-Za-z])(?:placa\s+patente|patentes?(?:\s+vehicular(?:es)?)?|ppu|matr[ií]culas?(?:\s+vehicular(?:es)?)?)\s*(?:n[°º.]?\s*)?[:#_-]\s*$/i;

const PPU_EXCLUDED_4L = new Set([
    'PSAD',
    'SDLG',
    'GVWR',
    'GCWR',
    'BLDC',
    'PRCD',
    'BSPT',
    'LVDT',
    'SPDT',
    'DPDT',
    'SPST',
    'NPTF',
    'CTRL',
    'HVAC',
    'ROPS',
    'FOPS',
    'LOTO',
    'OSHA',
    'NFPA',
    'ASTM',
    'ASME',
    'ANSI',
    'HDPE',
    'PTFE',
    'EPDM',
    'HTTP',
    'HTML',
    'JSON',
    'XLSX',
    'DOCX',
    'PPTX',
    'EPSG',
    'LOTE',
    'ZONA',
    'HUSO',
    'FASE',
    'MINA',
    'AREA',
    'PLAN',
    'FORM',
    'ITEM',
    'PART',
    'STEP',
    'PAGE',
    'TEST',
    'SITE',
    'USER',
    'FILE',
    'CODE',
    'DATA',
    'TYPE',
    'MODO',
    'LINE',
]);

const PPU_STRICT_DOC_PREFIXES_2L = new Set([
    'DS',
    'DL',
    'OC',
    'PO',
    'UF',
    'US',
    'KM',
    'KV',
    'KW',
    'HP',
    'HZ',
    'MM',
    'CM',
    'MT',
    'KG',
    'TN',
    'TM',
    'HR',
    'ID',
    'SN',
    'PN',
    'NO',
    'OF',
    'EX',
    'OT',
    'OS',
    'OP',
    'OM',
]);

const PPU_EXCLUDED_2L = new Set([
    ...PPU_STRICT_DOC_PREFIXES_2L,
    'RG',
    'RM',
    'RE',
    'RD',
    'RN',
    'RL',
    'CL',
    'PE',
    'AR',
    'BR',
    'EU',
    'UK',
    'AU',
    'CA',
    'MX',
    'CO',
    'BO',
    'PY',
    'UY',
    'VE',
    'DE',
    'EN',
    'EL',
    'AL',
    'LA',
    'LO',
    'UN',
    'SU',
    'SE',
    'ES',
    'SI',
    'VS',
]);

function hasPhonePrecedingContext(fullText: string, offset: number): boolean {
    const lineStart = fullText.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
    const windowStart = Math.max(lineStart, offset - 40);
    const preceding = fullText.slice(windowStart, offset);
    if (NON_PHONE_PRECEDING_CONTEXT_REGEX.test(preceding)) {
        return false;
    }
    return PHONE_PRECEDING_CONTEXT_REGEX.test(preceding);
}

function hasPpuLineContext(fullText: string, offset: number): boolean {
    const lineStart = fullText.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
    const windowStart = Math.max(lineStart, offset - 80);
    const preceding = fullText.slice(windowStart, offset);
    if (/\bpatente\s+minera\b/i.test(preceding)) {
        return false;
    }
    return PPU_LINE_CONTEXT_REGEX.test(preceding) || PPU_DIRECT_LABEL_REGEX.test(preceding);
}

/**
 * Valida contexto y Módulo-11 antes de tokenizar/redactar un candidato de RUT chileno:
 * - Con prefijo explícito RUT/RUN/CI/Tax ID protege fail-closed (incluso con DV mal tipeado).
 * - Con prefijo explícito no-RUT (Folio, Resolución, Res. Ex., Rol, UTM, etc.) preserva el identificador.
 * - Formato canónico con ambos puntos de miles (`XX.XXX.XXX-X`) sin contexto no-RUT protege fail-closed.
 * - Sin puntos (`^\d{7,8}-[\dkK]$`) exige DV Módulo-11 válido sin requerir proximidad <= 36 chars a "RUT",
 *   siempre que no esté precedido por `NON_RUT_PRECEDING_CONTEXT_REGEX`.
 */
function shouldRedactChileanRutMatch(fullText: string, match: string, offset: number): boolean {
    const preceding = fullText.slice(Math.max(0, offset - 36), offset);
    if (EXPLICIT_RUT_PRECEDING_CONTEXT_REGEX.test(preceding)) {
        return true;
    }
    if (NON_RUT_PRECEDING_CONTEXT_REGEX.test(preceding)) {
        return false;
    }
    // Formato canónico con ambos puntos de miles (ej. 76.123.456-7 en nombres de archivo u OCR).
    if (/^\d{1,2}\.\d{3}\.\d{3}-[\dkK]$/.test(match)) {
        return true;
    }
    if (!validateChileanRut(match).valid) {
        return false;
    }
    // Con separadores de miles o sin puntos en tablas (`^\d{7,8}-[\dkK]$`) con DV Módulo-11 válido.
    return match.includes('.') || /^\d{7,8}-[\dkK]$/.test(match);
}

/**
 * Regex no destructiva de referencias contractuales / OC / licitaciones:
 * - Captura `OC`, `PO` y `LICITACIÓN` con dígitos (`OC-445566`, `PO 12345`, `LICITACIÓN-2026-04`).
 * - Captura `CONTRATO` únicamente cuando tiene separador explícito (`-`, `#`, `:`), marcador `N°`,
 *   o código alfanumérico con guion/barra (`CONTRATO-ENAMI-2026-091`, `CONTRATO ENAMI-2026-091`),
 *   evitando destruir referencias genéricas o legales tipo `CONTRATO 18248`.
 */
function buildContractRefRegex(): RegExp {
    return /\b(?:(?:OC|PO|LICITACI[OÓ]N)\s*[-#:]?\s*(?=[A-Z0-9/-]*\d)[A-Z0-9/-]{3,28}|CONTRATO(?:\s*[-#:][ ]*(?=[A-Z0-9/-]*\d)[A-Z0-9/-]{3,28}|\s+N[°º.]?\s*(?=[A-Z0-9/-]*\d)[A-Z0-9/-]{3,28}|\s+(?=[A-Z0-9/-]*[A-Z])(?=[A-Z0-9/-]*\d)(?=[A-Z0-9/-]*[-/])[A-Z0-9/-]{4,28}))\b/gi;
}

/**
 * Tokenizador Reversible Efímero en RAM (Carril A `TENANT_PRIVATE` — Ley N° 21.719 / CDPA).
 *
 * Reemplaza determinísticamente los 7 patrones PII/sensibles chilenos por marcadores
 * trazables (`<<RUT_1>>`, `<<PPU_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`)
 * antes de invocar inferencia privada en Gemini, permitiendo re-hidratar determinísticamente
 * el objeto JSON validado por Zod y destruir inmediatamente la tabla de correspondencia en RAM.
 */
export function createEphemeralLegalTokenizer(): EphemeralLegalTokenizer {
    const tokenToOriginal = new Map<string, string>();
    const originalKeyToToken = new Map<string, string>();
    const counters: Record<EphemeralLegalTokenCategory, number> = {
        RUT: 0,
        PPU: 0,
        TEL: 0,
        EMAIL: 0,
        UTM: 0,
        GPS: 0,
        CONTRACT: 0,
    };
    const seenCategories = new Set<EphemeralLegalTokenCategory>();
    let destroyed = false;

    const assertActive = () => {
        if (destroyed) {
            throw new Error(
                'EPHEMERAL_TOKENIZER_DESTROYED: El mapa de tokenización reversible ya fue destruido en RAM.'
            );
        }
    };

    const registerToken = (category: EphemeralLegalTokenCategory, rawMatch: string): string => {
        const normalizedKey = `${category}:${rawMatch.trim().toLowerCase()}`;
        const existing = originalKeyToToken.get(normalizedKey);
        if (existing) {
            seenCategories.add(category);
            return existing;
        }
        counters[category] += 1;
        const placeholder = `<<${category}_${counters[category]}>>`;
        tokenToOriginal.set(placeholder, rawMatch);
        originalKeyToToken.set(normalizedKey, placeholder);
        seenCategories.add(category);
        return placeholder;
    };

    const tokenize = (rawText: string): EphemeralLegalTokenizeResult => {
        assertActive();
        let text = String(rawText || '');
        const localCats = new Set<EphemeralLegalTokenCategory>();

        const replacePattern = (regex: RegExp, category: EphemeralLegalTokenCategory) => {
            regex.lastIndex = 0;
            text = text.replace(regex, (match) => {
                // No re-tokenizar marcadores ya generados
                if (match.startsWith('<<') && match.endsWith('>>')) {
                    return match;
                }
                localCats.add(category);
                return registerToken(category, match);
            });
        };

        // 1. EMAIL (antes de TEL y RUT para no fragmentar dominios/locales con números)
        replacePattern(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, 'EMAIL');

        // 2. RUT chileno validado por Módulo-11 y contexto (admite delimitadores `_`, tablas sin puntos y nombres de archivo)
        const rutRegex = /(?<![A-Za-z0-9-])\d{1,2}\.?\d{3}\.?\d{3}-[\dkK](?![A-Za-z0-9])/g;
        text = text.replace(rutRegex, (match, offset: number, fullStr: string) => {
            if (match.startsWith('<<') && match.endsWith('>>')) {
                return match;
            }
            if (!shouldRedactChileanRutMatch(fullStr, match, offset)) {
                return match;
            }
            localCats.add('RUT');
            return registerToken('RUT', match);
        });

        // 3. TEL: `+56` / `56 ` explícito, ITU-T E.164 con `+`, y números locales de 9 dígitos (2/9) SOLO con contexto telefónico
        replacePattern(
            /(?<![\dA-Za-z])(?:\+56[\s().-]*|56[\s.-]+)(?:9[\s.-]*\d{4}[\s.-]*\d{4}|2[\s.-]*\d{4}[\s.-]*\d{4})(?![\dA-Za-z])/g,
            'TEL'
        );
        const localNineDigitPhoneRegex =
            /(?<![\dA-Za-z])(?:9[\s.-]*\d{4}[\s.-]*\d{4}|2[\s.-]*\d{4}[\s.-]*\d{4})(?![\dA-Za-z])/g;
        text = text.replace(localNineDigitPhoneRegex, (match, offset: number, fullStr: string) => {
            if (!hasPhonePrecedingContext(fullStr, offset)) {
                return match;
            }
            localCats.add('TEL');
            return registerToken('TEL', match);
        });
        replacePattern(/(?<![\w.])\+[1-9]\d{6,14}\b/g, 'TEL');
        replacePattern(/(?<![\w.])\+[1-9]\d{0,2}(?:[\s().-]+\d{2,5}){2,4}\b/g, 'TEL');

        // 4. GPS (coordenadas decimales WGS84 lat, lon)
        replacePattern(/[-+]?\d{1,2}\.\d{4,}\s*,\s*[-+]?\d{1,3}\.\d{4,}/g, 'GPS');

        // 5. UTM (coordenadas UTM mineras Chile/globales: zona+banda+E+N, prefijo N/E, sufijo chileno N-E y tablas de vértices L1..L6)
        replacePattern(
            /\b(?:(?:UTM|ZONA|ZONE)\s*[:#-]?\s*)?(?:0?[1-9]|[1-5]\d|60)\s*[C-HJ-NP-X](?:\s+|\s*[,;/-]\s*)\d{6}(?:[.,]\d+)?(?:\s*m?\s*E)?[\s,;/-]+(?:10000000|0?\d{6,7}|\d{1,8}(?=(?:[.,]\d+)?\s*m\s*N\b))(?:[.,]\d+)?(?:\s*m?\s*N)?\b/gi,
            'UTM'
        );
        // 5.a Formato chileno sufijo (ej. "7.416.719 N - 375.931 E", "7.416.719 mN / 375.931 mE", "375.931 E - 7.416.719 N")
        replacePattern(
            /\b(?:[1-9]\.\d{3}\.\d{3}|[1-9]\d{6})(?:[.,]\d+)?\s*(?:m\.?\s*)?(?:N(?:orte)?)\b\s*[,;/\s–—-]+\s*(?:[1-9]\d{2}\.\d{3}|[1-9]\d{5})(?:[.,]\d+)?\s*(?:m\.?\s*)?(?:E(?:ste)?)\b/gi,
            'UTM'
        );
        replacePattern(
            /\b(?:[1-9]\d{2}\.\d{3}|[1-9]\d{5})(?:[.,]\d+)?\s*(?:m\.?\s*)?(?:E(?:ste)?)\b\s*[,;/\s–—-]+\s*(?:[1-9]\.\d{3}\.\d{3}|[1-9]\d{6})(?:[.,]\d+)?\s*(?:m\.?\s*)?(?:N(?:orte)?)\b/gi,
            'UTM'
        );
        // 5.b Formato chileno prefijo (ej. "NORTE 7.416.719 ESTE 375.931", "N: 7.416.719 - E: 375.931")
        replacePattern(
            /\b(?:NORTE|N)\s*[:=]?\s*\d{1,2}\.?\d{3}\.?\d{3}(?:[.,]\d+)?(?:\s*m\.?\s*N(?:orte)?)?\s*[,;/\s–—-]+\s*(?:ESTE|E)\s*[:=]?\s*\d{3}\.?\d{3}(?:[.,]\d+)?(?:\s*m\.?\s*E(?:ste)?)?\b/gi,
            'UTM'
        );
        replacePattern(
            /\b(?:ESTE|E)\s*[:=]?\s*\d{3}\.?\d{3}(?:[.,]\d+)?(?:\s*m\.?\s*E(?:ste)?)?\s*[,;/\s–—-]+\s*(?:NORTE|N)\s*[:=]?\s*\d{1,2}\.?\d{3}\.?\d{3}(?:[.,]\d+)?(?:\s*m\.?\s*N(?:orte)?)?\b/gi,
            'UTM'
        );
        // 5.c Tablas de vértices mineros L1..L6 / V1..V99 / Boca Mina / Campamento / Polvorín / Botadero / Acopio
        // Preserva la etiqueta del vértice fuera del placeholder para no corromper la estructura tabular ni las coordenadas
        const tabularVertexUtmRegex =
            /(\b(?:[LV]\s*-?\s*\d{1,2}|V[EÉ]RTICE\s*\d{1,2}|HITO\s*\d{1,2}|BOCA\s*MINA|BOCAMINA|CAMPAMENTO|POLVOR[IÍ]N|BOTADERO|ACOPIO|CHIMENEA\s*\d{1,2}|PIQUE|PORTAL|RAMPA)\b[\s|:,;\t-]+)((?:[3-8]\.\d{3}\.\d{3}|[3-8]\d{6})(?:[.,]\d+)?[\s|/,;\t-]+(?:[1-9]\d{2}\.\d{3}|[1-9]\d{5})(?:[.,]\d+)?|(?:[1-9]\d{2}\.\d{3}|[1-9]\d{5})(?:[.,]\d+)?[\s|/,;\t-]+(?:[3-8]\.\d{3}\.\d{3}|[3-8]\d{6})(?:[.,]\d+)?)(?![\d.,])/gi;
        text = text.replace(tabularVertexUtmRegex, (full, prefix: string, coordPair: string) => {
            if (coordPair.includes('<<UTM_')) return full;
            localCats.add('UTM');
            return `${prefix}${registerToken('UTM', coordPair)}`;
        });

        // 6. CONTRACT (no destructivo: preserva referencias genéricas/legales como "CONTRATO 18248")
        replacePattern(buildContractRefRegex(), 'CONTRACT');

        // 7. PPU (patentes vehiculares chilenas reversibles: 4 letras + 2 dígitos o 2 letras + 4 dígitos)
        // 7.a Con contexto explícito de vehículo/patente/transportista en la misma línea (admite espacio y letras generales sin siglas OEM/geodésicas)
        const contextualPpuRegex =
            /(?<![A-Za-z0-9-])(?:([A-Z]{2})[-·•\s]?([A-Z]{2})[-·•\s]?(\d{2})|([A-Z]{2})[-·•\s]?(\d{2})[-·•\s]?(\d{2}))(?![A-Za-z0-9-])/g;
        text = text.replace(
            contextualPpuRegex,
            (
                match,
                l4a: string | undefined,
                l4b: string | undefined,
                _d2: string | undefined,
                l2: string | undefined,
                _d2a: string | undefined,
                _d2b: string | undefined,
                offset: number,
                fullStr: string
            ) => {
                if (match.startsWith('<<') && match.endsWith('>>')) {
                    return match;
                }
                const inContext = hasPpuLineContext(fullStr, offset);
                if (l4a && l4b) {
                    const letters4 = `${l4a}${l4b}`;
                    if (PPU_EXCLUDED_4L.has(letters4)) {
                        return match;
                    }
                    const isStrictChileanConsonants = /^[BCDFGHJKLPRSTVWXYZ]{4}$/.test(letters4);
                    const hasSpace = /\s/.test(match);
                    if (!isStrictChileanConsonants && !inContext) {
                        return match;
                    }
                    if (hasSpace && !inContext) {
                        return match;
                    }
                    localCats.add('PPU');
                    return registerToken('PPU', match);
                }
                if (l2) {
                    const hasSpace = /\s/.test(match);
                    if (PPU_STRICT_DOC_PREFIXES_2L.has(l2)) {
                        return match;
                    }
                    if ((!inContext || hasSpace) && PPU_EXCLUDED_2L.has(l2)) {
                        return match;
                    }
                    if (hasSpace && !inContext) {
                        return match;
                    }
                    localCats.add('PPU');
                    return registerToken('PPU', match);
                }
                return match;
            }
        );

        return {
            tokenizedText: text,
            tokenCount: tokenToOriginal.size,
            categories: Array.from(localCats),
        };
    };

    const rehydrateString = (text: string): string => {
        assertActive();
        if (typeof text !== 'string' || !text.includes('<<')) {
            return text;
        }
        return text.replace(EPHEMERAL_PLACEHOLDER_REGEX, (fullToken) => {
            return tokenToOriginal.get(fullToken) ?? fullToken;
        });
    };

    const rehydrateValue = <T>(value: T): T => {
        assertActive();
        if (typeof value === 'string') {
            return rehydrateString(value) as unknown as T;
        }
        if (Array.isArray(value)) {
            return value.map((item) => rehydrateValue(item)) as unknown as T;
        }
        if (value !== null && typeof value === 'object') {
            if (value instanceof Date) {
                return value;
            }
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                out[k] = rehydrateValue(v);
            }
            return out as T;
        }
        return value;
    };

    const getStats = () => ({
        tokenCount: destroyed ? 0 : tokenToOriginal.size,
        categories: destroyed ? [] : Array.from(seenCategories),
        destroyed,
    });

    const destroy = () => {
        tokenToOriginal.clear();
        originalKeyToToken.clear();
        seenCategories.clear();
        destroyed = true;
    };

    return {
        tokenize,
        rehydrateString,
        rehydrateValue,
        getStats,
        destroy,
    };
}

export class ConfidentialityAirlockService {
    public static createEphemeralLegalTokenizer = createEphemeralLegalTokenizer;
    /**
     * Redacción determinista de primera línea (0 ms, 100% determinista — Ley N° 19.628, Nueva Ley N° 21.719 y Multi-País).
     * Cubre RUT (CL), RUC (PE), CNPJ/CPF (BR), CUIT/CUIL (AR), correos, teléfonos +56 e internacionales E.164,
     * coordenadas GPS WGS84 y UTM globales (husos 01..60), contratos/OC, patentes chilenas contextualizadas
     * (preservando códigos OEM como PC200-8, WA380-6, ISO 7000), truncado de cola privada en VIN/PIN de 17 caracteres
     * (ISO 3779 / ISO 10261) y números de serie S/N.
     */
    public static scrubDeterministicPii(
        rawText: string,
        countryOrOptions?: string | { countryCode?: string }
    ): {
        scrubbed: string;
        redactedCategories: string[];
    } {
        let s = rawText || '';
        const cats = new Set<string>();
        const normalizedCountry = (
            typeof countryOrOptions === 'string'
                ? countryOrOptions
                : countryOrOptions?.countryCode || ''
        )
            .trim()
            .toUpperCase();

        const applyRule = (regex: RegExp, replacement: string, category: string) => {
            regex.lastIndex = 0;
            if (regex.test(s)) {
                cats.add(category);
                regex.lastIndex = 0;
                s = s.replace(regex, replacement);
            }
        };

        // 1. Emails corporativos o personales (antes de teléfonos/IDs para proteger dominios con dígitos)
        applyRule(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[EMAIL_RESERVADO]', 'EMAIL');

        // 2. Identificadores Tributarios Multi-País (BR CNPJ/CPF, AR CUIT/CUIL, PE RUC, CL RUT)
        // 2.a CNPJ Brasileño formateado (XX.XXX.XXX/XXXX-XX) o etiquetado (CNPJ: 14 dígitos)
        applyRule(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, '[CNPJ_RESERVADO]', 'CNPJ_IDENTIFICADOR');
        applyRule(/\bCNPJ\s*[:#-]?\s*\d{14}\b/gi, '[CNPJ_RESERVADO]', 'CNPJ_IDENTIFICADOR');
        if (normalizedCountry === 'BR') {
            s = s.replace(/(?<![+\d./-])\b\d{14}\b(?![./-\d])/g, (match) => {
                if (validateTaxId(match, 'BR').valid) {
                    cats.add('CNPJ_IDENTIFICADOR');
                    return '[CNPJ_RESERVADO]';
                }
                return match;
            });
            applyRule(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '[CPF_RESERVADO]', 'CPF_IDENTIFICADOR');
        }

        // 2.b CUIT / CUIL Argentino formateado (20/23/24/27/30/33/34-XXXXXXXX-X) o etiquetado (antes de RUT para no truncar prefijo XX-)
        applyRule(
            /\b(?:20|23|24|27|30|33|34)-\d{8}-\d\b/g,
            '[CUIT_RESERVADO]',
            'CUIT_IDENTIFICADOR'
        );
        applyRule(
            /\b(?:CUIT|CUIL)\s*[:#-]?\s*(?:20|23|24|27|30|33|34)-?\d{8}-?\d\b/gi,
            '[CUIT_RESERVADO]',
            'CUIT_IDENTIFICADOR'
        );
        if (normalizedCountry === 'AR') {
            s = s.replace(/(?<![+\d-])\b(?:20|23|24|27|30|33|34)\d{9}\b(?![-\d])/g, (match) => {
                if (validateTaxId(match, 'AR').valid) {
                    cats.add('CUIT_IDENTIFICADOR');
                    return '[CUIT_RESERVADO]';
                }
                return match;
            });
        }

        // 2.c RUC Peruano SUNAT: etiquetado `RUC ...` en cualquier país; 11 dígitos sin etiqueta SOLO en `countryCode === 'PE'`
        // (en `CL` evita destruir folios/transacciones de 11 dígitos).
        applyRule(
            /\bRUC\s*[:#-]?\s*(?:10|15|16|17|20)\d{9}\b/gi,
            '[RUC_RESERVADO]',
            'RUC_IDENTIFICADOR'
        );
        if (normalizedCountry === 'PE') {
            s = s.replace(/(?<![+\d./-])\b(?:10|15|16|17|20)\d{9}\b(?![./-\d])/g, (match) => {
                if (validateTaxId(match, 'PE').valid) {
                    cats.add('RUC_IDENTIFICADOR');
                    return '[RUC_RESERVADO]';
                }
                return match;
            });
        }

        // 2.d RUT Chileno validado por Módulo-11 y contexto (incluye tablas sin puntos y delimitadores `_`)
        const rutRegex = /(?<![A-Za-z0-9-])\d{1,2}\.?\d{3}\.?\d{3}-[\dkK](?![A-Za-z0-9])/g;
        let rutMatched = false;
        s = s.replace(rutRegex, (match, offset: number, fullStr: string) => {
            if (!shouldRedactChileanRutMatch(fullStr, match, offset)) {
                return match;
            }
            rutMatched = true;
            return '[RUT_RESERVADO]';
        });
        if (rutMatched) {
            cats.add('RUT_IDENTIFICADOR');
        }

        // 3. Teléfonos: `+56` / `56 ` explícito, ITU-T E.164 con `+`, y 9 dígitos locales (2/9) SOLO con contexto telefónico
        applyRule(
            /(?<![\dA-Za-z])(?:\+56[\s().-]*|56[\s.-]+)(?:9[\s.-]*\d{4}[\s.-]*\d{4}|2[\s.-]*\d{4}[\s.-]*\d{4})(?![\dA-Za-z])/g,
            '[TEL_RESERVADO]',
            'TELEFONO'
        );
        const scrubLocalPhoneRegex =
            /(?<![\dA-Za-z])(?:9[\s.-]*\d{4}[\s.-]*\d{4}|2[\s.-]*\d{4}[\s.-]*\d{4})(?![\dA-Za-z])/g;
        let localPhoneMatched = false;
        s = s.replace(scrubLocalPhoneRegex, (match, offset: number, fullStr: string) => {
            if (!hasPhonePrecedingContext(fullStr, offset)) {
                return match;
            }
            localPhoneMatched = true;
            return '[TEL_RESERVADO]';
        });
        if (localPhoneMatched) {
            cats.add('TELEFONO');
        }
        applyRule(/(?<![\w.])\+[1-9]\d{6,14}\b/g, '[TEL_RESERVADO]', 'TELEFONO');
        applyRule(
            /(?<![\w.])\+[1-9]\d{0,2}(?:[\s().-]+\d{2,5}){2,4}\b/g,
            '[TEL_RESERVADO]',
            'TELEFONO'
        );

        // 4. Coordenadas GPS decimales explícitas (WGS84)
        applyRule(/[-+]?\d{1,2}\.\d{4,}\s*,\s*[-+]?\d{1,3}\.\d{4,}/g, '[COORD_FAENA_RESERVADA]', 'GPS_FAENA');

        // 5. Coordenadas UTM globales y chilenas (prefijo N/E, sufijo chileno 7.416.719 N - 375.931 E y tablas L1..L6)
        applyRule(
            /\b(?:(?:UTM|ZONA|ZONE)\s*[:#-]?\s*)?(?:0?[1-9]|[1-5]\d|60)\s*[C-HJ-NP-X](?:\s+|\s*[,;/-]\s*)\d{6}(?:[.,]\d+)?(?:\s*m?\s*E)?[\s,;/-]+(?:10000000|0?\d{6,7}|\d{1,8}(?=(?:[.,]\d+)?\s*m\s*N\b))(?:[.,]\d+)?(?:\s*m?\s*N)?\b/gi,
            '[UTM_FAENA_RESERVADA]',
            'UTM_FAENA'
        );
        applyRule(
            /\b(?:[1-9]\.\d{3}\.\d{3}|[1-9]\d{6})(?:[.,]\d+)?\s*(?:m\.?\s*)?(?:N(?:orte)?)\b\s*[,;/\s–—-]+\s*(?:[1-9]\d{2}\.\d{3}|[1-9]\d{5})(?:[.,]\d+)?\s*(?:m\.?\s*)?(?:E(?:ste)?)\b/gi,
            '[UTM_FAENA_RESERVADA]',
            'UTM_FAENA'
        );
        applyRule(
            /\b(?:[1-9]\d{2}\.\d{3}|[1-9]\d{5})(?:[.,]\d+)?\s*(?:m\.?\s*)?(?:E(?:ste)?)\b\s*[,;/\s–—-]+\s*(?:[1-9]\.\d{3}\.\d{3}|[1-9]\d{6})(?:[.,]\d+)?\s*(?:m\.?\s*)?(?:N(?:orte)?)\b/gi,
            '[UTM_FAENA_RESERVADA]',
            'UTM_FAENA'
        );
        applyRule(
            /\b(?:NORTE|N)\s*[:=]?\s*\d{1,2}\.?\d{3}\.?\d{3}(?:[.,]\d+)?(?:\s*m\.?\s*N(?:orte)?)?\s*[,;/\s–—-]+\s*(?:ESTE|E)\s*[:=]?\s*\d{3}\.?\d{3}(?:[.,]\d+)?(?:\s*m\.?\s*E(?:ste)?)?\b/gi,
            '[UTM_FAENA_RESERVADA]',
            'UTM_FAENA'
        );
        applyRule(
            /\b(?:ESTE|E)\s*[:=]?\s*\d{3}\.?\d{3}(?:[.,]\d+)?(?:\s*m\.?\s*E(?:ste)?)?\s*[,;/\s–—-]+\s*(?:NORTE|N)\s*[:=]?\s*\d{1,2}\.?\d{3}\.?\d{3}(?:[.,]\d+)?(?:\s*m\.?\s*N(?:orte)?)?\b/gi,
            '[UTM_FAENA_RESERVADA]',
            'UTM_FAENA'
        );
        const scrubTabularVertexUtmRegex =
            /(\b(?:[LV]\s*-?\s*\d{1,2}|V[EÉ]RTICE\s*\d{1,2}|HITO\s*\d{1,2}|BOCA\s*MINA|BOCAMINA|CAMPAMENTO|POLVOR[IÍ]N|BOTADERO|ACOPIO|CHIMENEA\s*\d{1,2}|PIQUE|PORTAL|RAMPA)\b[\s|:,;\t-]+)((?:[3-8]\.\d{3}\.\d{3}|[3-8]\d{6})(?:[.,]\d+)?[\s|/,;\t-]+(?:[1-9]\d{2}\.\d{3}|[1-9]\d{5})(?:[.,]\d+)?|(?:[1-9]\d{2}\.\d{3}|[1-9]\d{5})(?:[.,]\d+)?[\s|/,;\t-]+(?:[3-8]\.\d{3}\.\d{3}|[3-8]\d{6})(?:[.,]\d+)?)(?![\d.,])/gi;
        if (scrubTabularVertexUtmRegex.test(s)) {
            cats.add('UTM_FAENA');
            scrubTabularVertexUtmRegex.lastIndex = 0;
            s = s.replace(scrubTabularVertexUtmRegex, '$1[UTM_FAENA_RESERVADA]');
        }

        // 6. Contratos, órdenes de compra y licitaciones (no destructivo: preserva "CONTRATO 18248")
        applyRule(buildContractRefRegex(), '[REF_CONTRACTUAL_RESERVADA]', 'CONTRATO_OC');

        // 7. Patentes vehiculares chilenas (PPU) contextualizadas sin afectar modelos/normas OEM (PC200-8, WA380-6, ISO 7000)
        applyRule(
            /\b(?:placa\s+patente|patente(?:\s+vehicular)?|ppu|matr[ií]cula\s+vehicular)\s*[:#-]?\s*(?!(?:ISO|IEC|DIN|SAE|NOM)\b)(?:[A-Z]{2}[-\s·•]?[A-Z]{2}[-\s·•]?\d{2}|[A-Z]{2}[-\s·•]?\d{2}[-\s·•]?\d{2}|[A-Z]{3}[-\s·•]?\d{2,3})(?![-\w])/gi,
            '[PATENTE_RESERVADA]',
            'PATENTE_INTERNA'
        );
        if (
            /\b(veh[ií]culo|camioneta|cami[oó]n|furg[oó]n|tracto|remolque)\s+(?!(?:SDLG|GVWR|GCWR|BLDC|PRCD|BSPT|LVDT|SPDT|DPDT|SPST|NPTF)\b)[BCDFGHJKLPRSTVWXYZ]{4}[-\s·•]?\d{2}(?![-\w])/i.test(
                s
            )
        ) {
            cats.add('PATENTE_INTERNA');
            s = s.replace(
                /\b(veh[ií]culo|camioneta|cami[oó]n|furg[oó]n|tracto|remolque)\s+(?!(?:SDLG|GVWR|GCWR|BLDC|PRCD|BSPT|LVDT|SPDT|DPDT|SPST|NPTF)\b)[BCDFGHJKLPRSTVWXYZ]{4}[-\s·•]?\d{2}(?![-\w])/gi,
                '$1 [PATENTE_RESERVADA]'
            );
        }
        applyRule(
            /\b(?!(?:SDLG|GVWR|GCWR|BLDC|PRCD|BSPT|LVDT|SPDT|DPDT|SPST|NPTF)\b)[BCDFGHJKLPRSTVWXYZ]{4}[-·•]\d{2}(?![-\w])/g,
            '[PATENTE_RESERVADA]',
            'PATENTE_INTERNA'
        );

        // 8. VIN / PIN de 17 caracteres (ISO 3779 / ISO 10261): preserva WMI+VDS (1..8) y redacta cola serial (9..17)
        s = s.replace(
            /(?<![/:.=_-])\b([A-HJ-NPR-Z0-9]{8})([A-HJ-NPR-Z0-9]{9})\b(?![/:.=_-])/gi,
            (full, wmiVds: string, tail: string) => {
                const upFull = full.toUpperCase();
                const upWmi = wmiVds.toUpperCase();
                const upTail = tail.toUpperCase();
                const hasLetters = /[A-HJ-NPR-Z]/.test(upFull);
                const hasValidSerialTail = /\d{3,}$/.test(upTail) && (/\d/.test(upWmi) || /\d{4,}$/.test(upTail));
                if (hasLetters && hasValidSerialTail) {
                    cats.add('VIN_SERIAL_TAIL_REDACTED');
                    return `${upWmi}-XXXXXXXXX`;
                }
                return full;
            }
        );

        // 9. Números de serie individuales explícitos (S/N:/S/N#, N° de serie, Serial No., Chasis N°, N° interno).
        // Requiere separador explícito `[:#]` para `S/N` / `SN` para no destruir domicilios legales ("Camino S/N 1234", "Lote S/N Km 5"),
        // y preserva la etiqueta contextual para no romper evidencia legal o técnica.
        const serialRuleRegex =
            /(\b(?:(?:s\/n[°º]?|sn)\s*[:#]|(?:n[°º.]?\s*(?:de\s+)?serie|n[uú]mero\s+de\s+serie|serial(?:\s+(?:no\.?|number|#))?|chasis\s*(?:n[°º.]?|#|:)|n[°º.]?\s*interno|c[oó]d(?:igo)?\.?\s+interno)\s*[:#-]?\s*))\s*(?!\[|[A-HJ-NPR-Z0-9]{8}-XXXXXXXXX\b)(?=[A-Z0-9/-]*\d)[A-Z0-9][A-Z0-9/-]{2,23}\b/gi;
        if (serialRuleRegex.test(s)) {
            cats.add('SERIAL_INDIVIDUAL_REDACTED');
            serialRuleRegex.lastIndex = 0;
            s = s.replace(serialRuleRegex, (_, label: string) => {
                const prefix = label.endsWith(' ') ? label : `${label} `;
                return `${prefix}[SERIE_UNIDAD_RESERVADA]`;
            });
        }

        return {
            scrubbed: s.trim(),
            redactedCategories: Array.from(cats),
        };
    }

    /**
     * Sanitizador determinista especializado para lectura óptica efímera de placas de fabricante / VIN / PIN
     * durante el registro inicial de Catálogo (Ley N° 21.719):
     * - Conserva intactos los dígitos estructurales WMI+VDS (posiciones 1 a 8 de VIN ISO 3779) que identifican
     *   fabricante, modelo, configuración de ejes, cabina y motor.
     * - Purga determinísticamente la cola secuencial de serie individual (posiciones 9 a 17 -> "-XXXXXXXXX"),
     *   números de serie individuales (S/N, PIN, Chasis), patentes vehiculares (PPU) y RUT/correos/teléfonos.
     */
    public static scrubIdentificationPlateAndVinText(rawText: string): {
        scrubbed: string;
        extractedStructuralWmiVds: string | null;
        redactedCategories: string[];
    } {
        const base = this.scrubDeterministicPii(rawText || '');
        let s = base.scrubbed;
        const cats = new Set<string>(base.redactedCategories);

        // Extraer el prefijo estructural WMI+VDS si scrubDeterministicPii truncó un VIN/PIN de 17 caracteres
        const vinMatch = s.match(/\b([A-HJ-NPR-Z0-9]{8})-XXXXXXXXX\b/);
        const extractedStructuralWmiVds: string | null = vinMatch ? vinMatch[1].toUpperCase() : null;

        // En texto crudo de placa de identificación, purgar también patentes chilenas separadas por espacio (ABCD 12)
        if (
            /\b(?!(?:SDLG|GVWR|GCWR|BLDC|PRCD|BSPT|LVDT|SPDT|DPDT|SPST|NPTF)\b)[BCDFGHJKLPRSTVWXYZ]{4}\s\d{2}\b/.test(
                s
            )
        ) {
            cats.add('PATENTE_INTERNA');
            s = s.replace(
                /\b(?!(?:SDLG|GVWR|GCWR|BLDC|PRCD|BSPT|LVDT|SPDT|DPDT|SPST|NPTF)\b)[BCDFGHJKLPRSTVWXYZ]{4}\s\d{2}\b/g,
                '[PATENTE_RESERVADA]'
            );
        }

        return {
            scrubbed: s.replace(/\s+/g, ' ').trim(),
            extractedStructuralWmiVds,
            redactedCategories: Array.from(cats),
        };
    }

    /**
     * Evalúa y separa conocimiento técnico universal OEM de datos operativos privados del cliente
     */
    public static async evaluateTextContribution(params: {
        makeModel: string;
        rawContribution: string;
        tenantId: string;
    }): Promise<AirlockEvaluationResult> {
        const { scrubbed, redactedCategories } = this.scrubDeterministicPii(params.rawContribution);
        if (!scrubbed) {
            return {
                originalRedactedPreview: '',
                containsUniversalOem: false,
                sanitizedUniversalMarkdown: '',
                containsTenantPrivate: false,
                tenantPrivateNotes: '',
                detectedSensitiveCategories: redactedCategories,
            };
        }

        try {
            const prompt = `Actúa como Oficial de Seguridad de Datos Industriales (ISO 27001) y Curador Técnico OEM para el activo "${params.makeModel}".
Analiza el siguiente aporte ingresado por un usuario de una empresa minera y sepáralo estrictamente en DOS compartimentos:

TEXTO PRE-FILTRADO:
"""
${scrubbed}
"""

REGLAS ESTRICTAS DE SEPARACIÓN ZERO-TRUST:
1. "sanitized_universal_markdown": SOLO incluye datos técnicos, mecánicos, hidráulicos, eléctricos, torques, capacidades de fluidos, códigos de falla OEM, pasos de operación segura o puntos de inspección que apliquen UNIVERSALMENTE a cualquier unidad del modelo "${params.makeModel}", redactados de forma impersonal, técnica y libre de cualquier nombre de empresa, faena, persona, contratista, canal radial, velocidad interna de camino minero o código interno de flota (ej. eliminar "Camión 14 de Faena Norte").
2. "tenant_private_notes": Extrae aquí las reglas operativas internas exclusivas del cliente (ej. frecuencias radiales, límites de velocidad propios de la mina, protocolos internos de turno, contactos de supervisión, restricciones locales de rampa o altitud específica de su faena).
3. Elige en "target_pillar_hint" cuál de los 5 pilares corresponde mejor al conocimiento universal: "ficha_tecnica" | "manual_operaciones" | "pauta_mantencion" | "matriz_riesgos" | "checklist_pre_op".

Responde únicamente en JSON válido:
{
  "contains_universal_oem_knowledge": true,
  "sanitized_universal_markdown": "...",
  "target_pillar_hint": "pauta_mantencion",
  "contains_tenant_private_rules": false,
  "tenant_private_notes": "",
  "detected_sensitive_categories": []
}`;

            const { data } = await ResilientAIClient.generateStructured(
                {
                    module: 'opermaq',
                    preferredTier: 'ANCHOR_HA',
                    temperature: 0,
                    tenantId: params.tenantId,
                    prompt,
                },
                AirlockClassificationSchema
            );

            // Segunda pasada determinista por seguridad sobre la salida universal
            const finalUniversal = this.scrubDeterministicPii(data.sanitized_universal_markdown);

            return {
                originalRedactedPreview: scrubbed,
                containsUniversalOem:
                    data.contains_universal_oem_knowledge && finalUniversal.scrubbed.length >= 10,
                sanitizedUniversalMarkdown: finalUniversal.scrubbed,
                targetPillarHint: data.target_pillar_hint,
                containsTenantPrivate:
                    data.contains_tenant_private_rules && data.tenant_private_notes.trim().length > 0,
                tenantPrivateNotes: data.tenant_private_notes.trim(),
                detectedSensitiveCategories: Array.from(
                    new Set([
                        ...redactedCategories,
                        ...(data.detected_sensitive_categories || []),
                        ...finalUniversal.redactedCategories,
                    ])
                ),
            };
        } catch {
            // Fail-Closed ISO 27001: Si el clasificador IA no responde, NADA pasa automáticamente a COMMONS;
            // queda resguardado en privado para revisión humana posterior.
            return {
                originalRedactedPreview: scrubbed,
                containsUniversalOem: false,
                sanitizedUniversalMarkdown: '',
                containsTenantPrivate: true,
                tenantPrivateNotes: scrubbed,
                detectedSensitiveCategories: [...redactedCategories, 'AI_CLASSIFIER_OFFLINE_HELD_PRIVATE'],
            };
        }
    }

    /**
     * Purga EXIF/GPS y aplica desenfoque gaussiano (`box_2d` 0..1000) sobre rostros, patentes,
     * credenciales o logotipos de empresas clientes antes de promover una foto a `GLOBAL_OEM`.
     * Fail-Closed Ley N° 21.719 / ISO 27001: ante falla de detección visual o excepción,
     * NUNCA devuelve el buffer sin desenfocar como apto para `GLOBAL_OEM`; lanza error controlado
     * (`code: 'AIRLOCK_OPTICAL_INSPECTION_FAILED'`, `safeForGlobalOem: false`).
     */
    public static async sanitizeImageForCommons(
        imageBuffer: Buffer,
        tenantId?: string
    ): Promise<{ cleanBuffer: Buffer; blurredRegionsCount: number; safeForGlobalOem: boolean }> {
        const digested = await MediaDigestorServer.digestImage(imageBuffer, 'IMAGE_TECHNICAL_HD');
        let workingBuf = digested.buffer;
        const width = digested.width || 1024;
        const height = digested.height || 1024;

        try {
            const { data } = await ResilientAIClient.generateStructured(
                {
                    module: 'core',
                    preferredTier: 'ANCHOR_HA',
                    temperature: 0,
                    tenantId,
                    dataClassification: tenantId ? 'TENANT_PRIVATE' : 'GLOBAL_OEM',
                    bypassCache: Boolean(tenantId),
                    media: [
                        {
                            mimeType: 'image/webp',
                            dataBase64: workingBuf.toString('base64'),
                        },
                    ],
                    prompt: `Inspect this industrial equipment image for privacy/confidentiality leaks before publishing to a shared technical catalog.
Detect ONLY:
- Human faces ("FACE")
- Vehicle license plates or internal fleet door numbers ("LICENSE_PLATE")
- Non-OEM mining company / contractor logos on doors ("CLIENT_LOGO")
- Worker ID badges or personal documents ("ID_BADGE", "DOCUMENT_PII")
Do NOT flag OEM manufacturer badges (like CAT, Komatsu, Makita) or ISO safety decals.
Return normalized bounding boxes [ymin, xmin, ymax, xmax] in 0..1000 scale as JSON:
{"sensitive_regions": [{"label": "LICENSE_PLATE", "box_2d": [ymin, xmin, ymax, xmax]}]}`,
                },
                SensitiveVisualBoxesSchema
            );

            const regions = data.sensitive_regions || [];
            if (regions.length > 0) {
                const composites: sharp.OverlayOptions[] = [];
                for (const reg of regions.slice(0, 12)) {
                    const [ymin, xmin, ymax, xmax] = reg.box_2d;
                    const left = Math.max(0, Math.floor((xmin / 1000) * width));
                    const top = Math.max(0, Math.floor((ymin / 1000) * height));
                    const regW = Math.min(width - left, Math.ceil(((xmax - xmin) / 1000) * width));
                    const regH = Math.min(height - top, Math.ceil(((ymax - ymin) / 1000) * height));
                    if (regW < 6 || regH < 6) continue;

                    const patch = await sharp(workingBuf)
                        .extract({ left, top, width: regW, height: regH })
                        .blur(22)
                        .toBuffer();
                    composites.push({ input: patch, left, top });
                }

                if (composites.length > 0) {
                    workingBuf = await sharp(workingBuf)
                        .composite(composites)
                        .webp({ quality: 85 })
                        .toBuffer();
                    return {
                        cleanBuffer: workingBuf,
                        blurredRegionsCount: composites.length,
                        safeForGlobalOem: true,
                    };
                }
            }

            return { cleanBuffer: workingBuf, blurredRegionsCount: 0, safeForGlobalOem: true };
        } catch (err) {
            const failClosedError = new Error(
                'AIRLOCK_OPTICAL_INSPECTION_FAILED: No se pudo verificar visualmente la ausencia de rostros, patentes o logos corporativos; promoción a GLOBAL_OEM bloqueada (fail-closed Ley N° 21.719).'
            ) as Error & { code: string; statusCode: number; safeForGlobalOem: boolean; cause?: unknown };
            failClosedError.code = 'AIRLOCK_OPTICAL_INSPECTION_FAILED';
            failClosedError.statusCode = 503;
            failClosedError.safeForGlobalOem = false;
            failClosedError.cause = err;
            throw failClosedError;
        }
    }

    /**
     * Registra un aporte de terreno en `commons_airlock_queue` tras pasar la esclusa Zero-Trust
     */
    public static async submitContributionThroughAirlock(params: {
        globalAssetId: string;
        makeModel: string;
        tenantId: string;
        actorUid: string;
        actorEmail: string;
        rawText: string;
        imageBuffer?: Buffer;
        originalImageName?: string;
    }): Promise<{
        queueId: string | null;
        evaluation: AirlockEvaluationResult;
        sanitizedImageUrl?: string;
    }> {
        const evaluation = await this.evaluateTextContribution({
            makeModel: params.makeModel,
            rawContribution: params.rawText,
            tenantId: params.tenantId,
        });

        let sanitizedImageUrl: string | undefined;
        if (params.imageBuffer && evaluation.containsUniversalOem) {
            try {
                const opticalResult = await this.sanitizeImageForCommons(
                    params.imageBuffer,
                    params.tenantId
                );
                if (opticalResult.safeForGlobalOem) {
                    const { descriptor } = await CasStorageService.digestAndStore(
                        opticalResult.cleanBuffer,
                        'image/webp',
                        'IMAGE_TECHNICAL_HD',
                        {
                            scope: 'GLOBAL_OEM',
                            actorUid: params.actorUid,
                            originalFilename: params.originalImageName || 'commons_contribution.webp',
                        }
                    );
                    sanitizedImageUrl = descriptor.downloadUrl;
                } else {
                    evaluation.detectedSensitiveCategories = Array.from(
                        new Set([
                            ...evaluation.detectedSensitiveCategories,
                            'OPTICAL_AIRLOCK_OFFLINE_IMAGE_BLOCKED',
                        ])
                    );
                }
            } catch {
                // Fail-closed: si falla la esclusa óptica, la imagen JAMÁS se promueve a GLOBAL_OEM
                evaluation.detectedSensitiveCategories = Array.from(
                    new Set([
                        ...evaluation.detectedSensitiveCategories,
                        'OPTICAL_AIRLOCK_OFFLINE_IMAGE_BLOCKED',
                    ])
                );
            }
        }

        let queueId: string | null = null;
        if (evaluation.containsUniversalOem) {
            const docRef = await db.collection('commons_airlock_queue').add({
                global_asset_id: params.globalAssetId,
                make_model: params.makeModel,
                tenantId: params.tenantId,
                tenant_id: params.tenantId,
                authorUid: params.actorUid,
                sanitized_universal_markdown: evaluation.sanitizedUniversalMarkdown,
                target_pillar_hint: evaluation.targetPillarHint || 'pauta_mantencion',
                sanitized_image_url: sanitizedImageUrl || null,
                detected_sensitive_categories: evaluation.detectedSensitiveCategories,
                status: 'PENDING_CURATION',
                createdAt: new Date().toISOString(),
            });
            queueId = docRef.id;
        }

        await AuditLedger.record({
            tenantId: params.tenantId,
            actorUid: params.actorUid,
            actorEmail: params.actorEmail,
            action: 'COMMONS_AIRLOCK_EVALUATED',
            module: 'opermaq',
            targetEntity: params.globalAssetId,
            details: {
                queueId,
                containsUniversalOem: evaluation.containsUniversalOem,
                containsTenantPrivate: evaluation.containsTenantPrivate,
                redactedCategories: evaluation.detectedSensitiveCategories,
            },
        }).catch(() => {});

        return {
            queueId,
            evaluation,
            sanitizedImageUrl,
        };
    }
}
