import React, { useEffect, useState } from 'react';
import { auth } from '../../config/firebase';
import { getApiUrl } from '../../utils/network';

export interface SecureCasThumbnailProps {
    src?: string | null;
    alt: string;
    tenantId?: string;
    fallbackIcon?: string;
    className?: string;
    imgClassName?: string;
    onResolvedUrl?: (url: string | null) => void;
}

const privateBlobUrlCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 120;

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
    tenantId?: string
): Promise<string> {
    const cleanSrc = src.trim();
    const cacheKey = `${tenantId || ''}:${cleanSrc}`;
    const cached = privateBlobUrlCache.get(cacheKey);
    if (cached) return cached;

    const fullEndpoint = resolveCasHref(cleanSrc);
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
    alt,
    tenantId,
    fallbackIcon = 'image',
    className = 'w-12 h-12',
    imgClassName = 'w-full h-full object-cover',
    onResolvedUrl,
}) => {
    const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
    const [failed, setFailed] = useState<boolean>(false);

    useEffect(() => {
        setFailed(false);
        if (!src || !src.trim()) {
            setResolvedUrl(null);
            onResolvedUrl?.(null);
            return;
        }

        const cleanSrc = src.trim();
        const isTenantPrivate = cleanSrc.includes('/api/media/blob/tenant/');

        if (!isTenantPrivate) {
            const pubUrl = resolveCasHref(cleanSrc);
            setResolvedUrl(pubUrl);
            onResolvedUrl?.(pubUrl);
            return;
        }

        let active = true;
        fetchPrivateCasBlobUrl(cleanSrc, tenantId)
            .then((objectUrl) => {
                if (active) {
                    setResolvedUrl(objectUrl);
                    onResolvedUrl?.(objectUrl);
                }
            })
            .catch(() => {
                if (active) {
                    setFailed(true);
                    setResolvedUrl(null);
                    onResolvedUrl?.(null);
                }
            });

        return () => {
            active = false;
        };
    }, [src, tenantId, onResolvedUrl]);

    return (
        <div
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
            ) : (
                <span className="material-symbols-outlined text-[20px] text-[#94A3B8] dark:text-[#5A6072] select-none pointer-events-none">
                    {fallbackIcon}
                </span>
            )}
        </div>
    );
};

export default SecureCasThumbnail;
