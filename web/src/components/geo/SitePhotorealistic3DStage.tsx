import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { CriticalPoiItem } from '../../contracts/mining-projects.contracts';
import {
    Google3DTilesController,
    decodeGooglePolyline,
    disposeThreeObjectDeep,
    extractGeoJsonPrimitives,
    geodeticToThree,
    type Tiles3DStatusSnapshot,
} from '../../core/geo/google3DTilesLoader';
import { M3LinearProgress } from '../common/M3LinearProgress';

/**
 * MINREPORT — VISOR 3D FOTO-REALISTA DE FAENAS (Google Photorealistic 3D Tiles + Fallback Soberano)
 * Estándar 3D-DIGITAL-TWIN + Minimalismo Operativo Absoluto (GEMINI.md §3):
 * - Marco tangente local ENU centrado en `(0, 0, 0)` en la faena (cero jitter Float32).
 * - Superposición sincronizada en ENU de: polígono `.kmz` (`#C68346`), baliza de faena,
 *   marcadores de puntos críticos (`#C68346` emergencias / `#00AEEF` logística) y cinta 3D de ruta activa (`#00AEEF`).
 * - Controles planos `material-symbols-outlined` sin cajas ni texto redundante.
 * - Higiene GPU estricta al desmontar (`dispose()` + `forceContextLoss()` + `AbortController`).
 */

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
    heightPx?: number;
    className?: string;
}

const FLAT_ICON_BTN_CLASS =
    'bg-transparent border-0 outline-none p-1.5 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

function isEmergencyPoiCategory(category: string): boolean {
    return (
        category === 'HEALTH_URGENCY' ||
        category === 'FIRE_RESCUE' ||
        category === 'POLICE' ||
        category === 'SERNAGEOMIN'
    );
}

/**
 * Construye una cinta 3D plana (ribbon) ligeramente elevada sobre el terreno para la ruta real.
 */
