import assert from 'assert';
import { assertProductionRuntimeEnv, env } from '../../config/env';
import { handlePdfIngestionWorkerRequest } from '../../api/b2b-projects/pdf-jobs.routes';
import {
    buildDeterministicJobId,
    buildPdfIngestionIdempotencyKey,
    buildTaskDedupDocId,
    buildZeroPiiCloudTasksPayload,
    CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS,
    dispatchCloudTasksOrLocal,
    enqueuePillarPdfExtraction,
    markPdfIngestionTaskDedupCompleted,
    PDF_INGESTION_JOBS_COLLECTION,
    PDF_INGESTION_TASK_DEDUP_COLLECTION,
    recoverOrphanedPdfIngestionJobs,
    setPdfDedupDbForTesting,
    setPdfOidcVerifierForTesting,
    setPdfTasksClientForTesting,
    startPdfIngestionWatchdog,
    stopPdfIngestionWatchdog,
    verifyPdfIngestionWorkerOidc,
} from '../mining/pdf-ingestion/PdfIngestionJobService';
import {
    AISwarmUnavailableError,
    ResilientAIClient,
    resolveEffectiveVertexAiLocation,
    SWARM_MODELS,
} from '../resilient-ai-client';
import {
    startHuntTaskWatchdog,
    stopHuntTaskWatchdog,
    verifyCloudTasksOidc,
} from '../../modules/opermaq/services/TaskQueueService';

function createFakeFirestore() {
    const store = new Map<string, Record<string, any>>();

    const makeDocRef = (docPath: string): any => {
        const id = docPath.split('/').pop()!;
        return {
            id,
            path: docPath,
            async get() {
                const data = store.get(docPath);
                return {
                    id,
                    exists: data !== undefined,
                    data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined),
                };
            },
            async set(data: Record<string, any>, opts?: { merge?: boolean }) {
                if (opts?.merge && store.has(docPath)) {
                    store.set(docPath, {
                        ...store.get(docPath)!,
                        ...JSON.parse(JSON.stringify(data)),
                    });
                } else {
                    store.set(docPath, JSON.parse(JSON.stringify(data)));
                }
            },
            collection(subName: string) {
                return makeColRef(`${docPath}/${subName}`);
            },
        };
    };

    const makeColRef = (colPath: string): any => {
        const queryObj: any = {
            _filters: [] as Array<{ field: string; op: string; val: any }>,
            where(field: string, op: string, val: any) {
                const next = { ...queryObj, _filters: [...this._filters, { field, op, val }] };
                return next;
            },
            limit(_n: number) {
                return this;
            },
            async get() {
                const prefix = `${colPath}/`;
                const docs: any[] = [];
                for (const [k, v] of store.entries()) {
                    if (!k.startsWith(prefix) || k.slice(prefix.length).includes('/')) continue;
                    const matches = this._filters.every((f: any) => {
                        if (f.op === 'in' && Array.isArray(f.val)) {
                            return f.val.includes(v[f.field]);
                        }
                        if (f.op === '==') return v[f.field] === f.val;
                        return true;
                    });
                    if (matches) {
                        docs.push({
                            id: k.split('/').pop()!,
                            data: () => JSON.parse(JSON.stringify(v)),
                        });
                    }
                }
                return { empty: docs.length === 0, docs };
            },
        };
        return {
            ...queryObj,
            doc(id: string) {
                return makeDocRef(`${colPath}/${id}`);
            },
        };
    };

    return {
        store,
        collection(name: string) {
            return makeColRef(name);
        },
        async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
            const tx = {
                async get(ref: any) {
                    return ref.get();
                },
                set(ref: any, data: Record<string, any>, opts?: { merge?: boolean }) {
                    // Apply synchronously to avoid race in fake store
                    const prev = store.get(ref.path);
                    if (opts?.merge && prev) {
                        store.set(ref.path, { ...prev, ...JSON.parse(JSON.stringify(data)) });
                    } else {
                        store.set(ref.path, JSON.parse(JSON.stringify(data)));
                    }
                },
            };
            return fn(tx);
        },
    };
}

