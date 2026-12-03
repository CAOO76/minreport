package com.minreport.app;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.PriorityQueue;

/**
 * Pure-Java Walk-Ring Toe Solver, Gravity-Regularized Huber IRLS Ground Plane Estimator,
 * Dual-Hysteresis + 3D Marker-Controlled Watershed Object Segmenter, Crater-Free 2.5D DEM Integrator,
 * Strict Object-Flank Slope Estimator (up to 89.5 deg), Honest Uncertainty Engine, and Live 3D Overlay Builder.
 *
 * Zero Android framework dependencies so it executes both on-device and in JVM JUnit tests.
 */
public final class WalkRingToeSolver {

    public static final int SECTOR_COUNT = 24;
    public static final String SLOPE_PROFILE_NATURAL_REPOSE = "NATURAL_REPOSE";
    public static final String SLOPE_PROFILE_STEEP_ALERT = "STEEP_ALERT";
    public static final String SLOPE_PROFILE_VERTICAL_STRUCTURE = "VERTICAL_STRUCTURE";

    private static final int MAX_DEM_DIM = 128;
    private static final int PREVIEW_MAX_DIM = 32;
    private static final float MIN_CELL_SIZE_M = 0.020f;
    private static final float MAX_CELL_SIZE_M = 0.75f;
    private static final double MAX_GROUND_TAN = Math.tan(Math.toRadians(15.0));
    private static final double DEFAULT_OPERATOR_HEIGHT_M = 1.45;
    private static final float MAX_GRAVITY_MISMATCH_DEG = 3.5f;
    private static final float DEFAULT_FORWARD_PROJECTION_M = 3.0f;
    private static final float LOCAL_GROUND_CLEARANCE_M = 0.55f;
    private static final float MIN_SIGMA_GROUND_M = 0.012f;
    private static final float MAX_SIGMA_GROUND_M = 0.060f;
    private static final double MIN_FLANK_SLOPE_DEG = 12.0;
    private static final double MAX_SLOPE_CEILING_DEG = 89.5;

    private WalkRingToeSolver() {}

    public static final class WalkPose {
        public final float x;
        public final float y;
        public final float z;
        public final float fwdX;
        public final float fwdY;
        public final float fwdZ;
        public final long timestampNs;

        public WalkPose(
            final float x,
            final float y,
            final float z,
            final float fwdX,
            final float fwdY,
            final float fwdZ,
            final long timestampNs
        ) {
            this.x = x;
            this.y = y;
            this.z = z;
            this.fwdX = fwdX;
            this.fwdY = fwdY;
            this.fwdZ = fwdZ;
            this.timestampNs = timestampNs;
        }
    }

    public static final class LocalPreviewMesh {
        public final String format;
        public final float originX;
        public final float originZ;
        public final float cellSizeM;
        public final int cols;
        public final int rows;
        public final float[] heightsM;
        public final byte[] observedMask;
        public final byte[] confidenceMask; // 0=empty, 1=interpolated, 2=observed
        public final double planeA;
        public final double planeB;
        public final double planeD;
        public final float groundSlopeDeg;
        public final float volumeM3;
        public final float maxHeightM;
        /** Optional Base64-encoded per-cell RGB bytes (cols * rows * 3); when non-null, format = "dem_grid_v2". */
        public final String rgbB64;

        public LocalPreviewMesh(
            final float originX,
            final float originZ,
            final float cellSizeM,
            final int cols,
            final int rows,
            final float[] heightsM,
            final byte[] observedMask,
            final byte[] confidenceMask,
            final double planeA,
            final double planeB,
            final double planeD,
            final float groundSlopeDeg,
            final float volumeM3,
            final float maxHeightM
        ) {
            this(
                originX,
                originZ,
                cellSizeM,
                cols,
                rows,
                heightsM,
                observedMask,
                confidenceMask,
                planeA,
                planeB,
                planeD,
                groundSlopeDeg,
                volumeM3,
                maxHeightM,
                null
            );
        }

        public LocalPreviewMesh(
            final float originX,
            final float originZ,
            final float cellSizeM,
            final int cols,
            final int rows,
            final float[] heightsM,
            final byte[] observedMask,
            final byte[] confidenceMask,
            final double planeA,
            final double planeB,
            final double planeD,
            final float groundSlopeDeg,
            final float volumeM3,
            final float maxHeightM,
            final String rgbB64
        ) {
            this.rgbB64 = rgbB64;
            this.format = rgbB64 != null ? "dem_grid_v2" : "dem_grid_v1";
            this.originX = originX;
            this.originZ = originZ;
            this.cellSizeM = cellSizeM;
            this.cols = cols;
            this.rows = rows;
            this.heightsM = heightsM;
            this.observedMask = observedMask;
            this.confidenceMask = confidenceMask;
            this.planeA = planeA;
            this.planeB = planeB;
            this.planeD = planeD;
            this.groundSlopeDeg = groundSlopeDeg;
            this.volumeM3 = volumeM3;
            this.maxHeightM = maxHeightM;
        }

        public LocalPreviewMesh withRgbB64(final String newRgbB64) {
            return new LocalPreviewMesh(
                originX,
                originZ,
                cellSizeM,
                cols,
                rows,
                heightsM,
                observedMask,
                confidenceMask,
                planeA,
                planeB,
                planeD,
                groundSlopeDeg,
                volumeM3,
                maxHeightM,
                newRgbB64
            );
        }
    }

    public static final class LiveOverlaySnapshot {
        public final float[] steepPointVerts;
        public final float[] gapLineVerts;
        public final float[] contourLineVerts;
        public final float[] toeAnchoredLineVerts;
        public final float[] toeOpenLineVerts;
        public final float[] crownSamplePoints;
        public final float[] toeSamplePoints;
        public final float centerX;
        public final float centerY;
        public final float centerZ;
        public final float estDiameterM;
        public final float estHeightM;
        public final float estVolumeM3;

        public LiveOverlaySnapshot(
            final float[] steepPointVerts,
            final float[] gapLineVerts,
            final float[] contourLineVerts,
            final float[] toeAnchoredLineVerts,
            final float[] toeOpenLineVerts,
            final float[] crownSamplePoints,
            final float[] toeSamplePoints,
            final float centerX,
            final float centerY,
            final float centerZ,
            final float estDiameterM,
            final float estHeightM,
            final float estVolumeM3
        ) {
            this.steepPointVerts = steepPointVerts;
            this.gapLineVerts = gapLineVerts;
            this.contourLineVerts = contourLineVerts;
            this.toeAnchoredLineVerts = toeAnchoredLineVerts;
            this.toeOpenLineVerts = toeOpenLineVerts;
            this.crownSamplePoints = crownSamplePoints;
            this.toeSamplePoints = toeSamplePoints;
            this.centerX = centerX;
            this.centerY = centerY;
            this.centerZ = centerZ;
            this.estDiameterM = estDiameterM;
            this.estHeightM = estHeightM;
            this.estVolumeM3 = estVolumeM3;
        }
    }

    public static final class MetrologyResult {
        public final double volumeM3;
        public final double footprintAreaM2;
        public final double dimA;
        public final double dimB;
        public final double dimH;
        public final double groundSlopeDeg;
        public final double slopeAngleAvgDeg;
        public final String slopeProfile;
        public final double sigmaGroundM;
        public final double toeScore;
        public final double occludedVolumePct;
        public final double loopDriftPct;
        public final double planeMismatchDeg;
        public final double uncertaintyPct;
        public final int zeroCellsInside;
        public final int observedCells;
        public final int totalFootprintCells;
        public final int densePointsCount;
        public final boolean loopClosed;
        public final String metrologyGrade;
        public final String wallConfinement;
        public final float anchorX;
        public final float anchorY;
        public final float anchorZ;
        public final float roiRadiusM;
        public final double planeA;
        public final double planeB;
        public final double planeD;
        public final LocalPreviewMesh previewMesh;
        public final List<float[]> stratifiedPointsM;
        public final List<float[]> filteredGroundM;
        public final LiveOverlaySnapshot liveOverlay;
        public final List<float[]> preSegmentationPointsM;

        public MetrologyResult(
            final double volumeM3,
            final double footprintAreaM2,
            final double dimA,
            final double dimB,
            final double dimH,
            final double groundSlopeDeg,
            final double slopeAngleAvgDeg,
            final String slopeProfile,
            final double sigmaGroundM,
            final double toeScore,
            final double occludedVolumePct,
            final double loopDriftPct,
            final double planeMismatchDeg,
            final double uncertaintyPct,
            final int zeroCellsInside,
            final int observedCells,
            final int totalFootprintCells,
            final int densePointsCount,
            final boolean loopClosed,
            final String metrologyGrade,
            final String wallConfinement,
            final float anchorX,
            final float anchorY,
            final float anchorZ,
            final float roiRadiusM,
            final double planeA,
            final double planeB,
            final double planeD,
            final LocalPreviewMesh previewMesh,
            final List<float[]> stratifiedPointsM,
            final List<float[]> filteredGroundM,
            final LiveOverlaySnapshot liveOverlay
        ) {
            this(
                volumeM3,
                footprintAreaM2,
                dimA,
                dimB,
                dimH,
                groundSlopeDeg,
                slopeAngleAvgDeg,
                slopeProfile,
                sigmaGroundM,
                toeScore,
                occludedVolumePct,
                loopDriftPct,
                planeMismatchDeg,
                uncertaintyPct,
                zeroCellsInside,
                observedCells,
                totalFootprintCells,
                densePointsCount,
                loopClosed,
                metrologyGrade,
                wallConfinement,
                anchorX,
                anchorY,
                anchorZ,
                roiRadiusM,
                planeA,
                planeB,
                planeD,
                previewMesh,
                stratifiedPointsM,
                filteredGroundM,
                liveOverlay,
                Collections.emptyList()
            );
        }

        public MetrologyResult(
            final double volumeM3,
            final double footprintAreaM2,
            final double dimA,
            final double dimB,
            final double dimH,
            final double groundSlopeDeg,
            final double slopeAngleAvgDeg,
            final String slopeProfile,
            final double sigmaGroundM,
            final double toeScore,
            final double occludedVolumePct,
            final double loopDriftPct,
            final double planeMismatchDeg,
            final double uncertaintyPct,
            final int zeroCellsInside,
            final int observedCells,
            final int totalFootprintCells,
            final int densePointsCount,
            final boolean loopClosed,
            final String metrologyGrade,
            final String wallConfinement,
            final float anchorX,
            final float anchorY,
            final float anchorZ,
            final float roiRadiusM,
            final double planeA,
            final double planeB,
            final double planeD,
            final LocalPreviewMesh previewMesh,
            final List<float[]> stratifiedPointsM,
            final List<float[]> filteredGroundM,
            final LiveOverlaySnapshot liveOverlay,
            final List<float[]> preSegmentationPointsM
        ) {
            this.volumeM3 = volumeM3;
            this.footprintAreaM2 = footprintAreaM2;
            this.dimA = dimA;
            this.dimB = dimB;
            this.dimH = dimH;
            this.groundSlopeDeg = groundSlopeDeg;
            this.slopeAngleAvgDeg = slopeAngleAvgDeg;
            this.slopeProfile = slopeProfile != null ? slopeProfile : classifySlopeProfile(slopeAngleAvgDeg);
            this.sigmaGroundM = sigmaGroundM;
            this.toeScore = toeScore;
            this.occludedVolumePct = occludedVolumePct;
            this.loopDriftPct = loopDriftPct;
            this.planeMismatchDeg = planeMismatchDeg;
            this.uncertaintyPct = uncertaintyPct;
            this.zeroCellsInside = zeroCellsInside;
            this.observedCells = observedCells;
            this.totalFootprintCells = totalFootprintCells;
            this.densePointsCount = densePointsCount;
            this.loopClosed = loopClosed;
            this.metrologyGrade = metrologyGrade;
            this.wallConfinement = wallConfinement;
            this.anchorX = anchorX;
            this.anchorY = anchorY;
            this.anchorZ = anchorZ;
            this.roiRadiusM = roiRadiusM;
            this.planeA = planeA;
            this.planeB = planeB;
            this.planeD = planeD;
            this.previewMesh = previewMesh;
            this.stratifiedPointsM = stratifiedPointsM;
            this.filteredGroundM = filteredGroundM;
            this.liveOverlay = liveOverlay;
            this.preSegmentationPointsM = preSegmentationPointsM != null ? preSegmentationPointsM : Collections.emptyList();
        }
    }

    public static String classifySlopeProfile(final double slopeAngleAvgDeg) {
        if (slopeAngleAvgDeg > 65.0) {
            return SLOPE_PROFILE_VERTICAL_STRUCTURE;
        }
        if (slopeAngleAvgDeg > 38.0) {
            return SLOPE_PROFILE_STEEP_ALERT;
        }
        return SLOPE_PROFILE_NATURAL_REPOSE;
    }

    /**
     * Estimates the horizontal stockpile center (cx, cz) by least-squares intersection of camera -Z optical rays.
     * Robust both for full 360-degree walk-rings and partial 150-240 degree arcs against walls/bunkers.
     */
    public static float[] estimateAutoCenterXZ(
        final List<WalkPose> walkPoses,
        final List<float[]> points3D
    ) {
        if (walkPoses != null && !walkPoses.isEmpty()) {
            double h00 = 0.0;
            double h01 = 0.0;
            double h11 = 0.0;
            double b0 = 0.0;
            double b1 = 0.0;
            int validRays = 0;

            double sumPx = 0.0;
            double sumPz = 0.0;
            double sumFwdX = 0.0;
            double sumFwdZ = 0.0;
            for (WalkPose wp : walkPoses) {
                sumPx += wp.x;
                sumPz += wp.z;
                final double lenXZ = Math.hypot(wp.fwdX, wp.fwdZ);
                if (lenXZ < 0.15) {
                    continue;
                }
                final double dx = wp.fwdX / lenXZ;
                final double dz = wp.fwdZ / lenXZ;
                sumFwdX += dx;
                sumFwdZ += dz;
                final double nx = -dz;
                final double nz = dx;
                final double rhs = nx * wp.x + nz * wp.z;
                h00 += nx * nx;
                h01 += nx * nz;
                h11 += nz * nz;
                b0 += nx * rhs;
                b1 += nz * rhs;
                validRays++;
            }

            final double meanPx = sumPx / walkPoses.size();
            final double meanPz = sumPz / walkPoses.size();

            if (walkPoses.size() >= 3 && validRays >= 3) {
                final double det = h00 * h11 - h01 * h01;
                if (Math.abs(det) > 1e-5) {
                    final double cx = (h11 * b0 - h01 * b1) / det;
                    final double cz = (-h01 * b0 + h00 * b1) / det;

                    // Verify majority of rays point forward toward (cx, cz) and distance is sane (< 25m)
                    int forwardOk = 0;
                    double meanDist = 0.0;
                    for (WalkPose wp : walkPoses) {
                        final double vx = cx - wp.x;
                        final double vz = cz - wp.z;
                        final double d = Math.hypot(vx, vz);
                        meanDist += d;
                        if (vx * wp.fwdX + vz * wp.fwdZ > 0.0) {
                            forwardOk++;
                        }
                    }
                    meanDist /= walkPoses.size();
                    if (forwardOk >= (walkPoses.size() * 6) / 10 && meanDist >= 0.4 && meanDist <= 25.0) {
                        return new float[] { (float) cx, (float) cz };
                    }
                }
            }

            // Fallback when < 3 poses or ray intersection does not converge:
            // project +3.0 m forward along mean horizontal optical direction (never {0,0} or {meanPx,meanPz}).
            final double meanFwdLen = Math.hypot(sumFwdX, sumFwdZ);
            if (meanFwdLen > 1e-4) {
                final double dirX = sumFwdX / meanFwdLen;
                final double dirZ = sumFwdZ / meanFwdLen;
                return new float[] {
                    (float) (meanPx + dirX * DEFAULT_FORWARD_PROJECTION_M),
                    (float) (meanPz + dirZ * DEFAULT_FORWARD_PROJECTION_M)
                };
            }
            if (points3D != null && !points3D.isEmpty()) {
                return computeMedianPointsXZ(points3D);
            }
            return new float[] { (float) meanPx, (float) (meanPz - DEFAULT_FORWARD_PROJECTION_M) };
        }

        if (points3D != null && !points3D.isEmpty()) {
            return computeMedianPointsXZ(points3D);
        }
        return new float[] { 0.0f, -DEFAULT_FORWARD_PROJECTION_M };
    }

    private static float[] computeMedianPointsXZ(final List<float[]> points3D) {
        final float[] xs = new float[points3D.size()];
        final float[] zs = new float[points3D.size()];
        int valid = 0;
        for (int i = 0; i < points3D.size(); i++) {
            final float[] p = points3D.get(i);
            if (p == null || p.length < 3 || !Float.isFinite(p[0]) || !Float.isFinite(p[2])) {
                continue;
            }
            xs[valid] = p[0];
            zs[valid] = p[2];
            valid++;
        }
        if (valid == 0) {
            return new float[] { 0.0f, -DEFAULT_FORWARD_PROJECTION_M };
        }
        Arrays.sort(xs, 0, valid);
        Arrays.sort(zs, 0, valid);
        return new float[] { xs[valid / 2], zs[valid / 2] };
    }

    /**
     * Builds the 24-sector Walk-Ring physical perimeter fence (0.95 * R_walk[sector]).
     * Returns float[SECTOR_COUNT] with 0.95f * R_walk[s] in walked sectors and 0f in empty sectors;
     * when angular coverage >= 270 deg (>= 18/24 sectors) and walkPoses.size() >= 6, empty sectors
     * are angularly interpolated between adjacent covered sectors. Returns all 0f when < 6 poses.
     */
    public static float[] buildWalkRingSectorFence(
        final List<WalkPose> walkPoses,
        final float centerX,
        final float centerZ
    ) {
        final float[] fence = new float[SECTOR_COUNT];
        if (
            walkPoses == null ||
            walkPoses.size() < 6 ||
            !Float.isFinite(centerX) ||
            !Float.isFinite(centerZ)
        ) {
            return fence;
        }

        @SuppressWarnings("unchecked")
        final ArrayList<Float>[] sectorRadii = new ArrayList[SECTOR_COUNT];
        for (int i = 0; i < walkPoses.size(); i++) {
            final WalkPose wp = walkPoses.get(i);
            if (wp == null || !Float.isFinite(wp.x) || !Float.isFinite(wp.z)) {
                continue;
            }
            final double dx = wp.x - centerX;
            final double dz = wp.z - centerZ;
            final float r = (float) Math.hypot(dx, dz);
            if (!Float.isFinite(r) || r <= 1e-4f) {
                continue;
            }
            final int s = sectorOf(dx, dz);
            if (sectorRadii[s] == null) {
                sectorRadii[s] = new ArrayList<>(4);
            }
            sectorRadii[s].add(r);
        }

        int covered = 0;
        for (int s = 0; s < SECTOR_COUNT; s++) {
            final ArrayList<Float> list = sectorRadii[s];
            if (list == null || list.isEmpty()) {
                continue;
            }
            final float[] arr = new float[list.size()];
            for (int k = 0; k < arr.length; k++) {
                arr[k] = list.get(k);
            }
            Arrays.sort(arr);
            final float medR = (arr.length % 2 == 0)
                ? 0.5f * (arr[arr.length / 2 - 1] + arr[arr.length / 2])
                : arr[arr.length / 2];
            fence[s] = 0.95f * medR;
            covered++;
        }

        final double coverageDeg = (covered / (double) SECTOR_COUNT) * 360.0;
        if (coverageDeg >= 270.0 && covered < SECTOR_COUNT) {
            final float[] raw = Arrays.copyOf(fence, SECTOR_COUNT);
            for (int s = 0; s < SECTOR_COUNT; s++) {
                if (raw[s] > 0.0f) {
                    continue;
                }
                int distPrev = 1;
                int prevS = (s - 1 + SECTOR_COUNT) % SECTOR_COUNT;
                while (distPrev < SECTOR_COUNT && raw[prevS] <= 0.0f) {
                    prevS = (prevS - 1 + SECTOR_COUNT) % SECTOR_COUNT;
                    distPrev++;
                }
                int distNext = 1;
                int nextS = (s + 1) % SECTOR_COUNT;
                while (distNext < SECTOR_COUNT && raw[nextS] <= 0.0f) {
                    nextS = (nextS + 1) % SECTOR_COUNT;
                    distNext++;
                }
                if (raw[prevS] > 0.0f && raw[nextS] > 0.0f) {
                    final float t = distPrev / (float) (distPrev + distNext);
                    fence[s] = raw[prevS] + (raw[nextS] - raw[prevS]) * t;
                }
            }
        }
        return fence;
    }

