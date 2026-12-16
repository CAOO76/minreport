import { ZodError } from 'zod';
import i18n from '../i18n';
import { auth } from '../config/firebase';
import { getApiUrl } from '../utils/network';
import { mediaDigestorClient } from '../core/media/MediaDigestorClient';
import type { DigestedMediaDescriptor, MediaAccessTier } from '../contracts/media.contracts';
import {
    AssignProjectManagerSchema,
    type ClarificationDocument,
    type ClarificationResolutionStatus,
    CommitHitlDocumentPayloadSchema,
    ComplianceAlertSchema,
    CorporateKycLevel1Schema,
    CreateMiningProjectPayloadSchema,
    DynamicContractDigestSchema,
    EnamiReadinessReportSchema,
    ExtractDocumentPreviewPayloadSchema,
    ExtractedProjectMediaSchema,
    ExtractProjectDocumentPayloadSchema,
    InstrumentDigestSchema,
    KmzGeometrySummarySchema,
    MiningProjectProfileSchema,
    MiningTenureSchema,
    OnboardingAuditPayloadSchema,
    OperationalTopologySchema,
    OwnershipMatchResultSchema,
    ProjectOnboardingCommitPayloadSchema,
    SiteDailyAuditRecordSchema,
    SiteEnvironmentalOperationsSnapshotSchema,
    SiteFuelPriceHistoryRecordSchema,
    SiteFuelPricesReportSchema,
    SiteGeoIntelligenceSchema,
    SiteSeismicEventSchema,
    StepUpOtpSendSchema,
    StepUpOtpVerifySchema,
    UpdateB2BAccountProfilePayloadSchema,
    UpdateCorporateKycPayloadSchema,
    UpdateMiningProjectPayloadSchema,
    UpgradeTopologySchema,
    UpsertMiningTenurePayloadSchema,
    type AssignProjectManagerPayload,
    type CdvFreshnessStatus,
    type CommitHitlDocumentPayload,
    type ComplianceAlert,
    type CorporateKycLevel1,
    type CreateMiningProjectPayload,
    type DynamicContractDigest,
    type EnamiReadinessReport,
    type ExtractDocumentPreviewPayload,
    type ExtractedProjectMedia,
    type ExtractProjectDocumentPayload,
    type InstrumentDigest,
    type KmzGeometrySummary,
    type MiningDocumentCategory,
    type MiningProjectProfile,
    type MiningTenure,
    type OnboardingAuditPayload,
    type OperationalEligibility,
    type OperationalTopology,
    type OwnershipMatchResult,
    type ProjectAlertsSummary,
    type ProjectOnboardingCommitPayload,
    type RemediationTab,
    type SiteDailyAuditRecord,
    type SiteEnvironmentalOperationsSnapshot,
    type SiteFuelPriceHistoryRecord,
    type SiteFuelPricesReport,
    type SiteGeoIntelligence,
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

export type { ClarificationDocument, ClarificationResolutionStatus, OnboardingAuditPayload };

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

export interface MiningProjectDetailResponse {
    project: MiningProjectProfile;
    tenures: MiningTenure[];
    digests: DynamicContractDigest[];
    legalDocuments?: Array<{
        docId?: string;
        documentCategory: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL';
        casSha256: string;
        originalFilename?: string;
        originalBytes: number;
        optimizedBytes: number;
        savingsPct: number;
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
    alerts?: ComplianceAlert[];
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
        utmZone?: number;
        eastingM?: number;
        northingM?: number;
        lat?: number;
        lng?: number;
        address?: string;
        commune?: string;
        region?: string;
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

export interface DocumentExtractionPreviewResponse {
    success?: boolean;
    extraction: DocumentExtractionResponse;
    ownershipMatch: OwnershipMatchResult | null;
    extractedMedia: ExtractedProjectMedia[];
    preliminaryAlerts: PreliminaryComplianceAlert[];
    preliminaryAlertsSummary?: ProjectAlertsSummary | null;
    clarificationProposal?: ClarificationExtractionProposal | null;
}

export interface OnboardingAuditAlertItem {
    alertId: string;
    tenantId?: string;
    projectId?: string;
    category: string;
    ruleCode: string;
    alertCode?: string;
    severity: 'NOMINAL' | 'ATTENTION' | 'CRITICAL';
    blocking?: boolean;
    remediationTab?: RemediationTab;
    title: string;
    summary?: string;
    dueDate?: string | null;
    daysRemaining?: number | null;
    status?: string;
    sourceRef?: string;
    sourceEntityId?: string;
    suggestedClarificationDoc?: string;
    metadata?: Record<string, unknown>;
}

export interface OnboardingAuditResponse {
    success: boolean;
    alerts: OnboardingAuditAlertItem[];
    globalGaps: OnboardingAuditAlertItem[];
    crossDocumentConflicts: OnboardingAuditAlertItem[];
    resolvedByClarification: string[];
    alertsSummary?: ProjectAlertsSummary | null;
    operationalEligibility?: OperationalEligibility;
}

export interface ProjectOnboardingCommitResponse {
    success: boolean;
    project: MiningProjectProfile;
    tenure?: MiningTenure | null;
    alertsSummary?: ProjectAlertsSummary | null;
    geoIntelligence?: SiteGeoIntelligence | null;
    stepUpChallengeId?: string;
}

export interface Google3DTilesStatusResponse {
    configured: boolean;
    provider: 'GOOGLE_PHOTOREALISTIC_3D_TILES';
    fallbackMode: 'SOVEREIGN_TERRAIN_3D';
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

async function requestJson<T>(
    path: string,
    options: {
        method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
        accountId?: string;
        body?: unknown;
    } = {}
): Promise<T> {
    const headers = await getAuthHeaders(options.accountId, options.method !== 'GET');
    const stepUpHash = await buildStepUpPayloadHashHeader(options.body);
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
            const err = new Error(String(data.error || data.message)) as B2BServiceCodedError;
            err.code = data?.code || `HTTP_${res.status}`;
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

    async createProject(
        payload: CreateMiningProjectPayload,
        accountId?: string
    ): Promise<{ success: boolean; project: MiningProjectProfile }> {
        const validated = validateStepUpOutboundPayload(CreateMiningProjectPayloadSchema, payload);
        const res = await requestJson<{ success: boolean; project: MiningProjectProfile }>(
            '/api/b2b/projects',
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
            alerts: parseArrayItemsWithSchema(rawAlerts, ComplianceAlertSchema),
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

    async extractProjectDocument(
        projectId: string,
        payload: ExtractProjectDocumentPayload,
        accountId?: string
    ): Promise<DocumentExtractionResponse> {
        const validated = parseOutboundPayload(ExtractProjectDocumentPayloadSchema, payload);
        const res = await requestJson<{ extraction?: DocumentExtractionResponse } & DocumentExtractionResponse>(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/documents/extract`,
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

    async extractDocumentPreview(
        payload: ExtractDocumentPreviewPayload,
        accountId?: string
    ): Promise<DocumentExtractionPreviewResponse> {
        const validated = parseOutboundPayload(ExtractDocumentPreviewPayloadSchema, payload);
        const res = await requestJson<DocumentExtractionPreviewResponse>(
            '/api/b2b/projects/documents/extract-preview',
            {
                method: 'POST',
                accountId,
                body: validated,
            }
        );
        if (!res?.extraction || typeof res.extraction !== 'object') {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        const parsedOwnership = res.ownershipMatch
            ? OwnershipMatchResultSchema.safeParse(res.ownershipMatch)
            : null;
        const parsedMedia = parseArrayItemsWithSchema(
            res.extractedMedia ?? res.extraction.extractedMedia ?? [],
            ExtractedProjectMediaSchema
        );
        const parsedDigest = res.extraction.instrumentDigest
            ? InstrumentDigestSchema.safeParse(res.extraction.instrumentDigest)
            : null;
        return {
            ...res,
            extraction: {
                ...res.extraction,
                extractedMedia: parsedMedia,
                ...(parsedDigest?.success ? { instrumentDigest: parsedDigest.data } : {}),
            },
            ownershipMatch: parsedOwnership?.success
                ? parsedOwnership.data
                : (res.ownershipMatch ?? null),
            extractedMedia: parsedMedia,
            preliminaryAlerts: Array.isArray(res.preliminaryAlerts) ? res.preliminaryAlerts : [],
            preliminaryAlertsSummary: res.preliminaryAlertsSummary ?? null,
            clarificationProposal: res.clarificationProposal ?? null,
        };
    },

    async auditProjectOnboarding(
        payload: OnboardingAuditPayload,
        accountId?: string
    ): Promise<OnboardingAuditResponse> {
        const validated = parseOutboundPayload(OnboardingAuditPayloadSchema, payload);
        const res = await requestJson<Partial<OnboardingAuditResponse>>(
            '/api/b2b/projects/onboarding-audit',
            {
                method: 'POST',
                accountId,
                body: validated,
            }
        );
        if (!res || typeof res !== 'object') {
            throw createCodedError('b2b_errors.invalid_response', 'INVALID_RESPONSE');
        }
        return {
            success: Boolean(res.success ?? true),
            alerts: Array.isArray(res.alerts) ? res.alerts : [],
            globalGaps: Array.isArray(res.globalGaps) ? res.globalGaps : [],
            crossDocumentConflicts: Array.isArray(res.crossDocumentConflicts)
                ? res.crossDocumentConflicts
                : [],
            resolvedByClarification: Array.isArray(res.resolvedByClarification)
                ? res.resolvedByClarification
                : [],
            alertsSummary: res.alertsSummary ?? null,
            operationalEligibility:
                res.operationalEligibility ?? res.alertsSummary?.operationalEligibility,
        };
    },

    async commitProjectOnboarding(
        payload: ProjectOnboardingCommitPayload,
        accountId?: string
    ): Promise<ProjectOnboardingCommitResponse> {
        const validated = validateStepUpOutboundPayload(ProjectOnboardingCommitPayloadSchema, payload);
        const res = await requestJson<ProjectOnboardingCommitResponse>(
            '/api/b2b/projects/onboarding-commit',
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
        const parsedTenure = res.tenure ? MiningTenureSchema.safeParse(res.tenure) : null;
        const parsedIntel = res.geoIntelligence
            ? SiteGeoIntelligenceSchema.safeParse(res.geoIntelligence)
            : null;
        return {
            ...res,
            project: parsedProject.success ? parsedProject.data : res.project,
            tenure: parsedTenure ? (parsedTenure.success ? parsedTenure.data : res.tenure) : null,
            geoIntelligence: parsedIntel
                ? parsedIntel.success
                    ? parsedIntel.data
                    : res.geoIntelligence
                : null,
        };
    },

    async commitDocumentHitl(
        projectId: string,
        payload: CommitHitlDocumentPayload,
        accountId?: string
    ): Promise<{
        success: boolean;
        documentId?: string;
        digestId?: string | null;
        registeredAlertIds?: string[];
        alertsSummary?: ProjectAlertsSummary | null;
        project?: MiningProjectProfile;
        tenure?: MiningTenure | null;
        stepUpChallengeId?: string;
    }> {
        const validated = validateStepUpOutboundPayload(CommitHitlDocumentPayloadSchema, payload);
        return requestJson(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/documents/commit-hitl`,
            {
                method: 'POST',
                accountId,
                body: validated,
            }
        );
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

    exportProjectKmzUrl(projectId: string): string {
        return getApiUrl(`/api/b2b/projects/${encodeURIComponent(projectId)}/location/kmz/export`);
    },

    async downloadProjectKmz(
        projectId: string,
        options: { accountId?: string } = {}
    ): Promise<{ blob: Blob; filename: string }> {
        const headers = await getAuthHeaders(options.accountId, false);
        const res = await fetch(this.exportProjectKmzUrl(projectId), {
            method: 'GET',
            headers,
        });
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

    async get3DTilesStatus(accountId?: string): Promise<Google3DTilesStatusResponse> {
        const res = await requestJson<Google3DTilesStatusResponse>('/api/geo/3dtiles/status', {
            method: 'GET',
            accountId,
        });
        return {
            configured: Boolean(res?.configured),
            provider: 'GOOGLE_PHOTOREALISTIC_3D_TILES',
            fallbackMode: 'SOVEREIGN_TERRAIN_3D',
        };
    },

    async assignProjectManager(
        projectId: string,
        payload: AssignProjectManagerPayload,
        accountId?: string
    ): Promise<{
        success: boolean;
        project?: MiningProjectProfile;
        effectiveManagerUid?: string | null;
    }> {
        const validated = validateStepUpOutboundPayload(AssignProjectManagerSchema, payload);
        const res = await requestJson<{
            success: boolean;
            project?: MiningProjectProfile;
            effectiveManagerUid?: string | null;
        }>(`/api/b2b/projects/${encodeURIComponent(projectId)}/assign-manager`, {
            method: 'POST',
            accountId,
            body: validated,
        });
        if (res?.project) {
            const parsedProject = MiningProjectProfileSchema.safeParse(res.project);
            return {
                ...res,
                project: parsedProject.success ? parsedProject.data : res.project,
            };
        }
        return res;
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

    async getLocationHistory(
        projectId: string,
        options: { accountId?: string; from?: string; to?: string; limit?: number } = {}
    ): Promise<{ records: SiteDailyAuditRecord[]; seismicEvents: SiteSeismicEvent[] }> {
        const params = new URLSearchParams();
        if (options.from) params.set('from', options.from);
        if (options.to) params.set('to', options.to);
        if (options.limit) params.set('limit', String(options.limit));
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await requestJson<{
            records?: SiteDailyAuditRecord[];
            seismicEvents?: SiteSeismicEvent[];
        }>(`/api/b2b/projects/${encodeURIComponent(projectId)}/location/history${qs}`, {
            method: 'GET',
            accountId: options.accountId,
        });
        return {
            records: parseArrayItemsWithSchema(res?.records, SiteDailyAuditRecordSchema),
            seismicEvents: parseArrayItemsWithSchema(res?.seismicEvents, SiteSeismicEventSchema),
        };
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
            throw createCodedError('b2b_errors.http_error', `HTTP_${res.status}`, {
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
            throw createCodedError('b2b_errors.http_error', `HTTP_${res.status}`, {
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
};

export default b2bProjectsService;
