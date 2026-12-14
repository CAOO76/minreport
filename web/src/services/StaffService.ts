import { z } from 'zod';
import i18n from '../i18n';
import { auth } from '../config/firebase';
import { getApiUrl } from '../utils/network';
import { computeCanonicalPayloadHash } from './b2bProjectsService';
import {
    RemoveB2BMemberPayloadSchema,
    SelfSupplyChannelPayloadSchema,
    UpdateB2BMemberPayloadSchema,
    UpsertB2BMemberPayloadSchema,
    type B2BScope,
    type B2BSeatRole,
} from '../contracts';
import type {
    MemberNotificationPreferences,
    SupplyMemberProfile,
} from '../contracts/supply.contracts';

export type WhatsAppOptInStatus = 'ACTIVE' | 'PENDING_DOUBLE_OPT_IN' | 'REVOKED' | 'UNSET';

export interface B2BMemberRecord {
    uid: string;
    userId: string;
    email: string;
    fullName: string;
    taxId?: string;
    countryCode?: string;
    role: B2BSeatRole;
    b2bScope?: B2BScope;
    assignedProjectIds?: string[];
    jobTitle?: string;
    allowedModules: {
        opermaq: boolean;
        stockpile: boolean;
        supply?: boolean;
    };
    canViewBilling: boolean;
    phoneE164?: string | null;
    whatsappOptInAt?: number | string | null;
    whatsappOptInStatus?: WhatsAppOptInStatus;
    supplyProfile?: SupplyMemberProfile | null;
    notificationPreferences?: MemberNotificationPreferences | null;
    status: string;
    invitedAt?: number | string | null;
    updatedAt?: number | string | null;
}

export type UpsertMemberInput = z.input<typeof UpsertB2BMemberPayloadSchema>;
export type UpdateMemberInput = Omit<z.input<typeof UpdateB2BMemberPayloadSchema>, 'accountId'> & {
    accountId?: string;
};
export type SelfSupplyChannelInput = z.input<typeof SelfSupplyChannelPayloadSchema> & {
    accountId: string;
};

export interface SelfSupplyChannelResponse {
    success: boolean;
    uid: string;
    accountId: string;
    phoneE164: string | null;
    whatsappOptInAt: string | number | null;
    whatsappOptInStatus: WhatsAppOptInStatus;
    supplyProfile: SupplyMemberProfile | null;
    notificationPreferences: MemberNotificationPreferences | null;
}

export interface UpsertMemberResponse {
    uid: string;
    isNewUser: boolean;
    status: string;
    message?: string;
}

export interface MutateMemberResponse {
    success: boolean;
    uid: string;
}

function createStaffError(
    i18nKey: string,
    code: string,
    params?: Record<string, unknown>,
    status?: number
): Error & { code?: string; i18nKey?: string; status?: number } {
    const msg = i18n.isInitialized
        ? i18n.t(i18nKey, { ...(params || {}), defaultValue: i18nKey })
        : i18nKey;
    const err = new Error(String(msg)) as Error & { code?: string; i18nKey?: string; status?: number };
    err.code = code;
    err.i18nKey = i18nKey;
    if (status !== undefined) err.status = status;
    return err;
}

async function computeBodyStepUpHeader(body: unknown): Promise<string | undefined> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
    const rec = body as Record<string, unknown>;
    if (typeof rec.stepUpProof !== 'string' || !rec.stepUpProof.trim()) return undefined;
    const clone: Record<string, unknown> = { ...rec };
    delete clone.stepUpProof;
    delete clone.confirmationKeyword;
    delete clone.confirmKeyword;
    return computeCanonicalPayloadHash(clone);
}

export class StaffService {
    private static async getAuthHeaders(
        accountId?: string,
        bodyForStepUpHash?: unknown
    ): Promise<Record<string, string>> {
        let idToken = '';
        if (auth.currentUser) {
            idToken = await auth.currentUser.getIdToken();
        } else if (typeof window !== 'undefined') {
            idToken = localStorage.getItem('dev_auth_token') || localStorage.getItem('dev_vault_token') || '';
        }

        if (!idToken) {
            throw createStaffError('b2b_errors.auth_required', 'AUTH_REQUIRED', undefined, 401);
        }

        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
        };

