import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import SecureCasThumbnail, {
    buildTenantCasPdfUrl,
    fetchPrivateCasBlobUrl,
    resolveCasHref,
} from '../../common/SecureCasThumbnail';
import type {
    ComplianceAlert,
    ExtractedProjectMedia,
    MiningProjectProfile,
    PillarFinding,
} from '../../../contracts/mining-projects.contracts';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import {
    coalesceConcessionsCoveredDisplay,
    computeDaysUntilIso,
    deriveInstrumentExpiryLocal,
    formatCasTelemetry,
    formatIsoDatesInTextToChilean,
    formatIsoToChileanDate,
    isIsoDateExpired,
    isIssueStatusResolved,
    mergeAndFormatPillarIssues,
    resolveInstrumentCategory,
    type FaenaTab,
    type PdfJobProgressView,
} from './faenasFormTypes';
import { FaenaEmptyPillarState, FaenaSpecRow } from './FaenaSpecRow';

export interface FaenaInstrumentoTabProps {
    project: MiningProjectProfile;
    accountId: string;
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    readOnly?: boolean;
    uploading?: boolean;
    reprocessing?: boolean;
    onUploadInstrumentPdf?: (file: File) => Promise<void> | void;
    onReprocess?: () => Promise<void> | void;
    findings?: PillarFinding[];
    alerts?: ComplianceAlert[];
    focusedFindingId?: string | null;
    pdfJobProgress?: PdfJobProgressView | null;
    onRetryPdfJob?: (jobId: string) => void;
    onJumpToTab?: (tab: FaenaTab, findingId?: string | null) => void;
}

const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed shrink-0';

type ExtendedExtractedMedia = ExtractedProjectMedia & {
    thumbDownloadUrl?: string | null;
    mediaClass?: string | null;
    confidence?: number | null;
};

type ExtendedInstrumentDigest = NonNullable<MiningProjectProfile['instrumentDigest']> & {
    visualPagesFailed?: Array<number | string>;
    notificationDate?: string | null;
};

type ExtendedSernageominMetadata = NonNullable<MiningProjectProfile['sernageomin']> & {
    notificationDate?: string | null;
};

const FLAT_LIGHTBOX_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#F3F4F6] hover:text-[#00AEEF] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed';

function resolveEvidenceIcon(media: ExtendedExtractedMedia | null | undefined, count: number): string {
    if (count > 1) return 'collections';
    if (media?.kind === 'LOCATION_MAP' || media?.mediaClass === 'SITE_LOCATION_MAP') return 'map';
    return 'image';
}

