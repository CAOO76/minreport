import type {
    CanonicalGeoFix,
    GeoCaptureSource,
    UtmCoordinate,
    UtmHemisphere,
} from '../../contracts/geo.contracts';

/**
 * MINREPORT SOVEREIGN WGS84 <-> UTM PROJECTION & CRYPTO STAMP KERNEL
 * Implementación TypeScript pura e isomórfica (cero dependencias de Node/browser).
 * Expansión de Karney-Krüger n-series (WGS84, error round-trip < 1 mm) + FIPS 180-4 SHA-256.
 */

const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);
const WGS84_E = Math.sqrt(WGS84_E2);
const WGS84_N = WGS84_F / (2 - WGS84_F);

const UTM_K0 = 0.9996;
const UTM_FALSE_EASTING = 500000.0;
const UTM_SOUTH_FALSE_NORTHING = 10000000.0;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const UTM_BANDS = 'CDEFGHJKLMNPQRSTUVWX';

const KRUGER_A =
    (WGS84_A / (1 + WGS84_N)) *
    (1 +
        Math.pow(WGS84_N, 2) / 4 +
        Math.pow(WGS84_N, 4) / 64 +
        Math.pow(WGS84_N, 6) / 256);

const ALPHA = [
    0,
    (1 / 2) * WGS84_N -
        (2 / 3) * Math.pow(WGS84_N, 2) +
        (5 / 16) * Math.pow(WGS84_N, 3) +
        (41 / 180) * Math.pow(WGS84_N, 4),
    (13 / 48) * Math.pow(WGS84_N, 2) -
        (3 / 5) * Math.pow(WGS84_N, 3) +
        (557 / 1440) * Math.pow(WGS84_N, 4),
    (61 / 240) * Math.pow(WGS84_N, 3) - (103 / 140) * Math.pow(WGS84_N, 4),
    (49561 / 161280) * Math.pow(WGS84_N, 4),
] as const;

const BETA = [
    0,
    (1 / 2) * WGS84_N -
        (2 / 3) * Math.pow(WGS84_N, 2) +
        (37 / 96) * Math.pow(WGS84_N, 3) -
        (1 / 360) * Math.pow(WGS84_N, 4),
    (1 / 48) * Math.pow(WGS84_N, 2) +
        (1 / 15) * Math.pow(WGS84_N, 3) -
        (437 / 1440) * Math.pow(WGS84_N, 4),
    (17 / 480) * Math.pow(WGS84_N, 3) - (37 / 840) * Math.pow(WGS84_N, 4),
    (4397 / 161280) * Math.pow(WGS84_N, 4),
] as const;

function normalizeLongitude(lng: number): number {
    if (!Number.isFinite(lng)) {
        throw new RangeError('Longitud geográfica inválida.');
    }
    if (lng === 180) return 180;
    return ((((lng + 180) % 360) + 360) % 360) - 180;
}

export function resolveUtmLatitudeBand(lat: number): string {
    if (!Number.isFinite(lat) || lat < -80 || lat > 84) {
        throw new RangeError(`Latitud fuera de cobertura UTM [-80, 84]: ${lat}`);
    }
    if (lat >= 72) return 'X';
    const idx = Math.floor((lat + 80) / 8);
    return UTM_BANDS[Math.min(Math.max(idx, 0), UTM_BANDS.length - 1)];
}

export function resolveUtmZone(lat: number, lng: number): number {
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
        throw new RangeError(`Latitud inválida: ${lat}`);
    }
    const lon = normalizeLongitude(lng);

    // Excepción Noruega (32V): 56°N..64°N, 3°E..12°E
    if (lat >= 56 && lat < 64 && lon >= 3 && lon < 12) {
        return 32;
    }

    // Excepciones Svalbard (31X/33X/35X/37X): 72°N..84°N
    if (lat >= 72 && lat <= 84) {
        if (lon >= 0 && lon < 9) return 31;
        if (lon >= 9 && lon < 21) return 33;
        if (lon >= 21 && lon < 33) return 35;
        if (lon >= 33 && lon < 42) return 37;
    }

    if (lon === 180) return 60;
    return Math.min(60, Math.max(1, Math.floor((lon + 180) / 6) + 1));
}

export function formatUtmCoordinate(params: {
    zone: number;
    band: string;
    eastingM: number;
    northingM: number;
}): string {
    const zoneStr = String(params.zone).padStart(2, '0');
    const [eInt, eDec] = params.eastingM.toFixed(2).split('.');
    const [nInt, nDec] = params.northingM.toFixed(2).split('.');
    return `${zoneStr}${params.band} ${eInt.padStart(6, '0')}.${eDec} mE ${nInt.padStart(7, '0')}.${nDec} mN`;
}

export function wgs84ToUtm(
    lat: number,
    lng: number,
    forcedZone?: number
): UtmCoordinate {
    if (!Number.isFinite(lat) || lat < -80 || lat > 84) {
        throw new RangeError(`Latitud fuera de rango UTM [-80, 84]: ${lat}`);
    }
    const lon = normalizeLongitude(lng);
    const zone =
        typeof forcedZone === 'number'
            ? Math.min(60, Math.max(1, Math.trunc(forcedZone)))
            : resolveUtmZone(lat, lon);
    const band = resolveUtmLatitudeBand(lat);
    const hemisphere: UtmHemisphere = lat >= 0 ? 'N' : 'S';

    const phi = lat * DEG_TO_RAD;
    const centralMeridianDeg = (zone - 1) * 6 - 180 + 3;
    let deltaLonDeg = lon - centralMeridianDeg;
    if (deltaLonDeg > 180) deltaLonDeg -= 360;
    if (deltaLonDeg < -180) deltaLonDeg += 360;
    const lambda = deltaLonDeg * DEG_TO_RAD;

    const tau = Math.tan(phi);
    const sigma = Math.sinh(
        WGS84_E * Math.atanh((WGS84_E * tau) / Math.sqrt(1 + tau * tau))
    );
    const tauPrime = tau * Math.sqrt(1 + sigma * sigma) - sigma * Math.sqrt(1 + tau * tau);

    const xiPrime = Math.atan2(tauPrime, Math.cos(lambda));
    const etaPrime = Math.asinh(
        Math.sin(lambda) / Math.sqrt(tauPrime * tauPrime + Math.cos(lambda) * Math.cos(lambda))
    );

    let xi = xiPrime;
    let eta = etaPrime;
    for (let j = 1; j <= 4; j++) {
        const twoJXi = 2 * j * xiPrime;
        const twoJEta = 2 * j * etaPrime;
        xi += ALPHA[j] * Math.sin(twoJXi) * Math.cosh(twoJEta);
        eta += ALPHA[j] * Math.cos(twoJXi) * Math.sinh(twoJEta);
    }

    const rawEasting = UTM_FALSE_EASTING + UTM_K0 * KRUGER_A * eta;
    const falseNorthing = hemisphere === 'S' ? UTM_SOUTH_FALSE_NORTHING : 0;
    const rawNorthing = falseNorthing + UTM_K0 * KRUGER_A * xi;

    const eastingM = Number(rawEasting.toFixed(4));
    const northingM = Number(rawNorthing.toFixed(4));
    const epsg = `EPSG:${hemisphere === 'N' ? 32600 + zone : 32700 + zone}`;

    return {
        zone,
        band,
        hemisphere,
        eastingM,
        northingM,
        datum: 'WGS84',
        epsg,
        formatted: formatUtmCoordinate({ zone, band, eastingM, northingM }),
    };
}

