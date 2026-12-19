import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { CriticalPoiItem } from '../../contracts/mining-projects.contracts';
import {
    createResilientWebGLRenderer,
    type WebGLFailureReasonCode,
} from '../../core/3d/createResilientWebGLRenderer';
import {
    Google3DTilesController,
    decodeGooglePolyline,
    disposeThreeObjectDeep,
    ecefToGeodetic,
    enuToEcef,
    extractGeoJsonPrimitives,
    geodeticToThree,
    sampleTerrainAltitudeAtPoint,
    threeToEnu,
    type Tiles3DStatusSnapshot,
} from '../../core/geo/google3DTilesLoader';
import { M3LinearProgress } from '../common/M3LinearProgress';

const SiteSovereign25DStageLazy = React.lazy(() => import('./SiteSovereign25DStage'));

export type SiteGisToolMode =
    | 'NONE'
    | 'MEASURE'
    | 'AREA'
    | 'BLAST_RADIUS'
    | 'FREE_TRACK'
    | 'ROAD_ROUTE'
    | 'WAYPOINT';

export interface SiteGisVertex {
    lat: number;
    lng: number;
    altM?: number;
}

export interface SiteGisFeatureOverlay {
    id: string;
    kind: 'WAYPOINT' | 'FREE_TRACK' | 'ROAD_ROUTE' | 'POLYGON' | 'BLAST_RADIUS';
    name: string;
    category?: string;
    radiusM?: number;
    vertices: SiteGisVertex[];
    encodedPolyline?: string | null;
    gradeAlert?: boolean;
    slopeAlert?: boolean;
}

export interface SitePhotorealistic3DStageProps {
    coordinates: { lat: number; lng: number };
    elevationM?: number | null;
    projectName?: string;
    accountId?: string;
    kmzGeoJson?: Record<string, any> | null;
    criticalPois?: CriticalPoiItem[];
    activeRoutePolyline?: string | null;
    selectedPoiId?: string | null;
    onSelectPoi?: (poiId: string) => void;
    onFallbackTo2D?: () => void;
    retrySignal?: number;
    heightPx?: number;
    className?: string;
    focusRequest?: { lat: number; lng: number; radiusM?: number; nonce: number } | null;
    activeTool?: SiteGisToolMode;
    draftVertices?: SiteGisVertex[];
    draftBlastRadiusM?: number;
    gisFeatures?: SiteGisFeatureOverlay[];
    onTerrainClick?: (pt: { lat: number; lng: number; altM?: number }) => void;
    onTerrainSamplesReady?: (
        samples: Array<{ lat: number; lng: number; distM: number; elevationM: number }>
    ) => void;
    bannerOffsetLeftPx?: number;
}

interface FlyToAnimationState {
    startMs: number;
    durationMs: number;
    fromPos: THREE.Vector3;
    toPos: THREE.Vector3;
    fromTarget: THREE.Vector3;
    toTarget: THREE.Vector3;
}

const FLAT_ICON_BTN_CLASS =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

const FLY_TO_DURATION_MS = 650;
const REFINE_DEBOUNCE_MS = 350;
const MAX_TERRAIN_PROFILE_SAMPLES = 128;
const MAX_TERRAIN_SAMPLE_STEP_M = 15;

function isEmergencyPoiCategory(category: string): boolean {
    return (
        category === 'HEALTH_URGENCY' ||
        category === 'FIRE_RESCUE' ||
        category === 'POLICE' ||
        category === 'SERNAGEOMIN'
    );
}

function isAlertGisCategory(category?: string): boolean {
    return category === 'POLVORIN' || category === 'ZONA_SEGURIDAD';
}

function buildRouteRibbonMesh(
    points: THREE.Vector3[],
    halfWidthM: number,
    colorHex: number = 0x00aeef,
    opacity: number = 0.78
): THREE.Mesh | null {
    if (points.length < 2) return null;
    const positions: number[] = [];
    const indices: number[] = [];
    const up = new THREE.Vector3(0, 1, 0);
    const tangent = new THREE.Vector3();
    const side = new THREE.Vector3();

    for (let i = 0; i < points.length; i++) {
        const curr = points[i];
        const prev = points[Math.max(0, i - 1)];
        const next = points[Math.min(points.length - 1, i + 1)];
        tangent.subVectors(next, prev);
        tangent.y = 0;
        if (tangent.lengthSq() < 1e-6) {
            tangent.set(1, 0, 0);
        } else {
            tangent.normalize();
        }
        side.crossVectors(up, tangent).normalize().multiplyScalar(halfWidthM);

        positions.push(
            curr.x - side.x,
            curr.y,
            curr.z - side.z,
            curr.x + side.x,
            curr.y,
            curr.z + side.z
        );

        if (i < points.length - 1) {
            const base = i * 2;
            indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
        }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    const mat = new THREE.MeshBasicMaterial({
        color: colorHex,
        side: THREE.DoubleSide,
        transparent: true,
        opacity,
    });
    return new THREE.Mesh(geo, mat);
}

function addCircleRingOverlay(
    parent: THREE.Group,
    center: THREE.Vector3,
    radiusM: number,
    colorHex: number,
    segments: number = 64,
    fillOpacity: number = 0.1
): void {
    if (!Number.isFinite(radiusM) || radiusM <= 0) return;
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i <= segments; i++) {
        const theta = (i / segments) * Math.PI * 2;
        pts.push(
            new THREE.Vector3(
                center.x + Math.cos(theta) * radiusM,
                center.y,
                center.z + Math.sin(theta) * radiusM
            )
        );
    }
    const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
    const lineMat = new THREE.LineDashedMaterial({
        color: colorHex,
        dashSize: Math.max(4, radiusM * 0.06),
        gapSize: Math.max(3, radiusM * 0.04),
    });
    const ringLine = new THREE.Line(lineGeo, lineMat);
    ringLine.computeLineDistances();
    parent.add(ringLine);

    if (fillOpacity > 0) {
        const diskGeo = new THREE.CircleGeometry(radiusM, segments);
        diskGeo.rotateX(-Math.PI / 2);
        diskGeo.translate(center.x, center.y - 0.6, center.z);
        const diskMat = new THREE.MeshBasicMaterial({
            color: colorHex,
            transparent: true,
            opacity: fillOpacity,
            side: THREE.DoubleSide,
            depthWrite: false,
        });
        parent.add(new THREE.Mesh(diskGeo, diskMat));
    }
}

