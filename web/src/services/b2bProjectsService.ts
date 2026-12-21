import { z, ZodError } from 'zod';
import i18n from '../i18n';
import { auth } from '../config/firebase';
import { getApiUrl } from '../utils/network';
import { mediaDigestorClient } from '../core/media/MediaDigestorClient';
import type { DigestedMediaDescriptor, MediaAccessTier } from '../contracts/media.contracts';
import {
    type ClarificationDocument,
    type ClarificationResolutionStatus,
    CommitHitlDocumentPayloadSchema,
    ComplianceAlertSchema,
    ConfirmThirdPartyRenewalPayloadSchema,
    CorporateKycLevel1Schema,
    CreateDraftProjectPayloadSchema,
    CreateSiteGisFeaturePayloadSchema,
    DeleteSiteGisFeaturePayloadSchema,
    DynamicContractDigestSchema,
    EnamiReadinessReportSchema,
    ExtractDocumentPreviewPayloadSchema,
    ExtractedProjectMediaSchema,
    ExtractProjectDocumentPayloadSchema,
    GeoElevationProfileRequestSchema,
    GeoElevationProfileResponseSchema,
    GeoRouteRequestSchema,
    GeoRouteResponseSchema,
    InstrumentDigestSchema,
    KmzGeometrySummarySchema,
    MiningDocumentCategorySchema,
    MiningProjectProfileSchema,
    MiningTenureSchema,
    OperationalTopologySchema,
    OwnershipMatchResultSchema,
    PillarExtractionRecordSchema,
    PillarFindingSchema,
    ReprocessCasResponseSchema,
    ResolveTemporalConflictPayloadSchema,
    SiteDailyAuditRecordSchema,
    SiteEnvironmentalOperationsSnapshotSchema,
    SiteFuelPriceHistoryRecordSchema,
    SiteFuelPricesReportSchema,
    SiteGeoIntelligenceSchema,
    SiteGisFeatureSchema,
    SiteSeismicEventSchema,
    StepUpOtpSendSchema,
    StepUpOtpVerifySchema,
    UpdateB2BAccountProfilePayloadSchema,
    UpdateCorporateKycPayloadSchema,
    UpdateMiningProjectPayloadSchema,
    UpgradeTopologySchema,
    UpsertMiningTenurePayloadSchema,
    type CdvFreshnessStatus,
    type CommitHitlDocumentPayload,
    type ComplianceAlert,
    type ConfirmThirdPartyRenewalPayload,
    type CorporateKycLevel1,
    type CreateDraftProjectPayload,
    type CreateSiteGisFeaturePayload,
    type DeleteSiteGisFeaturePayload,
    type DocumentSlotHint,
    type DynamicContractDigest,
    type DynamicContractFact,
    type EnamiPadronDocumentCategory,
    type EnamiPadronStatus,
    type EnamiReadinessReport,
    type ExtractDocumentPreviewPayload,
    type ExtractedProjectMedia,
    type ExtractProjectDocumentPayload,
    type FieldProvenanceEntry,
    type GeoCandidate,
    type GeoElevationProfileRequest,
    type GeoElevationProfileResponse,
    type GeoRouteRequest,
    type GeoRouteResponse,
    type InstrumentDigest,
    type KmzGeometrySummary,
    type MiningDocumentCategory,
    type MiningProjectProfile,
    type MiningTenure,
    type OfftakeSummary,
    type OperationalEligibility,
    type OperationalTopology,
    type OwnershipMatchResult,
    type PillarExtractionRecord,
    type PillarFinding,
    type ProjectAlertsSummary,
    type ReprocessCasDocumentOutcome,
    type ReprocessCasResponse,
    type ResolveTemporalConflictPayload,
    type SiteDailyAuditRecord,
    type SiteEnvironmentalOperationsSnapshot,
    type SiteFuelPriceHistoryRecord,
    type SiteFuelPricesReport,
    type SiteGeoIntelligence,
    type SiteGisFeature,
    type SiteSeismicEvent,
    type StepUpActionType,
    type StepUpOtpSendPayload,
    type StepUpOtpVerifyPayload,
    type TgrDocumentSubtype,
    type UpdateB2BAccountProfilePayload,
    type UpdateCorporateKycPayload,
    type UpdateMiningProjectPayload,
    type UpgradeTopologyPayload,
    type UpsertMiningTenurePayload,
} from '../contracts/mining-projects.contracts';

const CommitHitlExtendedValidationSchema = CommitHitlDocumentPayloadSchema.extend({
    documentCategory: z.union([
        MiningDocumentCategorySchema,
        z.literal('ACLARACION_DOCUMENTAL'),
    ]),
});

export type {
    ClarificationDocument,
    ClarificationResolutionStatus,
    CreateDraftProjectPayload,
    DocumentSlotHint,
    PillarExtractionRecord,
    ReprocessCasDocumentOutcome,
    ReprocessCasResponse,
};

export const INTERNAL_FIELD_EMAIL_DOMAIN = 'internal.minreport.local';

/**
 * Alineado 1:1 con `src/utils/corporateEmailPolicy.ts` (`BLOCKED_PERSONAL_EMAIL_DOMAINS`).
 */
export const BLOCKED_PERSONAL_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
    'gmail.com',
    'googlemail.com',
    'hotmail.com',
    'hotmail.cl',
    'hotmail.es',
    'hotmail.com.ar',
    'hotmail.co.uk',
    'outlook.com',
    'outlook.cl',
    'outlook.es',
    'live.com',
    'live.cl',
    'live.com.mx',
    'msn.com',
    'yahoo.com',
    'yahoo.es',
    'yahoo.cl',
    'yahoo.com.ar',
    'yahoo.com.mx',
    'yahoo.com.br',
    'ymail.com',
    'rocketmail.com',
    'icloud.com',
    'me.com',
    'mac.com',
    'proton.me',
    'protonmail.com',
    'pm.me',
    'gmx.com',
    'gmx.net',
    'gmx.de',
    'gmx.es',
    'aol.com',
    'zoho.com',
    'zohomail.com',
    'mail.com',
    'tutanota.com',
    'tuta.io',
    'fastmail.com',
    'yandex.com',
    'yandex.ru',
    'vtr.net',
    'terra.cl',
    'mi.cl',
    '123.cl',
    'mailinator.com',
    'guerrillamail.com',
    'yopmail.com',
    'tempmail.com',
]);

export const BLOCKED_PERSONAL_DOMAIN_PATTERNS: readonly RegExp[] = [
    /^yahoo\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^hotmail\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^outlook\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^live\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^gmx\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^yandex\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^msn\.[a-z]{2,6}(\.[a-z]{2})?$/i,
];

export type B2BServiceCodedError = Error & {
    code?: string;
    i18nKey?: string;
    status?: number;
    details?: unknown;
};

function createCodedError(
    i18nKey: string,
    code: string,
    params?: Record<string, unknown>,
    extra?: { status?: number; details?: unknown }
): B2BServiceCodedError {
    const translated = i18n.isInitialized
        ? i18n.t(i18nKey, { ...(params || {}), defaultValue: i18nKey })
        : i18nKey;
    const err = new Error(String(translated)) as B2BServiceCodedError;
    err.code = code;
    err.i18nKey = i18nKey;
    if (extra?.status !== undefined) err.status = extra.status;
    if (extra?.details !== undefined) err.details = extra.details;
    return err;
}

function parseOutboundPayload<T>(
    schema: { parse: (input: unknown) => T },
    payload: unknown
): T {
    try {
        return schema.parse(payload);
    } catch (err) {
        if (err instanceof ZodError) {
            throw createCodedError('b2b_errors.invalid_payload', 'INVALID_PAYLOAD', undefined, {
                details: err.issues,
            });
        }
        throw err;
    }
}

export function validateStepUpOutboundPayload<T>(
    schema: { parse: (input: unknown) => unknown },
    payload: T
): T {
    parseOutboundPayload(schema, payload);
    return payload;
}

export function evaluateCorporateEmailClient(email: string): {
    validFormat: boolean;
    blocked: boolean;
    domain: string;
} {
    const clean = String(email || '').trim().toLowerCase();
    const emailSyntaxOk = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean);
    const atIndex = clean.lastIndexOf('@');
    if (!emailSyntaxOk || atIndex <= 0) {
        return { validFormat: false, blocked: false, domain: '' };
    }
    const domain = clean.slice(atIndex + 1).trim();
    const isInternalSynthetic =
        domain === INTERNAL_FIELD_EMAIL_DOMAIN ||
        domain.endsWith(`.${INTERNAL_FIELD_EMAIL_DOMAIN}`);
    const blocked =
        isInternalSynthetic ||
        BLOCKED_PERSONAL_EMAIL_DOMAINS.has(domain) ||
        BLOCKED_PERSONAL_DOMAIN_PATTERNS.some((pattern) => pattern.test(domain));
    return { validFormat: true, blocked, domain };
}

function canonicalizeValue(val: unknown): unknown {
    if (val === null || val === undefined) return val;
    if (Array.isArray(val)) return val.map(canonicalizeValue);
    if (typeof val === 'object') {
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(val as Record<string, unknown>).sort()) {
            const v = (val as Record<string, unknown>)[key];
            if (v !== undefined) {
                sorted[key] = canonicalizeValue(v);
            }
        }
        return sorted;
    }
    return val;
}

export async function computeCanonicalPayloadHash(payload: unknown): Promise<string> {
    const encoded = new TextEncoder().encode(JSON.stringify(canonicalizeValue(payload)));
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
}

