/**
 * MINREPORT · ACOPIOS 4.0.0 — Detector Pasivo AprilTag + Calibración Métrica Multi-Vista
 *
 * 100% TypeScript determinista para Cloud Run (`southamerica-west1`, Ley N° 21.719).
 * Soporta familias oficiales:
 *  - `tag36h11` (grilla 8×8 con 36 bits internos, tolerancia Hamming <= 1 bit)
 *  - `tag16h5`  (grilla 6×6 con 16 bits internos, coincidencia exacta 0 bits)
 *
 * Modalidades métricas:
 *  - Barra Dual (`dualTagBarDistanceM`, default 1.00 m entre 2 IDs distintos)
 *  - Placa Única (`singleTagSizeM`, default 0.30 m sobre sus 4 aristas trianguladas)
 */

export interface AprilTagScaleDetectionResult {
    detected: boolean;
    tagFamily: '36h11' | '16h5';
    tagCount: number;
    detectedTagIds: number[];
    referencePhysicalDistanceM: number;
    reconstructedDistanceM: number;
    scaleFactor: number;
    confidence: number;
    reprojectionErrorPx: number;
    evidenceKeyframeIndices: number[];
}

export interface DecodedKeyframeLuma {
    index: number;
    width: number;
    height: number;
    luma: Uint8Array;
    pose: {
        tx: number;
        ty: number;
        tz: number;
        qx: number;
        qy: number;
        qz: number;
        qw: number;
        r?: number[];
        t?: [number, number, number];
    };
    intrinsics: {
        fx: number;
        fy: number;
        cx: number;
        cy: number;
        widthPx: number;
        heightPx: number;
    };
}

export interface Point2D {
    x: number;
    y: number;
}

export interface Point3D {
    x: number;
    y: number;
    z: number;
}

export interface AprilTag2DDetection {
    family: '36h11' | '16h5';
    id: number;
    hamming: number;
    decisionMargin: number;
    corners: [Point2D, Point2D, Point2D, Point2D];
    center: Point2D;
}

// Códigos oficiales AprilRobotics/apriltag `tag36h11` (IDs 0..29)
export const TAG36H11_CODES: readonly bigint[] = [
    0x0000000d7e00984bn,
    0x0000000dda664ca7n,
    0x0000000dc4a1c821n,
    0x0000000e17b470e9n,
    0x0000000ef91d01b1n,
    0x0000000f429cdd73n,
    0x000000005da29225n,
    0x00000001106cba43n,
    0x0000000223bed79dn,
    0x000000021f51213cn,
    0x000000033eb19ca6n,
    0x00000003f76eb0f8n,
    0x0000000469a97414n,
    0x000000045dcfe0b0n,
    0x00000004a6465f72n,
    0x000000051801db96n,
    0x00000005eb946b4en,
    0x000000068a7cc2ecn,
    0x00000006f0ba2652n,
    0x000000078765559dn,
    0x000000087b83d129n,
    0x000000086cc4a5c5n,
    0x00000008b64df90fn,
    0x00000009c577b611n,
    0x0000000a3810f2f5n,
    0x0000000af4d75b83n,
    0x0000000b59a03fefn,
    0x0000000bb1096f85n,
    0x0000000d1b92fc76n,
    0x0000000d0dd509d2n,
];

const TAG36H11_BIT_X: readonly number[] = [
    1, 2, 3, 4, 5, 2, 3, 4, 3,
    6, 6, 6, 6, 6, 5, 5, 5, 4,
    6, 5, 4, 3, 2, 5, 4, 3, 4,
    1, 1, 1, 1, 1, 2, 2, 2, 3,
];

const TAG36H11_BIT_Y: readonly number[] = [
    1, 1, 1, 1, 1, 2, 2, 2, 3,
    1, 2, 3, 4, 5, 2, 3, 4, 3,
    6, 6, 6, 6, 6, 5, 5, 5, 4,
    6, 5, 4, 3, 2, 5, 4, 3, 4,
];

// Códigos oficiales AprilRobotics/apriltag `tag16h5` (IDs 0..29)
export const TAG16H5_CODES: readonly number[] = [
    0x27c8, 0x31b6, 0x3859, 0x569c, 0x6c76,
    0x7ddb, 0xaf09, 0xf5a1, 0xfb8b, 0x1cb9,
    0x28ca, 0xe8dc, 0x1426, 0x5770, 0x9253,
    0xb702, 0x063a, 0x8f34, 0xb4c0, 0x51ec,
    0xe6f0, 0x5fa4, 0xdd43, 0x1aaa, 0xe62f,
    0x6dbc, 0xb6eb, 0xde10, 0x154d, 0xb57a,
];

const TAG16H5_BIT_X: readonly number[] = [
    1, 2, 3, 2,
    4, 4, 4, 3,
    4, 3, 2, 3,
    1, 1, 1, 2,
];

const TAG16H5_BIT_Y: readonly number[] = [
    1, 1, 1, 2,
    1, 2, 3, 2,
    4, 4, 4, 3,
    4, 3, 2, 3,
];

