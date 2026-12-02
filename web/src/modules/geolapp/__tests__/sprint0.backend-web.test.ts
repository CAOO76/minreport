import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Capacitor } from '@capacitor/core';
import * as THREE from 'three';
import backendIndexSource from '../../../../../src/index.ts?raw';
import backendMediaRoutesSource from '../../../../../src/api/media.routes.ts?raw';
import {
    CaptureSessionPackageV2Schema as WebCaptureSessionPackageV2Schema,
    type CaptureSessionPackageV2,
} from '../../../contracts/acopios.contracts';
import {
    CAPTURE_SESSION_CAS_UPLOAD_CONCURRENCY,
    CAPTURE_SESSION_UPLOAD_TIMEOUT_MS,
    buildCaptureSessionHttpPayload,
    syncQueueEngine,
} from '../../../core/offline/SyncQueueEngine';
import { localCasFilesystem } from '../../../core/offline/LocalCasFilesystemService';
import { offlineStorage } from '../../../core/offline/OfflineStorage';
import { mediaDigestorClient } from '../../../core/media/MediaDigestorClient';
import * as CoreAuthFetchMod from '../../../core/network/coreAuthFetch';
import { applyStockpileVisualMaterialState } from '../components/StockpileTwin3D';
import {
    MobileScanner,
    resolveMeasurementHardwareTelemetry,
} from '../components/MobileScanner';
import { buildThreeGeometryFromDemGridV1 } from '../core/utils/demGridGeometry';
import * as SpatialScannerServiceMod from '../core/services/spatialScannerService';
import * as SpatialDeviceCapabilityMod from '../core/services/spatialDeviceCapability';
import * as StorageServiceMod from '../core/services/StorageService';
import { dataService } from '../core/services/DataService';
import {
    CasPreflightBatchRequestSchema,
} from '../../../../../src/contracts/media.contracts';
import {
    CaptureSessionPackageV2Schema as BackendCaptureSessionPackageV2Schema,
} from '../../../../../src/contracts/acopios.contracts';

function makeHexHash(index: number): string {
    return index.toString(16).padStart(64, '0');
}

function makePendingCaptureSession(keyframeCount: number): CaptureSessionPackageV2 {
    const keyframes = Array.from({ length: keyframeCount }, (_, i) => {
        const sha256 = makeHexHash(i + 1);
        return {
            index: i,
            sha256,
            offlineCasRef: `offline-cas://${sha256}.webp`,
            mimeType: 'image/webp' as const,
            originalBytes: 400_000,
            optimizedBytes: 60_000,
            savingsPct: 85,
            displayRotationDeg: 0,
            poseSE3: { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [i * 0.5, 1.5, 4.0] as [number, number, number] },
            intrinsics: { fx: 960, fy: 960, cx: 640, cy: 480, width: 1280, height: 960 },
            timestampNs: (i + 1) * 1_000_000_000,
            azimuthDeg: (i * 30) % 360,
            sharpnessScore: 140,
        };
    });

    const bundleSha = makeHexHash(999);

    return WebCaptureSessionPackageV2Schema.parse({
        sessionId: 'sess_sprint0_batch_01',
        schemaVersion: '2.0',
        tenantId: 'tenant-atacama-01',
        assetId: 'asset_acopio_sprint0',
        measurementId: 'meas_acopio_sprint0',
        capturedAt: 1700000000000,
        scannerEngineVersion: '2.0-vio-mvs',
        orientationMode: 'LANDSCAPE_4_3',
        depthMode: 'VIO_MVS_OFFLINE',
        deviceModel: 'Samsung SM-G556B',
        lifecycle_status: 'CAPTURED_OFFLINE_VALID',
        metrology_grade: 'VALID_IN_SITU',
        reconciliation_status: 'PENDING_CLOUD',
        keyframes,
        walkRingPoses: [
            [0, 1.5, 4],
            [4, 1.5, 0],
            [0, 1.5, -4],
            [-4, 1.5, 0],
        ],
        rawSpatialBundle: {
            sha256: bundleSha,
            offlineCasRef: `offline-cas://${bundleSha}.json`,
            originalBytes: 128_000,
            optimizedBytes: 128_000,
            savingsPct: 0,
        },
        inSituMetrology: {
            volumeM3: 48.2,
            baseLengthM: 8.1,
            baseWidthM: 6.4,
            heightMaxM: 2.9,
            footprintAreaM2: 40.7,
            groundPlane: { a: 0, b: 0, d: 0, slopeDeg: 1.2, toeScore: 91 },
            uncertaintyPct: 5.4,
            toeScore: 91,
            coveragePct: 92,
            occludedVolumePct: 1.8,
            zeroCellsInside: 0,
            loopDriftPct: 0.9,
            metrologyGrade: 'VALID_IN_SITU',
            metrologyReasons: [],
            engineVersion: '2.0-vio-mvs',
        },
        casIntegrity: {
            manifestSha256: bundleSha,
            totalOriginalBytes: keyframeCount * 400_000 + 128_000,
            totalOptimizedBytes: keyframeCount * 60_000 + 128_000,
            totalSavingsPct: 82.4,
        },
        reconciliation: {
            offlineInSituM3: 48.2,
        },
    });
}

describe('Sprint 0 — CORS Idempotency-Key (src/index.ts)', () => {
    it('incluye Idempotency-Key e idempotency-key en allowedHeaders y https://localhost en orígenes CORS', () => {
        const allowedHeadersMatch = backendIndexSource.match(/allowedHeaders:\s*\[([\s\S]*?)\]/);
        expect(allowedHeadersMatch).not.toBeNull();
        const block = allowedHeadersMatch![1];
        expect(block).toContain("'Idempotency-Key'");
        expect(block).toContain("'idempotency-key'");
        expect(backendIndexSource).toContain("'https://localhost'");
    });

    it('registra POST /cas-preflight-batch protegido con resolveMinReportSessionScope y concurrencia acotada en src/api/media.routes.ts', () => {
        expect(backendMediaRoutesSource).toContain("'/cas-preflight-batch'");
        expect(backendMediaRoutesSource).toContain('resolveMinReportSessionScope');
        expect(backendMediaRoutesSource).toContain('CasPreflightBatchRequestSchema.safeParse');
        expect(backendMediaRoutesSource).toContain('CasStorageService.preflightCheck(sha256, effectiveScope, ctx.tenantId)');
    });
});

