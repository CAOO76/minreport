import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { PDFDocument } from 'pdf-lib';
import { buildPillarExtractionCacheDocId } from '../mining/MiningLegalDocumentExtractorService';
import {
    enqueuePillarPdfExtraction,
    getPdfIngestionJob,
    retryFailedWindows,
    spillResultIfOversized,
} from '../mining/pdf-ingestion/PdfIngestionJobService';
import { sanitizeMiningExtractionRawPayload } from '../mining/pillars/schemas';
import {
    clampConfidenceValue,
    clampPageNumber,
    computePdfWindowRanges,
    MAX_INLINE_WINDOW_BYTES,
    mergeRawObjectsConservatively,
    remapExtractionWindowPages,
    resolveWindowMediaTransport,
    SEGMENTED_WINDOWING_VERSION,
    splitPdfBufferRecursively,
} from '../mining/pillars/shared';
import type { ExtractedPdfPageText } from '../media/PdfPageExtractor';

/**
 * Firestore in-memory minimal fake (soporta doc/collection/subcolecciones y set merge).
 */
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

    const makeColRef = (colPath: string): any => ({
        doc(id: string) {
            return makeDocRef(`${colPath}/${id}`);
        },
        listPaths() {
            const prefix = `${colPath}/`;
            return Array.from(store.keys()).filter(
                (k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/')
            );
        },
    });

    return {
        store,
        collection(name: string) {
            return makeColRef(name);
        },
    };
}

