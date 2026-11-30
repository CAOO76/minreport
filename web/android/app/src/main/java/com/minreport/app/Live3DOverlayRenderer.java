package com.minreport.app;

import android.opengl.GLES20;
import android.opengl.Matrix;
import android.util.Log;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.Arrays;

/**
 * GLES 2.0 Real-Time 3D Topography Overlay Renderer (MINREPORT ANSI/ISA-101 HMI):
 * - Always renders live voxelized 3D Point Cloud (#00AEEF 92%) from t = 0 with distance attenuation
 * - Renders steep-slope (> 38 deg) exception points (#C68346 95%)
 * - Renders scale-adaptive topographic DEM contour + wireframe lines (#00AEEF 60%) and gap wireframes (#C68346 65%)
 * - Renders Perimeter Toe loop: Cyan #00AEEF (anchored) vs Copper #C68346 (open/unanchored)
 * - Renders ground plane outlines + Walk-Ring trajectory polyline (#8A93A6 24%)
 * - Crown / Toe 8% NDC border framing check (Dark Cockpit exception-only)
 *
 * Strictly zero solid/translucent polygon blobs and zero heap allocations inside draw().
 */
public final class Live3DOverlayRenderer {

    private static final String TAG = "Live3DOverlayRenderer";
    public static final int MAX_LIVE_POINTS = 8192;
    private static final int MAX_VERTICES_PER_BUFFER = 8192;
    private static final int FLOATS_PER_VERTEX = 3;

    private static final float POINT_SIZE_BASE_PX = 14.0f;
    private static final float POINT_SIZE_EXCLUDED_PX = 8.0f;
    private static final float PRE_PLAY_FLOOR_CLEARANCE_M = 0.045f;

    // VBO indices (9 VBOs: 7 core topography + excluded points + persistent target beacon)
    private static final int VBO_LIVE_POINTS_NOMINAL = 0;
    private static final int VBO_STEEP_POINTS = 1;
    private static final int VBO_DEM_CONTOURS = 2;
    private static final int VBO_GAP_WIREFRAME = 3;
    private static final int VBO_TOE_ANCHORED = 4;
    private static final int VBO_TOE_OPEN = 5;
    private static final int VBO_GROUND_AND_WALK = 6;
    private static final int VBO_EXCLUDED_POINTS = 7;
    private static final int VBO_TARGET_BEACON = 8;
    private static final int VBO_COUNT = 9;

    private static final String VERT_SHADER =
        "uniform mat4 u_MvpMatrix;\n" +
        "uniform float u_PointSize;\n" +
        "attribute vec3 a_Position;\n" +
        "void main() {\n" +
        "    gl_Position = u_MvpMatrix * vec4(a_Position, 1.0);\n" +
        "    float dist = max(0.6, gl_Position.w);\n" +
        "    gl_PointSize = clamp(u_PointSize / dist, 2.0, 9.0);\n" +
        "}\n";

    private static final String FRAG_SHADER =
        "precision mediump float;\n" +
        "uniform vec4 u_Color;\n" +
        "uniform float u_IsPoint;\n" +
        "void main() {\n" +
        "    if (u_IsPoint > 0.5) {\n" +
        "        vec2 p = gl_PointCoord - vec2(0.5, 0.5);\n" +
        "        if (dot(p, p) > 0.25) {\n" +
        "            discard;\n" +
        "        }\n" +
        "    }\n" +
        "    gl_FragColor = u_Color;\n" +
        "}\n";

    // ANSI/ISA-101 Color-by-Exception MINREPORT palette
    private static final float[] COLOR_CYAN_POINTS = { 0.0f, 0.682f, 0.937f, 0.92f };       // #00AEEF 92%
    private static final float[] COLOR_COPPER_STEEP = { 0.776f, 0.514f, 0.275f, 0.95f };     // #C68346 95%
    private static final float[] COLOR_CYAN_DEM_CONTOUR = { 0.0f, 0.682f, 0.937f, 0.60f };  // #00AEEF 60%
    private static final float[] COLOR_COPPER_GAP = { 0.776f, 0.514f, 0.275f, 0.65f };       // #C68346 65%
    private static final float[] COLOR_CYAN_TOE = { 0.0f, 0.682f, 0.937f, 0.95f };           // #00AEEF 95%
    private static final float[] COLOR_COPPER_TOE = { 0.776f, 0.514f, 0.275f, 0.95f };       // #C68346 95%
    private static final float[] COLOR_GROUND_AND_WALK = { 0.541f, 0.576f, 0.651f, 0.24f };  // #8A93A6 24%
    private static final float[] COLOR_EXCLUDED_POINTS = { 0.353f, 0.376f, 0.447f, 0.18f };  // #5A6072 18%
    private static final float[] COLOR_CYAN_BEACON = { 0.0f, 0.682f, 0.937f, 0.95f };        // #00AEEF 95%