export const FaenaInstrumentoTab: React.FC<FaenaInstrumentoTabProps> = ({
    project,
    accountId,
    legalDocuments = [],
    readOnly = false,
    uploading = false,
    reprocessing = false,
    onUploadInstrumentPdf,
    onReprocess,
    findings = [],
    alerts = [],
    focusedFindingId = null,
    pdfJobProgress = null,
    onRetryPdfJob,
}) => {
    const { t, i18n } = useTranslation();
    const numberLocale =
        i18n.language?.startsWith('en')
            ? 'en-US'
            : i18n.language?.startsWith('pt')
              ? 'pt-BR'
              : 'es-CL';
    const formatNum = (n: number) => n.toLocaleString(numberLocale);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const focusedRef = useRef<HTMLDivElement>(null);
    const [pdfError, setPdfError] = useState<string | null>(null);
    const [lightboxState, setLightboxState] = useState<{
        mediaIds: string[] | null;
        index: number;
    } | null>(null);
    const [zoomScale, setZoomScale] = useState<number>(1);
    const [hdPromotedKeys, setHdPromotedKeys] = useState<Record<string, boolean>>({});
    const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
    const dragStartRef = useRef<{ x: number; y: number; origX: number; origY: number } | null>(
        null
    );
    const [isDragging, setIsDragging] = useState(false);

    useEffect(() => {
        if (focusedFindingId && focusedRef.current) {
            focusedRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }, [focusedFindingId]);

    const instrumentCat = resolveInstrumentCategory(project);
    const digest = (project.instrumentDigest as ExtendedInstrumentDigest | null | undefined) || null;
    const serna =
        (project.sernageomin as ExtendedSernageominMetadata | null | undefined) || null;
    const effectiveResolution = digest?.resolutionNumber || serna?.resolutionNumber || null;
    const effectiveResDate = digest?.resolutionDate || serna?.resolutionDate || null;
    const effectiveNotificationDate = digest?.notificationDate || serna?.notificationDate || null;
    const effectiveArt21Date = digest?.art21NoticeDate || serna?.art21NoticeDate || null;
    const derivedExpiry = deriveInstrumentExpiryLocal({
        explicitExpiryDate: digest?.expiryDate || serna?.expiryDate,
        resolutionDate: effectiveResDate,
        notificationDate: effectiveNotificationDate,
        usefulLifeYears: digest?.usefulLifeYears,
    });
    const effectiveExpiry =
        digest?.expiryDate || serna?.expiryDate || derivedExpiry.expiryDate || null;
    const legalDoc =
        legalDocuments.find(
            (d) =>
                d.documentCategory === 'RES_SERNAGEOMIN_PM' ||
                d.documentCategory === 'RES_SERNAGEOMIN_DM'
        ) || null;

    const extractedMedia: ExtendedExtractedMedia[] =
        (digest?.extractedMedia as ExtendedExtractedMedia[] | undefined) || [];
    const visualPagesFailed = Array.isArray(digest?.visualPagesFailed)
        ? digest.visualPagesFailed
        : [];

    const resolveLinkedMedia = (linkedIds?: string[]): ExtendedExtractedMedia[] => {
        if (!Array.isArray(linkedIds) || linkedIds.length === 0 || extractedMedia.length === 0) {
            return [];
        }
        const byId = new Map<string, ExtendedExtractedMedia>();
        for (const item of extractedMedia) {
            if (item.mediaId && !byId.has(item.mediaId)) {
                byId.set(item.mediaId, item);
            }
        }
        const resolved: ExtendedExtractedMedia[] = [];
        const seen = new Set<string>();
        for (const id of linkedIds) {
            if (!id || seen.has(id)) continue;
            const found = byId.get(id);
            if (found) {
                seen.add(id);
                resolved.push(found);
            }
        }
        return resolved;
    };

    const activeLightboxList: ExtendedExtractedMedia[] = lightboxState
        ? lightboxState.mediaIds
            ? resolveLinkedMedia(lightboxState.mediaIds)
            : extractedMedia
        : [];
    const lightboxIdx = lightboxState ? lightboxState.index : null;
    const lightboxMedia =
        lightboxIdx !== null && lightboxIdx >= 0 && lightboxIdx < activeLightboxList.length
            ? activeLightboxList[lightboxIdx]
            : null;
    const lightboxMediaKey = lightboxMedia
        ? `${lightboxMedia.mediaId || lightboxMedia.casSha256 || lightboxMedia.downloadUrl}`
        : null;
    const lightboxVariant =
        lightboxMediaKey && (zoomScale >= 2 || hdPromotedKeys[lightboxMediaKey])
            ? 'hd_cad'
            : 'full';

    useEffect(() => {
        if (!lightboxState) {
            setHdPromotedKeys({});
            return;
        }
        if (lightboxMediaKey && zoomScale >= 2) {
            setHdPromotedKeys((prev) =>
                prev[lightboxMediaKey] ? prev : { ...prev, [lightboxMediaKey]: true }
            );
        }
    }, [lightboxState, lightboxMediaKey, zoomScale]);

    const resetZoomPan = () => {
        setZoomScale(1);
        setPanOffset({ x: 0, y: 0 });
        dragStartRef.current = null;
        setIsDragging(false);
    };

    const openLightboxAt = (index: number, scopedMediaIds?: string[]) => {
        resetZoomPan();
        setLightboxState({
            mediaIds: scopedMediaIds && scopedMediaIds.length > 0 ? scopedMediaIds : null,
            index,
        });
    };

    const closeLightbox = () => {
        setLightboxState(null);
        resetZoomPan();
    };

    const stepLightbox = (delta: number) => {
        if (activeLightboxList.length === 0 || !lightboxState) return;
        const nextIdx =
            (lightboxState.index + delta + activeLightboxList.length) % activeLightboxList.length;
        resetZoomPan();
        setLightboxState({ ...lightboxState, index: nextIdx });
    };

    useEffect(() => {
        if (!lightboxState) return;
        const listLen = activeLightboxList.length;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                setLightboxState(null);
                setZoomScale(1);
                setPanOffset({ x: 0, y: 0 });
            } else if (e.key === 'ArrowLeft' && listLen > 1) {
                setZoomScale(1);
                setPanOffset({ x: 0, y: 0 });
                setLightboxState((prev) =>
                    prev === null
                        ? null
                        : { ...prev, index: (prev.index - 1 + listLen) % listLen }
                );
            } else if (e.key === 'ArrowRight' && listLen > 1) {
                setZoomScale(1);
                setPanOffset({ x: 0, y: 0 });
                setLightboxState((prev) =>
                    prev === null ? null : { ...prev, index: (prev.index + 1) % listLen }
                );
            } else if (e.key === '+' || e.key === '=') {
                setZoomScale((s) => Math.min(4, Math.round((s + 0.5) * 10) / 10));
            } else if (e.key === '-') {
                setZoomScale((s) => {
                    const next = Math.max(1, Math.round((s - 0.5) * 10) / 10);
                    if (next === 1) setPanOffset({ x: 0, y: 0 });
                    return next;
                });
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [lightboxState, activeLightboxList.length]);

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || !onUploadInstrumentPdf) return;
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setPdfError(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setPdfError(null);
        void onUploadInstrumentPdf(file);
    };

    const triggerUpload = () => {
        fileInputRef.current?.click();
    };

    const undeclaredFallback = t('b2b_faenas.sites_empty');
    const isBusy = uploading || reprocessing;

    const pdfSha = digest?.casSha256 || serna?.resolutionCasSha256 || legalDoc?.casSha256 || null;
    const pdfUrl =
        digest?.downloadUrl ||
        (pdfSha ? buildTenantCasPdfUrl(accountId || project.tenantId, pdfSha) : null);
    const pdfFileName =
        digest?.fileName ||
        legalDoc?.originalFilename ||
        (pdfSha ? `${instrumentCat}_${pdfSha.slice(0, 8)}.pdf` : null);

    const optimizationLine = formatCasTelemetry(
        legalDoc?.originalBytes,
        legalDoc?.optimizedBytes,
        legalDoc?.savingsPct
    );

    const mergedIssues = mergeAndFormatPillarIssues(findings, alerts, {
        suppressInstrumentExpiryUnverified: Boolean(effectiveExpiry),
    });

    const jobPct =
        pdfJobProgress && pdfJobProgress.pagesTotal > 0
            ? Math.min(100, Math.round((pdfJobProgress.pagesDigested / pdfJobProgress.pagesTotal) * 100))
            : 0;
    const jobHasFailed = Boolean(pdfJobProgress && pdfJobProgress.pagesFailed > 0);

    const handleOpenPdf = async (page?: number) => {
        if (!pdfUrl) return;
        setPdfError(null);
        try {
            const isTenantPrivate = pdfUrl.includes('/api/media/blob/tenant/');
            const baseUrl = isTenantPrivate
                ? await fetchPrivateCasBlobUrl(pdfUrl, accountId || project.tenantId)
                : resolveCasHref(pdfUrl);
            const target =
                typeof page === 'number' && Number.isFinite(page) && page >= 1
                    ? `${baseUrl}#page=${Math.floor(page)}`
                    : baseUrl;
            window.open(target, '_blank', 'noopener,noreferrer');
        } catch {
            setPdfError(t('b2b_faenas.err_open_pdf'));
        }
    };

    const renderPageRefButton = (page: number) => {
        if (!pdfUrl) {
            return (
                <span className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                    {t('b2b_faenas.page_ref_short', { page })}
                </span>
            );
        }
        return (
            <button
                type="button"
                onClick={() => void handleOpenPdf(page)}
                title={t('b2b_faenas.open_pdf_page_aria', { page })}
                aria-label={t('b2b_faenas.open_pdf_page_aria', { page })}
                className="min-h-[48px] px-fib-8 bg-transparent border-0 outline-none font-mono text-data-dense tabular-nums text-[#0F172A] dark:text-[#F3F4F6] hover:text-[#C68346] dark:hover:text-[#00AEEF] inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors shrink-0"
            >
                <span className="material-symbols-outlined text-[18px] text-[#00AEEF]">
                    open_in_new
                </span>
                <span>{t('b2b_faenas.page_ref_short', { page })}</span>
            </button>
        );
    };

    const renderEvidenceButton = (
        items: ExtendedExtractedMedia[],
        scopedMediaIds?: string[],
        testId?: string
    ) => {
        if (items.length === 0) return null;
        const iconName = resolveEvidenceIcon(items[0], items.length);
        const label = t('b2b_faenas.open_evidence_aria', {
            count: items.length,
            defaultValue: `Abrir evidencia visual (${items.length})`,
        });
        return (
            <button
                type="button"
                data-testid={testId}
                onClick={() => openLightboxAt(0, scopedMediaIds)}
                title={label}
                aria-label={label}
                className="min-w-[48px] min-h-[48px] px-fib-8 bg-transparent border-0 outline-none font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6] hover:text-[#00AEEF] inline-flex items-center justify-center gap-[4px] cursor-pointer rounded-none shadow-none transition-colors shrink-0"
            >
                <span
                    aria-hidden="true"
                    className="material-symbols-outlined text-[20px] text-[#00AEEF]"
                >
                    {iconName}
                </span>
                <span>{items.length}</span>
            </button>
        );
    };

    const renderVisualPagesFailedBadge = () => {
        if (visualPagesFailed.length === 0) return null;
        return (
            <div
                data-testid="visual-pages-failed-indicator"
                className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-center gap-fib-8 font-mono text-data-dense tabular-nums text-[#0F172A] dark:text-[#F3F4F6]"
            >
                <span
                    aria-hidden="true"
                    className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0"
                >
                    warning
                </span>
                <span>
                    {t('b2b_faenas.visual_pages_failed_count', {
                        count: visualPagesFailed.length,
                        defaultValue: `${visualPagesFailed.length} pág. pendientes`,
                    })}
                </span>
            </div>
        );
    };

    const renderPdfJobProgress = () => {
        if (!pdfJobProgress || pdfJobProgress.pagesTotal <= 0) return null;
        return (
            <div className="space-y-fib-8 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                <div className="flex items-center justify-between gap-fib-8 font-mono text-data-dense tabular-nums">
                    <span className={jobHasFailed ? 'text-[#C68346] font-semibold' : 'text-[#475569] dark:text-[#94A3B8]'}>
                        {t('b2b_faenas.pdf_job_progress_label', {
                            digested: pdfJobProgress.pagesDigested,
                            total: pdfJobProgress.pagesTotal,
                            defaultValue: `${pdfJobProgress.pagesDigested}/${pdfJobProgress.pagesTotal} pág.`,
                        })}
                    </span>
                    {jobHasFailed && onRetryPdfJob && (
                        <button
                            type="button"
                            onClick={() => onRetryPdfJob(pdfJobProgress.jobId)}
                            title={t('b2b_faenas.pdf_job_retry_aria', {
                                defaultValue: 'Reintentar páginas pendientes',
                            })}
                            aria-label={t('b2b_faenas.pdf_job_retry_aria', {
                                defaultValue: 'Reintentar páginas pendientes',
                            })}
                            className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                        >
                            <span className="material-symbols-outlined text-[20px]">
                                refresh
                            </span>
                        </button>
                    )}
                </div>
                <M3LinearProgress
                    value={jobPct}
                    ariaLabel={t('b2b_faenas.pdf_job_progress_label', {
                        digested: pdfJobProgress.pagesDigested,
                        total: pdfJobProgress.pagesTotal,
                        defaultValue: `${pdfJobProgress.pagesDigested}/${pdfJobProgress.pagesTotal} pág.`,
                    })}
                />
            </div>
        );
    };

    const renderFindingsAside = () => {
        if (mergedIssues.length === 0) return null;
        return (
            <section className="space-y-fib-8">
                <header className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                    <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                        {t('b2b_faenas.sec_pillar_findings', {
                            defaultValue: 'HALLAZGOS Y ALERTAS',
                        })}
                    </h3>
                    <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                        {mergedIssues.length}
                    </span>
                </header>
                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                    {mergedIssues.map((issue) => {
                        const active = !isIssueStatusResolved(issue.status);
                        const isFocused = Boolean(
                            focusedFindingId && focusedFindingId === issue.id
                        );
                        const isCritical =
                            active && (issue.blocking || issue.severity === 'CRITICAL');
                        return (
                            <div
                                key={issue.id}
                                ref={isFocused ? focusedRef : undefined}
                                data-finding-id={issue.id}
                                className={cn(
                                    'pl-fib-13 py-fib-13 border-l-[3px] flex items-start justify-between gap-fib-8',
                                    isCritical
                                        ? 'border-l-[#C68346]'
                                        : active
                                          ? 'border-l-[#94A3B8]'
                                          : 'border-l-[#00AEEF]',
                                    isFocused && 'outline outline-1 outline-[#C68346]'
                                )}
                            >
                                <div className="min-w-0 flex items-start gap-fib-8">
                                    <span
                                        aria-hidden="true"
                                        className={cn(
                                            'material-symbols-outlined text-[18px] shrink-0 mt-[2px]',
                                            isCritical
                                                ? 'text-[#C68346]'
                                                : !active
                                                  ? 'text-[#00AEEF]'
                                                  : 'text-[#475569] dark:text-[#94A3B8]'
                                        )}
                                    >
                                        {!active ? 'verified' : isCritical ? 'warning' : 'info'}
                                    </span>
                                    <span className="font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6] break-words">
                                        {issue.title}
                                    </span>
                                </div>
                                {issue.sourcePage !== null && pdfUrl && renderPageRefButton(issue.sourcePage)}
                            </div>
                        );
                    })}
                </div>
            </section>
        );
    };

    const hiddenFileInput = !readOnly && onUploadInstrumentPdf && (
        <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf,.pdf"
            onChange={handleFileChange}
            className="hidden"
        />
    );

    const renderDocSourceHeader = () => (
        <header className="min-h-[48px] py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
            <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] truncate">
                {t('b2b_faenas.sec_instrument_pdf')}
            </h3>
            <div className="flex items-center gap-[4px] shrink-0">
                {pdfUrl && (
                    <button
                        type="button"
                        onClick={() => void handleOpenPdf()}
                        title={t('b2b_faenas.btn_open_pdf')}
                        aria-label={t('b2b_faenas.btn_open_pdf')}
                        className={cn(FLAT_ICON_BTN, 'text-[#00AEEF]')}
                    >
                        <span className="material-symbols-outlined text-[22px]">
                            picture_as_pdf
                        </span>
                    </button>
                )}
                {!readOnly && onUploadInstrumentPdf && (
                    <button
                        type="button"
                        disabled={isBusy}
                        onClick={triggerUpload}
                        title={t('b2b_faenas.btn_upload_instrument')}
                        aria-label={t('b2b_faenas.btn_upload_instrument')}
                        className={cn(FLAT_ICON_BTN, 'text-[#C68346]')}
                    >
                        <span className="material-symbols-outlined text-[22px]">
                            upload_file
                        </span>
                    </button>
                )}
                {!readOnly && onReprocess && pdfSha && (
                    <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void onReprocess()}
                        title={t('b2b_faenas.reprocess_cas_title', 'Reprocesar documentos')}
                        aria-label={t('b2b_faenas.reprocess_cas_title', 'Reprocesar documentos')}
                        className={FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[22px]">
                            refresh
                        </span>
                    </button>
                )}
            </div>
        </header>
    );

    // Caso 1: PROYECTO (ETAPA DE DISEÑO) — Split áureo 61.8% / 38.2%, cero upload_file duplicado
    if (instrumentCat === 'PROYECTO') {
        const targetLabel =
            project.designTargetInstrument === 'PEC'
                ? t('b2b_faenas.reg_opt_pec')
                : project.designTargetInstrument === 'DECLARACION_MINERA'
                  ? t('b2b_faenas.reg_opt_dm')
                  : null;

        return (
            <div className="flex flex-col lg:flex-row min-h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
                {hiddenFileInput}

                {/* 61.8% Protagonista: Especificación de Diseño */}
                <div className="w-full lg:w-[61.8%] min-w-0 px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                    <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                        <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                            {t('b2b_faenas.sec_instrument_design')}
                        </h2>
                    </header>

                    {isBusy && (
                        <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.reg_digesting')} />
                    )}

                    {pdfError && (
                        <div className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                            {pdfError}
                        </div>
                    )}

                    <div>
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_instrument')}
                            value={t('b2b_faenas.reg_opt_project')}
                        />
                        {targetLabel && (
                            <FaenaSpecRow
                                label={t('b2b_faenas.design_target_label')}
                                value={targetLabel}
                            />
                        )}
                        <FaenaSpecRow
                            label={t('b2b_faenas.field_status')}
                            value={t('b2b_faenas.design_stage_status')}
                        />
                    </div>
                </div>

                {/* 38.2% Panel Derecho: Documento Fuente único (sin upload_file duplicado) */}
                <aside className="w-full lg:w-[38.2%] min-w-0 border-t lg:border-t-0 lg:border-l border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                    <section className="space-y-fib-13">
                        {renderDocSourceHeader()}

                        <div className="space-y-[4px]">
                            <div className="font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6] break-all">
                                {pdfFileName || (
                                    <span className="text-[#64748B] dark:text-[#5A6072]">
                                        {t('core_common.pending_record', '[Pendiente de registro]')}
                                    </span>
                                )}
                            </div>
                            {optimizationLine && (
                                <div className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                                    {optimizationLine}
                                </div>
                            )}
                        </div>

                        {renderPdfJobProgress()}
                    </section>

                    {renderFindingsAside()}
                </aside>
            </div>
        );
    }

    // Caso 2: PEC o DECLARACIÓN MINERA (Macro-Layout Proporción Áurea 61.8% / 38.2%)
    const effectiveTpm = digest?.authorizedMonthlyTpm ?? serna?.authorizedMonthlyTpm ?? null;
    const isExpired =
        isIsoDateExpired(effectiveExpiry) || Boolean(project.instrumentSummary?.isExpired);
    const daysRemaining = computeDaysUntilIso(effectiveExpiry);
    const isExpiringSoon =
        !isExpired && daysRemaining !== null && daysRemaining >= 0 && daysRemaining <= 60;

    const effectiveRol = digest?.rolNacionalMinero?.trim() || null;
    const effectiveSurfaceHa =
        typeof digest?.surfaceHa === 'number' && digest.surfaceHa > 0 ? digest.surfaceHa : null;
    const concessionsCovered = coalesceConcessionsCoveredDisplay(
        Array.isArray(digest?.concessionsCovered) ? digest.concessionsCovered : []
    );
    const concessionsText =
        concessionsCovered.length > 0
            ? concessionsCovered
                  .map((c) => {
                      const bits = [
                          c.concessionName,
                          c.rolNacionalMinero
                              ? `${t('b2b_faenas.rol_prefix')} ${c.rolNacionalMinero}`
                              : null,
                          typeof c.surfaceHa === 'number' && c.surfaceHa > 0
                              ? `${formatNum(c.surfaceHa)} ${t('b2b_faenas.unit_ha')}`
                              : null,
                      ].filter(Boolean);
                      return bits.join(' · ');
                  })
                  .join(' | ')
            : null;
    const mineralTargetsText =
        Array.isArray(digest?.mineralTargets) && digest.mineralTargets.length > 0
            ? digest.mineralTargets.join(', ')
            : project.mineralTargets?.length
              ? project.mineralTargets.join(', ')
              : null;

    // Plan de Cierre Ley 20.551
    const effectiveClosureType =
        digest?.closurePlanType ||
        (serna?.closurePlanType && serna.closurePlanType !== 'PENDING'
            ? serna.closurePlanType
            : null) ||
        serna?.closurePlanType ||
        null;
    const effectiveClosureRes =
        digest?.closurePlanResolution?.trim() || serna?.closurePlanResolution?.trim() || null;
    const effectiveClosureResDate =
        digest?.closurePlanResolutionDate || serna?.closurePlanResolutionDate || null;
    const effectiveClosureExpiry =
        digest?.closurePlanExpiryDate || serna?.closurePlanExpiryDate || null;
    const effectiveClosureGuarantee =
        digest?.closurePlanFinancialGuaranteeClpOrUf?.trim() ||
        serna?.closurePlanFinancialGuaranteeClpOrUf?.trim() ||
        null;
    const effectiveClosureAuditDue =
        digest?.closurePlanAuditDueDate || serna?.closurePlanAuditDueDate || null;
    const isClosurePlanExpired = isIsoDateExpired(effectiveClosureExpiry);
    const closureExpiryFormatted =
        formatIsoToChileanDate(effectiveClosureExpiry) ||
        effectiveClosureExpiry?.slice(0, 10) ||
        null;
    const closureAuditDueFormatted =
        formatIsoToChileanDate(effectiveClosureAuditDue) ||
        effectiveClosureAuditDue?.slice(0, 10) ||
        null;

    const amendments =
        (Array.isArray(digest?.amendments) && digest.amendments.length > 0
            ? digest.amendments
            : serna?.amendments) || [];
    const extensions =
        (Array.isArray(digest?.extensions) && digest.extensions.length > 0
            ? digest.extensions
            : serna?.extensions) || [];

    const effectiveRca = digest?.rcaNumber?.trim() || serna?.rcaNumber?.trim() || null;
    const criticalFacts = digest?.criticalFacts || [];
    const deadlines = digest?.extractedDeadlines || [];

    const hasInstrumentData = Boolean(
        pdfSha ||
            effectiveResolution ||
            effectiveResDate ||
            effectiveExpiry ||
            effectiveTpm !== null ||
            effectiveClosureRes ||
            effectiveClosureExpiry ||
            effectiveClosureGuarantee ||
            effectiveClosureAuditDue ||
            amendments.length > 0 ||
            extensions.length > 0 ||
            criticalFacts.length > 0 ||
            extractedMedia.length > 0 ||
            visualPagesFailed.length > 0 ||
            deadlines.length > 0
    );

    const expiredDateFormatted =
        formatIsoToChileanDate(effectiveExpiry) || effectiveExpiry?.slice(0, 10) || '—';

    const instrumentDisplayLabel =
        instrumentCat === 'PEC' ? t('b2b_faenas.reg_opt_pec') : t('b2b_faenas.reg_opt_dm');

    // Fusionar motivos de excepción en 1 sola línea y añadir sufijo de inhabilitación una sola vez al final
    const exceptionParts: string[] = [];
    if (isExpired) {
        exceptionParts.push(
            t('b2b_faenas.instrument_expired_banner', { date: expiredDateFormatted })
        );
    } else if (isExpiringSoon && daysRemaining !== null) {
        exceptionParts.push(
            t('b2b_faenas.instrument_expiring_banner', {
                days: daysRemaining,
                date: expiredDateFormatted,
            })
        );
    }
    if (isClosurePlanExpired && closureExpiryFormatted) {
        exceptionParts.push(
            t('b2b_faenas.closure_plan_expired_banner', { date: closureExpiryFormatted })
        );
    }
    if (isExpired || isClosurePlanExpired) {
        exceptionParts.push(t('b2b_faenas.site_not_enabled_suffix'));
    }
    const singleExceptionLine = exceptionParts.length > 0 ? exceptionParts.join(' · ') : null;

    const completenessPct = !pdfSha
        ? 0
        : isExpired || isClosurePlanExpired
          ? 0
          : effectiveExpiry && effectiveResolution
            ? 100
            : 50;

    return (
        <div className="flex flex-col lg:flex-row min-h-full w-full bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
            {hiddenFileInput}

            {/* 61.8% Protagonista: Orden Tabular 01..03 (solo datos reales) */}
            <div className="w-full lg:w-[61.8%] min-w-0 px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                {isBusy && (
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.reg_digesting')} />
                )}

                {pdfError && (
                    <div className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                        {pdfError}
                    </div>
                )}

                {singleExceptionLine && (
                    <div
                        role="alert"
                        className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8"
                    >
                        <span
                            aria-hidden="true"
                            className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0"
                        >
                            warning
                        </span>
                        <span className="font-mono text-body-main font-bold uppercase tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                            {singleExceptionLine}
                        </span>
                    </div>
                )}

                {!hasInstrumentData ? (
                    <section className="space-y-fib-13">
                        <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                            <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                {t('b2b_faenas.sec_inst_block_01')}
                            </h2>
                        </header>
                        <FaenaEmptyPillarState
                            message={t('core_common.pending_record', '[Pendiente de registro]')}
                            readOnly
                        />
                    </section>
                ) : (
                    <>
                        {/* 01 · RESOLUCIÓN Y VIGENCIA */}
                        <section className="space-y-fib-8">
                            <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                    {t('b2b_faenas.sec_inst_block_01')}
                                </h2>
                                {pdfUrl && renderPageRefButton(1)}
                            </header>
                            <div>
                                <FaenaSpecRow
                                    label={t('b2b_faenas.field_instrument')}
                                    value={instrumentDisplayLabel}
                                />
                                {digest?.regulatorySubRegime && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_sub_regime')}
                                        value={digest.regulatorySubRegime}
                                    />
                                )}
                                {effectiveResolution && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_res_number')}
                                        value={effectiveResolution}
                                        copyable
                                    />
                                )}
                                {effectiveResDate && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_res_date')}
                                        value={
                                            formatIsoToChileanDate(effectiveResDate) ||
                                            effectiveResDate.slice(0, 10)
                                        }
                                    />
                                )}
                                {effectiveExpiry && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_permit_expiry')}
                                        value={
                                            formatIsoToChileanDate(effectiveExpiry) ||
                                            effectiveExpiry.slice(0, 10)
                                        }
                                        copyable
                                        exception={
                                            isExpired ? 'critical' : isExpiringSoon ? 'attention' : null
                                        }
                                    />
                                )}
                                {typeof digest?.usefulLifeYears === 'number' && (
                                    <FaenaSpecRow
                                        label={t('b2b_faenas.field_useful_life')}
                                        value={digest.usefulLifeYears}
                                    />
                                )}
                            </div>
                        </section>

                        {/* 02 · CAPACIDAD, ROL Y SUPERFICIE */}
                        {(effectiveTpm !== null ||
                            effectiveRol ||
                            effectiveSurfaceHa !== null ||
                            concessionsText ||
                            digest?.extractionMethod ||
                            mineralTargetsText) && (
                            <section className="space-y-fib-8">
                                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_faenas.sec_inst_block_02')}
                                    </h2>
                                </header>
                                <div>
                                    {effectiveTpm !== null && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_tpm')}
                                            value={`${formatNum(effectiveTpm)} ${t('b2b_faenas.unit_t_month')} · ${formatNum(effectiveTpm * 12)} ${t('b2b_faenas.unit_t_year')}`}
                                        />
                                    )}
                                    {effectiveRol && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.tenure_rol')}
                                            value={effectiveRol}
                                            copyable
                                        />
                                    )}
                                    {effectiveSurfaceHa !== null && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.tenure_surface')}
                                            value={`${formatNum(effectiveSurfaceHa)} ${t('b2b_faenas.unit_ha')}`}
                                        />
                                    )}
                                    {concessionsText && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_concessions_covered')}
                                            value={concessionsText}
                                            mono={false}
                                        />
                                    )}
                                    {digest?.extractionMethod && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_extraction_method')}
                                            value={digest.extractionMethod}
                                            mono={false}
                                        />
                                    )}
                                    {mineralTargetsText && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_mineral')}
                                            value={mineralTargetsText}
                                        />
                                    )}
                                </div>
                            </section>
                        )}

                        {/* 03 · PLAN DE CIERRE (LEY 20.551) Y AMBIENTAL */}
                        {(effectiveClosureType ||
                            effectiveClosureRes ||
                            effectiveClosureResDate ||
                            closureExpiryFormatted ||
                            effectiveClosureGuarantee ||
                            closureAuditDueFormatted ||
                            effectiveRca ||
                            effectiveArt21Date ||
                            digest?.executiveSummary) && (
                            <section className="space-y-fib-8">
                                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_faenas.sec_inst_block_03')}
                                    </h2>
                                </header>
                                <div>
                                    {effectiveClosureType && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_closure_plan')}
                                            value={t(`b2b_faenas.closure_${effectiveClosureType}`)}
                                        />
                                    )}
                                    {effectiveClosureRes && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_closure_plan_resolution')}
                                            value={effectiveClosureRes}
                                            copyable
                                            exception={isClosurePlanExpired ? 'critical' : null}
                                        />
                                    )}
                                    {effectiveClosureResDate && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_closure_plan_date')}
                                            value={
                                                formatIsoToChileanDate(effectiveClosureResDate) ||
                                                effectiveClosureResDate.slice(0, 10)
                                            }
                                        />
                                    )}
                                    {closureExpiryFormatted && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_closure_plan_expiry')}
                                            value={closureExpiryFormatted}
                                            copyable
                                            exception={isClosurePlanExpired ? 'critical' : null}
                                        />
                                    )}
                                    {effectiveClosureGuarantee && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_closure_guarantee')}
                                            value={effectiveClosureGuarantee}
                                        />
                                    )}
                                    {closureAuditDueFormatted && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_closure_audit_due')}
                                            value={closureAuditDueFormatted}
                                        />
                                    )}
                                    {effectiveRca && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_rca_sea')}
                                            value={effectiveRca}
                                            copyable
                                        />
                                    )}
                                    {effectiveArt21Date && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_art21_notice')}
                                            value={
                                                formatIsoToChileanDate(effectiveArt21Date) ||
                                                effectiveArt21Date.slice(0, 10)
                                            }
                                        />
                                    )}
                                    {digest?.executiveSummary && (
                                        <FaenaSpecRow
                                            label={t('b2b_faenas.field_executive_summary')}
                                            value={formatIsoDatesInTextToChilean(
                                                digest.executiveSummary
                                            )}
                                            mono={false}
                                        />
                                    )}
                                </div>
                            </section>
                        )}

                        {/* Modificaciones y Prórrogas (si existen) */}
                        {(amendments.length > 0 || extensions.length > 0) && (
                            <section className="space-y-fib-8">
                                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                    <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_faenas.sec_inst_amendments')}
                                    </h3>
                                    <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                        {amendments.length + extensions.length}
                                    </span>
                                </header>
                                <div>
                                    {amendments.map((am, idx) => {
                                        const headerBits = [
                                            t('b2b_faenas.field_amendment'),
                                            am.resolutionNumber
                                                ? `${t('b2b_faenas.field_resolution_prefix')} ${am.resolutionNumber}`
                                                : null,
                                            am.resolutionDate
                                                ? formatIsoToChileanDate(am.resolutionDate) ||
                                                  am.resolutionDate.slice(0, 10)
                                                : null,
                                        ]
                                            .filter(Boolean)
                                            .join(' · ');
                                        const valueBits = [
                                            am.summary
                                                ? formatIsoDatesInTextToChilean(am.summary)
                                                : null,
                                            am.newExpiryDate
                                                ? `${t('b2b_faenas.field_new_expiry')}: ${formatIsoToChileanDate(am.newExpiryDate) || am.newExpiryDate.slice(0, 10)}`
                                                : null,
                                            typeof am.newMonthlyTpm === 'number'
                                                ? `${t('b2b_faenas.field_new_tpm')}: ${formatNum(am.newMonthlyTpm)} ${t('b2b_faenas.unit_t_month')}`
                                                : null,
                                        ]
                                            .filter(Boolean)
                                            .join(' · ');
                                        return (
                                            <FaenaSpecRow
                                                key={`amend_${idx}_${am.resolutionNumber || ''}`}
                                                label={headerBits}
                                                value={valueBits}
                                                mono={false}
                                                fallback={undeclaredFallback}
                                                action={
                                                    typeof am.sourcePage === 'number' &&
                                                    am.sourcePage >= 1
                                                        ? renderPageRefButton(am.sourcePage)
                                                        : undefined
                                                }
                                            />
                                        );
                                    })}
                                    {extensions.map((ex, idx) => {
                                        const headerBits = [
                                            t('b2b_faenas.field_extension'),
                                            ex.resolutionNumber
                                                ? `${t('b2b_faenas.field_resolution_prefix')} ${ex.resolutionNumber}`
                                                : null,
                                        ]
                                            .filter(Boolean)
                                            .join(' · ');
                                        const valueBits = [
                                            ex.label
                                                ? formatIsoDatesInTextToChilean(ex.label)
                                                : null,
                                            ex.extendedUntilDate
                                                ? formatIsoToChileanDate(ex.extendedUntilDate) ||
                                                  ex.extendedUntilDate.slice(0, 10)
                                                : null,
                                        ]
                                            .filter(Boolean)
                                            .join(' · ');
                                        return (
                                            <FaenaSpecRow
                                                key={`ext_${idx}_${ex.resolutionNumber || ''}`}
                                                label={headerBits}
                                                value={valueBits}
                                                mono={false}
                                                fallback={undeclaredFallback}
                                                action={
                                                    typeof ex.sourcePage === 'number' &&
                                                    ex.sourcePage >= 1
                                                        ? renderPageRefButton(ex.sourcePage)
                                                        : undefined
                                                }
                                            />
                                        );
                                    })}
                                </div>
                            </section>
                        )}

                        {/* Hechos Dinámicos Extraídos (evidencia visual on demand vinculada) */}
                        {criticalFacts.length > 0 && (
                            <section className="space-y-fib-8">
                                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                                    <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                                        {t('b2b_faenas.sec_dynamic_facts')}
                                    </h3>
                                    <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                        {criticalFacts.length}
                                    </span>
                                </header>
                                <div>
                                    {criticalFacts.map((fact, idx) => {
                                        const linkedItems = resolveLinkedMedia(fact.linkedMediaIds);
                                        const linkedIds = linkedItems.map((m) => m.mediaId);
                                        return (
                                            <FaenaSpecRow
                                                key={fact.factId || `${fact.label}_${idx}`}
                                                label={`${fact.section} · ${fact.label}`}
                                                value={`${formatIsoDatesInTextToChilean(fact.editedValue || fact.value)}${fact.unit ? ` ${fact.unit}` : ''}`}
                                                fallback={undeclaredFallback}
                                                exception={
                                                    fact.severity === 'CRITICAL'
                                                        ? 'critical'
                                                        : fact.severity === 'ATTENTION'
                                                          ? 'attention'
                                                          : null
                                                }
                                                action={
                                                    <div className="flex items-center gap-fib-8 shrink-0">
                                                        {linkedItems.length > 0 &&
                                                            renderEvidenceButton(
                                                                linkedItems,
                                                                linkedIds,
                                                                `fact-evidence-btn-${fact.factId || idx}`
                                                            )}
                                                        {renderPageRefButton(fact.sourcePage)}
                                                    </div>
                                                }
                                            />
                                        );
                                    })}
                                </div>
                            </section>
                        )}
                    </>
                )}
            </div>

            {/* 38.2% Panel Derecho: Documento Fuente + Telemetría + Progreso + Evidencia On Demand + Hallazgos + Hitos */}
            <aside className="w-full lg:w-[38.2%] min-w-0 border-t lg:border-t-0 lg:border-l border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] px-fib-13 sm:px-fib-21 py-fib-21 space-y-fib-21">
                <section className="space-y-fib-13">
                    {renderDocSourceHeader()}

                    {isBusy ? (
                        <M3LinearProgress
                            indeterminate
                            ariaLabel={t('b2b_faenas.tab_sernageomin')}
                        />
                    ) : (
                        <M3LinearProgress
                            value={completenessPct}
                            ariaLabel={t('b2b_faenas.sec_instrument_pdf')}
                        />
                    )}

                    <div className="space-y-[4px]">
                        {pdfFileName ? (
                            <div className="font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6] break-all">
                                {pdfFileName}
                            </div>
                        ) : (
                            <div className="font-mono text-body-main text-[#64748B] dark:text-[#5A6072] select-none">
                                {t('core_common.pending_record', '[Pendiente de registro]')}
                            </div>
                        )}
                        {optimizationLine && (
                            <div className="font-mono text-data-dense tabular-nums text-[#475569] dark:text-[#94A3B8]">
                                {optimizationLine}
                            </div>
                        )}
                    </div>

                    {renderPdfJobProgress()}

                    {extractedMedia.length > 0 && (
                        <div className="pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <span className="font-mono text-data-dense uppercase tracking-wider text-[#475569] dark:text-[#94A3B8]">
                                {t('b2b_faenas.sec_instrument_media')}
                            </span>
                            {renderEvidenceButton(
                                extractedMedia,
                                undefined,
                                'doc-source-evidence-btn'
                            )}
                        </div>
                    )}

                    {renderVisualPagesFailedBadge()}
                </section>

                {renderFindingsAside()}

                <section className="space-y-fib-13">
                    <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                        <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                            {t('b2b_faenas.sec_deadlines')}
                        </h3>
                        <span className="font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                            {deadlines.length}
                        </span>
                    </header>

                    {deadlines.length === 0 ? (
                        <p className="py-fib-8 font-mono text-body-main text-[#64748B] dark:text-[#5A6072]">
                            {t('b2b_digest.no_deadlines')}
                        </p>
                    ) : (
                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                            {deadlines.map((dl, idx) => {
                                const days = computeDaysUntilIso(dl.dueDate);
                                const expired = days !== null && days < 0;
                                const soon = days !== null && days >= 0 && days <= 60;
                                const isAlert = expired || soon;
                                const dlDateCl =
                                    formatIsoToChileanDate(dl.dueDate) || dl.dueDate.slice(0, 10);
                                return (
                                    <div
                                        key={dl.deadlineId || `${dl.label}_${idx}`}
                                        className={cn(
                                            'pl-fib-13 py-fib-13 space-y-fib-8 border-l-[3px]',
                                            isAlert
                                                ? 'border-l-[#C68346]'
                                                : 'border-l-transparent'
                                        )}
                                    >
                                        <div className="flex items-center justify-between gap-fib-8">
                                            <span
                                                className={cn(
                                                    'font-mono text-body-main tabular-nums text-[#0F172A] dark:text-[#F3F4F6]',
                                                    isAlert && 'font-bold'
                                                )}
                                            >
                                                {dlDateCl}
                                            </span>
                                            {renderPageRefButton(dl.sourcePage)}
                                        </div>
                                        <div className="text-body-main font-sans text-[#0F172A] dark:text-[#F3F4F6]">
                                            {formatIsoDatesInTextToChilean(dl.label)}
                                        </div>
                                        {dl.consequence && (
                                            <div className="font-mono text-data-dense text-[#475569] dark:text-[#94A3B8]">
                                                {formatIsoDatesInTextToChilean(dl.consequence)}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </section>
            </aside>

            {/* Lightbox Plano Fullscreen (object-contain + blindaje DOM estricto) */}
            {lightboxMedia && lightboxIdx !== null && (
                <div
                    role="dialog"
                    aria-modal="true"
                    aria-label={lightboxMedia.caption}
                    onClick={closeLightbox}
                    className="fixed inset-0 z-[120] bg-[#000000]/95 flex flex-col select-none rounded-none shadow-none"
                >
                    <header
                        onClick={(e) => e.stopPropagation()}
                        className="min-h-[56px] px-fib-21 py-fib-8 border-b border-[#12151C] bg-[#000000] flex flex-wrap items-center justify-between gap-fib-13 shrink-0"
                    >
                        <div className="min-w-0 flex flex-wrap items-center gap-fib-13 font-mono tabular-nums">
                            <span className="text-data-dense font-bold uppercase text-[#C68346] shrink-0">
                                {t(
                                    `b2b_faenas.media_kind_${lightboxMedia.kind}`,
                                    lightboxMedia.kind
                                )}
                            </span>
                            <span className="text-body-main font-sans text-[#F3F4F6] truncate max-w-[38vw]">
                                {lightboxMedia.caption}
                            </span>
                            <span className="text-data-dense text-[#94A3B8] shrink-0">
                                {t('b2b_faenas.page_ref_short', {
                                    page: lightboxMedia.sourcePage,
                                })}{' '}
                                · {lightboxIdx + 1}/{activeLightboxList.length}
                            </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-fib-8 shrink-0">
                            {activeLightboxList.length > 1 && (
                                <>
                                    <button
                                        type="button"
                                        onClick={() => stepLightbox(-1)}
                                        title={t('b2b_faenas.lightbox_prev')}
                                        aria-label={t('b2b_faenas.lightbox_prev')}
                                        className={FLAT_LIGHTBOX_BTN}
                                    >
                                        <span className="material-symbols-outlined text-[24px]">
                                            chevron_left
                                        </span>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => stepLightbox(1)}
                                        title={t('b2b_faenas.lightbox_next')}
                                        aria-label={t('b2b_faenas.lightbox_next')}
                                        className={FLAT_LIGHTBOX_BTN}
                                    >
                                        <span className="material-symbols-outlined text-[24px]">
                                            chevron_right
                                        </span>
                                    </button>
                                </>
                            )}

                            <button
                                type="button"
                                onClick={() => {
                                    const next = Math.max(
                                        1,
                                        Math.round((zoomScale - 0.5) * 10) / 10
                                    );
                                    setZoomScale(next);
                                    if (next === 1) setPanOffset({ x: 0, y: 0 });
                                }}
                                disabled={zoomScale <= 1}
                                title={t('b2b_faenas.lightbox_zoom_out')}
                                aria-label={t('b2b_faenas.lightbox_zoom_out')}
                                className={FLAT_LIGHTBOX_BTN}
                            >
                                <span className="material-symbols-outlined text-[22px]">
                                    zoom_out
                                </span>
                            </button>

                            <button
                                type="button"
                                onClick={resetZoomPan}
                                title={t('b2b_faenas.lightbox_zoom_reset')}
                                aria-label={t('b2b_faenas.lightbox_zoom_reset')}
                                className="min-w-[48px] min-h-[48px] px-fib-8 bg-transparent border-0 outline-none font-mono text-data-dense font-bold text-[#F3F4F6] hover:text-[#00AEEF] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center tabular-nums"
                            >
                                {Math.round(zoomScale * 100)}%
                            </button>

                            <button
                                type="button"
                                onClick={() =>
                                    setZoomScale((s) =>
                                        Math.min(4, Math.round((s + 0.5) * 10) / 10)
                                    )
                                }
                                disabled={zoomScale >= 4}
                                title={t('b2b_faenas.lightbox_zoom_in')}
                                aria-label={t('b2b_faenas.lightbox_zoom_in')}
                                className={FLAT_LIGHTBOX_BTN}
                            >
                                <span className="material-symbols-outlined text-[22px]">
                                    zoom_in
                                </span>
                            </button>

                            {pdfUrl && (
                                <button
                                    type="button"
                                    onClick={() => void handleOpenPdf(lightboxMedia.sourcePage)}
                                    title={t('b2b_faenas.lightbox_open_pdf_page', {
                                        page: lightboxMedia.sourcePage,
                                    })}
                                    aria-label={t('b2b_faenas.lightbox_open_pdf_page', {
                                        page: lightboxMedia.sourcePage,
                                    })}
                                    className="min-h-[48px] px-fib-8 bg-transparent border-0 outline-none text-[#F3F4F6] hover:text-[#00AEEF] font-mono text-data-dense font-bold uppercase tabular-nums transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center gap-fib-8"
                                >
                                    <span className="material-symbols-outlined text-[20px] text-[#00AEEF]">
                                        picture_as_pdf
                                    </span>
                                    <span>
                                        {t('b2b_faenas.page_ref_short', {
                                            page: lightboxMedia.sourcePage,
                                        })}
                                    </span>
                                </button>
                            )}

                            <button
                                type="button"
                                onClick={closeLightbox}
                                title={t('b2b_faenas.lightbox_close')}
                                aria-label={t('b2b_faenas.lightbox_close')}
                                className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#F3F4F6] hover:text-[#C68346] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0"
                            >
                                <span className="material-symbols-outlined text-[24px]">
                                    close
                                </span>
                            </button>
                        </div>
                    </header>

                    <div
                        onClick={(e) => e.stopPropagation()}
                        onWheel={(e) => {
                            e.preventDefault();
                            const delta = e.deltaY < 0 ? 0.25 : -0.25;
                            setZoomScale((s) => {
                                const next = Math.min(
                                    4,
                                    Math.max(1, Math.round((s + delta) * 100) / 100)
                                );
                                if (next === 1) setPanOffset({ x: 0, y: 0 });
                                return next;
                            });
                        }}
                        onPointerDown={(e) => {
                            if (zoomScale <= 1) return;
                            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                            dragStartRef.current = {
                                x: e.clientX,
                                y: e.clientY,
                                origX: panOffset.x,
                                origY: panOffset.y,
                            };
                            setIsDragging(true);
                        }}
                        onPointerMove={(e) => {
                            if (!dragStartRef.current) return;
                            setPanOffset({
                                x:
                                    dragStartRef.current.origX +
                                    (e.clientX - dragStartRef.current.x),
                                y:
                                    dragStartRef.current.origY +
                                    (e.clientY - dragStartRef.current.y),
                            });
                        }}
                        onPointerUp={() => {
                            dragStartRef.current = null;
                            setIsDragging(false);
                        }}
                        onPointerCancel={() => {
                            dragStartRef.current = null;
                            setIsDragging(false);
                        }}
                        className={cn(
                            'flex-1 min-h-0 flex items-center justify-center p-fib-21 overflow-hidden relative',
                            zoomScale > 1
                                ? isDragging
                                    ? 'cursor-grabbing'
                                    : 'cursor-grab'
                                : 'cursor-default'
                        )}
                    >
                        <div
                            style={{
                                transform: `translate3d(${panOffset.x}px, ${panOffset.y}px, 0) scale(${zoomScale})`,
                                transition: isDragging ? 'none' : 'transform 120ms ease-out',
                            }}
                            className="w-full h-full max-w-6xl max-h-[82vh] flex items-center justify-center"
                        >
                            <SecureCasThumbnail
                                src={lightboxMedia.downloadUrl}
                                thumbUrl={lightboxMedia.thumbDownloadUrl}
                                variant={lightboxVariant}
                                eager
                                alt={lightboxMedia.caption}
                                tenantId={accountId || project.tenantId}
                                fallbackIcon="image"
                                className="w-full h-full border-0 bg-[#000000]"
                                imgClassName="w-full h-full object-contain"
                            />
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default FaenaInstrumentoTab;
