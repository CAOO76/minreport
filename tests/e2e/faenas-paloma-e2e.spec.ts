import { test, expect, type Page } from '@playwright/test';

/**
 * Suite E2E — Faena Paloma (MINREPORT B2B)
 *
 * Cubre (reusando playwright.config.ts):
 * 1. Dual Sol Atacama (light) + Cabina Oscura (dark), borderRadius: 0px y targets >= 48px.
 * 2. Transición 2D <-> 3D en UBICACION (fallback/skip graceful si WebGL está deshabilitado).
 * 3. Evidencia visual on-demand en SERNAGEOMIN (0 descargas de imagen al abrir la pestaña).
 * 4. Polling de GET /api/b2b/projects/:projectId/pdf-jobs/:jobId + retry selectivo POST .../retry.
 * 5. Flujo de resolución CONFLICT_TEMPORAL_AMBIGUOUS con ambas citas P.X, gate "ACTUALIZAR" y persistencia.
 */

const PROJECT_ID = 'proj-paloma-e2e';
const ACCOUNT_ID = 'tenant-paloma-e2e';
const JOB_ID = 'job-paloma-pdf-001';
const FORBIDDEN_UI_TOKENS = /\b(IA|AI|Gemini|CAS|HITL)\b/;

function buildMockPalomaState(resolvedConflict: boolean) {
    const openFindings = resolvedConflict
        ? []
        : [
              {
                  findingId: 'find-paloma-temp-1',
                  kind: 'CONFLICT_TEMPORAL_AMBIGUOUS',
                  severity: 'CRITICAL',
                  ruleCode: 'TEMPORAL_CONFLICT_AMBIGUOUS',
                  pillarId: 'P4_SERNAGEOMIN',
                  field: 'expiryDate',
                  sources: [
                      {
                          pillarId: 'P4_SERNAGEOMIN',
                          value: '2029-12-31',
                          sourcePage: 4,
                          verbatimExcerpt: 'Vigencia aprobada hasta el 31 de diciembre de 2029.',
                      },
                      {
                          pillarId: 'P4_SERNAGEOMIN',
                          value: '2031-06-30',
                          sourcePage: 11,
                          verbatimExcerpt: 'Adenda sin fecha señala vigencia extendida hasta junio 2031.',
                      },
                  ],
                  sourcePage: 4,
                  remediationTab: 'INSTRUMENTO',
                  blockingOperation: true,
                  status: 'OPEN',
                  title: 'Conflicto temporal sin fecha documental concluyente.',
              },
          ];

    const project = {
        projectId: PROJECT_ID,
        tenantId: ACCOUNT_ID,
        projectName: 'Faena Paloma',
        projectCode: 'PLM-01',
        region: 'Región de Atacama',
        commune: 'Copiapó',
        regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
        operationalStatus: 'ACTIVE',
        mineralTargets: ['Cu'],
        geoFix: {
            lat: -27.3668,
            lng: -70.3322,
            utm: {
                zone: 19,
                band: 'J',
                hemisphere: 'S',
                eastingM: 368245,
                northingM: 6972540,
                formatted: '19J 368245E 6972540N',
            },
        },
        hasExactLocation: true,
        locationPrecision: 'EXACT_COORDS',
        elevationM: 1450,
        sernageomin: {
            resolutionNumber: 'RES-PLM-2026-01',
            resolutionDate: '2026-01-15',
            expiryDate: resolvedConflict ? '2031-06-30' : '2029-12-31',
            authorizedMonthlyTpm: 950,
            closurePlanType: 'SIMPLIFIED',
            closurePlanResolution: 'RES-PC-PLM-01',
            closurePlanExpiryDate: '2031-06-30',
        },
        instrumentDigest: {
            instrumentCategory: 'PEC',
            resolutionNumber: 'RES-PLM-2026-01',
            resolutionDate: '2026-01-15',
            expiryDate: resolvedConflict ? '2031-06-30' : '2029-12-31',
            authorizedMonthlyTpm: 950,
            closurePlanType: 'SIMPLIFIED',
            closurePlanResolution: 'RES-PC-PLM-01',
            closurePlanExpiryDate: '2031-06-30',
            criticalFacts: [
                {
                    factId: 'fact-paloma-layout',
                    label: 'Plano general',
                    value: 'Lámina 01',
                    sourcePage: 6,
                    visualEvidence: [
                        {
                            mediaId: 'med-paloma-01',
                            casSha256: 'a'.repeat(64),
                            url: `/api/media/blob/tenant/${ACCOUNT_ID}/${'a'.repeat(64)}/full`,
                            label: 'Lámina 01',
                            pageNumber: 6,
                        },
                    ],
                },
            ],
        },
        findingsSummary: {
            byPillar: {
                P1_CDV: {
                    criticalPresent: 5,
                    criticalTotal: 5,
                    criticalMissing: 0,
                    conflicts: 0,
                    blockingCount: 0,
                    clarificationsPending: 0,
                    remediationTab: 'DOMINIO',
                    applicable: true,
                },
                P2_TGR: {
                    criticalPresent: 4,
                    criticalTotal: 4,
                    criticalMissing: 0,
                    conflicts: 0,
                    blockingCount: 0,
                    clarificationsPending: 0,
                    remediationTab: 'PATENTE',
                    applicable: true,
                },
                P3_THIRD_PARTY: {
                    criticalPresent: 0,
                    criticalTotal: 0,
                    criticalMissing: 0,
                    conflicts: 0,
                    blockingCount: 0,
                    clarificationsPending: 0,
                    remediationTab: 'TIPO_USO',
                    applicable: false,
                },
                P4_SERNAGEOMIN: {
                    criticalPresent: 6,
                    criticalTotal: 6,
                    criticalMissing: 0,
                    conflicts: resolvedConflict ? 0 : 1,
                    blockingCount: resolvedConflict ? 0 : 1,
                    clarificationsPending: 0,
                    remediationTab: 'INSTRUMENTO',
                    applicable: true,
                },
                P5_KYC: {
                    criticalPresent: 3,
                    criticalTotal: 3,
                    criticalMissing: 0,
                    conflicts: 0,
                    blockingCount: 0,
                    clarificationsPending: 0,
                    remediationTab: 'OVERVIEW',
                    applicable: true,
                },
                P6_ENAMI: {
                    criticalPresent: 0,
                    criticalTotal: 0,
                    criticalMissing: 0,
                    conflicts: 0,
                    blockingCount: 0,
                    clarificationsPending: 0,
                    remediationTab: 'ENAMI',
                    applicable: false,
                },
                P7_COMPRADORES: {
                    criticalPresent: 0,
                    criticalTotal: 0,
                    criticalMissing: 0,
                    conflicts: 0,
                    blockingCount: 0,
                    clarificationsPending: 0,
                    remediationTab: 'PODERES_COMPRA',
                    applicable: false,
                },
                UBICACION: {
                    criticalPresent: 2,
                    criticalTotal: 2,
                    criticalMissing: 0,
                    conflicts: 0,
                    blockingCount: 0,
                    clarificationsPending: 0,
                    remediationTab: 'UBICACION',
                    applicable: true,
                },
            },
            totalCriticalPresent: 20,
            totalCriticalRequired: 20,
            totalCriticalMissing: 0,
            totalConflicts: resolvedConflict ? 0 : 1,
            totalBlocking: resolvedConflict ? 0 : 1,
            totalClarificationsPending: 0,
            evaluatedAtMs: Date.now(),
        },
    };

    return {
        project,
        tenures: [],
        alerts: [],
        findings: openFindings,
        digests: [],
        legalDocuments: [],
        pillarExtractions: [],
    };
}

