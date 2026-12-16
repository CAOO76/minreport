import crypto from 'node:crypto';
import { db } from '../../config/firebase';
import { env } from '../../config/env';
import { resolveGoogleMapsApiKey } from '../../config/secrets';
import {
    FuelPriceSummaryStatsSchema,
    FuelStationPriceItemSchema,
    SiteFuelPriceHistoryRecordSchema,
    SiteFuelPricesReportSchema,
    type FuelPriceSummaryStats,
    type FuelStationPriceItem,
    type SiteFuelPriceHistoryRecord,
    type SiteFuelPricesReport,
} from '../../contracts/mining-projects.contracts';
import {
    hasCneApiCredentialsConfigured,
    haversineDistanceKm,
    queryCneDieselStationsNearby,
} from './chileReferenceDatasets';
import { getLocalDateIso } from './solarAstronomy';
import { SiteGeoIntelligenceService } from './SiteGeoIntelligenceService';

/**
 * REPORTE SOBERANO DE PRECIOS DE COMBUSTIBLES POR FAENA (`southamerica-west1`)
 *
 * - Integra tarifas reales CNE `Bencina en Línea` v4 (`Diésel`, `93`, `95`, `97`, `Kerosene`)
 *   y respaldo de ubicación de estaciones vía Google Places `gas_station`.
 * - Tolerancia cero a precios inventados: si faltan credenciales CNE, reporta `dieselClp: null`
 *   y estado `STATIONS_ONLY_NO_CNE_CREDENTIALS`.
 * - Calcula costo efectivo por litro en carga de 1.000 L (traslado ida/vuelta `0.25 L/km`).
 * - Registra historial diario encadenado con SHA-256 en `fuel_price_history/{YYYY-MM-DD}`.
 */

const GENESIS_PREV_SHA256 = '0'.repeat(64);
const TRANSFER_CONSUMPTION_L_PER_KM = 0.25;
const REFERENCE_LOAD_LITERS = 1000;

export interface FuelReportInput {
    projectId: string;
    tenantId: string;
    lat: number;
    lng: number;
    radiusKm?: number;
}

export interface RawFuelStationInput {
    id: string;
    brand: string;
    name: string;
    address: string;
    commune: string;
    lat: number;
    lng: number;
    distanceKm: number;
    open24h: boolean | null;
    serviceMode: 'ASISTIDO' | 'AUTOSERVICIO' | 'MIXTO' | null;
    dieselClp: number | null;
    gasoline93Clp: number | null;
    gasoline95Clp: number | null;
    gasoline97Clp: number | null;
    keroseneClp: number | null;
    updatedAtIso: string | null;
    sourceProvider: 'CNE_BENCINA' | 'GOOGLE_PLACES';
    googleMapsDirectionsUrl: string;
}

function isTestRuntime(): boolean {
    return env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test';
}

function computeAverage(values: Array<number | null | undefined>): number | null {
    const valid = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
    if (valid.length === 0) return null;
    return Math.round(valid.reduce((acc, n) => acc + n, 0) / valid.length);
}

/**
 * Calcula resumen estadístico, delta respecto al promedio y costo efectivo para carga de 1.000 L.
 */
