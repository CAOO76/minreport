package com.minreport.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

/**
 * Pure 3D topography multi-scale tests (1 m^3 .. 500+ m^3) and < 0.5% Java <-> TS parity verification
 * against spatial-volume.engine.ts reference runs.
 */
public class Topography3DSolverTest {

    private static final class RefPileInput {
        final List<float[]> points = new ArrayList<>();
        final List<float[]> groundSamples = new ArrayList<>();
        final List<WalkRingToeSolver.WalkPose> walkPoses = new ArrayList<>();
    }

    private static RefPileInput buildRefPile(
        final double rx,
        final double rz,
        final double heightM,
        final double groundSlopeDeg,
        final boolean irregular
    ) {
        final RefPileInput out = new RefPileInput();
        final double slopeX = Math.tan(Math.toRadians(groundSlopeDeg));
        final double step = Math.max(0.04, Math.min(0.42, Math.max(rx, rz) / 24.0));

        for (double x = -rx - step * 3.0; x <= rx + step * 3.0 + 1e-6; x += step) {
            for (double z = -rz - step * 3.0; z <= rz + step * 3.0 + 1e-6; z += step) {
                final double gy = slopeX * x;
                final double ang = Math.atan2(z, x);
                final double rEff = irregular ? 1.0 + 0.12 * Math.cos(3.0 * ang) : 1.0;
                final double rNorm = Math.hypot(x / (rx * rEff), z / (rz * rEff));
                if (rNorm <= 1.0) {
                    final double hp = heightM * (1.0 - rNorm);
                    out.points.add(new float[] { (float) x, (float) (gy + hp), (float) z, 2.0f });
                } else {
                    final float gx = (float) x;
                    final float gyF = (float) gy;
                    final float gz = (float) z;
                    out.points.add(new float[] { gx, gyF, gz, 2.0f });
                    out.groundSamples.add(new float[] { gx, gyF, gz });
                }
            }
        }

        for (int i = 0; i < 24; i++) {
            final double a = (2.0 * Math.PI * i) / 24.0;
            final double wx = Math.cos(a) * (rx + 2.0);
            final double wz = Math.sin(a) * (rz + 2.0);
            out.walkPoses.add(new WalkRingToeSolver.WalkPose(
                (float) wx,
                (float) (slopeX * wx + 1.45),
                (float) wz,
                (float) (-Math.cos(a)),
                -0.3f,
                (float) (-Math.sin(a)),
                i * 100_000_000L
            ));
        }
        return out;
    }

    @Test
    public void testJavaTsParityAcrossMultiScaleAndInclinedMineralStockpiles() {
        // Case 1: ~1.0 m^3 flat mineral cone (TS p50 ref = 1.01 m^3)
        final RefPileInput p1 = buildRefPile(1.1, 1.1, 0.8, 0.0, false);
        final WalkRingToeSolver.MetrologyResult r1 = WalkRingToeSolver.solve(
            p1.points, p1.walkPoses, p1.groundSamples, false, 0.4
        );
        assertEquals(0, r1.zeroCellsInside);
        assertTrue("Expected groundSlopeDeg <= 0.6 deg, got " + r1.groundSlopeDeg, r1.groundSlopeDeg <= 0.6);
        final double tsRef1 = 1.01;
        final double err1 = Math.abs(r1.volumeM3 - tsRef1) / tsRef1;
        assertTrue(
            "Case 1m3 Java (" + r1.volumeM3 + ") vs TS (" + tsRef1 + ") divergence " + (err1 * 100.0) + "% >= 0.5%",
            err1 < 0.005
        );

        // Case 2: ~25 m^3 mineral pile on 8-degree inclined pad (TS p50 ref = 24.78 m^3)
        final RefPileInput p25 = buildRefPile(3.2, 3.2, 3.2 * Math.tan(Math.toRadians(36.0)), 8.0, false);
        final WalkRingToeSolver.MetrologyResult r25 = WalkRingToeSolver.solve(
            p25.points, p25.walkPoses, p25.groundSamples, false, 0.4
        );
        assertEquals(0, r25.zeroCellsInside);
        assertTrue("Expected groundSlopeDeg ~8 deg, got " + r25.groundSlopeDeg, Math.abs(r25.groundSlopeDeg - 8.0) <= 0.6);
        final double err25 = Math.abs(r25.volumeM3 - 24.78) / 24.78;
        assertTrue(
            "Case 25m3 (8 deg) Java (" + r25.volumeM3 + ") vs TS (24.78) divergence " + (err25 * 100.0) + "% >= 0.5%",
            err25 < 0.005
        );

        // Case 3: ~500 m^3 irregular 3-lobe mineral pile (TS p50 ref = 490.69 m^3)
        final RefPileInput p500 = buildRefPile(10.5, 8.0, 5.6, 0.0, true);
        final WalkRingToeSolver.MetrologyResult r500 = WalkRingToeSolver.solve(
            p500.points, p500.walkPoses, p500.groundSamples, false, 0.4
        );
        assertEquals(0, r500.zeroCellsInside);
        assertTrue("Expected groundSlopeDeg <= 0.6 deg, got " + r500.groundSlopeDeg, r500.groundSlopeDeg <= 0.6);
        final double err500 = Math.abs(r500.volumeM3 - 490.69) / 490.69;
        assertTrue(
            "Case 500m3 irregular Java (" + r500.volumeM3 + ") vs TS (490.69) divergence " + (err500 * 100.0) + "% >= 0.5%",
            err500 < 0.005
        );
    }

