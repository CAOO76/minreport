import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import { ReportFieldRow } from '../../common/ReportBlockEditable';
import SecureCasThumbnail, {
    buildTenantCasPdfUrl,
    openPrivateCasDocument,
} from '../../common/SecureCasThumbnail';
import type {
    ExtractedProjectMedia,
    MiningProjectProfile,
} from '../../../contracts/mining-projects.contracts';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import {
    computeDaysUntilIso,
    FAENAS_FLAT_ICON_BTN,
    formatCasTelemetry,
    isIsoDateExpired,
    resolveInstrumentCategory,
} from './faenasFormTypes';

export interface FaenaInstrumentoTabProps {
    project: MiningProjectProfile;
    accountId: string;
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    readOnly?: boolean;
    uploading?: boolean;
    onUploadInstrumentPdf?: (file: File) => Promise<void> | void;
}

export const FaenaInstrumentoTab: React.FC<FaenaInstrumentoTabProps> = ({
    project,
    accountId,
    legalDocuments = [],
    readOnly = false,
    uploading = false,
    onUploadInstrumentPdf,
}) => {
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [pdfError, setPdfError] = useState<string | null>(null);
    const [lightboxMedia, setLightboxMedia] = useState<ExtractedProjectMedia | null>(null);

    useEffect(() => {
        if (!lightboxMedia) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setLightboxMedia(null);
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [lightboxMedia]);

    const instrumentCat = resolveInstrumentCategory(project);
    const digest = project.instrumentDigest || null;
    const serna = project.sernageomin;
    const legalDoc =
        legalDocuments.find(
            (d) =>
                d.documentCategory === 'RES_SERNAGEOMIN_PM' ||
                d.documentCategory === 'RES_SERNAGEOMIN_DM'
        ) || null;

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

    // Caso 1: PROYECTO (ETAPA DE DISEÑO)
    if (instrumentCat === 'PROYECTO') {
        const targetLabel = project.designTargetInstrument
            ? t(`b2b_faenas.tab_instrumento_${project.designTargetInstrument}`)
            : null;

        return (
            <div className="space-y-fib-21 rounded-none shadow-none">
                <header className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                    <h2 className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                        {t('b2b_faenas.sec_instrument_design')}
                    </h2>
                    {!readOnly && onUploadInstrumentPdf && (
                        <>
                            <input
                                ref={fileInputRef}
                                type="file"
                                accept="application/pdf,.pdf"
                                onChange={handleFileChange}
                                className="hidden"
                            />
                            <button
                                type="button"
                                disabled={uploading}
                                onClick={() => fileInputRef.current?.click()}
                                title={t('b2b_faenas.btn_upload_instrument')}
                                aria-label={t('b2b_faenas.btn_upload_instrument')}
                                className={cn(FAENAS_FLAT_ICON_BTN, 'text-[#C68346]')}
                            >
                                <span className="material-symbols-outlined text-[20px]">
                                    upload_file
                                </span>
                            </button>
                        </>
                    )}
                </header>

                {uploading && (
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.reg_digesting')} />
                )}

                {pdfError && (
                    <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]">
                        {pdfError}
                    </div>
                )}

                <div>
                    <ReportFieldRow
                        label={t('b2b_faenas.field_instrument')}
                        value={t('b2b_faenas.reg_opt_project')}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.design_target_label')}
                        value={targetLabel}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_status')}
                        value={t('b2b_faenas.design_pending_tag')}
                    />
                </div>
            </div>
        );
    }

    // Caso 2: PEC o DECLARACIÓN MINERA (Macro-Layout Proporción Áurea 61.8% / 38.2%)
    const pdfSha = digest?.casSha256 || serna?.resolutionCasSha256 || legalDoc?.casSha256 || null;
    const pdfUrl =
        digest?.downloadUrl ||
        (pdfSha ? buildTenantCasPdfUrl(accountId || project.tenantId, pdfSha) : null);
    const pdfFileName =
        digest?.fileName ||
        legalDoc?.originalFilename ||
        (pdfSha ? `${instrumentCat}_${pdfSha.slice(0, 8)}.pdf` : null);
    const pdfCasTrace = formatCasTelemetry(
        digest?.originalBytes ?? legalDoc?.originalBytes,
        digest?.optimizedBytes ?? legalDoc?.optimizedBytes,
        digest?.savingsPct ?? legalDoc?.savingsPct
    );

    const effectiveResolution = digest?.resolutionNumber || serna?.resolutionNumber || null;
    const effectiveResDate = digest?.resolutionDate || serna?.resolutionDate || null;
    const effectiveExpiry = digest?.expiryDate || serna?.expiryDate || null;
    const effectiveTpm = digest?.authorizedMonthlyTpm ?? serna?.authorizedMonthlyTpm ?? null;
    const isExpired = isIsoDateExpired(effectiveExpiry);

    const extractedMedia = digest?.extractedMedia || [];
    const criticalFacts = digest?.criticalFacts || [];
    const deadlines = digest?.extractedDeadlines || [];

    const handleOpenPdf = async () => {
        if (!pdfUrl) return;
        setPdfError(null);
        try {
            await openPrivateCasDocument(pdfUrl, accountId || project.tenantId);
        } catch {
            setPdfError(t('b2b_faenas.err_open_pdf'));
        }
    };

    return (
        <div className="space-y-fib-21 rounded-none shadow-none">
            {uploading && (
                <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.reg_digesting')} />
            )}

            {pdfError && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]">
                    {pdfError}
                </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-[61.8fr_38.2fr] gap-fib-21 items-start">
                {/* 61.8% Protagonista: Síntesis Ejecutiva + Galería WebP */}
                <div className="min-w-0 space-y-fib-34">
                    <section className="space-y-fib-13">
                        <header className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h2 className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_faenas.sec_instrument_summary')}
                            </h2>
                            {isExpired && (
                                <span className="inline-flex items-center gap-[4px] font-mono text-microcopy font-bold uppercase text-[#C68346]">
                                    <span className="material-symbols-outlined text-[16px]">
                                        warning
                                    </span>
                                    <span>{t('b2b_faenas.instrument_expired_alert')}</span>
                                </span>
                            )}
                        </header>

                        {isExpired && (
                            <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-center gap-fib-8 font-mono text-data-dense tabular-nums text-[#C68346]">
                                <span className="material-symbols-outlined text-[18px]">
                                    warning
                                </span>
                                <span>
                                    {t('b2b_faenas.instrument_expired_alert')} ·{' '}
                                    {effectiveExpiry?.slice(0, 10)}
                                </span>
                            </div>
                        )}

                        <div>
                            <ReportFieldRow
                                label={t('b2b_faenas.field_instrument')}
                                value={t(`b2b_faenas.tab_instrumento_${instrumentCat}`)}
                            />
                            {digest?.regulatorySubRegime && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_sub_regime')}
                                    value={digest.regulatorySubRegime}
                                />
                            )}
                            <ReportFieldRow
                                label={t('b2b_faenas.field_res_number')}
                                value={effectiveResolution}
                                copyable={Boolean(effectiveResolution)}
                            />
                            <ReportFieldRow
                                label={t('b2b_faenas.field_res_date')}
                                value={effectiveResDate ? effectiveResDate.slice(0, 10) : null}
                            />
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                <span className="text-microcopy font-mono uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] shrink-0">
                                    {t('b2b_faenas.field_permit_expiry')}
                                </span>
                                <span
                                    className={cn(
                                        'text-data-dense font-mono tabular-nums',
                                        isExpired
                                            ? 'text-[#C68346] font-bold'
                                            : effectiveExpiry
                                              ? 'text-[#0F172A] dark:text-[#F3F4F6] select-text'
                                              : 'text-[#94A3B8] dark:text-[#5A6072]'
                                    )}
                                >
                                    {effectiveExpiry
                                        ? effectiveExpiry.slice(0, 10)
                                        : t('b2b_faenas.sites_empty')}
                                </span>
                            </div>
                            <ReportFieldRow
                                label={t('b2b_faenas.field_tpm')}
                                value={
                                    effectiveTpm !== null
                                        ? `${effectiveTpm.toLocaleString('es-CL')} t/mes · ${(effectiveTpm * 12).toLocaleString('es-CL')} t/año`
                                        : null
                                }
                            />
                            {typeof digest?.usefulLifeYears === 'number' && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_useful_life')}
                                    value={digest.usefulLifeYears}
                                />
                            )}
                            {digest?.extractionMethod && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_extraction_method')}
                                    value={digest.extractionMethod}
                                    mono={false}
                                />
                            )}
                            {serna?.closurePlanType && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_closure_plan')}
                                    value={
                                        serna.closurePlanResolution
                                            ? `${t(`b2b_faenas.closure_${serna.closurePlanType}`)} · ${serna.closurePlanResolution}`
                                            : t(`b2b_faenas.closure_${serna.closurePlanType}`)
                                    }
                                />
                            )}
                            {serna?.rcaNumber && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_rca_sea')}
                                    value={serna.rcaNumber}
                                    copyable
                                />
                            )}
                            {digest?.executiveSummary && (
                                <ReportFieldRow
                                    label={t('b2b_faenas.field_executive_summary')}
                                    value={digest.executiveSummary}
                                    mono={false}
                                />
                            )}
                        </div>

                        {criticalFacts.length > 0 && (
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] pt-fib-8">
                                {criticalFacts.map((fact, idx) => (
                                    <div
                                        key={fact.factId || `${fact.label}_${idx}`}
                                        className={cn(
                                            'pl-fib-13 py-fib-8 border-l-[3px] flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8',
                                            fact.severity === 'CRITICAL'
                                                ? 'border-l-[#C68346]'
                                                : fact.severity === 'ATTENTION'
                                                  ? 'border-l-[#00AEEF]'
                                                  : 'border-l-transparent'
                                        )}
                                    >
                                        <span className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                            {fact.section} · {fact.label}
                                        </span>
                                        <div className="flex items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                                            <span className="text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                                {fact.editedValue || fact.value}
                                                {fact.unit ? ` ${fact.unit}` : ''}
                                            </span>
                                            <span className="text-microcopy text-[#94A3B8] dark:text-[#5A6072]">
                                                P.{fact.sourcePage}
                                            </span>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>

                    {/* Galería de Planos y Fotos Optimizados WebP */}
                    <section className="space-y-fib-13">
                        <header className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h3 className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_faenas.sec_instrument_media')}
                            </h3>
                            <span className="font-mono text-microcopy tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                {extractedMedia.length}
                            </span>
                        </header>

                        {extractedMedia.length === 0 ? (
                            <p className="py-fib-13 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                                {t('b2b_faenas.no_extracted_media')}
                            </p>
                        ) : (
                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-fib-13">
                                {extractedMedia.map((media) => {
                                    const mediaTrace = formatCasTelemetry(
                                        media.originalBytes,
                                        media.optimizedBytes,
                                        media.savingsPct
                                    );
                                    return (
                                        <button
                                            key={media.mediaId || media.casSha256}
                                            type="button"
                                            onClick={() => setLightboxMedia(media)}
                                            className="group text-left bg-transparent border border-[#E2E8F0] dark:border-[#12151C] hover:border-[#C68346] transition-colors cursor-pointer rounded-none shadow-none flex flex-col overflow-hidden"
                                        >
                                            <SecureCasThumbnail
                                                src={media.downloadUrl}
                                                alt={media.caption}
                                                tenantId={accountId || project.tenantId}
                                                fallbackIcon="image"
                                                className="w-full aspect-[4/3] border-0 border-b border-[#E2E8F0] dark:border-[#12151C]"
                                                imgClassName="w-full h-full object-cover"
                                            />
                                            <div className="p-fib-8 space-y-[4px]">
                                                <div className="flex items-center justify-between gap-[4px] font-mono text-microcopy uppercase tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                                    <span className="truncate">
                                                        {t(`b2b_faenas.media_kind_${media.kind}`, media.kind)}
                                                    </span>
                                                    <span className="shrink-0">
                                                        P.{media.sourcePage}
                                                    </span>
                                                </div>
                                                <div className="text-data-dense font-sans text-[#0F172A] dark:text-[#F3F4F6] line-clamp-2">
                                                    {media.caption}
                                                </div>
                                                {mediaTrace && (
                                                    <div className="font-mono text-[10px] tabular-nums text-[#475569] dark:text-[#8A93A6] truncate">
                                                        {mediaTrace}
                                                    </div>
                                                )}
                                            </div>
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </section>
                </div>

                {/* 38.2% Panel Derecho: PDF Fuente Único + Hitos con Fecha */}
                <aside className="min-w-0 space-y-fib-21">
                    <section className="space-y-fib-13">
                        <header className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h3 className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_faenas.sec_instrument_pdf')}
                            </h3>
                            <div className="flex items-center gap-[4px]">
                                {pdfUrl && (
                                    <button
                                        type="button"
                                        onClick={() => void handleOpenPdf()}
                                        title={t('b2b_faenas.btn_open_pdf')}
                                        aria-label={t('b2b_faenas.btn_open_pdf')}
                                        className={cn(FAENAS_FLAT_ICON_BTN, 'text-[#00AEEF]')}
                                    >
                                        <span className="material-symbols-outlined text-[20px]">
                                            picture_as_pdf
                                        </span>
                                    </button>
                                )}
                                {!readOnly && onUploadInstrumentPdf && (
                                    <>
                                        <input
                                            ref={fileInputRef}
                                            type="file"
                                            accept="application/pdf,.pdf"
                                            onChange={handleFileChange}
                                            className="hidden"
                                        />
                                        <button
                                            type="button"
                                            disabled={uploading}
                                            onClick={() => fileInputRef.current?.click()}
                                            title={t('b2b_faenas.btn_upload_instrument')}
                                            aria-label={t('b2b_faenas.btn_upload_instrument')}
                                            className={cn(FAENAS_FLAT_ICON_BTN, 'text-[#C68346]')}
                                        >
                                            <span className="material-symbols-outlined text-[20px]">
                                                upload_file
                                            </span>
                                        </button>
                                    </>
                                )}
                            </div>
                        </header>

                        <div className="space-y-[4px] font-mono text-data-dense tabular-nums">
                            <div className="text-[#0F172A] dark:text-[#F3F4F6] break-all">
                                {pdfFileName || t('b2b_faenas.sites_empty')}
                            </div>
                            {pdfCasTrace && (
                                <div className="text-microcopy text-[#475569] dark:text-[#8A93A6]">{pdfCasTrace}</div>
                            )}
                        </div>
                    </section>

                    <section className="space-y-fib-13">
                        <header className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                            <h3 className="font-mono text-microcopy uppercase tracking-wider text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_faenas.sec_deadlines')}
                            </h3>
                            <span className="font-mono text-microcopy tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                {deadlines.length}
                            </span>
                        </header>

                        {deadlines.length === 0 ? (
                            <p className="py-fib-8 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                                {t('b2b_digest.no_deadlines')}
                            </p>
                        ) : (
                            <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                                {deadlines.map((dl, idx) => {
                                    const days = computeDaysUntilIso(dl.dueDate);
                                    const expired = days !== null && days < 0;
                                    const soon = days !== null && days >= 0 && days <= 60;
                                    return (
                                        <div
                                            key={dl.deadlineId || `${dl.label}_${idx}`}
                                            className={cn(
                                                'pl-fib-13 py-fib-13 space-y-[4px] border-l-[3px]',
                                                expired || soon
                                                    ? 'border-l-[#C68346]'
                                                    : 'border-l-transparent'
                                            )}
                                        >
                                            <div className="flex items-center justify-between gap-fib-8 font-mono text-microcopy tabular-nums">
                                                <span className="text-[#475569] dark:text-[#8A93A6]">
                                                    P.{dl.sourcePage}
                                                </span>
                                                <span
                                                    className={cn(
                                                        expired || soon
                                                            ? 'text-[#C68346] font-bold'
                                                            : 'text-[#0F172A] dark:text-[#F3F4F6]'
                                                    )}
                                                >
                                                    {dl.dueDate.slice(0, 10)}
                                                </span>
                                            </div>
                                            <div className="text-data-dense font-sans text-[#0F172A] dark:text-[#F3F4F6]">
                                                {dl.label}
                                            </div>
                                            <div className="font-mono text-microcopy text-[#475569] dark:text-[#8A93A6]">
                                                {dl.consequence}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </section>
                </aside>
            </div>

            {/* Lightbox Plano Fullscreen (rounded-none, draggable={false}) */}
            {lightboxMedia && (
                <div
                    role="dialog"
                    aria-modal="true"
                    aria-label={lightboxMedia.caption}
                    onClick={() => setLightboxMedia(null)}
                    className="fixed inset-0 z-[120] bg-[#000000]/95 flex flex-col select-none rounded-none shadow-none"
                >
                    <header
                        onClick={(e) => e.stopPropagation()}
                        className="h-[55px] px-fib-21 border-b border-[#12151C] bg-[#000000] flex items-center justify-between gap-fib-13 shrink-0"
                    >
                        <div className="min-w-0 flex items-center gap-fib-13 font-mono tabular-nums">
                            <span className="text-microcopy uppercase text-[#C68346] shrink-0">
                                {t(
                                    `b2b_faenas.media_kind_${lightboxMedia.kind}`,
                                    lightboxMedia.kind
                                )}
                            </span>
                            <span className="text-data-dense font-sans text-[#F3F4F6] truncate">
                                {lightboxMedia.caption}
                            </span>
                            <span className="text-microcopy text-[#8A93A6] shrink-0">
                                {t('b2b_faenas.lightbox_page', {
                                    page: lightboxMedia.sourcePage,
                                })}
                            </span>
                            {formatCasTelemetry(
                                lightboxMedia.originalBytes,
                                lightboxMedia.optimizedBytes,
                                lightboxMedia.savingsPct
                            ) && (
                                <span className="hidden md:inline text-microcopy text-[#475569] dark:text-[#8A93A6] shrink-0">
                                    {formatCasTelemetry(
                                        lightboxMedia.originalBytes,
                                        lightboxMedia.optimizedBytes,
                                        lightboxMedia.savingsPct
                                    )}
                                </span>
                            )}
                        </div>
                        <button
                            type="button"
                            onClick={() => setLightboxMedia(null)}
                            title={t('b2b_faenas.lightbox_close')}
                            aria-label={t('b2b_faenas.lightbox_close')}
                            className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#8A93A6] hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0"
                        >
                            <span className="material-symbols-outlined text-[22px]">close</span>
                        </button>
                    </header>

                    <div
                        onClick={(e) => e.stopPropagation()}
                        className="flex-1 min-h-0 flex items-center justify-center p-fib-21"
                    >
                        <SecureCasThumbnail
                            src={lightboxMedia.downloadUrl}
                            alt={lightboxMedia.caption}
                            tenantId={accountId || project.tenantId}
                            fallbackIcon="image"
                            className="w-full h-full max-w-6xl max-h-[82vh] border border-[#12151C] bg-[#000000]"
                            imgClassName="w-full h-full object-contain"
                        />
                    </div>
                </div>
            )}
        </div>
    );
};

export default FaenaInstrumentoTab;
