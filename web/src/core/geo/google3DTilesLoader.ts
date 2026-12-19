import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { coreAuthFetch } from '../network/coreAuthFetch';

/**
 * MINREPORT GOOGLE PHOTOREALISTIC 3D TILES LOADER & WGS84/ECEF/ENU KERNEL
 * - Cero dependencias npm externas (usa `three` ya instalado).
 * - Cero API Keys ni scripts externos en cliente: todas las peticiones pasan por
 *   `/api/geo/3dtiles/status`, `/api/geo/3dtiles/root.json` y `/api/geo/3dtiles/tile?uri=...`
 *   vía `coreAuthFetch`.
 * - Aritmética Float64 en conversión WGS84 <-> ECEF <-> ENU local para eliminar jitter Float32.
 * - Fallback automático a terreno topográfico 3D soberano (`[3D TILES: MODO SOBERANO LOCAL]`)
 *   cuando no hay conexión o cuando el backend responde `configured: false` / `503`.
 */

const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export interface GeodeticPoint {
    lat: number;
    lng: number;
    altM: number;
}

export interface EcefPoint {
    x: number;
    y: number;
    z: number;
}

export interface EnuPoint {
    east: number;
    north: number;
    up: number;
}

export interface EnuFrame {
    originLat: number;
    originLng: number;
    originAltM: number;
    originEcef: EcefPoint;
    sinLat: number;
    cosLat: number;
    sinLon: number;
    cosLon: number;
}

export interface GeoCoord2D {
    lat: number;
    lng: number;
    altM?: number;
}

export interface ExtractedGeoJsonPrimitives {
    polygons: GeoCoord2D[][];
    lines: GeoCoord2D[][];
    points: Array<GeoCoord2D & { label?: string }>;
}

export type Tiles3DRuntimeMode = 'IDLE' | 'LOADING' | 'GOOGLE_3D_TILES' | 'SOVEREIGN_LOCAL';

export const GOOGLE_3DTILES_MAX_TRAVERSAL_DEPTH = 28;
const SUB_TILESET_CACHE_MAX = 200;
const REFINE_COOLDOWN_MS = 500;
const DEFAULT_MAX_NEW_FETCHES_PER_PASS = 12;

export interface Tiles3DStatusSnapshot {
    mode: Tiles3DRuntimeMode;
    activeTileCount: number;
    copyrights: string[];
    statusTag: string;
    terrainCalibrated?: boolean;
}

interface TilesetBoundingVolume {
    box?: number[];
    sphere?: number[];
    region?: number[];
}

interface TilesetNode {
    boundingVolume?: TilesetBoundingVolume;
    geometricError?: number;
    refine?: 'ADD' | 'REPLACE';
    transform?: number[];
    content?: {
        uri?: string;
        url?: string;
    };
    contents?: Array<{
        uri?: string;
        url?: string;
    }>;
    children?: TilesetNode[];
}

interface TilesetDocument {
    asset?: {
        version?: string;
        gltfUpAxis?: 'X' | 'Y' | 'Z';
        copyright?: string;
    };
    geometricError?: number;
    root?: TilesetNode;
}

// ── 1. Geodesia Float64: WGS84 <-> ECEF <-> ENU <-> Three.js ─────────────────

export function geodeticToEcef(latDeg: number, lngDeg: number, altM: number = 0): EcefPoint {
    const phi = latDeg * DEG_TO_RAD;
    const lam = lngDeg * DEG_TO_RAD;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    const sinLam = Math.sin(lam);
    const cosLam = Math.cos(lam);
    const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinPhi * sinPhi);

    return {
        x: (N + altM) * cosPhi * cosLam,
        y: (N + altM) * cosPhi * sinLam,
        z: (N * (1 - WGS84_E2) + altM) * sinPhi,
    };
}

export function ecefToGeodetic(x: number, y: number, z: number): GeodeticPoint {
    const p = Math.hypot(x, y);
    const lon = Math.atan2(y, x);
    if (p < 1e-9) {
        const lat = z >= 0 ? Math.PI / 2 : -Math.PI / 2;
        const b = WGS84_A * (1 - WGS84_F);
        return { lat: lat * RAD_TO_DEG, lng: 0, altM: Math.abs(z) - b };
    }

    let phi = Math.atan2(z, p * (1 - WGS84_E2));
    let N = WGS84_A;
    for (let i = 0; i < 6; i++) {
        const sinPhi = Math.sin(phi);
        N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinPhi * sinPhi);
        const nextPhi = Math.atan2(z + WGS84_E2 * N * sinPhi, p);
        if (Math.abs(nextPhi - phi) < 1e-13) {
            phi = nextPhi;
            break;
        }
        phi = nextPhi;
    }

    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinPhi * sinPhi);
    const altM =
        Math.abs(cosPhi) > 1e-6 ? p / cosPhi - N : z / sinPhi - N * (1 - WGS84_E2);

    return {
        lat: phi * RAD_TO_DEG,
        lng: lon * RAD_TO_DEG,
        altM,
    };
}

export function createEnuFrame(
    originLat: number,
    originLng: number,
    originAltM: number = 0
): EnuFrame {
    const phi = originLat * DEG_TO_RAD;
    const lam = originLng * DEG_TO_RAD;
    return {
        originLat,
        originLng,
        originAltM,
        originEcef: geodeticToEcef(originLat, originLng, originAltM),
        sinLat: Math.sin(phi),
        cosLat: Math.cos(phi),
        sinLon: Math.sin(lam),
        cosLon: Math.cos(lam),
    };
}

export function ecefToEnu(point: EcefPoint, frame: EnuFrame): EnuPoint {
    const dx = point.x - frame.originEcef.x;
    const dy = point.y - frame.originEcef.y;
    const dz = point.z - frame.originEcef.z;

    const east = -frame.sinLon * dx + frame.cosLon * dy;
    const north =
        -frame.sinLat * frame.cosLon * dx -
        frame.sinLat * frame.sinLon * dy +
        frame.cosLat * dz;
    const up =
        frame.cosLat * frame.cosLon * dx +
        frame.cosLat * frame.sinLon * dy +
        frame.sinLat * dz;

    return { east, north, up };
}

export function enuToEcef(enu: EnuPoint, frame: EnuFrame): EcefPoint {
    const dx =
        -frame.sinLon * enu.east -
        frame.sinLat * frame.cosLon * enu.north +
        frame.cosLat * frame.cosLon * enu.up;
    const dy =
        frame.cosLon * enu.east -
        frame.sinLat * frame.sinLon * enu.north +
        frame.cosLat * frame.sinLon * enu.up;
    const dz = frame.cosLat * enu.north + frame.sinLat * enu.up;

    return {
        x: frame.originEcef.x + dx,
        y: frame.originEcef.y + dy,
        z: frame.originEcef.z + dz,
    };
}

export function geodeticToEnu(
    latDeg: number,
    lngDeg: number,
    altM: number,
    frame: EnuFrame
): EnuPoint {
    return ecefToEnu(geodeticToEcef(latDeg, lngDeg, altM), frame);
}

/**
 * Convierte ENU (East, North, Up) al espacio Three.js mano derecha (X=East, Y=Up, Z=-North).
 */
export function enuToThree(enu: EnuPoint): THREE.Vector3 {
    return new THREE.Vector3(enu.east, enu.up, -enu.north);
}

export function threeToEnu(vec: THREE.Vector3): EnuPoint {
    return { east: vec.x, north: -vec.z, up: vec.y };
}

export function geodeticToThree(
    latDeg: number,
    lngDeg: number,
    altM: number,
    frame: EnuFrame
): THREE.Vector3 {
    return enuToThree(geodeticToEnu(latDeg, lngDeg, altM, frame));
}

