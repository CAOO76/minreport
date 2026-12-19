import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { SiteGisFeature } from '../../contracts/mining-projects.contracts';
import {
    decodeEncodedPolylineLngLat,
    generateBlastRadiusRing,
} from './gisMeasurementKernel';

/**
 * MINREPORT — PROCESADOR SOBERANO KMZ / KML (ZERO-DEPENDENCY, ANTI-XXE)
 *
 * - Descomprime `.kmz` (ZIP estándar Store/Deflate) o lee `.kml` en RAM usando únicamente `node:zlib`.
 * - Blindaje estricto anti-XXE (`<!DOCTYPE`, `<!ENTITY`, `SYSTEM`, `PUBLIC`, `<script`) y anti-zip-bomb.
 * - Extrae `Placemark` (`Point`, `LineString`, `Polygon`, `MultiGeometry`) a GeoJSON RFC 7946 + `bbox` + `centroid`.
 * - Genera `.kmz` descargable válido (Google Earth Pro / QGIS / GPS terreno) empaquetando pin/polígono de faena,
 *   puntos críticos y rutas codificadas (`Google Encoded Polyline`).
 */

export interface KmzGeoJsonPosition extends Array<number> {
    0: number; // lng
    1: number; // lat
}

export interface KmzGeoJsonGeometry {
    type: 'Point' | 'LineString' | 'Polygon' | 'GeometryCollection';
    coordinates?: any;
    geometries?: KmzGeoJsonGeometry[];
}

export interface KmzGeoJsonFeature {
    type: 'Feature';
    properties: {
        name: string;
        description?: string;
        folder?: string;
    };
    geometry: KmzGeoJsonGeometry;
}

export interface KmzGeoJsonFeatureCollection {
    type: 'FeatureCollection';
    features: KmzGeoJsonFeature[];
}

export interface ParsedKmzGeometryResult {
    geoJson: KmzGeoJsonFeatureCollection;
    featureCount: number;
    bbox: [number, number, number, number] | null; // [minLng, minLat, maxLng, maxLat]
    centroid: { lat: number; lng: number } | null;
    originalBytes: number;
    optimizedGeoJsonBuffer: Buffer;
    optimizedBytes: number;
    savingsPct: number;
    sourceFormat: 'KMZ' | 'KML';
}

export interface GenerateSiteKmzPoiInput {
    id?: string;
    category: string;
    name: string;
    subCategory?: string;
    address?: string;
    phone?: string;
    emergencyNumber?: string;
    lat: number;
    lng: number;
    distanceKm?: number | null;
    durationMin?: number | null;
    heavyVehicleDurationMin?: number | null;
    routePolyline?: string | null;
}

export interface GenerateSiteKmzRouteInput {
    name: string;
    encodedPolyline?: string | null;
    coordinates?: Array<[number, number]>; // [lng, lat]
    distanceKm?: number | null;
    durationMin?: number | null;
}

export interface GenerateSiteKmzInput {
    projectName: string;
    projectId?: string;
    utmFormatted?: string | null;
    elevationM?: number | null;
    coordinates: { lat: number; lng: number };
    kmzGeoJson?: Record<string, any> | null;
    criticalPois?: GenerateSiteKmzPoiInput[];
    activeRoutes?: GenerateSiteKmzRouteInput[];
    gisFeatures?: SiteGisFeature[];
}

const MAX_KMZ_INPUT_BYTES = 25 * 1024 * 1024; // 25 MB máximo entrada
const MAX_KML_UNCOMPRESSED_BYTES = 16 * 1024 * 1024; // 16 MB anti-zip-bomb
const MAX_ZIP_ENTRIES = 128;
const MAX_GEOJSON_FEATURES = 2000;

// ── CRC-32 IEEE 802.3 (compatible con cualquier versión Node LTS) ────────────

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[i] = c >>> 0;
    }
    return table;
})();

function computeCrc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

// ── Lector ZIP ligero puro en TypeScript (Store + Deflate, Central Directory) ─

interface ZipCentralEntry {
    fileName: string;
    compressionMethod: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
}

