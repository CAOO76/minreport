import {
    computeEffectiveLegalExpiryDate,
    type BuyersSummary,
    type DynamicCrossCheckFlag,
    type EnamiSummary,
    type FindingsSummary,
    type OfftakeSummary,
    type OperationalEligibility,
    type PassiveModuleSnapshot,
    type PillarFinding,
    type ProjectInstrumentSummary,
    type ProjectOwnershipSummary,
    type RegulatoryStage,
} from '../../contracts/mining-projects.contracts';
import type { CanonicalGeoFix } from '../../contracts/geo.contracts';
import {
    buildCanonicalGeoFix,
    utmToWgs84WithDatum,
    type ChileanGeodeticDatum,
} from '../geo/wgs84UtmProjection';
import { deriveInstrumentExpiryDate, parseChileanDateToIso } from './ChileanLegalDateParser';
import {
    MiningComplianceAlertsEngine,
    evaluateProjectComplianceAlerts,
    type ReconcileProjectAlertsResult,
} from './MiningComplianceAlertsEngine';
import {
    buildDeterministicFindingId,
    evaluateOfftakeCrossCheckFlags,
    offtakeFlagsToPillarFindings,
} from './pillars/offtake-crosscheck';
import { normalizePillarId } from './pillars/registry';
import {
    parseChileanUtmFlexible,
    sanitizeUtmVerticesArray,
    stripAccentsUpper,
} from './pillars/shared';

/**
 * MINREPORT — MOTOR DETERMINISTA ÚNICO DE CONSOLIDACIÓN P8 (`ProjectConsolidationEngine`)
 *
 * Única fuente de verdad server-side para consolidar una faena minera a partir de:
 * - `project_profiles/{projectId}`
 * - `mining_tenures/*`
 * - `legal_documents/*`
 * - `pillar_extractions/*` (evidencia inmutable por documento v4)
 * - `commercial_offtake_digests/*`
 *
 * Impone matriz de autoridad estricta con trazabilidad `fieldProvenance` y cero
 * contaminación cruzada entre pilares:
 * - `registeredOwnerName` / `registeredOwnerTaxId`: exclusivo `P1_CDV` (limpia RUTs TGR contaminados).
 * - `thirdPartyContract.*`: exclusivo `P3_THIRD_PARTY` (prohibido fallback desde CDV).
 * - `rolNacionalMinero`: `P2_TGR_CERT > P1_CDV > P4_INSTRUMENT > P3_THIRD_PARTY`.
 * - `surfaceHa` / `cantidadPertenencias`: `P2_TGR_CERT > P1_CDV > P4_INSTRUMENT`.
 * - `geoFix` / `elevationM` / `locationPrecision`: `KMZ_USER > MANUAL_VERIFIED > P4_INSTRUMENT > P1_CDV > P3_THIRD_PARTY`.
 * - `sernageomin.closurePlan*` / `mineralTargets` / `projectCode`: desde `P4_INSTRUMENT`.
 * - `effectiveLegalExpiryDate`: `min(PEC/DM expiryDate, closurePlanExpiryDate, thirdPartyContract.endDate)`.
 */

export type ConsolidationPillarSource =
    | 'KMZ_USER'
    | 'MANUAL_VERIFIED'
    | 'P1_CDV'
    | 'P2_TGR_CERT'
    | 'P2_TGR_RECEIPT'
    | 'P3_THIRD_PARTY'
    | 'P4_INSTRUMENT'
    | 'P5_CLARIFICATION'
    | 'P6_ENAMI'
    | 'P7_OFFTAKE'
    | 'P7_COMPRADORES'
    | 'SYSTEM_DERIVED';

export interface FieldProvenanceEntry {
    sourcePillar: ConsolidationPillarSource;
    casSha256?: string | null;
    sourcePage?: number | null;
    verbatimExcerpt?: string | null;
    updatedAtIso: string;
}

export type FieldProvenanceMap = Record<string, FieldProvenanceEntry>;

export interface ProjectConsolidationOptions {
    nowMs?: number;
    skipAlertReconciliation?: boolean;
    preserveManualGeoFix?: boolean;
}

export interface ConsolidatedPureInput {
    tenantId: string;
    projectId: string;
    projectData: Record<string, any>;
    tenures: Array<{ id: string; data: Record<string, any> }>;
    legalDocuments: Array<{ id: string; data: Record<string, any> }>;
    pillarExtractions: Array<{ id: string; data: Record<string, any> }>;
    offtakeDigests: Array<{ id: string; data: Record<string, any> }>;
    nowMs?: number;
    preserveManualGeoFix?: boolean;
}

export interface ConsolidatedPureOutput {
    projectPatch: Record<string, any>;
    tenurePatches: Array<{ tenureId: string; patch: Record<string, any>; isNew?: boolean }>;
    fieldProvenance: FieldProvenanceMap;
    effectiveLegalExpiryDate: string | null;
    effectiveLegalExpirySource: 'INSTRUMENT' | 'CLOSURE_PLAN' | 'THIRD_PARTY_CONTRACT' | null;
    locationPrecision: 'EXACT_KMZ' | 'EXACT_UTM' | 'EXACT_GPS' | 'COMMUNE_CENTROID' | 'NONE';
    hasExactLocation: boolean;
    enamiSummary: EnamiSummary;
    buyersSummary: BuyersSummary;
    offtakeSummary: OfftakeSummary;
    offtakeCrossCheckFlags: DynamicCrossCheckFlag[];
    findings: PillarFinding[];
    findingsSummary: FindingsSummary;
    realEligibility: OperationalEligibility;
    crossPillarEvidence: {
        rolByPillar: Record<string, string>;
        communeByPillar: Record<string, string>;
        surfaceByPillar: Record<string, number>;
        pertenenciasByPillar: Record<string, number>;
        ownerByPillar: Record<string, string>;
    };
}

export interface ProjectConsolidationResult extends ConsolidatedPureOutput {
    projectId: string;
    tenantId: string;
    reconciliation?: ReconcileProjectAlertsResult;
    consolidatedAtIso: string;
}

interface NormalizedPillarRecord {
    id: string;
    pillar: ConsolidationPillarSource;
    casSha256: string | null;
    timestampMs: number;
    raw: Record<string, any>;
    structured: Record<string, any>;
    locationHints: Record<string, any> | null;
    instrumentDigest: Record<string, any> | null;
    thirdPartyContract: Record<string, any> | null;
    tgrPatent: Record<string, any> | null;
    cdv: Record<string, any> | null;
    tenure: Record<string, any> | null;
    sernageomin: Record<string, any> | null;
}

function cleanString(raw: unknown): string {
    return typeof raw === 'string' ? raw.trim() : '';
}

function cleanPositiveNumber(raw: unknown): number | null {
    const n = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
}

function cleanFiniteElevation(raw: unknown): number | null {
    const n = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(n) && n >= -1000 && n <= 12000 ? Math.round(n * 10) / 10 : null;
}

function cleanTaxIdCompact(raw: unknown): string {
    return String(raw || '')
        .replace(/[\s.-]/g, '')
        .trim()
        .toUpperCase();
}

function isChileanNaturalPersonRut(raw: unknown): boolean {
    const compact = cleanTaxIdCompact(raw);
    const m = compact.match(/^(\d{7,8})[\dK]$/);
    if (!m) return false;
    const body = Number(m[1]);
    return Number.isFinite(body) && body > 0 && body < 50_000_000;
}

function isMiningLegalEntityName(raw: unknown): boolean {
    const norm = stripAccentsUpper(raw);
    return /\b(?:SLM|S\s*\.?\s*L\s*\.?\s*M\s*\.?|SOCIEDAD\s+LEGAL\s+MINERA|SPA|S\s*\.?\s*P\s*\.?\s*A\s*\.?|LTDA|LIMITADA|EIRL|S\s*\.?\s*A\s*\.?|SCM|SOCIEDAD\s+CONTRACTUAL\s+MINERA|COMUNIDAD\s+MINERA)\b/.test(
        norm
    );
}

function normalizeRolValue(raw: unknown): string {
    const s = cleanString(raw).toUpperCase().replace(/\s+/g, '');
    if (!s || s.length < 4) return '';
    return s;
}

function normalizeChileanDatumForProjection(raw: unknown): ChileanGeodeticDatum {
    const up = stripAccentsUpper(raw).replace(/[\s_-]+/g, '');
    if (up.includes('PSAD56') || up.includes('LACANOA') || up.includes('1956')) return 'PSAD56';
    if (up.includes('SAD69') || up.includes('1969')) return 'SAD69';
    if (up.includes('WGS84')) return 'WGS84';
    return 'SIRGAS_CHILE';
}

function parseZoneFromHint(rawZone: unknown, regionHint?: string | null): number {
    if (typeof rawZone === 'number' && Number.isInteger(rawZone) && rawZone >= 17 && rawZone <= 20) {
        return rawZone;
    }
    const m = String(rawZone || '').match(/\b(17|18|19|20)\b/);
    if (m) return Number(m[1]);
    const norm = stripAccentsUpper(regionHint);
    if (/(NUBLE|BIOBIO|ARAUCANIA|LOS RIOS|LOS LAGOS|AYSEN|MAGALLANES)/.test(norm)) return 18;
    return 19;
}

function parseTimestampMs(raw: unknown): number {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
        const ms = Date.parse(raw);
        if (Number.isFinite(ms)) return ms;
    }
    return 0;
}

function inferPillarFromDoc(doc: Record<string, any>): ConsolidationPillarSource | null {
    const explicit = stripAccentsUpper(doc.pillar || doc.sourcePillar || doc.slotHint);
    if (explicit) {
        try {
            const canonical = normalizePillarId(explicit);
            switch (canonical) {
                case 'P1_CDV':
                    return 'P1_CDV';
                case 'P2_TGR': {
                    if (explicit === 'P2_TGR_CERT' || explicit === 'CERTIFICADO_PAGO') {
                        return 'P2_TGR_CERT';
                    }
                    if (explicit === 'P2_TGR_RECEIPT' || explicit === 'COMPROBANTE_TRANSACCION') {
                        return 'P2_TGR_RECEIPT';
                    }
                    const sub = stripAccentsUpper(
                        doc.documentSubtype ||
                            doc.tgrDocumentSubtype ||
                            doc.structuredProposal?.tgrPatent?.documentSubtype
                    );
                    return sub === 'COMPROBANTE_TRANSACCION' ? 'P2_TGR_RECEIPT' : 'P2_TGR_CERT';
                }
                case 'P3_THIRD_PARTY':
                    return 'P3_THIRD_PARTY';
                case 'P4_SERNAGEOMIN':
                    return 'P4_INSTRUMENT';
                case 'P5_KYC_CLARIFICATION':
                    return 'P5_CLARIFICATION';
                case 'P6_ENAMI':
                    return 'P6_ENAMI';
                case 'P7_COMPRADORES':
                    return 'P7_OFFTAKE';
                case 'P8_CONSOLIDATION':
                    break;
            }
        } catch {
            // Seguir con inferencia por `documentCategory`
        }
    }

    const cat = stripAccentsUpper(doc.documentCategory);
    if (cat === 'CDV') return 'P1_CDV';
    if (cat === 'CONTRATO_TERCERO') return 'P3_THIRD_PARTY';
    if (cat === 'RES_SERNAGEOMIN_PM' || cat === 'RES_SERNAGEOMIN_DM') return 'P4_INSTRUMENT';
    if (cat === 'CARPETA_SII' || cat === 'PODERES_RES_CBR' || cat === 'ACLARACION_DOCUMENTAL' || cat === 'OTRO') return 'P5_CLARIFICATION';
    if (cat === 'PATENTE_TGR') {
        const sub = stripAccentsUpper(
            doc.documentSubtype ||
                doc.tgrDocumentSubtype ||
                doc.structuredProposal?.tgrPatent?.documentSubtype ||
                doc.extractedFields?.documentSubtype?.value
        );
        if (sub === 'COMPROBANTE_TRANSACCION') return 'P2_TGR_RECEIPT';
        if (sub === 'CERTIFICADO_PAGO') return 'P2_TGR_CERT';
        const hasRol = Boolean(
            doc.rolNacionalMinero ||
                doc.structuredProposal?.tgrPatent?.rolNacionalMinero ||
                doc.structuredProposal?.tgrPatent?.certificateNumber
        );
        return hasRol ? 'P2_TGR_CERT' : 'P2_TGR_RECEIPT';
    }
    if (cat.startsWith('ENAMI_')) return 'P6_ENAMI';
    if (cat === 'PRIVATE_BUYER_CONTRACT' || cat === 'MAQUILA_AGREEMENT') return 'P7_OFFTAKE';
    return null;
}