// ── 2. Aritmética Matricial Float64 (Column-Major 4x4) ───────────────────────

function identityMat4F64(): number[] {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function multiplyMat4F64(a: number[], b: number[]): number[] {
    const out = new Array<number>(16).fill(0);
    for (let col = 0; col < 4; col++) {
        for (let row = 0; row < 4; row++) {
            out[col * 4 + row] =
                a[0 * 4 + row] * b[col * 4 + 0] +
                a[1 * 4 + row] * b[col * 4 + 1] +
                a[2 * 4 + row] * b[col * 4 + 2] +
                a[3 * 4 + row] * b[col * 4 + 3];
        }
    }
    return out;
}

function transformPointMat4F64(m: number[], x: number, y: number, z: number): EcefPoint {
    return {
        x: m[0] * x + m[4] * y + m[8] * z + m[12],
        y: m[1] * x + m[5] * y + m[9] * z + m[13],
        z: m[2] * x + m[6] * y + m[10] * z + m[14],
    };
}

function transformVectorMat4F64(m: number[], x: number, y: number, z: number): EcefPoint {
    return {
        x: m[0] * x + m[4] * y + m[8] * z,
        y: m[1] * x + m[5] * y + m[9] * z,
        z: m[2] * x + m[6] * y + m[10] * z,
    };
}

function upAxisRotationToZUpF64(axis: 'X' | 'Y' | 'Z'): number[] {
    if (axis === 'Z') return identityMat4F64();
    if (axis === 'X') {
        // Rotación -90° en Y: (x, y, z) -> (z, y, -x) => +X pasa a +Z (o +90°: x->-z)
        return [0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 0, 1];
    }
    // Estándar 3D Tiles 1.0 (glTF Y-up -> ECEF Z-up): (x, y, z) -> (x, -z, y)
    // Col 0 = (1, 0, 0), Col 1 = (0, 0, 1), Col 2 = (0, -1, 0)
    return [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];
}

/**
 * Calcula en Float64 la matriz 4x4 que transforma vértices de un tile glTF/b3dm
 * directamente al marco local ENU/Three.js centrado en `(0, 0, 0)` en la faena.
 */
export function computeTileLocalTransformMatrix(
    frame: EnuFrame,
    tileTransformColMajor16?: number[] | null,
    rtcCenterEcef?: [number, number, number] | null,
    gltfUpAxis: 'X' | 'Y' | 'Z' = 'Y'
): THREE.Matrix4 {
    const mTile =
        Array.isArray(tileTransformColMajor16) && tileTransformColMajor16.length === 16
            ? tileTransformColMajor16
            : identityMat4F64();

    const mRtc = rtcCenterEcef
        ? [
              1,
              0,
              0,
              0,
              0,
              1,
              0,
              0,
              0,
              0,
              1,
              0,
              rtcCenterEcef[0],
              rtcCenterEcef[1],
              rtcCenterEcef[2],
              1,
          ]
        : identityMat4F64();

    const mUp = upAxisRotationToZUpF64(gltfUpAxis);
    const mEcef = multiplyMat4F64(multiplyMat4F64(mTile, mRtc), mUp);

    // Rotación ortonormal ECEF -> Three.js (X=East, Y=Up, Z=-North)
    const r00 = -frame.sinLon;
    const r01 = frame.cosLon;
    const r02 = 0;

    const r10 = frame.cosLat * frame.cosLon;
    const r11 = frame.cosLat * frame.sinLon;
    const r12 = frame.sinLat;

    const r20 = frame.sinLat * frame.cosLon;
    const r21 = frame.sinLat * frame.sinLon;
    const r22 = -frame.cosLat;

    // Restar origen ECEF en Float64 antes de rotar para eliminar pérdida de precisión Float32
    const txEcef = mEcef[12] - frame.originEcef.x;
    const tyEcef = mEcef[13] - frame.originEcef.y;
    const tzEcef = mEcef[14] - frame.originEcef.z;

    const tx = r00 * txEcef + r01 * tyEcef + r02 * tzEcef;
    const ty = r10 * txEcef + r11 * tyEcef + r12 * tzEcef;
    const tz = r20 * txEcef + r21 * tyEcef + r22 * tzEcef;

    const out = new THREE.Matrix4();
    // Column-major elements -> set() espera row-major
    const c0x = r00 * mEcef[0] + r01 * mEcef[1] + r02 * mEcef[2];
    const c0y = r10 * mEcef[0] + r11 * mEcef[1] + r12 * mEcef[2];
    const c0z = r20 * mEcef[0] + r21 * mEcef[1] + r22 * mEcef[2];

    const c1x = r00 * mEcef[4] + r01 * mEcef[5] + r02 * mEcef[6];
    const c1y = r10 * mEcef[4] + r11 * mEcef[5] + r12 * mEcef[6];
    const c1z = r20 * mEcef[4] + r21 * mEcef[5] + r22 * mEcef[6];

    const c2x = r00 * mEcef[8] + r01 * mEcef[9] + r02 * mEcef[10];
    const c2y = r10 * mEcef[8] + r11 * mEcef[9] + r12 * mEcef[10];
    const c2z = r20 * mEcef[8] + r21 * mEcef[9] + r22 * mEcef[10];

    out.set(c0x, c1x, c2x, tx, c0y, c1y, c2y, ty, c0z, c1z, c2z, tz, 0, 0, 0, 1);
    return out;
}

// ── 3. Decodificador de Google Encoded Polyline + Extractor GeoJSON ──────────

/**
 * Decodifica una polilínea codificada de Google Routes API (precisión 1e5).
 */
export function decodeGooglePolyline(encoded: string): Array<{ lat: number; lng: number }> {
    if (!encoded || typeof encoded !== 'string') return [];
    const points: Array<{ lat: number; lng: number }> = [];
    let index = 0;
    const len = encoded.length;
    let lat = 0;
    let lng = 0;

    while (index < len) {
        let b = 0;
        let shift = 0;
        let result = 0;
        do {
            if (index >= len) return points;
            b = encoded.charCodeAt(index++) - 63;
            result |= (b & 0x1f) << shift;
            shift += 5;
        } while (b >= 0x20);
        const dlat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
        lat += dlat;

        shift = 0;
        result = 0;
        do {
            if (index >= len) return points;
            b = encoded.charCodeAt(index++) - 63;
            result |= (b & 0x1f) << shift;
            shift += 5;
        } while (b >= 0x20);
        const dlng = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
        lng += dlng;

        const decLat = lat / 1e5;
        const decLng = lng / 1e5;
        if (Number.isFinite(decLat) && Number.isFinite(decLng)) {
            points.push({ lat: decLat, lng: decLng });
        }
    }

    return points;
}

function parseGeoJsonCoord(raw: unknown): GeoCoord2D | null {
    if (!Array.isArray(raw) || raw.length < 2) return null;
    const lng = Number(raw[0]);
    const lat = Number(raw[1]);
    const altM = raw.length >= 3 && Number.isFinite(Number(raw[2])) ? Number(raw[2]) : undefined;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return altM !== undefined ? { lat, lng, altM } : { lat, lng };
}

function parseGeoJsonCoordRing(raw: unknown): GeoCoord2D[] {
    if (!Array.isArray(raw)) return [];
    const out: GeoCoord2D[] = [];
    for (const item of raw) {
        const pt = parseGeoJsonCoord(item);
        if (pt) out.push(pt);
    }
    return out;
}

export function extractGeoJsonPrimitives(
    geoJson: Record<string, unknown> | null | undefined
): ExtractedGeoJsonPrimitives {
    const result: ExtractedGeoJsonPrimitives = { polygons: [], lines: [], points: [] };
    if (!geoJson || typeof geoJson !== 'object') return result;

    const visitGeometry = (geom: Record<string, unknown> | null | undefined, label?: string) => {
        if (!geom || typeof geom !== 'object') return;
        const type = String(geom.type || '');
        const coords = geom.coordinates;

        if (type === 'FeatureCollection' && Array.isArray(geom.features)) {
            for (const f of geom.features) {
                visitGeometry(f as Record<string, unknown>);
            }
            return;
        }
        if (type === 'Feature') {
            const props = (geom.properties as Record<string, unknown> | undefined) || {};
            const featLabel = typeof props.name === 'string' ? props.name : undefined;
            visitGeometry(geom.geometry as Record<string, unknown>, featLabel);
            return;
        }
        if (type === 'GeometryCollection' && Array.isArray(geom.geometries)) {
            for (const g of geom.geometries) {
                visitGeometry(g as Record<string, unknown>, label);
            }
            return;
        }
        if (type === 'Point') {
            const pt = parseGeoJsonCoord(coords);
            if (pt) result.points.push({ ...pt, label });
            return;
        }
        if (type === 'MultiPoint' && Array.isArray(coords)) {
            for (const c of coords) {
                const pt = parseGeoJsonCoord(c);
                if (pt) result.points.push({ ...pt, label });
            }
            return;
        }
        if (type === 'LineString') {
            const line = parseGeoJsonCoordRing(coords);
            if (line.length >= 2) result.lines.push(line);
            return;
        }
        if (type === 'MultiLineString' && Array.isArray(coords)) {
            for (const part of coords) {
                const line = parseGeoJsonCoordRing(part);
                if (line.length >= 2) result.lines.push(line);
            }
            return;
        }
        if (type === 'Polygon' && Array.isArray(coords)) {
            for (const ring of coords) {
                const poly = parseGeoJsonCoordRing(ring);
                if (poly.length >= 3) result.polygons.push(poly);
            }
            return;
        }
        if (type === 'MultiPolygon' && Array.isArray(coords)) {
            for (const polyRings of coords) {
                if (!Array.isArray(polyRings)) continue;
                for (const ring of polyRings) {
                    const poly = parseGeoJsonCoordRing(ring);
                    if (poly.length >= 3) result.polygons.push(poly);
                }
            }
        }
    };

    visitGeometry(geoJson);
    return result;
}

// ── 4. Utilidades de Higiene GPU y Terreno 3D Soberano ───────────────────────

export function disposeMaterialDeep(material: THREE.Material): void {
    const rec = material as unknown as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
        const val = rec[key];
        if (
            val &&
            typeof val === 'object' &&
            'isTexture' in val &&
            typeof (val as THREE.Texture).dispose === 'function'
        ) {
            (val as THREE.Texture).dispose();
        }
    }
    material.dispose();
}

