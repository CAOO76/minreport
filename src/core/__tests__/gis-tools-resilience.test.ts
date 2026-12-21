import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import type { Request, Response } from 'express';
import * as secretsModule from '../../config/secrets';
import {
    clearGoogleMapTileResponseCache,
    getGoogleMapTileHandler,
} from '../../api/geo.controller';
import {
    isCriticalSiteGisFeature,
    SiteGisFeatureSchema,
    type SiteGisFeature,
} from '../../contracts/mining-projects.contracts';
import {
    bearingToCardinal,
    computeBearingDeg,
    computeElevationAndSlopeMetrics,
    computePolygonMetrics,
    computePolylineMetrics,
    decodeEncodedPolylineLatLng,
    decodeEncodedPolylineLngLat,
    destinationPoint,
    detectBlastRadiusCollisions,
    generateBlastRadiusRing,
    haversineDistanceM,
} from '../geo/gisMeasurementKernel';
import {
    generateSiteKmzBuffer,
    parseKmzOrKmlBuffer,
} from '../geo/kmzProcessor';
import { wgs84ToUtm } from '../geo/wgs84UtmProjection';

/**
 * MINREPORT — SUITE QA OLA 6: RESILIENCIA WEBGL, TILES 2D, KERNEL GIS, KMZ, CONTRATOS E I18N
 *
 * 100% determinista en memoria (sin red externa, sin emuladores ni mutación de datos):
 * 1. `createResilientWebGLRenderer` (escalera HIGH_PERF -> BALANCED_SW -> LOW_POWER_NO_AA,
 *    1 canvas/intento, captura webglcontextcreationerror, WEBGL_lose_context + width/height=0
 *    si WebGLRenderer lanza tras obtener gl, y retorno seguro sin excepciones cuando falla todo).
 * 2. `getGoogleMapTileHandler` (`z = 23` -> 400 ZOOM_OUT_OF_RANGE; upstream 404 -> 404
 *    TILE_NOT_FOUND / UPSTREAM_NO_COVERAGE + caché negativa sin repetir fetch).
 * 3. `gisMeasurementKernel.ts` + paridad byte-a-byte `src/` == `web/`.
 * 4. Contratos Zod (`SiteGisFeatureSchema`, `isCriticalSiteGisFeature`), `kmzProcessor.ts`
 *    round-trip con `gisFeatures` y auditoría estática de `b2b-projects.controller.ts` y `firestore.rules`.
 * 5. Auditoría estática UI / 3D / 2.5D / i18n (`SitePhotorealistic3DStage.tsx`,
 *    `StockpileTwin3D.tsx`, `SovereignGeoMap.tsx`, `FaenaLocationTab.tsx`, `coreMiningProjectsLocales.ts`).
 */

// ---------------------------------------------------------------------------
// Helpers locales
// ---------------------------------------------------------------------------

interface MockExpressResponse {
    statusCode: number;
    headers: Record<string, string>;
    jsonBody: any;
    rawBody: any;
    res: Response;
}

function createMockResponse(): MockExpressResponse {
    const state: MockExpressResponse = {
        statusCode: 200,
        headers: {},
        jsonBody: undefined,
        rawBody: undefined,
        res: null as any,
    };

    const res: any = {
        writableEnded: false,
        headersSent: false,
        on() {
            return res;
        },
        setHeader(name: string, value: string | number | string[]) {
            state.headers[name.toLowerCase()] = Array.isArray(value)
                ? value.join(', ')
                : String(value);
            return res;
        },
        status(code: number) {
            state.statusCode = code;
            return res;
        },
        json(body: any) {
            state.jsonBody = body;
            state.rawBody = body;
            res.writableEnded = true;
            res.headersSent = true;
            return res;
        },
        send(body: any) {
            state.rawBody = body;
            res.writableEnded = true;
            res.headersSent = true;
            return res;
        },
    };

    state.res = res as Response;
    return state;
}

function encodePolyline(points: Array<{ lat: number; lng: number }>): string {
    const encodeValue = (v: number): string => {
        let num = v < 0 ? ~(v << 1) : v << 1;
        let out = '';
        while (num >= 0x20) {
            out += String.fromCharCode((0x20 | (num & 0x1f)) + 63);
            num >>= 5;
        }
        out += String.fromCharCode(num + 63);
        return out;
    };

    let lastLat = 0;
    let lastLng = 0;
    let result = '';
    for (const pt of points) {
        const latE5 = Math.round(pt.lat * 1e5);
        const lngE5 = Math.round(pt.lng * 1e5);
        result += encodeValue(latE5 - lastLat);
        result += encodeValue(lngE5 - lastLng);
        lastLat = latE5;
        lastLng = lngE5;
    }
    return result;
}

interface LoadedRendererModule {
    createResilientWebGLRenderer: (options?: {
        alpha?: boolean;
        antialias?: boolean;
        preserveDrawingBuffer?: boolean;
        doc?: any;
    }) => {
        renderer: any;
        canvas: any;
        tier: 'HIGH_PERF' | 'BALANCED_SW' | 'LOW_POWER_NO_AA' | null;
        maxDpr: number;
        recommendedMaxActiveTiles: number;
        reasonCode: 'WEBGL2_DISABLED' | 'GPU_CONTEXT_LOST' | 'CONTROLS_INIT_FAILED' | null;
        attempts: Array<{
            tier: string;
            ok: boolean;
            error?: string;
            creationMessage?: string;
        }>;
        creationMessage: string | null;
    };
}

