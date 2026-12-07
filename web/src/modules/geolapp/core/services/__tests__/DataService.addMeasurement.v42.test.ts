import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {
    OfflineCasBlobRecord,
    StockpileMeasurementRecord,
    StockpileSurveyRecord,
} from '../../../../../core/offline/OfflineStorage';
import type { SyncTask } from '../../../../../core/offline/SyncQueueEngine';
import type { StockpileAsset } from '../../types/GeolappTypes';

const mockState = vi.hoisted(() => ({
    metadata: new Map<string, unknown>(),
    measurements: new Map<string, StockpileMeasurementRecord>(),
    surveys: new Map<string, StockpileSurveyRecord>(),
    tasks: new Map<string, SyncTask>(),
    casBlobs: new Map<string, OfflineCasBlobRecord>(),
    setDoc: vi.fn(),
    getDoc: vi.fn(),
    getDocs: vi.fn(),
    onSnapshot: vi.fn(() => () => {}),
}));

vi.mock('../../../../../core/offline/OfflineStorage', () => ({
    offlineStorage: {
        putOfflineMetadata: vi.fn(async (key: string, value: unknown) => {
            mockState.metadata.set(key, value);
        }),
        getOfflineMetadata: vi.fn(async (key: string) =>
            mockState.metadata.has(key) ? mockState.metadata.get(key) : null
        ),
        saveStockpileMeasurement: vi.fn(async (rec: StockpileMeasurementRecord) => {
            mockState.measurements.set(rec.id, rec);
        }),
        getStockpileMeasurement: vi.fn(async (id: string) => mockState.measurements.get(id) ?? null),
        getStockpileMeasurementsByAsset: vi.fn(async (assetId: string, tenantId?: string) =>
            Array.from(mockState.measurements.values())
                .filter(
                    (m) => m.assetId === assetId && (!tenantId || m.tenantId === tenantId)
                )
                .sort((a, b) => b.timestamp - a.timestamp)
        ),
        getAllStockpileMeasurements: vi.fn(async (tenantId?: string) =>
            Array.from(mockState.measurements.values())
                .filter((m) => !tenantId || m.tenantId === tenantId)
                .sort((a, b) => b.timestamp - a.timestamp)
        ),
        deleteStockpileMeasurement: vi.fn(async (id: string) => {
            mockState.measurements.delete(id);
        }),
        saveStockpileSurvey: vi.fn(async (rec: StockpileSurveyRecord) => {
            mockState.surveys.set(rec.id, rec);
        }),
        deleteStockpileSurvey: vi.fn(async (id: string) => {
            mockState.surveys.delete(id);
        }),
        putSyncTask: vi.fn(async (task: SyncTask) => {
            mockState.tasks.set(task.id, { ...task });
        }),
        getAllSyncTasks: vi.fn(async () =>
            Array.from(mockState.tasks.values()).map((t) => ({ ...t }))
        ),
        deleteSyncTask: vi.fn(async (id: string) => {
            mockState.tasks.delete(id);
        }),
        getCasBlob: vi.fn(async (sha: string) => mockState.casBlobs.get(sha) ?? null),
    },
}));

vi.mock('../../../../../config/firebase', () => ({
    auth: { currentUser: { uid: 'uid-field-01' } },
    db: { __mockDb: true },
    storage: { __mockStorage: true },
}));

vi.mock('firebase/firestore', () => ({
    collection: vi.fn((_db: unknown, ...segments: string[]) => ({ path: segments.join('/') })),
    deleteDoc: vi.fn(),
    doc: vi.fn((_db: unknown, ...segments: string[]) => ({ path: segments.join('/') })),
    getDoc: mockState.getDoc,
    getDocs: mockState.getDocs,
    onSnapshot: mockState.onSnapshot,
    query: vi.fn((ref: unknown) => ref),
    setDoc: mockState.setDoc,
    where: vi.fn(() => ({})),
}));

vi.mock('firebase/storage', () => ({
    ref: vi.fn((_storage: unknown, path: string) => ({ fullPath: path })),
    uploadBytes: vi.fn(),
    getDownloadURL: vi.fn(),
}));