export function disposeThreeObjectDeep(root: THREE.Object3D): void {
    root.traverse((obj) => {
        const renderable = obj as unknown as {
            geometry?: THREE.BufferGeometry;
            material?: THREE.Material | THREE.Material[];
        };
        if (renderable.geometry && typeof renderable.geometry.dispose === 'function') {
            renderable.geometry.dispose();
        }
        if (renderable.material) {
            const mats = Array.isArray(renderable.material)
                ? renderable.material
                : [renderable.material];
            for (const m of mats) {
                disposeMaterialDeep(m);
            }
        }
    });
}

/**
 * Construye una malla topográfica 3D sobria y liviana para el modo fallback soberano
 * (`[3D TILES: MODO SOBERANO LOCAL]`) cuando el usuario está offline o no existe
 * clave de Google 3D Tiles configurada en servidor.
 */
export function buildSovereignTerrainGroup(options: {
    isDark: boolean;
    radiusM?: number;
    elevationM?: number | null;
}): THREE.Group {
    const { isDark, radiusM = 1200, elevationM } = options;
    const group = new THREE.Group();
    group.name = 'sovereign-terrain-fallback';

    const size = radiusM * 2;
    const segments = 48;
    const planeGeo = new THREE.PlaneGeometry(size, size, segments, segments);
    planeGeo.rotateX(-Math.PI / 2);

    // Relieve topográfico paramétrico sutil alrededor de la faena (suave en el centro, ondulado hacia la periferia)
    const posAttr = planeGeo.getAttribute('position');
    const reliefScale = typeof elevationM === 'number' && elevationM >= 2000 ? 34 : 18;
    for (let i = 0; i < posAttr.count; i++) {
        const x = posAttr.getX(i);
        const z = posAttr.getZ(i);
        const distNorm = Math.min(1, Math.hypot(x, z) / radiusM);
        const ridge =
            Math.sin(x * 0.0045) * Math.cos(z * 0.0042) * 0.65 +
            Math.sin((x + z) * 0.0075) * 0.35;
        // Mantener explanada plana cerca de (0, 0) para que overlays KMZ/ruta reposen limpios
        const y = ridge * reliefScale * Math.pow(distNorm, 1.5);
        posAttr.setY(i, y - 2.0);
    }
    planeGeo.computeVertexNormals();

    const wireMat = new THREE.MeshBasicMaterial({
        color: isDark ? 0x263042 : 0x64748b,
        wireframe: true,
        transparent: true,
        opacity: isDark ? 0.55 : 0.62,
    });
    const terrainMesh = new THREE.Mesh(planeGeo, wireMat);
    group.add(terrainMesh);

    // Anillos concéntricos de distancia métrica (250m, 500m, 1000m)
    const rings = [250, 500, 1000].filter((r) => r <= radiusM);
    for (const r of rings) {
        const ringPts: THREE.Vector3[] = [];
        const steps = 64;
        for (let i = 0; i <= steps; i++) {
            const theta = (i / steps) * Math.PI * 2;
            ringPts.push(new THREE.Vector3(Math.cos(theta) * r, 0.25, Math.sin(theta) * r));
        }
        const ringGeo = new THREE.BufferGeometry().setFromPoints(ringPts);
        const ringMat = new THREE.LineBasicMaterial({
            color: r === 500 ? 0xc68346 : isDark ? 0x334155 : 0xcbd5e1,
            transparent: true,
            opacity: r === 500 ? 0.75 : 0.55,
        });
        group.add(new THREE.Line(ringGeo, ringMat));
    }

    // Ejes cardinales E-W / N-S con puntero Norte en Cian #00AEEF
    const axisLen = Math.min(radiusM * 0.85, 900);
    const ewGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-axisLen, 0.35, 0),
        new THREE.Vector3(axisLen, 0.35, 0),
    ]);
    const nsGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0.35, axisLen),
        new THREE.Vector3(0, 0.35, -axisLen),
    ]);
    const axisMat = new THREE.LineBasicMaterial({
        color: isDark ? 0x475569 : 0x94a3b8,
        transparent: true,
        opacity: 0.6,
    });
    group.add(new THREE.Line(ewGeo, axisMat));
    group.add(new THREE.Line(nsGeo, axisMat.clone()));

    // Flecha Norte (-Z en Three.js) en Cian #00AEEF
    const northArrowGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0.6, -axisLen * 0.45),
        new THREE.Vector3(-18, 0.6, -axisLen * 0.45 + 34),
        new THREE.Vector3(0, 0.6, -axisLen * 0.45 + 24),
        new THREE.Vector3(18, 0.6, -axisLen * 0.45 + 34),
        new THREE.Vector3(0, 0.6, -axisLen * 0.45),
    ]);
    const northArrowMat = new THREE.LineBasicMaterial({ color: 0x00aeef });
    group.add(new THREE.Line(northArrowGeo, northArrowMat));

    return group;
}