export function utmToWgs84(params: {
    zone: number;
    hemisphere: UtmHemisphere;
    eastingM: number;
    northingM: number;
}): { lat: number; lng: number } {
    const { zone, hemisphere, eastingM, northingM } = params;
    if (!Number.isInteger(zone) || zone < 1 || zone > 60) {
        throw new RangeError(`Zona UTM inválida [1..60]: ${zone}`);
    }
    if (!Number.isFinite(eastingM) || !Number.isFinite(northingM)) {
        throw new RangeError('Coordenadas métricas UTM inválidas.');
    }

    const falseNorthing = hemisphere === 'S' ? UTM_SOUTH_FALSE_NORTHING : 0;
    const eta = (eastingM - UTM_FALSE_EASTING) / (UTM_K0 * KRUGER_A);
    const xi = (northingM - falseNorthing) / (UTM_K0 * KRUGER_A);

    let xiPrime = xi;
    let etaPrime = eta;
    for (let j = 1; j <= 4; j++) {
        const twoJXi = 2 * j * xi;
        const twoJEta = 2 * j * eta;
        xiPrime -= BETA[j] * Math.sin(twoJXi) * Math.cosh(twoJEta);
        etaPrime -= BETA[j] * Math.cos(twoJXi) * Math.sinh(twoJEta);
    }

    const sinhEtaPrime = Math.sinh(etaPrime);
    const cosXiPrime = Math.cos(xiPrime);
    const tauPrime =
        Math.sin(xiPrime) / Math.sqrt(sinhEtaPrime * sinhEtaPrime + cosXiPrime * cosXiPrime);

    // Newton-Raphson para recuperar tau = tan(phi) desde tauPrime = tan(chi)
    let tau = tauPrime;
    const oneMinusE2 = 1 - WGS84_E2;
    for (let iter = 0; iter < 6; iter++) {
        const sigma = Math.sinh(
            WGS84_E * Math.atanh((WGS84_E * tau) / Math.sqrt(1 + tau * tau))
        );
        const tauCurrent =
            tau * Math.sqrt(1 + sigma * sigma) - sigma * Math.sqrt(1 + tau * tau);
        const dTau =
            ((tauPrime - tauCurrent) / Math.sqrt(1 + tauCurrent * tauCurrent)) *
            ((1 + oneMinusE2 * tau * tau) / (oneMinusE2 * Math.sqrt(1 + tau * tau)));
        tau += dTau;
        if (Math.abs(dTau) < 1e-15) break;
    }

    const phi = Math.atan(tau);
    const deltaLambda = Math.atan2(sinhEtaPrime, cosXiPrime);
    const centralMeridianDeg = (zone - 1) * 6 - 180 + 3;

    const lat = phi * RAD_TO_DEG;
    const lng = normalizeLongitude(centralMeridianDeg + deltaLambda * RAD_TO_DEG);

    return { lat, lng };
}

export interface BuildCanonicalGeoFixInput {
    lat: number;
    lng: number;
    altitudeM?: number | null;
    accuracyM?: number | null;
    headingDeg?: number | null;
    speedMps?: number | null;
    capturedAt?: string;
    source: GeoCaptureSource;
    forcedZone?: number;
}

export function buildCanonicalGeoFix(input: BuildCanonicalGeoFixInput): CanonicalGeoFix {
    if (!Number.isFinite(input.lat) || input.lat < -80 || input.lat > 84) {
        throw new RangeError(`Latitud fuera de rango geodésico UTM [-80, 84]: ${input.lat}`);
    }
    const lng = normalizeLongitude(input.lng);
    const lat = Number(input.lat.toFixed(8));
    const normalizedLng = Number(lng.toFixed(8));
    const utm = wgs84ToUtm(lat, normalizedLng, input.forcedZone);

    const fix: CanonicalGeoFix = {
        lat,
        lng: normalizedLng,
        altitudeM:
            typeof input.altitudeM === 'number' && Number.isFinite(input.altitudeM)
                ? Math.min(12000, Math.max(-1000, Number(input.altitudeM.toFixed(2))))
                : null,
        accuracyM:
            typeof input.accuracyM === 'number' &&
            Number.isFinite(input.accuracyM) &&
            input.accuracyM >= 0
                ? Math.min(100000, Number(input.accuracyM.toFixed(2)))
                : null,
        capturedAt:
            typeof input.capturedAt === 'string' && input.capturedAt.length >= 10
                ? input.capturedAt
                : new Date().toISOString(),
        source: input.source,
        srid: 'EPSG:4326',
        utm,
    };

    if (
        typeof input.headingDeg === 'number' &&
        Number.isFinite(input.headingDeg) &&
        input.headingDeg >= 0 &&
        input.headingDeg <= 360
    ) {
        fix.headingDeg = Number(input.headingDeg.toFixed(2));
    }

    if (
        typeof input.speedMps === 'number' &&
        Number.isFinite(input.speedMps) &&
        input.speedMps >= 0
    ) {
        fix.speedMps = Number(input.speedMps.toFixed(2));
    }

    return fix;
}

// ── FIPS 180-4 SHA-256 Síncrono en TypeScript Puro ────────────────────────────

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8Bytes(input: string): Uint8Array {
    if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(input);
    }
    const encoded: number[] = [];
    for (let i = 0; i < input.length; i++) {
        let code = input.charCodeAt(i);
        if (code < 0x80) {
            encoded.push(code);
        } else if (code < 0x800) {
            encoded.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
            const next = input.charCodeAt(++i);
            const cp = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
            encoded.push(
                0xf0 | (cp >> 18),
                0x80 | ((cp >> 12) & 0x3f),
                0x80 | ((cp >> 6) & 0x3f),
                0x80 | (cp & 0x3f)
            );
        } else {
            encoded.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
        }
    }
    return new Uint8Array(encoded);
}

function rotr(value: number, bits: number): number {
    return (value >>> bits) | (value << (32 - bits));
}

export function sha256Hex(input: string): string {
    const msg = encodeUtf8Bytes(input);
    const bitLen = msg.length * 8;
    const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLen);
    padded.set(msg);
    padded[msg.length] = 0x80;

    const view = new DataView(padded.buffer);
    const highBits = Math.floor(bitLen / 0x100000000);
    const lowBits = bitLen >>> 0;
    view.setUint32(paddedLen - 8, highBits, false);
    view.setUint32(paddedLen - 4, lowBits, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;

    const w = new Uint32Array(64);

    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }

        let a = h0;
        let b = h1;
        let c = h2;
        let d = h3;
        let e = h4;
        let f = h5;
        let g = h6;
        let h = h7;

        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;

            h = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }

        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
        h5 = (h5 + f) >>> 0;
        h6 = (h6 + g) >>> 0;
        h7 = (h7 + h) >>> 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
        .map((part) => part.toString(16).padStart(8, '0'))
        .join('');
}

export interface DeterministicGeoStampHashInput {
    accountId: string;
    moduleId: string;
    entityType: string;
    entityId: string;
    fix: Pick<CanonicalGeoFix, 'lat' | 'lng' | 'source' | 'capturedAt' | 'utm'>;
    label?: string;
}

export function computeDeterministicGeoStampHash(
    params: DeterministicGeoStampHashInput
): string {
    const canonicalPayload = JSON.stringify({
        v: 1,
        accountId: String(params.accountId || '').trim(),
        moduleId: String(params.moduleId || 'core').trim(),
        entityType: String(params.entityType || '').trim(),
        entityId: String(params.entityId || '').trim(),
        lat: Number(params.fix.lat.toFixed(7)),
        lng: Number(params.fix.lng.toFixed(7)),
        utmFormatted: params.fix.utm.formatted,
        epsg: params.fix.utm.epsg,
        source: params.fix.source,
        capturedAt: String(params.fix.capturedAt || '').trim(),
        label: String(params.label || '').trim(),
    });
    return sha256Hex(canonicalPayload);
}

