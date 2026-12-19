import { db } from '../../config/firebase';
import { env } from '../../config/env';
import { resolveGoogleMapsApiKey } from '../../config/secrets';
import { CanonicalGeoFixSchema } from '../../contracts/geo.contracts';
import {
    CriticalPoiItemSchema,
    SiteGeoIntelligenceSchema,
    type CriticalPoiCategory,
    type CriticalPoiItem,
    type KmzGeometrySummary,
    type SiteGeoIntelligence,
    type SiteGeoPrecision,
} from '../../contracts/mining-projects.contracts';
import {
    buildCanonicalGeoFix,
    parseChileanUtmString,
    utmToWgs84WithDatum,
    wgs84ToUtm,
    type ChileanGeodeticDatum,
} from './wgs84UtmProjection';
import { haversineDistanceM } from './gisMeasurementKernel';
import {
    CHILE_EMERGENCY_NUMBERS,
    findNearestDeisHealthFacilities,
    findNearestEnamiFacilities,
    haversineDistanceKm,
    queryCneDieselStationsNearby,
    resolveCompetentSernageominOffice,
} from './chileReferenceDatasets';

/**
 * SITE GEO INTELLIGENCE SERVICE — MOTOR GEO-INTELIGENTE SOBERANO (southamerica-west1)
 *
 * Proxy 100% Server-Side bajo Ley N° 21.719 (Zero PII):
 * - Hacia Google Maps Platform y CNE solo viajan coordenadas anónimas (`lat, lng`), jamás RUT,
 *   razón social, nombres de faena ni metadatos contractuales.
 * - FinOps estricto:
 *   1. `X-Goog-FieldMask` obligatorio en Google Places API (New) y Routes API.
 *   2. Place Details (teléfono/horario) solo en top 1–2 resultados por categoría crítica.
 *   3. Caché determinista de 30 días en `project_profiles/{projectId}/geo_intelligence/current`.
 * - Degradación honesta sin alucinaciones: si no hay API Key o falla red externa, degrada a
 *   catálogo soberano Chile (SERNAGEOMIN, ENAMI) + estimación geodésica `HAVERSINE_ESTIMATE`.
 */

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 días
const WEATHER_CACHE_MAX_AGE_MS = 60 * 60 * 1000; // 60 minutos (clima vivo reside en SiteEnvironmentalOperationsService)
export const GEO_CACHE_SCHEMA_VERSION = 4;
const HEAVY_VEHICLE_TIME_FACTOR = 1.25;
const UNPAVED_APPROACH_THRESHOLD_KM = 0.8;

const CATEGORY_DISPLAY_ORDER: Record<CriticalPoiCategory, number> = {
    HEALTH_URGENCY: 0,
    FIRE_RESCUE: 1,
    POLICE: 2,
    SERNAGEOMIN: 3,
    FUEL_DIESEL: 4,
    NEAREST_LOCALITY: 5,
    ENAMI_BUYER: 6,
};

const WORD_BOUNDARY_PLACE_TOKENS = new Set(['sar', 'ist', 'spa', 'pdi', 'jlc']);

function matchesPlaceKeyword(normName: string, keyword: string): boolean {
    if (WORD_BOUNDARY_PLACE_TOKENS.has(keyword)) {
        return new RegExp(`(^|[^a-z0-9])${keyword}([^a-z0-9]|$)`).test(normName);
    }
    return normName.includes(keyword);
}

/**
 * Valida calidad semántica de resultados Google Places para evitar ruido comercial o administrativo
 * (ej. kinesiología, clínicas dentales, CAVAS, museos, lubricentros) en categorías críticas de faena.
 */
export function isValidOperationalGooglePlace(name: string, category: CriticalPoiCategory): boolean {
    const norm = normalizeGeoText(name);
    if (!norm) return false;

    switch (category) {
        case 'HEALTH_URGENCY': {
            const required = [
                'hospital',
                'clinica',
                'cesfam',
                'sapu',
                'sar',
                'posta',
                'urgencia',
                'mutual',
                'achs',
                'ist',
                'cruz roja',
                'centro medico',
                'samu',
                'consultorio',
                'asistencia publica',
            ];
            const rejected = [
                'kinesio',
                'dental',
                'odontolog',
                'oftalmo',
                'veterin',
                'estetic',
                'psicolog',
                'podolog',
                'spa',
                'farmacia',
                'optica',
                'laboratorio',
                'terapia',
                'masaje',
                'peluqueria',
            ];
            return (
                required.some((kw) => matchesPlaceKeyword(norm, kw)) &&
                !rejected.some((kw) => matchesPlaceKeyword(norm, kw))
            );
        }
        case 'POLICE': {
            const required = [
                'carabineros',
                'comisaria',
                'reten',
                'tenencia',
                'subcomisaria',
                'prefectura',
                'cuartel',
                'policia',
                'pdi',
            ];
            const rejected = [
                'cavas',
                'victimas',
                'delitos sexuales',
                'museo',
                'escuela',
                'club',
                'bienestar',
                'juzgado',
                'fiscalia',
                'caja',
                'hospital',
            ];
            return (
                required.some((kw) => matchesPlaceKeyword(norm, kw)) &&
                !rejected.some((kw) => matchesPlaceKeyword(norm, kw))
            );
        }
        case 'FIRE_RESCUE': {
            const required = ['bombero', 'compania', 'cuartel', 'rescate', 'brigada'];
            const rejected = ['museo', 'club', 'restaurant', 'cafeteria'];
            return (
                required.some((kw) => matchesPlaceKeyword(norm, kw)) &&
                !rejected.some((kw) => matchesPlaceKeyword(norm, kw))
            );
        }
        case 'FUEL_DIESEL': {
            const allowedBrandsOrTypes = [
                'copec',
                'shell',
                'petrobras',
                'aramco',
                'enex',
                'terpel',
                'jlc',
                'estacion de servicio',
                'servicentro',
                'combustible',
                'bencinera',
            ];
            if (allowedBrandsOrTypes.some((kw) => matchesPlaceKeyword(norm, kw))) {
                return true;
            }
            const rejected = ['lubricentro', 'vulcanizacion', 'lavado', 'taller', 'repuesto', 'ferreteria'];
            return !rejected.some((kw) => matchesPlaceKeyword(norm, kw));
        }
        default:
            return true;
    }
}

/**
 * Filtra POIs críticos por proximidad operativa relativa a la mejor opción de cada categoría,
 * evitando arrastrar servicios de otras ciudades lejanas (ej. Taltal o Tocopilla desde Antofagasta).
 */
export function filterPoisByOperationalProximity(pois: CriticalPoiItem[]): CriticalPoiItem[] {
    if (!Array.isArray(pois) || pois.length === 0) return [];

    const byCategory = new Map<CriticalPoiCategory, CriticalPoiItem[]>();
    for (const poi of pois) {
        const list = byCategory.get(poi.category);
        if (list) {
            list.push(poi);
        } else {
            byCategory.set(poi.category, [poi]);
        }
    }

    const sortedCategories = Array.from(byCategory.keys()).sort(
        (a, b) => (CATEGORY_DISPLAY_ORDER[a] ?? 99) - (CATEGORY_DISPLAY_ORDER[b] ?? 99)
    );

    const filtered: CriticalPoiItem[] = [];
    for (const category of sortedCategories) {
        const group = [...(byCategory.get(category) ?? [])].sort((a, b) => {
            const da =
                typeof a.distanceKm === 'number' && Number.isFinite(a.distanceKm)
                    ? a.distanceKm
                    : Number.POSITIVE_INFINITY;
            const db =
                typeof b.distanceKm === 'number' && Number.isFinite(b.distanceKm)
                    ? b.distanceKm
                    : Number.POSITIVE_INFINITY;
            if (da !== db) return da - db;
            const ta =
                typeof a.durationMin === 'number' && Number.isFinite(a.durationMin)
                    ? a.durationMin
                    : Number.POSITIVE_INFINITY;
            const tb =
                typeof b.durationMin === 'number' && Number.isFinite(b.durationMin)
                    ? b.durationMin
                    : Number.POSITIVE_INFINITY;
            return ta - tb;
        });

        if (group.length === 0) continue;

        if (category === 'SERNAGEOMIN' || category === 'NEAREST_LOCALITY') {
            filtered.push(group[0]);
            continue;
        }

        const first = group[0];
        filtered.push(first);

        const d1 =
            typeof first.distanceKm === 'number' && Number.isFinite(first.distanceKm)
                ? first.distanceKm
                : null;
        if (d1 === null) continue;

        let maxCount = 2;
        let maxAllowedKm = d1;
        if (category === 'HEALTH_URGENCY') {
            maxCount = 2;
            maxAllowedKm =
                d1 <= 60
                    ? Math.min(80, Math.max(d1 * 2.5, d1 + 35))
                    : d1 + 35;
        } else if (category === 'FIRE_RESCUE' || category === 'POLICE') {
            maxCount = 2;
            maxAllowedKm =
                d1 <= 60
                    ? Math.min(60, Math.max(d1 * 2.5, d1 + 25))
                    : d1 + 25;
        } else if (category === 'FUEL_DIESEL') {
            maxCount = 3;
            maxAllowedKm =
                d1 <= 80
                    ? Math.min(80, Math.max(d1 * 2.5, d1 + 25))
                    : d1 + 25;
        } else if (category === 'ENAMI_BUYER') {
            maxCount = 2;
            maxAllowedKm = Math.min(120, Math.max(d1 * 2.0, d1 + 50));
        }

        let keptCount = 1;
        for (let i = 1; i < group.length && keptCount < maxCount; i++) {
            const candidate = group[i];
            const di =
                typeof candidate.distanceKm === 'number' && Number.isFinite(candidate.distanceKm)
                    ? candidate.distanceKm
                    : null;
            if (di !== null && di <= maxAllowedKm) {
                filtered.push(candidate);
                keptCount += 1;
            }
        }
    }

    return filtered;
}