// ── 5. Motor de Carga Google Photorealistic 3D Tiles vía Proxy Autenticado ───

export function computeBoundingSphereEcef(
    bv: TilesetBoundingVolume | undefined,
    accumulatedTransform: number[]
): { center: EcefPoint; radius: number } | null {
    if (!bv) return null;

    if (Array.isArray(bv.sphere) && bv.sphere.length >= 4) {
        const center = transformPointMat4F64(
            accumulatedTransform,
            bv.sphere[0],
            bv.sphere[1],
            bv.sphere[2]
        );
        const sx = Math.hypot(
            accumulatedTransform[0],
            accumulatedTransform[1],
            accumulatedTransform[2]
        );
        const sy = Math.hypot(
            accumulatedTransform[4],
            accumulatedTransform[5],
            accumulatedTransform[6]
        );
        const sz = Math.hypot(
            accumulatedTransform[8],
            accumulatedTransform[9],
            accumulatedTransform[10]
        );
        return { center, radius: bv.sphere[3] * Math.max(sx, sy, sz, 1) };
    }

    if (Array.isArray(bv.box) && bv.box.length >= 12) {
        const b = bv.box;
        const center = transformPointMat4F64(accumulatedTransform, b[0], b[1], b[2]);
        // Transformar los 3 vectores semiejes por la parte lineal 3x3 de accumulatedTransform (sin traslación)
        const ax = transformVectorMat4F64(accumulatedTransform, b[3], b[4], b[5]);
        const ay = transformVectorMat4F64(accumulatedTransform, b[6], b[7], b[8]);
        const az = transformVectorMat4F64(accumulatedTransform, b[9], b[10], b[11]);
        // Radio de esfera circunscrita exacto (soporta escala no uniforme, rotación y cizalla)
        let maxCornerSq = 0;
        for (const sy of [-1, 1]) {
            for (const sz of [-1, 1]) {
                const dx = ax.x + sy * ay.x + sz * az.x;
                const dy = ax.y + sy * ay.y + sz * az.y;
                const dz = ax.z + sy * ay.z + sz * az.z;
                const sq = dx * dx + dy * dy + dz * dz;
                if (sq > maxCornerSq) maxCornerSq = sq;
            }
        }
        const radius = Math.sqrt(maxCornerSq);
        return { center, radius };
    }

    if (Array.isArray(bv.region) && bv.region.length >= 6) {
        const [west, south, east, north, minH, maxH] = bv.region;
        const midLat = ((south + north) * 0.5) * RAD_TO_DEG;
        const midLng = ((west + east) * 0.5) * RAD_TO_DEG;
        const midAlt = (minH + maxH) * 0.5;
        const center = geodeticToEcef(midLat, midLng, midAlt);
        const corner = geodeticToEcef(north * RAD_TO_DEG, east * RAD_TO_DEG, maxH);
        const radius = Math.hypot(
            corner.x - center.x,
            corner.y - center.y,
            corner.z - center.z
        );
        return { center, radius };
    }

    return null;
}

function distanceEcef(a: EcefPoint, b: EcefPoint): number {
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function resolveProxyTileEndpoint(uri: string): string {
    const trimmed = uri.trim();
    if (trimmed.startsWith('/api/geo/3dtiles/')) {
        return trimmed;
    }
    return `/api/geo/3dtiles/tile?uri=${encodeURIComponent(trimmed)}`;
}

function extractGltfFromTileBinary(buffer: ArrayBuffer): {
    glbBuffer: ArrayBuffer;
    rtcCenter: [number, number, number] | null;
    embeddedCopyright?: string;
} | null {
    if (buffer.byteLength < 12) return null;
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);

    let glbBuffer: ArrayBuffer = buffer;
    let rtcCenter: [number, number, number] | null = null;

    if (magic === 'b3dm') {
        if (buffer.byteLength < 28) return null;
        const ftJsonLen = view.getUint32(12, true);
        const ftBinLen = view.getUint32(16, true);
        const btJsonLen = view.getUint32(20, true);
        const btBinLen = view.getUint32(24, true);

        if (ftJsonLen > 0 && 28 + ftJsonLen <= buffer.byteLength) {
            try {
                const ftText = new TextDecoder().decode(bytes.subarray(28, 28 + ftJsonLen));
                const ftJson = JSON.parse(ftText) as { RTC_CENTER?: number[] };
                if (Array.isArray(ftJson.RTC_CENTER) && ftJson.RTC_CENTER.length >= 3) {
                    rtcCenter = [
                        Number(ftJson.RTC_CENTER[0]),
                        Number(ftJson.RTC_CENTER[1]),
                        Number(ftJson.RTC_CENTER[2]),
                    ];
                }
            } catch {
                // Continuar sin RTC_CENTER en feature table
            }
        }

        const glbStart = 28 + ftJsonLen + ftBinLen + btJsonLen + btBinLen;
        if (glbStart >= buffer.byteLength) return null;
        glbBuffer = buffer.slice(glbStart);
    }

    // Inspeccionar chunk JSON del GLB para `CESIUM_RTC` y `asset.copyright`
    let embeddedCopyright: string | undefined;
    const glbBytes = new Uint8Array(glbBuffer);
    if (
        glbBuffer.byteLength >= 20 &&
        glbBytes[0] === 0x67 &&
        glbBytes[1] === 0x6c &&
        glbBytes[2] === 0x54 &&
        glbBytes[3] === 0x46
    ) {
        const glbView = new DataView(glbBuffer);
        const chunkLen = glbView.getUint32(12, true);
        const chunkType = glbView.getUint32(16, true);
        // 0x4E4F534A === 'JSON'
        if (chunkType === 0x4e4f534a && 20 + chunkLen <= glbBuffer.byteLength) {
            try {
                const jsonText = new TextDecoder().decode(glbBytes.subarray(20, 20 + chunkLen));
                const parsed = JSON.parse(jsonText) as {
                    asset?: { copyright?: string };
                    extensions?: { CESIUM_RTC?: { center?: number[] } };
                };
                if (!rtcCenter && Array.isArray(parsed.extensions?.CESIUM_RTC?.center)) {
                    const c = parsed.extensions.CESIUM_RTC.center;
                    if (c.length >= 3) {
                        rtcCenter = [Number(c[0]), Number(c[1]), Number(c[2])];
                    }
                }
                if (typeof parsed.asset?.copyright === 'string' && parsed.asset.copyright.trim()) {
                    embeddedCopyright = parsed.asset.copyright.trim();
                }
            } catch {
                // Ignorar error de inspección de cabecera JSON GLB
            }
        }
    }

    return { glbBuffer, rtcCenter, embeddedCopyright };
}

function parseGlbBuffer(loader: GLTFLoader, glbBuffer: ArrayBuffer): Promise<GLTF> {
    return new Promise((resolve, reject) => {
        loader.parse(
            glbBuffer,
            '',
            (gltf) => resolve(gltf),
            (err) => reject(err instanceof Error ? err : new Error('Error decodificando tile GLB'))
        );
    });
}

export interface Google3DTilesControllerOptions {
    originLat: number;
    originLng: number;
    originAltM?: number;
    accountId?: string;
    isDark: boolean;
    maxActiveTiles?: number;
    maxRadiusM?: number;
    targetGeometricErrorM?: number;
    onStatusChange?: (snapshot: Tiles3DStatusSnapshot) => void;
    onTilesUpdated?: () => void;
}

