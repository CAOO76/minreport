import { wgs84ToUtm } from './wgs84UtmProjection';

/**
 * NÚCLEO DE MEDICIÓN GEOESPACIAL SOBERANO MINREPORT (PURO E ISOMÓRFICO)
 *
 * - Cero dependencias de Node.js ni del DOM (apto para Backend CJS y Frontend ESM/PWA Offline).
 * - Importa exclusivamente desde `./wgs84UtmProjection`.
 * - Precisiones:
 *   - Distancias y áreas dentro del mismo huso UTM: métrica euclidiana / Shoelace desplazado al origen.
 *   - Cruces de huso UTM (ej. 18/19 en Chile): fallback geodésico WGS84 (Haversine / exceso esférico).
 */

export const WGS84_MEAN_EARTH_RADIUS_M = 6371008.8;

export const RAMP_ALERT_GRADE_PCT = 12;
export const RAMP_CRITICAL_ALERT_GRADE_PCT = 15;
export const SLOPE_ALERT_DEG = 38;

export type CardinalDirection8 = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SO' | 'O' | 'NO';

export interface GeoLatLng {
    lat: number;
    lng: number;
}

export interface GeoPolylineVertex extends GeoLatLng {
    altM?: number | null;
}

export interface GeoElevationSample extends GeoLatLng {
    distM: number;
    elevationM: number;
}

export interface FormattedUtmVertex {
    lat: number;
    lng: number;
    zone: number;
    band: string;
    hemisphere: 'N' | 'S';
    epsg: string;
    eastingM: number;
    northingM: number;
    formatted: string;
}

export interface PolylineMetricsResult {
    distanceM: number;
    distanceKm: number;
    segmentDistancesM: number[];
    segmentBearingsDeg: number[];
    bearingDeg: number;
    overallCardinal: CardinalDirection8;
    sameUtmZone: boolean;
    utmZone: number | null;
    epsg: string | null;
    method: 'UTM_PLANAR' | 'HAVERSINE_FALLBACK' | 'EMPTY';
    verticesUtm: FormattedUtmVertex[];
}

export interface ElevationSegmentGrade {
    fromIndex: number;
    toIndex: number;
    distM: number;
    deltaElevM: number;
    gradePct: number;
    absGradePct: number;
    slopeDeg: number;
    rampAlert: boolean;
    rampCriticalAlert: boolean;
    slopeAlert: boolean;
}

export interface ElevationAndSlopeMetricsResult {
    elevationGainM: number;
    elevationLossM: number;
    minAltM: number | null;
    maxAltM: number | null;
    maxGradePct: number;
    maxSlopeDeg: number;
    rampAlert: boolean;
    rampCriticalAlert: boolean;
    slopeAlert: boolean;
    segmentGrades: ElevationSegmentGrade[];
}

export interface PolygonMetricsResult {
    areaM2: number;
    areaHa: number;
    perimeterM: number;
    sameUtmZone: boolean;
    utmZone: number | null;
    epsg: string | null;
    method: 'UTM_SHOELACE' | 'SPHERICAL_EXCESS' | 'EMPTY';
}

export interface BlastRadiusRingResult {
    center: GeoLatLng;
    radiusM: number;
    segments: number;
    ring: GeoLatLng[];
    areaM2: number;
    areaHa: number;
    perimeterM: number;
}

export const BLAST_COLLISION_CATEGORIES = ['POLVORIN', 'ACCESO', 'ZONA_SEGURIDAD'] as const;
export type BlastCollisionCategory = (typeof BLAST_COLLISION_CATEGORIES)[number];

export interface BlastWaypointCandidate extends GeoLatLng {
    id?: string;
    name?: string;
    category?: string | null;
}

export interface BlastRadiusCollision {
    id?: string;
    name?: string;
    category: BlastCollisionCategory;
    lat: number;
    lng: number;
    distanceM: number;
    penetrationM: number;
}

const CARDINALS_8: readonly CardinalDirection8[] = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];

function degToRad(deg: number): number {
    return (deg * Math.PI) / 180;
}

