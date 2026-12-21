import { z } from 'zod';
import type { CanonicalGeoFix } from '../../contracts/geo.contracts';
import {
    computeEffectiveLegalExpiryDate,
    EnamiPadronDocumentSchema,
    EnamiPadronStatusSchema,
    OfftakeSummarySchema,
    type DynamicContractFact,
    type EnamiPadronDocument,
    type EnamiPadronDocumentCategory,
    type MiningDocumentCategory,
    type OfftakeSummary,
    type SiteGisFeatureKind,
    type SiteGisMetrics,
    type SiteGisVertex,
} from '../../contracts/mining-projects.contracts';
import {
    computePolygonMetrics,
    computePolylineMetrics,
    decodeEncodedPolylineLatLng,
    generateBlastRadiusRing,
    RAMP_ALERT_GRADE_PCT,
    RAMP_CRITICAL_ALERT_GRADE_PCT,
    SLOPE_ALERT_DEG,
} from '../../core/geo/gisMeasurementKernel';
import {
    buildCanonicalGeoFix,
    parseChileanUtmString,
    utmToWgs84WithDatum,
    wgs84ToUtm,
    type ChileanGeodeticDatum,
} from '../../core/geo/wgs84UtmProjection';
import {
    isPrivateEconomicFact,
    isPrivateEconomicSection,
    isPrivateEconomicText,
} from '../../core/mining/pillars/privacy';
import {
    parseChileanUtmFlexible,
    sanitizeUtmVerticesArray,
} from '../../core/mining/pillars/shared';
import {
    normalizeIsoDateOnly,
    parsePositiveNumericHintForTenure,
} from './project-helpers';

/**
 * Helpers de segregación comercial/operacional (ENAMI, offtake privado),
 * proyección geodésica chilena y medición/auditoría GIS.
 */

export const ENAMI_DOC_CATEGORIES = new Set<MiningDocumentCategory>([
    'ENAMI_PADRON',
    'ENAMI_CONTRACT',
    'ENAMI_CERTIFICATE',
    'ENAMI_ANEXO',
]);

export const OFFTAKE_DOC_CATEGORIES = new Set<MiningDocumentCategory>([
    'PRIVATE_BUYER_CONTRACT',
    'MAQUILA_AGREEMENT',
]);

export const LOCATION_HINT_DOC_CATEGORIES = new Set<MiningDocumentCategory>([
    'RES_SERNAGEOMIN_PM',
    'RES_SERNAGEOMIN_DM',
    'CDV',
    'CONTRATO_TERCERO',
]);

export function isPrivateEconomicFactItem(fact: unknown): boolean {
    if (!fact || typeof fact !== 'object') return false;
    return isPrivateEconomicFact(fact as Record<string, any>);
}

export function segregateOfftakeFacts(
    facts: DynamicContractFact[],
    extraPrivateFacts: unknown[]
): {
    operationalCriticalFacts: DynamicContractFact[];
    privateEconomicFacts: DynamicContractFact[];
} {
    const operationalCriticalFacts: DynamicContractFact[] = [];
    const privateEconomicFacts: DynamicContractFact[] = [];
    const seenPrivate = new Set<string>();

    const pushPrivate = (item: any) => {
        if (!item || typeof item !== 'object') return;
        const label = String(item.label || '').trim();
        const value = String(item.editedValue || item.value || '').trim();
        if (!label && !value) return;
        const sig = `${label.toUpperCase()}|${value.toUpperCase()}`;
        if (seenPrivate.has(sig)) return;
        seenPrivate.add(sig);
        privateEconomicFacts.push({
            ...(item as DynamicContractFact),
            value: value || String(item.value || ''),
            isPrivateEconomic: true,
            hitlApproved: true,
        });
    };

    for (const rawPriv of extraPrivateFacts) {
        pushPrivate(rawPriv);
    }

    for (const fact of facts) {
        if (isPrivateEconomicFact(fact)) {
            pushPrivate(fact);
        } else {
            operationalCriticalFacts.push(fact);
        }
    }

    return { operationalCriticalFacts, privateEconomicFacts };
}

