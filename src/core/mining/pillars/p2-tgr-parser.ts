import { validateTaxId } from '../../../utils/taxIdValidator';
import { daysInMonth } from '../ChileanLegalDateParser';
import {
    coerceNumberValue,
    computeLeapAwareYearEndFebDate,
    stripAccentsUpper,
    stripCurrencySymbolsForNumeric,
} from './coercers';

export type TgrDocSubtype = 'CERTIFICADO_PAGO' | 'COMPROBANTE_TRANSACCION';

/**
 * Elimina menciones de pie de página, llamados a la acción ("obtenga su Certificado de Pago")
 * o frases negativas ("no es un Certificado de Pago") para evitar falsos positivos sobre
 * `COMPROBANTE_TRANSACCION`.
 */
function stripNonTitleCertMentions(upper: string): string {
    if (!upper) return '';
    return upper
        .replace(
            /\b(?:NO\s+(?:ES|CONSTITUYE|CORRESPONDE\s+A|EQUIVALE\s+A|REEMPLAZA\s+AL?)|SIN|DISTINTO\s+(?:A|DE|AL))\s+(?:UN\s+|EL\s+)?CERTIFICADO\s+DE\s+PAGO\b/g,
            ' '
        )
        .replace(
            /\bESTE\s+(?:DOCUMENTO|COMPROBANTE)\s+NO\s+[^.\n]{0,90}CERTIFICADO\s+DE\s+PAGO\b/g,
            ' '
        )
        .replace(
            /\b(?:OBTENG[AE]|OBTENER|DESCARG(?:UE|AR)|SOLICIT(?:E|AR)|EMIT(?:A|IR)|CONSULT(?:E|AR)|REQUIR(?:A|IR)|REQUIER[EA]|NECESIT[AE]|VERIFIQ(?:UE|AR)|PUEDE\s+(?:OBTENER|DESCARGAR|SOLICITAR|EMITIR))\s+(?:SU\s+|EL\s+|UN\s+)?CERTIFICADO\s+DE\s+PAGO\b/g,
            ' '
        )
        .replace(
            /\bPARA\s+(?:OBTENER|DESCARGAR|SOLICITAR|EMITIR)\s+(?:SU\s+|EL\s+|UN\s+)?CERTIFICADO\s+DE\s+PAGO\b/g,
            ' '
        )
        .replace(
            /\bCERTIFICADO\s+DE\s+PAGO\s+(?:EN\s+(?:WWW\.|TGR\.CL|TESORERIA)|INGRESE|INGRESANDO|MEDIANTE|A\s+TRAVES)\b/g,
            ' '
        );
}

function collectDistinctCertMatrixCodes(upper: string): Set<string> {
    const matches = upper.match(/(?:^|[\s|;:])(0009|0013|0016|0017|0029|0118)(?=$|[\s|;:])/g) || [];
    const distinct = new Set<string>();
    for (const m of matches) {
        const code = m.replace(/[^0-9]/g, '');
        if (code) distinct.add(code);
    }
    return distinct;
}

/**
 * Detecta determinísticamente si un texto TGR corresponde a:
 * - `CERTIFICADO_PAGO`: Certificado de Pago oficial (Formulario 40 con códigos 0003..0118 / `0013 ROL NACIONAL`).
 * - `COMPROBANTE_TRANSACCION`: Comprobante bancario de transacción TGR (`Rut - Rol`, `Institución Recaudadora`, `Identificador de Transacción`).
 *
 * Evalúa códigos de matriz oficial (`0013`/`0009`/`0017`...) y el título explícito `COMPROBANTE DE TRANSACCION`
 * ANTES que menciones sueltas de "Certificado de pago" (inmunidad ante pies de página o frases negativas).
 */