function radToDeg(rad: number): number {
    return (rad * 180) / Math.PI;
}

function wrapRadians(rad: number): number {
    let w = rad;
    while (w > Math.PI) w -= 2 * Math.PI;
    while (w < -Math.PI) w += 2 * Math.PI;
    return w;
}

function normalizeLngDeg(lng: number): number {
    if (!Number.isFinite(lng)) return 0;
    if (lng === 180) return 180;
    const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180;
    return wrapped === -180 && lng > 0 ? 180 : wrapped;
}

function roundTo(value: number, decimals: number): number {
    if (!Number.isFinite(value)) return 0;
    const factor = Math.pow(10, decimals);
    return Math.round(value * factor) / factor;
}

function isValidLatLng(pt: GeoLatLng | null | undefined): pt is GeoLatLng {
    return Boolean(
        pt &&
            Number.isFinite(pt.lat) &&
            Number.isFinite(pt.lng) &&
            pt.lat >= -90 &&
            pt.lat <= 90 &&
            pt.lng >= -180 &&
            pt.lng <= 180
    );
}

/**
 * Distancia geodésica Haversine en metros sobre esfera media WGS84 (R = 6.371.008,8 m).
 */
export function haversineDistanceM(a: GeoLatLng, b: GeoLatLng): number {
    if (!isValidLatLng(a) || !isValidLatLng(b)) return 0;
    if (a.lat === b.lat && a.lng === b.lng) return 0;

    const phi1 = degToRad(a.lat);
    const phi2 = degToRad(b.lat);
    const dPhi = degToRad(b.lat - a.lat);
    const dLambda = degToRad(b.lng - a.lng);

    const sinHalfPhi = Math.sin(dPhi / 2);
    const sinHalfLambda = Math.sin(dLambda / 2);
    const h =
        sinHalfPhi * sinHalfPhi +
        Math.cos(phi1) * Math.cos(phi2) * sinHalfLambda * sinHalfLambda;
    const clampedH = Math.min(1, Math.max(0, h));
    return 2 * WGS84_MEAN_EARTH_RADIUS_M * Math.atan2(Math.sqrt(clampedH), Math.sqrt(1 - clampedH));
}

/**
 * Calcula el rumbo inicial (azimut geodésico) entre `a` y `b` en grados [0, 360).
 */
export function computeBearingDeg(a: GeoLatLng, b: GeoLatLng): number {
    if (!isValidLatLng(a) || !isValidLatLng(b)) return 0;
    if (a.lat === b.lat && a.lng === b.lng) return 0;

    const phi1 = degToRad(a.lat);
    const phi2 = degToRad(b.lat);
    const dLambda = degToRad(b.lng - a.lng);

    const y = Math.sin(dLambda) * Math.cos(phi2);
    const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
    const rawDeg = radToDeg(Math.atan2(y, x));
    return (rawDeg + 360) % 360;
}

/**
 * Convierte un rumbo en grados [0, 360) a dirección cardinal en español (N, NE, E, SE, S, SO, O, NO).
 */
export function bearingToCardinal(deg: number): CardinalDirection8 {
    if (!Number.isFinite(deg)) return 'N';
    const normalized = ((deg % 360) + 360) % 360;
    const idx = Math.round(normalized / 45) % 8;
    return CARDINALS_8[idx];
}

