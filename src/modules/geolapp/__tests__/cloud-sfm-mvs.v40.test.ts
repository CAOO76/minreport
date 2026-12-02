import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
    TAG16H5_CODES,
    TAG36H11_CODES,
    detectAprilTagScaleFromKeyframes,
    detectAprilTagsInLuma,
    renderAprilTagPattern,
} from '../photogrammetry/apriltag-scale.service';
import {
    runSovereignCloudSfmMvs,
    type CloudSfmMvsKeyframeInput,
} from '../photogrammetry/cloud-sfm-mvs.service';

function lookAtCameraPose(
    camPos: [number, number, number],
    target: [number, number, number]
): {
    tx: number;
    ty: number;
    tz: number;
    qx: number;
    qy: number;
    qz: number;
    qw: number;
    r: number[];
    t: [number, number, number];
} {
    // Convención ARCore / OpenGL: +X derecha, +Y arriba, -Z adelante
    let fx = target[0] - camPos[0];
    let fy = target[1] - camPos[1];
    let fz = target[2] - camPos[2];
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;

    const zc: [number, number, number] = [-fx, -fy, -fz];
    // right = forward x worldUp(0,1,0)
    let rx = -fz;
    let ry = 0;
    let rz = fx;
    const rl = Math.hypot(rx, ry, rz) || 1;
    rx /= rl; ry /= rl; rz /= rl;

    // up = zc x right
    const ux = zc[1] * rz - zc[2] * ry;
    const uy = zc[2] * rx - zc[0] * rz;
    const uz = zc[0] * ry - zc[1] * rx;

    // R_wc columnas = [right, up, zc] -> row-major
    const r = [
        rx, ux, zc[0],
        ry, uy, zc[1],
        rz, uz, zc[2],
    ];

    // Convertir R_wc a cuaternión
    const m00 = r[0], m01 = r[1], m02 = r[2];
    const m10 = r[3], m11 = r[4], m12 = r[5];
    const m20 = r[6], m21 = r[7], m22 = r[8];
    const trace = m00 + m11 + m22;
    let qx = 0, qy = 0, qz = 0, qw = 1;
    if (trace > 0) {
        const s = Math.sqrt(trace + 1) * 2;
        qw = 0.25 * s;
        qx = (m21 - m12) / s;
        qy = (m02 - m20) / s;
        qz = (m10 - m01) / s;
    } else if (m00 > m11 && m00 > m22) {
        const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
        qw = (m21 - m12) / s;
        qx = 0.25 * s;
        qy = (m01 + m10) / s;
        qz = (m02 + m20) / s;
    } else if (m11 > m22) {
        const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
        qw = (m02 - m20) / s;
        qx = (m01 + m10) / s;
        qy = 0.25 * s;
        qz = (m12 + m21) / s;
    } else {
        const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
        qw = (m10 - m01) / s;
        qx = (m02 + m20) / s;
        qy = (m12 + m21) / s;
        qz = 0.25 * s;
    }
    const qLen = Math.hypot(qx, qy, qz, qw) || 1;
    return {
        tx: camPos[0],
        ty: camPos[1],
        tz: camPos[2],
        qx: qx / qLen,
        qy: qy / qLen,
        qz: qz / qLen,
        qw: qw / qLen,
        r,
        t: [camPos[0], camPos[1], camPos[2]],
    };
}

function surfaceTextureLuma(x: number, y: number, z: number): number {
    // Textura mineral multi-escala determinista (alto contraste local para FAST + ZNCC)
    const macro =
        Math.sin(x * 3.1 + z * 1.7) * Math.cos(z * 2.9 - y * 2.3) * 34 +
        Math.sin((x + y) * 5.7) * Math.cos((z - y) * 5.3) * 26;
    const mid =
        Math.sin(x * 13.7 + y * 11.3) * Math.cos(z * 14.9 - y * 9.7) * 28 +
        Math.sin(x * 23.1 - z * 19.4) * 18;
    const fine =
        Math.sin(x * 41.3 + z * 37.9 + y * 29.1) * Math.cos(z * 43.7 - x * 31.2) * 16;
    const shading = 118 + y * 16;
    return Math.max(12, Math.min(244, Math.round(shading + macro + mid + fine)));
}