    @Test
    public void testAc8167TargetLockedExcludesExternalFurnitureOutsideWalkRing() {
        // Reproduce AC-8167: Walk-Ring center (0.029, -0.417), R_med = 0.752 m, 28 poses
        // Internal cylinder ~0.046 m^3 (r=0.165 m, h=0.54 m) at (0.03, -0.42)
        // External patio furniture ~0.42 m^3 at (+1.712, -1.050) (1.79 m from walk center)
        final float cx = 0.029f;
        final float cz = -0.417f;
        final float walkR = 0.752f;
        final float groundY = -1.069f;
        final float cylR = 0.165f;
        final float cylH = 0.54f;
        final double exactCylVol = Math.PI * cylR * cylR * cylH; // ~0.04619 m^3

        final List<float[]> points = new ArrayList<>();
        final List<float[]> groundSamples = new ArrayList<>();
        final List<WalkRingToeSolver.WalkPose> walkPoses = new ArrayList<>();

        // Floor inside & around walk ring
        for (float dx = -0.70f; dx <= 0.70f; dx += 0.04f) {
            for (float dz = -0.70f; dz <= 0.70f; dz += 0.04f) {
                final float r = (float) Math.hypot(dx, dz);
                if (r > cylR + 0.015f && r <= 0.68f) {
                    final float wx = cx + dx;
                    final float wz = cz + dz;
                    points.add(new float[] { wx, groundY, wz, 2.0f });
                    groundSamples.add(new float[] { wx, groundY, wz });
                }
            }
        }

        // Target container (~0.046 m^3) at (0.03, -0.42)
        for (float dx = -cylR; dx <= cylR; dx += 0.02f) {
            for (float dz = -cylR; dz <= cylR; dz += 0.02f) {
                if (Math.hypot(dx, dz) <= cylR) {
                    points.add(new float[] { 0.03f + dx, groundY + cylH, -0.42f + dz, 2.0f });
                }
            }
        }
        for (int a = 0; a < 36; a++) {
            final double ang = (2.0 * Math.PI * a) / 36.0;
            final float wx = 0.03f + (float) (Math.cos(ang) * cylR);
            final float wz = -0.42f + (float) (Math.sin(ang) * cylR);
            for (float h = 0.08f; h <= 0.50f; h += 0.07f) {
                points.add(new float[] { wx, groundY + h, wz, 2.0f });
            }
        }

        // External patio furniture ~0.42 m^3 at (+1.712, -1.050), distance 1.79 m from walk center
        for (float fx = 1.112f; fx <= 2.312f; fx += 0.075f) {
            for (float fz = -1.400f; fz <= -0.700f; fz += 0.075f) {
                points.add(new float[] { fx, groundY + 0.50f, fz, 2.0f });
            }
        }

        // 28 walk poses around (0.029, -0.417) at R = 0.752 m
        for (int i = 0; i < 28; i++) {
            final double ang = (2.0 * Math.PI * i) / 28.0;
            final float wx = cx + (float) (Math.cos(ang) * walkR);
            final float wz = cz + (float) (Math.sin(ang) * walkR);
            walkPoses.add(new WalkRingToeSolver.WalkPose(
                wx, -0.07f, wz,
                (float) (-Math.cos(ang)), -0.68f, (float) (-Math.sin(ang)),
                i * 100_000_000L
            ));
        }

        final float[] fence = WalkRingToeSolver.buildWalkRingSectorFence(walkPoses, cx, cz);
        assertEquals(WalkRingToeSolver.SECTOR_COUNT, fence.length);
        for (int s = 0; s < fence.length; s++) {
            assertEquals(0.95f * walkR, fence[s], 0.02f);
        }

        final float[] targetAnchorXZ = new float[] { 0.03f, -0.42f };
        final WalkRingToeSolver.MetrologyResult res = WalkRingToeSolver.solve(
            points, walkPoses, groundSamples, true, 0.5, targetAnchorXZ
        );

        assertEquals(0, res.zeroCellsInside);
        assertTrue(
            "AC-8167 must measure ~0.046 m^3 (+/-25%), got " + res.volumeM3,
            Math.abs(res.volumeM3 - exactCylVol) / exactCylVol <= 0.25
        );
        assertTrue(
            "AC-8167 anchor must lock inside walk ring near (0.03, -0.42), got (" + res.anchorX + ", " + res.anchorZ + ")",
            Math.hypot(res.anchorX - 0.03f, res.anchorZ - (-0.42f)) <= 0.20
        );

        // Verify stratified points exclude external furniture and include perimeter toe ground collar
        int groundCollarCount = 0;
        for (float[] sp : res.stratifiedPointsM) {
            final double distFromWalkCenter = Math.hypot(sp[0] - cx, sp[2] - cz);
            assertTrue(
                "Stratified export must NOT leak external furniture (r=" + distFromWalkCenter + ")",
                distFromWalkCenter <= 0.95 * walkR + 0.12
            );
            if (Math.abs(sp[1] - groundY) <= 0.03f) {
                groundCollarCount++;
            }
        }
        assertTrue(
            "Stratified export must include perimeter toe-line ground collar for Offline<->Cloud parity",
            groundCollarCount >= 8
        );

        // Verify OfflineVioMvsEngine 6-arg propagation matches
        final OfflineVioMvsEngine engine = new OfflineVioMvsEngine();
        final OfflineVioMvsEngine.EngineOutput out = engine.solveFullOffline(
            walkPoses, groundSamples, points, true, false, targetAnchorXZ
        );
        assertTrue(
            "OfflineVioMvsEngine 6-arg must isolate ~0.046 m^3 target, got " + out.metrology.volumeM3,
            Math.abs(out.metrology.volumeM3 - exactCylVol) / exactCylVol <= 0.25
        );
    }