    /**
     * Legacy 5-arg entry point delegating to Target-Locked solve with targetAnchorXZ = null.
     */
    public static MetrologyResult solve(
        final List<float[]> rawPoints3D,
        final List<WalkPose> walkPoses,
        final List<float[]> rawGroundSamples,
        final boolean hasScaleAnchor,
        final double explicitLoopDriftPct
    ) {
        return solve(rawPoints3D, walkPoses, rawGroundSamples, hasScaleAnchor, explicitLoopDriftPct, null);
    }

    /**
     * Full in-situ pure-3D stockpile topography solver (Target-Locked v3.1):
     * - Unbiased p50 + Huber IRLS ground plane with empirical sigmaGround
     * - Strict Walk-Ring 24-sector polygon fence (0.95 * R_walk[s]) + DEM heightfield over ground plane
     * - Dual-hysteresis toe segmentation + Target-Anchored 8-connected clustering + 3D Marker-Controlled Priority-Flood Watershed
     * - Bounded geodesic toe expansion + interior-only crater-free hole filling
     * - Strict object-flank slope angle via 16-sector radial Theil-Sen + gravity-corrected DEM gradient
     */
    public static MetrologyResult solve(
        final List<float[]> rawPoints3D,
        final List<WalkPose> walkPoses,
        final List<float[]> rawGroundSamples,
        final boolean hasScaleAnchor,
        final double explicitLoopDriftPct,
        final float[] targetAnchorXZ
    ) {
        final List<float[]> points = rawPoints3D != null ? rawPoints3D : new ArrayList<>();
        final List<WalkPose> poses = walkPoses != null ? walkPoses : new ArrayList<>();
        final List<float[]> groundInput = rawGroundSamples != null ? rawGroundSamples : new ArrayList<>();

        if (points.size() < 12) {
            return buildRejectedResult(points, groundInput, poses, explicitLoopDriftPct);
        }

        final float[] walkCenterXZ = estimateAutoCenterXZ(poses, points);
        final boolean hasExplicitTargetAnchor =
            targetAnchorXZ != null &&
            targetAnchorXZ.length >= 2 &&
            Float.isFinite(targetAnchorXZ[0]) &&
            Float.isFinite(targetAnchorXZ[1]);
        final float[] effectiveAnchorXZ = hasExplicitTargetAnchor
            ? new float[] { targetAnchorXZ[0], targetAnchorXZ[1] }
            : walkCenterXZ;
        final float cx = walkCenterXZ[0];
        final float cz = walkCenterXZ[1];

        // 1. Analyze Walk-Ring geometry (median cam Y, perimeter, arc span, radius envelope)
        final float medianCamY = computeMedianCamY(poses);
        final float walkMedianRadius = computeWalkRingMedianRadius(poses, cx, cz);
        final double arcSpanDeg = computeWalkArcSpanDeg(poses, cx, cz);
        final boolean isClosedWalkRing = poses.size() >= 12 && arcSpanDeg >= 270.0;
        final boolean targetAnchorOffCenter =
            hasExplicitTargetAnchor &&
            walkMedianRadius > 0.40f &&
            Math.hypot(targetAnchorXZ[0] - cx, targetAnchorXZ[1] - cz) > 0.35 * walkMedianRadius;
        final boolean loopClosed = computeLoopClosed(poses, cx, cz, arcSpanDeg);
        final double loopDriftPct = explicitLoopDriftPct >= 0.0
            ? explicitLoopDriftPct
            : estimateWalkLoopDriftPct(poses, loopClosed);

        // 2. Filter ground samples strictly below local camera corridor (y <= nearestCamY - 0.55f)
        final List<float[]> filteredGround = new ArrayList<>();
        for (float[] g : groundInput) {
            if (g == null || g.length < 3) {
                continue;
            }
            if (!Float.isFinite(g[0]) || !Float.isFinite(g[1]) || !Float.isFinite(g[2])) {
                continue;
            }
            final float localMaxGroundY;
            if (!poses.isEmpty()) {
                float nearestCamY = medianCamY;
                float bestDistSq = Float.MAX_VALUE;
                for (WalkPose wp : poses) {
                    final float ddx = g[0] - wp.x;
                    final float ddz = g[2] - wp.z;
                    final float dSq = ddx * ddx + ddz * ddz;
                    if (dSq < bestDistSq) {
                        bestDistSq = dSq;
                        nearestCamY = wp.y;
                    }
                }
                localMaxGroundY = nearestCamY - LOCAL_GROUND_CLEARANCE_M;
            } else {
                localMaxGroundY = Float.MAX_VALUE;
            }
            if (g[1] <= localMaxGroundY) {
                filteredGround.add(new float[] { g[0], g[1], g[2] });
            }
        }

        // Filter groundSamplesM to perimeter ring (r >= 0.78 * R_walk) when R_walk >= 2.0 m and coverage is sufficient
        List<float[]> planeGroundSamples = filteredGround;
        if (walkMedianRadius >= 2.0f && !poses.isEmpty() && filteredGround.size() >= 16) {
            final List<float[]> perimGround = new ArrayList<>(filteredGround.size());
            final boolean[] perimSectorVisited = new boolean[SECTOR_COUNT];
            int perimSectors = 0;
            final float minPerimR = 0.78f * walkMedianRadius;
            for (float[] g : filteredGround) {
                final double dx = g[0] - cx;
                final double dz = g[2] - cz;
                if (Math.hypot(dx, dz) >= minPerimR) {
                    perimGround.add(g);
                    final int s = sectorOf(dx, dz);
                    if (!perimSectorVisited[s]) {
                        perimSectorVisited[s] = true;
                        perimSectors++;
                    }
                }
            }
            final int minPerimSectors = isClosedWalkRing ? 10 : 6;
            if (perimGround.size() >= 16 && perimSectors >= minPerimSectors) {
                planeGroundSamples = perimGround;
            }
        }

        // 3. Strict physical Walk-Ring 24-sector polygon fence (0.95 * R_walk[s])
        //    Eliminates legacy 1.15*R and p98Radius*1.05 expansions that absorbed patio/neighbor objects.
        final float[] sectorFence = buildWalkRingSectorFence(poses, cx, cz);
        final boolean hasWalkFence = poses.size() >= 6;
        final boolean isClosedWalkFence = hasWalkFence && arcSpanDeg >= 270.0;
        final float partialSectorFallbackR = hasWalkFence
            ? Math.max(0.50f, walkMedianRadius * 0.95f)
            : (poses.size() >= 1 && walkMedianRadius > 0.40f
                ? Math.max(0.80f, walkMedianRadius * 0.95f)
                : 25.0f);

        final List<float[]> allFinitePoints = new ArrayList<>(points.size());
        final List<float[]> inEnvelopePoints = new ArrayList<>(points.size());
        for (float[] p : points) {
            if (p == null || p.length < 3) {
                continue;
            }
            if (!Float.isFinite(p[0]) || !Float.isFinite(p[1]) || !Float.isFinite(p[2])) {
                continue;
            }
            allFinitePoints.add(p);
            if (isPointInsideWalkFence(
                p[0], p[2], cx, cz,
                effectiveAnchorXZ[0], effectiveAnchorXZ[1],
                sectorFence, hasWalkFence, isClosedWalkFence,
                partialSectorFallbackR, 0.0f
            )) {
                inEnvelopePoints.add(p);
            }
        }
        if (inEnvelopePoints.size() < 12) {
            return buildRejectedResult(inEnvelopePoints, filteredGround, poses, loopDriftPct);
        }

        // 4. Gravity-Regularized Unbiased Ground Plane Solver (p50 + Huber IRLS + sigmaGround)
        final double[] walkPlane = fitWalkRingGroundPlane(poses);
        final double walkRingSlopeDeg = walkPlane != null ? walkPlane[3] : 0.0;
        final double[] groundPlaneOut = fitGravityRegularizedGroundPlane(
            inEnvelopePoints,
            planeGroundSamples,
            walkPlane,
            cx,
            cz,
            walkRingSlopeDeg
        );
        final double planeA = groundPlaneOut[0];
        final double planeB = groundPlaneOut[1];
        final double planeD = groundPlaneOut[2];
        final double groundRmsM = groundPlaneOut[3];
        final double sigmaGround = clampDouble(groundPlaneOut[4], MIN_SIGMA_GROUND_M, MAX_SIGMA_GROUND_M);
        final double groundSlopeDeg = Math.toDegrees(Math.atan(Math.hypot(planeA, planeB)));
        final double planeMismatchDeg = Math.abs(groundSlopeDeg - walkRingSlopeDeg);

        // Prune positive outliers (> +0.15 m above RANSAC/Huber plane) from exported groundSamplesM
        final double invPlaneNorm = 1.0 / Math.sqrt(1.0 + planeA * planeA + planeB * planeB);
        final List<float[]> cleanGround = new ArrayList<>(planeGroundSamples.size());
        for (float[] g : planeGroundSamples) {
            final double signedErr = (g[1] - (planeA * g[0] + planeB * g[2] + planeD)) * invPlaneNorm;
            if (signedErr <= 0.15) {
                cleanGround.add(g);
            }
        }
        final List<float[]> exportedGround = cleanGround.size() >= 3 ? cleanGround : planeGroundSamples;

        // 5. Detect wall confinement (SINGLE_WALL / BUNKER_3_WALLS) for partial arcs
        final String wallConfinement = detectWallConfinement(
            inEnvelopePoints,
            arcSpanDeg,
            planeA,
            planeB,
            planeD
        );

        // 6. Estimate peak height & dual-hysteresis thresholds BEFORE building DEM so small targets get crisp resolution
        final float[] posHeightsTmp = new float[inEnvelopePoints.size()];
        int posCount = 0;
        for (float[] p : inEnvelopePoints) {
            final float h = (float) (p[1] - (planeA * p[0] + planeB * p[2] + planeD));
            if (h > 0.0f) {
                posHeightsTmp[posCount++] = h;
            }
        }
        if (posCount < 8) {
            return buildRejectedResult(inEnvelopePoints, exportedGround, poses, loopDriftPct);
        }
        Arrays.sort(posHeightsTmp, 0, posCount);
        final float hPeakGlobal = posHeightsTmp[Math.min(posCount - 1, (int) Math.floor(posCount * 0.995))];

        // On closed Walk-Ring (>= 12 poses, >= 270 deg), refine primary anchor to mass centroid inside 0.95*R_walk[sector].
        // Off-center targetAnchorXZ (> 0.35 * R_walk) is NEVER allowed to override hPeakGlobal or split a single cone.
        float[] refinedWalkCenterXZ = walkCenterXZ;
        if (isClosedWalkRing) {
            final double minMassH = Math.max(0.10, Math.max(3.0 * sigmaGround, 0.10 * hPeakGlobal));
            double sumW = 0.0;
            double sumWX = 0.0;
            double sumWZ = 0.0;
            for (float[] p : inEnvelopePoints) {
                final double h = p[1] - (planeA * p[0] + planeB * p[2] + planeD);
                if (h >= minMassH) {
                    sumW += h;
                    sumWX += h * p[0];
                    sumWZ += h * p[2];
                }
            }
            if (sumW > 1e-4) {
                refinedWalkCenterXZ = new float[] { (float) (sumWX / sumW), (float) (sumWZ / sumW) };
            }
        }

        final float[] segAnchorXZ;
        final boolean segUseExplicitTarget;
        if (isClosedWalkRing) {
            if (targetAnchorOffCenter || !hasExplicitTargetAnchor) {
                segAnchorXZ = refinedWalkCenterXZ;
                segUseExplicitTarget = false;
            } else {
                segAnchorXZ = new float[] { targetAnchorXZ[0], targetAnchorXZ[1] };
                segUseExplicitTarget = true;
            }
        } else {
            segAnchorXZ = effectiveAnchorXZ;
            segUseExplicitTarget = hasExplicitTargetAnchor;
        }

        float hPeakForThresholds = hPeakGlobal;
        if (segUseExplicitTarget && !isClosedWalkRing && !targetAnchorOffCenter) {
            final float[] localHeightsTmp = new float[inEnvelopePoints.size()];
            int localPosCount = 0;
            final float localProbeRadiusM = 1.50f;
            for (float[] p : inEnvelopePoints) {
                final float h = (float) (p[1] - (planeA * p[0] + planeB * p[2] + planeD));
                if (h > 0.0f && Math.hypot(p[0] - segAnchorXZ[0], p[2] - segAnchorXZ[1]) <= localProbeRadiusM) {
                    localHeightsTmp[localPosCount++] = h;
                }
            }
            if (localPosCount >= 6) {
                Arrays.sort(localHeightsTmp, 0, localPosCount);
                final float hPeakLocal = localHeightsTmp[Math.min(localPosCount - 1, (int) Math.floor(localPosCount * 0.995))];
                if (hPeakLocal >= 0.08f) {
                    hPeakForThresholds = hPeakLocal;
                }
            }
        }
        if (hPeakForThresholds < 0.05f) {
            return buildRejectedResult(inEnvelopePoints, exportedGround, poses, loopDriftPct);
        }

        final float hSeed = (float) Math.max(0.08, Math.max(3.5 * sigmaGround, 0.15 * hPeakForThresholds));
        final float hToe = (float) Math.max(0.03, Math.max(2.0 * sigmaGround, 0.04 * hPeakForThresholds));

        float minX = Float.MAX_VALUE;
        float maxX = -Float.MAX_VALUE;
        float minZ = Float.MAX_VALUE;
        float maxZ = -Float.MAX_VALUE;
        final List<float[]> aboveToePts = new ArrayList<>();
        for (float[] p : inEnvelopePoints) {
            final double gy = planeA * p[0] + planeB * p[2] + planeD;
            final double h = p[1] - gy;
            if (h >= hToe) {
                if (p[0] < minX) minX = p[0];
                if (p[0] > maxX) maxX = p[0];
                if (p[2] < minZ) minZ = p[2];
                if (p[2] > maxZ) maxZ = p[2];
                aboveToePts.add(p);
            }
        }
        final int aboveToeCount = aboveToePts.size();
        if (aboveToeCount < 6 || maxX <= minX || maxZ <= minZ) {
            return buildRejectedResult(inEnvelopePoints, filteredGround, poses, loopDriftPct);
        }

        final float spanX = maxX - minX;
        final float spanZ = maxZ - minZ;
        final float maxSpan = Math.max(spanX, spanZ);
        final float densityCellSize = (float) Math.sqrt((spanX * spanZ) / Math.max(36.0, aboveToeCount * 0.9));
        final float baseCell = Math.max(maxSpan / 64.0f, densityCellSize * 1.15f);
        final float cellSizeM = Math.round(
            Math.max(clamp(baseCell, MIN_CELL_SIZE_M, MAX_CELL_SIZE_M), maxSpan / 122.0f) * 10000.0f
        ) / 10000.0f;

        // Center DEM grid symmetrically on [minX, maxX] x [minZ, maxZ] with odd-centered 2.5-cell exterior padding
        final int cols = Math.min(MAX_DEM_DIM, Math.max(9, (int) Math.ceil(spanX / cellSizeM) + 5));
        final int rows = Math.min(MAX_DEM_DIM, Math.max(9, (int) Math.ceil(spanZ / cellSizeM) + 5));
        final float midX = 0.5f * (minX + maxX);
        final float midZ = 0.5f * (minZ + maxZ);
        final float originX = midX - 0.5f * cols * cellSizeM;
        final float originZ = midZ - 0.5f * rows * cellSizeM;
        final int cellCount = cols * rows;

        // Bucket heights per cell to compute robust p50 median + obs count
        @SuppressWarnings("unchecked")
        final ArrayList<Float>[] buckets = new ArrayList[cellCount];
        final int[] obsCount = new int[cellCount];
        for (float[] p : inEnvelopePoints) {
            final double gy = planeA * p[0] + planeB * p[2] + planeD;
            final float h = (float) (p[1] - gy);
            if (h < -0.10f) {
                continue;
            }
            final int col = (int) Math.floor((p[0] - originX) / cellSizeM);
            final int row = (int) Math.floor((p[2] - originZ) / cellSizeM);
            if (col < 0 || col >= cols || row < 0 || row >= rows) {
                continue;
            }
            final int idx = row * cols + col;
            if (buckets[idx] == null) {
                buckets[idx] = new ArrayList<>(4);
            }
            buckets[idx].add(Math.max(0.0f, h));
            obsCount[idx] += (p.length >= 4 && p[3] >= 1.0f) ? Math.round(p[3]) : 1;
        }

        final float[] rawHeights = new float[cellCount];
        final byte[] rawObserved = new byte[cellCount];
        final boolean[] inAllowedRegion = new boolean[cellCount];

        for (int r = 0; r < rows; r++) {
            final float wz = originZ + (r + 0.5f) * cellSizeM;
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                final float wx = originX + (c + 0.5f) * cellSizeM;
                inAllowedRegion[idx] = isPointInsideWalkFence(
                    wx, wz, cx, cz,
                    effectiveAnchorXZ[0], effectiveAnchorXZ[1],
                    sectorFence, hasWalkFence, isClosedWalkFence,
                    partialSectorFallbackR, 0.5f * cellSizeM
                );
                final ArrayList<Float> list = buckets[idx];
                if (list != null && !list.isEmpty()) {
                    final float[] arr = new float[list.size()];
                    for (int k = 0; k < list.size(); k++) {
                        arr[k] = list.get(k);
                    }
                    Arrays.sort(arr);
                    final float cellP50 = computeRobustCellP50(arr);
                    if (cellP50 > 0.0f) {
                        rawHeights[idx] = cellP50;
                        rawObserved[idx] = 1;
                    }
                }
            }
        }

