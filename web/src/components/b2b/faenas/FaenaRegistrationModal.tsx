import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import HitlDiffList, {
    getHitlDiffItemKey,
    type HitlComparisonDiffItem,
} from '../../common/HitlDiffList';
import { ReportFieldRow } from '../../common/ReportBlockEditable';
import SecureCasThumbnail from '../../common/SecureCasThumbnail';
import AdminStepUpOtpModal, {
    type AdminStepUpOtpConfirmResult,
} from '../AdminStepUpOtpModal';
import {
    b2bProjectsService,
    type DocumentExtractionPreviewResponse,
    type LegalPdfCasUploadResult,
    type OnboardingAuditAlertItem,
    type OnboardingAuditResponse,
} from '../../../services/b2bProjectsService';
import {
    buildCanonicalGeoFix,
    utmToWgs84,
} from '../../../core/geo/wgs84UtmProjection';
import type {
    ClarificationDocument,
    DesignTargetInstrument,
    DynamicContractFact,
    DynamicExtractedDeadline,
    ExtractedProjectMedia,
    InstrumentCategory,
    InstrumentDigest,
    OnboardingAuditPayload,
    OnboardingTenureInput,
    ProjectOnboardingCommitPayload,
    TgrDocumentSubtype,
    ThirdPartyContractType,
    ThirdPartyMiningContract,
} from '../../../contracts/mining-projects.contracts';
import {
    evaluateGlobalRegistrationGaps,
    evaluateLocalCrossDocumentConflicts,
    evaluateTgrPatentClientStatus,
    FAENAS_FLAT_ICON_BTN,
    FAENAS_INP,
    FAENAS_LBL,
    FAENAS_PRIMARY_BTN,
    formatCasTelemetry,
    formatClpAmount,
    formatIsoToChileanDate,
    formatTgrInscriptionRef,
    isIsoDateExpired,
    resolveAlertClarificationMeta,
    resolveTgrDocumentSubtype,
    resolveTgrPaidYearsFromRaw,
    type GlobalGapUploadTarget,
    type GlobalRegistrationGap,
} from './faenasFormTypes';

export { evaluateGlobalRegistrationGaps } from './faenasFormTypes';

export interface FaenaRegistrationModalProps {
    open: boolean;
    accountId: string;
    accountName?: string;
    accountTaxId?: string;
    onCancel: () => void;
    onCreated: (projectId: string) => void | Promise<void>;
}

type WizardStep = 1 | 2 | 3 | 4 | 5 | 6;
type BusyPhase = 'IDLE' | 'DIGESTING' | 'EXTRACTING' | 'AUDITING';

const VALID_THIRD_PARTY_TYPES: ReadonlySet<ThirdPartyContractType> = new Set([
    'LEASE',
    'SUBLEASE',
    'CESSION',
    'PURCHASE_SALE',
    'PROMISE_OF_SALE',
    'PURCHASE_OPTION_ART169',
    'UNILATERAL_PURCHASE_OPTION',
    'EXPLOITATION_CONTRACT',
    'USUFRUCT',
    'COMODATO',
    'SPECIAL_MANDATE',
    'MANDATE_OR_CESSION',
    'OTHER_NOTARIZED_TITLE',
]);

function normalizeThirdPartyType(raw?: unknown): ThirdPartyContractType {
    const upper = String(raw || '').trim().toUpperCase() as ThirdPartyContractType;
    if (VALID_THIRD_PARTY_TYPES.has(upper)) return upper;
    if (upper.includes('SUBARR')) return 'SUBLEASE';
    if (upper.includes('ARREND')) return 'LEASE';
    if (upper.includes('PROMESA')) return 'PROMISE_OF_SALE';
    if (upper.includes('COMPRA')) return 'PURCHASE_SALE';
    if (upper.includes('169')) return 'PURCHASE_OPTION_ART169';
    if (upper.includes('OPCION') || upper.includes('OPCIÓN')) return 'UNILATERAL_PURCHASE_OPTION';
    if (upper.includes('CESION') || upper.includes('CESIÓN')) return 'CESSION';
    if (upper.includes('USUFRUCT')) return 'USUFRUCT';
    if (upper.includes('COMODAT')) return 'COMODATO';
    if (upper.includes('MANDAT')) return 'SPECIAL_MANDATE';
    if (upper.includes('EXPLOT') || upper.includes('PIRQU')) return 'EXPLOITATION_CONTRACT';
    return 'OTHER_NOTARIZED_TITLE';
}

function normalizeIsoDate(raw?: unknown): string | null {
    const clean = String(raw || '').trim();
    if (!clean) return null;
    const match = clean.match(/^\d{4}-\d{2}-\d{2}/);
    return match ? match[0] : null;
}

function buildDiffItemsFromFacts(
    facts: DynamicContractFact[],
    deadlines: DynamicExtractedDeadline[]
): HitlComparisonDiffItem[] {
    const items: HitlComparisonDiffItem[] = [];
    facts.forEach((f, idx) => {
        items.push({
            id: f.factId || `fact_${idx}`,
            field: `${f.section} · ${f.label}`,
            current: '—',
            suggested: `${f.value}${f.unit ? ` ${f.unit}` : ''}`,
            sourcePage: f.sourcePage,
            confidence: f.confidence,
            severity: f.severity,
        });
    });
    deadlines.forEach((d, idx) => {
        items.push({
            id: d.deadlineId || `dl_${idx}`,
            field: `HITO · ${d.label}`,
            current: '—',
            suggested: `${d.dueDate.slice(0, 10)} (${d.consequence})`,
            sourcePage: d.sourcePage,
            severity: isIsoDateExpired(d.dueDate) ? 'CRITICAL' : 'ATTENTION',
        });
    });
    return items;
}

