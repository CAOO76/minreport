package com.minreport.app;

import java.nio.ByteBuffer;
import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Pure-Java, unit-testable capture pipeline helpers for MINREPORT · ACOPIOS:
 * - Fast row-block YUV_420_888 -> NV21 conversion with MediaTek off-by-1 UV limit guards
 * - L1-cache Laplacian sharpness variance and 2x2 box downscale directly from NV21 Y-plane
 * - GLES glReadPixels RGBA -> NV21 conversion with OpenGL vertical flip
 * - Safe camera intrinsics scaling & synthetic fallback
 * - Atomic Best-of-Burst state machine with anti-deadlock timeout commit & GL fallback escalation
 * - Live visual 3D point cloud extraction (conf >= 0.1f, capped <= 1024 points)
 */
public final class CapturePipelineHelper {

    public static final long BURST_WINDOW_MS = 220L;
    public static final double BLUR_VARIANCE_THRESHOLD = 8.0;
    public static final double BLUR_EARLY_COMMIT_THRESHOLD = BLUR_VARIANCE_THRESHOLD * 2.2; // 17.6
    public static final double BLUR_LOW_THRESHOLD = 4.0;
    public static final int GL_FALLBACK_FAILURE_THRESHOLD = 5;
    public static final long GL_FALLBACK_GRACE_MS = 280L;
    public static final long DIAG_DISPLAY_DELAY_MS = 1000L;

    public static final String DIAG_NYA = "IMG · NYA";
    public static final String DIAG_ERR = "IMG · ERR";
    public static final String DIAG_FMT = "IMG · FMT";
    public static final String DIAG_INT = "IMG · INT";
    public static final String DIAG_GYR = "IMG · GYR";
    public static final String DIAG_GLF = "IMG · GLF";

    private CapturePipelineHelper() {}

    /**
     * Computes adaptive keyframe step Δd = clamp(0.14 * R_est, minStepM, maxStepM)
     * from a 3D camera position (x, y, z) and a 2D horizontal center (cx, cz).
     * Strictly indexes autoCenterXZ[1] for Z and guards against null, short, or non-finite inputs.
     */
    public static float computeAdaptiveKeyframeStepM(
        final float[] camPos,
        final float[] autoCenterXZ,
        final float minStepM,
        final float maxStepM
    ) {
        if (
            camPos == null || camPos.length < 3 ||
            autoCenterXZ == null || autoCenterXZ.length < 2 ||
            !Float.isFinite(camPos[0]) || !Float.isFinite(camPos[2]) ||
            !Float.isFinite(autoCenterXZ[0]) || !Float.isFinite(autoCenterXZ[1])
        ) {
            return minStepM;
        }
        final float rEst = Math.max(
            1.5f,
            (float) Math.hypot(camPos[0] - autoCenterXZ[0], camPos[2] - autoCenterXZ[1])
        );
        if (!Float.isFinite(rEst)) {
            return minStepM;
        }
        return Math.max(minStepM, Math.min(maxStepM, 0.14f * rEst));
    }

    /**
     * Converts YUV_420_888 plane ByteBuffers into packed NV21 (Y followed by interleaved VU).
     * Assumes yPixelStride == 1 (standard Android camera Y plane).
     */
    public static byte[] extractNv21FromPlanes(
        final ByteBuffer yBuf,
        final int yRowStride,
        final ByteBuffer uBuf,
        final int uRowStride,
        final int uPixelStride,
        final ByteBuffer vBuf,
        final int vRowStride,
        final int vPixelStride,
        final int width,
        final int height
    ) {
        return extractNv21FromPlanes(
            yBuf,
            yRowStride,
            1,
            uBuf,
            uRowStride,
            uPixelStride,
            vBuf,
            vRowStride,
            vPixelStride,
            width,
            height
        );
    }

    /**
     * Converts YUV_420_888 plane ByteBuffers into packed NV21 using bulk row reads (eliminating
     * 300k-1M per-byte DirectByteBuffer.get(int) calls on GLThread) with strict limit() guards
     * immune to MediaTek Dimensity off-by-1 UV buffer truncation.
     */
    public static byte[] extractNv21FromPlanes(
        final ByteBuffer yBuf,
        final int yRowStride,
        final int yPixelStride,
        final ByteBuffer uBuf,
        final int uRowStride,
        final int uPixelStride,
        final ByteBuffer vBuf,
        final int vRowStride,
        final int vPixelStride,
        final int width,
        final int height
    ) {
        if (width <= 0 || height <= 0 || yBuf == null || uBuf == null || vBuf == null) {
            return new byte[0];
        }
        final int ySize = width * height;
        final int chromaWidth = width / 2;
        final int chromaHeight = height / 2;
        final int nv21Size = ySize + (chromaWidth * chromaHeight * 2);
        final byte[] nv21 = new byte[nv21Size];

        // 1. Copy Y plane in bulk
        final ByteBuffer yDup = yBuf.duplicate();
        final int yLimit = yDup.limit();
        final int safeYPixelStride = Math.max(1, yPixelStride);
        if (safeYPixelStride == 1 && yRowStride == width) {
            yDup.position(0);
            final int copyLen = Math.min(ySize, yLimit);
            if (copyLen > 0) {
                yDup.get(nv21, 0, copyLen);
            }
        } else if (safeYPixelStride == 1) {
            for (int row = 0; row < height; row++) {
                final int rowOffset = row * yRowStride;
                if (rowOffset >= yLimit) {
                    break;
                }
                final int len = Math.min(width, yLimit - rowOffset);
                if (len <= 0) {
                    break;
                }
                yDup.position(rowOffset);
                yDup.get(nv21, row * width, len);
            }
        } else {
            final int yRowNeed = (width - 1) * safeYPixelStride + 1;
            final byte[] yRowBuf = new byte[Math.max(1, yRowNeed)];
            int dst = 0;
            for (int row = 0; row < height; row++) {
                final int rowOffset = row * yRowStride;
                if (rowOffset >= yLimit) {
                    break;
                }
                final int len = Math.min(yRowNeed, yLimit - rowOffset);
                yDup.position(rowOffset);
                yDup.get(yRowBuf, 0, len);
                for (int col = 0; col < width && dst < ySize; col++) {
                    final int idx = col * safeYPixelStride;
                    nv21[dst++] = idx < len ? yRowBuf[idx] : 0;
                }
            }
        }

        if (chromaWidth <= 0 || chromaHeight <= 0) {
            return nv21;
        }

        // 2. Copy UV planes into NV21 interleaved VU order
        final ByteBuffer uDup = uBuf.duplicate();
        final ByteBuffer vDup = vBuf.duplicate();
        final int uLimit = uDup.limit();
        final int vLimit = vDup.limit();
        final int safeUPixelStride = Math.max(1, uPixelStride);
        final int safeVPixelStride = Math.max(1, vPixelStride);
        final int chromaRowBytes = chromaWidth * 2;

        // Provably adjacent NV21 heap-buffer fast-path (vBuf starts 1 byte before uBuf in same array)
        final boolean provablyAdjacentNv21Heap =
            safeVPixelStride == 2 &&
            safeUPixelStride == 2 &&
            vRowStride == uRowStride &&
            vRowStride >= chromaRowBytes &&
            vDup.hasArray() &&
            uDup.hasArray() &&
            vDup.array() == uDup.array() &&
            (vDup.arrayOffset() + 1 == uDup.arrayOffset());

        int pos = ySize;
        if (provablyAdjacentNv21Heap) {
            final byte[] backing = vDup.array();
            final int vBase = vDup.arrayOffset();
            final int uBase = uDup.arrayOffset();
            for (int row = 0; row < chromaHeight && pos + chromaRowBytes <= nv21Size; row++) {
                final int vRowOff = row * vRowStride;
                final int uRowOff = row * uRowStride;
                if (vRowOff >= vLimit && uRowOff >= uLimit) {
                    fillNeutralChroma(nv21, pos, chromaRowBytes);
                    pos += chromaRowBytes;
                    continue;
                }
                final int vAvail = Math.max(0, Math.min(chromaRowBytes, vLimit - vRowOff));
                if (vAvail == chromaRowBytes) {
                    System.arraycopy(backing, vBase + vRowOff, nv21, pos, chromaRowBytes);
                    pos += chromaRowBytes;
                } else {
                    // MediaTek off-by-1 last row: vAvail == chromaRowBytes - 1, final U byte lives in uBuf
                    if (vAvail > 0) {
                        System.arraycopy(backing, vBase + vRowOff, nv21, pos, vAvail);
                    }
                    for (int k = vAvail; k < chromaRowBytes; k++) {
                        if ((k & 1) == 1) {
                            final int uIdx = uRowOff + (k - 1);
                            nv21[pos + k] = (uIdx >= 0 && uIdx < uLimit) ? backing[uBase + uIdx] : (byte) 128;
                        } else {
                            nv21[pos + k] = (byte) 128;
                        }
                    }
                    pos += chromaRowBytes;
                }
            }
            return nv21;
        }

        // General high-speed row-block copy (2*chromaHeight bulk reads instead of 300k-1M byte JNI calls)
        // Exact required bytes per row avoids MediaTek off-by-1 BufferUnderflowException on the final row.
        final int vRowNeed = (chromaWidth - 1) * safeVPixelStride + 1;
        final int uRowNeed = (chromaWidth - 1) * safeUPixelStride + 1;
        final byte[] vRowBuf = new byte[Math.max(1, vRowNeed)];
        final byte[] uRowBuf = new byte[Math.max(1, uRowNeed)];

        for (int row = 0; row < chromaHeight && pos + 1 < nv21Size; row++) {
            final int vRowOffset = row * vRowStride;
            final int uRowOffset = row * uRowStride;
            final int vLen = vRowOffset < vLimit ? Math.min(vRowNeed, vLimit - vRowOffset) : 0;
            final int uLen = uRowOffset < uLimit ? Math.min(uRowNeed, uLimit - uRowOffset) : 0;

            if (vLen > 0) {
                vDup.position(vRowOffset);
                vDup.get(vRowBuf, 0, vLen);
            }
            if (uLen > 0) {
                uDup.position(uRowOffset);
                uDup.get(uRowBuf, 0, uLen);
            }

            if (safeVPixelStride == 2 && safeUPixelStride == 2) {
                for (int col = 0, idx = 0; col < chromaWidth && pos + 1 < nv21Size; col++, idx += 2) {
                    nv21[pos++] = idx < vLen ? vRowBuf[idx] : (byte) 128;
                    nv21[pos++] = idx < uLen ? uRowBuf[idx] : (byte) 128;
                }
            } else if (safeVPixelStride == 1 && safeUPixelStride == 1) {
                for (int col = 0; col < chromaWidth && pos + 1 < nv21Size; col++) {
                    nv21[pos++] = col < vLen ? vRowBuf[col] : (byte) 128;
                    nv21[pos++] = col < uLen ? uRowBuf[col] : (byte) 128;
                }
            } else {
                for (int col = 0; col < chromaWidth && pos + 1 < nv21Size; col++) {
                    final int vIdx = col * safeVPixelStride;
                    final int uIdx = col * safeUPixelStride;
                    nv21[pos++] = vIdx < vLen ? vRowBuf[vIdx] : (byte) 128;
                    nv21[pos++] = uIdx < uLen ? uRowBuf[uIdx] : (byte) 128;
                }
            }
        }
        return nv21;
    }

