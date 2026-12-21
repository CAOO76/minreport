import assert from 'assert';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { selectEligibleCoverMediaUrl } from '../../api/b2b-projects.controller';
import {
    evaluatePrivateMediaAccess,
    isTechnicalDerivedVisualEntry,
    resolveCasCacheHeaders,
} from '../../api/media.routes';
import {
    CasStorageService,
    UNIFIED_PHASH_HAMMING_THRESHOLD,
} from '../media/CasStorageService';
import { MediaDigestorServer } from '../media/MediaDigestorServer';
import {
    cropBox2dFromImage,
    inspectPdfCandidateVisualPages,
    isSignificantImageGeometry,
    PdfVisualHarvester,
} from '../media/PdfVisualHarvester';
import { computeLinkedMediaIdsForFact } from '../mining/pillars/p4-instrument';
import { ResilientAIClient } from '../resilient-ai-client';

async function buildLogoPng(width: number, height: number): Promise<Buffer> {
    return sharp({
        create: {
            width,
            height,
            channels: 4,
            background: { r: 20, g: 45, b: 90, alpha: 1 },
        },
    })
        .composite([
            {
                input: await sharp({
                    create: {
                        width: Math.max(4, Math.floor(width / 2)),
                        height: Math.max(4, Math.floor(height / 2)),
                        channels: 4,
                        background: { r: 198, g: 131, b: 70, alpha: 1 },
                    },
                })
                    .png()
                    .toBuffer(),
                left: Math.floor(width / 4),
                top: Math.floor(height / 4),
            },
        ])
        .png()
        .toBuffer();
}

async function testRepeatedLogoAndTableGridDiscarded(): Promise<void> {
    // 1. Umbrales geométricos puros
    assert.strictEqual(isSignificantImageGeometry(47, 100), false, 'min(bw,bh) < 48pt debe ignorarse');
    assert.strictEqual(isSignificantImageGeometry(100, 47), false, 'min(bw,bh) < 48pt debe ignorarse');
    assert.strictEqual(isSignificantImageGeometry(50, 350), false, 'aspectRatio > 6:1 debe ignorarse');
    assert.strictEqual(isSignificantImageGeometry(420, 60), false, 'aspectRatio > 6:1 debe ignorarse');
    assert.strictEqual(isSignificantImageGeometry(80, 60), true, 'imagen 80x60pt AR=1.33 es significativa');

    // 2. PDF sintético de 3 páginas con logo repetido (80x60pt) + grilla de tabla H/V + keywords de tabla
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const logoPng = await buildLogoPng(120, 90);
    const logoImage = await pdfDoc.embedPng(logoPng);

    for (let p = 1; p <= 3; p++) {
        const page = pdfDoc.addPage([595, 842]);
        // Logo repetido en las 3 páginas (80x60pt >= 48pt)
        page.drawImage(logoImage, { x: 42, y: 748, width: 80, height: 60 });
        // Texto de tabla legal con keywords que ANTES elevaban el score
        page.drawText(
            `CUADRO ${p} VERTICE COORDENADA UTM ESCALA RESOLUCION EXENTA SERNAGEOMIN NRO 100${p}`,
            { x: 42, y: 710, size: 10, font, color: rgb(0, 0, 0) }
        );
        // Grilla de tabla ortogonal (10 líneas horizontales + 6 verticales)
        for (let r = 0; r < 10; r++) {
            const y = 660 - r * 28;
            page.drawLine({
                start: { x: 42, y },
                end: { x: 540, y },
                thickness: 0.8,
                color: rgb(0.2, 0.2, 0.2),
            });
        }
        for (let c = 0; c < 6; c++) {
            const x = 42 + c * 99;
            page.drawLine({
                start: { x, y: 660 },
                end: { x, y: 660 - 9 * 28 },
                thickness: 0.8,
                color: rgb(0.2, 0.2, 0.2),
            });
        }
    }

    const pdfBuffer = Buffer.from(await pdfDoc.save());
    const inspection = await inspectPdfCandidateVisualPages(pdfBuffer);
    assert.strictEqual(inspection.totalPages, 3);
    assert.strictEqual(
        inspection.candidates.length,
        0,
        'PDF con logo repetido en 3 págs + líneas H/V de tabla + keywords de tabla debe producir 0 candidatas'
    );

    // Harvest completo debe producir 0 imágenes y 0 llamadas a IA
    const origGen = ResilientAIClient.generateStructured;
    let aiCalls = 0;
    try {
        (ResilientAIClient as any).generateStructured = async () => {
            aiCalls += 1;
            return { data: { visuals: [] } };
        };
        const res = await PdfVisualHarvester.harvestVisualsFromPdf({
            pdfBuffer,
            tenantId: 'tenant-test-ola1',
            projectId: 'proj-ola1',
            originalFilename: 'tabla_con_logo_repetido.pdf',
        });
        assert.strictEqual(res.media.length, 0);
        assert.strictEqual(res.candidatePages.length, 0);
        assert.strictEqual(res.visualPagesFailed.length, 0);
        assert.strictEqual(aiCalls, 0, 'Etapa 1 no debe invocar IA en páginas descartadas');
    } finally {
        (ResilientAIClient as any).generateStructured = origGen;
    }

    console.log('[OK] 1. Logo repetido (3 págs) + grilla de tabla + keywords -> 0 imágenes / 0 llamadas IA');
}

