import React, { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import {
    buildTenantCasPdfUrl,
    fetchPrivateCasBlobUrl,
    resolveCasHref,
} from '../../common/SecureCasThumbnail';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import type {
    DynamicContractDigest,
    DynamicContractFact,
    DynamicExtractedDeadline,
    MiningProjectProfile,
} from '../../../contracts/mining-projects.contracts';
import {
    computeDaysUntilIso,
    formatIsoToChileanDate,
    isPrivateEconomicFact,
} from './faenasFormTypes';
import { FaenaEmptyPillarState, FaenaSpecRow } from './FaenaSpecRow';

export type OfftakeUploadCategory = 'PRIVATE_BUYER_CONTRACT' | 'MAQUILA_AGREEMENT';

export interface FaenaPoderesCompraTabProps {
    project: MiningProjectProfile;
    accountId: string;
    digests?: DynamicContractDigest[];
    privateLegalRecords?: MiningProjectDetailResponse['privateLegalRecords'];
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    readOnly?: boolean;
    hidePrivateEconomicTerms?: boolean;
    uploading?: boolean;
    onUploadOfftakePdf?: (
        file: File,
        category: 'PRIVATE_BUYER_CONTRACT' | 'MAQUILA_AGREEMENT'
    ) => Promise<void> | void;
}

const OFFTAKE_CATEGORIES: ReadonlySet<string> = new Set([
    'PRIVATE_BUYER_CONTRACT',
    'MAQUILA_AGREEMENT',
]);

const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0 disabled:opacity-40 disabled:cursor-not-allowed';

async function openOfftakePdfAtPage(
    tenantId: string,
    casSha256: string,
    page?: number
): Promise<void> {
    const baseUrl = buildTenantCasPdfUrl(tenantId, casSha256);
    const isPrivate = baseUrl.includes('/api/media/blob/tenant/');
    const targetUrl = isPrivate
        ? await fetchPrivateCasBlobUrl(baseUrl, tenantId)
        : resolveCasHref(baseUrl);
    const suffix = typeof page === 'number' && page > 0 ? `#page=${Math.floor(page)}` : '';
    window.open(`${targetUrl}${suffix}`, '_blank', 'noopener,noreferrer');
}

function groupFactsBySection(
    facts: DynamicContractFact[]
): Array<{ section: string; items: DynamicContractFact[] }> {
    const map = new Map<string, DynamicContractFact[]>();
    for (const f of facts) {
        const sec = (f.section || '').trim() || 'CONDICIONES GENERALES';
        const list = map.get(sec);
        if (list) {
            list.push(f);
        } else {
            map.set(sec, [f]);
        }
    }
    return Array.from(map.entries()).map(([section, items]) => ({ section, items }));
}

export const FaenaPoderesCompraTab: React.FC<FaenaPoderesCompraTabProps> = ({
    project,
    accountId,
    digests = [],
    privateLegalRecords = [],
    legalDocuments = [],
    readOnly = false,
    hidePrivateEconomicTerms = false,
    uploading = false,
    onUploadOfftakePdf,
}) => {
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [uploadCategory, setUploadCategory] =
        useState<OfftakeUploadCategory>('PRIVATE_BUYER_CONTRACT');
    const [selectedContractKey, setSelectedContractKey] = useState<string>('ALL');
    const [pdfError, setPdfError] = useState<string | null>(null);

    const effectiveTenantId = accountId || project.tenantId;

    const offtakeContracts = useMemo(() => {
        const list: DynamicContractDigest[] = digests.filter((d) =>
            OFFTAKE_CATEGORIES.has(String(d.documentCategory))
        );
        const existingShas = new Set(list.map((d) => d.casSha256.toLowerCase()));

        for (const ld of legalDocuments) {
            if (!OFFTAKE_CATEGORIES.has(String(ld.documentCategory))) continue;
            if (!ld.casSha256 || existingShas.has(ld.casSha256.toLowerCase())) continue;
            existingShas.add(ld.casSha256.toLowerCase());
            list.push({
                digestId: ld.documentId || ld.docId || ld.casSha256.slice(0, 12),
                projectId: project.projectId,
                tenantId: effectiveTenantId,
                documentCategory: ld.documentCategory as OfftakeUploadCategory,
                buyerEntityName: ld.documentTitle || ld.originalFilename || 'Poder de Compra',
                modality:
                    ld.documentCategory === 'MAQUILA_AGREEMENT'
                        ? t('b2b_faenas.offtake_opt_maquila')
                        : t('b2b_faenas.offtake_opt_sale'),
                summaryTitle: ld.documentTitle || ld.originalFilename,
                criticalFacts: [],
                extractedDeadlines: [],
                crossCheckFlags: [],
                casSha256: ld.casSha256,
                originalFilename: ld.originalFilename,
                originalBytes: ld.originalBytes,
                optimizedBytes: ld.optimizedBytes,
                savingsPct: ld.savingsPct,
                accessTier: 'CONTRACTUAL_PRIVATE',
                hitlConfirmed: true,
                createdAt: ld.createdAt,
            });
        }
        return list;
    }, [digests, legalDocuments, project.projectId, effectiveTenantId, t]);

    const visibleContracts = useMemo(() => {
        if (selectedContractKey === 'ALL') return offtakeContracts;
        const found = offtakeContracts.filter(
            (c, idx) => (c.digestId || `${c.casSha256}_${idx}`) === selectedContractKey
        );
        return found.length > 0 ? found : offtakeContracts;
    }, [offtakeContracts, selectedContractKey]);

    const summaryStats = useMemo(() => {
        const s = project.offtakeSummary;
        const count = s?.activeContractCount ?? offtakeContracts.length;
        const buyers =
            s?.buyers && s.buyers.length > 0
                ? s.buyers
                : Array.from(new Set(offtakeContracts.map((c) => c.buyerEntityName).filter(Boolean)));
        const totalTms = s?.totalMonthlyTms ?? null;
        const earliestExp = s?.earliestExpiryDate ?? null;
        return { count, buyers, totalTms, earliestExp };
    }, [project.offtakeSummary, offtakeContracts]);

    const handleTriggerUpload = () => {
        fileInputRef.current?.click();
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || !onUploadOfftakePdf) return;
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setPdfError(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setPdfError(null);
        void onUploadOfftakePdf(file, uploadCategory);
    };

    const handleOpenDoc = async (casSha256: string, page?: number) => {
        setPdfError(null);
        try {
            await openOfftakePdfAtPage(effectiveTenantId, casSha256, page);
        } catch {
            setPdfError(t('b2b_faenas.err_open_pdf'));
        }
    };

    const findMatchingPrivateFacts = (
        contract: DynamicContractDigest
    ): DynamicContractFact[] => {
        if (hidePrivateEconomicTerms || !Array.isArray(privateLegalRecords)) return [];
        const matched = privateLegalRecords.filter(
            (rec) =>
                (contract.digestId && rec.recordId === contract.digestId) ||
                (rec.casSha256 &&
                    contract.casSha256 &&
                    rec.casSha256.toLowerCase() === contract.casSha256.toLowerCase())
        );
        return matched.flatMap((rec) =>
            Array.isArray(rec.privateEconomicFacts) ? rec.privateEconomicFacts : []
        );
    };

    const unmatchedPrivateRecords = useMemo(() => {
        if (hidePrivateEconomicTerms || !Array.isArray(privateLegalRecords)) return [];
        const contractIds = new Set(
            offtakeContracts.map((c) => c.digestId).filter(Boolean) as string[]
        );
        const contractShas = new Set(
            offtakeContracts.map((c) => c.casSha256.toLowerCase())
        );
        return privateLegalRecords.filter((rec) => {
            if (!OFFTAKE_CATEGORIES.has(String(rec.documentCategory || ''))) return false;
            const idMatched = rec.recordId && contractIds.has(rec.recordId);
            const shaMatched = rec.casSha256 && contractShas.has(rec.casSha256.toLowerCase());
            return !idMatched && !shaMatched && (rec.privateEconomicFacts?.length ?? 0) > 0;
        });
    }, [hidePrivateEconomicTerms, privateLegalRecords, offtakeContracts]);

    const undeclaredFallback = t('b2b_faenas.sites_empty');

    const compactUploadControls = !readOnly && onUploadOfftakePdf && (
        <div className="flex items-center gap-fib-8 shrink-0">
            <select
                value={uploadCategory}
                onChange={(e) => setUploadCategory(e.target.value as OfftakeUploadCategory)}
                aria-label={t('b2b_faenas.offtake_upload_category_aria')}
                disabled={uploading}
                autoComplete="off"
                className="min-h-[48px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] focus:border-[#C68346] focus:outline-none px-fib-13 py-fib-8 font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none cursor-pointer disabled:opacity-40"
            >
                <option value="PRIVATE_BUYER_CONTRACT">
                    {t('b2b_faenas.offtake_opt_sale')}
                </option>
                <option value="MAQUILA_AGREEMENT">{t('b2b_faenas.offtake_opt_maquila')}</option>
            </select>
            <button
                type="button"
                disabled={uploading}
                onClick={handleTriggerUpload}
                title={t('b2b_faenas.offtake_upload_btn_aria')}
                aria-label={t('b2b_faenas.offtake_upload_btn_aria')}
                className={FLAT_ICON_BTN}
            >
                <span className="material-symbols-outlined text-[24px] text-[#C68346]">
                    upload_file
                </span>
            </button>
        </div>
    );

    const renderPageRefButton = (casSha256: string, page: number) => (
        <button
            type="button"
            onClick={() => void handleOpenDoc(casSha256, page)}
            title={t('b2b_faenas.open_pdf_page_aria', { page })}
            aria-label={t('b2b_faenas.open_pdf_page_aria', { page })}
            className="min-h-[48px] px-fib-8 bg-transparent border-0 outline-none font-mono text-data-dense tabular-nums text-[#0F172A] dark:text-[#F3F4F6] hover:text-[#C68346] dark:hover:text-[#00AEEF] inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors shrink-0"
        >
            <span className="material-symbols-outlined text-[18px] text-[#00AEEF]">open_in_new</span>
            <span>{t('b2b_faenas.page_ref_short', { page })}</span>
        </button>
    );

    return (
        <div className="flex flex-col lg:flex-row min-h-full bg-[#FFFFFF] dark:bg-[#000000] rounded-none shadow-none">
            {!readOnly && onUploadOfftakePdf && (
                <input
                    ref={fileInputRef}
                    type="file"
                    accept="application/pdf,.pdf"
                    onChange={handleFileChange}
                    className="hidden"
                />
            )}

            {/* 61.8% COLUMNA PRINCIPAL: CONTRATOS EN LIENZO PLANO HAIRLINE */}
            <div className="w-full lg:w-[61.8%] min-w-0 p-fib-21 lg:p-fib-34 space-y-fib-21">
                <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-13">
                    <h2 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_faenas.offtake_sec_title')}
                    </h2>
                    {offtakeContracts.length > 0 && compactUploadControls}
                </header>

                {uploading && (
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.reg_digesting')} />
                )}

                {pdfError && (
                    <div className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#C68346] font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6]">
                        {pdfError}
                    </div>
                )}

                {/* Selector 1:N hairline si existen múltiples contratos */}
                {offtakeContracts.length > 1 && (
                    <div className="flex items-center gap-fib-8 overflow-x-auto border-b border-[#E2E8F0] dark:border-[#12151C]">
                        <button
                            type="button"
                            onClick={() => setSelectedContractKey('ALL')}
                            className={cn(
                                'min-h-[48px] px-fib-13 font-mono text-data-dense uppercase whitespace-nowrap bg-transparent border-0 border-b-2 cursor-pointer rounded-none shadow-none transition-colors',
                                selectedContractKey === 'ALL'
                                    ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                    : 'border-transparent text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                            )}
                        >
                            {t('b2b_faenas.offtake_all_contracts', {
                                count: offtakeContracts.length,
                            })}
                        </button>
                        {offtakeContracts.map((c, idx) => {
                            const key = c.digestId || `${c.casSha256}_${idx}`;
                            return (
                                <button
                                    key={key}
                                    type="button"
                                    onClick={() => setSelectedContractKey(key)}
                                    className={cn(
                                        'min-h-[48px] px-fib-13 font-mono text-data-dense uppercase whitespace-nowrap bg-transparent border-0 border-b-2 cursor-pointer rounded-none shadow-none transition-colors',
                                        selectedContractKey === key
                                            ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                            : 'border-transparent text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                    )}
                                >
                                    {c.buyerEntityName}
                                </button>
                            );
                        })}
                    </div>
                )}

                {/* Estado vacío */}
                {offtakeContracts.length === 0 ? (
                    <FaenaEmptyPillarState
                        message={t('b2b_faenas.offtake_empty_state')}
                        readOnly={true}
                        extraAction={compactUploadControls || undefined}
                    />
                ) : (
                    <div className="space-y-fib-34">
                        {visibleContracts.map((contract, cIdx) => {
                            const cKey = contract.digestId || `${contract.casSha256}_${cIdx}`;
                            const safePublicFacts = (contract.criticalFacts || []).filter((f) =>
                                hidePrivateEconomicTerms
                                    ? !isPrivateEconomicFact(f.section, f.label)
                                    : true
                            );
                            const groupedSections = groupFactsBySection(safePublicFacts);
                            const deadlines: DynamicExtractedDeadline[] =
                                contract.extractedDeadlines || [];
                            const privateFacts = findMatchingPrivateFacts(contract);
                            const isMaquila = contract.documentCategory === 'MAQUILA_AGREEMENT';

                            return (
                                <article
                                    key={cKey}
                                    className="space-y-fib-21 pb-fib-21 border-b border-[#E2E8F0] dark:border-[#12151C]"
                                >
                                    {/* Encabezado plano hairline sin fondo relleno ni botón bordeado */}
                                    <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                                        <div className="min-w-0 space-y-[4px]">
                                            <div className="font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                                {isMaquila
                                                    ? t('b2b_faenas.offtake_cat_maquila')
                                                    : t('b2b_faenas.offtake_cat_sale')}{' '}
                                                · {contract.modality}
                                            </div>
                                            <h3 className="text-h2-section font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                                {contract.buyerEntityName}
                                            </h3>
                                            {contract.originalFilename && (
                                                <div className="font-mono text-data-dense text-[#64748B] dark:text-[#5A6072] truncate">
                                                    {contract.originalFilename}
                                                </div>
                                            )}
                                        </div>

                                        <button
                                            type="button"
                                            onClick={() =>
                                                void handleOpenDoc(contract.casSha256, 1)
                                            }
                                            title={t('b2b_faenas.btn_open_pdf')}
                                            aria-label={`${t('b2b_faenas.btn_open_pdf')}: ${contract.buyerEntityName}`}
                                            className={FLAT_ICON_BTN}
                                        >
                                            <span className="material-symbols-outlined text-[22px] text-[#00AEEF]">
                                                picture_as_pdf
                                            </span>
                                        </button>
                                    </header>

                                    {/* Secciones Dinámicas en FaenaSpecRow */}
                                    {groupedSections.length === 0 ? (
                                        <p className="text-body-main font-mono text-[#64748B] dark:text-[#5A6072]">
                                            {undeclaredFallback}
                                        </p>
                                    ) : (
                                        <div className="space-y-fib-21">
                                            {groupedSections.map((group) => (
                                                <section
                                                    key={group.section}
                                                    className="space-y-fib-8"
                                                >
                                                    <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                                        {group.section}
                                                    </h4>
                                                    <div>
                                                        {group.items.map((fact, fIdx) => (
                                                            <FaenaSpecRow
                                                                key={
                                                                    fact.factId ||
                                                                    `${group.section}_${fIdx}`
                                                                }
                                                                label={fact.label}
                                                                value={`${fact.editedValue || fact.value}${fact.unit ? ` ${fact.unit}` : ''}`}
                                                                mono={false}
                                                                fallback={undeclaredFallback}
                                                                exception={
                                                                    fact.severity === 'CRITICAL'
                                                                        ? 'critical'
                                                                        : fact.severity ===
                                                                            'ATTENTION'
                                                                          ? 'attention'
                                                                          : null
                                                                }
                                                                action={renderPageRefButton(
                                                                    contract.casSha256,
                                                                    fact.sourcePage
                                                                )}
                                                            />
                                                        ))}
                                                    </div>
                                                </section>
                                            ))}
                                        </div>
                                    )}

                                    {/* Tabla de Hitos y Vencimientos del Contrato */}
                                    {deadlines.length > 0 && (
                                        <section className="space-y-fib-8">
                                            <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#475569] dark:text-[#94A3B8] pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                                {t('b2b_faenas.offtake_sec_deadlines')}
                                            </h4>
                                            <div className="overflow-x-auto">
                                                <table className="w-full text-left border-collapse">
                                                    <thead>
                                                        <tr className="border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense uppercase text-[#475569] dark:text-[#94A3B8]">
                                                            <th className="py-fib-8 pr-fib-13">
                                                                {t(
                                                                    'b2b_faenas.offtake_col_milestone'
                                                                )}
                                                            </th>
                                                            <th className="py-fib-8 pr-fib-13">
                                                                {t(
                                                                    'b2b_faenas.offtake_col_consequence'
                                                                )}
                                                            </th>
                                                            <th className="py-fib-8 pr-fib-13">
                                                                {t('b2b_faenas.offtake_col_date')}
                                                            </th>
                                                            <th className="py-fib-8 text-right">
                                                                {t('b2b_faenas.offtake_col_source')}
                                                            </th>
                                                        </tr>
                                                    </thead>
                                                    <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                                        {deadlines.map((dl, dIdx) => {
                                                            const days = computeDaysUntilIso(
                                                                dl.dueDate
                                                            );
                                                            const isExpired =
                                                                days !== null && days < 0;
                                                            const isSoon =
                                                                days !== null &&
                                                                days >= 0 &&
                                                                days <= 30;
                                                            const isAlert = isExpired || isSoon;
                                                            return (
                                                                <tr
                                                                    key={
                                                                        dl.deadlineId ||
                                                                        `${cKey}_dl_${dIdx}`
                                                                    }
                                                                    className={cn(
                                                                        'border-l-[3px]',
                                                                        isAlert
                                                                            ? 'border-l-[#C68346]'
                                                                            : 'border-l-transparent'
                                                                    )}
                                                                >
                                                                    <td className="py-fib-13 pl-fib-13 pr-fib-13 text-body-main font-medium text-[#0F172A] dark:text-[#F3F4F6]">
                                                                        {dl.label}
                                                                    </td>
                                                                    <td className="py-fib-13 pr-fib-13 text-data-dense text-[#475569] dark:text-[#94A3B8]">
                                                                        {dl.consequence}
                                                                    </td>
                                                                    <td
                                                                        className={cn(
                                                                            'py-fib-13 pr-fib-13 font-mono text-body-main tabular-nums whitespace-nowrap text-[#0F172A] dark:text-[#F3F4F6]',
                                                                            isAlert && 'font-bold'
                                                                        )}
                                                                    >
                                                                        {formatIsoToChileanDate(
                                                                            dl.dueDate
                                                                        ) ||
                                                                            dl.dueDate.slice(0, 10)}
                                                                        {isExpired &&
                                                                            days !== null && (
                                                                                <span className="ml-fib-8 text-data-dense text-[#475569] dark:text-[#94A3B8]">
                                                                                    (
                                                                                    {t(
                                                                                        'b2b_faenas.days_overdue',
                                                                                        {
                                                                                            days: Math.abs(
                                                                                                days
                                                                                            ),
                                                                                        }
                                                                                    )}
                                                                                    )
                                                                                </span>
                                                                            )}
                                                                        {isSoon &&
                                                                            days !== null && (
                                                                                <span className="ml-fib-8 text-data-dense text-[#475569] dark:text-[#94A3B8]">
                                                                                    (
                                                                                    {t(
                                                                                        'b2b_faenas.days_remaining',
                                                                                        { days }
                                                                                    )}
                                                                                    )
                                                                                </span>
                                                                            )}
                                                                    </td>
                                                                    <td className="py-fib-8 text-right whitespace-nowrap">
                                                                        {renderPageRefButton(
                                                                            contract.casSha256,
                                                                            dl.sourcePage
                                                                        )}
                                                                    </td>
                                                                </tr>
                                                            );
                                                        })}
                                                    </tbody>
                                                </table>
                                            </div>
                                        </section>
                                    )}

                                    {/* Bloque Condiciones Económicas Privadas con icono discreto lock (cero texto SOLO ADMIN B2B) */}
                                    {!hidePrivateEconomicTerms && privateFacts.length > 0 && (
                                        <section className="space-y-fib-8 pt-fib-8">
                                            <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8">
                                                <span
                                                    title={t('b2b_faenas.offtake_private_lock_aria')}
                                                    aria-label={t(
                                                        'b2b_faenas.offtake_private_lock_aria'
                                                    )}
                                                    className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0"
                                                >
                                                    lock
                                                </span>
                                                <span>
                                                    {t('b2b_faenas.offtake_private_terms_title')}
                                                </span>
                                            </h4>
                                            <div>
                                                {privateFacts.map((pf, pIdx) => (
                                                    <FaenaSpecRow
                                                        key={pf.factId || `${cKey}_priv_${pIdx}`}
                                                        label={`${pf.section} · ${pf.label}`}
                                                        value={`${pf.editedValue || pf.value}${pf.unit ? ` ${pf.unit}` : ''}`}
                                                        fallback={undeclaredFallback}
                                                        exception="attention"
                                                        action={renderPageRefButton(
                                                            contract.casSha256,
                                                            pf.sourcePage
                                                        )}
                                                    />
                                                ))}
                                            </div>
                                        </section>
                                    )}
                                </article>
                            );
                        })}

                        {/* Registros económicos privados adicionales si aplica */}
                        {!hidePrivateEconomicTerms &&
                            selectedContractKey === 'ALL' &&
                            unmatchedPrivateRecords.map((rec) => (
                                <section key={rec.recordId} className="space-y-fib-8">
                                    <h4 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6] pb-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8">
                                        <span
                                            title={t('b2b_faenas.offtake_private_lock_aria')}
                                            aria-label={t('b2b_faenas.offtake_private_lock_aria')}
                                            className="material-symbols-outlined text-[18px] text-[#C68346] shrink-0"
                                        >
                                            lock
                                        </span>
                                        <span>
                                            {t('b2b_faenas.offtake_private_terms_title')} ·{' '}
                                            {rec.buyerEntityName || rec.recordId}
                                        </span>
                                    </h4>
                                    <div>
                                        {(rec.privateEconomicFacts || []).map((pf, pIdx) => (
                                            <FaenaSpecRow
                                                key={pf.factId || `${rec.recordId}_pf_${pIdx}`}
                                                label={`${pf.section} · ${pf.label}`}
                                                value={`${pf.editedValue || pf.value}${pf.unit ? ` ${pf.unit}` : ''}`}
                                                fallback={undeclaredFallback}
                                                exception="attention"
                                                action={
                                                    rec.casSha256
                                                        ? renderPageRefButton(
                                                              rec.casSha256,
                                                              pf.sourcePage
                                                          )
                                                        : undefined
                                                }
                                            />
                                        ))}
                                    </div>
                                </section>
                            ))}
                    </div>
                )}
            </div>

            {/* 38.2% PANEL DERECHO: RESUMEN OPERATIVO TMS/CONTRATOS + LISTA DE PDFs */}
            <aside className="w-full lg:w-[38.2%] min-w-0 border-t lg:border-t-0 lg:border-l border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 lg:p-fib-34 space-y-fib-34">
                <section className="space-y-fib-8">
                    <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C]">
                        <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                            {t('b2b_faenas.offtake_sec_summary')}
                        </h3>
                    </header>

                    <div>
                        <FaenaSpecRow
                            label={t('b2b_faenas.offtake_contracts_count')}
                            value={summaryStats.count}
                            fallback={undeclaredFallback}
                        />
                        <FaenaSpecRow
                            label={t('b2b_faenas.offtake_quota_tms')}
                            value={
                                summaryStats.totalTms !== null
                                    ? `${summaryStats.totalTms.toLocaleString('es-CL')} TMS/mes`
                                    : null
                            }
                            fallback={undeclaredFallback}
                        />
                        <FaenaSpecRow
                            label={t('b2b_faenas.offtake_earliest_expiry')}
                            value={
                                summaryStats.earliestExp
                                    ? formatIsoToChileanDate(summaryStats.earliestExp) ||
                                      summaryStats.earliestExp.slice(0, 10)
                                    : null
                            }
                            fallback={undeclaredFallback}
                        />
                        {summaryStats.buyers.length > 0 && (
                            <FaenaSpecRow
                                label={t('b2b_faenas.offtake_buyers')}
                                value={summaryStats.buyers.join(', ')}
                                mono={false}
                                fallback={undeclaredFallback}
                            />
                        )}
                    </div>
                </section>

                <section className="space-y-fib-13">
                    <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-8">
                        <h3 className="font-mono text-data-dense font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                            {t('b2b_faenas.offtake_sec_pdfs')}
                        </h3>
                        <span className="font-mono text-data-dense font-bold tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                            {offtakeContracts.length}
                        </span>
                    </header>

                    {offtakeContracts.length === 0 ? (
                        <div className="font-mono text-body-main text-[#64748B] dark:text-[#5A6072] select-none">
                            {undeclaredFallback}
                        </div>
                    ) : (
                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] border-b border-[#E2E8F0] dark:border-[#12151C]">
                            {offtakeContracts.map((contract, idx) => {
                                const cKey = contract.digestId || `${contract.casSha256}_${idx}`;
                                return (
                                    <div
                                        key={cKey}
                                        className="py-fib-13 flex items-center justify-between gap-fib-13"
                                    >
                                        <div className="min-w-0 space-y-[4px]">
                                            <div className="text-body-main font-sans font-medium text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                                {contract.buyerEntityName}
                                            </div>
                                            <div className="font-mono text-data-dense text-[#475569] dark:text-[#94A3B8] truncate">
                                                {contract.originalFilename || contract.modality}
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                void handleOpenDoc(contract.casSha256, 1)
                                            }
                                            title={t('b2b_faenas.btn_open_pdf')}
                                            aria-label={`${t('b2b_faenas.btn_open_pdf')}: ${contract.buyerEntityName}`}
                                            className={FLAT_ICON_BTN}
                                        >
                                            <span className="material-symbols-outlined text-[22px] text-[#00AEEF]">
                                                picture_as_pdf
                                            </span>
                                        </button>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </section>
            </aside>
        </div>
    );
};

export default FaenaPoderesCompraTab;