const OPERATIONS_STRIPPED_KEYS = new Set([
    'privateLegalRecords',
    'privateEconomicFacts',
    'financialTerms',
    'dynamicFactsRefId',
    'tariffRates',
    'tariffs',
    'pricingFormula',
    'pricingTerms',
]);

export function sanitizePayloadForOperations<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map((item) => sanitizePayloadForOperations(item)) as unknown as T;
    }
    if (!value || typeof value !== 'object') {
        return value;
    }
    const obj = value as Record<string, any>;
    const out: Record<string, any> = {};
    for (const [key, val] of Object.entries(obj)) {
        if (OPERATIONS_STRIPPED_KEYS.has(key)) {
            continue;
        }
        if (key === 'criticalFacts' && Array.isArray(val)) {
            out[key] = val
                .filter((item) => !isPrivateEconomicFactItem(item))
                .map((item) => sanitizePayloadForOperations(item));
            continue;
        }
        if (key === 'dynamicSections' && Array.isArray(val)) {
            out[key] = val
                .filter(
                    (sec) =>
                        sec &&
                        typeof sec === 'object' &&
                        !isPrivateEconomicSection(sec as Record<string, any>)
                )
                .map((sec) => {
                    const cleanSec = { ...(sec as Record<string, any>) };
                    if (Array.isArray(cleanSec.items)) {
                        cleanSec.items = cleanSec.items
                            .filter((item: unknown) => !isPrivateEconomicFactItem(item))
                            .map((item: unknown) => sanitizePayloadForOperations(item));
                    }
                    return sanitizePayloadForOperations(cleanSec);
                });
            continue;
        }
        if (key === 'keyClauses' && Array.isArray(val)) {
            out[key] = val
                .filter((cl) => {
                    if (!cl || typeof cl !== 'object') return false;
                    const c = cl as Record<string, any>;
                    if (c.isPrivateEconomic === true) return false;
                    return !isPrivateEconomicText(`${c.title || ''} ${c.summary || ''}`);
                })
                .map((cl) => sanitizePayloadForOperations(cl));
            continue;
        }
        if (key === 'tables' && Array.isArray(val)) {
            out[key] = val
                .filter((tb) => {
                    if (!tb || typeof tb !== 'object') return false;
                    const t = tb as Record<string, any>;
                    if (t.isPrivateEconomic === true) return false;
                    const headersText = Array.isArray(t.headers) ? t.headers.join(' ') : '';
                    return !isPrivateEconomicText(`${t.title || ''} ${headersText}`);
                })
                .map((tb) => sanitizePayloadForOperations(tb));
            continue;
        }
        if (key === 'penalties' && Array.isArray(val)) {
            out[key] = val
                .filter((pn) => {
                    if (!pn || typeof pn !== 'object') return false;
                    const p = pn as Record<string, any>;
                    if (p.isPrivateEconomic === true) return false;
                    return !isPrivateEconomicText(`${p.trigger || ''} ${p.consequence || ''}`);
                })
                .map((pn) => sanitizePayloadForOperations(pn));
            continue;
        }
        out[key] = sanitizePayloadForOperations(val);
    }
    return out as T;
}