function escapeXmlStrict(value: string): string {
    return value
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export interface GeoStampVectorSvgOptions {
    label?: string;
    width?: number;
    height?: number;
    scaleLabel?: string;
}

export function buildGeoStampVectorSvg(
    fix: CanonicalGeoFix,
    options: GeoStampVectorSvgOptions = {}
): string {
    const w = Math.max(240, Math.min(800, Math.trunc(options.width ?? 360)));
    const h = Math.max(160, Math.min(600, Math.trunc(options.height ?? 220)));
    const cx = Math.round(w / 2);
    const cy = Math.round(h / 2) - 6;

    const rawLabel = (options.label || 'PUNTO DE CONTROL GEORREFERENCIADO').trim().slice(0, 72);
    const safeLabel = escapeXmlStrict(rawLabel);
    const safeUtm = escapeXmlStrict(fix.utm.formatted);
    const safeWgs = escapeXmlStrict(`${fix.lat.toFixed(6)}, ${fix.lng.toFixed(6)}`);
    const safeEpsg = escapeXmlStrict(`${fix.srid} / ${fix.utm.epsg}`);
    const safeSource = escapeXmlStrict(fix.source);
    const accuracyMeters = typeof fix.accuracyM === 'number' ? fix.accuracyM : 15;
    const ringRadius = Math.max(14, Math.min(48, Math.round(14 + Math.log10(Math.max(1, accuracyMeters)) * 14)));
    const scaleText = escapeXmlStrict(
        options.scaleLabel || (accuracyMeters > 100 ? '500 m' : '100 m')
    );

    const gridLines: string[] = [];
    for (let x = 24; x < w; x += 32) {
        gridLines.push(
            `<line x1="${x}" y1="24" x2="${x}" y2="${h - 42}" stroke="#12151C" stroke-width="1"/>`
        );
    }
    for (let y = 24; y <= h - 42; y += 32) {
        gridLines.push(
            `<line x1="12" y1="${y}" x2="${w - 12}" y2="${y}" stroke="#12151C" stroke-width="1"/>`
        );
    }

    return [
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${safeLabel}">`,
        `<rect x="0" y="0" width="${w}" height="${h}" fill="#07090D" stroke="#12151C" stroke-width="1"/>`,
        ...gridLines,
        `<rect x="12" y="24" width="${w - 24}" height="${h - 66}" fill="none" stroke="#12151C" stroke-width="1"/>`,
        `<text x="12" y="16" fill="#C68346" font-family="Atkinson Hyperlegible Mono, monospace" font-size="9" font-weight="700" letter-spacing="0.06em">${safeLabel}</text>`,
        `<text x="${w - 12}" y="16" text-anchor="end" fill="#8A93A6" font-family="Atkinson Hyperlegible Mono, monospace" font-size="9">${safeEpsg}</text>`,
        `<g transform="translate(${w - 28}, 40)">`,
        `<polygon points="0,-10 5,4 0,1 -5,4" fill="#00AEEF"/>`,
        `<text x="0" y="14" text-anchor="middle" fill="#F3F4F6" font-family="Atkinson Hyperlegible Mono, monospace" font-size="8" font-weight="700">N</text>`,
        `</g>`,
        `<circle cx="${cx}" cy="${cy}" r="${ringRadius}" fill="#00AEEF" fill-opacity="0.10" stroke="#00AEEF" stroke-width="1" stroke-dasharray="3 2"/>`,
        `<line x1="${cx - 18}" y1="${cy}" x2="${cx + 18}" y2="${cy}" stroke="#C68346" stroke-width="1"/>`,
        `<line x1="${cx}" y1="${cy - 18}" x2="${cx}" y2="${cy + 18}" stroke="#C68346" stroke-width="1"/>`,
        `<rect x="${cx - 4}" y="${cy - 4}" width="8" height="8" fill="#C68346" stroke="#07090D" stroke-width="1"/>`,
        `<g transform="translate(20, ${h - 52})">`,
        `<line x1="0" y1="0" x2="54" y2="0" stroke="#00AEEF" stroke-width="2"/>`,
        `<line x1="0" y1="-4" x2="0" y2="4" stroke="#00AEEF" stroke-width="1"/>`,
        `<line x1="54" y1="-4" x2="54" y2="4" stroke="#00AEEF" stroke-width="1"/>`,
        `<text x="27" y="-5" text-anchor="middle" fill="#8A93A6" font-family="Atkinson Hyperlegible Mono, monospace" font-size="8">${scaleText}</text>`,
        `</g>`,
        `<text x="12" y="${h - 24}" fill="#F3F4F6" font-family="Atkinson Hyperlegible Mono, monospace" font-size="9" font-weight="700">UTM ${safeUtm}</text>`,
        `<text x="12" y="${h - 10}" fill="#8A93A6" font-family="Atkinson Hyperlegible Mono, monospace" font-size="8">WGS84 ${safeWgs} · ${safeSource}</text>`,
        `</svg>`,
    ].join('');
}

// ============================================================================
// Conversión Geodésica Oficial 3D ECEF (PSAD56 / SAD69 / SIRGAS-Chile -> WGS84)
// y Parser de Coordenadas UTM Chilenas
// ============================================================================

export type ChileanGeodeticDatum = 'WGS84' | 'SIRGAS_CHILE' | 'PSAD56' | 'SAD69';

interface EllipsoidDatumParams {
    a: number;
    f: number;
    dx: number;
    dy: number;
    dz: number;
}

const CHILEAN_DATUM_PARAMS: Record<ChileanGeodeticDatum, EllipsoidDatumParams> = {
    WGS84: {
        a: WGS84_A,
        f: WGS84_F,
        dx: 0,
        dy: 0,
        dz: 0,
    },
    SIRGAS_CHILE: {
        // GRS80 / SIRGAS-Chile coincide con WGS84 a escala submilimétrica (< 0.1 mm)
        a: 6378137.0,
        f: 1 / 298.257222101,
        dx: 0,
        dy: 0,
        dz: 0,
    },
    PSAD56: {
        // Elipsoide Internacional 1924 (Hayford) + traslación media NIMA/IGM La Canoa Chile -> WGS84
        a: 6378388.0,
        f: 1 / 297.0,
        dx: -288.0,
        dy: 175.0,
        dz: -376.0,
    },
    SAD69: {
        // Elipsoide Sudamericano 1969 (GRS67 modificado) + traslación oficial IBGE/IGM -> WGS84
        a: 6378160.0,
        f: 1 / 298.25,
        dx: -66.87,
        dy: 4.37,
        dz: -38.52,
    },
};

function atanhClamped(x: number): number {
    const clamped = Math.max(-0.999999999999, Math.min(0.999999999999, x));
    return Math.atanh(clamped);
}

function utmToGeodeticOnEllipsoid(
    eastingM: number,
    northingM: number,
    zone: number,
    hemisphere: UtmHemisphere,
    a: number,
    f: number
): { lat: number; lng: number } {
    const e2 = f * (2 - f);
    const e = Math.sqrt(e2);
    const n1 = f / (2 - f);
    const n2 = n1 * n1;
    const n3 = n2 * n1;
    const n4 = n3 * n1;
    const n6 = n3 * n3;

    const krugerA = (a / (1 + n1)) * (1 + n2 / 4 + n4 / 64 + n6 / 256);

    const beta1 = 0.5 * n1 - (2 / 3) * n2 + (37 / 96) * n3 - (1 / 360) * n4;
    const beta2 = (1 / 48) * n2 + (1 / 15) * n3 - (437 / 1440) * n4;
    const beta3 = (17 / 480) * n3 - (37 / 840) * n4;
    const beta4 = (4397 / 161280) * n4;

    const x = eastingM - UTM_FALSE_EASTING;
    const y = northingM - (hemisphere === 'S' ? UTM_SOUTH_FALSE_NORTHING : 0);

    const xi = y / (UTM_K0 * krugerA);
    const eta = x / (UTM_K0 * krugerA);

    const xiPrime =
        xi -
        (beta1 * Math.sin(2 * xi) * Math.cosh(2 * eta) +
            beta2 * Math.sin(4 * xi) * Math.cosh(4 * eta) +
            beta3 * Math.sin(6 * xi) * Math.cosh(6 * eta) +
            beta4 * Math.sin(8 * xi) * Math.cosh(8 * eta));

    const etaPrime =
        eta -
        (beta1 * Math.cos(2 * xi) * Math.sinh(2 * eta) +
            beta2 * Math.cos(4 * xi) * Math.sinh(4 * eta) +
            beta3 * Math.cos(6 * xi) * Math.sinh(6 * eta) +
            beta4 * Math.cos(8 * xi) * Math.sinh(8 * eta));

    const sinhEtaPrime = Math.sinh(etaPrime);
    const sinXiPrime = Math.sin(xiPrime);
    const cosXiPrime = Math.cos(xiPrime);

    const tauPrime = sinXiPrime / Math.hypot(sinhEtaPrime, cosXiPrime);
    const deltaLambda = Math.atan2(sinhEtaPrime, cosXiPrime);

    let tau = tauPrime;
    const oneMinusE2 = 1 - e2;
    for (let i = 0; i < 6; i++) {
        const tauSq = tau * tau;
        const sqrtOnePlusTauSq = Math.sqrt(1 + tauSq);
        const sigma = Math.sinh(e * atanhClamped((e * tau) / sqrtOnePlusTauSq));
        const tauPrimeEst = tau * Math.sqrt(1 + sigma * sigma) - sigma * sqrtOnePlusTauSq;
        const dTauPrimeDTau =
            (oneMinusE2 * sqrtOnePlusTauSq * Math.sqrt(1 + tauPrimeEst * tauPrimeEst)) /
            (1 + oneMinusE2 * tauSq);
        const deltaTau = (tauPrime - tauPrimeEst) / dTauPrimeDTau;
        tau += deltaTau;
        if (Math.abs(deltaTau) < 1e-15) break;
    }

    const lat = Math.atan(tau) * RAD_TO_DEG;
    const centralMeridianDeg = (zone - 1) * 6 - 180 + 3;
    const lng = normalizeLongitude(centralMeridianDeg + deltaLambda * RAD_TO_DEG);
    return { lat, lng };
}

function geodeticToEcef(
    latDeg: number,
    lngDeg: number,
    a: number,
    e2: number
): { x: number; y: number; z: number } {
    const phi = latDeg * DEG_TO_RAD;
    const lambda = lngDeg * DEG_TO_RAD;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    const nu = a / Math.sqrt(1 - e2 * sinPhi * sinPhi);

    return {
        x: nu * cosPhi * Math.cos(lambda),
        y: nu * cosPhi * Math.sin(lambda),
        z: nu * (1 - e2) * sinPhi,
    };
}

function ecefToWgs84Geodetic(x: number, y: number, z: number): { lat: number; lng: number } {
    const p = Math.hypot(x, y);
    const lngRad = Math.atan2(y, x);
    let phi = Math.atan2(z, p * (1 - WGS84_E2));

    for (let i = 0; i < 6; i++) {
        const sinPhi = Math.sin(phi);
        const nu = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinPhi * sinPhi);
        const nextPhi = Math.atan2(z + WGS84_E2 * nu * sinPhi, p);
        if (Math.abs(nextPhi - phi) < 1e-14) {
            phi = nextPhi;
            break;
        }
        phi = nextPhi;
    }

    return {
        lat: phi * RAD_TO_DEG,
        lng: normalizeLongitude(lngRad * RAD_TO_DEG),
    };
}

