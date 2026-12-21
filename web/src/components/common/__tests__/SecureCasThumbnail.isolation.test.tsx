import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../config/firebase', () => ({
    auth: {
        currentUser: {
            getIdToken: vi.fn(async () => 'mock-id-token'),
        },
        authStateReady: vi.fn(async () => undefined),
    },
}));

import {
    clearPrivateCasBlobCache,
    fetchPrivateCasBlobUrl,
    getTenantCasCacheName,
    purgePrivateTenantCaches,
} from '../SecureCasThumbnail';

const SHA_SHARED = 'f'.repeat(64);
const SHARED_URL = `/api/media/blob/tenant/shared-check/${SHA_SHARED}.webp`;

interface MockCacheStore {
    store: Map<string, Response>;
    match: ReturnType<typeof vi.fn>;
    put: ReturnType<typeof vi.fn>;
}

function createMockCacheStorage() {
    const cachesMap = new Map<string, MockCacheStore>();

    const getOrCreate = (name: string): MockCacheStore => {
        let entry = cachesMap.get(name);
        if (!entry) {
            const store = new Map<string, Response>();
            entry = {
                store,
                match: vi.fn(async (key: RequestInfo | URL) => {
                    const strKey = typeof key === 'string' ? key : key.toString();
                    return store.get(strKey);
                }),
                put: vi.fn(async (key: RequestInfo | URL, response: Response) => {
                    const strKey = typeof key === 'string' ? key : key.toString();
                    store.set(strKey, response);
                }),
            };
            cachesMap.set(name, entry);
        }
        return entry;
    };

    const api = {
        open: vi.fn(async (name: string) => getOrCreate(name)),
        keys: vi.fn(async () => Array.from(cachesMap.keys())),
        delete: vi.fn(async (name: string) => cachesMap.delete(name)),
        has: vi.fn(async (name: string) => cachesMap.has(name)),
        _map: cachesMap,
        _seed(name: string) {
            return getOrCreate(name);
        },
    };

    return api;
}