function popcountBigInt36(val: bigint): number {
    let x = val & 0xfffffffffn;
    let count = 0;
    while (x !== 0n) {
        x &= x - 1n;
        count++;
    }
    return count;
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Genera el patrón oficial `luma` (0 = negro, 255 = blanco) para pruebas deterministas
 * y renderización sintética de Mira/Placa AprilTag (`36h11` o `16h5`).
 */
export function renderAprilTagPattern(
    tagId: number,
    family: '36h11' | '16h5' = '36h11',
    options?: { cellSizePx?: number; quietZoneCells?: number }
): { width: number; height: number; luma: Uint8Array; borderGridSize: number } {
    const borderGridSize = family === '36h11' ? 8 : 6;
    const cellSizePx = Math.max(1, Math.round(options?.cellSizePx ?? 16));
    const quietZoneCells = Math.max(0, Math.round(options?.quietZoneCells ?? 1));

    const grid = new Uint8Array(borderGridSize * borderGridSize); // 0 = negro, 255 = blanco
    // Borde negro completo en anillo exterior (0 y borderGridSize - 1 ya quedan en 0)

    if (family === '36h11') {
        const safeId = ((tagId % TAG36H11_CODES.length) + TAG36H11_CODES.length) % TAG36H11_CODES.length;
        const code = TAG36H11_CODES[safeId];
        for (let i = 0; i < 36; i++) {
            const bit = (code >> BigInt(35 - i)) & 1n;
            const gx = TAG36H11_BIT_X[i];
            const gy = TAG36H11_BIT_Y[i];
            grid[gy * borderGridSize + gx] = bit === 1n ? 255 : 0;
        }
    } else {
        const safeId = ((tagId % TAG16H5_CODES.length) + TAG16H5_CODES.length) % TAG16H5_CODES.length;
        const code = TAG16H5_CODES[safeId];
        for (let i = 0; i < 16; i++) {
            const bit = (code >> (15 - i)) & 1;
            const gx = TAG16H5_BIT_X[i];
            const gy = TAG16H5_BIT_Y[i];
            grid[gy * borderGridSize + gx] = bit === 1 ? 255 : 0;
        }
    }

    const totalCells = borderGridSize + 2 * quietZoneCells;
    const width = totalCells * cellSizePx;
    const height = totalCells * cellSizePx;
    const luma = new Uint8Array(width * height);
    luma.fill(255);

    for (let gy = 0; gy < borderGridSize; gy++) {
        for (let gx = 0; gx < borderGridSize; gx++) {
            const val = grid[gy * borderGridSize + gx];
            if (val === 255) continue;
            const x0 = (gx + quietZoneCells) * cellSizePx;
            const y0 = (gy + quietZoneCells) * cellSizePx;
            for (let dy = 0; dy < cellSizePx; dy++) {
                const rowOff = (y0 + dy) * width + x0;
                for (let dx = 0; dx < cellSizePx; dx++) {
                    luma[rowOff + dx] = 0;
                }
            }
        }
    }

    return { width, height, luma, borderGridSize };
}

/**
 * Binarización adaptativa por bloques (estilo AprilTag tile min/max) -> máscara oscura `1` / clara `0`.
 */
function adaptiveThresholdDarkMask(luma: Uint8Array, width: number, height: number): Uint8Array {
    const tile = 4;
    const tw = Math.ceil(width / tile);
    const th = Math.ceil(height / tile);
    const tMin = new Uint8Array(tw * th);
    const tMax = new Uint8Array(tw * th);
    tMin.fill(255);
    tMax.fill(0);

    for (let ty = 0; ty < th; ty++) {
        const y0 = ty * tile;
        const y1 = Math.min(height, y0 + tile);
        for (let tx = 0; tx < tw; tx++) {
            const x0 = tx * tile;
            const x1 = Math.min(width, x0 + tile);
            let mn = 255;
            let mx = 0;
            for (let y = y0; y < y1; y++) {
                const row = y * width;
                for (let x = x0; x < x1; x++) {
                    const v = luma[row + x];
                    if (v < mn) mn = v;
                    if (v > mx) mx = v;
                }
            }
            const tIdx = ty * tw + tx;
            tMin[tIdx] = mn;
            tMax[tIdx] = mx;
        }
    }

    const wMin = new Uint8Array(tw * th);
    const wMax = new Uint8Array(tw * th);
    const rad = 3; // 7x7 tiles (~28x28 px)
    for (let ty = 0; ty < th; ty++) {
        const ny0 = Math.max(0, ty - rad);
        const ny1 = Math.min(th - 1, ty + rad);
        for (let tx = 0; tx < tw; tx++) {
            const nx0 = Math.max(0, tx - rad);
            const nx1 = Math.min(tw - 1, tx + rad);
            let mn = 255;
            let mx = 0;
            for (let ny = ny0; ny <= ny1; ny++) {
                const row = ny * tw;
                for (let nx = nx0; nx <= nx1; nx++) {
                    const vMin = tMin[row + nx];
                    const vMax = tMax[row + nx];
                    if (vMin < mn) mn = vMin;
                    if (vMax > mx) mx = vMax;
                }
            }
            const tIdx = ty * tw + tx;
            wMin[tIdx] = mn;
            wMax[tIdx] = mx;
        }
    }

    const mask = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        const ty = y >> 2;
        const row = y * width;
        const tRow = ty * tw;
        for (let x = 0; x < width; x++) {
            const tIdx = tRow + (x >> 2);
            const mn = wMin[tIdx];
            const mx = wMax[tIdx];
            if (mx - mn < 20) continue;
            const thr = (mn + mx) * 0.5;
            if (luma[row + x] < thr) {
                mask[row + x] = 1;
            }
        }
    }
    return mask;
}

/**
 * Etiquetado de componentes 4-conexos + extracción de perímetro para candidatos cuadrangulares.
 */
function extractDarkComponents(
    mask: Uint8Array,
    width: number,
    height: number
): Array<{ boundary: Point2D[]; area: number }> {
    const total = width * height;
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total);
    const results: Array<{ boundary: Point2D[]; area: number }> = [];

    for (let start = 0; start < total; start++) {
        if (mask[start] === 0 || visited[start] === 1) continue;

        let head = 0;
        let tail = 0;
        queue[tail++] = start;
        visited[start] = 1;

        let minX = width;
        let maxX = -1;
        let minY = height;
        let maxY = -1;
        const boundary: Point2D[] = [];

        while (head < tail) {
            const p = queue[head++];
            const x = p % width;
            const y = (p - x) / width;

            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;

            let isBoundary = x === 0 || x === width - 1 || y === 0 || y === height - 1;

            if (x > 0) {
                const n = p - 1;
                if (mask[n] === 1) {
                    if (visited[n] === 0) {
                        visited[n] = 1;
                        queue[tail++] = n;
                    }
                } else {
                    isBoundary = true;
                }
            }
            if (x + 1 < width) {
                const n = p + 1;
                if (mask[n] === 1) {
                    if (visited[n] === 0) {
                        visited[n] = 1;
                        queue[tail++] = n;
                    }
                } else {
                    isBoundary = true;
                }
            }
            if (y > 0) {
                const n = p - width;
                if (mask[n] === 1) {
                    if (visited[n] === 0) {
                        visited[n] = 1;
                        queue[tail++] = n;
                    }
                } else {
                    isBoundary = true;
                }
            }
            if (y + 1 < height) {
                const n = p + width;
                if (mask[n] === 1) {
                    if (visited[n] === 0) {
                        visited[n] = 1;
                        queue[tail++] = n;
                    }
                } else {
                    isBoundary = true;
                }
            }

            if (isBoundary) {
                boundary.push({ x: x + 0.5, y: y + 0.5 });
            }
        }

        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        const aspect = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh));
        const rectFill = tail / Math.max(1, bw * bh);
        if (
            tail >= 96 &&
            bw >= 14 &&
            bh >= 14 &&
            aspect <= 4.2 &&
            rectFill >= 0.22 &&
            bw <= width * 0.85 &&
            bh <= height * 0.85 &&
            boundary.length >= 16
        ) {
            results.push({ boundary, area: tail });
        }
    }

    return results;
}

