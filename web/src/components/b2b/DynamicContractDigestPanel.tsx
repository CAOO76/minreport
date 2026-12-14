import React, { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import M3LinearProgress from '../common/M3LinearProgress';
import AdminStepUpOtpModal, { type AdminStepUpOtpConfirmResult } from './AdminStepUpOtpModal';
import type { HitlComparisonDiffItem } from '../common/HitlConfirmModal';
import type { MediaAccessTier } from '../../contracts/media.contracts';
import type {
    DynamicContractDigest,
    DynamicContractFact,
    DynamicExtractedDeadline,
    MiningDocumentCategory,
} from '../../contracts/mining-projects.contracts';
import {
    b2bProjectsService,
    formatBytesCompact,
    type DocumentExtractionResponse,
    type LegalPdfCasUploadResult,
} from '../../services/b2bProjectsService';

export interface DynamicContractDigestPanelProps {
    projectId: string;
    accountId?: string;
    hintCategory?: MiningDocumentCategory;
    accessTier?: MediaAccessTier;
    onCommitted?: (digest?: DynamicContractDigest) => void | Promise<void>;
    className?: string;
}

export const DynamicContractDigestPanel: React.FC<DynamicContractDigestPanelProps> = ({
    projectId,
    accountId,
    hintCategory,
    accessTier = 'CONTRACTUAL_PRIVATE',
    onCommitted,
    className,
}) => {
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);

    const [dragging, setDragging] = useState(false);
    const [stage, setStage] = useState<'IDLE' | 'DIGESTING' | 'EXTRACTING' | 'READY'>('IDLE');
    const [casUpload, setCasUpload] = useState<LegalPdfCasUploadResult | null>(null);
    const [extraction, setExtraction] = useState<DocumentExtractionResponse | null>(null);
    const [selectedFactKeys, setSelectedFactKeys] = useState<Record<string, boolean>>({});
    const [selectedDeadlineKeys, setSelectedDeadlineKeys] = useState<Record<string, boolean>>({});
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [successMsg, setSuccessMsg] = useState<string | null>(null);
    const [stepUpOpen, setStepUpOpen] = useState(false);
    const [committing, setCommitting] = useState(false);

    const digest: DynamicContractDigest | null = useMemo(() => {
        if (!extraction) return null;
        if (extraction.digest) return extraction.digest;
        if (extraction.proposedFields && extraction.proposedFields.length > 0 && casUpload) {
            const combinedFlags = [
                ...(extraction.crossCheckFlags || []),
                ...(extraction.deterministicValidations?.crossCheckFlags || []),
                ...(extraction.deterministicValidations?.tenureFlags || []).map((tf) => ({
                    flagCode: tf.code,
                    severity: tf.severity,
                    message: tf.message,
                })),
            ];
            return {
                documentCategory: extraction.documentCategory,
                buyerEntityName: extraction.summaryTitle || extraction.documentCategory,
                modality: extraction.mode || 'LEGAL_REGULATORY_KYC',
                criticalFacts: extraction.proposedFields.map((pf, idx) => ({
                    factId: pf.fieldPath || `pf_${idx}`,
                    section: pf.section || extraction.documentCategory,
                    label:
                        pf.label ||
                        pf.fieldPath ||
                        pf.field ||
                        t('b2b_digest.field_fallback', { index: idx + 1 }),
                    value: pf.value || pf.suggested || '',
                    unit: pf.unit,
                    severity: pf.severity || 'NOMINAL',
                    sourcePage: pf.sourcePage || 1,
                    verbatimExcerpt: pf.verbatimExcerpt || pf.value || pf.suggested || '',
                    confidence: typeof pf.confidence === 'number' ? pf.confidence : 0.85,
                })),
                extractedDeadlines: extraction.extractedDeadlines || [],
                crossCheckFlags: combinedFlags,
                casSha256: casUpload.sha256,
                originalFilename: casUpload.filename,
                originalBytes: casUpload.originalBytes,
                optimizedBytes: casUpload.optimizedBytes,
                savingsPct: casUpload.savingsPct,
                accessTier,
                hitlConfirmed: false,
            };
        }
        return null;
    }, [extraction, casUpload, accessTier]);

    const groupedFacts = useMemo(() => {
        if (!digest) return [];
        const groups = new Map<string, Array<{ fact: DynamicContractFact; key: string }>>();
        digest.criticalFacts.forEach((fact, idx) => {
            const key = fact.factId || `${fact.section}::${fact.label}::${idx}`;
            const section = fact.section || digest.documentCategory;
            const arr = groups.get(section) || [];
            arr.push({ fact, key });
            groups.set(section, arr);
        });
        return Array.from(groups.entries());
    }, [digest]);

    const processPdfFile = async (file: File) => {
        const lower = file.name.toLowerCase();
        if (file.type !== 'application/pdf' && !lower.endsWith('.pdf')) {
            setErrorMsg(t('b2b_digest.err_pdf_only'));
            return;
        }
        setErrorMsg(null);
        setSuccessMsg(null);
        setExtraction(null);
        setCasUpload(null);
        setStage('DIGESTING');

        try {
            const uploaded = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                accountId,
                projectId,
                accessTier,
            });
            setCasUpload(uploaded);
            setStage('EXTRACTING');

            const extracted = await b2bProjectsService.extractProjectDocument(
                projectId,
                {
                    casSha256: uploaded.sha256,
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    hintCategory,
                    accessTier,
                },
                accountId
            );

            setExtraction(extracted);

            const factsInit: Record<string, boolean> = {};
            const factsSource = extracted.digest?.criticalFacts || [];
            factsSource.forEach((f, idx) => {
                factsInit[f.factId || `${f.section}::${f.label}::${idx}`] = true;
            });
            if (factsSource.length === 0 && extracted.proposedFields) {
                extracted.proposedFields.forEach((_pf, idx) => {
                    factsInit[`pf_${idx}`] = true;
                });
            }
            setSelectedFactKeys(factsInit);

            const dlInit: Record<string, boolean> = {};
            (extracted.digest?.extractedDeadlines || []).forEach((d, idx) => {
                dlInit[d.deadlineId || `${d.label}::${d.dueDate}::${idx}`] = true;
            });
            setSelectedDeadlineKeys(dlInit);
            setStage('READY');
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_digest.err_extract'));
            setStage('IDLE');
        }
    };

    const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
        e.preventDefault();
        setDragging(false);
        const file = e.dataTransfer.files?.[0];
        if (file) void processPdfFile(file);
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (file) void processPdfFile(file);
        e.target.value = '';
    };

    const selectedFacts: DynamicContractFact[] = useMemo(() => {
        if (!digest) return [];
        return digest.criticalFacts
            .filter((fact, idx) => {
                const key = fact.factId || `${fact.section}::${fact.label}::${idx}`;
                return selectedFactKeys[key] !== false;
            })
            .map((fact) => ({ ...fact, hitlApproved: true }));
    }, [digest, selectedFactKeys]);

    const selectedDeadlines: DynamicExtractedDeadline[] = useMemo(() => {
        if (!digest) return [];
        return digest.extractedDeadlines
            .filter((dl, idx) => {
                const key = dl.deadlineId || `${dl.label}::${dl.dueDate}::${idx}`;
                return selectedDeadlineKeys[key] !== false;
            })
            .map((dl) => ({ ...dl, hitlApproved: true }));
    }, [digest, selectedDeadlineKeys]);

    const commitPayloadBase = useMemo(() => {
        if (!digest || !casUpload) return null;
        const baseDigest: DynamicContractDigest = {
            ...digest,
            projectId,
            criticalFacts: selectedFacts,
            extractedDeadlines: selectedDeadlines,
            hitlConfirmed: true,
        };
        return {
            documentCategory: digest.documentCategory,
            accessTier,
            casSha256: casUpload.sha256,
            originalFilename: casUpload.filename,
            originalBytes: casUpload.originalBytes,
            optimizedBytes: casUpload.optimizedBytes,
            savingsPct: casUpload.savingsPct,
            digest: baseDigest,
            approvedFacts: selectedFacts,
            approvedDeadlines: selectedDeadlines,
            ...(extraction?.structuredProposal
                ? { approvedStructuredPatch: extraction.structuredProposal }
                : {}),
        };
    }, [
        projectId,
        digest,
        casUpload,
        accessTier,
        selectedFacts,
        selectedDeadlines,
        extraction?.structuredProposal,
    ]);

    const modalComparisonDiff: HitlComparisonDiffItem[] = useMemo(() => {
        if (!digest) return [];
        const factDiffs: HitlComparisonDiffItem[] = selectedFacts.map((f, idx) => ({
            id: f.factId || `fact_${idx}`,
            field: `${f.section} · ${f.label}`,
            current: t('b2b_digest.pending_value'),
            suggested: f.unit ? `${f.value} ${f.unit}` : f.value,
            sourcePage: f.sourcePage,
            confidence: f.confidence,
            severity: f.severity,
        }));
        const deadlineDiffs: HitlComparisonDiffItem[] = selectedDeadlines.map((dl, idx) => ({
            id: dl.deadlineId || `deadline_${idx}`,
            field: `${t('b2b_digest.deadline_prefix')} · ${dl.label}`,
            current: t('b2b_digest.pending_value'),
            suggested: `${dl.dueDate} · ${t('b2b_digest.deadline_meta', {
                days: dl.leadAlertDays,
                page: dl.sourcePage,
            })}`,
            sourcePage: dl.sourcePage,
            severity: 'CRITICAL',
        }));
        return [...factDiffs, ...deadlineDiffs];
    }, [digest, selectedFacts, selectedDeadlines, t]);

    const handleConfirmedCommit = async (res: AdminStepUpOtpConfirmResult) => {
        if (!commitPayloadBase) return;
        setCommitting(true);
        setErrorMsg(null);
        try {
            const finalDigest: DynamicContractDigest = {
                ...commitPayloadBase.digest,
                stepUpChallengeId: res.challengeId,
            };

            await b2bProjectsService.commitDocumentHitl(
                projectId,
                {
                    ...commitPayloadBase,
                    confirmationKeyword: 'ACTUALIZAR',
                    stepUpProof: res.stepUpProof,
                },
                accountId
            );

            setStepUpOpen(false);
            setSuccessMsg(t('b2b_digest.committed_ok'));
            await onCommitted?.(finalDigest);
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_digest.err_commit'));
        } finally {
            setCommitting(false);
        }
    };

    const handleReset = () => {
        setStage('IDLE');
        setCasUpload(null);
        setExtraction(null);
        setSelectedFactKeys({});
        setSelectedDeadlineKeys({});
        setErrorMsg(null);
        setSuccessMsg(null);
    };

    const totalFacts = digest?.criticalFacts.length || 0;

    return (
        <section
            className={cn(
                'border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] rounded-none shadow-none select-none',
                className
            )}
        >
            <header className="px-fib-21 py-fib-13 bg-[#F8FAFC] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                <div className="min-w-0">
                    <span className="block font-mono text-microcopy uppercase text-[#C68346]">
                        {t('b2b_digest.header_kicker')}
                    </span>
                    <h3 className="text-h2-section font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                        {t('b2b_digest.header_title')}
                    </h3>
                </div>
                {(casUpload || extraction) && (
                    <button
                        type="button"
                        onClick={handleReset}
                        title={t('b2b_digest.btn_reset')}
                        aria-label={t('b2b_digest.btn_reset')}
                        className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#C68346] cursor-pointer rounded-none shadow-none flex items-center justify-center"
                    >
                        <span className="material-symbols-outlined text-[20px]">refresh</span>
                    </button>
                )}
            </header>

            <div className="p-fib-21 space-y-fib-21">
                {/* ZONA DRAG & DROP PDF -> CAS PDF_LEGAL_MINING */}
                <div
                    onDragOver={(e) => {
                        e.preventDefault();
                        setDragging(true);
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={handleDrop}
                    className={cn(
                        'border border-dashed p-fib-21 text-center space-y-fib-13 transition-colors rounded-none',
                        dragging
                            ? 'border-[#C68346] bg-[#C68346]/5'
                            : 'border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000]'
                    )}
                >
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept=".pdf,application/pdf"
                        onChange={handleFileChange}
                        autoComplete="off"
                        spellCheck={false}
                        className="sr-only"
                        aria-label={t('b2b_digest.btn_select_pdf')}
                    />
                    <span className="material-symbols-outlined text-[28px] text-[#C68346]">
                        upload_file
                    </span>
                    <div className="space-y-fib-8">
                        <p className="font-mono text-data-dense uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                            {t('b2b_digest.drop_label')}
                        </p>
                        <p className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                            {t('b2b_digest.drop_hint')}
                        </p>
                    </div>
                    <button
                        type="button"
                        disabled={stage === 'DIGESTING' || stage === 'EXTRACTING'}
                        onClick={() => fileInputRef.current?.click()}
                        className="min-h-[48px] px-fib-21 py-fib-8 bg-[#FFFFFF] dark:bg-[#07090D] border border-[#E2E8F0] dark:border-[#12151C] hover:border-[#C68346] font-mono text-microcopy uppercase text-[#0F172A] dark:text-[#F3F4F6] cursor-pointer disabled:opacity-40 rounded-none"
                    >
                        {t('b2b_digest.btn_select_pdf')}
                    </button>
                </div>

                {/* PROGRESO M3 */}
                {(stage === 'DIGESTING' || stage === 'EXTRACTING') && (
                    <div className="space-y-fib-8">
                        <M3LinearProgress
                            indeterminate
                            ariaLabel={
                                stage === 'DIGESTING'
                                    ? t('b2b_digest.stage_digesting')
                                    : t('b2b_digest.stage_extracting')
                            }
                        />
                        <p className="font-mono text-microcopy uppercase text-[#00AEEF]">
                            {stage === 'DIGESTING'
                                ? t('b2b_digest.stage_digesting')
                                : t('b2b_digest.stage_extracting')}
                        </p>
                    </div>
                )}

                {/* TRAZABILIDAD OBLIGATORIA CAS: ORIG ➔ CAS (-%) */}
                {casUpload && (
                    <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] p-fib-13 font-mono text-microcopy tabular-nums space-y-fib-8 rounded-none shadow-none">
                        <div className="flex flex-wrap items-center justify-between gap-fib-8">
                            <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate font-bold">
                                {casUpload.filename}
                            </span>
                            <span className="text-[#00AEEF]">
                                {t('b2b_digest.cas_trace_line', {
                                    orig: formatBytesCompact(casUpload.originalBytes),
                                    opt: formatBytesCompact(casUpload.optimizedBytes),
                                    pct: casUpload.savingsPct.toFixed(1),
                                })}
                            </span>
                        </div>
                        <div className="text-[#475569] dark:text-[#8A93A6] truncate select-text">
                            SHA-256: {casUpload.sha256}
                        </div>
                    </div>
                )}

                {errorMsg && (
                    <div className="p-fib-13 border border-[#C68346] bg-[#C68346]/10 font-mono text-data-dense text-[#C68346] rounded-none">
                        {errorMsg}
                    </div>
                )}

                {successMsg && (
                    <div className="p-fib-13 border border-[#00AEEF]/40 bg-[#00AEEF]/5 font-mono text-data-dense text-[#00AEEF] rounded-none">
                        {successMsg}
                    </div>
                )}

                {/* INFORME DINÁMICO EXTRAÍDO (MODO INFORME + CHECKBOXES M3 1 A 1) */}
                {digest && (
                    <div className="space-y-fib-21">
                        {/* Cabecera de clasificación IA */}
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-fib-8 border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] p-fib-13 font-mono text-microcopy rounded-none">
                            <div>
                                <span className="block text-[#475569] dark:text-[#8A93A6]">
                                    {t('b2b_digest.category_label')}
                                </span>
                                <span className="text-[#00AEEF] font-bold">
                                    {digest.documentCategory}
                                </span>
                            </div>
                            <div>
                                <span className="block text-[#475569] dark:text-[#8A93A6]">
                                    {t('b2b_digest.buyer_label')}
                                </span>
                                <span className="text-[#0F172A] dark:text-[#F3F4F6] font-bold">
                                    {digest.buyerEntityName}
                                </span>
                            </div>
                            <div>
                                <span className="block text-[#475569] dark:text-[#8A93A6]">
                                    {t('b2b_digest.modality_label')}
                                </span>
                                <span className="text-[#0F172A] dark:text-[#F3F4F6]">
                                    {digest.modality}
                                </span>
                            </div>
                        </div>

                        {/* Validaciones Cruzadas Legal-Comerciales */}
                        {digest.crossCheckFlags.length > 0 && (
                            <div className="border border-[#C68346] bg-[#F8FAFC] dark:bg-[#000000] rounded-none">
                                <div className="px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-microcopy uppercase text-[#C68346]">
                                    {t('b2b_digest.crosscheck_title')}
                                </div>
                                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                    {digest.crossCheckFlags.map((flag, idx) => (
                                        <div
                                            key={`${flag.flagCode}-${idx}`}
                                            className={cn(
                                                'px-fib-13 py-fib-8 font-mono text-data-dense flex items-start gap-fib-8',
                                                flag.severity === 'CRITICAL'
                                                    ? 'border-l-[3px] border-l-[#C68346] text-[#C68346]'
                                                    : 'border-l-[3px] border-l-[#00AEEF] text-[#0F172A] dark:text-[#F3F4F6]'
                                            )}
                                        >
                                            <span className="material-symbols-outlined text-[16px] shrink-0">
                                                warning
                                            </span>
                                            <div className="min-w-0 flex flex-wrap items-baseline gap-fib-8">
                                                <span className="text-microcopy uppercase">
                                                    [{flag.flagCode}]
                                                </span>
                                                <span>{flag.message}</span>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Hechos Críticos Dinámicos agrupados por sección */}
                        <div className="space-y-fib-13">
                            <div className="flex items-center justify-between">
                                <span className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                    {t('b2b_digest.facts_title')}
                                </span>
                                <span className="font-mono text-microcopy tabular-nums text-[#00AEEF]">
                                    {t('b2b_digest.selected_summary', {
                                        selected: selectedFacts.length,
                                        total: totalFacts,
                                    })}
                                </span>
                            </div>

                            {groupedFacts.length === 0 ? (
                                <p className="font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                                    {t('b2b_digest.no_facts')}
                                </p>
                            ) : (
                                groupedFacts.map(([sectionName, entries]) => (
                                    <div
                                        key={sectionName}
                                        className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] rounded-none"
                                    >
                                        <div className="px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-microcopy uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                                            {sectionName}
                                        </div>
                                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                            {entries.map(({ fact, key }) => {
                                                const checked = selectedFactKeys[key] !== false;
                                                const sevBar =
                                                    fact.severity === 'CRITICAL'
                                                        ? 'border-l-[3px] border-l-[#C68346]'
                                                        : fact.severity === 'ATTENTION'
                                                          ? 'border-l-[3px] border-l-[#00AEEF]'
                                                          : 'border-l-[3px] border-l-transparent';
                                                return (
                                                    <div
                                                        key={key}
                                                        className={cn(
                                                            'px-fib-13 py-fib-8 flex items-start gap-fib-8 font-mono tabular-nums',
                                                            sevBar,
                                                            !checked && 'opacity-45'
                                                        )}
                                                    >
                                                        <button
                                                            type="button"
                                                            role="checkbox"
                                                            aria-checked={checked}
                                                            aria-label={fact.label}
                                                            onClick={() =>
                                                                setSelectedFactKeys((prev) => ({
                                                                    ...prev,
                                                                    [key]: !(prev[key] !== false),
                                                                }))
                                                            }
                                                            className="min-w-[48px] min-h-[48px] shrink-0 bg-transparent border-0 outline-none flex items-center justify-center cursor-pointer rounded-none shadow-none"
                                                        >
                                                            <span
                                                                className={cn(
                                                                    'w-5 h-5 border rounded-none shadow-none flex items-center justify-center transition-colors',
                                                                    checked
                                                                        ? 'border-[#00AEEF] bg-[#00AEEF]/15 text-[#00AEEF]'
                                                                        : 'border-[#E2E8F0] dark:border-[#12151C] bg-transparent text-transparent'
                                                                )}
                                                            >
                                                                <span className="material-symbols-outlined text-[14px]">
                                                                    check
                                                                </span>
                                                            </span>
                                                        </button>
                                                        <div className="min-w-0 flex-1 space-y-fib-8">
                                                            <div className="flex flex-wrap items-center justify-between gap-fib-8">
                                                                <span className="text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                                                    {fact.label}
                                                                </span>
                                                                <div className="flex items-center gap-fib-8 text-microcopy">
                                                                    <span
                                                                        className={cn(
                                                                            'uppercase',
                                                                            fact.severity === 'CRITICAL'
                                                                                ? 'text-[#C68346]'
                                                                                : fact.severity ===
                                                                                    'ATTENTION'
                                                                                  ? 'text-[#00AEEF]'
                                                                                  : 'text-[#475569] dark:text-[#8A93A6]'
                                                                        )}
                                                                    >
                                                                        {t(
                                                                            `b2b_digest.severity_${fact.severity}`,
                                                                            fact.severity
                                                                        )}
                                                                    </span>
                                                                    <span className="text-[#475569] dark:text-[#8A93A6]">
                                                                        {t('b2b_digest.page_badge', {
                                                                            page: fact.sourcePage,
                                                                        })}
                                                                    </span>
                                                                    <span className="text-[#00AEEF]">
                                                                        {Math.round(
                                                                            fact.confidence <= 1
                                                                                ? fact.confidence *
                                                                                      100
                                                                                : fact.confidence
                                                                        )}
                                                                        %
                                                                    </span>
                                                                </div>
                                                            </div>
                                                            <div className="text-data-dense font-bold text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                                                {fact.value}
                                                                {fact.unit ? ` ${fact.unit}` : ''}
                                                            </div>
                                                            {fact.verbatimExcerpt && (
                                                                <div className="text-data-dense font-sans text-[#475569] dark:text-[#8A93A6] line-clamp-2">
                                                                    “{fact.verbatimExcerpt}”
                                                                </div>
                                                            )}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    </div>
                                ))
                            )}
                        </div>

                        {/* Vencimientos y Hitos Detectados */}
                        <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] rounded-none">
                            <div className="px-fib-13 py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('b2b_digest.deadlines_title')}
                            </div>
                            {digest.extractedDeadlines.length === 0 ? (
                                <div className="p-fib-13 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                                    {t('b2b_digest.no_deadlines')}
                                </div>
                            ) : (
                                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                    {digest.extractedDeadlines.map((dl, idx) => {
                                        const key = dl.deadlineId || `${dl.label}::${dl.dueDate}::${idx}`;
                                        const checked = selectedDeadlineKeys[key] !== false;
                                        return (
                                            <div
                                                key={key}
                                                className={cn(
                                                    'px-fib-13 py-fib-8 flex items-start gap-fib-8 font-mono tabular-nums border-l-[3px] border-l-[#C68346]',
                                                    !checked && 'opacity-45'
                                                )}
                                            >
                                                <button
                                                    type="button"
                                                    role="checkbox"
                                                    aria-checked={checked}
                                                    aria-label={dl.label}
                                                    onClick={() =>
                                                        setSelectedDeadlineKeys((prev) => ({
                                                            ...prev,
                                                            [key]: !(prev[key] !== false),
                                                        }))
                                                    }
                                                    className="min-w-[48px] min-h-[48px] shrink-0 bg-transparent border-0 outline-none flex items-center justify-center cursor-pointer rounded-none shadow-none"
                                                >
                                                    <span
                                                        className={cn(
                                                            'w-5 h-5 border rounded-none shadow-none flex items-center justify-center transition-colors',
                                                            checked
                                                                ? 'border-[#C68346] bg-[#C68346]/15 text-[#C68346]'
                                                                : 'border-[#E2E8F0] dark:border-[#12151C] bg-transparent text-transparent'
                                                        )}
                                                    >
                                                        <span className="material-symbols-outlined text-[14px]">
                                                            check
                                                        </span>
                                                    </span>
                                                </button>
                                                <div className="min-w-0 flex-1 space-y-fib-8">
                                                    <div className="flex flex-wrap items-center justify-between gap-fib-8">
                                                        <span className="text-data-dense font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                                                            {dl.label}
                                                        </span>
                                                        <span className="text-microcopy text-[#C68346]">
                                                            {dl.dueDate} ·{' '}
                                                            {t('b2b_digest.deadline_meta', {
                                                                days: dl.leadAlertDays,
                                                                page: dl.sourcePage,
                                                            })}
                                                        </span>
                                                    </div>
                                                    <p className="text-data-dense font-sans text-[#475569] dark:text-[#8A93A6]">
                                                        {dl.consequence}
                                                    </p>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>

                        <button
                            type="button"
                            disabled={
                                committing ||
                                (selectedFacts.length === 0 && selectedDeadlines.length === 0)
                            }
                            onClick={() => setStepUpOpen(true)}
                            className="w-full min-h-[48px] px-fib-21 py-fib-13 bg-[#C68346] hover:opacity-90 text-[#000000] font-mono text-microcopy font-bold uppercase tracking-wider border-0 cursor-pointer disabled:opacity-40 rounded-none"
                        >
                            {t('b2b_digest.btn_commit')}
                        </button>
                    </div>
                )}
            </div>

            <AdminStepUpOtpModal
                open={stepUpOpen}
                accountId={accountId}
                actionType="DOCUMENT_COMMIT_HITL"
                payloadForHash={commitPayloadBase}
                title={t('b2b_digest.btn_commit')}
                description={
                    casUpload
                        ? `${casUpload.filename} · ${t('b2b_digest.modal_diff_summary', {
                              facts: selectedFacts.length,
                              deadlines: selectedDeadlines.length,
                          })} · SHA-256 ${casUpload.sha256.slice(0, 16)}…`
                        : undefined
                }
                comparisonDiff={modalComparisonDiff}
                loading={committing}
                onConfirmed={handleConfirmedCommit}
                onCancel={() => setStepUpOpen(false)}
            />
        </section>
    );
};

export default DynamicContractDigestPanel;