export function sanitizeEnamiPadronForOperations(raw: unknown): Record<string, any> | null {
    if (!raw || typeof raw !== 'object') return null;
    const sanitized = sanitizePayloadForOperations(raw as Record<string, any>);
    const parsed = EnamiPadronStatusSchema.safeParse(sanitized);
    if (parsed.success) {
        return parsed.data;
    }
    return {
        enrolled: Boolean(sanitized.enrolled),
        padronNumber: String(sanitized.padronNumber || ''),
        issueDate: sanitized.issueDate ?? null,
        expiryDate: sanitized.expiryDate ?? null,
        authorizedMonthlyTms: sanitized.authorizedMonthlyTms ?? null,
        enabledPlants: Array.isArray(sanitized.enabledPlants) ? sanitized.enabledPlants : [],
        modality: sanitized.modality || 'NONE',
        padronCasSha256: sanitized.padronCasSha256 ?? null,
        authorizedMinerals: Array.isArray(sanitized.authorizedMinerals)
            ? sanitized.authorizedMinerals
            : [],
        corporateGoodStandingDate: sanitized.corporateGoodStandingDate ?? null,
        legalRepPowersExpiryDate: sanitized.legalRepPowersExpiryDate ?? null,
        coordsCertPre1983Attached: Boolean(sanitized.coordsCertPre1983Attached),
        authorizedTransporters: Array.isArray(sanitized.authorizedTransporters)
            ? sanitized.authorizedTransporters
            : [],
        kairosRef: String(sanitized.kairosRef || ''),
        documents: Array.isArray(sanitized.documents) ? sanitized.documents : [],
    };
}

export function computeOfftakeSummaryFromDigests(
    digests: Array<Record<string, any>>,
    nowMs: number = Date.now()
): OfftakeSummary {
    const todayIso = new Date(nowMs).toISOString().slice(0, 10);
    const todayMs = Date.parse(`${todayIso}T00:00:00.000Z`);
    const buyers: string[] = [];
    const seenBuyers = new Set<string>();
    let activeContractCount = 0;
    let totalMonthlyTms = 0;
    let hasAnyTms = false;
    let earliestExpiryDate: string | null = null;

    for (const d of digests) {
        let expiryIso: string | null = null;
        if (Array.isArray(d.extractedDeadlines)) {
            for (const dl of d.extractedDeadlines) {
                const iso = normalizeIsoDateOnly(dl?.dueDate);
                if (iso) {
                    expiryIso = computeEffectiveLegalExpiryDate(expiryIso, iso);
                }
            }
        }
        if (expiryIso) {
            const expMs = Date.parse(`${expiryIso}T00:00:00.000Z`);
            if (Number.isFinite(expMs) && expMs < todayMs) {
                continue;
            }
        }

        activeContractCount += 1;
        const buyerName = String(d.buyerEntityName || '').trim();
        if (buyerName) {
            const norm = buyerName.toLowerCase();
            if (!seenBuyers.has(norm) && buyers.length < 30) {
                seenBuyers.add(norm);
                buyers.push(buyerName.slice(0, 160));
            }
        }
        if (expiryIso) {
            earliestExpiryDate = computeEffectiveLegalExpiryDate(earliestExpiryDate, expiryIso);
        }

        if (Array.isArray(d.criticalFacts)) {
            for (const fact of d.criticalFacts) {
                const label = String(fact?.label || '').toLowerCase();
                const unit = String(fact?.unit || '').toLowerCase();
                if (
                    /\b(cupo|tonelaje|volumen|tms\/mes|tmh\/mes|mensual)\b/.test(label) ||
                    /\btms\b/.test(unit)
                ) {
                    const n = parsePositiveNumericHintForTenure(fact?.value);
                    if (n !== null && n > 0) {
                        totalMonthlyTms += n;
                        hasAnyTms = true;
                        break;
                    }
                }
            }
        }
    }

    return OfftakeSummarySchema.parse({
        activeContractCount,
        buyers,
        totalMonthlyTms: hasAnyTms ? Number(totalMonthlyTms.toFixed(3)) : null,
        earliestExpiryDate,
    });
}