function loadCreateResilientWebGLRendererWithStub(
    rendererCtorImpl: (opts: any) => any
): LoadedRendererModule {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const targetPath = path.join(
        repoRoot,
        'web',
        'src',
        'core',
        '3d',
        'createResilientWebGLRenderer.ts'
    );

    const source = fs.readFileSync(targetPath, 'utf8');
    const transpiled = ts.transpileModule(source, {
        fileName: targetPath,
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2020,
            esModuleInterop: true,
        },
    });
    const fakeThree = {
        WebGLRenderer: function WebGLRenderer(this: any, opts: any) {
            return rendererCtorImpl(opts);
        },
    };
    const modExports: Record<string, any> = {};
    const modObj = { exports: modExports };
    const localRequire = (request: string) => {
        if (request === 'three') {
            return fakeThree;
        }
        return (Module as any)._load(request, module, false);
    };
    const wrapper = new Function(
        'require',
        'module',
        'exports',
        '__filename',
        '__dirname',
        transpiled.outputText
    );
    wrapper(localRequire, modObj, modExports, targetPath, path.dirname(targetPath));
    return modObj.exports as LoadedRendererModule;
}

interface MockCanvasRecord {
    width: number;
    height: number;
    attrsRequested: any;
    loseContextCalls: number;
    listeners: Map<string, Array<(ev: any) => void>>;
}

function createMockDocument(
    behavior: (
        attemptIndex: number,
        attrs: any,
        canvasRec: MockCanvasRecord,
        dispatchCreationError: (msg: string) => void
    ) => any
) {
    const canvases: MockCanvasRecord[] = [];
    let attemptCounter = 0;

    const doc = {
        createElement(tag: string) {
            assert.equal(tag, 'canvas', 'createResilientWebGLRenderer solo debe crear <canvas>.');
            const rec: MockCanvasRecord = {
                width: 300,
                height: 150,
                attrsRequested: null,
                loseContextCalls: 0,
                listeners: new Map(),
            };
            canvases.push(rec);

            const canvasEl = {
                get width() {
                    return rec.width;
                },
                set width(v: number) {
                    rec.width = v;
                },
                get height() {
                    return rec.height;
                },
                set height(v: number) {
                    rec.height = v;
                },
                addEventListener(type: string, fn: (ev: any) => void) {
                    const list = rec.listeners.get(type) ?? [];
                    list.push(fn);
                    rec.listeners.set(type, list);
                },
                removeEventListener(type: string, fn: (ev: any) => void) {
                    const list = rec.listeners.get(type);
                    if (!list) return;
                    rec.listeners.set(
                        type,
                        list.filter((item) => item !== fn)
                    );
                },
                getContext(kind: string, attrs: any) {
                    assert.equal(kind, 'webgl2', 'Debe solicitar contexto webgl2.');
                    rec.attrsRequested = attrs;
                    const idx = attemptCounter++;
                    const dispatchCreationError = (statusMessage: string) => {
                        const list = rec.listeners.get('webglcontextcreationerror') ?? [];
                        for (const fn of list) {
                            fn({ statusMessage });
                        }
                    };
                    return behavior(idx, attrs, rec, dispatchCreationError);
                },
            };

            return canvasEl;
        },
    };

    return { doc, canvases };
}

// ---------------------------------------------------------------------------
// 1. `createResilientWebGLRenderer`
// ---------------------------------------------------------------------------