async function renderConeSceneWebp(params: {
    width: number;
    height: number;
    fx: number;
    fy: number;
    cx: number;
    cy: number;
    pose: ReturnType<typeof lookAtCameraPose>;
    coneRadiusM: number;
    coneHeightM: number;
    tags?: Array<{
        id: number;
        family: '36h11' | '16h5';
        center: [number, number, number];
        sizeM: number;
        pattern: { width: number; height: number; luma: Uint8Array; borderGridSize: number };
    }>;
}): Promise<Buffer> {
    const { width, height, fx, fy, cx, cy, pose, coneRadiusM, coneHeightM, tags } = params;
    const luma = new Uint8Array(width * height);
    const k = coneRadiusM / coneHeightM;
    const ox = pose.tx;
    const oy = pose.ty;
    const oz = pose.tz;
    const r = pose.r;

    for (let v = 0; v < height; v++) {
        const yc = -(v - cy) / fy;
        const rowOff = v * width;
        for (let u = 0; u < width; u++) {
            const xc = (u - cx) / fx;
            const zc = -1.0;

            let dx = r[0] * xc + r[1] * yc + r[2] * zc;
            let dy = r[3] * xc + r[4] * yc + r[5] * zc;
            let dz = r[6] * xc + r[7] * yc + r[8] * zc;
            const invN = 1 / Math.hypot(dx, dy, dz);
            dx *= invN; dy *= invN; dz *= invN;

            let bestT = Infinity;
            let hitType: 'NONE' | 'CONE' | 'GROUND' | 'TAG' = 'NONE';
            let hitTagVal = 128;

            // 1. Intersección con placas AprilTag (si existen, orientadas en plano Z=const mirando +Z)
            if (tags && Math.abs(dz) > 1e-5) {
                for (const tg of tags) {
                    const tPlane = (tg.center[2] - oz) / dz;
                    if (tPlane > 0.2 && tPlane < bestT) {
                        const hx = ox + tPlane * dx;
                        const hy = oy + tPlane * dy;
                        // Tamaño total con quiet zone (8+2)/8 = 1.25 * sizeM
                        const totalHalf =
                            (tg.sizeM * (tg.pattern.width / (tg.pattern.borderGridSize * (tg.pattern.width / (tg.pattern.borderGridSize + 2))))) * 0.5;
                        const halfW = (tg.sizeM * (tg.pattern.borderGridSize + 2)) / (2 * tg.pattern.borderGridSize);
                        const lx = hx - tg.center[0];
                        const ly = hy - tg.center[1];
                        void totalHalf;
                        if (Math.abs(lx) <= halfW && Math.abs(ly) <= halfW) {
                            const tu = (lx / (2 * halfW) + 0.5) * (tg.pattern.width - 1);
                            const tv = (0.5 - ly / (2 * halfW)) * (tg.pattern.height - 1);
                            const px = Math.max(0, Math.min(tg.pattern.width - 1, Math.round(tu)));
                            const py = Math.max(0, Math.min(tg.pattern.height - 1, Math.round(tv)));
                            bestT = tPlane;
                            hitType = 'TAG';
                            hitTagVal = tg.pattern.luma[py * tg.pattern.width + px];
                        }
                    }
                }
            }

            // 2. Intersección con cono
            if (coneRadiusM > 0 && coneHeightM > 0) {
                const a0 = coneHeightM - oy;
                const A = dx * dx + dz * dz - k * k * dy * dy;
                const B = 2 * (ox * dx + oz * dz + k * k * a0 * dy);
                const C = ox * ox + oz * oz - k * k * a0 * a0;
                if (Math.abs(A) > 1e-8) {
                    const disc = B * B - 4 * A * C;
                    if (disc >= 0) {
                        const sq = Math.sqrt(disc);
                        const t1 = (-B - sq) / (2 * A);
                        const t2 = (-B + sq) / (2 * A);
                        for (const tc of [t1, t2]) {
                            if (tc > 0.2 && tc < bestT) {
                                const hy = oy + tc * dy;
                                if (hy >= 0 && hy <= coneHeightM) {
                                    bestT = tc;
                                    hitType = 'CONE';
                                }
                            }
                        }
                    }
                }
            }

            // 3. Intersección con suelo y = 0
            if (dy < -1e-4) {
                const tg = -oy / dy;
                if (tg > 0.2 && tg < bestT) {
                    const gx = ox + tg * dx;
                    const gz = oz + tg * dz;
                    if (Math.hypot(gx, gz) <= 14) {
                        bestT = tg;
                        hitType = 'GROUND';
                    }
                }
            }

            if (hitType === 'TAG') {
                luma[rowOff + u] = hitTagVal;
            } else if (hitType === 'CONE' || hitType === 'GROUND') {
                const hx = ox + bestT * dx;
                const hy = oy + bestT * dy;
                const hz = oz + bestT * dz;
                luma[rowOff + u] = surfaceTextureLuma(hx, hy, hz);
            } else {
                // Cielo suave uniforme (sin textura)
                luma[rowOff + u] = Math.max(195, Math.min(235, 220 - Math.round((v / height) * 20)));
            }
        }
    }

    return sharp(Buffer.from(luma), { raw: { width, height, channels: 1 } })
        .webp({ quality: 92 })
        .toBuffer();
}