async function queryCneDieselStationsAdaptive(
    lat: number,
    lng: number,
    limit: number = 3
): Promise<Awaited<ReturnType<typeof queryCneDieselStationsNearby>>> {
    for (const radiusKm of [60, 100, 150]) {
        const stations = await queryCneDieselStationsNearby({
            lat,
            lng,
            maxRadiusKm: radiusKm,
            limit,
        });
        if (stations.length > 0) {
            return stations;
        }
    }
    return [];
}

const CHILE_COMMUNE_CENTROIDS: ReadonlyArray<{
    aliases: string[];
    commune: string;
    region: string;
    lat: number;
    lng: number;
}> = [
    { aliases: ['arica'], commune: 'Arica', region: 'Región de Arica y Parinacota', lat: -18.4783, lng: -70.3126 },
    { aliases: ['iquique', 'alto hospicio'], commune: 'Iquique', region: 'Región de Tarapacá', lat: -20.2133, lng: -70.1503 },
    { aliases: ['pozo almonte', 'pica', 'huara'], commune: 'Pozo Almonte', region: 'Región de Tarapacá', lat: -20.2588, lng: -69.7866 },
    { aliases: ['tocopilla', 'maria elena'], commune: 'Tocopilla', region: 'Región de Antofagasta', lat: -22.0920, lng: -70.1979 },
    { aliases: ['calama', 'ollague', 'san pedro de atacama'], commune: 'Calama', region: 'Región de Antofagasta', lat: -22.4567, lng: -68.9237 },
    { aliases: ['mejillones'], commune: 'Mejillones', region: 'Región de Antofagasta', lat: -23.1000, lng: -70.4500 },
    { aliases: ['sierra gorda'], commune: 'Sierra Gorda', region: 'Región de Antofagasta', lat: -22.8902, lng: -69.3183 },
    { aliases: ['antofagasta'], commune: 'Antofagasta', region: 'Región de Antofagasta', lat: -23.6509, lng: -70.3975 },
    { aliases: ['taltal'], commune: 'Taltal', region: 'Región de Antofagasta', lat: -25.4083, lng: -70.4833 },
    { aliases: ['chanaral', 'chañaral', 'el salado'], commune: 'Chañaral', region: 'Región de Atacama', lat: -26.3479, lng: -70.6224 },
    { aliases: ['diego de almagro', 'el salvador', 'inca de oro'], commune: 'Diego de Almagro', region: 'Región de Atacama', lat: -26.3910, lng: -70.0450 },
    { aliases: ['caldera'], commune: 'Caldera', region: 'Región de Atacama', lat: -27.0680, lng: -70.8190 },
    { aliases: ['copiapo', 'copiapó', 'paipote'], commune: 'Copiapó', region: 'Región de Atacama', lat: -27.3668, lng: -70.3322 },
    { aliases: ['tierra amarilla'], commune: 'Tierra Amarilla', region: 'Región de Atacama', lat: -27.4667, lng: -70.2667 },
    { aliases: ['vallenar', 'alto del carmen'], commune: 'Vallenar', region: 'Región de Atacama', lat: -28.5762, lng: -70.7594 },
    { aliases: ['freirina', 'huasco'], commune: 'Freirina', region: 'Región de Atacama', lat: -28.5082, lng: -71.0789 },
    { aliases: ['la higuera', 'la serena'], commune: 'La Serena', region: 'Región de Coquimbo', lat: -29.9027, lng: -71.2519 },
    { aliases: ['coquimbo'], commune: 'Coquimbo', region: 'Región de Coquimbo', lat: -29.9533, lng: -71.3395 },
    { aliases: ['andacollo'], commune: 'Andacollo', region: 'Región de Coquimbo', lat: -30.2286, lng: -71.0847 },
    { aliases: ['vicuna', 'vicuña', 'paihuano'], commune: 'Vicuña', region: 'Región de Coquimbo', lat: -30.0329, lng: -70.7127 },
    { aliases: ['ovalle', 'punitaqui', 'monte patria', 'rio hurtado'], commune: 'Ovalle', region: 'Región de Coquimbo', lat: -30.6011, lng: -71.1990 },
    { aliases: ['combarbala', 'combarbalá'], commune: 'Combarbalá', region: 'Región de Coquimbo', lat: -31.1783, lng: -71.0033 },
    { aliases: ['illapel', 'canela'], commune: 'Illapel', region: 'Región de Coquimbo', lat: -31.6327, lng: -71.1683 },
    { aliases: ['salamanca', 'los vilos'], commune: 'Salamanca', region: 'Región de Coquimbo', lat: -31.7789, lng: -70.9675 },
    { aliases: ['petorca', 'cabildo', 'la ligua'], commune: 'Cabildo', region: 'Región de Valparaíso', lat: -32.4264, lng: -71.0694 },
    { aliases: ['san felipe', 'putaendo', 'catemu', 'llay llay'], commune: 'San Felipe', region: 'Región de Valparaíso', lat: -32.7498, lng: -70.7258 },
    { aliases: ['los andes', 'calle larga', 'san esteban'], commune: 'Los Andes', region: 'Región de Valparaíso', lat: -32.8337, lng: -70.5983 },
    { aliases: ['valparaiso', 'valparaíso', 'vina del mar'], commune: 'Valparaíso', region: 'Región de Valparaíso', lat: -33.0472, lng: -71.6127 },
    { aliases: ['tiltil', 'til til', 'colina', 'lampa'], commune: 'Tiltil', region: 'Región Metropolitana de Santiago', lat: -33.0833, lng: -70.9333 },
    { aliases: ['santiago', 'san jose de maipo', 'melipilla', 'alhue'], commune: 'Santiago', region: 'Región Metropolitana de Santiago', lat: -33.4489, lng: -70.6693 },
    { aliases: ['rancagua', 'machali', 'requinoa', 'coya'], commune: 'Rancagua', region: "Región del Libertador General Bernardo O'Higgins", lat: -34.1708, lng: -70.7444 },
    { aliases: ['talca', 'curico', 'linares', 'maule'], commune: 'Talca', region: 'Región del Maule', lat: -35.4264, lng: -71.6554 },
    { aliases: ['concepcion', 'concepción', 'coronel', 'lota', 'arauco'], commune: 'Concepción', region: 'Región del Biobío', lat: -36.8201, lng: -73.0444 },
    { aliases: ['coyhaique', 'chile chico', 'aysen'], commune: 'Coyhaique', region: 'Región de Aysén', lat: -45.5712, lng: -72.0685 },
    { aliases: ['punta arenas', 'porvenir', 'magallanes'], commune: 'Punta Arenas', region: 'Región de Magallanes', lat: -53.1638, lng: -70.9171 },
];

export interface ResolveSiteCoordinatesInput {
    lat?: number | null;
    lng?: number | null;
    altitudeM?: number | null;
    utmCoordinate?: string | null;
    datum?: string | null;
    geoFixSource?: string | null;
    commune?: string | null;
    region?: string | null;
    kmzCentroid?: { lat: number; lng: number } | null;
}

export interface ComputeSiteGeoIntelligenceInput extends ResolveSiteCoordinatesInput {
    projectId: string;
    tenantId: string;
    datum?: string | null;
    kmzAsset?: KmzGeometrySummary | null;
    forceRefresh?: boolean;
}