export function formatBytesCompact(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes >= 1024 * 1024) {
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }
    if (bytes >= 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${Math.round(bytes)} B`;
}

export interface StepUpOtpSendResponse {
    success?: boolean;
    ok?: boolean;
    challengeId: string;
    maskedEmail: string;
    expiresAt?: string | number;
    expiresInSeconds?: number;
    ttlSeconds?: number;
    resendCooldownSeconds?: number;
}

export interface StepUpOtpVerifyResponse {
    success?: boolean;
    verified?: boolean;
    challengeId: string;
    stepUpProof: string;
    proofExpiresInSeconds?: number;
    expiresAt?: string | number;
    verifiedAt?: string | number;
}

export interface AccountKycResponse {
    accountId: string;
    operationalTopology?: OperationalTopology;
    kyc: CorporateKycLevel1 | null;
    accountSummary?: {
        taxId?: string;
        name?: string;
        countryCode?: string;
        dpaVersion?: string;
        dpaAcceptedAt?: string | number;
    };
}

export interface UpdateAccountProfileResponse {
    success: boolean;
    account: Record<string, unknown>;
    stepUpChallengeId?: string;
}

export interface PrivateLegalRecord {
    recordId: string;
    documentCategory?: MiningDocumentCategory | string;
    buyerEntityName?: string;
    casSha256?: string;
    privateEconomicFacts?: DynamicContractFact[];
    executiveSummary?: string | null;
    stepUpChallengeId?: string;
    createdAt?: string | number;
    updatedAt?: string | number;
}

export interface MiningProjectDetailResponse {
    project: MiningProjectProfile;
    tenures: MiningTenure[];
    digests: DynamicContractDigest[];
    legalDocuments?: Array<{
        docId?: string;
        documentId?: string;
        documentCategory: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL';
        casSha256: string;
        downloadUrl?: string;
        originalFilename?: string;
        originalBytes: number;
        optimizedBytes: number;
        savingsPct: number;
        pageCount?: number;
        accessTier?: MediaAccessTier;
        linkedAlertCode?: string;
        linkedAlertId?: string;
        resolutionStatus?: ClarificationResolutionStatus;
        documentTitle?: string;
        extractedSummary?: string;
        verifiedEffectiveExpiryDate?: string | null;
        verifiedGrantorOrHolderName?: string | null;
        createdAt?: string | number;
    }>;
    privateLegalRecords?: PrivateLegalRecord[];
    alerts?: ComplianceAlert[];
    findings?: PillarFinding[];
    pillarExtractions?: PillarExtractionRecord[];
    managerHistory?: Array<{
        assignmentId?: string;
        primaryManagerUid: string;
        actingManagerUid?: string | null;
        actingValidUntil?: string | null;
        reason?: string;
        assignedByUid?: string;
        createdAt?: string | number;
    }>;
}

export type CommitHitlDocumentExtendedPayload = Omit<
    CommitHitlDocumentPayload,
    'documentCategory'
> & {
    documentCategory: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL';
    slotHint?: DocumentSlotHint | null;
    linkedFindingId?: string;
    linkedAlertCode?: string;
    linkedAlertId?: string;
    locationHints?: DocumentExtractionResponse['locationHints'] | Record<string, unknown> | null;
    extractedMedia?: ExtractedProjectMedia[];
    activateDraft?: boolean;
    privateEconomicFacts?: DynamicContractFact[];
    executiveSummary?: string | null;
};

export interface CommitHitlDocumentResponse {
    success: boolean;
    documentId?: string;
    digestId?: string | null;
    registeredAlertIds?: string[];
    alertsSummary?: ProjectAlertsSummary | null;
    offtakeSummary?: OfftakeSummary | null;
    operationalEligibility?: OperationalEligibility | null;
    project?: MiningProjectProfile;
    tenure?: MiningTenure | null;
    fieldProvenance?: Record<string, FieldProvenanceEntry>;
    geoFix?: unknown;
    stepUpChallengeId?: string;
}

export interface ReconcileProjectResponse {
    success: boolean;
    project: MiningProjectProfile;
    tenures: MiningTenure[];
    complianceAlerts: ComplianceAlert[];
    pillarExtractions?: PillarExtractionRecord[];
    fieldProvenance?: Record<string, FieldProvenanceEntry>;
    effectiveLegalExpiryDate?: string | null;
    locationPrecision?: MiningProjectProfile['locationPrecision'];
    hasExactLocation?: boolean;
    consolidatedAt?: string;
}

export interface ReprocessProjectCasResult extends ReprocessCasResponse {
    success: boolean;
    project: MiningProjectProfile;
    tenures: MiningTenure[];
    complianceAlerts: ComplianceAlert[];
    pillarExtractions?: PillarExtractionRecord[];
    fieldProvenance?: Record<string, FieldProvenanceEntry>;
}

export interface TgrPatentStructuredProposal {
    documentSubtype?: TgrDocumentSubtype;
    certificateNumber?: string;
    payerName?: string;
    ownerName?: string;
    ownerTaxId?: string;
    rolNacionalMinero?: string;
    concessionName?: string;
    concessionType?: 'EXPLOITATION' | 'EXPLORATION';
    cantidadPertenencias?: number;
    surfaceHa?: number;
    ubicacionPertenencia?: string;
    commune?: string;
    region?: string;
    regProvComunaCode?: string;
    registroTipo?: 'PROPIEDAD' | 'DESCUBRIMIENTOS';
    fojas?: string;
    numero?: string;
    anio?: number;
    conservadorComuna?: string;
    folioNumber?: string;
    dueDate?: string;
    periodStartDate?: string;
    periodEndDate?: string;
    paymentDate?: string;
    latestPaidYear?: number;
    paidYears?: number[];
    tasaAnual?: string;
    valorUtm?: number;
    valorUtmMesPago?: number;
    totalPagadoClp?: number;
    sancionArt149Clp?: number;
    reducedBenefit?: boolean;
    latePaymentWithSurcharge?: boolean;
    bankInstitution?: string;
    transactionId?: string;
    currency?: string;
    [key: string]: unknown;
}

export interface DocumentExtractionResponse {
    documentCategory: MiningDocumentCategory;
    mode:
        | 'LEGAL_REGULATORY_KYC'
        | 'DYNAMIC_OFFTAKE_DIGEST'
        | 'HYBRID_THIRD_PARTY_CONTRACT'
        | 'HYBRID_SERNAGEOMIN_INSTRUMENT'
        | string;
    classificationConfidence?: number;
    summaryTitle?: string;
    executiveSummary?: string;
    digest?: DynamicContractDigest;
    additionalFacts?: DynamicContractDigest['criticalFacts'];
    criticalFacts?: DynamicContractDigest['criticalFacts'];
    privateEconomicFacts?: DynamicContractDigest['criticalFacts'];
    cdvFreshnessStatus?: CdvFreshnessStatus;
    locationHints?: {
        utmCoordinate?: string;
        gpsCoordinate?: string;
        utmZone?: number;
        eastingM?: number;
        northingM?: number;
        lat?: number;
        lng?: number;
        datum?: string;
        address?: string;
        commune?: string;
        region?: string;
        elevationM?: number | null;
        siteSector?: string | null;
        utmVertices?: GeoCandidate[];
    };
    extractedMedia?: ExtractedProjectMedia[];
    instrumentDigest?: InstrumentDigest;
    proposedFields?: Array<{
        fieldPath?: string;
        field?: string;
        section?: string;
        label?: string;
        value?: string;
        suggested?: string;
        unit?: string;
        sourcePage?: number;
        verbatimExcerpt?: string;
        confidence?: number;
        severity?: 'NOMINAL' | 'ATTENTION' | 'CRITICAL';
    }>;
    structuredProposal?: {
        kyc?: {
            legalName?: string;
            taxId?: string;
            siiActivityCodes?: string[];
            legalAddressStreet?: string;
            legalAddressCommune?: string;
            legalAddressRegion?: string;
            repFullName?: string;
            repTaxId?: string;
            powerRegistryType?: 'RES' | 'CBR';
            cveOrFolio?: string;
            powerIssueDate?: string;
        };
        tenure?: Record<string, any>;
        sernageomin?: Record<string, any>;
        tgrPatent?: TgrPatentStructuredProposal;
        enamiPadron?: Partial<EnamiPadronStatus>;
        thirdPartyContract?: Record<string, any>;
        [key: string]: unknown;
    };
    extractedDeadlines?: DynamicContractDigest['extractedDeadlines'];
    crossCheckFlags?: DynamicContractDigest['crossCheckFlags'];
    deterministicValidations?: {
        tenureFlags?: Array<{ code: string; severity: 'ATTENTION' | 'CRITICAL'; blocking: boolean; message: string }>;
        crossCheckFlags?: DynamicContractDigest['crossCheckFlags'];
        effectiveLegalExpiryDate?: string | null;
        cdvFreshnessStatus?: CdvFreshnessStatus;
    };
    casMetadata?: {
        casSha256: string;
        downloadUrl?: string;
        originalFilename?: string;
        originalBytes: number;
        optimizedBytes: number;
        savingsPct: number;
    };
}

export interface PreliminaryComplianceAlert {
    alertId: string;
    tenantId?: string;
    projectId?: string;
    category: string;
    ruleCode: string;
    severity: 'NOMINAL' | 'ATTENTION' | 'CRITICAL';
    blocking?: boolean;
    title: string;
    summary?: string;
    dueDate?: string | null;
    daysRemaining?: number | null;
    status?: string;
    sourceRef?: string;
}

export interface ClarificationExtractionProposal {
    documentTitle?: string;
    extractedSummary?: string;
    verifiedEffectiveExpiryDate?: string | null;
    verifiedGrantorOrHolderName?: string | null;
    suggestedResolutionStatus?: ClarificationResolutionStatus;
}

export interface PdfIngestionJobResponse {
    success?: boolean;
    jobId: string;
    projectId?: string;
    status:
        | 'PENDING'
        | 'PROCESSING'
        | 'RETRYING'
        | 'COMPLETED'
        | 'PARTIAL_WITH_ERRORS'
        | 'FAILED'
        | string;
    pagesTotal: number;
    pagesDigested: number;
    pagesFailed: number;
    failedWindowRanges?: Array<{ fromPage: number; toPage: number; error?: string }>;
    truncatedCollections?: string[];
    result?: DocumentExtractionResponse | null;
    extraction?: DocumentExtractionResponse | null;
    ownershipMatch?: OwnershipMatchResult | null;
    extractedMedia?: ExtractedProjectMedia[];
    preliminaryAlerts?: PreliminaryComplianceAlert[];
    preliminaryAlertsSummary?: ProjectAlertsSummary | null;
    tgrPatent?: TgrPatentStructuredProposal | null;
    clarificationProposal?: ClarificationExtractionProposal | null;
    retriedWindowsCount?: number;
    createdAt?: string | number;
    updatedAt?: string | number;
    completedAt?: string | number | null;
}

export interface ExtractProjectDocumentOptions {
    accountId?: string;
    pollIntervalMs?: number;
    maxPollAttempts?: number;
    onJobProgress?: (job: PdfIngestionJobResponse) => void;
    fetchJob?: (jobId: string) => Promise<PdfIngestionJobResponse>;
}

export interface DocumentExtractionPreviewResponse {
    success?: boolean;
    extraction: DocumentExtractionResponse;
    ownershipMatch: OwnershipMatchResult | null;
    extractedMedia: ExtractedProjectMedia[];
    preliminaryAlerts: PreliminaryComplianceAlert[];
    preliminaryAlertsSummary?: ProjectAlertsSummary | null;
    tgrPatent?: TgrPatentStructuredProposal | null;
    clarificationProposal?: ClarificationExtractionProposal | null;
}

export interface LegalPdfCasUploadResult {
    descriptor: DigestedMediaDescriptor;
    originalBytes: number;
    optimizedBytes: number;
    savingsPct: number;
    sha256: string;
    filename: string;
}

async function getAuthHeaders(
    accountId?: string,
    includeJsonContentType: boolean = true
): Promise<Record<string, string>> {
    let idToken = '';
    if (auth.currentUser) {
        idToken = await auth.currentUser.getIdToken();
    } else if (typeof window !== 'undefined') {
        idToken =
            localStorage.getItem('dev_auth_token') ||
            localStorage.getItem('dev_vault_token') ||
            '';
    }
    if (!idToken) {
        throw createCodedError('b2b_errors.auth_required', 'AUTH_REQUIRED', undefined, {
            status: 401,
        });
    }
    const headers: Record<string, string> = {
        Authorization: `Bearer ${idToken}`,
    };
    if (includeJsonContentType) {
        headers['Content-Type'] = 'application/json';
    }
    const resolvedAccount =
        accountId ||
        (typeof window !== 'undefined' ? localStorage.getItem('minreport_active_account_id') : null);
    if (resolvedAccount) {
        headers['X-Active-Account-Id'] = resolvedAccount;
    }
    return headers;
}

function stripStepUpEnvelopeFields(payload: unknown): unknown {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return payload;
    }
    const proto = Object.getPrototypeOf(payload);
    if (proto !== Object.prototype && proto !== null) {
        return payload;
    }
    const clone: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
    delete clone.stepUpProof;
    delete clone.confirmationKeyword;
    delete clone.confirmKeyword;
    return clone;
}

async function buildStepUpPayloadHashHeader(body: unknown): Promise<string | undefined> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
    const rec = body as Record<string, unknown>;
    if (typeof rec.stepUpProof !== 'string' || !rec.stepUpProof.trim()) return undefined;
    return computeCanonicalPayloadHash(stripStepUpEnvelopeFields(rec));
}

function sanitizeBackendErrorMessage(rawMessage: unknown, status: number, code?: string): string {
    const raw = String(rawMessage ?? '').trim();
    const fallbackInvalid = i18n.isInitialized
        ? String(
              i18n.t('b2b_errors.invalid_payload', {
                  defaultValue: 'Datos de entrada inválidos para la operación.',
              })
          )
        : 'Datos de entrada inválidos para la operación.';
    const fallbackGeneric = i18n.isInitialized
        ? String(
              i18n.t('b2b_faenas.err_authorized_op', {
                  defaultValue: 'No se pudo completar la operación solicitada.',
              })
          )
        : 'No se pudo completar la operación solicitada.';

    if (!raw) return status >= 400 && status < 500 ? fallbackInvalid : fallbackGeneric;

    const codeUpper = String(code || '').trim().toUpperCase();
    if (codeUpper === 'STEPUP_INVALID_OTP' || /\bSTEPUP_INVALID_OTP\b/i.test(raw)) {
        return i18n.isInitialized
            ? String(
                  i18n.t('b2b_faenas.otp_invalid_error', {
                      defaultValue:
                          'El código de 6 dígitos no es válido o venció. Revise su correo e intente nuevamente.',
                  })
              )
            : 'El código de 6 dígitos no es válido o venció. Revise su correo e intente nuevamente.';
    }

    if (/\bSINGLE_SITE_INTEGRATED\b|\bMULTI_SITE_SEGREGATED\b/.test(raw)) {
        return i18n.isInitialized
            ? String(
                  i18n.t('b2b_topology.single_site_limit_msg', {
                      defaultValue:
                          'La cuenta admite una sola faena. Habilite múltiples faenas antes de registrar una segunda faena.',
                  })
              )
            : 'La cuenta admite una sola faena. Habilite múltiples faenas antes de registrar una segunda faena.';
    }

    const hasRawTechnicalLeak =
        /approvedStructuredPatch\b/i.test(raw) ||
        /\bZodError\b/i.test(raw) ||
        /\binvalid_(?:type|enum_value|union|literal|string)\b/i.test(raw) ||
        /\bunrecognized_keys\b/i.test(raw) ||
        /\n\s+at\s+\S+/.test(raw) ||
        /^\s*[\[{][\s\S]*"(?:code|issues|path|expected|received)"[\s\S]*[\]}]\s*$/.test(raw) ||
        /\b(?:project_profiles|mining_tenures|pillar_extractions|Firestore|ECONNREFUSED)\b/.test(
            raw
        );

    if (hasRawTechnicalLeak) {
        return status >= 400 && status < 500 ? fallbackInvalid : fallbackGeneric;
    }

    const cleaned = raw
        .replace(/\bStep-?Up\s*OTP(?:\s*6D)?\b/gi, 'código de verificación')
        .replace(/\bOTP\s*6D\b/gi, 'código de 6 dígitos')
        .replace(/\b(?:HITL|CAS)\b/g, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/\s+([.,;:])/g, '$1')
        .trim();

    if (!cleaned || cleaned.length > 320) {
        return status >= 400 && status < 500 ? fallbackInvalid : fallbackGeneric;
    }
    return cleaned;
}

async function requestJson<T>(
    path: string,
    options: {
        method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
        accountId?: string;
        body?: unknown;
        stepUpPayloadHash?: string;
    } = {}
): Promise<T> {
    const headers = await getAuthHeaders(options.accountId, options.method !== 'GET');
    const stepUpHash =
        options.stepUpPayloadHash || (await buildStepUpPayloadHashHeader(options.body));
    if (stepUpHash) {
        headers['X-StepUp-Payload-Hash'] = stepUpHash;
    }
    const res = await fetch(getApiUrl(path), {
        method: options.method || 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        if (data?.error || data?.message) {
            const rawCode = data?.code || `HTTP_${res.status}`;
            const safeMessage = sanitizeBackendErrorMessage(
                data.error || data.message,
                res.status,
                rawCode
            );
            const err = new Error(safeMessage) as B2BServiceCodedError;
            err.code = rawCode;
            err.status = res.status;
            err.details = data?.details;
            throw err;
        }
        throw createCodedError(
            'b2b_errors.http_error',
            data?.code || `HTTP_${res.status}`,
            { status: res.status, path },
            { status: res.status, details: data?.details }
        );
    }
    return data as T;
}

function parseArrayItemsWithSchema<T>(
    items: unknown,
    schema: { safeParse: (item: unknown) => { success: boolean; data?: T } }
): T[] {
    if (!Array.isArray(items)) return [];
    const out: T[] = [];
    for (const item of items) {
        const parsed = schema.safeParse(item);
        out.push(parsed.success && parsed.data !== undefined ? parsed.data : (item as T));
    }
    return out;
}

function createDraftProjectImpl(
    accountId: string | undefined,
    payload: CreateDraftProjectPayload
): Promise<{ success: boolean; project: MiningProjectProfile }>;
function createDraftProjectImpl(
    payload: CreateDraftProjectPayload,
    accountId?: string
): Promise<{ success: boolean; project: MiningProjectProfile }>;
async function createDraftProjectImpl(
    arg1: string | undefined | CreateDraftProjectPayload,
    arg2?: CreateDraftProjectPayload | string
): Promise<{ success: boolean; project: MiningProjectProfile }> {
    const firstIsPayload =
        arg1 !== null && typeof arg1 === 'object' && 'projectName' in arg1;
    const rawPayload = firstIsPayload ? arg1 : arg2;
    const accountId = firstIsPayload
        ? typeof arg2 === 'string'
            ? arg2
            : undefined
        : typeof arg1 === 'string'
          ? arg1
          : undefined;
    const validated = parseOutboundPayload(CreateDraftProjectPayloadSchema, rawPayload);
    const res = await requestJson<{ success: boolean; project: MiningProjectProfile }>(
        '/api/b2b/projects/draft',
        {
            method: 'POST',
            accountId,
            body: validated,
        }
    );
    if (!res?.project) {
        throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
    }
    const parsedProject = MiningProjectProfileSchema.safeParse(res.project);
    return {
        ...res,
        project: parsedProject.success ? parsedProject.data : res.project,
    };
}

export const b2bProjectsService = {
    async digestAndUploadLegalPdf(
        file: File,
        options: {
            accountId?: string;
            projectId?: string;
            accessTier?: MediaAccessTier;
        } = {}
    ): Promise<LegalPdfCasUploadResult> {
        const clientOriginalBytes = file.size;
        const digested = await mediaDigestorClient.digestPdf(file, {
            enableClientSelectiveRaster: false,
        });
        const accessTier: MediaAccessTier = options.accessTier || 'CONTRACTUAL_PRIVATE';
        const headers = await getAuthHeaders(options.accountId, false);

        try {
            const preRes = await fetch(
                getApiUrl(
                    `/api/media/cas-preflight/${digested.sha256}?scope=TENANT_PRIVATE`
                ),
                { headers }
            );
            if (preRes.ok) {
                const preJson = await preRes.json().catch(() => ({}));
                if (preJson?.exists && preJson?.descriptor) {
                    const desc = preJson.descriptor as DigestedMediaDescriptor;
                    const orig = Math.max(clientOriginalBytes, desc.originalBytes || 0);
                    const opt = desc.optimizedBytes || digested.optimizedBytes;
                    const pct =
                        typeof desc.savingsPct === 'number'
                            ? desc.savingsPct
                            : orig > 0
                              ? Math.max(0, Math.round((1 - opt / orig) * 1000) / 10)
                              : 0;
                    return {
                        descriptor: desc,
                        originalBytes: orig,
                        optimizedBytes: opt,
                        savingsPct: pct,
                        sha256: desc.sha256,
                        filename: file.name,
                    };
                }
            }
        } catch {
            // Continuar hacia digest-upload multipart
        }

        const form = new FormData();
        form.append('file', digested.blob, file.name);
        form.append('profile', 'PDF_LEGAL_MINING');
        form.append('scope', 'TENANT_PRIVATE');
        form.append('accessTier', accessTier);
        form.append('clientOriginalBytes', String(clientOriginalBytes));
        if (options.projectId) {
            form.append('projectId', options.projectId);
        }

        const uploadRes = await fetch(getApiUrl('/api/media/digest-upload'), {
            method: 'POST',
            headers,
            body: form,
        });
        const uploadJson = await uploadRes.json().catch(() => ({}));
        if (!uploadRes.ok || !uploadJson?.descriptor) {
            if (uploadJson?.error) {
                const err = new Error(String(uploadJson.error)) as B2BServiceCodedError;
                err.code = uploadJson?.code || `HTTP_${uploadRes.status}`;
                err.status = uploadRes.status;
                throw err;
            }
            throw createCodedError(
                'b2b_errors.cas_digest_http',
                `HTTP_${uploadRes.status}`,
                { status: uploadRes.status },
                { status: uploadRes.status }
            );
        }

        const desc = uploadJson.descriptor as DigestedMediaDescriptor;
        const orig = Math.max(clientOriginalBytes, desc.originalBytes || 0);
        const opt = desc.optimizedBytes || digested.optimizedBytes;
        const pct =
            typeof desc.savingsPct === 'number'
                ? desc.savingsPct
                : orig > 0
                  ? Math.max(0, Math.round((1 - opt / orig) * 1000) / 10)
                  : 0;

        return {
            descriptor: desc,
            originalBytes: orig,
            optimizedBytes: opt,
            savingsPct: pct,
            sha256: desc.sha256,
            filename: file.name,
        };
    },

    async sendStepUpOtp(
        payload: StepUpOtpSendPayload,
        accountId?: string
    ): Promise<StepUpOtpSendResponse> {
        const validated = parseOutboundPayload(StepUpOtpSendSchema, payload);
        return requestJson<StepUpOtpSendResponse>('/api/b2b/admin/stepup-otp/send', {
            method: 'POST',
            accountId: accountId || validated.tenantId,
            body: validated,
        });
    },

    async verifyStepUpOtp(
        payload: StepUpOtpVerifyPayload,
        accountId?: string
    ): Promise<StepUpOtpVerifyResponse> {
        const validated = parseOutboundPayload(StepUpOtpVerifySchema, payload);
        return requestJson<StepUpOtpVerifyResponse>('/api/b2b/admin/stepup-otp/verify', {
            method: 'POST',
            accountId,
            body: validated,
        });
    },

    async sendStepUpOtpForObject(
        actionType: StepUpActionType,
        payloadObject: unknown,
        accountId?: string
    ): Promise<{ challenge: StepUpOtpSendResponse; payloadHash: string }> {
        const normalizedPayload = stripStepUpEnvelopeFields(payloadObject);
        const payloadHash = await computeCanonicalPayloadHash(normalizedPayload);
        const challenge = await this.sendStepUpOtp(
            {
                tenantId: accountId,
                actionType,
                payloadHash,
            },
            accountId
        );
        return { challenge, payloadHash };
    },

    async updateAccountProfile(
        payload: UpdateB2BAccountProfilePayload,
        accountId?: string
    ): Promise<UpdateAccountProfileResponse> {
        const validated = validateStepUpOutboundPayload(UpdateB2BAccountProfilePayloadSchema, payload);
        const res = await requestJson<UpdateAccountProfileResponse>('/api/b2b/account/profile', {
            method: 'PATCH',
            accountId,
            body: validated,
        });
        if (!res || typeof res !== 'object' || typeof res.success !== 'boolean') {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        return res;
    },

    async getAccountKyc(accountId?: string): Promise<AccountKycResponse> {
        const res = await requestJson<AccountKycResponse>('/api/b2b/account/kyc', {
            method: 'GET',
            accountId,
        });
        if (!res || typeof res.accountId !== 'string') {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsedTopo = res.operationalTopology
            ? OperationalTopologySchema.safeParse(res.operationalTopology)
            : null;
        const parsedKyc = res.kyc ? CorporateKycLevel1Schema.safeParse(res.kyc) : null;
        return {
            ...res,
            operationalTopology: parsedTopo?.success ? parsedTopo.data : res.operationalTopology,
            kyc: parsedKyc ? (parsedKyc.success ? parsedKyc.data : res.kyc) : null,
        };
    },

    async updateAccountKyc(
        payload: UpdateCorporateKycPayload,
        accountId?: string
    ): Promise<{ success: boolean; kyc: CorporateKycLevel1; stepUpChallengeId?: string }> {
        const validated = validateStepUpOutboundPayload(UpdateCorporateKycPayloadSchema, payload);
        const res = await requestJson<{
            success: boolean;
            kyc: CorporateKycLevel1;
            stepUpChallengeId?: string;
        }>('/api/b2b/account/kyc', {
            method: 'PATCH',
            accountId: accountId || validated.accountId,
            body: validated,
        });
        const parsedKyc = CorporateKycLevel1Schema.safeParse(res?.kyc);
        if (!res?.kyc) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        return {
            ...res,
            kyc: parsedKyc.success ? parsedKyc.data : res.kyc,
        };
    },

    async extractAccountKycDocument(
        payload: ExtractProjectDocumentPayload,
        accountId?: string
    ): Promise<DocumentExtractionResponse> {
        const validated = parseOutboundPayload(ExtractProjectDocumentPayloadSchema, payload);
        const res = await requestJson<{ extraction?: DocumentExtractionResponse } & DocumentExtractionResponse>(
            '/api/b2b/account/kyc/extract',
            {
                method: 'POST',
                accountId,
                body: validated,
            }
        );
        const extraction = (res?.extraction || res) as DocumentExtractionResponse;
        if (!extraction || typeof extraction !== 'object') {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        return extraction;
    },

    async upgradeTopology(
        payload: UpgradeTopologyPayload,
        accountId?: string
    ): Promise<{
        success: boolean;
        operationalTopology: OperationalTopology;
        stepUpChallengeId?: string;
    }> {
        const validated = validateStepUpOutboundPayload(UpgradeTopologySchema, payload);
        const res = await requestJson<{
            success: boolean;
            operationalTopology: OperationalTopology;
            stepUpChallengeId?: string;
        }>('/api/b2b/account/upgrade-topology', {
            method: 'POST',
            accountId,
            body: validated,
        });
        const parsedTopo = OperationalTopologySchema.safeParse(res?.operationalTopology);
        if (!parsedTopo.success) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        return {
            ...res,
            operationalTopology: parsedTopo.data,
        };
    },

    async listProjects(accountId?: string): Promise<{
        projects: MiningProjectProfile[];
        operationalTopology?: OperationalTopology;
    }> {
        const res = await requestJson<{
            projects?: MiningProjectProfile[];
            operationalTopology?: OperationalTopology;
        }>('/api/b2b/projects', {
            method: 'GET',
            accountId,
        });
        const parsedTopo = res?.operationalTopology
            ? OperationalTopologySchema.safeParse(res.operationalTopology)
            : null;
        return {
            projects: parseArrayItemsWithSchema(res?.projects, MiningProjectProfileSchema),
            operationalTopology: parsedTopo?.success ? parsedTopo.data : res?.operationalTopology,
        };
    },

    async listAssignedProjects(accountId?: string): Promise<{
        projects: MiningProjectProfile[];
        alerts?: ComplianceAlert[];
        operationalTopology?: OperationalTopology;
    }> {
        const res = await requestJson<{
            projects?: Array<MiningProjectProfile & { alerts?: ComplianceAlert[] }>;
            alerts?: ComplianceAlert[];
            operationalTopology?: OperationalTopology;
        }>('/api/b2b/projects/assigned', {
            method: 'GET',
            accountId,
        });
        const rawProjects = Array.isArray(res?.projects) ? res.projects : [];
        const projects = parseArrayItemsWithSchema(rawProjects, MiningProjectProfileSchema);
        const embeddedAlerts = rawProjects.flatMap((p) => (Array.isArray(p.alerts) ? p.alerts : []));
        const rawAlerts =
            Array.isArray(res?.alerts) && res.alerts.length > 0 ? res.alerts : embeddedAlerts;
        const parsedTopo = res?.operationalTopology
            ? OperationalTopologySchema.safeParse(res.operationalTopology)
            : null;
        return {
            projects,
            alerts: parseArrayItemsWithSchema(rawAlerts, ComplianceAlertSchema),
            operationalTopology: parsedTopo?.success ? parsedTopo.data : res?.operationalTopology,
        };
    },

    createDraftProject: createDraftProjectImpl,

    async reconcileProject(
        projectId: string,
        accountId?: string
    ): Promise<ReconcileProjectResponse> {
        const raw = await requestJson<any>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/reconcile`,
            {
                method: 'POST',
                accountId,
            }
        );
        if (!raw?.project) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsedProject = MiningProjectProfileSchema.safeParse(raw.project);
        return {
            success: Boolean(raw.success ?? true),
            project: parsedProject.success ? parsedProject.data : raw.project,
            tenures: parseArrayItemsWithSchema(raw.tenures, MiningTenureSchema),
            complianceAlerts: parseArrayItemsWithSchema(
                raw.complianceAlerts ?? raw.alerts ?? [],
                ComplianceAlertSchema
            ),
            pillarExtractions: parseArrayItemsWithSchema(
                raw.pillarExtractions,
                PillarExtractionRecordSchema
            ),
            fieldProvenance: raw.fieldProvenance,
            effectiveLegalExpiryDate: raw.effectiveLegalExpiryDate ?? null,
            locationPrecision: raw.locationPrecision,
            hasExactLocation: raw.hasExactLocation,
            consolidatedAt: raw.consolidatedAt,
        };
    },

    async reprocessProjectCas(
        projectId: string,
        accountId?: string
    ): Promise<ReprocessProjectCasResult> {
        const raw = await requestJson<any>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/reprocess-cas`,
            {
                method: 'POST',
                accountId,
                body: { forceReextract: true },
            }
        );
        if (!raw?.project) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsedResp = ReprocessCasResponseSchema.safeParse(raw);
        const parsedProject = MiningProjectProfileSchema.safeParse(raw.project);
        const base = parsedResp.success
            ? parsedResp.data
            : {
                  ok: Boolean(raw.ok ?? raw.success ?? true),
                  projectId: String(raw.projectId || projectId),
                  tenantId: String(raw.tenantId || accountId || ''),
                  processedCount: Number(raw.processedCount || 0),
                  skippedCount: Number(raw.skippedCount || 0),
                  errorCount: Number(raw.errorCount || 0),
                  outcomes: Array.isArray(raw.outcomes) ? raw.outcomes : [],
                  consolidatedAt: String(raw.consolidatedAt || new Date().toISOString()),
                  alertsSummary: raw.alertsSummary ?? null,
                  effectiveLegalExpiryDate: raw.effectiveLegalExpiryDate ?? null,
              };
        return {
            ...base,
            success: Boolean(raw.success ?? base.ok),
            project: parsedProject.success ? parsedProject.data : raw.project,
            tenures: parseArrayItemsWithSchema(raw.tenures, MiningTenureSchema),
            complianceAlerts: parseArrayItemsWithSchema(
                raw.complianceAlerts ?? raw.alerts ?? [],
                ComplianceAlertSchema
            ),
            pillarExtractions: parseArrayItemsWithSchema(
                raw.pillarExtractions,
                PillarExtractionRecordSchema
            ),
            fieldProvenance: raw.fieldProvenance,
        };
    },

    async getProjectDetail(
        projectId: string,
        accountId?: string
    ): Promise<MiningProjectDetailResponse> {
        const raw = await requestJson<any>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}`,
            {
                method: 'GET',
                accountId,
            }
        );
        if (!raw?.project) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsedProject = MiningProjectProfileSchema.safeParse(raw.project);
        const rawDigests = Array.isArray(raw.offtakeDigests)
            ? raw.offtakeDigests
            : Array.isArray(raw.digests)
              ? raw.digests
              : [];
        const rawAlerts = Array.isArray(raw.complianceAlerts)
            ? raw.complianceAlerts
            : Array.isArray(raw.alerts)
              ? raw.alerts
              : [];
        return {
            project: parsedProject.success ? parsedProject.data : raw.project,
            tenures: parseArrayItemsWithSchema(raw.tenures, MiningTenureSchema),
            digests: parseArrayItemsWithSchema(rawDigests, DynamicContractDigestSchema),
            legalDocuments: Array.isArray(raw.legalDocuments) ? raw.legalDocuments : [],
            privateLegalRecords: Array.isArray(raw.privateLegalRecords)
                ? (raw.privateLegalRecords as PrivateLegalRecord[])
                : [],
            alerts: parseArrayItemsWithSchema(rawAlerts, ComplianceAlertSchema),
            findings: parseArrayItemsWithSchema(raw.findings, PillarFindingSchema),
            pillarExtractions: parseArrayItemsWithSchema(
                raw.pillarExtractions,
                PillarExtractionRecordSchema
            ),
            managerHistory: Array.isArray(raw.managerAssignments)
                ? raw.managerAssignments
                : Array.isArray(raw.managerHistory)
                  ? raw.managerHistory
                  : [],
        };
    },

    async updateProject(
        projectId: string,
        payload: UpdateMiningProjectPayload,
        accountId?: string
    ): Promise<{ success: boolean; project: MiningProjectProfile }> {
        const validated = validateStepUpOutboundPayload(UpdateMiningProjectPayloadSchema, payload);
        const res = await requestJson<{ success: boolean; project: MiningProjectProfile }>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}`,
            {
                method: 'PATCH',
                accountId,
                body: validated,
            }
        );
        if (!res?.project) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsedProject = MiningProjectProfileSchema.safeParse(res.project);
        return {
            ...res,
            project: parsedProject.success ? parsedProject.data : res.project,
        };
    },

    async upsertTenure(
        projectId: string,
        payload: UpsertMiningTenurePayload,
        accountId?: string
    ): Promise<{
        success: boolean;
        tenure: MiningTenure;
        flags?: Array<{ code: string; severity: string; blocking: boolean; message: string }>;
    }> {
        const validated = validateStepUpOutboundPayload(UpsertMiningTenurePayloadSchema, payload);
        const res = await requestJson<{
            success: boolean;
            tenure: MiningTenure;
            flags?: Array<{ code: string; severity: string; blocking: boolean; message: string }>;
        }>(`/api/b2b/projects/${encodeURIComponent(projectId)}/tenures`, {
            method: 'POST',
            accountId,
            body: validated,
        });
        if (!res?.tenure) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsedTenure = MiningTenureSchema.safeParse(res.tenure);
        return {
            ...res,
            tenure: parsedTenure.success ? parsedTenure.data : res.tenure,
        };
    },

    async confirmThirdPartyRenewal(
        projectId: string,
        tenureId: string,
        payload: ConfirmThirdPartyRenewalPayload,
        accountId?: string
    ): Promise<{
        success: boolean;
        tenure: MiningTenure;
        project: MiningProjectProfile;
        complianceAlerts: ComplianceAlert[];
        findings: PillarFinding[];
        stepUpChallengeId?: string;
    }> {
        const validated = validateStepUpOutboundPayload(
            ConfirmThirdPartyRenewalPayloadSchema,
            payload
        );
        const res = await requestJson<{
            success?: boolean;
            tenure?: MiningTenure;
            project?: MiningProjectProfile;
            complianceAlerts?: ComplianceAlert[];
            findings?: PillarFinding[];
            stepUpChallengeId?: string;
        }>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/tenures/${encodeURIComponent(tenureId)}/confirm-renewal`,
            {
                method: 'POST',
                accountId,
                body: validated,
            }
        );
        if (!res?.tenure || !res?.project) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsedTenure = MiningTenureSchema.safeParse(res.tenure);
        const parsedProject = MiningProjectProfileSchema.safeParse(res.project);
        return {
            success: Boolean(res.success ?? true),
            tenure: parsedTenure.success ? parsedTenure.data : res.tenure,
            project: parsedProject.success ? parsedProject.data : res.project,
            complianceAlerts: parseArrayItemsWithSchema(
                res.complianceAlerts ?? [],
                ComplianceAlertSchema
            ),
            findings: parseArrayItemsWithSchema(res.findings ?? [], PillarFindingSchema),
            stepUpChallengeId: res.stepUpChallengeId,
        };
    },

    async resolveTemporalConflict(
        projectId: string,
        findingId: string,
        payload: ResolveTemporalConflictPayload,
        accountId?: string
    ): Promise<{
        success: boolean;
        project: MiningProjectProfile;
        findings: PillarFinding[];
        complianceAlerts: ComplianceAlert[];
        stepUpChallengeId?: string;
    }> {
        const validated = validateStepUpOutboundPayload(
            ResolveTemporalConflictPayloadSchema,
            payload
        );
        const res = await requestJson<{
            success?: boolean;
            project?: MiningProjectProfile;
            findings?: PillarFinding[];
            complianceAlerts?: ComplianceAlert[];
            stepUpChallengeId?: string;
        }>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/findings/${encodeURIComponent(findingId)}/resolve-temporal-conflict`,
            {
                method: 'POST',
                accountId,
                body: validated,
            }
        );
        if (!res?.project) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsedProject = MiningProjectProfileSchema.safeParse(res.project);
        return {
            success: Boolean(res.success ?? true),
            project: parsedProject.success ? parsedProject.data : res.project,
            findings: parseArrayItemsWithSchema(res.findings ?? [], PillarFindingSchema),
            complianceAlerts: parseArrayItemsWithSchema(
                res.complianceAlerts ?? [],
                ComplianceAlertSchema
            ),
            stepUpChallengeId: res.stepUpChallengeId,
        };
    },

    async getPdfIngestionJob(
        projectId: string,
        jobId: string,
        accountId?: string
    ): Promise<PdfIngestionJobResponse> {
        const res = await requestJson<PdfIngestionJobResponse>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/pdf-jobs/${encodeURIComponent(jobId)}`,
            {
                method: 'GET',
                accountId,
            }
        );
        if (!res || typeof res.jobId !== 'string') {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        return {
            ...res,
            pagesTotal: Number(res.pagesTotal ?? 0),
            pagesDigested: Number(res.pagesDigested ?? 0),
            pagesFailed: Number(res.pagesFailed ?? 0),
            failedWindowRanges: Array.isArray(res.failedWindowRanges) ? res.failedWindowRanges : [],
            truncatedCollections: Array.isArray(res.truncatedCollections)
                ? res.truncatedCollections
                : [],
        };
    },

    async retryPdfIngestionJob(
        projectId: string,
        jobId: string,
        options: { accountId?: string; runSync?: boolean } = {}
    ): Promise<PdfIngestionJobResponse> {
        const res = await requestJson<PdfIngestionJobResponse>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/pdf-jobs/${encodeURIComponent(jobId)}/retry`,
            {
                method: 'POST',
                accountId: options.accountId,
                body: options.runSync !== undefined ? { runSync: options.runSync } : {},
            }
        );
        if (!res || typeof res.jobId !== 'string') {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        return {
            ...res,
            pagesTotal: Number(res.pagesTotal ?? 0),
            pagesDigested: Number(res.pagesDigested ?? 0),
            pagesFailed: Number(res.pagesFailed ?? 0),
            failedWindowRanges: Array.isArray(res.failedWindowRanges) ? res.failedWindowRanges : [],
            truncatedCollections: Array.isArray(res.truncatedCollections)
                ? res.truncatedCollections
                : [],
        };
    },

    async pollPdfIngestionJobUntilSettled(
        projectId: string,
        initialJob: PdfIngestionJobResponse,
        options: ExtractProjectDocumentOptions = {}
    ): Promise<PdfIngestionJobResponse> {
        const terminalStatuses = new Set(['COMPLETED', 'PARTIAL_WITH_ERRORS', 'FAILED']);
        let current = initialJob;
        options.onJobProgress?.(current);
        if (terminalStatuses.has(String(current.status || '').toUpperCase())) {
            return current;
        }
        const pollMs = Math.max(250, options.pollIntervalMs ?? 1200);
        const maxAttempts = Math.max(1, options.maxPollAttempts ?? 120);
        const fetchJobFn =
            options.fetchJob ||
            ((jobId: string) => this.getPdfIngestionJob(projectId, jobId, options.accountId));
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, pollMs));
            current = await fetchJobFn(initialJob.jobId);
            options.onJobProgress?.(current);
            if (terminalStatuses.has(String(current.status || '').toUpperCase())) {
                return current;
            }
        }
        return current;
    },

    async extractProjectDocument(
        projectId: string,
        payload: ExtractProjectDocumentPayload,
        accountIdOrOptions?: string | ExtractProjectDocumentOptions
    ): Promise<DocumentExtractionResponse> {
        const opts: ExtractProjectDocumentOptions =
            typeof accountIdOrOptions === 'string'
                ? { accountId: accountIdOrOptions }
                : accountIdOrOptions || {};
        const validated = parseOutboundPayload(ExtractProjectDocumentPayloadSchema, payload);
        const outboundBody: ExtractProjectDocumentPayload = {
            ...validated,
            ...(payload.slotHint !== undefined ? { slotHint: payload.slotHint } : {}),
        };
        const res = await requestJson<
            Partial<PdfIngestionJobResponse> & {
                extraction?: DocumentExtractionResponse;
                result?: DocumentExtractionResponse;
            } & Partial<DocumentExtractionResponse>
        >(`/api/b2b/projects/${encodeURIComponent(projectId)}/documents/extract`, {
            method: 'POST',
            accountId: opts.accountId,
            body: outboundBody,
        });

        let resolvedExtraction = res?.extraction || res?.result;

        if (typeof res?.jobId === 'string' && res.jobId.trim()) {
            const initialJob: PdfIngestionJobResponse = {
                jobId: res.jobId,
                projectId,
                status: String(res.status || (resolvedExtraction ? 'COMPLETED' : 'PENDING')),
                pagesTotal: Number(res.pagesTotal ?? 0),
                pagesDigested: Number(res.pagesDigested ?? 0),
                pagesFailed: Number(res.pagesFailed ?? 0),
                failedWindowRanges: Array.isArray(res.failedWindowRanges)
                    ? res.failedWindowRanges
                    : [],
                truncatedCollections: Array.isArray(res.truncatedCollections)
                    ? res.truncatedCollections
                    : [],
                result: resolvedExtraction || null,
            };
            const settledJob = await this.pollPdfIngestionJobUntilSettled(
                projectId,
                initialJob,
                opts
            );
            resolvedExtraction =
                settledJob.result || settledJob.extraction || resolvedExtraction;
            if (!resolvedExtraction) {
                const err = new Error(
                    String(
                        settledJob.status === 'FAILED'
                            ? i18n.t('b2b_digest.err_extract', 'No fue posible procesar el documento PDF.')
                            : i18n.t('b2b_digest.err_extract', 'No fue posible procesar el documento PDF.')
                    )
                ) as B2BServiceCodedError;
                err.code = settledJob.status || 'PDF_JOB_INCOMPLETE';
                throw err;
            }
            return resolvedExtraction;
        }

        const extraction = (resolvedExtraction || res) as DocumentExtractionResponse;
        if (!extraction || typeof extraction !== 'object') {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        return extraction;
    },

    async getPreviewPdfIngestionJob(
        jobId: string,
        accountId?: string
    ): Promise<PdfIngestionJobResponse> {
        const res = await requestJson<PdfIngestionJobResponse>(
            `/api/b2b/projects/documents/extract-preview/jobs/${encodeURIComponent(jobId)}`,
            {
                method: 'GET',
                accountId,
            }
        );
        if (!res || typeof res.jobId !== 'string') {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        return {
            ...res,
            pagesTotal: Number(res.pagesTotal ?? 0),
            pagesDigested: Number(res.pagesDigested ?? 0),
            pagesFailed: Number(res.pagesFailed ?? 0),
            failedWindowRanges: Array.isArray(res.failedWindowRanges) ? res.failedWindowRanges : [],
            truncatedCollections: Array.isArray(res.truncatedCollections)
                ? res.truncatedCollections
                : [],
        };
    },

    async extractDocumentPreview(
        payload: ExtractDocumentPreviewPayload,
        accountIdOrOptions?: string | (ExtractProjectDocumentOptions & { projectId?: string })
    ): Promise<DocumentExtractionPreviewResponse> {
        const opts: ExtractProjectDocumentOptions & { projectId?: string } =
            typeof accountIdOrOptions === 'string'
                ? { accountId: accountIdOrOptions }
                : accountIdOrOptions || {};
        const validated = parseOutboundPayload(ExtractDocumentPreviewPayloadSchema, payload);
        const outboundBody: ExtractDocumentPreviewPayload & { projectId?: string } = {
            ...validated,
            ...(payload.slotHint !== undefined ? { slotHint: payload.slotHint } : {}),
            ...(opts.projectId ? { projectId: opts.projectId } : {}),
        };
        const res = await requestJson<
            Partial<DocumentExtractionPreviewResponse> &
                Partial<PdfIngestionJobResponse> & {
                    extraction?: DocumentExtractionResponse;
                    result?: DocumentExtractionResponse;
                }
        >('/api/b2b/projects/documents/extract-preview', {
            method: 'POST',
            accountId: opts.accountId,
            body: outboundBody,
        });

        let resolvedExtraction = res?.extraction || res?.result;
        let settledPreviewJob: PdfIngestionJobResponse | null = null;

        if (!resolvedExtraction && typeof res?.jobId === 'string' && res.jobId.trim()) {
            const resolvedProjectId =
                typeof res.projectId === 'string' && res.projectId.trim()
                    ? res.projectId.trim()
                    : opts.projectId;
            const initialJob: PdfIngestionJobResponse = {
                jobId: res.jobId,
                ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
                status: String(res.status || 'PENDING'),
                pagesTotal: Number(res.pagesTotal ?? 0),
                pagesDigested: Number(res.pagesDigested ?? 0),
                pagesFailed: Number(res.pagesFailed ?? 0),
                failedWindowRanges: Array.isArray(res.failedWindowRanges)
                    ? res.failedWindowRanges
                    : [],
                truncatedCollections: Array.isArray(res.truncatedCollections)
                    ? res.truncatedCollections
                    : [],
                result: null,
            };
            settledPreviewJob = await this.pollPdfIngestionJobUntilSettled(
                resolvedProjectId || '',
                initialJob,
                {
                    ...opts,
                    fetchJob:
                        opts.fetchJob ||
                        ((jobId) => this.getPreviewPdfIngestionJob(jobId, opts.accountId)),
                }
            );
            resolvedExtraction =
                settledPreviewJob.result || settledPreviewJob.extraction || undefined;
            if (!resolvedExtraction) {
                const err = new Error(
                    String(
                        i18n.t(
                            'b2b_digest.err_extract',
                            'No fue posible procesar el documento PDF.'
                        )
                    )
                ) as B2BServiceCodedError;
                err.code = settledPreviewJob.status || 'PDF_JOB_INCOMPLETE';
                throw err;
            }
        }

        if (!resolvedExtraction || typeof resolvedExtraction !== 'object') {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const rawOwnershipMatch =
            settledPreviewJob?.ownershipMatch !== undefined
                ? settledPreviewJob.ownershipMatch
                : res.ownershipMatch;
        const parsedOwnership = rawOwnershipMatch
            ? OwnershipMatchResultSchema.safeParse(rawOwnershipMatch)
            : null;
        const rawExtractedMedia =
            Array.isArray(settledPreviewJob?.extractedMedia) &&
            settledPreviewJob.extractedMedia.length > 0
                ? settledPreviewJob.extractedMedia
                : (res.extractedMedia ?? resolvedExtraction.extractedMedia ?? []);
        const parsedMedia = parseArrayItemsWithSchema(
            rawExtractedMedia,
            ExtractedProjectMediaSchema
        );
        const parsedDigest = resolvedExtraction.instrumentDigest
            ? InstrumentDigestSchema.safeParse(resolvedExtraction.instrumentDigest)
            : null;
        const resolvedPreliminaryAlerts = Array.isArray(settledPreviewJob?.preliminaryAlerts)
            ? settledPreviewJob.preliminaryAlerts
            : Array.isArray(res.preliminaryAlerts)
              ? res.preliminaryAlerts
              : [];
        const resolvedPreliminaryAlertsSummary =
            settledPreviewJob?.preliminaryAlertsSummary !== undefined
                ? settledPreviewJob.preliminaryAlertsSummary
                : (res.preliminaryAlertsSummary ?? null);
        const resolvedTgrPatent =
            settledPreviewJob?.tgrPatent !== undefined
                ? settledPreviewJob.tgrPatent
                : (res.tgrPatent ?? resolvedExtraction.structuredProposal?.tgrPatent ?? null);
        const resolvedClarificationProposal =
            settledPreviewJob?.clarificationProposal !== undefined
                ? settledPreviewJob.clarificationProposal
                : (res.clarificationProposal ?? null);

        return {
            success: settledPreviewJob?.success ?? res.success,
            extraction: {
                ...resolvedExtraction,
                extractedMedia: parsedMedia,
                ...(parsedDigest?.success ? { instrumentDigest: parsedDigest.data } : {}),
            },
            ownershipMatch: parsedOwnership?.success
                ? parsedOwnership.data
                : (rawOwnershipMatch ?? null),
            extractedMedia: parsedMedia,
            preliminaryAlerts: resolvedPreliminaryAlerts,
            preliminaryAlertsSummary: resolvedPreliminaryAlertsSummary,
            ...(resolvedTgrPatent ? { tgrPatent: resolvedTgrPatent } : {}),
            clarificationProposal: resolvedClarificationProposal,
        };
    },

    async uploadEnamiPdf(
        projectId: string,
        file: File,
        category: EnamiPadronDocumentCategory,
        accountId?: string,
        onJobProgress?: (job: PdfIngestionJobResponse) => void
    ): Promise<{
        uploaded: LegalPdfCasUploadResult;
        extraction: DocumentExtractionResponse;
    }> {
        const uploaded = await this.digestAndUploadLegalPdf(file, {
            accountId,
            projectId,
            accessTier: 'CONTRACTUAL_PRIVATE',
        });
        const extraction = await this.extractProjectDocument(
            projectId,
            {
                casSha256: uploaded.sha256,
                originalFilename: uploaded.filename,
                originalBytes: uploaded.originalBytes,
                optimizedBytes: uploaded.optimizedBytes,
                savingsPct: uploaded.savingsPct,
                hintCategory: category,
                accessTier: 'CONTRACTUAL_PRIVATE',
            },
            { accountId, onJobProgress }
        );
        return { uploaded, extraction };
    },

    async uploadOfftakePdf(
        projectId: string,
        file: File,
        category: 'PRIVATE_BUYER_CONTRACT' | 'MAQUILA_AGREEMENT',
        accountId?: string,
        onJobProgress?: (job: PdfIngestionJobResponse) => void
    ): Promise<{
        uploaded: LegalPdfCasUploadResult;
        extraction: DocumentExtractionResponse;
    }> {
        const uploaded = await this.digestAndUploadLegalPdf(file, {
            accountId,
            projectId,
            accessTier: 'CONTRACTUAL_PRIVATE',
        });
        const extraction = await this.extractProjectDocument(
            projectId,
            {
                casSha256: uploaded.sha256,
                originalFilename: uploaded.filename,
                originalBytes: uploaded.originalBytes,
                optimizedBytes: uploaded.optimizedBytes,
                savingsPct: uploaded.savingsPct,
                hintCategory: category,
                accessTier: 'CONTRACTUAL_PRIVATE',
            },
            { accountId, onJobProgress }
        );
        return { uploaded, extraction };
    },

    async commitHitlDocument(
        projectId: string,
        payload: CommitHitlDocumentExtendedPayload,
        accountId?: string
    ): Promise<CommitHitlDocumentResponse> {
        const validated = validateStepUpOutboundPayload(
            CommitHitlExtendedValidationSchema,
            payload
        );
        const outboundBody: CommitHitlDocumentExtendedPayload = {
            ...validated,
            ...(payload.slotHint !== undefined ? { slotHint: payload.slotHint } : {}),
            ...(payload.linkedFindingId !== undefined
                ? { linkedFindingId: payload.linkedFindingId }
                : {}),
            ...(payload.linkedAlertCode !== undefined
                ? { linkedAlertCode: payload.linkedAlertCode }
                : {}),
            ...(payload.linkedAlertId !== undefined ? { linkedAlertId: payload.linkedAlertId } : {}),
            ...(payload.locationHints !== undefined ? { locationHints: payload.locationHints } : {}),
            ...(payload.extractedMedia !== undefined
                ? { extractedMedia: payload.extractedMedia }
                : {}),
            ...(payload.activateDraft !== undefined ? { activateDraft: payload.activateDraft } : {}),
            ...(payload.privateEconomicFacts !== undefined
                ? { privateEconomicFacts: payload.privateEconomicFacts }
                : {}),
            ...(payload.executiveSummary !== undefined
                ? { executiveSummary: payload.executiveSummary }
                : {}),
        };
        const res = await requestJson<CommitHitlDocumentResponse>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/documents/commit-hitl`,
            {
                method: 'POST',
                accountId,
                body: outboundBody,
            }
        );
        const parsedProject = res?.project
            ? MiningProjectProfileSchema.safeParse(res.project)
            : null;
        const parsedTenure = res?.tenure ? MiningTenureSchema.safeParse(res.tenure) : null;
        return {
            ...res,
            ...(parsedProject
                ? { project: parsedProject.success ? parsedProject.data : res.project }
                : {}),
            ...(parsedTenure
                ? { tenure: parsedTenure.success ? parsedTenure.data : res.tenure }
                : {}),
        };
    },

    async updateProjectLocation(
        projectId: string,
        payload: {
            mode: 'UTM' | 'WGS84';
            eastingM?: number;
            northingM?: number;
            zone?: number;
            hemisphere?: 'S' | 'N';
            datum?: 'WGS84' | 'SIRGAS_CHILE' | 'PSAD56' | 'SAD69';
            lat?: number;
            lng?: number;
            altitudeM?: number | null;
            confirmationKeyword: 'ACTUALIZAR';
            stepUpProof: string;
        },
        accountId?: string
    ): Promise<{ success: boolean; geoFix: any; intelligence: SiteGeoIntelligence }> {
        const res = await requestJson<{
            success: boolean;
            geoFix: any;
            intelligence: SiteGeoIntelligence;
        }>(`/api/b2b/projects/${encodeURIComponent(projectId)}/location`, {
            method: 'PATCH',
            accountId,
            body: payload,
        });
        if (!res?.intelligence) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsedIntel = SiteGeoIntelligenceSchema.safeParse(res.intelligence);
        return {
            success: Boolean(res.success ?? true),
            geoFix: res.geoFix ?? null,
            intelligence: parsedIntel.success ? parsedIntel.data : res.intelligence,
        };
    },

    async getLocationIntelligence(
        projectId: string,
        options: { accountId?: string; refresh?: boolean } = {}
    ): Promise<SiteGeoIntelligence> {
        const query = options.refresh ? '?refresh=1' : '';
        const res = await requestJson<{
            success?: boolean;
            hasLocation?: boolean;
            intelligence?: SiteGeoIntelligence | null;
        }>(`/api/b2b/projects/${encodeURIComponent(projectId)}/location/intelligence${query}`, {
            method: 'GET',
            accountId: options.accountId,
        });
        if (!res?.intelligence) {
            throw createCodedError('b2b_location.no_coordinates', 'LOCATION_NOT_AVAILABLE', undefined, {
                status: 404,
            });
        }
        const parsed = SiteGeoIntelligenceSchema.safeParse(res.intelligence);
        return parsed.success ? parsed.data : res.intelligence;
    },

    async uploadProjectKmz(
        projectId: string,
        file: File,
        options: { accountId?: string } = {}
    ): Promise<{
        success: boolean;
        kmzAsset: KmzGeometrySummary;
        intelligence?: SiteGeoIntelligence | null;
    }> {
        const headers = await getAuthHeaders(options.accountId, false);
        const form = new FormData();
        form.append('file', file, file.name);
        const res = await fetch(
            getApiUrl(`/api/b2b/projects/${encodeURIComponent(projectId)}/location/kmz`),
            {
                method: 'POST',
                headers,
                body: form,
            }
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.kmzAsset) {
            if (data?.error) {
                const err = new Error(String(data.error)) as B2BServiceCodedError;
                err.code = data?.code || `HTTP_${res.status}`;
                err.status = res.status;
                throw err;
            }
            throw createCodedError('b2b_location.kmz_upload_err', `HTTP_${res.status}`, undefined, {
                status: res.status,
            });
        }
        const parsedKmz = KmzGeometrySummarySchema.safeParse(data.kmzAsset);
        const parsedIntel = data.intelligence
            ? SiteGeoIntelligenceSchema.safeParse(data.intelligence)
            : null;
        return {
            success: Boolean(data.success ?? true),
            kmzAsset: parsedKmz.success ? parsedKmz.data : data.kmzAsset,
            intelligence: parsedIntel
                ? parsedIntel.success
                    ? parsedIntel.data
                    : data.intelligence
                : null,
        };
    },

    async downloadProjectKmz(
        projectId: string,
        options: { accountId?: string } = {}
    ): Promise<{ blob: Blob; filename: string }> {
        const headers = await getAuthHeaders(options.accountId, false);
        const res = await fetch(
            getApiUrl(`/api/b2b/projects/${encodeURIComponent(projectId)}/location/kmz/export`),
            {
                method: 'GET',
                headers,
            }
        );
        if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            const err = new Error(
                String(errJson?.error || `Error HTTP ${res.status} exportando KMZ.`)
            ) as B2BServiceCodedError;
            err.code = errJson?.code || `HTTP_${res.status}`;
            err.status = res.status;
            throw err;
        }
        const blob = await res.blob();
        const disposition = res.headers.get('content-disposition') || '';
        const match = disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';\n]+)["']?/i);
        const filename = match?.[1] ? decodeURIComponent(match[1]) : `minreport_${projectId}.kmz`;
        return { blob, filename };
    },

    async getEnamiReadiness(
        projectId: string,
        accountId?: string
    ): Promise<EnamiReadinessReport> {
        const res = await requestJson<{ report?: EnamiReadinessReport } & EnamiReadinessReport>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/enami-readiness`,
            {
                method: 'GET',
                accountId,
            }
        );
        const rawReport = res?.report || res;
        const parsed = EnamiReadinessReportSchema.safeParse(rawReport);
        if (!parsed.success) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE', undefined, {
                details: parsed.error.issues,
            });
        }
        return parsed.data;
    },

    async listComplianceAlerts(options: {
        projectId?: string;
        accountId?: string;
    } = {}): Promise<ComplianceAlert[]> {
        const query = options.projectId
            ? `?projectId=${encodeURIComponent(options.projectId)}`
            : '';
        const res = await requestJson<{ alerts?: ComplianceAlert[] }>(
            `/api/b2b/compliance/alerts${query}`,
            {
                method: 'GET',
                accountId: options.accountId,
            }
        );
        return parseArrayItemsWithSchema(res?.alerts, ComplianceAlertSchema);
    },

    async getLocationEnvironmental(
        projectId: string,
        options: { accountId?: string; refresh?: boolean } = {}
    ): Promise<SiteEnvironmentalOperationsSnapshot | null> {
        const qs = options.refresh ? '?refresh=true' : '';
        const res = await requestJson<{
            hasLocation?: boolean;
            snapshot?: SiteEnvironmentalOperationsSnapshot | null;
        }>(`/api/b2b/projects/${encodeURIComponent(projectId)}/location/environmental${qs}`, {
            method: 'GET',
            accountId: options.accountId,
        });
        if (!res?.snapshot) return null;
        const parsed = SiteEnvironmentalOperationsSnapshotSchema.safeParse(res.snapshot);
        return parsed.success ? parsed.data : res.snapshot;
    },

    async getLocationAuditByDate(
        projectId: string,
        dateIso: string,
        options: { accountId?: string } = {}
    ): Promise<{ record: SiteDailyAuditRecord | null; seismicEvents: SiteSeismicEvent[] }> {
        const res = await requestJson<{
            record?: SiteDailyAuditRecord | null;
            seismicEvents?: SiteSeismicEvent[];
        }>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/location/history/date?date=${encodeURIComponent(dateIso)}`,
            {
                method: 'GET',
                accountId: options.accountId,
            }
        );
        const parsedRecord = res?.record ? SiteDailyAuditRecordSchema.safeParse(res.record) : null;
        return {
            record: parsedRecord?.success ? parsedRecord.data : res?.record ?? null,
            seismicEvents: parseArrayItemsWithSchema(res?.seismicEvents, SiteSeismicEventSchema),
        };
    },

    async downloadLocationHistoryCsv(
        projectId: string,
        options: { accountId?: string; from?: string; to?: string } = {}
    ): Promise<{ blob: Blob; filename: string }> {
        const params = new URLSearchParams();
        if (options.from) params.set('from', options.from);
        if (options.to) params.set('to', options.to);
        const qs = params.toString() ? `?${params.toString()}` : '';
        const headers = await getAuthHeaders(options.accountId, false);
        const res = await fetch(
            getApiUrl(
                `/api/b2b/projects/${encodeURIComponent(projectId)}/location/history/export.csv${qs}`
            ),
            { method: 'GET', headers }
        );
        if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            if (errJson?.error) {
                const err = new Error(String(errJson.error)) as B2BServiceCodedError;
                err.code = errJson?.code || `HTTP_${res.status}`;
                err.status = res.status;
                throw err;
            }
            throw createCodedError('b2b_errors.http_error', errJson?.code || `HTTP_${res.status}`, {
                status: res.status,
            });
        }
        const blob = await res.blob();
        const disposition = res.headers.get('content-disposition') || '';
        const match = disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';\n]+)["']?/i);
        const filename = match?.[1]
            ? decodeURIComponent(match[1])
            : `minreport_auditoria_ambiental_${projectId}.csv`;
        return { blob, filename };
    },

    async getLocationFuelPrices(
        projectId: string,
        options: { accountId?: string; radiusKm?: number } = {}
    ): Promise<SiteFuelPricesReport | null> {
        const params = new URLSearchParams();
        if (options.radiusKm) params.set('radiusKm', String(options.radiusKm));
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await requestJson<{ report?: SiteFuelPricesReport | null }>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/location/fuel-prices${qs}`,
            { method: 'GET', accountId: options.accountId }
        );
        if (!res?.report) return null;
        const parsed = SiteFuelPricesReportSchema.safeParse(res.report);
        return parsed.success ? parsed.data : res.report;
    },

    async getLocationFuelPriceHistory(
        projectId: string,
        options: { accountId?: string; from?: string; to?: string; limit?: number } = {}
    ): Promise<SiteFuelPriceHistoryRecord[]> {
        const params = new URLSearchParams();
        if (options.from) params.set('from', options.from);
        if (options.to) params.set('to', options.to);
        if (options.limit) params.set('limit', String(options.limit));
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await requestJson<{ records?: SiteFuelPriceHistoryRecord[] }>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/location/fuel-prices/history${qs}`,
            { method: 'GET', accountId: options.accountId }
        );
        return parseArrayItemsWithSchema(res?.records, SiteFuelPriceHistoryRecordSchema);
    },

    async downloadLocationFuelPricesCsv(
        projectId: string,
        options: { accountId?: string; radiusKm?: number } = {}
    ): Promise<{ blob: Blob; filename: string }> {
        const params = new URLSearchParams();
        if (options.radiusKm) params.set('radiusKm', String(options.radiusKm));
        const qs = params.toString() ? `?${params.toString()}` : '';
        const headers = await getAuthHeaders(options.accountId, false);
        const res = await fetch(
            getApiUrl(
                `/api/b2b/projects/${encodeURIComponent(projectId)}/location/fuel-prices/export.csv${qs}`
            ),
            { method: 'GET', headers }
        );
        if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            if (errJson?.error) {
                const err = new Error(String(errJson.error)) as B2BServiceCodedError;
                err.code = errJson?.code || `HTTP_${res.status}`;
                err.status = res.status;
                throw err;
            }
            throw createCodedError('b2b_errors.http_error', errJson?.code || `HTTP_${res.status}`, {
                status: res.status,
            });
        }
        const blob = await res.blob();
        const disposition = res.headers.get('content-disposition') || '';
        const match = disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';\n]+)["']?/i);
        const filename = match?.[1]
            ? decodeURIComponent(match[1])
            : `minreport_combustibles_${projectId}.csv`;
        return { blob, filename };
    },

    async computeGeoRoute(payload: GeoRouteRequest): Promise<GeoRouteResponse> {
        const validated = parseOutboundPayload(GeoRouteRequestSchema, payload);
        const res = await requestJson<GeoRouteResponse>('/api/geo/route', {
            method: 'POST',
            body: validated,
        });
        const parsed = GeoRouteResponseSchema.safeParse(res);
        if (!parsed.success) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE', undefined, {
                details: parsed.error.issues,
            });
        }
        return parsed.data;
    },

    async fetchGeoElevationProfile(
        payload: GeoElevationProfileRequest
    ): Promise<GeoElevationProfileResponse> {
        const validated = parseOutboundPayload(GeoElevationProfileRequestSchema, payload);
        const res = await requestJson<GeoElevationProfileResponse>('/api/geo/elevation-profile', {
            method: 'POST',
            body: validated,
        });
        const parsed = GeoElevationProfileResponseSchema.safeParse(res);
        if (!parsed.success) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE', undefined, {
                details: parsed.error.issues,
            });
        }
        return parsed.data;
    },

    async listProjectGisFeatures(projectId: string, accountId?: string): Promise<SiteGisFeature[]> {
        const res = await requestJson<{ ok?: boolean; features?: SiteGisFeature[] }>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/location/gis-features`,
            {
                method: 'GET',
                accountId,
            }
        );
        return parseArrayItemsWithSchema(res?.features, SiteGisFeatureSchema);
    },

    async createProjectGisFeature(
        projectId: string,
        payload: CreateSiteGisFeaturePayload,
        stepUpPayloadHash?: string,
        accountId?: string
    ): Promise<SiteGisFeature> {
        const validated = parseOutboundPayload(CreateSiteGisFeaturePayloadSchema, payload);
        const res = await requestJson<{ ok?: boolean; feature?: SiteGisFeature }>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/location/gis-features`,
            {
                method: 'POST',
                accountId,
                body: validated,
                stepUpPayloadHash,
            }
        );
        if (!res?.feature) {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsed = SiteGisFeatureSchema.safeParse(res.feature);
        return parsed.success ? parsed.data : res.feature;
    },

    async deleteProjectGisFeature(
        projectId: string,
        featureId: string,
        payload: DeleteSiteGisFeaturePayload,
        stepUpPayloadHash?: string,
        accountId?: string
    ): Promise<{ success: boolean }> {
        const validated = parseOutboundPayload(DeleteSiteGisFeaturePayloadSchema, payload);
        const res = await requestJson<{ ok?: boolean; success?: boolean }>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/location/gis-features/${encodeURIComponent(featureId)}`,
            {
                method: 'DELETE',
                accountId,
                body: validated,
                stepUpPayloadHash,
            }
        );
        return { success: Boolean(res?.success ?? res?.ok ?? true) };
    },
};

export default b2bProjectsService;