    private static volatile Live3DOverlayRenderer latestInstance = null;

    public static Live3DOverlayRenderer getLatestInstance() {
        return latestInstance;
    }

    public Live3DOverlayRenderer() {
        latestInstance = this;
    }

    public static final class FramingStatus {
        public final boolean crownClipped;
        public final boolean toeClipped;

        public FramingStatus(final boolean crownClipped, final boolean toeClipped) {
            this.crownClipped = crownClipped;
            this.toeClipped = toeClipped;
        }
    }

    // Pre-allocated FramingStatus instances -> 0 heap allocations inside draw()
    private static final FramingStatus FRAMING_OK = new FramingStatus(false, false);
    private static final FramingStatus FRAMING_CROWN = new FramingStatus(true, false);
    private static final FramingStatus FRAMING_TOE = new FramingStatus(false, true);
    private static final FramingStatus FRAMING_BOTH = new FramingStatus(true, true);

    private int programId = 0;
    private int mvpUniform = -1;
    private int pointSizeUniform = -1;
    private int colorUniform = -1;
    private int isPointUniform = -1;
    private int posAttrib = -1;

    private final int[] vboIds = new int[VBO_COUNT];
    private final int[] vboVertCounts = new int[VBO_COUNT];
    private boolean glInitialized = false;

    private final Object snapshotLock = new Object();
    private WalkRingToeSolver.LiveOverlaySnapshot pendingSnapshot = null;
    private WalkRingToeSolver.LiveOverlaySnapshot activeSnapshot = null;
    private boolean snapshotDirty = false;
    private float[] rawLivePoints = null;
    private float[] pendingTargetLivePoints = null;
    private boolean livePointsDirty = false;
    private float[] pendingExcludedPoints = null;
    private boolean excludedPointsDirty = false;
    private float[] pendingTargetBeaconLines = null;
    private boolean targetBeaconDirty = false;
    private float[] pendingLivePlaneLines = null;
    private float[] pendingWalkRingLines = null;
    private boolean groundAndWalkDirty = false;

    private float currentGroundY = Float.NaN;
    private boolean captureActive = false;

    private final float[] vpMatrix = new float[16];
    private final float[] tmpVecIn = new float[4];
    private final float[] tmpVecOut = new float[4];
    private FloatBuffer uploadBuffer = null;

    public void onSurfaceCreated() {
        final int vs = compileShader(GLES20.GL_VERTEX_SHADER, VERT_SHADER);
        final int fs = compileShader(GLES20.GL_FRAGMENT_SHADER, FRAG_SHADER);
        if (vs == 0 || fs == 0) {
            if (vs != 0) GLES20.glDeleteShader(vs);
            if (fs != 0) GLES20.glDeleteShader(fs);
            Log.e(TAG, "Aborting Live3DOverlayRenderer init due to shader compile failure");
            programId = 0;
            return;
        }
        programId = GLES20.glCreateProgram();
        GLES20.glAttachShader(programId, vs);
        GLES20.glAttachShader(programId, fs);
        GLES20.glLinkProgram(programId);

        final int[] link = new int[1];
        GLES20.glGetProgramiv(programId, GLES20.GL_LINK_STATUS, link, 0);
        GLES20.glDeleteShader(vs);
        GLES20.glDeleteShader(fs);
        if (link[0] == 0) {
            final String log = GLES20.glGetProgramInfoLog(programId);
            Log.e(TAG, "Failed to link Live3DOverlayRenderer GLES 2.0 program: " + log);
            GLES20.glDeleteProgram(programId);
            programId = 0;
            return;
        }

        mvpUniform = GLES20.glGetUniformLocation(programId, "u_MvpMatrix");
        pointSizeUniform = GLES20.glGetUniformLocation(programId, "u_PointSize");
        colorUniform = GLES20.glGetUniformLocation(programId, "u_Color");
        isPointUniform = GLES20.glGetUniformLocation(programId, "u_IsPoint");
        posAttrib = GLES20.glGetAttribLocation(programId, "a_Position");

        GLES20.glGenBuffers(vboIds.length, vboIds, 0);
        Arrays.fill(vboVertCounts, 0);
        uploadBuffer = ByteBuffer
            .allocateDirect(MAX_VERTICES_PER_BUFFER * FLOATS_PER_VERTEX * 4)
            .order(ByteOrder.nativeOrder())
            .asFloatBuffer();
        glInitialized = true;

        synchronized (snapshotLock) {
            if (activeSnapshot != null) {
                pendingSnapshot = activeSnapshot;
                snapshotDirty = true;
            }
            if (pendingTargetLivePoints != null) {
                livePointsDirty = true;
            }
            if (pendingExcludedPoints != null) {
                excludedPointsDirty = true;
            }
            if (pendingTargetBeaconLines != null) {
                targetBeaconDirty = true;
            }
            if (pendingLivePlaneLines != null || pendingWalkRingLines != null) {
                groundAndWalkDirty = true;
            }
        }
    }

