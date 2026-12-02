import sharp from 'sharp';
import {
    detectAprilTagScaleFromKeyframes,
    type AprilTagScaleDetectionResult,
    type DecodedKeyframeLuma,
} from './apriltag-scale.service';

/**
 * MINREPORT · ACOPIOS 4.0.0 — Motor Fotogramétrico Soberano (Node 22 + TypeScript + sharp)
 * Ejecución determinista en Cloud Run (`southamerica-west1`, Ley N° 21.719).
 *
 * Pipeline:
 *  1. Decodificación dual vía `sharp`: hasta 640×480 para AprilTag pasivo y 320×240 para SfM/MVS.
 *  2. Calibración métrica opcional pasiva AprilTag (Barra Dual / Placa Única).
 *  3. SfM disperso (FAST-9 + Harris + rBRIEF + ZNCC + verificación epipolar) + Bundle Adjustment
 *     Levenberg-Marquardt con complemento de Schur y ancla métrica.
 *  4. MVS Multi-Vista Plane-Sweep en profundidad inversa (64 pasos), ZNCC 5×5 sobre hasta 4 vecinos,
 *     consistencia geométrica <= 6%, recinto Walk-Ring <= 0.98 * R_walk[sector] y filtro SOR.
 */

export interface CloudSfmMvsKeyframeInput {
    index: number;
    imageBuffer: Buffer;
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

export interface CloudSfmMvsResult {
    reconstructedPointsM: Array<{ x: number; y: number; z: number }>;
    refinedPoseCount: number;
    keyframeCount: number;
    baMeanReprojErrorPx: number;
    mvsPointCount: number;
    triangulatedFeatureCount: number;
    aprilTagScale: AprilTagScaleDetectionResult;
    effectiveScaleMultiplier: number;
    durationMs: number;
    source: 'SOVEREIGN_CLOUD_SFM_MVS_V40';
}

interface InternalPose {
    rWc: Float64Array; // 9 row-major
    tWc: [number, number, number];
    rCw: Float64Array; // 9 row-major
    tCw: [number, number, number];
}

interface WorkingKeyframe {
    index: number;
    width: number;
    height: number;
    luma: Uint8Array;
    fx: number;
    fy: number;
    cx: number;
    cy: number;
    pose: InternalPose;
    origTWc: [number, number, number];
    azimuthRad: number;
    featX: Float32Array;
    featY: Float32Array;
    featDescHi: Uint32Array;
    featDescLo: Uint32Array;
    featCount: number;
    patchMean: Float32Array;
    patchInvStd: Float32Array;
}

const WALK_SECTORS = 24;
const BRIEF_PAIRS = 64;
const BRIEF_AX = new Int8Array(BRIEF_PAIRS);
const BRIEF_AY = new Int8Array(BRIEF_PAIRS);
const BRIEF_BX = new Int8Array(BRIEF_PAIRS);
const BRIEF_BY = new Int8Array(BRIEF_PAIRS);

// Patrón determinista rBRIEF de 64 pares en radio [-6, 6]
(() => {
    let seed = 0x9e3779b9;
    const nextInt = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed;
    };
    for (let i = 0; i < BRIEF_PAIRS; i++) {
        BRIEF_AX[i] = (nextInt() % 13) - 6;
        BRIEF_AY[i] = (nextInt() % 13) - 6;
        BRIEF_BX[i] = (nextInt() % 13) - 6;
        BRIEF_BY[i] = (nextInt() % 13) - 6;
        if (BRIEF_AX[i] === BRIEF_BX[i] && BRIEF_AY[i] === BRIEF_BY[i]) {
            BRIEF_BX[i] = ((BRIEF_BX[i] + 9) % 13) - 6;
        }
    }
})();

const FAST_DX = [0, 1, 2, 3, 3, 3, 2, 1, 0, -1, -2, -3, -3, -3, -2, -1];
const FAST_DY = [-3, -3, -2, -1, 0, 1, 2, 3, 3, 3, 2, 1, 0, -1, -2, -3];

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

