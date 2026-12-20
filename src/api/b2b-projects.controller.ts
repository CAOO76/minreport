import crypto from 'crypto';
import multer from 'multer';
import { z } from 'zod';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { db } from '../config/firebase';
import { env } from '../config/env';
import type { CanonicalGeoFix } from '../contracts/geo.contracts';
import {
    AssignProjectManagerSchema,
    CommitHitlDocumentPayloadSchema,
    ComplianceAlertSchema,
    computeEffectiveLegalExpiryDate,
    CreateDraftProjectPayloadSchema,
    CreateMiningProjectPayloadSchema,
    CreateSiteGisFeaturePayloadSchema,
    DeleteSiteGisFeaturePayloadSchema,
    DynamicContractDigestSchema,
    EnamiPadronDocumentSchema,
    EnamiPadronStatusSchema,
    EnamiReadinessReportSchema,
    evaluateMiningTenureFlags,
    ExploitationTitleTypeSchema,
    ExtractDocumentPreviewPayloadSchema,
    ExtractedProjectMediaSchema,
    ExtractProjectDocumentPayloadSchema,
    GeoCandidateSchema,
    InstrumentDigestSchema,
    isCriticalSiteGisFeature,
    KmzGeometrySummarySchema,
    MiningProjectProfileSchema,
    MiningTenureSchema,
    OfftakeSummarySchema,
    OnboardingAuditPayloadSchema,
    OwnershipMatchResultSchema,
    PassiveModuleSnapshotSchema,
    PillarExtractionRecordSchema,
    ProjectOnboardingCommitPayloadSchema,
    RegulatoryStageSchema,
    ReprocessCasResponseSchema,
    SernageominMetadataSchema,
    SiteGisFeatureSchema,
    StepUpOtpSendSchema,
    StepUpOtpVerifySchema,
    ThirdPartyContractTypeSchema,
    ThirdPartyMiningContractSchema,
    UpdateB2BAccountProfilePayloadSchema,
    UpdateCorporateKycPayloadSchema,
    UpdateMiningProjectPayloadSchema,
    UpdateSiteGisFeaturePayloadSchema,
    UpgradeTopologySchema,
    UpsertMiningTenurePayloadSchema,
    type B2BScope,
    type ClarificationResolutionStatus,
    type DocumentSlotHint,
    type DynamicContractFact,
    type EnamiPadronDocument,
    type EnamiPadronDocumentCategory,
    type EnamiReadinessItem,
    type ExpiryBasis,
    type ExtractedProjectMedia,
    type GeoCandidate,
    type InstrumentCategory,
    type InstrumentDigest,
    type KmzGeometrySummary,
    type MiningDocumentCategory,
    type MiningProjectProfile,
    type MiningTenure,
    type OfftakeSummary,
    type OnboardingTenureInput,
    type OperationalTopology,
    type OwnershipEntityKind,
    type OwnershipMatchResult,
    type PillarExtractionRecord,
    type ProjectInstrumentSummary,
    type ProjectOwnershipSummary,
    type RegulatoryStage,
    type ReprocessCasDocumentOutcome,
    type SernageominMetadata,
    type SiteGisFeature,
    type SiteGisFeatureKind,
    type SiteGisMetrics,
    type SiteGisVertex,
    type ThirdPartyMiningContract,
} from '../contracts/mining-projects.contracts';
import { evaluatePilotExpiration } from '../contracts/session.contracts';
import { AuditLedger } from '../core/audit-ledger';
import { generateSiteKmzBuffer, parseKmzOrKmlBuffer } from '../core/geo/kmzProcessor';
import {
    parseUtmStringToWgs84,
    resolveSiteCoordinates,
    SiteGeoIntelligenceService,
} from '../core/geo/SiteGeoIntelligenceService';
import {
    formatHistoryAsCsv,
    SiteEnvironmentalOperationsService,
} from '../core/geo/SiteEnvironmentalOperationsService';
import {
    formatFuelReportAsCsv,
    SiteFuelPricesService,
} from '../core/geo/SiteFuelPricesService';
import {
    buildCanonicalGeoFix,
    parseChileanUtmString,
    utmToWgs84WithDatum,
    wgs84ToUtm,
    type ChileanGeodeticDatum,
} from '../core/geo/wgs84UtmProjection';
import {
    computePolygonMetrics,
    computePolylineMetrics,
    decodeEncodedPolylineLatLng,
    generateBlastRadiusRing,
    RAMP_ALERT_GRADE_PCT,
    RAMP_CRITICAL_ALERT_GRADE_PCT,
    SLOPE_ALERT_DEG,
} from '../core/geo/gisMeasurementKernel';
import { CasStorageService } from '../core/media/CasStorageService';
import { MediaDigestorServer } from '../core/media/MediaDigestorServer';
import { deriveInstrumentExpiryDate } from '../core/mining/ChileanLegalDateParser';
import {
    evaluateProjectComplianceAlerts,
    MiningComplianceAlertsEngine,
    suggestClarificationDocumentForAlert,
} from '../core/mining/MiningComplianceAlertsEngine';
import {
    evaluateCdvFreshnessStatus,
    MiningLegalDocumentExtractorService,
} from '../core/mining/MiningLegalDocumentExtractorService';
import { ProjectConsolidationEngine } from '../core/mining/ProjectConsolidationEngine';
import {
    isPrivateEconomicFact,
    isPrivateEconomicSection,
    isPrivateEconomicText,
} from '../core/mining/pillars/privacy';
import {
    parseChileanUtmFlexible,
    sanitizeUtmVerticesArray,
} from '../core/mining/pillars/shared';
import { computeStepUpPayloadHash, StepUpOtpService } from '../core/security/StepUpOtpService';
import { requireAuth } from '../middleware/auth';
import {
    aiRateLimiter,
    authRateLimiter,
    extractClientIp,
    mutationRateLimiter,
} from '../middleware/rateLimiter';
import {
    evaluateCorporateEmailPolicy,
    type CorporateEmailAuditedException,
} from '../utils/corporateEmailPolicy';
import { validateTaxId } from '../utils/taxIdValidator';

/**
 * CONTROLADOR SOBERANO B2B CHILE & PROYECTOS MINEROS (`/api/b2b/*`)
 *
 * Implementa Fase 1 — MVP Registro B2B y Proyectos Mineros (Chile):
 * - Step-Up OTP 6 dígitos por email (`admin_stepup_otp_challenges`) + HITL `"ACTUALIZAR"` + `AuditLedger`.
 * - KYC Nivel 1 aislado server-authoritative en `accounts/{accountId}/legal_private/kyc`.
 * - Topología `SINGLE_SITE_INTEGRATED` (bloqueo 2ª faena) vs `MULTI_SITE_SEGREGATED` (conversión guiada).
 * - Registro legal de faenas (`project_profiles`), propiedad minera (`mining_tenures`), extracción IA
 *   sobre CAS (`MiningLegalDocumentExtractorService`), commit HITL 1 a 1 (`legal_documents`,
 *   `commercial_offtake_digests`, `legal_private`, `compliance_alerts`).
 * - Asignación atómica 1:N de Gerente Operativo Titular/Suplente (`runTransaction`) + Interfaz Única Multi-Faena.
 * - Expediente Cruzado Automático ENAMI (`enami-readiness`) y alertas de cumplimiento.
 */

const b2bProjectsRouter = Router();

const kmzUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 25 * 1024 * 1024, // 25 MB máximo para .kmz/.kml
    },
});

const CORPORATE_NAME_STOPWORDS = new Set([
    'sociedad',
    'soc',
    'compania',
    'cia',
    'minera',
    'empresa',
    'spa',
    'ltda',
    'limitada',
    'sa',
    's',
    'a',
    'eirl',
    'slm',
    'contractual',
    'legal',
    'inversiones',
    'servicios',
    'de',
    'del',
    'la',
    'el',
    'los',
    'las',
    'y',
]);

function normalizeLegalEntityName(raw?: string | null): string {
    return String(raw || '')
        .trim()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractCoreEntityTokens(raw?: string | null): string[] {
    return normalizeLegalEntityName(raw)
        .split(' ')
        .filter((t) => t.length >= 2 && !CORPORATE_NAME_STOPWORDS.has(t));
}

function sendSafePdfExtractionError(res: Response, contextLabel: string, err: any) {
    console.error(`[B2B-PROJECTS] ${contextLabel} error:`, err);
    const rawMessage = String(err?.message || '').trim();
    const isZodError =
        err?.name === 'ZodError' ||
        Array.isArray(err?.issues) ||
        rawMessage.startsWith('[');
    if (isZodError) {
        return res.status(422).json({
            error: 'No fue posible interpretar los datos del documento PDF. Verifique el archivo e intente nuevamente.',
            code: 'PDF_EXTRACTION_UNREADABLE',
        });
    }
    const status =
        typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
            ? err.statusCode
            : 500;
    return res.status(status).json({
        error: 'No fue posible procesar el documento PDF.',
        code: 'PDF_EXTRACTION_FAILED',
    });
}

function detectOwnershipEntityKind(accountTaxIdNormalized?: string | null, accountData?: Record<string, any>): OwnershipEntityKind {
    const rawType = String(accountData?.entityKind || accountData?.entityType || '').trim().toUpperCase();
    if (rawType === 'NATURAL_PERSON_WITH_GIRO' || rawType === 'NATURAL_PERSON') {
        return 'NATURAL_PERSON_WITH_GIRO';
    }
    const clean = String(accountTaxIdNormalized || '').replace(/[^0-9]/g, '');
    if (clean.length >= 7) {
        const bodyDigits = Number(clean.slice(0, -1));
        if (Number.isFinite(bodyDigits) && bodyDigits > 0 && bodyDigits < 50_000_000) {
            return 'NATURAL_PERSON_WITH_GIRO';
        }
    }
    return 'LEGAL_ENTITY';
}

/**
 * Cruce determinista de titularidad CDV vs Cuenta B2B (Empresa o Persona Natural con Giro):
 * - Nivel 1: Coincidencia exacta de RUT Módulo-11.
 * - Nivel 2: Coincidencia de razón social / nombre completo normalizado cuando el CDV no imprime RUT.
 */
export function resolveTenureOwnershipMatch(
    accountData: Record<string, any> | null | undefined,
    kycData: Record<string, any> | null | undefined,
    extractedCdv: {
        registeredOwnerName?: string | null;
        registeredOwnerTaxId?: string | null;
    } | null | undefined
): OwnershipMatchResult {
    const acc = accountData || {};
    const kyc = kycData || {};
    const cdvOwnerName = String(extractedCdv?.registeredOwnerName || '').trim();
    const cdvOwnerTaxRaw = String(extractedCdv?.registeredOwnerTaxId || '').trim();

    const accountTaxRaw = String(acc.taxId || acc.rut || kyc.taxId || '').trim();
    const accountRutCheck = accountTaxRaw ? validateTaxId(accountTaxRaw, 'CL') : null;
    const accountTaxNorm = accountRutCheck?.normalized || accountTaxRaw.replace(/[\s.-]/g, '').toUpperCase();
    const entityKind = detectOwnershipEntityKind(accountTaxNorm, acc);

    const candidateAccountRuts = new Set<string>();
    if (accountTaxNorm) candidateAccountRuts.add(accountTaxNorm);
    if (kyc.taxId) {
        const kChk = validateTaxId(String(kyc.taxId), 'CL');
        if (kChk.normalized) candidateAccountRuts.add(kChk.normalized);
    }
    if (entityKind === 'NATURAL_PERSON_WITH_GIRO' && kyc.legalRepresentative?.taxId) {
        const repChk = validateTaxId(String(kyc.legalRepresentative.taxId), 'CL');
        if (repChk.normalized) candidateAccountRuts.add(repChk.normalized);
    }

    // Nivel 1: Cruce exacto por RUT Módulo-11
    if (cdvOwnerTaxRaw) {
        const cdvRutCheck = validateTaxId(cdvOwnerTaxRaw, 'CL');
        const cdvTaxNorm = cdvRutCheck.normalized || cdvOwnerTaxRaw.replace(/[\s.-]/g, '').toUpperCase();
        if (cdvTaxNorm && candidateAccountRuts.has(cdvTaxNorm)) {
            return OwnershipMatchResultSchema.parse({
                status: 'OWNED_AUTO_MATCHED',
                requiresThirdPartyDocument: false,
                entityKind,
                matchedOwnerName: cdvOwnerName || String(acc.legalName || acc.name || '').trim() || null,
                matchedOwnerTaxId: cdvRutCheck.formatted || cdvOwnerTaxRaw,
                matchReason: 'Coincidencia exacta de RUT Módulo-11 entre titular del CDV y cuenta B2B.',
            });
        }
        // Si el CDV trae RUT explícito y NO coincide con ningún RUT de la cuenta → Tercero obligatorio
        if (cdvTaxNorm && candidateAccountRuts.size > 0) {
            return OwnershipMatchResultSchema.parse({
                status: 'THIRD_PARTY_REQUIRED',
                requiresThirdPartyDocument: true,
                entityKind,
                matchedOwnerName: cdvOwnerName || null,
                matchedOwnerTaxId: cdvRutCheck.formatted || cdvOwnerTaxRaw,
                matchReason: 'El RUT del titular inscrito en el CDV difiere del RUT de la cuenta B2B.',
            });
        }
    }

    // Nivel 2: Cruce por razón social / nombre completo normalizado (cuando el CDV no imprime RUT)
    if (cdvOwnerName) {
        const cdvNorm = normalizeLegalEntityName(cdvOwnerName);
        const cdvCoreTokens = extractCoreEntityTokens(cdvOwnerName);
        const accountNameCandidates = [
            acc.legalName,
            acc.name,
            acc.companyName,
            acc.tradeName,
            acc.nombreFantasia,
            kyc.legalName,
            kyc.tradeName,
            ...(entityKind === 'NATURAL_PERSON_WITH_GIRO' ? [kyc.legalRepresentative?.fullName] : []),
        ]
            .map((v) => String(v || '').trim())
            .filter((v) => v.length >= 2);

        for (const cand of accountNameCandidates) {
            const candNorm = normalizeLegalEntityName(cand);
            if (!candNorm) continue;
            if (candNorm === cdvNorm) {
                return OwnershipMatchResultSchema.parse({
                    status: 'OWNED_NAME_MATCH_CONFIRM',
                    requiresThirdPartyDocument: false,
                    entityKind,
                    matchedOwnerName: cdvOwnerName,
                    matchedOwnerTaxId: accountRutCheck?.formatted || accountTaxRaw || null,
                    matchReason:
                        'Coincidencia exacta de razón social/nombre entre CDV (sin RUT impreso) y cuenta B2B.',
                });
            }
            const candCore = extractCoreEntityTokens(cand);
            if (cdvCoreTokens.length >= 2 && candCore.length >= 2) {
                const candSet = new Set(candCore);
                const overlap = cdvCoreTokens.filter((t) => candSet.has(t)).length;
                const ratio = overlap / Math.max(cdvCoreTokens.length, candCore.length);
                if (ratio >= 0.85) {
                    return OwnershipMatchResultSchema.parse({
                        status: 'OWNED_NAME_MATCH_CONFIRM',
                        requiresThirdPartyDocument: false,
                        entityKind,
                        matchedOwnerName: cdvOwnerName,
                        matchedOwnerTaxId: accountRutCheck?.formatted || accountTaxRaw || null,
                        matchReason:
                            'Coincidencia normalizada de titular entre CDV (sin RUT impreso) y cuenta B2B; confirmar titularidad propia.',
                    });
                }
            }
        }
    }

    return OwnershipMatchResultSchema.parse({
        status: 'THIRD_PARTY_REQUIRED',
        requiresThirdPartyDocument: true,
        entityKind,
        matchedOwnerName: cdvOwnerName || null,
        matchedOwnerTaxId: cdvOwnerTaxRaw || null,
        matchReason:
            'El titular inscrito en el CDV no coincide con la cuenta B2B; requiere título notariado habilitante de tercero.',
    });
}

function buildOwnershipSummaryFromTenure(
    tenure?: Partial<MiningTenure> | null
): ProjectOwnershipSummary | null {
    if (!tenure) return null;
    const titleType = tenure.exploitationTitleType || 'OWNED';
    const isOwn = titleType === 'OWNED';
    const labelMap: Record<string, string> = {
        OWNED: 'PROPIO',
        LEASE: 'ARRIENDO',
        SUBLEASE: 'SUBARRIENDO',
        CESSION: 'CESIÓN',
        PURCHASE_SALE: 'COMPRAVENTA',
        PROMISE_OF_SALE: 'PROMESA COMPRAVENTA',
        PURCHASE_OPTION_ART169: 'OPCIÓN ART. 169',
        UNILATERAL_PURCHASE_OPTION: 'OPCIÓN UNILATERAL',
        EXPLOITATION_CONTRACT: 'CONTRATO EXPLOTACIÓN',
        USUFRUCT: 'USUFRUCTO',
        COMODATO: 'COMODATO',
        SPECIAL_MANDATE: 'MANDATO ESPECIAL',
        MANDATE_OR_CESSION: 'MANDATO / CESIÓN',
        OTHER_NOTARIZED_TITLE: tenure.thirdPartyContract?.customTitleLabel || 'TÍTULO TERCERO',
    };
    const freshness = evaluateCdvFreshnessStatus(tenure.cdvIssueDate);
    return {
        isOwn,
        titleType,
        label: labelMap[titleType] || titleType,
        cdvIssueDate: tenure.cdvIssueDate || null,
        cdvObsolete: freshness === 'OBSOLETE_90D',
        registeredOwnerName: tenure.registeredOwnerName || null,
        rolNacionalMinero: tenure.rolNacionalMinero || null,
    };
}

function normalizeIsoDateOnly(raw?: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const clean = raw.trim();
    const m = clean.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
    const cl = clean.match(/^(\d{2})[\/\-](\d{2})[\/\-](\d{4})$/);
    if (cl) return `${cl[3]}-${cl[2]}-${cl[1]}`;
    return null;
}

function computeTgrPatentStatusValue(params: {
    casSha256?: string | null;
    paidYears?: number[];
    periodEndDate?: string | null;
    paymentDate?: string | null;
    explicitStatus?: unknown;
}): 'VALID' | 'OVERDUE' | 'MISSING' {
    let latestPaidYear = 0;
    for (const y of params.paidYears || []) {
        const n = Number(y);
        if (Number.isInteger(n) && n >= 2000 && n <= 2100 && n > latestPaidYear) {
            latestPaidYear = n;
        }
    }
    const periodEndIso = normalizeIsoDateOnly(params.periodEndDate);
    if (periodEndIso) {
        const d = new Date(`${periodEndIso}T00:00:00.000Z`);
        const yr = d.getUTCFullYear();
        const mo = d.getUTCMonth() + 1;
        const derived = mo <= 2 ? yr - 1 : yr;
        if (derived > latestPaidYear) latestPaidYear = derived;
    } else {
        const payIso = normalizeIsoDateOnly(params.paymentDate);
        if (payIso) {
            const d = new Date(`${payIso}T00:00:00.000Z`);
            const yr = d.getUTCFullYear();
            const mo = d.getUTCMonth() + 1;
            const derived = mo >= 3 ? yr : yr - 1;
            if (derived > latestPaidYear) latestPaidYear = derived;
        }
    }
    if (!params.casSha256 && latestPaidYear <= 0) {
        return 'MISSING';
    }
    if (latestPaidYear > 0) {
        const evalRes = MiningComplianceAlertsEngine.evaluateTgrPatentTaxPeriod(Date.now(), latestPaidYear);
        return evalRes.status === 'OVERDUE' ? 'OVERDUE' : 'VALID';
    }
    const exp = String(params.explicitStatus || '').trim().toUpperCase();
    if (exp === 'OVERDUE') return 'OVERDUE';
    if (exp === 'VALID') return 'VALID';
    return params.casSha256 ? 'VALID' : 'MISSING';
}

function cleanTgrTaxIdForCompare(raw?: unknown): string {
    return String(raw || '')
        .replace(/[\s.-]/g, '')
        .trim()
        .toUpperCase();
}

function parsePositiveNumericHintForTenure(raw: unknown): number | null {
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
    const s = String(raw || '').trim();
    if (!s) return null;
    const match = s.match(/(\d{1,3}(?:\.\d{3})+|\d+)(?:[.,](\d+))?/);
    if (!match) return null;
    const intPart = match[1].replace(/\./g, '');
    const decPart = match[2] ? `.${match[2]}` : '';
    const n = Number(`${intPart}${decPart}`);
    return Number.isFinite(n) && n > 0 ? n : null;
}

function extractRolAndSurfaceFromApprovedFacts(
    facts: Array<{ label?: string; value?: string }> | undefined
): { rolNacionalMinero?: string; surfaceHa?: number } {
    if (!Array.isArray(facts) || facts.length === 0) return {};
    let rolNacionalMinero: string | undefined;
    let surfaceHa: number | undefined;
    for (const f of facts) {
        const label = String(f?.label || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .trim()
            .toUpperCase();
        const val = String(f?.value || '').trim();
        if (!label || !val) continue;
        if (
            !rolNacionalMinero &&
            /\bROL\s+(?:NACIONAL(?:\s+MINERO)?|MINERO)\b/.test(label) &&
            !/\bRUT\b/.test(label)
        ) {
            rolNacionalMinero = val.slice(0, 64);
        }
        if (surfaceHa === undefined && /\b(?:SUPERFICIE|HECTAREA(?:S)?)\b/.test(label)) {
            const parsed = parsePositiveNumericHintForTenure(val);
            if (parsed !== null) surfaceHa = parsed;
        }
    }
    return {
        ...(rolNacionalMinero ? { rolNacionalMinero } : {}),
        ...(surfaceHa !== undefined ? { surfaceHa } : {}),
    };
}

function deriveTgrReceiptPaidYear(params: {
    explicitYear?: unknown;
    dueDate?: string | null;
    paymentDate?: string | null;
}): number | null {
    const exp = Number(params.explicitYear || 0);
    if (Number.isInteger(exp) && exp >= 1990 && exp <= 2100) return exp;
    const dueIso = normalizeIsoDateOnly(params.dueDate);
    if (dueIso) {
        const dy = Number(dueIso.slice(0, 4));
        const dm = Number(dueIso.slice(5, 7));
        const yr = dm <= 2 ? dy - 1 : dy;
        if (Number.isInteger(yr) && yr >= 1990 && yr <= 2100) return yr;
    }
    const payIso = normalizeIsoDateOnly(params.paymentDate);
    if (payIso) {
        const py = Number(payIso.slice(0, 4));
        const pm = Number(payIso.slice(5, 7));
        const yr = pm >= 3 ? py : py - 1;
        if (Number.isInteger(yr) && yr >= 1990 && yr <= 2100) return yr;
    }
    return null;
}

function inferIncomingTgrSubtype(
    patch: Record<string, any>,
    explicitFallback?: unknown
): 'CERTIFICADO_PAGO' | 'COMPROBANTE_TRANSACCION' {
    const raw = String(
        patch.documentSubtype ?? patch.tgrDocumentSubtype ?? explicitFallback ?? ''
    )
        .trim()
        .toUpperCase();
    if (raw === 'COMPROBANTE_TRANSACCION') return 'COMPROBANTE_TRANSACCION';
    if (raw === 'CERTIFICADO_PAGO') return 'CERTIFICADO_PAGO';

    const hasCertFields = Boolean(
        patch.certificateNumber ||
            patch.tgrCertificateNumber ||
            patch.fojas ||
            patch.tgrFojas ||
            patch.tasaAnual ||
            patch.tgrTasaAnual ||
            patch.registroTipo ||
            patch.tgrRegistroTipo ||
            patch.regProvComunaCode
    );
    if (hasCertFields) return 'CERTIFICADO_PAGO';

    const hasReceiptFields = Boolean(
        patch.bankInstitution ||
            patch.tgrReceiptBankInstitution ||
            patch.tgrReceiptCasSha256 ||
            (patch.transactionId && !patch.certificateNumber && !patch.fojas)
    );
    if (hasReceiptFields) return 'COMPROBANTE_TRANSACCION';

    return 'CERTIFICADO_PAGO';
}

const AUDIT_GLOBAL_GAP_RULE_CODES = new Set([
    'CDV_MISSING',
    'TGR_PATENT_MISSING',
    'TGR_CERTIFICADO_MISSING',
    'THIRD_PARTY_TITLE_MISSING',
    'INSTRUMENT_MISSING',
    'ROL_NACIONAL_MINERO_MISSING',
]);

function isGlobalGapRuleCode(ruleCode?: string): boolean {
    const code = String(ruleCode || '').trim().toUpperCase();
    return AUDIT_GLOBAL_GAP_RULE_CODES.has(code) || code.endsWith('_MISSING');
}

function buildConsolidatedOnboardingTenurePayload(params: {
    tenureId: string;
    projectId: string;
    tenantId: string;
    tIn: Partial<OnboardingTenureInput>;
    resolvedRegion: string;
    resolvedCommune: string;
    cdvDoc?: {
        casSha256?: string | null;
        downloadUrl?: string | null;
        fileName?: string | null;
        originalBytes?: number;
        optimizedBytes?: number;
        savingsPct?: number;
        extractedFacts?: any[];
    } | null;
    certDoc?: {
        casSha256?: string | null;
        downloadUrl?: string | null;
        fileName?: string | null;
        originalBytes?: number;
        optimizedBytes?: number;
        savingsPct?: number;
    } | null;
    receiptDoc?: {
        casSha256?: string | null;
        downloadUrl?: string | null;
        fileName?: string | null;
        originalBytes?: number;
        optimizedBytes?: number;
        savingsPct?: number;
    } | null;
    primaryTgrIsReceipt: boolean;
    hasTgrCertFlag?: boolean;
    hasTgrReceiptFlag?: boolean;
    hasCdvFlag?: boolean;
    mergedThirdPartyContract: ThirdPartyMiningContract | null;
    thirdPartyDoc?: {
        casSha256?: string | null;
        downloadUrl?: string | null;
        fileName?: string | null;
        originalBytes?: number;
        optimizedBytes?: number;
        savingsPct?: number;
        executiveSummary?: string | null;
        criticalFacts?: Array<{ label?: string; value?: string }>;
        extractedDeadlines?: any[];
    } | null;
    instrumentCriticalFacts?: Array<{ label?: string; value?: string }>;
    instrumentRolNacionalMinero?: string | null;
    instrumentSurfaceHa?: number | null;
    declaredOwnershipMode?: 'OWNED' | 'THIRD_PARTY';
    ownershipMatch?: OwnershipMatchResult | null;
    thirdPartyPrivateDocId?: string | null;
    permitExpiryDate: string | null;
    effectiveLegalExpiryDate: string | null;
    nowIso: string;
    skipStrictSchemaParse?: boolean;
}): Record<string, any> {
    const { tIn, certDoc, receiptDoc, primaryTgrIsReceipt, mergedThirdPartyContract } = params;
    const cdvIssueIso = normalizeIsoDateOnly(tIn.cdvIssueDate) || null;
    const tgrPaidYears = Array.isArray(tIn.tgrPatentPaidYears)
        ? Array.from(
              new Set(
                  tIn.tgrPatentPaidYears
                      .map((y) => Number(y))
                      .filter((y) => Number.isInteger(y) && y >= 2000 && y <= 2100)
              )
          ).sort((a, b) => a - b)
        : [];

    const resolvedTgrSubtype: 'CERTIFICADO_PAGO' | 'COMPROBANTE_TRANSACCION' | null =
        certDoc || params.hasTgrCertFlag
            ? 'CERTIFICADO_PAGO'
            : receiptDoc || params.hasTgrReceiptFlag || tIn.tgrReceiptCasSha256 || primaryTgrIsReceipt
            ? 'COMPROBANTE_TRANSACCION'
            : tIn.tgrDocumentSubtype ?? null;

    const isReceiptOnlyOnboarding =
        resolvedTgrSubtype === 'COMPROBANTE_TRANSACCION' && !certDoc && !params.hasTgrCertFlag;

    const tgrPatentCasSha256 = isReceiptOnlyOnboarding
        ? null
        : tIn.tgrPatentCasSha256 ??
          certDoc?.casSha256 ??
          (params.hasTgrCertFlag ? 'a'.repeat(64) : null);
    const tgrReceiptCasSha256 =
        tIn.tgrReceiptCasSha256 ??
        receiptDoc?.casSha256 ??
        (isReceiptOnlyOnboarding
            ? tIn.tgrPatentCasSha256 ?? (params.hasTgrReceiptFlag ? 'b'.repeat(64) : null)
            : params.hasTgrReceiptFlag
            ? 'b'.repeat(64)
            : null);

    const tgrPatentPaymentDate = normalizeIsoDateOnly(tIn.tgrPatentPaymentDate);
    const latestTgrYear =
        tgrPaidYears.length > 0 ? tgrPaidYears[tgrPaidYears.length - 1] : undefined;
    const tgrReceiptPaymentDate =
        normalizeIsoDateOnly(tIn.tgrReceiptPaymentDate) ??
        (isReceiptOnlyOnboarding ? tgrPatentPaymentDate : null);
    const tgrReceiptDueDate =
        normalizeIsoDateOnly(tIn.tgrReceiptDueDate) ??
        (isReceiptOnlyOnboarding && latestTgrYear !== undefined ? `${latestTgrYear}-03-31` : null);
    const tgrReceiptPaidYear = deriveTgrReceiptPaidYear({
        explicitYear:
            tIn.tgrReceiptPaidYear ?? (isReceiptOnlyOnboarding ? latestTgrYear : undefined),
        dueDate: tgrReceiptDueDate,
        paymentDate: tgrReceiptPaymentDate,
    });

    const effectivePaidYearsForStatus = [...tgrPaidYears];
    if (tgrReceiptPaidYear !== null) {
        const certTaxClean = cleanTgrTaxIdForCompare(tIn.tgrPayerTaxId);
        const receiptTaxClean = cleanTgrTaxIdForCompare(
            tIn.tgrReceiptPayerTaxId ?? tIn.tgrPayerTaxId
        );
        if (!certTaxClean || !receiptTaxClean || certTaxClean === receiptTaxClean) {
            effectivePaidYearsForStatus.push(tgrReceiptPaidYear);
        }
    }

    const tgrPatentPeriodEndDate =
        normalizeIsoDateOnly(tIn.tgrPatentPeriodEndDate) ??
        (latestTgrYear !== undefined
            ? `${latestTgrYear + 1}-02-28`
            : isReceiptOnlyOnboarding && tgrReceiptPaidYear !== null
            ? `${tgrReceiptPaidYear + 1}-02-28`
            : null);

    const tgrPatentStatus = computeTgrPatentStatusValue({
        casSha256: tgrPatentCasSha256 || tgrReceiptCasSha256,
        paidYears: effectivePaidYearsForStatus,
        periodEndDate: tgrPatentPeriodEndDate,
        paymentDate: tgrPatentPaymentDate ?? tgrReceiptPaymentDate,
        explicitStatus: tIn.tgrPatentStatus,
    });

    const rescuedFromInstrument = extractRolAndSurfaceFromApprovedFacts(
        params.instrumentCriticalFacts
    );
    const rescuedFromThirdPartyDoc = extractRolAndSurfaceFromApprovedFacts(
        params.thirdPartyDoc?.criticalFacts
    );
    const rescuedFromThirdPartyContract = extractRolAndSurfaceFromApprovedFacts(
        mergedThirdPartyContract?.criticalFacts
    );
    const resolvedRolNacionalMinero =
        String(tIn.rolNacionalMinero || '').trim() ||
        String(params.instrumentRolNacionalMinero || '').trim() ||
        rescuedFromInstrument.rolNacionalMinero ||
        rescuedFromThirdPartyDoc.rolNacionalMinero ||
        rescuedFromThirdPartyContract.rolNacionalMinero ||
        '';
    const resolvedSurfaceHa =
        typeof tIn.surfaceHa === 'number' && tIn.surfaceHa > 0
            ? tIn.surfaceHa
            : typeof params.instrumentSurfaceHa === 'number' && params.instrumentSurfaceHa > 0
            ? params.instrumentSurfaceHa
            : rescuedFromInstrument.surfaceHa ??
              rescuedFromThirdPartyDoc.surfaceHa ??
              rescuedFromThirdPartyContract.surfaceHa ??
              null;

    const isDeclaredThirdParty =
        params.declaredOwnershipMode === 'THIRD_PARTY' ||
        Boolean(params.ownershipMatch?.requiresThirdPartyDocument) ||
        Boolean(mergedThirdPartyContract);
    const resolvedTitleType =
        mergedThirdPartyContract?.contractType ||
        (tIn.exploitationTitleType && tIn.exploitationTitleType !== 'OWNED'
            ? tIn.exploitationTitleType
            : isDeclaredThirdParty
            ? 'LEASE'
            : 'OWNED');
    const resolvedOwnershipMatchStatus =
        tIn.ownershipMatchStatus ??
        params.ownershipMatch?.status ??
        (params.declaredOwnershipMode === 'THIRD_PARTY' ? 'THIRD_PARTY_REQUIRED' : null);

    const cdvOrigBytes = tIn.cdvOriginalBytes ?? params.cdvDoc?.originalBytes;
    const cdvOptBytes = tIn.cdvOptimizedBytes ?? params.cdvDoc?.optimizedBytes;
    const cdvSavePct = tIn.cdvSavingsPct ?? params.cdvDoc?.savingsPct;
    const tgrOrigBytes = tIn.tgrPatentOriginalBytes ?? certDoc?.originalBytes;
    const tgrOptBytes = tIn.tgrPatentOptimizedBytes ?? certDoc?.optimizedBytes;
    const tgrSavePct = tIn.tgrPatentSavingsPct ?? certDoc?.savingsPct;
    const receiptOrigBytes =
        tIn.tgrReceiptOriginalBytes ??
        receiptDoc?.originalBytes ??
        (isReceiptOnlyOnboarding ? tIn.tgrPatentOriginalBytes : undefined);
    const receiptOptBytes =
        tIn.tgrReceiptOptimizedBytes ??
        receiptDoc?.optimizedBytes ??
        (isReceiptOnlyOnboarding ? tIn.tgrPatentOptimizedBytes : undefined);
    const receiptSavePct =
        tIn.tgrReceiptSavingsPct ??
        receiptDoc?.savingsPct ??
        (isReceiptOnlyOnboarding ? tIn.tgrPatentSavingsPct : undefined);

    const resolvedPaidYears =
        tgrPaidYears.length > 0
            ? tgrPaidYears
            : isReceiptOnlyOnboarding && tgrReceiptPaidYear !== null
            ? [tgrReceiptPaidYear]
            : [];

    const rawTenureRecord: Record<string, any> = {
        tenureId: params.tenureId,
        projectId: params.projectId,
        tenantId: params.tenantId,
        conservadorMinas: tIn.conservadorMinas || '',
        registroTipo: tIn.registroTipo ?? null,
        fojas: tIn.fojas || '',
        vuelta: tIn.vuelta ?? null,
        numero: tIn.numero || '',
        anio: tIn.anio ?? null,
        concessionName: tIn.concessionName || '',
        cantidadPertenencias: tIn.cantidadPertenencias ?? null,
        concessionType: tIn.concessionType || 'EXPLOITATION',
        commune: tIn.commune || params.resolvedCommune || '',
        region: tIn.region || params.resolvedRegion || '',
        surfaceHa: resolvedSurfaceHa,
        rolNacionalMinero: resolvedRolNacionalMinero,
        crsDatum: tIn.crsDatum || 'SIRGAS-Chile',
        registeredOwnerName:
            tIn.registeredOwnerName || params.ownershipMatch?.matchedOwnerName || '',
        registeredOwnerTaxId:
            tIn.registeredOwnerTaxId || params.ownershipMatch?.matchedOwnerTaxId || '',
        cdvIssueDate: cdvIssueIso,
        cdvFreshnessStatus: tIn.cdvFreshnessStatus || evaluateCdvFreshnessStatus(cdvIssueIso),
        cdvAdditionalFacts: tIn.cdvAdditionalFacts || params.cdvDoc?.extractedFacts || [],
        cdvCasSha256:
            tIn.cdvCasSha256 ??
            params.cdvDoc?.casSha256 ??
            (params.hasCdvFlag ? 'c'.repeat(64) : null),
        cdvDownloadUrl: tIn.cdvDownloadUrl ?? params.cdvDoc?.downloadUrl ?? null,
        cdvFileName: tIn.cdvFileName ?? params.cdvDoc?.fileName ?? null,
        ...(cdvOrigBytes !== undefined ? { cdvOriginalBytes: cdvOrigBytes } : {}),
        ...(cdvOptBytes !== undefined ? { cdvOptimizedBytes: cdvOptBytes } : {}),
        ...(cdvSavePct !== undefined ? { cdvSavingsPct: cdvSavePct } : {}),
        tgrDocumentSubtype: resolvedTgrSubtype,
        tgrPatentPaidYears: resolvedPaidYears,
        tgrPatentReducedBenefit: Boolean(tIn.tgrPatentReducedBenefit),
        tgrPatentCasSha256,
        tgrPatentDownloadUrl: isReceiptOnlyOnboarding
            ? null
            : tIn.tgrPatentDownloadUrl ?? certDoc?.downloadUrl ?? null,
        tgrPatentFileName: isReceiptOnlyOnboarding
            ? null
            : tIn.tgrPatentFileName ?? certDoc?.fileName ?? null,
        ...(!isReceiptOnlyOnboarding && tgrOrigBytes !== undefined
            ? { tgrPatentOriginalBytes: tgrOrigBytes }
            : {}),
        ...(!isReceiptOnlyOnboarding && tgrOptBytes !== undefined
            ? { tgrPatentOptimizedBytes: tgrOptBytes }
            : {}),
        ...(!isReceiptOnlyOnboarding && tgrSavePct !== undefined
            ? { tgrPatentSavingsPct: tgrSavePct }
            : {}),
        tgrPatentFolio: tIn.tgrPatentFolio ?? tIn.tgrReceiptFolio ?? null,
        tgrPatentPaymentDate: tgrPatentPaymentDate ?? tgrReceiptPaymentDate,
        tgrPatentPeriodEndDate,
        tgrPatentStatus,
        tgrPatentConcessionName: tIn.tgrPatentConcessionName ?? null,
        tgrPatentCommune: tIn.tgrPatentCommune ?? null,
        tgrCertificateNumber: isReceiptOnlyOnboarding ? null : tIn.tgrCertificateNumber ?? null,
        tgrPayerName: isReceiptOnlyOnboarding ? null : tIn.tgrPayerName ?? null,
        tgrPayerTaxId:
            tIn.tgrPayerTaxId ??
            (isReceiptOnlyOnboarding ? tIn.tgrReceiptPayerTaxId ?? null : null),
        tgrCantidadPertenencias: isReceiptOnlyOnboarding
            ? null
            : tIn.tgrCantidadPertenencias ?? null,
        tgrUbicacionPertenencia: isReceiptOnlyOnboarding
            ? null
            : tIn.tgrUbicacionPertenencia ?? null,
        tgrRegistroTipo: isReceiptOnlyOnboarding ? null : tIn.tgrRegistroTipo ?? null,
        tgrFojas: isReceiptOnlyOnboarding ? null : tIn.tgrFojas ?? null,
        tgrNumero: isReceiptOnlyOnboarding ? null : tIn.tgrNumero ?? null,
        tgrAnio: isReceiptOnlyOnboarding ? null : tIn.tgrAnio ?? null,
        tgrConservadorComuna: isReceiptOnlyOnboarding ? null : tIn.tgrConservadorComuna ?? null,
        tgrTasaAnual: isReceiptOnlyOnboarding ? null : tIn.tgrTasaAnual ?? null,
        tgrValorUtm: isReceiptOnlyOnboarding ? null : tIn.tgrValorUtm ?? null,
        tgrValorUtmMesPago: isReceiptOnlyOnboarding ? null : tIn.tgrValorUtmMesPago ?? null,
        tgrTotalPagadoClp: tIn.tgrTotalPagadoClp ?? tIn.tgrReceiptTotalPaidClp ?? null,
        tgrSancionArt149Clp: isReceiptOnlyOnboarding ? null : tIn.tgrSancionArt149Clp ?? null,
        tgrLatePaymentWithSurcharge: tIn.tgrLatePaymentWithSurcharge ?? null,
        tgrReceiptCasSha256,
        tgrReceiptFilename:
            tIn.tgrReceiptFilename ??
            receiptDoc?.fileName ??
            (isReceiptOnlyOnboarding ? tIn.tgrPatentFileName ?? null : null),
        tgrReceiptFolio:
            tIn.tgrReceiptFolio ??
            (isReceiptOnlyOnboarding ? tIn.tgrPatentFolio ?? null : null),
        tgrReceiptPaidYear,
        tgrReceiptDueDate,
        tgrReceiptPaymentDate,
        tgrReceiptTotalPaidClp:
            tIn.tgrReceiptTotalPaidClp ??
            (isReceiptOnlyOnboarding ? tIn.tgrTotalPagadoClp ?? null : null),
        tgrReceiptBankInstitution: tIn.tgrReceiptBankInstitution ?? null,
        tgrReceiptTransactionId: tIn.tgrReceiptTransactionId ?? null,
        tgrReceiptPayerTaxId:
            tIn.tgrReceiptPayerTaxId ??
            (isReceiptOnlyOnboarding ? tIn.tgrPayerTaxId ?? null : null),
        tgrReceiptOriginalBytes: receiptOrigBytes ?? null,
        tgrReceiptOptimizedBytes: receiptOptBytes ?? null,
        tgrReceiptSavingsPct: receiptSavePct ?? null,
        ownershipMatchStatus: resolvedOwnershipMatchStatus,
        exploitationTitleType: resolvedTitleType,
        thirdPartyContract: mergedThirdPartyContract
            ? {
                  ...mergedThirdPartyContract,
                  grantorTaxId: String(mergedThirdPartyContract.grantorTaxId || '').trim(),
                  contractCasSha256:
                      mergedThirdPartyContract.contractCasSha256 ??
                      params.thirdPartyDoc?.casSha256 ??
                      null,
                  downloadUrl:
                      mergedThirdPartyContract.downloadUrl ??
                      params.thirdPartyDoc?.downloadUrl ??
                      null,
                  fileName:
                      mergedThirdPartyContract.fileName ??
                      params.thirdPartyDoc?.fileName ??
                      null,
                  ...(mergedThirdPartyContract.originalBytes !== undefined ||
                  params.thirdPartyDoc?.originalBytes !== undefined
                      ? {
                            originalBytes:
                                mergedThirdPartyContract.originalBytes ??
                                params.thirdPartyDoc?.originalBytes,
                        }
                      : {}),
                  ...(mergedThirdPartyContract.optimizedBytes !== undefined ||
                  params.thirdPartyDoc?.optimizedBytes !== undefined
                      ? {
                            optimizedBytes:
                                mergedThirdPartyContract.optimizedBytes ??
                                params.thirdPartyDoc?.optimizedBytes,
                        }
                      : {}),
                  ...(mergedThirdPartyContract.savingsPct !== undefined ||
                  params.thirdPartyDoc?.savingsPct !== undefined
                      ? {
                            savingsPct:
                                mergedThirdPartyContract.savingsPct ??
                                params.thirdPartyDoc?.savingsPct,
                        }
                      : {}),
                  executiveSummary:
                      mergedThirdPartyContract.executiveSummary ??
                      params.thirdPartyDoc?.executiveSummary ??
                      null,
                  criticalFacts:
                      mergedThirdPartyContract.criticalFacts ??
                      params.thirdPartyDoc?.criticalFacts ??
                      [],
                  extractedDeadlines:
                      mergedThirdPartyContract.extractedDeadlines ??
                      params.thirdPartyDoc?.extractedDeadlines ??
                      [],
                  dynamicFactsRefId: params.thirdPartyPrivateDocId ?? null,
              }
            : null,
        permitExpiryDate: params.permitExpiryDate,
        effectiveLegalExpiryDate: params.effectiveLegalExpiryDate,
        createdAt: params.nowIso,
        updatedAt: params.nowIso,
    };

    return params.skipStrictSchemaParse
        ? rawTenureRecord
        : MiningTenureSchema.parse(rawTenureRecord);
}

function isIsoDateExpiredUtc(iso: unknown): boolean {
    const clean = typeof iso === 'string' ? iso.trim().slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return false;
    const expMs = Date.parse(`${clean}T23:59:59.999Z`);
    return Number.isFinite(expMs) && Date.now() > expMs;
}

function buildInstrumentSummaryFromProject(
    project: Record<string, any>
): ProjectInstrumentSummary {
    const digest = project.instrumentDigest as InstrumentDigest | null | undefined;
    const stage = String(project.regulatoryStage || 'DESIGN_NO_EXPLOITATION');
    const instrumentCategory: InstrumentCategory =
        digest?.instrumentCategory ||
        (stage === 'DESIGN_NO_EXPLOITATION'
            ? 'PROYECTO_DISENO'
            : stage === 'DECLARACION_MINERA'
            ? 'DECLARACION_MINERA'
            : 'PEC');

    const derived = deriveInstrumentExpiryDate({
        explicitExpiryDate: digest?.expiryDate || project.sernageomin?.expiryDate || null,
        resolutionDate: digest?.resolutionDate || project.sernageomin?.resolutionDate || null,
        notificationDate: digest?.art21NoticeDate || project.sernageomin?.art21NoticeDate || null,
        usefulLifeYears: digest?.usefulLifeYears ?? null,
    });
    const expiryDate = derived.expiryDate || null;
    const isExpired = isIsoDateExpiredUtc(expiryDate);

    const label =
        instrumentCategory === 'PROYECTO_DISENO'
            ? project.designTargetInstrument === 'DECLARACION_MINERA'
                ? 'PROYECTO (DM)'
                : project.designTargetInstrument === 'PEC'
                ? 'PROYECTO (PEC)'
                : 'PROYECTO (DISEÑO)'
            : instrumentCategory === 'DECLARACION_MINERA'
            ? 'DECLARACIÓN MINERA'
            : 'PEC';

    return {
        instrumentCategory,
        label,
        resolutionNumber: digest?.resolutionNumber || project.sernageomin?.resolutionNumber || null,
        expiryDate,
        authorizedMonthlyTpm:
            digest?.authorizedMonthlyTpm ?? project.sernageomin?.authorizedMonthlyTpm ?? null,
        isExpired,
    };
}

function normalizeFieldProvenanceMap(
    raw: unknown
): Record<
    string,
    {
        pillar: string;
        sourcePillar?: string;
        casSha256?: string | null;
        sourcePage?: number | null;
        verbatimExcerpt?: string | null;
        updatedAt?: string;
        updatedAtIso?: string;
    }
> | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const out: Record<string, any> = {};
    for (const [key, val] of Object.entries(raw as Record<string, any>)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
        const pillar = String(val.pillar || val.sourcePillar || '').trim();
        if (!pillar) continue;
        const updatedAt =
            typeof val.updatedAt === 'string' && val.updatedAt.trim()
                ? val.updatedAt.trim()
                : typeof val.updatedAtIso === 'string' && val.updatedAtIso.trim()
                ? val.updatedAtIso.trim()
                : undefined;
        out[key] = {
            ...val,
            pillar,
            ...(updatedAt ? { updatedAt } : {}),
        };
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function resolveCanonicalPillarForExtraction(params: {
    documentCategory?: string | null;
    slotHint?: string | null;
    documentSubtype?: string | null;
    hasRolOrCert?: boolean;
}): string {
    const slot = String(params.slotHint || '').trim().toUpperCase();
    if (slot === 'P1_CDV' || slot === 'CDV') return 'P1_CDV';
    if (slot === 'P2_TGR_CERT' || slot === 'CERTIFICADO_PAGO') return 'P2_TGR_CERT';
    if (slot === 'P2_TGR_RECEIPT' || slot === 'COMPROBANTE_TRANSACCION') return 'P2_TGR_RECEIPT';
    if (slot === 'P3_THIRD_PARTY' || slot === 'CONTRATO_TERCERO') return 'P3_THIRD_PARTY';
    if (
        slot === 'P4_INSTRUMENT' ||
        slot === 'PEC' ||
        slot === 'DECLARACION_MINERA' ||
        slot === 'RES_SERNAGEOMIN_PM' ||
        slot === 'RES_SERNAGEOMIN_DM'
    ) {
        return 'P4_INSTRUMENT';
    }
    if (slot === 'P5_CLARIFICATION' || slot === 'ACLARACION_DOCUMENTAL') return 'P5_CLARIFICATION';
    if (slot === 'P6_ENAMI') return 'P6_ENAMI';
    if (slot === 'P7_OFFTAKE') return 'P7_OFFTAKE';

    const cat = String(params.documentCategory || '').trim().toUpperCase();
    if (cat === 'CDV') return 'P1_CDV';
    if (cat === 'CONTRATO_TERCERO') return 'P3_THIRD_PARTY';
    if (cat === 'RES_SERNAGEOMIN_PM' || cat === 'RES_SERNAGEOMIN_DM') return 'P4_INSTRUMENT';
    if (cat === 'PATENTE_TGR') {
        const sub = String(params.documentSubtype || '').trim().toUpperCase();
        if (sub === 'COMPROBANTE_TRANSACCION') return 'P2_TGR_RECEIPT';
        if (sub === 'CERTIFICADO_PAGO') return 'P2_TGR_CERT';
        return params.hasRolOrCert === false ? 'P2_TGR_RECEIPT' : 'P2_TGR_CERT';
    }
    if (cat === 'ACLARACION_DOCUMENTAL') return 'P5_CLARIFICATION';
    if (cat.startsWith('ENAMI_')) return 'P6_ENAMI';
    if (cat === 'PRIVATE_BUYER_CONTRACT' || cat === 'MAQUILA_AGREEMENT') return 'P7_OFFTAKE';
    return cat || 'P5_CLARIFICATION';
}

function buildGeoCandidatesFromExtraction(
    locationHints?: Record<string, any> | null,
    instrumentDigest?: Record<string, any> | null
): GeoCandidate[] {
    const rawVertices: unknown[] = [];
    if (Array.isArray(locationHints?.utmVertices)) {
        rawVertices.push(...locationHints!.utmVertices);
    }
    if (Array.isArray(instrumentDigest?.concessionVerticesUtm)) {
        rawVertices.push(...instrumentDigest!.concessionVerticesUtm);
    }
    const sanitized = sanitizeUtmVerticesArray(rawVertices);
    const out: GeoCandidate[] = [];
    const seen = new Set<string>();

    const pushCandidate = (cand: Record<string, unknown>) => {
        const parsed = GeoCandidateSchema.safeParse(cand);
        if (!parsed.success) return;
        const sig = `${Math.round(parsed.data.eastingM)}_${Math.round(parsed.data.northingM)}_${String(parsed.data.label || '').toUpperCase()}`;
        if (seen.has(sig)) return;
        seen.add(sig);
        out.push(parsed.data);
    };

    for (const v of sanitized) {
        pushCandidate({
            ...(v.label ? { label: v.label } : {}),
            ...(v.kind ? { kind: v.kind } : {}),
            eastingM: v.eastingM,
            northingM: v.northingM,
            ...(v.zone ? { zone: v.zone } : {}),
            ...(v.datum ? { datum: v.datum } : {}),
            ...(v.elevationM !== undefined ? { elevationM: v.elevationM } : {}),
            ...(v.sourcePage !== undefined ? { sourcePage: v.sourcePage } : {}),
        });
    }

    const eScalar = Number(locationHints?.eastingM);
    const nScalar = Number(locationHints?.northingM);
    if (
        Number.isFinite(eScalar) &&
        Number.isFinite(nScalar) &&
        eScalar >= 100_000 &&
        eScalar <= 900_000 &&
        nScalar >= 1_000_000 &&
        nScalar <= 10_000_000
    ) {
        pushCandidate({
            label: 'COORD_PRINCIPAL',
            kind: 'UTM_SCALAR',
            eastingM: eScalar,
            northingM: nScalar,
            ...(locationHints?.utmZone ? { zone: `${locationHints.utmZone}S` } : {}),
            ...(locationHints?.datum ? { datum: String(locationHints.datum) } : {}),
            ...(typeof locationHints?.elevationM === 'number'
                ? { elevationM: locationHints.elevationM }
                : {}),
        });
    }

    return out.slice(0, 200);
}

function buildPillarExtractionFirestoreDoc(params: {
    extractionId: string;
    tenantId: string;
    projectId: string;
    pillar: string;
    documentCategory: string;
    slotHint?: DocumentSlotHint | string | null;
    documentSubtype?: string | null;
    casSha256: string;
    rawInputSha256?: string | null;
    originalFilename?: string | null;
    extractorVersion?: string;
    extractedAtIso: string;
    structuredProposal?: Record<string, any> | null;
    instrumentDigest?: Record<string, any> | null;
    locationHints?: Record<string, any> | null;
    geoCandidates?: GeoCandidate[];
    deadlines?: unknown[];
    criticalFacts?: unknown[];
    privateEconomicFacts?: unknown[];
    extractedMedia?: unknown[];
    executiveSummary?: string | null;
}): Record<string, any> {
    const cleanSlotHint =
        typeof params.slotHint === 'string' && params.slotHint.trim()
            ? params.slotHint.trim().slice(0, 80)
            : null;
    const safeGeoCandidates =
        Array.isArray(params.geoCandidates) && params.geoCandidates.length > 0
            ? params.geoCandidates
            : buildGeoCandidatesFromExtraction(params.locationHints, params.instrumentDigest);

    const safeExtractedMedia: ExtractedProjectMedia[] = [];
    const rawMediaSources = [
        ...(Array.isArray(params.extractedMedia) ? params.extractedMedia : []),
        ...(Array.isArray(params.instrumentDigest?.extractedMedia)
            ? params.instrumentDigest!.extractedMedia
            : []),
    ];
    const seenMediaHashes = new Set<string>();
    for (const m of rawMediaSources) {
        const parsedM = ExtractedProjectMediaSchema.safeParse(m);
        if (!parsedM.success) continue;
        const mKey = `${parsedM.data.casSha256}_${parsedM.data.sourcePage}`;
        if (seenMediaHashes.has(mKey)) continue;
        seenMediaHashes.add(mKey);
        safeExtractedMedia.push(parsedM.data);
        if (safeExtractedMedia.length >= 40) break;
    }

    const baseCandidate: Record<string, any> = {
        extractionId: params.extractionId,
        tenantId: params.tenantId,
        projectId: params.projectId,
        pillar: params.pillar,
        documentCategory: params.documentCategory,
        slotHint: cleanSlotHint,
        casSha256: params.casSha256.toLowerCase(),
        rawInputSha256:
            typeof params.rawInputSha256 === 'string' &&
            /^[a-f0-9]{64}$/i.test(params.rawInputSha256.trim())
                ? params.rawInputSha256.trim().toLowerCase()
                : null,
        originalFilename: params.originalFilename ? String(params.originalFilename).slice(0, 240) : null,
        extractorVersion: params.extractorVersion || 'v4.0',
        extractedAt: params.extractedAtIso,
        structuredProposal:
            params.structuredProposal && typeof params.structuredProposal === 'object'
                ? params.structuredProposal
                : {},
        locationHints:
            params.locationHints && typeof params.locationHints === 'object'
                ? params.locationHints
                : null,
        geoCandidates: safeGeoCandidates,
        deadlines: Array.isArray(params.deadlines) ? params.deadlines.slice(0, 100) : [],
        criticalFacts: Array.isArray(params.criticalFacts) ? params.criticalFacts.slice(0, 200) : [],
        privateEconomicFacts: Array.isArray(params.privateEconomicFacts)
            ? params.privateEconomicFacts.slice(0, 120)
            : [],
        extractedMedia: safeExtractedMedia,
        executiveSummary:
            typeof params.executiveSummary === 'string' && params.executiveSummary.trim()
                ? params.executiveSummary.trim().slice(0, 4000)
                : null,
    };

    const parsed = PillarExtractionRecordSchema.safeParse(baseCandidate);
    const validatedRecord: Record<string, any> = parsed.success ? { ...parsed.data } : baseCandidate;

    return {
        ...validatedRecord,
        ...(params.documentSubtype ? { documentSubtype: params.documentSubtype } : {}),
        ...(params.instrumentDigest && typeof params.instrumentDigest === 'object'
            ? {
                  instrumentDigest: {
                      ...params.instrumentDigest,
                      ...(safeExtractedMedia.length > 0 &&
                      (!Array.isArray(params.instrumentDigest.extractedMedia) ||
                          params.instrumentDigest.extractedMedia.length === 0)
                          ? { extractedMedia: safeExtractedMedia }
                          : {}),
                  },
              }
            : {}),
        updatedAt: params.extractedAtIso,
    };
}

function enrichProjectListRecord(raw: Record<string, any>): Record<string, any> {
    const rawPrecision = String(raw.locationPrecision || '').trim().toUpperCase();
    const hasExactGeoCoords = Boolean(
        (raw.geoFix &&
            typeof raw.geoFix.lat === 'number' &&
            Number.isFinite(raw.geoFix.lat) &&
            typeof raw.geoFix.lng === 'number' &&
            Number.isFinite(raw.geoFix.lng) &&
            rawPrecision !== 'COMMUNE_CENTROID' &&
            rawPrecision !== 'NONE') ||
            raw.kmzAsset?.centroid
    );
    const hasExactLocation =
        typeof raw.hasExactLocation === 'boolean'
            ? raw.hasExactLocation && rawPrecision !== 'COMMUNE_CENTROID' && rawPrecision !== 'NONE'
            : hasExactGeoCoords;

    const locationPrecision: 'EXACT_KMZ' | 'EXACT_UTM' | 'EXACT_GPS' | 'COMMUNE_CENTROID' | 'NONE' =
        rawPrecision === 'EXACT_KMZ' ||
        rawPrecision === 'EXACT_UTM' ||
        rawPrecision === 'EXACT_GPS' ||
        rawPrecision === 'COMMUNE_CENTROID' ||
        rawPrecision === 'NONE'
            ? rawPrecision
            : raw.kmzAsset?.centroid
            ? 'EXACT_KMZ'
            : hasExactLocation
            ? 'EXACT_UTM'
            : typeof raw.commune === 'string' && raw.commune.trim().length > 0
            ? 'COMMUNE_CENTROID'
            : 'NONE';

    const hasLocation = hasExactLocation;
    const elevationM = !hasExactLocation
        ? null
        : typeof raw.elevationM === 'number'
        ? raw.elevationM
        : typeof raw.geoFix?.altitudeM === 'number'
        ? raw.geoFix.altitudeM
        : null;
    const hipobariaDs594Active = !hasExactLocation
        ? false
        : typeof raw.hipobariaDs594Active === 'boolean'
        ? raw.hipobariaDs594Active
        : elevationM !== null && elevationM >= 3000;
    const coverMediaUrl =
        raw.coverMediaUrl ??
        raw.instrumentDigest?.extractedMedia?.[0]?.downloadUrl ??
        null;

    const computedInstrumentSummary = buildInstrumentSummaryFromProject(raw);
    const rawInstSummary =
        raw.instrumentSummary && typeof raw.instrumentSummary === 'object'
            ? (raw.instrumentSummary as Record<string, any>)
            : null;
    const effectiveInstExpiry =
        rawInstSummary?.expiryDate || computedInstrumentSummary.expiryDate || null;
    const mergedInstrumentSummary: ProjectInstrumentSummary = {
        ...computedInstrumentSummary,
        ...(rawInstSummary || {}),
        expiryDate: effectiveInstExpiry,
        isExpired:
            Boolean(rawInstSummary?.isExpired) ||
            computedInstrumentSummary.isExpired ||
            isIsoDateExpiredUtc(effectiveInstExpiry),
    };

    const explicitClosureExpiry =
        normalizeIsoDateOnly(raw.sernageomin?.closurePlanExpiryDate) ??
        normalizeIsoDateOnly(raw.instrumentDigest?.closurePlanExpiryDate) ??
        null;
    const derivedClosureExpiry =
        explicitClosureExpiry ||
        (raw.sernageomin?.closurePlanResolutionDate ||
        raw.sernageomin?.closurePlanUsefulLifeYears ||
        raw.instrumentDigest?.closurePlanResolutionDate ||
        raw.instrumentDigest?.closurePlanUsefulLifeYears
            ? deriveInstrumentExpiryDate({
                  explicitExpiryDate: null,
                  resolutionDate:
                      raw.sernageomin?.closurePlanResolutionDate ??
                      raw.instrumentDigest?.closurePlanResolutionDate ??
                      raw.sernageomin?.resolutionDate ??
                      raw.instrumentDigest?.resolutionDate ??
                      null,
                  usefulLifeYears:
                      raw.sernageomin?.closurePlanUsefulLifeYears ??
                      raw.instrumentDigest?.closurePlanUsefulLifeYears ??
                      null,
              }).expiryDate
            : null);

    const isClosurePlanExpired = isIsoDateExpiredUtc(derivedClosureExpiry);

    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
        raw.effectiveLegalExpiryDate || effectiveInstExpiry || null,
        derivedClosureExpiry
    );
    const hasBlockingState =
        mergedInstrumentSummary.isExpired ||
        isClosurePlanExpired ||
        (raw.alertsSummary?.blockingCount ?? 0) > 0 ||
        isIsoDateExpiredUtc(effectiveLegalExpiryDate) ||
        String(raw.operationalStatus || '').toUpperCase() === 'TITLE_EXPIRED';

    const operationalEligibility = hasBlockingState
        ? 'BLOCKED_LEGAL'
        : raw.operationalEligibility ??
          raw.alertsSummary?.operationalEligibility ??
          (String(raw.regulatoryStage || '').toUpperCase() === 'DESIGN_NO_EXPLOITATION'
              ? 'DESIGN_ONLY'
              : undefined);

    const enrichedInstrumentDigest =
        raw.instrumentDigest && typeof raw.instrumentDigest === 'object'
            ? {
                  ...raw.instrumentDigest,
                  expiryDate: raw.instrumentDigest.expiryDate || effectiveInstExpiry,
                  ...(derivedClosureExpiry && !raw.instrumentDigest.closurePlanExpiryDate
                      ? { closurePlanExpiryDate: derivedClosureExpiry }
                      : {}),
              }
            : raw.instrumentDigest;

    const enrichedSernageomin =
        raw.sernageomin && typeof raw.sernageomin === 'object'
            ? {
                  ...raw.sernageomin,
                  expiryDate: raw.sernageomin.expiryDate || effectiveInstExpiry,
                  ...(derivedClosureExpiry && !raw.sernageomin.closurePlanExpiryDate
                      ? { closurePlanExpiryDate: derivedClosureExpiry }
                      : {}),
              }
            : raw.sernageomin;

    const lifecycleState: 'DRAFT' | 'ACTIVE' =
        String(raw.lifecycleState || '').trim().toUpperCase() === 'DRAFT' ? 'DRAFT' : 'ACTIVE';
    const normalizedProvenance = normalizeFieldProvenanceMap(raw.fieldProvenance);

    return {
        ...raw,
        lifecycleState,
        alertsSummary: raw.alertsSummary ?? null,
        ...(operationalEligibility ? { operationalEligibility } : {}),
        ownershipSummary: raw.ownershipSummary ?? null,
        instrumentSummary: mergedInstrumentSummary,
        ...(enrichedInstrumentDigest ? { instrumentDigest: enrichedInstrumentDigest } : {}),
        ...(enrichedSernageomin ? { sernageomin: enrichedSernageomin } : {}),
        ...(normalizedProvenance ? { fieldProvenance: normalizedProvenance } : {}),
        effectiveLegalExpiryDate,
        hasLocation,
        hasExactLocation,
        locationPrecision,
        elevationM,
        hipobariaDs594Active,
        coverMediaUrl,
    };
}

const ENAMI_DOC_CATEGORIES = new Set<MiningDocumentCategory>([
    'ENAMI_PADRON',
    'ENAMI_CONTRACT',
    'ENAMI_CERTIFICATE',
    'ENAMI_ANEXO',
]);

const OFFTAKE_DOC_CATEGORIES = new Set<MiningDocumentCategory>([
    'PRIVATE_BUYER_CONTRACT',
    'MAQUILA_AGREEMENT',
]);

const LOCATION_HINT_DOC_CATEGORIES = new Set<MiningDocumentCategory>([
    'RES_SERNAGEOMIN_PM',
    'RES_SERNAGEOMIN_DM',
    'CDV',
    'CONTRATO_TERCERO',
]);

function extractPositivePageCount(raw: unknown): number | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const obj = raw as Record<string, any>;
    const candidate = obj.pageCount ?? obj.totalPages ?? obj.pageStats?.totalPages;
    const n = Number(candidate);
    if (Number.isInteger(n) && n > 0 && n <= 5000) {
        return n;
    }
    return undefined;
}

function isPrivateEconomicFactItem(fact: unknown): boolean {
    if (!fact || typeof fact !== 'object') return false;
    return isPrivateEconomicFact(fact as Record<string, any>);
}

function segregateOfftakeFacts(
    facts: DynamicContractFact[],
    extraPrivateFacts: unknown[]
): {
    operationalCriticalFacts: DynamicContractFact[];
    privateEconomicFacts: DynamicContractFact[];
} {
    const operationalCriticalFacts: DynamicContractFact[] = [];
    const privateEconomicFacts: DynamicContractFact[] = [];
    const seenPrivate = new Set<string>();

    const pushPrivate = (item: any) => {
        if (!item || typeof item !== 'object') return;
        const label = String(item.label || '').trim();
        const value = String(item.editedValue || item.value || '').trim();
        if (!label && !value) return;
        const sig = `${label.toUpperCase()}|${value.toUpperCase()}`;
        if (seenPrivate.has(sig)) return;
        seenPrivate.add(sig);
        privateEconomicFacts.push({
            ...(item as DynamicContractFact),
            value: value || String(item.value || ''),
            isPrivateEconomic: true,
            hitlApproved: true,
        });
    };

    for (const rawPriv of extraPrivateFacts) {
        pushPrivate(rawPriv);
    }

    for (const fact of facts) {
        if (isPrivateEconomicFact(fact)) {
            pushPrivate(fact);
        } else {
            operationalCriticalFacts.push(fact);
        }
    }

    return { operationalCriticalFacts, privateEconomicFacts };
}

const OPERATIONS_STRIPPED_KEYS = new Set([
    'privateLegalRecords',
    'privateEconomicFacts',
    'financialTerms',
    'dynamicFactsRefId',
    'tariffRates',
    'tariffs',
    'pricingFormula',
    'pricingTerms',
]);

function sanitizePayloadForOperations<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map((item) => sanitizePayloadForOperations(item)) as unknown as T;
    }
    if (!value || typeof value !== 'object') {
        return value;
    }
    const obj = value as Record<string, any>;
    const out: Record<string, any> = {};
    for (const [key, val] of Object.entries(obj)) {
        if (OPERATIONS_STRIPPED_KEYS.has(key)) {
            continue;
        }
        if (key === 'criticalFacts' && Array.isArray(val)) {
            out[key] = val
                .filter((item) => !isPrivateEconomicFactItem(item))
                .map((item) => sanitizePayloadForOperations(item));
            continue;
        }
        if (key === 'dynamicSections' && Array.isArray(val)) {
            out[key] = val
                .filter(
                    (sec) =>
                        sec &&
                        typeof sec === 'object' &&
                        !isPrivateEconomicSection(sec as Record<string, any>)
                )
                .map((sec) => {
                    const cleanSec = { ...(sec as Record<string, any>) };
                    if (Array.isArray(cleanSec.items)) {
                        cleanSec.items = cleanSec.items
                            .filter((item: unknown) => !isPrivateEconomicFactItem(item))
                            .map((item: unknown) => sanitizePayloadForOperations(item));
                    }
                    return sanitizePayloadForOperations(cleanSec);
                });
            continue;
        }
        if (key === 'keyClauses' && Array.isArray(val)) {
            out[key] = val
                .filter((cl) => {
                    if (!cl || typeof cl !== 'object') return false;
                    const c = cl as Record<string, any>;
                    if (c.isPrivateEconomic === true) return false;
                    return !isPrivateEconomicText(`${c.title || ''} ${c.summary || ''}`);
                })
                .map((cl) => sanitizePayloadForOperations(cl));
            continue;
        }
        if (key === 'tables' && Array.isArray(val)) {
            out[key] = val
                .filter((tb) => {
                    if (!tb || typeof tb !== 'object') return false;
                    const t = tb as Record<string, any>;
                    if (t.isPrivateEconomic === true) return false;
                    const headersText = Array.isArray(t.headers) ? t.headers.join(' ') : '';
                    return !isPrivateEconomicText(`${t.title || ''} ${headersText}`);
                })
                .map((tb) => sanitizePayloadForOperations(tb));
            continue;
        }
        if (key === 'penalties' && Array.isArray(val)) {
            out[key] = val
                .filter((pn) => {
                    if (!pn || typeof pn !== 'object') return false;
                    const p = pn as Record<string, any>;
                    if (p.isPrivateEconomic === true) return false;
                    return !isPrivateEconomicText(`${p.trigger || ''} ${p.consequence || ''}`);
                })
                .map((pn) => sanitizePayloadForOperations(pn));
            continue;
        }
        out[key] = sanitizePayloadForOperations(val);
    }
    return out as T;
}

function sanitizeEnamiPadronForOperations(raw: unknown): Record<string, any> | null {
    if (!raw || typeof raw !== 'object') return null;
    const sanitized = sanitizePayloadForOperations(raw as Record<string, any>);
    const parsed = EnamiPadronStatusSchema.safeParse(sanitized);
    if (parsed.success) {
        return parsed.data;
    }
    return {
        enrolled: Boolean(sanitized.enrolled),
        padronNumber: String(sanitized.padronNumber || ''),
        issueDate: sanitized.issueDate ?? null,
        expiryDate: sanitized.expiryDate ?? null,
        authorizedMonthlyTms: sanitized.authorizedMonthlyTms ?? null,
        enabledPlants: Array.isArray(sanitized.enabledPlants) ? sanitized.enabledPlants : [],
        modality: sanitized.modality || 'NONE',
        padronCasSha256: sanitized.padronCasSha256 ?? null,
        authorizedMinerals: Array.isArray(sanitized.authorizedMinerals)
            ? sanitized.authorizedMinerals
            : [],
        corporateGoodStandingDate: sanitized.corporateGoodStandingDate ?? null,
        legalRepPowersExpiryDate: sanitized.legalRepPowersExpiryDate ?? null,
        coordsCertPre1983Attached: Boolean(sanitized.coordsCertPre1983Attached),
        authorizedTransporters: Array.isArray(sanitized.authorizedTransporters)
            ? sanitized.authorizedTransporters
            : [],
        kairosRef: String(sanitized.kairosRef || ''),
        documents: Array.isArray(sanitized.documents) ? sanitized.documents : [],
    };
}

function computeOfftakeSummaryFromDigests(
    digests: Array<Record<string, any>>,
    nowMs: number = Date.now()
): OfftakeSummary {
    const todayIso = new Date(nowMs).toISOString().slice(0, 10);
    const todayMs = Date.parse(`${todayIso}T00:00:00.000Z`);
    const buyers: string[] = [];
    const seenBuyers = new Set<string>();
    let activeContractCount = 0;
    let totalMonthlyTms = 0;
    let hasAnyTms = false;
    let earliestExpiryDate: string | null = null;

    for (const d of digests) {
        let expiryIso: string | null = null;
        if (Array.isArray(d.extractedDeadlines)) {
            for (const dl of d.extractedDeadlines) {
                const iso = normalizeIsoDateOnly(dl?.dueDate);
                if (iso) {
                    expiryIso = computeEffectiveLegalExpiryDate(expiryIso, iso);
                }
            }
        }
        if (expiryIso) {
            const expMs = Date.parse(`${expiryIso}T00:00:00.000Z`);
            if (Number.isFinite(expMs) && expMs < todayMs) {
                continue;
            }
        }

        activeContractCount += 1;
        const buyerName = String(d.buyerEntityName || '').trim();
        if (buyerName) {
            const norm = buyerName.toLowerCase();
            if (!seenBuyers.has(norm) && buyers.length < 30) {
                seenBuyers.add(norm);
                buyers.push(buyerName.slice(0, 160));
            }
        }
        if (expiryIso) {
            earliestExpiryDate = computeEffectiveLegalExpiryDate(earliestExpiryDate, expiryIso);
        }

        if (Array.isArray(d.criticalFacts)) {
            for (const fact of d.criticalFacts) {
                const label = String(fact?.label || '').toLowerCase();
                const unit = String(fact?.unit || '').toLowerCase();
                if (
                    /\b(cupo|tonelaje|volumen|tms\/mes|tmh\/mes|mensual)\b/.test(label) ||
                    /\btms\b/.test(unit)
                ) {
                    const n = parsePositiveNumericHintForTenure(fact?.value);
                    if (n !== null && n > 0) {
                        totalMonthlyTms += n;
                        hasAnyTms = true;
                        break;
                    }
                }
            }
        }
    }

    return OfftakeSummarySchema.parse({
        activeContractCount,
        buyers,
        totalMonthlyTms: hasAnyTms ? Number(totalMonthlyTms.toFixed(3)) : null,
        earliestExpiryDate,
    });
}

function mergeEnamiPadronStatus(params: {
    existing: Record<string, any> | null | undefined;
    patch?: Partial<z.infer<typeof EnamiPadronStatusSchema>> | null;
    docCategory: EnamiPadronDocumentCategory;
    casSha256: string;
    originalFilename?: string;
    originalBytes?: number;
    optimizedBytes?: number;
    savingsPct?: number;
    nowIso: string;
}): z.infer<typeof EnamiPadronStatusSchema> {
    const prev = params.existing || {};
    const patch = params.patch || {};

    const prevDocs: EnamiPadronDocument[] = Array.isArray(prev.documents)
        ? prev.documents
              .map((d: any) => EnamiPadronDocumentSchema.safeParse(d))
              .filter((r: any) => r.success)
              .map((r: any) => r.data)
        : [];
    const patchDocs: EnamiPadronDocument[] = Array.isArray(patch.documents)
        ? patch.documents
              .map((d: any) => EnamiPadronDocumentSchema.safeParse(d))
              .filter((r: any) => r.success)
              .map((r: any) => r.data)
        : [];

    const incomingDoc: EnamiPadronDocument = EnamiPadronDocumentSchema.parse({
        category: params.docCategory,
        casSha256: params.casSha256,
        ...(params.originalFilename ? { fileName: params.originalFilename } : {}),
        ...(params.originalBytes !== undefined ? { originalBytes: params.originalBytes } : {}),
        ...(params.optimizedBytes !== undefined ? { optimizedBytes: params.optimizedBytes } : {}),
        ...(params.savingsPct !== undefined ? { savingsPct: params.savingsPct } : {}),
        uploadedAt: params.nowIso,
    });

    const docsByKey = new Map<string, EnamiPadronDocument>();
    for (const d of [...prevDocs, ...patchDocs, incomingDoc]) {
        const key = `${d.casSha256.toLowerCase()}::${d.category}`;
        const existingItem = docsByKey.get(key);
        docsByKey.set(key, existingItem ? { ...existingItem, ...d } : d);
    }

    const mergeNonEmptyStrings = (a: unknown, b: unknown): string[] => {
        const first = Array.isArray(a) ? a.map((v) => String(v || '').trim()).filter(Boolean) : [];
        const second = Array.isArray(b) ? b.map((v) => String(v || '').trim()).filter(Boolean) : [];
        if (second.length === 0) return Array.from(new Set(first));
        return Array.from(new Set([...first, ...second]));
    };

    const resolvedPadronNumber =
        String(patch.padronNumber || '').trim() || String(prev.padronNumber || '').trim();
    const resolvedKairosRef =
        String(patch.kairosRef || '').trim() || String(prev.kairosRef || '').trim();

    return EnamiPadronStatusSchema.parse({
        enrolled: patch.enrolled !== undefined ? Boolean(patch.enrolled) : true,
        padronNumber: resolvedPadronNumber,
        issueDate:
            normalizeIsoDateOnly(patch.issueDate) ??
            normalizeIsoDateOnly(prev.issueDate) ??
            null,
        expiryDate:
            normalizeIsoDateOnly(patch.expiryDate) ??
            normalizeIsoDateOnly(prev.expiryDate) ??
            null,
        authorizedMonthlyTms:
            patch.authorizedMonthlyTms !== undefined && patch.authorizedMonthlyTms !== null
                ? patch.authorizedMonthlyTms
                : prev.authorizedMonthlyTms ?? null,
        enabledPlants: mergeNonEmptyStrings(prev.enabledPlants, patch.enabledPlants),
        modality:
            patch.modality && patch.modality !== 'NONE'
                ? patch.modality
                : prev.modality && prev.modality !== 'NONE'
                ? prev.modality
                : params.docCategory === 'ENAMI_CONTRACT'
                ? 'CONTRATO_ESCRITO'
                : 'TARIFA_ENAMI_SONAMI',
        padronCasSha256:
            params.docCategory === 'ENAMI_PADRON'
                ? patch.padronCasSha256 || params.casSha256
                : prev.padronCasSha256 || patch.padronCasSha256 || params.casSha256,
        authorizedMinerals: mergeNonEmptyStrings(prev.authorizedMinerals, patch.authorizedMinerals),
        corporateGoodStandingDate:
            normalizeIsoDateOnly(patch.corporateGoodStandingDate) ??
            normalizeIsoDateOnly(prev.corporateGoodStandingDate) ??
            null,
        legalRepPowersExpiryDate:
            normalizeIsoDateOnly(patch.legalRepPowersExpiryDate) ??
            normalizeIsoDateOnly(prev.legalRepPowersExpiryDate) ??
            null,
        coordsCertPre1983Attached: Boolean(
            patch.coordsCertPre1983Attached ?? prev.coordsCertPre1983Attached
        ),
        authorizedTransporters: mergeNonEmptyStrings(
            prev.authorizedTransporters,
            patch.authorizedTransporters
        ),
        kairosRef: resolvedKairosRef,
        documents: Array.from(docsByKey.values()),
    });
}

function normalizeChileanDatum(raw?: unknown): ChileanGeodeticDatum {
    const up = String(raw || '')
        .trim()
        .toUpperCase()
        .replace(/[\s_-]+/g, '');
    if (up.includes('PSAD56') || up.includes('1956')) return 'PSAD56';
    if (up.includes('SAD69') || up.includes('1969')) return 'SAD69';
    if (up.includes('WGS84')) return 'WGS84';
    return 'SIRGAS_CHILE';
}

function resolveExactGeoFixFromLocationHints(
    rawHints: unknown,
    fallbackRegion?: string
): { geoFix: CanonicalGeoFix; commune?: string; region?: string; elevationM?: number | null } | null {
    if (!rawHints || typeof rawHints !== 'object' || Array.isArray(rawHints)) return null;
    const h = rawHints as Record<string, any>;
    const commune = typeof h.commune === 'string' && h.commune.trim() ? h.commune.trim() : undefined;
    const region = typeof h.region === 'string' && h.region.trim() ? h.region.trim() : undefined;
    const elevationM =
        typeof h.elevationM === 'number' && Number.isFinite(h.elevationM) && h.elevationM >= -1000 && h.elevationM <= 12000
            ? Math.round(h.elevationM * 10) / 10
            : null;

    // 0. Vértices UTM (prioridad Boca Mina / Acceso, luego centroide de polígono L1..L6)
    if (Array.isArray(h.utmVertices) && h.utmVertices.length > 0) {
        const vertices = sanitizeUtmVerticesArray(h.utmVertices);
        if (vertices.length > 0) {
            const parseZone = (z: unknown): number => {
                if (typeof z === 'number' && Number.isInteger(z) && z >= 17 && z <= 20) return z;
                const m = String(z || '').match(/\b(17|18|19|20)\b/);
                return m ? Number(m[1]) : 19;
            };
            const boca = vertices.find((v) =>
                /BOCA\s*MINA|PORTAL|ACCESO|LABOR|MINA\b/i.test(`${v.kind || ''} ${v.label || ''}`)
            );
            const target = boca || vertices[0];
            const polyVerts = vertices.filter((v) =>
                /^(?:L|V|H|P)\s*\d+$|VERTICE|POLIGONO|CONCESION/i.test(`${v.label || ''} ${v.kind || ''}`)
            );
            const useEasting = !boca && polyVerts.length >= 3
                ? polyVerts.reduce((s, v) => s + v.eastingM, 0) / polyVerts.length
                : target.eastingM;
            const useNorthing = !boca && polyVerts.length >= 3
                ? polyVerts.reduce((s, v) => s + v.northingM, 0) / polyVerts.length
                : target.northingM;
            const zone = parseZone(target.zone ?? h.utmZone);
            const datum = normalizeChileanDatum(target.datum ?? h.datum);
            const { lat, lng } = utmToWgs84WithDatum(useEasting, useNorthing, zone, 'S', datum);
            if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -80 && lat <= 84) {
                const resolvedElev =
                    typeof target.elevationM === 'number' && Number.isFinite(target.elevationM)
                        ? target.elevationM
                        : elevationM;
                return {
                    geoFix: buildCanonicalGeoFix({
                        lat: Number(lat.toFixed(6)),
                        lng: Number(lng.toFixed(6)),
                        altitudeM: resolvedElev,
                        source: 'MANUAL_INPUT',
                        forcedZone: zone,
                    }),
                    commune,
                    region,
                    elevationM: resolvedElev,
                };
            }
        }
    }

    if (
        typeof h.lat === 'number' &&
        Number.isFinite(h.lat) &&
        typeof h.lng === 'number' &&
        Number.isFinite(h.lng) &&
        h.lat >= -80 &&
        h.lat <= 84 &&
        h.lng >= -180 &&
        h.lng <= 180
    ) {
        return {
            geoFix: buildCanonicalGeoFix({
                lat: Number(h.lat.toFixed(6)),
                lng: Number(h.lng.toFixed(6)),
                altitudeM: elevationM,
                source: 'MANUAL_INPUT',
            }),
            commune,
            region,
            elevationM,
        };
    }

    if (typeof h.gpsCoordinate === 'string' && h.gpsCoordinate.trim()) {
        const m = h.gpsCoordinate
            .trim()
            .match(/(-?\d{1,2}(?:[.,]\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:[.,]\d+)?)/);
        if (m) {
            const lat = Number(m[1].replace(',', '.'));
            const lng = Number(m[2].replace(',', '.'));
            if (
                Number.isFinite(lat) &&
                Number.isFinite(lng) &&
                lat >= -80 &&
                lat <= 84 &&
                lng >= -180 &&
                lng <= 180
            ) {
                return {
                    geoFix: buildCanonicalGeoFix({
                        lat: Number(lat.toFixed(6)),
                        lng: Number(lng.toFixed(6)),
                        altitudeM: elevationM,
                        source: 'MANUAL_INPUT',
                    }),
                    commune,
                    region,
                    elevationM,
                };
            }
        }
    }

    if (
        typeof h.eastingM === 'number' &&
        Number.isFinite(h.eastingM) &&
        h.eastingM > 0 &&
        typeof h.northingM === 'number' &&
        Number.isFinite(h.northingM) &&
        h.northingM > 0
    ) {
        const zone =
            typeof h.utmZone === 'number' &&
            Number.isInteger(h.utmZone) &&
            h.utmZone >= 1 &&
            h.utmZone <= 60
                ? h.utmZone
                : 19;
        const datum = normalizeChileanDatum(h.datum);
        const { lat, lng } = utmToWgs84WithDatum(h.eastingM, h.northingM, zone, 'S', datum);
        if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -80 && lat <= 84) {
            return {
                geoFix: buildCanonicalGeoFix({
                    lat: Number(lat.toFixed(6)),
                    lng: Number(lng.toFixed(6)),
                    altitudeM: elevationM,
                    source: 'MANUAL_INPUT',
                    forcedZone: zone,
                }),
                commune,
                region,
                elevationM,
            };
        }
    }

    if (typeof h.utmCoordinate === 'string' && h.utmCoordinate.trim()) {
        const parsedUtm =
            parseChileanUtmFlexible(h.utmCoordinate, region || fallbackRegion) ||
            parseChileanUtmString(h.utmCoordinate, region || fallbackRegion);
        if (parsedUtm) {
            const { lat, lng } = utmToWgs84WithDatum(
                parsedUtm.eastingM,
                parsedUtm.northingM,
                parsedUtm.zone,
                parsedUtm.hemisphere,
                parsedUtm.datum
            );
            if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -80 && lat <= 84) {
                return {
                    geoFix: buildCanonicalGeoFix({
                        lat: Number(lat.toFixed(6)),
                        lng: Number(lng.toFixed(6)),
                        altitudeM: elevationM,
                        source: 'MANUAL_INPUT',
                        forcedZone: parsedUtm.zone,
                    }),
                    commune,
                    region,
                    elevationM,
                };
            }
        }
    }

    return null;
}

function resolveOnboardingInstrumentAndSernageomin(params: {
    rawBody: Record<string, any>;
    sernageominInput?: Partial<SernageominMetadata> | null;
    instrumentDigestInput?: InstrumentDigest | null;
    hasInstrumentDocument: boolean;
    projectCodeInput?: string;
    mineralTargetsInput?: string[];
    tenureRol?: string | null;
    tenureSurfaceHa?: number | null;
}): {
    mergedSernageomin: SernageominMetadata;
    resolvedInstrumentDigest: InstrumentDigest | null;
    expiryBasis: ExpiryBasis;
    resolvedProjectCode: string;
    resolvedMineralTargets: string[];
} {
    const {
        rawBody,
        sernageominInput,
        instrumentDigestInput,
        hasInstrumentDocument,
        projectCodeInput,
        mineralTargetsInput,
        tenureRol,
        tenureSurfaceHa,
    } = params;

    const rawSern =
        rawBody?.sernageomin && typeof rawBody.sernageomin === 'object'
            ? (rawBody.sernageomin as Record<string, any>)
            : {};
    const rawDig =
        rawBody?.instrumentDigest && typeof rawBody.instrumentDigest === 'object'
            ? (rawBody.instrumentDigest as Record<string, any>)
            : {};

    const resolutionDate =
        normalizeIsoDateOnly(sernageominInput?.resolutionDate ?? instrumentDigestInput?.resolutionDate) ??
        null;
    const explicitExpiryDate =
        normalizeIsoDateOnly(sernageominInput?.expiryDate ?? instrumentDigestInput?.expiryDate) ??
        null;
    const notificationDate =
        normalizeIsoDateOnly(rawSern.notificationDate ?? rawDig.notificationDate) ?? null;
    const usefulLifeYears =
        instrumentDigestInput?.usefulLifeYears ?? rawSern.usefulLifeYears ?? null;
    const rawExpiryText =
        [
            rawDig.rawExpiryText,
            rawSern.rawExpiryText,
            instrumentDigestInput?.executiveSummary,
            ...(instrumentDigestInput?.criticalFacts || []).map(
                (f) => `${f.label}: ${f.value} ${f.verbatimExcerpt}`
            ),
        ]
            .filter(Boolean)
            .join('\n') || null;

    const derived = deriveInstrumentExpiryDate({
        explicitExpiryDate,
        resolutionDate,
        notificationDate,
        usefulLifeYears,
        rawText: rawExpiryText,
    });

    const resolvedExpiryDate = derived.expiryDate;
    const resolvedExpiryBasis: ExpiryBasis =
        explicitExpiryDate &&
        instrumentDigestInput?.expiryBasis &&
        instrumentDigestInput.expiryBasis !== 'UNVERIFIED'
            ? instrumentDigestInput.expiryBasis
            : derived.expiryBasis;

    const resolvedClosurePlanResolution =
        String(
            sernageominInput?.closurePlanResolution ||
                instrumentDigestInput?.closurePlanResolution ||
                ''
        ).trim();
    const resolvedClosurePlanType =
        (sernageominInput?.closurePlanType && sernageominInput.closurePlanType !== 'PENDING'
            ? sernageominInput.closurePlanType
            : null) ??
        instrumentDigestInput?.closurePlanType ??
        sernageominInput?.closurePlanType ??
        'PENDING';
    const resolvedRcaNumber =
        String(sernageominInput?.rcaNumber || instrumentDigestInput?.rcaNumber || '').trim();
    const resolvedArt21NoticeDate =
        normalizeIsoDateOnly(
            sernageominInput?.art21NoticeDate ?? instrumentDigestInput?.art21NoticeDate
        ) ?? null;

    const mergedSernageomin: SernageominMetadata = SernageominMetadataSchema.parse({
        resolutionNumber:
            sernageominInput?.resolutionNumber || instrumentDigestInput?.resolutionNumber || '',
        resolutionDate,
        expiryDate: resolvedExpiryDate,
        authorizedMonthlyTpm:
            instrumentDigestInput?.authorizedMonthlyTpm ??
            sernageominInput?.authorizedMonthlyTpm ??
            null,
        art21NoticeDate: resolvedArt21NoticeDate,
        art21NoticeCasSha256: sernageominInput?.art21NoticeCasSha256 ?? null,
        closurePlanResolution: resolvedClosurePlanResolution,
        closurePlanType: resolvedClosurePlanType,
        rcaNumber: resolvedRcaNumber,
        financialGuaranteeExpiryDate:
            normalizeIsoDateOnly(sernageominInput?.financialGuaranteeExpiryDate) ?? null,
        quinquennialAuditDueDate:
            normalizeIsoDateOnly(sernageominInput?.quinquennialAuditDueDate) ?? null,
        tempSuspensionStartDate:
            normalizeIsoDateOnly(sernageominInput?.tempSuspensionStartDate) ?? null,
        tempSuspensionMaxMonths: sernageominInput?.tempSuspensionMaxMonths ?? null,
        resolutionCasSha256:
            sernageominInput?.resolutionCasSha256 ??
            instrumentDigestInput?.casSha256 ??
            (hasInstrumentDocument ? 'd'.repeat(64) : null),
    });

    const resolvedProjectCode =
        String(projectCodeInput || '').trim() ||
        String(instrumentDigestInput?.projectCode || '').trim();
    const resolvedMineralTargets =
        Array.isArray(mineralTargetsInput) && mineralTargetsInput.length > 0
            ? mineralTargetsInput
            : Array.isArray(instrumentDigestInput?.mineralTargets)
            ? instrumentDigestInput!.mineralTargets
            : [];

    const firstCovered = instrumentDigestInput?.concessionsCovered?.[0];
    const resolvedDigestRol =
        instrumentDigestInput?.rolNacionalMinero ||
        firstCovered?.rolNacionalMinero ||
        (String(tenureRol || '').trim() || null);
    const resolvedDigestSurfaceHa =
        instrumentDigestInput?.surfaceHa ??
        firstCovered?.surfaceHa ??
        (typeof tenureSurfaceHa === 'number' && tenureSurfaceHa > 0 ? tenureSurfaceHa : null);

    const resolvedInstrumentDigest: InstrumentDigest | null = instrumentDigestInput
        ? InstrumentDigestSchema.parse({
              ...instrumentDigestInput,
              resolutionNumber:
                  instrumentDigestInput.resolutionNumber ||
                  mergedSernageomin.resolutionNumber ||
                  null,
              resolutionDate: mergedSernageomin.resolutionDate ?? null,
              expiryDate: resolvedExpiryDate,
              expiryBasis: resolvedExpiryBasis,
              authorizedMonthlyTpm: mergedSernageomin.authorizedMonthlyTpm ?? null,
              rolNacionalMinero: resolvedDigestRol,
              surfaceHa: resolvedDigestSurfaceHa,
              concessionsCovered: instrumentDigestInput.concessionsCovered || [],
              mineralTargets: resolvedMineralTargets,
              projectCode: resolvedProjectCode || null,
              closurePlanResolution: resolvedClosurePlanResolution || null,
              closurePlanType: resolvedClosurePlanType,
              rcaNumber: resolvedRcaNumber || null,
              art21NoticeDate: resolvedArt21NoticeDate,
          })
        : null;

    return {
        mergedSernageomin,
        resolvedInstrumentDigest,
        expiryBasis: resolvedExpiryBasis,
        resolvedProjectCode,
        resolvedMineralTargets,
    };
}

const UpdateProjectLocationPayloadSchema = z
    .object({
        mode: z.enum(['UTM', 'WGS84']),
        eastingM: z.number().finite().positive().max(1_000_000).optional(),
        northingM: z.number().finite().positive().max(10_000_000).optional(),
        zone: z.number().int().min(1).max(60).optional(),
        hemisphere: z.enum(['N', 'S']).optional().default('S'),
        datum: z
            .enum(['WGS84', 'SIRGAS_CHILE', 'PSAD56', 'SAD69'])
            .optional()
            .default('SIRGAS_CHILE'),
        lat: z.number().finite().min(-80).max(84).optional(),
        lng: z.number().finite().min(-180).max(180).optional(),
        altitudeM: z.number().finite().min(-1000).max(12000).nullable().optional(),
        confirmationKeyword: z.literal('ACTUALIZAR'),
        stepUpProof: z.string().trim().min(16).max(256),
    })
    .superRefine((data, ctx) => {
        if (data.mode === 'UTM') {
            if (typeof data.eastingM !== 'number' || typeof data.northingM !== 'number') {
                ctx.addIssue({
                    code: 'custom',
                    path: ['eastingM'],
                    message: 'Modo UTM requiere coordenadas eastingM y northingM válidas.',
                });
            }
            if (typeof data.zone !== 'number') {
                ctx.addIssue({
                    code: 'custom',
                    path: ['zone'],
                    message: 'Modo UTM requiere huso (zone) válido (1..60).',
                });
            }
        } else if (typeof data.lat !== 'number' || typeof data.lng !== 'number') {
            ctx.addIssue({
                code: 'custom',
                path: ['lat'],
                message: 'Modo WGS84 requiere coordenadas lat y lng válidas.',
            });
        }
    });

interface ResolvedB2BContext {
    uid: string;
    email: string;
    tenantId: string;
    accountData: Record<string, any>;
    operationalTopology: OperationalTopology;
    maxSites: number;
    role: string;
    b2bScope?: B2BScope;
    assignedProjectIds: string[];
    isSuperAdmin: boolean;
    isDevRoot: boolean;
    isAccountOwner: boolean;
    canAdminB2B: boolean;
}

interface B2BScopedRequest extends Request {
    user?: any;
    b2bContext?: ResolvedB2BContext;
}

function normalizeTopology(raw: unknown): OperationalTopology {
    const val = String(raw || '').trim().toUpperCase();
    return val === 'MULTI_SITE_SEGREGATED' ? 'MULTI_SITE_SEGREGATED' : 'SINGLE_SITE_INTEGRATED';
}

function normalizeB2BScope(raw: unknown): B2BScope | undefined {
    const val = String(raw || '').trim().toUpperCase();
    if (
        val === 'CONTRACTUAL_ADMIN' ||
        val === 'OPERATIONS_MANAGER' ||
        val === 'FIELD_WORKER' ||
        val === 'SITE_AUDITOR'
    ) {
        return val;
    }
    return undefined;
}

function buildPassiveModuleSnapshot(
    project: Partial<MiningProjectProfile> & { projectId: string; tenantId: string; projectName: string }
) {
    return PassiveModuleSnapshotSchema.parse({
        projectId: project.projectId,
        tenantId: project.tenantId,
        projectName: project.projectName,
        operationalStatus: project.operationalStatus || 'ACTIVE',
        regulatoryStage: project.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
        authorizedMonthlyTpm: project.sernageomin?.authorizedMonthlyTpm ?? null,
        effectiveManagerUid:
            project.effectiveManagerUid ??
            project.actingManagerUid ??
            project.primaryManagerUid ??
            null,
        assignedMemberIds: Array.isArray(project.assignedMemberIds) ? project.assignedMemberIds : [],
        updatedAt: new Date().toISOString(),
    });
}

function resolveEffectiveManagerUid(params: {
    primaryManagerUid?: string | null;
    actingManagerUid?: string | null;
    actingValidUntil?: string | null;
    nowMs?: number;
}): string | null {
    const nowMs = params.nowMs ?? Date.now();
    const acting = String(params.actingManagerUid || '').trim();
    if (acting) {
        const untilRaw = String(params.actingValidUntil || '').trim();
        if (!untilRaw) return acting;
        const untilMs = Date.parse(untilRaw.length === 10 ? `${untilRaw}T23:59:59.999Z` : untilRaw);
        if (Number.isFinite(untilMs) && untilMs >= nowMs) {
            return acting;
        }
    }
    const primary = String(params.primaryManagerUid || '').trim();
    return primary || null;
}

/**
 * Middleware dedicado de resolución multi-tenant B2B Core (independiente de `opermaq` entitlements).
 */
async function resolveB2BRequestContext(
    req: B2BScopedRequest,
    res: Response,
    next: NextFunction
) {
    try {
        const user = req.user || {};
        const uid = String(user.uid || '').trim();
        if (!uid) {
            return res.status(401).json({ error: 'Sesión autenticada requerida.' });
        }

        const email = String(user.email || '').trim().toLowerCase();
        const emailVerifiedOk = user.email_verified !== false;
        const tokenRole = String(user.role || '').trim().toUpperCase();

        const isDevRoot =
            user.isMasterDev === true ||
            tokenRole === 'DEV_ROOT' ||
            uid === 'dev-master-root-uid' ||
            (emailVerifiedOk && email === 'dev@minreport.com');

        const isSuperAdmin =
            !isDevRoot &&
            (user.admin === true ||
                tokenRole === 'SUPER_ADMIN' ||
                uid === 'super-admin-uid' ||
                (emailVerifiedOk &&
                    (email === 'admin@minreport.com' || email === env.SUPER_ADMIN_EMAIL.toLowerCase())));

        const userSnap = await db.collection('users').doc(uid).get().catch(() => null);
        const userData = userSnap?.exists ? userSnap.data() || {} : {};
        const userRoleUpper = String(userData.role || '').trim().toUpperCase();
        const userClassLower = String(user.classification || userData.classification || '')
            .trim()
            .toLowerCase();
        const userStatusUpper = String(userData.status || 'ACTIVE').trim().toUpperCase();

        if (
            !isSuperAdmin &&
            !isDevRoot &&
            (userStatusUpper === 'SUSPENDED' ||
                userStatusUpper === 'REVOKED' ||
                userStatusUpper === 'INACTIVE' ||
                userStatusUpper === 'DELETED')
        ) {
            return res.status(403).json({
                error: `Usuario en estado ${userStatusUpper}.`,
                code: `USER_${userStatusUpper}`,
            });
        }

        const isEduUser =
            !isSuperAdmin &&
            !isDevRoot &&
            (user.isEduSandbox === true ||
                userData.isEduSandbox === true ||
                userClassLower === 'edu' ||
                tokenRole === 'STUDENT' ||
                tokenRole === 'PROFESSOR' ||
                userRoleUpper === 'STUDENT' ||
                userRoleUpper === 'PROFESSOR');
        if (isEduUser) {
            return res.status(403).json({
                error: 'Entorno 5º EDU aislado: acceso denegado al módulo B2B.',
                code: 'EDU_SANDBOX_FORBIDDEN',
            });
        }

        const isTestPilot =
            !isSuperAdmin &&
            !isDevRoot &&
            (tokenRole === 'TEST_PILOT' ||
                userRoleUpper === 'TEST_PILOT' ||
                user.isTestPilot === true ||
                userClassLower === 'test-pilot');

        if (isTestPilot) {
            const candidatePilotExpiry = user.pilotExpiresAt ?? userData.pilotExpiresAt;
            let isPilotExpired = evaluatePilotExpiration(candidatePilotExpiry);
            if (!isPilotExpired) {
                const pilotsSnap = await db
                    .collection('test_pilots')
                    .where('userId', '==', uid)
                    .get()
                    .catch(() => null);
                if (pilotsSnap && !pilotsSnap.empty) {
                    const docs = pilotsSnap.docs.map((d) => d.data() || {});
                    const activeDocs = docs.filter(
                        (p) => String(p.status || '').toUpperCase() === 'ACTIVE'
                    );
                    if (
                        activeDocs.length > 0 &&
                        activeDocs.every((p) => evaluatePilotExpiration(p.expiresAt))
                    ) {
                        isPilotExpired = true;
                    }
                }
            }
            if (isPilotExpired) {
                return res.status(403).json({
                    error: 'Cuenta 3º TEST-PILOT expirada.',
                    code: 'PILOT_ACCOUNT_EXPIRED',
                });
            }
        }

        const requestedTenantId = String(
            req.headers['x-active-account-id'] ||
                req.headers['x-tenant-id'] ||
                req.body?.tenantId ||
                req.body?.accountId ||
                req.query?.tenantId ||
                ''
        ).trim();

        const resolvedTenantId =
            requestedTenantId ||
            String(user.activeAccountId || '').trim() ||
            String(userData.lastActiveAccountId || '').trim() ||
            String(userData.primaryAccountId || '').trim() ||
            String(userData.memberships?.[0]?.accountId || '').trim();

        if (!resolvedTenantId) {
            return res.status(403).json({
                error: 'No se pudo determinar la cuenta B2B activa (X-Active-Account-Id).',
                code: 'TENANT_REQUIRED',
            });
        }

        if (isTestPilot && !resolvedTenantId.startsWith('pilot-')) {
            return res.status(403).json({
                error: 'Aislamiento TEST-PILOT: acceso denegado fuera del sandbox pilot-*.',
                code: 'PILOT_SANDBOX_ISOLATION',
            });
        }

        const accSnap = await db.collection('accounts').doc(resolvedTenantId).get();
        if (!accSnap.exists) {
            return res.status(404).json({
                error: 'Cuenta B2B no encontrada.',
                code: 'ACCOUNT_NOT_FOUND',
            });
        }

        const accountData = accSnap.data() || {};
        const accountType = String(accountData.type || '').trim().toUpperCase();
        const accountClass = String(accountData.classification || '').trim().toLowerCase();
        if (
            !isSuperAdmin &&
            !isDevRoot &&
            (accountData.isEduSandbox === true ||
                accountType === 'EDUCATIONAL' ||
                accountClass === 'edu')
        ) {
            return res.status(403).json({
                error: 'Entorno 5º EDU aislado: acceso denegado al módulo B2B.',
                code: 'EDU_SANDBOX_FORBIDDEN',
            });
        }

        if (isTestPilot) {
            const accountIsPilot =
                resolvedTenantId.startsWith('pilot-') ||
                accountData.isTestPilot === true ||
                accountClass === 'test-pilot';
            if (!accountIsPilot) {
                return res.status(403).json({
                    error: 'Aislamiento TEST-PILOT: cuenta fuera de sandbox autorizado.',
                    code: 'PILOT_SANDBOX_ISOLATION',
                });
            }
            if (accountData.pilotExpiresAt && evaluatePilotExpiration(accountData.pilotExpiresAt)) {
                return res.status(403).json({
                    error: 'Cuenta 3º TEST-PILOT expirada.',
                    code: 'PILOT_ACCOUNT_EXPIRED',
                });
            }
        }

        const accountStatus = String(accountData.status || 'ACTIVE').trim().toUpperCase();
        if (
            !isSuperAdmin &&
            !isDevRoot &&
            (accountStatus === 'PENDING_APPROVAL' ||
                accountStatus === 'SUSPENDED' ||
                accountStatus === 'REJECTED' ||
                accountStatus === 'REVOKED')
        ) {
            return res.status(403).json({
                error: `Cuenta organizacional en estado ${accountStatus}.`,
                code: `ACCOUNT_${accountStatus}`,
            });
        }

        const memberSnap = await db
            .collection('accounts')
            .doc(resolvedTenantId)
            .collection('members')
            .doc(uid)
            .get()
            .catch(() => null);
        const memberData = memberSnap?.exists ? memberSnap.data() || {} : null;

        const memberStatus = String(memberData?.status || 'ACTIVE').trim().toUpperCase();
        const isMemberInactive = Boolean(
            memberData &&
                (memberStatus === 'SUSPENDED' ||
                    memberStatus === 'REVOKED' ||
                    memberStatus === 'INACTIVE' ||
                    memberStatus === 'DELETED')
        );
        if (!isSuperAdmin && !isDevRoot && isMemberInactive) {
            return res.status(403).json({
                error: `Membresía organizacional en estado ${memberStatus}.`,
                code: 'MEMBER_INACTIVE',
            });
        }

        const rawMembershipEntry = Array.isArray(userData.memberships)
            ? userData.memberships.find((m: any) => m?.accountId === resolvedTenantId)
            : undefined;
        const membershipStatus = String(rawMembershipEntry?.status || 'ACTIVE').trim().toUpperCase();
        const membership =
            rawMembershipEntry &&
            membershipStatus !== 'SUSPENDED' &&
            membershipStatus !== 'REVOKED' &&
            membershipStatus !== 'INACTIVE' &&
            membershipStatus !== 'DELETED'
                ? rawMembershipEntry
                : undefined;

        const hasActiveMember = Boolean(memberData && !isMemberInactive);
        const isAccountOwner = String(accountData.ownerId || '').trim() === uid;

        if (!isSuperAdmin && !isDevRoot && !isAccountOwner && !hasActiveMember && !membership) {
            return res.status(403).json({
                error: 'Acceso denegado: el usuario no pertenece a la cuenta B2B solicitada.',
                code: 'TENANT_ACCESS_DENIED',
            });
        }

        const role = String(
            memberData?.role ||
                membership?.role ||
                (isAccountOwner ? 'OWNER' : '') ||
                tokenRole ||
                'OPERATOR'
        )
            .trim()
            .toUpperCase();

        const b2bScope =
            normalizeB2BScope(memberData?.b2bScope) ||
            normalizeB2BScope(membership?.b2bScope) ||
            normalizeB2BScope(user.b2bScope) ||
            (isAccountOwner || role === 'OWNER' ? 'CONTRACTUAL_ADMIN' : undefined);

        const rawAssigned: unknown[] = Array.isArray(memberData?.assignedProjectIds)
            ? memberData.assignedProjectIds
            : Array.isArray(membership?.assignedProjectIds)
            ? membership.assignedProjectIds
            : [];
        const assignedProjectIds: string[] = Array.from(
            new Set(rawAssigned.map((p) => String(p || '').trim()).filter((p): p is string => p.length > 0))
        );

        const operationalTopology = normalizeTopology(accountData.operationalTopology);
        const maxSites =
            typeof accountData.maxSites === 'number' && accountData.maxSites > 0
                ? Math.floor(accountData.maxSites)
                : operationalTopology === 'MULTI_SITE_SEGREGATED'
                ? 25
                : 1;

        const isExplicitNonAdminScope =
            b2bScope === 'OPERATIONS_MANAGER' ||
            b2bScope === 'FIELD_WORKER' ||
            b2bScope === 'SITE_AUDITOR';

        const canAdminB2B =
            isSuperAdmin ||
            isDevRoot ||
            isAccountOwner ||
            b2bScope === 'CONTRACTUAL_ADMIN' ||
            (!isExplicitNonAdminScope &&
                (role === 'OWNER' ||
                    (role === 'ADMIN' && operationalTopology === 'SINGLE_SITE_INTEGRATED')));

        req.b2bContext = {
            uid,
            email: email || String(memberData?.email || userData.email || '').trim().toLowerCase(),
            tenantId: resolvedTenantId,
            accountData,
            operationalTopology,
            maxSites,
            role,
            b2bScope,
            assignedProjectIds,
            isSuperAdmin,
            isDevRoot,
            isAccountOwner,
            canAdminB2B,
        };

        return next();
    } catch (err: any) {
        console.error('[B2B-PROJECTS] Error resolviendo contexto B2B:', err?.message);
        return res.status(500).json({ error: 'Error resolviendo contexto de cuenta B2B.' });
    }
}

function requireContractualAdmin(req: B2BScopedRequest, res: Response, next: NextFunction) {
    const ctx = req.b2bContext;
    if (!ctx || !ctx.canAdminB2B) {
        return res.status(403).json({
            error: 'Acceso restringido a Administrador Contractual B2B (OWNER / CONTRACTUAL_ADMIN).',
            code: 'CONTRACTUAL_ADMIN_REQUIRED',
        });
    }
    return next();
}

function canAccessProject(ctx: ResolvedB2BContext, projectId: string, projectData?: Record<string, any>): boolean {
    if (ctx.canAdminB2B) return true;
    if (ctx.assignedProjectIds.includes(projectId)) return true;
    if (projectData) {
        const uid = ctx.uid;
        if (
            String(projectData.primaryManagerUid || '') === uid ||
            String(projectData.actingManagerUid || '') === uid ||
            String(projectData.effectiveManagerUid || '') === uid ||
            (Array.isArray(projectData.assignedMemberIds) && projectData.assignedMemberIds.includes(uid))
        ) {
            return true;
        }
    }
    return false;
}

function canMutateOperationalGis(
    ctx: ResolvedB2BContext,
    projectId: string,
    projectData?: Record<string, any>
): boolean {
    if (ctx.canAdminB2B) return true;
    return ctx.b2bScope === 'OPERATIONS_MANAGER' && canAccessProject(ctx, projectId, projectData);
}

function normalizeAndMeasureGisFeature(params: {
    kind: SiteGisFeatureKind;
    vertices: SiteGisVertex[];
    radiusM?: number | null;
    encodedPolyline?: string | null;
    clientMetrics?: Partial<SiteGisMetrics> | null;
}): {
    vertices: SiteGisVertex[];
    metrics: SiteGisMetrics;
    epsg: string | null;
    gradeAlert: boolean;
    rampCriticalAlert: boolean;
    slopeAlert: boolean;
} {
    const normalizedVertices: SiteGisVertex[] = params.vertices.map((v) => {
        let utmFormatted: string | undefined = v.utmFormatted;
        if (v.lat >= -80 && v.lat <= 84) {
            try {
                utmFormatted = wgs84ToUtm(v.lat, v.lng).formatted;
            } catch {
                // Mantener sin UTM si está fuera de banda
            }
        }
        return {
            lat: Number(v.lat.toFixed(7)),
            lng: Number(v.lng.toFixed(7)),
            ...(v.altM !== undefined ? { altM: v.altM } : {}),
            ...(utmFormatted ? { utmFormatted } : {}),
        };
    });

    const metrics: SiteGisMetrics = {};
    let epsg: string | null = null;

    if (normalizedVertices.length > 0 && normalizedVertices[0].lat >= -80 && normalizedVertices[0].lat <= 84) {
        try {
            epsg = wgs84ToUtm(normalizedVertices[0].lat, normalizedVertices[0].lng).epsg;
        } catch {
            epsg = null;
        }
    }

    const cm = params.clientMetrics || {};
    if (params.kind === 'FREE_TRACK' || params.kind === 'ROAD_ROUTE') {
        const lineVertices =
            params.kind === 'ROAD_ROUTE' && params.encodedPolyline
                ? decodeEncodedPolylineLatLng(params.encodedPolyline)
                : normalizedVertices;
        const poly = computePolylineMetrics(lineVertices.length >= 2 ? lineVertices : normalizedVertices);
        metrics.distanceM = poly.distanceM;
        metrics.bearingDeg = poly.bearingDeg;
        if (poly.epsg) epsg = poly.epsg;
    } else if (params.kind === 'POLYGON') {
        const areaRes = computePolygonMetrics(normalizedVertices);
        metrics.areaM2 = areaRes.areaM2;
        metrics.areaHa = areaRes.areaHa;
        metrics.perimeterM = areaRes.perimeterM;
        if (areaRes.epsg) epsg = areaRes.epsg;
    } else if (params.kind === 'BLAST_RADIUS') {
        const r = typeof params.radiusM === 'number' && Number.isFinite(params.radiusM) && params.radiusM > 0
            ? params.radiusM
            : 0;
        const ringRes = generateBlastRadiusRing(normalizedVertices[0], r, 64);
        metrics.areaM2 = ringRes.areaM2;
        metrics.areaHa = ringRes.areaHa;
        metrics.perimeterM = ringRes.perimeterM;
    }

    if (typeof cm.elevationGainM === 'number' && Number.isFinite(cm.elevationGainM) && cm.elevationGainM >= 0) {
        metrics.elevationGainM = Math.round(cm.elevationGainM * 10) / 10;
    }
    if (typeof cm.elevationLossM === 'number' && Number.isFinite(cm.elevationLossM) && cm.elevationLossM >= 0) {
        metrics.elevationLossM = Math.round(cm.elevationLossM * 10) / 10;
    }
    if (typeof cm.maxGradePct === 'number' && Number.isFinite(cm.maxGradePct) && cm.maxGradePct >= 0) {
        metrics.maxGradePct = Math.round(cm.maxGradePct * 10) / 10;
    }
    if (typeof cm.maxSlopeDeg === 'number' && Number.isFinite(cm.maxSlopeDeg) && cm.maxSlopeDeg >= 0 && cm.maxSlopeDeg <= 90) {
        metrics.maxSlopeDeg = Math.round(cm.maxSlopeDeg * 10) / 10;
    }
    if (typeof cm.durationMin === 'number' && Number.isFinite(cm.durationMin) && cm.durationMin >= 0) {
        metrics.durationMin = Math.round(cm.durationMin);
    }
    if (
        typeof cm.heavyVehicleDurationMin === 'number' &&
        Number.isFinite(cm.heavyVehicleDurationMin) &&
        cm.heavyVehicleDurationMin >= 0
    ) {
        metrics.heavyVehicleDurationMin = Math.round(cm.heavyVehicleDurationMin);
    }
    if (typeof cm.hasUnpavedApproachWarning === 'boolean') {
        metrics.hasUnpavedApproachWarning = cm.hasUnpavedApproachWarning;
    }

    const gradeAlert = typeof metrics.maxGradePct === 'number' && metrics.maxGradePct > RAMP_ALERT_GRADE_PCT;
    const rampCriticalAlert =
        typeof metrics.maxGradePct === 'number' && metrics.maxGradePct > RAMP_CRITICAL_ALERT_GRADE_PCT;
    const slopeAlert = typeof metrics.maxSlopeDeg === 'number' && metrics.maxSlopeDeg > SLOPE_ALERT_DEG;

    return {
        vertices: normalizedVertices,
        metrics,
        epsg,
        gradeAlert,
        rampCriticalAlert,
        slopeAlert,
    };
}

function summarizeGisMetricsForAudit(metrics: SiteGisMetrics): Record<string, number | boolean> {
    const summary: Record<string, number | boolean> = {};
    if (typeof metrics.distanceM === 'number') summary.distanceM = metrics.distanceM;
    if (typeof metrics.areaM2 === 'number') summary.areaM2 = metrics.areaM2;
    if (typeof metrics.areaHa === 'number') summary.areaHa = metrics.areaHa;
    if (typeof metrics.perimeterM === 'number') summary.perimeterM = metrics.perimeterM;
    if (typeof metrics.maxGradePct === 'number') summary.maxGradePct = metrics.maxGradePct;
    if (typeof metrics.maxSlopeDeg === 'number') summary.maxSlopeDeg = metrics.maxSlopeDeg;
    if (typeof metrics.durationMin === 'number') summary.durationMin = metrics.durationMin;
    if (typeof metrics.hasUnpavedApproachWarning === 'boolean') {
        summary.hasUnpavedApproachWarning = metrics.hasUnpavedApproachWarning;
    }
    return summary;
}

function computeCanonicalRequestStepUpHash(
    req: Request
): { ok: true; payloadHash: string } | { ok: false; status: number; errorCode: string; error: string } {
    const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? { ...(req.body as Record<string, unknown>) }
            : {};
    delete rawBody.stepUpProof;
    delete rawBody.confirmationKeyword;
    delete rawBody.confirmKeyword;
    const payloadHash = computeStepUpPayloadHash(rawBody);
    const rawHeader = String(req.headers['x-stepup-payload-hash'] || '').trim().toLowerCase();
    if (rawHeader) {
        if (!/^[a-f0-9]{64}$/.test(rawHeader) || rawHeader !== payloadHash) {
            return {
                ok: false,
                status: 403,
                errorCode: 'STEPUP_CONTEXT_MISMATCH',
                error: 'El header X-StepUp-Payload-Hash no coincide con el payload canónico recibido.',
            };
        }
    }
    return { ok: true, payloadHash };
}

// Aplicar autenticación Firebase + contexto B2B a todas las rutas `/api/b2b/*`
b2bProjectsRouter.use(requireAuth, resolveB2BRequestContext);

// ═══════════════════════════════════════════════════════════════════════════════
// 1. STEP-UP OTP 6 DÍGITOS ADMIN B2B
// ═══════════════════════════════════════════════════════════════════════════════

function requireStepUpActorAccess(req: B2BScopedRequest, res: Response, next: NextFunction) {
    const ctx = req.b2bContext;
    if (!ctx) {
        return res.status(403).json({
            error: 'Acceso restringido a Administrador Contractual B2B (OWNER / CONTRACTUAL_ADMIN).',
            code: 'CONTRACTUAL_ADMIN_REQUIRED',
        });
    }
    const requestedActionType = String(req.body?.actionType || '').trim().toUpperCase();
    const isOpsManagerScopedStepUp =
        ctx.b2bScope === 'OPERATIONS_MANAGER' &&
        (requestedActionType === 'STAFF_MUTATION' ||
            requestedActionType === 'GIS_FEATURE_CRITICAL' ||
            (req.path.endsWith('/verify') && !requestedActionType));
    if (!ctx.canAdminB2B && !isOpsManagerScopedStepUp) {
        return res.status(403).json({
            error: 'Acceso restringido a Administrador Contractual B2B (OWNER / CONTRACTUAL_ADMIN).',
            code: 'CONTRACTUAL_ADMIN_REQUIRED',
        });
    }
    return next();
}

/**
 * POST /api/b2b/admin/stepup-otp/send
 */
b2bProjectsRouter.post(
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

/**
 * POST /api/b2b/admin/stepup-otp/verify
 */
b2bProjectsRouter.post(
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

/**
 * PATCH /api/b2b/account/profile
 * Actualización server-authoritative del perfil legal/comercial de la cuenta B2B con Step-Up OTP (`ACCOUNT_PROFILE_UPDATE`),
 * validación Zod estricta, sincronización atómica `accounts/{tenantId}` + `tenants/{tenantId}` y sello en `AuditLedger`.
 */
b2bProjectsRouter.patch(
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

/**
 * GET /api/b2b/account/kyc
 */
b2bProjectsRouter.get(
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

/**
 * PATCH /api/b2b/account/kyc
 * Server-authoritative en `accounts/{accountId}/legal_private/kyc` con Step-Up OTP + "ACTUALIZAR" + AuditLedger.
 */
b2bProjectsRouter.patch(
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

            // Validar RUT Módulo-11 del Representante Legal
            const repRutCheck = validateTaxId(kyc.legalRepresentative.taxId, 'CL');
            if (!repRutCheck.valid) {
                return res.status(400).json({
                    error: repRutCheck.reason || 'RUT del Representante Legal inválido (Módulo-11).',
                    code: 'INVALID_REPRESENTATIVE_RUT',
                });
            }

            // Validar política Cero Emails Particulares en contacto comercial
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

/**
 * POST /api/b2b/account/kyc/extract
 * Extracción asistida por IA sobre Carpeta SII / Poderes RES-CBR ya digeridos en CAS (cero escritura hasta HITL).
 */
b2bProjectsRouter.post(
    '/account/kyc/extract',
    requireContractualAdmin,
    aiRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = ExtractProjectDocumentPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Parámetros de extracción KYC inválidos.',
                    details: parsed.error.format(),
                });
            }

            const { casSha256, originalFilename, originalBytes, optimizedBytes, savingsPct, hintCategory } =
                parsed.data;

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
                    tenantId: ctx.tenantId,
                    accountTaxId: ctx.accountData.taxId || ctx.accountData.rut || null,
                    casSha256,
                    originalFilename: originalFilename || registryEntry.originalFilename,
                    originalBytes: originalBytes ?? registryEntry.originalBytes,
                    optimizedBytes: optimizedBytes ?? registryEntry.optimizedBytes,
                    savingsPct: savingsPct ?? registryEntry.savingsPct ?? 0,
                    accessTier: 'CONTRACTUAL_PRIVATE',
                    hintCategory: hintCategory || 'CARPETA_SII',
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

/**
 * POST /api/b2b/account/upgrade-topology
 * Conversión guiada `SINGLE_SITE_INTEGRATED` ➔ `MULTI_SITE_SEGREGATED`.
 */
b2bProjectsRouter.post(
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

// ═══════════════════════════════════════════════════════════════════════════════
// 3. PROYECTOS / FAENAS MINERAS (`project_profiles`) + INTERFAZ ÚNICA MULTI-FAENA
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/b2b/projects
 * Enriquecido O(1) con `alertsSummary`, `ownershipSummary`, `instrumentSummary`,
 * `hasLocation`, `elevationM`, `hipobariaDs594Active` y `coverMediaUrl`.
 */
b2bProjectsRouter.get('/projects', async (req: B2BScopedRequest, res: Response) => {
    try {
        const ctx = req.b2bContext!;
        const snap = await db
            .collection('project_profiles')
            .where('tenantId', '==', ctx.tenantId)
            .get();

        const projects = snap.docs
            .map((d) => enrichProjectListRecord({ projectId: d.id, ...(d.data() || {}) }))
            .filter((p) => canAccessProject(ctx, p.projectId, p))
            .sort((a: any, b: any) =>
                String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
            );

        const responsePayload = {
            success: true,
            operationalTopology: ctx.operationalTopology,
            maxSites: ctx.maxSites,
            projects,
        };

        return res.status(200).json(
            ctx.canAdminB2B ? responsePayload : sanitizePayloadForOperations(responsePayload)
        );
    } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Error listando proyectos mineros.' });
    }
});

/**
 * POST /api/b2b/projects/documents/extract-preview
 * Extracción stateless previa a la creación de `projectId` para el wizard de registro:
 * CDV (+ auto-cruce de titularidad contra `accounts/{tenantId}`), Título de Tercero ad-hoc,
 * o PEC/Declaración Minera (+ cosecha óptica WebP CAS vía `PdfVisualHarvester`) + alertas preliminares.
 */
b2bProjectsRouter.post(
    '/projects/documents/extract-preview',
    requireContractualAdmin,
    aiRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = ExtractDocumentPreviewPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Parámetros de pre-extracción documental inválidos.',
                    code: 'INVALID_EXTRACT_PREVIEW_PAYLOAD',
                });
            }

            const payload = parsed.data;
            const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(payload.casSha256, {
                scope: 'TENANT_PRIVATE',
                tenantId: ctx.tenantId,
            });
            if (!registryEntry) {
                return res.status(404).json({
                    error: 'Documento PDF no encontrado en el repositorio privado de la cuenta.',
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

            const rawHintUpper = String(payload.hintCategory || '').trim().toUpperCase();
            const kindToHint: Record<string, MiningDocumentCategory | 'ACLARACION_DOCUMENTAL'> = {
                CDV: 'CDV',
                PATENTE_TGR: 'PATENTE_TGR',
                CONTRATO_TERCERO: 'CONTRATO_TERCERO',
                TITULO_TERCERO: 'CONTRATO_TERCERO',
                PEC: 'RES_SERNAGEOMIN_PM',
                DECLARACION_MINERA: 'RES_SERNAGEOMIN_DM',
                ACLARACION_DOCUMENTAL: 'ACLARACION_DOCUMENTAL',
            };
            const resolvedHint: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL' | undefined =
                (payload.documentKind && kindToHint[payload.documentKind]) ||
                (rawHintUpper && kindToHint[rawHintUpper]) ||
                (payload.hintCategory as MiningDocumentCategory | undefined);

            const extraction = await MiningLegalDocumentExtractorService.extractFromPdfBuffer(
                blob.buffer,
                {
                    tenantId: ctx.tenantId,
                    actorUid: ctx.uid,
                    accountTaxId: ctx.accountData.taxId || ctx.accountData.rut || null,
                    casSha256: payload.casSha256,
                    downloadUrl: registryEntry.downloadUrl,
                    originalFilename: payload.originalFilename || registryEntry.originalFilename,
                    originalBytes: payload.originalBytes ?? registryEntry.originalBytes,
                    optimizedBytes: payload.optimizedBytes ?? registryEntry.optimizedBytes,
                    savingsPct: payload.savingsPct ?? registryEntry.savingsPct ?? 0,
                    accessTier:
                        payload.documentKind === 'PEC' ||
                        payload.documentKind === 'DECLARACION_MINERA' ||
                        payload.documentKind === 'PATENTE_TGR'
                            ? 'PROJECT_SCOPED'
                            : 'CONTRACTUAL_PRIVATE',
                    hintCategory: resolvedHint,
                    slotHint: payload.slotHint ?? undefined,
                    harvestVisuals: payload.harvestVisuals,
                }
            );

            // Auto-cruce de titularidad si es CDV o entrega datos de titular registral
            let ownershipMatch: OwnershipMatchResult | null = null;
            const tenureProp = extraction.structuredProposal?.tenure;
            const tgrProp = extraction.structuredProposal?.tgrPatent;
            const isClarificationPreview =
                payload.documentKind === 'ACLARACION_DOCUMENTAL' ||
                rawHintUpper === 'ACLARACION_DOCUMENTAL' ||
                extraction.mode === 'CLARIFICATION_DOCUMENT';
            const isTgrPreview =
                !isClarificationPreview &&
                (payload.documentKind === 'PATENTE_TGR' ||
                    rawHintUpper === 'PATENTE_TGR' ||
                    extraction.documentCategory === 'PATENTE_TGR' ||
                    Boolean(tgrProp));
            const isCdvPreview =
                !isClarificationPreview &&
                (payload.documentKind === 'CDV' ||
                    rawHintUpper === 'CDV' ||
                    extraction.documentCategory === 'CDV');
            const isThirdPartyPreview =
                !isClarificationPreview &&
                (payload.documentKind === 'CONTRATO_TERCERO' ||
                    rawHintUpper === 'CONTRATO_TERCERO' ||
                    rawHintUpper === 'TITULO_TERCERO' ||
                    extraction.mode === 'HYBRID_THIRD_PARTY_CONTRACT' ||
                    extraction.documentCategory === 'CONTRATO_TERCERO');
            const isInstrumentPreview =
                !isClarificationPreview &&
                (payload.documentKind === 'PEC' ||
                    payload.documentKind === 'DECLARACION_MINERA' ||
                    rawHintUpper === 'RES_SERNAGEOMIN_PM' ||
                    rawHintUpper === 'RES_SERNAGEOMIN_DM' ||
                    extraction.mode === 'HYBRID_SERNAGEOMIN_INSTRUMENT');

            if (
                !isClarificationPreview &&
                (isCdvPreview ||
                    tenureProp?.registeredOwnerName ||
                    tenureProp?.registeredOwnerTaxId)
            ) {
                const kycSnap = await db
                    .collection('accounts')
                    .doc(ctx.tenantId)
                    .collection('legal_private')
                    .doc('kyc')
                    .get()
                    .catch(() => null);
                const kycData = kycSnap?.exists ? kycSnap.data() || null : null;
                ownershipMatch = resolveTenureOwnershipMatch(ctx.accountData, kycData, {
                    registeredOwnerName: tenureProp?.registeredOwnerName,
                    registeredOwnerTaxId: tenureProp?.registeredOwnerTaxId,
                });
            }

            // Evaluar alertas preliminares puras (cero escritura en Firestore)
            const previewProjectData: Record<string, any> = {
                projectName:
                    payload.projectNameDraft ||
                    tenureProp?.concessionName ||
                    tgrProp?.concessionName ||
                    'Borrador Faena',
                regulatoryStage:
                    extraction.structuredProposal?.sernageomin?.regulatoryStage ||
                    (payload.documentKind === 'DECLARACION_MINERA'
                        ? 'DECLARACION_MINERA'
                        : payload.documentKind === 'PEC'
                        ? 'PROYECTO_MINERO_PEQUENA'
                        : 'DESIGN_NO_EXPLOITATION'),
                operationalStatus: 'ACTIVE',
                sernageomin: extraction.structuredProposal?.sernageomin || {},
                instrumentDigest: extraction.instrumentDigest || null,
            };

            let clarificationProposal:
                | {
                      documentTitle: string;
                      extractedSummary: string;
                      verifiedEffectiveExpiryDate: string | null;
                      verifiedGrantorOrHolderName: string | null;
                      rolNacionalMinero?: string;
                      surfaceHa?: number;
                      suggestedResolutionStatus: ClarificationResolutionStatus;
                  }
                | undefined;

            if (isClarificationPreview) {
                const clarDoc = extraction.clarificationDocument;
                const todayIso = new Date().toISOString().slice(0, 10);
                const hasFutureVerifiedExpiry = Boolean(
                    clarDoc?.verifiedEffectiveExpiryDate &&
                        clarDoc.verifiedEffectiveExpiryDate > todayIso
                );
                const hasClearGrantor = Boolean(
                    clarDoc?.verifiedGrantorOrHolderName &&
                        clarDoc.verifiedGrantorOrHolderName.trim().length >= 2
                );
                const hasClearRol = Boolean(
                    clarDoc?.rolNacionalMinero && clarDoc.rolNacionalMinero.trim().length >= 2
                );
                const hasClearSurface =
                    typeof clarDoc?.surfaceHa === 'number' && clarDoc.surfaceHa > 0;
                const suggestedResolutionStatus: ClarificationResolutionStatus =
                    hasFutureVerifiedExpiry ||
                    hasClearGrantor ||
                    hasClearRol ||
                    hasClearSurface
                        ? 'RESOLVED_BY_DOC'
                        : 'ATTACHED_PENDING_REVIEW';

                clarificationProposal = {
                    documentTitle:
                        clarDoc?.documentTitle ||
                        extraction.summaryTitle ||
                        payload.originalFilename ||
                        registryEntry.originalFilename ||
                        'Documento Aclaratorio',
                    extractedSummary:
                        clarDoc?.executiveSummary || extraction.executiveSummary || '',
                    verifiedEffectiveExpiryDate: clarDoc?.verifiedEffectiveExpiryDate ?? null,
                    verifiedGrantorOrHolderName: clarDoc?.verifiedGrantorOrHolderName ?? null,
                    ...(clarDoc?.rolNacionalMinero
                        ? { rolNacionalMinero: clarDoc.rolNacionalMinero }
                        : {}),
                    ...(typeof clarDoc?.surfaceHa === 'number'
                        ? { surfaceHa: clarDoc.surfaceHa }
                        : {}),
                    suggestedResolutionStatus,
                };
            }

            const tgrPaidYears = Array.isArray(tgrProp?.paidYears) ? tgrProp.paidYears : [];
            const tgrLatestPaidYear =
                typeof tgrProp?.latestPaidYear === 'number'
                    ? tgrProp.latestPaidYear
                    : tgrPaidYears.length > 0
                    ? Math.max(...tgrPaidYears)
                    : undefined;
            const explicitSlotUpper = String(payload.slotHint || '').trim().toUpperCase();
            const tgrPreviewSubtype = isTgrPreview
                ? explicitSlotUpper === 'COMPROBANTE_TRANSACCION' || explicitSlotUpper === 'P2_TGR_RECEIPT'
                    ? 'COMPROBANTE_TRANSACCION'
                    : explicitSlotUpper === 'CERTIFICADO_PAGO' || explicitSlotUpper === 'P2_TGR_CERT'
                    ? 'CERTIFICADO_PAGO'
                    : tgrProp?.documentSubtype ||
                      (tgrProp?.bankInstitution && !tgrProp?.certificateNumber && !tgrProp?.fojas
                          ? 'COMPROBANTE_TRANSACCION'
                          : 'CERTIFICADO_PAGO')
                : undefined;
            const isTgrPreviewReceipt = tgrPreviewSubtype === 'COMPROBANTE_TRANSACCION';
            const tgrPreviewPaymentDate = normalizeIsoDateOnly(tgrProp?.paymentDate);
            const tgrPreviewDueDate = normalizeIsoDateOnly(tgrProp?.dueDate);
            const tgrPreviewPeriodEndDate = normalizeIsoDateOnly(tgrProp?.periodEndDate);
            const previewTenures =
                !isClarificationPreview && (tenureProp || isTgrPreview)
                    ? [
                          {
                              id: 'preview_tenure',
                              data: {
                                  concessionName: tenureProp?.concessionName || tgrProp?.concessionName || '',
                                  concessionType:
                                      tenureProp?.concessionType || tgrProp?.concessionType || 'EXPLOITATION',
                                  commune: tenureProp?.commune || tgrProp?.commune || '',
                                  region: tenureProp?.region || tgrProp?.region || '',
                                  rolNacionalMinero:
                                      tenureProp?.rolNacionalMinero ||
                                      (!isTgrPreviewReceipt ? tgrProp?.rolNacionalMinero : '') ||
                                      '',
                                  surfaceHa:
                                      tenureProp?.surfaceHa ??
                                      (!isTgrPreviewReceipt ? tgrProp?.surfaceHa : null) ??
                                      null,
                                  registeredOwnerName: tenureProp?.registeredOwnerName || '',
                                  registeredOwnerTaxId: tenureProp?.registeredOwnerTaxId || '',
                                  cdvIssueDate: tenureProp?.cdvIssueDate || null,
                                  ...(isCdvPreview ? { cdvCasSha256: payload.casSha256 } : {}),
                                  ...(isTgrPreview
                                      ? isTgrPreviewReceipt
                                          ? {
                                                tgrDocumentSubtype: 'COMPROBANTE_TRANSACCION',
                                                tgrPatentCasSha256: null,
                                                tgrPatentPaidYears: tgrPaidYears,
                                                patenteTgrPaidYear: tgrLatestPaidYear,
                                                tgrPatentFolio: tgrProp?.folioNumber || null,
                                                tgrPatentPaymentDate: tgrPreviewPaymentDate,
                                                tgrPatentPeriodEndDate: tgrPreviewPeriodEndDate,
                                                tgrPayerTaxId: tgrProp?.ownerTaxId || null,
                                                tgrTotalPagadoClp: tgrProp?.totalPagadoClp ?? null,
                                                tgrLatePaymentWithSurcharge:
                                                    tgrProp?.latePaymentWithSurcharge ?? null,
                                                tgrReceiptCasSha256: payload.casSha256,
                                                tgrReceiptFilename:
                                                    payload.originalFilename ||
                                                    registryEntry.originalFilename ||
                                                    null,
                                                tgrReceiptFolio: tgrProp?.folioNumber || null,
                                                tgrReceiptPaidYear: tgrLatestPaidYear ?? null,
                                                tgrReceiptDueDate: tgrPreviewDueDate,
                                                tgrReceiptPaymentDate: tgrPreviewPaymentDate,
                                                tgrReceiptTotalPaidClp: tgrProp?.totalPagadoClp ?? null,
                                                tgrReceiptBankInstitution:
                                                    tgrProp?.bankInstitution || null,
                                                tgrReceiptTransactionId:
                                                    tgrProp?.transactionId || null,
                                                tgrReceiptPayerTaxId: tgrProp?.ownerTaxId || null,
                                            }
                                          : {
                                                tgrDocumentSubtype: 'CERTIFICADO_PAGO',
                                                tgrPatentCasSha256: payload.casSha256,
                                                tgrPatentPaidYears: tgrPaidYears,
                                                patenteTgrPaidYear: tgrLatestPaidYear,
                                                tgrPatentReducedBenefit: Boolean(tgrProp?.reducedBenefit),
                                                tgrPatentConcessionName: tgrProp?.concessionName || null,
                                                tgrPatentCommune: tgrProp?.commune || null,
                                                tgrPatentPaymentDate: tgrPreviewPaymentDate,
                                                tgrPatentPeriodEndDate: tgrPreviewPeriodEndDate,
                                                tgrPatentFolio: tgrProp?.folioNumber || null,
                                                tgrCertificateNumber: tgrProp?.certificateNumber || null,
                                                tgrPayerName:
                                                    tgrProp?.payerName || tgrProp?.ownerName || null,
                                                tgrPayerTaxId: tgrProp?.ownerTaxId || null,
                                                tgrCantidadPertenencias:
                                                    tgrProp?.cantidadPertenencias ?? null,
                                                tgrUbicacionPertenencia:
                                                    tgrProp?.ubicacionPertenencia || null,
                                                tgrRegistroTipo: tgrProp?.registroTipo ?? null,
                                                tgrFojas: tgrProp?.fojas || null,
                                                tgrNumero: tgrProp?.numero || null,
                                                tgrAnio: tgrProp?.anio ?? null,
                                                tgrConservadorComuna:
                                                    tgrProp?.conservadorComuna || null,
                                                tgrTasaAnual: tgrProp?.tasaAnual || null,
                                                tgrValorUtm: tgrProp?.valorUtm ?? null,
                                                tgrValorUtmMesPago: tgrProp?.valorUtmMesPago ?? null,
                                                tgrTotalPagadoClp: tgrProp?.totalPagadoClp ?? null,
                                                tgrSancionArt149Clp: tgrProp?.sancionArt149Clp ?? null,
                                                tgrLatePaymentWithSurcharge:
                                                    tgrProp?.latePaymentWithSurcharge ?? null,
                                            }
                                      : {}),
                                  exploitationTitleType:
                                      tenureProp?.exploitationTitleType ||
                                      (ownershipMatch?.requiresThirdPartyDocument ? 'LEASE' : 'OWNED'),
                                  thirdPartyContract:
                                      extraction.mode === 'HYBRID_THIRD_PARTY_CONTRACT' && tenureProp
                                          ? {
                                                contractType: tenureProp.exploitationTitleType || 'LEASE',
                                                grantorName: tenureProp.thirdPartyGrantorName || '',
                                                grantorTaxId: tenureProp.thirdPartyGrantorTaxId || '',
                                                startDate: tenureProp.thirdPartyStartDate || null,
                                                endDate: tenureProp.thirdPartyEndDate ?? null,
                                                isIndefinite: Boolean(tenureProp.isIndefinite),
                                                hipotecasInscribed: Boolean(tenureProp.hipotecasInscribed),
                                            }
                                          : null,
                              },
                          },
                      ]
                    : [];

            const preliminaryEval = isClarificationPreview
                ? {
                      alerts: [],
                      resolvedAlertIds: [],
                      alertsSummary: MiningComplianceAlertsEngine.buildAlertsSummaryFromList(
                          [],
                          Date.now(),
                          previewProjectData.regulatoryStage
                      ),
                      effectiveLegalExpiryDate: null,
                  }
                : evaluateProjectComplianceAlerts({
                      projectId: 'preview',
                      tenantId: ctx.tenantId,
                      projectData: previewProjectData,
                      tenures: previewTenures,
                      accountTaxId: ctx.accountData.taxId || ctx.accountData.rut || null,
                  });

            const filteredPreliminaryAlerts = isClarificationPreview
                ? []
                : preliminaryEval.alerts.filter((al) => {
                      const code = String(al.ruleCode || '').trim().toUpperCase();
                      if (code === 'CDV_MISSING') return isCdvPreview;
                      if (
                          code === 'TGR_PATENT_MISSING' ||
                          code === 'TGR_CERTIFICADO_MISSING' ||
                          code === 'TGR_CERTIFICADO_VIGENTE_PENDING' ||
                          code === 'ROL_NACIONAL_MINERO_MISSING'
                      ) {
                          return isTgrPreview;
                      }
                      if (code === 'INSTRUMENT_MISSING') return isInstrumentPreview;
                      if (code === 'THIRD_PARTY_TITLE_MISSING') {
                          return isCdvPreview && !isThirdPartyPreview;
                      }
                      if (code.endsWith('_MISSING')) {
                          return false;
                      }
                      return true;
                  });

            const filteredPreliminarySummary = MiningComplianceAlertsEngine.buildAlertsSummaryFromList(
                filteredPreliminaryAlerts,
                preliminaryEval.alertsSummary.evaluatedAtMs,
                previewProjectData.regulatoryStage
            );

            return res.status(200).json({
                success: true,
                extraction,
                ...(isTgrPreview && tgrProp ? { tgrPatent: tgrProp } : {}),
                ...(clarificationProposal ? { clarificationProposal } : {}),
                ownershipMatch,
                extractedMedia: extraction.extractedMedia || [],
                preliminaryAlerts: filteredPreliminaryAlerts,
                preliminaryAlertsSummary: filteredPreliminarySummary,
            });
        } catch (err: any) {
            return sendSafePdfExtractionError(res, 'extract-preview', err);
        }
    }
);

/**
 * POST /api/b2b/projects/onboarding-audit
 * Auditoría previa pura (sin escritura en Firestore) sobre el expediente consolidado en memoria
 * del wizard de alta de faena (CDV, Patente TGR, Título Tercero, Instrumento y Aclaraciones).
 */
b2bProjectsRouter.post(
    '/projects/onboarding-audit',
    requireContractualAdmin,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
            const parsed = OnboardingAuditPayloadSchema.safeParse(rawBody);
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Datos de auditoría de cumplimiento inválidos.',
                    code: 'INVALID_ONBOARDING_AUDIT_PAYLOAD',
                });
            }

            const payload = parsed.data;

            let extendedSernageomin: Partial<SernageominMetadata> | null = payload.sernageomin ?? null;
            if (rawBody.sernageomin && typeof rawBody.sernageomin === 'object') {
                const sernParsed = SernageominMetadataSchema.partial().safeParse(rawBody.sernageomin);
                if (sernParsed.success) {
                    extendedSernageomin = {
                        ...(payload.sernageomin || {}),
                        ...sernParsed.data,
                    };
                }
            }

            let extendedInstrumentDigest: InstrumentDigest | null = null;
            if (rawBody.instrumentDigest && typeof rawBody.instrumentDigest === 'object') {
                const digCandidate = {
                    instrumentCategory: payload.instrumentCategory,
                    ...(rawBody.instrumentDigest as Record<string, unknown>),
                };
                const digParsed = InstrumentDigestSchema.safeParse(digCandidate);
                if (digParsed.success) {
                    extendedInstrumentDigest = digParsed.data;
                }
            }

            let extendedEnamiPadron: Record<string, any> | undefined;
            if (rawBody.enamiPadron && typeof rawBody.enamiPadron === 'object') {
                const enamiParsed = EnamiPadronStatusSchema.partial().safeParse(rawBody.enamiPadron);
                if (enamiParsed.success) {
                    extendedEnamiPadron = EnamiPadronStatusSchema.parse(enamiParsed.data);
                }
            }

            let rootThirdPartyContract: ThirdPartyMiningContract | null = null;
            if (rawBody.thirdPartyContract && typeof rawBody.thirdPartyContract === 'object') {
                const tpParsed = ThirdPartyMiningContractSchema.safeParse(rawBody.thirdPartyContract);
                if (tpParsed.success) {
                    rootThirdPartyContract = tpParsed.data;
                }
            }

            const nowIso = new Date().toISOString();
            const tIn = payload.tenure || null;
            const {
                mergedSernageomin,
                resolvedInstrumentDigest,
                expiryBasis,
                resolvedProjectCode,
                resolvedMineralTargets,
            } = resolveOnboardingInstrumentAndSernageomin({
                rawBody,
                sernageominInput: extendedSernageomin,
                instrumentDigestInput: extendedInstrumentDigest,
                hasInstrumentDocument: Boolean(
                    payload.hasInstrumentDocument || extendedInstrumentDigest?.casSha256
                ),
                projectCodeInput: typeof rawBody.projectCode === 'string' ? rawBody.projectCode : '',
                mineralTargetsInput: Array.isArray(rawBody.mineralTargets)
                    ? rawBody.mineralTargets.filter((m: unknown) => typeof m === 'string')
                    : undefined,
                tenureRol: tIn?.rolNacionalMinero ?? null,
                tenureSurfaceHa: tIn?.surfaceHa ?? null,
            });

            const authorizedTpm = mergedSernageomin.authorizedMonthlyTpm ?? null;
            const resolvedStage: RegulatoryStage =
                payload.instrumentCategory === 'PROYECTO_DISENO'
                    ? 'DESIGN_NO_EXPLOITATION'
                    : payload.instrumentCategory === 'DECLARACION_MINERA'
                    ? 'DECLARACION_MINERA'
                    : typeof authorizedTpm === 'number' && authorizedTpm > 5000
                    ? 'REGIMEN_GENERAL_MEDIANA'
                    : 'PROYECTO_MINERO_PEQUENA';

            const declaredOwnershipMode: 'OWNED' | 'THIRD_PARTY' | undefined =
                rawBody.declaredOwnershipMode === 'OWNED' ||
                rawBody.declaredOwnershipMode === 'THIRD_PARTY'
                    ? rawBody.declaredOwnershipMode
                    : undefined;
            const rawThirdPartyPrimary =
                rootThirdPartyContract ||
                (declaredOwnershipMode !== 'OWNED' ? tIn?.thirdPartyContract : null) ||
                null;
            const mergedThirdPartyContract = rawThirdPartyPrimary
                ? {
                      ...rawThirdPartyPrimary,
                      grantorTaxId: String(rawThirdPartyPrimary.grantorTaxId || '').trim(),
                  }
                : null;
            const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                mergedSernageomin.expiryDate ?? null,
                mergedThirdPartyContract?.endDate ?? null
            );

            const hasTenurePayloadData = Boolean(
                tIn &&
                    (tIn.concessionName ||
                        tIn.conservadorMinas ||
                        tIn.fojas ||
                        tIn.numero ||
                        tIn.anio ||
                        tIn.registeredOwnerName ||
                        tIn.registeredOwnerTaxId ||
                        tIn.cdvIssueDate ||
                        tIn.cdvCasSha256 ||
                        tIn.rolNacionalMinero ||
                        (typeof tIn.surfaceHa === 'number' && tIn.surfaceHa > 0) ||
                        tIn.tgrPatentCasSha256 ||
                        tIn.tgrReceiptCasSha256 ||
                        (Array.isArray(tIn.tgrPatentPaidYears) &&
                            tIn.tgrPatentPaidYears.length > 0) ||
                        tIn.tgrPatentPaymentDate ||
                        tIn.tgrReceiptPaymentDate ||
                        tIn.tgrCertificateNumber ||
                        tIn.tgrPatentFolio ||
                        tIn.tgrReceiptFolio ||
                        tIn.thirdPartyContract ||
                        (tIn.exploitationTitleType && tIn.exploitationTitleType !== 'OWNED') ||
                        tIn.ownershipMatchStatus)
            );
            const shouldBuildTenure = Boolean(
                hasTenurePayloadData ||
                    mergedThirdPartyContract ||
                    payload.hasCdvDocument ||
                    payload.hasTgrCertificate ||
                    payload.hasTgrReceipt ||
                    payload.hasThirdPartyDocument
            );

            const tenures: Array<{ id: string; data: Record<string, any> }> = [];
            if (shouldBuildTenure) {
                const primaryTgrIsReceipt =
                    !payload.hasTgrCertificate &&
                    (payload.hasTgrReceipt ||
                        tIn?.tgrDocumentSubtype === 'COMPROBANTE_TRANSACCION' ||
                        (Boolean(tIn?.tgrReceiptCasSha256) && !tIn?.tgrPatentCasSha256));

                const auditTenure = buildConsolidatedOnboardingTenurePayload({
                    tenureId: 'audit_tenure',
                    projectId: 'audit_preview',
                    tenantId: ctx.tenantId,
                    tIn: tIn || {},
                    resolvedRegion: tIn?.region || '',
                    resolvedCommune: tIn?.commune || tIn?.tgrPatentCommune || '',
                    primaryTgrIsReceipt,
                    hasTgrCertFlag: payload.hasTgrCertificate,
                    hasTgrReceiptFlag: payload.hasTgrReceipt,
                    hasCdvFlag: payload.hasCdvDocument,
                    mergedThirdPartyContract,
                    instrumentCriticalFacts: resolvedInstrumentDigest?.criticalFacts,
                    instrumentRolNacionalMinero: resolvedInstrumentDigest?.rolNacionalMinero ?? null,
                    instrumentSurfaceHa: resolvedInstrumentDigest?.surfaceHa ?? null,
                    declaredOwnershipMode:
                        declaredOwnershipMode ??
                        (payload.hasThirdPartyDocument ||
                        mergedThirdPartyContract ||
                        tIn?.ownershipMatchStatus === 'THIRD_PARTY_REQUIRED'
                            ? 'THIRD_PARTY'
                            : 'OWNED'),
                    permitExpiryDate: mergedSernageomin.expiryDate ?? null,
                    effectiveLegalExpiryDate,
                    nowIso,
                    skipStrictSchemaParse: true,
                });
                tenures.push({ id: 'audit_tenure', data: auditTenure });
            }

            const legalDocuments: Array<{ id: string; data: Record<string, any> }> = [];
            if (payload.hasCdvDocument) {
                legalDocuments.push({ id: 'audit_cdv', data: { documentCategory: 'CDV' } });
            }
            if (payload.hasThirdPartyDocument || mergedThirdPartyContract) {
                legalDocuments.push({
                    id: 'audit_third_party',
                    data: { documentCategory: 'CONTRATO_TERCERO' },
                });
            }
            if (payload.hasInstrumentDocument || resolvedInstrumentDigest?.casSha256) {
                legalDocuments.push({
                    id: 'audit_instrument',
                    data: {
                        documentCategory:
                            payload.instrumentCategory === 'DECLARACION_MINERA'
                                ? 'RES_SERNAGEOMIN_DM'
                                : 'RES_SERNAGEOMIN_PM',
                    },
                });
            }

            const projectData: Record<string, any> = {
                projectName: payload.projectName || 'Borrador Faena',
                projectCode: resolvedProjectCode,
                mineralTargets: resolvedMineralTargets,
                regulatoryStage: resolvedStage,
                designTargetInstrument:
                    payload.instrumentCategory === 'PROYECTO_DISENO'
                        ? payload.designTargetInstrument ?? null
                        : null,
                operationalStatus: 'ACTIVE',
                sernageomin: mergedSernageomin,
                instrumentDigest: resolvedInstrumentDigest,
                ...(extendedEnamiPadron ? { enamiPadron: extendedEnamiPadron } : {}),
                clarificationDocuments: payload.clarificationDocuments || [],
            };

            const evalResult = evaluateProjectComplianceAlerts({
                projectId: 'audit_preview',
                tenantId: ctx.tenantId,
                projectData,
                tenures,
                legalDocuments,
                accountTaxId: ctx.accountData.taxId || ctx.accountData.rut || null,
                clarificationDocuments: payload.clarificationDocuments,
            });

            const globalGaps = evalResult.alerts
                .filter((al) => isGlobalGapRuleCode(al.ruleCode))
                .map((al) => ({
                    ...al,
                    alertCode: al.ruleCode,
                    suggestedClarificationDoc: suggestClarificationDocumentForAlert(al.ruleCode),
                }));

            const crossDocumentConflicts = evalResult.alerts
                .filter((al) => !isGlobalGapRuleCode(al.ruleCode))
                .map((al) => ({
                    ...al,
                    alertCode: al.ruleCode,
                    suggestedClarificationDoc: suggestClarificationDocumentForAlert(al.ruleCode),
                }));

            const operationalEligibility =
                evalResult.alertsSummary.operationalEligibility ??
                (resolvedStage === 'DESIGN_NO_EXPLOITATION' ? 'DESIGN_ONLY' : 'BLOCKED_LEGAL');

            return res.status(200).json({
                success: true,
                alerts: evalResult.alerts,
                globalGaps,
                crossDocumentConflicts,
                resolvedByClarification: evalResult.resolvedAlertIds,
                alertsSummary: evalResult.alertsSummary,
                operationalEligibility,
                sernageomin: mergedSernageomin,
                instrumentDigest: resolvedInstrumentDigest,
                expiryBasis,
                ...(extendedEnamiPadron ? { enamiPadron: extendedEnamiPadron } : {}),
            });
        } catch {
            return res.status(500).json({
                error: 'No fue posible ejecutar la auditoría previa de cumplimiento.',
                code: 'ONBOARDING_AUDIT_FAILED',
            });
        }
    }
);

/**
 * POST /api/b2b/projects/onboarding-commit
 * Commit atómico del wizard de alta de faena con 1 solo Step-Up OTP (`PROJECT_MUTATION`) + `"ACTUALIZAR"`:
 * crea `project_profiles`, `mining_tenures`, `legal_documents`, `legal_private` (cláusulas económicas
 * privadas de terceros), dispara `MiningComplianceAlertsEngine.reconcileProjectAlerts` síncrono y
 * `SiteGeoIntelligenceService` si existen coordenadas o comuna/región.
 */
b2bProjectsRouter.post(
    '/projects/onboarding-commit',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
            const parsed = ProjectOnboardingCommitPayloadSchema.safeParse(rawBody);
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de alta de proyecto minero inválido.',
                    details: parsed.error.format(),
                });
            }

            const payload = parsed.data;

            // Validar enamiPadron opcional y regla Art. 169 ANTES de consumir Step-Up OTP
            let parsedEnamiPadron: z.infer<typeof EnamiPadronStatusSchema> | null = null;
            if (rawBody.enamiPadron && typeof rawBody.enamiPadron === 'object') {
                const enamiParsed = EnamiPadronStatusSchema.partial().safeParse(rawBody.enamiPadron);
                if (!enamiParsed.success) {
                    return res.status(400).json({
                        error: 'Datos de Padrón ENAMI inválidos en el payload de alta.',
                        details: enamiParsed.error.format(),
                    });
                }
                parsedEnamiPadron = EnamiPadronStatusSchema.parse(enamiParsed.data);
            }

            const preCheckThirdParty =
                payload.thirdPartyContract ||
                (payload.declaredOwnershipMode !== 'OWNED' ? payload.tenure?.thirdPartyContract : null) ||
                null;
            if (
                preCheckThirdParty?.contractType === 'PURCHASE_OPTION_ART169' &&
                preCheckThirdParty.hipotecasInscribed !== true
            ) {
                return res.status(400).json({
                    error: 'Opción de Compra Art. 169 del Código de Minería requiere inscripción en Registro de Hipotecas y Gravámenes.',
                    code: 'ART169_HIPOTECAS_REQUIRED',
                });
            }

            // Validar límite de topología antes de consumir Step-Up OTP
            const existingSnap = await db
                .collection('project_profiles')
                .where('tenantId', '==', ctx.tenantId)
                .get();
            const existingActive = existingSnap.docs.filter(
                (d) => String(d.data()?.operationalStatus || 'ACTIVE').toUpperCase() !== 'CLOSED'
            );

            if (ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' && existingActive.length >= 1) {
                return res.status(409).json({
                    error: 'La cuenta está configurada en modalidad 1 faena integrada (SINGLE_SITE_INTEGRATED). Complete la conversión a MULTI_SITE_SEGREGATED antes de registrar una segunda faena.',
                    code: 'TOPOLOGY_UPGRADE_REQUIRED',
                    currentTopology: ctx.operationalTopology,
                    existingActiveCount: existingActive.length,
                });
            }
            if (existingActive.length >= ctx.maxSites) {
                return res.status(409).json({
                    error: `Se alcanzó el límite de faenas activas (${ctx.maxSites}) configurado para la cuenta.`,
                    code: 'MAX_SITES_LIMIT_REACHED',
                    maxSites: ctx.maxSites,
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
                stepUpProof: payload.stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'PROJECT_MUTATION',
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
            const projectId = `prj_${crypto.randomBytes(8).toString('hex')}`;
            const primaryManagerUid =
                ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' ? ctx.uid : null;

            const {
                mergedSernageomin,
                resolvedInstrumentDigest,
                resolvedProjectCode,
                resolvedMineralTargets,
            } = resolveOnboardingInstrumentAndSernageomin({
                rawBody,
                sernageominInput: payload.sernageomin ?? null,
                instrumentDigestInput: payload.instrumentDigest ?? null,
                hasInstrumentDocument: Boolean(payload.instrumentDigest?.casSha256),
                projectCodeInput: payload.projectCode,
                mineralTargetsInput: payload.mineralTargets,
                tenureRol: payload.tenure?.rolNacionalMinero ?? null,
                tenureSurfaceHa: payload.tenure?.surfaceHa ?? null,
            });

            // Resolver etapa regulatoria desde Paso 4 (`PROYECTO_DISENO` | `PEC` | `DECLARACION_MINERA`)
            const authorizedTpm = mergedSernageomin.authorizedMonthlyTpm ?? null;
            const resolvedStage: RegulatoryStage =
                payload.instrumentCategory === 'PROYECTO_DISENO'
                    ? 'DESIGN_NO_EXPLOITATION'
                    : payload.instrumentCategory === 'DECLARACION_MINERA'
                    ? 'DECLARACION_MINERA'
                    : payload.regulatoryStage ||
                      (typeof authorizedTpm === 'number' && authorizedTpm > 5000
                          ? 'REGIMEN_GENERAL_MEDIANA'
                          : 'PROYECTO_MINERO_PEQUENA');

            const resolvedRegion = payload.region || payload.tenure?.region || '';
            const resolvedCommune =
                payload.commune ||
                payload.tenure?.commune ||
                payload.tenure?.tgrPatentCommune ||
                '';

            // Aislamiento estricto: `thirdPartyContract` jamás se contamina desde CDV
            const isOwnedExplicit = payload.declaredOwnershipMode === 'OWNED';
            const rawThirdPartyPrimary =
                payload.thirdPartyContract ||
                (!isOwnedExplicit ? payload.tenure?.thirdPartyContract : null) ||
                null;
            const rawThirdPartySecondary = !isOwnedExplicit
                ? payload.tenure?.thirdPartyContract || null
                : null;
            const mergedThirdPartyContract = rawThirdPartyPrimary
                ? {
                      ...rawThirdPartyPrimary,
                      grantorTaxId: String(
                          rawThirdPartyPrimary.grantorTaxId ||
                              rawThirdPartySecondary?.grantorTaxId ||
                              ''
                      ).trim(),
                  }
                : null;
            const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                mergedSernageomin.expiryDate ?? null,
                mergedThirdPartyContract?.endDate ?? null
            );

            // Coordenadas iniciales (geoFix explícito, centroide de KMZ o locationHints exactos)
            let resolvedGeoFix = payload.geoFix ?? null;
            let resolvedLocationPrecision:
                | 'EXACT_KMZ'
                | 'EXACT_UTM'
                | 'EXACT_GPS'
                | 'COMMUNE_CENTROID'
                | 'NONE' = 'NONE';
            if (payload.kmzAsset?.centroid && !resolvedGeoFix) {
                try {
                    resolvedGeoFix = buildCanonicalGeoFix({
                        lat: Number(payload.kmzAsset.centroid.lat.toFixed(6)),
                        lng: Number(payload.kmzAsset.centroid.lng.toFixed(6)),
                        source: 'MANUAL_INPUT',
                    });
                    resolvedLocationPrecision = 'EXACT_KMZ';
                } catch {
                    resolvedGeoFix = null;
                }
            } else if (payload.kmzAsset?.centroid && resolvedGeoFix) {
                resolvedLocationPrecision = 'EXACT_KMZ';
            } else if (resolvedGeoFix) {
                resolvedLocationPrecision = 'EXACT_GPS';
            }

            const onboardingLocationHints =
                rawBody.locationHints ||
                rawBody.instrumentDigest?.locationHints ||
                (Array.isArray(resolvedInstrumentDigest?.concessionVerticesUtm) &&
                resolvedInstrumentDigest.concessionVerticesUtm.length > 0
                    ? {
                          utmVertices: resolvedInstrumentDigest.concessionVerticesUtm,
                          elevationM: resolvedInstrumentDigest.elevationM ?? null,
                          region: resolvedRegion || undefined,
                          commune: resolvedCommune || undefined,
                      }
                    : null);

            let resolvedOnboardingElevationM: number | null = resolvedGeoFix?.altitudeM ?? null;
            if (!resolvedGeoFix && onboardingLocationHints) {
                const fromHints = resolveExactGeoFixFromLocationHints(
                    onboardingLocationHints,
                    resolvedRegion
                );
                if (fromHints) {
                    resolvedGeoFix = fromHints.geoFix;
                    resolvedLocationPrecision = 'EXACT_UTM';
                    resolvedOnboardingElevationM =
                        fromHints.elevationM ?? fromHints.geoFix.altitudeM ?? null;
                }
            }

            const hasExactLocation = Boolean(resolvedGeoFix || payload.kmzAsset?.centroid);
            if (!hasExactLocation) {
                resolvedLocationPrecision = resolvedCommune.trim() ? 'COMMUNE_CENTROID' : 'NONE';
            }
            const hasLocation = hasExactLocation;
            const coverMediaUrl =
                resolvedInstrumentDigest?.extractedMedia?.[0]?.downloadUrl ?? null;

            const shouldCreateTenure = Boolean(
                payload.tenure ||
                    payload.cdvDocument ||
                    payload.tgrPatentDocument ||
                    payload.tgrReceiptDocument ||
                    payload.thirdPartyContract ||
                    payload.thirdPartyDocument ||
                    payload.declaredOwnershipMode === 'THIRD_PARTY'
            );
            const tenureId = shouldCreateTenure
                ? `ten_${crypto.randomBytes(6).toString('hex')}`
                : null;
            let tenureRecord: Record<string, any> | null = null;
            let thirdPartyPrivateDocId: string | null = null;

            const rawContractPrivateFacts = Array.isArray(rawBody?.thirdPartyContract?.privateEconomicFacts)
                ? rawBody.thirdPartyContract.privateEconomicFacts
                : [];
            const thirdPartyPrivateFacts = [
                ...(payload.thirdPartyDocument?.privateEconomicFacts || []),
                ...rawContractPrivateFacts,
            ];

            if (payload.thirdPartyDocument || thirdPartyPrivateFacts.length > 0) {
                thirdPartyPrivateDocId = `lpriv_${crypto.randomBytes(6).toString('hex')}`;
            }

            if (tenureId) {
                const tIn = payload.tenure || ({} as NonNullable<typeof payload.tenure>);
                const primaryTgrIsReceipt =
                    payload.tgrPatentDocument?.documentSubtype === 'COMPROBANTE_TRANSACCION' ||
                    (!payload.tgrPatentDocument && Boolean(payload.tgrReceiptDocument)) ||
                    (!payload.tgrPatentDocument &&
                        tIn.tgrDocumentSubtype === 'COMPROBANTE_TRANSACCION');
                const certDoc =
                    payload.tgrPatentDocument && !primaryTgrIsReceipt
                        ? payload.tgrPatentDocument
                        : null;
                const receiptDoc =
                    payload.tgrReceiptDocument ??
                    (primaryTgrIsReceipt ? payload.tgrPatentDocument ?? null : null);

                tenureRecord = buildConsolidatedOnboardingTenurePayload({
                    tenureId,
                    projectId,
                    tenantId: ctx.tenantId,
                    tIn,
                    resolvedRegion,
                    resolvedCommune,
                    cdvDoc: payload.cdvDocument,
                    certDoc,
                    receiptDoc,
                    primaryTgrIsReceipt,
                    mergedThirdPartyContract,
                    thirdPartyDoc: payload.thirdPartyDocument,
                    instrumentCriticalFacts: resolvedInstrumentDigest?.criticalFacts,
                    instrumentRolNacionalMinero: resolvedInstrumentDigest?.rolNacionalMinero ?? null,
                    instrumentSurfaceHa: resolvedInstrumentDigest?.surfaceHa ?? null,
                    declaredOwnershipMode: payload.declaredOwnershipMode,
                    ownershipMatch: payload.ownershipMatch,
                    thirdPartyPrivateDocId,
                    permitExpiryDate: mergedSernageomin.expiryDate ?? null,
                    effectiveLegalExpiryDate,
                    nowIso,
                });
            }

            const ownershipSummary = buildOwnershipSummaryFromTenure(tenureRecord as any);
            const rawProjectForSummary = {
                regulatoryStage: resolvedStage,
                designTargetInstrument:
                    payload.instrumentCategory === 'PROYECTO_DISENO'
                        ? payload.designTargetInstrument ?? null
                        : null,
                sernageomin: mergedSernageomin,
                instrumentDigest: resolvedInstrumentDigest,
            };
            const instrumentSummary = buildInstrumentSummaryFromProject(rawProjectForSummary);

            const resolvedEnamiPadron =
                parsedEnamiPadron ||
                EnamiPadronStatusSchema.parse({
                    enrolled: false,
                    padronNumber: '',
                    enabledPlants: [],
                    modality: 'NONE',
                });

            const projectDoc = MiningProjectProfileSchema.parse({
                projectId,
                tenantId: ctx.tenantId,
                projectName: payload.projectName,
                projectCode: resolvedProjectCode,
                countryCode: 'CL',
                region: resolvedRegion,
                commune: resolvedCommune,
                mineralTargets: resolvedMineralTargets,
                geoFix: resolvedGeoFix,
                regulatoryStage: resolvedStage,
                designTargetInstrument:
                    payload.instrumentCategory === 'PROYECTO_DISENO'
                        ? payload.designTargetInstrument ?? null
                        : null,
                designModuleStatus:
                    payload.instrumentCategory === 'PROYECTO_DISENO'
                        ? payload.designModuleStatus || 'PENDING_DEVELOPMENT'
                        : 'ACTIVE',
                operationalStatus: 'ACTIVE',
                primaryManagerUid,
                actingManagerUid: null,
                actingValidUntil: null,
                effectiveManagerUid: primaryManagerUid,
                assignedMemberIds: primaryManagerUid ? [primaryManagerUid] : [],
                sernageomin: mergedSernageomin,
                enamiPadron: resolvedEnamiPadron,
                instrumentDigest: resolvedInstrumentDigest,
                ownershipSummary,
                instrumentSummary,
                lifecycleState: 'ACTIVE',
                hasLocation,
                hasExactLocation,
                locationPrecision: resolvedLocationPrecision,
                elevationM: hasExactLocation
                    ? resolvedOnboardingElevationM ?? resolvedGeoFix?.altitudeM ?? null
                    : null,
                hipobariaDs594Active:
                    hasExactLocation &&
                    typeof (resolvedOnboardingElevationM ?? resolvedGeoFix?.altitudeM) === 'number' &&
                    Number(resolvedOnboardingElevationM ?? resolvedGeoFix?.altitudeM) >= 3000,
                coverMediaUrl,
                kmzAsset: payload.kmzAsset ?? null,
                effectiveLegalExpiryDate,
                clarificationDocuments: payload.clarificationDocuments || [],
                createdAt: nowIso,
                updatedAt: nowIso,
                createdByUid: ctx.uid,
            });

            const finalProjectDoc: MiningProjectProfile = {
                ...projectDoc,
                passiveModuleSnapshot: buildPassiveModuleSnapshot(projectDoc),
            };

            const projectRef = db.collection('project_profiles').doc(projectId);
            const batch = db.batch();
            batch.set(projectRef, finalProjectDoc);

            if (tenureRecord && tenureId) {
                batch.set(projectRef.collection('mining_tenures').doc(tenureId), tenureRecord);
            }

            // Documentos legales en `legal_documents` (y cláusulas económicas privadas en `legal_private`)
            if (payload.cdvDocument) {
                const cdvDocId = `ldoc_cdv_${crypto.randomBytes(5).toString('hex')}`;
                const cdvPageCount = extractPositivePageCount(rawBody.cdvDocument);
                batch.set(projectRef.collection('legal_documents').doc(cdvDocId), {
                    documentId: cdvDocId,
                    projectId,
                    tenantId: ctx.tenantId,
                    documentCategory: 'CDV',
                    accessTier: 'PROJECT_SCOPED',
                    casSha256: payload.cdvDocument.casSha256,
                    downloadUrl: payload.cdvDocument.downloadUrl || null,
                    originalFilename: payload.cdvDocument.fileName || 'cdv.pdf',
                    originalBytes: payload.cdvDocument.originalBytes,
                    optimizedBytes: payload.cdvDocument.optimizedBytes,
                    savingsPct: payload.cdvDocument.savingsPct,
                    ...(cdvPageCount !== undefined ? { pageCount: cdvPageCount } : {}),
                    extractedDeadlines: payload.cdvDocument.extractedDeadlines || [],
                    hitlConfirmed: true,
                    hitlConfirmedAt: nowIso,
                    hitlConfirmedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
            }

            if (payload.tgrPatentDocument) {
                const tgrDocId = `ldoc_tgr_${crypto.randomBytes(5).toString('hex')}`;
                const tgrPageCount = extractPositivePageCount(rawBody.tgrPatentDocument);
                batch.set(projectRef.collection('legal_documents').doc(tgrDocId), {
                    documentId: tgrDocId,
                    projectId,
                    tenantId: ctx.tenantId,
                    documentCategory: 'PATENTE_TGR',
                    documentSubtype:
                        payload.tgrPatentDocument.documentSubtype ??
                        tenureRecord?.tgrDocumentSubtype ??
                        'CERTIFICADO_PAGO',
                    accessTier: 'PROJECT_SCOPED',
                    casSha256: payload.tgrPatentDocument.casSha256,
                    downloadUrl: payload.tgrPatentDocument.downloadUrl || null,
                    originalFilename: payload.tgrPatentDocument.fileName || 'patente_tgr.pdf',
                    originalBytes: payload.tgrPatentDocument.originalBytes,
                    optimizedBytes: payload.tgrPatentDocument.optimizedBytes,
                    savingsPct: payload.tgrPatentDocument.savingsPct,
                    ...(tgrPageCount !== undefined ? { pageCount: tgrPageCount } : {}),
                    extractedFacts: payload.tgrPatentDocument.extractedFacts || [],
                    extractedDeadlines: payload.tgrPatentDocument.extractedDeadlines || [],
                    hitlConfirmed: true,
                    hitlConfirmedAt: nowIso,
                    hitlConfirmedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
            }

            if (
                payload.tgrReceiptDocument &&
                payload.tgrReceiptDocument.casSha256 !== payload.tgrPatentDocument?.casSha256
            ) {
                const tgrReceiptDocId = `ldoc_tgr_rcpt_${crypto.randomBytes(5).toString('hex')}`;
                const receiptPageCount = extractPositivePageCount(rawBody.tgrReceiptDocument);
                batch.set(projectRef.collection('legal_documents').doc(tgrReceiptDocId), {
                    documentId: tgrReceiptDocId,
                    projectId,
                    tenantId: ctx.tenantId,
                    documentCategory: 'PATENTE_TGR',
                    documentSubtype:
                        payload.tgrReceiptDocument.documentSubtype ?? 'COMPROBANTE_TRANSACCION',
                    accessTier: 'PROJECT_SCOPED',
                    casSha256: payload.tgrReceiptDocument.casSha256,
                    downloadUrl: payload.tgrReceiptDocument.downloadUrl || null,
                    originalFilename:
                        payload.tgrReceiptDocument.fileName || 'comprobante_tgr.pdf',
                    originalBytes: payload.tgrReceiptDocument.originalBytes,
                    optimizedBytes: payload.tgrReceiptDocument.optimizedBytes,
                    savingsPct: payload.tgrReceiptDocument.savingsPct,
                    ...(receiptPageCount !== undefined ? { pageCount: receiptPageCount } : {}),
                    extractedFacts: payload.tgrReceiptDocument.extractedFacts || [],
                    extractedDeadlines: payload.tgrReceiptDocument.extractedDeadlines || [],
                    hitlConfirmed: true,
                    hitlConfirmedAt: nowIso,
                    hitlConfirmedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
            }

            if (payload.thirdPartyDocument) {
                const tpDocId = `ldoc_tp_${crypto.randomBytes(5).toString('hex')}`;
                const tpPageCount = extractPositivePageCount(rawBody.thirdPartyDocument);
                batch.set(projectRef.collection('legal_documents').doc(tpDocId), {
                    documentId: tpDocId,
                    projectId,
                    tenantId: ctx.tenantId,
                    documentCategory: 'CONTRATO_TERCERO',
                    accessTier: 'PROJECT_SCOPED',
                    casSha256: payload.thirdPartyDocument.casSha256,
                    downloadUrl: payload.thirdPartyDocument.downloadUrl || null,
                    originalFilename: payload.thirdPartyDocument.fileName || 'contrato_tercero.pdf',
                    originalBytes: payload.thirdPartyDocument.originalBytes,
                    optimizedBytes: payload.thirdPartyDocument.optimizedBytes,
                    savingsPct: payload.thirdPartyDocument.savingsPct,
                    ...(tpPageCount !== undefined ? { pageCount: tpPageCount } : {}),
                    executiveSummary: payload.thirdPartyDocument.executiveSummary || null,
                    extractedDeadlines: payload.thirdPartyDocument.extractedDeadlines || [],
                    hitlConfirmed: true,
                    hitlConfirmedAt: nowIso,
                    hitlConfirmedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
            }

            // Cláusulas económicas privadas confinadas exclusivamente en `legal_private` (solo ADMIN B2B)
            if (thirdPartyPrivateDocId) {
                batch.set(projectRef.collection('legal_private').doc(thirdPartyPrivateDocId), {
                    recordId: thirdPartyPrivateDocId,
                    documentCategory: 'CONTRATO_TERCERO',
                    casSha256:
                        payload.thirdPartyDocument?.casSha256 ||
                        mergedThirdPartyContract?.contractCasSha256 ||
                        null,
                    privateEconomicFacts: thirdPartyPrivateFacts,
                    executiveSummary:
                        payload.thirdPartyDocument?.executiveSummary ||
                        mergedThirdPartyContract?.executiveSummary ||
                        null,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
            }

            if (resolvedInstrumentDigest?.casSha256) {
                const instDocId = `ldoc_inst_${crypto.randomBytes(5).toString('hex')}`;
                const instPageCount = extractPositivePageCount(rawBody.instrumentDigest);
                batch.set(projectRef.collection('legal_documents').doc(instDocId), {
                    documentId: instDocId,
                    projectId,
                    tenantId: ctx.tenantId,
                    documentCategory:
                        payload.instrumentCategory === 'DECLARACION_MINERA'
                            ? 'RES_SERNAGEOMIN_DM'
                            : 'RES_SERNAGEOMIN_PM',
                    accessTier: 'PROJECT_SCOPED',
                    casSha256: resolvedInstrumentDigest.casSha256,
                    downloadUrl: resolvedInstrumentDigest.downloadUrl || null,
                    originalFilename: resolvedInstrumentDigest.fileName || 'instrumento_sernageomin.pdf',
                    originalBytes: resolvedInstrumentDigest.originalBytes ?? 0,
                    optimizedBytes: resolvedInstrumentDigest.optimizedBytes ?? 0,
                    savingsPct: resolvedInstrumentDigest.savingsPct ?? 0,
                    ...(instPageCount !== undefined ? { pageCount: instPageCount } : {}),
                    executiveSummary: resolvedInstrumentDigest.executiveSummary || null,
                    extractedMedia: resolvedInstrumentDigest.extractedMedia || [],
                    extractedDeadlines: resolvedInstrumentDigest.extractedDeadlines || [],
                    hitlConfirmed: true,
                    hitlConfirmedAt: nowIso,
                    hitlConfirmedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
            }

            for (let ci = 0; ci < (payload.clarificationDocuments || []).length; ci++) {
                const clar = payload.clarificationDocuments[ci];
                const rawClar = Array.isArray(rawBody.clarificationDocuments)
                    ? rawBody.clarificationDocuments[ci]
                    : undefined;
                const clarPageCount = extractPositivePageCount(rawClar);
                const clarDocId =
                    clar.clarificationId && /^[a-zA-Z0-9_-]{4,80}$/.test(clar.clarificationId)
                        ? `ldoc_clar_${clar.clarificationId}`
                        : `ldoc_clar_${crypto.randomBytes(5).toString('hex')}`;
                batch.set(projectRef.collection('legal_documents').doc(clarDocId), {
                    documentId: clarDocId,
                    projectId,
                    tenantId: ctx.tenantId,
                    documentCategory: 'ACLARACION_DOCUMENTAL',
                    accessTier: 'PROJECT_SCOPED',
                    casSha256: clar.casSha256,
                    originalFilename: clar.filename,
                    originalBytes: clar.originalBytes,
                    optimizedBytes: clar.optimizedBytes,
                    savingsPct: clar.savingsPct,
                    ...(clarPageCount !== undefined ? { pageCount: clarPageCount } : {}),
                    documentTitle: clar.documentTitle || clar.filename,
                    linkedAlertCode: clar.linkedAlertCode,
                    linkedAlertId: clar.linkedAlertId || null,
                    resolutionStatus: clar.resolutionStatus || 'ATTACHED_PENDING_REVIEW',
                    extractedSummary: clar.extractedSummary || '',
                    verifiedEffectiveExpiryDate: clar.verifiedEffectiveExpiryDate ?? null,
                    verifiedGrantorOrHolderName: clar.verifiedGrantorOrHolderName ?? null,
                    uploadedAtIso: clar.uploadedAtIso || nowIso,
                    hitlConfirmed: true,
                    hitlConfirmedAt: nowIso,
                    hitlConfirmedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
            }

            await batch.commit();

            // Vincular manager en `members` y `users` en modalidad `SINGLE_SITE_INTEGRATED`
            if (primaryManagerUid) {
                try {
                    const memberRef = db
                        .collection('accounts')
                        .doc(ctx.tenantId)
                        .collection('members')
                        .doc(primaryManagerUid);
                    const userRef = db.collection('users').doc(primaryManagerUid);
                    await db.runTransaction(async (tx) => {
                        const [mSnap, uSnap] = await Promise.all([tx.get(memberRef), tx.get(userRef)]);
                        if (mSnap.exists) {
                            const prev = Array.isArray(mSnap.data()?.assignedProjectIds)
                                ? mSnap.data()!.assignedProjectIds
                                : [];
                            tx.set(
                                memberRef,
                                { assignedProjectIds: Array.from(new Set([...prev, projectId])), updatedAt: nowIso },
                                { merge: true }
                            );
                        }
                        if (uSnap.exists) {
                            const uData = uSnap.data() || {};
                            const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                            const updatedMemberships = memberships.map((m: any) => {
                                if (m?.accountId !== ctx.tenantId) return m;
                                const mPrev = Array.isArray(m?.assignedProjectIds) ? m.assignedProjectIds : [];
                                return {
                                    ...m,
                                    assignedProjectIds: Array.from(new Set([...mPrev, projectId])),
                                    updatedAt: Date.now(),
                                };
                            });
                            tx.update(userRef, { memberships: updatedMemberships, updatedAt: Date.now() });
                        }
                    });
                } catch {
                    // No bloquear creación si el perfil de usuario no tiene documento aún
                }
            }

            // Disparar inteligencia territorial SOLO si hay coordenadas exactas (bloqueo estricto COMMUNE_CENTROID)
            let siteGeoIntel = null;
            if (hasExactLocation) {
                try {
                    siteGeoIntel = await Promise.race([
                        SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                            projectId,
                            tenantId: ctx.tenantId,
                            lat: resolvedGeoFix?.lat ?? null,
                            lng: resolvedGeoFix?.lng ?? null,
                            altitudeM: resolvedGeoFix?.altitudeM ?? resolvedOnboardingElevationM ?? null,
                            geoFixSource: resolvedLocationPrecision,
                            commune: resolvedCommune,
                            region: resolvedRegion,
                            kmzCentroid: payload.kmzAsset?.centroid ?? null,
                            kmzAsset: payload.kmzAsset ?? null,
                            forceRefresh: true,
                        }),
                        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
                    ]);
                } catch {
                    siteGeoIntel = null;
                }
            }

            // Consolidación única P8 server-side (cruza pilares P1..P7 -> P8 + reconcilia alertas)
            const hasPillarOnboardingData = Boolean(
                tenureRecord ||
                    payload.cdvDocument ||
                    payload.tgrPatentDocument ||
                    payload.tgrReceiptDocument ||
                    payload.thirdPartyDocument ||
                    resolvedInstrumentDigest?.casSha256
            );
            let consolidationResult = null;
            if (hasPillarOnboardingData) {
                consolidationResult = await ProjectConsolidationEngine.consolidateProject(
                    db,
                    ctx.tenantId,
                    projectId,
                    { preserveManualGeoFix: true }
                ).catch(() => null);
            }

            // Motor síncrono determinista de alertas (si consolidateProject no se ejecutó o falló)
            const alertsResult =
                consolidationResult?.reconciliation ??
                (await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                    db,
                    ctx.tenantId,
                    projectId
                ).catch(() => null));

            await AuditLedger.record({
                tenantId: ctx.tenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_MINING_PROJECT_ONBOARDING_COMMITTED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    projectName: finalProjectDoc.projectName,
                    instrumentCategory: payload.instrumentCategory,
                    regulatoryStage: resolvedStage,
                    hasTenure: Boolean(tenureRecord),
                    hasThirdPartyContract: Boolean(mergedThirdPartyContract),
                    extractedMediaCount: payload.instrumentDigest?.extractedMedia?.length ?? 0,
                    clarificationDocumentsCount: payload.clarificationDocuments?.length ?? 0,
                    openAlertsCount: alertsResult?.alertsSummary?.openCount ?? 0,
                    hasLocation,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            const operationalEligibility =
                alertsResult?.alertsSummary?.operationalEligibility ??
                (resolvedStage === 'DESIGN_NO_EXPLOITATION' ? 'DESIGN_ONLY' : 'BLOCKED_LEGAL');

            const hydratedProject = enrichProjectListRecord({
                ...finalProjectDoc,
                operationalEligibility,
                ...(alertsResult?.alertsSummary ? { alertsSummary: alertsResult.alertsSummary } : {}),
                ...(siteGeoIntel
                    ? {
                          elevationM: siteGeoIntel.elevationM,
                          hipobariaDs594Active: siteGeoIntel.hipobariaDs594Active,
                      }
                    : {}),
            });

            return res.status(201).json({
                success: true,
                project: hydratedProject,
                tenure: tenureRecord,
                alertsSummary: alertsResult?.alertsSummary ?? null,
                resolvedByClarification: alertsResult?.resolvedAlertIds ?? [],
                operationalEligibility,
                geoIntelligence: siteGeoIntel,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error consolidando alta de faena minera.',
            });
        }
    }
);

/**
 * GET /api/b2b/projects/assigned
 * Interfaz Única Multi-Faena para `OPERATIONS_MANAGER` (y vista integrada en `SINGLE_SITE_INTEGRATED`).
 * Nunca expone KYC, Rep. Legal, Carpeta SII ni tarifas privadas de poderes de compra.
 */
b2bProjectsRouter.get('/projects/assigned', async (req: B2BScopedRequest, res: Response) => {
    try {
        const ctx = req.b2bContext!;
        const snap = await db
            .collection('project_profiles')
            .where('tenantId', '==', ctx.tenantId)
            .get();

        const candidateDocs = snap.docs.filter((doc) => {
            const p = doc.data() || {};
            if (ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' && ctx.canAdminB2B) {
                return true;
            }
            if (ctx.assignedProjectIds.includes(doc.id)) return true;
            if (
                String(p.primaryManagerUid || '') === ctx.uid ||
                String(p.actingManagerUid || '') === ctx.uid ||
                String(p.effectiveManagerUid || '') === ctx.uid
            ) {
                return true;
            }
            return ctx.isSuperAdmin || ctx.isDevRoot;
        });

        const assignedProjects = await Promise.all(
            candidateDocs.map(async (doc) => {
                const p = doc.data() || {};
                const [alertsSnap, tenuresSnap, docsSnap, digestsSnap] = await Promise.all([
                    doc.ref.collection('compliance_alerts').limit(50).get().catch(() => null),
                    doc.ref.collection('mining_tenures').limit(50).get().catch(() => null),
                    doc.ref.collection('legal_documents').limit(50).get().catch(() => null),
                    p.offtakeSummary
                        ? Promise.resolve(null)
                        : doc.ref
                              .collection('commercial_offtake_digests')
                              .limit(50)
                              .get()
                              .catch(() => null),
                ]);

                const alerts = (alertsSnap?.docs || [])
                    .map((a) => ({ alertId: a.id, ...(a.data() || {}) }))
                    .filter((a: any) => String(a.status || 'OPEN').toUpperCase() !== 'RESOLVED');

                const tenures = (tenuresSnap?.docs || []).map((t) => {
                    const td = t.data() || {};
                    return {
                        tenureId: t.id,
                        concessionName: td.concessionName || '',
                        concessionType: td.concessionType || 'EXPLOITATION',
                        rolNacionalMinero: td.rolNacionalMinero || '',
                        surfaceHa: td.surfaceHa || 0,
                        crsDatum: td.crsDatum || 'SIRGAS-Chile',
                        exploitationTitleType: td.exploitationTitleType || 'OWNED',
                        cdvIssueDate: td.cdvIssueDate || null,
                        effectiveLegalExpiryDate: td.effectiveLegalExpiryDate || null,
                    };
                });

                const operationalDocs = (docsSnap?.docs || [])
                    .map((d) => ({ documentId: d.id, ...(d.data() || {}) }))
                    .filter((d: any) => String(d.accessTier || '').toUpperCase() !== 'CONTRACTUAL_PRIVATE');

                const resolvedOfftakeSummary = p.offtakeSummary
                    ? OfftakeSummarySchema.parse(p.offtakeSummary)
                    : computeOfftakeSummaryFromDigests(
                          (digestsSnap?.docs || []).map((d) => d.data() || {})
                      );

                const resolvedEnamiPadron = ctx.canAdminB2B
                    ? p.enamiPadron || null
                    : sanitizeEnamiPadronForOperations(p.enamiPadron);

                return enrichProjectListRecord({
                    ...p,
                    projectId: doc.id,
                    tenantId: ctx.tenantId,
                    projectName: p.projectName || '',
                    projectCode: p.projectCode || '',
                    countryCode: p.countryCode || 'CL',
                    region: p.region || '',
                    commune: p.commune || '',
                    mineralTargets: Array.isArray(p.mineralTargets) ? p.mineralTargets : [],
                    geoFix: p.geoFix || null,
                    regulatoryStage: p.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                    operationalStatus: p.operationalStatus || 'ACTIVE',
                    primaryManagerUid: p.primaryManagerUid || null,
                    actingManagerUid: p.actingManagerUid || null,
                    actingValidUntil: p.actingValidUntil || null,
                    effectiveManagerUid: resolveEffectiveManagerUid({
                        primaryManagerUid: p.primaryManagerUid,
                        actingManagerUid: p.actingManagerUid,
                        actingValidUntil: p.actingValidUntil,
                    }),
                    assignedMemberIds: Array.isArray(p.assignedMemberIds) ? p.assignedMemberIds : [],
                    sernageomin: p.sernageomin || null,
                    enamiPadron: resolvedEnamiPadron,
                    offtakeSummary: resolvedOfftakeSummary,
                    enamiSummary: p.enamiSummary || null,
                    buyersSummary: p.buyersSummary || null,
                    effectiveLegalExpiryDate: p.effectiveLegalExpiryDate || null,
                    tenures,
                    operationalDocuments: operationalDocs,
                    openAlertsCount: alerts.length,
                    criticalAlertsCount: alerts.filter((a: any) => a.severity === 'CRITICAL').length,
                    alerts,
                });
            })
        );

        const responsePayload = {
            success: true,
            operationalTopology: ctx.operationalTopology,
            b2bScope: ctx.b2bScope || null,
            projects: assignedProjects,
        };

        return res.status(200).json(
            ctx.canAdminB2B ? responsePayload : sanitizePayloadForOperations(responsePayload)
        );
    } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Error cargando cabina multi-faena.' });
    }
});

/**
 * POST /api/b2b/projects
 * Crea proyecto/faena minera validando bloqueo de 2ª faena en `SINGLE_SITE_INTEGRATED` + Step-Up OTP + "ACTUALIZAR".
 */
/**
 * POST /api/b2b/projects/draft
 * Crea una faena en estado borrador (`lifecycleState: 'DRAFT'`) con 1 paso (sin OTP).
 * Permite trabajar directamente sobre la ficha única de faena (cargar PDFs, extraer, cruzar P8)
 * y activar/consolidar definitivamente después con Step-Up OTP + `"ACTUALIZAR"`.
 */
b2bProjectsRouter.post(
    '/projects/draft',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = CreateDraftProjectPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de borrador de faena inválido.',
                    code: 'INVALID_DRAFT_PROJECT_PAYLOAD',
                    details: parsed.error.format(),
                });
            }

            const payload = parsed.data;

            const existingSnap = await db
                .collection('project_profiles')
                .where('tenantId', '==', ctx.tenantId)
                .get();
            const existingActive = existingSnap.docs.filter(
                (d) => String(d.data()?.operationalStatus || 'ACTIVE').toUpperCase() !== 'CLOSED'
            );

            if (ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' && existingActive.length >= 1) {
                return res.status(409).json({
                    error: 'La cuenta está configurada en modalidad 1 faena integrada (SINGLE_SITE_INTEGRATED). Complete la conversión a MULTI_SITE_SEGREGATED antes de registrar una segunda faena.',
                    code: 'TOPOLOGY_UPGRADE_REQUIRED',
                    currentTopology: ctx.operationalTopology,
                    existingActiveCount: existingActive.length,
                });
            }

            if (existingActive.length >= ctx.maxSites) {
                return res.status(409).json({
                    error: `Se alcanzó el límite de faenas activas (${ctx.maxSites}) configurado para la cuenta.`,
                    code: 'MAX_SITES_LIMIT_REACHED',
                    maxSites: ctx.maxSites,
                });
            }

            const nowIso = new Date().toISOString();
            const projectId = `prj_${crypto.randomBytes(8).toString('hex')}`;
            const primaryManagerUid =
                ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' ? ctx.uid : null;

            const draftDoc = MiningProjectProfileSchema.parse({
                projectId,
                tenantId: ctx.tenantId,
                projectName: payload.projectName,
                projectCode: '',
                countryCode: 'CL',
                region: payload.region || '',
                commune: payload.commune || '',
                mineralTargets: [],
                geoFix: null,
                regulatoryStage: payload.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                operationalStatus: 'ACTIVE',
                lifecycleState: 'DRAFT',
                hasLocation: false,
                hasExactLocation: false,
                locationPrecision: 'NONE',
                elevationM: null,
                hipobariaDs594Active: false,
                effectiveLegalExpiryDate: null,
                primaryManagerUid,
                actingManagerUid: null,
                actingValidUntil: null,
                effectiveManagerUid: primaryManagerUid,
                assignedMemberIds: primaryManagerUid ? [primaryManagerUid] : [],
                sernageomin: {
                    resolutionNumber: '',
                    closurePlanResolution: '',
                    closurePlanType: 'PENDING',
                    rcaNumber: '',
                },
                enamiPadron: {
                    enrolled: false,
                    padronNumber: '',
                    enabledPlants: [],
                    modality: 'NONE',
                },
                createdAt: nowIso,
                updatedAt: nowIso,
                createdByUid: ctx.uid,
            });

            const finalDraftDoc: MiningProjectProfile = {
                ...draftDoc,
                passiveModuleSnapshot: buildPassiveModuleSnapshot(draftDoc),
            };

            const projectRef = db.collection('project_profiles').doc(projectId);
            await projectRef.set(finalDraftDoc);

            if (primaryManagerUid) {
                try {
                    const memberRef = db
                        .collection('accounts')
                        .doc(ctx.tenantId)
                        .collection('members')
                        .doc(primaryManagerUid);
                    const userRef = db.collection('users').doc(primaryManagerUid);
                    await db.runTransaction(async (tx) => {
                        const [mSnap, uSnap] = await Promise.all([tx.get(memberRef), tx.get(userRef)]);
                        if (mSnap.exists) {
                            const prev = Array.isArray(mSnap.data()?.assignedProjectIds)
                                ? mSnap.data()!.assignedProjectIds
                                : [];
                            tx.set(
                                memberRef,
                                { assignedProjectIds: Array.from(new Set([...prev, projectId])), updatedAt: nowIso },
                                { merge: true }
                            );
                        }
                        if (uSnap.exists) {
                            const uData = uSnap.data() || {};
                            const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                            const updatedMemberships = memberships.map((m: any) => {
                                if (m?.accountId !== ctx.tenantId) return m;
                                const mPrev = Array.isArray(m?.assignedProjectIds) ? m.assignedProjectIds : [];
                                return {
                                    ...m,
                                    assignedProjectIds: Array.from(new Set([...mPrev, projectId])),
                                    updatedAt: Date.now(),
                                };
                            });
                            tx.update(userRef, { memberships: updatedMemberships, updatedAt: Date.now() });
                        }
                    });
                } catch {
                    // No bloquear creación de borrador si aún no existe ficha de usuario/miembro
                }
            }

            await AuditLedger.record({
                tenantId: ctx.tenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_MINING_PROJECT_DRAFT_CREATED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    projectName: finalDraftDoc.projectName,
                    regulatoryStage: finalDraftDoc.regulatoryStage,
                    lifecycleState: 'DRAFT',
                    operationalTopology: ctx.operationalTopology,
                    primaryManagerUid,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(201).json({
                success: true,
                project: enrichProjectListRecord(finalDraftDoc),
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error creando borrador de faena.' });
        }
    }
);

b2bProjectsRouter.post(
    '/projects',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const parsed = CreateMiningProjectPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de creación de proyecto minero inválido.',
                    details: parsed.error.format(),
                });
            }

            const payload = parsed.data;

            // Regla de topología: en `SINGLE_SITE_INTEGRATED` se bloquea la creación de una 2ª faena
            const existingSnap = await db
                .collection('project_profiles')
                .where('tenantId', '==', ctx.tenantId)
                .get();
            const existingActive = existingSnap.docs.filter(
                (d) => String(d.data()?.operationalStatus || 'ACTIVE').toUpperCase() !== 'CLOSED'
            );

            if (ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED' && existingActive.length >= 1) {
                return res.status(409).json({
                    error: 'La cuenta está configurada en modalidad 1 faena integrada (SINGLE_SITE_INTEGRATED). Complete la conversión a MULTI_SITE_SEGREGATED antes de registrar una segunda faena.',
                    code: 'TOPOLOGY_UPGRADE_REQUIRED',
                    currentTopology: ctx.operationalTopology,
                    existingActiveCount: existingActive.length,
                });
            }

            if (existingActive.length >= ctx.maxSites) {
                return res.status(409).json({
                    error: `Se alcanzó el límite de faenas activas (${ctx.maxSites}) configurado para la cuenta.`,
                    code: 'MAX_SITES_LIMIT_REACHED',
                    maxSites: ctx.maxSites,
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
                stepUpProof: payload.stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'PROJECT_CREATE',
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
            const projectId = `prj_${crypto.randomBytes(8).toString('hex')}`;
            const primaryManagerUid =
                payload.primaryManagerUid !== undefined
                    ? payload.primaryManagerUid
                    : ctx.operationalTopology === 'SINGLE_SITE_INTEGRATED'
                    ? ctx.uid
                    : null;

            const sernageomin = {
                resolutionNumber: '',
                closurePlanResolution: '',
                closurePlanType: 'PENDING' as const,
                rcaNumber: '',
                ...(payload.sernageomin || {}),
            };
            const enamiPadron = {
                enrolled: false,
                padronNumber: '',
                enabledPlants: [] as string[],
                modality: 'NONE' as const,
                ...(payload.enamiPadron || {}),
            };

            const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                sernageomin.expiryDate ?? null,
                null
            );

            const projectDoc = MiningProjectProfileSchema.parse({
                projectId,
                tenantId: ctx.tenantId,
                projectName: payload.projectName,
                projectCode: payload.projectCode,
                countryCode: 'CL',
                region: payload.region,
                commune: payload.commune,
                mineralTargets: payload.mineralTargets,
                geoFix: payload.geoFix ?? null,
                regulatoryStage: payload.regulatoryStage,
                operationalStatus: payload.operationalStatus,
                primaryManagerUid,
                actingManagerUid: null,
                actingValidUntil: null,
                effectiveManagerUid: primaryManagerUid,
                assignedMemberIds: primaryManagerUid ? [primaryManagerUid] : [],
                sernageomin,
                enamiPadron,
                effectiveLegalExpiryDate,
                createdAt: nowIso,
                updatedAt: nowIso,
                createdByUid: ctx.uid,
            });

            const passiveModuleSnapshot = buildPassiveModuleSnapshot(projectDoc);
            const finalDoc: MiningProjectProfile = {
                ...projectDoc,
                passiveModuleSnapshot,
            };

            const projectRef = db.collection('project_profiles').doc(projectId);
            await db.runTransaction(async (tx) => {
                const memberRef = primaryManagerUid
                    ? db
                          .collection('accounts')
                          .doc(ctx.tenantId)
                          .collection('members')
                          .doc(primaryManagerUid)
                    : null;
                const userRef = primaryManagerUid
                    ? db.collection('users').doc(primaryManagerUid)
                    : null;

                const mSnap = memberRef ? await tx.get(memberRef) : null;
                const uSnap = userRef ? await tx.get(userRef) : null;

                tx.set(projectRef, finalDoc);

                if (memberRef && mSnap?.exists) {
                    const prev = Array.isArray(mSnap.data()?.assignedProjectIds)
                        ? mSnap.data()!.assignedProjectIds
                        : [];
                    const mergedAssigned = Array.from(new Set([...prev, projectId]));
                    tx.set(
                        memberRef,
                        {
                            assignedProjectIds: mergedAssigned,
                            updatedAt: nowIso,
                        },
                        { merge: true }
                    );

                    if (userRef && uSnap?.exists) {
                        const uData = uSnap.data() || {};
                        const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                        const updatedMemberships = memberships.map((m: any) => {
                            if (m?.accountId !== ctx.tenantId) return m;
                            const mPrev = Array.isArray(m?.assignedProjectIds)
                                ? m.assignedProjectIds
                                : [];
                            return {
                                ...m,
                                assignedProjectIds: Array.from(new Set([...mPrev, projectId])),
                                updatedAt: Date.now(),
                            };
                        });
                        tx.update(userRef, {
                            memberships: updatedMemberships,
                            updatedAt: Date.now(),
                        });
                    }
                } else if (userRef && uSnap?.exists) {
                    const uData = uSnap.data() || {};
                    const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                    const updatedMemberships = memberships.map((m: any) => {
                        if (m?.accountId !== ctx.tenantId) return m;
                        const mPrev = Array.isArray(m?.assignedProjectIds)
                            ? m.assignedProjectIds
                            : [];
                        return {
                            ...m,
                            assignedProjectIds: Array.from(new Set([...mPrev, projectId])),
                            updatedAt: Date.now(),
                        };
                    });
                    tx.update(userRef, {
                        memberships: updatedMemberships,
                        updatedAt: Date.now(),
                    });
                }
            });

            await AuditLedger.record({
                tenantId: ctx.tenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_MINING_PROJECT_CREATED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    projectName: finalDoc.projectName,
                    regulatoryStage: finalDoc.regulatoryStage,
                    operationalTopology: ctx.operationalTopology,
                    primaryManagerUid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(201).json({
                success: true,
                project: finalDoc,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error creando proyecto minero.' });
        }
    }
);

/**
 * GET /api/b2b/projects/:projectId
 */
b2bProjectsRouter.get('/projects/:projectId', async (req: B2BScopedRequest, res: Response) => {
    try {
        const ctx = req.b2bContext!;
        const projectId = String(req.params.projectId || '').trim();
        if (!projectId) {
            return res.status(400).json({ error: 'projectId requerido.' });
        }

        const projectRef = db.collection('project_profiles').doc(projectId);
        const projectSnap = await projectRef.get();
        if (!projectSnap.exists) {
            return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
        }

        let projectData: Record<string, any> = projectSnap.data() || {};
        if (String(projectData.tenantId || '') !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
            return res.status(403).json({ error: 'Acceso denegado a proyecto de otra cuenta.' });
        }

        if (!canAccessProject(ctx, projectId, projectData)) {
            return res.status(403).json({
                error: 'Acceso denegado: la faena no está asignada a este usuario.',
                code: 'PROJECT_ACCESS_DENIED',
            });
        }

        // Auto-saneamiento lazy para registros pre-v3 (deriva vencimiento y re-reconcilia alertas bloqueantes)
        const instrumentSummaryCheck = buildInstrumentSummaryFromProject(projectData);
        const derivedExpiryCheck = deriveInstrumentExpiryDate({
            explicitExpiryDate:
                projectData.instrumentDigest?.expiryDate ||
                projectData.sernageomin?.expiryDate ||
                null,
            resolutionDate:
                projectData.instrumentDigest?.resolutionDate ||
                projectData.sernageomin?.resolutionDate ||
                null,
            notificationDate:
                projectData.instrumentDigest?.art21NoticeDate ||
                projectData.sernageomin?.art21NoticeDate ||
                null,
            usefulLifeYears: projectData.instrumentDigest?.usefulLifeYears ?? null,
        });
        const needsV3Reconcile =
            (instrumentSummaryCheck.isExpired &&
                projectData.operationalEligibility !== 'BLOCKED_LEGAL') ||
            (instrumentSummaryCheck.instrumentCategory !== 'PROYECTO_DISENO' &&
                !projectData.instrumentDigest?.expiryDate &&
                Boolean(instrumentSummaryCheck.expiryDate)) ||
            (instrumentSummaryCheck.instrumentCategory !== 'PROYECTO_DISENO' &&
                !projectData.instrumentDigest?.expiryDate &&
                !projectData.sernageomin?.expiryDate &&
                projectData.operationalEligibility === 'ELIGIBLE');

        if (needsV3Reconcile) {
            const patchData: Record<string, any> = {
                instrumentSummary: instrumentSummaryCheck,
            };
            if (derivedExpiryCheck.expiryDate) {
                if (projectData.instrumentDigest && !projectData.instrumentDigest.expiryDate) {
                    patchData.instrumentDigest = {
                        ...projectData.instrumentDigest,
                        expiryDate: derivedExpiryCheck.expiryDate,
                        expiryBasis:
                            projectData.instrumentDigest.expiryBasis ||
                            derivedExpiryCheck.expiryBasis,
                    };
                }
                if (projectData.sernageomin && !projectData.sernageomin.expiryDate) {
                    patchData.sernageomin = {
                        ...projectData.sernageomin,
                        expiryDate: derivedExpiryCheck.expiryDate,
                    };
                }
                patchData.effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    projectData.effectiveLegalExpiryDate ?? null,
                    derivedExpiryCheck.expiryDate
                );
            }
            if (instrumentSummaryCheck.isExpired) {
                patchData.operationalEligibility = 'BLOCKED_LEGAL';
            }

            await projectRef.set(patchData, { merge: true }).catch(() => null);
            await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                db,
                String(projectData.tenantId || ctx.tenantId),
                projectId
            ).catch(() => null);

            const refreshedSnap = await projectRef.get().catch(() => null);
            if (refreshedSnap?.exists) {
                projectData = refreshedSnap.data() || projectData;
            }
        }

        const [
            tenuresSnap,
            legalDocsSnap,
            digestsSnap,
            alertsSnap,
            assignmentsSnap,
            privateSnap,
            pillarExtractionsSnap,
        ] = await Promise.all([
            projectRef.collection('mining_tenures').limit(100).get(),
            projectRef.collection('legal_documents').limit(100).get(),
            projectRef.collection('commercial_offtake_digests').limit(100).get(),
            projectRef.collection('compliance_alerts').limit(100).get(),
            projectRef.collection('manager_assignments').limit(50).get(),
            ctx.canAdminB2B
                ? projectRef.collection('legal_private').limit(50).get().catch(() => null)
                : Promise.resolve(null),
            projectRef.collection('pillar_extractions').limit(100).get().catch(() => null),
        ]);

        const tenures = tenuresSnap.docs.map((d) => {
            const td = { tenureId: d.id, ...(d.data() || {}) } as Record<string, any>;
            if (!ctx.canAdminB2B && td.thirdPartyContract) {
                const { dynamicFactsRefId: _omitRef, ...safeContract } = td.thirdPartyContract;
                td.thirdPartyContract = safeContract;
            }
            return td;
        });
        const legalDocuments = legalDocsSnap.docs
            .map((d) => ({ documentId: d.id, ...(d.data() || {}) }))
            .filter(
                (doc: any) =>
                    ctx.canAdminB2B || String(doc.accessTier || '').toUpperCase() !== 'CONTRACTUAL_PRIVATE'
            );
        const offtakeDigests = digestsSnap
            ? digestsSnap.docs.map((d) => ({ digestId: d.id, ...(d.data() || {}) }))
            : [];
        const complianceAlerts = alertsSnap.docs.map((d) => ({ alertId: d.id, ...(d.data() || {}) }));
        const managerAssignments = assignmentsSnap.docs
            .map((d) => ({ assignmentId: d.id, ...(d.data() || {}) }))
            .sort((a: any, b: any) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        const privateLegalRecords =
            ctx.canAdminB2B && privateSnap
                ? privateSnap.docs.map((d) => ({ recordId: d.id, ...(d.data() || {}) }))
                : [];
        const pillarExtractions = pillarExtractionsSnap
            ? pillarExtractionsSnap.docs
                  .map((d) => ({ extractionId: d.id, ...(d.data() || {}) }))
                  .sort((a: any, b: any) =>
                      String(b.extractedAt || b.updatedAt || '').localeCompare(
                          String(a.extractedAt || a.updatedAt || '')
                      )
                  )
            : [];

        const responsePayload = {
            success: true,
            project: enrichProjectListRecord({
                projectId,
                ...projectData,
                ...(ctx.canAdminB2B
                    ? {}
                    : { enamiPadron: sanitizeEnamiPadronForOperations(projectData.enamiPadron) }),
                effectiveManagerUid: resolveEffectiveManagerUid({
                    primaryManagerUid: projectData.primaryManagerUid,
                    actingManagerUid: projectData.actingManagerUid,
                    actingValidUntil: projectData.actingValidUntil,
                }),
            }),
            tenures,
            legalDocuments,
            offtakeDigests,
            complianceAlerts,
            managerAssignments,
            pillarExtractions,
            ...(ctx.canAdminB2B ? { privateLegalRecords } : {}),
        };

        return res.status(200).json(
            ctx.canAdminB2B ? responsePayload : sanitizePayloadForOperations(responsePayload)
        );
    } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Error cargando detalle de faena.' });
    }
});

/**
 * PATCH /api/b2b/projects/:projectId
 */
b2bProjectsRouter.patch(
    '/projects/:projectId',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const parsed = UpdateMiningProjectPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de actualización de proyecto inválido.',
                    details: parsed.error.format(),
                });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const existing = projectSnap.data() || {};
            const resourceTenantId = String(existing.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const payload = parsed.data;
            const mergedSernageomin = {
                ...(existing.sernageomin || {}),
                ...(payload.sernageomin || {}),
            };
            const mergedEnami = {
                ...(existing.enamiPadron || {}),
                ...(payload.enamiPadron || {}),
            };
            const nextStage = payload.regulatoryStage ?? existing.regulatoryStage ?? 'DESIGN_NO_EXPLOITATION';

            // Validar bloqueo si se intenta pasar de DESIGN_NO_EXPLOITATION a explotación productiva con concesión EXPLORATION
            if (nextStage !== 'DESIGN_NO_EXPLOITATION') {
                const tenuresSnap = await projectRef.collection('mining_tenures').limit(50).get();
                const allExploration =
                    !tenuresSnap.empty &&
                    tenuresSnap.docs.every((d) => String(d.data()?.concessionType || '') === 'EXPLORATION');
                if (allExploration) {
                    return res.status(400).json({
                        error: 'No es posible activar fase de explotación cuando todas las pertenencias son de EXPLORACIÓN (pedimento/manifestación).',
                        code: 'EXPLORATION_CANNOT_EXPLOIT',
                    });
                }
            }

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof: payload.stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'PROJECT_UPDATE',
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

            // Recalcular effectiveLegalExpiryDate = min(permitExpiryDate, contratos terceros)
            const tenuresSnap = await projectRef.collection('mining_tenures').limit(100).get();
            let effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                mergedSernageomin.expiryDate ?? null,
                null
            );
            for (const tDoc of tenuresSnap.docs) {
                const endDate = tDoc.data()?.thirdPartyContract?.endDate ?? null;
                effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                    effectiveLegalExpiryDate,
                    endDate
                );
            }

            const nowIso = new Date().toISOString();
            const updatedProject: Record<string, any> = {
                ...existing,
                tenantId: resourceTenantId,
                ...(payload.projectName !== undefined ? { projectName: payload.projectName } : {}),
                ...(payload.projectCode !== undefined ? { projectCode: payload.projectCode } : {}),
                ...(payload.region !== undefined ? { region: payload.region } : {}),
                ...(payload.commune !== undefined ? { commune: payload.commune } : {}),
                ...(payload.mineralTargets !== undefined ? { mineralTargets: payload.mineralTargets } : {}),
                ...(payload.geoFix !== undefined ? { geoFix: payload.geoFix } : {}),
                ...(payload.designTargetInstrument !== undefined
                    ? { designTargetInstrument: payload.designTargetInstrument }
                    : {}),
                ...(payload.designModuleStatus !== undefined
                    ? { designModuleStatus: payload.designModuleStatus }
                    : {}),
                ...(payload.instrumentDigest !== undefined
                    ? { instrumentDigest: payload.instrumentDigest }
                    : {}),
                ...(payload.kmzAsset !== undefined ? { kmzAsset: payload.kmzAsset } : {}),
                ...(payload.elevationM !== undefined ? { elevationM: payload.elevationM } : {}),
                ...(payload.hipobariaDs594Active !== undefined
                    ? { hipobariaDs594Active: payload.hipobariaDs594Active }
                    : {}),
                ...(payload.coverMediaUrl !== undefined ? { coverMediaUrl: payload.coverMediaUrl } : {}),
                regulatoryStage: nextStage,
                operationalStatus: payload.operationalStatus ?? existing.operationalStatus ?? 'ACTIVE',
                sernageomin: mergedSernageomin,
                enamiPadron: mergedEnami,
                effectiveLegalExpiryDate,
                updatedAt: nowIso,
            };
            updatedProject.instrumentSummary = buildInstrumentSummaryFromProject(updatedProject);
            if ((req.body as Record<string, any>)?.activateDraft === true) {
                updatedProject.lifecycleState = 'ACTIVE';
            }
            const patchHasExactCoords = Boolean(
                (updatedProject.geoFix &&
                    typeof updatedProject.geoFix.lat === 'number' &&
                    typeof updatedProject.geoFix.lng === 'number' &&
                    String(updatedProject.locationPrecision || '').toUpperCase() !== 'COMMUNE_CENTROID') ||
                    updatedProject.kmzAsset?.centroid
            );
            updatedProject.hasExactLocation = patchHasExactCoords;
            updatedProject.hasLocation = patchHasExactCoords;
            updatedProject.locationPrecision = updatedProject.kmzAsset?.centroid
                ? 'EXACT_KMZ'
                : patchHasExactCoords
                ? updatedProject.locationPrecision &&
                  updatedProject.locationPrecision !== 'COMMUNE_CENTROID' &&
                  updatedProject.locationPrecision !== 'NONE'
                    ? updatedProject.locationPrecision
                    : 'EXACT_GPS'
                : String(updatedProject.commune || '').trim()
                ? 'COMMUNE_CENTROID'
                : 'NONE';
            if (!updatedProject.coverMediaUrl && updatedProject.instrumentDigest?.extractedMedia?.[0]?.downloadUrl) {
                updatedProject.coverMediaUrl = updatedProject.instrumentDigest.extractedMedia[0].downloadUrl;
            }
            updatedProject.passiveModuleSnapshot = buildPassiveModuleSnapshot({
                projectId,
                tenantId: resourceTenantId,
                projectName: updatedProject.projectName,
                operationalStatus: updatedProject.operationalStatus,
                regulatoryStage: updatedProject.regulatoryStage,
                sernageomin: updatedProject.sernageomin,
                primaryManagerUid: updatedProject.primaryManagerUid,
                actingManagerUid: updatedProject.actingManagerUid,
                effectiveManagerUid: updatedProject.effectiveManagerUid,
                assignedMemberIds: updatedProject.assignedMemberIds,
            });

            await projectRef.set(updatedProject, { merge: true });

            // Reconciliación síncrona de alertas (auto-resuelve alertas subsanadas)
            const alertsResult = await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                db,
                resourceTenantId,
                projectId
            ).catch(() => null);
            if (alertsResult?.alertsSummary) {
                updatedProject.alertsSummary = alertsResult.alertsSummary;
            }

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_MINING_PROJECT_UPDATED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    regulatoryStage: updatedProject.regulatoryStage,
                    operationalStatus: updatedProject.operationalStatus,
                    effectiveLegalExpiryDate,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                project: enrichProjectListRecord(updatedProject),
                alertsSummary: alertsResult?.alertsSummary ?? updatedProject.alertsSummary ?? null,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error actualizando proyecto minero.' });
        }
    }
);

// ═══════════════════════════════════════════════════════════════════════════════
// 4. PROPIEDAD MINERA (`mining_tenures`), EXTRACCIÓN IA Y COMMIT HITL 1 A 1
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * POST /api/b2b/projects/:projectId/tenures
 */
b2bProjectsRouter.post(
    '/projects/:projectId/tenures',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const parsed = UpsertMiningTenurePayloadSchema.safeParse({
                ...(req.body || {}),
                tenure: {
                    ...(req.body?.tenure || {}),
                    projectId,
                    tenantId: resourceTenantId,
                },
            });
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de propiedad minera (CDV / Tercero) inválido.',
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

            let resourceAccountTaxId = ctx.accountData.taxId || ctx.accountData.rut || null;
            if (resourceTenantId !== ctx.tenantId) {
                const resAccSnap = await db.collection('accounts').doc(resourceTenantId).get().catch(() => null);
                const resAccData = resAccSnap?.exists ? resAccSnap.data() || {} : {};
                resourceAccountTaxId = resAccData.taxId || resAccData.rut || null;
            }

            const { tenure, stepUpProof } = parsed.data;
            const flags = evaluateMiningTenureFlags(tenure, resourceAccountTaxId);

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'TENURE_UPSERT',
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
            const tenureId = tenure.tenureId || `ten_${crypto.randomBytes(6).toString('hex')}`;
            const permitExpiryDate = tenure.permitExpiryDate ?? projectData.sernageomin?.expiryDate ?? null;
            const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                permitExpiryDate,
                tenure.thirdPartyContract?.endDate ?? null
            );

            const tenureRecord: MiningTenure = MiningTenureSchema.parse({
                ...tenure,
                tenureId,
                projectId,
                tenantId: resourceTenantId,
                permitExpiryDate,
                effectiveLegalExpiryDate,
                createdAt: tenure.createdAt || nowIso,
                updatedAt: nowIso,
            });

            await projectRef.collection('mining_tenures').doc(tenureId).set(tenureRecord, { merge: true });

            // Actualizar fecha legal vinculante en proyecto y estado TITLE_EXPIRED si el contrato está vencido
            const hasExpiredContract = flags.some((f) => f.code === 'CONTRACT_EXPIRED');
            const nextProjectExpiry = computeEffectiveLegalExpiryDate(
                projectData.effectiveLegalExpiryDate ?? projectData.sernageomin?.expiryDate ?? null,
                effectiveLegalExpiryDate
            );
            const ownershipSummary = buildOwnershipSummaryFromTenure(tenureRecord);
            const projectPatch: Record<string, any> = {
                effectiveLegalExpiryDate: nextProjectExpiry,
                ...(ownershipSummary ? { ownershipSummary } : {}),
                ...(tenureRecord.commune && !projectData.commune ? { commune: tenureRecord.commune } : {}),
                ...(tenureRecord.region && !projectData.region ? { region: tenureRecord.region } : {}),
                updatedAt: nowIso,
            };
            if (hasExpiredContract && projectData.operationalStatus !== 'CLOSED') {
                projectPatch.operationalStatus = 'TITLE_EXPIRED';
            }
            await projectRef.set(projectPatch, { merge: true });

            // Reconciliación síncrona de alertas (auto-resuelve alertas al renovar CDV o contrato tercero)
            const alertsResult = await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                db,
                resourceTenantId,
                projectId
            ).catch(() => null);

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_MINING_TENURE_UPSERTED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}/mining_tenures/${tenureId}`,
                details: {
                    projectId,
                    tenureId,
                    concessionType: tenureRecord.concessionType,
                    exploitationTitleType: tenureRecord.exploitationTitleType,
                    effectiveLegalExpiryDate,
                    flagCodes: flags.map((f) => f.code),
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                tenure: tenureRecord,
                flags,
                effectiveLegalExpiryDate,
                alertsSummary: alertsResult?.alertsSummary ?? null,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error registrando pertenencia minera.' });
        }
    }
);

/**
 * PATCH /api/b2b/projects/:projectId/tenures/:tenureId
 * Alias PATCH para actualización puntual de pertenencia / renovación CDV o título de tercero con reconciliación de alertas.
 */
b2bProjectsRouter.patch(
    '/projects/:projectId/tenures/:tenureId',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const tenureId = String(req.params.tenureId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const existingTenureSnap = await projectRef.collection('mining_tenures').doc(tenureId).get();
            const existingTenure = existingTenureSnap.exists ? existingTenureSnap.data() || {} : {};

            const parsed = UpsertMiningTenurePayloadSchema.safeParse({
                ...(req.body || {}),
                tenure: {
                    ...existingTenure,
                    ...(req.body?.tenure || {}),
                    tenureId,
                    projectId,
                    tenantId: resourceTenantId,
                },
            });
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de actualización de pertenencia inválido.',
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

            const { tenure, stepUpProof } = parsed.data;
            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'TENURE_UPSERT',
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
            const permitExpiryDate = tenure.permitExpiryDate ?? projectData.sernageomin?.expiryDate ?? null;
            const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                permitExpiryDate,
                tenure.thirdPartyContract?.endDate ?? null
            );
            const tenureRecord: MiningTenure = MiningTenureSchema.parse({
                ...tenure,
                tenureId,
                projectId,
                tenantId: resourceTenantId,
                cdvFreshnessStatus: evaluateCdvFreshnessStatus(tenure.cdvIssueDate),
                permitExpiryDate,
                effectiveLegalExpiryDate,
                createdAt: tenure.createdAt || existingTenure.createdAt || nowIso,
                updatedAt: nowIso,
            });

            await projectRef.collection('mining_tenures').doc(tenureId).set(tenureRecord, { merge: true });

            const ownershipSummary = buildOwnershipSummaryFromTenure(tenureRecord);
            await projectRef.set(
                {
                    effectiveLegalExpiryDate: computeEffectiveLegalExpiryDate(
                        projectData.sernageomin?.expiryDate ?? null,
                        effectiveLegalExpiryDate
                    ),
                    ...(ownershipSummary ? { ownershipSummary } : {}),
                    updatedAt: nowIso,
                },
                { merge: true }
            );

            const alertsResult = await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                db,
                resourceTenantId,
                projectId
            ).catch(() => null);

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_MINING_TENURE_UPDATED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}/mining_tenures/${tenureId}`,
                details: {
                    projectId,
                    tenureId,
                    effectiveLegalExpiryDate,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                tenure: tenureRecord,
                effectiveLegalExpiryDate,
                alertsSummary: alertsResult?.alertsSummary ?? null,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error actualizando pertenencia minera.' });
        }
    }
);

/**
 * POST /api/b2b/projects/:projectId/reconcile
 * Ejecuta el motor único server-side `ProjectConsolidationEngine.consolidateProject` (P1..P7 -> P8)
 * y retorna el detalle consolidado fresco (`project`, `tenures`, `complianceAlerts`, `fieldProvenance`).
 */
b2bProjectsRouter.post(
    '/projects/:projectId/reconcile',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            if (!projectId) {
                return res.status(400).json({ error: 'projectId requerido.' });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const existingData = projectSnap.data() || {};
            const resourceTenantId = String(existingData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const consolidated = await ProjectConsolidationEngine.consolidateProject(
                db,
                resourceTenantId,
                projectId
            );

            const [freshProjectSnap, tenuresSnap, alertsSnap, pillarExtSnap] = await Promise.all([
                projectRef.get(),
                projectRef.collection('mining_tenures').limit(100).get(),
                projectRef.collection('compliance_alerts').limit(100).get(),
                projectRef.collection('pillar_extractions').limit(100).get().catch(() => null),
            ]);

            const freshProject = enrichProjectListRecord({
                projectId,
                ...(freshProjectSnap.data() || existingData),
            });
            const tenures = tenuresSnap.docs.map((d) => ({ tenureId: d.id, ...(d.data() || {}) }));
            const complianceAlerts = alertsSnap.docs.map((d) => ({ alertId: d.id, ...(d.data() || {}) }));
            const pillarExtractions = pillarExtSnap
                ? pillarExtSnap.docs.map((d) => ({ extractionId: d.id, ...(d.data() || {}) }))
                : [];
            const fieldProvenance =
                normalizeFieldProvenanceMap(consolidated.fieldProvenance) ||
                freshProject.fieldProvenance ||
                {};

            return res.status(200).json({
                success: true,
                project: freshProject,
                tenures,
                complianceAlerts,
                pillarExtractions,
                fieldProvenance,
                enamiSummary: consolidated.enamiSummary,
                buyersSummary: consolidated.buyersSummary,
                offtakeSummary: consolidated.offtakeSummary,
                effectiveLegalExpiryDate: consolidated.effectiveLegalExpiryDate,
                locationPrecision: consolidated.locationPrecision,
                hasExactLocation: consolidated.hasExactLocation,
                consolidatedAt: consolidated.consolidatedAtIso,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error reconciliando expediente de faena minera.',
            });
        }
    }
);

/**
 * POST /api/b2b/projects/:projectId/reprocess-cas
 * Re-procesa idempotentemente todos los PDFs ya almacenados en CAS para la faena sin obligar
 * a re-subida manual, persiste evidencia canónica en `pillar_extractions/{docId}`, consolida P8
 * y refresca `SiteGeoIntelligenceService` si se resuelven coordenadas exactas.
 */
b2bProjectsRouter.post(
    '/projects/:projectId/reprocess-cas',
    requireContractualAdmin,
    aiRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            if (!projectId) {
                return res.status(400).json({ error: 'projectId requerido.' });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const [legalDocsSnap, tenuresSnap, offtakeSnap] = await Promise.all([
                projectRef.collection('legal_documents').limit(100).get().catch(() => ({ docs: [] })),
                projectRef.collection('mining_tenures').limit(100).get().catch(() => ({ docs: [] })),
                projectRef
                    .collection('commercial_offtake_digests')
                    .limit(100)
                    .get()
                    .catch(() => ({ docs: [] })),
            ]);

            const existingTenures = (tenuresSnap.docs || []).map(
                (d: any) => ({ tenureId: d.id, ...(d.data() || {}) }) as Partial<MiningTenure>
            );

            interface ReprocessCandidate {
                docId?: string;
                pillar: string;
                documentCategory: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL';
                slotHint?: DocumentSlotHint;
                casSha256: string;
                downloadUrl?: string;
                originalFilename?: string;
                originalBytes?: number;
                optimizedBytes?: number;
                savingsPct?: number;
                accessTier?: 'CONTRACTUAL_PRIVATE' | 'PROJECT_SCOPED' | 'TENANT_OPERATIONAL';
            }

            const candidatesByKey = new Map<string, ReprocessCandidate>();
            const registerCandidate = (cand: ReprocessCandidate) => {
                const cleanSha = String(cand.casSha256 || '').trim().toLowerCase();
                if (!/^[a-f0-9]{64}$/.test(cleanSha)) return;
                const key = `${cand.pillar}::${cleanSha}`;
                const prev = candidatesByKey.get(key);
                if (!prev) {
                    candidatesByKey.set(key, { ...cand, casSha256: cleanSha });
                } else {
                    candidatesByKey.set(key, {
                        ...prev,
                        docId: prev.docId || cand.docId,
                        slotHint: prev.slotHint || cand.slotHint,
                        originalFilename: prev.originalFilename || cand.originalFilename,
                        downloadUrl: prev.downloadUrl || cand.downloadUrl,
                        originalBytes: prev.originalBytes ?? cand.originalBytes,
                        optimizedBytes: prev.optimizedBytes ?? cand.optimizedBytes,
                        savingsPct: prev.savingsPct ?? cand.savingsPct,
                    });
                }
            };

            // 1. Recolectar desde `legal_documents`
            for (const docSnap of legalDocsSnap.docs || []) {
                const d = docSnap.data() || {};
                const cat = String(d.documentCategory || '').trim().toUpperCase();
                if (!cat) continue;
                const subtype = String(d.documentSubtype || '').trim().toUpperCase() || null;
                const explicitSlot =
                    typeof d.slotHint === 'string' && d.slotHint.trim()
                        ? d.slotHint.trim()
                        : cat === 'PATENTE_TGR' && subtype
                        ? subtype
                        : undefined;
                const pillar = resolveCanonicalPillarForExtraction({
                    documentCategory: cat,
                    slotHint: explicitSlot,
                    documentSubtype: subtype,
                });
                registerCandidate({
                    docId: docSnap.id,
                    pillar,
                    documentCategory: cat as MiningDocumentCategory | 'ACLARACION_DOCUMENTAL',
                    slotHint: explicitSlot || pillar,
                    casSha256: d.casSha256,
                    downloadUrl: d.downloadUrl || undefined,
                    originalFilename: d.originalFilename || undefined,
                    originalBytes: typeof d.originalBytes === 'number' ? d.originalBytes : undefined,
                    optimizedBytes: typeof d.optimizedBytes === 'number' ? d.optimizedBytes : undefined,
                    savingsPct: typeof d.savingsPct === 'number' ? d.savingsPct : undefined,
                    accessTier: d.accessTier || 'PROJECT_SCOPED',
                });
            }

            // 2. Recolectar desde `mining_tenures`
            for (const tSnap of tenuresSnap.docs || []) {
                const t = tSnap.data() || {};
                if (t.cdvCasSha256) {
                    registerCandidate({
                        pillar: 'P1_CDV',
                        documentCategory: 'CDV',
                        slotHint: 'P1_CDV',
                        casSha256: t.cdvCasSha256,
                        downloadUrl: t.cdvDownloadUrl || undefined,
                        originalFilename: t.cdvFileName || 'cdv.pdf',
                        originalBytes: t.cdvOriginalBytes,
                        optimizedBytes: t.cdvOptimizedBytes,
                        savingsPct: t.cdvSavingsPct,
                        accessTier: 'PROJECT_SCOPED',
                    });
                }
                if (t.tgrPatentCasSha256) {
                    registerCandidate({
                        pillar: 'P2_TGR_CERT',
                        documentCategory: 'PATENTE_TGR',
                        slotHint: 'CERTIFICADO_PAGO',
                        casSha256: t.tgrPatentCasSha256,
                        downloadUrl: t.tgrPatentDownloadUrl || undefined,
                        originalFilename: t.tgrPatentFileName || 'patente_tgr_certificado.pdf',
                        originalBytes: t.tgrPatentOriginalBytes,
                        optimizedBytes: t.tgrPatentOptimizedBytes,
                        savingsPct: t.tgrPatentSavingsPct,
                        accessTier: 'PROJECT_SCOPED',
                    });
                }
                if (t.tgrReceiptCasSha256) {
                    registerCandidate({
                        pillar: 'P2_TGR_RECEIPT',
                        documentCategory: 'PATENTE_TGR',
                        slotHint: 'COMPROBANTE_TRANSACCION',
                        casSha256: t.tgrReceiptCasSha256,
                        originalFilename: t.tgrReceiptFilename || 'comprobante_tgr.pdf',
                        originalBytes: t.tgrReceiptOriginalBytes,
                        optimizedBytes: t.tgrReceiptOptimizedBytes,
                        savingsPct: t.tgrReceiptSavingsPct,
                        accessTier: 'PROJECT_SCOPED',
                    });
                }
                if (t.thirdPartyContract?.contractCasSha256) {
                    registerCandidate({
                        pillar: 'P3_THIRD_PARTY',
                        documentCategory: 'CONTRATO_TERCERO',
                        slotHint: 'P3_THIRD_PARTY',
                        casSha256: t.thirdPartyContract.contractCasSha256,
                        downloadUrl: t.thirdPartyContract.downloadUrl || undefined,
                        originalFilename: t.thirdPartyContract.fileName || 'contrato_tercero.pdf',
                        originalBytes: t.thirdPartyContract.originalBytes,
                        optimizedBytes: t.thirdPartyContract.optimizedBytes,
                        savingsPct: t.thirdPartyContract.savingsPct,
                        accessTier: 'CONTRACTUAL_PRIVATE',
                    });
                }
            }

            // 3. Recolectar desde `instrumentDigest` / `sernageomin`
            const instCas =
                projectData.instrumentDigest?.casSha256 ||
                projectData.sernageomin?.resolutionCasSha256 ||
                null;
            if (instCas) {
                const instCat: MiningDocumentCategory =
                    projectData.instrumentDigest?.instrumentCategory === 'DECLARACION_MINERA' ||
                    projectData.regulatoryStage === 'DECLARACION_MINERA'
                        ? 'RES_SERNAGEOMIN_DM'
                        : 'RES_SERNAGEOMIN_PM';
                registerCandidate({
                    pillar: 'P4_INSTRUMENT',
                    documentCategory: instCat,
                    slotHint: 'P4_INSTRUMENT',
                    casSha256: instCas,
                    downloadUrl: projectData.instrumentDigest?.downloadUrl || undefined,
                    originalFilename: projectData.instrumentDigest?.fileName || 'instrumento_sernageomin.pdf',
                    originalBytes: projectData.instrumentDigest?.originalBytes,
                    optimizedBytes: projectData.instrumentDigest?.optimizedBytes,
                    savingsPct: projectData.instrumentDigest?.savingsPct,
                    accessTier: 'PROJECT_SCOPED',
                });
            }

            // 4. Recolectar desde `enamiPadron.documents` y `padronCasSha256`
            if (Array.isArray(projectData.enamiPadron?.documents)) {
                for (const eDoc of projectData.enamiPadron.documents) {
                    if (!eDoc?.casSha256) continue;
                    registerCandidate({
                        pillar: 'P6_ENAMI',
                        documentCategory: (eDoc.category || 'ENAMI_PADRON') as MiningDocumentCategory,
                        slotHint: 'P6_ENAMI',
                        casSha256: eDoc.casSha256,
                        originalFilename: eDoc.fileName || 'enami.pdf',
                        originalBytes: eDoc.originalBytes,
                        optimizedBytes: eDoc.optimizedBytes,
                        savingsPct: eDoc.savingsPct,
                        accessTier: 'CONTRACTUAL_PRIVATE',
                    });
                }
            }
            if (projectData.enamiPadron?.padronCasSha256) {
                registerCandidate({
                    pillar: 'P6_ENAMI',
                    documentCategory: 'ENAMI_PADRON',
                    slotHint: 'P6_ENAMI',
                    casSha256: projectData.enamiPadron.padronCasSha256,
                    accessTier: 'CONTRACTUAL_PRIVATE',
                });
            }

            // 5. Recolectar desde `commercial_offtake_digests`
            for (const digSnap of offtakeSnap.docs || []) {
                const dg = digSnap.data() || {};
                if (!dg.casSha256) continue;
                const cat = (dg.documentCategory || 'PRIVATE_BUYER_CONTRACT') as MiningDocumentCategory;
                const pillar = ENAMI_DOC_CATEGORIES.has(cat) ? 'P6_ENAMI' : 'P7_OFFTAKE';
                registerCandidate({
                    docId: digSnap.id,
                    pillar,
                    documentCategory: cat,
                    slotHint: pillar,
                    casSha256: dg.casSha256,
                    originalFilename: dg.originalFilename || undefined,
                    originalBytes: dg.originalBytes,
                    optimizedBytes: dg.optimizedBytes,
                    savingsPct: dg.savingsPct,
                    accessTier: 'CONTRACTUAL_PRIVATE',
                });
            }

            let resourceAccountTaxId = ctx.accountData.taxId || ctx.accountData.rut || null;
            if (resourceTenantId !== ctx.tenantId) {
                const resAccSnap = await db
                    .collection('accounts')
                    .doc(resourceTenantId)
                    .get()
                    .catch(() => null);
                const resAccData = resAccSnap?.exists ? resAccSnap.data() || {} : {};
                resourceAccountTaxId = resAccData.taxId || resAccData.rut || null;
            }

            const outcomes: ReprocessCasDocumentOutcome[] = [];
            let processedCount = 0;
            let skippedCount = 0;
            let errorCount = 0;

            for (const item of candidatesByKey.values()) {
                const extractionDocId =
                    item.docId || `pext_${item.pillar.toLowerCase()}_${item.casSha256.slice(0, 16)}`;
                try {
                    const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(
                        item.casSha256,
                        {
                            scope: 'TENANT_PRIVATE',
                            tenantId: resourceTenantId,
                        }
                    );
                    const blob = await CasStorageService.readCasBlob(
                        registryEntry?.storagePath || item.casSha256,
                        {
                            scope: 'TENANT_PRIVATE',
                            tenantId: resourceTenantId,
                        }
                    );
                    if (!blob || !blob.buffer.length) {
                        skippedCount += 1;
                        outcomes.push({
                            docId: extractionDocId,
                            pillar: item.pillar,
                            documentCategory: item.documentCategory,
                            casSha256: item.casSha256,
                            status: 'SKIPPED',
                            errorMessage: 'Archivo no disponible en almacenamiento privado.',
                        });
                        continue;
                    }

                    const extraction = await MiningLegalDocumentExtractorService.extractFromPdfBuffer(
                        blob.buffer,
                        {
                            db,
                            tenantId: resourceTenantId,
                            projectId,
                            actorUid: ctx.uid,
                            accountTaxId: resourceAccountTaxId,
                            project: { projectId, ...(projectData as Partial<MiningProjectProfile>) },
                            existingTenures,
                            casSha256: item.casSha256,
                            downloadUrl: item.downloadUrl || registryEntry?.downloadUrl,
                            originalFilename: item.originalFilename || registryEntry?.originalFilename,
                            originalBytes: item.originalBytes ?? registryEntry?.originalBytes ?? blob.buffer.length,
                            optimizedBytes: item.optimizedBytes ?? registryEntry?.optimizedBytes ?? blob.buffer.length,
                            savingsPct: item.savingsPct ?? registryEntry?.savingsPct ?? 0,
                            accessTier: item.accessTier || registryEntry?.accessTier || 'CONTRACTUAL_PRIVATE',
                            hintCategory: item.documentCategory,
                            slotHint: item.slotHint,
                            harvestVisuals: item.pillar === 'P4_INSTRUMENT',
                        }
                    );

                    const extractedAtIso = new Date().toISOString();
                    const pillarDoc = buildPillarExtractionFirestoreDoc({
                        extractionId: extractionDocId,
                        tenantId: resourceTenantId,
                        projectId,
                        pillar: item.pillar,
                        documentCategory: extraction.documentCategory || item.documentCategory,
                        slotHint: item.slotHint ?? null,
                        documentSubtype:
                            item.pillar === 'P2_TGR_RECEIPT'
                                ? 'COMPROBANTE_TRANSACCION'
                                : item.pillar === 'P2_TGR_CERT'
                                ? 'CERTIFICADO_PAGO'
                                : extraction.structuredProposal?.tgrPatent?.documentSubtype ?? null,
                        casSha256: item.casSha256,
                        rawInputSha256: registryEntry?.rawInputSha256 ?? null,
                        originalFilename: item.originalFilename || registryEntry?.originalFilename || null,
                        extractorVersion: 'v4.0',
                        extractedAtIso,
                        structuredProposal: (extraction.structuredProposal || {}) as Record<string, any>,
                        instrumentDigest: extraction.instrumentDigest ?? null,
                        locationHints: (extraction.locationHints || null) as Record<string, any> | null,
                        deadlines: extraction.extractedDeadlines || [],
                        criticalFacts:
                            extraction.criticalFacts ||
                            extraction.additionalFacts ||
                            extraction.digest?.criticalFacts ||
                            [],
                        privateEconomicFacts: extraction.privateEconomicFacts || [],
                        extractedMedia:
                            extraction.extractedMedia || extraction.instrumentDigest?.extractedMedia || [],
                        executiveSummary: extraction.executiveSummary ?? null,
                    });

                    await projectRef
                        .collection('pillar_extractions')
                        .doc(extractionDocId)
                        .set(pillarDoc, { merge: false });

                    if (
                        Array.isArray(extraction.privateEconomicFacts) &&
                        extraction.privateEconomicFacts.length > 0 &&
                        (item.pillar === 'P3_THIRD_PARTY' ||
                            item.pillar === 'P6_ENAMI' ||
                            item.pillar === 'P7_OFFTAKE')
                    ) {
                        const privId = `lpriv_${item.pillar.toLowerCase()}_${item.casSha256.slice(0, 12)}`;
                        await projectRef
                            .collection('legal_private')
                            .doc(privId)
                            .set(
                                {
                                    recordId: privId,
                                    documentCategory: extraction.documentCategory || item.documentCategory,
                                    casSha256: item.casSha256,
                                    privateEconomicFacts: extraction.privateEconomicFacts,
                                    executiveSummary: extraction.executiveSummary ?? null,
                                    updatedAt: extractedAtIso,
                                },
                                { merge: true }
                            )
                            .catch(() => {});
                    }

                    processedCount += 1;
                    outcomes.push({
                        docId: extractionDocId,
                        pillar: item.pillar,
                        documentCategory: extraction.documentCategory || item.documentCategory,
                        casSha256: item.casSha256,
                        status: 'REPROCESSED',
                    });
                } catch (docErr: any) {
                    errorCount += 1;
                    outcomes.push({
                        docId: extractionDocId,
                        pillar: item.pillar,
                        documentCategory: item.documentCategory,
                        casSha256: item.casSha256,
                        status: 'ERROR',
                        errorMessage: String(docErr?.message || 'Error re-procesando documento CAS.').slice(0, 380),
                    });
                }
            }

            // Consolidación atómica P1..P7 -> P8 + alertas
            const consolidated = await ProjectConsolidationEngine.consolidateProject(
                db,
                resourceTenantId,
                projectId
            );

            // Si tras consolidar existe `geoFix` exacto (`precision !== 'COMMUNE_CENTROID'`), refrescar inteligencia territorial
            const postConsSnap = await projectRef.get();
            const postConsData = postConsSnap.data() || {};
            if (
                consolidated.hasExactLocation &&
                consolidated.locationPrecision !== 'COMMUNE_CENTROID' &&
                postConsData.geoFix &&
                typeof postConsData.geoFix.lat === 'number' &&
                typeof postConsData.geoFix.lng === 'number'
            ) {
                try {
                    const prevHipobaria = Boolean(postConsData.hipobariaDs594Active);
                    const refreshedIntel = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                        projectId,
                        tenantId: resourceTenantId,
                        lat: postConsData.geoFix.lat,
                        lng: postConsData.geoFix.lng,
                        altitudeM:
                            typeof postConsData.geoFix.altitudeM === 'number'
                                ? postConsData.geoFix.altitudeM
                                : typeof postConsData.elevationM === 'number'
                                ? postConsData.elevationM
                                : null,
                        utmCoordinate: postConsData.geoFix.utm?.formatted || null,
                        geoFixSource: consolidated.locationPrecision,
                        commune: postConsData.commune || null,
                        region: postConsData.region || null,
                        kmzCentroid: postConsData.kmzAsset?.centroid ?? null,
                        kmzAsset: postConsData.kmzAsset ?? null,
                        forceRefresh: true,
                    });
                    if (refreshedIntel && refreshedIntel.hipobariaDs594Active !== prevHipobaria) {
                        await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                            db,
                            resourceTenantId,
                            projectId
                        ).catch(() => null);
                    }
                } catch (geoErr) {
                    console.warn('[B2B-PROJECTS] reprocess-cas geo refresh non-blocking warning:', geoErr);
                }
            }

            const [finalProjectSnap, finalTenuresSnap, finalAlertsSnap, finalPillarExtSnap] =
                await Promise.all([
                    projectRef.get(),
                    projectRef.collection('mining_tenures').limit(100).get(),
                    projectRef.collection('compliance_alerts').limit(100).get(),
                    projectRef.collection('pillar_extractions').limit(100).get().catch(() => null),
                ]);

            const finalProject = enrichProjectListRecord({
                projectId,
                ...(finalProjectSnap.data() || postConsData),
            });
            const finalTenures = finalTenuresSnap.docs.map((d) => ({
                tenureId: d.id,
                ...(d.data() || {}),
            }));
            const finalAlerts = finalAlertsSnap.docs.map((d) => ({
                alertId: d.id,
                ...(d.data() || {}),
            }));
            const finalPillarExtractions = finalPillarExtSnap
                ? finalPillarExtSnap.docs.map((d) => ({ extractionId: d.id, ...(d.data() || {}) }))
                : [];

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_PROJECT_CAS_REPROCESSED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    processedCount,
                    skippedCount,
                    errorCount,
                    totalCandidates: candidatesByKey.size,
                    locationPrecision: consolidated.locationPrecision,
                    hasExactLocation: consolidated.hasExactLocation,
                    effectiveLegalExpiryDate: consolidated.effectiveLegalExpiryDate,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            const schemaPayload = {
                ok: true,
                projectId,
                tenantId: resourceTenantId,
                processedCount,
                skippedCount,
                errorCount,
                outcomes,
                consolidatedAt: consolidated.consolidatedAtIso,
                project: finalProject,
                alertsSummary:
                    finalProject.alertsSummary ?? consolidated.reconciliation?.alertsSummary ?? null,
                effectiveLegalExpiryDate:
                    consolidated.effectiveLegalExpiryDate ?? finalProject.effectiveLegalExpiryDate ?? null,
            };
            const validatedResponse = ReprocessCasResponseSchema.safeParse(schemaPayload);

            return res.status(200).json({
                ...(validatedResponse.success ? validatedResponse.data : schemaPayload),
                success: true,
                project: finalProject,
                tenures: finalTenures,
                complianceAlerts: finalAlerts,
                pillarExtractions: finalPillarExtractions,
                fieldProvenance:
                    normalizeFieldProvenanceMap(consolidated.fieldProvenance) ||
                    finalProject.fieldProvenance ||
                    {},
                enamiSummary: consolidated.enamiSummary,
                buyersSummary: consolidated.buyersSummary,
                offtakeSummary: consolidated.offtakeSummary,
            });
        } catch (err: any) {
            return sendSafePdfExtractionError(res, 'projects/reprocess-cas', err);
        }
    }
);

/**
 * DELETE /api/b2b/projects/:projectId/documents/:documentId
 * Desvincula un documento de `legal_documents` y `pillar_extractions`, limpia referencias
 * coincidentes por `casSha256` en `mining_tenures` / `instrumentDigest` / `enamiPadron`,
 * y re-ejecuta `ProjectConsolidationEngine.consolidateProject`.
 */
b2bProjectsRouter.delete(
    '/projects/:projectId/documents/:documentId',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const documentId = String(req.params.documentId || '').trim();
            if (!projectId || !documentId) {
                return res.status(400).json({ error: 'projectId y documentId son requeridos.' });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const legalDocRef = projectRef.collection('legal_documents').doc(documentId);
            const pillarExtRef = projectRef.collection('pillar_extractions').doc(documentId);
            const [legalDocSnap, pillarExtSnap] = await Promise.all([
                legalDocRef.get(),
                pillarExtRef.get().catch(() => null),
            ]);

            if (!legalDocSnap.exists && !pillarExtSnap?.exists) {
                return res.status(404).json({
                    error: 'Documento no encontrado en la faena.',
                    code: 'DOCUMENT_NOT_FOUND',
                });
            }

            const legalDocData = legalDocSnap.exists ? legalDocSnap.data() || {} : null;
            const pillarExtData = pillarExtSnap?.exists ? pillarExtSnap.data() || {} : null;
            const targetCasSha256 = String(
                legalDocData?.casSha256 || pillarExtData?.casSha256 || ''
            )
                .trim()
                .toLowerCase();
            const targetCategory = String(
                legalDocData?.documentCategory || pillarExtData?.documentCategory || ''
            )
                .trim()
                .toUpperCase();
            const targetPillar =
                String(pillarExtData?.pillar || '').trim().toUpperCase() ||
                resolveCanonicalPillarForExtraction({
                    documentCategory: targetCategory,
                    slotHint: legalDocData?.slotHint || pillarExtData?.slotHint || null,
                    documentSubtype: legalDocData?.documentSubtype || pillarExtData?.documentSubtype || null,
                });

            const [allPillarExtSnap, tenuresSnap, digestsSnap] = await Promise.all([
                projectRef.collection('pillar_extractions').limit(100).get().catch(() => ({ docs: [] })),
                projectRef.collection('mining_tenures').limit(100).get().catch(() => ({ docs: [] })),
                projectRef
                    .collection('commercial_offtake_digests')
                    .limit(100)
                    .get()
                    .catch(() => ({ docs: [] })),
            ]);

            const nowIso = new Date().toISOString();
            const batch = db.batch();
            if (legalDocSnap.exists) {
                batch.delete(legalDocRef);
            }
            if (pillarExtSnap?.exists) {
                batch.delete(pillarExtRef);
            }

            // Eliminar también registros `pillar_extractions` asociados al mismo `(pillar, casSha256)` para evitar resurrección en P8
            if (targetCasSha256) {
                for (const pDoc of allPillarExtSnap.docs || []) {
                    if (pDoc.id === documentId) continue;
                    const pd = pDoc.data() || {};
                    const pdSha = String(pd.casSha256 || '').trim().toLowerCase();
                    const pdPillar = String(pd.pillar || '').trim().toUpperCase();
                    if (pdSha === targetCasSha256 && (!targetPillar || pdPillar === targetPillar)) {
                        batch.delete(projectRef.collection('pillar_extractions').doc(pDoc.id));
                    }
                }
            }

            // Limpiar referencias en `mining_tenures` si coincide `casSha256`
            if (targetCasSha256) {
                for (const tDoc of tenuresSnap.docs || []) {
                    const td = tDoc.data() || {};
                    const tPatch: Record<string, any> = {};
                    if (String(td.cdvCasSha256 || '').trim().toLowerCase() === targetCasSha256) {
                        tPatch.cdvCasSha256 = null;
                        tPatch.cdvDownloadUrl = null;
                        tPatch.cdvFileName = null;
                        tPatch.cdvIssueDate = null;
                        tPatch.cdvFreshnessStatus = null;
                        tPatch.cdvAdditionalFacts = [];
                    }
                    if (String(td.tgrPatentCasSha256 || '').trim().toLowerCase() === targetCasSha256) {
                        tPatch.tgrPatentCasSha256 = null;
                        tPatch.tgrPatentDownloadUrl = null;
                        tPatch.tgrPatentFileName = null;
                        tPatch.tgrCertificateNumber = null;
                        tPatch.tgrPatentPaidYears = [];
                        tPatch.tgrPatentStatus = 'MISSING';
                    }
                    if (String(td.tgrReceiptCasSha256 || '').trim().toLowerCase() === targetCasSha256) {
                        tPatch.tgrReceiptCasSha256 = null;
                        tPatch.tgrReceiptFilename = null;
                        tPatch.tgrReceiptFolio = null;
                        tPatch.tgrReceiptPaidYear = null;
                        tPatch.tgrReceiptDueDate = null;
                        tPatch.tgrReceiptPaymentDate = null;
                        tPatch.tgrReceiptTotalPaidClp = null;
                        tPatch.tgrReceiptBankInstitution = null;
                        tPatch.tgrReceiptTransactionId = null;
                        tPatch.tgrReceiptPayerTaxId = null;
                    }
                    if (
                        String(td.thirdPartyContract?.contractCasSha256 || '')
                            .trim()
                            .toLowerCase() === targetCasSha256
                    ) {
                        tPatch.thirdPartyContract = null;
                        tPatch.exploitationTitleType = 'OWNED';
                    }
                    if (Object.keys(tPatch).length > 0) {
                        tPatch.updatedAt = nowIso;
                        batch.set(projectRef.collection('mining_tenures').doc(tDoc.id), tPatch, {
                            merge: true,
                        });
                    }
                }

                // Limpiar referencias en `project_profiles` (`instrumentDigest`, `sernageomin`, `enamiPadron`)
                const pCleanPatch: Record<string, any> = {};
                if (
                    String(projectData.instrumentDigest?.casSha256 || '')
                        .trim()
                        .toLowerCase() === targetCasSha256 ||
                    String(projectData.sernageomin?.resolutionCasSha256 || '')
                        .trim()
                        .toLowerCase() === targetCasSha256
                ) {
                    pCleanPatch.instrumentDigest = null;
                    if (projectData.sernageomin && typeof projectData.sernageomin === 'object') {
                        pCleanPatch.sernageomin = {
                            ...projectData.sernageomin,
                            resolutionCasSha256: null,
                        };
                    }
                }
                if (Array.isArray(projectData.enamiPadron?.documents)) {
                    const remainingDocs = projectData.enamiPadron.documents.filter(
                        (ed: any) => String(ed?.casSha256 || '').trim().toLowerCase() !== targetCasSha256
                    );
                    if (remainingDocs.length !== projectData.enamiPadron.documents.length) {
                        pCleanPatch.enamiPadron = {
                            ...projectData.enamiPadron,
                            documents: remainingDocs,
                            ...(String(projectData.enamiPadron.padronCasSha256 || '')
                                .trim()
                                .toLowerCase() === targetCasSha256
                                ? { padronCasSha256: remainingDocs[0]?.casSha256 || null }
                                : {}),
                        };
                    }
                }
                if (Object.keys(pCleanPatch).length > 0) {
                    pCleanPatch.updatedAt = nowIso;
                    batch.set(projectRef, pCleanPatch, { merge: true });
                }

                // Desvincular digests comerciales con el mismo `casSha256`
                for (const dDoc of digestsSnap.docs || []) {
                    const dd = dDoc.data() || {};
                    if (String(dd.casSha256 || '').trim().toLowerCase() === targetCasSha256) {
                        batch.delete(projectRef.collection('commercial_offtake_digests').doc(dDoc.id));
                    }
                }
            }

            await batch.commit();

            await ProjectConsolidationEngine.consolidateProject(
                db,
                resourceTenantId,
                projectId
            ).catch(() => null);

            const [freshProjectSnap, freshTenuresSnap, freshLegalDocsSnap, freshAlertsSnap, freshPillarSnap] =
                await Promise.all([
                    projectRef.get(),
                    projectRef.collection('mining_tenures').limit(100).get(),
                    projectRef.collection('legal_documents').limit(100).get(),
                    projectRef.collection('compliance_alerts').limit(100).get(),
                    projectRef.collection('pillar_extractions').limit(100).get().catch(() => null),
                ]);

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_PROJECT_DOCUMENT_DELETED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}/legal_documents/${documentId}`,
                details: {
                    projectId,
                    documentId,
                    documentCategory: targetCategory || null,
                    pillar: targetPillar || null,
                    casSha256: targetCasSha256 || null,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                deletedDocumentId: documentId,
                project: enrichProjectListRecord({
                    projectId,
                    ...(freshProjectSnap.data() || projectData),
                }),
                tenures: freshTenuresSnap.docs.map((d) => ({ tenureId: d.id, ...(d.data() || {}) })),
                legalDocuments: freshLegalDocsSnap.docs.map((d) => ({
                    documentId: d.id,
                    ...(d.data() || {}),
                })),
                complianceAlerts: freshAlertsSnap.docs.map((d) => ({
                    alertId: d.id,
                    ...(d.data() || {}),
                })),
                pillarExtractions: freshPillarSnap
                    ? freshPillarSnap.docs.map((d) => ({ extractionId: d.id, ...(d.data() || {}) }))
                    : [],
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error desvinculando documento de la faena.',
            });
        }
    }
);

/**
 * POST /api/b2b/projects/:projectId/documents/extract
 * Invoca `MiningLegalDocumentExtractorService` sobre un PDF CAS `sha256` ya digerido.
 */
b2bProjectsRouter.post(
    '/projects/:projectId/documents/extract',
    requireContractualAdmin,
    aiRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const parsed = ExtractProjectDocumentPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Parámetros de extracción documental inválidos.',
                    details: parsed.error.format(),
                });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const {
                casSha256,
                originalFilename,
                originalBytes,
                optimizedBytes,
                savingsPct,
                hintCategory,
                slotHint,
                accessTier,
            } = parsed.data;

            const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(casSha256, {
                scope: 'TENANT_PRIVATE',
                tenantId: resourceTenantId,
            });
            if (!registryEntry) {
                return res.status(404).json({
                    error: 'Documento PDF no encontrado en el repositorio privado de la cuenta.',
                    code: 'CAS_DOCUMENT_NOT_FOUND',
                });
            }

            const blob = await CasStorageService.readCasBlob(registryEntry.storagePath, {
                scope: 'TENANT_PRIVATE',
                tenantId: resourceTenantId,
            });
            if (!blob || !blob.buffer.length) {
                return res.status(404).json({ error: 'Archivo PDF no disponible para procesamiento.' });
            }

            let resourceAccountTaxId = ctx.accountData.taxId || ctx.accountData.rut || null;
            if (resourceTenantId !== ctx.tenantId) {
                const resAccSnap = await db.collection('accounts').doc(resourceTenantId).get().catch(() => null);
                const resAccData = resAccSnap?.exists ? resAccSnap.data() || {} : {};
                resourceAccountTaxId = resAccData.taxId || resAccData.rut || null;
            }

            const tenuresSnap = await projectRef.collection('mining_tenures').limit(100).get();
            const existingTenures = tenuresSnap.docs.map((d) => d.data() as Partial<MiningTenure>);

            const extraction = await MiningLegalDocumentExtractorService.extractFromPdfBuffer(
                blob.buffer,
                {
                    db,
                    tenantId: resourceTenantId,
                    projectId,
                    actorUid: ctx.uid,
                    accountTaxId: resourceAccountTaxId,
                    project: { projectId, ...(projectData as Partial<MiningProjectProfile>) },
                    existingTenures,
                    casSha256,
                    downloadUrl: registryEntry.downloadUrl,
                    originalFilename: originalFilename || registryEntry.originalFilename,
                    originalBytes: originalBytes ?? registryEntry.originalBytes,
                    optimizedBytes: optimizedBytes ?? registryEntry.optimizedBytes,
                    savingsPct: savingsPct ?? registryEntry.savingsPct ?? 0,
                    accessTier: accessTier || registryEntry.accessTier || 'CONTRACTUAL_PRIVATE',
                    hintCategory,
                    slotHint: slotHint ?? undefined,
                    harvestVisuals: true,
                }
            );

            // Persistir evidencia canónica inmutable en `project_profiles/{projectId}/pillar_extractions/{extractionId}`
            const resolvedPillar = resolveCanonicalPillarForExtraction({
                documentCategory: extraction.documentCategory || hintCategory,
                slotHint: slotHint ?? null,
                documentSubtype: extraction.structuredProposal?.tgrPatent?.documentSubtype ?? null,
                hasRolOrCert: Boolean(
                    extraction.structuredProposal?.tgrPatent?.rolNacionalMinero ||
                        extraction.structuredProposal?.tgrPatent?.certificateNumber
                ),
            });
            const extractionId = `pext_${resolvedPillar.toLowerCase()}_${casSha256.toLowerCase().slice(0, 16)}`;
            const extractedAtIso = new Date().toISOString();
            const pillarExtractionDoc = buildPillarExtractionFirestoreDoc({
                extractionId,
                tenantId: resourceTenantId,
                projectId,
                pillar: resolvedPillar,
                documentCategory: extraction.documentCategory || hintCategory || 'OTRO',
                slotHint: slotHint ?? null,
                documentSubtype:
                    resolvedPillar === 'P2_TGR_RECEIPT'
                        ? 'COMPROBANTE_TRANSACCION'
                        : resolvedPillar === 'P2_TGR_CERT'
                        ? 'CERTIFICADO_PAGO'
                        : extraction.structuredProposal?.tgrPatent?.documentSubtype ?? null,
                casSha256,
                rawInputSha256: registryEntry.rawInputSha256 ?? null,
                originalFilename: originalFilename || registryEntry.originalFilename || null,
                extractorVersion: 'v4.0',
                extractedAtIso,
                structuredProposal: (extraction.structuredProposal || {}) as Record<string, any>,
                instrumentDigest: extraction.instrumentDigest ?? null,
                locationHints: (extraction.locationHints || null) as Record<string, any> | null,
                deadlines: extraction.extractedDeadlines || [],
                criticalFacts:
                    extraction.criticalFacts ||
                    extraction.additionalFacts ||
                    extraction.digest?.criticalFacts ||
                    [],
                privateEconomicFacts: extraction.privateEconomicFacts || [],
                extractedMedia:
                    extraction.extractedMedia || extraction.instrumentDigest?.extractedMedia || [],
                executiveSummary: extraction.executiveSummary ?? null,
            });
            await projectRef
                .collection('pillar_extractions')
                .doc(extractionId)
                .set(pillarExtractionDoc, { merge: false })
                .catch((pErr) => {
                    console.warn('[B2B-PROJECTS] pillar_extractions write warning:', pErr);
                });

            return res.status(200).json({
                success: true,
                extractionId,
                pillar: resolvedPillar,
                extraction,
            });
        } catch (err: any) {
            return sendSafePdfExtractionError(res, 'projects/documents/extract', err);
        }
    }
);

/**
 * POST /api/b2b/projects/:projectId/documents/commit-hitl
 * Confirma hechos aprobados 1 a 1 + Step-Up OTP + `"ACTUALIZAR"` en `legal_documents` /
 * `commercial_offtake_digests` / `legal_private` + registra `extractedDeadlines` en `compliance_alerts`.
 */
b2bProjectsRouter.post(
    '/projects/:projectId/documents/commit-hitl',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
            const projectId = String(req.params.projectId || '').trim();
            const parsed = CommitHitlDocumentPayloadSchema.safeParse(rawBody);
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de confirmación documental inválido.',
                    details: parsed.error.format(),
                });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const payload = parsed.data;
            const patchObj =
                payload.approvedStructuredPatch &&
                typeof payload.approvedStructuredPatch === 'object' &&
                !Array.isArray(payload.approvedStructuredPatch)
                    ? (payload.approvedStructuredPatch as Record<string, any>)
                    : {};

            // Pre-validar `approvedStructuredPatch`, regla Art. 169, digest y bloqueo `EXPLORATION_CANNOT_EXPLOIT`
            // ANTES de consumir Step-Up OTP para no quemar el código ante errores de validación.
            let validatedSernageominPatch: Record<string, any> | null = null;
            let validatedEnamiPatch: Record<string, any> | null = null;
            let validatedNextRegulatoryStage: string | null = null;
            let validatedInstrumentDigest: InstrumentDigest | null = null;

            if (payload.approvedStructuredPatch && typeof payload.approvedStructuredPatch === 'object') {
                if (patchObj.regulatoryStage !== undefined) {
                    const stageParsed = RegulatoryStageSchema.safeParse(patchObj.regulatoryStage);
                    if (!stageParsed.success) {
                        return res.status(400).json({
                            error: 'approvedStructuredPatch.regulatoryStage inválido.',
                            details: stageParsed.error.format(),
                        });
                    }
                    validatedNextRegulatoryStage = stageParsed.data;
                }
                if (patchObj.sernageomin !== undefined) {
                    if (!patchObj.sernageomin || typeof patchObj.sernageomin !== 'object' || Array.isArray(patchObj.sernageomin)) {
                        return res.status(400).json({ error: 'approvedStructuredPatch.sernageomin debe ser un objeto válido.' });
                    }
                    const rawSernObj = patchObj.sernageomin as Record<string, unknown>;
                    if (rawSernObj.regulatoryStage !== undefined) {
                        const stageParsed = RegulatoryStageSchema.safeParse(rawSernObj.regulatoryStage);
                        if (!stageParsed.success) {
                            return res.status(400).json({
                                error: 'approvedStructuredPatch.sernageomin.regulatoryStage inválido.',
                                details: stageParsed.error.format(),
                            });
                        }
                        validatedNextRegulatoryStage = stageParsed.data;
                    }
                    const sernParsed = SernageominMetadataSchema.partial().safeParse(rawSernObj);
                    if (!sernParsed.success) {
                        return res.status(400).json({
                            error: 'approvedStructuredPatch.sernageomin inválido.',
                            details: sernParsed.error.format(),
                        });
                    }
                    validatedSernageominPatch = sernParsed.data;
                }
                if (patchObj.enamiPadron !== undefined) {
                    if (!patchObj.enamiPadron || typeof patchObj.enamiPadron !== 'object' || Array.isArray(patchObj.enamiPadron)) {
                        return res.status(400).json({ error: 'approvedStructuredPatch.enamiPadron debe ser un objeto válido.' });
                    }
                    const enamiParsed = EnamiPadronStatusSchema.partial().safeParse(patchObj.enamiPadron);
                    if (!enamiParsed.success) {
                        return res.status(400).json({
                            error: 'approvedStructuredPatch.enamiPadron inválido.',
                            details: enamiParsed.error.format(),
                        });
                    }
                    validatedEnamiPatch = enamiParsed.data;
                }
                if (patchObj.instrumentDigest !== undefined && patchObj.instrumentDigest !== null) {
                    const digParsed = InstrumentDigestSchema.safeParse(patchObj.instrumentDigest);
                    if (!digParsed.success) {
                        return res.status(400).json({
                            error: 'approvedStructuredPatch.instrumentDigest inválido.',
                            details: digParsed.error.format(),
                        });
                    }
                    validatedInstrumentDigest = digParsed.data;
                }

                if (
                    validatedNextRegulatoryStage &&
                    validatedNextRegulatoryStage !== 'DESIGN_NO_EXPLOITATION'
                ) {
                    const tenuresSnap = await projectRef.collection('mining_tenures').limit(50).get();
                    const allExploration =
                        !tenuresSnap.empty &&
                        tenuresSnap.docs.every(
                            (d) => String(d.data()?.concessionType || '') === 'EXPLORATION'
                        );
                    if (allExploration) {
                        return res.status(400).json({
                            error: 'No es posible activar fase de explotación cuando todas las pertenencias son de EXPLORACIÓN (pedimento/manifestación).',
                            code: 'EXPLORATION_CANNOT_EXPLOIT',
                        });
                    }
                }
            }

            // Pre-validar regla Art. 169 y estructura de título de terceros ANTES de consumir Step-Up OTP
            let preloadedMatchedTenure: { id: string; data: Record<string, any> } | null = null;
            if (
                payload.documentCategory === 'PATENTE_TGR' ||
                payload.documentCategory === 'CDV' ||
                payload.documentCategory === 'CONTRATO_TERCERO'
            ) {
                const tenuresSnap = await projectRef.collection('mining_tenures').limit(50).get();
                const requestedTenureId =
                    typeof patchObj.tenureId === 'string' ? patchObj.tenureId.trim() : '';
                const matchedDoc = requestedTenureId
                    ? tenuresSnap.docs.find((d) => d.id === requestedTenureId)
                    : tenuresSnap.docs[0];
                if (matchedDoc) {
                    preloadedMatchedTenure = {
                        id: matchedDoc.id,
                        data: matchedDoc.data() || {},
                    };
                }
            }

            if (payload.documentCategory === 'CONTRATO_TERCERO' || patchObj.thirdPartyContract) {
                const tpPrePatch = (
                    patchObj.thirdPartyContract && typeof patchObj.thirdPartyContract === 'object'
                        ? patchObj.thirdPartyContract
                        : patchObj.tenure && typeof patchObj.tenure === 'object'
                        ? patchObj.tenure
                        : patchObj
                ) as Record<string, any>;
                const existingTp = preloadedMatchedTenure?.data?.thirdPartyContract || {};
                const preRawType =
                    tpPrePatch.contractType ||
                    tpPrePatch.exploitationTitleType ||
                    existingTp.contractType ||
                    (preloadedMatchedTenure?.data?.exploitationTitleType &&
                    preloadedMatchedTenure.data.exploitationTitleType !== 'OWNED'
                        ? preloadedMatchedTenure.data.exploitationTitleType
                        : undefined);
                if (tpPrePatch.contractType !== undefined || tpPrePatch.exploitationTitleType !== undefined) {
                    const tpTypeCheck = ThirdPartyContractTypeSchema.safeParse(preRawType);
                    if (!tpTypeCheck.success) {
                        return res.status(400).json({
                            error: 'Tipo de título de explotación por terceros inválido.',
                            details: tpTypeCheck.error.format(),
                        });
                    }
                }
                const preResolvedType = ThirdPartyContractTypeSchema.safeParse(preRawType).success
                    ? ThirdPartyContractTypeSchema.parse(preRawType)
                    : 'OTHER_NOTARIZED_TITLE';
                const preHipotecasInscribed = Boolean(
                    tpPrePatch.hipotecasInscribed ?? existingTp.hipotecasInscribed ?? false
                );
                if (preResolvedType === 'PURCHASE_OPTION_ART169' && !preHipotecasInscribed) {
                    return res.status(400).json({
                        error: 'Opción de Compra Art. 169 del Código de Minería requiere inscripción en Registro de Hipotecas y Gravámenes.',
                        code: 'ART169_HIPOTECAS_REQUIRED',
                    });
                }
            }

            const isEnamiCategory = ENAMI_DOC_CATEGORIES.has(payload.documentCategory);
            const isOfftakeCategory = OFFTAKE_DOC_CATEGORIES.has(payload.documentCategory);

            const rawApprovedFacts = (
                payload.approvedFacts ||
                payload.digest?.criticalFacts ||
                []
            ).filter((f) => f.hitlApproved !== false);

            const rawApprovedDeadlines = (
                payload.approvedDeadlines ||
                payload.digest?.extractedDeadlines ||
                []
            ).filter((d) => d.hitlApproved !== false);

            const rawExtraPrivateFacts: unknown[] = [
                ...(Array.isArray(rawBody.privateEconomicFacts) ? rawBody.privateEconomicFacts : []),
                ...(Array.isArray(rawBody.digest?.privateEconomicFacts)
                    ? rawBody.digest.privateEconomicFacts
                    : []),
                ...(Array.isArray(patchObj.privateEconomicFacts) ? patchObj.privateEconomicFacts : []),
                ...(Array.isArray(patchObj.thirdPartyContract?.privateEconomicFacts)
                    ? patchObj.thirdPartyContract.privateEconomicFacts
                    : []),
            ];

            const { operationalCriticalFacts, privateEconomicFacts } = segregateOfftakeFacts(
                rawApprovedFacts.map((f) => ({
                    ...f,
                    value: f.editedValue?.trim() ? f.editedValue.trim() : f.value,
                    hitlApproved: true,
                })),
                rawExtraPrivateFacts
            );

            // Pre-validar estructura del digest antes de consumir Step-Up OTP
            let preValidatedDigestInput: Record<string, any> | null = null;
            if (payload.digest || isEnamiCategory || isOfftakeCategory) {
                const candidateDigestId =
                    payload.digest?.digestId || `dig_${crypto.randomBytes(6).toString('hex')}`;
                const digestPreCheck = DynamicContractDigestSchema.safeParse({
                    ...(payload.digest || {}),
                    digestId: candidateDigestId,
                    projectId,
                    tenantId: resourceTenantId,
                    documentCategory: payload.documentCategory,
                    buyerEntityName:
                        payload.digest?.buyerEntityName ||
                        (isEnamiCategory ? 'ENAMI' : 'Poder de Compra'),
                    modality: payload.digest?.modality || payload.documentCategory,
                    criticalFacts: operationalCriticalFacts,
                    extractedDeadlines: rawApprovedDeadlines.map((d) => ({
                        ...d,
                        hitlApproved: true,
                    })),
                    crossCheckFlags: payload.digest?.crossCheckFlags || [],
                    casSha256: payload.casSha256,
                    originalFilename: payload.originalFilename || payload.digest?.originalFilename,
                    originalBytes: payload.originalBytes,
                    optimizedBytes: payload.optimizedBytes,
                    savingsPct: payload.savingsPct,
                    accessTier: 'CONTRACTUAL_PRIVATE',
                    hitlConfirmed: true,
                });
                if (!digestPreCheck.success) {
                    return res.status(400).json({
                        error: 'Estructura de digest comercial inválida.',
                        details: digestPreCheck.error.format(),
                    });
                }
                preValidatedDigestInput = digestPreCheck.data;
            }

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof: payload.stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'DOCUMENT_COMMIT_HITL',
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
            const nowMs = Date.now();
            const docId = `ldoc_${crypto.randomBytes(6).toString('hex')}`;
            const batch = db.batch();

            const registryEntry = await CasStorageService.resolveRegistryEntryBySha256(
                payload.casSha256,
                {
                    scope: 'TENANT_PRIVATE',
                    tenantId: resourceTenantId,
                }
            ).catch(() => null);
            const casDownloadUrl =
                (typeof patchObj.downloadUrl === 'string' && patchObj.downloadUrl.trim()
                    ? patchObj.downloadUrl.trim()
                    : null) ||
                registryEntry?.downloadUrl ||
                null;

            const approvedFacts = operationalCriticalFacts;
            const approvedDeadlines = rawApprovedDeadlines;

            const hitlTgrPatch =
                payload.documentCategory === 'PATENTE_TGR'
                    ? ((patchObj.tgrPatent && typeof patchObj.tgrPatent === 'object'
                          ? patchObj.tgrPatent
                          : patchObj) as Record<string, any>)
                    : null;
            const hitlSlotUpper = String(payload.slotHint || '').trim().toUpperCase();
            const hitlTgrSubtype = hitlTgrPatch
                ? hitlSlotUpper === 'COMPROBANTE_TRANSACCION' || hitlSlotUpper === 'P2_TGR_RECEIPT'
                    ? 'COMPROBANTE_TRANSACCION'
                    : hitlSlotUpper === 'CERTIFICADO_PAGO' || hitlSlotUpper === 'P2_TGR_CERT'
                    ? 'CERTIFICADO_PAGO'
                    : inferIncomingTgrSubtype(hitlTgrPatch, patchObj.documentSubtype)
                : undefined;

            const hitlPageCount =
                extractPositivePageCount(rawBody) ?? extractPositivePageCount(patchObj);

            // 1. Puntero CAS liviano + trazabilidad de peso en `legal_documents`
            const legalDocRecord = {
                documentId: docId,
                projectId,
                tenantId: resourceTenantId,
                documentCategory: payload.documentCategory,
                ...(payload.slotHint ? { slotHint: payload.slotHint } : {}),
                ...(hitlTgrSubtype ? { documentSubtype: hitlTgrSubtype } : {}),
                accessTier: payload.accessTier,
                casSha256: payload.casSha256,
                downloadUrl: casDownloadUrl,
                originalFilename: payload.originalFilename || '',
                originalBytes: payload.originalBytes,
                optimizedBytes: payload.optimizedBytes,
                savingsPct: payload.savingsPct,
                ...(hitlPageCount !== undefined ? { pageCount: hitlPageCount } : {}),
                extractedFacts: approvedFacts,
                extractedDeadlines: approvedDeadlines,
                hitlConfirmed: true,
                hitlConfirmedAt: nowIso,
                hitlConfirmedByUid: ctx.uid,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
                createdAt: nowIso,
                updatedAt: nowIso,
            };
            batch.set(projectRef.collection('legal_documents').doc(docId), legalDocRecord);

            // 2. Si es poder de compra / ENAMI / Maquila o incluye `digest`, persistir digest operacional
            //    (`criticalFacts` libres de `privateEconomicFacts`) + hechos privados exclusivos en `legal_private`
            let committedDigestId: string | null = null;

            if (preValidatedDigestInput) {
                const nextDigestId: string = String(
                    preValidatedDigestInput.digestId ||
                        payload.digest?.digestId ||
                        `dig_${crypto.randomBytes(6).toString('hex')}`
                );
                committedDigestId = nextDigestId;
                const digestRecord = DynamicContractDigestSchema.parse({
                    ...preValidatedDigestInput,
                    digestId: nextDigestId,
                    hitlConfirmedAt: nowIso,
                    hitlConfirmedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: payload.digest?.createdAt || nowIso,
                    updatedAt: nowIso,
                });

                batch.set(
                    projectRef.collection('commercial_offtake_digests').doc(nextDigestId),
                    digestRecord
                );

                // Confinar hechos financieros privados exclusivamente en `legal_private`
                const digestFinancialTerms = Array.isArray((preValidatedDigestInput as any).financialTerms)
                    ? (preValidatedDigestInput as any).financialTerms
                    : Array.isArray(rawBody.digest?.financialTerms)
                    ? rawBody.digest.financialTerms
                    : [];
                batch.set(projectRef.collection('legal_private').doc(nextDigestId), {
                    recordId: nextDigestId,
                    documentCategory: payload.documentCategory,
                    buyerEntityName: digestRecord.buyerEntityName,
                    casSha256: payload.casSha256,
                    privateEconomicFacts,
                    ...(digestFinancialTerms.length > 0 ? { financialTerms: digestFinancialTerms } : {}),
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
            }

            // 2b. Canal Propiedad Minera / Patente TGR / Título de Tercero (`mining_tenures`)
            let updatedTenureRecord: MiningTenure | null = null;
            const projectTenurePatch: Record<string, any> = {};

            if (
                payload.documentCategory === 'PATENTE_TGR' ||
                payload.documentCategory === 'CDV' ||
                payload.documentCategory === 'CONTRATO_TERCERO'
            ) {
                const requestedTenureId =
                    typeof patchObj.tenureId === 'string' ? patchObj.tenureId.trim() : '';
                const targetTenureId =
                    preloadedMatchedTenure?.id ||
                    requestedTenureId ||
                    `ten_${crypto.randomBytes(6).toString('hex')}`;
                const existingTenure: Record<string, any> = preloadedMatchedTenure?.data || {
                    tenureId: targetTenureId,
                    projectId,
                    tenantId: resourceTenantId,
                    conservadorMinas: '',
                    registroTipo: null,
                    fojas: '',
                    vuelta: null,
                    numero: '',
                    anio: null,
                    concessionName: '',
                    cantidadPertenencias: null,
                    concessionType: 'EXPLOITATION',
                    commune: '',
                    region: '',
                    surfaceHa: null,
                    rolNacionalMinero: '',
                    crsDatum: 'SIRGAS-Chile',
                    registeredOwnerName: '',
                    registeredOwnerTaxId: '',
                    cdvIssueDate: null,
                    cdvFreshnessStatus: 'MISSING_DATE',
                    tgrPatentPaidYears: [],
                    tgrPatentReducedBenefit: false,
                    exploitationTitleType: 'OWNED',
                    thirdPartyContract: null,
                    permitExpiryDate: projectData.sernageomin?.expiryDate ?? null,
                    effectiveLegalExpiryDate: projectData.effectiveLegalExpiryDate ?? null,
                    createdAt: nowIso,
                };

                if (payload.documentCategory === 'PATENTE_TGR') {
                    const tgrPatch = (
                        patchObj.tgrPatent && typeof patchObj.tgrPatent === 'object'
                            ? patchObj.tgrPatent
                            : patchObj
                    ) as Record<string, any>;
                    const tenureSubPatch = (
                        patchObj.tenure && typeof patchObj.tenure === 'object' ? patchObj.tenure : {}
                    ) as Record<string, any>;

                    const incomingSubtype = inferIncomingTgrSubtype(tgrPatch, patchObj.documentSubtype);

                    if (incomingSubtype === 'COMPROBANTE_TRANSACCION') {
                        const hasPreviousCert =
                            Boolean(
                                existingTenure.tgrPatentCasSha256 &&
                                    existingTenure.tgrDocumentSubtype !== 'COMPROBANTE_TRANSACCION'
                            ) ||
                            Boolean(
                                existingTenure.tgrCertificateNumber ||
                                    existingTenure.tgrFojas ||
                                    existingTenure.tgrTasaAnual
                            );

                        const receiptPaymentDate =
                            normalizeIsoDateOnly(
                                tgrPatch.tgrReceiptPaymentDate ??
                                    tgrPatch.paymentDate ??
                                    tgrPatch.tgrPatentPaymentDate
                            ) ??
                            existingTenure.tgrReceiptPaymentDate ??
                            null;
                        const receiptDueDate =
                            normalizeIsoDateOnly(tgrPatch.tgrReceiptDueDate ?? tgrPatch.dueDate) ??
                            existingTenure.tgrReceiptDueDate ??
                            null;
                        const incomingPaidYears = Array.isArray(tgrPatch.paidYears)
                            ? tgrPatch.paidYears
                            : Array.isArray(tgrPatch.tgrPatentPaidYears)
                            ? tgrPatch.tgrPatentPaidYears
                            : [];
                        const explicitReceiptYear =
                            tgrPatch.tgrReceiptPaidYear ??
                            tgrPatch.latestPaidYear ??
                            tgrPatch.patenteTgrPaidYear ??
                            (incomingPaidYears.length > 0
                                ? Math.max(...incomingPaidYears.map((y: unknown) => Number(y) || 0))
                                : undefined);
                        const receiptPaidYear =
                            deriveTgrReceiptPaidYear({
                                explicitYear: explicitReceiptYear,
                                dueDate: receiptDueDate,
                                paymentDate: receiptPaymentDate,
                            }) ??
                            (typeof existingTenure.tgrReceiptPaidYear === 'number'
                                ? existingTenure.tgrReceiptPaidYear
                                : null);

                        const receiptFolio =
                            String(
                                tgrPatch.tgrReceiptFolio ??
                                    tgrPatch.folioNumber ??
                                    tgrPatch.tgrPatentFolio ??
                                    existingTenure.tgrReceiptFolio ??
                                    ''
                            ).trim() || null;
                        const rawTotalPaid =
                            tgrPatch.tgrReceiptTotalPaidClp ??
                            tgrPatch.totalPagadoClp ??
                            tgrPatch.tgrTotalPagadoClp;
                        const receiptTotalPaidClp =
                            typeof rawTotalPaid === 'number' && Number.isFinite(rawTotalPaid) && rawTotalPaid >= 0
                                ? rawTotalPaid
                                : existingTenure.tgrReceiptTotalPaidClp ?? null;
                        const receiptBankInstitution =
                            String(
                                tgrPatch.tgrReceiptBankInstitution ??
                                    tgrPatch.bankInstitution ??
                                    existingTenure.tgrReceiptBankInstitution ??
                                    ''
                            ).trim() || null;
                        const receiptTransactionId =
                            String(
                                tgrPatch.tgrReceiptTransactionId ??
                                    tgrPatch.transactionId ??
                                    existingTenure.tgrReceiptTransactionId ??
                                    ''
                            ).trim() || null;
                        const receiptPayerTaxId =
                            String(
                                tgrPatch.tgrReceiptPayerTaxId ??
                                    tgrPatch.ownerTaxId ??
                                    tgrPatch.tgrPayerTaxId ??
                                    existingTenure.tgrReceiptPayerTaxId ??
                                    ''
                            ).trim() || null;
                        const receiptPeriodEndDate =
                            normalizeIsoDateOnly(
                                tgrPatch.periodEndDate ?? tgrPatch.tgrPatentPeriodEndDate
                            ) ??
                            (receiptPaidYear !== null
                                ? `${receiptPaidYear + 1}-02-28`
                                : existingTenure.tgrPatentPeriodEndDate ?? null);
                        const receiptLateSurcharge =
                            typeof tgrPatch.latePaymentWithSurcharge === 'boolean'
                                ? tgrPatch.latePaymentWithSurcharge
                                : typeof tgrPatch.tgrLatePaymentWithSurcharge === 'boolean'
                                ? tgrPatch.tgrLatePaymentWithSurcharge
                                : receiptPaymentDate && receiptDueDate && receiptPaymentDate > receiptDueDate
                                ? true
                                : existingTenure.tgrLatePaymentWithSurcharge ?? null;

                        const receiptFieldsPatch = {
                            tgrReceiptCasSha256: payload.casSha256,
                            tgrReceiptFilename:
                                payload.originalFilename ||
                                existingTenure.tgrReceiptFilename ||
                                null,
                            tgrReceiptFolio: receiptFolio,
                            tgrReceiptPaidYear: receiptPaidYear,
                            tgrReceiptDueDate: receiptDueDate,
                            tgrReceiptPaymentDate: receiptPaymentDate,
                            tgrReceiptTotalPaidClp: receiptTotalPaidClp,
                            tgrReceiptBankInstitution: receiptBankInstitution,
                            tgrReceiptTransactionId: receiptTransactionId,
                            tgrReceiptPayerTaxId: receiptPayerTaxId,
                            tgrReceiptOriginalBytes: payload.originalBytes,
                            tgrReceiptOptimizedBytes: payload.optimizedBytes,
                            tgrReceiptSavingsPct: payload.savingsPct,
                        };

                        if (hasPreviousCert) {
                            const certPaidYears = Array.isArray(existingTenure.tgrPatentPaidYears)
                                ? existingTenure.tgrPatentPaidYears
                                      .map((y: unknown) => Number(y))
                                      .filter((y: number) => Number.isInteger(y) && y >= 2000 && y <= 2100)
                                : [];
                            const certTaxClean = cleanTgrTaxIdForCompare(existingTenure.tgrPayerTaxId);
                            const receiptTaxClean = cleanTgrTaxIdForCompare(receiptPayerTaxId);
                            const sameTaxpayer =
                                !certTaxClean || !receiptTaxClean || certTaxClean === receiptTaxClean;
                            const yearsForStatus =
                                sameTaxpayer && receiptPaidYear !== null
                                    ? Array.from(new Set([...certPaidYears, receiptPaidYear]))
                                    : certPaidYears;
                            const nextTgrStatus = computeTgrPatentStatusValue({
                                casSha256: existingTenure.tgrPatentCasSha256,
                                paidYears: yearsForStatus,
                                periodEndDate:
                                    existingTenure.tgrPatentPeriodEndDate ?? receiptPeriodEndDate,
                                paymentDate:
                                    existingTenure.tgrPatentPaymentDate ?? receiptPaymentDate,
                                explicitStatus: tgrPatch.tgrPatentStatus,
                            });

                            updatedTenureRecord = MiningTenureSchema.parse({
                                ...existingTenure,
                                tenureId: targetTenureId,
                                projectId,
                                tenantId: resourceTenantId,
                                tgrDocumentSubtype:
                                    existingTenure.tgrDocumentSubtype || 'CERTIFICADO_PAGO',
                                tgrPatentStatus: nextTgrStatus,
                                ...receiptFieldsPatch,
                                updatedAt: nowIso,
                            });
                        } else {
                            const mergedYearsSet = new Set<number>();
                            const prevYears = Array.isArray(existingTenure.tgrPatentPaidYears)
                                ? existingTenure.tgrPatentPaidYears
                                : [];
                            for (const y of prevYears) {
                                const n = Number(y);
                                if (Number.isInteger(n) && n >= 2000 && n <= 2100) mergedYearsSet.add(n);
                            }
                            for (const y of incomingPaidYears) {
                                const n = Number(y);
                                if (Number.isInteger(n) && n >= 2000 && n <= 2100) mergedYearsSet.add(n);
                            }
                            if (
                                receiptPaidYear !== null &&
                                receiptPaidYear >= 2000 &&
                                receiptPaidYear <= 2100
                            ) {
                                mergedYearsSet.add(receiptPaidYear);
                            }
                            const mergedPaidYears = Array.from(mergedYearsSet).sort((a, b) => a - b);
                            const nextTgrStatus = computeTgrPatentStatusValue({
                                casSha256: payload.casSha256,
                                paidYears: mergedPaidYears,
                                periodEndDate: receiptPeriodEndDate,
                                paymentDate: receiptPaymentDate,
                                explicitStatus: tgrPatch.tgrPatentStatus,
                            });

                            updatedTenureRecord = MiningTenureSchema.parse({
                                ...existingTenure,
                                tenureId: targetTenureId,
                                projectId,
                                tenantId: resourceTenantId,
                                rolNacionalMinero: String(
                                    existingTenure.rolNacionalMinero || ''
                                ).trim(),
                                surfaceHa: existingTenure.surfaceHa ?? null,
                                tgrDocumentSubtype: 'COMPROBANTE_TRANSACCION',
                                tgrPatentCasSha256: null,
                                tgrPatentPaidYears: mergedPaidYears,
                                tgrPatentFolio: receiptFolio,
                                tgrPatentPaymentDate: receiptPaymentDate,
                                tgrPatentPeriodEndDate: receiptPeriodEndDate,
                                tgrPatentStatus: nextTgrStatus,
                                tgrPayerTaxId: receiptPayerTaxId,
                                tgrTotalPagadoClp: receiptTotalPaidClp,
                                tgrLatePaymentWithSurcharge: receiptLateSurcharge,
                                ...receiptFieldsPatch,
                                updatedAt: nowIso,
                            });
                        }
                    } else {
                        // Documento entrante es CERTIFICADO_PAGO
                        const mergedYearsSet = new Set<number>();
                        const prevYears = Array.isArray(existingTenure.tgrPatentPaidYears)
                            ? existingTenure.tgrPatentPaidYears
                            : [];
                        for (const y of prevYears) {
                            const n = Number(y);
                            if (Number.isInteger(n) && n >= 2000 && n <= 2100) mergedYearsSet.add(n);
                        }
                        const incomingPaidYears = Array.isArray(tgrPatch.paidYears)
                            ? tgrPatch.paidYears
                            : Array.isArray(tgrPatch.tgrPatentPaidYears)
                            ? tgrPatch.tgrPatentPaidYears
                            : [];
                        for (const y of incomingPaidYears) {
                            const n = Number(y);
                            if (Number.isInteger(n) && n >= 2000 && n <= 2100) mergedYearsSet.add(n);
                        }
                        const latestIncomingYear = Number(
                            tgrPatch.latestPaidYear ?? tgrPatch.patenteTgrPaidYear
                        );
                        if (
                            Number.isInteger(latestIncomingYear) &&
                            latestIncomingYear >= 2000 &&
                            latestIncomingYear <= 2100
                        ) {
                            mergedYearsSet.add(latestIncomingYear);
                        }
                        const mergedPaidYears = Array.from(mergedYearsSet).sort((a, b) => a - b);
                        const latestMergedYear =
                            mergedPaidYears.length > 0
                                ? mergedPaidYears[mergedPaidYears.length - 1]
                                : undefined;

                        const tgrPaymentDate =
                            normalizeIsoDateOnly(
                                tgrPatch.paymentDate ?? tgrPatch.tgrPatentPaymentDate
                            ) ??
                            existingTenure.tgrPatentPaymentDate ??
                            null;
                        const tgrPeriodEndDate =
                            normalizeIsoDateOnly(
                                tgrPatch.periodEndDate ?? tgrPatch.tgrPatentPeriodEndDate
                            ) ??
                            (latestMergedYear !== undefined
                                ? `${latestMergedYear + 1}-02-28`
                                : existingTenure.tgrPatentPeriodEndDate ?? null);
                        const tgrFolio =
                            String(
                                tgrPatch.folioNumber ??
                                    tgrPatch.tgrPatentFolio ??
                                    existingTenure.tgrPatentFolio ??
                                    ''
                            ).trim() || null;
                        const tgrConcessionName =
                            String(
                                tgrPatch.concessionName ??
                                    tgrPatch.tgrPatentConcessionName ??
                                    existingTenure.tgrPatentConcessionName ??
                                    ''
                            ).trim() || null;
                        const tgrCommune =
                            String(
                                tgrPatch.commune ??
                                    tgrPatch.tgrPatentCommune ??
                                    existingTenure.tgrPatentCommune ??
                                    ''
                            ).trim() || null;
                        const tgrReducedBenefit =
                            typeof tgrPatch.reducedBenefit === 'boolean'
                                ? tgrPatch.reducedBenefit
                                : typeof tgrPatch.tgrPatentReducedBenefit === 'boolean'
                                ? tgrPatch.tgrPatentReducedBenefit
                                : Boolean(existingTenure.tgrPatentReducedBenefit);

                        const certNumber =
                            String(
                                tgrPatch.certificateNumber ??
                                    tgrPatch.tgrCertificateNumber ??
                                    existingTenure.tgrCertificateNumber ??
                                    ''
                            ).trim() || null;
                        const payerName =
                            String(
                                tgrPatch.payerName ??
                                    tgrPatch.tgrPayerName ??
                                    tgrPatch.ownerName ??
                                    existingTenure.tgrPayerName ??
                                    ''
                            ).trim() || null;
                        const payerTaxId =
                            String(
                                tgrPatch.ownerTaxId ??
                                    tgrPatch.tgrPayerTaxId ??
                                    existingTenure.tgrPayerTaxId ??
                                    ''
                            ).trim() || null;
                        const cantidadPertRaw = Number(
                            tgrPatch.cantidadPertenencias ?? tgrPatch.tgrCantidadPertenencias
                        );
                        const cantidadPertenencias =
                            Number.isInteger(cantidadPertRaw) && cantidadPertRaw > 0
                                ? cantidadPertRaw
                                : existingTenure.tgrCantidadPertenencias ?? null;
                        const ubicacionPertenencia =
                            String(
                                tgrPatch.ubicacionPertenencia ??
                                    tgrPatch.tgrUbicacionPertenencia ??
                                    existingTenure.tgrUbicacionPertenencia ??
                                    ''
                            ).trim() || null;
                        const registroTipo =
                            tgrPatch.registroTipo ??
                            tgrPatch.tgrRegistroTipo ??
                            existingTenure.tgrRegistroTipo ??
                            null;
                        const tgrFojas =
                            String(tgrPatch.fojas ?? tgrPatch.tgrFojas ?? existingTenure.tgrFojas ?? '').trim() ||
                            null;
                        const tgrNumero =
                            String(
                                tgrPatch.numero ?? tgrPatch.tgrNumero ?? existingTenure.tgrNumero ?? ''
                            ).trim() || null;
                        const anioRaw = Number(tgrPatch.anio ?? tgrPatch.tgrAnio);
                        const tgrAnio =
                            Number.isInteger(anioRaw) && anioRaw >= 1900 && anioRaw <= 2100
                                ? anioRaw
                                : existingTenure.tgrAnio ?? null;
                        const tgrConservadorComuna =
                            String(
                                tgrPatch.conservadorComuna ??
                                    tgrPatch.tgrConservadorComuna ??
                                    existingTenure.tgrConservadorComuna ??
                                    ''
                            ).trim() || null;
                        const tgrTasaAnual =
                            String(
                                tgrPatch.tasaAnual ??
                                    tgrPatch.tgrTasaAnual ??
                                    existingTenure.tgrTasaAnual ??
                                    ''
                            ).trim() || null;
                        const valorUtmRaw = Number(tgrPatch.valorUtm ?? tgrPatch.tgrValorUtm);
                        const tgrValorUtm =
                            Number.isFinite(valorUtmRaw) && valorUtmRaw >= 0
                                ? valorUtmRaw
                                : existingTenure.tgrValorUtm ?? null;
                        const valorUtmMesRaw = Number(
                            tgrPatch.valorUtmMesPago ?? tgrPatch.tgrValorUtmMesPago
                        );
                        const tgrValorUtmMesPago =
                            Number.isFinite(valorUtmMesRaw) && valorUtmMesRaw >= 0
                                ? valorUtmMesRaw
                                : existingTenure.tgrValorUtmMesPago ?? null;
                        const totalClpRaw = Number(
                            tgrPatch.totalPagadoClp ?? tgrPatch.tgrTotalPagadoClp
                        );
                        const tgrTotalPagadoClp =
                            Number.isFinite(totalClpRaw) && totalClpRaw >= 0
                                ? totalClpRaw
                                : existingTenure.tgrTotalPagadoClp ?? null;
                        const sancionRaw = Number(
                            tgrPatch.sancionArt149Clp ?? tgrPatch.tgrSancionArt149Clp
                        );
                        const tgrSancionArt149Clp =
                            Number.isFinite(sancionRaw) && sancionRaw >= 0
                                ? sancionRaw
                                : existingTenure.tgrSancionArt149Clp ?? null;
                        const tgrLatePaymentWithSurcharge =
                            typeof tgrPatch.latePaymentWithSurcharge === 'boolean'
                                ? tgrPatch.latePaymentWithSurcharge
                                : typeof tgrPatch.tgrLatePaymentWithSurcharge === 'boolean'
                                ? tgrPatch.tgrLatePaymentWithSurcharge
                                : typeof tgrSancionArt149Clp === 'number' && tgrSancionArt149Clp > 0
                                ? true
                                : existingTenure.tgrLatePaymentWithSurcharge ?? null;

                        // Conservar `tgrReceipt*` existente si cubre un período vigente posterior con el mismo RUT
                        const existingReceiptPaidYear = deriveTgrReceiptPaidYear({
                            explicitYear: existingTenure.tgrReceiptPaidYear,
                            dueDate: existingTenure.tgrReceiptDueDate,
                            paymentDate: existingTenure.tgrReceiptPaymentDate,
                        });
                        const existingReceiptEval =
                            existingReceiptPaidYear !== null
                                ? MiningComplianceAlertsEngine.evaluateTgrPatentTaxPeriod(
                                      nowMs,
                                      existingReceiptPaidYear
                                  )
                                : null;
                        const certTaxClean = cleanTgrTaxIdForCompare(payerTaxId);
                        const receiptTaxClean = cleanTgrTaxIdForCompare(
                            existingTenure.tgrReceiptPayerTaxId
                        );
                        const sameReceiptTaxpayer =
                            !certTaxClean || !receiptTaxClean || certTaxClean === receiptTaxClean;
                        const keepExistingReceipt = Boolean(
                            existingTenure.tgrReceiptCasSha256 &&
                                existingReceiptPaidYear !== null &&
                                existingReceiptEval?.status === 'VALID' &&
                                (latestMergedYear === undefined ||
                                    existingReceiptPaidYear > latestMergedYear) &&
                                sameReceiptTaxpayer
                        );

                        const clearedReceiptPatch = {
                            tgrReceiptCasSha256: null,
                            tgrReceiptFilename: null,
                            tgrReceiptFolio: null,
                            tgrReceiptPaidYear: null,
                            tgrReceiptDueDate: null,
                            tgrReceiptPaymentDate: null,
                            tgrReceiptTotalPaidClp: null,
                            tgrReceiptBankInstitution: null,
                            tgrReceiptTransactionId: null,
                            tgrReceiptPayerTaxId: null,
                            tgrReceiptOriginalBytes: null,
                            tgrReceiptOptimizedBytes: null,
                            tgrReceiptSavingsPct: null,
                        };

                        const yearsForStatus = keepExistingReceipt && existingReceiptPaidYear !== null
                            ? Array.from(new Set([...mergedPaidYears, existingReceiptPaidYear]))
                            : mergedPaidYears;
                        const tgrStatus = computeTgrPatentStatusValue({
                            casSha256: payload.casSha256,
                            paidYears: yearsForStatus,
                            periodEndDate: tgrPeriodEndDate,
                            paymentDate: tgrPaymentDate,
                            explicitStatus: tgrPatch.tgrPatentStatus,
                        });

                        const incomingRol = String(
                            tgrPatch.rolNacionalMinero ?? tenureSubPatch.rolNacionalMinero ?? ''
                        ).trim();
                        const rescuedRol =
                            incomingRol || String(existingTenure.rolNacionalMinero || '').trim();
                        const incomingSurface = Number(
                            tgrPatch.surfaceHa ?? tenureSubPatch.surfaceHa
                        );
                        const rescuedSurfaceHa =
                            typeof existingTenure.surfaceHa === 'number' &&
                            existingTenure.surfaceHa > 0
                                ? existingTenure.surfaceHa
                                : Number.isFinite(incomingSurface) && incomingSurface > 0
                                ? incomingSurface
                                : existingTenure.surfaceHa ?? null;
                        const incomingCommune = String(
                            tgrPatch.commune ??
                                tgrPatch.tgrPatentCommune ??
                                tenureSubPatch.commune ??
                                ''
                        ).trim();
                        const rescuedCommune =
                            String(existingTenure.commune || '').trim() || incomingCommune;
                        const incomingRegion = String(
                            tgrPatch.region ?? tenureSubPatch.region ?? ''
                        ).trim();
                        const rescuedRegion =
                            String(existingTenure.region || '').trim() || incomingRegion;
                        const incomingOwnerTaxId = String(
                            tgrPatch.ownerTaxId ??
                                tgrPatch.registeredOwnerTaxId ??
                                tenureSubPatch.registeredOwnerTaxId ??
                                ''
                        ).trim();
                        const rescuedOwnerTaxId =
                            String(existingTenure.registeredOwnerTaxId || '').trim() ||
                            incomingOwnerTaxId;

                        updatedTenureRecord = MiningTenureSchema.parse({
                            ...existingTenure,
                            tenureId: targetTenureId,
                            projectId,
                            tenantId: resourceTenantId,
                            rolNacionalMinero: rescuedRol,
                            surfaceHa: rescuedSurfaceHa,
                            commune: rescuedCommune,
                            region: rescuedRegion,
                            registeredOwnerTaxId: rescuedOwnerTaxId,
                            tgrDocumentSubtype: 'CERTIFICADO_PAGO',
                            tgrPatentCasSha256: payload.casSha256,
                            tgrPatentDownloadUrl:
                                (typeof tgrPatch.downloadUrl === 'string' &&
                                tgrPatch.downloadUrl.trim()
                                    ? tgrPatch.downloadUrl.trim()
                                    : null) ||
                                (typeof tgrPatch.tgrPatentDownloadUrl === 'string' &&
                                tgrPatch.tgrPatentDownloadUrl.trim()
                                    ? tgrPatch.tgrPatentDownloadUrl.trim()
                                    : null) ||
                                casDownloadUrl ||
                                existingTenure.tgrPatentDownloadUrl ||
                                null,
                            tgrPatentFileName:
                                payload.originalFilename || existingTenure.tgrPatentFileName || null,
                            tgrPatentOriginalBytes: payload.originalBytes,
                            tgrPatentOptimizedBytes: payload.optimizedBytes,
                            tgrPatentSavingsPct: payload.savingsPct,
                            tgrPatentFolio: tgrFolio,
                            tgrPatentPaymentDate: tgrPaymentDate,
                            tgrPatentPeriodEndDate: tgrPeriodEndDate,
                            tgrPatentStatus: tgrStatus,
                            tgrPatentConcessionName: tgrConcessionName,
                            tgrPatentCommune: tgrCommune,
                            tgrPatentPaidYears: mergedPaidYears,
                            tgrPatentReducedBenefit: tgrReducedBenefit,
                            tgrCertificateNumber: certNumber,
                            tgrPayerName: payerName,
                            tgrPayerTaxId: payerTaxId,
                            tgrCantidadPertenencias: cantidadPertenencias,
                            tgrUbicacionPertenencia: ubicacionPertenencia,
                            tgrRegistroTipo: registroTipo,
                            tgrFojas,
                            tgrNumero,
                            tgrAnio,
                            tgrConservadorComuna,
                            tgrTasaAnual,
                            tgrValorUtm,
                            tgrValorUtmMesPago,
                            tgrTotalPagadoClp,
                            tgrSancionArt149Clp,
                            tgrLatePaymentWithSurcharge,
                            ...(keepExistingReceipt ? {} : clearedReceiptPatch),
                            updatedAt: nowIso,
                        });

                        if (!String(projectData.commune || '').trim() && rescuedCommune) {
                            projectTenurePatch.commune = rescuedCommune;
                        }
                        if (!String(projectData.region || '').trim() && rescuedRegion) {
                            projectTenurePatch.region = rescuedRegion;
                        }
                    }
                } else if (payload.documentCategory === 'CDV') {
                    const cdvPatch = (
                        patchObj.tenure && typeof patchObj.tenure === 'object' ? patchObj.tenure : patchObj
                    ) as Record<string, any>;
                    const nextCdvIssueDate =
                        normalizeIsoDateOnly(cdvPatch.cdvIssueDate) ??
                        existingTenure.cdvIssueDate ??
                        null;
                    const nextOwnerName =
                        String(cdvPatch.registeredOwnerName ?? existingTenure.registeredOwnerName ?? '').trim();
                    const nextOwnerTaxId =
                        String(cdvPatch.registeredOwnerTaxId ?? existingTenure.registeredOwnerTaxId ?? '').trim();

                    let nextOwnershipMatchStatus =
                        cdvPatch.ownershipMatchStatus ?? existingTenure.ownershipMatchStatus ?? null;
                    if (!cdvPatch.ownershipMatchStatus && (nextOwnerName || nextOwnerTaxId)) {
                        const [kycSnap, accSnap] = await Promise.all([
                            db
                                .collection('accounts')
                                .doc(resourceTenantId)
                                .collection('legal_private')
                                .doc('kyc')
                                .get()
                                .catch(() => null),
                            resourceTenantId !== ctx.tenantId
                                ? db.collection('accounts').doc(resourceTenantId).get().catch(() => null)
                                : Promise.resolve(null),
                        ]);
                        const kycData = kycSnap?.exists ? kycSnap.data() || null : null;
                        const resAccData = accSnap?.exists ? accSnap.data() || {} : ctx.accountData;
                        const matchRes = resolveTenureOwnershipMatch(resAccData, kycData, {
                            registeredOwnerName: nextOwnerName,
                            registeredOwnerTaxId: nextOwnerTaxId,
                        });
                        nextOwnershipMatchStatus = matchRes.status;
                    }

                    const nextCommune =
                        String(cdvPatch.commune ?? existingTenure.commune ?? '').trim();
                    const nextRegion =
                        String(cdvPatch.region ?? existingTenure.region ?? '').trim();
                    const incomingSurface = Number(cdvPatch.surfaceHa);
                    const nextSurfaceHa =
                        Number.isFinite(incomingSurface) && incomingSurface >= 0
                            ? incomingSurface
                            : existingTenure.surfaceHa ?? null;
                    const incomingAnio = Number(cdvPatch.anio);
                    const nextAnio =
                        Number.isInteger(incomingAnio) && incomingAnio >= 1900 && incomingAnio <= 2100
                            ? incomingAnio
                            : existingTenure.anio ?? null;
                    const incomingPertenencias = Number(cdvPatch.cantidadPertenencias);
                    const nextPertenencias =
                        Number.isInteger(incomingPertenencias) && incomingPertenencias > 0
                            ? incomingPertenencias
                            : existingTenure.cantidadPertenencias ?? null;

                    updatedTenureRecord = MiningTenureSchema.parse({
                        ...existingTenure,
                        tenureId: targetTenureId,
                        projectId,
                        tenantId: resourceTenantId,
                        conservadorMinas:
                            String(cdvPatch.conservadorMinas ?? existingTenure.conservadorMinas ?? '').trim(),
                        registroTipo: cdvPatch.registroTipo ?? existingTenure.registroTipo ?? null,
                        fojas: String(cdvPatch.fojas ?? existingTenure.fojas ?? '').trim(),
                        vuelta:
                            typeof cdvPatch.vuelta === 'boolean'
                                ? cdvPatch.vuelta
                                : existingTenure.vuelta ?? null,
                        numero: String(cdvPatch.numero ?? existingTenure.numero ?? '').trim(),
                        anio: nextAnio,
                        concessionName:
                            String(cdvPatch.concessionName ?? existingTenure.concessionName ?? '').trim(),
                        cantidadPertenencias: nextPertenencias,
                        concessionType:
                            cdvPatch.concessionType || existingTenure.concessionType || 'EXPLOITATION',
                        commune: nextCommune,
                        region: nextRegion,
                        surfaceHa: nextSurfaceHa,
                        rolNacionalMinero:
                            String(
                                cdvPatch.rolNacionalMinero ?? existingTenure.rolNacionalMinero ?? ''
                            ).trim(),
                        crsDatum: cdvPatch.crsDatum || existingTenure.crsDatum || 'SIRGAS-Chile',
                        registeredOwnerName: nextOwnerName,
                        registeredOwnerTaxId: nextOwnerTaxId,
                        cdvIssueDate: nextCdvIssueDate,
                        cdvFreshnessStatus: evaluateCdvFreshnessStatus(nextCdvIssueDate),
                        cdvAdditionalFacts:
                            approvedFacts.length > 0
                                ? approvedFacts
                                : existingTenure.cdvAdditionalFacts || [],
                        cdvCasSha256: payload.casSha256,
                        cdvDownloadUrl:
                            (typeof cdvPatch.cdvDownloadUrl === 'string' &&
                            cdvPatch.cdvDownloadUrl.trim()
                                ? cdvPatch.cdvDownloadUrl.trim()
                                : null) ||
                            casDownloadUrl ||
                            existingTenure.cdvDownloadUrl ||
                            null,
                        cdvFileName: payload.originalFilename || existingTenure.cdvFileName || null,
                        cdvOriginalBytes: payload.originalBytes,
                        cdvOptimizedBytes: payload.optimizedBytes,
                        cdvSavingsPct: payload.savingsPct,
                        ownershipMatchStatus: nextOwnershipMatchStatus,
                        updatedAt: nowIso,
                    });

                    if (!String(projectData.commune || '').trim() && nextCommune) {
                        projectTenurePatch.commune = nextCommune;
                    }
                    if (!String(projectData.region || '').trim() && nextRegion) {
                        projectTenurePatch.region = nextRegion;
                    }
                } else if (payload.documentCategory === 'CONTRATO_TERCERO') {
                    const tpPatch = (
                        patchObj.thirdPartyContract && typeof patchObj.thirdPartyContract === 'object'
                            ? patchObj.thirdPartyContract
                            : patchObj.tenure && typeof patchObj.tenure === 'object'
                            ? patchObj.tenure
                            : patchObj
                    ) as Record<string, any>;

                    const rawType =
                        tpPatch.contractType ||
                        tpPatch.exploitationTitleType ||
                        (existingTenure.exploitationTitleType !== 'OWNED'
                            ? existingTenure.exploitationTitleType
                            : undefined);
                    const parsedContractType = ThirdPartyContractTypeSchema.safeParse(rawType);
                    const resolvedContractType = parsedContractType.success
                        ? parsedContractType.data
                        : 'OTHER_NOTARIZED_TITLE';

                    const resolvedGrantorName =
                        String(
                            tpPatch.grantorName ??
                                tpPatch.thirdPartyGrantorName ??
                                existingTenure.thirdPartyContract?.grantorName ??
                                ''
                        ).trim() || 'Titular Tercero';
                    const resolvedEndDate =
                        tpPatch.isIndefinite === true
                            ? null
                            : normalizeIsoDateOnly(
                                  tpPatch.endDate ?? tpPatch.thirdPartyEndDate
                              ) ??
                              existingTenure.thirdPartyContract?.endDate ??
                              null;
                    const resolvedStartDate =
                        normalizeIsoDateOnly(tpPatch.startDate ?? tpPatch.thirdPartyStartDate) ??
                        existingTenure.thirdPartyContract?.startDate ??
                        null;
                    const resolvedNotarizationDate =
                        normalizeIsoDateOnly(tpPatch.notarizationDate) ??
                        existingTenure.thirdPartyContract?.notarizationDate ??
                        null;

                    let privateDocRefId: string | null =
                        existingTenure.thirdPartyContract?.dynamicFactsRefId || null;
                    if (privateEconomicFacts.length > 0) {
                        privateDocRefId =
                            privateDocRefId || `lpriv_${crypto.randomBytes(6).toString('hex')}`;
                        batch.set(
                            projectRef.collection('legal_private').doc(privateDocRefId),
                            {
                                recordId: privateDocRefId,
                                documentCategory: 'CONTRATO_TERCERO',
                                casSha256: payload.casSha256,
                                privateEconomicFacts,
                                executiveSummary:
                                    tpPatch.executiveSummary ??
                                    existingTenure.thirdPartyContract?.executiveSummary ??
                                    null,
                                stepUpChallengeId: stepUpRes.stepUpChallengeId,
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        );
                    }

                    const nextThirdPartyContract = {
                        ...(existingTenure.thirdPartyContract || {}),
                        contractType: resolvedContractType,
                        customTitleLabel:
                            tpPatch.customTitleLabel ??
                            existingTenure.thirdPartyContract?.customTitleLabel ??
                            null,
                        grantorName: resolvedGrantorName.length >= 2 ? resolvedGrantorName : 'Titular Tercero',
                        grantorTaxId: String(
                            tpPatch.grantorTaxId ??
                                tpPatch.thirdPartyGrantorTaxId ??
                                existingTenure.thirdPartyContract?.grantorTaxId ??
                                ''
                        ).trim(),
                        startDate: resolvedStartDate,
                        endDate: resolvedEndDate,
                        isIndefinite: Boolean(
                            tpPatch.isIndefinite ?? existingTenure.thirdPartyContract?.isIndefinite
                        ),
                        notaryOrRegistryRef: String(
                            tpPatch.notaryOrRegistryRef ??
                                existingTenure.thirdPartyContract?.notaryOrRegistryRef ??
                                ''
                        ).trim(),
                        repertorioNumber:
                            tpPatch.repertorioNumber ??
                            existingTenure.thirdPartyContract?.repertorioNumber ??
                            null,
                        notarizationDate: resolvedNotarizationDate,
                        hipotecasInscribed: Boolean(
                            tpPatch.hipotecasInscribed ??
                                existingTenure.thirdPartyContract?.hipotecasInscribed ??
                                false
                        ),
                        hasCommercialFacultyEnami:
                            typeof tpPatch.hasCommercialFacultyEnami === 'boolean'
                                ? tpPatch.hasCommercialFacultyEnami
                                : existingTenure.thirdPartyContract?.hasCommercialFacultyEnami ?? null,
                        patentPayerParty:
                            tpPatch.patentPayerParty ??
                            existingTenure.thirdPartyContract?.patentPayerParty ??
                            'UNSPECIFIED',
                        executiveSummary:
                            tpPatch.executiveSummary ??
                            existingTenure.thirdPartyContract?.executiveSummary ??
                            null,
                        dynamicFactsRefId: privateDocRefId,
                        criticalFacts:
                            approvedFacts.length > 0
                                ? approvedFacts
                                : existingTenure.thirdPartyContract?.criticalFacts || [],
                        extractedDeadlines:
                            approvedDeadlines.length > 0
                                ? approvedDeadlines
                                : existingTenure.thirdPartyContract?.extractedDeadlines || [],
                        contractCasSha256: payload.casSha256,
                        downloadUrl:
                            (typeof tpPatch.downloadUrl === 'string' && tpPatch.downloadUrl.trim()
                                ? tpPatch.downloadUrl.trim()
                                : null) ||
                            casDownloadUrl ||
                            existingTenure.thirdPartyContract?.downloadUrl ||
                            null,
                        fileName:
                            payload.originalFilename ||
                            existingTenure.thirdPartyContract?.fileName ||
                            null,
                        originalBytes: payload.originalBytes,
                        optimizedBytes: payload.optimizedBytes,
                        savingsPct: payload.savingsPct,
                    };

                    const nextEffectiveExpiry = computeEffectiveLegalExpiryDate(
                        existingTenure.permitExpiryDate ?? projectData.sernageomin?.expiryDate ?? null,
                        resolvedEndDate
                    );

                    updatedTenureRecord = MiningTenureSchema.parse({
                        ...existingTenure,
                        tenureId: targetTenureId,
                        projectId,
                        tenantId: resourceTenantId,
                        exploitationTitleType: resolvedContractType,
                        thirdPartyContract: nextThirdPartyContract,
                        effectiveLegalExpiryDate: nextEffectiveExpiry,
                        updatedAt: nowIso,
                    });

                    projectTenurePatch.effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                        projectData.sernageomin?.expiryDate ?? null,
                        nextEffectiveExpiry
                    );
                }

                if (updatedTenureRecord) {
                    batch.set(
                        projectRef.collection('mining_tenures').doc(targetTenureId),
                        updatedTenureRecord,
                        { merge: true }
                    );
                    const ownershipSummary = buildOwnershipSummaryFromTenure(updatedTenureRecord);
                    if (ownershipSummary) {
                        projectTenurePatch.ownershipSummary = ownershipSummary;
                    }
                    projectTenurePatch.updatedAt = nowIso;
                }
            }

            // 3. Aplicar parche estructurado validado (SERNAGEOMIN / Padrón ENAMI / RegulatoryStage / Tenure / locationHints / extractedMedia / activateDraft) + regenerar `passiveModuleSnapshot`
            const isSernageominCategory =
                payload.documentCategory === 'RES_SERNAGEOMIN_DM' ||
                payload.documentCategory === 'RES_SERNAGEOMIN_PM';

            // Recuperar extracción previa en `pillar_extractions` para este CAS (si existe) para no perder `locationHints`/`extractedMedia`/`instrumentDigest`
            const hitlResolvedPillar = resolveCanonicalPillarForExtraction({
                documentCategory: payload.documentCategory,
                slotHint: payload.slotHint ?? null,
                documentSubtype: hitlTgrSubtype ?? null,
            });
            const priorExtractionId = `pext_${hitlResolvedPillar.toLowerCase()}_${payload.casSha256.toLowerCase().slice(0, 16)}`;
            const priorExtractionSnap = await projectRef
                .collection('pillar_extractions')
                .doc(priorExtractionId)
                .get()
                .catch(() => null);
            const priorExtractionData = priorExtractionSnap?.exists
                ? (priorExtractionSnap.data() as Record<string, any>)
                : null;

            const rawRootExtractedMedia: unknown[] = [
                ...(Array.isArray(rawBody.extractedMedia) ? rawBody.extractedMedia : []),
                ...(Array.isArray(patchObj.extractedMedia) ? patchObj.extractedMedia : []),
                ...(Array.isArray(validatedInstrumentDigest?.extractedMedia)
                    ? validatedInstrumentDigest.extractedMedia
                    : []),
                ...(Array.isArray(priorExtractionData?.extractedMedia)
                    ? priorExtractionData.extractedMedia
                    : []),
            ];
            const mergedExtractedMedia: ExtractedProjectMedia[] = [];
            const seenHitlMediaKeys = new Set<string>();
            for (const m of rawRootExtractedMedia) {
                const parsedM = ExtractedProjectMediaSchema.safeParse(m);
                if (!parsedM.success) continue;
                const k = `${parsedM.data.casSha256}_${parsedM.data.sourcePage}`;
                if (seenHitlMediaKeys.has(k)) continue;
                seenHitlMediaKeys.add(k);
                mergedExtractedMedia.push(parsedM.data);
                if (mergedExtractedMedia.length >= 40) break;
            }

            if (validatedInstrumentDigest && mergedExtractedMedia.length > 0) {
                validatedInstrumentDigest = InstrumentDigestSchema.parse({
                    ...validatedInstrumentDigest,
                    extractedMedia: mergedExtractedMedia,
                });
            }

            const rawDocLocationHints =
                rawBody.locationHints ??
                patchObj.locationHints ??
                priorExtractionData?.locationHints ??
                (Array.isArray(validatedInstrumentDigest?.concessionVerticesUtm) &&
                validatedInstrumentDigest.concessionVerticesUtm.length > 0
                    ? {
                          utmVertices: validatedInstrumentDigest.concessionVerticesUtm,
                          elevationM: validatedInstrumentDigest.elevationM ?? null,
                          region: projectData.region || undefined,
                          commune:
                              validatedInstrumentDigest.siteCommuneDeclared ||
                              projectData.commune ||
                              undefined,
                      }
                    : null);

            const canBackfillGeoFromDoc =
                (projectData.geoFix === null ||
                    projectData.geoFix === undefined ||
                    String(projectData.locationPrecision || '').toUpperCase() === 'COMMUNE_CENTROID' ||
                    String(projectData.locationPrecision || '').toUpperCase() === 'NONE') &&
                LOCATION_HINT_DOC_CATEGORIES.has(payload.documentCategory);
            const resolvedHintLocation = canBackfillGeoFromDoc
                ? resolveExactGeoFixFromLocationHints(rawDocLocationHints, projectData.region)
                : null;

            const shouldActivateDraft =
                rawBody.activateDraft === true || patchObj.activateDraft === true;

            const rawClosureResDate =
                normalizeIsoDateOnly(
                    (validatedSernageominPatch as any)?.closurePlanResolutionDate ??
                        (patchObj.sernageomin as any)?.closurePlanResolutionDate ??
                        validatedInstrumentDigest?.closurePlanResolutionDate ??
                        (patchObj as any).closurePlanResolutionDate ??
                        rawBody.closurePlanResolutionDate
                ) ?? null;
            const rawClosureExpiryDate =
                normalizeIsoDateOnly(
                    (validatedSernageominPatch as any)?.closurePlanExpiryDate ??
                        (patchObj.sernageomin as any)?.closurePlanExpiryDate ??
                        validatedInstrumentDigest?.closurePlanExpiryDate ??
                        (patchObj as any).closurePlanExpiryDate ??
                        rawBody.closurePlanExpiryDate
                ) ?? null;
            const rawClosureUsefulLifeRaw =
                (validatedSernageominPatch as any)?.closurePlanUsefulLifeYears ??
                (patchObj.sernageomin as any)?.closurePlanUsefulLifeYears ??
                validatedInstrumentDigest?.closurePlanUsefulLifeYears ??
                (patchObj as any).closurePlanUsefulLifeYears ??
                rawBody.closurePlanUsefulLifeYears;
            const rawClosureUsefulLife =
                typeof rawClosureUsefulLifeRaw === 'number' &&
                Number.isFinite(rawClosureUsefulLifeRaw) &&
                rawClosureUsefulLifeRaw > 0
                    ? rawClosureUsefulLifeRaw
                    : null;

            const hasClosurePatchFields = Boolean(
                rawClosureResDate || rawClosureExpiryDate || rawClosureUsefulLife !== null
            );

            if (
                validatedSernageominPatch ||
                validatedEnamiPatch ||
                isEnamiCategory ||
                validatedNextRegulatoryStage ||
                validatedInstrumentDigest ||
                isSernageominCategory ||
                resolvedHintLocation ||
                mergedExtractedMedia.length > 0 ||
                hasClosurePatchFields ||
                shouldActivateDraft ||
                Object.keys(projectTenurePatch).length > 0
            ) {
                const projectUpdate: Record<string, any> = {
                    ...projectTenurePatch,
                    ...(shouldActivateDraft ? { lifecycleState: 'ACTIVE' } : {}),
                    updatedAt: nowIso,
                };
                let nextSernageomin = projectData.sernageomin || {};
                if (
                    validatedSernageominPatch ||
                    isSernageominCategory ||
                    validatedInstrumentDigest ||
                    hasClosurePatchFields
                ) {
                    const sernMergedRaw: Record<string, any> = {
                        ...(projectData.sernageomin || {}),
                        ...(validatedSernageominPatch || {}),
                        ...(validatedInstrumentDigest?.resolutionNumber &&
                        !validatedSernageominPatch?.resolutionNumber
                            ? { resolutionNumber: validatedInstrumentDigest.resolutionNumber }
                            : {}),
                        ...(validatedInstrumentDigest?.resolutionDate &&
                        !validatedSernageominPatch?.resolutionDate
                            ? { resolutionDate: validatedInstrumentDigest.resolutionDate }
                            : {}),
                        ...(validatedInstrumentDigest?.expiryDate &&
                        !validatedSernageominPatch?.expiryDate
                            ? { expiryDate: validatedInstrumentDigest.expiryDate }
                            : {}),
                        ...(validatedInstrumentDigest?.authorizedMonthlyTpm !== undefined &&
                        validatedInstrumentDigest?.authorizedMonthlyTpm !== null &&
                        validatedSernageominPatch?.authorizedMonthlyTpm === undefined
                            ? { authorizedMonthlyTpm: validatedInstrumentDigest.authorizedMonthlyTpm }
                            : {}),
                        ...(validatedInstrumentDigest?.closurePlanResolution &&
                        !validatedSernageominPatch?.closurePlanResolution
                            ? { closurePlanResolution: validatedInstrumentDigest.closurePlanResolution }
                            : {}),
                        ...(rawClosureResDate ? { closurePlanResolutionDate: rawClosureResDate } : {}),
                        ...(rawClosureUsefulLife !== null
                            ? { closurePlanUsefulLifeYears: rawClosureUsefulLife }
                            : {}),
                        ...(rawClosureExpiryDate ? { closurePlanExpiryDate: rawClosureExpiryDate } : {}),
                        ...(validatedInstrumentDigest?.closurePlanType &&
                        (!validatedSernageominPatch?.closurePlanType ||
                            validatedSernageominPatch.closurePlanType === 'PENDING')
                            ? { closurePlanType: validatedInstrumentDigest.closurePlanType }
                            : {}),
                        ...(validatedInstrumentDigest?.rcaNumber &&
                        !validatedSernageominPatch?.rcaNumber
                            ? { rcaNumber: validatedInstrumentDigest.rcaNumber }
                            : {}),
                        ...(validatedInstrumentDigest?.art21NoticeDate &&
                        !validatedSernageominPatch?.art21NoticeDate
                            ? { art21NoticeDate: validatedInstrumentDigest.art21NoticeDate }
                            : {}),
                        ...(isSernageominCategory
                            ? {
                                  resolutionCasSha256:
                                      validatedSernageominPatch?.resolutionCasSha256 ||
                                      payload.casSha256,
                              }
                            : {}),
                    };

                    const derivedExpiry = deriveInstrumentExpiryDate({
                        explicitExpiryDate: sernMergedRaw.expiryDate,
                        resolutionDate: sernMergedRaw.resolutionDate,
                        notificationDate:
                            (rawBody.approvedStructuredPatch?.sernageomin as any)?.notificationDate ??
                            (rawBody.approvedStructuredPatch?.instrumentDigest as any)
                                ?.notificationDate ??
                            null,
                        usefulLifeYears:
                            validatedInstrumentDigest?.usefulLifeYears ??
                            (rawBody.approvedStructuredPatch?.sernageomin as any)?.usefulLifeYears ??
                            null,
                        rawText:
                            validatedInstrumentDigest?.executiveSummary ||
                            approvedFacts.map((f) => `${f.label}: ${f.value}`).join('\n') ||
                            null,
                    });

                    const derivedClosureExpiry =
                        sernMergedRaw.closurePlanExpiryDate ||
                        sernMergedRaw.closurePlanResolutionDate ||
                        sernMergedRaw.closurePlanUsefulLifeYears
                            ? deriveInstrumentExpiryDate({
                                  explicitExpiryDate: sernMergedRaw.closurePlanExpiryDate ?? null,
                                  resolutionDate:
                                      sernMergedRaw.closurePlanResolutionDate ??
                                      sernMergedRaw.resolutionDate ??
                                      null,
                                  usefulLifeYears:
                                      sernMergedRaw.closurePlanUsefulLifeYears ?? null,
                              }).expiryDate
                            : null;

                    nextSernageomin = {
                        ...sernMergedRaw,
                        ...(derivedExpiry.expiryDate ? { expiryDate: derivedExpiry.expiryDate } : {}),
                        ...(derivedClosureExpiry
                            ? { closurePlanExpiryDate: derivedClosureExpiry }
                            : {}),
                    };
                    projectUpdate.sernageomin = nextSernageomin;
                    if (nextSernageomin.expiryDate || derivedClosureExpiry) {
                        const instOrClosure = computeEffectiveLegalExpiryDate(
                            nextSernageomin.expiryDate ?? null,
                            derivedClosureExpiry
                        );
                        projectUpdate.effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
                            instOrClosure,
                            projectTenurePatch.effectiveLegalExpiryDate ??
                                projectData.effectiveLegalExpiryDate ??
                                null
                        );
                    }
                    if (validatedInstrumentDigest) {
                        validatedInstrumentDigest = InstrumentDigestSchema.parse({
                            ...validatedInstrumentDigest,
                            expiryDate:
                                validatedInstrumentDigest.expiryDate ?? derivedExpiry.expiryDate,
                            expiryBasis:
                                validatedInstrumentDigest.expiryDate &&
                                validatedInstrumentDigest.expiryBasis &&
                                validatedInstrumentDigest.expiryBasis !== 'UNVERIFIED'
                                    ? validatedInstrumentDigest.expiryBasis
                                    : derivedExpiry.expiryBasis,
                            ...(rawClosureResDate && !validatedInstrumentDigest.closurePlanResolutionDate
                                ? { closurePlanResolutionDate: rawClosureResDate }
                                : {}),
                            ...(rawClosureUsefulLife !== null &&
                            validatedInstrumentDigest.closurePlanUsefulLifeYears === undefined
                                ? { closurePlanUsefulLifeYears: rawClosureUsefulLife }
                                : {}),
                            ...(derivedClosureExpiry && !validatedInstrumentDigest.closurePlanExpiryDate
                                ? { closurePlanExpiryDate: derivedClosureExpiry }
                                : {}),
                        });
                    }
                }
                if (validatedNextRegulatoryStage) {
                    projectUpdate.regulatoryStage = validatedNextRegulatoryStage;
                }
                if (validatedInstrumentDigest) {
                    projectUpdate.instrumentDigest = validatedInstrumentDigest;
                    if (validatedInstrumentDigest.projectCode && !projectData.projectCode) {
                        projectUpdate.projectCode = validatedInstrumentDigest.projectCode;
                    }
                    if (
                        Array.isArray(validatedInstrumentDigest.mineralTargets) &&
                        validatedInstrumentDigest.mineralTargets.length > 0 &&
                        (!Array.isArray(projectData.mineralTargets) ||
                            projectData.mineralTargets.length === 0)
                    ) {
                        projectUpdate.mineralTargets = validatedInstrumentDigest.mineralTargets;
                    }
                    if (
                        !projectData.coverMediaUrl &&
                        validatedInstrumentDigest.extractedMedia?.[0]?.downloadUrl
                    ) {
                        projectUpdate.coverMediaUrl =
                            validatedInstrumentDigest.extractedMedia[0].downloadUrl;
                    }
                } else if (mergedExtractedMedia.length > 0 && projectData.instrumentDigest) {
                    projectUpdate.instrumentDigest = {
                        ...projectData.instrumentDigest,
                        extractedMedia: mergedExtractedMedia,
                    };
                    if (!projectData.coverMediaUrl && mergedExtractedMedia[0]?.downloadUrl) {
                        projectUpdate.coverMediaUrl = mergedExtractedMedia[0].downloadUrl;
                    }
                }
                if (isEnamiCategory) {
                    projectUpdate.enamiPadron = mergeEnamiPadronStatus({
                        existing: projectData.enamiPadron,
                        patch: validatedEnamiPatch,
                        docCategory: payload.documentCategory as EnamiPadronDocumentCategory,
                        casSha256: payload.casSha256,
                        originalFilename: payload.originalFilename,
                        originalBytes: payload.originalBytes,
                        optimizedBytes: payload.optimizedBytes,
                        savingsPct: payload.savingsPct,
                        nowIso,
                    });
                } else if (validatedEnamiPatch) {
                    projectUpdate.enamiPadron = {
                        ...(projectData.enamiPadron || {}),
                        ...validatedEnamiPatch,
                        enrolled: true,
                        padronCasSha256: validatedEnamiPatch.padronCasSha256 || payload.casSha256,
                    };
                }
                if (resolvedHintLocation) {
                    projectUpdate.geoFix = resolvedHintLocation.geoFix;
                    projectUpdate.utmFormatted = resolvedHintLocation.geoFix.utm.formatted;
                    projectUpdate.hasLocation = true;
                    projectUpdate.hasExactLocation = true;
                    projectUpdate.locationPrecision = 'EXACT_UTM';
                    if (resolvedHintLocation.elevationM !== undefined && resolvedHintLocation.elevationM !== null) {
                        projectUpdate.elevationM = resolvedHintLocation.elevationM;
                        projectUpdate.hipobariaDs594Active = resolvedHintLocation.elevationM >= 3000;
                    }
                    if (resolvedHintLocation.commune && !String(projectData.commune || '').trim()) {
                        projectUpdate.commune = resolvedHintLocation.commune;
                    }
                    if (resolvedHintLocation.region && !String(projectData.region || '').trim()) {
                        projectUpdate.region = resolvedHintLocation.region;
                    }
                    batch.delete(projectRef.collection('geo_intelligence').doc('current'));
                }
                const nextRegulatoryStage = (validatedNextRegulatoryStage ||
                    projectData.regulatoryStage ||
                    'DESIGN_NO_EXPLOITATION') as any;
                if (
                    validatedSernageominPatch ||
                    validatedNextRegulatoryStage ||
                    validatedInstrumentDigest ||
                    isSernageominCategory
                ) {
                    projectUpdate.instrumentSummary = buildInstrumentSummaryFromProject({
                        regulatoryStage: nextRegulatoryStage,
                        designTargetInstrument: projectData.designTargetInstrument ?? null,
                        sernageomin: nextSernageomin,
                        instrumentDigest: validatedInstrumentDigest ?? projectData.instrumentDigest ?? null,
                    });
                }
                projectUpdate.passiveModuleSnapshot = buildPassiveModuleSnapshot({
                    projectId,
                    tenantId: resourceTenantId,
                    projectName: String(projectData.projectName || projectId),
                    operationalStatus: projectData.operationalStatus || 'ACTIVE',
                    regulatoryStage: nextRegulatoryStage,
                    sernageomin: nextSernageomin,
                    primaryManagerUid: projectData.primaryManagerUid,
                    actingManagerUid: projectData.actingManagerUid,
                    effectiveManagerUid: projectData.effectiveManagerUid,
                    assignedMemberIds: projectData.assignedMemberIds,
                });
                batch.set(projectRef, projectUpdate, { merge: true });
            }

            // 3b. Persistir registro canónico inmutable en `project_profiles/{projectId}/pillar_extractions/{docId}`
            const mergedStructuredForPillar: Record<string, any> = {
                ...(priorExtractionData?.structuredProposal &&
                typeof priorExtractionData.structuredProposal === 'object'
                    ? priorExtractionData.structuredProposal
                    : {}),
                ...(patchObj.tenure ? { tenure: patchObj.tenure } : {}),
                ...(patchObj.tgrPatent ? { tgrPatent: patchObj.tgrPatent } : {}),
                ...(patchObj.cdv ? { cdv: patchObj.cdv } : {}),
                ...(patchObj.thirdPartyContract ? { thirdPartyContract: patchObj.thirdPartyContract } : {}),
                ...(validatedSernageominPatch
                    ? { sernageomin: validatedSernageominPatch }
                    : patchObj.sernageomin
                    ? { sernageomin: patchObj.sernageomin }
                    : {}),
                ...(validatedEnamiPatch
                    ? { enamiPadron: validatedEnamiPatch }
                    : patchObj.enamiPadron
                    ? { enamiPadron: patchObj.enamiPadron }
                    : {}),
            };
            const hitlPillarExtractionDoc = buildPillarExtractionFirestoreDoc({
                extractionId: docId,
                tenantId: resourceTenantId,
                projectId,
                pillar: hitlResolvedPillar,
                documentCategory: payload.documentCategory,
                slotHint: payload.slotHint ?? priorExtractionData?.slotHint ?? null,
                documentSubtype: hitlTgrSubtype ?? priorExtractionData?.documentSubtype ?? null,
                casSha256: payload.casSha256,
                rawInputSha256:
                    registryEntry?.rawInputSha256 ?? priorExtractionData?.rawInputSha256 ?? null,
                originalFilename:
                    payload.originalFilename ||
                    priorExtractionData?.originalFilename ||
                    registryEntry?.originalFilename ||
                    null,
                extractorVersion: 'v4.0-hitl',
                extractedAtIso: nowIso,
                structuredProposal: mergedStructuredForPillar,
                instrumentDigest:
                    validatedInstrumentDigest ?? priorExtractionData?.instrumentDigest ?? null,
                locationHints: rawDocLocationHints,
                geoCandidates: Array.isArray(rawBody.geoCandidates)
                    ? rawBody.geoCandidates
                    : priorExtractionData?.geoCandidates,
                deadlines: approvedDeadlines,
                criticalFacts: approvedFacts,
                privateEconomicFacts,
                extractedMedia: mergedExtractedMedia,
                executiveSummary:
                    (typeof rawBody.executiveSummary === 'string' && rawBody.executiveSummary.trim()
                        ? rawBody.executiveSummary.trim()
                        : null) ??
                    validatedInstrumentDigest?.executiveSummary ??
                    (typeof patchObj.executiveSummary === 'string' ? patchObj.executiveSummary : null) ??
                    priorExtractionData?.executiveSummary ??
                    null,
            });
            batch.set(
                projectRef.collection('pillar_extractions').doc(docId),
                hitlPillarExtractionDoc,
                { merge: false }
            );

            // 4. Registrar cada hito temporal aprobado (`extractedDeadlines[]`) en `compliance_alerts`
            const createdAlertIds: string[] = [];
            for (let i = 0; i < approvedDeadlines.length; i++) {
                const dl = approvedDeadlines[i];
                const dueMs = Date.parse(`${dl.dueDate.slice(0, 10)}T00:00:00.000Z`);
                const daysRemaining = Number.isFinite(dueMs)
                    ? Math.floor((dueMs - nowMs) / (24 * 60 * 60 * 1000))
                    : 0;
                const dlSourceKey = committedDigestId || docId;
                const dlSuffixHash = crypto
                    .createHash('sha256')
                    .update(`${dlSourceKey}|${dl.deadlineId || ''}|${dl.label}|${dl.dueDate}|${i}`)
                    .digest('hex')
                    .slice(0, 12);
                const alertId = `dl_${dlSourceKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}_${i + 1}_${dlSuffixHash}`;
                const alertRecord = ComplianceAlertSchema.parse({
                    alertId,
                    tenantId: resourceTenantId,
                    projectId,
                    category: 'BUYER_CONTRACT_DEADLINE',
                    ruleCode: daysRemaining <= 15 ? 'OFFTAKE_DEADLINE_CRITICAL' : 'OFFTAKE_DEADLINE_UPCOMING',
                    severity: daysRemaining <= 15 ? 'CRITICAL' : 'ATTENTION',
                    title: `${dl.label} (${dl.consequence})`,
                    dueDate: dl.dueDate.slice(0, 10),
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef: `${committedDigestId ? `commercial_offtake_digests/${committedDigestId}` : `legal_documents/${docId}`}#p${dl.sourcePage}`,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
                batch.set(projectRef.collection('compliance_alerts').doc(alertId), alertRecord, {
                    merge: true,
                });
                createdAlertIds.push(alertId);
            }

            await batch.commit();

            // Consolidación atómica P1..P7 -> P8 + reconciliación determinista de alertas
            const consolidationResult = await ProjectConsolidationEngine.consolidateProject(
                db,
                resourceTenantId,
                projectId
            ).catch(() => null);
            const alertsResult =
                consolidationResult?.reconciliation ??
                (await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                    db,
                    resourceTenantId,
                    projectId
                ).catch(() => null));

            const freshProjectSnapAfterCommit = await projectRef.get().catch(() => null);
            const freshProjectAfterCommit = freshProjectSnapAfterCommit?.exists
                ? enrichProjectListRecord({
                      projectId,
                      ...(freshProjectSnapAfterCommit.data() || {}),
                  })
                : undefined;

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_DOCUMENT_HITL_COMMITTED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}/legal_documents/${docId}`,
                details: {
                    projectId,
                    documentId: docId,
                    digestId: committedDigestId,
                    tenureId: updatedTenureRecord?.tenureId ?? null,
                    documentCategory: payload.documentCategory,
                    slotHint: payload.slotHint ?? null,
                    activateDraft: shouldActivateDraft,
                    casSha256: payload.casSha256,
                    originalBytes: payload.originalBytes,
                    optimizedBytes: payload.optimizedBytes,
                    savingsPct: payload.savingsPct,
                    approvedFactsCount: approvedFacts.length,
                    registeredDeadlinesCount: createdAlertIds.length,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            const resolvedGeoOut =
                freshProjectAfterCommit?.geoFix ?? resolvedHintLocation?.geoFix ?? undefined;

            return res.status(200).json({
                success: true,
                documentId: docId,
                digestId: committedDigestId,
                ...(freshProjectAfterCommit ? { project: freshProjectAfterCommit } : {}),
                tenure: updatedTenureRecord,
                registeredAlertIds: createdAlertIds,
                alertsSummary: alertsResult?.alertsSummary ?? null,
                offtakeSummary: alertsResult?.offtakeSummary ?? consolidationResult?.offtakeSummary ?? null,
                enamiSummary: alertsResult?.enamiSummary ?? consolidationResult?.enamiSummary ?? null,
                buyersSummary: alertsResult?.buyersSummary ?? consolidationResult?.buyersSummary ?? null,
                operationalEligibility:
                    alertsResult?.alertsSummary?.operationalEligibility ??
                    freshProjectAfterCommit?.operationalEligibility ??
                    null,
                ...(consolidationResult?.fieldProvenance
                    ? {
                          fieldProvenance: normalizeFieldProvenanceMap(
                              consolidationResult.fieldProvenance
                          ),
                      }
                    : {}),
                ...(resolvedGeoOut ? { geoFix: resolvedGeoOut } : {}),
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error confirmando hechos documentales.',
            });
        }
    }
);

// ═══════════════════════════════════════════════════════════════════════════════
// 5. ASIGNACIÓN ATÓMICA 1:N GERENTE OPERATIVO TITULAR / SUPLENTE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * POST /api/b2b/projects/:projectId/assign-manager
 */
b2bProjectsRouter.post(
    '/projects/:projectId/assign-manager',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const parsed = AssignProjectManagerSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Payload de asignación de gerente operativo inválido.',
                    details: parsed.error.format(),
                });
            }

            const { primaryManagerUid, actingManagerUid, actingValidUntil, reason, stepUpProof } =
                parsed.data;

            if (actingManagerUid && !actingValidUntil) {
                return res.status(400).json({
                    error: 'Al designar un gerente suplente (`actingManagerUid`) es obligatorio definir `actingValidUntil`.',
                    code: 'ACTING_VALID_UNTIL_REQUIRED',
                });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnapPre = await projectRef.get();
            if (!projectSnapPre.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const preProjectData = projectSnapPre.data() || {};
            const resourceTenantId = String(preProjectData.tenantId || '').trim() || ctx.tenantId;
            if (
                resourceTenantId !== ctx.tenantId &&
                !ctx.isSuperAdmin &&
                !ctx.isDevRoot
            ) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const membersCol = db.collection('accounts').doc(resourceTenantId).collection('members');

            // Validar membresía y segregación antes de consumir Step-Up OTP
            const [primarySnapPre, actingSnapPre] = await Promise.all([
                membersCol.doc(primaryManagerUid).get(),
                actingManagerUid ? membersCol.doc(actingManagerUid).get() : Promise.resolve(null),
            ]);

            if (!primarySnapPre.exists) {
                return res.status(404).json({
                    error: 'El Gerente Operativo titular especificado no es miembro activo de la cuenta.',
                    code: 'MANAGER_MEMBER_NOT_FOUND',
                });
            }
            const primaryMemberPre = primarySnapPre.data() || {};
            const primaryStatusPre = String(primaryMemberPre.status || 'ACTIVE').trim().toUpperCase();
            if (
                primaryStatusPre === 'SUSPENDED' ||
                primaryStatusPre === 'REVOKED' ||
                primaryStatusPre === 'INACTIVE' ||
                primaryStatusPre === 'DELETED'
            ) {
                return res.status(403).json({
                    error: 'El Gerente Operativo titular especificado se encuentra inactivo o suspendido.',
                    code: 'MANAGER_MEMBER_INACTIVE',
                });
            }
            if (
                ctx.operationalTopology === 'MULTI_SITE_SEGREGATED' &&
                String(primaryMemberPre.b2bScope || '').toUpperCase() === 'CONTRACTUAL_ADMIN'
            ) {
                return res.status(409).json({
                    error: 'En modalidad MULTI_SITE_SEGREGATED un CONTRACTUAL_ADMIN no puede ser asignado como Gerente Operativo.',
                    code: 'MULTI_SITE_SEGREGATION_VIOLATION',
                });
            }

            if (actingManagerUid && (!actingSnapPre || !actingSnapPre.exists)) {
                return res.status(404).json({
                    error: 'El Gerente Operativo suplente especificado no es miembro activo de la cuenta.',
                    code: 'ACTING_MANAGER_NOT_FOUND',
                });
            }
            if (actingManagerUid && actingSnapPre?.exists) {
                const actingStatusPre = String(actingSnapPre.data()?.status || 'ACTIVE').trim().toUpperCase();
                if (
                    actingStatusPre === 'SUSPENDED' ||
                    actingStatusPre === 'REVOKED' ||
                    actingStatusPre === 'INACTIVE' ||
                    actingStatusPre === 'DELETED'
                ) {
                    return res.status(403).json({
                        error: 'El Gerente Operativo suplente especificado se encuentra inactivo o suspendido.',
                        code: 'ACTING_MANAGER_INACTIVE',
                    });
                }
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
                actionType: 'MANAGER_ASSIGN',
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
            const assignmentId = `asgn_${crypto.randomBytes(6).toString('hex')}`;
            const effectiveManagerUid = resolveEffectiveManagerUid({
                primaryManagerUid,
                actingManagerUid: actingManagerUid ?? null,
                actingValidUntil: actingValidUntil ?? null,
            });

            await db.runTransaction(async (tx) => {
                const pSnap = await tx.get(projectRef);
                const pData = pSnap.data() || {};
                const prevPrimary = String(pData.primaryManagerUid || '').trim();
                const prevActing = String(pData.actingManagerUid || '').trim();

                const affectedUids = Array.from(
                    new Set(
                        [prevPrimary, prevActing, primaryManagerUid, actingManagerUid || ''].filter(Boolean)
                    )
                );

                const memberSnaps = new Map<string, FirebaseFirestore.DocumentSnapshot>();
                const userSnaps = new Map<string, FirebaseFirestore.DocumentSnapshot>();
                for (const mUid of affectedUids) {
                    const [mSnap, uSnap] = await Promise.all([
                        tx.get(membersCol.doc(mUid)),
                        tx.get(db.collection('users').doc(mUid)),
                    ]);
                    memberSnaps.set(mUid, mSnap);
                    userSnaps.set(mUid, uSnap);
                }

                const newActiveManagers = new Set(
                    [primaryManagerUid, actingManagerUid || ''].filter(Boolean)
                );
                const prevMembers = Array.isArray(pData.assignedMemberIds)
                    ? (pData.assignedMemberIds as string[])
                    : [];
                const nextAssignedMembers = Array.from(
                    new Set([
                        ...prevMembers.filter(
                            (u) => (u !== prevPrimary && u !== prevActing) || newActiveManagers.has(u)
                        ),
                        ...Array.from(newActiveManagers),
                    ])
                );

                const updatedPassiveSnapshot = buildPassiveModuleSnapshot({
                    projectId,
                    tenantId: resourceTenantId,
                    projectName: String(pData.projectName || projectId),
                    operationalStatus: pData.operationalStatus || 'ACTIVE',
                    regulatoryStage: pData.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                    sernageomin: pData.sernageomin,
                    primaryManagerUid,
                    actingManagerUid: actingManagerUid ?? null,
                    effectiveManagerUid,
                    assignedMemberIds: nextAssignedMembers,
                });

                tx.set(
                    projectRef,
                    {
                        primaryManagerUid,
                        actingManagerUid: actingManagerUid ?? null,
                        actingValidUntil: actingManagerUid ? actingValidUntil ?? null : null,
                        effectiveManagerUid,
                        assignedMemberIds: nextAssignedMembers,
                        passiveModuleSnapshot: updatedPassiveSnapshot,
                        updatedAt: nowIso,
                    },
                    { merge: true }
                );

                // Historial inmutable `manager_assignments`
                tx.set(projectRef.collection('manager_assignments').doc(assignmentId), {
                    assignmentId,
                    projectId,
                    tenantId: resourceTenantId,
                    previousPrimaryManagerUid: prevPrimary || null,
                    previousActingManagerUid: prevActing || null,
                    primaryManagerUid,
                    actingManagerUid: actingManagerUid ?? null,
                    actingValidUntil: actingManagerUid ? actingValidUntil ?? null : null,
                    effectiveManagerUid,
                    reason: reason || '',
                    assignedByUid: ctx.uid,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    createdAt: nowIso,
                });

                // Actualizar `assignedProjectIds` atómicamente en `accounts/{id}/members/{uid}` y `users/{uid}.memberships[]`
                for (const mUid of affectedUids) {
                    const mSnap = memberSnaps.get(mUid);
                    const uSnap = userSnaps.get(mUid);
                    const mData = mSnap?.exists ? mSnap.data() || {} : {};
                    const currentIds = Array.isArray(mData.assignedProjectIds)
                        ? mData.assignedProjectIds.map((id: unknown) => String(id))
                        : [];

                    let nextIds: string[];
                    if (newActiveManagers.has(mUid)) {
                        nextIds = Array.from(new Set([...currentIds, projectId]));
                    } else {
                        nextIds = currentIds.filter((id: string) => id !== projectId);
                    }

                    if (mSnap?.exists) {
                        tx.set(
                            membersCol.doc(mUid),
                            {
                                assignedProjectIds: nextIds,
                                updatedAt: nowIso,
                            },
                            { merge: true }
                        );
                    }

                    if (uSnap?.exists) {
                        const uData = uSnap.data() || {};
                        const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                        const updatedMemberships = memberships.map((m: any) => {
                            if (m?.accountId !== resourceTenantId) return m;
                            const uPrev = Array.isArray(m?.assignedProjectIds)
                                ? m.assignedProjectIds.map((id: unknown) => String(id))
                                : [];
                            const uNext = newActiveManagers.has(mUid)
                                ? Array.from(new Set([...uPrev, projectId]))
                                : uPrev.filter((id: string) => id !== projectId);
                            return {
                                ...m,
                                assignedProjectIds: mSnap?.exists ? nextIds : uNext,
                                updatedAt: Date.now(),
                            };
                        });
                        tx.update(db.collection('users').doc(mUid), {
                            memberships: updatedMemberships,
                            updatedAt: Date.now(),
                        });
                    }
                }
            });

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_PROJECT_MANAGER_ASSIGNED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    assignmentId,
                    primaryManagerUid,
                    actingManagerUid: actingManagerUid ?? null,
                    actingValidUntil: actingValidUntil ?? null,
                    effectiveManagerUid,
                    reason: reason || '',
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                assignmentId,
                projectId,
                primaryManagerUid,
                actingManagerUid: actingManagerUid ?? null,
                actingValidUntil: actingManagerUid ? actingValidUntil ?? null : null,
                effectiveManagerUid,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({ error: err?.message || 'Error asignando gerente operativo.' });
        }
    }
);

// ═══════════════════════════════════════════════════════════════════════════════
// 6. EXPEDIENTE CRUZADO ENAMI (`enami-readiness`) Y ALERTAS DE CUMPLIMIENTO
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/b2b/projects/:projectId/enami-readiness
 */
b2bProjectsRouter.get(
    '/projects/:projectId/enami-readiness',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }
            if (!canAccessProject(ctx, projectId, projectData)) {
                return res.status(403).json({ error: 'Acceso denegado a esta faena.' });
            }

            const [tenuresSnap, legalDocsSnap, kycSnap, resAccSnap] = await Promise.all([
                projectRef.collection('mining_tenures').limit(100).get(),
                projectRef.collection('legal_documents').limit(100).get(),
                db.collection('accounts').doc(resourceTenantId).collection('legal_private').doc('kyc').get(),
                resourceTenantId !== ctx.tenantId
                    ? db.collection('accounts').doc(resourceTenantId).get().catch(() => null)
                    : Promise.resolve(null),
            ]);

            const nowMs = Date.now();
            const nowYear = new Date(nowMs).getUTCFullYear();
            const tenures = tenuresSnap.docs.map((d) => d.data() as Record<string, any>);
            const legalDocs = legalDocsSnap.docs.map((d) => d.data() as Record<string, any>);
            const kycData = kycSnap.exists ? kycSnap.data() || {} : null;
            const resAccountData = resAccSnap?.exists ? resAccSnap.data() || {} : ctx.accountData;
            const cleanTax = (v?: string | null) => String(v || '').replace(/[\s.-]/g, '').toUpperCase();
            const accountTaxClean = cleanTax(resAccountData.taxId || resAccountData.rut);

            const items: EnamiReadinessItem[] = [];

            // 1. CDV < 90 días
            const cdvDates = tenures
                .map((t) => ({
                    issueDate: String(t.cdvIssueDate || '').slice(0, 10),
                    casSha256: t.cdvCasSha256 || null,
                    ms: Date.parse(`${String(t.cdvIssueDate || '').slice(0, 10)}T00:00:00.000Z`),
                }))
                .filter((x) => Number.isFinite(x.ms))
                .sort((a, b) => b.ms - a.ms);

            if (cdvDates.length === 0) {
                items.push({
                    key: 'CDV_UNDER_90D',
                    required: true,
                    ready: false,
                    severity: 'CRITICAL',
                    statusCode: 'MISSING',
                    casSha256: null,
                    expiryDate: null,
                    detail: 'Sin Certificado de Dominio Vigente (CDV) registrado en pertenencias.',
                });
            } else {
                const latestCdv = cdvDates[0];
                const ageDays = Math.floor((nowMs - latestCdv.ms) / (24 * 60 * 60 * 1000));
                const expiryIso = new Date(latestCdv.ms + 90 * 24 * 60 * 60 * 1000)
                    .toISOString()
                    .slice(0, 10);
                const ready = ageDays < 90;
                items.push({
                    key: 'CDV_UNDER_90D',
                    required: true,
                    ready,
                    severity: !ready ? 'CRITICAL' : ageDays >= 75 ? 'ATTENTION' : 'NOMINAL',
                    statusCode: !ready ? 'EXPIRED_OVER_90D' : ageDays >= 75 ? 'EXPIRING_75D' : 'VALID',
                    casSha256: ctx.canAdminB2B ? latestCdv.casSha256 : null,
                    expiryDate: expiryIso,
                    detail: ready
                        ? `CDV vigente (${ageDays} días de antigüedad; límite ENAMI 90 días).`
                        : `CDV excede límite ENAMI (${ageDays} días > 90 días).`,
                });
            }

            // 2. Patente Minera TGR (últimos 2 años)
            const paidYearsSet = new Set<number>();
            for (const t of tenures) {
                if (Array.isArray(t.tgrPatentPaidYears)) {
                    for (const y of t.tgrPatentPaidYears) {
                        const num = Number(y);
                        if (Number.isInteger(num)) paidYearsSet.add(num);
                    }
                }
            }
            const tgrDoc = legalDocs.find((d) => d.documentCategory === 'PATENTE_TGR');
            const hasLast2Years =
                (paidYearsSet.has(nowYear) && paidYearsSet.has(nowYear - 1)) ||
                (paidYearsSet.has(nowYear - 1) && paidYearsSet.has(nowYear - 2) && new Date(nowMs).getUTCMonth() < 3);
            items.push({
                key: 'TGR_PATENT_2Y',
                required: true,
                ready: hasLast2Years,
                severity: hasLast2Years ? 'NOMINAL' : 'CRITICAL',
                statusCode: hasLast2Years ? 'VALID' : 'INCOMPLETE',
                casSha256: ctx.canAdminB2B ? tgrDoc?.casSha256 || null : null,
                expiryDate: `${nowYear}-03-31`,
                detail: hasLast2Years
                    ? `Patente TGR acreditada (${Array.from(paidYearsSet).sort().join(', ')}).`
                    : `Falta acreditar pago Patente Minera TGR de los últimos 2 años.`,
            });

            // 3. Resolución SERNAGEOMIN vigente
            const stage = String(projectData.regulatoryStage || 'DESIGN_NO_EXPLOITATION');
            const sernExp = String(projectData.sernageomin?.expiryDate || '').slice(0, 10) || null;
            const sernExpMs = sernExp ? Date.parse(`${sernExp}T23:59:59.999Z`) : null;
            const sernReady =
                stage !== 'DESIGN_NO_EXPLOITATION' &&
                (sernExpMs === null || (Number.isFinite(sernExpMs) && sernExpMs >= nowMs));
            items.push({
                key: 'SERNAGEOMIN_RESOLUTION',
                required: true,
                ready: sernReady,
                severity: sernReady ? 'NOMINAL' : 'CRITICAL',
                statusCode:
                    stage === 'DESIGN_NO_EXPLOITATION'
                        ? 'DESIGN_ONLY'
                        : sernReady
                        ? 'VALID'
                        : 'EXPIRED',
                casSha256: ctx.canAdminB2B ? projectData.sernageomin?.resolutionCasSha256 || null : null,
                expiryDate: sernExp,
                detail: sernReady
                    ? `Resolución SERNAGEOMIN vigente (${stage}).`
                    : `Requiere Resolución SERNAGEOMIN vigente (estado actual: ${stage}).`,
            });

            // 4. Contrato de Arrendamiento / Tercero (solo si dueño CDV !== RUT B2B o título !== OWNED)
            const thirdPartyTenures = tenures.filter(
                (t) =>
                    String(t.exploitationTitleType || 'OWNED') !== 'OWNED' ||
                    (accountTaxClean &&
                        cleanTax(t.registeredOwnerTaxId) &&
                        cleanTax(t.registeredOwnerTaxId) !== accountTaxClean)
            );
            if (thirdPartyTenures.length === 0) {
                items.push({
                    key: 'THIRD_PARTY_CONTRACT',
                    required: false,
                    ready: true,
                    severity: 'NOMINAL',
                    statusCode: 'NOT_REQUIRED_OWNED',
                    casSha256: null,
                    expiryDate: null,
                    detail: 'Pertenencias de dominio propio de la empresa B2B.',
                });
            } else {
                const contractsValid = thirdPartyTenures.every((t) => {
                    const end = String(t.thirdPartyContract?.endDate || '').slice(0, 10);
                    const endMs = end ? Date.parse(`${end}T23:59:59.999Z`) : NaN;
                    return Number.isFinite(endMs) && endMs >= nowMs;
                });
                const earliestEnd = thirdPartyTenures.reduce<string | null>(
                    (acc, t) => computeEffectiveLegalExpiryDate(acc, t.thirdPartyContract?.endDate ?? null),
                    null
                );
                items.push({
                    key: 'THIRD_PARTY_CONTRACT',
                    required: true,
                    ready: contractsValid,
                    severity: contractsValid ? 'NOMINAL' : 'CRITICAL',
                    statusCode: contractsValid ? 'VALID' : 'MISSING_OR_EXPIRED',
                    casSha256: ctx.canAdminB2B
                        ? thirdPartyTenures[0]?.thirdPartyContract?.contractCasSha256 || null
                        : null,
                    expiryDate: earliestEnd,
                    detail: contractsValid
                        ? `Título de explotación por terceros vigente hasta ${earliestEnd}.`
                        : 'Falta contrato de arrendamiento/explotación vigente para pertenencia de tercero.',
                });
            }

            // 5. Vigencia Sociedad y Poderes (KYC Nivel 1)
            const rep = kycData?.legalRepresentative;
            const powerIssueIso = String(rep?.powerIssueDate || '').slice(0, 10) || null;
            const powerMs = powerIssueIso ? Date.parse(`${powerIssueIso}T00:00:00.000Z`) : NaN;
            const powerAgeDays = Number.isFinite(powerMs)
                ? Math.floor((nowMs - powerMs) / (24 * 60 * 60 * 1000))
                : null;
            const isCbrExpired = rep?.powerRegistryType === 'CBR' && powerAgeDays !== null && powerAgeDays > 60;
            const kycPowersReady = Boolean(rep?.cveOrFolio && powerIssueIso && !isCbrExpired);
            items.push({
                key: 'CORPORATE_POWERS_KYC1',
                required: true,
                ready: kycPowersReady,
                severity: kycPowersReady ? 'NOMINAL' : 'CRITICAL',
                statusCode: !rep ? 'MISSING_KYC1' : isCbrExpired ? 'CBR_OVER_60D' : 'VALID',
                casSha256: ctx.canAdminB2B ? rep?.powerDocCasSha256 || null : null,
                expiryDate:
                    rep?.powerRegistryType === 'CBR' && Number.isFinite(powerMs)
                        ? new Date(powerMs + 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
                        : null,
                detail: kycPowersReady
                    ? `Poderes societarios acreditados (${rep.powerRegistryType}).`
                    : isCbrExpired
                    ? `Vigencia CBR excede 60 días (${powerAgeDays} días).`
                    : 'Pendiente acreditar vigencia societaria y poderes en KYC Nivel 1 (/b2b/empresa).',
            });

            // 6. Padrón Minero ENAMI activo
            const padron = projectData.enamiPadron || {};
            const padronExp = String(padron.expiryDate || '').slice(0, 10) || null;
            const padronExpMs = padronExp ? Date.parse(`${padronExp}T23:59:59.999Z`) : NaN;
            const padronReady = Boolean(padron.enrolled) && Number.isFinite(padronExpMs) && padronExpMs >= nowMs;
            const padronDaysLeft = Number.isFinite(padronExpMs)
                ? Math.floor((padronExpMs - nowMs) / (24 * 60 * 60 * 1000))
                : null;
            const enamiMonthlyTms =
                typeof padron.authorizedMonthlyTms === 'number' && Number.isFinite(padron.authorizedMonthlyTms)
                    ? padron.authorizedMonthlyTms
                    : null;
            const sernageominMonthlyTpm =
                typeof projectData.sernageomin?.authorizedMonthlyTpm === 'number' &&
                Number.isFinite(projectData.sernageomin.authorizedMonthlyTpm)
                    ? projectData.sernageomin.authorizedMonthlyTpm
                    : null;
            const quotaExceedsSernageomin = Boolean(
                enamiMonthlyTms !== null &&
                    sernageominMonthlyTpm !== null &&
                    sernageominMonthlyTpm > 0 &&
                    enamiMonthlyTms > sernageominMonthlyTpm
            );
            const coordsCertPre1983Attached = Boolean(padron.coordsCertPre1983Attached);
            const enabledPlants: string[] = Array.isArray(padron.enabledPlants)
                ? padron.enabledPlants
                : [];
            const authorizedTransporters: string[] = Array.isArray(padron.authorizedTransporters)
                ? padron.authorizedTransporters
                : [];
            const plantQuotas: unknown[] = Array.isArray(padron.plantQuotas)
                ? padron.plantQuotas
                : [];

            const padronDetailParts: string[] = [];
            if (padronReady) {
                padronDetailParts.push(
                    `Padrón ENAMI activo (${padron.padronNumber || 'EMPADRONADO'}, vence ${padronExp}).`
                );
            } else {
                padronDetailParts.push('Padrón Minero ENAMI no registrado o vencido.');
            }
            if (quotaExceedsSernageomin) {
                padronDetailParts.push(
                    `Cupo ENAMI (${enamiMonthlyTms} TMS/mes) excede capacidad SERNAGEOMIN (${sernageominMonthlyTpm} tpm).`
                );
            }
            if (!coordsCertPre1983Attached && padron.enrolled) {
                padronDetailParts.push('Certificado pre-1983 no adjunto.');
            }

            items.push({
                key: 'ENAMI_PADRON_ACTIVE',
                required: true,
                ready: padronReady && !quotaExceedsSernageomin,
                severity:
                    !padronReady || quotaExceedsSernageomin
                        ? 'CRITICAL'
                        : padronDaysLeft !== null && padronDaysLeft <= 30
                        ? 'ATTENTION'
                        : 'NOMINAL',
                statusCode: !padron.enrolled
                    ? 'NOT_ENROLLED'
                    : quotaExceedsSernageomin
                    ? 'QUOTA_EXCEEDS_SERNAGEOMIN'
                    : padronReady
                    ? 'ACTIVE'
                    : 'EXPIRED',
                casSha256: ctx.canAdminB2B ? padron.padronCasSha256 || null : null,
                expiryDate: padronExp,
                detail: padronDetailParts.join(' ').slice(0, 300),
            });

            const requiredItems = items.filter((i) => i.required);
            const readyCount = requiredItems.filter((i) => i.ready).length;

            const report = EnamiReadinessReportSchema.parse({
                projectId,
                tenantId: resourceTenantId,
                overallReady: readyCount === requiredItems.length,
                readyCount,
                requiredCount: requiredItems.length,
                items,
                evaluatedAt: new Date(nowMs).toISOString(),
            });

            return res.status(200).json({
                success: true,
                report,
                quotaVsSernageomin: {
                    enamiMonthlyTms,
                    sernageominMonthlyTpm,
                    exceedsCapacity: quotaExceedsSernageomin,
                },
                coordsCertPre1983Attached,
                enabledPlants,
                authorizedTransporters,
                plantQuotas,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error evaluando expediente cruzado ENAMI.',
            });
        }
    }
);

/**
 * GET /api/b2b/compliance/alerts
 */
b2bProjectsRouter.get('/compliance/alerts', async (req: B2BScopedRequest, res: Response) => {
    try {
        const ctx = req.b2bContext!;
        const filterProjectId = String(req.query.projectId || '').trim();
        const filterStatus = String(req.query.status || '').trim().toUpperCase();
        const filterSeverity = String(req.query.severity || '').trim().toUpperCase();

        const projectsSnap = await db
            .collection('project_profiles')
            .where('tenantId', '==', ctx.tenantId)
            .get();

        const authorizedProjects = projectsSnap.docs.filter((doc) => {
            if (filterProjectId && doc.id !== filterProjectId) return false;
            return canAccessProject(ctx, doc.id, doc.data() || {});
        });

        const alertArrays = await Promise.all(
            authorizedProjects.map(async (doc) => {
                const snap = await doc.ref.collection('compliance_alerts').limit(100).get();
                return snap.docs.map((a) => ({
                    alertId: a.id,
                    projectId: doc.id,
                    projectName: String(doc.data()?.projectName || ''),
                    ...(a.data() || {}),
                }));
            })
        );

        const severityOrder: Record<string, number> = { CRITICAL: 0, ATTENTION: 1, NOMINAL: 2 };
        const alerts = alertArrays
            .flat()
            .filter((a: any) => {
                if (filterStatus && String(a.status || 'OPEN').toUpperCase() !== filterStatus) {
                    return false;
                }
                if (filterSeverity && String(a.severity || '').toUpperCase() !== filterSeverity) {
                    return false;
                }
                return true;
            })
            .sort((a: any, b: any) => {
                const sa = severityOrder[String(a.severity || 'NOMINAL')] ?? 3;
                const sb = severityOrder[String(b.severity || 'NOMINAL')] ?? 3;
                if (sa !== sb) return sa - sb;
                return Number(a.daysRemaining ?? 9999) - Number(b.daysRemaining ?? 9999);
            });

        return res.status(200).json({
            success: true,
            count: alerts.length,
            alerts,
        });
    } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Error consultando alertas de cumplimiento.' });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
// 7. SECCIÓN UBICACIÓN — INTELIGENCIA TERRITORIAL, KMZ CAS Y EXPORTACIÓN KMZ
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/b2b/projects/:projectId/location/intelligence
 * Lee caché determinista de 30 días en `project_profiles/{projectId}/geo_intelligence/current`
 * o computa on-demand si existen coordenadas / KMZ / comuna. Soporta `?refresh=1`.
 */
b2bProjectsRouter.get(
    '/projects/:projectId/location/intelligence',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }
            if (!canAccessProject(ctx, projectId, projectData)) {
                return res.status(403).json({
                    error: 'Acceso denegado: la faena no está asignada a este usuario.',
                    code: 'PROJECT_ACCESS_DENIED',
                });
            }

            const forceRefresh =
                String(req.query.refresh || req.query.forceRefresh || '').trim() === '1' ||
                String(req.query.refresh || req.query.forceRefresh || '')
                    .trim()
                    .toLowerCase() === 'true';

            const geoFix = projectData.geoFix || null;
            const kmzAsset = (projectData.kmzAsset || null) as KmzGeometrySummary | null;
            const utmQuery = String(req.query.utm || '').trim() || geoFix?.utm?.formatted || null;
            const latNum = typeof geoFix?.lat === 'number' ? geoFix.lat : null;
            const lngNum = typeof geoFix?.lng === 'number' ? geoFix.lng : null;

            const prevHipobaria = Boolean(projectData.hipobariaDs594Active);
            const intelligence = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                projectId,
                tenantId: resourceTenantId,
                lat: latNum,
                lng: lngNum,
                altitudeM: typeof geoFix?.altitudeM === 'number' ? geoFix.altitudeM : projectData.elevationM ?? null,
                utmCoordinate: utmQuery,
                commune: projectData.commune || null,
                region: projectData.region || null,
                datum: geoFix?.utm?.datum || 'SIRGAS-Chile',
                kmzCentroid: kmzAsset?.centroid ?? null,
                kmzAsset,
                forceRefresh,
            });

            if (!intelligence) {
                return res.status(200).json({
                    success: true,
                    hasLocation: false,
                    intelligence: null,
                });
            }

            if (intelligence.hipobariaDs594Active !== prevHipobaria) {
                await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                    db,
                    resourceTenantId,
                    projectId
                ).catch(() => null);
            }

            const isExactIntel = intelligence.precision !== 'COMMUNE_CENTROID';
            return res.status(200).json({
                success: true,
                hasLocation: isExactIntel,
                hasExactLocation: isExactIntel,
                intelligence,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error calculando inteligencia territorial de la faena.',
            });
        }
    }
);

/**
 * PATCH /api/b2b/projects/:projectId/location
 * Actualiza georreferenciación exacta (UTM con datum chileno o WGS84) con Step-Up OTP + `"ACTUALIZAR"`,
 * invalida caché `geo_intelligence/current` y recalcula inteligencia territorial síncrona.
 */
b2bProjectsRouter.patch(
    '/projects/:projectId/location',
    requireContractualAdmin,
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const parsed = UpdateProjectLocationPayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Coordenadas o parámetros de ubicación inválidos.',
                    details: parsed.error.format(),
                });
            }

            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const payload = parsed.data;
            let lat: number;
            let lng: number;
            try {
                if (payload.mode === 'UTM') {
                    const converted = utmToWgs84WithDatum(
                        payload.eastingM!,
                        payload.northingM!,
                        payload.zone!,
                        payload.hemisphere || 'S',
                        payload.datum || 'SIRGAS_CHILE'
                    );
                    lat = converted.lat;
                    lng = converted.lng;
                } else {
                    lat = payload.lat!;
                    lng = payload.lng!;
                }
            } catch (coordErr: any) {
                return res.status(400).json({
                    error: coordErr?.message || 'No fue posible proyectar las coordenadas indicadas.',
                    code: 'INVALID_GEODETIC_COORDINATES',
                });
            }

            if (
                !Number.isFinite(lat) ||
                !Number.isFinite(lng) ||
                lat < -80 ||
                lat > 84 ||
                lng < -180 ||
                lng > 180
            ) {
                return res.status(400).json({
                    error: 'Las coordenadas resultantes están fuera del rango geodésico UTM válido (-80..84 lat).',
                    code: 'COORDINATES_OUT_OF_RANGE',
                });
            }

            const geoFix = buildCanonicalGeoFix({
                lat,
                lng,
                source: 'MANUAL_INPUT',
                ...(payload.altitudeM !== undefined ? { altitudeM: payload.altitudeM } : {}),
                ...(payload.mode === 'UTM' && payload.zone ? { forcedZone: payload.zone } : {}),
            });

            const hashCheck = computeCanonicalRequestStepUpHash(req);
            if (!hashCheck.ok) {
                return res.status(hashCheck.status).json({
                    error: hashCheck.error,
                    code: hashCheck.errorCode,
                });
            }

            const stepUpRes = await StepUpOtpService.consumeStepUpProof({
                stepUpProof: payload.stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'PROJECT_UPDATE',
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
            const manualPrecision = payload.mode === 'UTM' ? 'EXACT_UTM' : 'EXACT_GPS';
            const batch = db.batch();
            batch.set(
                projectRef,
                {
                    geoFix,
                    utmFormatted: geoFix.utm.formatted,
                    hasLocation: true,
                    hasExactLocation: true,
                    locationPrecision: manualPrecision,
                    updatedAt: nowIso,
                },
                { merge: true }
            );
            batch.delete(projectRef.collection('geo_intelligence').doc('current'));
            await batch.commit();

            const prevHipobaria = Boolean(projectData.hipobariaDs594Active);
            const kmzAsset = (projectData.kmzAsset || null) as KmzGeometrySummary | null;
            const intelligence = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                projectId,
                tenantId: resourceTenantId,
                lat: geoFix.lat,
                lng: geoFix.lng,
                altitudeM: geoFix.altitudeM ?? projectData.elevationM ?? null,
                utmCoordinate: geoFix.utm.formatted,
                datum: 'SIRGAS-Chile',
                geoFixSource: 'MANUAL_INPUT',
                commune: projectData.commune || null,
                region: projectData.region || null,
                kmzCentroid: kmzAsset?.centroid ?? null,
                kmzAsset,
                forceRefresh: true,
            });

            if (intelligence && intelligence.hipobariaDs594Active !== prevHipobaria) {
                await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                    db,
                    resourceTenantId,
                    projectId
                ).catch(() => null);
            }

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_PROJECT_LOCATION_UPDATED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    mode: payload.mode,
                    datum: payload.datum,
                    lat: geoFix.lat,
                    lng: geoFix.lng,
                    utmFormatted: geoFix.utm.formatted,
                    stepUpChallengeId: stepUpRes.stepUpChallengeId,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                geoFix,
                intelligence,
                stepUpChallengeId: stepUpRes.stepUpChallengeId,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error actualizando ubicación de la faena.',
            });
        }
    }
);

/**
 * POST /api/b2b/projects/:projectId/location/kmz
 * Ingesta multipart (o vía CAS) de `.kmz`/`.kml` anti-XXE -> GeoJSON optimizado en CAS `TENANT_PRIVATE`
 * + actualización de centroide/coordenadas + recálculo de `site_geo_intelligence` + `AuditLedger`.
 */
b2bProjectsRouter.post(
    '/projects/:projectId/location/kmz',
    requireContractualAdmin,
    mutationRateLimiter,
    kmzUpload.single('file'),
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }

            const uploadedFile = (req as Request & { file?: Express.Multer.File }).file;
            let rawBuffer: Buffer | null = null;
            let fileName = 'faena.kmz';

            if (uploadedFile && Buffer.isBuffer(uploadedFile.buffer) && uploadedFile.buffer.length > 0) {
                rawBuffer = uploadedFile.buffer;
                fileName = String(uploadedFile.originalname || 'faena.kmz').slice(0, 240);
            } else if (typeof req.body?.casSha256 === 'string' && /^[a-f0-9]{64}$/i.test(req.body.casSha256.trim())) {
                const sha = req.body.casSha256.trim().toLowerCase();
                const entry = await CasStorageService.resolveRegistryEntryBySha256(sha, {
                    scope: 'TENANT_PRIVATE',
                    tenantId: resourceTenantId,
                });
                if (!entry) {
                    return res.status(404).json({ error: 'Archivo KMZ no encontrado.', code: 'FILE_NOT_FOUND' });
                }
                const blob = await CasStorageService.readCasBlob(entry.storagePath, {
                    scope: 'TENANT_PRIVATE',
                    tenantId: resourceTenantId,
                });
                if (!blob?.buffer?.length) {
                    return res.status(404).json({ error: 'Binario KMZ no disponible.' });
                }
                rawBuffer = blob.buffer;
                fileName = String(req.body.fileName || entry.originalFilename || 'faena.kmz').slice(0, 240);
            }

            if (!rawBuffer) {
                return res.status(400).json({
                    error: 'Debe adjuntar un archivo .kmz o .kml válido en el campo multipart "file".',
                    code: 'KMZ_FILE_REQUIRED',
                });
            }

            let parsedKmz;
            try {
                parsedKmz = parseKmzOrKmlBuffer(rawBuffer);
            } catch (parseErr: any) {
                return res.status(400).json({
                    error: parseErr?.message || 'Archivo KMZ/KML inválido o bloqueado por seguridad anti-XXE.',
                    code: 'KMZ_PARSE_FAILED',
                });
            }

            // Persistir versión optimizada única (GeoJSON liviano comprimido / validado) en CAS `TENANT_PRIVATE`
            const optimizedBuf = parsedKmz.optimizedGeoJsonBuffer;
            const sha256 = MediaDigestorServer.computeSha256Hex(optimizedBuf);
            const originalBytes = Math.max(rawBuffer.length, parsedKmz.originalBytes);
            const optimizedBytes = optimizedBuf.length;
            const savingsRatio =
                originalBytes > 0
                    ? Math.max(0, Number(((originalBytes - optimizedBytes) / originalBytes).toFixed(4)))
                    : 0;
            const savingsPct = Number((savingsRatio * 100).toFixed(1));

            const casDescriptor = await CasStorageService.persistDigestedBinary(
                {
                    buffer: optimizedBuf,
                    sha256,
                    mimeType: 'application/geo+json',
                    extension: 'geojson',
                    profile: 'SPATIAL_SESSION_BUNDLE',
                    originalBytes,
                    optimizedBytes,
                    savingsRatio,
                    savingsPct,
                },
                {
                    scope: 'TENANT_PRIVATE',
                    tenantId: resourceTenantId,
                    actorUid: ctx.uid,
                    originalFilename: fileName,
                    clientOriginalBytes: originalBytes,
                    accessTier: 'PROJECT_SCOPED',
                    projectId,
                    enablePerceptualDedup: false,
                }
            );

            const kmzAsset = KmzGeometrySummarySchema.parse({
                casSha256: casDescriptor.sha256,
                downloadUrl: casDescriptor.downloadUrl,
                fileName,
                originalBytes: casDescriptor.originalBytes,
                optimizedBytes: casDescriptor.optimizedBytes,
                savingsPct: casDescriptor.savingsPct ?? savingsPct,
                featureCount: parsedKmz.featureCount,
                bbox: parsedKmz.bbox,
                centroid: parsedKmz.centroid,
                geoJson: parsedKmz.geoJson,
            });

            const nowIso = new Date().toISOString();
            const projectPatch: Record<string, any> = {
                kmzAsset,
                hasLocation: true,
                hasExactLocation: true,
                locationPrecision: 'EXACT_KMZ',
                updatedAt: nowIso,
            };

            let nextGeoFix = projectData.geoFix || null;
            if (parsedKmz.centroid) {
                try {
                    nextGeoFix = buildCanonicalGeoFix({
                        lat: parsedKmz.centroid.lat,
                        lng: parsedKmz.centroid.lng,
                        altitudeM: projectData.geoFix?.altitudeM ?? projectData.elevationM ?? null,
                        source: 'MANUAL_INPUT',
                    });
                    projectPatch.geoFix = nextGeoFix;
                } catch {
                    // Mantener geoFix anterior si el centroide está fuera de rango UTM
                }
            }

            await projectRef.set(projectPatch, { merge: true });

            const intelligence = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                projectId,
                tenantId: resourceTenantId,
                lat: nextGeoFix?.lat ?? parsedKmz.centroid?.lat ?? null,
                lng: nextGeoFix?.lng ?? parsedKmz.centroid?.lng ?? null,
                altitudeM: nextGeoFix?.altitudeM ?? projectData.elevationM ?? null,
                commune: projectData.commune || null,
                region: projectData.region || null,
                kmzCentroid: parsedKmz.centroid,
                kmzAsset,
                forceRefresh: true,
            });

            await MiningComplianceAlertsEngine.reconcileProjectAlerts(
                db,
                resourceTenantId,
                projectId
            ).catch(() => null);

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_PROJECT_KMZ_UPLOADED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}`,
                details: {
                    projectId,
                    fileName,
                    casSha256: kmzAsset.casSha256,
                    originalBytes: kmzAsset.originalBytes,
                    optimizedBytes: kmzAsset.optimizedBytes,
                    savingsPct: kmzAsset.savingsPct,
                    featureCount: kmzAsset.featureCount,
                    channel: 'WEB',
                },
                ipAddress: extractClientIp(req),
            });

            return res.status(200).json({
                success: true,
                kmzAsset,
                intelligence,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error procesando archivo KMZ/KML de la faena.',
            });
        }
    }
);

/**
 * GET /api/b2b/projects/:projectId/location/kmz/export
 * Genera y descarga un `.kmz` completo con polígono/pin de faena, puntos críticos y rutas trazadas.
 */
b2bProjectsRouter.get(
    '/projects/:projectId/location/kmz/export',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }
            if (!canAccessProject(ctx, projectId, projectData)) {
                return res.status(403).json({
                    error: 'Acceso denegado: la faena no está asignada a este usuario.',
                    code: 'PROJECT_ACCESS_DENIED',
                });
            }

            const geoFix = projectData.geoFix || null;
            const kmzAsset = (projectData.kmzAsset || null) as KmzGeometrySummary | null;

            const resolvedPreCheck = await resolveSiteCoordinates({
                lat: typeof geoFix?.lat === 'number' ? geoFix.lat : null,
                lng: typeof geoFix?.lng === 'number' ? geoFix.lng : null,
                altitudeM:
                    typeof geoFix?.altitudeM === 'number'
                        ? geoFix.altitudeM
                        : projectData.elevationM ?? null,
                utmCoordinate: geoFix?.utm?.formatted || null,
                geoFixSource: projectData.locationPrecision || geoFix?.source || null,
                commune: projectData.commune || null,
                region: projectData.region || null,
                kmzCentroid: kmzAsset?.centroid ?? null,
            });
            if (!resolvedPreCheck) {
                return res.status(404).json({
                    error: 'La faena no cuenta con coordenadas geográficas para exportar archivo KMZ.',
                    code: 'LOCATION_NOT_AVAILABLE',
                });
            }
            if (resolvedPreCheck.precision === 'COMMUNE_CENTROID') {
                return res.status(409).json({
                    error: 'Ingrese coordenadas exactas UTM/GPS o KMZ para exportar.',
                    code: 'EXACT_COORDINATES_REQUIRED',
                });
            }

            const intelligence = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
                projectId,
                tenantId: resourceTenantId,
                lat: typeof geoFix?.lat === 'number' ? geoFix.lat : null,
                lng: typeof geoFix?.lng === 'number' ? geoFix.lng : null,
                altitudeM: typeof geoFix?.altitudeM === 'number' ? geoFix.altitudeM : projectData.elevationM ?? null,
                geoFixSource: projectData.locationPrecision || geoFix?.source || null,
                commune: projectData.commune || null,
                region: projectData.region || null,
                kmzCentroid: kmzAsset?.centroid ?? null,
                kmzAsset,
                forceRefresh: false,
            });

            if (!intelligence) {
                return res.status(404).json({
                    error: 'La faena no cuenta con coordenadas geográficas para exportar archivo KMZ.',
                    code: 'LOCATION_NOT_AVAILABLE',
                });
            }
            if (intelligence.precision === 'COMMUNE_CENTROID' || intelligence.hasExactLocation === false) {
                return res.status(409).json({
                    error: 'Ingrese coordenadas exactas UTM/GPS o KMZ para exportar.',
                    code: 'EXACT_COORDINATES_REQUIRED',
                });
            }

            const gisFeaturesSnap = await projectRef
                .collection('gis_features')
                .orderBy('createdAtIso', 'desc')
                .limit(200)
                .get()
                .catch(() => null);
            const gisFeatures: SiteGisFeature[] = [];
            if (gisFeaturesSnap && !gisFeaturesSnap.empty) {
                for (const d of gisFeaturesSnap.docs) {
                    const parsedFeature = SiteGisFeatureSchema.safeParse({
                        id: d.id,
                        ...(d.data() || {}),
                    });
                    if (parsedFeature.success) {
                        gisFeatures.push(parsedFeature.data);
                    }
                }
            }

            const kmzBuffer = generateSiteKmzBuffer({
                projectName: String(projectData.projectName || projectId),
                projectId,
                utmFormatted: intelligence.utmFormatted,
                elevationM: intelligence.elevationM,
                coordinates: intelligence.coordinates,
                kmzGeoJson: kmzAsset?.geoJson ?? intelligence.kmzAsset?.geoJson ?? null,
                criticalPois: intelligence.criticalPois,
                gisFeatures,
            });

            const safeSlug =
                String(projectData.projectName || projectId)
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '')
                    .replace(/[^a-zA-Z0-9_-]+/g, '_')
                    .replace(/^_+|_+$/g, '')
                    .slice(0, 60) || projectId;

            res.setHeader('Content-Type', 'application/vnd.google-earth.kmz');
            res.setHeader('Content-Disposition', `attachment; filename="minreport_${safeSlug}.kmz"`);
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('Content-Length', String(kmzBuffer.length));
            return res.status(200).send(kmzBuffer);
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error generando exportación KMZ de la faena.',
            });
        }
    }
);

// ═══════════════════════════════════════════════════════════════════════════════
// CAPAS OPERACIONALES GIS DE FAENA (`gis_features`) — CRUD MULTI-TENANT
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/b2b/projects/:projectId/location/gis-features
 */
b2bProjectsRouter.get(
    '/projects/:projectId/location/gis-features',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }
            if (!canAccessProject(ctx, projectId, projectData)) {
                return res.status(403).json({
                    error: 'Acceso denegado: la faena no está asignada a este usuario.',
                    code: 'PROJECT_ACCESS_DENIED',
                });
            }

            const snap = await projectRef
                .collection('gis_features')
                .orderBy('createdAtIso', 'desc')
                .limit(200)
                .get();

            const features: SiteGisFeature[] = [];
            for (const doc of snap.docs) {
                const parsed = SiteGisFeatureSchema.safeParse({
                    id: doc.id,
                    ...(doc.data() || {}),
                });
                if (parsed.success) {
                    features.push(parsed.data);
                }
            }

            return res.status(200).json({
                ok: true,
                projectId,
                features,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error leyendo capas operacionales de la faena.',
            });
        }
    }
);

/**
 * POST /api/b2b/projects/:projectId/location/gis-features
 */
b2bProjectsRouter.post(
    '/projects/:projectId/location/gis-features',
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }
            if (!canMutateOperationalGis(ctx, projectId, projectData)) {
                return res.status(403).json({
                    error: 'Acceso restringido: no posee permisos para crear capas operacionales.',
                    code: 'GIS_MUTATION_FORBIDDEN',
                });
            }

            const parsed = CreateSiteGisFeaturePayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Datos de capa operacional inválidos.',
                    code: 'INVALID_GIS_FEATURE_PAYLOAD',
                });
            }
            const payload = parsed.data;

            if (payload.kind === 'POLYGON' && payload.vertices.length < 3) {
                return res.status(400).json({
                    error: 'Un polígono requiere al menos 3 vértices.',
                    code: 'POLYGON_MIN_VERTICES',
                });
            }
            if (
                (payload.kind === 'FREE_TRACK' || payload.kind === 'ROAD_ROUTE') &&
                payload.vertices.length < 2
            ) {
                return res.status(400).json({
                    error: 'Un trazado o ruta requiere al menos 2 vértices.',
                    code: 'ROUTE_MIN_VERTICES',
                });
            }
            if (payload.kind === 'BLAST_RADIUS' && !(typeof payload.radiusM === 'number' && payload.radiusM > 0)) {
                return res.status(400).json({
                    error: 'Un radio de tronadura requiere un radio válido mayor a 0 metros.',
                    code: 'BLAST_RADIUS_REQUIRED',
                });
            }

            const critical = isCriticalSiteGisFeature(payload.kind, payload.category ?? null);
            if (critical) {
                if (payload.confirmationKeyword !== 'ACTUALIZAR' || !payload.stepUpProof) {
                    return res.status(403).json({
                        error: 'Esta capa operacional requiere verificación adicional y confirmación ACTUALIZAR.',
                        code: 'GIS_CRITICAL_STEPUP_REQUIRED',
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
                    stepUpProof: payload.stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'GIS_FEATURE_CRITICAL',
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
            }

            const measured = normalizeAndMeasureGisFeature({
                kind: payload.kind,
                vertices: payload.vertices,
                radiusM: payload.radiusM ?? null,
                encodedPolyline: payload.encodedPolyline ?? null,
                clientMetrics: payload.metrics ?? null,
            });

            const featureId = `gis_${crypto.randomBytes(9).toString('hex')}`;
            const nowIso = new Date().toISOString();

            const feature = SiteGisFeatureSchema.parse({
                id: featureId,
                projectId,
                tenantId: resourceTenantId,
                kind: payload.kind,
                name: payload.name,
                category: payload.category ?? null,
                radiusM: payload.kind === 'BLAST_RADIUS' ? payload.radiusM ?? null : null,
                vertices: measured.vertices,
                encodedPolyline: payload.encodedPolyline ?? null,
                metrics: measured.metrics,
                gradeAlert: measured.gradeAlert,
                rampCriticalAlert: measured.rampCriticalAlert,
                slopeAlert: measured.slopeAlert,
                notes: payload.notes ?? null,
                source: payload.source,
                createdByUid: ctx.uid,
                createdByRole: ctx.b2bScope || (ctx.canAdminB2B ? 'ADMIN' : undefined),
                createdAtIso: nowIso,
                updatedAtIso: nowIso,
            });

            await projectRef.collection('gis_features').doc(featureId).set(feature);

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_PROJECT_GIS_FEATURE_CREATED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}/gis_features/${featureId}`,
                ipAddress: extractClientIp(req),
                details: {
                    projectId,
                    featureId,
                    kind: feature.kind,
                    category: feature.category ?? null,
                    critical,
                    epsg: measured.epsg,
                    vertexCount: feature.vertices.length,
                    metrics: summarizeGisMetricsForAudit(feature.metrics),
                    source: feature.source,
                    channel: 'WEB',
                },
            });

            return res.status(201).json({
                ok: true,
                feature,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error guardando capa operacional.',
            });
        }
    }
);

/**
 * PATCH /api/b2b/projects/:projectId/location/gis-features/:featureId
 */
b2bProjectsRouter.patch(
    '/projects/:projectId/location/gis-features/:featureId',
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const featureId = String(req.params.featureId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }
            if (!canMutateOperationalGis(ctx, projectId, projectData)) {
                return res.status(403).json({
                    error: 'Acceso restringido: no posee permisos para actualizar capas operacionales.',
                    code: 'GIS_MUTATION_FORBIDDEN',
                });
            }

            const featureRef = projectRef.collection('gis_features').doc(featureId);
            const existingSnap = await featureRef.get();
            if (!existingSnap.exists) {
                return res.status(404).json({ error: 'Capa operacional no encontrada.' });
            }
            const existingParsed = SiteGisFeatureSchema.safeParse({
                id: existingSnap.id,
                ...(existingSnap.data() || {}),
            });
            if (!existingParsed.success) {
                return res.status(409).json({ error: 'Registro de capa operacional inconsistente.' });
            }
            const existing = existingParsed.data;

            const parsed = UpdateSiteGisFeaturePayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Datos de actualización de capa operacional inválidos.',
                    code: 'INVALID_GIS_FEATURE_PAYLOAD',
                });
            }
            const patch = parsed.data;

            const nextCategory = patch.category !== undefined ? patch.category : existing.category ?? null;
            const critical =
                isCriticalSiteGisFeature(existing.kind, existing.category ?? null) ||
                isCriticalSiteGisFeature(existing.kind, nextCategory);

            if (critical) {
                if (patch.confirmationKeyword !== 'ACTUALIZAR' || !patch.stepUpProof) {
                    return res.status(403).json({
                        error: 'Esta modificación requiere verificación adicional y confirmación ACTUALIZAR.',
                        code: 'GIS_CRITICAL_STEPUP_REQUIRED',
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
                    stepUpProof: patch.stepUpProof,
                    uid: ctx.uid,
                    email: ctx.email,
                    tenantId: ctx.tenantId,
                    actionType: 'GIS_FEATURE_CRITICAL',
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
            }

            const nextVertices = patch.vertices ?? existing.vertices;
            const nextRadiusM = patch.radiusM !== undefined ? patch.radiusM : existing.radiusM ?? null;
            const nextEncodedPolyline =
                patch.encodedPolyline !== undefined
                    ? patch.encodedPolyline
                    : existing.encodedPolyline ?? null;

            if (existing.kind === 'POLYGON' && nextVertices.length < 3) {
                return res.status(400).json({
                    error: 'Un polígono requiere al menos 3 vértices.',
                    code: 'POLYGON_MIN_VERTICES',
                });
            }
            if (
                (existing.kind === 'FREE_TRACK' || existing.kind === 'ROAD_ROUTE') &&
                nextVertices.length < 2
            ) {
                return res.status(400).json({
                    error: 'Un trazado o ruta requiere al menos 2 vértices.',
                    code: 'ROUTE_MIN_VERTICES',
                });
            }
            if (existing.kind === 'BLAST_RADIUS' && !(typeof nextRadiusM === 'number' && nextRadiusM > 0)) {
                return res.status(400).json({
                    error: 'Un radio de tronadura requiere un radio válido mayor a 0 metros.',
                    code: 'BLAST_RADIUS_REQUIRED',
                });
            }

            const measured = normalizeAndMeasureGisFeature({
                kind: existing.kind,
                vertices: nextVertices,
                radiusM: nextRadiusM,
                encodedPolyline: nextEncodedPolyline,
                clientMetrics: {
                    ...existing.metrics,
                    ...(patch.metrics || {}),
                },
            });

            const updatedFeature = SiteGisFeatureSchema.parse({
                ...existing,
                name: patch.name ?? existing.name,
                category: nextCategory,
                radiusM: existing.kind === 'BLAST_RADIUS' ? nextRadiusM : null,
                vertices: measured.vertices,
                encodedPolyline: nextEncodedPolyline,
                metrics: measured.metrics,
                gradeAlert: measured.gradeAlert,
                rampCriticalAlert: measured.rampCriticalAlert,
                slopeAlert: measured.slopeAlert,
                notes: patch.notes !== undefined ? patch.notes : existing.notes ?? null,
                source: patch.source ?? existing.source,
                updatedAtIso: new Date().toISOString(),
            });

            await featureRef.set(updatedFeature);

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_PROJECT_GIS_FEATURE_UPDATED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}/gis_features/${featureId}`,
                ipAddress: extractClientIp(req),
                details: {
                    projectId,
                    featureId,
                    kind: updatedFeature.kind,
                    category: updatedFeature.category ?? null,
                    critical,
                    epsg: measured.epsg,
                    vertexCount: updatedFeature.vertices.length,
                    metrics: summarizeGisMetricsForAudit(updatedFeature.metrics),
                    source: updatedFeature.source,
                    channel: 'WEB',
                },
            });

            return res.status(200).json({
                ok: true,
                feature: updatedFeature,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error actualizando capa operacional.',
            });
        }
    }
);

/**
 * DELETE /api/b2b/projects/:projectId/location/gis-features/:featureId
 */
b2bProjectsRouter.delete(
    '/projects/:projectId/location/gis-features/:featureId',
    mutationRateLimiter,
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const ctx = req.b2bContext!;
            const projectId = String(req.params.projectId || '').trim();
            const featureId = String(req.params.featureId || '').trim();
            const projectRef = db.collection('project_profiles').doc(projectId);
            const projectSnap = await projectRef.get();
            if (!projectSnap.exists) {
                return res.status(404).json({ error: 'Proyecto minero no encontrado.' });
            }
            const projectData = projectSnap.data() || {};
            const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
            if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
                return res.status(403).json({ error: 'Acceso denegado.' });
            }
            if (!canMutateOperationalGis(ctx, projectId, projectData)) {
                return res.status(403).json({
                    error: 'Acceso restringido: no posee permisos para eliminar capas operacionales.',
                    code: 'GIS_MUTATION_FORBIDDEN',
                });
            }

            const featureRef = projectRef.collection('gis_features').doc(featureId);
            const existingSnap = await featureRef.get();
            if (!existingSnap.exists) {
                return res.status(404).json({ error: 'Capa operacional no encontrada.' });
            }
            const existingData = (existingSnap.data() || {}) as Record<string, any>;

            const parsed = DeleteSiteGisFeaturePayloadSchema.safeParse(req.body || {});
            if (!parsed.success) {
                return res.status(400).json({
                    error: 'Confirmación de eliminación inválida.',
                    code: 'INVALID_DELETE_PAYLOAD',
                });
            }
            const body = parsed.data;
            if (body.confirmationKeyword !== 'ACTUALIZAR' || !body.stepUpProof) {
                return res.status(403).json({
                    error: 'La eliminación de capas operacionales requiere verificación adicional y confirmación ACTUALIZAR.',
                    code: 'GIS_CRITICAL_STEPUP_REQUIRED',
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
                stepUpProof: body.stepUpProof,
                uid: ctx.uid,
                email: ctx.email,
                tenantId: ctx.tenantId,
                actionType: 'GIS_FEATURE_CRITICAL',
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

            let epsg: string | null = null;
            const firstVertex = Array.isArray(existingData.vertices) ? existingData.vertices[0] : null;
            if (
                firstVertex &&
                typeof firstVertex.lat === 'number' &&
                typeof firstVertex.lng === 'number' &&
                firstVertex.lat >= -80 &&
                firstVertex.lat <= 84
            ) {
                try {
                    epsg = wgs84ToUtm(firstVertex.lat, firstVertex.lng).epsg;
                } catch {
                    epsg = null;
                }
            }

            await featureRef.delete();

            await AuditLedger.record({
                tenantId: resourceTenantId,
                actorUid: ctx.uid,
                actorEmail: ctx.email,
                action: 'B2B_PROJECT_GIS_FEATURE_DELETED',
                module: 'b2b-core',
                targetEntity: `project_profiles/${projectId}/gis_features/${featureId}`,
                ipAddress: extractClientIp(req),
                details: {
                    projectId,
                    featureId,
                    kind: String(existingData.kind || ''),
                    category: existingData.category ?? null,
                    epsg,
                    metrics:
                        existingData.metrics && typeof existingData.metrics === 'object'
                            ? summarizeGisMetricsForAudit(existingData.metrics as SiteGisMetrics)
                            : {},
                    channel: 'WEB',
                },
            });

            return res.status(200).json({
                ok: true,
                deleted: true,
                featureId,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error eliminando capa operacional.',
            });
        }
    }
);

/**
 * Helper compartido para autorizar acceso multi-tenant + resolver coordenadas EXACTAS de faena.
 * Blindaje estricto COMMUNE_CENTROID: nunca consulta APIs externas ni escribe `environmental_history`
 * cuando no existen coordenadas exactas (`UTM`/`GPS`/`KMZ`).
 */
async function authorizeProjectEnvironmentalContext(
    req: B2BScopedRequest,
    res: Response,
    options: { blockExportWith409?: boolean } = {}
): Promise<{
    projectId: string;
    resourceTenantId: string;
    projectData: Record<string, any>;
    lat: number;
    lng: number;
    elevationM: number | null;
} | null> {
    const ctx = req.b2bContext!;
    const projectId = String(req.params.projectId || '').trim();
    const projectSnap = await db.collection('project_profiles').doc(projectId).get();
    if (!projectSnap.exists) {
        res.status(404).json({ error: 'Proyecto minero no encontrado.' });
        return null;
    }
    const projectData = projectSnap.data() || {};
    const resourceTenantId = String(projectData.tenantId || '').trim() || ctx.tenantId;
    if (resourceTenantId !== ctx.tenantId && !ctx.isSuperAdmin && !ctx.isDevRoot) {
        res.status(403).json({ error: 'Acceso denegado.' });
        return null;
    }
    if (!canAccessProject(ctx, projectId, projectData)) {
        res.status(403).json({
            error: 'Acceso denegado: la faena no está asignada a este usuario.',
            code: 'PROJECT_ACCESS_DENIED',
        });
        return null;
    }

    const geoFix = projectData.geoFix || null;
    const kmzAsset = (projectData.kmzAsset || null) as KmzGeometrySummary | null;
    const utmCoord = String(req.query.utm || '').trim() || geoFix?.utm?.formatted || null;
    const resolved = await resolveSiteCoordinates({
        lat: typeof geoFix?.lat === 'number' ? geoFix.lat : null,
        lng: typeof geoFix?.lng === 'number' ? geoFix.lng : null,
        altitudeM: typeof geoFix?.altitudeM === 'number' ? geoFix.altitudeM : projectData.elevationM ?? null,
        utmCoordinate: utmCoord,
        geoFixSource: projectData.locationPrecision || geoFix?.source || null,
        commune: projectData.commune || null,
        region: projectData.region || null,
        kmzCentroid: kmzAsset?.centroid ?? null,
    });
    if (!resolved || resolved.precision === 'COMMUNE_CENTROID') {
        if (options.blockExportWith409) {
            res.status(409).json({
                error: 'Ingrese coordenadas exactas UTM/GPS o KMZ para exportar.',
                code: 'EXACT_COORDINATES_REQUIRED',
            });
            return null;
        }
        res.status(200).json({
            success: true,
            hasLocation: false,
            hasExactLocation: false,
            reason: 'EXACT_COORDINATES_REQUIRED',
            snapshot: null,
            report: null,
            record: null,
            records: [],
            seismicEvents: [],
            stations: [],
        });
        return null;
    }

    const cachedGeo = await SiteGeoIntelligenceService.getCachedIntelligence(projectId).catch(
        () => null
    );
    const elevationM =
        typeof geoFix?.altitudeM === 'number'
            ? geoFix.altitudeM
            : typeof projectData.elevationM === 'number'
              ? projectData.elevationM
              : cachedGeo?.elevationM ?? null;

    return {
        projectId,
        resourceTenantId,
        projectData,
        lat: resolved.lat,
        lng: resolved.lng,
        elevationM,
    };
}

/**
 * GET /api/b2b/projects/:projectId/location/environmental
 * Retorna clima en vivo, pronóstico 24h + 7d, 4 compuertas DS 132/Ley 20.096,
 * calidad del aire (MP10/MP2.5), astronomía solar, sismología CSN/USGS y contexto RNVV/DGA.
 */
b2bProjectsRouter.get(
    '/projects/:projectId/location/environmental',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const locCtx = await authorizeProjectEnvironmentalContext(req, res);
            if (!locCtx) return;

            const forceRefresh =
                String(req.query.refresh || req.query.forceRefresh || '').trim() === '1' ||
                String(req.query.refresh || req.query.forceRefresh || '')
                    .trim()
                    .toLowerCase() === 'true';

            const snapshot = await SiteEnvironmentalOperationsService.getOperationalSnapshot({
                projectId: locCtx.projectId,
                tenantId: locCtx.resourceTenantId,
                lat: locCtx.lat,
                lng: locCtx.lng,
                elevationM: locCtx.elevationM,
                region: locCtx.projectData.region || null,
                commune: locCtx.projectData.commune || null,
                forceRefresh,
            });

            return res.status(200).json({
                success: true,
                hasLocation: true,
                snapshot,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error calculando telemetría ambiental y sísmica de la faena.',
            });
        }
    }
);

/**
 * GET /api/b2b/projects/:projectId/location/history
 * Lista la caja negra ambiental diaria persistida y los eventos sísmicos de la faena.
 */
b2bProjectsRouter.get(
    '/projects/:projectId/location/history',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const locCtx = await authorizeProjectEnvironmentalContext(req, res);
            if (!locCtx) return;

            const fromRaw = String(req.query.from || '').trim();
            const toRaw = String(req.query.to || '').trim();
            const limitRaw = Number(req.query.limit || 90);
            const from = /^\d{4}-\d{2}-\d{2}$/.test(fromRaw) ? fromRaw : undefined;
            const to = /^\d{4}-\d{2}-\d{2}$/.test(toRaw) ? toRaw : undefined;
            const limit = Number.isFinite(limitRaw) ? limitRaw : 90;

            const history = await SiteEnvironmentalOperationsService.listEnvironmentalHistory(
                locCtx.projectId,
                { from, to, limit }
            );

            return res.status(200).json({
                success: true,
                hasLocation: true,
                records: history.records,
                seismicEvents: history.seismicEvents,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error consultando historial ambiental de la faena.',
            });
        }
    }
);

/**
 * GET /api/b2b/projects/:projectId/location/history/date?date=YYYY-MM-DD
 * Consulta o reconstruye forensemente la ficha ambiental + sísmica para cualquier día.
 */
b2bProjectsRouter.get(
    '/projects/:projectId/location/history/date',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const dateIso = String(req.query.date || '').trim();
            if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso) || dateIso < '2000-01-01') {
                return res.status(400).json({
                    error: 'Debe indicar una fecha válida (?date=YYYY-MM-DD, desde 2000-01-01).',
                    code: 'INVALID_AUDIT_DATE',
                });
            }

            const locCtx = await authorizeProjectEnvironmentalContext(req, res);
            if (!locCtx) return;

            const result = await SiteEnvironmentalOperationsService.getOrBackfillDailyAuditRecord(
                {
                    projectId: locCtx.projectId,
                    tenantId: locCtx.resourceTenantId,
                    lat: locCtx.lat,
                    lng: locCtx.lng,
                    elevationM: locCtx.elevationM,
                    region: locCtx.projectData.region || null,
                    commune: locCtx.projectData.commune || null,
                },
                dateIso
            );

            return res.status(200).json({
                success: true,
                hasLocation: true,
                record: result?.record ?? null,
                seismicEvents: result?.seismicEvents ?? [],
            });
        } catch (err: any) {
            return res.status(400).json({
                error: err?.message || 'Error consultando fecha de auditoría ambiental.',
            });
        }
    }
);

/**
 * GET /api/b2b/projects/:projectId/location/history/export.csv
 * Exporta el historial ambiental encadenado SHA-256 en CSV auditable.
 */
b2bProjectsRouter.get(
    '/projects/:projectId/location/history/export.csv',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const locCtx = await authorizeProjectEnvironmentalContext(req, res, {
                blockExportWith409: true,
            });
            if (!locCtx) return;

            const fromRaw = String(req.query.from || '').trim();
            const toRaw = String(req.query.to || '').trim();
            const history = await SiteEnvironmentalOperationsService.listEnvironmentalHistory(
                locCtx.projectId,
                {
                    from: /^\d{4}-\d{2}-\d{2}$/.test(fromRaw) ? fromRaw : undefined,
                    to: /^\d{4}-\d{2}-\d{2}$/.test(toRaw) ? toRaw : undefined,
                    limit: 365,
                }
            );

            const csv = formatHistoryAsCsv(history.records);
            const safeSlug =
                String(locCtx.projectData.projectName || locCtx.projectId)
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '')
                    .replace(/[^a-zA-Z0-9_-]+/g, '_')
                    .slice(0, 60) || locCtx.projectId;

            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader(
                'Content-Disposition',
                `attachment; filename="minreport_auditoria_ambiental_${safeSlug}.csv"`
            );
            res.setHeader('Cache-Control', 'private, no-store');
            return res.status(200).send(`\uFEFF${csv}`);
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error exportando historial ambiental CSV.',
            });
        }
    }
);

/**
 * GET /api/b2b/projects/:projectId/location/fuel-prices
 * Reporte de precios de combustibles cercanos (CNE Bencina en Línea v4 + respaldo Google Places).
 */
b2bProjectsRouter.get(
    '/projects/:projectId/location/fuel-prices',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const locCtx = await authorizeProjectEnvironmentalContext(req, res);
            if (!locCtx) return;

            const radiusRaw =
                req.query.radiusKm !== undefined ? Number(req.query.radiusKm) : undefined;
            const radiusKm =
                radiusRaw !== undefined && Number.isFinite(radiusRaw) && radiusRaw > 0
                    ? radiusRaw
                    : undefined;

            const report = await SiteFuelPricesService.getFuelPricesReport({
                projectId: locCtx.projectId,
                tenantId: locCtx.resourceTenantId,
                lat: locCtx.lat,
                lng: locCtx.lng,
                ...(radiusKm !== undefined ? { radiusKm } : {}),
            });

            return res.status(200).json({
                success: true,
                hasLocation: true,
                report,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error obteniendo reporte de precios de combustibles.',
            });
        }
    }
);

/**
 * GET /api/b2b/projects/:projectId/location/fuel-prices/history
 * Historial diario encadenado SHA-256 de precios de combustibles por faena.
 */
b2bProjectsRouter.get(
    '/projects/:projectId/location/fuel-prices/history',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const locCtx = await authorizeProjectEnvironmentalContext(req, res);
            if (!locCtx) return;

            const fromRaw = String(req.query.from || '').trim();
            const toRaw = String(req.query.to || '').trim();
            const limitRaw = Number(req.query.limit || 90);
            const records = await SiteFuelPricesService.listFuelPriceHistory(locCtx.projectId, {
                from: /^\d{4}-\d{2}-\d{2}$/.test(fromRaw) ? fromRaw : undefined,
                to: /^\d{4}-\d{2}-\d{2}$/.test(toRaw) ? toRaw : undefined,
                limit: Number.isFinite(limitRaw) ? limitRaw : 90,
            });

            return res.status(200).json({
                success: true,
                hasLocation: true,
                records,
            });
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error consultando historial de combustibles.',
            });
        }
    }
);

/**
 * GET /api/b2b/projects/:projectId/location/fuel-prices/export.csv
 * Exporta reporte comparativo de combustibles en CSV.
 */
b2bProjectsRouter.get(
    '/projects/:projectId/location/fuel-prices/export.csv',
    async (req: B2BScopedRequest, res: Response) => {
        try {
            const locCtx = await authorizeProjectEnvironmentalContext(req, res, {
                blockExportWith409: true,
            });
            if (!locCtx) return;

            const radiusRaw =
                req.query.radiusKm !== undefined ? Number(req.query.radiusKm) : undefined;
            const radiusKm =
                radiusRaw !== undefined && Number.isFinite(radiusRaw) && radiusRaw > 0
                    ? radiusRaw
                    : undefined;
            const report = await SiteFuelPricesService.getFuelPricesReport({
                projectId: locCtx.projectId,
                tenantId: locCtx.resourceTenantId,
                lat: locCtx.lat,
                lng: locCtx.lng,
                ...(radiusKm !== undefined ? { radiusKm } : {}),
            });

            const csv = formatFuelReportAsCsv(report);
            const safeSlug =
                String(locCtx.projectData.projectName || locCtx.projectId)
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '')
                    .replace(/[^a-zA-Z0-9_-]+/g, '_')
                    .slice(0, 60) || locCtx.projectId;

            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader(
                'Content-Disposition',
                `attachment; filename="minreport_combustibles_${safeSlug}_${report.dateIso}.csv"`
            );
            res.setHeader('Cache-Control', 'private, no-store');
            return res.status(200).send(`\uFEFF${csv}`);
        } catch (err: any) {
            return res.status(500).json({
                error: err?.message || 'Error exportando CSV de combustibles.',
            });
        }
    }
);

export default b2bProjectsRouter;
