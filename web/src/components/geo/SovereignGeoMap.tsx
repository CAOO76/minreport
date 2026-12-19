import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CanonicalGeoFix } from '../../contracts/geo.contracts';
import { coreAuthFetch } from '../../core/network/coreAuthFetch';
import { getOfflineTile, putOfflineTile } from '../../core/geo/pmtilesOfflineStore';
import {
    TILE_SIZE,
    TileNotFoundError,
    buildTileEndpoint,
    clampMercatorLatLng,
    closeDecodedTileAsset,
    decodeTileBytes,
    getDecodedTileSize,
    isGoogleSatelliteBasemap,
    latLngToWorldPx,
    worldPxToLatLng,
    type DecodedTileAsset,
} from '../../core/geo/geoTileClient';
import {
    buildCanonicalGeoFix,
    wgs84ToUtm,
} from '../../core/geo/wgs84UtmProjection';
import {
    decodeGooglePolyline,
    extractGeoJsonPrimitives,
} from '../../core/geo/google3DTilesLoader';
import { CopyButton } from '../common/CopyButton';

/**
 * MINREPORT SOVEREIGN GEO MAP (Canvas 2D / PMTiles Offline / UTM Metric Grid)
 * Estándar UI/UX Minimalismo Industrial Puro (GEMINI.md §3-4):
 * - Cero librerías externas de mapas o scripts de terceros.
 * - Tipografía Atkinson Hyperlegible Next/Mono (tabular-nums).
 * - Acentos exclusivos #C68346 (Cobre) y #00AEEF (Cian), soporte dual Light/Dark.
 * - Geometría 0px (rounded-none), cero sombras (shadow-none).
 * - Zoom fraccional continuo, anclaje al cursor, pinch táctil, fallback padre y LRU real.
 * - Liberación estricta de memoria GPU/Canvas al desmontar (`disposeCanvasGpuResources`).
 */

const UNDECLARED = '[Información técnica no declarada en ficha]';
const DEFAULT_CENTER = { lat: -23.6509, lng: -70.3975 };
const DEFAULT_ZOOM_WITH_FIX = 14;
const DEFAULT_ZOOM_EMPTY = 5;
const MIN_ZOOM = 3;
const MAX_NATIVE_ZOOM = 21;
const MAX_ZOOM = 22.5;
const MAX_PARENT_FALLBACK_LEVELS = 6;
const TILE_CACHE_MAX_ENTRIES = 256;
const TILE_MAX_ATTEMPTS = 3;
const TILE_RETRY_BACKOFF_MS = [1500, 4000, 10000] as const;
const AUTO_FIT_NEARBY_POI_RADIUS_KM = 15;
const METRIC_STEPS = [
    10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000, 250000,
    500000,
];
const ICON_BTN_CLASS =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

export type SovereignGeoTool =
    | 'NONE'
    | 'MEASURE'
    | 'AREA'
    | 'BLAST_RADIUS'
    | 'FREE_TRACK'
    | 'ROAD_ROUTE'
    | 'WAYPOINT';

export interface SovereignGeoVertex {
    lat: number;
    lng: number;
    altM?: number;
}

export interface SovereignGeoFeature {
    id: string;
    kind: 'WAYPOINT' | 'FREE_TRACK' | 'ROAD_ROUTE' | 'POLYGON' | 'BLAST_RADIUS';
    name: string;
    category?: string;
    radiusM?: number;
    vertices: SovereignGeoVertex[];
    encodedPolyline?: string | null;
    gradeAlert?: boolean;
    slopeAlert?: boolean;
}

export interface SovereignGeoMapPoi {
    id: string;
    category: string;
    name: string;
    lat: number;
    lng: number;
    isAlert?: boolean;
}

export interface SovereignGeoMapProps {
    fix: CanonicalGeoFix | null;
    interactive?: boolean;
    label?: string;
    basemapId?: string;
    onSelectCoordinates?: (coords: {
        lat: number;
        lng: number;
        fix: CanonicalGeoFix;
    }) => void;
    onCaptureCurrent?: () => void;
    kmzGeoJson?: Record<string, any> | null;
    criticalPois?: SovereignGeoMapPoi[];
    activeRoutePolyline?: string | null;
    selectedPoiId?: string | null;
    onSelectPoi?: (poiId: string) => void;
    autoFitBounds?: boolean;
    retrySignal?: number;
    embedBare?: boolean;
    className?: string;
    heightPx?: number;
    showUtmGrid?: boolean;
    activeTool?: SovereignGeoTool;
    draftVertices?: SovereignGeoVertex[];
    draftBlastRadiusM?: number;
    gisFeatures?: SovereignGeoFeature[];
    selectedGisFeatureId?: string | null;
    onSelectGisFeature?: (id: string) => void;
    onMapClick?: (pt: { lat: number; lng: number; fix?: CanonicalGeoFix }) => void;
    bannerOffsetLeftPx?: number;
}

interface FailedTileEntry {
    attempts: number;
    nextRetryAtMs: number;
    permanentMissing?: boolean;
}

