import type { ChileanGeodeticDatum } from '../../geo/wgs84UtmProjection';
import { normalizePillarId } from '../pillars/registry';
import { sanitizeUtmVerticesArray, stripAccentsUpper } from '../pillars/shared';
import type { ConsolidationPillarSource, NormalizedPillarRecord } from './types';

export function cleanString(raw: unknown): string {
    return typeof raw === 'string' ? raw.trim() : '';
}

export function cleanPositiveNumber(raw: unknown): number | null {
    const n = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
}

export function cleanFiniteElevation(raw: unknown): number | null {
    const n = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(n) && n >= -1000 && n <= 12000 ? Math.round(n * 10) / 10 : null;
}

export function cleanTaxIdCompact(raw: unknown): string {
    return String(raw || '')
        .replace(/[\s.-]/g, '')
        .trim()
        .toUpperCase();
}

export function isChileanNaturalPersonRut(raw: unknown): boolean {
    const compact = cleanTaxIdCompact(raw);
    const m = compact.match(/^(\d{7,8})[\dK]$/);
    if (!m) return false;
    const body = Number(m[1]);
    return Number.isFinite(body) && body > 0 && body < 50_000_000;
}

export function isMiningLegalEntityName(raw: unknown): boolean {
    const norm = stripAccentsUpper(raw);
    return /\b(?:SLM|S\s*\.?\s*L\s*\.?\s*M\s*\.?|SOCIEDAD\s+LEGAL\s+MINERA|SPA|S\s*\.?\s*P\s*\.?\s*A\s*\.?|LTDA|LIMITADA|EIRL|S\s*\.?\s*A\s*\.?|SCM|SOCIEDAD\s+CONTRACTUAL\s+MINERA|COMUNIDAD\s+MINERA)\b/.test(
        norm
    );
}

export function normalizeRolValue(raw: unknown): string {
    const s = cleanString(raw).toUpperCase().replace(/\s+/g, '');
    if (!s || s.length < 4) return '';
    return s;
}

const CONCESSION_PREFIX_REGEX =
    /^(?:(?:LA|EL|LAS|LOS)\s+)?(?:CONCESION(?:ES)?(?:\s+MINERA(?:S)?)?|PERTENENCIA(?:S)?(?:\s+MINERA(?:S)?)?|MINA|YACIMIENTO|FAENA|PROYECTO|PEDIMENTO|MANIFESTACION)\s+/i;

