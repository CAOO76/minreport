import test from 'node:test';
import assert from 'node:assert/strict';
import {
    AprilTagScaleSchema,
    CaptureSessionPackageV2Schema,
    SpatialTargetAnchorSchema,
} from '../../../contracts/acopios.contracts';
import {
    buildWalkRingSectorFence,
    classifySlopeProfile,
    computeSpatialStockpileVolume,
    fitInclinedGroundPlane,
    type SpatialPoint3D,
    type WalkRingPose,
} from '../spatial-volume.engine';
import { buildSpatialPointCloudGlbMesh } from '../glb-surface.builder';

function createPrng(seed = 0x1337c0de): () => number {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

/**
 * Genera cilindro vertical sintético (ej. AC-5102: H = 0.54 m, D = 0.33 m, V_real = 0.0462 m³)
 * sobre piso de 2.5 m × 2.5 m con ruido determinista uniforme ±noiseM (default ±0.04 m).
 */
function generateCylinderOnNoisyFloor(params: {
    heightM: number;
    diameterM: number;
    floorSpanM: number;
    floorNoiseM: number;
    includeSideWall?: boolean;
    floorOffsetY?: number;
    seed?: number;
}): {
    pointsM: SpatialPoint3D[];
    groundSamplesM: SpatialPoint3D[];
} {
    const {
        heightM,
        diameterM,
        floorSpanM,
        floorNoiseM,
        includeSideWall = true,
        floorOffsetY = 0,
        seed = 0x5102cafe,
    } = params;

    const rand = createPrng(seed);
    const radius = diameterM / 2;
    const halfFloor = floorSpanM / 2;
    const pointsM: SpatialPoint3D[] = [];
    const groundSamplesM: SpatialPoint3D[] = [];

    // 1. Piso 2.5m x 2.5m con ruido ±4 cm alrededor de floorOffsetY
    const floorStep = 0.06;
    for (let x = -halfFloor; x <= halfFloor + 1e-6; x += floorStep) {
        for (let z = -halfFloor; z <= halfFloor + 1e-6; z += floorStep) {
            const r = Math.hypot(x, z);
            if (r <= radius + 0.015) continue;
            const noise = (rand() * 2 - 1) * floorNoiseM;
            const y = Number((floorOffsetY + noise).toFixed(4));
            const pt: SpatialPoint3D = [Number(x.toFixed(4)), y, Number(z.toFixed(4))];
            pointsM.push(pt);
            if (r >= radius + 0.12) {
                groundSamplesM.push(pt);
            }
        }
    }

    // 2. Tapa superior del cilindro (malla fina cada 1.5 cm)
    const topStep = 0.015;
    for (let x = -radius; x <= radius + 1e-6; x += topStep) {
        for (let z = -radius; z <= radius + 1e-6; z += topStep) {
            if (Math.hypot(x, z) <= radius) {
                const topNoise = (rand() * 2 - 1) * 0.005;
                pointsM.push([
                    Number(x.toFixed(4)),
                    Number((floorOffsetY + heightM + topNoise).toFixed(4)),
                    Number(z.toFixed(4)),
                ]);
            }
        }
    }

    // 3. Pared vertical lateral del cilindro (32 azimuts × niveles verticales cada 2 cm)
    if (includeSideWall) {
        const azSteps = 48;
        for (let a = 0; a < azSteps; a++) {
            const theta = (a / azSteps) * Math.PI * 2;
            const wx = Math.cos(theta) * radius;
            const wz = Math.sin(theta) * radius;
            for (let h = 0.04; h <= heightM - 0.01; h += 0.025) {
                const radialJitter = (rand() * 2 - 1) * 0.004;
                const rx = wx * (1 + radialJitter / radius);
                const rz = wz * (1 + radialJitter / radius);
                pointsM.push([
                    Number(rx.toFixed(4)),
                    Number((floorOffsetY + h).toFixed(4)),
                    Number(rz.toFixed(4)),
                ]);
            }
        }
    }

    return { pointsM, groundSamplesM };
}

function generateConeStockpile(params: {
    centerX?: number;
    centerZ?: number;
    radiusM: number;
    slopeDeg: number;
    groundOffsetY?: number;
    slopeX?: number;
    slopeZ?: number;
    step?: number;
    floorMarginM?: number;
    floorNoiseM?: number;
    seed?: number;
}): {
    pointsM: SpatialPoint3D[];
    groundSamplesM: SpatialPoint3D[];
    heightM: number;
    exactVolumeM3: number;
} {
    const {
        centerX = 0,
        centerZ = 0,
        radiusM,
        slopeDeg,
        groundOffsetY = 0,
        slopeX = 0,
        slopeZ = 0,
        step = 0.14,
        floorMarginM = 0.45,
        floorNoiseM = 0,
        seed = 0x2026abcd,
    } = params;

    const rand = createPrng(seed);
    const heightM = radiusM * Math.tan((slopeDeg * Math.PI) / 180);
    const exactVolumeM3 = (1 / 3) * Math.PI * radiusM * radiusM * heightM;
    const pointsM: SpatialPoint3D[] = [];
    const groundSamplesM: SpatialPoint3D[] = [];

    const maxExtent = radiusM + floorMarginM;
    for (let dx = -maxExtent; dx <= maxExtent + 1e-6; dx += step) {
        for (let dz = -maxExtent; dz <= maxExtent + 1e-6; dz += step) {
            const x = centerX + dx;
            const z = centerZ + dz;
            const r = Math.hypot(dx, dz);
            const yGround = slopeX * x + slopeZ * z + groundOffsetY;
            const noise = floorNoiseM > 0 ? (rand() * 2 - 1) * floorNoiseM : 0;

            if (r <= radiusM) {
                const h = heightM * (1 - r / radiusM);
                pointsM.push([
                    Number(x.toFixed(4)),
                    Number((yGround + h + noise * 0.25).toFixed(4)),
                    Number(z.toFixed(4)),
                ]);
            } else if (r <= maxExtent) {
                const gp: SpatialPoint3D = [
                    Number(x.toFixed(4)),
                    Number((yGround + noise).toFixed(4)),
                    Number(z.toFixed(4)),
                ];
                pointsM.push(gp);
                groundSamplesM.push(gp);
            }
        }
    }

    return { pointsM, groundSamplesM, heightM, exactVolumeM3 };
}

test('(a) Cilindro 54 cm x 33 cm sobre piso 2.5 m x 2.5 m con ruido ±4 cm recupera V∈[0.039,0.054] m³, H~0.54 m, talud > 78° y VERTICAL_STRUCTURE', () => {
    const exactVol = Math.PI * 0.165 * 0.165 * 0.54; // 0.046186 m³
    const { pointsM, groundSamplesM } = generateCylinderOnNoisyFloor({
        heightM: 0.54,
        diameterM: 0.33,
        floorSpanM: 2.5,
        floorNoiseM: 0.04,
        includeSideWall: true,
    });

    // 1. Con anchorCenter en origen y suelo ruidoso ±4 cm
    const resTargeted = computeSpatialStockpileVolume({
        pointsM,
        groundSamplesM,
        anchorCenter: { x: 0, y: 0, z: 0 },
        coveragePct: 95,
        sectorsCovered: 16,
        loopClosed: true,
        depthMode: 'KNOWN_POSE_MVS_OFFLINE',
    });

    assert.ok(
        Math.abs(resTargeted.groundPlane.d) < 0.015,
        `Plano base IRLS Huber + p50 debe eliminar sesgo negativo (d=${resTargeted.groundPlane.d})`
    );
    assert.ok(
        (resTargeted.groundPlane.sigmaGroundM ?? 0) >= 0.018 &&
            (resTargeted.groundPlane.sigmaGroundM ?? 0) <= 0.06,
        `sigmaGroundM debe reflejar ruido empírico ±4 cm (obtenido=${resTargeted.groundPlane.sigmaGroundM})`
    );
    assert.ok(
        resTargeted.volumeM3 >= 0.039 && resTargeted.volumeM3 <= 0.054,
        `Volumen del sólido debe caer en [0.039, 0.054] m³ (exacto=${exactVol.toFixed(4)}, obtenido=${resTargeted.volumeM3})`
    );
    assert.ok(
        Math.abs(resTargeted.heightM - 0.54) <= 0.04,
        `Altura esperada ~0.54 m (±4 cm), obtenida=${resTargeted.heightM}`
    );
    assert.ok(
        resTargeted.baseLengthM <= 0.45 && resTargeted.baseWidthM <= 0.45,
        `Huella debe quedar acotada al sólido sin arrastrar piso 2.5 m (L=${resTargeted.baseLengthM}, W=${resTargeted.baseWidthM})`
    );
    assert.ok(
        resTargeted.slopeAngleAvgDeg !== null && resTargeted.slopeAngleAvgDeg > 78,
        `Talud vertical debe ser > 78°, obtenido=${resTargeted.slopeAngleAvgDeg}°`
    );
    assert.equal(resTargeted.slopeProfile, 'VERTICAL_STRUCTURE');

    // 2. Incluso SIN groundSamplesM ni anchorCenter explícito, p50 + IRLS Huber + Histéresis Dual
    // debe aislar el sólido del piso ruidoso 2.5 m x 2.5 m
    const resAuto = computeSpatialStockpileVolume({
        pointsM,
        coveragePct: 95,
        sectorsCovered: 16,
        loopClosed: true,
        depthMode: 'KNOWN_POSE_MVS_OFFLINE',
    });
    assert.ok(
        resAuto.volumeM3 >= 0.039 && resAuto.volumeM3 <= 0.054,
        `Sin muestras de suelo explícitas el sólido también debe caer en [0.039, 0.054] m³ (obtenido=${resAuto.volumeM3})`
    );
    assert.ok(
        resAuto.slopeAngleAvgDeg !== null && resAuto.slopeAngleAvgDeg > 78,
        `Talud automático debe ser > 78°, obtenido=${resAuto.slopeAngleAvgDeg}°`
    );
    assert.equal(resAuto.slopeProfile, 'VERTICAL_STRUCTURE');

    // 3. Tapa superior sin puntos laterales respaldada por gradiente unilateral DEM
    const topOnly = generateCylinderOnNoisyFloor({
        heightM: 0.54,
        diameterM: 0.33,
        floorSpanM: 2.5,
        floorNoiseM: 0.04,
        includeSideWall: false,
    });
    const resTopOnly = computeSpatialStockpileVolume({
        pointsM: topOnly.pointsM,
        groundSamplesM: topOnly.groundSamplesM,
        anchorCenter: { x: 0, y: 0, z: 0 },
        coveragePct: 95,
        sectorsCovered: 16,
        loopClosed: true,
    });
    assert.ok(
        resTopOnly.volumeM3 >= 0.039 && resTopOnly.volumeM3 <= 0.054,
        `Cilindro tapa superior debe caer en [0.039, 0.054] m³ (obtenido=${resTopOnly.volumeM3})`
    );
    assert.ok(
        resTopOnly.slopeAngleAvgDeg !== null && resTopOnly.slopeAngleAvgDeg > 78,
        `Gradiente unilateral DEM debe detectar pared > 78°, obtenido=${resTopOnly.slopeAngleAvgDeg}°`
    );
    assert.equal(resTopOnly.slopeProfile, 'VERTICAL_STRUCTURE');
});

test('(b) Acopio minero cónico 35° (NATURAL_REPOSE) y talud crítico 42° (STEEP_ALERT)', () => {
    // 1. Cono minero 35° (reposo natural)
    const cone35 = generateConeStockpile({
        radiusM: 3.2,
        slopeDeg: 35,
        floorNoiseM: 0.02,
    });
    const res35 = computeSpatialStockpileVolume({
        pointsM: cone35.pointsM,
        groundSamplesM: cone35.groundSamplesM,
        coveragePct: 96,
        sectorsCovered: 16,
        loopClosed: true,
        depthMode: 'KNOWN_POSE_MVS_OFFLINE',
    });

    assert.ok(
        res35.slopeAngleAvgDeg !== null && Math.abs(res35.slopeAngleAvgDeg - 35) <= 2.5,
        `Talud esperado ~35° (±2.5°), obtenido=${res35.slopeAngleAvgDeg}°`
    );
    assert.equal(res35.slopeProfile, 'NATURAL_REPOSE');
    assert.equal(res35.slopeWarning, null);
    const err35Pct = (Math.abs(res35.volumeM3 - cone35.exactVolumeM3) / cone35.exactVolumeM3) * 100;
    assert.ok(err35Pct < 6, `Error volumétrico cono 35° (${err35Pct.toFixed(2)}%) debe ser < 6%`);

    // 2. Acopio con talud crítico 42° (STEEP_ALERT)
    const cone42 = generateConeStockpile({
        radiusM: 3.0,
        slopeDeg: 42,
        floorNoiseM: 0.02,
    });
    const res42 = computeSpatialStockpileVolume({
        pointsM: cone42.pointsM,
        groundSamplesM: cone42.groundSamplesM,
        coveragePct: 96,
        sectorsCovered: 16,
        loopClosed: true,
        depthMode: 'KNOWN_POSE_MVS_OFFLINE',
    });

    assert.ok(
        res42.slopeAngleAvgDeg !== null && Math.abs(res42.slopeAngleAvgDeg - 42) <= 2.5,
        `Talud esperado ~42° (±2.5°), obtenido=${res42.slopeAngleAvgDeg}°`
    );
    assert.equal(res42.slopeProfile, 'STEEP_ALERT');
    assert.ok(
        res42.slopeWarning !== null && res42.slopeWarning.includes('38°'),
        `Talud 42° debe emitir alerta operativa > 38° (obtenido=${res42.slopeWarning})`
    );
    const err42Pct = (Math.abs(res42.volumeM3 - cone42.exactVolumeM3) / cone42.exactVolumeM3) * 100;
    assert.ok(err42Pct < 6, `Error volumétrico cono 42° (${err42Pct.toFixed(2)}%) debe ser < 6%`);

    // Helper classifySlopeProfile directo
    assert.equal(classifySlopeProfile(35), 'NATURAL_REPOSE');
    assert.equal(classifySlopeProfile(42), 'STEEP_ALERT');
    assert.equal(classifySlopeProfile(84), 'VERTICAL_STRUCTURE');
    assert.equal(classifySlopeProfile(null), null);
});

test('(c) Dos acopios tocándose separados limpiamente por anchorCenter + Watershed 3D', () => {
    // Acopio A en (-2.0, 0): R=2.8m, talud=35° (H≈1.96m, V_solo≈16.1m³)
    // Acopio B en (+2.0, 0): R=2.8m, talud=42° (H≈2.52m, V_solo≈20.7m³)
    // Se superponen formando una silla continua en x ≈ -0.15 m de altura ~0.55 m (> hSeed)
    const centerA: [number, number] = [-2.0, 0];
    const centerB: [number, number] = [2.0, 0];
    const rA = 2.8;
    const rB = 2.8;
    const hA = rA * Math.tan((35 * Math.PI) / 180); // ~1.96 m
    const hB = rB * Math.tan((42 * Math.PI) / 180); // ~2.52 m
    const exactVolA = (1 / 3) * Math.PI * rA * rA * hA; // ~16.09 m³
    const exactVolB = (1 / 3) * Math.PI * rB * rB * hB; // ~20.70 m³
    const padY = 1.25;

    const mergedPoints: SpatialPoint3D[] = [];
    const groundSamplesM: SpatialPoint3D[] = [];
    const step = 0.16;

    for (let x = -5.4; x <= 5.4 + 1e-6; x += step) {
        for (let z = -3.4; z <= 3.4 + 1e-6; z += step) {
            const dA = Math.hypot(x - centerA[0], z - centerA[1]);
            const dB = Math.hypot(x - centerB[0], z - centerB[1]);
            const pileHA = dA <= rA ? hA * (1 - dA / rA) : 0;
            const pileHB = dB <= rB ? hB * (1 - dB / rB) : 0;
            const hSurface = Math.max(pileHA, pileHB);
            const pt: SpatialPoint3D = [
                Number(x.toFixed(4)),
                Number((padY + hSurface).toFixed(4)),
                Number(z.toFixed(4)),
            ];
            mergedPoints.push(pt);
            if (hSurface === 0) {
                groundSamplesM.push(pt);
            }
        }
    }

    // 1. Separación por anchorCenter en Acopio A + Priority-Flood Watershed 3D
    const resWatershedA = computeSpatialStockpileVolume({
        pointsM: mergedPoints,
        groundSamplesM,
        anchorCenter: { x: centerA[0], y: padY, z: centerA[1] },
        coveragePct: 95,
        sectorsCovered: 16,
        loopClosed: true,
    });

    const maxGridHA = Math.max(...resWatershedA.surfaceGrid.heightsM);
    assert.ok(
        resWatershedA.heightM >= hA * 0.85 && resWatershedA.heightM <= hA * 1.05,
        `Watershed sobre A debe mantener altura p99 de A (~${(hA * 0.9).toFixed(2)}m) y no tomar pico de B (${hB.toFixed(2)}m), obtenido=${resWatershedA.heightM}m`
    );
    assert.ok(
        Math.abs(maxGridHA - hA) <= 0.16 && maxGridHA < hB - 0.3,
        `Pico DEM de A esperado ~${hA.toFixed(2)}m (excluyendo B=${hB.toFixed(2)}m), obtenido=${maxGridHA.toFixed(2)}m`
    );
    assert.ok(
        resWatershedA.volumeM3 >= exactVolA * 0.8 && resWatershedA.volumeM3 <= exactVolA * 1.15,
        `Watershed sobre A debe aislar V_A (~${exactVolA.toFixed(2)} m³) excluyendo B (${exactVolB.toFixed(2)} m³), obtenido=${resWatershedA.volumeM3} m³`
    );
    assert.ok(
        resWatershedA.baseLengthM < 6.5,
        `Huella de A no debe abarcar ambos acopios (~10.4 m), obtenido baseLengthM=${resWatershedA.baseLengthM}m`
    );

    // 2. Separación por anchorCenter en Acopio B + Watershed 3D
    const resWatershedB = computeSpatialStockpileVolume({
        pointsM: mergedPoints,
        groundSamplesM,
        anchorCenter: { x: centerB[0], y: padY, z: centerB[1] },
        coveragePct: 95,
        sectorsCovered: 16,
        loopClosed: true,
    });

    const maxGridHB = Math.max(...resWatershedB.surfaceGrid.heightsM);
    assert.ok(
        resWatershedB.heightM >= hB * 0.85 && resWatershedB.heightM <= hB * 1.05,
        `Watershed sobre B debe recuperar altura p99 de B (~${(hB * 0.9).toFixed(2)}m), obtenido=${resWatershedB.heightM}m`
    );
    assert.ok(
        Math.abs(maxGridHB - hB) <= 0.16,
        `Pico DEM de B esperado ~${hB.toFixed(2)}m, obtenido=${maxGridHB.toFixed(2)}m`
    );
    assert.ok(
        resWatershedB.volumeM3 >= exactVolB * 0.8 && resWatershedB.volumeM3 <= exactVolB * 1.15,
        `Watershed sobre B debe aislar V_B (~${exactVolB.toFixed(2)} m³), obtenido=${resWatershedB.volumeM3} m³`
    );
});

test('(d) Escalado 3D puro (0.1 m³ a 1,000 m³) en cancha plana, rampa 8° y pila irregular', () => {
    const coneLegacy = generateConeStockpile({
        radiusM: 3.0,
        slopeDeg: 36,
        slopeX: 0.05,
        groundOffsetY: 0.3,
    });

    const ground = fitInclinedGroundPlane(coneLegacy.pointsM, coneLegacy.groundSamplesM);
    assert.ok(Math.abs(ground.a - 0.05) < 0.01, `Pendiente X esperada ~0.05, obtenida=${ground.a}`);
    assert.ok(Math.abs(ground.d - 0.3) < 0.03, `Offset d esperado ~0.30, obtenido=${ground.d}`);
    assert.ok(
        typeof ground.sigmaGroundM === 'number' &&
            ground.sigmaGroundM >= 0.012 &&
            ground.sigmaGroundM <= 0.06
    );

    const res = computeSpatialStockpileVolume({
        pointsM: coneLegacy.pointsM,
        groundSamplesM: coneLegacy.groundSamplesM,
        coveragePct: 94,
        sectorsCovered: 16,
        loopClosed: true,
        depthMode: 'RAW_DEPTH_ONLY',
    });

    const relErrPct =
        (Math.abs(res.volumeM3 - coneLegacy.exactVolumeM3) / coneLegacy.exactVolumeM3) * 100;
    assert.ok(relErrPct < 6, `Error volumétrico cancha 5% (${relErrPct.toFixed(2)}%) debe ser < 6%`);
    assert.equal(res.zeroCellsInside, 0);
    assert.equal(res.slopeProfile, 'NATURAL_REPOSE');
    assert.ok(
        res.slopeAngleAvgDeg !== null && Math.abs(res.slopeAngleAvgDeg - 36) <= 3,
        `Talud sobre rampa 5% esperado ~36°, obtenido=${res.slopeAngleAvgDeg}°`
    );

    // Casos de referencia cruzada Java <-> TS (1 m³ plano, 25 m³ rampa 8°, 500 m³ irregular)
    const buildRefPile = (rx: number, rz: number, h: number, slopeDegGround: number, irregular: boolean) => {
        const slopeX = Math.tan((slopeDegGround * Math.PI) / 180);
        const pts: SpatialPoint3D[] = [];
        const gnd: SpatialPoint3D[] = [];
        const ring: Array<{ x: number; y: number; z: number }> = [];
        const step = Math.max(0.04, Math.min(0.42, Math.max(rx, rz) / 24));
        let analyticV = 0;
        for (let x = -rx - step * 3; x <= rx + step * 3 + 1e-6; x += step) {
            for (let z = -rz - step * 3; z <= rz + step * 3 + 1e-6; z += step) {
                const gy = slopeX * x;
                const ang = Math.atan2(z, x);
                const rEff = irregular ? 1.0 + 0.12 * Math.cos(3 * ang) : 1.0;
                const rNorm = Math.hypot(x / (rx * rEff), z / (rz * rEff));
                if (rNorm <= 1.0) {
                    const hp = h * (1.0 - rNorm);
                    analyticV += hp * step * step;
                    pts.push([x, gy + hp, z]);
                } else {
                    const gp: SpatialPoint3D = [x, gy, z];
                    pts.push(gp);
                    gnd.push(gp);
                }
            }
        }
        for (let i = 0; i < 24; i++) {
            const a = (2 * Math.PI * i) / 24;
            const wx = Math.cos(a) * (rx + 2.0);
            const wz = Math.sin(a) * (rz + 2.0);
            ring.push({ x: wx, y: slopeX * wx + 1.45, z: wz });
        }
        const out = computeSpatialStockpileVolume({
            pointsM: pts,
            groundSamplesM: gnd,
            walkRingPoses: ring,
            coveragePct: 96,
            sectorsCovered: 16,
            loopClosed: true,
        });
        return { out, analyticV };
    };

    const ref1 = buildRefPile(1.1, 1.1, 0.8, 0, false);
    const ref25 = buildRefPile(3.2, 3.2, 3.2 * Math.tan((36 * Math.PI) / 180), 8, false);
    const ref500 = buildRefPile(10.5, 8.0, 5.6, 0, true);
    console.log(
        `[PARITY-REF-TS] V_1m3=${ref1.out.volumeM3} (analytic=${ref1.analyticV.toFixed(4)}), V_25m3=${ref25.out.volumeM3} (analytic=${ref25.analyticV.toFixed(2)}), V_500m3=${ref500.out.volumeM3} (analytic=${ref500.analyticV.toFixed(2)})`
    );
    assert.ok(Math.abs(ref1.out.volumeM3 - ref1.analyticV) / ref1.analyticV < 0.06);
    assert.ok(Math.abs(ref25.out.volumeM3 - ref25.analyticV) / ref25.analyticV < 0.06);
    assert.ok(Math.abs(ref500.out.volumeM3 - ref500.analyticV) / ref500.analyticV < 0.06);
    assert.equal(ref1.out.zeroCellsInside, 0);
    assert.equal(ref25.out.zeroCellsInside, 0);
    assert.equal(ref500.out.zeroCellsInside, 0);
});

test('(e) Multi-sólido: caja rectangular 0.60x0.40x0.45 m y acopio con mordida cóncava interior', () => {
    // 1. Caja rectangular 0.60 x 0.40 x 0.45 m (exacto = 0.108 m³) con paredes verticales densas
    const exactBoxVol = 0.6 * 0.4 * 0.45; // 0.108 m³
    const boxPts: SpatialPoint3D[] = [];
    const boxGround: SpatialPoint3D[] = [];
    for (let x = -1.0; x <= 1.0 + 1e-6; x += 0.05) {
        for (let z = -1.0; z <= 1.0 + 1e-6; z += 0.05) {
            if (Math.abs(x) > 0.32 || Math.abs(z) > 0.22) {
                const gp: SpatialPoint3D = [Number(x.toFixed(4)), 0, Number(z.toFixed(4))];
                boxPts.push(gp);
                boxGround.push(gp);
            }
        }
    }
    // Tapa superior densa
    for (let x = -0.3; x <= 0.3 + 1e-6; x += 0.015) {
        for (let z = -0.2; z <= 0.2 + 1e-6; z += 0.015) {
            boxPts.push([Number(x.toFixed(4)), 0.45, Number(z.toFixed(4))]);
        }
    }
    // Paredes verticales densas (con p50 erosionaba -50%; con envolvente superior MAD+p90 preserva 100%)
    for (let h = 0.04; h <= 0.44; h += 0.03) {
        for (let x = -0.3; x <= 0.3 + 1e-6; x += 0.025) {
            boxPts.push([Number(x.toFixed(4)), Number(h.toFixed(4)), -0.2]);
            boxPts.push([Number(x.toFixed(4)), Number(h.toFixed(4)), 0.2]);
        }
        for (let z = -0.2; z <= 0.2 + 1e-6; z += 0.025) {
            boxPts.push([-0.3, Number(h.toFixed(4)), Number(z.toFixed(4))]);
            boxPts.push([0.3, Number(h.toFixed(4)), Number(z.toFixed(4))]);
        }
    }

    const resBox = computeSpatialStockpileVolume({
        pointsM: boxPts,
        groundSamplesM: boxGround,
        roiRadiusM: 0.65,
        anchorCenter: { x: 0, y: 0, z: 0 },
        coveragePct: 96,
        sectorsCovered: 16,
        loopClosed: true,
    });

    const boxErrPct = (Math.abs(resBox.volumeM3 - exactBoxVol) / exactBoxVol) * 100;
    assert.ok(
        boxErrPct < 8,
        `Caja rectangular 0.60x0.40x0.45 m debe tener error < 8% (exacto=0.108, obtenido=${resBox.volumeM3}, err=${boxErrPct.toFixed(2)}%)`
    );
    assert.ok(
        Math.abs(resBox.heightM - 0.45) <= 0.04,
        `Altura de caja esperada ~0.45 m, obtenida=${resBox.heightM}`
    );

    // 2. Acopio cónico 35° con mordida cóncava interior real (< ±8% respecto a volumen analítico con mordida)
    const rCone = 3.0;
    const hCone = rCone * Math.tan((35 * Math.PI) / 180);
    const concavePts: SpatialPoint3D[] = [];
    const concaveGround: SpatialPoint3D[] = [];
    const step = 0.12;
    let exactConcaveVol = 0;
    for (let x = -3.6; x <= 3.6 + 1e-6; x += step) {
        for (let z = -3.6; z <= 3.6 + 1e-6; z += step) {
            const r = Math.hypot(x, z);
            if (r <= rCone) {
                let h = hCone * (1 - r / rCone);
                // Mordida cóncava interior (scoop de cargador frontal en cuadrante +X)
                if (x >= 0.3 && x <= 2.2 && Math.abs(z) <= 1.2) {
                    h *= 0.35;
                }
                exactConcaveVol += h * step * step;
                concavePts.push([Number(x.toFixed(4)), Number(h.toFixed(4)), Number(z.toFixed(4))]);
            } else {
                const gp: SpatialPoint3D = [Number(x.toFixed(4)), 0, Number(z.toFixed(4))];
                concavePts.push(gp);
                concaveGround.push(gp);
            }
        }
    }

    const resConcave = computeSpatialStockpileVolume({
        pointsM: concavePts,
        groundSamplesM: concaveGround,
        coveragePct: 95,
        sectorsCovered: 16,
        loopClosed: true,
    });
    const concaveErrPct = (Math.abs(resConcave.volumeM3 - exactConcaveVol) / exactConcaveVol) * 100;
    assert.ok(
        concaveErrPct < 8,
        `Acopio con mordida cóncava debe estar dentro de ±8% (exacto=${exactConcaveVol.toFixed(2)}, obtenido=${resConcave.volumeM3}, err=${concaveErrPct.toFixed(2)}%)`
    );
});

test('(f) Regresión v2.3.1 CR-6/CR-7: dimH inmune a pico aislado en borde y dimA/dimB inmunes a flecos de sombra (preservando ápice en cono)', () => {
    const { pointsM, groundSamplesM } = generateCylinderOnNoisyFloor({
        heightM: 0.54,
        diameterM: 0.33,
        floorSpanM: 2.0,
        floorNoiseM: 0.015,
        includeSideWall: true,
        seed: 0x57452026,
    });

    // Inyectar pico aislado +10 cm en 1 celda de borde (0.641 m) y fleco de sombra bajo (6-7 cm) adherido al pie
    const contaminatedPts: SpatialPoint3D[] = [
        ...pointsM,
        [0.14, 0.641, 0.0],
        [0.142, 0.641, 0.002],
        // Fleco de sombra frontal bajo (6-7 cm) conectado en +Z hasta +0.36 m
        [0.0, 0.065, 0.21],
        [0.0, 0.065, 0.24],
        [0.0, 0.065, 0.27],
        [0.0, 0.065, 0.30],
        [0.0, 0.065, 0.33],
        [0.02, 0.065, 0.24],
        [-0.02, 0.065, 0.24],
    ];

    const resCyl = computeSpatialStockpileVolume({
        pointsM: contaminatedPts,
        groundSamplesM,
        anchorCenter: { x: 0, y: 0, z: 0 },
        coveragePct: 95,
        sectorsCovered: 16,
        loopClosed: true,
        depthMode: 'KNOWN_POSE_MVS_OFFLINE',
    });

    assert.ok(
        resCyl.heightM >= 0.51 && resCyl.heightM <= 0.57,
        `dimH debe rechazar pico aislado 0.641 m y mantenerse en [0.51, 0.57] m, obtenido=${resCyl.heightM}`
    );
    assert.ok(
        resCyl.baseLengthM >= 0.28 && resCyl.baseLengthM <= 0.38 && resCyl.baseWidthM >= 0.28 && resCyl.baseWidthM <= 0.38,
        `dimA/dimB deben filtrar fleco de sombra 6-7 cm y mantenerse en [0.28, 0.38] m, obtenido=${resCyl.baseLengthM}x${resCyl.baseWidthM}`
    );

    // Cono puntiagudo 35° debe preservar su ápice sin recorte por p96 de meseta
    const cone35 = generateConeStockpile({
        radiusM: 3.0,
        slopeDeg: 35,
        floorNoiseM: 0.01,
    });
    const resCone = computeSpatialStockpileVolume({
        pointsM: cone35.pointsM,
        groundSamplesM: cone35.groundSamplesM,
        coveragePct: 96,
        sectorsCovered: 16,
        loopClosed: true,
    });
    assert.ok(
        resCone.heightM >= cone35.heightM * 0.88 && resCone.heightM <= cone35.heightM * 1.05,
        `Cono 35° debe preservar ápice (~${cone35.heightM.toFixed(2)} m), obtenido=${resCone.heightM} m`
    );
});

test('(g) Reproducción AC-8167 (Target-Locked 3.1): Walk-Ring R=0.75 m + targetAnchor aísla ~0.046 m³ y excluye masa externa ~0.45 m³ a 1.79 m', () => {
    const exactVol = Math.PI * 0.165 * 0.165 * 0.54; // 0.046186 m³
    const baseObj = generateCylinderOnNoisyFloor({
        heightM: 0.54,
        diameterM: 0.33,
        floorSpanM: 1.3,
        floorNoiseM: 0.015,
        includeSideWall: true,
        seed: 0xac8167,
    });

    const shiftX = 0.03;
    const shiftZ = -0.42;
    const pointsM: SpatialPoint3D[] = baseObj.pointsM.map(([x, y, z]) => [
        Number((x + shiftX).toFixed(4)),
        y,
        Number((z + shiftZ).toFixed(4)),
    ]);
    const groundSamplesM: SpatialPoint3D[] = baseObj.groundSamplesM.map(([x, y, z]) => [
        Number((x + shiftX).toFixed(4)),
        y,
        Number((z + shiftZ).toFixed(4)),
    ]);

    // Masa externa ruidosa ~0.45 m³ en (+1.712, -1.050) (distancia ~1.79 m desde centro Walk-Ring)
    for (let x = 1.31; x <= 2.11 + 1e-6; x += 0.05) {
        for (let z = -1.40; z <= -0.70 + 1e-6; z += 0.05) {
            pointsM.push([Number(x.toFixed(4)), 0.80, Number(z.toFixed(4))]);
            pointsM.push([Number(x.toFixed(4)), 0.40, Number(z.toFixed(4))]);
            pointsM.push([Number(x.toFixed(4)), 0.0, Number(z.toFixed(4))]);
        }
    }

    // Walk-Ring real de 28 poses en (0.029, -0.417) con R = 0.752 m
    const walkRingPoses: WalkRingPose[] = [];
    for (let i = 0; i < 28; i++) {
        const theta = (i / 28) * Math.PI * 2;
        walkRingPoses.push({
            x: Number((0.029 + 0.752 * Math.cos(theta)).toFixed(4)),
            y: 1.45,
            z: Number((-0.417 + 0.752 * Math.sin(theta)).toFixed(4)),
            floorY: 0,
        });
    }

    // Verificar buildWalkRingSectorFence (24 sectores con barrera estricta 0.95 * R_walk)
    const fence = buildWalkRingSectorFence(walkRingPoses, 0.029, -0.417);
    assert.equal(fence.length, 24);
    for (const rLimit of fence) {
        assert.ok(
            Math.abs(rLimit - 0.95 * 0.752) < 0.01,
            `Cada sector de fence debe ser 0.95 * 0.752 (~0.7144 m), obtenido=${rLimit}`
        );
    }

    // Verificar también interpolación angular con hueco y arco parcial (< 270°)
    const gappedRing = walkRingPoses.filter((_, idx) => idx !== 5 && idx !== 6);
    const gappedFence = buildWalkRingSectorFence(gappedRing, 0.029, -0.417);
    assert.ok(gappedFence.every((r) => r > 0.65 && r < 0.75), 'Hueco en >=270° debe interpolarse');

    const partialArc = walkRingPoses.slice(0, 12);
    const partialFence = buildWalkRingSectorFence(partialArc, 0.029, -0.417);
    assert.ok(partialFence.some((r) => r === 0), 'Arco parcial < 270° deja sectores sin recorrer en 0');

    const resAc8167 = computeSpatialStockpileVolume({
        pointsM,
        groundSamplesM,
        walkRingPoses,
        targetAnchor: { x: 0.03, y: 0.0, z: -0.42, source: 'ARCORE_ANCHOR' },
        // Incluso con roiRadiusM legacy grande (2.5 m), el recinto Walk-Ring manda
        roiRadiusM: 2.5,
        coveragePct: 95,
        sectorsCovered: 16,
        loopClosed: true,
        depthMode: 'KNOWN_POSE_MVS_OFFLINE',
    });

    const relErr = Math.abs(resAc8167.volumeM3 - exactVol) / exactVol;
    assert.equal(resAc8167.walkFenceApplied, true);
    assert.ok(
        relErr <= 0.25,
        `AC-8167 debe recuperar ~0.046 m³ (±25%) excluyendo masa externa 0.45 m³, obtenido=${resAc8167.volumeM3} (err=${(relErr * 100).toFixed(1)}%)`
    );
    assert.ok(
        resAc8167.baseLengthM <= 0.50 && resAc8167.baseWidthM <= 0.50,
        `Huella debe permanecer acotada al contenedor sin masa externa, obtenido=${resAc8167.baseLengthM}x${resAc8167.baseWidthM}`
    );
});

test('(h) Patio multi-cono adyacentes (25 m³, 35 m³, 40 m³ tocándose): Walk-Ring + targetAnchor sobre 35 m³ aísla exclusivamente el cono de 35 m³ (±8%)', () => {
    const tan35 = Math.tan((35 * Math.PI) / 180);
    const radiusForVol = (v: number) => Math.cbrt((3 * v) / (Math.PI * tan35));

    const r1 = radiusForVol(25); // ~3.242 m, H=2.270 m
    const r2 = radiusForVol(35); // ~3.628 m, H=2.540 m
    const r3 = radiusForVol(40); // ~3.793 m, H=2.656 m
    const h1 = r1 * tan35;
    const h2 = r2 * tan35;
    const h3 = r3 * tan35;
    const exactVol35 = (1 / 3) * Math.PI * r2 * r2 * h2;

    // Centros con bordes tocándose / levemente solapados formando sillas continuas
    const c1: [number, number] = [-(r1 + r2 - 0.55), 0];
    const c2: [number, number] = [0, 0];
    const c3: [number, number] = [r2 + r3 - 0.55, 0];

    const yardPoints: SpatialPoint3D[] = [];
    const yardGround: SpatialPoint3D[] = [];
    const step = 0.22;
    const minX = c1[0] - r1 - 1.0;
    const maxX = c3[0] + r3 + 1.0;
    const minZ = -r3 - 1.2;
    const maxZ = r3 + 1.2;

    for (let x = minX; x <= maxX + 1e-6; x += step) {
        for (let z = minZ; z <= maxZ + 1e-6; z += step) {
            const d1 = Math.hypot(x - c1[0], z - c1[1]);
            const d2 = Math.hypot(x - c2[0], z - c2[1]);
            const d3 = Math.hypot(x - c3[0], z - c3[1]);
            const y1 = d1 <= r1 ? h1 * (1 - d1 / r1) : 0;
            const y2 = d2 <= r2 ? h2 * (1 - d2 / r2) : 0;
            const y3 = d3 <= r3 ? h3 * (1 - d3 / r3) : 0;
            const h = Math.max(y1, y2, y3);
            const pt: SpatialPoint3D = [Number(x.toFixed(4)), Number(h.toFixed(4)), Number(z.toFixed(4))];
            yardPoints.push(pt);
            if (h === 0) {
                yardGround.push(pt);
            }
        }
    }

    // 1. Walk-Ring amplio alrededor del patio + targetAnchor sobre el cono central de 35 m³
    const wideWalkRing: WalkRingPose[] = [];
    const rxWalk = Math.max(Math.abs(minX), Math.abs(maxX)) + 1.5;
    const rzWalk = r3 + 2.5;
    for (let i = 0; i < 32; i++) {
        const theta = (i / 32) * Math.PI * 2;
        wideWalkRing.push({
            x: Number((rxWalk * Math.cos(theta)).toFixed(4)),
            y: 1.45,
            z: Number((rzWalk * Math.sin(theta)).toFixed(4)),
            floorY: 0,
        });
    }

    const resWideAnchor = computeSpatialStockpileVolume({
        pointsM: yardPoints,
        groundSamplesM: yardGround,
        walkRingPoses: wideWalkRing,
        targetAnchor: { x: 0.4, y: 2.1, z: 0.2, source: 'ARCORE_ANCHOR' },
        coveragePct: 95,
        sectorsCovered: 16,
        loopClosed: true,
        depthMode: 'KNOWN_POSE_MVS_OFFLINE',
    });

    const errWidePct = (Math.abs(resWideAnchor.volumeM3 - exactVol35) / exactVol35) * 100;
    assert.ok(
        errWidePct <= 8,
        `Patio multi-cono con Walk-Ring amplio + targetAnchor debe aislar 35 m³ (±8%), obtenido=${resWideAnchor.volumeM3} m³ (err=${errWidePct.toFixed(2)}%)`
    );
    assert.ok(
        resWideAnchor.baseLengthM < 9.0,
        `Huella aislada de 35 m³ no debe absorber vecinos 25/40 m³, baseLengthM=${resWideAnchor.baseLengthM}`
    );

    // 2. Walk-Ring alrededor del cono de 35 m³ (R = 4.6 m, aún tocando bordes vecinos) + targetAnchor
    const tightWalkRing: WalkRingPose[] = [];
    for (let i = 0; i < 24; i++) {
        const theta = (i / 24) * Math.PI * 2;
        tightWalkRing.push({
            x: Number((4.6 * Math.cos(theta)).toFixed(4)),
            y: 1.45,
            z: Number((4.6 * Math.sin(theta)).toFixed(4)),
            floorY: 0,
        });
    }

    const resTightAnchor = computeSpatialStockpileVolume({
        pointsM: yardPoints,
        groundSamplesM: yardGround,
        walkRingPoses: tightWalkRing,
        targetAnchor: { x: 0.0, y: 2.5, z: 0.0, source: 'RAY_HIT' },
        coveragePct: 96,
        sectorsCovered: 16,
        loopClosed: true,
        depthMode: 'KNOWN_POSE_MVS_OFFLINE',
    });

    const errTightPct = (Math.abs(resTightAnchor.volumeM3 - exactVol35) / exactVol35) * 100;
    assert.ok(
        errTightPct <= 8,
        `Walk-Ring sobre cono 35 m³ + targetAnchor debe aislar 35 m³ (±8%), obtenido=${resTightAnchor.volumeM3} m³ (err=${errTightPct.toFixed(2)}%)`
    );
});

test('(i) Contrato compartido targetAnchor (SpatialTargetAnchorSchema & CaptureSessionPackageV2Schema) preserva compatibilidad y propaga fuente', () => {
    const parsedAnchor = SpatialTargetAnchorSchema.parse({
        x: 0.03,
        y: 0.01,
        z: -0.42,
        source: 'ARCORE_ANCHOR',
    });
    assert.equal(parsedAnchor.x, 0.03);
    assert.equal(parsedAnchor.z, -0.42);
    assert.equal(parsedAnchor.source, 'ARCORE_ANCHOR');

    const minimalAnchor = SpatialTargetAnchorSchema.parse({ x: 1.5, z: -2.0 });
    assert.equal(minimalAnchor.y, undefined);
    assert.equal(minimalAnchor.source, undefined);

    const basePkg = {
        schemaVersion: '2.0' as const,
        sessionId: 'sess_v31_anchor_01',
        capturedAt: Date.now(),
        keyframes: [],
        inSituMetrology: {
            volumeM3: 35.1,
            uncertaintyPct: 5.5,
            toeScore: 88,
            metrologyGrade: 'VALID_IN_SITU' as const,
        },
    };

    const withAnchor = CaptureSessionPackageV2Schema.parse({
        ...basePkg,
        targetAnchor: { x: 0.03, z: -0.42, source: 'RAY_HIT' },
    });
    assert.deepEqual(withAnchor.targetAnchor, { x: 0.03, z: -0.42, source: 'RAY_HIT' });

    const withoutAnchor = CaptureSessionPackageV2Schema.parse(basePkg);
    assert.equal(withoutAnchor.targetAnchor, undefined);
});

test('(j) Regresión AC-1254 v4.0: Cono Ø 7 m × H 2.5 m (32.07 m³) con targetAnchor desplazado 3.22 m sobre bulto con silla 20 cm + GLB tapered ±5%', () => {
    const radiusM = 3.5;
    const heightM = 2.5;
    const exactVol = (1 / 3) * Math.PI * radiusM * radiusM * heightM; // 32.0704 m³
    const pointsM: SpatialPoint3D[] = [];
    const groundSamplesM: SpatialPoint3D[] = [];
    const step = 0.16;

    for (let x = -4.8; x <= 4.8 + 1e-6; x += step) {
        for (let z = -4.8; z <= 4.8 + 1e-6; z += step) {
            const r = Math.hypot(x, z);
            const dBump = Math.hypot(x - 0, z - 3.22);
            const hCone = r <= radiusM ? heightM * (1 - r / radiusM) : 0;
            // Bulto frontal en z=3.22 m con pico 0.55 m separado por silla de 20 cm
            const hBump = dBump <= 0.55 ? 0.55 * (1 - dBump / 0.55) : 0;
            let h = Math.max(hCone, hBump);
            // Excavar silla explícita de ~20 cm en z ≈ 2.85 m entre cono y bulto
            if (Math.abs(x) <= 0.5 && z >= 2.72 && z <= 2.98 && h > 0.35) {
                h = 0.35;
            }
            const pt: SpatialPoint3D = [Number(x.toFixed(4)), Number(h.toFixed(4)), Number(z.toFixed(4))];
            pointsM.push(pt);
            if (r >= 3.65 && r <= 4.8) {
                groundSamplesM.push(pt);
            }
        }
    }

    // Inyectar outliers positivos interiores (> +0.15 m) en groundSamplesM (r < 0.78 * R_walk)
    // para validar filtrado perimetral del plano base
    for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        groundSamplesM.push([
            Number((1.8 * Math.cos(a)).toFixed(4)),
            0.48,
            Number((1.8 * Math.sin(a)).toFixed(4)),
        ]);
    }

    const walkRingPoses: WalkRingPose[] = [];
    const walkR = 4.6;
    for (let i = 0; i < 24; i++) {
        const theta = (i / 24) * Math.PI * 2;
        walkRingPoses.push({
            x: Number((walkR * Math.cos(theta)).toFixed(4)),
            y: 1.45,
            z: Number((walkR * Math.sin(theta)).toFixed(4)),
            floorY: 0,
        });
    }

    const spatial = computeSpatialStockpileVolume({
        pointsM,
        groundSamplesM,
        walkRingPoses,
        targetAnchor: { x: 0, y: 0.55, z: 3.22, source: 'ARCORE_ANCHOR' },
        coveragePct: 100,
        sectorsCovered: 24,
        sectorsTotal: 24,
        loopClosed: true,
        depthMode: 'ARCORE_DEPTH_TRIMODAL',
    });

    const volErrPct = (Math.abs(spatial.volumeM3 - exactVol) / exactVol) * 100;
    assert.ok(
        volErrPct <= 8,
        `AC-1254 debe recuperar ~32.07 m³ (±8%), obtenido=${spatial.volumeM3} m³ (err=${volErrPct.toFixed(2)}%)`
    );
    assert.ok(
        spatial.slopeAngleAvgDeg !== null &&
            spatial.slopeAngleAvgDeg >= 30 &&
            spatial.slopeAngleAvgDeg <= 42,
        `Talud AC-1254 debe estar en [30°, 42°], obtenido=${spatial.slopeAngleAvgDeg}°`
    );
    assert.equal(spatial.zeroCellsInside, 0);

    const glb = buildSpatialPointCloudGlbMesh(spatial.surfaceGrid);
    const glbDiffPct = (Math.abs(glb.tinVolumeM3 - spatial.volumeM3) / spatial.volumeM3) * 100;
    assert.ok(
        glbDiffPct <= 5,
        `tinVolumeM3 GLB (${glb.tinVolumeM3}) debe estar dentro de ±5% respecto a spatial.volumeM3 (${spatial.volumeM3}), diff=${glbDiffPct.toFixed(2)}%`
    );
});