    private static void fillNeutralChroma(final byte[] dst, final int offset, final int len) {
        final int end = Math.min(dst.length, offset + len);
        for (int i = offset; i < end; i++) {
            dst[i] = (byte) 128;
        }
    }

    /**
     * Laplacian sharpness variance on central ROI (20%..80%) with step=2, operating directly on
     * the already-copied NV21 Y-plane in L1 cache (< 0.3 ms, zero DirectByteBuffer accesses).
     */
    public static double computeLaplacianVarianceFromY(
        final byte[] nv21,
        final int width,
        final int height
    ) {
        final int step = 2;
        if (nv21 == null || width <= step * 4 || height <= step * 4) {
            return 0.0;
        }
        final int yLimit = Math.min(nv21.length, width * height);
        if (yLimit < width * height) {
            return 0.0;
        }

        final int startX = Math.max(step, width / 5);
        final int endX = Math.min(width - step - 1, (width * 4) / 5);
        final int startY = Math.max(step, height / 5);
        final int endY = Math.min(height - step - 1, (height * 4) / 5);

        double sum = 0.0;
        double sumSq = 0.0;
        int count = 0;

        for (int y = startY; y < endY; y += step * 2) {
            final int rowOff = y * width;
            final int upOff = (y - step) * width;
            final int dnOff = (y + step) * width;
            for (int x = startX; x < endX; x += step * 2) {
                final int c = nv21[rowOff + x] & 0xFF;
                final int l = nv21[rowOff + (x - step)] & 0xFF;
                final int r = nv21[rowOff + (x + step)] & 0xFF;
                final int u = nv21[upOff + x] & 0xFF;
                final int d = nv21[dnOff + x] & 0xFF;
                final double lap = (4.0 * c) - l - r - u - d;
                sum += lap;
                sumSq += lap * lap;
                count++;
            }
        }
        if (count < 16) {
            return 0.0;
        }
        final double mean = sum / count;
        return Math.max(0.0, (sumSq / count) - (mean * mean));
    }

    /**
     * Downscales the Y-plane of an already-copied NV21 buffer using a 2x2 box filter in L1 cache
     * (< 0.5 ms for 640x480 -> 320x240, zero extra ArImage buffer reads).
     */
    public static byte[] downscaleLumaFromNv21(
        final byte[] nv21,
        final int width,
        final int height,
        final int targetW,
        final int targetH
    ) {
        if (targetW <= 0 || targetH <= 0) {
            return new byte[0];
        }
        final byte[] out = new byte[targetW * targetH];
        if (nv21 == null || width <= 0 || height <= 0) {
            return out;
        }
        final int yLimit = Math.min(nv21.length, width * height);
        final float stepX = width / (float) targetW;
        final float stepY = height / (float) targetH;

        for (int y = 0; y < targetH; y++) {
            final int sy0 = Math.min(height - 1, (int) (y * stepY));
            final int sy1 = Math.min(height - 1, sy0 + 1);
            final int srcRow0 = sy0 * width;
            final int srcRow1 = sy1 * width;
            final int dstRow = y * targetW;
            for (int x = 0; x < targetW; x++) {
                final int sx0 = Math.min(width - 1, (int) (x * stepX));
                final int sx1 = Math.min(width - 1, sx0 + 1);
                final int i00 = srcRow0 + sx0;
                final int i10 = srcRow0 + sx1;
                final int i01 = srcRow1 + sx0;
                final int i11 = srcRow1 + sx1;
                final int p00 = i00 < yLimit ? (nv21[i00] & 0xFF) : 0;
                final int p10 = i10 < yLimit ? (nv21[i10] & 0xFF) : p00;
                final int p01 = i01 < yLimit ? (nv21[i01] & 0xFF) : p00;
                final int p11 = i11 < yLimit ? (nv21[i11] & 0xFF) : p00;
                out[dstRow + x] = (byte) ((p00 + p10 + p01 + p11 + 2) >> 2);
            }
        }
        return out;
    }

    /**
     * Converts OpenGL ES GL_RGBA/GL_UNSIGNED_BYTE readback bytes [R, G, B, A, ...] into NV21,
     * applying the mandatory OpenGL bottom-to-top vertical flip (srcRow = height - 1 - row).
     */
    public static byte[] rgbToNv21(final byte[] rgbaBytes, final int width, final int height) {
        if (rgbaBytes == null || width <= 0 || height <= 0) {
            return new byte[0];
        }
        final int ySize = width * height;
        final int chromaWidth = width / 2;
        final int chromaHeight = height / 2;
        final byte[] nv21 = new byte[ySize + chromaWidth * chromaHeight * 2];
        final int srcRowBytes = width * 4;
        int uvPos = ySize;

        for (int y = 0; y < height; y++) {
            final int srcY = height - 1 - y;
            final int srcRowOff = srcY * srcRowBytes;
            final int dstYOff = y * width;
            final boolean sampleChromaRow = ((y & 1) == 0) && ((y >> 1) < chromaHeight);

            for (int x = 0; x < width; x++) {
                final int pxOff = srcRowOff + (x * 4);
                final int r = pxOff + 2 < rgbaBytes.length ? (rgbaBytes[pxOff] & 0xFF) : 0;
                final int g = pxOff + 2 < rgbaBytes.length ? (rgbaBytes[pxOff + 1] & 0xFF) : 0;
                final int b = pxOff + 2 < rgbaBytes.length ? (rgbaBytes[pxOff + 2] & 0xFF) : 0;

                final int yVal = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
                nv21[dstYOff + x] = (byte) clampByte(yVal);

                if (sampleChromaRow && ((x & 1) == 0) && ((x >> 1) < chromaWidth) && uvPos + 1 < nv21.length) {
                    final int uVal = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
                    final int vVal = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
                    nv21[uvPos++] = (byte) clampByte(vVal);
                    nv21[uvPos++] = (byte) clampByte(uVal);
                }
            }
        }
        return nv21;
    }