function haversineDistanceKm(
    a: { lat: number; lng: number },
    b: { lat: number; lng: number }
): number {
    const earthRadiusKm = 6371;
    const dLat = ((b.lat - a.lat) * Math.PI) / 180;
    const dLng = ((b.lng - a.lng) * Math.PI) / 180;
    const lat1 = (a.lat * Math.PI) / 180;
    const lat2 = (b.lat * Math.PI) / 180;
    const sinDLat = Math.sin(dLat / 2);
    const sinDLng = Math.sin(dLng / 2);
    const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
    return 2 * earthRadiusKm * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

function chooseMetricStep(metersPerPx: number): number {
    for (const step of METRIC_STEPS) {
        const px = step / metersPerPx;
        if (px >= 58 && px <= 145) {
            return step;
        }
    }
    return METRIC_STEPS[METRIC_STEPS.length - 1];
}

function formatMetricDistance(meters: number): string {
    if (meters >= 1000) {
        return `${(meters / 1000).toFixed(meters % 1000 === 0 ? 0 : 1)} km`;
    }
    return `${meters} m`;
}

export function disposeCanvasGpuResources(canvas: HTMLCanvasElement | null): void {
    if (!canvas) return;
    try {
        const gl =
            (canvas.getContext('webgl2') as WebGL2RenderingContext | null) ||
            (canvas.getContext('webgl') as WebGLRenderingContext | null);
        if (gl) {
            const loseContextExt = gl.getExtension('WEBGL_lose_context');
            loseContextExt?.loseContext();
        }
    } catch {
        // Si el canvas ya posee contexto 2D activo, omitir WebGL sin lanzar errores
    }
    canvas.width = 0;
    canvas.height = 0;
}

export const SovereignGeoMap: React.FC<SovereignGeoMapProps> = ({
    fix,
    interactive = false,
    label,
    basemapId = 'google-hybrid',
    onSelectCoordinates,
    onCaptureCurrent,
    kmzGeoJson = null,
    criticalPois,
    activeRoutePolyline = null,
    selectedPoiId = null,
    onSelectPoi,
    autoFitBounds = false,
    retrySignal = 0,
    embedBare = false,
    className = '',
    heightPx = 300,
    showUtmGrid = true,
    activeTool = 'NONE',
    draftVertices,
    draftBlastRadiusM,
    gisFeatures,
    selectedGisFeatureId = null,
    onSelectGisFeature,
    onMapClick,
    bannerOffsetLeftPx,
}) => {
    const { t } = useTranslation();
    const undeclaredText = t('core_common.undeclared_tech_value', UNDECLARED);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const rafRef = useRef<number | null>(null);
    const zoomAbortMapRef = useRef<Map<number, AbortController>>(new Map());
    const tileCacheRef = useRef<Map<string, DecodedTileAsset>>(new Map());
    const pendingTilesRef = useRef<Map<string, AbortSignal>>(new Map());
    const failedTilesRef = useRef<Map<string, FailedTileEntry>>(new Map());
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const retryTargetMsRef = useRef<number | null>(null);
    const poiHitboxesRef = useRef<Array<{ id: string; x: number; y: number; r: number }>>([]);
    const gisHitboxesRef = useRef<Array<{ id: string; x: number; y: number; r: number }>>([]);
    const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
    const pinchStateRef = useRef<{
        active: boolean;
        lastDist: number;
        lastMidX: number;
        lastMidY: number;
    }>({
        active: false,
        lastDist: 0,
        lastMidX: 0,
        lastMidY: 0,
    });
    const suppressClickUntilRef = useRef<number>(0);

    const initialCenter = fix ? clampMercatorLatLng(fix.lat, fix.lng) : DEFAULT_CENTER;
    const initialZoom = fix ? DEFAULT_ZOOM_WITH_FIX : DEFAULT_ZOOM_EMPTY;

    const [viewCenter, setViewCenter] = useState<{ lat: number; lng: number }>(initialCenter);
    const [zoom, setZoom] = useState<number>(initialZoom);
    const viewRef = useRef<{ center: { lat: number; lng: number }; zoom: number }>({
        center: initialCenter,
        zoom: initialZoom,
    });

    const [isDarkTheme, setIsDarkTheme] = useState<boolean>(() =>
        typeof document !== 'undefined'
            ? document.documentElement.classList.contains('dark')
            : false
    );
    const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
        width: 560,
        height: heightPx,
    });
    const viewportSizeRef = useRef(viewportSize);
    viewportSizeRef.current = viewportSize;

    const [tileTick, setTileTick] = useState(0);
    const [tilesUnavailable, setTilesUnavailable] = useState(false);
    const tilesUnavailableRef = useRef(false);

    const tileTheme: 'light' | 'dark' = isDarkTheme ? 'dark' : 'light';
    const tileCacheScope = isGoogleSatelliteBasemap(basemapId)
        ? basemapId
        : `${basemapId}:${tileTheme}`;
    const fetchZoom = Math.max(MIN_ZOOM, Math.min(MAX_NATIVE_ZOOM, Math.floor(zoom)));

    const updateView = useCallback(
        (nextCenter: { lat: number; lng: number }, nextZoom: number) => {
            const clampedCenter = clampMercatorLatLng(nextCenter.lat, nextCenter.lng);
            const clampedZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
            viewRef.current = { center: clampedCenter, zoom: clampedZoom };
            setViewCenter(clampedCenter);
            setZoom(clampedZoom);
        },
        []
    );

    const applyAnchoredZoom = useCallback(
        (nextZoomRaw: number, px: number, py: number) => {
            const prev = viewRef.current;
            const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoomRaw));
            if (Math.abs(nextZoom - prev.zoom) < 1e-6) return;

            const cssW = Math.max(1, viewportSizeRef.current.width);
            const cssH = Math.max(1, viewportSizeRef.current.height);
            const prevCenterWorld = latLngToWorldPx(prev.center.lat, prev.center.lng, prev.zoom);
            const anchorWorldPrevX = prevCenterWorld.x + (px - cssW / 2);
            const anchorWorldPrevY = prevCenterWorld.y + (py - cssH / 2);
            const anchorGeo = worldPxToLatLng(anchorWorldPrevX, anchorWorldPrevY, prev.zoom);

            const anchorWorldNext = latLngToWorldPx(anchorGeo.lat, anchorGeo.lng, nextZoom);
            const nextCenterWorldX = anchorWorldNext.x - (px - cssW / 2);
            const nextCenterWorldY = anchorWorldNext.y - (py - cssH / 2);
            const nextCenter = worldPxToLatLng(nextCenterWorldX, nextCenterWorldY, nextZoom);
            updateView(nextCenter, nextZoom);
        },
        [updateView]
    );

    // LRU real: en hit mover la clave al final del Map
    const getCachedTileLRU = useCallback((key: string): DecodedTileAsset | undefined => {
        const cache = tileCacheRef.current;
        const asset = cache.get(key);
        if (!asset) return undefined;
        cache.delete(key);
        cache.set(key, asset);
        return asset;
    }, []);

    const putCachedTileLRU = useCallback((key: string, asset: DecodedTileAsset) => {
        const cache = tileCacheRef.current;
        if (cache.has(key)) {
            const prev = cache.get(key);
            if (prev && prev !== asset) {
                closeDecodedTileAsset(prev);
            }
            cache.delete(key);
        }
        while (cache.size >= TILE_CACHE_MAX_ENTRIES) {
            const oldestKey = cache.keys().next().value;
            if (!oldestKey) break;
            const oldest = cache.get(oldestKey);
            closeDecodedTileAsset(oldest);
            cache.delete(oldestKey);
        }
        cache.set(key, asset);
    }, []);

    const abortAllZoomControllers = useCallback(() => {
        zoomAbortMapRef.current.forEach((ctrl) => ctrl.abort());
        zoomAbortMapRef.current.clear();
    }, []);

    const getZoomAbortSignal = useCallback((z: number): AbortSignal => {
        let ctrl = zoomAbortMapRef.current.get(z);
        if (!ctrl || ctrl.signal.aborted) {
            ctrl = new AbortController();
            zoomAbortMapRef.current.set(z, ctrl);
        }
        return ctrl.signal;
    }, []);

    const clearRetryTimer = useCallback(() => {
        if (retryTimerRef.current !== null) {
            clearTimeout(retryTimerRef.current);
            retryTimerRef.current = null;
        }
        retryTargetMsRef.current = null;
    }, []);

    // Mantener abortadas solo las descargas fuera de ±1 nivel del fetchZoom actual
    useEffect(() => {
        zoomAbortMapRef.current.forEach((ctrl, zLevel) => {
            if (Math.abs(zLevel - fetchZoom) > 1) {
                ctrl.abort();
                zoomAbortMapRef.current.delete(zLevel);
            }
        });
    }, [fetchZoom]);

    useEffect(() => {
        abortAllZoomControllers();
        clearRetryTimer();
        failedTilesRef.current.clear();
        if (tilesUnavailableRef.current) {
            tilesUnavailableRef.current = false;
            setTilesUnavailable(false);
        }
        setTileTick((tick) => tick + 1);
    }, [basemapId, tileTheme, retrySignal, clearRetryTimer, abortAllZoomControllers]);

    useEffect(() => {
        if (typeof window === 'undefined') return;
        const handleOnline = () => {
            clearRetryTimer();
            failedTilesRef.current.clear();
            if (tilesUnavailableRef.current) {
                tilesUnavailableRef.current = false;
                setTilesUnavailable(false);
            }
            setTileTick((tick) => tick + 1);
        };
        window.addEventListener('online', handleOnline);
        return () => window.removeEventListener('online', handleOnline);
    }, [clearRetryTimer]);

    const dragStateRef = useRef<{
        active: boolean;
        startX: number;
        startY: number;
        lastX: number;
        lastY: number;
        movedPx: number;
    }>({
        active: false,
        startX: 0,
        startY: 0,
        lastX: 0,
        lastY: 0,
        movedPx: 0,
    });

    // Sincronizar centro cuando llega un nuevo fix
    useEffect(() => {
        if (fix && !autoFitBounds) {
            const nextZoom =
                viewRef.current.zoom < 11 ? DEFAULT_ZOOM_WITH_FIX : viewRef.current.zoom;
            updateView({ lat: fix.lat, lng: fix.lng }, nextZoom);
        }
    }, [fix, autoFitBounds, updateView]);

    // Auto-ajuste de encuadre (autoFitBounds) cuando cambian ruta activa, POI seleccionado o KMZ
    useEffect(() => {
        if (!autoFitBounds) return;
        const pts: Array<{ lat: number; lng: number }> = [];
        if (fix) pts.push({ lat: fix.lat, lng: fix.lng });

        if (activeRoutePolyline) {
            const decoded = decodeGooglePolyline(activeRoutePolyline);
            for (const p of decoded) pts.push(p);
        }

        if (selectedPoiId && criticalPois?.length) {
            const sel = criticalPois.find((p) => p.id === selectedPoiId);
            if (sel && Number.isFinite(sel.lat) && Number.isFinite(sel.lng)) {
                pts.push({ lat: sel.lat, lng: sel.lng });
            }
        }

        if (pts.length <= 1 && kmzGeoJson) {
            const prims = extractGeoJsonPrimitives(kmzGeoJson);
            for (const poly of prims.polygons) pts.push(...poly);
            for (const line of prims.lines) pts.push(...line);
            for (const pt of prims.points) pts.push(pt);
        }

        const hasExplicitFocus = Boolean(activeRoutePolyline || selectedPoiId || kmzGeoJson);
        if (pts.length <= 1 && criticalPois?.length && !hasExplicitFocus) {
            if (fix) {
                for (const p of criticalPois) {
                    if (
                        Number.isFinite(p.lat) &&
                        Number.isFinite(p.lng) &&
                        haversineDistanceKm(fix, p) <= AUTO_FIT_NEARBY_POI_RADIUS_KM
                    ) {
                        pts.push({ lat: p.lat, lng: p.lng });
                    }
                }
            } else {
                for (const p of criticalPois) {
                    if (Number.isFinite(p.lat) && Number.isFinite(p.lng)) {
                        pts.push({ lat: p.lat, lng: p.lng });
                    }
                }
            }
        }

        if (pts.length === 0) return;
        if (pts.length === 1) {
            updateView({ lat: pts[0].lat, lng: pts[0].lng }, DEFAULT_ZOOM_WITH_FIX);
            return;
        }

        let minLat = Infinity;
        let maxLat = -Infinity;
        let minLng = Infinity;
        let maxLng = -Infinity;
        for (const p of pts) {
            if (p.lat < minLat) minLat = p.lat;
            if (p.lat > maxLat) maxLat = p.lat;
            if (p.lng < minLng) minLng = p.lng;
            if (p.lng > maxLng) maxLng = p.lng;
        }

        const midLat = (minLat + maxLat) * 0.5;
        const midLng = (minLng + maxLng) * 0.5;

        const padW = Math.max(120, viewportSize.width * 0.72);
        const padH = Math.max(100, viewportSize.height * 0.72);
        let bestZoom = MIN_ZOOM;
        for (let z = MAX_NATIVE_ZOOM; z >= MIN_ZOOM; z--) {
            const pMin = latLngToWorldPx(maxLat, minLng, z);
            const pMax = latLngToWorldPx(minLat, maxLng, z);
            const spanX = Math.abs(pMax.x - pMin.x);
            const spanY = Math.abs(pMax.y - pMin.y);
            if (spanX <= padW && spanY <= padH) {
                bestZoom = z;
                break;
            }
        }
        updateView(
            { lat: midLat, lng: midLng },
            Math.min(16, Math.max(MIN_ZOOM, bestZoom))
        );
    }, [
        autoFitBounds,
        fix,
        activeRoutePolyline,
        selectedPoiId,
        criticalPois,
        kmzGeoJson,
        viewportSize.width,
        viewportSize.height,
        updateView,
    ]);

    // Observar cambios de tema Light/Dark en <html>
    useEffect(() => {
        if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
            return;
        }
        const root = document.documentElement;
        const syncTheme = () => setIsDarkTheme(root.classList.contains('dark'));
        syncTheme();
        const observer = new MutationObserver(syncTheme);
        observer.observe(root, { attributes: true, attributeFilter: ['class'] });
        return () => observer.disconnect();
    }, []);

    // Observar dimensiones reales del contenedor
    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;

        const updateSize = () => {
            const rect = el.getBoundingClientRect();
            const width = Math.max(240, Math.round(rect.width));
            setViewportSize({ width, height: heightPx });
        };

        updateSize();

        if (typeof ResizeObserver !== 'undefined') {
            const ro = new ResizeObserver(updateSize);
            ro.observe(el);
            return () => ro.disconnect();
        }

        window.addEventListener('resize', updateSize);
        return () => window.removeEventListener('resize', updateSize);
    }, [heightPx]);

    // Limpieza obligatoria GPU/Canvas, rAF, AbortControllers y bitmaps al desmontar
    useEffect(() => {
        const canvasEl = canvasRef.current;
        return () => {
            if (rafRef.current !== null) {
                cancelAnimationFrame(rafRef.current);
                rafRef.current = null;
            }
            clearRetryTimer();
            abortAllZoomControllers();
            tileCacheRef.current.forEach((asset) => closeDecodedTileAsset(asset));
            tileCacheRef.current.clear();
            pendingTilesRef.current.clear();
            activePointersRef.current.clear();
            disposeCanvasGpuResources(canvasEl);
        };
    }, [abortAllZoomControllers, clearRetryTimer]);

    const recordTileFailure = useCallback((key: string, permanentMissing = false) => {
        if (permanentMissing) {
            failedTilesRef.current.set(key, {
                attempts: TILE_MAX_ATTEMPTS,
                nextRetryAtMs: Infinity,
                permanentMissing: true,
            });
            return;
        }
        const prev = failedTilesRef.current.get(key);
        if (prev?.permanentMissing) return;
        const attempts = (prev?.attempts ?? 0) + 1;
        const backoffIdx = Math.min(attempts - 1, TILE_RETRY_BACKOFF_MS.length - 1);
        const delayMs = TILE_RETRY_BACKOFF_MS[backoffIdx];
        failedTilesRef.current.set(key, {
            attempts,
            nextRetryAtMs: attempts < TILE_MAX_ATTEMPTS ? Date.now() + delayMs : Infinity,
            permanentMissing: false,
        });
    }, []);

    const ensureTileLoaded = useCallback(
        async (z: number, tx: number, ty: number, signal: AbortSignal) => {
            if (signal.aborted) return;
            const key = `${tileCacheScope}:${z}:${tx}:${ty}`;
            if (tileCacheRef.current.has(key)) {
                getCachedTileLRU(key);
                return;
            }
            const existingPending = pendingTilesRef.current.get(key);
            if (existingPending && !existingPending.aborted) {
                return;
            }
            const failEntry = failedTilesRef.current.get(key);
            if (
                failEntry &&
                (failEntry.permanentMissing ||
                    failEntry.attempts >= TILE_MAX_ATTEMPTS ||
                    Date.now() < failEntry.nextRetryAtMs)
            ) {
                return;
            }

            pendingTilesRef.current.set(key, signal);
            try {
                let bytes = await getOfflineTile(tileCacheScope, z, tx, ty);
                let contentType: string | undefined;

                if (
                    !bytes &&
                    !signal.aborted &&
                    (typeof navigator === 'undefined' || navigator.onLine)
                ) {
                    try {
                        const res = await coreAuthFetch(
                            buildTileEndpoint(basemapId, z, tx, ty, tileTheme),
                            { signal }
                        );
                        if (res.status === 404) {
                            throw new TileNotFoundError();
                        }
                        if (res.ok) {
                            contentType = res.headers?.get?.('content-type') || undefined;
                            const buf = await res.arrayBuffer();
                            bytes = new Uint8Array(buf);
                            await putOfflineTile(tileCacheScope, z, tx, ty, bytes).catch(() => {});
                        } else if (!signal.aborted) {
                            recordTileFailure(key, false);
                            setTileTick((tick) => tick + 1);
                        }
                    } catch (err) {
                        if (!signal.aborted) {
                            if (err instanceof TileNotFoundError) {
                                recordTileFailure(key, true);
                            } else {
                                recordTileFailure(key, false);
                            }
                            setTileTick((tick) => tick + 1);
                        }
                    }
                } else if (!bytes && !signal.aborted) {
                    recordTileFailure(key, false);
                    setTileTick((tick) => tick + 1);
                }

                if (bytes && !signal.aborted) {
                    const decoded = await decodeTileBytes(bytes, contentType);
                    if (decoded && !signal.aborted) {
                        failedTilesRef.current.delete(key);
                        putCachedTileLRU(key, decoded);
                        setTileTick((t) => t + 1);
                    }
                }
            } finally {
                if (pendingTilesRef.current.get(key) === signal) {
                    pendingTilesRef.current.delete(key);
                }
            }
        },
        [basemapId, getCachedTileLRU, putCachedTileLRU, recordTileFailure, tileCacheScope, tileTheme]
    );

    const hasAncestorTile = useCallback(
        (tz: number, wrappedTx: number, ty: number): boolean => {
            for (let k = 1; k <= MAX_PARENT_FALLBACK_LEVELS; k++) {
                const pz = tz - k;
                if (pz < MIN_ZOOM) break;
                const factor = Math.pow(2, k);
                const ptx = Math.floor(wrappedTx / factor);
                const pty = Math.floor(ty / factor);
                if (tileCacheRef.current.has(`${tileCacheScope}:${pz}:${ptx}:${pty}`)) {
                    return true;
                }
            }
            return false;
        },
        [tileCacheScope]
    );

    // Evaluar disponibilidad de teselas y programar reintentos con backoff deduplicado
    useEffect(() => {
        const isGoogleSat = isGoogleSatelliteBasemap(basemapId);
        const tz = fetchZoom;
        const tileSpanPx = TILE_SIZE * Math.pow(2, zoom - tz);
        const centerWorldFloat = latLngToWorldPx(viewCenter.lat, viewCenter.lng, zoom);
        const topLeftWorldX = centerWorldFloat.x - viewportSize.width / 2;
        const topLeftWorldY = centerWorldFloat.y - viewportSize.height / 2;
        const maxTileIdx = Math.pow(2, tz);

        const minTx = Math.floor(topLeftWorldX / tileSpanPx);
        const maxTx = Math.floor((topLeftWorldX + viewportSize.width) / tileSpanPx);
        const minTy = Math.max(0, Math.floor(topLeftWorldY / tileSpanPx));
        const maxTy = Math.min(
            maxTileIdx - 1,
            Math.floor((topLeftWorldY + viewportSize.height) / tileSpanPx)
        );

        let renderedNativeOrParentCount = 0;
        let exhaustedTransientCount = 0;
        let pendingVisibleCount = 0;
        let earliestRetryAtMs = Infinity;
        const nowMs = Date.now();

        for (let tx = minTx; tx <= maxTx; tx++) {
            const wrappedTx = ((tx % maxTileIdx) + maxTileIdx) % maxTileIdx;
            for (let ty = minTy; ty <= maxTy; ty++) {
                const key = `${tileCacheScope}:${tz}:${wrappedTx}:${ty}`;
                if (tileCacheRef.current.has(key)) {
                    renderedNativeOrParentCount++;
                    continue;
                }
                if (hasAncestorTile(tz, wrappedTx, ty)) {
                    renderedNativeOrParentCount++;
                }
                const pendingSignal = pendingTilesRef.current.get(key);
                if (pendingSignal && !pendingSignal.aborted) {
                    pendingVisibleCount++;
                    continue;
                }
                const failEntry = failedTilesRef.current.get(key);
                if (failEntry) {
                    if (failEntry.permanentMissing) {
                        continue;
                    }
                    if (failEntry.attempts >= TILE_MAX_ATTEMPTS) {
                        exhaustedTransientCount++;
                    } else {
                        pendingVisibleCount++;
                        if (failEntry.nextRetryAtMs < earliestRetryAtMs) {
                            earliestRetryAtMs = failEntry.nextRetryAtMs;
                        }
                    }
                }
            }
        }

        if (Number.isFinite(earliestRetryAtMs)) {
            const targetMs = Math.max(nowMs + 50, earliestRetryAtMs);
            if (
                retryTimerRef.current === null ||
                retryTargetMsRef.current === null ||
                targetMs < retryTargetMsRef.current - 25
            ) {
                clearRetryTimer();
                retryTargetMsRef.current = targetMs;
                retryTimerRef.current = setTimeout(() => {
                    retryTimerRef.current = null;
                    retryTargetMsRef.current = null;
                    setTileTick((tick) => tick + 1);
                }, Math.max(0, targetMs - Date.now()));
            }
        } else {
            clearRetryTimer();
        }

        if (!isGoogleSat) {
            if (tilesUnavailableRef.current) {
                tilesUnavailableRef.current = false;
                setTilesUnavailable(false);
            }
            return;
        }

        const nextUnavailable =
            renderedNativeOrParentCount === 0 &&
            exhaustedTransientCount > 0 &&
            pendingVisibleCount === 0;
        if (tilesUnavailableRef.current !== nextUnavailable) {
            tilesUnavailableRef.current = nextUnavailable;
            setTilesUnavailable(nextUnavailable);
        }
    }, [
        basemapId,
        clearRetryTimer,
        fetchZoom,
        hasAncestorTile,
        tileCacheScope,
        tileTick,
        viewCenter.lat,
        viewCenter.lng,
        viewportSize.height,
        viewportSize.width,
        zoom,
    ]);

    // Renderizado principal en Canvas 2D
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;

        if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
        }

        rafRef.current = requestAnimationFrame(() => {
            const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
            const cssW = viewportSize.width;
            const cssH = viewportSize.height;

            canvas.width = Math.round(cssW * dpr);
            canvas.height = Math.round(cssH * dpr);

            const ctx = canvas.getContext('2d');
            if (!ctx) return;

            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

            const bg = isDarkTheme ? '#07090D' : '#F8FAFC';
            const gridStroke = isDarkTheme ? '#12151C' : '#E2E8F0';
            const subText = isDarkTheme ? '#8A93A6' : '#475569';
            const primaryText = isDarkTheme ? '#F3F4F6' : '#0F172A';
            const isGoogleSat = isGoogleSatelliteBasemap(basemapId);

            // 1. Fondo industrial plano
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, cssW, cssH);

            // 2. Teselas con zoom fraccional continuo y fallback padre hasta 6 niveles
            const tz = fetchZoom;
            const activeSignal = getZoomAbortSignal(tz);
            const tileSpanPx = TILE_SIZE * Math.pow(2, zoom - tz);
            const centerWorldFloat = latLngToWorldPx(viewCenter.lat, viewCenter.lng, zoom);
            const topLeftWorldX = centerWorldFloat.x - cssW / 2;
            const topLeftWorldY = centerWorldFloat.y - cssH / 2;
            const maxTileIdx = Math.pow(2, tz);

            const minTx = Math.floor(topLeftWorldX / tileSpanPx);
            const maxTx = Math.floor((topLeftWorldX + cssW) / tileSpanPx);
            const minTy = Math.max(0, Math.floor(topLeftWorldY / tileSpanPx));
            const maxTy = Math.min(maxTileIdx - 1, Math.floor((topLeftWorldY + cssH) / tileSpanPx));

            let renderedTilesCount = 0;
            const nowMs = Date.now();
            const tileAlpha = isGoogleSat ? 1.0 : isDarkTheme ? 0.36 : 0.45;

            for (let tx = minTx; tx <= maxTx; tx++) {
                const wrappedTx = ((tx % maxTileIdx) + maxTileIdx) % maxTileIdx;
                const x0 = Math.floor(tx * tileSpanPx - topLeftWorldX);
                const drawW = Math.ceil((tx + 1) * tileSpanPx - topLeftWorldX) - x0;

                for (let ty = minTy; ty <= maxTy; ty++) {
                    const y0 = Math.floor(ty * tileSpanPx - topLeftWorldY);
                    const drawH = Math.ceil((ty + 1) * tileSpanPx - topLeftWorldY) - y0;
                    const key = `${tileCacheScope}:${tz}:${wrappedTx}:${ty}`;
                    const cachedAsset = getCachedTileLRU(key);

                    if (cachedAsset) {
                        renderedTilesCount++;
                        ctx.save();
                        ctx.imageSmoothingEnabled = true;
                        ctx.imageSmoothingQuality = 'high';
                        ctx.globalAlpha = tileAlpha;
                        ctx.drawImage(cachedAsset, x0, y0, drawW, drawH);
                        ctx.restore();
                        continue;
                    }

                    // Fallback de ancestros hasta MAX_PARENT_FALLBACK_LEVELS niveles (cero flashes)
                    for (let k = 1; k <= MAX_PARENT_FALLBACK_LEVELS; k++) {
                        const pz = tz - k;
                        if (pz < MIN_ZOOM) break;
                        const factor = Math.pow(2, k);
                        const ptx = Math.floor(wrappedTx / factor);
                        const pty = Math.floor(ty / factor);
                        const pKey = `${tileCacheScope}:${pz}:${ptx}:${pty}`;
                        const parentAsset = getCachedTileLRU(pKey);
                        if (parentAsset) {
                            const { width: assetW, height: assetH } =
                                getDecodedTileSize(parentAsset);
                            const subW = assetW / factor;
                            const subH = assetH / factor;
                            const sx = (wrappedTx % factor) * subW;
                            const sy = (ty % factor) * subH;
                            ctx.save();
                            ctx.imageSmoothingEnabled = true;
                            ctx.imageSmoothingQuality = 'high';
                            ctx.globalAlpha = tileAlpha;
                            ctx.drawImage(parentAsset, sx, sy, subW, subH, x0, y0, drawW, drawH);
                            ctx.restore();
                            renderedTilesCount++;
                            break;
                        }
                    }

                    if (!activeSignal.aborted) {
                        const failEntry = failedTilesRef.current.get(key);
                        const isBlockedByFailure =
                            failEntry !== undefined &&
                            (failEntry.permanentMissing ||
                                failEntry.attempts >= TILE_MAX_ATTEMPTS ||
                                nowMs < failEntry.nextRetryAtMs);
                        if (!isBlockedByFailure) {
                            void ensureTileLoaded(tz, wrappedTx, ty, activeSignal);
                        }
                    }
                }
            }

            const hasSatelliteImagery = isGoogleSat && renderedTilesCount > 0;

            // 3. Métrica de escala y grilla métrica UTM exacta (conmutada por showUtmGrid)
            const metersPerPx =
                (156543.03392 * Math.cos((viewCenter.lat * Math.PI) / 180)) /
                Math.pow(2, zoom);
            const metricStep = chooseMetricStep(metersPerPx);
            const stepPx = metricStep / metersPerPx;

            let centerUtmE = 500000;
            let centerUtmN = 0;
            let utmZoneLabel = 'UTM';
            try {
                const utmCenter = wgs84ToUtm(viewCenter.lat, viewCenter.lng);
                centerUtmE = utmCenter.eastingM;
                centerUtmN = utmCenter.northingM;
                utmZoneLabel = `${String(utmCenter.zone).padStart(2, '0')}${utmCenter.band}`;
            } catch {
                // Coordenadas en polos extremos
            }

            if (showUtmGrid) {
                const firstEastingTick =
                    Math.floor((centerUtmE - (cssW / 2) * metersPerPx) / metricStep) * metricStep;
                const lastEastingTick =
                    Math.ceil((centerUtmE + (cssW / 2) * metersPerPx) / metricStep) * metricStep;

                const firstNorthingTick =
                    Math.floor((centerUtmN - (cssH / 2) * metersPerPx) / metricStep) * metricStep;
                const lastNorthingTick =
                    Math.ceil((centerUtmN + (cssH / 2) * metersPerPx) / metricStep) * metricStep;

                ctx.lineWidth = 1;
                ctx.font = '12px "Atkinson Hyperlegible Mono", monospace';
                const activeGridStroke = hasSatelliteImagery
                    ? 'rgba(255, 255, 255, 0.24)'
                    : gridStroke;

                for (let eTick = firstEastingTick; eTick <= lastEastingTick; eTick += metricStep) {
                    const px = Math.round(cssW / 2 + (eTick - centerUtmE) / metersPerPx) + 0.5;
                    if (px < 0 || px > cssW) continue;
                    ctx.strokeStyle = activeGridStroke;
                    ctx.beginPath();
                    ctx.moveTo(px, 0);
                    ctx.lineTo(px, cssH);
                    ctx.stroke();

                    if (stepPx >= 64 && px >= 72 && px <= cssW - 44) {
                        const labelStr = `${Math.round(eTick)}E`;
                        if (hasSatelliteImagery) {
                            const tw = ctx.measureText(labelStr).width;
                            ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
                            ctx.fillRect(px + 3, 4, tw + 6, 15);
                            ctx.fillStyle = '#F3F4F6';
                            ctx.fillText(labelStr, px + 6, 16);
                        } else {
                            ctx.fillStyle = subText;
                            ctx.fillText(labelStr, px + 4, 15);
                        }
                    }
                }

                for (let nTick = firstNorthingTick; nTick <= lastNorthingTick; nTick += metricStep) {
                    const py = Math.round(cssH / 2 - (nTick - centerUtmN) / metersPerPx) + 0.5;
                    if (py < 0 || py > cssH) continue;
                    ctx.strokeStyle = activeGridStroke;
                    ctx.beginPath();
                    ctx.moveTo(0, py);
                    ctx.lineTo(cssW, py);
                    ctx.stroke();

                    if (stepPx >= 64 && py >= 24 && py <= cssH - 46) {
                        const labelStr = `${Math.round(nTick)}N`;
                        if (hasSatelliteImagery) {
                            const tw = ctx.measureText(labelStr).width;
                            ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
                            ctx.fillRect(4, py - 17, tw + 6, 15);
                            ctx.fillStyle = '#F3F4F6';
                            ctx.fillText(labelStr, 7, py - 5);
                        } else {
                            ctx.fillStyle = subText;
                            ctx.fillText(labelStr, 8, py - 4);
                        }
                    }
                }
            }

            // 4. Retícula central de referencia y proyección auxiliar
            const viewCenterX = cssW / 2;
            const viewCenterY = cssH / 2;
            const projectToScreen = (lat: number, lng: number): { x: number; y: number } => {
                const w = latLngToWorldPx(lat, lng, zoom);
                return {
                    x: viewCenterX + (w.x - centerWorldFloat.x),
                    y: viewCenterY + (w.y - centerWorldFloat.y),
                };
            };

            // 4b. Capa GeoJSON .kmz / .kml (pertenencia minera en Cobre #C68346)
            if (kmzGeoJson) {
                const prims = extractGeoJsonPrimitives(kmzGeoJson);
                ctx.save();
                for (const ring of prims.polygons) {
                    if (ring.length < 3) continue;
                    ctx.beginPath();
                    ring.forEach((pt, idx) => {
                        const s = projectToScreen(pt.lat, pt.lng);
                        if (idx === 0) ctx.moveTo(s.x, s.y);
                        else ctx.lineTo(s.x, s.y);
                    });
                    ctx.closePath();
                    ctx.fillStyle = isDarkTheme
                        ? 'rgba(198, 131, 70, 0.16)'
                        : 'rgba(198, 131, 70, 0.14)';
                    ctx.strokeStyle = '#C68346';
                    ctx.lineWidth = 2;
                    ctx.fill();
                    ctx.stroke();
                }

                for (const line of prims.lines) {
                    if (line.length < 2) continue;
                    ctx.beginPath();
                    line.forEach((pt, idx) => {
                        const s = projectToScreen(pt.lat, pt.lng);
                        if (idx === 0) ctx.moveTo(s.x, s.y);
                        else ctx.lineTo(s.x, s.y);
                    });
                    ctx.strokeStyle = '#C68346';
                    ctx.lineWidth = 2;
                    ctx.stroke();
                }

                for (const pt of prims.points) {
                    const s = projectToScreen(pt.lat, pt.lng);
                    ctx.fillStyle = '#C68346';
                    ctx.fillRect(Math.round(s.x - 3), Math.round(s.y - 3), 6, 6);
                }
                ctx.restore();
            }

            // 4c. Polilínea decodificada de ruta vial real activa (Cian #00AEEF)
            if (activeRoutePolyline) {
                const routePts = decodeGooglePolyline(activeRoutePolyline);
                if (routePts.length >= 2) {
                    ctx.save();
                    ctx.beginPath();
                    routePts.forEach((pt, idx) => {
                        const s = projectToScreen(pt.lat, pt.lng);
                        if (idx === 0) ctx.moveTo(s.x, s.y);
                        else ctx.lineTo(s.x, s.y);
                    });
                    ctx.strokeStyle = '#00AEEF';
                    ctx.lineWidth = 2.5;
                    ctx.lineJoin = 'miter';
                    ctx.lineCap = 'butt';
                    ctx.stroke();
                    ctx.restore();
                }
            }

            // 4c2. Entidades GIS guardadas (waypoints, pistas, rutas, polígonos, tronadura)
            const nextGisHitboxes: Array<{ id: string; x: number; y: number; r: number }> = [];
            if (Array.isArray(gisFeatures) && gisFeatures.length > 0) {
                ctx.save();
                for (const feat of gisFeatures) {
                    const isSelected = Boolean(
                        selectedGisFeatureId && feat.id === selectedGisFeatureId
                    );
                    const hasAlert = Boolean(feat.gradeAlert || feat.slopeAlert);
                    const strokeColor =
                        feat.kind === 'BLAST_RADIUS' || hasAlert || isSelected
                            ? '#C68346'
                            : '#00AEEF';

                    if (feat.kind === 'WAYPOINT') {
                        const v = feat.vertices[0];
                        if (!v) continue;
                        const s = projectToScreen(v.lat, v.lng);
                        if (s.x < -32 || s.x > cssW + 32 || s.y < -32 || s.y > cssH + 32) {
                            continue;
                        }
                        const half = isSelected ? 6 : 5;
                        ctx.fillStyle = isDarkTheme ? '#000000' : '#FFFFFF';
                        ctx.fillRect(Math.round(s.x - half), Math.round(s.y - half), half * 2, half * 2);
                        ctx.strokeStyle = strokeColor;
                        ctx.lineWidth = isSelected ? 2 : 1.5;
                        ctx.strokeRect(
                            Math.round(s.x - half) + 0.5,
                            Math.round(s.y - half) + 0.5,
                            half * 2 - 1,
                            half * 2 - 1
                        );
                        if (feat.name) {
                            const tag = feat.name.trim().slice(0, 20).toUpperCase();
                            ctx.font = '700 11px "Atkinson Hyperlegible Mono", monospace';
                            const tw = ctx.measureText(tag).width;
                            const bx = Math.min(cssW - tw - 14, Math.max(6, s.x + 9));
                            const by = Math.max(20, Math.min(cssH - 36, s.y - 9));
                            ctx.fillStyle = isDarkTheme
                                ? 'rgba(0, 0, 0, 0.85)'
                                : 'rgba(255, 255, 255, 0.9)';
                            ctx.fillRect(bx, by, tw + 8, 17);
                            ctx.strokeStyle = strokeColor;
                            ctx.lineWidth = 1;
                            ctx.strokeRect(bx + 0.5, by + 0.5, tw + 7, 16);
                            ctx.fillStyle = primaryText;
                            ctx.fillText(tag, bx + 4, by + 12);
                        }
                        nextGisHitboxes.push({ id: feat.id, x: s.x, y: s.y, r: 16 });
                    } else if (feat.kind === 'FREE_TRACK' || feat.kind === 'ROAD_ROUTE') {
                        const pts = feat.encodedPolyline
                            ? decodeGooglePolyline(feat.encodedPolyline)
                            : feat.vertices;
                        if (pts.length < 2) continue;
                        ctx.beginPath();
                        pts.forEach((pt, idx) => {
                            const s = projectToScreen(pt.lat, pt.lng);
                            if (idx === 0) ctx.moveTo(s.x, s.y);
                            else ctx.lineTo(s.x, s.y);
                        });
                        ctx.strokeStyle = strokeColor;
                        ctx.lineWidth = isSelected ? 3.5 : 2.5;
                        ctx.lineJoin = 'miter';
                        ctx.lineCap = 'butt';
                        if (feat.kind === 'FREE_TRACK') {
                            ctx.setLineDash([6, 3]);
                        } else {
                            ctx.setLineDash([]);
                        }
                        ctx.stroke();
                        ctx.setLineDash([]);
                        const mid = pts[Math.floor(pts.length / 2)];
                        const sm = projectToScreen(mid.lat, mid.lng);
                        nextGisHitboxes.push({ id: feat.id, x: sm.x, y: sm.y, r: 14 });
                    } else if (feat.kind === 'POLYGON') {
                        if (feat.vertices.length < 3) continue;
                        ctx.beginPath();
                        feat.vertices.forEach((pt, idx) => {
                            const s = projectToScreen(pt.lat, pt.lng);
                            if (idx === 0) ctx.moveTo(s.x, s.y);
                            else ctx.lineTo(s.x, s.y);
                        });
                        ctx.closePath();
                        ctx.fillStyle =
                            strokeColor === '#C68346'
                                ? 'rgba(198, 131, 70, 0.16)'
                                : 'rgba(0, 174, 239, 0.14)';
                        ctx.fill();
                        ctx.strokeStyle = strokeColor;
                        ctx.lineWidth = isSelected ? 2.5 : 1.75;
                        ctx.stroke();
                        const s0 = projectToScreen(feat.vertices[0].lat, feat.vertices[0].lng);
                        nextGisHitboxes.push({ id: feat.id, x: s0.x, y: s0.y, r: 14 });
                    } else if (feat.kind === 'BLAST_RADIUS') {
                        const center = feat.vertices[0];
                        if (!center || !feat.radiusM || feat.radiusM <= 0) continue;
                        const s = projectToScreen(center.lat, center.lng);
                        const rPx = Math.max(6, feat.radiusM / metersPerPx);
                        ctx.fillStyle = 'rgba(198, 131, 70, 0.14)';
                        ctx.strokeStyle = '#C68346';
                        ctx.lineWidth = isSelected ? 2.5 : 1.75;
                        ctx.setLineDash([6, 4]);
                        ctx.beginPath();
                        ctx.arc(s.x, s.y, rPx, 0, Math.PI * 2);
                        ctx.fill();
                        ctx.stroke();
                        ctx.setLineDash([]);
                        ctx.fillStyle = '#C68346';
                        ctx.fillRect(Math.round(s.x - 3), Math.round(s.y - 3), 6, 6);
                        nextGisHitboxes.push({ id: feat.id, x: s.x, y: s.y, r: 16 });
                    }
                }
                ctx.restore();
            }
            gisHitboxesRef.current = nextGisHitboxes;

            // 4c3. Borrador de herramienta activa (draftVertices / draftBlastRadiusM)
            if (Array.isArray(draftVertices) && draftVertices.length > 0) {
                ctx.save();
                const isCopperTool =
                    activeTool === 'AREA' ||
                    activeTool === 'BLAST_RADIUS' ||
                    activeTool === 'MEASURE';
                const draftColor = isCopperTool ? '#C68346' : '#00AEEF';

                if (
                    activeTool === 'BLAST_RADIUS' &&
                    typeof draftBlastRadiusM === 'number' &&
                    draftBlastRadiusM > 0
                ) {
                    const sc = projectToScreen(draftVertices[0].lat, draftVertices[0].lng);
                    const rPx = Math.max(6, draftBlastRadiusM / metersPerPx);
                    ctx.fillStyle = 'rgba(198, 131, 70, 0.14)';
                    ctx.strokeStyle = '#C68346';
                    ctx.lineWidth = 2;
                    ctx.setLineDash([6, 4]);
                    ctx.beginPath();
                    ctx.arc(sc.x, sc.y, rPx, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.stroke();
                    ctx.setLineDash([]);
                }

                if (draftVertices.length >= 2) {
                    ctx.beginPath();
                    draftVertices.forEach((pt, idx) => {
                        const s = projectToScreen(pt.lat, pt.lng);
                        if (idx === 0) ctx.moveTo(s.x, s.y);
                        else ctx.lineTo(s.x, s.y);
                    });
                    if (activeTool === 'AREA' && draftVertices.length >= 3) {
                        ctx.closePath();
                        ctx.fillStyle = 'rgba(198, 131, 70, 0.16)';
                        ctx.fill();
                    }
                    ctx.strokeStyle = draftColor;
                    ctx.lineWidth = 2;
                    ctx.setLineDash([5, 3]);
                    ctx.stroke();
                    ctx.setLineDash([]);
                }

                for (const pt of draftVertices) {
                    const s = projectToScreen(pt.lat, pt.lng);
                    ctx.fillStyle = draftColor;
                    ctx.fillRect(Math.round(s.x - 4), Math.round(s.y - 4), 8, 8);
                    ctx.strokeStyle = bg;
                    ctx.lineWidth = 1.5;
                    ctx.strokeRect(Math.round(s.x - 4), Math.round(s.y - 4), 8, 8);
                }
                ctx.restore();
            }

            // 4d. Marcadores clicables de Puntos Críticos (Emergencia #C68346 / Logística #00AEEF)
            const nextHitboxes: Array<{ id: string; x: number; y: number; r: number }> = [];
            if (Array.isArray(criticalPois) && criticalPois.length > 0) {
                ctx.save();
                for (const poi of criticalPois) {
                    if (!Number.isFinite(poi.lat) || !Number.isFinite(poi.lng)) continue;
                    const s = projectToScreen(poi.lat, poi.lng);
                    if (s.x < -24 || s.x > cssW + 24 || s.y < -24 || s.y > cssH + 24) continue;

                    const isSelected = Boolean(selectedPoiId && poi.id === selectedPoiId);
                    const isEmergencyCategory =
                        poi.isAlert ||
                        poi.category === 'HEALTH_URGENCY' ||
                        poi.category === 'FIRE_RESCUE' ||
                        poi.category === 'POLICE' ||
                        poi.category === 'SERNAGEOMIN';
                    const markerColor = isEmergencyCategory ? '#C68346' : '#00AEEF';
                    const half = isSelected ? 6 : 4;

                    if (isSelected) {
                        ctx.strokeStyle = markerColor;
                        ctx.lineWidth = 1.5;
                        ctx.strokeRect(
                            Math.round(s.x - half - 4) + 0.5,
                            Math.round(s.y - half - 4) + 0.5,
                            (half + 4) * 2 - 1,
                            (half + 4) * 2 - 1
                        );
                    }

                    ctx.fillStyle = markerColor;
                    ctx.fillRect(Math.round(s.x - half), Math.round(s.y - half), half * 2, half * 2);
                    ctx.strokeStyle = bg;
                    ctx.lineWidth = 1.5;
                    ctx.strokeRect(Math.round(s.x - half), Math.round(s.y - half), half * 2, half * 2);

                    if (isSelected && poi.name) {
                        const tag = poi.name.trim().slice(0, 32).toUpperCase();
                        ctx.font = '700 12px "Atkinson Hyperlegible Mono", monospace';
                        const tw = ctx.measureText(tag).width;
                        const bx = Math.min(cssW - tw - 18, Math.max(8, s.x + 12));
                        const by = Math.max(24, Math.min(cssH - 42, s.y - 10));
                        ctx.fillStyle = isDarkTheme ? '#000000' : '#FFFFFF';
                        ctx.fillRect(bx, by, tw + 12, 20);
                        ctx.strokeStyle = markerColor;
                        ctx.lineWidth = 1;
                        ctx.strokeRect(bx + 0.5, by + 0.5, tw + 11, 19);
                        ctx.fillStyle = primaryText;
                        ctx.fillText(tag, bx + 6, by + 14);
                    }

                    nextHitboxes.push({ id: poi.id, x: s.x, y: s.y, r: 14 });
                }
                ctx.restore();
            }
            poiHitboxesRef.current = nextHitboxes;

            // 5. Marcador y anillo de incertidumbre si existe fix
            if (fix) {
                const fixWorld = latLngToWorldPx(fix.lat, fix.lng, zoom);
                const mx = viewCenterX + (fixWorld.x - centerWorldFloat.x);
                const my = viewCenterY + (fixWorld.y - centerWorldFloat.y);

                if (typeof fix.accuracyM === 'number' && fix.accuracyM > 0) {
                    const radiusPx = Math.max(8, Math.min(220, fix.accuracyM / metersPerPx));
                    ctx.save();
                    ctx.fillStyle = 'rgba(0, 174, 239, 0.12)';
                    ctx.strokeStyle = '#00AEEF';
                    ctx.lineWidth = 1;
                    ctx.setLineDash([4, 3]);
                    ctx.beginPath();
                    ctx.arc(mx, my, radiusPx, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.stroke();
                    ctx.restore();
                }

                // Mira ortogonal industrial en Cobre #C68346
                ctx.strokeStyle = '#C68346';
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.moveTo(mx - 18, my);
                ctx.lineTo(mx + 18, my);
                ctx.moveTo(mx, my - 18);
                ctx.lineTo(mx, my + 18);
                ctx.stroke();

                // Marcador cuadrado 0px
                ctx.fillStyle = '#C68346';
                ctx.fillRect(Math.round(mx - 5), Math.round(my - 5), 10, 10);
                ctx.strokeStyle = bg;
                ctx.lineWidth = 1.5;
                ctx.strokeRect(Math.round(mx - 5), Math.round(my - 5), 10, 10);

                const cleanLabel = (label || '').trim();
                if (cleanLabel) {
                    const tagText = cleanLabel.slice(0, 36).toUpperCase();
                    ctx.font = '700 12px "Atkinson Hyperlegible Mono", monospace';
                    const textW = ctx.measureText(tagText).width;
                    const boxX = Math.min(cssW - textW - 22, Math.max(8, mx + 12));
                    const boxY = Math.max(24, my - 24);
                    ctx.fillStyle = isDarkTheme ? '#000000' : '#FFFFFF';
                    ctx.fillRect(boxX, boxY, textW + 12, 20);
                    ctx.strokeStyle = '#C68346';
                    ctx.lineWidth = 1;
                    ctx.strokeRect(boxX + 0.5, boxY + 0.5, textW + 11, 19);
                    ctx.fillStyle = primaryText;
                    ctx.fillText(tagText, boxX + 6, boxY + 14);
                }
            }

            // 6. Rosa Norte geométrica (esquina superior derecha)
            const compassX = cssW - 28;
            const compassY = 34;
            ctx.save();
            ctx.translate(compassX, compassY);
            if (hasSatelliteImagery) {
                ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
                ctx.fillRect(-14, -18, 28, 38);
            }
            ctx.fillStyle = '#00AEEF';
            ctx.beginPath();
            ctx.moveTo(0, -13);
            ctx.lineTo(6, 4);
            ctx.lineTo(0, 0);
            ctx.closePath();
            ctx.fill();

            ctx.fillStyle = '#C68346';
            ctx.beginPath();
            ctx.moveTo(0, -13);
            ctx.lineTo(-6, 4);
            ctx.lineTo(0, 0);
            ctx.closePath();
            ctx.fill();

            ctx.font = '700 12px "Atkinson Hyperlegible Mono", monospace';
            ctx.fillStyle = hasSatelliteImagery ? '#F3F4F6' : primaryText;
            ctx.textAlign = 'center';
            ctx.fillText('N', 0, 17);
            ctx.restore();

            // 7. Barra de escala métrica exacta (esquina inferior izquierda)
            const scaleBarWidth = Math.max(40, Math.min(150, Math.round(stepPx)));
            const scaleMetersShown = Math.round(scaleBarWidth * metersPerPx);
            const scaleLabelText = formatMetricDistance(
                scaleMetersShown > 0 ? scaleMetersShown : metricStep
            );
            const scaleX = 14;
            const scaleY = cssH - 18;
            const zoomLabel = Number.isInteger(zoom) ? zoom.toFixed(0) : zoom.toFixed(1);
            const scaleSummary = `${scaleLabelText} · ${utmZoneLabel} · Z${zoomLabel}`;

            ctx.font = '700 12px "Atkinson Hyperlegible Mono", monospace';
            if (hasSatelliteImagery) {
                const sw = Math.max(scaleBarWidth + 8, ctx.measureText(scaleSummary).width + 10);
                ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
                ctx.fillRect(scaleX - 5, scaleY - 22, sw, 28);
            }

            ctx.strokeStyle = '#00AEEF';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(scaleX, scaleY);
            ctx.lineTo(scaleX + scaleBarWidth, scaleY);
            ctx.moveTo(scaleX, scaleY - 5);
            ctx.lineTo(scaleX, scaleY + 3);
            ctx.moveTo(scaleX + scaleBarWidth, scaleY - 5);
            ctx.lineTo(scaleX + scaleBarWidth, scaleY + 3);
            ctx.stroke();

            ctx.fillStyle = hasSatelliteImagery ? '#F3F4F6' : primaryText;
            ctx.textAlign = 'left';
            ctx.fillText(scaleSummary, scaleX, scaleY - 8);
        });
    }, [
        activeRoutePolyline,
        activeTool,
        basemapId,
        criticalPois,
        draftBlastRadiusM,
        draftVertices,
        ensureTileLoaded,
        fetchZoom,
        fix,
        getCachedTileLRU,
        getZoomAbortSignal,
        gisFeatures,
        isDarkTheme,
        kmzGeoJson,
        label,
        retrySignal,
        selectedGisFeatureId,
        selectedPoiId,
        showUtmGrid,
        tileCacheScope,
        tileTick,
        viewCenter,
        viewportSize,
        zoom,
    ]);

    const handleZoomIn = () => {
        applyAnchoredZoom(
            viewRef.current.zoom + 1,
            viewportSizeRef.current.width / 2,
            viewportSizeRef.current.height / 2
        );
    };

    const handleZoomOut = () => {
        applyAnchoredZoom(
            viewRef.current.zoom - 1,
            viewportSizeRef.current.width / 2,
            viewportSizeRef.current.height / 2
        );
    };

    const handleRecenter = () => {
        if (fix) {
            updateView({ lat: fix.lat, lng: fix.lng }, DEFAULT_ZOOM_WITH_FIX);
        } else {
            updateView(DEFAULT_CENTER, DEFAULT_ZOOM_EMPTY);
        }
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!interactive && !onSelectPoi && !onSelectGisFeature && !onMapClick) return;
        activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (interactive && activePointersRef.current.size >= 2) {
            const pts = Array.from(activePointersRef.current.values());
            const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
            pinchStateRef.current = {
                active: true,
                lastDist: dist,
                lastMidX: (pts[0].x + pts[1].x) * 0.5,
                lastMidY: (pts[0].y + pts[1].y) * 0.5,
            };
            dragStateRef.current.active = false;
            suppressClickUntilRef.current = Date.now() + 350;
            e.currentTarget.setPointerCapture(e.pointerId);
            return;
        }

        dragStateRef.current = {
            active: true,
            startX: e.clientX,
            startY: e.clientY,
            lastX: e.clientX,
            lastY: e.clientY,
            movedPx: 0,
        };
        if (interactive) {
            e.currentTarget.setPointerCapture(e.pointerId);
        }
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (activePointersRef.current.has(e.pointerId)) {
            activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        }

        if (interactive && activePointersRef.current.size >= 2 && pinchStateRef.current.active) {
            const pts = Array.from(activePointersRef.current.values());
            const nextDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
            const nextMidX = (pts[0].x + pts[1].x) * 0.5;
            const nextMidY = (pts[0].y + pts[1].y) * 0.5;
            const prevDist = pinchStateRef.current.lastDist;
            const midDx = nextMidX - pinchStateRef.current.lastMidX;
            const midDy = nextMidY - pinchStateRef.current.lastMidY;

            // Pan por desplazamiento del punto medio
            const prev = viewRef.current;
            const prevCenterWorld = latLngToWorldPx(prev.center.lat, prev.center.lng, prev.zoom);
            const pannedCenter = worldPxToLatLng(
                prevCenterWorld.x - midDx,
                prevCenterWorld.y - midDy,
                prev.zoom
            );
            updateView(pannedCenter, prev.zoom);

            // Zoom logarítmico anclado al punto medio entre los dos dedos
            if (prevDist > 4 && nextDist > 4 && canvasRef.current) {
                const rect = canvasRef.current.getBoundingClientRect();
                const anchorPx = nextMidX - rect.left;
                const anchorPy = nextMidY - rect.top;
                const nextZoom = viewRef.current.zoom + Math.log2(nextDist / prevDist);
                applyAnchoredZoom(nextZoom, anchorPx, anchorPy);
            }

            pinchStateRef.current = {
                active: true,
                lastDist: nextDist,
                lastMidX: nextMidX,
                lastMidY: nextMidY,
            };
            suppressClickUntilRef.current = Date.now() + 350;
            return;
        }

        if (!interactive || !dragStateRef.current.active) return;
        const dx = e.clientX - dragStateRef.current.lastX;
        const dy = e.clientY - dragStateRef.current.lastY;
        dragStateRef.current.lastX = e.clientX;
        dragStateRef.current.lastY = e.clientY;
        dragStateRef.current.movedPx += Math.hypot(dx, dy);

        const prev = viewRef.current;
        const centerWorld = latLngToWorldPx(prev.center.lat, prev.center.lng, prev.zoom);
        const nextCenter = worldPxToLatLng(centerWorld.x - dx, centerWorld.y - dy, prev.zoom);
        updateView(nextCenter, prev.zoom);
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
        activePointersRef.current.delete(e.pointerId);
        if (interactive && e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
        }

        if (pinchStateRef.current.active) {
            if (activePointersRef.current.size < 2) {
                pinchStateRef.current.active = false;
            }
            suppressClickUntilRef.current = Date.now() + 350;
            dragStateRef.current.active = false;
            return;
        }

        if (!dragStateRef.current.active) return;
        const totalMoved = dragStateRef.current.movedPx;
        dragStateRef.current.active = false;

        if (Date.now() < suppressClickUntilRef.current) return;

        if (totalMoved < 6 && canvasRef.current) {
            const rect = canvasRef.current.getBoundingClientRect();
            const clickX = e.clientX - rect.left;
            const clickY = e.clientY - rect.top;

            if (activeTool !== 'NONE' && onMapClick) {
                const offsetX = clickX - rect.width / 2;
                const offsetY = clickY - rect.height / 2;
                const cur = viewRef.current;
                const centerWorld = latLngToWorldPx(cur.center.lat, cur.center.lng, cur.zoom);
                const selected = worldPxToLatLng(
                    centerWorld.x + offsetX,
                    centerWorld.y + offsetY,
                    cur.zoom
                );
                const nextFix = buildCanonicalGeoFix({
                    lat: selected.lat,
                    lng: selected.lng,
                    source: 'MANUAL_INPUT',
                });
                onMapClick({ lat: nextFix.lat, lng: nextFix.lng, fix: nextFix });
                return;
            }

            if (onSelectGisFeature && gisHitboxesRef.current.length > 0) {
                let bestId: string | null = null;
                let bestDist = Infinity;
                for (const hb of gisHitboxesRef.current) {
                    const d = Math.hypot(clickX - hb.x, clickY - hb.y);
                    if (d <= hb.r && d < bestDist) {
                        bestDist = d;
                        bestId = hb.id;
                    }
                }
                if (bestId) {
                    onSelectGisFeature(bestId);
                    return;
                }
            }

            if (onSelectPoi && poiHitboxesRef.current.length > 0) {
                let bestId: string | null = null;
                let bestDist = Infinity;
                for (const hb of poiHitboxesRef.current) {
                    const d = Math.hypot(clickX - hb.x, clickY - hb.y);
                    if (d <= hb.r && d < bestDist) {
                        bestDist = d;
                        bestId = hb.id;
                    }
                }
                if (bestId) {
                    onSelectPoi(bestId);
                    return;
                }
            }

            if (interactive && (onSelectCoordinates || onMapClick)) {
                const offsetX = clickX - rect.width / 2;
                const offsetY = clickY - rect.height / 2;
                const cur = viewRef.current;
                const centerWorld = latLngToWorldPx(cur.center.lat, cur.center.lng, cur.zoom);
                const selected = worldPxToLatLng(
                    centerWorld.x + offsetX,
                    centerWorld.y + offsetY,
                    cur.zoom
                );
                const nextFix = buildCanonicalGeoFix({
                    lat: selected.lat,
                    lng: selected.lng,
                    source: 'MANUAL_INPUT',
                });
                onMapClick?.({ lat: nextFix.lat, lng: nextFix.lng, fix: nextFix });
                onSelectCoordinates?.({
                    lat: nextFix.lat,
                    lng: nextFix.lng,
                    fix: nextFix,
                });
            }
        }
    };

    const handlePointerCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
        activePointersRef.current.delete(e.pointerId);
        if (activePointersRef.current.size < 2) {
            pinchStateRef.current.active = false;
        }
        dragStateRef.current.active = false;
    };

    const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
        if (!interactive || activeTool !== 'NONE' || !canvasRef.current) return;
        const rect = canvasRef.current.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;

        for (const hb of poiHitboxesRef.current) {
            if (Math.hypot(px - hb.x, py - hb.y) <= hb.r) {
                return;
            }
        }
        e.preventDefault();
        const delta = e.shiftKey ? -1 : 1;
        applyAnchoredZoom(viewRef.current.zoom + delta, px, py);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
        if (!interactive) return;
        const target = e.target as HTMLElement | null;
        if (
            target &&
            (target.tagName === 'INPUT' ||
                target.tagName === 'TEXTAREA' ||
                target.tagName === 'SELECT' ||
                target.isContentEditable)
        ) {
            return;
        }

        const cssW = viewportSizeRef.current.width;
        const cssH = viewportSizeRef.current.height;
        const panPx = 120;

        if (e.key === '+' || e.key === '=') {
            e.preventDefault();
            applyAnchoredZoom(viewRef.current.zoom + 0.5, cssW / 2, cssH / 2);
        } else if (e.key === '-' || e.key === '_') {
            e.preventDefault();
            applyAnchoredZoom(viewRef.current.zoom - 0.5, cssW / 2, cssH / 2);
        } else if (
            e.key === 'ArrowUp' ||
            e.key === 'ArrowDown' ||
            e.key === 'ArrowLeft' ||
            e.key === 'ArrowRight'
        ) {
            e.preventDefault();
            const dx = e.key === 'ArrowLeft' ? -panPx : e.key === 'ArrowRight' ? panPx : 0;
            const dy = e.key === 'ArrowUp' ? -panPx : e.key === 'ArrowDown' ? panPx : 0;
            const cur = viewRef.current;
            const centerWorld = latLngToWorldPx(cur.center.lat, cur.center.lng, cur.zoom);
            const nextCenter = worldPxToLatLng(centerWorld.x + dx, centerWorld.y + dy, cur.zoom);
            updateView(nextCenter, cur.zoom);
        }
    };

    const handleWheel = useCallback(
        (e: WheelEvent) => {
            if (!interactive || !canvasRef.current) return;
            e.preventDefault();
            const rect = canvasRef.current.getBoundingClientRect();
            const cssH = Math.max(1, rect.height || viewportSizeRef.current.height);
            const normDeltaY =
                e.deltaMode === 1
                    ? e.deltaY * 16
                    : e.deltaMode === 2
                      ? e.deltaY * cssH
                      : e.deltaY;
            const dz = Math.max(-0.75, Math.min(0.75, -normDeltaY * (e.ctrlKey ? 0.01 : 0.0022)));
            const px = e.clientX - rect.left;
            const py = e.clientY - rect.top;
            applyAnchoredZoom(viewRef.current.zoom + dz, px, py);
        },
        [applyAnchoredZoom, interactive]
    );

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || !interactive) return;
        canvas.addEventListener('wheel', handleWheel, { passive: false });
        return () => {
            canvas.removeEventListener('wheel', handleWheel);
        };
    }, [handleWheel, interactive]);

    const wgsText = fix ? `${fix.lat.toFixed(6)}, ${fix.lng.toFixed(6)}` : '';
    const utmText = fix ? fix.utm.formatted : '';
    const bannerLeftPx = bannerOffsetLeftPx ?? 12;

    return (
        <div
            ref={containerRef}
            onKeyDown={handleKeyDown}
            tabIndex={interactive ? 0 : undefined}
            className={`w-full ${
                embedBare
                    ? 'border-0'
                    : 'border border-[#E2E8F0] dark:border-[#12151C]'
            } bg-[#FFFFFF] dark:bg-[#000000] rounded-none shadow-none select-none font-sans outline-none ${className}`}
        >
            {/* Cabecera Técnica de Visor Geoespacial (omitida en embedBare para evitar duplicación) */}
            {!embedBare && (
                <div className="px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] flex items-center justify-between gap-fib-8">
                    <div className="flex items-center gap-fib-8 min-w-0">
                        <span className="text-[13px] font-mono font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {fix
                                ? `HUSO ${String(fix.utm.zone).padStart(2, '0')}${fix.utm.band}`
                                : t('core_geo.header_title', 'VISOR CARTOGRÁFICO')}
                        </span>
                    </div>

                    {/* Controles Planos de Icono Exclusivo (Material Symbols Outlined, min 48x48) */}
                    <div className="flex items-center shrink-0">
                        <button
                            type="button"
                            onClick={handleZoomIn}
                            title={t('core_geo.zoom_in', 'Acercar mapa')}
                            aria-label={t('core_geo.zoom_in', 'Acercar mapa')}
                            className={ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px]">add</span>
                        </button>
                        <button
                            type="button"
                            onClick={handleZoomOut}
                            title={t('core_geo.zoom_out', 'Alejar mapa')}
                            aria-label={t('core_geo.zoom_out', 'Alejar mapa')}
                            className={ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px]">remove</span>
                        </button>
                        {onCaptureCurrent && (
                            <button
                                type="button"
                                onClick={onCaptureCurrent}
                                title={t('core_geo.capture_gnss', 'Capturar posición actual')}
                                aria-label={t('core_geo.capture_gnss', 'Capturar posición actual')}
                                className={ICON_BTN_CLASS}
                            >
                                <span className="material-symbols-outlined text-[22px] text-[#00AEEF]">
                                    my_location
                                </span>
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={handleRecenter}
                            title={t('core_geo.recenter', 'Centrar mapa')}
                            aria-label={t('core_geo.recenter', 'Centrar mapa')}
                            className={ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px]">
                                filter_center_focus
                            </span>
                        </button>
                    </div>
                </div>
            )}

            {/* Lienzo Cartográfico Soberano */}
            <div className="relative w-full overflow-hidden bg-[#F8FAFC] dark:bg-[#07090D]">
                <canvas
                    ref={canvasRef}
                    tabIndex={interactive ? 0 : undefined}
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={handlePointerCancel}
                    onDoubleClick={handleDoubleClick}
                    style={{ width: '100%', height: `${heightPx}px`, display: 'block' }}
                    className={
                        interactive
                            ? 'cursor-crosshair touch-none outline-none'
                            : 'cursor-default outline-none'
                    }
                    aria-label={t('core_geo.canvas_aria', 'Mapa satelital de ubicación')}
                />

                {/* Controles flotantes planos Icon-First (48x48) en modo embedBare */}
                {embedBare && (
                    <div className="absolute bottom-2 right-2 z-10 flex items-center bg-[#FFFFFF]/85 dark:bg-[#000000]/85 border-0 rounded-none shadow-none">
                        <button
                            type="button"
                            onClick={handleZoomIn}
                            title={t('core_geo.zoom_in', 'Acercar mapa')}
                            aria-label={t('core_geo.zoom_in', 'Acercar mapa')}
                            className={ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px]">add</span>
                        </button>
                        <button
                            type="button"
                            onClick={handleZoomOut}
                            title={t('core_geo.zoom_out', 'Alejar mapa')}
                            aria-label={t('core_geo.zoom_out', 'Alejar mapa')}
                            className={ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px]">remove</span>
                        </button>
                        {onCaptureCurrent && (
                            <button
                                type="button"
                                onClick={onCaptureCurrent}
                                title={t('core_geo.capture_gnss', 'Capturar posición actual')}
                                aria-label={t('core_geo.capture_gnss', 'Capturar posición actual')}
                                className={ICON_BTN_CLASS}
                            >
                                <span className="material-symbols-outlined text-[22px] text-[#00AEEF]">
                                    my_location
                                </span>
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={handleRecenter}
                            title={t('core_geo.recenter', 'Centrar mapa')}
                            aria-label={t('core_geo.recenter', 'Centrar mapa')}
                            className={ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px]">
                                filter_center_focus
                            </span>
                        </button>
                    </div>
                )}

                {tilesUnavailable && (
                    <div
                        className="absolute top-3 z-10 pointer-events-none max-w-[85%]"
                        style={{ left: `${bannerLeftPx}px` }}
                    >
                        <span className="inline-block px-fib-13 py-fib-8 bg-[#FFFFFF]/95 dark:bg-[#000000]/95 border-l-[3px] border-l-[#C68346] text-[13px] font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
                            {t(
                                'core_geo.maptiles_unavailable',
                                'IMAGEN SATELITAL NO DISPONIBLE · GRILLA UTM ACTIVA'
                            )}
                        </span>
                    </div>
                )}

                {!fix && !embedBare && (
                    <div className="absolute inset-0 pointer-events-none flex items-center justify-center p-fib-21">
                        <span className="px-fib-13 py-fib-8 bg-[#FFFFFF]/95 dark:bg-[#000000]/95 border border-[#E2E8F0] dark:border-[#12151C] text-[14px] font-mono text-[#475569] dark:text-[#8A93A6] rounded-none shadow-none">
                            {undeclaredText}
                        </span>
                    </div>
                )}
            </div>

            {/* Telemetría Coordenadas WGS84 / UTM con Copia Determinista (omitida en embedBare) */}
            {!embedBare && (
                <div className="px-fib-13 py-fib-13 border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] grid grid-cols-1 md:grid-cols-2 gap-fib-13">
                    <div className="flex items-center justify-between gap-fib-8">
                        <span className="text-[13px] font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                            LAT / LON
                        </span>
                        {fix ? (
                            <div className="inline-flex items-center gap-fib-8">
                                <span className="text-[15px] font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                    {wgsText}
                                </span>
                                <CopyButton value={wgsText} title={t('core_geo.copy_wgs84')} />
                            </div>
                        ) : (
                            <span className="text-[15px] font-mono text-[#475569] dark:text-[#8A93A6]">
                                {undeclaredText}
                            </span>
                        )}
                    </div>

                    <div className="flex items-center justify-between gap-fib-8">
                        <span className="text-[13px] font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6]">
                            UTM {fix ? `(HUSO ${fix.utm.zone}${fix.utm.hemisphere})` : ''}
                        </span>
                        {fix ? (
                            <div className="inline-flex items-center gap-fib-8">
                                <span className="text-[15px] font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                    {utmText}
                                </span>
                                <CopyButton value={utmText} title={t('core_geo.copy_utm')} />
                            </div>
                        ) : (
                            <span className="text-[15px] font-mono text-[#475569] dark:text-[#8A93A6]">
                                {undeclaredText}
                            </span>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};

export default SovereignGeoMap;
