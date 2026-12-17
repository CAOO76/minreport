/**
 * MINREPORT — PARSER DETERMINISTA DE FECHAS LEGALES Y NÚMEROS CHILENOS
 *
 * Implementación TypeScript pura (cero dependencias externas) para:
 * - Fechas legales en español chileno (dígitos, palabras, separadores ISO/CL).
 * - Cómputo de plazos en años/meses preservando años bisiestos y fin de mes (Art. 48 Código Civil).
 * - Derivación trazable de vigencia de instrumentos mineros (`expiryDate` + `expiryBasis`).
 * - Normalización determinista de decimales chilenos vs separadores de miles.
 */

export type ChileanExpiryBasis =
    | 'EXPLICIT_DATE'
    | 'COMPUTED_FROM_USEFUL_LIFE'
    | 'RELATIVE_FROM_NOTIFICATION'
    | 'UNVERIFIED';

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

export function isLeapYear(year: number): boolean {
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
 * Convierte un numeral español (0..9999) a entero. Retorna `null` si algún token no es numeral válido.
 */
function parseSpanishInteger(rawPhrase: string): number | null {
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
 * Parsea fechas en formato ISO (`YYYY-MM-DD`), chileno (`DD-MM-YYYY`, `DD/MM/YYYY`),
 * o texto legal español chileno con dígitos o palabras (`"7 de febrero de 2023"`,
 * `"siete de febrero de dos mil veintitrés"`).
 */
export function parseChileanDateToIso(raw: unknown): string | null {
    if (raw instanceof Date) {
        if (!Number.isFinite(raw.getTime())) return null;
        return formatValidIsoDate(raw.getUTCFullYear(), raw.getUTCMonth() + 1, raw.getUTCDate());
    }

    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    // 1. ISO YYYY-MM-DD (con o sin componente horaria T...)
    const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/.exec(trimmed);
    if (isoMatch) {
        return formatValidIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    }

    // 2. Formato numérico chileno DD-MM-YYYY / DD/MM/YYYY / DD.MM.YYYY
    const clNumericMatch = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/.exec(trimmed);
    if (clNumericMatch) {
        return formatValidIsoDate(
            Number(clNumericMatch[3]),
            Number(clNumericMatch[2]),
            Number(clNumericMatch[1])
        );
    }

    // 3. Formato corto con mes abreviado o nombre: "07 feb 2023", "7-feb-2023"
    const normalized = stripAccentsLower(trimmed)
        .replace(/\u00a0/g, ' ')
        .replace(/[°º]/g, '')
        .replace(/\s+/g, ' ')
        .replace(/[.,;]+$/g, '')
        .trim();

    const shortMonthMatch = /^(\d{1,2})[\s\-/]+([a-z]{3,10})[\s\-/]+(\d{4})$/.exec(normalized);
    if (shortMonthMatch) {
        const month = SPANISH_MONTHS[shortMonthMatch[2]];
        if (month) {
            return formatValidIsoDate(
                Number(shortMonthMatch[3]),
                month,
                Number(shortMonthMatch[1])
            );
        }
    }

    // 4. Texto legal español chileno (dígitos o palabras):
    //    Ej: "7 de febrero de 2023", "07 de febrero del 2023",
    //        "siete de febrero de dos mil veintitrés",
    //        "a veintinueve dias del mes de diciembre de dos mil veintidos"
    const monthNamesPattern = Object.keys(SPANISH_MONTHS).join('|');
    const spanishRegex = new RegExp(
        `^(?:.*?(?:,|\\ba\\b)\\s+)?(.+?)\\s+(?:dias\\s+del\\s+mes\\s+de|de)\\s+(${monthNamesPattern})\\s+(?:de(?:l)?(?:\\s+ano)?)\\s+(.+?)$`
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
            return formatValidIsoDate(year, month, day);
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

interface RelativeDurationMatch {
    amount: number;
    unit: 'years' | 'months';
    fromNotification: boolean;
}

function extractRelativeDurationFromText(rawText?: string | null): RelativeDurationMatch | null {
    if (typeof rawText !== 'string' || !rawText.trim()) return null;
    const norm = stripAccentsLower(rawText).replace(/\s+/g, ' ').trim();

    const numberTokenPattern =
        '(\\d+(?:[.,]\\d+)?|un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieciseis|diecisiete|dieciocho|diecinueve|veinte|veinticuatro|treinta)';

    // 1. Plazo explícito contado desde la notificación
    const notifRegex = new RegExp(
        `${numberTokenPattern}\\s+(anos?|mes(?:es)?)\\s+(?:contad[oa]s?\\s+)?(?:desde|a\\s+contar\\s+de|a\\s+partir\\s+de)\\s+(?:la\\s+)?(?:fecha\\s+de\\s+)?(?:su\\s+)?notificacion`
    );
    const notifMatch = notifRegex.exec(norm);
    if (notifMatch) {
        const parsedAmount =
            parseChileanDecimalNumber(notifMatch[1]) ?? parseSpanishInteger(notifMatch[1]);
        if (parsedAmount !== null && parsedAmount > 0 && parsedAmount <= 200) {
            const unit = notifMatch[2].startsWith('mes') ? 'months' : 'years';
            return { amount: parsedAmount, unit, fromNotification: true };
        }
    }

    // 2. Vida útil / vigencia / duración en años o meses
    const lifeRegex = new RegExp(
        `(?:vida\\s+util(?:\\s+estimada)?|plazo\\s+de\\s+vigencia|vigencia|duracion)(?:\\s+(?:de|del\\s+proyecto\\s+de|estimada\\s+de))?\\s+${numberTokenPattern}\\s+(anos?|mes(?:es)?)`
    );
    const lifeMatch = lifeRegex.exec(norm);
    if (lifeMatch) {
        const parsedAmount =
            parseChileanDecimalNumber(lifeMatch[1]) ?? parseSpanishInteger(lifeMatch[1]);
        if (parsedAmount !== null && parsedAmount > 0 && parsedAmount <= 200) {
            const unit = lifeMatch[2].startsWith('mes') ? 'months' : 'years';
            const fromNotification =
                /desde\s+(?:la\s+)?notificacion/.test(norm) &&
                !/vida\s+util/.test(lifeMatch[0]);
            return { amount: parsedAmount, unit, fromNotification };
        }
    }

    // 3. Genérico: "<N> años contados desde la presente resolución"
    const resRegex = new RegExp(
        `${numberTokenPattern}\\s+(anos?|mes(?:es)?)\\s+(?:contad[oa]s?\\s+)?(?:desde|a\\s+contar\\s+de|a\\s+partir\\s+de)\\s+(?:la\\s+)?(?:fecha\\s+de\\s+)?(?:la\\s+)?(?:presente\\s+)?resolucion`
    );
    const resMatch = resRegex.exec(norm);
    if (resMatch) {
        const parsedAmount =
            parseChileanDecimalNumber(resMatch[1]) ?? parseSpanishInteger(resMatch[1]);
        if (parsedAmount !== null && parsedAmount > 0 && parsedAmount <= 200) {
            const unit = resMatch[2].startsWith('mes') ? 'months' : 'years';
            return { amount: parsedAmount, unit, fromNotification: false };
        }
    }

    return null;
}

/**
 * Deriva la fecha de vencimiento de un instrumento SERNAGEOMIN / legal priorizando:
 * 1) `explicitExpiryDate` válida (`EXPLICIT_DATE`)
 * 2) `notificationDate` o `resolutionDate` + `usefulLifeYears`
 * 3) Plazo relativo detectado en `rawText` ("vida útil de 3 años", "5 años contados desde la notificación")
 * 4) `UNVERIFIED` si no existe base verificable.
 */
export function deriveInstrumentExpiryDate(input: {
    explicitExpiryDate?: unknown;
    resolutionDate?: unknown;
    notificationDate?: unknown;
    usefulLifeYears?: unknown;
    rawText?: string | null;
}): {
    expiryDate: string | null;
    expiryBasis: ChileanExpiryBasis;
} {
    const explicitIso = parseChileanDateToIso(input.explicitExpiryDate);
    if (explicitIso) {
        return {
            expiryDate: explicitIso,
            expiryBasis: 'EXPLICIT_DATE',
        };
    }

    const resolutionIso = parseChileanDateToIso(input.resolutionDate);
    const notificationIso = parseChileanDateToIso(input.notificationDate);

    const parsedUsefulLife = parseChileanDecimalNumber(input.usefulLifeYears);
    const textDuration = extractRelativeDurationFromText(input.rawText);

    if (parsedUsefulLife !== null && parsedUsefulLife > 0 && parsedUsefulLife <= 200) {
        const prefersNotification =
            Boolean(notificationIso) &&
            (textDuration?.fromNotification === true ||
                (!resolutionIso &&
                    typeof input.rawText === 'string' &&
                    /notificaci[oó]n/i.test(input.rawText)));

        if (prefersNotification && notificationIso) {
            const computed = addYearsPreservingLeap(notificationIso, parsedUsefulLife);
            if (computed) {
                return {
                    expiryDate: computed,
                    expiryBasis: 'RELATIVE_FROM_NOTIFICATION',
                };
            }
        }

        if (resolutionIso) {
            const computed = addYearsPreservingLeap(resolutionIso, parsedUsefulLife);
            if (computed) {
                return {
                    expiryDate: computed,
                    expiryBasis: 'COMPUTED_FROM_USEFUL_LIFE',
                };
            }
        }

        if (notificationIso) {
            const computed = addYearsPreservingLeap(notificationIso, parsedUsefulLife);
            if (computed) {
                return {
                    expiryDate: computed,
                    expiryBasis: 'RELATIVE_FROM_NOTIFICATION',
                };
            }
        }
    }

    if (textDuration) {
        if (textDuration.fromNotification) {
            if (notificationIso) {
                const computed =
                    textDuration.unit === 'months'
                        ? addMonthsPreservingEnd(notificationIso, textDuration.amount)
                        : addYearsPreservingLeap(notificationIso, textDuration.amount);
                if (computed) {
                    return {
                        expiryDate: computed,
                        expiryBasis: 'RELATIVE_FROM_NOTIFICATION',
                    };
                }
            }
        } else {
            const baseIso = resolutionIso ?? notificationIso;
            if (baseIso) {
                const computed =
                    textDuration.unit === 'months'
                        ? addMonthsPreservingEnd(baseIso, textDuration.amount)
                        : addYearsPreservingLeap(baseIso, textDuration.amount);
                if (computed) {
                    return {
                        expiryDate: computed,
                        expiryBasis:
                            !resolutionIso && notificationIso
                                ? 'RELATIVE_FROM_NOTIFICATION'
                                : 'COMPUTED_FROM_USEFUL_LIFE',
                    };
                }
            }
        }
    }

    return {
        expiryDate: null,
        expiryBasis: 'UNVERIFIED',
    };
}

/**
 * Parsea números decimales y enteros en notación chilena e internacional sin perder decimales:
 * - `"12.5"` -> `12.5`
 * - `"12,5"` -> `12.5`
 * - `"1.250,5"` -> `1250.5`
 * - `"6.971.234"` -> `6971234`
 * - `"880"` -> `880`
 */
export function parseChileanDecimalNumber(raw: unknown): number | null {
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
            // Si el entero es "0", más de 3 dígitos enteros, o fracción != 3 dígitos ("12.5", "12.50", "-23.6509") => decimal
            if (intPart === '0' || intPart.length > 3 || fracPart.length !== 3) {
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