    /**
     * Converts OpenGL ES GL_RGBA little-endian int[] pixels (R in bits 0..7, G in 8..15, B in 16..23)
     * into NV21, applying the mandatory OpenGL bottom-to-top vertical flip (srcRow = height - 1 - row).
     */
    public static byte[] rgbToNv21(final int[] rgbaPixels, final int width, final int height) {
        if (rgbaPixels == null || width <= 0 || height <= 0) {
            return new byte[0];
        }
        final int ySize = width * height;
        final int chromaWidth = width / 2;
        final int chromaHeight = height / 2;
        final byte[] nv21 = new byte[ySize + chromaWidth * chromaHeight * 2];
        int uvPos = ySize;

        for (int y = 0; y < height; y++) {
            final int srcY = height - 1 - y;
            final int srcRowOff = srcY * width;
            final int dstYOff = y * width;
            final boolean sampleChromaRow = ((y & 1) == 0) && ((y >> 1) < chromaHeight);

            for (int x = 0; x < width; x++) {
                final int idx = srcRowOff + x;
                final int px = idx < rgbaPixels.length ? rgbaPixels[idx] : 0;
                final int r = px & 0xFF;
                final int g = (px >>> 8) & 0xFF;
                final int b = (px >>> 16) & 0xFF;

                final int yVal = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
                nv21[dstYOff + x] = (byte) clampByte(yVal);

                if (sampleChromaRow && ((x & 1) == 0) && ((x >> 1) < chromaWidth) && uvPos + 1 < nv21.length) {
                    final int uVal = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
                    final int vVal = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
                    nv21[uvPos++] = (byte) clampByte(vVal);
                    nv21[uvPos++] = (byte) clampByte(uVal);
                }
            }
        }
        return nv21;
    }

    /**
     * Scales camera intrinsics to (targetW, targetH) or falls back to a safe synthetic pinhole model
     * (fx = fy = 0.85 * max(w, h), cx = w / 2, cy = h / 2) if intrDims are missing or invalid.
     */
    public static float[] resolveSafeIntrinsics(
        final float[] primaryFocal,
        final float[] primaryPrincipal,
        final int[] primaryDims,
        final float[] fallbackFocal,
        final float[] fallbackPrincipal,
        final int[] fallbackDims,
        final int targetW,
        final int targetH
    ) {
        final float[] primary = tryScaleIntrinsics(primaryFocal, primaryPrincipal, primaryDims, targetW, targetH);
        if (primary != null) {
            return primary;
        }
        final float[] secondary = tryScaleIntrinsics(fallbackFocal, fallbackPrincipal, fallbackDims, targetW, targetH);
        if (secondary != null) {
            return secondary;
        }
        final float f = 0.85f * Math.max(targetW, targetH);
        return new float[] { f, f, targetW * 0.5f, targetH * 0.5f };
    }

    private static float[] tryScaleIntrinsics(
        final float[] focal,
        final float[] principal,
        final int[] dims,
        final int targetW,
        final int targetH
    ) {
        if (
            focal == null || focal.length < 2 ||
            principal == null || principal.length < 2 ||
            dims == null || dims.length < 2 ||
            dims[0] <= 0 || dims[1] <= 0 ||
            targetW <= 0 || targetH <= 0
        ) {
            return null;
        }
        if (
            !Float.isFinite(focal[0]) || focal[0] <= 0.0f ||
            !Float.isFinite(focal[1]) || focal[1] <= 0.0f ||
            !Float.isFinite(principal[0]) || !Float.isFinite(principal[1])
        ) {
            return null;
        }
        final float sx = targetW / (float) dims[0];
        final float sy = targetH / (float) dims[1];
        return new float[] {
            focal[0] * sx,
            focal[1] * sy,
            principal[0] * sx,
            principal[1] * sy
        };
    }

    /**
     * Filters an ARCore PointCloud FloatBuffer (x, y, z, confidence) into packed XYZ vertices for
     * immediate live GL_POINTS feedback from Frame 1 (0 KF), keeping conf >= minConfidence up to maxPoints.
     */
    public static float[] extractVisualPointCloudVertices(
        final FloatBuffer pointsBuf,
        final float minConfidence,
        final int maxPoints
    ) {
        if (pointsBuf == null || maxPoints <= 0) {
            return new float[0];
        }
        final int limit = pointsBuf.limit();
        final int totalPts = limit / 4;
        if (totalPts <= 0) {
            return new float[0];
        }
        final int cap = Math.min(totalPts, maxPoints);
        final float[] tmp = new float[cap * 3];
        int outIdx = 0;
        for (int i = 0; i + 3 < limit && outIdx + 2 < tmp.length; i += 4) {
            final float conf = pointsBuf.get(i + 3);
            if (conf >= minConfidence) {
                final float px = pointsBuf.get(i);
                final float py = pointsBuf.get(i + 1);
                final float pz = pointsBuf.get(i + 2);
                if (Float.isFinite(px) && Float.isFinite(py) && Float.isFinite(pz)) {
                    tmp[outIdx++] = px;
                    tmp[outIdx++] = py;
                    tmp[outIdx++] = pz;
                }
            }
        }
        if (outIdx == tmp.length) {
            return tmp;
        }
        final float[] exact = new float[outIdx];
        System.arraycopy(tmp, 0, exact, 0, outIdx);
        return exact;
    }

    /**
     * Persistent circular ring buffer of world-space 3D VIO points (x, y, z) so live GL_POINTS
     * remain visible as the operator walks around the stockpile even across sparse/empty frames.
     */
    public static final class LivePointCloudAccumulator {
        private final int maxPoints;
        private final float[] buffer;
        private int writeIdx = 0;
        private int count = 0;

        public LivePointCloudAccumulator(final int maxPoints) {
            this.maxPoints = Math.max(1, maxPoints);
            this.buffer = new float[this.maxPoints * 3];
        }

        public synchronized void clear() {
            writeIdx = 0;
            count = 0;
        }

        public synchronized int size() {
            return count;
        }

        public synchronized int appendFromPointCloud(
            final FloatBuffer pointsBuf,
            final float minConfidence,
            final int maxPerFrame
        ) {
            if (pointsBuf == null || maxPerFrame <= 0) {
                return 0;
            }
            final int limit = pointsBuf.limit();
            final int totalPts = limit / 4;
            if (totalPts <= 0) {
                return 0;
            }
            final int stride = totalPts > maxPerFrame ? Math.max(1, totalPts / maxPerFrame) : 1;
            int added = 0;
            for (int p = 0; p < totalPts && added < maxPerFrame; p += stride) {
                final int i = p * 4;
                if (i + 3 >= limit) {
                    break;
                }
                final float conf = pointsBuf.get(i + 3);
                if (conf < minConfidence) {
                    continue;
                }
                final float px = pointsBuf.get(i);
                final float py = pointsBuf.get(i + 1);
                final float pz = pointsBuf.get(i + 2);
                if (!Float.isFinite(px) || !Float.isFinite(py) || !Float.isFinite(pz)) {
                    continue;
                }
                final int base = writeIdx * 3;
                buffer[base] = px;
                buffer[base + 1] = py;
                buffer[base + 2] = pz;
                writeIdx = (writeIdx + 1) % maxPoints;
                if (count < maxPoints) {
                    count++;
                }
                added++;
            }
            return added;
        }

        public synchronized float[] snapshot() {
            if (count <= 0) {
                return null;
            }
            final float[] out = new float[count * 3];
            System.arraycopy(buffer, 0, out, 0, count * 3);
            return out;
        }
    }

    private static int clampByte(final int v) {
        if (v < 0) return 0;
        if (v > 255) return 255;
        return v;
    }

    /**
     * Immutable atomic burst candidate container.
     */
    public static final class BurstCandidate {
        public final double blurScore;
        public final byte[] nv21;
        public final byte[] lumaSmall;
        public final int width;
        public final int height;
        public final float[] rWc;
        public final float[] tWc;
        public final float[] intr;
        public final long timestampNs;
        public final float pitchDeg;
        public final float rollDeg;
        public final boolean fromGlFallback;