function popcount32(x: number): number {
    let v = x >>> 0;
    v = v - ((v >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0xff;
}

function orthonormalize3x3(m: Float64Array): Float64Array {
    // Gram-Schmidt sobre columnas de R_wc
    let c0x = m[0], c0y = m[3], c0z = m[6];
    const n0 = Math.hypot(c0x, c0y, c0z) || 1;
    c0x /= n0; c0y /= n0; c0z /= n0;

    let c1x = m[1], c1y = m[4], c1z = m[7];
    const dot01 = c0x * c1x + c0y * c1y + c0z * c1z;
    c1x -= dot01 * c0x;
    c1y -= dot01 * c0y;
    c1z -= dot01 * c0z;
    const n1 = Math.hypot(c1x, c1y, c1z) || 1;
    c1x /= n1; c1y /= n1; c1z /= n1;

    const c2x = c0y * c1z - c0z * c1y;
    const c2y = c0z * c1x - c0x * c1z;
    const c2z = c0x * c1y - c0y * c1x;

    return new Float64Array([
        c0x, c1x, c2x,
        c0y, c1y, c2y,
        c0z, c1z, c2z,
    ]);
}

function buildInternalPose(
    pose: CloudSfmMvsKeyframeInput['pose'],
    scaleMultiplier = 1.0
): InternalPose {
    const rawT = pose.t ?? [pose.tx, pose.ty, pose.tz];
    const tWc: [number, number, number] = [
        rawT[0] * scaleMultiplier,
        rawT[1] * scaleMultiplier,
        rawT[2] * scaleMultiplier,
    ];

    let rWc: Float64Array = new Float64Array(9);
    if (Array.isArray(pose.r) && pose.r.length === 9 && pose.r.every(Number.isFinite)) {
        for (let i = 0; i < 9; i++) rWc[i] = pose.r[i];
        rWc = orthonormalize3x3(rWc);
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

function updatePoseFromCameraWorld(pose: InternalPose, rCw: Float64Array, tWc: [number, number, number]): void {
    const rWc = new Float64Array([
        rCw[0], rCw[3], rCw[6],
        rCw[1], rCw[4], rCw[7],
        rCw[2], rCw[5], rCw[8],
    ]);
    const rWcOrtho = orthonormalize3x3(rWc);
    pose.rWc.set(rWcOrtho);
    pose.rCw.set([
        rWcOrtho[0], rWcOrtho[3], rWcOrtho[6],
        rWcOrtho[1], rWcOrtho[4], rWcOrtho[7],
        rWcOrtho[2], rWcOrtho[5], rWcOrtho[8],
    ]);
    pose.tWc[0] = tWc[0];
    pose.tWc[1] = tWc[1];
    pose.tWc[2] = tWc[2];
    pose.tCw[0] = -(pose.rCw[0] * tWc[0] + pose.rCw[1] * tWc[1] + pose.rCw[2] * tWc[2]);
    pose.tCw[1] = -(pose.rCw[3] * tWc[0] + pose.rCw[4] * tWc[1] + pose.rCw[5] * tWc[2]);
    pose.tCw[2] = -(pose.rCw[6] * tWc[0] + pose.rCw[7] * tWc[1] + pose.rCw[8] * tWc[2]);
}

function rodriguesExp(rx: number, ry: number, rz: number): Float64Array {
    const theta = Math.hypot(rx, ry, rz);
    if (theta < 1e-9) {
        return new Float64Array([
            1, -rz, ry,
            rz, 1, -rx,
            -ry, rx, 1,
        ]);
    }
    const kx = rx / theta;
    const ky = ry / theta;
    const kz = rz / theta;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const v = 1 - c;
    return new Float64Array([
        c + kx * kx * v, kx * ky * v - kz * s, kx * kz * v + ky * s,
        ky * kx * v + kz * s, c + ky * ky * v, ky * kz * v - kx * s,
        kz * kx * v - ky * s, kz * ky * v + kx * s, c + kz * kz * v,
    ]);
}

function mul3x3(A: Float64Array, B: Float64Array): Float64Array {
    return new Float64Array([
        A[0] * B[0] + A[1] * B[3] + A[2] * B[6],
        A[0] * B[1] + A[1] * B[4] + A[2] * B[7],
        A[0] * B[2] + A[1] * B[5] + A[2] * B[8],
        A[3] * B[0] + A[4] * B[3] + A[5] * B[6],
        A[3] * B[1] + A[4] * B[4] + A[5] * B[7],
        A[3] * B[2] + A[4] * B[5] + A[5] * B[8],
        A[6] * B[0] + A[7] * B[3] + A[8] * B[6],
        A[6] * B[1] + A[7] * B[4] + A[8] * B[7],
        A[6] * B[2] + A[7] * B[5] + A[8] * B[8],
    ]);
}

/**
 * Downsample bilinear de luma `640x480` -> `<= 320x240` en TS puro (< 0.3 ms/frame).
 */
function downsampleLuma(
    src: Uint8Array,
    srcW: number,
    srcH: number,
    maxW: number,
    maxH: number
): { luma: Uint8Array; width: number; height: number } {
    if (srcW <= maxW && srcH <= maxH) {
        return { luma: src, width: srcW, height: srcH };
    }
    const scale = Math.min(maxW / srcW, maxH / srcH);
    const dstW = Math.max(32, Math.round(srcW * scale));
    const dstH = Math.max(24, Math.round(srcH * scale));
    const dst = new Uint8Array(dstW * dstH);

    for (let y = 0; y < dstH; y++) {
        const sy = Math.min(srcH - 1.001, ((y + 0.5) * srcH) / dstH - 0.5);
        const y0 = Math.max(0, Math.floor(sy));
        const y1 = Math.min(srcH - 1, y0 + 1);
        const fy = Math.max(0, sy - y0);
        const row0 = y0 * srcW;
        const row1 = y1 * srcW;
        const dstRow = y * dstW;
        for (let x = 0; x < dstW; x++) {
            const sx = Math.min(srcW - 1.001, ((x + 0.5) * srcW) / dstW - 0.5);
            const x0 = Math.max(0, Math.floor(sx));
            const x1 = Math.min(srcW - 1, x0 + 1);
            const fx = Math.max(0, sx - x0);
            const v =
                (src[row0 + x0] * (1 - fx) + src[row0 + x1] * fx) * (1 - fy) +
                (src[row1 + x0] * (1 - fx) + src[row1 + x1] * fx) * fy;
            dst[dstRow + x] = Math.round(v);
        }
    }
    return { luma: dst, width: dstW, height: dstH };
}

function selectKeyframesUniformly<T extends { index: number }>(items: T[], maxCount: number): T[] {
    if (items.length <= maxCount) return items.slice();
    const out: T[] = [];
    const step = (items.length - 1) / Math.max(1, maxCount - 1);
    const used = new Set<number>();
    for (let i = 0; i < maxCount; i++) {
        const idx = Math.min(items.length - 1, Math.round(i * step));
        if (!used.has(idx)) {
            used.add(idx);
            out.push(items[idx]);
        }
    }
    return out;
}

function computeAngularWalkCenterXZ(
    pts: Array<{ x: number; z: number }>
): [number, number] {
    if (pts.length === 0) return [0, 0];
    let mx = 0;
    let mz = 0;
    for (const p of pts) {
        mx += p.x;
        mz += p.z;
    }
    mx /= pts.length;
    mz /= pts.length;

    const sectorBins = Array.from({ length: WALK_SECTORS }, () => ({ sx: 0, sz: 0, n: 0 }));
    for (const p of pts) {
        const ang = Math.atan2(p.z - mz, p.x - mx);
        const sIdx = ((Math.floor(((ang + Math.PI) / (2 * Math.PI)) * WALK_SECTORS) % WALK_SECTORS) + WALK_SECTORS) % WALK_SECTORS;
        sectorBins[sIdx].sx += p.x;
        sectorBins[sIdx].sz += p.z;
        sectorBins[sIdx].n++;
    }
    let bx = 0;
    let bz = 0;
    let activeSectors = 0;
    for (const b of sectorBins) {
        if (b.n > 0) {
            bx += b.sx / b.n;
            bz += b.sz / b.n;
            activeSectors++;
        }
    }
    return activeSectors >= 6 ? [bx / activeSectors, bz / activeSectors] : [mx, mz];
}

function buildWalkFenceRadii(
    walkRing: Array<{ x: number; y: number; z: number }>,
    centerX: number,
    centerZ: number
): Float64Array | null {
    if (walkRing.length < 6) return null;
    const radii = new Float64Array(WALK_SECTORS);
    const has = new Uint8Array(WALK_SECTORS);
    for (const p of walkRing) {
        const dx = p.x - centerX;
        const dz = p.z - centerZ;
        const r = Math.hypot(dx, dz);
        const ang = Math.atan2(dz, dx);
        const s = ((Math.floor(((ang + Math.PI) / (2 * Math.PI)) * WALK_SECTORS) % WALK_SECTORS) + WALK_SECTORS) % WALK_SECTORS;
        if (!has[s] || r > radii[s]) {
            radii[s] = r;
            has[s] = 1;
        }
    }
    const validCount = has.reduce((a, b) => a + b, 0);
    if (validCount < 4) return null;

    // Interpolar sectores vacíos por vecinos más cercanos
    const out = Float64Array.from(radii);
    for (let s = 0; s < WALK_SECTORS; s++) {
        if (has[s]) continue;
        let sum = 0;
        let cnt = 0;
        for (let d = 1; d < WALK_SECTORS; d++) {
            const s1 = (s + d) % WALK_SECTORS;
            const s2 = (s - d + WALK_SECTORS) % WALK_SECTORS;
            if (has[s1]) { sum += radii[s1]; cnt++; }
            if (has[s2]) { sum += radii[s2]; cnt++; }
            if (cnt > 0) break;
        }
        out[s] = cnt > 0 ? sum / cnt : 5.0;
    }
    return out;
}

function isInsideWalkFence(
    x: number,
    z: number,
    centerX: number,
    centerZ: number,
    fenceRadii: Float64Array | null,
    fallbackMaxR: number
): boolean {
    const dx = x - centerX;
    const dz = z - centerZ;
    const r = Math.hypot(dx, dz);
    if (!fenceRadii) {
        return r <= fallbackMaxR * 0.98;
    }
    const ang = Math.atan2(dz, dx);
    const s = ((Math.floor(((ang + Math.PI) / (2 * Math.PI)) * WALK_SECTORS) % WALK_SECTORS) + WALK_SECTORS) % WALK_SECTORS;
    return r <= fenceRadii[s] * 0.98;
}

/**
 * Extrae ~250 puntos clave FAST-9 + Harris con distribución uniforme por grilla 8×6 + rBRIEF 64-bit,
 * y precomputa media y 1/std de parches 5×5 para ZNCC rápido.
 */
function prepareWorkingKeyframe(kf: WorkingKeyframe): void {
    const w = kf.width;
    const h = kf.height;
    const img = kf.luma;

    // 1. Precomputar stats 5x5 para ZNCC
    const total = w * h;
    const patchMean = new Float32Array(total);
    const patchInvStd = new Float32Array(total);
    for (let y = 2; y < h - 2; y++) {
        for (let x = 2; x < w - 2; x++) {
            let sum = 0;
            let sumSq = 0;
            for (let dy = -2; dy <= 2; dy++) {
                const row = (y + dy) * w + x;
                for (let dx = -2; dx <= 2; dx++) {
                    const v = img[row + dx];
                    sum += v;
                    sumSq += v * v;
                }
            }
            const mean = sum * 0.04;
            const variance = Math.max(0, sumSq * 0.04 - mean * mean);
            const idx = y * w + x;
            patchMean[idx] = mean;
            patchInvStd[idx] = variance >= 12 ? 1 / Math.sqrt(variance) : 0;
        }
    }
    kf.patchMean = patchMean;
    kf.patchInvStd = patchInvStd;

    // 2. Suavizado 3x3 ligero para extracción de descriptores rBRIEF
    const smooth = new Uint8Array(total);
    for (let y = 1; y < h - 1; y++) {
        const r0 = (y - 1) * w;
        const r1 = y * w;
        const r2 = (y + 1) * w;
        for (let x = 1; x < w - 1; x++) {
            const s =
                img[r0 + x - 1] + img[r0 + x] + img[r0 + x + 1] +
                img[r1 + x - 1] + img[r1 + x] + img[r1 + x + 1] +
                img[r2 + x - 1] + img[r2 + x] + img[r2 + x + 1];
            smooth[r1 + x] = (s / 9) | 0;
        }
    }

    // 3. FAST-9 + Harris Corner Response + grilla uniforme 8x6 (~250 features)
    const fastThresh = 12;
    const margin = 8;
    const scoreMap = new Float32Array(total);

    for (let y = margin; y < h - margin; y++) {
        const row = y * w;
        for (let x = margin; x < w - margin; x++) {
            const c = img[row + x];
            const hi = c + fastThresh;
            const lo = c - fastThresh;

            // Chequeo rápido cardinal
            const p0 = img[(y - 3) * w + x];
            const p8 = img[(y + 3) * w + x];
            const p4 = img[y * w + x + 3];
            const p12 = img[y * w + x - 3];
            const hiCount = (p0 > hi ? 1 : 0) + (p4 > hi ? 1 : 0) + (p8 > hi ? 1 : 0) + (p12 > hi ? 1 : 0);
            const loCount = (p0 < lo ? 1 : 0) + (p4 < lo ? 1 : 0) + (p8 < lo ? 1 : 0) + (p12 < lo ? 1 : 0);
            if (hiCount < 2 && loCount < 2) continue;

            let maxB = 0;
            let curB = 0;
            let maxD = 0;
            let curD = 0;
            for (let k = 0; k < 24; k++) {
                const idx16 = k & 15;
                const val = img[(y + FAST_DY[idx16]) * w + (x + FAST_DX[idx16])];
                if (val > hi) {
                    curB++;
                    if (curB > maxB) maxB = curB;
                } else {
                    curB = 0;
                }
                if (val < lo) {
                    curD++;
                    if (curD > maxD) maxD = curD;
                } else {
                    curD = 0;
                }
            }
            if (maxB < 9 && maxD < 9) continue;

            // Harris corner response 3x3
            let sxx = 0, syy = 0, sxy = 0;
            for (let dy = -1; dy <= 1; dy++) {
                const rr = (y + dy) * w + x;
                for (let dx = -1; dx <= 1; dx++) {
                    const ix = (smooth[rr + dx + 1] - smooth[rr + dx - 1]) * 0.5;
                    const iy = (smooth[rr + dx + w] - smooth[rr + dx - w]) * 0.5;
                    sxx += ix * ix;
                    syy += iy * iy;
                    sxy += ix * iy;
                }
            }
            const trace = sxx + syy;
            const det = sxx * syy - sxy * sxy;
            const harris = det - 0.04 * trace * trace;
            if (harris > 250) {
                scoreMap[row + x] = harris;
            }
        }
    }

    const gridCols = 8;
    const gridRows = 6;
    const perCellLimit = 6;
    const cellW = w / gridCols;
    const cellH = h / gridRows;
    const cellBuckets: Array<Array<{ x: number; y: number; score: number }>> = Array.from(
        { length: gridCols * gridRows },
        () => []
    );

    // NMS 5x5
    for (let y = margin; y < h - margin; y++) {
        const row = y * w;
        const gy = Math.min(gridRows - 1, Math.floor(y / cellH));
        for (let x = margin; x < w - margin; x++) {
            const sc = scoreMap[row + x];
            if (sc <= 0) continue;
            let isMax = true;
            for (let dy = -2; dy <= 2 && isMax; dy++) {
                const rr = (y + dy) * w + x;
                for (let dx = -2; dx <= 2; dx++) {
                    if (dx === 0 && dy === 0) continue;
                    if (scoreMap[rr + dx] > sc) {
                        isMax = false;
                        break;
                    }
                }
            }
            if (!isMax) continue;
            const gx = Math.min(gridCols - 1, Math.floor(x / cellW));
            cellBuckets[gy * gridCols + gx].push({ x, y, score: sc });
        }
    }

    const selected: Array<{ x: number; y: number; score: number }> = [];
    for (const bucket of cellBuckets) {
        if (bucket.length === 0) continue;
        bucket.sort((a, b) => b.score - a.score);
        for (let i = 0; i < Math.min(perCellLimit, bucket.length); i++) {
            selected.push(bucket[i]);
        }
    }
    selected.sort((a, b) => b.score - a.score);
    const maxFeats = 250;
    const finalCount = Math.min(maxFeats, selected.length);

    const featX = new Float32Array(finalCount);
    const featY = new Float32Array(finalCount);
    const featDescHi = new Uint32Array(finalCount);
    const featDescLo = new Uint32Array(finalCount);

    for (let i = 0; i < finalCount; i++) {
        const fx = selected[i].x;
        const fy = selected[i].y;
        featX[i] = fx;
        featY[i] = fy;

        // Orientación dominante en vecindad 7x7
        let m10 = 0;
        let m01 = 0;
        for (let dy = -3; dy <= 3; dy++) {
            const rr = (fy + dy) * w + fx;
            for (let dx = -3; dx <= 3; dx++) {
                const v = smooth[rr + dx];
                m10 += dx * v;
                m01 += dy * v;
            }
        }
        const ang = Math.atan2(m01, m10);
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);

        let hi = 0;
        let lo = 0;
        for (let b = 0; b < BRIEF_PAIRS; b++) {
            const ax = clamp(Math.round(fx + BRIEF_AX[b] * cosA - BRIEF_AY[b] * sinA), 0, w - 1);
            const ay = clamp(Math.round(fy + BRIEF_AX[b] * sinA + BRIEF_AY[b] * cosA), 0, h - 1);
            const bx = clamp(Math.round(fx + BRIEF_BX[b] * cosA - BRIEF_BY[b] * sinA), 0, w - 1);
            const by = clamp(Math.round(fy + BRIEF_BX[b] * sinA + BRIEF_BY[b] * cosA), 0, h - 1);
            if (smooth[ay * w + ax] > smooth[by * w + bx]) {
                if (b < 32) {
                    lo = (lo | (1 << b)) >>> 0;
                } else {
                    hi = (hi | (1 << (b - 32))) >>> 0;
                }
            }
        }
        featDescHi[i] = hi;
        featDescLo[i] = lo;
    }

    kf.featX = featX;
    kf.featY = featY;
    kf.featDescHi = featDescHi;
    kf.featDescLo = featDescLo;
    kf.featCount = finalCount;
}

function computePatchZncc5x5(
    kf1: WorkingKeyframe,
    x1: number,
    y1: number,
    kf2: WorkingKeyframe,
    x2: number,
    y2: number
): number {
    const ix1 = Math.round(x1);
    const iy1 = Math.round(y1);
    const ix2 = Math.round(x2);
    const iy2 = Math.round(y2);
    if (
        ix1 < 2 || ix1 >= kf1.width - 2 || iy1 < 2 || iy1 >= kf1.height - 2 ||
        ix2 < 2 || ix2 >= kf2.width - 2 || iy2 < 2 || iy2 >= kf2.height - 2
    ) {
        return -1;
    }
    const idx1 = iy1 * kf1.width + ix1;
    const idx2 = iy2 * kf2.width + ix2;
    const inv1 = kf1.patchInvStd[idx1];
    const inv2 = kf2.patchInvStd[idx2];
    if (inv1 === 0 || inv2 === 0) return -1;

    const mean1 = kf1.patchMean[idx1];
    const mean2 = kf2.patchMean[idx2];
    let sum = 0;
    for (let dy = -2; dy <= 2; dy++) {
        const r1 = (iy1 + dy) * kf1.width + ix1;
        const r2 = (iy2 + dy) * kf2.width + ix2;
        for (let dx = -2; dx <= 2; dx++) {
            sum += (kf1.luma[r1 + dx] - mean1) * (kf2.luma[r2 + dx] - mean2);
        }
    }
    return sum * 0.04 * inv1 * inv2;
}

/**
 * Empareja features entre dos keyframes con Hamming rBRIEF + ratio test + ZNCC 5x5 + chequeo epipolar.
 */
function matchKeyframePair(
    kf1: WorkingKeyframe,
    kf2: WorkingKeyframe
): Array<{ f1: number; f2: number }> {
    if (kf1.featCount < 8 || kf2.featCount < 8) return [];
    const baseline = Math.hypot(
        kf2.pose.tWc[0] - kf1.pose.tWc[0],
        kf2.pose.tWc[1] - kf1.pose.tWc[1],
        kf2.pose.tWc[2] - kf1.pose.tWc[2]
    );
    if (baseline < 0.14) return [];

    // Matriz esencial E = [t_rel]_x * R_rel para verificación epipolar geométrica
    // p2_cam = R_rel * p1_cam + t_rel (en coords cámara ARCore)
    const r2cw = kf2.pose.rCw;
    const r1wc = kf1.pose.rWc;
    const Rrel = mul3x3(r2cw, r1wc);
    const dt0 = kf1.pose.tWc[0] - kf2.pose.tWc[0];
    const dt1 = kf1.pose.tWc[1] - kf2.pose.tWc[1];
    const dt2 = kf1.pose.tWc[2] - kf2.pose.tWc[2];
    const trel = [
        r2cw[0] * dt0 + r2cw[1] * dt1 + r2cw[2] * dt2,
        r2cw[3] * dt0 + r2cw[4] * dt1 + r2cw[5] * dt2,
        r2cw[6] * dt0 + r2cw[7] * dt1 + r2cw[8] * dt2,
    ];
    // [trel]_x * Rrel
    const txR = new Float64Array([
        -trel[2] * Rrel[3] + trel[1] * Rrel[6],
        -trel[2] * Rrel[4] + trel[1] * Rrel[7],
        -trel[2] * Rrel[5] + trel[1] * Rrel[8],
        trel[2] * Rrel[0] - trel[0] * Rrel[6],
        trel[2] * Rrel[1] - trel[0] * Rrel[7],
        trel[2] * Rrel[2] - trel[0] * Rrel[8],
        -trel[1] * Rrel[0] + trel[0] * Rrel[3],
        -trel[1] * Rrel[1] + trel[0] * Rrel[4],
        -trel[1] * Rrel[2] + trel[0] * Rrel[5],
    ]);

    const matches: Array<{ f1: number; f2: number }> = [];
    const usedJ = new Set<number>();

    for (let i = 0; i < kf1.featCount; i++) {
        const hi1 = kf1.featDescHi[i];
        const lo1 = kf1.featDescLo[i];
        let bestJ = -1;
        let bestDist = 17;
        let secondDist = 64;

        // Rayo normalizado en cámara 1
        const x1c = (kf1.featX[i] - kf1.cx) / kf1.fx;
        const y1c = -(kf1.featY[i] - kf1.cy) / kf1.fy;
        const z1c = -1.0;

        // Línea epipolar en plano normalizado 2: l2 = E * x1_norm
        const ex = txR[0] * x1c + txR[1] * y1c + txR[2] * z1c;
        const ey = txR[3] * x1c + txR[4] * y1c + txR[5] * z1c;
        const ez = txR[6] * x1c + txR[7] * y1c + txR[8] * z1c;
        const l2Norm = Math.hypot(ex * (1 / kf2.fx), ey * (1 / kf2.fy)) || 1e-6;

        for (let j = 0; j < kf2.featCount; j++) {
            // Pre-filtro epipolar rápido (< 4.5 px respecto a pose ARCore inicial)
            const x2c = (kf2.featX[j] - kf2.cx) / kf2.fx;
            const y2c = -(kf2.featY[j] - kf2.cy) / kf2.fy;
            const alg = Math.abs(ex * x2c + ey * y2c - ez);
            const epipolarPx = alg / l2Norm;
            if (epipolarPx > 5.5) continue;

            const dist = popcount32(hi1 ^ kf2.featDescHi[j]) + popcount32(lo1 ^ kf2.featDescLo[j]);
            if (dist < bestDist) {
                secondDist = bestDist;
                bestDist = dist;
                bestJ = j;
            } else if (dist < secondDist) {
                secondDist = dist;
            }
        }

        if (bestJ < 0 || usedJ.has(bestJ)) continue;
        if (bestDist > 15 || bestDist * 10 > secondDist * 8) continue;

        const zncc = computePatchZncc5x5(
            kf1,
            kf1.featX[i],
            kf1.featY[i],
            kf2,
            kf2.featX[bestJ],
            kf2.featY[bestJ]
        );
        if (zncc < 0.58) continue;

        usedJ.add(bestJ);
        matches.push({ f1: i, f2: bestJ });
    }

    return matches;
}

interface SparseTrack {
    observations: Array<{ kfIdx: number; u: number; v: number }>;
    point: { x: number; y: number; z: number };
}

function solveLinear3x3(A: Float64Array, b: Float64Array): { x: number; y: number; z: number } | null {
    const M = [
        [A[0], A[1], A[2], b[0]],
        [A[3], A[4], A[5], b[1]],
        [A[6], A[7], A[8], b[2]],
    ];
    for (let col = 0; col < 3; col++) {
        let piv = col;
        let mx = Math.abs(M[col][col]);
        for (let r = col + 1; r < 3; r++) {
            const v = Math.abs(M[r][col]);
            if (v > mx) { mx = v; piv = r; }
        }
        if (mx < 1e-10) return null;
        if (piv !== col) [M[col], M[piv]] = [M[piv], M[col]];
        for (let r = col + 1; r < 3; r++) {
            const f = M[r][col] / M[col][col];
            for (let c = col; c < 4; c++) M[r][c] -= f * M[col][c];
        }
    }
    const z = M[2][3] / M[2][2];
    const y = (M[1][3] - M[1][2] * z) / M[1][1];
    const x = (M[0][3] - M[0][1] * y - M[0][2] * z) / M[0][0];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    return { x, y, z };
}

function invertSym3x3(A: Float64Array): Float64Array | null {
    const a00 = A[0], a01 = A[1], a02 = A[2];
    const a11 = A[4], a12 = A[5];
    const a22 = A[8];

    const c00 = a11 * a22 - a12 * a12;
    const c01 = -(a01 * a22 - a12 * a02);
    const c02 = a01 * a12 - a11 * a02;
    const c11 = a00 * a22 - a02 * a02;
    const c12 = -(a00 * a12 - a01 * a02);
    const c22 = a00 * a11 - a01 * a01;

    const det = a00 * c00 + a01 * c01 + a02 * c02;
    if (Math.abs(det) < 1e-12) return null;
    const inv = 1 / det;
    return new Float64Array([
        c00 * inv, c01 * inv, c02 * inv,
        c01 * inv, c11 * inv, c12 * inv,
        c02 * inv, c12 * inv, c22 * inv,
    ]);
}

function solveDenseLinearSystem(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
    const M = new Float64Array(n * (n + 1));
    for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
            M[r * (n + 1) + c] = A[r * n + c];
        }
        M[r * (n + 1) + n] = b[r];
    }

    for (let col = 0; col < n; col++) {
        let piv = col;
        let maxAbs = Math.abs(M[col * (n + 1) + col]);
        for (let r = col + 1; r < n; r++) {
            const v = Math.abs(M[r * (n + 1) + col]);
            if (v > maxAbs) { maxAbs = v; piv = r; }
        }
        if (maxAbs < 1e-12) return null;
        if (piv !== col) {
            for (let c = col; c <= n; c++) {
                const tmp = M[col * (n + 1) + c];
                M[col * (n + 1) + c] = M[piv * (n + 1) + c];
                M[piv * (n + 1) + c] = tmp;
            }
        }
        const diag = M[col * (n + 1) + col];
        for (let r = col + 1; r < n; r++) {
            const f = M[r * (n + 1) + col] / diag;
            if (f === 0) continue;
            for (let c = col; c <= n; c++) {
                M[r * (n + 1) + c] -= f * M[col * (n + 1) + c];
            }
        }
    }

    const x = new Float64Array(n);
    for (let r = n - 1; r >= 0; r--) {
        let sum = M[r * (n + 1) + n];
        for (let c = r + 1; c < n; c++) {
            sum -= M[r * (n + 1) + c] * x[c];
        }
        x[r] = sum / M[r * (n + 1) + r];
        if (!Number.isFinite(x[r])) return null;
    }
    return x;
}

function triangulateTrack(
    keyframes: WorkingKeyframe[],
    obsList: Array<{ kfIdx: number; u: number; v: number }>,
    maxRadiusM: number
): { x: number; y: number; z: number } | null {
    if (obsList.length < 2) return null;

    const dirs: [number, number, number][] = [];
    for (const o of obsList) {
        const kf = keyframes[o.kfIdx];
        const xc = (o.u - kf.cx) / kf.fx;
        const yc = -(o.v - kf.cy) / kf.fy;
        const zc = -1.0;
        const invN = 1 / Math.hypot(xc, yc, 1.0);
        const r = kf.pose.rWc;
        dirs.push([
            (r[0] * xc + r[1] * yc + r[2] * zc) * invN,
            (r[3] * xc + r[4] * yc + r[5] * zc) * invN,
            (r[6] * xc + r[7] * yc + r[8] * zc) * invN,
        ]);
    }

    let minDot = 1;
    for (let i = 0; i < dirs.length; i++) {
        for (let j = i + 1; j < dirs.length; j++) {
            const d = dirs[i][0] * dirs[j][0] + dirs[i][1] * dirs[j][1] + dirs[i][2] * dirs[j][2];
            if (d < minDot) minDot = d;
        }
    }
    if (minDot > 0.99939) return null; // < ~2.0 deg paralaje

    const A = new Float64Array(9);
    const b = new Float64Array(3);
    for (let i = 0; i < obsList.length; i++) {
        const t = keyframes[obsList[i].kfIdx].pose.tWc;
        const [dx, dy, dz] = dirs[i];
        const p00 = 1 - dx * dx, p01 = -dx * dy, p02 = -dx * dz;
        const p11 = 1 - dy * dy, p12 = -dy * dz, p22 = 1 - dz * dz;
        A[0] += p00; A[1] += p01; A[2] += p02;
        A[3] += p01; A[4] += p11; A[5] += p12;
        A[6] += p02; A[7] += p12; A[8] += p22;
        b[0] += p00 * t[0] + p01 * t[1] + p02 * t[2];
        b[1] += p01 * t[0] + p11 * t[1] + p12 * t[2];
        b[2] += p02 * t[0] + p12 * t[1] + p22 * t[2];
    }

    const pt = solveLinear3x3(A, b);
    if (!pt) return null;

    for (const o of obsList) {
        const kf = keyframes[o.kfIdx];
        const r = kf.pose.rCw;
        const t = kf.pose.tCw;
        const xc = r[0] * pt.x + r[1] * pt.y + r[2] * pt.z + t[0];
        const yc = r[3] * pt.x + r[4] * pt.y + r[5] * pt.z + t[1];
        const zc = r[6] * pt.x + r[7] * pt.y + r[8] * pt.z + t[2];
        const depth = -zc;
        if (depth < 0.35 || depth > maxRadiusM * 2.5) return null;
        const pu = (xc / depth) * kf.fx + kf.cx;
        const pv = (-yc / depth) * kf.fy + kf.cy;
        if (Math.hypot(pu - o.u, pv - o.v) > 3.2) return null;
    }

    return pt;
}

/**
 * Bundle Adjustment acotado mediante Levenberg-Marquardt + Complemento de Schur
 * sobre poses (6 DOF) y puntos 3D, preservando ancla métrica ARCore/AprilTag.
 */
function runBoundedBundleAdjustment(
    keyframes: WorkingKeyframe[],
    tracks: SparseTrack[]
): { refinedPoseCount: number; meanReprojErrorPx: number } {
    const numCams = keyframes.length;
    if (numCams < 2 || tracks.length < 12) {
        return { refinedPoseCount: 0, meanReprojErrorPx: 0 };
    }

    const activeTracks = tracks.slice(0, 1200);
    const evalCostAndErrors = (): { huberCost: number; meanErrPx: number } => {
        let cost = 0;
        let errSum = 0;
        let obsCnt = 0;
        const huberDelta = 2.0;

        for (const tr of activeTracks) {
            const p = tr.point;
            for (const o of tr.observations) {
                const kf = keyframes[o.kfIdx];
                const r = kf.pose.rCw;
                const t = kf.pose.tCw;
                const xc = r[0] * p.x + r[1] * p.y + r[2] * p.z + t[0];
                const yc = r[3] * p.x + r[4] * p.y + r[5] * p.z + t[1];
                const zc = r[6] * p.x + r[7] * p.y + r[8] * p.z + t[2];
                const d = -zc;
                if (d < 0.25) {
                    cost += 50;
                    errSum += 10;
                    obsCnt++;
                    continue;
                }
                const ru = (xc / d) * kf.fx + kf.cx - o.u;
                const rv = (-yc / d) * kf.fy + kf.cy - o.v;
                const e = Math.hypot(ru, rv);
                errSum += e;
                obsCnt++;
                cost += e <= huberDelta ? 0.5 * (ru * ru + rv * rv) : huberDelta * (e - 0.5 * huberDelta);
            }
        }
        // Prior métrico hacia poses originales
        const wAnchor = 12.0;
        for (const kf of keyframes) {
            const dx = kf.pose.tWc[0] - kf.origTWc[0];
            const dy = kf.pose.tWc[1] - kf.origTWc[1];
            const dz = kf.pose.tWc[2] - kf.origTWc[2];
            cost += 0.5 * wAnchor * (dx * dx + dy * dy + dz * dz);
        }
        return {
            huberCost: cost,
            meanErrPx: obsCnt > 0 ? errSum / obsCnt : 0,
        };
    };

    const camDim = 6 * numCams;
    let lambda = 1e-2;
    let current = evalCostAndErrors();

    for (let iter = 0; iter < 5; iter++) {
        const Hcc = new Float64Array(camDim * camDim);
        const gc = new Float64Array(camDim);
        const HppInvList: Float64Array[] = [];
        const gpList: Float64Array[] = [];
        const validTrackFlags = new Uint8Array(activeTracks.length);

        // Acumular bloque de cámara, bloque por punto y bloques cruzados para complemento de Schur
        const trackCrossTerms: Array<Array<{ camIdx: number; Hcp: Float64Array }>> = [];

        for (let ti = 0; ti < activeTracks.length; ti++) {
            const tr = activeTracks[ti];
            const p = tr.point;
            const Hpp = new Float64Array(9);
            const gp = new Float64Array(3);
            const crossByCam = new Map<number, Float64Array>();

            for (const o of tr.observations) {
                const kf = keyframes[o.kfIdx];
                const r = kf.pose.rCw;
                const t = kf.pose.tCw;
                const xc = r[0] * p.x + r[1] * p.y + r[2] * p.z + t[0];
                const yc = r[3] * p.x + r[4] * p.y + r[5] * p.z + t[1];
                const zc = r[6] * p.x + r[7] * p.y + r[8] * p.z + t[2];
                const d = -zc;
                if (d < 0.25) continue;

                const invD = 1 / d;
                const invD2 = invD * invD;
                const ru = (xc * invD) * kf.fx + kf.cx - o.u;
                const rv = (-yc * invD) * kf.fy + kf.cy - o.v;
                const e = Math.hypot(ru, rv);
                const w = e > 2.0 ? 2.0 / e : 1.0;

                // J_proj (2x3)
                const j00 = kf.fx * invD, j02 = kf.fx * xc * invD2;
                const j11 = -kf.fy * invD, j12 = -kf.fy * yc * invD2;

                // J_X = J_proj * R_cw (2x3)
                const Jx = [
                    j00 * r[0] + j02 * r[6], j00 * r[1] + j02 * r[7], j00 * r[2] + j02 * r[8],
                    j11 * r[3] + j12 * r[6], j11 * r[4] + j12 * r[7], j11 * r[5] + j12 * r[8],
                ];
                // J_cam = [J_t (= -Jx), J_phi (= J_proj * (-[p_cam]_x))] (2x6)
                // -[p_cam]_x = [[0, zc, -yc], [-zc, 0, xc], [yc, -xc, 0]]
                const Jc = [
                    -Jx[0], -Jx[1], -Jx[2],
                    j02 * yc, j00 * zc - j02 * xc, -j00 * yc,
                    -Jx[3], -Jx[4], -Jx[5],
                    j11 * (-zc) + j12 * yc, -j12 * xc, j11 * xc,
                ];

                // Hpp += w * Jx^T * Jx ; gp += w * Jx^T * r
                for (let a = 0; a < 3; a++) {
                    gp[a] += w * (Jx[a] * ru + Jx[3 + a] * rv);
                    for (let b = 0; b < 3; b++) {
                        Hpp[a * 3 + b] += w * (Jx[a] * Jx[b] + Jx[3 + a] * Jx[3 + b]);
                    }
                }

                // Hcc[cam, cam] += w * Jc^T * Jc ; gc[cam] += w * Jc^T * r
                const base = o.kfIdx * 6;
                for (let a = 0; a < 6; a++) {
                    gc[base + a] += w * (Jc[a] * ru + Jc[6 + a] * rv);
                    for (let b = 0; b < 6; b++) {
                        Hcc[(base + a) * camDim + (base + b)] += w * (Jc[a] * Jc[b] + Jc[6 + a] * Jc[6 + b]);
                    }
                }

                let Hcp = crossByCam.get(o.kfIdx);
                if (!Hcp) {
                    Hcp = new Float64Array(18); // 6x3
                    crossByCam.set(o.kfIdx, Hcp);
                }
                for (let a = 0; a < 6; a++) {
                    for (let b = 0; b < 3; b++) {
                        Hcp[a * 3 + b] += w * (Jc[a] * Jx[b] + Jc[6 + a] * Jx[3 + b]);
                    }
                }
            }

            Hpp[0] += lambda + 1e-4;
            Hpp[4] += lambda + 1e-4;
            Hpp[8] += lambda + 1e-4;
            const HppInv = invertSym3x3(Hpp);
            if (!HppInv) {
                HppInvList.push(new Float64Array(9));
                gpList.push(gp);
                trackCrossTerms.push([]);
                continue;
            }
            validTrackFlags[ti] = 1;
            HppInvList.push(HppInv);
            gpList.push(gp);

            const crossArr = Array.from(crossByCam.entries()).map(([camIdx, Hcp]) => ({ camIdx, Hcp }));
            trackCrossTerms.push(crossArr);

            // Complemento de Schur: S -= Hcp * HppInv * Hcp^T ; rhs -= Hcp * HppInv * gp
            const HppInvGp = [
                HppInv[0] * gp[0] + HppInv[1] * gp[1] + HppInv[2] * gp[2],
                HppInv[3] * gp[0] + HppInv[4] * gp[1] + HppInv[5] * gp[2],
                HppInv[6] * gp[0] + HppInv[7] * gp[1] + HppInv[8] * gp[2],
            ];
            for (const cA of crossArr) {
                const baseA = cA.camIdx * 6;
                for (let r = 0; r < 6; r++) {
                    gc[baseA + r] -=
                        cA.Hcp[r * 3] * HppInvGp[0] +
                        cA.Hcp[r * 3 + 1] * HppInvGp[1] +
                        cA.Hcp[r * 3 + 2] * HppInvGp[2];
                }
                // tmp = cA.Hcp * HppInv (6x3)
                const tmp = new Float64Array(18);
                for (let r = 0; r < 6; r++) {
                    for (let c = 0; c < 3; c++) {
                        tmp[r * 3 + c] =
                            cA.Hcp[r * 3] * HppInv[c] +
                            cA.Hcp[r * 3 + 1] * HppInv[3 + c] +
                            cA.Hcp[r * 3 + 2] * HppInv[6 + c];
                    }
                }
                for (const cB of crossArr) {
                    const baseB = cB.camIdx * 6;
                    for (let r = 0; r < 6; r++) {
                        for (let c = 0; c < 6; c++) {
                            Hcc[(baseA + r) * camDim + (baseB + c)] -=
                                tmp[r * 3] * cB.Hcp[c * 3] +
                                tmp[r * 3 + 1] * cB.Hcp[c * 3 + 1] +
                                tmp[r * 3 + 2] * cB.Hcp[c * 3 + 2];
                        }
                    }
                }
            }
        }

        // Ancla métrica + damping LM en bloque de cámaras
        const wAnchor = 12.0;
        for (let ci = 0; ci < numCams; ci++) {
            const kf = keyframes[ci];
            const base = ci * 6;
            const dtx = kf.pose.tWc[0] - kf.origTWc[0];
            const dty = kf.pose.tWc[1] - kf.origTWc[1];
            const dtz = kf.pose.tWc[2] - kf.origTWc[2];
            gc[base] += wAnchor * dtx;
            gc[base + 1] += wAnchor * dty;
            gc[base + 2] += wAnchor * dtz;

            // Fijar más fuertemente cámara 0 para evitar deriva global (gauge)
            const gaugeMult = ci === 0 ? 50.0 : 1.0;
            for (let k = 0; k < 3; k++) {
                Hcc[(base + k) * camDim + (base + k)] += wAnchor * gaugeMult + lambda;
                Hcc[(base + 3 + k) * camDim + (base + 3 + k)] += 40.0 * gaugeMult + lambda;
            }
        }

        const rhs = new Float64Array(camDim);
        for (let i = 0; i < camDim; i++) rhs[i] = -gc[i];

        const deltaCam = solveDenseLinearSystem(Hcc, rhs, camDim);
        if (!deltaCam) {
            lambda *= 4;
            continue;
        }

        // Respaldar poses y puntos actuales para rollback si no mejora
        const savedPoses = keyframes.map((kf) => ({
            rCw: Float64Array.from(kf.pose.rCw),
            tWc: [kf.pose.tWc[0], kf.pose.tWc[1], kf.pose.tWc[2]] as [number, number, number],
        }));
        const savedPts = activeTracks.map((tr) => ({ ...tr.point }));

        for (let ci = 0; ci < numCams; ci++) {
            const base = ci * 6;
            const dtx = clamp(deltaCam[base], -0.15, 0.15);
            const dty = clamp(deltaCam[base + 1], -0.15, 0.15);
            const dtz = clamp(deltaCam[base + 2], -0.15, 0.15);
            const drx = clamp(deltaCam[base + 3], -0.05, 0.05);
            const dry = clamp(deltaCam[base + 4], -0.05, 0.05);
            const drz = clamp(deltaCam[base + 5], -0.05, 0.05);

            const kf = keyframes[ci];
            const newT: [number, number, number] = [
                kf.pose.tWc[0] + dtx,
                kf.pose.tWc[1] + dty,
                kf.pose.tWc[2] + dtz,
            ];
            // Acotar corrección total desde VIO original a <= 0.35 m
            const totalDisp = Math.hypot(
                newT[0] - kf.origTWc[0],
                newT[1] - kf.origTWc[1],
                newT[2] - kf.origTWc[2]
            );
            if (totalDisp <= 0.35) {
                const Rdelta = rodriguesExp(drx, dry, drz);
                const newRCw = mul3x3(Rdelta, kf.pose.rCw);
                updatePoseFromCameraWorld(kf.pose, newRCw, newT);
            }
        }

        // Retro-sustitución de puntos: delta_p = -HppInv * (gp + sum Hcp^T * delta_c)
        for (let ti = 0; ti < activeTracks.length; ti++) {
            if (!validTrackFlags[ti]) continue;
            const HppInv = HppInvList[ti];
            const gp = gpList[ti];
            const rhsP = [gp[0], gp[1], gp[2]];
            for (const cA of trackCrossTerms[ti]) {
                const base = cA.camIdx * 6;
                for (let b = 0; b < 3; b++) {
                    for (let r = 0; r < 6; r++) {
                        rhsP[b] += cA.Hcp[r * 3 + b] * deltaCam[base + r];
                    }
                }
            }
            const dx = -(HppInv[0] * rhsP[0] + HppInv[1] * rhsP[1] + HppInv[2] * rhsP[2]);
            const dy = -(HppInv[3] * rhsP[0] + HppInv[4] * rhsP[1] + HppInv[5] * rhsP[2]);
            const dz = -(HppInv[6] * rhsP[0] + HppInv[7] * rhsP[1] + HppInv[8] * rhsP[2]);
            if (Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz) && Math.hypot(dx, dy, dz) < 0.6) {
                activeTracks[ti].point.x += dx;
                activeTracks[ti].point.y += dy;
                activeTracks[ti].point.z += dz;
            }
        }

        const next = evalCostAndErrors();
        if (next.huberCost <= current.huberCost + 1e-6) {
            current = next;
            lambda = Math.max(1e-4, lambda * 0.5);
        } else {
            // Rollback
            for (let ci = 0; ci < numCams; ci++) {
                updatePoseFromCameraWorld(keyframes[ci].pose, savedPoses[ci].rCw, savedPoses[ci].tWc);
            }
            for (let ti = 0; ti < activeTracks.length; ti++) {
                activeTracks[ti].point = savedPts[ti];
            }
            lambda *= 4;
        }
    }

    const participatingCams = new Set<number>();
    for (const tr of activeTracks) {
        for (const o of tr.observations) participatingCams.add(o.kfIdx);
    }

    return {
        refinedPoseCount: participatingCams.size,
        meanReprojErrorPx: Number(current.meanErrPx.toFixed(3)),
    };
}

