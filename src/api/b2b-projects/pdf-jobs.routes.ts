import type { Request, Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    executePdfIngestionWorkerTask,
    getPdfIngestionJob,
    retryFailedWindows,
    verifyPdfIngestionWorkerOidc,
} from '../../core/mining/pdf-ingestion/PdfIngestionJobService';
import { aiRateLimiter } from '../../middleware/rateLimiter';
import {
    PdfIngestionWorkerTaskPayloadSchema,
    requireContractualAdmin,
    RetryPdfJobPayloadSchema,
    sendSafePdfExtractionError,
    type B2BScopedRequest,
} from './project-context';

/**
 * Rutas de ingesta PDF asíncrona:
 * - Worker interno OIDC (`POST /internal/pdf-ingestion-worker`) — DEBE montarse ANTES de `requireAuth`.
 * - Consulta y reintento selectivo de ventanas fallidas (`GET/POST /projects/:projectId/pdf-jobs/:jobId`).
 */

export function registerPdfIngestionWorkerRoute(router: Router): void {
    router.post(
        '/internal/pdf-ingestion-worker',
        verifyPdfIngestionWorkerOidc,
        async (req: Request, res: Response) => {
            try {
                const parsed = PdfIngestionWorkerTaskPayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload de tarea de ingesta PDF inválido.',
                        code: 'INVALID_PDF_WORKER_PAYLOAD',
                    });
                }
                const job = await executePdfIngestionWorkerTask(parsed.data, { db });
                return res.status(200).json({
                    success: true,
                    jobId: job.jobId,
                    status: job.status,
                    pagesTotal: job.pagesTotal,
                    pagesDigested: job.pagesDigested,
                    pagesFailed: job.pagesFailed,
                    failedWindowRanges: job.failedWindowRanges,
                    truncatedCollections: job.truncatedCollections,
                });
            } catch (err: any) {
                return sendSafePdfExtractionError(res, 'internal/pdf-ingestion-worker', err);
            }
        }
    );
}

export function registerPdfJobRoutes(router: Router): void {
    /**
     * GET /api/b2b/projects/:projectId/pdf-jobs/:jobId
     * Consulta progreso y resultado de un job de ingesta PDF (`pagesTotal/pagesDigested/pagesFailed`).
     */
    router.get(
        '/projects/:projectId/pdf-jobs/:jobId',
        requireContractualAdmin,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const jobId = String(req.params.jobId || '').trim();
                if (!projectId || !jobId || jobId.length > 160) {
                    return res.status(400).json({ error: 'projectId y jobId válidos requeridos.' });
                }

                const projectSnap = await db.collection('project_profiles').doc(projectId).get();
                if (!projectSnap.exists) {
                    return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
                }
                const projectData = projectSnap.data() || {};
                const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
                if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                    return res.status(403).json({ error: 'Acceso denegado.' });
                }

                const job = await getPdfIngestionJob(jobId, { tenantId: resourceTenantId, db });
                if (!job || (job.projectId && job.projectId !== projectId)) {
                    return res.status(404).json({
                        error: 'Trabajo de procesamiento PDF no encontrado.',
                        code: 'PDF_JOB_NOT_FOUND',
                    });
                }

                return res.status(200).json({
                    success: true,
                    jobId: job.jobId,
                    projectId: job.projectId || projectId,
                    status: job.status,
                    pagesTotal: job.pagesTotal,
                    pagesDigested: job.pagesDigested,
                    pagesFailed: job.pagesFailed,
                    failedWindowRanges: job.failedWindowRanges || [],
                    truncatedCollections: job.truncatedCollections || [],
                    windows: job.windows || [],
                    ...(job.result ? { result: job.result } : {}),
                    ...(job.resultSpilledToSubcollections
                        ? { resultSpilledToSubcollections: job.resultSpilledToSubcollections }
                        : {}),
                    createdAt: job.createdAt,
                    updatedAt: job.updatedAt,
                    completedAt: job.completedAt ?? null,
                });
            } catch (err: any) {
                return sendSafePdfExtractionError(res, 'projects/pdf-jobs/get', err);
            }
        }
    );

    /**
     * POST /api/b2b/projects/:projectId/pdf-jobs/:jobId/retry
     * Reintenta selectivamente únicamente las ventanas fallidas de un job PDF.
     */
    router.post(
        '/projects/:projectId/pdf-jobs/:jobId/retry',
        requireContractualAdmin,
        aiRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const projectId = String(req.params.projectId || '').trim();
                const jobId = String(req.params.jobId || '').trim();
                if (!projectId || !jobId || jobId.length > 160) {
                    return res.status(400).json({ error: 'projectId y jobId válidos requeridos.' });
                }
                const parsedBody = RetryPdfJobPayloadSchema.safeParse(req.body || {});
                if (!parsedBody.success) {
                    return res.status(400).json({
                        error: 'Parámetros de reintento inválidos.',
                        details: parsedBody.error.format(),
                    });
                }

                const projectSnap = await db.collection('project_profiles').doc(projectId).get();
                if (!projectSnap.exists) {
                    return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
                }
                const projectData = projectSnap.data() || {};
                const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
                if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                    return res.status(403).json({ error: 'Acceso denegado.' });
                }

                const existingJob = await getPdfIngestionJob(jobId, {
                    tenantId: resourceTenantId,
                    db,
                });
                if (!existingJob || (existingJob.projectId && existingJob.projectId !== projectId)) {
                    return res.status(404).json({
                        error: 'Trabajo de procesamiento PDF no encontrado.',
                        code: 'PDF_JOB_NOT_FOUND',
                    });
                }

                const retried = await retryFailedWindows(jobId, {
                    tenantId: resourceTenantId,
                    db,
                    runSync: parsedBody.data.runSync,
                });
                const job = retried.job || (await getPdfIngestionJob(jobId, { tenantId: resourceTenantId, db }));

                return res.status(202).json({
                    success: true,
                    jobId: retried.jobId,
                    retriedWindowsCount: retried.retriedWindowsCount,
                    status: retried.status,
                    pagesTotal: job?.pagesTotal ?? existingJob.pagesTotal,
                    pagesDigested: job?.pagesDigested ?? existingJob.pagesDigested,
                    pagesFailed: job?.pagesFailed ?? existingJob.pagesFailed,
                    failedWindowRanges: job?.failedWindowRanges || [],
                    truncatedCollections: job?.truncatedCollections || [],
                    ...(job?.result ? { result: job.result } : {}),
                });
            } catch (err: any) {
                return sendSafePdfExtractionError(res, 'projects/pdf-jobs/retry', err);
            }
        }
    );
}
