import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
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
    latLngToWorldPx,
    worldPxToLatLng,
    type DecodedTileAsset,
} from '../../core/geo/geoTileClient';
import {
    decodeGooglePolyline,
    extractGeoJsonPrimitives,
} from '../../core/geo/google3DTilesLoader';

/**
 * MINREPORT — VISOR INTERACTIVO 2.5D ZERO-WEBGL (Canvas 2D)
 * Se activa cuando el dispositivo/navegador no dispone de contexto WebGL2 (`WEBGL2_DISABLED`).
 * - Cero dependencias externas, renderizado 100% bajo demanda (0% CPU en reposo).
 * - Proyección por franjas horizontales (80 `drawImage`) sobre lienzo offscreen rotado por yaw.
 * - Superposición pinhole 1:1 de baliza `#C68346`, `.kmz`, ruta `#00AEEF`, entidades GIS,
 *   borradores de herramienta y hitboxes de POIs.
 * - Reutiliza `geoTileClient.ts` y la caché offline `pmtilesOfflineStore.ts` (`google-hybrid`).
 */

const TILE_SCOPE = 'google-hybrid';
const MIN_ZOOM = 10;
const MAX_ZOOM = 21;
const DEFAULT_ZOOM = 15;
const DEFAULT_YAW_DEG = 0;
const DEFAULT_PITCH_DEG = 42;
const MAX_PITCH_DEG = 58;
const MAX_PARENT_FALLBACK_LEVELS = 6;
const TILE_CACHE_MAX_ENTRIES = 256;
const STRIP_COUNT = 80;
const TILE_MAX_ATTEMPTS = 2;
const TILE_RETRY_BACKOFF_MS = 2000;

const ICON_BTN_CLASS =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

export interface SiteSovereign25DStageProps {
    originLat: number;
    originLng: number;
    heightPx?: number;
    kmzGeoJson?: any | null;
    activeRoutePolyline?: string | null;
    pois?: any[];
    gisFeatures?: Array<{
        id: string;
        kind: 'WAYPOINT' | 'FREE_TRACK' | 'ROAD_ROUTE' | 'POLYGON' | 'BLAST_RADIUS';
        name: string;
        category?: string;
        radiusM?: number;
        vertices: Array<{ lat: number; lng: number; altM?: number }>;
        encodedPolyline?: string | null;
        gradeAlert?: boolean;
        slopeAlert?: boolean;
    }>;
    draftVertices?: Array<{ lat: number; lng: number; altM?: number }>;
    draftBlastRadiusM?: number;
    activeTool?:
        | 'NONE'
        | 'MEASURE'
        | 'AREA'
        | 'BLAST_RADIUS'
        | 'FREE_TRACK'
        | 'ROAD_ROUTE'
        | 'WAYPOINT';
    onMapClick?: (pt: { lat: number; lng: number }) => void;
    onSelectPoi?: (poi: any) => void;
    onFallbackTo2D?: () => void;
    onRetry3D?: () => void;
    diagCode?: string | null;
    bannerOffsetLeftPx?: number;
}

interface CameraState {
    centerLat: number;
    centerLng: number;
    zoom: number;
    yawDeg: number;
    pitchDeg: number;
}

interface FailedEntry {
    attempts: number;
    nextRetryAtMs: number;
    permanentMissing?: boolean;
}

function normalizeYaw(deg: number): number {
    return ((deg % 360) + 360) % 360;
}