/**
 * Calcula vecinos cercanos (hasta 4 vistas) en orden angular/espacial.
 */
function selectNeighborsForView(
    orderedIndex: number,
    orderedKeyframes: WorkingKeyframe[],
    maxNeighbors = 4
): WorkingKeyframe[] {
    const n = orderedKeyframes.length;
    if (n <= 1) return [];
    const offsets = n >= 6 ? [-2, -1, 1, 2] : [-1, 1, -2, 2];
    const seen = new Set<number>([orderedIndex]);
    const out: WorkingKeyframe[] = [];
    for (const off of offsets) {
        if (out.length >= maxNeighbors) break;
        const ni = ((orderedIndex + off) % n + n) % n;
        if (seen.has(ni)) continue;
        seen.add(ni);
        out.push(orderedKeyframes[ni]);
    }
    return out;
}

/**
 * Intersección de rayo XZ (origX + d * dirX, origZ + d * dirZ) con cilindro vertical (cx, cz, R).
 * Retorna intervalo [dMinHit, dMaxHit] con d > 0, o null si no intersecta.
 */
function intersectRayCylinderXZ(
    ox: number,
    oz: number,
    dx: number,
    dz: number,
    cx: number,
    cz: number,
    R: number
): [number, number] | null {
    const fx = ox - cx;
    const fz = oz - cz;
    const a = dx * dx + dz * dz;
    if (a < 1e-9) {
        return Math.hypot(fx, fz) <= R ? [0, 1e6] : null;
    }
    const b = 2 * (fx * dx + fz * dz);
    const c = fx * fx + fz * fz - R * R;
    const disc = b * b - 4 * a * c;
    if (disc < 0) return null;
    const s = Math.sqrt(disc);
    const t1 = (-b - s) / (2 * a);
    const t2 = (-b + s) / (2 * a);
    if (t2 <= 0) return null;
    return [Math.max(0, t1), t2];
}