export function mergeEnamiPadronStatus(params: {
    existing: Record<string, any> | null | undefined;
    patch?: Partial<z.infer<typeof EnamiPadronStatusSchema>> | null;
    docCategory: EnamiPadronDocumentCategory;
    casSha256: string;
    originalFilename?: string;
    originalBytes?: number;
    optimizedBytes?: number;
    savingsPct?: number;
    nowIso: string;
}): z.infer<typeof EnamiPadronStatusSchema> {
    const prev = params.existing || {};
    const patch = params.patch || {};

    const prevDocs: EnamiPadronDocument[] = Array.isArray(prev.documents)
        ? prev.documents
              .map((d: any) => EnamiPadronDocumentSchema.safeParse(d))
              .filter((r: any) => r.success)
              .map((r: any) => r.data)
        : [];
    const patchDocs: EnamiPadronDocument[] = Array.isArray(patch.documents)
        ? patch.documents
              .map((d: any) => EnamiPadronDocumentSchema.safeParse(d))
              .filter((r: any) => r.success)
              .map((r: any) => r.data)
        : [];

    const incomingDoc: EnamiPadronDocument = EnamiPadronDocumentSchema.parse({
        category: params.docCategory,
        casSha256: params.casSha256,
        ...(params.originalFilename ? { fileName: params.originalFilename } : {}),
        ...(params.originalBytes !== undefined ? { originalBytes: params.originalBytes } : {}),
        ...(params.optimizedBytes !== undefined ? { optimizedBytes: params.optimizedBytes } : {}),
        ...(params.savingsPct !== undefined ? { savingsPct: params.savingsPct } : {}),
        uploadedAt: params.nowIso,
    });

    const docsByKey = new Map<string, EnamiPadronDocument>();
    for (const d of [...prevDocs, ...patchDocs, incomingDoc]) {
        const key = `${d.casSha256.toLowerCase()}::${d.category}`;
        const existingItem = docsByKey.get(key);
        docsByKey.set(key, existingItem ? { ...existingItem, ...d } : d);
    }

    const mergeNonEmptyStrings = (a: unknown, b: unknown): string[] => {
        const first = Array.isArray(a) ? a.map((v) => String(v || '').trim()).filter(Boolean) : [];
        const second = Array.isArray(b) ? b.map((v) => String(v || '').trim()).filter(Boolean) : [];
        if (second.length === 0) return Array.from(new Set(first));
        return Array.from(new Set([...first, ...second]));
    };

    const resolvedPadronNumber =
        String(patch.padronNumber || '').trim() || String(prev.padronNumber || '').trim();
    const resolvedKairosRef =
        String(patch.kairosRef || '').trim() || String(prev.kairosRef || '').trim();

    return EnamiPadronStatusSchema.parse({
        enrolled: patch.enrolled !== undefined ? Boolean(patch.enrolled) : true,
        padronNumber: resolvedPadronNumber,
        issueDate:
            normalizeIsoDateOnly(patch.issueDate) ??
            normalizeIsoDateOnly(prev.issueDate) ??
            null,
        expiryDate:
            normalizeIsoDateOnly(patch.expiryDate) ??
            normalizeIsoDateOnly(prev.expiryDate) ??
            null,
        authorizedMonthlyTms:
            patch.authorizedMonthlyTms !== undefined && patch.authorizedMonthlyTms !== null
                ? patch.authorizedMonthlyTms
                : prev.authorizedMonthlyTms ?? null,
        enabledPlants: mergeNonEmptyStrings(prev.enabledPlants, patch.enabledPlants),
        modality:
            patch.modality && patch.modality !== 'NONE'
                ? patch.modality
                : prev.modality && prev.modality !== 'NONE'
                ? prev.modality
                : params.docCategory === 'ENAMI_CONTRACT'
                ? 'CONTRATO_ESCRITO'
                : 'TARIFA_ENAMI_SONAMI',
        padronCasSha256:
            params.docCategory === 'ENAMI_PADRON'
                ? patch.padronCasSha256 || params.casSha256
                : prev.padronCasSha256 || patch.padronCasSha256 || params.casSha256,
        authorizedMinerals: mergeNonEmptyStrings(prev.authorizedMinerals, patch.authorizedMinerals),
        corporateGoodStandingDate:
            normalizeIsoDateOnly(patch.corporateGoodStandingDate) ??
            normalizeIsoDateOnly(prev.corporateGoodStandingDate) ??
            null,
        legalRepPowersExpiryDate:
            normalizeIsoDateOnly(patch.legalRepPowersExpiryDate) ??
            normalizeIsoDateOnly(prev.legalRepPowersExpiryDate) ??
            null,
        coordsCertPre1983Attached: Boolean(
            patch.coordsCertPre1983Attached ?? prev.coordsCertPre1983Attached
        ),
        authorizedTransporters: mergeNonEmptyStrings(
            prev.authorizedTransporters,
            patch.authorizedTransporters
        ),
        kairosRef: resolvedKairosRef,
        documents: Array.from(docsByKey.values()),
    });
}

