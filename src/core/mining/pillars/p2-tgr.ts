import {
    computeEffectiveLegalExpiryDate,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
} from '../../../contracts/mining-projects.contracts';
import { validateTaxId } from '../../../utils/taxIdValidator';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { type InlineMediaPart } from '../../resilient-ai-client';
import { daysInMonth } from '../ChileanLegalDateParser';
import {
    P2TgrOnlyAiSchema,
    type ExtractedLocationHints,
    type LegalDeterministicValidationReport,
    type MiningDocumentExtractionContext,
    type MiningDocumentExtractionResult,
} from './schemas';
import {
    buildFindingFromCrossCheckFlag,
    buildMissingCriticalFinding,
    deduplicatePillarFindings,
} from './registry';
import {
    coerceNumberValue,
    computeLeapAwareYearEndFebDate,
    enrichDeadlinesWithEvidenceRef,
    enrichFactsWithEvidenceRef,
    rehydrateAndSanitizeLocationHints,
    runSegmentedOrSingleStructuredExtraction,
    stripAccentsUpper,
    stripCurrencySymbolsForNumeric,
} from './shared';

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
        const y = Number(iso[1]);
        const m = Number(iso[2]);
        const d = Number(iso[3]);
        if (m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)) {
            return `${iso[1]}-${iso[2]}-${iso[3]}`;
        }
    }
    const cl = clean.match(/\b(\d{2})[/-](\d{2})[/-](20\d{2}|19\d{2})\b/);
    if (cl) {
        const day = Number(cl[1]);
        const month = Number(cl[2]);
        const year = Number(cl[3]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)) {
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
        if (!clean.periodEndDate) clean.periodEndDate = computeLeapAwareYearEndFebDate(yr + 1);
    }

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

    if (!clean.currency && text) {
        const curInline = text.match(/\bMoneda(?:\s+de\s+Pago)?\s*[:.]?\s*([A-Z]{3})\b/i);
        if (curInline?.[1]) {
            clean.currency = curInline[1].toUpperCase();
        } else {
            const curLine = lines.find((l) => /^(CLP|USD|EUR|UF|UTM)$/.test(l));
            if (curLine) clean.currency = curLine;
        }
    }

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

    if (
        clean.paymentDate &&
        clean.dueDate &&
        /^\d{4}-\d{2}-\d{2}$/.test(String(clean.paymentDate)) &&
        /^\d{4}-\d{2}-\d{2}$/.test(String(clean.dueDate)) &&
        String(clean.paymentDate) > String(clean.dueDate)
    ) {
        clean.latePaymentWithSurcharge = true;
    }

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

    const folioRaw =
        codeMap['0007'] ||
        text.match(/\b0007\b[\s|]*(?:Orden\s+o\s+folio)?\s*[:.]?\s*(\d{1,3}(?:\.\d{3})+|\d{5,12})/i)?.[1];
    if (folioRaw) {
        const folioClean = cleanTgrFolioString(folioRaw);
        if (folioClean) clean.folioNumber = folioClean;
    } else if (typeof clean.folioNumber === 'string') {
        clean.folioNumber = cleanTgrFolioString(clean.folioNumber) || clean.folioNumber.trim();
    }

    const communeRaw = codeMap['0018'] || codeMap['0008'];
    if (communeRaw && !clean.commune) {
        clean.commune = communeRaw.slice(0, 100);
    }

    if (codeMap['0009'] && !clean.concessionName) {
        clean.concessionName = codeMap['0009'].slice(0, 180);
    }

    if (codeMap['0012']) {
        const regCode = codeMap['0012'].match(/\b(\d{3,6})\b/)?.[1] || codeMap['0012'].slice(0, 24);
        if (regCode) clean.regProvComunaCode = regCode;
    }

    const rol0013Raw =
        codeMap['0013'] ||
        text.match(/(?:0013\s+ROL\s+NACIONAL|ROL\s+NACIONAL\s+0013|0013)\s*[:.]?\s*(?:\r?\n\s*)?([0-9][0-9.-]{5,20}[0-9Kk]?)/i)?.[1];
    if (rol0013Raw) {
        const rolToken =
            rol0013Raw.match(/\b([0-9]{6,14}(?:-[0-9Kk])?|[0-9]{1,5}-[0-9]{3,8}-[0-9Kk])\b/)?.[1] ||
            rol0013Raw.trim();
        if (rolToken) {
            clean.rolNacionalMinero = rolToken.toUpperCase().slice(0, 64);
        }
    }

    if (codeMap['0014']) {
        const d = parseTgrDateValue(codeMap['0014']);
        if (d) clean.periodStartDate = d;
    }

    if (codeMap['0114']) {
        const d = parseTgrDateValue(codeMap['0114']);
        if (d) clean.periodEndDate = d;
    }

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
                if (!clean.periodEndDate) clean.periodEndDate = computeLeapAwareYearEndFebDate(dueYear + 1);
            }
        }
    }

    if (codeMap['0016']) {
        const n = coerceNumberValue(codeMap['0016'], { integer: true, positive: true, max: 10_000 });
        if (n !== undefined) clean.cantidadPertenencias = n;
    }

    if (codeMap['0017']) {
        const n = coerceNumberValue(codeMap['0017'], { nonnegative: true });
        if (n !== undefined) clean.surfaceHa = n;
    }

    if (codeMap['0019']) {
        clean.ubicacionPertenencia = codeMap['0019'].slice(0, 240);
    }

    if (codeMap['0028']) {
        const val28 = stripAccentsUpper(codeMap['0028']);
        if (val28 === 'D' || val28.startsWith('D ') || val28.includes('DESCUBR')) {
            clean.registroTipo = 'DESCUBRIMIENTOS';
        } else if (val28 === 'P' || val28.startsWith('P ') || val28.includes('PROPIED')) {
            clean.registroTipo = 'PROPIEDAD';
        }
    }

    if (codeMap['0029']) {
        const fojasVal = codeMap['0029'].match(/\b([0-9A-Za-z.-]{1,32})\b/)?.[1] || codeMap['0029'];
        if (fojasVal) clean.fojas = fojasVal.slice(0, 32);
    }

    if (codeMap['0031']) {
        const numVal = codeMap['0031'].match(/\b([0-9A-Za-z.-]{1,32})\b/)?.[1] || codeMap['0031'];
        if (numVal) clean.numero = numVal.slice(0, 32);
    }

    if (codeMap['0032']) {
        const anioNum = coerceNumberValue(codeMap['0032'], { integer: true, min: 1900, max: 2100 });
        if (anioNum !== undefined) clean.anio = anioNum;
    }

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

    if (codeMap['0075']) {
        const n = coerceNumberValue(stripCurrencySymbolsForNumeric(codeMap['0075']), {
            nonnegative: true,
            max: 1_000_000,
        });
        if (n !== undefined) clean.valorUtm = n;
    }

    if (codeMap['0077']) {
        const n = coerceNumberValue(stripCurrencySymbolsForNumeric(codeMap['0077']), {
            nonnegative: true,
            max: 10_000_000,
        });
        if (n !== undefined) clean.valorUtmMesPago = n;
    }

    if (codeMap['0118']) {
        clean.conservadorComuna = codeMap['0118'].slice(0, 120);
    }

    const fechaPagoMatch = text.match(
        /\bFecha\s+(?:de\s+)?pago\s*[:.]?\s*(?:\r?\n\s*)?(\d{2}[/-]\d{2}[/-]20\d{2}|20\d{2}-\d{2}-\d{2})\b/i
    );
    if (fechaPagoMatch?.[1]) {
        const parsed = parseTgrDateValue(fechaPagoMatch[1]);
        if (parsed) clean.paymentDate = parsed;
    }

    const txMatch = text.match(
        /\bIdent(?:ificador|\.)?\s*(?:de\s+)?transacci[oó]n\s*[:.]?\s*(?:\r?\n\s*)?([A-Z0-9-]{6,40})\b/i
    );
    if (txMatch?.[1]) {
        clean.transactionId = txMatch[1].trim().slice(0, 80);
    }

    const totalMatch = text.match(
        /\b(?:Total\s+pagado|Total\s+a\s+Pagar)(?:\s*\(?(?:C[oó]d\.?\s*)?94\)?)?\s*[:.]?\s*(?:\$\s*|CLP\s*)?(\d{1,3}(?:\.\d{3})+|\d+)\b/i
    );
    if (totalMatch?.[1]) {
        const n = coerceNumberValue(totalMatch[1], { nonnegative: true, max: 100_000_000_000 });
        if (n !== undefined) clean.totalPagadoClp = n;
    }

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

    const certMatch = text.match(/\bN(?:ro|°|º)?\.?\s*certificado\s*[:.]?\s*(?:\r?\n\s*)?([A-Z0-9-]{6,64})\b/i);
    if (certMatch?.[1]) {
        clean.certificateNumber = certMatch[1].trim().slice(0, 64);
    }

    return clean;
}

