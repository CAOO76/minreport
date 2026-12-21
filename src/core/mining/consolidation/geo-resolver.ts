import type {
    PassiveModuleSnapshot,
    RegulatoryStage,
} from '../../../contracts/mining-projects.contracts';
import { utmToWgs84WithDatum } from '../../geo/wgs84UtmProjection';
import { parseChileanUtmFlexible, sanitizeUtmVerticesArray } from '../pillars/shared';
import {
    cleanFiniteElevation,
    cleanPositiveNumber,
    cleanString,
    normalizeChileanDatumForProjection,
    parseZoneFromHint,
} from './normalizers';
import type { ConsolidationPillarSource, GeoResolutionCandidate } from './types';

export function resolveGeoCandidateFromHints(
    hints: Record<string, any> | null | undefined,
    sourcePillar: ConsolidationPillarSource,
    casSha256: string | null,
    regionFallback: string | null
): GeoResolutionCandidate | null {
    if (!hints || typeof hints !== 'object') return null;
    const effectiveRegion = cleanString(hints.region) || regionFallback;
    const siteSector = cleanString(hints.siteSector) || null;
    const rootElevation = cleanFiniteElevation(hints.elevationM);

    const vertices = sanitizeUtmVerticesArray(hints.utmVertices);
    let polygonWgs84: Array<{ label: string; lat: number; lng: number; eastingM?: number; northingM?: number }> | null =
        null;

    // Construir polígono si existen >= 3 vértices de concesión (`L1..L6`, `V1..Vn`)
    const polyVertices = vertices.filter((v) =>
        /^(?:L|V|H|P)\s*\d+$|VERTICE|POLIGONO|CONCESION/i.test(`${v.label || ''} ${v.kind || ''}`)
    );
    if (polyVertices.length >= 3) {
        const ring: Array<{ label: string; lat: number; lng: number; eastingM?: number; northingM?: number }> = [];
        for (let i = 0; i < polyVertices.length; i++) {
            const v = polyVertices[i];
            const z = parseZoneFromHint(v.zone ?? hints.utmZone, effectiveRegion);
            const d = normalizeChileanDatumForProjection(v.datum ?? hints.datum);
            const w = utmToWgs84WithDatum(v.eastingM, v.northingM, z, 'S', d);
            if (Number.isFinite(w.lat) && Number.isFinite(w.lng)) {
                ring.push({
                    label: String(v.label || `L${i + 1}`),
                    lat: Number(w.lat.toFixed(6)),
                    lng: Number(w.lng.toFixed(6)),
                    eastingM: v.eastingM,
                    northingM: v.northingM,
                });
            }
        }
        if (ring.length >= 3) polygonWgs84 = ring;
    }

    // 1. Prioridad máxima en vértices: Boca Mina / Acceso / Portal
    const bocaMina = vertices.find((v) =>
        /BOCA\s*MINA|PORTAL|ACCESO|LABOR|MINA\b/i.test(`${v.kind || ''} ${v.label || ''}`)
    );
    if (bocaMina) {
        const zone = parseZoneFromHint(bocaMina.zone ?? hints.utmZone, effectiveRegion);
        const datum = normalizeChileanDatumForProjection(bocaMina.datum ?? hints.datum);
        const wgs = utmToWgs84WithDatum(bocaMina.eastingM, bocaMina.northingM, zone, 'S', datum);
        if (Number.isFinite(wgs.lat) && Number.isFinite(wgs.lng)) {
            return {
                sourcePillar,
                precision: 'EXACT_UTM',
                lat: Number(wgs.lat.toFixed(6)),
                lng: Number(wgs.lng.toFixed(6)),
                forcedZone: zone,
                elevationM: cleanFiniteElevation(bocaMina.elevationM) ?? rootElevation,
                siteSector,
                concessionPolygon: polygonWgs84,
                casSha256,
                sourcePage: typeof bocaMina.sourcePage === 'number' ? bocaMina.sourcePage : null,
            };
        }
    }

    // 2. Coordenadas escalares UTM (`eastingM` / `northingM`)
    const eScalar = cleanPositiveNumber(hints.eastingM);
    const nScalar = cleanPositiveNumber(hints.northingM);
    if (eScalar && nScalar && eScalar >= 100_000 && eScalar <= 900_000 && nScalar >= 1_000_000 && nScalar <= 10_000_000) {
        const zone = parseZoneFromHint(hints.utmZone, effectiveRegion);
        const datum = normalizeChileanDatumForProjection(hints.datum);
        const wgs = utmToWgs84WithDatum(eScalar, nScalar, zone, 'S', datum);
        if (Number.isFinite(wgs.lat) && Number.isFinite(wgs.lng)) {
            return {
                sourcePillar,
                precision: 'EXACT_UTM',
                lat: Number(wgs.lat.toFixed(6)),
                lng: Number(wgs.lng.toFixed(6)),
                forcedZone: zone,
                elevationM: rootElevation,
                siteSector,
                concessionPolygon: polygonWgs84,
                casSha256,
                sourcePage: null,
            };
        }
    }

    // 3. Centroide de polígono `L1..L6` (convertido PSAD56/SAD69/SIRGAS -> WGS84)
    if (polyVertices.length >= 3) {
        const avgE = polyVertices.reduce((s, v) => s + v.eastingM, 0) / polyVertices.length;
        const avgN = polyVertices.reduce((s, v) => s + v.northingM, 0) / polyVertices.length;
        const zone = parseZoneFromHint(polyVertices[0].zone ?? hints.utmZone, effectiveRegion);
        const datum = normalizeChileanDatumForProjection(polyVertices[0].datum ?? hints.datum);
        const wgs = utmToWgs84WithDatum(avgE, avgN, zone, 'S', datum);
        if (Number.isFinite(wgs.lat) && Number.isFinite(wgs.lng)) {
            const vertElev = polyVertices
                .map((v) => cleanFiniteElevation(v.elevationM))
                .find((v): v is number => v !== null);
            return {
                sourcePillar,
                precision: 'EXACT_UTM',
                lat: Number(wgs.lat.toFixed(6)),
                lng: Number(wgs.lng.toFixed(6)),
                forcedZone: zone,
                elevationM: vertElev ?? rootElevation,
                siteSector,
                concessionPolygon: polygonWgs84,
                casSha256,
                sourcePage: typeof polyVertices[0].sourcePage === 'number' ? polyVertices[0].sourcePage : null,
            };
        }
    }

    // 4. Cadena UTM (`utmCoordinate`)
    if (typeof hints.utmCoordinate === 'string' && hints.utmCoordinate.trim()) {
        const parsed = parseChileanUtmFlexible(hints.utmCoordinate, effectiveRegion);
        if (parsed) {
            const wgs = utmToWgs84WithDatum(
                parsed.eastingM,
                parsed.northingM,
                parsed.zone,
                parsed.hemisphere,
                parsed.datum
            );
            if (Number.isFinite(wgs.lat) && Number.isFinite(wgs.lng)) {
                return {
                    sourcePillar,
                    precision: 'EXACT_UTM',
                    lat: Number(wgs.lat.toFixed(6)),
                    lng: Number(wgs.lng.toFixed(6)),
                    forcedZone: parsed.zone,
                    elevationM: rootElevation,
                    siteSector,
                    concessionPolygon: polygonWgs84,
                    casSha256,
                    sourcePage: null,
                };
            }
        }
    }

    // 5. Lat/Lng geodésico directo
    const lat = typeof hints.lat === 'number' && Number.isFinite(hints.lat) ? hints.lat : null;
    const lng = typeof hints.lng === 'number' && Number.isFinite(hints.lng) ? hints.lng : null;
    if (lat !== null && lng !== null && lat >= -60 && lat <= -15 && lng >= -80 && lng <= -65) {
        return {
            sourcePillar,
            precision: 'EXACT_GPS',
            lat: Number(lat.toFixed(6)),
            lng: Number(lng.toFixed(6)),
            elevationM: rootElevation,
            siteSector,
            concessionPolygon: polygonWgs84,
            casSha256,
            sourcePage: null,
        };
    }

    return null;
}