        public BurstCandidate(
            final double blurScore,
            final byte[] nv21,
            final byte[] lumaSmall,
            final int width,
            final int height,
            final float[] rWc,
            final float[] tWc,
            final float[] intr,
            final long timestampNs,
            final float pitchDeg,
            final float rollDeg,
            final boolean fromGlFallback
        ) {
            this.blurScore = blurScore;
            this.nv21 = nv21;
            this.lumaSmall = lumaSmall;
            this.width = width;
            this.height = height;
            this.rWc = rWc;
            this.tWc = tWc;
            this.intr = intr;
            this.timestampNs = timestampNs;
            this.pitchDeg = pitchDeg;
            this.rollDeg = rollDeg;
            this.fromGlFallback = fromGlFallback;
        }

        public boolean isComplete() {
            return Double.isFinite(blurScore) &&
                blurScore >= 0.0 &&
                nv21 != null && nv21.length > 0 &&
                lumaSmall != null && lumaSmall.length > 0 &&
                width > 0 && height > 0 &&
                rWc != null && rWc.length == 9 &&
                tWc != null && tWc.length == 3 &&
                intr != null && intr.length == 4;
        }
    }

    public interface CandidateExtractor {
        BurstCandidate extract() throws Exception;
    }

    /**
     * Pure atomic Best-of-Burst state machine:
     * - Never mutates bestBlur before full extraction succeeds (eliminates atomic corruption bug).
     * - Retains any valid frame (blurScore >= 0.0), prioritizing frames >= 8.0 and allowing low-contrast
     *   timeout commit at BURST_WINDOW_MS (220 ms) so 0 KF deadlock is impossible.
     * - Escalates to GL readback fallback after >= 8 consecutive acquireCameraImage() failures.
     * - Emits concise Dark Cockpit diagnostic codes (IMG · NYA / ERR / FMT / INT / GYR / GLF).
     */
    public static final class BurstCaptureState {
        private boolean active = false;
        private long burstStartMs = 0L;
        private double bestBlur = -1.0;
        private BurstCandidate bestCandidate = null;

        private int consecutiveAcquireFailures = 0;
        private boolean glFallbackActive = false;
        private long glFallbackRequestedAtMs = 0L;
        private String lastDiagCode = null;
        private long capturingStartedAtMs = 0L;
        private long lastCandidateAcceptedAtMs = 0L;

        public void resetAll(final long nowMs) {
            clearBurst();
            consecutiveAcquireFailures = 0;
            glFallbackActive = false;
            glFallbackRequestedAtMs = 0L;
            lastDiagCode = null;
            capturingStartedAtMs = nowMs;
            lastCandidateAcceptedAtMs = 0L;
        }

        public void clearBurst() {
            active = false;
            burstStartMs = 0L;
            bestBlur = -1.0;
            bestCandidate = null;
            glFallbackRequestedAtMs = 0L;
        }

        public void markGlFallbackRequested(final long nowMs) {
            if (active && glFallbackRequestedAtMs == 0L) {
                glFallbackRequestedAtMs = nowMs;
            }
        }

        public boolean isTimedOutWithNoCandidate(final long nowMs, final long thresholdMs) {
            return active && bestCandidate == null && burstStartMs > 0L && (nowMs - burstStartMs) >= thresholdMs;
        }

        public boolean shouldBypassGyroForDeadlock(final long nowMs, final long thresholdMs) {
            if (!active || bestCandidate != null) {
                return false;
            }
            final long refMs = Math.max(capturingStartedAtMs, lastCandidateAcceptedAtMs);
            return refMs > 0L && (nowMs - refMs) >= thresholdMs;
        }

        public void beginBurstIfNeeded(final long nowMs) {
            if (!active) {
                active = true;
                burstStartMs = nowMs;
                bestBlur = -1.0;
                bestCandidate = null;
            }
        }

        public boolean isActive() {
            return active;
        }

        public long getBurstStartMs() {
            return burstStartMs;
        }

        public double getBestBlur() {
            return bestBlur;
        }

        public BurstCandidate getBestCandidate() {
            return bestCandidate;
        }

        public int getConsecutiveAcquireFailures() {
            return consecutiveAcquireFailures;
        }

        public boolean isGlFallbackActive() {
            return glFallbackActive;
        }

        public String getLastDiagCode() {
            return lastDiagCode;
        }

        public boolean shouldRequestGlFallback() {
            return active &&
                bestCandidate == null &&
                (glFallbackActive || consecutiveAcquireFailures >= GL_FALLBACK_FAILURE_THRESHOLD);
        }

        /**
         * Returns true if blurScore can improve the current burst candidate.
         * Always accepts >= 0.0 when no candidate exists yet; higher scores win (automatically prioritizing >= 8.0).
         */
        public boolean shouldEvaluateScore(final double blurScore) {
            if (!Double.isFinite(blurScore) || blurScore < 0.0) {
                return false;
            }
            return bestCandidate == null || blurScore > bestBlur;
        }

        /**
         * Atomically runs extractor and updates bestBlur + bestCandidate ONLY if extraction succeeds
         * completely. Any thrown exception leaves previous bestBlur and bestCandidate intact.
         */
        public boolean tryAcceptCandidate(
            final double blurScore,
            final long nowMs,
            final CandidateExtractor extractor
        ) {
            if (!active || !shouldEvaluateScore(blurScore) || extractor == null) {
                return false;
            }
            final BurstCandidate candidate;
            try {
                candidate = extractor.extract();
            } catch (Throwable t) {
                recordAcquireFailure(DIAG_ERR, nowMs);
                return false;
            }
            if (candidate == null || !candidate.isComplete()) {
                recordAcquireFailure(DIAG_ERR, nowMs);
                return false;
            }
            return commitExtractedCandidate(candidate, nowMs);
        }

        /**
         * Atomically accepts a pre-built candidate if complete and strictly better than current best.
         */
        public boolean commitExtractedCandidate(final BurstCandidate candidate, final long nowMs) {
            if (!active || candidate == null || !candidate.isComplete()) {
                return false;
            }
            if (bestCandidate != null && candidate.blurScore <= bestBlur) {
                return false;
            }
            // Atomic swap of both score and payload
            this.bestCandidate = candidate;
            this.bestBlur = candidate.blurScore;
            this.lastCandidateAcceptedAtMs = nowMs;
            this.glFallbackRequestedAtMs = 0L;
            if (candidate.fromGlFallback) {
                this.lastDiagCode = DIAG_GLF;
            } else {
                recordAcquireSuccess();
            }
            return true;
        }

        public void recordAcquireSuccess() {
            consecutiveAcquireFailures = 0;
            glFallbackActive = false;
            if (
                DIAG_NYA.equals(lastDiagCode) ||
                DIAG_ERR.equals(lastDiagCode) ||
                DIAG_FMT.equals(lastDiagCode) ||
                DIAG_GLF.equals(lastDiagCode)
            ) {
                lastDiagCode = null;
            }
        }

        public void recordAcquireFailure(final String diagCode, final long nowMs) {
            consecutiveAcquireFailures++;
            lastDiagCode = diagCode != null ? diagCode : DIAG_ERR;
            if (consecutiveAcquireFailures >= GL_FALLBACK_FAILURE_THRESHOLD) {
                glFallbackActive = true;
            }
        }

        public void recordNonAcquireDiag(final String diagCode) {
            if (!DIAG_GLF.equals(lastDiagCode)) {
                lastDiagCode = diagCode;
            }
        }

        public boolean isBurstFinished(
            final long nowMs,
            final float gyroNormRadS,
            final float speedAlertGyroRadS
        ) {
            if (!active) {
                return false;
            }
            if (
                bestCandidate == null &&
                glFallbackRequestedAtMs > 0L &&
                (nowMs - glFallbackRequestedAtMs) < GL_FALLBACK_GRACE_MS
            ) {
                return false;
            }
            final boolean timedOut = (nowMs - burstStartMs) >= BURST_WINDOW_MS;
            final boolean earlySharpReady =
                bestCandidate != null &&
                bestBlur >= BLUR_EARLY_COMMIT_THRESHOLD &&
                gyroNormRadS < speedAlertGyroRadS;
            return timedOut || earlySharpReady;
        }

        public BurstCandidate consumeCommittedCandidate() {
            final BurstCandidate winner = bestCandidate;
            clearBurst();
            return winner;
        }