    public void setCaptureActive(final boolean active) {
        synchronized (snapshotLock) {
            if (this.captureActive == active) {
                return;
            }
            this.captureActive = active;
            if (rawLivePoints != null) {
                this.pendingTargetLivePoints = filterLivePointsByFloor(rawLivePoints, this.currentGroundY, active);
                this.livePointsDirty = true;
            }
            if (!active) {
                this.pendingWalkRingLines = null;
                this.groundAndWalkDirty = true;
            }
        }
    }

    /**
     * Updates the estimated floor Y elevation so live point cloud stays above floor before PLAY.
     */
    public void setGroundY(final float groundY) {
        if (!Float.isFinite(groundY)) {
            return;
        }
        synchronized (snapshotLock) {
            if (Float.isFinite(this.currentGroundY) && Math.abs(this.currentGroundY - groundY) < 0.005f) {
                return;
            }
            this.currentGroundY = groundY;
            if (rawLivePoints != null) {
                this.pendingTargetLivePoints = filterLivePointsByFloor(rawLivePoints, groundY, this.captureActive);
                this.livePointsDirty = true;
            }
        }
    }

    public void updateSnapshot(final WalkRingToeSolver.LiveOverlaySnapshot snapshot) {
        synchronized (snapshotLock) {
            this.pendingSnapshot = snapshot;
            this.snapshotDirty = true;
        }
    }

    public void updateLivePointCloud(final float[] pointVertsXyz) {
        final float[] capped;
        if (pointVertsXyz == null || pointVertsXyz.length < FLOATS_PER_VERTEX) {
            capped = null;
        } else {
            final int maxFloats = MAX_LIVE_POINTS * FLOATS_PER_VERTEX;
            final int len = Math.min(pointVertsXyz.length, maxFloats);
            final int alignedLen = len - (len % FLOATS_PER_VERTEX);
            capped = new float[alignedLen];
            System.arraycopy(pointVertsXyz, 0, capped, 0, alignedLen);
        }
        synchronized (snapshotLock) {
            this.rawLivePoints = capped;
            if (capped == null) {
                this.pendingTargetLivePoints = null;
            } else {
                this.pendingTargetLivePoints = filterLivePointsByFloor(capped, this.currentGroundY, this.captureActive);
            }
            this.livePointsDirty = true;
        }
    }

    public void updateExcludedPointCloud(final float[] pointVertsXyz) {
        final float[] capped;
        if (pointVertsXyz == null || pointVertsXyz.length < FLOATS_PER_VERTEX) {
            capped = null;
        } else {
            final int maxFloats = MAX_LIVE_POINTS * FLOATS_PER_VERTEX;
            final int len = Math.min(pointVertsXyz.length, maxFloats);
            final int alignedLen = len - (len % FLOATS_PER_VERTEX);
            capped = new float[alignedLen];
            System.arraycopy(pointVertsXyz, 0, capped, 0, alignedLen);
        }
        synchronized (snapshotLock) {
            this.pendingExcludedPoints = capped;
            this.excludedPointsDirty = true;
        }
    }

    public void updateTargetBeacon(final float[] anchorXyz, final float groundY) {
        final float[] beaconLines = buildTargetBeaconLines(anchorXyz, groundY);
        synchronized (snapshotLock) {
            this.pendingTargetBeaconLines = beaconLines;
            this.targetBeaconDirty = true;
        }
    }

