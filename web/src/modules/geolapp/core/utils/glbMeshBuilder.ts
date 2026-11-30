/**
 * glbMeshBuilder — Generador Determinista de Mallas 3D glTF 2.0 (.glb) en Navegador
 *
 * Estándar GEOLAPP® / MINREPORT:
 *  - Puro navegador (`ArrayBuffer`, `DataView`, `Uint8Array`, `Float32Array`, `Uint16Array`).
 *  - Generación 100% determinista sin APIs binarias de servidor ni aleatoriedad no determinista.
 *  - Soporta las 5 geometrías operacionales de GEOLAPP® con cotas declaradas reales.
 *  - Tolerancia cero a dimensiones inventadas: retorna `null` si faltan cotas o son <= 0.
 *  - Calcula métricas TIN reales sobre la malla cerrada (`tinVolumeM3` por suma tetraédrica firmada,
 *    `surfaceAreaM2`, `vertexCount`, `triangleCount`, `boundingBoxM`, `rawUnindexedBytes`, `optimizedGlbBytes`).
 */

export interface GlbBoundingBoxM {
    widthX: number;
    heightY: number;
    depthZ: number;
}

export interface GlbMeshBuildResult {
    glbBuffer: ArrayBuffer;
    tinVolumeM3: number;
    surfaceAreaM2: number;
    vertexCount: number;
    triangleCount: number;
    boundingBoxM: GlbBoundingBoxM;
    rawUnindexedBytes: number;
    optimizedGlbBytes: number;
    geometryType: string;
}

export interface Point3DInput {
    x: number;
    y: number;
    z: number;
}

interface RawSurfaceMesh {
    positions: number[];
    indices: number[];
}

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION = 2;
const CHUNK_TYPE_JSON = 0x4e4f534a; // "JSON"
const CHUNK_TYPE_BIN = 0x004e4942; // "BIN\0"
const MAX_UINT16_VERTICES = 65535;

/** Color Cobre Industrial #C68346 convertido a espacio lineal glTF 2.0 */
const COPPER_LINEAR_RGBA: [number, number, number, number] = [0.56471, 0.22697, 0.06125, 1.0];

function align4(n: number): number {
    return (n + 3) & ~3;
}

function clamp(val: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, val));
}

function roundTo(val: number, decimals: number): number {
    if (!Number.isFinite(val)) return 0;
    const factor = Math.pow(10, decimals);
    return Math.round(val * factor) / factor;
}

function pushVertex(positions: number[], x: number, y: number, z: number): number {
    const idx = positions.length / 3;
    positions.push(x, y, z);
    return idx;
}

/**
 * Construye cono elíptico o tronco de cono elíptico cerrado y watertight (CCW exterior).
 */
function computeMeshMetricsAndNormals(
    positions: number[],
    indices: number[]
): {
    normals: Float32Array;
    tinVolumeM3: number;
    surfaceAreaM2: number;
    boundingBoxM: GlbBoundingBoxM;
    minPos: [number, number, number];
    maxPos: [number, number, number];
} {
    const vertexCount = positions.length / 3;
    const normals = new Float32Array(positions.length);

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i < vertexCount; i++) {
        const x = positions[i * 3];
        const y = positions[i * 3 + 1];
        const z = positions[i * 3 + 2];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
    }

    let signedVolSum6 = 0;
    let totalArea = 0;

    for (let t = 0; t < indices.length; t += 3) {
        const i0 = indices[t];
        const i1 = indices[t + 1];
        const i2 = indices[t + 2];

        const x0 = positions[i0 * 3];
        const y0 = positions[i0 * 3 + 1];
        const z0 = positions[i0 * 3 + 2];

        const x1 = positions[i1 * 3];
        const y1 = positions[i1 * 3 + 1];
        const z1 = positions[i1 * 3 + 2];

        const x2 = positions[i2 * 3];
        const y2 = positions[i2 * 3 + 1];
        const z2 = positions[i2 * 3 + 2];

        // v1 x v2 para volumen tetraédrico firmado: v0 . (v1 x v2) / 6
        const c12x = y1 * z2 - z1 * y2;
        const c12y = z1 * x2 - x1 * z2;
        const c12z = x1 * y2 - y1 * x2;
        signedVolSum6 += x0 * c12x + y0 * c12y + z0 * c12z;

        // Normal de cara ponderada por 2 * área: (v1 - v0) x (v2 - v0)
        const e1x = x1 - x0;
        const e1y = y1 - y0;
        const e1z = z1 - z0;
        const e2x = x2 - x0;
        const e2y = y2 - y0;
        const e2z = z2 - z0;

        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;

        const doubleArea = Math.sqrt(nx * nx + ny * ny + nz * nz);
        totalArea += 0.5 * doubleArea;

        normals[i0 * 3] += nx;
        normals[i0 * 3 + 1] += ny;
        normals[i0 * 3 + 2] += nz;

        normals[i1 * 3] += nx;
        normals[i1 * 3 + 1] += ny;
        normals[i1 * 3 + 2] += nz;

        normals[i2 * 3] += nx;
        normals[i2 * 3 + 1] += ny;
        normals[i2 * 3 + 2] += nz;
    }

    for (let i = 0; i < vertexCount; i++) {
        const idx = i * 3;
        const nx = normals[idx];
        const ny = normals[idx + 1];
        const nz = normals[idx + 2];
        const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (len > 1e-8) {
            normals[idx] = nx / len;
            normals[idx + 1] = ny / len;
            normals[idx + 2] = nz / len;
        } else {
            normals[idx] = 0;
            normals[idx + 1] = 1;
            normals[idx + 2] = 0;
        }
    }

    return {
        normals,
        tinVolumeM3: roundTo(Math.abs(signedVolSum6) / 6, 3),
        surfaceAreaM2: roundTo(totalArea, 3),
        boundingBoxM: {
            widthX: roundTo(maxX - minX, 3),
            heightY: roundTo(maxY - minY, 3),
            depthZ: roundTo(maxZ - minZ, 3),
        },
        minPos: [minX, minY, minZ],
        maxPos: [maxX, maxY, maxZ],
    };
}