export function computeFuelPriceSummaryAndEffectiveCost(rawStations: RawFuelStationInput[]): {
    stations: FuelStationPriceItem[];
    summary: FuelPriceSummaryStats;
} {
    const dieselValues = rawStations
        .map((s) => s.dieselClp)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);

    const dieselMinClp = dieselValues.length > 0 ? Math.min(...dieselValues) : null;
    const dieselMaxClp = dieselValues.length > 0 ? Math.max(...dieselValues) : null;
    const dieselAvgClp = computeAverage(dieselValues);

    const enriched = rawStations.map((s) => {
        const effectiveDieselClpPer1000L =
            typeof s.dieselClp === 'number' && s.dieselClp > 0
                ? Math.round(
                      s.dieselClp +
                          (s.distanceKm * 2 * TRANSFER_CONSUMPTION_L_PER_KM * s.dieselClp) /
                              REFERENCE_LOAD_LITERS
                  )
                : null;
        const deltaVsAvgDieselClp =
            typeof s.dieselClp === 'number' && dieselAvgClp !== null
                ? Math.round(s.dieselClp - dieselAvgClp)
                : null;

        return FuelStationPriceItemSchema.parse({
            ...s,
            distanceKm: Math.round(s.distanceKm * 10) / 10,
            effectiveDieselClpPer1000L,
            deltaVsAvgDieselClp,
        });
    });

    enriched.sort((a, b) => {
        const effA = a.effectiveDieselClpPer1000L ?? Number.POSITIVE_INFINITY;
        const effB = b.effectiveDieselClpPer1000L ?? Number.POSITIVE_INFINITY;
        if (effA !== effB) return effA - effB;
        return a.distanceKm - b.distanceKm;
    });

    const stationsWithDiesel = enriched.filter((s) => typeof s.dieselClp === 'number' && s.dieselClp > 0);
    const cheapestStation =
        stationsWithDiesel.length > 0
            ? [...stationsWithDiesel].sort((a, b) => (a.dieselClp ?? 999999) - (b.dieselClp ?? 999999))[0]
            : null;

    const estimatedSavings1000LClp =
        dieselMinClp !== null && dieselMaxClp !== null && dieselMaxClp >= dieselMinClp
            ? Math.round((dieselMaxClp - dieselMinClp) * REFERENCE_LOAD_LITERS)
            : null;

    const summary = FuelPriceSummaryStatsSchema.parse({
        dieselMinClp,
        dieselAvgClp,
        dieselMaxClp,
        gasoline93AvgClp: computeAverage(enriched.map((s) => s.gasoline93Clp)),
        gasoline95AvgClp: computeAverage(enriched.map((s) => s.gasoline95Clp)),
        gasoline97AvgClp: computeAverage(enriched.map((s) => s.gasoline97Clp)),
        keroseneAvgClp: computeAverage(enriched.map((s) => s.keroseneClp)),
        estimatedSavings1000LClp,
        cheapestDieselStationId: cheapestStation?.id ?? null,
        cheapestDieselStationName: cheapestStation?.name ?? null,
    });

    return { stations: enriched, summary };
}

function sortKeysCanonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortKeysCanonical);
    if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(obj).sort()) {
            if (obj[k] !== undefined) out[k] = sortKeysCanonical(obj[k]);
        }
        return out;
    }
    return value;
}