/**
 * Convierte coordenadas UTM con datum histórico chileno (`PSAD56`, `SAD69`, `SIRGAS_CHILE`, `WGS84`)
 * hacia geodésicas WGS84 (`EPSG:4326`) mediante transformación 3D ECEF sobre el elipsoide origen.
 */
export function utmToWgs84WithDatum(
    eastingM: number,
    northingM: number,
    zone: number,
    hemisphere: 'N' | 'S',
    datum: ChileanGeodeticDatum = 'WGS84'
): { lat: number; lng: number } {
    if (!Number.isInteger(zone) || zone < 1 || zone > 60) {
        throw new RangeError(`Huso UTM inválido (1..60): ${zone}`);
    }
    if (hemisphere !== 'N' && hemisphere !== 'S') {
        throw new RangeError(`Hemisferio UTM inválido: ${String(hemisphere)}`);
    }
    if (!Number.isFinite(eastingM) || !Number.isFinite(northingM)) {
        throw new RangeError('Coordenadas UTM eastingM/northingM deben ser números finitos.');
    }

    if (datum === 'WGS84' || datum === 'SIRGAS_CHILE') {
        return utmToWgs84({ zone, hemisphere, eastingM, northingM });
    }

    const params = CHILEAN_DATUM_PARAMS[datum];
    const srcGeodetic = utmToGeodeticOnEllipsoid(
        eastingM,
        northingM,
        zone,
        hemisphere,
        params.a,
        params.f
    );
    const srcE2 = params.f * (2 - params.f);
    const ecefSrc = geodeticToEcef(srcGeodetic.lat, srcGeodetic.lng, params.a, srcE2);

    return ecefToWgs84Geodetic(
        ecefSrc.x + params.dx,
        ecefSrc.y + params.dy,
        ecefSrc.z + params.dz
    );
}

function parseUtmMetersValue(rawToken: string): number | null {
    const cleaned = rawToken.replace(/\u00a0/g, ' ').replace(/\s+/g, '').trim();
    if (!cleaned || !/^\d+(?:[.,]\d+)*$/.test(cleaned)) return null;

    const hasDot = cleaned.includes('.');
    const hasComma = cleaned.includes(',');

    let normalized: string;
    if (hasDot && hasComma) {
        if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
            normalized = cleaned.replace(/\./g, '').replace(',', '.');
        } else {
            normalized = cleaned.replace(/,/g, '');
        }
    } else if (hasComma) {
        const parts = cleaned.split(',');
        if (parts.length === 2) {
            normalized = `${parts[0]}.${parts[1]}`;
        } else if (parts.slice(1).every((p) => p.length === 3)) {
            normalized = parts.join('');
        } else {
            return null;
        }
    } else if (hasDot) {
        const parts = cleaned.split('.');
        if (parts.length === 2) {
            const [intPart, fracPart] = parts;
            // En UTM chilenas, 1..3 dígitos + '.' + 3 dígitos (ej. 356.789) es separador de miles
            if (intPart.length <= 3 && fracPart.length === 3 && intPart !== '0') {
                normalized = `${intPart}${fracPart}`;
            } else {
                normalized = cleaned;
            }
        } else if (parts.slice(1).every((p) => p.length === 3)) {
            normalized = parts.join('');
        } else {
            return null;
        }
    } else {
        normalized = cleaned;
    }

    const value = Number(normalized);
    return Number.isFinite(value) ? value : null;
}

