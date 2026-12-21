import { CloudTasksClient } from '@google-cloud/tasks';
import { createHash, randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { PDFDocument } from 'pdf-lib';
import {
    buildPillarExtractionFirestoreDoc,
    resolveCanonicalPillarForExtraction,
} from '../../../api/b2b-projects/project-helpers';
import { env } from '../../../config/env';
import { db as adminDb, storage as adminStorage } from '../../../config/firebase';
import type { MediaAccessTier } from '../../../contracts/media.contracts';
import type {
    MiningDocumentCategory,
    MiningProjectProfile,
    MiningTenure,
    PillarFinding,
    PillarFindingPillarId,
    RemediationTab,
} from '../../../contracts/mining-projects.contracts';
import { constantTimeEqualStrings } from '../../../utils/security';
import { CasStorageService } from '../../media/CasStorageService';
import {
    DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS,
    extractPdfPageTexts,
    type ExtractedPdfPageText,
} from '../../media/PdfPageExtractor';
import { createEphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import type { FileUriPart, InlineMediaPart } from '../../resilient-ai-client';
import { MiningLegalDocumentExtractorService } from '../MiningLegalDocumentExtractorService';
import {
    buildSegmentedPdfWindows,
    computePdfWindowRanges,
    DEFAULT_WINDOW_CONCURRENCY,
    MAX_INLINE_WINDOW_BYTES,
    mergeRawObjectsConservatively,
    remapExtractionWindowPages,
    runWithBoundedConcurrency,
    SEGMENTED_PDF_OVERLAP_PAGES,
    SEGMENTED_PDF_WINDOW_PAGES,
    SEGMENTED_WINDOWING_VERSION,
} from '../pillars/shared';
import {
    cleanupEphemeralWindowObjects,
    type EphemeralWindowGcsStore,
    type UploadedEphemeralWindowObject,
} from '../pillars/pdf-windowing';
import {
    computePillarFindingId,
    deduplicatePillarFindings,
    sanitizeFindingTitle,
} from '../pillars/registry';
import { resolveDocumentInstrumentClassification } from '../pillars/p4-instrument';
import {
    DocumentEmbeddingDedupeService,
    type TenantScopedDocumentVector,
} from '../verification/DocumentEmbeddingDedupeService';
import { VerbatimFieldVerifier } from '../verification/VerbatimFieldVerifier';

/**
 * PDF INGESTION JOB SERVICE — Cola Asíncrona Persistente Sin Límite Duro de Páginas
 *
 * Reutiliza el patrón arquitectónico de `src/modules/opermaq/services/TaskQueueService.ts`
 * (Cloud Tasks + OIDC en producción `southamerica-west1`; cola local acotada + watchdog en dev/emulador),
 * SIN modificar `TaskQueueService.ts` ni `firestore.rules`.
 *
 * Colección Firestore (solo servidor via Admin SDK): `pdf_ingestion_jobs/{jobId}`
 * Subcolecciones:
 * - `pdf_ingestion_jobs/{jobId}/windows/{windowIndex}` (estado + resultado por ventana para retry selectivo)
 * - `pdf_ingestion_jobs/{jobId}/facts/{factIdx}` (volcado paginado cuando resultado supera ~900 KB)
 * - `pdf_ingestion_jobs/{jobId}/clauses/{clauseIdx}` (volcado paginado cuando resultado supera ~900 KB)
 */

export const PDF_INGESTION_JOBS_COLLECTION = 'pdf_ingestion_jobs';
export const PDF_INGESTION_TASK_DEDUP_COLLECTION = 'pdf_ingestion_task_dedup';
export const RESULT_DOC_SPILL_THRESHOLD_BYTES = 900_000;
export const CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS = 900;
export const CLOUD_TASKS_ONLY_FAILED_WINDOWS_HEADER = 'X-Minreport-Only-Failed-Windows';
const MAX_CONCURRENT_LOCAL_JOBS = 2;
const TASK_DEDUP_LEASE_MS = 900_000;
const RECOVERY_LEASE_MS = 120_000;

export type PdfWindowStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'RETRYING';
export type PdfIngestionJobStatus =
    | 'PENDING'
    | 'PROCESSING'
    | 'COMPLETED'
    | 'PARTIAL_WITH_ERRORS'
    | 'FAILED';

export interface PdfWindowState {
    windowIndex: number; // 1-based
    totalWindows: number;
    startPage: number; // 1-based inclusive
    endPage: number; // 1-based inclusive
    status: PdfWindowStatus;
    attempts: number;
    transport?: 'VERTEX_GCS_FILE_URI' | 'INLINE_WINDOW_PDF' | null;
    error?: string | null;
    startedAt?: string | null;
    completedAt?: string | null;
}

export interface PdfFailedWindowRange {
    windowIndex: number;
    startPage: number;
    endPage: number;
    error?: string;
}

export interface PdfResultSpillPointer {
    factsCount: number;
    clausesCount: number;
    factsCollectionPath: string;
    clausesCollectionPath: string;
    originalSerializedBytes: number;
}

export interface PdfIngestionJobRecord {
    jobId: string;
    idempotencyKey?: string;
    tenantId: string;
    projectId?: string | null;
    actorUid?: string | null;
    casSha256: string;
    rawInputSha256?: string | null;
    storagePath?: string | null;
    gcsUri?: string | null;
    downloadUrl?: string | null;
    originalFilename?: string | null;
    originalBytes: number;
    optimizedBytes: number;
    savingsPct: number;
    accessTier?: MediaAccessTier;
    hintCategory?: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL' | null;
    slotHint?: string | null;
    previewDocumentKind?: string | null;
    previewProjectNameDraft?: string | null;
    harvestVisuals?: boolean;
    forceReextract?: boolean;
    windowSize: number;
    overlap: number;
    windowingVersion: string;
    status: PdfIngestionJobStatus;
    dispatchMode: 'CLOUD_TASKS_OIDC' | 'LOCAL_ASYNC_WORKER';
    pagesTotal: number;
    pagesDigested: number;
    pagesFailed: number;
    failedWindowRanges: PdfFailedWindowRange[];
    truncatedCollections: string[];
    windows: PdfWindowState[];
    ephemeralWindowObjects?: UploadedEphemeralWindowObject[];
    ephemeralWindowsCleanedAt?: string | null;
    ephemeralWindowsDeletedCount?: number;
    extractionId?: string | null;
    pillar?: string | null;
    result?: Record<string, any> | null;
    resultSpilledToSubcollections?: PdfResultSpillPointer | null;
    error?: string | null;
    createdAt: string;
    updatedAt: string;
    updatedAtMs: number;
    completedAt?: string | null;
}

export interface PdfIngestionWorkerPayload {
    jobId: string;
    tenantId: string;
    casSha256: string;
    windowIndex?: number;
    onlyFailedWindows?: boolean;
}

export interface PdfCloudTasksZeroPiiPayload {
    jobId: string;
    tenantId: string;
    casSha256: string;
    windowIndex: number;
}

export interface PdfWindowRunnerInput {
    job: PdfIngestionJobRecord;
    windowState: PdfWindowState;
    pages: ExtractedPdfPageText[];
    tokenizedNativeText: string;
    isVisualFirst: boolean;
    transport: 'VERTEX_GCS_FILE_URI' | 'INLINE_WINDOW_PDF';
    fileParts?: FileUriPart[];
    media?: InlineMediaPart[];
}

export type PdfWindowRunnerFn = (input: PdfWindowRunnerInput) => Promise<Record<string, any>>;

export interface EnqueuePillarPdfExtractionParams {
    tenantId: string;
    projectId?: string;
    actorUid?: string;
    casSha256: string;
    rawInputSha256?: string | null;
    storagePath?: string;
    gcsUri?: string;
    downloadUrl?: string;
    originalFilename?: string;
    originalBytes: number;
    optimizedBytes: number;
    savingsPct: number;
    accessTier?: MediaAccessTier;
    accountTaxId?: string | null;
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
    hintCategory?: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL';
    slotHint?: string;
    previewDocumentKind?: string | null;
    previewProjectNameDraft?: string | null;
    harvestVisuals?: boolean;
    forceReextract?: boolean;
    windowSize?: number; // 10..12 (default 12)
    overlap?: number; // default 2
    maxConcurrentWindows?: number; // 1..4 (default 3)
    /** Buffer opcional en memoria (en producción se carga desde CAS via storagePath/casSha256). */
    pdfBuffer?: Buffer;
    /** DB opcional para inyección en tests (default: Admin SDK Firestore `db`). */
    db?: any;
    /** Si true, ejecuta sincrónicamente antes de resolver (útil para tests deterministas). */
    runSync?: boolean;
    /** Runner personalizado de ventana para tests unitarios sin invocar Gemini real. */
    windowRunner?: PdfWindowRunnerFn;
    /** Override del extractor canónico P1-P7 (útil para tests sin invocar Gemini real). */
    extractor?: typeof MiningLegalDocumentExtractorService.extractFromPdfBuffer;
    /** Override de páginas pre-extraídas (útil en tests para evitar doble pasada mupdf). */
    pagesOverride?: ExtractedPdfPageText[];
    /** Store GCS efímero opcional (mockeable en tests; en prod usa env.STORAGE_BUCKET). */
    ephemeralGcsStore?: EphemeralWindowGcsStore | null;
    /** Override de USE_VERTEX_AI (útil en tests). */
    useVertexAi?: boolean;
    /** Inyección opcional para tests offline del dedupe semántico y verificador de citas. */
    dedupeService?: DocumentEmbeddingDedupeService;
    existingDocumentVectors?: TenantScopedDocumentVector[];
    candidateEmbedding?: number[];
    verifier?: VerbatimFieldVerifier;
    allowModelVerification?: boolean;
}

export type PdfOidcTokenVerifierFn = (
    idToken: string,
    audience: string
) => Promise<{ email?: string; email_verified?: boolean } | null>;

const oauthClient = new OAuth2Client();
let tasksClient: CloudTasksClient | null = null;
let customOidcVerifier: PdfOidcTokenVerifierFn | null = null;
let customDedupDb: any = null;
let customEphemeralGcsStore: EphemeralWindowGcsStore | null | undefined = undefined;
const activeLocalJobs = new Set<string>();
const pendingLocalJobs: Array<{ payload: PdfIngestionWorkerPayload; opts?: WorkerExecutionOptions }> = [];
let runningLocalJobsCount = 0;
let watchdogStarted = false;
let watchdogInitTimer: NodeJS.Timeout | null = null;
let watchdogInterval: NodeJS.Timeout | null = null;
let recoveryInFlight = false;

interface WorkerExecutionOptions {
    db?: any;
    pdfBuffer?: Buffer;
    windowRunner?: PdfWindowRunnerFn;
    extractor?: typeof MiningLegalDocumentExtractorService.extractFromPdfBuffer;
    accountTaxId?: string | null;
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
    pagesOverride?: ExtractedPdfPageText[];
    maxConcurrentWindows?: number;
    useVertexAi?: boolean;
    maxInlineBytes?: number;
    taskName?: string;
    retryCount?: number;
    ephemeralGcsStore?: EphemeralWindowGcsStore | null;
    dedupeService?: DocumentEmbeddingDedupeService;
    existingDocumentVectors?: TenantScopedDocumentVector[];
    candidateEmbedding?: number[];
    verifier?: VerbatimFieldVerifier;
    allowModelVerification?: boolean;
}

export function setPdfTasksClientForTesting(client: any): void {
    tasksClient = client;
}

export function setPdfOidcVerifierForTesting(verifier: PdfOidcTokenVerifierFn | null): void {
    customOidcVerifier = verifier;
}

export function setPdfDedupDbForTesting(injectedDb: any): void {
    customDedupDb = injectedDb;
}

export function setPdfEphemeralGcsStoreForTesting(
    store: EphemeralWindowGcsStore | null | undefined
): void {
    customEphemeralGcsStore = store;
}

export function createFirebaseEphemeralWindowGcsStore(
    bucketNameOverride?: string
): EphemeralWindowGcsStore | null {
    if (process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
        return null;
    }
    const bucketName = String(bucketNameOverride || env.STORAGE_BUCKET || '').trim();
    if (!bucketName) {
        return null;
    }
    return {
        bucketName,
        async uploadWindowPdf({ objectPath, buffer, contentType, metadata }) {
            const file = adminStorage.bucket(bucketName).file(objectPath);
            await file.save(buffer, {
                resumable: false,
                contentType,
                metadata: {
                    cacheControl: 'private, no-store',
                    metadata: metadata || {},
                },
            });
            return `gs://${bucketName}/${objectPath}`;
        },
        async deleteWindowPdf(objectPath) {
            const file = adminStorage.bucket(bucketName).file(objectPath);
            await file.delete({ ignoreNotFound: true });
        },
    };
}

function resolveEphemeralGcsStore(
    injected: EphemeralWindowGcsStore | null | undefined,
    useVertex: boolean
): EphemeralWindowGcsStore | null {
    if (!useVertex) return null;
    if (injected !== undefined) return injected;
    if (customEphemeralGcsStore !== undefined) return customEphemeralGcsStore;
    return createFirebaseEphemeralWindowGcsStore();
}

function resolvePdfCloudTasksConfig(): {
    nodeEnv: string;
    gcpProjectId: string;
    cloudTasksLocation: string;
    queueName: string;
    workerServiceUrl: string;
    workerSaEmail: string;
} {
    const nodeEnv = (process.env.NODE_ENV || env.NODE_ENV || 'development').trim();
    const gcpProjectId = (process.env.GCP_PROJECT_ID || env.GCP_PROJECT_ID || '').trim();
    const cloudTasksLocation = (
        process.env.CLOUD_TASKS_LOCATION ||
        env.CLOUD_TASKS_LOCATION ||
        'southamerica-east1'
    ).trim();
    const queueName = (
        process.env.PDF_INGESTION_QUEUE ||
        env.PDF_INGESTION_QUEUE ||
        'pdf-ingestion-queue'
    ).trim();
    const workerServiceUrl = (process.env.WORKER_SERVICE_URL || env.WORKER_SERVICE_URL || '')
        .trim()
        .replace(/\/+$/, '');
    const workerSaEmail = (process.env.WORKER_SA_EMAIL || env.WORKER_SA_EMAIL || '').trim();
    return {
        nodeEnv,
        gcpProjectId,
        cloudTasksLocation,
        queueName,
        workerServiceUrl,
        workerSaEmail,
    };
}

function resolveDb(injected?: any): any {
    return injected ?? adminDb;
}

function clampWindowSize(raw?: number): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return SEGMENTED_PDF_WINDOW_PAGES;
    return Math.max(1, Math.min(12, Math.floor(raw)));
}

function clampOverlap(raw: number | undefined, windowSize: number): number {
    if (windowSize <= 1) return 0;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return Math.min(SEGMENTED_PDF_OVERLAP_PAGES, windowSize - 1);
    }
    return Math.max(0, Math.min(windowSize - 1, Math.floor(raw)));
}

