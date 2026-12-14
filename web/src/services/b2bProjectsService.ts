import { ZodError } from 'zod';
import i18n from '../i18n';
import { auth } from '../config/firebase';
import { getApiUrl } from '../utils/network';
import { mediaDigestorClient } from '../core/media/MediaDigestorClient';
import type { DigestedMediaDescriptor, MediaAccessTier } from '../contracts/media.contracts';
import {
    AssignProjectManagerSchema,
    CommitHitlDocumentPayloadSchema,
    ComplianceAlertSchema,
    CorporateKycLevel1Schema,
    CreateMiningProjectPayloadSchema,
    DynamicContractDigestSchema,
    EnamiReadinessReportSchema,
    ExtractProjectDocumentPayloadSchema,
    MiningProjectProfileSchema,
    MiningTenureSchema,
    OperationalTopologySchema,
    StepUpOtpSendSchema,
    StepUpOtpVerifySchema,
    UpdateB2BAccountProfilePayloadSchema,
    UpdateCorporateKycPayloadSchema,
    UpdateMiningProjectPayloadSchema,
    UpgradeTopologySchema,
    UpsertMiningTenurePayloadSchema,
    type AssignProjectManagerPayload,
    type CommitHitlDocumentPayload,
    type ComplianceAlert,
    type CorporateKycLevel1,
    type CreateMiningProjectPayload,
    type DynamicContractDigest,
    type EnamiReadinessReport,
    type ExtractProjectDocumentPayload,
    type MiningDocumentCategory,
    type MiningProjectProfile,
    type MiningTenure,
    type OperationalTopology,
    type StepUpActionType,
    type StepUpOtpSendPayload,
    type StepUpOtpVerifyPayload,
    type UpdateB2BAccountProfilePayload,
    type UpdateCorporateKycPayload,
    type UpdateMiningProjectPayload,
    type UpgradeTopologyPayload,
    type UpsertMiningTenurePayload,
} from '../contracts/mining-projects.contracts';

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
        documentCategory: MiningDocumentCategory;
        casSha256: string;
        originalFilename?: string;
        originalBytes: number;
        optimizedBytes: number;
        savingsPct: number;
        accessTier?: MediaAccessTier;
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

export interface DocumentExtractionResponse {
    documentCategory: MiningDocumentCategory;
    mode: 'LEGAL_REGULATORY_KYC' | 'DYNAMIC_OFFTAKE_DIGEST' | string;
    classificationConfidence?: number;
    summaryTitle?: string;
    digest?: DynamicContractDigest;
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
        [key: string]: unknown;
    };
    extractedDeadlines?: DynamicContractDigest['extractedDeadlines'];
    crossCheckFlags?: DynamicContractDigest['crossCheckFlags'];
    deterministicValidations?: {
        tenureFlags?: Array<{ code: string; severity: 'ATTENTION' | 'CRITICAL'; blocking: boolean; message: string }>;
        crossCheckFlags?: DynamicContractDigest['crossCheckFlags'];
        effectiveLegalExpiryDate?: string | null;
    };
    casMetadata?: {
        casSha256: string;
        originalBytes: number;
        optimizedBytes: number;
        savingsPct: number;
    };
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

async function buildStepUpPayloadHashHeader(body: unknown): Promise<string | undefined> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
    const rec = body as Record<string, unknown>;
    if (typeof rec.stepUpProof !== 'string' || !rec.stepUpProof.trim()) return undefined;
    const clone: Record<string, unknown> = { ...rec };
    delete clone.stepUpProof;
    delete clone.confirmationKeyword;
    delete clone.confirmKeyword;
    return computeCanonicalPayloadHash(clone);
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
        const payloadHash = await computeCanonicalPayloadHash(payloadObject);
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
        const validated = parseOutboundPayload(UpdateB2BAccountProfilePayloadSchema, payload);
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
        const validated = parseOutboundPayload(UpdateCorporateKycPayloadSchema, payload);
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
        const validated = parseOutboundPayload(UpgradeTopologySchema, payload);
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
        const validated = parseOutboundPayload(CreateMiningProjectPayloadSchema, payload);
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
        const validated = parseOutboundPayload(UpdateMiningProjectPayloadSchema, payload);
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
        const validated = parseOutboundPayload(UpsertMiningTenurePayloadSchema, payload);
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

    async commitDocumentHitl(
        projectId: string,
        payload: CommitHitlDocumentPayload,
        accountId?: string
    ): Promise<{
        success: boolean;
        digestId?: string;
        docId?: string;
        alertsCreated?: number;
    }> {
        const validated = parseOutboundPayload(CommitHitlDocumentPayloadSchema, payload);
        return requestJson(
            `/api/b2b/projects/${encodeURIComponent(projectId)}/documents/commit-hitl`,
            {
                method: 'POST',
                accountId,
                body: validated,
            }
        );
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
        const validated = parseOutboundPayload(AssignProjectManagerSchema, payload);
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
};

export default b2bProjectsService;
