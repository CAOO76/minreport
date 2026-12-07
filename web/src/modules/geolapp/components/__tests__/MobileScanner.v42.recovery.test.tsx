import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import * as SpatialScannerServiceMod from '../../core/services/spatialScannerService';
import {
    PENDING_SPATIAL_TARGET_STORAGE_KEY,
    PENDING_SPATIAL_TARGET_TTL_MS,
    clearPendingScanTarget,
    hydrateRestoredNativeScan,
    normalizeNativeSpatialScan,
    readPendingScanTarget,
    savePendingScanTarget,
    type RecoveredSpatialScan,
    type SpatialScanNativeResult,
} from '../../core/services/spatialScannerService';
import * as SpatialDeviceCapabilityMod from '../../core/services/spatialDeviceCapability';
import { dataService } from '../../core/services/DataService';
import * as StorageServiceMod from '../../core/services/StorageService';
import { mediaDigestorClient } from '../../../../core/media/MediaDigestorClient';
import { MobileScanner } from '../MobileScanner';

vi.mock('@capacitor/app', () => ({
    App: {
        addListener: vi.fn(async () => ({ remove: vi.fn().mockResolvedValue(undefined) })),
    },
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (_key: string, fallback?: string) => fallback || _key,
        i18n: { language: 'es', resolvedLanguage: 'es' },
    }),
}));

function makeOptimalCapability(): SpatialDeviceCapabilityMod.SpatialDeviceCapabilityReport {
    return {
        platform: 'android',
        manufacturer: 'Samsung',
        model: 'SM-G556B',
        device: 'xcover7',
        sdkInt: 34,
        arCoreAvailability: 'SUPPORTED_INSTALLED',
        arCoreSupported: true,
        depthApiSupported: true,
        rawDepthSupported: true,
        hasGyroscope: true,
        hasAccelerometer: true,
        camera2Level: 'FULL',
        tier: 'OPTIMAL_SPATIAL',
        reasons: [],
    };
}

function mockNativeSpatialCapable() {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const cap = makeOptimalCapability();
    vi.spyOn(SpatialDeviceCapabilityMod, 'getCachedSpatialDeviceCapability').mockReturnValue(cap);
    vi.spyOn(SpatialDeviceCapabilityMod, 'useSpatialDeviceCapability').mockReturnValue({
        capability: cap,
        loading: false,
        refresh: vi.fn(),
        requestInstall: vi.fn(),
    });
}

function makeValid29_5Scan(scanId = 'scan_ac4141_v42'): SpatialScanNativeResult {
    return normalizeNativeSpatialScan({
        scanId,
        scannerEngineVersion: '4.2.0-resilient-persist-java',
        orientationMode: 'LANDSCAPE_4_3',
        depthMode: 'VIO_MVS_OFFLINE',
        deviceModel: 'Samsung SM-G556B',
        coveragePct: 94.0,
        sectorsCovered: 15,
        sectorsTotal: 16,
        loopClosed: true,
        inSituMetrology: {
            volumeM3: 29.5,
            dimensionsM: { a: 7.0, b: 6.8, h: 2.7 },
            coveragePct: 94.0,
            sectorsCovered: 15,
            toeScore: 89,
            uncertaintyPct: 5.2,
            metrologyGrade: 'VALID_IN_SITU',
        },
    });
}

