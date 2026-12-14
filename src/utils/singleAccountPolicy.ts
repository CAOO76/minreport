import { db } from '../config/firebase';
import { AuditLedger } from '../core/audit-ledger';
import { maskEmailForLog } from '../services/EmailService';

const INACTIVE_BINDING_STATUSES = new Set(['DELETED', 'REJECTED', 'REVOKED']);

export interface MembershipBindingLike {
    accountId?: unknown;
    status?: unknown;
}

export interface EvaluateSingleAccountBindingInput {
    existingMemberships?: MembershipBindingLike[] | null;
    primaryAccountId?: unknown;
    existingOwnerAccountIds?: string[];
    targetAccountId: string;
}

export type SingleAccountBindingResult =
    | { ok: true }
    | {
          ok: false;
          status: 409;
          code: 'EMAIL_ALREADY_BOUND_TO_ACCOUNT';
          existingAccountId: string;
          error: string;
      };

/**
 * Evalúa de forma pura si una identidad ya pertenece a una cuenta distinta a `targetAccountId`.
 * Regla soberana MINREPORT: 1 email registrado admite únicamente 1 cuenta activa/pendiente.
 */
export function evaluateSingleAccountBinding(
    params: EvaluateSingleAccountBindingInput
): SingleAccountBindingResult {
    const targetId = String(params.targetAccountId || '').trim();
    const activeBoundAccountIds = new Set<string>();

    if (Array.isArray(params.existingMemberships)) {
        for (const membership of params.existingMemberships) {
            const accId = String(membership?.accountId || '').trim();
            if (!accId || accId === targetId) continue;
            const statusUpper = String(membership?.status || 'ACTIVE').trim().toUpperCase();
            if (INACTIVE_BINDING_STATUSES.has(statusUpper)) continue;
            activeBoundAccountIds.add(accId);
        }
    }

    if (Array.isArray(params.existingOwnerAccountIds)) {
        for (const ownerAccId of params.existingOwnerAccountIds) {
            const accId = String(ownerAccId || '').trim();
            if (!accId || accId === targetId) continue;
            activeBoundAccountIds.add(accId);
        }
    }

    const primaryAccId = String(params.primaryAccountId || '').trim();
    if (
        primaryAccId &&
        primaryAccId !== targetId &&
        (!Array.isArray(params.existingMemberships) || params.existingMemberships.length === 0)
    ) {
        activeBoundAccountIds.add(primaryAccId);
    }

    const firstBound = activeBoundAccountIds.values().next().value;
    if (firstBound) {
        return {
            ok: false,
            status: 409,
            code: 'EMAIL_ALREADY_BOUND_TO_ACCOUNT',
            existingAccountId: firstBound,
            error:
                'El correo ya se encuentra vinculado a otra cuenta MINREPORT. Cada correo registrado admite únicamente una cuenta.',
        };
    }

    return { ok: true };
}

/**
 * Verifica contra Firestore que `uid` no esté vinculado a otra cuenta MINREPORT activa o pendiente
 * antes de asociarlo a `targetAccountId`.
 */
export async function assertEmailNotBoundToOtherAccount(params: {
    uid: string;
    emailLower: string;
    targetAccountId: string;
    actorUid?: string;
    source?: string;
}): Promise<SingleAccountBindingResult> {
    const uid = String(params.uid || '').trim();
    const targetAccountId = String(params.targetAccountId || '').trim();
    const emailLower = String(params.emailLower || '').trim().toLowerCase();

    if (!uid || !targetAccountId) {
        return { ok: true };
    }

    const [userSnap, ownerAccountsSnap] = await Promise.all([
        db.collection('users').doc(uid).get(),
        db.collection('accounts').where('ownerId', '==', uid).limit(5).get(),
    ]);

    const userData = userSnap.exists ? userSnap.data() || {} : {};
    const existingMemberships = Array.isArray(userData.memberships)
        ? (userData.memberships as MembershipBindingLike[])
        : [];

    const existingOwnerAccountIds: string[] = [];
    for (const accDoc of ownerAccountsSnap.docs) {
        const accData = accDoc.data() || {};
        const accStatus = String(accData.status || 'ACTIVE').trim().toUpperCase();
        if (!INACTIVE_BINDING_STATUSES.has(accStatus)) {
            existingOwnerAccountIds.push(accDoc.id);
        }
    }

    const evaluation = evaluateSingleAccountBinding({
        existingMemberships,
        primaryAccountId: userData.primaryAccountId,
        existingOwnerAccountIds,
        targetAccountId,
    });

    if (!evaluation.ok) {
        await AuditLedger.record({
            tenantId: targetAccountId,
            actorUid: params.actorUid || uid,
            actorEmail: maskEmailForLog(emailLower),
            action: 'SINGLE_ACCOUNT_POLICY_BLOCKED',
            module: 'auth',
            targetEntity: uid,
            details: {
                code: evaluation.code,
                existingAccountId: evaluation.existingAccountId,
                targetAccountId,
                source: params.source || 'unknown',
            },
        }).catch((err) => {
            console.warn('[SINGLE_ACCOUNT_POLICY] No se pudo registrar auditoría:', err);
        });
    }

    return evaluation;
}