    @Test
    public void testMultiConeYardIsolatesCentral35m3TargetConeViaAnchorAndWatershed() {
        // Three adjacent cones touching at their bases on a flat yard:
        // - Cone A (~25 m^3): center (-5.6, 0.0), r = 3.15 m, h = 2.40 m -> 24.94 m^3
        // - Cone B (~35 m^3, TARGET): center (0.0, 0.0), r = 3.45 m, h = 2.81 m -> 35.02 m^3
        // - Cone C (~40 m^3): center (+6.0, 0.0), r = 3.55 m, h = 3.03 m -> 39.98 m^3
        final float groundY = -1.45f;
        final float rA = 3.15f, hA = 2.40f, cxA = -5.6f;
        final float rB = 3.45f, hB = 2.81f, cxB = 0.0f;
        final float rC = 3.55f, hC = 3.03f, cxC = 6.0f;
        final double exactVolB = (Math.PI * rB * rB * hB) / 3.0; // ~35.02 m^3

        final List<float[]> points = new ArrayList<>();
        final List<float[]> groundSamples = new ArrayList<>();
        final List<WalkRingToeSolver.WalkPose> walkPoses = new ArrayList<>();

        for (float x = -9.6f; x <= 10.2f; x += 0.20f) {
            for (float z = -4.5f; z <= 4.5f; z += 0.20f) {
                final float dA = (float) Math.hypot(x - cxA, z);
                final float dB = (float) Math.hypot(x - cxB, z);
                final float dC = (float) Math.hypot(x - cxC, z);
                final float yA = dA < rA ? hA * (1.0f - dA / rA) : 0.0f;
                final float yB = dB < rB ? hB * (1.0f - dB / rB) : 0.0f;
                final float yC = dC < rC ? hC * (1.0f - dC / rC) : 0.0f;
                final float h = Math.max(yA, Math.max(yB, yC));
                if (h > 0.01f) {
                    points.add(new float[] { x, groundY + h, z, 2.0f });
                } else {
                    groundSamples.add(new float[] { x, groundY, z });
                }
            }
        }

        // Large yard walk ring encompassing all 3 cones (so watershed must separate touching cones!)
        for (int i = 0; i < 32; i++) {
            final double ang = (2.0 * Math.PI * i) / 32.0;
            final float wx = (float) (Math.cos(ang) * 11.5);
            final float wz = (float) (Math.sin(ang) * 7.0);
            walkPoses.add(new WalkRingToeSolver.WalkPose(
                wx, 0.0f, wz, (float) (-Math.cos(ang)), -0.25f, (float) (-Math.sin(ang)), i * 100_000_000L
            ));
        }

        // Target anchor placed on central 35 m^3 cone (slightly off-center to verify flank tolerance)
        final float[] targetAnchorXZ = new float[] { 0.30f, -0.20f };
        final WalkRingToeSolver.MetrologyResult res = WalkRingToeSolver.solve(
            points, walkPoses, groundSamples, true, 0.4, targetAnchorXZ
        );

        assertEquals(0, res.zeroCellsInside);
        final double relErrPct = Math.abs(res.volumeM3 - exactVolB) / exactVolB * 100.0;
        assertTrue(
            "Multi-cone yard must isolate central 35 m^3 cone (+/-8% of " + exactVolB + "), got " +
                res.volumeM3 + " m^3 (err=" + relErrPct + "%)",
            relErrPct <= 8.0
        );
        assertTrue(
            "Anchor output must stay on central cone near (0,0), got (" + res.anchorX + ", " + res.anchorZ + ")",
            Math.hypot(res.anchorX - cxB, res.anchorZ) <= 0.65
        );
    }