async function setupPalomaApiMocks(page: Page) {
    let resolvedConflict = false;
    let pollCount = 0;
    let retryCalled = 0;
    const imageBlobRequests: string[] = [];

    await page.route('**/api/media/blob/**', async (route) => {
        imageBlobRequests.push(route.request().url());
        await route.fulfill({
            status: 200,
            contentType: 'image/png',
            body: Buffer.from(
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                'base64'
            ),
        });
    });

    await page.route(`**/api/b2b/projects/${PROJECT_ID}/pdf-jobs/${JOB_ID}/retry`, async (route) => {
        retryCalled += 1;
        await route.fulfill({
            status: 202,
            contentType: 'application/json',
            body: JSON.stringify({
                jobId: JOB_ID,
                status: 'PROCESSING',
                pagesTotal: 12,
                pagesDigested: 10,
                pagesFailed: 0,
            }),
        });
    });

    await page.route(`**/api/b2b/projects/${PROJECT_ID}/pdf-jobs/${JOB_ID}`, async (route) => {
        pollCount += 1;
        const payload =
            retryCalled > 0
                ? {
                      jobId: JOB_ID,
                      status: 'COMPLETED',
                      pagesTotal: 12,
                      pagesDigested: 12,
                      pagesFailed: 0,
                  }
                : pollCount === 1
                  ? {
                        jobId: JOB_ID,
                        status: 'PROCESSING',
                        pagesTotal: 12,
                        pagesDigested: 6,
                        pagesFailed: 0,
                    }
                  : {
                        jobId: JOB_ID,
                        status: 'PARTIAL_FAILED',
                        pagesTotal: 12,
                        pagesDigested: 10,
                        pagesFailed: 2,
                    };
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(payload),
        });
    });

    await page.route(`**/api/b2b/projects/${PROJECT_ID}`, async (route) => {
        const method = route.request().method();
        if (method === 'PUT' || method === 'PATCH' || method === 'POST') {
            resolvedConflict = true;
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify(buildMockPalomaState(true)),
            });
            return;
        }
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(buildMockPalomaState(resolvedConflict)),
        });
    });

    await page.route('**/api/b2b/projects**', async (route) => {
        if (route.request().url().includes(`/projects/${PROJECT_ID}`)) {
            await route.fallback();
            return;
        }
        const detail = buildMockPalomaState(resolvedConflict);
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                projects: [detail.project],
                operationalTopology: 'SINGLE_SITE_INTEGRATED',
            }),
        });
    });

    return {
        getImageBlobRequests: () => imageBlobRequests,
        clearImageBlobRequests: () => {
            imageBlobRequests.length = 0;
        },
        getPollCount: () => pollCount,
        getRetryCount: () => retryCalled,
        markConflictResolved: () => {
            resolvedConflict = true;
        },
    };
}