async function runTests() {
    console.log('=== TEST OLA 2: DIGESTIÓN PDF SIN LÍMITE DURO ===');

    // 1. Clamp page & confidence (sin max(2000) ni default inventado 0.85)
    assert.strictEqual(clampPageNumber(2500), 2500, 'clampPageNumber NO debe truncar en 2000');
    assert.strictEqual(clampPageNumber(0), 1, 'clampPageNumber mínimo es 1');
    assert.strictEqual(clampConfidenceValue(undefined), null, 'confidence undefined -> null');
    assert.strictEqual(clampConfidenceValue(null), null, 'confidence null -> null');
    assert.strictEqual(clampConfidenceValue(''), null, 'confidence "" -> null');
    assert.strictEqual(clampConfidenceValue('n/a'), null, 'confidence inválido -> null');
    assert.strictEqual(clampConfidenceValue(0.73), 0.73, 'confidence válido preservado');
    assert.strictEqual(clampConfidenceValue(1.5), 1, 'confidence > 1 clampa a 1');
    console.log('[OK] 1. clampPageNumber y clampConfidenceValue verificados');

    // 2. Cache key diferencia harvestVisuals, slotHint, documentCategory y windowingVersion
    const baseKeyParams = {
        casSha256: 'abc123def456',
        agentId: 'P4_INSTRUMENT',
        agentVersion: 'v3',
        documentCategory: 'RES_SERNAGEOMIN_PM',
        slotHint: 'RES_PRINCIPAL',
        harvestVisuals: true,
        windowingVersion: SEGMENTED_WINDOWING_VERSION,
    };
    const keyBase = buildPillarExtractionCacheDocId(baseKeyParams);
    const keyNoVis = buildPillarExtractionCacheDocId({ ...baseKeyParams, harvestVisuals: false });
    const keyOtherSlot = buildPillarExtractionCacheDocId({ ...baseKeyParams, slotHint: 'CERTIFICADO_PAGO' });
    const keyOtherCat = buildPillarExtractionCacheDocId({ ...baseKeyParams, documentCategory: 'RES_SERNAGEOMIN_DM' });
    const keyOtherWinVer = buildPillarExtractionCacheDocId({ ...baseKeyParams, windowingVersion: 'w10o1_v1' });
    const keyClarif = buildPillarExtractionCacheDocId({ ...baseKeyParams, documentCategory: 'ACLARACION_DOCUMENTAL' });

    assert.notStrictEqual(keyBase, keyNoVis, 'caché debe diferenciar harvestVisuals');
    assert.notStrictEqual(keyBase, keyOtherSlot, 'caché debe diferenciar slotHint');
    assert.notStrictEqual(keyBase, keyOtherCat, 'caché debe diferenciar documentCategory');
    assert.notStrictEqual(keyBase, keyOtherWinVer, 'caché debe diferenciar windowingVersion');
    assert.notStrictEqual(keyBase, keyClarif, 'caché debe diferenciar ACLARACION_DOCUMENTAL');
    console.log('[OK] 2. buildPillarExtractionCacheDocId verificado');

    // 3. Ventanas con solape (windowSize=12, overlap=2 -> stride=10) sobre 520 páginas
    const ranges520 = computePdfWindowRanges(520, 12, 2);
    assert.ok(ranges520.length >= 51, `se esperaban >= 51 ventanas para 520 págs, obtenido ${ranges520.length}`);
    assert.strictEqual(ranges520[0].startPage, 1);
    assert.strictEqual(ranges520[0].endPage, 12);
    assert.strictEqual(ranges520[1].startPage, 11, 'overlap=2 -> ventana 2 inicia en pág 11');
    assert.strictEqual(ranges520[1].endPage, 22);
    assert.strictEqual(ranges520[ranges520.length - 1].endPage, 520, 'última ventana debe llegar a pág 520');
    console.log(`[OK] 3. computePdfWindowRanges(520, 12, 2) -> ${ranges520.length} ventanas`);

    // 4. PDF sintético real (pdf-lib) de 520 páginas procesado 100% con PdfIngestionJobService
    const bigPdf = await PDFDocument.create();
    for (let i = 0; i < 520; i++) {
        bigPdf.addPage([200, 200]);
    }
    const bigPdfBuffer = Buffer.from(await bigPdf.save({ useObjectStreams: true }));
    const syntheticPages: ExtractedPdfPageText[] = Array.from({ length: 520 }, (_, i) => ({
        pageIndex: i,
        pageNumber: i + 1,
        text: `Página ${i + 1} del expediente minero legal de prueba con contenido suficiente para extracción nativa.`,
        charCount: 100,
        effectiveBodyChars: 300,
        isVisualFirst: false,
        isScannedCandidate: false,
    }));

    const fakeDb1 = createFakeFirestore();
    const seenWindowsFull: number[] = [];
    const enq1 = await enqueuePillarPdfExtraction({
        tenantId: 'tenant-test-ola2',
        projectId: 'proj-520',
        casSha256: 'deadbeef000011112222333344445555',
        originalFilename: 'expediente_520_paginas.pdf',
        originalBytes: bigPdfBuffer.length,
        optimizedBytes: bigPdfBuffer.length,
        savingsPct: 0,
        windowSize: 12,
        overlap: 2,
        maxConcurrentWindows: 4,
        pdfBuffer: bigPdfBuffer,
        pagesOverride: syntheticPages,
        db: fakeDb1,
        runSync: true,
        windowRunner: async ({ windowState }) => {
            seenWindowsFull.push(windowState.windowIndex);
            if (windowState.windowIndex === 1) {
                return {
                    summaryTitle: 'Resolución Base 2020',
                    resolutionDate: '2020-01-15',
                    expiryDate: '2023-01-15',
                    authorizedMonthlyTpm: 900,
                    hasCommercialFacultyEnami: true,
                    amendments: [{ resolutionNumber: 'RES-1', summary: 'Resolución inicial', sourcePage: 2 }],
                };
            }
            if (windowState.windowIndex === windowState.totalWindows) {
                return {
                    summaryTitle: 'Prórroga Final 2024',
                    resolutionDate: '2024-06-01',
                    expiryDate: '2029-06-01',
                    authorizedMonthlyTpm: 1500,
                    hasCommercialFacultyEnami: false,
                    amendments: [
                        {
                            resolutionNumber: 'RES-PRORROGA-2024',
                            resolutionDate: '2024-06-01',
                            summary: 'Prórroga hasta 2029',
                            newExpiryDate: '2029-06-01',
                            newMonthlyTpm: 1500,
                            sourcePage: 3, // local 3 dentro de ventana final
                        },
                    ],
                    extensions: [
                        {
                            label: 'Prórroga Art. 14',
                            extendedUntilDate: '2029-06-01',
                            sourcePage: 4, // local 4 dentro de ventana final
                        },
                    ],
                    plantQuotas: [
                        { plantName: 'Planta Taltal', monthlyTms: 1500, sourcePage: 5 },
                    ],
                    dynamicSections: [
                        {
                            sectionId: 'sec_prorroga',
                            heading: 'Vigencia Extendida',
                            kind: 'TERMINATION',
                            isPrivateEconomic: false,
                            evidenceRef: { sourcePage: 6, verbatimExcerpt: 'Se prorroga hasta 2029' },
                            items: [],
                        },
                    ],
                };
            }
            return {
                criticalFacts: [
                    {
                        section: 'GENERAL',
                        label: `Hecho ventana ${windowState.windowIndex}`,
                        value: `Dato pág ${windowState.startPage}`,
                        sourcePage: 1,
                        verbatimExcerpt: 'Cita',
                    },
                ],
            };
        },
    });

    assert.strictEqual(enq1.status, 'COMPLETED', 'job 520 págs debe quedar COMPLETED');
    const job1 = await getPdfIngestionJob(enq1.jobId, { tenantId: 'tenant-test-ola2', db: fakeDb1 });
    assert.ok(job1, 'job1 debe existir');
    assert.strictEqual(job1.pagesTotal, 520);
    assert.strictEqual(job1.pagesDigested, 520);
    assert.strictEqual(job1.pagesFailed, 0);
    assert.strictEqual(job1.failedWindowRanges.length, 0);
    assert.strictEqual(seenWindowsFull.length, ranges520.length);

    // Verificar que la prórroga de la última ventana gana sobre ventana 1 + NO sticky-true + sourcePage absoluto
    const merged1 = job1.result!;
    const lastWinRange = ranges520[ranges520.length - 1];
    assert.strictEqual(merged1.expiryDate, '2029-06-01', 'prórroga en ventana final debe ganar expiryDate');
    assert.strictEqual(merged1.authorizedMonthlyTpm, 1500, 'prórroga final debe ganar authorizedMonthlyTpm');
    assert.strictEqual(merged1.hasCommercialFacultyEnami, false, 'NO debe haber sticky-true ciego');
    assert.ok(Array.isArray(merged1.supersedes) && merged1.supersedes.length >= 2, 'debe preservar historial en supersedes[]');
    const prorrogaAmend = merged1.amendments.find((a: any) => a.resolutionNumber === 'RES-PRORROGA-2024');
    assert.strictEqual(prorrogaAmend.sourcePage, lastWinRange.startPage + 2, 'amendment sourcePage absoluto exacto');
    assert.strictEqual(merged1.extensions[0].sourcePage, lastWinRange.startPage + 3, 'extension sourcePage absoluto exacto');
    assert.strictEqual(merged1.plantQuotas[0].sourcePage, lastWinRange.startPage + 4, 'plantQuotas sourcePage absoluto exacto');
    assert.strictEqual(
        merged1.dynamicSections[0].evidenceRef.sourcePage,
        lastWinRange.startPage + 5,
        'dynamicSections[].evidenceRef.sourcePage absoluto exacto'
    );
    console.log('[OK] 4. PDF sintético 520 págs COMPLETED + prórroga final gana + sourcePage absoluto exacto');

    // 5. Falla selectiva de una ventana -> PARTIAL_WITH_ERRORS -> retryFailedWindows solo reintenta fallida
    const fakeDb2 = createFakeFirestore();
    const pages40 = syntheticPages.slice(0, 40);
    const pdf40 = await PDFDocument.create();
    for (let i = 0; i < 40; i++) pdf40.addPage([120, 120]);
    const pdf40Buf = Buffer.from(await pdf40.save({ useObjectStreams: true }));

    const firstRunCalls = new Set<number>();
    const enq2 = await enqueuePillarPdfExtraction({
        tenantId: 'tenant-retry',
        casSha256: '11223344556677889900aabbccddeeff',
        originalBytes: pdf40Buf.length,
        optimizedBytes: pdf40Buf.length,
        savingsPct: 0,
        windowSize: 12,
        overlap: 2,
        maxConcurrentWindows: 2,
        pdfBuffer: pdf40Buf,
        pagesOverride: pages40,
        db: fakeDb2,
        runSync: true,
        windowRunner: async ({ windowState }) => {
            firstRunCalls.add(windowState.windowIndex);
            if (windowState.windowIndex === 3) {
                throw new Error('SIMULATED_503_WINDOW_3');
            }
            return {
                criticalFacts: [
                    {
                        section: 'SEC',
                        label: `F${windowState.windowIndex}`,
                        value: `V${windowState.windowIndex}`,
                        sourcePage: 1,
                    },
                ],
            };
        },
    });

    assert.strictEqual(enq2.status, 'PARTIAL_WITH_ERRORS', 'debe quedar PARTIAL_WITH_ERRORS si falla una ventana');
    const partialJob = await getPdfIngestionJob(enq2.jobId, { tenantId: 'tenant-retry', db: fakeDb2 });
    assert.ok(partialJob);
    assert.ok(partialJob.pagesFailed > 0, 'pagesFailed debe ser > 0');
    assert.ok(partialJob.pagesDigested < partialJob.pagesTotal, 'pagesDigested debe ser < pagesTotal');
    assert.strictEqual(partialJob.failedWindowRanges.length, 1);
    assert.strictEqual(partialJob.failedWindowRanges[0].windowIndex, 3);

    const retryCalls: number[] = [];
    const retryRes = await retryFailedWindows(enq2.jobId, {
        tenantId: 'tenant-retry',
        db: fakeDb2,
        pdfBuffer: pdf40Buf,
        pagesOverride: pages40,
        runSync: true,
        windowRunner: async ({ windowState }) => {
            retryCalls.push(windowState.windowIndex);
            return {
                criticalFacts: [
                    {
                        section: 'SEC',
                        label: 'F3_RETRIED',
                        value: 'V3_OK',
                        sourcePage: 2,
                    },
                ],
            };
        },
    });

    assert.deepStrictEqual(retryCalls, [3], 'retryFailedWindows SOLO debe reprocesar la ventana 3 fallida');
    assert.strictEqual(retryRes.retriedWindowsCount, 1);
    assert.strictEqual(retryRes.status, 'COMPLETED');
    assert.strictEqual(retryRes.job!.pagesDigested, 40);
    assert.strictEqual(retryRes.job!.pagesFailed, 0);
    assert.strictEqual(retryRes.job!.failedWindowRanges.length, 0);
    console.log('[OK] 5. Retry selectivo sin reprocesar ventanas COMPLETED verificado');

    // 6. Remapeo recursivo profundo + precedencia cronológica inversa
    const deepInput = {
        structuredProposal: {
            instrument: { resolutionNumber: 'R-9', sourcePage: 2 },
            thirdPartyContract: { notarizationDate: '2024-01-01', sourcePage: 3 },
            enamiPadron: { padronNumber: 'P-1', plantQuotas: [{ plantName: 'PA', sourcePage: 4 }] },
            concessionsCovered: [{ concessionName: 'Mina A', sourcePage: 5 }],
        },
        keyClauses: [{ title: 'Cl 1', sourcePage: 6 }],
        financialTerms: [{ label: 'TC', sourcePage: 7 }],
        tables: [{ title: 'T1', sourcePage: 8 }],
        deliverables: [{ label: 'D1', sourcePage: 9 }],
        obligations: [{ summary: 'O1', sourcePage: 10 }],
        penalties: [{ trigger: 'P1', sourcePage: 11 }],
        dynamicSections: [{ sectionId: 's1', evidenceRef: { sourcePage: 12 }, items: [{ sourcePage: 2 }] }],
    };
    const remappedDeep = remapExtractionWindowPages(deepInput, 101, 112);
    assert.strictEqual(remappedDeep.structuredProposal.instrument.sourcePage, 102);
    assert.strictEqual(remappedDeep.structuredProposal.thirdPartyContract.sourcePage, 103);
    assert.strictEqual(remappedDeep.structuredProposal.enamiPadron.plantQuotas[0].sourcePage, 104);
    assert.strictEqual(remappedDeep.structuredProposal.concessionsCovered[0].sourcePage, 105);
    assert.strictEqual(remappedDeep.keyClauses[0].sourcePage, 106);
    assert.strictEqual(remappedDeep.financialTerms[0].sourcePage, 107);
    assert.strictEqual(remappedDeep.tables[0].sourcePage, 108);
    assert.strictEqual(remappedDeep.deliverables[0].sourcePage, 109);
    assert.strictEqual(remappedDeep.obligations[0].sourcePage, 110);
    assert.strictEqual(remappedDeep.penalties[0].sourcePage, 111);
    assert.strictEqual(remappedDeep.dynamicSections[0].evidenceRef.sourcePage, 112);
    assert.strictEqual(remappedDeep.dynamicSections[0].items[0].sourcePage, 102);

    const chronological = mergeRawObjectsConservatively([
        { resolutionDate: '2025-02-01', expiryDate: '2030-02-01', authorizedMonthlyTpm: 2000 },
        { resolutionDate: '2018-03-01', expiryDate: '2021-03-01', authorizedMonthlyTpm: 500 },
    ]);
    assert.strictEqual(chronological.expiryDate, '2030-02-01', 'fecha más reciente gana aunque venga antes');
    assert.strictEqual(chronological.authorizedMonthlyTpm, 2000);
    console.log('[OK] 6. Remapeo recursivo profundo y precedencia cronológica verificados');

    // 7. Transporte soberano gs:// vs inlineData + subdivisión recursiva > maxBytes (15 MB)
    const vertexTransport = resolveWindowMediaTransport({
        useVertexAi: true,
        gcsUri: 'gs://minreport-8f2a8.firebasestorage.app/cas_blobs/tenants/t1/doc.pdf',
        windowPdfBuffer: pdf40Buf,
    });
    assert.strictEqual(vertexTransport.transport, 'VERTEX_GCS_FILE_URI');
    assert.ok(vertexTransport.fileParts && vertexTransport.fileParts.length === 1);
    assert.strictEqual(vertexTransport.media, undefined, 'Vertex GCS URI no debe enviar inlineData base64');

    const localTransport = resolveWindowMediaTransport({
        useVertexAi: false,
        gcsUri: 'gs://minreport-8f2a8.firebasestorage.app/cas_blobs/tenants/t1/doc.pdf',
        windowPdfBuffer: pdf40Buf,
    });
    assert.strictEqual(localTransport.transport, 'INLINE_WINDOW_PDF');
    assert.strictEqual(localTransport.fileParts, undefined);
    assert.ok(localTransport.media && localTransport.media.length === 1);

    const doc8 = await PDFDocument.create();
    for (let i = 0; i < 8; i++) doc8.addPage([300, 300]);
    const bigWindowBuf = Buffer.alloc(1024); // solo para forzar recursión con umbral pequeño
    const splitChunks = await splitPdfBufferRecursively(
        doc8,
        [0, 1, 2, 3, 4, 5, 6, 7],
        [1, 2, 3, 4, 5, 6, 7, 8],
        10, // umbral mínimo para forzar subdivisión hasta 1 pág por chunk
        bigWindowBuf
    );
    assert.strictEqual(splitChunks.length, 8, 'subdivisión recursiva debe llegar hasta 1 pág por chunk si supera umbral');
    assert.strictEqual(splitChunks[0].startPage, 1);
    assert.strictEqual(splitChunks[7].endPage, 8);
    assert.strictEqual(MAX_INLINE_WINDOW_BYTES, 15 * 1024 * 1024);
    console.log('[OK] 7. Transporte soberano gs:// vs inlineData y subdivisión recursiva verificados');

    // 8. Truncated collections registradas sin break silencioso + sourcePage > 2000 permitido
    const manyConcessions = Array.from({ length: 65 }, (_, i) => ({
        concessionName: `Concesión ${i + 1}`,
        sourcePage: 2100 + i,
    }));
    const sanitized = sanitizeMiningExtractionRawPayload(
        { structuredProposal: { cdv: { concessions: manyConcessions } } },
        'LEGAL_REGULATORY_KYC'
    );
    assert.strictEqual(sanitized.structuredProposal.cdv.concessions.length, 60);
    assert.strictEqual(sanitized.structuredProposal.cdv.concessions[0].sourcePage, 2100);
    assert.ok(
        Array.isArray(sanitized.truncatedCollections) &&
            sanitized.truncatedCollections.includes('cdv.concessions'),
        'debe registrar cdv.concessions en truncatedCollections'
    );
    console.log('[OK] 8. truncatedCollections[] sin break silencioso y sourcePage > 2000 verificados');

    // 9. Spill a subcolecciones paginadas cuando resultado supera umbral (~900 KB)
    const spillDb = createFakeFirestore();
    const jobRefSpill = spillDb.collection('pdf_ingestion_jobs').doc('spill_job_1');
    const hugeResult = {
        summaryTitle: 'Doc Gigante',
        criticalFacts: Array.from({ length: 50 }, (_, i) => ({
            label: `Fact ${i}`,
            value: 'X'.repeat(500),
            sourcePage: i + 1,
        })),
        keyClauses: Array.from({ length: 20 }, (_, i) => ({
            title: `Clause ${i}`,
            summary: 'Y'.repeat(500),
            sourcePage: i + 1,
        })),
    };
    const spilled = await spillResultIfOversized(jobRefSpill, hugeResult, 10_000);
    assert.ok(spilled.spillPointer, 'debe volcar a subcolecciones cuando supera umbral');
    assert.strictEqual(spilled.spillPointer!.factsCount, 50);
    assert.strictEqual(spilled.spillPointer!.clausesCount, 20);
    assert.strictEqual(spilled.compactResult.criticalFacts.length, 0);
    assert.strictEqual(spilled.compactResult.keyClauses.length, 0);
    console.log('[OK] 9. spillResultIfOversized verificado');

    // 10. Verificación OPERMAQ SegmentedDocumentProcessorService.ts
    const opermaqSrc = fs.readFileSync(
        path.resolve(__dirname, '../../modules/opermaq/services/SegmentedDocumentProcessorService.ts'),
        'utf8'
    );
    assert.ok(
        opermaqSrc.includes("const jobStatus = remainingDeferredPages > 0 ? 'PARTIAL_WITH_ERRORS' : 'COMPLETED';"),
        'OPERMAQ no debe marcar ingestion_jobs.status=COMPLETED con páginas diferidas'
    );
    assert.ok(
        opermaqSrc.includes('const remainingDeferredPages = deferredWindows.reduce'),
        'ingestClientPdfToQuarantine debe calcular remainingDeferredPages'
    );
    console.log('[OK] 10. SegmentedDocumentProcessorService estados diferidos verificados');

    console.log('=== TODOS LOS TESTS OLA 2 DIGESTIÓN PASARON (10/10) ===');
}

runTests().catch((err) => {
    console.error('[FAIL] faenas-ola2-digestion.test.ts:', err);
    process.exit(1);
});