function encodeGlbBinary(
    positions: Float32Array,
    normals: Float32Array,
    indices: Uint16Array,
    minPos: [number, number, number],
    maxPos: [number, number, number],
    meshName: string
): ArrayBuffer {
    const posByteLength = positions.length * 4;
    const normByteLength = normals.length * 4;
    const idxByteLength = indices.length * 2;
    const binRawLength = posByteLength + normByteLength + idxByteLength;
    const binPaddedLength = align4(binRawLength);

    const gltfJson = {
        asset: {
            version: '2.0',
            generator: 'MINREPORT-GEOLAPP-TIN-GLB-1.0',
        },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0, name: meshName }],
        meshes: [
            {
                name: meshName,
                primitives: [
                    {
                        attributes: {
                            POSITION: 0,
                            NORMAL: 1,
                        },
                        indices: 2,
                        material: 0,
                        mode: 4, // TRIANGLES
                    },
                ],
            },
        ],
        materials: [
            {
                name: 'CopperMineralSurface',
                pbrMetallicRoughness: {
                    baseColorFactor: COPPER_LINEAR_RGBA,
                    metallicFactor: 0.14,
                    roughnessFactor: 0.78,
                },
                doubleSided: false,
                extras: {
                    colorHex: '#C68346',
                },
            },
        ],
        buffers: [
            {
                byteLength: binPaddedLength,
            },
        ],
        bufferViews: [
            {
                buffer: 0,
                byteOffset: 0,
                byteLength: posByteLength,
                target: 34962, // ARRAY_BUFFER
            },
            {
                buffer: 0,
                byteOffset: posByteLength,
                byteLength: normByteLength,
                target: 34962, // ARRAY_BUFFER
            },
            {
                buffer: 0,
                byteOffset: posByteLength + normByteLength,
                byteLength: idxByteLength,
                target: 34963, // ELEMENT_ARRAY_BUFFER
            },
        ],
        accessors: [
            {
                bufferView: 0,
                componentType: 5126, // FLOAT
                count: positions.length / 3,
                type: 'VEC3',
                min: [minPos[0], minPos[1], minPos[2]],
                max: [maxPos[0], maxPos[1], maxPos[2]],
            },
            {
                bufferView: 1,
                componentType: 5126, // FLOAT
                count: normals.length / 3,
                type: 'VEC3',
            },
            {
                bufferView: 2,
                componentType: 5123, // UNSIGNED_SHORT
                count: indices.length,
                type: 'SCALAR',
            },
        ],
    };

    const jsonBytesRaw = new TextEncoder().encode(JSON.stringify(gltfJson));
    const jsonPaddedLength = align4(jsonBytesRaw.length);

    const totalLength = 12 + 8 + jsonPaddedLength + 8 + binPaddedLength;
    const buffer = new ArrayBuffer(totalLength);
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);

    // Cabecera glTF 2.0 (12 bytes little-endian)
    view.setUint32(0, GLB_MAGIC, true);
    view.setUint32(4, GLB_VERSION, true);
    view.setUint32(8, totalLength, true);

    // Chunk 0: JSON (relleno 0x20)
    const jsonHeaderOffset = 12;
    view.setUint32(jsonHeaderOffset, jsonPaddedLength, true);
    view.setUint32(jsonHeaderOffset + 4, CHUNK_TYPE_JSON, true);
    const jsonDataOffset = jsonHeaderOffset + 8;
    bytes.set(jsonBytesRaw, jsonDataOffset);
    for (let i = jsonBytesRaw.length; i < jsonPaddedLength; i++) {
        bytes[jsonDataOffset + i] = 0x20;
    }

    // Chunk 1: BIN (relleno 0x00)
    const binHeaderOffset = jsonDataOffset + jsonPaddedLength;
    view.setUint32(binHeaderOffset, binPaddedLength, true);
    view.setUint32(binHeaderOffset + 4, CHUNK_TYPE_BIN, true);
    let cursor = binHeaderOffset + 8;

    for (let i = 0; i < positions.length; i++) {
        view.setFloat32(cursor, positions[i], true);
        cursor += 4;
    }
    for (let i = 0; i < normals.length; i++) {
        view.setFloat32(cursor, normals[i], true);
        cursor += 4;
    }
    for (let i = 0; i < indices.length; i++) {
        view.setUint16(cursor, indices[i], true);
        cursor += 2;
    }
    // El padding final 0x00 queda garantizado por la inicialización en cero de ArrayBuffer

    return buffer;
}