        /**
         * Dark Cockpit visibility rule: show diagnostic code in Copper only when GL fallback is active
         * OR CAPTURING_WALK has gone > 1000 ms without accepting a capture candidate.
         */
        public boolean shouldShowDiagCode(final long nowMs) {
            if (lastDiagCode == null) {
                return false;
            }
            if (DIAG_GLF.equals(lastDiagCode)) {
                return true;
            }
            final long refMs = Math.max(capturingStartedAtMs, lastCandidateAcceptedAtMs);
            return refMs > 0L && (nowMs - refMs) > DIAG_DISPLAY_DELAY_MS;
        }
    }

    /**
     * Per-cell trimmed-median ground aggregator (0.25 m cells) replacing biased min(y) retention.
     * Prevents -3*sigma floor sink from downward ARCore plane noise while rejecting elevated outliers.
     */
    public static final class GroundCellAggregator {
        public static final float DEFAULT_CELL_SIZE_M = 0.25f;
        private static final int MAX_SAMPLES_PER_CELL = 15;

        private static final class CellBucket {
            final float[] xs = new float[MAX_SAMPLES_PER_CELL];
            final float[] ys = new float[MAX_SAMPLES_PER_CELL];
            final float[] zs = new float[MAX_SAMPLES_PER_CELL];
            int count = 0;
            int writeIdx = 0;

            void add(final float x, final float y, final float z) {
                xs[writeIdx] = x;
                ys[writeIdx] = y;
                zs[writeIdx] = z;
                writeIdx = (writeIdx + 1) % MAX_SAMPLES_PER_CELL;
                if (count < MAX_SAMPLES_PER_CELL) {
                    count++;
                }
            }

            float[] computeTrimmedMedianPoint() {
                final int n = count;
                if (n <= 0) {
                    return null;
                }
                if (n == 1) {
                    return new float[] { xs[0], ys[0], zs[0] };
                }
                final float[] sortedY = Arrays.copyOf(ys, n);
                Arrays.sort(sortedY);
                final int trim = n >= 5 ? Math.max(1, (int) Math.floor(n * 0.15)) : 0;
                final int lo = Math.min(trim, (n - 1) / 2);
                final int hi = Math.max(lo, n - 1 - lo);
                final float yLo = sortedY[lo];
                final float yHi = sortedY[hi];
                final int mid = (lo + hi) / 2;
                final float medY = ((hi - lo) % 2 == 1)
                    ? 0.5f * (sortedY[mid] + sortedY[mid + 1])
                    : sortedY[mid];

                double sumX = 0.0;
                double sumZ = 0.0;
                int kept = 0;
                for (int i = 0; i < n; i++) {
                    if (ys[i] >= yLo - 1e-6f && ys[i] <= yHi + 1e-6f) {
                        sumX += xs[i];
                        sumZ += zs[i];
                        kept++;
                    }
                }
                if (kept <= 0) {
                    return new float[] { xs[0], medY, zs[0] };
                }
                return new float[] { (float) (sumX / kept), medY, (float) (sumZ / kept) };
            }
        }

        private final float cellSizeM;
        private final int maxCells;
        private final Map<Long, CellBucket> cells = new HashMap<>();

        public GroundCellAggregator(final int maxCells) {
            this(DEFAULT_CELL_SIZE_M, maxCells);
        }

        public GroundCellAggregator(final float cellSizeM, final int maxCells) {
            this.cellSizeM = Math.max(0.05f, cellSizeM);
            this.maxCells = Math.max(1, maxCells);
        }

        public void clear() {
            cells.clear();
        }

        public int size() {
            return cells.size();
        }

        public void addSample(final float[] pt, final float maxAllowedY) {
            if (
                pt == null || pt.length < 3 ||
                !Float.isFinite(pt[0]) || !Float.isFinite(pt[1]) || !Float.isFinite(pt[2]) ||
                pt[1] > maxAllowedY
            ) {
                return;
            }
            final int gx = (int) Math.floor(pt[0] / cellSizeM);
            final int gz = (int) Math.floor(pt[2] / cellSizeM);
            final long key = (((long) (gx & 0xFFFFFFFFL)) << 32) | ((long) (gz & 0xFFFFFFFFL));
            CellBucket bucket = cells.get(key);
            if (bucket == null) {
                if (cells.size() >= maxCells) {
                    return;
                }
                bucket = new CellBucket();
                cells.put(key, bucket);
            }
            bucket.add(pt[0], pt[1], pt[2]);
        }

        public List<float[]> snapshotTrimmedMedians() {
            final List<float[]> out = new ArrayList<>(cells.size());
            for (CellBucket bucket : cells.values()) {
                final float[] med = bucket.computeTrimmedMedianPoint();
                if (med != null) {
                    out.add(med);
                }
            }
            return out;
        }
    }

    /**
     * Adapts initial voxel size to stockpile walk-ring median radius so medium/large piles
     * do not prematurely saturate SpatialVoxelCloud.DEFAULT_MAX_VOXELS (24,000).
     */
    public static float adaptVoxelSizeForRadius(final float walkMedianRadiusM) {
        if (!Float.isFinite(walkMedianRadiusM) || walkMedianRadiusM <= 2.0f) {
            return SpatialVoxelCloud.DEFAULT_VOXEL_SIZE_M;
        }
        if (walkMedianRadiusM <= 6.0f) {
            return 0.06f;
        }
        return 0.10f;
    }

    /**
     * Result of stratified 2D depth extraction including upper-half (peak) and lower-half (toe) coverage counts.
     */
    public static final class StratifiedDepthResult {
        public final List<float[]> points;
        public final int peakHalfCount;
        public final int toeHalfCount;

        public StratifiedDepthResult(
            final List<float[]> points,
            final int peakHalfCount,
            final int toeHalfCount
        ) {
            this.points = points;
            this.peakHalfCount = peakHalfCount;
            this.toeHalfCount = toeHalfCount;
        }
    }

    /**
     * Unprojects 16-bit ARCore Depth (Raw or Fused) using a uniform 2D spatial grid across 100% of frame
     * width and height (never top-down raster truncation), covering 300..8500 mm with confidence weighting.
     */
    public static StratifiedDepthResult extractStratifiedDepthPoints3D(
        final short[] depthMm,
        final byte[] depthConf,
        final int width,
        final int height,
        final float fx,
        final float fy,
        final float cx,
        final float cy,
        final float[] camToWorld16,
        final int scanStride,
        final int maxPoints
    ) {
        return extractStratifiedDepthPoints3D(
            depthMm,
            depthConf,
            width,
            height,
            fx,
            fy,
            cx,
            cy,
            camToWorld16,
            scanStride,
            maxPoints,
            false,
            8500
        );
    }