function createMockRes() {
    const res: any = {
        statusCode: 200,
        body: undefined,
        status(code: number) {
            this.statusCode = code;
            return this;
        },
        json(payload: any) {
            this.body = payload;
            return this;
        },
    };
    return res;
}

function snapshotEnv(keys: string[]): Record<string, string | undefined> {
    const snap: Record<string, string | undefined> = {};
    for (const k of keys) snap[k] = process.env[k];
    return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
    for (const [k, v] of Object.entries(snap)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
}

async function runTests() {
    console.log('=== TEST OLA P1: VERTEX AI (1A) + CLOUD TASKS (2A) + OIDC FAIL-CLOSED + 503 RETRY ===');

    const envKeys = [
        'NODE_ENV',
        'USE_VERTEX_AI',
        'VERTEX_AI_LOCATION',
        'CLOUD_TASKS_LOCATION',
        'PDF_INGESTION_QUEUE',
        'GCP_PROJECT_ID',
        'GCP_LOCATION',
        'WORKER_SERVICE_URL',
        'WORKER_SA_EMAIL',
        'TASKS_EMULATOR',
    ];
    const origEnv = snapshotEnv(envKeys);

    try {
        // ------------------------------------------------------------------
        // 1. Defaults de env.ts y assertProductionRuntimeEnv()
        // ------------------------------------------------------------------
        assert.strictEqual(env.VERTEX_AI_LOCATION, 'global', 'VERTEX_AI_LOCATION default debe ser global');
        assert.strictEqual(
            env.CLOUD_TASKS_LOCATION,
            'southamerica-east1',
            'CLOUD_TASKS_LOCATION default debe ser southamerica-east1'
        );
        assert.strictEqual(
            env.PDF_INGESTION_QUEUE,
            'pdf-ingestion-queue',
            'PDF_INGESTION_QUEUE default debe ser pdf-ingestion-queue'
        );
        assert.strictEqual(env.TRUST_PROXY_HOPS, '2', 'TRUST_PROXY_HOPS default debe ser 2');
        assert.strictEqual(env.GCP_LOCATION, 'southamerica-west1', 'GCP_LOCATION sigue en southamerica-west1');

        // No debe lanzar en development/test
        assert.doesNotThrow(() =>
            assertProductionRuntimeEnv({
                NODE_ENV: 'development',
                CLOUD_TASKS_LOCATION: 'southamerica-west1',
                WORKER_SERVICE_URL: 'http://localhost:8080',
            })
        );

        // Configuración válida de producción -> PASS
        assert.doesNotThrow(() =>
            assertProductionRuntimeEnv({
                NODE_ENV: 'production',
                WORKER_SERVICE_URL: 'https://minreport-api.southamerica-west1.run.app',
                WORKER_SA_EMAIL: 'tasks-worker@minreport-8f2a8.iam.gserviceaccount.com',
                USE_VERTEX_AI: 'true',
                VERTEX_AI_LOCATION: 'global',
                CLOUD_TASKS_LOCATION: 'southamerica-east1',
                PDF_INGESTION_QUEUE: 'pdf-ingestion-queue',
            })
        );

        // Rechaza CLOUD_TASKS_LOCATION = southamerica-west1
        assert.throws(
            () =>
                assertProductionRuntimeEnv({
                    NODE_ENV: 'production',
                    WORKER_SERVICE_URL: 'https://minreport-api.southamerica-west1.run.app',
                    WORKER_SA_EMAIL: 'tasks-worker@minreport-8f2a8.iam.gserviceaccount.com',
                    USE_VERTEX_AI: 'true',
                    VERTEX_AI_LOCATION: 'global',
                    CLOUD_TASKS_LOCATION: 'southamerica-west1',
                    PDF_INGESTION_QUEUE: 'pdf-ingestion-queue',
                }),
            /southamerica-west1/
        );

        // Rechaza URL sin https:// y trailing slash
        assert.throws(
            () =>
                assertProductionRuntimeEnv({
                    NODE_ENV: 'production',
                    WORKER_SERVICE_URL: 'http://minreport-api.southamerica-west1.run.app',
                    WORKER_SA_EMAIL: 'tasks-worker@minreport-8f2a8.iam.gserviceaccount.com',
                    USE_VERTEX_AI: 'true',
                    VERTEX_AI_LOCATION: 'global',
                    CLOUD_TASKS_LOCATION: 'southamerica-east1',
                    PDF_INGESTION_QUEUE: 'pdf-ingestion-queue',
                }),
            /https:\/\//
        );
        assert.throws(
            () =>
                assertProductionRuntimeEnv({
                    NODE_ENV: 'production',
                    WORKER_SERVICE_URL: 'https://minreport-api.southamerica-west1.run.app/',
                    WORKER_SA_EMAIL: 'tasks-worker@minreport-8f2a8.iam.gserviceaccount.com',
                    USE_VERTEX_AI: 'true',
                    VERTEX_AI_LOCATION: 'global',
                    CLOUD_TASKS_LOCATION: 'southamerica-east1',
                    PDF_INGESTION_QUEUE: 'pdf-ingestion-queue',
                }),
            /terminar con "\/"/
        );

        // Rechaza USE_VERTEX_AI != 'true' y falta WORKER_SA_EMAIL
        assert.throws(
            () =>
                assertProductionRuntimeEnv({
                    NODE_ENV: 'production',
                    WORKER_SERVICE_URL: 'https://minreport-api.southamerica-west1.run.app',
                    WORKER_SA_EMAIL: '',
                    USE_VERTEX_AI: 'false',
                    VERTEX_AI_LOCATION: '',
                    CLOUD_TASKS_LOCATION: 'southamerica-east1',
                    PDF_INGESTION_QUEUE: '',
                }),
            /WORKER_SA_EMAIL[\s\S]*USE_VERTEX_AI[\s\S]*VERTEX_AI_LOCATION[\s\S]*PDF_INGESTION_QUEUE/
        );
        console.log('[OK] 1. Defaults env.ts y assertProductionRuntimeEnv() verificados');

        // ------------------------------------------------------------------
        // 2. VERTEX_AI_LOCATION en ResilientAIClient (1A) + cero mutación SWARM_MODELS
        // ------------------------------------------------------------------
        delete process.env.VERTEX_AI_LOCATION;
        assert.strictEqual(resolveEffectiveVertexAiLocation(), 'global');

        process.env.VERTEX_AI_LOCATION = 'southamerica-west1';
        assert.strictEqual(resolveEffectiveVertexAiLocation(), 'southamerica-west1');

        process.env.NODE_ENV = 'production';
        process.env.USE_VERTEX_AI = 'true';
        process.env.VERTEX_AI_LOCATION = 'global';
        await ResilientAIClient.assertPaidTierCdpa({
            tenantId: 'tenant-p1',
            dataClassification: 'TENANT_PRIVATE',
        });

        process.env.VERTEX_AI_LOCATION = 'southamerica-west1';
        await ResilientAIClient.assertPaidTierCdpa({
            tenantId: 'tenant-p1',
            dataClassification: 'TENANT_PRIVATE',
        });

        process.env.VERTEX_AI_LOCATION = 'us-central1';
        await assert.rejects(
            () =>
                ResilientAIClient.assertPaidTierCdpa({
                    tenantId: 'tenant-p1',
                    dataClassification: 'TENANT_PRIVATE',
                }),
            (err: any) => err instanceof AISwarmUnavailableError && err.code === 'CDPA_REQUIRED_IN_PRODUCTION'
        );

        // SWARM_MODELS congelado + fallback local por request sin mutar SWARM_MODELS
        assert.strictEqual(Object.isFrozen(SWARM_MODELS), true, 'SWARM_MODELS debe estar congelado');
        const originalPrimary = SWARM_MODELS.PRIMARY;
        const originalSecondary = SWARM_MODELS.SECONDARY;
        const originalAnchor = SWARM_MODELS.ANCHOR_HA;

        process.env.NODE_ENV = 'test';
        process.env.VERTEX_AI_LOCATION = 'global';
        const seenModels: string[] = [];
        ResilientAIClient.setTestSDKClientForTesting({
            models: {
                async generateContent(args: any) {
                    seenModels.push(args.model);
                    if (seenModels.length === 1) {
                        throw new Error('404 NOT_FOUND: model retired, use models/gemini-3.9-flash-preview');
                    }
                    return { text: '{"ok":true}', candidates: [{}] };
                },
            },
        } as any);

        const aiRes = await ResilientAIClient.generate({
            module: 'core',
            prompt: 'ping',
            preferredTier: 'PRIMARY',
            bypassCache: true,
        });
        assert.strictEqual(aiRes.model, 'gemini-3.9-flash-preview');
        assert.strictEqual(SWARM_MODELS.PRIMARY, originalPrimary, 'SWARM_MODELS.PRIMARY NO debe mutar');
        assert.strictEqual(SWARM_MODELS.SECONDARY, originalSecondary, 'SWARM_MODELS.SECONDARY NO debe mutar');
        assert.strictEqual(SWARM_MODELS.ANCHOR_HA, originalAnchor, 'SWARM_MODELS.ANCHOR_HA NO debe mutar');
        ResilientAIClient.setTestSDKClientForTesting(null);
        console.log('[OK] 2. VERTEX_AI_LOCATION (global/CDPA) y cero mutación global SWARM_MODELS verificados');

        // ------------------------------------------------------------------
        // 3. Idempotencia determinista sin Date.now() + alreadyRunning
        // ------------------------------------------------------------------
        const keyA = buildPdfIngestionIdempotencyKey({
            tenantId: 't1',
            projectId: 'p1',
            casSha256: 'AA'.repeat(32),
            documentCategory: 'RES_SERNAGEOMIN_PM',
            slotHint: 'RES_PRINCIPAL',
        });
        const keyB = buildPdfIngestionIdempotencyKey({
            tenantId: 't1',
            projectId: 'p1',
            casSha256: 'aa'.repeat(32),
            documentCategory: 'RES_SERNAGEOMIN_PM',
            slotHint: 'RES_PRINCIPAL',
        });
        assert.strictEqual(keyA, keyB, 'idempotencyKey debe ser determinista y lowercase-normalized');

        const jobId1 = buildDeterministicJobId({
            tenantId: 't1',
            projectId: 'p1',
            casSha256: 'aa'.repeat(32),
            hintCategory: 'RES_SERNAGEOMIN_PM',
            slotHint: 'RES_PRINCIPAL',
        });
        await new Promise((r) => setTimeout(r, 15));
        const jobId2 = buildDeterministicJobId({
            tenantId: 't1',
            projectId: 'p1',
            casSha256: 'aa'.repeat(32),
            hintCategory: 'RES_SERNAGEOMIN_PM',
            slotHint: 'RES_PRINCIPAL',
        });
        assert.strictEqual(jobId1, jobId2, 'buildDeterministicJobId NO debe incluir Date.now()');

        // Verificar alreadyRunning en doble-click simulado
        const fakeDbIdemp = createFakeFirestore();
        await fakeDbIdemp.collection(PDF_INGESTION_JOBS_COLLECTION).doc(jobId1).set({
            jobId: jobId1,
            idempotencyKey: keyA,
            tenantId: 't1',
            casSha256: 'aa'.repeat(32),
            status: 'PROCESSING',
            dispatchMode: 'LOCAL_ASYNC_WORKER',
            updatedAtMs: Date.now(),
        });
        const dupEnq = await enqueuePillarPdfExtraction({
            tenantId: 't1',
            projectId: 'p1',
            casSha256: 'aa'.repeat(32),
            hintCategory: 'RES_SERNAGEOMIN_PM',
            slotHint: 'RES_PRINCIPAL',
            originalBytes: 1024,
            optimizedBytes: 512,
            savingsPct: 50,
            db: fakeDbIdemp,
        });
        assert.strictEqual(dupEnq.jobId, jobId1);
        assert.strictEqual(dupEnq.alreadyRunning, true, 'doble-click debe devolver alreadyRunning: true');
        console.log('[OK] 3. idempotencyKey determinista sin Date.now() y alreadyRunning verificados');

        // ------------------------------------------------------------------
        // 4. Cloud Tasks 2A: southamerica-east1 + Zero-PII + sin fallback prod
        // ------------------------------------------------------------------
        const zeroPii = buildZeroPiiCloudTasksPayload({
            jobId: 'pdfjob_123',
            tenantId: 'tenant-1',
            casSha256: 'AB'.repeat(32),
            windowIndex: 2,
            onlyFailedWindows: true,
        });
        assert.deepStrictEqual(Object.keys(zeroPii).sort(), [
            'casSha256',
            'jobId',
            'tenantId',
            'windowIndex',
        ]);
        assert.strictEqual(zeroPii.casSha256, 'ab'.repeat(32));
        assert.strictEqual(zeroPii.windowIndex, 2);

        process.env.NODE_ENV = 'production';
        process.env.GCP_PROJECT_ID = 'minreport-8f2a8';
        process.env.CLOUD_TASKS_LOCATION = 'southamerica-east1';
        process.env.PDF_INGESTION_QUEUE = 'pdf-ingestion-queue';
        process.env.WORKER_SERVICE_URL = 'https://minreport-api.southamerica-west1.run.app///';
        process.env.WORKER_SA_EMAIL = 'tasks-worker@minreport-8f2a8.iam.gserviceaccount.com';

        let capturedCreateTaskArg: any = null;
        setPdfTasksClientForTesting({
            queuePath: (p: string, l: string, q: string) => `projects/${p}/locations/${l}/queues/${q}`,
            createTask: async (arg: any) => {
                capturedCreateTaskArg = arg;
                return [{ name: arg.task.name }];
            },
        });

        const mode = await dispatchCloudTasksOrLocal({
            jobId: 'pdfjob_zero_pii',
            tenantId: 'tenant-1',
            casSha256: 'cd'.repeat(32),
            windowIndex: 0,
            onlyFailedWindows: true,
        });
        assert.strictEqual(mode, 'CLOUD_TASKS_OIDC');
        assert.strictEqual(
            capturedCreateTaskArg.parent,
            'projects/minreport-8f2a8/locations/southamerica-east1/queues/pdf-ingestion-queue'
        );
        assert.ok(
            String(capturedCreateTaskArg.task.name).startsWith(
                'projects/minreport-8f2a8/locations/southamerica-east1/queues/pdf-ingestion-queue/tasks/'
            )
        );
        assert.deepStrictEqual(capturedCreateTaskArg.task.dispatchDeadline, {
            seconds: CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS,
        });
        assert.strictEqual(
            capturedCreateTaskArg.task.httpRequest.oidcToken.audience,
            'https://minreport-api.southamerica-west1.run.app',
            'audience debe normalizar trailing slash'
        );
        assert.strictEqual(
            capturedCreateTaskArg.task.httpRequest.url,
            'https://minreport-api.southamerica-west1.run.app/api/b2b/internal/pdf-ingestion-worker'
        );
        const decodedBody = JSON.parse(
            Buffer.from(capturedCreateTaskArg.task.httpRequest.body, 'base64').toString('utf8')
        );
        assert.deepStrictEqual(decodedBody, {
            jobId: 'pdfjob_zero_pii',
            tenantId: 'tenant-1',
            casSha256: 'cd'.repeat(32),
            windowIndex: 0,
        });

        // ALREADY_EXISTS (código 6) -> idempotente OK
        setPdfTasksClientForTesting({
            queuePath: (p: string, l: string, q: string) => `projects/${p}/locations/${l}/queues/${q}`,
            createTask: async () => {
                const err: any = new Error('ALREADY_EXISTS');
                err.code = 6;
                throw err;
            },
        });
        const dupMode = await dispatchCloudTasksOrLocal({
            jobId: 'pdfjob_zero_pii',
            tenantId: 'tenant-1',
            casSha256: 'cd'.repeat(32),
            windowIndex: 0,
        });
        assert.strictEqual(dupMode, 'CLOUD_TASKS_OIDC');

        // Fallo real de createTask en prod -> DEBE lanzar error explícito (cero fallback setImmediate)
        setPdfTasksClientForTesting({
            queuePath: (p: string, l: string, q: string) => `projects/${p}/locations/${l}/queues/${q}`,
            createTask: async () => {
                throw new Error('UNAVAILABLE: queue unreachable');
            },
        });
        await assert.rejects(
            () =>
                dispatchCloudTasksOrLocal({
                    jobId: 'pdfjob_fail',
                    tenantId: 'tenant-1',
                    casSha256: 'ef'.repeat(32),
                    windowIndex: 0,
                }),
            /fallback local prohibido/
        );
        setPdfTasksClientForTesting(null);
        console.log('[OK] 4. Cloud Tasks southamerica-east1, payload Zero-PII y cero fallback prod verificados');

        // ------------------------------------------------------------------
        // 5. OIDC Fail-Closed + Deduplicación x-cloudtasks-taskname
        // ------------------------------------------------------------------
        const dedupDb = createFakeFirestore();
        setPdfDedupDbForTesting(dedupDb);
        delete process.env.TASKS_EMULATOR;
        process.env.WORKER_SERVICE_URL = 'https://minreport-api.southamerica-west1.run.app/';

        // 5a. Falta WORKER_SA_EMAIL -> 403 WORKER_OIDC_MISCONFIGURED
        delete process.env.WORKER_SA_EMAIL;
        const resNoSa = createMockRes();
        let nextCalled = false;
        await verifyPdfIngestionWorkerOidc(
            { headers: { authorization: 'Bearer tok' }, body: {} } as any,
            resNoSa,
            () => {
                nextCalled = true;
            }
        );
        assert.strictEqual(resNoSa.statusCode, 403);
        assert.strictEqual(resNoSa.body.code, 'WORKER_OIDC_MISCONFIGURED');
        assert.strictEqual(nextCalled, false);

        // TaskQueueService también fail-closed sin WORKER_SA_EMAIL
        const resHuntNoSa = createMockRes();
        await verifyCloudTasksOidc(
            { headers: { authorization: 'Bearer tok' }, body: {} } as any,
            resHuntNoSa,
            () => {
                nextCalled = true;
            }
        );
        assert.strictEqual(resHuntNoSa.statusCode, 403);
        assert.strictEqual(resHuntNoSa.body.code, 'WORKER_OIDC_MISCONFIGURED');

        // 5b. email_verified: false -> 403
        process.env.WORKER_SA_EMAIL = 'tasks-worker@minreport-8f2a8.iam.gserviceaccount.com';
        let capturedAudience = '';
        setPdfOidcVerifierForTesting(async (tok, aud) => {
            capturedAudience = aud;
            if (tok === 'unverified') {
                return { email: 'tasks-worker@minreport-8f2a8.iam.gserviceaccount.com', email_verified: false };
            }
            if (tok === 'valid') {
                return { email: 'tasks-worker@minreport-8f2a8.iam.gserviceaccount.com', email_verified: true };
            }
            return { email: 'evil@other.iam.gserviceaccount.com', email_verified: true };
        });

        const resUnv = createMockRes();
        await verifyPdfIngestionWorkerOidc(
            { headers: { authorization: 'Bearer unverified' }, body: {} } as any,
            resUnv,
            () => {
                nextCalled = true;
            }
        );
        assert.strictEqual(resUnv.statusCode, 403);
        assert.strictEqual(capturedAudience, 'https://minreport-api.southamerica-west1.run.app');
        assert.strictEqual(nextCalled, false);

        // 5c. Token válido con x-cloudtasks-taskname -> claim OK, duplicado mismo retry -> 200 duplicate, retry mayor -> OK, post-COMPLETED -> 200 duplicate
        const taskName = 'projects/minreport-8f2a8/locations/southamerica-east1/queues/pdf-ingestion-queue/tasks/t-1';
        let calls = 0;
        const res1 = createMockRes();
        await verifyPdfIngestionWorkerOidc(
            {
                headers: {
                    authorization: 'Bearer valid',
                    'x-cloudtasks-taskname': taskName,
                    'x-cloudtasks-taskretrycount': '0',
                },
                body: { jobId: 'pdfjob_1' },
            } as any,
            res1,
            () => {
                calls++;
            }
        );
        assert.strictEqual(calls, 1, 'primera entrega debe pasar');

        const resDup = createMockRes();
        await verifyPdfIngestionWorkerOidc(
            {
                headers: {
                    authorization: 'Bearer valid',
                    'x-cloudtasks-taskname': taskName,
                    'x-cloudtasks-taskretrycount': '0',
                },
                body: { jobId: 'pdfjob_1' },
            } as any,
            resDup,
            () => {
                calls++;
            }
        );
        assert.strictEqual(calls, 1, 'entrega duplicada mismo retryCount debe deduplicarse');
        assert.strictEqual(resDup.statusCode, 200);
        assert.strictEqual(resDup.body.duplicate, true);

        const resRetry = createMockRes();
        await verifyPdfIngestionWorkerOidc(
            {
                headers: {
                    authorization: 'Bearer valid',
                    'x-cloudtasks-taskname': taskName,
                    'x-cloudtasks-taskretrycount': '1',
                },
                body: { jobId: 'pdfjob_1' },
            } as any,
            resRetry,
            () => {
                calls++;
            }
        );
        assert.strictEqual(calls, 2, 'retry real con retryCount mayor debe permitirse');

        await markPdfIngestionTaskDedupCompleted(taskName, dedupDb);
        const dedupDoc = dedupDb.store.get(
            `${PDF_INGESTION_TASK_DEDUP_COLLECTION}/${buildTaskDedupDocId(taskName)}`
        );
        assert.strictEqual(dedupDoc?.status, 'COMPLETED');

        const resAfterDone = createMockRes();
        await verifyPdfIngestionWorkerOidc(
            {
                headers: {
                    authorization: 'Bearer valid',
                    'x-cloudtasks-taskname': taskName,
                    'x-cloudtasks-taskretrycount': '2',
                },
                body: { jobId: 'pdfjob_1' },
            } as any,
            resAfterDone,
            () => {
                calls++;
            }
        );
        assert.strictEqual(calls, 2, 'tarea ya COMPLETED nunca debe re-ejecutarse');
        assert.strictEqual(resAfterDone.body.duplicate, true);

        setPdfOidcVerifierForTesting(null);
        setPdfDedupDbForTesting(null);
        console.log('[OK] 5. OIDC fail-closed y deduplicación x-cloudtasks-taskname verificados');

        // ------------------------------------------------------------------
        // 6. pdf-jobs.routes devuelve HTTP 503 en job.status === 'FAILED'
        // ------------------------------------------------------------------
        const routeDb = createFakeFirestore();
        const routeTaskName = 'projects/p/locations/southamerica-east1/queues/q/tasks/fail-1';
        let receivedOpts: any = null;
        const resFail503 = createMockRes();
        await handlePdfIngestionWorkerRequest(
            {
                headers: {
                    'x-cloudtasks-taskname': routeTaskName,
                    'x-cloudtasks-taskretrycount': '2',
                },
                body: {
                    jobId: 'pdfjob_fail_503',
                    tenantId: 'tenant-1',
                    casSha256: '12'.repeat(32),
                    windowIndex: 3,
                },
            } as any,
            resFail503,
            {
                db: routeDb,
                executeTask: async (payload, opts) => {
                    receivedOpts = { payload, opts };
                    return {
                        jobId: payload.jobId,
                        status: 'FAILED',
                        pagesTotal: 10,
                        pagesDigested: 0,
                        pagesFailed: 10,
                        failedWindowRanges: [{ windowIndex: 1, startPage: 1, endPage: 10 }],
                        truncatedCollections: [],
                        error: 'SIMULATED_VERTEX_503',
                    } as any;
                },
            }
        );
        assert.strictEqual(resFail503.statusCode, 503, 'job.status === FAILED debe devolver HTTP 503');
        assert.strictEqual(resFail503.body.retryable, true);
        assert.strictEqual(receivedOpts.opts.taskName, routeTaskName);
        assert.strictEqual(receivedOpts.opts.retryCount, 2);
        assert.strictEqual(receivedOpts.payload.windowIndex, 3);
        const failDedup = routeDb.store.get(
            `${PDF_INGESTION_TASK_DEDUP_COLLECTION}/${buildTaskDedupDocId(routeTaskName)}`
        );
        assert.strictEqual(failDedup?.status, 'FAILED_RETRYABLE');
        console.log('[OK] 6. pdf-jobs.routes HTTP 503 en FAILED y retryCount/taskName verificados');

        // ------------------------------------------------------------------
        // 7. recoverOrphanedPdfIngestionJobs con lease transaccional + stopWatchdog
        // ------------------------------------------------------------------
        const recDb = createFakeFirestore();
        await recDb.collection(PDF_INGESTION_JOBS_COLLECTION).doc('orphan_job_1').set({
            jobId: 'orphan_job_1',
            tenantId: 'tenant-1',
            casSha256: 'aa'.repeat(32),
            status: 'PROCESSING',
            dispatchMode: 'CLOUD_TASKS_OIDC',
            updatedAtMs: Date.now() - 600_000,
        });
        const dispatched: any[] = [];
        const firstRec = await recoverOrphanedPdfIngestionJobs({
            db: recDb,
            leaseOwner: 'pod-a',
            dispatchFn: async (p) => {
                dispatched.push(p);
                return 'CLOUD_TASKS_OIDC';
            },
        });
        const secondRec = await recoverOrphanedPdfIngestionJobs({
            db: recDb,
            leaseOwner: 'pod-b',
            dispatchFn: async (p) => {
                dispatched.push(p);
                return 'CLOUD_TASKS_OIDC';
            },
        });
        assert.strictEqual(firstRec, 1);
        assert.strictEqual(secondRec, 0, 'lease transaccional debe impedir doble recuperación');
        assert.strictEqual(dispatched.length, 1);

        startPdfIngestionWatchdog();
        stopPdfIngestionWatchdog();
        startHuntTaskWatchdog();
        stopHuntTaskWatchdog();
        console.log('[OK] 7. Lease transaccional de recovery y stop*Watchdog() verificados');

        console.log('=== TODOS LOS TESTS OLA P1 VERTEX/TASKS PASARON (7/7) ===');
    } finally {
        setPdfTasksClientForTesting(null);
        setPdfOidcVerifierForTesting(null);
        setPdfDedupDbForTesting(null);
        ResilientAIClient.setTestSDKClientForTesting(null);
        stopPdfIngestionWatchdog();
        stopHuntTaskWatchdog();
        restoreEnv(origEnv);
    }
}

runTests()
    .then(() => {
        process.exit(0);
    })
    .catch((err) => {
        console.error('[FAIL] faenas-p1-vertex-tasks.test.ts:', err);
        process.exit(1);
    });
