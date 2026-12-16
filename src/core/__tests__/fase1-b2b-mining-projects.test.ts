import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Duplex } from 'node:stream';
import express from 'express';
import { z } from 'zod';
import { auth, db, storage } from '../../config/firebase';
import { AuditLedger } from '../audit-ledger';
import { EmailService } from '../../services/EmailService';
import b2bProjectsRouter from '../../api/b2b-projects.controller';
import mediaRouter, { evaluatePrivateMediaAccess } from '../../api/media.routes';
import staffRouter, {
    validateTopologyScopeCoherence,
    filterMembersForOperationsManager,
} from '../../api/staff.controller';
import { CasStorageService } from '../media/CasStorageService';
import {
    evaluateCorporateEmailPolicy,
    isPersonalOrFreeEmailDomain,
    buildInternalFieldWorkerEmail,
    isInternalFieldWorkerEmail,
    computeRutAuditHash,
    INTERNAL_FIELD_EMAIL_DOMAIN,
} from '../../utils/corporateEmailPolicy';
import {
    StepUpOtpService,
    STEPUP_OTP_COLLECTION,
    STEPUP_OTP_TTL_MS,
    STEPUP_PROOF_TTL_MS,
    STEPUP_OTP_MAX_ATTEMPTS,
    computeStepUpPayloadHash,
    generateStepUpOtpCode,
    hashStepUpOtp,
    verifyStepUpOtpConstantTime,
    evaluateStepUpChallengeAttempt,
    evaluateStepUpProofValidation,
    type StoredStepUpChallengeRecord,
} from '../security/StepUpOtpService';
import {
    OperationalTopologySchema,
    B2BScopeSchema,
    FieldSpecializationSchema,
    CorporateKycLevel1Schema,
    MiningProjectProfileSchema,
    MiningTenureSchema,
    DynamicContractDigestSchema,
    ComplianceAlertSchema,
    AssignProjectManagerSchema,
    UpgradeTopologySchema,
    computeEffectiveLegalExpiryDate,
    evaluateMiningTenureFlags,
} from '../../contracts/mining-projects.contracts';
import {
    MediaDigestionProfileSchema,
    MediaAccessTierSchema,
    DigestUploadQuerySchema,
} from '../../contracts/media.contracts';
import { UpsertB2BMemberPayloadSchema } from '../../contracts/session.contracts';
import { ConfidentialityAirlockService, createEphemeralLegalTokenizer } from '../privacy/ConfidentialityAirlockService';
import { evaluateProjectComplianceAlerts } from '../mining/MiningComplianceAlertsEngine';
import { ResilientAIClient } from '../resilient-ai-client';
import { evaluateOfftakeCrossCheckFlags } from '../mining/MiningLegalDocumentExtractorService';
import { TenantMetricsService } from '../../services/tenant-metrics.service';

// ---------------------------------------------------------------------------
// Tipos locales para invocar `evaluateMiningComplianceAlerts` desde
// `services/functions/lib/index.js` sin violar `tsconfig.json` (`rootDir: src`).
// ---------------------------------------------------------------------------
interface MinimalFirestoreDocSnapshot {
    id: string;
    ref: {
        set: (data: Record<string, unknown>, options?: { merge?: boolean }) => Promise<unknown>;
        delete: () => Promise<unknown>;
        collection?: (subName: string) => MinimalFirestoreCollectionLike;
    };
    data: () => Record<string, unknown> | undefined;
}

interface MinimalFirestoreQueryLike {
    where: (field: string, op: '==', value: unknown) => MinimalFirestoreQueryLike;
    limit: (n: number) => MinimalFirestoreQueryLike;
    get: () => Promise<{ docs: MinimalFirestoreDocSnapshot[] }>;
}

interface MinimalFirestoreCollectionLike extends MinimalFirestoreQueryLike {
    doc: (docId: string) => {
        set: (data: Record<string, unknown>, options?: { merge?: boolean }) => Promise<unknown>;
    };
}

interface MinimalFirestoreLike {
    collection: (name: string) => MinimalFirestoreCollectionLike;
}

interface GeneratedMiningComplianceAlert {
    alertId: string;
    projectId: string;
    tenantId: string;
    category: string;
    ruleCode: string;
    severity: 'NOMINAL' | 'ATTENTION' | 'CRITICAL';
    title: string;
    dueDate: string | null;
    daysRemaining: number | null;
    status: 'OPEN';
    summary: string;
}

interface MiningComplianceAlertSummary {
    scannedProjects: number;
    alertsGenerated: number;
    titleExpiredTransitions: number;
    actingManagersExpired: number;
    alerts: GeneratedMiningComplianceAlert[];
}

type EvaluateMiningComplianceAlertsFn = (
    firestoreDb: MinimalFirestoreLike,
    options?: { nowMs?: number; limit?: number }
) => Promise<MiningComplianceAlertSummary>;

// ---------------------------------------------------------------------------
// 1. Política Anti-Emails Particulares (`corporateEmailPolicy.ts`)
// ---------------------------------------------------------------------------
function testCorporateEmailPolicy(): void {
    const blockedSamples = [
        'operador@gmail.com',
        'gerente@googlemail.com',
        'admin@hotmail.com',
        'admin@hotmail.cl',
        'jefe@outlook.com',
        'jefe@outlook.cl',
        'contacto@live.com',
        'minero@yahoo.com',
        'minero@yahoo.es',
        'titular@icloud.com',
        'titular@me.com',
        'privado@proton.me',
        'privado@protonmail.com',
        'cuenta@gmx.es',
        'cuenta@aol.com',
        'cuenta@zoho.com',
    ];

    for (const email of blockedSamples) {
        assert.equal(
            isPersonalOrFreeEmailDomain(email),
            true,
            `Dominio particular debe detectarse como bloqueado: ${email}`
        );
        const res = evaluateCorporateEmailPolicy(email);
        assert.equal(res.allowed, false, `Debe bloquear email particular sin excepción: ${email}`);
        assert.equal(res.code, 'PERSONAL_DOMAIN_BLOCKED');
        assert.equal(res.isPersonalDomain, true);
        assert.equal(res.exceptionApplied, false);
    }

    // Correos corporativos permitidos
    const corporateSamples = [
        'gerencia@minera-atacama.cl',
        'operaciones@cobre-andes.com',
        'legal@sociedad-minera.cl',
    ];
    for (const email of corporateSamples) {
        assert.equal(isPersonalOrFreeEmailDomain(email), false);
        const res = evaluateCorporateEmailPolicy(email);
        assert.equal(res.allowed, true, `Correo corporativo debe permitirse: ${email}`);
        assert.equal(res.code, 'CORPORATE_DOMAIN_ALLOWED');
        assert.equal(res.isPersonalDomain, false);
    }

    // Excepción auditada explícita de SUPER_ADMIN
    const allowedWithException = evaluateCorporateEmailPolicy('titular.pequena@gmail.com', {
        auditedException: {
            approvedBySuperAdminUid: 'super-admin-uid',
            approvedAt: '2026-06-01T12:00:00.000Z',
            reason: 'Pequeño minero artesanal en transición de dominio propio',
            allowedEmail: 'titular.pequena@gmail.com',
        },
    });
    assert.equal(allowedWithException.allowed, true);
    assert.equal(allowedWithException.code, 'SUPER_ADMIN_AUDITED_EXCEPTION');
    assert.equal(allowedWithException.exceptionApplied, true);

    // Excepción para otro email NO debe aplicarse
    const mismatchedException = evaluateCorporateEmailPolicy('otro@gmail.com', {
        auditedException: {
            approvedBySuperAdminUid: 'super-admin-uid',
            approvedAt: '2026-06-01T12:00:00.000Z',
            reason: 'Aprobado solo para titular.pequena@gmail.com',
            allowedEmail: 'titular.pequena@gmail.com',
        },
    });
    assert.equal(mismatchedException.allowed, false);
    assert.equal(mismatchedException.code, 'PERSONAL_DOMAIN_BLOCKED');

    // Alias interno no ruteable para personal de terreno sin correo corporativo
    const alias1 = buildInternalFieldWorkerEmail('12.345.678-5');
    const alias2 = buildInternalFieldWorkerEmail('12345678-5');
    assert.equal(alias1, alias2, 'Alias interno debe ser determinista independientemente de puntos');
    assert.match(alias1, /^rut_[a-f0-9]{16}@internal\.minreport\.local$/);
    assert.equal(alias1.endsWith(`@${INTERNAL_FIELD_EMAIL_DOMAIN}`), true);
    assert.equal(isInternalFieldWorkerEmail(alias1), true);
    assert.equal(isInternalFieldWorkerEmail('rut_short@internal.minreport.local'), false);

    // El alias interno NO se permite para acceso web corporativo por defecto
    const webBlockedInternal = evaluateCorporateEmailPolicy(alias1);
    assert.equal(webBlockedInternal.allowed, false);
    assert.equal(webBlockedInternal.code, 'INTERNAL_DOMAIN_NOT_ALLOWED');

    // Pero sí se permite explícitamente para personal de terreno (`allowInternalSynthetic: true`)
    const fieldAllowedInternal = evaluateCorporateEmailPolicy(alias1, {
        allowInternalSynthetic: true,
    });
    assert.equal(fieldAllowedInternal.allowed, true);
    assert.equal(fieldAllowedInternal.code, 'INTERNAL_FIELD_ALIAS_ALLOWED');
    assert.equal(fieldAllowedInternal.isInternalSynthetic, true);

    // Hash SHA-256 de RUT sin PII
    const rutHash = computeRutAuditHash('76.000.000-0');
    assert.ok(rutHash && /^[a-f0-9]{64}$/.test(rutHash));
    assert.equal(rutHash, computeRutAuditHash('760000000'));
}