/**
 * Enriquece y normaliza determinísticamente datos TGR Formulario 40 sobre texto nativo u OCR re-hidratado:
 * - Diferencia `CERTIFICADO_PAGO` vs `COMPROBANTE_TRANSACCION` vía `detectTgrDocumentSubtype`.
 * - En `COMPROBANTE_TRANSACCION`: `Rut - Rol` mapea ÚNICAMENTE a `ownerTaxId` (NUNCA `rolNacionalMinero`);
 *   rescata folio, vencimiento, fecha pago, total pagado, banco, transactionId, moneda y recargo por mora,
 *   omitiendo `reducedBenefit: false` inventado.
 * - En `CERTIFICADO_PAGO`: parsea la matriz oficial TGR (`0003`..`0118`, `0013` Rol Nacional con prioridad
 *   absoluta, `93` Sanción Art. 149, `94` Total pagado, `Nro. certificado`, `Fecha pago`, `Ident. transacción`).
 * - Aplica años bisiestos reales (29 de febrero) vía `daysInMonth`.
 */
function normalizeTgrSlotHint(raw?: string | null): TgrDocSubtype | undefined {
    const up = stripAccentsUpper(raw);
    if (!up) return undefined;
    if (up === 'CERTIFICADO_PAGO' || up === 'P2_TGR_CERT' || up.includes('CERTIFICADO')) {
        return 'CERTIFICADO_PAGO';
    }
    if (
        up === 'COMPROBANTE_TRANSACCION' ||
        up === 'P2_TGR_RECEIPT' ||
        up.includes('COMPROBANTE') ||
        up.includes('RECEIPT') ||
        up.includes('TRANSACCION')
    ) {
        return 'COMPROBANTE_TRANSACCION';
    }
    return undefined;
}