export function normalizeChileanDatum(raw?: unknown): ChileanGeodeticDatum {
    const up = String(raw || '')
        .trim()
        .toUpperCase()
        .replace(/[\s_-]+/g, '');
    if (up.includes('PSAD56') || up.includes('1956')) return 'PSAD56';
    if (up.includes('SAD69') || up.includes('1969')) return 'SAD69';
    if (up.includes('WGS84')) return 'WGS84';
    return 'SIRGAS_CHILE';
}

export function resolveExactGeoFixFromLocationHints(
    rawHints: unknown,
    fallbackRegion?: string
): { geoFix: CanonicalGeoFix; commune?: string; region?: string; elevationM?: number | null } | null {
    if (!rawHints || typeof rawHints !== 'object' || Array.isArray(rawHints)) return null;
    const h = rawHints as Record<string, any>;
    const commune = typeof h.commune === 'string' && h.commune.trim() ? h.commune.trim() : undefined;
    const region = typeof h.region === 'string' && h.region.trim() ? h.region.trim() : undefined;
    const elevationM =
        typeof h.elevationM === 'number' && Number.isFinite(h.elevationM) && h.elevationM >= -1000 && h.elevationM <= 12000
            ? Math.round(h.elevationM * 10) / 10
            : null;

    if (Array.isArray(h.utmVertices) && h.utmVertices.length > 0) {
        const vertices = sanitizeUtmVerticesArray(h.utmVertices);
        if (vertices.length > 0) {
            const parseZone = (z: unknown): number => {
                if (typeof z === 'number' && Number.isInteger(z) && z >= 17 && z <= 20) return z;
                const m = String(z || '').match(/\b(17|18|19|20)\b/);
                return m ? Number(m[1]) : 19;
            };
            const boca = vertices.find((v) =>
                /BOCA\s*MINA|PORTAL|ACCESO|LABOR|MINA\b/i.test(`${v.kind || ''} ${v.label || ''}`)
            );
            const target = boca || vertices[0];
            const polyVerts = vertices.filter((v) =>
                /^(?:L|V|H|P)\s*\d+$|VERTICE|POLIGONO|CONCESION/i.test(`${v.label || ''} ${v.kind || ''}`)
            );
            const useEasting = !boca && polyVerts.length >= 3
                ? polyVerts.reduce((s, v) => s + v.eastingM, 0) / polyVerts.length
                : target.eastingM;
            const useNorthing = !boca && polyVerts.length >= 3
                ? polyVerts.reduce((s, v) => s + v.northingM, 0) / polyVerts.length
                : target.northingM;
            const zone = parseZone(target.zone ?? h.utmZone);
            const datum = normalizeChileanDatum(target.datum ?? h.datum);
            const { lat, lng } = utmToWgs84WithDatum(useEasting, useNorthing, zone, 'S', datum);
            if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -80 && lat <= 84) {
                const resolvedElev =
                    typeof target.elevationM === 'number' && Number.isFinite(target.elevationM)
                        ? target.elevationM
                        : elevationM;
                return {
                    geoFix: buildCanonicalGeoFix({
                        lat: Number(lat.toFixed(6)),
                        lng: Number(lng.toFixed(6)),
                        altitudeM: resolvedElev,
                        source: 'MANUAL_INPUT',
                        forcedZone: zone,
                    }),
                    commune,
                    region,
                    elevationM: resolvedElev,
                };
            }
        }
    }

    if (
        typeof h.lat === 'number' &&
        Number.isFinite(h.lat) &&
        typeof h.lng === 'number' &&
        Number.isFinite(h.lng) &&
        h.lat >= -80 &&
        h.lat <= 84 &&
        h.lng >= -180 &&
        h.lng <= 180
    ) {
        return {
            geoFix: buildCanonicalGeoFix({
                lat: Number(h.lat.toFixed(6)),
                lng: Number(h.lng.toFixed(6)),
                altitudeM: elevationM,
                source: 'MANUAL_INPUT',
            }),
            commune,
            region,
            elevationM,
        };
    }

    if (typeof h.gpsCoordinate === 'string' && h.gpsCoordinate.trim()) {
        const m = h.gpsCoordinate
            .trim()
            .match(/(-?\d{1,2}(?:[.,]\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:[.,]\d+)?)/);
        if (m) {
            const lat = Number(m[1].replace(',', '.'));
            const lng = Number(m[2].replace(',', '.'));
            if (
                Number.isFinite(lat) &&
                Number.isFinite(lng) &&
                lat >= -80 &&
                lat <= 84 &&
                lng >= -180 &&
                lng <= 180
            ) {
                return {
                    geoFix: buildCanonicalGeoFix({
                        lat: Number(lat.toFixed(6)),
                        lng: Number(lng.toFixed(6)),
                        altitudeM: elevationM,
                        source: 'MANUAL_INPUT',
                    }),
                    commune,
                    region,
                    elevationM,
                };
            }
        }
    }

    if (
        typeof h.eastingM === 'number' &&
        Number.isFinite(h.eastingM) &&
        h.eastingM > 0 &&
        typeof h.northingM === 'number' &&
        Number.isFinite(h.northingM) &&
        h.northingM > 0
    ) {
        const zone =
            typeof h.utmZone === 'number' &&
            Number.isInteger(h.utmZone) &&
            h.utmZone >= 1 &&
            h.utmZone <= 60
                ? h.utmZone
                : 19;
        const datum = normalizeChileanDatum(h.datum);
        const { lat, lng } = utmToWgs84WithDatum(h.eastingM, h.northingM, zone, 'S', datum);
        if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -80 && lat <= 84) {
            return {
                geoFix: buildCanonicalGeoFix({
                    lat: Number(lat.toFixed(6)),
                    lng: Number(lng.toFixed(6)),
                    altitudeM: elevationM,
                    source: 'MANUAL_INPUT',
                    forcedZone: zone,
                }),
                commune,
                region,
                elevationM,
            };
        }
    }

    if (typeof h.utmCoordinate === 'string' && h.utmCoordinate.trim()) {
        const parsedUtm =
            parseChileanUtmFlexible(h.utmCoordinate, region || fallbackRegion) ||
            parseChileanUtmString(h.utmCoordinate, region || fallbackRegion);
        if (parsedUtm) {
            const { lat, lng } = utmToWgs84WithDatum(
                parsedUtm.eastingM,
                parsedUtm.northingM,
                parsedUtm.zone,
                parsedUtm.hemisphere,
                parsedUtm.datum
            );
            if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -80 && lat <= 84) {
                return {
                    geoFix: buildCanonicalGeoFix({
                        lat: Number(lat.toFixed(6)),
                        lng: Number(lng.toFixed(6)),
                        altitudeM: elevationM,
                        source: 'MANUAL_INPUT',
                        forcedZone: parsedUtm.zone,
                    }),
                    commune,
                    region,
                    elevationM,
                };
            }
        }
    }

    return null;
}