    /**
     * Unprojects 16-bit ARCore Depth (Raw or Fused fallback) with anti-sky, flying-pixel 4-neighbor
     * discontinuity rejection, distance-gated confidence thresholds, and reduced weight (0.4f) for Fused fallback.
     */
    public static StratifiedDepthResult extractStratifiedDepthPoints3D(
        final short[] depthMm,
        final byte[] depthConf,
        final int width,
        final int height,
        final float fx,
        final float fy,
        final float cx,
        final float cy,
        final float[] camToWorld16,
        final int scanStride,
        final int maxPoints,
        final boolean isFusedFallback,
        final int maxDepthMm
    ) {
        final int target = Math.max(1, maxPoints);
        final List<float[]> out = new ArrayList<>(Math.min(target, 1280));
        if (
            depthMm == null ||
            width <= 0 ||
            height <= 0 ||
            depthMm.length < width * height ||
            camToWorld16 == null ||
            camToWorld16.length < 16 ||
            fx <= 1.0f ||
            fy <= 1.0f
        ) {
            return new StratifiedDepthResult(out, 0, 0);
        }

        final int effectiveMaxMm = isFusedFallback
            ? Math.min(Math.max(300, maxDepthMm), 4500)
            : Math.min(Math.max(300, maxDepthMm), 8500);
        final double aspect = width / (double) height;
        final int gridRows = Math.max(1, Math.min(height, (int) Math.round(Math.sqrt(target / Math.max(0.25, aspect)))));
        final int gridCols = Math.max(1, Math.min(width, (int) Math.round(target / (double) gridRows)));
        final int safeStride = Math.max(1, scanStride);
        final int halfV = height / 2;
        final float skyTopVThreshold = height * 0.40f;
        final float camY = camToWorld16[13];
        int peakCount = 0;
        int toeCount = 0;

        for (int gr = 0; gr < gridRows && out.size() < target; gr++) {
            final int v0 = (gr * height) / gridRows;
            final int v1 = Math.max(v0 + 1, ((gr + 1) * height) / gridRows);
            final int cellH = v1 - v0;
            final int stepV = Math.max(1, Math.min(safeStride, Math.max(1, cellH / 2)));

            for (int gc = 0; gc < gridCols && out.size() < target; gc++) {
                final int u0 = (gc * width) / gridCols;
                final int u1 = Math.max(u0 + 1, ((gc + 1) * width) / gridCols);
                final int cellW = u1 - u0;
                final int stepU = Math.max(1, Math.min(safeStride, Math.max(1, cellW / 2)));

                int bestU = -1;
                int bestV = -1;
                int bestMm = 0;
                int bestConf = -1;

                for (int v = v0; v < v1; v += stepV) {
                    final int rowOff = v * width;
                    for (int u = u0; u < u1; u += stepU) {
                        final int idx = rowOff + u;
                        final int mm = depthMm[idx] & 0xFFFF;
                        if (mm < 300 || mm > effectiveMaxMm) {
                            continue;
                        }
                        final int conf;
                        if (depthConf != null && idx < depthConf.length) {
                            conf = depthConf[idx] & 0xFF;
                            final int minConf = (mm > 3500) ? 128 : 64;
                            if (conf < minConf) {
                                continue;
                            }
                        } else {
                            conf = 192;
                        }
                        if (hasValidNeighborDiscontinuity(depthMm, depthConf, width, height, u, v, stepU, stepV, mm)) {
                            continue;
                        }
                        if (conf > bestConf) {
                            bestConf = conf;
                            bestU = u;
                            bestV = v;
                            bestMm = mm;
                            if (conf >= 240) {
                                break;
                            }
                        }
                    }
                    if (bestConf >= 240) {
                        break;
                    }
                }

                if (bestU >= 0) {
                    final float rxRaw = (bestU - cx) / fx;
                    final float ryRaw = -((bestV - cy) / fy);
                    final float rzRaw = -1.0f;
                    final float rNorm = (float) Math.sqrt(rxRaw * rxRaw + ryRaw * ryRaw + rzRaw * rzRaw);
                    final float rx = rNorm > 1e-6f ? (rxRaw / rNorm) : 0.0f;
                    final float ry = rNorm > 1e-6f ? (ryRaw / rNorm) : 0.0f;
                    final float rz = rNorm > 1e-6f ? (rzRaw / rNorm) : -1.0f;
                    final float worldDirX = camToWorld16[0] * rx + camToWorld16[4] * ry + camToWorld16[8] * rz;
                    final float worldDirY = camToWorld16[1] * rx + camToWorld16[5] * ry + camToWorld16[9] * rz;
                    final float worldDirZ = camToWorld16[2] * rx + camToWorld16[6] * ry + camToWorld16[10] * rz;
                    final float worldDirNorm = (float) Math.sqrt(
                        worldDirX * worldDirX + worldDirY * worldDirY + worldDirZ * worldDirZ
                    );
                    final float rayDirY = worldDirNorm > 1e-6f ? (worldDirY / worldDirNorm) : worldDirY;

                    final float dM = bestMm * 0.001f;
                    final float xc = rxRaw * dM;
                    final float yc = ryRaw * dM;
                    final float zc = -dM;
                    final float wx = camToWorld16[0] * xc + camToWorld16[4] * yc + camToWorld16[8] * zc + camToWorld16[12];
                    final float wy = camToWorld16[1] * xc + camToWorld16[5] * yc + camToWorld16[9] * zc + camToWorld16[13];
                    final float wz = camToWorld16[2] * xc + camToWorld16[6] * yc + camToWorld16[10] * zc + camToWorld16[14];

                    if (!Float.isFinite(wx) || !Float.isFinite(wy) || !Float.isFinite(wz)) {
                        continue;
                    }
                    // Anti-sky filter: discard near ascending rays / sky spikes without clipping real > 4.5 m crests
                    if (Float.isFinite(camY) && wy > camY + 2.8f && dM < 4.0f) {
                        continue;
                    }
                    if (rayDirY > 0.55f && bestV < skyTopVThreshold && dM < 4.5f) {
                        continue;
                    }

                    final float confNorm = bestConf / 255.0f;
                    final float weight = isFusedFallback
                        ? 0.4f
                        : ((depthConf != null) ? (1.0f + 1.5f * confNorm) : 1.8f);
                    out.add(new float[] { wx, wy, wz, weight });
                    if (bestV < halfV) {
                        peakCount++;
                    } else {
                        toeCount++;
                    }
                }
            }
        }
        return new StratifiedDepthResult(out, peakCount, toeCount);
    }

    private static boolean hasValidNeighborDiscontinuity(
        final short[] depthMm,
        final byte[] depthConf,
        final int width,
        final int height,
        final int u,
        final int v,
        final int stepU,
        final int stepV,
        final int mm
    ) {
        final float denom = (float) Math.max(mm, 300);
        final int[] du = { -stepU, stepU, 0, 0 };
        final int[] dv = { 0, 0, -stepV, stepV };
        for (int i = 0; i < 4; i++) {
            final int nu = u + du[i];
            final int nv = v + dv[i];
            if (nu < 0 || nu >= width || nv < 0 || nv >= height) {
                continue;
            }
            final int nIdx = nv * width + nu;
            final int dNeighbor = depthMm[nIdx] & 0xFFFF;
            if (dNeighbor < 300 || dNeighbor > 15000) {
                continue;
            }
            if (depthConf != null && nIdx < depthConf.length && (depthConf[nIdx] & 0xFF) < 64) {
                continue;
            }
            if (Math.abs(dNeighbor - mm) / denom > 0.12f) {
                return true;
            }
        }
        return false;
    }

    /**
     * Thread-safe bounded-memory 3D spatial voxel hash replacing fixed-cap VIO/Depth point lists.
     * Accumulates weighted centroids per voxel and automatically coarsens voxel size when capacity
     * is reached so arbitrarily large stockpiles (0.5 m .. 60+ m) never saturate or drop new geometry.
     */
    public static final class SpatialVoxelCloud {
        public static final float DEFAULT_VOXEL_SIZE_M = 0.03f;
        public static final float MAX_VOXEL_SIZE_M = 0.48f;
        public static final int DEFAULT_MAX_VOXELS = 24_000;
        private static final float HARD_CAP_VOXEL_SIZE_M = 1.92f;

        public static float adaptVoxelSizeForRadius(final float walkMedianRadiusM) {
            return CapturePipelineHelper.adaptVoxelSizeForRadius(walkMedianRadiusM);
        }

        private static final class VoxelCell {
            float sumX;
            float sumY;
            float sumZ;
            float sumW;
            float maxWeight;
            int count;
        }

        private float voxelSizeM;
        private final float initialVoxelSizeM;
        private final int maxVoxels;
        private final HashMap<Long, VoxelCell> cells = new HashMap<>(2048);

        public SpatialVoxelCloud() {
            this(DEFAULT_VOXEL_SIZE_M, DEFAULT_MAX_VOXELS);
        }

        public SpatialVoxelCloud(final float initialVoxelSizeM, final int maxVoxels) {
            this.initialVoxelSizeM = Math.max(0.02f, initialVoxelSizeM);
            this.voxelSizeM = this.initialVoxelSizeM;
            this.maxVoxels = Math.max(64, maxVoxels);
        }

        public synchronized void clear() {
            cells.clear();
            voxelSizeM = initialVoxelSizeM;
        }

        public synchronized int size() {
            return cells.size();
        }

        public synchronized float getVoxelSizeM() {
            return voxelSizeM;
        }

        public synchronized boolean addPoint(
            final float x,
            final float y,
            final float z,
            final float weight
        ) {
            if (
                !Float.isFinite(x) ||
                !Float.isFinite(y) ||
                !Float.isFinite(z) ||
                !Float.isFinite(weight) ||
                weight <= 0.0f
            ) {
                return false;
            }
            long key = encodeVoxelKey(x, y, z, voxelSizeM);
            VoxelCell cell = cells.get(key);
            while (cell == null && cells.size() >= maxVoxels) {
                if (!coarsenInPlace()) {
                    break;
                }
                key = encodeVoxelKey(x, y, z, voxelSizeM);
                cell = cells.get(key);
            }
            if (cell == null) {
                if (cells.size() >= maxVoxels) {
                    return false;
                }
                cell = new VoxelCell();
                cells.put(key, cell);
            }
            cell.sumX += x * weight;
            cell.sumY += y * weight;
            cell.sumZ += z * weight;
            cell.sumW += weight;
            if (weight > cell.maxWeight) {
                cell.maxWeight = weight;
            }
            cell.count++;
            return true;
        }

