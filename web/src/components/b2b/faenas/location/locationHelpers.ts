import React from 'react';
import type {
    CriticalPoiCategory,
    CriticalPoiItem,
    OperationalGateEvaluation,
    ProjectLocationPrecision,
    SiteGeoIntelligence,
    SiteGeoPrecision,
    SiteGisFeature,
    SiteGisFeatureKind,
    SiteWaypointCategory,
} from '../../../../contracts/mining-projects.contracts';
import type { SovereignGeoTool } from '../../../geo/SovereignGeoMap';
import {
    buildCanonicalGeoFix,
    type ChileanGeodeticDatum,
} from '../../../../core/geo/wgs84UtmProjection';

export type StageViewMode = '2D' | '3D';
export type LocationEditMode = 'UTM' | 'WGS84';
export type RailSubmenu = 'NONE' | 'ROUTE' | 'LAYERS';
export type MapBasemapOption = 'google-hybrid' | 'google-satellite';

export interface PendingLocationPayload {
    mode: LocationEditMode;
    eastingM?: number;
    northingM?: number;
    zone?: number;
    hemisphere?: 'S' | 'N';
    datum?: ChileanGeodeticDatum;
    lat?: number;
    lng?: number;
}

export interface LocationFallbackInput {
    projectId: string;
    projectName: string;
    accountId: string;
    coordinates?: { lat: number; lng: number } | null;
    utmCoordinate?: string | null;
    region?: string | null;
    commune?: string | null;
    locationPrecision?: ProjectLocationPrecision | null;
    hasExactLocation?: boolean | null;
}

export const WAYPOINT_CATEGORIES: readonly SiteWaypointCategory[] = [
    'BOCAMINA',
    'ACOPIO',
    'BOTADERO',
    'POLVORIN',
    'ZONA_SEGURIDAD',
    'ACCESO',
    'PLANTA',
];

export const FLAT_ICON_BTN_CLASS =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

export const EMERGENCY_CATEGORIES: ReadonlySet<CriticalPoiCategory> = new Set([
    'HEALTH_URGENCY',
    'FIRE_RESCUE',
    'POLICE',
    'SERNAGEOMIN',
]);

export const EMERGENCY_ORDER: CriticalPoiCategory[] = [
    'HEALTH_URGENCY',
    'FIRE_RESCUE',
    'POLICE',
    'SERNAGEOMIN',
];

export const LOGISTICS_ORDER: CriticalPoiCategory[] = [
    'NEAREST_LOCALITY',
    'FUEL_DIESEL',
    'ENAMI_BUYER',
];

export function formatMetersMetric(m: number): string {
    if (!Number.isFinite(m) || m <= 0) return '0 m';
    if (m >= 1000) {
        return `${(m / 1000).toFixed(2).replace('.', ',')} km`;
    }
    return `${Math.round(m).toLocaleString('es-CL')} m`;
}

export function formatAreaMetric(areaM2: number, areaHa: number): string {
    if (!Number.isFinite(areaM2) || areaM2 <= 0) return '0 m²';
    if (areaM2 < 10_000) {
        return `${Math.round(areaM2).toLocaleString('es-CL')} m²`;
    }
    return `${areaHa.toFixed(2).replace('.', ',')} ha`;
}

export function formatDecimalComma(value: number, decimals: number = 1): string {
    if (!Number.isFinite(value)) return '0';
    return value.toFixed(decimals).replace('.', ',');
}

export function mapToolToGisKind(tool: SovereignGeoTool): SiteGisFeatureKind | null {
    switch (tool) {
        case 'MEASURE':
        case 'FREE_TRACK':
            return 'FREE_TRACK';
        case 'AREA':
            return 'POLYGON';
        case 'BLAST_RADIUS':
            return 'BLAST_RADIUS';
        case 'ROAD_ROUTE':
            return 'ROAD_ROUTE';
        case 'WAYPOINT':
            return 'WAYPOINT';
        default:
            return null;
    }
}

