/**
 * MINREPORT — PARSER DETERMINISTA DE FECHAS LEGALES Y NÚMEROS CHILENOS
 *
 * Implementación TypeScript pura (cero dependencias externas) para:
 * - Fechas legales en español chileno (dígitos, palabras, separadores ISO/CL).
 * - Cómputo de plazos en años/meses preservando años bisiestos y fin de mes (Art. 48 Código Civil).
 * - Derivación trazable de vigencia de instrumentos mineros (`expiryDate` + `expiryBasis`).
 * - Normalización determinista de decimales chilenos vs separadores de miles.
 */

type ChileanExpiryBasis =
    | 'EXPLICIT_DATE'
    | 'COMPUTED_FROM_USEFUL_LIFE'
    | 'RELATIVE_FROM_NOTIFICATION'
    | 'UNVERIFIED';

export type TemporalAnchorKind =
    | 'NOTIFICATION'
    | 'RESOLUTION'
    | 'INSCRIPTION'
    | 'SIGNING';

export interface RelativeDurationMatch {
    amount: number;
    unit: 'years' | 'months';
    fromNotification: boolean;
    renewable: boolean;
    anchorKind: TemporalAnchorKind | null;
}

const SPANISH_MONTHS: Record<string, number> = {
    enero: 1,
    ene: 1,
    febrero: 2,
    feb: 2,
    marzo: 3,
    mar: 3,
    abril: 4,
    abr: 4,
    mayo: 5,
    may: 5,
    junio: 6,
    jun: 6,
    julio: 7,
    jul: 7,
    agosto: 8,
    ago: 8,
    septiembre: 9,
    setiembre: 9,
    sept: 9,
    sep: 9,
    octubre: 10,
    oct: 10,
    noviembre: 11,
    nov: 11,
    diciembre: 12,
    dic: 12,
};

const SPANISH_UNITS: Record<string, number> = {
    cero: 0,
    primer: 1,
    '1er': 1,
    primero: 1,
    uno: 1,
    un: 1,
    una: 1,
    dos: 2,
    tres: 3,
    cuatro: 4,
    cinco: 5,
    seis: 6,
    siete: 7,
    ocho: 8,
    nueve: 9,
    diez: 10,
    once: 11,
    doce: 12,
    trece: 13,
    catorce: 14,
    quince: 15,
    dieciseis: 16,
    diecisiete: 17,
    dieciocho: 18,
    diecinueve: 19,
    veinte: 20,
    veintiuno: 21,
    veintiun: 21,
    veintiuna: 21,
    veintidos: 22,
    veintitres: 23,
    veinticuatro: 24,
    veinticinco: 25,
    veintiseis: 26,
    veintisiete: 27,
    veintiocho: 28,
    veintinueve: 29,
};

const SPANISH_TENS: Record<string, number> = {
    treinta: 30,
    cuarenta: 40,
    cincuenta: 50,
    sesenta: 60,
    setenta: 70,
    ochenta: 80,
    noventa: 90,
};

const SPANISH_HUNDREDS: Record<string, number> = {
    cien: 100,
    ciento: 100,
    doscientos: 200,
    doscientas: 200,
    trescientos: 300,
    trescientas: 300,
    cuatrocientos: 400,
    cuatrocientas: 400,
    quinientos: 500,
    quinientas: 500,
    seiscientos: 600,
    seiscientas: 600,
    setecientos: 700,
    setecientas: 700,
    ochocientos: 800,
    ochocientas: 800,
    novecientos: 900,
    novecientas: 900,
};