function isZipBuffer(buf: Buffer): boolean {
    return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function findEndOfCentralDirectory(buf: Buffer): number {
    const minPos = Math.max(0, buf.length - 65557);
    for (let i = buf.length - 22; i >= minPos; i--) {
        if (
            buf[i] === 0x50 &&
            buf[i + 1] === 0x4b &&
            buf[i + 2] === 0x05 &&
            buf[i + 3] === 0x06
        ) {
            return i;
        }
    }
    return -1;
}

function listZipCentralDirectoryEntries(buf: Buffer): ZipCentralEntry[] {
    const eocdOffset = findEndOfCentralDirectory(buf);
    if (eocdOffset < 0) {
        throw new Error('KMZ_INVALID_ZIP: No se encontró registro EOCD en el archivo ZIP/KMZ.');
    }

    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    const cdSize = buf.readUInt32LE(eocdOffset + 12);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);

    if (totalEntries > MAX_ZIP_ENTRIES) {
        throw new Error(`KMZ_ZIP_BOMB_REJECTED: El archivo excede el máximo permitido de ${MAX_ZIP_ENTRIES} entradas.`);
    }
    if (cdOffset + cdSize > buf.length) {
        throw new Error('KMZ_INVALID_ZIP: Directorio central corrupto o truncado.');
    }

    const entries: ZipCentralEntry[] = [];
    let offset = cdOffset;

    for (let idx = 0; idx < totalEntries && offset + 46 <= buf.length; idx++) {
        const sig = buf.readUInt32LE(offset);
        if (sig !== 0x02014b50) break;

        const compressionMethod = buf.readUInt16LE(offset + 10);
        const compressedSize = buf.readUInt32LE(offset + 20);
        const uncompressedSize = buf.readUInt32LE(offset + 24);
        const nameLen = buf.readUInt16LE(offset + 28);
        const extraLen = buf.readUInt16LE(offset + 30);
        const commentLen = buf.readUInt16LE(offset + 32);
        const localHeaderOffset = buf.readUInt32LE(offset + 42);

        const nameStart = offset + 46;
        const nameEnd = nameStart + nameLen;
        if (nameEnd > buf.length) break;

        const fileName = buf.subarray(nameStart, nameEnd).toString('utf8');
        entries.push({
            fileName,
            compressionMethod,
            compressedSize,
            uncompressedSize,
            localHeaderOffset,
        });

        offset = nameEnd + extraLen + commentLen;
    }

    return entries;
}

function readZipEntryBuffer(buf: Buffer, entry: ZipCentralEntry): Buffer {
    if (entry.uncompressedSize > MAX_KML_UNCOMPRESSED_BYTES) {
        throw new Error(
            `KMZ_ZIP_BOMB_REJECTED: Tamaño descomprimido (${entry.uncompressedSize} bytes) supera el límite de seguridad.`
        );
    }
    const lfh = entry.localHeaderOffset;
    if (lfh + 30 > buf.length || buf.readUInt32LE(lfh) !== 0x04034b50) {
        throw new Error('KMZ_INVALID_ZIP: Cabecera local corrupta.');
    }
    const localNameLen = buf.readUInt16LE(lfh + 26);
    const localExtraLen = buf.readUInt16LE(lfh + 28);
    const dataStart = lfh + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.length) {
        throw new Error('KMZ_INVALID_ZIP: Datos comprimidos truncados.');
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let output: Buffer;
    if (entry.compressionMethod === 0) {
        output = Buffer.from(compressedSlice);
    } else if (entry.compressionMethod === 8) {
        output = inflateRawSync(compressedSlice, {
            maxOutputLength: MAX_KML_UNCOMPRESSED_BYTES,
        });
    } else {
        throw new Error(
            `KMZ_UNSUPPORTED_COMPRESSION: Método ZIP ${entry.compressionMethod} no soportado (solo Store/Deflate).`
        );
    }

    if (output.length > MAX_KML_UNCOMPRESSED_BYTES) {
        throw new Error('KMZ_ZIP_BOMB_REJECTED: Contenido KML descomprimido supera el límite máximo.');
    }
    return output;
}

/**
 * Extrae el texto XML `.kml` principal desde un buffer `.kmz` (prioriza `doc.kml` o el primer `.kml`).
 */
export function extractKmlFromKmzBuffer(kmzBuffer: Buffer): string {
    const entries = listZipCentralDirectoryEntries(kmzBuffer);
    const kmlEntries = entries.filter((e) => {
        const lower = e.fileName.toLowerCase();
        return lower.endsWith('.kml') && !lower.includes('..') && !lower.startsWith('__macosx/');
    });
    if (kmlEntries.length === 0) {
        throw new Error('KMZ_NO_KML_FOUND: El archivo .kmz no contiene ningún documento .kml interno.');
    }
    kmlEntries.sort((a, b) => {
        const aIsDoc = a.fileName.toLowerCase() === 'doc.kml' ? 0 : 1;
        const bIsDoc = b.fileName.toLowerCase() === 'doc.kml' ? 0 : 1;
        return aIsDoc - bIsDoc;
    });
    const kmlBuf = readZipEntryBuffer(kmzBuffer, kmlEntries[0]);
    return kmlBuf.toString('utf8');
}

// ── Escritor ZIP ligero puro en TypeScript (para generar `.kmz` descargable) ─