function inferChileanUtmZoneFromRegion(hintRegion?: string | null): {
    zone: number;
    hemisphere: 'N' | 'S';
} {
    const norm = String(hintRegion || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .trim();

    if (
        norm &&
        /(NUBLE|BIOBIO|BIO[\s-]*BIO|ARAUCANIA|LOS RIOS|LOS LAGOS|AYSEN|AISEN|MAGALLANES|VIII|IX|XIV|XI|XII|XVI|\bX\b)/.test(
            norm
        )
    ) {
        return { zone: 18, hemisphere: 'S' };
    }

    return { zone: 19, hemisphere: 'S' };
}

function resolveHemisphereFromBandOrLabel(token?: string): 'N' | 'S' | null {
    if (!token) return null;
    const upper = token.toUpperCase().trim();
    if (upper === 'S' || upper === 'SUR') return 'S';
    if (upper === 'N' || upper === 'NORTE') return 'N';
    if (/^[C-HJ-M]$/.test(upper)) return 'S';
    if (/^[P-RT-X]$/.test(upper)) return 'N';
    return null;
}

/**
 * Detecta un datum geodésico chileno explícito dentro de un texto libre o devuelve `null` si no aparece.
 */
export function detectChileanDatumFromText(raw?: string | null): ChileanGeodeticDatum | null {
    const text = String(raw || '').trim();
    if (!text) return null;
    if (
        /\bPSAD[\s-]*(?:19)?56\b|\bPROVISIONAL\s+SUDAMERICANO(?:\s+1956)?\b|\bLA\s+CANOA\b|\bEPSG[:\s]*2487[89]\b/i.test(
            text
        )
    ) {
        return 'PSAD56';
    }
    if (/\bSAD[\s-]*(?:19)?69\b|\bEPSG[:\s]*291[89][89]\b/i.test(text)) {
        return 'SAD69';
    }
    if (/\bSIRGAS(?:[\s-]*(?:CHILE|2000))?\b/i.test(text)) {
        return 'SIRGAS_CHILE';
    }
    if (/\bWGS[\s-]*(?:19)?84\b|\bEPSG[:\s]*32[67]\d{2}\b/i.test(text)) {
        return 'WGS84';
    }
    return null;
}

/**
 * Normaliza etiquetas de datum chilenos (`LA CANOA`, `PSAD-56`, `PSAD56`, `SAD-69`, `SIRGAS`, `WGS84`).
 */
export function normalizeChileanDatum(
    raw?: string | null,
    fallback: ChileanGeodeticDatum = 'WGS84'
): ChileanGeodeticDatum {
    return detectChileanDatumFromText(raw) ?? fallback;
}

/**
 * Extrae huso y hemisferio UTM desde un descriptor (`19`, `"19S"`, `"19K"`, `"HUSO 18"`, `"EPSG:24879"`).
 */
export function parseUtmZoneDescriptor(
    raw?: number | string | null,
    hintRegion?: string | null
): { zone: number; hemisphere: 'N' | 'S' } {
    const fallback = inferChileanUtmZoneFromRegion(hintRegion);
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 60) {
        return { zone: raw, hemisphere: fallback.hemisphere };
    }
    const text = String(raw || '').trim();
    if (!text) return fallback;

    const epsgMatch = /\bEPSG[:\s]*(326|327|2487|2918|2919)(\d{1,2})\b/i.exec(text);
    if (epsgMatch) {
        const prefix = epsgMatch[1];
        const suffix = Number(epsgMatch[2]);
        if (prefix === '326' && suffix >= 1 && suffix <= 60) {
            return { zone: suffix, hemisphere: 'N' };
        }
        if (prefix === '327' && suffix >= 1 && suffix <= 60) {
            return { zone: suffix, hemisphere: 'S' };
        }
        if ((prefix === '2487' || prefix === '2918' || prefix === '2919') && (suffix === 8 || suffix === 9)) {
            return { zone: 10 + suffix, hemisphere: 'S' };
        }
    }

    const explicitMatch =
        /\b(?:HUSO|ZONA|ZONE)\s*[:=]?\s*(0?[1-9]|[1-5]\d|60)\s*([C-HJ-NP-X]|SUR|NORTE)?(?![A-Za-z0-9:=])/i.exec(
            text
        );
    if (explicitMatch) {
        return {
            zone: Number(explicitMatch[1]),
            hemisphere: resolveHemisphereFromBandOrLabel(explicitMatch[2]) ?? fallback.hemisphere,
        };
    }

    const compactMatch =
        /(?:^|[\s(;])(?<![.,\d])(0?[1-9]|[1-5]\d|60)\s*([C-HJ-NP-X]|SUR|NORTE)?(?![A-Za-z0-9:=])/i.exec(text);
    if (compactMatch) {
        const parsedZone = Number(compactMatch[1]);
        if (parsedZone >= 1 && parsedZone <= 60) {
            return {
                zone: parsedZone,
                hemisphere: resolveHemisphereFromBandOrLabel(compactMatch[2]) ?? fallback.hemisphere,
            };
        }
    }

    return fallback;
}

function detectExplicitUtmZoneFromText(text: string): {
    zone: number | null;
    hemisphere: 'N' | 'S' | null;
    cleaned: string;
} {
    let epsgZone: number | null = null;
    let epsgHemisphere: 'N' | 'S' | null = null;
    const epsgMatch = /\bEPSG[:\s]*(326|327|2487|2918|2919)(\d{1,2})\b/i.exec(text);
    if (epsgMatch) {
        const prefix = epsgMatch[1];
        const suffix = Number(epsgMatch[2]);
        if (prefix === '326' && suffix >= 1 && suffix <= 60) {
            epsgZone = suffix;
            epsgHemisphere = 'N';
        } else if (prefix === '327' && suffix >= 1 && suffix <= 60) {
            epsgZone = suffix;
            epsgHemisphere = 'S';
        } else if ((prefix === '2487' || prefix === '2918' || prefix === '2919') && (suffix === 8 || suffix === 9)) {
            epsgZone = 10 + suffix;
            epsgHemisphere = 'S';
        }
    }

    let working = text
        .replace(/\bEPSG[:\s]*\d{4,5}\b/gi, ' ')
        .replace(/\bPSAD[\s-]*(?:19)?56\b/gi, ' ')
        .replace(/\bPROVISIONAL\s+SUDAMERICANO(?:\s+1956)?\b/gi, ' ')
        .replace(/\bLA\s+CANOA\b/gi, ' ')
        .replace(/\bSAD[\s-]*(?:19)?69\b/gi, ' ')
        .replace(/\bWGS[\s-]*(?:19)?84\b/gi, ' ')
        .replace(/\bSIRGAS(?:[\s-]*(?:CHILE|2000))?\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    let zone: number | null = null;
    let hemisphere: 'N' | 'S' | null = null;

    const explicitHusoRegex =
        /\b(?:HUSO|ZONA|ZONE)\s*[:=]?\s*(0?[1-9]|[1-5]\d|60)\s*([C-HJ-NP-X]|SUR|NORTE)?(?![A-Za-z0-9:=])/i;
    const explicitHusoMatch = explicitHusoRegex.exec(working);
    if (explicitHusoMatch) {
        zone = Number(explicitHusoMatch[1]);
        hemisphere = resolveHemisphereFromBandOrLabel(explicitHusoMatch[2]);
        working = working.replace(explicitHusoMatch[0], ' ');
    } else {
        const compactZoneRegex =
            /(?:^|[\s(;])(?<![.,\d])(0?[1-9]|[1-5]\d|60)\s*([C-HJ-NP-X]|SUR|NORTE)(?![A-Za-z0-9:=])/i;
        const compactZoneMatch = compactZoneRegex.exec(working);
        if (compactZoneMatch) {
            zone = Number(compactZoneMatch[1]);
            hemisphere = resolveHemisphereFromBandOrLabel(compactZoneMatch[2]);
            working = working.replace(compactZoneMatch[0], ' ');
        }
    }

    return {
        zone: zone ?? epsgZone,
        hemisphere: hemisphere ?? epsgHemisphere,
        cleaned: working.replace(/\s+/g, ' ').trim(),
    };
}

/**
 * Parsea cadenas UTM chilenas tanto en formato prefijo (`"NORTE 7.416.719 ESTE 375.931"`,
 * `"N: 7.383.722 E: 356.789 Huso 19S SAD69"`) como sufijo (`"7.416.719 N - 375.931 E"`,
 * `"7.416.719 mN / 375.931 mE LA CANOA PSAD-56 Huso 19"`), autodetectando huso, hemisferio y datum.
 */
export function parseChileanUtmString(
    raw: string,
    hintRegion?: string | null
): {
    eastingM: number;
    northingM: number;
    zone: number;
    hemisphere: 'N' | 'S';
    datum: ChileanGeodeticDatum;
} | null {
    if (typeof raw !== 'string' || !raw.trim()) return null;

    const text = raw.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

    // 1. Autodetección de Datum y Huso/Banda
    const datum: ChileanGeodeticDatum = detectChileanDatumFromText(text) ?? 'WGS84';
    const zoneDetection = detectExplicitUtmZoneFromText(text);
    const working = zoneDetection.cleaned;

    const fallbackRegion = inferChileanUtmZoneFromRegion(hintRegion);
    const finalZone = zoneDetection.zone ?? fallbackRegion.zone;
    const finalHemisphere = zoneDetection.hemisphere ?? fallbackRegion.hemisphere;

    // 2. Extracción pareada prioritaria (evita ambigüedad entre sufijo N y prefijo N ante "7.416.719 N 375.931 E")
    let eastingM: number | null = null;
    let northingM: number | null = null;

    const pairedPatterns: Array<{ regex: RegExp; northGroup: 1 | 2; eastGroup: 1 | 2 }> = [
        // Sufijo N -> E: "7.416.719 N - 375.931 E", "7.416.719 mN / 375.931 mE", "7.416.719 N 375.931 E"
        {
            regex: /(\d{1,2}\.\d{3}\.\d{3}(?:,\d+)?|\d{7}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:N(?:orte)?)\b\s*(?:[-–—/,;\s]|y)+\s*(\d{3}\.\d{3}(?:,\d+)?|\d{6}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:E(?:ste)?)\b/i,
            northGroup: 1,
            eastGroup: 2,
        },
        // Sufijo E -> N: "375.931 E - 7.416.719 N", "356.789,12 mE 7.383.722,45 mN"
        {
            regex: /(\d{3}\.\d{3}(?:,\d+)?|\d{6}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:E(?:ste)?)\b\s*(?:[-–—/,;\s]|y)+\s*(\d{1,2}\.\d{3}\.\d{3}(?:,\d+)?|\d{7}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:N(?:orte)?)\b/i,
            northGroup: 2,
            eastGroup: 1,
        },
        // Prefijo N -> E: "NORTE 7.416.719 ESTE 375.931", "N: 7.416.719 - E: 375.931"
        {
            regex: /(?:^|[\s,;(/|–—-])(?:NORTE|N)\s*[:=]?\s*(\d{1,2}\.\d{3}\.\d{3}(?:,\d+)?|\d{6,7}(?:[.,]\d+)?)(?:\s*m\.?\s*(?:N(?:orte)?)?)?\s*(?:[-–—/,;\s]|y)+\s*(?:ESTE|E)\s*[:=]?\s*(\d{3}\.\d{3}(?:,\d+)?|\d{6}(?:[.,]\d+)?)(?:\s*m\.?\s*(?:E(?:ste)?)?)?(?![\d.,])/i,
            northGroup: 1,
            eastGroup: 2,
        },
        // Prefijo E -> N: "ESTE 375.931 NORTE 7.416.719", "E: 375.931, N: 7.416.719"
        {
            regex: /(?:^|[\s,;(/|–—-])(?:ESTE|E)\s*[:=]?\s*(\d{3}\.\d{3}(?:,\d+)?|\d{6}(?:[.,]\d+)?)(?:\s*m\.?\s*(?:E(?:ste)?)?)?\s*(?:[-–—/,;\s]|y)+\s*(?:NORTE|N)\s*[:=]?\s*(\d{1,2}\.\d{3}\.\d{3}(?:,\d+)?|\d{6,7}(?:[.,]\d+)?)(?:\s*m\.?\s*(?:N(?:orte)?)?)?(?![\d.,])/i,
            northGroup: 2,
            eastGroup: 1,
        },
    ];

    for (const pair of pairedPatterns) {
        const match = pair.regex.exec(working);
        if (!match) continue;
        const parsedN = parseUtmMetersValue(match[pair.northGroup]);
        const parsedE = parseUtmMetersValue(match[pair.eastGroup]);
        if (
            parsedE !== null &&
            parsedN !== null &&
            parsedE >= 100_000 &&
            parsedE <= 900_000 &&
            parsedN >= 0 &&
            parsedN <= 10_000_000
        ) {
            eastingM = parsedE;
            northingM = parsedN;
            break;
        }
    }

    // 3. Extracción independiente por eje (sufijos antes que prefijos para evitar captura cruzada)
    if (eastingM === null) {
        const eastingPatterns = [
            /(\d[\d.,]*)\s*m\.?\s*E(?:ste)?\b/i,
            /(\d[\d.,]*)\s*E(?:ste)?\b/i,
            /(?:^|[\s,;(/|–—-])(?:ESTE|E)\s*[:=]?\s*(\d[\d.,]*)(?!\s*(?:m\.?\s*)?N(?:orte)?\b)(?![\d.,])/i,
        ];
        for (const pattern of eastingPatterns) {
            const match = pattern.exec(working);
            if (match) {
                const parsed = parseUtmMetersValue(match[1]);
                if (parsed !== null && parsed >= 100_000 && parsed <= 900_000) {
                    eastingM = parsed;
                    break;
                }
            }
        }
    }

    if (northingM === null) {
        const northingPatterns = [
            /(\d[\d.,]*)\s*m\.?\s*N(?:orte)?\b/i,
            /(\d[\d.,]*)\s*N(?:orte)?\b/i,
            /(?:^|[\s,;(/|–—-])(?:NORTE|N)\s*[:=]?\s*(\d[\d.,]*)(?!\s*(?:m\.?\s*)?E(?:ste)?\b)(?![\d.,])/i,
        ];
        for (const pattern of northingPatterns) {
            const match = pattern.exec(working);
            if (match) {
                const parsed = parseUtmMetersValue(match[1]);
                if (parsed !== null && parsed >= 0 && parsed <= 10_000_000 && parsed !== eastingM) {
                    northingM = parsed;
                    break;
                }
            }
        }
    }

    // 4. Fallback sin etiquetas explícitas (solo en cadenas cortas tipo "19S 356789 7383722";
    //    nunca sobre documentos extensos ni comprobantes financieros/tributarios con RUT/Folio/CLP)
    if (
        (eastingM === null || northingM === null) &&
        working.length <= 80 &&
        !/\b(?:RUT|FOLIO|CLP|PAGADO|TRANSACCION|FORMULARIO|COMPROBANTE|CERTIFICADO|BOLETA|FACTURA|MONEDA)\b/i.test(
            working
        )
    ) {
        const numericTokens = working.match(/\d[\d.,]*/g) || [];
        if (numericTokens.length <= 4) {
            const parsedCandidates = numericTokens
                .map(parseUtmMetersValue)
                .filter((v): v is number => v !== null && v >= 100_000 && v <= 10_000_000);

            if (eastingM === null) {
                const eastCand = parsedCandidates.find(
                    (v) => v >= 100_000 && v <= 900_000 && v !== northingM
                );
                if (eastCand !== undefined) eastingM = eastCand;
            }
            if (northingM === null) {
                const northCand = parsedCandidates.find(
                    (v) => v > 900_000 && v <= 10_000_000 && v !== eastingM
                );
                if (northCand !== undefined) northingM = northCand;
            }
        }
    }

    if (
        eastingM === null ||
        northingM === null ||
        eastingM < 100_000 ||
        eastingM > 900_000 ||
        northingM < 0 ||
        northingM > 10_000_000
    ) {
        return null;
    }

    return {
        eastingM,
        northingM,
        zone: finalZone,
        hemisphere: finalHemisphere,
        datum,
    };
}

export type ExtractedUtmCandidateKind = 'BOCA_MINA' | 'VERTEX' | 'CAMPAMENTO' | 'CENTROID' | 'OTHER';

export interface ExtractChileanUtmOptions {
    hintRegion?: string | null;
    defaultZone?: number;
    defaultDatum?: ChileanGeodeticDatum;
}

export interface ExtractedChileanUtmCandidate {
    label?: string;
    kind: ExtractedUtmCandidateKind;
    eastingM: number;
    northingM: number;
    zone: number;
    hemisphere: 'N' | 'S';
    datum: ChileanGeodeticDatum;
    elevationM: number | null;
    lat: number;
    lng: number;
    wgs84UtmFormatted: string;
    rawMatch: string;
}

const CANDIDATE_KIND_PRIORITY: Record<ExtractedUtmCandidateKind, number> = {
    BOCA_MINA: 5,
    VERTEX: 4,
    CAMPAMENTO: 3,
    CENTROID: 2,
    OTHER: 1,
};

function classifyChileanUtmCandidateKind(contextText: string): ExtractedUtmCandidateKind {
    if (/\b(?:boca\s*mina|bocamina|pique|portal|rampa|acceso\s+mina|labor\s+principal)\b/i.test(contextText)) {
        return 'BOCA_MINA';
    }
    if (/\b(?:[lv]\s*-?\s*\d{1,2}|v[eé]rtice\s*\d{0,2}|lindero|hito\s*\d{0,2}|esquina)\b/i.test(contextText)) {
        return 'VERTEX';
    }
    if (/\b(?:campamento|instalaci[oó]n\s+de\s+faena|garita|oficina\s+faena)\b/i.test(contextText)) {
        return 'CAMPAMENTO';
    }
    if (/\b(?:centroide|punto\s+medio|ubicaci[oó]n\s+central)\b/i.test(contextText)) {
        return 'CENTROID';
    }
    return 'OTHER';
}

function extractNearbyElevationMeters(windowText: string): number | null {
    const patterns = [
        /(?:cota|altitud|altura(?:\s+media)?|elevaci[oó]n)\s*[:=]?\s*(\d{1,2}\.\d{3}(?:,\d+)?|\d{3,4}(?:[.,]\d+)?)\s*(?:m\.?\s*s\.?\s*n\.?\s*m\.?|msnm|m\b)/i,
        /(\d{1,2}\.\d{3}(?:,\d+)?|\d{3,4}(?:[.,]\d+)?)\s*(?:m\.?\s*s\.?\s*n\.?\s*m\.?|msnm)\b/i,
    ];
    for (const pattern of patterns) {
        const match = pattern.exec(windowText);
        if (!match) continue;
        const val = parseUtmMetersValue(match[1]);
        if (val !== null && val >= -100 && val <= 6800) {
            return Number(val.toFixed(1));
        }
    }
    return null;
}

/**
 * Extrae TODOS los candidatos UTM chilenos desde texto libre o tablas SERNAGEOMIN/CDV
 * (prefijo `NORTE ... ESTE ...`, sufijo `7.416.719 N - 375.931 E`, `mN / mE`, zona+banda y
 * filas tabulares de vértices `L1..L6`, `Boca Mina`, `Campamento`, etc.), reproyectando cada
 * punto a WGS84 con el datum detectado (`PSAD56`, `SAD69`, `SIRGAS_CHILE`, `WGS84`).
 */
export function extractAllChileanUtmCandidates(
    text: string,
    options?: ExtractChileanUtmOptions
): ExtractedChileanUtmCandidate[] {
    if (typeof text !== 'string' || !text.trim()) return [];

    const normalizedText = text.replace(/\u00a0/g, ' ');
    const docDatum = detectChileanDatumFromText(normalizedText);
    const docZoneDetection = detectExplicitUtmZoneFromText(normalizedText);
    const regionFallback = inferChileanUtmZoneFromRegion(options?.hintRegion);

    const resolveContextGeo = (matchIndex: number, matchLength: number) => {
        const start = Math.max(0, matchIndex - 220);
        const end = Math.min(normalizedText.length, matchIndex + matchLength + 180);
        const localWindow = normalizedText.slice(start, end);
        const localDatum = detectChileanDatumFromText(localWindow);
        const localZone = detectExplicitUtmZoneFromText(localWindow);

        const datum: ChileanGeodeticDatum = localDatum ?? docDatum ?? options?.defaultDatum ?? 'WGS84';
        const zone = localZone.zone ?? docZoneDetection.zone ?? options?.defaultZone ?? regionFallback.zone;
        const hemisphere: 'N' | 'S' =
            localZone.hemisphere ?? docZoneDetection.hemisphere ?? regionFallback.hemisphere;
        const elevationM = extractNearbyElevationMeters(
            normalizedText.slice(Math.max(0, matchIndex - 80), Math.min(normalizedText.length, matchIndex + matchLength + 100))
        );

        return { datum, zone, hemisphere, elevationM, localWindow };
    };

    const dedupMap = new Map<string, ExtractedChileanUtmCandidate>();

    const registerCandidate = (params: {
        eastingM: number;
        northingM: number;
        matchIndex: number;
        matchLength: number;
        rawMatch: string;
        explicitLabel?: string;
        explicitKind?: ExtractedUtmCandidateKind;
        explicitZone?: number | null;
        explicitHemisphere?: 'N' | 'S' | null;
    }) => {
        const { eastingM, northingM } = params;
        if (
            !Number.isFinite(eastingM) ||
            !Number.isFinite(northingM) ||
            eastingM < 100_000 ||
            eastingM > 900_000 ||
            northingM < 1_000_000 ||
            northingM > 10_000_000
        ) {
            return;
        }

        const ctx = resolveContextGeo(params.matchIndex, params.matchLength);
        const zone = params.explicitZone ?? ctx.zone;
        const hemisphere = params.explicitHemisphere ?? ctx.hemisphere;
        const datum = ctx.datum;

        let wgs84: { lat: number; lng: number };
        try {
            wgs84 = utmToWgs84WithDatum(eastingM, northingM, zone, hemisphere, datum);
            if (!Number.isFinite(wgs84.lat) || !Number.isFinite(wgs84.lng) || wgs84.lat < -80 || wgs84.lat > 84) {
                return;
            }
        } catch {
            return;
        }

        const wgs84UtmFormatted = wgs84ToUtm(wgs84.lat, wgs84.lng, zone).formatted;
        const lineContext = normalizedText.slice(
            Math.max(0, params.matchIndex - 80),
            Math.min(normalizedText.length, params.matchIndex + params.matchLength + 40)
        );
        const kind = params.explicitKind ?? classifyChileanUtmCandidateKind(params.explicitLabel || lineContext);
        const label = params.explicitLabel?.replace(/\s+/g, ' ').trim() || undefined;

        const key = `${Math.round(eastingM)}:${Math.round(northingM)}:${zone}:${datum}`;
        const candidate: ExtractedChileanUtmCandidate = {
            ...(label ? { label } : {}),
            kind,
            eastingM,
            northingM,
            zone,
            hemisphere,
            datum,
            elevationM: ctx.elevationM,
            lat: Number(wgs84.lat.toFixed(6)),
            lng: Number(wgs84.lng.toFixed(6)),
            wgs84UtmFormatted,
            rawMatch: params.rawMatch.trim(),
        };

        const existing = dedupMap.get(key);
        if (!existing) {
            dedupMap.set(key, candidate);
            return;
        }

        const preferNew =
            CANDIDATE_KIND_PRIORITY[candidate.kind] > CANDIDATE_KIND_PRIORITY[existing.kind] ||
            (CANDIDATE_KIND_PRIORITY[candidate.kind] === CANDIDATE_KIND_PRIORITY[existing.kind] &&
                Boolean(candidate.label) &&
                !existing.label);

        if (preferNew) {
            dedupMap.set(key, {
                ...candidate,
                elevationM: candidate.elevationM ?? existing.elevationM,
            });
        } else if (existing.elevationM === null && candidate.elevationM !== null) {
            dedupMap.set(key, {
                ...existing,
                elevationM: candidate.elevationM,
            });
        }
    };

    const runPairRegex = (
        regex: RegExp,
        northGroup: number,
        eastGroup: number,
        labelGroup?: number
    ) => {
        let match: RegExpExecArray | null;
        while ((match = regex.exec(normalizedText)) !== null) {
            const parsedN = parseUtmMetersValue(match[northGroup]);
            const parsedE = parseUtmMetersValue(match[eastGroup]);
            if (parsedN === null || parsedE === null) continue;
            const label = labelGroup ? match[labelGroup] : undefined;
            registerCandidate({
                eastingM: parsedE,
                northingM: parsedN,
                matchIndex: match.index,
                matchLength: match[0].length,
                rawMatch: match[0],
                explicitLabel: label,
            });
        }
    };

    // 1. Formato sufijo chileno N -> E (ej. "7.416.719 N - 375.931 E", "7.416.719 mN / 375.931 mE")
    runPairRegex(
        /\b(\d{1,2}\.\d{3}\.\d{3}(?:,\d+)?|\d{7}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:N(?:orte)?)\b\s*(?:[-–—/,;\s]|y)+\s*(\d{3}\.\d{3}(?:,\d+)?|\d{6}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:E(?:ste)?)\b/gi,
        1,
        2
    );

    // 2. Formato sufijo chileno E -> N (ej. "375.931 E - 7.416.719 N", "375.931 mE 7.416.719 mN")
    runPairRegex(
        /\b(\d{3}\.\d{3}(?:,\d+)?|\d{6}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:E(?:ste)?)\b\s*(?:[-–—/,;\s]|y)+\s*(\d{1,2}\.\d{3}\.\d{3}(?:,\d+)?|\d{7}(?:[.,]\d+)?)\s*(?:m\.?\s*)?(?:N(?:orte)?)\b/gi,
        2,
        1
    );

    // 3. Formato prefijo N -> E (ej. "NORTE 7.416.719 ESTE 375.931", "N: 7.416.719 - E: 375.931")
    runPairRegex(
        /\b(?:NORTE|N)\s*[:=]?\s*(\d{1,2}\.\d{3}\.\d{3}(?:,\d+)?|\d{7}(?:[.,]\d+)?)(?:\s*m\.?\s*(?:N(?:orte)?)?)?\s*(?:[-–—/,;\s]|y)+\s*(?:ESTE|E)\s*[:=]?\s*(\d{3}\.\d{3}(?:,\d+)?|\d{6}(?:[.,]\d+)?)(?:\s*m\.?\s*(?:E(?:ste)?)?)?(?![\d.,])/gi,
        1,
        2
    );

    // 4. Formato prefijo E -> N (ej. "ESTE 375.931 NORTE 7.416.719", "E: 375.931 N: 7.416.719")
    runPairRegex(
        /\b(?:ESTE|E)\s*[:=]?\s*(\d{3}\.\d{3}(?:,\d+)?|\d{6}(?:[.,]\d+)?)(?:\s*m\.?\s*(?:E(?:ste)?)?)?\s*(?:[-–—/,;\s]|y)+\s*(?:NORTE|N)\s*[:=]?\s*(\d{1,2}\.\d{3}\.\d{3}(?:,\d+)?|\d{7}(?:[.,]\d+)?)(?:\s*m\.?\s*(?:N(?:orte)?)?)?(?![\d.,])/gi,
        2,
        1
    );

    // 5. Filas tabulares de vértices/instalaciones (ej. "L1 7.417.000 375.500", "Boca Mina 7.416.719 375.930", "V1 375.500 7.417.000")
    const tabularLabel =
        '([LV]\\s*-?\\s*\\d{1,2}|V[eé]rtice\\s*\\d{1,2}|Hito\\s*\\d{1,2}|Boca\\s*Mina|Bocamina|Campamento|Polvor[ií]n|Botadero|Acopio|Chimenea\\s*\\d{1,2}|Pique|Portal|Rampa|Centroide)';
    runPairRegex(
        new RegExp(
            `\\b${tabularLabel}\\b[\\s|:,;\\t-]+([3-8]\\.\\d{3}\\.\\d{3}(?:,\\d+)?|[3-8]\\d{6}(?:[.,]\\d+)?)[\\s|/,;\\t-]+([1-9]\\d{2}\\.\\d{3}(?:,\\d+)?|[1-9]\\d{5}(?:[.,]\\d+)?)(?![\\d.,])`,
            'gi'
        ),
        2,
        3,
        1
    );
    runPairRegex(
        new RegExp(
            `\\b${tabularLabel}\\b[\\s|:,;\\t-]+([1-9]\\d{2}\\.\\d{3}(?:,\\d+)?|[1-9]\\d{5}(?:[.,]\\d+)?)[\\s|/,;\\t-]+([3-8]\\.\\d{3}\\.\\d{3}(?:,\\d+)?|[3-8]\\d{6}(?:[.,]\\d+)?)(?![\\d.,])`,
            'gi'
        ),
        3,
        2,
        1
    );

    // 6. Formato compacto Zona+Banda E N (ej. "19K 375931 7416719")
    const zoneCompactRegex =
        /\b(?:(?:UTM|HUSO|ZONA|ZONE)\s*[:#-]?\s*)?(0?[1-9]|[1-5]\d|60)\s*([C-HJ-NP-X]|S|N)\s+(\d{3}\.\d{3}(?:,\d+)?|\d{6}(?:[.,]\d+)?)(?:\s*m\.?\s*E)?[\s,;/-]+(\d{1,2}\.\d{3}\.\d{3}(?:,\d+)?|\d{7}(?:[.,]\d+)?)(?:\s*m\.?\s*N)?\b/gi;
    let zMatch: RegExpExecArray | null;
    while ((zMatch = zoneCompactRegex.exec(normalizedText)) !== null) {
        const parsedZone = Number(zMatch[1]);
        const parsedHemi = resolveHemisphereFromBandOrLabel(zMatch[2]);
        const parsedE = parseUtmMetersValue(zMatch[3]);
        const parsedN = parseUtmMetersValue(zMatch[4]);
        if (parsedE === null || parsedN === null) continue;
        registerCandidate({
            eastingM: parsedE,
            northingM: parsedN,
            matchIndex: zMatch.index,
            matchLength: zMatch[0].length,
            rawMatch: zMatch[0],
            explicitZone: parsedZone,
            explicitHemisphere: parsedHemi,
        });
    }

    return Array.from(dedupMap.values());
}

export interface UtmPolygonVertexInput {
    eastingM: number;
    northingM: number;
    zone?: number | string;
    hemisphere?: 'N' | 'S';
    datum?: ChileanGeodeticDatum | string;
    elevationM?: number | null;
}

export interface UtmPolygonCentroidResult {
    eastingM: number;
    northingM: number;
    zone: number;
    hemisphere: 'N' | 'S';
    datum: ChileanGeodeticDatum;
    lat: number;
    lng: number;
    wgs84Utm: UtmCoordinate;
    elevationM: number | null;
    vertexCount: number;
    areaM2: number | null;
}

/**
 * Calcula el centroide geométrico de un polígono de vértices UTM (ej. `L1..L6` de una concesión
 * minera chilena) y lo reproyecta correctamente hacia WGS84 respetando el datum origen
 * (`PSAD56` / `SAD69` / `SIRGAS_CHILE` / `WGS84`).
 */
export function computeUtmPolygonCentroid(
    vertices: UtmPolygonVertexInput[],
    defaults?: {
        zone?: number | string;
        hemisphere?: 'N' | 'S';
        datum?: ChileanGeodeticDatum | string;
        hintRegion?: string | null;
    }
): UtmPolygonCentroidResult | null {
    if (!Array.isArray(vertices) || vertices.length === 0) {
        return null;
    }

    const valid = vertices.filter(
        (v) =>
            v &&
            Number.isFinite(v.eastingM) &&
            Number.isFinite(v.northingM) &&
            v.eastingM >= 100_000 &&
            v.eastingM <= 900_000 &&
            v.northingM >= 0 &&
            v.northingM <= 10_000_000
    );

    if (valid.length === 0) {
        return null;
    }

    const firstWithZone = valid.find((v) => v.zone !== undefined && v.zone !== null && String(v.zone).trim() !== '');
    const zoneDesc = parseUtmZoneDescriptor(firstWithZone?.zone ?? defaults?.zone, defaults?.hintRegion);
    const zone = zoneDesc.zone;
    const hemisphere: 'N' | 'S' =
        valid.find((v) => v.hemisphere === 'N' || v.hemisphere === 'S')?.hemisphere ??
        defaults?.hemisphere ??
        zoneDesc.hemisphere;

    const firstWithDatum = valid.find((v) => typeof v.datum === 'string' && v.datum.trim().length > 0);
    const datum: ChileanGeodeticDatum = normalizeChileanDatum(
        firstWithDatum?.datum ?? (typeof defaults?.datum === 'string' ? defaults.datum : undefined),
        'WGS84'
    );

    const meanE = valid.reduce((acc, v) => acc + v.eastingM, 0) / valid.length;
    const meanN = valid.reduce((acc, v) => acc + v.northingM, 0) / valid.length;

    let centroidE = meanE;
    let centroidN = meanN;
    let areaM2: number | null = null;

    if (valid.length >= 3) {
        // Desplazar al origen (x0, y0) para máxima estabilidad numérica en coordenadas UTM de 7 dígitos
        const x0 = valid[0].eastingM;
        const y0 = valid[0].northingM;
        let twiceArea = 0;
        let cxAcc = 0;
        let cyAcc = 0;
        let minE = Infinity;
        let maxE = -Infinity;
        let minN = Infinity;
        let maxN = -Infinity;

        for (let i = 0; i < valid.length; i++) {
            const curr = valid[i];
            const next = valid[(i + 1) % valid.length];
            if (curr.eastingM < minE) minE = curr.eastingM;
            if (curr.eastingM > maxE) maxE = curr.eastingM;
            if (curr.northingM < minN) minN = curr.northingM;
            if (curr.northingM > maxN) maxN = curr.northingM;

            const xi = curr.eastingM - x0;
            const yi = curr.northingM - y0;
            const xj = next.eastingM - x0;
            const yj = next.northingM - y0;
            const cross = xi * yj - xj * yi;
            twiceArea += cross;
            cxAcc += (xi + xj) * cross;
            cyAcc += (yi + yj) * cross;
        }

        const absArea = Math.abs(twiceArea) / 2;
        if (absArea >= 1) {
            areaM2 = Number(absArea.toFixed(2));
            const shoelaceE = x0 + cxAcc / (3 * twiceArea);
            const shoelaceN = y0 + cyAcc / (3 * twiceArea);
            // Verificar que el centroide caiga dentro del bounding box (evita anomalías si los vértices llegan desordenados)
            if (
                Number.isFinite(shoelaceE) &&
                Number.isFinite(shoelaceN) &&
                shoelaceE >= minE - 1 &&
                shoelaceE <= maxE + 1 &&
                shoelaceN >= minN - 1 &&
                shoelaceN <= maxN + 1
            ) {
                centroidE = shoelaceE;
                centroidN = shoelaceN;
            }
        }
    }

    const wgs84 = utmToWgs84WithDatum(centroidE, centroidN, zone, hemisphere, datum);
    const lat = Number(wgs84.lat.toFixed(6));
    const lng = Number(wgs84.lng.toFixed(6));
    const wgs84Utm = wgs84ToUtm(lat, lng, zone);

    const elevations = valid
        .map((v) => v.elevationM)
        .filter((e): e is number => typeof e === 'number' && Number.isFinite(e) && e >= -1000 && e <= 12000);
    const elevationM =
        elevations.length > 0
            ? Number((elevations.reduce((sum, e) => sum + e, 0) / elevations.length).toFixed(1))
            : null;

    return {
        eastingM: Number(centroidE.toFixed(2)),
        northingM: Number(centroidN.toFixed(2)),
        zone,
        hemisphere,
        datum,
        lat,
        lng,
        wgs84Utm,
        elevationM,
        vertexCount: valid.length,
        areaM2,
    };
}