/**
 * Etapa MVS Multi-Vista Plane-Sweep en profundidad inversa (64 pasos), ZNCC 5×5 sobre hasta 4 vecinos,
 * y verificación de consistencia geométrica <= 6%.
 */
function runDensePlaneSweepMvs(
    orderedKeyframes: WorkingKeyframe[],
    walkCenterX: number,
    walkCenterZ: number,
    rWalkMedian: number,
    fenceRadii: Float64Array | null,
    fallbackMaxR: number,
    minGroundY: number,
    maxCamY: number
): Array<{ x: number; y: number; z: number }> {
    const sweptKeyframes =
        orderedKeyframes.length > 24
            ? selectKeyframesUniformly(orderedKeyframes, 24)
            : orderedKeyframes;
    const totalKf = sweptKeyframes.length;
    if (totalKf < 3) return [];

    const DEPTH_STEPS = 64;
    const dMin = Math.max(0.35, 0.20 * rWalkMedian);
    const dMax = Math.max(2.20 * rWalkMedian, 25.0);
    const invDMax = 1 / dMax;
    const invDMin = 1 / dMin;
    const invStep = (invDMin - invDMax) / (DEPTH_STEPS - 1);

    const depths = new Float64Array(DEPTH_STEPS);
    for (let s = 0; s < DEPTH_STEPS; s++) {
        const invD = invDMax + s * invStep;
        depths[s] = 1 / invD;
    }

    const roiMaxR = fenceRadii ? Math.max(...Array.from(fenceRadii)) * 1.02 : fallbackMaxR * 1.02;
    const stride = totalKf >= 16 ? 4 : 3;
    const w0 = sweptKeyframes[0].width;
    const h0 = sweptKeyframes[0].height;
    const gw = Math.ceil(w0 / stride);
    const gh = Math.ceil(h0 / stride);

    // Mapas de profundidad por keyframe para consistencia geométrica en Paso 2
    const depthMaps = sweptKeyframes.map(() => new Float32Array(gw * gh));
    const neighborsByKf = sweptKeyframes.map((_, idx) => selectNeighborsForView(idx, sweptKeyframes, 4));
    const refPatchNorm = new Float32Array(25);
    const stepScores = new Float32Array(DEPTH_STEPS);

    // Paso 1: Plane-sweep ZNCC 5x5 en profundidad inversa (64 pasos)
    for (let ki = 0; ki < totalKf; ki++) {
        const ref = sweptKeyframes[ki];
        const neighbors = neighborsByKf[ki];
        if (neighbors.length < 2) continue;

        const dMap = depthMaps[ki];
        const rw = ref.width;
        const rh = ref.height;
        const rWc = ref.pose.rWc;
        const tWc = ref.pose.tWc;
        const refOx = tWc[0];
        const refOy = tWc[1];
        const refOz = tWc[2];

        for (let gy = 1; gy < gh - 1; gy++) {
            const v = gy * stride;
            if (v < 3 || v >= rh - 3) continue;
            for (let gx = 1; gx < gw - 1; gx++) {
                const u = gx * stride;
                if (u < 3 || u >= rw - 3) continue;

                const pIdx = v * rw + u;
                const invStdRef = ref.patchInvStd[pIdx];
                if (invStdRef === 0) continue;

                // Rayo en cámara ARCore y en mundo
                const xc = (u - ref.cx) / ref.fx;
                const yc = -(v - ref.cy) / ref.fy;
                const zc = -1.0;
                const dxW = rWc[0] * xc + rWc[1] * yc + rWc[2] * zc;
                const dyW = rWc[3] * xc + rWc[4] * yc + rWc[5] * zc;
                const dzW = rWc[6] * xc + rWc[7] * yc + rWc[8] * zc;

                // Prefiltro cilindro Walk-Ring para acotar rango de pasos sStart..sEnd
                const rayHit = intersectRayCylinderXZ(refOx, refOz, dxW, dzW, walkCenterX, walkCenterZ, roiMaxR);
                if (!rayHit) continue;
                const zMinHit = Math.max(dMin, rayHit[0]);
                const zMaxHit = Math.min(dMax, rayHit[1]);
                if (zMinHit >= zMaxHit) continue;

                const sStart = Math.max(0, Math.floor((1 / zMaxHit - invDMax) / invStep));
                const sEnd = Math.min(DEPTH_STEPS - 1, Math.ceil((1 / zMinHit - invDMax) / invStep));
                if (sStart > sEnd) continue;

                // Precomputar (R_k - mean_R) / (25 * std_R) una sola vez para el pixel de referencia
                const meanRef = ref.patchMean[pIdx];
                const factorRef = 0.04 * invStdRef;
                let kOff = 0;
                for (let dy = -2; dy <= 2; dy++) {
                    const rr = (v + dy) * rw + u;
                    for (let dx = -2; dx <= 2; dx++) {
                        refPatchNorm[kOff++] = (ref.luma[rr + dx] - meanRef) * factorRef;
                    }
                }

                let bestS = -1;
                let bestScore = -1;
                stepScores.fill(-1);

                for (let s = sStart; s <= sEnd; s++) {
                    const d = depths[s];
                    const wx = refOx + d * dxW;
                    const wy = refOy + d * dyW;
                    const wz = refOz + d * dzW;
                    if (wy < minGroundY - 0.6 || wy > maxCamY + 14.0) continue;

                    let top1 = -1;
                    let top2 = -1;
                    let validViews = 0;

                    for (let ni = 0; ni < neighbors.length; ni++) {
                        const nb = neighbors[ni];
                        const nr = nb.pose.rCw;
                        const nt = nb.pose.tCw;
                        const nxc = nr[0] * wx + nr[1] * wy + nr[2] * wz + nt[0];
                        const nyc = nr[3] * wx + nr[4] * wy + nr[5] * wz + nt[1];
                        const nzc = nr[6] * wx + nr[7] * wy + nr[8] * wz + nt[2];
                        const nd = -nzc;
                        if (nd < 0.25) continue;

                        const nuF = (nxc / nd) * nb.fx + nb.cx + 0.5;
                        const nvF = (-nyc / nd) * nb.fy + nb.cy + 0.5;
                        const nbW = nb.width;
                        const nbH = nb.height;
                        if (nuF < 2 || nuF >= nbW - 2 || nvF < 2 || nvF >= nbH - 2) continue;
                        const nu = nuF | 0;
                        const nv = nvF | 0;

                        const nIdx = nv * nbW + nu;
                        const nInvStd = nb.patchInvStd[nIdx];
                        if (nInvStd === 0) continue;

                        const nbLuma = nb.luma;
                        let dot = 0;
                        let p = 0;
                        for (let dy = -2; dy <= 2; dy++) {
                            const nRow = (nv + dy) * nbW + nu;
                            dot +=
                                refPatchNorm[p] * nbLuma[nRow - 2] +
                                refPatchNorm[p + 1] * nbLuma[nRow - 1] +
                                refPatchNorm[p + 2] * nbLuma[nRow] +
                                refPatchNorm[p + 3] * nbLuma[nRow + 1] +
                                refPatchNorm[p + 4] * nbLuma[nRow + 2];
                            p += 5;
                        }
                        const zncc = dot * nInvStd;
                        validViews++;
                        if (zncc > top1) {
                            top2 = top1;
                            top1 = zncc;
                        } else if (zncc > top2) {
                            top2 = zncc;
                        }
                    }

                    if (validViews < 2) continue;
                    const score = top2 > -0.5 ? 0.5 * (top1 + top2) : top1;
                    stepScores[s] = score;
                    if (score > bestScore) {
                        bestScore = score;
                        bestS = s;
                    }
                }

                if (bestS < 0 || bestScore < 0.55) continue;

                // Verificar prominencia de pico frente a profundidades no adyacentes
                let secondPeak = -1;
                for (let s = sStart; s <= sEnd; s++) {
                    if (Math.abs(s - bestS) <= 2) continue;
                    if (stepScores[s] > secondPeak) secondPeak = stepScores[s];
                }
                if (secondPeak > -0.5 && bestScore - secondPeak < 0.02) continue;

                // Refinamiento parabólico sub-paso en profundidad inversa
                let refinedInvD = 1 / depths[bestS];
                if (bestS > 0 && bestS < DEPTH_STEPS - 1) {
                    const sL = stepScores[bestS - 1];
                    const sC = stepScores[bestS];
                    const sR = stepScores[bestS + 1];
                    if (sL > 0 && sR > 0) {
                        const denom = 2 * (sL - 2 * sC + sR);
                        if (Math.abs(denom) > 1e-4) {
                            const deltaS = clamp((0.5 * (sL - sR)) / denom, -0.5, 0.5);
                            refinedInvD += deltaS * invStep;
                        }
                    }
                }
                dMap[gy * gw + gx] = 1 / Math.max(invDMax * 0.9, refinedInvD);
            }
        }
    }

    // Paso 2: Consistencia geométrica multi-vista (<= 6% relativo en >= 2 vecinos) + recinto Walk-Ring
    const rawMvsPoints: Array<{ x: number; y: number; z: number }> = [];
    const kfToOrderedIdx = new Map<WorkingKeyframe, number>();
    sweptKeyframes.forEach((kf, idx) => kfToOrderedIdx.set(kf, idx));

    for (let ki = 0; ki < totalKf; ki++) {
        const ref = sweptKeyframes[ki];
        const dMap = depthMaps[ki];
        const neighbors = neighborsByKf[ki];
        const rWc = ref.pose.rWc;
        const tWc = ref.pose.tWc;

        for (let gy = 1; gy < gh - 1; gy++) {
            const v = gy * stride;
            for (let gx = 1; gx < gw - 1; gx++) {
                const d = dMap[gy * gw + gx];
                if (d <= 0) continue;

                const u = gx * stride;
                const xc = (u - ref.cx) / ref.fx;
                const yc = -(v - ref.cy) / ref.fy;
                const wx = tWc[0] + d * (rWc[0] * xc + rWc[1] * yc - rWc[2]);
                const wy = tWc[1] + d * (rWc[3] * xc + rWc[4] * yc - rWc[5]);
                const wz = tWc[2] + d * (rWc[6] * xc + rWc[7] * yc - rWc[8]);

                if (!isInsideWalkFence(wx, wz, walkCenterX, walkCenterZ, fenceRadii, fallbackMaxR)) {
                    continue;
                }

                let consistentCount = 0;
                for (const nb of neighbors) {
                    const nbIdx = kfToOrderedIdx.get(nb)!;
                    const nbMap = depthMaps[nbIdx];
                    const nr = nb.pose.rCw;
                    const nt = nb.pose.tCw;
                    const nxc = nr[0] * wx + nr[1] * wy + nr[2] * wz + nt[0];
                    const nyc = nr[3] * wx + nr[4] * wy + nr[5] * wz + nt[1];
                    const nzc = nr[6] * wx + nr[7] * wy + nr[8] * wz + nt[2];
                    const dProj = -nzc;
                    if (dProj < 0.25) continue;

                    const nu = (nxc / dProj) * nb.fx + nb.cx;
                    const nv = (-nyc / dProj) * nb.fy + nb.cy;
                    const ngx = Math.round(nu / stride);
                    const ngy = Math.round(nv / stride);
                    if (ngx < 0 || ngx >= gw || ngy < 0 || ngy >= gh) continue;

                    const dNb = nbMap[ngy * gw + ngx];
                    if (dNb <= 0) continue;
                    const relErr = Math.abs(dProj - dNb) / Math.max(dProj, dNb);
                    if (relErr <= 0.06) {
                        consistentCount++;
                    }
                }

                if (consistentCount >= 2) {
                    rawMvsPoints.push({ x: wx, y: wy, z: wz });
                }
            }
        }
    }

    return rawMvsPoints;
}