function cross2D(o: Point2D, a: Point2D, b: Point2D): number {
    return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function convexHull2D(pts: Point2D[]): Point2D[] {
    if (pts.length < 4) return pts.slice();
    const sorted = pts.slice().sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
    const lower: Point2D[] = [];
    for (const p of sorted) {
        while (lower.length >= 2 && cross2D(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
            lower.pop();
        }
        lower.push(p);
    }
    const upper: Point2D[] = [];
    for (let i = sorted.length - 1; i >= 0; i--) {
        const p = sorted[i];
        while (upper.length >= 2 && cross2D(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
            upper.pop();
        }
        upper.push(p);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
}

function fitQuadFromHull(hullInput: Point2D[]): [Point2D, Point2D, Point2D, Point2D] | null {
    if (hullInput.length < 4) return null;
    const poly = hullInput.slice();
    while (poly.length > 4) {
        let minArea = Infinity;
        let minIdx = -1;
        const n = poly.length;
        for (let i = 0; i < n; i++) {
            const prev = poly[(i - 1 + n) % n];
            const curr = poly[i];
            const next = poly[(i + 1) % n];
            const area2 = Math.abs(cross2D(prev, curr, next));
            if (area2 < minArea) {
                minArea = area2;
                minIdx = i;
            }
        }
        if (minIdx < 0) break;
        poly.splice(minIdx, 1);
    }
    if (poly.length !== 4) return null;

    // Asegurar orientación horaria en espacio imagen (x derecha, y abajo => área > 0 con cross)
    let signedArea2 = 0;
    for (let i = 0; i < 4; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % 4];
        signedArea2 += a.x * b.y - b.x * a.y;
    }
    if (signedArea2 < 0) {
        return [poly[0], poly[3], poly[2], poly[1]];
    }
    return [poly[0], poly[1], poly[2], poly[3]];
}

function sampleLumaBilinear(luma: Uint8Array, width: number, height: number, x: number, y: number): number {
    const cx = clamp(x, 0, width - 1.001);
    const cy = clamp(y, 0, height - 1.001);
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    const x1 = Math.min(width - 1, x0 + 1);
    const y1 = Math.min(height - 1, y0 + 1);
    const fx = cx - x0;
    const fy = cy - y0;
    const v00 = luma[y0 * width + x0];
    const v10 = luma[y0 * width + x1];
    const v01 = luma[y1 * width + x0];
    const v11 = luma[y1 * width + x1];
    return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
}

function fitLine2D(pts: Point2D[]): { nx: number; ny: number; d: number } | null {
    if (pts.length < 3) return null;
    let mx = 0;
    let my = 0;
    for (const p of pts) {
        mx += p.x;
        my += p.y;
    }
    mx /= pts.length;
    my /= pts.length;

    let cxx = 0;
    let cxy = 0;
    let cyy = 0;
    for (const p of pts) {
        const dx = p.x - mx;
        const dy = p.y - my;
        cxx += dx * dx;
        cxy += dx * dy;
        cyy += dy * dy;
    }
    // Autovector menor de [[cxx, cxy], [cxy, cyy]]
    const trace = cxx + cyy;
    const det = cxx * cyy - cxy * cxy;
    const disc = Math.sqrt(Math.max(0, trace * trace * 0.25 - det));
    const lambdaMin = trace * 0.5 - disc;
    let nx = -cxy;
    let ny = cxx - lambdaMin;
    if (Math.hypot(nx, ny) < 1e-9) {
        nx = cyy - lambdaMin;
        ny = -cxy;
    }
    const len = Math.hypot(nx, ny);
    if (len < 1e-9) return null;
    nx /= len;
    ny /= len;
    return { nx, ny, d: -(nx * mx + ny * my) };
}

function intersectLines2D(
    l1: { nx: number; ny: number; d: number },
    l2: { nx: number; ny: number; d: number }
): Point2D | null {
    const det = l1.nx * l2.ny - l2.nx * l1.ny;
    if (Math.abs(det) < 1e-6) return null;
    const x = (l1.ny * l2.d - l2.ny * l1.d) / det;
    const y = (l2.nx * l1.d - l1.nx * l2.d) / det;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y };
}

function refineQuadCornersSubpixel(
    luma: Uint8Array,
    width: number,
    height: number,
    quad: [Point2D, Point2D, Point2D, Point2D]
): [Point2D, Point2D, Point2D, Point2D] {
    const lines: Array<{ nx: number; ny: number; d: number } | null> = [null, null, null, null];
    for (let e = 0; e < 4; e++) {
        const a = quad[e];
        const b = quad[(e + 1) % 4];
        const ex = b.x - a.x;
        const ey = b.y - a.y;
        const elen = Math.hypot(ex, ey);
        if (elen < 10) return quad;
        // Para orden horario (x derecha, y abajo), normal hacia afuera (lado blanco) es (ey/elen, -ex/elen)
        const outNx = ey / elen;
        const outNy = -ex / elen;
        const samples: Point2D[] = [];
        const numSamples = 12;
        for (let i = 0; i < numSamples; i++) {
            const t = 0.14 + (0.72 * i) / (numSamples - 1);
            const px = a.x + ex * t;
            const py = a.y + ey * t;
            let bestGrad = -Infinity;
            let bestS = 0;
            const sOffsets = [-2.5, -2.0, -1.5, -1.0, -0.5, 0, 0.5, 1.0, 1.5, 2.0, 2.5];
            const grads = new Float64Array(sOffsets.length);
            let bestIdx = -1;
            for (let k = 0; k < sOffsets.length; k++) {
                const s = sOffsets[k];
                const sx = px + outNx * s;
                const sy = py + outNy * s;
                const vOut = sampleLumaBilinear(luma, width, height, sx + outNx, sy + outNy);
                const vIn = sampleLumaBilinear(luma, width, height, sx - outNx, sy - outNy);
                const g = vOut - vIn; // transición negro -> blanco hacia afuera
                grads[k] = g;
                if (g > bestGrad) {
                    bestGrad = g;
                    bestIdx = k;
                    bestS = s;
                }
            }
            if (bestGrad > 12 && bestIdx >= 0) {
                let subS = bestS;
                if (bestIdx > 0 && bestIdx < sOffsets.length - 1) {
                    const gL = grads[bestIdx - 1];
                    const gC = grads[bestIdx];
                    const gR = grads[bestIdx + 1];
                    const denom = 2 * (gL - 2 * gC + gR);
                    if (Math.abs(denom) > 1e-4) {
                        subS += clamp((0.5 * (gL - gR)) / denom, -0.5, 0.5);
                    }
                }
                samples.push({ x: px + outNx * subS, y: py + outNy * subS });
            }
        }
        lines[e] = fitLine2D(samples);
    }

    const out: Point2D[] = [];
    for (let i = 0; i < 4; i++) {
        const lPrev = lines[(i + 3) % 4];
        const lCurr = lines[i];
        if (!lPrev || !lCurr) return quad;
        const inter = intersectLines2D(lPrev, lCurr);
        if (!inter || Math.hypot(inter.x - quad[i].x, inter.y - quad[i].y) > 3.5) {
            return quad;
        }
        out.push(inter);
    }
    return [out[0], out[1], out[2], out[3]];
}

function validateQuadGeometry(quad: [Point2D, Point2D, Point2D, Point2D], compArea: number): boolean {
    let area2 = 0;
    const lens: number[] = [];
    for (let i = 0; i < 4; i++) {
        const a = quad[i];
        const b = quad[(i + 1) % 4];
        const c = quad[(i + 2) % 4];
        area2 += a.x * b.y - b.x * a.y;
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len < 10) return false;
        lens.push(len);

        const v1x = a.x - b.x;
        const v1y = a.y - b.y;
        const v2x = c.x - b.x;
        const v2y = c.y - b.y;
        const n1 = Math.hypot(v1x, v1y);
        const n2 = Math.hypot(v2x, v2y);
        if (n1 < 1e-6 || n2 < 1e-6) return false;
        const cosA = clamp((v1x * v2x + v1y * v2y) / (n1 * n2), -1, 1);
        const angDeg = (Math.acos(cosA) * 180) / Math.PI;
        if (angDeg < 28 || angDeg > 152) return false;
    }
    const quadArea = Math.abs(area2) * 0.5;
    if (quadArea < 180) return false;
    const minLen = Math.min(...lens);
    const maxLen = Math.max(...lens);
    if (maxLen / minLen > 4.2) return false;
    const fillRatio = compArea / quadArea;
    if (fillRatio < 0.22 || fillRatio > 1.25) return false;
    return true;
}

/**
 * Resuelve homografía 2D DLT de `[0,1]^2 -> quad` usando eliminación gaussiana 8x8 con pivoteo parcial.
 */
function computeHomographyFromUnitSquare(quad: [Point2D, Point2D, Point2D, Point2D]): number[] | null {
    const src: [number, number][] = [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
    ];
    const A: number[][] = [];
    const B: number[] = [];
    for (let i = 0; i < 4; i++) {
        const [u, v] = src[i];
        const x = quad[i].x;
        const y = quad[i].y;
        A.push([u, v, 1, 0, 0, 0, -x * u, -x * v]);
        B.push(x);
        A.push([0, 0, 0, u, v, 1, -y * u, -y * v]);
        B.push(y);
    }

    const n = 8;
    for (let col = 0; col < n; col++) {
        let pivot = col;
        let maxAbs = Math.abs(A[col][col]);
        for (let r = col + 1; r < n; r++) {
            const v = Math.abs(A[r][col]);
            if (v > maxAbs) {
                maxAbs = v;
                pivot = r;
            }
        }
        if (maxAbs < 1e-10) return null;
        if (pivot !== col) {
            [A[col], A[pivot]] = [A[pivot], A[col]];
            [B[col], B[pivot]] = [B[pivot], B[col]];
        }
        const inv = 1 / A[col][col];
        for (let r = col + 1; r < n; r++) {
            const f = A[r][col] * inv;
            if (f === 0) continue;
            for (let c = col; c < n; c++) {
                A[r][c] -= f * A[col][c];
            }
            B[r] -= f * B[col];
        }
    }

    const h = new Array<number>(9).fill(1);
    for (let r = n - 1; r >= 0; r--) {
        let sum = B[r];
        for (let c = r + 1; c < n; c++) {
            sum -= A[r][c] * h[c];
        }
        h[r] = sum / A[r][r];
    }
    return h;
}

function projectUnitSquare(H: number[], u: number, v: number): Point2D {
    const w = H[6] * u + H[7] * v + H[8];
    const invW = Math.abs(w) > 1e-9 ? 1 / w : 1;
    return {
        x: (H[0] * u + H[1] * v + H[2]) * invW,
        y: (H[3] * u + H[4] * v + H[5]) * invW,
    };
}

function decodeQuadForFamily(
    luma: Uint8Array,
    width: number,
    height: number,
    H: number[],
    quad: [Point2D, Point2D, Point2D, Point2D],
    family: '36h11' | '16h5'
): AprilTag2DDetection | null {
    const gridN = family === '36h11' ? 8 : 6;
    const invN = 1 / gridN;

    // 1. Muestreo del anillo exterior blanco (quiet zone) y anillo del borde negro
    let blackSum = 0;
    let blackCnt = 0;
    let whiteSum = 0;
    let whiteCnt = 0;
    const blackSamples: number[] = [];

    for (let gy = 0; gy < gridN; gy++) {
        for (let gx = 0; gx < gridN; gx++) {
            const isBorder = gx === 0 || gx === gridN - 1 || gy === 0 || gy === gridN - 1;
            if (!isBorder) continue;
            const p = projectUnitSquare(H, (gx + 0.5) * invN, (gy + 0.5) * invN);
            if (p.x < 1 || p.x >= width - 1 || p.y < 1 || p.y >= height - 1) return null;
            const val = sampleLumaBilinear(luma, width, height, p.x, p.y);
            blackSamples.push(val);
            blackSum += val;
            blackCnt++;
        }
    }

    for (let k = 0; k < gridN; k++) {
        const c = (k + 0.5) * invN;
        const outerPts: [number, number][] = [
            [c, -0.5 * invN],
            [c, 1 + 0.5 * invN],
            [-0.5 * invN, c],
            [1 + 0.5 * invN, c],
        ];
        for (const [ou, ov] of outerPts) {
            const p = projectUnitSquare(H, ou, ov);
            if (p.x >= 0.5 && p.x < width - 1.5 && p.y >= 0.5 && p.y < height - 1.5) {
                whiteSum += sampleLumaBilinear(luma, width, height, p.x, p.y);
                whiteCnt++;
            }
        }
    }

    if (blackCnt === 0 || whiteCnt < 8) return null;
    const blackMean = blackSum / blackCnt;
    const whiteMean = whiteSum / whiteCnt;
    const contrast = whiteMean - blackMean;
    if (contrast < 20) return null;

    const threshold = (blackMean + whiteMean) * 0.5;
    let validBorderBlack = 0;
    for (const v of blackSamples) {
        if (v < threshold) validBorderBlack++;
    }
    if (validBorderBlack < Math.floor(blackCnt * 0.85)) return null;

    // 2. Muestreo de celdas internas (3x3 sub-muestras por celda para robustez frente a WebP/blur)
    const cells = new Float64Array(gridN * gridN);
    for (let gy = 1; gy < gridN - 1; gy++) {
        for (let gx = 1; gx < gridN - 1; gx++) {
            let s = 0;
            let cnt = 0;
            for (const du of [-0.14, 0, 0.14]) {
                for (const dv of [-0.14, 0, 0.14]) {
                    const p = projectUnitSquare(H, (gx + 0.5 + du) * invN, (gy + 0.5 + dv) * invN);
                    if (p.x >= 0 && p.x < width - 1 && p.y >= 0 && p.y < height - 1) {
                        s += sampleLumaBilinear(luma, width, height, p.x, p.y);
                        cnt++;
                    }
                }
            }
            cells[gy * gridN + gx] = cnt > 0 ? s / cnt : threshold;
        }
    }

    // 3. Decodificación en las 4 rotaciones posibles (rot * 90 deg horario en grilla)
    const nbits = family === '36h11' ? 36 : 16;
    const bitX = family === '36h11' ? TAG36H11_BIT_X : TAG16H5_BIT_X;
    const bitY = family === '36h11' ? TAG36H11_BIT_Y : TAG16H5_BIT_Y;
    const maxHamming = family === '36h11' ? 1 : 0;

    let bestId = -1;
    let bestHamming = 99;
    let bestRot = 0;
    let bestMargin = 0;

    for (let rot = 0; rot < 4; rot++) {
        let codeBig = 0n;
        let minBitMargin = 255;

        for (let i = 0; i < nbits; i++) {
            const x0 = bitX[i];
            const y0 = bitY[i];
            let rx = x0;
            let ry = y0;
            if (rot === 1) {
                rx = gridN - 1 - y0;
                ry = x0;
            } else if (rot === 2) {
                rx = gridN - 1 - x0;
                ry = gridN - 1 - y0;
            } else if (rot === 3) {
                rx = y0;
                ry = gridN - 1 - x0;
            }
            const val = cells[ry * gridN + rx];
            const diff = Math.abs(val - threshold);
            if (diff < minBitMargin) minBitMargin = diff;
            codeBig = (codeBig << 1n) | (val > threshold ? 1n : 0n);
        }

        if (family === '36h11') {
            for (let id = 0; id < TAG36H11_CODES.length; id++) {
                const h = popcountBigInt36(codeBig ^ TAG36H11_CODES[id]);
                if (h <= maxHamming && (h < bestHamming || (h === bestHamming && minBitMargin > bestMargin))) {
                    bestHamming = h;
                    bestId = id;
                    bestRot = rot;
                    bestMargin = minBitMargin;
                }
            }
        } else {
            const code16 = Number(codeBig);
            for (let id = 0; id < TAG16H5_CODES.length; id++) {
                if (code16 === TAG16H5_CODES[id]) {
                    if (0 < bestHamming || minBitMargin > bestMargin) {
                        bestHamming = 0;
                        bestId = id;
                        bestRot = rot;
                        bestMargin = minBitMargin;
                    }
                }
            }
        }
    }

    if (bestId < 0) return null;

    // Canonicalizar esquinas según rotación detectada para que corners[0] sea top-left del tag
    const canonicalCorners: [Point2D, Point2D, Point2D, Point2D] = [
        quad[bestRot % 4],
        quad[(bestRot + 1) % 4],
        quad[(bestRot + 2) % 4],
        quad[(bestRot + 3) % 4],
    ];
    const center = projectUnitSquare(H, 0.5, 0.5);

    return {
        family,
        id: bestId,
        hamming: bestHamming,
        decisionMargin: contrast * 0.5 + bestMargin,
        corners: canonicalCorners,
        center,
    };
}

export function detectAprilTagsInLuma(
    luma: Uint8Array,
    width: number,
    height: number
): AprilTag2DDetection[] {
    if (width < 32 || height < 24 || luma.length < width * height) {
        return [];
    }

    const mask = adaptiveThresholdDarkMask(luma, width, height);
    const components = extractDarkComponents(mask, width, height);
    const byKey = new Map<string, AprilTag2DDetection>();

    for (const comp of components) {
        const hull = convexHull2D(comp.boundary);
        const coarseQuad = fitQuadFromHull(hull);
        if (!coarseQuad || !validateQuadGeometry(coarseQuad, comp.area)) continue;

        const HCoarse = computeHomographyFromUnitSquare(coarseQuad);
        if (!HCoarse) continue;
        // Pre-filtro rápido de contraste de borde antes de refinar esquinas sub-píxel
        let bAvg = 0;
        let wAvg = 0;
        const checkPts: [number, number][] = [
            [0.5, 0.06], [0.94, 0.5], [0.5, 0.94], [0.06, 0.5],
        ];
        const outPts: [number, number][] = [
            [0.5, -0.06], [1.06, 0.5], [0.5, 1.06], [-0.06, 0.5],
        ];
        for (let k = 0; k < 4; k++) {
            const bp = projectUnitSquare(HCoarse, checkPts[k][0], checkPts[k][1]);
            const wp = projectUnitSquare(HCoarse, outPts[k][0], outPts[k][1]);
            bAvg += sampleLumaBilinear(luma, width, height, bp.x, bp.y);
            wAvg += sampleLumaBilinear(luma, width, height, wp.x, wp.y);
        }
        if ((wAvg - bAvg) * 0.25 < 10) continue;

        const refinedQuad = refineQuadCornersSubpixel(luma, width, height, coarseQuad);
        if (!validateQuadGeometry(refinedQuad, comp.area)) continue;

        const H = computeHomographyFromUnitSquare(refinedQuad);
        if (!H) continue;

        const det36 = decodeQuadForFamily(luma, width, height, H, refinedQuad, '36h11');
        const det = det36 ?? decodeQuadForFamily(luma, width, height, H, refinedQuad, '16h5');
        if (!det) continue;

        const key = `${det.family}:${det.id}`;
        const prev = byKey.get(key);
        if (!prev || det.decisionMargin > prev.decisionMargin) {
            byKey.set(key, det);
        }
    }

    return Array.from(byKey.values());
}

/**
 * Convierte pose ARCore (r[9] o qx,qy,qz,qw + t[3] o tx,ty,tz) en R_wc (row-major 3x3) y t_wc.
 */
function resolveCameraToWorldPose(pose: DecodedKeyframeLuma['pose']): {
    rWc: Float64Array;
    tWc: [number, number, number];
    rCw: Float64Array;
    tCw: [number, number, number];
} {
    const tWc: [number, number, number] = pose.t
        ? [pose.t[0], pose.t[1], pose.t[2]]
        : [pose.tx, pose.ty, pose.tz];

    const rWc = new Float64Array(9);
    if (Array.isArray(pose.r) && pose.r.length === 9 && pose.r.every(Number.isFinite)) {
        for (let i = 0; i < 9; i++) rWc[i] = pose.r[i];
    } else {
        const len = Math.hypot(pose.qx, pose.qy, pose.qz, pose.qw) || 1;
        const x = pose.qx / len;
        const y = pose.qy / len;
        const z = pose.qz / len;
        const w = pose.qw / len;
        rWc[0] = 1 - 2 * (y * y + z * z);
        rWc[1] = 2 * (x * y - z * w);
        rWc[2] = 2 * (x * z + y * w);
        rWc[3] = 2 * (x * y + z * w);
        rWc[4] = 1 - 2 * (x * x + z * z);
        rWc[5] = 2 * (y * z - x * w);
        rWc[6] = 2 * (x * z - y * w);
        rWc[7] = 2 * (y * z + x * w);
        rWc[8] = 1 - 2 * (x * x + y * y);
    }

    const rCw = new Float64Array([
        rWc[0], rWc[3], rWc[6],
        rWc[1], rWc[4], rWc[7],
        rWc[2], rWc[5], rWc[8],
    ]);
    const tCw: [number, number, number] = [
        -(rCw[0] * tWc[0] + rCw[1] * tWc[1] + rCw[2] * tWc[2]),
        -(rCw[3] * tWc[0] + rCw[4] * tWc[1] + rCw[5] * tWc[2]),
        -(rCw[6] * tWc[0] + rCw[7] * tWc[1] + rCw[8] * tWc[2]),
    ];

    return { rWc, tWc, rCw, tCw };
}

interface ViewObservation {
    kfIndex: number;
    u: number;
    v: number;
    fx: number;
    fy: number;
    cx: number;
    cy: number;
    rWc: Float64Array;
    tWc: [number, number, number];
    rCw: Float64Array;
    tCw: [number, number, number];
    dirWorld: [number, number, number];
}

function makeObservation(frame: DecodedKeyframeLuma, pt: Point2D): ViewObservation {
    const { rWc, tWc, rCw, tCw } = resolveCameraToWorldPose(frame.pose);
    const sx = frame.width / Math.max(1, frame.intrinsics.widthPx);
    const sy = frame.height / Math.max(1, frame.intrinsics.heightPx);
    const fx = frame.intrinsics.fx * sx;
    const fy = frame.intrinsics.fy * sy;
    const cx = frame.intrinsics.cx * sx;
    const cy = frame.intrinsics.cy * sy;

    // Convención ARCore / OpenGL cámara: +X derecha, +Y arriba, -Z adelante
    const xc = (pt.x - cx) / fx;
    const yc = -(pt.y - cy) / fy;
    const zc = -1.0;
    const invN = 1 / Math.hypot(xc, yc, 1.0);
    const dx = (rWc[0] * xc + rWc[1] * yc + rWc[2] * zc) * invN;
    const dy = (rWc[3] * xc + rWc[4] * yc + rWc[5] * zc) * invN;
    const dz = (rWc[6] * xc + rWc[7] * yc + rWc[8] * zc) * invN;

    return {
        kfIndex: frame.index,
        u: pt.x,
        v: pt.y,
        fx,
        fy,
        cx,
        cy,
        rWc,
        tWc,
        rCw,
        tCw,
        dirWorld: [dx, dy, dz],
    };
}

function solveSymmetric3x3(A: Float64Array, b: Float64Array): Point3D | null {
    const M = [
        [A[0], A[1], A[2], b[0]],
        [A[3], A[4], A[5], b[1]],
        [A[6], A[7], A[8], b[2]],
    ];
    for (let col = 0; col < 3; col++) {
        let piv = col;
        let maxAbs = Math.abs(M[col][col]);
        for (let r = col + 1; r < 3; r++) {
            const v = Math.abs(M[r][col]);
            if (v > maxAbs) {
                maxAbs = v;
                piv = r;
            }
        }
        if (maxAbs < 1e-8) return null;
        if (piv !== col) {
            [M[col], M[piv]] = [M[piv], M[col]];
        }
        for (let r = col + 1; r < 3; r++) {
            const f = M[r][col] / M[col][col];
            for (let c = col; c < 4; c++) {
                M[r][c] -= f * M[col][c];
            }
        }
    }
    const z = M[2][3] / M[2][2];
    const y = (M[1][3] - M[1][2] * z) / M[1][1];
    const x = (M[0][3] - M[0][1] * y - M[0][2] * z) / M[0][0];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    return { x, y, z };
}

function triangulateMultiViewPoint(obsList: ViewObservation[]): {
    point: Point3D;
    meanReprojPx: number;
    maxParallaxDeg: number;
    inlierFrames: number[];
} | null {
    if (obsList.length < 2) return null;

    let minDot = 1;
    for (let i = 0; i < obsList.length; i++) {
        for (let j = i + 1; j < obsList.length; j++) {
            const d =
                obsList[i].dirWorld[0] * obsList[j].dirWorld[0] +
                obsList[i].dirWorld[1] * obsList[j].dirWorld[1] +
                obsList[i].dirWorld[2] * obsList[j].dirWorld[2];
            if (d < minDot) minDot = d;
        }
    }
    const maxParallaxDeg = (Math.acos(clamp(minDot, -1, 1)) * 180) / Math.PI;
    if (maxParallaxDeg < 1.5) return null;

    const solveOnSubset = (subset: ViewObservation[]): Point3D | null => {
        const A = new Float64Array(9);
        const b = new Float64Array(3);
        for (const o of subset) {
            const [dx, dy, dz] = o.dirWorld;
            const p00 = 1 - dx * dx;
            const p01 = -dx * dy;
            const p02 = -dx * dz;
            const p11 = 1 - dy * dy;
            const p12 = -dy * dz;
            const p22 = 1 - dz * dz;

            A[0] += p00; A[1] += p01; A[2] += p02;
            A[3] += p01; A[4] += p11; A[5] += p12;
            A[6] += p02; A[7] += p12; A[8] += p22;

            b[0] += p00 * o.tWc[0] + p01 * o.tWc[1] + p02 * o.tWc[2];
            b[1] += p01 * o.tWc[0] + p11 * o.tWc[1] + p12 * o.tWc[2];
            b[2] += p02 * o.tWc[0] + p12 * o.tWc[1] + p22 * o.tWc[2];
        }
        return solveSymmetric3x3(A, b);
    };

    let pt = solveOnSubset(obsList);
    if (!pt) return null;

    const computeErrors = (p: Point3D, list: ViewObservation[]) => {
        return list.map((o) => {
            const cx = o.rCw[0] * p.x + o.rCw[1] * p.y + o.rCw[2] * p.z + o.tCw[0];
            const cy = o.rCw[3] * p.x + o.rCw[4] * p.y + o.rCw[5] * p.z + o.tCw[1];
            const cz = o.rCw[6] * p.x + o.rCw[7] * p.y + o.rCw[8] * p.z + o.tCw[2];
            const depth = -cz;
            if (depth < 0.25 || depth > 60) return 999;
            const pu = (cx / depth) * o.fx + o.cx;
            const pv = (-cy / depth) * o.fy + o.cy;
            return Math.hypot(pu - o.u, pv - o.v);
        });
    };

    let errs = computeErrors(pt, obsList);
    let activeObs = obsList;
    if (obsList.length >= 4) {
        const filtered = obsList.filter((_, idx) => errs[idx] <= 6.0);
        if (filtered.length >= 2 && filtered.length < obsList.length) {
            const refined = solveOnSubset(filtered);
            if (refined) {
                pt = refined;
                activeObs = filtered;
                errs = computeErrors(pt, activeObs);
            }
        }
    }

    // 2 iteraciones de refinamiento Gauss-Newton minimizando error de reproyección 2D
    for (let it = 0; it < 2; it++) {
        const H = new Float64Array(9);
        const g = new Float64Array(3);
        let validObs = 0;
        for (const o of activeObs) {
            const xc = o.rCw[0] * pt.x + o.rCw[1] * pt.y + o.rCw[2] * pt.z + o.tCw[0];
            const yc = o.rCw[3] * pt.x + o.rCw[4] * pt.y + o.rCw[5] * pt.z + o.tCw[1];
            const zc = o.rCw[6] * pt.x + o.rCw[7] * pt.y + o.rCw[8] * pt.z + o.tCw[2];
            const d = -zc;
            if (d < 0.25) continue;
            const invD = 1 / d;
            const invD2 = invD * invD;
            const ru = (xc * invD) * o.fx + o.cx - o.u;
            const rv = (-yc * invD) * o.fy + o.cy - o.v;

            // d(u)/d(xc,yc,zc) = [fx/d, 0, fx*xc/d^2] ; d(v)/d(xc,yc,zc) = [0, -fy/d, -fy*yc/d^2]
            const jux = o.fx * invD;
            const juz = o.fx * xc * invD2;
            const jvy = -o.fy * invD;
            const jvz = -o.fy * yc * invD2;

            const Ju = [
                jux * o.rCw[0] + juz * o.rCw[6],
                jux * o.rCw[1] + juz * o.rCw[7],
                jux * o.rCw[2] + juz * o.rCw[8],
            ];
            const Jv = [
                jvy * o.rCw[3] + jvz * o.rCw[6],
                jvy * o.rCw[4] + jvz * o.rCw[7],
                jvy * o.rCw[5] + jvz * o.rCw[8],
            ];

            for (let r = 0; r < 3; r++) {
                g[r] += Ju[r] * ru + Jv[r] * rv;
                for (let c = 0; c < 3; c++) {
                    H[r * 3 + c] += Ju[r] * Ju[c] + Jv[r] * Jv[c];
                }
            }
            validObs++;
        }
        if (validObs < 2) break;
        H[0] += 1e-4; H[4] += 1e-4; H[8] += 1e-4;
        const delta = solveSymmetric3x3(H, new Float64Array([-g[0], -g[1], -g[2]]));
        if (!delta || Math.hypot(delta.x, delta.y, delta.z) > 1.0) break;
        pt = { x: pt.x + delta.x, y: pt.y + delta.y, z: pt.z + delta.z };
    }

    errs = computeErrors(pt, activeObs);
    const meanReprojPx = errs.reduce((a, b) => a + b, 0) / errs.length;
    if (!Number.isFinite(meanReprojPx) || meanReprojPx > 5.0) return null;

    return {
        point: pt,
        meanReprojPx,
        maxParallaxDeg,
        inlierFrames: activeObs.map((o) => o.kfIndex),
    };
}

function emptyAprilTagResult(): AprilTagScaleDetectionResult {
    return {
        detected: false,
        tagFamily: '36h11',
        tagCount: 0,
        detectedTagIds: [],
        referencePhysicalDistanceM: 0,
        reconstructedDistanceM: 0,
        scaleFactor: 1.0,
        confidence: 0,
        reprojectionErrorPx: 0,
        evidenceKeyframeIndices: [],
    };
}

interface TriangulatedTag3D {
    family: '36h11' | '16h5';
    id: number;
    center: Point3D;
    corners: [Point3D, Point3D, Point3D, Point3D];
    meanReprojPx: number;
    maxParallaxDeg: number;
    evidenceFrames: number[];
}

export function detectAprilTagScaleFromKeyframes(
    frames: DecodedKeyframeLuma[],
    options?: { singleTagSizeM?: number; dualTagBarDistanceM?: number }
): AprilTagScaleDetectionResult {
    if (!Array.isArray(frames) || frames.length < 2) {
        return emptyAprilTagResult();
    }

    const singleTagSizeM = options?.singleTagSizeM && options.singleTagSizeM > 0 ? options.singleTagSizeM : 0.30;
    const dualTagBarDistanceM =
        options?.dualTagBarDistanceM && options.dualTagBarDistanceM > 0 ? options.dualTagBarDistanceM : 1.00;

    // Agrupar detecciones 2D por familia+id
    const tagObsMap = new Map<
        string,
        {
            family: '36h11' | '16h5';
            id: number;
            observations: Array<{ frame: DecodedKeyframeLuma; det: AprilTag2DDetection }>;
        }
    >();

    for (const frame of frames) {
        if (!frame || !frame.luma || frame.width < 32 || frame.height < 24) continue;
        const dets = detectAprilTagsInLuma(frame.luma, frame.width, frame.height);
        for (const det of dets) {
            const key = `${det.family}:${det.id}`;
            let entry = tagObsMap.get(key);
            if (!entry) {
                entry = { family: det.family, id: det.id, observations: [] };
                tagObsMap.set(key, entry);
            }
            entry.observations.push({ frame, det });
        }
    }

    const triangulatedTags: TriangulatedTag3D[] = [];
    for (const entry of tagObsMap.values()) {
        if (entry.observations.length < 2) continue;
        const centerRes = triangulateMultiViewPoint(
            entry.observations.map((o) => makeObservation(o.frame, o.det.center))
        );
        if (!centerRes) continue;

        const corners3D: Point3D[] = [];
        let cornerReprojSum = 0;
        let cornersOk = true;
        for (let c = 0; c < 4; c++) {
            const cRes = triangulateMultiViewPoint(
                entry.observations.map((o) => makeObservation(o.frame, o.det.corners[c]))
            );
            if (!cRes) {
                cornersOk = false;
                break;
            }
            corners3D.push(cRes.point);
            cornerReprojSum += cRes.meanReprojPx;
        }
        if (!cornersOk || corners3D.length !== 4) continue;

        triangulatedTags.push({
            family: entry.family,
            id: entry.id,
            center: centerRes.point,
            corners: [corners3D[0], corners3D[1], corners3D[2], corners3D[3]],
            meanReprojPx: (centerRes.meanReprojPx + cornerReprojSum) / 5,
            maxParallaxDeg: centerRes.maxParallaxDeg,
            evidenceFrames: centerRes.inlierFrames,
        });
    }

    if (triangulatedTags.length === 0) {
        return emptyAprilTagResult();
    }

    // Preferir familia `36h11` si existe, sino `16h5`
    const has36 = triangulatedTags.some((t) => t.family === '36h11');
    const selectedFamily: '36h11' | '16h5' = has36 ? '36h11' : '16h5';
    const familyTags = triangulatedTags
        .filter((t) => t.family === selectedFamily)
        .sort((a, b) => b.evidenceFrames.length - a.evidenceFrames.length || a.meanReprojPx - b.meanReprojPx);

    if (familyTags.length === 0) {
        return emptyAprilTagResult();
    }

    const evidenceSet = new Set<number>();
    let referencePhysicalDistanceM = 0;
    let reconstructedDistanceM = 0;
    let avgReprojPx = 0;
    let usedIds: number[] = [];
    let consistencyScore = 1.0;

    if (familyTags.length >= 2) {
        // Modalidad Preferida: Barra Dual entre los 2 tags mejor observados
        const tA = familyTags[0];
        const tB = familyTags[1];
        reconstructedDistanceM = Math.hypot(
            tA.center.x - tB.center.x,
            tA.center.y - tB.center.y,
            tA.center.z - tB.center.z
        );
        referencePhysicalDistanceM = dualTagBarDistanceM;
        avgReprojPx = (tA.meanReprojPx + tB.meanReprojPx) * 0.5;
        usedIds = [tA.id, tB.id].sort((a, b) => a - b);
        tA.evidenceFrames.forEach((idx) => evidenceSet.add(idx));
        tB.evidenceFrames.forEach((idx) => evidenceSet.add(idx));
    } else {
        // Modalidad Fallback: Placa Única midiendo sus 4 aristas 3D
        const t0 = familyTags[0];
        const edges = [0, 1, 2, 3].map((i) => {
            const p = t0.corners[i];
            const q = t0.corners[(i + 1) % 4];
            return Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
        });
        const sortedEdges = edges.slice().sort((a, b) => a - b);
        reconstructedDistanceM = (sortedEdges[1] + sortedEdges[2]) * 0.5;
        const edgeSpread =
            reconstructedDistanceM > 1e-6 ? (sortedEdges[3] - sortedEdges[0]) / reconstructedDistanceM : 1;
        if (edgeSpread > 0.35) {
            return emptyAprilTagResult();
        }
        consistencyScore = clamp(1 - edgeSpread * 1.5, 0.4, 1.0);
        referencePhysicalDistanceM = singleTagSizeM;
        avgReprojPx = t0.meanReprojPx;
        usedIds = [t0.id];
        t0.evidenceFrames.forEach((idx) => evidenceSet.add(idx));
    }

    if (!Number.isFinite(reconstructedDistanceM) || reconstructedDistanceM < 0.05) {
        return emptyAprilTagResult();
    }

    const rawScale = referencePhysicalDistanceM / reconstructedDistanceM;
    if (!Number.isFinite(rawScale) || rawScale < 0.5 || rawScale > 1.8) {
        return emptyAprilTagResult();
    }

    const scaleFactor = Number(clamp(rawScale, 0.75, 1.30).toFixed(4));
    const frameSupport = clamp(evidenceSet.size / 4, 0.35, 1.0);
    const reprojSupport = Math.exp(-avgReprojPx / 3.0);
    const dualBonus = usedIds.length >= 2 ? 0.12 : 0.0;
    const confidence = Number(
        clamp(0.45 * frameSupport + 0.43 * reprojSupport * consistencyScore + dualBonus, 0, 0.99).toFixed(3)
    );

    return {
        detected: true,
        tagFamily: selectedFamily,
        tagCount: usedIds.length,
        detectedTagIds: usedIds,
        referencePhysicalDistanceM: Number(referencePhysicalDistanceM.toFixed(4)),
        reconstructedDistanceM: Number(reconstructedDistanceM.toFixed(4)),
        scaleFactor,
        confidence,
        reprojectionErrorPx: Number(avgReprojPx.toFixed(3)),
        evidenceKeyframeIndices: Array.from(evidenceSet).sort((a, b) => a - b),
    };
}