export function buildPdfIngestionIdempotencyKey(params: {
    tenantId: string;
    projectId?: string | null;
    casSha256: string;
    documentCategory?: string | null;
    hintCategory?: string | null;
    slotHint?: string | null;
    windowingVersion?: string | null;
}): string {
    return createHash('sha256')
        .update(
            [
                params.tenantId.trim(),
                (params.projectId || 'NO_PROJECT').trim(),
                params.casSha256.trim().toLowerCase(),
                (params.documentCategory || params.hintCategory || 'AUTO').trim(),
                (params.slotHint || 'NONE').trim(),
                (params.windowingVersion || SEGMENTED_WINDOWING_VERSION).trim(),
            ].join('|')
        )
        .digest('hex');
}

export function buildDeterministicJobId(params: {
    tenantId: string;
    projectId?: string | null;
    casSha256: string;
    documentCategory?: string | null;
    hintCategory?: string | null;
    slotHint?: string | null;
    windowingVersion?: string | null;
    harvestVisuals?: boolean;
    forceReextract?: boolean;
}): string {
    const idempotencyKey = buildPdfIngestionIdempotencyKey(params);
    if (params.forceReextract) {
        return `pdfjob_${idempotencyKey.slice(0, 20)}_r_${randomUUID().slice(0, 8)}`;
    }
    return `pdfjob_${idempotencyKey.slice(0, 24)}`;
}

function isJobActivelyRunning(jobId: string, jobData?: Record<string, any>): boolean {
    if (!jobData) return false;
    if (jobData.status !== 'PENDING' && jobData.status !== 'PROCESSING') return false;
    const ageMs = Date.now() - Number(jobData.updatedAtMs || 0);
    const cfg = resolvePdfCloudTasksConfig();
    const isCloudTasksProd =
        cfg.nodeEnv === 'production' && Boolean(cfg.workerServiceUrl) && Boolean(cfg.workerSaEmail);
    if (!isCloudTasksProd) {
        return (activeLocalJobs.has(jobId) || jobData.dispatchMode === 'LOCAL_ASYNC_WORKER') && ageMs < 300_000;
    }
    return ageMs < 300_000;
}

function resolveGcsUri(storagePath?: string | null, explicitGcsUri?: string | null): string | null {
    if (typeof explicitGcsUri === 'string' && explicitGcsUri.trim().startsWith('gs://')) {
        return explicitGcsUri.trim();
    }
    const cleanPath = String(storagePath || '').trim().replace(/^\/+/, '');
    const bucketName = String(env.STORAGE_BUCKET || '').trim();
    if (cleanPath && bucketName) {
        return `gs://${bucketName}/${cleanPath}`;
    }
    return null;
}

function computePageCoverageMetrics(windows: PdfWindowState[], pagesTotal: number): {
    pagesDigested: number;
    pagesFailed: number;
    failedWindowRanges: PdfFailedWindowRange[];
    finalStatus: PdfIngestionJobStatus;
} {
    const digested = new Set<number>();
    const failed = new Set<number>();
    const failedWindowRanges: PdfFailedWindowRange[] = [];

    for (const w of windows) {
        if (w.status === 'COMPLETED') {
            for (let p = w.startPage; p <= w.endPage; p++) {
                if (p >= 1 && (pagesTotal === 0 || p <= pagesTotal)) digested.add(p);
            }
        } else if (w.status === 'FAILED') {
            failedWindowRanges.push({
                windowIndex: w.windowIndex,
                startPage: w.startPage,
                endPage: w.endPage,
                ...(w.error ? { error: w.error } : {}),
            });
            for (let p = w.startPage; p <= w.endPage; p++) {
                if (p >= 1 && (pagesTotal === 0 || p <= pagesTotal)) failed.add(p);
            }
        }
    }

    for (const p of digested) {
        failed.delete(p);
    }

    const pagesDigested = digested.size;
    const pagesFailed = failed.size;
    const anyPendingOrProcessing = windows.some(
        (w) => w.status === 'PENDING' || w.status === 'PROCESSING' || w.status === 'RETRYING'
    );

    let finalStatus: PdfIngestionJobStatus;
    if (anyPendingOrProcessing) {
        finalStatus = 'PROCESSING';
    } else if (pagesTotal > 0 && pagesDigested === pagesTotal && pagesFailed === 0) {
        finalStatus = 'COMPLETED';
    } else if (pagesDigested === 0 && pagesFailed > 0) {
        finalStatus = 'FAILED';
    } else if (pagesFailed > 0 || pagesDigested < pagesTotal) {
        finalStatus = 'PARTIAL_WITH_ERRORS';
    } else {
        finalStatus = 'COMPLETED';
    }

    return {
        pagesDigested,
        pagesFailed,
        failedWindowRanges: failedWindowRanges.sort((a, b) => a.windowIndex - b.windowIndex),
        finalStatus,
    };
}

const FACT_ARRAY_KEYS = ['criticalFacts', 'additionalFacts', 'privateEconomicFacts', 'proposedFields'] as const;
const CLAUSE_ARRAY_KEYS = [
    'keyClauses',
    'dynamicSections',
    'obligations',
    'penalties',
    'tables',
    'deliverables',
    'financialTerms',
] as const;

/**
 * Si el documento consolidado supera ~900 KB (límite seguro bajo 1 MB de Firestore),
 * vuelca los arreglos pesados en las subcolecciones paginadas `facts/` y `clauses/`,
 * dejando en el documento principal un resumen liviano + puntero `resultSpilledToSubcollections`.
 */
export async function spillResultIfOversized(
    jobRef: any,
    mergedResult: Record<string, any>,
    thresholdBytes: number = RESULT_DOC_SPILL_THRESHOLD_BYTES
): Promise<{
    compactResult: Record<string, any>;
    spillPointer: PdfResultSpillPointer | null;
}> {
    const serialized = JSON.stringify(mergedResult);
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength <= thresholdBytes) {
        return { compactResult: mergedResult, spillPointer: null };
    }

    const factsCol = jobRef.collection('facts');
    const clausesCol = jobRef.collection('clauses');
    const compact: Record<string, any> = { ...mergedResult };
    let factsCount = 0;
    let clausesCount = 0;

    for (const key of FACT_ARRAY_KEYS) {
        const arr = compact[key];
        if (!Array.isArray(arr) || arr.length === 0) continue;
        for (let i = 0; i < arr.length; i++) {
            await factsCol.doc(`${key}_${i}`).set({
                arrayKey: key,
                orderIndex: i,
                item: arr[i],
                createdAt: new Date().toISOString(),
            });
            factsCount++;
        }
        compact[key] = [];
    }

    for (const key of CLAUSE_ARRAY_KEYS) {
        const arr = compact[key];
        if (!Array.isArray(arr) || arr.length === 0) continue;
        for (let i = 0; i < arr.length; i++) {
            await clausesCol.doc(`${key}_${i}`).set({
                arrayKey: key,
                orderIndex: i,
                item: arr[i],
                createdAt: new Date().toISOString(),
            });
            clausesCount++;
        }
        compact[key] = [];
    }

    const spillPointer: PdfResultSpillPointer = {
        factsCount,
        clausesCount,
        factsCollectionPath: `${PDF_INGESTION_JOBS_COLLECTION}/${jobRef.id}/facts`,
        clausesCollectionPath: `${PDF_INGESTION_JOBS_COLLECTION}/${jobRef.id}/clauses`,
        originalSerializedBytes: byteLength,
    };

    return { compactResult: compact, spillPointer };
}

async function readSpillSubcollectionDocs(subCol: any): Promise<Array<Record<string, any>>> {
    if (!subCol) return [];
    if (typeof subCol.orderBy === 'function') {
        const snap = await subCol.orderBy('orderIndex', 'asc').get().catch(() => null);
        if (snap && Array.isArray(snap.docs)) {
            return snap.docs.map((d: any) => d.data?.() || {}).filter(Boolean);
        }
    }
    if (typeof subCol.get === 'function') {
        const snap = await subCol.get().catch(() => null);
        if (snap && Array.isArray(snap.docs)) {
            return snap.docs.map((d: any) => d.data?.() || {}).filter(Boolean);
        }
    }
    if (typeof subCol.listPaths === 'function' && typeof subCol.doc === 'function') {
        const paths: string[] = subCol.listPaths();
        const out: Array<Record<string, any>> = [];
        for (const p of paths) {
            const docId = p.split('/').pop();
            if (!docId) continue;
            const snap = await subCol.doc(docId).get().catch(() => null);
            if (snap?.exists) out.push(snap.data() || {});
        }
        return out;
    }
    return [];
}

