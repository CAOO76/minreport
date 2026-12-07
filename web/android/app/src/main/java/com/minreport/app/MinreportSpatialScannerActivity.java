package com.minreport.app;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.YuvImage;
import android.graphics.drawable.GradientDrawable;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import android.media.Image;
import android.opengl.GLSurfaceView;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.text.TextUtils;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.content.res.ResourcesCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.google.ar.core.Anchor;
import com.google.ar.core.ArCoreApk;
import com.google.ar.core.Camera;
import com.google.ar.core.CameraIntrinsics;
import com.google.ar.core.Config;
import com.google.ar.core.DepthPoint;
import com.google.ar.core.Frame;
import com.google.ar.core.HitResult;
import com.google.ar.core.InstantPlacementPoint;
import com.google.ar.core.Plane;
import com.google.ar.core.Point;
import com.google.ar.core.PointCloud;
import com.google.ar.core.Pose;
import com.google.ar.core.Session;
import com.google.ar.core.Trackable;
import com.google.ar.core.TrackingFailureReason;
import com.google.ar.core.TrackingState;
import com.google.ar.core.exceptions.CameraNotAvailableException;
import com.google.ar.core.exceptions.NotYetAvailableException;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.FloatBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Full-screen Landscape Golden-Ratio (61.8% 4:3 camera + 38.2% #000000 rail) ARCore VIO + MVS
 * scanner activity for MINREPORT · ACOPIOS:
 * - SCAN mode: 1-button continuous walkaround (READY_TRACKING -> CAPTURING_WALK), 16-32 unrotated
 *   WebP keyframes with SE(3) poses & intrinsics, live GLES 2.0 3D recognition overlay, and
 *   pure-Java offline in-situ metrology (WalkRingToeSolver + OfflineVioMvsEngine).
 * - CALIBRATE mode: optional 2.00 m flat-floor diagnostic scale verification.
 */
public class MinreportSpatialScannerActivity
    extends AppCompatActivity
    implements ArCoreCameraRenderer.FrameListener, SensorEventListener {

    public static final String EXTRA_RESULT_FILE_PATH = "minreport_spatial_scan_result_file";
    public static final String EXTRA_SCAN_MODE = "minreport_spatial_scan_mode";
    public static final String EXTRA_ERROR_CODE = "minreport_spatial_scan_error_code";
    public static final String EXTRA_ERROR_MESSAGE = "minreport_spatial_scan_error_message";
    public static final String MODE_SCAN = "SCAN";
    public static final String MODE_CALIBRATE = "CALIBRATE";
    public static final String PREFS_CALIBRATION_NAME = "minreport_spatial_calibration";

    private static final String TAG = "MinreportSpatialScanner";
    private static final String SCANNER_ENGINE_VERSION = "4.2.0-resilient-persist-java";
    private static final String HUD_APP_VERSION = "4.2.0";
    private static final String ANCHOR_SOURCE_ARCORE = "ARCORE_ANCHOR";
    private static final String ANCHOR_SOURCE_RAY_HIT = "RAY_HIT";
    private static final String ANCHOR_SOURCE_WALK_CENTER = "WALK_CENTER";
    private static final int KEYCODE_XCOVER_KEY = 1015;
    private static final int KEYCODE_XCOVER_TOP_KEY = 1079;

    private static final int SECTOR_COUNT = WalkRingToeSolver.SECTOR_COUNT; // 24 x 15 deg
    private static final int MAX_KEYFRAME_PHOTOS = 36;
    private static final int MAX_PHOTO_DIMENSION_PX = 1280;
    private static final int WEBP_QUALITY = 76;
    private static final int MVS_LUMA_W = 320;
    private static final int MVS_LUMA_H = 240;
    private static final int MAX_GROUND_SAMPLES = 600;
    private static final float MIN_WALK_POSE_STEP_M = 0.25f;
    private static final float MIN_KF_STEP_M = 0.40f;
    private static final float MAX_KF_STEP_M = 1.30f;
    private static final float MIN_KF_YAW_DEG = 12.0f;
    private static final float GYRO_EMA_ALPHA = 0.25f;
    private static final float SPEED_ALERT_GYRO_RAD_S = 0.75f;
    private static final float MAX_CAPTURE_GYRO_RAD_S = 1.85f;
    private static final float LIVE_VISUAL_POINT_MIN_CONF = 0.25f;
    private static final float METROLOGY_VIO_MIN_CONF = 0.30f;
    private static final int LIVE_VISUAL_POINTS_PER_FRAME = 320;
    private static final long RAW_DEPTH_POLL_INTERVAL_MS = 250L;
    private static final long CAPTURE_FLASH_DURATION_MS = 120L;
    private static final float LOCAL_GROUND_CLEARANCE_M = 0.55f;

    private static final float MIN_DEPTH_M = 0.25f;
    private static final float MAX_DEPTH_M = 35.0f;
    private static final long CAL_FLOOR_DURATION_MS = 3000L;
    private static final float MAX_CAL_FLOOR_NOISE_RMS_M = 0.035f;
    private static final float CAL_REFERENCE_DISTANCE_M = 2.0f;
    private static final float MIN_CAL_DISTANCE_M = 0.1f;
    private static final float MIN_SCALE_FACTOR = 0.85f;
    private static final float MAX_SCALE_FACTOR = 1.15f;

    // MINREPORT ANSI/ISA-101 Palette (>= 85% neutral monochrome)
    private static final int COLOR_BG = 0xFF000000;
    private static final int COLOR_BORDER = 0xFF12151C;
    private static final int COLOR_BTN_WAITING_BG = 0xFF1E2430;
    private static final int COLOR_BTN_RECORDING_BG = 0xFF14100D;
    private static final int COLOR_GRAY_IDLE = 0xFF2A2F3A;
    private static final int COLOR_CYAN = 0xFF00AEEF;
    private static final int COLOR_COPPER = 0xFFC68346;
    private static final int COLOR_PRIMARY = 0xFFF3F4F6;
    private static final int COLOR_SECONDARY = 0xFF8A93A6;
    private static final int COLOR_DISABLED = 0xFF5A6072;

    private enum FlowStep {
        READY_TRACKING,
        CAPTURING_WALK,
        FINALIZING,
        CAL_FLOOR,
        CAL_FLOOR_ERROR,
        CAL_START,
        CAL_END,
        CAL_RANGE_ERROR
    }

    private static final class KeyframeRecord {
        final int index;
        final double angleDeg;
        final double blurScore;
        final String photoPath;
        final int displayRotationDeg;
        final long timestampNs;
        final float imuPitchDeg;
        final float imuRollDeg;
        final float[] rWc; // 9 row-major
        final float[] tWc; // 3
        final float fx;
        final float fy;
        final float cx;
        final float cy;
        final int imgWidth;
        final int imgHeight;
        final int originalBytes;
        volatile int optimizedBytes;
        volatile double savingsPct;
        volatile String sha256;

        KeyframeRecord(
            final int index,
            final double angleDeg,
            final double blurScore,
            final String photoPath,
            final int displayRotationDeg,
            final long timestampNs,
            final float imuPitchDeg,
            final float imuRollDeg,
            final float[] rWc,
            final float[] tWc,
            final float fx,
            final float fy,
            final float cx,
            final float cy,
            final int imgWidth,
            final int imgHeight,
            final int originalBytes
        ) {
            this.index = index;
            this.angleDeg = angleDeg;
            this.blurScore = blurScore;
            this.photoPath = photoPath;
            this.displayRotationDeg = displayRotationDeg;
            this.timestampNs = timestampNs;
            this.imuPitchDeg = imuPitchDeg;
            this.imuRollDeg = imuRollDeg;
            this.rWc = Arrays.copyOf(rWc, 9);
            this.tWc = Arrays.copyOf(tWc, 3);
            this.fx = fx;
            this.fy = fy;
            this.cx = cx;
            this.cy = cy;
            this.imgWidth = imgWidth;
            this.imgHeight = imgHeight;
            this.originalBytes = originalBytes;
        }
    }

    /**
     * 16-segment minimal 360-degree perimeter ring (strokeCap=BUTT, 0px corners, ANSI/ISA-101).
     */
    private static final class PerimeterRing360View extends View {
        private final Paint arcPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint dotPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF arcBounds = new RectF();
        private final int[] sectorStates = new int[SECTOR_COUNT]; // 0=idle, 1=gap/copper, 2=verified/cyan
        private float headingAngleDeg = 0.0f;
        private boolean showHeading = false;
        private int coveragePctInt = 0;
        private boolean readyHighlight = false;
        private String centerLabelOverride = null;
        private final float maxCenterTextPx;

        PerimeterRing360View(final Context context, final Typeface monoBold) {
            super(context);
            arcPaint.setStyle(Paint.Style.STROKE);
            arcPaint.setStrokeCap(Paint.Cap.BUTT);
            arcPaint.setStrokeWidth(dpStatic(context, 6));

            dotPaint.setStyle(Paint.Style.FILL);
            dotPaint.setColor(COLOR_PRIMARY);

            maxCenterTextPx = TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_SP, 24, context.getResources().getDisplayMetrics()
            );
            textPaint.setTypeface(monoBold);
            textPaint.setTextAlign(Paint.Align.CENTER);
            textPaint.setTextSize(maxCenterTextPx);
            textPaint.setColor(COLOR_PRIMARY);
        }

        void updateState(
            final int[] states,
            final float headingDeg,
            final boolean showHead,
            final int pctInt,
            final boolean isReady,
            final String labelOverride
        ) {
            System.arraycopy(states, 0, this.sectorStates, 0, SECTOR_COUNT);
            this.headingAngleDeg = headingDeg;
            this.showHeading = showHead;
            this.coveragePctInt = pctInt;
            this.readyHighlight = isReady;
            this.centerLabelOverride = labelOverride;
            invalidate();
        }

        @Override
        protected void onDraw(final Canvas canvas) {
            super.onDraw(canvas);
            final float size = Math.min(getWidth(), getHeight());
            final float pad = arcPaint.getStrokeWidth() + 8.0f;
            final float cx = getWidth() * 0.5f;
            final float cy = getHeight() * 0.5f;
            final float r = Math.max(20.0f, size * 0.5f - pad);
            arcBounds.set(cx - r, cy - r, cx + r, cy + r);

            final float sweepTotal = 360.0f / SECTOR_COUNT;
            final float gap = 2.0f;
            for (int i = 0; i < SECTOR_COUNT; i++) {
                final int st = sectorStates[i];
                if (st == 2) {
                    arcPaint.setColor(COLOR_CYAN);
                } else if (st == 1) {
                    arcPaint.setColor(COLOR_COPPER);
                } else {
                    arcPaint.setColor(COLOR_GRAY_IDLE);
                }
                final float startAngle = -90.0f + i * sweepTotal + gap * 0.5f;
                canvas.drawArc(arcBounds, startAngle, sweepTotal - gap, false, arcPaint);
            }

            if (showHeading) {
                final double rad = Math.toRadians(headingAngleDeg - 90.0);
                final float dx = cx + (float) (Math.cos(rad) * r);
                final float dy = cy + (float) (Math.sin(rad) * r);
                canvas.drawRect(dx - 5.0f, dy - 5.0f, dx + 5.0f, dy + 5.0f, dotPaint);
            }

            final float fittedTextPx = Math.min(maxCenterTextPx, Math.max(12.0f, size * 0.23f));
            textPaint.setTextSize(fittedTextPx);
            final String label = centerLabelOverride != null ? centerLabelOverride : (coveragePctInt + "%");
            textPaint.setColor(
                centerLabelOverride != null
                    ? COLOR_SECONDARY
                    : (readyHighlight ? COLOR_CYAN : COLOR_PRIMARY)
            );
            final Paint.FontMetrics fm = textPaint.getFontMetrics();
            final float textY = cy - (fm.ascent + fm.descent) * 0.5f;
            canvas.drawText(label, cx, textY, textPaint);
        }

        private static float dpStatic(final Context ctx, final int dpVal) {
            return TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, dpVal, ctx.getResources().getDisplayMetrics()
            );
        }
    }

    /**
     * Minimal Leica Captivate Micro-Horizon ticks on left/right edges of the 4:3 camera viewport.
     */
    private static final class ImuHorizonView extends View {
        private final Paint tickPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private int tickColor = 0x668A93A6;
        private float rollDeg = 0.0f;

        ImuHorizonView(final Context context) {
            super(context);
            tickPaint.setStyle(Paint.Style.STROKE);
            tickPaint.setStrokeWidth(3.0f);
            tickPaint.setColor(tickColor);
        }

        void updateImu(final float pitchDeg, final float rollDeg) {
            this.rollDeg = rollDeg;
            if (Math.abs(rollDeg) > 15.0f || pitchDeg > 0.0f) {
                tickColor = COLOR_COPPER;
            } else if (Math.abs(rollDeg) <= 8.0f && pitchDeg >= -30.0f && pitchDeg <= -10.0f) {
                tickColor = COLOR_CYAN;
            } else {
                tickColor = 0x668A93A6;
            }
            tickPaint.setColor(tickColor);
            invalidate();
        }

        @Override
        protected void onDraw(final Canvas canvas) {
            super.onDraw(canvas);
            final float w = getWidth();
            final float h = getHeight();
            final float cy = h * 0.5f;
            final float tickLen = 32.0f;
            final float offset = Math.max(-40.0f, Math.min(40.0f, rollDeg * 1.5f));
            canvas.drawLine(12.0f, cy - offset, 12.0f + tickLen, cy - offset, tickPaint);
            canvas.drawLine(w - 12.0f - tickLen, cy + offset, w - 12.0f, cy + offset, tickPaint);
        }
    }

    /**
     * Calibration-only crosshair overlay.
     */
    private static final class CrosshairOverlayView extends View {
        private final Paint shadowPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint linePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private int accentColor = COLOR_PRIMARY;

        CrosshairOverlayView(final Context context) {
            super(context);
            shadowPaint.setColor(0xAA000000);
            shadowPaint.setStyle(Paint.Style.STROKE);
            shadowPaint.setStrokeCap(Paint.Cap.SQUARE);
            shadowPaint.setStrokeWidth(6.0f);

            linePaint.setColor(accentColor);
            linePaint.setStyle(Paint.Style.STROKE);
            linePaint.setStrokeCap(Paint.Cap.SQUARE);
            linePaint.setStrokeWidth(3.0f);
        }

        void setAccentColor(final int color) {
            if (this.accentColor != color) {
                this.accentColor = color;
                this.linePaint.setColor(color);
                invalidate();
            }
        }

        @Override
        protected void onDraw(final Canvas canvas) {
            super.onDraw(canvas);
            final float cx = getWidth() * 0.5f;
            final float cy = getHeight() * 0.5f;
            final float arm = Math.min(getWidth(), getHeight()) * 0.36f;
            final float gap = Math.min(getWidth(), getHeight()) * 0.12f;
            drawArms(canvas, cx, cy, arm, gap, shadowPaint);
            drawArms(canvas, cx, cy, arm, gap, linePaint);
        }

        private static void drawArms(
            final Canvas c,
            final float cx,
            final float cy,
            final float arm,
            final float gap,
            final Paint p
        ) {
            c.drawLine(cx - arm, cy, cx - gap, cy, p);
            c.drawLine(cx + gap, cy, cx + arm, cy, p);
            c.drawLine(cx, cy - arm, cx, cy - gap, p);
            c.drawLine(cx, cy + gap, cx, cy + arm, p);
        }
    }

    private static final class DepthSnapshot {
        final short[] depthMm;
        final byte[] depthConf;
        final int width;
        final int height;
        final long timestampNs;

        DepthSnapshot(
            final short[] depthMm,
            final byte[] depthConf,
            final int width,
            final int height,
            final long timestampNs
        ) {
            this.depthMm = depthMm;
            this.depthConf = depthConf;
            this.width = width;
            this.height = height;
            this.timestampNs = timestampNs;
        }
    }

    private GLSurfaceView glSurfaceView;
    private ArCoreCameraRenderer renderer;
    private Live3DOverlayRenderer overlayRenderer;
    private Session session;
    private boolean installRequested = false;
    private boolean hasHardwareDepthSensor = false;
    private boolean depthEnabled = false;
    private long lastDepthTimestampNs = 0L;
    private float lastReportedGroundY = Float.NaN;
    private float calibrationScaleFactor = 1.0f;
    private boolean hasActiveCalibration = false;

    private SensorManager sensorManager;
    private Sensor gyroSensor;
    private Sensor gravitySensor;
    private volatile float liveGyroNormRadS = 0.0f;
    private volatile float liveImuPitchDeg = -18.0f;
    private volatile float liveImuRollDeg = 0.0f;

    private Typeface fontMonoBold;
    private Typeface fontMonoRegular;
    private Typeface fontNextBold;

    private View rootView;
    private FrameLayout cameraContainer;
    private ImuHorizonView imuHorizonView;
    private CrosshairOverlayView calCrosshairView;
    private View crownBorderLine;
    private ImageView crownGuardIcon;
    private View toeBorderLine;
    private ImageView toeGuardIcon;
    private View captureFlashBorderView;
    private final Runnable hideCaptureFlashRunnable = () -> {
        if (captureFlashBorderView != null) {
            captureFlashBorderView.setVisibility(View.GONE);
        }
    };

    // Right rail HUD widgets (zero prose)
    private ImageButton closeButton;
    private ImageButton targetAnchorButton;
    private TextView trackingCodeText;
    private ImageView trackingIcon;
    private ImageView speedAlertIcon;
    private ImageView anchorDetectedIcon;
    private PerimeterRing360View perimeterRingView;
    private TextView liveVolumeText;
    private TextView liveDimsText;
    private TextView liveKfCountText;
    private TextView hudBuildHeartbeatText;
    private ProgressBar finalizingBar;
    private ImageButton primaryActionButton;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private ExecutorService ioExecutor;
    private ExecutorService visionExecutor;
    private ExecutorService finalizeExecutor;
    private int rearSensorOrientation = 90;

    private final Object stateLock = new Object();
    private final Object groundAggLock = new Object();
    private String mode = MODE_SCAN;
    private FlowStep currentStep = FlowStep.READY_TRACKING;
    private String scanId;
    private String configuredDepthMode = "VIO_MVS_OFFLINE";
    private boolean finishing = false;
    private boolean pendingStartCapture = false;
    private final CloseGuardState closeGuardState = new CloseGuardState();

    private TrackingState lastTrackingState = TrackingState.PAUSED;
    private TrackingFailureReason lastTrackingFailureReason = TrackingFailureReason.NONE;
    private final OfflineVioMvsEngine offlineEngine = new OfflineVioMvsEngine();
    private final List<WalkRingToeSolver.WalkPose> walkRingPoses = new ArrayList<>(256);
    private final CapturePipelineHelper.KeyframeReservoirSampler<KeyframeRecord> keyframeReservoir =
        new CapturePipelineHelper.KeyframeReservoirSampler<>(MAX_KEYFRAME_PHOTOS);
    private int nextKeyframeIndex = 0;
    private final CapturePipelineHelper.GroundCellAggregator groundCellAggregator =
        new CapturePipelineHelper.GroundCellAggregator(MAX_GROUND_SAMPLES);
    private final CapturePipelineHelper.SpatialVoxelCloud spatialVoxelCloud =
        new CapturePipelineHelper.SpatialVoxelCloud(
            CapturePipelineHelper.SpatialVoxelCloud.DEFAULT_VOXEL_SIZE_M,
            CapturePipelineHelper.SpatialVoxelCloud.DEFAULT_MAX_VOXELS
        );
    private int depthSamplesCollectedCount = 0;
    private boolean depthFramingEvaluated = false;
    private boolean depthHasPeakPoints = false;
    private boolean depthHasToePoints = false;
    private final CapturePipelineHelper.LivePointCloudAccumulator livePointAccumulator =
        new CapturePipelineHelper.LivePointCloudAccumulator(Live3DOverlayRenderer.MAX_LIVE_POINTS);

    private volatile boolean centerSurfaceDetected = false;
    private long lastCenterHitProbeAtMs = 0L;
    private float[] lastCenterHitXyz = null;

    // Persistent 3D ARCore Target Anchor (GL thread owns Anchor object; stateLock owns snapshot/flags)
    private Anchor targetArAnchor = null;
    private float[] pinnedTargetXyz = null;
    private String targetAnchorSource = null;
    private boolean pendingTapPin = false;
    private float pendingTapX = 0.0f;
    private float pendingTapY = 0.0f;
    private boolean pendingCenterPin = false;
    private boolean pendingClearTargetAnchor = false;
    private float touchDownX = 0.0f;
    private float touchDownY = 0.0f;

    private volatile long arFrameCounter = 0L;
    private volatile String lastRenderErrorCode = null;
    private volatile long lastRenderErrorAtMs = 0L;
    private volatile long lastMinKfHintAtMs = 0L;
    private float walkDistanceM = 0.0f;
    private long lastTrackingSeenAtMs = 0L;

    private final int[] sectorStates = new int[SECTOR_COUNT];
    private int sectorsCovered = 0;
    private float[] lastSectorCenterXZ = null;
    private float liveHeadingDeg = 0.0f;
    private float liveEstDiameterM = 0.0f;
    private float liveEstHeightM = 0.0f;
    private float liveEstVolumeM3 = 0.0f;
    private boolean hasScaleAnchor = false;
    private boolean readyHapticFired = false;
    private int rejectedBlurCount = 0;

    private float[] lastWalkPosePos = null;
    private float[] lastKfPos = null;
    private float[] lastKfFwdXZ = null;
    private long lastSpeedAlertAtMs = 0L;
    private long lastGroundSampleAtMs = 0L;
    private long lastDepthSampleAtMs = 0L;
    private long lastVioPointCloudAtMs = 0L;
    private long lastUiUpdateAtMs = 0L;
    private long lastLiveOverlaySolveAtMs = 0L;
    private final AtomicBoolean liveOverlayBusy = new AtomicBoolean(false);

    // Atomic Best-of-Burst capture state machine (anti-deadlock + MediaTek GL fallback)
    private final CapturePipelineHelper.BurstCaptureState burstState =
        new CapturePipelineHelper.BurstCaptureState();

    // Optional calibration state
    private float[] latestCalHit = null;
    private long calFloorStartedAtMs = 0L;
    private long lastCalSampleAtMs = 0L;
    private final List<float[]> calFloorSamples = new ArrayList<>();
    private float calPlaneNoiseRmsM = 0.0f;
    private float calImuPitchOffsetDeg = 0.0f;
    private float calImuRollOffsetDeg = 0.0f;
    private float[] calPointA = null;
    private float liveCalDistanceM = -1.0f;

    @Override
    protected void onCreate(final Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        configureSystemBars();
        loadMinreportTypefaces();

        final String requestedMode = getIntent() != null ? getIntent().getStringExtra(EXTRA_SCAN_MODE) : null;
        this.mode = MODE_CALIBRATE.equals(requestedMode) ? MODE_CALIBRATE : MODE_SCAN;
        this.currentStep = MODE_CALIBRATE.equals(this.mode) ? FlowStep.CAL_FLOOR : FlowStep.READY_TRACKING;
        this.scanId = "scan-" + System.currentTimeMillis();
        this.ioExecutor = Executors.newSingleThreadExecutor();
        this.visionExecutor = Executors.newSingleThreadExecutor();
        this.finalizeExecutor = Executors.newSingleThreadExecutor();
        loadCalibrationAnchorState();
        this.rearSensorOrientation = resolveRearCameraSensorOrientation();
        this.hasHardwareDepthSensor = MinreportDeviceCapabilityPlugin.detectRearHardwareDepthSensor(this);

        this.sensorManager = (SensorManager) getSystemService(Context.SENSOR_SERVICE);
        if (this.sensorManager != null) {
            this.gyroSensor = sensorManager.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
            this.gravitySensor = sensorManager.getDefaultSensor(Sensor.TYPE_GRAVITY);
            if (this.gravitySensor == null) {
                this.gravitySensor = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
            }
        }

        buildLandscapeGoldenHudLayout();

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                handleCloseOrBackRequested();
            }
        });

        this.renderer = new ArCoreCameraRenderer(this, this);
        this.overlayRenderer = Live3DOverlayRenderer.getLatestInstance();
        this.glSurfaceView.setEGLContextClientVersion(2);
        this.glSurfaceView.setPreserveEGLContextOnPause(true);
        this.glSurfaceView.setRenderer(this.renderer);
        this.glSurfaceView.setRenderMode(GLSurfaceView.RENDERMODE_CONTINUOUSLY);
    }

    private void loadMinreportTypefaces() {
        try {
            fontMonoBold = ResourcesCompat.getFont(this, R.font.atkinson_hyperlegible_mono_bold);
            fontMonoRegular = ResourcesCompat.getFont(this, R.font.atkinson_hyperlegible_mono_regular);
            fontNextBold = ResourcesCompat.getFont(this, R.font.atkinson_hyperlegible_next_bold);
        } catch (Exception ignored) {
        }
        if (fontMonoBold == null) fontMonoBold = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD);
        if (fontMonoRegular == null) fontMonoRegular = Typeface.MONOSPACE;
        if (fontNextBold == null) fontNextBold = Typeface.DEFAULT_BOLD;
    }

    @Override
    protected void onResume() {
        super.onResume();
        configureSystemBars();

        if (
            ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            finishWithError("CAMERA_PERMISSION_DENIED", "Camera permission is required for spatial scanning");
            return;
        }

        if (sensorManager != null) {
            if (gyroSensor != null) {
                sensorManager.registerListener(this, gyroSensor, SensorManager.SENSOR_DELAY_GAME);
            }
            if (gravitySensor != null) {
                sensorManager.registerListener(this, gravitySensor, SensorManager.SENSOR_DELAY_UI);
            }
        }

        if (session == null) {
            try {
                final ArCoreApk.InstallStatus installStatus =
                    ArCoreApk.getInstance().requestInstall(this, !installRequested);
                if (installStatus == ArCoreApk.InstallStatus.INSTALL_REQUESTED) {
                    installRequested = true;
                    return;
                }
                session = new Session(this);
                configureArSession(session);
            } catch (Exception e) {
                Log.e(TAG, "Failed to initialize ARCore session", e);
                finishWithError(
                    "ARCORE_SESSION_INIT_FAILED",
                    e.getMessage() != null ? e.getMessage() : "ARCore session initialization failed"
                );
                return;
            }
        }

        try {
            session.resume();
        } catch (CameraNotAvailableException e) {
            Log.e(TAG, "Camera unavailable while resuming ARCore session", e);
            finishWithError(
                "CAMERA_NOT_AVAILABLE",
                e.getMessage() != null ? e.getMessage() : "Camera not available for ARCore session"
            );
            return;
        } catch (Exception e) {
            Log.e(TAG, "Unexpected failure resuming ARCore session", e);
            finishWithError(
                "ARCORE_SESSION_RESUME_FAILED",
                e.getMessage() != null ? e.getMessage() : "ARCore session resume failed"
            );
            return;
        }

        // Expose session to GLThread strictly AFTER session.resume() and BEFORE glSurfaceView.onResume()
        renderer.setSession(session);
        glSurfaceView.onResume();
        renderer.onResume();
        updateHudFromState(true);
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (sensorManager != null) {
            sensorManager.unregisterListener(this);
        }
        if (renderer != null) {
            renderer.onPause();
        }
        if (glSurfaceView != null) {
            glSurfaceView.onPause();
        }
        if (session != null) {
            session.pause();
        }
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        mainHandler.removeCallbacksAndMessages(null);
        if (glSurfaceView != null && renderer != null) {
            glSurfaceView.queueEvent(() -> renderer.releaseGlResources());
        }
        targetArAnchor = null;
        if (session != null) {
            try {
                session.close();
            } catch (Exception ignored) {
            }
            session = null;
        }
        if (ioExecutor != null) {
            ioExecutor.shutdownNow();
            ioExecutor = null;
        }
        if (visionExecutor != null) {
            visionExecutor.shutdownNow();
            visionExecutor = null;
        }
        if (finalizeExecutor != null) {
            finalizeExecutor.shutdownNow();
            finalizeExecutor = null;
        }
    }

    private void loadCalibrationAnchorState() {
        try {
            final SharedPreferences calPrefs = getSharedPreferences(PREFS_CALIBRATION_NAME, Context.MODE_PRIVATE);
            final boolean calFlag = calPrefs.getBoolean("calibrated", false);
            final float calScale = calPrefs.getFloat("scaleFactor", 1.0f);
            final boolean validScale = Float.isFinite(calScale) && calScale >= MIN_SCALE_FACTOR && calScale <= MAX_SCALE_FACTOR;
            this.calibrationScaleFactor = validScale ? calScale : 1.0f;
            this.hasActiveCalibration = calFlag && validScale;
            this.hasScaleAnchor = this.hasActiveCalibration || Math.abs(this.calibrationScaleFactor - 1.0f) > 1e-4f;
        } catch (Throwable ignored) {
            this.calibrationScaleFactor = 1.0f;
            this.hasActiveCalibration = false;
            this.hasScaleAnchor = false;
        }
    }

    @Override
    public void onSensorChanged(final SensorEvent event) {
        if (event == null || event.values == null || event.values.length < 3) {
            return;
        }
        final int type = event.sensor.getType();
        if (type == Sensor.TYPE_GYROSCOPE) {
            final float gx = event.values[0];
            final float gy = event.values[1];
            final float gz = event.values[2];
            final float rawNorm = (float) Math.sqrt(gx * gx + gy * gy + gz * gz);
            final float prev = liveGyroNormRadS;
            liveGyroNormRadS = prev <= 0.0f
                ? rawNorm
                : (GYRO_EMA_ALPHA * rawNorm + (1.0f - GYRO_EMA_ALPHA) * prev);
        } else if (type == Sensor.TYPE_GRAVITY || type == Sensor.TYPE_ACCELEROMETER) {
            // In landscape orientation, device local Y/X aligns with horizon; compensate ROTATION_270 sign flip
            final float ax = event.values[0];
            final float ay = event.values[1];
            final float az = event.values[2];
            final float norm = (float) Math.sqrt(ax * ax + ay * ay + az * az);
            if (norm > 1.0f) {
                final int displayRotDeg = renderer != null ? renderer.getDisplayRotationDegrees() : 90;
                final float signedAy = displayRotDeg == 270 ? -ay : ay;
                final float pitchRad = (float) Math.asin(clamp(-az / norm, -1.0f, 1.0f));
                final float rollRad = (float) Math.atan2(signedAy, Math.abs(ax) + 0.001f);
                liveImuPitchDeg = (float) Math.toDegrees(pitchRad);
                liveImuRollDeg = (float) Math.toDegrees(rollRad);
            }
        }
    }

    @Override
    public void onAccuracyChanged(final Sensor sensor, final int accuracy) {}

    @Override
    public boolean dispatchKeyEvent(final KeyEvent event) {
        if (event == null) {
            return super.dispatchKeyEvent(event);
        }
        final int keyCode = event.getKeyCode();
        final boolean isXCoverTrigger =
            keyCode == KEYCODE_XCOVER_KEY ||
            keyCode == KEYCODE_XCOVER_TOP_KEY ||
            keyCode == KeyEvent.KEYCODE_CAMERA ||
            keyCode == KeyEvent.KEYCODE_F1;
        if (!isXCoverTrigger) {
            return super.dispatchKeyEvent(event);
        }
        if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
            onPrimaryActionClick();
        }
        return true;
    }

    @Override
    public void onWindowFocusChanged(final boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            configureSystemBars();
        }
    }

    private void configureSystemBars() {
        final Window window = getWindow();
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                final WindowManager.LayoutParams lp = window.getAttributes();
                lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                window.setAttributes(lp);
            }
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            window.setStatusBarColor(Color.BLACK);
            window.setNavigationBarColor(Color.BLACK);
            final WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(window, window.getDecorView());
            if (controller != null) {
                controller.setAppearanceLightStatusBars(false);
                controller.setAppearanceLightNavigationBars(false);
                controller.setSystemBarsBehavior(
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                );
                controller.hide(WindowInsetsCompat.Type.systemBars());
            }
        }
    }

    private void configureArSession(final Session targetSession) {
        final Config config = new Config(targetSession);
        config.setFocusMode(Config.FocusMode.AUTO);
        // BLOCKING 30 Hz camera-synced rendering (eliminates redundant 60 fps thermal spin)
        config.setUpdateMode(Config.UpdateMode.BLOCKING);
        config.setPlaneFindingMode(Config.PlaneFindingMode.HORIZONTAL);
        config.setInstantPlacementMode(Config.InstantPlacementMode.LOCAL_Y_UP);

        // Enable ARCore Depth API whenever supported (including monocular DfM on XCover 7)
        // Reads remain strictly on-demand and thermally guarded to prevent continuous thermal spin.
        if (targetSession.isDepthModeSupported(Config.DepthMode.AUTOMATIC)) {
            config.setDepthMode(Config.DepthMode.AUTOMATIC);
            configuredDepthMode = "ARCORE_DEPTH_TRIMODAL";
            depthEnabled = true;
        } else {
            config.setDepthMode(Config.DepthMode.DISABLED);
            configuredDepthMode = "VIO_MVS_OFFLINE";
            depthEnabled = false;
        }
        targetSession.configure(config);
    }

    /**
     * Golden-Ratio Landscape Split (Phi = 61.8% 4:3 camera viewport left + 38.2% #000000 rail right).
     * Zero prose, Atkinson Hyperlegible Mono, Material Symbols Outlined VectorDrawables, 0dp corners.
     */
    private void buildLandscapeGoldenHudLayout() {
        final LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.HORIZONTAL);
        root.setBackgroundColor(COLOR_BG);
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, windowInsets) -> {
            final Insets cutout = windowInsets.getInsets(WindowInsetsCompat.Type.displayCutout());
            v.setPadding(cutout.left, cutout.top, cutout.right, cutout.bottom);
            return windowInsets;
        });
        this.rootView = root;

        // Left 61.8% (Golden Ratio major): 4:3 uncropped camera viewport + Dark Cockpit exception overlays
        this.cameraContainer = new FrameLayout(this);
        this.cameraContainer.setBackgroundColor(COLOR_BG);

        this.glSurfaceView = new GLSurfaceView(this);
        this.glSurfaceView.setOnTouchListener((v, event) -> {
            if (event == null || MODE_CALIBRATE.equals(this.mode)) {
                return false;
            }
            final int action = event.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) {
                final boolean allowTap;
                synchronized (stateLock) {
                    allowTap = !finishing && currentStep == FlowStep.READY_TRACKING;
                }
                if (!allowTap) {
                    return false;
                }
                touchDownX = event.getX();
                touchDownY = event.getY();
                return true;
            }
            if (action == MotionEvent.ACTION_UP) {
                final float dx = event.getX() - touchDownX;
                final float dy = event.getY() - touchDownY;
                if (Math.hypot(dx, dy) <= dp(24)) {
                    requestTapPinAt(event.getX(), event.getY());
                }
                return true;
            }
            return false;
        });
        this.cameraContainer.addView(
            this.glSurfaceView,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        );

        this.imuHorizonView = new ImuHorizonView(this);
        this.cameraContainer.addView(
            this.imuHorizonView,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        );

        this.calCrosshairView = new CrosshairOverlayView(this);
        final FrameLayout.LayoutParams crossParams = new FrameLayout.LayoutParams(dp(56), dp(56));
        crossParams.gravity = Gravity.CENTER;
        this.calCrosshairView.setAccentColor(COLOR_SECONDARY);
        this.calCrosshairView.setVisibility(View.VISIBLE);
        this.cameraContainer.addView(this.calCrosshairView, crossParams);

        // Crown Guard (top 3px copper line + upward arrow icon, invisible in nominal)
        this.crownBorderLine = new View(this);
        this.crownBorderLine.setBackgroundColor(COLOR_COPPER);
        this.crownBorderLine.setVisibility(View.GONE);
        final FrameLayout.LayoutParams crownLineParams = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(3)
        );
        crownLineParams.gravity = Gravity.TOP;
        this.cameraContainer.addView(this.crownBorderLine, crownLineParams);

        this.crownGuardIcon = createIconView(R.drawable.ic_ms_arrow_upward, COLOR_COPPER, dp(4));
        this.crownGuardIcon.setVisibility(View.GONE);
        final FrameLayout.LayoutParams crownIconParams = new FrameLayout.LayoutParams(dp(36), dp(36));
        crownIconParams.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        crownIconParams.topMargin = dp(8);
        this.cameraContainer.addView(this.crownGuardIcon, crownIconParams);

        // Toe Guard (bottom 3px copper line + downward arrow icon, invisible in nominal)
        this.toeBorderLine = new View(this);
        this.toeBorderLine.setBackgroundColor(COLOR_COPPER);
        this.toeBorderLine.setVisibility(View.GONE);
        final FrameLayout.LayoutParams toeLineParams = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(3)
        );
        toeLineParams.gravity = Gravity.BOTTOM;
        this.cameraContainer.addView(this.toeBorderLine, toeLineParams);

        this.toeGuardIcon = createIconView(R.drawable.ic_ms_arrow_downward, COLOR_COPPER, dp(4));
        this.toeGuardIcon.setVisibility(View.GONE);
        final FrameLayout.LayoutParams toeIconParams = new FrameLayout.LayoutParams(dp(36), dp(36));
        toeIconParams.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        toeIconParams.bottomMargin = dp(8);
        this.cameraContainer.addView(this.toeGuardIcon, toeIconParams);

        // Cyan 2dp hairline flash border around 4:3 viewport on each keyframe commit (120 ms)
        this.captureFlashBorderView = new View(this);
        final GradientDrawable flashStroke = new GradientDrawable();
        flashStroke.setShape(GradientDrawable.RECTANGLE);
        flashStroke.setCornerRadius(0.0f);
        flashStroke.setColor(Color.TRANSPARENT);
        flashStroke.setStroke(dp(2), COLOR_CYAN);
        this.captureFlashBorderView.setBackground(flashStroke);
        this.captureFlashBorderView.setClickable(false);
        this.captureFlashBorderView.setFocusable(false);
        this.captureFlashBorderView.setVisibility(View.GONE);
        this.cameraContainer.addView(
            this.captureFlashBorderView,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        );

        root.addView(
            this.cameraContainer,
            new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 61.8f)
        );

        // 1px hairline border separating camera and right rail
        final View divider = new View(this);
        divider.setBackgroundColor(COLOR_BORDER);
        root.addView(divider, new LinearLayout.LayoutParams(dp(1), ViewGroup.LayoutParams.MATCH_PARENT));

        // Right 38.2% (Golden Ratio minor): #000000 zero-prose control rail (compact XCover 7 budget)
        final LinearLayout rightRail = new LinearLayout(this);
        rightRail.setOrientation(LinearLayout.VERTICAL);
        rightRail.setBackgroundColor(COLOR_BG);
        rightRail.setPadding(dp(13), dp(8), dp(13), dp(8));

        // 1. Top strip (48dp): close (48x48dp) + exception-only status indicators
        final LinearLayout topStrip = new LinearLayout(this);
        topStrip.setOrientation(LinearLayout.HORIZONTAL);
        topStrip.setGravity(Gravity.CENTER_VERTICAL);

        this.closeButton = new ImageButton(this);
        this.closeButton.setImageResource(R.drawable.ic_ms_close);
        this.closeButton.setColorFilter(COLOR_PRIMARY);
        this.closeButton.setBackgroundColor(Color.TRANSPARENT);
        this.closeButton.setScaleType(ImageView.ScaleType.FIT_CENTER);
        this.closeButton.setPadding(dp(12), dp(12), dp(12), dp(12));
        this.closeButton.setContentDescription("CLOSE");
        this.closeButton.setOnClickListener(v -> {
            synchronized (stateLock) {
                if (finishing || currentStep == FlowStep.FINALIZING) {
                    return;
                }
            }
            handleCloseOrBackRequested();
        });
        topStrip.addView(this.closeButton, new LinearLayout.LayoutParams(dp(48), dp(48)));

        final View spacer = new View(this);
        topStrip.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1.0f));

        this.trackingCodeText = new TextView(this);
        this.trackingCodeText.setTypeface(fontMonoBold);
        this.trackingCodeText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        this.trackingCodeText.setTextColor(COLOR_COPPER);
        this.trackingCodeText.setMaxLines(1);
        this.trackingCodeText.setSingleLine(true);
        this.trackingCodeText.setEllipsize(TextUtils.TruncateAt.END);
        this.trackingCodeText.setPadding(dp(4), 0, dp(4), 0);
        this.trackingCodeText.setVisibility(View.GONE);
        topStrip.addView(
            this.trackingCodeText,
            new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        );

        this.targetAnchorButton = new ImageButton(this);
        this.targetAnchorButton.setImageResource(R.drawable.ic_ms_my_location);
        this.targetAnchorButton.setColorFilter(COLOR_SECONDARY);
        this.targetAnchorButton.setBackgroundColor(Color.TRANSPARENT);
        this.targetAnchorButton.setScaleType(ImageView.ScaleType.FIT_CENTER);
        this.targetAnchorButton.setPadding(dp(12), dp(12), dp(12), dp(12));
        this.targetAnchorButton.setStateListAnimator(null);
        this.targetAnchorButton.setElevation(0.0f);
        this.targetAnchorButton.setMinimumWidth(dp(48));
        this.targetAnchorButton.setMinimumHeight(dp(48));
        this.targetAnchorButton.setContentDescription("RECENTER_TARGET_ANCHOR");
        this.targetAnchorButton.setVisibility(MODE_CALIBRATE.equals(mode) ? View.GONE : View.VISIBLE);
        this.targetAnchorButton.setOnClickListener(v -> onTargetAnchorButtonClick());
        topStrip.addView(this.targetAnchorButton, new LinearLayout.LayoutParams(dp(48), dp(48)));

        this.anchorDetectedIcon = createIconView(R.drawable.ic_ms_qr_code_scanner, COLOR_CYAN, dp(6));
        this.anchorDetectedIcon.setVisibility(View.GONE);
        topStrip.addView(this.anchorDetectedIcon, new LinearLayout.LayoutParams(dp(34), dp(34)));

        this.speedAlertIcon = createIconView(R.drawable.ic_ms_speed, COLOR_COPPER, dp(6));
        this.speedAlertIcon.setVisibility(View.GONE);
        topStrip.addView(this.speedAlertIcon, new LinearLayout.LayoutParams(dp(34), dp(34)));

        this.trackingIcon = createIconView(R.drawable.ic_ms_view_in_ar, COLOR_COPPER, dp(6));
        topStrip.addView(this.trackingIcon, new LinearLayout.LayoutParams(dp(36), dp(36)));

        rightRail.addView(
            topStrip,
            new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48))
        );

        // 2. Center telemetry block (adaptive 96-124dp 16-segment ring + compact maxLines=1 metrics <= 180dp)
        final DisplayMetrics dm = getResources().getDisplayMetrics();
        final float screenShortDp = Math.min(dm.widthPixels, dm.heightPixels) / Math.max(1.0f, dm.density);
        final float fontScale = Math.max(1.0f, getResources().getConfiguration().fontScale);
        final int estTextDp = Math.round(70.0f * fontScale);
        final int maxCenterBudgetDp = Math.min(186, Math.round(screenShortDp - 48.0f - 64.0f - 20.0f));
        final int ringDp = Math.max(88, Math.min(120, maxCenterBudgetDp - estTextDp));

        final LinearLayout centerBlock = new LinearLayout(this);
        centerBlock.setOrientation(LinearLayout.VERTICAL);
        centerBlock.setGravity(Gravity.CENTER);

        this.perimeterRingView = new PerimeterRing360View(this, fontMonoBold);
        this.perimeterRingView.setVisibility(MODE_CALIBRATE.equals(mode) ? View.GONE : View.VISIBLE);
        centerBlock.addView(this.perimeterRingView, new LinearLayout.LayoutParams(dp(ringDp), dp(ringDp)));

        this.liveVolumeText = new TextView(this);
        this.liveVolumeText.setTypeface(fontMonoBold);
        this.liveVolumeText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        this.liveVolumeText.setTextColor(COLOR_DISABLED);
        this.liveVolumeText.setGravity(Gravity.CENTER);
        this.liveVolumeText.setMaxLines(1);
        this.liveVolumeText.setSingleLine(true);
        this.liveVolumeText.setEllipsize(TextUtils.TruncateAt.END);
        this.liveVolumeText.setPadding(0, dp(4), 0, dp(1));
        this.liveVolumeText.setText("--.- m³");
        centerBlock.addView(
            this.liveVolumeText,
            new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        );

        this.liveDimsText = new TextView(this);
        this.liveDimsText.setTypeface(fontMonoRegular);
        this.liveDimsText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        this.liveDimsText.setTextColor(COLOR_SECONDARY);
        this.liveDimsText.setGravity(Gravity.CENTER);
        this.liveDimsText.setMaxLines(1);
        this.liveDimsText.setSingleLine(true);
        this.liveDimsText.setEllipsize(TextUtils.TruncateAt.END);
        this.liveDimsText.setText("Ø --.- m · H --.- m");
        centerBlock.addView(
            this.liveDimsText,
            new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        );

        this.liveKfCountText = new TextView(this);
        this.liveKfCountText.setTypeface(fontMonoRegular);
        this.liveKfCountText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        this.liveKfCountText.setTextColor(COLOR_DISABLED);
        this.liveKfCountText.setGravity(Gravity.CENTER);
        this.liveKfCountText.setMaxLines(1);
        this.liveKfCountText.setSingleLine(true);
        this.liveKfCountText.setEllipsize(TextUtils.TruncateAt.END);
        this.liveKfCountText.setPadding(0, dp(2), 0, 0);
        this.liveKfCountText.setText("0 KF");
        centerBlock.addView(
            this.liveKfCountText,
            new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        );

        this.hudBuildHeartbeatText = new TextView(this);
        this.hudBuildHeartbeatText.setTypeface(fontMonoRegular);
        this.hudBuildHeartbeatText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9);
        this.hudBuildHeartbeatText.setTextColor(COLOR_DISABLED);
        this.hudBuildHeartbeatText.setGravity(Gravity.CENTER);
        this.hudBuildHeartbeatText.setMaxLines(1);
        this.hudBuildHeartbeatText.setSingleLine(true);
        this.hudBuildHeartbeatText.setEllipsize(TextUtils.TruncateAt.END);
        this.hudBuildHeartbeatText.setPadding(0, dp(1), 0, 0);
        this.hudBuildHeartbeatText.setText(HUD_APP_VERSION + " · 0 PTS");
        centerBlock.addView(
            this.hudBuildHeartbeatText,
            new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        );

        this.finalizingBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        this.finalizingBar.setIndeterminate(true);
        this.finalizingBar.setVisibility(View.GONE);
        final LinearLayout.LayoutParams barParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(4)
        );
        barParams.topMargin = dp(8);
        centerBlock.addView(this.finalizingBar, barParams);

        rightRail.addView(
            centerBlock,
            new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1.0f)
        );

        // 3. Bottom single primary button (64dp height, rounded-none, 36dp crisp icon via FIT_CENTER + 14dp pad)
        this.primaryActionButton = new ImageButton(this);
        this.primaryActionButton.setScaleType(ImageView.ScaleType.FIT_CENTER);
        this.primaryActionButton.setPadding(dp(14), dp(14), dp(14), dp(14));
        this.primaryActionButton.setStateListAnimator(null);
        this.primaryActionButton.setElevation(0.0f);
        this.primaryActionButton.setMinimumHeight(dp(64));
        this.primaryActionButton.setContentDescription("PRIMARY_ACTION");
        this.primaryActionButton.setOnClickListener(v -> onPrimaryActionClick());
        applyPrimaryButtonStyle(COLOR_BTN_WAITING_BG, COLOR_DISABLED, 1, R.drawable.ic_ms_play_arrow, COLOR_SECONDARY);

        rightRail.addView(
            this.primaryActionButton,
            new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(64))
        );

        root.addView(
            rightRail,
            new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 38.2f)
        );

        setContentView(root);
        updateHudFromState(true);
    }

    private void applyPrimaryButtonStyle(
        final int fillColor,
        final int borderColor,
        final int borderWidthDp,
        final int iconRes,
        final int iconTint
    ) {
        final GradientDrawable bg = new GradientDrawable();
        bg.setShape(GradientDrawable.RECTANGLE);
        bg.setCornerRadius(0.0f);
        bg.setColor(fillColor);
        if (borderWidthDp > 0) {
            bg.setStroke(dp(borderWidthDp), borderColor);
        }
        primaryActionButton.setBackground(bg);
        primaryActionButton.setImageResource(iconRes);
        primaryActionButton.setColorFilter(iconTint);
    }

    private ImageView createIconView(final int resId, final int tintColor, final int padPx) {
        final ImageView iv = new ImageView(this);
        iv.setImageResource(resId);
        iv.setColorFilter(tintColor);
        iv.setScaleType(ImageView.ScaleType.FIT_CENTER);
        iv.setPadding(padPx, padPx, padPx, padPx);
        return iv;
    }

    private void onPrimaryActionClick() {
        boolean shouldFinishScan = false;
        boolean shouldFinishCalibration = false;
        boolean hapticSuccess = false;
        boolean hapticDouble = false;
        boolean hapticReject = false;

        float measuredDist = 0.0f;
        float computedScale = 1.0f;

        synchronized (stateLock) {
            if (finishing) {
                return;
            }
            final long nowMs = SystemClock.elapsedRealtime();

            if (currentStep == FlowStep.READY_TRACKING) {
                if (lastTrackingState == TrackingState.TRACKING && pinnedTargetXyz != null) {
                    pendingStartCapture = false;
                    currentStep = FlowStep.CAPTURING_WALK;
                    resetWalkCaptureStateLocked(nowMs);
                    hapticSuccess = true;
                } else {
                    // Arm capture so Aim-to-Lock runs on next TRACKING GL frame before CAPTURING_WALK starts
                    pendingStartCapture = true;
                    hapticSuccess = true;
                }
            } else if (currentStep == FlowStep.CAPTURING_WALK) {
                final int kfCount = keyframeReservoir.size();
                final boolean canFinish =
                    (kfCount >= 6 && sectorsCovered >= 6) ||
                    (kfCount >= 4 && sectorsCovered >= 4);
                if (canFinish) {
                    finishing = true;
                    currentStep = FlowStep.FINALIZING;
                    closeGuardState.reset();
                    shouldFinishScan = true;
                    hapticDouble = true;
                } else {
                    lastMinKfHintAtMs = nowMs;
                    hapticReject = true;
                }
            } else if (currentStep == FlowStep.CAL_FLOOR) {
                hapticReject = true;
            } else if (currentStep == FlowStep.CAL_FLOOR_ERROR) {
                calFloorSamples.clear();
                calFloorStartedAtMs = nowMs;
                lastCalSampleAtMs = 0L;
                currentStep = FlowStep.CAL_FLOOR;
                hapticSuccess = true;
            } else if (currentStep == FlowStep.CAL_START) {
                if (lastTrackingState == TrackingState.TRACKING && latestCalHit != null) {
                    calPointA = Arrays.copyOf(latestCalHit, 3);
                    latestCalHit = null;
                    liveCalDistanceM = -1.0f;
                    currentStep = FlowStep.CAL_END;
                    hapticSuccess = true;
                } else {
                    hapticReject = true;
                }
            } else if (currentStep == FlowStep.CAL_END) {
                if (lastTrackingState == TrackingState.TRACKING && latestCalHit != null && calPointA != null) {
                    measuredDist = dist3D(calPointA, latestCalHit);
                    if (measuredDist <= MIN_CAL_DISTANCE_M) {
                        currentStep = FlowStep.CAL_RANGE_ERROR;
                        hapticReject = true;
                    } else {
                        computedScale = CAL_REFERENCE_DISTANCE_M / measuredDist;
                        if (computedScale < MIN_SCALE_FACTOR || computedScale > MAX_SCALE_FACTOR) {
                            currentStep = FlowStep.CAL_RANGE_ERROR;
                            hapticReject = true;
                        } else {
                            finishing = true;
                            shouldFinishCalibration = true;
                            hapticDouble = true;
                        }
                    }
                } else {
                    hapticReject = true;
                }
            } else if (currentStep == FlowStep.CAL_RANGE_ERROR) {
                calPointA = null;
                latestCalHit = null;
                liveCalDistanceM = -1.0f;
                currentStep = FlowStep.CAL_START;
                hapticSuccess = true;
            }
        }

        if (hapticSuccess) {
            triggerShortHaptic();
        }
        if (hapticDouble) {
            triggerDoubleHaptic();
        }
        if (hapticReject) {
            triggerRejectHaptic();
        }
        if (shouldFinishScan) {
            updateHudFromState(true);
            finalizeAndReturnScanAsync();
        } else if (shouldFinishCalibration) {
            finalizeAndReturnCalibration(measuredDist, computedScale);
        } else {
            updateHudFromState(true);
        }
    }

    private void resetWalkCaptureStateLocked(final long nowMs) {
        offlineEngine.reset();
        walkRingPoses.clear();
        keyframeReservoir.clear();
        nextKeyframeIndex = 0;
        synchronized (groundAggLock) {
            groundCellAggregator.clear();
        }
        spatialVoxelCloud.clear();
        depthSamplesCollectedCount = 0;
        depthFramingEvaluated = false;
        depthHasPeakPoints = false;
        depthHasToePoints = false;
        lastDepthTimestampNs = 0L;
        hasScaleAnchor = hasActiveCalibration || Math.abs(calibrationScaleFactor - 1.0f) > 1e-4f;
        Arrays.fill(sectorStates, 0);
        sectorsCovered = 0;
        lastSectorCenterXZ = null;
        liveEstDiameterM = 0.0f;
        liveEstHeightM = 0.0f;
        liveEstVolumeM3 = 0.0f;
        readyHapticFired = false;
        rejectedBlurCount = 0;
        lastWalkPosePos = null;
        lastKfPos = null;
        lastKfFwdXZ = null;
        walkDistanceM = 0.0f;
        lastRenderErrorCode = null;
        lastRenderErrorAtMs = 0L;
        lastMinKfHintAtMs = 0L;
        lastVioPointCloudAtMs = 0L;
        lastGroundSampleAtMs = 0L;
        lastDepthSampleAtMs = 0L;
        lastLiveOverlaySolveAtMs = 0L;
        livePointAccumulator.clear();
        burstState.resetAll(nowMs);
        closeGuardState.reset();
        if (renderer != null) {
            renderer.clearLiveOverlay();
            renderer.updateWalkRingPolyline(null);
            renderer.clearGlFallbackRequest();
            renderer.setCaptureActive(true);
        }
    }

    private void requestTapPinAt(final float tapX, final float tapY) {
        synchronized (stateLock) {
            if (finishing || MODE_CALIBRATE.equals(mode) || currentStep != FlowStep.READY_TRACKING) {
                return;
            }
            pendingClearTargetAnchor = false;
            pendingCenterPin = false;
            pendingTapX = tapX;
            pendingTapY = tapY;
            pendingTapPin = true;
        }
    }

    private void onTargetAnchorButtonClick() {
        boolean cleared = false;
        boolean requestedCenterPin = false;
        synchronized (stateLock) {
            if (finishing || MODE_CALIBRATE.equals(mode) || currentStep != FlowStep.READY_TRACKING) {
                return;
            }
            if (pinnedTargetXyz != null) {
                pinnedTargetXyz = null;
                targetAnchorSource = null;
                pendingTapPin = false;
                pendingCenterPin = false;
                pendingClearTargetAnchor = true;
                cleared = true;
            } else {
                pendingClearTargetAnchor = false;
                pendingTapPin = false;
                pendingCenterPin = true;
                requestedCenterPin = true;
            }
        }
        if (cleared) {
            if (renderer != null) {
                renderer.updateTargetBeacon(null, Float.NaN);
            }
            triggerShortHaptic();
            updateHudFromState(true);
        } else if (requestedCenterPin) {
            triggerShortHaptic();
        }
    }

    private void handleCloseOrBackRequested() {
        final CloseGuardState.Action action;
        synchronized (stateLock) {
            final long nowMs = SystemClock.elapsedRealtime();
            action = closeGuardState.onCloseOrBackRequested(
                finishing,
                currentStep == FlowStep.FINALIZING,
                currentStep == FlowStep.CAPTURING_WALK,
                keyframeReservoir.size(),
                nowMs
            );
        }
        if (action == CloseGuardState.Action.EXIT) {
            cancelAndExit();
        } else if (action == CloseGuardState.Action.ARM_CONFIRM) {
            if (closeButton != null) {
                closeButton.setColorFilter(COLOR_COPPER);
            }
            triggerShortHaptic();
            mainHandler.postDelayed(() -> updateHudFromState(false), CloseGuardState.DOUBLE_TAP_WINDOW_MS + 50L);
        }
    }

    private void cancelAndExit() {
        synchronized (stateLock) {
            pendingStartCapture = false;
            pendingTapPin = false;
            pendingCenterPin = false;
            pendingClearTargetAnchor = true;
            pinnedTargetXyz = null;
            targetAnchorSource = null;
            finishing = true;
        }
        if (renderer != null) {
            renderer.updateTargetBeacon(null, Float.NaN);
        }
        setResult(RESULT_CANCELED);
        finish();
    }

    private void finishWithError(final String errorCode, final String errorMessage) {
        synchronized (stateLock) {
            pendingStartCapture = false;
            pendingTapPin = false;
            pendingCenterPin = false;
            pendingClearTargetAnchor = true;
            pinnedTargetXyz = null;
            targetAnchorSource = null;
            finishing = true;
        }
        if (renderer != null) {
            renderer.updateTargetBeacon(null, Float.NaN);
        }
        final Intent errorIntent = new Intent();
        errorIntent.putExtra(EXTRA_ERROR_CODE, errorCode);
        errorIntent.putExtra(EXTRA_ERROR_MESSAGE, errorMessage);
        setResult(RESULT_CANCELED, errorIntent);
        finish();
    }

    @Override
    public void onArRenderError(final String errorCode) {
        final String safeTag = (errorCode != null && !errorCode.isEmpty())
            ? errorCode.substring(0, Math.min(8, errorCode.length())).toUpperCase(Locale.US)
            : "ERR";
        lastRenderErrorCode = "AR · " + safeTag;
        lastRenderErrorAtMs = SystemClock.elapsedRealtime();
        updateHudThrottled(true);
    }

    @Override
    public void onArFrame(final Session activeSession, final Frame frame) {
        arFrameCounter++;
        final Camera camera = frame.getCamera();
        final TrackingState trackingState = camera.getTrackingState();
        final TrackingFailureReason failureReason = trackingState == TrackingState.TRACKING
            ? TrackingFailureReason.NONE
            : camera.getTrackingFailureReason();
        final long nowMs = SystemClock.elapsedRealtime();

        boolean fireShortPulse = false;
        boolean fireDoubleReadyPulse = false;
        boolean fireRejectPulse = false;
        boolean fireCaptureFlash = false;
        boolean forceHud = false;

        final FlowStep stepSnapshot;
        final float[] centerSnap;
        final float[] lastWalkSnap;
        final float[] lastKfPosSnap;
        final float[] lastKfFwdSnap;
        final boolean shouldPollDepth;
        final boolean shouldSampleVio;
        final boolean shouldSampleGround;
        final boolean shouldProbeCenter;
        final boolean burstAlreadyActive;
        final boolean canEvaluateGyroBurst;
        final boolean allowDepthOnGyro;
        final boolean shouldClearAnchor;
        final boolean shouldRunTapPin;
        final float tapPinX;
        final float tapPinY;
        final boolean shouldRunCenterPin;
        final boolean shouldStartWithAimLock;
        final boolean hasPinnedTargetBefore;
        final float[] lastCenterHitSnap;

        // Phase A: Short lock snapshot (microseconds only; zero ARCore/YUV/Depth work under stateLock)
        synchronized (stateLock) {
            lastTrackingState = trackingState;
            lastTrackingFailureReason = failureReason;
            if (finishing) {
                return;
            }
            if (trackingState != TrackingState.TRACKING) {
                latestCalHit = null;
                liveCalDistanceM = -1.0f;
                if (lastTrackingSeenAtMs == 0L || (nowMs - lastTrackingSeenAtMs) > 2000L) {
                    livePointAccumulator.clear();
                    if (renderer != null) {
                        renderer.clearLiveTrackingVisuals();
                    }
                }
                updateHudThrottled(false);
                return;
            }
            lastTrackingSeenAtMs = nowMs;

            shouldClearAnchor = pendingClearTargetAnchor;
            if (shouldClearAnchor) {
                pendingClearTargetAnchor = false;
            }
            shouldStartWithAimLock = currentStep == FlowStep.READY_TRACKING && pendingStartCapture;
            hasPinnedTargetBefore = pinnedTargetXyz != null;
            shouldRunTapPin = currentStep == FlowStep.READY_TRACKING && pendingTapPin;
            tapPinX = pendingTapX;
            tapPinY = pendingTapY;
            if (shouldRunTapPin) {
                pendingTapPin = false;
            }
            shouldRunCenterPin = currentStep == FlowStep.READY_TRACKING && pendingCenterPin;
            if (shouldRunCenterPin) {
                pendingCenterPin = false;
            }
            lastCenterHitSnap = lastCenterHitXyz != null ? Arrays.copyOf(lastCenterHitXyz, 3) : null;

            stepSnapshot = currentStep;
            centerSnap = lastSectorCenterXZ != null
                ? new float[] { lastSectorCenterXZ[0], lastSectorCenterXZ[1] }
                : null;
            lastWalkSnap = lastWalkPosePos != null ? Arrays.copyOf(lastWalkPosePos, 3) : null;
            lastKfPosSnap = lastKfPos != null ? Arrays.copyOf(lastKfPos, 3) : null;
            lastKfFwdSnap = lastKfFwdXZ != null ? Arrays.copyOf(lastKfFwdXZ, 2) : null;
            shouldPollDepth = stepSnapshot == FlowStep.CAPTURING_WALK &&
                depthEnabled &&
                (nowMs - lastDepthSampleAtMs) >= RAW_DEPTH_POLL_INTERVAL_MS;
            shouldSampleVio = stepSnapshot == FlowStep.CAPTURING_WALK &&
                (nowMs - lastVioPointCloudAtMs) >= 200L;
            shouldSampleGround = stepSnapshot == FlowStep.CAPTURING_WALK &&
                (nowMs - lastGroundSampleAtMs) >= 300L;
            shouldProbeCenter = stepSnapshot == FlowStep.READY_TRACKING &&
                (nowMs - lastCenterHitProbeAtMs) >= 150L;
            burstAlreadyActive = burstState.isActive();
            final float gyroNormSnap = liveGyroNormRadS;
            canEvaluateGyroBurst = gyroNormSnap <= MAX_CAPTURE_GYRO_RAD_S ||
                burstState.shouldBypassGyroForDeadlock(nowMs, 450L);
            allowDepthOnGyro = canEvaluateGyroBurst && gyroNormSnap <= MAX_CAPTURE_GYRO_RAD_S;
        }

        // Consume any GL fallback frame once per onArFrame outside stateLock
        final ArCoreCameraRenderer.GlFallbackFrame frameGlFallback =
            renderer != null ? renderer.consumeGlFallbackFrame() : null;

        // Phase B: Heavy ARCore / YUV / Raw Depth extraction strictly OFF stateLock
        final Pose camPose = camera.getPose();
        final float[] camPos = camPose.getTranslation();
        final float[] zAxis = camPose.getZAxis();
        final float fwdX = -zAxis[0];
        final float fwdY = -zAxis[1];
        final float fwdZ = -zAxis[2];

        if (shouldClearAnchor && targetArAnchor != null) {
            try {
                targetArAnchor.detach();
            } catch (Throwable ignored) {
            }
            targetArAnchor = null;
        }

        float estFloorY = Float.NaN;
        float[] planeLinesOut = null;
        float[] centerHitPos = null;
        boolean centerSurfaceRes = centerSurfaceDetected;
        List<float[]> vioToIngest = null;
        float[] prePlayVisualVerts = null;

        if (stepSnapshot == FlowStep.READY_TRACKING || stepSnapshot == FlowStep.CAPTURING_WALK) {
            estFloorY = estimateCurrentGroundYOffLock(activeSession, camPos[1]);
            vioToIngest = sampleLivePointCloudOffLock(
                frame,
                shouldSampleVio,
                stepSnapshot == FlowStep.READY_TRACKING
            );
            if (stepSnapshot == FlowStep.READY_TRACKING) {
                prePlayVisualVerts = livePointAccumulator.snapshot();
            }
            planeLinesOut = collectLivePlaneOutlinesOffLock(activeSession);
            if (planeLinesOut != null || renderer != null) {
                if (renderer != null) {
                    renderer.updateLivePlaneOutlines(planeLinesOut);
                }
            }
        }

        if (stepSnapshot == FlowStep.READY_TRACKING && (shouldProbeCenter || shouldStartWithAimLock || shouldRunCenterPin)) {
            centerHitPos = probeCenterSurfaceHit(frame);
            centerSurfaceRes = centerHitPos != null;
        }

        // Target Anchor pinning / Aim-to-Lock / drift-compensated tracking strictly on GL thread
        PinOutcome pinOutcome = null;
        boolean pinRejected = false;
        float[] syncedAnchorPos = null;
        final int vw = renderer != null ? renderer.getViewportWidth() : 0;
        final int vh = renderer != null ? renderer.getViewportHeight() : 0;

        if (!MODE_CALIBRATE.equals(mode)) {
            if (shouldStartWithAimLock && !hasPinnedTargetBefore) {
                final float aimX = vw > 0 ? vw * 0.5f : 0.0f;
                final float aimY = vh > 0 ? vh * 0.5f : 0.0f;
                final float[] hitFallback = centerHitPos != null ? centerHitPos : lastCenterHitSnap;
                pinOutcome = pinTargetAnchorOffLock(
                    activeSession,
                    frame,
                    camPose,
                    aimX,
                    aimY,
                    true,
                    estFloorY,
                    hitFallback
                );
            } else if (shouldRunTapPin) {
                pinOutcome = pinTargetAnchorOffLock(
                    activeSession,
                    frame,
                    camPose,
                    tapPinX,
                    tapPinY,
                    false,
                    estFloorY,
                    null
                );
                if (pinOutcome == null) {
                    pinRejected = true;
                }
            } else if (shouldRunCenterPin) {
                final float aimX = vw > 0 ? vw * 0.5f : 0.0f;
                final float aimY = vh > 0 ? vh * 0.5f : 0.0f;
                final float[] hitFallback = centerHitPos != null ? centerHitPos : lastCenterHitSnap;
                pinOutcome = pinTargetAnchorOffLock(
                    activeSession,
                    frame,
                    camPose,
                    aimX,
                    aimY,
                    true,
                    estFloorY,
                    hitFallback
                );
            } else if (targetArAnchor != null) {
                try {
                    final TrackingState anchorState = targetArAnchor.getTrackingState();
                    if (anchorState == TrackingState.TRACKING) {
                        syncedAnchorPos = targetArAnchor.getPose().getTranslation();
                    } else if (anchorState == TrackingState.STOPPED) {
                        targetArAnchor.detach();
                        targetArAnchor = null;
                    }
                } catch (Throwable ignored) {
                }
            }
        }

        // Calibration off-lock sampling
        List<float[]> calSamplesBatch = null;
        float[] calHitResult = null;
        if (stepSnapshot == FlowStep.CAL_FLOOR) {
            calSamplesBatch = collectCalibrationFloorSamplesOffLock(activeSession, frame);
        } else if (stepSnapshot == FlowStep.CAL_START || stepSnapshot == FlowStep.CAL_END) {
            calHitResult = resolveCalibrationFloorHit(frame, camera);
        }

        // CAPTURING_WALK off-lock work (ground plane batch, stratified Raw/Fused Depth unprojection, burst candidate)
        List<float[]> groundBatch = null;
        BurstEvalOutcome burstOutcome = null;
        DepthPollDispatch depthDispatch = null;
        CapturePipelineHelper.StratifiedDepthResult preExtractedRawDepth = null;
        boolean depthPollAttempted = false;

        if (stepSnapshot == FlowStep.CAPTURING_WALK) {
            if (shouldSampleGround) {
                groundBatch = collectFilteredGroundPlanesOffLock(activeSession, camPos[1] - LOCAL_GROUND_CLEARANCE_M);
            }

            // Continuous stratified Raw Depth 3D unprojection (0.3-8.5 m, ~1200 pts) with Fused Depth fallback if < 80 pts;
            // skipped whenever the fast-rotation / IMG · GYR gyro gate is active.
            if (shouldPollDepth && allowDepthOnGyro && !isThermallyThrottled()) {
                depthPollAttempted = true;
                final float[] depthCamToWorld16 = new float[16];
                camPose.toMatrix(depthCamToWorld16, 0);
                final DepthSnapshot rawDepthSnap = acquireDepthSnapshotOnDemand(frame, true, false);
                if (rawDepthSnap != null) {
                    final float[] rawIntr = resolveCameraIntrinsics(
                        camera,
                        rawDepthSnap.width,
                        rawDepthSnap.height,
                        false
                    );
                    if (rawIntr != null) {
                        preExtractedRawDepth = extractRawDepthPoints3DStratified(
                            rawDepthSnap.depthMm,
                            rawDepthSnap.depthConf,
                            rawDepthSnap.width,
                            rawDepthSnap.height,
                            rawIntr[0],
                            rawIntr[1],
                            rawIntr[2],
                            rawIntr[3],
                            depthCamToWorld16,
                            4,
                            1200,
                            false,
                            8500
                        );
                    }
                }
                if (preExtractedRawDepth == null || preExtractedRawDepth.points.size() < 80) {
                    final DepthSnapshot fusedDepthSnap = acquireDepthSnapshotOnDemand(
                        frame,
                        false,
                        rawDepthSnap != null
                    );
                    if (fusedDepthSnap != null) {
                        final float[] fusedIntr = resolveCameraIntrinsics(
                            camera,
                            fusedDepthSnap.width,
                            fusedDepthSnap.height,
                            false
                        );
                        if (fusedIntr != null) {
                            depthDispatch = new DepthPollDispatch(fusedDepthSnap, depthCamToWorld16, fusedIntr);
                        }
                    }
                }
            }

            if (vioToIngest != null && !vioToIngest.isEmpty()) {
                spatialVoxelCloud.addAll(vioToIngest, 0.35f);
            }

            final float[] refCenter = centerSnap != null ? centerSnap : new float[] { camPos[0], camPos[2] };
            final float stepThreshM = CapturePipelineHelper.computeAdaptiveKeyframeStepM(
                camPos, refCenter, MIN_KF_STEP_M, MAX_KF_STEP_M
            );
            final boolean kfTriggered = shouldTriggerKeyframe(
                lastKfPosSnap, lastKfFwdSnap, camPos, fwdX, fwdZ, stepThreshM
            );
            if (kfTriggered || burstAlreadyActive) {
                if (canEvaluateGyroBurst) {
                    burstOutcome = evaluateBurstCandidateOffLock(
                        frame,
                        camera,
                        camPose,
                        frameGlFallback,
                        nowMs,
                        burstState.getBestCandidate() == null,
                        burstState.getBestBlur()
                    );
                } else {
                    burstOutcome = BurstEvalOutcome.gyroBlocked();
                }
            }
        }

        // Dispatch Depth 3D unprojection / voxel ingestion to visionExecutor (never blocks stateLock)
        if ((preExtractedRawDepth != null || depthDispatch != null) && visionExecutor != null && !visionExecutor.isShutdown()) {
            final CapturePipelineHelper.StratifiedDepthResult rawRes = preExtractedRawDepth;
            final DepthPollDispatch d = depthDispatch;
            visionExecutor.execute(() -> {
                try {
                    CapturePipelineHelper.StratifiedDepthResult chosen = rawRes;
                    final boolean needsFusedFallback = chosen == null || chosen.points.size() < 80;
                    if (d != null && needsFusedFallback) {
                        final CapturePipelineHelper.StratifiedDepthResult fusedRes = extractRawDepthPoints3DStratified(
                            d.snap.depthMm,
                            d.snap.depthConf,
                            d.snap.width,
                            d.snap.height,
                            d.intr[0],
                            d.intr[1],
                            d.intr[2],
                            d.intr[3],
                            d.camToWorld16,
                            4,
                            1200,
                            true,
                            4500
                        );
                        if (chosen == null || (chosen.points.size() < 80 && fusedRes.points.size() > chosen.points.size())) {
                            chosen = fusedRes;
                        }
                    }
                    if (chosen != null) {
                        int added = 0;
                        if (!chosen.points.isEmpty()) {
                            final float fallbackW = (chosen == rawRes) ? 2.0f : 0.4f;
                            added = spatialVoxelCloud.addAll(chosen.points, fallbackW);
                        }
                        final boolean hasPeak = chosen.peakHalfCount >= 4;
                        final boolean hasToe = chosen.toeHalfCount >= 4;
                        synchronized (stateLock) {
                            depthSamplesCollectedCount += added;
                            depthFramingEvaluated = true;
                            depthHasPeakPoints = hasPeak;
                            depthHasToePoints = hasToe;
                        }
                    }
                } catch (Throwable t) {
                    Log.w(TAG, "Stratified Depth voxel ingest failed", t);
                }
            });
        }

        // Commit ground batch into thread-safe aggregator lock
        if (groundBatch != null && !groundBatch.isEmpty()) {
            final float maxAllowedGroundY = camPos[1] - LOCAL_GROUND_CLEARANCE_M;
            synchronized (groundAggLock) {
                for (int i = 0; i < groundBatch.size(); i++) {
                    groundCellAggregator.addSample(groundBatch.get(i), maxAllowedGroundY);
                }
            }
        }

        // Phase C: Short commit under stateLock (microseconds)
        float[] liveVisualVertsToRender = prePlayVisualVerts;
        float[] walkPolylineToRender = null;
        boolean pushWalkPolyline = false;
        float groundYForRenderer = Float.NaN;
        boolean beaconDirtyForRenderer = false;
        float[] activeBeaconXyzSnap = null;
        List<WalkRingToeSolver.WalkPose> walkSnapForFence = Collections.emptyList();

        synchronized (stateLock) {
            if (finishing) {
                return;
            }

            if (
                (currentStep == FlowStep.READY_TRACKING || currentStep == FlowStep.CAPTURING_WALK) &&
                Float.isFinite(estFloorY) &&
                (!Float.isFinite(lastReportedGroundY) || Math.abs(estFloorY - lastReportedGroundY) >= 0.01f)
            ) {
                lastReportedGroundY = estFloorY;
                groundYForRenderer = estFloorY;
            }

            if (pinOutcome != null) {
                pinnedTargetXyz = Arrays.copyOf(pinOutcome.xyz, 3);
                targetAnchorSource = pinOutcome.source;
                beaconDirtyForRenderer = true;
                fireShortPulse = true;
                forceHud = true;
            } else if (pinRejected) {
                fireRejectPulse = true;
            } else if (syncedAnchorPos != null) {
                if (pinnedTargetXyz == null || dist3D(pinnedTargetXyz, syncedAnchorPos) >= 0.002f) {
                    beaconDirtyForRenderer = true;
                }
                pinnedTargetXyz = Arrays.copyOf(syncedAnchorPos, 3);
            }

            if (shouldStartWithAimLock && currentStep == FlowStep.READY_TRACKING && pendingStartCapture) {
                pendingStartCapture = false;
                currentStep = FlowStep.CAPTURING_WALK;
                resetWalkCaptureStateLocked(nowMs);
                fireShortPulse = true;
                forceHud = true;
            }

            if (currentStep == FlowStep.READY_TRACKING) {
                if (renderer != null) {
                    renderer.setCaptureActive(false);
                }
                if (shouldProbeCenter) {
                    lastCenterHitProbeAtMs = nowMs;
                    centerSurfaceDetected = centerSurfaceRes;
                    if (centerHitPos != null) {
                        lastCenterHitXyz = Arrays.copyOf(centerHitPos, 3);
                    }
                }
            } else if (currentStep == FlowStep.CAL_FLOOR) {
                if (calFloorStartedAtMs == 0L) calFloorStartedAtMs = nowMs;
                if (nowMs - lastCalSampleAtMs >= 120L && calSamplesBatch != null) {
                    for (int i = 0; i < calSamplesBatch.size() && calFloorSamples.size() < 300; i++) {
                        calFloorSamples.add(calSamplesBatch.get(i));
                    }
                    lastCalSampleAtMs = nowMs;
                }
                if (nowMs - calFloorStartedAtMs >= CAL_FLOOR_DURATION_MS) {
                    if (evaluateCalibrationFloorNoise()) {
                        currentStep = FlowStep.CAL_START;
                        fireShortPulse = true;
                    } else {
                        currentStep = FlowStep.CAL_FLOOR_ERROR;
                    }
                    forceHud = true;
                }
            } else if (currentStep == FlowStep.CAL_START || currentStep == FlowStep.CAL_END) {
                latestCalHit = calHitResult;
                if (currentStep == FlowStep.CAL_END && calPointA != null && latestCalHit != null) {
                    liveCalDistanceM = dist3D(calPointA, latestCalHit);
                } else {
                    liveCalDistanceM = -1.0f;
                }
            } else if (currentStep == FlowStep.CAPTURING_WALK) {
                if (shouldSampleVio) {
                    lastVioPointCloudAtMs = nowMs;
                }
                if (shouldSampleGround) {
                    lastGroundSampleAtMs = nowMs;
                }
                if (depthPollAttempted) {
                    lastDepthSampleAtMs = nowMs;
                }

                // Always keep live voxelized 3D point cloud visible from t = 0
                final float[] voxelVisuals = spatialVoxelCloud.snapshotVisualVertices(Live3DOverlayRenderer.MAX_LIVE_POINTS);
                liveVisualVertsToRender = (voxelVisuals != null && voxelVisuals.length >= 96)
                    ? voxelVisuals
                    : livePointAccumulator.snapshot();

                // 1. Record walk-ring trajectory every >= 0.25 m
                boolean walkAdded = false;
                if (lastWalkPosePos == null || dist3D(camPos, lastWalkPosePos) >= MIN_WALK_POSE_STEP_M) {
                    if (lastWalkPosePos != null) {
                        walkDistanceM += dist3D(camPos, lastWalkPosePos);
                    }
                    walkRingPoses.add(new WalkRingToeSolver.WalkPose(
                        camPos[0], camPos[1], camPos[2], fwdX, fwdY, fwdZ, frame.getTimestamp()
                    ));
                    lastWalkPosePos = Arrays.copyOf(camPos, 3);
                    walkAdded = true;
                    final float floorYForWalk = Float.isFinite(lastReportedGroundY)
                        ? lastReportedGroundY
                        : (camPos[1] - 1.35f);
                    walkPolylineToRender = buildWalkRingPolylineVerts(walkRingPoses, floorYForWalk);
                    pushWalkPolyline = true;
                    if (walkRingPoses.size() >= 6) {
                        final float[] ringCenterXZ = WalkRingToeSolver.estimateAutoCenterXZ(
                            walkRingPoses,
                            Collections.emptyList()
                        );
                        final float[] rs = new float[walkRingPoses.size()];
                        for (int ri = 0; ri < walkRingPoses.size(); ri++) {
                            final WalkRingToeSolver.WalkPose wp = walkRingPoses.get(ri);
                            rs[ri] = (float) Math.hypot(wp.x - ringCenterXZ[0], wp.z - ringCenterXZ[1]);
                        }
                        Arrays.sort(rs);
                        final float targetVoxelSize = CapturePipelineHelper.adaptVoxelSizeForRadius(rs[rs.length / 2]);
                        if (targetVoxelSize > spatialVoxelCloud.getVoxelSizeM() + 1e-4f) {
                            spatialVoxelCloud.ensureMinVoxelSize(targetVoxelSize);
                        }
                    }
                }

                // 2. Continuous Walk-Ring + Keyframe 24-sector coverage (0% -> 100%, anchored to targetAnchor when pinned)
                final List<float[]> quickPoints = walkRingPoses.size() < 3
                    ? spatialVoxelCloud.snapshotMetrologyPoints()
                    : Collections.emptyList();
                final float[] autoCenter = pinnedTargetXyz != null
                    ? new float[] { pinnedTargetXyz[0], pinnedTargetXyz[2] }
                    : WalkRingToeSolver.estimateAutoCenterXZ(walkRingPoses, quickPoints);
                final boolean centerShifted = lastSectorCenterXZ == null ||
                    Math.hypot(
                        autoCenter[0] - lastSectorCenterXZ[0],
                        autoCenter[1] - lastSectorCenterXZ[1]
                    ) >= 0.25;
                if (walkAdded || centerShifted) {
                    recomputeSectorsFromWalkAndKeyframesLocked(autoCenter);
                    lastSectorCenterXZ = new float[] { autoCenter[0], autoCenter[1] };
                }

                liveHeadingDeg = (float) computeSectorAngleDeg(camPos, autoCenter);
                final int curSector = Math.min(
                    SECTOR_COUNT - 1,
                    Math.max(0, (int) Math.floor(liveHeadingDeg / (360.0f / SECTOR_COUNT)))
                );

                // 3. Apply burst evaluation + reservoir keyframe commit
                if (burstOutcome != null) {
                    if (burstOutcome.gyroBlocked) {
                        lastSpeedAlertAtMs = nowMs;
                        burstState.recordNonAcquireDiag(CapturePipelineHelper.DIAG_GYR);
                    } else {
                        burstState.beginBurstIfNeeded(nowMs);
                        if (burstOutcome.diagIntMissing) {
                            burstState.recordNonAcquireDiag(CapturePipelineHelper.DIAG_INT);
                        }
                        if (burstOutcome.acquireSuccess) {
                            if (burstOutcome.blurScore < CapturePipelineHelper.BLUR_VARIANCE_THRESHOLD) {
                                rejectedBlurCount++;
                                if (burstOutcome.blurScore < CapturePipelineHelper.BLUR_LOW_THRESHOLD) {
                                    lastSpeedAlertAtMs = nowMs;
                                }
                            }
                            if (burstOutcome.candidate != null) {
                                burstState.commitExtractedCandidate(burstOutcome.candidate, nowMs);
                            } else {
                                burstState.recordAcquireSuccess();
                            }
                        } else if (burstOutcome.diagCode != null) {
                            if (burstOutcome.wasPrimaryAttempt) {
                                burstState.recordAcquireFailure(burstOutcome.diagCode, nowMs);
                            } else {
                                burstState.recordNonAcquireDiag(burstOutcome.diagCode);
                            }
                        }
                    }

                    if (burstState.shouldRequestGlFallback() && renderer != null) {
                        burstState.markGlFallbackRequested(nowMs);
                        renderer.requestGlFallbackFrame();
                    }

                    if (burstState.isBurstFinished(nowMs, liveGyroNormRadS, SPEED_ALERT_GYRO_RAD_S)) {
                        final boolean committed = commitBestBurstKeyframeLocked(
                            curSector,
                            liveHeadingDeg,
                            autoCenter,
                            depthDispatch
                        );
                        if (committed) {
                            fireShortPulse = true;
                            fireCaptureFlash = true;
                            forceHud = true;
                            recomputeSectorsFromWalkAndKeyframesLocked(autoCenter);
                            maybeScheduleLiveOverlayRefreshLocked(nowMs);
                        }
                    }
                }

                // 4. Periodic 3D DEM overlay refresh every 650 ms
                if (spatialVoxelCloud.size() >= 20) {
                    maybeScheduleLiveOverlayRefreshLocked(nowMs);
                }

                if (liveGyroNormRadS > SPEED_ALERT_GYRO_RAD_S) {
                    lastSpeedAlertAtMs = nowMs;
                }

                final double covPct = (sectorsCovered / (double) SECTOR_COUNT) * 100.0;
                if (covPct >= 75.0 && keyframeReservoir.size() >= 12 && !readyHapticFired) {
                    readyHapticFired = true;
                    fireDoubleReadyPulse = true;
                }
            }

            if (pinnedTargetXyz != null) {
                activeBeaconXyzSnap = Arrays.copyOf(pinnedTargetXyz, 3);
            }
            if (!walkRingPoses.isEmpty() && liveVisualVertsToRender != null && liveVisualVertsToRender.length >= 3) {
                walkSnapForFence = new ArrayList<>(walkRingPoses);
            }
        }

        // Push lightweight GPU updates outside stateLock
        if (overlayRenderer != null && Float.isFinite(groundYForRenderer)) {
            overlayRenderer.setGroundY(groundYForRenderer);
        }
        if (renderer != null) {
            if (activeBeaconXyzSnap != null && (beaconDirtyForRenderer || Float.isFinite(groundYForRenderer))) {
                final float beaconGroundY = Float.isFinite(groundYForRenderer)
                    ? groundYForRenderer
                    : (Float.isFinite(estFloorY) ? estFloorY : lastReportedGroundY);
                renderer.updateTargetBeacon(activeBeaconXyzSnap, beaconGroundY);
            } else if (shouldClearAnchor && activeBeaconXyzSnap == null) {
                renderer.updateTargetBeacon(null, Float.NaN);
            }
        }
        if (renderer != null && liveVisualVertsToRender != null && liveVisualVertsToRender.length >= 3) {
            final float[] partitionCenterXZ;
            final float[] sectorFenceR;
            final float fallbackRadiusM;
            if (walkSnapForFence.size() >= 6) {
                final float[] walkCtr = WalkRingToeSolver.estimateAutoCenterXZ(
                    walkSnapForFence,
                    Collections.emptyList()
                );
                partitionCenterXZ = walkCtr;
                sectorFenceR = WalkRingToeSolver.buildWalkRingSectorFence(
                    walkSnapForFence,
                    walkCtr[0],
                    walkCtr[1]
                );
                fallbackRadiusM = 6.0f;
            } else if (activeBeaconXyzSnap != null) {
                partitionCenterXZ = new float[] { activeBeaconXyzSnap[0], activeBeaconXyzSnap[2] };
                sectorFenceR = null;
                final float camToTargetDist = (float) Math.hypot(
                    camPos[0] - activeBeaconXyzSnap[0],
                    camPos[2] - activeBeaconXyzSnap[2]
                );
                fallbackRadiusM = Math.max(2.0f, camToTargetDist * 1.15f);
            } else {
                partitionCenterXZ = null;
                sectorFenceR = null;
                fallbackRadiusM = 0.0f;
            }

            if (partitionCenterXZ != null) {
                final float[][] partitioned = CapturePipelineHelper.partitionVisualPointsByWalkRing(
                    liveVisualVertsToRender,
                    partitionCenterXZ[0],
                    partitionCenterXZ[1],
                    sectorFenceR,
                    fallbackRadiusM
                );
                final float[] insideVerts = partitioned != null && partitioned.length > 0 ? partitioned[0] : null;
                final float[] outsideVerts = partitioned != null && partitioned.length > 1 ? partitioned[1] : null;
                renderer.updateLivePointCloud(insideVerts);
                renderer.updateExcludedPointCloud(outsideVerts);
            } else {
                renderer.updateLivePointCloud(liveVisualVertsToRender);
                renderer.updateExcludedPointCloud(null);
            }
        }
        if (renderer != null && pushWalkPolyline) {
            renderer.updateWalkRingPolyline(walkPolylineToRender);
        }

        if (fireCaptureFlash) {
            mainHandler.post(this::triggerCaptureFlash);
        }
        if (fireShortPulse) {
            mainHandler.post(this::triggerShortHaptic);
        }
        if (fireDoubleReadyPulse) {
            mainHandler.post(this::triggerDoubleHaptic);
        }
        if (fireRejectPulse) {
            mainHandler.post(this::triggerRejectHaptic);
        }
        if (forceHud) {
            mainHandler.post(() -> updateHudFromState(true));
        } else {
            updateHudThrottled(false);
        }
    }

    private static final class PinOutcome {
        final float[] xyz;
        final String source;

        PinOutcome(final float[] xyz, final String source) {
            this.xyz = xyz;
            this.source = source;
        }
    }

    private float[] probeCenterSurfaceHit(final Frame frame) {
        final int vw = renderer != null ? renderer.getViewportWidth() : 0;
        final int vh = renderer != null ? renderer.getViewportHeight() : 0;
        if (vw <= 0 || vh <= 0) {
            return null;
        }
        final HitResult best = findBestHitForPin(frame, vw * 0.5f, vh * 0.5f, false);
        if (best != null) {
            try {
                return best.getHitPose().getTranslation();
            } catch (Throwable ignored) {
            }
        }
        return null;
    }

    private static HitResult findBestHitForPin(
        final Frame frame,
        final float screenX,
        final float screenY,
        final boolean allowInstantPlacement
    ) {
        if (frame == null) {
            return null;
        }
        try {
            final List<HitResult> hits = frame.hitTest(screenX, screenY);
            HitResult instantFallback = null;
            for (HitResult hit : hits) {
                final Trackable t = hit.getTrackable();
                final float dist = hit.getDistance();
                if (dist < MIN_DEPTH_M || dist > MAX_DEPTH_M) {
                    continue;
                }
                if (t instanceof DepthPoint || t instanceof Point) {
                    return hit;
                }
                if (t instanceof Plane && ((Plane) t).isPoseInPolygon(hit.getHitPose())) {
                    return hit;
                }
                if (allowInstantPlacement && instantFallback == null && t instanceof InstantPlacementPoint) {
                    instantFallback = hit;
                }
            }
            return instantFallback;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private PinOutcome pinTargetAnchorOffLock(
        final Session activeSession,
        final Frame frame,
        final Pose camPose,
        final float screenX,
        final float screenY,
        final boolean allowFrontalFallback,
        final float estFloorY,
        final float[] fallbackCenterHit
    ) {
        final HitResult hit = findBestHitForPin(frame, screenX, screenY, true);
        if (hit != null) {
            Anchor createdAnchor = null;
            try {
                createdAnchor = hit.createAnchor();
            } catch (Throwable ignored) {
            }
            if (createdAnchor == null && activeSession != null) {
                try {
                    createdAnchor = activeSession.createAnchor(hit.getHitPose());
                } catch (Throwable ignored) {
                }
            }
            if (createdAnchor != null) {
                replaceTargetArAnchor(createdAnchor);
                return new PinOutcome(createdAnchor.getPose().getTranslation(), ANCHOR_SOURCE_ARCORE);
            }
            replaceTargetArAnchor(null);
            return new PinOutcome(hit.getHitPose().getTranslation(), ANCHOR_SOURCE_RAY_HIT);
        }

        if (!allowFrontalFallback) {
            return null;
        }

        if (fallbackCenterHit != null && fallbackCenterHit.length >= 3) {
            Anchor createdAnchor = null;
            if (activeSession != null) {
                try {
                    createdAnchor = activeSession.createAnchor(Pose.makeTranslation(fallbackCenterHit));
                } catch (Throwable ignored) {
                }
            }
            if (createdAnchor != null) {
                replaceTargetArAnchor(createdAnchor);
                return new PinOutcome(createdAnchor.getPose().getTranslation(), ANCHOR_SOURCE_ARCORE);
            }
            replaceTargetArAnchor(null);
            return new PinOutcome(Arrays.copyOf(fallbackCenterHit, 3), ANCHOR_SOURCE_RAY_HIT);
        }

        final float[] camPos = camPose.getTranslation();
        final float[] zAxis = camPose.getZAxis();
        float hfx = -zAxis[0];
        float hfz = -zAxis[2];
        final float hLen = (float) Math.hypot(hfx, hfz);
        if (hLen > 1e-4f) {
            hfx /= hLen;
            hfz /= hLen;
        } else {
            hfx = 0.0f;
            hfz = -1.0f;
        }
        final float fx = camPos[0] + hfx * 2.5f;
        final float fz = camPos[2] + hfz * 2.5f;
        final float fy = Float.isFinite(estFloorY) ? estFloorY : (camPos[1] - 1.15f);
        final float[] synthXyz = new float[] { fx, fy, fz };

        Anchor createdAnchor = null;
        if (activeSession != null) {
            try {
                createdAnchor = activeSession.createAnchor(Pose.makeTranslation(synthXyz));
            } catch (Throwable ignored) {
            }
        }
        replaceTargetArAnchor(createdAnchor);
        return new PinOutcome(
            createdAnchor != null ? createdAnchor.getPose().getTranslation() : synthXyz,
            ANCHOR_SOURCE_WALK_CENTER
        );
    }

    private void replaceTargetArAnchor(final Anchor newAnchor) {
        if (targetArAnchor != null && targetArAnchor != newAnchor) {
            try {
                targetArAnchor.detach();
            } catch (Throwable ignored) {
            }
        }
        targetArAnchor = newAnchor;
    }

    /**
     * On-demand ARCore 16-bit Depth snapshot deduplicated by timestamp and skipped when thermally throttled.
     * Always closes ARCore Image handles inside try-with-resources; NotYetAvailableException is silently ignored.
     */
    private DepthSnapshot acquireDepthSnapshotOnDemand(
        final Frame frame,
        final boolean useRawDepth,
        final boolean allowSameTimestamp
    ) {
        if (!depthEnabled || frame == null || isThermallyThrottled()) {
            return null;
        }
        try (Image depthImg = useRawDepth ? frame.acquireRawDepthImage16Bits() : frame.acquireDepthImage16Bits()) {
            final long ts = depthImg.getTimestamp();
            if (!allowSameTimestamp && ts != 0L && ts == lastDepthTimestampNs) {
                return null;
            }
            final int w = depthImg.getWidth();
            final int h = depthImg.getHeight();
            final Image.Plane[] planes = depthImg.getPlanes();
            if (w <= 0 || h <= 0 || planes == null || planes.length < 1 || planes[0] == null) {
                return null;
            }
            final ByteBuffer buf = planes[0].getBuffer();
            final int rowStride = planes[0].getRowStride();
            final int pixelStride = planes[0].getPixelStride();
            final int limit = buf.limit();
            final short[] depthMm = new short[w * h];
            for (int y = 0; y < h; y++) {
                final int rowOff = y * rowStride;
                final int outRow = y * w;
                for (int x = 0; x < w; x++) {
                    final int idx = rowOff + x * pixelStride;
                    if (idx + 1 < limit) {
                        final int lo = buf.get(idx) & 0xFF;
                        final int hi = buf.get(idx + 1) & 0xFF;
                        depthMm[outRow + x] = (short) ((hi << 8) | lo);
                    }
                }
            }

            byte[] depthConf = null;
            if (useRawDepth) {
                try (Image confImg = frame.acquireRawDepthConfidenceImage()) {
                    final int cw = confImg.getWidth();
                    final int ch = confImg.getHeight();
                    final Image.Plane[] cPlanes = confImg.getPlanes();
                    if (cw == w && ch == h && cPlanes != null && cPlanes.length >= 1 && cPlanes[0] != null) {
                        final ByteBuffer cBuf = cPlanes[0].getBuffer();
                        final int cRowStride = cPlanes[0].getRowStride();
                        final int cPixStride = cPlanes[0].getPixelStride();
                        final int cLimit = cBuf.limit();
                        depthConf = new byte[cw * ch];
                        for (int y = 0; y < ch; y++) {
                            final int cRowOff = y * cRowStride;
                            final int outRow = y * cw;
                            for (int x = 0; x < cw; x++) {
                                final int cIdx = cRowOff + x * cPixStride;
                                if (cIdx < cLimit) {
                                    depthConf[outRow + x] = cBuf.get(cIdx);
                                }
                            }
                        }
                    }
                } catch (NotYetAvailableException ignored) {
                } catch (Throwable ignored) {
                }
            }

            if (ts != 0L) {
                lastDepthTimestampNs = ts;
            }
            return new DepthSnapshot(depthMm, depthConf, w, h, ts);
        } catch (NotYetAvailableException ignored) {
            return null;
        } catch (Throwable t) {
            Log.w(TAG, "On-demand ARCore depth acquisition unavailable: " + t.getMessage());
            return null;
        }
    }

    private float estimateCurrentGroundYOffLock(final Session activeSession, final float camY) {
        final float maxAllowedFloorY = Float.isFinite(camY) ? (camY - 0.35f) : Float.POSITIVE_INFINITY;

        // Priority 1: Median tracked horizontal upward Plane below camera
        if (activeSession != null) {
            try {
                final List<Float> planeYs = new ArrayList<>(8);
                for (Plane plane : activeSession.getAllTrackables(Plane.class)) {
                    if (
                        plane.getTrackingState() == TrackingState.TRACKING &&
                        plane.getSubsumedBy() == null &&
                        plane.getType() == Plane.Type.HORIZONTAL_UPWARD_FACING
                    ) {
                        final Pose cp = plane.getCenterPose();
                        if (cp != null) {
                            final float py = cp.getTranslation()[1];
                            if (
                                Float.isFinite(py) &&
                                py <= maxAllowedFloorY &&
                                (!Float.isFinite(camY) || py <= camY - 0.25f)
                            ) {
                                planeYs.add(py);
                            }
                        }
                    }
                }
                if (!planeYs.isEmpty()) {
                    final float[] arr = new float[planeYs.size()];
                    for (int i = 0; i < planeYs.size(); i++) {
                        arr[i] = planeYs.get(i);
                    }
                    Arrays.sort(arr);
                    return arr[arr.length / 2];
                }
            } catch (Throwable ignored) {
            }
        }

        // Priority 2: Aggregated trimmed-median ground cells
        final List<float[]> medGround;
        synchronized (groundAggLock) {
            medGround = groundCellAggregator.snapshotTrimmedMedians();
        }
        if (!medGround.isEmpty()) {
            final float[] ys = new float[medGround.size()];
            int count = 0;
            for (int i = 0; i < medGround.size(); i++) {
                final float gy = medGround.get(i)[1];
                if (Float.isFinite(gy) && gy <= maxAllowedFloorY) {
                    ys[count++] = gy;
                }
            }
            if (count > 0) {
                Arrays.sort(ys, 0, count);
                return ys[count / 2];
            }
        }

        return Float.isFinite(camY) ? (camY - 1.15f) : 0.0f;
    }

    /**
     * Unprojects ARCore Raw/Fused Depth 16-bit millimeter pixels (0.3-8.5 m) using a uniform 2D
     * spatial grid covering 100% of frame width and height (~1200 pts) with confidence weighting.
     */
    private static List<float[]> extractRawDepthPoints3D(
        final short[] depthMm,
        final byte[] depthConf,
        final int width,
        final int height,
        final float fx,
        final float fy,
        final float cx,
        final float cy,
        final float[] camToWorld16,
        final int stride,
        final int maxPoints
    ) {
        return extractRawDepthPoints3DStratified(
            depthMm, depthConf, width, height, fx, fy, cx, cy, camToWorld16, stride, maxPoints
        ).points;
    }

    private static CapturePipelineHelper.StratifiedDepthResult extractRawDepthPoints3DStratified(
        final short[] depthMm,
        final byte[] depthConf,
        final int width,
        final int height,
        final float fx,
        final float fy,
        final float cx,
        final float cy,
        final float[] camToWorld16,
        final int stride,
        final int maxPoints
    ) {
        return extractRawDepthPoints3DStratified(
            depthMm, depthConf, width, height, fx, fy, cx, cy, camToWorld16, stride, maxPoints, false, 8500
        );
    }

    private static CapturePipelineHelper.StratifiedDepthResult extractRawDepthPoints3DStratified(
        final short[] depthMm,
        final byte[] depthConf,
        final int width,
        final int height,
        final float fx,
        final float fy,
        final float cx,
        final float cy,
        final float[] camToWorld16,
        final int stride,
        final int maxPoints,
        final boolean isFusedFallback,
        final int maxDepthMm
    ) {
        return CapturePipelineHelper.extractStratifiedDepthPoints3D(
            depthMm,
            depthConf,
            width,
            height,
            fx,
            fy,
            cx,
            cy,
            camToWorld16,
            stride,
            maxPoints > 0 ? maxPoints : 1200,
            isFusedFallback,
            maxDepthMm
        );
    }

    private List<float[]> sampleLivePointCloudOffLock(
        final Frame frame,
        final boolean collectMetrologyVio,
        final boolean updateRingAccumulator
    ) {
        try (PointCloud pc = frame.acquirePointCloud()) {
            final FloatBuffer pts = pc.getPoints();
            if (pts == null) {
                return null;
            }
            // Pre-PLAY and fallback ring buffer (conf >= 0.25f, up to 320 pts/frame)
            livePointAccumulator.appendFromPointCloud(
                pts,
                LIVE_VISUAL_POINT_MIN_CONF,
                LIVE_VISUAL_POINTS_PER_FRAME
            );
            if (!collectMetrologyVio) {
                return null;
            }
            final int limit = pts.limit();
            final List<float[]> out = new ArrayList<>(Math.min(512, limit / 4));
            for (int i = 0; i + 3 < limit; i += 4) {
                final float conf = pts.get(i + 3);
                if (conf >= METROLOGY_VIO_MIN_CONF) {
                    final float px = pts.get(i);
                    final float py = pts.get(i + 1);
                    final float pz = pts.get(i + 2);
                    if (Float.isFinite(px) && Float.isFinite(py) && Float.isFinite(pz)) {
                        out.add(new float[] { px, py, pz, conf });
                    }
                }
            }
            return out;
        } catch (Throwable t) {
            Log.w(TAG, "Failed to sample ARCore VIO point cloud", t);
            return null;
        }
    }

    private float[] collectLivePlaneOutlinesOffLock(final Session activeSession) {
        if (activeSession == null) {
            return null;
        }
        try {
            final List<Float> segs = new ArrayList<>(128);
            final float[] localPt = new float[3];
            final float[] worldPt = new float[3];
            final float[] prevPt = new float[3];
            final float[] firstPt = new float[3];

            for (Plane plane : activeSession.getAllTrackables(Plane.class)) {
                if (
                    plane.getTrackingState() != TrackingState.TRACKING ||
                    plane.getSubsumedBy() != null ||
                    plane.getType() != Plane.Type.HORIZONTAL_UPWARD_FACING
                ) {
                    continue;
                }
                final FloatBuffer poly = plane.getPolygon();
                final int limit = poly != null ? poly.limit() : 0;
                if (limit < 6) {
                    continue;
                }
                final Pose centerPose = plane.getCenterPose();
                boolean hasPrev = false;
                for (int i = 0; i + 1 < limit; i += 2) {
                    localPt[0] = poly.get(i);
                    localPt[1] = 0.0f;
                    localPt[2] = poly.get(i + 1);
                    centerPose.transformPoint(localPt, 0, worldPt, 0);
                    if (!hasPrev) {
                        firstPt[0] = worldPt[0];
                        firstPt[1] = worldPt[1];
                        firstPt[2] = worldPt[2];
                        prevPt[0] = worldPt[0];
                        prevPt[1] = worldPt[1];
                        prevPt[2] = worldPt[2];
                        hasPrev = true;
                    } else {
                        segs.add(prevPt[0]);
                        segs.add(prevPt[1]);
                        segs.add(prevPt[2]);
                        segs.add(worldPt[0]);
                        segs.add(worldPt[1]);
                        segs.add(worldPt[2]);
                        prevPt[0] = worldPt[0];
                        prevPt[1] = worldPt[1];
                        prevPt[2] = worldPt[2];
                    }
                }
                if (hasPrev) {
                    segs.add(prevPt[0]);
                    segs.add(prevPt[1]);
                    segs.add(prevPt[2]);
                    segs.add(firstPt[0]);
                    segs.add(firstPt[1]);
                    segs.add(firstPt[2]);
                }
            }
            if (segs.isEmpty()) {
                return null;
            }
            final float[] out = new float[segs.size()];
            for (int i = 0; i < segs.size(); i++) {
                out[i] = segs.get(i);
            }
            return out;
        } catch (Throwable t) {
            Log.w(TAG, "Failed to collect live plane outline overlay", t);
            return null;
        }
    }

    private void recomputeSectorsFromWalkAndKeyframesLocked(final float[] centerXZ) {
        final List<float[]> walkXZ = new ArrayList<>(walkRingPoses.size());
        for (int i = 0; i < walkRingPoses.size(); i++) {
            final WalkRingToeSolver.WalkPose wp = walkRingPoses.get(i);
            walkXZ.add(new float[] { wp.x, wp.z });
        }
        final List<KeyframeRecord> kfs = keyframeReservoir.snapshotPayloads();
        final List<float[]> kfXZ = new ArrayList<>(kfs.size());
        for (int i = 0; i < kfs.size(); i++) {
            final KeyframeRecord kf = kfs.get(i);
            kfXZ.add(new float[] { kf.tWc[0], kf.tWc[2] });
        }
        sectorsCovered = CapturePipelineHelper.computeWalkAndKeyframeCoverage(
            SECTOR_COUNT,
            walkXZ,
            kfXZ,
            centerXZ,
            sectorStates
        );
    }

    private static float[] buildWalkRingPolylineVerts(
        final List<WalkRingToeSolver.WalkPose> poses,
        final float groundY
    ) {
        if (poses == null || poses.size() < 2) {
            return null;
        }
        final float yLevel = (Float.isFinite(groundY) ? groundY : 0.0f) + 0.03f;
        final int segCount = poses.size() - 1;
        final float[] verts = new float[segCount * 6];
        int p = 0;
        for (int i = 0; i < segCount; i++) {
            final WalkRingToeSolver.WalkPose a = poses.get(i);
            final WalkRingToeSolver.WalkPose b = poses.get(i + 1);
            verts[p++] = a.x;
            verts[p++] = yLevel;
            verts[p++] = a.z;
            verts[p++] = b.x;
            verts[p++] = yLevel;
            verts[p++] = b.z;
        }
        return verts;
    }

    private static boolean shouldTriggerKeyframe(
        final float[] lastPos,
        final float[] lastFwdXZ,
        final float[] camPos,
        final float fwdX,
        final float fwdZ,
        final float stepThreshM
    ) {
        if (lastPos == null || lastFwdXZ == null) {
            return true;
        }
        final float distMoved = dist3D(camPos, lastPos);
        if (distMoved >= stepThreshM) {
            return true;
        }
        final float len = (float) Math.hypot(fwdX, fwdZ);
        if (len > 0.1f) {
            final float nx = fwdX / len;
            final float nz = fwdZ / len;
            final float dot = clamp(nx * lastFwdXZ[0] + nz * lastFwdXZ[1], -1.0f, 1.0f);
            final double yawDeltaDeg = Math.toDegrees(Math.acos(dot));
            if (yawDeltaDeg >= MIN_KF_YAW_DEG && distMoved >= 0.18f) {
                return true;
            }
        }
        return false;
    }

    private static final class DepthPollDispatch {
        final DepthSnapshot snap;
        final float[] camToWorld16;
        final float[] intr;

        DepthPollDispatch(final DepthSnapshot snap, final float[] camToWorld16, final float[] intr) {
            this.snap = snap;
            this.camToWorld16 = camToWorld16;
            this.intr = intr;
        }
    }

    private static final class BurstEvalOutcome {
        final boolean gyroBlocked;
        final boolean acquireSuccess;
        final boolean wasPrimaryAttempt;
        final double blurScore;
        final CapturePipelineHelper.BurstCandidate candidate;
        final String diagCode;
        final boolean diagIntMissing;

        BurstEvalOutcome(
            final boolean gyroBlocked,
            final boolean acquireSuccess,
            final boolean wasPrimaryAttempt,
            final double blurScore,
            final CapturePipelineHelper.BurstCandidate candidate,
            final String diagCode,
            final boolean diagIntMissing
        ) {
            this.gyroBlocked = gyroBlocked;
            this.acquireSuccess = acquireSuccess;
            this.wasPrimaryAttempt = wasPrimaryAttempt;
            this.blurScore = blurScore;
            this.candidate = candidate;
            this.diagCode = diagCode;
            this.diagIntMissing = diagIntMissing;
        }

        static BurstEvalOutcome gyroBlocked() {
            return new BurstEvalOutcome(true, false, false, -1.0, null, CapturePipelineHelper.DIAG_GYR, false);
        }
    }

    private BurstEvalOutcome evaluateBurstCandidateOffLock(
        final Frame frame,
        final Camera camera,
        final Pose camPose,
        final ArCoreCameraRenderer.GlFallbackFrame glFallback,
        final long nowMs,
        final boolean noBestCandidateYet,
        final double currentBestBlur
    ) {
        boolean acquiredPrimary = false;
        boolean primaryFailed = false;
        String failDiag = null;
        boolean diagIntMissing = false;

        try (Image camImg = frame.acquireCameraImage()) {
            if (camImg.getFormat() != ImageFormat.YUV_420_888) {
                primaryFailed = true;
                failDiag = CapturePipelineHelper.DIAG_FMT;
            } else {
                final int w = camImg.getWidth();
                final int h = camImg.getHeight();
                final Image.Plane[] planes = camImg.getPlanes();
                if (
                    planes == null || planes.length < 3 ||
                    planes[0] == null || planes[1] == null || planes[2] == null
                ) {
                    primaryFailed = true;
                    failDiag = CapturePipelineHelper.DIAG_ERR;
                } else {
                    final byte[] nv21 = CapturePipelineHelper.extractNv21FromPlanes(
                        planes[0].getBuffer(),
                        planes[0].getRowStride(),
                        planes[0].getPixelStride(),
                        planes[1].getBuffer(),
                        planes[1].getRowStride(),
                        planes[1].getPixelStride(),
                        planes[2].getBuffer(),
                        planes[2].getRowStride(),
                        planes[2].getPixelStride(),
                        w,
                        h
                    );
                    if (nv21 == null || nv21.length == 0) {
                        primaryFailed = true;
                        failDiag = CapturePipelineHelper.DIAG_ERR;
                    } else {
                        final double blurScore = CapturePipelineHelper.computeLaplacianVarianceFromY(nv21, w, h);
                        if (!Double.isFinite(blurScore) || blurScore < 0.0) {
                            primaryFailed = true;
                            failDiag = CapturePipelineHelper.DIAG_ERR;
                        } else {
                            acquiredPrimary = true;
                            if (noBestCandidateYet || blurScore > currentBestBlur) {
                                final byte[] lumaSmall = CapturePipelineHelper.downscaleLumaFromNv21(
                                    nv21, w, h, MVS_LUMA_W, MVS_LUMA_H
                                );
                                final float[] rWc = poseToRowMajorRotation3x3(camPose);
                                final float[] tWc = camPose.getTranslation();
                                final float[][] intrOut = new float[1][];
                                diagIntMissing = resolveCameraIntrinsicsWithFlag(camera, w, h, false, intrOut);
                                final CapturePipelineHelper.BurstCandidate cand =
                                    new CapturePipelineHelper.BurstCandidate(
                                        blurScore, nv21, lumaSmall, w, h,
                                        rWc, tWc, intrOut[0], frame.getTimestamp(),
                                        liveImuPitchDeg, liveImuRollDeg, false
                                    );
                                return new BurstEvalOutcome(
                                    false, true, true, blurScore,
                                    cand.isComplete() ? cand : null, null, diagIntMissing
                                );
                            }
                            return new BurstEvalOutcome(false, true, true, blurScore, null, null, false);
                        }
                    }
                }
            }
        } catch (NotYetAvailableException ignored) {
            primaryFailed = true;
            failDiag = CapturePipelineHelper.DIAG_NYA;
        } catch (Throwable t) {
            Log.w(TAG, "Failed to evaluate keyframe burst candidate", t);
            primaryFailed = true;
            failDiag = CapturePipelineHelper.DIAG_ERR;
        }

        // Anti-HAL MediaTek GL Readback fallback
        if (
            !acquiredPrimary &&
            glFallback != null &&
            glFallback.rgbaBytes != null &&
            glFallback.width > 0 &&
            glFallback.height > 0
        ) {
            try {
                final int w = glFallback.width;
                final int h = glFallback.height;
                final byte[] nv21 = CapturePipelineHelper.rgbToNv21(glFallback.rgbaBytes, w, h);
                if (nv21 != null && nv21.length > 0) {
                    final double blurScore = CapturePipelineHelper.computeLaplacianVarianceFromY(nv21, w, h);
                    if (Double.isFinite(blurScore) && blurScore >= 0.0 && (noBestCandidateYet || blurScore > currentBestBlur)) {
                        final byte[] lumaSmall = CapturePipelineHelper.downscaleLumaFromNv21(
                            nv21, w, h, MVS_LUMA_W, MVS_LUMA_H
                        );
                        final Pose rawGlPose = camera.getDisplayOrientedPose();
                        final Pose glPose = rawGlPose != null ? rawGlPose : camPose;
                        final float[] rWc = poseToRowMajorRotation3x3(glPose);
                        final float[] tWc = glPose.getTranslation();
                        final float[] projIntr = ArCoreCameraRenderer.deriveIntrinsicsForGlFallback(camera, glFallback);
                        final float[] intr;
                        if (projIntr != null) {
                            intr = projIntr;
                        } else {
                            final float[][] intrOut = new float[1][];
                            diagIntMissing = resolveCameraIntrinsicsWithFlag(camera, w, h, true, intrOut);
                            intr = intrOut[0];
                        }
                        final CapturePipelineHelper.BurstCandidate cand =
                            new CapturePipelineHelper.BurstCandidate(
                                blurScore, nv21, lumaSmall, w, h,
                                rWc, tWc, intr, frame.getTimestamp(),
                                liveImuPitchDeg, liveImuRollDeg, true
                            );
                        if (cand.isComplete()) {
                            return new BurstEvalOutcome(
                                false, true, false, blurScore, cand, CapturePipelineHelper.DIAG_GLF, diagIntMissing
                            );
                        }
                    }
                }
            } catch (Throwable t) {
                Log.w(TAG, "Failed to process GL fallback keyframe candidate", t);
            }
        }

        return new BurstEvalOutcome(false, false, primaryFailed, -1.0, null, failDiag, diagIntMissing);
    }

    private float[] resolveCameraIntrinsics(
        final Camera camera,
        final int targetW,
        final int targetH,
        final boolean preferTexture
    ) {
        final float[][] out = new float[1][];
        resolveCameraIntrinsicsWithFlag(camera, targetW, targetH, preferTexture, out);
        return out[0];
    }

    private boolean resolveCameraIntrinsicsWithFlag(
        final Camera camera,
        final int targetW,
        final int targetH,
        final boolean preferTexture,
        final float[][] outIntrinsics
    ) {
        float[] imgFocal = null;
        float[] imgPrincipal = null;
        int[] imgDims = null;
        float[] texFocal = null;
        float[] texPrincipal = null;
        int[] texDims = null;

        try {
            final CameraIntrinsics imgIntr = camera.getImageIntrinsics();
            if (imgIntr != null) {
                imgFocal = imgIntr.getFocalLength();
                imgPrincipal = imgIntr.getPrincipalPoint();
                imgDims = imgIntr.getImageDimensions();
            }
        } catch (Throwable ignored) {
        }
        try {
            final CameraIntrinsics texIntr = camera.getTextureIntrinsics();
            if (texIntr != null) {
                texFocal = texIntr.getFocalLength();
                texPrincipal = texIntr.getPrincipalPoint();
                texDims = texIntr.getImageDimensions();
            }
        } catch (Throwable ignored) {
        }

        final int[] primaryDims = preferTexture ? texDims : imgDims;
        final boolean missingPrimary =
            primaryDims == null || primaryDims.length < 2 || primaryDims[0] <= 0 || primaryDims[1] <= 0;

        outIntrinsics[0] = preferTexture
            ? CapturePipelineHelper.resolveSafeIntrinsics(
                texFocal, texPrincipal, texDims,
                imgFocal, imgPrincipal, imgDims,
                targetW, targetH
            )
            : CapturePipelineHelper.resolveSafeIntrinsics(
                imgFocal, imgPrincipal, imgDims,
                texFocal, texPrincipal, texDims,
                targetW, targetH
            );
        return missingPrimary;
    }

    private boolean commitBestBurstKeyframeLocked(
        final int sector,
        final double angleDeg,
        final float[] centerXZ,
        final DepthPollDispatch alreadyPolledDepth
    ) {
        final CapturePipelineHelper.BurstCandidate winner = burstState.consumeCommittedCandidate();
        if (winner == null || !winner.isComplete()) {
            return false;
        }

        final int kfIndex = nextKeyframeIndex++;
        final File photoFile = new File(
            getCacheDir(),
            String.format(Locale.US, "minreport_%s_kf_%03d.webp", scanId, kfIndex)
        );

        // Compute scaled intrinsics matching the saved unrotated WebP dimensions
        final float outScale = Math.min(1.0f, MAX_PHOTO_DIMENSION_PX / (float) Math.max(winner.width, winner.height));
        final int outW = Math.max(1, Math.round(winner.width * outScale));
        final int outH = Math.max(1, Math.round(winner.height * outScale));
        final float fxOut = winner.intr[0] * (outW / (float) winner.width);
        final float fyOut = winner.intr[1] * (outH / (float) winner.height);
        final float cxOut = winner.intr[2] * (outW / (float) winner.width);
        final float cyOut = winner.intr[3] * (outH / (float) winner.height);

        final int displayRotDeg = winner.fromGlFallback
            ? 0
            : (rearSensorOrientation - (renderer != null ? renderer.getDisplayRotationDegrees() : 90) + 360) % 360;

        final KeyframeRecord rec = new KeyframeRecord(
            kfIndex,
            round1(angleDeg),
            round1(winner.blurScore),
            photoFile.getAbsolutePath(),
            displayRotDeg,
            winner.timestampNs,
            round1f(winner.pitchDeg),
            round1f(winner.rollDeg),
            winner.rWc,
            winner.tWc,
            fxOut, fyOut, cxOut, cyOut,
            outW, outH,
            winner.nv21.length
        );

        final CapturePipelineHelper.KeyframeReservoirSampler.OfferResult<KeyframeRecord> offer =
            keyframeReservoir.offer(rec, rec.tWc[0], rec.tWc[2], rec.blurScore, centerXZ);
        if (!offer.accepted) {
            return false;
        }

        lastKfPos = Arrays.copyOf(winner.tWc, 3);
        final float fxDir = -winner.rWc[2];
        final float fzDir = -winner.rWc[8];
        final float fLen = (float) Math.hypot(fxDir, fzDir);
        lastKfFwdXZ = fLen > 1e-4f ? new float[] { fxDir / fLen, fzDir / fLen } : new float[] { 0.0f, -1.0f };

        // 1. Delete evicted WebP off-thread if reservoir replaced an older redundant slot
        final KeyframeRecord evictedRec = offer.evicted;
        if (ioExecutor != null && !ioExecutor.isShutdown()) {
            if (evictedRec != null) {
                final File evictedFile = new File(evictedRec.photoPath);
                ioExecutor.execute(() -> {
                    try {
                        if (evictedFile.exists()) {
                            evictedFile.delete();
                        }
                    } catch (Throwable ignored) {
                    }
                });
            }
            // Save UNROTATED WebP off-thread + compute CAS sha256 & savingsPct
            final byte[] nv21Copy = winner.nv21;
            final int srcW = winner.width;
            final int srcH = winner.height;
            ioExecutor.execute(() -> saveUnrotatedWebpWithCasStats(nv21Copy, srcW, srcH, outW, outH, photoFile, rec));
        }

        // 2. Evict stale MVS keyframe if replaced + feed 4:3 luma into incremental FAST+rBRIEF VIO triangulation
        final float mvsScaleX = MVS_LUMA_W / (float) winner.width;
        final float mvsScaleY = MVS_LUMA_H / (float) winner.height;
        final OfflineVioMvsEngine.KeyframeFrame mvsKf = new OfflineVioMvsEngine.KeyframeFrame(
            kfIndex,
            MVS_LUMA_W,
            MVS_LUMA_H,
            winner.lumaSmall,
            winner.intr[0] * mvsScaleX,
            winner.intr[1] * mvsScaleY,
            winner.intr[2] * mvsScaleX,
            winner.intr[3] * mvsScaleY,
            winner.rWc,
            winner.tWc,
            winner.timestampNs
        );
        if (visionExecutor != null && !visionExecutor.isShutdown()) {
            visionExecutor.execute(() -> {
                if (evictedRec != null) {
                    offlineEngine.evictKeyframeByIndex(evictedRec.index);
                }
                try {
                    offlineEngine.ingestKeyframeIncremental(mvsKf);
                } catch (Throwable t) {
                    Log.e(TAG, "Incremental VIO keyframe ingest failed for kf=" + kfIndex, t);
                }
            });
        }
        return true;
    }

    private void maybeScheduleLiveOverlayRefreshLocked(final long nowMs) {
        if (nowMs - lastLiveOverlaySolveAtMs < 650L || !liveOverlayBusy.compareAndSet(false, true)) {
            return;
        }
        lastLiveOverlaySolveAtMs = nowMs;
        final List<WalkRingToeSolver.WalkPose> walkSnap = new ArrayList<>(walkRingPoses);
        final List<float[]> groundSnap;
        synchronized (groundAggLock) {
            groundSnap = groundCellAggregator.snapshotTrimmedMedians();
        }
        final boolean anchorSnap = hasScaleAnchor;
        final float[] targetAnchorXZSnap = pinnedTargetXyz != null
            ? new float[] { pinnedTargetXyz[0], pinnedTargetXyz[2] }
            : null;

        if (visionExecutor != null && !visionExecutor.isShutdown()) {
            visionExecutor.execute(() -> {
                try {
                    final List<float[]> pts = offlineEngine.getIncrementalPointsSnapshot();
                    pts.addAll(spatialVoxelCloud.snapshotMetrologyPoints());

                    if (pts.size() >= 20) {
                        final WalkRingToeSolver.MetrologyResult liveRes = WalkRingToeSolver.solve(
                            pts,
                            walkSnap,
                            groundSnap,
                            anchorSnap,
                            -1.0,
                            targetAnchorXZSnap
                        );
                        if (liveRes.liveOverlay != null && renderer != null) {
                            renderer.updateLiveOverlay(liveRes.liveOverlay);
                        }
                        synchronized (stateLock) {
                            liveEstDiameterM = (float) Math.max(liveRes.dimA, liveRes.dimB);
                            liveEstHeightM = (float) liveRes.dimH;
                            liveEstVolumeM3 = (float) liveRes.volumeM3;
                        }
                    }
                } catch (Throwable t) {
                    Log.w(TAG, "Live 3D overlay solve failed", t);
                } finally {
                    liveOverlayBusy.set(false);
                }
            });
        } else {
            liveOverlayBusy.set(false);
        }
    }

    private List<float[]> collectFilteredGroundPlanesOffLock(final Session activeSession, final float maxAllowedY) {
        if (activeSession == null) {
            return null;
        }
        try {
            final List<float[]> out = new ArrayList<>(32);
            final float[] localPt = new float[3];
            final float[] worldPt = new float[3];
            for (Plane plane : activeSession.getAllTrackables(Plane.class)) {
                if (
                    plane.getTrackingState() != TrackingState.TRACKING ||
                    plane.getSubsumedBy() != null ||
                    plane.getType() != Plane.Type.HORIZONTAL_UPWARD_FACING
                ) {
                    continue;
                }
                final Pose centerPose = plane.getCenterPose();
                if (centerPose == null) {
                    continue;
                }
                final float[] cp = centerPose.getTranslation();
                if (cp[1] <= maxAllowedY) {
                    out.add(new float[] { cp[0], cp[1], cp[2] });
                }
                final FloatBuffer poly = plane.getPolygon();
                final int limit = poly != null ? poly.limit() : 0;
                for (int i = 0; i + 1 < limit; i += 2) {
                    localPt[0] = poly.get(i);
                    localPt[1] = 0.0f;
                    localPt[2] = poly.get(i + 1);
                    centerPose.transformPoint(localPt, 0, worldPt, 0);
                    if (worldPt[1] <= maxAllowedY) {
                        out.add(new float[] { worldPt[0], worldPt[1], worldPt[2] });
                    }
                }
            }
            return out;
        } catch (Throwable t) {
            Log.w(TAG, "Ground plane sample failed", t);
            return null;
        }
    }

    private void finalizeAndReturnScanAsync() {
        final Runnable finalizeTask = () -> {
            try {
                // Wait for pending keyframe WebP writes and incremental triangulations off Main Thread
                if (ioExecutor != null && !ioExecutor.isShutdown()) {
                    ioExecutor.shutdown();
                    ioExecutor.awaitTermination(6, TimeUnit.SECONDS);
                }
                if (visionExecutor != null && !visionExecutor.isShutdown()) {
                    visionExecutor.shutdown();
                    visionExecutor.awaitTermination(4, TimeUnit.SECONDS);
                }

                final List<WalkRingToeSolver.WalkPose> walkSnap;
                final List<float[]> groundSnap;
                final List<float[]> voxelSnap;
                final List<KeyframeRecord> kfSnap;
                final int coveredSnap;
                final int blurSnap;
                final boolean anchorSnap;
                final int depthCountSnap;
                final float[] pinnedTargetSnap;
                final String targetAnchorSourceSnap;
                synchronized (groundAggLock) {
                    groundSnap = groundCellAggregator.snapshotTrimmedMedians();
                }
                voxelSnap = spatialVoxelCloud.snapshotMetrologyPoints();
                synchronized (stateLock) {
                    walkSnap = new ArrayList<>(walkRingPoses);
                    kfSnap = keyframeReservoir.snapshotPayloads();
                    coveredSnap = sectorsCovered;
                    blurSnap = rejectedBlurCount;
                    anchorSnap = hasScaleAnchor;
                    depthCountSnap = depthSamplesCollectedCount;
                    pinnedTargetSnap = pinnedTargetXyz != null ? Arrays.copyOf(pinnedTargetXyz, 3) : null;
                    targetAnchorSourceSnap = targetAnchorSource;
                }
                final float[] targetAnchorXZSnap = pinnedTargetSnap != null
                    ? new float[] { pinnedTargetSnap[0], pinnedTargetSnap[2] }
                    : null;

                final boolean thermalDegraded = isThermallyThrottled();
                final OfflineVioMvsEngine.EngineOutput engineOut = offlineEngine.solveFullOffline(
                    walkSnap,
                    groundSnap,
                    voxelSnap,
                    anchorSnap,
                    thermalDegraded,
                    targetAnchorXZSnap
                );

                // Sample 3x3 median RGB per active cell of previewMesh from the most frontal keyframe (dem_grid_v2)
                final String previewRgbB64 = (engineOut.metrology != null && engineOut.metrology.previewMesh != null)
                    ? samplePreviewMeshRgbB64(engineOut.metrology.previewMesh, kfSnap)
                    : null;

                final JSONObject payload = buildScanResultJsonV2(
                    engineOut,
                    walkSnap,
                    voxelSnap,
                    kfSnap,
                    coveredSnap,
                    blurSnap,
                    depthCountSnap,
                    previewRgbB64,
                    pinnedTargetSnap,
                    targetAnchorSourceSnap
                );

                final String resultJsonText = payload.toString();
                final byte[] resultJsonBytes = resultJsonText.getBytes(StandardCharsets.UTF_8);

                // LMK-proof persistence in filesDir (survives process kill across Activity boundary)
                try {
                    MinreportSpatialScannerPlugin.ScanRecoveryStore.writeAtomic(getFilesDir(), resultJsonText);
                } catch (Throwable recoveryErr) {
                    Log.w(TAG, "Failed to persist LMK recovery scan payload", recoveryErr);
                }

                final File resultFile = new File(getCacheDir(), scanId + "_result.json");
                try (FileOutputStream fos = new FileOutputStream(resultFile)) {
                    fos.write(resultJsonBytes);
                    fos.flush();
                }

                mainHandler.post(() -> {
                    final Intent resultIntent = new Intent();
                    resultIntent.putExtra(EXTRA_RESULT_FILE_PATH, resultFile.getAbsolutePath());
                    setResult(RESULT_OK, resultIntent);
                    finish();
                });
            } catch (Throwable t) {
                Log.e(TAG, "Failed to finalize spatial scan", t);
                final String msg = t.getMessage() != null ? t.getMessage() : "Spatial scan finalization failed";
                mainHandler.post(() -> finishWithError("SCAN_FINALIZE_FAILED", msg));
            }
        };

        if (finalizeExecutor != null && !finalizeExecutor.isShutdown()) {
            finalizeExecutor.execute(finalizeTask);
        } else {
            new Thread(finalizeTask, "minreport-finalize").start();
        }
    }

    private boolean isThermallyThrottled() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                final PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    return pm.getCurrentThermalStatus() >= PowerManager.THERMAL_STATUS_MODERATE;
                }
            } catch (Exception ignored) {
            }
        }
        return false;
    }

    private JSONObject buildScanResultJsonV2(
        final OfflineVioMvsEngine.EngineOutput engineOut,
        final List<WalkRingToeSolver.WalkPose> walkSnap,
        final List<float[]> voxelSnap,
        final List<KeyframeRecord> kfSnap,
        final int covered,
        final int blurRejected,
        final int depthSamplesCount,
        final String previewRgbB64,
        final float[] pinnedTargetSnap,
        final String targetAnchorSourceSnap
    ) throws Exception {
        final WalkRingToeSolver.MetrologyResult m = engineOut.metrology;
        final JSONObject root = new JSONObject();

        final String manufacturer = Build.MANUFACTURER != null ? Build.MANUFACTURER : "";
        final String model = Build.MODEL != null ? Build.MODEL : "";
        final String deviceModel = (manufacturer + " " + model).trim();
        final double coveragePct = round1((covered / (double) SECTOR_COUNT) * 100.0);

        // Legacy fields preserved 100% for backwards compatibility
        root.put("cancelled", false);
        root.put("scanId", scanId);
        root.put("deviceModel", deviceModel);
        root.put("depthMode", configuredDepthMode);
        root.put("roiRadiusM", round3(m.roiRadiusM));
        root.put("sectorsTotal", SECTOR_COUNT);
        root.put("sectorsCovered", covered);
        root.put("coveragePct", coveragePct);
        root.put("keyframeCount", Math.max(1, kfSnap.size()));
        root.put("loopClosed", m.loopClosed);
        root.put("rejectedBlurCount", blurRejected);

        // V2 engine metadata
        root.put("scannerEngineVersion", SCANNER_ENGINE_VERSION);
        root.put("orientationMode", "sensorLandscape");
        root.put("hasHardwareDepthSensor", hasHardwareDepthSensor);
        root.put("captureImuPitchDeg", round1(computeMedianKeyframePitchDeg(kfSnap, liveImuPitchDeg)));

        // Optional stored calibration metadata (without pre-scaling coordinates)
        final SharedPreferences calPrefs = getSharedPreferences(PREFS_CALIBRATION_NAME, Context.MODE_PRIVATE);
        final boolean hasCal = calPrefs.getBoolean("calibrated", false);
        final float calScale = calPrefs.getFloat("scaleFactor", 1.0f);
        if (hasCal && calScale >= MIN_SCALE_FACTOR && calScale <= MAX_SCALE_FACTOR) {
            root.put("calibrationScaleFactor", round4(calScale));
            root.put("calibrationPlaneNoiseRmsM", round4(calPrefs.getFloat("planeNoiseRmsM", 0.0f)));
            root.put("deviceCalibratedAt", calPrefs.getLong("calibratedAt", 0L));
        }

        final JSONObject anchorJson = new JSONObject();
        anchorJson.put("x", round3(m.anchorX));
        anchorJson.put("y", round3(m.anchorY));
        anchorJson.put("z", round3(m.anchorZ));
        root.put("anchorCenter", anchorJson);

        if (pinnedTargetSnap != null && pinnedTargetSnap.length >= 3) {
            final JSONObject targetAnchorJson = new JSONObject();
            targetAnchorJson.put("x", round3(pinnedTargetSnap[0]));
            targetAnchorJson.put("y", round3(pinnedTargetSnap[1]));
            targetAnchorJson.put("z", round3(pinnedTargetSnap[2]));
            if (targetAnchorSourceSnap != null && !targetAnchorSourceSnap.isEmpty()) {
                targetAnchorJson.put("source", targetAnchorSourceSnap);
            }
            root.put("targetAnchor", targetAnchorJson);
        }

        final List<float[]> exportPoints = (m.preSegmentationPointsM != null && !m.preSegmentationPointsM.isEmpty())
            ? m.preSegmentationPointsM
            : WalkRingToeSolver.buildPreSegmentationExportCloud(voxelSnap, walkSnap, m.filteredGroundM, 8000);
        final JSONArray pointsArr = new JSONArray();
        for (float[] p : exportPoints) {
            final JSONArray pt = new JSONArray();
            pt.put(round3(p[0]));
            pt.put(round3(p[1]));
            pt.put(round3(p[2]));
            pointsArr.put(pt);
        }
        root.put("pointsM", pointsArr);

        final JSONArray groundArr = new JSONArray();
        for (float[] g : m.filteredGroundM) {
            final JSONArray pt = new JSONArray();
            pt.put(round3(g[0]));
            pt.put(round3(g[1]));
            pt.put(round3(g[2]));
            groundArr.put(pt);
        }
        root.put("groundSamplesM", groundArr);

        // Walk-ring trajectory poses
        final JSONArray walkArr = new JSONArray();
        for (WalkRingToeSolver.WalkPose wp : walkSnap) {
            final JSONObject wj = new JSONObject();
            wj.put("x", round3(wp.x));
            wj.put("y", round3(wp.y));
            wj.put("z", round3(wp.z));
            wj.put("fx", round4(wp.fwdX));
            wj.put("fy", round4(wp.fwdY));
            wj.put("fz", round4(wp.fwdZ));
            wj.put("ts", wp.timestampNs);
            walkArr.put(wj);
        }
        root.put("walkRingPoses", walkArr);

        // Legacy keyframes + full V2 unrotated WebP keyframes with SE(3) + intrinsics + CAS stats.
        // Place the 4 angularly balanced perimeter quadrants (0 / 90 / 180 / 270 deg around centroid)
        // at indices [0..3] so cover + perimeter gallery use 4 distinct sides while preserving ALL
        // keyframes 100% intact for photogrammetry.
        final List<KeyframeRecord> validKfs = new ArrayList<>(kfSnap.size());
        for (KeyframeRecord rec : kfSnap) {
            final File photoFile = new File(rec.photoPath);
            if (photoFile.exists() && photoFile.length() > 0L) {
                validKfs.add(rec);
            }
        }
        final List<KeyframeRecord> orderedKfs = orderKeyframesForPerimeterQuadrants(
            validKfs,
            m.anchorX,
            m.anchorZ
        );
        final float[] finalCenterXZ = new float[] { m.anchorX, m.anchorZ };

        final JSONArray kfLegacyArr = new JSONArray();
        final JSONArray kfV2Arr = new JSONArray();
        final JSONArray perimeterPathsArr = new JSONArray();
        for (int outIdx = 0; outIdx < orderedKfs.size(); outIdx++) {
            final KeyframeRecord rec = orderedKfs.get(outIdx);
            final File photoFile = new File(rec.photoPath);
            final double azimuthDeg = round1(computeSectorAngleDeg(rec.tWc, finalCenterXZ));
            if (outIdx < 4) {
                perimeterPathsArr.put(rec.photoPath);
            }
            final JSONObject legacyObj = new JSONObject();
            legacyObj.put("index", rec.index);
            legacyObj.put("angleDeg", azimuthDeg);
            legacyObj.put("blurScore", rec.blurScore);
            legacyObj.put("photoPath", rec.photoPath);
            kfLegacyArr.put(legacyObj);

            final JSONObject v2Obj = new JSONObject();
            v2Obj.put("index", rec.index);
            v2Obj.put("angleDeg", azimuthDeg);
            v2Obj.put("blurScore", rec.blurScore);
            v2Obj.put("photoPath", rec.photoPath);
            v2Obj.put("mimeType", "image/webp");
            v2Obj.put("displayRotationDeg", rec.displayRotationDeg);
            v2Obj.put("timestampNs", rec.timestampNs);
            v2Obj.put("imuPitchDeg", rec.imuPitchDeg);
            v2Obj.put("imuRollDeg", rec.imuRollDeg);
            v2Obj.put("originalBytes", rec.originalBytes);
            v2Obj.put("optimizedBytes", rec.optimizedBytes > 0 ? rec.optimizedBytes : (int) photoFile.length());
            v2Obj.put("savingsPct", round1(rec.savingsPct));
            if (rec.sha256 != null) {
                v2Obj.put("sha256", rec.sha256);
            }

            final JSONObject poseObj = new JSONObject();
            final JSONArray rArr = new JSONArray();
            for (float rv : rec.rWc) rArr.put(round5(rv));
            final JSONArray tArr = new JSONArray();
            for (float tv : rec.tWc) tArr.put(round4(tv));
            poseObj.put("r", rArr);
            poseObj.put("t", tArr);
            v2Obj.put("poseSE3", poseObj);

            final JSONObject intrObj = new JSONObject();
            intrObj.put("fx", round2(rec.fx));
            intrObj.put("fy", round2(rec.fy));
            intrObj.put("cx", round2(rec.cx));
            intrObj.put("cy", round2(rec.cy));
            intrObj.put("width", rec.imgWidth);
            intrObj.put("height", rec.imgHeight);
            v2Obj.put("intrinsics", intrObj);

            kfV2Arr.put(v2Obj);
        }
        if (perimeterPathsArr.length() > 0) {
            root.put("photoPath", perimeterPathsArr.getString(0));
            root.put("perimeterPhotoPaths", perimeterPathsArr);
        }
        root.put("keyframes", kfLegacyArr);
        root.put("keyframesV2", kfV2Arr);

        // V2 In-Situ Offline Metrology block (aligned with Frontend + Backend CaptureSessionPackageV2)
        final JSONObject metObj = new JSONObject();
        metObj.put("volumeM3", round3(m.volumeM3));
        metObj.put("footprintAreaM2", round3(m.footprintAreaM2));
        metObj.put("baseLengthM", round2(m.dimA));
        metObj.put("baseWidthM", round2(m.dimB));
        metObj.put("heightMaxM", round2(m.dimH));
        final JSONObject dimsObj = new JSONObject();
        dimsObj.put("a", round2(m.dimA));
        dimsObj.put("b", round2(m.dimB));
        dimsObj.put("h", round2(m.dimH));
        metObj.put("dimensionsM", dimsObj);
        metObj.put("groundSlopeDeg", round2(m.groundSlopeDeg));
        final JSONObject metGroundPlane = new JSONObject();
        metGroundPlane.put("a", round5(m.planeA));
        metGroundPlane.put("b", round5(m.planeB));
        metGroundPlane.put("d", round4(m.planeD));
        metGroundPlane.put("slopeDeg", round2(m.groundSlopeDeg));
        metGroundPlane.put("toeScore", round1(m.toeScore));
        metObj.put("groundPlane", metGroundPlane);
        metObj.put("slopeAngleAvgDeg", round2(m.slopeAngleAvgDeg));
        metObj.put("slopeProfile", m.slopeProfile);
        metObj.put("sigmaGroundM", round4(m.sigmaGroundM));
        metObj.put("toeScore", round1(m.toeScore));
        metObj.put("coveragePct", coveragePct);
        metObj.put("sectorsCovered", covered);
        metObj.put("loopClosed", m.loopClosed);
        metObj.put("computedAt", System.currentTimeMillis());
        metObj.put("occludedVolumePct", round1(m.occludedVolumePct));
        metObj.put("zeroCellsInside", m.zeroCellsInside);
        metObj.put("loopDriftPct", round2(m.loopDriftPct));
        metObj.put("planeMismatchDeg", round2(m.planeMismatchDeg));
        metObj.put("uncertaintyPct", round1(m.uncertaintyPct));
        metObj.put("metrologyGrade", m.metrologyGrade);
        metObj.put("wallConfinement", m.wallConfinement);
        metObj.put("observedCells", m.observedCells);
        metObj.put("totalFootprintCells", m.totalFootprintCells);
        metObj.put("densePointsCount", m.densePointsCount);
        metObj.put("sparseTriangulatedCount", engineOut.sparseTriangulatedCount);
        metObj.put("denseMvsCount", engineOut.denseMvsCount);
        metObj.put("depthSamplesCount", depthSamplesCount);
        metObj.put("computeMs", engineOut.computeMs);
        metObj.put("thermalDegraded", engineOut.thermalDegraded);
        root.put("inSituMetrology", metObj);
        root.put("slopeProfile", m.slopeProfile);
        root.put("sigmaGroundM", round4(m.sigmaGroundM));
        root.put("depthSamplesCount", depthSamplesCount);

        // V2 Compact Local Preview Mesh (< 60 KB dem_grid_v1 or photorealistic dem_grid_v2 with rgbB64)
        if (m.previewMesh != null) {
            final WalkRingToeSolver.LocalPreviewMesh pm =
                (previewRgbB64 != null && !previewRgbB64.isEmpty())
                    ? m.previewMesh.withRgbB64(previewRgbB64)
                    : m.previewMesh;
            final JSONObject meshObj = new JSONObject();
            meshObj.put("format", pm.format);
            meshObj.put("originX", round3(pm.originX));
            meshObj.put("originZ", round3(pm.originZ));
            meshObj.put("cellSizeM", round3(pm.cellSizeM));
            meshObj.put("cols", pm.cols);
            meshObj.put("rows", pm.rows);
            meshObj.put("nx", pm.cols);
            meshObj.put("nz", pm.rows);
            final JSONObject meshGroundPlane = new JSONObject();
            meshGroundPlane.put("a", round5(pm.planeA));
            meshGroundPlane.put("b", round5(pm.planeB));
            meshGroundPlane.put("d", round4(pm.planeD));
            meshObj.put("groundPlane", meshGroundPlane);
            meshObj.put("groundSlopeDeg", round2(pm.groundSlopeDeg));
            meshObj.put("volumeM3", round3(pm.volumeM3));
            meshObj.put("maxHeightM", round3(pm.maxHeightM));

            final JSONArray hArr = new JSONArray();
            for (float hv : pm.heightsM) hArr.put(round3(hv));
            meshObj.put("heightsM", hArr);

            final JSONArray obsArr = new JSONArray();
            for (byte ov : pm.observedMask) obsArr.put(ov != 0 ? 1 : 0);
            meshObj.put("observedMask", obsArr);

            final JSONArray confArr = new JSONArray();
            for (byte cv : pm.confidenceMask) confArr.put(cv & 0xFF);
            meshObj.put("confidenceMask", confArr);

            if (pm.rgbB64 != null && !pm.rgbB64.isEmpty()) {
                meshObj.put("rgbB64", pm.rgbB64);
            }

            root.put("localPreviewMesh", meshObj);
        }

        return root;
    }

    private static float[] buildWorldToCamColMajor16(final float[] rWcRowMajor9, final float[] tWc3) {
        final float tx = -(rWcRowMajor9[0] * tWc3[0] + rWcRowMajor9[3] * tWc3[1] + rWcRowMajor9[6] * tWc3[2]);
        final float ty = -(rWcRowMajor9[1] * tWc3[0] + rWcRowMajor9[4] * tWc3[1] + rWcRowMajor9[7] * tWc3[2]);
        final float tz = -(rWcRowMajor9[2] * tWc3[0] + rWcRowMajor9[5] * tWc3[1] + rWcRowMajor9[8] * tWc3[2]);
        return new float[] {
            rWcRowMajor9[0], rWcRowMajor9[1], rWcRowMajor9[2], 0.0f,
            rWcRowMajor9[3], rWcRowMajor9[4], rWcRowMajor9[5], 0.0f,
            rWcRowMajor9[6], rWcRowMajor9[7], rWcRowMajor9[8], 0.0f,
            tx, ty, tz, 1.0f
        };
    }

    /**
     * Samples the 3x3 median RGB color for each active cell of previewMesh by projecting
     * (wx, planeY + h, wz) onto the most frontal saved keyframe in kfSnap, returning raw Base64
     * (NO_WRAP, no data: prefix) of cols * rows * 3 RGB bytes for dem_grid_v2 vertex coloring.
     */
    private static String samplePreviewMeshRgbB64(
        final WalkRingToeSolver.LocalPreviewMesh pm,
        final List<KeyframeRecord> kfSnap
    ) {
        if (
            pm == null ||
            pm.cols <= 0 ||
            pm.rows <= 0 ||
            pm.heightsM == null ||
            pm.heightsM.length < pm.cols * pm.rows ||
            kfSnap == null ||
            kfSnap.isEmpty()
        ) {
            return null;
        }

        final int maxLoadedKfs = 16;
        final int kfCount = kfSnap.size();
        final int kfStep = Math.max(1, (kfCount + maxLoadedKfs - 1) / maxLoadedKfs);

        final List<KeyframeRecord> candidateRecs = new ArrayList<>(maxLoadedKfs);
        final List<Integer> candidateSampleSizes = new ArrayList<>(maxLoadedKfs);
        final List<int[]> kfDims = new ArrayList<>(maxLoadedKfs);
        final List<float[]> kfIntr = new ArrayList<>(maxLoadedKfs);
        final List<float[]> kfW2C = new ArrayList<>(maxLoadedKfs);
        final List<float[]> kfCamPos = new ArrayList<>(maxLoadedKfs);

        try {
            // Phase 1: Metadata-only bounds inspection (0 Bitmaps allocated in RAM)
            for (int i = 0; i < kfCount; i += kfStep) {
                final KeyframeRecord rec = kfSnap.get(i);
                if (rec == null || rec.photoPath == null || rec.imgWidth <= 0 || rec.imgHeight <= 0) {
                    continue;
                }
                final File f = new File(rec.photoPath);
                if (!f.exists() || f.length() <= 0L) {
                    continue;
                }
                final BitmapFactory.Options boundsOpts = new BitmapFactory.Options();
                boundsOpts.inJustDecodeBounds = true;
                BitmapFactory.decodeFile(rec.photoPath, boundsOpts);
                if (boundsOpts.outWidth <= 0 || boundsOpts.outHeight <= 0) {
                    continue;
                }
                final int maxDim = Math.max(boundsOpts.outWidth, boundsOpts.outHeight);
                final int sampleSize = maxDim < 640 ? 2 : 4;
                final int estBw = Math.max(1, boundsOpts.outWidth / sampleSize);
                final int estBh = Math.max(1, boundsOpts.outHeight / sampleSize);
                if (estBw < 6 || estBh < 6) {
                    continue;
                }

                candidateRecs.add(rec);
                candidateSampleSizes.add(sampleSize);
                kfDims.add(new int[] { estBw, estBh });

                final float sx = estBw / (float) rec.imgWidth;
                final float sy = estBh / (float) rec.imgHeight;
                kfIntr.add(new float[] { rec.fx * sx, rec.fy * sy, rec.cx * sx, rec.cy * sy });
                kfW2C.add(buildWorldToCamColMajor16(rec.rWc, rec.tWc));
                kfCamPos.add(rec.tWc);
            }

            final int loadedCount = candidateRecs.size();
            if (loadedCount == 0) {
                return null;
            }

            final int cols = pm.cols;
            final int rows = pm.rows;
            final int nCells = cols * rows;
            final byte[] rgbBytes = new byte[nCells * 3];
            final int[] cellBestKf = new int[nCells];
            Arrays.fill(cellBestKf, -1);
            final float[] cellBestUNorm = new float[nCells];
            final float[] cellBestVNorm = new float[nCells];
            final int[] assignedCounts = new int[loadedCount];

            final float twoCell = 2.0f * Math.max(0.01f, pm.cellSizeM);

            for (int r = 0; r < rows; r++) {
                final float wz = pm.originZ + (r + 0.5f) * pm.cellSizeM;
                final int rowOff = r * cols;
                for (int c = 0; c < cols; c++) {
                    final int idx = rowOff + c;
                    final float h = pm.heightsM[idx];
                    final boolean active =
                        (Float.isFinite(h) && h > 0.005f) ||
                        (pm.observedMask != null && idx < pm.observedMask.length && pm.observedMask[idx] != 0);
                    if (!active) {
                        continue;
                    }

                    // Neutral fallback for active cell until sampled from its best frontal keyframe
                    final int outOff = idx * 3;
                    rgbBytes[outOff] = (byte) 140;
                    rgbBytes[outOff + 1] = (byte) 146;
                    rgbBytes[outOff + 2] = (byte) 156;

                    final float wx = pm.originX + (c + 0.5f) * pm.cellSizeM;
                    final float planeY = (float) (pm.planeA * wx + pm.planeB * wz + pm.planeD);
                    final float wy = planeY + Math.max(0.0f, Float.isFinite(h) ? h : 0.0f);

                    // Estimate local surface normal from DEM neighbors for frontality selection
                    final float hL = (c > 0 && Float.isFinite(pm.heightsM[idx - 1])) ? Math.max(0.0f, pm.heightsM[idx - 1]) : 0.0f;
                    final float hR = (c + 1 < cols && Float.isFinite(pm.heightsM[idx + 1])) ? Math.max(0.0f, pm.heightsM[idx + 1]) : 0.0f;
                    final float hU = (r > 0 && Float.isFinite(pm.heightsM[idx - cols])) ? Math.max(0.0f, pm.heightsM[idx - cols]) : 0.0f;
                    final float hD = (r + 1 < rows && Float.isFinite(pm.heightsM[idx + cols])) ? Math.max(0.0f, pm.heightsM[idx + cols]) : 0.0f;
                    float nx = -(hR - hL) / twoCell;
                    float ny = 1.0f;
                    float nz = -(hD - hU) / twoCell;
                    final float nLen = (float) Math.sqrt(nx * nx + ny * ny + nz * nz);
                    if (nLen > 1e-4f) {
                        nx /= nLen;
                        ny /= nLen;
                        nz /= nLen;
                    }

                    int bestKf = -1;
                    float bestUNorm = 0.0f;
                    float bestVNorm = 0.0f;
                    float bestScore = -1.0f;

                    for (int k = 0; k < loadedCount; k++) {
                        final float[] w2c = kfW2C.get(k);
                        final float xc = w2c[0] * wx + w2c[4] * wy + w2c[8] * wz + w2c[12];
                        final float yc = w2c[1] * wx + w2c[5] * wy + w2c[9] * wz + w2c[13];
                        final float zc = w2c[2] * wx + w2c[6] * wy + w2c[10] * wz + w2c[14];
                        if (!Float.isFinite(zc) || zc >= -0.20f) {
                            continue;
                        }
                        final float[] intr = kfIntr.get(k);
                        final int[] dims = kfDims.get(k);
                        final float invNegZ = 1.0f / (-zc);
                        final float u = intr[0] * (xc * invNegZ) + intr[2];
                        final float v = intr[3] - intr[1] * (yc * invNegZ);
                        final int ui = Math.round(u);
                        final int vi = Math.round(v);
                        if (ui < 1 || ui >= dims[0] - 1 || vi < 1 || vi >= dims[1] - 1) {
                            continue;
                        }

                        final float[] cPos = kfCamPos.get(k);
                        final float vx = cPos[0] - wx;
                        final float vy = cPos[1] - wy;
                        final float vz = cPos[2] - wz;
                        final float dist = (float) Math.sqrt(vx * vx + vy * vy + vz * vz);
                        if (dist < 0.20f) {
                            continue;
                        }
                        final float cosN = (vx * nx + vy * ny + vz * nz) / dist;
                        final float dxNorm = (u - intr[2]) / Math.max(1.0f, dims[0] * 0.5f);
                        final float dyNorm = (v - intr[3]) / Math.max(1.0f, dims[1] * 0.5f);
                        final float centerWeight = Math.max(
                            0.25f,
                            1.0f - 0.35f * (float) Math.hypot(dxNorm, dyNorm)
                        );
                        final float score = Math.max(0.05f, cosN) * centerWeight / Math.max(0.35f, dist);
                        if (score > bestScore) {
                            bestScore = score;
                            bestKf = k;
                            bestUNorm = u / (float) dims[0];
                            bestVNorm = v / (float) dims[1];
                        }
                    }

                    if (bestKf >= 0) {
                        cellBestKf[idx] = bestKf;
                        cellBestUNorm[idx] = bestUNorm;
                        cellBestVNorm[idx] = bestVNorm;
                        assignedCounts[bestKf]++;
                    }
                }
            }

            // Phase 2: Sequential 1-by-1 bitmap decode + immediate recycle() in finally (max 1 Bitmap live in RAM)
            final int[] rs = new int[9];
            final int[] gs = new int[9];
            final int[] bs = new int[9];
            int sampledActive = 0;

            for (int k = 0; k < loadedCount; k++) {
                if (assignedCounts[k] <= 0) {
                    continue;
                }
                final KeyframeRecord rec = candidateRecs.get(k);
                final BitmapFactory.Options decodeOpts = new BitmapFactory.Options();
                decodeOpts.inSampleSize = candidateSampleSizes.get(k);
                decodeOpts.inPreferredConfig = Bitmap.Config.ARGB_8888;
                Bitmap bmp = null;
                try {
                    bmp = BitmapFactory.decodeFile(rec.photoPath, decodeOpts);
                    if (bmp == null) {
                        continue;
                    }
                    final int bw = bmp.getWidth();
                    final int bh = bmp.getHeight();
                    if (bw < 6 || bh < 6) {
                        continue;
                    }
                    for (int idx = 0; idx < nCells; idx++) {
                        if (cellBestKf[idx] != k) {
                            continue;
                        }
                        final int bestU = Math.max(1, Math.min(bw - 2, Math.round(cellBestUNorm[idx] * bw)));
                        final int bestV = Math.max(1, Math.min(bh - 2, Math.round(cellBestVNorm[idx] * bh)));
                        int pCount = 0;
                        for (int dy = -1; dy <= 1; dy++) {
                            for (int dx = -1; dx <= 1; dx++) {
                                final int argb = bmp.getPixel(bestU + dx, bestV + dy);
                                rs[pCount] = (argb >> 16) & 0xFF;
                                gs[pCount] = (argb >> 8) & 0xFF;
                                bs[pCount] = argb & 0xFF;
                                pCount++;
                            }
                        }
                        Arrays.sort(rs, 0, pCount);
                        Arrays.sort(gs, 0, pCount);
                        Arrays.sort(bs, 0, pCount);
                        final int mid = pCount / 2;
                        final int outOff = idx * 3;
                        rgbBytes[outOff] = (byte) rs[mid];
                        rgbBytes[outOff + 1] = (byte) gs[mid];
                        rgbBytes[outOff + 2] = (byte) bs[mid];
                        sampledActive++;
                    }
                } finally {
                    if (bmp != null && !bmp.isRecycled()) {
                        bmp.recycle();
                    }
                }
            }

            if (sampledActive <= 0) {
                return null;
            }
            return Base64.encodeToString(rgbBytes, Base64.NO_WRAP);
        } catch (Throwable t) {
            Log.w(TAG, "Failed to sample dem_grid_v2 RGB texture from keyframes", t);
            return null;
        }
    }

    private void updateHudThrottled(final boolean force) {
        final long now = SystemClock.elapsedRealtime();
        if (!force && (now - lastUiUpdateAtMs) < 180L) {
            return;
        }
        lastUiUpdateAtMs = now;
        runOnUiThread(() -> updateHudFromState(false));
    }

    private void triggerCaptureFlash() {
        if (captureFlashBorderView == null) {
            return;
        }
        mainHandler.removeCallbacks(hideCaptureFlashRunnable);
        captureFlashBorderView.setVisibility(View.VISIBLE);
        mainHandler.postDelayed(hideCaptureFlashRunnable, CAPTURE_FLASH_DURATION_MS);
    }

    private static String mapTrackingFailureCode(final TrackingFailureReason reason) {
        if (reason == null) {
            return "AR · VIO";
        }
        switch (reason) {
            case INSUFFICIENT_LIGHT:
                return "AR · LUX";
            case EXCESSIVE_MOTION:
                return "AR · IMU";
            case INSUFFICIENT_FEATURES:
            case CAMERA_UNAVAILABLE:
            case BAD_STATE:
            case NONE:
            default:
                return "AR · VIO";
        }
    }

    private void updateHudFromState(final boolean ignoreFinishing) {
        final FlowStep step;
        final boolean isTracking;
        final TrackingFailureReason failureReason;
        final boolean isArmedStart;
        final int[] statesSnap = new int[SECTOR_COUNT];
        final int covered;
        final int kfCount;
        final float heading;
        final float diam;
        final float height;
        final float vol;
        final boolean showSpeed;
        final boolean showAnchor;
        final boolean hasPinnedTarget;
        final float calDist;
        final boolean hasCalHit;
        final String captureDiagCode;
        final String segDiagCode;
        final String renderErrCode;
        final boolean showMinKfHint;
        final float distM;
        final int livePtsCount;
        final long frameCount;
        final boolean depthEvalSnap;
        final boolean hasPeakSnap;
        final boolean hasToeSnap;
        final boolean closeArmed;
        final boolean centerSurfaceSnap = centerSurfaceDetected;
        final long nowMs = SystemClock.elapsedRealtime();

        synchronized (stateLock) {
            if (!ignoreFinishing && finishing && currentStep != FlowStep.FINALIZING) {
                return;
            }
            step = currentStep;
            isTracking = lastTrackingState == TrackingState.TRACKING;
            failureReason = lastTrackingFailureReason;
            isArmedStart = pendingStartCapture;
            System.arraycopy(sectorStates, 0, statesSnap, 0, SECTOR_COUNT);
            covered = sectorsCovered;
            kfCount = keyframeReservoir.size();
            heading = liveHeadingDeg;
            diam = liveEstDiameterM;
            height = liveEstHeightM;
            vol = liveEstVolumeM3;
            showSpeed = (nowMs - lastSpeedAlertAtMs) < 1400L;
            showAnchor = hasScaleAnchor;
            hasPinnedTarget = pinnedTargetXyz != null;
            calDist = liveCalDistanceM;
            hasCalHit = latestCalHit != null;
            captureDiagCode = (step == FlowStep.CAPTURING_WALK && burstState.shouldShowDiagCode(nowMs))
                ? burstState.getLastDiagCode()
                : null;
            renderErrCode = (lastRenderErrorCode != null && (nowMs - lastRenderErrorAtMs) < 4000L)
                ? lastRenderErrorCode
                : null;
            showMinKfHint = step == FlowStep.CAPTURING_WALK &&
                lastMinKfHintAtMs > 0L &&
                (nowMs - lastMinKfHintAtMs) < 1600L;
            distM = walkDistanceM;
            livePtsCount = Math.max(livePointAccumulator.size(), spatialVoxelCloud.size());
            frameCount = arFrameCounter;
            depthEvalSnap = depthFramingEvaluated;
            hasPeakSnap = depthHasPeakPoints;
            hasToeSnap = depthHasToePoints;
            closeArmed = closeGuardState.isArmed(nowMs);
        }

        if (closeButton != null) {
            if (step == FlowStep.FINALIZING) {
                closeButton.setEnabled(false);
                closeButton.setAlpha(0.28f);
                closeButton.setColorFilter(COLOR_PRIMARY);
            } else {
                closeButton.setEnabled(true);
                closeButton.setAlpha(1.0f);
                closeButton.setColorFilter(
                    (step == FlowStep.CAPTURING_WALK && kfCount >= 4 && closeArmed)
                        ? COLOR_COPPER
                        : COLOR_PRIMARY
                );
            }
        }

        final boolean missingPeakOrToe = (step == FlowStep.CAPTURING_WALK) && depthEvalSnap && (!hasPeakSnap || !hasToeSnap);
        imuHorizonView.updateImu(liveImuPitchDeg, liveImuRollDeg);
        trackingIcon.setColorFilter((isTracking && !missingPeakOrToe) ? COLOR_CYAN : COLOR_COPPER);
        if (!isTracking) {
            trackingCodeText.setText(mapTrackingFailureCode(failureReason));
            trackingCodeText.setTextColor(COLOR_COPPER);
            trackingCodeText.setVisibility(View.VISIBLE);
        } else if (renderErrCode != null) {
            trackingCodeText.setText(renderErrCode);
            trackingCodeText.setTextColor(COLOR_COPPER);
            trackingCodeText.setVisibility(View.VISIBLE);
        } else if (showMinKfHint) {
            trackingCodeText.setText("MIN 4 KF");
            trackingCodeText.setTextColor(COLOR_COPPER);
            trackingCodeText.setVisibility(View.VISIBLE);
        } else if (captureDiagCode != null) {
            trackingCodeText.setText(captureDiagCode);
            trackingCodeText.setTextColor(COLOR_COPPER);
            trackingCodeText.setVisibility(View.VISIBLE);
        } else {
            trackingCodeText.setVisibility(View.GONE);
        }
        speedAlertIcon.setVisibility(showSpeed ? View.VISIBLE : View.GONE);
        anchorDetectedIcon.setVisibility(showAnchor ? View.VISIBLE : View.GONE);
        if (targetAnchorButton != null) {
            final boolean showTargetAnchorBtn = !MODE_CALIBRATE.equals(mode) && step == FlowStep.READY_TRACKING;
            targetAnchorButton.setVisibility(showTargetAnchorBtn ? View.VISIBLE : View.GONE);
            targetAnchorButton.setColorFilter(hasPinnedTarget ? COLOR_CYAN : COLOR_SECONDARY);
            targetAnchorButton.setContentDescription(hasPinnedTarget ? "CLEAR_TARGET_ANCHOR" : "LOCK_TARGET_ANCHOR");
        }

        final Live3DOverlayRenderer.FramingStatus framing = renderer != null
            ? renderer.getLastFramingStatus()
            : new Live3DOverlayRenderer.FramingStatus(false, false);
        final boolean showCrownGuard = step == FlowStep.CAPTURING_WALK &&
            (framing.crownClipped || (depthEvalSnap && !hasPeakSnap));
        final boolean showToeGuard = step == FlowStep.CAPTURING_WALK &&
            (framing.toeClipped || (depthEvalSnap && !hasToeSnap));
        crownGuardIcon.setColorFilter(COLOR_COPPER);
        toeGuardIcon.setColorFilter(COLOR_COPPER);
        crownBorderLine.setVisibility(showCrownGuard ? View.VISIBLE : View.GONE);
        crownGuardIcon.setVisibility(showCrownGuard ? View.VISIBLE : View.GONE);
        toeBorderLine.setVisibility(showToeGuard ? View.VISIBLE : View.GONE);
        toeGuardIcon.setVisibility(showToeGuard ? View.VISIBLE : View.GONE);

        if (step == FlowStep.READY_TRACKING) {
            finalizingBar.setVisibility(View.GONE);
            perimeterRingView.setVisibility(View.VISIBLE);
            perimeterRingView.updateState(statesSnap, heading, false, 0, false, "--");

            // Center reticle: neutral gray #8A93A6, turns Cyan #00AEEF when ARCore surface detected
            calCrosshairView.setVisibility(View.VISIBLE);
            calCrosshairView.setAccentColor((isTracking && centerSurfaceSnap) ? COLOR_CYAN : COLOR_SECONDARY);

            liveVolumeText.setText("--.- m³");
            liveVolumeText.setTextColor(COLOR_DISABLED);
            liveDimsText.setText("Ø --.- m · H --.- m");
            liveKfCountText.setText("0 KF");
            liveKfCountText.setTextColor(COLOR_DISABLED);
            hudBuildHeartbeatText.setText(String.format(Locale.US, "%s · %d PTS", HUD_APP_VERSION, livePtsCount));
            hudBuildHeartbeatText.setVisibility(View.VISIBLE);

            // Always clickable in READY_TRACKING so operator can arm pendingStartCapture before TRACKING locks
            primaryActionButton.setEnabled(true);
            if (isTracking) {
                applyPrimaryButtonStyle(COLOR_COPPER, 0, 0, R.drawable.ic_ms_play_arrow, Color.BLACK);
            } else if (isArmedStart) {
                applyPrimaryButtonStyle(COLOR_BTN_WAITING_BG, COLOR_COPPER, 2, R.drawable.ic_ms_play_arrow, COLOR_COPPER);
            } else {
                applyPrimaryButtonStyle(COLOR_BTN_WAITING_BG, COLOR_DISABLED, 1, R.drawable.ic_ms_play_arrow, COLOR_SECONDARY);
            }
        } else if (step == FlowStep.CAPTURING_WALK) {
            // MBUX Zero-Layer: hide center reticle immediately on PLAY
            calCrosshairView.setVisibility(View.GONE);
            finalizingBar.setVisibility(View.GONE);
            final int pctInt = (int) Math.round((covered / (double) SECTOR_COUNT) * 100.0);
            final boolean optimalReady = pctInt >= 75 && kfCount >= 12;
            final boolean minReady = (kfCount >= 6 && covered >= 6) || (kfCount >= 4 && covered >= 4);

            perimeterRingView.setVisibility(View.VISIBLE);
            perimeterRingView.updateState(statesSnap, heading, true, pctInt, optimalReady, null);

            // Live volume unlocked from ~20% coverage (covered >= 5 / 24 sectors) when vol > 0.003 m³
            if (covered >= 5 && vol > 0.003f) {
                final String prefix = pctInt >= 75 ? "" : "~";
                if (vol < 1.0f) {
                    liveVolumeText.setText(String.format(Locale.US, "%s%.3f m³", prefix, vol));
                } else {
                    liveVolumeText.setText(String.format(Locale.US, "%s%.1f m³", prefix, vol));
                }
                liveVolumeText.setTextColor(pctInt >= 75 ? COLOR_CYAN : COLOR_PRIMARY);
            } else {
                liveVolumeText.setText("--.- m³");
                liveVolumeText.setTextColor(COLOR_DISABLED);
            }

            if (covered >= 4 && diam > 0.05f) {
                final String dFmt = diam < 1.0f ? "%.2f" : "%.1f";
                final String hFmt = height < 1.0f ? "%.2f" : "%.1f";
                liveDimsText.setText(String.format(Locale.US, "Ø " + dFmt + " m · H " + hFmt + " m", diam, height));
            } else {
                liveDimsText.setText("Ø --.- m · H --.- m");
            }
            liveKfCountText.setText(String.format(Locale.US, "%d KF · %.1f m", kfCount, distM));
            liveKfCountText.setTextColor(kfCount > 0 ? COLOR_PRIMARY : COLOR_COPPER);
            hudBuildHeartbeatText.setText(
                String.format(Locale.US, "%s · %d PTS · F%d", HUD_APP_VERSION, livePtsCount, frameCount)
            );
            hudBuildHeartbeatText.setVisibility(View.VISIBLE);

            primaryActionButton.setEnabled(true);
            if (minReady) {
                applyPrimaryButtonStyle(COLOR_CYAN, 0, 0, R.drawable.ic_ms_check, Color.BLACK);
            } else {
                applyPrimaryButtonStyle(COLOR_BTN_RECORDING_BG, COLOR_COPPER, 2, R.drawable.ic_ms_stop, COLOR_COPPER);
            }
        } else if (step == FlowStep.FINALIZING) {
            calCrosshairView.setVisibility(View.GONE);
            finalizingBar.setVisibility(View.VISIBLE);
            primaryActionButton.setEnabled(false);
            applyPrimaryButtonStyle(COLOR_BTN_WAITING_BG, COLOR_DISABLED, 1, R.drawable.ic_ms_check, COLOR_SECONDARY);
        } else {
            // Optional diagnostic calibration mode (2.00 m)
            perimeterRingView.setVisibility(View.GONE);
            calCrosshairView.setVisibility(View.VISIBLE);
            calCrosshairView.setAccentColor(hasCalHit ? COLOR_CYAN : COLOR_COPPER);
            finalizingBar.setVisibility(step == FlowStep.CAL_FLOOR ? View.VISIBLE : View.GONE);

            if (step == FlowStep.CAL_END && calDist > 0.0f) {
                liveVolumeText.setText(String.format(Locale.US, "%.2f m", calDist));
                liveVolumeText.setTextColor(COLOR_CYAN);
            } else if (step == FlowStep.CAL_FLOOR_ERROR || step == FlowStep.CAL_RANGE_ERROR) {
                liveVolumeText.setText("ERR");
                liveVolumeText.setTextColor(COLOR_COPPER);
            } else {
                liveVolumeText.setText("2.00 m");
                liveVolumeText.setTextColor(COLOR_PRIMARY);
            }
            liveDimsText.setText(step.name());
            liveKfCountText.setText("");

            final boolean calBtnEnabled = step != FlowStep.CAL_FLOOR;
            primaryActionButton.setEnabled(calBtnEnabled);
            final int calIcon = step == FlowStep.CAL_END ? R.drawable.ic_ms_check : R.drawable.ic_ms_play_arrow;
            if (calBtnEnabled) {
                applyPrimaryButtonStyle(COLOR_COPPER, 0, 0, calIcon, Color.BLACK);
            } else {
                applyPrimaryButtonStyle(COLOR_BTN_WAITING_BG, COLOR_DISABLED, 1, calIcon, COLOR_SECONDARY);
            }
        }
    }

    // --- Calibration Helpers ---

    private float[] resolveCalibrationFloorHit(final Frame frame, final Camera camera) {
        final int vw = renderer != null ? renderer.getViewportWidth() : 0;
        final int vh = renderer != null ? renderer.getViewportHeight() : 0;
        if (vw > 0 && vh > 0) {
            try {
                final List<HitResult> hits = frame.hitTest(vw * 0.5f, vh * 0.5f);
                for (HitResult hit : hits) {
                    final Trackable t = hit.getTrackable();
                    if (
                        t instanceof Plane &&
                        ((Plane) t).getType() == Plane.Type.HORIZONTAL_UPWARD_FACING &&
                        ((Plane) t).isPoseInPolygon(hit.getHitPose())
                    ) {
                        final float dist = hit.getDistance();
                        if (dist >= MIN_DEPTH_M && dist <= MAX_DEPTH_M) {
                            return hit.getHitPose().getTranslation();
                        }
                    }
                }
                for (HitResult hit : hits) {
                    final Trackable t = hit.getTrackable();
                    if (t instanceof DepthPoint || t instanceof Point) {
                        final float dist = hit.getDistance();
                        if (dist >= MIN_DEPTH_M && dist <= MAX_DEPTH_M) {
                            return hit.getHitPose().getTranslation();
                        }
                    }
                }
            } catch (Exception ignored) {
            }
        }
        return null;
    }

    private List<float[]> collectCalibrationFloorSamplesOffLock(final Session activeSession, final Frame frame) {
        final List<float[]> out = new ArrayList<>(64);
        for (Plane plane : activeSession.getAllTrackables(Plane.class)) {
            if (
                plane.getTrackingState() == TrackingState.TRACKING &&
                plane.getSubsumedBy() == null &&
                plane.getType() == Plane.Type.HORIZONTAL_UPWARD_FACING
            ) {
                final Pose cp = plane.getCenterPose();
                out.add(cp.getTranslation());
                final FloatBuffer poly = plane.getPolygon();
                final float[] lp = new float[3];
                final float[] wp = new float[3];
                for (int i = 0; i + 1 < poly.limit() && out.size() < 300; i += 2) {
                    lp[0] = poly.get(i);
                    lp[1] = 0.0f;
                    lp[2] = poly.get(i + 1);
                    cp.transformPoint(lp, 0, wp, 0);
                    out.add(new float[] { wp[0], wp[1], wp[2] });
                }
            }
        }
        if (out.size() < 12) {
            try (PointCloud pc = frame.acquirePointCloud()) {
                final FloatBuffer pts = pc.getPoints();
                for (int i = 0; i + 3 < pts.limit() && out.size() < 300; i += 4) {
                    if (pts.get(i + 3) >= 0.5f) {
                        out.add(new float[] { pts.get(i), pts.get(i + 1), pts.get(i + 2) });
                    }
                }
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private boolean evaluateCalibrationFloorNoise() {
        final int n = calFloorSamples.size();
        if (n < 12) {
            calPlaneNoiseRmsM = 0.099f;
            return false;
        }
        final double[] coeffs = WalkRingToeSolver.fitPlaneOLS(calFloorSamples);
        final double a = coeffs != null ? coeffs[0] : 0.0;
        final double b = coeffs != null ? coeffs[1] : 0.0;
        double sumY = 0.0;
        for (float[] p : calFloorSamples) sumY += p[1];
        final double d = coeffs != null ? coeffs[2] : (sumY / n);

        double sumSq = 0.0;
        final double normScale = 1.0 / Math.sqrt(1.0 + a * a + b * b);
        for (float[] p : calFloorSamples) {
            final double err = (p[1] - (a * p[0] + b * p[2] + d)) * normScale;
            sumSq += err * err;
        }
        calPlaneNoiseRmsM = (float) Math.sqrt(sumSq / n);
        calImuPitchOffsetDeg = (float) Math.toDegrees(Math.atan(b));
        calImuRollOffsetDeg = (float) Math.toDegrees(Math.atan(a));
        return calPlaneNoiseRmsM <= MAX_CAL_FLOOR_NOISE_RMS_M;
    }

    private void finalizeAndReturnCalibration(final float measuredDistanceM, final float scaleFactor) {
        final long calibratedAt = System.currentTimeMillis();
        final float planeNoiseRms;
        final float pitchDeg;
        final float rollDeg;
        synchronized (stateLock) {
            planeNoiseRms = calPlaneNoiseRmsM;
            pitchDeg = calImuPitchOffsetDeg;
            rollDeg = calImuRollOffsetDeg;
        }
        getSharedPreferences(PREFS_CALIBRATION_NAME, Context.MODE_PRIVATE)
            .edit()
            .putBoolean("calibrated", true)
            .putFloat("scaleFactor", scaleFactor)
            .putFloat("referenceDistanceM", CAL_REFERENCE_DISTANCE_M)
            .putFloat("measuredDistanceM", measuredDistanceM)
            .putFloat("planeNoiseRmsM", planeNoiseRms)
            .putFloat("imuPitchOffsetDeg", pitchDeg)
            .putFloat("imuRollOffsetDeg", rollDeg)
            .putLong("calibratedAt", calibratedAt)
            .commit();

        try {
            final JSONObject payload = new JSONObject();
            payload.put("calibrated", true);
            payload.put("scaleFactor", round4(scaleFactor));
            payload.put("referenceDistanceM", round2(CAL_REFERENCE_DISTANCE_M));
            payload.put("measuredDistanceM", round4(measuredDistanceM));
            payload.put("planeNoiseRmsM", round4(planeNoiseRms));
            payload.put("imuPitchOffsetDeg", round2(pitchDeg));
            payload.put("imuRollOffsetDeg", round2(rollDeg));
            payload.put("calibratedAt", calibratedAt);

            final File resultFile = new File(getCacheDir(), scanId + "_calibration.json");
            try (FileOutputStream fos = new FileOutputStream(resultFile)) {
                fos.write(payload.toString().getBytes(StandardCharsets.UTF_8));
                fos.flush();
            }
            final Intent resultIntent = new Intent();
            resultIntent.putExtra(EXTRA_RESULT_FILE_PATH, resultFile.getAbsolutePath());
            setResult(RESULT_OK, resultIntent);
            finish();
        } catch (Exception e) {
            Log.e(TAG, "Failed to finalize calibration", e);
            finishWithError(
                "CALIBRATION_FINALIZE_FAILED",
                e.getMessage() != null ? e.getMessage() : "Calibration finalization failed"
            );
        }
    }

    // --- Image & Geometry Utilities ---

    /**
     * Saves UNROTATED WebP (1:1 match with camera.getImageIntrinsics() and camera.getPose(),
     * preventing ROTATION_270 180-degree pose inversion) with CAS SHA-256 and weight traceability.
     */
    @SuppressWarnings("deprecation")
    private static void saveUnrotatedWebpWithCasStats(
        final byte[] nv21,
        final int srcW,
        final int srcH,
        final int targetW,
        final int targetH,
        final File outFile,
        final KeyframeRecord rec
    ) {
        Bitmap decoded = null;
        Bitmap scaled = null;
        try {
            final YuvImage yuvImage = new YuvImage(nv21, ImageFormat.NV21, srcW, srcH, null);
            final ByteArrayOutputStream rawOut = new ByteArrayOutputStream();
            yuvImage.compressToJpeg(new Rect(0, 0, srcW, srcH), 92, rawOut);
            final byte[] tmpJpeg = rawOut.toByteArray();

            decoded = BitmapFactory.decodeByteArray(tmpJpeg, 0, tmpJpeg.length);
            if (decoded == null) return;

            Bitmap current = decoded;
            if (decoded.getWidth() != targetW || decoded.getHeight() != targetH) {
                scaled = Bitmap.createScaledBitmap(decoded, targetW, targetH, true);
                current = scaled;
            }

            final ByteArrayOutputStream webpOut = new ByteArrayOutputStream(65536);
            final Bitmap.CompressFormat fmt = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                ? Bitmap.CompressFormat.WEBP_LOSSY
                : Bitmap.CompressFormat.WEBP;
            current.compress(fmt, WEBP_QUALITY, webpOut);
            final byte[] webpBytes = webpOut.toByteArray();

            try (FileOutputStream fos = new FileOutputStream(outFile)) {
                fos.write(webpBytes);
                fos.flush();
            }

            rec.optimizedBytes = webpBytes.length;
            rec.savingsPct = rec.originalBytes > 0
                ? Math.max(0.0, (1.0 - (webpBytes.length / (double) rec.originalBytes)) * 100.0)
                : 0.0;
            rec.sha256 = sha256Hex(webpBytes);
        } catch (Throwable t) {
            Log.w(TAG, "Failed to encode/save keyframe WebP", t);
        } finally {
            if (scaled != null && scaled != decoded) scaled.recycle();
            if (decoded != null) decoded.recycle();
        }
    }

    private static String sha256Hex(final byte[] data) {
        try {
            final MessageDigest md = MessageDigest.getInstance("SHA-256");
            final byte[] digest = md.digest(data);
            final StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(String.format(Locale.US, "%02x", b & 0xFF));
            }
            return sb.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private static float[] poseToRowMajorRotation3x3(final Pose pose) {
        final float[] m = new float[16];
        pose.toMatrix(m, 0); // column-major OpenGL 4x4
        return new float[] {
            m[0], m[4], m[8],
            m[1], m[5], m[9],
            m[2], m[6], m[10]
        };
    }

    private void triggerShortHaptic() {
        if (rootView != null) {
            rootView.performHapticFeedback(
                HapticFeedbackConstants.VIRTUAL_KEY,
                HapticFeedbackConstants.FLAG_IGNORE_VIEW_SETTING
            );
        }
    }

    private void triggerDoubleHaptic() {
        triggerShortHaptic();
        mainHandler.postDelayed(this::triggerShortHaptic, 110L);
    }

    private void triggerRejectHaptic() {
        if (rootView != null) {
            final int feedback = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                ? HapticFeedbackConstants.REJECT
                : HapticFeedbackConstants.LONG_PRESS;
            rootView.performHapticFeedback(
                feedback,
                HapticFeedbackConstants.FLAG_IGNORE_VIEW_SETTING
            );
        }
    }

    private int resolveRearCameraSensorOrientation() {
        try {
            final CameraManager cameraManager = (CameraManager) getSystemService(Context.CAMERA_SERVICE);
            if (cameraManager != null) {
                for (String cameraId : cameraManager.getCameraIdList()) {
                    final CameraCharacteristics chars = cameraManager.getCameraCharacteristics(cameraId);
                    final Integer facing = chars.get(CameraCharacteristics.LENS_FACING);
                    if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) {
                        final Integer sensorOrientation = chars.get(CameraCharacteristics.SENSOR_ORIENTATION);
                        if (sensorOrientation != null) return sensorOrientation;
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return 90;
    }

    private static float computeMedianKeyframePitchDeg(
        final List<KeyframeRecord> kfSnap,
        final float fallbackPitchDeg
    ) {
        if (kfSnap == null || kfSnap.isEmpty()) {
            return fallbackPitchDeg;
        }
        final float[] pitches = new float[kfSnap.size()];
        for (int i = 0; i < kfSnap.size(); i++) {
            pitches[i] = kfSnap.get(i).imuPitchDeg;
        }
        Arrays.sort(pitches);
        return pitches[pitches.length / 2];
    }

    private static float clamp(final float v, final float min, final float max) {
        return Math.max(min, Math.min(max, v));
    }

    private static float dist3D(final float[] a, final float[] b) {
        final float dx = b[0] - a[0];
        final float dy = b[1] - a[1];
        final float dz = b[2] - a[2];
        return (float) Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    /**
     * Reorders valid keyframes so indices [0..3] correspond to the keyframes angularly closest to
     * the 4 perimeter quadrants (0, 90, 180, 270 deg relative to the starting view around centroid),
     * followed by all remaining keyframes in chronological capture order (0 frames dropped).
     */
    private static List<KeyframeRecord> orderKeyframesForPerimeterQuadrants(
        final List<KeyframeRecord> validKfs,
        final float anchorX,
        final float anchorZ
    ) {
        if (validKfs == null || validKfs.size() <= 1) {
            return validKfs != null ? validKfs : new ArrayList<>();
        }
        final int n = validKfs.size();
        final float[] centerXZ = new float[] { anchorX, anchorZ };
        final double[] angles = new double[n];
        for (int i = 0; i < n; i++) {
            angles[i] = computeSectorAngleDeg(validKfs.get(i).tWc, centerXZ);
        }
        final double baseDeg = angles[0];
        final double[] quadrantTargets = new double[] { 0.0, 90.0, 180.0, 270.0 };
        final boolean[] picked = new boolean[n];
        final List<KeyframeRecord> ordered = new ArrayList<>(n);

        for (double qOffset : quadrantTargets) {
            if (ordered.size() >= n) {
                break;
            }
            final double targetDeg = (baseDeg + qOffset) % 360.0;
            int bestIdx = -1;
            double bestAngDiff = Double.POSITIVE_INFINITY;
            double bestBlur = Double.NEGATIVE_INFINITY;
            for (int i = 0; i < n; i++) {
                if (picked[i]) {
                    continue;
                }
                final double diff = circularAngleDiffDeg(angles[i], targetDeg);
                final double blur = validKfs.get(i).blurScore;
                if (
                    bestIdx < 0 ||
                    diff < bestAngDiff - 4.0 ||
                    (Math.abs(diff - bestAngDiff) <= 4.0 && blur > bestBlur)
                ) {
                    bestIdx = i;
                    bestAngDiff = diff;
                    bestBlur = blur;
                }
            }
            if (bestIdx >= 0) {
                picked[bestIdx] = true;
                ordered.add(validKfs.get(bestIdx));
            }
        }

        for (int i = 0; i < n; i++) {
            if (!picked[i]) {
                ordered.add(validKfs.get(i));
            }
        }
        return ordered;
    }

    private static double circularAngleDiffDeg(final double aDeg, final double bDeg) {
        double d = Math.abs(aDeg - bDeg) % 360.0;
        return d > 180.0 ? (360.0 - d) : d;
    }

    private static double computeSectorAngleDeg(final float[] camPos, final float[] centerXZ) {
        final double dx = camPos[0] - centerXZ[0];
        final double dz = camPos[2] - centerXZ[1];
        double deg = Math.toDegrees(Math.atan2(dz, dx));
        if (deg < 0.0) deg += 360.0;
        return deg;
    }

    private static float round1f(final float val) {
        return Math.round(val * 10.0f) / 10.0f;
    }

    private static double round1(final double val) {
        return Math.round(val * 10.0) / 10.0;
    }

    private static double round2(final double val) {
        return Math.round(val * 100.0) / 100.0;
    }

    private static double round3(final double val) {
        return Math.round(val * 1000.0) / 1000.0;
    }

    private static double round4(final double val) {
        return Math.round(val * 10000.0) / 10000.0;
    }

    private static double round5(final double val) {
        return Math.round(val * 100000.0) / 100000.0;
    }

    private int dp(final int value) {
        return Math.round(
            TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP,
                value,
                getResources().getDisplayMetrics()
            )
        );
    }

    /**
     * Pure testable close/back guard state machine:
     * - FINALIZING or finishing -> IGNORE
     * - CAPTURING_WALK with kfCount >= 4 -> double-tap within 2500 ms (ARM_CONFIRM then EXIT)
     * - Other states -> EXIT on first tap
     */
    static final class CloseGuardState {
        static final long DOUBLE_TAP_WINDOW_MS = 2500L;

        enum Action {
            IGNORE,
            ARM_CONFIRM,
            EXIT
        }

        private boolean armed = false;
        private long pendingCancelConfirmUntilMs = 0L;

        synchronized void reset() {
            armed = false;
            pendingCancelConfirmUntilMs = 0L;
        }

        synchronized long getPendingCancelConfirmUntilMs() {
            return armed ? pendingCancelConfirmUntilMs : 0L;
        }

        synchronized boolean isArmed(final long nowMs) {
            if (!armed) {
                return false;
            }
            if (nowMs > pendingCancelConfirmUntilMs) {
                armed = false;
                pendingCancelConfirmUntilMs = 0L;
                return false;
            }
            return true;
        }

        synchronized Action onCloseOrBackRequested(
            final boolean finishing,
            final boolean isFinalizing,
            final boolean isCapturingWalk,
            final int kfCount,
            final long nowMs
        ) {
            if (finishing || isFinalizing) {
                return Action.IGNORE;
            }
            if (isCapturingWalk && kfCount >= 4) {
                if (armed && nowMs <= pendingCancelConfirmUntilMs) {
                    armed = false;
                    pendingCancelConfirmUntilMs = 0L;
                    return Action.EXIT;
                }
                armed = true;
                pendingCancelConfirmUntilMs = nowMs + DOUBLE_TAP_WINDOW_MS;
                return Action.ARM_CONFIRM;
            }
            armed = false;
            pendingCancelConfirmUntilMs = 0L;
            return Action.EXIT;
        }
    }
}