function buildRouteRibbonMesh(points: THREE.Vector3[], halfWidthM: number): THREE.Mesh | null {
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
        color: 0x00aeef,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.78,
    });
    return new THREE.Mesh(geo, mat);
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
    heightPx = 440,
    className = '',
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
    const onSelectPoiRef = useRef(onSelectPoi);
    onSelectPoiRef.current = onSelectPoi;

    const [isZenithal, setIsZenithal] = useState(false);
    const [isDarkTheme, setIsDarkTheme] = useState<boolean>(() =>
        typeof document !== 'undefined'
            ? document.documentElement.classList.contains('dark')
            : false
    );
    const [tilesStatus, setTilesStatus] = useState<Tiles3DStatusSnapshot>({
        mode: 'LOADING',
        activeTileCount: 0,
        copyrights: [],
        statusTag: 'LOADING',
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

    // Aplicar cámara oblicua o cenital centrada en la faena (0, 0, 0)
    const setCameraView = useCallback((zenithal: boolean, distance: number = 950) => {
        const camera = cameraRef.current;
        const controls = controlsRef.current;
        if (!camera || !controls) return;
        if (zenithal) {
            camera.position.set(0, Math.max(220, distance * 1.15), 24);
        } else {
            camera.position.set(distance * 0.58, distance * 0.52, distance * 0.68);
        }
        controls.target.set(0, 0, 0);
        controls.update();
    }, []);

    // Inicializar escena Three.js + Google Photorealistic 3D Tiles Controller + Higiene GPU estricta
    useEffect(() => {
        const container = mountRef.current;
        if (!container) return;

        let rafId: number | null = null;
        let renderer: THREE.WebGLRenderer | null = null;
        let controls: OrbitControls | null = null;
        let resizeObserver: ResizeObserver | null = null;
        let disposed = false;

        const initialW = Math.max(240, container.clientWidth || 640);
        const initialH = Math.max(200, heightPx);

        const scene = new THREE.Scene();
        scene.background = new THREE.Color(isDarkTheme ? 0x07090d : 0xf8fafc);
        sceneRef.current = scene;

        const camera = new THREE.PerspectiveCamera(45, initialW / initialH, 2, 160000);
        camera.position.set(560, 490, 640);
        cameraRef.current = camera;

        // Iluminación neutra calibrada para mallas fotorrealistas y terreno wireframe
        const hemiLight = new THREE.HemisphereLight(0xffffff, 0x334155, 1.05);
        scene.add(hemiLight);
        const dirLight = new THREE.DirectionalLight(0xffffff, 0.85);
        dirLight.position.set(600, 1200, 450);
        scene.add(dirLight);

        const overlayGroup = new THREE.Group();
        overlayGroup.name = 'site-geo-overlays';
        scene.add(overlayGroup);
        overlayGroupRef.current = overlayGroup;

        // Inicializar WebGLRenderer (manejo graceful en entornos sin WebGL ej. jsdom)
        try {
            renderer = new THREE.WebGLRenderer({
                antialias: true,
                powerPreference: 'high-performance',
                alpha: false,
            });
            renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
            renderer.setSize(initialW, initialH);
            renderer.outputColorSpace = THREE.SRGBColorSpace;
            renderer.domElement.style.display = 'block';
            renderer.domElement.style.width = '100%';
            renderer.domElement.style.height = `${heightPx}px`;
            container.innerHTML = '';
            container.appendChild(renderer.domElement);
            rendererRef.current = renderer;

            controls = new OrbitControls(camera, renderer.domElement);
            controls.enableDamping = true;
            controls.dampingFactor = 0.08;
            controls.maxPolarAngle = Math.PI * 0.485;
            controls.minDistance = 60;
            controls.maxDistance = 45000;
            controls.target.set(0, 0, 0);
            controls.update();
            controlsRef.current = controls;
        } catch {
            // Entorno headless sin WebGL: mantener controlador y limpiar al desmontar
        }

        const controller = new Google3DTilesController({
            originLat,
            originLng,
            originAltM,
            accountId,
            isDark: isDarkTheme,
            maxActiveTiles: 22,
            onStatusChange: (snapshot) => {
                if (!disposed) {
                    setTilesStatus(snapshot);
                }
            },
        });
        controllerRef.current = controller;
        scene.add(controller.rootGroup);
        void controller.start();

        // Raycaster para selección de pines POI en 3D
        const raycaster = new THREE.Raycaster();
        const pointerDownPos = { x: 0, y: 0 };
        const canvasEl = renderer?.domElement || null;

        const handlePointerDown = (ev: PointerEvent) => {
            pointerDownPos.x = ev.clientX;
            pointerDownPos.y = ev.clientY;
        };

        const handlePointerUp = (ev: PointerEvent) => {
            if (!canvasEl || !onSelectPoiRef.current || poiMeshesRef.current.length === 0) return;
            const moved = Math.hypot(
                ev.clientX - pointerDownPos.x,
                ev.clientY - pointerDownPos.y
            );
            if (moved > 6) return;

            const rect = canvasEl.getBoundingClientRect();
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

        if (canvasEl) {
            canvasEl.addEventListener('pointerdown', handlePointerDown);
            canvasEl.addEventListener('pointerup', handlePointerUp);
        }

        const handleResize = () => {
            if (!container || !renderer || disposed) return;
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
            controls?.update();
            renderer?.render(scene, camera);
        };
        if (renderer) {
            rafId = requestAnimationFrame(animate);
        }

        return () => {
            disposed = true;
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            if (resizeObserver) {
                resizeObserver.disconnect();
                resizeObserver = null;
            }
            if (canvasEl) {
                canvasEl.removeEventListener('pointerdown', handlePointerDown);
                canvasEl.removeEventListener('pointerup', handlePointerUp);
            }

            // Higiene GPU estricta (3D-DIGITAL-TWIN): abortar fetches y liberar cada recurso WebGL
            controller.dispose();
            controllerRef.current = null;

            poiMeshesRef.current = [];
            if (overlayGroupRef.current) {
                disposeThreeObjectDeep(overlayGroupRef.current);
                scene.remove(overlayGroupRef.current);
                overlayGroupRef.current = null;
            }

            disposeThreeObjectDeep(scene);
            scene.clear();
            sceneRef.current = null;

            if (controls) {
                controls.dispose();
                controlsRef.current = null;
            }

            if (renderer) {
                const domEl = renderer.domElement;
                renderer.dispose();
                renderer.forceContextLoss();
                domEl.width = 0;
                domEl.height = 0;
                if (domEl.parentElement) {
                    domEl.parentElement.removeChild(domEl);
                }
                rendererRef.current = null;
            }
            cameraRef.current = null;
        };
    }, [accountId, heightPx, originAltM, originLat, originLng]);

    // Actualizar fondo y wireframe fallback al cambiar tema claro/oscuro sin recrear WebGL
    useEffect(() => {
        if (sceneRef.current) {
            sceneRef.current.background = new THREE.Color(isDarkTheme ? 0x07090d : 0xf8fafc);
        }
        controllerRef.current?.updateTheme(isDarkTheme);
    }, [isDarkTheme]);

    // Reconstruir overlays geoespaciales (baliza faena, KMZ #C68346, POIs y cinta de ruta #00AEEF) en marco ENU
    useEffect(() => {
        const overlayGroup = overlayGroupRef.current;
        const controller = controllerRef.current;
        if (!overlayGroup || !controller) return;

        // Liberar overlays anteriores antes de regenerar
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

                // Superficie translúcida del polígono de pertenencia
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
                    // Omitir relleno si el polígono es degenerado; se conserva el contorno
                }

                // Vértices de hito minero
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

                const ribbon = buildRouteRibbonMesh(routePts, 10);
                if (ribbon) {
                    overlayGroup.add(ribbon);
                }

                const centerLineGeo = new THREE.BufferGeometry().setFromPoints(
                    routePts.map((p) => new THREE.Vector3(p.x, p.y + 1.2, p.z))
                );
                const centerLineMat = new THREE.LineBasicMaterial({ color: 0x00aeef });
                overlayGroup.add(new THREE.Line(centerLineGeo, centerLineMat));
            }
        }

        // 4. Marcadores 3D de puntos críticos (Emergencias #C68346, Logística/ENAMI #00AEEF)
        if (Array.isArray(criticalPois) && criticalPois.length > 0) {
            for (const poi of criticalPois) {
                if (!Number.isFinite(poi.lat) || !Number.isFinite(poi.lng)) continue;
                const pos = geodeticToThree(poi.lat, poi.lng, originAltM, frame);
                const distM = Math.hypot(pos.x, pos.z);
                // Omitir marcadores a más de 120 km para preservar precisión del frustum
                if (distM > 120000) continue;

                const isSelected = Boolean(selectedPoiId && poi.id === selectedPoiId);
                const isEmergency = isEmergencyPoiCategory(poi.category);
                const colorHex = isEmergency ? 0xc68346 : 0x00aeef;
                const scaleFactor = Math.max(1, Math.min(4.5, distM / 3500));

                const poiGroup = new THREE.Group();
                poiGroup.position.set(pos.x, Math.max(pos.y, 0), pos.z);

                const poleH = (isSelected ? 95 : 58) * scaleFactor;
                const poleGeo = new THREE.CylinderGeometry(
                    1.6 * scaleFactor,
                    1.6 * scaleFactor,
                    poleH,
                    6
                );
                const poleMat = new THREE.MeshBasicMaterial({ color: colorHex });
                const pole = new THREE.Mesh(poleGeo, poleMat);
                pole.position.y = poleH * 0.5;
                poiGroup.add(pole);

                const headSize = (isSelected ? 22 : 14) * scaleFactor;
                const headGeo = new THREE.BoxGeometry(headSize, headSize, headSize);
                const headMat = new THREE.MeshBasicMaterial({ color: colorHex });
                const head = new THREE.Mesh(headGeo, headMat);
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
                    const ringGeo = new THREE.BufferGeometry().setFromPoints(ringPts);
                    const ringMat = new THREE.LineBasicMaterial({ color: colorHex });
                    poiGroup.add(new THREE.Line(ringGeo, ringMat));
                }

                overlayGroup.add(poiGroup);
                poiMeshesRef.current.push({ mesh: poiGroup, poiId: poi.id });
            }
        }
    }, [activeRoutePolyline, criticalPois, kmzGeoJson, originAltM, selectedPoiId]);

    const handleRecenter = () => {
        setCameraView(isZenithal, 950);
    };

    const handleZoomIn = () => {
        const camera = cameraRef.current;
        const controls = controlsRef.current;
        if (!camera || !controls) return;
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

    return (
        <div
            className={`relative w-full border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none select-none overflow-hidden ${className}`}
            style={{ height: `${heightPx}px` }}
        >
            {/* Progreso lineal M3 superior mientras se negocian teselas 3D */}
            {tilesStatus.mode === 'LOADING' && (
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

            {/* Indicador técnico neutro de modo 3D (esquina superior izquierda) */}
            <div className="absolute top-2 left-2 z-10 pointer-events-none">
                <span className="inline-block px-fib-8 py-1 bg-[#FFFFFF]/90 dark:bg-[#000000]/90 border border-[#E2E8F0] dark:border-[#12151C] text-[10px] font-mono font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] rounded-none shadow-none">
                    {tilesStatus.mode === 'GOOGLE_3D_TILES'
                        ? t(
                              'b2b_location.mode_google_3d',
                              'GOOGLE PHOTOREALISTIC 3D TILES'
                          )
                        : t(
                              'b2b_location.mode_sovereign_3d',
                              '[3D TILES: MODO SOBERANO LOCAL]'
                          )}
                </span>
            </div>

            {/* Controles planos de cámara 3D (esquina superior derecha, sin cajas ni texto redundante) */}
            <div className="absolute top-2 right-2 z-10 flex items-center gap-1 bg-[#FFFFFF]/85 dark:bg-[#000000]/85 border border-[#E2E8F0] dark:border-[#12151C] px-1 py-0.5 rounded-none shadow-none">
                <button
                    type="button"
                    onClick={handleRecenter}
                    title={t('b2b_location.recenter_3d_aria', 'Recentrar cámara 3D')}
                    aria-label={t('b2b_location.recenter_3d_aria', 'Recentrar cámara 3D')}
                    className={FLAT_ICON_BTN_CLASS}
                >
                    <span className="material-symbols-outlined text-[18px]">my_location</span>
                </button>
                <button
                    type="button"
                    onClick={handleZoomIn}
                    title={t('b2b_location.zoom_in_3d_aria', 'Acercar cámara 3D')}
                    aria-label={t('b2b_location.zoom_in_3d_aria', 'Acercar cámara 3D')}
                    className={FLAT_ICON_BTN_CLASS}
                >
                    <span className="material-symbols-outlined text-[18px]">zoom_in</span>
                </button>
                <button
                    type="button"
                    onClick={handleZoomOut}
                    title={t('b2b_location.zoom_out_3d_aria', 'Alejar cámara 3D')}
                    aria-label={t('b2b_location.zoom_out_3d_aria', 'Alejar cámara 3D')}
                    className={FLAT_ICON_BTN_CLASS}
                >
                    <span className="material-symbols-outlined text-[18px]">zoom_out</span>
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
                    className={`${FLAT_ICON_BTN_CLASS} ${isZenithal ? 'text-[#00AEEF]' : ''}`}
                >
                    <span className="material-symbols-outlined text-[18px]">view_in_ar</span>
                </button>
            </div>

            {/* Atribución de copyright exigida por Google Photorealistic 3D Tiles */}
            {tilesStatus.mode === 'GOOGLE_3D_TILES' && tilesStatus.copyrights.length > 0 && (
                <div className="absolute bottom-2 right-2 z-10 pointer-events-none max-w-[75%]">
                    <span className="inline-block px-fib-8 py-0.5 bg-[#FFFFFF]/90 dark:bg-[#000000]/90 border border-[#E2E8F0] dark:border-[#12151C] text-[9px] font-mono text-[#475569] dark:text-[#8A93A6] truncate rounded-none shadow-none">
                        {tilesStatus.copyrights.join(' · ')}
                    </span>
                </div>
            )}
        </div>
    );
};

export default SitePhotorealistic3DStage;