/**
 * Prueba documental inequívoca (alta confianza, sin heurísticas ambiguas) para
 * decidir si se justifica contradecir un `slotHint` explícito.
 */
function detectUnequivocalTgrSubtype(rawText: string): TgrDocSubtype | undefined {
    const upper = stripAccentsUpper(rawText);
    if (!upper) return undefined;

    const hasCertTitle = /CERTIFICADO\s+DE\s+PAGO/.test(upper);
    const hasRolNacional0013 =
        /ROL\s+NACIONAL/.test(upper) && /(?:^|[\s|;:])0013(?=$|[\s|;:])/.test(upper);
    const hasNroCertificado = /\bN(?:RO|°|º)?\.?\s*CERTIFICADO\b/.test(upper);
    const matrixCodes =
        upper.match(/(?:^|[\s|;:])(0009|0016|0017|0029|0118)(?=$|[\s|;:])/g) || [];

    const hasCompTitle = /COMPROBANTE\s+DE\s+TRANSACCION/.test(upper);
    const hasBankAndTxId =
        /INSTITUCION\s+RECAUDADORA/.test(upper) &&
        /IDENTIFICADOR\s+DE\s+TRANSACCION/.test(upper);

    if (hasCertTitle || hasRolNacional0013 || hasNroCertificado || matrixCodes.length >= 2) {
        return 'CERTIFICADO_PAGO';
    }
    if (hasCompTitle || (hasBankAndTxId && !hasRolNacional0013 && !hasCertTitle)) {
        return 'COMPROBANTE_TRANSACCION';
    }
    return undefined;
}