export function renderGisKindIcon(kind: SiteGisFeatureKind, className: string): React.ReactNode {
    switch (kind) {
        case 'WAYPOINT':
            return React.createElement(
                'span',
                { className: `material-symbols-outlined ${className}` },
                'place'
            );
        case 'FREE_TRACK':
            return React.createElement(
                'span',
                { className: `material-symbols-outlined ${className}` },
                'polyline'
            );
        case 'ROAD_ROUTE':
            return React.createElement(
                'span',
                { className: `material-symbols-outlined ${className}` },
                'route'
            );
        case 'POLYGON':
            return React.createElement(
                'span',
                { className: `material-symbols-outlined ${className}` },
                'square_foot'
            );
        case 'BLAST_RADIUS':
            return React.createElement(
                'span',
                { className: `material-symbols-outlined ${className}` },
                'radio_button_checked'
            );
    }
}

export function formatFeatureShortMetric(feature: SiteGisFeature): string {
    if (feature.kind === 'BLAST_RADIUS') {
        const r = feature.radiusM ?? 0;
        const areaHa = (Math.PI * r * r) / 10_000;
        return `R ${Math.round(r)} m · ${formatDecimalComma(areaHa, 2)} ha`;
    }
    if (feature.kind === 'POLYGON') {
        const areaM2 = feature.metrics?.areaM2 ?? 0;
        const areaHa = feature.metrics?.areaHa ?? areaM2 / 10_000;
        return formatAreaMetric(areaM2, areaHa);
    }
    if (feature.kind === 'ROAD_ROUTE') {
        const distM = feature.metrics?.distanceM ?? 0;
        const km = distM / 1000;
        const min = feature.metrics?.durationMin;
        return typeof min === 'number' && Number.isFinite(min)
            ? `${formatDecimalComma(km, 1)} km · ${Math.round(min)} min`
            : `${formatDecimalComma(km, 1)} km`;
    }
    if (feature.kind === 'FREE_TRACK') {
        const distM = feature.metrics?.distanceM ?? 0;
        return formatMetersMetric(distM);
    }
    const v0 = feature.vertices[0];
    if (v0?.utmFormatted) return v0.utmFormatted;
    if (v0) return `${v0.lat.toFixed(5)}, ${v0.lng.toFixed(5)}`;
    return '--';
}

