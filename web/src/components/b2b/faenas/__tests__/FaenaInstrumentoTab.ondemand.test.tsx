import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../../../i18n';
import type { MiningProjectProfile } from '../../../../contracts/mining-projects.contracts';

vi.mock('../../../../config/firebase', () => ({
    auth: {
        currentUser: {
            getIdToken: vi.fn(async () => 'mock-id-token'),
        },
        authStateReady: vi.fn(async () => undefined),
    },
}));

import FaenaInstrumentoTab from '../FaenaInstrumentoTab';
import SecureCasThumbnail, {
    clearPrivateCasBlobCache,
    resolveCasVariantUrl,
} from '../../../common/SecureCasThumbnail';

const SHA_MAP = 'a'.repeat(64);
const SHA_PLAN = 'b'.repeat(64);
const SHA_PDF = 'c'.repeat(64);
const SHA_THUMB_MAP = 'd'.repeat(64);
const SHA_THUMB_PLAN = 'e'.repeat(64);

function buildSampleProject(overrides: Record<string, unknown> = {}): MiningProjectProfile {
    const base = {
        projectId: 'proj-serna-01',
        tenantId: 'tenant-test-01',
        projectName: 'Faena Los Andes Test',
        regulatoryStage: 'DECLARACION_MINERA',
        operationalStatus: 'ACTIVE',
        mineralTargets: ['Cu'],
        sernageomin: {
            resolutionNumber: 'RES-2026-044',
            resolutionDate: '2026-01-15',
            expiryDate: '2030-01-15',
            authorizedMonthlyTpm: 950,
            closurePlanType: 'EXEMPT_DM',
            closurePlanResolution: 'RES-PC-2026-012',
            closurePlanExpiryDate: '2030-01-15',
            resolutionCasSha256: SHA_PDF,
        },
        instrumentDigest: {
            instrumentCategory: 'DECLARACION_MINERA',
            resolutionNumber: 'RES-2026-044',
            resolutionDate: '2026-01-15',
            expiryDate: '2030-01-15',
            authorizedMonthlyTpm: 950,
            rolNacionalMinero: '01234-5678-9',
            surfaceHa: 45,
            concessionsCovered: [],
            closurePlanType: 'EXEMPT_DM',
            closurePlanResolution: 'RES-PC-2026-012',
            closurePlanExpiryDate: '2030-01-15',
            rcaNumber: 'RCA-101/2026',
            casSha256: SHA_PDF,
            downloadUrl: `/api/media/blob/tenant/tenant-test-01/${SHA_PDF}.pdf`,
            fileName: 'dm_resolucion_044.pdf',
            criticalFacts: [
                {
                    factId: 'fact-1',
                    section: 'UBICACION',
                    label: 'Sector polígono norte',
                    value: 'UTM 19S 345000E 6320000N',
                    severity: 'NOMINAL',
                    sourcePage: 3,
                    verbatimExcerpt: 'Polígono ubicado en sector norte.',
                    linkedMediaIds: ['media-map-1'],
                },
            ],
            extractedDeadlines: [],
            extractedMedia: [
                {
                    mediaId: 'media-map-1',
                    kind: 'LOCATION_MAP',
                    mediaClass: 'SITE_LOCATION_MAP',
                    caption: 'Mapa de ubicación sector norte',
                    sourcePage: 3,
                    casSha256: SHA_MAP,
                    downloadUrl: `/api/media/blob/tenant/tenant-test-01/${SHA_MAP}.webp`,
                    thumbDownloadUrl: `/api/media/blob/tenant/tenant-test-01/${SHA_THUMB_MAP}.webp`,
                    mimeType: 'image/webp',
                    originalBytes: 420000,
                    optimizedBytes: 84000,
                    savingsPct: 80,
                },
                {
                    mediaId: 'media-plan-2',
                    kind: 'PLAN_LAYOUT',
                    mediaClass: 'MINE_LAYOUT_PLAN',
                    caption: 'Plano general de labores',
                    sourcePage: 7,
                    casSha256: SHA_PLAN,
                    downloadUrl: `/api/media/blob/tenant/tenant-test-01/${SHA_PLAN}.webp`,
                    thumbDownloadUrl: `/api/media/blob/tenant/tenant-test-01/${SHA_THUMB_PLAN}.webp`,
                    mimeType: 'image/webp',
                    originalBytes: 510000,
                    optimizedBytes: 102000,
                    savingsPct: 80,
                },
            ],
            visualPagesFailed: [11, 14],
        },
        ...overrides,
    };

    return base as unknown as MiningProjectProfile;
}

