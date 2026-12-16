import {
    SiteGeologicalHazardProfileSchema,
    type SiteGeologicalHazardProfile,
} from '../../contracts/mining-projects.contracts';
import { haversineDistanceKm } from './chileReferenceDatasets';

/**
 * CATÁLOGO GEOLÓGICO E HÍDRICO SOBERANO — CHILE (SERNAGEOMIN RNVV + DGA)
 *
 * Fuentes oficiales de referencia:
 * - Red Nacional de Vigilancia Volcánica (RNVV / OVDAS - SERNAGEOMIN).
 * - Direccion General de Aguas (DGA) — Cuencas hidrográficas y zonas de activación de quebradas áridas.
 * - DS 594 Hipobaria (>= 3.000 m.s.n.m.) y susceptibilidad geomorfológica cordillerana.
 */

export interface ActiveVolcanoEntry {
    id: string;
    name: string;
    region: string;
    lat: number;
    lng: number;
}

export interface DgaBasinEntry {
    id: string;
    name: string;
    minLat: number;
    maxLat: number;
    aridFlashFloodZone: boolean;
    aliases: string[];
}

export const SERNAGEOMIN_ACTIVE_VOLCANOES: ReadonlyArray<ActiveVolcanoEntry> = [
    { id: 'rnvv-taapaca', name: 'Volcán Taapaca', region: 'Arica y Parinacota', lat: -18.112, lng: -69.509 },
    { id: 'rnvv-guallatiri', name: 'Volcán Guallatiri', region: 'Arica y Parinacota', lat: -18.423, lng: -69.089 },
    { id: 'rnvv-isluga', name: 'Volcán Isluga', region: 'Tarapacá', lat: -19.155, lng: -68.820 },
    { id: 'rnvv-irruputuncu', name: 'Volcán Irruputuncu', region: 'Tarapacá', lat: -20.735, lng: -68.557 },
    { id: 'rnvv-ollague', name: 'Volcán Ollagüe', region: 'Antofagasta', lat: -21.300, lng: -68.643 },
    { id: 'rnvv-san-pedro', name: 'Volcán San Pedro', region: 'Antofagasta', lat: -21.888, lng: -68.405 },
    { id: 'rnvv-lascar', name: 'Volcán Láscar', region: 'Antofagasta', lat: -23.363, lng: -67.731 },
    { id: 'rnvv-ojos-salado', name: 'Volcán Ojos del Salado', region: 'Atacama', lat: -27.111, lng: -68.539 },
    { id: 'rnvv-tupungatito', name: 'Volcán Tupungatito', region: 'Metropolitana', lat: -33.385, lng: -69.839 },
    { id: 'rnvv-san-jose', name: 'Volcán San José', region: 'Metropolitana', lat: -33.786, lng: -69.898 },
    { id: 'rnvv-maipo', name: 'Volcán Maipo', region: 'Metropolitana', lat: -34.161, lng: -69.833 },
    { id: 'rnvv-tinguiririca', name: 'Volcán Tinguiririca', region: "O'Higgins", lat: -34.808, lng: -70.355 },
    { id: 'rnvv-planchon', name: 'Volcán Planchón-Peteroa', region: 'Maule', lat: -35.240, lng: -70.570 },
    { id: 'rnvv-chillan', name: 'Nevados de Chillán', region: 'Ñuble', lat: -36.863, lng: -71.377 },
    { id: 'rnvv-villarrica', name: 'Volcán Villarrica', region: 'La Araucanía', lat: -39.420, lng: -71.930 },
];