vi.mock('../../../../../core/network/coreAuthFetch', () => ({
    coreAuthFetch: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
    Capacitor: { isNativePlatform: () => false },
}));

vi.mock('@capacitor/network', () => ({
    Network: {
        getStatus: vi.fn(async () => ({ connected: true })),
        addListener: vi.fn(async () => ({ remove: vi.fn() })),
    },
}));

vi.mock('../StorageService', () => ({
    storageService: { setTenantId: vi.fn() },
}));

import { DataService } from '../DataService';
import {
    StockpileMeasurementSyncSchema,
    syncQueueEngine,
} from '../../../../../core/offline/SyncQueueEngine';
import { offlineStorage } from '../../../../../core/offline/OfflineStorage';

const TENANT_ID = 'tenant-atacama-v42';
const ASSET_ID = 'AC-4141';

function buildOldConciliatedAsset(overrides: Partial<StockpileAsset> = {}): StockpileAsset {
    return {
        id: ASSET_ID,
        tenantId: TENANT_ID,
        accountId: TENANT_ID,
        name: 'AC-4141',
        clase: 'mineral',
        status: 'ACTIVE',
        createdAt: 1700000000000,
        createdBy: 'uid-field-01',
        updatedAt: 1700000010000,
        last_measured_at: 1700000010000,
        last_volume_m3: 75.44,
        last_weight_t: 120.7,
        volumen: 75.44,
        volume_m3: 75.44,
        weight_t: 120.7,
        peso_final_toneladas: 120.7,
        offline_in_situ_m3: 75.44,
        cloud_refined_m3: 75.44,
        reconciliation_delta_pct: 2.1,
        reconciliation_status: 'AUTO_CONCILIATED',
        mesh_url: 'https://storage/old.glb',
        mesh_sha256: 'a'.repeat(64),
        mesh_source: 'CLOUD_SFM',
        tin_volume_m3: 75.44,
        density_factor: 1.6,
        ...overrides,
    };
}

