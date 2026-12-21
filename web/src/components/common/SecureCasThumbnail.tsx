import React, { useEffect, useRef, useState } from 'react';
import { auth } from '../../config/firebase';
import { getApiUrl } from '../../utils/network';
import M3CircularProgress from './M3CircularProgress';

export type SecureCasMediaVariant = 'thumb' | 'medium' | 'full' | 'hd_cad';

export interface SecureCasThumbnailProps {
    src?: string | null;
    thumbUrl?: string | null;
    variant?: SecureCasMediaVariant;
    deferLoad?: boolean;
    onDemandOnly?: boolean;
    eager?: boolean;
    alt: string;
    tenantId?: string;
    fallbackIcon?: string;
    className?: string;
    imgClassName?: string;
    onResolvedUrl?: (url: string | null) => void;
}

interface PrivateBlobCacheEntry {
    objectUrl: string;
    tenantId: string;
    variant: SecureCasMediaVariant;
}

const TENANT_CACHE_PREFIX = 'minreport-cas-tenant-';
const API_CACHE_NAME = 'api-cache';

const privateBlobUrlCache = new Map<string, PrivateBlobCacheEntry>();
const inFlightPrivateBlobCache = new Map<string, Promise<string>>();
const MAX_CACHE_ENTRIES = 120;
let cacheEpoch = 0;

function normalizeTenantId(tenantId?: string | null): string {
    return String(tenantId || '').trim();
}

export function getTenantCasCacheName(tenantId: string): string {
    return `${TENANT_CACHE_PREFIX}${normalizeTenantId(tenantId)}`;
}