function stripAccentsLower(input: string): string {
    return input
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

function isLeapYear(year: number): boolean {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
    if (month === 2) return isLeapYear(year) ? 29 : 28;
    if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
    return 31;
}

function formatValidIsoDate(year: number, month: number, day: number): string | null {
    if (
        !Number.isInteger(year) ||
        !Number.isInteger(month) ||
        !Number.isInteger(day) ||
        year < 1800 ||
        year > 2200 ||
        month < 1 ||
        month > 12 ||
        day < 1
    ) {
        return null;
    }
    const maxDay = daysInMonth(year, month);
    if (day > maxDay) return null;
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Saneamiento OCR acotado exclusivamente a patrones de fecha y numerales legales:
 * - `"dosmil"` -> `"dos mil"`, `"de2026"` -> `"de 2026"`, `"7de"` -> `"7 de"`.
 * - Corrección `O`/`0` y `l`/`I`/`1` SOLO en tokens numéricos de fecha (nunca sobre letras de meses).
 */
export function sanitizeOcrDateText(raw: string): string {
    if (!raw) return '';
    let text = String(raw).replace(/\u00a0/g, ' ');

    // Separar tokens pegados frecuentes de OCR legal chileno
    text = text
        .replace(/dosmil/gi, 'dos mil')
        .replace(/\b(\d{1,2})de\b/gi, '$1 de')
        .replace(/\bde([0-9OlI]{4})\b/gi, 'de $1')
        .replace(/\bdel([0-9OlI]{4})\b/gi, 'del $1');

    // Corregir O->0 y l/I->1 en secuencias que parecen fechas numéricas o años
    // Ej: "O7. FEB. 2O23", "1l/02/2O26", "2O26-O2-O7", "O7/O2/26"
    text = text.replace(
        /\b([0-9OlI]{1,4})([\/\-.])([0-9OlI]{1,2})([\/\-.])([0-9OlI]{2,4})\b/g,
        (_m, a, sep1, b, sep2, c) => {
            const fix = (tok: string) => tok.replace(/[Oo]/g, '0').replace(/[lI]/g, '1');
            return `${fix(a)}${sep1}${fix(b)}${sep2}${fix(c)}`;
        }
    );

    // Día con ruido OCR antes de mes alfabético: "O7. FEB. 2O23" o "1l de marzo de 2O26"
    text = text.replace(
        /\b([0-9OlI]{1,2})(\.?\s*(?:de\s+)?(?:ene|feb|mar|abr|may|jun|jul|ago|sep|sept|set|oct|nov|dic)[a-z]*\.?\s*(?:de(?:l)?\s+)?)\b([0-9OlI]{2,4})\b/gi,
        (_m, dayTok, mid, yearTok) => {
            const fix = (tok: string) => tok.replace(/[Oo]/g, '0').replace(/[lI]/g, '1');
            // Solo aplicar si el token de día/año ya contiene algún dígito o es exactamente O\d / \dO / 2O\d\d
            const dFixed = /[0-9]/.test(dayTok) || /^[OlI]{1,2}$/.test(dayTok) ? fix(dayTok) : dayTok;
            const yFixed = /[0-9]/.test(yearTok) || /^2[Oo][0-9Oo]{2}$/.test(yearTok) ? fix(yearTok) : yearTok;
            return `${dFixed}${mid}${yFixed}`;
        }
    );

    return text;
}

function resolveTwoDigitYear(yy: number): number {
    if (yy >= 100) return yy;
    return yy >= 50 ? 1900 + yy : 2000 + yy;
}

/**
 * Convierte un numeral español (0..9999) a entero. Retorna `null` si algún token no es numeral válido.
 */
export function parseSpanishInteger(rawPhrase: string): number | null {
    const cleaned = stripAccentsLower(rawPhrase)
        .replace(/[.,;:()°º]/g, ' ')
        .trim();
    if (!cleaned) return null;

    if (/^\d+$/.test(cleaned)) {
        const num = Number(cleaned);
        return Number.isSafeInteger(num) ? num : null;
    }

    const tokens = cleaned.split(/\s+/).filter((t) => t && t !== 'y' && t !== 'del' && t !== 'ano');
    if (tokens.length === 0) return null;

    let total = 0;
    let current = 0;
    let matchedAny = false;

    for (const token of tokens) {
        if (token in SPANISH_UNITS) {
            current += SPANISH_UNITS[token];
            matchedAny = true;
        } else if (token in SPANISH_TENS) {
            current += SPANISH_TENS[token];
            matchedAny = true;
        } else if (token in SPANISH_HUNDREDS) {
            current += SPANISH_HUNDREDS[token];
            matchedAny = true;
        } else if (token === 'mil') {
            total += (current === 0 ? 1 : current) * 1000;
            current = 0;
            matchedAny = true;
        } else {
            return null;
        }
    }

    if (!matchedAny) return null;
    return total + current;
}

/**
 * Formatea una fecha ISO (`YYYY-MM-DD` o `YYYY-MM-DDTHH:mm:ss...`) a formato chileno `DD-MM-YYYY`.
 * Si la entrada está vacía/nula retorna `''`; si no es una fecha válida retorna el string limpio original.
 */
export function formatIsoToChileanDateDdMmYyyy(iso?: string | null): string {
    if (typeof iso !== 'string') return '';
    const trimmed = iso.trim();
    if (!trimmed) return '';
    const parsedIso = parseChileanDateToIso(trimmed);
    if (!parsedIso) return trimmed;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(parsedIso);
    if (!match) return trimmed;
    return `${match[3]}-${match[2]}-${match[1]}`;
}

/**
 * Parsea fechas en formato ISO (`YYYY-MM-DD`, `YYYY/MM/DD`), chileno (`DD-MM-YYYY`, `DD/MM/YYYY`, `DD/MM/YY`,
 * timestamps TGR `DD-MM-YYYY HH:MM:SS`, separadores con espacios `07 / 02 / 2023`, cierres notariales `2023.-`),
 * sellos notariales (`"07. FEB. 2023"`), saneamiento OCR acotado (`O`/`0`, `l`/`1`, `"dosmil"`, `"de2026"`),
 * o texto legal español chileno con dígitos o palabras (`"7 de febrero de 2023"`, `"7 de febrero, 2023"`,
 * `"siete de febrero de dos mil veintitrés"`).
 */
export function parseChileanDateToIso(raw: unknown): string | null {
    if (raw instanceof Date) {
        if (!Number.isFinite(raw.getTime())) return null;
        return formatValidIsoDate(raw.getUTCFullYear(), raw.getUTCMonth() + 1, raw.getUTCDate());
    }

    if (typeof raw !== 'string') return null;
    const rawTrimmed = raw.trim();
    if (!rawTrimmed) return null;

    const trimmed = sanitizeOcrDateText(rawTrimmed)
        .trim()
        .replace(/(?:\.\s*[-–—]+|[.,;]+)+$/g, '')
        .trim();
    if (!trimmed) return null;

    // 1. ISO YYYY-MM-DD / YYYY/MM/DD (con espacios opcionales o componente horaria T... / HH:MM:SS)
    const isoMatch =
        /^(\d{4})\s*([\/\-.])\s*(\d{1,2})\s*\2\s*(\d{1,2})(?:(?:T\S*|\s+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?(?:\s*(?:hrs?\.?|h|UTC|GMT|CLT|CLST))?))?$/i.exec(
            trimmed
        );
    if (isoMatch) {
        return formatValidIsoDate(Number(isoMatch[1]), Number(isoMatch[3]), Number(isoMatch[4]));
    }

    // 2. Formato numérico chileno DD-MM-YYYY / DD/MM/YYYY / DD.MM.YYYY (con espacios y timestamp TGR HH:MM:SS opcional)
    const clNumericMatch =
        /^(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{4})(?:(?:\s+|T)\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?(?:\s*(?:hrs?\.?|h|UTC|GMT|CLT|CLST))?)?$/i.exec(
            trimmed
        );
    if (clNumericMatch) {
        return formatValidIsoDate(
            Number(clNumericMatch[3]),
            Number(clNumericMatch[2]),
            Number(clNumericMatch[1])
        );
    }

    // 2b. Formato numérico corto DD/MM/YY / DD-MM-YY / DD.MM.YY (con espacios y hora opcional)
    const clShortYearMatch =
        /^(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{2})(?:(?:\s+|T)\d{1,2}:\d{2}(?::\d{2})?)?$/i.exec(
            trimmed
        );
    if (clShortYearMatch) {
        return formatValidIsoDate(
            resolveTwoDigitYear(Number(clShortYearMatch[3])),
            Number(clShortYearMatch[2]),
            Number(clShortYearMatch[1])
        );
    }

    // 3. Formato corto con mes abreviado o nombre: "07 feb 2023", "7-feb-2023", "07. FEB. 2023", "07. feb. 23"
    const normalized = stripAccentsLower(trimmed)
        .replace(/\u00a0/g, ' ')
        .replace(/[°º]/g, '')
        .replace(/\s+/g, ' ')
        .replace(/(?:\.\s*[-–—]+|[.,;]+)+$/g, '')
        .trim();

    const shortMonthMatch = /^(\d{1,2})\.?[\s\-/]+([a-z]{3,10})\.?[\s\-/,]+(\d{2,4})$/.exec(normalized);
    if (shortMonthMatch) {
        const month = SPANISH_MONTHS[shortMonthMatch[2]];
        if (month) {
            const rawYr = Number(shortMonthMatch[3]);
            const fullYear = shortMonthMatch[3].length === 2 ? resolveTwoDigitYear(rawYr) : rawYr;
            return formatValidIsoDate(fullYear, month, Number(shortMonthMatch[1]));
        }
    }

    // 4. Texto legal español chileno (dígitos o palabras):
    //    Ej: "7 de febrero de 2023", "7 de febrero, 2023", "07 de febrero del 2023",
    //        "siete de febrero de dos mil veintitrés", "primer día de marzo de 2024",
    //        "a veintinueve dias del mes de diciembre de dos mil veintidos"
    const monthNamesPattern = Object.keys(SPANISH_MONTHS).join('|');
    const spanishRegex = new RegExp(
        `^(?:.*?(?:,|\\ba\\b)\\s+)?(.+?)\\s+(?:dias?\\s+del\\s+mes\\s+de|de)\\s+(${monthNamesPattern})\\.?(?:\\s*,\\s*(?:de(?:l)?(?:\\s+ano)?\\s+)?|\\s+(?:de(?:l)?(?:\\s+ano)?\\s+)?)\\s*(.+?)$`
    );
    const spanishMatch = spanishRegex.exec(normalized);
    if (spanishMatch) {
        const rawDay = spanishMatch[1]
            .replace(/^(?:el|los|al|a)\s+/i, '')
            .replace(/\s+dias?$/i, '')
            .trim();
        const month = SPANISH_MONTHS[spanishMatch[2]];
        const rawYear = spanishMatch[3].trim();

        const day = parseSpanishInteger(rawDay);
        const year = parseSpanishInteger(rawYear);
        if (day !== null && month && year !== null) {
            const fullYear = rawYear.length === 2 && /^\d{2}$/.test(rawYear) ? resolveTwoDigitYear(year) : year;
            return formatValidIsoDate(fullYear, month, day);
        }
    }

    return null;
}

function parseStrictIsoParts(isoDate: string): { year: number; month: number; day: number } | null {
    const normalized = parseChileanDateToIso(isoDate);
    if (!normalized) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(normalized);
    if (!match) return null;
    return {
        year: Number(match[1]),
        month: Number(match[2]),
        day: Number(match[3]),
    };
}

/**
 * Suma `months` meses a una fecha ISO preservando fin de mes (Art. 48 Código Civil de Chile).
 */
export function addMonthsPreservingEnd(isoDate: string, months: number): string | null {
    if (typeof isoDate !== 'string' || !Number.isFinite(months)) return null;
    const wholeMonths = Math.trunc(months);
    const parts = parseStrictIsoParts(isoDate);
    if (!parts) return null;

    const zeroBasedMonth = parts.month - 1 + wholeMonths;
    const yearDelta = Math.floor(zeroBasedMonth / 12);
    const targetMonth = (((zeroBasedMonth % 12) + 12) % 12) + 1;
    const targetYear = parts.year + yearDelta;

    const maxDay = daysInMonth(targetYear, targetMonth);
    const clampedDay = Math.min(parts.day, maxDay);
    return formatValidIsoDate(targetYear, targetMonth, clampedDay);
}

/**
 * Suma `years` años a una fecha ISO preservando 29 de febrero cuando el año destino es bisiesto
 * (ej. `2024-02-29 + 4 -> 2028-02-29`), o ajustando a 28 de febrero en años no bisiestos.
 */
export function addYearsPreservingLeap(isoDate: string, years: number): string | null {
    if (typeof isoDate !== 'string' || !Number.isFinite(years)) return null;
    const parts = parseStrictIsoParts(isoDate);
    if (!parts) return null;

    if (!Number.isInteger(years)) {
        return addMonthsPreservingEnd(isoDate, Math.round(years * 12));
    }

    const targetYear = parts.year + years;
    const maxDay = daysInMonth(targetYear, parts.month);
    const clampedDay = Math.min(parts.day, maxDay);
    return formatValidIsoDate(targetYear, parts.month, clampedDay);
}

const SPANISH_NUMERAL_UP_TO_200_PATTERN =
    '(\\d+(?:[.,]\\d+)?|doscientos|doscientas|ciento\\s+(?:(?:treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa)(?:\\s+y\\s+(?:un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve))?|veinti(?:uno|un|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)|dieci(?:seis|siete|ocho|nueve)|veinte|diez|once|doce|trece|catorce|quince|un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)|cien|(?:treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa)(?:\\s+y\\s+(?:un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve))?|veinti(?:uno|un|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)|dieci(?:seis|siete|ocho|nueve)|veinte|diez|once|doce|trece|catorce|quince|un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)';

const RENEWABLE_TERM_REGEX =
    /\brenovabl(?:e|es)\b|\brenovaci[oó]n\s+t[aá]cita\b|\bprorrogabl(?:e|es)\b|\bse\s+renovar[aá]\b|\brenueva\s+automaticamente\b|\bt[aá]citamente\b/i;

const NOTIFICATION_ANCHOR_REGEX =
    /(?:desde|a\s+contar\s+de|a\s+partir\s+de)\s+(?:la\s+)?(?:fecha\s+de\s+)?(?:su\s+)?notificacion/;
const INSCRIPTION_ANCHOR_REGEX =
    /(?:desde|a\s+contar\s+de|a\s+partir\s+de)\s+(?:la\s+)?(?:fecha\s+de\s+)?(?:su\s+)?inscripcion/;
const SIGNING_ANCHOR_REGEX =
    /(?:desde|a\s+contar\s+de|a\s+partir\s+de)\s+(?:la\s+)?(?:fecha\s+de\s+)?(?:la\s+)?(?:firma|suscripcion|otorgamiento|presente\s+contrato|esta\s+escritura)/;
const RESOLUTION_ANCHOR_REGEX =
    /(?:desde|a\s+contar\s+de|a\s+partir\s+de)\s+(?:la\s+)?(?:fecha\s+de\s+)?(?:la\s+)?(?:presente\s+)?(?:resolucion|dictacion)/;

const LEGAL_ABBREV_BEFORE_DOT = new Set([
    'art',
    'arts',
    'res',
    'ex',
    'ds',
    'dl',
    'd',
    's',
    'l',
    'n',
    'nro',
    'num',
    'inc',
    'lit',
    'pag',
    'sr',
    'sra',
    'dr',
    'ing',
    'min',
    'reg',
    'ap',
    'v',
    'f',
    'fs',
    'cta',
    'pte',
    'ant',
    'ref',
    'stgo',
    'ltda',
    'spa',
    'sa',
]);

function isSentenceEndPeriod(text: string, dotIndex: number): boolean {
    if (text[dotIndex] !== '.') return false;
    const nextChar = text[dotIndex + 1];
    if (nextChar !== undefined && nextChar !== ' ' && nextChar !== '\n' && nextChar !== '\r') {
        return false;
    }
    let start = dotIndex - 1;
    while (start >= 0 && /[a-z0-9]/.test(text[start])) {
        start -= 1;
    }
    const prevWord = text.slice(start + 1, dotIndex);
    if (!prevWord) return false;
    if (LEGAL_ABBREV_BEFORE_DOT.has(prevWord)) return false;
    if (/^\d+$/.test(prevWord) && prevWord.length <= 2) return false;
    return true;
}

function splitLegalSentences(normText: string): string[] {
    if (!normText) return [];
    const sentences: string[] = [];
    let segStart = 0;
    for (let i = 0; i < normText.length; i++) {
        if (normText[i] === '\n' || isSentenceEndPeriod(normText, i)) {
            const piece = normText.slice(segStart, i + 1).trim();
            if (piece) sentences.push(piece);
            segStart = i + 1;
        }
    }
    const tail = normText.slice(segStart).trim();
    if (tail) sentences.push(tail);
    return sentences;
}

function extractSameSentenceWindow(
    normText: string,
    matchStart: number,
    matchEnd: number,
    maxRadius: number = 120
): string {
    let winStart = Math.max(0, matchStart - maxRadius);
    let winEnd = Math.min(normText.length, matchEnd + maxRadius);

    for (let i = matchStart - 1; i >= winStart; i--) {
        if (normText[i] === '\n' || isSentenceEndPeriod(normText, i)) {
            winStart = i + 1;
            break;
        }
    }
    for (let i = matchEnd; i < winEnd; i++) {
        if (normText[i] === '\n' || isSentenceEndPeriod(normText, i)) {
            winEnd = i + 1;
            break;
        }
    }
    return normText.slice(winStart, winEnd).trim();
}

const ADMIN_APPEAL_DAYS_ANCHOR_REGEX =
    /\b(?:\d+|un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|quince|veinte|treinta|sesenta)\s+dias(?:\s+(?:habiles|corridos))?\s*(?:contad[oa]s?\s+)?(?:desde|a\s+contar\s+de|a\s+partir\s+de)\s+(?:la\s+)?(?:fecha\s+de\s+)?(?:su\s+)?(?:notificacion|inscripcion|publicacion|dictacion|resolucion)\b/gi;

const ADMIN_APPEAL_SENTENCE_REGEX =
    /\b(?:recurso\s+de\s+reposicion|recurso\s+jerarquico|recursos?\s+administrativos?|art(?:iculo)?\.?\s*59\b|ley\s*(?:n[°º]?\s*)?19\.?880\b|impugnacion|reclamacion\s+administrativa)\b/i;

const VALIDITY_DURATION_SENTENCE_GUARD_REGEX =
    /\b(?:vida\s+util|plazo\s+de\s+vigencia|vigencia\s+(?:del\s+proyecto|de\s+la\s+resolucion|del\s+permiso|del\s+contrato)|anos?|mes(?:es)?)\b/i;

/**
 * Elimina boilerplate administrativo de recursos (ej. Art. 59 Ley 19.880 "5 días hábiles contados
 * desde su notificación") para que jamás dispare fail-closed sobre la vigencia del instrumento.
 */
function stripAdministrativeAppealClauses(normText: string): string {
    if (!normText) return '';
    const withoutDayAnchors = normText.replace(ADMIN_APPEAL_DAYS_ANCHOR_REGEX, ' ');
    const sentences = splitLegalSentences(withoutDayAnchors);
    const kept = sentences.filter((sentence) => {
        if (
            ADMIN_APPEAL_SENTENCE_REGEX.test(sentence) &&
            !VALIDITY_DURATION_SENTENCE_GUARD_REGEX.test(sentence)
        ) {
            return false;
        }
        return true;
    });
    return kept.join(' ').replace(/\s+/g, ' ').trim();
}

function detectAnchorKind(normText: string): TemporalAnchorKind | null {
    if (NOTIFICATION_ANCHOR_REGEX.test(normText)) return 'NOTIFICATION';
    if (INSCRIPTION_ANCHOR_REGEX.test(normText)) return 'INSCRIPTION';
    if (SIGNING_ANCHOR_REGEX.test(normText)) return 'SIGNING';
    if (RESOLUTION_ANCHOR_REGEX.test(normText)) return 'RESOLUTION';
    return null;
}

function detectAnchorNearValidityClause(normText: string): TemporalAnchorKind | null {
    if (!normText) return null;
    const validityKeywordRegex =
        /\b(?:vida\s+util(?:\s+estimada)?|plazo\s+de\s+vigencia|vigencia|duracion)\b/g;
    let m: RegExpExecArray | null;
    while ((m = validityKeywordRegex.exec(normText)) !== null) {
        const localWindow = extractSameSentenceWindow(
            normText,
            m.index,
            m.index + m[0].length,
            120
        );
        const anchor = detectAnchorKind(localWindow);
        if (anchor) return anchor;
    }
    return null;
}

function parseDurationScalar(token: string): number | null {
    return (
        parseChileanDecimalNumber(token, { decimalMode: 'EXACT_DECIMAL' }) ??
        parseSpanishInteger(token)
    );
}

export function extractRelativeDurationFromText(rawText?: string | null): RelativeDurationMatch | null {
    if (typeof rawText !== 'string' || !rawText.trim()) return null;
    const normRaw = stripAccentsLower(sanitizeOcrDateText(rawText)).replace(/\s+/g, ' ').trim();
    const norm = stripAdministrativeAppealClauses(normRaw);
    if (!norm) return null;

    const localMetaForMatch = (matchIndex: number, matchLen: number) => {
        const localWindow = extractSameSentenceWindow(norm, matchIndex, matchIndex + matchLen, 120);
        const anchorKind = detectAnchorKind(localWindow);
        const renewable = RENEWABLE_TERM_REGEX.test(localWindow);
        return { anchorKind, renewable };
    };

    // 0a. Plazo compuesto años + meses (ej. "2 años y 6 meses", "dos años y seis meses", "2 años 6 meses")
    const compoundYmRegex = new RegExp(
        `${SPANISH_NUMERAL_UP_TO_200_PATTERN}\\s+anos?(?:\\s*,\\s*|\\s+y\\s+|\\s+)${SPANISH_NUMERAL_UP_TO_200_PATTERN}\\s+mes(?:es)?\\b`
    );
    const compoundYmMatch = compoundYmRegex.exec(norm);
    if (compoundYmMatch) {
        const yearsVal = parseDurationScalar(compoundYmMatch[1]);
        const monthsVal = parseDurationScalar(compoundYmMatch[2]);
        if (
            yearsVal !== null &&
            monthsVal !== null &&
            yearsVal > 0 &&
            yearsVal <= 200 &&
            monthsVal > 0 &&
            monthsVal < 120
        ) {
            const totalMonths = Math.round(yearsVal * 12 + monthsVal);
            const { anchorKind, renewable } = localMetaForMatch(
                compoundYmMatch.index,
                compoundYmMatch[0].length
            );
            return {
                amount: totalMonths,
                unit: 'months',
                fromNotification: anchorKind === 'NOTIFICATION',
                renewable,
                anchorKind,
            };
        }
    }

    // 0b. Plazo compuesto "<N> año(s) y medio" (ej. "un año y medio", "2 años y medio")
    const compoundHalfRegex = new RegExp(
        `${SPANISH_NUMERAL_UP_TO_200_PATTERN}\\s+anos?\\s+y\\s+medi[oa]\\b`
    );
    const compoundHalfMatch = compoundHalfRegex.exec(norm);
    if (compoundHalfMatch) {
        const yearsVal = parseDurationScalar(compoundHalfMatch[1]);
        if (yearsVal !== null && yearsVal > 0 && yearsVal <= 200) {
            const totalMonths = Math.round(yearsVal * 12 + 6);
            const { anchorKind, renewable } = localMetaForMatch(
                compoundHalfMatch.index,
                compoundHalfMatch[0].length
            );
            return {
                amount: totalMonths,
                unit: 'months',
                fromNotification: anchorKind === 'NOTIFICATION',
                renewable,
                anchorKind,
            };
        }
    }

    // 1. Plazo explícito contado desde la notificación
    const notifRegex = new RegExp(
        `${SPANISH_NUMERAL_UP_TO_200_PATTERN}\\s+(anos?|mes(?:es)?)(?:\\s+(?:renovables?|prorrogables?))?\\s+(?:contad[oa]s?\\s+)?(?:desde|a\\s+contar\\s+de|a\\s+partir\\s+de)\\s+(?:la\\s+)?(?:fecha\\s+de\\s+)?(?:su\\s+)?notificacion`
    );
    const notifMatch = notifRegex.exec(norm);
    if (notifMatch) {
        const parsedAmount = parseDurationScalar(notifMatch[1]);
        if (parsedAmount !== null && parsedAmount > 0 && parsedAmount <= 200) {
            const unit = notifMatch[2].startsWith('mes') ? 'months' : 'years';
            const { renewable } = localMetaForMatch(notifMatch.index, notifMatch[0].length);
            return { amount: parsedAmount, unit, fromNotification: true, renewable, anchorKind: 'NOTIFICATION' };
        }
    }

    // 1b. Plazo explícito contado desde la inscripción
    const inscRegex = new RegExp(
        `${SPANISH_NUMERAL_UP_TO_200_PATTERN}\\s+(anos?|mes(?:es)?)(?:\\s+(?:renovables?|prorrogables?))?\\s+(?:contad[oa]s?\\s+)?(?:desde|a\\s+contar\\s+de|a\\s+partir\\s+de)\\s+(?:la\\s+)?(?:fecha\\s+de\\s+)?(?:su\\s+)?inscripcion`
    );
    const inscMatch = inscRegex.exec(norm);
    if (inscMatch) {
        const parsedAmount = parseDurationScalar(inscMatch[1]);
        if (parsedAmount !== null && parsedAmount > 0 && parsedAmount <= 200) {
            const unit = inscMatch[2].startsWith('mes') ? 'months' : 'years';
            const { renewable } = localMetaForMatch(inscMatch.index, inscMatch[0].length);
            return { amount: parsedAmount, unit, fromNotification: false, renewable, anchorKind: 'INSCRIPTION' };
        }
    }

    // 1c. Plazo explícito contado desde la firma / suscripción / presente contrato
    const signRegex = new RegExp(
        `${SPANISH_NUMERAL_UP_TO_200_PATTERN}\\s+(anos?|mes(?:es)?)(?:\\s+(?:renovables?|prorrogables?))?\\s+(?:contad[oa]s?\\s+)?(?:desde|a\\s+contar\\s+de|a\\s+partir\\s+de)\\s+(?:la\\s+)?(?:fecha\\s+de\\s+)?(?:la\\s+)?(?:firma|suscripcion|otorgamiento|presente\\s+contrato|esta\\s+escritura)`
    );
    const signMatch = signRegex.exec(norm);
    if (signMatch) {
        const parsedAmount = parseDurationScalar(signMatch[1]);
        if (parsedAmount !== null && parsedAmount > 0 && parsedAmount <= 200) {
            const unit = signMatch[2].startsWith('mes') ? 'months' : 'years';
            const { renewable } = localMetaForMatch(signMatch.index, signMatch[0].length);
            return { amount: parsedAmount, unit, fromNotification: false, renewable, anchorKind: 'SIGNING' };
        }
    }

    // 2. Vida útil / vigencia / duración en años o meses (ancla evaluada SOLO en la misma oración / ventana local ±120 chars)
    const lifeRegex = new RegExp(
        `(?:vida\\s+util(?:\\s+estimada)?|plazo\\s+de\\s+vigencia|vigencia|duracion)(?:\\s+(?:de|del\\s+proyecto\\s+de|estimada\\s+de))?\\s+${SPANISH_NUMERAL_UP_TO_200_PATTERN}\\s+(anos?|mes(?:es)?)`
    );
    const lifeMatch = lifeRegex.exec(norm);
    if (lifeMatch) {
        const parsedAmount = parseDurationScalar(lifeMatch[1]);
        if (parsedAmount !== null && parsedAmount > 0 && parsedAmount <= 200) {
            const unit = lifeMatch[2].startsWith('mes') ? 'months' : 'years';
            const { anchorKind, renewable } = localMetaForMatch(lifeMatch.index, lifeMatch[0].length);
            return {
                amount: parsedAmount,
                unit,
                fromNotification: anchorKind === 'NOTIFICATION',
                renewable,
                anchorKind,
            };
        }
    }

    // 3. Genérico: "<N> años/meses contados desde la presente resolución"
    const resRegex = new RegExp(
        `${SPANISH_NUMERAL_UP_TO_200_PATTERN}\\s+(anos?|mes(?:es)?)(?:\\s+(?:renovables?|prorrogables?))?\\s+(?:contad[oa]s?\\s+)?(?:desde|a\\s+contar\\s+de|a\\s+partir\\s+de)\\s+(?:la\\s+)?(?:fecha\\s+de\\s+)?(?:la\\s+)?(?:presente\\s+)?resolucion`
    );
    const resMatch = resRegex.exec(norm);
    if (resMatch) {
        const parsedAmount = parseDurationScalar(resMatch[1]);
        if (parsedAmount !== null && parsedAmount > 0 && parsedAmount <= 200) {
            const unit = resMatch[2].startsWith('mes') ? 'months' : 'years';
            const { renewable } = localMetaForMatch(resMatch.index, resMatch[0].length);
            return { amount: parsedAmount, unit, fromNotification: false, renewable, anchorKind: 'RESOLUTION' };
        }
    }

    // 4. Regla relativa simple (ej. "4 años renovables", "treinta y seis meses", "sesenta meses")
    const simpleRegex = new RegExp(
        `(?:^|\\b)${SPANISH_NUMERAL_UP_TO_200_PATTERN}\\s+(anos?|mes(?:es)?)\\b`
    );
    const simpleMatch = simpleRegex.exec(norm);
    if (simpleMatch) {
        const parsedAmount = parseDurationScalar(simpleMatch[1]);
        if (parsedAmount !== null && parsedAmount > 0 && parsedAmount <= 200) {
            const unit = simpleMatch[2].startsWith('mes') ? 'months' : 'years';
            const { anchorKind, renewable } = localMetaForMatch(simpleMatch.index, simpleMatch[0].length);
            return {
                amount: parsedAmount,
                unit,
                fromNotification: anchorKind === 'NOTIFICATION',
                renewable,
                anchorKind,
            };
        }
    }

    return null;
}

/**
 * Deriva la fecha de vencimiento de un instrumento SERNAGEOMIN / legal priorizando:
 * 1) `explicitExpiryDate` válida (`EXPLICIT_DATE`)
 * 2) Si el texto exige ancla `"desde la notificación"` y falta `notificationDate`: FAIL-CLOSED
 *    (`expiryDate: null`, `expiryBasis: 'RELATIVE_FROM_NOTIFICATION'`, nunca cae a `resolutionIso`).
 * 3) `notificationDate` o `resolutionDate` + `usefulLifeYears` / plazo relativo.
 * 4) `UNVERIFIED` si no existe base verificable.
 */
export function deriveInstrumentExpiryDate(input: {
    explicitExpiryDate?: unknown;
    resolutionDate?: unknown;
    notificationDate?: unknown;
    inscriptionDate?: unknown;
    signingDate?: unknown;
    usefulLifeYears?: unknown;
    anchorKind?: TemporalAnchorKind | null;
    rawExpiryText?: string | null;
    rawText?: string | null;
}): {
    expiryDate: string | null;
    expiryBasis: ChileanExpiryBasis;
    renewable?: boolean;
    anchorKind?: TemporalAnchorKind | null;
} {
    const rawExpiryStr = typeof input.rawExpiryText === 'string' ? input.rawExpiryText : '';
    const normRawExpiry = rawExpiryStr
        ? stripAdministrativeAppealClauses(
              stripAccentsLower(sanitizeOcrDateText(rawExpiryStr)).replace(/\s+/g, ' ').trim()
          )
        : '';
    const rawTextStr = typeof input.rawText === 'string' ? input.rawText : '';
    const normRawText = rawTextStr
        ? stripAdministrativeAppealClauses(
              stripAccentsLower(sanitizeOcrDateText(rawTextStr)).replace(/\s+/g, ' ').trim()
          )
        : '';

    const combinedDurationText = [rawExpiryStr, rawTextStr].filter(Boolean).join('\n') || null;
    const textDuration = extractRelativeDurationFromText(combinedDurationText);
    const renewable =
        typeof textDuration?.renewable === 'boolean'
            ? textDuration.renewable
            : normRawExpiry
            ? RENEWABLE_TERM_REGEX.test(normRawExpiry)
            : normRawText
            ? RENEWABLE_TERM_REGEX.test(normRawText)
            : false;

    // Ancla estrictamente local (NUNCA escaneo global del texto completo)
    const explicitAnchorFromRawExpiry = normRawExpiry ? detectAnchorKind(normRawExpiry) : null;
    const localAnchorFromRawText =
        !textDuration && normRawText ? detectAnchorNearValidityClause(normRawText) : null;
    const anchorKind: TemporalAnchorKind | null =
        input.anchorKind ??
        textDuration?.anchorKind ??
        explicitAnchorFromRawExpiry ??
        localAnchorFromRawText;

    const explicitIso = parseChileanDateToIso(input.explicitExpiryDate);
    if (explicitIso) {
        return {
            expiryDate: explicitIso,
            expiryBasis: 'EXPLICIT_DATE',
            ...(renewable ? { renewable: true } : { renewable: false }),
            ...(anchorKind ? { anchorKind } : {}),
        };
    }

    const resolutionIso = parseChileanDateToIso(input.resolutionDate);
    const notificationIso = parseChileanDateToIso(input.notificationDate);
    const inscriptionIso = parseChileanDateToIso(input.inscriptionDate);
    const signingIso = parseChileanDateToIso(input.signingDate);

    // FAIL-CLOSED: Si la cláusula de vigencia exige "desde la notificación" y falta notificationDate,
    // JAMÁS caer silenciosamente a resolutionIso.
    const requiresNotificationAnchor =
        input.anchorKind === 'NOTIFICATION' ||
        textDuration?.fromNotification === true ||
        textDuration?.anchorKind === 'NOTIFICATION' ||
        explicitAnchorFromRawExpiry === 'NOTIFICATION' ||
        localAnchorFromRawText === 'NOTIFICATION';

    if (requiresNotificationAnchor && !notificationIso) {
        return {
            expiryDate: null,
            expiryBasis: 'RELATIVE_FROM_NOTIFICATION',
            renewable,
            anchorKind: 'NOTIFICATION',
        };
    }

    // FAIL-CLOSED: Si la cláusula de vigencia exige "desde la inscripción" y falta inscriptionDate
    const requiresInscriptionAnchor =
        input.anchorKind === 'INSCRIPTION' ||
        textDuration?.anchorKind === 'INSCRIPTION' ||
        explicitAnchorFromRawExpiry === 'INSCRIPTION' ||
        localAnchorFromRawText === 'INSCRIPTION';

    if (requiresInscriptionAnchor && !inscriptionIso) {
        return {
            expiryDate: null,
            expiryBasis: 'UNVERIFIED',
            renewable,
            anchorKind: 'INSCRIPTION',
        };
    }

    const parsedUsefulLife = parseChileanDecimalNumber(input.usefulLifeYears, {
        decimalMode: 'EXACT_DECIMAL',
    });

    if (parsedUsefulLife !== null && parsedUsefulLife > 0 && parsedUsefulLife <= 200) {
        if (requiresNotificationAnchor && notificationIso) {
            const computed = addYearsPreservingLeap(notificationIso, parsedUsefulLife);
            if (computed) {
                return {
                    expiryDate: computed,
                    expiryBasis: 'RELATIVE_FROM_NOTIFICATION',
                    renewable,
                    anchorKind: 'NOTIFICATION',
                };
            }
        }

        if (requiresInscriptionAnchor && inscriptionIso) {
            const computed = addYearsPreservingLeap(inscriptionIso, parsedUsefulLife);
            if (computed) {
                return {
                    expiryDate: computed,
                    expiryBasis: 'COMPUTED_FROM_USEFUL_LIFE',
                    renewable,
                    anchorKind: 'INSCRIPTION',
                };
            }
        }

        if (signingIso && anchorKind === 'SIGNING') {
            const computed = addYearsPreservingLeap(signingIso, parsedUsefulLife);
            if (computed) {
                return {
                    expiryDate: computed,
                    expiryBasis: 'COMPUTED_FROM_USEFUL_LIFE',
                    renewable,
                    anchorKind: 'SIGNING',
                };
            }
        }

        if (resolutionIso) {
            const computed = addYearsPreservingLeap(resolutionIso, parsedUsefulLife);
            if (computed) {
                return {
                    expiryDate: computed,
                    expiryBasis: 'COMPUTED_FROM_USEFUL_LIFE',
                    renewable,
                    anchorKind: anchorKind ?? 'RESOLUTION',
                };
            }
        }

        if (signingIso) {
            const computed = addYearsPreservingLeap(signingIso, parsedUsefulLife);
            if (computed) {
                return {
                    expiryDate: computed,
                    expiryBasis: 'COMPUTED_FROM_USEFUL_LIFE',
                    renewable,
                    anchorKind: anchorKind ?? 'SIGNING',
                };
            }
        }

        if (notificationIso) {
            const computed = addYearsPreservingLeap(notificationIso, parsedUsefulLife);
            if (computed) {
                return {
                    expiryDate: computed,
                    expiryBasis: 'RELATIVE_FROM_NOTIFICATION',
                    renewable,
                    anchorKind: 'NOTIFICATION',
                };
            }
        }
    }

    if (textDuration) {
        const effectiveAnchor = textDuration.anchorKind ?? anchorKind;
        if (textDuration.fromNotification || effectiveAnchor === 'NOTIFICATION') {
            if (notificationIso) {
                const computed =
                    textDuration.unit === 'months'
                        ? addMonthsPreservingEnd(notificationIso, textDuration.amount)
                        : addYearsPreservingLeap(notificationIso, textDuration.amount);
                if (computed) {
                    return {
                        expiryDate: computed,
                        expiryBasis: 'RELATIVE_FROM_NOTIFICATION',
                        renewable,
                        anchorKind: 'NOTIFICATION',
                    };
                }
            }
        } else if (effectiveAnchor === 'INSCRIPTION') {
            if (inscriptionIso) {
                const computed =
                    textDuration.unit === 'months'
                        ? addMonthsPreservingEnd(inscriptionIso, textDuration.amount)
                        : addYearsPreservingLeap(inscriptionIso, textDuration.amount);
                if (computed) {
                    return {
                        expiryDate: computed,
                        expiryBasis: 'COMPUTED_FROM_USEFUL_LIFE',
                        renewable,
                        anchorKind: 'INSCRIPTION',
                    };
                }
            }
        } else {
            const baseIso =
                effectiveAnchor === 'SIGNING'
                    ? signingIso ?? resolutionIso ?? notificationIso
                    : resolutionIso ?? signingIso ?? notificationIso;
            if (baseIso) {
                const computed =
                    textDuration.unit === 'months'
                        ? addMonthsPreservingEnd(baseIso, textDuration.amount)
                        : addYearsPreservingLeap(baseIso, textDuration.amount);
                if (computed) {
                    return {
                        expiryDate: computed,
                        expiryBasis:
                            !resolutionIso && !signingIso && notificationIso
                                ? 'RELATIVE_FROM_NOTIFICATION'
                                : 'COMPUTED_FROM_USEFUL_LIFE',
                        renewable,
                        anchorKind:
                            effectiveAnchor ??
                            (resolutionIso ? 'RESOLUTION' : signingIso ? 'SIGNING' : 'NOTIFICATION'),
                    };
                }
            }
        }
    }

    return {
        expiryDate: null,
        expiryBasis: 'UNVERIFIED',
        renewable,
        ...(anchorKind ? { anchorKind } : {}),
    };
}

export interface ParseChileanDecimalOptions {
    decimalMode?: 'EXACT_DECIMAL' | 'CHILEAN_THOUSANDS';
    /** Retrocompatibilidad con `allowThousandsDot: false` (equivale a `decimalMode: 'EXACT_DECIMAL'`) */
    allowThousandsDot?: boolean;
}

/**
 * Parsea números decimales y enteros en notación chilena e internacional sin perder decimales:
 * - `"12.5"` -> `12.5`
 * - `"12,5"` -> `12.5`
 * - `"1.250,5"` -> `1250.5`
 * - `"6.971.234"` -> `6971234`
 * - `"880"` -> `880`
 * - `"5.200"` con `{ decimalMode: 'EXACT_DECIMAL' }` -> `5.2` (evita corrupción ×1000)
 */
export function parseChileanDecimalNumber(
    raw: unknown,
    opts?: ParseChileanDecimalOptions
): number | null {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw : null;
    }
    if (typeof raw !== 'string') return null;

    const trimmed = raw.replace(/\u00a0/g, ' ').trim();
    if (!trimmed) return null;

    if (!/^[+-]?\d+(?:[.,]\d+)*$/.test(trimmed)) {
        return null;
    }

    const sign = trimmed.startsWith('-') ? '-' : '';
    const unsigned = trimmed.replace(/^[+-]/, '');

    const hasDot = unsigned.includes('.');
    const hasComma = unsigned.includes(',');
    const exactDecimal =
        opts?.decimalMode === 'EXACT_DECIMAL' ||
        (opts?.decimalMode === undefined && opts?.allowThousandsDot === false);

    let normalizedNumeric: string;

    if (hasDot && hasComma) {
        const lastDot = unsigned.lastIndexOf('.');
        const lastComma = unsigned.lastIndexOf(',');
        if (lastComma > lastDot) {
            // Formato chileno / europeo: puntos de miles, coma decimal ("1.250,5")
            normalizedNumeric = unsigned.replace(/\./g, '').replace(',', '.');
        } else {
            // Formato anglosajón: comas de miles, punto decimal ("1,250.5")
            normalizedNumeric = unsigned.replace(/,/g, '');
        }
    } else if (hasComma) {
        const parts = unsigned.split(',');
        if (parts.length === 2) {
            // En Chile, una única coma es siempre separador decimal ("12,5", "12,500")
            normalizedNumeric = `${parts[0]}.${parts[1]}`;
        } else {
            // Múltiples comas: separador de miles US ("1,250,000")
            const validGrouping =
                parts[0].length >= 1 &&
                parts[0].length <= 3 &&
                parts.slice(1).every((g) => g.length === 3);
            if (!validGrouping) return null;
            normalizedNumeric = parts.join('');
        }
    } else if (hasDot) {
        const parts = unsigned.split('.');
        if (parts.length === 2) {
            const [intPart, fracPart] = parts;
            // En modo EXACT_DECIMAL (o entero "0", >3 dígitos enteros, o fracción != 3 dígitos) => decimal exacto
            if (exactDecimal || intPart === '0' || intPart.length > 3 || fracPart.length !== 3) {
                normalizedNumeric = unsigned;
            } else {
                // Exactamente 1..3 dígitos no cero + punto + 3 dígitos exactos (ej. "1.250", "350.000") => miles chilenos
                normalizedNumeric = `${intPart}${fracPart}`;
            }
        } else {
            // Múltiples puntos ("6.971.234"): validar agrupación de miles de 3 dígitos
            const validGrouping =
                parts[0].length >= 1 &&
                parts[0].length <= 3 &&
                parts.slice(1).every((g) => g.length === 3);
            if (!validGrouping) return null;
            normalizedNumeric = parts.join('');
        }
    } else {
        normalizedNumeric = unsigned;
    }

    const value = Number(`${sign}${normalizedNumeric}`);
    return Number.isFinite(value) ? value : null;
}