// ---------------------------------------------------------------------------
// 2. StepUpOtpService (6 dígitos, SHA-256 constant-time, binding, TTL, intentos, anti-replay)
// ---------------------------------------------------------------------------
async function testStepUpOtpService(): Promise<void> {
    // Generación y hashing canónico determinista
    const code = generateStepUpOtpCode();
    assert.match(code, /^\d{6}$/, 'OTP Step-Up debe ser de exactamente 6 dígitos');

    const payloadHashA = computeStepUpPayloadHash({ b: 2, a: 1, nested: { y: 'y', x: 'x' } });
    const payloadHashB = computeStepUpPayloadHash({ a: 1, nested: { x: 'x', y: 'y' }, b: 2 });
    assert.match(payloadHashA, /^[a-f0-9]{64}$/);
    assert.equal(payloadHashA, payloadHashB, 'computeStepUpPayloadHash debe ser canónico independiente del orden de llaves');

    const binding = {
        challengeId: 'stepup_11223344556677889900aabb',
        uid: 'uid-admin-b2b-01',
        tenantId: 'acc-minera-cl-01',
        actionType: 'KYC_UPDATE' as const,
        payloadHash: payloadHashA,
    };

    const otpHash = hashStepUpOtp({ ...binding, otp: code });
    assert.match(otpHash, /^[a-f0-9]{64}$/);
    assert.equal(
        verifyStepUpOtpConstantTime({ ...binding, candidateOtp: code, expectedHashHex: otpHash }),
        true
    );

    // Binding estricto: cualquier variación en uid, tenantId, actionType, payloadHash o code debe fallar
    const wrongCode = code === '123456' ? '654321' : '123456';
    assert.equal(
        verifyStepUpOtpConstantTime({ ...binding, candidateOtp: wrongCode, expectedHashHex: otpHash }),
        false
    );
    assert.equal(
        verifyStepUpOtpConstantTime({ ...binding, uid: 'uid-otro', candidateOtp: code, expectedHashHex: otpHash }),
        false
    );
    assert.equal(
        verifyStepUpOtpConstantTime({ ...binding, tenantId: 'acc-otro', candidateOtp: code, expectedHashHex: otpHash }),
        false
    );
    assert.equal(
        verifyStepUpOtpConstantTime({ ...binding, actionType: 'PROJECT_CREATE', candidateOtp: code, expectedHashHex: otpHash }),
        false
    );
    assert.equal(
        verifyStepUpOtpConstantTime({
            ...binding,
            payloadHash: computeStepUpPayloadHash({ altered: true }),
            candidateOtp: code,
            expectedHashHex: otpHash,
        }),
        false
    );

    // Evaluación pura: expiración, contexto, intentos, consumo único
    const now = 1_780_000_000_000;
    const baseRecord: StoredStepUpChallengeRecord = {
        challengeId: binding.challengeId,
        uid: binding.uid,
        tenantId: binding.tenantId,
        email: 'admin@minera-cl.cl',
        actionType: binding.actionType,
        payloadHash: binding.payloadHash,
        otpHash,
        attempts: 0,
        consumedAt: null,
        createdAtMs: now,
        expiresAtMs: now + STEPUP_OTP_TTL_MS,
        proofHash: null,
        proofExpiresAtMs: null,
        proofConsumedAt: null,
        channel: 'WEB',
    };

    // Context mismatch
    const mismatchUid = evaluateStepUpChallengeAttempt(
        baseRecord,
        { uid: 'other-uid', tenantId: binding.tenantId, actionType: binding.actionType, payloadHash: binding.payloadHash },
        code,
        now + 1000
    );
    assert.equal(mismatchUid.ok, false);
    assert.equal(mismatchUid.errorCode, 'STEPUP_CONTEXT_MISMATCH');

    const mismatchPayload = evaluateStepUpChallengeAttempt(
        baseRecord,
        { uid: binding.uid, tenantId: binding.tenantId, actionType: binding.actionType, payloadHash: '0'.repeat(64) },
        code,
        now + 1000
    );
    assert.equal(mismatchPayload.ok, false);
    assert.equal(mismatchPayload.errorCode, 'STEPUP_CONTEXT_MISMATCH');

    // Expiración TTL 5 min
    const expired = evaluateStepUpChallengeAttempt(
        baseRecord,
        binding,
        code,
        now + STEPUP_OTP_TTL_MS + 1
    );
    assert.equal(expired.ok, false);
    assert.equal(expired.errorCode, 'STEPUP_EXPIRED');

    // Intentos 1..4 -> INVALID, intento 5 -> LOCKED
    const fail1 = evaluateStepUpChallengeAttempt(baseRecord, binding, wrongCode, now + 1000);
    assert.equal(fail1.ok, false);
    assert.equal(fail1.errorCode, 'STEPUP_INVALID_OTP');
    assert.equal(fail1.nextAttempts, 1);
    assert.equal(fail1.shouldLock, false);

    const fail5 = evaluateStepUpChallengeAttempt(
        { ...baseRecord, attempts: STEPUP_OTP_MAX_ATTEMPTS - 1 },
        binding,
        wrongCode,
        now + 2000
    );
    assert.equal(fail5.ok, false);
    assert.equal(fail5.errorCode, 'STEPUP_LOCKED');
    assert.equal(fail5.nextAttempts, STEPUP_OTP_MAX_ATTEMPTS);
    assert.equal(fail5.shouldLock, true);

    // Anti-replay OTP ya consumido
    const alreadyConsumed = evaluateStepUpChallengeAttempt(
        { ...baseRecord, consumedAt: now + 500 },
        binding,
        code,
        now + 1000
    );
    assert.equal(alreadyConsumed.ok, false);
    assert.equal(alreadyConsumed.errorCode, 'STEPUP_CONSUMED');

    // Prueba de ciclo completo end-to-end en RAM (sendChallenge -> verifyChallenge -> consumeStepUpProof -> replay bloqueado)
    const origCollection = db.collection.bind(db);
    const origRunTransaction = db.runTransaction.bind(db);
    const origSendEmail = EmailService.sendEmail.bind(EmailService);
    const origAuditRecord = AuditLedger.record.bind(AuditLedger);

    const challengeStore = new Map<string, Record<string, any>>();
    const auditEvents: Array<Record<string, any>> = [];
    let capturedOtp = '';

    (EmailService as any).sendEmail = async (params: { html?: string }) => {
        const match = String(params.html || '').match(/>\s*(\d{6})\s*</);
        capturedOtp = match ? match[1] : '';
        return { success: true, id: 'mock-resend-stepup' };
    };
    (AuditLedger as any).record = async (entry: Record<string, any>) => {
        auditEvents.push(entry);
        return 'mock-audit-id';
    };

    const makeDocRef = (docId: string) => ({
        __docId: docId,
        async set(data: Record<string, any>) {
            challengeStore.set(docId, { ...data });
        },
        async get() {
            const d = challengeStore.get(docId);
            return { exists: Boolean(d), id: docId, data: () => (d ? { ...d } : undefined) };
        },
        async update(patch: Record<string, any>) {
            const prev = challengeStore.get(docId) || {};
            challengeStore.set(docId, { ...prev, ...patch });
        },
    });

    (db as any).collection = (name: string) => {
        if (name === STEPUP_OTP_COLLECTION) {
            return { doc: (docId: string) => makeDocRef(docId) };
        }
        return origCollection(name);
    };
    (db as any).runTransaction = async (fn: (tx: any) => Promise<any>) => {
        const tx = {
            async get(ref: any) {
                return ref.get();
            },
            update(ref: any, patch: Record<string, any>) {
                const prev = challengeStore.get(ref.__docId) || {};
                challengeStore.set(ref.__docId, { ...prev, ...patch });
            },
        };
        return fn(tx);
    };

    try {
        const sendRes = await StepUpOtpService.sendChallenge({
            uid: binding.uid,
            email: 'admin@minera-cl.cl',
            tenantId: binding.tenantId,
            actionType: 'KYC_UPDATE',
            payloadHash: binding.payloadHash,
            channel: 'WEB',
        });
        assert.equal(sendRes.ok, true);
        assert.match(capturedOtp, /^\d{6}$/, 'sendChallenge debe emitir OTP de 6 dígitos vía EmailService');

        // Verificar con payloadHash distinto falla
        const wrongVerify = await StepUpOtpService.verifyChallenge({
            challengeId: sendRes.challengeId,
            uid: binding.uid,
            email: 'admin@minera-cl.cl',
            tenantId: binding.tenantId,
            code: capturedOtp,
            actionType: 'KYC_UPDATE',
            payloadHash: 'f'.repeat(64),
        });
        assert.equal(wrongVerify.ok, false);
        if (!wrongVerify.ok) {
            assert.equal(wrongVerify.errorCode, 'STEPUP_CONTEXT_MISMATCH');
        }

        // Verificación correcta emite stepUpProof
        const verifyRes = await StepUpOtpService.verifyChallenge({
            challengeId: sendRes.challengeId,
            uid: binding.uid,
            email: 'admin@minera-cl.cl',
            tenantId: binding.tenantId,
            code: capturedOtp,
            actionType: 'KYC_UPDATE',
            payloadHash: binding.payloadHash,
            channel: 'WEB',
        });
        assert.equal(verifyRes.ok, true);
        if (!verifyRes.ok) throw new Error('verifyRes debería ser ok');
        assert.ok(verifyRes.stepUpProof.startsWith(`${sendRes.challengeId}.`));

        // Reintento de verificar el mismo OTP -> STEPUP_CONSUMED
        const replayOtp = await StepUpOtpService.verifyChallenge({
            challengeId: sendRes.challengeId,
            uid: binding.uid,
            email: 'admin@minera-cl.cl',
            tenantId: binding.tenantId,
            code: capturedOtp,
            actionType: 'KYC_UPDATE',
            payloadHash: binding.payloadHash,
        });
        assert.equal(replayOtp.ok, false);
        if (!replayOtp.ok) {
            assert.equal(replayOtp.errorCode, 'STEPUP_CONSUMED');
        }

        // Consumo único de stepUpProof
        const consume1 = await StepUpOtpService.consumeStepUpProof({
            stepUpProof: verifyRes.stepUpProof,
            uid: binding.uid,
            email: 'admin@minera-cl.cl',
            tenantId: binding.tenantId,
            actionType: 'KYC_UPDATE',
            payloadHash: binding.payloadHash,
            channel: 'WEB',
        });
        assert.equal(consume1.ok, true);
        if (consume1.ok) {
            assert.equal(consume1.stepUpChallengeId, sendRes.challengeId);
        }

        // Anti-replay: segundo consumo del mismo stepUpProof -> STEPUP_PROOF_CONSUMED
        const consume2 = await StepUpOtpService.consumeStepUpProof({
            stepUpProof: verifyRes.stepUpProof,
            uid: binding.uid,
            email: 'admin@minera-cl.cl',
            tenantId: binding.tenantId,
            actionType: 'KYC_UPDATE',
            payloadHash: binding.payloadHash,
            channel: 'WEB',
        });
        assert.equal(consume2.ok, false);
        if (!consume2.ok) {
            assert.equal(consume2.errorCode, 'STEPUP_PROOF_CONSUMED');
        }

        // Verificar expiración de proof con evaluador puro
        const storedAfter = challengeStore.get(sendRes.challengeId) as StoredStepUpChallengeRecord;
        const expiredProofEval = evaluateStepUpProofValidation(
            { ...storedAfter, proofConsumedAt: null },
            {
                uid: binding.uid,
                tenantId: binding.tenantId,
                actionType: 'KYC_UPDATE',
                payloadHash: binding.payloadHash,
            },
            verifyRes.stepUpProof,
            Number(storedAfter.proofExpiresAtMs || 0) + STEPUP_PROOF_TTL_MS
        );
        assert.equal(expiredProofEval.ok, false);
        assert.equal(expiredProofEval.errorCode, 'STEPUP_PROOF_EXPIRED');

        // Verificar trazabilidad AuditLedger en las 3 fases (sent, verified, consumed)
        assert.deepEqual(
            auditEvents.map((e) => e.action),
            ['ADMIN_STEPUP_OTP_SENT', 'ADMIN_STEPUP_OTP_VERIFIED', 'ADMIN_STEPUP_PROOF_CONSUMED']
        );
        for (const ev of auditEvents) {
            assert.equal(ev.details?.stepUpChallengeId, sendRes.challengeId);
            assert.equal(ev.details?.channel, 'WEB');
        }
    } finally {
        (db as any).collection = origCollection;
        (db as any).runTransaction = origRunTransaction;
        (EmailService as any).sendEmail = origSendEmail;
        (AuditLedger as any).record = origAuditRecord;
    }
}

