import type { Response, Router } from 'express';
import { db } from '../../config/firebase';
import {
    StepUpOtpSendSchema,
    StepUpOtpVerifySchema,
    UpdateB2BAccountProfilePayloadSchema,
    UpdateCorporateKycPayloadSchema,
    UpgradeTopologySchema,
} from '../../contracts/mining-projects.contracts';
import { AuditLedger } from '../../core/audit-ledger';
import { CasStorageService } from '../../core/media/CasStorageService';
import { MiningLegalDocumentExtractorService } from '../../core/mining/MiningLegalDocumentExtractorService';
import { StepUpOtpService } from '../../core/security/StepUpOtpService';
import {
    aiRateLimiter,
    authRateLimiter,
    extractClientIp,
    mutationRateLimiter,
} from '../../middleware/rateLimiter';
import {
    evaluateCorporateEmailPolicy,
    type CorporateEmailAuditedException,
} from '../../utils/corporateEmailPolicy';
import { validateTaxId } from '../../utils/taxIdValidator';
import {
    buildPassiveModuleSnapshot,
    computeCanonicalRequestStepUpHash,
    ExtractKycDocumentRouteSchema,
    requireContractualAdmin,
    requireStepUpActorAccess,
    resolveEffectiveManagerUid,
    sendSafePdfExtractionError,
    type B2BScopedRequest,
} from './project-context';

/**
 * Rutas de Step-Up OTP, Perfil Corporativo B2B, KYC Nivel 1 y conversión de topología.
 */