interface PendingTileCandidate {
    uri: string;
    distanceToSiteM: number;
    centerDistanceToSiteM: number;
    distanceToOriginM: number;
    anchorEcef: EcefPoint;
    geometricError: number;
    accumulatedTransform: number[];
    gltfUpAxis: 'X' | 'Y' | 'Z';
    isSubTileset: boolean;
}

interface ActiveTileEntry {
    uri: string;
    object: THREE.Object3D;
    distanceM: number;
    anchorEcef: EcefPoint;
}

/**
 * Muestrea la altitud geodésica (m) del terreno 3D bajo `(lat, lng)` mediante raycast vertical.
 * Si `rootGroup` ya incluye la calibración vertical de `Google3DTilesController`, omita `terrainOffsetY`.
 */
export function sampleTerrainAltitudeAtPoint(
    rootGroup: THREE.Object3D,
    frame: EnuFrame,
    lat: number,
    lng: number,
    terrainOffsetY?: number
): number | null {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    rootGroup.updateMatrixWorld(true);

    const localPos = geodeticToThree(lat, lng, frame.originAltM, frame);
    const raycaster = new THREE.Raycaster();
    raycaster.set(
        new THREE.Vector3(localPos.x, 12000, localPos.z),
        new THREE.Vector3(0, -1, 0)
    );

    const hits = raycaster.intersectObject(rootGroup, true);
    if (hits.length === 0 || !Number.isFinite(hits[0].point.y)) {
        return null;
    }

    const hitPt = hits[0].point;
    const adjustedY =
        typeof terrainOffsetY === 'number' && Number.isFinite(terrainOffsetY)
            ? hitPt.y - terrainOffsetY
            : hitPt.y;
    const enu = threeToEnu(new THREE.Vector3(hitPt.x, adjustedY, hitPt.z));
    const ecef = enuToEcef(enu, frame);
    const geo = ecefToGeodetic(ecef.x, ecef.y, ecef.z);
    return Number.isFinite(geo.altM) ? geo.altM : null;
}

export class Google3DTilesController {
    public readonly frame: EnuFrame;
    public readonly rootGroup: THREE.Group;
    private readonly tilesGroup: THREE.Group;
    private fallbackGroup: THREE.Group | null = null;
    private readonly options: Required<
        Pick<
            Google3DTilesControllerOptions,
            'maxActiveTiles' | 'maxRadiusM' | 'targetGeometricErrorM' | 'isDark'
        >
    > &
        Google3DTilesControllerOptions;

    private readonly abortController: AbortController;
    private refineAbortController: AbortController | null = null;
    private readonly gltfLoader: GLTFLoader;
    private readonly dracoLoader: DRACOLoader;
    private rootDoc: TilesetDocument | null = null;
    private readonly subTilesetCache = new Map<string, TilesetDocument>();
    private readonly loadedMeshUris = new Set<string>();
    private readonly inFlightUris = new Set<string>();
    private readonly copyrights = new Set<string>();
    private readonly activeTiles: ActiveTileEntry[] = [];
    private focusEcef: [number, number, number] | null = null;
    private cameraEcef: [number, number, number] | null = null;
    private lastRefineAtMs = 0;
    private refining = false;
    private mode: Tiles3DRuntimeMode = 'LOADING';
    private calibratedTerrainOffsetY: number | null = null;
    private terrainCalibrationQuality: 0 | 1 | 2 | 3 = 0;
    private disposed = false;

    constructor(options: Google3DTilesControllerOptions) {
        this.options = {
            ...options,
            maxActiveTiles: options.maxActiveTiles ?? 56,
            maxRadiusM: options.maxRadiusM ?? 5500,
            targetGeometricErrorM: options.targetGeometricErrorM ?? 14,
        };
        this.frame = createEnuFrame(
            options.originLat,
            options.originLng,
            options.originAltM ?? 0
        );
        this.rootGroup = new THREE.Group();
        this.rootGroup.name = 'google-3dtiles-root';
        this.tilesGroup = new THREE.Group();
        this.tilesGroup.name = 'google-3dtiles-meshes';
        this.rootGroup.add(this.tilesGroup);

        this.abortController = new AbortController();
        this.gltfLoader = new GLTFLoader();
        this.dracoLoader = new DRACOLoader();
        // Nunca consultar CDNs externos (Capa 1 MINREPORT: 0 KB scripts de terceros)
        this.dracoLoader.setDecoderPath('/draco/');
        this.gltfLoader.setDRACOLoader(this.dracoLoader);
    }

    public getMode(): Tiles3DRuntimeMode {
        return this.mode;
    }

    public isRefining(): boolean {
        return this.refining;
    }

    public getTerrainOffsetY(): number {
        return this.calibratedTerrainOffsetY ?? 0;
    }

    private emitStatus(): void {
        if (this.disposed) return;
        const statusTag =
            this.mode === 'GOOGLE_3D_TILES'
                ? 'GOOGLE PHOTOREALISTIC 3D TILES'
                : this.mode === 'SOVEREIGN_LOCAL'
                  ? '[3D TILES: MODO SOBERANO LOCAL]'
                  : 'LOADING';
        this.options.onStatusChange?.({
            mode: this.mode,
            activeTileCount: this.activeTiles.length,
            copyrights: Array.from(this.copyrights),
            statusTag,
            terrainCalibrated: this.calibratedTerrainOffsetY !== null,
        });
    }

    private activateSovereignFallback(): void {
        if (this.disposed) return;
        this.mode = 'SOVEREIGN_LOCAL';
        if (!this.fallbackGroup) {
            this.fallbackGroup = buildSovereignTerrainGroup({
                isDark: this.options.isDark,
                radiusM: 1200,
                elevationM: this.options.originAltM,
            });
            this.rootGroup.add(this.fallbackGroup);
        }
        this.emitStatus();
        this.options.onTilesUpdated?.();
    }

    public updateTheme(isDark: boolean): void {
        if (this.disposed) return;
        this.options.isDark = isDark;
        if (this.fallbackGroup) {
            this.rootGroup.remove(this.fallbackGroup);
            disposeThreeObjectDeep(this.fallbackGroup);
            this.fallbackGroup = buildSovereignTerrainGroup({
                isDark,
                radiusM: 1200,
                elevationM: this.options.originAltM,
            });
            this.rootGroup.add(this.fallbackGroup);
            this.options.onTilesUpdated?.();
        }
    }

    private buildHeaders(): HeadersInit {
        const headers: Record<string, string> = {};
        if (this.options.accountId) {
            headers['X-Active-Account-Id'] = this.options.accountId;
        }
        return headers;
    }

    private getCachedSubTileset(uri: string): TilesetDocument | undefined {
        const hit = this.subTilesetCache.get(uri);
        if (!hit) return undefined;
        this.subTilesetCache.delete(uri);
        this.subTilesetCache.set(uri, hit);
        return hit;
    }

    private setCachedSubTileset(uri: string, doc: TilesetDocument): void {
        if (this.subTilesetCache.has(uri)) {
            this.subTilesetCache.delete(uri);
        }
        this.subTilesetCache.set(uri, doc);
        while (this.subTilesetCache.size > SUB_TILESET_CACHE_MAX) {
            const oldestKey = this.subTilesetCache.keys().next().value;
            if (oldestKey === undefined) break;
            this.subTilesetCache.delete(oldestKey);
        }
    }

    private getCurrentFocusEcef(): EcefPoint {
        if (this.focusEcef) {
            return { x: this.focusEcef[0], y: this.focusEcef[1], z: this.focusEcef[2] };
        }
        return this.frame.originEcef;
    }