export function buildSingleFileZipBuffer(fileName: string, fileContent: Buffer): Buffer {
    const cleanName = fileName.replace(/[^a-zA-Z0-9._/-]/g, '_') || 'doc.kml';
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const crc = computeCrc32(fileContent);
    const compressed = deflateRawSync(fileContent, { level: 6 });

    const now = new Date();
    const dosTime =
        ((now.getHours() & 0x1f) << 11) |
        ((now.getMinutes() & 0x3f) << 5) |
        ((now.getSeconds() >> 1) & 0x1f);
    const dosDate =
        (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
        (((now.getMonth() + 1) & 0x0f) << 5) |
        (now.getDate() & 0x1f);

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4); // version needed (2.0)
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(8, 8); // Deflate
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(fileContent.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len
    nameBuf.copy(lfh, 30);

    const centralDirOffset = lfh.length + compressed.length;

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0); // signature
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(8, 10); // Deflate
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(fileContent.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk number
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(0, 42); // local header offset
    nameBuf.copy(cdh, 46);

    // End of Central Directory Record (22 bytes)
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // signature
    eocd.writeUInt16LE(0, 4); // disk number
    eocd.writeUInt16LE(0, 6); // cd disk
    eocd.writeUInt16LE(1, 8); // entries on disk
    eocd.writeUInt16LE(1, 10); // total entries
    eocd.writeUInt32LE(cdh.length, 12); // cd size
    eocd.writeUInt32LE(centralDirOffset, 16); // cd offset
    eocd.writeUInt16LE(0, 20); // comment len

    return Buffer.concat([lfh, compressed, cdh, eocd]);
}

// ── Validación Anti-XXE y Parseo KML ➔ GeoJSON ───────────────────────────────

export function assertSafeKmlXml(kmlText: string): void {
    const sample = String(kmlText || '');
    if (!sample.trim()) {
        throw new Error('KML_EMPTY: El archivo KML/KMZ está vacío.');
    }
    if (/<!\s*DOCTYPE\b/i.test(sample)) {
        throw new Error('KML_XXE_BLOCKED: Declaración <!DOCTYPE prohibida por seguridad anti-XXE.');
    }
    if (/<!\s*ENTITY\b/i.test(sample)) {
        throw new Error('KML_XXE_BLOCKED: Declaración <!ENTITY prohibida por seguridad anti-XXE.');
    }
    if (/<\s*script\b/i.test(sample) || /\bjavascript\s*:/i.test(sample)) {
        throw new Error('KML_XSS_BLOCKED: Contenido activo <script>/javascript: prohibido en KML.');
    }
}

function decodeXmlEntities(raw: string): string {
    return raw
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function sanitizePlainText(raw: string, maxLen: number = 240): string {
    const decoded = decodeXmlEntities(raw);
    const noHtml = decoded.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return noHtml.slice(0, maxLen);
}

function escapeXml(raw: string): string {
    return String(raw || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function roundCoord(n: number): number {
    return Math.round(n * 1_000_000) / 1_000_000;
}

function parseKmlCoordinatesList(rawCoords: string): Array<[number, number]> {
    const tokens = String(rawCoords || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    const result: Array<[number, number]> = [];
    for (const token of tokens) {
        const parts = token.split(',');
        if (parts.length < 2) continue;
        const lng = Number(parts[0]);
        const lat = Number(parts[1]);
        if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
        if (lat < -90 || lat > 90 || lng < -180 || lng > 180) continue;
        result.push([roundCoord(lng), roundCoord(lat)]);
    }
    return result;
}

function extractFirstTagInner(xml: string, tagName: string): string | null {
    const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${tagName}>`, 'i');
    const match = xml.match(re);
    return match ? match[1] : null;
}

function extractAllTagInners(xml: string, tagName: string): string[] {
    const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${tagName}>`, 'gi');
    const out: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
        out.push(m[1]);
    }
    return out;
}

function extractGeometriesFromXmlFragment(fragment: string): KmzGeoJsonGeometry[] {
    const geometries: KmzGeoJsonGeometry[] = [];

    // Polygons
    const polygonBlocks = extractAllTagInners(fragment, 'Polygon');
    for (const polyBlock of polygonBlocks) {
        const rings: Array<Array<[number, number]>> = [];
        const outerBlock = extractFirstTagInner(polyBlock, 'outerBoundaryIs');
        if (outerBlock) {
            const outerCoordsRaw = extractFirstTagInner(outerBlock, 'coordinates');
            if (outerCoordsRaw) {
                const ring = parseKmlCoordinatesList(outerCoordsRaw);
                if (ring.length >= 3) {
                    const first = ring[0];
                    const last = ring[ring.length - 1];
                    if (first[0] !== last[0] || first[1] !== last[1]) {
                        ring.push([first[0], first[1]]);
                    }
                    rings.push(ring);
                }
            }
        }
        const innerBlocks = extractAllTagInners(polyBlock, 'innerBoundaryIs');
        for (const inner of innerBlocks) {
            const innerCoordsRaw = extractFirstTagInner(inner, 'coordinates');
            if (!innerCoordsRaw) continue;
            const ring = parseKmlCoordinatesList(innerCoordsRaw);
            if (ring.length >= 3) {
                const first = ring[0];
                const last = ring[ring.length - 1];
                if (first[0] !== last[0] || first[1] !== last[1]) {
                    ring.push([first[0], first[1]]);
                }
                rings.push(ring);
            }
        }
        if (rings.length > 0) {
            geometries.push({ type: 'Polygon', coordinates: rings });
        }
    }

    // LineStrings
    const lineBlocks = extractAllTagInners(fragment, 'LineString');
    for (const lineBlock of lineBlocks) {
        const coordsRaw = extractFirstTagInner(lineBlock, 'coordinates');
        if (!coordsRaw) continue;
        const pts = parseKmlCoordinatesList(coordsRaw);
        if (pts.length >= 2) {
            geometries.push({ type: 'LineString', coordinates: pts });
        }
    }

    // Points
    const pointBlocks = extractAllTagInners(fragment, 'Point');
    for (const pointBlock of pointBlocks) {
        const coordsRaw = extractFirstTagInner(pointBlock, 'coordinates');
        if (!coordsRaw) continue;
        const pts = parseKmlCoordinatesList(coordsRaw);
        if (pts.length >= 1) {
            geometries.push({ type: 'Point', coordinates: pts[0] });
        }
    }

    return geometries;
}

function collectCoordsFromGeometry(
    geom: KmzGeoJsonGeometry,
    sink: Array<[number, number]>
): void {
    if (!geom) return;
    if (geom.type === 'Point' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
        sink.push([Number(geom.coordinates[0]), Number(geom.coordinates[1])]);
    } else if (geom.type === 'LineString' && Array.isArray(geom.coordinates)) {
        for (const pt of geom.coordinates) {
            if (Array.isArray(pt) && pt.length >= 2) {
                sink.push([Number(pt[0]), Number(pt[1])]);
            }
        }
    } else if (geom.type === 'Polygon' && Array.isArray(geom.coordinates)) {
        for (const ring of geom.coordinates) {
            if (!Array.isArray(ring)) continue;
            for (const pt of ring) {
                if (Array.isArray(pt) && pt.length >= 2) {
                    sink.push([Number(pt[0]), Number(pt[1])]);
                }
            }
        }
    } else if (geom.type === 'GeometryCollection' && Array.isArray(geom.geometries)) {
        for (const sub of geom.geometries) {
            collectCoordsFromGeometry(sub, sink);
        }
    }
}

/**
 * Procesa un buffer `.kmz` o `.kml`, valida seguridad anti-XXE/anti-zip-bomb y retorna
 * GeoJSON RFC 7946 + `bbox` + `centroid` + métricas de optimización CAS.
 */
export function parseKmzOrKmlBuffer(rawBuffer: Buffer): ParsedKmzGeometryResult {
    if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
        throw new Error('KMZ_EMPTY_BUFFER: El archivo .kmz/.kml está vacío.');
    }
    if (rawBuffer.length > MAX_KMZ_INPUT_BYTES) {
        throw new Error(
            `KMZ_TOO_LARGE: El archivo supera el tamaño máximo permitido (${Math.round(MAX_KMZ_INPUT_BYTES / (1024 * 1024))} MB).`
        );
    }

    const originalBytes = rawBuffer.length;
    let sourceFormat: 'KMZ' | 'KML' = 'KML';
    let kmlText: string;

    if (isZipBuffer(rawBuffer)) {
        sourceFormat = 'KMZ';
        kmlText = extractKmlFromKmzBuffer(rawBuffer);
    } else {
        kmlText = rawBuffer.toString('utf8');
    }

    assertSafeKmlXml(kmlText);

    // Strip XML comments cleanly before placemark matching
    const cleanXml = kmlText.replace(/<!--[\s\S]*?-->/g, '');
    const placemarkBlocks = extractAllTagInners(cleanXml, 'Placemark');
    const features: KmzGeoJsonFeature[] = [];

    for (let i = 0; i < placemarkBlocks.length && features.length < MAX_GEOJSON_FEATURES; i++) {
        const pm = placemarkBlocks[i];
        const rawName = extractFirstTagInner(pm, 'name');
        const rawDesc = extractFirstTagInner(pm, 'description');
        const name = rawName ? sanitizePlainText(rawName, 160) : `Elemento ${i + 1}`;
        const description = rawDesc ? sanitizePlainText(rawDesc, 400) : undefined;

        const geometries = extractGeometriesFromXmlFragment(pm);
        if (geometries.length === 0) continue;

        if (geometries.length === 1) {
            features.push({
                type: 'Feature',
                properties: {
                    name,
                    ...(description ? { description } : {}),
                },
                geometry: geometries[0],
            });
        } else {
            features.push({
                type: 'Feature',
                properties: {
                    name,
                    ...(description ? { description } : {}),
                },
                geometry: {
                    type: 'GeometryCollection',
                    geometries,
                },
            });
        }
    }

    // Fallback: si el KML no usa <Placemark> pero sí trae <Polygon>/<LineString>/<Point> raíz
    if (features.length === 0) {
        const looseGeoms = extractGeometriesFromXmlFragment(cleanXml);
        for (let i = 0; i < looseGeoms.length && features.length < MAX_GEOJSON_FEATURES; i++) {
            features.push({
                type: 'Feature',
                properties: { name: `Geometría ${i + 1}` },
                geometry: looseGeoms[i],
            });
        }
    }

    const allCoords: Array<[number, number]> = [];
    for (const f of features) {
        collectCoordsFromGeometry(f.geometry, allCoords);
    }

    let bbox: [number, number, number, number] | null = null;
    let centroid: { lat: number; lng: number } | null = null;

    if (allCoords.length > 0) {
        let minLng = Infinity;
        let minLat = Infinity;
        let maxLng = -Infinity;
        let maxLat = -Infinity;
        for (const [lng, lat] of allCoords) {
            if (lng < minLng) minLng = lng;
            if (lng > maxLng) maxLng = lng;
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
        }
        bbox = [roundCoord(minLng), roundCoord(minLat), roundCoord(maxLng), roundCoord(maxLat)];
        centroid = {
            lat: roundCoord((minLat + maxLat) / 2),
            lng: roundCoord((minLng + maxLng) / 2),
        };
    }

    const geoJson: KmzGeoJsonFeatureCollection = {
        type: 'FeatureCollection',
        features,
    };

    const optimizedGeoJsonBuffer = Buffer.from(JSON.stringify(geoJson), 'utf8');
    const optimizedBytes = optimizedGeoJsonBuffer.length;
    const savingsPct =
        originalBytes > 0
            ? Math.max(0, Math.round((1 - optimizedBytes / originalBytes) * 1000) / 10)
            : 0;

    return {
        geoJson,
        featureCount: features.length,
        bbox,
        centroid,
        originalBytes,
        optimizedGeoJsonBuffer,
        optimizedBytes,
        savingsPct,
        sourceFormat,
    };
}

// ── Decodificador de Google Encoded Polyline (Routes API) ────────────────────

export function decodeGooglePolyline(encoded: string): Array<[number, number]> {
    const str = String(encoded || '').trim();
    if (!str) return [];

    const coords: Array<[number, number]> = [];
    let index = 0;
    let lat = 0;
    let lng = 0;

    while (index < str.length) {
        let b = 0;
        let shift = 0;
        let result = 0;
        do {
            if (index >= str.length) return coords;
            b = str.charCodeAt(index++) - 63;
            result |= (b & 0x1f) << shift;
            shift += 5;
        } while (b >= 0x20);
        const dlat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
        lat += dlat;

        shift = 0;
        result = 0;
        do {
            if (index >= str.length) return coords;
            b = str.charCodeAt(index++) - 63;
            result |= (b & 0x1f) << shift;
            shift += 5;
        } while (b >= 0x20);
        const dlng = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
        lng += dlng;

        coords.push([roundCoord(lng * 1e-5), roundCoord(lat * 1e-5)]);
    }

    return coords;
}

// ── Generador de `.kmz` descargable en 1 clic (Google Earth Pro / QGIS / GPS) ─

function geoJsonGeometryToKml(geom: any): string {
    if (!geom || typeof geom !== 'object') return '';
    if (geom.type === 'Point' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
        return `<Point><coordinates>${geom.coordinates[0]},${geom.coordinates[1]},0</coordinates></Point>`;
    }
    if (geom.type === 'LineString' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
        const coordsStr = geom.coordinates
            .map((pt: number[]) => `${pt[0]},${pt[1]},0`)
            .join(' ');
        return `<LineString><tessellate>1</tessellate><coordinates>${coordsStr}</coordinates></LineString>`;
    }
    if (geom.type === 'Polygon' && Array.isArray(geom.coordinates) && geom.coordinates.length > 0) {
        const outer = geom.coordinates[0];
        if (!Array.isArray(outer) || outer.length < 3) return '';
        const outerStr = outer.map((pt: number[]) => `${pt[0]},${pt[1]},0`).join(' ');
        const innerKml = geom.coordinates
            .slice(1)
            .filter((ring: unknown) => Array.isArray(ring) && ring.length >= 3)
            .map((ring: number[][]) => {
                const s = ring.map((pt) => `${pt[0]},${pt[1]},0`).join(' ');
                return `<innerBoundaryIs><LinearRing><coordinates>${s}</coordinates></LinearRing></innerBoundaryIs>`;
            })
            .join('');
        return `<Polygon><tessellate>1</tessellate><outerBoundaryIs><LinearRing><coordinates>${outerStr}</coordinates></LinearRing></outerBoundaryIs>${innerKml}</Polygon>`;
    }
    if (geom.type === 'GeometryCollection' && Array.isArray(geom.geometries)) {
        const parts = geom.geometries.map((g: any) => geoJsonGeometryToKml(g)).filter(Boolean);
        return parts.length > 0 ? `<MultiGeometry>${parts.join('')}</MultiGeometry>` : '';
    }
    return '';
}

/**
 * Genera un archivo `.kmz` estándar válido en memoria (ZIP con `doc.kml` comprimido Deflate)
 * empaquetando el centroide/polígono de la faena, sus puntos críticos y las rutas trazadas.
 */
export function generateSiteKmzBuffer(input: GenerateSiteKmzInput): Buffer {
    const projectName = String(input.projectName || 'Faena MINREPORT').trim();
    const lat = Number(input.coordinates?.lat);
    const lng = Number(input.coordinates?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        throw new Error('KMZ_EXPORT_INVALID_COORDS: Coordenadas de faena inválidas para exportar KMZ.');
    }

    const siteDescParts = [
        `Faena: ${projectName}`,
        `WGS84: ${lat.toFixed(6)}, ${lng.toFixed(6)}`,
        input.utmFormatted ? `UTM: ${input.utmFormatted}` : null,
        typeof input.elevationM === 'number' && Number.isFinite(input.elevationM)
            ? `Cota: ${Math.round(input.elevationM)} m.s.n.m.${input.elevationM >= 3000 ? ' (DS 594 Hipobaria)' : ''}`
            : null,
        'Generado por MINREPORT — Inteligencia Territorial',
    ].filter(Boolean);

    const kmlParts: string[] = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<kml xmlns="http://www.opengis.net/kml/2.2">',
        '<Document>',
        `<name>${escapeXml(projectName)} — MINREPORT</name>`,
        // Estilos industriales MINREPORT (AABBGGRR en KML)
        '<Style id="minreport-site"><IconStyle><color>ff4683c6</color><scale>1.2</scale></IconStyle><LineStyle><color>ff4683c6</color><width>2.5</width></LineStyle><PolyStyle><color>404683c6</color></PolyStyle></Style>',
        '<Style id="minreport-emergency"><IconStyle><color>ff4683c6</color><scale>1.0</scale></IconStyle><LineStyle><color>ff4683c6</color><width>3</width></LineStyle></Style>',
        '<Style id="minreport-logistics"><IconStyle><color>ffefae00</color><scale>1.0</scale></IconStyle><LineStyle><color>ffefae00</color><width>2.5</width></LineStyle></Style>',
        '<Style id="minreport-gis-alert"><IconStyle><color>ff4683c6</color><scale>1.1</scale></IconStyle><LineStyle><color>ff4683c6</color><width>3</width></LineStyle><PolyStyle><color>404683c6</color></PolyStyle></Style>',
        '<Style id="minreport-gis-nominal"><IconStyle><color>ffefae00</color><scale>1.0</scale></IconStyle><LineStyle><color>ffefae00</color><width>2.5</width></LineStyle><PolyStyle><color>40efae00</color></PolyStyle></Style>',
        // 1. Pin principal de la faena
        '<Folder>',
        '<name>Faena Minera</name>',
        '<Placemark>',
        `<name>${escapeXml(projectName)}</name>`,
        `<description>${escapeXml(siteDescParts.join('\n'))}</description>`,
        '<styleUrl>#minreport-site</styleUrl>',
        `<Point><coordinates>${roundCoord(lng)},${roundCoord(lat)},${typeof input.elevationM === 'number' && Number.isFinite(input.elevationM) ? Math.round(input.elevationM) : 0}</coordinates></Point>`,
        '</Placemark>',
    ];

    // 2. Geometría oficial cargada (.kmz/.kml previo en GeoJSON)
    const geoFeatures = Array.isArray(input.kmzGeoJson?.features) ? input.kmzGeoJson!.features : [];
    for (let i = 0; i < geoFeatures.length; i++) {
        const feat = geoFeatures[i];
        const geomKml = geoJsonGeometryToKml(feat?.geometry);
        if (!geomKml) continue;
        const featName = String(feat?.properties?.name || `Polígono ${i + 1}`);
        const featDesc = feat?.properties?.description ? String(feat.properties.description) : '';
        kmlParts.push(
            '<Placemark>',
            `<name>${escapeXml(featName)}</name>`,
            ...(featDesc ? [`<description>${escapeXml(featDesc)}</description>`] : []),
            '<styleUrl>#minreport-site</styleUrl>',
            geomKml,
            '</Placemark>'
        );
    }
    kmlParts.push('</Folder>');

    // 3. Puntos Críticos (Emergencia + Logística)
    const pois = Array.isArray(input.criticalPois) ? input.criticalPois : [];
    if (pois.length > 0) {
        kmlParts.push('<Folder>', '<name>Puntos Críticos</name>');
        for (const poi of pois) {
            if (!Number.isFinite(poi.lat) || !Number.isFinite(poi.lng)) continue;
            const isEmergency =
                poi.category === 'HEALTH_URGENCY' ||
                poi.category === 'FIRE_RESCUE' ||
                poi.category === 'POLICE' ||
                poi.category === 'SERNAGEOMIN';
            const poiDesc = [
                `Categoría: ${poi.category}`,
                poi.subCategory ? `Tipo: ${poi.subCategory}` : null,
                poi.address ? `Dirección: ${poi.address}` : null,
                poi.phone ? `Teléfono: ${poi.phone}` : null,
                poi.emergencyNumber ? `Emergencia: ${poi.emergencyNumber}` : null,
                typeof poi.distanceKm === 'number' ? `Distancia: ${poi.distanceKm.toFixed(1)} km` : null,
                typeof poi.durationMin === 'number' ? `Tiempo estimado: ${Math.round(poi.durationMin)} min` : null,
                typeof poi.heavyVehicleDurationMin === 'number'
                    ? `Vehículo pesado: ${Math.round(poi.heavyVehicleDurationMin)} min`
                    : null,
            ].filter(Boolean);
            kmlParts.push(
                '<Placemark>',
                `<name>${escapeXml(poi.name)}</name>`,
                `<description>${escapeXml(poiDesc.join('\n'))}</description>`,
                `<styleUrl>${isEmergency ? '#minreport-emergency' : '#minreport-logistics'}</styleUrl>`,
                `<Point><coordinates>${roundCoord(poi.lng)},${roundCoord(poi.lat)},0</coordinates></Point>`,
                '</Placemark>'
            );
        }
        kmlParts.push('</Folder>');
    }

    // 4. Rutas trazadas (activeRoutes + routePolyline de POIs)
    const routeItems: Array<{ name: string; coords: Array<[number, number]>; desc: string; isEmergency: boolean }> = [];
    if (Array.isArray(input.activeRoutes)) {
        for (const r of input.activeRoutes) {
            const coords =
                Array.isArray(r.coordinates) && r.coordinates.length >= 2
                    ? r.coordinates
                    : r.encodedPolyline
                    ? decodeGooglePolyline(r.encodedPolyline)
                    : [];
            if (coords.length >= 2) {
                const d = [
                    typeof r.distanceKm === 'number' ? `${r.distanceKm.toFixed(1)} km` : null,
                    typeof r.durationMin === 'number' ? `${Math.round(r.durationMin)} min` : null,
                ]
                    .filter(Boolean)
                    .join(' · ');
                routeItems.push({ name: r.name, coords, desc: d, isEmergency: false });
            }
        }
    }
    for (const poi of pois) {
        if (!poi.routePolyline) continue;
        const coords = decodeGooglePolyline(poi.routePolyline);
        if (coords.length < 2) continue;
        const isEmergency =
            poi.category === 'HEALTH_URGENCY' ||
            poi.category === 'FIRE_RESCUE' ||
            poi.category === 'POLICE' ||
            poi.category === 'SERNAGEOMIN';
        const d = [
            typeof poi.distanceKm === 'number' ? `${poi.distanceKm.toFixed(1)} km` : null,
            typeof poi.durationMin === 'number' ? `${Math.round(poi.durationMin)} min` : null,
        ]
            .filter(Boolean)
            .join(' · ');
        routeItems.push({
            name: `Ruta ➔ ${poi.name}`,
            coords,
            desc: d,
            isEmergency,
        });
    }

    if (routeItems.length > 0) {
        kmlParts.push('<Folder>', '<name>Rutas de Acceso y Emergencia</name>');
        for (const route of routeItems) {
            const coordsStr = route.coords.map((pt) => `${pt[0]},${pt[1]},0`).join(' ');
            kmlParts.push(
                '<Placemark>',
                `<name>${escapeXml(route.name)}</name>`,
                ...(route.desc ? [`<description>${escapeXml(route.desc)}</description>`] : []),
                `<styleUrl>${route.isEmergency ? '#minreport-emergency' : '#minreport-logistics'}</styleUrl>`,
                `<LineString><tessellate>1</tessellate><coordinates>${coordsStr}</coordinates></LineString>`,
                '</Placemark>'
            );
        }
        kmlParts.push('</Folder>');
    }

    // 5. Capas Operacionales de Faena (`gis_features`)
    const gisFeatures = Array.isArray(input.gisFeatures) ? input.gisFeatures : [];
    if (gisFeatures.length > 0) {
        kmlParts.push('<Folder>', '<name>Capas Operacionales de Faena</name>');
        for (const feat of gisFeatures) {
            if (!feat || !Array.isArray(feat.vertices) || feat.vertices.length === 0) continue;
            const isAlertStyle =
                feat.kind === 'BLAST_RADIUS' ||
                feat.category === 'POLVORIN' ||
                feat.category === 'ZONA_SEGURIDAD' ||
                Boolean(feat.gradeAlert) ||
                Boolean(feat.rampCriticalAlert) ||
                Boolean(feat.slopeAlert);
            const styleUrl = isAlertStyle ? '#minreport-gis-alert' : '#minreport-gis-nominal';

            let geomXml = '';
            if (feat.kind === 'WAYPOINT') {
                const v = feat.vertices[0];
                if (Number.isFinite(v.lat) && Number.isFinite(v.lng)) {
                    const alt = typeof v.altM === 'number' && Number.isFinite(v.altM) ? v.altM : 0;
                    geomXml = `<Point><coordinates>${roundCoord(v.lng)},${roundCoord(v.lat)},${Math.round(alt)}</coordinates></Point>`;
                }
            } else if (feat.kind === 'FREE_TRACK' || feat.kind === 'ROAD_ROUTE') {
                const decoded =
                    feat.kind === 'ROAD_ROUTE' && feat.encodedPolyline
                        ? decodeEncodedPolylineLngLat(feat.encodedPolyline)
                        : [];
                const lineCoords: Array<[number, number, number]> =
                    decoded.length >= 2
                        ? decoded.map((pt) => [roundCoord(pt[0]), roundCoord(pt[1]), 0])
                        : feat.vertices
                              .filter((v) => Number.isFinite(v.lat) && Number.isFinite(v.lng))
                              .map((v) => [
                                  roundCoord(v.lng),
                                  roundCoord(v.lat),
                                  typeof v.altM === 'number' && Number.isFinite(v.altM)
                                      ? Math.round(v.altM)
                                      : 0,
                              ]);
                if (lineCoords.length >= 2) {
                    const coordsStr = lineCoords.map((c) => `${c[0]},${c[1]},${c[2]}`).join(' ');
                    geomXml = `<LineString><tessellate>1</tessellate><coordinates>${coordsStr}</coordinates></LineString>`;
                }
            } else if (feat.kind === 'POLYGON') {
                const ring = feat.vertices
                    .filter((v) => Number.isFinite(v.lat) && Number.isFinite(v.lng))
                    .map((v) => [
                        roundCoord(v.lng),
                        roundCoord(v.lat),
                        typeof v.altM === 'number' && Number.isFinite(v.altM) ? Math.round(v.altM) : 0,
                    ] as [number, number, number]);
                if (ring.length >= 3) {
                    const first = ring[0];
                    const last = ring[ring.length - 1];
                    if (first[0] !== last[0] || first[1] !== last[1]) {
                        ring.push([first[0], first[1], first[2]]);
                    }
                    const coordsStr = ring.map((c) => `${c[0]},${c[1]},${c[2]}`).join(' ');
                    geomXml = `<Polygon><tessellate>1</tessellate><outerBoundaryIs><LinearRing><coordinates>${coordsStr}</coordinates></LinearRing></outerBoundaryIs></Polygon>`;
                }
            } else if (feat.kind === 'BLAST_RADIUS') {
                const center = feat.vertices[0];
                const radiusM =
                    typeof feat.radiusM === 'number' && Number.isFinite(feat.radiusM) && feat.radiusM > 0
                        ? feat.radiusM
                        : 0;
                if (Number.isFinite(center.lat) && Number.isFinite(center.lng) && radiusM > 0) {
                    const generated = generateBlastRadiusRing(
                        { lat: center.lat, lng: center.lng },
                        radiusM,
                        64
                    );
                    if (generated.ring.length >= 4) {
                        const coordsStr = generated.ring
                            .map((pt) => `${roundCoord(pt.lng)},${roundCoord(pt.lat)},0`)
                            .join(' ');
                        geomXml = `<Polygon><tessellate>1</tessellate><outerBoundaryIs><LinearRing><coordinates>${coordsStr}</coordinates></LinearRing></outerBoundaryIs></Polygon>`;
                    }
                }
            }

            if (!geomXml) continue;

            const descParts = [
                `Tipo: ${feat.kind}`,
                feat.category ? `Categoría: ${feat.category}` : null,
                typeof feat.radiusM === 'number' ? `Radio: ${Math.round(feat.radiusM)} m` : null,
                typeof feat.metrics?.distanceM === 'number'
                    ? `Distancia: ${feat.metrics.distanceM >= 1000 ? `${(feat.metrics.distanceM / 1000).toFixed(2)} km` : `${feat.metrics.distanceM.toFixed(1)} m`}`
                    : null,
                typeof feat.metrics?.areaHa === 'number'
                    ? `Área: ${feat.metrics.areaHa.toFixed(2)} ha`
                    : null,
                typeof feat.metrics?.perimeterM === 'number'
                    ? `Perímetro: ${feat.metrics.perimeterM.toFixed(1)} m`
                    : null,
                typeof feat.metrics?.maxGradePct === 'number'
                    ? `Pendiente máx.: ${feat.metrics.maxGradePct.toFixed(1)}%`
                    : null,
                feat.notes ? `Notas: ${feat.notes}` : null,
            ].filter(Boolean);

            kmlParts.push(
                '<Placemark>',
                `<name>${escapeXml(feat.name)}</name>`,
                `<description>${escapeXml(descParts.join('\n'))}</description>`,
                `<styleUrl>${styleUrl}</styleUrl>`,
                geomXml,
                '</Placemark>'
            );
        }
        kmlParts.push('</Folder>');
    }

    kmlParts.push('</Document>', '</kml>');
    const kmlBuffer = Buffer.from(kmlParts.join('\n'), 'utf8');
    return buildSingleFileZipBuffer('doc.kml', kmlBuffer);
}