// ---------------------------------------------------------------------------
// 3. Contratos Zod (`mining-projects.contracts.ts`, `media.contracts.ts`, staff coherence)
// ---------------------------------------------------------------------------
function testMiningProjectsContractsAndDomainRules(): void {
    // OperationalTopologySchema
    assert.equal(OperationalTopologySchema.safeParse('SINGLE_SITE_INTEGRATED').success, true);
    assert.equal(OperationalTopologySchema.safeParse('MULTI_SITE_SEGREGATED').success, true);
    assert.equal(OperationalTopologySchema.safeParse('HYBRID_INVALID').success, false);

    // B2BScopeSchema y FieldSpecializationSchema
    for (const s of ['CONTRACTUAL_ADMIN', 'OPERATIONS_MANAGER', 'FIELD_WORKER', 'SITE_AUDITOR']) {
        assert.equal(B2BScopeSchema.safeParse(s).success, true);
    }
    for (const f of ['STOCKPILE_FOREMAN', 'EQUIPMENT_OPERATOR', 'MULTI_ROLE']) {
        assert.equal(FieldSpecializationSchema.safeParse(f).success, true);
    }

    // Media contracts: PDF_LEGAL_MINING + accessTier
    assert.equal(MediaDigestionProfileSchema.safeParse('PDF_LEGAL_MINING').success, true);
    for (const tier of ['TENANT_OPERATIONAL', 'PROJECT_SCOPED', 'CONTRACTUAL_PRIVATE']) {
        assert.equal(MediaAccessTierSchema.safeParse(tier).success, true);
    }
    const queryParsed = DigestUploadQuerySchema.parse({
        profile: 'PDF_LEGAL_MINING',
        scope: 'TENANT_PRIVATE',
        accessTier: 'CONTRACTUAL_PRIVATE',
        projectId: 'proj-atacama-01',
    });
    assert.equal(queryParsed.profile, 'PDF_LEGAL_MINING');
    assert.equal(queryParsed.accessTier, 'CONTRACTUAL_PRIVATE');
    assert.equal(queryParsed.projectId, 'proj-atacama-01');

    // Enrolamiento sin email permitido solo para FIELD_WORKER
    assert.equal(
        UpsertB2BMemberPayloadSchema.safeParse({
            accountId: 'acc-1',
            accountName: 'Minera Sol SpA',
            email: '',
            displayName: 'Juan Terreno',
            role: 'OPERATOR',
            b2bScope: 'FIELD_WORKER',
            fieldSpecialization: 'STOCKPILE_FOREMAN',
        }).success,
        true
    );
    assert.equal(
        UpsertB2BMemberPayloadSchema.safeParse({
            accountId: 'acc-1',
            accountName: 'Minera Sol SpA',
            email: '',
            displayName: 'Gerente Sin Correo',
            role: 'OPERATOR',
            b2bScope: 'OPERATIONS_MANAGER',
        }).success,
        false
    );

    // Coherencia topológica en staff.controller.ts
    assert.equal(
        validateTopologyScopeCoherence({
            operationalTopology: 'MULTI_SITE_SEGREGATED',
            role: 'ADMIN',
            b2bScope: 'OPERATIONS_MANAGER',
        }).ok,
        false
    );
    assert.equal(
        validateTopologyScopeCoherence({
            operationalTopology: 'MULTI_SITE_SEGREGATED',
            role: 'OPERATOR',
            b2bScope: 'OPERATIONS_MANAGER',
            existingB2BScope: 'CONTRACTUAL_ADMIN',
        }).ok,
        false
    );
    assert.equal(
        validateTopologyScopeCoherence({
            operationalTopology: 'SINGLE_SITE_INTEGRATED',
            role: 'ADMIN',
            b2bScope: 'CONTRACTUAL_ADMIN',
        }).ok,
        true
    );

    // Filtrado server-side de miembros para OPERATIONS_MANAGER (oculta CONTRACTUAL_ADMIN y proyectos ajenos)
    const filteredMembers = filterMembersForOperationsManager(
        [
            { uid: 'owner-1', role: 'OWNER', b2bScope: 'CONTRACTUAL_ADMIN', assignedProjectIds: ['proj-1'] },
            { uid: 'admin-1', role: 'ADMIN', b2bScope: 'CONTRACTUAL_ADMIN', assignedProjectIds: ['proj-1'] },
            { uid: 'mgr-1', role: 'OPERATOR', b2bScope: 'OPERATIONS_MANAGER', assignedProjectIds: ['proj-1'] },
            { uid: 'fw-p1', role: 'OPERATOR', b2bScope: 'FIELD_WORKER', assignedProjectIds: ['proj-1'] },
            { uid: 'fw-p2', role: 'OPERATOR', b2bScope: 'FIELD_WORKER', assignedProjectIds: ['proj-2'] },
        ],
        'mgr-1',
        ['proj-1']
    );
    assert.deepEqual(
        filteredMembers.map((m) => m.uid).sort(),
        ['fw-p1', 'mgr-1']
    );

    // CorporateKycLevel1Schema + MiningProjectProfileSchema + AssignProjectManagerSchema + UpgradeTopologySchema
    const sha64 = 'a'.repeat(64);
    const kycParsed = CorporateKycLevel1Schema.parse({
        countryCode: 'CL',
        legalName: 'Minera Cordillera Norte SpA',
        siiActivityCodes: ['040000'],
        legalRepresentative: {
            fullName: 'María Soto',
            taxId: '12.345.678-5',
            powerRegistryType: 'RES',
            cveOrFolio: 'CVE-2026-998877',
            powerIssueDate: '2026-01-15',
            powerDocCasSha256: sha64,
        },
        siiFolderCasSha256: sha64,
        commercialContact: {
            fullName: 'Pedro Salas',
            corporateEmail: 'comercial@mineracordillera.cl',
            phoneE164: '+56981234567',
        },
    });
    assert.equal(kycParsed.countryCode, 'CL');

    const projParsed = MiningProjectProfileSchema.parse({
        projectId: 'proj-copiapo-01',
        tenantId: 'acc-minera-01',
        projectName: 'Faena Quebrada Seca',
        countryCode: 'CL',
        regulatoryStage: 'DECLARACION_MINERA',
        operationalStatus: 'ACTIVE',
    });
    assert.equal(projParsed.regulatoryStage, 'DECLARACION_MINERA');

    assert.equal(
        AssignProjectManagerSchema.safeParse({
            primaryManagerUid: 'mgr-01',
            actingManagerUid: 'mgr-02',
            actingValidUntil: '2026-08-31',
            confirmationKeyword: 'ACTUALIZAR',
            stepUpProof: 'stepup_1234567890.abcdef1234567890abcdef1234567890',
        }).success,
        true
    );
    assert.equal(
        UpgradeTopologySchema.safeParse({
            targetTopology: 'MULTI_SITE_SEGREGATED',
            designatedManagerEmail: 'operaciones@mineracordillera.cl',
            confirmationKeyword: 'ACTUALIZAR',
            stepUpProof: 'stepup_1234567890.abcdef1234567890abcdef1234567890',
        }).success,
        true
    );

    // DynamicContractDigestSchema (Cero formularios fijos: hechos dinámicos heterogéneos + CAS telemetry)
    const digestParsed = DynamicContractDigestSchema.parse({
        documentCategory: 'PRIVATE_BUYER_CONTRACT',
        buyerEntityName: 'Fundición Pacífico Sur SpA',
        modality: 'Compra de concentrado Cu-Au con ajuste LME M+1',
        criticalFacts: [
            {
                section: 'PRECIO_Y_PENALIDADES',
                label: 'Deducción Maquila TC/RC',
                value: 'USD 85/TMS + 8.5 cUSD/lb',
                unit: 'USD/TMS',
                severity: 'ATTENTION',
                sourcePage: 3,
                verbatimExcerpt: 'Se aplicará una maquila base de USD 85 por tonelada métrica seca.',
                confidence: 0.94,
                hitlApproved: true,
            },
            {
                section: 'PENALIDADES_IMPUREZAS',
                label: 'Tope Arsénico (As)',
                value: '0.35',
                unit: '%',
                severity: 'CRITICAL',
                sourcePage: 5,
                verbatimExcerpt: 'Lotes con As superior a 0,35% serán rechazados en cancha.',
                confidence: 0.91,
            },
        ],
        extractedDeadlines: [
            {
                label: 'Renovación carta garantía cumplimiento',
                dueDate: '2026-10-15',
                leadAlertDays: 30,
                consequence: 'Suspensión de recepción de lotes en planta',
                sourcePage: 7,
            },
        ],
        crossCheckFlags: [
            {
                flagCode: 'CONTRACT_EXCEEDS_LEASE_EXPIRY',
                severity: 'CRITICAL',
                message: 'El contrato comercial supera la vigencia del arriendo minero.',
                sourcePage: 2,
            },
        ],
        casSha256: sha64,
        originalBytes: 4_500_000,
        optimizedBytes: 620_000,
        savingsPct: 86.2,
    });
    assert.equal(digestParsed.criticalFacts.length, 2);
    assert.equal(digestParsed.accessTier, 'CONTRACTUAL_PRIVATE');

    // MiningTenureSchema: terceros y Art. 169 (v2.1 registro parcial no-bloqueante)
    const missingThirdParty = MiningTenureSchema.safeParse({
        projectId: 'proj-1',
        conservadorMinas: 'CBR Copiapó',
        fojas: '124',
        numero: '88',
        anio: 2022,
        concessionName: 'SAN ANTONIO 1 AL 20',
        concessionType: 'EXPLOITATION',
        surfaceHa: 100,
        registeredOwnerName: 'Sociedad Dueña SpA',
        registeredOwnerTaxId: '76.111.222-3',
        cdvIssueDate: '2026-05-01',
        exploitationTitleType: 'LEASE',
    });
    assert.equal(
        missingThirdParty.success,
        true,
        'v2.1: MiningTenureSchema debe aceptar LEASE sin thirdPartyContract (registro parcial no-bloqueante)'
    );

    const partialNoInventedData = MiningTenureSchema.safeParse({
        projectId: 'proj-1',
        concessionType: 'EXPLOITATION',
        exploitationTitleType: 'LEASE',
    });
    assert.equal(
        partialNoInventedData.success,
        true,
        'v2.1: MiningTenureSchema debe aceptar registro parcial sin datos sintéticos inventados'
    );

    const missingThirdPartyEval = evaluateProjectComplianceAlerts({
        projectId: 'proj-1',
        tenantId: 'acc-1',
        nowMs: Date.UTC(2026, 6, 15),
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            patenteTgrPaidYear: 2026,
            sernageomin: { expiryDate: '2028-01-01' },
        },
        tenures: [
            {
                id: 'ten-missing-3p',
                data: missingThirdParty.data,
            },
        ],
    });
    const thirdPartyMissingAlert = missingThirdPartyEval.alerts.find(
        (a) => a.ruleCode === 'THIRD_PARTY_TITLE_MISSING'
    );
    assert.ok(
        thirdPartyMissingAlert,
        'Debe levantar alerta THIRD_PARTY_TITLE_MISSING para LEASE sin thirdPartyContract'
    );
    assert.equal(thirdPartyMissingAlert.blocking, true);
    assert.equal(missingThirdPartyEval.alertsSummary.operationalEligibility, 'BLOCKED_LEGAL');

    const art169NotInscribed = MiningTenureSchema.safeParse({
        projectId: 'proj-1',
        conservadorMinas: 'CBR Copiapó',
        fojas: '124',
        numero: '88',
        anio: 2022,
        concessionName: 'SAN ANTONIO 1 AL 20',
        concessionType: 'EXPLOITATION',
        surfaceHa: 100,
        registeredOwnerName: 'Sociedad Dueña SpA',
        registeredOwnerTaxId: '76.111.222-3',
        cdvIssueDate: '2026-05-01',
        exploitationTitleType: 'PURCHASE_OPTION_ART169',
        thirdPartyContract: {
            contractType: 'PURCHASE_OPTION_ART169',
            grantorName: 'Sociedad Dueña SpA',
            grantorTaxId: '76.111.222-3',
            startDate: '2026-01-01',
            endDate: '2027-12-31',
            hipotecasInscribed: false,
        },
    });
    assert.equal(art169NotInscribed.success, false, 'PURCHASE_OPTION_ART169 sin inscripción de hipotecas debe rechazarse');

    // Regla EXPLORATION + evaluateMiningTenureFlags
    const explorationFlags = evaluateMiningTenureFlags(
        {
            concessionType: 'EXPLORATION',
            registeredOwnerTaxId: '76.999.888-7',
            exploitationTitleType: 'OWNED',
            thirdPartyContract: null,
            cdvIssueDate: '2026-01-01',
            crsDatum: 'PSAD56',
        },
        '76.000.000-0',
        Date.parse('2026-04-15T00:00:00.000Z') // CDV de 104 días (>90d)
    );
    const flagCodes = explorationFlags.map((f) => f.code);
    assert.ok(flagCodes.includes('EXPLORATION_CANNOT_EXPLOIT'), 'Debe bloquear EXPLORATION');
    assert.equal(
        explorationFlags.find((f) => f.code === 'EXPLORATION_CANNOT_EXPLOIT')?.blocking,
        true
    );
    assert.ok(flagCodes.includes('THIRD_PARTY_TITLE_REQUIRED'), 'Debe exigir título tercero si RUT titular difiere');
    assert.ok(flagCodes.includes('CDV_EXPIRED_FOR_ENAMI'), 'CDV > 90 días debe marcarse vencido ENAMI');
    assert.ok(flagCodes.includes('DATUM_SHIFT_PSAD56'), 'Datum PSAD56 debe emitir advertencia de desfase');

    // Regla vinculante: effectiveLegalExpiryDate = min(permitExpiryDate, contractEndDate)
    assert.equal(
        computeEffectiveLegalExpiryDate('2028-06-30', '2027-03-15'),
        '2027-03-15',
        'Debe elegir contractEndDate cuando vence antes que permitExpiryDate'
    );
    assert.equal(
        computeEffectiveLegalExpiryDate('2026-11-01', '2028-12-31'),
        '2026-11-01',
        'Debe elegir permitExpiryDate cuando vence antes que contractEndDate'
    );
    assert.equal(computeEffectiveLegalExpiryDate('2027-05-01', null), '2027-05-01');
    assert.equal(computeEffectiveLegalExpiryDate(null, '2027-09-01'), '2027-09-01');
    assert.equal(computeEffectiveLegalExpiryDate(null, null), null);

    // Cross-check offtake flags
    const offtakeFlags = evaluateOfftakeCrossCheckFlags({
        project: {
            projectId: 'proj-design-01',
            regulatoryStage: 'DESIGN_NO_EXPLOITATION',
            operationalStatus: 'ACTIVE',
            sernageomin: {
                resolutionNumber: '',
                closurePlanResolution: '',
                closurePlanType: 'PENDING',
                rcaNumber: '',
                authorizedMonthlyTpm: 1000,
            },
        },
        existingTenures: [{ concessionType: 'EXPLORATION' }],
        monthlyVolumeLimitTms: 2500,
    });
    assert.ok(offtakeFlags.some((f) => f.flagCode === 'PROJECT_IN_DESIGN_NO_EXPLOITATION'));
    assert.ok(offtakeFlags.some((f) => f.flagCode === 'EXPLORATION_CONCESSION_NO_EXPLOITATION'));

    // ComplianceAlertSchema sanity
    assert.equal(
        ComplianceAlertSchema.safeParse({
            alertId: 'proj_1_cdv_enami_75d',
            tenantId: 'acc-1',
            projectId: 'proj-1',
            category: 'CDV_ENAMI_AGING',
            ruleCode: 'CDV_ENAMI_75D',
            severity: 'ATTENTION',
            title: 'CDV supera 75 días',
            dueDate: '2026-07-01',
            daysRemaining: 15,
            status: 'OPEN',
        }).success,
        true
    );
}

