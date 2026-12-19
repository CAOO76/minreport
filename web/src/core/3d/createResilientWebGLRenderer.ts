import * as THREE from 'three';

/**
 * Negociador resiliente de contexto WebGL2 para Three.js (cero imports DOM/geo a nivel de módulo).
 * Diseñado para hardware heredado (ej. NVIDIA GeForce GT 755M / Kepler 1 GB VRAM en macOS 15)
 * evitando contextos de sonda adicionales y degradando de forma determinista por tiers:
 *   1. HIGH_PERF     -> high-performance + MSAA + failIfMajorPerformanceCaveat: true  (DPR <= 2, 56 tiles)
 *   2. BALANCED_SW   -> default + MSAA + failIfMajorPerformanceCaveat: false         (DPR <= 1, 36 tiles)
 *   3. LOW_POWER_NO_AA -> low-power + sin MSAA + failIfMajorPerformanceCaveat: false (DPR <= 1, 28 tiles)
 */

export type WebGLRendererTier = 'HIGH_PERF' | 'BALANCED_SW' | 'LOW_POWER_NO_AA';

export type WebGLFailureReasonCode =
    | 'WEBGL2_DISABLED'
    | 'GPU_CONTEXT_LOST'
    | 'CONTROLS_INIT_FAILED';

export interface ResilientWebGLAttempt {
    tier: WebGLRendererTier;
    ok: boolean;
    error?: string;
    creationMessage?: string;
}

export interface ResilientWebGLResult {
    renderer: THREE.WebGLRenderer | null;
    canvas: HTMLCanvasElement | null;
    tier: WebGLRendererTier | null;
    maxDpr: number;
    recommendedMaxActiveTiles: number;
    reasonCode: WebGLFailureReasonCode | null;
    attempts: ResilientWebGLAttempt[];
    creationMessage: string | null;
}

export interface CreateResilientWebGLRendererOptions {
    alpha?: boolean;
    antialias?: boolean;
    preserveDrawingBuffer?: boolean;
    doc?: Document;
}

interface TierSpec {
    tier: WebGLRendererTier;
    attrs: WebGLContextAttributes;
    maxDpr: number;
    recommendedMaxActiveTiles: number;
}

function releaseFailedContextAndCanvas(
    canvas: HTMLCanvasElement,
    gl: WebGL2RenderingContext | null
): void {
    if (gl) {
        try {
            const loseCtx = gl.getExtension('WEBGL_lose_context');
            loseCtx?.loseContext();
        } catch {
            // No-op si la extensión no está disponible
        }
    }
    try {
        canvas.width = 0;
        canvas.height = 0;
    } catch {
        // No-op en entornos mock
    }
}

export function createResilientWebGLRenderer(
    options?: CreateResilientWebGLRendererOptions
): ResilientWebGLResult {
    const targetDoc =
        options?.doc ?? (typeof document !== 'undefined' ? document : null);

    if (!targetDoc) {
        return {
            renderer: null,
            canvas: null,
            tier: null,
            maxDpr: 1,
            recommendedMaxActiveTiles: 28,
            reasonCode: 'WEBGL2_DISABLED',
            attempts: [],
            creationMessage: null,
        };
    }

    const alpha = options?.alpha ?? true;
    const requestedAntialias = options?.antialias ?? true;
    const preserveDrawingBuffer = options?.preserveDrawingBuffer ?? false;

    const tierSpecs: TierSpec[] = [
        {
            tier: 'HIGH_PERF',
            attrs: {
                antialias: requestedAntialias,
                powerPreference: 'high-performance',
                alpha,
                depth: true,
                stencil: false,
                preserveDrawingBuffer,
                failIfMajorPerformanceCaveat: true,
            },
            maxDpr: 2,
            recommendedMaxActiveTiles: 56,
        },
        {
            tier: 'BALANCED_SW',
            attrs: {
                antialias: requestedAntialias,
                powerPreference: 'default',
                alpha,
                depth: true,
                stencil: false,
                preserveDrawingBuffer,
                failIfMajorPerformanceCaveat: false,
            },
            maxDpr: 1,
            recommendedMaxActiveTiles: 36,
        },
        {
            tier: 'LOW_POWER_NO_AA',
            attrs: {
                antialias: false,
                powerPreference: 'low-power',
                alpha,
                depth: true,
                stencil: false,
                preserveDrawingBuffer,
                failIfMajorPerformanceCaveat: false,
            },
            maxDpr: 1,
            recommendedMaxActiveTiles: 28,
        },
    ];

    const attempts: ResilientWebGLAttempt[] = [];
    let lastCreationMessage: string | null = null;

    for (const spec of tierSpecs) {
        const canvas = targetDoc.createElement('canvas');
        let capturedCreationMessage: string | undefined;

        const onCreationError = (ev: Event) => {
            const statusMessage = (ev as WebGLContextEvent).statusMessage;
            if (typeof statusMessage === 'string' && statusMessage.trim().length > 0) {
                capturedCreationMessage = statusMessage.trim();
                lastCreationMessage = capturedCreationMessage;
            }
        };

        canvas.addEventListener('webglcontextcreationerror', onCreationError);

        let gl: WebGL2RenderingContext | null = null;
        try {
            const rawCtx = canvas.getContext('webgl2', spec.attrs);
            gl = (rawCtx as WebGL2RenderingContext | null) ?? null;
        } catch (err) {
            canvas.removeEventListener('webglcontextcreationerror', onCreationError);
            releaseFailedContextAndCanvas(canvas, null);
            attempts.push({
                tier: spec.tier,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                creationMessage: capturedCreationMessage,
            });
            continue;
        }

        if (!gl) {
            canvas.removeEventListener('webglcontextcreationerror', onCreationError);
            releaseFailedContextAndCanvas(canvas, null);
            attempts.push({
                tier: spec.tier,
                ok: false,
                error: 'WEBGL2_CONTEXT_NULL',
                creationMessage: capturedCreationMessage,
            });
            continue;
        }

        try {
            const renderer = new THREE.WebGLRenderer({
                canvas,
                context: gl,
                antialias: spec.attrs.antialias,
                powerPreference: spec.attrs.powerPreference,
                alpha: spec.attrs.alpha,
                depth: spec.attrs.depth,
                stencil: spec.attrs.stencil,
                preserveDrawingBuffer: spec.attrs.preserveDrawingBuffer,
                failIfMajorPerformanceCaveat: spec.attrs.failIfMajorPerformanceCaveat,
            });
            canvas.removeEventListener('webglcontextcreationerror', onCreationError);
            attempts.push({
                tier: spec.tier,
                ok: true,
                creationMessage: capturedCreationMessage,
            });
            return {
                renderer,
                canvas,
                tier: spec.tier,
                maxDpr: spec.maxDpr,
                recommendedMaxActiveTiles: spec.recommendedMaxActiveTiles,
                reasonCode: null,
                attempts,
                creationMessage: capturedCreationMessage ?? null,
            };
        } catch (err) {
            canvas.removeEventListener('webglcontextcreationerror', onCreationError);
            releaseFailedContextAndCanvas(canvas, gl);
            attempts.push({
                tier: spec.tier,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                creationMessage: capturedCreationMessage,
            });
        }
    }

    return {
        renderer: null,
        canvas: null,
        tier: null,
        maxDpr: 1,
        recommendedMaxActiveTiles: 28,
        reasonCode: 'WEBGL2_DISABLED',
        attempts,
        creationMessage: lastCreationMessage,
    };
}