    private static float[] buildTargetBeaconLines(final float[] anchorXyz, final float groundY) {
        if (
            anchorXyz == null ||
            anchorXyz.length < FLOATS_PER_VERTEX ||
            !Float.isFinite(anchorXyz[0]) ||
            !Float.isFinite(anchorXyz[1]) ||
            !Float.isFinite(anchorXyz[2])
        ) {
            return null;
        }
        final float ax = anchorXyz[0];
        final float ay = anchorXyz[1];
        final float az = anchorXyz[2];
        final float baseY = Float.isFinite(groundY) ? groundY : ay;
        final float topY = Math.max(baseY + 0.35f, ay + 1.20f);
        final float reticleY = Math.max(baseY + 0.14f, ay);
        final float ringY = baseY + 0.015f;

        final float rDiamond = 0.14f;
        final float hDiamond = 0.16f;
        final float rCross = 0.22f;
        final float rRing = 0.28f;
        final int ringSegs = 16;

        // 1 plumb + 4 equator + 4 top ribs + 4 bottom ribs + 2 crosshairs + 16 ring + 4 radial ticks = 35 segments
        final int segCount = 1 + 4 + 4 + 4 + 2 + ringSegs + 4;
        final float[] verts = new float[segCount * 6];
        int p = 0;

        // 1. Vertical plumb line from groundY to anchorY + 1.2m
        p = putSeg(verts, p, ax, baseY, az, ax, topY, az);

        // 2. 3D diamond / reticle at stockpile height
        p = putSeg(verts, p, ax + rDiamond, reticleY, az, ax, reticleY, az + rDiamond);
        p = putSeg(verts, p, ax, reticleY, az + rDiamond, ax - rDiamond, reticleY, az);
        p = putSeg(verts, p, ax - rDiamond, reticleY, az, ax, reticleY, az - rDiamond);
        p = putSeg(verts, p, ax, reticleY, az - rDiamond, ax + rDiamond, reticleY, az);

        p = putSeg(verts, p, ax + rDiamond, reticleY, az, ax, reticleY + hDiamond, az);
        p = putSeg(verts, p, ax, reticleY, az + rDiamond, ax, reticleY + hDiamond, az);
        p = putSeg(verts, p, ax - rDiamond, reticleY, az, ax, reticleY + hDiamond, az);
        p = putSeg(verts, p, ax, reticleY, az - rDiamond, ax, reticleY + hDiamond, az);

        p = putSeg(verts, p, ax + rDiamond, reticleY, az, ax, reticleY - hDiamond, az);
        p = putSeg(verts, p, ax, reticleY, az + rDiamond, ax, reticleY - hDiamond, az);
        p = putSeg(verts, p, ax - rDiamond, reticleY, az, ax, reticleY - hDiamond, az);
        p = putSeg(verts, p, ax, reticleY, az - rDiamond, ax, reticleY - hDiamond, az);

        p = putSeg(verts, p, ax - rCross, reticleY, az, ax + rCross, reticleY, az);
        p = putSeg(verts, p, ax, reticleY, az - rCross, ax, reticleY, az + rCross);

        // 3. Base ring on groundY
        for (int i = 0; i < ringSegs; i++) {
            final double a0 = (2.0 * Math.PI * i) / ringSegs;
            final double a1 = (2.0 * Math.PI * (i + 1)) / ringSegs;
            final float x0 = ax + (float) (Math.cos(a0) * rRing);
            final float z0 = az + (float) (Math.sin(a0) * rRing);
            final float x1 = ax + (float) (Math.cos(a1) * rRing);
            final float z1 = az + (float) (Math.sin(a1) * rRing);
            p = putSeg(verts, p, x0, ringY, z0, x1, ringY, z1);
        }
        // 4 cardinal base ticks on groundY
        p = putSeg(verts, p, ax + 0.14f, ringY, az, ax + 0.34f, ringY, az);
        p = putSeg(verts, p, ax - 0.14f, ringY, az, ax - 0.34f, ringY, az);
        p = putSeg(verts, p, ax, ringY, az + 0.14f, ax, ringY, az + 0.34f);
        p = putSeg(verts, p, ax, ringY, az - 0.14f, ax, ringY, az - 0.34f);

        return verts;
    }

    private static int putSeg(
        final float[] out,
        int idx,
        final float x0,
        final float y0,
        final float z0,
        final float x1,
        final float y1,
        final float z1
    ) {
        out[idx++] = x0;
        out[idx++] = y0;
        out[idx++] = z0;
        out[idx++] = x1;
        out[idx++] = y1;
        out[idx++] = z1;
        return idx;
    }

    public void updateLivePlaneOutlines(final float[] lineVertsXyz) {
        final float[] capped = copyLineVerts(lineVertsXyz);
        synchronized (snapshotLock) {
            this.pendingLivePlaneLines = capped;
            this.groundAndWalkDirty = true;
        }
    }

    public void updateWalkRingPolyline(final float[] lineVertsXyz) {
        final float[] capped = copyLineVerts(lineVertsXyz);
        synchronized (snapshotLock) {
            this.pendingWalkRingLines = capped;
            this.groundAndWalkDirty = true;
        }
    }