/**
 * Filtro SOR (Statistical Outlier Removal) O(N) por hash espacial 3D.
 */
function applyStatisticalOutlierRemoval(
    points: Array<{ x: number; y: number; z: number }>,
    cellSizeM = 0.40,
    kNeighbors = 8,
    stdMult = 1.6
): Array<{ x: number; y: number; z: number }> {
    if (points.length <= 24) return points;

    const invCell = 1 / cellSizeM;
    const grid = new Map<string, number[]>();
    for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const ix = Math.floor(p.x * invCell);
        const iy = Math.floor(p.y * invCell);
        const iz = Math.floor(p.z * invCell);
        const key = `${ix},${iy},${iz}`;
        let list = grid.get(key);
        if (!list) {
            list = [];
            grid.set(key, list);
        }
        list.push(i);
    }

    const meanDists = new Float64Array(points.length);
    const validMask = new Uint8Array(points.length);
    let sumMeans = 0;
    let validCnt = 0;

    for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const ix = Math.floor(p.x * invCell);
        const iy = Math.floor(p.y * invCell);
        const iz = Math.floor(p.z * invCell);

        const dists: number[] = [];
        for (let dz = -1; dz <= 1; dz++) {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const list = grid.get(`${ix + dx},${iy + dy},${iz + dz}`);
                    if (!list) continue;
                    for (let j = 0; j < list.length; j++) {
                        const idx = list[j];
                        if (idx === i) continue;
                        const q = points[idx];
                        const d = Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
                        dists.push(d);
                    }
                }
            }
        }

        if (dists.length < 3) continue;
        dists.sort((a, b) => a - b);
        const usedK = Math.min(kNeighbors, dists.length);
        let s = 0;
        for (let k = 0; k < usedK; k++) s += dists[k];
        const md = s / usedK;
        meanDists[i] = md;
        validMask[i] = 1;
        sumMeans += md;
        validCnt++;
    }

    if (validCnt < 12) return points;
    const globalMean = sumMeans / validCnt;
    let varSum = 0;
    for (let i = 0; i < points.length; i++) {
        if (!validMask[i]) continue;
        const diff = meanDists[i] - globalMean;
        varSum += diff * diff;
    }
    const globalStd = Math.sqrt(varSum / validCnt);
    const threshold = globalMean + stdMult * globalStd;

    const filtered: Array<{ x: number; y: number; z: number }> = [];
    for (let i = 0; i < points.length; i++) {
        if (validMask[i] && meanDists[i] <= threshold) {
            filtered.push(points[i]);
        }
    }
    return filtered.length >= 12 ? filtered : points;
}