/**
 * Reensambla transparentemente los arreglos volcados a `facts/` y `clauses/`
 * ordenados por `orderIndex` cuando `job.resultSpilledToSubcollections` está presente.
 */
export async function reassembleSpilledJobResult(
    db: any,
    job: PdfIngestionJobRecord | null | undefined
): Promise<Record<string, any> | null> {
    if (!job || !job.result || typeof job.result !== 'object') {
        return job?.result ?? null;
    }
    const spill = job.resultSpilledToSubcollections;
    if (!spill || ((spill.factsCount ?? 0) <= 0 && (spill.clausesCount ?? 0) <= 0)) {
        return job.result;
    }

    const resolvedDb = resolveDb(db);
    const jobRef = resolvedDb.collection(PDF_INGESTION_JOBS_COLLECTION).doc(job.jobId);
    const reconstructed: Record<string, any> = { ...job.result };

    const allowedFactKeys = new Set<string>(FACT_ARRAY_KEYS);
    const allowedClauseKeys = new Set<string>(CLAUSE_ARRAY_KEYS);

    const hydrateFromSubcollection = async (
        subColName: 'facts' | 'clauses',
        allowedKeys: Set<string>
    ) => {
        const docs = await readSpillSubcollectionDocs(jobRef.collection(subColName));
        if (docs.length === 0) return;

        const grouped = new Map<string, Array<{ orderIndex: number; item: any }>>();
        for (const rec of docs) {
            const key = typeof rec.arrayKey === 'string' ? rec.arrayKey : '';
            if (!allowedKeys.has(key)) continue;
            const orderIndex =
                typeof rec.orderIndex === 'number' && Number.isFinite(rec.orderIndex)
                    ? rec.orderIndex
                    : 0;
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key)!.push({ orderIndex, item: rec.item });
        }

        for (const [key, entries] of grouped.entries()) {
            entries.sort((a, b) => a.orderIndex - b.orderIndex);
            reconstructed[key] = entries.map((e) => e.item);
        }
    };

    await Promise.all([
        (spill.factsCount ?? 0) > 0
            ? hydrateFromSubcollection('facts', allowedFactKeys)
            : Promise.resolve(),
        (spill.clausesCount ?? 0) > 0
            ? hydrateFromSubcollection('clauses', allowedClauseKeys)
            : Promise.resolve(),
    ]);

    return reconstructed;
}

/**
 * Deriva `pillarId` y `remediationTab` reales para hallazgos `TEMPORAL_CONFLICT_AMBIGUOUS`
 * a partir de `result.documentCategory`, `job.slotHint` y `job.hintCategory` (cero hardcode P4).
 */
export function resolveTemporalConflictPillarContext(params: {
    documentCategory?: string | null;
    hintCategory?: string | null;
    slotHint?: string | null;
}): { pillarId: PillarFindingPillarId; remediationTab: RemediationTab } {
    const docCat = String(params.documentCategory || '').trim().toUpperCase();
    const hintCat = String(params.hintCategory || '').trim().toUpperCase();
    const slot = String(params.slotHint || '').trim().toUpperCase();

    if (!docCat && !hintCat && !slot) {
        return { pillarId: 'P8_GLOBAL', remediationTab: 'OVERVIEW' };
    }

    const effectiveCategory =
        docCat && docCat !== 'OTRO'
            ? docCat
            : hintCat && hintCat !== 'OTRO'
            ? hintCat
            : docCat || hintCat || null;

    const canonical = resolveCanonicalPillarForExtraction({
        documentCategory: effectiveCategory,
        slotHint: slot || null,
    }).toUpperCase();

    switch (canonical) {
        case 'P1_CDV':
            return { pillarId: 'P1_CDV', remediationTab: 'DOMINIO' };
        case 'P2_TGR':
        case 'P2_TGR_CERT':
        case 'P2_TGR_RECEIPT':
            return { pillarId: 'P2_TGR', remediationTab: 'PATENTE' };
        case 'P3_THIRD_PARTY':
            return { pillarId: 'P3_THIRD_PARTY', remediationTab: 'TIPO_USO' };
        case 'P4_INSTRUMENT':
        case 'P4_SERNAGEOMIN':
            return { pillarId: 'P4_SERNAGEOMIN', remediationTab: 'INSTRUMENTO' };
        case 'P6_ENAMI':
            return { pillarId: 'P6_ENAMI', remediationTab: 'ENAMI' };
        case 'P7_OFFTAKE':
        case 'P7_COMPRADORES':
        case 'P7_OTHER_BUYERS':
            return { pillarId: 'P7_COMPRADORES', remediationTab: 'PODERES_COMPRA' };
        case 'P5_CLARIFICATION':
        case 'P5_KYC':
        case 'P5_KYC_CLARIFICATION':
        case 'CARPETA_SII':
        case 'PODERES_RES_CBR':
        case 'OTRO':
            return { pillarId: 'P5_KYC', remediationTab: 'OVERVIEW' };
        default:
            return { pillarId: 'P8_GLOBAL', remediationTab: 'OVERVIEW' };
    }
}

async function loadCanonicalExtractionContextFromFirestore(params: {
    db: any;
    tenantId: string;
    projectId?: string | null;
    accountTaxId?: string | null;
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
}): Promise<{
    accountTaxId: string | null;
    project: Partial<MiningProjectProfile> | null;
    existingTenures: Array<Partial<MiningTenure>>;
}> {
    const { db, tenantId, projectId } = params;
    let accountTaxId: string | null = params.accountTaxId ?? null;
    let project: Partial<MiningProjectProfile> | null = params.project ?? null;
    let existingTenures: Array<Partial<MiningTenure>> = Array.isArray(params.existingTenures)
        ? params.existingTenures
        : [];

    if (params.accountTaxId === undefined && db && typeof db.collection === 'function') {
        const accSnap = await db
            .collection('accounts')
            .doc(tenantId)
            .get()
            .catch(() => null);
        if (accSnap?.exists) {
            const accData = accSnap.data() || {};
            accountTaxId = accData.taxId || accData.rut || null;
        }
    }

    const cleanProjectId = String(projectId || '').trim();
    if (cleanProjectId && db && typeof db.collection === 'function') {
        const projectRef = db.collection('project_profiles').doc(cleanProjectId);

        if (params.project === undefined) {
            const projSnap = await projectRef.get().catch(() => null);
            if (projSnap?.exists) {
                project = {
                    projectId: cleanProjectId,
                    ...(projSnap.data() || {}),
                } as Partial<MiningProjectProfile>;
            }
        }

        if (params.existingTenures === undefined) {
            const tenuresCol = projectRef.collection('mining_tenures');
            const tenuresQuery =
                typeof tenuresCol?.limit === 'function' ? tenuresCol.limit(100) : tenuresCol;
            const tenuresSnap =
                typeof tenuresQuery?.get === 'function'
                    ? await tenuresQuery.get().catch(() => null)
                    : null;
            if (tenuresSnap && Array.isArray(tenuresSnap.docs)) {
                existingTenures = tenuresSnap.docs.map(
                    (d: any) => ({ tenureId: d.id, ...(d.data?.() || {}) }) as Partial<MiningTenure>
                );
            }
        }
    }

    return { accountTaxId, project, existingTenures };
}

async function persistPillarExtractionIfApplicable(params: {
    db: any;
    job: PdfIngestionJobRecord;
    finalStatus: PdfIngestionJobStatus;
    fullResult: Record<string, any> | null;
}): Promise<{ extractionId: string; pillar: string } | null> {
    const { db, job, finalStatus, fullResult } = params;
    const projectId = String(job.projectId || '').trim();
    if (!projectId) return null;
    if (finalStatus !== 'COMPLETED' && finalStatus !== 'PARTIAL_WITH_ERRORS') return null;
    if (!fullResult || typeof fullResult !== 'object') return null;

    const hasDocCategory =
        typeof fullResult.documentCategory === 'string' &&
        fullResult.documentCategory.trim().length > 0;
    const hasStructuredProposal =
        Boolean(fullResult.structuredProposal) &&
        typeof fullResult.structuredProposal === 'object' &&
        Object.keys(fullResult.structuredProposal).length > 0;
    if (!hasDocCategory && !hasStructuredProposal) return null;

    const resolvedPillar = resolveCanonicalPillarForExtraction({
        documentCategory: fullResult.documentCategory || job.hintCategory || null,
        slotHint: job.slotHint ?? null,
        documentSubtype: fullResult.structuredProposal?.tgrPatent?.documentSubtype ?? null,
        hasRolOrCert: Boolean(
            fullResult.structuredProposal?.tgrPatent?.rolNacionalMinero ||
                fullResult.structuredProposal?.tgrPatent?.certificateNumber
        ),
    });
    const extractionId = `pext_${resolvedPillar.toLowerCase()}_${job.casSha256.toLowerCase().slice(0, 16)}`;
    const extractedAtIso = new Date().toISOString();
    const pillarExtractionDoc = buildPillarExtractionFirestoreDoc({
        extractionId,
        tenantId: job.tenantId,
        projectId,
        pillar: resolvedPillar,
        documentCategory: fullResult.documentCategory || job.hintCategory || 'OTRO',
        slotHint: job.slotHint ?? null,
        documentSubtype:
            resolvedPillar === 'P2_TGR_RECEIPT'
                ? 'COMPROBANTE_TRANSACCION'
                : resolvedPillar === 'P2_TGR_CERT'
                ? 'CERTIFICADO_PAGO'
                : fullResult.structuredProposal?.tgrPatent?.documentSubtype ?? null,
        casSha256: job.casSha256,
        rawInputSha256: job.rawInputSha256 ?? null,
        originalFilename: job.originalFilename ?? null,
        extractorVersion: 'v5.0',
        extractedAtIso,
        structuredProposal: (fullResult.structuredProposal || {}) as Record<string, any>,
        instrumentDigest: fullResult.instrumentDigest ?? null,
        locationHints: (fullResult.locationHints || null) as Record<string, any> | null,
        deadlines: fullResult.extractedDeadlines || [],
        criticalFacts:
            fullResult.criticalFacts ||
            fullResult.additionalFacts ||
            fullResult.digest?.criticalFacts ||
            [],
        privateEconomicFacts: fullResult.privateEconomicFacts || [],
        extractedMedia:
            fullResult.extractedMedia || fullResult.instrumentDigest?.extractedMedia || [],
        executiveSummary: fullResult.executiveSummary ?? null,
        findings: Array.isArray(fullResult.findings) ? fullResult.findings : undefined,
        deterministicValidations:
            (fullResult.deterministicValidations as Record<string, any> | undefined) ?? null,
    });

    await db
        .collection('project_profiles')
        .doc(projectId)
        .collection('pillar_extractions')
        .doc(extractionId)
        .set(pillarExtractionDoc, { merge: false });

    return { extractionId, pillar: resolvedPillar };
}

async function loadPdfBufferForJob(
    job: PdfIngestionJobRecord,
    providedBuffer?: Buffer
): Promise<Buffer> {
    if (providedBuffer && Buffer.isBuffer(providedBuffer) && providedBuffer.length > 0) {
        return providedBuffer;
    }

    const pathOrSha = job.storagePath || job.casSha256;
    if (pathOrSha) {
        const blob = await CasStorageService.readCasBlob(pathOrSha, {
            scope: 'TENANT_PRIVATE',
            tenantId: job.tenantId,
        });
        if (blob?.buffer && blob.buffer.length > 0) {
            return blob.buffer;
        }
    }

    throw new Error(`No se encontró binario PDF para job ${job.jobId} (CAS ${job.casSha256}).`);
}