function tryProjectVerticesUtm(vertices: GeoLatLng[]): {
    sameUtmZone: boolean;
    utmZone: number | null;
    epsg: string | null;
    projected: FormattedUtmVertex[];
} {
    const projected: FormattedUtmVertex[] = [];
    let allInUtmRange = true;

    for (const v of vertices) {
        if (!Number.isFinite(v.lat) || v.lat < -80 || v.lat > 84) {
            allInUtmRange = false;
            break;
        }
        try {
            const utm = wgs84ToUtm(v.lat, v.lng);
            projected.push({
                lat: v.lat,
                lng: v.lng,
                zone: utm.zone,
                band: utm.band,
                hemisphere: utm.hemisphere,
                epsg: utm.epsg,
                eastingM: utm.eastingM,
                northingM: utm.northingM,
                formatted: utm.formatted,
            });
        } catch {
            allInUtmRange = false;
            break;
        }
    }

    if (!allInUtmRange || projected.length === 0) {
        return { sameUtmZone: false, utmZone: null, epsg: null, projected: [] };
    }

    const first = projected[0];
    const sameUtmZone = projected.every(
        (p) => p.zone === first.zone && p.hemisphere === first.hemisphere
    );

    return {
        sameUtmZone,
        utmZone: sameUtmZone ? first.zone : null,
        epsg: sameUtmZone ? first.epsg : null,
        projected,
    };
}

/**
 * Calcula métricas de una polilínea: distancia parcial/total por ΔE/ΔN UTM si todos los vértices
 * comparten huso (fallback Haversine si cruzan huso 18/19), rumbo por tramo, rumbo general y UTM.
 */
export function computePolylineMetrics(vertices: GeoPolylineVertex[]): PolylineMetricsResult {
    const valid = Array.isArray(vertices) ? vertices.filter(isValidLatLng) : [];
    if (valid.length === 0) {
        return {
            distanceM: 0,
            distanceKm: 0,
            segmentDistancesM: [],
            segmentBearingsDeg: [],
            bearingDeg: 0,
            overallCardinal: 'N',
            sameUtmZone: false,
            utmZone: null,
            epsg: null,
            method: 'EMPTY',
            verticesUtm: [],
        };
    }

    const utmCheck = tryProjectVerticesUtm(valid);
    const segmentDistancesM: number[] = [];
    const segmentBearingsDeg: number[] = [];
    let totalDistanceM = 0;

    for (let i = 0; i < valid.length - 1; i++) {
        const curr = valid[i];
        const next = valid[i + 1];
        const segDist = utmCheck.sameUtmZone
            ? Math.hypot(
                  utmCheck.projected[i + 1].eastingM - utmCheck.projected[i].eastingM,
                  utmCheck.projected[i + 1].northingM - utmCheck.projected[i].northingM
              )
            : haversineDistanceM(curr, next);
        const segBearing = computeBearingDeg(curr, next);

        const roundedDist = roundTo(segDist, 2);
        segmentDistancesM.push(roundedDist);
        segmentBearingsDeg.push(roundTo(segBearing, 1));
        totalDistanceM += segDist;
    }

    const overallBearing =
        valid.length >= 2 ? roundTo(computeBearingDeg(valid[0], valid[valid.length - 1]), 1) : 0;

    return {
        distanceM: roundTo(totalDistanceM, 2),
        distanceKm: roundTo(totalDistanceM / 1000, 3),
        segmentDistancesM,
        segmentBearingsDeg,
        bearingDeg: overallBearing,
        overallCardinal: bearingToCardinal(overallBearing),
        sameUtmZone: utmCheck.sameUtmZone,
        utmZone: utmCheck.utmZone,
        epsg: utmCheck.epsg,
        method: utmCheck.sameUtmZone ? 'UTM_PLANAR' : 'HAVERSINE_FALLBACK',
        verticesUtm: utmCheck.projected,
    };
}

/**
 * Calcula métricas de elevación acumulada, pendiente máxima y alertas operacionales de rampa/talud.
 * Alertas: `rampAlert` (> 12%), `rampCriticalAlert` (> 15%), `slopeAlert` (> 38°).
 */