async function testTinyAndStripImagesIgnored(): Promise<void> {
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([595, 842]);
    const tinyImg = await pdfDoc.embedPng(await buildLogoPng(60, 60));
    const stripImg = await pdfDoc.embedPng(await buildLogoPng(400, 40));

    // Imagen < 48pt (32x32pt) y tira aspectRatio > 6:1 (420x35pt)
    page.drawImage(tinyImg, { x: 40, y: 760, width: 32, height: 32 });
    page.drawImage(stripImg, { x: 40, y: 700, width: 420, height: 35 });

    const inspection = await inspectPdfCandidateVisualPages(Buffer.from(await pdfDoc.save()));
    assert.strictEqual(
        inspection.candidates.length,
        0,
        'Imágenes <48pt y tiras aspectRatio >6:1 deben ser ignoradas en Etapa 1'
    );
    console.log('[OK] 2. Umbrales <48pt y aspectRatio >6:1 en Etapa 1 verificados');
}

async function testCropQualityAndBounds(): Promise<void> {
    const w = 1000;
    const h = 800;
    // Página blanca casi vacía
    const blankPng = await sharp({
        create: { width: w, height: h, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
        .png()
        .toBuffer();

    assert.strictEqual(
        await cropBox2dFromImage(blankPng, w, h, [100, 100, 900, 900]),
        null,
        'Recorte casi blanco / entropía mínima debe rechazarse'
    );

    // Imagen con contenido gráfico real
    const richPng = await buildLogoPng(w, h);
    assert.strictEqual(
        await cropBox2dFromImage(richPng, w, h, [0, 0, 1000, 1000]),
        null,
        'Bbox página completa [0,0,1000,1000] (área 1.0 > 0.88) debe rechazarse'
    );
    assert.strictEqual(
        await cropBox2dFromImage(richPng, w, h, [100, 100, 250, 250]),
        null,
        'Micro-recorte (área 0.0225 < 0.06) debe rechazarse'
    );
    const validCrop = await cropBox2dFromImage(richPng, w, h, [150, 150, 850, 850]);
    assert.ok(validCrop && validCrop.length > 0, 'Recorte válido (área 0.49, buena entropía) debe aceptarse');
    console.log('[OK] 3. Recorte área 0.06..0.88 y control de entropía verificados');
}

async function testInMemoryDhashDedupAndFailClosedAndDualVariants(): Promise<void> {
    assert.strictEqual(UNIFIED_PHASH_HAMMING_THRESHOLD, 6, 'Hamming unificado debe ser 6');

    // Construir PDF de 2 láminas con planos casi idénticos (mismo diseño CAD con una mínima variación de 1 línea)
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

    for (let p = 1; p <= 2; p++) {
        const page = pdfDoc.addPage([842, 595]);
        page.drawText(`PLANO PLANTA FAENA SECTOR NORTE ${p}`, {
            x: 40,
            y: 555,
            size: 12,
            font,
            color: rgb(0, 0, 0),
        });
        for (let k = 0; k < 28; k++) {
            page.drawLine({
                start: { x: 60 + k * 24, y: 100 },
                end: { x: 110 + k * 24, y: 480 },
                thickness: 2,
                color: rgb(0.1, 0.1, 0.1),
            });
        }
        page.drawRectangle({ x: 140, y: 180, width: 220, height: 180, color: rgb(0.15, 0.15, 0.15) });
        if (p === 2) {
            // Diferencia mínima imperceptible para dHash (Hamming <= 6)
            page.drawLine({
                start: { x: 700, y: 100 },
                end: { x: 705, y: 112 },
                thickness: 1,
                color: rgb(0.3, 0.3, 0.3),
            });
        }
    }

    const pdfBuffer = Buffer.from(await pdfDoc.save());

    const origGen = ResilientAIClient.generateStructured;
    const origDigest = CasStorageService.digestAndStore;
    const origRegisterVariant = CasStorageService.registerMediaVariant;
    const origFindNear = CasStorageService.findNearDuplicateByPhash;
    const storeCalls: Array<{ profile: string; variant?: string }> = [];
    const registeredVariants: Array<{ variant: string; format: string }> = [];
    let seq = 0;

    try {
        (CasStorageService as any).findNearDuplicateByPhash = async () => null;
        (CasStorageService as any).registerMediaVariant = async (input: any) => {
            registeredVariants.push({ variant: input.variant, format: input.format });
        };
        (ResilientAIClient as any).generateStructured = async () => ({
            data: {
                visuals: [
                    // 1) REJECT / LOGO -> debe descartarse
                    {
                        batch_page_index: 1,
                        mediaClass: 'LOGO',
                        confidence: 0.99,
                        containsTable: false,
                        caption: 'Logo institucional',
                        box_2d: [100, 100, 800, 800],
                    },
                    // 2) Baja confianza (< 0.75) -> debe descartarse
                    {
                        batch_page_index: 1,
                        mediaClass: 'SITE_PHOTO',
                        confidence: 0.74,
                        containsTable: false,
                        caption: 'Foto dudosa',
                        box_2d: [100, 100, 800, 800],
                    },
                    // 3) Sin confianza -> fail-closed
                    {
                        batch_page_index: 1,
                        mediaClass: 'MINE_LAYOUT_PLAN',
                        containsTable: false,
                        caption: 'Sin confianza declarada',
                        box_2d: [100, 100, 800, 800],
                    },
                    // 4) Tabla -> JSON estructurado, NUNCA screenshot
                    {
                        batch_page_index: 1,
                        mediaClass: 'MINE_LAYOUT_PLAN',
                        confidence: 0.95,
                        containsTable: true,
                        tableData: [{ vertice: 'V1', norte: 7416719, este: 375931 }],
                        caption: 'Tabla de coordenadas UTM',
                        box_2d: [100, 100, 850, 850],
                    },
                    // 5) Plano válido pág 1 -> único que debe subirse (thumb + full)
                    {
                        batch_page_index: 1,
                        mediaClass: 'MINE_LAYOUT_PLAN',
                        confidence: 0.93,
                        containsTable: false,
                        factKeywords: ['planta', 'rajo', 'rampa'],
                        caption: 'Plano planta de labores faena',
                        box_2d: [80, 60, 900, 920],
                    },
                    // 6) Plano casi idéntico pág 2 -> dHash en memoria lo descarta ANTES de digestAndStore
                    {
                        batch_page_index: 2,
                        mediaClass: 'MINE_LAYOUT_PLAN',
                        confidence: 0.94,
                        containsTable: false,
                        factKeywords: ['planta', 'rajo'],
                        caption: 'Plano planta de labores faena duplicado',
                        box_2d: [80, 60, 900, 920],
                    },
                ],
            },
        });

        (CasStorageService as any).digestAndStore = async (
            buf: Buffer,
            _mime: string,
            profile: string,
            opts: any
        ) => {
            seq += 1;
            storeCalls.push({ profile, variant: opts?.variant });
            const sha256 = `${seq.toString(16).padStart(4, '0')}${'b'.repeat(60)}`;
            return {
                descriptor: {
                    sha256,
                    phashHex: 'a1b2c3d4e5f60718',
                    storagePath: `cas_blobs/tenants/t1/${sha256}.webp`,
                    downloadUrl: `/api/media/blob/tenant/t1/${sha256}.webp`,
                    mimeType: 'image/webp',
                    originalBytes: buf.length,
                    optimizedBytes: Math.max(100, Math.floor(buf.length / 3)),
                    savingsPct: 66.7,
                    width: opts?.variant === 'thumb' ? 320 : 1200,
                    height: opts?.variant === 'thumb' ? 220 : 840,
                },
            };
        };

        const res = await PdfVisualHarvester.harvestVisualsFromPdf({
            pdfBuffer,
            tenantId: 't1',
            projectId: 'p1',
            originalFilename: 'pec_dedup.pdf',
        });

        assert.strictEqual(res.media.length, 1, 'Solo 1 plano único debe persistirse (duplicado descartado en memoria)');
        assert.ok(storeCalls.length >= 2 && storeCalls.length <= 3, 'Solo 1 plano único (thumb + full, y hd_cad si >1800px)');
        assert.strictEqual(storeCalls[0].variant, 'thumb');
        assert.strictEqual(storeCalls[0].profile, 'IMAGE_THUMBNAIL');
        assert.strictEqual(storeCalls[1].variant, 'full');
        assert.strictEqual(storeCalls[1].profile, 'IMAGE_CAD_SHARP');
        if (storeCalls.length === 3) {
            assert.strictEqual(storeCalls[2].variant, 'hd_cad');
            assert.strictEqual(storeCalls[2].profile, 'IMAGE_CAD_SHARP');
            assert.strictEqual(registeredVariants.length, 1);
            assert.strictEqual(registeredVariants[0].variant, 'hd_cad');
        }
        assert.strictEqual(res.extractedTables.length, 1, 'Tabla debe extraerse como JSON estructurado');
        assert.strictEqual(res.extractedTables[0].rows[0].vertice, 'V1');
        assert.ok(res.media[0].thumbDownloadUrl?.includes('variant=thumb'));
        assert.strictEqual(res.media[0].mediaClass, 'MINE_LAYOUT_PLAN');
        assert.strictEqual(res.media[0].confidence, 0.93);
        assert.strictEqual(res.media[0].variant, 'full');
        assert.ok(res.media[0].savingsPct >= 0);

        // Fallo de lote multimodal -> visualPagesFailed registra páginas afectadas
        (ResilientAIClient as any).generateStructured = async () => {
            throw new Error('SIMULATED_TIMEOUT');
        };
        const failedRes = await PdfVisualHarvester.harvestVisualsFromPdf({
            pdfBuffer,
            tenantId: 't1',
            projectId: 'p1',
            originalFilename: 'pec_fail.pdf',
        });
        assert.deepStrictEqual(failedRes.visualPagesFailed, [1, 2]);
    } finally {
        (ResilientAIClient as any).generateStructured = origGen;
        (CasStorageService as any).digestAndStore = origDigest;
        (CasStorageService as any).registerMediaVariant = origRegisterVariant;
        (CasStorageService as any).findNearDuplicateByPhash = origFindNear;
    }

    // Dual WebP real vía Sharp (`thumb` <= 320px q=65, `full` <= 1600px q=82)
    const bigSource = await buildLogoPng(2000, 1200);
    const dual = await MediaDigestorServer.digestDualImageVariants(bigSource);
    assert.strictEqual(dual.thumb.mimeType, 'image/webp');
    assert.strictEqual(dual.full.mimeType, 'image/webp');
    assert.ok((dual.thumb.width || 0) <= 320 && (dual.thumb.height || 0) <= 320);
    assert.ok((dual.full.width || 0) <= 1600 && (dual.full.height || 0) <= 1600);
    assert.ok(dual.thumb.optimizedBytes < dual.full.optimizedBytes);

    console.log('[OK] 4. dHash en memoria antes de subir, fail-closed, tablas JSON, dual WebP y visualPagesFailed verificados');
}

function testCoverMediaPromotionAndLinkedMediaAffinity(): void {
    // Portada: rechaza LOGO, REJECT, CROSS_SECTION, confidence < 0.85, sin confidence
    assert.strictEqual(
        selectEligibleCoverMediaUrl([
            { mediaClass: 'LOGO', confidence: 0.99, downloadUrl: '/logo.webp' },
            { mediaClass: 'REJECT', confidence: 0.99, downloadUrl: '/reject.webp' },
            { mediaClass: 'CROSS_SECTION', confidence: 0.98, downloadUrl: '/cross.webp' },
            { mediaClass: 'SITE_PHOTO', confidence: 0.84, downloadUrl: '/low_conf.webp' },
            { kind: 'PLAN_LAYOUT', downloadUrl: '/no_conf.webp' },
        ]),
        null,
        'Portada debe ser null si ningún activo es elegible con confidence >= 0.85'
    );

    // Portada: acepta SITE_LOCATION_MAP | MINE_LAYOUT_PLAN | SITE_PHOTO con confidence >= 0.85
    assert.strictEqual(
        selectEligibleCoverMediaUrl([
            { mediaClass: 'LOGO', confidence: 0.99, downloadUrl: '/logo.webp' },
            { mediaClass: 'MINE_LAYOUT_PLAN', confidence: 0.88, downloadUrl: '/layout.webp' },
            { mediaClass: 'SITE_PHOTO', confidence: 0.93, downloadUrl: '/site.webp' },
        ]),
        '/site.webp',
        'Portada debe promover el activo elegible con mayor confidence >= 0.85'
    );

    assert.strictEqual(
        selectEligibleCoverMediaUrl([
            { mediaClass: 'SITE_LOCATION_MAP', confidence: 0.85, downloadUrl: '/map.webp' },
        ]),
        '/map.webp',
        'SITE_LOCATION_MAP con confidence === 0.85 exacto debe ser elegible'
    );

    // `linkedMediaIds`: afinidad semántica (no join ciego por página)
    const media = [
        {
            mediaId: 'm_layout',
            kind: 'PLAN_LAYOUT' as const,
            mediaClass: 'MINE_LAYOUT_PLAN' as const,
            caption: 'Plano de rampa y botadero sector norte',
            factKeywords: ['rampa', 'botadero', 'labor'],
            sourcePage: 3,
            casSha256: 'c'.repeat(64),
            downloadUrl: '/m1.webp',
            mimeType: 'image/webp',
            originalBytes: 1000,
            optimizedBytes: 300,
            savingsPct: 70,
        },
        {
            mediaId: 'm_closure',
            kind: 'CLOSURE_PLAN' as const,
            mediaClass: 'CLOSURE_PLAN' as const,
            caption: 'Plano de cierre de accesos y bermas',
            factKeywords: ['cierre', 'bermas', '20551'],
            sourcePage: 3,
            casSha256: 'd'.repeat(64),
            downloadUrl: '/m2.webp',
            mimeType: 'image/webp',
            originalBytes: 1000,
            optimizedBytes: 300,
            savingsPct: 70,
        },
    ];

    const linkedRampa = computeLinkedMediaIdsForFact(
        {
            section: 'EXPLOTACION',
            label: 'Rampa principal',
            value: 'Pendiente 12% hacia botadero',
            verbatimExcerpt: 'Se habilita rampa principal de acceso a botadero.',
            sourcePage: 3,
        },
        media
    );
    assert.deepStrictEqual(
        linkedRampa,
        ['m_layout'],
        'No debe hacer join ciego de m_closure solo por compartir sourcePage 3'
    );

    const linkedUnrelated = computeLinkedMediaIdsForFact(
        {
            section: 'LEGAL',
            label: 'Notificación administrativa',
            value: 'Plazo de recurso de reposición',
            verbatimExcerpt: 'Se notifica al titular plazo administrativo de 5 días hábiles.',
            sourcePage: 3,
        },
        media
    );
    assert.deepStrictEqual(
        linkedUnrelated,
        [],
        'Hecho legal sin afinidad visual NO debe vincularse a planos de la misma página'
    );

    console.log('[OK] 5. coverMediaUrl estricto (>=0.85) y linkedMediaIds por afinidad verificados');
}

function testMediaRouteSelectiveCacheHeaders(): void {
    const actor = {
        uid: 'u-ops',
        tenantId: 'acc-1',
        accountTier: 4 as const,
        role: 'OPERATOR',
        b2bScope: 'OPERATIONS_MANAGER',
        assignedProjectIds: ['proj-1'],
    };

    const webpEntry = {
        scope: 'TENANT_PRIVATE',
        tenantId: 'acc-1',
        profile: 'IMAGE_TECHNICAL_HD',
        mimeType: 'image/webp',
        accessTier: 'PROJECT_SCOPED',
        projectId: 'proj-1',
        variant: 'thumb',
        mediaClass: 'MINE_LAYOUT_PLAN',
        mediaOrigin: 'EXTRACTED_PROJECT_MEDIA',
    };
    assert.strictEqual(isTechnicalDerivedVisualEntry(webpEntry), true);
    const webpDecision = evaluatePrivateMediaAccess(actor, webpEntry);
    assert.strictEqual(webpDecision.allowed, true);
    assert.strictEqual(webpDecision.cacheControl, 'private, max-age=3600');

    const sha = 'e'.repeat(64);
    const firstHeaders = resolveCasCacheHeaders({
        sha256: sha,
        cacheControl: webpDecision.cacheControl,
        variant: 'thumb',
    });
    assert.strictEqual(firstHeaders.headers['Cache-Control'], 'private, max-age=3600');
    assert.strictEqual(firstHeaders.headers.ETag, `"${sha}-thumb"`);
    assert.strictEqual(firstHeaders.notModified, false);

    const revalHeaders = resolveCasCacheHeaders({
        sha256: sha,
        cacheControl: webpDecision.cacheControl,
        variant: 'thumb',
        ifNoneMatch: `"${sha}-thumb"`,
    });
    assert.strictEqual(revalHeaders.notModified, true, 'If-None-Match coincidente debe retornar 304');

    const pdfEntry = {
        scope: 'TENANT_PRIVATE',
        tenantId: 'acc-1',
        profile: 'PDF_LEGAL_MINING',
        mimeType: 'application/pdf',
        accessTier: 'PROJECT_SCOPED',
        projectId: 'proj-1',
    };
    assert.strictEqual(isTechnicalDerivedVisualEntry(pdfEntry), false);
    const pdfDecision = evaluatePrivateMediaAccess(actor, pdfEntry);
    assert.strictEqual(pdfDecision.allowed, true);
    assert.strictEqual(pdfDecision.cacheControl, 'private, no-store');

    const pdfHeaders = resolveCasCacheHeaders({
        sha256: sha,
        cacheControl: pdfDecision.cacheControl,
        ifNoneMatch: `"${sha}"`,
    });
    assert.strictEqual(pdfHeaders.headers['Cache-Control'], 'private, no-store');
    assert.strictEqual(pdfHeaders.headers.ETag, undefined);
    assert.strictEqual(pdfHeaders.notModified, false);

    console.log('[OK] 6. media.routes.ts cache selectivo (WebP ETag+max-age=3600 vs PDF private, no-store) verificado');
}

async function run(): Promise<void> {
    console.log('=== TEST OLA 1: COSECHA VISUAL SERNAGEOMIN SIN BASURA + ALMACENAMIENTO DUAL ===');
    await testRepeatedLogoAndTableGridDiscarded();
    await testTinyAndStripImagesIgnored();
    await testCropQualityAndBounds();
    await testInMemoryDhashDedupAndFailClosedAndDualVariants();
    testCoverMediaPromotionAndLinkedMediaAffinity();
    testMediaRouteSelectiveCacheHeaders();
    console.log('=== TODOS LOS TESTS OLA 1 VISUALES PASARON (100%) ===');
}

run().catch((err) => {
    console.error('[FAIL] faenas-ola1-visuals.test.ts:', err);
    process.exit(1);
});