function interpolateIdwElevation(
    gx: number,
    gy: number,
    refPoints: Point3DInput[],
    kNearest: number
): number {
    let exactSum = 0;
    let exactCount = 0;

    const k = Math.min(kNearest, refPoints.length);
    const bestD2 = new Float64Array(k);
    const bestZ = new Float64Array(k);
    bestD2.fill(Infinity);
    let filled = 0;
    let maxIdx = 0;
    let maxD2 = Infinity;

    for (let i = 0; i < refPoints.length; i++) {
        const pt = refPoints[i];
        const dx = gx - pt.x;
        const dy = gy - pt.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < 1e-12) {
            exactSum += pt.z;
            exactCount++;
            continue;
        }
        if (exactCount > 0) continue;

        if (filled < k) {
            bestD2[filled] = d2;
            bestZ[filled] = pt.z;
            filled++;
            if (filled === k) {
                maxIdx = 0;
                maxD2 = bestD2[0];
                for (let j = 1; j < k; j++) {
                    if (bestD2[j] > maxD2) {
                        maxD2 = bestD2[j];
                        maxIdx = j;
                    }
                }
            }
        } else if (d2 < maxD2) {
            bestD2[maxIdx] = d2;
            bestZ[maxIdx] = pt.z;
            maxIdx = 0;
            maxD2 = bestD2[0];
            for (let j = 1; j < k; j++) {
                if (bestD2[j] > maxD2) {
                    maxD2 = bestD2[j];
                    maxIdx = j;
                }
            }
        }
    }

    if (exactCount > 0) {
        return exactSum / exactCount;
    }

    let weightSum = 0;
    let weightedZSum = 0;
    for (let j = 0; j < filled; j++) {
        const w = 1 / bestD2[j];
        weightSum += w;
        weightedZSum += w * bestZ[j];
    }

    return weightSum > 0 ? weightedZSum / weightSum : 0;
}

/**
 * Construye una malla 3D cerrada glTF 2.0 (`.glb`) en espacio Y-up desde una nube de puntos 3D reales
 * (`x = Este`, `y = Norte`, `z = Elevación`) mediante proyección heightfield 2.5D e interpolación IDW determinista.
 */