        // 7. Dual-Hysteresis + Target-Anchored 8-Connected Clustering + 3D Marker-Controlled Watershed + Bounded Toe Expansion
        final byte[] objectMask = segmentTargetObjectMask(
            rawHeights,
            rawObserved,
            inAllowedRegion,
            originX,
            originZ,
            cellSizeM,
            cols,
            rows,
            hSeed,
            hToe,
            (float) sigmaGround,
            true,
            segAnchorXZ[0],
            segAnchorXZ[1],
            segUseExplicitTarget
        );

        // Restrict observedMask strictly to objectMask cells above hToe, then fill ONLY enclosed interior holes
        final byte[] observedMask = new byte[cellCount];
        int observedCells = 0;
        for (int i = 0; i < cellCount; i++) {
            if (objectMask[i] != 0 && rawObserved[i] != 0 && rawHeights[i] >= hToe) {
                observedMask[i] = 1;
                observedCells++;
            } else if (objectMask[i] == 0) {
                rawHeights[i] = 0.0f;
            }
        }
        if (observedCells == 0) {
            return buildRejectedResult(inEnvelopePoints, exportedGround, poses, loopDriftPct);
        }

        // Close narrow 1-cell talud ring gaps before enclosed-interior flood-fill when Walk-Ring is closed
        final byte[] bridgedObjectMask = isClosedWalkRing
            ? bridgeSmallRingGaps(objectMask, inAllowedRegion, cols, rows)
            : objectMask;

        // Interior-only hole filling via exterior flood-fill (eliminates global H/V scanline bridges)
        final byte[] footprintMask = fillEnclosedInteriorHolesOnly(bridgedObjectMask, cols, rows);

        // 8. Crater-Free Multiscale / Harmonic IDW + Radial Summit interpolation (guarantees zeroCellsInside == 0)
        final float[] heights = Arrays.copyOf(rawHeights, cellCount);
        for (int i = 0; i < cellCount; i++) {
            if (footprintMask[i] == 0) {
                heights[i] = 0.0f;
            }
        }
        despikeSpatial3x3(heights, observedMask, footprintMask, cols, rows, cellSizeM);
        fillInteriorHolesCraterFree(heights, observedMask, footprintMask, cols, rows);

        // Verify zeroCellsInside and compute volume, occludedVolumePct, and p99 height
        final float cellArea = cellSizeM * cellSizeM;
        double totalVol = 0.0;
        double occludedVol = 0.0;
        int totalFootprintCells = 0;
        int zeroCellsInside = 0;
        final float[] fpHeights = new float[cellCount];
        int fpCount = 0;
        double objCenterSumX = 0.0;
        double objCenterSumZ = 0.0;