describe('MINREPORT ACOPIOS v4.2.0 — MobileScanner LMK Recovery, Autoguardado y Guard de Descarte', () => {
    beforeEach(() => {
        clearPendingScanTarget();
        vi.mocked(CapacitorApp.addListener).mockClear();
        vi.mocked(CapacitorApp.addListener).mockResolvedValue({
            remove: vi.fn().mockResolvedValue(undefined),
        });
    });

    afterEach(() => {
        clearPendingScanTarget();
        vi.restoreAllMocks();
    });

    it('Caso 1: isNewAssetMode === false (AC-4141) con inSituMetrology 29.5 m³ dispara autoguardado sin exigir segundo ✓ y aísla fallo de persistCaptureSessionOffline', async () => {
        mockNativeSpatialCapable();
        const scan = makeValid29_5Scan('scan_ac4141_autosave');
        const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/webp' });
        const paired = [{ blob, meta: { index: 0, mimeType: 'image/webp' } }];

        vi.spyOn(SpatialScannerServiceMod, 'startNativeSpatialScan').mockResolvedValue({
            scan,
            photoBlobs: [blob],
            pairedKeyframes: paired,
        });
        vi.spyOn(mediaDigestorClient, 'digestFile').mockResolvedValue({
            blob,
            sha256: 'a'.repeat(64),
            mimeType: 'image/webp',
            extension: 'webp',
            originalBytes: 1200,
            optimizedBytes: 4,
            savingsPct: 99,
        } as never);
        vi.spyOn(StorageServiceMod.storageService, 'uploadStockpileImage').mockResolvedValue({
            url: `offline-cas://${'a'.repeat(64)}.webp`,
            path: 'offline',
            size: 4,
            uploadedAt: new Date().toISOString(),
            sha256: 'a'.repeat(64),
            originalBytes: 1200,
            optimizedBytes: 4,
            savingsPct: 99,
        });
        const addMeasSpy = vi
            .spyOn(dataService, 'addMeasurement')
            .mockResolvedValue('meas_ac4141_295');
        const persistSessionSpy = vi
            .spyOn(SpatialScannerServiceMod, 'persistCaptureSessionOffline')
            .mockRejectedValue(new Error('Simulated session packaging error'));
        const confirmConsumedSpy = vi
            .spyOn(SpatialScannerServiceMod, 'confirmNativeScanConsumed')
            .mockResolvedValue({ cleared: true });
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const onSuccess = vi.fn();
        const onBack = vi.fn();

        render(
            <MobileScanner
                assetId="asset_1796243262685"
                assetName="AC-4141"
                autoStartScan
                onSuccess={onSuccess}
                onBack={onBack}
            />
        );

        await waitFor(() => {
            expect(addMeasSpy).toHaveBeenCalledTimes(1);
        });
        expect(addMeasSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                assetId: 'asset_1796243262685',
                volumen_m3: 29.5,
            })
        );

        await waitFor(() => {
            expect(confirmConsumedSpy).toHaveBeenCalledWith('scan_ac4141_autosave');
            expect(onSuccess).toHaveBeenCalledWith('meas_ac4141_295', undefined);
        });

        expect(persistSessionSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalled();
        expect(onBack).not.toHaveBeenCalled();
    });

    it('Caso 1b: si dataService.addMeasurement falla en autoguardado, permanece en stage RESULT con aviso y botón ✓ manual activo', async () => {
        mockNativeSpatialCapable();
        const scan = makeValid29_5Scan('scan_ac4141_fail_once');
        vi.spyOn(SpatialScannerServiceMod, 'startNativeSpatialScan').mockResolvedValue({
            scan,
            photoBlobs: [],
            pairedKeyframes: [],
        });
        const addMeasSpy = vi
            .spyOn(dataService, 'addMeasurement')
            .mockRejectedValueOnce(new Error('NETWORK_WRITE_FAILED'))
            .mockResolvedValueOnce('meas_ac4141_retry_ok');
        const confirmConsumedSpy = vi
            .spyOn(SpatialScannerServiceMod, 'confirmNativeScanConsumed')
            .mockResolvedValue({ cleared: true });
        const onSuccess = vi.fn();

        render(
            <MobileScanner
                assetId="asset_1796243262685"
                assetName="AC-4141"
                autoStartScan
                onSuccess={onSuccess}
                onBack={vi.fn()}
            />
        );

        await waitFor(() => {
            expect(screen.getByRole('alert')).toHaveTextContent('NETWORK_WRITE_FAILED');
        });
        expect(addMeasSpy).toHaveBeenCalledTimes(1);
        expect(onSuccess).not.toHaveBeenCalled();

        const manualSaveBtn = screen.getByRole('button', { name: 'GUARDAR MEDICIÓN' });
        expect(manualSaveBtn).not.toBeDisabled();
        fireEvent.click(manualSaveBtn);

        await waitFor(() => {
            expect(addMeasSpy).toHaveBeenCalledTimes(2);
            expect(confirmConsumedSpy).toHaveBeenCalledWith('scan_ac4141_fail_once');
            expect(onSuccess).toHaveBeenCalledWith('meas_ac4141_retry_ok', undefined);
        });
    });

    it('Caso 2: isNewAssetMode === true en stage RESULT bloquea arrow_back y backButton mostrando confirmación; solo llama onBack al confirmar descarte', async () => {
        mockNativeSpatialCapable();
        let backButtonHandler: (() => void) | null = null;
        vi.mocked(CapacitorApp.addListener).mockImplementation((async (
            eventName: string,
            cb: () => void
        ) => {
            if (eventName === 'backButton') {
                backButtonHandler = cb;
            }
            return { remove: vi.fn().mockResolvedValue(undefined) };
        }) as unknown as typeof CapacitorApp.addListener);

        const scan = makeValid29_5Scan('scan_new_asset_guard');
        vi.spyOn(SpatialScannerServiceMod, 'startNativeSpatialScan').mockResolvedValue({
            scan,
            photoBlobs: [],
            pairedKeyframes: [],
        });
        const confirmConsumedSpy = vi
            .spyOn(SpatialScannerServiceMod, 'confirmNativeScanConsumed')
            .mockResolvedValue({ cleared: true });
        const createAssetSpy = vi.spyOn(dataService, 'createAssetWithInitialMeasurement');
        const onBack = vi.fn();
        const onSuccess = vi.fn();

        render(
            <MobileScanner
                assetName="AC-NEW-01"
                draftAsset={{ name: 'AC-NEW-01', projectId: 'faena_1', projectName: 'FAENA NORTE' }}
                autoStartScan
                onSuccess={onSuccess}
                onBack={onBack}
            />
        );

        await waitFor(() => {
            expect(screen.getByText('29.5 m³')).toBeInTheDocument();
        });
        expect(createAssetSpy).not.toHaveBeenCalled();

        // Primer intento vía arrow_back: abre diálogo y bloquea salida
        fireEvent.click(screen.getByRole('button', { name: 'VOLVER' }));
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        expect(onBack).not.toHaveBeenCalled();

        // Conservar captura cierra el diálogo sin salir ni descartar
        fireEvent.click(screen.getByRole('button', { name: 'CONSERVAR CAPTURA' }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(onBack).not.toHaveBeenCalled();
        expect(confirmConsumedSpy).not.toHaveBeenCalled();

        // Botón físico Back de Android también activa el guard
        expect(backButtonHandler).not.toBeNull();
        backButtonHandler!();
        await waitFor(() => {
            expect(screen.getByRole('dialog')).toBeInTheDocument();
        });
        expect(onBack).not.toHaveBeenCalled();

        // Confirmar descarte llama confirmNativeScanConsumed y onBack
        fireEvent.click(screen.getByRole('button', { name: 'DESCARTAR' }));
        await waitFor(() => {
            expect(confirmConsumedSpy).toHaveBeenCalledWith('scan_new_asset_guard');
            expect(onBack).toHaveBeenCalledTimes(1);
        });
    });

    it('Caso 3: initialRecoveredScan evita startNativeSpatialScan e ingresa directamente la medición recuperada', async () => {
        mockNativeSpatialCapable();
        const startScanSpy = vi.spyOn(SpatialScannerServiceMod, 'startNativeSpatialScan');
        const addMeasSpy = vi
            .spyOn(dataService, 'addMeasurement')
            .mockResolvedValue('meas_recovered_4141');
        const confirmConsumedSpy = vi
            .spyOn(SpatialScannerServiceMod, 'confirmNativeScanConsumed')
            .mockResolvedValue({ cleared: true });
        const onSuccess = vi.fn();

        const recovered: RecoveredSpatialScan = {
            scan: makeValid29_5Scan('scan_lmk_recovered_01'),
            photoBlobs: [],
            pairedKeyframes: [],
            target: {
                assetId: 'asset_1796243262685',
                assetName: 'AC-4141',
                isNewAssetMode: false,
                startedAt: Date.now(),
            },
        };

        render(
            <MobileScanner
                assetId="asset_1796243262685"
                assetName="AC-4141"
                autoStartScan
                initialRecoveredScan={recovered}
                onSuccess={onSuccess}
                onBack={vi.fn()}
            />
        );

        await waitFor(() => {
            expect(addMeasSpy).toHaveBeenCalledTimes(1);
            expect(confirmConsumedSpy).toHaveBeenCalledWith('scan_lmk_recovered_01');
            expect(onSuccess).toHaveBeenCalledWith('meas_recovered_4141', undefined);
        });
        expect(startScanSpy).not.toHaveBeenCalled();
    });

    it('Caso 4: { cancelled: true, errorCode: SCAN_FINALIZE_FAILED, errorMessage: OOM } con autoStartScan muestra stage ERROR y no llama onBack()', async () => {
        mockNativeSpatialCapable();
        vi.spyOn(SpatialScannerServiceMod, 'startNativeSpatialScan').mockResolvedValue({
            scan: {
                cancelled: true,
                errorCode: 'SCAN_FINALIZE_FAILED',
                errorMessage: 'OOM',
            },
            photoBlobs: [],
            pairedKeyframes: [],
        });

        const onBack = vi.fn();
        render(
            <MobileScanner
                assetId="asset_1796243262685"
                assetName="AC-4141"
                autoStartScan
                onSuccess={vi.fn()}
                onBack={onBack}
            />
        );

        await waitFor(() => {
            expect(screen.getByRole('alert')).toHaveTextContent('SCAN_FINALIZE_FAILED: OOM');
        });
        expect(onBack).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'VOLVER A MEDIR' })).toBeInTheDocument();
    });

    it('Caso 4b: cancelación limpia del usuario sin error limpia pending target y llama onBack()', async () => {
        mockNativeSpatialCapable();
        vi.spyOn(SpatialScannerServiceMod, 'startNativeSpatialScan').mockResolvedValue({
            scan: { cancelled: true },
            photoBlobs: [],
            pairedKeyframes: [],
        });

        const onBack = vi.fn();
        render(
            <MobileScanner
                assetId="asset_1796243262685"
                assetName="AC-4141"
                autoStartScan
                onSuccess={vi.fn()}
                onBack={onBack}
            />
        );

        await waitFor(() => {
            expect(onBack).toHaveBeenCalledTimes(1);
        });
        expect(readPendingScanTarget()).toBeNull();
    });

    it('Helpers de target pendiente respetan TTL de 24h y hydrateRestoredNativeScan adjunta target', async () => {
        savePendingScanTarget({
            assetId: 'asset_1796243262685',
            assetName: 'AC-4141',
            isNewAssetMode: false,
            startedAt: Date.now(),
        });
        expect(readPendingScanTarget()?.assetId).toBe('asset_1796243262685');

        const hydrated = await hydrateRestoredNativeScan({
            scanId: 'scan_restored_ttl',
            inSituMetrology: {
                volumeM3: 29.5,
                dimensionsM: { a: 7.0, b: 6.8, h: 2.7 },
                coveragePct: 90,
                toeScore: 88,
                uncertaintyPct: 5.5,
                metrologyGrade: 'VALID_IN_SITU',
            },
        });
        expect(hydrated?.scan.scanId).toBe('scan_restored_ttl');
        expect(hydrated?.target?.assetId).toBe('asset_1796243262685');

        // Expiración > 24h
        window.localStorage.setItem(
            PENDING_SPATIAL_TARGET_STORAGE_KEY,
            JSON.stringify({
                assetId: 'asset_expired',
                isNewAssetMode: false,
                startedAt: Date.now() - PENDING_SPATIAL_TARGET_TTL_MS - 1000,
            })
        );
        expect(readPendingScanTarget()).toBeNull();
    });
});
