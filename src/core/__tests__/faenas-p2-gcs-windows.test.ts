import assert from 'assert';
import { PDFDocument } from 'pdf-lib';
import { handleExtractProjectDocumentRequest } from '../../api/b2b-projects/documents-hitl.routes';
import type { ExtractedPdfPageText } from '../media/PdfPageExtractor';
import {
    enqueuePillarPdfExtraction,
    getPdfIngestionJob,
    PDF_INGESTION_JOBS_COLLECTION,
    recoverOrphanedPdfIngestionJobs,
    retryFailedWindows,
} from '../mining/pdf-ingestion/PdfIngestionJobService';
import {
    buildEphemeralWindowObjectPath,
    computePdfWindowRanges,
    EPHEMERAL_PDF_WINDOWS_GCS_PREFIX,
    type EphemeralWindowGcsStore,
} from '../mining/pillars/pdf-windowing';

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
                return { ...queryObj, _filters: [...this._filters, { field, op, val }] };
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

function createMockEphemeralGcsStore(bucketName: string): EphemeralWindowGcsStore & {
    objects: Map<string, Buffer>;
    uploadedPaths: string[];
    deletedPaths: string[];
} {
    const objects = new Map<string, Buffer>();
    const uploadedPaths: string[] = [];
    const deletedPaths: string[] = [];
    return {
        bucketName,
        objects,
        uploadedPaths,
        deletedPaths,
        async uploadWindowPdf({ objectPath, buffer }) {
            objects.set(objectPath, buffer);
            uploadedPaths.push(objectPath);
            return `gs://${bucketName}/${objectPath}`;
        },
        async deleteWindowPdf(objectPath) {
            deletedPaths.push(objectPath);
            objects.delete(objectPath);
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

async function runTests() {
    console.log('=== TEST OLA P2: VENTANAS EFÍMERAS GCS (1x TOKENS) + 202 PURO + RECOVERY ===');

    const bucketName = 'minreport-8f2a8.firebasestorage.app';
    const masterGcsUri = `gs://${bucketName}/cas_blobs/tenants/t1/master_100p.pdf`;

    // ------------------------------------------------------------------
    // 1. PDF sintético de 100 páginas -> 10 ventanas recortadas en tmp/pdf-windows/{jobId}/w{idx}.pdf
    // ------------------------------------------------------------------
    const pdf100 = await PDFDocument.create();
    for (let i = 0; i < 100; i++) {
        pdf100.addPage([200, 200]);
    }
    const pdf100Buf = Buffer.from(await pdf100.save({ useObjectStreams: true }));
    const pages100: ExtractedPdfPageText[] = Array.from({ length: 100 }, (_, i) => ({
        pageIndex: i,
        pageNumber: i + 1,
        text: `Página sintética ${i + 1} del expediente minero sin datos personales para prueba de ventanas efímeras.`,
        charCount: 95,
        effectiveBodyChars: 280,
        isVisualFirst: false,
        isScannedCandidate: false,
    }));

    const ranges100 = computePdfWindowRanges(100, 12, 2);
    assert.strictEqual(ranges100.length, 10, '100 páginas (w=12, o=2) deben generar exactamente 10 ventanas');

    const fakeDb1 = createFakeFirestore();
    const mockGcs1 = createMockEphemeralGcsStore(bucketName);
    const seenFileUris = new Map<number, string>();
    const uploadedPageCounts = new Map<number, number>();

    const enq1 = await enqueuePillarPdfExtraction({
        tenantId: 'tenant-p2-gcs',
        projectId: 'proj-p2-100',
        casSha256: 'ab'.repeat(32),
        storagePath: 'cas_blobs/tenants/t1/master_100p.pdf',
        gcsUri: masterGcsUri,
        originalFilename: 'expediente_100p.pdf',
        originalBytes: pdf100Buf.length,
        optimizedBytes: pdf100Buf.length,
        savingsPct: 0,
        windowSize: 12,
        overlap: 2,
        maxConcurrentWindows: 3,
        pdfBuffer: pdf100Buf,
        pagesOverride: pages100,
        db: fakeDb1,
        runSync: true,
        useVertexAi: true,
        ephemeralGcsStore: mockGcs1,
        windowRunner: async ({ windowState, transport, fileParts, media }) => {
            assert.strictEqual(
                transport,
                'VERTEX_GCS_FILE_URI',
                `ventana ${windowState.windowIndex} debe usar VERTEX_GCS_FILE_URI`
            );
            assert.strictEqual(media, undefined, 'Vertex con GCS efímero NO debe enviar inlineData base64');
            assert.ok(fileParts && fileParts.length === 1, 'debe enviar exactamente 1 filePart por ventana');
            const uri = fileParts![0].fileUri;
            assert.notStrictEqual(uri, masterGcsUri, 'NUNCA debe enviar el gcsUri maestro completo');
            assert.ok(
                uri.startsWith(`gs://${bucketName}/${EPHEMERAL_PDF_WINDOWS_GCS_PREFIX}/`),
                `URI efímero inválido: ${uri}`
            );
            seenFileUris.set(windowState.windowIndex, uri);

            const objectPath = uri.slice(`gs://${bucketName}/`.length);
            const croppedBuf = mockGcs1.objects.get(objectPath);
            assert.ok(croppedBuf && croppedBuf.length > 0, `sub-PDF no encontrado en bucket mock: ${objectPath}`);
            const subDoc = await PDFDocument.load(croppedBuf!);
            uploadedPageCounts.set(windowState.windowIndex, subDoc.getPageCount());

            return {
                criticalFacts: [
                    {
                        section: 'GENERAL',
                        label: `Hecho W${windowState.windowIndex}`,
                        value: `Rango ${windowState.startPage}-${windowState.endPage}`,
                        sourcePage: 1,
                    },
                ],
            };
        },
    });

    assert.strictEqual(enq1.status, 'COMPLETED', 'job 100p debe quedar COMPLETED');
    assert.strictEqual(mockGcs1.uploadedPaths.length, 10, 'deben subirse exactamente 10 sub-PDFs efímeros');
    assert.strictEqual(
        new Set(seenFileUris.values()).size,
        10,
        'las 10 ventanas deben enviar 10 gs:// URIs distintos'
    );
    for (const r of ranges100) {
        const expectedPath = buildEphemeralWindowObjectPath(enq1.jobId, r.windowIndex);
        assert.strictEqual(
            seenFileUris.get(r.windowIndex),
            `gs://${bucketName}/${expectedPath}`,
            `ventana ${r.windowIndex} debe usar ruta exacta ${expectedPath}`
        );
        const expectedCount = r.endPage - r.startPage + 1;
        assert.strictEqual(
            uploadedPageCounts.get(r.windowIndex),
            expectedCount,
            `ventana ${r.windowIndex} debe tener ${expectedCount} páginas recortadas (no 100)`
        );
    }

    // Limpieza explícita al completar COMPLETED
    assert.strictEqual(mockGcs1.deletedPaths.length, 10, 'deben eliminarse los 10 objetos efímeros al completar');
    assert.strictEqual(mockGcs1.objects.size, 0, 'el prefijo efímero en GCS debe quedar vacío tras COMPLETED');
    const job1 = await getPdfIngestionJob(enq1.jobId, { tenantId: 'tenant-p2-gcs', db: fakeDb1 });
    assert.ok(job1);
    assert.strictEqual(job1!.pagesTotal, 100);
    assert.strictEqual(job1!.pagesDigested, 100);
    assert.strictEqual(job1!.pagesFailed, 0);
    assert.strictEqual(job1!.ephemeralWindowsDeletedCount, 10);
    assert.ok(job1!.ephemeralWindowsCleanedAt, 'debe registrar ephemeralWindowsCleanedAt');
    assert.deepStrictEqual(job1!.ephemeralWindowObjects, [], 'ephemeralWindowObjects debe quedar vacío');
    console.log('[OK] 1. 100 págs -> 10 sub-PDFs recortados distintos (1x tokens) + limpieza explícita 10/10');

    // ------------------------------------------------------------------
    // 2. Retry selectivo con GCS efímero: retiene en PARTIAL_WITH_ERRORS y limpia en COMPLETED
    // ------------------------------------------------------------------
    const fakeDb2 = createFakeFirestore();
    const mockGcs2 = createMockEphemeralGcsStore(bucketName);
    const pages30 = pages100.slice(0, 30);
    const pdf30 = await PDFDocument.create();
    for (let i = 0; i < 30; i++) pdf30.addPage([120, 120]);
    const pdf30Buf = Buffer.from(await pdf30.save({ useObjectStreams: true }));

    const enq2 = await enqueuePillarPdfExtraction({
        tenantId: 'tenant-p2-retry',
        casSha256: 'cd'.repeat(32),
        originalBytes: pdf30Buf.length,
        optimizedBytes: pdf30Buf.length,
        savingsPct: 0,
        windowSize: 12,
        overlap: 2,
        pdfBuffer: pdf30Buf,
        pagesOverride: pages30,
        db: fakeDb2,
        runSync: true,
        useVertexAi: true,
        ephemeralGcsStore: mockGcs2,
        windowRunner: async ({ windowState }) => {
            if (windowState.windowIndex === 2) {
                throw new Error('SIMULATED_VERTEX_503_W2');
            }
            return { criticalFacts: [{ section: 'S', label: `W${windowState.windowIndex}`, value: 'OK', sourcePage: 1 }] };
        },
    });
    assert.strictEqual(enq2.status, 'PARTIAL_WITH_ERRORS');
    assert.strictEqual(mockGcs2.deletedPaths.length, 0, 'en PARTIAL_WITH_ERRORS no debe borrar aún');
    const uploadedBeforeRetry = mockGcs2.uploadedPaths.length;

    const retryRes = await retryFailedWindows(enq2.jobId, {
        tenantId: 'tenant-p2-retry',
        db: fakeDb2,
        pdfBuffer: pdf30Buf,
        pagesOverride: pages30,
        runSync: true,
        useVertexAi: true,
        ephemeralGcsStore: mockGcs2,
        windowRunner: async ({ windowState }) => {
            assert.strictEqual(windowState.windowIndex, 2, 'retry solo debe ejecutar ventana 2');
            return { criticalFacts: [{ section: 'S', label: 'W2_OK', value: 'OK', sourcePage: 1 }] };
        },
    });
    assert.strictEqual(retryRes.status, 'COMPLETED');
    assert.strictEqual(
        mockGcs2.uploadedPaths.length,
        uploadedBeforeRetry + 1,
        'retry solo debe recortar/subir la ventana fallida'
    );
    assert.strictEqual(mockGcs2.objects.size, 0, 'al completar el retry deben eliminarse todos los objetos efímeros');
    console.log('[OK] 2. Retry selectivo con GCS efímero sube solo ventana fallida y limpia al completar');

    // ------------------------------------------------------------------
    // 3. Entorno local/emulador (sin Vertex / sin GCS real) -> INLINE_WINDOW_PDF
    // ------------------------------------------------------------------
    const fakeDb3 = createFakeFirestore();
    const mockGcsUnused = createMockEphemeralGcsStore(bucketName);
    const enq3 = await enqueuePillarPdfExtraction({
        tenantId: 'tenant-p2-local',
        casSha256: 'ef'.repeat(32),
        originalBytes: pdf30Buf.length,
        optimizedBytes: pdf30Buf.length,
        savingsPct: 0,
        windowSize: 12,
        overlap: 2,
        pdfBuffer: pdf30Buf,
        pagesOverride: pages30,
        db: fakeDb3,
        runSync: true,
        useVertexAi: false,
        ephemeralGcsStore: mockGcsUnused,
        windowRunner: async ({ transport, fileParts, media }) => {
            assert.strictEqual(transport, 'INLINE_WINDOW_PDF');
            assert.strictEqual(fileParts, undefined);
            assert.ok(media && media.length >= 1, 'local/emulador debe conservar inlineData por ventana');
            return { summaryTitle: 'Local OK' };
        },
    });
    assert.strictEqual(enq3.status, 'COMPLETED');
    assert.strictEqual(mockGcsUnused.uploadedPaths.length, 0, 'sin Vertex NO debe subir a GCS efímero');
    console.log('[OK] 3. Entorno local/emulador conserva inlineData sin subir a GCS');

    // ------------------------------------------------------------------
    // 4. POST /projects/:projectId/documents/extract (async) devuelve 202 SIN readCasBlob
    // ------------------------------------------------------------------
    const routeDb = createFakeFirestore();
    await routeDb.collection('project_profiles').doc('proj_async_202').set({
        projectId: 'proj_async_202',
        tenantId: 'tenant-http-202',
        projectName: 'Faena Async 202',
    });

    let readCasBlobCalls = 0;
    const mockRes = createMockRes();
    const validSha = '12'.repeat(32);

    await handleExtractProjectDocumentRequest(
        {
            params: { projectId: 'proj_async_202' },
            body: {
                casSha256: validSha,
                asyncJob: true,
                originalFilename: 'pesado.pdf',
            },
            b2bContext: {
                uid: 'u_admin',
                email: 'admin@faena.cl',
                tenantId: 'tenant-http-202',
                accountData: { taxId: '76123456-K' },
                operationalTopology: 'SINGLE_SITE_INTEGRATED',
                maxSites: 1,
                role: 'OWNER',
                assignedProjectIds: [],
                isSuperAdmin: false,
                isDevRoot: false,
                isAccountOwner: true,
                canAdminB2B: true,
            },
        } as any,
        mockRes,
        {
            db: routeDb,
            casStorage: {
                async resolveRegistryEntryBySha256(sha256: string) {
                    assert.strictEqual(sha256, validSha);
                    return {
                        sha256,
                        storagePath: `cas_blobs/tenants/tenant-http-202/${sha256}.pdf`,
                        downloadUrl: `/api/media/blob/tenant/tenant-http-202/${sha256}`,
                        originalFilename: 'pesado.pdf',
                        originalBytes: 25_000_000,
                        optimizedBytes: 18_000_000,
                        savingsPct: 28,
                        accessTier: 'CONTRACTUAL_PRIVATE',
                    } as any;
                },
                async readCasBlob() {
                    readCasBlobCalls += 1;
                    throw new Error('readCasBlob NO debe invocarse en la ruta HTTP asíncrona 202');
                },
            },
            enqueue: async (params) => {
                assert.strictEqual(params.pdfBuffer, undefined, 'no debe adjuntar pdfBuffer en ruta async');
                await routeDb.collection(PDF_INGESTION_JOBS_COLLECTION).doc('pdfjob_async_ok').set({
                    jobId: 'pdfjob_async_ok',
                    tenantId: params.tenantId,
                    projectId: params.projectId,
                    casSha256: params.casSha256,
                    status: 'PENDING',
                    pagesTotal: 0,
                    pagesDigested: 0,
                    pagesFailed: 0,
                    failedWindowRanges: [],
                    truncatedCollections: [],
                    windows: [],
                });
                return {
                    jobId: 'pdfjob_async_ok',
                    status: 'PENDING',
                    dispatchMode: 'CLOUD_TASKS_OIDC',
                };
            },
            getJob: async (jobId, opts) => getPdfIngestionJob(jobId, { ...opts, db: routeDb }),
        }
    );

    assert.strictEqual(mockRes.statusCode, 202, 'POST /documents/extract debe responder HTTP 202');
    assert.strictEqual(readCasBlobCalls, 0, 'readCasBlob NO debe invocarse antes de responder 202');
    assert.strictEqual(mockRes.body.jobId, 'pdfjob_async_ok');
    assert.strictEqual(mockRes.body.status, 'PENDING');
    console.log('[OK] 4. POST /projects/:projectId/documents/extract devuelve 202 puro sin readCasBlob');

    // ------------------------------------------------------------------
    // 5. recoverOrphanedPdfIngestionJobs continúa si uno falla al despachar
    // ------------------------------------------------------------------
    const recDb = createFakeFirestore();
    for (const id of ['orphan_fail_1', 'orphan_ok_2', 'orphan_ok_3']) {
        await recDb.collection(PDF_INGESTION_JOBS_COLLECTION).doc(id).set({
            jobId: id,
            tenantId: 'tenant-rec',
            casSha256: 'aa'.repeat(32),
            status: 'PROCESSING',
            dispatchMode: 'CLOUD_TASKS_OIDC',
            updatedAtMs: Date.now() - 600_000,
        });
    }

    const attemptedIds: string[] = [];
    const resumed = await recoverOrphanedPdfIngestionJobs({
        db: recDb,
        leaseOwner: 'pod-p2',
        dispatchFn: async (p) => {
            attemptedIds.push(p.jobId);
            if (p.jobId === 'orphan_fail_1') {
                throw new Error('SIMULATED_CREATE_TASK_OUTAGE');
            }
            return 'CLOUD_TASKS_OIDC';
        },
    });

    assert.strictEqual(attemptedIds.length, 3, 'debe intentar despachar los 3 jobs aunque el 1º falle');
    assert.strictEqual(resumed, 2, 'resumed debe contar solo los 2 despachados con éxito');
    const failedJobDoc = recDb.store.get(`${PDF_INGESTION_JOBS_COLLECTION}/orphan_fail_1`);
    assert.strictEqual(
        failedJobDoc?.recoveryLeaseUntilMs,
        0,
        'el lease del job que falló al despachar debe liberarse para el siguiente ciclo'
    );
    console.log('[OK] 5. recoverOrphanedPdfIngestionJobs tolera fallos por documento y libera lease');

    console.log('=== TODOS LOS TESTS OLA P2 GCS WINDOWS PASARON (5/5) ===');
}

runTests()
    .then(() => {
        process.exit(0);
    })
    .catch((err) => {
        console.error('[FAIL] faenas-p2-gcs-windows.test.ts:', err);
        process.exit(1);
    });