export const FaenaRegistrationModal: React.FC<FaenaRegistrationModalProps> = ({
    open,
    accountId,
    accountName,
    accountTaxId,
    onCancel,
    onCreated,
}) => {
    const { t } = useTranslation();

    const cdvFileRef = useRef<HTMLInputElement>(null);
    const tgrFileRef = useRef<HTMLInputElement>(null);
    const thirdFileRef = useRef<HTMLInputElement>(null);
    const instFileRef = useRef<HTMLInputElement>(null);
    const gapCdvFileRef = useRef<HTMLInputElement>(null);
    const gapTgrCertFileRef = useRef<HTMLInputElement>(null);
    const gapTgrReceiptFileRef = useRef<HTMLInputElement>(null);
    const gapThirdFileRef = useRef<HTMLInputElement>(null);
    const gapInstFileRef = useRef<HTMLInputElement>(null);
    const clarificationFileRef = useRef<HTMLInputElement>(null);
    const activeClarificationAlertRef = useRef<{ alertCode: string; alertId?: string } | null>(
        null
    );
    const auditSeqRef = useRef(0);

    const [step, setStep] = useState<WizardStep>(1);
    const [busyPhase, setBusyPhase] = useState<BusyPhase>('IDLE');
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    // Step 1
    const [projectName, setProjectName] = useState('');
    const [adoptedOfficialName, setAdoptedOfficialName] = useState(false);

    // Step 2: CDV
    const [cdvUpload, setCdvUpload] = useState<LegalPdfCasUploadResult | null>(null);
    const [cdvPreview, setCdvPreview] = useState<DocumentExtractionPreviewResponse | null>(null);

    // Step 3: Patente Minera TGR (Form. 40) + slot complementario en cierre Paso 5
    const [tgrUpload, setTgrUpload] = useState<LegalPdfCasUploadResult | null>(null);
    const [tgrPreview, setTgrPreview] = useState<DocumentExtractionPreviewResponse | null>(null);
    const [tgrComplementUpload, setTgrComplementUpload] =
        useState<LegalPdfCasUploadResult | null>(null);
    const [tgrComplementPreview, setTgrComplementPreview] =
        useState<DocumentExtractionPreviewResponse | null>(null);

    // Step 4: Third Party Notarized Document
    const [thirdUpload, setThirdUpload] = useState<LegalPdfCasUploadResult | null>(null);
    const [thirdPreview, setThirdPreview] = useState<DocumentExtractionPreviewResponse | null>(null);
    const [thirdApprovedMap, setThirdApprovedMap] = useState<Record<string, boolean>>({});

    // Step 5: Instrument (PROYECTO_DISENO | PEC | DECLARACION_MINERA)
    const [instrumentCategory, setInstrumentCategory] =
        useState<InstrumentCategory>('PROYECTO_DISENO');
    const [designTarget, setDesignTarget] = useState<DesignTargetInstrument>('PEC');
    const [instUpload, setInstUpload] = useState<LegalPdfCasUploadResult | null>(null);
    const [instPreview, setInstPreview] = useState<DocumentExtractionPreviewResponse | null>(null);
    const [instApprovedMap, setInstApprovedMap] = useState<Record<string, boolean>>({});

    // Step 6: Mesa Única de Cierre y Aclaración Documental
    const [clarificationDocs, setClarificationDocs] = useState<ClarificationDocument[]>([]);
    const [auditResult, setAuditResult] = useState<OnboardingAuditResponse | null>(null);
    const [auditLoading, setAuditLoading] = useState(false);

    // Final Step-Up OTP Commit
    const [stepUpOpen, setStepUpOpen] = useState(false);
    const [committing, setCommitting] = useState(false);

    const isBusy = busyPhase !== 'IDLE' || committing || auditLoading;

    const cdvTenureRaw = (cdvPreview?.extraction.structuredProposal?.tenure || {}) as Record<
        string,
        any
    >;
    const ownershipMatch = cdvPreview?.ownershipMatch || null;
    const requiresThirdParty = ownershipMatch
        ? ownershipMatch.requiresThirdPartyDocument
        : false;
    const isThirdPartyFlow = Boolean(cdvPreview && requiresThirdParty);
    const isOwnedMatched =
        ownershipMatch?.status === 'OWNED_AUTO_MATCHED' ||
        ownershipMatch?.status === 'OWNED_NAME_MATCH_CONFIRM';

    const extractedConcessionName = String(cdvTenureRaw.concessionName || '').trim();
    const canAdoptConcessionName =
        Boolean(extractedConcessionName) &&
        extractedConcessionName.toLowerCase() !== projectName.trim().toLowerCase();

    const cdvInscriptionRef = [
        cdvTenureRaw.fojas
            ? `Fs. ${cdvTenureRaw.fojas}${cdvTenureRaw.vuelta ? ' vta.' : ''}`
            : null,
        cdvTenureRaw.numero ? `N° ${cdvTenureRaw.numero}` : null,
        cdvTenureRaw.anio ? String(cdvTenureRaw.anio) : null,
    ]
        .filter(Boolean)
        .join(' · ');

    // Step 3: TGR Patent extraction & cross-check
    const tgrPatentRaw = (tgrPreview?.extraction.structuredProposal?.tgrPatent || {}) as Record<
        string,
        any
    >;
    const tgrSubtype = useMemo(
        () => resolveTgrDocumentSubtype(tgrPatentRaw),
        [tgrPatentRaw]
    );
    const tgrPaidYears = useMemo(
        () => resolveTgrPaidYearsFromRaw(tgrPatentRaw),
        [tgrPatentRaw]
    );
    const tgrEval = useMemo(
        () => evaluateTgrPatentClientStatus(tgrPaidYears),
        [tgrPaidYears]
    );
    const globalReconciliation = useMemo(
        () =>
            evaluateGlobalRegistrationGaps({
                cdvPreview,
                tgrPreview,
                tgrComplementPreview,
                thirdPreview,
                instPreview,
                isThirdPartyFlow,
                instrumentCategory,
            }),
        [
            cdvPreview,
            tgrPreview,
            tgrComplementPreview,
            thirdPreview,
            instPreview,
            isThirdPartyFlow,
            instrumentCategory,
        ]
    );

    // Step 3 Facts & Deadlines
    const thirdFacts = useMemo<DynamicContractFact[]>(() => {
        if (!thirdPreview) return [];
        const ext = thirdPreview.extraction;
        return [
            ...(ext.criticalFacts || ext.digest?.criticalFacts || []),
            ...(ext.privateEconomicFacts || []),
        ];
    }, [thirdPreview]);

    const thirdDeadlines = useMemo<DynamicExtractedDeadline[]>(() => {
        if (!thirdPreview) return [];
        return (
            thirdPreview.extraction.extractedDeadlines ||
            thirdPreview.extraction.digest?.extractedDeadlines ||
            []
        );
    }, [thirdPreview]);

    const thirdDiffItems = useMemo(
        () => buildDiffItemsFromFacts(thirdFacts, thirdDeadlines),
        [thirdFacts, thirdDeadlines]
    );

    // Step 4 Instrument Digest + Facts + Media
    const instFacts = useMemo<DynamicContractFact[]>(() => {
        if (!instPreview) return [];
        return (
            instPreview.extraction.instrumentDigest?.criticalFacts ||
            instPreview.extraction.criticalFacts ||
            instPreview.extraction.digest?.criticalFacts ||
            []
        );
    }, [instPreview]);

    const instDeadlines = useMemo<DynamicExtractedDeadline[]>(() => {
        if (!instPreview) return [];
        return (
            instPreview.extraction.instrumentDigest?.extractedDeadlines ||
            instPreview.extraction.extractedDeadlines ||
            instPreview.extraction.digest?.extractedDeadlines ||
            []
        );
    }, [instPreview]);

    const instMedia = useMemo<ExtractedProjectMedia[]>(() => {
        if (!instPreview) return [];
        return (
            instPreview.extractedMedia ||
            instPreview.extraction.extractedMedia ||
            instPreview.extraction.instrumentDigest?.extractedMedia ||
            []
        );
    }, [instPreview]);

    const instDiffItems = useMemo(
        () => buildDiffItemsFromFacts(instFacts, instDeadlines),
        [instFacts, instDeadlines]
    );

    const instExpiryIso = normalizeIsoDate(
        instPreview?.extraction.instrumentDigest?.expiryDate ||
            instPreview?.extraction.structuredProposal?.sernageomin?.expiryDate
    );

    // Progress percentage for M3LinearProgress
    const progressValue = useMemo(() => Math.round((step / 6) * 100), [step]);

    // Build payload without stepUpProof / confirmationKeyword (for canonical SHA-256 hash & commit)
    const { onboardingBasePayload, auditTenure } = useMemo<{
        onboardingBasePayload: Omit<
            ProjectOnboardingCommitPayload,
            'confirmationKeyword' | 'stepUpProof'
        >;
        auditTenure: OnboardingTenureInput | null;
    }>(() => {
        const cleanName = projectName.trim();
        const locHints = cdvPreview?.extraction.locationHints || tgrPreview?.extraction.locationHints;
        const region = String(
            cdvTenureRaw.region || locHints?.region || tgrPatentRaw.region || ''
        ).trim();
        const commune = String(
            cdvTenureRaw.commune || locHints?.commune || tgrPatentRaw.commune || ''
        ).trim();

        let geoFix: ProjectOnboardingCommitPayload['geoFix'] = null;
        if (locHints) {
            try {
                if (
                    typeof locHints.lat === 'number' &&
                    typeof locHints.lng === 'number' &&
                    Number.isFinite(locHints.lat) &&
                    Number.isFinite(locHints.lng)
                ) {
                    geoFix = buildCanonicalGeoFix({
                        lat: locHints.lat,
                        lng: locHints.lng,
                        source: 'BACKEND_GEOCODER',
                        forcedZone: locHints.utmZone,
                    });
                } else if (
                    typeof locHints.eastingM === 'number' &&
                    typeof locHints.northingM === 'number' &&
                    Number.isFinite(locHints.eastingM) &&
                    Number.isFinite(locHints.northingM)
                ) {
                    const zone = locHints.utmZone || 19;
                    const coords = utmToWgs84({
                        zone,
                        hemisphere: 'S',
                        eastingM: locHints.eastingM,
                        northingM: locHints.northingM,
                    });
                    geoFix = buildCanonicalGeoFix({
                        lat: coords.lat,
                        lng: coords.lng,
                        source: 'BACKEND_GEOCODER',
                        forcedZone: zone,
                    });
                }
            } catch {
                geoFix = null;
            }
        }

        // Third-party contract object (when Step 4 was completed)
        let thirdPartyContract: ThirdPartyMiningContract | null = null;
        let thirdPartyDocument: ProjectOnboardingCommitPayload['thirdPartyDocument'] = null;

        if (isThirdPartyFlow && thirdUpload && thirdPreview) {
            const ext = thirdPreview.extraction;
            const rawThird = (ext.structuredProposal?.tenure?.thirdPartyContract ||
                ext.structuredProposal?.thirdPartyContract ||
                {}) as Record<string, any>;

            const approvedRegularFacts = (ext.criticalFacts || ext.digest?.criticalFacts || []).filter(
                (f, idx) => {
                    const key = f.factId || `fact_${idx}`;
                    return thirdApprovedMap[key] !== false;
                }
            );
            const regularOffset = (ext.criticalFacts || ext.digest?.criticalFacts || []).length;
            const approvedEconomicFacts = (ext.privateEconomicFacts || []).filter((f, idx) => {
                const key = f.factId || `fact_${regularOffset + idx}`;
                return thirdApprovedMap[key] !== false;
            });
            const approvedDeadlines = thirdDeadlines.filter((d, idx) => {
                const key = d.deadlineId || `dl_${idx}`;
                return thirdApprovedMap[key] !== false;
            });

            const cType = normalizeThirdPartyType(
                rawThird.contractType || ext.digest?.modality || ext.summaryTitle
            );
            thirdPartyContract = {
                contractType: cType,
                customTitleLabel:
                    String(rawThird.customTitleLabel || ext.summaryTitle || '').trim() || null,
                grantorName:
                    String(
                        rawThird.grantorName ||
                            cdvTenureRaw.registeredOwnerName ||
                            ext.digest?.buyerEntityName ||
                            'TITULAR TERCERO'
                    ).trim(),
                grantorTaxId: String(
                    rawThird.grantorTaxId || cdvTenureRaw.registeredOwnerTaxId || ''
                ).trim(),
                startDate: normalizeIsoDate(rawThird.startDate),
                endDate: normalizeIsoDate(rawThird.endDate),
                isIndefinite: Boolean(rawThird.isIndefinite),
                notaryOrRegistryRef: String(rawThird.notaryOrRegistryRef || '').trim(),
                repertorioNumber: String(rawThird.repertorioNumber || '').trim() || null,
                notarizationDate: normalizeIsoDate(rawThird.notarizationDate),
                hipotecasInscribed: Boolean(rawThird.hipotecasInscribed),
                hasCommercialFacultyEnami:
                    typeof rawThird.hasCommercialFacultyEnami === 'boolean'
                        ? rawThird.hasCommercialFacultyEnami
                        : null,
                patentPayerParty: rawThird.patentPayerParty || null,
                executiveSummary: String(ext.executiveSummary || '').trim() || null,
                criticalFacts: approvedRegularFacts,
                extractedDeadlines: approvedDeadlines,
                contractCasSha256: thirdUpload.sha256,
                downloadUrl: thirdUpload.descriptor.downloadUrl || null,
                fileName: thirdUpload.filename,
                originalBytes: thirdUpload.originalBytes,
                optimizedBytes: thirdUpload.optimizedBytes,
                savingsPct: thirdUpload.savingsPct,
            };

            thirdPartyDocument = {
                casSha256: thirdUpload.sha256,
                downloadUrl: thirdUpload.descriptor.downloadUrl || null,
                fileName: thirdUpload.filename,
                originalBytes: thirdUpload.originalBytes,
                optimizedBytes: thirdUpload.optimizedBytes,
                savingsPct: thirdUpload.savingsPct,
                executiveSummary: String(ext.executiveSummary || '').trim() || null,
                criticalFacts: approvedRegularFacts,
                privateEconomicFacts: approvedEconomicFacts,
                extractedDeadlines: approvedDeadlines,
            };
        }

        // Combined Tenure input from Step 2 (CDV) + Step 3 (Patente TGR) + Step 4 (Tercero) + Reconciliación Paso 5
        const tgrPairs: Array<{
            upload: LegalPdfCasUploadResult;
            preview: DocumentExtractionPreviewResponse;
            subtype: TgrDocumentSubtype;
            raw: Record<string, any>;
        }> = [];
        if (tgrUpload && tgrPreview) {
            const raw = (tgrPreview.extraction.structuredProposal?.tgrPatent || {}) as Record<
                string,
                any
            >;
            tgrPairs.push({
                upload: tgrUpload,
                preview: tgrPreview,
                subtype: resolveTgrDocumentSubtype(raw),
                raw,
            });
        }
        if (tgrComplementUpload && tgrComplementPreview) {
            const raw = (tgrComplementPreview.extraction.structuredProposal?.tgrPatent ||
                {}) as Record<string, any>;
            tgrPairs.push({
                upload: tgrComplementUpload,
                preview: tgrComplementPreview,
                subtype: resolveTgrDocumentSubtype(raw),
                raw,
            });
        }
        const certPair = tgrPairs.find((p) => p.subtype === 'CERTIFICADO_PAGO') || null;
        const receiptPair =
            tgrPairs.find((p) => p.subtype === 'COMPROBANTE_TRANSACCION') || null;
        const mainTgrPair = certPair || receiptPair || null;
        const coexistingReceiptPair = certPair && receiptPair ? receiptPair : null;

        const hasCdv = Boolean(cdvUpload && cdvPreview);
        const hasTgr = Boolean(mainTgrPair);
        const mainTgrRaw = mainTgrPair?.raw || {};
        const certRaw = certPair?.raw || {};
        const receiptRaw = receiptPair?.raw || {};

        let tenure: OnboardingTenureInput | null = null;
        let cdvDocument: ProjectOnboardingCommitPayload['cdvDocument'] = null;
        let tgrPatentDocument: ProjectOnboardingCommitPayload['tgrPatentDocument'] = null;
        let tgrReceiptDocument: ProjectOnboardingCommitPayload['tgrReceiptDocument'] = null;

        if (hasCdv || hasTgr || (isThirdPartyFlow && thirdPartyContract) || isThirdPartyFlow) {
            const rawAnio = Number(cdvTenureRaw.anio);
            const cdvSurface = Number(cdvTenureRaw.surfaceHa);
            const resolvedSurface =
                hasCdv && Number.isFinite(cdvSurface) && cdvSurface > 0
                    ? cdvSurface
                    : globalReconciliation.resolvedSurfaceHa;

            const rawCrs = String(cdvTenureRaw.crsDatum || 'SIRGAS-Chile');
            const crsDatum: 'SIRGAS-Chile' | 'WGS84' | 'PSAD56' =
                rawCrs === 'PSAD56' || rawCrs === 'WGS84' ? rawCrs : 'SIRGAS-Chile';
            const rawConcessionType = String(
                cdvTenureRaw.concessionType || certRaw.concessionType || ''
            ).toUpperCase();
            const concessionType: 'EXPLOITATION' | 'EXPLORATION' =
                rawConcessionType === 'EXPLORATION' ? 'EXPLORATION' : 'EXPLOITATION';

            const resolvedRol = String(
                cdvTenureRaw.rolNacionalMinero || globalReconciliation.resolvedRol || ''
            ).trim();
            const resolvedOwnerTaxId = String(
                cdvTenureRaw.registeredOwnerTaxId ||
                    mainTgrRaw.ownerTaxId ||
                    (isOwnedMatched ? accountTaxId || '' : '')
            ).trim();
            const resolvedOwnerName = String(
                cdvTenureRaw.registeredOwnerName ||
                    (isOwnedMatched ? accountName || '' : '') ||
                    certRaw.ownerName ||
                    certRaw.payerName ||
                    ''
            ).trim();
            const resolvedConcessionName =
                extractedConcessionName || String(certRaw.concessionName || '').trim();

            const receiptYears = receiptPair ? resolveTgrPaidYearsFromRaw(receiptRaw) : [];
            const receiptLatestYear =
                typeof receiptRaw.latestPaidYear === 'number' &&
                Number.isInteger(receiptRaw.latestPaidYear)
                    ? receiptRaw.latestPaidYear
                    : receiptYears.length > 0
                      ? receiptYears[receiptYears.length - 1]
                      : null;

            const cleanStrOrNull = (v: unknown): string | null => {
                const s = String(v || '').trim();
                return s ? s : null;
            };
            const posIntOrNull = (v: unknown): number | null => {
                const n = Number(v);
                return Number.isInteger(n) && n > 0 ? n : null;
            };
            const nonNegNumOrNull = (v: unknown): number | null => {
                const n = Number(v);
                return typeof v === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
            };
            const validYearOrNull = (v: unknown, min: number, max: number): number | null => {
                const n = Number(v);
                return Number.isInteger(n) && n >= min && n <= max ? n : null;
            };

            const combinedTgrStatus = globalReconciliation.tgrEval.status;

            tenure = {
                conservadorMinas: hasCdv
                    ? String(cdvTenureRaw.conservadorMinas || '').trim()
                    : '',
                registroTipo:
                    hasCdv && cdvTenureRaw.registroTipo === 'DESCUBRIMIENTOS'
                        ? 'DESCUBRIMIENTOS'
                        : hasCdv && cdvTenureRaw.registroTipo === 'PROPIEDAD'
                          ? 'PROPIEDAD'
                          : null,
                fojas: hasCdv ? String(cdvTenureRaw.fojas || '').trim() : '',
                vuelta:
                    hasCdv && typeof cdvTenureRaw.vuelta === 'boolean'
                        ? cdvTenureRaw.vuelta
                        : null,
                numero: hasCdv ? String(cdvTenureRaw.numero || '').trim() : '',
                anio:
                    hasCdv && Number.isInteger(rawAnio) && rawAnio >= 1900 && rawAnio <= 2100
                        ? rawAnio
                        : null,
                concessionName: resolvedConcessionName,
                cantidadPertenencias:
                    hasCdv &&
                    typeof cdvTenureRaw.cantidadPertenencias === 'number' &&
                    cdvTenureRaw.cantidadPertenencias > 0
                        ? Math.round(cdvTenureRaw.cantidadPertenencias)
                        : null,
                concessionType,
                commune,
                region,
                surfaceHa: resolvedSurface,
                rolNacionalMinero: resolvedRol,
                crsDatum,
                registeredOwnerName: resolvedOwnerName,
                registeredOwnerTaxId: resolvedOwnerTaxId,
                cdvIssueDate: hasCdv ? normalizeIsoDate(cdvTenureRaw.cdvIssueDate) : null,
                cdvFreshnessStatus: hasCdv
                    ? cdvPreview?.extraction.cdvFreshnessStatus || null
                    : null,
                cdvAdditionalFacts: hasCdv ? cdvPreview?.extraction.additionalFacts || [] : [],
                cdvCasSha256: cdvUpload?.sha256 || null,
                cdvDownloadUrl: cdvUpload?.descriptor.downloadUrl || null,
                cdvFileName: cdvUpload?.filename || null,
                ...(cdvUpload
                    ? {
                          cdvOriginalBytes: cdvUpload.originalBytes,
                          cdvOptimizedBytes: cdvUpload.optimizedBytes,
                          cdvSavingsPct: cdvUpload.savingsPct,
                      }
                    : {}),
                tgrPatentPaidYears: hasTgr
                    ? globalReconciliation.combinedPaidYears
                    : Array.isArray(cdvTenureRaw.tgrPatentPaidYears)
                      ? cdvTenureRaw.tgrPatentPaidYears
                      : [],
                tgrPatentReducedBenefit: certPair
                    ? Boolean(certRaw.reducedBenefit)
                    : Boolean(cdvTenureRaw.tgrPatentReducedBenefit),
                tgrPatentCasSha256: mainTgrPair?.upload.sha256 || null,
                tgrPatentDownloadUrl: mainTgrPair?.upload.descriptor.downloadUrl || null,
                tgrPatentFileName: mainTgrPair?.upload.filename || null,
                ...(mainTgrPair
                    ? {
                          tgrPatentOriginalBytes: mainTgrPair.upload.originalBytes,
                          tgrPatentOptimizedBytes: mainTgrPair.upload.optimizedBytes,
                          tgrPatentSavingsPct: mainTgrPair.upload.savingsPct,
                      }
                    : {}),
                tgrPatentFolio: hasTgr ? cleanStrOrNull(mainTgrRaw.folioNumber) : null,
                tgrPatentPaymentDate: hasTgr ? normalizeIsoDate(mainTgrRaw.paymentDate) : null,
                tgrPatentPeriodEndDate: hasTgr
                    ? normalizeIsoDate(mainTgrRaw.periodEndDate) ||
                      globalReconciliation.tgrEval.coveredUntil
                    : null,
                tgrPatentStatus: hasTgr
                    ? combinedTgrStatus === 'OVERDUE'
                        ? 'OVERDUE'
                        : combinedTgrStatus === 'MISSING'
                          ? 'MISSING'
                          : 'VALID'
                    : null,
                tgrPatentConcessionName: certPair
                    ? cleanStrOrNull(certRaw.concessionName)
                    : null,
                tgrPatentCommune: certPair ? cleanStrOrNull(certRaw.commune) : null,
                tgrDocumentSubtype: mainTgrPair ? mainTgrPair.subtype : null,
                tgrCertificateNumber: certPair
                    ? cleanStrOrNull(certRaw.certificateNumber)
                    : null,
                tgrPayerName: certPair
                    ? cleanStrOrNull(certRaw.payerName || certRaw.ownerName)
                    : null,
                tgrPayerTaxId: hasTgr ? cleanStrOrNull(mainTgrRaw.ownerTaxId) : null,
                tgrCantidadPertenencias: certPair
                    ? posIntOrNull(certRaw.cantidadPertenencias)
                    : null,
                tgrUbicacionPertenencia: certPair
                    ? cleanStrOrNull(certRaw.ubicacionPertenencia)
                    : null,
                tgrRegistroTipo:
                    certPair &&
                    (certRaw.registroTipo === 'PROPIEDAD' ||
                        certRaw.registroTipo === 'DESCUBRIMIENTOS')
                        ? certRaw.registroTipo
                        : null,
                tgrFojas: certPair ? cleanStrOrNull(certRaw.fojas) : null,
                tgrNumero: certPair ? cleanStrOrNull(certRaw.numero) : null,
                tgrAnio: certPair ? validYearOrNull(certRaw.anio, 1900, 2100) : null,
                tgrConservadorComuna: certPair
                    ? cleanStrOrNull(certRaw.conservadorComuna)
                    : null,
                tgrTasaAnual: certPair ? cleanStrOrNull(certRaw.tasaAnual) : null,
                tgrValorUtm: certPair ? nonNegNumOrNull(certRaw.valorUtm) : null,
                tgrValorUtmMesPago: certPair ? nonNegNumOrNull(certRaw.valorUtmMesPago) : null,
                tgrTotalPagadoClp: hasTgr ? nonNegNumOrNull(mainTgrRaw.totalPagadoClp) : null,
                tgrSancionArt149Clp: certPair ? nonNegNumOrNull(certRaw.sancionArt149Clp) : null,
                tgrLatePaymentWithSurcharge: hasTgr
                    ? typeof mainTgrRaw.latePaymentWithSurcharge === 'boolean'
                        ? mainTgrRaw.latePaymentWithSurcharge
                        : null
                    : null,
                ...(receiptPair
                    ? {
                          tgrReceiptCasSha256: receiptPair.upload.sha256,
                          tgrReceiptFilename: receiptPair.upload.filename,
                          tgrReceiptFolio: cleanStrOrNull(receiptRaw.folioNumber),
                          tgrReceiptPaidYear: validYearOrNull(receiptLatestYear, 1990, 2100),
                          tgrReceiptDueDate: normalizeIsoDate(receiptRaw.dueDate),
                          tgrReceiptPaymentDate: normalizeIsoDate(receiptRaw.paymentDate),
                          tgrReceiptTotalPaidClp: nonNegNumOrNull(receiptRaw.totalPagadoClp),
                          tgrReceiptBankInstitution: cleanStrOrNull(receiptRaw.bankInstitution),
                          tgrReceiptTransactionId: cleanStrOrNull(receiptRaw.transactionId),
                          tgrReceiptPayerTaxId: cleanStrOrNull(receiptRaw.ownerTaxId),
                          tgrReceiptOriginalBytes: receiptPair.upload.originalBytes,
                          tgrReceiptOptimizedBytes: receiptPair.upload.optimizedBytes,
                          tgrReceiptSavingsPct: receiptPair.upload.savingsPct,
                      }
                    : {}),
                ownershipMatchStatus: ownershipMatch?.status || null,
                exploitationTitleType:
                    isThirdPartyFlow && thirdPartyContract
                        ? thirdPartyContract.contractType
                        : isThirdPartyFlow
                          ? 'OTHER_NOTARIZED_TITLE'
                          : 'OWNED',
                thirdPartyContract,
            };
        }

        if (cdvUpload && cdvPreview) {
            cdvDocument = {
                casSha256: cdvUpload.sha256,
                downloadUrl: cdvUpload.descriptor.downloadUrl || null,
                fileName: cdvUpload.filename,
                originalBytes: cdvUpload.originalBytes,
                optimizedBytes: cdvUpload.optimizedBytes,
                savingsPct: cdvUpload.savingsPct,
                extractedFacts: cdvPreview.extraction.additionalFacts || [],
                extractedDeadlines: cdvPreview.extraction.extractedDeadlines || [],
            };
        }

        if (mainTgrPair) {
            tgrPatentDocument = {
                casSha256: mainTgrPair.upload.sha256,
                downloadUrl: mainTgrPair.upload.descriptor.downloadUrl || null,
                fileName: mainTgrPair.upload.filename,
                originalBytes: mainTgrPair.upload.originalBytes,
                optimizedBytes: mainTgrPair.upload.optimizedBytes,
                savingsPct: mainTgrPair.upload.savingsPct,
                documentSubtype: mainTgrPair.subtype,
                extractedFacts:
                    mainTgrPair.preview.extraction.additionalFacts ||
                    mainTgrPair.preview.extraction.criticalFacts ||
                    [],
                extractedDeadlines: mainTgrPair.preview.extraction.extractedDeadlines || [],
            };
        }

        if (coexistingReceiptPair) {
            tgrReceiptDocument = {
                casSha256: coexistingReceiptPair.upload.sha256,
                downloadUrl: coexistingReceiptPair.upload.descriptor.downloadUrl || null,
                fileName: coexistingReceiptPair.upload.filename,
                originalBytes: coexistingReceiptPair.upload.originalBytes,
                optimizedBytes: coexistingReceiptPair.upload.optimizedBytes,
                savingsPct: coexistingReceiptPair.upload.savingsPct,
                documentSubtype: 'COMPROBANTE_TRANSACCION',
                extractedFacts:
                    coexistingReceiptPair.preview.extraction.additionalFacts ||
                    coexistingReceiptPair.preview.extraction.criticalFacts ||
                    [],
                extractedDeadlines:
                    coexistingReceiptPair.preview.extraction.extractedDeadlines || [],
            };
        }

        // Step 5 Instrument Digest
        let instrumentDigest: InstrumentDigest | null = null;
        let sernageominPatch: ProjectOnboardingCommitPayload['sernageomin'] = undefined;
        let regulatoryStage: ProjectOnboardingCommitPayload['regulatoryStage'] =
            'DESIGN_NO_EXPLOITATION';

        if (instrumentCategory === 'DECLARACION_MINERA') {
            regulatoryStage = 'DECLARACION_MINERA';
        } else if (instrumentCategory === 'PEC') {
            const tpm =
                instPreview?.extraction.instrumentDigest?.authorizedMonthlyTpm ??
                instPreview?.extraction.structuredProposal?.sernageomin?.authorizedMonthlyTpm;
            regulatoryStage =
                typeof tpm === 'number' && tpm > 5000
                    ? 'REGIMEN_GENERAL_MEDIANA'
                    : 'PROYECTO_MINERO_PEQUENA';
        }

        if (instrumentCategory !== 'PROYECTO_DISENO' && instUpload && instPreview) {
            const rawDigest = instPreview.extraction.instrumentDigest;
            const rawSerna = (instPreview.extraction.structuredProposal?.sernageomin ||
                {}) as Record<string, any>;

            const approvedInstFacts = instFacts.filter((f, idx) => {
                const key = f.factId || `fact_${idx}`;
                return instApprovedMap[key] !== false;
            });
            const approvedInstDeadlines = instDeadlines.filter((d, idx) => {
                const key = d.deadlineId || `dl_${idx}`;
                return instApprovedMap[key] !== false;
            });

            instrumentDigest = {
                instrumentCategory,
                regulatorySubRegime: rawDigest?.regulatorySubRegime || null,
                originalDocumentTitle:
                    rawDigest?.originalDocumentTitle ||
                    instPreview.extraction.summaryTitle ||
                    null,
                resolutionNumber:
                    rawDigest?.resolutionNumber ||
                    String(rawSerna.resolutionNumber || '').trim() ||
                    null,
                resolutionDate: normalizeIsoDate(
                    rawDigest?.resolutionDate || rawSerna.resolutionDate
                ),
                expiryDate: normalizeIsoDate(rawDigest?.expiryDate || rawSerna.expiryDate),
                authorizedMonthlyTpm:
                    typeof rawDigest?.authorizedMonthlyTpm === 'number'
                        ? rawDigest.authorizedMonthlyTpm
                        : typeof rawSerna.authorizedMonthlyTpm === 'number'
                          ? rawSerna.authorizedMonthlyTpm
                          : null,
                usefulLifeYears:
                    typeof rawDigest?.usefulLifeYears === 'number'
                        ? rawDigest.usefulLifeYears
                        : null,
                extractionMethod: rawDigest?.extractionMethod || null,
                executiveSummary:
                    rawDigest?.executiveSummary ||
                    instPreview.extraction.executiveSummary ||
                    null,
                criticalFacts: approvedInstFacts,
                extractedDeadlines: approvedInstDeadlines,
                extractedMedia: instMedia,
                casSha256: instUpload.sha256,
                downloadUrl: instUpload.descriptor.downloadUrl || null,
                fileName: instUpload.filename,
                originalBytes: instUpload.originalBytes,
                optimizedBytes: instUpload.optimizedBytes,
                savingsPct: instUpload.savingsPct,
            };

            sernageominPatch = {
                resolutionNumber: instrumentDigest.resolutionNumber || '',
                resolutionDate: instrumentDigest.resolutionDate || null,
                expiryDate: instrumentDigest.expiryDate || null,
                authorizedMonthlyTpm: instrumentDigest.authorizedMonthlyTpm ?? null,
                resolutionCasSha256: instUpload.sha256,
            };
        }

        return {
            onboardingBasePayload: {
                projectName: cleanName,
                projectCode: '',
                countryCode: 'CL',
                region,
                commune,
                mineralTargets: [],
                geoFix,
                tenure,
                ownershipMatch,
                cdvDocument,
                tgrPatentDocument,
                tgrReceiptDocument,
                thirdPartyContract,
                thirdPartyDocument,
                instrumentCategory,
                regulatoryStage,
                designTargetInstrument:
                    instrumentCategory === 'PROYECTO_DISENO' ? designTarget : null,
                designModuleStatus:
                    instrumentCategory === 'PROYECTO_DISENO' ? 'PENDING_DEVELOPMENT' : 'ACTIVE',
                sernageomin: sernageominPatch,
                instrumentDigest,
                kmzAsset: null,
                clarificationDocuments: clarificationDocs,
            },
            auditTenure: tenure,
        };
    }, [
        projectName,
        cdvPreview,
        cdvTenureRaw,
        cdvUpload,
        tgrPreview,
        tgrUpload,
        tgrComplementPreview,
        tgrComplementUpload,
        globalReconciliation,
        extractedConcessionName,
        isOwnedMatched,
        accountName,
        accountTaxId,
        ownershipMatch,
        requiresThirdParty,
        isThirdPartyFlow,
        thirdUpload,
        thirdPreview,
        thirdApprovedMap,
        thirdDeadlines,
        instrumentCategory,
        designTarget,
        instUpload,
        instPreview,
        instFacts,
        instDeadlines,
        instApprovedMap,
        instMedia,
        clarificationDocs,
    ]);

    const onboardingAuditPayload = useMemo<OnboardingAuditPayload>(() => {
        const tgrList = [tgrPreview, tgrComplementPreview].filter(
            (p): p is DocumentExtractionPreviewResponse => Boolean(p)
        );
        const hasTgrCertificate = tgrList.some(
            (p) =>
                resolveTgrDocumentSubtype(p.extraction.structuredProposal?.tgrPatent) ===
                'CERTIFICADO_PAGO'
        );
        const hasTgrReceipt = tgrList.some(
            (p) =>
                resolveTgrDocumentSubtype(p.extraction.structuredProposal?.tgrPatent) ===
                'COMPROBANTE_TRANSACCION'
        );
        return {
            projectName: onboardingBasePayload.projectName,
            instrumentCategory: onboardingBasePayload.instrumentCategory,
            designTargetInstrument: onboardingBasePayload.designTargetInstrument,
            tenure: auditTenure,
            hasCdvDocument: Boolean(cdvUpload && cdvPreview),
            hasTgrCertificate,
            hasTgrReceipt,
            hasThirdPartyDocument: Boolean(thirdUpload && thirdPreview),
            hasInstrumentDocument: Boolean(instUpload && instPreview),
            sernageomin: onboardingBasePayload.sernageomin
                ? {
                      resolutionNumber: onboardingBasePayload.sernageomin.resolutionNumber,
                      resolutionDate: onboardingBasePayload.sernageomin.resolutionDate,
                      expiryDate: onboardingBasePayload.sernageomin.expiryDate,
                      authorizedMonthlyTpm: onboardingBasePayload.sernageomin.authorizedMonthlyTpm,
                  }
                : null,
            clarificationDocuments: clarificationDocs,
        };
    }, [
        onboardingBasePayload,
        auditTenure,
        cdvUpload,
        cdvPreview,
        tgrPreview,
        tgrComplementPreview,
        thirdUpload,
        thirdPreview,
        instUpload,
        instPreview,
        clarificationDocs,
    ]);

    useEffect(() => {
        if (!open || step !== 6) return;
        const seq = ++auditSeqRef.current;
        setAuditLoading(true);
        b2bProjectsService
            .auditProjectOnboarding(onboardingAuditPayload, accountId)
            .then((res) => {
                if (auditSeqRef.current === seq) {
                    setAuditResult(res);
                }
            })
            .catch(() => {
                if (auditSeqRef.current === seq) {
                    setAuditResult(null);
                }
            })
            .finally(() => {
                if (auditSeqRef.current === seq) {
                    setAuditLoading(false);
                }
            });
    }, [open, step, onboardingAuditPayload, accountId]);

    const localCrossConflicts = useMemo(
        () =>
            evaluateLocalCrossDocumentConflicts({
                cdvPreview,
                tgrPreview,
                tgrComplementPreview,
                instPreview,
                isThirdPartyFlow,
                thirdGrantorName: onboardingBasePayload.thirdPartyContract?.grantorName || null,
                thirdGrantorTaxId: onboardingBasePayload.thirdPartyContract?.grantorTaxId || null,
                thirdEndDate: onboardingBasePayload.thirdPartyContract?.endDate || null,
                thirdIsIndefinite: onboardingBasePayload.thirdPartyContract?.isIndefinite || false,
                instrumentCategory,
                clarificationDocs,
            }),
        [
            cdvPreview,
            tgrPreview,
            tgrComplementPreview,
            instPreview,
            isThirdPartyFlow,
            onboardingBasePayload,
            instrumentCategory,
            clarificationDocs,
        ]
    );

    if (!open) return null;

    const handleUploadCdv = async (file: File) => {
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setErrorMsg(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setErrorMsg(null);
        setBusyPhase('DIGESTING');
        try {
            const uploaded = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                accountId,
                accessTier: 'PROJECT_SCOPED',
            });
            setCdvUpload(uploaded);
            setBusyPhase('EXTRACTING');
            const preview = await b2bProjectsService.extractDocumentPreview(
                {
                    casSha256: uploaded.sha256,
                    documentKind: 'CDV',
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    projectNameDraft: projectName.trim() || undefined,
                    harvestVisuals: false,
                },
                accountId
            );
            setCdvPreview(preview);
            setAdoptedOfficialName(false);
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_digest.err_extract'));
        } finally {
            setBusyPhase('IDLE');
        }
    };

    const handleUploadTgr = async (file: File) => {
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setErrorMsg(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setErrorMsg(null);
        setBusyPhase('DIGESTING');
        try {
            const uploaded = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                accountId,
                accessTier: 'PROJECT_SCOPED',
            });
            setTgrUpload(uploaded);
            setBusyPhase('EXTRACTING');
            const preview = await b2bProjectsService.extractDocumentPreview(
                {
                    casSha256: uploaded.sha256,
                    documentKind: 'PATENTE_TGR',
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    projectNameDraft: projectName.trim() || undefined,
                    harvestVisuals: false,
                },
                accountId
            );
            setTgrPreview(preview);
            if (tgrComplementPreview) {
                const newSub = resolveTgrDocumentSubtype(
                    preview.extraction.structuredProposal?.tgrPatent
                );
                const compSub = resolveTgrDocumentSubtype(
                    tgrComplementPreview.extraction.structuredProposal?.tgrPatent
                );
                if (compSub === newSub) {
                    setTgrComplementUpload(null);
                    setTgrComplementPreview(null);
                }
            }
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_digest.err_extract'));
        } finally {
            setBusyPhase('IDLE');
        }
    };

    const handleUploadTgrComplement = async (file: File) => {
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setErrorMsg(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setErrorMsg(null);
        setBusyPhase('DIGESTING');
        try {
            const uploaded = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                accountId,
                accessTier: 'PROJECT_SCOPED',
            });
            setBusyPhase('EXTRACTING');
            const preview = await b2bProjectsService.extractDocumentPreview(
                {
                    casSha256: uploaded.sha256,
                    documentKind: 'PATENTE_TGR',
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    projectNameDraft: projectName.trim() || undefined,
                    harvestVisuals: false,
                },
                accountId
            );
            if (!tgrPreview) {
                setTgrUpload(uploaded);
                setTgrPreview(preview);
            } else {
                const primarySub = resolveTgrDocumentSubtype(
                    tgrPreview.extraction.structuredProposal?.tgrPatent
                );
                const incomingSub = resolveTgrDocumentSubtype(
                    preview.extraction.structuredProposal?.tgrPatent
                );
                if (primarySub !== incomingSub) {
                    setTgrComplementUpload(uploaded);
                    setTgrComplementPreview(preview);
                } else {
                    setTgrUpload(uploaded);
                    setTgrPreview(preview);
                }
            }
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_digest.err_extract'));
        } finally {
            setBusyPhase('IDLE');
        }
    };

    const handleUploadThirdParty = async (file: File) => {
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setErrorMsg(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        setErrorMsg(null);
        setBusyPhase('DIGESTING');
        try {
            const uploaded = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                accountId,
                accessTier: 'CONTRACTUAL_PRIVATE',
            });
            setThirdUpload(uploaded);
            setBusyPhase('EXTRACTING');
            const preview = await b2bProjectsService.extractDocumentPreview(
                {
                    casSha256: uploaded.sha256,
                    documentKind: 'CONTRATO_TERCERO',
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    projectNameDraft: projectName.trim() || undefined,
                    harvestVisuals: false,
                },
                accountId
            );
            setThirdPreview(preview);
            const initMap: Record<string, boolean> = {};
            const allFacts = [
                ...(preview.extraction.criticalFacts ||
                    preview.extraction.digest?.criticalFacts ||
                    []),
                ...(preview.extraction.privateEconomicFacts || []),
            ];
            const allDls =
                preview.extraction.extractedDeadlines ||
                preview.extraction.digest?.extractedDeadlines ||
                [];
            buildDiffItemsFromFacts(allFacts, allDls).forEach((item, idx) => {
                initMap[getHitlDiffItemKey(item, idx)] = true;
            });
            setThirdApprovedMap(initMap);
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_digest.err_extract'));
        } finally {
            setBusyPhase('IDLE');
        }
    };

    const handleUploadInstrument = async (file: File) => {
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setErrorMsg(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        if (instrumentCategory === 'PROYECTO_DISENO') return;
        setErrorMsg(null);
        setBusyPhase('DIGESTING');
        try {
            const uploaded = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                accountId,
                accessTier: 'PROJECT_SCOPED',
            });
            setInstUpload(uploaded);
            setBusyPhase('EXTRACTING');
            const preview = await b2bProjectsService.extractDocumentPreview(
                {
                    casSha256: uploaded.sha256,
                    documentKind: instrumentCategory === 'DECLARACION_MINERA' ? 'DECLARACION_MINERA' : 'PEC',
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    projectNameDraft: projectName.trim() || undefined,
                    harvestVisuals: true,
                },
                accountId
            );
            setInstPreview(preview);
            const initMap: Record<string, boolean> = {};
            const facts =
                preview.extraction.instrumentDigest?.criticalFacts ||
                preview.extraction.criticalFacts ||
                preview.extraction.digest?.criticalFacts ||
                [];
            const dls =
                preview.extraction.instrumentDigest?.extractedDeadlines ||
                preview.extraction.extractedDeadlines ||
                preview.extraction.digest?.extractedDeadlines ||
                [];
            buildDiffItemsFromFacts(facts, dls).forEach((item, idx) => {
                initMap[getHitlDiffItemKey(item, idx)] = true;
            });
            setInstApprovedMap(initMap);
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_digest.err_extract'));
        } finally {
            setBusyPhase('IDLE');
        }
    };

    const handleUploadClarification = async (file: File) => {
        if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
            setErrorMsg(t('b2b_faenas.reg_err_pdf_only'));
            return;
        }
        const targetAlert = activeClarificationAlertRef.current;
        const linkedAlertCode = String(targetAlert?.alertCode || 'GENERAL_CLARIFICATION').trim();
        setErrorMsg(null);
        setBusyPhase('DIGESTING');
        try {
            const uploaded = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                accountId,
                accessTier: 'CONTRACTUAL_PRIVATE',
            });
            setBusyPhase('EXTRACTING');
            const preview = await b2bProjectsService.extractDocumentPreview(
                {
                    casSha256: uploaded.sha256,
                    documentKind: 'ACLARACION_DOCUMENTAL',
                    hintCategory: 'ACLARACION_DOCUMENTAL',
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    projectNameDraft: projectName.trim() || undefined,
                    harvestVisuals: false,
                },
                accountId
            );
            const proposal = preview.clarificationProposal;
            const newDoc: ClarificationDocument = {
                clarificationId: `clar_${Date.now()}_${uploaded.sha256.slice(0, 8)}`,
                linkedAlertCode,
                ...(targetAlert?.alertId ? { linkedAlertId: targetAlert.alertId } : {}),
                casSha256: uploaded.sha256,
                filename: uploaded.filename,
                originalBytes: uploaded.originalBytes,
                optimizedBytes: uploaded.optimizedBytes,
                savingsPct: uploaded.savingsPct,
                documentTitle:
                    proposal?.documentTitle ||
                    preview.extraction.summaryTitle ||
                    uploaded.filename,
                extractedSummary:
                    proposal?.extractedSummary ||
                    preview.extraction.executiveSummary ||
                    undefined,
                verifiedEffectiveExpiryDate:
                    normalizeIsoDate(proposal?.verifiedEffectiveExpiryDate) ?? null,
                verifiedGrantorOrHolderName: proposal?.verifiedGrantorOrHolderName ?? null,
                resolutionStatus:
                    proposal?.suggestedResolutionStatus || 'ATTACHED_PENDING_REVIEW',
                uploadedAtIso: new Date().toISOString(),
            };
            setClarificationDocs((prev) => [
                ...prev.filter(
                    (d) => d.linkedAlertCode.toUpperCase() !== linkedAlertCode.toUpperCase()
                ),
                newDoc,
            ]);
            activeClarificationAlertRef.current = null;
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_digest.err_extract'));
        } finally {
            setBusyPhase('IDLE');
        }
    };

    const handleBack = () => {
        setErrorMsg(null);
        if (step === 6) {
            setStep(5);
            return;
        }
        if (step === 5) {
            setStep(isThirdPartyFlow ? 4 : 3);
            return;
        }
        if (step === 4) {
            setStep(3);
            return;
        }
        if (step === 3) {
            setStep(2);
            return;
        }
        if (step === 2) {
            setStep(1);
        }
    };

    const handleRequestCommit = () => {
        setErrorMsg(null);
        if (projectName.trim().length < 2) {
            setStep(1);
            return;
        }
        setStepUpOpen(true);
    };

    const handleStepUpConfirmed = async (res: AdminStepUpOtpConfirmResult) => {
        setCommitting(true);
        setErrorMsg(null);
        try {
            const committed = await b2bProjectsService.commitProjectOnboarding(
                {
                    ...onboardingBasePayload,
                    confirmationKeyword: 'ACTUALIZAR',
                    stepUpProof: res.stepUpProof,
                },
                accountId
            );
            setStepUpOpen(false);
            await onCreated(committed.project.projectId);
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_faenas.err_authorized_op'));
            throw err;
        } finally {
            setCommitting(false);
        }
    };

    const stepTitleMap: Record<WizardStep, string> = {
        1: t('b2b_faenas.reg_step1_title'),
        2: t('b2b_faenas.reg_step2_title'),
        3: t('b2b_faenas.reg_step3_title'),
        4: t('b2b_faenas.reg_step4_title'),
        5: t('b2b_faenas.reg_step5_title'),
        6: t('b2b_faenas.reg_step6_title'),
    };

    const canConsolidate = projectName.trim().length >= 2;

    return (
        <>
            <div
                role="dialog"
                aria-modal="true"
                aria-label={stepTitleMap[step]}
                className={cn(
                    'fixed inset-0 z-[100] flex items-center justify-center bg-black/70 dark:bg-black/85 p-[13px] sm:p-[21px] select-none',
                    stepUpOpen && 'hidden'
                )}
            >
                <div
                    className={cn(
                        'bg-[#FFFFFF] dark:bg-[#07090D] border border-[#E2E8F0] dark:border-[#12151C] w-full flex flex-col overflow-hidden rounded-none shadow-none transition-all',
                        step === 1
                            ? 'max-w-md max-h-[90vh]'
                            : (step === 2 && !cdvPreview) ||
                                (step === 3 && !tgrPreview) ||
                                (step === 4 && !thirdPreview)
                              ? 'max-w-xl max-h-[90vh]'
                              : 'max-w-4xl max-h-[88vh]'
                    )}
                >
                    {/* Cabecera Quirúrgica 55px */}
                    <header className="px-[21px] h-[55px] flex items-center justify-between border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] shrink-0 gap-[13px]">
                        <div className="flex items-center gap-[13px] min-w-0">
                            {step > 1 && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={handleBack}
                                    title={t('b2b_faenas.reg_back_aria')}
                                    aria-label={t('b2b_faenas.reg_back_aria')}
                                    className={FAENAS_FLAT_ICON_BTN}
                                >
                                    <span className="material-symbols-outlined text-[20px]">
                                        arrow_back
                                    </span>
                                </button>
                            )}
                            <span className="text-microcopy font-mono font-bold uppercase tracking-[0.05em] text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                {stepTitleMap[step]}
                            </span>
                        </div>
                        <button
                            type="button"
                            disabled={isBusy}
                            onClick={onCancel}
                            title={t('b2b_faenas.reg_close_aria')}
                            aria-label={t('b2b_faenas.reg_close_aria')}
                            className={FAENAS_FLAT_ICON_BTN}
                        >
                            <span className="material-symbols-outlined text-[20px]">close</span>
                        </button>
                    </header>

                    {/* Indicador M3 Linear Progress (4px, gap 4px, stop 4x4px) */}
                    <M3LinearProgress
                        value={isBusy ? undefined : progressValue}
                        indeterminate={isBusy}
                        ariaLabel={stepTitleMap[step]}
                    />

                    {/* Contenido del Paso */}
                    <div className="flex-1 min-h-0 overflow-y-auto p-[21px] space-y-fib-21">
                        {errorMsg && (
                            <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] flex items-start justify-between gap-fib-13 font-mono text-data-dense text-[#C68346]">
                                <span>{errorMsg}</span>
                                <button
                                    type="button"
                                    onClick={() => setErrorMsg(null)}
                                    title={t('core_common.close')}
                                    aria-label={t('core_common.close')}
                                    className="bg-transparent border-0 outline-none text-[#C68346] cursor-pointer"
                                >
                                    <span className="material-symbols-outlined text-[16px]">
                                        close
                                    </span>
                                </button>
                            </div>
                        )}

                        {/* PASO 1: SOLO NOMBRE */}
                        {step === 1 && (
                            <form
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    if (projectName.trim().length >= 2) {
                                        setErrorMsg(null);
                                        setStep(2);
                                    }
                                }}
                                autoComplete="off"
                                spellCheck={false}
                                className="w-full py-fib-8 space-y-fib-21"
                            >
                                <div>
                                    <label htmlFor="reg_faena_name" className={FAENAS_LBL}>
                                        {t('b2b_faenas.reg_name_label')}
                                    </label>
                                    <input
                                        id="reg_faena_name"
                                        type="text"
                                        required
                                        autoFocus
                                        value={projectName}
                                        onChange={(e) => setProjectName(e.target.value)}
                                        autoComplete="off"
                                        spellCheck={false}
                                        className={FAENAS_INP}
                                    />
                                </div>

                                <div className="flex justify-end">
                                    <button
                                        type="submit"
                                        disabled={projectName.trim().length < 2}
                                        title={t('b2b_faenas.reg_next_aria')}
                                        aria-label={t('b2b_faenas.reg_next_aria')}
                                        className={cn(
                                            FAENAS_FLAT_ICON_BTN,
                                            'text-[#C68346] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                        )}
                                    >
                                        <span className="material-symbols-outlined text-[24px]">
                                            arrow_forward
                                        </span>
                                    </button>
                                </div>
                            </form>
                        )}

                        {/* PASO 2: PDF CERTIFICADO DE DOMINIO VIGENTE (CDV) */}
                        {step === 2 && (
                            <div className="space-y-fib-21">
                                <div className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-13">
                                    <div className="min-w-0 space-y-[4px]">
                                        <div className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                            {projectName}
                                        </div>
                                        {cdvUpload ? (
                                            <div className="flex flex-wrap items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                                                <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[300px]">
                                                    {cdvUpload.filename}
                                                </span>
                                                <span className="text-microcopy text-[#475569] dark:text-[#8A93A6]">
                                                    {formatCasTelemetry(
                                                        cdvUpload.originalBytes,
                                                        cdvUpload.optimizedBytes,
                                                        cdvUpload.savingsPct
                                                    )}
                                                </span>
                                            </div>
                                        ) : null}
                                    </div>

                                    <input
                                        ref={cdvFileRef}
                                        type="file"
                                        accept="application/pdf,.pdf"
                                        onChange={(e) => {
                                            const f = e.target.files?.[0];
                                            e.target.value = '';
                                            if (f) void handleUploadCdv(f);
                                        }}
                                        className="hidden"
                                    />
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => cdvFileRef.current?.click()}
                                        className="min-h-[48px] px-fib-13 border border-[#C68346] bg-transparent text-[#C68346] hover:bg-[#C68346] hover:text-[#000000] font-mono text-microcopy font-bold uppercase tracking-wider inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors disabled:opacity-40"
                                    >
                                        <span className="material-symbols-outlined text-[18px]">
                                            upload_file
                                        </span>
                                        <span>{t('b2b_faenas.reg_upload_cdv')}</span>
                                    </button>
                                </div>

                                {cdvPreview && (
                                    <div className="space-y-fib-13">
                                        {/* Franja Auto-Match Propiedad vs Tercero */}
                                        {ownershipMatch && (
                                            <div
                                                className={cn(
                                                    'pl-fib-13 py-fib-13 border-l-[3px] flex items-center gap-fib-13',
                                                    isOwnedMatched
                                                        ? 'border-l-[#00AEEF]'
                                                        : 'border-l-[#C68346]'
                                                )}
                                            >
                                                <span
                                                    className={cn(
                                                        'material-symbols-outlined text-[20px] shrink-0',
                                                        isOwnedMatched
                                                            ? 'text-[#00AEEF]'
                                                            : 'text-[#C68346]'
                                                    )}
                                                >
                                                    {isOwnedMatched ? 'verified' : 'gavel'}
                                                </span>
                                                <div className="min-w-0 font-mono">
                                                    <div
                                                        className={cn(
                                                            'text-microcopy font-bold uppercase tracking-wider',
                                                            isOwnedMatched
                                                                ? 'text-[#00AEEF]'
                                                                : 'text-[#C68346]'
                                                        )}
                                                    >
                                                        {ownershipMatch.status ===
                                                        'OWNED_AUTO_MATCHED'
                                                            ? t('b2b_faenas.reg_match_own')
                                                            : ownershipMatch.status ===
                                                                'OWNED_NAME_MATCH_CONFIRM'
                                                              ? t(
                                                                    'b2b_faenas.reg_match_own_confirm'
                                                                )
                                                              : t('b2b_faenas.reg_match_third')}
                                                    </div>
                                                    {(ownershipMatch.matchedOwnerName ||
                                                        ownershipMatch.matchedOwnerTaxId) && (
                                                        <div className="text-microcopy text-[#475569] dark:text-[#8A93A6] tabular-nums">
                                                            {[
                                                                ownershipMatch.matchedOwnerName,
                                                                ownershipMatch.matchedOwnerTaxId,
                                                            ]
                                                                .filter(Boolean)
                                                                .join(' · ')}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        )}

                                        {/* Adopción 1-clic del nombre oficial de la pertenencia */}
                                        {canAdoptConcessionName && !adoptedOfficialName && (
                                            <div className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                                                <span className="font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6]">
                                                    {t('b2b_faenas.reg_adopt_official_name', {
                                                        name: extractedConcessionName,
                                                    })}
                                                </span>
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setProjectName(extractedConcessionName);
                                                        setAdoptedOfficialName(true);
                                                    }}
                                                    title={t('b2b_faenas.reg_adopted_ok')}
                                                    aria-label={t('b2b_faenas.reg_adopted_ok')}
                                                    className={cn(
                                                        FAENAS_FLAT_ICON_BTN,
                                                        'text-[#00AEEF]'
                                                    )}
                                                >
                                                    <span className="material-symbols-outlined text-[20px]">
                                                        check
                                                    </span>
                                                </button>
                                            </div>
                                        )}

                                        {/* Ficha Extraída CDV (Canal Conservador Puro - Cero Placeholders Vacíos) */}
                                        <div>
                                            {Boolean(extractedConcessionName) && (
                                                <ReportFieldRow
                                                    label={t('b2b_faenas.tenure_name')}
                                                    value={extractedConcessionName}
                                                    mono={false}
                                                />
                                            )}
                                            {Boolean(String(cdvTenureRaw.conservadorMinas || '').trim()) && (
                                                <ReportFieldRow
                                                    label={t('b2b_faenas.tenure_conservador')}
                                                    value={String(cdvTenureRaw.conservadorMinas).trim()}
                                                    mono={false}
                                                />
                                            )}
                                            {Boolean(cdvInscriptionRef) && (
                                                <ReportFieldRow
                                                    label={`${t('b2b_faenas.tenure_fojas')} / ${t('b2b_faenas.tenure_numero')} / ${t('b2b_faenas.tenure_anio')}`}
                                                    value={cdvInscriptionRef}
                                                />
                                            )}
                                            {Boolean(
                                                [cdvTenureRaw.commune, cdvTenureRaw.region]
                                                    .filter(Boolean)
                                                    .join(', ')
                                            ) && (
                                                <ReportFieldRow
                                                    label={t('b2b_faenas.field_commune')}
                                                    value={[cdvTenureRaw.commune, cdvTenureRaw.region]
                                                        .filter(Boolean)
                                                        .join(', ')}
                                                    mono={false}
                                                />
                                            )}
                                            {Boolean(String(cdvTenureRaw.registeredOwnerName || '').trim()) && (
                                                <ReportFieldRow
                                                    label={t('b2b_faenas.tenure_owner_name')}
                                                    value={String(cdvTenureRaw.registeredOwnerName).trim()}
                                                    mono={false}
                                                />
                                            )}
                                            {Boolean(normalizeIsoDate(cdvTenureRaw.cdvIssueDate)) && (
                                                <ReportFieldRow
                                                    label={t('b2b_faenas.tenure_cdv_date')}
                                                    value={normalizeIsoDate(cdvTenureRaw.cdvIssueDate)}
                                                />
                                            )}
                                            {Boolean(String(cdvTenureRaw.registeredOwnerTaxId || '').trim()) && (
                                                <ReportFieldRow
                                                    label={t('b2b_faenas.tenure_owner_rut')}
                                                    value={cdvTenureRaw.registeredOwnerTaxId}
                                                />
                                            )}
                                            {typeof cdvTenureRaw.surfaceHa === 'number' &&
                                                cdvTenureRaw.surfaceHa > 0 && (
                                                    <ReportFieldRow
                                                        label={t('b2b_faenas.tenure_surface')}
                                                        value={`${cdvTenureRaw.surfaceHa} ha`}
                                                    />
                                                )}
                                            {Boolean(String(cdvTenureRaw.rolNacionalMinero || '').trim()) && (
                                                <ReportFieldRow
                                                    label={t('b2b_faenas.tenure_rol')}
                                                    value={cdvTenureRaw.rolNacionalMinero}
                                                />
                                            )}
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* PASO 3: PATENTE MINERA TGR (FORM. 40) */}
                        {step === 3 && (
                            <div className="space-y-fib-21">
                                <div className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-13">
                                    <div className="min-w-0 space-y-[4px]">
                                        <div className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6] flex items-center gap-fib-8">
                                            <span className="material-symbols-outlined text-[16px]">
                                                receipt_long
                                            </span>
                                            <span>{t('b2b_faenas.sec_patente')}</span>
                                        </div>
                                        {tgrUpload && (
                                            <div className="flex flex-wrap items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                                                <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[300px]">
                                                    {tgrUpload.filename}
                                                </span>
                                                <span className="text-microcopy text-[#475569] dark:text-[#8A93A6]">
                                                    {formatCasTelemetry(
                                                        tgrUpload.originalBytes,
                                                        tgrUpload.optimizedBytes,
                                                        tgrUpload.savingsPct
                                                    )}
                                                </span>
                                            </div>
                                        )}
                                    </div>

                                    <input
                                        ref={tgrFileRef}
                                        type="file"
                                        accept="application/pdf,.pdf"
                                        onChange={(e) => {
                                            const f = e.target.files?.[0];
                                            e.target.value = '';
                                            if (f) void handleUploadTgr(f);
                                        }}
                                        className="hidden"
                                    />
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => tgrFileRef.current?.click()}
                                        className="min-h-[48px] px-fib-13 border border-[#C68346] bg-transparent text-[#C68346] hover:bg-[#C68346] hover:text-[#000000] font-mono text-microcopy font-bold uppercase tracking-wider inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors disabled:opacity-40"
                                    >
                                        <span className="material-symbols-outlined text-[18px]">
                                            upload_file
                                        </span>
                                        <span>{t('b2b_faenas.reg_upload_tgr')}</span>
                                    </button>
                                </div>

                                {tgrPreview && (
                                    <div className="space-y-fib-13">
                                        {/* Subtipo TGR reconocido sobre las filas */}
                                        <div className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] font-mono text-microcopy uppercase tracking-wider text-[#00AEEF] flex items-center gap-fib-8">
                                            <span className="material-symbols-outlined text-[16px]">
                                                receipt_long
                                            </span>
                                            <span>
                                                {tgrSubtype === 'COMPROBANTE_TRANSACCION'
                                                    ? t('b2b_faenas.tgr_subtype_comprobante')
                                                    : t('b2b_faenas.tgr_subtype_certificado')}
                                            </span>
                                        </div>

                                        {tgrSubtype === 'COMPROBANTE_TRANSACCION' ? (
                                            <div>
                                                {Boolean(String(tgrPatentRaw.ownerTaxId || '').trim()) && (
                                                    <ReportFieldRow
                                                        label={t('b2b_faenas.patent_payer_rut')}
                                                        value={String(tgrPatentRaw.ownerTaxId).trim()}
                                                        copyable
                                                    />
                                                )}
                                                {Boolean(String(tgrPatentRaw.folioNumber || '').trim()) && (
                                                    <ReportFieldRow
                                                        label={t('b2b_faenas.patent_folio')}
                                                        value={String(tgrPatentRaw.folioNumber).trim()}
                                                        copyable
                                                    />
                                                )}
                                                {Boolean(
                                                    normalizeIsoDate(tgrPatentRaw.dueDate) ||
                                                        tgrEval.latestPaidYear !== null
                                                ) && (
                                                    <ReportFieldRow
                                                        label={t('b2b_faenas.patent_due_amparo')}
                                                        value={[
                                                            formatIsoToChileanDate(tgrPatentRaw.dueDate),
                                                            tgrEval.latestPaidYear !== null
                                                                ? `${tgrEval.latestPaidYear} · 01-03-${tgrEval.latestPaidYear} ➔ ${formatIsoToChileanDate(tgrPatentRaw.periodEndDate || tgrEval.coveredUntil) || `28-02-${tgrEval.latestPaidYear + 1}`}`
                                                                : null,
                                                        ]
                                                            .filter(Boolean)
                                                            .join(' · ')}
                                                    />
                                                )}
                                                {Boolean(normalizeIsoDate(tgrPatentRaw.paymentDate)) && (
                                                    <ReportFieldRow
                                                        label={t('b2b_faenas.patent_payment_date')}
                                                        value={normalizeIsoDate(tgrPatentRaw.paymentDate)}
                                                    />
                                                )}
                                                {formatClpAmount(tgrPatentRaw.totalPagadoClp) && (
                                                    <ReportFieldRow
                                                        label={t('b2b_faenas.patent_total_paid_clp')}
                                                        value={formatClpAmount(tgrPatentRaw.totalPagadoClp)}
                                                    />
                                                )}
                                                {Boolean(String(tgrPatentRaw.bankInstitution || '').trim()) && (
                                                    <ReportFieldRow
                                                        label={t('b2b_faenas.patent_bank_institution')}
                                                        value={String(tgrPatentRaw.bankInstitution).trim()}
                                                        mono={false}
                                                    />
                                                )}
                                                {Boolean(String(tgrPatentRaw.transactionId || '').trim()) && (
                                                    <ReportFieldRow
                                                        label={t('b2b_faenas.patent_transaction_id')}
                                                        value={String(tgrPatentRaw.transactionId).trim()}
                                                        copyable
                                                    />
                                                )}
                                            </div>
                                        ) : (
                                            (() => {
                                                const ownerRutVal = [
                                                    String(
                                                        tgrPatentRaw.payerName ||
                                                            tgrPatentRaw.ownerName ||
                                                            ''
                                                    ).trim(),
                                                    String(tgrPatentRaw.ownerTaxId || '').trim(),
                                                ]
                                                    .filter(Boolean)
                                                    .join(' · ');
                                                const inscriptionVal = formatTgrInscriptionRef({
                                                    registroTipo: tgrPatentRaw.registroTipo,
                                                    fojas: tgrPatentRaw.fojas,
                                                    numero: tgrPatentRaw.numero,
                                                    anio: tgrPatentRaw.anio,
                                                    conservadorComuna:
                                                        tgrPatentRaw.conservadorComuna,
                                                });
                                                const surfaceClaimsVal = [
                                                    typeof tgrPatentRaw.surfaceHa === 'number' &&
                                                    tgrPatentRaw.surfaceHa > 0
                                                        ? `${tgrPatentRaw.surfaceHa.toLocaleString('es-CL')} ha`
                                                        : null,
                                                    typeof tgrPatentRaw.cantidadPertenencias ===
                                                        'number' &&
                                                    tgrPatentRaw.cantidadPertenencias > 0
                                                        ? `${tgrPatentRaw.cantidadPertenencias} pert.`
                                                        : null,
                                                ]
                                                    .filter(Boolean)
                                                    .join(' · ');
                                                const communeRegionVal = [
                                                    tgrPatentRaw.commune,
                                                    tgrPatentRaw.region,
                                                ]
                                                    .filter(Boolean)
                                                    .join(', ');
                                                const amparoVal =
                                                    tgrEval.latestPaidYear !== null
                                                        ? `${tgrEval.latestPaidYear} · 01-03-${tgrEval.latestPaidYear} ➔ ${formatIsoToChileanDate(tgrPatentRaw.periodEndDate || tgrEval.coveredUntil) || `28-02-${tgrEval.latestPaidYear + 1}`}`
                                                        : null;
                                                const totalPaidVal = formatClpAmount(
                                                    tgrPatentRaw.totalPagadoClp
                                                );
                                                const tasaRebajaVal = [
                                                    String(tgrPatentRaw.tasaAnual || '').trim() ||
                                                        null,
                                                    tgrPatentRaw.reducedBenefit === true
                                                        ? t('b2b_faenas.patent_reduced_art142_short')
                                                        : null,
                                                ]
                                                    .filter(Boolean)
                                                    .join(' · ');
                                                const sancionVal = formatClpAmount(
                                                    tgrPatentRaw.sancionArt149Clp
                                                );

                                                return (
                                                    <div>
                                                        {Boolean(ownerRutVal) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_payer_owner_rut'
                                                                )}
                                                                value={ownerRutVal}
                                                                mono={false}
                                                            />
                                                        )}
                                                        {Boolean(
                                                            String(
                                                                tgrPatentRaw.rolNacionalMinero || ''
                                                            ).trim()
                                                        ) && (
                                                            <ReportFieldRow
                                                                label={t('b2b_faenas.tenure_rol')}
                                                                value={String(
                                                                    tgrPatentRaw.rolNacionalMinero
                                                                ).trim()}
                                                                copyable
                                                            />
                                                        )}
                                                        {Boolean(
                                                            String(
                                                                tgrPatentRaw.concessionName || ''
                                                            ).trim()
                                                        ) && (
                                                            <ReportFieldRow
                                                                label={t('b2b_faenas.tenure_name')}
                                                                value={String(
                                                                    tgrPatentRaw.concessionName
                                                                ).trim()}
                                                                mono={false}
                                                            />
                                                        )}
                                                        {Boolean(inscriptionVal) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_inscription_tgr'
                                                                )}
                                                                value={inscriptionVal}
                                                            />
                                                        )}
                                                        {Boolean(surfaceClaimsVal) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_surface_claims'
                                                                )}
                                                                value={surfaceClaimsVal}
                                                            />
                                                        )}
                                                        {Boolean(
                                                            String(
                                                                tgrPatentRaw.ubicacionPertenencia ||
                                                                    ''
                                                            ).trim()
                                                        ) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_ubicacion'
                                                                )}
                                                                value={String(
                                                                    tgrPatentRaw.ubicacionPertenencia
                                                                ).trim()}
                                                                mono={false}
                                                            />
                                                        )}
                                                        {Boolean(communeRegionVal) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_commune_region'
                                                                )}
                                                                value={communeRegionVal}
                                                                mono={false}
                                                            />
                                                        )}
                                                        {Boolean(
                                                            String(
                                                                tgrPatentRaw.folioNumber || ''
                                                            ).trim()
                                                        ) && (
                                                            <ReportFieldRow
                                                                label={t('b2b_faenas.patent_folio')}
                                                                value={String(
                                                                    tgrPatentRaw.folioNumber
                                                                ).trim()}
                                                                copyable
                                                            />
                                                        )}
                                                        {Boolean(amparoVal) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_last_year_amparo'
                                                                )}
                                                                value={amparoVal}
                                                            />
                                                        )}
                                                        {Boolean(
                                                            normalizeIsoDate(
                                                                tgrPatentRaw.paymentDate
                                                            )
                                                        ) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_payment_date'
                                                                )}
                                                                value={normalizeIsoDate(
                                                                    tgrPatentRaw.paymentDate
                                                                )}
                                                            />
                                                        )}
                                                        {Boolean(totalPaidVal) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_total_paid'
                                                                )}
                                                                value={totalPaidVal}
                                                            />
                                                        )}
                                                        {Boolean(tasaRebajaVal) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_tasa_rebaja'
                                                                )}
                                                                value={tasaRebajaVal}
                                                            />
                                                        )}
                                                        {Boolean(sancionVal) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_sancion_art149'
                                                                )}
                                                                value={sancionVal}
                                                            />
                                                        )}
                                                        {Boolean(
                                                            String(
                                                                tgrPatentRaw.certificateNumber || ''
                                                            ).trim()
                                                        ) && (
                                                            <ReportFieldRow
                                                                label={t(
                                                                    'b2b_faenas.patent_cert_number'
                                                                )}
                                                                value={String(
                                                                    tgrPatentRaw.certificateNumber
                                                                ).trim()}
                                                                copyable
                                                            />
                                                        )}
                                                    </div>
                                                );
                                            })()
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* PASO 4 (SOLO TERCERO): TÍTULO NOTARIADO HABILITANTE + APROBACIÓN 1-A-1 */}
                        {step === 4 && (
                            <div className="space-y-fib-21">
                                <div className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-13">
                                    <div className="min-w-0 space-y-[4px]">
                                        <div className="font-mono text-microcopy uppercase text-[#C68346]">
                                            {t('b2b_faenas.third_party_title')}
                                        </div>
                                        {thirdUpload && (
                                            <div className="flex flex-wrap items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                                                <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[300px]">
                                                    {thirdUpload.filename}
                                                </span>
                                                <span className="text-microcopy text-[#475569] dark:text-[#8A93A6]">
                                                    {formatCasTelemetry(
                                                        thirdUpload.originalBytes,
                                                        thirdUpload.optimizedBytes,
                                                        thirdUpload.savingsPct
                                                    )}
                                                </span>
                                            </div>
                                        )}
                                    </div>

                                    <input
                                        ref={thirdFileRef}
                                        type="file"
                                        accept="application/pdf,.pdf"
                                        onChange={(e) => {
                                            const f = e.target.files?.[0];
                                            e.target.value = '';
                                            if (f) void handleUploadThirdParty(f);
                                        }}
                                        className="hidden"
                                    />
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => thirdFileRef.current?.click()}
                                        className="min-h-[48px] px-fib-13 border border-[#C68346] bg-transparent text-[#C68346] hover:bg-[#C68346] hover:text-[#000000] font-mono text-microcopy font-bold uppercase tracking-wider inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors disabled:opacity-40"
                                    >
                                        <span className="material-symbols-outlined text-[18px]">
                                            upload_file
                                        </span>
                                        <span>{t('b2b_faenas.reg_upload_third_party')}</span>
                                    </button>
                                </div>

                                {thirdPreview && (
                                    <div className="space-y-fib-13">
                                        {Boolean(String(thirdPreview.extraction.executiveSummary || '').trim()) && (
                                            <ReportFieldRow
                                                label={t('b2b_faenas.field_executive_summary')}
                                                value={String(thirdPreview.extraction.executiveSummary).trim()}
                                                mono={false}
                                            />
                                        )}

                                        {thirdDiffItems.length > 0 && (
                                            <HitlDiffList
                                                items={thirdDiffItems}
                                                granularSelection
                                                approvedMap={thirdApprovedMap}
                                                onToggleKey={(k) =>
                                                    setThirdApprovedMap((prev) => ({
                                                        ...prev,
                                                        [k]: !(prev[k] !== false),
                                                    }))
                                                }
                                                onSetAll={(val) => {
                                                    const next: Record<string, boolean> = {};
                                                    thirdDiffItems.forEach((it, idx) => {
                                                        next[getHitlDiffItemKey(it, idx)] = val;
                                                    });
                                                    setThirdApprovedMap(next);
                                                }}
                                                maxHeightClass="max-h-[38vh]"
                                            />
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* PASO 5: ETAPA / INSTRUMENTO (PROYECTO DISEÑO | PEC | DECLARACIÓN MINERA) */}
                        {step === 5 && (
                            <div className="space-y-fib-21">
                                {/* Selector plano de 3 opciones */}
                                <div className="grid grid-cols-1 sm:grid-cols-3 border-b border-[#E2E8F0] dark:border-[#12151C]">
                                    {(
                                        [
                                            {
                                                id: 'PROYECTO_DISENO',
                                                label: t('b2b_faenas.reg_opt_project'),
                                            },
                                            { id: 'PEC', label: t('b2b_faenas.reg_opt_pec') },
                                            {
                                                id: 'DECLARACION_MINERA',
                                                label: t('b2b_faenas.reg_opt_dm'),
                                            },
                                        ] as const
                                    ).map((opt) => (
                                        <button
                                            key={opt.id}
                                            type="button"
                                            disabled={isBusy}
                                            onClick={() => {
                                                setInstrumentCategory(opt.id);
                                                setInstUpload(null);
                                                setInstPreview(null);
                                                setErrorMsg(null);
                                            }}
                                            className={cn(
                                                'min-h-[48px] px-fib-13 py-fib-13 font-mono text-microcopy uppercase tracking-wider bg-transparent border-0 border-b-2 transition-colors cursor-pointer rounded-none shadow-none text-left sm:text-center',
                                                instrumentCategory === opt.id
                                                    ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                                    : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                            )}
                                        >
                                            {opt.label}
                                        </button>
                                    ))}
                                </div>

                                {instrumentCategory === 'PROYECTO_DISENO' ? (
                                    <div className="space-y-fib-13 py-fib-13">
                                        <div className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                            {t('b2b_faenas.design_target_label')}
                                        </div>
                                        <div className="flex flex-wrap items-center gap-fib-21">
                                            {(['PEC', 'DECLARACION_MINERA'] as const).map(
                                                (target) => (
                                                    <button
                                                        key={target}
                                                        type="button"
                                                        onClick={() => setDesignTarget(target)}
                                                        className={cn(
                                                            'min-h-[48px] px-fib-13 border-0 border-b-2 bg-transparent font-mono text-data-dense uppercase cursor-pointer rounded-none shadow-none transition-colors',
                                                            designTarget === target
                                                                ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                                                : 'border-transparent text-[#475569] dark:text-[#8A93A6]'
                                                        )}
                                                    >
                                                        {t(`b2b_faenas.tab_instrumento_${target}`)}
                                                    </button>
                                                )
                                            )}
                                        </div>
                                        <div className="font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                                            {t('b2b_faenas.design_pending_tag')}
                                        </div>
                                    </div>
                                ) : (
                                    <div className="space-y-fib-21">
                                        <div className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-13">
                                            <div className="min-w-0 space-y-[4px]">
                                                <div className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                                    {t(
                                                        `b2b_faenas.tab_instrumento_${instrumentCategory}`
                                                    )}
                                                </div>
                                                {instUpload && (
                                                    <div className="flex flex-wrap items-center gap-fib-8 font-mono text-data-dense tabular-nums">
                                                        <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[300px]">
                                                            {instUpload.filename}
                                                        </span>
                                                        <span className="text-microcopy text-[#475569] dark:text-[#8A93A6]">
                                                            {formatCasTelemetry(
                                                                instUpload.originalBytes,
                                                                instUpload.optimizedBytes,
                                                                instUpload.savingsPct
                                                            )}
                                                        </span>
                                                    </div>
                                                )}
                                            </div>

                                            <input
                                                ref={instFileRef}
                                                type="file"
                                                accept="application/pdf,.pdf"
                                                onChange={(e) => {
                                                    const f = e.target.files?.[0];
                                                    e.target.value = '';
                                                    if (f) void handleUploadInstrument(f);
                                                }}
                                                className="hidden"
                                            />
                                            <button
                                                type="button"
                                                disabled={isBusy}
                                                onClick={() => instFileRef.current?.click()}
                                                className="min-h-[48px] px-fib-13 border border-[#C68346] bg-transparent text-[#C68346] hover:bg-[#C68346] hover:text-[#000000] font-mono text-microcopy font-bold uppercase tracking-wider inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors disabled:opacity-40"
                                            >
                                                <span className="material-symbols-outlined text-[18px]">
                                                    upload_file
                                                </span>
                                                <span>{t('b2b_faenas.reg_upload_instrument')}</span>
                                            </button>
                                        </div>

                                        {instPreview && (
                                            <div className="space-y-fib-21">
                                                {(() => {
                                                    const instResNum = String(
                                                        instPreview.extraction.instrumentDigest
                                                            ?.resolutionNumber ||
                                                            instPreview.extraction.structuredProposal
                                                                ?.sernageomin?.resolutionNumber ||
                                                            ''
                                                    ).trim();
                                                    const instTpm =
                                                        instPreview.extraction.instrumentDigest
                                                            ?.authorizedMonthlyTpm ??
                                                        instPreview.extraction.structuredProposal
                                                            ?.sernageomin?.authorizedMonthlyTpm ??
                                                        null;
                                                    const instExecSummary = String(
                                                        instPreview.extraction.instrumentDigest
                                                            ?.executiveSummary || ''
                                                    ).trim();
                                                    return (
                                                        <div>
                                                            {Boolean(instResNum) && (
                                                                <ReportFieldRow
                                                                    label={t(
                                                                        'b2b_faenas.field_res_number'
                                                                    )}
                                                                    value={instResNum}
                                                                />
                                                            )}
                                                            {Boolean(instExpiryIso) && (
                                                                <ReportFieldRow
                                                                    label={t(
                                                                        'b2b_faenas.field_permit_expiry'
                                                                    )}
                                                                    value={instExpiryIso}
                                                                />
                                                            )}
                                                            {typeof instTpm === 'number' && (
                                                                <ReportFieldRow
                                                                    label={t('b2b_faenas.field_tpm')}
                                                                    value={instTpm}
                                                                />
                                                            )}
                                                            {Boolean(instExecSummary) && (
                                                                <ReportFieldRow
                                                                    label={t(
                                                                        'b2b_faenas.field_executive_summary'
                                                                    )}
                                                                    value={instExecSummary}
                                                                    mono={false}
                                                                />
                                                            )}
                                                        </div>
                                                    );
                                                })()}

                                                {instMedia.length > 0 && (
                                                    <div className="space-y-fib-8">
                                                        <div className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                                            {t('b2b_faenas.sec_instrument_media')} (
                                                            {instMedia.length})
                                                        </div>
                                                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-fib-8">
                                                            {instMedia.map((m) => (
                                                                <div
                                                                    key={m.mediaId || m.casSha256}
                                                                    className="border border-[#E2E8F0] dark:border-[#12151C] rounded-none overflow-hidden"
                                                                >
                                                                    <SecureCasThumbnail
                                                                        src={m.downloadUrl}
                                                                        alt={m.caption}
                                                                        tenantId={accountId}
                                                                        fallbackIcon="image"
                                                                        className="w-full aspect-[4/3] border-0"
                                                                    />
                                                                    <div className="p-[6px] font-mono text-[10px] tabular-nums">
                                                                        <div className="text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                                                            {m.caption}
                                                                        </div>
                                                                        <div className="text-[#475569] dark:text-[#8A93A6] truncate">
                                                                            {formatCasTelemetry(
                                                                                m.originalBytes,
                                                                                m.optimizedBytes,
                                                                                m.savingsPct
                                                                            )}
                                                                        </div>
                                                                    </div>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    </div>
                                                )}

                                                 {instDiffItems.length > 0 && (
                                                    <HitlDiffList
                                                        items={instDiffItems}
                                                        granularSelection
                                                        approvedMap={instApprovedMap}
                                                        onToggleKey={(k) =>
                                                            setInstApprovedMap((prev) => ({
                                                                ...prev,
                                                                [k]: !(prev[k] !== false),
                                                            }))
                                                        }
                                                        onSetAll={(val) => {
                                                            const next: Record<string, boolean> =
                                                                {};
                                                            instDiffItems.forEach((it, idx) => {
                                                                next[getHitlDiffItemKey(it, idx)] =
                                                                    val;
                                                            });
                                                            setInstApprovedMap(next);
                                                        }}
                                                        maxHeightClass="max-h-[30vh]"
                                                    />
                                                )}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* PASO 6: CIERRE GLOBAL Y ACLARACIÓN DOCUMENTAL */}
                        {step === 6 && (
                            <div className="space-y-fib-21">
                                {isBusy && (
                                    <M3LinearProgress
                                        indeterminate
                                        ariaLabel={t('b2b_faenas.reg_step6_title')}
                                    />
                                )}

                                {/* Inputs ocultos para carga in-place de faltantes y aclaraciones */}
                                <input
                                    ref={gapCdvFileRef}
                                    type="file"
                                    accept="application/pdf,.pdf"
                                    onChange={(e) => {
                                        const f = e.target.files?.[0];
                                        e.target.value = '';
                                        if (f) void handleUploadCdv(f);
                                    }}
                                    className="hidden"
                                />
                                <input
                                    ref={gapTgrCertFileRef}
                                    type="file"
                                    accept="application/pdf,.pdf"
                                    onChange={(e) => {
                                        const f = e.target.files?.[0];
                                        e.target.value = '';
                                        if (f) void handleUploadTgrComplement(f);
                                    }}
                                    className="hidden"
                                />
                                <input
                                    ref={gapTgrReceiptFileRef}
                                    type="file"
                                    accept="application/pdf,.pdf"
                                    onChange={(e) => {
                                        const f = e.target.files?.[0];
                                        e.target.value = '';
                                        if (f) void handleUploadTgrComplement(f);
                                    }}
                                    className="hidden"
                                />
                                <input
                                    ref={gapThirdFileRef}
                                    type="file"
                                    accept="application/pdf,.pdf"
                                    onChange={(e) => {
                                        const f = e.target.files?.[0];
                                        e.target.value = '';
                                        if (f) void handleUploadThirdParty(f);
                                    }}
                                    className="hidden"
                                />
                                <input
                                    ref={gapInstFileRef}
                                    type="file"
                                    accept="application/pdf,.pdf"
                                    onChange={(e) => {
                                        const f = e.target.files?.[0];
                                        e.target.value = '';
                                        if (f) void handleUploadInstrument(f);
                                    }}
                                    className="hidden"
                                />
                                <input
                                    ref={clarificationFileRef}
                                    type="file"
                                    accept="application/pdf,.pdf"
                                    onChange={(e) => {
                                        const f = e.target.files?.[0];
                                        e.target.value = '';
                                        if (f) void handleUploadClarification(f);
                                    }}
                                    className="hidden"
                                />

                                {tgrComplementUpload && tgrComplementPreview && (
                                    <div className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] flex flex-wrap items-center justify-between gap-fib-8 font-mono text-data-dense tabular-nums">
                                        <div className="flex items-center gap-fib-8 min-w-0">
                                            <span className="material-symbols-outlined text-[16px] text-[#00AEEF] shrink-0">
                                                check_circle
                                            </span>
                                            <span className="text-microcopy uppercase text-[#00AEEF] shrink-0">
                                                {resolveTgrDocumentSubtype(
                                                    tgrComplementPreview.extraction
                                                        .structuredProposal?.tgrPatent
                                                ) === 'COMPROBANTE_TRANSACCION'
                                                    ? t('b2b_faenas.tgr_subtype_comprobante')
                                                    : t('b2b_faenas.tgr_subtype_certificado')}
                                            </span>
                                            <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[260px]">
                                                {tgrComplementUpload.filename}
                                            </span>
                                        </div>
                                        <span className="text-microcopy text-[#475569] dark:text-[#8A93A6]">
                                            {formatCasTelemetry(
                                                tgrComplementUpload.originalBytes,
                                                tgrComplementUpload.optimizedBytes,
                                                tgrComplementUpload.savingsPct
                                            )}
                                        </span>
                                    </div>
                                )}

                                {(() => {
                                    const resolvedCodes = new Set(
                                        clarificationDocs
                                            .filter((d) => d.resolutionStatus === 'RESOLVED_BY_DOC')
                                            .map((d) => d.linkedAlertCode.toUpperCase())
                                    );

                                    const renderGapUploadButton = (
                                        target: GlobalGapUploadTarget,
                                        btnLabel: string
                                    ) => {
                                        const onClickUpload = () => {
                                            if (target === 'CDV') {
                                                gapCdvFileRef.current?.click();
                                            } else if (target === 'TGR_CERTIFICADO') {
                                                gapTgrCertFileRef.current?.click();
                                            } else if (target === 'TGR_COMPROBANTE') {
                                                gapTgrReceiptFileRef.current?.click();
                                            } else if (target === 'THIRD_PARTY') {
                                                gapThirdFileRef.current?.click();
                                            } else {
                                                gapInstFileRef.current?.click();
                                            }
                                        };
                                        return (
                                            <button
                                                type="button"
                                                disabled={isBusy}
                                                onClick={onClickUpload}
                                                className="min-h-[40px] px-fib-13 border border-[#C68346] bg-transparent text-[#C68346] hover:bg-[#C68346] hover:text-[#000000] font-mono text-microcopy font-bold uppercase tracking-wider inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors disabled:opacity-40 shrink-0"
                                            >
                                                <span className="material-symbols-outlined text-[16px]">
                                                    upload_file
                                                </span>
                                                <span>{btnLabel}</span>
                                            </button>
                                        );
                                    };

                                    const serverGaps: Array<{
                                        key: string;
                                        label: string;
                                        target: GlobalGapUploadTarget;
                                        btnLabel: string;
                                    }> = auditResult
                                        ? auditResult.globalGaps.map((g) => {
                                              const code = String(
                                                  g.ruleCode || g.alertCode || ''
                                              ).toUpperCase();
                                              const mapped = resolveAlertClarificationMeta(code);
                                              let target: GlobalGapUploadTarget =
                                                  mapped.gapTarget || 'CDV';
                                              let btnLabel = t('b2b_faenas.reg_btn_upload_pdf');
                                              if (code === 'CDV_MISSING') {
                                                  target = 'CDV';
                                                  btnLabel = t('b2b_faenas.reg_gap_cdv_btn');
                                              } else if (
                                                  code === 'TGR_CERTIFICADO_MISSING' ||
                                                  code === 'ROL_NACIONAL_MINERO_MISSING'
                                              ) {
                                                  target = 'TGR_CERTIFICADO';
                                                  btnLabel = t('b2b_faenas.reg_gap_tgr_cert_btn');
                                              } else if (code === 'TGR_PATENT_MISSING') {
                                                  target = 'TGR_COMPROBANTE';
                                                  btnLabel = t('b2b_faenas.reg_gap_tgr_period_btn');
                                              } else if (code === 'THIRD_PARTY_TITLE_MISSING') {
                                                  target = 'THIRD_PARTY';
                                                  btnLabel = t('b2b_faenas.reg_gap_third_btn');
                                              } else if (code === 'INSTRUMENT_MISSING') {
                                                  target = 'INSTRUMENT';
                                                  btnLabel = t('b2b_faenas.reg_gap_inst_btn');
                                              }
                                              return {
                                                  key: g.alertId || code,
                                                  label: g.title,
                                                  target,
                                                  btnLabel,
                                              };
                                          })
                                        : globalReconciliation.gaps.map(
                                              (gap: GlobalRegistrationGap) => {
                                                  if (gap.code === 'MISSING_CDV') {
                                                      return {
                                                          key: gap.code,
                                                          label: t(
                                                              'b2b_faenas.reg_gap_cdv_label'
                                                          ),
                                                          target: gap.uploadTarget,
                                                          btnLabel: t(
                                                              'b2b_faenas.reg_gap_cdv_btn'
                                                          ),
                                                      };
                                                  }
                                                  if (gap.code === 'MISSING_TGR_CERTIFICATE') {
                                                      return {
                                                          key: gap.code,
                                                          label: gap.missingFields
                                                              .map((f) =>
                                                                  f === 'ROL_NACIONAL_MINERO'
                                                                      ? t('b2b_faenas.tenure_rol')
                                                                      : t(
                                                                            'b2b_faenas.tenure_surface'
                                                                        )
                                                              )
                                                              .join(' · '),
                                                          target: gap.uploadTarget,
                                                          btnLabel: t(
                                                              'b2b_faenas.reg_gap_tgr_cert_btn'
                                                          ),
                                                      };
                                                  }
                                                  if (gap.code === 'MISSING_TGR_CURRENT_PERIOD') {
                                                      return {
                                                          key: gap.code,
                                                          label: t(
                                                              'b2b_faenas.reg_gap_tgr_period_label',
                                                              {
                                                                  year:
                                                                      gap.requiredYear ||
                                                                      globalReconciliation.tgrEval
                                                                          .requiredYear,
                                                              }
                                                          ),
                                                          target: gap.uploadTarget,
                                                          btnLabel: t(
                                                              'b2b_faenas.reg_gap_tgr_period_btn'
                                                          ),
                                                      };
                                                  }
                                                  if (gap.code === 'MISSING_THIRD_PARTY_TITLE') {
                                                      return {
                                                          key: gap.code,
                                                          label: t(
                                                              'b2b_faenas.reg_gap_third_label'
                                                          ),
                                                          target: gap.uploadTarget,
                                                          btnLabel: t(
                                                              'b2b_faenas.reg_gap_third_btn'
                                                          ),
                                                      };
                                                  }
                                                  return {
                                                      key: gap.code,
                                                      label: t('b2b_faenas.reg_gap_inst_label', {
                                                          instrument: t(
                                                              `b2b_faenas.tab_instrumento_${instrumentCategory}`
                                                          ),
                                                      }),
                                                      target: gap.uploadTarget,
                                                      btnLabel: t('b2b_faenas.reg_gap_inst_btn'),
                                                  };
                                              }
                                          );

                                    const conflicts: OnboardingAuditAlertItem[] = auditResult
                                        ? auditResult.crossDocumentConflicts.filter((c) => {
                                              const code = String(
                                                  c.ruleCode || c.alertCode || ''
                                              ).toUpperCase();
                                              return !resolvedCodes.has(code);
                                          })
                                        : localCrossConflicts;

                                    const isCleanSet =
                                        !auditLoading &&
                                        serverGaps.length === 0 &&
                                        conflicts.length === 0;

                                    return (
                                        <div className="space-y-fib-21">
                                            {isCleanSet && (
                                                <div className="pl-fib-13 py-fib-13 border-l-[3px] border-l-[#00AEEF] flex items-center gap-fib-8 font-mono text-data-dense text-[#00AEEF]">
                                                    <span className="material-symbols-outlined text-[18px] shrink-0">
                                                        verified
                                                    </span>
                                                    <span>{t('b2b_faenas.reg_closing_clean')}</span>
                                                </div>
                                            )}

                                            {/* Bloque A — Documentación Faltante en el Set */}
                                            {serverGaps.length > 0 && (
                                                <div className="pl-fib-13 border-l-[3px] border-l-[#C68346] space-y-fib-8">
                                                    <div className="font-mono text-microcopy font-bold uppercase tracking-wider text-[#C68346] flex items-center gap-fib-8">
                                                        <span className="material-symbols-outlined text-[16px]">
                                                            fact_check
                                                        </span>
                                                        <span>
                                                            {t('b2b_faenas.reg_closing_gaps_title')}
                                                        </span>
                                                    </div>
                                                    <div>
                                                        {serverGaps.map((gapItem) => (
                                                            <div
                                                                key={gapItem.key}
                                                                className="py-fib-8 border-b border-[#E2E8F0] dark:border-[#12151C] last:border-b-0 flex flex-wrap items-center justify-between gap-fib-8"
                                                            >
                                                                <span className="font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6] tabular-nums">
                                                                    {gapItem.label}
                                                                </span>
                                                                {renderGapUploadButton(
                                                                    gapItem.target,
                                                                    gapItem.btnLabel
                                                                )}
                                                            </div>
                                                        ))}
                                                    </div>
                                                </div>
                                            )}

                                            {/* Bloque B — Inconsistencias, Conflictos y Vencimientos a Aclarar */}
                                            {conflicts.length > 0 && (
                                                <div className="pl-fib-13 border-l-[3px] border-l-[#C68346] space-y-fib-8">
                                                    <div className="font-mono text-microcopy font-bold uppercase tracking-wider text-[#C68346] flex items-center gap-fib-8">
                                                        <span className="material-symbols-outlined text-[16px]">
                                                            warning
                                                        </span>
                                                        <span>
                                                            {t(
                                                                'b2b_faenas.reg_closing_conflicts_title'
                                                            )}
                                                        </span>
                                                    </div>
                                                    <div>
                                                        {conflicts.map((conflict) => {
                                                            const code = String(
                                                                conflict.ruleCode ||
                                                                    conflict.alertCode ||
                                                                    ''
                                                            ).toUpperCase();
                                                            const meta =
                                                                resolveAlertClarificationMeta(code);
                                                            const suggestedDoc =
                                                                conflict.suggestedClarificationDoc ||
                                                                t(meta.suggestionKey);
                                                            return (
                                                                <div
                                                                    key={
                                                                        conflict.alertId ||
                                                                        `${code}_${conflict.title}`
                                                                    }
                                                                    className="py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] last:border-b-0 flex flex-col sm:flex-row sm:items-center justify-between gap-fib-13"
                                                                >
                                                                    <div className="min-w-0 space-y-[4px]">
                                                                        <div className="font-mono text-data-dense text-[#0F172A] dark:text-[#F3F4F6]">
                                                                            {conflict.title}
                                                                        </div>
                                                                        <div className="font-mono text-microcopy text-[#475569] dark:text-[#8A93A6]">
                                                                            {t(
                                                                                'b2b_faenas.reg_suggested_clarification_prefix'
                                                                            )}{' '}
                                                                            {suggestedDoc}
                                                                        </div>
                                                                    </div>
                                                                    <button
                                                                        type="button"
                                                                        disabled={isBusy}
                                                                        onClick={() => {
                                                                            activeClarificationAlertRef.current =
                                                                                {
                                                                                    alertCode: code,
                                                                                    alertId:
                                                                                        conflict.alertId,
                                                                                };
                                                                            clarificationFileRef.current?.click();
                                                                        }}
                                                                        className="min-h-[40px] px-fib-13 border border-[#C68346] bg-transparent text-[#C68346] hover:bg-[#C68346] hover:text-[#000000] font-mono text-microcopy font-bold uppercase tracking-wider inline-flex items-center gap-fib-8 cursor-pointer rounded-none shadow-none transition-colors disabled:opacity-40 shrink-0"
                                                                    >
                                                                        <span className="material-symbols-outlined text-[16px]">
                                                                            description
                                                                        </span>
                                                                        <span>
                                                                            {t(
                                                                                'b2b_faenas.reg_btn_clarify_pdf'
                                                                            )}
                                                                        </span>
                                                                    </button>
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                </div>
                                            )}

                                            {/* Bloque C — Documentos Aclaratorios Adjuntos */}
                                            {clarificationDocs.length > 0 && (
                                                <div className="pt-fib-13 border-t border-[#E2E8F0] dark:border-[#12151C] space-y-fib-8">
                                                    <div className="font-mono text-microcopy font-bold uppercase tracking-wider text-[#475569] dark:text-[#8A93A6] flex items-center gap-fib-8">
                                                        <span className="material-symbols-outlined text-[16px]">
                                                            description
                                                        </span>
                                                        <span>
                                                            {t(
                                                                'b2b_faenas.sec_clarification_docs'
                                                            )}
                                                        </span>
                                                    </div>
                                                    <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                                        {clarificationDocs.map((doc) => {
                                                            const isResolved =
                                                                doc.resolutionStatus ===
                                                                'RESOLVED_BY_DOC';
                                                            return (
                                                                <div
                                                                    key={
                                                                        doc.clarificationId ||
                                                                        `${doc.casSha256}_${doc.linkedAlertCode}`
                                                                    }
                                                                    className={cn(
                                                                        'pl-fib-13 py-fib-8 border-l-[3px] flex flex-wrap items-center justify-between gap-fib-8',
                                                                        isResolved
                                                                            ? 'border-l-[#00AEEF]'
                                                                            : 'border-l-[#C68346]'
                                                                    )}
                                                                >
                                                                    <div className="min-w-0 space-y-[2px]">
                                                                        <div className="flex flex-wrap items-center gap-fib-8 font-mono text-data-dense">
                                                                            <span className="text-[#0F172A] dark:text-[#F3F4F6] truncate max-w-[260px]">
                                                                                {doc.documentTitle ||
                                                                                    doc.filename}
                                                                            </span>
                                                                            <span
                                                                                className={cn(
                                                                                    'text-microcopy font-bold uppercase',
                                                                                    isResolved
                                                                                        ? 'text-[#00AEEF]'
                                                                                        : 'text-[#C68346]'
                                                                                )}
                                                                            >
                                                                                {isResolved
                                                                                    ? t(
                                                                                          'b2b_faenas.clarification_status_resolved'
                                                                                      )
                                                                                    : t(
                                                                                          'b2b_faenas.clarification_status_pending'
                                                                                      )}
                                                                            </span>
                                                                        </div>
                                                                        <div className="flex flex-wrap items-center gap-fib-8 font-mono text-microcopy text-[#475569] dark:text-[#8A93A6] tabular-nums">
                                                                            <span>
                                                                                {doc.linkedAlertCode}
                                                                            </span>
                                                                            <span>
                                                                                {formatCasTelemetry(
                                                                                    doc.originalBytes,
                                                                                    doc.optimizedBytes,
                                                                                    doc.savingsPct
                                                                                )}
                                                                            </span>
                                                                        </div>
                                                                    </div>
                                                                    <button
                                                                        type="button"
                                                                        disabled={isBusy}
                                                                        onClick={() =>
                                                                            setClarificationDocs(
                                                                                (prev) =>
                                                                                    prev.filter(
                                                                                        (item) =>
                                                                                            item.clarificationId !==
                                                                                                doc.clarificationId &&
                                                                                            !(
                                                                                                item.casSha256 ===
                                                                                                    doc.casSha256 &&
                                                                                                item.linkedAlertCode ===
                                                                                                    doc.linkedAlertCode
                                                                                            )
                                                                                    )
                                                                            )
                                                                        }
                                                                        title={t(
                                                                            'b2b_faenas.reg_remove_clarification_aria'
                                                                        )}
                                                                        aria-label={t(
                                                                            'b2b_faenas.reg_remove_clarification_aria'
                                                                        )}
                                                                        className={
                                                                            FAENAS_FLAT_ICON_BTN
                                                                        }
                                                                    >
                                                                        <span className="material-symbols-outlined text-[18px]">
                                                                            delete
                                                                        </span>
                                                                    </button>
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    );
                                })()}
                            </div>
                        )}
                    </div>

                    {/* Pie de Paso Contextual (Pasos 2, 3, 4, 5 y 6) */}
                    {step > 1 && (
                        <footer className="px-[21px] py-[13px] border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center justify-end gap-fib-13 shrink-0">
                            {step === 2 && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => {
                                        setErrorMsg(null);
                                        setStep(3);
                                    }}
                                    className={FAENAS_PRIMARY_BTN}
                                >
                                    <span>{t('b2b_faenas.reg_go_tgr')}</span>
                                    <span className="material-symbols-outlined text-[18px]">
                                        arrow_forward
                                    </span>
                                </button>
                            )}

                            {step === 3 && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => {
                                        setErrorMsg(null);
                                        setStep(isThirdPartyFlow ? 4 : 5);
                                    }}
                                    className={FAENAS_PRIMARY_BTN}
                                >
                                    <span>
                                        {isThirdPartyFlow
                                            ? t('b2b_faenas.reg_go_third_party')
                                            : t('b2b_faenas.reg_skip_to_instrument')}
                                    </span>
                                    <span className="material-symbols-outlined text-[18px]">
                                        arrow_forward
                                    </span>
                                </button>
                            )}

                            {step === 4 && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => {
                                        setErrorMsg(null);
                                        setStep(5);
                                    }}
                                    className={FAENAS_PRIMARY_BTN}
                                >
                                    <span>{t('b2b_faenas.reg_skip_to_instrument')}</span>
                                    <span className="material-symbols-outlined text-[18px]">
                                        arrow_forward
                                    </span>
                                </button>
                            )}

                            {step === 5 && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => {
                                        setErrorMsg(null);
                                        setStep(6);
                                    }}
                                    className={FAENAS_PRIMARY_BTN}
                                >
                                    <span>{t('b2b_faenas.reg_go_closing')}</span>
                                    <span className="material-symbols-outlined text-[18px]">
                                        arrow_forward
                                    </span>
                                </button>
                            )}

                            {step === 6 && (
                                <button
                                    type="button"
                                    disabled={isBusy || !canConsolidate}
                                    onClick={handleRequestCommit}
                                    className={FAENAS_PRIMARY_BTN}
                                >
                                    <span>{t('b2b_faenas.reg_btn_consolidate')}</span>
                                </button>
                            )}
                        </footer>
                    )}
                </div>
            </div>

            <AdminStepUpOtpModal
                open={stepUpOpen}
                accountId={accountId}
                actionType="PROJECT_MUTATION"
                title={projectName.trim() || t('b2b_faenas.reg_commit_title')}
                payloadForHash={onboardingBasePayload}
                granularSelection={false}
                loading={committing}
                onConfirmed={handleStepUpConfirmed}
                onCancel={() => {
                    if (!committing) setStepUpOpen(false);
                }}
            />
        </>
    );
};

export default FaenaRegistrationModal;