export function normalizeConcessionNameForCoalesce(raw: unknown): string {
    let norm = stripAccentsUpper(raw)
        .replace(/[.,;:/\-()[\]"'°º]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!norm) return '';
    for (let i = 0; i < 3; i++) {
        const stripped = norm.replace(CONCESSION_PREFIX_REGEX, '').trim();
        if (stripped === norm) break;
        norm = stripped;
    }
    return norm;
}

function normalizeRolComparableCompact(raw: unknown): string {
    return normalizeRolValue(raw).replace(/[^A-Z0-9]/g, '');
}

/**
 * Coalesce `concessionsCovered[]` fusionando entradas sin ROL con entradas del mismo nombre
 * normalizado (sin tildes ni prefijos `MINA`/`PERTENENCIA`/`CONCESION`) que sí tengan ROL/ha,
 * así como duplicados que compartan el mismo ROL compacto.
 */
export function coalesceConcessionsCovered<T extends Record<string, any>>(items: T[]): T[] {
    if (!Array.isArray(items) || items.length === 0) return [];

    const validItems = items
        .map((item, idx) => ({ item, idx }))
        .filter(({ item }) => {
            if (!item || typeof item !== 'object') return false;
            return Boolean(cleanString(item.concessionName) || normalizeRolValue(item.rolNacionalMinero));
        });

    if (validItems.length === 0) return [];

    // Procesar primero entradas con ROL y superficie para que actúen como ancla al fusionar entradas sin ROL
    const sorted = [...validItems].sort((a, b) => {
        const aHasRol = normalizeRolComparableCompact(a.item.rolNacionalMinero) ? 2 : 0;
        const bHasRol = normalizeRolComparableCompact(b.item.rolNacionalMinero) ? 2 : 0;
        const aHasHa = cleanPositiveNumber(a.item.surfaceHa) !== null ? 1 : 0;
        const bHasHa = cleanPositiveNumber(b.item.surfaceHa) !== null ? 1 : 0;
        const scoreDiff = bHasRol + bHasHa - (aHasRol + aHasHa);
        return scoreDiff !== 0 ? scoreDiff : a.idx - b.idx;
    });

    const merged: Array<{
        record: Record<string, any>;
        normName: string;
        rolCompact: string;
        firstIdx: number;
    }> = [];

    for (const { item, idx } of sorted) {
        const normName = normalizeConcessionNameForCoalesce(item.concessionName);
        const rolFormatted = normalizeRolValue(item.rolNacionalMinero);
        const rolCompact = normalizeRolComparableCompact(rolFormatted);

        const match = merged.find((existing) => {
            if (rolCompact && existing.rolCompact && existing.rolCompact === rolCompact) {
                return true;
            }
            if (normName && existing.normName && existing.normName === normName) {
                if (!rolCompact || !existing.rolCompact || rolCompact === existing.rolCompact) {
                    return true;
                }
            }
            return false;
        });

        if (!match) {
            merged.push({
                record: {
                    ...item,
                    ...(cleanString(item.concessionName)
                        ? { concessionName: cleanString(item.concessionName) }
                        : {}),
                    ...(rolFormatted ? { rolNacionalMinero: rolFormatted } : {}),
                },
                normName,
                rolCompact,
                firstIdx: idx,
            });
            continue;
        }

        const target = match.record;
        if (idx < match.firstIdx) {
            match.firstIdx = idx;
        }
        if (rolFormatted) {
            const currentRol = normalizeRolValue(target.rolNacionalMinero);
            if (!currentRol || (rolFormatted.includes('-') && !currentRol.includes('-'))) {
                target.rolNacionalMinero = rolFormatted;
            }
            if (!match.rolCompact) match.rolCompact = rolCompact;
        }
        if (
            cleanPositiveNumber(target.surfaceHa) === null &&
            cleanPositiveNumber(item.surfaceHa) !== null
        ) {
            target.surfaceHa = cleanPositiveNumber(item.surfaceHa);
        }
        if (!cleanString(target.expiryDate) && cleanString(item.expiryDate)) {
            target.expiryDate = cleanString(item.expiryDate);
        } else if (
            cleanString(target.expiryDate) &&
            cleanString(item.expiryDate) &&
            cleanString(item.expiryDate) < cleanString(target.expiryDate)
        ) {
            target.expiryDate = cleanString(item.expiryDate);
        }
        if (
            (target.sourcePage === undefined || target.sourcePage === null) &&
            typeof item.sourcePage === 'number' &&
            item.sourcePage >= 1
        ) {
            target.sourcePage = item.sourcePage;
        }
        if (!cleanString(target.ownerName) && cleanString(item.ownerName)) {
            target.ownerName = cleanString(item.ownerName);
        }
        if (!cleanString(target.concessionName) && cleanString(item.concessionName)) {
            target.concessionName = cleanString(item.concessionName);
            match.normName = normName;
        }
    }

    return merged
        .sort((a, b) => a.firstIdx - b.firstIdx)
        .map((m) => m.record as T);
}

export function normalizeChileanDatumForProjection(raw: unknown): ChileanGeodeticDatum {
    const up = stripAccentsUpper(raw).replace(/[\s_-]+/g, '');
    if (up.includes('PSAD56') || up.includes('LACANOA') || up.includes('1956')) return 'PSAD56';
    if (up.includes('SAD69') || up.includes('1969')) return 'SAD69';
    if (up.includes('WGS84')) return 'WGS84';
    return 'SIRGAS_CHILE';
}

export function parseZoneFromHint(rawZone: unknown, regionHint?: string | null): number {
    if (typeof rawZone === 'number' && Number.isInteger(rawZone) && rawZone >= 17 && rawZone <= 20) {
        return rawZone;
    }
    const m = String(rawZone || '').match(/\b(17|18|19|20)\b/);
    if (m) return Number(m[1]);
    const norm = stripAccentsUpper(regionHint);
    if (/(NUBLE|BIOBIO|ARAUCANIA|LOS RIOS|LOS LAGOS|AYSEN|MAGALLANES)/.test(norm)) return 18;
    return 19;
}

export function parseTimestampMs(raw: unknown): number {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
        const ms = Date.parse(raw);
        if (Number.isFinite(ms)) return ms;
    }
    return 0;
}

export function inferPillarFromDoc(doc: Record<string, any>): ConsolidationPillarSource | null {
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

export function unwrapExtractedFieldsMap(raw: unknown): Record<string, any> {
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

export function normalizePillarRecords(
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