function testCreateResilientWebGLRenderer(): void {
    // 1.1 Tier 1 (HIGH_PERF) OK
    {
        const { createResilientWebGLRenderer } = loadCreateResilientWebGLRendererWithStub(
            (opts) => ({ opts, tag: 'mock-renderer' })
        );
        const { doc, canvases } = createMockDocument((_idx, _attrs, rec) => ({
            getExtension(name: string) {
                if (name === 'WEBGL_lose_context') {
                    return { loseContext: () => rec.loseContextCalls++ };
                }
                return null;
            },
        }));

        const res = createResilientWebGLRenderer({ doc });
        assert.ok(res.renderer, 'HIGH_PERF debe devolver renderer.');
        assert.equal(res.tier, 'HIGH_PERF');
        assert.equal(res.maxDpr, 2);
        assert.equal(res.recommendedMaxActiveTiles, 56);
        assert.equal(res.reasonCode, null);
        assert.equal(canvases.length, 1, 'Debe usar exactamente 1 canvas cuando Tier 1 triunfa.');
        assert.equal(canvases[0].attrsRequested.powerPreference, 'high-performance');
        assert.equal(canvases[0].attrsRequested.failIfMajorPerformanceCaveat, true);
    }

    // 1.2 Tier 2 (BALANCED_SW) OK tras fallo en Tier 1
    {
        const { createResilientWebGLRenderer } = loadCreateResilientWebGLRendererWithStub(
            (opts) => ({ opts, tag: 'mock-renderer' })
        );
        const { doc, canvases } = createMockDocument((idx, _attrs, rec, emitErr) => {
            if (idx === 0) {
                emitErr('HIGH_PERF_CAVEAT_REJECTED');
                return null;
            }
            return {
                getExtension(name: string) {
                    if (name === 'WEBGL_lose_context') {
                        return { loseContext: () => rec.loseContextCalls++ };
                    }
                    return null;
                },
            };
        });

        const res = createResilientWebGLRenderer({ doc });
        assert.ok(res.renderer);
        assert.equal(res.tier, 'BALANCED_SW');
        assert.equal(res.maxDpr, 1);
        assert.equal(res.recommendedMaxActiveTiles, 36);
        assert.equal(res.attempts.length, 2);
        assert.equal(res.attempts[0].ok, false);
        assert.equal(res.attempts[0].creationMessage, 'HIGH_PERF_CAVEAT_REJECTED');
        assert.equal(res.attempts[1].ok, true);
        assert.equal(canvases.length, 2, 'Debe crear exactamente 1 canvas por intento.');
        assert.equal(canvases[0].width, 0, 'Canvas fallido debe liberarse (width = 0).');
        assert.equal(canvases[0].height, 0, 'Canvas fallido debe liberarse (height = 0).');
        assert.equal(canvases[1].attrsRequested.powerPreference, 'default');
        assert.equal(canvases[1].attrsRequested.failIfMajorPerformanceCaveat, false);
    }

    // 1.3 Tier 1 y Tier 2 fallan -> Tier 3 (LOW_POWER_NO_AA) triunfa
    {
        const { createResilientWebGLRenderer } = loadCreateResilientWebGLRendererWithStub(
            (opts) => ({ opts, tag: 'mock-renderer' })
        );
        const { doc, canvases } = createMockDocument((idx, _attrs, rec, emitErr) => {
            if (idx === 0) {
                emitErr('ERR_TIER_1');
                return null;
            }
            if (idx === 1) {
                emitErr('ERR_TIER_2');
                throw new Error('BALANCED_SW_BOOM');
            }
            return {
                getExtension(name: string) {
                    if (name === 'WEBGL_lose_context') {
                        return { loseContext: () => rec.loseContextCalls++ };
                    }
                    return null;
                },
            };
        });

        const res = createResilientWebGLRenderer({ doc });
        assert.ok(res.renderer);
        assert.equal(res.tier, 'LOW_POWER_NO_AA');
        assert.equal(res.maxDpr, 1);
        assert.equal(res.recommendedMaxActiveTiles, 28);
        assert.equal(res.reasonCode, null);
        assert.equal(canvases.length, 3, 'Debe crear exactamente 1 canvas por intento.');
        assert.equal(res.attempts[0].creationMessage, 'ERR_TIER_1');
        assert.equal(res.attempts[1].creationMessage, 'ERR_TIER_2');
        assert.equal(res.attempts[1].error, 'BALANCED_SW_BOOM');
        assert.equal(canvases[2].attrsRequested.antialias, false);
        assert.equal(canvases[2].attrsRequested.powerPreference, 'low-power');
        assert.equal(canvases[2].attrsRequested.failIfMajorPerformanceCaveat, false);
        assert.equal(canvases[0].listeners.get('webglcontextcreationerror')?.length ?? 0, 0);
        assert.equal(canvases[1].listeners.get('webglcontextcreationerror')?.length ?? 0, 0);
        assert.equal(canvases[2].listeners.get('webglcontextcreationerror')?.length ?? 0, 0);
    }

    // 1.4 new THREE.WebGLRenderer lanza tras obtener gl -> WEBGL_lose_context.loseContext() + width=0/height=0
    {
        let ctorCalls = 0;
        const { createResilientWebGLRenderer } = loadCreateResilientWebGLRendererWithStub(
            () => {
                ctorCalls++;
                throw new Error('THREE_RENDERER_INIT_FAIL');
            }
        );
        const { doc, canvases } = createMockDocument((_idx, _attrs, rec, emitErr) => {
            emitErr('CONTEXT_ERR_ON_CTOR');
            return {
                getExtension(name: string) {
                    if (name === 'WEBGL_lose_context') {
                        return { loseContext: () => rec.loseContextCalls++ };
                    }
                    return null;
                },
            };
        });

        const res = createResilientWebGLRenderer({ doc });
        assert.equal(ctorCalls, 3);
        assert.equal(res.renderer, null);
        assert.equal(res.canvas, null);
        assert.equal(res.tier, null);
        assert.equal(res.reasonCode, 'WEBGL2_DISABLED');
        assert.equal(res.attempts.length, 3);
        assert.equal(res.creationMessage, 'CONTEXT_ERR_ON_CTOR');
        for (const rec of canvases) {
            assert.equal(
                rec.loseContextCalls,
                1,
                'Debe invocar WEBGL_lose_context.loseContext() tras fallo de constructor.'
            );
            assert.equal(rec.width, 0, 'Debe fijar canvas.width = 0 tras fallo.');
            assert.equal(rec.height, 0, 'Debe fijar canvas.height = 0 tras fallo.');
        }
    }

    // 1.5 Todos los tiers fallan y `doc: undefined` sin lanzar excepciones
    {
        const { createResilientWebGLRenderer } = loadCreateResilientWebGLRendererWithStub(
            () => ({})
        );
        const noDocRes = createResilientWebGLRenderer({ doc: undefined });
        assert.equal(noDocRes.renderer, null);
        assert.equal(noDocRes.reasonCode, 'WEBGL2_DISABLED');
        assert.equal(noDocRes.attempts.length, 0);

        const { doc } = createMockDocument(() => null);
        const allFailRes = createResilientWebGLRenderer({ doc });
        assert.equal(allFailRes.renderer, null);
        assert.equal(allFailRes.reasonCode, 'WEBGL2_DISABLED');
        assert.equal(allFailRes.attempts.length, 3);
    }

    console.log('PASS: [1/5] createResilientWebGLRenderer (escalera 3 tiers, limpieza GPU y fallback)');
}

// ---------------------------------------------------------------------------
// 2. `getGoogleMapTileHandler` (z=23 -> 400; upstream 404 -> 404 + caché negativa)
// ---------------------------------------------------------------------------