interface RawPoiCandidate {
    id: string;
    googlePlaceId?: string;
    category: CriticalPoiCategory;
    name: string;
    subCategory?: string;
    address?: string;
    phone?: string;
    emergencyNumber?: string;
    lat: number;
    lng: number;
    sourceProvider: CriticalPoiItem['sourceProvider'];
    open24h?: boolean | null;
    dieselPriceClp?: number | null;
    needsPhoneDetail?: boolean;
}

function normalizeGeoText(raw?: string | null): string {
    return String(raw || '')
        .trim()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ');
}

function buildGoogleMapsDirectionsUrl(originLat: number, originLng: number, destLat: number, destLng: number): string {
    return `https://www.google.com/maps/dir/?api=1&origin=${originLat.toFixed(6)},${originLng.toFixed(6)}&destination=${destLat.toFixed(6)},${destLng.toFixed(6)}&travelmode=driving`;
}

function normalizeGeodeticDatum(rawDatum?: string | null): ChileanGeodeticDatum {
    const clean = String(rawDatum || '').trim();
    if (!clean) return 'WGS84';
    if (/\bPSAD[\s_-]*56\b|\bLA\s+CANOA\b|\b2487[89]\b/i.test(clean)) return 'PSAD56';
    if (/\bSAD[\s_-]*69\b|\b291[89][89]\b/i.test(clean)) return 'SAD69';
    if (/\bSIRGAS(?:[\s_-]*CHILE)?\b/i.test(clean)) return 'SIRGAS_CHILE';
    return 'WGS84';
}

/**
 * Parsea texto de coordenada UTM chilena (ej: `19J 356.789,12 mE 7.383.722,45 mN PSAD56`,
 * `Huso 19S E: 368412 N: 6971234 SAD69`, `E 368412 N 6971234 Huso 19`)
 * y la proyecta a WGS84 aplicando transformación geodésica 3D ECEF para PSAD56 / SAD69.
 */
export function parseUtmStringToWgs84(
    rawUtm?: string | null,
    options?: { datum?: string | null; region?: string | null }
): {
    lat: number;
    lng: number;
    datum: ChileanGeodeticDatum;
    zone: number;
    hemisphere: 'N' | 'S';
    eastingM: number;
    northingM: number;
} | null {
    const clean = String(rawUtm || '').trim();
    if (!clean) return null;

    const parsed = parseChileanUtmString(clean, options?.region);
    if (!parsed) return null;

    const hasExplicitDatum =
        /\b(?:PSAD[\s-]*56|LA\s+CANOA|SAD[\s-]*69|SIRGAS(?:[\s-]*CHILE)?|WGS[\s-]*84|EPSG[:\s]*(?:2487[89]|291[89][89]|32[67]\d{2}))\b/i.test(
            clean
        );
    const effectiveDatum: ChileanGeodeticDatum = hasExplicitDatum
        ? parsed.datum
        : normalizeGeodeticDatum(options?.datum);

    try {
        const pt = utmToWgs84WithDatum(
            parsed.eastingM,
            parsed.northingM,
            parsed.zone,
            parsed.hemisphere,
            effectiveDatum
        );
        if (pt.lat >= -57 && pt.lat <= -17 && pt.lng >= -76 && pt.lng <= -66) {
            return {
                lat: pt.lat,
                lng: pt.lng,
                datum: effectiveDatum,
                zone: parsed.zone,
                hemisphere: parsed.hemisphere,
                eastingM: parsed.eastingM,
                northingM: parsed.northingM,
            };
        }
    } catch {
        return null;
    }

    return null;
}

/**
 * Resuelve coordenadas WGS84 desde `kmzCentroid`, `lat/lng`, `utmCoordinate`,
 * o geocodificación de `commune`/`region` (Google Geocoding server-side + fallback soberano Chile),
 * determinando su nivel exacto de `precision` (`EXACT_KMZ | EXACT_UTM | EXACT_GPS | COMMUNE_CENTROID`).
 */
export async function resolveSiteCoordinates(
    input: ResolveSiteCoordinatesInput,
    mapsApiKey?: string | null
): Promise<{
    lat: number;
    lng: number;
    addressFormatted?: string | null;
    region?: string | null;
    commune?: string | null;
    source: string;
    precision: SiteGeoPrecision;
    sourceDatum?: ChileanGeodeticDatum;
} | null> {
    const hasValidLatLng =
        typeof input.lat === 'number' &&
        typeof input.lng === 'number' &&
        Number.isFinite(input.lat) &&
        Number.isFinite(input.lng) &&
        input.lat >= -80 &&
        input.lat <= 84 &&
        input.lng >= -180 &&
        input.lng <= 180;

    const hasValidKmzCentroid =
        Boolean(input.kmzCentroid) &&
        Number.isFinite(input.kmzCentroid!.lat) &&
        Number.isFinite(input.kmzCentroid!.lng) &&
        input.kmzCentroid!.lat >= -80 &&
        input.kmzCentroid!.lat <= 84 &&
        input.kmzCentroid!.lng >= -180 &&
        input.kmzCentroid!.lng <= 180;

    if (
        hasValidKmzCentroid &&
        (!hasValidLatLng ||
            haversineDistanceKm(
                input.lat!,
                input.lng!,
                input.kmzCentroid!.lat,
                input.kmzCentroid!.lng
            ) <= 0.1)
    ) {
        return {
            lat: input.kmzCentroid!.lat,
            lng: input.kmzCentroid!.lng,
            region: input.region || null,
            commune: input.commune || null,
            source: 'KMZ_CENTROID',
            precision: 'EXACT_KMZ',
        };
    }

    if (hasValidLatLng) {
        const normalizedGeoFixSource = String(input.geoFixSource || '').trim().toUpperCase();
        const precision: SiteGeoPrecision =
            normalizedGeoFixSource === 'EXACT_UTM' || normalizedGeoFixSource === 'UTM_PROJECTION'
                ? 'EXACT_UTM'
                : 'EXACT_GPS';
        return {
            lat: input.lat!,
            lng: input.lng!,
            region: input.region || null,
            commune: input.commune || null,
            source: 'PROJECT_GEOFIX',
            precision,
        };
    }

    if (input.utmCoordinate) {
        const parsedUtm = parseUtmStringToWgs84(input.utmCoordinate, {
            datum: input.datum,
            region: input.region,
        });
        if (parsedUtm) {
            return {
                lat: parsedUtm.lat,
                lng: parsedUtm.lng,
                region: input.region || null,
                commune: input.commune || null,
                source: 'UTM_PROJECTION',
                precision: 'EXACT_UTM',
                sourceDatum: parsedUtm.datum,
            };
        }
    }

    const commune = String(input.commune || '').trim();
    const region = String(input.region || '').trim();
    const queryText = [commune, region, 'Chile'].filter(Boolean).join(', ');
    if (!commune && !region) {
        return null;
    }

    // Geocodificación anónima por comuna/región (sin nombre de empresa ni faena)
    if (mapsApiKey && env.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'test') {
        try {
            const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
            url.searchParams.set('address', queryText);
            url.searchParams.set('components', 'country:CL');
            url.searchParams.set('language', 'es');
            url.searchParams.set('key', mapsApiKey);
            const res = await fetch(url.toString(), {
                method: 'GET',
                signal: AbortSignal.timeout(3500),
            });
            if (res.ok) {
                const json = (await res.json()) as {
                    status?: string;
                    results?: Array<{ formatted_address?: string; geometry?: { location?: { lat?: number; lng?: number } } }>;
                };
                const first = json.status === 'OK' && Array.isArray(json.results) ? json.results[0] : null;
                const lat = Number(first?.geometry?.location?.lat);
                const lng = Number(first?.geometry?.location?.lng);
                if (Number.isFinite(lat) && Number.isFinite(lng)) {
                    return {
                        lat,
                        lng,
                        addressFormatted: first?.formatted_address || queryText,
                        region: region || null,
                        commune: commune || null,
                        source: 'GOOGLE_GEOCODING_COMMUNE',
                        precision: 'COMMUNE_CENTROID',
                    };
                }
            }
        } catch {
            // Fallback a catálogo soberano comunal
        }
    }

    const normInput = normalizeGeoText(`${commune} ${region}`);
    const match = CHILE_COMMUNE_CENTROIDS.find(
        (c) =>
            c.aliases.some((alias) => normInput.includes(alias)) ||
            normInput.includes(normalizeGeoText(c.commune)) ||
            normInput.includes(normalizeGeoText(c.region))
    );
    if (match) {
        return {
            lat: match.lat,
            lng: match.lng,
            addressFormatted: `${match.commune}, ${match.region}, Chile`,
            region: region || match.region,
            commune: commune || match.commune,
            source: 'SOVEREIGN_CHILE_COMMUNE_CENTROID',
            precision: 'COMMUNE_CENTROID',
        };
    }

    return null;
}

