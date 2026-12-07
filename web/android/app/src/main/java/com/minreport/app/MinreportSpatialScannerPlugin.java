package com.minreport.app;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * Capacitor plugin launching the native ARCore VIO + Depth spatial scanner
 * and 2.00 m field calibration flows, and reading stored calibration state.
 */
@CapacitorPlugin(
    name = "MinreportSpatialScanner",
    permissions = {
        @Permission(strings = { Manifest.permission.CAMERA }, alias = "camera")
    }
)
public class MinreportSpatialScannerPlugin extends Plugin {

    @PluginMethod
    public void startSpatialScan(final PluginCall call) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "cameraPermissionCallback");
            return;
        }
        launchScannerActivity(call, MinreportSpatialScannerActivity.MODE_SCAN);
    }

    @PluginMethod
    public void startCalibration(final PluginCall call) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "cameraPermissionCallback");
            return;
        }
        launchScannerActivity(call, MinreportSpatialScannerActivity.MODE_CALIBRATE);
    }

    @PluginMethod
    public void getCalibrationStatus(final PluginCall call) {
        final Context context = getContext();
        if (context == null) {
            call.reject("Android context unavailable", "CONTEXT_UNAVAILABLE");
            return;
        }

        final SharedPreferences prefs = context.getSharedPreferences(
            MinreportSpatialScannerActivity.PREFS_CALIBRATION_NAME,
            Context.MODE_PRIVATE
        );
        final boolean calibrated = prefs.getBoolean("calibrated", false);
        final float scaleFactor = prefs.getFloat("scaleFactor", 1.0f);
        final boolean valid = calibrated && scaleFactor >= 0.85f && scaleFactor <= 1.15f;

        final JSObject result = new JSObject();
        result.put("calibrated", valid);
        result.put("scaleFactor", valid ? round4(scaleFactor) : 1.0);
        result.put("referenceDistanceM", 2.0);
        if (valid) {
            result.put("measuredDistanceM", round4(prefs.getFloat("measuredDistanceM", 2.0f)));
            result.put("planeNoiseRmsM", round4(prefs.getFloat("planeNoiseRmsM", 0.0f)));
            result.put("imuPitchOffsetDeg", round2(prefs.getFloat("imuPitchOffsetDeg", 0.0f)));
            result.put("imuRollOffsetDeg", round2(prefs.getFloat("imuRollOffsetDeg", 0.0f)));
            result.put("calibratedAt", prefs.getLong("calibratedAt", 0L));
        } else {
            result.put("measuredDistanceM", JSONObject.NULL);
            result.put("planeNoiseRmsM", JSONObject.NULL);
            result.put("imuPitchOffsetDeg", JSONObject.NULL);
            result.put("imuRollOffsetDeg", JSONObject.NULL);
            result.put("calibratedAt", JSONObject.NULL);
        }
        call.resolve(result);
    }

    @PluginMethod
    public void getPendingScanResult(final PluginCall call) {
        final Context context = getContext();
        if (context == null) {
            call.reject("Android context unavailable", "CONTEXT_UNAVAILABLE");
            return;
        }

        final ScanRecoveryStore.ReadResult readResult =
            ScanRecoveryStore.readPending(context.getFilesDir(), System.currentTimeMillis());
        final JSObject response = new JSObject();
        if (!readResult.found || readResult.jsonText == null) {
            response.put("found", false);
            call.resolve(response);
            return;
        }

        try {
            final JSObject payload = new JSObject(readResult.jsonText);
            response.put("found", true);
            response.put("payload", payload);
            call.resolve(response);
        } catch (Exception e) {
            final File recoveryFile = ScanRecoveryStore.getRecoveryFile(context.getFilesDir());
            if (recoveryFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                recoveryFile.delete();
            }
            response.put("found", false);
            call.resolve(response);
        }
    }

    @PluginMethod
    public void confirmScanResultConsumed(final PluginCall call) {
        final Context context = getContext();
        if (context == null) {
            call.reject("Android context unavailable", "CONTEXT_UNAVAILABLE");
            return;
        }

        final String scanId = call.getString("scanId");
        final boolean cleared = ScanRecoveryStore.confirmConsumed(context.getFilesDir(), scanId);
        final JSObject response = new JSObject();
        response.put("cleared", cleared);
        call.resolve(response);
    }

    @PermissionCallback
    private void cameraPermissionCallback(final PluginCall call) {
        if (call == null) {
            return;
        }
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            call.reject("Camera permission is required for spatial scanning", "CAMERA_PERMISSION_DENIED");
            return;
        }
        final String mode = "startCalibration".equals(call.getMethodName())
            ? MinreportSpatialScannerActivity.MODE_CALIBRATE
            : MinreportSpatialScannerActivity.MODE_SCAN;
        launchScannerActivity(call, mode);
    }

    private void launchScannerActivity(final PluginCall call, final String mode) {
        final Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("Activity unavailable to launch spatial scanner", "ACTIVITY_UNAVAILABLE");
            return;
        }

        final Intent intent = new Intent(activity, MinreportSpatialScannerActivity.class);
        intent.putExtra(MinreportSpatialScannerActivity.EXTRA_SCAN_MODE, mode);
        startActivityForResult(call, intent, "handleActivityResult");
    }

    @ActivityCallback
    private void handleActivityResult(final PluginCall call, final ActivityResult result) {
        if (call == null) {
            return;
        }

        if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            final Intent data = result != null ? result.getData() : null;
            final String errorCode = data != null
                ? data.getStringExtra(MinreportSpatialScannerActivity.EXTRA_ERROR_CODE)
                : null;
            final String errorMessage = data != null
                ? data.getStringExtra(MinreportSpatialScannerActivity.EXTRA_ERROR_MESSAGE)
                : null;
            if ((errorCode != null && !errorCode.isEmpty()) || (errorMessage != null && !errorMessage.isEmpty())) {
                call.reject(
                    (errorMessage != null && !errorMessage.isEmpty())
                        ? errorMessage
                        : "Native spatial scanner failed",
                    (errorCode != null && !errorCode.isEmpty())
                        ? errorCode
                        : "SPATIAL_SCANNER_ERROR"
                );
                return;
            }
            final JSObject cancelledPayload = new JSObject();
            cancelledPayload.put("cancelled", true);
            call.resolve(cancelledPayload);
            return;
        }

        final String resultFilePath =
            result.getData().getStringExtra(MinreportSpatialScannerActivity.EXTRA_RESULT_FILE_PATH);
        if (resultFilePath == null || resultFilePath.isEmpty()) {
            call.reject("Spatial activity finished without result file", "SCAN_RESULT_MISSING");
            return;
        }

        final File resultFile = new File(resultFilePath);
        try {
            final String jsonText = readUtf8File(resultFile);
            final JSObject payload = new JSObject(jsonText);
            call.resolve(payload);
        } catch (Exception e) {
            call.reject(
                e.getMessage() != null ? e.getMessage() : "Failed to parse spatial activity payload",
                "SCAN_RESULT_PARSE_ERROR",
                e
            );
        } finally {
            if (resultFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                resultFile.delete();
            }
        }
    }

    private static String readUtf8File(final File file) throws Exception {
        try (
            FileInputStream fis = new FileInputStream(file);
            ByteArrayOutputStream out = new ByteArrayOutputStream()
        ) {
            final byte[] buffer = new byte[8192];
            int read;
            while ((read = fis.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }

    private static double round2(final double val) {
        return Math.round(val * 100.0) / 100.0;
    }

    private static double round4(final double val) {
        return Math.round(val * 10000.0) / 10000.0;
    }

    /**
     * LMK-proof persistent storage for the latest completed spatial scan payload
     * under filesDir/pending_scan_recovery.json (24 h TTL, atomic write via .tmp rename,
     * cleared only when JS explicitly confirms consumption with matching or empty scanId).
     */
    static final class ScanRecoveryStore {
        static final String RECOVERY_FILE_NAME = "pending_scan_recovery.json";
        static final String RECOVERY_TMP_NAME = "pending_scan_recovery.json.tmp";
        static final long RECOVERY_TTL_MS = 24L * 60L * 60L * 1000L;

        static final class ReadResult {
            final boolean found;
            final String jsonText;

            ReadResult(final boolean found, final String jsonText) {
                this.found = found;
                this.jsonText = jsonText;
            }
        }

        private ScanRecoveryStore() {}

        static File getRecoveryFile(final File filesDir) {
            return new File(filesDir, RECOVERY_FILE_NAME);
        }

        static File writeAtomic(final File filesDir, final String jsonText) throws Exception {
            if (filesDir == null) {
                throw new IllegalArgumentException("filesDir must not be null");
            }
            if (jsonText == null || jsonText.isEmpty()) {
                throw new IllegalArgumentException("jsonText must not be empty");
            }
            if (!filesDir.exists() && !filesDir.mkdirs() && !filesDir.isDirectory()) {
                throw new IOException("Unable to create filesDir: " + filesDir.getAbsolutePath());
            }
            final File tmpFile = new File(filesDir, RECOVERY_TMP_NAME);
            final File targetFile = new File(filesDir, RECOVERY_FILE_NAME);
            try {
                try (FileOutputStream fos = new FileOutputStream(tmpFile)) {
                    fos.write(jsonText.getBytes(StandardCharsets.UTF_8));
                    fos.flush();
                }
                if (!tmpFile.renameTo(targetFile)) {
                    if (targetFile.exists() && !targetFile.delete()) {
                        throw new IOException("Failed to replace existing pending scan recovery file");
                    }
                    if (!tmpFile.renameTo(targetFile)) {
                        throw new IOException("Failed to rename pending scan recovery temp file");
                    }
                }
                return targetFile;
            } catch (Exception e) {
                if (tmpFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tmpFile.delete();
                }
                throw e;
            }
        }

        static ReadResult readPending(final File filesDir, final long nowMs) {
            if (filesDir == null) {
                return new ReadResult(false, null);
            }
            final File recoveryFile = getRecoveryFile(filesDir);
            if (!recoveryFile.exists() || !recoveryFile.isFile()) {
                return new ReadResult(false, null);
            }
            final long ageMs = nowMs - recoveryFile.lastModified();
            if (ageMs > RECOVERY_TTL_MS) {
                //noinspection ResultOfMethodCallIgnored
                recoveryFile.delete();
                return new ReadResult(false, null);
            }
            if (recoveryFile.length() <= 0L) {
                //noinspection ResultOfMethodCallIgnored
                recoveryFile.delete();
                return new ReadResult(false, null);
            }
            try {
                final String jsonText = readUtf8File(recoveryFile);
                if (jsonText == null || jsonText.trim().isEmpty()) {
                    //noinspection ResultOfMethodCallIgnored
                    recoveryFile.delete();
                    return new ReadResult(false, null);
                }
                return new ReadResult(true, jsonText);
            } catch (Exception e) {
                return new ReadResult(false, null);
            }
        }

        static boolean confirmConsumed(final File filesDir, final String expectedScanId) {
            if (filesDir == null) {
                return false;
            }
            final File recoveryFile = getRecoveryFile(filesDir);
            if (!recoveryFile.exists() || !recoveryFile.isFile()) {
                return false;
            }
            final String trimmedExpected = expectedScanId != null ? expectedScanId.trim() : "";
            if (trimmedExpected.isEmpty()) {
                return recoveryFile.delete();
            }
            try {
                final String jsonText = readUtf8File(recoveryFile);
                final String storedScanId = extractTopLevelJsonStringField(jsonText, "scanId");
                if (trimmedExpected.equals(storedScanId)) {
                    return recoveryFile.delete();
                }
                return false;
            } catch (Exception e) {
                return false;
            }
        }

        /**
         * Pure-Java top-level JSON string field extractor (avoids Android org.json stub dependency in JVM tests).
         */
        static String extractTopLevelJsonStringField(final String jsonText, final String fieldName) {
            if (jsonText == null || fieldName == null || fieldName.isEmpty()) {
                return null;
            }
            final int n = jsonText.length();
            int depth = 0;
            String lastKeyAtDepth1 = null;
            boolean expectingValueAtDepth1 = false;

            for (int i = 0; i < n; i++) {
                final char ch = jsonText.charAt(i);
                if (ch == '"') {
                    final StringBuilder sb = new StringBuilder();
                    i++;
                    boolean closed = false;
                    while (i < n) {
                        final char sc = jsonText.charAt(i);
                        if (sc == '\\' && i + 1 < n) {
                            i++;
                            final char esc = jsonText.charAt(i);
                            switch (esc) {
                                case '"': sb.append('"'); break;
                                case '\\': sb.append('\\'); break;
                                case '/': sb.append('/'); break;
                                case 'b': sb.append('\b'); break;
                                case 'f': sb.append('\f'); break;
                                case 'n': sb.append('\n'); break;
                                case 'r': sb.append('\r'); break;
                                case 't': sb.append('\t'); break;
                                case 'u':
                                    if (i + 4 < n) {
                                        final String hex = jsonText.substring(i + 1, i + 5);
                                        try {
                                            sb.append((char) Integer.parseInt(hex, 16));
                                            i += 4;
                                        } catch (NumberFormatException ignored) {
                                            sb.append("\\u");
                                        }
                                    } else {
                                        sb.append("\\u");
                                    }
                                    break;
                                default:
                                    sb.append(esc);
                                    break;
                            }
                        } else if (sc == '"') {
                            closed = true;
                            break;
                        } else {
                            sb.append(sc);
                        }
                        i++;
                    }
                    if (!closed) {
                        return null;
                    }
                    if (depth == 1) {
                        final String strVal = sb.toString();
                        if (expectingValueAtDepth1) {
                            if (fieldName.equals(lastKeyAtDepth1)) {
                                return strVal;
                            }
                            expectingValueAtDepth1 = false;
                            lastKeyAtDepth1 = null;
                        } else {
                            lastKeyAtDepth1 = strVal;
                        }
                    }
                } else if (ch == '{' || ch == '[') {
                    if (depth == 1 && expectingValueAtDepth1) {
                        expectingValueAtDepth1 = false;
                        lastKeyAtDepth1 = null;
                    }
                    depth++;
                } else if (ch == '}' || ch == ']') {
                    if (depth == 1) {
                        expectingValueAtDepth1 = false;
                        lastKeyAtDepth1 = null;
                    }
                    depth = Math.max(0, depth - 1);
                } else if (depth == 1) {
                    if (ch == ':') {
                        expectingValueAtDepth1 = lastKeyAtDepth1 != null;
                    } else if (ch == ',') {
                        expectingValueAtDepth1 = false;
                        lastKeyAtDepth1 = null;
                    } else if (!Character.isWhitespace(ch) && expectingValueAtDepth1) {
                        // Non-string value (number, boolean, null)
                        expectingValueAtDepth1 = false;
                        lastKeyAtDepth1 = null;
                    }
                }
            }
            return null;
        }
    }
}