export function buildPassiveSnapshot(projectData: Record<string, any>, nowIso: string): PassiveModuleSnapshot {
    const regulatoryStage = (cleanString(projectData.regulatoryStage) ||
        'DESIGN_NO_EXPLOITATION') as RegulatoryStage;
    const operationalStatus = (cleanString(projectData.operationalStatus) || 'ACTIVE') as any;
    const authorizedMonthlyTpm =
        cleanPositiveNumber(
            projectData.sernageomin?.authorizedMonthlyTpm ??
                projectData.instrumentDigest?.authorizedMonthlyTpm
        ) ?? null;
    return {
        projectId: String(projectData.projectId || ''),
        tenantId: String(projectData.tenantId || ''),
        projectName: String(projectData.projectName || projectData.projectId || 'Faena'),
        operationalStatus,
        regulatoryStage,
        authorizedMonthlyTpm,
        effectiveManagerUid: projectData.effectiveManagerUid ?? projectData.primaryManagerUid ?? null,
        assignedMemberIds: Array.isArray(projectData.assignedMemberIds)
            ? projectData.assignedMemberIds
            : [],
        updatedAt: nowIso,
    };
}

/**
 * Núcleo puro y determinista de consolidación P8 (sin I/O Firestore) para uso en servidor y tests unitarios.
 */