function parseGoogleDurationSeconds(durationStr?: string | null): number | null {
    const clean = String(durationStr || '').trim();
    const m = clean.match(/^(\d+(?:\.\d+)?)s$/);
    if (!m) return null;
    const secs = Number(m[1]);
    return Number.isFinite(secs) && secs >= 0 ? secs : null;
}

async function fetchGoogleElevation(
    lat: number,
    lng: number,
    apiKey: string
): Promise<number | null> {
    try {
        const url = new URL('https://maps.googleapis.com/maps/api/elevation/json');
        url.searchParams.set('locations', `${lat.toFixed(6)},${lng.toFixed(6)}`);
        url.searchParams.set('key', apiKey);
        const res = await fetch(url.toString(), {
            method: 'GET',
            signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return null;
        const json = (await res.json()) as {
            status?: string;
            results?: Array<{ elevation?: number }>;
        };
        const rawElev = json.status === 'OK' ? Number(json.results?.[0]?.elevation) : NaN;
        if (!Number.isFinite(rawElev)) return null;
        return Math.round(rawElev);
    } catch {
        return null;
    }
}

async function fetchReverseAddressGoogle(
    lat: number,
    lng: number,
    apiKey: string
): Promise<{ addressFormatted: string | null; region: string | null; commune: string | null } | null> {
    try {
        const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
        url.searchParams.set('latlng', `${lat.toFixed(6)},${lng.toFixed(6)}`);
        url.searchParams.set('language', 'es');
        url.searchParams.set('key', apiKey);
        const res = await fetch(url.toString(), {
            method: 'GET',
            signal: AbortSignal.timeout(3500),
        });
        if (!res.ok) return null;
        const json = (await res.json()) as {
            status?: string;
            results?: Array<{
                formatted_address?: string;
                address_components?: Array<{ long_name?: string; types?: string[] }>;
            }>;
        };
        const first = json.status === 'OK' && Array.isArray(json.results) ? json.results[0] : null;
        if (!first) return null;
        const comps = Array.isArray(first.address_components) ? first.address_components : [];
        const findComp = (type: string) =>
            comps.find((c) => Array.isArray(c.types) && c.types.includes(type))?.long_name || null;
        return {
            addressFormatted: first.formatted_address || null,
            commune:
                findComp('administrative_area_level_3') ||
                findComp('locality') ||
                findComp('administrative_area_level_2'),
            region: findComp('administrative_area_level_1'),
        };
    } catch {
        return null;
    }
}

interface GooglePlaceLite {
    id: string;
    displayName?: { text?: string };
    formattedAddress?: string;
    location?: { latitude?: number; longitude?: number };
    primaryType?: string;
    types?: string[];
}

/**
 * Búsqueda Places API (New) con FieldMask Pro estricto (FinOps: cero campos Enterprise en search).
 */
async function searchPlacesNearbyPro(params: {
    lat: number;
    lng: number;
    includedTypes: string[];
    radiusMeters: number;
    maxResultCount: number;
    apiKey: string;
}): Promise<GooglePlaceLite[]> {
    try {
        const res = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': params.apiKey,
                'X-Goog-FieldMask':
                    'places.id,places.displayName,places.formattedAddress,places.location,places.primaryType,places.types',
            },
            body: JSON.stringify({
                includedTypes: params.includedTypes,
                maxResultCount: Math.max(1, Math.min(10, params.maxResultCount)),
                rankPreference: 'DISTANCE',
                languageCode: 'es',
                regionCode: 'CL',
                locationRestriction: {
                    circle: {
                        center: { latitude: params.lat, longitude: params.lng },
                        radius: Math.min(50000, Math.max(1000, params.radiusMeters)),
                    },
                },
            }),
            signal: AbortSignal.timeout(4500),
        });
        if (!res.ok) return [];
        const json = (await res.json()) as { places?: GooglePlaceLite[] };
        return Array.isArray(json.places) ? json.places : [];
    } catch {
        return [];
    }
}

async function searchPlacesTextPro(params: {
    lat: number;
    lng: number;
    textQuery: string;
    radiusMeters: number;
    maxResultCount: number;
    apiKey: string;
}): Promise<GooglePlaceLite[]> {
    try {
        const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': params.apiKey,
                'X-Goog-FieldMask':
                    'places.id,places.displayName,places.formattedAddress,places.location,places.primaryType,places.types',
            },
            body: JSON.stringify({
                textQuery: params.textQuery,
                maxResultCount: Math.max(1, Math.min(5, params.maxResultCount)),
                languageCode: 'es',
                regionCode: 'CL',
                locationBias: {
                    circle: {
                        center: { latitude: params.lat, longitude: params.lng },
                        radius: Math.min(50000, Math.max(1000, params.radiusMeters)),
                    },
                },
            }),
            signal: AbortSignal.timeout(4500),
        });
        if (!res.ok) return [];
        const json = (await res.json()) as { places?: GooglePlaceLite[] };
        return Array.isArray(json.places) ? json.places : [];
    } catch {
        return [];
    }
}

/**
 * Place Details mínimo (solo teléfono y horario 24h) limitado a los top 1–2 por categoría crítica.
 */