    private evictExcessTilesForFocus(focusPoint: EcefPoint): boolean {
        let evictedAny = false;
        for (const tile of this.activeTiles) {
            tile.distanceM = distanceEcef(tile.anchorEcef, focusPoint);
        }
        while (this.activeTiles.length > this.options.maxActiveTiles) {
            let farthestIdx = 0;
            let farthestDist = -1;
            for (let i = 0; i < this.activeTiles.length; i++) {
                if (this.activeTiles[i].distanceM > farthestDist) {
                    farthestDist = this.activeTiles[i].distanceM;
                    farthestIdx = i;
                }
            }
            const [evicted] = this.activeTiles.splice(farthestIdx, 1);
            this.tilesGroup.remove(evicted.object);
            disposeThreeObjectDeep(evicted.object);
            this.loadedMeshUris.delete(evicted.uri);
            evictedAny = true;
        }
        return evictedAny;
    }

    public async updateViewFocus(
        cameraPosThree: THREE.Vector3,
        targetPosThree: THREE.Vector3,
        opts?: { maxNewFetches?: number }
    ): Promise<void> {
        if (this.disposed) return;

        const camEnu = threeToEnu(cameraPosThree);
        const tgtEnu = threeToEnu(targetPosThree);
        const camEcef = enuToEcef(camEnu, this.frame);
        const tgtEcef = enuToEcef(tgtEnu, this.frame);

        this.cameraEcef = [camEcef.x, camEcef.y, camEcef.z];
        this.focusEcef = [tgtEcef.x, tgtEcef.y, tgtEcef.z];

        if (!this.rootDoc || this.disposed) return;

        const now = Date.now();
        if (now - this.lastRefineAtMs < REFINE_COOLDOWN_MS) return;
        this.lastRefineAtMs = now;

        if (this.refineAbortController) {
            this.refineAbortController.abort();
        }
        const localAbort = new AbortController();
        this.refineAbortController = localAbort;
        this.refining = true;

        const budget = { remaining: Math.max(1, opts?.maxNewFetches ?? DEFAULT_MAX_NEW_FETCHES_PER_PASS) };
        const visitedSubTilesets = new Set<string>();

        try {
            const evictedBefore = this.evictExcessTilesForFocus(tgtEcef);
            await this.traverseAndLoadTileset(
                this.rootDoc,
                identityMat4F64(),
                this.rootDoc.asset?.gltfUpAxis || 'Y',
                0,
                localAbort.signal,
                budget,
                visitedSubTilesets,
                true
            );
            if (!localAbort.signal.aborted && !this.disposed) {
                const evictedAfter = this.evictExcessTilesForFocus(tgtEcef);
                if (evictedBefore || evictedAfter) {
                    this.emitStatus();
                    this.options.onTilesUpdated?.();
                }
            }
        } catch {
            // Pasada de refinamiento cancelada o interrumpida; ignorar de forma segura
        } finally {
            if (this.refineAbortController === localAbort) {
                this.refineAbortController = null;
                this.refining = false;
            }
        }
    }

    public async start(): Promise<void> {
        if (this.disposed) return;
        this.mode = 'LOADING';
        this.emitStatus();

        // 1. Offline inmediato -> modo soberano local sin lanzar errores
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            this.activateSovereignFallback();
            return;
        }

        const signal = this.abortController.signal;

        // 2. Consultar estado del proxy 3D Tiles en backend
        try {
            const statusRes = await coreAuthFetch('/api/geo/3dtiles/status', {
                headers: this.buildHeaders(),
                signal,
            });
            if (signal.aborted || this.disposed) return;
            if (!statusRes.ok) {
                this.activateSovereignFallback();
                return;
            }
            const statusJson = (await statusRes.json().catch(() => ({}))) as {
                configured?: boolean;
            };
            if (!statusJson.configured) {
                this.activateSovereignFallback();
                return;
            }
        } catch {
            this.activateSovereignFallback();
            return;
        }