export function inferDefaultZoneFromRegion(region?: string | null): number {
    const norm = String(region || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase();
    if (
        norm &&
        /(NUBLE|BIOBIO|BIO[\s-]*BIO|ARAUCANIA|LOS RIOS|LOS LAGOS|AYSEN|AISEN|MAGALLANES)/.test(
            norm
        )
    ) {
        return 18;
    }
    return 19;
}

export function getPoiCategoryIcon(category: CriticalPoiCategory): string {
    switch (category) {
        case 'HEALTH_URGENCY':
            return 'local_hospital';
        case 'FIRE_RESCUE':
            return 'local_fire_department';
        case 'POLICE':
            return 'local_police';
        case 'SERNAGEOMIN':
            return 'gavel';
        case 'FUEL_DIESEL':
            return 'local_gas_station';
        case 'NEAREST_LOCALITY':
            return 'location_city';
        case 'ENAMI_BUYER':
            return 'factory';
        default:
            return 'location_city';
    }
}

export function getPoiCategoryI18nKey(category: CriticalPoiCategory): [string, string] {
    switch (category) {
        case 'HEALTH_URGENCY':
            return ['b2b_location.cat_health', 'URGENCIA / SALUD'];
        case 'FIRE_RESCUE':
            return ['b2b_location.cat_fire', 'BOMBEROS / RESCATE'];
        case 'POLICE':
            return ['b2b_location.cat_police', 'CARABINEROS'];
        case 'SERNAGEOMIN':
            return ['b2b_location.cat_sernageomin', 'SERNAGEOMIN'];
        case 'FUEL_DIESEL':
            return ['b2b_location.cat_fuel', 'SERVICENTRO DIÉSEL'];
        case 'NEAREST_LOCALITY':
            return ['b2b_location.cat_locality', 'LOCALIDAD BASE'];
        case 'ENAMI_BUYER':
            return ['b2b_location.cat_enami', 'PLANTA / PODER ENAMI'];
        default:
            return ['b2b_location.cat_locality', category];
    }
}

export function getGateShortLabel(
    code: OperationalGateEvaluation['code'],
    t: (key: string, fallback: string) => string
): string {
    switch (code) {
        case 'CRANE_LIFT':
            return t('b2b_location.gate_crane_short', 'IZAJE');
        case 'BLASTING':
            return t('b2b_location.gate_blasting_short', 'TRONADURA');
        case 'FIELD_CREW':
            return t('b2b_location.gate_crew_short', 'PERSONAL');
        case 'HAUL_ACCESS':
            return t('b2b_location.gate_access_short', 'ACCESOS');
        default:
            return code;
    }
}

export function evaluatePoiException(poi: CriticalPoiItem): {
    isAlert: boolean;
    reasonKey: string | null;
    reasonDefault: string;
} {
    if (
        poi.category === 'HEALTH_URGENCY' &&
        typeof poi.durationMin === 'number' &&
        poi.durationMin > 60
    ) {
        return {
            isAlert: true,
            reasonKey: 'b2b_location.urgency_gt60_alert',
            reasonDefault: 'URGENCIA > 60 MIN',
        };
    }
    if (
        poi.category === 'FUEL_DIESEL' &&
        typeof poi.distanceKm === 'number' &&
        poi.distanceKm > 50
    ) {
        return {
            isAlert: true,
            reasonKey: 'b2b_location.diesel_gt50_alert',
            reasonDefault: 'DIÉSEL > 50 KM',
        };
    }
    if (poi.hasUnpavedApproachWarning) {
        return {
            isAlert: true,
            reasonKey: 'b2b_location.unpaved_warning',
            reasonDefault: 'TRAMO HUELLA MINERA',
        };
    }
    return { isAlert: false, reasonKey: null, reasonDefault: '' };
}

export function formatDistanceMin(
    distanceKm: number | null | undefined,
    durationMin: number | null | undefined
): string {
    const kmPart =
        typeof distanceKm === 'number' && Number.isFinite(distanceKm)
            ? `${distanceKm.toFixed(1).replace('.', ',')} km`
            : '-- km';
    const minPart =
        typeof durationMin === 'number' && Number.isFinite(durationMin)
            ? `${Math.round(durationMin)} min`
            : '-- min';
    return `${kmPart} · ${minPart}`;
}

export function sanitizeTelHref(phone: string): string {
    return `tel:${phone.replace(/[^\d+]/g, '')}`;
}

export function isExactGeoPrecision(
    precision: ProjectLocationPrecision | SiteGeoPrecision | null | undefined
): precision is Exclude<SiteGeoPrecision, 'COMMUNE_CENTROID'> {
    return precision === 'EXACT_KMZ' || precision === 'EXACT_UTM' || precision === 'EXACT_GPS';
}

export function buildLocalFallbackIntelligence(
    input: LocationFallbackInput
): SiteGeoIntelligence | null {
    if (
        !input.coordinates ||
        !Number.isFinite(input.coordinates.lat) ||
        !Number.isFinite(input.coordinates.lng)
    ) {
        return null;
    }
    if (
        input.hasExactLocation === false ||
        input.locationPrecision === 'COMMUNE_CENTROID' ||
        input.locationPrecision === 'NONE'
    ) {
        return null;
    }
    try {
        const normLat = Number(input.coordinates.lat.toFixed(6));
        const normLng = Number(input.coordinates.lng.toFixed(6));
        const fix = buildCanonicalGeoFix({
            lat: normLat,
            lng: normLng,
            source: 'MANUAL_INPUT',
        });
        const precision: SiteGeoPrecision = isExactGeoPrecision(input.locationPrecision)
            ? input.locationPrecision
            : input.utmCoordinate
              ? 'EXACT_UTM'
              : 'EXACT_GPS';
        return {
            projectId: input.projectId,
            tenantId: input.accountId,
            coordinates: { lat: fix.lat, lng: fix.lng },
            precision,
            hasExactLocation: true,
            utmFormatted: input.utmCoordinate || fix.utm.formatted,
            utmZone: fix.utm.zone,
            utmBand: fix.utm.band,
            epsg: fix.utm.epsg,
            datum: fix.utm.datum,
            elevationM: null,
            hipobariaDs594Active: false,
            addressFormatted: null,
            region: input.region || null,
            commune: input.commune || null,
            kmzAsset: null,
            criticalPois: [],
            google3DTilesAvailable: false,
            sourcesUsed: ['LOCAL_COORDINATES'],
            computedAtMs: Date.now(),
            expiresAtMs: Date.now() + 86_400_000,
        };
    } catch {
        return null;
    }
}