        public synchronized int addAll(final List<float[]> pts, final float fallbackWeight) {
            if (pts == null || pts.isEmpty()) {
                return 0;
            }
            int accepted = 0;
            for (int i = 0; i < pts.size(); i++) {
                final float[] p = pts.get(i);
                if (p == null || p.length < 3) {
                    continue;
                }
                final float w = (p.length >= 4 && Float.isFinite(p[3]) && p[3] > 0.0f) ? p[3] : fallbackWeight;
                if (addPoint(p[0], p[1], p[2], w)) {
                    accepted++;
                }
            }
            return accepted;
        }

        public synchronized List<float[]> snapshotMetrologyPoints() {
            final List<float[]> out = new ArrayList<>(cells.size());
            for (VoxelCell c : cells.values()) {
                if (c.sumW <= 0.0f) {
                    continue;
                }
                final float invW = 1.0f / c.sumW;
                out.add(new float[] {
                    c.sumX * invW,
                    c.sumY * invW,
                    c.sumZ * invW,
                    c.maxWeight > 0.0f ? c.maxWeight : 1.0f
                });
            }
            return out;
        }

        public synchronized float[] snapshotVisualVertices(final int maxPoints) {
            final int total = cells.size();
            if (total <= 0 || maxPoints <= 0) {
                return null;
            }
            final int target = Math.min(total, maxPoints);
            final float[] out = new float[target * 3];
            final int stride = total > target ? Math.max(1, total / target) : 1;
            int seen = 0;
            int outFloats = 0;
            for (VoxelCell c : cells.values()) {
                if ((seen++ % stride) != 0) {
                    continue;
                }
                if (c.sumW <= 0.0f) {
                    continue;
                }
                final float invW = 1.0f / c.sumW;
                out[outFloats++] = c.sumX * invW;
                out[outFloats++] = c.sumY * invW;
                out[outFloats++] = c.sumZ * invW;
                if (outFloats >= out.length) {
                    break;
                }
            }
            return outFloats >= 3 ? (outFloats == out.length ? out : Arrays.copyOf(out, outFloats)) : null;
        }

        public synchronized boolean ensureMinVoxelSize(final float targetVoxelSizeM) {
            if (!Float.isFinite(targetVoxelSizeM) || targetVoxelSizeM <= voxelSizeM + 1e-4f) {
                return false;
            }
            final float capLimit = (maxVoxels < DEFAULT_MAX_VOXELS) ? HARD_CAP_VOXEL_SIZE_M : MAX_VOXEL_SIZE_M;
            final float nextSize = Math.min(capLimit, targetVoxelSizeM);
            if (nextSize <= voxelSizeM + 1e-4f) {
                return false;
            }
            rehashToVoxelSize(nextSize);
            return true;
        }

        private boolean coarsenInPlace() {
            final float capLimit = (maxVoxels < DEFAULT_MAX_VOXELS) ? HARD_CAP_VOXEL_SIZE_M : MAX_VOXEL_SIZE_M;
            if (voxelSizeM >= capLimit - 1e-4f) {
                return false;
            }
            final float nextSize = Math.min(capLimit, voxelSizeM * 2.0f);
            rehashToVoxelSize(nextSize);
            return true;
        }

        private void rehashToVoxelSize(final float nextSize) {
            final HashMap<Long, VoxelCell> merged = new HashMap<>(Math.max(64, cells.size() / 2));
            for (VoxelCell c : cells.values()) {
                if (c.sumW <= 0.0f) {
                    continue;
                }
                final float invW = 1.0f / c.sumW;
                final float cx = c.sumX * invW;
                final float cy = c.sumY * invW;
                final float cz = c.sumZ * invW;
                final long k = encodeVoxelKey(cx, cy, cz, nextSize);
                VoxelCell dst = merged.get(k);
                if (dst == null) {
                    dst = new VoxelCell();
                    merged.put(k, dst);
                }
                dst.sumX += c.sumX;
                dst.sumY += c.sumY;
                dst.sumZ += c.sumZ;
                dst.sumW += c.sumW;
                if (c.maxWeight > dst.maxWeight) {
                    dst.maxWeight = c.maxWeight;
                }
                dst.count += c.count;
            }
            voxelSizeM = nextSize;
            cells.clear();
            cells.putAll(merged);
        }

        private static long encodeVoxelKey(
            final float x,
            final float y,
            final float z,
            final float voxelSizeM
        ) {
            final long vx = clamp21Bits(Math.round(Math.floor(x / voxelSizeM)));
            final long vy = clamp21Bits(Math.round(Math.floor(y / voxelSizeM)));
            final long vz = clamp21Bits(Math.round(Math.floor(z / voxelSizeM)));
            return ((vx + 0x100000L) << 42) | ((vy + 0x100000L) << 21) | (vz + 0x100000L);
        }

        private static long clamp21Bits(final long v) {
            if (v < -0xFFFFFL) return -0xFFFFFL;
            if (v > 0xFFFFFL) return 0xFFFFFL;
            return v;
        }
    }

    /**
     * Uniform 360-degree angular reservoir sampler (default 36 slots = 10 deg/bin) replacing the
     * rigid MAX_KEYFRAME_PHOTOS=32 cap so long walk-rings keep filling sparse angular bins and
     * upgrading dense bins with sharper frames without stalling progress.
     */
    public static final class KeyframeReservoirSampler<T> {
        private static final class SlotEntry<T> {
            final T payload;
            final float x;
            final float z;
            final double blurScore;
            final long seq;

            SlotEntry(final T payload, final float x, final float z, final double blurScore, final long seq) {
                this.payload = payload;
                this.x = x;
                this.z = z;
                this.blurScore = blurScore;
                this.seq = seq;
            }
        }

        public static final class OfferResult<T> {
            public final boolean accepted;
            public final T evicted;

            OfferResult(final boolean accepted, final T evicted) {
                this.accepted = accepted;
                this.evicted = evicted;
            }
        }

        private final int maxSlots;
        private final ArrayList<SlotEntry<T>> entries;
        private long nextSeq = 0L;

        public KeyframeReservoirSampler(final int maxSlots) {
            this.maxSlots = Math.max(4, maxSlots);
            this.entries = new ArrayList<>(this.maxSlots);
        }

        public void clear() {
            entries.clear();
            nextSeq = 0L;
        }

        public int size() {
            return entries.size();
        }

        public List<T> snapshotPayloads() {
            final List<T> out = new ArrayList<>(entries.size());
            for (int i = 0; i < entries.size(); i++) {
                out.add(entries.get(i).payload);
            }
            return out;
        }

        public OfferResult<T> offer(
            final T payload,
            final float x,
            final float z,
            final double blurScore,
            final float[] centerXZ
        ) {
            if (payload == null) {
                return new OfferResult<>(false, null);
            }
            if (entries.size() < maxSlots) {
                entries.add(new SlotEntry<>(payload, x, z, blurScore, nextSeq++));
                return new OfferResult<>(true, null);
            }

            final float cx = (centerXZ != null && centerXZ.length >= 2 && Float.isFinite(centerXZ[0])) ? centerXZ[0] : 0.0f;
            final float cz = (centerXZ != null && centerXZ.length >= 2 && Float.isFinite(centerXZ[1])) ? centerXZ[1] : 0.0f;

            final int[] binCount = new int[maxSlots];
            final int[] entryBins = new int[entries.size()];
            for (int i = 0; i < entries.size(); i++) {
                final SlotEntry<T> e = entries.get(i);
                final int b = angularBin(e.x, e.z, cx, cz, maxSlots);
                entryBins[i] = b;
                binCount[b]++;
            }
            final int candBin = angularBin(x, z, cx, cz, maxSlots);

            if (binCount[candBin] == 0) {
                int busiestBin = 0;
                int busiestCount = binCount[0];
                for (int b = 1; b < maxSlots; b++) {
                    if (binCount[b] > busiestCount) {
                        busiestCount = binCount[b];
                        busiestBin = b;
                    }
                }
                if (busiestCount >= 2) {
                    int evictIdx = -1;
                    for (int i = 0; i < entries.size(); i++) {
                        if (entryBins[i] != busiestBin) {
                            continue;
                        }
                        if (evictIdx < 0 || isWorseForEviction(entries.get(i), entries.get(evictIdx))) {
                            evictIdx = i;
                        }
                    }
                    if (evictIdx >= 0) {
                        final T evicted = entries.get(evictIdx).payload;
                        entries.set(evictIdx, new SlotEntry<>(payload, x, z, blurScore, nextSeq++));
                        return new OfferResult<>(true, evicted);
                    }
                }
            }

            int worstInCandBinIdx = -1;
            for (int i = 0; i < entries.size(); i++) {
                if (entryBins[i] != candBin) {
                    continue;
                }
                if (worstInCandBinIdx < 0 || isWorseForEviction(entries.get(i), entries.get(worstInCandBinIdx))) {
                    worstInCandBinIdx = i;
                }
            }
            if (worstInCandBinIdx >= 0) {
                final SlotEntry<T> worst = entries.get(worstInCandBinIdx);
                if (blurScore > worst.blurScore * 1.05) {
                    entries.set(worstInCandBinIdx, new SlotEntry<>(payload, x, z, blurScore, nextSeq++));
                    return new OfferResult<>(true, worst.payload);
                }
            }
            return new OfferResult<>(false, null);
        }