export function detectTgrDocumentSubtype(rawText: string): TgrDocSubtype | undefined {
    const upper = stripAccentsUpper(rawText);
    if (!upper) return undefined;

    const cleanedForCertTitle = stripNonTitleCertMentions(upper);
    const hasCertTitle = /\bCERTIFICADO\s+DE\s+PAGO\b/.test(cleanedForCertTitle);
    const hasRolNacionalCode =
        /ROL\s+NACIONAL/.test(upper) && /(?:^|[\s|;:])0013(?=$|[\s|;:])/.test(upper);
    const hasNroCertificado = /\bN(?:RO|°|º)?\.?\s*CERTIFICADO\b/.test(upper);
    const distinctMatrixCodes = collectDistinctCertMatrixCodes(upper);
    const hasStrongCertMatrix =
        hasRolNacionalCode || hasNroCertificado || distinctMatrixCodes.size >= 2;

    const hasCompTitle = /COMPROBANTE\s+DE\s+TRANSACCION/.test(upper);
    const hasBankOrTxId =
        /INSTITUCION\s+RECAUDADORA/.test(upper) ||
        /IDENTIFICADOR\s+DE\s+TRANSACCION/.test(upper);
    const hasRutRolForm40 =
        /\bRUT\s*[-–—/]\s*ROL\b/.test(upper) &&
        /\bFORMULARIO\b[\s:.\r\n]*40\b/.test(upper) &&
        !hasRolNacionalCode;

    // 1. Señales estructurales inequívocas de Certificado de Pago (matriz 0013/0009/0017 o Nro. certificado)
    if (hasStrongCertMatrix) {
        return 'CERTIFICADO_PAGO';
    }

    // 2. Título explícito COMPROBANTE DE TRANSACCION prevalece sobre menciones sueltas de "Certificado de pago"
    if (hasCompTitle) {
        return 'COMPROBANTE_TRANSACCION';
    }

    // 3. Señales bancarias/Rut-Rol Form 40 sin título limpio de Certificado
    if ((hasBankOrTxId || hasRutRolForm40) && !hasCertTitle) {
        return 'COMPROBANTE_TRANSACCION';
    }

    // 4. Título limpio de Certificado de Pago (ya depurado de pies y negaciones)
    if (hasCertTitle) {
        return 'CERTIFICADO_PAGO';
    }

    // 5. Fallback por código de matriz aislado sin señales de comprobante bancario
    if (distinctMatrixCodes.size >= 1 && !hasBankOrTxId) {
        return 'CERTIFICADO_PAGO';
    }

    if (hasBankOrTxId || hasRutRolForm40) {
        return 'COMPROBANTE_TRANSACCION';
    }

    return undefined;
}

export function formatChileanRutIfValid(rawRut: string): string {
    const trimmed = String(rawRut || '').trim().toUpperCase();
    if (!trimmed) return '';
    const chk = validateTaxId(trimmed, 'CL');
    return chk.valid ? chk.formatted : trimmed;
}

function compactTaxOrRol(raw?: string | null): string {
    return String(raw || '')
        .replace(/[\s.-]/g, '')
        .toUpperCase();
}

/**
 * Extrae y valida formato canónico de ROL Nacional Minero chileno:
 * - Formato con guiones: `XXXXX-XXXX-D` (5 dígitos comuna - 4 dígitos rol - dígito/K).
 * - Formato compacto TGR Formulario 40: `XXXXXXXXXD` o `XXXXXXXXX-D` (exactamente 10 caracteres alfanuméricos).
 * Rechaza RUTs de 7-8 dígitos + DV, fechas `DD-MM-YYYY` y folios genéricos.
 */
export function extractCanonicalRolNacionalMinero(raw: string): string | undefined {
    const trimmed = String(raw || '').trim().toUpperCase();
    if (!trimmed) return undefined;
    const dashed = trimmed.match(/(?:^|[^\d-])(\d{5}-\d{4}-[0-9K])(?![\dA-Z-])/);
    if (dashed?.[1]) return dashed[1];
    const compactDashed = trimmed.match(/(?:^|[^\d-])(\d{9}-[0-9K])(?![\dA-Z-])/);
    if (compactDashed?.[1]) return compactDashed[1];
    const compact10 = trimmed.match(/(?:^|[^\d-])(\d{9}[0-9K])(?![\dA-Z-])/);
    if (compact10?.[1]) return compact10[1];
    return undefined;
}