test('1. Familias oficiales AprilTag tag36h11 y tag16h5 cumplen distancia de Hamming mínima y decodificación rotacional', () => {
    const pop64 = (x: bigint) => {
        let v = x;
        let c = 0;
        while (v !== 0n) {
            v &= v - 1n;
            c++;
        }
        return c;
    };

    const rot36 = (code: bigint, turns: number) => {
        let cur = code;
        for (let t = 0; t < turns; t++) {
            cur = ((cur >> 9n) | ((cur & 0x1ffn) << 27n)) & 0xfffffffffn;
        }
        return cur;
    };

    let minDist36 = 99;
    for (let i = 0; i < TAG36H11_CODES.length; i++) {
        for (let j = i + 1; j < TAG36H11_CODES.length; j++) {
            for (let t = 0; t < 4; t++) {
                const d = pop64(TAG36H11_CODES[i] ^ rot36(TAG36H11_CODES[j], t));
                if (d < minDist36) minDist36 = d;
            }
        }
    }
    assert.ok(minDist36 >= 11, `tag36h11 Hamming mínimo esperado >= 11, obtenido ${minDist36}`);

    const rot16 = (code: number, turns: number) => {
        let cur = code & 0xffff;
        for (let t = 0; t < turns; t++) {
            cur = ((cur >> 4) | ((cur & 0xf) << 12)) & 0xffff;
        }
        return cur;
    };

    let minDist16 = 99;
    for (let i = 0; i < TAG16H5_CODES.length; i++) {
        for (let j = i + 1; j < TAG16H5_CODES.length; j++) {
            for (let t = 0; t < 4; t++) {
                const d = pop64(BigInt(TAG16H5_CODES[i] ^ rot16(TAG16H5_CODES[j], t)));
                if (d < minDist16) minDist16 = d;
            }
        }
    }
    assert.ok(minDist16 >= 5, `tag16h5 Hamming mínimo esperado >= 5, obtenido ${minDist16}`);

    // Verificar detección 2D sobre canvas con tag36h11 y tag16h5 incrustados
    const W = 320;
    const H = 240;
    const canvas = new Uint8Array(W * H).fill(210);
    const p36 = renderAprilTagPattern(12, '36h11', { cellSizePx: 8, quietZoneCells: 1 });
    const p16 = renderAprilTagPattern(7, '16h5', { cellSizePx: 10, quietZoneCells: 1 });

    for (let y = 0; y < p36.height; y++) {
        for (let x = 0; x < p36.width; x++) {
            canvas[(30 + y) * W + (30 + x)] = p36.luma[y * p36.width + x];
        }
    }
    for (let y = 0; y < p16.height; y++) {
        for (let x = 0; x < p16.width; x++) {
            canvas[(40 + y) * W + (180 + x)] = p16.luma[y * p16.width + x];
        }
    }

    const dets = detectAprilTagsInLuma(canvas, W, H);
    const hit36 = dets.find((d) => d.family === '36h11' && d.id === 12);
    const hit16 = dets.find((d) => d.family === '16h5' && d.id === 7);
    assert.ok(hit36, 'Debe decodificar tag36h11 ID 12');
    assert.ok(hit16, 'Debe decodificar tag16h5 ID 7');
});