    private static float[] copyLineVerts(final float[] lineVertsXyz) {
        if (lineVertsXyz == null || lineVertsXyz.length < FLOATS_PER_VERTEX * 2) {
            return null;
        }
        final int maxFloats = MAX_VERTICES_PER_BUFFER * FLOATS_PER_VERTEX;
        final int len = Math.min(lineVertsXyz.length, maxFloats);
        final int alignedLen = len - (len % (FLOATS_PER_VERTEX * 2));
        if (alignedLen < FLOATS_PER_VERTEX * 2) {
            return null;
        }
        final float[] capped = new float[alignedLen];
        System.arraycopy(lineVertsXyz, 0, capped, 0, alignedLen);
        return capped;
    }

    public void clearLiveTrackingVisuals() {
        synchronized (snapshotLock) {
            this.rawLivePoints = null;
            this.pendingTargetLivePoints = null;
            this.livePointsDirty = true;
            this.pendingExcludedPoints = null;
            this.excludedPointsDirty = true;
            this.pendingLivePlaneLines = null;
            this.pendingWalkRingLines = null;
            this.groundAndWalkDirty = true;
        }
    }

    public void clearSnapshot() {
        synchronized (snapshotLock) {
            this.pendingSnapshot = null;
            this.activeSnapshot = null;
            this.snapshotDirty = true;
            this.pendingWalkRingLines = null;
            this.groundAndWalkDirty = true;
        }
    }

    int getLivePointCount() {
        synchronized (snapshotLock) {
            if (rawLivePoints != null) {
                return rawLivePoints.length / FLOATS_PER_VERTEX;
            }
            return vboVertCounts[VBO_LIVE_POINTS_NOMINAL];
        }
    }

    int getExcludedPointCount() {
        synchronized (snapshotLock) {
            if (pendingExcludedPoints != null) {
                return pendingExcludedPoints.length / FLOATS_PER_VERTEX;
            }
            return vboVertCounts[VBO_EXCLUDED_POINTS];
        }
    }

    int getTargetBeaconVertexCount() {
        synchronized (snapshotLock) {
            if (pendingTargetBeaconLines != null) {
                return pendingTargetBeaconLines.length / FLOATS_PER_VERTEX;
            }
            return vboVertCounts[VBO_TARGET_BEACON];
        }
    }

    int getTargetLivePointCount() {
        synchronized (snapshotLock) {
            if (pendingTargetLivePoints != null) {
                return pendingTargetLivePoints.length / FLOATS_PER_VERTEX;
            }
            return vboVertCounts[VBO_LIVE_POINTS_NOMINAL];
        }
    }

    int getLivePlaneLineVertexCount() {
        synchronized (snapshotLock) {
            int total = 0;
            if (pendingLivePlaneLines != null) {
                total += pendingLivePlaneLines.length / FLOATS_PER_VERTEX;
            }
            if (pendingWalkRingLines != null) {
                total += pendingWalkRingLines.length / FLOATS_PER_VERTEX;
            }
            return total > 0 ? total : vboVertCounts[VBO_GROUND_AND_WALK];
        }
    }

    /**
     * Filters packed XYZ points by floor clearance before capture starts; keeps all 3D points during capture.
     */
    private static float[] filterLivePointsByFloor(
        final float[] allXyz,
        final float groundY,
        final boolean captureActive
    ) {
        if (allXyz == null || allXyz.length < FLOATS_PER_VERTEX) {
            return null;
        }
        if (captureActive || !Float.isFinite(groundY)) {
            return allXyz;
        }
        final float minY = groundY + PRE_PLAY_FLOOR_CLEARANCE_M;
        final int nPts = allXyz.length / FLOATS_PER_VERTEX;
        final float[] outTmp = new float[nPts * FLOATS_PER_VERTEX];
        int len = 0;
        for (int i = 0; i + 2 < allXyz.length; i += FLOATS_PER_VERTEX) {
            final float py = allXyz[i + 1];
            if (Float.isFinite(py) && py > minY) {
                outTmp[len++] = allXyz[i];
                outTmp[len++] = py;
                outTmp[len++] = allXyz[i + 2];
            }
        }
        return len > 0 ? Arrays.copyOf(outTmp, len) : null;
    }