        // 3. Descargar root.json desde nuestro proxy autenticado
        try {
            const rootRes = await coreAuthFetch('/api/geo/3dtiles/root.json', {
                headers: this.buildHeaders(),
                signal,
            });
            if (signal.aborted || this.disposed) return;
            if (!rootRes.ok) {
                this.activateSovereignFallback();
                return;
            }
            const rootDoc = (await rootRes.json()) as TilesetDocument;
            if (!rootDoc?.root) {
                this.activateSovereignFallback();
                return;
            }
            this.rootDoc = rootDoc;
            if (rootDoc.asset?.copyright) {
                this.collectCopyright(rootDoc.asset.copyright);
            }

            // Cargar árbol por prioridad de proximidad / SSE
            await this.traverseAndLoadTileset(
                rootDoc,
                identityMat4F64(),
                rootDoc.asset?.gltfUpAxis || 'Y',
                0,
                signal,
                { remaining: this.options.maxActiveTiles },
                new Set<string>(),
                false
            );

            if (signal.aborted || this.disposed) return;

            if (this.activeTiles.length > 0) {
                this.mode = 'GOOGLE_3D_TILES';
                this.emitStatus();
            } else {
                // Si ningún tile fotorrealista pudo cargarse (ej. Draco sin decoder o red inestable), activar terreno soberano
                this.activateSovereignFallback();
            }
        } catch {
            if (!signal.aborted && !this.disposed) {
                this.activateSovereignFallback();
            }
        }
    }

    private collectCopyright(raw: string): void {
        for (const piece of raw.split(';')) {
            const clean = piece.trim();
            if (clean) this.copyrights.add(clean);
        }
    }

    private async traverseAndLoadTileset(
        doc: TilesetDocument,
        parentTransform: number[],
        inheritedUpAxis: 'X' | 'Y' | 'Z',
        depth: number,
        signal: AbortSignal,
        budget: { remaining: number },
        visitedSubTilesets: Set<string>,
        allowEvictWhileLoading: boolean
    ): Promise<void> {
        if (
            this.disposed ||
            this.abortController.signal.aborted ||
            signal.aborted ||
            depth > GOOGLE_3DTILES_MAX_TRAVERSAL_DEPTH ||
            budget.remaining <= 0
        ) {
            return;
        }
        if (!doc.root) return;

        const upAxis = doc.asset?.gltfUpAxis || inheritedUpAxis;
        const candidates: PendingTileCandidate[] = [];
        this.collectNodeCandidates(doc.root, parentTransform, upAxis, candidates, depth);

        // Ordenar por proximidad al foco; en empate (bounding volumes anidados con distanceToSiteM === 0),
        // priorizar centro más cercano y luego mayor error geométrico
        candidates.sort((a, b) => {
            if (a.distanceToSiteM !== b.distanceToSiteM) {
                return a.distanceToSiteM - b.distanceToSiteM;
            }
            if (a.centerDistanceToSiteM !== b.centerDistanceToSiteM) {
                return a.centerDistanceToSiteM - b.centerDistanceToSiteM;
            }
            return b.geometricError - a.geometricError;
        });

        const concurrency = 4;
        let idx = 0;

        const worker = async (): Promise<void> => {
            while (
                idx < candidates.length &&
                !this.disposed &&
                !this.abortController.signal.aborted &&
                !signal.aborted &&
                budget.remaining > 0 &&
                (allowEvictWhileLoading || this.activeTiles.length < this.options.maxActiveTiles)
            ) {
                const candidate = candidates[idx++];
                if (!candidate) continue;

                if (candidate.isSubTileset) {
                    if (visitedSubTilesets.has(candidate.uri)) continue;
                    visitedSubTilesets.add(candidate.uri);
                    await this.fetchSubTileset(
                        candidate,
                        depth + 1,
                        signal,
                        budget,
                        visitedSubTilesets,
                        allowEvictWhileLoading
                    );
                } else {
                    if (
                        this.loadedMeshUris.has(candidate.uri) ||
                        this.inFlightUris.has(candidate.uri)
                    ) {
                        continue;
                    }
                    budget.remaining -= 1;
                    this.inFlightUris.add(candidate.uri);
                    try {
                        await this.fetchAndMountTileBinary(
                            candidate,
                            depth,
                            signal,
                            budget,
                            visitedSubTilesets,
                            allowEvictWhileLoading
                        );
                    } finally {
                        this.inFlightUris.delete(candidate.uri);
                    }
                }
            }
        };

        await Promise.all(
            Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker())
        );
    }

    private collectNodeCandidates(
        node: TilesetNode,
        parentTransform: number[],
        upAxis: 'X' | 'Y' | 'Z',
        out: PendingTileCandidate[],
        depth: number
    ): void {
        const accumulated =
            Array.isArray(node.transform) && node.transform.length === 16
                ? multiplyMat4F64(parentTransform, node.transform)
                : parentTransform;

        const focusPoint = this.getCurrentFocusEcef();
        const camPoint: EcefPoint = this.cameraEcef
            ? { x: this.cameraEcef[0], y: this.cameraEcef[1], z: this.cameraEcef[2] }
            : focusPoint;

        const sphere = computeBoundingSphereEcef(node.boundingVolume, accumulated);
        const anchorEcef: EcefPoint = sphere
            ? sphere.center
            : { x: accumulated[12], y: accumulated[13], z: accumulated[14] };

        let distanceToSiteM = 0;
        let centerDistanceToSiteM = 0;
        let distanceToOriginM = distanceEcef(anchorEcef, this.frame.originEcef);
        let distToCameraM = 0;
        if (sphere) {
            centerDistanceToSiteM = distanceEcef(sphere.center, focusPoint);
            distanceToSiteM = Math.max(0, centerDistanceToSiteM - sphere.radius);
            distanceToOriginM = Math.max(0, distanceToOriginM - sphere.radius);
            distToCameraM = Math.max(0, distanceEcef(sphere.center, camPoint) - sphere.radius);
            // Poda espacial estricta fuera del radio de interés del foco activo
            if (distanceToSiteM > this.options.maxRadiusM) {
                return;
            }
        } else {
            centerDistanceToSiteM = distanceEcef(anchorEcef, focusPoint);
            distanceToSiteM = centerDistanceToSiteM;
            distToCameraM = distanceEcef(anchorEcef, camPoint);
        }

        const geometricError =
            typeof node.geometricError === 'number' && Number.isFinite(node.geometricError)
                ? node.geometricError
                : 0;

        const contentUri =
            node.content?.uri ||
            node.content?.url ||
            node.contents?.[0]?.uri ||
            node.contents?.[0]?.url;

        const effectiveTargetErr = this.cameraEcef
            ? Math.min(120, Math.max(2.0, distToCameraM * 0.018))
            : distanceToSiteM < 450
              ? this.options.targetGeometricErrorM
              : distanceToSiteM < 1400
                ? Math.max(24, this.options.targetGeometricErrorM * 2)
                : Math.max(55, this.options.targetGeometricErrorM * 4.5);

        const hasChildren = Array.isArray(node.children) && node.children.length > 0;
        const shouldRefineChildren =
            hasChildren &&
            geometricError > effectiveTargetErr &&
            depth < GOOGLE_3DTILES_MAX_TRAVERSAL_DEPTH;

        if (shouldRefineChildren && node.children) {
            for (const child of node.children) {
                this.collectNodeCandidates(child, accumulated, upAxis, out, depth + 1);
            }
            // En modo ADD o si ningún hijo quedó dentro del presupuesto, conservar contenido actual
            if (node.refine !== 'ADD' && out.length > 0) {
                return;
            }
        }

        if (contentUri) {
            let decodedUri = contentUri;
            try {
                decodedUri = decodeURIComponent(contentUri);
            } catch {
                decodedUri = contentUri;
            }
            const lower = decodedUri.toLowerCase();
            const isSubTileset =
                lower.includes('.json') &&
                !lower.includes('.glb') &&
                !lower.includes('.b3dm');
            out.push({
                uri: contentUri,
                distanceToSiteM,
                centerDistanceToSiteM,
                distanceToOriginM,
                anchorEcef,
                geometricError,
                accumulatedTransform: accumulated,
                gltfUpAxis: upAxis,
                isSubTileset,
            });
        }
    }

    private async fetchSubTileset(
        candidate: PendingTileCandidate,
        nextDepth: number,
        signal: AbortSignal,
        budget: { remaining: number },
        visitedSubTilesets: Set<string>,
        allowEvictWhileLoading: boolean
    ): Promise<void> {
        if (this.disposed || this.abortController.signal.aborted || signal.aborted) return;

        const cached = this.getCachedSubTileset(candidate.uri);
        if (cached) {
            if (cached.asset?.copyright) {
                this.collectCopyright(cached.asset.copyright);
            }
            await this.traverseAndLoadTileset(
                cached,
                candidate.accumulatedTransform,
                candidate.gltfUpAxis,
                nextDepth,
                signal,
                budget,
                visitedSubTilesets,
                allowEvictWhileLoading
            );
            return;
        }

        if (this.inFlightUris.has(candidate.uri) || budget.remaining <= 0) return;
        this.inFlightUris.add(candidate.uri);
        try {
            const res = await coreAuthFetch(resolveProxyTileEndpoint(candidate.uri), {
                headers: this.buildHeaders(),
                signal,
            });
            if (
                !res.ok ||
                this.disposed ||
                this.abortController.signal.aborted ||
                signal.aborted
            ) {
                return;
            }
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            if (!ct.includes('json')) {
                const buf = await res.arrayBuffer();
                await this.mountTileBinaryBuffer(buf, candidate, signal);
                return;
            }
            const subDoc = (await res.json()) as TilesetDocument;
            this.setCachedSubTileset(candidate.uri, subDoc);
            if (subDoc.asset?.copyright) {
                this.collectCopyright(subDoc.asset.copyright);
            }
            await this.traverseAndLoadTileset(
                subDoc,
                candidate.accumulatedTransform,
                candidate.gltfUpAxis,
                nextDepth,
                signal,
                budget,
                visitedSubTilesets,
                allowEvictWhileLoading
            );
        } catch {
            // Sub-tileset abortado o inaccesible; continuar con el resto
        } finally {
            this.inFlightUris.delete(candidate.uri);
        }
    }

    private async fetchAndMountTileBinary(
        candidate: PendingTileCandidate,
        depth: number,
        signal: AbortSignal,
        budget: { remaining: number },
        visitedSubTilesets: Set<string>,
        allowEvictWhileLoading: boolean
    ): Promise<void> {
        if (this.disposed || this.abortController.signal.aborted || signal.aborted) return;
        const cachedDoc = this.getCachedSubTileset(candidate.uri);
        if (cachedDoc) {
            if (cachedDoc.asset?.copyright) {
                this.collectCopyright(cachedDoc.asset.copyright);
            }
            await this.traverseAndLoadTileset(
                cachedDoc,
                candidate.accumulatedTransform,
                candidate.gltfUpAxis,
                depth + 1,
                signal,
                budget,
                visitedSubTilesets,
                allowEvictWhileLoading
            );
            return;
        }
        try {
            const res = await coreAuthFetch(resolveProxyTileEndpoint(candidate.uri), {
                headers: this.buildHeaders(),
                signal,
            });
            if (
                !res.ok ||
                this.disposed ||
                this.abortController.signal.aborted ||
                signal.aborted
            ) {
                return;
            }
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            if (ct.includes('json')) {
                const subDoc = (await res.json()) as TilesetDocument;
                this.setCachedSubTileset(candidate.uri, subDoc);
                visitedSubTilesets.add(candidate.uri);
                if (subDoc.asset?.copyright) {
                    this.collectCopyright(subDoc.asset.copyright);
                }
                await this.traverseAndLoadTileset(
                    subDoc,
                    candidate.accumulatedTransform,
                    candidate.gltfUpAxis,
                    depth + 1,
                    signal,
                    budget,
                    visitedSubTilesets,
                    allowEvictWhileLoading
                );
                return;
            }
            const buf = await res.arrayBuffer();
            await this.mountTileBinaryBuffer(buf, candidate, signal);
        } catch {
            // Tile individual omitido de forma segura
        }
    }

    private async mountTileBinaryBuffer(
        buffer: ArrayBuffer,
        candidate: PendingTileCandidate,
        signal: AbortSignal
    ): Promise<void> {
        if (this.disposed || this.abortController.signal.aborted || signal.aborted) return;
        if (this.loadedMeshUris.has(candidate.uri)) return;
        const extracted = extractGltfFromTileBinary(buffer);
        if (!extracted) return;

        if (extracted.embeddedCopyright) {
            this.collectCopyright(extracted.embeddedCopyright);
        }

        let gltf: GLTF;
        try {
            gltf = await parseGlbBuffer(this.gltfLoader, extracted.glbBuffer);
        } catch {
            // Fallback graceful si el tile usa compresión Draco no disponible localmente
            return;
        }

        if (this.disposed || this.abortController.signal.aborted || signal.aborted) {
            disposeThreeObjectDeep(gltf.scene);
            return;
        }

        if (typeof gltf.asset?.copyright === 'string' && gltf.asset.copyright.trim()) {
            this.collectCopyright(gltf.asset.copyright);
        }

        const localMatrix = computeTileLocalTransformMatrix(
            this.frame,
            candidate.accumulatedTransform,
            extracted.rtcCenter,
            candidate.gltfUpAxis
        );

        const wrapper = new THREE.Group();
        wrapper.name = `tile-${this.activeTiles.length}`;
        wrapper.matrixAutoUpdate = false;
        wrapper.matrix.copy(localMatrix);
        wrapper.add(gltf.scene);

        const focusPoint = this.getCurrentFocusEcef();
        const candidateDistToFocus = distanceEcef(candidate.anchorEcef, focusPoint);

        // Si superamos el presupuesto de memoria, desalojar el tile más lejano al foco activo
        if (this.activeTiles.length >= this.options.maxActiveTiles) {
            let farthestIdx = -1;
            let farthestDist = -1;
            for (let i = 0; i < this.activeTiles.length; i++) {
                const d = distanceEcef(this.activeTiles[i].anchorEcef, focusPoint);
                this.activeTiles[i].distanceM = d;
                if (d > farthestDist) {
                    farthestDist = d;
                    farthestIdx = i;
                }
            }
            if (farthestIdx >= 0 && farthestDist > candidateDistToFocus) {
                const [evicted] = this.activeTiles.splice(farthestIdx, 1);
                this.tilesGroup.remove(evicted.object);
                disposeThreeObjectDeep(evicted.object);
                this.loadedMeshUris.delete(evicted.uri);
            } else {
                disposeThreeObjectDeep(wrapper);
                return;
            }
        }

        this.tilesGroup.add(wrapper);
        this.loadedMeshUris.add(candidate.uri);
        this.activeTiles.push({
            uri: candidate.uri,
            object: wrapper,
            distanceM: candidateDistToFocus,
            anchorEcef: candidate.anchorEcef,
        });

        // Anclar calibración vertical estrictamente al origen inicial (no mover tilesGroup al volar)
        this.calibrateVerticalOffsetIfNeeded(wrapper, candidate.distanceToOriginM);

        if (this.mode !== 'GOOGLE_3D_TILES') {
            this.mode = 'GOOGLE_3D_TILES';
            if (this.fallbackGroup) {
                this.rootGroup.remove(this.fallbackGroup);
                disposeThreeObjectDeep(this.fallbackGroup);
                this.fallbackGroup = null;
            }
        }

        this.emitStatus();
        this.options.onTilesUpdated?.();
    }

    /**
     * Calibra el desplazamiento vertical (ondulación geoidal WGS84 elipsoidal vs originAltM)
     * alineando la superficie fotorrealista cercana al plano y = 0 del marco ENU local.
     */
    private calibrateVerticalOffsetIfNeeded(
        tileWrapper: THREE.Object3D,
        distanceToSiteM: number
    ): void {
        if (this.disposed) return;
        const shouldAttempt =
            distanceToSiteM <= 180 ||
            (this.calibratedTerrainOffsetY === null && distanceToSiteM < 500);
        if (!shouldAttempt) return;
        if (this.terrainCalibrationQuality === 3) return;

        const currentGroupOffsetY = this.tilesGroup.position.y;
        this.tilesGroup.updateMatrixWorld(true);
        tileWrapper.updateMatrixWorld(true);

        const box = new THREE.Box3().setFromObject(tileWrapper);
        if (box.isEmpty()) return;

        const probePoints: Array<[number, number]> = [
            [0, 0],
            [30, 0],
            [-30, 0],
            [0, 30],
            [0, -30],
        ];
        const raycaster = new THREE.Raycaster();
        const downDir = new THREE.Vector3(0, -1, 0);
        const rayOriginY = box.max.y + 200;

        let sampledOffsetY: number | null = null;
        let sampleQuality: 0 | 1 | 2 | 3 = 0;

        for (let i = 0; i < probePoints.length; i++) {
            const [px, pz] = probePoints[i];
            raycaster.set(new THREE.Vector3(px, rayOriginY, pz), downDir);
            const hits = raycaster.intersectObject(tileWrapper, true);
            if (hits.length > 0 && Number.isFinite(hits[0].point.y)) {
                sampledOffsetY = hits[0].point.y - currentGroupOffsetY;
                sampleQuality = i === 0 ? 3 : 2;
                break;
            }
        }

        if (
            sampledOffsetY === null &&
            box.min.x <= 0 &&
            box.max.x >= 0 &&
            box.min.z <= 0 &&
            box.max.z >= 0
        ) {
            const avgY = (box.min.y + box.max.y) * 0.5;
            if (Number.isFinite(avgY)) {
                sampledOffsetY = avgY - currentGroupOffsetY;
                sampleQuality = 1;
            }
        }

        if (
            sampledOffsetY !== null &&
            sampleQuality > this.terrainCalibrationQuality &&
            Number.isFinite(sampledOffsetY) &&
            Math.abs(sampledOffsetY) <= 450
        ) {
            this.calibratedTerrainOffsetY = sampledOffsetY;
            this.terrainCalibrationQuality = sampleQuality;
            this.tilesGroup.position.y = -sampledOffsetY;
            this.tilesGroup.updateMatrixWorld(true);
        }
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.abortController.abort();
        if (this.refineAbortController) {
            this.refineAbortController.abort();
            this.refineAbortController = null;
        }
        this.refining = false;
        try {
            this.dracoLoader.dispose();
        } catch {
            // No-op
        }
        disposeThreeObjectDeep(this.rootGroup);
        this.tilesGroup.clear();
        this.rootGroup.clear();
        this.activeTiles.length = 0;
        this.loadedMeshUris.clear();
        this.inFlightUris.clear();
        this.subTilesetCache.clear();
        this.copyrights.clear();
        this.rootDoc = null;
        this.focusEcef = null;
        this.cameraEcef = null;
        this.calibratedTerrainOffsetY = null;
        this.terrainCalibrationQuality = 0;
    }
}