test('2. Reconstrucción SfM + BA + MVS sobre cono sintético texturizado Ø 7 m × H 2.5 m desde 360° a R = 4.6 m', async () => {
    const numKf = 24;
    const R = 4.6;
    const W = 640;
    const H = 480;
    const fx = 400;
    const fy = 400;
    const cx = 320;
    const cy = 240;

    const keyframes: CloudSfmMvsKeyframeInput[] = [];
    const walkRing: Array<{ x: number; y: number; z: number }> = [];

    for (let i = 0; i < numKf; i++) {
        const theta = (i / numKf) * Math.PI * 2;
        const camX = Math.cos(theta) * R;
        const camZ = Math.sin(theta) * R;
        const camY = 1.45;
        walkRing.push({ x: camX, y: 0, z: camZ });

        const truePose = lookAtCameraPose([camX, camY, camZ], [0, 0.9, 0]);
        const webpBuf = await renderConeSceneWebp({
            width: W,
            height: H,
            fx,
            fy,
            cx,
            cy,
            pose: truePose,
            coneRadiusM: 3.5,
            coneHeightM: 2.5,
        });

        // Perturbación menor determinista en poses VIO para verificar que BA las refina
        const jitterX = Math.sin(i * 1.7) * 0.015;
        const jitterZ = Math.cos(i * 2.3) * 0.015;

        keyframes.push({
            index: i,
            imageBuffer: webpBuf,
            pose: {
                tx: truePose.tx + jitterX,
                ty: truePose.ty,
                tz: truePose.tz + jitterZ,
                qx: truePose.qx,
                qy: truePose.qy,
                qz: truePose.qz,
                qw: truePose.qw,
            },
            intrinsics: { fx, fy, cx, cy, widthPx: W, heightPx: H },
        });
    }

    const res = await runSovereignCloudSfmMvs({
        keyframes,
        walkRing,
        maxKeyframes: 24,
    });

    assert.equal(res.source, 'SOVEREIGN_CLOUD_SFM_MVS_V40');
    assert.equal(res.keyframeCount, 24);
    assert.equal(res.aprilTagScale.detected, false);
    assert.equal(res.aprilTagScale.scaleFactor, 1.0);
    assert.equal(res.effectiveScaleMultiplier, 1.0);
    assert.ok(res.refinedPoseCount >= 16, `refinedPoseCount esperado >= 16, obtenido ${res.refinedPoseCount}`);
    assert.ok(res.baMeanReprojErrorPx <= 2.2, `baMeanReprojErrorPx esperado <= 2.2 px, obtenido ${res.baMeanReprojErrorPx}`);
    assert.ok(res.triangulatedFeatureCount >= 80, `triangulatedFeatureCount esperado >= 80, obtenido ${res.triangulatedFeatureCount}`);
    assert.ok(res.mvsPointCount >= 400, `mvsPointCount esperado >= 400, obtenido ${res.mvsPointCount}`);
    assert.ok(res.reconstructedPointsM.length >= 400, `reconstructedPointsM.length=${res.reconstructedPointsM.length}`);

    const maxY = res.reconstructedPointsM.reduce((m, p) => (p.y > m ? p.y : m), -Infinity);
    const minY = res.reconstructedPointsM.reduce((m, p) => (p.y < m ? p.y : m), Infinity);
    assert.ok(maxY > 2.0, `Cresta reconstruida maxY=${maxY.toFixed(3)} m debe superar 2.0 m`);
    assert.ok(minY < 0.5, `Base reconstruida minY=${minY.toFixed(3)} m debe llegar cerca del suelo`);
    assert.ok(res.durationMs < 25000, `durationMs=${res.durationMs} ms debe mantenerse < 25000 ms`);
    console.log(
        `[Test2 Cone Ø7m×H2.5m] durationMs=${res.durationMs}ms, kfs=${res.keyframeCount}, refined=${res.refinedPoseCount}, sfmPts=${res.triangulatedFeatureCount}, mvsPts=${res.mvsPointCount}, totalPts=${res.reconstructedPointsM.length}, baErr=${res.baMeanReprojErrorPx}px, Y=[${minY.toFixed(2)}, ${maxY.toFixed(2)}]m`
    );
});