    /**
     * Draws all active pure-3D topographic overlays with ZERO heap allocations per frame.
     */
    public FramingStatus draw(final float[] viewMatrix, final float[] projectionMatrix) {
        if (!glInitialized || programId == 0) {
            return FRAMING_OK;
        }

        WalkRingToeSolver.LiveOverlaySnapshot toUpload = null;
        boolean needsClearSnapshot = false;
        float[] targetPtsToUpload = null;
        boolean updatePoints = false;
        float[] excludedPtsToUpload = null;
        boolean updateExcludedPoints = false;
        float[] targetBeaconToUpload = null;
        boolean updateTargetBeacon = false;
        float[] planesToUpload = null;
        float[] walkToUpload = null;
        boolean updateGroundAndWalk = false;

        synchronized (snapshotLock) {
            if (snapshotDirty) {
                toUpload = pendingSnapshot;
                activeSnapshot = pendingSnapshot;
                needsClearSnapshot = (pendingSnapshot == null);
                snapshotDirty = false;
            }
            if (livePointsDirty) {
                targetPtsToUpload = pendingTargetLivePoints;
                updatePoints = true;
                livePointsDirty = false;
            }
            if (excludedPointsDirty) {
                excludedPtsToUpload = pendingExcludedPoints;
                updateExcludedPoints = true;
                excludedPointsDirty = false;
            }
            if (targetBeaconDirty) {
                targetBeaconToUpload = pendingTargetBeaconLines;
                updateTargetBeacon = true;
                targetBeaconDirty = false;
            }
            if (groundAndWalkDirty) {
                planesToUpload = pendingLivePlaneLines;
                walkToUpload = pendingWalkRingLines;
                updateGroundAndWalk = true;
                groundAndWalkDirty = false;
            }
        }

        if (needsClearSnapshot) {
            vboVertCounts[VBO_STEEP_POINTS] = 0;
            vboVertCounts[VBO_DEM_CONTOURS] = 0;
            vboVertCounts[VBO_GAP_WIREFRAME] = 0;
            vboVertCounts[VBO_TOE_ANCHORED] = 0;
            vboVertCounts[VBO_TOE_OPEN] = 0;
        } else if (toUpload != null) {
            uploadVbo(VBO_STEEP_POINTS, toUpload.steepPointVerts, MAX_VERTICES_PER_BUFFER);
            uploadVbo(VBO_DEM_CONTOURS, toUpload.contourLineVerts, MAX_VERTICES_PER_BUFFER);
            uploadVbo(VBO_GAP_WIREFRAME, toUpload.gapLineVerts, MAX_VERTICES_PER_BUFFER);
            uploadVbo(VBO_TOE_ANCHORED, toUpload.toeAnchoredLineVerts, MAX_VERTICES_PER_BUFFER);
            uploadVbo(VBO_TOE_OPEN, toUpload.toeOpenLineVerts, MAX_VERTICES_PER_BUFFER);
        }
        if (updatePoints) {
            uploadVbo(VBO_LIVE_POINTS_NOMINAL, targetPtsToUpload, MAX_LIVE_POINTS);
        }
        if (updateExcludedPoints) {
            uploadVbo(VBO_EXCLUDED_POINTS, excludedPtsToUpload, MAX_LIVE_POINTS);
        }
        if (updateTargetBeacon) {
            uploadVbo(VBO_TARGET_BEACON, targetBeaconToUpload, MAX_VERTICES_PER_BUFFER);
        }
        if (updateGroundAndWalk) {
            uploadTwoSlicesToVbo(VBO_GROUND_AND_WALK, planesToUpload, walkToUpload, MAX_VERTICES_PER_BUFFER);
        }

        Matrix.multiplyMM(vpMatrix, 0, projectionMatrix, 0, viewMatrix, 0);

        GLES20.glEnable(GLES20.GL_BLEND);
        GLES20.glBlendFunc(GLES20.GL_SRC_ALPHA, GLES20.GL_ONE_MINUS_SRC_ALPHA);
        GLES20.glClear(GLES20.GL_DEPTH_BUFFER_BIT);
        GLES20.glEnable(GLES20.GL_DEPTH_TEST);
        GLES20.glDepthFunc(GLES20.GL_LEQUAL);
        GLES20.glDepthMask(false);

        GLES20.glUseProgram(programId);
        GLES20.glUniformMatrix4fv(mvpUniform, 1, false, vpMatrix, 0);
        GLES20.glEnableVertexAttribArray(posAttrib);

        // 1. Ground plane + Walk-Ring reference polyline (#8A93A6 24%)
        drawVbo(VBO_GROUND_AND_WALK, GLES20.GL_LINES, COLOR_GROUND_AND_WALK, 1.5f, POINT_SIZE_BASE_PX);

        // 1b. Excluded exterior points outside Walk-Ring (#5A6072 18%, reduced point size)
        drawVbo(VBO_EXCLUDED_POINTS, GLES20.GL_POINTS, COLOR_EXCLUDED_POINTS, 1.0f, POINT_SIZE_EXCLUDED_PX);

        // 2. Live 3D Point Cloud (#00AEEF 92%) ALWAYS visible from t = 0
        drawVbo(VBO_LIVE_POINTS_NOMINAL, GLES20.GL_POINTS, COLOR_CYAN_POINTS, 1.0f, POINT_SIZE_BASE_PX);

        // 3. Topographic DEM contour + wireframe lines (#00AEEF 60%) & interior gap wireframes (#C68346 65%)
        drawVbo(VBO_DEM_CONTOURS, GLES20.GL_LINES, COLOR_CYAN_DEM_CONTOUR, 1.5f, POINT_SIZE_BASE_PX);
        drawVbo(VBO_GAP_WIREFRAME, GLES20.GL_LINES, COLOR_COPPER_GAP, 1.5f, POINT_SIZE_BASE_PX);

        // 4. Steep-slope (> 38 deg) exception points (#C68346 95%)
        drawVbo(VBO_STEEP_POINTS, GLES20.GL_POINTS, COLOR_COPPER_STEEP, 1.0f, POINT_SIZE_BASE_PX * 1.15f);

        // 5. Perimeter Toe Loop: Cyan #00AEEF (anchored) vs Copper #C68346 (open)
        if (vboVertCounts[VBO_TOE_ANCHORED] >= 2) {
            drawVbo(VBO_TOE_ANCHORED, GLES20.GL_LINES, COLOR_CYAN_TOE, 3.0f, POINT_SIZE_BASE_PX);
        }
        if (vboVertCounts[VBO_TOE_OPEN] >= 2) {
            drawVbo(VBO_TOE_OPEN, GLES20.GL_LINES, COLOR_COPPER_TOE, 3.0f, POINT_SIZE_BASE_PX);
        }

        // 6. Persistent 3D Target Beacon (#00AEEF 95%)
        if (vboVertCounts[VBO_TARGET_BEACON] >= 2) {
            drawVbo(VBO_TARGET_BEACON, GLES20.GL_LINES, COLOR_CYAN_BEACON, 3.0f, POINT_SIZE_BASE_PX);
        }

        GLES20.glDisableVertexAttribArray(posAttrib);
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0);
        GLES20.glDepthMask(true);
        GLES20.glDepthFunc(GLES20.GL_LESS);
        GLES20.glDisable(GLES20.GL_BLEND);