export function computeElevationAndSlopeMetrics(
    samples: GeoElevationSample[]
): ElevationAndSlopeMetricsResult {
    const valid = Array.isArray(samples)
        ? samples.filter(
              (s) =>
                  s &&
                  Number.isFinite(s.distM) &&
                  Number.isFinite(s.elevationM) &&
                  Number.isFinite(s.lat) &&
                  Number.isFinite(s.lng)
          )
        : [];

    if (valid.length === 0) {
        return {
            elevationGainM: 0,
            elevationLossM: 0,
            minAltM: null,
            maxAltM: null,
            maxGradePct: 0,
            maxSlopeDeg: 0,
            rampAlert: false,
            rampCriticalAlert: false,
            slopeAlert: false,
            segmentGrades: [],
        };
    }

    let minAlt = valid[0].elevationM;
    let maxAlt = valid[0].elevationM;
    let gainM = 0;
    let lossM = 0;
    let maxGradePct = 0;
    let maxSlopeDeg = 0;
    const segmentGrades: ElevationSegmentGrade[] = [];

    for (let i = 1; i < valid.length; i++) {
        const prev = valid[i - 1];
        const curr = valid[i];

        if (curr.elevationM < minAlt) minAlt = curr.elevationM;
        if (curr.elevationM > maxAlt) maxAlt = curr.elevationM;

        const dElev = curr.elevationM - prev.elevationM;
        if (dElev > 0) gainM += dElev;
        else if (dElev < 0) lossM += Math.abs(dElev);

        const dDistRaw = curr.distM - prev.distM;
        const dDist = dDistRaw > 0.01 ? dDistRaw : haversineDistanceM(prev, curr);

        if (dDist > 0.01) {
            const signedGrade = (dElev / dDist) * 100;
            const absGrade = Math.abs(signedGrade);
            const slopeDeg = radToDeg(Math.atan(Math.abs(dElev) / dDist));

            if (absGrade > maxGradePct) maxGradePct = absGrade;
            if (slopeDeg > maxSlopeDeg) maxSlopeDeg = slopeDeg;

            segmentGrades.push({
                fromIndex: i - 1,
                toIndex: i,
                distM: roundTo(dDist, 2),
                deltaElevM: roundTo(dElev, 2),
                gradePct: roundTo(signedGrade, 1),
                absGradePct: roundTo(absGrade, 1),
                slopeDeg: roundTo(slopeDeg, 1),
                rampAlert: absGrade > RAMP_ALERT_GRADE_PCT,
                rampCriticalAlert: absGrade > RAMP_CRITICAL_ALERT_GRADE_PCT,
                slopeAlert: slopeDeg > SLOPE_ALERT_DEG,
            });
        }
    }

    const roundedMaxGrade = roundTo(maxGradePct, 1);
    const roundedMaxSlope = roundTo(maxSlopeDeg, 1);

    return {
        elevationGainM: roundTo(gainM, 1),
        elevationLossM: roundTo(lossM, 1),
        minAltM: roundTo(minAlt, 1),
        maxAltM: roundTo(maxAlt, 1),
        maxGradePct: roundedMaxGrade,
        maxSlopeDeg: roundedMaxSlope,
        rampAlert: roundedMaxGrade > RAMP_ALERT_GRADE_PCT,
        rampCriticalAlert: roundedMaxGrade > RAMP_CRITICAL_ALERT_GRADE_PCT,
        slopeAlert: roundedMaxSlope > SLOPE_ALERT_DEG,
        segmentGrades,
    };
}

/**
 * Calcula área (m² / ha) y perímetro (m) de un polígono.
 * - Mismo huso UTM: Shoelace planar desplazado al vértice 0 (máxima estabilidad numérica).
 * - Cruce de husos (ej. 18/19): exceso esférico WGS84 + perímetro Haversine.
 */