export async function runSovereignCloudSfmMvs(input: {
    keyframes: CloudSfmMvsKeyframeInput[];
    walkRing: Array<{ x: number; y: number; z: number }>;
    seedPointsM?: Array<{ x: number; y: number; z: number }>;
    groundSamplesM?: Array<{ x: number; y: number; z: number }>;
    maxKeyframes?: number;
    dualTagBarDistanceM?: number;
    singleTagSizeM?: number;
}): Promise<CloudSfmMvsResult> {
    const startMs = Date.now();
    const maxKeyframes = Math.max(2, Math.min(64, Math.round(input.maxKeyframes ?? 36)));
    const selectedInputs = selectKeyframesUniformly(input.keyframes || [], maxKeyframes);

    // 1. Decodificación dual vía `sharp`
    const hiResFrames: DecodedKeyframeLuma[] = [];
    const lowResPayloads: Array<{
        input: CloudSfmMvsKeyframeInput;
        width: number;
        height: number;
        luma: Uint8Array;
    }> = [];

    await Promise.all(
        selectedInputs.map(async (kf) => {
            if (!kf || !Buffer.isBuffer(kf.imageBuffer) || kf.imageBuffer.length < 16) return;
            try {
                const { data, info } = await sharp(kf.imageBuffer)
                    .rotate()
                    .resize({ width: 640, height: 480, fit: 'inside', withoutEnlargement: true })
                    .grayscale()
                    .raw()
                    .toBuffer({ resolveWithObject: true });

                const wHi = info.width;
                const hHi = info.height;
                if (wHi < 32 || hHi < 24) return;
                const lumaHi = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

                hiResFrames.push({
                    index: kf.index,
                    width: wHi,
                    height: hHi,
                    luma: lumaHi,
                    pose: kf.pose,
                    intrinsics: kf.intrinsics,
                });

                const lo = downsampleLuma(lumaHi, wHi, hHi, 320, 240);
                lowResPayloads.push({
                    input: kf,
                    width: lo.width,
                    height: lo.height,
                    luma: lo.luma,
                });
            } catch {
                // Ignorar keyframe corrupto sin abortar reconstrucción multi-vista
            }
        })
    );

    hiResFrames.sort((a, b) => a.index - b.index);
    lowResPayloads.sort((a, b) => a.input.index - b.input.index);

    // 2. Detección pasiva opcional AprilTag (Modalidad 2B)
    const aprilTagScale = detectAprilTagScaleFromKeyframes(hiResFrames, {
        dualTagBarDistanceM: input.dualTagBarDistanceM,
        singleTagSizeM: input.singleTagSizeM,
    });
    const effectiveScaleMultiplier =
        aprilTagScale.detected && aprilTagScale.confidence >= 0.70 ? aprilTagScale.scaleFactor : 1.0;

    if (lowResPayloads.length < 2) {
        return {
            reconstructedPointsM: [],
            refinedPoseCount: 0,
            keyframeCount: lowResPayloads.length,
            baMeanReprojErrorPx: 0,
            mvsPointCount: 0,
            triangulatedFeatureCount: 0,
            aprilTagScale,
            effectiveScaleMultiplier,
            durationMs: Date.now() - startMs,
            source: 'SOVEREIGN_CLOUD_SFM_MVS_V40',
        };
    }

    // Escalar walkRing y groundSamplesM con effectiveScaleMultiplier
    const scaledWalkRing = (input.walkRing || []).map((p) => ({
        x: p.x * effectiveScaleMultiplier,
        y: p.y * effectiveScaleMultiplier,
        z: p.z * effectiveScaleMultiplier,
    }));

    const centerSource =
        scaledWalkRing.length >= 4
            ? scaledWalkRing
            : lowResPayloads.map((p) => {
                  const t = p.input.pose.t ?? [p.input.pose.tx, p.input.pose.ty, p.input.pose.tz];
                  return { x: t[0] * effectiveScaleMultiplier, z: t[2] * effectiveScaleMultiplier };
              });
    const [walkCenterX, walkCenterZ] = computeAngularWalkCenterXZ(centerSource);

    const walkRadiiSamples = centerSource.map((p) => Math.hypot(p.x - walkCenterX, p.z - walkCenterZ)).sort((a, b) => a - b);
    const rWalkMedian = walkRadiiSamples.length > 0 ? Math.max(1.2, walkRadiiSamples[Math.floor(walkRadiiSamples.length / 2)]) : 4.5;
    const fallbackMaxR = walkRadiiSamples.length > 0 ? Math.max(1.5, walkRadiiSamples[walkRadiiSamples.length - 1]) : 5.5;
    const fenceRadii = buildWalkFenceRadii(scaledWalkRing, walkCenterX, walkCenterZ);

    let minGroundY = Infinity;
    for (const g of input.groundSamplesM || []) {
        const y = g.y * effectiveScaleMultiplier;
        if (y < minGroundY) minGroundY = y;
    }
    let maxCamY = -Infinity;
    let minCamY = Infinity;
    for (const p of lowResPayloads) {
        const y = (p.input.pose.t?.[1] ?? p.input.pose.ty) * effectiveScaleMultiplier;
        if (y > maxCamY) maxCamY = y;
        if (y < minCamY) minCamY = y;
    }
    if (!Number.isFinite(minGroundY)) {
        minGroundY = minCamY - 2.0;
    }

    // 3. Preparar WorkingKeyframes (320x240) ordenados por azimut alrededor de walkCenterXZ
    const workingKfs: WorkingKeyframe[] = lowResPayloads.map((item) => {
        const pose = buildInternalPose(item.input.pose, effectiveScaleMultiplier);
        const intr = item.input.intrinsics;
        const sx = item.width / Math.max(1, intr.widthPx);
        const sy = item.height / Math.max(1, intr.heightPx);
        const az = Math.atan2(pose.tWc[2] - walkCenterZ, pose.tWc[0] - walkCenterX);
        const wk: WorkingKeyframe = {
            index: item.input.index,
            width: item.width,
            height: item.height,
            luma: item.luma,
            fx: intr.fx * sx,
            fy: intr.fy * sy,
            cx: intr.cx * sx,
            cy: intr.cy * sy,
            pose,
            origTWc: [pose.tWc[0], pose.tWc[1], pose.tWc[2]],
            azimuthRad: az,
            featX: new Float32Array(0),
            featY: new Float32Array(0),
            featDescHi: new Uint32Array(0),
            featDescLo: new Uint32Array(0),
            featCount: 0,
            patchMean: new Float32Array(0),
            patchInvStd: new Float32Array(0),
        };
        prepareWorkingKeyframe(wk);
        return wk;
    });

    workingKfs.sort((a, b) => a.azimuthRad - b.azimuthRad);

    // 4. Etapa SfM: emparejamiento hasta 4 vecinos cercanos + tracks + triangulación + BA
    const parent = new Map<string, string>();
    const findRoot = (k: string): string => {
        let cur = k;
        while (parent.get(cur) !== cur) {
            const p = parent.get(cur) ?? cur;
            parent.set(cur, parent.get(p) ?? p);
            cur = p;
        }
        return cur;
    };
    const unionKeys = (a: string, b: string) => {
        const ra = findRoot(a);
        const rb = findRoot(b);
        if (ra !== rb) parent.set(rb, ra);
    };

    for (let ki = 0; ki < workingKfs.length; ki++) {
        const neighbors = selectNeighborsForView(ki, workingKfs, 4);
        for (const nb of neighbors) {
            const nj = workingKfs.indexOf(nb);
            if (nj <= ki) continue;
            const pairs = matchKeyframePair(workingKfs[ki], nb);
            for (const m of pairs) {
                const k1 = `${ki}:${m.f1}`;
                const k2 = `${nj}:${m.f2}`;
                if (!parent.has(k1)) parent.set(k1, k1);
                if (!parent.has(k2)) parent.set(k2, k2);
                unionKeys(k1, k2);
            }
        }
    }

    const trackGroups = new Map<string, Map<number, { u: number; v: number }>>();
    for (const key of parent.keys()) {
        const root = findRoot(key);
        const [kfStr, fStr] = key.split(':');
        const kfIdx = Number(kfStr);
        const fIdx = Number(fStr);
        let obsByKf = trackGroups.get(root);
        if (!obsByKf) {
            obsByKf = new Map();
            trackGroups.set(root, obsByKf);
        }
        if (!obsByKf.has(kfIdx)) {
            obsByKf.set(kfIdx, {
                u: workingKfs[kfIdx].featX[fIdx],
                v: workingKfs[kfIdx].featY[fIdx],
            });
        }
    }

    const sparseTracks: SparseTrack[] = [];
    const maxRBound = Math.max(fallbackMaxR * 2.5, 25.0);
    for (const obsByKf of trackGroups.values()) {
        if (obsByKf.size < 2) continue;
        const obsList = Array.from(obsByKf.entries()).map(([kfIdx, uv]) => ({ kfIdx, u: uv.u, v: uv.v }));
        const pt = triangulateTrack(workingKfs, obsList, maxRBound);
        if (!pt) continue;
        sparseTracks.push({ observations: obsList, point: pt });
    }

    const baStats = runBoundedBundleAdjustment(workingKfs, sparseTracks);

    // 5. Etapa MVS Multi-Vista
    const mvsPoints = runDensePlaneSweepMvs(
        workingKfs,
        walkCenterX,
        walkCenterZ,
        rWalkMedian,
        fenceRadii,
        fallbackMaxR,
        minGroundY,
        maxCamY
    );

    const fencedSfmPoints = sparseTracks
        .map((tr) => tr.point)
        .filter(
            (p) =>
                isInsideWalkFence(p.x, p.z, walkCenterX, walkCenterZ, fenceRadii, fallbackMaxR) &&
                p.y >= minGroundY - 0.6 &&
                p.y <= maxCamY + 14.0
        );

    const combined = mvsPoints.concat(fencedSfmPoints);
    const cleaned = applyStatisticalOutlierRemoval(combined, 0.40, 8, 1.6);

    const roundPt = (p: { x: number; y: number; z: number }) => ({
        x: Number(p.x.toFixed(4)),
        y: Number(p.y.toFixed(4)),
        z: Number(p.z.toFixed(4)),
    });

    const reconstructedPointsM = cleaned.map(roundPt);

    return {
        reconstructedPointsM,
        refinedPoseCount: baStats.refinedPoseCount,
        keyframeCount: workingKfs.length,
        baMeanReprojErrorPx: baStats.meanReprojErrorPx,
        mvsPointCount: mvsPoints.length,
        triangulatedFeatureCount: sparseTracks.length,
        aprilTagScale,
        effectiveScaleMultiplier,
        durationMs: Date.now() - startMs,
        source: 'SOVEREIGN_CLOUD_SFM_MVS_V40',
    };
}