        if (accountId) {
            headers['X-Active-Account-Id'] = accountId;
        }

        const stepUpHash = await computeBodyStepUpHeader(bodyForStepUpHash);
        if (stepUpHash) {
            headers['X-StepUp-Payload-Hash'] = stepUpHash;
        }

        return headers;
    }

    static async listMembers(accountId: string): Promise<B2BMemberRecord[]> {
        if (!accountId) return [];
        const path = `/api/staff/members?accountId=${encodeURIComponent(accountId)}`;
        const headers = await this.getAuthHeaders(accountId);
        const response = await fetch(getApiUrl(path), {
            method: 'GET',
            headers,
        });

        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            if (body?.error) throw new Error(String(body.error));
            throw createStaffError('b2b_errors.http_error', `HTTP_${response.status}`, {
                status: response.status,
                path,
            }, response.status);
        }

        return Array.isArray(body?.members) ? (body.members as B2BMemberRecord[]) : [];
    }

    static async upsertMember(payload: UpsertMemberInput): Promise<UpsertMemberResponse> {
        const parsed = UpsertB2BMemberPayloadSchema.parse(payload);
        const path = '/api/staff/members';
        const headers = await this.getAuthHeaders(parsed.accountId, parsed);
        const response = await fetch(getApiUrl(path), {
            method: 'POST',
            headers,
            body: JSON.stringify(parsed),
        });

        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            if (body?.error) throw new Error(String(body.error));
            throw createStaffError('b2b_errors.http_error', `HTTP_${response.status}`, {
                status: response.status,
                path,
            }, response.status);
        }

        return body as UpsertMemberResponse;
    }

    static async updateMember(
        accountId: string,
        memberUid: string,
        payload: UpdateMemberInput
    ): Promise<MutateMemberResponse> {
        const parsed = UpdateB2BMemberPayloadSchema.parse({
            ...payload,
            accountId,
        });
        const path = `/api/staff/members/${encodeURIComponent(memberUid)}`;
        const headers = await this.getAuthHeaders(accountId, parsed);
        const response = await fetch(getApiUrl(path), {
            method: 'PATCH',
            headers,
            body: JSON.stringify(parsed),
        });

        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            if (body?.error) throw new Error(String(body.error));
            throw createStaffError('b2b_errors.http_error', `HTTP_${response.status}`, {
                status: response.status,
                path,
            }, response.status);
        }

        return body as MutateMemberResponse;
    }

    static async updateSelfSupplyChannel(
        payload: SelfSupplyChannelInput
    ): Promise<SelfSupplyChannelResponse> {
        const parsed = SelfSupplyChannelPayloadSchema.parse(payload);
        const path = '/api/staff/me/supply-channel';
        const headers = await this.getAuthHeaders(parsed.accountId, parsed);
        const response = await fetch(getApiUrl(path), {
            method: 'PATCH',
            headers,
            body: JSON.stringify(parsed),
        });

        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            if (body?.error) throw new Error(String(body.error));
            throw createStaffError('b2b_errors.http_error', `HTTP_${response.status}`, {
                status: response.status,
                path,
            }, response.status);
        }

        return body as SelfSupplyChannelResponse;
    }

    static async removeMember(
        accountId: string,
        memberUid: string,
        confirmationKeyword: 'ACTUALIZAR' = 'ACTUALIZAR',
        stepUpProof?: string
    ): Promise<MutateMemberResponse> {
        const parsed = RemoveB2BMemberPayloadSchema.parse({
            accountId,
            confirmationKeyword,
            ...(stepUpProof ? { stepUpProof } : {}),
        });
        const path = `/api/staff/members/${encodeURIComponent(memberUid)}`;
        const headers = await this.getAuthHeaders(accountId, parsed);
        const response = await fetch(getApiUrl(path), {
            method: 'DELETE',
            headers,
            body: JSON.stringify(parsed),
        });

        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            if (body?.error) throw new Error(String(body.error));
            throw createStaffError('b2b_errors.http_error', `HTTP_${response.status}`, {
                status: response.status,
                path,
            }, response.status);
        }

        return body as MutateMemberResponse;
    }
}
