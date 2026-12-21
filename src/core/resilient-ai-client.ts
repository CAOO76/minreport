import { createHash } from 'crypto';
import { GoogleGenAI, ThinkingLevel as GenAIThinkingLevel, Type } from '@google/genai';
import { z } from 'zod';
import { env } from '../config/env';
import { db } from '../config/firebase';
import {
    resolveActiveGeminiKeyProfile,
    resolveGeminiApiKey,
    type GeminiKeyProfile,
} from '../config/secrets';
import { CasStorageService } from './media/CasStorageService';
import { MediaDigestorServer } from './media/MediaDigestorServer';
import { ConfidentialityAirlockService } from './privacy/ConfidentialityAirlockService';
import { computeThirtyDayTtlTimestamp } from './retention-policy';
import { TenantMetricsService } from '../services/tenant-metrics.service';
import {
    AIDecisionRequestSchema,
    DecisionQuestionSchema,
    type AIDecisionAnswer,
    type AIDecisionMediaPart,
    type AIDecisionRequest,
    type AIDecisionResponse,
    type AIDecisionUsage,
    type ChoiceDecisionAnswer,
    type DecisionQuestion,
    type NoulDecisionAnswer,
    type ScoreDecisionAnswer,
} from '../contracts/ai-decisions.contracts';

export {
    Type,
    AIDecisionRequestSchema,
    DecisionQuestionSchema,
    type AIDecisionAnswer,
    type AIDecisionMediaPart,
    type AIDecisionRequest,
    type AIDecisionResponse,
    type AIDecisionUsage,
    type ChoiceDecisionAnswer,
    type DecisionQuestion,
    type NoulDecisionAnswer,
    type ScoreDecisionAnswer,
};

/**
 * ENJAMBRE GEMINI AI v2.0 — CLIENTE RESILIENTE CENTRALIZADO (Capa 4 MINREPORT)
 *
 * Cumplimiento estricto GEMINI.md:
 * 1. Prohibidas respuestas simuladas o datos inventados (Fail-Closed).
 * 2. Enjambre jerárquico vigente (Gemini 3.x):
 *    - Primario (Pro): gemini-3.1-pro-preview
 *    - Secundario (Flash): gemini-3-flash-preview
 *    - Ancla HA (Flash-Lite): gemini-3.1-flash-lite-preview
 * 3. Retroceso exponencial invariante con jitter:
 *    D(n) = min(32s, 2.0s * 2^n) + jitter(0, 1s)
 * 4. Soporte nativo de Grounding Web (googleSearch, urlContext, codeExecution),
 *    Salidas Estructuradas (responseSchema + Zod), Multimodalidad (fileData GCS / inlineData)
 *    y Generación Vectorial/Técnica (Imagen 4.0 / 3.0).
 * 5. Inyección continua de entrenamiento curado en `pilot_feedback` (APPLIED_TO_AI).
 */

export type ThinkingLevel = 'none' | 'low' | 'medium' | 'high';
export type SwarmTier = 'PRIMARY' | 'SECONDARY' | 'ANCHOR_HA';
export type AIModuleScope = 'opermaq' | 'stockpile' | 'geolapp' | 'supply' | 'core' | 'test-pilot';

export interface GroundingSource {
    title: string;
    uri: string;
}

export interface InlineMediaPart {
    mimeType: string;
    dataBase64: string;
}

export interface FileUriPart {
    fileUri: string;
    mimeType: string;
}

export const PRE_SANITIZED_PROMPT_SYMBOL = Symbol.for('minreport.airlock.preSanitizedPrompt');

export interface AIInferenceRequest {
    prompt: string;
    systemInstruction?: string;
    module: AIModuleScope;
    tenantId?: string;
    isEduSandbox?: boolean;
    countryCode?: string;
    thinkingLevel?: ThinkingLevel;
    thinkingBudget?: number;
    preferredTier?: SwarmTier;
    temperature?: number;
    topP?: number;
    topK?: number;
    maxOutputTokens?: number;
    requireHITL?: boolean;
    bypassCache?: boolean;
    /**
     * Marca explícita de que `prompt` ya pasó por `createEphemeralLegalTokenizer` / `scrubDeterministicPii`
     * en el caller, evitando una doble pasada destructiva sobre ejemplos UTM/legales del propio prompt.
     * Solo se respeta cuando no hay búsqueda externa (`useGoogleSearch`/`useUrlContext` desactivados).
     */
    promptPreSanitized?: boolean;
    /**
     * Marca opcional por símbolo interno (mismo efecto que `promptPreSanitized: true`, no enumerable en JSON).
     */
    [PRE_SANITIZED_PROMPT_SYMBOL]?: boolean;
    useGoogleSearch?: boolean;
    /** Compuerta Fail-Closed: exige al menos 1 fuente web verificable (`groundingSources.length > 0`), abortando en lugar de responder de memoria */
    requireGroundedEvidence?: boolean;
    useUrlContext?: boolean;
    useCodeExecution?: boolean;
    responseMimeType?: string;
    responseSchema?: any;
    media?: InlineMediaPart[];
    fileParts?: FileUriPart[];
    cachedContent?: string;
    dataClassification?: 'TENANT_PRIVATE' | 'GLOBAL_OEM' | 'SYMBOLOGY_MASTER';
    attemptTimeoutMs?: number;
    maxTotalBudgetMs?: number;
}

export type EmbeddingTaskType =
    | 'RETRIEVAL_DOCUMENT'
    | 'RETRIEVAL_QUERY'
    | 'SEMANTIC_SIMILARITY'
    | 'CLASSIFICATION'
    | 'CLUSTERING';

export interface EmbeddingOptions {
    taskType?: EmbeddingTaskType;
    outputDimensionality?: number;
    title?: string;
    tenantId?: string;
    bypassCache?: boolean;
}

export interface AIInferenceResponse {
    text: string;
    model: string;
    tierUsed: SwarmTier;
    latencyMs: number;
    requiresHumanApproval: boolean;
    cached?: boolean;
    groundingSources: GroundingSource[];
    webSearchQueries: string[];
    rawCandidate?: any;
}

export interface TechnicalImageRequest {
    prompt: string;
    aspectRatio?: '1:1' | '4:3' | '16:9' | '3:4' | '9:16';
    outputMimeType?: 'image/png' | 'image/jpeg' | 'image/webp';
}

export interface TechnicalImageResponse {
    base64Data: string;
    mimeType: string;
    modelUsed: string;
    latencyMs: number;
}

export class AISwarmUnavailableError extends Error {
    public readonly statusCode: number = 503;
    public readonly code: string;

    constructor(message: string, code: string = 'AI_SWARM_UNAVAILABLE') {
        super(message);
        this.name = 'AISwarmUnavailableError';
        this.code = code;
    }
}

export class UngroundedEvidenceError extends Error {
    public readonly statusCode: number = 422;
    public readonly code: string = 'UNGROUNDED_EVIDENCE_REJECTED';

    constructor(
        message: string = '[FAIL-CLOSED GROUNDING] El enjambre IA no devolvió fuentes técnicas verificables para respaldar los datos solicitados.'
    ) {
        super(message);
        this.name = 'UngroundedEvidenceError';
    }
}

export class DecisionSafetyBlockedError extends Error {
    public readonly statusCode: number = 400;
    public readonly code: string;

    constructor(message: string, code: string = 'safety') {
        super(message);
        this.name = 'DecisionSafetyBlockedError';
        this.code = code;
    }
}

export interface SwarmTierTelemetry {
    model: string;
    calls: number;
    errors: number;
    avgLatencyMs: number | null;
    lastLatencyMs: number | null;
    lastUsedAt: string | null;
}

export interface DecisionGateTelemetry {
    model: string;
    calls: number;
    cacheHits: number;
    fallbackCalls: number;
    errors: number;
    avgLatencyMs: number | null;
    lastLatencyMs: number | null;
    lastUsedAt: string | null;
}

export interface SwarmTelemetrySnapshot {
    totalCalls: number;
    cacheHits: number;
    l1MemoryCacheHits: number;
    totalErrors: number;
    gatewayConfigured: boolean;
    activeKeyProfile: GeminiKeyProfile;
    region: string;
    updatedAt: string;
    tiers: Record<SwarmTier, SwarmTierTelemetry>;
    decisionsGate: DecisionGateTelemetry;
}