function resolveEffectiveVariant(
    effectiveSrc: string,
    explicit?: SecureCasMediaVariant
): SecureCasMediaVariant {
    if (explicit) return explicit;
    const match = effectiveSrc.match(/[?&]variant=(thumb|medium|full|hd_cad)(?:&|$|#)/);
    if (match) return match[1] as SecureCasMediaVariant;
    return 'full';
}

function buildMemoryCacheKey(
    tenantId: string,
    variant: SecureCasMediaVariant,
    effectiveSrc: string
): string {
    return `${tenantId}::${variant}::${effectiveSrc}`;
}

function readMemoryCachedBlobUrl(
    tenantId: string,
    variant: SecureCasMediaVariant,
    effectiveSrc: string
): string | null {
    const cacheKey = buildMemoryCacheKey(tenantId, variant, effectiveSrc);
    const entry = privateBlobUrlCache.get(cacheKey);
    if (!entry) return null;
    if (entry.tenantId !== tenantId || entry.variant !== variant) {
        return null;
    }
    return entry.objectUrl;
}

function storeMemoryCachedBlobUrl(
    tenantId: string,
    variant: SecureCasMediaVariant,
    effectiveSrc: string,
    objectUrl: string
): void {
    const cacheKey = buildMemoryCacheKey(tenantId, variant, effectiveSrc);
    if (privateBlobUrlCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = privateBlobUrlCache.keys().next().value;
        if (oldestKey) {
            const oldEntry = privateBlobUrlCache.get(oldestKey);
            if (oldEntry && typeof URL.revokeObjectURL === 'function') {
                URL.revokeObjectURL(oldEntry.objectUrl);
            }
            privateBlobUrlCache.delete(oldestKey);
        }
    }
    privateBlobUrlCache.set(cacheKey, { objectUrl, tenantId, variant });
}

function getBrowserCacheStorage(): CacheStorage | null {
    if (typeof window === 'undefined' || !window.caches) {
        return null;
    }
    return window.caches;
}

async function readTenantOfflineCache(
    tenantId: string,
    cacheKeyUrl: string
): Promise<Blob | null> {
    if (!tenantId) return null;
    const storage = getBrowserCacheStorage();
    if (!storage || typeof storage.open !== 'function') return null;
    try {
        const cache = await storage.open(getTenantCasCacheName(tenantId));
        const matched = await cache.match(cacheKeyUrl);
        if (!matched) return null;
        const cachedTenantHeader = matched.headers?.get?.('X-Minreport-Tenant-Id');
        if (cachedTenantHeader && cachedTenantHeader !== tenantId) {
            return null;
        }
        return await matched.blob();
    } catch {
        return null;
    }
}

async function writeTenantOfflineCache(
    tenantId: string,
    cacheKeyUrl: string,
    blob: Blob,
    contentType?: string
): Promise<void> {
    if (!tenantId || typeof Response === 'undefined') return;
    const storage = getBrowserCacheStorage();
    if (!storage || typeof storage.open !== 'function') return;
    try {
        const cache = await storage.open(getTenantCasCacheName(tenantId));
        const headers = new Headers();
        headers.set('Content-Type', contentType || blob.type || 'application/octet-stream');
        headers.set('X-Minreport-Tenant-Id', tenantId);
        const body: BodyInit =
            typeof blob.arrayBuffer === 'function' ? await blob.arrayBuffer() : blob;
        const responseToCache = new Response(body, {
            status: 200,
            headers,
        });
        await cache.put(cacheKeyUrl, responseToCache);
    } catch {
        // Degradar silenciosamente si la cuota está llena o Cache API no está disponible
    }
}

export function clearPrivateCasBlobCache(): void {
    cacheEpoch += 1;
    for (const entry of privateBlobUrlCache.values()) {
        if (typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(entry.objectUrl);
        }
    }
    privateBlobUrlCache.clear();
    inFlightPrivateBlobCache.clear();
}

export async function purgePrivateTenantCaches(tenantId?: string): Promise<void> {
    clearPrivateCasBlobCache();

    const storage = getBrowserCacheStorage();
    if (!storage || typeof storage.delete !== 'function') return;

    const normalized = normalizeTenantId(tenantId);
    try {
        if (normalized) {
            await storage.delete(getTenantCasCacheName(normalized));
            return;
        }
        if (typeof storage.keys === 'function') {
            const keys = await storage.keys();
            const targets = keys.filter(
                (key) => key.startsWith(TENANT_CACHE_PREFIX) || key === API_CACHE_NAME
            );
            await Promise.all(targets.map((key) => storage.delete(key)));
        } else {
            await storage.delete(API_CACHE_NAME);
        }
    } catch {
        // Ignorar errores de Cache API en entornos restringidos
    }
}

export function resolveCasHref(rawUrl: string): string {
    if (
        rawUrl.startsWith('http://') ||
        rawUrl.startsWith('https://') ||
        rawUrl.startsWith('data:') ||
        rawUrl.startsWith('blob:')
    ) {
        return rawUrl;
    }
    if (rawUrl.startsWith('/api/')) {
        return getApiUrl(rawUrl);
    }
    return rawUrl;
}

function appendVariantQuery(rawUrl: string, variant: SecureCasMediaVariant): string {
    const hashIdx = rawUrl.indexOf('#');
    const hashPart = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
    const basePart = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;

    if (/[?&]variant=/.test(basePart)) {
        return `${basePart.replace(/([?&])variant=[^&]*/, `$1variant=${variant}`)}${hashPart}`;
    }
    const separator = basePart.includes('?') ? '&' : '?';
    return `${basePart}${separator}variant=${variant}${hashPart}`;
}

export function resolveCasVariantUrl(
    rawSrc: string,
    options?: {
        variant?: SecureCasMediaVariant;
        thumbUrl?: string | null;
    }
): string {
    const cleanSrc = rawSrc.trim();
    const variant = options?.variant;
    const isPdf = /\.pdf($|[?#])/i.test(cleanSrc);
    const isGatewayMedia =
        cleanSrc.includes('/api/media/blob/tenant/') || cleanSrc.includes('/api/media/cas/');

    if (variant === 'thumb') {
        const cleanThumb = options?.thumbUrl?.trim();
        if (cleanThumb) {
            return cleanThumb;
        }
        if (!isPdf && isGatewayMedia) {
            return appendVariantQuery(cleanSrc, 'thumb');
        }
    } else if (variant === 'medium' || variant === 'hd_cad') {
        if (!isPdf && isGatewayMedia) {
            return appendVariantQuery(cleanSrc, variant);
        }
    } else if (variant === 'full') {
        if (/[?&]variant=[^&#]+/.test(cleanSrc)) {
            return appendVariantQuery(cleanSrc, 'full');
        }
    }
    return cleanSrc;
}

export function buildTenantCasPdfUrl(tenantId: string, sha256: string): string {
    const safeTenant = String(tenantId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const cleanSha = String(sha256 || '').trim().toLowerCase();
    return `/api/media/blob/tenant/${safeTenant}/${cleanSha}.pdf`;
}

async function getCasAuthHeaders(tenantId?: string): Promise<Record<string, string>> {
    if (!auth.currentUser && typeof auth.authStateReady === 'function') {
        try {
            await auth.authStateReady();
        } catch {
            // Ignorar si authStateReady falla en entorno restringido
        }
    }
    const headers: Record<string, string> = {};
    if (auth.currentUser) {
        const token = await auth.currentUser.getIdToken();
        if (token) {
            headers['Authorization'] = `Bearer ${token}`;
        }
    }
    if (tenantId) {
        headers['X-Active-Account-Id'] = tenantId;
    }
    return headers;
}

export async function fetchPrivateCasBlobUrl(
    src: string,
    tenantId?: string,
    options?: {
        variant?: SecureCasMediaVariant;
        thumbUrl?: string | null;
    }
): Promise<string> {
    const normalizedTenantId = normalizeTenantId(tenantId);
    const effectiveSrc = resolveCasVariantUrl(src, options);
    const effectiveVariant = resolveEffectiveVariant(effectiveSrc, options?.variant);
    const cached = readMemoryCachedBlobUrl(normalizedTenantId, effectiveVariant, effectiveSrc);
    if (cached) return cached;

    const cacheKey = buildMemoryCacheKey(normalizedTenantId, effectiveVariant, effectiveSrc);
    const existingPromise = inFlightPrivateBlobCache.get(cacheKey);
    if (existingPromise) return existingPromise;

    const requestEpoch = cacheEpoch;
    const requestPromise = (async () => {
        const fullEndpoint = resolveCasHref(effectiveSrc);
        const offlineBlob = await readTenantOfflineCache(normalizedTenantId, fullEndpoint);
        if (offlineBlob) {
            const offlineObjectUrl = URL.createObjectURL(offlineBlob);
            if (requestEpoch === cacheEpoch) {
                storeMemoryCachedBlobUrl(
                    normalizedTenantId,
                    effectiveVariant,
                    effectiveSrc,
                    offlineObjectUrl
                );
            }
            return offlineObjectUrl;
        }

        const authHeaders = await getCasAuthHeaders(normalizedTenantId || undefined);
        const headers: Record<string, string> = {
            Accept: 'image/avif,image/webp,*/*',
            ...authHeaders,
        };
        const res = await fetch(fullEndpoint, { method: 'GET', headers });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        const blob = await res.blob();
        const contentType = res.headers?.get?.('content-type') || blob.type || undefined;
        const objectUrl = URL.createObjectURL(blob);

        if (requestEpoch === cacheEpoch) {
            storeMemoryCachedBlobUrl(
                normalizedTenantId,
                effectiveVariant,
                effectiveSrc,
                objectUrl
            );
            await writeTenantOfflineCache(normalizedTenantId, fullEndpoint, blob, contentType);
        }
        return objectUrl;
    })().finally(() => {
        if (inFlightPrivateBlobCache.get(cacheKey) === requestPromise) {
            inFlightPrivateBlobCache.delete(cacheKey);
        }
    });

    inFlightPrivateBlobCache.set(cacheKey, requestPromise);
    return requestPromise;
}

export async function openPrivateCasDocument(
    src: string,
    tenantId?: string
): Promise<void> {
    const cleanSrc = src.trim();
    if (!cleanSrc) return;
    const isTenantPrivate = cleanSrc.includes('/api/media/blob/tenant/');
    const targetUrl = isTenantPrivate
        ? await fetchPrivateCasBlobUrl(cleanSrc, tenantId)
        : resolveCasHref(cleanSrc);
    window.open(targetUrl, '_blank', 'noopener,noreferrer');
}

export const SecureCasThumbnail: React.FC<SecureCasThumbnailProps> = ({
    src,
    thumbUrl,
    variant,
    deferLoad = false,
    onDemandOnly = false,
    eager = false,
    alt,
    tenantId,
    fallbackIcon = 'image',
    className = 'w-12 h-12',
    imgClassName = 'w-full h-full object-cover',
    onResolvedUrl,
}) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const resolvedIdentityRef = useRef<{ src: string; tenantId: string } | null>(null);
    const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
    const [isLoading, setIsLoading] = useState<boolean>(false);
    const [failed, setFailed] = useState<boolean>(false);
    const [isVisible, setIsVisible] = useState<boolean>(() => !deferLoad && !onDemandOnly);

    useEffect(() => {
        if (onDemandOnly) {
            setIsVisible(false);
            return;
        }
        if (!deferLoad) {
            setIsVisible(true);
            return;
        }
        if (typeof IntersectionObserver === 'undefined' || !containerRef.current) {
            setIsVisible(false);
            return;
        }
        const node = containerRef.current;
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    setIsVisible(true);
                    observer.disconnect();
                }
            },
            { rootMargin: '120px' }
        );
        observer.observe(node);
        return () => observer.disconnect();
    }, [deferLoad, onDemandOnly]);

    useEffect(() => {
        setFailed(false);

        if (onDemandOnly || !isVisible) {
            resolvedIdentityRef.current = null;
            setIsLoading(false);
            setResolvedUrl(null);
            return;
        }

        if (!src || !src.trim()) {
            resolvedIdentityRef.current = null;
            setIsLoading(false);
            setResolvedUrl(null);
            onResolvedUrl?.(null);
            return;
        }

        const effectiveSrc = resolveCasVariantUrl(src, { variant, thumbUrl });
        const isTenantPrivate = effectiveSrc.includes('/api/media/blob/tenant/');
        const normalizedTenantId = normalizeTenantId(tenantId);
        const identityMatchesCurrent =
            resolvedIdentityRef.current?.src === src &&
            resolvedIdentityRef.current?.tenantId === normalizedTenantId;

        if (!identityMatchesCurrent) {
            resolvedIdentityRef.current = null;
            setResolvedUrl(null);
        }

        if (!isTenantPrivate) {
            const pubUrl = resolveCasHref(effectiveSrc);
            resolvedIdentityRef.current = { src, tenantId: normalizedTenantId };
            setIsLoading(false);
            setResolvedUrl(pubUrl);
            onResolvedUrl?.(pubUrl);
            return;
        }

        const effectiveVariant = resolveEffectiveVariant(effectiveSrc, variant);
        const cached = readMemoryCachedBlobUrl(normalizedTenantId, effectiveVariant, effectiveSrc);
        if (cached) {
            resolvedIdentityRef.current = { src, tenantId: normalizedTenantId };
            setIsLoading(false);
            setResolvedUrl(cached);
            onResolvedUrl?.(cached);
            return;
        }

        let active = true;
        setIsLoading(true);
        fetchPrivateCasBlobUrl(src, normalizedTenantId || undefined, { variant, thumbUrl })
            .then((objectUrl) => {
                if (active) {
                    resolvedIdentityRef.current = { src, tenantId: normalizedTenantId };
                    setResolvedUrl(objectUrl);
                    setIsLoading(false);
                    onResolvedUrl?.(objectUrl);
                }
            })
            .catch(() => {
                if (active) {
                    setIsLoading(false);
                    if (!identityMatchesCurrent) {
                        setFailed(true);
                        setResolvedUrl(null);
                        onResolvedUrl?.(null);
                    }
                }
            });

        return () => {
            active = false;
        };
    }, [src, thumbUrl, variant, tenantId, onDemandOnly, isVisible, onResolvedUrl]);

    return (
        <div
            ref={containerRef}
            className={`bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-center overflow-hidden shrink-0 rounded-none shadow-none select-none ${className}`}
        >
            {resolvedUrl && !failed ? (
                <img
                    src={resolvedUrl}
                    alt={alt}
                    loading={eager ? 'eager' : 'lazy'}
                    draggable={false}
                    onError={() => setFailed(true)}
                    onContextMenu={(e) => e.preventDefault()}
                    style={{ WebkitUserDrag: 'none' } as React.CSSProperties}
                    className={`select-none pointer-events-none ${imgClassName}`}
                />
            ) : isLoading ? (
                <M3CircularProgress
                    indeterminate
                    size={20}
                    strokeWidth={2.5}
                    ariaLabel={alt}
                />
            ) : (
                <span
                    aria-hidden="true"
                    className="material-symbols-outlined text-[20px] text-[#94A3B8] dark:text-[#5A6072] select-none pointer-events-none"
                >
                    {fallbackIcon}
                </span>
            )}
        </div>
    );
};

export default SecureCasThumbnail;
