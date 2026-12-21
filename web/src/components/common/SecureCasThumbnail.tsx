import React, { useEffect, useRef, useState } from 'react';
import { auth } from '../../config/firebase';
import { getApiUrl } from '../../utils/network';
import M3CircularProgress from './M3CircularProgress';

export type SecureCasMediaVariant = 'thumb' | 'full';

export interface SecureCasThumbnailProps {
    src?: string | null;
    thumbUrl?: string | null;
    variant?: SecureCasMediaVariant;
    deferLoad?: boolean;
    onDemandOnly?: boolean;
    alt: string;
    tenantId?: string;
    fallbackIcon?: string;
    className?: string;
    imgClassName?: string;
    onResolvedUrl?: (url: string | null) => void;
}

const privateBlobUrlCache = new Map<string, string>();
const inFlightPrivateBlobCache = new Map<string, Promise<string>>();
const MAX_CACHE_ENTRIES = 120;

export function clearPrivateCasBlobCache(): void {
    for (const objectUrl of privateBlobUrlCache.values()) {
        if (typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(objectUrl);
        }
    }
    privateBlobUrlCache.clear();
    inFlightPrivateBlobCache.clear();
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
    if (variant === 'thumb') {
        const cleanThumb = options?.thumbUrl?.trim();
        if (cleanThumb) {
            return cleanThumb;
        }
        const isPdf = /\.pdf($|[?#])/i.test(cleanSrc);
        if (!isPdf && cleanSrc.includes('/api/media/blob/tenant/')) {
            return appendVariantQuery(cleanSrc, 'thumb');
        }
    } else if (variant === 'full') {
        if (/[?&]variant=thumb(&|$|#)/.test(cleanSrc)) {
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
    const effectiveSrc = resolveCasVariantUrl(src, options);
    const cacheKey = `${tenantId || ''}:${effectiveSrc}`;
    const cached = privateBlobUrlCache.get(cacheKey);
    if (cached) return cached;

    const existingPromise = inFlightPrivateBlobCache.get(cacheKey);
    if (existingPromise) return existingPromise;

    const requestPromise = (async () => {
        const fullEndpoint = resolveCasHref(effectiveSrc);
        const headers = await getCasAuthHeaders(tenantId);
        const res = await fetch(fullEndpoint, { method: 'GET', headers });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        const blob = await res.blob();
        const objectUrl = URL.createObjectURL(blob);

        if (privateBlobUrlCache.size >= MAX_CACHE_ENTRIES) {
            const oldestKey = privateBlobUrlCache.keys().next().value;
            if (oldestKey) {
                const oldObj = privateBlobUrlCache.get(oldestKey);
                if (oldObj) URL.revokeObjectURL(oldObj);
                privateBlobUrlCache.delete(oldestKey);
            }
        }
        privateBlobUrlCache.set(cacheKey, objectUrl);
        return objectUrl;
    })().finally(() => {
        inFlightPrivateBlobCache.delete(cacheKey);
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
    alt,
    tenantId,
    fallbackIcon = 'image',
    className = 'w-12 h-12',
    imgClassName = 'w-full h-full object-cover',
    onResolvedUrl,
}) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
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
            setIsLoading(false);
            setResolvedUrl(null);
            return;
        }

        if (!src || !src.trim()) {
            setIsLoading(false);
            setResolvedUrl(null);
            onResolvedUrl?.(null);
            return;
        }

        const effectiveSrc = resolveCasVariantUrl(src, { variant, thumbUrl });
        const isTenantPrivate = effectiveSrc.includes('/api/media/blob/tenant/');

        if (!isTenantPrivate) {
            const pubUrl = resolveCasHref(effectiveSrc);
            setIsLoading(false);
            setResolvedUrl(pubUrl);
            onResolvedUrl?.(pubUrl);
            return;
        }

        const cacheKey = `${tenantId || ''}:${effectiveSrc}`;
        const cached = privateBlobUrlCache.get(cacheKey);
        if (cached) {
            setIsLoading(false);
            setResolvedUrl(cached);
            onResolvedUrl?.(cached);
            return;
        }

        let active = true;
        setIsLoading(true);
        fetchPrivateCasBlobUrl(src, tenantId, { variant, thumbUrl })
            .then((objectUrl) => {
                if (active) {
                    setResolvedUrl(objectUrl);
                    setIsLoading(false);
                    onResolvedUrl?.(objectUrl);
                }
            })
            .catch(() => {
                if (active) {
                    setFailed(true);
                    setResolvedUrl(null);
                    setIsLoading(false);
                    onResolvedUrl?.(null);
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
                    loading="lazy"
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