function haversineDistanceM(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const r = 6371000;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos((lat1 * Math.PI) / 180) *
            Math.cos((lat2 * Math.PI) / 180) *
            Math.sin(dLng / 2) *
            Math.sin(dLng / 2);
    return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function interpolatePolylineForSampling(
    vertices: SiteGisVertex[]
): Array<{ lat: number; lng: number; distM: number }> {
    if (vertices.length < 2) return [];
    const segLengths: number[] = [];
    let totalDist = 0;
    for (let i = 0; i < vertices.length - 1; i++) {
        const d = haversineDistanceM(
            vertices[i].lat,
            vertices[i].lng,
            vertices[i + 1].lat,
            vertices[i + 1].lng
        );
        segLengths.push(d);
        totalDist += d;
    }
    if (totalDist <= 0) {
        return [
            { lat: vertices[0].lat, lng: vertices[0].lng, distM: 0 },
            { lat: vertices[vertices.length - 1].lat, lng: vertices[vertices.length - 1].lng, distM: 0 },
        ];
    }

    const neededSteps = Math.ceil(totalDist / MAX_TERRAIN_SAMPLE_STEP_M);
    const numSamples = Math.min(MAX_TERRAIN_PROFILE_SAMPLES, Math.max(2, neededSteps + 1));
    const out: Array<{ lat: number; lng: number; distM: number }> = [];

    for (let s = 0; s < numSamples; s++) {
        const targetDist = (s / (numSamples - 1)) * totalDist;
        let acc = 0;
        let placed = false;
        for (let i = 0; i < segLengths.length; i++) {
            const segLen = segLengths[i];
            if (targetDist <= acc + segLen || i === segLengths.length - 1) {
                const frac = segLen > 0 ? Math.min(1, Math.max(0, (targetDist - acc) / segLen)) : 0;
                out.push({
                    lat: vertices[i].lat + (vertices[i + 1].lat - vertices[i].lat) * frac,
                    lng: vertices[i].lng + (vertices[i + 1].lng - vertices[i].lng) * frac,
                    distM: targetDist,
                });
                placed = true;
                break;
            }
            acc += segLen;
        }
        if (!placed) {
            const last = vertices[vertices.length - 1];
            out.push({ lat: last.lat, lng: last.lng, distM: totalDist });
        }
    }
    return out;
}

export const SitePhotorealistic3DStage: React.FC<SitePhotorealistic3DStageProps> = ({
    coordinates,
    elevationM = null,
    accountId,
    kmzGeoJson = null,
    criticalPois,
    activeRoutePolyline = null,
    selectedPoiId = null,
    onSelectPoi,
    onFallbackTo2D,
    retrySignal = 0,
    heightPx = 440,
    className = '',
    focusRequest = null,
    activeTool = 'NONE',
    draftVertices,
    draftBlastRadiusM = 0,
    gisFeatures,
    onTerrainClick,
    onTerrainSamplesReady,
    bannerOffsetLeftPx,
}) => {
    const { t } = useTranslation();
    const mountRef = useRef<HTMLDivElement | null>(null);
    const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
    const controlsRef = useRef<OrbitControls | null>(null);
    const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
    const sceneRef = useRef<THREE.Scene | null>(null);
    const controllerRef = useRef<Google3DTilesController | null>(null);
    const overlayGroupRef = useRef<THREE.Group | null>(null);
    const poiMeshesRef = useRef<Array<{ mesh: THREE.Object3D; poiId: string }>>([]);
    const maxActiveTilesRef = useRef<number>(56);
    const pendingLossRef = useRef<{ timer: number; renderer: THREE.WebGLRenderer } | null>(null);
    const flyToRef = useRef<FlyToAnimationState | null>(null);
    const lastFocusNonceRef = useRef<number | null>(null);

    const onSelectPoiRef = useRef(onSelectPoi);
    onSelectPoiRef.current = onSelectPoi;
    const onTerrainClickRef = useRef(onTerrainClick);
    onTerrainClickRef.current = onTerrainClick;
    const activeToolRef = useRef<SiteGisToolMode>(activeTool);
    activeToolRef.current = activeTool;

    const [isZenithal, setIsZenithal] = useState(false);
    const [webglUnavailable, setWebglUnavailable] = useState(false);
    const [diagCode, setDiagCode] = useState<WebGLFailureReasonCode | null>(null);
    const [localRetryEpoch, setLocalRetryEpoch] = useState(0);
    const [rendererEpoch, setRendererEpoch] = useState(0);
    const [sceneEpoch, setSceneEpoch] = useState(0);

    const [isDarkTheme, setIsDarkTheme] = useState<boolean>(() =>
        typeof document !== 'undefined'
            ? document.documentElement.classList.contains('dark')
            : false
    );
    const isDarkThemeRef = useRef(isDarkTheme);
    isDarkThemeRef.current = isDarkTheme;

    const [tilesStatus, setTilesStatus] = useState<Tiles3DStatusSnapshot>({
        mode: 'IDLE',
        activeTileCount: 0,
        copyrights: [],
        statusTag: 'IDLE',
    });

    const originLat = coordinates.lat;
    const originLng = coordinates.lng;
    const originAltM = typeof elevationM === 'number' && Number.isFinite(elevationM) ? elevationM : 0;

    // Observar cambios de tema claro/oscuro
    useEffect(() => {
        if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
        const root = document.documentElement;
        const sync = () => setIsDarkTheme(root.classList.contains('dark'));
        sync();
        const obs = new MutationObserver(sync);
        obs.observe(root, { attributes: true, attributeFilter: ['class'] });
        return () => obs.disconnect();
    }, []);

    // Cancelar cualquier pérdida de contexto pendiente si el componente remonta (StrictMode)
    useEffect(() => {
        return () => {
            if (pendingLossRef.current !== null) {
                window.clearTimeout(pendingLossRef.current.timer);
                const pending = pendingLossRef.current.renderer;
                pendingLossRef.current = null;
                try {
                    pending.forceContextLoss();
                } catch {
                    // No-op
                }
            }
        };
    }, []);

    const startFlyTo = useCallback(
        (toTarget: THREE.Vector3, toPosition: THREE.Vector3, durationMs = FLY_TO_DURATION_MS) => {
            const camera = cameraRef.current;
            const controls = controlsRef.current;
            if (!camera || !controls) return;
            flyToRef.current = {
                startMs: performance.now(),
                durationMs,
                fromPos: camera.position.clone(),
                toPos: toPosition.clone(),
                fromTarget: controls.target.clone(),
                toTarget: toTarget.clone(),
            };
        },
        []
    );

    const setCameraView = useCallback(
        (zenithal: boolean, distance: number = 950) => {
            const toTarget = new THREE.Vector3(0, 0, 0);
            const toPos = zenithal
                ? new THREE.Vector3(0, Math.max(220, distance * 1.15), 24)
                : new THREE.Vector3(distance * 0.58, distance * 0.52, distance * 0.68);
            startFlyTo(toTarget, toPos);
        },
        [startFlyTo]
    );

    // EFECTO A: Negociación GPU / Renderer / OrbitControls (sin controlador de tiles ni fetches)
    useEffect(() => {
        const container = mountRef.current;
        if (!container) return;

        if (pendingLossRef.current !== null) {
            window.clearTimeout(pendingLossRef.current.timer);
            pendingLossRef.current = null;
        }

        let disposed = false;
        let rafId: number | null = null;
        let resizeObserver: ResizeObserver | null = null;
        let refineTimer: number | null = null;

        setWebglUnavailable(false);
        setDiagCode(null);

        const created = createResilientWebGLRenderer({
            alpha: false,
            antialias: true,
        });

        const renderer = created.renderer;
        if (!renderer) {
            setRendererEpoch(0);
            setDiagCode(created.reasonCode ?? 'WEBGL2_DISABLED');
            setWebglUnavailable(true);
            setTilesStatus({
                mode: 'IDLE',
                copyrights: [],
                activeTileCount: 0,
                statusTag: 'IDLE',
            });
            return;
        }

        maxActiveTilesRef.current = created.recommendedMaxActiveTiles;

        const initialW = Math.max(240, container.clientWidth || 640);
        const initialH = Math.max(200, heightPx);

        const scene = new THREE.Scene();
        scene.background = new THREE.Color(isDarkThemeRef.current ? 0x07090d : 0xf8fafc);
        sceneRef.current = scene;

        const camera = new THREE.PerspectiveCamera(45, initialW / initialH, 2, 120000);
        camera.position.set(560, 490, 640);
        cameraRef.current = camera;

        const hemiLight = new THREE.HemisphereLight(0xffffff, 0x334155, 1.05);
        scene.add(hemiLight);
        const dirLight = new THREE.DirectionalLight(0xffffff, 0.85);
        dirLight.position.set(600, 1200, 450);
        scene.add(dirLight);

        const overlayGroup = new THREE.Group();
        overlayGroup.name = 'site-geo-overlays';
        scene.add(overlayGroup);
        overlayGroupRef.current = overlayGroup;

        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, created.maxDpr));
        renderer.setSize(initialW, initialH);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.domElement.className = 'block w-full cursor-grab active:cursor-grabbing';
        renderer.domElement.style.height = `${heightPx}px`;
        container.innerHTML = '';
        container.appendChild(renderer.domElement);
        rendererRef.current = renderer;

        let controls: OrbitControls | null = null;
        try {
            controls = new OrbitControls(camera, renderer.domElement);
            controls.enableDamping = true;
            controls.dampingFactor = 0.08;
            controls.enablePan = true;
            controls.screenSpacePanning = false;
            controls.enableZoom = true;
            controls.enableRotate = true;
            controls.zoomToCursor = true;
            controls.maxPolarAngle = Math.PI * 0.485;
            controls.minDistance = 15;
            controls.maxDistance = 45000;
            controls.target.set(0, 0, 0);
            controls.listenToKeyEvents(window);
            controls.update();
            controlsRef.current = controls;
        } catch {
            disposeThreeObjectDeep(scene);
            scene.clear();
            sceneRef.current = null;
            overlayGroupRef.current = null;
            cameraRef.current = null;
            const domEl = renderer.domElement;
            renderer.dispose();
            renderer.forceContextLoss();
            domEl.width = 0;
            domEl.height = 0;
            if (domEl.parentElement) {
                domEl.parentElement.removeChild(domEl);
            }
            rendererRef.current = null;
            setRendererEpoch(0);
            setDiagCode('CONTROLS_INIT_FAILED');
            setWebglUnavailable(true);
            setTilesStatus({
                mode: 'IDLE',
                copyrights: [],
                activeTileCount: 0,
                statusTag: 'IDLE',
            });
            return;
        }

        const lastRefineTarget = controls.target.clone();
        let lastRefineDist = camera.position.distanceTo(controls.target);

        const scheduleRefineCheck = () => {
            if (disposed || refineTimer !== null) return;
            refineTimer = window.setTimeout(() => {
                refineTimer = null;
                if (disposed || !controlsRef.current || !cameraRef.current) return;
                const activeCtrl = controllerRef.current;
                if (!activeCtrl) return;
                const nextTarget = controlsRef.current.target;
                const nextCam = cameraRef.current.position;
                const nextDist = nextCam.distanceTo(nextTarget);
                const targetMoved = nextTarget.distanceTo(lastRefineTarget);
                const distRatioLog = Math.abs(
                    Math.log(Math.max(1, nextDist) / Math.max(1, lastRefineDist))
                );
                if (
                    targetMoved > Math.max(25, nextDist * 0.12) ||
                    distRatioLog > 0.28
                ) {
                    lastRefineTarget.copy(nextTarget);
                    lastRefineDist = nextDist;
                    void activeCtrl.updateViewFocus(nextCam, nextTarget);
                }
            }, REFINE_DEBOUNCE_MS);
        };

        const handleControlsStart = () => {
            flyToRef.current = null;
        };

        controls.addEventListener('start', handleControlsStart);
        controls.addEventListener('change', scheduleRefineCheck);
        controls.addEventListener('end', scheduleRefineCheck);

        const raycaster = new THREE.Raycaster();
        const pointerDownPos = { x: 0, y: 0 };
        const canvasEl = renderer.domElement;

        const handleWebglContextLost = (ev: Event) => {
            ev.preventDefault();
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            if (controllerRef.current) {
                controllerRef.current.dispose();
                controllerRef.current = null;
            }
            if (!disposed) {
                setDiagCode('GPU_CONTEXT_LOST');
                setWebglUnavailable(true);
                setRendererEpoch(0);
            }
        };

        const handleWebglContextRestored = () => {
            if (!disposed) {
                setLocalRetryEpoch((n) => n + 1);
            }
        };

        const handlePointerDown = (ev: PointerEvent) => {
            pointerDownPos.x = ev.clientX;
            pointerDownPos.y = ev.clientY;
        };

        const resolveTerrainHit = (ev: { clientX: number; clientY: number }): THREE.Vector3 | null => {
            const rect = canvasEl.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return null;
            const ndc = new THREE.Vector2(
                ((ev.clientX - rect.left) / rect.width) * 2 - 1,
                -((ev.clientY - rect.top) / rect.height) * 2 + 1
            );
            raycaster.setFromCamera(ndc, camera);
            const activeCtrl = controllerRef.current;
            if (activeCtrl) {
                const hits = raycaster.intersectObject(activeCtrl.rootGroup, true);
                if (hits.length > 0) {
                    return hits[0].point.clone();
                }
            }
            const planeHit = new THREE.Vector3();
            const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
            if (raycaster.ray.intersectPlane(groundPlane, planeHit)) {
                return planeHit;
            }
            return null;
        };

        const handlePointerUp = (ev: PointerEvent) => {
            const moved = Math.hypot(
                ev.clientX - pointerDownPos.x,
                ev.clientY - pointerDownPos.y
            );
            if (moved > 6) return;

            const currentTool = activeToolRef.current;
            const activeCtrl = controllerRef.current;
            if (currentTool && currentTool !== 'NONE' && onTerrainClickRef.current && activeCtrl) {
                const hitPoint = resolveTerrainHit(ev);
                if (hitPoint) {
                    const enu = threeToEnu(hitPoint);
                    const ecef = enuToEcef(enu, activeCtrl.frame);
                    const geo = ecefToGeodetic(ecef.x, ecef.y, ecef.z);
                    if (Number.isFinite(geo.lat) && Number.isFinite(geo.lng)) {
                        onTerrainClickRef.current({
                            lat: geo.lat,
                            lng: geo.lng,
                            altM: Number.isFinite(geo.altM) ? geo.altM : undefined,
                        });
                    }
                }
                return;
            }

            if (!onSelectPoiRef.current || poiMeshesRef.current.length === 0) return;
            const rect = canvasEl.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            const ndc = new THREE.Vector2(
                ((ev.clientX - rect.left) / rect.width) * 2 - 1,
                -((ev.clientY - rect.top) / rect.height) * 2 + 1
            );
            raycaster.setFromCamera(ndc, camera);
            const targets = poiMeshesRef.current.map((entry) => entry.mesh);
            const hits = raycaster.intersectObjects(targets, true);
            if (hits.length > 0) {
                const hitObj = hits[0].object;
                const found = poiMeshesRef.current.find(
                    (entry) => entry.mesh === hitObj || entry.mesh.children.includes(hitObj)
                );
                if (found) {
                    onSelectPoiRef.current(found.poiId);
                }
            }
        };

        const handleDoubleClick = (ev: MouseEvent) => {
            if (!controls) return;
            if (activeToolRef.current && activeToolRef.current !== 'NONE') return;
            const hitPoint = resolveTerrainHit(ev);
            if (!hitPoint) return;
            const offset = camera.position.clone().sub(controls.target);
            const nextDist = Math.max(controls.minDistance, Math.min(offset.length(), 1800) * 0.78);
            if (offset.lengthSq() > 1e-4) {
                offset.setLength(nextDist);
            } else {
                offset.set(nextDist * 0.58, nextDist * 0.52, nextDist * 0.68);
            }
            const nextPos = hitPoint.clone().add(offset);
            startFlyTo(hitPoint, nextPos, FLY_TO_DURATION_MS);
        };

        canvasEl.addEventListener('webglcontextlost', handleWebglContextLost);
        canvasEl.addEventListener('webglcontextrestored', handleWebglContextRestored);
        canvasEl.addEventListener('pointerdown', handlePointerDown);
        canvasEl.addEventListener('pointerup', handlePointerUp);
        canvasEl.addEventListener('dblclick', handleDoubleClick);

        const handleResize = () => {
            if (!container || disposed) return;
            const w = Math.max(240, container.clientWidth);
            const h = Math.max(200, heightPx);
            camera.aspect = w / h;
            camera.updateProjectionMatrix();
            renderer.setSize(w, h);
        };

        if (typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver(handleResize);
            resizeObserver.observe(container);
        }

        const animate = () => {
            if (disposed) return;
            rafId = requestAnimationFrame(animate);

            const fly = flyToRef.current;
            if (fly && controls) {
                const elapsed = performance.now() - fly.startMs;
                const rawT = Math.min(1, Math.max(0, elapsed / fly.durationMs));
                const eased = 1 - Math.pow(1 - rawT, 3);
                camera.position.lerpVectors(fly.fromPos, fly.toPos, eased);
                controls.target.lerpVectors(fly.fromTarget, fly.toTarget, eased);
                if (rawT >= 1) {
                    flyToRef.current = null;
                    scheduleRefineCheck();
                }
            }

            controls?.update();

            if (controls) {
                const dist = camera.position.distanceTo(controls.target);
                const nextNear = Math.min(50, Math.max(0.5, dist * 0.002));
                if (Math.abs(nextNear - camera.near) / Math.max(0.01, camera.near) > 0.1) {
                    camera.near = nextNear;
                    camera.updateProjectionMatrix();
                }
            }

            renderer.render(scene, camera);
        };
        rafId = requestAnimationFrame(animate);
        setRendererEpoch((n) => n + 1);

        return () => {
            disposed = true;
            flyToRef.current = null;
            if (refineTimer !== null) {
                window.clearTimeout(refineTimer);
                refineTimer = null;
            }
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            if (resizeObserver) {
                resizeObserver.disconnect();
                resizeObserver = null;
            }
            canvasEl.removeEventListener('webglcontextlost', handleWebglContextLost);
            canvasEl.removeEventListener('webglcontextrestored', handleWebglContextRestored);
            canvasEl.removeEventListener('pointerdown', handlePointerDown);
            canvasEl.removeEventListener('pointerup', handlePointerUp);
            canvasEl.removeEventListener('dblclick', handleDoubleClick);

            if (controllerRef.current) {
                controllerRef.current.dispose();
                scene.remove(controllerRef.current.rootGroup);
                controllerRef.current = null;
            }

            if (controls) {
                controls.removeEventListener('start', handleControlsStart);
                controls.removeEventListener('change', scheduleRefineCheck);
                controls.removeEventListener('end', scheduleRefineCheck);
                controls.stopListenToKeyEvents();
                controls.dispose();
                controlsRef.current = null;
            }

            poiMeshesRef.current = [];
            if (overlayGroupRef.current) {
                disposeThreeObjectDeep(overlayGroupRef.current);
                scene.remove(overlayGroupRef.current);
                overlayGroupRef.current = null;
            }

            disposeThreeObjectDeep(scene);
            scene.clear();
            sceneRef.current = null;

            const domEl = renderer.domElement;
            renderer.dispose();
            domEl.width = 0;
            domEl.height = 0;
            if (domEl.parentElement) {
                domEl.parentElement.removeChild(domEl);
            }
            rendererRef.current = null;
            cameraRef.current = null;

            // Diferir forceContextLoss() 120 ms para sobrevivir remounts inmediatos de React StrictMode
            const timer = window.setTimeout(() => {
                pendingLossRef.current = null;
                try {
                    renderer.forceContextLoss();
                } catch {
                    // No-op
                }
            }, 120);
            pendingLossRef.current = { timer, renderer };
        };
    }, [heightPx, localRetryEpoch, startFlyTo]);

    const rendererReady = rendererEpoch > 0 && !webglUnavailable;

    // EFECTO B: Escena ENU y controlador Google Photorealistic 3D Tiles (solo si rendererReady)
    useEffect(() => {
        const scene = sceneRef.current;
        if (!rendererReady || !scene || !rendererRef.current) return;

        let cancelled = false;
        const controller = new Google3DTilesController({
            originLat,
            originLng,
            originAltM,
            accountId,
            isDark: isDarkThemeRef.current,
            maxActiveTiles: maxActiveTilesRef.current,
            onStatusChange: (snapshot) => {
                if (!cancelled) {
                    setTilesStatus(snapshot);
                }
            },
        });
        controllerRef.current = controller;
        scene.add(controller.rootGroup);
        void controller.start();
        setSceneEpoch((n) => n + 1);

        return () => {
            cancelled = true;
            controller.dispose();
            scene.remove(controller.rootGroup);
            if (controllerRef.current === controller) {
                controllerRef.current = null;
            }
        };
    }, [accountId, originAltM, originLat, originLng, rendererReady, rendererEpoch, retrySignal]);

    // Actualizar fondo y wireframe fallback al cambiar tema claro/oscuro sin recrear WebGL
    useEffect(() => {
        if (sceneRef.current) {
            sceneRef.current.background = new THREE.Color(isDarkTheme ? 0x07090d : 0xf8fafc);
        }
        controllerRef.current?.updateTheme(isDarkTheme);
    }, [isDarkTheme]);

    // Enfoque suave cuando llega un focusRequest externo
    useEffect(() => {
        if (!focusRequest || focusRequest.nonce === lastFocusNonceRef.current) return;
        const controller = controllerRef.current;
        const camera = cameraRef.current;
        const controls = controlsRef.current;
        if (!controller || !camera || !controls) return;
        lastFocusNonceRef.current = focusRequest.nonce;

        const targetPos = geodeticToThree(
            focusRequest.lat,
            focusRequest.lng,
            originAltM,
            controller.frame
        );
        const sampledAlt = sampleTerrainAltitudeAtPoint(
            controller.rootGroup,
            controller.frame,
            focusRequest.lat,
            focusRequest.lng
        );
        if (sampledAlt !== null) {
            targetPos.y = sampledAlt - originAltM;
        } else {
            targetPos.y = Math.max(targetPos.y, 0);
        }

        const currentOffset = camera.position.clone().sub(controls.target);
        const desiredDist =
            typeof focusRequest.radiusM === 'number' && focusRequest.radiusM > 0
                ? Math.min(controls.maxDistance, Math.max(80, focusRequest.radiusM * 2.8))
                : Math.min(controls.maxDistance, Math.max(controls.minDistance, currentOffset.length()));
        if (currentOffset.lengthSq() > 1e-4) {
            currentOffset.setLength(desiredDist);
        } else {
            currentOffset.set(desiredDist * 0.58, desiredDist * 0.52, desiredDist * 0.68);
        }

        startFlyTo(targetPos, targetPos.clone().add(currentOffset), FLY_TO_DURATION_MS);
    }, [focusRequest, originAltM, sceneEpoch, startFlyTo]);

    // Muestreo altimétrico real por raycast vertical para MEASURE / FREE_TRACK
    useEffect(() => {
        if (!onTerrainSamplesReady) return;
        if (activeTool !== 'MEASURE' && activeTool !== 'FREE_TRACK') return;
        if (tilesStatus.mode !== 'GOOGLE_3D_TILES') return;
        if (!draftVertices || draftVertices.length < 2) return;
        const controller = controllerRef.current;
        if (!controller) return;

        const candidates = interpolatePolylineForSampling(draftVertices);
        const samples: Array<{ lat: number; lng: number; distM: number; elevationM: number }> = [];
        for (const pt of candidates) {
            const alt = sampleTerrainAltitudeAtPoint(
                controller.rootGroup,
                controller.frame,
                pt.lat,
                pt.lng
            );
            if (alt !== null && Number.isFinite(alt)) {
                samples.push({
                    lat: pt.lat,
                    lng: pt.lng,
                    distM: pt.distM,
                    elevationM: Math.round(alt * 10) / 10,
                });
            }
        }
        if (samples.length >= 2) {
            onTerrainSamplesReady(samples);
        }
    }, [activeTool, draftVertices, onTerrainSamplesReady, tilesStatus.mode, tilesStatus.activeTileCount]);

    // EFECTO C: Reconstruir overlays geoespaciales en marco ENU
    useEffect(() => {
        const overlayGroup = overlayGroupRef.current;
        const controller = controllerRef.current;
        if (!overlayGroup || !controller) return;

        disposeThreeObjectDeep(overlayGroup);
        overlayGroup.clear();
        poiMeshesRef.current = [];

        const frame = controller.frame;

        // 1. Baliza vertical de la faena en origen ENU (0, 0, 0) — Cobre #C68346
        const mastGeo = new THREE.CylinderGeometry(2.2, 2.2, 72, 6);
        const mastMat = new THREE.MeshBasicMaterial({ color: 0xc68346 });
        const mastMesh = new THREE.Mesh(mastGeo, mastMat);
        mastMesh.position.set(0, 36, 0);
        overlayGroup.add(mastMesh);

        const capGeo = new THREE.BoxGeometry(16, 16, 16);
        const capMat = new THREE.MeshBasicMaterial({ color: 0xc68346 });
        const capMesh = new THREE.Mesh(capGeo, capMat);
        capMesh.position.set(0, 76, 0);
        overlayGroup.add(capMesh);

        const baseSquarePts = [
            new THREE.Vector3(-24, 1.5, -24),
            new THREE.Vector3(24, 1.5, -24),
            new THREE.Vector3(24, 1.5, 24),
            new THREE.Vector3(-24, 1.5, 24),
            new THREE.Vector3(-24, 1.5, -24),
        ];
        const baseGeo = new THREE.BufferGeometry().setFromPoints(baseSquarePts);
        const baseMat = new THREE.LineBasicMaterial({ color: 0xc68346 });
        overlayGroup.add(new THREE.Line(baseGeo, baseMat));

        // 2. Polígono / líneas / vértices `.kmz` en Cobre #C68346
        if (kmzGeoJson) {
            const prims = extractGeoJsonPrimitives(kmzGeoJson);
            for (const ring of prims.polygons) {
                if (ring.length < 3) continue;
                const pts3 = ring.map((pt) => {
                    const v = geodeticToThree(pt.lat, pt.lng, pt.altM ?? originAltM, frame);
                    v.y = Math.max(v.y, 0) + 4.0;
                    return v;
                });
                const loopPts = [...pts3, pts3[0].clone()];
                const lineGeo = new THREE.BufferGeometry().setFromPoints(loopPts);
                const lineMat = new THREE.LineBasicMaterial({ color: 0xc68346 });
                overlayGroup.add(new THREE.Line(lineGeo, lineMat));

                try {
                    const shape = new THREE.Shape(
                        pts3.map((v) => new THREE.Vector2(v.x, -v.z))
                    );
                    const shapeGeo = new THREE.ShapeGeometry(shape);
                    shapeGeo.rotateX(-Math.PI / 2);
                    const avgY =
                        pts3.reduce((acc, v) => acc + v.y, 0) / Math.max(1, pts3.length);
                    shapeGeo.translate(0, avgY - 0.5, 0);
                    const fillMat = new THREE.MeshBasicMaterial({
                        color: 0xc68346,
                        transparent: true,
                        opacity: 0.16,
                        side: THREE.DoubleSide,
                        depthWrite: false,
                    });
                    overlayGroup.add(new THREE.Mesh(shapeGeo, fillMat));
                } catch {
                    // Omitir relleno degenerado
                }

                const vGeo = new THREE.BoxGeometry(8, 8, 8);
                const vMat = new THREE.MeshBasicMaterial({ color: 0xc68346 });
                for (const v of pts3.slice(0, 64)) {
                    const vertexMesh = new THREE.Mesh(vGeo.clone(), vMat.clone());
                    vertexMesh.position.copy(v);
                    overlayGroup.add(vertexMesh);
                }
                vGeo.dispose();
                vMat.dispose();
            }

            for (const line of prims.lines) {
                if (line.length < 2) continue;
                const pts3 = line.map((pt) => {
                    const v = geodeticToThree(pt.lat, pt.lng, pt.altM ?? originAltM, frame);
                    v.y = Math.max(v.y, 0) + 4.5;
                    return v;
                });
                const lGeo = new THREE.BufferGeometry().setFromPoints(pts3);
                const lMat = new THREE.LineBasicMaterial({ color: 0xc68346 });
                overlayGroup.add(new THREE.Line(lGeo, lMat));
            }
        }

        // 3. Cinta 3D de la ruta vial activa (`activeRoutePolyline`) en Cian #00AEEF
        if (activeRoutePolyline) {
            const decoded = decodeGooglePolyline(activeRoutePolyline);
            if (decoded.length >= 2) {
                const routePts = decoded.map((pt) => {
                    const v = geodeticToThree(pt.lat, pt.lng, originAltM, frame);
                    v.y = Math.max(v.y, 0) + 7.0;
                    return v;
                });
                const ribbon = buildRouteRibbonMesh(routePts, 10, 0x00aeef, 0.78);
                if (ribbon) overlayGroup.add(ribbon);

                const centerLineGeo = new THREE.BufferGeometry().setFromPoints(
                    routePts.map((p) => new THREE.Vector3(p.x, p.y + 1.2, p.z))
                );
                const centerLineMat = new THREE.LineBasicMaterial({ color: 0x00aeef });
                overlayGroup.add(new THREE.Line(centerLineGeo, centerLineMat));
            }
        }

        // 4. Entidades GIS persistidas (`gisFeatures`)
        if (Array.isArray(gisFeatures) && gisFeatures.length > 0) {
            for (const feat of gisFeatures) {
                const isAlert =
                    Boolean(feat.gradeAlert) ||
                    Boolean(feat.slopeAlert) ||
                    feat.kind === 'BLAST_RADIUS' ||
                    isAlertGisCategory(feat.category);
                const colorHex = isAlert ? 0xc68346 : 0x00aeef;

                if (feat.kind === 'WAYPOINT' && feat.vertices.length >= 1) {
                    const v = feat.vertices[0];
                    const pos = geodeticToThree(v.lat, v.lng, v.altM ?? originAltM, frame);
                    pos.y = Math.max(pos.y, 0);
                    const pinGroup = new THREE.Group();
                    pinGroup.position.copy(pos);
                    const pole = new THREE.Mesh(
                        new THREE.CylinderGeometry(1.4, 1.4, 42, 6),
                        new THREE.MeshBasicMaterial({ color: colorHex })
                    );
                    pole.position.y = 21;
                    pinGroup.add(pole);
                    const head = new THREE.Mesh(
                        new THREE.BoxGeometry(10, 10, 10),
                        new THREE.MeshBasicMaterial({ color: colorHex })
                    );
                    head.position.y = 47;
                    pinGroup.add(head);
                    overlayGroup.add(pinGroup);
                } else if (
                    feat.kind === 'BLAST_RADIUS' &&
                    feat.vertices.length >= 1 &&
                    typeof feat.radiusM === 'number' &&
                    feat.radiusM > 0
                ) {
                    const v = feat.vertices[0];
                    const center = geodeticToThree(v.lat, v.lng, v.altM ?? originAltM, frame);
                    center.y = Math.max(center.y, 0) + 5.0;
                    addCircleRingOverlay(overlayGroup, center, feat.radiusM, 0xc68346, 64, 0.12);
                } else if (feat.kind === 'POLYGON' && feat.vertices.length >= 3) {
                    const pts3 = feat.vertices.map((pt) => {
                        const p = geodeticToThree(pt.lat, pt.lng, pt.altM ?? originAltM, frame);
                        p.y = Math.max(p.y, 0) + 5.5;
                        return p;
                    });
                    const loopGeo = new THREE.BufferGeometry().setFromPoints([
                        ...pts3,
                        pts3[0].clone(),
                    ]);
                    overlayGroup.add(
                        new THREE.Line(loopGeo, new THREE.LineBasicMaterial({ color: colorHex }))
                    );
                    try {
                        const shape = new THREE.Shape(
                            pts3.map((p) => new THREE.Vector2(p.x, -p.z))
                        );
                        const shapeGeo = new THREE.ShapeGeometry(shape);
                        shapeGeo.rotateX(-Math.PI / 2);
                        const avgY =
                            pts3.reduce((acc, p) => acc + p.y, 0) / Math.max(1, pts3.length);
                        shapeGeo.translate(0, avgY - 0.4, 0);
                        overlayGroup.add(
                            new THREE.Mesh(
                                shapeGeo,
                                new THREE.MeshBasicMaterial({
                                    color: colorHex,
                                    transparent: true,
                                    opacity: 0.14,
                                    side: THREE.DoubleSide,
                                    depthWrite: false,
                                })
                            )
                        );
                    } catch {
                        // Omitir relleno degenerado
                    }
                } else if (feat.kind === 'FREE_TRACK' || feat.kind === 'ROAD_ROUTE') {
                    const sourceCoords = feat.encodedPolyline
                        ? decodeGooglePolyline(feat.encodedPolyline)
                        : feat.vertices;
                    if (sourceCoords.length >= 2) {
                        const pts3 = sourceCoords.map((pt) => {
                            const p = geodeticToThree(
                                pt.lat,
                                pt.lng,
                                'altM' in pt && typeof pt.altM === 'number' ? pt.altM : originAltM,
                                frame
                            );
                            p.y = Math.max(p.y, 0) + 6.5;
                            return p;
                        });
                        const ribbon = buildRouteRibbonMesh(pts3, 6, colorHex, 0.72);
                        if (ribbon) overlayGroup.add(ribbon);
                        overlayGroup.add(
                            new THREE.Line(
                                new THREE.BufferGeometry().setFromPoints(
                                    pts3.map((p) => new THREE.Vector3(p.x, p.y + 0.8, p.z))
                                ),
                                new THREE.LineBasicMaterial({ color: colorHex })
                            )
                        );
                    }
                }
            }
        }

        // 5. Borrador interactivo (`draftVertices` + `draftBlastRadiusM`)
        if (Array.isArray(draftVertices) && draftVertices.length > 0) {
            const draftPts3 = draftVertices.map((pt) => {
                const p = geodeticToThree(pt.lat, pt.lng, pt.altM ?? originAltM, frame);
                p.y = Math.max(p.y, 0) + 8.0;
                return p;
            });

            const nodeGeo = new THREE.BoxGeometry(6, 6, 6);
            const nodeMat = new THREE.MeshBasicMaterial({ color: 0xc68346 });
            for (const p of draftPts3) {
                const nodeMesh = new THREE.Mesh(nodeGeo.clone(), nodeMat.clone());
                nodeMesh.position.copy(p);
                overlayGroup.add(nodeMesh);
            }
            nodeGeo.dispose();
            nodeMat.dispose();

            if (draftPts3.length >= 2) {
                const ptsToDraw =
                    activeTool === 'AREA' && draftPts3.length >= 3
                        ? [...draftPts3, draftPts3[0].clone()]
                        : draftPts3;
                overlayGroup.add(
                    new THREE.Line(
                        new THREE.BufferGeometry().setFromPoints(ptsToDraw),
                        new THREE.LineBasicMaterial({ color: 0xc68346 })
                    )
                );
            }

            if (activeTool === 'BLAST_RADIUS' && draftBlastRadiusM > 0) {
                addCircleRingOverlay(
                    overlayGroup,
                    draftPts3[0],
                    draftBlastRadiusM,
                    0xc68346,
                    64,
                    0.14
                );
            }
        }

        // 6. Marcadores 3D de puntos críticos (Emergencias #C68346, Logística/ENAMI #00AEEF)
        if (Array.isArray(criticalPois) && criticalPois.length > 0) {
            for (const poi of criticalPois) {
                if (!Number.isFinite(poi.lat) || !Number.isFinite(poi.lng)) continue;
                const pos = geodeticToThree(poi.lat, poi.lng, originAltM, frame);
                const distM = Math.hypot(pos.x, pos.z);
                if (distM > 120000) continue;

                const isSelected = Boolean(selectedPoiId && poi.id === selectedPoiId);
                const isEmergency = isEmergencyPoiCategory(poi.category);
                const colorHex = isEmergency ? 0xc68346 : 0x00aeef;
                const scaleFactor = Math.max(1, Math.min(4.5, distM / 3500));

                const poiGroup = new THREE.Group();
                poiGroup.position.set(pos.x, Math.max(pos.y, 0), pos.z);

                const poleH = (isSelected ? 95 : 58) * scaleFactor;
                const pole = new THREE.Mesh(
                    new THREE.CylinderGeometry(1.6 * scaleFactor, 1.6 * scaleFactor, poleH, 6),
                    new THREE.MeshBasicMaterial({ color: colorHex })
                );
                pole.position.y = poleH * 0.5;
                poiGroup.add(pole);

                const headSize = (isSelected ? 22 : 14) * scaleFactor;
                const head = new THREE.Mesh(
                    new THREE.BoxGeometry(headSize, headSize, headSize),
                    new THREE.MeshBasicMaterial({ color: colorHex })
                );
                head.position.y = poleH + headSize * 0.5;
                poiGroup.add(head);

                if (isSelected) {
                    const ringRadius = 26 * scaleFactor;
                    const ringPts: THREE.Vector3[] = [];
                    for (let i = 0; i <= 24; i++) {
                        const a = (i / 24) * Math.PI * 2;
                        ringPts.push(
                            new THREE.Vector3(
                                Math.cos(a) * ringRadius,
                                2,
                                Math.sin(a) * ringRadius
                            )
                        );
                    }
                    poiGroup.add(
                        new THREE.Line(
                            new THREE.BufferGeometry().setFromPoints(ringPts),
                            new THREE.LineBasicMaterial({ color: colorHex })
                        )
                    );
                }

                overlayGroup.add(poiGroup);
                poiMeshesRef.current.push({ mesh: poiGroup, poiId: poi.id });
            }
        }
    }, [
        activeRoutePolyline,
        activeTool,
        criticalPois,
        draftBlastRadiusM,
        draftVertices,
        gisFeatures,
        kmzGeoJson,
        originAltM,
        sceneEpoch,
        selectedPoiId,
    ]);

    const handleRecenter = () => {
        setCameraView(isZenithal, 950);
    };

    const handleZoomIn = () => {
        const camera = cameraRef.current;
        const controls = controlsRef.current;
        if (!camera || !controls) return;
        flyToRef.current = null;
        const offset = camera.position.clone().sub(controls.target);
        const nextLen = Math.max(controls.minDistance, offset.length() * 0.72);
        offset.setLength(nextLen);
        camera.position.copy(controls.target).add(offset);
        controls.update();
    };

    const handleZoomOut = () => {
        const camera = cameraRef.current;
        const controls = controlsRef.current;
        if (!camera || !controls) return;
        flyToRef.current = null;
        const offset = camera.position.clone().sub(controls.target);
        const nextLen = Math.min(controls.maxDistance, offset.length() * 1.38);
        offset.setLength(nextLen);
        camera.position.copy(controls.target).add(offset);
        controls.update();
    };

    const handleToggleAngle = () => {
        const nextZenithal = !isZenithal;
        setIsZenithal(nextZenithal);
        const camera = cameraRef.current;
        const controls = controlsRef.current;
        const currentDist =
            camera && controls ? camera.position.distanceTo(controls.target) : 950;
        setCameraView(nextZenithal, Math.max(300, Math.min(8000, currentDist)));
    };

    const handleRetry3D = () => {
        setLocalRetryEpoch((n) => n + 1);
    };

    const show25DFallback = webglUnavailable && diagCode === 'WEBGL2_DISABLED';
    const showOpaqueErrorOverlay = webglUnavailable && diagCode !== 'WEBGL2_DISABLED';

    return (
        <div
            className={`relative w-full border-0 bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none select-none overflow-hidden ${className}`}
            style={{ height: `${heightPx}px` }}
        >
            {/* Progreso lineal M3 superior mientras se negocian teselas 3D */}
            {tilesStatus.mode === 'LOADING' && !webglUnavailable && (
                <div className="absolute top-0 inset-x-0 z-20">
                    <M3LinearProgress
                        indeterminate
                        ariaLabel={t(
                            'b2b_location.loading_3d_aria',
                            'Cargando escena 3D territorial'
                        )}
                    />
                </div>
            )}

            {/* Lienzo Three.js */}
            <div ref={mountRef} className="w-full h-full" />

            {/* Fallback 2.5D interactivo Zero-WebGL cuando WebGL2 está deshabilitado */}
            {show25DFallback && (
                <div className="absolute inset-0 z-20">
                    <Suspense
                        fallback={
                            <div className="w-full h-full bg-[#F8FAFC] dark:bg-[#07090D]">
                                <M3LinearProgress
                                    indeterminate
                                    ariaLabel={t(
                                        'b2b_location.loading_3d_aria',
                                        'Cargando escena 3D territorial'
                                    )}
                                />
                            </div>
                        }
                    >
                        <SiteSovereign25DStageLazy
                            originLat={originLat}
                            originLng={originLng}
                            kmzGeoJson={kmzGeoJson}
                            activeRoutePolyline={activeRoutePolyline}
                            pois={criticalPois}
                            gisFeatures={gisFeatures}
                            draftVertices={draftVertices}
                            draftBlastRadiusM={draftBlastRadiusM}
                            activeTool={activeTool}
                            onMapClick={(pt) => onTerrainClick?.({ lat: pt.lat, lng: pt.lng })}
                            onSelectPoi={(poi) => {
                                if (onSelectPoi && poi) {
                                    onSelectPoi(typeof poi === 'string' ? poi : String(poi.id));
                                }
                            }}
                            onFallbackTo2D={onFallbackTo2D}
                            onRetry3D={handleRetry3D}
                            diagCode={diagCode}
                            heightPx={heightPx}
                            bannerOffsetLeftPx={bannerOffsetLeftPx}
                        />
                    </Suspense>
                </div>
            )}

            {/* Overlay opaco para GPU_CONTEXT_LOST / CONTROLS_INIT_FAILED */}
            {showOpaqueErrorOverlay && (
                <div className="absolute inset-0 z-20 flex items-center justify-center p-fib-21 bg-[#FFFFFF] dark:bg-[#000000]">
                    <div
                        className="flex items-center gap-fib-13 px-fib-21 py-fib-13 border-l-[3px] border-l-[#C68346] bg-[#FFFFFF] dark:bg-[#000000] rounded-none shadow-none"
                        style={
                            typeof bannerOffsetLeftPx === 'number' && bannerOffsetLeftPx > 0
                                ? { marginLeft: `${bannerOffsetLeftPx}px` }
                                : undefined
                        }
                    >
                        <span className="font-mono text-[13px] font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6] tabular-nums">
                            {diagCode ?? 'GPU_CONTEXT_LOST'}
                        </span>
                        <button
                            type="button"
                            onClick={handleRetry3D}
                            title={t('b2b_location.retry_3d_aria', 'Reintentar visor 3D')}
                            aria-label={t('b2b_location.retry_3d_aria', 'Reintentar visor 3D')}
                            className={FLAT_ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px]">refresh</span>
                        </button>
                        {onFallbackTo2D && (
                            <button
                                type="button"
                                onClick={onFallbackTo2D}
                                title={t(
                                    'b2b_location.switch_to_2d_aria',
                                    'Volver a mapa satelital 2D'
                                )}
                                aria-label={t(
                                    'b2b_location.switch_to_2d_aria',
                                    'Volver a mapa satelital 2D'
                                )}
                                className={FLAT_ICON_BTN_CLASS}
                            >
                                <span className="material-symbols-outlined text-[22px]">map</span>
                            </button>
                        )}
                    </div>
                </div>
            )}

            {/* Controles planos Icon-First de cámara 3D (ocultos cuando WebGL no está activo) */}
            {!webglUnavailable && (
                <div className="absolute top-2 right-2 z-10 flex items-center bg-[#FFFFFF]/85 dark:bg-[#000000]/85 border-0 rounded-none shadow-none">
                    <button
                        type="button"
                        onClick={handleRecenter}
                        title={t('b2b_location.recenter_3d_aria', 'Recentrar cámara 3D')}
                        aria-label={t('b2b_location.recenter_3d_aria', 'Recentrar cámara 3D')}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">my_location</span>
                    </button>
                    <button
                        type="button"
                        onClick={handleZoomIn}
                        title={t('b2b_location.zoom_in_3d_aria', 'Acercar cámara 3D')}
                        aria-label={t('b2b_location.zoom_in_3d_aria', 'Acercar cámara 3D')}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">zoom_in</span>
                    </button>
                    <button
                        type="button"
                        onClick={handleZoomOut}
                        title={t('b2b_location.zoom_out_3d_aria', 'Alejar cámara 3D')}
                        aria-label={t('b2b_location.zoom_out_3d_aria', 'Alejar cámara 3D')}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">zoom_out</span>
                    </button>
                    <button
                        type="button"
                        onClick={handleToggleAngle}
                        title={t(
                            'b2b_location.toggle_angle_3d_aria',
                            'Alternar vista oblicua o cenital'
                        )}
                        aria-label={t(
                            'b2b_location.toggle_angle_3d_aria',
                            'Alternar vista oblicua o cenital'
                        )}
                        className={`${FLAT_ICON_BTN_CLASS} ${isZenithal ? 'text-[#C68346]' : ''}`}
                    >
                        <span className="material-symbols-outlined text-[22px]">view_in_ar</span>
                    </button>
                </div>
            )}

            {/* Atribución de copyright exigida por Google Photorealistic 3D Tiles */}
            {tilesStatus.mode === 'GOOGLE_3D_TILES' &&
                !webglUnavailable &&
                tilesStatus.copyrights.length > 0 && (
                    <div className="absolute bottom-2 right-2 z-10 pointer-events-none max-w-[75%]">
                        <span className="inline-block px-fib-8 py-0.5 bg-[#FFFFFF]/85 dark:bg-[#000000]/85 border-0 text-[13px] font-mono text-[#475569] dark:text-[#8A93A6] truncate rounded-none shadow-none">
                            {tilesStatus.copyrights.join(' · ')}
                        </span>
                    </div>
                )}
        </div>
    );
};

export default SitePhotorealistic3DStage;