    @Test
    public void testAc1254ClosedWalkRingIgnoresOffCenterTargetAnchorAndExportsPreSegCloud() {
        // Reproduce AC-1254: Cono real Ø 7 m (r = 3.5 m) x H 2.5 m -> 32.0704 m^3
        // 162 poses at R_med = 4.62 m around walkCenterXZ = (-0.69, -7.21)
        // Off-center targetAnchor displaced 3.22 m onto a frontal bump/orange cone with a 20 cm saddle
        final float cx = -0.69f;
        final float cz = -7.21f;
        final float coneR = 3.50f;
        final float coneH = 2.50f;
        final double exactVolM3 = (Math.PI * coneR * coneR * coneH) / 3.0; // ~32.0704 m^3
        final float groundY = -0.88f;
        final float walkR = 4.62f;

        final List<float[]> points = new ArrayList<>();
        final List<float[]> groundSamples = new ArrayList<>();
        final List<WalkRingToeSolver.WalkPose> walkPoses = new ArrayList<>();

        // Off-center frontal bump at (cx, cz + 3.22) rising 0.90 m with a 20 cm saddle toward main cone
        final float bumpX = cx;
        final float bumpZ = cz + 3.22f;
        final float[] targetAnchorXZ = new float[] { bumpX, bumpZ };

        for (float dx = -4.8f; dx <= 4.8f; dx += 0.16f) {
            for (float dz = -4.8f; dz <= 4.8f; dz += 0.16f) {
                final float wx = cx + dx;
                final float wz = cz + dz;
                final float rMain = (float) Math.hypot(dx, dz);
                final float rBump = (float) Math.hypot(wx - bumpX, wz - bumpZ);

                float hMain = rMain <= coneR ? coneH * (1.0f - rMain / coneR) : 0.0f;
                // Mild occluded apex patch (r < 0.45 m) to exercise smooth interior summit fill
                final boolean occludedTop = rMain < 0.45f;
                final float hBump = rBump <= 0.70f ? 0.90f * (1.0f - rBump / 0.70f) : 0.0f;
                float h = Math.max(hMain, hBump);
                // Carve 20 cm saddle between frontal bump and main cone flank (< 25% of peak height)
                if (rBump >= 0.45f && rBump <= 0.95f && hMain > 0.35f) {
                    h = Math.max(0.15f, h - 0.20f);
                }

                if (h > 0.02f) {
                    if (!occludedTop) {
                        points.add(new float[] { wx, groundY + h, wz, 2.0f });
                    }
                } else {
                    groundSamples.add(new float[] { wx, groundY, wz });
                }
            }
        }

        // Inject perimeter ring ground samples (r >= 0.78 * 4.62 = 3.60 m) plus positive outliers > +0.15 m inside
        for (int i = 0; i < 48; i++) {
            final double ang = (2.0 * Math.PI * i) / 48.0;
            final float gx = cx + (float) (Math.cos(ang) * 4.10);
            final float gz = cz + (float) (Math.sin(ang) * 4.10);
            groundSamples.add(new float[] { gx, groundY, gz });
        }
        // Polluting positive outliers on inner flank (+0.45 m above ground)
        for (int i = 0; i < 12; i++) {
            final double ang = (2.0 * Math.PI * i) / 12.0;
            groundSamples.add(new float[] {
                cx + (float) (Math.cos(ang) * 2.2),
                groundY + 0.45f,
                cz + (float) (Math.sin(ang) * 2.2)
            });
        }

        // 162 walk poses 360 deg at R_med = 4.62 m
        for (int i = 0; i < 162; i++) {
            final double ang = (2.0 * Math.PI * i) / 162.0;
            final float wx = cx + (float) (Math.cos(ang) * walkR);
            final float wz = cz + (float) (Math.sin(ang) * walkR);
            walkPoses.add(new WalkRingToeSolver.WalkPose(
                wx, 0.34f, wz,
                (float) (-Math.cos(ang)), -0.25f, (float) (-Math.sin(ang)),
                i * 100_000_000L
            ));
        }

        final WalkRingToeSolver.MetrologyResult res = WalkRingToeSolver.solve(
            points, walkPoses, groundSamples, true, -1.0, targetAnchorXZ
        );

        assertEquals(0, res.zeroCellsInside);
        final double relErrPct = Math.abs(res.volumeM3 - exactVolM3) / exactVolM3 * 100.0;
        assertTrue(
            "AC-1254 must resolve ~32.07 m^3 (+/-8%), got " + res.volumeM3 + " m^3 (err=" + relErrPct + "%)",
            relErrPct <= 8.0
        );
        assertTrue(
            "AC-1254 talud slope must be 30..42 deg, got " + res.slopeAngleAvgDeg,
            res.slopeAngleAvgDeg >= 30.0 && res.slopeAngleAvgDeg <= 42.0
        );
        assertTrue(
            "AC-1254 ground plane must reject +0.45 m flank outliers (groundSlopeDeg <= 2.0), got " + res.groundSlopeDeg,
            res.groundSlopeDeg <= 2.0
        );

        // Pre-segmentation export cloud must NOT be amputated and must stay deduplicated vs filteredGroundM
        assertTrue(
            "preSegmentationPointsM must export full un-amputated cone (> 500 pts), got " + res.preSegmentationPointsM.size(),
            res.preSegmentationPointsM.size() > 500 && res.preSegmentationPointsM.size() <= 8000
        );
        int nearMainCenterCount = 0;
        for (float[] p : res.preSegmentationPointsM) {
            if (Math.hypot(p[0] - cx, p[2] - cz) <= 2.5) {
                nearMainCenterCount++;
            }
            for (float[] g : res.filteredGroundM) {
                final double d = Math.sqrt(
                    (p[0] - g[0]) * (p[0] - g[0]) +
                    (p[1] - g[1]) * (p[1] - g[1]) +
                    (p[2] - g[2]) * (p[2] - g[2])
                );
                assertTrue("preSegmentationPointsM must be deduplicated against groundSamplesM (d=" + d + ")", d > 0.03);
            }
        }
        assertTrue("preSegmentationPointsM must cover main cone interior", nearMainCenterCount > 100);
    }