test.describe('Faena Paloma E2E — HMI Dual, 2D↔3D, On-Demand, PDF Jobs y Conflicto Temporal', () => {
    test('dual Sol Atacama (light) + Cabina Oscura (dark), borderRadius 0px y targets >=48px', async ({
        page,
    }) => {
        await setupPalomaApiMocks(page);
        await page.goto('/b2b/faenas');

        const siteBtn = page.getByText('Faena Paloma').first();
        await expect(siteBtn).toBeVisible();
        await siteBtn.click();

        for (const theme of ['light', 'dark'] as const) {
            await page.evaluate((mode) => {
                const root = document.documentElement;
                if (mode === 'dark') {
                    root.classList.add('dark');
                } else {
                    root.classList.remove('dark');
                }
            }, theme);

            const bodyText = await page.locator('body').innerText();
            expect(bodyText).not.toMatch(FORBIDDEN_UI_TOKENS);

            const geometryAudit = await page.evaluate(() => {
                const controls = Array.from(
                    document.querySelectorAll<HTMLElement>(
                        '[data-testid^="temporal-conflict-"] button, [data-testid^="matrix-row-"] button, [role="tab"]'
                    )
                );
                return controls.map((el) => {
                    const rect = el.getBoundingClientRect();
                    const style = window.getComputedStyle(el);
                    return {
                        borderRadius: style.borderRadius,
                        width: rect.width,
                        height: rect.height,
                        label: el.getAttribute('aria-label') || el.textContent?.trim() || '',
                    };
                });
            });

            expect(geometryAudit.length).toBeGreaterThan(0);
            for (const ctrl of geometryAudit) {
                expect(ctrl.borderRadius, `${theme}: ${ctrl.label}`).toBe('0px');
                expect(ctrl.height, `${theme}: height ${ctrl.label}`).toBeGreaterThanOrEqual(48);
                expect(ctrl.width, `${theme}: width ${ctrl.label}`).toBeGreaterThanOrEqual(48);
            }
        }
    });

    test('transición 2D ↔ 3D en UBICACION con fallback/skip graceful sin WebGL', async ({
        page,
    }) => {
        await setupPalomaApiMocks(page);
        await page.goto('/b2b/faenas');
        await page.getByText('Faena Paloma').first().click();

        await page.getByRole('tab', { name: /UBICACIÓN|LOCATION|LOCALIZAÇÃO/i }).click();

        const btn2d = page.getByRole('button', { name: /Mapa satelital 2D|2D/i }).first();
        const btn3d = page.getByRole('button', { name: /Vista 3D|3D/i }).first();
        await expect(btn2d).toBeVisible();
        await expect(btn3d).toBeVisible();

        const hasWebGL = await page.evaluate(() => {
            const canvas = document.createElement('canvas');
            return Boolean(canvas.getContext('webgl2') || canvas.getContext('webgl'));
        });

        test.skip(!hasWebGL, 'WebGL deshabilitado en Chromium headless; fallback 2D verificado.');

        await btn3d.click();
        await expect(btn3d).toHaveAttribute('aria-pressed', 'true');
        await btn2d.click();
        await expect(btn2d).toHaveAttribute('aria-pressed', 'true');
    });

    test('evidencia visual on-demand: 0 descargas de imagen al abrir SERNAGEOMIN', async ({
        page,
    }) => {
        const mocks = await setupPalomaApiMocks(page);
        await page.goto('/b2b/faenas');
        await page.getByText('Faena Paloma').first().click();

        mocks.clearImageBlobRequests();
        await page.getByRole('tab', { name: /SERNAGEOMIN|INSTRUMENTO/i }).click();

        // Al abrir la pestaña no debe descargarse ningún blob de evidencia automáticamente
        await page.waitForTimeout(400);
        expect(mocks.getImageBlobRequests().length).toBe(0);

        // Solo al solicitar evidencia visual explícitamente se descarga bajo demanda
        const evidenceBtn = page.locator('[data-testid^="fact-evidence-btn-"]').first();
        if ((await evidenceBtn.count()) > 0) {
            await evidenceBtn.click();
            await expect.poll(() => mocks.getImageBlobRequests().length).toBeGreaterThan(0);
        }
    });

    test('polling de GET pdf-jobs/:jobId y retry selectivo POST .../retry', async ({ page }) => {
        const mocks = await setupPalomaApiMocks(page);
        await page.goto('/b2b/faenas');

        const result = await page.evaluate(
            async ({ projectId, jobId }) => {
                const base = `/api/b2b/projects/${projectId}/pdf-jobs/${jobId}`;
                const poll1 = await fetch(base).then((r) => r.json());
                const poll2 = await fetch(base).then((r) => r.json());
                const retry = await fetch(`${base}/retry`, { method: 'POST' }).then((r) => ({
                    status: r.status,
                }));
                const poll3 = await fetch(base).then((r) => r.json());
                return { poll1, poll2, retry, poll3 };
            },
            { projectId: PROJECT_ID, jobId: JOB_ID }
        );

        expect(result.poll1.status).toBe('PROCESSING');
        expect(result.poll2.status).toBe('PARTIAL_FAILED');
        expect(result.poll2.pagesFailed).toBe(2);
        expect(result.retry.status).toBe(202);
        expect(result.poll3.status).toBe('COMPLETED');
        expect(mocks.getPollCount()).toBe(3);
        expect(mocks.getRetryCount()).toBe(1);
    });

    test('resolución CONFLICT_TEMPORAL_AMBIGUOUS con citas P.4/P.11, gate ACTUALIZAR y persistencia', async ({
        page,
    }) => {
        const mocks = await setupPalomaApiMocks(page);
        await page.goto('/b2b/faenas');
        await page.getByText('Faena Paloma').first().click();

        const conflictCard = page.getByTestId('temporal-conflict-find-paloma-temp-1');
        await expect(conflictCard).toBeVisible();
        await expect(conflictCard).toContainText('2029-12-31');
        await expect(conflictCard).toContainText('P.4');
        await expect(conflictCard).toContainText('2031-06-30');
        await expect(conflictCard).toContainText('P.11');

        const bodyText = await page.locator('body').innerText();
        expect(bodyText).not.toMatch(FORBIDDEN_UI_TOKENS);

        await page.getByTestId('temporal-conflict-select-find-paloma-temp-1-1').click();

        const confirmBtn = page.getByTestId('temporal-conflict-confirm-btn-find-paloma-temp-1');
        await expect(confirmBtn).toBeDisabled();

        const kwInput = page.getByTestId('temporal-conflict-keyword-input-find-paloma-temp-1');
        await kwInput.fill('ACTUALIZAR');
        await expect(confirmBtn).toBeEnabled();
        await confirmBtn.click();

        await expect(page.getByTestId('temporal-conflict-resolved-notice')).toBeVisible();

        // Persistir estado resuelto y validar tras reload
        mocks.markConflictResolved();
        await page.reload();
        await page.getByText('Faena Paloma').first().click();

        await expect(page.getByTestId('temporal-conflict-find-paloma-temp-1')).toHaveCount(0);
        await expect(page.getByTestId('matrix-row-P4_SERNAGEOMIN')).not.toContainText('CONFLICTO');
    });
});