export function computeFuelHistoryRecordSha256(
    recordWithoutHash: Omit<SiteFuelPriceHistoryRecord, 'recordSha256'>
): string {
    const canonical = JSON.stringify(sortKeysCanonical(recordWithoutHash));
    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function escapeCsvCell(val: unknown): string {
    const raw = val === null || val === undefined ? '' : String(val);
    return /[",\n\r]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
}

export function formatFuelReportAsCsv(report: SiteFuelPricesReport): string {
    const headers = [
        'date_iso',
        'project_id',
        'provider_status',
        'station_id',
        'brand',
        'station_name',
        'commune',
        'address',
        'distance_km',
        'service_mode',
        'open_24h',
        'diesel_clp',
        'effective_diesel_1000l_clp',
        'delta_vs_avg_clp',
        'gasoline_93_clp',
        'gasoline_95_clp',
        'gasoline_97_clp',
        'kerosene_clp',
        'source_provider',
    ];
    const lines = [headers.join(',')];
    for (const s of report.stations) {
        lines.push(
            [
                report.dateIso,
                report.projectId,
                report.providerStatus,
                s.id,
                s.brand,
                s.name,
                s.commune,
                s.address,
                s.distanceKm,
                s.serviceMode ?? '',
                s.open24h === null ? '' : s.open24h ? 'TRUE' : 'FALSE',
                s.dieselClp ?? '',
                s.effectiveDieselClpPer1000L ?? '',
                s.deltaVsAvgDieselClp ?? '',
                s.gasoline93Clp ?? '',
                s.gasoline95Clp ?? '',
                s.gasoline97Clp ?? '',
                s.keroseneClp ?? '',
                s.sourceProvider,
            ]
                .map(escapeCsvCell)
                .join(',')
        );
    }
    return lines.join('\n');
}

export function formatFuelHistoryAsCsv(records: SiteFuelPriceHistoryRecord[]): string {
    const headers = [
        'date_iso',
        'project_id',
        'provider_status',
        'stations_count',
        'diesel_min_clp',
        'diesel_avg_clp',
        'diesel_max_clp',
        'savings_1000l_clp',
        'cheapest_station',
        'record_sha256',
        'previous_record_sha256',
    ];
    const lines = [headers.join(',')];
    for (const r of records) {
        lines.push(
            [
                r.dateIso,
                r.projectId,
                r.providerStatus,
                r.stationsCount,
                r.summary.dieselMinClp ?? '',
                r.summary.dieselAvgClp ?? '',
                r.summary.dieselMaxClp ?? '',
                r.summary.estimatedSavings1000LClp ?? '',
                r.summary.cheapestDieselStationName ?? '',
                r.recordSha256,
                r.previousRecordSha256 ?? '',
            ]
                .map(escapeCsvCell)
                .join(',')
        );
    }
    return lines.join('\n');
}

async function fetchGoogleGasStationsFallback(
    originLat: number,
    originLng: number,
    radiusKm: number,
    apiKey: string
): Promise<RawFuelStationInput[]> {
    try {
        const res = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': apiKey,
                'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location',
            },
            body: JSON.stringify({
                includedTypes: ['gas_station'],
                maxResultCount: 10,
                rankPreference: 'DISTANCE',
                locationRestriction: {
                    circle: {
                        center: { latitude: originLat, longitude: originLng },
                        radius: Math.min(50000, Math.max(5000, radiusKm * 1000)),
                    },
                },
            }),
            signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return [];
        const json = (await res.json()) as { places?: any[] };
        const places = Array.isArray(json?.places) ? json.places : [];
        return places
            .map((p): RawFuelStationInput | null => {
                const sLat = Number(p?.location?.latitude);
                const sLng = Number(p?.location?.longitude);
                const name = String(p?.displayName?.text || '').trim();
                if (!name || !Number.isFinite(sLat) || !Number.isFinite(sLng)) return null;
                const dist = haversineDistanceKm(originLat, originLng, sLat, sLng);
                return {
                    id: `gplaces_fuel_${String(p?.id || `${sLat.toFixed(4)}_${sLng.toFixed(4)}`).slice(0, 48)}`,
                    brand: name.split(/\s+/)[0] || name,
                    name,
                    address: String(p?.formattedAddress || ''),
                    commune: '',
                    lat: sLat,
                    lng: sLng,
                    distanceKm: dist,
                    open24h: null,
                    serviceMode: null,
                    dieselClp: null,
                    gasoline93Clp: null,
                    gasoline95Clp: null,
                    gasoline97Clp: null,
                    keroseneClp: null,
                    updatedAtIso: null,
                    sourceProvider: 'GOOGLE_PLACES',
                    googleMapsDirectionsUrl: `https://www.google.com/maps/dir/?api=1&origin=${originLat.toFixed(6)},${originLng.toFixed(6)}&destination=${sLat.toFixed(6)},${sLng.toFixed(6)}&travelmode=driving`,
                };
            })
            .filter((x): x is RawFuelStationInput => x !== null);
    } catch {
        return [];
    }
}

/**
 * Filtra estaciones de combustible por proximidad relativa a la faena,
 * evitando arrastrar servicentros de ciudades lejanas (ej. Taltal vs Antofagasta).
 */
export function filterFuelStationsByProximity<T extends { distanceKm: number }>(
    stations: T[],
    maxCount: number = 10
): T[] {
    if (stations.length === 0) return [];
    const sorted = [...stations].sort((a, b) => a.distanceKm - b.distanceKm);
    const d1 = sorted[0].distanceKm;
    const maxAllowedKm =
        d1 <= 40
            ? Math.min(70, Math.max(d1 * 2.5, d1 + 25))
            : d1 <= 80
              ? Math.min(90, Math.max(d1 * 1.8, d1 + 25))
              : d1 + 25;
    return sorted
        .filter((s) => s.distanceKm <= maxAllowedKm)
        .slice(0, Math.max(1, maxCount));
}

export class SiteFuelPricesService {
    private static readonly HISTORY_SUBCOLLECTION = 'fuel_price_history';

    public static async getFuelPricesReport(input: FuelReportInput): Promise<SiteFuelPricesReport> {
        const nowMs = Date.now();
        const dateIso = getLocalDateIso(new Date(nowMs), 'America/Santiago');
        const hasExplicitRadius =
            typeof input.radiusKm === 'number' && Number.isFinite(input.radiusKm);
        const initialRadiusKm = Math.max(10, Math.min(200, Math.round(input.radiusKm ?? 60)));
        const isForcedAbove60 = hasExplicitRadius && (input.radiusKm as number) > 60;
        const adaptiveRadii = isForcedAbove60
            ? [initialRadiusKm]
            : Array.from(new Set([initialRadiusKm, 100, 150])).sort((a, b) => a - b);
        let effectiveRadiusKm = initialRadiusKm;

        const cneConfigured = await hasCneApiCredentialsConfigured();
        const sourcesUsed = new Set<string>();

        let rawStations: RawFuelStationInput[] = [];
        let providerStatus: SiteFuelPricesReport['providerStatus'] = cneConfigured
            ? 'CNE_UPSTREAM_UNAVAILABLE'
            : 'STATIONS_ONLY_NO_CNE_CREDENTIALS';

        if (!isTestRuntime() && cneConfigured) {
            for (const stepRadiusKm of adaptiveRadii) {
                effectiveRadiusKm = stepRadiusKm;
                const cneList = await queryCneDieselStationsNearby({
                    lat: input.lat,
                    lng: input.lng,
                    maxRadiusKm: stepRadiusKm,
                    limit: 15,
                });
                if (cneList.length > 0) {
                    providerStatus = 'LIVE_CNE_V4';
                    sourcesUsed.add('CNE_BENCINA_EN_LINEA_V4');
                    rawStations = cneList.map((c) => ({
                        id: c.id,
                        brand: c.brand,
                        name: c.name,
                        address: c.address,
                        commune: c.commune,
                        lat: c.lat,
                        lng: c.lng,
                        distanceKm: c.distanceKm,
                        open24h: c.open24h,
                        serviceMode: c.serviceMode ?? null,
                        dieselClp: c.dieselPriceClp,
                        gasoline93Clp: c.gasoline93Clp ?? null,
                        gasoline95Clp: c.gasoline95Clp ?? null,
                        gasoline97Clp: c.gasoline97Clp ?? null,
                        keroseneClp: c.keroseneClp ?? null,
                        updatedAtIso: c.updatedAtIso ?? null,
                        sourceProvider: 'CNE_BENCINA',
                        googleMapsDirectionsUrl: `https://www.google.com/maps/dir/?api=1&origin=${input.lat.toFixed(6)},${input.lng.toFixed(6)}&destination=${c.lat.toFixed(6)},${c.lng.toFixed(6)}&travelmode=driving`,
                    }));
                    break;
                }
            }
        }

        // Si CNE no entregó filas, entregar estaciones reales cercanas sin inventar precios
        if (rawStations.length === 0 && !isTestRuntime()) {
            const googleKey = await resolveGoogleMapsApiKey();
            if (googleKey) {
                rawStations = await fetchGoogleGasStationsFallback(
                    input.lat,
                    input.lng,
                    effectiveRadiusKm,
                    googleKey
                );
                if (rawStations.length > 0) sourcesUsed.add('GOOGLE_PLACES_NEW');
            }
            if (rawStations.length === 0) {
                const cachedGeo = await SiteGeoIntelligenceService.getCachedIntelligence(
                    input.projectId
                ).catch(() => null);
                const cachedFuel: RawFuelStationInput[] = (cachedGeo?.criticalPois || [])
                    .filter((p) => p.category === 'FUEL_DIESEL')
                    .map((p) => ({
                        id: p.id,
                        brand: p.subCategory || p.name.split(/\s+/)[0] || 'Servicentro',
                        name: p.name,
                        address: p.address || '',
                        commune: '',
                        lat: p.lat,
                        lng: p.lng,
                        distanceKm:
                            typeof p.distanceKm === 'number'
                                ? p.distanceKm
                                : haversineDistanceKm(input.lat, input.lng, p.lat, p.lng),
                        open24h: p.open24h ?? null,
                        serviceMode: null,
                        dieselClp: p.dieselPriceClp ?? null,
                        gasoline93Clp: null,
                        gasoline95Clp: null,
                        gasoline97Clp: null,
                        keroseneClp: null,
                        updatedAtIso: null,
                        sourceProvider: 'GOOGLE_PLACES' as const,
                        googleMapsDirectionsUrl: p.googleMapsDirectionsUrl,
                    }))
                    .filter((s) => s.distanceKm <= effectiveRadiusKm);
                if (cachedFuel.length > 0) {
                    sourcesUsed.add('CACHED_CRITICAL_POIS');
                    rawStations = cachedFuel;
                }
            }
        }

        const proximityStations = filterFuelStationsByProximity(rawStations, 10);
        const { stations, summary } = computeFuelPriceSummaryAndEffectiveCost(proximityStations);
        const report = SiteFuelPricesReportSchema.parse({
            projectId: input.projectId,
            tenantId: input.tenantId,
            dateIso,
            radiusKm: effectiveRadiusKm,
            cneConfigured,
            providerStatus,
            summary,
            stations: stations.slice(0, 30),
            sourcesUsed: Array.from(sourcesUsed),
            computedAtMs: nowMs,
        });

        // Persistir snapshot diario en caja negra solo cuando hay tarifas reales CNE
        if (!isTestRuntime() && providerStatus === 'LIVE_CNE_V4' && stations.length > 0) {
            try {
                const projRef = db.collection('project_profiles').doc(input.projectId);
                const prevSnap = await projRef
                    .collection(this.HISTORY_SUBCOLLECTION)
                    .where('dateIso', '<', dateIso)
                    .orderBy('dateIso', 'desc')
                    .limit(1)
                    .get();
                const prevSha =
                    (prevSnap.docs?.[0]?.data()?.recordSha256 as string | undefined) ||
                    GENESIS_PREV_SHA256;

                const baseRec: Omit<SiteFuelPriceHistoryRecord, 'recordSha256'> = {
                    dateIso,
                    projectId: input.projectId,
                    tenantId: input.tenantId,
                    radiusKm: effectiveRadiusKm,
                    stationsCount: stations.length,
                    summary,
                    providerStatus,
                    capturedAtIso: new Date(nowMs).toISOString(),
                    previousRecordSha256: prevSha,
                };
                const historyRec = SiteFuelPriceHistoryRecordSchema.parse({
                    ...baseRec,
                    recordSha256: computeFuelHistoryRecordSha256(baseRec),
                });
                await projRef
                    .collection(this.HISTORY_SUBCOLLECTION)
                    .doc(dateIso)
                    .set(historyRec, { merge: false });
            } catch (err) {
                console.warn('[FUEL-PRICES] Advertencia persistiendo historial combustible:', err);
            }
        }

        return report;
    }

    public static async listFuelPriceHistory(
        projectId: string,
        options: { from?: string; to?: string; limit?: number } = {}
    ): Promise<SiteFuelPriceHistoryRecord[]> {
        if (isTestRuntime()) return [];
        const limit = Math.max(1, Math.min(365, options.limit ?? 90));
        let query: any = db
            .collection('project_profiles')
            .doc(projectId)
            .collection(this.HISTORY_SUBCOLLECTION);
        if (options.from) query = query.where('dateIso', '>=', options.from);
        if (options.to) query = query.where('dateIso', '<=', options.to);
        query = query.orderBy('dateIso', 'desc').limit(limit);
        const snap = await query.get();
        const out: SiteFuelPriceHistoryRecord[] = [];
        for (const d of snap.docs || []) {
            const parsed = SiteFuelPriceHistoryRecordSchema.safeParse(d.data());
            if (parsed.success) out.push(parsed.data);
        }
        return out;
    }
}