function isValidDistinctRolNacionalMinero(
    candidate: string | undefined,
    ownerTaxId: string | undefined
): candidate is string {
    if (!candidate) return false;
    const compactCand = compactTaxOrRol(candidate);
    const compactOwner = compactTaxOrRol(ownerTaxId);
    if (compactOwner && compactCand === compactOwner) return false;
    if (/^\d{7,8}-[0-9K]$/.test(candidate.trim().toUpperCase())) return false;
    return true;
}

/**
 * Corrimiento de día hábil según Art. 36 inc. 3° Código Tributario (D.L. 830):
 * Si el vencimiento (ej. 31-03) cae sábado o domingo, el plazo se prorroga al primer lunes hábil siguiente.
 */
export function computeEffectiveArt36DueDate(dueDateIso: string): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dueDateIso || '').trim());
    if (!m) return dueDateIso;
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (!Number.isFinite(dt.getTime())) return dueDateIso;
    const dow = dt.getUTCDay(); // 0 = Domingo, 6 = Sábado
    if (dow === 6) {
        dt.setUTCDate(dt.getUTCDate() + 2);
    } else if (dow === 0) {
        dt.setUTCDate(dt.getUTCDate() + 1);
    }
    return dt.toISOString().slice(0, 10);
}

/**
 * Evalúa si un pago TGR ocurrió fuera de plazo (mora Art. 149) respetando el corrimiento
 * de día hábil del Art. 36 Código Tributario y la sanción explícita (`sancionArt149Clp`).
 */
export function isPaymentLateUnderArt36AndArt149(params: {
    dueDate?: string | null;
    paymentDate?: string | null;
    sancionArt149Clp?: number;
}): boolean | undefined {
    if (typeof params.sancionArt149Clp === 'number' && params.sancionArt149Clp > 0) {
        return true;
    }
    const due = typeof params.dueDate === 'string' ? params.dueDate.trim() : '';
    const pay = typeof params.paymentDate === 'string' ? params.paymentDate.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(due) || !/^\d{4}-\d{2}-\d{2}$/.test(pay)) {
        return undefined;
    }
    const effectiveDue = computeEffectiveArt36DueDate(due);
    if (pay <= effectiveDue) {
        return false;
    }
    // Caso excepcional: 31-mar cae viernes (posible Viernes Santo) y pago se realiza el lunes 03-abr con sanción $0
    if (params.sancionArt149Clp === 0 && due.endsWith('-03-31')) {
        const dueDt = new Date(Date.UTC(Number(due.slice(0, 4)), 2, 31));
        if (dueDt.getUTCDay() === 5) {
            const mondayIso = `${due.slice(0, 4)}-04-03`;
            if (pay <= mondayIso) {
                return false;
            }
        }
    }
    return true;
}

/**
 * Regla Art. 142 Código de Minería / Ley N° 21.649 (vigente desde 01-01-2024):
 * - `1/30 UTM` / `UTM/30` / `0,033`: siempre tasa rebajada de pequeña minería (`true`).
 * - `4/10 UTM` / `0,4` / `8/10` / `0,8` / `0,9` / `12 UTM`: tarifa general post-Ley 21.649 (`false`).
 * - `1/10 UTM` / `UTM/10` / `0,1`:
 *   - Pre-2024 (`taxYear < 2024`): era la tasa ordinaria general de explotación -> NO marcar como rebaja (`false`).
 *   - Post-Ley 21.649 (`taxYear >= 2024`): es tasa rebajada con beneficio vigente frente a `4/10 UTM` -> `true`.
 * - `1/50 UTM` / `UTM/50` / `0,02`: tasa ordinaria de exploración -> `false`.
 */