export function buildPointCloudHeightfieldGlbMesh(
    points: Point3DInput[],
    options?: { gridSize?: number; baseElevationM?: number; name?: string }
): GlbMeshBuildResult | null {
    if (!Array.isArray(points) || points.length === 0) return null;

    const validPoints: Point3DInput[] = [];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        if (
            !pt ||
            typeof pt.x !== 'number' ||
            !Number.isFinite(pt.x) ||
            typeof pt.y !== 'number' ||
            !Number.isFinite(pt.y) ||
            typeof pt.z !== 'number' ||
            !Number.isFinite(pt.z)
        ) {
            continue;
        }
        validPoints.push(pt);
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
        if (pt.z < minZ) minZ = pt.z;
        if (pt.z > maxZ) maxZ = pt.z;
    }

    if (validPoints.length < 4) return null;

    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const baseZ =
        typeof options?.baseElevationM === 'number' && Number.isFinite(options.baseElevationM)
            ? options.baseElevationM
            : minZ;
    const relief = maxZ - baseZ;

    if (spanX <= 0.01 || spanY <= 0.01 || relief <= 0.005) {
        return null;
    }

    let gridN =
        typeof options?.gridSize === 'number' && Number.isFinite(options.gridSize)
            ? clamp(Math.round(options.gridSize), 4, 64)
            : clamp(Math.round(Math.sqrt(validPoints.length) * 2), 4, 64);

    const estimateVertices = (n: number): number => n * n + 4 * n * 2 + (1 + 4 * (n - 1));
    while (estimateVertices(gridN) > MAX_UINT16_VERTICES && gridN > 4) {
        gridN--;
    }

    // Consolidación espacial determinista por celda cuando hay > 2048 puntos para mantener IDW rápido
    let refPoints: Point3DInput[] = validPoints;
    if (validPoints.length > 2048) {
        const cellCount = gridN * gridN;
        const sumX = new Float64Array(cellCount);
        const sumY = new Float64Array(cellCount);
        const sumZ = new Float64Array(cellCount);
        const counts = new Uint32Array(cellCount);

        for (let i = 0; i < validPoints.length; i++) {
            const pt = validPoints[i];
            const c = Math.min(gridN - 1, Math.max(0, Math.floor(((pt.x - minX) / spanX) * (gridN - 1) + 0.5)));
            const r = Math.min(gridN - 1, Math.max(0, Math.floor(((pt.y - minY) / spanY) * (gridN - 1) + 0.5)));
            const cellIdx = r * gridN + c;
            sumX[cellIdx] += pt.x;
            sumY[cellIdx] += pt.y;
            sumZ[cellIdx] += pt.z;
            counts[cellIdx] += 1;
        }

        const binned: Point3DInput[] = [];
        for (let idx = 0; idx < cellCount; idx++) {
            const cnt = counts[idx];
            if (cnt > 0) {
                binned.push({
                    x: sumX[idx] / cnt,
                    y: sumY[idx] / cnt,
                    z: sumZ[idx] / cnt,
                });
            }
        }
        if (binned.length >= 4) {
            refPoints = binned;
        }
    }

    const centerE = (minX + maxX) * 0.5;
    const centerN = (minY + maxY) * 0.5;

    const xCoords = new Float64Array(gridN);
    const zCoords = new Float64Array(gridN);
    const heightGrid = new Float64Array(gridN * gridN);

    for (let col = 0; col < gridN; col++) {
        const e = minX + (col / (gridN - 1)) * spanX;
        xCoords[col] = e - centerE;
    }
    for (let row = 0; row < gridN; row++) {
        const n = minY + (row / (gridN - 1)) * spanY;
        zCoords[row] = -(n - centerN);
    }

    let maxGridHeight = 0;
    for (let row = 0; row < gridN; row++) {
        const gy = minY + (row / (gridN - 1)) * spanY;
        for (let col = 0; col < gridN; col++) {
            const gx = minX + (col / (gridN - 1)) * spanX;
            const zInterp = interpolateIdwElevation(gx, gy, refPoints, 16);
            const h = Math.max(0, zInterp - baseZ);
            heightGrid[row * gridN + col] = h;
            if (h > maxGridHeight) maxGridHeight = h;
        }
    }

    if (maxGridHeight <= 0.005) {
        return null;
    }

    const positions: number[] = [];
    const indices: number[] = [];

    // 1. Superficie superior heightfield (+Y arriba)
    const topStart = positions.length / 3;
    for (let row = 0; row < gridN; row++) {
        const z = zCoords[row];
        for (let col = 0; col < gridN; col++) {
            pushVertex(positions, xCoords[col], heightGrid[row * gridN + col], z);
        }
    }
    for (let row = 0; row < gridN - 1; row++) {
        for (let col = 0; col < gridN - 1; col++) {
            const p00 = topStart + row * gridN + col;
            const p01 = p00 + 1;
            const p10 = p00 + gridN;
            const p11 = p10 + 1;
            indices.push(p00, p01, p11);
            indices.push(p00, p11, p10);
        }
    }

    // 2. Faldones laterales hacia y = 0 (aristas separadas para normales limpias y volumen watertight)
    // 2a. Sur (row = 0, normal +Z)
    const southStart = positions.length / 3;
    for (let col = 0; col < gridN; col++) {
        const x = xCoords[col];
        const z = zCoords[0];
        pushVertex(positions, x, heightGrid[col], z);
        pushVertex(positions, x, 0, z);
    }
    for (let col = 0; col < gridN - 1; col++) {
        const t0 = southStart + col * 2;
        const b0 = t0 + 1;
        const t1 = t0 + 2;
        const b1 = t0 + 3;
        indices.push(t0, b0, b1);
        indices.push(t0, b1, t1);
    }

    // 2b. Norte (row = gridN - 1, normal -Z)
    const northStart = positions.length / 3;
    const northRowOffset = (gridN - 1) * gridN;
    for (let col = 0; col < gridN; col++) {
        const x = xCoords[col];
        const z = zCoords[gridN - 1];
        pushVertex(positions, x, heightGrid[northRowOffset + col], z);
        pushVertex(positions, x, 0, z);
    }
    for (let col = 0; col < gridN - 1; col++) {
        const t0 = northStart + col * 2;
        const b0 = t0 + 1;
        const t1 = t0 + 2;
        const b1 = t0 + 3;
        indices.push(t0, t1, b1);
        indices.push(t0, b1, b0);
    }

    // 2c. Este (col = gridN - 1, normal +X)
    const eastStart = positions.length / 3;
    for (let row = 0; row < gridN; row++) {
        const x = xCoords[gridN - 1];
        const z = zCoords[row];
        pushVertex(positions, x, heightGrid[row * gridN + (gridN - 1)], z);
        pushVertex(positions, x, 0, z);
    }
    for (let row = 0; row < gridN - 1; row++) {
        const t0 = eastStart + row * 2;
        const b0 = t0 + 1;
        const t1 = t0 + 2;
        const b1 = t0 + 3;
        indices.push(t0, b0, b1);
        indices.push(t0, b1, t1);
    }

    // 2d. Oeste (col = 0, normal -X)
    const westStart = positions.length / 3;
    for (let row = 0; row < gridN; row++) {
        const x = xCoords[0];
        const z = zCoords[row];
        pushVertex(positions, x, heightGrid[row * gridN], z);
        pushVertex(positions, x, 0, z);
    }
    for (let row = 0; row < gridN - 1; row++) {
        const t0 = westStart + row * 2;
        const b0 = t0 + 1;
        const t1 = t0 + 2;
        const b1 = t0 + 3;
        indices.push(t0, t1, b1);
        indices.push(t0, b1, b0);
    }

    // 3. Tapa basal cerrada en y = 0 (normal -Y) compartiendo vértices perimetrales exactos
    const botCenter = pushVertex(positions, 0, 0, 0);
    const ringStart = positions.length / 3;
    for (let col = 0; col < gridN - 1; col++) {
        pushVertex(positions, xCoords[col], 0, zCoords[0]);
    }
    for (let row = 0; row < gridN - 1; row++) {
        pushVertex(positions, xCoords[gridN - 1], 0, zCoords[row]);
    }
    for (let col = gridN - 1; col >= 1; col--) {
        pushVertex(positions, xCoords[col], 0, zCoords[gridN - 1]);
    }
    for (let row = gridN - 1; row >= 1; row--) {
        pushVertex(positions, xCoords[0], 0, zCoords[row]);
    }
    const perimCount = 4 * (gridN - 1);
    for (let k = 0; k < perimCount; k++) {
        const nextK = (k + 1) % perimCount;
        indices.push(botCenter, ringStart + nextK, ringStart + k);
    }

    const vertexCount = positions.length / 3;
    if (vertexCount > MAX_UINT16_VERTICES) {
        return null;
    }

    const triangleCount = indices.length / 3;
    const { normals, tinVolumeM3, surfaceAreaM2, boundingBoxM, minPos, maxPos } =
        computeMeshMetricsAndNormals(positions, indices);

    if (tinVolumeM3 <= 0) {
        return null;
    }

    const posArray = new Float32Array(positions);
    const idxArray = new Uint16Array(indices);
    const glbBuffer = encodeGlbBinary(
        posArray,
        normals,
        idxArray,
        minPos,
        maxPos,
        options?.name || 'PointCloudHeightfield'
    );

    return {
        glbBuffer,
        tinVolumeM3,
        surfaceAreaM2,
        vertexCount,
        triangleCount,
        boundingBoxM,
        rawUnindexedBytes: triangleCount * 3 * 24,
        optimizedGlbBytes: glbBuffer.byteLength,
        geometryType: 'POINT_CLOUD_HEIGHTFIELD_2_5D',
    };
}
