import assert from 'assert';
import sharp from 'sharp';
import {
    clientAcceptsAvif,
    negotiateCasVariantAndFormat,
    processAvifTranscodeJob,
    resolveCasCacheHeaders,
    validateTileCoordinates,
    verifyMediaWorkerOidc,
} from '../../api/media.routes';
import {
    AVIF_TRANSCODE_MIN_BYTES,
    buildZeroPiiAvifTranscodePayload,
    CasStorageService,
    setAvifTasksClientForTests,
} from '../media/CasStorageService';
import {
    AVIF_MIN_SAVINGS_FACTOR,
    MediaDigestorServer,
    shouldAcceptAvifCandidate,
} from '../media/MediaDigestorServer';
import {
    CAD_SELECTIVE_MAX_DPI,
    CAD_SELECTIVE_MIN_DPI,
    computeSelectiveRenderDpi,
    cropBox2dFromImage,
    isCadSharpMediaClass,
} from '../media/PdfVisualHarvester';

async function buildCrispCadLinePng(width: number, height: number): Promise<Buffer> {
    const svg = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`,
        `<rect width="100%" height="100%" fill="#ffffff"/>`,
        `<rect x="40" y="40" width="${width - 80}" height="${height - 80}" fill="none" stroke="#000000" stroke-width="1"/>`,
        `<line x1="40" y1="40" x2="${width - 40}" y2="${height - 40}" stroke="#000000" stroke-width="1"/>`,
        `<line x1="${width - 40}" y1="40" x2="40" y2="${height - 40}" stroke="#000000" stroke-width="1"/>`,
        `<rect x="120" y="120" width="240" height="180" fill="none" stroke="#000000" stroke-width="1"/>`,
        `</svg>`,
    ].join('');
    return sharp(Buffer.from(svg)).png().toBuffer();
}

async function buildLowContrastPhotoPng(width: number, height: number): Promise<Buffer> {
    const channels = 3;
    const raw = Buffer.alloc(width * height * channels);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * channels;
            // Rango dinámico bajo (100..155) para probar normalise selectivo en SITE_PHOTO
            const wave = Math.floor(25 * Math.sin(x / 18) + 25 * Math.cos(y / 14));
            const base = Math.max(95, Math.min(165, 128 + wave));
            raw[idx] = base;
            raw[idx + 1] = Math.min(170, base + 6);
            raw[idx + 2] = Math.max(90, base - 4);
        }
    }
    return sharp(raw, { raw: { width, height, channels } }).png().toBuffer();
}

async function buildRichPhotoPng(width: number, height: number): Promise<Buffer> {
    const channels = 3;
    const raw = Buffer.alloc(width * height * channels);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * channels;
            raw[idx] = Math.floor(127 + 120 * Math.sin(x / 23) * Math.cos(y / 19));
            raw[idx + 1] = Math.floor(127 + 120 * Math.cos(x / 31 + y / 29));
            raw[idx + 2] = Math.floor(127 + 120 * Math.sin((x + y) / 41));
        }
    }
    return sharp(raw, { raw: { width, height, channels } }).png().toBuffer();
}

async function testCadSharpAndPhotoProfiles(): Promise<void> {
    const cadPng = await buildCrispCadLinePng(800, 600);
    const cadOut = await MediaDigestorServer.digestImage(cadPng, 'IMAGE_CAD_SHARP');
    assert.strictEqual(cadOut.profile, 'IMAGE_CAD_SHARP');
    assert.ok(
        cadOut.mimeType === 'image/webp' || cadOut.mimeType === 'image/png',
        `IMAGE_CAD_SHARP debe emitir WebP nearLossless o PNG-8 paletizado (recibido: ${cadOut.mimeType})`
    );
    assert.strictEqual(cadOut.width, 800);
    assert.strictEqual(cadOut.height, 600);

    // Verificar preservación de trazos oscuros de 1px (borde x=40, y=300 debe seguir siendo oscuro)
    const { data: cadRaw, info: cadInfo } = await sharp(cadOut.buffer)
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
    const borderPx = cadRaw[300 * cadInfo.width + 40];
    assert.ok(
        borderPx < 140,
        `Trazo vertical de 1px debe permanecer nítido y oscuro tras IMAGE_CAD_SHARP (luma=${borderPx})`
    );

    // Verificar SITE_PHOTO usa IMAGE_FIELD_EVIDENCE (lossy WebP q=78)
    const photoPng = await buildRichPhotoPng(1400, 900);
    const photoOut = await MediaDigestorServer.digestImage(photoPng, 'IMAGE_FIELD_EVIDENCE');
    assert.strictEqual(photoOut.profile, 'IMAGE_FIELD_EVIDENCE');
    assert.strictEqual(photoOut.mimeType, 'image/webp');
    assert.strictEqual(photoOut.extension, 'webp');
    assert.ok((photoOut.width || 0) <= 1280 && (photoOut.height || 0) <= 1280);

    console.log(
        `[OK] 1. IMAGE_CAD_SHARP (${cadOut.mimeType}, ${cadOut.optimizedBytes}B, trazo 1px luma=${borderPx}) y IMAGE_FIELD_EVIDENCE verificados`
    );
}

async function testImageVariantLadder(): Promise<void> {
    const bigPhoto = await buildRichPhotoPng(2800, 1800);
    const [thumb, medium, full, hdCad] = await Promise.all([
        MediaDigestorServer.digestImageVariant(bigPhoto, 'thumb'),
        MediaDigestorServer.digestImageVariant(bigPhoto, 'medium'),
        MediaDigestorServer.digestImageVariant(bigPhoto, 'full'),
        MediaDigestorServer.digestImageVariant(bigPhoto, 'hd_cad'),
    ]);

    assert.ok((thumb.width || 0) <= 320 && (thumb.height || 0) <= 320, 'thumb <= 320w');
    assert.ok((medium.width || 0) <= 1024 && (medium.height || 0) <= 1024, 'medium <= 1024w');
    assert.ok((full.width || 0) <= 1600 && (full.height || 0) <= 1600, 'full <= 1600w');
    assert.ok((hdCad.width || 0) <= 2400 && (hdCad.height || 0) <= 2400, 'hd_cad <= 2400w');
    assert.strictEqual(thumb.profile, 'IMAGE_THUMBNAIL');
    assert.strictEqual(medium.profile, 'IMAGE_FIELD_EVIDENCE');
    assert.strictEqual(full.profile, 'IMAGE_TECHNICAL_HD');
    assert.strictEqual(hdCad.profile, 'IMAGE_CAD_SHARP');
    assert.ok(thumb.width! < medium.width! && medium.width! < full.width! && full.width! < hdCad.width!);

    console.log(
        `[OK] 2. digestImageVariant ladder verificado (${thumb.width}w < ${medium.width}w < ${full.width}w < ${hdCad.width}w)`
    );
}

async function testAvifCandidateAndSavingsGate(): Promise<void> {
    assert.strictEqual(AVIF_MIN_SAVINGS_FACTOR, 0.85);
    assert.strictEqual(shouldAcceptAvifCandidate(849, 1000), true, '849 < 850 debe aceptar');
    assert.strictEqual(shouldAcceptAvifCandidate(850, 1000), false, '850 == 850 debe descartar');
    assert.strictEqual(shouldAcceptAvifCandidate(900, 1000), false, '900 > 850 debe descartar');
    assert.strictEqual(shouldAcceptAvifCandidate(0, 1000), false, '0 bytes debe descartar');

    const photo = await buildRichPhotoPng(1200, 800);
    const avifOut = await MediaDigestorServer.digestAvifAsyncCandidate(photo, 1200);
    assert.strictEqual(avifOut.mimeType, 'image/avif');
    assert.strictEqual(avifOut.extension, 'avif');
    assert.ok(avifOut.optimizedBytes > 0);
    assert.ok((avifOut.width || 0) <= 1200 && (avifOut.height || 0) <= 1200);

    const sha = 'a'.repeat(64);
    const fakeWebpBuf = Buffer.alloc(10_000, 1);

    // Caso A: AVIF ahorra > 15% (7000 < 8500) -> guardar y registrar
    let savedCalls = 0;
    let registeredCalls = 0;
    const saveResult = await processAvifTranscodeJob(
        { sha256: sha, tenantId: 't-p4', variant: 'full' },
        {
            resolveEntry: async () =>
                ({
                    sha256: sha,
                    scope: 'TENANT_PRIVATE',
                    tenantId: 't-p4',
                    mediaClass: 'SITE_PHOTO',
                    mimeType: 'image/webp',
                    extension: 'webp',
                    storagePath: `cas_blobs/tenants/t-p4/${sha}.webp`,
                    downloadUrl: `/api/media/blob/tenant/t-p4/${sha}.webp`,
                    optimizedBytes: fakeWebpBuf.length,
                }) as any,
            readBlob: async () => ({
                buffer: fakeWebpBuf,
                contentType: 'image/webp',
                cacheControl: 'private, max-age=3600',
            }),
            digestAvif: async () => ({
                buffer: Buffer.alloc(7_000, 2),
                sha256: 'b'.repeat(64),
                mimeType: 'image/avif',
                extension: 'avif',
                profile: 'IMAGE_FIELD_EVIDENCE',
                originalBytes: fakeWebpBuf.length,
                optimizedBytes: 7_000,
                savingsRatio: 0.3,
                width: 1200,
                height: 800,
            }),
            saveAvifBlob: async () => {
                savedCalls += 1;
            },
            registerVariant: async (input) => {
                registeredCalls += 1;
                assert.strictEqual(input.variant, 'full');
                assert.strictEqual(input.format, 'avif');
            },
        }
    );
    assert.strictEqual(saveResult.saved, true);
    assert.strictEqual(savedCalls, 1);
    assert.strictEqual(registeredCalls, 1);

    // Caso B: AVIF NO ahorra > 15% (9000 >= 8500) -> descartar sin guardar
    savedCalls = 0;
    registeredCalls = 0;
    const discardResult = await processAvifTranscodeJob(
        { sha256: sha, tenantId: 't-p4', variant: 'full' },
        {
            resolveEntry: async () =>
                ({
                    sha256: sha,
                    scope: 'TENANT_PRIVATE',
                    tenantId: 't-p4',
                    mediaClass: 'SITE_PHOTO',
                    mimeType: 'image/webp',
                    extension: 'webp',
                    storagePath: `cas_blobs/tenants/t-p4/${sha}.webp`,
                    optimizedBytes: fakeWebpBuf.length,
                }) as any,
            readBlob: async () => ({
                buffer: fakeWebpBuf,
                contentType: 'image/webp',
                cacheControl: 'private, max-age=3600',
            }),
            digestAvif: async () => ({
                buffer: Buffer.alloc(9_000, 2),
                sha256: 'c'.repeat(64),
                mimeType: 'image/avif',
                extension: 'avif',
                profile: 'IMAGE_FIELD_EVIDENCE',
                originalBytes: fakeWebpBuf.length,
                optimizedBytes: 9_000,
                savingsRatio: 0.1,
                width: 1200,
                height: 800,
            }),
            saveAvifBlob: async () => {
                savedCalls += 1;
            },
            registerVariant: async () => {
                registeredCalls += 1;
            },
        }
    );
    assert.strictEqual(discardResult.saved, false);
    assert.strictEqual(savedCalls, 0);
    assert.strictEqual(registeredCalls, 0);

    // Caso C: Clase CAD excluida de AVIF
    const cadSkip = await processAvifTranscodeJob(
        { sha256: sha, tenantId: 't-p4', variant: 'full' },
        {
            resolveEntry: async () =>
                ({
                    sha256: sha,
                    scope: 'TENANT_PRIVATE',
                    tenantId: 't-p4',
                    mediaClass: 'MINE_LAYOUT_PLAN',
                    mimeType: 'image/webp',
                    extension: 'webp',
                    storagePath: `cas_blobs/tenants/t-p4/${sha}.webp`,
                    optimizedBytes: 250_000,
                }) as any,
        }
    );
    assert.strictEqual(cadSkip.saved, false);
    assert.strictEqual(cadSkip.reason, 'CAD_CLASS_EXCLUDED');

    console.log('[OK] 3. digestAvifAsyncCandidate y compuerta avifBytes < webpBytes * 0.85 verificados');
}

function testVaryEtagAndAcceptNegotiation(): void {
    const sha = 'd'.repeat(64);
    const avifSha = 'e'.repeat(64);

    // Público: Vary: Accept + ETag con variante y formato
    const pub = resolveCasCacheHeaders({
        sha256: sha,
        cacheControl: 'public, max-age=31536000, immutable',
        variant: 'full',
        format: 'webp',
    });
    assert.strictEqual(pub.headers.Vary, 'Accept');
    assert.strictEqual(pub.headers.ETag, `"${sha}-full-webp"`);

    // Privado: Vary: Accept, Authorization + ETag con formato
    const priv = resolveCasCacheHeaders({
        sha256: sha,
        cacheControl: 'private, max-age=3600',
        variant: 'hd_cad',
        format: 'webp',
        ifNoneMatch: `"${sha}-hd_cad-webp"`,
    });
    assert.strictEqual(priv.headers.Vary, 'Accept, Authorization');
    assert.strictEqual(priv.headers.ETag, `"${sha}-hd_cad-webp"`);
    assert.strictEqual(priv.notModified, true);

    // Negociación Accept
    assert.strictEqual(clientAcceptsAvif('image/avif,image/webp,*/*'), true);
    assert.strictEqual(clientAcceptsAvif('image/avif;q=0,image/webp'), false);
    assert.strictEqual(clientAcceptsAvif('image/webp,*/*'), false);

    // Sin variante avif -> fallback inmediato a webp
    const withoutAvif = negotiateCasVariantAndFormat({
        entry: {
            scope: 'TENANT_PRIVATE',
            mimeType: 'image/webp',
            extension: 'webp',
            storagePath: `cas_blobs/tenants/t1/${sha}.webp`,
            variants: {
                full: {
                    webp: {
                        sha256: sha,
                        storagePath: `cas_blobs/tenants/t1/${sha}.webp`,
                        mimeType: 'image/webp',
                        extension: 'webp',
                        bytes: 180_000,
                    },
                },
            },
        },
        fallbackSha256: sha,
        fallbackExt: 'webp',
        fallbackStoragePath: `cas_blobs/tenants/t1/${sha}.webp`,
        requestedVariant: 'full',
        acceptHeader: 'image/avif,image/webp,*/*',
    });
    assert.strictEqual(withoutAvif.format, 'webp');
    assert.strictEqual(withoutAvif.servedAvif, false);

    // Con variante avif -> sirve avif cuando Accept lo permite
    const withAvif = negotiateCasVariantAndFormat({
        entry: {
            scope: 'TENANT_PRIVATE',
            mimeType: 'image/webp',
            extension: 'webp',
            storagePath: `cas_blobs/tenants/t1/${sha}.webp`,
            variants: {
                full: {
                    webp: {
                        sha256: sha,
                        storagePath: `cas_blobs/tenants/t1/${sha}.webp`,
                        mimeType: 'image/webp',
                        extension: 'webp',
                        bytes: 180_000,
                    },
                    avif: {
                        sha256: avifSha,
                        storagePath: `cas_blobs/tenants/t1/${sha}_full.avif`,
                        mimeType: 'image/avif',
                        extension: 'avif',
                        bytes: 110_000,
                    },
                },
            },
        },
        fallbackSha256: sha,
        fallbackExt: 'webp',
        fallbackStoragePath: `cas_blobs/tenants/t1/${sha}.webp`,
        requestedVariant: 'full',
        acceptHeader: 'image/avif,image/webp,*/*',
    });
    assert.strictEqual(withAvif.format, 'avif');
    assert.strictEqual(withAvif.servedAvif, true);
    assert.strictEqual(withAvif.etagSha256, avifSha);

    // Paths y URLs con variante opcional
    assert.strictEqual(
        CasStorageService.buildStoragePath('TENANT_PRIVATE', sha, 'webp', 't1'),
        `cas_blobs/tenants/t1/${sha}.webp`
    );
    assert.strictEqual(
        CasStorageService.buildStoragePath('TENANT_PRIVATE', sha, 'avif', 't1', 'full'),
        `cas_blobs/tenants/t1/${sha}_full.avif`
    );
    assert.strictEqual(
        CasStorageService.buildGatewayUrl('TENANT_PRIVATE', sha, 'webp', 't1', 'hd_cad'),
        `/api/media/blob/tenant/t1/${sha}_hd_cad.webp`
    );

    console.log('[OK] 4. Vary: Accept/Authorization, ETag con formato y negociación AVIF<->WebP verificados');
}

async function testHarvesterNormaliseAndSelectiveDpiAndQueue(): Promise<void> {
    assert.strictEqual(isCadSharpMediaClass('MINE_LAYOUT_PLAN'), true);
    assert.strictEqual(isCadSharpMediaClass('SITE_LOCATION_MAP'), true);
    assert.strictEqual(isCadSharpMediaClass('CROSS_SECTION'), true);
    assert.strictEqual(isCadSharpMediaClass('CLOSURE_PLAN'), true);
    assert.strictEqual(isCadSharpMediaClass('PROCESS_DIAGRAM'), true);
    assert.strictEqual(isCadSharpMediaClass('SITE_PHOTO'), false);

    // cropBox2dFromImage omite .normalise() en CAD y lo aplica en SITE_PHOTO bajo contraste
    const lowContrastPng = await buildLowContrastPhotoPng(600, 500);
    const cadCrop = await cropBox2dFromImage(lowContrastPng, 600, 500, [100, 100, 900, 900], 'MINE_LAYOUT_PLAN');
    const photoCrop = await cropBox2dFromImage(lowContrastPng, 600, 500, [100, 100, 900, 900], 'SITE_PHOTO');
    assert.ok(cadCrop && photoCrop);
    const cadMetrics = await MediaDigestorServer.computeImageQualityMetrics(cadCrop!);
    const photoMetrics = await MediaDigestorServer.computeImageQualityMetrics(photoCrop!);
    assert.ok(
        photoMetrics.dynamicRange > cadMetrics.dynamicRange + 50,
        `SITE_PHOTO debe normalizar contraste (${photoMetrics.dynamicRange}) mientras CAD lo preserva (${cadMetrics.dynamicRange})`
    );

    // DPI selectivo 220-240 solo en láminas horizontales CAD
    const portraitDpi = computeSelectiveRenderDpi({
        isLandscapeSheet: false,
        hasCadVectorDrawing: true,
        pageWidthPt: 595,
        pageHeightPt: 842,
    });
    assert.strictEqual(portraitDpi, 160);
    const cadLandscapeDpi = computeSelectiveRenderDpi({
        isLandscapeSheet: true,
        hasCadVectorDrawing: true,
        pageWidthPt: 842,
        pageHeightPt: 595,
    });
    assert.ok(cadLandscapeDpi >= CAD_SELECTIVE_MIN_DPI && cadLandscapeDpi <= CAD_SELECTIVE_MAX_DPI);
    const hugeA0Dpi = computeSelectiveRenderDpi({
        isLandscapeSheet: true,
        hasCadVectorDrawing: true,
        pageWidthPt: 3370,
        pageHeightPt: 2384,
    });
    assert.ok(hugeA0Dpi < CAD_SELECTIVE_MIN_DPI, 'A0 gigante debe acotar DPI por límite de megapíxeles');

    // Encolado AVIF Zero-PII en CLOUD_TASKS_LOCATION (southamerica-east1)
    const sha = 'f'.repeat(64);
    const zeroPii = buildZeroPiiAvifTranscodePayload(sha, 't-p4', 'full');
    assert.deepStrictEqual(Object.keys(zeroPii).sort(), ['sha256', 'tenantId', 'variant']);

    const prevEnv = { ...process.env };
    let capturedTask: any = null;
    try {
        process.env.NODE_ENV = 'production';
        process.env.GCP_PROJECT_ID = 'minreport-test';
        process.env.CLOUD_TASKS_LOCATION = 'southamerica-east1';
        process.env.WORKER_SERVICE_URL = 'https://minreport-api.run.app';
        process.env.WORKER_SA_EMAIL = 'worker@minreport-test.iam.gserviceaccount.com';

        setAvifTasksClientForTests({
            queuePath: (p, l, q) => `projects/${p}/locations/${l}/queues/${q}`,
            createTask: async (req: any) => {
                capturedTask = req;
                return [{}] as any;
            },
        });

        const underThreshold = await CasStorageService.enqueueAvifTranscodeIfEligible({
            sha256: sha,
            tenantId: 't-p4',
            variant: 'full',
            optimizedBytes: AVIF_TRANSCODE_MIN_BYTES,
            mediaClass: 'SITE_PHOTO',
        });
        assert.strictEqual(underThreshold.enqueued, false);

        const cadSkipped = await CasStorageService.enqueueAvifTranscodeIfEligible({
            sha256: sha,
            tenantId: 't-p4',
            variant: 'full',
            optimizedBytes: 220_000,
            mediaClass: 'MINE_LAYOUT_PLAN',
        });
        assert.strictEqual(cadSkipped.enqueued, false);

        const queued = await CasStorageService.enqueueAvifTranscodeIfEligible({
            sha256: sha,
            tenantId: 't-p4',
            variant: 'full',
            optimizedBytes: 220_000,
            mediaClass: 'SITE_PHOTO',
        });
        assert.strictEqual(queued.enqueued, true);
        assert.strictEqual(queued.mode, 'CLOUD_TASKS_OIDC');
        assert.ok(String(capturedTask.parent).includes('/locations/southamerica-east1/'));
        assert.strictEqual(
            capturedTask.task.httpRequest.url,
            'https://minreport-api.run.app/api/media/internal/transcode-avif'
        );
        const decodedBody = JSON.parse(
            Buffer.from(capturedTask.task.httpRequest.body, 'base64').toString('utf8')
        );
        assert.deepStrictEqual(decodedBody, { sha256: sha, tenantId: 't-p4', variant: 'full' });

        // Fail-closed: southamerica-west1 debe lanzar error (sin fallback local)
        process.env.CLOUD_TASKS_LOCATION = 'southamerica-west1';
        await assert.rejects(
            () =>
                CasStorageService.enqueueAvifTranscodeIfEligible({
                    sha256: sha,
                    tenantId: 't-p4',
                    variant: 'full',
                    optimizedBytes: 220_000,
                    mediaClass: 'SITE_PHOTO',
                }),
            /southamerica-west1/
        );
    } finally {
        setAvifTasksClientForTests(null);
        process.env = prevEnv;
    }

    console.log('[OK] 5. Harvester (sin normalise en CAD + DPI selectivo) y Cloud Tasks AVIF Zero-PII verificados');
}

async function testTilesValidationAndWorkerOidcFailClosed(): Promise<void> {
    const sha = '1'.repeat(64);
    assert.strictEqual(
        validateTileCoordinates({ tenantId: 'acc-1', sha256: sha, zRaw: '2', xRaw: '3', yRaw: '1' }).valid,
        true
    );
    assert.strictEqual(
        validateTileCoordinates({ tenantId: 'acc-1', sha256: sha, zRaw: '2', xRaw: '4', yRaw: '0' }).valid,
        false,
        'x >= 2^z debe rechazarse'
    );
    assert.strictEqual(
        validateTileCoordinates({ tenantId: 'acc-1', sha256: sha, zRaw: '5', xRaw: '0', yRaw: '0' }).valid,
        false,
        'z > 4 debe rechazarse'
    );
    assert.strictEqual(
        validateTileCoordinates({ tenantId: '../evil', sha256: sha, zRaw: '1', xRaw: '0', yRaw: '0' }).valid,
        false,
        'tenantId con path traversal debe rechazarse'
    );
    assert.strictEqual(
        validateTileCoordinates({ tenantId: 'acc-1', sha256: 'bad', zRaw: '1', xRaw: '0', yRaw: '0' }).valid,
        false,
        'sha256 inválido debe rechazarse'
    );

    // OIDC fail-closed sin Bearer header
    let statusCode = 0;
    let bodyOut: any = null;
    const mockRes: any = {
        status(code: number) {
            statusCode = code;
            return this;
        },
        json(payload: any) {
            bodyOut = payload;
            return this;
        },
    };
    let nextCalled = false;
    await verifyMediaWorkerOidc(
        { headers: {} } as any,
        mockRes,
        () => {
            nextCalled = true;
        }
    );
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(statusCode, 401);
    assert.ok(bodyOut?.error);

    console.log('[OK] 6. Validación de tiles (coords/tenantId/sha256) y OIDC fail-closed verificados');
}

async function run(): Promise<void> {
    console.log('=== TEST OLA P4: MEDIA NEXT-GEN (CAD SHARP + hd_cad + TILES + AVIF ASYNC + VARY) ===');
    await testCadSharpAndPhotoProfiles();
    await testImageVariantLadder();
    await testAvifCandidateAndSavingsGate();
    testVaryEtagAndAcceptNegotiation();
    await testHarvesterNormaliseAndSelectiveDpiAndQueue();
    await testTilesValidationAndWorkerOidcFailClosed();
    console.log('=== TODOS LOS TESTS OLA P4 MEDIA NEXT-GEN PASARON (100%) ===');
    process.exit(0);
}

run().catch((err) => {
    console.error('[FAIL] faenas-p4-media-nextgen.test.ts:', err);
    process.exit(1);
});