async function fetchPlacePhoneAndHours(
    placeId: string,
    apiKey: string
): Promise<{ phone?: string; open24h?: boolean | null }> {
    const cleanId = String(placeId || '').trim().replace(/^places\//, '');
    if (!cleanId) return {};
    try {
        const res = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(cleanId)}`, {
            method: 'GET',
            headers: {
                'X-Goog-Api-Key': apiKey,
                'X-Goog-FieldMask':
                    'nationalPhoneNumber,internationalPhoneNumber,regularOpeningHours.weekdayDescriptions',
            },
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return {};
        const json = (await res.json()) as {
            nationalPhoneNumber?: string;
            internationalPhoneNumber?: string;
            regularOpeningHours?: { weekdayDescriptions?: string[] };
        };
        const phone = (json.internationalPhoneNumber || json.nationalPhoneNumber || '').trim() || undefined;
        const descriptions = Array.isArray(json.regularOpeningHours?.weekdayDescriptions)
            ? json.regularOpeningHours!.weekdayDescriptions
            : [];
        const open24h =
            descriptions.length > 0
                ? descriptions.some((d) => /24\s*horas|open\s*24/i.test(String(d)))
                : null;
        return { phone, open24h };
    } catch {
        return {};
    }
}

interface RouteMatrixEntry {
    destinationIndex: number;
    distanceMeters?: number;
    durationSeconds?: number;
}

/**
 * Google Routes API — Compute Route Matrix con FieldMask estricto.
 */
async function computeGoogleRouteMatrix(
    origin: { lat: number; lng: number },
    destinations: Array<{ lat: number; lng: number }>,
    apiKey: string
): Promise<Map<number, RouteMatrixEntry>> {
    const map = new Map<number, RouteMatrixEntry>();
    if (destinations.length === 0) return map;

    try {
        const res = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': apiKey,
                'X-Goog-FieldMask': 'originIndex,destinationIndex,status,distanceMeters,duration',
            },
            body: JSON.stringify({
                origins: [
                    {
                        waypoint: {
                            location: { latLng: { latitude: origin.lat, longitude: origin.lng } },
                        },
                    },
                ],
                destinations: destinations.slice(0, 25).map((d) => ({
                    waypoint: {
                        location: { latLng: { latitude: d.lat, longitude: d.lng } },
                    },
                })),
                travelMode: 'DRIVE',
                routingPreference: 'TRAFFIC_UNAWARE',
            }),
            signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) return map;
        const rows = (await res.json()) as Array<{
            originIndex?: number;
            destinationIndex?: number;
            distanceMeters?: number;
            duration?: string;
            condition?: string;
        }>;
        if (!Array.isArray(rows)) return map;
        for (const row of rows) {
            const idx = Number(row.destinationIndex);
            if (!Number.isInteger(idx) || idx < 0) continue;
            const secs = parseGoogleDurationSeconds(row.duration);
            const dist = typeof row.distanceMeters === 'number' && Number.isFinite(row.distanceMeters)
                ? row.distanceMeters
                : undefined;
            if (dist !== undefined || secs !== undefined) {
                map.set(idx, {
                    destinationIndex: idx,
                    distanceMeters: dist,
                    durationSeconds: secs ?? undefined,
                });
            }
        }
    } catch {
        // Fallback a Haversine
    }
    return map;
}

export interface GoogleRouteResult {
    distanceMeters?: number;
    distanceKm?: number;
    durationSeconds?: number;
    durationMin?: number;
    heavyVehicleDurationMin?: number;
    encodedPolyline?: string;
    hasUnpavedApproachWarning?: boolean;
}

/**
 * Google Routes API — Compute Routes con soporte opcional de hasta 10 puntos intermedios,
 * FieldMask estricto, detección de desvío inicial en huella minera y tiempo para vehículo pesado.
 */
export async function computeGoogleRoute(
    origin: { lat: number; lng: number },
    destination: { lat: number; lng: number },
    intermediates: Array<{ lat: number; lng: number }> = [],
    apiKey: string
): Promise<GoogleRouteResult | null> {
    if (!apiKey) return null;
    try {
        const cleanIntermediates = Array.isArray(intermediates)
            ? intermediates
                  .filter(
                      (p) =>
                          p &&
                          Number.isFinite(p.lat) &&
                          Number.isFinite(p.lng) &&
                          p.lat >= -85.05112878 &&
                          p.lat <= 85.05112878 &&
                          p.lng >= -180 &&
                          p.lng <= 180
                  )
                  .slice(0, 10)
            : [];

        const body: Record<string, unknown> = {
            origin: {
                location: { latLng: { latitude: origin.lat, longitude: origin.lng } },
            },
            destination: {
                location: { latLng: { latitude: destination.lat, longitude: destination.lng } },
            },
            ...(cleanIntermediates.length > 0
                ? {
                      intermediates: cleanIntermediates.map((pt) => ({
                          location: { latLng: { latitude: pt.lat, longitude: pt.lng } },
                      })),
                  }
                : {}),
            travelMode: 'DRIVE',
            routingPreference: 'TRAFFIC_UNAWARE',
            polylineQuality: 'OVERVIEW',
            polylineEncoding: 'ENCODED_POLYLINE',
        };

        const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': apiKey,
                'X-Goog-FieldMask':
                    'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.startLocation',
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(4500),
        });
        if (!res.ok) return null;
        const json = (await res.json()) as {
            routes?: Array<{
                distanceMeters?: number;
                duration?: string;
                polyline?: { encodedPolyline?: string };
                legs?: Array<{ startLocation?: { latLng?: { latitude?: number; longitude?: number } } }>;
            }>;
        };
        const route = Array.isArray(json.routes) ? json.routes[0] : null;
        if (!route) return null;

        let hasUnpavedApproachWarning = false;
        const snappedStart = route.legs?.[0]?.startLocation?.latLng;
        if (
            typeof snappedStart?.latitude === 'number' &&
            typeof snappedStart?.longitude === 'number'
        ) {
            const snapOffsetKm = haversineDistanceKm(
                origin.lat,
                origin.lng,
                snappedStart.latitude,
                snappedStart.longitude
            );
            hasUnpavedApproachWarning = snapOffsetKm >= UNPAVED_APPROACH_THRESHOLD_KM;
        }

        const distanceMeters =
            typeof route.distanceMeters === 'number' && Number.isFinite(route.distanceMeters)
                ? route.distanceMeters
                : undefined;
        const durationSeconds = parseGoogleDurationSeconds(route.duration) ?? undefined;
        const distanceKm =
            distanceMeters !== undefined ? Math.round((distanceMeters / 1000) * 100) / 100 : undefined;
        const durationMin =
            durationSeconds !== undefined ? Math.max(1, Math.round(durationSeconds / 60)) : undefined;
        const heavyVehicleDurationMin =
            durationMin !== undefined
                ? Math.max(durationMin, Math.round(durationMin * HEAVY_VEHICLE_TIME_FACTOR))
                : undefined;

        return {
            distanceMeters,
            distanceKm,
            durationSeconds,
            durationMin,
            heavyVehicleDurationMin,
            encodedPolyline: route.polyline?.encodedPolyline || undefined,
            hasUnpavedApproachWarning,
        };
    } catch {
        return null;
    }
}

/**
 * Google Routes API — Compute Routes con FieldMask estricto para obtener polilínea codificada
 * y detectar desvío inicial de huella minera no mapeada.
 */
async function computeGoogleRoutePolyline(
    origin: { lat: number; lng: number },
    destination: { lat: number; lng: number },
    apiKey: string
): Promise<{
    distanceMeters?: number;
    durationSeconds?: number;
    encodedPolyline?: string;
    hasUnpavedApproachWarning?: boolean;
} | null> {
    return computeGoogleRoute(origin, destination, [], apiKey);
}

export interface GoogleElevationProfileSample {
    lat: number;
    lng: number;
    distM: number;
    elevationM: number;
    resolutionM: number | null;
}

export interface GoogleElevationProfileResult {
    samples: GoogleElevationProfileSample[];
    source: 'GOOGLE_ELEVATION' | 'UNAVAILABLE';
}

/**
 * Google Elevation API — Perfil de elevación sobre una trayectoria (2..50 vértices, 2..128 muestras).
 * Precisión de salida: 0.1 m. Degrada honestamente a `{ samples: [], source: 'UNAVAILABLE' }`.
 */
export async function fetchGoogleElevationProfile(
    points: Array<{ lat: number; lng: number }>,
    samples: number,
    apiKey: string
): Promise<GoogleElevationProfileResult> {
    if (!apiKey || !Array.isArray(points) || points.length < 2) {
        return { samples: [], source: 'UNAVAILABLE' };
    }

    const cleanPoints = points
        .filter(
            (p) =>
                p &&
                Number.isFinite(p.lat) &&
                Number.isFinite(p.lng) &&
                p.lat >= -85.05112878 &&
                p.lat <= 85.05112878 &&
                p.lng >= -180 &&
                p.lng <= 180
        )
        .slice(0, 50);

    if (cleanPoints.length < 2) {
        return { samples: [], source: 'UNAVAILABLE' };
    }

    const clampedSamples = Math.min(128, Math.max(2, Math.round(samples)));
    const pathParam = cleanPoints
        .map((p) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`)
        .join('|');

    try {
        const url = new URL('https://maps.googleapis.com/maps/api/elevation/json');
        url.searchParams.set('path', pathParam);
        url.searchParams.set('samples', String(clampedSamples));
        url.searchParams.set('key', apiKey);

        const res = await fetch(url.toString(), {
            method: 'GET',
            signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) {
            return { samples: [], source: 'UNAVAILABLE' };
        }

        const json = (await res.json()) as {
            status?: string;
            results?: Array<{
                elevation?: number;
                resolution?: number;
                location?: { lat?: number; lng?: number };
            }>;
        };

        if (json.status !== 'OK' || !Array.isArray(json.results) || json.results.length < 2) {
            return { samples: [], source: 'UNAVAILABLE' };
        }

        const outSamples: GoogleElevationProfileSample[] = [];
        let cumulativeDistM = 0;

        for (let i = 0; i < json.results.length; i++) {
            const row = json.results[i];
            const lat = Number(row?.location?.lat);
            const lng = Number(row?.location?.lng);
            const rawElev = Number(row?.elevation);
            if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(rawElev)) {
                return { samples: [], source: 'UNAVAILABLE' };
            }
            if (i > 0) {
                cumulativeDistM += haversineDistanceM(
                    { lat: outSamples[i - 1].lat, lng: outSamples[i - 1].lng },
                    { lat, lng }
                );
            }
            const rawResolution = Number(row?.resolution);
            outSamples.push({
                lat: Math.round(lat * 1_000_000) / 1_000_000,
                lng: Math.round(lng * 1_000_000) / 1_000_000,
                distM: Math.round(cumulativeDistM * 10) / 10,
                elevationM: Math.round(rawElev * 10) / 10,
                resolutionM:
                    Number.isFinite(rawResolution) && rawResolution >= 0
                        ? Math.round(rawResolution * 10) / 10
                        : null,
            });
        }

        return {
            samples: outSamples,
            source: 'GOOGLE_ELEVATION',
        };
    } catch {
        return { samples: [], source: 'UNAVAILABLE' };
    }
}

export class SiteGeoIntelligenceService {
    private static readonly GEO_INTEL_SUBCOLLECTION = 'geo_intelligence';
    private static readonly GEO_INTEL_DOC_ID = 'current';

    /**
     * Lee el snapshot vigente de inteligencia territorial desde Firestore si existe y no ha expirado.
     */
    public static async getCachedIntelligence(projectId: string): Promise<SiteGeoIntelligence | null> {
        try {
            const snap = await db
                .collection('project_profiles')
                .doc(projectId)
                .collection(this.GEO_INTEL_SUBCOLLECTION)
                .doc(this.GEO_INTEL_DOC_ID)
                .get();
            if (!snap.exists) return null;
            const raw = snap.data() as Record<string, unknown> | undefined;
            if (raw?.cacheVersion !== GEO_CACHE_SCHEMA_VERSION) {
                return null;
            }
            const parsed = SiteGeoIntelligenceSchema.safeParse(raw);
            if (!parsed.success) return null;
            const data = parsed.data;
            const isCentroid = data.precision === 'COMMUNE_CENTROID';
            const weatherStale =
                !data.computedAtMs || Date.now() - data.computedAtMs > WEATHER_CACHE_MAX_AGE_MS;
            return {
                ...data,
                hasExactLocation: !isCentroid,
                ...(isCentroid
                    ? {
                          elevationM: null,
                          hipobariaDs594Active: false,
                          weather: null,
                          criticalPois: [],
                          google3DTilesAvailable: false,
                      }
                    : weatherStale
                      ? { weather: null }
                      : {}),
            };
        } catch {
            return null;
        }
    }