test('(k) Contratos v4.0: AprilTagScaleSchema y CaptureSessionPackageV2Schema aceptan 10,000 puntos + 48 keyframes + calibración LOOCV', () => {
    const aprilTag = AprilTagScaleSchema.parse({
        detected: true,
        tagFamily: '36h11',
        tagCount: 2,
        detectedTagIds: [0, 1],
        referencePhysicalDistanceM: 1.0,
        reconstructedDistanceM: 0.901,
        scaleFactor: 1.1099,
        confidence: 0.94,
        reprojectionErrorPx: 0.42,
        evidenceKeyframeIndices: [0, 1, 2, 3],
    });
    assert.equal(aprilTag.detected, true);
    assert.equal(aprilTag.tagFamily, '36h11');

    const sha = 'a'.repeat(64);
    const keyframes = Array.from({ length: 48 }, (_, idx) => ({
        index: idx,
        sha256: sha,
        remoteCasUrl: `/api/media/blob/tenant/tenant-v40/${sha}.webp`,
        mimeType: 'image/webp' as const,
        originalBytes: 350_000,
        optimizedBytes: 62_000,
        savingsPct: 82.3,
        azimuthDeg: idx * 7.5,
        sharpnessScore: 145,
        poseSE3: {
            r: [1, 0, 0, 0, 1, 0, 0, 0, 1],
            t: [4.6 * Math.cos((idx * Math.PI) / 24), 1.45, 4.6 * Math.sin((idx * Math.PI) / 24)] as [
                number,
                number,
                number,
            ],
        },
        intrinsics: {
            fx: 920,
            fy: 920,
            cx: 640,
            cy: 480,
            width: 1280,
            height: 960,
        },
    }));

    const pointsM: SpatialPoint3D[] = Array.from({ length: 10_000 }, (_, i) => [
        Number((((i % 100) - 50) * 0.06).toFixed(3)),
        Number((Math.max(0, 2.5 - (i % 50) * 0.05)).toFixed(3)),
        Number((Math.floor(i / 100) * 0.06 - 3.0).toFixed(3)),
    ]);

    const parsedPkg = CaptureSessionPackageV2Schema.parse({
        schemaVersion: '2.0',
        sessionId: 'sess_v40_ac1254_stress',
        measurementId: 'meas_v40_ac1254_stress',
        deviceModel: 'Samsung SM-G556B',
        capturedAt: Date.now(),
        keyframes,
        pointsM,
        aprilTagScale: aprilTag,
        calibrationProfileId: 'calprof_smg556b_v40',
        calibrationFactorApplied: 1.08,
        inSituMetrology: {
            volumeM3: 32.1,
            uncertaintyPct: 4.5,
            toeScore: 91,
            metrologyGrade: 'VALID_IN_SITU' as const,
        },
    });

    assert.equal(parsedPkg.keyframes.length, 48);
    assert.equal(parsedPkg.pointsM?.length, 10_000);
    assert.equal(parsedPkg.aprilTagScale?.scaleFactor, 1.1099);
    assert.equal(parsedPkg.calibrationProfileId, 'calprof_smg556b_v40');
    assert.equal(parsedPkg.calibrationFactorApplied, 1.08);
});