function normalizeSwarmModelSlug(rawSlug: string | undefined, fallback: string): string {
    const clean = (rawSlug || '').trim().replace(/^models\//i, '');
    if (!clean) return fallback;
    if (clean === 'gemini-2.5-pro' || clean === 'gemini-2.5-pro-preview') {
        return 'gemini-3.1-pro-preview';
    }
    return clean;
}

export const SWARM_MODELS: Readonly<Record<SwarmTier, string>> = Object.freeze({
    PRIMARY: normalizeSwarmModelSlug(
        process.env.PREMIUM_GEMINI_MODEL || process.env.GEMINI_PRO_MODEL,
        'gemini-3.1-pro-preview'
    ),
    SECONDARY: normalizeSwarmModelSlug(
        process.env.FALLBACK_GEMINI_MODEL || process.env.GEMINI_FLASH_MODEL,
        'gemini-3-flash-preview'
    ),
    ANCHOR_HA: normalizeSwarmModelSlug(
        process.env.LITE_GEMINI_MODEL || process.env.GEMINI_FLASH_LITE_MODEL,
        'gemini-3.5-flash-lite'
    ),
});

export const ALLOWED_VERTEX_AI_LOCATIONS: ReadonlySet<string> = new Set([
    'global',
    'southamerica-west1',
]);

/**
 * Resuelve la ubicación efectiva para Vertex AI (Opción 1A: `global` por defecto para Gemini 3.x,
 * respetando override dinámico de `process.env.VERTEX_AI_LOCATION` en tests o staging).
 * La residencia de datos/cómputo se mantiene siempre en `GCP_LOCATION=southamerica-west1`.
 */
export function resolveEffectiveVertexAiLocation(): string {
    return (process.env.VERTEX_AI_LOCATION || env.VERTEX_AI_LOCATION || 'global').trim() || 'global';
}

export const DECISION_MODEL =
    (process.env.GEMINI_DECISION_MODEL || 'gemini-decision-1').trim() || 'gemini-decision-1';

const SWARM_TIER_FALLBACK_CANDIDATES: Record<SwarmTier, string[]> = {
    PRIMARY: ['gemini-3.1-pro-preview', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3-flash-preview'],
    SECONDARY: ['gemini-3-flash-preview', 'gemini-3.8-flash', 'gemini-3.6-flash'],
    ANCHOR_HA: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-3-flash-preview'],
};

const IMAGE_GEN_MODELS = [
    process.env.IMAGEN_PRIMARY_MODEL || 'gemini-3-pro-image',
    process.env.NANO_BANANA_PRO_MODEL || 'gemini-nano-banana-2.1',
    'imagen-4.0-generate-001',
    process.env.IMAGEN_FALLBACK_MODEL || 'imagen-3.0-generate-002',
];

const EMBEDDING_MODELS = [
    process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-001',
    'gemini-embedding-2',
    'text-embedding-004',
];

const memoryEmbeddingCache = new Map<string, number[]>();
const MAX_MEMORY_EMBEDDINGS = 1500;

const memoryTechnicalImageCache = new Map<string, TechnicalImageResponse>();
const MAX_MEMORY_TECHNICAL_IMAGES = 60;

interface CachedInferenceL1Entry {
    text: string;
    model: string;
    tierUsed: SwarmTier;
    groundingSources: GroundingSource[];
    webSearchQueries: string[];
    expiresAt: number;
}

const memoryInferenceCache = new Map<string, CachedInferenceL1Entry>();
const MAX_MEMORY_INFERENCE_ENTRIES = 400;
const MEMORY_INFERENCE_TTL_MS = 30 * 60 * 1000;

interface CachedDecisionL1Entry {
    answers: Record<string, AIDecisionAnswer>;
    model: string;
    engineUsed: AIDecisionResponse['engineUsed'];
    usage: AIDecisionUsage;
    expiresAt: number;
}

const memoryDecisionCache = new Map<string, CachedDecisionL1Entry>();
const MAX_MEMORY_DECISION_ENTRIES = 500;

const SAFETY_BLOCK_ERROR_CODES = new Set([
    'safety',
    'prohibited_content',
    'blocklist',
    'image_safety',
    'content_blocked',
]);

interface InternalTierStats {
    calls: number;
    errors: number;
    totalLatencyMs: number;
    lastLatencyMs: number | null;
    lastUsedAt: string | null;
}

const runtimeTelemetry: {
    totalCalls: number;
    cacheHits: number;
    l1MemoryCacheHits: number;
    totalErrors: number;
    tiers: Record<SwarmTier, InternalTierStats>;
} = {
    totalCalls: 0,
    cacheHits: 0,
    l1MemoryCacheHits: 0,
    totalErrors: 0,
    tiers: {
        PRIMARY: { calls: 0, errors: 0, totalLatencyMs: 0, lastLatencyMs: null, lastUsedAt: null },
        SECONDARY: { calls: 0, errors: 0, totalLatencyMs: 0, lastLatencyMs: null, lastUsedAt: null },
        ANCHOR_HA: { calls: 0, errors: 0, totalLatencyMs: 0, lastLatencyMs: null, lastUsedAt: null },
    },
};

const runtimeDecisionStats: {
    calls: number;
    cacheHits: number;
    fallbackCalls: number;
    errors: number;
    totalLatencyMs: number;
    lastLatencyMs: number | null;
    lastUsedAt: string | null;
} = {
    calls: 0,
    cacheHits: 0,
    fallbackCalls: 0,
    errors: 0,
    totalLatencyMs: 0,
    lastLatencyMs: null,
    lastUsedAt: null,
};

const TELEMETRY_FLUSH_INTERVAL_MS = 60_000;
const TELEMETRY_FLUSH_BATCH_SIZE = 20;
let pendingTelemetryOps = 0;
let lastTelemetryFlushAt = 0;
let telemetryFlushTimer: NodeJS.Timeout | null = null;

let cachedGenAIClient: { key: string; client: GoogleGenAI } | null = null;
const pilotRulesCache = new Map<string, { expiresAt: number; rulesBlock: string }>();
const PILOT_RULES_TTL_MS = 60_000;

function isPlainJsonObject(value: unknown): value is Record<string, any> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEmptyJsonScalar(value: unknown): boolean {
    return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function mergePlainJsonObjectsConservatively(objects: Record<string, any>[]): Record<string, any> {
    const merged: Record<string, any> = {};
    for (const obj of objects) {
        for (const [key, val] of Object.entries(obj)) {
            if (val === undefined) continue;
            const existing = merged[key];

            if (Array.isArray(val)) {
                if (Array.isArray(existing)) {
                    merged[key] = [...existing, ...val];
                } else if (!(key in merged) || isEmptyJsonScalar(existing)) {
                    merged[key] = [...val];
                }
                continue;
            }

            if (isPlainJsonObject(val)) {
                if (isPlainJsonObject(existing)) {
                    merged[key] = mergePlainJsonObjectsConservatively([existing, val]);
                } else if (!(key in merged) || isEmptyJsonScalar(existing)) {
                    merged[key] = mergePlainJsonObjectsConservatively([val]);
                }
                continue;
            }

            if (!(key in merged) || (isEmptyJsonScalar(existing) && !isEmptyJsonScalar(val))) {
                merged[key] = val;
            }
        }
    }
    return merged;
}

/**
 * Detecta si un esquema Zod (incluyendo wrappers Optional/Nullable/Default/Effects/Pipeline/Catch/Readonly)
 * espera en su raíz un objeto plano (`ZodObject`).
 */
export function isZodObjectSchema(schema?: z.ZodTypeAny): boolean {
    let current: z.ZodTypeAny | undefined = schema;
    const visited = new Set<z.ZodTypeAny>();

    while (current && !visited.has(current)) {
        visited.add(current);
        const def = (current as any)._def;
        const typeName = def?.typeName;

        if (current instanceof z.ZodObject || typeName === z.ZodFirstPartyTypeKind.ZodObject) {
            return true;
        }

        if (
            current instanceof z.ZodOptional ||
            current instanceof z.ZodNullable ||
            current instanceof z.ZodDefault ||
            current instanceof z.ZodCatch ||
            current instanceof z.ZodReadonly ||
            typeName === z.ZodFirstPartyTypeKind.ZodOptional ||
            typeName === z.ZodFirstPartyTypeKind.ZodNullable ||
            typeName === z.ZodFirstPartyTypeKind.ZodDefault ||
            typeName === z.ZodFirstPartyTypeKind.ZodCatch ||
            typeName === z.ZodFirstPartyTypeKind.ZodReadonly
        ) {
            current = def?.innerType;
            continue;
        }

        if (current instanceof z.ZodEffects || typeName === z.ZodFirstPartyTypeKind.ZodEffects) {
            current = def?.schema;
            continue;
        }

        if (current instanceof z.ZodPipeline || typeName === z.ZodFirstPartyTypeKind.ZodPipeline) {
            return isZodObjectSchema(def?.out) || isZodObjectSchema(def?.in);
        }

        break;
    }

    return false;
}

/**
 * Desempaqueta o fusiona conservadoramente respuestas JSON envueltas en array raíz (`[{...}]`)
 * exclusivamente cuando el esquema Zod raíz espera un `ZodObject`.
 */
export function normalizeStructuredJsonForSchema(parsed: unknown, zodSchema?: z.ZodTypeAny): unknown {
    if (!isZodObjectSchema(zodSchema) || !Array.isArray(parsed)) {
        return parsed;
    }

    if (parsed.length === 0) {
        return {};
    }

    if (parsed.length === 1 && isPlainJsonObject(parsed[0])) {
        return parsed[0];
    }

    const plainObjects = parsed.filter(isPlainJsonObject);
    if (plainObjects.length === 0) {
        return {};
    }
    if (plainObjects.length === 1) {
        return plainObjects[0];
    }
    return mergePlainJsonObjectsConservatively(plainObjects);
}

export class ResilientAIClient {
    private static readonly MAX_RETRIES_PER_TIER = 2;
    private static readonly MAX_DECISION_RETRIES = 1;
    private static readonly CACHE_COLLECTION = 'ai_inference_cache';
    private static readonly TELEMETRY_COLLECTION = 'ai_telemetry';
    private static testSDKClient: GoogleGenAI | null = null;

    public static clearDecisionCacheForTesting(): void {
        memoryDecisionCache.clear();
    }

    public static clearInferenceCacheForTesting(): void {
        memoryInferenceCache.clear();
    }

    public static setTestSDKClientForTesting(client: GoogleGenAI | null): void {
        this.testSDKClient = client;
        if (!client) {
            cachedGenAIClient = null;
        }
    }

    public static async getTelemetrySnapshot(): Promise<SwarmTelemetrySnapshot> {
        let persistedTotalCalls = 0;
        let persistedCacheHits = 0;
        let persistedErrors = 0;

        try {
            const snap = await db.collection(this.TELEMETRY_COLLECTION).doc('swarm_aggregate').get();
            if (snap.exists) {
                const d = snap.data() || {};
                persistedTotalCalls = typeof d.totalCalls === 'number' ? d.totalCalls : 0;
                persistedCacheHits = typeof d.cacheHits === 'number' ? d.cacheHits : 0;
                persistedErrors = typeof d.totalErrors === 'number' ? d.totalErrors : 0;
            }
        } catch {
            // Usar contadores en memoria si el documento aún no existe o el emulador inicia
        }

        const activeKeyProfile = await resolveActiveGeminiKeyProfile();

        const formatTier = (tier: SwarmTier): SwarmTierTelemetry => {
            const s = runtimeTelemetry.tiers[tier];
            return {
                model: SWARM_MODELS[tier],
                calls: s.calls,
                errors: s.errors,
                avgLatencyMs: s.calls > 0 ? Math.round(s.totalLatencyMs / s.calls) : null,
                lastLatencyMs: s.lastLatencyMs,
                lastUsedAt: s.lastUsedAt,
            };
        };

        return {
            totalCalls: Math.max(runtimeTelemetry.totalCalls, persistedTotalCalls),
            cacheHits: Math.max(runtimeTelemetry.cacheHits, persistedCacheHits),
            l1MemoryCacheHits: runtimeTelemetry.l1MemoryCacheHits,
            totalErrors: Math.max(runtimeTelemetry.totalErrors, persistedErrors),
            gatewayConfigured: Boolean(process.env.AI_GATEWAY_BASE_URL),
            activeKeyProfile,
            region: resolveEffectiveVertexAiLocation(),
            updatedAt: new Date().toISOString(),
            tiers: {
                PRIMARY: formatTier('PRIMARY'),
                SECONDARY: formatTier('SECONDARY'),
                ANCHOR_HA: formatTier('ANCHOR_HA'),
            },
            decisionsGate: {
                model: DECISION_MODEL,
                calls: runtimeDecisionStats.calls,
                cacheHits: runtimeDecisionStats.cacheHits,
                fallbackCalls: runtimeDecisionStats.fallbackCalls,
                errors: runtimeDecisionStats.errors,
                avgLatencyMs:
                    runtimeDecisionStats.calls > 0
                        ? Math.round(runtimeDecisionStats.totalLatencyMs / runtimeDecisionStats.calls)
                        : null,
                lastLatencyMs: runtimeDecisionStats.lastLatencyMs,
                lastUsedAt: runtimeDecisionStats.lastUsedAt,
            },
        };
    }

    private static flushTelemetryToFirestore(): void {
        if (pendingTelemetryOps === 0) return;
        pendingTelemetryOps = 0;
        lastTelemetryFlushAt = Date.now();
        if (telemetryFlushTimer) {
            clearTimeout(telemetryFlushTimer);
            telemetryFlushTimer = null;
        }

        db.collection(this.TELEMETRY_COLLECTION)
            .doc('swarm_aggregate')
            .set(
                {
                    totalCalls: runtimeTelemetry.totalCalls,
                    cacheHits: runtimeTelemetry.cacheHits,
                    l1MemoryCacheHits: runtimeTelemetry.l1MemoryCacheHits,
                    totalErrors: runtimeTelemetry.totalErrors,
                    decisionsCalls: runtimeDecisionStats.calls,
                    decisionsCacheHits: runtimeDecisionStats.cacheHits,
                    decisionsFallbackCalls: runtimeDecisionStats.fallbackCalls,
                    region: resolveEffectiveVertexAiLocation(),
                    updatedAt: new Date().toISOString(),
                },
                { merge: true }
            )
            .catch(() => { });
    }

    private static scheduleTelemetryFlush(): void {
        // Batching de escrituras en Firestore (-95% escrituras en ai_telemetry/swarm_aggregate):
        // solo persiste cada 20 operaciones o tras 60 segundos desde el último flush.
        pendingTelemetryOps += 1;
        const elapsedSinceLastFlush = Date.now() - lastTelemetryFlushAt;
        if (pendingTelemetryOps >= TELEMETRY_FLUSH_BATCH_SIZE || elapsedSinceLastFlush >= TELEMETRY_FLUSH_INTERVAL_MS) {
            this.flushTelemetryToFirestore();
        } else if (!telemetryFlushTimer) {
            telemetryFlushTimer = setTimeout(() => {
                telemetryFlushTimer = null;
                this.flushTelemetryToFirestore();
            }, 15_000);
            if (typeof telemetryFlushTimer.unref === 'function') {
                telemetryFlushTimer.unref();
            }
        }
    }

    private static recordTelemetryEvent(params: {
        tier: SwarmTier;
        model: string;
        module: AIModuleScope;
        latencyMs: number;
        cached: boolean;
        l1MemoryHit?: boolean;
        success: boolean;
        errorMsg?: string;
    }): void {
        const nowIso = new Date().toISOString();
        if (params.cached) {
            runtimeTelemetry.cacheHits += 1;
            if (params.l1MemoryHit) {
                runtimeTelemetry.l1MemoryCacheHits += 1;
            }
            runtimeTelemetry.totalCalls += 1;
        } else if (params.success) {
            runtimeTelemetry.totalCalls += 1;
            const t = runtimeTelemetry.tiers[params.tier];
            t.calls += 1;
            t.totalLatencyMs += params.latencyMs;
            t.lastLatencyMs = params.latencyMs;
            t.lastUsedAt = nowIso;
        } else {
            runtimeTelemetry.totalErrors += 1;
            runtimeTelemetry.tiers[params.tier].errors += 1;
        }

        this.scheduleTelemetryFlush();
    }

    private static recordDecisionTelemetry(params: {
        latencyMs: number;
        cached: boolean;
        l1MemoryHit?: boolean;
        fallbackUsed?: boolean;
        success: boolean;
    }): void {
        const nowIso = new Date().toISOString();
        if (params.cached) {
            runtimeDecisionStats.cacheHits += 1;
            runtimeTelemetry.cacheHits += 1;
            if (params.l1MemoryHit) {
                runtimeTelemetry.l1MemoryCacheHits += 1;
            }
            runtimeTelemetry.totalCalls += 1;
        } else if (params.success) {
            runtimeDecisionStats.calls += 1;
            runtimeDecisionStats.totalLatencyMs += params.latencyMs;
            runtimeDecisionStats.lastLatencyMs = params.latencyMs;
            runtimeDecisionStats.lastUsedAt = nowIso;
            if (params.fallbackUsed) {
                runtimeDecisionStats.fallbackCalls += 1;
            } else {
                runtimeTelemetry.totalCalls += 1;
            }
        } else {
            runtimeDecisionStats.errors += 1;
            runtimeTelemetry.totalErrors += 1;
        }

        this.scheduleTelemetryFlush();
    }

    /**
     * Algoritmo Invariante de Retroceso con Jitter:
     * D(n) = min(32s, 2.0s * 2^n) + jitter(0, 1s)
     */
    public static computeBackoffMs(attempt: number): number {
        const baseDelayMs = Math.min(32000, 2000 * Math.pow(2, attempt));
        const jitterMs = Math.random() * 1000;
        return Math.round(baseDelayMs + jitterMs);
    }

    private static sleep(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /**
     * Compuerta Soberana Ley N° 21.719 / CDPA Zero-Training (P0-15):
     * - En `NODE_ENV === 'production'`, exige `USE_VERTEX_AI === 'true'` en `southamerica-west1`
     *   o credencial corporativa CDPA (`PROD_SECRET_MANAGER_GCP`).
     * - Para inferencias `TENANT_PRIVATE` (o multimodales con `tenantId` y `dataClassification !== 'GLOBAL_OEM'`)
     *   en producción, exige estrictamente Vertex AI en `southamerica-west1` (`USE_VERTEX_AI === 'true'`).
     * - En desarrollo/test permite ejecución local sin bloquear pruebas deterministas.
     */
    public static async assertPaidTierCdpa(
        req?: Pick<AIInferenceRequest, 'tenantId' | 'media' | 'dataClassification'>
    ): Promise<void> {
        if (process.env.NODE_ENV !== 'production') {
            return;
        }

        const useVertexAi = process.env.USE_VERTEX_AI === 'true';
        const vertexLocation = resolveEffectiveVertexAiLocation();
        const isTenantPrivateInference = Boolean(
            req &&
                (req.dataClassification === 'TENANT_PRIVATE' ||
                    (req.tenantId &&
                        req.media &&
                        req.media.length > 0 &&
                        req.dataClassification !== 'GLOBAL_OEM'))
        );

        if (isTenantPrivateInference) {
            if (!useVertexAi) {
                throw new AISwarmUnavailableError(
                    '[LEY 21.719 / CDPA] Inferencias TENANT_PRIVATE o multimodales con datos de cliente en producción exigen Vertex AI (USE_VERTEX_AI=true).',
                    'CDPA_REQUIRED_IN_PRODUCTION'
                );
            }
            if (!ALLOWED_VERTEX_AI_LOCATIONS.has(vertexLocation)) {
                throw new AISwarmUnavailableError(
                    `[LEY 21.719 / CDPA] Región Vertex AI no autorizada (${vertexLocation}). En producción se exige global o southamerica-west1.`,
                    'CDPA_REQUIRED_IN_PRODUCTION'
                );
            }
            return;
        }

        if (useVertexAi) {
            if (!ALLOWED_VERTEX_AI_LOCATIONS.has(vertexLocation)) {
                throw new AISwarmUnavailableError(
                    `[LEY 21.719 / CDPA] Región Vertex AI no autorizada (${vertexLocation}). En producción se exige global o southamerica-west1.`,
                    'CDPA_REQUIRED_IN_PRODUCTION'
                );
            }
            return;
        }

        const keyProfile = await resolveActiveGeminiKeyProfile();
        if (keyProfile !== 'PROD_SECRET_MANAGER_GCP') {
            throw new AISwarmUnavailableError(
                `[LEY 21.719 / CDPA] En producción se exige USE_VERTEX_AI=true (southamerica-west1) o credencial corporativa CDPA PROD_SECRET_MANAGER_GCP (perfil activo: ${keyProfile}).`,
                'CDPA_REQUIRED_IN_PRODUCTION'
            );
        }
    }

    private static async getSDKClient(): Promise<GoogleGenAI> {
        if (process.env.NODE_ENV === 'production') {
            await this.assertPaidTierCdpa();
        }
        if (this.testSDKClient) {
            return this.testSDKClient;
        }

        const gatewayBaseUrl = (process.env.AI_GATEWAY_BASE_URL || '').trim();
        const httpOptions = gatewayBaseUrl ? { baseUrl: gatewayBaseUrl } : undefined;

        if (process.env.USE_VERTEX_AI === 'true') {
            const project = process.env.GCP_PROJECT_ID || env.GCP_PROJECT_ID || 'minreport-8f2a8';
            const location = resolveEffectiveVertexAiLocation();
            const vertexKey = `vertex:${project}:${location}:${gatewayBaseUrl}`;
            if (!cachedGenAIClient || cachedGenAIClient.key !== vertexKey) {
                cachedGenAIClient = {
                    key: vertexKey,
                    client: new GoogleGenAI({
                        vertexai: true,
                        project,
                        location,
                        ...(httpOptions ? { httpOptions } : {}),
                    }),
                };
            }
            return cachedGenAIClient.client;
        }

        const apiKey = await resolveGeminiApiKey();
        if (apiKey) {
            const apiClientKey = `apikey:${apiKey}:${gatewayBaseUrl}`;
            if (!cachedGenAIClient || cachedGenAIClient.key !== apiClientKey) {
                cachedGenAIClient = {
                    key: apiClientKey,
                    client: new GoogleGenAI({
                        apiKey,
                        ...(httpOptions ? { httpOptions } : {}),
                    }),
                };
            }
            return cachedGenAIClient.client;
        }

        throw new AISwarmUnavailableError(
            'Credencial GEMINI_API_KEY no configurada en Cloud Secret Manager ni USE_VERTEX_AI activo.',
            'GEMINI_API_KEY_MISSING'
        );
    }

    private static parseFeedbackTimestampMs(rawTs: unknown): number {
        if (typeof rawTs === 'number' && Number.isFinite(rawTs)) return rawTs;
        if (typeof rawTs === 'string' && rawTs.trim().length > 0) {
            const parsed = Date.parse(rawTs);
            return Number.isNaN(parsed) ? 0 : parsed;
        }
        if (rawTs && typeof (rawTs as { toMillis?: () => number }).toMillis === 'function') {
            return Number((rawTs as { toMillis: () => number }).toMillis()) || 0;
        }
        return 0;
    }

    /**
     * Inyecta directivas de entrenamiento curadas por TEST-PILOTS (`status == 'APPLIED_TO_AI'`),
     * ordenadas en memoria por fecha descendente (`appliedAt || updatedAt || timestamp`) sin exigir índice compuesto.
     */
    private static async enrichSystemInstructionWithPilotFeedback(
        module: AIModuleScope,
        baseInstruction?: string
    ): Promise<string | undefined> {
        const now = Date.now();
        const cacheScope: AIModuleScope = module === 'geolapp' ? 'stockpile' : module;
        const cached = pilotRulesCache.get(cacheScope);
        let rulesBlock = '';

        if (cached && cached.expiresAt > now) {
            rulesBlock = cached.rulesBlock;
        } else {
            try {
                const snap = await db
                    .collection('pilot_feedback')
                    .where('status', '==', 'APPLIED_TO_AI')
                    .limit(50)
                    .get();

                if (!snap.empty) {
                    const matchesModule = (feedbackModule: unknown): boolean => {
                        if (!feedbackModule) return true;
                        if (cacheScope === 'stockpile') {
                            return feedbackModule === 'stockpile' || feedbackModule === 'geolapp';
                        }
                        return feedbackModule === cacheScope;
                    };

                    const rules = snap.docs
                        .map((d) => d.data() || {})
                        .filter((data) => matchesModule(data.module))
                        .sort((a, b) => {
                            const tsA = this.parseFeedbackTimestampMs(
                                a.appliedAt ?? a.updatedAt ?? a.timestamp ?? a.createdAt
                            );
                            const tsB = this.parseFeedbackTimestampMs(
                                b.appliedAt ?? b.updatedAt ?? b.timestamp ?? b.createdAt
                            );
                            return tsB - tsA;
                        })
                        .map((data) => String(data.expectedAiBehavior || data.observation || '').trim())
                        .filter((txt: string) => txt.length > 0)
                        .slice(0, 15);

                    if (rules.length > 0) {
                        rulesBlock = `\n\n[DIRECTIVAS CURADAS POR EXPERTOS TEST-PILOT MINREPORT]:\n${rules
                            .map((r, i) => `${i + 1}. ${r}`)
                            .join('\n')}`;
                    }
                }
            } catch {
                // No bloquear inferencia si la colección aún no está disponible
            }
            pilotRulesCache.set(cacheScope, { expiresAt: now + PILOT_RULES_TTL_MS, rulesBlock });
        }

        if (!baseInstruction && !rulesBlock) return undefined;
        return `${baseInstruction || ''}${rulesBlock}`.trim();
    }

    public static resolveEffectiveTier(req: AIInferenceRequest): SwarmTier {
        // Cuentas académicas EDU (5ª cuenta soberana): siempre forzar ANCHOR_HA (Flash-Lite) por control FinOps
        if (req.isEduSandbox === true) {
            return 'ANCHOR_HA';
        }
        if (req.preferredTier) return req.preferredTier;
        // Consultas conversacionales sin responseSchema (salvo requerimiento HITL explícito): usar SECONDARY (Flash)
        if (!req.responseSchema) {
            return req.requireHITL ? 'PRIMARY' : 'SECONDARY';
        }
        // Extracciones estructuradas deterministas (Temp <= 0.1) sin búsqueda web ni mutación HITL crítica usan Flash
        const isDeterministicSchemaExtraction =
            Boolean(req.responseSchema) &&
            !req.useGoogleSearch &&
            !req.useUrlContext &&
            !req.useCodeExecution &&
            (!req.media || req.media.length === 0) &&
            (!req.fileParts || req.fileParts.length === 0) &&
            (req.temperature ?? 0.2) <= 0.1 &&
            !req.requireHITL;
        return isDeterministicSchemaExtraction ? 'SECONDARY' : 'PRIMARY';
    }

    private static computeCacheKey(req: AIInferenceRequest, effectiveSys?: string): string {
        const schemaSig = req.responseSchema ? JSON.stringify(req.responseSchema) : '';
        const targetTier = this.resolveEffectiveTier(req);
        const normalizedPrompt = req.prompt.replace(/\s+/g, ' ').trim();
        const cleanTenant = (req.tenantId || '').trim();
        const hasMedia = Boolean(req.media && req.media.length > 0);
        // Consultas Grounded de catálogo maestro en OPERMAQ sin tenant ni adjuntos privados comparten caché global;
        // toda inferencia con `tenantId` queda estrictamente aislada por tenant en la clave SHA-256.
        const effectiveScope = cleanTenant
            ? `TENANT:${cleanTenant}`
            : req.module === 'opermaq' && (req.useGoogleSearch || req.requireGroundedEvidence) && !hasMedia
              ? 'GLOBAL'
              : 'GLOBAL';
        const mediaDigests = (req.media || []).map((m) => ({
            mimeType: String(m.mimeType || '').split(';')[0].trim().toLowerCase(),
            sha256: createHash('sha256').update(String(m.dataBase64 || '')).digest('hex'),
        }));
        const normalized = JSON.stringify({
            v: '4.1-multimodal-tenant-scoped',
            tenantId: effectiveScope,
            module: req.module,
            tier: targetTier,
            model: SWARM_MODELS[targetTier],
            prompt: normalizedPrompt,
            sys: (effectiveSys || '').replace(/\s+/g, ' ').trim(),
            temp: req.temperature ?? 0.2,
            search: Boolean(req.useGoogleSearch),
            reqGrounded: Boolean(req.requireGroundedEvidence),
            urlCtx: Boolean(req.useUrlContext),
            codeExec: Boolean(req.useCodeExecution),
            mime: req.responseMimeType || 'text/plain',
            schema: schemaSig,
            media: mediaDigests,
            ...(req.thinkingLevel ? { thinkingLevel: req.thinkingLevel } : {}),
            ...(typeof req.maxOutputTokens === 'number' ? { maxOutputTokens: req.maxOutputTokens } : {}),
        });
        return createHash('sha256').update(normalized).digest('hex');
    }

    public static buildTierOrder(preferred?: SwarmTier): SwarmTier[] {
        if (preferred === 'ANCHOR_HA') return ['ANCHOR_HA', 'SECONDARY'];
        if (preferred === 'SECONDARY') return ['SECONDARY', 'PRIMARY', 'ANCHOR_HA'];
        return ['PRIMARY', 'SECONDARY', 'ANCHOR_HA'];
    }

    private static setMemoryInferenceCache(cacheKey: string, entry: CachedInferenceL1Entry): void {
        if (memoryInferenceCache.size >= MAX_MEMORY_INFERENCE_ENTRIES) {
            const oldestKey = memoryInferenceCache.keys().next().value;
            if (oldestKey) memoryInferenceCache.delete(oldestKey);
        }
        memoryInferenceCache.set(cacheKey, entry);
    }

    private static buildThinkingConfig(
        model: string,
        level?: ThinkingLevel,
        explicitBudget?: number
    ): Record<string, any> | undefined {
        const isPro = model.includes('pro') || model.includes('argon');
        const isGemini3Plus = model.includes('gemini-3') || model.includes('gemini-4');

        if (isGemini3Plus) {
            if (!level && typeof explicitBudget !== 'number') return undefined;
            const resolvedLevel =
                level ||
                (explicitBudget === 0
                    ? 'none'
                    : (explicitBudget || 0) <= 512
                        ? 'low'
                        : (explicitBudget || 0) <= 2048
                            ? 'medium'
                            : 'high');

            const levelMap: Record<ThinkingLevel, GenAIThinkingLevel> = {
                none: model.includes('3.8') || isPro ? GenAIThinkingLevel.LOW : GenAIThinkingLevel.MINIMAL,
                low: GenAIThinkingLevel.LOW,
                medium: GenAIThinkingLevel.MEDIUM,
                high: GenAIThinkingLevel.HIGH,
            };
            return { thinkingLevel: levelMap[resolvedLevel] };
        }

        if (typeof explicitBudget === 'number') {
            if (isPro && explicitBudget < 128) return { thinkingBudget: 128 };
            return { thinkingBudget: explicitBudget };
        }
        if (!level) return undefined;

        const budgetMap: Record<ThinkingLevel, number> = {
            none: isPro ? 128 : 0,
            low: 512,
            medium: 2048,
            high: 8192,
        };
        return { thinkingBudget: budgetMap[level] };
    }

    private static extractGroundingData(candidate: any): {
        sources: GroundingSource[];
        queries: string[];
    } {
        const seen = new Set<string>();
        const sources: GroundingSource[] = [];

        const chunks = candidate?.groundingMetadata?.groundingChunks;
        if (Array.isArray(chunks)) {
            for (const chunk of chunks) {
                const uri =
                    chunk?.web?.uri ||
                    chunk?.retrievedContext?.uri ||
                    chunk?.image?.sourceUri ||
                    chunk?.maps?.uri;
                const title =
                    chunk?.web?.title ||
                    chunk?.retrievedContext?.title ||
                    chunk?.image?.title ||
                    chunk?.maps?.title;
                if (typeof uri === 'string' && uri.startsWith('http') && !seen.has(uri)) {
                    seen.add(uri);
                    sources.push({
                        uri,
                        title: typeof title === 'string' && title.trim() ? title.trim() : uri,
                    });
                }
            }
        }

        const urlMeta = candidate?.urlContextMetadata?.urlMetadata;
        if (Array.isArray(urlMeta)) {
            for (const meta of urlMeta) {
                const uri = meta?.retrievedUrl;
                if (typeof uri === 'string' && uri.startsWith('http') && !seen.has(uri)) {
                    seen.add(uri);
                    sources.push({ uri, title: uri });
                }
            }
        }

        const queries: string[] = Array.isArray(candidate?.groundingMetadata?.webSearchQueries)
            ? candidate.groundingMetadata.webSearchQueries.filter((q: unknown) => typeof q === 'string')
            : [];

        return { sources, queries };
    }

    /**
     * Extrae JSON limpio desde salidas Markdown o texto mixto (especialmente cuando googleSearch está activo)
     */
    public static extractJsonString(rawText: string, preferObject?: boolean): string {
        let cleaned = rawText.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();

        const firstObj = cleaned.indexOf('{');
        const firstArr = cleaned.indexOf('[');

        if (preferObject === true && firstArr !== -1 && firstObj !== -1 && firstArr < firstObj) {
            const arrEnd = cleaned.lastIndexOf(']');
            const arrCandidate =
                arrEnd > firstArr ? cleaned.substring(firstArr, arrEnd + 1) : cleaned.substring(firstArr);
            try {
                const parsedArr = JSON.parse(arrCandidate);
                if (
                    Array.isArray(parsedArr) &&
                    (parsedArr.some(isPlainJsonObject) || arrEnd > firstObj)
                ) {
                    return arrCandidate;
                }
            } catch {
                // Fallback al bloque { ... } cuando hay texto no-JSON entre corchetes antes del objeto raíz (ej. "[PÁGINA 1] {...}")
            }

            const objEnd = cleaned.lastIndexOf('}');
            if (objEnd > firstObj) {
                cleaned = cleaned.substring(firstObj, objEnd + 1);
            } else {
                cleaned = cleaned.substring(firstObj);
            }
            return this.repairTruncatedJson(cleaned);
        }

        let start = -1;
        let isArray = false;

        if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
            start = firstObj;
            isArray = false;
        } else if (firstArr !== -1) {
            start = firstArr;
            isArray = true;
        }

        if (start !== -1) {
            const end = cleaned.lastIndexOf(isArray ? ']' : '}');
            if (end > start) {
                cleaned = cleaned.substring(start, end + 1);
            } else {
                cleaned = cleaned.substring(start);
            }
        }

        return this.repairTruncatedJson(cleaned);
    }

    /**
     * Repara estructuras JSON truncadas por límite de tokens cerrando llaves/corchetes abiertos
     */
    public static repairTruncatedJson(raw: string): string {
        const trimmed = raw.trim();
        try {
            JSON.parse(trimmed);
            return trimmed;
        } catch {
            // Intentar cierre balanceado conservador
            let candidate = trimmed.replace(/,\s*$/, '');
            const stack: string[] = [];
            let inString = false;
            let escaped = false;

            for (let i = 0; i < candidate.length; i++) {
                const ch = candidate[i];
                if (escaped) {
                    escaped = false;
                    continue;
                }
                if (ch === '\\') {
                    escaped = true;
                    continue;
                }
                if (ch === '"') {
                    inString = !inString;
                    continue;
                }
                if (inString) continue;
                if (ch === '{') stack.push('}');
                else if (ch === '[') stack.push(']');
                else if (ch === '}' || ch === ']') stack.pop();
            }

            if (inString) candidate += '"';
            while (stack.length > 0) {
                candidate += stack.pop();
            }
            return candidate;
        }
    }

    /**
     * Esclusa Determinista Pre-Vuelo (Ley N° 19.628 y Nueva Ley N° 21.719 de Protección de Datos Personales de Chile):
     * Delega de forma unificada en `ConfidentialityAirlockService.scrubDeterministicPii` para purgar RUT, patentes PPU
     * contextualizadas, teléfonos +56, correos, coordenadas GPS/UTM, colas VIN/PIN de 17 caracteres, S/N y contratos OC/PO.
     */
    public static sanitizePromptForLey21719(rawText: string, countryCode?: string): string {
        return ConfidentialityAirlockService.scrubDeterministicPii(rawText || '', countryCode).scrubbed;
    }

    public static markRequestPreSanitized<T extends AIInferenceRequest>(req: T): T {
        Object.defineProperty(req, PRE_SANITIZED_PROMPT_SYMBOL, {
            value: true,
            enumerable: false,
            configurable: true,
        });
        return req;
    }

    /**
     * Ejecución central resiliente con fallback Pro -> Flash -> Flash-Lite (o Flash -> Pro -> Flash-Lite si preferredTier === 'SECONDARY').
     * SEC-02: Sanitización determinista Ley N° 21.719 (`always-on`) sobre prompt y systemInstruction salientes.
     * Evita doble pasada destructiva cuando el caller marca explícitamente `promptPreSanitized: true` (o `PRE_SANITIZED_PROMPT_SYMBOL`)
     * y no existe egreso a búsqueda web externa (`useGoogleSearch`/`useUrlContext`).
     */
    public static async generate(rawReq: AIInferenceRequest): Promise<AIInferenceResponse> {
        const startTime = Date.now();
        const useGoogleSearch = rawReq.useGoogleSearch === true;
        const useUrlContext = rawReq.useUrlContext === true;
        const hasExternalEgress = useGoogleSearch || useUrlContext;
        const isPromptPreSanitized =
            !hasExternalEgress &&
            (rawReq.promptPreSanitized === true || rawReq[PRE_SANITIZED_PROMPT_SYMBOL] === true);

        const sanitizedSystemInstruction =
            typeof rawReq.systemInstruction === 'string'
                ? this.sanitizePromptForLey21719(rawReq.systemInstruction, rawReq.countryCode)
                : undefined;
        const req: AIInferenceRequest = {
            ...rawReq,
            useGoogleSearch,
            useUrlContext,
            prompt: isPromptPreSanitized
                ? rawReq.prompt
                : this.sanitizePromptForLey21719(rawReq.prompt, rawReq.countryCode),
            systemInstruction: sanitizedSystemInstruction,
        };

        await this.assertPaidTierCdpa(req);
        const ai = await this.getSDKClient();
        const enrichedSys =
            req.dataClassification === 'TENANT_PRIVATE'
                ? req.systemInstruction
                : await this.enrichSystemInstructionWithPilotFeedback(
                      req.module,
                      req.systemInstruction
                  );
        // Evitar segunda pasada destructiva sobre `systemInstruction` si no se inyectaron reglas nuevas de pilot_feedback
        const effectiveSystemInstruction =
            enrichedSys === req.systemInstruction
                ? req.systemInstruction
                : enrichedSys
                ? this.sanitizePromptForLey21719(enrichedSys, req.countryCode)
                : undefined;

        const isPrivateNoPersist =
            req.bypassCache === true || req.dataClassification === 'TENANT_PRIVATE';

        const isCacheable =
            !isPrivateNoPersist &&
            (req.temperature ?? 0.2) <= 0.3 &&
            (!req.fileParts || req.fileParts.length === 0);

        const cacheKey = isCacheable ? this.computeCacheKey(req, effectiveSystemInstruction) : '';

        if (isCacheable && cacheKey) {
            // 1. Nivel L1 RAM (< 1 ms, 0 lecturas Firestore, $0 tokens)
            const l1Hit = memoryInferenceCache.get(cacheKey);
            if (l1Hit && l1Hit.expiresAt > Date.now()) {
                const violatesGroundingGate =
                    (req.useGoogleSearch || req.requireGroundedEvidence) && l1Hit.groundingSources.length === 0;
                if (!violatesGroundingGate && l1Hit.text.trim().length > 0) {
                    const hitLatency = Date.now() - startTime;
                    this.recordTelemetryEvent({
                        tier: l1Hit.tierUsed,
                        model: l1Hit.model,
                        module: req.module,
                        latencyMs: hitLatency,
                        cached: true,
                        l1MemoryHit: true,
                        success: true,
                    });
                    if (req.tenantId) {
                        TenantMetricsService.recordAiUsage({
                            accountId: req.tenantId,
                            isEduSandbox: req.isEduSandbox,
                            cacheHit: true,
                            tier: l1Hit.tierUsed,
                        }).catch(() => {});
                    }
                    return {
                        text: l1Hit.text,
                        model: l1Hit.model,
                        tierUsed: l1Hit.tierUsed,
                        latencyMs: hitLatency,
                        requiresHumanApproval: Boolean(req.requireHITL),
                        cached: true,
                        groundingSources: l1Hit.groundingSources,
                        webSearchQueries: l1Hit.webSearchQueries,
                    };
                }
            }

            // 2. Nivel L2 Firestore (ai_inference_cache)
            try {
                const cachedSnap = await db.collection(this.CACHE_COLLECTION).doc(cacheKey).get();
                if (cachedSnap.exists) {
                    const cachedData = cachedSnap.data()!;
                    const cachedSources = Array.isArray(cachedData.groundingSources)
                        ? cachedData.groundingSources
                        : [];
                    const violatesGroundingGate =
                        (req.useGoogleSearch || req.requireGroundedEvidence) && cachedSources.length === 0;
                    if (
                        !violatesGroundingGate &&
                        typeof cachedData.text === 'string' &&
                        cachedData.text.trim().length > 0
                    ) {
                        const hitTier = (cachedData.tierUsed as SwarmTier) || 'PRIMARY';
                        const hitModel = cachedData.model || SWARM_MODELS[hitTier];
                        const hitQueries = Array.isArray(cachedData.webSearchQueries) ? cachedData.webSearchQueries : [];
                        this.setMemoryInferenceCache(cacheKey, {
                            text: cachedData.text,
                            model: hitModel,
                            tierUsed: hitTier,
                            groundingSources: cachedSources,
                            webSearchQueries: hitQueries,
                            expiresAt: Date.now() + MEMORY_INFERENCE_TTL_MS,
                        });
                        const hitLatency = Date.now() - startTime;
                        this.recordTelemetryEvent({
                            tier: hitTier,
                            model: hitModel,
                            module: req.module,
                            latencyMs: hitLatency,
                            cached: true,
                            success: true,
                        });
                        if (req.tenantId) {
                            TenantMetricsService.recordAiUsage({
                                accountId: req.tenantId,
                                isEduSandbox: req.isEduSandbox,
                                cacheHit: true,
                                tier: hitTier,
                            }).catch(() => {});
                        }
                        return {
                            text: cachedData.text,
                            model: hitModel,
                            tierUsed: hitTier,
                            latencyMs: hitLatency,
                            requiresHumanApproval: Boolean(req.requireHITL),
                            cached: true,
                            groundingSources: cachedSources,
                            webSearchQueries: hitQueries,
                        };
                    }
                }
            } catch {
                // Continuar en vivo si falla lectura de caché
            }
        }

        const tiers = this.buildTierOrder(this.resolveEffectiveTier(req));
        const maxTotalBudgetMs =
            typeof req.maxTotalBudgetMs === 'number' && Number.isFinite(req.maxTotalBudgetMs) && req.maxTotalBudgetMs > 0
                ? req.maxTotalBudgetMs
                : null;
        let lastError: Error | null = null;
        let hadUngroundedAttempt = false;

        for (const tier of tiers) {
            if (maxTotalBudgetMs !== null && maxTotalBudgetMs - (Date.now() - startTime) < 2_500) {
                break;
            }
            let modelName = SWARM_MODELS[tier];
            const triedModelsInTier = new Set<string>([modelName]);

            for (let attempt = 0; attempt <= this.MAX_RETRIES_PER_TIER; attempt++) {
                const remainingBeforeAttemptMs =
                    maxTotalBudgetMs !== null ? maxTotalBudgetMs - (Date.now() - startTime) : null;
                if (remainingBeforeAttemptMs !== null && remainingBeforeAttemptMs < 2_500) {
                    break;
                }
                try {
                    const parts: any[] = [];

                    if (req.fileParts && req.fileParts.length > 0) {
                        for (const fp of req.fileParts) {
                            parts.push({
                                fileData: {
                                    fileUri: fp.fileUri,
                                    mimeType: fp.mimeType,
                                },
                            });
                        }
                    }

                    if (req.media && req.media.length > 0) {
                        for (const m of req.media) {
                            parts.push({
                                inlineData: {
                                    mimeType: m.mimeType,
                                    data: m.dataBase64,
                                },
                            });
                        }
                    }

                    const effectivePromptText =
                        hadUngroundedAttempt && (req.useGoogleSearch || req.requireGroundedEvidence)
                            ? `DIRECTIVA OBLIGATORIA DE HERRAMIENTA: Ejecuta inmediatamente consultas en googleSearch sobre el activo/tema solicitado, verifica fuentes web reales y respalda cada dato técnico en los resultados recuperados antes de emitir la respuesta solicitada. Está prohibido responder sin invocar googleSearch.\n\n${req.prompt}`
                            : req.prompt;

                    parts.push({ text: effectivePromptText });

                    const tools: any[] = [];
                    if (req.useGoogleSearch) tools.push({ googleSearch: {} });
                    if (req.useUrlContext) tools.push({ urlContext: {} });
                    if (req.useCodeExecution) tools.push({ codeExecution: {} });

                    const hasGroundingTools = tools.length > 0;

                    const effectiveTemperature =
                        hadUngroundedAttempt && req.requireGroundedEvidence
                            ? Math.max(req.temperature ?? 0.2, 0.2)
                            : (req.temperature ?? 0.2);

                    const config: Record<string, any> = {
                        temperature: effectiveTemperature,
                    };

                    if (typeof req.topP === 'number') config.topP = req.topP;
                    if (typeof req.topK === 'number') config.topK = req.topK;
                    if (typeof req.maxOutputTokens === 'number') config.maxOutputTokens = req.maxOutputTokens;
                    if (req.cachedContent) {
                        config.cachedContent = req.cachedContent;
                    } else if (effectiveSystemInstruction) {
                        config.systemInstruction = effectiveSystemInstruction;
                    }

                    // La API Gemini no permite combinar tools de búsqueda con responseMimeType JSON
                    if (hasGroundingTools) {
                        config.tools = tools;
                    } else {
                        if (req.responseMimeType) config.responseMimeType = req.responseMimeType;
                        if (req.responseSchema) config.responseSchema = req.responseSchema;
                    }

                    // En llamadas con googleSearch usar 'low' por defecto para evitar la latencia de 'HIGH' en Gemini 3.x;
                    // en extracciones estructuradas privadas (TENANT_PRIVATE + JSON/responseSchema) usar 'low' por defecto si no se indica thinkingLevel;
                    // en el resto de extracciones deterministas sin herramientas (temp <= 0.1) mantener 'none' (MINIMAL) salvo indicación explícita del caller.
                    const isPrivateStructuredJson =
                        req.dataClassification === 'TENANT_PRIVATE' &&
                        (Boolean(req.responseSchema) || req.responseMimeType === 'application/json');
                    const allowMediumEscalation =
                        !(typeof req.maxOutputTokens === 'number' && req.maxOutputTokens < 1600);
                    const effectiveThinkingLevel: ThinkingLevel | undefined = hasGroundingTools
                        ? hadUngroundedAttempt && allowMediumEscalation
                            ? 'medium'
                            : req.thinkingLevel === 'none'
                            ? 'low'
                            : req.thinkingLevel || 'low'
                        : req.thinkingLevel ||
                          (isPrivateStructuredJson
                              ? 'low'
                              : (req.temperature ?? 0.2) <= 0.1
                              ? 'none'
                              : undefined);

                    const thinkingCfg = this.buildThinkingConfig(modelName, effectiveThinkingLevel, req.thinkingBudget);
                    if (thinkingCfg) {
                        config.thinkingConfig = thinkingCfg;
                    }

                    const baseAttemptTimeoutMs =
                        typeof req.attemptTimeoutMs === 'number' &&
                        Number.isFinite(req.attemptTimeoutMs) &&
                        req.attemptTimeoutMs >= 3_000
                            ? req.attemptTimeoutMs
                            : hasGroundingTools
                            ? 45_000
                            : 40_000;
                    const attemptTimeoutMs =
                        remainingBeforeAttemptMs !== null
                            ? Math.min(baseAttemptTimeoutMs, Math.max(3_000, remainingBeforeAttemptMs - 500))
                            : baseAttemptTimeoutMs;
                    const abortController = new AbortController();
                    config.abortSignal = abortController.signal;

                    let timeoutHandle: NodeJS.Timeout | null = null;
                    const response = await Promise.race([
                        ai.models.generateContent({
                            model: modelName,
                            contents: [{ role: 'user', parts }],
                            config,
                        }),
                        new Promise<never>((_, reject) => {
                            timeoutHandle = setTimeout(() => {
                                abortController.abort();
                                reject(
                                    new Error(
                                        `[INFERENCE_ATTEMPT_TIMEOUT] ${modelName} superó el presupuesto de ${Math.round(
                                            attemptTimeoutMs / 1000
                                        )}s.`
                                    )
                                );
                            }, attemptTimeoutMs);
                        }),
                    ]).finally(() => {
                        if (timeoutHandle) clearTimeout(timeoutHandle);
                    });

                    const text = (response.text || '').trim();
                    if (!text) {
                        throw new Error(`Respuesta vacía desde ${modelName}`);
                    }

                    const candidate = response.candidates?.[0];
                    const { sources, queries } = this.extractGroundingData(candidate);

                    // Compuerta Fail-Closed: prohibido aceptar respuestas de memoria cuando se exige evidencia verificada
                    if (req.requireGroundedEvidence && sources.length === 0) {
                        throw new UngroundedEvidenceError(
                            `[FAIL-CLOSED GROUNDING] ${modelName} respondió sin consultar fuentes web verificables (groundingSources = 0).`
                        );
                    }

                    const latencyMs = Date.now() - startTime;

                    this.recordTelemetryEvent({
                        tier,
                        model: modelName,
                        module: req.module,
                        latencyMs,
                        cached: false,
                        success: true,
                    });

                    if (req.tenantId) {
                        const usageMeta = (response as any)?.usageMetadata;
                        const promptTokens = Number(usageMeta?.promptTokenCount || 0);
                        const outputTokens = Number(usageMeta?.candidatesTokenCount || 0);
                        TenantMetricsService.recordAiUsage({
                            accountId: req.tenantId,
                            isEduSandbox: req.isEduSandbox,
                            cacheHit: false,
                            tier,
                            tokensInput: promptTokens,
                            tokensOutput: outputTokens,
                        }).catch(() => {});
                    }

                    // Prohibido contaminar `ai_inference_cache` cuando `bypassCache: true`, `dataClassification === 'TENANT_PRIVATE'`
                    // o cuando `useGoogleSearch` estaba activo sin fuentes verificadas.
                    const canPersistCache =
                        isCacheable &&
                        !isPrivateNoPersist &&
                        Boolean(cacheKey) &&
                        !(req.useGoogleSearch && sources.length === 0);

                    if (canPersistCache) {
                        this.setMemoryInferenceCache(cacheKey, {
                            text,
                            model: modelName,
                            tierUsed: tier,
                            groundingSources: sources,
                            webSearchQueries: queries,
                            expiresAt: Date.now() + MEMORY_INFERENCE_TTL_MS,
                        });
                        const cacheTtl = computeThirtyDayTtlTimestamp();
                        db.collection(this.CACHE_COLLECTION)
                            .doc(cacheKey)
                            .set({
                                cacheKey,
                                tenantId: req.tenantId ? req.tenantId.trim() : null,
                                hasMedia: Boolean(req.media && req.media.length > 0),
                                module: req.module,
                                model: modelName,
                                tierUsed: tier,
                                text,
                                groundingSources: sources,
                                webSearchQueries: queries,
                                expiresAt: cacheTtl,
                                ttlExpiresAt: cacheTtl,
                                createdAt: new Date().toISOString(),
                            })
                            .catch(() => { });
                    }

                    return {
                        text,
                        model: modelName,
                        tierUsed: tier,
                        latencyMs,
                        requiresHumanApproval: Boolean(req.requireHITL),
                        cached: false,
                        groundingSources: sources,
                        webSearchQueries: queries,
                        rawCandidate: candidate,
                    };
                } catch (err: any) {
                    lastError = err instanceof Error ? err : new Error(String(err));
                    const msg = lastError.message || '';
                    const safeLogMsg = isPrivateNoPersist
                        ? '[TENANT_PRIVATE_ERROR_REDACTED]'
                        : ConfidentialityAirlockService.scrubDeterministicPii(msg, req.countryCode).scrubbed.slice(
                              0,
                              240
                          );
                    this.recordTelemetryEvent({
                        tier,
                        model: modelName,
                        module: req.module,
                        latencyMs: Date.now() - startTime,
                        cached: false,
                        success: false,
                        errorMsg: safeLogMsg,
                    });
                    if (!isPrivateNoPersist) {
                        console.warn(
                            `[SWARM-IA] Fallo en ${tier} (${modelName}) [Intento ${attempt + 1}/${this.MAX_RETRIES_PER_TIER + 1}]: ${safeLogMsg}`
                        );
                    }

                    // Si la API key en sí es inválida, no reintentar inútilmente
                    if (msg.includes('API_KEY_INVALID') || msg.includes('API key not valid')) {
                        throw new AISwarmUnavailableError(
                            `Credencial GEMINI_API_KEY rechazada por Google AI: ${msg}`,
                            'GEMINI_API_KEY_INVALID'
                        );
                    }

                    // Si la cuenta de Google AI Studio tiene los créditos de prepago agotados (HTTP 402), abortar de inmediato
                    if (msg.includes('prepayment credits are depleted') || msg.includes('"code":402')) {
                        throw new AISwarmUnavailableError(
                            'Créditos de prepago agotados en Google AI Studio para la GEMINI_API_KEY configurada (HTTP 402). Recargue saldo o vincule facturación activa (Pay-As-You-Go) en https://ai.studio/projects sobre minreport-8f2a8.',
                            'GEMINI_BILLING_DEPLETED'
                        );
                    }

                    // Resolución local por request (cero mutación global de SWARM_MODELS): si Google indica un slug de reemplazo directo, usarlo solo en esta solicitud
                    const suggestedModelMatch = msg.match(/use models\/([a-zA-Z0-9._-]+)/i);
                    if (
                        (msg.includes('NOT_FOUND') || msg.includes('no longer available')) &&
                        suggestedModelMatch &&
                        suggestedModelMatch[1] &&
                        suggestedModelMatch[1] !== modelName
                    ) {
                        const replacementModel = suggestedModelMatch[1].trim();
                        if (!triedModelsInTier.has(replacementModel)) {
                            console.info(
                                `[SWARM-IA] Fallback local en ${tier}: ${modelName} -> ${replacementModel}`
                            );
                            modelName = replacementModel;
                            triedModelsInTier.add(replacementModel);
                            continue;
                        }
                    }

                    // Si el modelo puntual no está habilitado, no existe, agotó cuota puntual (429) o excedió timeout, probar candidato hermano del mismo tier o saltar al siguiente nivel
                    if (
                        msg.includes('PERMISSION_DENIED') ||
                        msg.includes('NOT_FOUND') ||
                        msg.includes('is not found') ||
                        msg.includes('RESOURCE_EXHAUSTED') ||
                        msg.includes('"code":429') ||
                        msg.includes('INFERENCE_ATTEMPT_TIMEOUT') ||
                        msg.includes('DEADLINE_EXCEEDED')
                    ) {
                        const fallbacks = SWARM_TIER_FALLBACK_CANDIDATES[tier] || [];
                        const nextCandidate = fallbacks.find((cand) => !triedModelsInTier.has(cand));
                        if (nextCandidate && attempt < this.MAX_RETRIES_PER_TIER) {
                            console.info(
                                `[SWARM-IA] Conmutando dentro de ${tier}: ${modelName} -> ${nextCandidate}`
                            );
                            modelName = nextCandidate;
                            triedModelsInTier.add(nextCandidate);
                            continue;
                        }
                        break;
                    }

                    if (err instanceof UngroundedEvidenceError) {
                        hadUngroundedAttempt = true;
                        if (attempt >= 1) {
                            // Tras un reintento con directiva reforzada en este tier, saltar sin demora al siguiente modelo del enjambre
                            break;
                        }
                        if (maxTotalBudgetMs !== null && maxTotalBudgetMs - (Date.now() - startTime) < 3_000) {
                            break;
                        }
                        await this.sleep(250 + Math.round(Math.random() * 250));
                        continue;
                    }

                    if (attempt < this.MAX_RETRIES_PER_TIER) {
                        const waitMs = this.computeBackoffMs(attempt);
                        if (maxTotalBudgetMs !== null && maxTotalBudgetMs - (Date.now() - startTime) - waitMs < 2_500) {
                            break;
                        }
                        await this.sleep(waitMs);
                    }
                }
            }
        }

        if (lastError instanceof UngroundedEvidenceError) {
            throw lastError;
        }

        throw new AISwarmUnavailableError(
            `Enjambre Gemini agotó todos los niveles sin éxito. Último error: ${lastError?.message || 'Desconocido'}`,
            'AI_SWARM_EXHAUSTED'
        );
    }

    /**
     * Ejecución estructurada con validación tipada Zod.
     * Garantiza `bypassCache: true` explícito cuando se solicita o cuando `dataClassification === 'TENANT_PRIVATE'`.
     */
    public static async generateStructured<T>(
        req: AIInferenceRequest,
        zodSchema?: z.ZodType<T, z.ZodTypeDef, any>
    ): Promise<{ data: T; meta: AIInferenceResponse }> {
        const mustBypassCache =
            req.bypassCache === true || req.dataClassification === 'TENANT_PRIVATE';
        const effectiveReq: AIInferenceRequest = {
            ...req,
            useGoogleSearch: req.useGoogleSearch === true,
            bypassCache: mustBypassCache,
            responseMimeType: req.useGoogleSearch || req.useUrlContext ? undefined : req.responseMimeType || 'application/json',
        };
        if (req[PRE_SANITIZED_PROMPT_SYMBOL] === true) {
            ResilientAIClient.markRequestPreSanitized(effectiveReq);
        }

        const response = await this.generate(effectiveReq);
        const preferObject = isZodObjectSchema(zodSchema);
        const jsonStr = this.extractJsonString(response.text, preferObject);
        const parsed = normalizeStructuredJsonForSchema(JSON.parse(jsonStr), zodSchema);
        const validated = zodSchema ? zodSchema.parse(parsed) : (parsed as T);

        return {
            data: validated,
            meta: response,
        };
    }

    /**
     * Generación de iconografía ISO 7000 y diagramas técnicos limpios (Nano Banana Pro gemini-3-pro-image -> Imagen 4.0 -> 3.0)
     * Incluye caché determinista SHA-256 en memoria L1 y Firestore L2 (`ai_inference_cache`) para evitar facturación duplicada.
     */
    public static async generateTechnicalImage(req: TechnicalImageRequest): Promise<TechnicalImageResponse> {
        const startTime = Date.now();
        const sanitizedPrompt = this.sanitizePromptForLey21719(req.prompt || '').trim();
        const outputMimeType = req.outputMimeType || 'image/png';
        const aspectRatio = req.aspectRatio || '1:1';
        const cacheKey = `img_${createHash('sha256')
            .update(`${aspectRatio}|${outputMimeType}|${sanitizedPrompt}`)
            .digest('hex')}`;

        const memHit = memoryTechnicalImageCache.get(cacheKey);
        if (memHit && memHit.base64Data) {
            return {
                ...memHit,
                latencyMs: Date.now() - startTime,
            };
        }

        try {
            const snap = await db.collection(this.CACHE_COLLECTION).doc(cacheKey).get();
            if (snap.exists) {
                const d = snap.data() || {};
                let resolvedBase64: string | null =
                    typeof d.base64Data === 'string' && d.base64Data.length > 0 ? d.base64Data : null;
                let resolvedMimeType: string = d.mimeType || outputMimeType;

                if (!resolvedBase64 && typeof d.imageSha256 === 'string' && /^[a-f0-9]{64}$/i.test(d.imageSha256)) {
                    let storagePath =
                        typeof d.casStoragePath === 'string' && d.casStoragePath.length > 0
                            ? d.casStoragePath
                            : undefined;

                    if (!storagePath) {
                        const globalHit = await CasStorageService.preflightCheck(d.imageSha256, 'GLOBAL_OEM');
                        const symHit =
                            globalHit || (await CasStorageService.preflightCheck(d.imageSha256, 'SYMBOLOGY_MASTER'));
                        storagePath = symHit?.storagePath;
                        if (symHit?.mimeType) {
                            resolvedMimeType = symHit.mimeType;
                        }
                    }

                    if (storagePath) {
                        const casBlob = await CasStorageService.readCasBlob(storagePath);
                        if (casBlob && casBlob.buffer.length > 0) {
                            resolvedBase64 = casBlob.buffer.toString('base64');
                            resolvedMimeType = casBlob.contentType || resolvedMimeType;
                        }
                    }
                }

                if (resolvedBase64) {
                    const hit: TechnicalImageResponse = {
                        base64Data: resolvedBase64,
                        mimeType: resolvedMimeType,
                        modelUsed: d.modelUsed || IMAGE_GEN_MODELS[0],
                        latencyMs: Date.now() - startTime,
                    };
                    if (memoryTechnicalImageCache.size >= MAX_MEMORY_TECHNICAL_IMAGES) {
                        const oldest = memoryTechnicalImageCache.keys().next().value;
                        if (oldest) memoryTechnicalImageCache.delete(oldest);
                    }
                    memoryTechnicalImageCache.set(cacheKey, hit);
                    return hit;
                }
            }
        } catch {
            // Continuar hacia generación en vivo si la caché no responde
        }

        const ai = await this.getSDKClient();
        let lastErr: Error | null = null;

        const persistGeneratedImage = (res: TechnicalImageResponse) => {
            if (memoryTechnicalImageCache.size >= MAX_MEMORY_TECHNICAL_IMAGES) {
                const oldest = memoryTechnicalImageCache.keys().next().value;
                if (oldest) memoryTechnicalImageCache.delete(oldest);
            }
            memoryTechnicalImageCache.set(cacheKey, res);

            void (async () => {
                const rawBuf = Buffer.from(res.base64Data, 'base64');
                const digested = await MediaDigestorServer.digestImage(rawBuf, 'IMAGE_TECHNICAL_HD');
                const cas = await CasStorageService.persistDigestedBinary(digested, {
                    scope: 'GLOBAL_OEM',
                    actorUid: 'resilient-ai-image-cache',
                    originalFilename: `${cacheKey}.${digested.extension}`,
                    clientOriginalBytes: rawBuf.length,
                });

                const imgCacheTtl = computeThirtyDayTtlTimestamp();
                await db.collection(this.CACHE_COLLECTION).doc(cacheKey).set({
                    cacheKey,
                    module: 'opermaq',
                    modelUsed: res.modelUsed,
                    mimeType: cas.mimeType,
                    aspectRatio,
                    imageSha256: cas.sha256,
                    casStoragePath: cas.storagePath,
                    casDownloadUrl: cas.downloadUrl,
                    originalBytes: cas.originalBytes,
                    optimizedBytes: cas.optimizedBytes,
                    savingsPct: cas.savingsPct ?? 0,
                    expiresAt: imgCacheTtl,
                    ttlExpiresAt: imgCacheTtl,
                    createdAt: new Date().toISOString(),
                });
            })().catch(() => { });
        };

        for (const modelName of IMAGE_GEN_MODELS) {
            try {
                if (modelName.startsWith('gemini-')) {
                    const response = await ai.models.generateContent({
                        model: modelName,
                        contents: [{ role: 'user', parts: [{ text: sanitizedPrompt }] }],
                        config: {
                            responseModalities: ['IMAGE'],
                            imageConfig: {
                                aspectRatio,
                            },
                        },
                    });
                    const imgPart = response.candidates?.[0]?.content?.parts?.find(
                        (p: any) => p?.inlineData?.data
                    );
                    if (!imgPart?.inlineData?.data) {
                        throw new Error(`Sin bytes de imagen desde ${modelName}`);
                    }
                    const result: TechnicalImageResponse = {
                        base64Data: imgPart.inlineData.data,
                        mimeType: imgPart.inlineData.mimeType || outputMimeType,
                        modelUsed: modelName,
                        latencyMs: Date.now() - startTime,
                    };
                    persistGeneratedImage(result);
                    return result;
                }

                const response = await ai.models.generateImages({
                    model: modelName,
                    prompt: sanitizedPrompt,
                    config: {
                        numberOfImages: 1,
                        outputMimeType,
                        aspectRatio,
                    },
                });

                const imageBytes = response.generatedImages?.[0]?.image?.imageBytes;
                if (!imageBytes) {
                    throw new Error(`Sin bytes de imagen desde ${modelName}`);
                }

                const result: TechnicalImageResponse = {
                    base64Data: imageBytes,
                    mimeType: outputMimeType,
                    modelUsed: modelName,
                    latencyMs: Date.now() - startTime,
                };
                persistGeneratedImage(result);
                return result;
            } catch (err: any) {
                lastErr = err instanceof Error ? err : new Error(String(err));
                console.warn(`[SWARM-IMAGEN] Fallo en ${modelName}: ${lastErr.message}`);
            }
        }

        throw new AISwarmUnavailableError(
            `Generación gráfica técnica Gemini Image no disponible: ${lastErr?.message || 'Error desconocido'}`,
            'IMAGEN_UNAVAILABLE'
        );
    }

    /**
     * Normalización L2 obligatoria para embeddings truncados Matryoshka (768d)
     */
    public static normalizeL2(vec: number[]): number[] {
        let normSq = 0;
        for (let i = 0; i < vec.length; i++) {
            normSq += vec[i] * vec[i];
        }
        const norm = Math.sqrt(normSq);
        if (norm <= 1e-12) return vec;
        return vec.map((v) => Number((v / norm).toFixed(7)));
    }

    /**
     * Similitud coseno determinista entre dos vectores de igual dimensión
     */
    public static cosineSimilarity(a: number[], b: number[]): number {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
            return 0;
        }
        let dot = 0;
        let normA = 0;
        let normB = 0;
        for (let i = 0; i < a.length; i++) {
            dot += a[i] * b[i];
            normA += a[i] * a[i];
            normB += b[i] * b[i];
        }
        const denom = Math.sqrt(normA) * Math.sqrt(normB);
        return denom > 1e-12 ? dot / denom : 0;
    }

    /**
     * Generación de Embeddings Matryoshka (`gemini-embedding-001` @ 768 dimensiones por defecto)
     * Incluye sanitización determinista Ley N° 21.719 pre-inferencia y aislamiento por `tenantId`
     * (default `'GLOBAL_VAULT'`) en la caché LRU + Firestore `ai_inference_cache`.
     */
    public static async embedText(text: string, options: EmbeddingOptions = {}): Promise<number[]> {
        const sanitizedInput = ConfidentialityAirlockService.scrubDeterministicPii(text || '').scrubbed;
        const clean = sanitizedInput.slice(0, 16000);
        const dim = options.outputDimensionality || 768;
        if (!clean) {
            return new Array(dim).fill(0);
        }

        const taskType = options.taskType || 'SEMANTIC_SIMILARITY';
        const effectiveTenantId = (options.tenantId || '').trim() || 'GLOBAL_VAULT';
        const safeTitle = options.title
            ? ConfidentialityAirlockService.scrubDeterministicPii(options.title).scrubbed.slice(0, 200)
            : '';
        const cacheKey = `emb_${dim}_${createHash('sha256')
            .update(`${effectiveTenantId}|${taskType}|${safeTitle}|${clean}`)
            .digest('hex')}`;

        if (!options.bypassCache) {
            const inMem = memoryEmbeddingCache.get(cacheKey);
            if (inMem && inMem.length === dim) {
                return inMem;
            }
            try {
                const snap = await db.collection(this.CACHE_COLLECTION).doc(cacheKey).get();
                if (snap.exists) {
                    const values = snap.data()?.embedding;
                    if (Array.isArray(values) && values.length === dim) {
                        if (memoryEmbeddingCache.size >= MAX_MEMORY_EMBEDDINGS) {
                            const oldest = memoryEmbeddingCache.keys().next().value;
                            if (oldest) memoryEmbeddingCache.delete(oldest);
                        }
                        memoryEmbeddingCache.set(cacheKey, values);
                        return values;
                    }
                }
            } catch {
                // Continuar hacia la API en vivo
            }
        }

        const ai = await this.getSDKClient();
        let lastErr: Error | null = null;

        for (const modelName of EMBEDDING_MODELS) {
            try {
                const config: Record<string, any> = {
                    taskType,
                    outputDimensionality: dim,
                };
                if (safeTitle && taskType === 'RETRIEVAL_DOCUMENT') {
                    config.title = safeTitle;
                }

                const resp = await ai.models.embedContent({
                    model: modelName,
                    contents: clean,
                    config,
                });

                const rawValues = resp.embeddings?.[0]?.values;
                if (!Array.isArray(rawValues) || rawValues.length === 0) {
                    throw new Error(`Vector vacío desde ${modelName}`);
                }

                const sliced = rawValues.length > dim ? rawValues.slice(0, dim) : rawValues;
                const normalized = this.normalizeL2(sliced);

                if (memoryEmbeddingCache.size >= MAX_MEMORY_EMBEDDINGS) {
                    const oldest = memoryEmbeddingCache.keys().next().value;
                    if (oldest) memoryEmbeddingCache.delete(oldest);
                }
                memoryEmbeddingCache.set(cacheKey, normalized);

                const embCacheTtl = computeThirtyDayTtlTimestamp();
                db.collection(this.CACHE_COLLECTION)
                    .doc(cacheKey)
                    .set({
                        cacheKey,
                        tenantId: effectiveTenantId,
                        module: 'core',
                        model: modelName,
                        taskType,
                        dim,
                        embedding: normalized,
                        expiresAt: embCacheTtl,
                        ttlExpiresAt: embCacheTtl,
                        createdAt: new Date().toISOString(),
                    })
                    .catch(() => { });

                return normalized;
            } catch (err: any) {
                lastErr = err instanceof Error ? err : new Error(String(err));
                console.warn(`[SWARM-EMBED] Fallo en ${modelName}: ${lastErr.message}`);
            }
        }

        throw new AISwarmUnavailableError(
            `Servicio de embeddings Gemini no disponible: ${lastErr?.message || 'Error desconocido'}`,
            'EMBEDDING_UNAVAILABLE'
        );
    }

    /**
     * Embeddings en lote respetando sanitización Ley N° 21.719 y aislamiento por `tenantId` en caché individual
     */
    public static async embedBatch(texts: string[], options: EmbeddingOptions = {}): Promise<number[][]> {
        const effectiveTenantId = (options.tenantId || '').trim() || 'GLOBAL_VAULT';
        const scopedOptions: EmbeddingOptions = {
            ...options,
            tenantId: effectiveTenantId,
        };
        const results: number[][] = [];
        for (const txt of texts) {
            const scrubbedTxt = ConfidentialityAirlockService.scrubDeterministicPii(txt || '').scrubbed;
            results.push(await this.embedText(scrubbedTxt, scopedOptions));
        }
        return results;
    }

    /**
     * Creación opcional de Context Cache explícito en Gemini para manuales extensos (>32k tokens)
     * Retorna `name` del recurso cacheado o `null` si el documento es menor al umbral mínimo.
     * Sanitiza previamente `displayName`, `systemInstruction` y `contentsText` bajo Ley N° 21.719.
     */
    public static async createContextCache(params: {
        displayName: string;
        systemInstruction?: string;
        contentsText?: string;
        fileParts?: FileUriPart[];
        ttlSeconds?: number;
        tier?: SwarmTier;
    }): Promise<string | null> {
        try {
            const ai = await this.getSDKClient();
            const modelName = SWARM_MODELS[params.tier || 'SECONDARY'];
            const safeDisplayName = this.sanitizePromptForLey21719(params.displayName || '').slice(0, 120);
            const safeSystemInstruction = params.systemInstruction
                ? this.sanitizePromptForLey21719(params.systemInstruction)
                : undefined;
            const safeContentsText = params.contentsText
                ? this.sanitizePromptForLey21719(params.contentsText)
                : undefined;

            const parts: any[] = [];
            if (params.fileParts) {
                for (const fp of params.fileParts) {
                    parts.push({ fileData: { fileUri: fp.fileUri, mimeType: fp.mimeType } });
                }
            }
            if (safeContentsText) {
                parts.push({ text: safeContentsText });
            }
            if (parts.length === 0) return null;

            const cache = await (ai as any).caches?.create?.({
                model: modelName,
                config: {
                    displayName: safeDisplayName,
                    systemInstruction: safeSystemInstruction,
                    contents: [{ role: 'user', parts }],
                    ttl: `${Math.max(300, params.ttlSeconds || 1800)}s`,
                },
            });

            return typeof cache?.name === 'string' ? cache.name : null;
        } catch {
            // Context caching es una optimización transparente; nunca bloquea el flujo principal
            return null;
        }
    }

    private static setMemoryDecisionCache(cacheKey: string, entry: CachedDecisionL1Entry): void {
        if (memoryDecisionCache.size >= MAX_MEMORY_DECISION_ENTRIES) {
            const oldestKey = memoryDecisionCache.keys().next().value;
            if (oldestKey) memoryDecisionCache.delete(oldestKey);
        }
        memoryDecisionCache.set(cacheKey, entry);
    }

    private static sanitizeDecisionQuestions(
        questions: Record<string, DecisionQuestion>,
        countryCode?: string
    ): Record<string, DecisionQuestion> {
        const sanitized: Record<string, DecisionQuestion> = {};
        for (const [qKey, q] of Object.entries(questions)) {
            const cleanInstructions = this.sanitizePromptForLey21719(q.instructions, countryCode);
            if (q.type === 'noul') {
                sanitized[qKey] = {
                    type: 'noul',
                    instructions: cleanInstructions,
                    ...(q.criteria
                        ? {
                              criteria: {
                                  true_description: this.sanitizePromptForLey21719(
                                      q.criteria.true_description,
                                      countryCode
                                  ),
                                  false_description: this.sanitizePromptForLey21719(
                                      q.criteria.false_description,
                                      countryCode
                                  ),
                              },
                          }
                        : {}),
                };
            } else if (q.type === 'choice') {
                const cleanCriteria: Record<string, string> = {};
                for (const [optKey, desc] of Object.entries(q.criteria)) {
                    cleanCriteria[optKey] = desc ? this.sanitizePromptForLey21719(desc, countryCode) : '';
                }
                sanitized[qKey] = {
                    type: 'choice',
                    instructions: cleanInstructions,
                    criteria: cleanCriteria,
                };
            } else {
                sanitized[qKey] = {
                    type: 'score',
                    instructions: cleanInstructions,
                    criteria: q.criteria.map((lvl) => this.sanitizePromptForLey21719(lvl, countryCode)),
                };
            }
        }
        return sanitized;
    }

    private static computeDecisionCacheKey(params: {
        req: AIDecisionRequest;
        sanitizedInputText: string;
        sanitizedQuestions: Record<string, DecisionQuestion>;
    }): string {
        const { req, sanitizedInputText, sanitizedQuestions } = params;
        const effectiveScope =
            req.dataClassification === 'GLOBAL_OEM' ? 'GLOBAL_OEM' : req.tenantId || 'GLOBAL';
        const mediaDigests = (req.media || []).map((m) => ({
            mime: m.mimeType.split(';')[0].trim().toLowerCase(),
            res: m.resolution || '',
            digest: createHash('sha256')
                .update(m.dataBase64 || m.uri || '')
                .digest('hex'),
        }));
        const canonicalPayload = JSON.stringify({
            v: '1.0-decisions',
            scope: effectiveScope,
            module: req.module,
            model: DECISION_MODEL,
            text: sanitizedInputText,
            mediaDigests,
            questions: sanitizedQuestions,
        });
        return `dec_${createHash('sha256').update(canonicalPayload).digest('hex')}`;
    }

    private static buildDecisionsApiPayload(params: {
        sanitizedInputText: string;
        media?: AIDecisionMediaPart[];
        sanitizedQuestions: Record<string, DecisionQuestion>;
    }): Record<string, any> {
        const inputBlocks: Record<string, any>[] = [];

        for (const m of params.media || []) {
            const baseMime = m.mimeType.split(';')[0].trim().toLowerCase();
            const sourcePart = m.dataBase64 ? { data: m.dataBase64 } : { uri: m.uri };

            if (baseMime === 'application/pdf') {
                inputBlocks.push({
                    type: 'document',
                    ...sourcePart,
                    mime_type: 'application/pdf',
                });
            } else if (baseMime.startsWith('image/')) {
                inputBlocks.push({
                    type: 'image',
                    ...sourcePart,
                    mime_type: baseMime,
                    ...(m.resolution ? { resolution: m.resolution } : {}),
                });
            } else if (baseMime.startsWith('audio/')) {
                inputBlocks.push({
                    type: 'audio',
                    ...sourcePart,
                    mime_type: baseMime,
                });
            } else if (baseMime.startsWith('video/')) {
                inputBlocks.push({
                    type: 'video',
                    ...sourcePart,
                    mime_type: baseMime,
                    ...(m.resolution
                        ? { resolution: m.resolution === 'ultra_high' ? 'high' : m.resolution }
                        : {}),
                });
            }
        }

        if (params.sanitizedInputText.length > 0) {
            inputBlocks.push({
                type: 'text',
                text: params.sanitizedInputText,
            });
        }

        return {
            model: DECISION_MODEL,
            input: inputBlocks,
            questions: params.sanitizedQuestions,
        };
    }

    private static normalizeDecisionAnswers(
        rawAnswers: unknown,
        questions: Record<string, DecisionQuestion>
    ): Record<string, AIDecisionAnswer> {
        if (!rawAnswers || typeof rawAnswers !== 'object') {
            throw new Error('Respuesta sin objeto `answers` desde Gemini Decisions API.');
        }

        const record = rawAnswers as Record<string, any>;
        const out: Record<string, AIDecisionAnswer> = {};
        const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

        for (const [qKey, q] of Object.entries(questions)) {
            const raw = record[qKey];
            if (!raw || typeof raw !== 'object') {
                throw new Error(`Falta respuesta para la pregunta "${qKey}" en Decisions API.`);
            }

            if (q.type === 'noul') {
                const pYes = Number(raw.noul);
                if (!Number.isFinite(pYes)) {
                    throw new Error(`Probabilidad \`noul\` inválida para "${qKey}".`);
                }
                const noul = clamp(pYes, 0.01, 0.99);
                const rawConf = Number(raw.confidence);
                const confidence = Number.isFinite(rawConf)
                    ? clamp(rawConf, 0, 1)
                    : Math.max(noul, 1 - noul);
                out[qKey] = { type: 'noul', noul, confidence };
            } else if (q.type === 'choice') {
                const optionKeys = Object.keys(q.criteria).sort();
                const rawProbs = raw.probabilities && typeof raw.probabilities === 'object' ? raw.probabilities : {};
                const probabilities: Record<string, number> = {};
                let probSum = 0;
                for (const optKey of optionKeys) {
                    const val = Number(rawProbs[optKey]);
                    const cleanVal = Number.isFinite(val) && val >= 0 ? val : 0;
                    probabilities[optKey] = cleanVal;
                    probSum += cleanVal;
                }
                if (probSum > 0) {
                    for (const optKey of optionKeys) {
                        probabilities[optKey] = Number((probabilities[optKey] / probSum).toFixed(6));
                    }
                }

                let chosen =
                    typeof raw.choice === 'string' &&
                    Object.prototype.hasOwnProperty.call(q.criteria, raw.choice)
                        ? raw.choice
                        : '';
                if (!chosen) {
                    chosen = optionKeys.reduce(
                        (best, k) => ((probabilities[k] ?? 0) > (probabilities[best] ?? 0) ? k : best),
                        optionKeys[0]
                    );
                }
                if (probSum === 0) {
                    probabilities[chosen] = 1;
                }
                const rawConf = Number(raw.confidence);
                const confidence = Number.isFinite(rawConf)
                    ? clamp(rawConf, 0, 1)
                    : clamp(probabilities[chosen] ?? 0, 0, 1);

                out[qKey] = { type: 'choice', choice: chosen, probabilities, confidence };
            } else {
                const maxIdx = q.criteria.length - 1;
                const rawScore = Number(raw.score);
                if (!Number.isFinite(rawScore)) {
                    throw new Error(`Puntaje \`score\` inválido para "${qKey}".`);
                }
                const score = clamp(rawScore, 0, maxIdx);
                const legend: Record<string, string> = {};
                const probabilities: Record<string, number> = {};
                const rawProbs = raw.probabilities && typeof raw.probabilities === 'object' ? raw.probabilities : {};

                let probSum = 0;
                for (let i = 0; i <= maxIdx; i++) {
                    const key = String(i);
                    legend[key] = q.criteria[i];
                    const val = Number(rawProbs[key]);
                    const cleanVal = Number.isFinite(val) && val >= 0 ? val : 0;
                    probabilities[key] = cleanVal;
                    probSum += cleanVal;
                }
                if (probSum > 0) {
                    for (let i = 0; i <= maxIdx; i++) {
                        const key = String(i);
                        probabilities[key] = Number((probabilities[key] / probSum).toFixed(6));
                    }
                } else {
                    probabilities[String(Math.round(score))] = 1;
                }
                const rawConf = Number(raw.confidence);
                const confidence = Number.isFinite(rawConf)
                    ? clamp(rawConf, 0, 1)
                    : clamp(Math.max(...Object.values(probabilities), 0), 0, 1);

                out[qKey] = { type: 'score', score, legend, probabilities, confidence };
            }
        }

        return out;
    }

    /**
     * Transporte REST aislado para `POST /v1beta/decisions` (permite intercepción determinista en pruebas).
     */
    public static async invokeDecisionsRestTransport(params: {
        endpointUrl: string;
        apiKey: string;
        payload: Record<string, any>;
        timeoutMs: number;
    }): Promise<{ status: number; body: any }> {
        const res = await fetch(params.endpointUrl, {
            method: 'POST',
            headers: {
                'x-goog-api-key': params.apiKey,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(params.payload),
            signal: AbortSignal.timeout(params.timeoutMs),
        });
        const body = await res.json().catch(() => ({}));
        return { status: res.status, body };
    }

    private static async executeDecisionFallbackOnSwarm(params: {
        req: AIDecisionRequest;
        sanitizedInputText: string;
        sanitizedQuestions: Record<string, DecisionQuestion>;
    }): Promise<{
        answers: Record<string, AIDecisionAnswer>;
        model: string;
        usage: AIDecisionUsage;
    }> {
        const { req, sanitizedInputText, sanitizedQuestions } = params;
        const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

        const schemaProperties: Record<string, any> = {};
        const requiredKeys: string[] = [];
        const questionPrompts: string[] = [];

        for (const [qKey, q] of Object.entries(sanitizedQuestions)) {
            requiredKeys.push(qKey);
            if (q.type === 'noul') {
                schemaProperties[qKey] = {
                    type: Type.OBJECT,
                    properties: {
                        noul: { type: Type.NUMBER },
                    },
                    required: ['noul'],
                };
                const critHint = q.criteria
                    ? ` [SI: ${q.criteria.true_description} | NO: ${q.criteria.false_description}]`
                    : '';
                questionPrompts.push(
                    `- "${qKey}" (tipo noul): ${q.instructions}${critHint}. Devuelve \`noul\` como probabilidad calibrada entre 0.01 y 0.99.`
                );
            } else if (q.type === 'choice') {
                const optionKeys = Object.keys(q.criteria).sort();
                schemaProperties[qKey] = {
                    type: Type.OBJECT,
                    properties: {
                        choice: { type: Type.STRING, enum: optionKeys },
                        confidence: { type: Type.NUMBER },
                    },
                    required: ['choice', 'confidence'],
                };
                const optsText = optionKeys
                    .map((k) => `${k}${q.criteria[k] ? `: ${q.criteria[k]}` : ''}`)
                    .join(' | ');
                questionPrompts.push(
                    `- "${qKey}" (tipo choice): ${q.instructions}. Opciones válidas: [${optsText}]. Devuelve \`choice\` y \`confidence\` (0..1).`
                );
            } else {
                const maxIdx = q.criteria.length - 1;
                schemaProperties[qKey] = {
                    type: Type.OBJECT,
                    properties: {
                        level_index: { type: Type.INTEGER },
                        confidence: { type: Type.NUMBER },
                    },
                    required: ['level_index', 'confidence'],
                };
                const levelsText = q.criteria.map((desc, idx) => `${idx}=${desc}`).join(' | ');
                questionPrompts.push(
                    `- "${qKey}" (tipo score 0..${maxIdx}): ${q.instructions}. Niveles: [${levelsText}]. Devuelve \`level_index\` entero (0..${maxIdx}) y \`confidence\` (0..1).`
                );
            }
        }

        const inlineMedia: InlineMediaPart[] = [];
        const fileParts: FileUriPart[] = [];
        for (const m of req.media || []) {
            const cleanMime = m.mimeType.split(';')[0].trim().toLowerCase();
            if (m.dataBase64) {
                inlineMedia.push({ mimeType: cleanMime, dataBase64: m.dataBase64 });
            } else if (m.uri) {
                fileParts.push({ fileUri: m.uri, mimeType: cleanMime });
            }
        }

        const prompt = [
            'Evalúa de manera estricta, determinista e independiente cada pregunta cerrada sobre el contenido adjunto y devuelve ÚNICAMENTE el JSON exacto según el esquema.',
            sanitizedInputText ? `\nENTRADA COMPARTIDA:\n"""\n${sanitizedInputText}\n"""` : '',
            `\nPREGUNTAS A EVALUAR:\n${questionPrompts.join('\n')}`,
        ]
            .filter(Boolean)
            .join('\n');

        const genRes = await this.generate({
            module: req.module,
            tenantId: req.tenantId,
            isEduSandbox: req.isEduSandbox,
            countryCode: req.countryCode,
            dataClassification: req.dataClassification,
            preferredTier: 'ANCHOR_HA',
            thinkingLevel: 'none',
            temperature: 0,
            bypassCache: true,
            prompt,
            media: inlineMedia.length > 0 ? inlineMedia : undefined,
            fileParts: fileParts.length > 0 ? fileParts : undefined,
            responseMimeType: 'application/json',
            responseSchema: {
                type: Type.OBJECT,
                properties: schemaProperties,
                required: requiredKeys,
            },
        });

        const parsed = JSON.parse(this.extractJsonString(genRes.text)) as Record<string, any>;
        const answers: Record<string, AIDecisionAnswer> = {};

        for (const [qKey, q] of Object.entries(sanitizedQuestions)) {
            const rawItem = parsed?.[qKey] || {};
            if (q.type === 'noul') {
                const rawVal = Number(rawItem?.noul);
                const noul = Number.isFinite(rawVal) ? clamp(rawVal, 0.01, 0.99) : 0.5;
                answers[qKey] = {
                    type: 'noul',
                    noul,
                    confidence: Math.max(noul, 1 - noul),
                };
            } else if (q.type === 'choice') {
                const optionKeys = Object.keys(q.criteria).sort();
                const rawChoice = String(rawItem?.choice || '');
                const choice = Object.prototype.hasOwnProperty.call(q.criteria, rawChoice)
                    ? rawChoice
                    : optionKeys[0];
                const rawConf = Number(rawItem?.confidence);
                const confidence = Number.isFinite(rawConf) ? clamp(rawConf, 0.01, 0.99) : 0.75;
                const probabilities: Record<string, number> = {};
                const rem = optionKeys.length > 1 ? (1 - confidence) / (optionKeys.length - 1) : 0;
                for (const k of optionKeys) {
                    probabilities[k] = Number((k === choice ? confidence : rem).toFixed(6));
                }
                answers[qKey] = {
                    type: 'choice',
                    choice,
                    probabilities,
                    confidence,
                };
            } else {
                const maxIdx = q.criteria.length - 1;
                const rawIdx = Number(rawItem?.level_index);
                const levelIdx = Number.isFinite(rawIdx)
                    ? clamp(Math.round(rawIdx), 0, maxIdx)
                    : 0;
                const rawConf = Number(rawItem?.confidence);
                const confidence = Number.isFinite(rawConf) ? clamp(rawConf, 0.01, 0.99) : 0.75;
                const legend: Record<string, string> = {};
                const probabilities: Record<string, number> = {};
                const rem = maxIdx > 0 ? (1 - confidence) / maxIdx : 0;
                for (let i = 0; i <= maxIdx; i++) {
                    const key = String(i);
                    legend[key] = q.criteria[i];
                    probabilities[key] = Number((i === levelIdx ? confidence : rem).toFixed(6));
                }
                answers[qKey] = {
                    type: 'score',
                    score: levelIdx,
                    legend,
                    probabilities,
                    confidence,
                };
            }
        }

        const usageMeta = (genRes.rawCandidate as any)?.usageMetadata;
        const totalInputTokens = Number(usageMeta?.promptTokenCount || 0) || 0;
        const totalOutputTokens = Number(usageMeta?.candidatesTokenCount || 0) || 0;

        return {
            answers,
            model: genRes.model,
            usage: {
                totalInputTokens,
                totalOutputTokens,
                totalTokens: totalInputTokens + totalOutputTokens,
            },
        };
    }

    /**
     * Nivel 0 — Compuerta de Decisiones Calibradas (`gemini-decision-1` sobre `v1beta/decisions`).
     *
     * Reglas Soberanas MINREPORT:
     * 1. Sanitiza determinísticamente PII chilena/multi-país antes de transmitir (`Ley N° 21.719`).
     * 2. Caché determinista L1 RAM + L2 Firestore (`ai_inference_cache` con prefijo `dec_`).
     * 3. Compuerta jurisdiccional: en `USE_VERTEX_AI=true` con cargas `TENANT_PRIVATE`, enruta hacia
     *    `ANCHOR_HA` en Vertex AI `southamerica-west1`; en producción prohíbe Free Tier sin CDPA.
     * 4. Ante bloqueos `HTTP 400` de seguridad (`safety`, `prohibited_content`, etc.), aborta en modo Fail-Closed.
     */
    public static async decide(rawReq: AIDecisionRequest): Promise<AIDecisionResponse> {
        const startTime = Date.now();
        const req = AIDecisionRequestSchema.parse(rawReq);

        await this.assertPaidTierCdpa({
            tenantId: req.tenantId,
            dataClassification: req.dataClassification,
            media: req.media?.map((m) => ({
                mimeType: m.mimeType,
                dataBase64: m.dataBase64 || '',
            })),
        });

        const sanitizedInputText =
            typeof req.inputText === 'string' && req.inputText.trim().length > 0
                ? this.sanitizePromptForLey21719(req.inputText, req.countryCode)
                : '';
        const sanitizedQuestions = this.sanitizeDecisionQuestions(req.questions, req.countryCode);

        const isPrivateDecisionNoCache =
            req.bypassCache === true || req.dataClassification === 'TENANT_PRIVATE';
        const canUseCache = !isPrivateDecisionNoCache;
        const cacheKey = canUseCache
            ? this.computeDecisionCacheKey({ req, sanitizedInputText, sanitizedQuestions })
            : '';

        if (canUseCache && cacheKey) {
            const l1Hit = memoryDecisionCache.get(cacheKey);
            if (l1Hit && l1Hit.expiresAt > Date.now()) {
                const hitLatency = Date.now() - startTime;
                this.recordDecisionTelemetry({
                    latencyMs: hitLatency,
                    cached: true,
                    l1MemoryHit: true,
                    success: true,
                });
                if (req.tenantId) {
                    TenantMetricsService.recordAiUsage({
                        accountId: req.tenantId,
                        isEduSandbox: req.isEduSandbox,
                        cacheHit: true,
                        tier: 'ANCHOR_HA',
                    }).catch(() => {});
                }
                return {
                    answers: l1Hit.answers,
                    model: l1Hit.model,
                    engineUsed: l1Hit.engineUsed,
                    latencyMs: hitLatency,
                    cached: true,
                    usage: l1Hit.usage,
                };
            }

            try {
                const cachedSnap = await db.collection(this.CACHE_COLLECTION).doc(cacheKey).get();
                if (cachedSnap.exists) {
                    const cachedData = cachedSnap.data() || {};
                    if (cachedData.answers && typeof cachedData.answers === 'object') {
                        const normalizedAnswers = this.normalizeDecisionAnswers(
                            cachedData.answers,
                            sanitizedQuestions
                        );
                        const usage: AIDecisionUsage = {
                            totalInputTokens: Number(cachedData.usage?.totalInputTokens || 0) || 0,
                            totalOutputTokens: Number(cachedData.usage?.totalOutputTokens || 0) || 0,
                            totalTokens: Number(cachedData.usage?.totalTokens || 0) || 0,
                        };
                        const modelUsed =
                            typeof cachedData.model === 'string' && cachedData.model
                                ? cachedData.model
                                : DECISION_MODEL;
                        const engineUsed: AIDecisionResponse['engineUsed'] =
                            cachedData.engineUsed === 'SWARM_ANCHOR_FALLBACK'
                                ? 'SWARM_ANCHOR_FALLBACK'
                                : 'DECISIONS_API_V1BETA';

                        this.setMemoryDecisionCache(cacheKey, {
                            answers: normalizedAnswers,
                            model: modelUsed,
                            engineUsed,
                            usage,
                            expiresAt: Date.now() + MEMORY_INFERENCE_TTL_MS,
                        });

                        const hitLatency = Date.now() - startTime;
                        this.recordDecisionTelemetry({
                            latencyMs: hitLatency,
                            cached: true,
                            success: true,
                        });
                        if (req.tenantId) {
                            TenantMetricsService.recordAiUsage({
                                accountId: req.tenantId,
                                isEduSandbox: req.isEduSandbox,
                                cacheHit: true,
                                tier: 'ANCHOR_HA',
                            }).catch(() => {});
                        }
                        return {
                            answers: normalizedAnswers,
                            model: modelUsed,
                            engineUsed,
                            latencyMs: hitLatency,
                            cached: true,
                            usage,
                        };
                    }
                }
            } catch {
                // Continuar en vivo si falla lectura L2
            }
        }

        const isStrictTenantPrivateUnderVertex =
            req.dataClassification === 'TENANT_PRIVATE' ||
            (process.env.USE_VERTEX_AI === 'true' &&
                Boolean(req.tenantId) &&
                req.dataClassification !== 'GLOBAL_OEM' &&
                Boolean(req.media && req.media.length > 0));

        const apiKey = await resolveGeminiApiKey();
        const keyProfile = await resolveActiveGeminiKeyProfile();
        const isProdNonCdpaProfile =
            process.env.NODE_ENV === 'production' && keyProfile !== 'PROD_SECRET_MANAGER_GCP';

        const persistDecisionCache = (result: {
            answers: Record<string, AIDecisionAnswer>;
            model: string;
            engineUsed: AIDecisionResponse['engineUsed'];
            usage: AIDecisionUsage;
        }) => {
            if (!canUseCache || !cacheKey) return;
            this.setMemoryDecisionCache(cacheKey, {
                answers: result.answers,
                model: result.model,
                engineUsed: result.engineUsed,
                usage: result.usage,
                expiresAt: Date.now() + MEMORY_INFERENCE_TTL_MS,
            });
            const cacheTtl = computeThirtyDayTtlTimestamp();
            db.collection(this.CACHE_COLLECTION)
                .doc(cacheKey)
                .set({
                    cacheKey,
                    module: req.module,
                    model: result.model,
                    engineUsed: result.engineUsed,
                    answers: result.answers,
                    usage: result.usage,
                    expiresAt: cacheTtl,
                    ttlExpiresAt: cacheTtl,
                    createdAt: new Date().toISOString(),
                })
                .catch(() => {});
        };

        if (!isStrictTenantPrivateUnderVertex && apiKey && !isProdNonCdpaProfile) {
            const gatewayBase = (
                process.env.AI_GATEWAY_BASE_URL || 'https://generativelanguage.googleapis.com'
            )
                .trim()
                .replace(/\/+$/, '');
            const endpointUrl = `${gatewayBase}/v1beta/decisions`;
            const payload = this.buildDecisionsApiPayload({
                sanitizedInputText,
                media: req.media,
                sanitizedQuestions,
            });

            for (let attempt = 0; attempt <= this.MAX_DECISION_RETRIES; attempt++) {
                try {
                    const { status, body } = await this.invokeDecisionsRestTransport({
                        endpointUrl,
                        apiKey,
                        payload,
                        timeoutMs: 20_000,
                    });

                    const errCode = String(body?.error?.code || body?.error?.status || '')
                        .trim()
                        .toLowerCase();
                    if (status === 400 && SAFETY_BLOCK_ERROR_CODES.has(errCode)) {
                        this.recordDecisionTelemetry({
                            latencyMs: Date.now() - startTime,
                            cached: false,
                            success: false,
                        });
                        throw new DecisionSafetyBlockedError(
                            String(
                                body?.error?.message ||
                                    `Solicitud bloqueada por filtro de seguridad (${errCode}).`
                            ),
                            errCode
                        );
                    }

                    if (status >= 200 && status < 300 && body?.answers) {
                        const answers = this.normalizeDecisionAnswers(body.answers, sanitizedQuestions);
                        const totalInputTokens =
                            Number(body?.usage?.total_input_tokens ?? body?.usage?.total_tokens ?? 0) ||
                            0;
                        const usage: AIDecisionUsage = {
                            totalInputTokens,
                            totalOutputTokens: 0,
                            totalTokens: totalInputTokens,
                        };
                        const latencyMs = Date.now() - startTime;

                        this.recordDecisionTelemetry({
                            latencyMs,
                            cached: false,
                            success: true,
                        });
                        if (req.tenantId) {
                            TenantMetricsService.recordAiUsage({
                                accountId: req.tenantId,
                                isEduSandbox: req.isEduSandbox,
                                cacheHit: false,
                                tier: 'ANCHOR_HA',
                                tokensInput: totalInputTokens,
                                tokensOutput: 0,
                            }).catch(() => {});
                        }

                        const out: AIDecisionResponse = {
                            answers,
                            model: DECISION_MODEL,
                            engineUsed: 'DECISIONS_API_V1BETA',
                            latencyMs,
                            cached: false,
                            usage,
                        };
                        persistDecisionCache(out);
                        return out;
                    }

                    if ((status === 429 || status >= 500) && attempt < this.MAX_DECISION_RETRIES) {
                        await this.sleep(this.computeBackoffMs(attempt));
                        continue;
                    }
                    break;
                } catch (err: any) {
                    if (err instanceof DecisionSafetyBlockedError) {
                        throw err;
                    }
                    if (attempt < this.MAX_DECISION_RETRIES) {
                        await this.sleep(this.computeBackoffMs(attempt));
                        continue;
                    }
                }
            }
        }

        // Fallback resiliente hacia ANCHOR_HA (Vertex AI southamerica-west1 o Swarm estándar)
        try {
            const fallback = await this.executeDecisionFallbackOnSwarm({
                req,
                sanitizedInputText,
                sanitizedQuestions,
            });
            const latencyMs = Date.now() - startTime;
            this.recordDecisionTelemetry({
                latencyMs,
                cached: false,
                fallbackUsed: true,
                success: true,
            });
            const out: AIDecisionResponse = {
                answers: fallback.answers,
                model: fallback.model,
                engineUsed: 'SWARM_ANCHOR_FALLBACK',
                latencyMs,
                cached: false,
                usage: fallback.usage,
            };
            persistDecisionCache(out);
            return out;
        } catch (err) {
            this.recordDecisionTelemetry({
                latencyMs: Date.now() - startTime,
                cached: false,
                success: false,
            });
            throw err;
        }
    }
}