function unwrapExtractedFieldsMap(raw: unknown): Record<string, any> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(raw as Record<string, any>)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && 'value' in v) {
            out[k] = v.value;
        } else {
            out[k] = v;
        }
    }
    return out;
}

function normalizePillarRecords(
    pillarExtractions: Array<{ id: string; data: Record<string, any> }>,
    legalDocuments: Array<{ id: string; data: Record<string, any> }>
): NormalizedPillarRecord[] {
    const out: NormalizedPillarRecord[] = [];
    const seenKeys = new Set<string>();

    const ingest = (id: string, raw: Record<string, any>, priorityBoost: number) => {
        const pillar = inferPillarFromDoc(raw);
        if (!pillar) return;
        const casSha256 = cleanString(raw.casSha256 || raw.casMetadata?.casSha256) || null;
        const dedupKey = casSha256 ? `${pillar}:${casSha256}` : `${pillar}:${id}`;
        if (seenKeys.has(dedupKey)) return;
        seenKeys.add(dedupKey);

        const extractedFields = unwrapExtractedFieldsMap(raw.extractedFields);
        const structured =
            raw.structuredProposal && typeof raw.structuredProposal === 'object'
                ? (raw.structuredProposal as Record<string, any>)
                : {};
        const instrumentDigest =
            raw.instrumentDigest && typeof raw.instrumentDigest === 'object'
                ? (raw.instrumentDigest as Record<string, any>)
                : null;
        const thirdPartyContract =
            (structured.thirdPartyContract && typeof structured.thirdPartyContract === 'object'
                ? structured.thirdPartyContract
                : raw.thirdPartyContract && typeof raw.thirdPartyContract === 'object'
                ? raw.thirdPartyContract
                : null) as Record<string, any> | null;
        const tgrPatent =
            (structured.tgrPatent && typeof structured.tgrPatent === 'object'
                ? structured.tgrPatent
                : raw.tgrPatent && typeof raw.tgrPatent === 'object'
                ? raw.tgrPatent
                : null) as Record<string, any> | null;
        const cdv =
            (structured.cdv && typeof structured.cdv === 'object'
                ? structured.cdv
                : raw.cdv && typeof raw.cdv === 'object'
                ? raw.cdv
                : null) as Record<string, any> | null;
        const tenure =
            (structured.tenure && typeof structured.tenure === 'object'
                ? structured.tenure
                : raw.tenure && typeof raw.tenure === 'object'
                ? raw.tenure
                : null) as Record<string, any> | null;
        const sernageomin =
            (structured.sernageomin && typeof structured.sernageomin === 'object'
                ? structured.sernageomin
                : raw.sernageomin && typeof raw.sernageomin === 'object'
                ? raw.sernageomin
                : null) as Record<string, any> | null;

        let locationHints: Record<string, any> | null =
            raw.locationHints && typeof raw.locationHints === 'object'
                ? { ...(raw.locationHints as Record<string, any>) }
                : null;

        // Fusionar `geoCandidates[]` de `pillar_extractions` v4 en `locationHints.utmVertices`
        if (Array.isArray(raw.geoCandidates) && raw.geoCandidates.length > 0) {
            const mergedVertices = sanitizeUtmVerticesArray([
                ...(Array.isArray(locationHints?.utmVertices) ? locationHints!.utmVertices : []),
                ...raw.geoCandidates,
            ]);
            if (mergedVertices.length > 0) {
                locationHints = { ...(locationHints || {}), utmVertices: mergedVertices };
            }
        }
        if (Array.isArray(instrumentDigest?.concessionVerticesUtm) && instrumentDigest!.concessionVerticesUtm.length > 0) {
            const mergedVertices = sanitizeUtmVerticesArray([
                ...(Array.isArray(locationHints?.utmVertices) ? locationHints!.utmVertices : []),
                ...instrumentDigest!.concessionVerticesUtm,
            ]);
            if (mergedVertices.length > 0) {
                locationHints = { ...(locationHints || {}), utmVertices: mergedVertices };
            }
        }

        const mergedRaw = { ...extractedFields, ...raw };
        const ts =
            Math.max(
                parseTimestampMs(raw.extractedAt),
                parseTimestampMs(raw.updatedAt),
                parseTimestampMs(raw.createdAt)
            ) + priorityBoost;

        out.push({
            id,
            pillar,
            casSha256,
            timestampMs: ts,
            raw: mergedRaw,
            structured,
            locationHints,
            instrumentDigest,
            thirdPartyContract,
            tgrPatent,
            cdv,
            tenure,
            sernageomin,
        });
    };

    // `pillar_extractions` (v4 inmutable) tiene prioridad sobre `legal_documents` legacy
    const sortedExtractions = [...pillarExtractions].sort(
        (a, b) =>
            Math.max(parseTimestampMs(b.data?.extractedAt), parseTimestampMs(b.data?.updatedAt)) -
            Math.max(parseTimestampMs(a.data?.extractedAt), parseTimestampMs(a.data?.updatedAt))
    );
    for (const item of sortedExtractions) {
        ingest(item.id, item.data || {}, 1_000_000);
    }

    const sortedLegalDocs = [...legalDocuments].sort(
        (a, b) =>
            Math.max(parseTimestampMs(b.data?.updatedAt), parseTimestampMs(b.data?.createdAt)) -
            Math.max(parseTimestampMs(a.data?.updatedAt), parseTimestampMs(a.data?.createdAt))
    );
    for (const item of sortedLegalDocs) {
        ingest(item.id, item.data || {}, 0);
    }

    return out.sort((a, b) => b.timestampMs - a.timestampMs);
}

interface GeoResolutionCandidate {
    sourcePillar: ConsolidationPillarSource;
    precision: 'EXACT_KMZ' | 'EXACT_UTM' | 'EXACT_GPS';
    lat: number;
    lng: number;
    forcedZone?: number;
    elevationM: number | null;
    siteSector: string | null;
    concessionPolygon: Array<{ label: string; lat: number; lng: number; eastingM?: number; northingM?: number }> | null;
    casSha256: string | null;
    sourcePage: number | null;
}