async function persistJobPatch(jobRef: any, patch: Partial<PdfIngestionJobRecord>): Promise<void> {
    const nowIso = new Date().toISOString();
    await jobRef.set(
        {
            ...patch,
            updatedAt: nowIso,
            updatedAtMs: Date.now(),
        },
        { merge: true }
    );
}

/**
 * Ejecuta el procesamiento (o reintento selectivo de ventanas `FAILED`) para un job de digestión PDF.
 * Nunca reprocesa ventanas ya en estado `COMPLETED`.
 */
export async function executePdfIngestionWorkerTask(
    payload: PdfIngestionWorkerPayload,
    opts?: WorkerExecutionOptions
): Promise<PdfIngestionJobRecord> {
    const db = resolveDb(opts?.db);
    const jobRef = db.collection(PDF_INGESTION_JOBS_COLLECTION).doc(payload.jobId);
    const snap = await jobRef.get();
    if (!snap?.exists) {
        throw new Error(`pdf_ingestion_jobs/${payload.jobId} no existe.`);
    }

    const job = snap.data() as PdfIngestionJobRecord;
    const truncatedCollections = Array.isArray(job.truncatedCollections)
        ? [...job.truncatedCollections]
        : [];
    const tokenizer = createEphemeralLegalTokenizer();
    const windowsCol = jobRef.collection('windows');

    try {
        await persistJobPatch(jobRef, { status: 'PROCESSING', error: null });

        const useVertex =
            typeof opts?.useVertexAi === 'boolean'
                ? opts.useVertexAi
                : process.env.USE_VERTEX_AI === 'true';
        const effectiveGcsUri = resolveGcsUri(job.storagePath, job.gcsUri);

        // Ruta canónica de producción P1–P7 (sin runner inyectado de test):
        // invoca `MiningLegalDocumentExtractorService.extractFromPdfBuffer` para paridad total sync/async.
        if (!opts?.windowRunner) {
            const canonicalPdfBuffer = await loadPdfBufferForJob(job, opts?.pdfBuffer);
            const windowSize = clampWindowSize(job.windowSize);
            const overlap = clampOverlap(job.overlap, windowSize);
            const canonicalCtx = await loadCanonicalExtractionContextFromFirestore({
                db,
                tenantId: job.tenantId,
                projectId: job.projectId,
                accountTaxId: opts?.accountTaxId,
                project: opts?.project,
                existingTenures: opts?.existingTenures,
            });

            const extractFn =
                opts?.extractor ??
                MiningLegalDocumentExtractorService.extractFromPdfBuffer.bind(
                    MiningLegalDocumentExtractorService
                );

            const extraction = await extractFn(canonicalPdfBuffer, {
                db,
                tenantId: job.tenantId,
                projectId: job.projectId ?? undefined,
                actorUid: job.actorUid ?? undefined,
                accountTaxId: canonicalCtx.accountTaxId,
                project: canonicalCtx.project,
                existingTenures: canonicalCtx.existingTenures,
                casSha256: job.casSha256,
                gcsUri: effectiveGcsUri ?? undefined,
                downloadUrl: job.downloadUrl ?? undefined,
                originalFilename: job.originalFilename ?? undefined,
                originalBytes: job.originalBytes,
                optimizedBytes: job.optimizedBytes,
                savingsPct: job.savingsPct,
                accessTier: job.accessTier,
                hintCategory: job.hintCategory ?? undefined,
                slotHint: job.slotHint ?? undefined,
                harvestVisuals: job.harvestVisuals,
                forceReextract: Boolean(job.forceReextract || payload.onlyFailedWindows),
                windowSize,
                overlap,
                maxConcurrentWindows: opts?.maxConcurrentWindows,
            });

            const pagesTotal =
                extraction.windowStats?.pagesTotal ??
                extraction.pageStats?.totalPages ??
                job.pagesTotal ??
                0;
            const failedWindowRanges: PdfFailedWindowRange[] = Array.isArray(
                extraction.windowStats?.failedWindowRanges
            )
                ? extraction.windowStats!.failedWindowRanges.map((fw) => ({
                      windowIndex: fw.windowIndex,
                      startPage: fw.startPage,
                      endPage: fw.endPage,
                      ...(fw.error ? { error: fw.error } : {}),
                  }))
                : [];
            const pagesFailed = extraction.windowStats?.pagesFailed ?? 0;
            const pagesDigested =
                extraction.windowStats?.pagesDigested ?? Math.max(0, pagesTotal - pagesFailed);

            const mergedTruncated = Array.from(
                new Set([
                    ...truncatedCollections,
                    ...(Array.isArray(extraction.windowStats?.truncatedCollections)
                        ? extraction.windowStats!.truncatedCollections
                        : []),
                    ...(Array.isArray(extraction.truncatedCollections)
                        ? extraction.truncatedCollections
                        : []),
                ])
            );

            const failedByIndex = new Map(failedWindowRanges.map((fw) => [fw.windowIndex, fw]));
            const nowIso = new Date().toISOString();
            const canonicalRanges = computePdfWindowRanges(pagesTotal, windowSize, overlap);
            const canonicalWindowsState: PdfWindowState[] = canonicalRanges.map((r) => {
                const failedEntry = failedByIndex.get(r.windowIndex);
                return {
                    windowIndex: r.windowIndex,
                    totalWindows: r.totalWindows,
                    startPage: r.startPage,
                    endPage: r.endPage,
                    status: failedEntry ? 'FAILED' : 'COMPLETED',
                    attempts: 1,
                    transport:
                        useVertex && effectiveGcsUri ? 'VERTEX_GCS_FILE_URI' : 'INLINE_WINDOW_PDF',
                    error: failedEntry?.error ?? null,
                    startedAt: nowIso,
                    completedAt: nowIso,
                };
            });

            const finalStatus: PdfIngestionJobStatus =
                pagesFailed > 0 || failedWindowRanges.length > 0
                    ? pagesDigested === 0
                        ? 'FAILED'
                        : 'PARTIAL_WITH_ERRORS'
                    : 'COMPLETED';

            const fullResultRecord = extraction as unknown as Record<string, any>;
            const spilled = await spillResultIfOversized(jobRef, fullResultRecord);
            const persistedPillar = await persistPillarExtractionIfApplicable({
                db,
                job,
                finalStatus,
                fullResult: fullResultRecord,
            }).catch((pErr: any) => {
                console.warn('[PdfIngestionJobService] pillar_extractions write warning:', pErr);
                return null;
            });

            const completedAt = finalStatus === 'COMPLETED' ? nowIso : job.completedAt ?? null;
            const finalPatch: Partial<PdfIngestionJobRecord> = {
                status: finalStatus,
                pagesTotal,
                pagesDigested,
                pagesFailed,
                failedWindowRanges,
                truncatedCollections: mergedTruncated,
                windows: canonicalWindowsState,
                result: spilled.compactResult,
                resultSpilledToSubcollections: spilled.spillPointer,
                ...(persistedPillar
                    ? {
                          extractionId: persistedPillar.extractionId,
                          pillar: persistedPillar.pillar,
                      }
                    : {}),
                completedAt,
                updatedAt: nowIso,
                updatedAtMs: Date.now(),
            };

            await jobRef.set(finalPatch, { merge: true });
            return {
                ...job,
                ...finalPatch,
            } as PdfIngestionJobRecord;
        }

        const ephemeralGcsStore = resolveEphemeralGcsStore(opts?.ephemeralGcsStore, useVertex);
        const hasVertexGcs = Boolean(useVertex && (ephemeralGcsStore || effectiveGcsUri));

        let pdfBuffer: Buffer = Buffer.alloc(0);
        if (ephemeralGcsStore || !hasVertexGcs || !opts?.pagesOverride) {
            pdfBuffer = await loadPdfBufferForJob(job, opts?.pdfBuffer);
        }

        const trackedEphemeralObjectsMap = new Map<string, UploadedEphemeralWindowObject>();
        if (Array.isArray(job.ephemeralWindowObjects)) {
            for (const obj of job.ephemeralWindowObjects) {
                if (obj?.objectPath) {
                    trackedEphemeralObjectsMap.set(obj.objectPath, obj);
                }
            }
        }

        let pages: ExtractedPdfPageText[];
        if (Array.isArray(opts?.pagesOverride) && opts!.pagesOverride.length > 0) {
            pages = opts!.pagesOverride;
        } else {
            pages = await extractPdfPageTexts(pdfBuffer, undefined, DEFAULT_NATIVE_TEXT_THRESHOLD_CHARS);
            if (pages.length === 0 && pdfBuffer.length > 0) {
                const doc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
                const totalCount = doc.getPageCount();
                pages = Array.from({ length: totalCount }, (_, i) => ({
                    pageIndex: i,
                    pageNumber: i + 1,
                    text: '',
                    charCount: 0,
                    effectiveBodyChars: 0,
                    isVisualFirst: true,
                    isScannedCandidate: true,
                }));
            }
        }

        const pagesTotal = pages.length;
        const windowSize = clampWindowSize(job.windowSize);
        const overlap = clampOverlap(job.overlap, windowSize);
        const ranges = computePdfWindowRanges(pagesTotal, windowSize, overlap);

        const existingMap = new Map<number, PdfWindowState>();
        if (Array.isArray(job.windows)) {
            for (const w of job.windows) {
                existingMap.set(w.windowIndex, w);
            }
        }

        const windowsState: PdfWindowState[] = ranges.map((r) => {
            const prev = existingMap.get(r.windowIndex);
            if (prev) {
                return {
                    ...prev,
                    totalWindows: r.totalWindows,
                    startPage: r.startPage,
                    endPage: r.endPage,
                };
            }
            return {
                windowIndex: r.windowIndex,
                totalWindows: r.totalWindows,
                startPage: r.startPage,
                endPage: r.endPage,
                status: 'PENDING',
                attempts: 0,
                transport: hasVertexGcs ? 'VERTEX_GCS_FILE_URI' : 'INLINE_WINDOW_PDF',
                error: null,
                startedAt: null,
                completedAt: null,
            };
        });

        await persistJobPatch(jobRef, {
            pagesTotal,
            windows: windowsState,
        });

        const windowsToRun = windowsState.filter((w) => {
            if (typeof payload.windowIndex === 'number' && payload.windowIndex >= 1) {
                return w.windowIndex === payload.windowIndex && w.status !== 'COMPLETED';
            }
            if (payload.onlyFailedWindows) {
                return w.status === 'FAILED';
            }
            return w.status !== 'COMPLETED';
        });

        if (windowsToRun.length > 0) {
            if (pdfBuffer.length === 0 && (ephemeralGcsStore || !hasVertexGcs)) {
                pdfBuffer = await loadPdfBufferForJob(job, opts?.pdfBuffer);
            }

            const builtWindows = await buildSegmentedPdfWindows({
                pdfBuffer,
                pages,
                tokenizer,
                windowSize,
                overlap,
                gcsUri: hasVertexGcs && !ephemeralGcsStore ? effectiveGcsUri : null,
                useVertexAi: useVertex,
                jobId: job.jobId,
                ephemeralGcsStore,
                windowIndices: windowsToRun.map((w) => w.windowIndex),
                maxInlineBytes: opts?.maxInlineBytes ?? MAX_INLINE_WINDOW_BYTES,
                onWindowUploaded: (obj) => {
                    trackedEphemeralObjectsMap.set(obj.objectPath, obj);
                },
            });

            if (trackedEphemeralObjectsMap.size > 0) {
                await persistJobPatch(jobRef, {
                    ephemeralWindowObjects: Array.from(trackedEphemeralObjectsMap.values()),
                });
            }

            const builtByIndex = new Map(builtWindows.map((bw) => [bw.windowIndex, bw]));
            const runner = opts.windowRunner;
            const concurrency = Math.max(
                1,
                Math.min(4, Math.floor(opts?.maxConcurrentWindows ?? DEFAULT_WINDOW_CONCURRENCY))
            );

            await runWithBoundedConcurrency(windowsToRun, concurrency, async (wState) => {
                const isRetry = wState.status === 'FAILED' || wState.attempts > 0;
                const nowStart = new Date().toISOString();
                wState.status = isRetry ? 'RETRYING' : 'PROCESSING';
                wState.attempts = (wState.attempts || 0) + 1;
                wState.startedAt = nowStart;
                wState.error = null;

                await windowsCol.doc(String(wState.windowIndex)).set(
                    {
                        ...wState,
                        updatedAt: nowStart,
                    },
                    { merge: true }
                );

                const bw = builtByIndex.get(wState.windowIndex);
                try {
                    const mediaPayload: InlineMediaPart[] | undefined = bw?.fileParts?.length
                        ? undefined
                        : bw?.splitInlineMediaParts?.length
                        ? bw.splitInlineMediaParts
                        : bw?.pdfMediaPart
                        ? [bw.pdfMediaPart]
                        : undefined;

                    const rawOutput = await runner({
                        job,
                        windowState: { ...wState },
                        pages: bw?.pages ?? pages.slice(wState.startPage - 1, wState.endPage),
                        tokenizedNativeText: bw?.tokenizedNativeText ?? '',
                        isVisualFirst: bw?.isVisualFirst ?? false,
                        transport: bw?.transport ?? (hasVertexGcs ? 'VERTEX_GCS_FILE_URI' : 'INLINE_WINDOW_PDF'),
                        fileParts: bw?.fileParts,
                        media: mediaPayload,
                    });

                    const remapped = tokenizer.rehydrateValue(
                        remapExtractionWindowPages(rawOutput, wState.startPage, wState.endPage)
                    );
                    remapped._windowStartPage = wState.startPage;
                    remapped._windowEndPage = wState.endPage;

                    const doneAt = new Date().toISOString();
                    wState.status = 'COMPLETED';
                    wState.transport = bw?.transport ?? wState.transport;
                    wState.completedAt = doneAt;
                    wState.error = null;

                    await windowsCol.doc(String(wState.windowIndex)).set(
                        {
                            ...wState,
                            output: remapped,
                            updatedAt: doneAt,
                        },
                        { merge: true }
                    );
                } catch (winErr: any) {
                    const failAt = new Date().toISOString();
                    const errMsg = String(winErr?.message || winErr || 'WINDOW_PROCESSING_ERROR');
                    wState.status = 'FAILED';
                    wState.error = errMsg;
                    wState.completedAt = failAt;

                    await windowsCol.doc(String(wState.windowIndex)).set(
                        {
                            ...wState,
                            error: errMsg,
                            updatedAt: failAt,
                        },
                        { merge: true }
                    );
                }
            });
        }

        // Sincronizar estados desde subcolección `windows/` y recolectar outputs COMPLETED en orden
        // (reutiliza ventanas previas en retry selectivo y evita pisar estados bajo fan-out concurrente).
        const orderedCompletedOutputs: Record<string, any>[] = [];
        const ranWindowIndices = new Set(windowsToRun.map((w) => w.windowIndex));
        for (const wState of [...windowsState].sort((a, b) => a.windowIndex - b.windowIndex)) {
            const wSnap = await windowsCol.doc(String(wState.windowIndex)).get();
            const wData = wSnap?.exists ? wSnap.data?.() : null;
            if (wData && !ranWindowIndices.has(wState.windowIndex) && typeof wData.status === 'string') {
                wState.status = wData.status as PdfWindowStatus;
                if (typeof wData.attempts === 'number') wState.attempts = wData.attempts;
                if (wData.completedAt !== undefined) wState.completedAt = wData.completedAt;
                if (wData.error !== undefined) wState.error = wData.error;
                if (wData.transport !== undefined) wState.transport = wData.transport;
            }
            if (wState.status !== 'COMPLETED') continue;
            if (wData?.output && typeof wData.output === 'object') {
                orderedCompletedOutputs.push(wData.output);
                if (Array.isArray(wData.output.truncatedCollections)) {
                    for (const colName of wData.output.truncatedCollections) {
                        if (typeof colName === 'string' && !truncatedCollections.includes(colName)) {
                            truncatedCollections.push(colName);
                        }
                    }
                }
            }
        }

        const rawMergedResult =
            orderedCompletedOutputs.length > 0
                ? mergeRawObjectsConservatively(orderedCompletedOutputs, { truncatedCollections })
                : null;
        // Rehidratación PII garantizada antes de validaciones, volcado spill y persistencia en Firestore.
        const mergedResult = rawMergedResult ? tokenizer.rehydrateValue(rawMergedResult) : null;

        if (mergedResult) {
            // Normalización determinista PEC tradicional vs Declaración Minera en jobs P4 multi-ventana
            const isP4Job =
                job.slotHint === 'P4_INSTRUMENT' ||
                job.hintCategory === 'RES_SERNAGEOMIN_PM' ||
                job.hintCategory === 'RES_SERNAGEOMIN_DM';
            const mergedDigestObj =
                mergedResult.instrumentDigest && typeof mergedResult.instrumentDigest === 'object'
                    ? (mergedResult.instrumentDigest as Record<string, any>)
                    : null;
            const mergedSernObj =
                mergedResult.structuredProposal?.sernageomin &&
                typeof mergedResult.structuredProposal.sernageomin === 'object'
                    ? (mergedResult.structuredProposal.sernageomin as Record<string, any>)
                    : null;
            if (
                isP4Job &&
                (mergedResult.instrumentCategory !== undefined ||
                    mergedResult.regulatoryStage !== undefined ||
                    mergedDigestObj !== null ||
                    mergedSernObj !== null)
            ) {
                const resolvedP4 = resolveDocumentInstrumentClassification({
                    originalDocumentTitle:
                        mergedDigestObj?.originalDocumentTitle ??
                        mergedSernObj?.originalDocumentTitle ??
                        mergedResult.originalDocumentTitle ??
                        null,
                    summaryTitle: mergedResult.summaryTitle ?? null,
                    originalFilename: job.originalFilename ?? mergedDigestObj?.fileName ?? null,
                    executiveSummary:
                        mergedDigestObj?.executiveSummary ?? mergedResult.executiveSummary ?? null,
                    criticalFacts: Array.isArray(mergedDigestObj?.criticalFacts)
                        ? mergedDigestObj.criticalFacts
                        : Array.isArray(mergedResult.criticalFacts)
                        ? mergedResult.criticalFacts
                        : undefined,
                    aiInstrumentCategory:
                        mergedDigestObj?.instrumentCategory ?? mergedResult.instrumentCategory ?? null,
                    aiRegulatoryStage:
                        mergedSernObj?.regulatoryStage ?? mergedResult.regulatoryStage ?? null,
                    aiClosurePlanType:
                        mergedDigestObj?.closurePlanType ??
                        mergedSernObj?.closurePlanType ??
                        mergedResult.closurePlanType ??
                        null,
                    closurePlanResolution:
                        mergedDigestObj?.closurePlanResolution ??
                        mergedSernObj?.closurePlanResolution ??
                        mergedResult.closurePlanResolution ??
                        null,
                    regulatorySubRegime:
                        mergedDigestObj?.regulatorySubRegime ??
                        mergedSernObj?.regulatorySubRegime ??
                        mergedResult.regulatorySubRegime ??
                        null,
                    authorizedMonthlyTpm:
                        typeof (
                            mergedDigestObj?.authorizedMonthlyTpm ??
                            mergedSernObj?.authorizedMonthlyTpm ??
                            mergedResult.authorizedMonthlyTpm
                        ) === 'number'
                            ? mergedDigestObj?.authorizedMonthlyTpm ??
                              mergedSernObj?.authorizedMonthlyTpm ??
                              mergedResult.authorizedMonthlyTpm
                            : null,
                });

                if (mergedResult.instrumentCategory !== undefined) {
                    mergedResult.instrumentCategory = resolvedP4.instrumentCategory;
                }
                if (mergedResult.regulatoryStage !== undefined) {
                    mergedResult.regulatoryStage = resolvedP4.regulatoryStage;
                }
                if (mergedResult.closurePlanType !== undefined && resolvedP4.closurePlanType !== null) {
                    mergedResult.closurePlanType = resolvedP4.closurePlanType;
                }
                if (mergedResult.regulatorySubRegime !== undefined) {
                    mergedResult.regulatorySubRegime = resolvedP4.regulatorySubRegime;
                }
                if (mergedResult.documentCategory !== undefined) {
                    mergedResult.documentCategory = resolvedP4.documentCategory;
                }
                if (mergedDigestObj) {
                    mergedDigestObj.instrumentCategory = resolvedP4.instrumentCategory;
                    mergedDigestObj.regulatorySubRegime = resolvedP4.regulatorySubRegime;
                    if (resolvedP4.closurePlanType !== null) {
                        mergedDigestObj.closurePlanType = resolvedP4.closurePlanType;
                    }
                }
                if (mergedSernObj) {
                    mergedSernObj.regulatoryStage = resolvedP4.regulatoryStage;
                    if (resolvedP4.regulatorySubRegime === null) {
                        delete mergedSernObj.regulatorySubRegime;
                    } else {
                        mergedSernObj.regulatorySubRegime = resolvedP4.regulatorySubRegime;
                    }
                    if (resolvedP4.closurePlanType !== null) {
                        mergedSernObj.closurePlanType = resolvedP4.closurePlanType;
                    }
                }
            }

            // Pasada 1: Deduplicación y afinidad semántica (strict tenantId, degradación graceful offline)
            try {
                const dedupeService = opts?.dedupeService ?? new DocumentEmbeddingDedupeService();
                const existingVectors = Array.isArray(opts?.existingDocumentVectors)
                    ? opts!.existingDocumentVectors
                    : [];
                if (existingVectors.length > 0 && Array.isArray(opts?.candidateEmbedding) && opts!.candidateEmbedding.length > 0) {
                    mergedResult.versionAffinityMatches = dedupeService.findVersionAndAffinityMatches({
                        tenantId: job.tenantId,
                        candidate: {
                            documentId: job.casSha256,
                            tenantId: job.tenantId,
                            title: mergedResult.summaryTitle ?? job.originalFilename ?? null,
                            category: job.hintCategory ?? null,
                            embedding: opts!.candidateEmbedding,
                        },
                        existing: existingVectors,
                    });
                }
            } catch {
                // Degradación graceful offline
            }

            // Pasada 2: Verificador de citas y compuerta de ambigüedad temporal
            try {
                const verifier = opts?.verifier ?? new VerbatimFieldVerifier({ tenantId: job.tenantId });
                const allowModel = opts?.allowModelVerification ?? Boolean(opts?.verifier);

                const lowConfFields = [
                    ...(Array.isArray(mergedResult.criticalFacts) ? mergedResult.criticalFacts : []),
                    ...(Array.isArray(mergedResult.proposedFields) ? mergedResult.proposedFields : []),
                ]
                    .filter((f: any) => f && (f.confidence === null || f.confidence === undefined || f.confidence < 0.8))
                    .map((f: any) => ({
                        fieldPath: f.fieldPath || `${f.section || 'DOC'}.${f.label || 'field'}`,
                        label: f.label,
                        value: String(f.value ?? ''),
                        unit: f.unit ?? null,
                        sourcePage: f.sourcePage ?? null,
                        verbatimExcerpt: f.verbatimExcerpt ?? null,
                        confidence: typeof f.confidence === 'number' ? f.confidence : null,
                    }));

                if (lowConfFields.length > 0 && allowModel) {
                    const report = await verifier.verifyFields(lowConfFields).catch(() => null);
                    if (report) {
                        mergedResult.verificationReport = report;
                    }
                }

                const rawConflicts = Array.isArray(mergedResult.temporalConflicts)
                    ? mergedResult.temporalConflicts
                    : [];
                if (rawConflicts.length > 0) {
                    const existingFindings: PillarFinding[] = Array.isArray(mergedResult.findings)
                        ? [...mergedResult.findings]
                        : [];
                    const updatedConflicts: any[] = [];
                    const supersedes = Array.isArray(mergedResult.supersedes)
                        ? [...mergedResult.supersedes]
                        : [];

                    for (const conflict of rawConflicts) {
                        if (!conflict || conflict.status === 'RESOLVED') {
                            updatedConflicts.push(conflict);
                            continue;
                        }
                        const pairVerdict = await verifier.verifyConflictingWindowPair({
                            field: conflict.field,
                            existing: {
                                value: conflict.existing?.value,
                                effectiveDate: conflict.existing?.effectiveDate,
                                sourcePage: conflict.existing?.sourcePage,
                                casSha256: conflict.existing?.casSha256 ?? job.casSha256,
                                verbatimExcerpt: conflict.existing?.verbatimExcerpt,
                                isAmendment: conflict.existing?.isAmendment,
                            },
                            incoming: {
                                value: conflict.incoming?.value,
                                effectiveDate: conflict.incoming?.effectiveDate,
                                sourcePage: conflict.incoming?.sourcePage,
                                casSha256: conflict.incoming?.casSha256 ?? job.casSha256,
                                verbatimExcerpt: conflict.incoming?.verbatimExcerpt,
                                isAmendment: conflict.incoming?.isAmendment,
                            },
                            reason: conflict.reason,
                            allowModelCall: allowModel,
                        });

                        if (pairVerdict.verdict === 'CONFIRMED' && pairVerdict.winner) {
                            updatedConflicts.push({ ...conflict, status: 'RESOLVED' });
                            if (pairVerdict.winner === 'INCOMING') {
                                supersedes.push({
                                    field: conflict.field,
                                    previousValue: conflict.existing?.value ?? null,
                                    newValue: conflict.incoming?.value ?? null,
                                    previousDate: conflict.existing?.effectiveDate ?? null,
                                    newDate: conflict.incoming?.effectiveDate ?? null,
                                    previousSourcePage: conflict.existing?.sourcePage ?? null,
                                    newSourcePage: conflict.incoming?.sourcePage ?? null,
                                    reason: pairVerdict.reasonCode,
                                });
                            }
                        } else {
                            updatedConflicts.push({ ...conflict, status: 'OPEN' });
                            const { pillarId, remediationTab } = resolveTemporalConflictPillarContext({
                                documentCategory: mergedResult.documentCategory ?? null,
                                hintCategory: job.hintCategory ?? null,
                                slotHint: job.slotHint ?? null,
                            });
                            const sources: PillarFinding['sources'] = [
                                {
                                    pillarId,
                                    casSha256: (conflict.existing?.casSha256 ?? job.casSha256).toLowerCase(),
                                    value: conflict.existing?.value ?? null,
                                    sourcePage: conflict.existing?.sourcePage ?? null,
                                    verbatimExcerpt: conflict.existing?.verbatimExcerpt ?? null,
                                },
                                {
                                    pillarId,
                                    casSha256: (conflict.incoming?.casSha256 ?? job.casSha256).toLowerCase(),
                                    value: conflict.incoming?.value ?? null,
                                    sourcePage: conflict.incoming?.sourcePage ?? null,
                                    verbatimExcerpt: conflict.incoming?.verbatimExcerpt ?? null,
                                },
                            ];
                            existingFindings.push({
                                findingId: computePillarFindingId({
                                    pillarId,
                                    ruleCode: 'TEMPORAL_CONFLICT_AMBIGUOUS',
                                    field: conflict.field,
                                    sources,
                                }),
                                kind: 'CONFLICT_TEMPORAL_AMBIGUOUS',
                                severity: 'CRITICAL',
                                ruleCode: 'TEMPORAL_CONFLICT_AMBIGUOUS',
                                pillarId,
                                field: conflict.field,
                                sources,
                                sourcePage: conflict.existing?.sourcePage ?? conflict.incoming?.sourcePage ?? null,
                                remediationTab,
                                blockingOperation: true,
                                status: 'OPEN',
                                title: sanitizeFindingTitle(
                                    `Conflicto temporal sin fecha documental concluyente en ${conflict.field}.`
                                ),
                            });
                        }
                    }

                    mergedResult.temporalConflicts = updatedConflicts;
                    if (supersedes.length > 0) mergedResult.supersedes = supersedes;
                    mergedResult.findings = deduplicatePillarFindings(existingFindings);
                }
            } catch {
                // Fail-closed
            }
        }

        let compactResult: Record<string, any> | null = mergedResult;
        let spillPointer: PdfResultSpillPointer | null = null;
        if (mergedResult) {
            const spilled = await spillResultIfOversized(jobRef, mergedResult);
            compactResult = spilled.compactResult;
            spillPointer = spilled.spillPointer;
        }

        const metrics = computePageCoverageMetrics(windowsState, pagesTotal);
        const persistedPillar = await persistPillarExtractionIfApplicable({
            db,
            job,
            finalStatus: metrics.finalStatus,
            fullResult: mergedResult,
        }).catch((pErr: any) => {
            console.warn('[PdfIngestionJobService] pillar_extractions write warning:', pErr);
            return null;
        });

        const nowIso = new Date().toISOString();
        const completedAt = metrics.finalStatus === 'COMPLETED' ? nowIso : job.completedAt ?? null;
        let persistedEphemeralObjects = Array.from(trackedEphemeralObjectsMap.values());
        let ephemeralWindowsCleanedAt: string | null = job.ephemeralWindowsCleanedAt ?? null;
        let ephemeralWindowsDeletedCount = job.ephemeralWindowsDeletedCount ?? 0;

        if (metrics.finalStatus === 'COMPLETED' && persistedEphemeralObjects.length > 0 && ephemeralGcsStore) {
            const cleanupRes = await cleanupEphemeralWindowObjects(
                ephemeralGcsStore,
                persistedEphemeralObjects
            );
            ephemeralWindowsDeletedCount += cleanupRes.deletedCount;
            if (cleanupRes.failedCount === 0) {
                persistedEphemeralObjects = [];
                ephemeralWindowsCleanedAt = nowIso;
            }
        }

        const finalPatch: Partial<PdfIngestionJobRecord> = {
            status: metrics.finalStatus,
            pagesTotal,
            pagesDigested: metrics.pagesDigested,
            pagesFailed: metrics.pagesFailed,
            failedWindowRanges: metrics.failedWindowRanges,
            truncatedCollections,
            windows: windowsState,
            ephemeralWindowObjects: persistedEphemeralObjects,
            ephemeralWindowsCleanedAt,
            ephemeralWindowsDeletedCount,
            result: compactResult,
            resultSpilledToSubcollections: spillPointer,
            ...(persistedPillar
                ? {
                      extractionId: persistedPillar.extractionId,
                      pillar: persistedPillar.pillar,
                  }
                : {}),
            completedAt,
            updatedAt: nowIso,
            updatedAtMs: Date.now(),
        };

        await jobRef.set(finalPatch, { merge: true });
        return {
            ...job,
            ...finalPatch,
        } as PdfIngestionJobRecord;
    } catch (fatalErr: any) {
        const failAt = new Date().toISOString();
        const errMsg = String(fatalErr?.message || fatalErr || 'PDF_INGESTION_FATAL_ERROR');
        const failPatch: Partial<PdfIngestionJobRecord> = {
            status: 'FAILED',
            error: errMsg,
            updatedAt: failAt,
            updatedAtMs: Date.now(),
        };
        await jobRef.set(failPatch, { merge: true }).catch(() => {});
        return {
            ...job,
            ...failPatch,
        } as PdfIngestionJobRecord;
    } finally {
        tokenizer.destroy();
    }
}