        for (int r = 0; r < rows; r++) {
            final float wz = originZ + (r + 0.5f) * cellSizeM;
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                if (footprintMask[idx] == 0) {
                    continue;
                }
                totalFootprintCells++;
                final float wx = originX + (c + 0.5f) * cellSizeM;
                objCenterSumX += wx;
                objCenterSumZ += wz;
                final float h = heights[idx];
                if (h <= 1e-4f) {
                    zeroCellsInside++;
                } else {
                    totalVol += h * cellArea;
                    if (observedMask[idx] == 0) {
                        occludedVol += h * cellArea;
                    }
                    fpHeights[fpCount++] = h;
                }
            }
        }

        if (fpCount == 0 || totalVol <= 1e-4) {
            return buildRejectedResult(inEnvelopePoints, exportedGround, poses, loopDriftPct);
        }

        final float objCx = (float) (objCenterSumX / totalFootprintCells);
        final float objCz = (float) (objCenterSumZ / totalFootprintCells);
        Arrays.sort(fpHeights, 0, fpCount);
        final boolean isPlateauOrSteepBody;
        final double dimH;
        if (fpCount >= 16) {
            final float p75 = percentileSorted(fpHeights, fpCount, 0.75);
            final float p95 = percentileSorted(fpHeights, fpCount, 0.95);
            final float p99 = percentileSorted(fpHeights, fpCount, 0.99);
            isPlateauOrSteepBody = p95 > 1e-4f && p75 >= 0.80f * p95;
            if (isPlateauOrSteepBody && p99 > 1e-4f && p95 >= 0.86f * p99) {
                // Flat-topped / steep-walled plateau: p96 rejects single-cell edge spikes without losing height
                dimH = percentileSorted(fpHeights, fpCount, 0.96);
            } else {
                // Pointed cone / peaked pile: preserve apex with p99.7 / max
                final int dimHIdx = fpCount >= 20
                    ? Math.max(fpCount - 2, (int) Math.floor(fpCount * 0.997))
                    : (fpCount - 1);
                dimH = fpHeights[Math.min(fpCount - 1, dimHIdx)];
            }
        } else {
            isPlateauOrSteepBody = false;
            dimH = fpHeights[fpCount - 1];
        }
        final double occludedVolumePct = totalVol > 0.0 ? (occludedVol / totalVol) * 100.0 : 0.0;

        // 9. Footprint principal dimensions (a, b) via 2D covariance eigenvalues
        //    (filters low shadow fringes on steep/plateau bodies while preserving full toe span on sloped cones)
        final double[] dimsAB = computeFootprintDimensionsAB(
            footprintMask, heights, (float) dimH, isPlateauOrSteepBody, cols, rows, cellSizeM
        );
        final double dimA = dimsAB[0];
        final double dimB = dimsAB[1];

        // 10. Strict object-flank slope angle relative to +Y gravity (Theil-Sen radial + gravity-corrected DEM up to 89.5 deg)
        final double slopeAngleAvgDeg = computeStrictObjectSlopeAngleDeg(
            heights,
            observedMask,
            footprintMask,
            originX,
            originZ,
            cols,
            rows,
            cellSizeM,
            (float) dimH,
            hToe,
            (float) sigmaGround,
            planeA,
            planeB,
            objCx,
            objCz
        );
        final String slopeProfile = classifySlopeProfile(slopeAngleAvgDeg);

        // 11. Toe coverage score across 24 sectors + honest uncertainty formula
        final boolean[] toeSectorAnchored = computeToeSectorAnchored(
            exportedGround,
            inEnvelopePoints,
            objCx,
            objCz,
            planeA,
            planeB,
            planeD,
            false
        );
        int anchoredSectors = 0;
        for (boolean anchored : toeSectorAnchored) {
            if (anchored) anchoredSectors++;
        }
        final double angularToePct = (anchoredSectors / (double) SECTOR_COUNT) * 100.0;
        final double rmsScore = clamp((float) (1.0 - (groundRmsM / 0.12)), 0.0f, 1.0f) * 25.0;
        final double obsCoverageRatio = totalFootprintCells > 0
            ? (observedCells / (double) totalFootprintCells)
            : 0.0;
        final double toeScore = clamp(
            (float) (angularToePct * 0.60 + rmsScore + Math.min(1.0, obsCoverageRatio) * 15.0),
            0.0f,
            100.0f
        );

        final double rawUncertainty =
            3.5
            + 1.5 * loopDriftPct
            + 0.35 * occludedVolumePct
            + 0.12 * Math.max(0.0, 80.0 - toeScore)
            + 1.2 * Math.max(0.0, planeMismatchDeg)
            + (loopClosed ? 0.0 : 3.5)
            - (hasScaleAnchor ? 1.5 : 0.0);
        final double uncertaintyPct = Math.max(2.5, Math.min(45.0, rawUncertainty));

        final String metrologyGrade;
        if (
            uncertaintyPct > 25.0 ||
            toeScore < 45.0 ||
            loopDriftPct > 5.0 ||
            occludedVolumePct > 40.0 ||
            totalVol <= 0.003
        ) {
            metrologyGrade = "REJECTED";
        } else if (uncertaintyPct > 12.0) {
            metrologyGrade = "LOW_CONFIDENCE_RECAPTURE";
        } else {
            metrologyGrade = "VALID_IN_SITU";
        }

        final float anchorOutX = objCx;
        final float anchorOutZ = objCz;
        final float anchorY = (float) (planeA * anchorOutX + planeB * anchorOutZ + planeD);
        final float effectiveRadiusM = (float) Math.max(0.15, Math.max(dimA, dimB) * 0.65 + 0.15);
        final double footprintAreaM2 = totalFootprintCells * (double) cellArea;

        // 12. Build compact < 60 KB localPreviewMesh (<= 32x32)
        final LocalPreviewMesh previewMesh = buildLocalPreviewMesh(
            originX,
            originZ,
            cellSizeM,
            cols,
            rows,
            heights,
            observedMask,
            footprintMask,
            planeA,
            planeB,
            planeD,
            (float) groundSlopeDeg,
            (float) totalVol,
            (float) dimH
        );

        // 13. Build stratified output cloud (segmented object + perimeter toe-line ground ring for Offline<->Cloud parity)
        final List<float[]> stratifiedPoints = buildStratifiedCloud(
            originX,
            originZ,
            cellSizeM,
            cols,
            rows,
            heights,
            footprintMask,
            planeA,
            planeB,
            planeD,
            inEnvelopePoints,
            exportedGround,
            cx,
            cz,
            segAnchorXZ[0],
            segAnchorXZ[1],
            sectorFence,
            hasWalkFence,
            isClosedWalkFence,
            partialSectorFallbackR
        );

        // 13b. Full pre-segmentation export cloud within 1.05 * R_walk (up to 8,000 pts), strictly deduplicated vs groundSamplesM
        final List<float[]> preSegmentationPointsM = buildPreSegmentationExportCloud(
            allFinitePoints,
            poses,
            exportedGround,
            8000
        );

        // 14. Build pure-3D topographic GLES 2.0 live overlay snapshot (points + wireframe/contours + toe, zero solid fills)
        final LiveOverlaySnapshot overlay = buildLiveOverlaySnapshot(
            originX,
            originZ,
            cellSizeM,
            cols,
            rows,
            heights,
            observedMask,
            footprintMask,
            obsCount,
            planeA,
            planeB,
            planeD,
            toeSectorAnchored,
            objCx,
            anchorY,
            objCz,
            (float) Math.max(dimA, dimB),
            (float) dimH,
            (float) totalVol
        );

        return new MetrologyResult(
            totalVol,
            footprintAreaM2,
            dimA,
            dimB,
            dimH,
            groundSlopeDeg,
            slopeAngleAvgDeg,
            slopeProfile,
            sigmaGround,
            toeScore,
            occludedVolumePct,
            loopDriftPct,
            planeMismatchDeg,
            uncertaintyPct,
            zeroCellsInside,
            observedCells,
            totalFootprintCells,
            inEnvelopePoints.size(),
            loopClosed,
            metrologyGrade,
            wallConfinement,
            anchorOutX,
            anchorY,
            anchorOutZ,
            effectiveRadiusM,
            planeA,
            planeB,
            planeD,
            previewMesh,
            stratifiedPoints,
            exportedGround,
            overlay,
            preSegmentationPointsM
        );
    }

    private static MetrologyResult buildRejectedResult(
        final List<float[]> points,
        final List<float[]> ground,
        final List<WalkPose> poses,
        final double driftPct
    ) {
        final float[] c = estimateAutoCenterXZ(poses, points);
        final LocalPreviewMesh emptyMesh = new LocalPreviewMesh(
            c[0], c[1], 0.25f, 1, 1, new float[] { 0.0f }, new byte[] { 0 }, new byte[] { 0 },
            0.0, 0.0, 0.0, 0.0f, 0.0f, 0.0f
        );
        final List<float[]> preSegFallback = buildPreSegmentationExportCloud(points, poses, ground, 8000);
        return new MetrologyResult(
            0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, SLOPE_PROFILE_NATURAL_REPOSE, MIN_SIGMA_GROUND_M,
            0.0, 100.0, Math.max(0.0, driftPct), 0.0, 45.0, 0, 0, 0, points.size(),
            false, "REJECTED", "NONE",
            c[0], 0.0f, c[1], 1.0f,
            0.0, 0.0, 0.0,
            emptyMesh, points, ground, null, preSegFallback
        );
    }

    /**
     * Fits gravity-regularized ground plane y = a*x + b*z + d using deterministic RANSAC + Huber IRLS
     * + unbiased p50 median offset (eliminating -3*sigma p15 bias), returning { a, b, d, rms, sigmaGround }.
     */
    private static double[] fitGravityRegularizedGroundPlane(
        final List<float[]> points,
        final List<float[]> groundSamples,
        final double[] walkPlane,
        final float cx,
        final float cz,
        final double walkRingSlopeDeg
    ) {
        final List<float[]> candidates = new ArrayList<>(groundSamples);

        // Supplement with outer-band floor points ONLY when explicit ARCore ground samples are sparse
        if (candidates.size() < 16) {
            @SuppressWarnings("unchecked")
            final ArrayList<float[]>[] sectorPts = new ArrayList[SECTOR_COUNT];
            final float[] sectorMaxR = new float[SECTOR_COUNT];
            for (float[] p : points) {
                final double dx = p[0] - cx;
                final double dz = p[2] - cz;
                final float r = (float) Math.hypot(dx, dz);
                final int s = sectorOf(dx, dz);
                if (sectorPts[s] == null) {
                    sectorPts[s] = new ArrayList<>();
                }
                sectorPts[s].add(p);
                if (r > sectorMaxR[s]) {
                    sectorMaxR[s] = r;
                }
            }

            for (int s = 0; s < SECTOR_COUNT; s++) {
                final ArrayList<float[]> list = sectorPts[s];
                if (list == null || list.isEmpty()) {
                    continue;
                }
                final float minOuterR = sectorMaxR[s] * 0.65f;
                final ArrayList<float[]> outer = new ArrayList<>();
                for (float[] p : list) {
                    final float r = (float) Math.hypot(p[0] - cx, p[2] - cz);
                    if (r >= minOuterR) {
                        outer.add(p);
                    }
                }
                if (outer.isEmpty()) {
                    continue;
                }
                outer.sort((p1, p2) -> Float.compare(p1[1], p2[1]));
                final float refBandY = outer.get(Math.min(outer.size() - 1, (int) Math.floor(outer.size() * 0.15)))[1];
                int added = 0;
                for (float[] p : outer) {
                    if (Math.abs(p[1] - refBandY) <= 0.10f) {
                        candidates.add(p);
                        added++;
                        if (added >= 12) {
                            break;
                        }
                    }
                }
            }
        }

        if (candidates.size() < 3) {
            final double fallbackY = !points.isEmpty() ? medianY(points) : 0.0;
            return new double[] { 0.0, 0.0, fallbackY, 0.03, 0.025 };
        }

        // Deterministic RANSAC over candidate triplets
        final int n = candidates.size();
        double bestScore = -Double.MAX_VALUE;
        double bestA = 0.0;
        double bestB = 0.0;
        double bestD = medianY(candidates);
        final double maxSlopeTan = Math.tan(Math.toRadians(Math.min(14.0, walkRingSlopeDeg + MAX_GRAVITY_MISMATCH_DEG + 4.0)));

        final int trials = Math.min(120, Math.max(24, n * 2));
        long rng = 0x5DEECE66DL;
        for (int t = 0; t < trials; t++) {
            rng = (rng * 25214903917L + 11L) & ((1L << 48) - 1L);
            final int i0 = (int) (rng % n);
            rng = (rng * 25214903917L + 11L) & ((1L << 48) - 1L);
            final int i1 = (int) (rng % n);
            rng = (rng * 25214903917L + 11L) & ((1L << 48) - 1L);
            final int i2 = (int) (rng % n);
            if (i0 == i1 || i1 == i2 || i0 == i2) {
                continue;
            }
            final double[] plane = fitPlane3Points(candidates.get(i0), candidates.get(i1), candidates.get(i2));
            if (plane == null) {
                continue;
            }
            final double a = plane[0];
            final double b = plane[1];
            final double d = plane[2];
            final double slopeTan = Math.hypot(a, b);
            if (slopeTan > maxSlopeTan) {
                continue;
            }

            final double invNorm = 1.0 / Math.sqrt(1.0 + a * a + b * b);
            int inliers = 0;
            int outliers = 0;
            for (float[] c : candidates) {
                final double err = (c[1] - (a * c[0] + b * c[2] + d)) * invNorm;
                if (Math.abs(err) <= 0.06) {
                    inliers++;
                } else if (err > 0.15) {
                    outliers += 2;
                } else {
                    outliers++;
                }
            }
            final double slopeDeg = Math.toDegrees(Math.atan(slopeTan));
            final double gravityPenalty = Math.max(0.0, Math.abs(slopeDeg - walkRingSlopeDeg) - 1.5) * 1.5;
            final double score = inliers - outliers * 0.25 - gravityPenalty;
            if (score > bestScore) {
                bestScore = score;
                bestA = a;
                bestB = b;
                bestD = d;
            }
        }

        // Collect inliers around RANSAC plane (discarding positive outliers > +0.15 m) and refine with Huber IRLS
        final double invBestNorm = 1.0 / Math.sqrt(1.0 + bestA * bestA + bestB * bestB);
        final List<float[]> inliers = new ArrayList<>();
        final List<float[]> nonPositiveOutliers = new ArrayList<>();
        for (float[] c : candidates) {
            final double err = (c[1] - (bestA * c[0] + bestB * c[2] + bestD)) * invBestNorm;
            if (err <= 0.15) {
                nonPositiveOutliers.add(c);
                if (Math.abs(err) <= 0.10) {
                    inliers.add(c);
                }
            }
        }
        final List<float[]> fitList = inliers.size() >= 3
            ? inliers
            : (nonPositiveOutliers.size() >= 3 ? nonPositiveOutliers : candidates);
        final double[] huber = fitPlaneHuberIRLS(fitList, bestA, bestB, bestD, 0.035, 6);
        if (huber != null) {
            bestA = huber[0];
            bestB = huber[1];
            bestD = huber[2];
        }

        // Strict gravity regularization: clamp |slope - walkRingSlope| <= 3.5 deg
        final double fittedSlopeDeg = Math.toDegrees(Math.atan(Math.hypot(bestA, bestB)));
        final double maxAllowedDeg = walkRingSlopeDeg + MAX_GRAVITY_MISMATCH_DEG;
        if (fittedSlopeDeg > maxAllowedDeg) {
            if (walkPlane != null && walkPlane[3] >= 0.8) {
                bestA = walkPlane[0];
                bestB = walkPlane[1];
            } else if (walkRingSlopeDeg < 0.8 && groundSamples.size() < 8) {
                bestA = 0.0;
                bestB = 0.0;
            } else {
                final double targetTan = Math.tan(Math.toRadians(maxAllowedDeg));
                final double curTan = Math.hypot(bestA, bestB);
                if (curTan > 1e-6) {
                    final double scale = targetTan / curTan;
                    bestA *= scale;
                    bestB *= scale;
                }
            }
            // Refit d at unbiased p50 median of ground offsets (replaces legacy biased p15!)
            final double[] offsets = new double[fitList.size()];
            for (int i = 0; i < fitList.size(); i++) {
                final float[] p = fitList.get(i);
                offsets[i] = p[1] - (bestA * p[0] + bestB * p[2]);
            }
            bestD = medianDouble(offsets, offsets.length);
        }

        // Compute RMS and empirical ground noise sigmaGround = clamp(1.4826 * MAD, 0.012, 0.06)
        final int m = fitList.size();
        final double[] residuals = new double[m];
        final double norm = 1.0 / Math.sqrt(1.0 + bestA * bestA + bestB * bestB);
        double sumSq = 0.0;
        for (int i = 0; i < m; i++) {
            final float[] p = fitList.get(i);
            final double err = (p[1] - (bestA * p[0] + bestB * p[2] + bestD)) * norm;
            residuals[i] = err;
            sumSq += err * err;
        }
        final double rms = Math.sqrt(sumSq / Math.max(1, m));
        final double medRes = medianDouble(residuals, m);
        final double[] absDev = new double[m];
        for (int i = 0; i < m; i++) {
            absDev[i] = Math.abs(residuals[i] - medRes);
        }
        final double mad = medianDouble(absDev, m);
        final double sigmaGround = clampDouble(1.4826 * mad, MIN_SIGMA_GROUND_M, MAX_SIGMA_GROUND_M);

        return new double[] { bestA, bestB, bestD, rms, sigmaGround };
    }

    /**
     * Iteratively Reweighted Least Squares (Huber M-estimator) for plane y = a*x + b*z + d.
     */
    private static double[] fitPlaneHuberIRLS(
        final List<float[]> pts,
        final double initA,
        final double initB,
        final double initD,
        final double huberDelta,
        final int iterations
    ) {
        final int n = pts.size();
        if (n < 3) {
            return null;
        }
        double a = initA;
        double b = initB;
        double d = initD;
        for (int iter = 0; iter < iterations; iter++) {
            double sXX = 0, sXZ = 0, sX = 0, sZZ = 0, sZ = 0, sW = 0, sXY = 0, sZY = 0, sY = 0;
            for (int i = 0; i < n; i++) {
                final float[] p = pts.get(i);
                final double x = p[0];
                final double y = p[1];
                final double z = p[2];
                final double r = Math.abs(y - (a * x + b * z + d));
                final double w = r <= huberDelta ? 1.0 : (huberDelta / Math.max(1e-6, r));
                sXX += w * x * x;
                sXZ += w * x * z;
                sX += w * x;
                sZZ += w * z * z;
                sZ += w * z;
                sW += w;
                sXY += w * x * y;
                sZY += w * z * y;
                sY += w * y;
            }
            final double[] sol = solve3x3(
                new double[][] {
                    { sXX, sXZ, sX },
                    { sXZ, sZZ, sZ },
                    { sX, sZ, sW }
                },
                new double[] { sXY, sZY, sY }
            );
            if (sol == null) {
                break;
            }
            a = sol[0];
            b = sol[1];
            d = sol[2];
        }
        return new double[] { a, b, d };
    }

    private static boolean isPointInsideWalkFence(
        final float px,
        final float pz,
        final float walkCx,
        final float walkCz,
        final float anchorX,
        final float anchorZ,
        final float[] sectorFence,
        final boolean hasWalkFence,
        final boolean isClosedWalkFence,
        final float fallbackRadiusM,
        final float toleranceM
    ) {
        if (hasWalkFence) {
            final double dx = px - walkCx;
            final double dz = pz - walkCz;
            final float r = (float) Math.hypot(dx, dz);
            final int s = sectorOf(dx, dz);
            final float fenceR = sectorFence[s];
            if (isClosedWalkFence) {
                return fenceR > 0.0f && r <= (fenceR + toleranceM);
            }
            final float limitR = fenceR > 0.0f ? fenceR : fallbackRadiusM;
            return r <= (limitR + toleranceM);
        }
        if (fallbackRadiusM < 24.9f) {
            final float r = (float) Math.hypot(px - walkCx, pz - walkCz);
            return r <= (fallbackRadiusM + toleranceM);
        }
        final float rAnchor = (float) Math.hypot(px - anchorX, pz - anchorZ);
        return rAnchor <= (fallbackRadiusM + toleranceM);
    }

    /**
     * Dual-hysteresis toe segmentation + Target-Anchored 8-connected component selection + 3D Marker-Controlled
     * Priority-Flood Watershed on -h(x, z) + bounded geodesic toe expansion.
     */
    private static byte[] segmentTargetObjectMask(
        final float[] rawHeights,
        final byte[] rawObserved,
        final boolean[] inAllowedRegion,
        final float originX,
        final float originZ,
        final float cellSizeM,
        final int cols,
        final int rows,
        final float hSeed,
        final float hToe,
        final float sigmaGround,
        final boolean allowToeExpand,
        final float anchorX,
        final float anchorZ,
        final boolean hasExplicitTargetAnchor
    ) {
        final int n = cols * rows;

        // 1. Seed mask: observed cells inside allowed region with h >= hSeed
        final byte[] seedMask = new byte[n];
        int seedCount = 0;
        for (int i = 0; i < n; i++) {
            if (inAllowedRegion[i] && rawObserved[i] != 0 && rawHeights[i] >= hSeed) {
                seedMask[i] = 1;
                seedCount++;
            }
        }
        if (seedCount == 0) {
            return new byte[n];
        }

        // 2. 8-connected component labeling on seedMask + anchor distance metrics
        final int[] compId = new int[n];
        final int[] queue = new int[n];
        final List<Integer> compSizes = new ArrayList<>();
        final List<Double> compVols = new ArrayList<>();
        final List<Double> compMinDistSq = new ArrayList<>();
        final List<Double> compCentroidDistSq = new ArrayList<>();
        int nextComp = 0;

        for (int i = 0; i < n; i++) {
            if (seedMask[i] == 0 || compId[i] != 0) {
                continue;
            }
            nextComp++;
            int head = 0;
            int tail = 0;
            compId[i] = nextComp;
            queue[tail++] = i;
            int sz = 0;
            double vol = 0.0;
            double minDistSq = Double.MAX_VALUE;
            double sumX = 0.0;
            double sumZ = 0.0;

            while (head < tail) {
                final int cur = queue[head++];
                sz++;
                vol += rawHeights[cur];
                final int cr = cur / cols;
                final int cc = cur % cols;
                final double wx = originX + (cc + 0.5) * cellSizeM;
                final double wz = originZ + (cr + 0.5) * cellSizeM;
                sumX += wx;
                sumZ += wz;
                final double dSq = (wx - anchorX) * (wx - anchorX) + (wz - anchorZ) * (wz - anchorZ);
                if (dSq < minDistSq) {
                    minDistSq = dSq;
                }

                for (int dr = -1; dr <= 1; dr++) {
                    final int nr = cr + dr;
                    if (nr < 0 || nr >= rows) continue;
                    for (int dc = -1; dc <= 1; dc++) {
                        if (dr == 0 && dc == 0) continue;
                        final int nc = cc + dc;
                        if (nc < 0 || nc >= cols) continue;
                        final int ni = nr * cols + nc;
                        if (seedMask[ni] != 0 && compId[ni] == 0) {
                            compId[ni] = nextComp;
                            queue[tail++] = ni;
                        }
                    }
                }
            }
            final double meanX = sumX / Math.max(1, sz);
            final double meanZ = sumZ / Math.max(1, sz);
            final double centroidDistSq =
                (meanX - anchorX) * (meanX - anchorX) + (meanZ - anchorZ) * (meanZ - anchorZ);
            compSizes.add(sz);
            compVols.add(vol);
            compMinDistSq.add(minDistSq);
            compCentroidDistSq.add(centroidDistSq);
        }

        // Pick component containing or closest to effectiveAnchorXZ (never global bestVol across neighbors)
        boolean anyMultiCell = false;
        for (int c = 0; c < nextComp; c++) {
            if (compSizes.get(c) >= 2) {
                anyMultiCell = true;
                break;
            }
        }
        final double nearAnchorRadiusM = Math.max(0.45, cellSizeM * 5.0);
        final double nearAnchorRadiusSq = nearAnchorRadiusM * nearAnchorRadiusM;
        boolean anySubstantialNearAnchor = false;
        for (int c = 0; c < nextComp; c++) {
            if (compSizes.get(c) >= 4 && compMinDistSq.get(c) <= nearAnchorRadiusSq) {
                anySubstantialNearAnchor = true;
                break;
            }
        }
        final double distTieTolSq = (cellSizeM * 1.5) * (cellSizeM * 1.5);

        int chosenComp = 1;
        for (int c = 2; c <= nextComp; c++) {
            if (isBetterTargetComponent(
                c - 1,
                chosenComp - 1,
                compSizes,
                compVols,
                compMinDistSq,
                compCentroidDistSq,
                anyMultiCell,
                anySubstantialNearAnchor,
                nearAnchorRadiusSq,
                distTieTolSq,
                hasExplicitTargetAnchor
            )) {
                chosenComp = c;
            }
        }

        // 3. Build 3x3 lightly smoothed height field for marker-controlled 3D Watershed
        final float[] smoothH = new float[n];
        for (int r = 0; r < rows; r++) {
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                if (!inAllowedRegion[idx] || rawObserved[idx] == 0) {
                    continue;
                }
                float sum = rawHeights[idx] * 2.0f;
                float wSum = 2.0f;
                for (int dr = -1; dr <= 1; dr++) {
                    final int nr = r + dr;
                    if (nr < 0 || nr >= rows) continue;
                    for (int dc = -1; dc <= 1; dc++) {
                        if (dr == 0 && dc == 0) continue;
                        final int nc = c + dc;
                        if (nc < 0 || nc >= cols) continue;
                        final int ni = nr * cols + nc;
                        if (inAllowedRegion[ni] && rawObserved[ni] != 0) {
                            sum += rawHeights[ni];
                            wSum += 1.0f;
                        }
                    }
                }
                smoothH[idx] = sum / wSum;
            }
        }

        // 4. Marker-Controlled Priority-Flood Watershed on -h(x, z) anchored at Peak 1 near effectiveAnchorXZ
        final int[] watershedLabel = runMarkerControlledWatershed(
            rawHeights,
            smoothH,
            rawObserved,
            inAllowedRegion,
            compId,
            chosenComp,
            originX,
            originZ,
            cellSizeM,
            cols,
            rows,
            hToe,
            sigmaGround,
            anchorX,
            anchorZ
        );

        // 5. Core mask = chosen seed component (intersected with watershed target label 1 if watershed ran)
        final byte[] objectMask = new byte[n];
        final int[] distCells = new int[n];
        Arrays.fill(distCells, Integer.MAX_VALUE);
        int qHead = 0;
        int qTail = 0;
        int coreCount = 0;

        for (int i = 0; i < n; i++) {
            if (compId[i] == chosenComp && (watershedLabel == null || watershedLabel[i] == 1)) {
                objectMask[i] = 1;
                distCells[i] = 0;
                queue[qTail++] = i;
                coreCount++;
            }
        }
        if (coreCount == 0) {
            // Fallback: keep chosenComp without watershed cut if marker missed
            for (int i = 0; i < n; i++) {
                if (compId[i] == chosenComp) {
                    objectMask[i] = 1;
                    distCells[i] = 0;
                    queue[qTail++] = i;
                    coreCount++;
                }
            }
        }

        // 6. Bounded geodesic expansion from core down to hToe along contiguous border
        if (allowToeExpand) {
            final double rCoreM = Math.sqrt((coreCount * (double) cellSizeM * (double) cellSizeM) / Math.PI);
            final int maxExpandCells = Math.max(2, (int) Math.ceil((0.25 * rCoreM) / cellSizeM));

            while (qHead < qTail) {
                final int cur = queue[qHead++];
                final int curDist = distCells[cur];
                if (curDist >= maxExpandCells) {
                    continue;
                }
                final int cr = cur / cols;
                final int cc = cur % cols;
                for (int dr = -1; dr <= 1; dr++) {
                    final int nr = cr + dr;
                    if (nr < 0 || nr >= rows) continue;
                    for (int dc = -1; dc <= 1; dc++) {
                        if (dr == 0 && dc == 0) continue;
                        final int nc = cc + dc;
                        if (nc < 0 || nc >= cols) continue;
                        final int ni = nr * cols + nc;
                        if (
                            objectMask[ni] == 0 &&
                            inAllowedRegion[ni] &&
                            rawObserved[ni] != 0 &&
                            rawHeights[ni] >= hToe &&
                            (watershedLabel == null || watershedLabel[ni] == 1)
                        ) {
                            objectMask[ni] = 1;
                            distCells[ni] = curDist + 1;
                            queue[qTail++] = ni;
                        }
                    }
                }
            }
        }

        return objectMask;
    }

    private static boolean isBetterTargetComponent(
        final int candIdx,
        final int bestIdx,
        final List<Integer> compSizes,
        final List<Double> compVols,
        final List<Double> compMinDistSq,
        final List<Double> compCentroidDistSq,
        final boolean anyMultiCell,
        final boolean anySubstantialNearAnchor,
        final double nearAnchorRadiusSq,
        final double distTieTolSq,
        final boolean hasExplicitTargetAnchor
    ) {
        final int candSz = compSizes.get(candIdx);
        final int bestSz = compSizes.get(bestIdx);
        if (anyMultiCell && (candSz >= 2) != (bestSz >= 2)) {
            return candSz >= 2;
        }
        final double candMinD = compMinDistSq.get(candIdx);
        final double bestMinD = compMinDistSq.get(bestIdx);
        if (anySubstantialNearAnchor) {
            final boolean candSubst = candSz >= 4 && candMinD <= nearAnchorRadiusSq;
            final boolean bestSubst = bestSz >= 4 && bestMinD <= nearAnchorRadiusSq;
            if (candSubst != bestSubst) {
                return candSubst;
            }
        }
        if (Math.abs(candMinD - bestMinD) > distTieTolSq) {
            return candMinD < bestMinD;
        }
        final double candCentD = compCentroidDistSq.get(candIdx);
        final double bestCentD = compCentroidDistSq.get(bestIdx);
        if (Math.abs(candCentD - bestCentD) > distTieTolSq) {
            return candCentD < bestCentD;
        }
        if (!hasExplicitTargetAnchor && (candSz >= 4) != (bestSz >= 4)) {
            return candSz >= 4;
        }
        return compVols.get(candIdx) > compVols.get(bestIdx);
    }

    /**
     * Detects target peak anchored at (anchorX, anchorZ) vs genuine competitor peaks separated by a real
     * valley/saddle and runs Priority-Flood Watershed on -h(x, z) to cut cleanly along the valley line.
     * Returns label array (1 = target, >= 2 = competitor) or null if no competitor peak exists.
     */
    private static int[] runMarkerControlledWatershed(
        final float[] rawHeights,
        final float[] smoothH,
        final byte[] rawObserved,
        final boolean[] inAllowedRegion,
        final int[] compId,
        final int chosenComp,
        final float originX,
        final float originZ,
        final float cellSizeM,
        final int cols,
        final int rows,
        final float hToe,
        final float sigmaGround,
        final float anchorX,
        final float anchorZ
    ) {
        final int n = cols * rows;
        final int peakRadiusCells = Math.max(2, (int) Math.round(0.30f / cellSizeM));

        // Candidate peaks: local maxima within peakRadiusCells on smoothH inside allowed region
        final List<Integer> localPeaks = new ArrayList<>();
        for (int r = 1; r < rows - 1; r++) {
            for (int c = 1; c < cols - 1; c++) {
                final int idx = r * cols + c;
                if (!inAllowedRegion[idx] || rawObserved[idx] == 0 || smoothH[idx] < Math.max(0.15f, hToe)) {
                    continue;
                }
                final float val = smoothH[idx];
                boolean isMax = true;
                for (int dr = -peakRadiusCells; dr <= peakRadiusCells && isMax; dr++) {
                    final int nr = r + dr;
                    if (nr < 0 || nr >= rows) continue;
                    for (int dc = -peakRadiusCells; dc <= peakRadiusCells; dc++) {
                        if (dr == 0 && dc == 0) continue;
                        final int nc = c + dc;
                        if (nc < 0 || nc >= cols) continue;
                        final int ni = nr * cols + nc;
                        if (smoothH[ni] > val || (smoothH[ni] == val && ni < idx)) {
                            isMax = false;
                            break;
                        }
                    }
                }
                if (isMax) {
                    localPeaks.add(idx);
                }
            }
        }
        if (localPeaks.size() < 2) {
            return null;
        }

        // Select Peak 1 in chosenComp closest horizontally to effectiveAnchorXZ (never global max height!)
        int targetPeak = -1;
        double bestAnchorDistSq = Double.MAX_VALUE;
        float bestTargetH = -1.0f;
        final double tieTolSq = (0.5 * cellSizeM) * (0.5 * cellSizeM);
        for (int pIdx : localPeaks) {
            if (compId[pIdx] != chosenComp) {
                continue;
            }
            final int pr = pIdx / cols;
            final int pc = pIdx % cols;
            final double wx = originX + (pc + 0.5) * cellSizeM;
            final double wz = originZ + (pr + 0.5) * cellSizeM;
            final double dSq = (wx - anchorX) * (wx - anchorX) + (wz - anchorZ) * (wz - anchorZ);
            if (
                targetPeak < 0 ||
                (dSq + tieTolSq < bestAnchorDistSq) ||
                (Math.abs(dSq - bestAnchorDistSq) <= tieTolSq && smoothH[pIdx] > bestTargetH)
            ) {
                bestAnchorDistSq = dSq;
                bestTargetH = smoothH[pIdx];
                targetPeak = pIdx;
            }
        }
        if (targetPeak < 0) {
            return null;
        }

        final float hTarget = smoothH[targetPeak];
        final float minCompH = Math.max(0.15f, 0.25f * hTarget);
        final float minSepM = Math.max(2.0f * cellSizeM, 0.35f);

        // Filter genuine competitor peaks (sufficient height, separation > cellSize, and valley dip >= 25% of lower peak)
        final List<Integer> competitors = new ArrayList<>();
        final int tr = targetPeak / cols;
        final int tc = targetPeak % cols;
        for (int pIdx : localPeaks) {
            if (pIdx == targetPeak || smoothH[pIdx] < minCompH) {
                continue;
            }
            final int pr = pIdx / cols;
            final int pc = pIdx % cols;
            final float distM = (float) Math.hypot((pc - tc) * cellSizeM, (pr - tr) * cellSizeM);
            if (distM < minSepM) {
                continue;
            }
            // Check minimum height along the straight segment between targetPeak and competitor peak
            final int steps = Math.max(4, (int) Math.ceil(Math.hypot(pc - tc, pr - tr) * 2.0));
            float minLineH = Float.MAX_VALUE;
            for (int s = 1; s < steps; s++) {
                final float t = s / (float) steps;
                final int sr = Math.max(0, Math.min(rows - 1, Math.round(tr + t * (pr - tr))));
                final int sc = Math.max(0, Math.min(cols - 1, Math.round(tc + t * (pc - tc))));
                final float sh = smoothH[sr * cols + sc];
                if (sh < minLineH) {
                    minLineH = sh;
                }
            }
            final float lowerPeak = Math.min(hTarget, smoothH[pIdx]);
            final float minValleyDrop = Math.max(0.08f, Math.max(2.5f * sigmaGround, 0.25f * lowerPeak));
            if ((lowerPeak - minLineH) >= minValleyDrop) {
                competitors.add(pIdx);
            }
        }
        if (competitors.isEmpty()) {
            return null;
        }

        // Priority-Flood Watershed on -h(x, z): max-heap ordered by descending smoothH
        final int[] labels = new int[n];
        final PriorityQueue<Integer> pq = new PriorityQueue<>(
            Math.max(16, n / 4),
            (a, b) -> Float.compare(smoothH[b], smoothH[a])
        );
        labels[targetPeak] = 1;
        pq.offer(targetPeak);
        int compLabel = 2;
        for (int pIdx : competitors) {
            if (labels[pIdx] == 0) {
                labels[pIdx] = compLabel++;
                pq.offer(pIdx);
            }
        }

        while (!pq.isEmpty()) {
            final int cur = pq.poll();
            final int lbl = labels[cur];
            final int cr = cur / cols;
            final int cc = cur % cols;
            for (int dr = -1; dr <= 1; dr++) {
                final int nr = cr + dr;
                if (nr < 0 || nr >= rows) continue;
                for (int dc = -1; dc <= 1; dc++) {
                    if (dr == 0 && dc == 0) continue;
                    final int nc = cc + dc;
                    if (nc < 0 || nc >= cols) continue;
                    final int ni = nr * cols + nc;
                    if (
                        labels[ni] == 0 &&
                        inAllowedRegion[ni] &&
                        rawObserved[ni] != 0 &&
                        (rawHeights[ni] >= hToe || smoothH[ni] >= hToe * 0.5f)
                    ) {
                        labels[ni] = lbl;
                        pq.offer(ni);
                    }
                }
            }
        }
        return labels;
    }

    /**
     * Bridges narrow 1-cell talud ring gaps inside the allowed walk envelope where opposite
     * neighbors are already active, without expanding the outer toe perimeter.
     */
    private static byte[] bridgeSmallRingGaps(
        final byte[] objectMask,
        final boolean[] inAllowedRegion,
        final int cols,
        final int rows
    ) {
        final byte[] bridged = Arrays.copyOf(objectMask, cols * rows);
        for (int r = 1; r < rows - 1; r++) {
            final int rowOff = r * cols;
            for (int c = 1; c < cols - 1; c++) {
                final int idx = rowOff + c;
                if (bridged[idx] != 0 || !inAllowedRegion[idx]) {
                    continue;
                }
                final boolean ns = objectMask[idx - cols] != 0 && objectMask[idx + cols] != 0;
                final boolean ew = objectMask[idx - 1] != 0 && objectMask[idx + 1] != 0;
                final boolean d1 = objectMask[idx - cols - 1] != 0 && objectMask[idx + cols + 1] != 0;
                final boolean d2 = objectMask[idx - cols + 1] != 0 && objectMask[idx + cols - 1] != 0;
                if (ns || ew || d1 || d2) {
                    bridged[idx] = 1;
                }
            }
        }
        return bridged;
    }

    /**
     * Fills strictly enclosed interior holes via 4-connected exterior flood-fill from grid borders.
     * Eliminates global H/V scanline bridges that previously absorbed detached ground cells.
     */
    private static byte[] fillEnclosedInteriorHolesOnly(final byte[] objectMask, final int cols, final int rows) {
        final int n = cols * rows;
        final byte[] mask = Arrays.copyOf(objectMask, n);
        final byte[] exterior = new byte[n];
        final int[] queue = new int[n];
        int head = 0;
        int tail = 0;

        for (int c = 0; c < cols; c++) {
            if (mask[c] == 0 && exterior[c] == 0) {
                exterior[c] = 1;
                queue[tail++] = c;
            }
            final int bot = (rows - 1) * cols + c;
            if (mask[bot] == 0 && exterior[bot] == 0) {
                exterior[bot] = 1;
                queue[tail++] = bot;
            }
        }
        for (int r = 1; r < rows - 1; r++) {
            final int left = r * cols;
            if (mask[left] == 0 && exterior[left] == 0) {
                exterior[left] = 1;
                queue[tail++] = left;
            }
            final int right = r * cols + (cols - 1);
            if (mask[right] == 0 && exterior[right] == 0) {
                exterior[right] = 1;
                queue[tail++] = right;
            }
        }

        while (head < tail) {
            final int cur = queue[head++];
            final int cr = cur / cols;
            final int cc = cur % cols;
            if (cr > 0) {
                final int ni = cur - cols;
                if (mask[ni] == 0 && exterior[ni] == 0) { exterior[ni] = 1; queue[tail++] = ni; }
            }
            if (cr + 1 < rows) {
                final int ni = cur + cols;
                if (mask[ni] == 0 && exterior[ni] == 0) { exterior[ni] = 1; queue[tail++] = ni; }
            }
            if (cc > 0) {
                final int ni = cur - 1;
                if (mask[ni] == 0 && exterior[ni] == 0) { exterior[ni] = 1; queue[tail++] = ni; }
            }
            if (cc + 1 < cols) {
                final int ni = cur + 1;
                if (mask[ni] == 0 && exterior[ni] == 0) { exterior[ni] = 1; queue[tail++] = ni; }
            }
        }

        for (int i = 0; i < n; i++) {
            if (exterior[i] == 0) {
                mask[i] = 1;
            }
        }
        return mask;
    }

    /**
     * Multiscale IDW seed + slope-preserving radial summit extrapolation (when the apex is occluded
     * inside a closed talud ring) + Gauss-Seidel harmonic relaxation on unobserved interior cells.
     * Guarantees zeroCellsInside == 0 without mutating directly observed cells.
     */
    private static void fillInteriorHolesCraterFree(
        final float[] heights,
        final byte[] observedMask,
        final byte[] footprintMask,
        final int cols,
        final int rows
    ) {
        final int n = cols * rows;
        final int[] obsIdx = new int[n];
        int obsCount = 0;
        float maxObsH = 0.0f;
        for (int i = 0; i < n; i++) {
            if (observedMask[i] != 0 && heights[i] > 0.0f) {
                obsIdx[obsCount++] = i;
                if (heights[i] > maxObsH) {
                    maxObsH = heights[i];
                }
            }
        }
        if (obsCount == 0) {
            return;
        }

        // Euclidean distance (in cell units) from every footprint cell to the exterior toe perimeter
        final float[] dCells = computeDistanceToExteriorM(footprintMask, cols, rows, 1.0f);
        float maxObsD = 0.0f;
        float maxFootprintD = 0.0f;
        for (int i = 0; i < n; i++) {
            if (footprintMask[i] != 0 && dCells[i] > maxFootprintD) {
                maxFootprintD = dCells[i];
            }
            if (observedMask[i] != 0 && heights[i] > 0.0f && dCells[i] > maxObsD) {
                maxObsD = dCells[i];
            }
        }

        boolean hasSummitOcclusion = false;
        for (int i = 0; i < n; i++) {
            if (footprintMask[i] != 0 && observedMask[i] == 0 && dCells[i] > maxObsD + 0.5f) {
                hasSummitOcclusion = true;
                break;
            }
        }

        double inwardSlopePerCell = 0.0;
        if (hasSummitOcclusion && maxObsH > 0.05f) {
            final double[] slopes = new double[Math.min(n, obsCount * 4)];
            int sCount = 0;
            final float minFlankH = 0.25f * maxObsH;
            for (int k = 0; k < obsCount && sCount < slopes.length; k++) {
                final int idx = obsIdx[k];
                if (heights[idx] < minFlankH) {
                    continue;
                }
                final int r = idx / cols;
                final int c = idx % cols;
                for (int dr = -1; dr <= 1; dr++) {
                    final int nr = r + dr;
                    if (nr < 0 || nr >= rows) continue;
                    for (int dc = -1; dc <= 1; dc++) {
                        if (dr == 0 && dc == 0) continue;
                        final int nc = c + dc;
                        if (nc < 0 || nc >= cols) continue;
                        final int ni = nr * cols + nc;
                        if (observedMask[ni] != 0 && dCells[ni] > dCells[idx] + 0.35f) {
                            final double sl = (heights[ni] - heights[idx]) / (dCells[ni] - dCells[idx]);
                            if (sl > 0.0 && sl < 2.5 && sCount < slopes.length) {
                                slopes[sCount++] = sl;
                            }
                        }
                    }
                }
            }
            if (sCount >= 4) {
                inwardSlopePerCell = Math.max(0.0, Math.min(1.5, medianDouble(slopes, sCount)));
            }
        }
        final boolean useRadialSummitFill = hasSummitOcclusion && inwardSlopePerCell > 0.12;
        final float maxRadialCapH = useRadialSummitFill
            ? Math.min(
                maxObsH * 1.65f,
                maxObsH + (float) (inwardSlopePerCell * Math.max(0.0f, maxFootprintD - maxObsD))
            )
            : maxObsH;
        final float[] radialTarget = useRadialSummitFill ? new float[n] : null;

        // Seed every unobserved footprint cell via local inverse-distance weighting (IDW)
        // plus radial slope extrapolation for occluded interior summit caps
        for (int r = 0; r < rows; r++) {
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                if (footprintMask[idx] == 0 || observedMask[idx] != 0) {
                    continue;
                }
                double sumW = 0.0;
                double sumWH = 0.0;
                for (int k = 0; k < obsCount; k++) {
                    final int oi = obsIdx[k];
                    final int dr = (oi / cols) - r;
                    final int dc = (oi % cols) - c;
                    final int distSq = dr * dr + dc * dc;
                    if (distSq <= 100) {
                        final double w = 1.0 / distSq;
                        sumW += w;
                        sumWH += w * heights[oi];
                    }
                }
                float seedH;
                if (sumW > 0.0) {
                    seedH = (float) (sumWH / sumW);
                } else {
                    int bestDistSq = Integer.MAX_VALUE;
                    float bestH = 0.05f;
                    for (int k = 0; k < obsCount; k++) {
                        final int oi = obsIdx[k];
                        final int dr = (oi / cols) - r;
                        final int dc = (oi % cols) - c;
                        final int distSq = dr * dr + dc * dc;
                        if (distSq < bestDistSq) {
                            bestDistSq = distSq;
                            bestH = heights[oi];
                        }
                    }
                    seedH = bestH;
                }
                if (useRadialSummitFill && dCells[idx] > maxObsD) {
                    double rSumW = 0.0;
                    double rSumTarget = 0.0;
                    final float minRingD = Math.max(0.5f, maxObsD * 0.65f);
                    for (int k = 0; k < obsCount; k++) {
                        final int oi = obsIdx[k];
                        if (dCells[oi] < minRingD) {
                            continue;
                        }
                        final int dr = (oi / cols) - r;
                        final int dc = (oi % cols) - c;
                        final int distSq = dr * dr + dc * dc;
                        if (distSq <= 225) {
                            final double w = 1.0 / Math.max(1, distSq);
                            final double projH = heights[oi] + inwardSlopePerCell * (dCells[idx] - dCells[oi]);
                            rSumW += w;
                            rSumTarget += w * projH;
                        }
                    }
                    if (rSumW > 0.0) {
                        final float radialH = Math.min(maxRadialCapH, Math.max(seedH, (float) (rSumTarget / rSumW)));
                        seedH = radialH;
                        radialTarget[idx] = radialH;
                    }
                }
                heights[idx] = seedH;
            }
        }

        // Harmonic Gauss-Seidel relaxation (preserves observed Dirichlet boundaries, smooths interior;
        // occluded summit cells blend softly with radial cone extrapolation to prevent flat craters)
        for (int iter = 0; iter < 32; iter++) {
            for (int r = 1; r < rows - 1; r++) {
                for (int c = 1; c < cols - 1; c++) {
                    final int idx = r * cols + c;
                    if (footprintMask[idx] == 0 || observedMask[idx] != 0) {
                        continue;
                    }
                    float sum = 0.0f;
                    float weight = 0.0f;
                    final int[] nb = new int[] {
                        idx - cols, idx + cols, idx - 1, idx + 1,
                        idx - cols - 1, idx - cols + 1, idx + cols - 1, idx + cols + 1
                    };
                    for (int k = 0; k < 8; k++) {
                        final int ni = nb[k];
                        if (footprintMask[ni] != 0 && heights[ni] > 0.0f) {
                            final float w = k < 4 ? 1.0f : 0.707f;
                            sum += heights[ni] * w;
                            weight += w;
                        }
                    }
                    if (weight > 0.0f) {
                        final float lapH = sum / weight;
                        if (radialTarget != null && radialTarget[idx] > 0.0f) {
                            heights[idx] = 0.55f * lapH + 0.45f * radialTarget[idx];
                        } else {
                            heights[idx] = lapH;
                        }
                    }
                }
            }
        }
    }

    /**
     * Builds the full pre-segmentation voxelized point cloud within 1.05 * R_walk (capped at maxPoints),
     * strictly deduplicated against groundSamplesM so Cloud Run receives the un-amputated stockpile.
     */
    public static List<float[]> buildPreSegmentationExportCloud(
        final List<float[]> rawPoints,
        final List<WalkPose> walkPoses,
        final List<float[]> groundSamplesM,
        final int maxPoints
    ) {
        if (rawPoints == null || rawPoints.isEmpty() || maxPoints <= 0) {
            return new ArrayList<>();
        }
        final List<WalkPose> poses = walkPoses != null ? walkPoses : Collections.emptyList();
        final float[] walkCenterXZ = estimateAutoCenterXZ(poses, rawPoints);
        final float cx = walkCenterXZ[0];
        final float cz = walkCenterXZ[1];
        final float walkMedianRadius = computeWalkRingMedianRadius(poses, cx, cz);
        final double arcSpanDeg = computeWalkArcSpanDeg(poses, cx, cz);
        final boolean hasWalkFence = poses.size() >= 6;
        final boolean isClosedWalkFence = hasWalkFence && arcSpanDeg >= 270.0;
        final float[] sectorFence105 = new float[SECTOR_COUNT];
        if (hasWalkFence) {
            final float[] fence095 = buildWalkRingSectorFence(poses, cx, cz);
            final float scale = 1.05f / 0.95f;
            for (int s = 0; s < SECTOR_COUNT; s++) {
                sectorFence105[s] = fence095[s] > 0.0f ? fence095[s] * scale : 0.0f;
            }
        }
        final float fallbackRadius105 = (walkMedianRadius > 0.40f)
            ? Math.max(0.80f, walkMedianRadius * 1.05f)
            : 25.0f;

        // Build ground deduplication index (3 cm spatial proximity + exact round3 match)
        final float groundCellSize = 0.05f;
        final float dupDistSq = 0.035f * 0.035f;
        final HashMap<Long, ArrayList<float[]>> groundGrid = new HashMap<>();
        final HashSet<String> groundRoundKeys = new HashSet<>();
        if (groundSamplesM != null) {
            for (float[] g : groundSamplesM) {
                if (g == null || g.length < 3 || !Float.isFinite(g[0]) || !Float.isFinite(g[1]) || !Float.isFinite(g[2])) {
                    continue;
                }
                final long key = preSegGroundKey(
                    (long) Math.floor(g[0] / groundCellSize),
                    (long) Math.floor(g[1] / groundCellSize),
                    (long) Math.floor(g[2] / groundCellSize)
                );
                groundGrid.computeIfAbsent(key, ignored -> new ArrayList<>(2)).add(g);
                groundRoundKeys.add(round3Key(g[0], g[1], g[2]));
            }
        }

        final float voxelSize = CapturePipelineHelper.adaptVoxelSizeForRadius(walkMedianRadius);
        final CapturePipelineHelper.SpatialVoxelCloud exportCloud =
            new CapturePipelineHelper.SpatialVoxelCloud(voxelSize, Math.max(64, maxPoints));

        for (float[] p : rawPoints) {
            if (p == null || p.length < 3 || !Float.isFinite(p[0]) || !Float.isFinite(p[1]) || !Float.isFinite(p[2])) {
                continue;
            }
            if (!isPointInsideWalkFence(
                p[0], p[2], cx, cz, cx, cz,
                sectorFence105, hasWalkFence, isClosedWalkFence,
                fallbackRadius105, 0.0f
            )) {
                continue;
            }
            if (!groundGrid.isEmpty() && isDuplicateOfGround(p, groundGrid, groundRoundKeys, groundCellSize, dupDistSq)) {
                continue;
            }
            final float w = (p.length >= 4 && Float.isFinite(p[3]) && p[3] > 0.0f) ? p[3] : 1.0f;
            exportCloud.addPoint(p[0], p[1], p[2], w);
        }

        final List<float[]> voxelized = exportCloud.snapshotMetrologyPoints();
        if (groundGrid.isEmpty() && voxelized.size() <= maxPoints) {
            return voxelized;
        }
        final List<float[]> deduped = new ArrayList<>(Math.min(maxPoints, voxelized.size()));
        for (float[] p : voxelized) {
            if (deduped.size() >= maxPoints) {
                break;
            }
            if (!groundGrid.isEmpty() && isDuplicateOfGround(p, groundGrid, groundRoundKeys, groundCellSize, dupDistSq)) {
                continue;
            }
            deduped.add(p);
        }
        return deduped;
    }

    private static boolean isDuplicateOfGround(
        final float[] p,
        final HashMap<Long, ArrayList<float[]>> groundGrid,
        final HashSet<String> groundRoundKeys,
        final float cellSize,
        final float dupDistSq
    ) {
        if (groundRoundKeys.contains(round3Key(p[0], p[1], p[2]))) {
            return true;
        }
        final long gx = (long) Math.floor(p[0] / cellSize);
        final long gy = (long) Math.floor(p[1] / cellSize);
        final long gz = (long) Math.floor(p[2] / cellSize);
        for (long dx = -1; dx <= 1; dx++) {
            for (long dy = -1; dy <= 1; dy++) {
                for (long dz = -1; dz <= 1; dz++) {
                    final ArrayList<float[]> bucket = groundGrid.get(preSegGroundKey(gx + dx, gy + dy, gz + dz));
                    if (bucket == null) continue;
                    for (int i = 0; i < bucket.size(); i++) {
                        final float[] g = bucket.get(i);
                        final float ex = p[0] - g[0];
                        final float ey = p[1] - g[1];
                        final float ez = p[2] - g[2];
                        if (ex * ex + ey * ey + ez * ez <= dupDistSq) {
                            return true;
                        }
                    }
                }
            }
        }
        return false;
    }

    private static String round3Key(final float x, final float y, final float z) {
        return Math.round(x * 1000.0f) + ":" + Math.round(y * 1000.0f) + ":" + Math.round(z * 1000.0f);
    }

    private static long preSegGroundKey(final long vx, final long vy, final long vz) {
        final long cx = Math.max(-0xFFFFFL, Math.min(0xFFFFFL, vx));
        final long cy = Math.max(-0xFFFFFL, Math.min(0xFFFFFL, vy));
        final long cz = Math.max(-0xFFFFFL, Math.min(0xFFFFFL, vz));
        return ((cx + 0x100000L) << 42) | ((cy + 0x100000L) << 21) | (cz + 0x100000L);
    }

    private static double[] computeFootprintDimensionsAB(
        final byte[] footprintMask,
        final float[] heights,
        final float dimH,
        final boolean filterLowShadowFringe,
        final int cols,
        final int rows,
        final float cellSizeM
    ) {
        final float minBodyH = Math.max(0.05f, 0.15f * dimH);
        int totalActive = 0;
        int bodyCount = 0;
        for (int i = 0; i < cols * rows; i++) {
            if (footprintMask[i] != 0) {
                totalActive++;
                if (heights != null && heights[i] >= minBodyH) {
                    bodyCount++;
                }
            }
        }
        final boolean useBodyOnly = filterLowShadowFringe && bodyCount >= 4 && bodyCount * 5 >= totalActive * 2;

        double meanX = 0.0;
        double meanZ = 0.0;
        int count = 0;
        for (int r = 0; r < rows; r++) {
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                if (footprintMask[idx] != 0 && (!useBodyOnly || heights[idx] >= minBodyH)) {
                    meanX += c * cellSizeM;
                    meanZ += r * cellSizeM;
                    count++;
                }
            }
        }
        if (count < 2) {
            return new double[] { cellSizeM, cellSizeM };
        }
        meanX /= count;
        meanZ /= count;

        double cxx = 0.0;
        double cxz = 0.0;
        double czz = 0.0;
        for (int r = 0; r < rows; r++) {
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                if (footprintMask[idx] != 0 && (!useBodyOnly || heights[idx] >= minBodyH)) {
                    final double dx = c * cellSizeM - meanX;
                    final double dz = r * cellSizeM - meanZ;
                    cxx += dx * dx;
                    cxz += dx * dz;
                    czz += dz * dz;
                }
            }
        }
        final double theta = 0.5 * Math.atan2(2.0 * cxz, cxx - czz);
        final double ux = Math.cos(theta);
        final double uz = Math.sin(theta);
        final double vx = -uz;
        final double vz = ux;

        double minU = Double.MAX_VALUE;
        double maxU = -Double.MAX_VALUE;
        double minV = Double.MAX_VALUE;
        double maxV = -Double.MAX_VALUE;
        for (int r = 0; r < rows; r++) {
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                if (footprintMask[idx] != 0 && (!useBodyOnly || heights[idx] >= minBodyH)) {
                    final double dx = c * cellSizeM - meanX;
                    final double dz = r * cellSizeM - meanZ;
                    final double pu = dx * ux + dz * uz;
                    final double pv = dx * vx + dz * vz;
                    if (pu < minU) minU = pu;
                    if (pu > maxU) maxU = pu;
                    if (pv < minV) minV = pv;
                    if (pv > maxV) maxV = pv;
                }
            }
        }
        final double spanU = Math.max(cellSizeM, (maxU - minU) + 0.5 * cellSizeM);
        final double spanV = Math.max(cellSizeM, (maxV - minV) + 0.5 * cellSizeM);
        return new double[] { Math.max(spanU, spanV), Math.min(spanU, spanV) };
    }

    /**
     * Strict object-flank slope estimator relative to +Y gravity (ceiling 89.5 deg, discards plateaus < 12 deg):
     * - Primary: 16-sector radial profile h(d_edge) Theil-Sen median(atan2(|dh|, |dd_edge|)) on observed
     *   flank cells h in [max(0.18*H, hToe + 2*sigmaGround), 0.82*H] (plus vertical rim cliff cells bordering exterior).
     * - Secondary / Gravity-Corrected DEM Gradient: dh/dx + planeA, dh/dz + planeB including unilateral border
     *   differences at the objectMask boundary.
     */
    private static double computeStrictObjectSlopeAngleDeg(
        final float[] heights,
        final byte[] observedMask,
        final byte[] objectMask,
        final float originX,
        final float originZ,
        final int cols,
        final int rows,
        final float cellSizeM,
        final float dimH,
        final float hToe,
        final float sigmaGround,
        final double planeA,
        final double planeB,
        final float objCx,
        final float objCz
    ) {
        if (dimH < 0.12f) {
            return 0.0;
        }
        final int n = cols * rows;
        final float hLo = Math.max(0.18f * dimH, hToe + 2.0f * sigmaGround);
        final float hHi = 0.82f * dimH;

        // 1. Exact Euclidean distance transform d_edge (meters) from every object cell to nearest exterior cell
        final float[] dEdgeM = computeDistanceToExteriorM(objectMask, cols, rows, cellSizeM);

        // Identify rim cells directly bordering exterior (captures vertical structures/cylinders where h jumps to H)
        final boolean[] isRimCell = new boolean[n];
        int interiorFlankCount = 0;
        for (int r = 1; r < rows - 1; r++) {
            for (int c = 1; c < cols - 1; c++) {
                final int idx = r * cols + c;
                if (objectMask[idx] == 0 || observedMask[idx] == 0) {
                    continue;
                }
                final boolean bordersExt =
                    objectMask[idx - 1] == 0 ||
                    objectMask[idx + 1] == 0 ||
                    objectMask[idx - cols] == 0 ||
                    objectMask[idx + cols] == 0;
                isRimCell[idx] = bordersExt;
                if (heights[idx] >= hLo && heights[idx] <= hHi) {
                    interiorFlankCount++;
                }
            }
        }

        // 2. Primary: 16-sector radial profile h(d_edge) Theil-Sen
        @SuppressWarnings("unchecked")
        final ArrayList<float[]>[] sectorSamples = new ArrayList[SECTOR_COUNT];
        for (int r = 1; r < rows - 1; r++) {
            final float wz = originZ + (r + 0.5f) * cellSizeM;
            for (int c = 1; c < cols - 1; c++) {
                final int idx = r * cols + c;
                if (objectMask[idx] == 0 || observedMask[idx] == 0) {
                    continue;
                }
                final float h = heights[idx];
                final boolean inBelt = (h >= hLo && h <= hHi);
                final boolean isVerticalCliffRim = isRimCell[idx] && h >= hLo;
                if (!inBelt && !isVerticalCliffRim) {
                    continue;
                }
                final int s = sectorOf(originX + (c + 0.5f) * cellSizeM - objCx, wz - objCz);
                if (sectorSamples[s] == null) {
                    sectorSamples[s] = new ArrayList<>(16);
                }
                sectorSamples[s].add(new float[] { dEdgeM[idx], h });
            }
        }

        final double[] sectorTheilSenDeg = new double[SECTOR_COUNT];
        int validSectors = 0;
        for (int s = 0; s < SECTOR_COUNT; s++) {
            final ArrayList<float[]> list = sectorSamples[s];
            if (list == null || list.isEmpty()) {
                continue;
            }
            // Radial inward unit direction for sector s -> gravity plane slope component along radius
            final double secAng = Math.toRadians((s + 0.5) * (360.0 / SECTOR_COUNT));
            final double radialPlaneSlope = -(planeA * Math.cos(secAng) + planeB * Math.sin(secAng));

            final ArrayList<Double> pairSlopes = new ArrayList<>(64);
            final int m = list.size();
            // Include pairwise slopes within flank belt
            final int maxPairs = 120;
            final int step = m > 18 ? Math.max(1, m / 16) : 1;
            for (int i = 0; i < m && pairSlopes.size() < maxPairs; i += step) {
                final float di = list.get(i)[0];
                final float hi = list.get(i)[1];
                // Anchor to exterior toe (d_edge = 0, h = 0) when cell is a rim cliff or few interior samples exist
                if (interiorFlankCount < 10 || di <= cellSizeM * 1.6f) {
                    final double dEff = Math.max(0.5 * cellSizeM, di);
                    final double slopeVal = Math.abs((hi / dEff) + radialPlaneSlope);
                    final double deg = Math.min(MAX_SLOPE_CEILING_DEG, Math.toDegrees(Math.atan(slopeVal)));
                    if (deg >= MIN_FLANK_SLOPE_DEG) {
                        pairSlopes.add(deg);
                    }
                }
                for (int j = i + step; j < m && pairSlopes.size() < maxPairs; j += step) {
                    final double dd = list.get(j)[0] - di;
                    if (Math.abs(dd) < cellSizeM * 0.5) {
                        continue;
                    }
                    final double dh = list.get(j)[1] - hi;
                    final double deg = Math.min(
                        MAX_SLOPE_CEILING_DEG,
                        Math.toDegrees(Math.atan(Math.abs((dh / dd) + radialPlaneSlope)))
                    );
                    if (deg >= MIN_FLANK_SLOPE_DEG) {
                        pairSlopes.add(deg);
                    }
                }
            }
            if (!pairSlopes.isEmpty()) {
                final double[] arr = new double[pairSlopes.size()];
                for (int k = 0; k < arr.length; k++) {
                    arr[k] = pairSlopes.get(k);
                }
                sectorTheilSenDeg[validSectors++] = medianDouble(arr, arr.length);
            }
        }

        final double radialSlopeDeg = validSectors >= 4
            ? medianDouble(sectorTheilSenDeg, validSectors)
            : -1.0;

        // 3. Secondary: Gravity-corrected DEM gradient (+planeA, +planeB) with unilateral border differences
        final double[] demSlopes = new double[n];
        int demCount = 0;
        for (int r = 1; r < rows - 1; r++) {
            for (int c = 1; c < cols - 1; c++) {
                final int idx = r * cols + c;
                if (objectMask[idx] == 0 || observedMask[idx] == 0) {
                    continue;
                }
                final float h = heights[idx];
                final boolean inBelt = (h >= hLo && h <= hHi);
                final boolean isVerticalCliffRim = isRimCell[idx] && h >= hLo;
                if (!inBelt && !isVerticalCliffRim) {
                    continue;
                }

                // Compute dh/dx using central diff when both inside, else unilateral diff (including exterior h=0)
                final double dhdx;
                final boolean hasLeft = objectMask[idx - 1] != 0 && observedMask[idx - 1] != 0;
                final boolean hasRight = objectMask[idx + 1] != 0 && observedMask[idx + 1] != 0;
                if (hasLeft && hasRight) {
                    dhdx = (heights[idx + 1] - heights[idx - 1]) / (2.0 * cellSizeM);
                } else if (objectMask[idx - 1] == 0 && !hasRight) {
                    dhdx = h / cellSizeM;
                } else if (objectMask[idx + 1] == 0 && !hasLeft) {
                    dhdx = -h / cellSizeM;
                } else if (objectMask[idx - 1] == 0) {
                    final double cliffX = h / cellSizeM;
                    final double inX = (heights[idx + 1] - h) / cellSizeM;
                    dhdx = Math.abs(cliffX) >= Math.abs(inX) ? cliffX : inX;
                } else if (objectMask[idx + 1] == 0) {
                    final double cliffX = -h / cellSizeM;
                    final double inX = (h - heights[idx - 1]) / cellSizeM;
                    dhdx = Math.abs(cliffX) >= Math.abs(inX) ? cliffX : inX;
                } else if (hasRight) {
                    dhdx = (heights[idx + 1] - h) / cellSizeM;
                } else if (hasLeft) {
                    dhdx = (h - heights[idx - 1]) / cellSizeM;
                } else {
                    dhdx = 0.0;
                }

                final double dhdz;
                final boolean hasUp = objectMask[idx - cols] != 0 && observedMask[idx - cols] != 0;
                final boolean hasDn = objectMask[idx + cols] != 0 && observedMask[idx + cols] != 0;
                if (hasUp && hasDn) {
                    dhdz = (heights[idx + cols] - heights[idx - cols]) / (2.0 * cellSizeM);
                } else if (objectMask[idx - cols] == 0 && !hasDn) {
                    dhdz = h / cellSizeM;
                } else if (objectMask[idx + cols] == 0 && !hasUp) {
                    dhdz = -h / cellSizeM;
                } else if (objectMask[idx - cols] == 0) {
                    final double cliffZ = h / cellSizeM;
                    final double inZ = (heights[idx + cols] - h) / cellSizeM;
                    dhdz = Math.abs(cliffZ) >= Math.abs(inZ) ? cliffZ : inZ;
                } else if (objectMask[idx + cols] == 0) {
                    final double cliffZ = -h / cellSizeM;
                    final double inZ = (h - heights[idx - cols]) / cellSizeM;
                    dhdz = Math.abs(cliffZ) >= Math.abs(inZ) ? cliffZ : inZ;
                } else if (hasDn) {
                    dhdz = (heights[idx + cols] - h) / cellSizeM;
                } else if (hasUp) {
                    dhdz = (h - heights[idx - cols]) / cellSizeM;
                } else {
                    dhdz = 0.0;
                }

                // True world gradient relative to +Y gravity: add ground plane slopes +planeA, +planeB
                final double grad = Math.hypot(dhdx + planeA, dhdz + planeB);
                final double deg = Math.min(MAX_SLOPE_CEILING_DEG, Math.toDegrees(Math.atan(grad)));
                if (deg >= MIN_FLANK_SLOPE_DEG) {
                    demSlopes[demCount++] = deg;
                }
            }
        }
        final double demSlopeDeg = demCount > 0 ? medianDouble(demSlopes, demCount) : -1.0;

        if (radialSlopeDeg > 0.0 && demSlopeDeg > 0.0) {
            // Primary radial Theil-Sen; if object is a sheer vertical rim with few interior flank cells, honor steeper rim
            if (interiorFlankCount < 10) {
                return Math.min(MAX_SLOPE_CEILING_DEG, Math.max(radialSlopeDeg, demSlopeDeg));
            }
            return Math.min(MAX_SLOPE_CEILING_DEG, radialSlopeDeg);
        }
        if (radialSlopeDeg > 0.0) {
            return Math.min(MAX_SLOPE_CEILING_DEG, radialSlopeDeg);
        }
        if (demSlopeDeg > 0.0) {
            return Math.min(MAX_SLOPE_CEILING_DEG, demSlopeDeg);
        }
        return 0.0;
    }

    /**
     * Exact Euclidean distance (meters) from each interior object cell to the nearest exterior cell
     * using two-pass Chamfer-3-4 / exact boundary-seeded transform (fast on <= 64x64 grid).
     */
    private static float[] computeDistanceToExteriorM(
        final byte[] objectMask,
        final int cols,
        final int rows,
        final float cellSizeM
    ) {
        final int n = cols * rows;
        final float[] dist = new float[n];
        final float inf = 1e6f;
        for (int i = 0; i < n; i++) {
            dist[i] = objectMask[i] == 0 ? 0.0f : inf;
        }
        final float dOrtho = cellSizeM;
        final float dDiag = cellSizeM * 1.4142135f;

        // Forward pass
        for (int r = 0; r < rows; r++) {
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                float best = dist[idx];
                if (best == 0.0f) continue;
                if (r > 0) best = Math.min(best, dist[idx - cols] + dOrtho);
                if (c > 0) best = Math.min(best, dist[idx - 1] + dOrtho);
                if (r > 0 && c > 0) best = Math.min(best, dist[idx - cols - 1] + dDiag);
                if (r > 0 && c + 1 < cols) best = Math.min(best, dist[idx - cols + 1] + dDiag);
                dist[idx] = best;
            }
        }
        // Backward pass
        for (int r = rows - 1; r >= 0; r--) {
            for (int c = cols - 1; c >= 0; c--) {
                final int idx = r * cols + c;
                float best = dist[idx];
                if (best == 0.0f) continue;
                if (r + 1 < rows) best = Math.min(best, dist[idx + cols] + dOrtho);
                if (c + 1 < cols) best = Math.min(best, dist[idx + 1] + dOrtho);
                if (r + 1 < rows && c + 1 < cols) best = Math.min(best, dist[idx + cols + 1] + dDiag);
                if (r + 1 < rows && c > 0) best = Math.min(best, dist[idx + cols - 1] + dDiag);
                dist[idx] = best;
            }
        }
        return dist;
    }

    private static boolean[] computeToeSectorAnchored(
        final List<float[]> groundSamples,
        final List<float[]> points,
        final float cx,
        final float cz,
        final double planeA,
        final double planeB,
        final double planeD,
        final boolean hasExplicitPadRef
    ) {
        final boolean[] anchored = new boolean[SECTOR_COUNT];
        if (hasExplicitPadRef) {
            Arrays.fill(anchored, true);
            return anchored;
        }
        for (float[] g : groundSamples) {
            final int s = sectorOf(g[0] - cx, g[2] - cz);
            anchored[s] = true;
        }
        for (float[] p : points) {
            final double gy = planeA * p[0] + planeB * p[2] + planeD;
            if (Math.abs(p[1] - gy) <= 0.12) {
                final int s = sectorOf(p[0] - cx, p[2] - cz);
                anchored[s] = true;
            }
        }
        return anchored;
    }

    private static String detectWallConfinement(
        final List<float[]> points,
        final double arcSpanDeg,
        final double planeA,
        final double planeB,
        final double planeD
    ) {
        if (arcSpanDeg >= 260.0 || points.size() < 40) {
            return "NONE";
        }
        final List<float[]> highPts = new ArrayList<>();
        for (float[] p : points) {
            final double h = p[1] - (planeA * p[0] + planeB * p[2] + planeD);
            if (h > 0.50) {
                highPts.add(p);
            }
        }
        if (highPts.size() < 20) {
            return arcSpanDeg < 210.0 ? "SINGLE_WALL" : "NONE";
        }
        int bestVerticalInliers = 0;
        final int n = highPts.size();
        long rng = 0x123456789ABCDEFL;
        for (int t = 0; t < 40; t++) {
            rng = (rng * 25214903917L + 11L) & ((1L << 48) - 1L);
            final float[] p0 = highPts.get((int) (rng % n));
            rng = (rng * 25214903917L + 11L) & ((1L << 48) - 1L);
            final float[] p1 = highPts.get((int) (rng % n));
            rng = (rng * 25214903917L + 11L) & ((1L << 48) - 1L);
            final float[] p2 = highPts.get((int) (rng % n));

            final double ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
            final double vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
            final double nx = uy * vz - uz * vy;
            final double ny = uz * vx - ux * vz;
            final double nz = ux * vy - uy * vx;
            final double norm = Math.sqrt(nx * nx + ny * ny + nz * nz);
            if (norm < 1e-4) continue;
            final double unitNy = Math.abs(ny / norm);
            if (unitNy >= 0.15) continue;

            final double unx = nx / norm, uny = ny / norm, unz = nz / norm;
            final double dist0 = unx * p0[0] + uny * p0[1] + unz * p0[2];
            int inliers = 0;
            for (float[] q : highPts) {
                final double err = Math.abs(unx * q[0] + uny * q[1] + unz * q[2] - dist0);
                if (err <= 0.08) inliers++;
            }
            if (inliers > bestVerticalInliers) {
                bestVerticalInliers = inliers;
            }
        }
        if (bestVerticalInliers >= (highPts.size() * 25) / 100) {
            return arcSpanDeg < 150.0 ? "BUNKER_3_WALLS" : "SINGLE_WALL";
        }
        return "NONE";
    }

    private static LocalPreviewMesh buildLocalPreviewMesh(
        final float originX,
        final float originZ,
        final float cellSizeM,
        final int cols,
        final int rows,
        final float[] heights,
        final byte[] observedMask,
        final byte[] footprintMask,
        final double planeA,
        final double planeB,
        final double planeD,
        final float groundSlopeDeg,
        final float volumeM3,
        final float maxHeightM
    ) {
        // Crop strictly to active footprint bbox (+/- 1 cell margin) BEFORE downsampling stride
        int minActiveC = cols;
        int maxActiveC = -1;
        int minActiveR = rows;
        int maxActiveR = -1;
        for (int r = 0; r < rows; r++) {
            final int rowOff = r * cols;
            for (int c = 0; c < cols; c++) {
                if (footprintMask[rowOff + c] != 0) {
                    if (c < minActiveC) minActiveC = c;
                    if (c > maxActiveC) maxActiveC = c;
                    if (r < minActiveR) minActiveR = r;
                    if (r > maxActiveR) maxActiveR = r;
                }
            }
        }
        final int cropMinC = (minActiveC <= maxActiveC) ? Math.max(0, minActiveC - 1) : 0;
        final int cropMaxC = (minActiveC <= maxActiveC) ? Math.min(cols - 1, maxActiveC + 1) : Math.max(0, cols - 1);
        final int cropMinR = (minActiveR <= maxActiveR) ? Math.max(0, minActiveR - 1) : 0;
        final int cropMaxR = (minActiveR <= maxActiveR) ? Math.min(rows - 1, maxActiveR + 1) : Math.max(0, rows - 1);
        final int cropCols = Math.max(1, cropMaxC - cropMinC + 1);
        final int cropRows = Math.max(1, cropMaxR - cropMinR + 1);

        final int stride = Math.max(1, (int) Math.ceil(Math.max(cropCols, cropRows) / (double) PREVIEW_MAX_DIM));
        final int pCols = Math.max(2, (cropCols + stride - 1) / stride);
        final int pRows = Math.max(2, (cropRows + stride - 1) / stride);
        final float pOriginX = originX + cropMinC * cellSizeM;
        final float pOriginZ = originZ + cropMinR * cellSizeM;
        final float[] pHeights = new float[pCols * pRows];
        final byte[] pObs = new byte[pCols * pRows];
        final byte[] pConf = new byte[pCols * pRows];

        for (int pr = 0; pr < pRows; pr++) {
            final int r0 = cropMinR + pr * stride;
            final int r1 = Math.min(cropMaxR + 1, r0 + stride);
            for (int pc = 0; pc < pCols; pc++) {
                final int c0 = cropMinC + pc * stride;
                final int c1 = Math.min(cropMaxC + 1, c0 + stride);
                final int spanR = Math.max(0, r1 - r0);
                final int spanC = Math.max(0, c1 - c0);
                final int totalSubcells = Math.max(1, spanR * spanC);
                float sumActiveH = 0.0f;
                int activeCount = 0;
                boolean anyObsActive = false;
                for (int r = r0; r < r1; r++) {
                    for (int c = c0; c < c1; c++) {
                        final int idx = r * cols + c;
                        if (footprintMask[idx] != 0) {
                            sumActiveH += heights[idx];
                            activeCount++;
                            if (observedMask[idx] != 0) {
                                anyObsActive = true;
                            }
                        }
                    }
                }
                final int pIdx = pr * pCols + pc;
                // Average ONLY active footprint cells and activate macro-cell only if activeCount >= totalSubcells / 2
                if (activeCount > 0 && activeCount * 2 >= totalSubcells) {
                    final float avgH = Math.round((sumActiveH / activeCount) * 1000.0f) / 1000.0f;
                    pHeights[pIdx] = avgH;
                    pObs[pIdx] = anyObsActive ? (byte) 1 : (byte) 0;
                    if (anyObsActive) {
                        pConf[pIdx] = 2; // directly observed
                    } else if (avgH > 1e-4f) {
                        pConf[pIdx] = 1; // interpolated inside footprint
                    } else {
                        pConf[pIdx] = 0;
                    }
                } else {
                    pHeights[pIdx] = 0.0f;
                    pObs[pIdx] = 0;
                    pConf[pIdx] = 0;
                }
            }
        }
        return new LocalPreviewMesh(
            pOriginX,
            pOriginZ,
            cellSizeM * stride,
            pCols,
            pRows,
            pHeights,
            pObs,
            pConf,
            planeA,
            planeB,
            planeD,
            groundSlopeDeg,
            volumeM3,
            maxHeightM
        );
    }

    private static List<float[]> buildStratifiedCloud(
        final float originX,
        final float originZ,
        final float cellSizeM,
        final int cols,
        final int rows,
        final float[] heights,
        final byte[] footprintMask,
        final double planeA,
        final double planeB,
        final double planeD,
        final List<float[]> rawPoints,
        final List<float[]> filteredGround,
        final float walkCx,
        final float walkCz,
        final float anchorX,
        final float anchorZ,
        final float[] sectorFence,
        final boolean hasWalkFence,
        final boolean isClosedWalkFence,
        final float fallbackRadiusM
    ) {
        final List<float[]> out = new ArrayList<>(Math.min(6000, cols * rows + 512));
        for (int r = 0; r < rows; r++) {
            final float wz = originZ + (r + 0.5f) * cellSizeM;
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                if (footprintMask[idx] == 0) continue;
                final float wx = originX + (c + 0.5f) * cellSizeM;
                final float wy = (float) (planeA * wx + planeB * wz + planeD + heights[idx]);
                out.add(new float[] { wx, wy, wz });
            }
        }

        // Etapa C (Offline <-> Cloud parity): include immediate 1-cell perimeter toe-line ground collar
        // plus nearby filtered ground samples inside the Walk-Ring fence so TS ground-plane fitting has zero slope bias.
        final List<float[]> collarPts = new ArrayList<>(256);
        for (int r = 0; r < rows; r++) {
            final float wz = originZ + (r + 0.5f) * cellSizeM;
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                if (footprintMask[idx] != 0) continue;
                boolean bordersFootprint = false;
                for (int dr = -1; dr <= 1 && !bordersFootprint; dr++) {
                    final int nr = r + dr;
                    if (nr < 0 || nr >= rows) continue;
                    for (int dc = -1; dc <= 1; dc++) {
                        if (dr == 0 && dc == 0) continue;
                        final int nc = c + dc;
                        if (nc < 0 || nc >= cols) continue;
                        if (footprintMask[nr * cols + nc] != 0) {
                            bordersFootprint = true;
                            break;
                        }
                    }
                }
                if (bordersFootprint && isPointInsideWalkFence(
                    originX + (c + 0.5f) * cellSizeM, wz,
                    walkCx, walkCz, anchorX, anchorZ,
                    sectorFence, hasWalkFence, isClosedWalkFence,
                    fallbackRadiusM, 0.5f * cellSizeM
                )) {
                    final float wx = originX + (c + 0.5f) * cellSizeM;
                    final float wy = (float) (planeA * wx + planeB * wz + planeD);
                    collarPts.add(new float[] { wx, wy, wz });
                }
            }
        }
        final int maxCollar = Math.min(320, Math.max(48, 4000 - out.size()));
        if (!collarPts.isEmpty() && out.size() < 4000) {
            final int cStep = Math.max(1, collarPts.size() / Math.max(1, maxCollar));
            for (int i = 0; i < collarPts.size() && out.size() < 4000; i += cStep) {
                out.add(collarPts.get(i));
            }
        }

        if (filteredGround != null && !filteredGround.isEmpty() && out.size() < 3850) {
            final List<float[]> nearToeGround = new ArrayList<>(128);
            for (float[] g : filteredGround) {
                if (g == null || g.length < 3) continue;
                if (!isPointInsideWalkFence(
                    g[0], g[2], walkCx, walkCz, anchorX, anchorZ,
                    sectorFence, hasWalkFence, isClosedWalkFence,
                    fallbackRadiusM, 0.0f
                )) {
                    continue;
                }
                final int col = (int) Math.floor((g[0] - originX) / cellSizeM);
                final int row = (int) Math.floor((g[2] - originZ) / cellSizeM);
                if (col >= 0 && col < cols && row >= 0 && row < rows && footprintMask[row * cols + col] != 0) {
                    continue;
                }
                nearToeGround.add(new float[] { g[0], g[1], g[2] });
            }
            if (!nearToeGround.isEmpty()) {
                final int maxGround = Math.min(200, Math.max(0, 4000 - out.size()));
                final int gStep = Math.max(1, nearToeGround.size() / Math.max(1, maxGround));
                for (int i = 0; i < nearToeGround.size() && out.size() < 4000; i += gStep) {
                    out.add(nearToeGround.get(i));
                }
            }
        }

        // Supplement strictly with non-outlier raw points falling inside the segmented object footprint
        final float maxRawOvershootM = Math.max(0.25f, 0.50f * cellSizeM);
        if (out.size() < 3500 && !rawPoints.isEmpty()) {
            final int budget = 4000 - out.size();
            final int step = Math.max(1, rawPoints.size() / Math.max(1, budget));
            for (int i = 0; i < rawPoints.size() && out.size() < 4000; i += step) {
                final float[] p = rawPoints.get(i);
                final int col = (int) Math.floor((p[0] - originX) / cellSizeM);
                final int row = (int) Math.floor((p[2] - originZ) / cellSizeM);
                if (col >= 0 && col < cols && row >= 0 && row < rows) {
                    final int idx = row * cols + col;
                    if (footprintMask[idx] != 0) {
                        final double gy = planeA * p[0] + planeB * p[2] + planeD;
                        final float relH = (float) (p[1] - gy);
                        if (relH >= -0.15f && relH <= heights[idx] + maxRawOvershootM) {
                            out.add(new float[] { p[0], p[1], p[2] });
                        }
                    }
                }
            }
        }
        return out;
    }

    /**
     * Builds GLES 2.0 vertex arrays for the pure-3D topographic HUD overlay (zero solid fills/skirts):
     * steep-slope (> 38 deg) exception points (#C68346), light DEM wireframe + adaptive contours (#00AEEF),
     * unobserved interior gap wireframes (#C68346), and anchored vs open perimeter toe segments.
     */
    private static LiveOverlaySnapshot buildLiveOverlaySnapshot(
        final float originX,
        final float originZ,
        final float cellSizeM,
        final int cols,
        final int rows,
        final float[] heights,
        final byte[] observedMask,
        final byte[] footprintMask,
        final int[] obsCount,
        final double planeA,
        final double planeB,
        final double planeD,
        final boolean[] toeSectorAnchored,
        final float cx,
        final float cy,
        final float cz,
        final float estDiameterM,
        final float estHeightM,
        final float estVolumeM3
    ) {
        // Compute active footprint bounding box first so stride focuses purely on active cells
        int minActiveC = cols;
        int maxActiveC = -1;
        int minActiveR = rows;
        int maxActiveR = -1;
        for (int r = 0; r < rows; r++) {
            final int rowOff = r * cols;
            for (int c = 0; c < cols; c++) {
                if (footprintMask[rowOff + c] != 0) {
                    if (c < minActiveC) minActiveC = c;
                    if (c > maxActiveC) maxActiveC = c;
                    if (r < minActiveR) minActiveR = r;
                    if (r > maxActiveR) maxActiveR = r;
                }
            }
        }

        final ArrayList<Float> steepPts = new ArrayList<>(1024);
        final ArrayList<Float> gapLines = new ArrayList<>(1024);
        final ArrayList<Float> contourLines = new ArrayList<>(2048);
        final ArrayList<Float> crownPts = new ArrayList<>(96);
        final ArrayList<Float> toePts = new ArrayList<>(96);

        final float crownThreshold = estHeightM * 0.80f;
        final float steepSlopeTan = (float) Math.tan(Math.toRadians(38.0));
        final float contourStepM = estHeightM < 1.2f ? 0.15f : (estHeightM < 4.0f ? 0.40f : 1.0f);

        if (minActiveC <= maxActiveC && minActiveR <= maxActiveR) {
            final int activeSpanC = maxActiveC - minActiveC + 1;
            final int activeSpanR = maxActiveR - minActiveR + 1;
            final int stride = Math.max(1, (int) Math.ceil(Math.max(activeSpanC, activeSpanR) / 24.0));

            // 1. Steep-slope (> 38 deg) ANSI/ISA-101 exception points over observed footprint cells
            final int steepStep = Math.max(1, (int) Math.ceil(Math.max(activeSpanC, activeSpanR) / 48.0));
            for (int r = Math.max(1, minActiveR); r <= Math.min(rows - 2, maxActiveR) && steepPts.size() + 3 <= 6144; r += steepStep) {
                final float wz = originZ + (r + 0.5f) * cellSizeM;
                for (int c = Math.max(1, minActiveC); c <= Math.min(cols - 2, maxActiveC) && steepPts.size() + 3 <= 6144; c += steepStep) {
                    final int idx = r * cols + c;
                    if (footprintMask[idx] == 0 || observedMask[idx] == 0 || heights[idx] <= 0.03f) {
                        continue;
                    }
                    final float dhDx = (heights[idx + 1] - heights[idx - 1]) / (2.0f * cellSizeM);
                    final float dhDz = (heights[idx + cols] - heights[idx - cols]) / (2.0f * cellSizeM);
                    final float slopeTan = (float) Math.hypot(dhDx + planeA, dhDz + planeB);
                    if (slopeTan > steepSlopeTan) {
                        final float wx = originX + (c + 0.5f) * cellSizeM;
                        final float wy = (float) (planeA * wx + planeB * wz + planeD + heights[idx]) + 0.015f;
                        addPt(steepPts, wx, wy, wz);
                    }
                }
            }

            // 2. Light topographic DEM wireframe + scale-adaptive Marching-Squares contour lines (zero solid fills)
            final int maxContourFloats = 18000;
            final int maxGapFloats = 9000;
            for (int r = minActiveR; r + stride <= maxActiveR; r += stride) {
                for (int c = minActiveC; c + stride <= maxActiveC; c += stride) {
                    final int i00 = r * cols + c;
                    final int i10 = r * cols + (c + stride);
                    final int i01 = (r + stride) * cols + c;
                    final int i11 = (r + stride) * cols + (c + stride);
                    final boolean allFourActive =
                        footprintMask[i00] != 0 &&
                        footprintMask[i10] != 0 &&
                        footprintMask[i01] != 0 &&
                        footprintMask[i11] != 0;
                    if (!allFourActive) {
                        continue;
                    }
                    final float x0 = originX + (c + 0.5f) * cellSizeM;
                    final float x1 = originX + (c + stride + 0.5f) * cellSizeM;
                    final float z0 = originZ + (r + 0.5f) * cellSizeM;
                    final float z1 = originZ + (r + stride + 0.5f) * cellSizeM;

                    final float y00 = (float) (planeA * x0 + planeB * z0 + planeD + heights[i00]);
                    final float y10 = (float) (planeA * x1 + planeB * z0 + planeD + heights[i10]);
                    final float y01 = (float) (planeA * x0 + planeB * z1 + planeD + heights[i01]);
                    final float y11 = (float) (planeA * x1 + planeB * z1 + planeD + heights[i11]);

                    final boolean verified =
                        observedMask[i00] != 0 &&
                        observedMask[i10] != 0 &&
                        observedMask[i01] != 0 &&
                        observedMask[i11] != 0 &&
                        (obsCount[i00] + obsCount[i10] + obsCount[i01] + obsCount[i11]) >= 4;

                    if (verified) {
                        if (contourLines.size() + 12 <= maxContourFloats) {
                            addPt(contourLines, x0, y00, z0);
                            addPt(contourLines, x1, y10, z0);
                            addPt(contourLines, x0, y00, z0);
                            addPt(contourLines, x0, y01, z1);
                        }
                    } else if (gapLines.size() + 12 <= maxGapFloats) {
                        addPt(gapLines, x0, y00, z0);
                        addPt(gapLines, x1, y10, z0);
                        addPt(gapLines, x0, y00, z0);
                        addPt(gapLines, x0, y01, z1);
                    }

                    // Scale-adaptive Marching-Squares contour lines inside active quads
                    if (contourLines.size() + 6 <= maxContourFloats) {
                        final float h00 = heights[i00];
                        final float h10 = heights[i10];
                        final float h01 = heights[i01];
                        final float h11 = heights[i11];
                        final float hMin = Math.min(Math.min(h00, h10), Math.min(h01, h11));
                        final float hMax = Math.max(Math.max(h00, h10), Math.max(h01, h11));
                        final int kStart = (int) Math.floor(hMin / contourStepM) + 1;
                        final int kEnd = (int) Math.floor(hMax / contourStepM);
                        for (int k = kStart; k <= kEnd && contourLines.size() + 6 <= maxContourFloats; k++) {
                            final float level = k * contourStepM;
                            emitMarchingSquaresContour(
                                contourLines,
                                level,
                                x0, x1, z0, z1,
                                h00, h10, h01, h11,
                                planeA, planeB, planeD
                            );
                        }
                    }

                    if (heights[i00] >= crownThreshold && crownPts.size() < 96) {
                        addPt(crownPts, x0, y00, z0);
                    }
                }
            }
        }

        // Toe perimeter ring: radial p90 per populated sector, omitting empty sectors (never fallbackR spikes)
        @SuppressWarnings("unchecked")
        final ArrayList<float[]>[] sectorFootprint = new ArrayList[SECTOR_COUNT];
        for (int r = 0; r < rows; r++) {
            final float wz = originZ + (r + 0.5f) * cellSizeM;
            for (int c = 0; c < cols; c++) {
                final int idx = r * cols + c;
                if (footprintMask[idx] == 0) continue;
                final float wx = originX + (c + 0.5f) * cellSizeM;
                final float d = (float) Math.hypot(wx - cx, wz - cz);
                final int s = sectorOf(wx - cx, wz - cz);
                if (sectorFootprint[s] == null) {
                    sectorFootprint[s] = new ArrayList<>(8);
                }
                sectorFootprint[s].add(new float[] { d, wx, wz });
            }
        }

        final float[] sectorToeX = new float[SECTOR_COUNT];
        final float[] sectorToeZ = new float[SECTOR_COUNT];
        final boolean[] sectorHasToe = new boolean[SECTOR_COUNT];
        final ArrayList<Float> toeAnchored = new ArrayList<>(128);
        final ArrayList<Float> toeOpen = new ArrayList<>(128);

        for (int s = 0; s < SECTOR_COUNT; s++) {
            final ArrayList<float[]> list = sectorFootprint[s];
            if (list == null || list.isEmpty()) {
                continue;
            }
            list.sort((a, b) -> Float.compare(a[0], b[0]));
            final int p90Idx = Math.min(list.size() - 1, (int) Math.floor((list.size() - 1) * 0.90));
            final float[] chosen = list.get(p90Idx);
            sectorHasToe[s] = true;
            sectorToeX[s] = chosen[1];
            sectorToeZ[s] = chosen[2];
            final float ty = (float) (planeA * chosen[1] + planeB * chosen[2] + planeD) + 0.02f;
            addPt(toePts, chosen[1], ty, chosen[2]);
        }

        for (int s = 0; s < SECTOR_COUNT; s++) {
            if (!sectorHasToe[s]) {
                continue;
            }
            // Connect to the next populated sector within <= 2 sector steps (never bridge wide empty gaps)
            int next = -1;
            for (int step = 1; step <= 2; step++) {
                final int cand = (s + step) % SECTOR_COUNT;
                if (sectorHasToe[cand]) {
                    next = cand;
                    break;
                }
            }
            if (next < 0 || next == s) {
                continue;
            }
            final float y0 = (float) (planeA * sectorToeX[s] + planeB * sectorToeZ[s] + planeD) + 0.02f;
            final float y1 = (float) (planeA * sectorToeX[next] + planeB * sectorToeZ[next] + planeD) + 0.02f;
            final ArrayList<Float> target = (toeSectorAnchored[s] && toeSectorAnchored[next]) ? toeAnchored : toeOpen;
            addPt(target, sectorToeX[s], y0, sectorToeZ[s]);
            addPt(target, sectorToeX[next], y1, sectorToeZ[next]);
        }

        return new LiveOverlaySnapshot(
            toFloatArray(steepPts),
            toFloatArray(gapLines),
            toFloatArray(contourLines),
            toFloatArray(toeAnchored),
            toFloatArray(toeOpen),
            toFloatArray(crownPts),
            toFloatArray(toePts),
            cx, cy, cz,
            estDiameterM,
            estHeightM,
            estVolumeM3
        );
    }

    private static void addPt(final ArrayList<Float> dst, final float x, final float y, final float z) {
        dst.add(x);
        dst.add(y);
        dst.add(z);
    }

    /**
     * Robust cell p50 median aggregator:
     * - If bimodal (count >= 4 and p85 - p25 > 0.80 m), isolates the lower cluster to crush sky spikes.
     * - Otherwise prunes upper outliers > med + max(0.25 m, 2.0 * MAD) and returns p50.
     */
    private static float computeRobustCellP50(final float[] sorted) {
        final int n = sorted.length;
        if (n == 0) {
            return 0.0f;
        }
        if (n == 1) {
            return sorted[0];
        }
        int cleanLen = n;
        if (n >= 4) {
            final float p25 = percentileSorted(sorted, n, 0.25);
            final float p85 = percentileSorted(sorted, n, 0.85);
            if ((p85 - p25) > 0.80f) {
                int bestGapIdx = -1;
                float bestGap = 0.0f;
                for (int i = 0; i < n - 1; i++) {
                    final float gap = sorted[i + 1] - sorted[i];
                    if (gap > bestGap) {
                        bestGap = gap;
                        bestGapIdx = i;
                    }
                }
                final int lowLen = (bestGapIdx >= 0 && bestGap >= 0.35f)
                    ? (bestGapIdx + 1)
                    : Math.max(1, n / 2);
                if (lowLen >= 4) {
                    final float lowMed = percentileSorted(sorted, lowLen, 0.50);
                    final float[] lowDevs = new float[lowLen];
                    for (int i = 0; i < lowLen; i++) {
                        lowDevs[i] = Math.abs(sorted[i] - lowMed);
                    }
                    Arrays.sort(lowDevs);
                    final float lowMad = Math.max(percentileSorted(lowDevs, lowLen, 0.50), 0.015f);
                    final float lowFence = lowMed + Math.max(0.25f, 2.0f * lowMad);
                    int lowClean = lowLen;
                    while (lowClean > 1 && sorted[lowClean - 1] > lowFence) {
                        lowClean--;
                    }
                    return percentileSorted(sorted, lowClean, 0.50);
                }
                return percentileSorted(sorted, lowLen, 0.50);
            }

            final float med = percentileSorted(sorted, n, 0.50);
            final float[] devs = new float[n];
            for (int i = 0; i < n; i++) {
                devs[i] = Math.abs(sorted[i] - med);
            }
            Arrays.sort(devs);
            final float mad = Math.max(percentileSorted(devs, n, 0.50), 0.015f);
            final float upperFence = med + Math.max(0.25f, 2.0f * mad);
            while (cleanLen > 1 && sorted[cleanLen - 1] > upperFence) {
                cleanLen--;
            }
        }
        return percentileSorted(sorted, cleanLen, 0.50);
    }

    /**
     * 3x3 spatial despiking pass on observed heights before hole filling, volume, dimH, slope, and HUD overlay:
     * any observed cell exceeding its valid observed 8-neighbor median by > max(0.45 m, cellSizeM * tan(55 deg))
     * is smoothly clamped to neighborMedian + max(0.20 m, 0.35 * cellSizeM).
     */
    private static void despikeSpatial3x3(
        final float[] heights,
        final byte[] observedMask,
        final byte[] footprintMask,
        final int cols,
        final int rows,
        final float cellSizeM
    ) {
        final int cellCount = cols * rows;
        final float[] orig = Arrays.copyOf(heights, cellCount);
        final float[] nbrs = new float[8];
        final float spikeDelta = Math.max(0.45f, cellSizeM * (float) Math.tan(Math.toRadians(55.0)));
        final float capMargin = Math.max(0.20f, 0.35f * cellSizeM);

        for (int r = 0; r < rows; r++) {
            final int rowOff = r * cols;
            for (int c = 0; c < cols; c++) {
                final int idx = rowOff + c;
                if (footprintMask[idx] == 0 || observedMask[idx] == 0 || orig[idx] <= 0.0f) {
                    continue;
                }
                int nCount = 0;
                for (int dr = -1; dr <= 1; dr++) {
                    final int nr = r + dr;
                    if (nr < 0 || nr >= rows) {
                        continue;
                    }
                    final int nRowOff = nr * cols;
                    for (int dc = -1; dc <= 1; dc++) {
                        if (dr == 0 && dc == 0) {
                            continue;
                        }
                        final int nc = c + dc;
                        if (nc < 0 || nc >= cols) {
                            continue;
                        }
                        final int nIdx = nRowOff + nc;
                        if (observedMask[nIdx] != 0 && orig[nIdx] > 0.0f) {
                            nbrs[nCount++] = orig[nIdx];
                        }
                    }
                }
                if (nCount >= 2) {
                    Arrays.sort(nbrs, 0, nCount);
                    final float neighborMedian = percentileSorted(nbrs, nCount, 0.50);
                    if ((orig[idx] - neighborMedian) > spikeDelta) {
                        heights[idx] = neighborMedian + capMargin;
                    }
                }
            }
        }
    }

    private static float percentileSorted(final float[] sorted, final int len, final double p) {
        if (len <= 0) {
            return 0.0f;
        }
        if (len == 1) {
            return sorted[0];
        }
        final double idx = p * (len - 1);
        final int lo = Math.max(0, Math.min(len - 1, (int) Math.floor(idx)));
        final int hi = Math.min(len - 1, lo + 1);
        final double frac = idx - lo;
        return (float) (sorted[lo] + (sorted[hi] - sorted[lo]) * frac);
    }

    private static void emitMarchingSquaresContour(
        final ArrayList<Float> contourLines,
        final float level,
        final float x0,
        final float x1,
        final float z0,
        final float z1,
        final float h00,
        final float h10,
        final float h01,
        final float h11,
        final double planeA,
        final double planeB,
        final double planeD
    ) {
        final float[] pts = new float[8]; // up to 4 edge intersections (x, z)
        int count = 0;
        if ((h00 < level) != (h10 < level)) {
            final float t = (level - h00) / (h10 - h00);
            pts[count * 2] = x0 + t * (x1 - x0);
            pts[count * 2 + 1] = z0;
            count++;
        }
        if ((h10 < level) != (h11 < level)) {
            final float t = (level - h10) / (h11 - h10);
            pts[count * 2] = x1;
            pts[count * 2 + 1] = z0 + t * (z1 - z0);
            count++;
        }
        if ((h01 < level) != (h11 < level)) {
            final float t = (level - h01) / (h11 - h01);
            pts[count * 2] = x0 + t * (x1 - x0);
            pts[count * 2 + 1] = z1;
            count++;
        }
        if ((h00 < level) != (h01 < level)) {
            final float t = (level - h00) / (h01 - h00);
            pts[count * 2] = x0;
            pts[count * 2 + 1] = z0 + t * (z1 - z0);
            count++;
        }
        if (count >= 2) {
            final float ax = pts[0], az = pts[1];
            final float bx = pts[2], bz = pts[3];
            final float ay = (float) (planeA * ax + planeB * az + planeD + level) + 0.01f;
            final float by = (float) (planeA * bx + planeB * bz + planeD + level) + 0.01f;
            addPt(contourLines, ax, ay, az);
            addPt(contourLines, bx, by, bz);
        }
    }

    private static float[] toFloatArray(final ArrayList<Float> list) {
        final float[] arr = new float[list.size()];
        for (int i = 0; i < list.size(); i++) {
            arr[i] = list.get(i);
        }
        return arr;
    }

    private static int sectorOf(final double dx, final double dz) {
        double deg = Math.toDegrees(Math.atan2(dz, dx));
        if (deg < 0.0) deg += 360.0;
        return Math.min(SECTOR_COUNT - 1, Math.max(0, (int) Math.floor(deg / (360.0 / SECTOR_COUNT))));
    }

    private static float computeMedianCamY(final List<WalkPose> poses) {
        if (poses.isEmpty()) return 1.5f;
        final float[] ys = new float[poses.size()];
        for (int i = 0; i < poses.size(); i++) {
            ys[i] = poses.get(i).y;
        }
        Arrays.sort(ys);
        return ys[ys.length / 2];
    }

    private static float computeWalkRingMedianRadius(final List<WalkPose> poses, final float cx, final float cz) {
        if (poses.isEmpty()) return 0.0f;
        final float[] rs = new float[poses.size()];
        for (int i = 0; i < poses.size(); i++) {
            rs[i] = (float) Math.hypot(poses.get(i).x - cx, poses.get(i).z - cz);
        }
        Arrays.sort(rs);
        return rs[rs.length / 2];
    }

    private static double computeWalkArcSpanDeg(final List<WalkPose> poses, final float cx, final float cz) {
        if (poses.size() < 2) return 0.0;
        final boolean[] visited = new boolean[SECTOR_COUNT];
        int covered = 0;
        for (WalkPose wp : poses) {
            final int s = sectorOf(wp.x - cx, wp.z - cz);
            if (!visited[s]) {
                visited[s] = true;
                covered++;
            }
        }
        return (covered / (double) SECTOR_COUNT) * 360.0;
    }

    private static boolean computeLoopClosed(
        final List<WalkPose> poses,
        final float cx,
        final float cz,
        final double arcSpanDeg
    ) {
        if (poses.size() < 6 || arcSpanDeg < 270.0) {
            return false;
        }
        final WalkPose first = poses.get(0);
        final WalkPose last = poses.get(poses.size() - 1);
        final double endDist = Math.hypot(last.x - first.x, last.z - first.z);
        final float medR = computeWalkRingMedianRadius(poses, cx, cz);
        return arcSpanDeg >= 315.0 || endDist <= Math.max(1.2, medR * 0.45);
    }

    private static double estimateWalkLoopDriftPct(final List<WalkPose> poses, final boolean loopClosed) {
        if (poses.size() < 6) {
            return 2.5;
        }
        double perimeter = 0.0;
        for (int i = 1; i < poses.size(); i++) {
            final WalkPose a = poses.get(i - 1);
            final WalkPose b = poses.get(i);
            perimeter += Math.hypot(b.x - a.x, b.z - a.z);
        }
        if (perimeter < 2.0) {
            return 2.0;
        }
        if (!loopClosed) {
            return 2.2;
        }
        final double dy = Math.abs(poses.get(poses.size() - 1).y - poses.get(0).y);
        return clamp((float) ((dy / perimeter) * 100.0), 0.2f, 10.0f);
    }

    /**
     * Ports fitWalkRingGroundPlane from spatial-volume.engine.ts (OLS + 0.15 m inlier refinement + MAX_GROUND_TAN).
     * Returns { a, b, d, slopeDeg } or null if < 4 poses.
     */
    private static double[] fitWalkRingGroundPlane(final List<WalkPose> poses) {
        if (poses == null || poses.size() < 4) {
            return null;
        }
        final List<float[]> floorSamples = new ArrayList<>(poses.size());
        for (WalkPose wp : poses) {
            floorSamples.add(new float[] { wp.x, (float) (wp.y - DEFAULT_OPERATOR_HEIGHT_M), wp.z });
        }
        final double[] ols = fitPlaneOLS(floorSamples);
        if (ols == null) {
            return new double[] { 0.0, 0.0, medianY(floorSamples), 0.0 };
        }
        final List<float[]> inliers = new ArrayList<>(floorSamples.size());
        for (float[] pt : floorSamples) {
            final double err = Math.abs(pt[1] - (ols[0] * pt[0] + ols[1] * pt[2] + ols[2]));
            if (err <= 0.15) {
                inliers.add(pt);
            }
        }
        double[] refined = ols;
        if (inliers.size() >= 4) {
            final double[] ref = fitPlaneOLS(inliers);
            if (ref != null) {
                refined = ref;
            }
        }
        final double slopeTan = Math.hypot(refined[0], refined[1]);
        if (slopeTan > MAX_GROUND_TAN) {
            return new double[] { 0.0, 0.0, medianY(floorSamples), 0.0 };
        }
        final double slopeDeg = Math.toDegrees(Math.atan(slopeTan));
        return new double[] { refined[0], refined[1], refined[2], slopeDeg };
    }

    private static double estimateWalkRingSlopeDeg(final List<WalkPose> poses) {
        final double[] walkPlane = fitWalkRingGroundPlane(poses);
        return walkPlane != null ? walkPlane[3] : 0.0;
    }

    private static double medianY(final List<float[]> pts) {
        final float[] ys = new float[pts.size()];
        for (int i = 0; i < pts.size(); i++) {
            ys[i] = pts.get(i)[1];
        }
        Arrays.sort(ys);
        return ys[ys.length / 2];
    }

    private static double medianDouble(final double[] values, final int len) {
        if (values == null || len <= 0) {
            return 0.0;
        }
        final double[] copy = Arrays.copyOf(values, len);
        Arrays.sort(copy);
        final int mid = len / 2;
        return (len % 2 == 0) ? 0.5 * (copy[mid - 1] + copy[mid]) : copy[mid];
    }

    private static double[] fitPlane3Points(final float[] p0, final float[] p1, final float[] p2) {
        final double ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
        final double vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
        final double nx = uy * vz - uz * vy;
        final double ny = uz * vx - ux * vz;
        final double nz = ux * vy - uy * vx;
        if (Math.abs(ny) < 1e-5) {
            return null;
        }
        final double a = -nx / ny;
        final double b = -nz / ny;
        final double d = p0[1] - a * p0[0] - b * p0[2];
        return new double[] { a, b, d };
    }

    public static double[] fitPlaneOLS(final List<float[]> pts) {
        final int n = pts.size();
        if (n < 3) return null;
        double sXX = 0, sXZ = 0, sX = 0, sZZ = 0, sZ = 0, sXY = 0, sZY = 0, sY = 0;
        for (float[] p : pts) {
            final double x = p[0], y = p[1], z = p[2];
            sXX += x * x;
            sXZ += x * z;
            sX += x;
            sZZ += z * z;
            sZ += z;
            sXY += x * y;
            sZY += z * y;
            sY += y;
        }
        return solve3x3(
            new double[][] {
                { sXX, sXZ, sX },
                { sXZ, sZZ, sZ },
                { sX, sZ, n }
            },
            new double[] { sXY, sZY, sY }
        );
    }

    public static double[] solve3x3(final double[][] mat, final double[] rhs) {
        final double[][] m = new double[3][4];
        for (int r = 0; r < 3; r++) {
            m[r][0] = mat[r][0];
            m[r][1] = mat[r][1];
            m[r][2] = mat[r][2];
            m[r][3] = rhs[r];
        }
        for (int col = 0; col < 3; col++) {
            int pivot = col;
            for (int row = col + 1; row < 3; row++) {
                if (Math.abs(m[row][col]) > Math.abs(m[pivot][col])) {
                    pivot = row;
                }
            }
            if (Math.abs(m[pivot][col]) < 1e-10) {
                return null;
            }
            final double[] tmp = m[col];
            m[col] = m[pivot];
            m[pivot] = tmp;
            final double div = m[col][col];
            for (int c = col; c < 4; c++) {
                m[col][c] /= div;
            }
            for (int row = 0; row < 3; row++) {
                if (row == col) continue;
                final double factor = m[row][col];
                for (int c = col; c < 4; c++) {
                    m[row][c] -= factor * m[col][c];
                }
            }
        }
        return new double[] { m[0][3], m[1][3], m[2][3] };
    }

    private static float estimateLocalPointSpacingXZ(final List<float[]> pts) {
        final int total = pts.size();
        if (total < 2) {
            return 0.0f;
        }
        final int probeTarget = Math.min(48, total);
        final int probeStep = Math.max(1, total / probeTarget);
        final int refStep = total > 1500 ? Math.max(1, total / 1500) : 1;

        final float[] nnDists = new float[probeTarget];
        int nnCount = 0;
        for (int i = 0; i < total && nnCount < probeTarget; i += probeStep) {
            final float[] p = pts.get(i);
            float bestDistSq = Float.MAX_VALUE;
            for (int j = 0; j < total; j += refStep) {
                if (i == j) continue;
                final float[] q = pts.get(j);
                final float dx = p[0] - q[0];
                final float dz = p[2] - q[2];
                final float dSq = dx * dx + dz * dz;
                if (dSq > 1e-8f && dSq < bestDistSq) {
                    bestDistSq = dSq;
                }
            }
            if (bestDistSq < Float.MAX_VALUE) {
                nnDists[nnCount++] = (float) Math.sqrt(bestDistSq);
            }
        }
        if (nnCount == 0) {
            return 0.0f;
        }
        Arrays.sort(nnDists, 0, nnCount);
        final int p75Idx = Math.min(nnCount - 1, (int) Math.floor((nnCount - 1) * 0.75));
        return nnDists[p75Idx];
    }

    private static float clamp(final float v, final float min, final float max) {
        return Math.max(min, Math.min(max, v));
    }

    private static double clampDouble(final double v, final double min, final double max) {
        return Math.max(min, Math.min(max, v));
    }
}