describe('FaenaInstrumentoTab & SecureCasThumbnail — Evidencia visual On Demand', () => {
    const fetchMock = vi.fn();
    let blobCounter = 0;

    beforeEach(async () => {
        clearPrivateCasBlobCache();
        blobCounter = 0;
        fetchMock.mockReset();
        fetchMock.mockImplementation(async (url: string) => ({
            ok: true,
            status: 200,
            blob: async () => new Blob([`img-${url}`], { type: 'image/webp' }),
        }));
        vi.stubGlobal('fetch', fetchMock);
        vi.stubGlobal('URL', {
            ...URL,
            createObjectURL: vi.fn(() => `blob:mock-${++blobCounter}`),
            revokeObjectURL: vi.fn(),
        });
        await i18n.changeLanguage('es');
    });

    afterEach(() => {
        clearPrivateCasBlobCache();
        vi.unstubAllGlobals();
    });

    it('NO ejecuta fetch de imágenes al montar y descarga full solo al abrir lightbox (y 1 sola vez)', async () => {
        const project = buildSampleProject();
        const { container } = render(
            <I18nextProvider i18n={i18n}>
                <FaenaInstrumentoTab project={project} accountId="tenant-test-01" readOnly />
            </I18nextProvider>
        );

        // 0 descargas al montar
        expect(fetchMock).toHaveBeenCalledTimes(0);
        // 0 imágenes inline renderizadas
        expect(container.querySelectorAll('img')).toHaveLength(0);
        // Sin grilla vacía ni texto fallback de medios
        expect(screen.queryByText('[Información técnica no declarada en ficha]')).toBeNull();

        // Indicador discreto de páginas visuales fallidas (#C68346)
        const failedBadge = screen.getByTestId('visual-pages-failed-indicator');
        expect(failedBadge.textContent).toContain('2');
        expect(failedBadge.className).toContain('#C68346');

        // Botones planos con contador tabular junto al hecho y en DOCUMENTO FUENTE
        const factBtn = screen.getByTestId('fact-evidence-btn-fact-1');
        expect(factBtn.textContent).toContain('map');
        expect(factBtn.textContent).toContain('1');

        const docBtn = screen.getByTestId('doc-source-evidence-btn');
        expect(docBtn.textContent).toContain('collections');
        expect(docBtn.textContent).toContain('2');

        // Sin tokens prohibidos visibles (IA / AI / Gemini / CAS / HITL)
        const visibleText = container.textContent || '';
        expect(visibleText).not.toMatch(/\b(IA|AI|Gemini|CAS|HITL)\b/);

        // Abrir lightbox desde DOCUMENTO FUENTE
        fireEvent.click(docBtn);

        await waitFor(() => {
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });
        const firstUrl = String(fetchMock.mock.calls[0][0]);
        expect(firstUrl).toContain(`${SHA_MAP}.webp`);
        expect(firstUrl).not.toContain('variant=thumb');

        const dialog = screen.getByRole('dialog');
        expect(dialog).toBeInTheDocument();

        const img = await waitFor(() => {
            const el = dialog.querySelector('img');
            expect(el).not.toBeNull();
            return el as HTMLImageElement;
        });

        // object-contain + blindaje DOM estricto
        expect(img.className).toContain('object-contain');
        expect(img.className).not.toContain('object-cover');
        expect(img.getAttribute('draggable')).toBe('false');
        expect(img.className).toContain('pointer-events-none');
        expect(img.className).toContain('select-none');

        // Avanzar a la segunda imagen → descarga full solo entonces
        const nextBtn = screen.getByRole('button', { name: 'Imagen siguiente' });
        fireEvent.click(nextBtn);

        await waitFor(() => {
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });
        const secondUrl = String(fetchMock.mock.calls[1][0]);
        expect(secondUrl).toContain(`${SHA_PLAN}.webp`);
        expect(secondUrl).not.toContain('variant=thumb');

        // Retroceder a la primera imagen → caché hit, NO vuelve a llamar fetch
        const prevBtn = screen.getByRole('button', { name: 'Imagen anterior' });
        fireEvent.click(prevBtn);

        await waitFor(() => {
            expect(dialog.textContent).toContain('1/2');
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);

        // Cerrar con Escape y reabrir desde el hecho vinculado (solo 1 imagen vinculada)
        fireEvent.keyDown(window, { key: 'Escape' });
        expect(screen.queryByRole('dialog')).toBeNull();

        fireEvent.click(factBtn);
        const factDialog = screen.getByRole('dialog');
        expect(factDialog.textContent).toContain('1/1');
        expect(screen.queryByRole('button', { name: 'Imagen siguiente' })).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('NO renderiza sección de galería ni [Información técnica no declarada en ficha] cuando hay 0 imágenes', () => {
        const base = buildSampleProject();
        const project = {
            ...base,
            instrumentDigest: {
                ...base.instrumentDigest!,
                extractedMedia: [],
                visualPagesFailed: [],
            },
        } as unknown as MiningProjectProfile;

        const { container } = render(
            <I18nextProvider i18n={i18n}>
                <FaenaInstrumentoTab project={project} accountId="tenant-test-01" readOnly />
            </I18nextProvider>
        );

        expect(fetchMock).toHaveBeenCalledTimes(0);
        expect(container.querySelectorAll('img')).toHaveLength(0);
        expect(screen.queryByTestId('doc-source-evidence-btn')).toBeNull();
        expect(screen.queryByTestId('visual-pages-failed-indicator')).toBeNull();
        expect(screen.queryByText('PLANOS Y FOTOGRAFÍAS')).toBeNull();
        expect(screen.queryByText('[Información técnica no declarada en ficha]')).toBeNull();
    });

    it('SecureCasThumbnail respeta variant=thumb/medium/full/hd_cad, onDemandOnly y deferLoad', () => {
        expect(
            resolveCasVariantUrl(`/api/media/blob/tenant/t1/${SHA_MAP}.webp`, {
                variant: 'thumb',
            })
        ).toBe(`/api/media/blob/tenant/t1/${SHA_MAP}.webp?variant=thumb`);

        expect(
            resolveCasVariantUrl(`/api/media/blob/tenant/t1/${SHA_MAP}.webp`, {
                variant: 'thumb',
                thumbUrl: `/api/media/blob/tenant/t1/${SHA_THUMB_MAP}.webp`,
            })
        ).toBe(`/api/media/blob/tenant/t1/${SHA_THUMB_MAP}.webp`);

        expect(
            resolveCasVariantUrl(`/api/media/blob/tenant/t1/${SHA_MAP}.webp`, {
                variant: 'medium',
            })
        ).toBe(`/api/media/blob/tenant/t1/${SHA_MAP}.webp?variant=medium`);

        expect(
            resolveCasVariantUrl(`/api/media/blob/tenant/t1/${SHA_MAP}.webp?variant=thumb`, {
                variant: 'full',
            })
        ).toBe(`/api/media/blob/tenant/t1/${SHA_MAP}.webp?variant=full`);

        expect(
            resolveCasVariantUrl(`/api/media/blob/tenant/t1/${SHA_MAP}.webp`, {
                variant: 'hd_cad',
            })
        ).toBe(`/api/media/blob/tenant/t1/${SHA_MAP}.webp?variant=hd_cad`);

        expect(
            resolveCasVariantUrl(`/api/media/blob/tenant/t1/${SHA_MAP}.webp?variant=hd_cad`, {
                variant: 'full',
            })
        ).toBe(`/api/media/blob/tenant/t1/${SHA_MAP}.webp?variant=full`);

        render(
            <>
                <SecureCasThumbnail
                    src={`/api/media/blob/tenant/t1/${SHA_MAP}.webp`}
                    alt="On demand test"
                    tenantId="t1"
                    onDemandOnly
                />
                <SecureCasThumbnail
                    src={`/api/media/blob/tenant/t1/${SHA_PLAN}.webp`}
                    alt="Deferred test"
                    tenantId="t1"
                    deferLoad
                />
            </>
        );

        expect(fetchMock).toHaveBeenCalledTimes(0);
    });

    it('promueve lightbox de full a hd_cad al alcanzar zoom >= 2x con Accept AVIF/WebP y loading eager', async () => {
        const project = buildSampleProject();
        render(
            <I18nextProvider i18n={i18n}>
                <FaenaInstrumentoTab project={project} accountId="tenant-test-01" readOnly />
            </I18nextProvider>
        );

        expect(fetchMock).toHaveBeenCalledTimes(0);

        const docBtn = screen.getByTestId('doc-source-evidence-btn');
        fireEvent.click(docBtn);

        await waitFor(() => {
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        const firstCallUrl = String(fetchMock.mock.calls[0][0]);
        const firstCallHeaders = (fetchMock.mock.calls[0][1]?.headers || {}) as Record<
            string,
            string
        >;
        expect(firstCallUrl).toContain(`${SHA_MAP}.webp`);
        expect(firstCallUrl).not.toContain('variant=hd_cad');
        expect(firstCallUrl).not.toContain('variant=thumb');
        expect(firstCallHeaders['Accept']).toBe('image/avif,image/webp,*/*');

        const dialog = screen.getByRole('dialog');
        const img = await waitFor(() => {
            const el = dialog.querySelector('img');
            expect(el).not.toBeNull();
            return el as HTMLImageElement;
        });

        // Lightbox debe usar carga eager (nunca "lazy")
        expect(img.getAttribute('loading')).not.toBe('lazy');
        expect(img.getAttribute('loading')).toBe('eager');
        const initialSrc = img.getAttribute('src');

        const zoomInBtn = screen.getByRole('button', { name: 'Acercar zoom' });

        // 1.0x -> 1.5x: aún < 2x, no debe descargar hd_cad
        fireEvent.click(zoomInBtn);
        expect(dialog.textContent).toContain('150%');
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // 1.5x -> 2.0x: promueve a hd_cad
        fireEvent.click(zoomInBtn);
        expect(dialog.textContent).toContain('200%');

        await waitFor(() => {
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });

        const hdCallUrl = String(fetchMock.mock.calls[1][0]);
        const hdCallHeaders = (fetchMock.mock.calls[1][1]?.headers || {}) as Record<
            string,
            string
        >;
        expect(hdCallUrl).toContain(`${SHA_MAP}.webp`);
        expect(hdCallUrl).toContain('variant=hd_cad');
        expect(hdCallHeaders['Accept']).toBe('image/avif,image/webp,*/*');

        await waitFor(() => {
            expect(img.getAttribute('src')).not.toBe(initialSrc);
        });
        expect(img.getAttribute('loading')).toBe('eager');
        expect(img.className).toContain('object-contain');

        // Al alejar (2.0x -> 1.5x) conserva hd_cad sin volver a descargar ni parpadear
        const zoomOutBtn = screen.getByRole('button', { name: 'Alejar zoom' });
        fireEvent.click(zoomOutBtn);
        expect(dialog.textContent).toContain('150%');
        expect(fetchMock).toHaveBeenCalledTimes(2);

        // Al avanzar a la siguiente imagen reinicia zoom a 100% y pide full (no hd_cad)
        const nextBtn = screen.getByRole('button', { name: 'Imagen siguiente' });
        fireEvent.click(nextBtn);

        await waitFor(() => {
            expect(fetchMock).toHaveBeenCalledTimes(3);
        });
        const nextUrl = String(fetchMock.mock.calls[2][0]);
        expect(nextUrl).toContain(`${SHA_PLAN}.webp`);
        expect(nextUrl).not.toContain('variant=hd_cad');
    });

    it('mantiene imagen full visible sin parpadeo si hd_cad falla al hacer zoom >= 2x', async () => {
        fetchMock.mockImplementation(async (url: string) => {
            if (url.includes('variant=hd_cad')) {
                return { ok: false, status: 404 };
            }
            return {
                ok: true,
                status: 200,
                blob: async () => new Blob([`img-${url}`], { type: 'image/webp' }),
            };
        });

        const project = buildSampleProject();
        render(
            <I18nextProvider i18n={i18n}>
                <FaenaInstrumentoTab project={project} accountId="tenant-test-01" readOnly />
            </I18nextProvider>
        );

        fireEvent.click(screen.getByTestId('doc-source-evidence-btn'));
        const dialog = screen.getByRole('dialog');
        const img = await waitFor(() => {
            const el = dialog.querySelector('img');
            expect(el).not.toBeNull();
            return el as HTMLImageElement;
        });
        const fullSrc = img.getAttribute('src');

        const zoomInBtn = screen.getByRole('button', { name: 'Acercar zoom' });
        fireEvent.click(zoomInBtn);
        fireEvent.click(zoomInBtn);

        await waitFor(() => {
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });

        // La imagen full sigue montada y visible tras fallo de hd_cad
        const imgAfter = dialog.querySelector('img');
        expect(imgAfter).not.toBeNull();
        expect(imgAfter?.getAttribute('src')).toBe(fullSrc);
    });
});