export function registerAccountKycRoutes(router: Router): void {
    // ═══════════════════════════════════════════════════════════════════════════════
    // 1. STEP-UP OTP 6 DÍGITOS ADMIN B2B
    // ═══════════════════════════════════════════════════════════════════════════════

    router.post(
        '/admin/stepup-otp/send',
        requireStepUpActorAccess,
        authRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const parsed = StepUpOtpSendSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Parámetros Step-Up OTP inválidos.',
                        details: parsed.error.format(),
                    });
                }

                if (!ctx.email) {
                    return res.status(400).json({
                        error: 'La cuenta administrativa requiere email corporativo verificado para Step-Up OTP.',
                    });
                }

                const result = await StepUpOtpService.sendChallenge({
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: parsed.data.actionType,
                    payloadHash: parsed.data.payloadHash,
                    ipAddress: extractClientIp(req),
                    channel: 'WEB',
                });

                return res.status(200).json({
                    success: true,
                    ...result,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error enviando código Step-Up OTP.' });
            }
        }
    );

    router.post(
        '/admin/stepup-otp/verify',
        requireStepUpActorAccess,
        authRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const parsed = StepUpOtpVerifySchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Parámetros de verificación Step-Up OTP inválidos.',
                        details: parsed.error.format(),
                    });
                }

                const result = await StepUpOtpService.verifyChallenge({
                    challengeId: parsed.data.challengeId,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    code: parsed.data.code,
                    actionType: parsed.data.actionType,
                    payloadHash: parsed.data.payloadHash,
                    ipAddress: extractClientIp(req),
                    channel: 'WEB',
                });

                if (!result.ok) {
                    return res.status(result.status).json({
                        error: result.error,
                        code: result.errorCode,
                    });
                }

                return res.status(200).json({
                    success: true,
                    challengeId: result.challengeId,
                    stepUpProof: result.stepUpProof,
                    proofExpiresInSeconds: result.proofExpiresInSeconds,
                    verifiedAt: result.verifiedAt,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error verificando código Step-Up OTP.' });
            }
        }
    );

    // ═══════════════════════════════════════════════════════════════════════════════
    // 2. PERFIL CORPORATIVO B2B, KYC NIVEL 1 Y TOPOLOGÍA 1 ➔ >1 FAENA
    // ═══════════════════════════════════════════════════════════════════════════════

    router.patch(
        '/account/profile',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const parsed = UpdateB2BAccountProfilePayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload de perfil corporativo B2B inválido.',
                        details: parsed.error.format(),
                    });
                }

                const hashCheck = computeCanonicalRequestStepUpHash(req);
                if (!hashCheck.ok) {
                    return res.status(hashCheck.status).json({
                        error: hashCheck.error,
                        code: hashCheck.errorCode,
                    });
                }

                const payload = parsed.data;
                const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                    stepUpProof: payload.stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'ACCOUNT_PROFILE_UPDATE',
                    payloadHash: hashCheck.payloadHash,
                    ipAddress: extractClientIp(req),
                    channel: 'WEB',
                });
                if (!stepUpRes.ok) {
                    return res.status(stepUpRes.status).json({
                        error: stepUpRes.error,
                        code: stepUpRes.errorCode,
                    });
                }

                const nowIso = new Date().toISOString();
                const normalizedDomain = payload.email_domain.trim().toLowerCase();
                const accountPatch: Record<string, any> = {
                    name: payload.name,
                    legalName: payload.name,
                    nombreFantasia: payload.nombreFantasia,
                    tradeName: payload.nombreFantasia,
                    giro: payload.giro,
                    direccionComercial: payload.direccionComercial,
                    commune: payload.commune,
                    city: payload.city,
                    region: payload.region,
                    direccionSucursal: payload.direccionSucursal,
                    postal_code: payload.postal_code,
                    emailComercial: payload.emailComercial,
                    emailTributario: payload.emailTributario,
                    email_domain: normalizedDomain,
                    telefonoPrincipal: payload.telefonoPrincipal,
                    telefonoSecundario: payload.telefonoSecundario,
                    updatedAt: nowIso,
                    updatedByUid: ctx.uid,
                    lastProfileStepUpChallengeId: stepUpRes.stepUpChallengeId,
                };

                if (payload.geoFix !== undefined) {
                    accountPatch.geoFix = payload.geoFix;
                }
                if (payload.logoCleared || payload.corporateLogo === null) {
                    accountPatch.corporateLogo = null;
                    accountPatch.coBrandingLogoUrl = null;
                } else if (payload.corporateLogo) {
                    accountPatch.corporateLogo = payload.corporateLogo;
                    accountPatch.coBrandingLogoUrl = payload.corporateLogo.downloadUrl;
                }

                const accountRef = db.collection('accounts').doc(ctx.tenantId);
                const tenantRef = db.collection('tenants').doc(ctx.tenantId);

                await db.runTransaction(async (tx) => {
                    const tenantSnap = await tx.get(tenantRef);
                    tx.set(accountRef, accountPatch, { merge: true });
                    if (tenantSnap.exists) {
                        tx.update(tenantRef, {
                            company_name: payload.name,
                            updatedAt: nowIso,
                        });
                    } else {
                        tx.set(
                            tenantRef,
                            {
                                company_name: payload.name,
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        );
                    }
                });

                await AuditLedger.record({
                    tenantId: ctx.tenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_ACCOUNT_PROFILE_UPDATED',
                    module: 'b2b-core',
                    targetEntity: `accounts/${ctx.tenantId}`,
                    details: {
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        fieldsUpdated: Object.keys(accountPatch),
                        hasGeoFix: Boolean(payload.geoFix),
                        hasLogo: Boolean(payload.corporateLogo),
                        logoCleared: Boolean(payload.logoCleared),
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    account: {
                        id: ctx.tenantId,
                        ...accountPatch,
                    },
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({
                    error: err?.message || 'Error actualizando perfil corporativo B2B.',
                });
            }
        }
    );

    router.get(
        '/account/kyc',
        requireContractualAdmin,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const kycSnap = await db
                    .collection('accounts')
                    .doc(ctx.tenantId)
                    .collection('legal_private')
                    .doc('kyc')
                    .get();

                const kyc = kycSnap.exists ? kycSnap.data() || null : null;

                return res.status(200).json({
                    success: true,
                    accountId: ctx.tenantId,
                    operationalTopology: ctx.operationalTopology,
                    maxSites: ctx.maxSites,
                    account: {
                        legalName: ctx.accountData.legalName || ctx.accountData.companyName || '',
                        tradeName: ctx.accountData.tradeName || '',
                        taxId: ctx.accountData.taxId || ctx.accountData.rut || '',
                        countryCode: ctx.accountData.countryCode || 'CL',
                        siiActivityCodes: Array.isArray(ctx.accountData.siiActivityCodes)
                            ? ctx.accountData.siiActivityCodes
                            : [],
                        dpaVersion: ctx.accountData.dpaVersion || null,
                        dpaAcceptedAt: ctx.accountData.dpaAcceptedAt || null,
                        kycLevel1Completed: Boolean(kycSnap.exists),
                    },
                    kyc,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error consultando KYC corporativo.' });
            }
        }
    );

    router.patch(
        '/account/kyc',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const parsed = UpdateCorporateKycPayloadSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Payload KYC Nivel 1 inválido.',
                        details: parsed.error.format(),
                    });
                }

                const { stepUpProof, kyc } = parsed.data;

                const repRutCheck = validateTaxId(kyc.legalRepresentative.taxId, 'CL');
                if (!repRutCheck.valid) {
                    return res.status(400).json({
                        error: repRutCheck.reason || 'RUT del Representante Legal inválido (Módulo-11).',
                        code: 'INVALID_REPRESENTATIVE_RUT',
                    });
                }

                const auditedException: CorporateEmailAuditedException | null =
                    ctx.accountData.corporateEmailException &&
                    typeof ctx.accountData.corporateEmailException === 'object'
                        ? (ctx.accountData.corporateEmailException as CorporateEmailAuditedException)
                        : null;
                const emailPolicy = evaluateCorporateEmailPolicy(kyc.commercialContact.corporateEmail, {
                    auditedException,
                });
                if (!emailPolicy.allowed) {
                    return res.status(400).json({
                        error: emailPolicy.reason || 'El correo de contacto comercial debe ser corporativo.',
                        code: emailPolicy.code || 'PERSONAL_EMAIL_FORBIDDEN',
                    });
                }

                const hashCheck = computeCanonicalRequestStepUpHash(req);
                if (!hashCheck.ok) {
                    return res.status(hashCheck.status).json({
                        error: hashCheck.error,
                        code: hashCheck.errorCode,
                    });
                }

                const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                    stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'KYC_UPDATE',
                    payloadHash: hashCheck.payloadHash,
                    ipAddress: extractClientIp(req),
                    channel: 'WEB',
                });
                if (!stepUpRes.ok) {
                    return res.status(stepUpRes.status).json({
                        error: stepUpRes.error,
                        code: stepUpRes.errorCode,
                    });
                }

                const nowIso = new Date().toISOString();
                const kycRecord = {
                    ...kyc,
                    accountId: ctx.tenantId,
                    countryCode: 'CL' as const,
                    legalRepresentative: {
                        ...kyc.legalRepresentative,
                        taxId: repRutCheck.formatted,
                    },
                    commercialContact: {
                        ...kyc.commercialContact,
                        corporateEmail: emailPolicy.normalizedEmail,
                    },
                    updatedAt: nowIso,
                    updatedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                };

                const batch = db.batch();
                const kycRef = db
                    .collection('accounts')
                    .doc(ctx.tenantId)
                    .collection('legal_private')
                    .doc('kyc');
                const accountRef = db.collection('accounts').doc(ctx.tenantId);

                batch.set(kycRef, kycRecord, { merge: true });
                batch.set(
                    accountRef,
                    {
                        ...(kyc.legalName ? { legalName: kyc.legalName } : {}),
                        ...(kyc.tradeName !== undefined ? { tradeName: kyc.tradeName } : {}),
                        ...(Array.isArray(kyc.siiActivityCodes) && kyc.siiActivityCodes.length > 0
                            ? { siiActivityCodes: kyc.siiActivityCodes }
                            : {}),
                        kycLevel1Completed: true,
                        kycUpdatedAt: nowIso,
                        updatedAt: nowIso,
                    },
                    { merge: true }
                );
                await batch.commit();

                await AuditLedger.record({
                    tenantId: ctx.tenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_KYC_LEVEL1_UPDATED',
                    module: 'b2b-core',
                    targetEntity: `accounts/${ctx.tenantId}/legal_private/kyc`,
                    details: {
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                        powerRegistryType: kyc.legalRepresentative.powerRegistryType,
                        hasSiiFolderCas: Boolean(kyc.siiFolderCasSha256),
                        hasPowerDocCas: Boolean(kyc.legalRepresentative.powerDocCasSha256),
                        kycStatus: kycRecord.kycStatus,
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    kyc: kycRecord,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error actualizando KYC Nivel 1.' });
            }
        }
    );

    router.post(
        '/account/kyc/extract',
        requireContractualAdmin,
        aiRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const parsed = ExtractKycDocumentRouteSchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Parámetros de extracción KYC inválidos.',
                        details: parsed.error.format(),
                    });
                }

                const {
                    casSha256,
                    originalFilename,
                    originalBytes,
                    optimizedBytes,
                    savingsPct,
                    hintCategory,
                    forceReextract,
                } = parsed.data;

                const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(casSha256, {
                    scope: 'TENANT_PRIVATE',
                    tenantId: ctx.tenantId,
                });
                if (!registryEntry) {
                    return res.status(404).json({
                        error: 'Documento PDF no encontrado en el espacio privado de la cuenta.',
                        code: 'CAS_DOCUMENT_NOT_FOUND',
                    });
                }

                const blob = await CasStorageService.readCasBlob(registryEntry.storagePath, {
                    scope: 'TENANT_PRIVATE',
                    tenantId: ctx.tenantId,
                });
                if (!blob || !blob.buffer.length) {
                    return res.status(404).json({ error: 'Archivo PDF no disponible para procesamiento.' });
                }

                const extraction = await MiningLegalDocumentExtractorService.extractFromPdfBuffer(
                    blob.buffer,
                    {
                        db,
                        tenantId: ctx.tenantId,
                        accountTaxId: ctx.accountData.taxId || ctx.accountData.rut || null,
                        casSha256,
                        originalFilename: originalFilename || registryEntry.originalFilename,
                        originalBytes: originalBytes ?? registryEntry.originalBytes,
                        optimizedBytes: optimizedBytes ?? registryEntry.optimizedBytes,
                        savingsPct: savingsPct ?? registryEntry.savingsPct ?? 0,
                        accessTier: 'CONTRACTUAL_PRIVATE',
                        hintCategory: hintCategory || 'CARPETA_SII',
                        forceReextract: Boolean(forceReextract),
                    }
                );

                return res.status(200).json({
                    success: true,
                    extraction,
                });
            } catch (err: any) {
                return sendSafePdfExtractionError(res, 'account/kyc/extract', err);
            }
        }
    );

    router.post(
        '/account/upgrade-topology',
        requireContractualAdmin,
        mutationRateLimiter,
        async (req: B2BScopedRequest, res: Response) => {
            try {
                const ctx = req.b2bContext!;
                const parsed = UpgradeTopologySchema.safeParse(req.body || {});
                if (!parsed.success) {
                    return res.status(400).json({
                        error: 'Parámetros de conversión de topología inválidos.',
                        details: parsed.error.format(),
                    });
                }

                const {
                    targetTopology,
                    designatedManagerUid,
                    designatedManagerEmail,
                    designatedManagerName,
                    stepUpProof,
                } = parsed.data;

                if (designatedManagerEmail) {
                    const auditedException: CorporateEmailAuditedException | null =
                        ctx.accountData.corporateEmailException &&
                        typeof ctx.accountData.corporateEmailException === 'object'
                            ? (ctx.accountData.corporateEmailException as CorporateEmailAuditedException)
                            : null;
                    const emailPolicy = evaluateCorporateEmailPolicy(designatedManagerEmail, {
                        auditedException,
                    });
                    if (!emailPolicy.allowed) {
                        return res.status(400).json({
                            error:
                                emailPolicy.reason ||
                                'El Gerente Operativo designado requiere email corporativo registrado.',
                            code: emailPolicy.code || 'PERSONAL_EMAIL_FORBIDDEN',
                        });
                    }
                }

                if (designatedManagerUid && designatedManagerUid === ctx.uid) {
                    return res.status(400).json({
                        error: 'En MULTI_SITE_SEGREGATED la cuenta Gerente Operativo debe ser independiente del Administrador Contractual B2B.',
                        code: 'SEGREGATION_CONFLICT',
                    });
                }

                const hashCheck = computeCanonicalRequestStepUpHash(req);
                if (!hashCheck.ok) {
                    return res.status(hashCheck.status).json({
                        error: hashCheck.error,
                        code: hashCheck.errorCode,
                    });
                }

                const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                    stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'TOPOLOGY_UPGRADE',
                    payloadHash: hashCheck.payloadHash,
                    ipAddress: extractClientIp(req),
                    channel: 'WEB',
                });
                if (!stepUpRes.ok) {
                    return res.status(stepUpRes.status).json({
                        error: stepUpRes.error,
                        code: stepUpRes.errorCode,
                    });
                }

                const nowIso = new Date().toISOString();
                const nextMaxSites = Math.max(ctx.maxSites, 10);

                const projectsSnap = await db
                    .collection('project_profiles')
                    .where('tenantId', '==', ctx.tenantId)
                    .get();
                const existingProjectIds = projectsSnap.docs.map((d) => d.id);

                await db.runTransaction(async (tx) => {
                    const accountRef = db.collection('accounts').doc(ctx.tenantId);
                    const adminMemberRef = accountRef.collection('members').doc(ctx.uid);
                    const designatedMemberRef = designatedManagerUid
                        ? accountRef.collection('members').doc(designatedManagerUid)
                        : null;
                    const designatedUserRef = designatedManagerUid
                        ? db.collection('users').doc(designatedManagerUid)
                        : null;

                    const adminMemberSnap = await tx.get(adminMemberRef);
                    const designatedMemberSnap = designatedMemberRef
                        ? await tx.get(designatedMemberRef)
                        : null;
                    const designatedUserSnap = designatedUserRef
                        ? await tx.get(designatedUserRef)
                        : null;

                    tx.set(
                        accountRef,
                        {
                            operationalTopology: targetTopology,
                            maxSites: nextMaxSites,
                            topologyUpgradedAt: nowIso,
                            topologyUpgradedByUid: ctx.uid,
                            updatedAt: nowIso,
                        },
                        { merge: true }
                    );

                    if (adminMemberSnap.exists) {
                        tx.set(
                            adminMemberRef,
                            {
                                b2bScope: 'CONTRACTUAL_ADMIN',
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        );
                    }

                    if (designatedMemberRef && designatedMemberSnap?.exists && designatedManagerUid) {
                        const prevAssigned = Array.isArray(designatedMemberSnap.data()?.assignedProjectIds)
                            ? designatedMemberSnap.data()!.assignedProjectIds
                            : [];
                        const mergedAssigned = Array.from(new Set([...prevAssigned, ...existingProjectIds]));
                        tx.set(
                            designatedMemberRef,
                            {
                                b2bScope: 'OPERATIONS_MANAGER',
                                assignedProjectIds: mergedAssigned,
                                ...(designatedManagerName ? { displayName: designatedManagerName } : {}),
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        );

                        if (designatedUserRef && designatedUserSnap?.exists) {
                            const uData = designatedUserSnap.data() || {};
                            const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                            const updatedMemberships = memberships.map((m: any) =>
                                m?.accountId === ctx.tenantId
                                    ? {
                                          ...m,
                                          b2bScope: 'OPERATIONS_MANAGER',
                                          operationalTopology: targetTopology,
                                          assignedProjectIds: mergedAssigned,
                                          updatedAt: Date.now(),
                                      }
                                    : m
                            );
                            tx.update(designatedUserRef, {
                                memberships: updatedMemberships,
                                updatedAt: Date.now(),
                            });
                        }

                        for (const projDoc of projectsSnap.docs) {
                            const pData = projDoc.data() || {};
                            if (!pData.primaryManagerUid || pData.primaryManagerUid === ctx.uid) {
                                const prevMembers = Array.isArray(pData.assignedMemberIds)
                                    ? (pData.assignedMemberIds as string[])
                                    : [];
                                const nextAssignedMembers = Array.from(
                                    new Set([...prevMembers, designatedManagerUid])
                                );
                                const nextEffective = resolveEffectiveManagerUid({
                                    primaryManagerUid: designatedManagerUid,
                                    actingManagerUid: pData.actingManagerUid,
                                    actingValidUntil: pData.actingValidUntil,
                                });
                                const nextSnapshot = buildPassiveModuleSnapshot({
                                    projectId: projDoc.id,
                                    tenantId: ctx.tenantId,
                                    projectName: String(pData.projectName || projDoc.id),
                                    operationalStatus: pData.operationalStatus || 'ACTIVE',
                                    regulatoryStage: pData.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                                    sernageomin: pData.sernageomin,
                                    primaryManagerUid: designatedManagerUid,
                                    actingManagerUid: pData.actingManagerUid,
                                    effectiveManagerUid: nextEffective,
                                    assignedMemberIds: nextAssignedMembers,
                                });
                                tx.set(
                                    projDoc.ref,
                                    {
                                        primaryManagerUid: designatedManagerUid,
                                        effectiveManagerUid: nextEffective,
                                        assignedMemberIds: nextAssignedMembers,
                                        passiveModuleSnapshot: nextSnapshot,
                                        updatedAt: nowIso,
                                    },
                                    { merge: true }
                                );
                            }
                        }
                    }
                });

                await AuditLedger.record({
                    tenantId: ctx.tenantId,
                    actorUid: ctx.uid,
                    actorEmail: ctx.email,
                    action: 'B2B_TOPOLOGY_UPGRADED',
                    module: 'b2b-core',
                    targetEntity: `accounts/${ctx.tenantId}`,
                    details: {
                        previousTopology: ctx.operationalTopology,
                        targetTopology,
                        nextMaxSites,
                        designatedManagerUid: designatedManagerUid || null,
                        stepUpChallengeId: stepUpRes.stepUpChallengeId,
                        channel: 'WEB',
                    },
                    ipAddress: extractClientIp(req),
                });

                return res.status(200).json({
                    success: true,
                    operationalTopology: targetTopology,
                    maxSites: nextMaxSites,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                });
            } catch (err: any) {
                return res.status(500).json({ error: err?.message || 'Error convirtiendo topología operacional.' });
            }
        }
    );
}