    /**
     * Obtiene o recalcula la inteligencia territorial completa de una faena minera,
     * con caché determinista de 30 días en `project_profiles/{projectId}/geo_intelligence/current`.
     */
    public static async getOrComputeSiteIntelligence(
        input: ComputeSiteGeoIntelligenceInput
    ): Promise<SiteGeoIntelligence | null> {
        const mapsApiKey = await resolveGoogleMapsApiKey();
        const isTestMode = env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test';
        const effectiveGoogleKey = isTestMode ? null : mapsApiKey;

        const resolvedCoords = await resolveSiteCoordinates(
            {
                lat: input.lat,
                lng: input.lng,
                altitudeM: input.altitudeM,
                utmCoordinate: input.utmCoordinate,
                datum: input.datum,
                geoFixSource: input.geoFixSource,
                commune: input.commune,
                region: input.region,
                kmzCentroid: input.kmzCentroid ?? input.kmzAsset?.centroid ?? null,
            },
            effectiveGoogleKey
        );

        if (!resolvedCoords) {
            return null;
        }

        const nowMs = Date.now();
        const isCommuneCentroidOnly = resolvedCoords.precision === 'COMMUNE_CENTROID';
        // Normalizar coordenadas WGS84 a 6 decimales ANTES de proyectar UTM para eliminar deriva de ~8 cm entre backend y cliente
        const origin = {
            lat: Number(resolvedCoords.lat.toFixed(6)),
            lng: Number(resolvedCoords.lng.toFixed(6)),
        };

        // 1. Verificar caché determinista de 30 días (invalida si cambian coordenadas > 100 m, cambia precisión o forceRefresh)
        if (!input.forceRefresh) {
            const cached = await this.getCachedIntelligence(input.projectId);
            if (cached && cached.expiresAtMs > nowMs) {
                const coordDriftKm = haversineDistanceKm(
                    cached.coordinates.lat,
                    cached.coordinates.lng,
                    origin.lat,
                    origin.lng
                );
                if (coordDriftKm <= 0.1 && cached.precision === resolvedCoords.precision) {
                    const weatherStale =
                        !cached.computedAtMs || nowMs - cached.computedAtMs > WEATHER_CACHE_MAX_AGE_MS;
                    const updatedCached: SiteGeoIntelligence = {
                        ...cached,
                        hasExactLocation: !isCommuneCentroidOnly,
                        elevationM: isCommuneCentroidOnly ? null : cached.elevationM,
                        hipobariaDs594Active: isCommuneCentroidOnly ? false : cached.hipobariaDs594Active,
                        weather: isCommuneCentroidOnly || weatherStale ? null : cached.weather ?? null,
                        criticalPois: isCommuneCentroidOnly ? [] : cached.criticalPois,
                        google3DTilesAvailable: !isCommuneCentroidOnly && Boolean(mapsApiKey),
                        ...(input.kmzAsset !== undefined ? { kmzAsset: input.kmzAsset } : {}),
                    };
                    return updatedCached;
                }
            }
        }

        const utm = wgs84ToUtm(origin.lat, origin.lng);
        const sourcesUsed = new Set<string>(
            isCommuneCentroidOnly
                ? [
                      resolvedCoords.source,
                      'COMMUNE_CENTROID_ONLY',
                      'EMERGENCIES_BLOCKED_NO_EXACT_COORDS',
                  ]
                : ['DEIS_MINSAL_CATALOG', 'SERNAGEOMIN_CATALOG', 'ENAMI_CATALOG', resolvedCoords.source]
        );
        if (
            resolvedCoords.sourceDatum === 'PSAD56' ||
            resolvedCoords.sourceDatum === 'SAD69'
        ) {
            sourcesUsed.add(`DATUM_${resolvedCoords.sourceDatum}_TO_WGS84`);
        }

        // 2. Consultas paralelas anónimas (Elevation + Reverse Geocode + CNE Diésel + Google Places Pro)
        // Blindaje estricto COMMUNE_CENTROID: PROHIBIDO consultar elevación, clima, reverse geocode urbano o POIs sobre centroides comunales.
        // Clima vivo reside exclusivamente en SiteEnvironmentalOperationsService (sin almacenamiento stale 30d en geo_intelligence/current).
        const [
            googleElevationM,
            reverseGeo,
            cneStations,
            healthPlaces,
            firePlaces,
            policePlaces,
            fuelPlaces,
            localityPlaces,
        ] = await Promise.all([
            !isCommuneCentroidOnly && effectiveGoogleKey
                ? fetchGoogleElevation(origin.lat, origin.lng, effectiveGoogleKey)
                : Promise.resolve(null),
            !isCommuneCentroidOnly &&
            effectiveGoogleKey &&
            (!resolvedCoords.addressFormatted || !resolvedCoords.commune)
                ? fetchReverseAddressGoogle(origin.lat, origin.lng, effectiveGoogleKey)
                : Promise.resolve(null),
            !isCommuneCentroidOnly
                ? queryCneDieselStationsAdaptive(origin.lat, origin.lng, 3)
                : Promise.resolve([]),
            !isCommuneCentroidOnly && effectiveGoogleKey
                ? searchPlacesNearbyPro({
                      lat: origin.lat,
                      lng: origin.lng,
                      includedTypes: ['hospital'],
                      radiusMeters: 50000,
                      maxResultCount: 5,
                      apiKey: effectiveGoogleKey,
                  }).then(async (list) =>
                      list.length > 0
                          ? list
                          : searchPlacesTextPro({
                                lat: origin.lat,
                                lng: origin.lng,
                                textQuery: 'Hospital Urgencia CESFAM Posta Salud',
                                radiusMeters: 50000,
                                maxResultCount: 5,
                                apiKey: effectiveGoogleKey,
                            })
                  )
                : Promise.resolve([]),
            !isCommuneCentroidOnly && effectiveGoogleKey
                ? searchPlacesNearbyPro({
                      lat: origin.lat,
                      lng: origin.lng,
                      includedTypes: ['fire_station'],
                      radiusMeters: 50000,
                      maxResultCount: 5,
                      apiKey: effectiveGoogleKey,
                  }).then(async (list) =>
                      list.length > 0
                          ? list
                          : searchPlacesTextPro({
                                lat: origin.lat,
                                lng: origin.lng,
                                textQuery: 'Cuerpo de Bomberos',
                                radiusMeters: 50000,
                                maxResultCount: 5,
                                apiKey: effectiveGoogleKey,
                            })
                  )
                : Promise.resolve([]),
            !isCommuneCentroidOnly && effectiveGoogleKey
                ? searchPlacesNearbyPro({
                      lat: origin.lat,
                      lng: origin.lng,
                      includedTypes: ['police'],
                      radiusMeters: 50000,
                      maxResultCount: 5,
                      apiKey: effectiveGoogleKey,
                  }).then(async (list) =>
                      list.length > 0
                          ? list
                          : searchPlacesTextPro({
                                lat: origin.lat,
                                lng: origin.lng,
                                textQuery: 'Carabineros Comisaria Reten',
                                radiusMeters: 50000,
                                maxResultCount: 5,
                                apiKey: effectiveGoogleKey,
                            })
                  )
                : Promise.resolve([]),
            !isCommuneCentroidOnly && effectiveGoogleKey
                ? searchPlacesNearbyPro({
                      lat: origin.lat,
                      lng: origin.lng,
                      includedTypes: ['gas_station'],
                      radiusMeters: 50000,
                      maxResultCount: 5,
                      apiKey: effectiveGoogleKey,
                  })
                : Promise.resolve([]),
            Promise.resolve([] as GooglePlaceLite[]),
        ]);

        const finalRegion = resolvedCoords.region || reverseGeo?.region || null;
        const finalCommune = resolvedCoords.commune || reverseGeo?.commune || null;
        const finalAddress =
            resolvedCoords.addressFormatted ||
            reverseGeo?.addressFormatted ||
            ([finalCommune, finalRegion, 'Chile'].filter(Boolean).join(', ') || null);

        const elevationM = isCommuneCentroidOnly
            ? null
            : googleElevationM !== null
            ? googleElevationM
            : typeof input.altitudeM === 'number' && Number.isFinite(input.altitudeM)
            ? Math.round(input.altitudeM)
            : null;
        if (!isCommuneCentroidOnly && googleElevationM !== null) {
            sourcesUsed.add('GOOGLE_ELEVATION_API');
        }
        const hipobariaDs594Active = !isCommuneCentroidOnly && elevationM !== null && elevationM >= 3000;

        let filteredCriticalPois: CriticalPoiItem[] = [];

        if (!isCommuneCentroidOnly) {
            // 3. Consolidar candidatos crudos por categoría
            const candidates: RawPoiCandidate[] = [];

            const pushGooglePlaceCandidates = (
                places: GooglePlaceLite[],
                category: CriticalPoiCategory,
                maxKeep: number,
                emergencyNumber?: string,
                needsPhoneDetail: boolean = false
            ) => {
                if (places.length > 0) sourcesUsed.add('GOOGLE_PLACES_NEW');
                let kept = 0;
                for (const p of places) {
                    if (kept >= maxKeep) break;
                    const lat = Number(p.location?.latitude);
                    const lng = Number(p.location?.longitude);
                    const name = String(p.displayName?.text || '').trim();
                    if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
                    if (!isValidOperationalGooglePlace(name, category)) continue;
                    kept += 1;
                    candidates.push({
                        id: `${category.toLowerCase()}_${String(p.id || '').slice(0, 40) || `${lat.toFixed(4)}_${lng.toFixed(4)}`}`,
                        googlePlaceId: p.id,
                        category,
                        name,
                        subCategory: p.primaryType || undefined,
                        address: p.formattedAddress || undefined,
                        emergencyNumber,
                        lat,
                        lng,
                        sourceProvider: 'GOOGLE_PLACES',
                        needsPhoneDetail,
                    });
                }
            };

            pushGooglePlaceCandidates(healthPlaces, 'HEALTH_URGENCY', 2, CHILE_EMERGENCY_NUMBERS.SAMU, true);

            // Catálogo soberano DEIS / MINSAL Chile: complementar salud pública de urgencia si no está ya a < 0.5 km
            const nearestDeis = findNearestDeisHealthFacilities(origin.lat, origin.lng, 2);
            for (const deis of nearestDeis) {
                const alreadyCovered = candidates.some(
                    (c) =>
                        c.category === 'HEALTH_URGENCY' &&
                        haversineDistanceKm(c.lat, c.lng, deis.lat, deis.lng) < 0.5
                );
                if (!alreadyCovered) {
                    candidates.push({
                        id: deis.id,
                        category: 'HEALTH_URGENCY',
                        name: `${deis.name} [DEIS ${deis.deisCode}]`,
                        subCategory: deis.subCategory,
                        address: deis.address,
                        phone: deis.phone,
                        emergencyNumber: CHILE_EMERGENCY_NUMBERS.SAMU,
                        lat: deis.lat,
                        lng: deis.lng,
                        sourceProvider: 'DEIS_MINSAL',
                        open24h: deis.open24h,
                    });
                }
            }

            pushGooglePlaceCandidates(firePlaces, 'FIRE_RESCUE', 2, CHILE_EMERGENCY_NUMBERS.FIRE_RESCUE, true);
            pushGooglePlaceCandidates(policePlaces, 'POLICE', 2, CHILE_EMERGENCY_NUMBERS.POLICE, true);

            // SERNAGEOMIN Dirección Regional competente (siempre presente desde catálogo soberano verificado)
            const sernOffice = resolveCompetentSernageominOffice({
                lat: origin.lat,
                lng: origin.lng,
                region: finalRegion,
                commune: finalCommune,
            });
            candidates.push({
                id: sernOffice.id,
                category: 'SERNAGEOMIN',
                name: sernOffice.name,
                subCategory: sernOffice.regionCode,
                address: sernOffice.address,
                phone: sernOffice.phone,
                emergencyNumber: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_CENTRAL,
                lat: sernOffice.lat,
                lng: sernOffice.lng,
                sourceProvider: 'SERNAGEOMIN_CATALOG',
            });

            // Combustible Diésel: priorizar CNE `Bencina en Línea` si disponible, si no Google Places `gas_station`
            if (cneStations.length > 0) {
                sourcesUsed.add('CNE_BENCINA_EN_LINEA');
                for (const st of cneStations.slice(0, 3)) {
                    candidates.push({
                        id: st.id,
                        category: 'FUEL_DIESEL',
                        name: st.name,
                        subCategory: st.brand,
                        address: st.address,
                        lat: st.lat,
                        lng: st.lng,
                        sourceProvider: 'CNE_BENCINA',
                        open24h: st.open24h,
                        dieselPriceClp: st.dieselPriceClp,
                    });
                }
            } else {
                pushGooglePlaceCandidates(fuelPlaces, 'FUEL_DIESEL', 3, undefined, true);
            }

            // Localidad urbana más cercana (Google Places o centroide comunal soberano Chile)
            if (localityPlaces.length > 0) {
                pushGooglePlaceCandidates(localityPlaces, 'NEAREST_LOCALITY', 1, undefined, false);
            } else {
                const nearestCommune = [...CHILE_COMMUNE_CENTROIDS]
                    .map((c) => ({ ...c, dist: haversineDistanceKm(origin.lat, origin.lng, c.lat, c.lng) }))
                    .sort((a, b) => a.dist - b.dist)[0];
                if (nearestCommune) {
                    candidates.push({
                        id: `locality_${normalizeGeoText(nearestCommune.commune).replace(/\s+/g, '_')}`,
                        category: 'NEAREST_LOCALITY',
                        name: nearestCommune.commune,
                        subCategory: nearestCommune.region,
                        address: `${nearestCommune.commune}, ${nearestCommune.region}, Chile`,
                        lat: nearestCommune.lat,
                        lng: nearestCommune.lng,
                        sourceProvider: 'GOOGLE_PLACES',
                    });
                }
            }

            // Plantas de Beneficio y Poderes de Compra ENAMI más cercanos (top 2 verificados)
            const nearestEnami = findNearestEnamiFacilities(origin.lat, origin.lng, 2);
            for (const facility of nearestEnami) {
                candidates.push({
                    id: facility.id,
                    category: 'ENAMI_BUYER',
                    name: facility.name,
                    subCategory: facility.subCategory,
                    address: facility.address,
                    phone: facility.phone,
                    lat: facility.lat,
                    lng: facility.lng,
                    sourceProvider: 'ENAMI_CATALOG',
                });
            }

            // FinOps pre-filtro: ordenar candidatos por categoría y Haversine y descartar outliers geodésicos obvios antes de Places Details / Routes
            const candidatesByCategory = new Map<CriticalPoiCategory, Array<RawPoiCandidate & { haversineKm: number }>>();
            for (const cand of candidates) {
                const haversineKm = haversineDistanceKm(origin.lat, origin.lng, cand.lat, cand.lng);
                const list = candidatesByCategory.get(cand.category);
                if (list) {
                    list.push({ ...cand, haversineKm });
                } else {
                    candidatesByCategory.set(cand.category, [{ ...cand, haversineKm }]);
                }
            }
            const activeCandidates: RawPoiCandidate[] = [];
            const sortedCandidateCategories = Array.from(candidatesByCategory.keys()).sort(
                (a, b) => (CATEGORY_DISPLAY_ORDER[a] ?? 99) - (CATEGORY_DISPLAY_ORDER[b] ?? 99)
            );
            for (const category of sortedCandidateCategories) {
                const group = [...(candidatesByCategory.get(category) ?? [])].sort(
                    (a, b) => a.haversineKm - b.haversineKm
                );
                if (group.length === 0) continue;
                activeCandidates.push(group[0]);
                if (category === 'SERNAGEOMIN' || category === 'NEAREST_LOCALITY') continue;
                const h1 = group[0].haversineKm;
                for (let i = 1; i < group.length; i++) {
                    const cand = group[i];
                    if (category === 'ENAMI_BUYER' && cand.haversineKm > 120) continue;
                    if (category !== 'ENAMI_BUYER' && h1 <= 40 && cand.haversineKm > 120) continue;
                    activeCandidates.push(cand);
                }
            }

            // 4. Enriquecimiento FinOps: teléfono/horario solo en top candidatos de emergencias/combustible
            if (effectiveGoogleKey) {
                const detailTargets = activeCandidates.filter((c) => c.needsPhoneDetail && c.googlePlaceId).slice(0, 6);
                await Promise.all(
                    detailTargets.map(async (target) => {
                        const detail = await fetchPlacePhoneAndHours(target.googlePlaceId!, effectiveGoogleKey);
                        if (detail.phone) target.phone = detail.phone;
                        if (detail.open24h !== undefined && detail.open24h !== null) {
                            target.open24h = detail.open24h;
                        }
                    })
                );
            }

            // 5. Google Routes API — Compute Route Matrix en lote
            const routeMatrix = effectiveGoogleKey
                ? await computeGoogleRouteMatrix(
                      origin,
                      activeCandidates.map((c) => ({ lat: c.lat, lng: c.lng })),
                      effectiveGoogleKey
                  )
                : new Map<number, RouteMatrixEntry>();
            if (routeMatrix.size > 0) {
                sourcesUsed.add('GOOGLE_ROUTES_MATRIX');
            }

            // 6. Seleccionar top 1 por categoría crítica para calcular polilínea real (`computeRoutes`)
            const primaryIndexByCategory = new Map<CriticalPoiCategory, number>();
            activeCandidates.forEach((cand, idx) => {
                if (!primaryIndexByCategory.has(cand.category)) {
                    primaryIndexByCategory.set(cand.category, idx);
                }
            });

            const routeDetailByIndex = new Map<
                number,
                {
                    distanceMeters?: number;
                    durationSeconds?: number;
                    encodedPolyline?: string;
                    hasUnpavedApproachWarning?: boolean;
                }
            >();

            if (effectiveGoogleKey) {
                const primaryIndices = Array.from(primaryIndexByCategory.values()).slice(0, 7);
                await Promise.all(
                    primaryIndices.map(async (idx) => {
                        const cand = activeCandidates[idx];
                        const route = await computeGoogleRoutePolyline(
                            origin,
                            { lat: cand.lat, lng: cand.lng },
                            effectiveGoogleKey
                        );
                        if (route) {
                            routeDetailByIndex.set(idx, route);
                        }
                    })
                );
                if (routeDetailByIndex.size > 0) {
                    sourcesUsed.add('GOOGLE_ROUTES_DIRECTIONS');
                }
            }

            // 7. Construir lista final tipada `CriticalPoiItem[]` con degradación honesta Haversine si falta Routes
            const criticalPois: CriticalPoiItem[] = activeCandidates.map((cand, idx) => {
                const matrixEntry = routeMatrix.get(idx);
                const routeDetail = routeDetailByIndex.get(idx);
                const distMeters = routeDetail?.distanceMeters ?? matrixEntry?.distanceMeters;
                const durSeconds = routeDetail?.durationSeconds ?? matrixEntry?.durationSeconds;

                const hasGoogleRoute =
                    typeof distMeters === 'number' &&
                    Number.isFinite(distMeters) &&
                    typeof durSeconds === 'number' &&
                    Number.isFinite(durSeconds);

                const directKm = haversineDistanceKm(origin.lat, origin.lng, cand.lat, cand.lng);
                const distanceKm = hasGoogleRoute
                    ? Math.round((distMeters! / 1000) * 10) / 10
                    : Math.round(directKm * 10) / 10;
                const durationMin = hasGoogleRoute
                    ? Math.max(1, Math.round(durSeconds! / 60))
                    : Math.max(1, Math.round(((directKm * 1.35) / 55) * 60));
                const heavyVehicleDurationMin = Math.max(
                    durationMin,
                    Math.round(durationMin * HEAVY_VEHICLE_TIME_FACTOR)
                );

                return CriticalPoiItemSchema.parse({
                    id: cand.id,
                    category: cand.category,
                    name: cand.name,
                    ...(cand.subCategory ? { subCategory: cand.subCategory } : {}),
                    ...(cand.address ? { address: cand.address } : {}),
                    ...(cand.phone ? { phone: cand.phone } : {}),
                    ...(cand.emergencyNumber ? { emergencyNumber: cand.emergencyNumber } : {}),
                    lat: cand.lat,
                    lng: cand.lng,
                    distanceKm,
                    durationMin,
                    heavyVehicleDurationMin,
                    distanceSource: hasGoogleRoute ? 'GOOGLE_ROUTES' : 'HAVERSINE_ESTIMATE',
                    routePolyline: routeDetail?.encodedPolyline ?? null,
                    ...(routeDetail?.hasUnpavedApproachWarning !== undefined
                        ? { hasUnpavedApproachWarning: routeDetail.hasUnpavedApproachWarning }
                        : {}),
                    sourceProvider: cand.sourceProvider,
                    open24h: cand.open24h ?? null,
                    dieselPriceClp: cand.dieselPriceClp ?? null,
                    googleMapsDirectionsUrl: buildGoogleMapsDirectionsUrl(
                        origin.lat,
                        origin.lng,
                        cand.lat,
                        cand.lng
                    ),
                });
            });

            filteredCriticalPois = filterPoisByOperationalProximity(criticalPois);
        }

        const intelligence = SiteGeoIntelligenceSchema.parse({
            projectId: input.projectId,
            tenantId: input.tenantId,
            coordinates: {
                lat: origin.lat,
                lng: origin.lng,
            },
            precision: resolvedCoords.precision,
            hasExactLocation: !isCommuneCentroidOnly,
            utmFormatted: utm.formatted,
            utmZone: utm.zone,
            utmBand: utm.band,
            epsg: utm.epsg,
            datum: String(input.datum || 'SIRGAS-Chile').trim() || 'SIRGAS-Chile',
            elevationM,
            hipobariaDs594Active,
            weather: null,
            addressFormatted: finalAddress,
            region: finalRegion,
            commune: finalCommune,
            kmzAsset: input.kmzAsset ?? null,
            criticalPois: isCommuneCentroidOnly ? [] : filteredCriticalPois,
            google3DTilesAvailable: !isCommuneCentroidOnly && Boolean(mapsApiKey),
            sourcesUsed: Array.from(sourcesUsed),
            computedAtMs: nowMs,
            expiresAtMs: nowMs + CACHE_TTL_MS,
        });

        // 8. Persistir caché determinista 30d en Firestore + actualizar resumen ligero y `geoFix` en `project_profiles`
        if (!isTestMode) {
            try {
                const projectRef = db.collection('project_profiles').doc(input.projectId);
                const projectSnap = await projectRef.get().catch(() => null);
                const existingProjectData = projectSnap?.exists ? projectSnap.data() || {} : null;
                const shouldBackfillGeoFix =
                    !isCommuneCentroidOnly &&
                    Boolean(projectSnap?.exists) &&
                    (existingProjectData?.geoFix === null || existingProjectData?.geoFix === undefined);

                const projectPatch: Record<string, unknown> = isCommuneCentroidOnly
                    ? {
                          hasLocation: false,
                          hasExactLocation: false,
                          locationPrecision: 'COMMUNE_CENTROID',
                          elevationM: null,
                          hipobariaDs594Active: false,
                          ...(finalRegion ? { region: finalRegion } : {}),
                          ...(finalCommune ? { commune: finalCommune } : {}),
                          updatedAt: new Date(nowMs).toISOString(),
                      }
                    : {
                          hasLocation: true,
                          hasExactLocation: true,
                          locationPrecision: resolvedCoords.precision,
                          elevationM,
                          hipobariaDs594Active,
                          ...(finalRegion ? { region: finalRegion } : {}),
                          ...(finalCommune ? { commune: finalCommune } : {}),
                          updatedAt: new Date(nowMs).toISOString(),
                      };

                if (shouldBackfillGeoFix) {
                    const resolvedGeoFix = CanonicalGeoFixSchema.parse(
                        buildCanonicalGeoFix({
                            lat: intelligence.coordinates.lat,
                            lng: intelligence.coordinates.lng,
                            altitudeM: intelligence.elevationM,
                            capturedAt: new Date(nowMs).toISOString(),
                            source:
                                resolvedCoords.precision === 'EXACT_UTM' ||
                                resolvedCoords.precision === 'EXACT_KMZ'
                                    ? 'MANUAL_INPUT'
                                    : 'BACKEND_GEOCODER',
                            forcedZone: intelligence.utmZone,
                        })
                    );
                    projectPatch.geoFix = resolvedGeoFix;
                    projectPatch.utmFormatted = intelligence.utmFormatted;
                }

                const batch = db.batch();
                batch.set(
                    projectRef.collection(this.GEO_INTEL_SUBCOLLECTION).doc(this.GEO_INTEL_DOC_ID),
                    { ...intelligence, cacheVersion: GEO_CACHE_SCHEMA_VERSION },
                    { merge: false }
                );
                batch.set(projectRef, projectPatch, { merge: true });
                await batch.commit();
            } catch (persistErr) {
                console.warn('[SITE-GEO-INTEL] Advertencia persistiendo caché 30d geo_intelligence:', persistErr);
            }
        }

        return intelligence;
    }
}
