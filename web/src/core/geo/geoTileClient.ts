/**
 * MINREPORT SOVEREIGN GEO TILE CLIENT
 * Helpers puros compartidos entre visores 2D (`SovereignGeoMap`) y 2.5D (`SiteSovereign25DStage`).
 * - Proyección Web Mercator (EPSG:3857) con límite canónico ±85.05112878°.
 * - Decodificación de teselas PNG/JPEG/WebP/SVG con fallback ImageBitmap -> HTMLImageElement.
 * - Distinción explícita entre ausencia permanente (HTTP 404 / TileNotFoundError) y fallas transitorias.
 */

export const TILE_SIZE = 256;
export const MAX_MERCATOR_LAT = 85.05112878;

export type DecodedTileAsset = ImageBitmap | HTMLImageElement;

export class TileNotFoundError extends Error {
    public readonly status = 404;
    public readonly code = 'TILE_NOT_FOUND';

    constructor(message = 'Tesela cartográfica no encontrada (HTTP 404).') {
        super(message);
        this.name = 'TileNotFoundError';
        Object.setPrototypeOf(this, TileNotFoundError.prototype);
    }
}

export function clampMercatorLatLng(lat: number, lng: number): { lat: number; lng: number } {
    const safeLat = Number.isFinite(lat)
        ? Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat))
        : 0;
    const safeLng = Number.isFinite(lng) ? ((((lng + 180) % 360) + 360) % 360) - 180 : 0;
    return { lat: safeLat, lng: safeLng };
}

export function latLngToWorldPx(lat: number, lng: number, zoom: number): { x: number; y: number } {
    const scale = TILE_SIZE * Math.pow(2, zoom);
    const wrappedLng = ((((lng + 180) % 360) + 360) % 360) - 180;
    const x = ((wrappedLng + 180) / 360) * scale;
    const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
    const sinLat = Math.sin((clampedLat * Math.PI) / 180);
    const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
    return { x, y };
}

export function worldPxToLatLng(wx: number, wy: number, zoom: number): { lat: number; lng: number } {
    const scale = TILE_SIZE * Math.pow(2, zoom);
    const wrappedX = ((wx % scale) + scale) % scale;
    const clampedY = Math.max(0, Math.min(scale, wy));
    const lng = (wrappedX / scale) * 360 - 180;
    const n = Math.PI - (2 * Math.PI * clampedY) / scale;
    const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    return clampMercatorLatLng(lat, lng);
}

export function isGoogleSatelliteBasemap(basemapId: string): boolean {
    return basemapId === 'google-hybrid' || basemapId === 'google-satellite';
}

export function buildTileEndpoint(
    basemapId: string,
    z: number,
    x: number,
    y: number,
    theme: 'light' | 'dark' = 'dark'
): string {
    if (basemapId === 'google-satellite') {
        return `/api/geo/maptiles/tile/${z}/${x}/${y}?layer=satellite&theme=${theme}`;
    }
    if (basemapId === 'google-hybrid') {
        return `/api/geo/maptiles/tile/${z}/${x}/${y}?layer=hybrid&theme=${theme}`;
    }
    return `/api/geo/pmtiles/${encodeURIComponent(basemapId)}/tile/${z}/${x}/${y}?theme=${theme}`;
}

export async function decodeTileBytes(
    bytes: Uint8Array,
    contentType?: string
): Promise<DecodedTileAsset | null> {
    if (bytes.byteLength < 8) return null;
    const bufferCopy = new Uint8Array(bytes.byteLength);
    bufferCopy.set(bytes);
    const head = new TextDecoder().decode(bytes.subarray(0, 64)).trimStart();
    const ct = (contentType || '').toLowerCase();
    const isSvg = head.startsWith('<svg') || head.startsWith('<?xml') || ct.includes('image/svg');
    const isPng =
        (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) ||
        ct.includes('image/png');
    const isJpg = (bytes[0] === 0xff && bytes[1] === 0xd8) || ct.includes('image/jpeg');
    const isWebp =
        (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) ||
        ct.includes('image/webp');

    if (!isSvg && !isPng && !isJpg && !isWebp) {
        return null;
    }

    const mime = isSvg
        ? 'image/svg+xml'
        : isJpg
          ? 'image/jpeg'
          : isWebp
            ? 'image/webp'
            : 'image/png';
    const blob = new Blob([bufferCopy.buffer], { type: mime });

    if (typeof createImageBitmap === 'function' && !isSvg) {
        try {
            return await createImageBitmap(blob);
        } catch {
            // Fallback a HTMLImageElement
        }
    }

    if (typeof Image === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return null;
    }

    const url = URL.createObjectURL(blob);
    try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('Fallo decodificando tesela cartográfica.'));
            el.src = url;
        });
        return img;
    } catch {
        return null;
    } finally {
        URL.revokeObjectURL(url);
    }
}

export function closeDecodedTileAsset(asset: DecodedTileAsset | null | undefined): void {
    if (!asset) return;
    if ('close' in asset && typeof asset.close === 'function') {
        try {
            asset.close();
        } catch {
            // No-op
        }
    }
}

export function getDecodedTileSize(asset: DecodedTileAsset): { width: number; height: number } {
    if ('naturalWidth' in asset) {
        return {
            width: asset.naturalWidth || asset.width || TILE_SIZE,
            height: asset.naturalHeight || asset.height || TILE_SIZE,
        };
    }
    return {
        width: asset.width || TILE_SIZE,
        height: asset.height || TILE_SIZE,
    };
}
