import {
    SiteGeoIntelligenceSchema,
    type SiteGeoIntelligence,
} from '../../contracts/mining-projects.contracts';

/**
 * MINREPORT SITE LOCATION OFFLINE CACHE
 * Persiste `SiteGeoIntelligence` por `tenantId + projectId` en IndexedDB
 * (`minreport_site_location_v1`) con fallback automático y seguro a `localStorage`
 * para entornos sin IndexedDB (jsdom / vitest / WebView restringido).
 */

const IDB_NAME = 'minreport_site_location_v1';
const IDB_VERSION = 1;
const IDB_STORE = 'geo_intelligence';
const LS_PREFIX = 'minreport_site_loc::';

export interface CachedSiteLocationEntry {
    key: string;
    tenantId: string;
    projectId: string;
    data: SiteGeoIntelligence;
    cachedAtMs: number;
}

let idbPromise: Promise<IDBDatabase> | null = null;

function buildCompositeKey(tenantId: string, projectId: string): string {
    const t = String(tenantId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    const p = String(projectId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!t || !p) {
        throw new Error('tenantId y projectId son obligatorios para caché territorial offline.');
    }
    return `${t}::${p}`;
}

function openLocationIdb(): Promise<IDBDatabase> {
    if (typeof indexedDB === 'undefined') {
        return Promise.reject(new Error('IndexedDB no disponible.'));
    }
    if (!idbPromise) {
        idbPromise = new Promise((resolve, reject) => {
            try {
                const req = indexedDB.open(IDB_NAME, IDB_VERSION);
                req.onerror = () => {
                    idbPromise = null;
                    reject(req.error || new Error('Error abriendo IndexedDB territorial.'));
                };
                req.onsuccess = () => resolve(req.result);
                req.onupgradeneeded = (event) => {
                    const db = (event.target as IDBOpenDBRequest).result;
                    if (!db.objectStoreNames.contains(IDB_STORE)) {
                        const store = db.createObjectStore(IDB_STORE, { keyPath: 'key' });
                        store.createIndex('cachedAtMs', 'cachedAtMs', { unique: false });
                    }
                };
            } catch (err) {
                idbPromise = null;
                reject(err);
            }
        });
    }
    return idbPromise;
}

function saveToLocalStorage(entry: CachedSiteLocationEntry): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
        window.localStorage.setItem(`${LS_PREFIX}${entry.key}`, JSON.stringify(entry));
    } catch {
        // Ignorar cuota excedida en almacenamiento local
    }
}

function loadFromLocalStorage(key: string): CachedSiteLocationEntry | null {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    try {
        const raw = window.localStorage.getItem(`${LS_PREFIX}${key}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<CachedSiteLocationEntry>;
        if (!parsed || !parsed.data || typeof parsed.cachedAtMs !== 'number') return null;
        const validated = SiteGeoIntelligenceSchema.safeParse(parsed.data);
        if (!validated.success) return null;
        return {
            key,
            tenantId: String(parsed.tenantId || validated.data.tenantId),
            projectId: String(parsed.projectId || validated.data.projectId),
            data: validated.data,
            cachedAtMs: parsed.cachedAtMs,
        };
    } catch {
        return null;
    }
}

function removeFromLocalStorage(key: string): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
        window.localStorage.removeItem(`${LS_PREFIX}${key}`);
    } catch {
        // No-op
    }
}

export async function saveSiteLocationCache(
    tenantId: string,
    projectId: string,
    data: SiteGeoIntelligence
): Promise<void> {
    const key = buildCompositeKey(tenantId, projectId);
    const entry: CachedSiteLocationEntry = {
        key,
        tenantId: tenantId.trim(),
        projectId: projectId.trim(),
        data,
        cachedAtMs: Date.now(),
    };

    try {
        const db = await openLocationIdb();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            const req = tx.objectStore(IDB_STORE).put(entry);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    } catch {
        saveToLocalStorage(entry);
    }
}

export async function loadSiteLocationCache(
    tenantId: string,
    projectId: string
): Promise<CachedSiteLocationEntry | null> {
    const key = buildCompositeKey(tenantId, projectId);

    try {
        const db = await openLocationIdb();
        const record = await new Promise<CachedSiteLocationEntry | null>((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, 'readonly');
            const req = tx.objectStore(IDB_STORE).get(key);
            req.onsuccess = () => {
                const raw = req.result as Partial<CachedSiteLocationEntry> | undefined;
                if (!raw?.data) {
                    resolve(null);
                    return;
                }
                const validated = SiteGeoIntelligenceSchema.safeParse(raw.data);
                if (!validated.success) {
                    resolve(null);
                    return;
                }
                resolve({
                    key,
                    tenantId: String(raw.tenantId || validated.data.tenantId),
                    projectId: String(raw.projectId || validated.data.projectId),
                    data: validated.data,
                    cachedAtMs:
                        typeof raw.cachedAtMs === 'number' ? raw.cachedAtMs : Date.now(),
                });
            };
            req.onerror = () => reject(req.error);
        });
        if (record) return record;
    } catch {
        // Fallback a localStorage si IndexedDB no está disponible
    }

    return loadFromLocalStorage(key);
}

export async function clearSiteLocationCache(
    tenantId: string,
    projectId: string
): Promise<void> {
    const key = buildCompositeKey(tenantId, projectId);
    removeFromLocalStorage(key);

    try {
        const db = await openLocationIdb();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            const req = tx.objectStore(IDB_STORE).delete(key);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    } catch {
        // No-op
    }
}