export const SiteSovereign25DStage: React.FC<SiteSovereign25DStageProps> = ({
    originLat,
    originLng,
    heightPx = 440,
    kmzGeoJson = null,
    activeRoutePolyline = null,
    pois,
    gisFeatures,
    draftVertices,
    draftBlastRadiusM,
    activeTool = 'NONE',
    onMapClick,
    onSelectPoi,
    onFallbackTo2D,
    onRetry3D,
    diagCode = null,
    bannerOffsetLeftPx,
}) => {
    const { t } = useTranslation();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const offscreenRef = useRef<HTMLCanvasElement | null>(null);
    const rafRef = useRef<number | null>(null);
    const abortMapRef = useRef<Map<number, AbortController>>(new Map());
    const tileCacheRef = useRef<Map<string, DecodedTileAsset>>(new Map());
    const pendingRef = useRef<Map<string, AbortSignal>>(new Map());
    const failedRef = useRef<Map<string, FailedEntry>>(new Map());
    const poiHitboxesRef = useRef<Array<{ poi: any; x: number; y: number; r: number }>>([]);
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const safeOrigin = clampMercatorLatLng(originLat, originLng);
    const [camera, setCamera] = useState<CameraState>({
        centerLat: safeOrigin.lat,
        centerLng: safeOrigin.lng,
        zoom: DEFAULT_ZOOM,
        yawDeg: DEFAULT_YAW_DEG,
        pitchDeg: DEFAULT_PITCH_DEG,
    });
    const cameraRef = useRef<CameraState>(camera);

    const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
        width: 640,
        height: heightPx,
    });
    const [isDarkTheme, setIsDarkTheme] = useState<boolean>(() =>
        typeof document !== 'undefined'
            ? document.documentElement.classList.contains('dark')
            : false
    );
    const [tileTick, setTileTick] = useState(0);

    const dragRef = useRef<{
        active: boolean;
        mode: 'PAN' | 'ORBIT';
        lastX: number;
        lastY: number;
        movedPx: number;
    }>({
        active: false,
        mode: 'PAN',
        lastX: 0,
        lastY: 0,
        movedPx: 0,
    });

    const updateCamera = useCallback((updater: (prev: CameraState) => CameraState) => {
        const next = updater(cameraRef.current);
        const clampedCenter = clampMercatorLatLng(next.centerLat, next.centerLng);
        const normalized: CameraState = {
            centerLat: clampedCenter.lat,
            centerLng: clampedCenter.lng,
            zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next.zoom)),
            yawDeg: normalizeYaw(next.yawDeg),
            pitchDeg: Math.max(0, Math.min(MAX_PITCH_DEG, next.pitchDeg)),
        };
        cameraRef.current = normalized;
        setCamera(normalized);
    }, []);

    // Sincronizar centro cuando cambian coordenadas de origen
    useEffect(() => {
        const clamped = clampMercatorLatLng(originLat, originLng);
        updateCamera((prev) => ({
            ...prev,
            centerLat: clamped.lat,
            centerLng: clamped.lng,
        }));
    }, [originLat, originLng, updateCamera]);

    // Tema claro/oscuro reactivo
    useEffect(() => {
        if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
        const root = document.documentElement;
        const sync = () => setIsDarkTheme(root.classList.contains('dark'));
        sync();
        const mo = new MutationObserver(sync);
        mo.observe(root, { attributes: true, attributeFilter: ['class'] });
        return () => mo.disconnect();
    }, []);

    // Dimensiones del contenedor
    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        const syncSize = () => {
            const rect = el.getBoundingClientRect();
            setViewportSize({
                width: Math.max(240, Math.round(rect.width)),
                height: heightPx,
            });
        };
        syncSize();
        if (typeof ResizeObserver !== 'undefined') {
            const ro = new ResizeObserver(syncSize);
            ro.observe(el);
            return () => ro.disconnect();
        }
        window.addEventListener('resize', syncSize);
        return () => window.removeEventListener('resize', syncSize);
    }, [heightPx]);

    // Limpieza estricta al desmontar
    useEffect(() => {
        const canvasEl = canvasRef.current;
        const offEl = offscreenRef.current;
        return () => {
            if (rafRef.current !== null) {
                cancelAnimationFrame(rafRef.current);
                rafRef.current = null;
            }
            if (retryTimerRef.current !== null) {
                clearTimeout(retryTimerRef.current);
                retryTimerRef.current = null;
            }
            abortMapRef.current.forEach((ctrl) => ctrl.abort());
            abortMapRef.current.clear();
            tileCacheRef.current.forEach((asset) => closeDecodedTileAsset(asset));
            tileCacheRef.current.clear();
            pendingRef.current.clear();
            if (canvasEl) {
                canvasEl.width = 0;
                canvasEl.height = 0;
            }
            if (offEl) {
                offEl.width = 0;
                offEl.height = 0;
            }
        };
    }, []);

    const getCachedTileLRU = useCallback((key: string): DecodedTileAsset | undefined => {
        const map = tileCacheRef.current;
        const asset = map.get(key);
        if (!asset) return undefined;
        map.delete(key);
        map.set(key, asset);
        return asset;
    }, []);

    const putCachedTileLRU = useCallback((key: string, asset: DecodedTileAsset) => {
        const map = tileCacheRef.current;
        if (map.has(key)) {
            const prev = map.get(key);
            if (prev && prev !== asset) closeDecodedTileAsset(prev);
            map.delete(key);
        }
        while (map.size >= TILE_CACHE_MAX_ENTRIES) {
            const firstKey = map.keys().next().value;
            if (!firstKey) break;
            closeDecodedTileAsset(map.get(firstKey));
            map.delete(firstKey);
        }
        map.set(key, asset);
    }, []);

    const getZoomSignal = useCallback((z: number): AbortSignal => {
        let ctrl = abortMapRef.current.get(z);
        if (!ctrl || ctrl.signal.aborted) {
            ctrl = new AbortController();
            abortMapRef.current.set(z, ctrl);
        }
        return ctrl.signal;
    }, []);

    const fetchZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.floor(camera.zoom)));

    useEffect(() => {
        abortMapRef.current.forEach((ctrl, zLevel) => {
            if (Math.abs(zLevel - fetchZoom) > 1) {
                ctrl.abort();
                abortMapRef.current.delete(zLevel);
            }
        });
    }, [fetchZoom]);

    const ensureTileLoaded = useCallback(
        async (z: number, tx: number, ty: number, signal: AbortSignal) => {
            if (signal.aborted) return;
            const key = `${TILE_SCOPE}:${z}:${tx}:${ty}`;
            if (tileCacheRef.current.has(key)) {
                getCachedTileLRU(key);
                return;
            }
            const existing = pendingRef.current.get(key);
            if (existing && !existing.aborted) return;

            const fail = failedRef.current.get(key);
            if (
                fail &&
                (fail.permanentMissing ||
                    fail.attempts >= TILE_MAX_ATTEMPTS ||
                    Date.now() < fail.nextRetryAtMs)
            ) {
                return;
            }

            pendingRef.current.set(key, signal);
            try {
                let bytes = await getOfflineTile(TILE_SCOPE, z, tx, ty);
                let contentType: string | undefined;

                if (
                    !bytes &&
                    !signal.aborted &&
                    (typeof navigator === 'undefined' || navigator.onLine)
                ) {
                    try {
                        const res = await coreAuthFetch(
                            buildTileEndpoint(TILE_SCOPE, z, tx, ty, isDarkTheme ? 'dark' : 'light'),
                            { signal }
                        );
                        if (res.status === 404) {
                            throw new TileNotFoundError();
                        }
                        if (res.ok) {
                            contentType = res.headers?.get?.('content-type') || undefined;
                            bytes = new Uint8Array(await res.arrayBuffer());
                            await putOfflineTile(TILE_SCOPE, z, tx, ty, bytes).catch(() => {});
                        } else if (!signal.aborted) {
                            const prev = failedRef.current.get(key);
                            const attempts = (prev?.attempts ?? 0) + 1;
                            failedRef.current.set(key, {
                                attempts,
                                nextRetryAtMs:
                                    attempts < TILE_MAX_ATTEMPTS
                                        ? Date.now() + TILE_RETRY_BACKOFF_MS
                                        : Infinity,
                            });
                            if (attempts < TILE_MAX_ATTEMPTS && retryTimerRef.current === null) {
                                retryTimerRef.current = setTimeout(() => {
                                    retryTimerRef.current = null;
                                    setTileTick((tick) => tick + 1);
                                }, TILE_RETRY_BACKOFF_MS + 60);
                            }
                        }
                    } catch (err) {
                        if (!signal.aborted) {
                            if (err instanceof TileNotFoundError) {
                                failedRef.current.set(key, {
                                    attempts: TILE_MAX_ATTEMPTS,
                                    nextRetryAtMs: Infinity,
                                    permanentMissing: true,
                                });
                            } else {
                                const prev = failedRef.current.get(key);
                                const attempts = (prev?.attempts ?? 0) + 1;
                                failedRef.current.set(key, {
                                    attempts,
                                    nextRetryAtMs:
                                        attempts < TILE_MAX_ATTEMPTS
                                            ? Date.now() + TILE_RETRY_BACKOFF_MS
                                            : Infinity,
                                });
                                if (attempts < TILE_MAX_ATTEMPTS && retryTimerRef.current === null) {
                                    retryTimerRef.current = setTimeout(() => {
                                        retryTimerRef.current = null;
                                        setTileTick((tick) => tick + 1);
                                    }, TILE_RETRY_BACKOFF_MS + 60);
                                }
                            }
                        }
                    }
                }

                if (bytes && !signal.aborted) {
                    const decoded = await decodeTileBytes(bytes, contentType);
                    if (decoded && !signal.aborted) {
                        failedRef.current.delete(key);
                        putCachedTileLRU(key, decoded);
                        setTileTick((tick) => tick + 1);
                    }
                }
            } finally {
                if (pendingRef.current.get(key) === signal) {
                    pendingRef.current.delete(key);
                }
            }
        },
        [getCachedTileLRU, isDarkTheme, putCachedTileLRU]
    );

    const getProjectionParams = useCallback(
        (cam: CameraState, cssW: number, cssH: number) => {
            const tilt = (cam.pitchDeg * Math.PI) / 180;
            const sinT = Math.sin(tilt);
            const cosT = Math.cos(tilt);
            const focal = Math.max(cssH * 1.45, 520);
            const pivotY = cssH * (0.5 + 0.08 * sinT);
            const yawRad = (cam.yawDeg * Math.PI) / 180;
            const cosYaw = Math.cos(yawRad);
            const sinYaw = Math.sin(yawRad);
            const centerWorld = latLngToWorldPx(cam.centerLat, cam.centerLng, cam.zoom);

            const project = (
                lat: number,
                lng: number,
                upPx = 0
            ): { x: number; y: number; scale: number; visible: boolean } => {
                const w = latLngToWorldPx(lat, lng, cam.zoom);
                const dx = w.x - centerWorld.x;
                const dy = w.y - centerWorld.y;
                const gx = dx * cosYaw + dy * sinYaw;
                const gy = -dx * sinYaw + dy * cosYaw;
                const depth = focal - gy * sinT;
                if (depth <= 24) {
                    return { x: 0, y: 0, scale: 0, visible: false };
                }
                const scale = focal / depth;
                return {
                    x: cssW * 0.5 + gx * scale,
                    y: pivotY + gy * cosT * scale - upPx * scale,
                    scale,
                    visible: true,
                };
            };

            const screenYToGroundY = (sy: number): number | null => {
                const v = sy - pivotY;
                const denom = cosT * focal + v * sinT;
                if (denom <= 1) return null;
                return (v * focal) / denom;
            };

            const unproject = (sx: number, sy: number): { lat: number; lng: number } | null => {
                const gy = screenYToGroundY(sy);
                if (gy === null) return null;
                const depth = focal - gy * sinT;
                if (depth <= 24) return null;
                const gx = ((sx - cssW * 0.5) * depth) / focal;
                const dx = gx * cosYaw - gy * sinYaw;
                const dy = gx * sinYaw + gy * cosYaw;
                return worldPxToLatLng(centerWorld.x + dx, centerWorld.y + dy, cam.zoom);
            };

            return {
                tilt,
                sinT,
                cosT,
                focal,
                pivotY,
                yawRad,
                centerWorld,
                project,
                screenYToGroundY,
                unproject,
            };
        },
        []
    );

    // Render bajo demanda (0% CPU en reposo)
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);

        rafRef.current = requestAnimationFrame(() => {
            const cssW = viewportSize.width;
            const cssH = viewportSize.height;
            const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;

            canvas.width = Math.round(cssW * dpr);
            canvas.height = Math.round(cssH * dpr);
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

            const bg = isDarkTheme ? '#07090D' : '#F8FAFC';
            const gridStroke = isDarkTheme ? '#12151C' : '#E2E8F0';
            const primaryText = isDarkTheme ? '#F3F4F6' : '#0F172A';
            const proj = getProjectionParams(camera, cssW, cssH);

            // 1. Fondo + gradiente sutil de horizonte
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, cssW, cssH);
            if (camera.pitchDeg > 4) {
                const skyGrad = ctx.createLinearGradient(0, 0, 0, cssH * 0.55);
                if (isDarkTheme) {
                    skyGrad.addColorStop(0, '#000000');
                    skyGrad.addColorStop(1, '#07090D');
                } else {
                    skyGrad.addColorStop(0, '#E2E8F0');
                    skyGrad.addColorStop(1, '#F8FAFC');
                }
                ctx.fillStyle = skyGrad;
                ctx.fillRect(0, 0, cssW, cssH * 0.55);
            }

            // 2. Canvas offscreen rotado por yawDeg
            const offSize = Math.min(
                2048,
                Math.max(512, Math.ceil(Math.hypot(cssW, cssH) * 1.45))
            );
            const offHalf = offSize * 0.5;
            if (!offscreenRef.current && typeof document !== 'undefined') {
                offscreenRef.current = document.createElement('canvas');
            }
            const offCanvas = offscreenRef.current;
            const offCtx = offCanvas ? offCanvas.getContext('2d') : null;

            if (offCanvas && offCtx) {
                if (offCanvas.width !== offSize || offCanvas.height !== offSize) {
                    offCanvas.width = offSize;
                    offCanvas.height = offSize;
                }
                offCtx.setTransform(1, 0, 0, 1, 0, 0);
                offCtx.fillStyle = bg;
                offCtx.fillRect(0, 0, offSize, offSize);

                offCtx.save();
                offCtx.translate(offHalf, offHalf);
                offCtx.rotate(-proj.yawRad);

                const tz = fetchZoom;
                const signal = getZoomSignal(tz);
                const tileSpanPx = TILE_SIZE * Math.pow(2, camera.zoom - tz);
                const maxTileIdx = Math.pow(2, tz);
                const radiusWorldPx = offHalf * Math.SQRT2;
                const minTx = Math.floor((proj.centerWorld.x - radiusWorldPx) / tileSpanPx);
                const maxTx = Math.floor((proj.centerWorld.x + radiusWorldPx) / tileSpanPx);
                const minTy = Math.max(
                    0,
                    Math.floor((proj.centerWorld.y - radiusWorldPx) / tileSpanPx)
                );
                const maxTy = Math.min(
                    maxTileIdx - 1,
                    Math.floor((proj.centerWorld.y + radiusWorldPx) / tileSpanPx)
                );
                const nowMs = Date.now();
                let drewAnyTile = false;

                offCtx.imageSmoothingEnabled = true;
                offCtx.imageSmoothingQuality = 'high';

                for (let tx = minTx; tx <= maxTx; tx++) {
                    const wrappedTx = ((tx % maxTileIdx) + maxTileIdx) % maxTileIdx;
                    const x0 = Math.floor(tx * tileSpanPx - proj.centerWorld.x);
                    const drawW = Math.ceil((tx + 1) * tileSpanPx - proj.centerWorld.x) - x0;

                    for (let ty = minTy; ty <= maxTy; ty++) {
                        const y0 = Math.floor(ty * tileSpanPx - proj.centerWorld.y);
                        const drawH = Math.ceil((ty + 1) * tileSpanPx - proj.centerWorld.y) - y0;
                        const key = `${TILE_SCOPE}:${tz}:${wrappedTx}:${ty}`;
                        const asset = getCachedTileLRU(key);

                        if (asset) {
                            offCtx.drawImage(asset, x0, y0, drawW, drawH);
                            drewAnyTile = true;
                            continue;
                        }

                        // Fallback padre hasta 6 niveles
                        for (let k = 1; k <= MAX_PARENT_FALLBACK_LEVELS; k++) {
                            const pz = tz - k;
                            if (pz < MIN_ZOOM) break;
                            const factor = Math.pow(2, k);
                            const ptx = Math.floor(wrappedTx / factor);
                            const pty = Math.floor(ty / factor);
                            const pAsset = getCachedTileLRU(`${TILE_SCOPE}:${pz}:${ptx}:${pty}`);
                            if (pAsset) {
                                const sz = getDecodedTileSize(pAsset);
                                const subW = sz.width / factor;
                                const subH = sz.height / factor;
                                const sx = (wrappedTx % factor) * subW;
                                const sy = (ty % factor) * subH;
                                offCtx.drawImage(pAsset, sx, sy, subW, subH, x0, y0, drawW, drawH);
                                drewAnyTile = true;
                                break;
                            }
                        }

                        if (!signal.aborted) {
                            const fail = failedRef.current.get(key);
                            const blocked =
                                fail !== undefined &&
                                (fail.permanentMissing ||
                                    fail.attempts >= TILE_MAX_ATTEMPTS ||
                                    nowMs < fail.nextRetryAtMs);
                            if (!blocked) {
                                void ensureTileLoaded(tz, wrappedTx, ty, signal);
                            }
                        }
                    }
                }

                // Retícula técnica sutil en offscreen cuando aún no llegan teselas
                if (!drewAnyTile) {
                    offCtx.strokeStyle = gridStroke;
                    offCtx.lineWidth = 1;
                    const step = 64;
                    for (let p = -offHalf; p <= offHalf; p += step) {
                        offCtx.beginPath();
                        offCtx.moveTo(p, -offHalf);
                        offCtx.lineTo(p, offHalf);
                        offCtx.moveTo(-offHalf, p);
                        offCtx.lineTo(offHalf, p);
                        offCtx.stroke();
                    }
                }
                offCtx.restore();

                // 3. Proyección 2.5D por franjas horizontales (80 drawImage) o plana 2D si pitch == 0
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';

                if (camera.pitchDeg < 0.5) {
                    ctx.drawImage(
                        offCanvas,
                        offHalf - cssW * 0.5,
                        offHalf - cssH * 0.5,
                        cssW,
                        cssH,
                        0,
                        0,
                        cssW,
                        cssH
                    );
                } else {
                    const horizonY = proj.pivotY - (proj.focal * proj.cosT) / Math.max(0.01, proj.sinT);
                    const startY = Math.max(0, horizonY + 8);
                    const stripSpan = Math.max(1, cssH - startY);

                    for (let i = 0; i < STRIP_COUNT; i++) {
                        const sy0 = startY + (i / STRIP_COUNT) * stripSpan;
                        const sy1 = startY + ((i + 1) / STRIP_COUNT) * stripSpan;
                        const gy0 = proj.screenYToGroundY(sy0);
                        const gy1 = proj.screenYToGroundY(sy1);
                        if (gy0 === null || gy1 === null) continue;

                        const gyMid = (gy0 + gy1) * 0.5;
                        const depthMid = proj.focal - gyMid * proj.sinT;
                        if (depthMid <= 24) continue;
                        const scaleMid = proj.focal / depthMid;
                        const srcW = cssW / scaleMid;
                        const srcX = offHalf - srcW * 0.5;
                        const srcY = offHalf + gy0;
                        const srcH = Math.max(0.5, gy1 - gy0);

                        ctx.drawImage(
                            offCanvas,
                            srcX,
                            srcY,
                            srcW,
                            srcH,
                            0,
                            sy0,
                            cssW,
                            sy1 - sy0 + 0.6
                        );
                    }
                }
            }

            // 4. Overlays proyectados 1:1 en perspectiva pinhole
            const metersPerPx =
                (156543.03392 * Math.cos((camera.centerLat * Math.PI) / 180)) /
                Math.pow(2, camera.zoom);

            // 4a. Polígono .kmz (Cobre #C68346)
            if (kmzGeoJson) {
                const prims = extractGeoJsonPrimitives(kmzGeoJson);
                ctx.save();
                for (const ring of prims.polygons) {
                    if (ring.length < 3) continue;
                    ctx.beginPath();
                    let started = false;
                    for (const pt of ring) {
                        const s = proj.project(pt.lat, pt.lng);
                        if (!s.visible) continue;
                        if (!started) {
                            ctx.moveTo(s.x, s.y);
                            started = true;
                        } else {
                            ctx.lineTo(s.x, s.y);
                        }
                    }
                    if (!started) continue;
                    ctx.closePath();
                    ctx.fillStyle = 'rgba(198, 131, 70, 0.16)';
                    ctx.strokeStyle = '#C68346';
                    ctx.lineWidth = 2;
                    ctx.fill();
                    ctx.stroke();
                }
                for (const line of prims.lines) {
                    if (line.length < 2) continue;
                    ctx.beginPath();
                    let started = false;
                    for (const pt of line) {
                        const s = proj.project(pt.lat, pt.lng);
                        if (!s.visible) continue;
                        if (!started) {
                            ctx.moveTo(s.x, s.y);
                            started = true;
                        } else {
                            ctx.lineTo(s.x, s.y);
                        }
                    }
                    if (started) {
                        ctx.strokeStyle = '#C68346';
                        ctx.lineWidth = 2;
                        ctx.stroke();
                    }
                }
                ctx.restore();
            }

            // 4b. Ruta vial activa (Cian #00AEEF)
            if (activeRoutePolyline) {
                const routePts = decodeGooglePolyline(activeRoutePolyline);
                if (routePts.length >= 2) {
                    ctx.save();
                    ctx.beginPath();
                    let started = false;
                    for (const pt of routePts) {
                        const s = proj.project(pt.lat, pt.lng);
                        if (!s.visible) continue;
                        if (!started) {
                            ctx.moveTo(s.x, s.y);
                            started = true;
                        } else {
                            ctx.lineTo(s.x, s.y);
                        }
                    }
                    if (started) {
                        ctx.strokeStyle = '#00AEEF';
                        ctx.lineWidth = 2.5;
                        ctx.stroke();
                    }
                    ctx.restore();
                }
            }

            // 4c. Entidades GIS
            if (Array.isArray(gisFeatures) && gisFeatures.length > 0) {
                ctx.save();
                for (const feat of gisFeatures) {
                    const color =
                        feat.kind === 'BLAST_RADIUS' || feat.gradeAlert || feat.slopeAlert
                            ? '#C68346'
                            : '#00AEEF';
                    if (feat.kind === 'WAYPOINT') {
                        const v = feat.vertices[0];
                        if (!v) continue;
                        const s = proj.project(v.lat, v.lng);
                        if (!s.visible) continue;
                        ctx.fillStyle = isDarkTheme ? '#000000' : '#FFFFFF';
                        ctx.fillRect(Math.round(s.x - 5), Math.round(s.y - 5), 10, 10);
                        ctx.strokeStyle = color;
                        ctx.lineWidth = 1.5;
                        ctx.strokeRect(Math.round(s.x - 5) + 0.5, Math.round(s.y - 5) + 0.5, 9, 9);
                    } else if (feat.kind === 'FREE_TRACK' || feat.kind === 'ROAD_ROUTE') {
                        const pts = feat.encodedPolyline
                            ? decodeGooglePolyline(feat.encodedPolyline)
                            : feat.vertices;
                        if (pts.length < 2) continue;
                        ctx.beginPath();
                        let started = false;
                        for (const pt of pts) {
                            const s = proj.project(pt.lat, pt.lng);
                            if (!s.visible) continue;
                            if (!started) {
                                ctx.moveTo(s.x, s.y);
                                started = true;
                            } else {
                                ctx.lineTo(s.x, s.y);
                            }
                        }
                        if (started) {
                            ctx.strokeStyle = color;
                            ctx.lineWidth = 2.5;
                            ctx.setLineDash(feat.kind === 'FREE_TRACK' ? [6, 3] : []);
                            ctx.stroke();
                            ctx.setLineDash([]);
                        }
                    } else if (feat.kind === 'POLYGON') {
                        if (feat.vertices.length < 3) continue;
                        ctx.beginPath();
                        let started = false;
                        for (const pt of feat.vertices) {
                            const s = proj.project(pt.lat, pt.lng);
                            if (!s.visible) continue;
                            if (!started) {
                                ctx.moveTo(s.x, s.y);
                                started = true;
                            } else {
                                ctx.lineTo(s.x, s.y);
                            }
                        }
                        if (started) {
                            ctx.closePath();
                            ctx.fillStyle =
                                color === '#C68346'
                                    ? 'rgba(198, 131, 70, 0.16)'
                                    : 'rgba(0, 174, 239, 0.14)';
                            ctx.fill();
                            ctx.strokeStyle = color;
                            ctx.lineWidth = 2;
                            ctx.stroke();
                        }
                    } else if (feat.kind === 'BLAST_RADIUS') {
                        const center = feat.vertices[0];
                        if (!center || !feat.radiusM || feat.radiusM <= 0) continue;
                        const s = proj.project(center.lat, center.lng);
                        if (!s.visible) continue;
                        const rWorldPx = feat.radiusM / metersPerPx;
                        const rScreen = Math.max(6, rWorldPx * s.scale);
                        ctx.fillStyle = 'rgba(198, 131, 70, 0.14)';
                        ctx.strokeStyle = '#C68346';
                        ctx.lineWidth = 1.75;
                        ctx.setLineDash([6, 4]);
                        ctx.beginPath();
                        ctx.ellipse(
                            s.x,
                            s.y,
                            rScreen,
                            Math.max(4, rScreen * proj.cosT),
                            0,
                            0,
                            Math.PI * 2
                        );
                        ctx.fill();
                        ctx.stroke();
                        ctx.setLineDash([]);
                    }
                }
                ctx.restore();
            }

            // 4d. Borrador activo
            if (Array.isArray(draftVertices) && draftVertices.length > 0) {
                ctx.save();
                const isCopper =
                    activeTool === 'AREA' ||
                    activeTool === 'BLAST_RADIUS' ||
                    activeTool === 'MEASURE';
                const draftColor = isCopper ? '#C68346' : '#00AEEF';

                if (
                    activeTool === 'BLAST_RADIUS' &&
                    typeof draftBlastRadiusM === 'number' &&
                    draftBlastRadiusM > 0
                ) {
                    const sc = proj.project(draftVertices[0].lat, draftVertices[0].lng);
                    if (sc.visible) {
                        const rScreen = Math.max(6, (draftBlastRadiusM / metersPerPx) * sc.scale);
                        ctx.fillStyle = 'rgba(198, 131, 70, 0.14)';
                        ctx.strokeStyle = '#C68346';
                        ctx.lineWidth = 2;
                        ctx.setLineDash([6, 4]);
                        ctx.beginPath();
                        ctx.ellipse(
                            sc.x,
                            sc.y,
                            rScreen,
                            Math.max(4, rScreen * proj.cosT),
                            0,
                            0,
                            Math.PI * 2
                        );
                        ctx.fill();
                        ctx.stroke();
                        ctx.setLineDash([]);
                    }
                }

                if (draftVertices.length >= 2) {
                    ctx.beginPath();
                    let started = false;
                    for (const pt of draftVertices) {
                        const s = proj.project(pt.lat, pt.lng);
                        if (!s.visible) continue;
                        if (!started) {
                            ctx.moveTo(s.x, s.y);
                            started = true;
                        } else {
                            ctx.lineTo(s.x, s.y);
                        }
                    }
                    if (started) {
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
                }

                for (const pt of draftVertices) {
                    const s = proj.project(pt.lat, pt.lng);
                    if (!s.visible) continue;
                    ctx.fillStyle = draftColor;
                    ctx.fillRect(Math.round(s.x - 4), Math.round(s.y - 4), 8, 8);
                }
                ctx.restore();
            }

            // 4e. Hitboxes POIs
            const nextHitboxes: Array<{ poi: any; x: number; y: number; r: number }> = [];
            if (Array.isArray(pois) && pois.length > 0) {
                ctx.save();
                for (const poi of pois) {
                    const lat = Number(poi?.lat);
                    const lng = Number(poi?.lng);
                    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
                    const s = proj.project(lat, lng, 12);
                    const base = proj.project(lat, lng, 0);
                    if (!s.visible || !base.visible) continue;
                    const isEmergency =
                        poi.isAlert ||
                        poi.category === 'HEALTH_URGENCY' ||
                        poi.category === 'FIRE_RESCUE' ||
                        poi.category === 'POLICE' ||
                        poi.category === 'SERNAGEOMIN';
                    const color = isEmergency ? '#C68346' : '#00AEEF';
                    ctx.strokeStyle = color;
                    ctx.lineWidth = 1.5;
                    ctx.beginPath();
                    ctx.moveTo(base.x, base.y);
                    ctx.lineTo(s.x, s.y);
                    ctx.stroke();
                    ctx.fillStyle = color;
                    ctx.fillRect(Math.round(s.x - 4), Math.round(s.y - 4), 8, 8);
                    ctx.strokeStyle = bg;
                    ctx.lineWidth = 1;
                    ctx.strokeRect(Math.round(s.x - 4), Math.round(s.y - 4), 8, 8);
                    nextHitboxes.push({ poi, x: s.x, y: s.y, r: 16 });
                }
                ctx.restore();
            }
            poiHitboxesRef.current = nextHitboxes;

            // 4f. Baliza vertical de faena en Cobre #C68346
            const bBase = proj.project(safeOrigin.lat, safeOrigin.lng, 0);
            const bTop = proj.project(safeOrigin.lat, safeOrigin.lng, 44);
            if (bBase.visible && bTop.visible) {
                ctx.save();
                ctx.strokeStyle = '#C68346';
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.moveTo(bBase.x, bBase.y);
                ctx.lineTo(bTop.x, bTop.y);
                ctx.stroke();

                ctx.fillStyle = '#C68346';
                ctx.fillRect(Math.round(bBase.x - 4), Math.round(bBase.y - 4), 8, 8);
                ctx.fillRect(Math.round(bTop.x - 5), Math.round(bTop.y - 5), 10, 10);
                ctx.strokeStyle = bg;
                ctx.lineWidth = 1.5;
                ctx.strokeRect(Math.round(bTop.x - 5), Math.round(bTop.y - 5), 10, 10);
                ctx.restore();
            }

            // 5. Indicador de telemetría de cámara en esquina inferior izquierda
            const hudText = `Z${camera.zoom.toFixed(1)} · YAW ${Math.round(camera.yawDeg)}° · P ${Math.round(camera.pitchDeg)}°`;
            ctx.font = '700 11px "Atkinson Hyperlegible Mono", monospace';
            const tw = ctx.measureText(hudText).width;
            ctx.fillStyle = isDarkTheme ? 'rgba(0, 0, 0, 0.72)' : 'rgba(255, 255, 255, 0.85)';
            ctx.fillRect(8, cssH - 28, tw + 12, 20);
            ctx.fillStyle = primaryText;
            ctx.fillText(hudText, 14, cssH - 14);
        });
    }, [
        activeRoutePolyline,
        activeTool,
        camera,
        draftBlastRadiusM,
        draftVertices,
        ensureTileLoaded,
        fetchZoom,
        getCachedTileLRU,
        getProjectionParams,
        getZoomSignal,
        gisFeatures,
        isDarkTheme,
        kmzGeoJson,
        pois,
        safeOrigin.lat,
        safeOrigin.lng,
        tileTick,
        viewportSize,
    ]);

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const isOrbit = e.shiftKey || e.button === 2;
        dragRef.current = {
            active: true,
            mode: isOrbit ? 'ORBIT' : 'PAN',
            lastX: e.clientX,
            lastY: e.clientY,
            movedPx: 0,
        };
        e.currentTarget.setPointerCapture(e.pointerId);
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!dragRef.current.active) return;
        const dx = e.clientX - dragRef.current.lastX;
        const dy = e.clientY - dragRef.current.lastY;
        dragRef.current.lastX = e.clientX;
        dragRef.current.lastY = e.clientY;
        dragRef.current.movedPx += Math.hypot(dx, dy);

        if (dragRef.current.mode === 'ORBIT') {
            updateCamera((prev) => ({
                ...prev,
                yawDeg: prev.yawDeg + dx * 0.45,
                pitchDeg: prev.pitchDeg - dy * 0.3,
            }));
            return;
        }

        const prev = cameraRef.current;
        const yawRad = (prev.yawDeg * Math.PI) / 180;
        const cosYaw = Math.cos(yawRad);
        const sinYaw = Math.sin(yawRad);
        const pitchScale = Math.max(0.35, Math.cos((prev.pitchDeg * Math.PI) / 180));
        const gdx = -dx;
        const gdy = -dy / pitchScale;
        const worldDx = gdx * cosYaw - gdy * sinYaw;
        const worldDy = gdx * sinYaw + gdy * cosYaw;
        const cw = latLngToWorldPx(prev.centerLat, prev.centerLng, prev.zoom);
        const nextCenter = worldPxToLatLng(cw.x + worldDx, cw.y + worldDy, prev.zoom);
        updateCamera((p) => ({
            ...p,
            centerLat: nextCenter.lat,
            centerLng: nextCenter.lng,
        }));
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!dragRef.current.active) return;
        const moved = dragRef.current.movedPx;
        const mode = dragRef.current.mode;
        dragRef.current.active = false;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
        }

        if (mode === 'PAN' && moved < 6 && canvasRef.current) {
            const rect = canvasRef.current.getBoundingClientRect();
            const clickX = e.clientX - rect.left;
            const clickY = e.clientY - rect.top;

            if (activeTool !== 'NONE' && onMapClick) {
                const proj = getProjectionParams(cameraRef.current, rect.width, rect.height);
                const pt = proj.unproject(clickX, clickY);
                if (pt) onMapClick(pt);
                return;
            }

            if (onSelectPoi && poiHitboxesRef.current.length > 0) {
                let best: any = null;
                let bestDist = Infinity;
                for (const hb of poiHitboxesRef.current) {
                    const d = Math.hypot(clickX - hb.x, clickY - hb.y);
                    if (d <= hb.r && d < bestDist) {
                        bestDist = d;
                        best = hb.poi;
                    }
                }
                if (best) {
                    onSelectPoi(best);
                    return;
                }
            }

            if (onMapClick) {
                const proj = getProjectionParams(cameraRef.current, rect.width, rect.height);
                const pt = proj.unproject(clickX, clickY);
                if (pt) onMapClick(pt);
            }
        }
    };

    const handleWheel = useCallback(
        (e: WheelEvent) => {
            e.preventDefault();
            const norm = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
            const dz = Math.max(-0.75, Math.min(0.75, -norm * (e.ctrlKey ? 0.01 : 0.0022)));
            updateCamera((prev) => ({ ...prev, zoom: prev.zoom + dz }));
        },
        [updateCamera]
    );

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        canvas.addEventListener('wheel', handleWheel, { passive: false });
        return () => canvas.removeEventListener('wheel', handleWheel);
    }, [handleWheel]);

    const handleRecenter = () => {
        const clamped = clampMercatorLatLng(originLat, originLng);
        updateCamera((prev) => ({
            ...prev,
            centerLat: clamped.lat,
            centerLng: clamped.lng,
            zoom: DEFAULT_ZOOM,
            yawDeg: DEFAULT_YAW_DEG,
        }));
    };

    const handleZoomIn = () => updateCamera((prev) => ({ ...prev, zoom: prev.zoom + 1 }));
    const handleZoomOut = () => updateCamera((prev) => ({ ...prev, zoom: prev.zoom - 1 }));
    const handleTogglePitch = () =>
        updateCamera((prev) => ({
            ...prev,
            pitchDeg: prev.pitchDeg > 10 ? 0 : DEFAULT_PITCH_DEG,
        }));

    const bannerLeftPx = bannerOffsetLeftPx ?? 8;

    return (
        <div
            ref={containerRef}
            className="relative w-full overflow-hidden bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none select-none font-sans"
            style={{ height: `${heightPx}px` }}
        >
            <canvas
                ref={canvasRef}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                onContextMenu={(e) => e.preventDefault()}
                style={{ width: '100%', height: `${heightPx}px`, display: 'block' }}
                className="cursor-grab active:cursor-grabbing touch-none outline-none"
                aria-label={t('core_geo.stage_25d_aria', 'Visor interactivo 2.5D de faena')}
            />

            {/* Franja compacta de diagnóstico 2.5D */}
            <div
                className="absolute top-2 z-10 flex items-center bg-[#FFFFFF]/85 dark:bg-[#000000]/85 border-l-[3px] border-l-[#C68346] rounded-none shadow-none"
                style={{ left: `${bannerLeftPx}px` }}
            >
                <span className="px-fib-13 text-[12px] font-mono font-bold tabular-nums uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                    {`2.5D · ${diagCode || 'WEBGL2_DISABLED'}`}
                </span>
                {onRetry3D && (
                    <button
                        type="button"
                        onClick={onRetry3D}
                        title={t('core_geo.retry_3d', 'Reintentar 3D')}
                        aria-label={t('core_geo.retry_3d', 'Reintentar 3D')}
                        className={ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">refresh</span>
                    </button>
                )}
                {onFallbackTo2D && (
                    <button
                        type="button"
                        onClick={onFallbackTo2D}
                        title={t('core_geo.open_2d', 'Ver mapa 2D')}
                        aria-label={t('core_geo.open_2d', 'Ver mapa 2D')}
                        className={ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">map</span>
                    </button>
                )}
            </div>

            {/* 4 controles planos 48x48 en esquina superior derecha */}
            <div className="absolute top-2 right-2 z-10 flex flex-col items-center bg-[#FFFFFF]/85 dark:bg-[#000000]/85 rounded-none shadow-none">
                <button
                    type="button"
                    onClick={handleRecenter}
                    title={t('core_geo.recenter', 'Centrar faena')}
                    aria-label={t('core_geo.recenter', 'Centrar faena')}
                    className={ICON_BTN_CLASS}
                >
                    <span className="material-symbols-outlined text-[22px]">my_location</span>
                </button>
                <button
                    type="button"
                    onClick={handleZoomIn}
                    title={t('core_geo.zoom_in', 'Acercar')}
                    aria-label={t('core_geo.zoom_in', 'Acercar')}
                    className={ICON_BTN_CLASS}
                >
                    <span className="material-symbols-outlined text-[22px]">zoom_in</span>
                </button>
                <button
                    type="button"
                    onClick={handleZoomOut}
                    title={t('core_geo.zoom_out', 'Alejar')}
                    aria-label={t('core_geo.zoom_out', 'Alejar')}
                    className={ICON_BTN_CLASS}
                >
                    <span className="material-symbols-outlined text-[22px]">zoom_out</span>
                </button>
                <button
                    type="button"
                    onClick={handleTogglePitch}
                    title={t('core_geo.toggle_pitch', 'Alternar inclinación 2.5D')}
                    aria-label={t('core_geo.toggle_pitch', 'Alternar inclinación 2.5D')}
                    className={ICON_BTN_CLASS}
                >
                    <span className="material-symbols-outlined text-[22px]">view_in_ar</span>
                </button>
            </div>
        </div>
    );
};

export default SiteSovereign25DStage;