test('3. Barra Dual AprilTag tag36h11 física de 1.00 m con deriva VIO 0.90x (-10%) detecta scaleFactor ≈ 1.11 ± 0.04', async () => {
    const W = 640;
    const H = 480;
    const fx = 520;
    const fy = 520;
    const cx = 320;
    const cy = 240;

    const pat0 = renderAprilTagPattern(0, '36h11', { cellSizePx: 12, quietZoneCells: 1 });
    const pat1 = renderAprilTagPattern(1, '36h11', { cellSizePx: 12, quietZoneCells: 1 });

    // Dos tags físicos a 1.00 m de separación en X: (-0.50, 1.10, 2.00) y (+0.50, 1.10, 2.00)
    const tags = [
        { id: 0, family: '36h11' as const, center: [-0.50, 1.10, 2.00] as [number, number, number], sizeM: 0.42, pattern: pat0 },
        { id: 1, family: '36h11' as const, center: [0.50, 1.10, 2.00] as [number, number, number], sizeM: 0.42, pattern: pat1 },
    ];

    const keyframes: CloudSfmMvsKeyframeInput[] = [];
    const walkRing: Array<{ x: number; y: number; z: number }> = [];
    const vioDriftScale = 0.90;

    for (let i = 0; i < 8; i++) {
        const camX = -1.4 + (2.8 * i) / 7;
        const camY = 1.18 + Math.sin(i * 0.7) * 0.08;
        const camZ = 4.35 - Math.abs(camX) * 0.15;
        const truePose = lookAtCameraPose([camX, camY, camZ], [0, 1.05, 2.00]);

        const webpBuf = await renderConeSceneWebp({
            width: W,
            height: H,
            fx,
            fy,
            cx,
            cy,
            pose: truePose,
            coneRadiusM: 0,
            coneHeightM: 0,
            tags,
        });

        // Poses reportadas por VIO con deriva del -10% (0.90x)
        const driftedT: [number, number, number] = [
            truePose.tx * vioDriftScale,
            truePose.ty * vioDriftScale,
            truePose.tz * vioDriftScale,
        ];
        walkRing.push({ x: driftedT[0], y: 0, z: driftedT[2] });

        keyframes.push({
            index: i,
            imageBuffer: webpBuf,
            pose: {
                tx: driftedT[0],
                ty: driftedT[1],
                tz: driftedT[2],
                qx: truePose.qx,
                qy: truePose.qy,
                qz: truePose.qz,
                qw: truePose.qw,
                r: truePose.r,
                t: driftedT,
            },
            intrinsics: { fx, fy, cx, cy, widthPx: W, heightPx: H },
        });
    }

    const res = await runSovereignCloudSfmMvs({
        keyframes,
        walkRing,
        dualTagBarDistanceM: 1.00,
    });

    assert.equal(res.aprilTagScale.detected, true, 'Debe detectar barra dual AprilTag 36h11');
    assert.equal(res.aprilTagScale.tagFamily, '36h11');
    assert.equal(res.aprilTagScale.tagCount, 2);
    assert.deepEqual(res.aprilTagScale.detectedTagIds, [0, 1]);
    assert.ok(
        Math.abs(res.aprilTagScale.scaleFactor - 1.1111) <= 0.04,
        `scaleFactor esperado ≈ 1.11 ± 0.04, obtenido ${res.aprilTagScale.scaleFactor}`
    );
    assert.ok(res.aprilTagScale.confidence >= 0.70, `confidence esperado >= 0.70, obtenido ${res.aprilTagScale.confidence}`);
    assert.equal(res.effectiveScaleMultiplier, res.aprilTagScale.scaleFactor);
});