export function enrichTgrPatentFromRawText(
    tgrPatent: Record<string, any> | undefined,
    rawText: string,
    _isForm40Hint: boolean = true,
    extraFields: Array<{
        fieldPath?: string;
        label?: string;
        value?: string;
        verbatimExcerpt?: string;
    }> = [],
    slotHint?: string | null
): Record<string, any> {
    const clean: Record<string, any> = tgrPatent ? { ...tgrPatent } : {};
    const text = String(rawText || '');
    const combinedEvidenceText = [
        text,
        ...extraFields.flatMap((f) => [f.label || '', f.value || '', f.verbatimExcerpt || '']),
    ].join('\n');

    const normalizedSlotHint = normalizeTgrSlotHint(slotHint);
    const unequivocalSubtype =
        detectUnequivocalTgrSubtype(text) ?? detectUnequivocalTgrSubtype(combinedEvidenceText);
    const detectedSubtype =
        detectTgrDocumentSubtype(text) ?? detectTgrDocumentSubtype(combinedEvidenceText);

    // Respetar `slotHint` explícito salvo prueba documental inequívoca en contrario
    const inferredSubtype: TgrDocSubtype | undefined = normalizedSlotHint
        ? unequivocalSubtype || normalizedSlotHint
        : detectedSubtype ||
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

export async function runP2TgrDualExtractor(params: {
    pdfBuffer: Buffer;
    pages: ExtractedPdfPageText[];
    singlePassMedia: InlineMediaPart[];
    rawNativeCombined: string;
    tokenizer: EphemeralLegalTokenizer;
    ctx: MiningDocumentExtractionContext;
    classification: { confidence: number; engineUsed: string };
    casMetadata: MiningDocumentExtractionResult['casMetadata'];
    pageStats: MiningDocumentExtractionResult['pageStats'];
}): Promise<MiningDocumentExtractionResult> {
    const {
        pdfBuffer,
        pages,
        singlePassMedia,
        rawNativeCombined,
        tokenizer,
        ctx,
        classification,
        casMetadata,
        pageStats,
    } = params;

    const slotHintNormalized = normalizeTgrSlotHint(ctx.slotHint);

    const { data: rawLegalData } = await runSegmentedOrSingleStructuredExtraction({
        tenantId: ctx.tenantId,
        pages,
        pdfBuffer,
        tokenizer,
        singlePassMedia,
        singlePassRawNativeText: rawNativeCombined,
        zodSchema: P2TgrOnlyAiSchema,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                'Actúa como Especialista Tributario y Legal Minero en Chile (Tesorería General de la República TGR, Formulario 40 de Patente Minera, Código de Minería Art. 142-149). Pilar P2: PATENTE_TGR.',
                ...(slotHintNormalized
                    ? [
                          `CONTEXTO DE SLOT EXPLÍCITO: El usuario cargó este archivo en el canal "${slotHintNormalized}". Respeta ese subtipo en documentSubtype salvo prueba documental inequívoca en contrario (título literal "CERTIFICADO DE PAGO" / código "0013 ROL NACIONAL" vs título literal "COMPROBANTE DE TRANSACCION").`,
                      ]
                    : []),
                'REGLAS ESTRICTAS DE AISLAMIENTO P2:',
                '1. TOLERANCIA CERO A ALUCINACIONES: extrae únicamente datos literalmente presentes en el documento TGR Formulario 40.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                '3. Si el documento es escaneado o imagen, incluye en `ocrTranscript` la transcripción textual literal de los rótulos/códigos TGR visibles para validación determinista.',
                '4. Cada dato en `proposedFields[]` y `additionalFacts[]` debe indicar `sourcePage` (1-based), `verbatimExcerpt` y `confidence` (0..1).',
                '5. Clasifica `documentSubtype` dentro de `structuredProposal.tgrPatent`:',
                '   - `"CERTIFICADO_PAGO"` si es Certificado de Pago oficial TGR (matriz de códigos `0003`..`0118`, `0013 ROL NACIONAL`, `Nro. certificado`).',
                '   - `"COMPROBANTE_TRANSACCION"` si es Comprobante de Transacción bancaria TGR (`Rut - Rol`, `Institución Recaudadora`, `Identificador de Transacción`, `Formulario 40` sin `0013 ROL NACIONAL`).',
                '6. REGLA CRÍTICA DE DIFERENCIACIÓN (`Rut - Rol` ≠ `Rol Nacional Minero`):',
                '   - En `CERTIFICADO_PAGO`: el código `0013` (`ROL NACIONAL`) ES `rolNacionalMinero`, y el código `0003` (`N de Rut`) ES `ownerTaxId`. Extrae además `certificateNumber`, `payerName`, `ownerName`, `folioNumber` (`0007`), `commune` (`0018`/`0008`), `concessionName` (`0009`), `regProvComunaCode` (`0012`), `periodStartDate` (`0014`), `dueDate` (`0015`), `cantidadPertenencias` (`0016`), `surfaceHa` (`0017`), `ubicacionPertenencia` (`0019`), `registroTipo` (`0028`), `fojas` (`0029`), `numero` (`0031`), `anio` (`0032`), `tasaAnual` (`0070`), `valorUtm` (`0075`), `valorUtmMesPago` (`0077`), `periodEndDate` (`0114`), `conservadorComuna` (`0118`), `paymentDate`, `transactionId`, `totalPagadoClp` (`94`) y `sancionArt149Clp` (`93`).',
                '   - En `COMPROBANTE_TRANSACCION`: `Rut - Rol` ES el RUT del contribuyente en `ownerTaxId` — JAMÁS en `rolNacionalMinero`. Extrae `folioNumber`, `dueDate`, `paymentDate`, `totalPagadoClp`, `bankInstitution`, `transactionId`, `currency`, `latestPaidYear`, `paidYears`, `periodStartDate` y `periodEndDate` (considerando 29-feb en años bisiestos).',
                '7. PROHIBIDO inventar o emitir `structuredProposal.tenure`, `thirdPartyContract`, `sernageomin` o `enamiPadron` en modo PATENTE_TGR.',
                '8. Captura en `additionalFacts[]` detalles tributarios relevantes y en `extractedDeadlines[]` cualquier vencimiento explícito en formato ISO `YYYY-MM-DD`.',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana.'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"summaryTitle":"...","executiveSummary":"","ocrTranscript":"","proposedFields":[{"fieldPath":"tgrPatent.documentSubtype","section":"PATENTE MINERA TGR","label":"Tipo Documento TGR","value":"CERTIFICADO_PAGO","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"additionalFacts":[],"extractedDeadlines":[],"locationHints":{},"structuredProposal":{"tgrPatent":{"documentSubtype":"CERTIFICADO_PAGO","certificateNumber":"...","payerName":"...","ownerName":"...","ownerTaxId":"...","rolNacionalMinero":"...","concessionName":"...","cantidadPertenencias":14,"surfaceHa":52,"ubicacionPertenencia":"...","commune":"...","regProvComunaCode":"...","registroTipo":"PROPIEDAD","fojas":"...","numero":"...","anio":2013,"conservadorComuna":"...","folioNumber":"...","dueDate":"YYYY-MM-DD","periodStartDate":"YYYY-MM-DD","periodEndDate":"YYYY-MM-DD","paymentDate":"YYYY-MM-DD","latestPaidYear":2025,"paidYears":[2025],"tasaAnual":"UTM/10","valorUtm":5.2,"valorUtmMesPago":68785,"totalPagadoClp":357682,"sancionArt149Clp":0,"transactionId":"..."}}}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawLegalData);

    // Rescatar texto OCR desde el payload rehidratado cuando el PDF sea escaneado
    const ocrRescuedText = [
        rawNativeCombined,
        hydrated.ocrTranscript || '',
        hydrated.executiveSummary || '',
        ...(hydrated.proposedFields || []).map((f) => `${f.label}: ${f.value}\n${f.verbatimExcerpt}`),
        ...(hydrated.additionalFacts || []).map((f) => `${f.label}: ${f.value}\n${f.verbatimExcerpt}`),
    ]
        .filter(Boolean)
        .join('\n');

    const enrichedPatent = enrichTgrPatentFromRawText(
        hydrated.structuredProposal?.tgrPatent,
        ocrRescuedText,
        true,
        [...(hydrated.proposedFields || []), ...(hydrated.additionalFacts || [])],
        ctx.slotHint
    );

    const structuredProposal: MiningDocumentExtractionResult['structuredProposal'] =
        Object.keys(enrichedPatent).length > 0 ? { tgrPatent: enrichedPatent } : {};

    const tgrProp = structuredProposal.tgrPatent;
    const taxIdChecks: LegalDeterministicValidationReport['taxIdChecks'] = [];
    if (tgrProp?.ownerTaxId?.trim()) {
        const res = validateTaxId(tgrProp.ownerTaxId, 'CL');
        taxIdChecks.push({
            field: 'tgrPatent.ownerTaxId',
            value: tgrProp.ownerTaxId,
            valid: res.valid,
            normalized: res.normalized,
        });
    }

    const crossCheckFlags: DynamicCrossCheckFlag[] = [];
    for (const chk of taxIdChecks) {
        if (!chk.valid) {
            crossCheckFlags.push({
                flagCode: 'INVALID_CHILEAN_RUT_MOD11',
                severity: 'ATTENTION',
                message: `RUT detectado en ${chk.field} (${chk.value}) no supera validación Módulo-11; requiere verificación manual.`,
            });
        }
    }

    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
        ctx.project?.sernageomin?.expiryDate ?? null,
        null
    );

    const additionalFacts: DynamicContractFact[] = enrichFactsWithEvidenceRef(
        hydrated.additionalFacts || [],
        'tgr_fact'
    );
    const extractedDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'tgr_dl'
    );

    const rehydratedHints = rehydrateAndSanitizeLocationHints(
        hydrated.locationHints,
        tgrProp?.region || tgrProp?.conservadorComuna
    );
    const locationHints: ExtractedLocationHints | undefined =
        rehydratedHints ||
        (tgrProp?.commune || tgrProp?.region
            ? {
                  ...(tgrProp?.commune ? { commune: tgrProp.commune } : {}),
                  ...(tgrProp?.region ? { region: tgrProp.region } : {}),
              }
            : undefined);

    const rawFindings = crossCheckFlags.map((flag) =>
        buildFindingFromCrossCheckFlag({
            pillarId: 'P2_TGR',
            flag,
            defaultRemediationTab: 'PATENTE',
            casSha256: casMetadata.casSha256,
        })
    );
    const isReceiptSubtype = tgrProp?.documentSubtype === 'COMPROBANTE_TRANSACCION';
    if (!isReceiptSubtype) {
        if (!tgrProp?.rolNacionalMinero) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P2_TGR',
                    ruleCode: 'ROL_NACIONAL_MINERO_MISSING',
                    field: 'tgrPatent.rolNacionalMinero',
                    title: 'Certificado TGR sin ROL Nacional Minero (código 0013).',
                    remediationTab: 'PATENTE',
                    severity: 'CRITICAL',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
        if (!tgrProp?.folioNumber) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P2_TGR',
                    ruleCode: 'TGR_FOLIO_MISSING',
                    field: 'tgrPatent.folioNumber',
                    title: 'Certificado TGR sin número de folio (código 0007).',
                    remediationTab: 'PATENTE',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
        if (!Array.isArray(tgrProp?.paidYears) || tgrProp.paidYears.length === 0) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P2_TGR',
                    ruleCode: 'TGR_PAID_YEARS_MISSING',
                    field: 'tgrPatent.paidYears',
                    title: 'Certificado TGR sin período tributario acreditado.',
                    remediationTab: 'PATENTE',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
    } else {
        if (!tgrProp?.folioNumber) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P2_TGR',
                    ruleCode: 'TGR_RECEIPT_FOLIO_MISSING',
                    field: 'tgrPatent.folioNumber',
                    title: 'Comprobante TGR sin número de folio.',
                    remediationTab: 'PATENTE',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
        if (!tgrProp?.paymentDate) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P2_TGR',
                    ruleCode: 'TGR_RECEIPT_PAYMENT_DATE_MISSING',
                    field: 'tgrPatent.paymentDate',
                    title: 'Comprobante TGR sin fecha de pago.',
                    remediationTab: 'PATENTE',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
    }
    if (tgrProp?.latePaymentWithSurcharge || (typeof tgrProp?.sancionArt149Clp === 'number' && tgrProp.sancionArt149Clp > 0)) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P2_TGR',
                ruleCode: 'TGR_LATE_PAYMENT_SURCHARGE',
                field: 'tgrPatent.sancionArt149Clp',
                title: 'Patente TGR pagada fuera de plazo con sanción o recargo Art. 149.',
                remediationTab: 'PATENTE',
                severity: 'ATTENTION',
                kind: 'WARNING',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    const findings = deduplicatePillarFindings(rawFindings);

    return {
        mode: 'LEGAL_REGULATORY_KYC',
        documentCategory: 'PATENTE_TGR',
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle:
            hydrated.summaryTitle ||
            `PATENTE_TGR (${ctx.originalFilename || casMetadata.casSha256.slice(0, 12)})`,
        executiveSummary: hydrated.executiveSummary || undefined,
        proposedFields: hydrated.proposedFields,
        additionalFacts,
        locationHints,
        structuredProposal,
        deterministicValidations: {
            tenureFlags: [],
            crossCheckFlags,
            effectiveLegalExpiryDate,
            taxIdChecks,
        },
        extractedDeadlines,
        crossCheckFlags,
        findings,
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
}