function drainLocalJobQueue(): void {
    while (runningLocalJobsCount < MAX_CONCURRENT_LOCAL_JOBS && pendingLocalJobs.length > 0) {
        const next = pendingLocalJobs.shift()!;
        void runLocalJobSlot(next.payload, next.opts);
    }
}

async function runLocalJobSlot(
    payload: PdfIngestionWorkerPayload,
    opts?: WorkerExecutionOptions
): Promise<void> {
    runningLocalJobsCount++;
    try {
        await executePdfIngestionWorkerTask(payload, opts);
    } finally {
        activeLocalJobs.delete(payload.jobId);
        runningLocalJobsCount = Math.max(0, runningLocalJobsCount - 1);
        drainLocalJobQueue();
    }
}

function dispatchLocalAsync(payload: PdfIngestionWorkerPayload, opts?: WorkerExecutionOptions): void {
    if (activeLocalJobs.has(payload.jobId)) return;
    activeLocalJobs.add(payload.jobId);
    if (runningLocalJobsCount >= MAX_CONCURRENT_LOCAL_JOBS) {
        pendingLocalJobs.push({ payload, opts });
        return;
    }
    setImmediate(() => {
        void runLocalJobSlot(payload, opts);
    });
}

export function buildZeroPiiCloudTasksPayload(
    payload: PdfIngestionWorkerPayload
): PdfCloudTasksZeroPiiPayload {
    const windowIndex =
        typeof payload.windowIndex === 'number' &&
        Number.isInteger(payload.windowIndex) &&
        payload.windowIndex >= 0
            ? payload.windowIndex
            : 0;
    return {
        jobId: payload.jobId,
        tenantId: payload.tenantId,
        casSha256: payload.casSha256.toLowerCase(),
        windowIndex,
    };
}