// ---------------------------------------------------------------------------
// 4. Tokenizador Efímero 6 Patrones (`ConfidentialityAirlockService`) + `bypassCache: true`
// ---------------------------------------------------------------------------
async function testEphemeralTokenizerAndBypassCache(): Promise<void> {
    const tokenizer = createEphemeralLegalTokenizer();
    assert.equal(
        typeof ConfidentialityAirlockService.createEphemeralLegalTokenizer,
        'function',
        'ConfidentialityAirlockService debe exponer createEphemeralLegalTokenizer'
    );

    const rawText = [
        'Razón Social: Minera Prueba SpA, RUT 76.000.000-0 y rep. RUT 12.345.678-5 (repetido 76.000.000-0).',
        'Contacto: legal@minera-prueba.cl, teléfono +56 9 8123 4567.',
        'Ubicación GPS: -27.366800, -70.332100 y coordenada UTM 19J 368420E 6972540N.',
        'Referencia: CONTRATO-ENAMI-2026-091 y OC-445566.',
    ].join('\n');

    const tokRes = tokenizer.tokenize(rawText);
    for (const cat of ['RUT', 'TEL', 'EMAIL', 'UTM', 'GPS', 'CONTRACT'] as const) {
        assert.ok(
            tokRes.categories.includes(cat),
            `Tokenizador efímero debe cubrir patrón ${cat} (detectados: ${tokRes.categories.join(', ')})`
        );
    }

    // Verificar que ningún valor PII crudo salió en el texto tokenizado
    assert.equal(tokRes.tokenizedText.includes('76.000.000-0'), false);
    assert.equal(tokRes.tokenizedText.includes('12.345.678-5'), false);
    assert.equal(tokRes.tokenizedText.includes('legal@minera-prueba.cl'), false);
    assert.equal(tokRes.tokenizedText.includes('+56 9 8123 4567'), false);
    assert.equal(tokRes.tokenizedText.includes('-27.366800, -70.332100'), false);
    assert.equal(tokRes.tokenizedText.includes('19J 368420E 6972540N'), false);
    assert.equal(tokRes.tokenizedText.includes('CONTRATO-ENAMI-2026-091'), false);

    // Verificar placeholders exactos y reutilización para valor repetido
    assert.ok(tokRes.tokenizedText.includes('<<RUT_1>>'));
    assert.ok(tokRes.tokenizedText.includes('<<RUT_2>>'));
    assert.ok(tokRes.tokenizedText.includes('<<EMAIL_1>>'));
    assert.ok(tokRes.tokenizedText.includes('<<TEL_1>>'));
    assert.ok(tokRes.tokenizedText.includes('<<GPS_1>>'));
    assert.ok(tokRes.tokenizedText.includes('<<UTM_1>>'));
    assert.ok(tokRes.tokenizedText.includes('<<CONTRACT_1>>'));
    assert.equal(tokRes.tokenizedText.match(/<<RUT_1>>/g)?.length, 2, 'RUT repetido debe reutilizar <<RUT_1>>');

    // Re-hidratación determinista sobre objeto JSON estructurado
    const aiParsedPayload = {
        taxId: '<<RUT_1>>',
        repTaxId: '<<RUT_2>>',
        email: '<<EMAIL_1>>',
        phone: '<<TEL_1>>',
        nested: {
            gps: '<<GPS_1>>',
            utm: '<<UTM_1>>',
            refs: ['<<CONTRACT_1>>', '<<CONTRACT_2>>'],
        },
    };
    const rehydrated = tokenizer.rehydrateValue(aiParsedPayload);
    assert.equal(rehydrated.taxId, '76.000.000-0');
    assert.equal(rehydrated.repTaxId, '12.345.678-5');
    assert.equal(rehydrated.email, 'legal@minera-prueba.cl');
    assert.equal(rehydrated.phone, '+56 9 8123 4567');
    assert.equal(rehydrated.nested.gps, '-27.366800, -70.332100');
    assert.equal(rehydrated.nested.utm, 'UTM 19J 368420E 6972540N');
    assert.equal(rehydrated.nested.refs[0], 'CONTRATO-ENAMI-2026-091');
    assert.equal(rehydrated.nested.refs[1], 'OC-445566');

    // destroy() borra el mapa en RAM y bloquea cualquier uso posterior
    tokenizer.destroy();
    const statsAfterDestroy = tokenizer.getStats();
    assert.equal(statsAfterDestroy.destroyed, true);
    assert.equal(statsAfterDestroy.tokenCount, 0);
    assert.deepEqual(statsAfterDestroy.categories, []);
    assert.throws(() => tokenizer.rehydrateString('<<RUT_1>>'), /EPHEMERAL_TOKENIZER_DESTROYED/);

    // Verificar `bypassCache: true` en `ResilientAIClient.generateStructured` y `ResilientAIClient.decide`
    const origCollection = db.collection.bind(db);
    const origGetSdkClient = (ResilientAIClient as any).getSDKClient;
    const origAssertPaidTier = (ResilientAIClient as any).assertPaidTierCdpa;
    const origInvokeDecisions = ResilientAIClient.invokeDecisionsRestTransport;
    const origRecordAiUsage = TenantMetricsService.recordAiUsage;
    const origEnvKey = process.env.GEMINI_API_KEY;
    const origVertex = process.env.USE_VERTEX_AI;

    let cacheCollectionTouched = 0;

    (db as any).collection = (name: string) => {
        if (name === 'ai_inference_cache') {
            cacheCollectionTouched += 1;
            return {
                doc: () => ({
                    get: async () => ({ exists: false, data: () => undefined }),
                    set: async () => {
                        cacheCollectionTouched += 100;
                    },
                }),
            };
        }
        return origCollection(name);
    };
    let assertPaidTierCallsInTest = 0;
    (TenantMetricsService as any).recordAiUsage = async () => {};
    (ResilientAIClient as any).assertPaidTierCdpa = async () => {
        assertPaidTierCallsInTest += 1;
    };
    (ResilientAIClient as any).getSDKClient = async () => ({
        models: {
            generateContent: async (params: any) => {
                const promptText = String(params?.contents || '');
                if (promptText.includes('doc_category')) {
                    return {
                        text: JSON.stringify({
                            doc_category: { choice: 'CDV', confidence: 0.97 },
                        }),
                    };
                }
                return {
                    text: JSON.stringify({ status: 'EXTRACTED_PRIVATE_OK' }),
                    candidates: [{ groundingMetadata: {} }],
                };
            },
        },
    });
    process.env.GEMINI_API_KEY = 'mock-cdpa-key-for-unit-test';
    process.env.USE_VERTEX_AI = 'false';
    let externalDecisionsCalls = 0;
    ResilientAIClient.invokeDecisionsRestTransport = async () => {
        externalDecisionsCalls += 1;
        return {
            status: 200,
            body: {
                answers: {
                    doc_category: {
                        choice: 'CDV',
                        probabilities: { CDV: 0.97, OTRO: 0.03 },
                        confidence: 0.97,
                    },
                },
                usage: { total_input_tokens: 120 },
            },
        };
    };

    try {
        const structRes = await ResilientAIClient.generateStructured(
            {
                module: 'core',
                tenantId: 'acc-private-01',
                dataClassification: 'TENANT_PRIVATE',
                bypassCache: true,
                prompt: 'Extraer datos privados con <<RUT_1>>',
                temperature: 0,
            },
            z.object({ status: z.string() })
        );
        assert.equal(structRes.data.status, 'EXTRACTED_PRIVATE_OK');
        assert.equal(structRes.meta.cached, false);
        assert.equal(
            cacheCollectionTouched,
            0,
            'generateStructured con bypassCache=true/TENANT_PRIVATE no debe leer ni escribir ai_inference_cache'
        );

        const prevAssertCalls = assertPaidTierCallsInTest;
        const decRes = await ResilientAIClient.decide({
            module: 'core',
            tenantId: 'acc-private-01',
            dataClassification: 'TENANT_PRIVATE',
            bypassCache: true,
            inputText: 'Certificado de Dominio Vigente fojas 120',
            questions: {
                doc_category: {
                    type: 'choice',
                    instructions: 'Clasificar documento minero',
                    criteria: { CDV: 'Certificado Dominio Vigente', OTRO: 'Otro' },
                },
            },
        });
        assert.ok(
            assertPaidTierCallsInTest > prevAssertCalls,
            'decide() debe invocar assertPaidTierCdpa al inicio'
        );
        assert.equal(
            externalDecisionsCalls,
            0,
            'decide() con TENANT_PRIVATE no debe salir por transporte REST Decisions externo'
        );
        assert.equal(decRes.engineUsed, 'SWARM_ANCHOR_FALLBACK');
        assert.equal(decRes.cached, false);
        assert.equal(decRes.answers.doc_category.type, 'choice');
        if (decRes.answers.doc_category.type === 'choice') {
            assert.equal(decRes.answers.doc_category.choice, 'CDV');
        }
        assert.equal(
            cacheCollectionTouched,
            0,
            'decide() con bypassCache=true/TENANT_PRIVATE no debe leer ni escribir ai_inference_cache'
        );
    } finally {
        (db as any).collection = origCollection;
        (ResilientAIClient as any).getSDKClient = origGetSdkClient;
        (ResilientAIClient as any).assertPaidTierCdpa = origAssertPaidTier;
        ResilientAIClient.invokeDecisionsRestTransport = origInvokeDecisions;
        (TenantMetricsService as any).recordAiUsage = origRecordAiUsage;
        if (origEnvKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = origEnvKey;
        if (origVertex === undefined) delete process.env.USE_VERTEX_AI;
        else process.env.USE_VERTEX_AI = origVertex;
    }
}

// ---------------------------------------------------------------------------
// 5. `accessTier` fail-closed + `Cache-Control: private, no-store` (`media.routes.ts`)
// ---------------------------------------------------------------------------
function testPrivateMediaAccessTierFailClosed(): void {
    // 5.1 Fail-closed si no existe entrada en media_registry
    const missingEntry = evaluatePrivateMediaAccess(
        { uid: 'u1', tenantId: 'acc-1', accountTier: 4, role: 'OWNER', b2bScope: 'CONTRACTUAL_ADMIN' },
        null
    );
    assert.equal(missingEntry.allowed, false);
    assert.equal(missingEntry.statusCode, 404);
    assert.equal(missingEntry.reason, 'MEDIA_REGISTRY_ENTRY_NOT_FOUND');
    assert.equal(missingEntry.cacheControl, 'private, no-store');

    // 5.2 Sin actor en documento privado -> 401 + private, no-store
    const noActor = evaluatePrivateMediaAccess(null, {
        scope: 'TENANT_PRIVATE',
        tenantId: 'acc-1',
        profile: 'PDF_LEGAL_MINING',
        accessTier: 'CONTRACTUAL_PRIVATE',
    });
    assert.equal(noActor.allowed, false);
    assert.equal(noActor.statusCode, 401);
    assert.equal(noActor.cacheControl, 'private, no-store');

    // 5.3 Cross-tenant bloqueado -> 403
    const crossTenant = evaluatePrivateMediaAccess(
        { uid: 'u-other', tenantId: 'acc-2', accountTier: 4, role: 'OWNER', b2bScope: 'CONTRACTUAL_ADMIN' },
        {
            scope: 'TENANT_PRIVATE',
            tenantId: 'acc-1',
            profile: 'PDF_LEGAL_MINING',
            accessTier: 'CONTRACTUAL_PRIVATE',
        }
    );
    assert.equal(crossTenant.allowed, false);
    assert.equal(crossTenant.statusCode, 403);
    assert.equal(crossTenant.reason, 'CROSS_TENANT_ACCESS_DENIED');
    assert.equal(crossTenant.cacheControl, 'private, no-store');

    // 5.4 CONTRACTUAL_PRIVATE (y PDF_LEGAL_MINING sin tier explícito -> default fail-closed CONTRACTUAL_PRIVATE)
    const opsDeniedContractual = evaluatePrivateMediaAccess(
        {
            uid: 'mgr-1',
            tenantId: 'acc-1',
            accountTier: 4,
            role: 'OPERATOR',
            b2bScope: 'OPERATIONS_MANAGER',
            assignedProjectIds: ['proj-1'],
        },
        {
            scope: 'TENANT_PRIVATE',
            tenantId: 'acc-1',
            profile: 'PDF_LEGAL_MINING',
        }
    );
    assert.equal(opsDeniedContractual.allowed, false);
    assert.equal(opsDeniedContractual.statusCode, 403);
    assert.equal(opsDeniedContractual.reason, 'CONTRACTUAL_PRIVATE_ACCESS_DENIED');
    assert.equal(opsDeniedContractual.cacheControl, 'private, no-store');

    const adminAllowedContractual = evaluatePrivateMediaAccess(
        {
            uid: 'admin-1',
            tenantId: 'acc-1',
            accountTier: 4,
            role: 'ADMIN',
            b2bScope: 'CONTRACTUAL_ADMIN',
        },
        {
            scope: 'TENANT_PRIVATE',
            tenantId: 'acc-1',
            profile: 'PDF_LEGAL_MINING',
            accessTier: 'CONTRACTUAL_PRIVATE',
        }
    );
    assert.equal(adminAllowedContractual.allowed, true);
    assert.equal(adminAllowedContractual.statusCode, 200);
    assert.equal(adminAllowedContractual.cacheControl, 'private, no-store');

    // 5.5 PROJECT_SCOPED: exige pertenencia del projectId en assignedProjectIds
    const opsAllowedOwnProject = evaluatePrivateMediaAccess(
        {
            uid: 'mgr-1',
            tenantId: 'acc-1',
            accountTier: 4,
            role: 'OPERATOR',
            b2bScope: 'OPERATIONS_MANAGER',
            assignedProjectIds: ['proj-1'],
        },
        {
            scope: 'TENANT_PRIVATE',
            tenantId: 'acc-1',
            profile: 'PDF_LEGAL_MINING',
            accessTier: 'PROJECT_SCOPED',
            projectId: 'proj-1',
        }
    );
    assert.equal(opsAllowedOwnProject.allowed, true);
    assert.equal(opsAllowedOwnProject.statusCode, 200);
    assert.equal(opsAllowedOwnProject.cacheControl, 'private, no-store');

    const opsDeniedOtherProject = evaluatePrivateMediaAccess(
        {
            uid: 'mgr-1',
            tenantId: 'acc-1',
            accountTier: 4,
            role: 'OPERATOR',
            b2bScope: 'OPERATIONS_MANAGER',
            assignedProjectIds: ['proj-1'],
        },
        {
            scope: 'TENANT_PRIVATE',
            tenantId: 'acc-1',
            profile: 'PDF_LEGAL_MINING',
            accessTier: 'PROJECT_SCOPED',
            projectId: 'proj-2',
        }
    );
    assert.equal(opsDeniedOtherProject.allowed, false);
    assert.equal(opsDeniedOtherProject.statusCode, 403);
    assert.equal(opsDeniedOtherProject.reason, 'PROJECT_SCOPED_ACCESS_DENIED');
    assert.equal(opsDeniedOtherProject.cacheControl, 'private, no-store');

    // 5.5b PROJECT_SCOPED multi-proyecto con projectIds[]
    const opsAllowedMultiProject = evaluatePrivateMediaAccess(
        {
            uid: 'mgr-2',
            tenantId: 'acc-1',
            accountTier: 4,
            role: 'OPERATOR',
            b2bScope: 'OPERATIONS_MANAGER',
            assignedProjectIds: ['proj-2'],
        },
        {
            scope: 'TENANT_PRIVATE',
            tenantId: 'acc-1',
            profile: 'PDF_LEGAL_MINING',
            accessTier: 'PROJECT_SCOPED',
            projectId: 'proj-1',
            projectIds: ['proj-1', 'proj-2'],
        }
    );
    assert.equal(opsAllowedMultiProject.allowed, true);
    assert.equal(opsAllowedMultiProject.statusCode, 200);
    assert.equal(opsAllowedMultiProject.cacheControl, 'private, no-store');

    // 5.6 TENANT_OPERATIONAL permite miembro del tenant siempre con private, no-store
    const tenantOperational = evaluatePrivateMediaAccess(
        {
            uid: 'fw-1',
            tenantId: 'acc-1',
            accountTier: 4,
            role: 'OPERATOR',
            b2bScope: 'FIELD_WORKER',
        },
        {
            scope: 'TENANT_PRIVATE',
            tenantId: 'acc-1',
            accessTier: 'TENANT_OPERATIONAL',
        }
    );
    assert.equal(tenantOperational.allowed, true);
    assert.equal(tenantOperational.cacheControl, 'private, no-store');

    // 5.7 Activo público GLOBAL_OEM mantiene cache inmutable de 1 año
    const publicOem = evaluatePrivateMediaAccess(null, {
        scope: 'GLOBAL_OEM',
        profile: 'IMAGE_TECHNICAL_HD',
    });
    assert.equal(publicOem.allowed, true);
    assert.equal(publicOem.cacheControl, 'public, max-age=31536000, immutable');
}

// ---------------------------------------------------------------------------
// 6. Motor `evaluateMiningComplianceAlerts` (`services/functions/lib/index.js`)
// ---------------------------------------------------------------------------
async function testEvaluateMiningComplianceAlerts(): Promise<void> {
    const fnModulePath = path.resolve(__dirname, '../../../services/functions/lib/index.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const functionsMod = require(fnModulePath) as {
        evaluateMiningComplianceAlerts: EvaluateMiningComplianceAlertsFn;
    };
    assert.equal(typeof functionsMod.evaluateMiningComplianceAlerts, 'function');

    const createMockDb = (projects: Array<{ id: string; data: Record<string, unknown>; subcollections?: Record<string, Array<{ id: string; data: Record<string, unknown> }>> }>) => {
        const persistedAlerts = new Map<string, Record<string, unknown>>();
        const projectPatches = new Map<string, Record<string, unknown>>();
        const auditLedgerDocs = new Map<string, Record<string, unknown>>();

        const buildSubcollection = (
            projectId: string,
            subName: string,
            rows: Array<{ id: string; data: Record<string, unknown> }>
        ): MinimalFirestoreCollectionLike => {
            const queryObj: MinimalFirestoreCollectionLike = {
                where() {
                    return queryObj;
                },
                limit() {
                    return queryObj;
                },
                async get() {
                    return {
                        docs: rows.map((row) => ({
                            id: row.id,
                            data: () => row.data,
                            ref: {
                                async set() {},
                                async delete() {},
                            },
                        })),
                    };
                },
                doc(docId: string) {
                    return {
                        async set(payload: Record<string, unknown>) {
                            if (subName === 'compliance_alerts') {
                                persistedAlerts.set(`${projectId}/${docId}`, payload);
                            }
                        },
                    };
                },
            };
            return queryObj;
        };

        const mockDb: MinimalFirestoreLike = {
            collection(name: string): MinimalFirestoreCollectionLike {
                if (name === 'project_profiles') {
                    const q: MinimalFirestoreCollectionLike = {
                        where() {
                            return q;
                        },
                        limit() {
                            return q;
                        },
                        async get() {
                            return {
                                docs: projects.map((p) => ({
                                    id: p.id,
                                    data: () => p.data,
                                    ref: {
                                        async set(patch: Record<string, unknown>) {
                                            const prev = projectPatches.get(p.id) || {};
                                            projectPatches.set(p.id, { ...prev, ...patch });
                                        },
                                        async delete() {},
                                        collection(subName: string) {
                                            return buildSubcollection(
                                                p.id,
                                                subName,
                                                p.subcollections?.[subName] || []
                                            );
                                        },
                                    },
                                })),
                            };
                        },
                        doc() {
                            return { async set() {} };
                        },
                    };
                    return q;
                }
                if (name === 'audit_ledger') {
                    const q: MinimalFirestoreCollectionLike = {
                        where() {
                            return q;
                        },
                        limit() {
                            return q;
                        },
                        async get() {
                            return { docs: [] };
                        },
                        doc(docId: string) {
                            return {
                                async set(payload: Record<string, unknown>) {
                                    auditLedgerDocs.set(docId, payload);
                                },
                            };
                        },
                    };
                    return q;
                }
                const emptyQ: MinimalFirestoreCollectionLike = {
                    where() {
                        return emptyQ;
                    },
                    limit() {
                        return emptyQ;
                    },
                    async get() {
                        return { docs: [] };
                    },
                    doc() {
                        return { async set() {} };
                    },
                };
                return emptyQ;
            },
        };

        return { mockDb, persistedAlerts, projectPatches, auditLedgerDocs };
    };

    // Escenario A: 13 de marzo de 2026 — verifica SERNAGEOMIN (15d), CDV (75d), Padrón ENAMI (30d),
    // TGR (marzo), SIMIN (día 13 hacia día 15), vencimiento dinámico offtake, contrato vencido -> TITLE_EXPIRED,
    // auto-expiración actingManagerUid -> audit_ledger, e ignorar sandbox pilot-* y faena CLOSED.
    const march13Ms = Date.UTC(2026, 2, 13, 12, 0, 0);
    const { mockDb, persistedAlerts, projectPatches, auditLedgerDocs } = createMockDb([
        {
            id: 'proj-atacama-01',
            data: {
                tenantId: 'acc-b2b-atacama',
                projectName: 'Faena Cobre Norte',
                regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
                operationalStatus: 'ACTIVE',
                primaryManagerUid: 'mgr-primary-01',
                actingManagerUid: 'mgr-acting-02',
                actingValidUntil: '2026-03-10', // ya vencido respecto a 2026-03-13
                sernageomin: {
                    expiryDate: '2026-03-25', // 12 días -> SERNAGEOMIN_15D (CRITICAL)
                },
                enamiPadron: {
                    enrolled: true,
                    expiryDate: '2026-04-05', // 23 días -> ENAMI_PADRON_30D
                },
            },
            subcollections: {
                mining_tenures: [
                    {
                        id: 'ten-01',
                        data: {
                            surfaceHa: 120,
                            cdvIssueDate: '2025-12-23', // 80 días -> CDV_ENAMI_75D (ATTENTION)
                            exploitationTitleType: 'LEASE',
                            thirdPartyContract: {
                                endDate: '2026-03-01', // vencido -> THIRD_PARTY_CONTRACT_EXPIRED + TITLE_EXPIRED
                            },
                            tgrPatentPaidYears: [2025], // 2026 impago -> TGR_PATENTE_MAR01
                        },
                    },
                ],
                commercial_offtake_digests: [
                    {
                        id: 'dig-enami-01',
                        data: {
                            extractedDeadlines: [
                                {
                                    label: 'Entrega muestra ley Au-Cu',
                                    dueDate: '2026-03-20', // 7 días -> OFFTAKE_DEADLINE_CRITICAL
                                    leadAlertDays: 30,
                                    sourcePage: 4,
                                },
                            ],
                        },
                    },
                ],
            },
        },
        {
            id: 'proj-sandbox-ignored',
            data: {
                tenantId: 'pilot-sandbox-01',
                regulatoryStage: 'DECLARACION_MINERA',
                operationalStatus: 'ACTIVE',
                sernageomin: { expiryDate: '2026-03-14' },
            },
        },
        {
            id: 'proj-closed-ignored',
            data: {
                tenantId: 'acc-b2b-atacama',
                regulatoryStage: 'DECLARACION_MINERA',
                operationalStatus: 'CLOSED',
                sernageomin: { expiryDate: '2026-03-14' },
            },
        },
    ]);

    const resA = await functionsMod.evaluateMiningComplianceAlerts(mockDb, { nowMs: march13Ms });
    assert.equal(resA.scannedProjects, 3);
    assert.equal(resA.titleExpiredTransitions, 1, 'Contrato de terceros vencido debe transicionar faena a TITLE_EXPIRED');
    assert.equal(resA.actingManagersExpired, 1, 'Suplencia vencida debe auto-expirar');

    const rulesA = new Set(resA.alerts.map((a) => a.ruleCode));
    assert.ok(rulesA.has('SERNAGEOMIN_15D'), `Esperaba SERNAGEOMIN_15D, obtuvo: ${Array.from(rulesA).join(', ')}`);
    assert.ok(rulesA.has('THIRD_PARTY_CONTRACT_EXPIRED'), 'Esperaba THIRD_PARTY_CONTRACT_EXPIRED');
    assert.ok(rulesA.has('CDV_ENAMI_75D'), 'Esperaba CDV_ENAMI_75D');
    assert.ok(rulesA.has('ENAMI_PADRON_30D'), 'Esperaba ENAMI_PADRON_30D');
    assert.ok(rulesA.has('OFFTAKE_DEADLINE_CRITICAL'), 'Esperaba OFFTAKE_DEADLINE_CRITICAL');
    assert.ok(rulesA.has('TGR_PATENTE_MAR01'), 'Esperaba alerta TGR de marzo');
    assert.ok(rulesA.has('SIMIN_MONTHLY_DAY13'), 'Esperaba alerta SIMIN día 13');
    assert.equal(
        resA.alerts.some((a) => a.projectId === 'proj-sandbox-ignored' || a.projectId === 'proj-closed-ignored'),
        false,
        'No debe generar alertas para sandbox ni faenas CLOSED'
    );

    const patch1 = projectPatches.get('proj-atacama-01') || {};
    assert.equal(patch1.operationalStatus, 'TITLE_EXPIRED');
    assert.equal(patch1.actingManagerUid, null);
    assert.equal(patch1.effectiveManagerUid, 'mgr-primary-01');
    assert.ok(patch1.passiveModuleSnapshot, 'passiveModuleSnapshot debe regenerarse al expirar suplencia');
    assert.ok(persistedAlerts.size >= 7);

    const ledgerEntries = Array.from(auditLedgerDocs.values());
    const ledgerActions = ledgerEntries.map((d) => d.action);
    assert.ok(ledgerActions.includes('B2B_ACTING_MANAGER_AUTO_EXPIRED'));
    assert.ok(ledgerActions.includes('B2B_PROJECT_TITLE_EXPIRED'));
    for (const entry of ledgerEntries) {
        assert.equal(entry.chainVersion, 1);
        assert.ok(typeof entry.seq === 'number' && entry.seq >= 1);
        assert.ok(typeof entry.prevHash === 'string' && /^[a-f0-9]{64}$/.test(entry.prevHash));
        assert.ok(typeof entry.entryHash === 'string' && /^[a-f0-9]{64}$/.test(entry.entryHash));
        assert.ok(typeof entry.shardId === 'string' && entry.shardId.startsWith('tenant_'));
        assert.ok(typeof entry.retentionUntil === 'string');
    }

    // Escenario B: 26 de marzo de 2026 — TGR crítico MAR25 + Paralización Temporal 54 meses + Auditoría >10.000 tpm
    // También valida que totalSurfaceHa (450) + tenure.surfaceHa (120) NO se sumen (= 570 > 500) y cdvAgeDays=90 exacto no expire.
    const march26Ms = Date.UTC(2026, 2, 26, 12, 0, 0);
    const { mockDb: mockDbB } = createMockDb([
        {
            id: 'proj-mediana-02',
            data: {
                tenantId: 'acc-b2b-mediana',
                regulatoryStage: 'REGIMEN_GENERAL_MEDIANA',
                operationalStatus: 'TEMP_SUSPENDED',
                totalSurfaceHa: 450,
                sernageomin: {
                    authorizedMonthlyTpm: 15000,
                    tempSuspensionStartDate: '2021-07-01', // ~56 meses -> TEMP_SUSPENSION_54M
                    quinquennialAuditDueDate: '2026-05-15', // 50 días -> CLOSURE_AUDIT_90D
                },
            },
            subcollections: {
                mining_tenures: [
                    {
                        id: 'ten-02',
                        data: {
                            surfaceHa: 800,
                            cdvIssueDate: '2025-11-01', // >90d -> CDV_ENAMI_EXPIRED_90D
                            tgrPatentPaidYears: [2025],
                        },
                    },
                ],
            },
        },
        {
            id: 'proj-cdv-90-exact',
            data: {
                tenantId: 'acc-b2b-cdv90',
                regulatoryStage: 'DECLARACION_MINERA',
                operationalStatus: 'ACTIVE',
                totalSurfaceHa: 450,
            },
            subcollections: {
                mining_tenures: [
                    {
                        id: 'ten-90',
                        data: {
                            surfaceHa: 120,
                            cdvIssueDate: '2025-12-26', // exactamente 90 días respecto a 2026-03-26 -> warning 75d, NO expired
                            tgrPatentPaidYears: [2026],
                        },
                    },
                ],
            },
        },
    ]);

    const resB = await functionsMod.evaluateMiningComplianceAlerts(mockDbB, { nowMs: march26Ms });
    const rulesB = new Set(resB.alerts.map((a) => a.ruleCode));
    assert.ok(rulesB.has('TGR_PATENTE_MAR25'), 'Esperaba TGR_PATENTE_MAR25 el 26 de marzo');
    assert.ok(rulesB.has('TEMP_SUSPENSION_54M'), 'Esperaba TEMP_SUSPENSION_54M');
    assert.ok(rulesB.has('CLOSURE_AUDIT_90D'), 'Esperaba CLOSURE_AUDIT_90D (>10.000 tpm)');
    assert.ok(rulesB.has('CDV_ENAMI_EXPIRED_90D'), 'Esperaba CDV_ENAMI_EXPIRED_90D');
    const cdv90ExactAlerts = resB.alerts.filter((a) => a.projectId === 'proj-cdv-90-exact');
    assert.ok(
        cdv90ExactAlerts.some((a) => a.ruleCode === 'CDV_ENAMI_75D'),
        'CDV con exactamente 90 días debe emitir warning preventivo 75d'
    );
    assert.equal(
        cdv90ExactAlerts.some((a) => a.ruleCode === 'CDV_ENAMI_EXPIRED_90D'),
        false,
        'CDV con exactamente 90 días NO debe marcarse vencido (umbral > 90)'
    );
}

// ---------------------------------------------------------------------------
// 7. Endpoints /api/b2b/*, /api/media/*, /api/staff/* y CAS Multi-Proyecto
// ---------------------------------------------------------------------------
class InMemorySocket extends Duplex {
    public remoteAddress = '127.0.0.1';
    public destroyed = false;
    public writable = true;
    public readable = true;
    _read(): void {}
    _write(_chunk: any, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
        cb();
    }
    setTimeout(): this {
        return this;
    }
    setNoDelay(): this {
        return this;
    }
    setKeepAlive(): this {
        return this;
    }
    cork(): void {}
    uncork(): void {}
}

function createInProcessDispatcher(app: express.Express) {
    return async function dispatch(
        urlPath: string,
        init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
    ): Promise<{ status: number; json: any; text: string }> {
        const socket = new InMemorySocket();
        const req = new http.IncomingMessage(socket as any);
        req.method = (init.method || 'GET').toUpperCase();
        req.url = urlPath;
        req.headers = {};
        for (const [k, v] of Object.entries(init.headers || {})) {
            req.headers[k.toLowerCase()] = v;
        }
        const rawBody =
            init.body !== undefined
                ? typeof init.body === 'string'
                    ? init.body
                    : JSON.stringify(init.body)
                : '';
        const bodyBuf = Buffer.from(rawBody, 'utf8');
        if (bodyBuf.length > 0 && !req.headers['content-length']) {
            req.headers['content-length'] = String(bodyBuf.length);
        }
        if (bodyBuf.length > 0 && !req.headers['content-type']) {
            req.headers['content-type'] = 'application/json';
        }

        const res = new http.ServerResponse(req);
        res.assignSocket(socket as any);
        const chunks: Buffer[] = [];
        const origWrite = res.write.bind(res);
        const origEnd = res.end.bind(res);

        return new Promise((resolve, reject) => {
            res.write = ((chunk: any, ...rest: any[]) => {
                if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
                return origWrite(chunk, ...rest);
            }) as any;
            res.end = ((chunk?: any, ...rest: any[]) => {
                if (chunk && typeof chunk !== 'function') {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
                }
                const r = origEnd(chunk, ...rest);
                const text = Buffer.concat(chunks).toString('utf8');
                let json: any = null;
                try {
                    json = text ? JSON.parse(text) : null;
                } catch {
                    json = null;
                }
                resolve({ status: res.statusCode, json, text });
                return r;
            }) as any;

            (app as any).handle(req, res, (err: any) => {
                if (err) reject(err);
            });
            if (bodyBuf.length > 0) {
                req.push(bodyBuf);
            }
            req.push(null);
        });
    };
}

async function testSecurityHardeningRoutesAndCasMultiProject(): Promise<void> {
    const store = new Map<string, Map<string, Record<string, any>>>();
    const tokens = new Map<string, Record<string, any>>();
    const authUsers = new Map<string, { uid: string; email: string; displayName: string }>();
    const storageBlobs = new Map<string, { buffer: Buffer; metadata: Record<string, any> }>();
    const sentEmails: Array<{ to: string; html: string }> = [];
    let uidSeq = 1;

    const getCol = (colPath: string) => {
        let m = store.get(colPath);
        if (!m) {
            m = new Map();
            store.set(colPath, m);
        }
        return m;
    };

    const resolveSpecialVal = (prevVal: any, val: any): any => {
        if (val && typeof val === 'object' && val.constructor?.name === 'FieldValue') {
            return val;
        }
        if (val && typeof val === 'object' && typeof (val as any).isEqual === 'function') {
            const raw = val as any;
            if (typeof raw._operand === 'number') {
                return Number(prevVal || 0) + raw._operand;
            }
            if (Array.isArray(raw._elements)) {
                const prevArr = Array.isArray(prevVal) ? prevVal : [];
                return Array.from(new Set([...prevArr, ...raw._elements]));
            }
        }
        return val;
    };

    const mergeRecord = (prev: Record<string, any>, patch: Record<string, any>) => {
        const out: Record<string, any> = { ...prev };
        for (const [k, v] of Object.entries(patch)) {
            out[k] = resolveSpecialVal(prev[k], v);
        }
        return out;
    };

    const makeDocRef = (colPath: string, docId: string): any => {
        const ref: any = {
            id: docId,
            path: `${colPath}/${docId}`,
            collection(sub: string) {
                return makeColRef(`${colPath}/${docId}/${sub}`);
            },
            async get() {
                const data = getCol(colPath).get(docId);
                return {
                    id: docId,
                    ref,
                    exists: Boolean(data),
                    data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined),
                };
            },
            async set(payload: Record<string, any>, opts?: { merge?: boolean }) {
                const col = getCol(colPath);
                const prev = opts?.merge && col.has(docId) ? col.get(docId)! : {};
                col.set(docId, mergeRecord(prev, payload));
            },
            async update(patch: Record<string, any>) {
                const col = getCol(colPath);
                const prev = col.get(docId) || {};
                col.set(docId, mergeRecord(prev, patch));
            },
            async delete() {
                getCol(colPath).delete(docId);
            },
        };
        return ref;
    };

    const makeColRef = (colPath: string): any => {
        let autoSeq = 1;
        return {
            doc(docId?: string) {
                const id = docId || `auto_${autoSeq++}_${Date.now()}`;
                return makeDocRef(colPath, id);
            },
            count() {
                return {
                    async get() {
                        return { data: () => ({ count: getCol(colPath).size }) };
                    },
                };
            },
            where(field: string, op: string, value: unknown) {
                return {
                    limit() {
                        return this;
                    },
                    async get() {
                        const docs: any[] = [];
                        for (const [id, data] of getCol(colPath).entries()) {
                            if (op === '==' ? data[field] === value : true) {
                                docs.push({
                                    id,
                                    ref: makeDocRef(colPath, id),
                                    exists: true,
                                    data: () => JSON.parse(JSON.stringify(data)),
                                });
                            }
                        }
                        return { empty: docs.length === 0, size: docs.length, docs };
                    },
                };
            },
            async get() {
                const docs: any[] = [];
                for (const [id, data] of getCol(colPath).entries()) {
                    docs.push({
                        id,
                        ref: makeDocRef(colPath, id),
                        exists: true,
                        data: () => JSON.parse(JSON.stringify(data)),
                    });
                }
                return { empty: docs.length === 0, size: docs.length, docs };
            },
        };
    };

    const origCollection = db.collection.bind(db);
    const origBatch = db.batch.bind(db);
    const origRunTx = db.runTransaction.bind(db);
    const origVerifyIdToken = auth.verifyIdToken.bind(auth);
    const origGetUserByEmail = auth.getUserByEmail.bind(auth);
    const origCreateUser = auth.createUser.bind(auth);
    const origBucket = storage.bucket.bind(storage);
    const origSendEmail = EmailService.sendEmail;
    const origAuditRecord = AuditLedger.record;
    const recordedAuditActions: Array<{ action: string; tenantId: string; details?: any }> = [];

    (db as any).collection = (name: string) => makeColRef(name);
    (db as any).batch = () => {
        const ops: Array<() => Promise<void>> = [];
        return {
            set: (ref: any, data: any, opts?: any) => ops.push(() => ref.set(data, opts)),
            update: (ref: any, patch: any) => ops.push(() => ref.update(patch)),
            delete: (ref: any) => ops.push(() => ref.delete()),
            commit: async () => {
                for (const op of ops) await op();
            },
        };
    };
    (db as any).runTransaction = async (fn: any) => {
        const ops: Array<() => Promise<void>> = [];
        const tx = {
            get: async (ref: any) => ref.get(),
            set: (ref: any, data: any, opts?: any) => ops.push(() => ref.set(data, opts)),
            update: (ref: any, patch: any) => ops.push(() => ref.update(patch)),
            delete: (ref: any) => ops.push(() => ref.delete()),
        };
        const out = await fn(tx);
        for (const op of ops) await op();
        return out;
    };
    (auth as any).verifyIdToken = async (tok: string) => {
        const found = tokens.get(tok);
        if (!found) {
            const e: any = new Error('Invalid token');
            e.code = 'auth/invalid-id-token';
            throw e;
        }
        return found;
    };
    (auth as any).getUserByEmail = async (email: string) => {
        const found = authUsers.get(email.toLowerCase());
        if (!found) {
            const e: any = new Error('User not found');
            e.code = 'auth/user-not-found';
            throw e;
        }
        return found;
    };
    (auth as any).createUser = async (params: { email: string; displayName?: string }) => {
        const rec = {
            uid: `uid_gen_${uidSeq++}`,
            email: params.email.toLowerCase(),
            displayName: params.displayName || 'Worker',
        };
        authUsers.set(rec.email, rec);
        return rec;
    };
    (storage as any).bucket = () => ({
        file: (p: string) => ({
            save: async (buf: Buffer, opts?: any) => {
                storageBlobs.set(p, { buffer: Buffer.from(buf), metadata: opts?.metadata || {} });
            },
            getMetadata: async () => {
                const entry = storageBlobs.get(p);
                if (!entry) throw new Error('Not found');
                return [{ contentType: 'application/pdf', size: entry.buffer.length }];
            },
            download: async () => {
                const entry = storageBlobs.get(p);
                if (!entry) throw new Error('Not found');
                return [entry.buffer];
            },
        }),
    });
    (EmailService as any).sendEmail = async (opts: { to: string; html: string }) => {
        sentEmails.push({ to: opts.to, html: opts.html });
    };
    (AuditLedger as any).record = async (entry: any) => {
        recordedAuditActions.push({ action: entry.action, tenantId: entry.tenantId, details: entry.details });
        return `aud_${recordedAuditActions.length}`;
    };

    try {
        const app = express();
        app.use(express.json());
        app.use('/api/b2b', b2bProjectsRouter);
        app.use('/api/media', mediaRouter);
        app.use('/api/staff', staffRouter);
        const dispatch = createInProcessDispatcher(app);

        // Seed 1: Cuenta PENDING_APPROVAL donde solicitante es ownerId
        getCol('accounts').set('acc-pending', {
            id: 'acc-pending',
            name: 'Postulante Pendiente SpA',
            type: 'BUSINESS',
            classification: 'b2b',
            status: 'PENDING_APPROVAL',
            ownerId: 'uid-pending-owner',
            operationalTopology: 'SINGLE_SITE_INTEGRATED',
        });
        getCol('users').set('uid-pending-owner', {
            uid: 'uid-pending-owner',
            email: 'owner@pendiente.cl',
            role: 'OWNER',
            classification: 'b2b',
            lastActiveAccountId: 'acc-pending',
            memberships: [{ accountId: 'acc-pending', role: 'OWNER', status: 'PENDING_APPROVAL' }],
        });
        tokens.set('tok-pending', {
            uid: 'uid-pending-owner',
            email: 'owner@pendiente.cl',
            email_verified: true,
            role: 'OWNER',
        });

        const pendingRes = await dispatch('/api/b2b/projects', {
            method: 'GET',
            headers: { Authorization: 'Bearer tok-pending', 'X-Active-Account-Id': 'acc-pending' },
        });
        assert.equal(pendingRes.status, 403);
        assert.equal(pendingRes.json?.code, 'ACCOUNT_PENDING_APPROVAL');

        // Seed 2: Cuenta EDU bloqueada en /api/b2b/*
        getCol('accounts').set('acc-edu-01', {
            id: 'acc-edu-01',
            name: 'Universidad Minería CL',
            type: 'EDUCATIONAL',
            classification: 'edu',
            isEduSandbox: true,
            status: 'ACTIVE',
            ownerId: 'uid-edu-student',
        });
        getCol('users').set('uid-edu-student', {
            uid: 'uid-edu-student',
            email: 'alumno@universidad.cl',
            role: 'STUDENT',
            classification: 'edu',
            isEduSandbox: true,
            lastActiveAccountId: 'acc-edu-01',
        });
        tokens.set('tok-edu', {
            uid: 'uid-edu-student',
            email: 'alumno@universidad.cl',
            email_verified: true,
            role: 'STUDENT',
        });

        const eduRes = await dispatch('/api/b2b/projects', {
            method: 'GET',
            headers: { Authorization: 'Bearer tok-edu', 'X-Active-Account-Id': 'acc-edu-01' },
        });
        assert.equal(eduRes.status, 403);
        assert.equal(eduRes.json?.code, 'EDU_SANDBOX_FORBIDDEN');

        // Seed 3: Cuenta B2B CORE_BASE (opermaq: false) + proyecto + miembro activo y miembro suspendido
        getCol('accounts').set('acc-core-base', {
            id: 'acc-core-base',
            name: 'Minera Core Base SpA',
            type: 'BUSINESS',
            classification: 'b2b',
            status: 'ACTIVE',
            ownerId: 'uid-core-owner',
            countryCode: 'CL',
            taxId: '765554443',
            operationalTopology: 'MULTI_SITE_SEGREGATED',
            entitlements: {
                basePackage: 'CORE_BASE',
                addonModules: {
                    opermaq: { active: false },
                    stockpile: { active: false },
                    supply: { active: false },
                },
            },
        });
        getCol('tenants').set('acc-core-base', {
            id: 'acc-core-base',
            company_name: 'Minera Core Base SpA',
            status: 'ACTIVE',
        });
        getCol('accounts/acc-core-base/members').set('uid-core-owner', {
            uid: 'uid-core-owner',
            email: 'admin@corebase.cl',
            role: 'OWNER',
            b2bScope: 'CONTRACTUAL_ADMIN',
            status: 'ACTIVE',
            isOwner: true,
        });
        getCol('users').set('uid-core-owner', {
            uid: 'uid-core-owner',
            email: 'admin@corebase.cl',
            role: 'OWNER',
            classification: 'b2b',
            status: 'ACTIVE',
            lastActiveAccountId: 'acc-core-base',
            memberships: [{ accountId: 'acc-core-base', role: 'OWNER', b2bScope: 'CONTRACTUAL_ADMIN', status: 'ACTIVE' }],
        });
        tokens.set('tok-core-owner', {
            uid: 'uid-core-owner',
            email: 'admin@corebase.cl',
            email_verified: true,
            role: 'OWNER',
        });

        // 3a. Acceso CORE_BASE a /api/media/cas-preflight/:sha256 (sin opermaq -> 200)
        const mediaCoreRes = await dispatch(`/api/media/cas-preflight/${'b'.repeat(64)}?scope=TENANT_PRIVATE`, {
            method: 'GET',
            headers: { Authorization: 'Bearer tok-core-owner', 'X-Active-Account-Id': 'acc-core-base' },
        });
        assert.equal(mediaCoreRes.status, 200, 'Cuenta B2B CORE_BASE sin opermaq debe acceder a /api/media/*');
        assert.equal(mediaCoreRes.json?.exists, false);

        // 3b. Miembro suspendido en accounts/{id}/members/{uid} aunque users.memberships siga ACTIVE -> 403 fail-closed
        getCol('accounts/acc-core-base/members').set('uid-suspended', {
            uid: 'uid-suspended',
            email: 'susp@corebase.cl',
            role: 'ADMIN',
            b2bScope: 'CONTRACTUAL_ADMIN',
            status: 'SUSPENDED',
        });
        getCol('users').set('uid-suspended', {
            uid: 'uid-suspended',
            email: 'susp@corebase.cl',
            role: 'ADMIN',
            classification: 'b2b',
            status: 'ACTIVE',
            memberships: [{ accountId: 'acc-core-base', role: 'ADMIN', status: 'ACTIVE' }],
        });
        tokens.set('tok-suspended', {
            uid: 'uid-suspended',
            email: 'susp@corebase.cl',
            email_verified: true,
            role: 'ADMIN',
        });
        const suspendedB2bRes = await dispatch('/api/b2b/projects', {
            method: 'GET',
            headers: { Authorization: 'Bearer tok-suspended', 'X-Active-Account-Id': 'acc-core-base' },
        });
        assert.equal(suspendedB2bRes.status, 403);
        assert.equal(suspendedB2bRes.json?.code, 'MEMBER_INACTIVE');

        // 4. Deduplicación CAS multi-proyecto (`projectIds[]`)
        const sampleBin = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');
        const digested = {
            buffer: sampleBin,
            sha256: 'c'.repeat(64),
            phashHex: '1234567890abcdef',
            profile: 'PDF_LEGAL_MINING' as const,
            mimeType: 'application/pdf',
            extension: 'pdf',
            originalBytes: sampleBin.length,
            optimizedBytes: sampleBin.length,
            savingsRatio: 0,
            savingsPct: 0,
        };
        const firstCas = await CasStorageService.persistDigestedBinary(digested, {
            scope: 'TENANT_PRIVATE',
            tenantId: 'acc-core-base',
            accessTier: 'PROJECT_SCOPED',
            projectId: 'proj-alpha',
            actorUid: 'uid-core-owner',
            enablePerceptualDedup: false,
        });
        assert.deepEqual(firstCas.projectIds, ['proj-alpha']);

        const secondCas = await CasStorageService.persistDigestedBinary(digested, {
            scope: 'TENANT_PRIVATE',
            tenantId: 'acc-core-base',
            accessTier: 'PROJECT_SCOPED',
            projectId: 'proj-beta',
            actorUid: 'uid-core-owner',
            enablePerceptualDedup: false,
        });
        assert.equal(secondCas.deduplicatedHit, true);
        assert.deepEqual(secondCas.projectIds?.sort(), ['proj-alpha', 'proj-beta']);

        const betaManagerAccess = evaluatePrivateMediaAccess(
            {
                uid: 'mgr-beta',
                tenantId: 'acc-core-base',
                accountTier: 4,
                role: 'OPERATOR',
                b2bScope: 'OPERATIONS_MANAGER',
                assignedProjectIds: ['proj-beta'],
            },
            secondCas
        );
        assert.equal(betaManagerAccess.allowed, true);
        assert.equal(betaManagerAccess.statusCode, 200);

        // 5 & 6. Helper Step-Up OTP para PATCH /api/b2b/account/profile y verificación payloadHash
        const issueStepUpProof = async (actionType: string, payloadObj: Record<string, unknown>) => {
            const hash = computeStepUpPayloadHash(payloadObj);
            const prevLen = sentEmails.length;
            const sendRes = await dispatch('/api/b2b/admin/stepup-otp/send', {
                method: 'POST',
                headers: {
                    Authorization: 'Bearer tok-core-owner',
                    'X-Active-Account-Id': 'acc-core-base',
                },
                body: { tenantId: 'acc-core-base', actionType, payloadHash: hash },
            });
            assert.equal(sendRes.status, 200, `sendStepUpOtp falló: ${sendRes.text}`);
            const html = sentEmails[prevLen]?.html || '';
            const otpMatch = html.match(/>\s*(\d{6})\s*</);
            assert.ok(otpMatch, 'Debe enviarse OTP de 6 dígitos');
            const verifyRes = await dispatch('/api/b2b/admin/stepup-otp/verify', {
                method: 'POST',
                headers: {
                    Authorization: 'Bearer tok-core-owner',
                    'X-Active-Account-Id': 'acc-core-base',
                },
                body: {
                    challengeId: sendRes.json.challengeId,
                    code: otpMatch![1],
                    actionType,
                    payloadHash: hash,
                },
            });
            assert.equal(verifyRes.status, 200);
            return { stepUpProof: verifyRes.json.stepUpProof as string, hash };
        };

        // 6a. Alterar body luego de emitir OTP -> 403 STEPUP_PROOF_CONTEXT_MISMATCH
        const profilePayloadBase = {
            name: 'Minera Core Base Actualizada SpA',
            nombreFantasia: 'Core Base',
            giro: 'Extracción de cobre',
            direccionComercial: 'Av. Balmaceda 100',
            commune: 'Copiapó',
            city: 'Copiapó',
            region: 'Atacama',
            direccionSucursal: '',
            postal_code: '1530000',
            emailComercial: 'contacto@corebase.cl',
            emailTributario: 'dte@corebase.cl',
            email_domain: 'corebase.cl',
            telefonoPrincipal: '+56988887777',
            telefonoSecundario: '',
        };
        const { stepUpProof: tamperedProof } = await issueStepUpProof(
            'ACCOUNT_PROFILE_UPDATE',
            profilePayloadBase
        );
        const tamperedRes = await dispatch('/api/b2b/account/profile', {
            method: 'PATCH',
            headers: {
                Authorization: 'Bearer tok-core-owner',
                'X-Active-Account-Id': 'acc-core-base',
            },
            body: {
                ...profilePayloadBase,
                name: 'Razon Social Alterada Maliciosamente',
                confirmationKeyword: 'ACTUALIZAR',
                stepUpProof: tamperedProof,
            },
        });
        assert.equal(tamperedRes.status, 403);
        assert.equal(tamperedRes.json?.code, 'STEPUP_PROOF_CONTEXT_MISMATCH');

        // 6b. PATCH /api/b2b/account/profile válido -> 200 + accounts + tenants + AuditLedger
        const { stepUpProof: validProfileProof } = await issueStepUpProof(
            'ACCOUNT_PROFILE_UPDATE',
            profilePayloadBase
        );
        const profileOkRes = await dispatch('/api/b2b/account/profile', {
            method: 'PATCH',
            headers: {
                Authorization: 'Bearer tok-core-owner',
                'X-Active-Account-Id': 'acc-core-base',
            },
            body: {
                ...profilePayloadBase,
                confirmationKeyword: 'ACTUALIZAR',
                stepUpProof: validProfileProof,
            },
        });
        assert.equal(profileOkRes.status, 200, `PATCH /account/profile falló: ${profileOkRes.text}`);
        assert.equal(profileOkRes.json?.success, true);
        assert.equal(
            getCol('accounts').get('acc-core-base')?.name,
            'Minera Core Base Actualizada SpA'
        );
        assert.equal(
            getCol('tenants').get('acc-core-base')?.company_name,
            'Minera Core Base Actualizada SpA'
        );
        assert.ok(
            recordedAuditActions.some((a) => a.action === 'B2B_ACCOUNT_PROFILE_UPDATED'),
            'AuditLedger debe registrar B2B_ACCOUNT_PROFILE_UPDATED'
        );

        // 7. FIELD_WORKER sin email queda ACTIVE (no atrapado en PENDING) y sincroniza project_profiles
        getCol('project_profiles').set('proj-alpha', {
            projectId: 'proj-alpha',
            tenantId: 'acc-core-base',
            projectName: 'Faena Alpha',
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'DESIGN_NO_EXPLOITATION',
            assignedMemberIds: [],
        });
        const staffCreateBase = {
            accountId: 'acc-core-base',
            accountName: 'Minera Core Base Actualizada SpA',
            email: '',
            displayName: 'Pedro Terreno Sin Email',
            taxId: '12.345.678-5',
            countryCode: 'CL',
            role: 'OPERATOR',
            b2bScope: 'FIELD_WORKER',
            fieldSpecialization: 'STOCKPILE_FOREMAN',
            assignedProjectIds: ['proj-alpha'],
            allowedModules: { opermaq: false, stockpile: true, supply: false },
            canViewBilling: false,
            phoneE164: '+56976543210',
        };
        const { stepUpProof: staffProof } = await issueStepUpProof('STAFF_MUTATION', staffCreateBase);
        const createFwRes = await dispatch('/api/staff/members', {
            method: 'POST',
            headers: {
                Authorization: 'Bearer tok-core-owner',
                'X-Active-Account-Id': 'acc-core-base',
            },
            body: {
                ...staffCreateBase,
                stepUpProof: staffProof,
            },
        });
        assert.equal(createFwRes.status, 201, `POST /staff/members falló: ${createFwRes.text}`);
        assert.equal(createFwRes.json?.status, 'ACTIVE');
        const fwUid = createFwRes.json?.uid as string;
        const fwMember = getCol('accounts/acc-core-base/members').get(fwUid);
        assert.equal(fwMember?.status, 'ACTIVE');
        assert.equal(fwMember?.isNoEmailFieldWorker, true);
        assert.equal(fwMember?.fieldActivationMode, 'AUTO_ACTIVE_NO_WEB_LOGIN');
        assert.equal(getCol('users').get(fwUid)?.status, 'ACTIVE');
        assert.ok(
            getCol('project_profiles').get('proj-alpha')?.assignedMemberIds?.includes(fwUid),
            'project_profiles.assignedMemberIds debe incluir al FIELD_WORKER asignado'
        );

        // 13. Politica 1 Email = 1 Cuenta en backend: intentar vincular un email ya existente en otra cuenta retorna 409 EMAIL_ALREADY_BOUND_TO_ACCOUNT
        getCol('accounts').set('acc-other-bound', {
            id: 'acc-other-bound',
            name: 'Otra Minera SpA',
            type: 'BUSINESS',
            classification: 'b2b',
            status: 'ACTIVE',
            ownerId: 'uid-bound-elsewhere',
            operationalTopology: 'MULTI_SITE_SEGREGATED',
        });
        getCol('users').set('uid-bound-elsewhere', {
            uid: 'uid-bound-elsewhere',
            email: 'ops.bound@empresa-dos.cl',
            primaryAccountId: 'acc-other-bound',
            memberships: [{ accountId: 'acc-other-bound', role: 'OPERATOR', status: 'ACTIVE' }],
        });
        authUsers.set('ops.bound@empresa-dos.cl', {
            uid: 'uid-bound-elsewhere',
            email: 'ops.bound@empresa-dos.cl',
            displayName: 'Usuario Ya Vinculado',
        });
        const dupEmailRes = await dispatch('/api/staff/members', {
            method: 'POST',
            headers: {
                Authorization: 'Bearer tok-core-owner',
                'X-Active-Account-Id': 'acc-core-base',
            },
            body: {
                accountId: 'acc-core-base',
                accountName: 'Minera Core Base Actualizada SpA',
                email: 'ops.bound@empresa-dos.cl',
                displayName: 'Usuario Ya Vinculado',
                role: 'OPERATOR',
                b2bScope: 'OPERATIONS_MANAGER',
                assignedProjectIds: ['proj-alpha'],
                allowedModules: { opermaq: false, stockpile: false, supply: false },
                canViewBilling: false,
            },
        });
        assert.equal(
            dupEmailRes.status,
            409,
            `Correo ya vinculado a otra cuenta debe retornar 409: ${dupEmailRes.text}`
        );
        assert.equal(dupEmailRes.json?.code, 'EMAIL_ALREADY_BOUND_TO_ACCOUNT');
    } finally {
        (db as any).collection = origCollection;
        (db as any).batch = origBatch;
        (db as any).runTransaction = origRunTx;
        (auth as any).verifyIdToken = origVerifyIdToken;
        (auth as any).getUserByEmail = origGetUserByEmail;
        (auth as any).createUser = origCreateUser;
        (storage as any).bucket = origBucket;
        (EmailService as any).sendEmail = origSendEmail;
        (AuditLedger as any).record = origAuditRecord;
    }
}