test('(l) Reproducción AC-4141: cono Ø 7.7 m × H 3.0 m con 48% celdas bimodales por picos de cielo (+3.2..4.8 m) recupera dimH < 3.4 m, talud ∈ [30°, 42°], V ±6% y GLB maxY < 3.4 m', () => {
    const rand = createPrng(0xac4141);
    const radiusM = 3.85; // Ø 7.7 m
    const heightM = 3.0;
    const exactVol = (1 / 3) * Math.PI * radiusM * radiusM * heightM; // ~46.566 m³
    const cleanPoints: SpatialPoint3D[] = [];
    const groundSamplesM: SpatialPoint3D[] = [];
    const step = 0.18;

    const coneCells: Array<{ x: number; z: number; h: number }> = [];
    for (let x = -4.7; x <= 4.7 + 1e-6; x += step) {
        for (let z = -4.7; z <= 4.7 + 1e-6; z += step) {
            const r = Math.hypot(x, z);
            if (r <= radiusM) {
                const h = heightM * (1 - r / radiusM);
                // 3 puntos de roca reales por celda para poder formar celdas bimodales 48%
                for (let k = 0; k < 3; k++) {
                    const jx = (rand() * 2 - 1) * 0.03;
                    const jz = (rand() * 2 - 1) * 0.03;
                    const jh = (rand() * 2 - 1) * 0.02;
                    cleanPoints.push([
                        Number((x + jx).toFixed(4)),
                        Number(Math.max(0, h + jh).toFixed(4)),
                        Number((z + jz).toFixed(4)),
                    ]);
                }
                coneCells.push({ x, z, h });
            } else if (r <= 4.7) {
                const gp: SpatialPoint3D = [
                    Number(x.toFixed(4)),
                    Number(((rand() * 2 - 1) * 0.015).toFixed(4)),
                    Number(z.toFixed(4)),
                ];
                cleanPoints.push(gp);
                groundSamplesM.push(gp);
            }
        }
    }

    const walkRingPoses: WalkRingPose[] = [];
    const walkR = 4.65;
    for (let i = 0; i < 24; i++) {
        const theta = (i / 24) * Math.PI * 2;
        walkRingPoses.push({
            x: Number((walkR * Math.cos(theta)).toFixed(4)),
            y: 1.45,
            z: Number((walkR * Math.sin(theta)).toFixed(4)),
            floorY: 0,
        });
    }

    const cleanResult = computeSpatialStockpileVolume({
        pointsM: cleanPoints,
        groundSamplesM,
        walkRingPoses,
        coveragePct: 100,
        sectorsCovered: 24,
        sectorsTotal: 24,
        loopClosed: true,
        depthMode: 'AUTOMATIC',
    });

    // Contaminar ~48% de las celdas del cono uniformemente con picos bimodales de cielo (+3.2..4.8 m, elev > 38°, camDist < 4.2 m)
    const contaminatedPoints: SpatialPoint3D[] = [...cleanPoints];
    for (let idx = 0; idx < coneCells.length; idx++) {
        if (idx % 25 >= 12) continue;
        const cell = coneCells[idx];
        const skyY1 = Number((3.35 + rand() * 1.45).toFixed(4)); // 3.35..4.80 m
        const skyY2 = Number((3.55 + rand() * 1.25).toFixed(4));
        contaminatedPoints.push([
            Number((cell.x + (rand() * 2 - 1) * 0.02).toFixed(4)),
            skyY1,
            Number((cell.z + (rand() * 2 - 1) * 0.02).toFixed(4)),
        ]);
        contaminatedPoints.push([
            Number((cell.x + (rand() * 2 - 1) * 0.02).toFixed(4)),
            skyY2,
            Number((cell.z + (rand() * 2 - 1) * 0.02).toFixed(4)),
        ]);
    }

    const contaminatedResult = computeSpatialStockpileVolume({
        pointsM: contaminatedPoints,
        groundSamplesM,
        walkRingPoses,
        coveragePct: 100,
        sectorsCovered: 24,
        sectorsTotal: 24,
        loopClosed: true,
        depthMode: 'AUTOMATIC',
    });

    assert.ok(
        contaminatedResult.dimensionsM.h < 3.4 && contaminatedResult.heightM < 3.4,
        `AC-4141 dimH debe ser < 3.4 m sin torres al cielo, obtenido dimH=${contaminatedResult.dimensionsM.h} m`
    );
    assert.ok(
        contaminatedResult.slopeAngleAvgDeg !== null &&
            contaminatedResult.slopeAngleAvgDeg >= 30 &&
            contaminatedResult.slopeAngleAvgDeg <= 42,
        `AC-4141 talud debe estar en [30°, 42°], obtenido=${contaminatedResult.slopeAngleAvgDeg}°`
    );

    const errVsCleanPct =
        (Math.abs(contaminatedResult.volumeM3 - cleanResult.volumeM3) / cleanResult.volumeM3) * 100;
    assert.ok(
        errVsCleanPct <= 6,
        `AC-4141 volumen (${contaminatedResult.volumeM3} m³) debe estar dentro de ±6% del cono limpio (${cleanResult.volumeM3} m³), diff=${errVsCleanPct.toFixed(2)}%`
    );

    const errVsExactPct =
        (Math.abs(contaminatedResult.volumeM3 - exactVol) / exactVol) * 100;
    assert.ok(
        errVsExactPct <= 8,
        `AC-4141 volumen (${contaminatedResult.volumeM3} m³) debe mantenerse cercano al analítico (${exactVol.toFixed(2)} m³), diff=${errVsExactPct.toFixed(2)}%`
    );

    const glb = buildSpatialPointCloudGlbMesh(contaminatedResult.surfaceGrid);
    assert.ok(
        glb.boundingBoxM.maxY < 3.4,
        `Vértices .glb AC-4141 deben tener maxY < 3.4 m (cero torres al cielo), obtenido maxY=${glb.boundingBoxM.maxY} m`
    );
});