export const CHILE_DGA_MINING_BASINS: ReadonlyArray<DgaBasinEntry> = [
    {
        id: 'dga-010-lluta',
        name: 'Cuenca Río Lluta / Azapa (DGA 012-013)',
        minLat: -19.0,
        maxLat: -17.5,
        aridFlashFloodZone: true,
        aliases: ['arica', 'camarones', 'putre'],
    },
    {
        id: 'dga-017-tamarugal',
        name: 'Pampa del Tamarugal (DGA 017)',
        minLat: -21.2,
        maxLat: -19.0,
        aridFlashFloodZone: true,
        aliases: ['iquique', 'pozo almonte', 'huara', 'pica'],
    },
    {
        id: 'dga-021-loa',
        name: 'Cuenca Río Loa (DGA 021)',
        minLat: -22.9,
        maxLat: -21.2,
        aridFlashFloodZone: true,
        aliases: ['calama', 'ollague', 'maria elena', 'tocopilla'],
    },
    {
        id: 'dga-025-salar-atacama',
        name: 'Cuenca Salar de Atacama (DGA 025)',
        minLat: -24.2,
        maxLat: -22.9,
        aridFlashFloodZone: true,
        aliases: ['san pedro de atacama', 'sierra gorda', 'peine'],
    },
    {
        id: 'dga-027-caracoles',
        name: 'Quebradas Costeras / Antofagasta-Taltal (DGA 027-029)',
        minLat: -25.9,
        maxLat: -23.5,
        aridFlashFloodZone: true,
        aliases: ['antofagasta', 'taltal', 'mejillones', 'baquedano'],
    },
    {
        id: 'dga-032-salado',
        name: 'Cuenca Río Salado / Chañaral (DGA 032)',
        minLat: -26.8,
        maxLat: -25.9,
        aridFlashFloodZone: true,
        aliases: ['chanaral', 'diego de almagro', 'el salvador'],
    },
    {
        id: 'dga-034-copiapo',
        name: 'Cuenca Río Copiapó (DGA 034)',
        minLat: -28.1,
        maxLat: -26.8,
        aridFlashFloodZone: true,
        aliases: ['copiapo', 'tierra amarilla', 'caldera', 'paipote'],
    },
    {
        id: 'dga-038-huasco',
        name: 'Cuenca Río Huasco (DGA 038)',
        minLat: -29.2,
        maxLat: -28.1,
        aridFlashFloodZone: true,
        aliases: ['vallenar', 'huasco', 'freirina', 'alto del carmen'],
    },
    {
        id: 'dga-043-elqui',
        name: 'Cuenca Río Elqui (DGA 043)',
        minLat: -30.2,
        maxLat: -29.2,
        aridFlashFloodZone: true,
        aliases: ['la serena', 'coquimbo', 'vicuna', 'andacollo'],
    },
    {
        id: 'dga-045-limari',
        name: 'Cuenca Río Limarí (DGA 045)',
        minLat: -31.3,
        maxLat: -30.2,
        aridFlashFloodZone: true,
        aliases: ['ovalle', 'punitaqui', 'combarbala', 'monte patria'],
    },
    {
        id: 'dga-047-choapa',
        name: 'Cuenca Río Choapa (DGA 047)',
        minLat: -32.1,
        maxLat: -31.3,
        aridFlashFloodZone: false,
        aliases: ['illapel', 'salamanca', 'los vilos', 'canela'],
    },
    {
        id: 'dga-051-petorca',
        name: 'Cuencas Ríos Petorca y La Ligua (DGA 051-052)',
        minLat: -32.6,
        maxLat: -32.1,
        aridFlashFloodZone: false,
        aliases: ['cabildo', 'petorca', 'la ligua'],
    },
    {
        id: 'dga-054-aconcagua',
        name: 'Cuenca Río Aconcagua (DGA 054)',
        minLat: -33.0,
        maxLat: -32.6,
        aridFlashFloodZone: false,
        aliases: ['los andes', 'san felipe', 'catemu', 'llaillay', 'putaendo'],
    },
    {
        id: 'dga-057-maipo',
        name: 'Cuenca Río Maipo (DGA 057)',
        minLat: -34.0,
        maxLat: -33.0,
        aridFlashFloodZone: false,
        aliases: ['santiago', 'tiltil', 'colina', 'lampa', 'san jose de maipo', 'melipilla'],
    },
    {
        id: 'dga-060-rapel',
        name: 'Cuenca Río Rapel / Cachapoal (DGA 060)',
        minLat: -35.0,
        maxLat: -34.0,
        aridFlashFloodZone: false,
        aliases: ['rancagua', 'machali', 'requinoa', 'rengo', 'doñihue'],
    },
];

function normalizeText(raw?: string | null): string {
    return String(raw || '')
        .trim()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

export function evaluateSiteGeologicalHazards(params: {
    lat: number;
    lng: number;
    elevationM: number | null;
    region?: string | null;
    commune?: string | null;
}): SiteGeologicalHazardProfile {
    let nearestVolcano = SERNAGEOMIN_ACTIVE_VOLCANOES[0];
    let nearestVolcDist = Number.POSITIVE_INFINITY;
    for (const v of SERNAGEOMIN_ACTIVE_VOLCANOES) {
        const d = haversineDistanceKm(params.lat, params.lng, v.lat, v.lng);
        if (d < nearestVolcDist) {
            nearestVolcDist = d;
            nearestVolcano = v;
        }
    }
    const roundedVolcDist = Math.round(nearestVolcDist * 10) / 10;

    const normPlace = normalizeText(`${params.commune || ''} ${params.region || ''}`);
    let basin = CHILE_DGA_MINING_BASINS.find(
        (b) => normPlace && b.aliases.some((alias) => normPlace.includes(alias))
    );
    if (!basin) {
        basin = CHILE_DGA_MINING_BASINS.find(
            (b) => params.lat >= b.minLat && params.lat <= b.maxLat
        );
    }
    if (!basin) {
        const fallbackArid = params.lat > -31.5;
        basin = {
            id: 'dga-general',
            name: fallbackArid
                ? 'Cuenca Arreica / Quebrada Norte de Chile (DGA)'
                : 'Cuenca Hidrográfica Regional Chile (DGA)',
            minLat: -56,
            maxLat: -17,
            aridFlashFloodZone: fallbackArid,
            aliases: [],
        };
    }

    const elev = typeof params.elevationM === 'number' && Number.isFinite(params.elevationM)
        ? params.elevationM
        : null;
    const hipobariaDs594Active = elev !== null && elev >= 3000;

    let landslideSusceptibility: 'LOW' | 'MODERATE' | 'HIGH' = 'LOW';
    if ((elev !== null && elev >= 2600) || (basin.aridFlashFloodZone && (elev === null || elev >= 1200))) {
        landslideSusceptibility = elev !== null && elev >= 3000 ? 'HIGH' : 'MODERATE';
    } else if (elev !== null && elev >= 1200) {
        landslideSusceptibility = 'MODERATE';
    }

    return SiteGeologicalHazardProfileSchema.parse({
        nearestVolcanoName: nearestVolcano.name,
        nearestVolcanoRegion: nearestVolcano.region,
        nearestVolcanoDistanceKm: roundedVolcDist,
        volcanoProximityAlert: roundedVolcDist <= 80,
        hydroBasinName: basin.name,
        aridFlashFloodZone: basin.aridFlashFloodZone,
        landslideSusceptibility,
        hipobariaDs594Active,
        elevationM: elev,
        sourceCatalogs: ['SERNAGEOMIN_RNVV', 'DGA_CUENCAS_CL', 'DS594_ALTITUD'],
    });
}