export function evaluateTgrReducedBenefitFromRate(params: {
    tasaAnual?: string | null;
    taxYear?: number;
    combinedEvidenceText?: string;
}): boolean | undefined {
    const tasa = stripAccentsUpper(params.tasaAnual || '');
    const evidence = String(params.combinedEvidenceText || '');

    if (tasa) {
        // 1/30 UTM / UTM/30 / 0,033 -> tasa rebajada pequeña minería (Art. 142) en cualquier año
        if (/(?:^|[^\d])(?:1\s*\/\s*30|UTM\s*\/\s*30|0[.,]033\d*)(?!\d)/.test(tasa)) {
            return true;
        }
        // Tarifa general post-Ley 21.649 (4/10 UTM, 0,4 UTM, progresivas 8/10, 0,9, 12 UTM) -> NO rebajada
        if (
            /(?:^|[^\d])(?:[48]\s*\/\s*10|0[.,][489]\d*|12\s*UTM)(?!\d)/.test(tasa) ||
            /\b4\s*DECIMOS?\b/.test(tasa)
        ) {
            return false;
        }
        // Tarifa ordinaria de exploración (1/50 UTM / 0,02) -> NO es beneficio rebajado pequeña minería
        if (/(?:^|[^\d])(?:1\s*\/\s*50|UTM\s*\/\s*50|0[.,]020*(?!\d))/.test(tasa)) {
            return false;
        }
        // 1/10 UTM / UTM/10 / 0,1 -> depende del año tributario (antes vs desde Ley 21.649 en 2024)
        if (/(?:^|[^\d])(?:1\s*\/\s*10|UTM\s*\/\s*10|0[.,]10*(?!\d))/.test(tasa)) {
            if (typeof params.taxYear === 'number' && Number.isFinite(params.taxYear)) {
                return params.taxYear >= 2024;
            }
            if (/(?:rebaj|142\s*(?:bis|ter)|21\.?649|pequeñ[ao]\s+miner)/i.test(`${tasa} ${evidence}`)) {
                return true;
            }
            return undefined;
        }
        if (/\bREBAJ/.test(tasa)) {
            return true;
        }
    }

    if (/(?:1\s*\/\s*30\s*utm|utm\s*\/\s*30|0[.,]033\d*\s*utm)/i.test(evidence)) {
        return true;
    }

    return undefined;
}