export const UpdateProjectLocationPayloadSchema = z
    .object({
        mode: z.enum(['UTM', 'WGS84']),
        eastingM: z.number().finite().positive().max(1_000_000).optional(),
        northingM: z.number().finite().positive().max(10_000_000).optional(),
        zone: z.number().int().min(1).max(60).optional(),
        hemisphere: z.enum(['N', 'S']).optional().default('S'),
        datum: z
            .enum(['WGS84', 'SIRGAS_CHILE', 'PSAD56', 'SAD69'])
            .optional()
            .default('SIRGAS_CHILE'),
        lat: z.number().finite().min(-80).max(84).optional(),
        lng: z.number().finite().min(-180).max(180).optional(),
        altitudeM: z.number().finite().min(-1000).max(12000).nullable().optional(),
        confirmationKeyword: z.literal('ACTUALIZAR'),
        stepUpProof: z.string().trim().min(16).max(256),
    })
    .superRefine((data, ctx) => {
        if (data.mode === 'UTM') {
            if (typeof data.eastingM !== 'number' || typeof data.northingM !== 'number') {
                ctx.addIssue({
                    code: 'custom',
                    path: ['eastingM'],
                    message: 'Modo UTM requiere coordenadas eastingM y northingM válidas.',
                });
            }
            if (typeof data.zone !== 'number') {
                ctx.addIssue({
                    code: 'custom',
                    path: ['zone'],
                    message: 'Modo UTM requiere huso (zone) válido (1..60).',
                });
            }
        } else if (typeof data.lat !== 'number' || typeof data.lng !== 'number') {
            ctx.addIssue({
                code: 'custom',
                path: ['lat'],
                message: 'Modo WGS84 requiere coordenadas lat y lng válidas.',
            });
        }
    });