test('4. Escena sin tags retorna detected:false y scaleFactor:1.0 sin falsos positivos ni excepciones', async () => {
    const emptyLuma = new Uint8Array(320 * 240).fill(128);
    const res = detectAprilTagScaleFromKeyframes([
        {
            index: 0,
            width: 320,
            height: 240,
            luma: emptyLuma,
            pose: { tx: 4, ty: 1.4, tz: 0, qx: 0, qy: 0, qz: 0, qw: 1 },
            intrinsics: { fx: 300, fy: 300, cx: 160, cy: 120, widthPx: 320, heightPx: 240 },
        },
        {
            index: 1,
            width: 320,
            height: 240,
            luma: emptyLuma,
            pose: { tx: 3.5, ty: 1.4, tz: 1.5, qx: 0, qy: 0.2, qz: 0, qw: 0.98 },
            intrinsics: { fx: 300, fy: 300, cx: 160, cy: 120, widthPx: 320, heightPx: 240 },
        },
    ]);
    assert.equal(res.detected, false);
    assert.equal(res.scaleFactor, 1.0);
    assert.equal(res.tagCount, 0);
    assert.deepEqual(res.detectedTagIds, []);
});

test('5. Placa Única AprilTag tag16h5 de 0.30 m (fallback singleTagSizeM) con deriva VIO 1.15x (+15%)', async () => {
    const W = 640;
    const H = 480;
    const fx = 540;
    const fy = 540;
    const cx = 320;
    const cy = 240;

    const pat = renderAprilTagPattern(4, '16h5', { cellSizePx: 14, quietZoneCells: 1 });
    const tags = [
        { id: 4, family: '16h5' as const, center: [0, 1.10, 2.20] as [number, number, number], sizeM: 0.30, pattern: pat },
    ];

    const decodedFrames = [];
    const vioDrift = 1.15;

    for (let i = 0; i < 6; i++) {
        const camX = -0.8 + (1.6 * i) / 5;
        const camY = 1.12;
        const camZ = 3.85;
        const truePose = lookAtCameraPose([camX, camY, camZ], [0, 1.10, 2.20]);
        const webpBuf = await renderConeSceneWebp({
            width: W,
            height: H,
            fx,
            fy,
            cx,
            cy,
            pose: truePose,
            coneRadiusM: 0,
            coneHeightM: 0,
            tags,
        });
        const { data } = await sharp(webpBuf).grayscale().raw().toBuffer({ resolveWithObject: true });
        decodedFrames.push({
            index: i,
            width: W,
            height: H,
            luma: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
            pose: {
                tx: truePose.tx * vioDrift,
                ty: truePose.ty * vioDrift,
                tz: truePose.tz * vioDrift,
                qx: truePose.qx,
                qy: truePose.qy,
                qz: truePose.qz,
                qw: truePose.qw,
            },
            intrinsics: { fx, fy, cx, cy, widthPx: W, heightPx: H },
        });
    }

    const res = detectAprilTagScaleFromKeyframes(decodedFrames, { singleTagSizeM: 0.30 });
    assert.equal(res.detected, true);
    assert.equal(res.tagFamily, '16h5');
    assert.equal(res.tagCount, 1);
    assert.deepEqual(res.detectedTagIds, [4]);
    // 1 / 1.15 = 0.8696
    assert.ok(
        Math.abs(res.scaleFactor - 0.8696) <= 0.04,
        `scaleFactor esperado ≈ 0.87 ± 0.04, obtenido ${res.scaleFactor}`
    );
});