        private static <T> boolean isWorseForEviction(final SlotEntry<T> a, final SlotEntry<T> b) {
            if (Math.abs(a.blurScore - b.blurScore) > 1e-6) {
                return a.blurScore < b.blurScore;
            }
            return a.seq < b.seq;
        }

        private static int angularBin(
            final float x,
            final float z,
            final float cx,
            final float cz,
            final int binCount
        ) {
            double deg = Math.toDegrees(Math.atan2(z - cz, x - cx));
            if (deg < 0.0) {
                deg += 360.0;
            }
            return Math.min(binCount - 1, Math.max(0, (int) Math.floor(deg / (360.0 / binCount))));
        }
    }

    /**
     * Computes real-time continuous 0% -> 100% angular sector coverage from both Walk-Ring poses
     * and committed keyframes: state 2 (Cyan) when sector has >= 1 keyframe, state 1 (Copper)
     * when visited by walk trajectory without a keyframe yet, 0 when unvisited.
     */
    public static int computeWalkAndKeyframeCoverage(
        final int sectorCount,
        final List<float[]> walkPosesXZ,
        final List<float[]> kfPosesXZ,
        final float[] centerXZ,
        final int[] outSectorStates
    ) {
        if (sectorCount <= 0 || outSectorStates == null || outSectorStates.length < sectorCount) {
            return 0;
        }
        Arrays.fill(outSectorStates, 0, sectorCount, 0);
        final float cx = (centerXZ != null && centerXZ.length >= 2 && Float.isFinite(centerXZ[0])) ? centerXZ[0] : 0.0f;
        final float cz = (centerXZ != null && centerXZ.length >= 2 && Float.isFinite(centerXZ[1])) ? centerXZ[1] : 0.0f;
        final double sectorDeg = 360.0 / sectorCount;

        if (walkPosesXZ != null) {
            for (int i = 0; i < walkPosesXZ.size(); i++) {
                final float[] p = walkPosesXZ.get(i);
                if (p == null || p.length < 2 || !Float.isFinite(p[0]) || !Float.isFinite(p[1])) {
                    continue;
                }
                double deg = Math.toDegrees(Math.atan2(p[1] - cz, p[0] - cx));
                if (deg < 0.0) deg += 360.0;
                final int s = Math.min(sectorCount - 1, Math.max(0, (int) Math.floor(deg / sectorDeg)));
                if (outSectorStates[s] == 0) {
                    outSectorStates[s] = 1;
                }
            }
        }
        if (kfPosesXZ != null) {
            for (int i = 0; i < kfPosesXZ.size(); i++) {
                final float[] p = kfPosesXZ.get(i);
                if (p == null || p.length < 2 || !Float.isFinite(p[0]) || !Float.isFinite(p[1])) {
                    continue;
                }
                double deg = Math.toDegrees(Math.atan2(p[1] - cz, p[0] - cx));
                if (deg < 0.0) deg += 360.0;
                final int s = Math.min(sectorCount - 1, Math.max(0, (int) Math.floor(deg / sectorDeg)));
                outSectorStates[s] = 2;
            }
        }

        int covered = 0;
        for (int s = 0; s < sectorCount; s++) {
            if (outSectorStates[s] >= 1) {
                covered++;
            }
        }
        return covered;
    }

    /**
     * Partitions packed XYZ vertices [x0, y0, z0, ...] into:
     * - [0]: points inside the physical Walk-Ring fence (Cyan #00AEEF)
     * - [1]: points outside the physical Walk-Ring fence (Dimmed #5A6072)
     */
    public static float[][] partitionVisualPointsByWalkRing(
        final float[] packedXyz,
        final float centerX,
        final float centerZ,
        final float[] sectorFenceR,
        final float fallbackMaxRadiusM
    ) {
        if (packedXyz == null || packedXyz.length < 3) {
            return new float[][] { new float[0], new float[0] };
        }
        final int totalFloats = packedXyz.length - (packedXyz.length % 3);
        if (totalFloats < 3) {
            return new float[][] { new float[0], new float[0] };
        }
        if (!Float.isFinite(centerX) || !Float.isFinite(centerZ)) {
            final float[] allFinite = new float[totalFloats];
            int outLen = 0;
            for (int i = 0; i + 2 < totalFloats; i += 3) {
                final float px = packedXyz[i];
                final float py = packedXyz[i + 1];
                final float pz = packedXyz[i + 2];
                if (Float.isFinite(px) && Float.isFinite(py) && Float.isFinite(pz)) {
                    allFinite[outLen++] = px;
                    allFinite[outLen++] = py;
                    allFinite[outLen++] = pz;
                }
            }
            return new float[][] {
                outLen == allFinite.length ? allFinite : Arrays.copyOf(allFinite, outLen),
                new float[0]
            };
        }

        final float[] insideBuf = new float[totalFloats];
        final float[] outsideBuf = new float[totalFloats];
        int insideLen = 0;
        int outsideLen = 0;

        final boolean hasSectorFence = sectorFenceR != null && sectorFenceR.length > 0;
        final int sectorCount = hasSectorFence ? sectorFenceR.length : 0;
        final double sectorDeg = hasSectorFence ? (360.0 / sectorCount) : 0.0;
        final float safeFallbackR = (Float.isFinite(fallbackMaxRadiusM) && fallbackMaxRadiusM > 0.0f)
            ? fallbackMaxRadiusM
            : 0.0f;

        for (int i = 0; i + 2 < totalFloats; i += 3) {
            final float px = packedXyz[i];
            final float py = packedXyz[i + 1];
            final float pz = packedXyz[i + 2];
            if (!Float.isFinite(px) || !Float.isFinite(py) || !Float.isFinite(pz)) {
                continue;
            }
            final double dx = px - centerX;
            final double dz = pz - centerZ;
            final float r = (float) Math.hypot(dx, dz);

            final float limitR;
            if (hasSectorFence) {
                double deg = Math.toDegrees(Math.atan2(dz, dx));
                if (deg < 0.0) {
                    deg += 360.0;
                }
                final int s = Math.min(sectorCount - 1, Math.max(0, (int) Math.floor(deg / sectorDeg)));
                final float fR = sectorFenceR[s];
                limitR = (Float.isFinite(fR) && fR > 0.0f) ? fR : safeFallbackR;
            } else {
                limitR = safeFallbackR > 0.0f ? safeFallbackR : Float.MAX_VALUE;
            }

            if (limitR > 0.0f && r <= limitR) {
                insideBuf[insideLen++] = px;
                insideBuf[insideLen++] = py;
                insideBuf[insideLen++] = pz;
            } else {
                outsideBuf[outsideLen++] = px;
                outsideBuf[outsideLen++] = py;
                outsideBuf[outsideLen++] = pz;
            }
        }

        final float[] inside = insideLen == insideBuf.length ? insideBuf : Arrays.copyOf(insideBuf, insideLen);
        final float[] outside = outsideLen == outsideBuf.length ? outsideBuf : Arrays.copyOf(outsideBuf, outsideLen);
        return new float[][] { inside, outside };
    }
}