export function computePolygonMetrics(vertices: GeoLatLng[]): PolygonMetricsResult {
    const rawValid = Array.isArray(vertices) ? vertices.filter(isValidLatLng) : [];
    const valid = [...rawValid];

    // Remover vértice de cierre duplicado si coincide con el primero
    while (
        valid.length >= 2 &&
        Math.abs(valid[0].lat - valid[valid.length - 1].lat) < 1e-9 &&
        Math.abs(valid[0].lng - valid[valid.length - 1].lng) < 1e-9
    ) {
        valid.pop();
    }

    if (valid.length < 3) {
        return {
            areaM2: 0,
            areaHa: 0,
            perimeterM: 0,
            sameUtmZone: false,
            utmZone: null,
            epsg: null,
            method: 'EMPTY',
        };
    }

    const utmCheck = tryProjectVerticesUtm(valid);

    if (utmCheck.sameUtmZone) {
        const pts = utmCheck.projected;
        const x0 = pts[0].eastingM;
        const y0 = pts[0].northingM;
        let twiceArea = 0;
        let perimeterM = 0;

        for (let i = 0; i < pts.length; i++) {
            const curr = pts[i];
            const next = pts[(i + 1) % pts.length];
            const xi = curr.eastingM - x0;
            const yi = curr.northingM - y0;
            const xj = next.eastingM - x0;
            const yj = next.northingM - y0;
            twiceArea += xi * yj - xj * yi;
            perimeterM += Math.hypot(next.eastingM - curr.eastingM, next.northingM - curr.northingM);
        }

        const areaM2 = Math.abs(twiceArea) / 2;
        return {
            areaM2: roundTo(areaM2, 2),
            areaHa: roundTo(areaM2 / 10_000, 4),
            perimeterM: roundTo(perimeterM, 2),
            sameUtmZone: true,
            utmZone: utmCheck.utmZone,
            epsg: utmCheck.epsg,
            method: 'UTM_SHOELACE',
        };
    }

    // Fallback exceso esférico WGS84 (fórmula de Chamberlain-Duquette)
    let sphericalSum = 0;
    let perimeterM = 0;

    for (let i = 0; i < valid.length; i++) {
        const curr = valid[i];
        const next = valid[(i + 1) % valid.length];
        const phi1 = degToRad(curr.lat);
        const phi2 = degToRad(next.lat);
        const dLambda = wrapRadians(degToRad(next.lng - curr.lng));
        sphericalSum += dLambda * (Math.sin(phi1) + Math.sin(phi2));
        perimeterM += haversineDistanceM(curr, next);
    }

    const areaM2 = (Math.abs(sphericalSum) * WGS84_MEAN_EARTH_RADIUS_M * WGS84_MEAN_EARTH_RADIUS_M) / 2;
    return {
        areaM2: roundTo(areaM2, 2),
        areaHa: roundTo(areaM2 / 10_000, 4),
        perimeterM: roundTo(perimeterM, 2),
        sameUtmZone: false,
        utmZone: null,
        epsg: null,
        method: 'SPHERICAL_EXCESS',
    };
}

/**
 * Calcula el punto destino sobre esfera media WGS84 dado un origen, rumbo (grados) y distancia (metros).
 */
export function destinationPoint(
    center: GeoLatLng,
    bearingDeg: number,
    distanceM: number
): GeoLatLng {
    if (!isValidLatLng(center) || !Number.isFinite(distanceM) || distanceM === 0) {
        return { lat: center.lat, lng: center.lng };
    }

    const delta = distanceM / WGS84_MEAN_EARTH_RADIUS_M;
    const theta = degToRad(bearingDeg);
    const phi1 = degToRad(center.lat);
    const lambda1 = degToRad(center.lng);

    const sinPhi1 = Math.sin(phi1);
    const cosPhi1 = Math.cos(phi1);
    const sinDelta = Math.sin(delta);
    const cosDelta = Math.cos(delta);

    const sinPhi2 = Math.min(1, Math.max(-1, sinPhi1 * cosDelta + cosPhi1 * sinDelta * Math.cos(theta)));
    const phi2 = Math.asin(sinPhi2);
    const lambda2 =
        lambda1 + Math.atan2(Math.sin(theta) * sinDelta * cosPhi1, cosDelta - sinPhi1 * sinPhi2);

    return {
        lat: roundTo(radToDeg(phi2), 7),
        lng: roundTo(normalizeLngDeg(radToDeg(lambda2)), 7),
    };
}

/**
 * Genera un anillo geodésico cerrado de radio de seguridad / tronadura (`segments + 1` vértices).
 */