describe('MINREPORT ACOPIOS v4.2.0 — DataService.addMeasurement Offline-First & SyncQueue parity', () => {
    let ds: DataService;

    beforeEach(async () => {
        mockState.metadata.clear();
        mockState.measurements.clear();
        mockState.surveys.clear();
        mockState.tasks.clear();
        mockState.casBlobs.clear();
        mockState.setDoc.mockReset();
        mockState.getDoc.mockReset();
        mockState.getDocs.mockReset();
        mockState.onSnapshot.mockClear();

        Object.defineProperty(window.navigator, 'onLine', {
            configurable: true,
            value: true,
        });

        mockState.getDocs.mockResolvedValue({ docs: [] });

        ds = new DataService();
        ds.setTenantContext({ tenantId: TENANT_ID, userId: 'uid-field-01' });

        // Sembrar acopio AC-4141 existente (75.44 m³, AUTO_CONCILIATED, mesh_url antigua)
        const existingAsset = buildOldConciliatedAsset();
        mockState.metadata.set(`geolapp:${TENANT_ID}:asset_ids`, [ASSET_ID]);
        mockState.metadata.set(`geolapp:${TENANT_ID}:asset:${ASSET_ID}`, existingAsset);
        mockState.measurements.set('meas_old_4141', {
            id: 'meas_old_4141',
            assetId: ASSET_ID,
            tenantId: TENANT_ID,
            timestamp: 1700000010000,
            synced: true,
            payload: {
                id: 'meas_old_4141',
                assetId: ASSET_ID,
                tenantId: TENANT_ID,
                accountId: TENANT_ID,
                timestamp: 1700000010000,
                volumen_m3: 75.44,
                peso_t: 120.7,
                photo_url: 'https://storage/old-photo.webp',
                method: 'digital',
                cloud_refined_m3: 75.44,
                reconciliation_status: 'AUTO_CONCILIATED',
                mesh_url: 'https://storage/old.glb',
            },
        });
    });

    afterEach(() => {
        ds.cleanupListeners();
        vi.restoreAllMocks();
    });

    it('1. addMeasurement persiste localmente y limpia cloud_refined_m3 / mesh_url cuando setDoc falla por red', async () => {
        const callOrder: string[] = [];
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const refreshSpy = vi.spyOn(syncQueueEngine, 'refreshPendingCount');

        const origPutMeta = offlineStorage.putOfflineMetadata;
        const origSaveMeas = offlineStorage.saveStockpileMeasurement;

        vi.mocked(offlineStorage.putOfflineMetadata).mockImplementationOnce(async (k, v) => {
            callOrder.push(`putMeta:${k}`);
            return origPutMeta(k, v);
        });
        vi.mocked(offlineStorage.saveStockpileMeasurement).mockImplementationOnce(async (rec) => {
            callOrder.push(`saveMeas:${rec.id}`);
            return origSaveMeas(rec);
        });

        mockState.setDoc.mockImplementation(async () => {
            callOrder.push('setDoc');
            throw new Error('NetworkError: Failed to reach Firestore');
        });

        const measId = await ds.addMeasurement({
            assetId: ASSET_ID,
            tenantId: TENANT_ID,
            timestamp: 1700000099000,
            volumen_m3: 29.5,
            peso_t: 47.2,
            photo_url: 'https://storage/new-photo.webp',
            method: 'digital',
            cloud_refined_m3: null,
            reconciliation_delta_pct: null,
            reconciliation_status: 'PENDING_CLOUD',
            geometry: {
                type: 'CONO_ELIPTICO',
                dimensions: { a: 3.1, b: 2.9, h: 3.2 },
            },
        });

        expect(measId).toMatch(/^meas_/);
        expect(mockState.setDoc).toHaveBeenCalledTimes(2);
        expect(warnSpy).toHaveBeenCalled();
        expect(refreshSpy).toHaveBeenCalled();

        // Orden estricto: toda persistencia local antes de cualquier setDoc remoto
        const assetKey = `geolapp:${TENANT_ID}:asset:${ASSET_ID}`;
        const putMetaIdx = callOrder.indexOf(`putMeta:${assetKey}`);
        const saveMeasIdx = callOrder.indexOf(`saveMeas:${measId}`);
        const setDocIdx = callOrder.indexOf('setDoc');
        expect(putMetaIdx).toBeGreaterThanOrEqual(0);
        expect(saveMeasIdx).toBeGreaterThan(putMetaIdx);
        expect(setDocIdx).toBeGreaterThan(saveMeasIdx);

        // Medición persistida localmente en IndexedDB mock
        const savedMeas = mockState.measurements.get(measId);
        expect(savedMeas).toBeDefined();
        expect(savedMeas?.payload.volumen_m3).toBe(29.5);
        expect(savedMeas?.synced).toBe(false);

        // K.asset actualizado inmediatamente a 29.5 y valores Cloud obsoletos limpiados a null
        const storedAsset = mockState.metadata.get(assetKey) as StockpileAsset;
        expect(storedAsset).toBeDefined();
        expect(storedAsset.last_volume_m3).toBe(29.5);
        expect(storedAsset.volumen).toBe(29.5);
        expect(storedAsset.volume_m3).toBe(29.5);
        expect(storedAsset.offline_in_situ_m3).toBe(29.5);
        expect(storedAsset.cloud_refined_m3).toBeNull();
        expect(storedAsset.reconciliation_delta_pct).toBeNull();
        expect(storedAsset.mesh_url).toBeNull();
        expect(storedAsset.mesh_sha256).toBeNull();
        expect(storedAsset.mesh_source).toBeNull();
        expect(storedAsset.tin_volume_m3).toBeNull();
        expect(storedAsset.reconciliation_status).toBe('PENDING_CLOUD');
        expect(typeof storedAsset.updatedAt).toBe('number');
        expect(storedAsset.updatedAt!).toBeGreaterThan(1700000010000);

        // Tareas encoladas en sync_queue para recuperación posterior
        const queuedTypes = Array.from(mockState.tasks.values()).map((t) => t.type);
        expect(queuedTypes).toContain('STOCKPILE_SURVEY');
        expect(queuedTypes).toContain('STOCKPILE_MEASUREMENT');
    });

    it('2. hydrateRemoteDocToLocal con doc remoto viejo (75.44 m³) mientras hay tarea pendiente en sync_queue NO sobrescribe 29.5 m³', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        mockState.setDoc.mockRejectedValue(new Error('Network offline'));

        await ds.addMeasurement({
            assetId: ASSET_ID,
            tenantId: TENANT_ID,
            timestamp: 1700000099000,
            volumen_m3: 29.5,
            peso_t: 47.2,
            photo_url: 'https://storage/new-photo.webp',
            method: 'digital',
            cloud_refined_m3: null,
            reconciliation_status: 'PENDING_CLOUD',
        });

        // Confirmar que setDoc falló y dejó tarea PENDING en sync_queue
        const pendingSurvey = Array.from(mockState.tasks.values()).find(
            (t) => t.type === 'STOCKPILE_SURVEY' && t.payload?.id === ASSET_ID
        );
        expect(pendingSurvey?.status).toBe('PENDING');

        // Simular doc remoto obsoleto (75.44 m³) llegando vía onSnapshot / getAllAssets
        const staleRemoteDoc = {
            ...buildOldConciliatedAsset(),
            updatedAt: 1700000010000,
            last_measured_at: 1700000010000,
        };

        const hydrated = await (ds as unknown as {
            hydrateRemoteDocToLocal: (raw: Record<string, unknown>) => Promise<StockpileAsset | null>;
        }).hydrateRemoteDocToLocal(staleRemoteDoc);

        expect(hydrated?.last_volume_m3).toBe(29.5);
        expect(hydrated?.cloud_refined_m3).toBeNull();
        expect(hydrated?.mesh_url).toBeNull();

        const cachedAsset = mockState.metadata.get(
            `geolapp:${TENANT_ID}:asset:${ASSET_ID}`
        ) as StockpileAsset;
        expect(cachedAsset.last_volume_m3).toBe(29.5);
        expect(cachedAsset.reconciliation_status).toBe('PENDING_CLOUD');

        // Incluso si sync_queue estuviera vacía, existingLocal más reciente tampoco debe ser sobrescrito
        mockState.tasks.clear();
        const hydratedWhenNewer = await (ds as unknown as {
            hydrateRemoteDocToLocal: (raw: Record<string, unknown>) => Promise<StockpileAsset | null>;
        }).hydrateRemoteDocToLocal(staleRemoteDoc);

        expect(hydratedWhenNewer?.last_volume_m3).toBe(29.5);
        expect(
            (mockState.metadata.get(`geolapp:${TENANT_ID}:asset:${ASSET_ID}`) as StockpileAsset)
                .last_volume_m3
        ).toBe(29.5);
    });

    it('3. StockpileMeasurementSyncSchema acepta calibration_scale_factor 0.78 y 1.22 y rechaza 0.74 / 1.26', () => {
        const basePayload = {
            id: 'meas_sync_01',
            assetId: ASSET_ID,
            tenantId: TENANT_ID,
            volumen_m3: 29.5,
            timestamp: 1700000099000,
        };

        expect(
            StockpileMeasurementSyncSchema.safeParse({
                ...basePayload,
                calibration_scale_factor: 0.78,
            }).success
        ).toBe(true);

        expect(
            StockpileMeasurementSyncSchema.safeParse({
                ...basePayload,
                calibration_scale_factor: 1.22,
            }).success
        ).toBe(true);

        expect(
            StockpileMeasurementSyncSchema.safeParse({
                ...basePayload,
                calibration_scale_factor: 0.74,
            }).success
        ).toBe(false);

        expect(
            StockpileMeasurementSyncSchema.safeParse({
                ...basePayload,
                calibration_scale_factor: 1.26,
            }).success
        ).toBe(false);
    });
});