describe('SecureCasThumbnail — aislamiento multi-tenant, purga offline y reglas Workbox', () => {
    const fetchMock = vi.fn();
    let mockCaches: ReturnType<typeof createMockCacheStorage>;
    let blobSeq = 0;
    const blobContentByUrl = new Map<string, string>();
    const createObjectURLMock = vi.fn();
    const revokeObjectURLMock = vi.fn();
    const origCreateObjectURL = globalThis.URL.createObjectURL;
    const origRevokeObjectURL = globalThis.URL.revokeObjectURL;

    beforeEach(() => {
        clearPrivateCasBlobCache();
        blobSeq = 0;
        blobContentByUrl.clear();
        mockCaches = createMockCacheStorage();

        createObjectURLMock.mockReset().mockImplementation((blob: Blob) => {
            const url = `blob:isolated-${++blobSeq}`;
            if (typeof blob.text === 'function') {
                void blob.text().then((txt) => blobContentByUrl.set(url, txt));
            }
            return url;
        });
        revokeObjectURLMock.mockReset();

        fetchMock.mockReset().mockImplementation(async (_url: string, init?: RequestInit) => {
            const headers = (init?.headers || {}) as Record<string, string>;
            const tenant = headers['X-Active-Account-Id'] || 'none';
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'image/webp' }),
                blob: async () => new Blob([`payload:${tenant}`], { type: 'image/webp' }),
            };
        });

        vi.stubGlobal('fetch', fetchMock);
        globalThis.URL.createObjectURL = createObjectURLMock;
        globalThis.URL.revokeObjectURL = revokeObjectURLMock;
        Object.defineProperty(window, 'caches', {
            value: mockCaches,
            configurable: true,
            writable: true,
        });
    });

    afterEach(() => {
        clearPrivateCasBlobCache();
        globalThis.URL.createObjectURL = origCreateObjectURL;
        globalThis.URL.revokeObjectURL = origRevokeObjectURL;
        vi.unstubAllGlobals();
    });

    it('aísla estrictamente caché en memoria y Cache API entre tenantA y tenantB para la misma URL', async () => {
        const urlA = await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantA', { variant: 'full' });
        const urlB = await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantB', { variant: 'full' });

        expect(urlA).not.toBe(urlB);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(mockCaches._map.has(getTenantCasCacheName('tenantA'))).toBe(true);
        expect(mockCaches._map.has(getTenantCasCacheName('tenantB'))).toBe(true);

        // Hit en memoria aislado por tenant
        const urlA2 = await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantA', { variant: 'full' });
        const urlB2 = await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantB', { variant: 'full' });
        expect(urlA2).toBe(urlA);
        expect(urlB2).toBe(urlB);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        // Hit en caché offline aislado por tenant (sin red)
        clearPrivateCasBlobCache();
        fetchMock.mockRejectedValue(new Error('offline'));

        const offlineA = await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantA', { variant: 'full' });
        const offlineB = await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantB', { variant: 'full' });
        expect(offlineA).not.toBe(offlineB);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        await vi.waitFor(() => {
            expect(blobContentByUrl.get(offlineA)).toBe('payload:tenantA');
            expect(blobContentByUrl.get(offlineB)).toBe('payload:tenantB');
        });
    });

    it('separa variantes thumb y full dentro del mismo tenant', async () => {
        const thumbUrl = await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantA', { variant: 'thumb' });
        const fullUrl = await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantA', { variant: 'full' });
        expect(thumbUrl).not.toBe(fullUrl);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('rechaza respuesta de Cache API si el header X-Minreport-Tenant-Id no coincide con tenant activo', async () => {
        const poisonedCache = mockCaches._seed(getTenantCasCacheName('tenantB'));
        poisonedCache.store.set(
            SHARED_URL,
            new Response('payload:tenantA', {
                status: 200,
                headers: {
                    'Content-Type': 'image/webp',
                    'X-Minreport-Tenant-Id': 'tenantA',
                },
            })
        );

        const urlB = await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantB', { variant: 'full' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => {
            expect(blobContentByUrl.get(urlB)).toBe('payload:tenantB');
        });
    });

    it('purgePrivateTenantCaches(tenantId) elimina solo el namespace del tenant indicado y limpia memoria', async () => {
        await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantA');
        await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantB');
        mockCaches._seed('api-cache');
        mockCaches._seed('media-cas-immutable-cache');

        await purgePrivateTenantCaches('tenantA');

        expect(revokeObjectURLMock).toHaveBeenCalled();
        expect(mockCaches._map.has('minreport-cas-tenant-tenantA')).toBe(false);
        expect(mockCaches._map.has('minreport-cas-tenant-tenantB')).toBe(true);
        expect(mockCaches._map.has('api-cache')).toBe(true);
        expect(mockCaches._map.has('media-cas-immutable-cache')).toBe(true);
    });

    it('purgePrivateTenantCaches() elimina todos los minreport-cas-tenant-* y api-cache preservando caché público', async () => {
        await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantA');
        await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantB');
        mockCaches._seed('api-cache');
        mockCaches._seed('media-cas-immutable-cache');

        await purgePrivateTenantCaches();

        expect(revokeObjectURLMock).toHaveBeenCalled();
        expect(mockCaches._map.has('minreport-cas-tenant-tenantA')).toBe(false);
        expect(mockCaches._map.has('minreport-cas-tenant-tenantB')).toBe(false);
        expect(mockCaches._map.has('api-cache')).toBe(false);
        expect(mockCaches._map.has('media-cas-immutable-cache')).toBe(true);
    });

    it('no repuebla memoria ni Cache API si purgePrivateTenantCaches() corre con un fetch en vuelo', async () => {
        let resolveFetch!: (value: unknown) => void;
        fetchMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFetch = resolve;
                })
        );

        const pending = fetchPrivateCasBlobUrl(SHARED_URL, 'tenantA', { variant: 'full' });
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        await purgePrivateTenantCaches();

        resolveFetch({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'image/webp' }),
            blob: async () => new Blob(['payload:stale-tenantA'], { type: 'image/webp' }),
        });

        await pending;

        expect(mockCaches._map.has('minreport-cas-tenant-tenantA')).toBe(false);
        fetchMock.mockClear();
        await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantA', { variant: 'full' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('degrada gracefully cuando window.caches no está disponible', async () => {
        Object.defineProperty(window, 'caches', {
            value: undefined,
            configurable: true,
            writable: true,
        });

        const url = await fetchPrivateCasBlobUrl(SHARED_URL, 'tenantA');
        expect(url).toMatch(/^blob:isolated-/);
        await expect(purgePrivateTenantCaches()).resolves.toBeUndefined();
    });

    it('web/vite.config.ts aplica NetworkOnly a /api/media/blob/tenant/ y /api/media/cas/ y restringe CacheFirst a públicos inmutables', () => {
        const viteConfigPath = path.resolve(__dirname, '../../../../vite.config.ts');
        const source = fs.readFileSync(viteConfigPath, 'utf-8');

        const startIdx = source.indexOf('runtimeCaching: [');
        expect(startIdx).toBeGreaterThan(-1);
        const block = source.slice(startIdx);
        const endIdx = block.indexOf('                ]\n');
        expect(endIdx).toBeGreaterThan(0);
        const runtimeCachingSrc = block.slice(0, endIdx);

        // Extraer bloques { urlPattern, handler, options? } por evaluación controlada
        const rulePatternRegex =
            /urlPattern:\s*(\(\{\s*url\s*\}\)\s*=>[\s\S]*?),\s*handler:\s*'([^']+)'(?:\s*,\s*options:\s*\{[\s\S]*?cacheName:\s*'([^']+)')?/g;

        const rules: Array<{
            match: (ctx: { url: URL }) => boolean;
            handler: string;
            cacheName?: string;
        }> = [];

        let m: RegExpExecArray | null;
        while ((m = rulePatternRegex.exec(runtimeCachingSrc)) !== null) {
            const matchFn = new Function(`return (${m[1]});`)() as (ctx: { url: URL }) => boolean;
            rules.push({
                match: matchFn,
                handler: m[2],
                cacheName: m[3],
            });
        }

        expect(rules.length).toBeGreaterThanOrEqual(3);

        // 1. La primera regla para /tenant/ y /cas/ debe ser NetworkOnly
        expect(rules[0].handler).toBe('NetworkOnly');
        const tenantUrl = new URL('https://app.minreport.cl/api/media/blob/tenant/t1/abc.webp');
        const casUrl = new URL('https://app.minreport.cl/api/media/cas/abc.pdf');
        const oemUrl = new URL('https://app.minreport.cl/api/media/blob/global_oem/abc.webp');
        const symUrl = new URL('https://app.minreport.cl/api/media/blob/symbology/abc.svg');
        const fbStorageUrl = new URL('https://firebasestorage.googleapis.com/v0/b/x/o/file.pdf');
        const apiUrl = new URL('https://app.minreport.cl/api/projects/123');

        expect(rules[0].match({ url: tenantUrl })).toBe(true);
        expect(rules[0].match({ url: casUrl })).toBe(true);
        expect(rules[0].match({ url: oemUrl })).toBe(false);
        expect(rules[0].match({ url: symUrl })).toBe(false);

        const immutableRule = rules.find((r) => r.cacheName === 'media-cas-immutable-cache');
        expect(immutableRule).toBeDefined();
        expect(immutableRule!.handler).toBe('CacheFirst');
        expect(immutableRule!.match({ url: oemUrl })).toBe(true);
        expect(immutableRule!.match({ url: symUrl })).toBe(true);
        expect(immutableRule!.match({ url: tenantUrl })).toBe(false);
        expect(immutableRule!.match({ url: casUrl })).toBe(false);
        expect(immutableRule!.match({ url: fbStorageUrl })).toBe(false);

        const apiRule = rules.find((r) => r.cacheName === 'api-cache');
        expect(apiRule).toBeDefined();
        expect(apiRule!.handler).toBe('NetworkFirst');
        expect(apiRule!.match({ url: tenantUrl })).toBe(false);
        expect(apiRule!.match({ url: casUrl })).toBe(false);
        expect(apiRule!.match({ url: apiUrl })).toBe(true);
    });
});