export function generateBlastRadiusRing(
    center: GeoLatLng,
    radiusM: number,
    segments: number = 64
): BlastRadiusRingResult {
    const safeRadiusM = Number.isFinite(radiusM) && radiusM > 0 ? radiusM : 0;
    const safeSegments = Math.max(8, Math.min(256, Math.round(segments)));
    const ring: GeoLatLng[] = [];

    if (safeRadiusM > 0 && isValidLatLng(center)) {
        for (let i = 0; i < safeSegments; i++) {
            const bearing = (i * 360) / safeSegments;
            ring.push(destinationPoint(center, bearing, safeRadiusM));
        }
        ring.push({ lat: ring[0].lat, lng: ring[0].lng });
    }

    const areaM2 = Math.PI * safeRadiusM * safeRadiusM;
    const perimeterM = 2 * Math.PI * safeRadiusM;

    return {
        center: { lat: center.lat, lng: center.lng },
        radiusM: roundTo(safeRadiusM, 2),
        segments: safeSegments,
        ring,
        areaM2: roundTo(areaM2, 2),
        areaHa: roundTo(areaM2 / 10_000, 4),
        perimeterM: roundTo(perimeterM, 2),
    };
}

/**
 * Detecta colisiones espaciales entre un radio de seguridad/tronadura y waypoints críticos
 * (`POLVORIN`, `ACCESO`, `ZONA_SEGURIDAD`).
 */
export function detectBlastRadiusCollisions(
    center: GeoLatLng,
    radiusM: number,
    waypoints: BlastWaypointCandidate[]
): BlastRadiusCollision[] {
    if (!isValidLatLng(center) || !Number.isFinite(radiusM) || radiusM <= 0 || !Array.isArray(waypoints)) {
        return [];
    }

    const criticalSet = new Set<string>(BLAST_COLLISION_CATEGORIES);
    const collisions: BlastRadiusCollision[] = [];

    for (const wp of waypoints) {
        if (!isValidLatLng(wp)) continue;
        const category = String(wp.category || '').trim().toUpperCase();
        if (!criticalSet.has(category)) continue;

        const distanceM = haversineDistanceM(center, wp);
        if (distanceM <= radiusM) {
            collisions.push({
                ...(wp.id ? { id: wp.id } : {}),
                ...(wp.name ? { name: wp.name } : {}),
                category: category as BlastCollisionCategory,
                lat: wp.lat,
                lng: wp.lng,
                distanceM: roundTo(distanceM, 2),
                penetrationM: roundTo(radiusM - distanceM, 2),
            });
        }
    }

    collisions.sort((a, b) => a.distanceM - b.distanceM);
    return collisions;
}

/**
 * Decodifica una Google Encoded Polyline hacia arreglo `{ lat, lng }[]`.
 */
export function decodeEncodedPolylineLatLng(encoded: string): GeoLatLng[] {
    const str = String(encoded || '').trim();
    if (!str) return [];

    const points: GeoLatLng[] = [];
    let index = 0;
    let lat = 0;
    let lng = 0;

    while (index < str.length) {
        let b = 0;
        let shift = 0;
        let result = 0;
        do {
            if (index >= str.length) return points;
            b = str.charCodeAt(index++) - 63;
            result |= (b & 0x1f) << shift;
            shift += 5;
        } while (b >= 0x20);
        const dlat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
        lat += dlat;

        shift = 0;
        result = 0;
        do {
            if (index >= str.length) return points;
            b = str.charCodeAt(index++) - 63;
            result |= (b & 0x1f) << shift;
            shift += 5;
        } while (b >= 0x20);
        const dlng = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
        lng += dlng;

        points.push({
            lat: roundTo(lat * 1e-5, 6),
            lng: roundTo(lng * 1e-5, 6),
        });
    }

    return points;
}

/**
 * Decodifica una Google Encoded Polyline hacia arreglo `[lng, lat][]` (RFC 7946 GeoJSON / MapLibre).
 */
export function decodeEncodedPolylineLngLat(encoded: string): Array<[number, number]> {
    return decodeEncodedPolylineLatLng(encoded).map((pt) => [pt.lng, pt.lat]);
}