function resolveGeoCandidateFromHints(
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

function buildPassiveSnapshot(projectData: Record<string, any>, nowIso: string): PassiveModuleSnapshot {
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
export function consolidateProjectStatePure(input: ConsolidatedPureInput): ConsolidatedPureOutput {
    const nowMs =
        typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const projectData = input.projectData || {};
    const tenures = Array.isArray(input.tenures) ? input.tenures : [];
    const primaryTenure = tenures[0];
    const existingTenure = primaryTenure?.data ? { ...primaryTenure.data } : {};

    const prevProvenance: FieldProvenanceMap =
        projectData.fieldProvenance && typeof projectData.fieldProvenance === 'object'
            ? { ...(projectData.fieldProvenance as FieldProvenanceMap) }
            : {};
    const fieldProvenance: FieldProvenanceMap = { ...prevProvenance };

    const setProv = (
        fieldPath: string,
        sourcePillar: ConsolidationPillarSource,
        casSha256?: string | null,
        sourcePage?: number | null,
        verbatimExcerpt?: string | null
    ) => {
        fieldProvenance[fieldPath] = {
            sourcePillar,
            ...(casSha256 ? { casSha256 } : {}),
            ...(typeof sourcePage === 'number' ? { sourcePage } : {}),
            ...(verbatimExcerpt ? { verbatimExcerpt: verbatimExcerpt.slice(0, 320) } : {}),
            updatedAtIso: nowIso,
        };
    };

    const records = normalizePillarRecords(input.pillarExtractions || [], input.legalDocuments || []);
    const latestByPillar = (p: ConsolidationPillarSource): NormalizedPillarRecord | undefined =>
        records.find((r) => r.pillar === p);

    const p1Cdv = latestByPillar('P1_CDV');
    const p2Cert = latestByPillar('P2_TGR_CERT');
    const p2Receipt = latestByPillar('P2_TGR_RECEIPT');
    const p3ThirdParty = latestByPillar('P3_THIRD_PARTY');
    const p4Instrument = latestByPillar('P4_INSTRUMENT');
    const p5Clarification = latestByPillar('P5_CLARIFICATION');
    const p6EnamiRecords = records.filter((r) => r.pillar === 'P6_ENAMI');
    const p7BuyerRecords = records.filter(
        (r) => r.pillar === 'P7_OFFTAKE' || r.pillar === 'P7_COMPRADORES'
    );
    const p6Enami = p6EnamiRecords[0];
    const p7Compradores = p7BuyerRecords[0];

    const projectPatch: Record<string, any> = {};
    const tenurePatch: Record<string, any> = {};

    // ── 1. P1_CDV: Titularidad Conservador de Minas (Aislamiento Absoluto, Cero RUT de TGR) ──
    const cdvPrimaryConcession = Array.isArray(p1Cdv?.cdv?.concessions)
        ? p1Cdv!.cdv!.concessions[0]
        : undefined;
    const p1OwnerName = cleanString(
        p1Cdv?.tenure?.registeredOwnerName || cdvPrimaryConcession?.registeredOwnerName
    );
    const p1OwnerTaxId = cleanString(
        p1Cdv?.tenure?.registeredOwnerTaxId || cdvPrimaryConcession?.registeredOwnerTaxId
    );
    const p1ConcessionName = cleanString(
        p1Cdv?.tenure?.concessionName || cdvPrimaryConcession?.concessionName
    );
    const p1Conservador = cleanString(
        p1Cdv?.tenure?.conservadorMinas || p1Cdv?.cdv?.conservadorMinas
    );
    const p1CdvIssueDate = cleanString(p1Cdv?.tenure?.cdvIssueDate || p1Cdv?.cdv?.cdvIssueDate);
    const p1Commune = cleanString(p1Cdv?.tenure?.commune || cdvPrimaryConcession?.commune);
    const p1Region = cleanString(p1Cdv?.tenure?.region || cdvPrimaryConcession?.region);
    const p1SiteSector = cleanString(
        p1Cdv?.tenure?.siteSector ||
            p1Cdv?.cdv?.siteSector ||
            cdvPrimaryConcession?.siteSector ||
            p1Cdv?.locationHints?.siteSector
    );
    const p1Fojas = cleanString(p1Cdv?.tenure?.fojas || cdvPrimaryConcession?.fojas);
    const p1Numero = cleanString(p1Cdv?.tenure?.numero || cdvPrimaryConcession?.numero);
    const p1Anio = cleanPositiveNumber(p1Cdv?.tenure?.anio ?? cdvPrimaryConcession?.anio);
    const p1RegistroTipo = cleanString(p1Cdv?.tenure?.registroTipo || cdvPrimaryConcession?.registroTipo);
    const p1CrsDatum = cleanString(p1Cdv?.tenure?.crsDatum || cdvPrimaryConcession?.crsDatum);
    const p1ConcessionType = cleanString(
        p1Cdv?.tenure?.concessionType || cdvPrimaryConcession?.concessionType
    );

    if (p1Cdv) {
        if (p1OwnerName) {
            tenurePatch.registeredOwnerName = p1OwnerName;
            setProv('tenure.registeredOwnerName', 'P1_CDV', p1Cdv.casSha256);
        }
        // Aislamiento estricto: `registeredOwnerTaxId` SOLO desde `P1_CDV`.
        // Si el CDV no imprime RUT, NO blanquear a ciegas; limpiar solo si hay contaminación TGR probada.
        if (p1OwnerTaxId) {
            tenurePatch.registeredOwnerTaxId = p1OwnerTaxId;
            setProv('tenure.registeredOwnerTaxId', 'P1_CDV', p1Cdv.casSha256);
        } else {
            const existingOwnerTax = cleanTaxIdCompact(existingTenure.registeredOwnerTaxId);
            const tgrTaxIds = new Set(
                [
                    existingTenure.tgrPayerTaxId,
                    existingTenure.tgrReceiptPayerTaxId,
                    p2Cert?.tgrPatent?.ownerTaxId,
                    p2Receipt?.tgrPatent?.ownerTaxId,
                ]
                    .map(cleanTaxIdCompact)
                    .filter(Boolean)
            );
            const ownerForCheck = p1OwnerName || cleanString(existingTenure.registeredOwnerName);
            const isProvenTgrContamination =
                Boolean(existingOwnerTax) &&
                (tgrTaxIds.has(existingOwnerTax) ||
                    (isMiningLegalEntityName(ownerForCheck) &&
                        isChileanNaturalPersonRut(existingOwnerTax)));
            if (isProvenTgrContamination) {
                tenurePatch.registeredOwnerTaxId = '';
                setProv('tenure.registeredOwnerTaxId', 'P1_CDV', p1Cdv.casSha256);
            }
        }
        // Propagar `cdv.gravamenes[]` y `concessions[1..n]` (antes descartados en P8)
        if (Array.isArray(p1Cdv.cdv?.gravamenes)) {
            tenurePatch.cdvGravamenes = p1Cdv.cdv!.gravamenes;
            projectPatch.cdvGravamenesCount = p1Cdv.cdv!.gravamenes.length;
            setProv('tenure.cdvGravamenes', 'P1_CDV', p1Cdv.casSha256);
        }
        if (Array.isArray(p1Cdv.cdv?.concessions) && p1Cdv.cdv!.concessions.length > 0) {
            tenurePatch.concessions = p1Cdv.cdv!.concessions;
            if (p1Cdv.cdv!.concessions.length > 1) {
                tenurePatch.additionalConcessions = p1Cdv.cdv!.concessions.slice(1);
                setProv('tenure.additionalConcessions', 'P1_CDV', p1Cdv.casSha256);
            }
        }
        if (p1ConcessionName) {
            tenurePatch.concessionName = p1ConcessionName;
            setProv('tenure.concessionName', 'P1_CDV', p1Cdv.casSha256);
        }
        if (p1Conservador) {
            tenurePatch.conservadorMinas = p1Conservador;
            setProv('tenure.conservadorMinas', 'P1_CDV', p1Cdv.casSha256);
        }
        if (p1CdvIssueDate) {
            tenurePatch.cdvIssueDate = p1CdvIssueDate;
            setProv('tenure.cdvIssueDate', 'P1_CDV', p1Cdv.casSha256);
        }
        if (p1Fojas) tenurePatch.fojas = p1Fojas;
        if (p1Numero) tenurePatch.numero = p1Numero;
        if (p1Anio) tenurePatch.anio = Math.round(p1Anio);
        if (p1RegistroTipo) tenurePatch.registroTipo = p1RegistroTipo;
        if (p1CrsDatum) tenurePatch.crsDatum = p1CrsDatum;
        if (p1ConcessionType) tenurePatch.concessionType = p1ConcessionType;
        if (p1Commune) {
            tenurePatch.commune = p1Commune;
            setProv('tenure.commune', 'P1_CDV', p1Cdv.casSha256);
        }
        if (p1Region) {
            tenurePatch.region = p1Region;
            setProv('tenure.region', 'P1_CDV', p1Cdv.casSha256);
        }
        if (p1Cdv.casSha256) {
            tenurePatch.cdvCasSha256 = p1Cdv.casSha256;
        }
    } else {
        // Incluso sin `pillar_extraction` P1 nueva, limpiar contaminación conocida de RUT persona natural TGR en SLM/SpA
        const existingOwnerName = cleanString(existingTenure.registeredOwnerName);
        const existingOwnerTax = cleanTaxIdCompact(existingTenure.registeredOwnerTaxId);
        const tgrTaxIds = new Set(
            [
                existingTenure.tgrPayerTaxId,
                existingTenure.tgrReceiptPayerTaxId,
                p2Cert?.tgrPatent?.ownerTaxId,
                p2Receipt?.tgrPatent?.ownerTaxId,
            ]
                .map(cleanTaxIdCompact)
                .filter(Boolean)
        );
        if (
            existingOwnerTax &&
            ((isMiningLegalEntityName(existingOwnerName) && isChileanNaturalPersonRut(existingOwnerTax)) ||
                (tgrTaxIds.has(existingOwnerTax) && isMiningLegalEntityName(existingOwnerName)))
        ) {
            tenurePatch.registeredOwnerTaxId = '';
            setProv('tenure.registeredOwnerTaxId', 'P1_CDV', existingTenure.cdvCasSha256 || null);
        }
    }

    // ── 2. P2_TGR (Dual Certificado vs Comprobante) ──
    if (p2Cert?.tgrPatent) {
        const tp = p2Cert.tgrPatent;
        tenurePatch.tgrDocumentSubtype = 'CERTIFICADO_PAGO';
        if (p2Cert.casSha256) tenurePatch.tgrPatentCasSha256 = p2Cert.casSha256;
        if (tp.certificateNumber) tenurePatch.tgrCertificateNumber = tp.certificateNumber;
        if (tp.payerName) tenurePatch.tgrPayerName = tp.payerName;
        if (tp.ownerTaxId) tenurePatch.tgrPayerTaxId = tp.ownerTaxId;
        if (tp.concessionName) tenurePatch.tgrPatentConcessionName = tp.concessionName;
        if (tp.commune) tenurePatch.tgrPatentCommune = tp.commune;
        if (tp.folioNumber) tenurePatch.tgrPatentFolio = tp.folioNumber;
        if (tp.paymentDate) tenurePatch.tgrPatentPaymentDate = tp.paymentDate;
        if (tp.periodEndDate) tenurePatch.tgrPatentPeriodEndDate = tp.periodEndDate;
        if (Array.isArray(tp.paidYears) && tp.paidYears.length > 0) {
            tenurePatch.tgrPatentPaidYears = tp.paidYears;
        }
        if (tp.tasaAnual) tenurePatch.tgrTasaAnual = tp.tasaAnual;
        if (typeof tp.valorUtm === 'number') tenurePatch.tgrValorUtm = tp.valorUtm;
        if (typeof tp.valorUtmMesPago === 'number') tenurePatch.tgrValorUtmMesPago = tp.valorUtmMesPago;
        if (typeof tp.totalPagadoClp === 'number') tenurePatch.tgrTotalPagadoClp = tp.totalPagadoClp;
        if (typeof tp.sancionArt149Clp === 'number') tenurePatch.tgrSancionArt149Clp = tp.sancionArt149Clp;
        if (typeof tp.reducedBenefit === 'boolean') tenurePatch.tgrPatentReducedBenefit = tp.reducedBenefit;
        if (typeof tp.latePaymentWithSurcharge === 'boolean') {
            tenurePatch.tgrLatePaymentWithSurcharge = tp.latePaymentWithSurcharge;
        }
        if (cleanString(tp.currency)) {
            tenurePatch.tgrCurrency = cleanString(tp.currency);
        }
        if (tp.fojas) tenurePatch.tgrFojas = tp.fojas;
        if (tp.numero) tenurePatch.tgrNumero = tp.numero;
        if (typeof tp.anio === 'number') tenurePatch.tgrAnio = tp.anio;
        if (tp.conservadorComuna) tenurePatch.tgrConservadorComuna = tp.conservadorComuna;
        if (typeof tp.cantidadPertenencias === 'number') {
            tenurePatch.tgrCantidadPertenencias = tp.cantidadPertenencias;
        }
        if (tp.ubicacionPertenencia) tenurePatch.tgrUbicacionPertenencia = tp.ubicacionPertenencia;
    }

    if (p2Receipt?.tgrPatent) {
        const rp = p2Receipt.tgrPatent;
        if (p2Receipt.casSha256) tenurePatch.tgrReceiptCasSha256 = p2Receipt.casSha256;
        if (rp.folioNumber) tenurePatch.tgrReceiptFolio = rp.folioNumber;
        if (typeof rp.latestPaidYear === 'number') tenurePatch.tgrReceiptPaidYear = rp.latestPaidYear;
        if (rp.dueDate) tenurePatch.tgrReceiptDueDate = rp.dueDate;
        if (rp.paymentDate) tenurePatch.tgrReceiptPaymentDate = rp.paymentDate;
        if (typeof rp.totalPagadoClp === 'number') tenurePatch.tgrReceiptTotalPaidClp = rp.totalPagadoClp;
        if (rp.bankInstitution) tenurePatch.tgrReceiptBankInstitution = rp.bankInstitution;
        if (rp.transactionId) tenurePatch.tgrReceiptTransactionId = rp.transactionId;
        if (rp.ownerTaxId) tenurePatch.tgrReceiptPayerTaxId = rp.ownerTaxId;
        if (typeof rp.latePaymentWithSurcharge === 'boolean' && tenurePatch.tgrLatePaymentWithSurcharge === undefined) {
            tenurePatch.tgrLatePaymentWithSurcharge = rp.latePaymentWithSurcharge;
        }
        if (cleanString(rp.currency) && !tenurePatch.tgrCurrency) {
            tenurePatch.tgrCurrency = cleanString(rp.currency);
        }
        if (!p2Cert && !existingTenure.tgrPatentCasSha256) {
            tenurePatch.tgrDocumentSubtype = 'COMPROBANTE_TRANSACCION';
        }
    }

    // ── 3. P3_THIRD_PARTY: Contrato de Tercero (Exclusivo P3, Prohibido Fallback CDV) ──
    const existingThirdParty =
        existingTenure.thirdPartyContract && typeof existingTenure.thirdPartyContract === 'object'
            ? { ...(existingTenure.thirdPartyContract as Record<string, any>) }
            : null;

    if (p3ThirdParty?.thirdPartyContract) {
        const tp = p3ThirdParty.thirdPartyContract;
        const cleanGrantor = cleanString(tp.grantorName);
        const isFakePlaceholder = stripAccentsUpper(cleanGrantor) === 'NO DECLARADO EN CONTRATO';
        const mergedContract: Record<string, any> = {
            ...(existingThirdParty || {}),
            contractType: tp.contractType || existingThirdParty?.contractType || 'OTHER_NOTARIZED_TITLE',
            ...(tp.customTitleLabel ? { customTitleLabel: tp.customTitleLabel } : {}),
            ...(cleanGrantor && !isFakePlaceholder ? { grantorName: cleanGrantor } : {}),
            ...(cleanString(tp.grantorTaxId) ? { grantorTaxId: cleanString(tp.grantorTaxId) } : {}),
            ...(cleanString(tp.operatorName) ? { operatorName: cleanString(tp.operatorName) } : {}),
            ...(cleanString(tp.operatorTaxId) ? { operatorTaxId: cleanString(tp.operatorTaxId) } : {}),
            ...(tp.startDate !== undefined ? { startDate: tp.startDate } : {}),
            ...(tp.endDate !== undefined ? { endDate: tp.endDate } : {}),
            ...(typeof tp.isIndefinite === 'boolean' ? { isIndefinite: tp.isIndefinite } : {}),
            ...(cleanString(tp.notaryOrRegistryRef)
                ? { notaryOrRegistryRef: cleanString(tp.notaryOrRegistryRef) }
                : {}),
            ...(cleanString(tp.repertorioNumber)
                ? { repertorioNumber: cleanString(tp.repertorioNumber) }
                : {}),
            ...(tp.notarizationDate !== undefined ? { notarizationDate: tp.notarizationDate } : {}),
            ...(typeof tp.hipotecasInscribed === 'boolean'
                ? { hipotecasInscribed: tp.hipotecasInscribed }
                : {}),
            ...(tp.hasCommercialFacultyEnami !== undefined
                ? { hasCommercialFacultyEnami: tp.hasCommercialFacultyEnami }
                : {}),
            ...(tp.patentPayerParty ? { patentPayerParty: tp.patentPayerParty } : {}),
            ...(cleanString(tp.executiveSummary)
                ? { executiveSummary: cleanString(tp.executiveSummary) }
                : {}),
            ...(Array.isArray(tp.criticalFacts) ? { criticalFacts: tp.criticalFacts } : {}),
            ...(Array.isArray(tp.extractedDeadlines)
                ? { extractedDeadlines: tp.extractedDeadlines }
                : {}),
            ...(p3ThirdParty.casSha256 ? { contractCasSha256: p3ThirdParty.casSha256 } : {}),
        };
        // Nunca filtrar `privateEconomicFacts` al objeto público `thirdPartyContract`
        delete mergedContract.privateEconomicFacts;
        tenurePatch.thirdPartyContract = mergedContract;
        tenurePatch.exploitationTitleType = mergedContract.contractType;
        setProv('tenure.thirdPartyContract', 'P3_THIRD_PARTY', p3ThirdParty.casSha256);
        if (mergedContract.grantorName) {
            setProv('tenure.thirdPartyContract.grantorName', 'P3_THIRD_PARTY', p3ThirdParty.casSha256);
        }
        if (mergedContract.endDate) {
            setProv('tenure.thirdPartyContract.endDate', 'P3_THIRD_PARTY', p3ThirdParty.casSha256);
        }
    } else if (existingThirdParty) {
        if (stripAccentsUpper(existingThirdParty.grantorName) === 'NO DECLARADO EN CONTRATO') {
            tenurePatch.thirdPartyContract = { ...existingThirdParty, grantorName: '' };
        }
    }

    // ── 4. P4_INSTRUMENT: PEC / DM / Plan de Cierre Ley 20.551 / Minerales / Código Proyecto ──
    const existingSern =
        projectData.sernageomin && typeof projectData.sernageomin === 'object'
            ? { ...(projectData.sernageomin as Record<string, any>) }
            : {};
    const existingDigest =
        projectData.instrumentDigest && typeof projectData.instrumentDigest === 'object'
            ? { ...(projectData.instrumentDigest as Record<string, any>) }
            : {};

    const p4Digest = p4Instrument?.instrumentDigest || null;
    const p4Sern = p4Instrument?.sernageomin || null;

    const nextSern: Record<string, any> = { ...existingSern };
    const nextDigest: Record<string, any> = { ...existingDigest };

    if (p4Instrument && (p4Digest || p4Sern)) {
        const resNum = cleanString(p4Digest?.resolutionNumber || p4Sern?.resolutionNumber);
        const resDate = cleanString(p4Digest?.resolutionDate || p4Sern?.resolutionDate) || null;
        const notifDate = cleanString(p4Digest?.notificationDate || p4Sern?.notificationDate) || null;
        const usefulLife = cleanPositiveNumber(p4Digest?.usefulLifeYears ?? p4Sern?.usefulLifeYears);
        const explicitExp = cleanString(p4Digest?.expiryDate || p4Sern?.expiryDate) || null;

        const derivedInstExp = deriveInstrumentExpiryDate({
            explicitExpiryDate: explicitExp,
            resolutionDate: resDate,
            notificationDate: notifDate,
            usefulLifeYears: usefulLife,
            rawText: cleanString(p4Digest?.executiveSummary || p4Instrument.raw?.rawExpiryText) || null,
        });

        const closureRes = cleanString(p4Digest?.closurePlanResolution || p4Sern?.closurePlanResolution);
        const closureResDate =
            cleanString(p4Digest?.closurePlanResolutionDate || p4Sern?.closurePlanResolutionDate) || null;
        const closureUsefulLife = cleanPositiveNumber(
            p4Digest?.closurePlanUsefulLifeYears ?? p4Sern?.closurePlanUsefulLifeYears
        );
        const explicitClosureExp =
            cleanString(p4Digest?.closurePlanExpiryDate || p4Sern?.closurePlanExpiryDate) || null;

        const derivedClosureExp =
            closureRes || explicitClosureExp || closureResDate || closureUsefulLife !== null
                ? deriveInstrumentExpiryDate({
                      explicitExpiryDate: explicitClosureExp,
                      resolutionDate: closureResDate || resDate,
                      usefulLifeYears: closureUsefulLife,
                  })
                : { expiryDate: null, expiryBasis: 'UNVERIFIED' as const };

        if (resNum) {
            nextSern.resolutionNumber = resNum;
            nextDigest.resolutionNumber = resNum;
            setProv('sernageomin.resolutionNumber', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (resDate) {
            nextSern.resolutionDate = resDate;
            nextDigest.resolutionDate = resDate;
            setProv('sernageomin.resolutionDate', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (derivedInstExp.expiryDate) {
            nextSern.expiryDate = derivedInstExp.expiryDate;
            nextDigest.expiryDate = derivedInstExp.expiryDate;
            nextDigest.expiryBasis = p4Digest?.expiryBasis || derivedInstExp.expiryBasis;
            setProv('sernageomin.expiryDate', 'P4_INSTRUMENT', p4Instrument.casSha256);
        } else if (p4Digest?.expiryBasis) {
            nextDigest.expiryBasis = p4Digest.expiryBasis;
        }
        if (p4Digest?.closurePlanFinancialGuaranteeClpOrUf || p4Sern?.closurePlanFinancialGuaranteeClpOrUf) {
            const guar = cleanString(
                p4Digest?.closurePlanFinancialGuaranteeClpOrUf || p4Sern?.closurePlanFinancialGuaranteeClpOrUf
            );
            if (guar) {
                nextSern.closurePlanFinancialGuaranteeClpOrUf = guar;
                nextDigest.closurePlanFinancialGuaranteeClpOrUf = guar;
            }
        }
        if (p4Digest?.closurePlanAuditDueDate || p4Sern?.closurePlanAuditDueDate) {
            const auditDue = cleanString(
                p4Digest?.closurePlanAuditDueDate || p4Sern?.closurePlanAuditDueDate
            );
            if (auditDue) {
                nextSern.closurePlanAuditDueDate = auditDue;
                nextDigest.closurePlanAuditDueDate = auditDue;
            }
        }
        if (Array.isArray(p4Digest?.amendments) && p4Digest!.amendments.length > 0) {
            nextSern.amendments = p4Digest!.amendments;
            nextDigest.amendments = p4Digest!.amendments;
        }
        if (Array.isArray(p4Digest?.extensions) && p4Digest!.extensions.length > 0) {
            nextSern.extensions = p4Digest!.extensions;
            nextDigest.extensions = p4Digest!.extensions;
        }
        const monthlyTpm = cleanPositiveNumber(
            p4Digest?.authorizedMonthlyTpm ?? p4Sern?.authorizedMonthlyTpm
        );
        if (monthlyTpm !== null) {
            nextSern.authorizedMonthlyTpm = monthlyTpm;
            nextDigest.authorizedMonthlyTpm = monthlyTpm;
            setProv('sernageomin.authorizedMonthlyTpm', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (usefulLife !== null) {
            nextSern.usefulLifeYears = usefulLife;
            nextDigest.usefulLifeYears = usefulLife;
        }
        if (closureRes) {
            nextSern.closurePlanResolution = closureRes;
            nextDigest.closurePlanResolution = closureRes;
            setProv('sernageomin.closurePlanResolution', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (closureResDate) {
            nextSern.closurePlanResolutionDate = closureResDate;
            nextDigest.closurePlanResolutionDate = closureResDate;
        }
        if (closureUsefulLife !== null) {
            nextSern.closurePlanUsefulLifeYears = closureUsefulLife;
            nextDigest.closurePlanUsefulLifeYears = closureUsefulLife;
        }
        if (derivedClosureExp.expiryDate) {
            nextSern.closurePlanExpiryDate = derivedClosureExp.expiryDate;
            nextDigest.closurePlanExpiryDate = derivedClosureExp.expiryDate;
            setProv('sernageomin.closurePlanExpiryDate', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        const closureType = cleanString(p4Digest?.closurePlanType || p4Sern?.closurePlanType);
        if (closureType) {
            nextSern.closurePlanType = closureType;
            nextDigest.closurePlanType = closureType;
        } else if (closureRes && (!nextSern.closurePlanType || nextSern.closurePlanType === 'PENDING')) {
            nextSern.closurePlanType = 'SIMPLIFIED';
            nextDigest.closurePlanType = 'SIMPLIFIED';
        }
        const rcaNumber = cleanString(p4Digest?.rcaNumber || p4Sern?.rcaNumber);
        if (rcaNumber) {
            nextSern.rcaNumber = rcaNumber;
            nextDigest.rcaNumber = rcaNumber;
        }
        const art21 = cleanString(p4Digest?.art21NoticeDate || p4Sern?.art21NoticeDate);
        if (art21) {
            nextSern.art21NoticeDate = art21;
            nextDigest.art21NoticeDate = art21;
        }
        const extractionMethod = cleanString(p4Digest?.extractionMethod || p4Sern?.extractionMethod);
        if (extractionMethod) {
            nextSern.extractionMethod = extractionMethod;
            nextDigest.extractionMethod = extractionMethod;
        }
        const contractConditionNote = cleanString(
            p4Digest?.contractConditionNote || p4Sern?.contractConditionNote
        );
        if (contractConditionNote) {
            nextSern.contractConditionNote = contractConditionNote;
            nextDigest.contractConditionNote = contractConditionNote;
            setProv('sernageomin.contractConditionNote', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        const siteCommuneDeclared = cleanString(
            p4Digest?.siteCommuneDeclared || p4Sern?.siteCommuneDeclared
        );
        if (siteCommuneDeclared) {
            nextSern.siteCommuneDeclared = siteCommuneDeclared;
            nextDigest.siteCommuneDeclared = siteCommuneDeclared;
            projectPatch.siteCommuneDeclared = siteCommuneDeclared;
            setProv('sernageomin.siteCommuneDeclared', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (p4Instrument.casSha256) {
            nextSern.resolutionCasSha256 = p4Instrument.casSha256;
            nextDigest.casSha256 = p4Instrument.casSha256;
        }
        if (p4Digest?.instrumentCategory) nextDigest.instrumentCategory = p4Digest.instrumentCategory;
        if (p4Digest?.originalDocumentTitle) nextDigest.originalDocumentTitle = p4Digest.originalDocumentTitle;
        if (p4Digest?.regulatorySubRegime) nextDigest.regulatorySubRegime = p4Digest.regulatorySubRegime;
        if (p4Digest?.executiveSummary) nextDigest.executiveSummary = p4Digest.executiveSummary;
        if (Array.isArray(p4Digest?.criticalFacts) && p4Digest.criticalFacts.length > 0) {
            nextDigest.criticalFacts = p4Digest.criticalFacts;
        }
        if (Array.isArray(p4Digest?.extractedDeadlines) && p4Digest.extractedDeadlines.length > 0) {
            nextDigest.extractedDeadlines = p4Digest.extractedDeadlines;
        }
        if (Array.isArray(p4Digest?.extractedMedia) && p4Digest.extractedMedia.length > 0) {
            nextDigest.extractedMedia = p4Digest.extractedMedia;
        }
        if (Array.isArray(p4Digest?.concessionsCovered) && p4Digest.concessionsCovered.length > 0) {
            nextDigest.concessionsCovered = p4Digest.concessionsCovered;
        }

        const p4ProjectCode = cleanString(p4Digest?.projectCode || p4Instrument.raw?.projectCode);
        if (p4ProjectCode) {
            projectPatch.projectCode = p4ProjectCode;
            nextDigest.projectCode = p4ProjectCode;
            setProv('projectCode', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }

        const p4Minerals: string[] = Array.isArray(p4Digest?.mineralTargets)
            ? p4Digest!.mineralTargets.map((m: unknown) => cleanString(m)).filter(Boolean)
            : [];
        if (p4Minerals.length > 0) {
            projectPatch.mineralTargets = p4Minerals.slice(0, 12);
            nextDigest.mineralTargets = p4Minerals.slice(0, 12);
            setProv('mineralTargets', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }

        if (p4Sern?.regulatoryStage) {
            projectPatch.regulatoryStage = p4Sern.regulatoryStage;
        }

        projectPatch.sernageomin = nextSern;
        if (nextDigest.instrumentCategory) {
            projectPatch.instrumentDigest = nextDigest;
        }
    } else if (
        existingSern.closurePlanResolutionDate ||
        existingSern.closurePlanUsefulLifeYears ||
        existingDigest.closurePlanResolutionDate ||
        existingDigest.closurePlanUsefulLifeYears
    ) {
        const derivedClosure = deriveInstrumentExpiryDate({
            explicitExpiryDate: existingSern.closurePlanExpiryDate ?? existingDigest.closurePlanExpiryDate,
            resolutionDate:
                existingSern.closurePlanResolutionDate ??
                existingDigest.closurePlanResolutionDate ??
                existingSern.resolutionDate ??
                existingDigest.resolutionDate,
            usefulLifeYears:
                existingSern.closurePlanUsefulLifeYears ?? existingDigest.closurePlanUsefulLifeYears,
        });
        if (derivedClosure.expiryDate && !existingSern.closurePlanExpiryDate) {
            nextSern.closurePlanExpiryDate = derivedClosure.expiryDate;
            projectPatch.sernageomin = nextSern;
            setProv('sernageomin.closurePlanExpiryDate', 'SYSTEM_DERIVED');
        }
    }

    // ── 5. ROL Nacional Minero: `P2_TGR_CERT > P1_CDV > P4_INSTRUMENT > P3_THIRD_PARTY` ──
    const rolCandidates: Array<{ pillar: ConsolidationPillarSource; value: string; casSha256: string | null }> = [];
    const pushRol = (pillar: ConsolidationPillarSource, rawVal: unknown, casSha256: string | null) => {
        const v = normalizeRolValue(rawVal);
        if (v) rolCandidates.push({ pillar, value: v, casSha256 });
    };

    pushRol('P2_TGR_CERT', p2Cert?.tgrPatent?.rolNacionalMinero, p2Cert?.casSha256 || null);
    pushRol(
        'P1_CDV',
        p1Cdv?.tenure?.rolNacionalMinero || cdvPrimaryConcession?.rolNacionalMinero,
        p1Cdv?.casSha256 || null
    );
    pushRol(
        'P4_INSTRUMENT',
        p4Digest?.rolNacionalMinero ||
            p4Instrument?.tenure?.rolNacionalMinero ||
            p4Digest?.concessionsCovered?.[0]?.rolNacionalMinero ||
            existingDigest.rolNacionalMinero,
        p4Instrument?.casSha256 || existingDigest.casSha256 || null
    );
    pushRol(
        'P3_THIRD_PARTY',
        p3ThirdParty?.tenure?.rolNacionalMinero || p3ThirdParty?.thirdPartyContract?.rolNacionalMinero,
        p3ThirdParty?.casSha256 || null
    );

    const rolByPillar: Record<string, string> = {};
    for (const c of rolCandidates) {
        if (!rolByPillar[c.pillar]) rolByPillar[c.pillar] = c.value;
    }

    if (rolCandidates.length > 0) {
        const winningRol = rolCandidates[0];
        tenurePatch.rolNacionalMinero = winningRol.value;
        projectPatch.rolNacionalMinero = winningRol.value;
        setProv('tenure.rolNacionalMinero', winningRol.pillar, winningRol.casSha256);
    }

    // ── 6. Superficie (`surfaceHa`) y Cantidad de Pertenencias: `P2_TGR_CERT > P1_CDV > P4_INSTRUMENT` ──
    const surfaceCandidates: Array<{ pillar: ConsolidationPillarSource; value: number; casSha256: string | null }> = [];
    const pushSurface = (pillar: ConsolidationPillarSource, rawVal: unknown, casSha256: string | null) => {
        const n = cleanPositiveNumber(rawVal);
        if (n !== null) surfaceCandidates.push({ pillar, value: n, casSha256 });
    };
    pushSurface('P2_TGR_CERT', p2Cert?.tgrPatent?.surfaceHa, p2Cert?.casSha256 || null);
    pushSurface(
        'P1_CDV',
        p1Cdv?.tenure?.surfaceHa ?? cdvPrimaryConcession?.surfaceHa,
        p1Cdv?.casSha256 || null
    );
    pushSurface(
        'P4_INSTRUMENT',
        p4Digest?.surfaceHa ??
            p4Instrument?.tenure?.surfaceHa ??
            p4Digest?.concessionsCovered?.[0]?.surfaceHa ??
            existingDigest.surfaceHa,
        p4Instrument?.casSha256 || existingDigest.casSha256 || null
    );

    const surfaceByPillar: Record<string, number> = {};
    for (const c of surfaceCandidates) {
        if (!surfaceByPillar[c.pillar]) surfaceByPillar[c.pillar] = c.value;
    }

    if (surfaceCandidates.length > 0) {
        const winningSurf = surfaceCandidates[0];
        tenurePatch.surfaceHa = winningSurf.value;
        projectPatch.totalSurfaceHa = winningSurf.value;
        setProv('tenure.surfaceHa', winningSurf.pillar, winningSurf.casSha256);
    }

    const pertCandidates: Array<{ pillar: ConsolidationPillarSource; value: number; casSha256: string | null }> = [];
    const pushPert = (pillar: ConsolidationPillarSource, rawVal: unknown, casSha256: string | null) => {
        const n = cleanPositiveNumber(rawVal);
        if (n !== null && Number.isInteger(Math.round(n))) {
            pertCandidates.push({ pillar, value: Math.round(n), casSha256 });
        }
    };
    pushPert('P2_TGR_CERT', p2Cert?.tgrPatent?.cantidadPertenencias, p2Cert?.casSha256 || null);
    pushPert(
        'P1_CDV',
        p1Cdv?.tenure?.cantidadPertenencias ?? cdvPrimaryConcession?.cantidadPertenencias,
        p1Cdv?.casSha256 || null
    );
    pushPert(
        'P4_INSTRUMENT',
        p4Digest?.cantidadPertenencias ?? p4Instrument?.tenure?.cantidadPertenencias ?? existingDigest.cantidadPertenencias,
        p4Instrument?.casSha256 || existingDigest.casSha256 || null
    );

    const pertenenciasByPillar: Record<string, number> = {};
    for (const c of pertCandidates) {
        if (!pertenenciasByPillar[c.pillar]) pertenenciasByPillar[c.pillar] = c.value;
    }

    if (pertCandidates.length > 0) {
        const winningPert = pertCandidates[0];
        tenurePatch.cantidadPertenencias = winningPert.value;
        setProv('tenure.cantidadPertenencias', winningPert.pillar, winningPert.casSha256);
    }

    // Evidencia cruzada de titularidad (`ownerByPillar`): CDV vs P4 `concessionsCovered` vs P5 aclaración
    const ownerByPillar: Record<string, string> = {};
    const ownerP1 = cleanString(p1OwnerName || existingTenure.registeredOwnerName);
    if (ownerP1) ownerByPillar.P1_CDV = ownerP1;
    const ownerP4 = cleanString(
        p4Digest?.concessionsCovered?.[0]?.ownerName ||
            p4Digest?.ownerName ||
            p4Instrument?.tenure?.registeredOwnerName
    );
    if (ownerP4) ownerByPillar.P4_INSTRUMENT = ownerP4;
    const p2PayerForOwner = cleanString(p2Cert?.tgrPatent?.ownerName || p2Cert?.tgrPatent?.payerName);
    if (p2PayerForOwner && cleanString(p2Cert?.tgrPatent?.ownerName)) {
        ownerByPillar.P2_TGR_CERT = cleanString(p2Cert!.tgrPatent!.ownerName);
    }

    // ── 7. Comuna y Región + Registro de Evidencia Cruzada Comunal ──
    const communeByPillar: Record<string, string> = {};
    if (p1Commune) communeByPillar.P1_CDV = p1Commune;
    else if (cleanString(existingTenure.commune)) communeByPillar.P1_CDV = cleanString(existingTenure.commune);
    if (cleanString(p2Cert?.tgrPatent?.commune)) {
        communeByPillar.P2_TGR_CERT = cleanString(p2Cert!.tgrPatent!.commune);
    } else if (cleanString(existingTenure.tgrPatentCommune)) {
        communeByPillar.P2_TGR_CERT = cleanString(existingTenure.tgrPatentCommune);
    }
    const p4DeclaredCommune = cleanString(
        p4Digest?.siteCommuneDeclared ||
            p4Sern?.siteCommuneDeclared ||
            nextSern.siteCommuneDeclared ||
            p4Instrument?.locationHints?.commune
    );
    if (p4DeclaredCommune) communeByPillar.P4_INSTRUMENT = p4DeclaredCommune;

    const effectiveCommune =
        cleanString(tenurePatch.commune) ||
        cleanString(existingTenure.commune) ||
        cleanString(projectData.commune) ||
        cleanString(p2Cert?.tgrPatent?.commune) ||
        p4DeclaredCommune ||
        '';
    const effectiveRegion =
        cleanString(tenurePatch.region) ||
        cleanString(existingTenure.region) ||
        cleanString(projectData.region) ||
        cleanString(p4Instrument?.locationHints?.region) ||
        '';

    if (effectiveCommune && !cleanString(projectData.commune)) {
        projectPatch.commune = effectiveCommune;
    }
    if (effectiveRegion && !cleanString(projectData.region)) {
        projectPatch.region = effectiveRegion;
    }

    // ── 8. Ubicación Exacta (`geoFix` + `elevationM` + `locationPrecision` + `concessionPolygon`) ──
    // Precedencia: `KMZ_USER > MANUAL_VERIFIED > P4_INSTRUMENT > P1_CDV > P3_THIRD_PARTY`
    let winningGeo: GeoResolutionCandidate | null = null;

    // 8a. KMZ_USER
    const kmzCentroid = projectData.kmzAsset?.centroid;
    if (
        kmzCentroid &&
        typeof kmzCentroid.lat === 'number' &&
        Number.isFinite(kmzCentroid.lat) &&
        typeof kmzCentroid.lng === 'number' &&
        Number.isFinite(kmzCentroid.lng)
    ) {
        winningGeo = {
            sourcePillar: 'KMZ_USER',
            precision: 'EXACT_KMZ',
            lat: Number(kmzCentroid.lat.toFixed(6)),
            lng: Number(kmzCentroid.lng.toFixed(6)),
            elevationM: cleanFiniteElevation(projectData.elevationM),
            siteSector: cleanString(projectData.siteSector) || null,
            concessionPolygon: null,
            casSha256: cleanString(projectData.kmzAsset?.casSha256) || null,
            sourcePage: null,
        };
    }

    // 8b. MANUAL_VERIFIED (solo si existe `geoFix` real y NO fue marcado `COMMUNE_CENTROID`)
    if (!winningGeo && input.preserveManualGeoFix !== false) {
        const existingGeoFix = projectData.geoFix as CanonicalGeoFix | null | undefined;
        const prevPrec = stripAccentsUpper(projectData.locationPrecision);
        const prevGeoSource = prevProvenance['geoFix']?.sourcePillar;
        const isManualConfirmed =
            existingGeoFix &&
            typeof existingGeoFix.lat === 'number' &&
            typeof existingGeoFix.lng === 'number' &&
            prevPrec !== 'COMMUNE_CENTROID' &&
            prevPrec !== 'NONE' &&
            (prevGeoSource === 'MANUAL_VERIFIED' ||
                existingGeoFix.source === 'MANUAL_INPUT' ||
                existingGeoFix.source === 'CAPACITOR_GNSS' ||
                prevPrec === 'EXACT_GPS');
        if (isManualConfirmed) {
            winningGeo = {
                sourcePillar: 'MANUAL_VERIFIED',
                precision: prevPrec === 'EXACT_UTM' ? 'EXACT_UTM' : 'EXACT_GPS',
                lat: Number(existingGeoFix.lat.toFixed(6)),
                lng: Number(existingGeoFix.lng.toFixed(6)),
                forcedZone: existingGeoFix.utm?.zone,
                elevationM:
                    cleanFiniteElevation(existingGeoFix.altitudeM) ??
                    cleanFiniteElevation(projectData.elevationM),
                siteSector: cleanString(projectData.siteSector) || null,
                concessionPolygon: null,
                casSha256: null,
                sourcePage: null,
            };
        }
    }

    // 8c. Pilares documentales: P4_INSTRUMENT > P1_CDV > P3_THIRD_PARTY
    const p4Geo = resolveGeoCandidateFromHints(
        {
            ...(p4Instrument?.locationHints || {}),
            ...(p4Digest?.elevationM !== undefined && p4Instrument?.locationHints?.elevationM === undefined
                ? { elevationM: p4Digest.elevationM }
                : {}),
            ...(Array.isArray(p4Digest?.concessionVerticesUtm) &&
            p4Digest!.concessionVerticesUtm.length > 0 &&
            (!Array.isArray(p4Instrument?.locationHints?.utmVertices) ||
                p4Instrument!.locationHints!.utmVertices.length === 0)
                ? { utmVertices: p4Digest!.concessionVerticesUtm }
                : {}),
        },
        'P4_INSTRUMENT',
        p4Instrument?.casSha256 || existingDigest.casSha256 || null,
        effectiveRegion || null
    );
    const p1Geo = resolveGeoCandidateFromHints(
        p1Cdv?.locationHints,
        'P1_CDV',
        p1Cdv?.casSha256 || null,
        effectiveRegion || null
    );
    const p3Geo = resolveGeoCandidateFromHints(
        p3ThirdParty?.locationHints,
        'P3_THIRD_PARTY',
        p3ThirdParty?.casSha256 || null,
        effectiveRegion || null
    );

    if (!winningGeo) {
        winningGeo = p4Geo || p1Geo || p3Geo || null;
    }

    // Merge por campo para `elevationM`, `siteSector` y `concessionPolygon`
    const resolvedElevationM: number | null = winningGeo
        ? winningGeo.elevationM ??
          p4Geo?.elevationM ??
          cleanFiniteElevation(p4Digest?.elevationM) ??
          cleanFiniteElevation(p4Instrument?.locationHints?.elevationM) ??
          p1Geo?.elevationM ??
          p3Geo?.elevationM ??
          null
        : null;

    const resolvedSiteSector: string | null =
        winningGeo?.siteSector ||
        cleanString(p4Instrument?.locationHints?.siteSector) ||
        p1SiteSector ||
        cleanString(p3ThirdParty?.locationHints?.siteSector) ||
        cleanString(projectData.siteSector) ||
        null;

    const resolvedPolygon =
        winningGeo?.concessionPolygon ||
        p4Geo?.concessionPolygon ||
        p1Geo?.concessionPolygon ||
        p3Geo?.concessionPolygon ||
        null;

    let locationPrecision: ConsolidatedPureOutput['locationPrecision'];
    let hasExactLocation: boolean;

    if (winningGeo) {
        const canonicalFix = buildCanonicalGeoFix({
            lat: winningGeo.lat,
            lng: winningGeo.lng,
            altitudeM: resolvedElevationM,
            source: 'MANUAL_INPUT',
            forcedZone: winningGeo.forcedZone,
            capturedAt: nowIso,
        });
        locationPrecision = winningGeo.precision;
        hasExactLocation = true;
        projectPatch.geoFix = canonicalFix;
        projectPatch.hasLocation = true;
        projectPatch.hasExactLocation = true;
        projectPatch.locationPrecision = locationPrecision;
        projectPatch.elevationM = resolvedElevationM;
        projectPatch.hipobariaDs594Active =
            typeof resolvedElevationM === 'number' && resolvedElevationM >= 3000;
        if (resolvedSiteSector) projectPatch.siteSector = resolvedSiteSector;
        if (resolvedPolygon) projectPatch.concessionPolygon = resolvedPolygon;
        setProv('geoFix', winningGeo.sourcePillar, winningGeo.casSha256, winningGeo.sourcePage);
        if (resolvedElevationM !== null) {
            setProv('elevationM', p4Geo?.elevationM !== null ? 'P4_INSTRUMENT' : winningGeo.sourcePillar, winningGeo.casSha256);
        }
    } else {
        locationPrecision = effectiveCommune ? 'COMMUNE_CENTROID' : 'NONE';
        hasExactLocation = false;
        projectPatch.geoFix = null;
        projectPatch.hasLocation = false;
        projectPatch.hasExactLocation = false;
        projectPatch.locationPrecision = locationPrecision;
        projectPatch.elevationM = null;
        projectPatch.hipobariaDs594Active = false;
        if (resolvedSiteSector) projectPatch.siteSector = resolvedSiteSector;
    }

    // ── 9. Vigencia Legal Efectiva: `min(PEC/DM expiryDate, closurePlanExpiryDate, thirdPartyContract.endDate)` ──
    const mergedTenure = { ...existingTenure, ...tenurePatch };
    const mergedSern = { ...existingSern, ...(projectPatch.sernageomin || {}) };
    const mergedDigest = { ...existingDigest, ...(projectPatch.instrumentDigest || {}) };

    const instExpiryIso = deriveInstrumentExpiryDate({
        explicitExpiryDate: mergedSern.expiryDate ?? mergedDigest.expiryDate,
        resolutionDate: mergedSern.resolutionDate ?? mergedDigest.resolutionDate,
        notificationDate: mergedSern.notificationDate ?? mergedDigest.notificationDate,
        usefulLifeYears: mergedDigest.usefulLifeYears ?? mergedSern.usefulLifeYears,
    }).expiryDate;

    const closureExpiryIso =
        mergedSern.closurePlanExpiryDate ||
        mergedDigest.closurePlanExpiryDate ||
        (mergedSern.closurePlanResolutionDate ||
        mergedSern.closurePlanUsefulLifeYears ||
        mergedDigest.closurePlanResolutionDate ||
        mergedDigest.closurePlanUsefulLifeYears
            ? deriveInstrumentExpiryDate({
                  explicitExpiryDate: null,
                  resolutionDate:
                      mergedSern.closurePlanResolutionDate ??
                      mergedDigest.closurePlanResolutionDate ??
                      mergedSern.resolutionDate ??
                      mergedDigest.resolutionDate,
                  usefulLifeYears:
                      mergedSern.closurePlanUsefulLifeYears ?? mergedDigest.closurePlanUsefulLifeYears,
              }).expiryDate
            : null);

    const thirdPartyContractFinal =
        mergedTenure.thirdPartyContract && typeof mergedTenure.thirdPartyContract === 'object'
            ? (mergedTenure.thirdPartyContract as Record<string, any>)
            : null;
    const contractEndIso =
        thirdPartyContractFinal && thirdPartyContractFinal.isIndefinite !== true
            ? cleanString(thirdPartyContractFinal.endDate) || null
            : null;

    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
        computeEffectiveLegalExpiryDate(instExpiryIso, closureExpiryIso),
        contractEndIso
    );

    let effectiveLegalExpirySource: ConsolidatedPureOutput['effectiveLegalExpirySource'] = null;
    if (effectiveLegalExpiryDate) {
        if (closureExpiryIso && effectiveLegalExpiryDate === closureExpiryIso) {
            effectiveLegalExpirySource = 'CLOSURE_PLAN';
        } else if (contractEndIso && effectiveLegalExpiryDate === contractEndIso) {
            effectiveLegalExpirySource = 'THIRD_PARTY_CONTRACT';
        } else if (instExpiryIso && effectiveLegalExpiryDate === instExpiryIso) {
            effectiveLegalExpirySource = 'INSTRUMENT';
        }
        projectPatch.effectiveLegalExpiryDate = effectiveLegalExpiryDate;
        projectPatch.effectiveLegalExpirySource = effectiveLegalExpirySource;
        setProv('effectiveLegalExpiryDate', 'SYSTEM_DERIVED');
    }

    // ── 9b. P5_CLARIFICATION, P6_ENAMI, P7_COMPRADORES y `offtakeDigests` ──
    const p5ClarBlock = (p5Clarification?.raw?.clarificationDocument &&
    typeof p5Clarification.raw.clarificationDocument === 'object'
        ? p5Clarification.raw.clarificationDocument
        : p5Clarification?.raw || null) as Record<string, any> | null;

    if (p5Clarification) {
        setProv('clarification.latest', 'P5_CLARIFICATION', p5Clarification.casSha256);
        const p5VerifiedExpiry = parseChileanDateToIso(p5ClarBlock?.verifiedEffectiveExpiryDate);
        const p5VerifiedHolder = cleanString(p5ClarBlock?.verifiedGrantorOrHolderName);
        const p5VerifiedRol = normalizeRolValue(p5ClarBlock?.rolNacionalMinero);
        const p5VerifiedSurface = cleanPositiveNumber(p5ClarBlock?.surfaceHa);
        if (p5VerifiedExpiry) {
            projectPatch.verifiedEffectiveExpiryDate = p5VerifiedExpiry;
            setProv('verifiedEffectiveExpiryDate', 'P5_CLARIFICATION', p5Clarification.casSha256);
        }
        if (p5VerifiedHolder) {
            ownerByPillar.P5_CLARIFICATION = p5VerifiedHolder;
            projectPatch.verifiedGrantorOrHolderName = p5VerifiedHolder;
            setProv('verifiedGrantorOrHolderName', 'P5_CLARIFICATION', p5Clarification.casSha256);
        }
        if (p5VerifiedRol) {
            rolByPillar.P5_CLARIFICATION = p5VerifiedRol;
            if (!tenurePatch.rolNacionalMinero && !cleanString(existingTenure.rolNacionalMinero)) {
                tenurePatch.rolNacionalMinero = p5VerifiedRol;
                projectPatch.rolNacionalMinero = p5VerifiedRol;
            }
            setProv('tenure.rolNacionalMinero', 'P5_CLARIFICATION', p5Clarification.casSha256);
        }
        if (p5VerifiedSurface !== null) {
            surfaceByPillar.P5_CLARIFICATION = p5VerifiedSurface;
            if (!tenurePatch.surfaceHa && !cleanPositiveNumber(existingTenure.surfaceHa)) {
                tenurePatch.surfaceHa = p5VerifiedSurface;
                projectPatch.totalSurfaceHa = p5VerifiedSurface;
            }
            setProv('tenure.surfaceHa', 'P5_CLARIFICATION', p5Clarification.casSha256);
        }
    }

    const existingEnamiPadron =
        projectData.enamiPadron && typeof projectData.enamiPadron === 'object'
            ? (projectData.enamiPadron as Record<string, any>)
            : null;

    const p6StructuredEnami =
        p6Enami?.structured?.enamiPadron && typeof p6Enami.structured.enamiPadron === 'object'
            ? (p6Enami.structured.enamiPadron as Record<string, any>)
            : null;

    if (p6Enami || p6StructuredEnami) {
        const mergedEnamiPadron: Record<string, any> = {
            ...(existingEnamiPadron || {}),
            ...(p6StructuredEnami || {}),
            enrolled:
                p6StructuredEnami?.enrolled ??
                existingEnamiPadron?.enrolled ??
                Boolean(p6StructuredEnami?.padronNumber || existingEnamiPadron?.padronNumber),
            ...(p6Enami?.casSha256 && !p6StructuredEnami?.padronCasSha256
                ? { padronCasSha256: p6Enami.casSha256 }
                : {}),
        };
        if (
            Array.isArray(existingEnamiPadron?.documents) ||
            Array.isArray(p6StructuredEnami?.documents)
        ) {
            const seenDocSha = new Set<string>();
            const mergedDocs: any[] = [];
            for (const doc of [
                ...(Array.isArray(existingEnamiPadron?.documents) ? existingEnamiPadron!.documents : []),
                ...(Array.isArray(p6StructuredEnami?.documents) ? p6StructuredEnami!.documents : []),
            ]) {
                const key = String(doc?.casSha256 || doc?.category || '');
                if (!key || seenDocSha.has(key)) continue;
                seenDocSha.add(key);
                mergedDocs.push(doc);
            }
            mergedEnamiPadron.documents = mergedDocs;
        }
        projectPatch.enamiPadron = mergedEnamiPadron;
        setProv('enamiPadron', 'P6_ENAMI', p6Enami?.casSha256 || null);
    }
    if (p7Compradores) {
        setProv('buyers.latest', 'P7_OFFTAKE', p7Compradores.casSha256);
    }

    const isEnamiDigestDoc = (doc: Record<string, any>): boolean => {
        const cat = stripAccentsUpper(doc.documentCategory);
        return cat.startsWith('ENAMI_');
    };

    const extractDigestMonthlyTmsSafe = (d: Record<string, any>): number | null => {
        for (const cand of [
            d.monthlyVolumeLimitTms,
            d.authorizedMonthlyTms,
            d.monthlyTms,
            d.committedMonthlyTms,
        ]) {
            const n = typeof cand === 'number' ? cand : Number(cand);
            if (Number.isFinite(n) && n > 0) return n;
        }
        if (Array.isArray(d.criticalFacts)) {
            for (const f of d.criticalFacts) {
                if (!f || typeof f !== 'object') continue;
                const label = stripAccentsUpper(f.label);
                const unit = stripAccentsUpper(f.unit);
                if (/\b(CUPO|TONELAJE|VOLUMEN|TMS\/MES|TMH\/MES|MENSUAL)\b/.test(label) || /\bTMS\b/.test(unit)) {
                    const m = String(f.editedValue ?? f.value ?? '').replace(/\./g, '').replace(',', '.').match(/(\d+(?:\.\d+)?)/);
                    if (m) {
                        const n = Number(m[1]);
                        if (Number.isFinite(n) && n > 0) return n;
                    }
                }
            }
        }
        return null;
    };

    const extractDigestExpiryIsoSafe = (d: Record<string, any>): string | null => {
        for (const cand of [
            d.effectiveTo,
            d.contractEndDate,
            d.expiryDate,
            d.endDate,
            d.enamiExpiryDate,
            d.effectiveDates?.endsAt,
        ]) {
            const iso = parseChileanDateToIso(cand);
            if (iso) return iso;
        }
        if (Array.isArray(d.extractedDeadlines)) {
            for (const dl of d.extractedDeadlines) {
                const text = stripAccentsUpper(`${dl?.label || ''} ${dl?.consequence || ''}`);
                if (/(VENCIM|EXPIR|TERMIN|FIN\s+DE\s+CONTRATO)/.test(text)) {
                    const iso = parseChileanDateToIso(dl?.dueDate);
                    if (iso) return iso;
                }
            }
        }
        return null;
    };

    const todayIsoUtc = new Date(nowMs).toISOString().slice(0, 10);
    const todayUtcMs = Date.parse(`${todayIsoUtc}T00:00:00.000Z`);

    const offtakeDigestsList = Array.isArray(input.offtakeDigests) ? input.offtakeDigests : [];
    const seenEnamiBuyers = new Set<string>();
    const enamiBuyers: string[] = [];
    const seenEnamiPlants = new Set<string>();
    const enamiPlants: string[] = [];
    let enamiActiveCount = 0;
    let enamiMonthlyTmsTotal = 0;
    let enamiHasTms = false;
    let enamiEarliestExpiry: string | null = null;

    const seenPrivateBuyers = new Set<string>();
    const privateBuyers: string[] = [];
    let privateActiveCount = 0;
    let privateMonthlyTmsTotal = 0;
    let privateHasTms = false;
    let privateEarliestExpiry: string | null = null;

    const allBuyers: string[] = [];
    const seenAllBuyers = new Set<string>();

    const allCandidateCommercialEntries: Array<{ data: Record<string, any>; isEnami: boolean }> = [];
    for (const item of offtakeDigestsList) {
        const d = item.data || {};
        allCandidateCommercialEntries.push({ data: d, isEnami: isEnamiDigestDoc(d) });
    }

    // Incorporar evidencia P6/P7 si aún no está reflejada en `offtakeDigests` por CAS SHA-256
    const digestShaSet = new Set(
        offtakeDigestsList.map((d) => cleanString(d.data?.casSha256).toLowerCase()).filter(Boolean)
    );
    for (const rec of p6EnamiRecords) {
        if (rec.casSha256 && digestShaSet.has(rec.casSha256.toLowerCase())) continue;
        allCandidateCommercialEntries.push({
            data: {
                ...(rec.raw || {}),
                ...(rec.structured?.enamiPadron || {}),
                documentCategory: rec.raw?.documentCategory || 'ENAMI_PADRON',
                buyerEntityName: rec.raw?.buyerEntityName || 'ENAMI',
            },
            isEnami: true,
        });
    }
    for (const rec of p7BuyerRecords) {
        if (rec.casSha256 && digestShaSet.has(rec.casSha256.toLowerCase())) continue;
        allCandidateCommercialEntries.push({
            data: {
                ...(rec.raw || {}),
                documentCategory: rec.raw?.documentCategory || 'PRIVATE_BUYER_CONTRACT',
            },
            isEnami: false,
        });
    }

    const pushUniqueString = (target: string[], seen: Set<string>, raw: unknown, max = 30) => {
        const val = cleanString(raw);
        if (!val) return;
        const norm = stripAccentsUpper(val);
        if (!norm || seen.has(norm) || target.length >= max) return;
        seen.add(norm);
        target.push(val.slice(0, 160));
    };

    for (const entry of allCandidateCommercialEntries) {
        const d = entry.data;
        const expiryIso = extractDigestExpiryIsoSafe(d);
        const expiryMs = expiryIso ? Date.parse(`${expiryIso}T00:00:00.000Z`) : null;
        if (expiryMs !== null && Number.isFinite(expiryMs) && expiryMs < todayUtcMs) {
            continue;
        }
        const monthlyTms = extractDigestMonthlyTmsSafe(d);
        const buyerName = cleanString(d.buyerEntityName) || (entry.isEnami ? 'ENAMI' : '');
        pushUniqueString(allBuyers, seenAllBuyers, buyerName);

        if (entry.isEnami) {
            enamiActiveCount += 1;
            pushUniqueString(enamiBuyers, seenEnamiBuyers, buyerName);
            if (Array.isArray(d.enabledPlants)) {
                for (const pl of d.enabledPlants) pushUniqueString(enamiPlants, seenEnamiPlants, pl, 30);
            }
            if (Array.isArray(d.enamiEnabledPlants)) {
                for (const pl of d.enamiEnabledPlants) pushUniqueString(enamiPlants, seenEnamiPlants, pl, 30);
            }
            if (expiryIso) {
                enamiEarliestExpiry = computeEffectiveLegalExpiryDate(enamiEarliestExpiry, expiryIso);
            }
            if (monthlyTms !== null && monthlyTms > 0) {
                enamiHasTms = true;
                enamiMonthlyTmsTotal += monthlyTms;
            }
        } else {
            privateActiveCount += 1;
            pushUniqueString(privateBuyers, seenPrivateBuyers, buyerName);
            if (expiryIso) {
                privateEarliestExpiry = computeEffectiveLegalExpiryDate(privateEarliestExpiry, expiryIso);
            }
            if (monthlyTms !== null && monthlyTms > 0) {
                privateHasTms = true;
                privateMonthlyTmsTotal += monthlyTms;
            }
        }
    }

    // Incorporar padrón ENAMI maestro en `projectData.enamiPadron` si aún no está contabilizado
    const padronSource = p6StructuredEnami || existingEnamiPadron;
    if (padronSource) {
        if (Array.isArray(padronSource.enabledPlants)) {
            for (const pl of padronSource.enabledPlants) {
                pushUniqueString(enamiPlants, seenEnamiPlants, pl, 30);
            }
        }
        if (enamiActiveCount === 0 && padronSource.enrolled === true) {
            const pExp = parseChileanDateToIso(padronSource.expiryDate ?? padronSource.effectiveTo);
            const pExpMs = pExp ? Date.parse(`${pExp}T00:00:00.000Z`) : null;
            if (pExpMs === null || pExpMs >= todayUtcMs) {
                enamiActiveCount = 1;
                pushUniqueString(enamiBuyers, seenEnamiBuyers, 'ENAMI');
                pushUniqueString(allBuyers, seenAllBuyers, 'ENAMI');
                if (pExp) {
                    enamiEarliestExpiry = computeEffectiveLegalExpiryDate(enamiEarliestExpiry, pExp);
                }
                const pTms = cleanPositiveNumber(padronSource.authorizedMonthlyTms);
                if (pTms !== null) {
                    enamiHasTms = true;
                    enamiMonthlyTmsTotal += pTms;
                }
            }
        }
    }

    const enamiSummary: EnamiSummary = {
        activeContractCount: enamiActiveCount,
        totalMonthlyTms: enamiHasTms ? Number(enamiMonthlyTmsTotal.toFixed(3)) : null,
        earliestExpiryDate: enamiEarliestExpiry,
        buyers: enamiBuyers,
        enabledPlants: enamiPlants,
    };

    const buyersSummary: BuyersSummary = {
        activeContractCount: privateActiveCount,
        totalMonthlyTms: privateHasTms ? Number(privateMonthlyTmsTotal.toFixed(3)) : null,
        earliestExpiryDate: privateEarliestExpiry,
        buyers: privateBuyers,
    };

    const combinedMonthlyTms =
        (enamiSummary.totalMonthlyTms ?? 0) + (buyersSummary.totalMonthlyTms ?? 0);
    const offtakeSummary: OfftakeSummary = {
        activeContractCount: enamiSummary.activeContractCount + buyersSummary.activeContractCount,
        buyers: allBuyers,
        totalMonthlyTms: enamiHasTms || privateHasTms ? Number(combinedMonthlyTms.toFixed(3)) : null,
        earliestExpiryDate: computeEffectiveLegalExpiryDate(
            enamiSummary.earliestExpiryDate,
            buyersSummary.earliestExpiryDate
        ),
    };

    projectPatch.enamiSummary = enamiSummary;
    projectPatch.buyersSummary = buyersSummary;
    projectPatch.offtakeSummary = offtakeSummary;

    // Ejecutar cruces deterministas P8 (cupo ENAMI/COMPRADORES vs SERNAGEOMIN, vigencia arriendo P3 vs ENAMI/contratos)
    const consolidatedProjectForCrossCheck = {
        ...projectData,
        ...projectPatch,
        projectId: input.projectId,
        tenantId: input.tenantId,
        sernageomin: mergedSern,
        effectiveLegalExpiryDate: effectiveLegalExpiryDate ?? projectData.effectiveLegalExpiryDate ?? null,
    };
    const mergedTenuresForCrossCheck = tenures.map((t, idx) =>
        idx === 0 ? { ...t.data, ...tenurePatch } : t.data
    );
    if (mergedTenuresForCrossCheck.length === 0 && Object.keys(tenurePatch).length > 0) {
        mergedTenuresForCrossCheck.push(tenurePatch);
    }

    const offtakeCrossCheckFlags: DynamicCrossCheckFlag[] = [];
    const seenCrossCodes = new Set<string>();
    const appendUniqueCrossFlag = (flag: DynamicCrossCheckFlag) => {
        if (!seenCrossCodes.has(flag.flagCode)) {
            seenCrossCodes.add(flag.flagCode);
            offtakeCrossCheckFlags.push(flag);
        }
    };

    if (enamiSummary.activeContractCount > 0 || buyersSummary.activeContractCount > 0) {
        const evaluatedFlags = evaluateOfftakeCrossCheckFlags({
            project: consolidatedProjectForCrossCheck as any,
            existingTenures: mergedTenuresForCrossCheck as any,
            contractEndDate: offtakeSummary.earliestExpiryDate,
            monthlyVolumeLimitTms: offtakeSummary.totalMonthlyTms,
        });
        for (const fl of evaluatedFlags) {
            appendUniqueCrossFlag(fl);
        }
        // También verificar específicamente si algún contrato/padrón individual supera el vencimiento legal P3/SERNAGEOMIN
        for (const entry of allCandidateCommercialEntries) {
            const singleExpiry = extractDigestExpiryIsoSafe(entry.data);
            const singleTms = extractDigestMonthlyTmsSafe(entry.data);
            if (!singleExpiry && !singleTms) continue;
            const singleFlags = evaluateOfftakeCrossCheckFlags({
                project: consolidatedProjectForCrossCheck as any,
                existingTenures: mergedTenuresForCrossCheck as any,
                contractEndDate: singleExpiry,
                monthlyVolumeLimitTms: singleTms,
                extractedDeadlines: Array.isArray(entry.data.extractedDeadlines)
                    ? entry.data.extractedDeadlines
                    : undefined,
            });
            for (const fl of singleFlags) {
                appendUniqueCrossFlag(fl);
            }
        }
    }

    projectPatch.offtakeCrossCheckFlags = offtakeCrossCheckFlags;

    // ── 10. Resúmenes O(1) (`ownershipSummary`, `instrumentSummary`, `passiveModuleSnapshot`, `crossPillarEvidence`, `findings`, `findingsSummary`, `realEligibility`) ──
    const titleType = (cleanString(mergedTenure.exploitationTitleType) || 'OWNED') as any;
    const isOwn = titleType === 'OWNED';
    const ownershipSummary: ProjectOwnershipSummary = {
        isOwn,
        titleType,
        label: isOwn ? 'Concesión Propia' : String(thirdPartyContractFinal?.customTitleLabel || titleType),
        cdvIssueDate: cleanString(mergedTenure.cdvIssueDate) || null,
        registeredOwnerName: cleanString(mergedTenure.registeredOwnerName) || null,
        rolNacionalMinero: cleanString(mergedTenure.rolNacionalMinero) || null,
    };
    projectPatch.ownershipSummary = ownershipSummary;

    const instCategory = (cleanString(mergedDigest.instrumentCategory) ||
        (cleanString(projectPatch.regulatoryStage || projectData.regulatoryStage) === 'DECLARACION_MINERA'
            ? 'DECLARACION_MINERA'
            : cleanString(projectPatch.regulatoryStage || projectData.regulatoryStage) === 'DESIGN_NO_EXPLOITATION'
            ? 'PROYECTO_DISENO'
            : 'PEC')) as any;
    const instExpMs = instExpiryIso ? Date.parse(`${instExpiryIso}T23:59:59.999Z`) : null;
    const instrumentSummary: ProjectInstrumentSummary = {
        instrumentCategory: instCategory,
        label: cleanString(mergedDigest.originalDocumentTitle) || String(instCategory),
        resolutionNumber: cleanString(mergedSern.resolutionNumber || mergedDigest.resolutionNumber) || null,
        expiryDate: instExpiryIso,
        authorizedMonthlyTpm:
            cleanPositiveNumber(mergedSern.authorizedMonthlyTpm ?? mergedDigest.authorizedMonthlyTpm) ?? null,
        isExpired: instExpMs !== null && Number.isFinite(instExpMs) ? nowMs > instExpMs : false,
    };
    projectPatch.instrumentSummary = instrumentSummary;

    const crossPillarEvidence = {
        rolByPillar,
        communeByPillar,
        surfaceByPillar,
        pertenenciasByPillar,
        ownerByPillar,
    };
    projectPatch.crossPillarEvidence = crossPillarEvidence;

    // Construir `findings` consolidados (offtake + alertas/conflictos evaluados) + `findingsSummary` + `realEligibility`
    const alertEvalForConsolidation = evaluateProjectComplianceAlerts({
        projectId: input.projectId,
        tenantId: input.tenantId,
        projectData: {
            ...projectData,
            ...projectPatch,
            sernageomin: mergedSern,
            instrumentDigest: mergedDigest,
        },
        tenures: mergedTenuresForCrossCheck.map((td, idx) => ({
            id: tenures[idx]?.id || `ten_${input.projectId}_${idx}`,
            data: td,
        })),
        legalDocuments: input.legalDocuments || [],
        pillarExtractions: input.pillarExtractions || [],
        offtakeDigests: input.offtakeDigests || [],
        offtakeCrossCheckFlags,
        nowMs,
    });

    const findingsMap = new Map<string, PillarFinding>();
    for (const flFinding of offtakeFlagsToPillarFindings(offtakeCrossCheckFlags, {
        pillarId: 'P8_GLOBAL',
    })) {
        findingsMap.set(flFinding.findingId, flFinding);
    }
    for (const pe of input.pillarExtractions || []) {
        if (Array.isArray(pe.data?.findings)) {
            for (const f of pe.data.findings as PillarFinding[]) {
                if (f && typeof f === 'object' && f.findingId && !findingsMap.has(f.findingId)) {
                    findingsMap.set(f.findingId, f);
                }
            }
        }
    }
    for (const a of alertEvalForConsolidation.alerts) {
        const pillarId = a.pillarId || 'P8_GLOBAL';
        const field = a.field || a.ruleCode.toLowerCase();
        const findingId = a.findingId || buildDeterministicFindingId(pillarId, a.ruleCode, field, []);
        if (!findingsMap.has(findingId)) {
            findingsMap.set(findingId, {
                findingId,
                kind: a.kind || 'WARNING',
                severity: a.severity,
                ruleCode: a.ruleCode,
                pillarId,
                field,
                sources: a.sourceEntityId ? [{ pillarId, documentId: a.sourceEntityId }] : [],
                sourcePage: null,
                remediationTab: a.remediationTab || 'OVERVIEW',
                blockingOperation: Boolean(a.blockingOperation ?? a.blocking),
                status:
                    a.status === 'CLARIFIED_PENDING_REVIEW'
                        ? 'CLARIFIED_PENDING_REVIEW'
                        : a.status === 'RESOLVED_BY_DOC'
                        ? 'RESOLVED_BY_DOC'
                        : 'OPEN',
                clarificationDocId: a.clarificationDocId ?? null,
                dueDate: a.dueDate ?? null,
                daysRemaining: a.daysRemaining ?? null,
                title: a.title.slice(0, 220),
            });
        }
    }

    const findings = Array.from(findingsMap.values());
    const findingsSummary = alertEvalForConsolidation.findingsSummary;
    const realEligibility = alertEvalForConsolidation.realEligibility;

    projectPatch.findings = findings;
    projectPatch.findingsSummary = findingsSummary;
    projectPatch.realEligibility = realEligibility;
    projectPatch.fieldProvenance = fieldProvenance;
    projectPatch.lastConsolidatedAt = nowIso;
    projectPatch.updatedAt = nowIso;

    const mergedProjectForSnapshot = { ...projectData, ...projectPatch, projectId: input.projectId, tenantId: input.tenantId };
    projectPatch.passiveModuleSnapshot = buildPassiveSnapshot(mergedProjectForSnapshot, nowIso);

    const tenurePatches: ConsolidatedPureOutput['tenurePatches'] = [];
    if (Object.keys(tenurePatch).length > 0) {
        tenurePatch.updatedAt = nowIso;
        if (primaryTenure) {
            tenurePatches.push({
                tenureId: primaryTenure.id,
                patch: tenurePatch,
                isNew: false,
            });
        } else {
            tenurePatches.push({
                tenureId: `ten_${input.projectId}`,
                patch: {
                    projectId: input.projectId,
                    tenantId: input.tenantId,
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    crsDatum: 'SIRGAS-Chile',
                    ...tenurePatch,
                    createdAt: nowIso,
                },
                isNew: true,
            });
        }
    }

    return {
        projectPatch,
        tenurePatches,
        fieldProvenance,
        effectiveLegalExpiryDate,
        effectiveLegalExpirySource,
        locationPrecision,
        hasExactLocation,
        enamiSummary,
        buyersSummary,
        offtakeSummary,
        offtakeCrossCheckFlags,
        findings,
        findingsSummary,
        realEligibility,
        crossPillarEvidence,
    };
}

export class ProjectConsolidationEngine {
    public static readonly consolidateProjectStatePure = consolidateProjectStatePure;

    /**
     * Reconciliador único P8 server-side:
     * Lee todas las colecciones de la faena, aplica la matriz de autoridad estricta,
     * persiste atómicamente en `project_profiles` y `mining_tenures`, y dispara
     * `MiningComplianceAlertsEngine.reconcileProjectAlerts`.
     */
    public static async consolidateProject(
        db: FirebaseFirestore.Firestore | any,
        tenantId: string,
        projectId: string,
        opts: ProjectConsolidationOptions = {}
    ): Promise<ProjectConsolidationResult> {
        const cleanTenantId = String(tenantId || '').trim();
        const cleanProjectId = String(projectId || '').trim();
        if (!cleanTenantId || !cleanProjectId) {
            throw new Error('ProjectConsolidationEngine.consolidateProject requiere tenantId y projectId.');
        }

        const nowMs =
            typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
        const nowIso = new Date(nowMs).toISOString();

        const projectRef = db.collection('project_profiles').doc(cleanProjectId);
        const projectSnap = await projectRef.get();
        if (!projectSnap.exists) {
            throw new Error(`PROJECT_NOT_FOUND: No existe project_profiles/${cleanProjectId}.`);
        }

        const projectData = projectSnap.data() || {};
        const docTenantId = String(projectData.tenantId || projectData.accountId || cleanTenantId).trim();
        if (docTenantId !== cleanTenantId) {
            throw new Error('TENANT_MISMATCH: El proyecto no pertenece al tenant especificado.');
        }

        const [tenuresSnap, legalDocsSnap, pillarExtractionsSnap, offtakeSnap] = await Promise.all([
            projectRef
                .collection('mining_tenures')
                .get()
                .catch(() => ({ docs: [] })),
            projectRef
                .collection('legal_documents')
                .get()
                .catch(() => ({ docs: [] })),
            projectRef
                .collection('pillar_extractions')
                .get()
                .catch(() => ({ docs: [] })),
            projectRef
                .collection('commercial_offtake_digests')
                .get()
                .catch(() => ({ docs: [] })),
        ]);

        const tenures = (tenuresSnap.docs || []).map((d: any) => ({ id: d.id, data: d.data() || {} }));
        const legalDocuments = (legalDocsSnap.docs || []).map((d: any) => ({
            id: d.id,
            data: d.data() || {},
        }));
        const pillarExtractions = (pillarExtractionsSnap.docs || []).map((d: any) => ({
            id: d.id,
            data: d.data() || {},
        }));
        const offtakeDigests = (offtakeSnap.docs || []).map((d: any) => ({
            id: d.id,
            data: d.data() || {},
        }));

        const consolidated = consolidateProjectStatePure({
            tenantId: cleanTenantId,
            projectId: cleanProjectId,
            projectData,
            tenures,
            legalDocuments,
            pillarExtractions,
            offtakeDigests,
            nowMs,
            preserveManualGeoFix: opts.preserveManualGeoFix,
        });

        // Persistencia atómica con `WriteBatch` si está disponible en Firestore SDK (fallback compatible con mock)
        if (typeof db.batch === 'function') {
            const batch = db.batch();
            batch.set(projectRef, consolidated.projectPatch, { merge: true });
            for (const tp of consolidated.tenurePatches) {
                const tenureRef = projectRef.collection('mining_tenures').doc(tp.tenureId);
                batch.set(tenureRef, tp.patch, { merge: true });
            }
            await batch.commit();
        } else {
            await projectRef.set(consolidated.projectPatch, { merge: true });
            for (const tp of consolidated.tenurePatches) {
                const tenureRef = projectRef.collection('mining_tenures').doc(tp.tenureId);
                await tenureRef.set(tp.patch, { merge: true });
            }
        }

        let reconciliation: ReconcileProjectAlertsResult | undefined;
        if (!opts.skipAlertReconciliation) {
            reconciliation = await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                db,
                cleanTenantId,
                cleanProjectId,
                nowMs
            );
        }

        return {
            projectId: cleanProjectId,
            tenantId: cleanTenantId,
            ...consolidated,
            reconciliation,
            consolidatedAtIso: nowIso,
        };
    }
}