async function testGoogleMapTileHandlerResilience(): Promise<void> {
    clearGoogleMapTileResponseCache();
    const originalFetch = globalThis.fetch;
    const originalResolveKey = secretsModule.resolveGoogleMapsApiKey;
    const originalGetServerKey = (secretsModule as any).getGoogleMapsServerKey;

    let sessionFetches = 0;
    let tileFetches = 0;

    try {
        Object.defineProperty(secretsModule, 'resolveGoogleMapsApiKey', {
            configurable: true,
            value: async () => 'test-dummy-map-key',
        });
        if (originalGetServerKey) {
            (secretsModule as any).getGoogleMapsServerKey = async () => 'test-dummy-map-key';
        }

        globalThis.fetch = (async (input: string | URL | Request): Promise<globalThis.Response> => {
            const urlStr = String(input);
            if (urlStr.includes('/v1/createSession')) {
                sessionFetches++;
                return new Response(
                    JSON.stringify({
                        session: 'sess_qa_ola6_neg_cache',
                        expiry: String(Math.floor(Date.now() / 1000) + 3600),
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                );
            }
            if (urlStr.includes('/v1/2dtiles/21/639000/1189000')) {
                tileFetches++;
                return new Response('No coverage', { status: 404 });
            }
            throw new Error(`Unexpected fetch URL in QA test: ${urlStr}`);
        }) as typeof globalThis.fetch;

        // 2.1 z = 23 (> 22) -> HTTP 400 ZOOM_OUT_OF_RANGE sin llamar fetch
        {
            const req = Object.assign(new EventEmitter(), {
                params: { z: '23', x: '0', y: '0' },
                query: { layer: 'satellite' },
                aborted: false,
            }) as unknown as Request;
            const mockRes = createMockResponse();
            await getGoogleMapTileHandler(req, mockRes.res);
            assert.equal(mockRes.statusCode, 400);
            assert.deepEqual(mockRes.jsonBody, { error: 'ZOOM_OUT_OF_RANGE' });
            assert.equal(tileFetches, 0, 'z=23 no debe consultar upstream.');
        }

        // 2.2 upstream 404 -> HTTP 404 TILE_NOT_FOUND / UPSTREAM_NO_COVERAGE (NO 503)
        {
            const req1 = Object.assign(new EventEmitter(), {
                params: { z: '21', x: '639000', y: '1189000' },
                query: { layer: 'satellite' },
                aborted: false,
            }) as unknown as Request;
            const mockRes1 = createMockResponse();
            await getGoogleMapTileHandler(req1, mockRes1.res);
            assert.equal(mockRes1.statusCode, 404, 'Upstream 404 debe devolver 404, no 503.');
            assert.deepEqual(mockRes1.jsonBody, {
                error: 'TILE_NOT_FOUND',
                code: 'UPSTREAM_NO_COVERAGE',
            });
            assert.equal(tileFetches, 1);

            // Segunda llamada idéntica -> hit caché negativa sin repetir fetch
            const req2 = Object.assign(new EventEmitter(), {
                params: { z: '21', x: '639000', y: '1189000' },
                query: { layer: 'satellite' },
                aborted: false,
            }) as unknown as Request;
            const mockRes2 = createMockResponse();
            await getGoogleMapTileHandler(req2, mockRes2.res);
            assert.equal(mockRes2.statusCode, 404);
            assert.deepEqual(mockRes2.jsonBody, {
                error: 'TILE_NOT_FOUND',
                code: 'UPSTREAM_NO_COVERAGE',
            });
            assert.equal(tileFetches, 1, 'Segunda llamada debe usar caché negativa sin repetir fetch.');
            assert.ok(sessionFetches >= 1);
        }
    } finally {
        clearGoogleMapTileResponseCache();
        globalThis.fetch = originalFetch;
        Object.defineProperty(secretsModule, 'resolveGoogleMapsApiKey', {
            configurable: true,
            value: originalResolveKey,
        });
        if (originalGetServerKey) {
            (secretsModule as any).getGoogleMapsServerKey = originalGetServerKey;
        }
    }

    console.log('PASS: [2/5] getGoogleMapTileHandler (z>22 -> 400, upstream 404 -> 404 + caché negativa)');
}

// ---------------------------------------------------------------------------
// 3. `gisMeasurementKernel.ts` + paridad byte-a-byte `src/` == `web/`
// ---------------------------------------------------------------------------

function testGisMeasurementKernelAndSync(): void {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');

    // 3.1 Paridad byte-a-byte de los 3 pares sincronizados
    const syncedPairs: Array<[string, string]> = [
        ['src/core/geo/wgs84UtmProjection.ts', 'web/src/core/geo/wgs84UtmProjection.ts'],
        ['src/core/geo/gisMeasurementKernel.ts', 'web/src/core/geo/gisMeasurementKernel.ts'],
        ['src/contracts/mining-projects.contracts.ts', 'web/src/contracts/mining-projects.contracts.ts'],
    ];
    for (const [srcRel, webRel] of syncedPairs) {
        const srcBuf = fs.readFileSync(path.join(repoRoot, srcRel));
        const webBuf = fs.readFileSync(path.join(repoRoot, webRel));
        assert.ok(
            srcBuf.equals(webBuf),
            `Desincronización byte-a-byte entre ${srcRel} y ${webRel}.`
        );
    }

    // 3.2 Distancia multi-tramo UTM mismo huso vs. Haversine entre husos 18 y 19
    const p0 = { lat: -27.3668, lng: -70.3322 }; // Huso 19S (Copiapó)
    const p1 = destinationPoint(p0, 90, 200);
    const p2 = destinationPoint(p1, 0, 150);
    const sameZone = computePolylineMetrics([p0, p1, p2]);
    assert.equal(sameZone.sameUtmZone, true);
    assert.equal(sameZone.method, 'UTM_PLANAR');
    assert.equal(sameZone.utmZone, 19);
    assert.equal(sameZone.epsg, 'EPSG:32719');
    assert.ok(
        Math.abs(sameZone.distanceM - 350) < 2,
        `Distancia multi-tramo esperada ~350 m, obtenida ${sameZone.distanceM}`
    );
    assert.equal(sameZone.segmentDistancesM.length, 2);
    assert.equal(sameZone.segmentBearingsDeg.length, 2);
    assert.ok(sameZone.bearingDeg >= 0 && sameZone.bearingDeg < 360);

    // Cruce huso 18S (-72.5°) <-> huso 19S (-71.5°)
    const z18 = { lat: -27.3668, lng: -72.5 };
    const z19 = { lat: -27.3668, lng: -71.5 };
    assert.equal(wgs84ToUtm(z18.lat, z18.lng).zone, 18);
    assert.equal(wgs84ToUtm(z19.lat, z19.lng).zone, 19);
    const crossZone = computePolylineMetrics([z18, z19]);
    assert.equal(crossZone.sameUtmZone, false);
    assert.equal(crossZone.method, 'HAVERSINE_FALLBACK');
    assert.equal(crossZone.utmZone, null);
    assert.ok(Math.abs(crossZone.distanceM - haversineDistanceM(z18, z19)) < 0.05);

    // 3.3 Rumbo 0..360 y 8 cardinales (N, NE, E, SE, S, SO, O, NO)
    const expectedCardinals: Array<[number, string]> = [
        [0, 'N'],
        [45, 'NE'],
        [90, 'E'],
        [135, 'SE'],
        [180, 'S'],
        [225, 'SO'],
        [270, 'O'],
        [315, 'NO'],
    ];
    for (const [deg, card] of expectedCardinals) {
        assert.equal(bearingToCardinal(deg), card, `Rumbo ${deg}° debe mapear a ${card}`);
        const dest = destinationPoint(p0, deg, 500);
        const computed = computeBearingDeg(p0, dest);
        assert.ok(computed >= 0 && computed < 360);
        assert.equal(bearingToCardinal(computed), card);
    }

    // 3.4 Elevación, pendientes y alertas (>12%, >15%, >38°)
    const elevMetrics = computeElevationAndSlopeMetrics([
        { lat: p0.lat, lng: p0.lng, distM: 0, elevationM: 1000 },
        { lat: p0.lat, lng: p0.lng, distM: 100, elevationM: 1013 }, // +13% -> rampAlert
        { lat: p0.lat, lng: p0.lng, distM: 200, elevationM: 1029 }, // +16% -> rampCriticalAlert
        { lat: p0.lat, lng: p0.lng, distM: 250, elevationM: 985 }, // -88% -> ~41.3° -> slopeAlert
    ]);
    assert.equal(elevMetrics.elevationGainM, 29);
    assert.equal(elevMetrics.elevationLossM, 44);
    assert.equal(elevMetrics.rampAlert, true);
    assert.equal(elevMetrics.rampCriticalAlert, true);
    assert.equal(elevMetrics.slopeAlert, true);
    assert.equal(elevMetrics.segmentGrades[0].rampAlert, true);
    assert.equal(elevMetrics.segmentGrades[0].rampCriticalAlert, false);
    assert.equal(elevMetrics.segmentGrades[1].rampCriticalAlert, true);
    assert.equal(elevMetrics.segmentGrades[2].slopeAlert, true);

    // Nominal (sin alertas)
    const nominalElev = computeElevationAndSlopeMetrics([
        { lat: p0.lat, lng: p0.lng, distM: 0, elevationM: 1000 },
        { lat: p0.lat, lng: p0.lng, distM: 100, elevationM: 1008 }, // +8%
    ]);
    assert.equal(nominalElev.rampAlert, false);
    assert.equal(nominalElev.rampCriticalAlert, false);
    assert.equal(nominalElev.slopeAlert, false);

    // 3.5 Polígono cuadrado 100 m × 100 m ≈ 10.000 m² (1,0 ha), perímetro ≈ 400 m
    const sq0 = p0;
    const sq1 = destinationPoint(sq0, 90, 100);
    const sq2 = destinationPoint(sq1, 180, 100);
    const sq3 = destinationPoint(sq0, 180, 100);
    const polyMetrics = computePolygonMetrics([sq0, sq1, sq2, sq3]);
    assert.equal(polyMetrics.method, 'UTM_SHOELACE');
    assert.ok(
        Math.abs(polyMetrics.areaM2 - 10_000) < 120,
        `Área esperada ~10000 m², obtenida ${polyMetrics.areaM2}`
    );
    assert.ok(
        Math.abs(polyMetrics.areaHa - 1.0) < 0.02,
        `Área esperada ~1.0 ha, obtenida ${polyMetrics.areaHa}`
    );
    assert.ok(
        Math.abs(polyMetrics.perimeterM - 400) < 2.5,
        `Perímetro esperado ~400 m, obtenido ${polyMetrics.perimeterM}`
    );

    // 3.6 Radio de tronadura 300 m / 500 m y colisiones críticas
    const ring300 = generateBlastRadiusRing(p0, 300, 64);
    const ring500 = generateBlastRadiusRing(p0, 500, 64);
    assert.equal(ring300.ring.length, 65, 'Ring cerrado debe tener segments + 1 vértices.');
    assert.deepEqual(ring300.ring[0], ring300.ring[64]);
    assert.equal(ring500.ring.length, 65);
    assert.ok(Math.abs(ring300.areaM2 - Math.PI * 300 * 300) < 1);
    assert.ok(Math.abs(ring500.perimeterM - 2 * Math.PI * 500) < 1);

    const wpPolvorinIn = destinationPoint(p0, 45, 220);
    const wpAccesoIn = destinationPoint(p0, 180, 290);
    const wpZonaSegIn = destinationPoint(p0, 270, 420);
    const wpPolvorinOut = destinationPoint(p0, 90, 650);
    const wpAcopioIn = destinationPoint(p0, 0, 50); // No es categoría de colisión crítica

    const collisions300 = detectBlastRadiusCollisions(p0, 300, [
        { id: 'wp1', name: 'Polvorín Norte', category: 'POLVORIN', ...wpPolvorinIn },
        { id: 'wp2', name: 'Garita Acceso', category: 'ACCESO', ...wpAccesoIn },
        { id: 'wp3', name: 'Zona Segura Sur', category: 'ZONA_SEGURIDAD', ...wpZonaSegIn },
        { id: 'wp4', name: 'Polvorín Lejano', category: 'POLVORIN', ...wpPolvorinOut },
        { id: 'wp5', name: 'Acopio Óxidos', category: 'ACOPIO', ...wpAcopioIn },
    ]);
    assert.deepEqual(
        collisions300.map((c) => c.id),
        ['wp1', 'wp2'],
        'En 300 m deben colisionar POLVORIN y ACCESO internos, excluyendo ZONA_SEGURIDAD a 420 m y ACOPIO.'
    );

    const collisions500 = detectBlastRadiusCollisions(p0, 500, [
        { id: 'wp1', name: 'Polvorín Norte', category: 'POLVORIN', ...wpPolvorinIn },
        { id: 'wp2', name: 'Garita Acceso', category: 'ACCESO', ...wpAccesoIn },
        { id: 'wp3', name: 'Zona Segura Sur', category: 'ZONA_SEGURIDAD', ...wpZonaSegIn },
        { id: 'wp4', name: 'Polvorín Lejano', category: 'POLVORIN', ...wpPolvorinOut },
    ]);
    assert.deepEqual(
        collisions500.map((c) => c.id),
        ['wp1', 'wp2', 'wp3'],
        'En 500 m debe incluirse ZONA_SEGURIDAD (420 m) y excluir POLVORIN a 650 m.'
    );

    // 3.7 decodeEncodedPolylineLatLng vs decodeEncodedPolylineLngLat
    const samplePts = [
        { lat: -27.3668, lng: -70.3322 },
        { lat: -27.3612, lng: -70.3204 },
        { lat: -27.3501, lng: -70.3105 },
    ];
    const encoded = encodePolyline(samplePts);
    const asLatLng = decodeEncodedPolylineLatLng(encoded);
    const asLngLat = decodeEncodedPolylineLngLat(encoded);
    assert.equal(asLatLng.length, samplePts.length);
    assert.equal(asLngLat.length, samplePts.length);
    for (let i = 0; i < samplePts.length; i++) {
        assert.ok(Math.abs(asLatLng[i].lat - samplePts[i].lat) < 1e-5);
        assert.ok(Math.abs(asLatLng[i].lng - samplePts[i].lng) < 1e-5);
        assert.equal(asLngLat[i][0], asLatLng[i].lng, 'Orden RFC 7946 [lng, lat] requerido.');
        assert.equal(asLngLat[i][1], asLatLng[i].lat, 'Orden RFC 7946 [lng, lat] requerido.');
    }

    console.log('PASS: [3/5] gisMeasurementKernel.ts y paridad byte-a-byte src/ == web/');
}

// ---------------------------------------------------------------------------
// 4. Contratos Zod, KMZ round-trip y auditoría estática Backend / Rules
// ---------------------------------------------------------------------------

function testContractsKmzAndSecurity(): void {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const nowIso = '2026-12-19T12:00:00.000Z';

    // 4.1 isCriticalSiteGisFeature
    assert.equal(isCriticalSiteGisFeature('BLAST_RADIUS', null), true);
    assert.equal(isCriticalSiteGisFeature('WAYPOINT', 'POLVORIN'), true);
    assert.equal(isCriticalSiteGisFeature('WAYPOINT', 'ZONA_SEGURIDAD'), true);
    assert.equal(isCriticalSiteGisFeature('WAYPOINT', 'ACOPIO'), false);
    assert.equal(isCriticalSiteGisFeature('WAYPOINT', 'BOCAMINA'), false);
    assert.equal(isCriticalSiteGisFeature('FREE_TRACK', null), false);
    assert.equal(isCriticalSiteGisFeature('ROAD_ROUTE', null), false);
    assert.equal(isCriticalSiteGisFeature('POLYGON', null), false);

    // 4.2 SiteGisFeatureSchema válido
    const featBlast: SiteGisFeature = SiteGisFeatureSchema.parse({
        id: 'feat_blast_01',
        projectId: 'proj_atacama_01',
        tenantId: 'acc_atacama',
        kind: 'BLAST_RADIUS',
        name: 'Tronadura Banco 42',
        category: null,
        radiusM: 300,
        vertices: [{ lat: -27.3668, lng: -70.3322, altM: 1240 }],
        metrics: { areaM2: 282743.34, areaHa: 28.2743, perimeterM: 1884.96 },
        source: 'MANUAL',
        createdByUid: 'uid_ops_1',
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
    });
    const featRoute: SiteGisFeature = SiteGisFeatureSchema.parse({
        id: 'feat_route_01',
        projectId: 'proj_atacama_01',
        tenantId: 'acc_atacama',
        kind: 'ROAD_ROUTE',
        name: 'Acceso Camión Tolva',
        vertices: [
            { lat: -27.3668, lng: -70.3322 },
            { lat: -27.3612, lng: -70.3204 },
        ],
        encodedPolyline: encodePolyline([
            { lat: -27.3668, lng: -70.3322 },
            { lat: -27.3612, lng: -70.3204 },
        ]),
        metrics: { distanceM: 1320.5, durationMin: 6 },
        source: 'GOOGLE_ROUTES',
        createdByUid: 'uid_ops_1',
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
    });

    // 4.3 generateSiteKmzBuffer con gisFeatures + round-trip parseKmzOrKmlBuffer
    const kmzBuf = generateSiteKmzBuffer({
        projectName: 'Faena Cerro Cobre',
        projectId: 'proj_atacama_01',
        coordinates: { lat: -27.3668, lng: -70.3322 },
        gisFeatures: [featBlast, featRoute],
    });
    assert.ok(Buffer.isBuffer(kmzBuf) && kmzBuf.length > 0);
    const parsedKmz = parseKmzOrKmlBuffer(kmzBuf);
    assert.equal(parsedKmz.sourceFormat, 'KMZ');
    assert.ok(parsedKmz.featureCount >= 3, 'Debe incluir faena + capas operacionales en KMZ.');

    const kmzProcSrc = fs.readFileSync(
        path.join(repoRoot, 'src/core/geo/kmzProcessor.ts'),
        'utf8'
    );
    assert.ok(
        kmzProcSrc.includes("'<Folder>', '<name>Capas Operacionales de Faena</name>'"),
        'kmzProcessor.ts debe crear carpeta Capas Operacionales de Faena.'
    );
    assert.ok(
        kmzProcSrc.includes('ff4683c6') && kmzProcSrc.includes('ffefae00'),
        'kmzProcessor.ts debe usar estilos oficiales KML ff4683c6 y ffefae00.'
    );

    // 4.4 Auditoría estática de `b2b-projects.controller.ts` (+ submódulos) y `firestore.rules`
    const b2bModulesDir = path.join(repoRoot, 'src/api/b2b-projects');
    const b2bModuleFiles = fs.existsSync(b2bModulesDir)
        ? fs
              .readdirSync(b2bModulesDir)
              .filter((f) => f.endsWith('.ts'))
              .sort()
              .map((f) => path.join(b2bModulesDir, f))
        : [];
    const b2bCtrlSrc = [
        path.join(repoRoot, 'src/api/b2b-projects.controller.ts'),
        ...b2bModuleFiles,
    ]
        .map((fp) => fs.readFileSync(fp, 'utf8'))
        .join('\n');
    assert.ok(b2bCtrlSrc.includes('function canMutateOperationalGis('));
    assert.ok(b2bCtrlSrc.includes("actionType: 'GIS_FEATURE_CRITICAL'"));
    assert.ok(b2bCtrlSrc.includes('summarizeGisMetricsForAudit'));

    // Verificar que los bloques AuditLedger.record de gis_features no incluyan coordenadas crudas
    const auditMatches = b2bCtrlSrc.match(
        /targetEntity:\s*`project_profiles\/\$\{projectId\}\/gis_features\/\$\{featureId\}`[\s\S]{0,1200}?\}\);/g
    );
    assert.ok(
        auditMatches && auditMatches.length === 3,
        `Se esperan 3 registros AuditLedger para gis_features (create/update/delete); encontrados ${auditMatches?.length ?? 0}.`
    );
    for (const block of auditMatches) {
        assert.equal(
            /\b(?:lat|lng|vertices|encodedPolyline)\s*:/.test(block),
            false,
            `AuditLedger de gis_features NO debe registrar coordenadas crudas:\n${block}`
        );
    }

    const rulesSrc = fs.readFileSync(path.join(repoRoot, 'firestore.rules'), 'utf8');
    const gisRuleMatch = rulesSrc.match(
        /match\s+\/gis_features\/\{featureId\}\s*\{[\s\S]{0,260}\}/
    );
    assert.ok(gisRuleMatch, 'firestore.rules debe declarar match /gis_features/{featureId}.');
    assert.ok(
        /allow\s+write:\s*if\s+false;/.test(gisRuleMatch[0]),
        'gis_features debe ser 100% Server-Only (allow write: if false;).'
    );

    console.log('PASS: [4/5] Contratos Zod, KMZ round-trip y seguridad backend/rules');
}