describe('Sprint 0 — Contratos Batch Preflight CAS y Telemetría Hardware/Calibración', () => {
    it('valida hashes SHA-256 (1..64), normaliza a minúsculas y usa TENANT_PRIVATE por defecto', () => {
        const upperHash = 'A'.repeat(64);
        const parsed = CasPreflightBatchRequestSchema.parse({ hashes: [upperHash] });
        expect(parsed.hashes).toEqual(['a'.repeat(64)]);
        expect(parsed.scope).toBe('TENANT_PRIVATE');
        expect(parsed.profile).toBeUndefined();

        expect(CasPreflightBatchRequestSchema.safeParse({ hashes: [] }).success).toBe(false);
        expect(
            CasPreflightBatchRequestSchema.safeParse({
                hashes: Array.from({ length: 65 }, (_, i) => makeHexHash(i + 1)),
            }).success
        ).toBe(false);
        expect(
            CasPreflightBatchRequestSchema.safeParse({ hashes: ['not-a-sha256'] }).success
        ).toBe(false);
    });

    it('CaptureSessionPackageV2Schema backend acepta campos opcionales hardware/calibración en camelCase y snake_case sin romper payloads legacy', () => {
        const basePkg = {
            sessionId: 'sess_telemetry_01',
            capturedAt: 1700000000000,
            inSituMetrology: {
                volumeM3: 32.5,
                uncertaintyPct: 4.5,
                toeScore: 88,
                metrologyGrade: 'VALID_IN_SITU',
            },
        };

        // Sin telemetría hardware/calibración (retrocompatible)
        const legacy = BackendCaptureSessionPackageV2Schema.parse(basePkg);
        expect(legacy.deviceModel).toBeUndefined();
        expect(legacy.calibrationId).toBeUndefined();
        expect(legacy.calibrationScaleFactor).toBeUndefined();
        expect(legacy.scannerEngineVersion).toBeUndefined();

        // Con snake_case
        const snake = BackendCaptureSessionPackageV2Schema.parse({
            ...basePkg,
            device_model: 'Samsung SM-G556B',
            calibration_id: 'cal_2026_001',
            calibration_scale_factor: 1.024,
            scanner_engine_version: '2.0-vio-mvs',
        });
        expect(snake.deviceModel).toBe('Samsung SM-G556B');
        expect(snake.calibrationId).toBe('cal_2026_001');
        expect(snake.calibrationScaleFactor).toBe(1.024);
        expect(snake.scannerEngineVersion).toBe('2.0-vio-mvs');

        // Con camelCase
        const camel = BackendCaptureSessionPackageV2Schema.parse({
            ...basePkg,
            deviceModel: 'Samsung SM-G736B',
            calibrationId: 'cal_2026_002',
            calibrationScaleFactor: 0.985,
            scannerEngineVersion: '2.1-vio-depth',
        });
        expect(camel.deviceModel).toBe('Samsung SM-G736B');
        expect(camel.calibrationId).toBe('cal_2026_002');
        expect(camel.calibrationScaleFactor).toBe(0.985);
        expect(camel.scannerEngineVersion).toBe('2.1-vio-depth');
    });

    it('resolveMeasurementHardwareTelemetry propaga device_model, calibration_id, calibration_scale_factor y scanner_engine_version con fallback limpio', () => {
        const fromScan = resolveMeasurementHardwareTelemetry({
            spatialScan: {
                deviceModel: 'Samsung SM-G556B',
                calibrationId: 'cal_scan_01',
                calibrationScaleFactor: 1.015,
                scannerEngineVersion: '2.0-vio-mvs',
            },
        });
        expect(fromScan).toEqual({
            device_model: 'Samsung SM-G556B',
            calibration_id: 'cal_scan_01',
            calibration_scale_factor: 1.015,
            scanner_engine_version: '2.0-vio-mvs',
        });

        // Fallback a capability + calibración válida en caché cuando faltan en spatialScan
        const fromFallback = resolveMeasurementHardwareTelemetry({
            spatialScan: null,
            capability: { manufacturer: 'Samsung', model: 'SM-G736B' },
            cachedCalibration: {
                calibrated: true,
                scaleFactor: 0.992,
                referenceDistanceM: 2.0,
                calibratedAt: Date.now(),
                calibrationId: 'cal_cached_02',
            },
        });
        expect(fromFallback).toEqual({
            device_model: 'Samsung SM-G736B',
            calibration_id: 'cal_cached_02',
            calibration_scale_factor: 0.992,
        });

        // Sin datos presentes devuelve objeto vacío sin inyectar claves undefined
        const empty = resolveMeasurementHardwareTelemetry({
            spatialScan: null,
            capability: null,
            cachedCalibration: null,
        });
        expect(Object.keys(empty)).toHaveLength(0);
    });
});