function parseTgrDateValue(raw: string): string | undefined {
    const clean = String(raw || '').trim();
    if (!clean) return undefined;
    const iso = clean.match(/\b(20\d{2}|19\d{2})[./-](\d{1,2})[./-](\d{1,2})\b/);
    if (iso) {
        const y = Number(iso[1]);
        const m = Number(iso[2]);
        const d = Number(iso[3]);
        if (m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)) {
            return `${iso[1]}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        }
    }
    const cl = clean.match(/\b(\d{1,2})[./-](\d{1,2})[./-](20\d{2}|19\d{2})\b/);
    if (cl) {
        const day = Number(cl[1]);
        const month = Number(cl[2]);
        const year = Number(cl[3]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)) {
            return `${cl[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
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
    const anchors: Array<{ code?: string; start: number; end: number; lineIndex: number }> = [];
    const codeAnchorsPerLine = new Map<number, number>();
    let scanPos = 0;
    let currentLineIndex = 0;
    const computeLineIndex = (offset: number): number => {
        while (scanPos < offset) {
            if (normalizedText.charCodeAt(scanPos) === 10) currentLineIndex++;
            scanPos++;
        }
        return currentLineIndex;
    };
    const re = new RegExp(TGR_CERT_BOUNDARY_REGEX.source, 'gi');
    let match: RegExpExecArray | null;
    while ((match = re.exec(normalizedText)) !== null) {
        const full = match[1];
        const leadingOffset = match[0].length - full.length;
        const start = match.index + leadingOffset;
        const end = start + full.length;
        const lineIndex = computeLineIndex(start);

        const labelBeforeCodeMatch = full.match(
            /\s+(0003|0007|0008|0009|0012|0013|0014|0015|0016|0017|0018|0019|0028|0029|0031|0032|0070|0075|0077|0114|0118)$/
        );
        if (labelBeforeCodeMatch) {
            const code = labelBeforeCodeMatch[1];
            anchors.push({ code, start, end, lineIndex });
            codeAnchorsPerLine.set(lineIndex, (codeAnchorsPerLine.get(lineIndex) || 0) + 1);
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
            anchors.push({ code, start, end, lineIndex });
            codeAnchorsPerLine.set(lineIndex, (codeAnchorsPerLine.get(lineIndex) || 0) + 1);
        } else {
            anchors.push({ start, end, lineIndex });
        }
    }

    for (let i = 0; i < anchors.length; i++) {
        const cur = anchors[i];
        if (!cur.code) continue;
        const nextStart = i + 1 < anchors.length ? anchors[i + 1].start : normalizedText.length;
        const rawSlice = normalizedText.slice(cur.end, nextStart);
        // Evitar mezclar filas multi-columna cuando múltiples encabezados comparten línea
        // y el bloque siguiente contiene columnas tabulares sin correspondencia 1-a-1.
        const sameLineHeaders = codeAnchorsPerLine.get(cur.lineIndex) || 1;
        if (sameLineHeaders >= 2 && /[\r\n]/.test(rawSlice)) {
            const sliceLines = rawSlice
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean);
            const hasMultiColumnRow = sliceLines.some(
                (l) => l.split(/\t|\s{2,}/).filter(Boolean).length >= 2
            );
            if (hasMultiColumnRow) {
                continue;
            }
        }
        let segment = rawSlice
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

    // Soportar múltiples líneas/pagos de Formulario 40 en un mismo comprobante bancario TGR
    const extractedDueDates: string[] = [];
    const extractedRowAmounts: number[] = [];
    const extractedRowFolios: string[] = [];
    if (text) {
        // 1) Coincidencias explícitas `Vencimiento <fecha>` (soporta 1 dígito y DD.MM.YYYY)
        const vencGlobal =
            /\bVencimiento\s*[:.]?\s*(?:\r?\n\s*)?(\d{1,2}[./-]\d{1,2}[./-](?:20\d{2}|19\d{2})|(?:20\d{2}|19\d{2})[./-]\d{1,2}[./-]\d{1,2})\b/gi;
        let vm: RegExpExecArray | null;
        while ((vm = vencGlobal.exec(text)) !== null) {
            const parsed = parseTgrDateValue(vm[1]);
            if (parsed && !extractedDueDates.includes(parsed)) {
                extractedDueDates.push(parsed);
            }
        }

        // 2) Filas tabulares multi-línea de Formulario 40 (ej. `11.111.111-1  40  7000001  31-03-2025  350.000`)
        for (const line of lines) {
            const rowMatch = line.match(
                /(?:^|\s)40\s+(\d{1,3}(?:\.\d{3})+|\d{5,12})\s+(\d{1,2}[./-]\d{1,2}[./-](?:20\d{2}|19\d{2}))(?:\s+(?:CLP\s*|\$\s*)?(\d{1,3}(?:\.\d{3})+|\d{4,12}))?/i
            );
            if (!rowMatch) continue;
            const rowFolio = cleanTgrFolioString(rowMatch[1]);
            if (rowFolio && !extractedRowFolios.includes(rowFolio)) {
                extractedRowFolios.push(rowFolio);
            }
            const rowDue = parseTgrDateValue(rowMatch[2]);
            if (rowDue && !extractedDueDates.includes(rowDue)) {
                extractedDueDates.push(rowDue);
            }
            if (rowMatch[3]) {
                const rowAmt = coerceNumberValue(rowMatch[3], { nonnegative: true });
                if (rowAmt !== undefined && rowAmt > 0) {
                    extractedRowAmounts.push(rowAmt);
                }
            }
        }

        // 3) Formato por columnas verticales (etiquetas arriba, valores abajo):
        //    SOLO aceptar fechas canónicas de vencimiento de patente (31-03 o corrimiento Art. 36 al 01/02-04);
        //    prohibido tomar la primera fecha arbitraria del PDF (ej. fecha de impresión) como `dueDate`.
        if (extractedDueDates.length === 0 && /\bVencimiento\b/i.test(text)) {
            for (const line of lines) {
                if (
                    /^31[./-]0?3[./-]20\d{2}$/.test(line) ||
                    /^0?[12][./-]0?4[./-]20\d{2}$/.test(line)
                ) {
                    const parsed = parseTgrDateValue(line);
                    if (parsed && !extractedDueDates.includes(parsed)) {
                        extractedDueDates.push(parsed);
                    }
                }
            }
        }
    }

    if (!clean.folioNumber && extractedRowFolios.length > 0) {
        clean.folioNumber = extractedRowFolios[extractedRowFolios.length - 1];
    }

    if (extractedDueDates.length > 0) {
        const sortedDueDates = [...extractedDueDates].sort();
        clean.dueDate = sortedDueDates[sortedDueDates.length - 1];
        const derivedYears = sortedDueDates
            .map((d) => {
                const dy = Number(d.slice(0, 4));
                const dm = Number(d.slice(5, 7));
                return dm <= 2 ? dy - 1 : dy;
            })
            .filter((yr) => Number.isInteger(yr) && yr >= 2000 && yr <= 2100);
        if (derivedYears.length > 0) {
            const uniqueYears = Array.from(new Set(derivedYears)).sort((a, b) => a - b);
            clean.paidYears = uniqueYears;
            clean.latestPaidYear = uniqueYears[uniqueYears.length - 1];
            clean.periodStartDate = `${clean.latestPaidYear}-03-01`;
            clean.periodEndDate = computeLeapAwareYearEndFebDate(clean.latestPaidYear + 1);
        }
    } else if (clean.dueDate && clean.latestPaidYear === undefined) {
        const dy = Number(String(clean.dueDate).slice(0, 4));
        const dm = Number(String(clean.dueDate).slice(5, 7));
        const derivedYear = dm <= 2 ? dy - 1 : dy;
        if (Number.isInteger(derivedYear) && derivedYear >= 2000 && derivedYear <= 2100) {
            clean.latestPaidYear = derivedYear;
        }
    }
    if (
        clean.latestPaidYear === undefined &&
        Array.isArray(clean.paidYears) &&
        clean.paidYears.length > 0
    ) {
        clean.latestPaidYear = Math.max(...clean.paidYears.map((y: unknown) => Number(y)));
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
            /\bFecha\s+(?:de\s+)?Pago\s*[:.]?\s*(?:\r?\n\s*)?(\d{1,2}[./-]\d{1,2}[./-]20\d{2}|20\d{2}[./-]\d{1,2}[./-]\d{1,2})\b/i
        );
        if (payMatch?.[1]) {
            const parsed = parseTgrDateValue(payMatch[1]);
            if (parsed) clean.paymentDate = parsed;
        } else if (/\bFecha\s+(?:de\s+)?Pago\b/i.test(text)) {
            const tsLine = lines.find((l) =>
                /^\d{1,2}[./-]\d{1,2}[./-]20\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?$/.test(l)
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
        } else if (extractedRowAmounts.length > 0) {
            clean.totalPagadoClp = extractedRowAmounts.reduce((acc, v) => acc + v, 0);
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

    if (clean.sancionArt149Clp === undefined && text) {
        const sancionMatch = text.match(
            /\bSanci[oó]n\s+Art\.?\s*149(?:\s*\(?(?:C[oó]d\.?\s*)?93\)?)?\s*[:.]?\s*(?:\$\s*|CLP\s*)?(\d{1,3}(?:\.\d{3})+|\d+)\b/i
        );
        if (sancionMatch?.[1]) {
            const n = coerceNumberValue(sancionMatch[1], { nonnegative: true, max: 100_000_000_000 });
            if (n !== undefined) clean.sancionArt149Clp = n;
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
                /^\d{1,2}[./-]\d{1,2}[./-]20\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?$/.test(l)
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

    const lateEval = isPaymentLateUnderArt36AndArt149({
        dueDate: clean.dueDate,
        paymentDate: clean.paymentDate,
        sancionArt149Clp: clean.sancionArt149Clp,
    });
    if (lateEval === true) {
        clean.latePaymentWithSurcharge = true;
    } else if (lateEval === false) {
        clean.latePaymentWithSurcharge = false;
    }

    const rateBenefit = evaluateTgrReducedBenefitFromRate({
        tasaAnual: clean.tasaAnual,
        taxYear: typeof clean.latestPaidYear === 'number' ? clean.latestPaidYear : undefined,
        combinedEvidenceText,
    });
    if (rateBenefit !== undefined) {
        clean.reducedBenefit = rateBenefit;
    } else {
        const hasRebajaMention =
            /(?:rebaj|142\s*(?:bis|ter)|21\.?649|pequeñ[ao]\s+miner|1\s*\/\s*30\s*utm|utm\s*\/\s*30|0[.,]033)/i.test(
                combinedEvidenceText
            );
        if (!hasRebajaMention) {
            delete clean.reducedBenefit;
        }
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

    // Verificar que un `rolNacionalMinero` previo no sea copia del RUT del titular
    if (
        typeof clean.rolNacionalMinero === 'string' &&
        !isValidDistinctRolNacionalMinero(clean.rolNacionalMinero, clean.ownerTaxId)
    ) {
        delete clean.rolNacionalMinero;
    }

    const rol0013Raw =
        codeMap['0013'] ||
        text.match(
            /(?:0013\s+ROL\s+NACIONAL(?:\s+MINERO)?|ROL\s+NACIONAL(?:\s+MINERO)?\s+0013)\s*[:.]?\s*(?:\r?\n\s*)?([0-9][0-9.-]{8,14}[0-9Kk]?)/i
        )?.[1];
    if (rol0013Raw) {
        const rolToken = extractCanonicalRolNacionalMinero(rol0013Raw);
        if (isValidDistinctRolNacionalMinero(rolToken, clean.ownerTaxId)) {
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
    if (
        clean.latestPaidYear === undefined &&
        clean.periodStartDate &&
        /^\d{4}-03-01$/.test(String(clean.periodStartDate))
    ) {
        const sy = Number(String(clean.periodStartDate).slice(0, 4));
        if (sy >= 2000 && sy <= 2100) {
            clean.latestPaidYear = sy;
            const prevYears = Array.isArray(clean.paidYears) ? clean.paidYears : [];
            clean.paidYears = Array.from(new Set([...prevYears, sy])).sort((a, b) => a - b);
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
            clean.concessionType = 'EXPLORATION';
        } else if (val28 === 'P' || val28.startsWith('P ') || val28.includes('PROPIED')) {
            clean.registroTipo = 'PROPIEDAD';
            clean.concessionType = 'EXPLOITATION';
        }
    } else if (!clean.concessionType && clean.registroTipo) {
        if (clean.registroTipo === 'PROPIEDAD') clean.concessionType = 'EXPLOITATION';
        else if (clean.registroTipo === 'DESCUBRIMIENTOS') clean.concessionType = 'EXPLORATION';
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
    const certTaxYear =
        typeof clean.latestPaidYear === 'number'
            ? clean.latestPaidYear
            : clean.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(String(clean.dueDate))
            ? Number(String(clean.dueDate).slice(0, 4))
            : clean.periodStartDate && /^\d{4}-\d{2}-\d{2}$/.test(String(clean.periodStartDate))
            ? Number(String(clean.periodStartDate).slice(0, 4))
            : undefined;
    const certReducedBenefit = evaluateTgrReducedBenefitFromRate({
        tasaAnual: clean.tasaAnual,
        taxYear: certTaxYear,
        combinedEvidenceText,
    });
    if (certReducedBenefit !== undefined) {
        clean.reducedBenefit = certReducedBenefit;
    } else if (
        clean.reducedBenefit === false &&
        !/(?:rebaj|142\s*(?:bis|ter)|21\.?649|pequeñ[ao]\s+miner|1\s*\/\s*30\s*utm|utm\s*\/\s*30|0[.,]033)/i.test(
            combinedEvidenceText
        )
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
        /\bFecha\s+(?:de\s+)?pago\s*[:.]?\s*(?:\r?\n\s*)?(\d{1,2}[./-]\d{1,2}[./-]20\d{2}|20\d{2}[./-]\d{1,2}[./-]\d{1,2})\b/i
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
            if (n > 0) {
                clean.latePaymentWithSurcharge = true;
            } else if (
                n === 0 &&
                isPaymentLateUnderArt36AndArt149({
                    dueDate: clean.dueDate,
                    paymentDate: clean.paymentDate,
                    sancionArt149Clp: 0,
                }) === false
            ) {
                clean.latePaymentWithSurcharge = false;
            }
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
export function normalizeTgrSlotHint(raw?: string | null): TgrDocSubtype | undefined {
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

    const cleanedForCertTitle = stripNonTitleCertMentions(upper);
    const hasCertTitle = /\bCERTIFICADO\s+DE\s+PAGO\b/.test(cleanedForCertTitle);
    const hasRolNacional0013 =
        /ROL\s+NACIONAL/.test(upper) && /(?:^|[\s|;:])0013(?=$|[\s|;:])/.test(upper);
    const hasNroCertificado = /\bN(?:RO|°|º)?\.?\s*CERTIFICADO\b/.test(upper);
    const distinctMatrixCodes = collectDistinctCertMatrixCodes(upper);
    const hasStrongCertMatrix =
        hasRolNacional0013 || hasNroCertificado || distinctMatrixCodes.size >= 2;

    const hasCompTitle = /COMPROBANTE\s+DE\s+TRANSACCION/.test(upper);
    const hasBankAndTxId =
        /INSTITUCION\s+RECAUDADORA/.test(upper) &&
        /IDENTIFICADOR\s+DE\s+TRANSACCION/.test(upper);
    const hasRutRolForm40 =
        /\bRUT\s*[-–—/]\s*ROL\b/.test(upper) &&
        /\bFORMULARIO\b[\s:.\r\n]*40\b/.test(upper) &&
        !hasRolNacional0013;

    if (hasStrongCertMatrix) {
        return 'CERTIFICADO_PAGO';
    }
    if (hasCompTitle || (hasBankAndTxId && !hasStrongCertMatrix)) {
        return 'COMPROBANTE_TRANSACCION';
    }
    if (hasCertTitle && !hasRutRolForm40) {
        return 'CERTIFICADO_PAGO';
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
    const textUnequivocal = detectUnequivocalTgrSubtype(text);
    const unequivocalSubtype =
        textUnequivocal ??
        (text.trim().length < 40 ? detectUnequivocalTgrSubtype(combinedEvidenceText) : undefined);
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
            /\bFecha\s+(?:de\s+)?Pago\s*[:.]?\s*(?:\r?\n\s*)?(\d{1,2}[./-]\d{1,2}[./-]20\d{2}|20\d{2}[./-]\d{1,2}[./-]\d{1,2})\b/i
        );
        if (payMatch?.[1]) {
            const parsed = parseTgrDateValue(payMatch[1]);
            if (parsed) clean.paymentDate = parsed;
        }
    }
    if (clean.ownerTaxId) {
        clean.ownerTaxId = formatChileanRutIfValid(String(clean.ownerTaxId));
    }
    const fallbackReduced = evaluateTgrReducedBenefitFromRate({
        tasaAnual: clean.tasaAnual,
        taxYear: typeof clean.latestPaidYear === 'number' ? clean.latestPaidYear : undefined,
        combinedEvidenceText,
    });
    if (fallbackReduced !== undefined) {
        clean.reducedBenefit = fallbackReduced;
    } else {
        const hasRebajaMention =
            /(?:rebaj|142\s*(?:bis|ter)|21\.?649|pequeñ[ao]\s+miner|1\s*\/\s*30\s*utm|utm\s*\/\s*30|0[.,]033)/i.test(
                combinedEvidenceText
            );
        if (clean.reducedBenefit === false && !hasRebajaMention) {
            delete clean.reducedBenefit;
        }
    }

    return clean;
}