    @Test
    public void testAc4141BimodalSkySpikesPrunedByP50AndSpatialDespike() {
        // Reproduce AC-4141: Cone Ø 7.7 m (r = 3.85 m) x H 3.0 m -> ~46.57 m^3 (slope ~37.9 deg)
        // Contaminate 48% of cone DEM cells with bimodal sky spikes (+3.2..4.8 m) plus isolated sky towers.
        final float cx = 12.35f;
        final float cz = -5.31f;
        final float coneR = 3.85f;
        final float coneH = 3.00f;
        final float groundY = -2.53f;
        final float walkR = 5.53f;

        final List<float[]> cleanPoints = new ArrayList<>();
        final List<float[]> dirtyPoints = new ArrayList<>();
        final List<float[]> groundSamples = new ArrayList<>();
        final List<WalkRingToeSolver.WalkPose> walkPoses = new ArrayList<>();

        int cellCounter = 0;
        for (float dx = -4.2f; dx <= 4.2f; dx += 0.14f) {
            for (float dz = -4.2f; dz <= 4.2f; dz += 0.14f) {
                final float wx = cx + dx;
                final float wz = cz + dz;
                final float r = (float) Math.hypot(dx, dz);
                if (r <= coneR) {
                    final float h = coneH * (1.0f - r / coneR);
                    final float[] pt = new float[] { wx, groundY + h, wz, 2.0f };
                    cleanPoints.add(pt);
                    dirtyPoints.add(pt);
                    final int gxBin = (int) Math.floor((dx + 5.0f) / 0.35f);
                    final int gzBin = (int) Math.floor((dz + 5.0f) / 0.35f);
                    final boolean bimodalCell = ((gxBin * 31 + gzBin * 17) & 0xFF) % 100 < 48;
                    if (bimodalCell && (cellCounter % 2 == 0)) {
                        final float skyH = 3.2f + ((cellCounter % 17) / 16.0f) * 1.6f;
                        dirtyPoints.add(new float[] { wx, groundY + skyH, wz, 1.8f });
                    }
                    cellCounter++;
                } else if (r >= coneR + 0.15f && r <= walkR - 0.10f) {
                    groundSamples.add(new float[] { wx, groundY, wz });
                }
            }
        }

        // Inject isolated single-point sky towers on low flanks (exercising 3x3 spatial despiking)
        dirtyPoints.add(new float[] { cx + 2.90f, groundY + 4.40f, cz + 0.10f, 1.8f });
        dirtyPoints.add(new float[] { cx - 2.60f, groundY + 4.65f, cz - 1.10f, 1.8f });
        dirtyPoints.add(new float[] { cx + 0.20f, groundY + 4.20f, cz + 3.00f, 1.8f });

        for (int i = 0; i < 36; i++) {
            final double ang = (2.0 * Math.PI * i) / 36.0;
            final float wx = cx + (float) (Math.cos(ang) * walkR);
            final float wz = cz + (float) (Math.sin(ang) * walkR);
            walkPoses.add(new WalkRingToeSolver.WalkPose(
                wx, groundY + 1.36f, wz,
                (float) (-Math.cos(ang)), -0.25f, (float) (-Math.sin(ang)),
                i * 100_000_000L
            ));
        }

        final WalkRingToeSolver.MetrologyResult cleanRes = WalkRingToeSolver.solve(
            cleanPoints, walkPoses, groundSamples, true, 0.5, null
        );
        final WalkRingToeSolver.MetrologyResult dirtyRes = WalkRingToeSolver.solve(
            dirtyPoints, walkPoses, groundSamples, true, 0.5, null
        );

        assertEquals(0, dirtyRes.zeroCellsInside);
        assertTrue("AC-4141 dimH must be < 3.4 m, got " + dirtyRes.dimH, dirtyRes.dimH < 3.4);
        assertTrue(
            "AC-4141 slope must stay in [30, 42] deg, got " + dirtyRes.slopeAngleAvgDeg,
            dirtyRes.slopeAngleAvgDeg >= 30.0 && dirtyRes.slopeAngleAvgDeg <= 42.0
        );
        final double relDiffPct = Math.abs(dirtyRes.volumeM3 - cleanRes.volumeM3) / cleanRes.volumeM3 * 100.0;
        assertTrue(
            "AC-4141 dirty volume (" + dirtyRes.volumeM3 + ") must match clean (" + cleanRes.volumeM3 +
                ") within +/-6% (got " + relDiffPct + "%)",
            relDiffPct <= 6.0
        );

        for (float[] sp : dirtyRes.stratifiedPointsM) {
            final float relH = sp[1] - groundY;
            assertTrue("Stratified point must have 0 towers > 3.4 m, got relH=" + relH, relH <= 3.4f);
        }
        if (dirtyRes.liveOverlay != null && dirtyRes.liveOverlay.contourLineVerts != null) {
            for (int i = 1; i < dirtyRes.liveOverlay.contourLineVerts.length; i += 3) {
                final float relH = dirtyRes.liveOverlay.contourLineVerts[i] - groundY;
                assertTrue("Live HUD wireframe must have 0 sky spikes > 3.4 m, got relH=" + relH, relH <= 3.4f);
            }
        }
    }
}