describe('Sprint 0 — SyncQueueEngine: Batch CAS Preflight + Pool Concurrencia 5 + Guardado Único', () => {
    const origFetch = globalThis.fetch;

    beforeEach(() => {
        globalThis.fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        vi.restoreAllMocks();
    });

    it('ejecuta 1 llamada cas-preflight-batch, sube faltantes con concurrencia máxima 5 y persiste sesión una sola vez al completar Etapa 1', async () => {
        expect(CAPTURE_SESSION_CAS_UPLOAD_CONCURRENCY).toBe(5);
        const session = makePendingCaptureSession(12); // 12 keyframes + 1 bundle = 13 hashes pendientes
        let savedSession: any = { ...session, updatedAt: Date.now() };
        const tasks: any[] = [
            {
                id: 'task_batch_parallel_01',
                type: 'CAPTURE_SESSION_UPLOAD',
                payload: {
                    sessionId: session.sessionId,
                    assetId: session.assetId,
                    measurementId: session.measurementId,
                    tenantId: session.tenantId,
                },
                timestamp: new Date().toISOString(),
                attempts: 0,
                status: 'PENDING',
            },
        ];

        const preHitHashes = new Set([session.keyframes[0].sha256, session.keyframes[1].sha256, session.keyframes[2].sha256]);
        let batchCalls = 0;
        let unitPreflightCalls = 0;
        let uploadCalls = 0;
        let inFlightUploads = 0;
        let maxInFlightUploads = 0;
        const saveCaptureSessionSpy = vi
            .spyOn(offlineStorage, 'saveCaptureSession')
            .mockImplementation(async (s) => {
                savedSession = { ...s, updatedAt: Date.now() };
            });

        vi.spyOn(offlineStorage, 'getCaptureSession').mockImplementation(async () => savedSession);
        vi.spyOn(offlineStorage, 'getOfflineMetadata').mockResolvedValue(null);
        vi.spyOn(offlineStorage, 'putOfflineMetadata').mockResolvedValue(undefined);
        vi.spyOn(offlineStorage, 'getStockpileMeasurement').mockResolvedValue(null);
        vi.spyOn(offlineStorage, 'getAllSyncTasks').mockImplementation(async () => [...tasks]);
        vi.spyOn(offlineStorage, 'putSyncTask').mockImplementation(async (t) => {
            const idx = tasks.findIndex((x) => x.id === t.id);
            if (idx >= 0) tasks[idx] = t;
            else tasks.push(t);
        });
        vi.spyOn(offlineStorage, 'deleteSyncTask').mockImplementation(async (id) => {
            const idx = tasks.findIndex((x) => x.id === id);
            if (idx >= 0) tasks.splice(idx, 1);
        });

        vi.spyOn(localCasFilesystem, 'getBlob').mockImplementation(async (sha) => ({
            blob: new Blob([JSON.stringify({ pointsM: [[0, 1, 0]] })], { type: 'application/json' }),
            record: {
                sha256: sha,
                mimeType: 'application/octet-stream',
                profile: 'IMAGE_FIELD_EVIDENCE',
                scope: 'TENANT_PRIVATE',
                tenantId: session.tenantId,
                filename: `${sha}.webp`,
                originalBytes: 120,
                optimizedBytes: 60,
                updatedAt: Date.now(),
            },
        }));

        vi.spyOn(CoreAuthFetchMod, 'coreAuthFetch').mockImplementation(async (url, init) => {
            const urlStr = String(url);
            if (urlStr === '/api/media/cas-preflight-batch') {
                batchCalls += 1;
                const body = JSON.parse(String(init?.body || '{}')) as { hashes: string[]; scope: string };
                expect(body.hashes).toHaveLength(13);
                expect(body.scope).toBe('TENANT_PRIVATE');
                const results: Record<string, { exists: boolean; descriptor?: { downloadUrl: string } }> = {};
                for (const h of body.hashes) {
                    if (preHitHashes.has(h)) {
                        results[h] = {
                            exists: true,
                            descriptor: {
                                downloadUrl: `/api/media/blob/tenant/${session.tenantId}/${h}.webp`,
                            },
                        };
                    } else {
                        results[h] = { exists: false };
                    }
                }
                return new Response(JSON.stringify({ results }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }

            if (urlStr.startsWith('/api/media/cas-preflight/')) {
                unitPreflightCalls += 1;
                return new Response(JSON.stringify({ exists: false }), { status: 200 });
            }

            if (urlStr === '/api/media/digest-upload') {
                uploadCalls += 1;
                inFlightUploads += 1;
                maxInFlightUploads = Math.max(maxInFlightUploads, inFlightUploads);
                await new Promise((resolve) => setTimeout(resolve, 15));
                inFlightUploads -= 1;
                const fakeSha = makeHexHash(500 + uploadCalls);
                return new Response(
                    JSON.stringify({
                        descriptor: {
                            downloadUrl: `/api/media/blob/tenant/${session.tenantId}/${fakeSha}.webp`,
                        },
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } }
                );
            }

            if (urlStr.includes('/capture-sessions')) {
                return new Response(
                    JSON.stringify({
                        lifecycle_status: 'CLOUD_3D_VERIFIED',
                        effectiveVolumeM3: 48.2,
                        reconciliation: { status: 'AUTO_CONCILIATED', deltaPct: 0 },
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } }
                );
            }

            return new Response('{}', { status: 200 });
        });

        await syncQueueEngine.drainQueue();

        expect(batchCalls).toBe(1);
        expect(unitPreflightCalls).toBe(0);
        expect(uploadCalls).toBe(10); // 13 pendientes - 3 hits en batch
        expect(maxInFlightUploads).toBe(5);
        // 3 escrituras totales: (1) SYNCING_RAW_CAS, (2) único guardado en finally tras Etapa 1, (3) CLOUD_3D_VERIFIED
        expect(saveCaptureSessionSpy).toHaveBeenCalledTimes(3);
        expect(savedSession.lifecycle_status).toBe('CLOUD_3D_VERIFIED');
        expect(savedSession.keyframes.every((kf: any) => Boolean(kf.remoteCasUrl))).toBe(true);
        expect(Boolean(savedSession.rawSpatialBundle?.remoteCasUrl)).toBe(true);
    });

    it('hace fallback automático al flujo unitario /api/media/cas-preflight/:sha256 cuando batch responde 404 y persiste progreso parcial en finally si falla', async () => {
        const session = makePendingCaptureSession(3); // 3 keyframes + 1 bundle = 4 pendientes
        let savedSession: any = { ...session, updatedAt: Date.now() };
        const tasks: any[] = [
            {
                id: 'task_fallback_404',
                type: 'CAPTURE_SESSION_UPLOAD',
                payload: {
                    sessionId: session.sessionId,
                    assetId: session.assetId,
                    measurementId: session.measurementId,
                    tenantId: session.tenantId,
                },
                timestamp: new Date().toISOString(),
                attempts: 0,
                status: 'PENDING',
            },
        ];

        const unitPreflightSeen: string[] = [];
        const saveCaptureSessionSpy = vi
            .spyOn(offlineStorage, 'saveCaptureSession')
            .mockImplementation(async (s) => {
                savedSession = { ...s, updatedAt: Date.now() };
            });

        vi.spyOn(offlineStorage, 'getCaptureSession').mockImplementation(async () => savedSession);
        vi.spyOn(offlineStorage, 'getOfflineMetadata').mockResolvedValue(null);
        vi.spyOn(offlineStorage, 'putOfflineMetadata').mockResolvedValue(undefined);
        vi.spyOn(offlineStorage, 'getAllSyncTasks').mockImplementation(async () => [...tasks]);
        vi.spyOn(offlineStorage, 'putSyncTask').mockImplementation(async (t) => {
            const idx = tasks.findIndex((x) => x.id === t.id);
            if (idx >= 0) tasks[idx] = t;
            else tasks.push(t);
        });
        vi.spyOn(offlineStorage, 'deleteSyncTask').mockImplementation(async (id) => {
            const idx = tasks.findIndex((x) => x.id === id);
            if (idx >= 0) tasks.splice(idx, 1);
        });

        vi.spyOn(localCasFilesystem, 'getBlob').mockImplementation(async (sha) => {
            // Simular fallo en el bundle para verificar persistencia parcial en finally
            if (sha === session.rawSpatialBundle?.sha256) {
                return null;
            }
            return {
                blob: new Blob(['ok'], { type: 'image/webp' }),
                record: {
                    sha256: sha,
                    mimeType: 'image/webp',
                    profile: 'IMAGE_FIELD_EVIDENCE',
                    scope: 'TENANT_PRIVATE',
                    tenantId: session.tenantId,
                    filename: `${sha}.webp`,
                    originalBytes: 100,
                    optimizedBytes: 50,
                    updatedAt: Date.now(),
                },
            };
        });

        vi.spyOn(CoreAuthFetchMod, 'coreAuthFetch').mockImplementation(async (url) => {
            const urlStr = String(url);
            if (urlStr === '/api/media/cas-preflight-batch') {
                return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
            }
            if (urlStr.startsWith('/api/media/cas-preflight/')) {
                const sha = decodeURIComponent(urlStr.replace('/api/media/cas-preflight/', ''));
                unitPreflightSeen.push(sha);
                if (sha === session.keyframes[0].sha256) {
                    return new Response(
                        JSON.stringify({
                            exists: true,
                            descriptor: {
                                downloadUrl: `/api/media/blob/tenant/${session.tenantId}/${sha}.webp`,
                            },
                        }),
                        { status: 200 }
                    );
                }
                return new Response(JSON.stringify({ exists: false }), { status: 200 });
            }
            if (urlStr === '/api/media/digest-upload') {
                return new Response(
                    JSON.stringify({
                        descriptor: {
                            downloadUrl: `/api/media/blob/tenant/${session.tenantId}/${makeHexHash(777)}.webp`,
                        },
                    }),
                    { status: 200 }
                );
            }
            return new Response('{}', { status: 200 });
        });

        await syncQueueEngine.drainQueue();

        expect(unitPreflightSeen.length).toBeGreaterThanOrEqual(1);
        expect(unitPreflightSeen).toContain(session.keyframes[0].sha256);
        // Al fallar el bundle (404 no reintentable), finally persiste en 1 sola llamada el progreso parcial de los keyframes ya subidos
        expect(saveCaptureSessionSpy).toHaveBeenCalledTimes(2); // (1) SYNCING_RAW_CAS + (2) finally parcial
        expect(savedSession.keyframes[0].remoteCasUrl).toContain(session.keyframes[0].sha256);
    });
});

describe('Sprint 0 — StockpileTwin3D: Protección de Texturas Fotográficas Reales', () => {
    it('conserva color blanco neutro (0xffffff) cuando mat.map está presente en modo sólido sin teñir a cobre 0xc68346', () => {
        const geometry = new THREE.BoxGeometry(1, 1, 1);
        const photoTexture = new THREE.Texture();
        const texturedStdMat = new THREE.MeshStandardMaterial({
            color: 0xc68346,
            map: photoTexture,
        });
        const untexturedStdMat = new THREE.MeshStandardMaterial({
            color: 0xffffff,
        });
        const texturedBasicMat = new THREE.MeshBasicMaterial({
            color: 0xc68346,
            map: photoTexture,
        });

        const group = new THREE.Group();
        group.add(new THREE.Mesh(geometry, texturedStdMat));
        group.add(new THREE.Mesh(geometry, untexturedStdMat));
        group.add(new THREE.Mesh(geometry, texturedBasicMat));

        // Modo sólido sin wireframe ni capa de confianza -> protege textura real con 0xffffff
        applyStockpileVisualMaterialState(group, false, false);
        expect(texturedStdMat.color.getHex()).toBe(0xffffff);
        expect(texturedStdMat.emissive.getHex()).toBe(0x000000);
        expect(texturedStdMat.wireframe).toBe(false);
        expect(texturedStdMat.vertexColors).toBe(false);

        // Material sin textura conserva cobre industrial MINREPORT #C68346
        expect(untexturedStdMat.color.getHex()).toBe(0xc68346);

        // MeshBasicMaterial con textura también preserva 0xffffff
        expect(texturedBasicMat.color.getHex()).toBe(0xffffff);

        // En wireframe sigue aplicando cian técnico #00AEEF
        applyStockpileVisualMaterialState(group, true, false);
        expect(texturedStdMat.wireframe).toBe(true);
        expect(texturedStdMat.color.getHex()).toBe(0x00aeef);
        expect(texturedStdMat.emissive.getHex()).toBe(0x004966);
        expect(texturedBasicMat.color.getHex()).toBe(0x00aeef);

        // Volver a sólido restaura 0xffffff en textura y 0xc68346 en malla sin textura
        applyStockpileVisualMaterialState(group, false, false);
        expect(texturedStdMat.color.getHex()).toBe(0xffffff);
        expect(untexturedStdMat.color.getHex()).toBe(0xc68346);

        geometry.dispose();
        photoTexture.dispose();
        texturedStdMat.dispose();
        untexturedStdMat.dispose();
        texturedBasicMat.dispose();
    });
});

describe('v4.0.0 — Paridad CaptureSessionPackageV2 (36 KF + 8,000+ pts), Timeout >= 90s, Diagnóstico y DEM Suavizado', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('buildCaptureSessionHttpPayload con 36 keyframes + 8,200 pointsM + groundSamplesM + targetAnchor + calibrationScaleFactor pasa Backend CaptureSessionPackageV2Schema sin HTTP 400', () => {
        const session = makePendingCaptureSession(36);
        // Simular URLs CAS ya subidas y edge cases (hex mayúscula, pitch IMU fuera de rango, image/jpg)
        session.keyframes = session.keyframes.map((kf, idx) => ({
            ...kf,
            sha256: idx === 0 ? kf.sha256.toUpperCase() : kf.sha256,
            mimeType: idx === 1 ? 'image/jpg' : 'image/webp',
            pitchDeg: idx === 2 ? -94.2 : -15.4,
            remoteCasUrl: `/api/media/blob/tenant/${session.tenantId}/${kf.sha256.toLowerCase()}.webp`,
        }));
        session.rawSpatialBundle = {
            ...session.rawSpatialBundle!,
            remoteCasUrl: `/api/media/blob/tenant/${session.tenantId}/${session.rawSpatialBundle!.sha256}.json`,
        };
        session.calibrationId = 'cal_v40_001';
        session.calibrationScaleFactor = 1.032;
        session.targetAnchor = { x: 0.42, y: 0.08, z: -0.31, source: 'ARCORE_ANCHOR' };
        session.inSituMetrology.loopDriftPct = 115;

        const pointsM: Array<[number, number, number]> = Array.from({ length: 8200 }, (_, i) => {
            const theta = (i / 8200) * Math.PI * 2 * 18;
            const r = 3.5 * Math.sqrt((i % 820) / 820);
            return [
                Number((r * Math.cos(theta)).toFixed(3)),
                Number((2.5 * (1 - r / 3.5)).toFixed(3)),
                Number((r * Math.sin(theta)).toFixed(3)),
            ];
        });
        const groundSamplesM: Array<[number, number, number]> = Array.from({ length: 360 }, (_, i) => {
            const theta = (i / 360) * Math.PI * 2;
            return [
                Number((4.2 * Math.cos(theta)).toFixed(3)),
                0.0,
                Number((4.2 * Math.sin(theta)).toFixed(3)),
            ];
        });

        const httpPayload = buildCaptureSessionHttpPayload(
            session,
            {
                pointsM,
                groundSamplesM,
                targetAnchor: session.targetAnchor,
                calibrationId: 'cal_v40_001',
                calibrationScaleFactor: 1.032,
            },
            'es'
        );

        const parsed = BackendCaptureSessionPackageV2Schema.safeParse(httpPayload);
        expect(parsed.success).toBe(true);
        if (!parsed.success) {
            throw new Error(JSON.stringify(parsed.error.flatten()));
        }
        expect(parsed.data.keyframes).toHaveLength(36);
        expect(parsed.data.keyframes[0].sha256).toBe(session.keyframes[0].sha256.toLowerCase());
        expect(parsed.data.keyframes[1].mimeType).toBe('image/jpeg');
        expect(parsed.data.keyframes[2].imuPitchDeg).toBe(-90);
        expect(parsed.data.pointsM).toHaveLength(8200);
        expect(parsed.data.groundSamplesM).toHaveLength(360);
        expect(parsed.data.targetAnchor).toEqual({
            x: 0.42,
            y: 0.08,
            z: -0.31,
            source: 'ARCORE_ANCHOR',
        });
        expect(parsed.data.calibrationId).toBe('cal_v40_001');
        expect(parsed.data.calibrationScaleFactor).toBe(1.032);
        expect(parsed.data.inSituMetrology.loopDriftPct).toBe(100);
    });

    it('SyncQueueEngine usa timeout >= 90_000 ms en POST capture-sessions y persiste diagnóstico explícito ante HTTP 400 / 500', async () => {
        expect(CAPTURE_SESSION_UPLOAD_TIMEOUT_MS).toBeGreaterThanOrEqual(90_000);

        const makeReadySession = (suffix: string) => {
            const s = makePendingCaptureSession(4);
            s.sessionId = `sess_diag_${suffix}`;
            s.measurementId = `meas_diag_${suffix}`;
            s.keyframes = s.keyframes.map((kf) => ({
                ...kf,
                remoteCasUrl: `/api/media/blob/tenant/${s.tenantId}/${kf.sha256}.webp`,
            }));
            s.rawSpatialBundle = null;
            return s;
        };

        // Caso A: HTTP 400 con details Zod -> DEAD_LETTER + diagnóstico explícito en offlineStorage + evento UI
        const session400 = makeReadySession('400');
        let savedSession400: any = { ...session400, updatedAt: Date.now() };
        let savedMeas400: any = {
            id: session400.measurementId,
            assetId: session400.assetId,
            tenantId: session400.tenantId,
            payload: { id: session400.measurementId, volumen_m3: 48.2 },
            timestamp: session400.capturedAt,
            synced: false,
        };
        const metaStore = new Map<string, any>();
        const tasks400: any[] = [
            {
                id: 'task_diag_400',
                type: 'CAPTURE_SESSION_UPLOAD',
                payload: {
                    sessionId: session400.sessionId,
                    assetId: session400.assetId,
                    measurementId: session400.measurementId,
                    tenantId: session400.tenantId,
                },
                timestamp: new Date().toISOString(),
                attempts: 0,
                status: 'PENDING',
            },
        ];

        vi.spyOn(offlineStorage, 'getCaptureSession').mockImplementation(async () => savedSession400);
        vi.spyOn(offlineStorage, 'saveCaptureSession').mockImplementation(async (s) => {
            savedSession400 = { ...s, updatedAt: Date.now() };
        });
        vi.spyOn(offlineStorage, 'getStockpileMeasurement').mockImplementation(async () => savedMeas400);
        vi.spyOn(offlineStorage, 'saveStockpileMeasurement').mockImplementation(async (m) => {
            savedMeas400 = m;
        });
        vi.spyOn(offlineStorage, 'getOfflineMetadata').mockResolvedValue(null);
        vi.spyOn(offlineStorage, 'putOfflineMetadata').mockImplementation(async (k, v) => {
            metaStore.set(k, v);
        });
        vi.spyOn(offlineStorage, 'getAllSyncTasks').mockImplementation(async () => [...tasks400]);
        vi.spyOn(offlineStorage, 'putSyncTask').mockImplementation(async (t) => {
            const idx = tasks400.findIndex((x) => x.id === t.id);
            if (idx >= 0) tasks400[idx] = t;
            else tasks400.push(t);
        });
        vi.spyOn(offlineStorage, 'deleteSyncTask').mockImplementation(async (id) => {
            const idx = tasks400.findIndex((x) => x.id === id);
            if (idx >= 0) tasks400.splice(idx, 1);
        });

        let seenAbortSignal = false;
        const syncErrorEvents: any[] = [];
        const onSyncErr = (ev: Event) => {
            syncErrorEvents.push((ev as CustomEvent).detail);
        };
        window.addEventListener('minreport:capture-session-sync-error', onSyncErr);

        vi.spyOn(CoreAuthFetchMod, 'coreAuthFetch').mockImplementation(async (_url, init) => {
            seenAbortSignal = init?.signal instanceof AbortSignal;
            return new Response(
                JSON.stringify({
                    error: 'Payload CaptureSessionPackageV2 inválido.',
                    details: { fieldErrors: { pointsM: ['Array must contain at most 25000 element(s)'] } },
                }),
                { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
        });

        const origFetch = globalThis.fetch;
        globalThis.fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
        try {
            await syncQueueEngine.drainQueue();
        } finally {
            globalThis.fetch = origFetch;
            window.removeEventListener('minreport:capture-session-sync-error', onSyncErr);
        }

        expect(seenAbortSignal).toBe(true);
        expect(tasks400[0].status).toBe('DEAD_LETTER');
        expect(tasks400[0].httpStatus).toBe(400);
        expect(tasks400[0].lastError).toContain('pointsM');
        expect(savedSession400.reconciliation.rejectionReason).toContain('pointsM');
        expect(savedSession400.syncDiagnostic.httpStatus).toBe(400);
        expect(savedMeas400.payload.sync_http_status).toBe(400);
        expect(savedMeas400.payload.sync_error_message).toContain('pointsM');
        expect(metaStore.get(`capture_session_sync_error_${session400.sessionId}`)).toMatchObject({
            httpStatus: 400,
        });
        expect(syncErrorEvents).toHaveLength(1);
        expect(syncErrorEvents[0].httpStatus).toBe(400);

        // Caso B: HTTP 500 -> FAILED reintentable + diagnóstico guardado en offlineStorage + SyncState.lastError
        const session500 = makeReadySession('500');
        let savedSession500: any = { ...session500, updatedAt: Date.now() };
        let savedMeas500: any = {
            id: session500.measurementId,
            assetId: session500.assetId,
            tenantId: session500.tenantId,
            payload: { id: session500.measurementId, volumen_m3: 48.2 },
            timestamp: session500.capturedAt,
            synced: false,
        };
        const tasks500: any[] = [
            {
                id: 'task_diag_500',
                type: 'CAPTURE_SESSION_UPLOAD',
                payload: {
                    sessionId: session500.sessionId,
                    assetId: session500.assetId,
                    measurementId: session500.measurementId,
                    tenantId: session500.tenantId,
                },
                timestamp: new Date().toISOString(),
                attempts: 0,
                status: 'PENDING',
            },
        ];

        vi.spyOn(offlineStorage, 'getCaptureSession').mockImplementation(async () => savedSession500);
        vi.spyOn(offlineStorage, 'saveCaptureSession').mockImplementation(async (s) => {
            savedSession500 = { ...s, updatedAt: Date.now() };
        });
        vi.spyOn(offlineStorage, 'getStockpileMeasurement').mockImplementation(async () => savedMeas500);
        vi.spyOn(offlineStorage, 'saveStockpileMeasurement').mockImplementation(async (m) => {
            savedMeas500 = m;
        });
        vi.spyOn(offlineStorage, 'getAllSyncTasks').mockImplementation(async () => [...tasks500]);
        vi.spyOn(offlineStorage, 'putSyncTask').mockImplementation(async (t) => {
            const idx = tasks500.findIndex((x) => x.id === t.id);
            if (idx >= 0) tasks500[idx] = t;
            else tasks500.push(t);
        });
        vi.spyOn(CoreAuthFetchMod, 'coreAuthFetch').mockResolvedValue(
            new Response(
                JSON.stringify({ error: 'Cloud Run SfM/MVS worker sobrecargado' }),
                { status: 500, headers: { 'Content-Type': 'application/json' } }
            )
        );
        const origFetch500 = globalThis.fetch;
        globalThis.fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
        try {
            await syncQueueEngine.drainQueue();
        } finally {
            globalThis.fetch = origFetch500;
        }

        expect(tasks500[0].status).toBe('FAILED');
        expect(tasks500[0].httpStatus).toBe(500);
        expect(tasks500[0].lastError).toContain('500');
        expect(syncQueueEngine.getState().lastError).toContain('500');
        expect(savedSession500.syncDiagnostic.httpStatus).toBe(500);
        expect(savedMeas500.payload.sync_http_status).toBe(500);
        expect(metaStore.get(`capture_session_sync_error_${session500.sessionId}`)).toMatchObject({
            httpStatus: 500,
        });
    });

    it('MobileScanner encola CAPTURE_SESSION_UPLOAD con 36 keyframes + 8,200 pointsM + groundSamplesM + targetAnchor en flujo offline->cloud', async () => {
        vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
        const optimalCap: SpatialDeviceCapabilityMod.SpatialDeviceCapabilityReport = {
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
        vi.spyOn(SpatialDeviceCapabilityMod, 'getCachedSpatialDeviceCapability').mockReturnValue(
            optimalCap
        );
        vi.spyOn(SpatialDeviceCapabilityMod, 'useSpatialDeviceCapability').mockReturnValue({
            capability: optimalCap,
            loading: false,
            refresh: vi.fn(),
            requestInstall: vi.fn(),
        });

        const pointsM: Array<[number, number, number]> = Array.from({ length: 8200 }, (_, i) => [
            Number(((i % 100) * 0.05).toFixed(3)),
            Number((1.2 * Math.sin((i % 50) * 0.06)).toFixed(3)),
            Number((Math.floor(i / 100) * 0.05).toFixed(3)),
        ]);
        const groundSamplesM: Array<[number, number, number]> = Array.from({ length: 120 }, (_, i) => [
            Number((4.5 * Math.cos((i / 120) * Math.PI * 2)).toFixed(3)),
            0,
            Number((4.5 * Math.sin((i / 120) * Math.PI * 2)).toFixed(3)),
        ]);
        const pairedKeyframes = Array.from({ length: 36 }, (_, i) => ({
            blob: new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46, i])], { type: 'image/webp' }),
            meta: {
                index: i,
                mimeType: 'image/webp',
                originalBytes: 350_000,
                optimizedBytes: 55_000,
                savingsPct: 84.3,
                displayRotationDeg: 0,
                poseSE3: { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [i * 0.2, 1.5, 4.0] as [number, number, number] },
                intrinsics: { fx: 960, fy: 960, cx: 640, cy: 480, width: 1280, height: 960 },
                timestampNs: (i + 1) * 1_000_000_000,
                azimuthDeg: i * 10,
                pitchDeg: -14,
                sharpnessScore: 150,
            },
        }));

        const scanResult: SpatialScannerServiceMod.SpatialScanNativeResult = {
            scanId: 'scan_v40_mobile_36kf',
            scannerEngineVersion: '4.0.0-sfm-mvs-sovereign-java',
            orientationMode: 'LANDSCAPE_4_3',
            depthMode: 'VIO_MVS_OFFLINE',
            deviceModel: 'Samsung SM-G556B',
            coveragePct: 96.0,
            sectorsCovered: 15,
            sectorsTotal: 16,
            loopClosed: true,
            calibrationScaleFactor: 1.02,
            targetAnchor: { x: 0.35, y: 0.05, z: -0.25, source: 'ARCORE_ANCHOR' },
            pointsM,
            groundSamplesM,
            walkRingPoses: [
                { x: 0, y: 1.5, z: 4.5, ts: 1000 },
                { x: 4.5, y: 1.5, z: 0, ts: 2000 },
            ],
            keyframesV2: pairedKeyframes.map((p) => p.meta),
            inSituMetrology: {
                volumeM3: 32.07,
                footprintAreaM2: 38.5,
                heightMaxM: 2.5,
                baseLengthM: 7.0,
                baseWidthM: 7.0,
                groundPlane: { a: 0, b: 0, d: 0, slopeDeg: 0.5, toeScore: 92 },
                uncertaintyPct: 4.8,
                coveragePct: 96.0,
                sectorsCovered: 15,
                toeScore: 92,
                metrologyGrade: 'VALID_IN_SITU',
                targetAnchor: { x: 0.35, y: 0.05, z: -0.25, source: 'ARCORE_ANCHOR' },
            },
        };

        vi.spyOn(SpatialScannerServiceMod, 'startNativeSpatialScan').mockResolvedValue({
            scan: scanResult,
            photoBlobs: pairedKeyframes.map((p) => p.blob),
            pairedKeyframes,
        });
        vi.spyOn(StorageServiceMod.storageService, 'uploadStockpileImage').mockResolvedValue({
            url: `offline-cas://${makeHexHash(1)}.webp`,
            path: 'offline',
            size: 55_000,
            uploadedAt: new Date().toISOString(),
            sha256: makeHexHash(1),
            originalBytes: 350_000,
            optimizedBytes: 55_000,
            savingsPct: 84.3,
        });
        vi.spyOn(dataService, 'addMeasurement').mockResolvedValue('meas_v40_001');
        vi.spyOn(mediaDigestorClient, 'digestFile').mockImplementation(async (blob) => {
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const tag = (bytes[4] ?? 0) + 10;
            return {
                blob,
                sha256: makeHexHash(tag),
                mimeType: 'image/webp',
                extension: 'webp',
                originalBytes: 350_000,
                optimizedBytes: blob.size,
                savingsPct: 84.3,
            } as any;
        });

        const casSaved = new Map<string, Blob>();
        vi.spyOn(localCasFilesystem, 'putBlob').mockImplementation(async (rec) => {
            casSaved.set(rec.sha256, rec.blob);
            return {} as any;
        });
        let persistedSession: CaptureSessionPackageV2 | null = null;
        vi.spyOn(offlineStorage, 'saveCaptureSession').mockImplementation(async (s) => {
            persistedSession = s;
        });
        const enqueuedTasks: Array<{ type: string; payload: any }> = [];
        vi.spyOn(syncQueueEngine, 'enqueueTask').mockImplementation(async (type, payload) => {
            enqueuedTasks.push({ type, payload });
            return `task_${enqueuedTasks.length}`;
        });
        vi.spyOn(syncQueueEngine, 'triggerReconnectSync').mockResolvedValue(undefined);

        const onSuccess = vi.fn();
        const onBack = vi.fn();
        render(
            React.createElement(MobileScanner, {
                assetId: 'asset_ac1254',
                assetName: 'AC-1254',
                autoStartScan: true,
                onBack,
                onSuccess,
            })
        );

        await waitFor(() => {
            expect(screen.getByText(/32\.1 m³|32\.07 m³/)).toBeInTheDocument();
        });

        const saveBtn = screen.getByRole('button', { name: 'GUARDAR MEDICIÓN' });
        fireEvent.click(saveBtn);

        await waitFor(() => {
            expect(onSuccess).toHaveBeenCalledWith('meas_v40_001', undefined);
        });

        expect(persistedSession).not.toBeNull();
        expect(persistedSession!.keyframes).toHaveLength(36);
        expect(persistedSession!.targetAnchor).toEqual({
            x: 0.35,
            y: 0.05,
            z: -0.25,
            source: 'ARCORE_ANCHOR',
        });
        expect(persistedSession!.rawSpatialBundle?.sha256).toBeDefined();
        const bundleBlob = casSaved.get(persistedSession!.rawSpatialBundle!.sha256);
        expect(bundleBlob).toBeDefined();
        const bundleJson = JSON.parse(await bundleBlob!.text());
        expect(bundleJson.pointsM).toHaveLength(8200);
        expect(bundleJson.groundSamplesM).toHaveLength(120);
        expect(bundleJson.targetAnchor).toEqual(scanResult.targetAnchor);

        expect(enqueuedTasks.some((t) => t.type === 'CAPTURE_SESSION_UPLOAD')).toBe(true);
        expect(enqueuedTasks.some((t) => t.type === 'GEOLAPP_SPATIAL_ANALYZE')).toBe(false);
    });

    it('demGridGeometry en dem_grid_v2 suaviza el borde a h = 0 sin faldones acantilados verticales, mantiene cierre watertight y tinVolumeM3 preciso', () => {
        // Cono Ø 7 m × H 2.5 m (V analítico = 32.07 m³) con margen exterior de ceros
        const cellSizeM = 0.25;
        const nx = 33;
        const nz = 33;
        const radiusM = 3.5;
        const heightM = 2.5;
        const originX = -(nx * cellSizeM) * 0.5;
        const originZ = -(nz * cellSizeM) * 0.5;
        const heightsM = new Array<number>(nx * nz).fill(0);
        const confidenceMask = new Array<number>(nx * nz).fill(0);
        const rgbBytes = new Uint8Array(nx * nz * 3);

        for (let iz = 0; iz < nz; iz++) {
            for (let ix = 0; ix < nx; ix++) {
                const x = originX + (ix + 0.5) * cellSizeM;
                const z = originZ + (iz + 0.5) * cellSizeM;
                const r = Math.hypot(x, z);
                const idx = iz * nx + ix;
                if (r < radiusM) {
                    const h = heightM * (1 - r / radiusM);
                    if (h > 0.015) {
                        heightsM[idx] = Number(h.toFixed(4));
                        confidenceMask[idx] = 2;
                        rgbBytes[idx * 3] = 175;
                        rgbBytes[idx * 3 + 1] = 118;
                        rgbBytes[idx * 3 + 2] = 68;
                    }
                }
            }
        }

        let bin = '';
        for (let i = 0; i < rgbBytes.length; i++) bin += String.fromCharCode(rgbBytes[i]);
        const rgbB64 = btoa(bin);

        const built = buildThreeGeometryFromDemGridV1({
            format: 'dem_grid_v2',
            nx,
            nz,
            cellSizeM,
            originX,
            originZ,
            heightsM,
            confidenceMask,
            rgbB64,
            groundPlane: { a: 0, b: 0, d: 0, slopeDeg: 0 },
        });

        expect(built).not.toBeNull();
        expect(built!.hasPhotoVertexColors).toBe(true);

        // 1. tinVolumeM3 dentro de ±3% del volumen analítico 32.07 m³
        const analyticVol = (Math.PI * radiusM * radiusM * heightM) / 3;
        const relErrPct = (Math.abs(built!.tinVolumeM3 - analyticVol) / analyticVol) * 100;
        expect(relErrPct).toBeLessThanOrEqual(3.0);

        // 2. Sin faldones verticales (ningún vértice vertical con normal puramente horizontal |ny| < 0.05)
        const pos = built!.geometry.getAttribute('position');
        const norm = built!.geometry.getAttribute('normal');
        const idxAttr = built!.geometry.getIndex()!;
        let verticalSkirtVerts = 0;
        for (let i = 0; i < pos.count; i++) {
            const ny = norm.getY(i);
            if (Math.abs(ny) < 0.05) {
                verticalSkirtVerts++;
            }
        }
        expect(verticalSkirtVerts).toBe(0);

        // 3. Cierre watertight estricto: cada arista dirigida A->B tiene su opuesta exacta B->A por posición 3D
        const keyAt = (vi: number) =>
            `${Math.round(pos.getX(vi) * 10000)},${Math.round(pos.getY(vi) * 10000)},${Math.round(pos.getZ(vi) * 10000)}`;
        const edgeCounts = new Map<string, number>();
        for (let t = 0; t < idxAttr.count; t += 3) {
            const tri = [idxAttr.getX(t), idxAttr.getX(t + 1), idxAttr.getX(t + 2)];
            for (let e = 0; e < 3; e++) {
                const a = keyAt(tri[e]);
                const b = keyAt(tri[(e + 1) % 3]);
                const edgeKey = `${a}->${b}`;
                edgeCounts.set(edgeKey, (edgeCounts.get(edgeKey) || 0) + 1);
            }
        }
        let openEdges = 0;
        for (const [edgeKey, count] of edgeCounts.entries()) {
            const [a, b] = edgeKey.split('->');
            const oppositeCount = edgeCounts.get(`${b}->${a}`) || 0;
            if (oppositeCount !== count) {
                openEdges++;
            }
        }
        expect(openEdges).toBe(0);

        built!.geometry.dispose();
    });
});
