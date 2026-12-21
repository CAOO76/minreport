import type { Request, Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    CLOUD_TASKS_ONLY_FAILED_WINDOWS_HEADER,
    executePdfIngestionWorkerTask,
    getPdfIngestionJob,
    markPdfIngestionTaskDedupCompleted,
    reassembleSpilledJobResult,
    releasePdfIngestionTaskDedupOnFailure,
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

export async function handlePdfIngestionWorkerRequest(
    req: Request,
    res: Response,
    deps?: {
        db?: any;
        executeTask?: typeof executePdfIngestionWorkerTask;
    }
): Promise<Response> {
    const taskNameHeader = req.headers['x-cloudtasks-taskname'];
    const taskName = typeof taskNameHeader === 'string' ? taskNameHeader.trim() : '';
    const retryHeader = req.headers['x-cloudtasks-taskretrycount'];
    const retryCount =
        typeof retryHeader === 'string' && /^\d+$/.test(retryHeader.trim())
            ? Number(retryHeader.trim())
            : 0;
    const effectiveDb = deps?.db ?? db;
    const runTask = deps?.executeTask ?? executePdfIngestionWorkerTask;

    try {
        const parsed = PdfIngestionWorkerTaskPayloadSchema.safeParse(req.body || {});
        if (!parsed.success) {
            return res.status(400).json({
                error: 'Payload de tarea de ingesta PDF inválido.',
                code: 'INVALID_PDF_WORKER_PAYLOAD',
            });
        }
        const rawWindowIndex = (req.body as any)?.windowIndex;
        const parsedWindowIndex =
            typeof rawWindowIndex === 'number' &&
            Number.isInteger(rawWindowIndex) &&
            rawWindowIndex >= 0 &&
            rawWindowIndex <= 10_000
                ? rawWindowIndex
                : undefined;

        const onlyFailedHeaderRaw =
            req.headers[CLOUD_TASKS_ONLY_FAILED_WINDOWS_HEADER.toLowerCase()];
        const onlyFailedFromHeader =
            typeof onlyFailedHeaderRaw === 'string' &&
            ['1', 'true', 'yes'].includes(onlyFailedHeaderRaw.trim().toLowerCase());
        const effectiveOnlyFailedWindows =
            parsed.data.onlyFailedWindows === true || onlyFailedFromHeader ? true : undefined;

        const job = await runTask(
            {
                ...parsed.data,
                ...(parsedWindowIndex !== undefined ? { windowIndex: parsedWindowIndex } : {}),
                ...(effectiveOnlyFailedWindows ? { onlyFailedWindows: true } : {}),
            },
            {
                db: effectiveDb,
                taskName: taskName || undefined,
                retryCount,
            }
        );

        if (job.status === 'FAILED') {
            await releasePdfIngestionTaskDedupOnFailure(taskName, effectiveDb);
            return res.status(503).json({
                success: false,
                retryable: true,
                jobId: job.jobId,
                status: job.status,
                pagesTotal: job.pagesTotal,
                pagesDigested: job.pagesDigested,
                pagesFailed: job.pagesFailed,
                failedWindowRanges: job.failedWindowRanges,
                truncatedCollections: job.truncatedCollections,
                error: job.error || 'PDF_INGESTION_TRANSIENT_FAILURE',
            });
        }

        await markPdfIngestionTaskDedupCompleted(taskName, effectiveDb);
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
        await releasePdfIngestionTaskDedupOnFailure(taskName, effectiveDb);
        const explicitStatus = typeof err?.statusCode === 'number' ? err.statusCode : undefined;
        if (explicitStatus && explicitStatus >= 400 && explicitStatus < 500) {
            return sendSafePdfExtractionError(res, 'internal/pdf-ingestion-worker', err);
        }
        console.error('[B2B-PROJECTS] internal/pdf-ingestion-worker retryable error:', err);
        return res.status(503).json({
            success: false,
            retryable: true,
            error: 'Fallo transitorio procesando documento PDF; se reintentará automáticamente.',
            code: 'PDF_INGESTION_RETRYABLE_ERROR',
        });
    }
}

export function registerPdfIngestionWorkerRoute(router: Router): void {
    router.post(
        '/internal/pdf-ingestion-worker',
        verifyPdfIngestionWorkerOidc,
        (req: Request, res: Response) => handlePdfIngestionWorkerRequest(req, res)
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

                const job = await getPdfIngestionJob(jobId, {
                    tenantId: resourceTenantId,
                    db,
                    includeSpilled: true,
                });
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
                    ...(job.extractionId ? { extractionId: job.extractionId } : {}),
                    ...(job.pillar ? { pillar: job.pillar } : {}),
                    ...(job.result ? { result: job.result, extraction: job.result } : {}),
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
                    includeSpilled: false,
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
                const rawJob =
                    retried.job ||
                    (await getPdfIngestionJob(jobId, {
                        tenantId: resourceTenantId,
                        db,
                        includeSpilled: true,
                    }));
                const resolvedResult =
                    rawJob?.result && rawJob.resultSpilledToSubcollections
                        ? await reassembleSpilledJobResult(db, rawJob)
                        : rawJob?.result ?? null;

                return res.status(202).json({
                    success: true,
                    jobId: retried.jobId,
                    retriedWindowsCount: retried.retriedWindowsCount,
                    status: retried.status,
                    pagesTotal: rawJob?.pagesTotal ?? existingJob.pagesTotal,
                    pagesDigested: rawJob?.pagesDigested ?? existingJob.pagesDigested,
                    pagesFailed: rawJob?.pagesFailed ?? existingJob.pagesFailed,
                    failedWindowRanges: rawJob?.failedWindowRanges || [],
                    truncatedCollections: rawJob?.truncatedCollections || [],
                    ...(rawJob?.extractionId ? { extractionId: rawJob.extractionId } : {}),
                    ...(rawJob?.pillar ? { pillar: rawJob.pillar } : {}),
                    ...(resolvedResult ? { result: resolvedResult, extraction: resolvedResult } : {}),
                });
            } catch (err: any) {
                return sendSafePdfExtractionError(res, 'projects/pdf-jobs/retry', err);
            }
        }
    );
}