export function normalizeAndMeasureGisFeature(params: {
    kind: SiteGisFeatureKind;
    vertices: SiteGisVertex[];
    radiusM?: number | null;
    encodedPolyline?: string | null;
    clientMetrics?: Partial<SiteGisMetrics> | null;
}): {
    vertices: SiteGisVertex[];
    metrics: SiteGisMetrics;
    epsg: string | null;
    gradeAlert: boolean;
    rampCriticalAlert: boolean;
    slopeAlert: boolean;
} {
    const normalizedVertices: SiteGisVertex[] = params.vertices.map((v) => {
        let utmFormatted: string | undefined = v.utmFormatted;
        if (v.lat >= -80 && v.lat <= 84) {
            try {
                utmFormatted = wgs84ToUtm(v.lat, v.lng).formatted;
            } catch {
                // Mantener sin UTM si está fuera de banda
            }
        }
        return {
            lat: Number(v.lat.toFixed(7)),
            lng: Number(v.lng.toFixed(7)),
            ...(v.altM !== undefined ? { altM: v.altM } : {}),
            ...(utmFormatted ? { utmFormatted } : {}),
        };
    });

    const metrics: SiteGisMetrics = {};
    let epsg: string | null = null;

    if (normalizedVertices.length > 0 && normalizedVertices[0].lat >= -80 && normalizedVertices[0].lat <= 84) {
        try {
            epsg = wgs84ToUtm(normalizedVertices[0].lat, normalizedVertices[0].lng).epsg;
        } catch {
            epsg = null;
        }
    }

    const cm = params.clientMetrics || {};
    if (params.kind === 'FREE_TRACK' || params.kind === 'ROAD_ROUTE') {
        const lineVertices =
            params.kind === 'ROAD_ROUTE' && params.encodedPolyline
                ? decodeEncodedPolylineLatLng(params.encodedPolyline)
                : normalizedVertices;
        const poly = computePolylineMetrics(lineVertices.length >= 2 ? lineVertices : normalizedVertices);
        metrics.distanceM = poly.distanceM;
        metrics.bearingDeg = poly.bearingDeg;
        if (poly.epsg) epsg = poly.epsg;
    } else if (params.kind === 'POLYGON') {
        const areaRes = computePolygonMetrics(normalizedVertices);
        metrics.areaM2 = areaRes.areaM2;
        metrics.areaHa = areaRes.areaHa;
        metrics.perimeterM = areaRes.perimeterM;
        if (areaRes.epsg) epsg = areaRes.epsg;
    } else if (params.kind === 'BLAST_RADIUS') {
        const r = typeof params.radiusM === 'number' && Number.isFinite(params.radiusM) && params.radiusM > 0
            ? params.radiusM
            : 0;
        const ringRes = generateBlastRadiusRing(normalizedVertices[0], r, 64);
        metrics.areaM2 = ringRes.areaM2;
        metrics.areaHa = ringRes.areaHa;
        metrics.perimeterM = ringRes.perimeterM;
    }

    if (typeof cm.elevationGainM === 'number' && Number.isFinite(cm.elevationGainM) && cm.elevationGainM >= 0) {
        metrics.elevationGainM = Math.round(cm.elevationGainM * 10) / 10;
    }
    if (typeof cm.elevationLossM === 'number' && Number.isFinite(cm.elevationLossM) && cm.elevationLossM >= 0) {
        metrics.elevationLossM = Math.round(cm.elevationLossM * 10) / 10;
    }
    if (typeof cm.maxGradePct === 'number' && Number.isFinite(cm.maxGradePct) && cm.maxGradePct >= 0) {
        metrics.maxGradePct = Math.round(cm.maxGradePct * 10) / 10;
    }
    if (typeof cm.maxSlopeDeg === 'number' && Number.isFinite(cm.maxSlopeDeg) && cm.maxSlopeDeg >= 0 && cm.maxSlopeDeg <= 90) {
        metrics.maxSlopeDeg = Math.round(cm.maxSlopeDeg * 10) / 10;
    }
    if (typeof cm.durationMin === 'number' && Number.isFinite(cm.durationMin) && cm.durationMin >= 0) {
        metrics.durationMin = Math.round(cm.durationMin);
    }
    if (
        typeof cm.heavyVehicleDurationMin === 'number' &&
        Number.isFinite(cm.heavyVehicleDurationMin) &&
        cm.heavyVehicleDurationMin >= 0
    ) {
        metrics.heavyVehicleDurationMin = Math.round(cm.heavyVehicleDurationMin);
    }
    if (typeof cm.hasUnpavedApproachWarning === 'boolean') {
        metrics.hasUnpavedApproachWarning = cm.hasUnpavedApproachWarning;
    }

    const gradeAlert = typeof metrics.maxGradePct === 'number' && metrics.maxGradePct > RAMP_ALERT_GRADE_PCT;
    const rampCriticalAlert =
        typeof metrics.maxGradePct === 'number' && metrics.maxGradePct > RAMP_CRITICAL_ALERT_GRADE_PCT;
    const slopeAlert = typeof metrics.maxSlopeDeg === 'number' && metrics.maxSlopeDeg > SLOPE_ALERT_DEG;

    return {
        vertices: normalizedVertices,
        metrics,
        epsg,
        gradeAlert,
        rampCriticalAlert,
        slopeAlert,
    };
}

export function summarizeGisMetricsForAudit(metrics: SiteGisMetrics): Record<string, number | boolean> {
    const summary: Record<string, number | boolean> = {};
    if (typeof metrics.distanceM === 'number') summary.distanceM = metrics.distanceM;
    if (typeof metrics.areaM2 === 'number') summary.areaM2 = metrics.areaM2;
    if (typeof metrics.areaHa === 'number') summary.areaHa = metrics.areaHa;
    if (typeof metrics.perimeterM === 'number') summary.perimeterM = metrics.perimeterM;
    if (typeof metrics.maxGradePct === 'number') summary.maxGradePct = metrics.maxGradePct;
    if (typeof metrics.maxSlopeDeg === 'number') summary.maxSlopeDeg = metrics.maxSlopeDeg;
    if (typeof metrics.durationMin === 'number') summary.durationMin = metrics.durationMin;
    if (typeof metrics.hasUnpavedApproachWarning === 'boolean') {
        summary.hasUnpavedApproachWarning = metrics.hasUnpavedApproachWarning;
    }
    return summary;
}