// ---------------------------------------------------------------------------
// 5. Auditoría estática UI / 3D / 2.5D / i18n
// ---------------------------------------------------------------------------

function testStaticUi3DAndI18nAudit(): void {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');

    // 5.1 SitePhotorealistic3DStage.tsx
    const stageSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/geo/SitePhotorealistic3DStage.tsx'),
        'utf8'
    );
    for (const token of [
        'if (!renderer)',
        '!webglUnavailable',
        'SiteSovereign25DStageLazy',
        'controls.minDistance = 15',
        'updateViewFocus',
        'StrictMode',
        'forceContextLoss()',
        'renderer.dispose()',
        'controls.dispose()',
        "'webglcontextlost'",
        "'webglcontextrestored'",
        "'dblclick'",
        'controls.listenToKeyEvents(window)',
        'controls.stopListenToKeyEvents()',
        'bg-[#FFFFFF]/85 dark:bg-[#000000]/85',
        'onFallbackTo2D',
        '>map<',
    ]) {
        assert.ok(
            stageSrc.includes(token),
            `SitePhotorealistic3DStage.tsx debe preservar literal: ${token}`
        );
    }
    assert.ok(
        /tilesStatus\.mode\s*===\s*'GOOGLE_3D_TILES'\s*&&\s*!webglUnavailable/.test(stageSrc),
        'El bloque de copyright debe estar condicionado a !webglUnavailable.'
    );

    // 5.2 StockpileTwin3D.tsx
    const twinSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/modules/geolapp/components/StockpileTwin3D.tsx'),
        'utf8'
    );
    for (const token of [
        'createResilientWebGLRenderer',
        "webglDiagCode === 'WEBGL2_DISABLED'",
        "'webglcontextlost'",
        'webglUnavailable',
    ]) {
        assert.ok(
            twinSrc.includes(token),
            `StockpileTwin3D.tsx debe preservar literal: ${token}`
        );
    }
    assert.ok(
        twinSrc.indexOf("if (webglUnavailable && webglDiagCode === 'WEBGL2_DISABLED')") <
            twinSrc.indexOf('resolveStockpileMeshBinary(cleanUrl)'),
        'StockpileTwin3D.tsx debe verificar disponibilidad WebGL antes de descargar .glb.'
    );
    assert.ok(
        /webglUnavailable\s*\?\s*webglDiagCode\s*\?\?\s*'WEBGL2_DISABLED'\s*:\s*t\('twin3d\.no_model_3d'/.test(
            twinSrc
        ),
        'StockpileTwin3D.tsx no debe mostrar falso SIN MODELO 3D cuando webglUnavailable es true.'
    );

    // 5.3 SovereignGeoMap.tsx
    const mapSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/geo/SovereignGeoMap.tsx'),
        'utf8'
    );
    for (const token of [
        'MAX_NATIVE_ZOOM = 21',
        'MAX_ZOOM = 22.5',
        'TILE_CACHE_MAX_ENTRIES = 256',
        'permanentMissing',
        'zoomAbortMapRef',
        'applyAnchoredZoom',
        'showUtmGrid',
    ]) {
        assert.ok(
            mapSrc.includes(token),
            `SovereignGeoMap.tsx debe contener: ${token}`
        );
    }

    // 5.4 FaenaLocationTab.tsx + coreMiningProjectsLocales.ts
    const faenaLocSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaLocationTab.tsx'),
        'utf8'
    );
    const localesSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/locales/coreMiningProjectsLocales.ts'),
        'utf8'
    );

    assert.equal(
        (localesSrc.match(/webgl_unavailable:/g) || []).length,
        3,
        'coreMiningProjectsLocales.ts debe tener exactamente 3 webgl_unavailable:.'
    );
    assert.equal(
        (localesSrc.match(/switch_to_2d_aria:/g) || []).length,
        3,
        'coreMiningProjectsLocales.ts debe tener exactamente 3 switch_to_2d_aria:.'
    );

    const staticKeys = Array.from(
        new Set(
            (faenaLocSrc.match(/b2b_location\.([a-zA-Z0-9_]+)/g) || [])
                .map((k) => k.slice('b2b_location.'.length))
                .filter((k) => !k.endsWith('_'))
        )
    );
    const wpCatKeys = [
        'BOCAMINA',
        'ACOPIO',
        'BOTADERO',
        'POLVORIN',
        'ZONA_SEGURIDAD',
        'ACCESO',
        'PLANTA',
    ].map((c) => `wp_cat_${c}`);
    const requiredKeys = Array.from(new Set([...staticKeys, ...wpCatKeys]));

    const langChunks = localesSrc.split(/\n {4}(es|en|pt):\s*\{/);
    const dicts: Record<string, Set<string>> = {};
    for (let i = 1; i < langChunks.length; i += 2) {
        const lang = langChunks[i];
        const body = langChunks[i + 1] || '';
        const blockMatch = body.match(/b2b_location:\s*\{([\s\S]*?)\n {8}\},/);
        assert.ok(blockMatch, `Falta bloque b2b_location en idioma ${lang}.`);
        const keys = new Set<string>();
        for (const km of blockMatch[1].matchAll(/^\s+([a-zA-Z0-9_]+):/gm)) {
            keys.add(km[1]);
        }
        dicts[lang] = keys;
    }

    for (const lang of ['es', 'en', 'pt']) {
        assert.ok(dicts[lang], `Idioma ${lang} ausente en coreMiningProjectsLocales.ts.`);
        const missing = requiredKeys.filter((k) => !dicts[lang].has(k));
        assert.deepEqual(
            missing,
            [],
            `Faltan claves b2b_location.* en idioma ${lang}: ${missing.join(', ')}`
        );
    }

    const forbiddenRegex =
        /\b(?:IA|AI|CAS|HITL)\b|DIGIRIENDO|EXTRAYENDO|ORIG:|\[Desarrollo pendiente\]/g;
    assert.deepEqual(
        localesSrc.match(forbiddenRegex) || [],
        [],
        'coreMiningProjectsLocales.ts no debe contener términos prohibidos de UI.'
    );
    assert.deepEqual(
        faenaLocSrc.match(forbiddenRegex) || [],
        [],
        'FaenaLocationTab.tsx no debe contener términos prohibidos de UI.'
    );

    console.log('PASS: [5/5] Auditoría estática UI / 3D / 2.5D / i18n (0 claves faltantes, 0 prohibidas)');
}

// ---------------------------------------------------------------------------
// Ejecución principal
// ---------------------------------------------------------------------------

async function runAll(): Promise<void> {
    testCreateResilientWebGLRenderer();
    await testGoogleMapTileHandlerResilience();
    testGisMeasurementKernelAndSync();
    testContractsKmzAndSecurity();
    testStaticUi3DAndI18nAudit();

    console.log(
        '[OK] Suite gis-tools-resilience: 5/5 bloques pasaron 100% en verde.'
    );
}

runAll().catch((err) => {
    console.error('[FAIL] Suite gis-tools-resilience:', err);
    process.exit(1);
});