function isCloudTasksAlreadyExistsError(err: any): boolean {
    if (!err) return false;
    if (err.code === 6 || err.code === 'ALREADY_EXISTS') return true;
    const msg = String(err.message || '').toUpperCase();
    return msg.includes('ALREADY_EXISTS') || msg.includes('ALREADY EXISTS');
}

export async function dispatchCloudTasksOrLocal(
    payload: PdfIngestionWorkerPayload,
    opts?: WorkerExecutionOptions & { retryAttempt?: number }
): Promise<'CLOUD_TASKS_OIDC' | 'LOCAL_ASYNC_WORKER'> {
    const cfg = resolvePdfCloudTasksConfig();

    if (cfg.nodeEnv === 'production') {
        if (!cfg.gcpProjectId) {
            throw new Error('[PdfIngestionJobService] GCP_PROJECT_ID ausente en producción.');
        }
        if (!cfg.workerServiceUrl || !cfg.workerServiceUrl.startsWith('https://')) {
            throw new Error(
                '[PdfIngestionJobService] WORKER_SERVICE_URL inválido o ausente en producción (sin fallback local).'
            );
        }
        if (!cfg.workerSaEmail) {
            throw new Error(
                '[PdfIngestionJobService] WORKER_SA_EMAIL ausente en producción (sin fallback local).'
            );
        }
        if (!cfg.cloudTasksLocation || cfg.cloudTasksLocation.toLowerCase() === 'southamerica-west1') {
            throw new Error(
                `[PdfIngestionJobService] CLOUD_TASKS_LOCATION inválido (${cfg.cloudTasksLocation}); southamerica-west1 no soporta Cloud Tasks.`
            );
        }
        if (!cfg.queueName) {
            throw new Error('[PdfIngestionJobService] PDF_INGESTION_QUEUE ausente en producción.');
        }

        if (!tasksClient) tasksClient = new CloudTasksClient();
        const queuePath = tasksClient.queuePath(
            cfg.gcpProjectId,
            cfg.cloudTasksLocation,
            cfg.queueName
        );
        const zeroPiiPayload = buildZeroPiiCloudTasksPayload(payload);
        const targetUrl = `${cfg.workerServiceUrl}/api/b2b/internal/pdf-ingestion-worker`;
        const safeJobSlug = zeroPiiPayload.jobId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
        const attemptSuffix =
            typeof opts?.retryAttempt === 'number' && opts.retryAttempt > 0
                ? `-a${Math.floor(opts.retryAttempt)}`
                : '';
        const nameHash = createHash('sha256')
            .update(`${zeroPiiPayload.jobId}|w${zeroPiiPayload.windowIndex}${attemptSuffix}`)
            .digest('hex')
            .slice(0, 16);
        const taskName = `${queuePath}/tasks/${safeJobSlug}-w${zeroPiiPayload.windowIndex}${attemptSuffix}-${nameHash}`;

        const requestHeaders: Record<string, string> = {
            'Content-Type': 'application/json',
            ...(payload.onlyFailedWindows ? { [CLOUD_TASKS_ONLY_FAILED_WINDOWS_HEADER]: '1' } : {}),
        };

        try {
            await tasksClient.createTask({
                parent: queuePath,
                task: {
                    name: taskName,
                    dispatchDeadline: { seconds: CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS },
                    httpRequest: {
                        httpMethod: 'POST',
                        url: targetUrl,
                        headers: requestHeaders,
                        body: Buffer.from(JSON.stringify(zeroPiiPayload)).toString('base64'),
                        oidcToken: {
                            serviceAccountEmail: cfg.workerSaEmail,
                            audience: cfg.workerServiceUrl,
                        },
                    },
                },
            });
            return 'CLOUD_TASKS_OIDC';
        } catch (err: any) {
            if (isCloudTasksAlreadyExistsError(err)) {
                return 'CLOUD_TASKS_OIDC';
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            throw new Error(
                `[PdfIngestionJobService] Error encolando en Cloud Tasks (${cfg.cloudTasksLocation}/${cfg.queueName}); fallback local prohibido en producción: ${errMsg}`
            );
        }
    }

    dispatchLocalAsync(payload, opts);
    return 'LOCAL_ASYNC_WORKER';
}

/**
 * Encola un trabajo persistente de extracción PDF por ventanas con solape (`202 Accepted`).
 */
export async function enqueuePillarPdfExtraction(
    params: EnqueuePillarPdfExtractionParams
): Promise<{
    jobId: string;
    status: PdfIngestionJobStatus;
    dispatchMode: 'CLOUD_TASKS_OIDC' | 'LOCAL_ASYNC_WORKER';
    alreadyRunning?: boolean;
}> {
    const db = resolveDb(params.db);
    const windowSize = clampWindowSize(params.windowSize);
    const overlap = clampOverlap(params.overlap, windowSize);
    const idempotencyKey = buildPdfIngestionIdempotencyKey(params);
    const jobId = buildDeterministicJobId(params);
    const jobRef = db.collection(PDF_INGESTION_JOBS_COLLECTION).doc(jobId);

    const existingSnap = await jobRef.get().catch(() => null);
    if (existingSnap?.exists && isJobActivelyRunning(jobId, existingSnap.data())) {
        return {
            jobId,
            status: existingSnap.data().status as PdfIngestionJobStatus,
            dispatchMode: (existingSnap.data().dispatchMode || 'LOCAL_ASYNC_WORKER') as
                | 'CLOUD_TASKS_OIDC'
                | 'LOCAL_ASYNC_WORKER',
            alreadyRunning: true,
        };
    }

    const cfg = resolvePdfCloudTasksConfig();
    const nowIso = new Date().toISOString();
    const gcsUri = resolveGcsUri(params.storagePath, params.gcsUri);
    const initialRecord: PdfIngestionJobRecord = {
        jobId,
        idempotencyKey,
        tenantId: params.tenantId,
        projectId: params.projectId ?? null,
        actorUid: params.actorUid ?? null,
        casSha256: params.casSha256.toLowerCase(),
        rawInputSha256: params.rawInputSha256 ?? null,
        storagePath: params.storagePath ?? null,
        gcsUri,
        downloadUrl: params.downloadUrl ?? null,
        originalFilename: params.originalFilename ?? null,
        originalBytes: params.originalBytes,
        optimizedBytes: params.optimizedBytes,
        savingsPct: params.savingsPct,
        accessTier: params.accessTier ?? 'CONTRACTUAL_PRIVATE',
        hintCategory: params.hintCategory ?? null,
        slotHint: params.slotHint ?? null,
        previewDocumentKind: params.previewDocumentKind ?? null,
        previewProjectNameDraft: params.previewProjectNameDraft ?? null,
        harvestVisuals: params.harvestVisuals !== false,
        forceReextract: Boolean(params.forceReextract),
        windowSize,
        overlap,
        windowingVersion: SEGMENTED_WINDOWING_VERSION,
        status: 'PENDING',
        dispatchMode: cfg.nodeEnv === 'production' ? 'CLOUD_TASKS_OIDC' : 'LOCAL_ASYNC_WORKER',
        pagesTotal: 0,
        pagesDigested: 0,
        pagesFailed: 0,
        failedWindowRanges: [],
        truncatedCollections: [],
        windows: [],
        extractionId: null,
        pillar: null,
        result: null,
        resultSpilledToSubcollections: null,
        error: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        updatedAtMs: Date.now(),
        completedAt: null,
    };

    await jobRef.set(initialRecord);

    const payload: PdfIngestionWorkerPayload = {
        jobId,
        tenantId: params.tenantId,
        casSha256: params.casSha256.toLowerCase(),
        windowIndex: 0,
        onlyFailedWindows: false,
    };

    const workerOpts: WorkerExecutionOptions = {
        db: params.db,
        pdfBuffer: params.pdfBuffer,
        windowRunner: params.windowRunner,
        extractor: params.extractor,
        accountTaxId: params.accountTaxId,
        project: params.project,
        existingTenures: params.existingTenures,
        pagesOverride: params.pagesOverride,
        maxConcurrentWindows: params.maxConcurrentWindows,
        ephemeralGcsStore: params.ephemeralGcsStore,
        useVertexAi: params.useVertexAi,
        dedupeService: params.dedupeService,
        existingDocumentVectors: params.existingDocumentVectors,
        candidateEmbedding: params.candidateEmbedding,
        verifier: params.verifier,
        allowModelVerification: params.allowModelVerification,
    };

    if (params.runSync) {
        const finished = await executePdfIngestionWorkerTask(payload, workerOpts);
        return {
            jobId,
            status: finished.status,
            dispatchMode: 'LOCAL_ASYNC_WORKER',
        };
    }

    const dispatchMode = await dispatchCloudTasksOrLocal(payload, workerOpts);
    if (dispatchMode !== initialRecord.dispatchMode) {
        await persistJobPatch(jobRef, { dispatchMode });
    }

    return {
        jobId,
        status: 'PENDING',
        dispatchMode,
    };
}

/**
 * Consulta el estado persistido de un trabajo `pdf_ingestion_jobs/{jobId}` (opcionalmente aislado por `tenantId`).
 * Por defecto reensambla transparentemente los resultados volcados (`> 900 KB`) desde `facts/` y `clauses/`.
 */
export async function getPdfIngestionJob(
    jobId: string,
    opts?: { tenantId?: string; db?: any; includeSpilled?: boolean }
): Promise<PdfIngestionJobRecord | null> {
    const db = resolveDb(opts?.db);
    const snap = await db.collection(PDF_INGESTION_JOBS_COLLECTION).doc(jobId).get();
    if (!snap?.exists) return null;
    const data = snap.data() as PdfIngestionJobRecord;
    if (opts?.tenantId && data.tenantId !== opts.tenantId) {
        return null;
    }
    if (opts?.includeSpilled !== false && data.result && data.resultSpilledToSubcollections) {
        const reassembled = await reassembleSpilledJobResult(db, data);
        return {
            ...data,
            result: reassembled,
        };
    }
    return data;
}

/**
 * Reintenta selectivamente SOLO las ventanas en estado `FAILED` sin reprocesar ventanas `COMPLETED`.
 */
export async function retryFailedWindows(
    jobId: string,
    opts?: {
        tenantId?: string;
        db?: any;
        pdfBuffer?: Buffer;
        windowRunner?: PdfWindowRunnerFn;
        pagesOverride?: ExtractedPdfPageText[];
        maxConcurrentWindows?: number;
        runSync?: boolean;
        ephemeralGcsStore?: EphemeralWindowGcsStore | null;
        useVertexAi?: boolean;
    }
): Promise<{
    jobId: string;
    retriedWindowsCount: number;
    status: PdfIngestionJobStatus;
    job?: PdfIngestionJobRecord | null;
}> {
    const db = resolveDb(opts?.db);
    const jobRef = db.collection(PDF_INGESTION_JOBS_COLLECTION).doc(jobId);
    const snap = await jobRef.get();
    if (!snap?.exists) {
        throw new Error(`pdf_ingestion_jobs/${jobId} no existe.`);
    }

    const job = snap.data() as PdfIngestionJobRecord;
    if (opts?.tenantId && job.tenantId !== opts.tenantId) {
        const err: any = new Error('Acceso denegado a trabajo de otro tenant.');
        err.statusCode = 403;
        throw err;
    }

    const failedWindows = (job.windows || []).filter((w) => w.status === 'FAILED');
    if (failedWindows.length === 0) {
        return {
            jobId,
            retriedWindowsCount: 0,
            status: job.status,
            job,
        };
    }

    const payload: PdfIngestionWorkerPayload = {
        jobId,
        tenantId: job.tenantId,
        casSha256: job.casSha256,
        onlyFailedWindows: true,
    };

    const workerOpts: WorkerExecutionOptions = {
        db: opts?.db,
        pdfBuffer: opts?.pdfBuffer,
        windowRunner: opts?.windowRunner,
        pagesOverride: opts?.pagesOverride,
        maxConcurrentWindows: opts?.maxConcurrentWindows,
        ephemeralGcsStore: opts?.ephemeralGcsStore,
        useVertexAi: opts?.useVertexAi,
    };

    if (opts?.runSync) {
        const updatedJob = await executePdfIngestionWorkerTask(payload, workerOpts);
        return {
            jobId,
            retriedWindowsCount: failedWindows.length,
            status: updatedJob.status,
            job: updatedJob,
        };
    }

    const retryAttempt = Math.max(1, ...failedWindows.map((w) => (w.attempts || 0) + 1));
    await persistJobPatch(jobRef, { status: 'PROCESSING' });

    const cfg = resolvePdfCloudTasksConfig();
    if (cfg.nodeEnv === 'production') {
        // Fan-out por ventana fallida en Cloud Tasks (Zero-PII body + X-Minreport-Only-Failed-Windows: 1)
        for (const fw of failedWindows) {
            const winRetryAttempt = Math.max(1, (fw.attempts || 0) + 1);
            await dispatchCloudTasksOrLocal(
                {
                    jobId,
                    tenantId: job.tenantId,
                    casSha256: job.casSha256,
                    windowIndex: fw.windowIndex,
                    onlyFailedWindows: true,
                },
                { ...workerOpts, retryAttempt: winRetryAttempt }
            );
        }
    } else {
        await dispatchCloudTasksOrLocal(payload, { ...workerOpts, retryAttempt });
    }

    return {
        jobId,
        retriedWindowsCount: failedWindows.length,
        status: 'PROCESSING',
    };
}

export async function recoverOrphanedPdfIngestionJobs(opts?: {
    db?: any;
    dispatchFn?: (
        payload: PdfIngestionWorkerPayload,
        dispatchOpts?: WorkerExecutionOptions & { retryAttempt?: number }
    ) => Promise<'CLOUD_TASKS_OIDC' | 'LOCAL_ASYNC_WORKER'>;
    leaseOwner?: string;
}): Promise<number> {
    if (recoveryInFlight) return 0;
    recoveryInFlight = true;
    let resumed = 0;

    try {
        const db = resolveDb(opts?.db);
        const dispatch = opts?.dispatchFn ?? dispatchCloudTasksOrLocal;
        const leaseOwner = opts?.leaseOwner || `watchdog_${process.pid}_${randomUUID().slice(0, 8)}`;

        const snap = await db
            .collection(PDF_INGESTION_JOBS_COLLECTION)
            .where('status', 'in', ['PENDING', 'PROCESSING'])
            .limit(20)
            .get()
            .catch(() => null);
        if (!snap || snap.empty) return 0;

        for (const docSnap of snap.docs) {
            const jobRef = db.collection(PDF_INGESTION_JOBS_COLLECTION).doc(docSnap.id);
            const leasedJob = await db
                .runTransaction(async (tx: any) => {
                    const freshSnap = await tx.get(jobRef);
                    if (!freshSnap?.exists) return null;
                    const data = freshSnap.data() as PdfIngestionJobRecord & {
                        recoveryLeaseUntilMs?: number;
                        recoveryLeaseOwner?: string;
                        recoveryAttempts?: number;
                    };
                    if (data.status !== 'PENDING' && data.status !== 'PROCESSING') return null;
                    if (isJobActivelyRunning(docSnap.id, data)) return null;
                    const nowMs = Date.now();
                    if (typeof data.recoveryLeaseUntilMs === 'number' && data.recoveryLeaseUntilMs > nowMs) {
                        return null;
                    }
                    const nextAttempt = (Number(data.recoveryAttempts) || 0) + 1;
                    tx.set(
                        jobRef,
                        {
                            recoveryLeaseOwner: leaseOwner,
                            recoveryLeaseUntilMs: nowMs + RECOVERY_LEASE_MS,
                            recoveryAttempts: nextAttempt,
                            updatedAt: new Date(nowMs).toISOString(),
                            updatedAtMs: nowMs,
                        },
                        { merge: true }
                    );
                    return {
                        jobId: docSnap.id,
                        tenantId: data.tenantId,
                        casSha256: data.casSha256,
                        recoveryAttempt: nextAttempt,
                    };
                })
                .catch(() => null);

            if (!leasedJob) continue;
            try {
                await dispatch(
                    {
                        jobId: leasedJob.jobId,
                        tenantId: leasedJob.tenantId,
                        casSha256: leasedJob.casSha256,
                        windowIndex: 0,
                        onlyFailedWindows: false,
                    },
                    { retryAttempt: leasedJob.recoveryAttempt }
                );
                resumed++;
            } catch (dispatchErr: any) {
                console.warn(
                    `[PdfIngestionJobService] Fallo re-despachando job huérfano ${leasedJob.jobId}:`,
                    dispatchErr?.message || dispatchErr
                );
                await jobRef
                    .set(
                        {
                            recoveryLeaseUntilMs: 0,
                            updatedAt: new Date().toISOString(),
                            updatedAtMs: Date.now(),
                        },
                        { merge: true }
                    )
                    .catch(() => {});
            }
        }
    } finally {
        recoveryInFlight = false;
    }

    return resumed;
}

export function startPdfIngestionWatchdog(): void {
    if (watchdogStarted) return;
    watchdogStarted = true;
    watchdogInitTimer = setTimeout(() => {
        watchdogInitTimer = null;
        void recoverOrphanedPdfIngestionJobs();
    }, 2000);
    if (typeof watchdogInitTimer.unref === 'function') {
        watchdogInitTimer.unref();
    }
    watchdogInterval = setInterval(() => {
        void recoverOrphanedPdfIngestionJobs();
    }, 45_000);
    if (typeof watchdogInterval.unref === 'function') {
        watchdogInterval.unref();
    }
}

export function stopPdfIngestionWatchdog(): void {
    if (watchdogInitTimer) {
        clearTimeout(watchdogInitTimer);
        watchdogInitTimer = null;
    }
    if (watchdogInterval) {
        clearInterval(watchdogInterval);
        watchdogInterval = null;
    }
    watchdogStarted = false;
}

export function buildTaskDedupDocId(taskName: string): string {
    return createHash('sha256').update(taskName.trim()).digest('hex');
}

export async function claimPdfIngestionTaskDedup(
    taskName: string | undefined,
    retryCount: number,
    jobId?: string,
    injectedDb?: any
): Promise<{ claimed: boolean; reason?: 'COMPLETED' | 'IN_FLIGHT' }> {
    const cleanTaskName = String(taskName || '').trim();
    if (!cleanTaskName) return { claimed: true };

    const db = resolveDb(injectedDb ?? customDedupDb);
    const dedupRef = db
        .collection(PDF_INGESTION_TASK_DEDUP_COLLECTION)
        .doc(buildTaskDedupDocId(cleanTaskName));
    const nowMs = Date.now();

    return db.runTransaction(async (tx: any) => {
        const snap = await tx.get(dedupRef);
        if (snap?.exists) {
            const existing = snap.data() || {};
            if (existing.status === 'COMPLETED') {
                return { claimed: false, reason: 'COMPLETED' as const };
            }
            const existingLease = Number(existing.leaseExpiresAtMs || 0);
            const existingRetry = Number(existing.retryCount || 0);
            if (
                existing.status === 'IN_FLIGHT' &&
                existingLease > nowMs &&
                retryCount <= existingRetry
            ) {
                return { claimed: false, reason: 'IN_FLIGHT' as const };
            }
        }

        tx.set(
            dedupRef,
            {
                taskName: cleanTaskName,
                jobId: jobId || null,
                status: 'IN_FLIGHT',
                retryCount,
                leaseExpiresAtMs: nowMs + TASK_DEDUP_LEASE_MS,
                updatedAt: new Date(nowMs).toISOString(),
                updatedAtMs: nowMs,
            },
            { merge: true }
        );
        return { claimed: true };
    });
}

export async function markPdfIngestionTaskDedupCompleted(
    taskName: string | undefined,
    injectedDb?: any
): Promise<void> {
    const cleanTaskName = String(taskName || '').trim();
    if (!cleanTaskName) return;
    const db = resolveDb(injectedDb ?? customDedupDb);
    const dedupRef = db
        .collection(PDF_INGESTION_TASK_DEDUP_COLLECTION)
        .doc(buildTaskDedupDocId(cleanTaskName));
    const nowMs = Date.now();
    await dedupRef
        .set(
            {
                status: 'COMPLETED',
                leaseExpiresAtMs: 0,
                completedAt: new Date(nowMs).toISOString(),
                updatedAt: new Date(nowMs).toISOString(),
                updatedAtMs: nowMs,
            },
            { merge: true }
        )
        .catch(() => {});
}

export async function releasePdfIngestionTaskDedupOnFailure(
    taskName: string | undefined,
    injectedDb?: any
): Promise<void> {
    const cleanTaskName = String(taskName || '').trim();
    if (!cleanTaskName) return;
    const db = resolveDb(injectedDb ?? customDedupDb);
    const dedupRef = db
        .collection(PDF_INGESTION_TASK_DEDUP_COLLECTION)
        .doc(buildTaskDedupDocId(cleanTaskName));
    const nowMs = Date.now();
    await dedupRef
        .set(
            {
                status: 'FAILED_RETRYABLE',
                leaseExpiresAtMs: 0,
                updatedAt: new Date(nowMs).toISOString(),
                updatedAtMs: nowMs,
            },
            { merge: true }
        )
        .catch(() => {});
}

export async function verifyPdfIngestionWorkerOidc(
    req: Request,
    res: Response,
    next: NextFunction
): Promise<Response | void> {
    const cfg = resolvePdfCloudTasksConfig();

    if (process.env.TASKS_EMULATOR === 'true' && cfg.nodeEnv !== 'production') {
        const providedWorkerHeader =
            typeof req.headers['x-minreport-local-worker'] === 'string'
                ? req.headers['x-minreport-local-worker'].trim()
                : '';
        const expectedWorkerSecret = (
            process.env.LOCAL_WORKER_SECRET ||
            env.X402_HMAC_SECRET ||
            'minreport-local-worker-emulator'
        ).trim();

        if (providedWorkerHeader && constantTimeEqualStrings(providedWorkerHeader, expectedWorkerSecret)) {
            return next();
        }
        return res.status(401).json({ error: 'Header X-Minreport-Local-Worker inválido o ausente.' });
    }

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Token OIDC de Cloud Tasks requerido.' });
    }

    if (!cfg.workerServiceUrl || !cfg.workerSaEmail) {
        return res.status(403).json({
            error: 'Configuración OIDC de worker (WORKER_SERVICE_URL / WORKER_SA_EMAIL) ausente.',
            code: 'WORKER_OIDC_MISCONFIGURED',
        });
    }

    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
        return res.status(401).json({ error: 'Token OIDC vacío.' });
    }

    try {
        let payload: { email?: string; email_verified?: boolean } | null = null;
        if (customOidcVerifier) {
            payload = await customOidcVerifier(idToken, cfg.workerServiceUrl);
        } else {
            const ticket = await oauthClient.verifyIdToken({
                idToken,
                audience: cfg.workerServiceUrl,
            });
            const ticketPayload = ticket.getPayload();
            payload = ticketPayload
                ? {
                      email: ticketPayload.email,
                      email_verified: ticketPayload.email_verified,
                  }
                : null;
        }

        if (!payload) {
            return res.status(401).json({ error: 'Token OIDC inválido.' });
        }
        if (payload.email_verified !== true) {
            return res.status(403).json({
                error: 'Service Account OIDC sin correo verificado.',
                code: 'WORKER_OIDC_SA_FORBIDDEN',
            });
        }
        if (String(payload.email || '').trim().toLowerCase() !== cfg.workerSaEmail.toLowerCase()) {
            return res.status(403).json({
                error: 'Service Account OIDC no autorizada.',
                code: 'WORKER_OIDC_SA_FORBIDDEN',
            });
        }

        const taskNameHeader = req.headers['x-cloudtasks-taskname'];
        const taskName = typeof taskNameHeader === 'string' ? taskNameHeader.trim() : '';
        if (taskName) {
            const retryHeader = req.headers['x-cloudtasks-taskretrycount'];
            const retryCount =
                typeof retryHeader === 'string' && /^\d+$/.test(retryHeader.trim())
                    ? Number(retryHeader.trim())
                    : 0;
            const jobId = typeof req.body?.jobId === 'string' ? req.body.jobId.trim() : undefined;
            const dedup = await claimPdfIngestionTaskDedup(taskName, retryCount, jobId);
            if (!dedup.claimed) {
                return res.status(200).json({
                    success: true,
                    duplicate: true,
                    reason: dedup.reason,
                    taskName,
                });
            }
        }

        return next();
    } catch (err) {
        console.error('[PDF-INGESTION-OIDC] Fallo verificación OIDC:', err);
        return res.status(401).json({ error: 'Token OIDC inválido.' });
    }
}
