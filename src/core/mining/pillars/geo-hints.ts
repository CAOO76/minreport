import {
    type DynamicContractFact,
    type DynamicExtractedDeadline,
} from '../../../contracts/mining-projects.contracts';
import * as wgs84ProjectionModule from '../../geo/wgs84UtmProjection';
import { parseChileanUtmString } from '../../geo/wgs84UtmProjection';
import {
    clampPageNumber,
    coerceNumberValue,
    coerceOptionalString,
    isPlainObjectRecord,
    recordTruncatedCollection,
    stripAccentsUpper,
} from './coercers';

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