        return evaluateFramingGuard(activeSnapshot, vpMatrix);
    }

    public void release() {
        if (glInitialized) {
            GLES20.glDeleteBuffers(vboIds.length, vboIds, 0);
            if (programId != 0) {
                GLES20.glDeleteProgram(programId);
                programId = 0;
            }
            glInitialized = false;
        }
        if (latestInstance == this) {
            latestInstance = null;
        }
    }

    private void uploadVbo(final int slot, final float[] data, final int maxVerts) {
        if (data == null || data.length < FLOATS_PER_VERTEX || uploadBuffer == null) {
            vboVertCounts[slot] = 0;
            return;
        }
        final int capVerts = Math.min(MAX_VERTICES_PER_BUFFER, maxVerts);
        final int maxFloats = capVerts * FLOATS_PER_VERTEX;
        final int len = Math.min(data.length, maxFloats);
        final int alignedLen = len - (len % FLOATS_PER_VERTEX);
        uploadBuffer.clear();
        uploadBuffer.put(data, 0, alignedLen);
        uploadBuffer.flip();

        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, vboIds[slot]);
        GLES20.glBufferData(
            GLES20.GL_ARRAY_BUFFER,
            alignedLen * 4,
            uploadBuffer,
            GLES20.GL_DYNAMIC_DRAW
        );
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0);
        vboVertCounts[slot] = alignedLen / FLOATS_PER_VERTEX;
    }

    private void uploadTwoSlicesToVbo(
        final int slot,
        final float[] first,
        final float[] second,
        final int maxVerts
    ) {
        if (uploadBuffer == null) {
            vboVertCounts[slot] = 0;
            return;
        }
        final int capVerts = Math.min(MAX_VERTICES_PER_BUFFER, maxVerts);
        final int maxFloats = capVerts * FLOATS_PER_VERTEX;
        uploadBuffer.clear();
        int totalFloats = 0;

        if (second != null && second.length >= FLOATS_PER_VERTEX * 2) {
            final int rem = Math.min(second.length, maxFloats);
            final int alignedSecond = rem - (rem % (FLOATS_PER_VERTEX * 2));
            if (alignedSecond > 0) {
                uploadBuffer.put(second, 0, alignedSecond);
                totalFloats += alignedSecond;
            }
        }
        if (first != null && first.length >= FLOATS_PER_VERTEX * 2 && totalFloats < maxFloats) {
            final int rem = Math.min(first.length, maxFloats - totalFloats);
            final int alignedFirst = rem - (rem % (FLOATS_PER_VERTEX * 2));
            if (alignedFirst > 0) {
                uploadBuffer.put(first, 0, alignedFirst);
                totalFloats += alignedFirst;
            }
        }
        if (totalFloats < FLOATS_PER_VERTEX * 2) {
            vboVertCounts[slot] = 0;
            return;
        }
        uploadBuffer.flip();
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, vboIds[slot]);
        GLES20.glBufferData(
            GLES20.GL_ARRAY_BUFFER,
            totalFloats * 4,
            uploadBuffer,
            GLES20.GL_DYNAMIC_DRAW
        );
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0);
        vboVertCounts[slot] = totalFloats / FLOATS_PER_VERTEX;
    }

    private void drawVbo(
        final int slot,
        final int mode,
        final float[] rgba,
        final float lineWidth,
        final float pointSizePx
    ) {
        final int count = vboVertCounts[slot];
        if (count <= 0) {
            return;
        }
        if (mode == GLES20.GL_LINES || mode == GLES20.GL_LINE_LOOP) {
            GLES20.glLineWidth(lineWidth);
        }
        if (pointSizeUniform >= 0) {
            GLES20.glUniform1f(pointSizeUniform, pointSizePx);
        }
        if (isPointUniform >= 0) {
            GLES20.glUniform1f(isPointUniform, mode == GLES20.GL_POINTS ? 1.0f : 0.0f);
        }
        GLES20.glUniform4fv(colorUniform, 1, rgba, 0);
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, vboIds[slot]);
        GLES20.glVertexAttribPointer(posAttrib, FLOATS_PER_VERTEX, GLES20.GL_FLOAT, false, 0, 0);
        GLES20.glDrawArrays(mode, 0, count);
    }

    private FramingStatus evaluateFramingGuard(
        final WalkRingToeSolver.LiveOverlaySnapshot snap,
        final float[] mvp
    ) {
        if (snap == null) {
            return FRAMING_OK;
        }
        boolean crownClipped = false;
        boolean toeClipped = false;

        if (snap.crownSamplePoints != null) {
            for (int i = 0; i + 2 < snap.crownSamplePoints.length; i += 3) {
                tmpVecIn[0] = snap.crownSamplePoints[i];
                tmpVecIn[1] = snap.crownSamplePoints[i + 1];
                tmpVecIn[2] = snap.crownSamplePoints[i + 2];
                tmpVecIn[3] = 1.0f;
                Matrix.multiplyMV(tmpVecOut, 0, mvp, 0, tmpVecIn, 0);
                if (tmpVecOut[3] > 0.2f) {
                    final float ndcX = tmpVecOut[0] / tmpVecOut[3];
                    final float ndcY = tmpVecOut[1] / tmpVecOut[3];
                    if (Math.abs(ndcX) <= 0.95f && ndcY > 0.84f) {
                        crownClipped = true;
                        break;
                    }
                }
            }
        }

        if (snap.toeSamplePoints != null) {
            for (int i = 0; i + 2 < snap.toeSamplePoints.length; i += 3) {
                tmpVecIn[0] = snap.toeSamplePoints[i];
                tmpVecIn[1] = snap.toeSamplePoints[i + 1];
                tmpVecIn[2] = snap.toeSamplePoints[i + 2];
                tmpVecIn[3] = 1.0f;
                Matrix.multiplyMV(tmpVecOut, 0, mvp, 0, tmpVecIn, 0);
                if (tmpVecOut[3] > 0.2f) {
                    final float ndcX = tmpVecOut[0] / tmpVecOut[3];
                    final float ndcY = tmpVecOut[1] / tmpVecOut[3];
                    if (Math.abs(ndcX) <= 0.95f && ndcY < -0.84f) {
                        toeClipped = true;
                        break;
                    }
                }
            }
        }
        if (crownClipped && toeClipped) return FRAMING_BOTH;
        if (crownClipped) return FRAMING_CROWN;
        if (toeClipped) return FRAMING_TOE;
        return FRAMING_OK;
    }

    private static int compileShader(final int type, final String src) {
        final int shader = GLES20.glCreateShader(type);
        GLES20.glShaderSource(shader, src);
        GLES20.glCompileShader(shader);
        final int[] ok = new int[1];
        GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, ok, 0);
        if (ok[0] == 0) {
            final String log = GLES20.glGetShaderInfoLog(shader);
            Log.e(TAG, "Failed to compile Live3DOverlayRenderer GLES 2.0 shader (type=" + type + "): " + log);
            GLES20.glDeleteShader(shader);
            return 0;
        }
        return shader;
    }
}