function testSingleIdentityUiSegregationAndOpsNaming(): void {
    const repoRoot = path.resolve(__dirname, '../../..');
    assert.equal(
        fs.existsSync(path.join(repoRoot, 'web/src/components/auth/AccountSelector.tsx')),
        false,
        'AccountSelector.tsx debe haberse eliminado'
    );

    const appSrc = fs.readFileSync(path.join(repoRoot, 'web/src/App.tsx'), 'utf8');
    const authCtxSrc = fs.readFileSync(path.join(repoRoot, 'web/src/context/AuthContext.tsx'), 'utf8');
    const layoutSrc = fs.readFileSync(path.join(repoRoot, 'web/src/layouts/ClientLayout.tsx'), 'utf8');
    const staffSrc = fs.readFileSync(path.join(repoRoot, 'src/api/staff.controller.ts'), 'utf8');
    const adminSrc = fs.readFileSync(path.join(repoRoot, 'src/api/admin.controller.ts'), 'utf8');
    const localesSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/locales/coreMiningProjectsLocales.ts'),
        'utf8'
    );

    for (const [label, src] of [
        ['App.tsx', appSrc],
        ['AuthContext.tsx', authCtxSrc],
        ['ClientLayout.tsx', layoutSrc],
    ] as const) {
        assert.equal(/AccountSelector/.test(src), false, `${label} no debe referenciar AccountSelector`);
        assert.equal(/\bswitchAccount\b/.test(src), false, `${label} no debe referenciar switchAccount`);
    }

    assert.equal(appSrc.includes('path="/operacion/equipo"'), true, 'App.tsx debe declarar /operacion/equipo');
    assert.equal(
        staffSrc.includes('assertEmailNotBoundToOtherAccount'),
        true,
        'staff.controller.ts debe invocar assertEmailNotBoundToOtherAccount'
    );
    assert.equal(
        adminSrc.includes('assertEmailNotBoundToOtherAccount'),
        true,
        'admin.controller.ts debe invocar assertEmailNotBoundToOtherAccount'
    );
    assert.equal(localesSrc.includes("scope_OPERATIONS_MANAGER: 'OPERACIONES (WEB MULTI-FAENA)'"), true);
    assert.equal(localesSrc.includes("scope_OPERATIONS_MANAGER: 'OPS LEAD (MULTI-SITE WEB)'"), true);
    assert.equal(localesSrc.includes("scope_OPERATIONS_MANAGER: 'OPERAÇÕES (WEB MULTI-JAZIDA)'"), true);
}

async function runAllTests(): Promise<void> {
    testCorporateEmailPolicy();
    await testStepUpOtpService();
    testMiningProjectsContractsAndDomainRules();
    await testEphemeralTokenizerAndBypassCache();
    testPrivateMediaAccessTierFailClosed();
    await testEvaluateMiningComplianceAlerts();
    await testSecurityHardeningRoutesAndCasMultiProject();
    testSingleIdentityUiSegregationAndOpsNaming();

    console.log(
        '[OK] Fase 1 B2B & Proyectos Mineros (Chile): todas las aserciones de política email corporativo, Step-Up OTP, contratos Zod, tokenizador 6 patrones + bypassCache, ACL media fail-closed, motor evaluateMiningComplianceAlerts y rutas endurecidas pasaron 100%.'
    );
}

void runAllTests()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('[FAIL] Fase 1 B2B & Proyectos Mineros:', err);
        process.exit(1);
    });
