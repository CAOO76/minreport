import crypto from 'crypto';
import { z } from 'zod';
import type {
    DynamicCrossCheckFlag,
    MiningDocumentCategory,
    PillarFinding,
    PillarFindingKind,
    PillarFindingPillarId,
    PillarFindingSeverity,
    PillarFindingSource,
    RemediationTab,
} from '../../../contracts/mining-projects.contracts';
import {
    BuyerContractAdaptiveAiSchema,
    EnamiDocumentAiSchema,
    HybridInstrumentAiSchema,
    HybridThirdPartyAiSchema,
    LegalStructuredExtractionAiSchema,
    P1CdvOnlyAiSchema,
    P2TgrOnlyAiSchema,
} from './schemas';

/**
 * Schema exclusivo P5 (`CARPETA_SII` / `PODERES_RES_CBR` / `OTRO`):
 * reutiliza el preprocesador/sanitizador de `LegalStructuredExtractionAiSchema`,
 * pero aísla `structuredProposal` únicamente al bloque `kyc`.
 */
export const P5KycOnlyAiSchema = LegalStructuredExtractionAiSchema.transform((parsed) => ({
    summaryTitle: parsed.summaryTitle,
    executiveSummary: parsed.executiveSummary,
    ocrTranscript: parsed.ocrTranscript,
    proposedFields: parsed.proposedFields,
    additionalFacts: parsed.additionalFacts,
    extractedDeadlines: parsed.extractedDeadlines,
    locationHints: parsed.locationHints,
    ...(parsed.supersedes !== undefined ? { supersedes: parsed.supersedes } : {}),
    ...(parsed.temporalConflicts !== undefined
        ? { temporalConflicts: parsed.temporalConflicts }
        : {}),
    ...(parsed.expiryByConcession !== undefined
        ? { expiryByConcession: parsed.expiryByConcession }
        : {}),
    ...(parsed.renewable !== undefined ? { renewable: parsed.renewable } : {}),
    ...(parsed.anchorKind !== undefined ? { anchorKind: parsed.anchorKind } : {}),
    ...(parsed.truncatedCollections !== undefined
        ? { truncatedCollections: parsed.truncatedCollections }
        : {}),
    structuredProposal: parsed.structuredProposal?.kyc
        ? { kyc: parsed.structuredProposal.kyc }
        : {},
}));

const FORBIDDEN_UI_TOKEN_REGEX = /\b(?:IA|AI|CAS|HITL|GEMINI|LLM|GPT)\b/gi;

export function sanitizeFindingTitle(raw: string, fallback = 'Revisión documental requerida'): string {
    const cleaned = String(raw || '')
        .replace(FORBIDDEN_UI_TOKEN_REGEX, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/^[\s\-—:;,.]+|[\s\-—:;,.]+$/g, '')
        .trim();
    const text = cleaned.length >= 2 ? cleaned : fallback;
    return text.slice(0, 220);
}

export interface RuleCatalogEntry {
    pillarId: PillarFindingPillarId;
    field: string;
    kind: PillarFindingKind;
    severity?: PillarFindingSeverity;
    remediationTab: RemediationTab;
    blockingOperation: boolean;
    ownedByComplianceEngine: boolean;
}

const MULTI_FIELD_RULE_CODES = new Set([
    'INVALID_CHILEAN_RUT_MOD11',
    'TEMPORAL_CONFLICT_AMBIGUOUS',
    'LEGAL_DEADLINE_EXPIRED',
    'LEGAL_DEADLINE_CRITICAL',
    'LEGAL_DEADLINE_UPCOMING',
    'OFFTAKE_DEADLINE_EXPIRED',
    'OFFTAKE_DEADLINE_CRITICAL',
    'OFFTAKE_DEADLINE_UPCOMING',
]);

/**
 * Catálogo único canónico de reglas de cumplimiento y extracción (SSOT P1..P8).
 * Define `pillarId`, `field`, `kind`, `remediationTab`, `blockingOperation` y
 * `ownedByComplianceEngine` (si la regla es evaluada en vivo por `MiningComplianceAlertsEngine`).
 */
export const RULE_CATALOG: Record<string, RuleCatalogEntry> = {
    // ── P1: CDV / Propiedad Minera ──
    CDV_MISSING: {
        pillarId: 'P1_CDV',
        field: 'cdv.document',
        kind: 'MISSING_CRITICAL',
        severity: 'CRITICAL',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    CDV_MISSING_DATE: {
        pillarId: 'P1_CDV',
        field: 'cdv.cdvIssueDate',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CDV_AGING_60D: {
        pillarId: 'P1_CDV',
        field: 'cdv.cdvIssueDate',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CDV_AGING_61_75D: {
        pillarId: 'P1_CDV',
        field: 'cdv.cdvIssueDate',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CDV_AGING_76_90D: {
        pillarId: 'P1_CDV',
        field: 'cdv.cdvIssueDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CDV_AGING_ENAMI_WARNING: {
        pillarId: 'P1_CDV',
        field: 'cdv.cdvIssueDate',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CDV_OBSOLETE_90D: {
        pillarId: 'P1_CDV',
        field: 'cdv.cdvIssueDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    CDV_EXPIRED: {
        pillarId: 'P1_CDV',
        field: 'cdv.cdvIssueDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    CDV_EXPIRED_FOR_ENAMI: {
        pillarId: 'P1_CDV',
        field: 'cdv.cdvIssueDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    EXPLORATION_CANNOT_EXPLOIT: {
        pillarId: 'P1_CDV',
        field: 'tenure.concessionType',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    CONCESSION_EXPLORATION_ONLY: {
        pillarId: 'P1_CDV',
        field: 'tenure.concessionType',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    EXPLORATION_CONCESSION_NO_EXPLOITATION: {
        pillarId: 'P1_CDV',
        field: 'tenure.concessionType',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    EXPLORATION_NO_EXPLOITATION: {
        pillarId: 'P1_CDV',
        field: 'tenure.concessionType',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    DATUM_SHIFT_PSAD56: {
        pillarId: 'P1_CDV',
        field: 'tenure.crsDatum',
        kind: 'WARNING',
        severity: 'ATTENTION',
        remediationTab: 'UBICACION',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    CDV_ACTIVE_ENCUMBRANCE: {
        pillarId: 'P1_CDV',
        field: 'cdv.gravamenes',
        kind: 'WARNING',
        severity: 'ATTENTION',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    // Campos finos de extracción P1 sin alerta dedicada en AlertsEngine
    CDV_ISSUE_DATE_MISSING: {
        pillarId: 'P1_CDV',
        field: 'cdv.cdvIssueDate',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    CDV_CONCESSION_NAME_MISSING: {
        pillarId: 'P1_CDV',
        field: 'tenure.concessionName',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    CDV_OWNER_NAME_MISSING: {
        pillarId: 'P1_CDV',
        field: 'tenure.registeredOwnerName',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    CDV_INSCRIPTION_KEYS_MISSING: {
        pillarId: 'P1_CDV',
        field: 'tenure.inscriptionKeys',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    CDV_LOCATION_MISSING: {
        pillarId: 'P1_CDV',
        field: 'tenure.commune',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },

    // ── P2: Patente Minera TGR ──
    TGR_PATENT_MISSING: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.document',
        kind: 'MISSING_CRITICAL',
        severity: 'CRITICAL',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_PATENT_OVERDUE: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.paidYears',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_PATENT_DUE_15D: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.paidYears',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_PATENT_DUE_45D: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.paidYears',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_PATENT_REBAJADA_DUE: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.reducedBenefit',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_PATENT_REBAJADA_CRITICAL: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.reducedBenefit',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_CERTIFICADO_MISSING: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.certificate',
        kind: 'MISSING_CRITICAL',
        severity: 'CRITICAL',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_CERTIFICADO_VIGENTE_PENDING: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.certificate',
        kind: 'WARNING',
        severity: 'ATTENTION',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_RECEIPT_TAXPAYER_MISMATCH: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.ownerTaxId',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_CDV_CONCESSION_MISMATCH: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.concessionName',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_CDV_INSCRIPTION_MISMATCH: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.inscriptionKeys',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    ROL_NACIONAL_MINERO_MISSING: {
        pillarId: 'P2_TGR',
        field: 'tenure.rolNacionalMinero',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    TGR_LATE_PAYMENT_SURCHARGE: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.latePaymentWithSurcharge',
        kind: 'WARNING',
        severity: 'ATTENTION',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    TGR_FOLIO_MISSING: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.folioNumber',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    TGR_PAID_YEARS_MISSING: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.paidYears',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    TGR_RECEIPT_FOLIO_MISSING: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.receiptFolio',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    TGR_RECEIPT_PAYMENT_DATE_MISSING: {
        pillarId: 'P2_TGR',
        field: 'tgrPatent.receiptPaymentDate',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },

    // ── P3: Título Habilitante de Terceros ──
    OWNER_MISMATCH_THIRD_PARTY_REQUIRED: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'tenure.registeredOwnerTaxId',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        remediationTab: 'TIPO_USO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    THIRD_PARTY_TITLE_REQUIRED: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'tenure.exploitationTitleType',
        kind: 'MISSING_CRITICAL',
        severity: 'CRITICAL',
        remediationTab: 'TIPO_USO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    THIRD_PARTY_TITLE_MISSING: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.document',
        kind: 'MISSING_CRITICAL',
        severity: 'CRITICAL',
        remediationTab: 'TIPO_USO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    THIRD_PARTY_TITLE_EXPIRED: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.endDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'TIPO_USO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    RENEWAL_VERIFICATION_REQUIRED: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.endDate',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CONTRACT_EXPIRED: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.endDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'TIPO_USO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    THIRD_PARTY_TITLE_30D: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.endDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    THIRD_PARTY_TITLE_90D: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.endDate',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    THIRD_PARTY_GRANTOR_CDV_MISMATCH: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.grantorName',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'ATTENTION',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    EFFECTIVE_VALIDITY_TRUNCATED: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.endDate',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    MISSING_ENAMI_COMMERCIAL_FACULTY: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.hasCommercialFacultyEnami',
        kind: 'MISSING_CRITICAL',
        severity: 'CRITICAL',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    MISSING_PATENT_PAYER_CLAUSE: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.patentPayerParty',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    ART169_NOT_INSCRIBED: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.hipotecasInscribed',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'TIPO_USO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    THIRD_PARTY_GRANTOR_MISSING: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.grantorName',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    THIRD_PARTY_EXPIRY_MISSING: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.endDate',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    THIRD_PARTY_REGISTRY_REF_MISSING: {
        pillarId: 'P3_THIRD_PARTY',
        field: 'thirdPartyContract.notaryOrRegistryRef',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },

    // ── P4: Instrumento SERNAGEOMIN (PEC / DM / Plan de Cierre Ley 20.551) ──
    INSTRUMENT_MISSING: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.resolution',
        kind: 'MISSING_CRITICAL',
        severity: 'CRITICAL',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    INSTRUMENT_EXPIRED: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.expiryDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    INSTRUMENT_EXPIRY_UNVERIFIED: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.expiryDate',
        kind: 'MISSING_CRITICAL',
        severity: 'CRITICAL',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    INSTRUMENT_EXPIRING_60D: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.expiryDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    INSTRUMENT_EXPIRING_180D: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.expiryDate',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CLOSURE_PLAN_EXPIRED: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.closurePlanExpiryDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    CLOSURE_PLAN_EXPIRING_60D: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.closurePlanExpiryDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CLOSURE_PLAN_EXPIRING_180D: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.closurePlanExpiryDate',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CLOSURE_PLAN_MISSING: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.closurePlanResolution',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CLOSURE_PLAN_EXPIRY_UNVERIFIED: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.closurePlanExpiryDate',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    DM_EXCEEDS_1000_TPM_DS1_2024: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.authorizedMonthlyTpm',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    PROJECT_IN_DESIGN_NO_EXPLOITATION: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'project.regulatoryStage',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    PROJECT_TITLE_EXPIRED: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'project.effectiveLegalExpiryDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    INSTRUMENT_RESOLUTION_MISSING: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.resolutionNumber',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    INSTRUMENT_RESOLUTION_DATE_MISSING: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.resolutionDate',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    INSTRUMENT_TPM_MISSING: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.authorizedMonthlyTpm',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    INSTRUMENT_COMMUNE_MISSING: {
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.siteCommuneDeclared',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },

    // ── P5: KYC / Formatos / Conflictos Temporales ──
    INVALID_CHILEAN_RUT_MOD11: {
        pillarId: 'P5_KYC',
        field: 'taxId',
        kind: 'INVALID_FORMAT',
        severity: 'ATTENTION',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    TEMPORAL_CONFLICT_AMBIGUOUS: {
        pillarId: 'P8_GLOBAL',
        field: 'temporalConflict',
        kind: 'CONFLICT_TEMPORAL_AMBIGUOUS',
        severity: 'CRITICAL',
        remediationTab: 'OVERVIEW',
        blockingOperation: true,
        ownedByComplianceEngine: false,
    },
    CLARIFICATION_UNVERIFIED_CONTENT: {
        pillarId: 'P5_KYC',
        field: 'clarification',
        kind: 'WARNING',
        severity: 'ATTENTION',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    KYC_TAX_ID_MISSING: {
        pillarId: 'P5_KYC',
        field: 'kyc.taxId',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    KYC_LEGAL_NAME_MISSING: {
        pillarId: 'P5_KYC',
        field: 'kyc.legalName',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    KYC_REP_NAME_MISSING: {
        pillarId: 'P5_KYC',
        field: 'kyc.legalRepresentative.fullName',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    KYC_REP_TAX_ID_MISSING: {
        pillarId: 'P5_KYC',
        field: 'kyc.legalRepresentative.taxId',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    POWER_EXPIRED_90D: {
        pillarId: 'P5_KYC',
        field: 'kyc.powerIssueDate',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    KYC_CVE_OR_FOLIO_MISSING: {
        pillarId: 'P5_KYC',
        field: 'kyc.cveOrFolio',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    KYC_CVE_OR_FOLIO_INVALID: {
        pillarId: 'P5_KYC',
        field: 'kyc.cveOrFolio',
        kind: 'INVALID_FORMAT',
        severity: 'ATTENTION',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },

    // ── P6: ENAMI ──
    ENAMI_PADRON_EXPIRED: {
        pillarId: 'P6_ENAMI',
        field: 'enamiPadron.expiryDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'ENAMI',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    ENAMI_PADRON_EXPIRING_30D: {
        pillarId: 'P6_ENAMI',
        field: 'enamiPadron.expiryDate',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'ENAMI',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN: {
        pillarId: 'P6_ENAMI',
        field: 'enamiPadron.authorizedMonthlyTms',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'ENAMI',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    ENAMI_CORP_CERT_EXPIRED_90D: {
        pillarId: 'P6_ENAMI',
        field: 'enamiPadron.corporateGoodStandingDate',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'ENAMI',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    ENAMI_THIRD_PARTY_DURATION_UNDER_1Y: {
        pillarId: 'P6_ENAMI',
        field: 'thirdPartyContract.endDate',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'ENAMI',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    ENAMI_PADRON_NUMBER_MISSING: {
        pillarId: 'P6_ENAMI',
        field: 'enamiPadron.padronNumber',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'ENAMI',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    ENAMI_EXPIRY_DATE_MISSING: {
        pillarId: 'P6_ENAMI',
        field: 'enamiPadron.expiryDate',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'ENAMI',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    ENAMI_QUOTA_MISSING: {
        pillarId: 'P6_ENAMI',
        field: 'enamiPadron.authorizedMonthlyTms',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'ENAMI',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    ENAMI_CORP_CERT_MISSING: {
        pillarId: 'P6_ENAMI',
        field: 'enamiPadron.corporateGoodStandingDate',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'ENAMI',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    ENAMI_REP_POWERS_MISSING: {
        pillarId: 'P6_ENAMI',
        field: 'enamiPadron.legalRepPowersExpiryDate',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'ENAMI',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },

    // ── P7: Poderes de Compra / Offtake ──
    OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY: {
        pillarId: 'P7_COMPRADORES',
        field: 'contractEndDate',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    OFFTAKE_QUOTA_EXCEEDS_SERNAGEOMIN_TPM: {
        pillarId: 'P7_COMPRADORES',
        field: 'monthlyVolumeLimitTms',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    COMERCIAL_QUOTA_EXCEEDS_TPM: {
        pillarId: 'P7_COMPRADORES',
        field: 'monthlyVolumeLimitTms',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    OFFTAKE_DEADLINE_EXPIRED: {
        pillarId: 'P7_COMPRADORES',
        field: 'extractedDeadlines',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    OFFTAKE_DEADLINE_CRITICAL: {
        pillarId: 'P7_COMPRADORES',
        field: 'extractedDeadlines',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    OFFTAKE_DEADLINE_UPCOMING: {
        pillarId: 'P7_COMPRADORES',
        field: 'extractedDeadlines',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    LEGAL_DEADLINE_EXPIRED: {
        pillarId: 'P8_GLOBAL',
        field: 'extractedDeadlines',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'OVERVIEW',
        blockingOperation: true,
        ownedByComplianceEngine: true,
    },
    LEGAL_DEADLINE_CRITICAL: {
        pillarId: 'P8_GLOBAL',
        field: 'extractedDeadlines',
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    LEGAL_DEADLINE_UPCOMING: {
        pillarId: 'P8_GLOBAL',
        field: 'extractedDeadlines',
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    BUYER_ENTITY_NAME_MISSING: {
        pillarId: 'P7_COMPRADORES',
        field: 'buyerEntityName',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    BUYER_CONTRACT_EXPIRY_MISSING: {
        pillarId: 'P7_COMPRADORES',
        field: 'contractEndDate',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },
    BUYER_VOLUME_LIMIT_MISSING: {
        pillarId: 'P7_COMPRADORES',
        field: 'monthlyVolumeLimitTms',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: false,
        ownedByComplianceEngine: false,
    },

    // ── P8 / Ubicación / Cross-Pillar ──
    DS594_HYPOBARIA_3000M: {
        pillarId: 'P8_GLOBAL',
        field: 'elevationM',
        kind: 'REGULATORY_LIMIT',
        severity: 'ATTENTION',
        remediationTab: 'UBICACION',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    SITE_EXACT_COORDS_MISSING: {
        pillarId: 'P8_GLOBAL',
        field: 'geoFix',
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        remediationTab: 'UBICACION',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CROSS_PILLAR_COMMUNE_CONFLICT: {
        pillarId: 'P8_GLOBAL',
        field: 'commune',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'ATTENTION',
        remediationTab: 'UBICACION',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CROSS_PILLAR_ROL_CONFLICT: {
        pillarId: 'P8_GLOBAL',
        field: 'tenure.rolNacionalMinero',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CROSS_PILLAR_SURFACE_CONFLICT: {
        pillarId: 'P8_GLOBAL',
        field: 'surfaceHa',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CROSS_PILLAR_PERTENENCIAS_CONFLICT: {
        pillarId: 'P8_GLOBAL',
        field: 'cantidadPertenencias',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'ATTENTION',
        remediationTab: 'PATENTE',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
    CROSS_PILLAR_OWNER_CONFLICT: {
        pillarId: 'P8_GLOBAL',
        field: 'registeredOwnerName',
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
        ownedByComplianceEngine: true,
    },
};

/** Alias de compatibilidad hacia `RULE_CATALOG` (SSOT P1..P8). */
export const FLAG_FINDING_META: Record<string, RuleCatalogEntry> = RULE_CATALOG;

const COMPLIANCE_OWNED_PREFIXES = [
    'INSTRUMENT_EXPIR',
    'CLOSURE_PLAN_',
    'DM_EXCEEDS_',
    'CDV_',
    'TGR_',
    'THIRD_PARTY_TITLE_',
    'THIRD_PARTY_CONTRACT_',
    'EXPLORATION_',
    'OWNER_MISMATCH_',
    'ENAMI_',
    'OFFTAKE_',
    'LEGAL_DEADLINE_',
    'CROSS_PILLAR_',
];

/**
 * Resuelve el `field` canónico de una regla a partir de `RULE_CATALOG`,
 * preservando `rawField` para reglas multi-campo (p. ej. `INVALID_CHILEAN_RUT_MOD11`,
 * `TEMPORAL_CONFLICT_AMBIGUOUS`, `*_DEADLINE_*`).
 */
export function resolveCanonicalFieldForRule(ruleCode: string, rawField?: string | null): string {
    const code = String(ruleCode || 'PILLAR_FLAG').trim().toUpperCase();
    const entry = RULE_CATALOG[code];
    const cleanRaw = String(rawField || '').trim();
    if (MULTI_FIELD_RULE_CODES.has(code)) {
        return (cleanRaw || entry?.field || code.toLowerCase()).slice(0, 120);
    }
    return (entry?.field || cleanRaw || code.toLowerCase()).slice(0, 120);
}

/**
 * Determina si un `ruleCode` es evaluado en vivo por `MiningComplianceAlertsEngine`
 * y por tanto NO debe copiarse a ciegas desde `pillar_extractions[].findings`.
 */
export function isRuleOwnedByComplianceEngine(ruleCode: string): boolean {
    const code = String(ruleCode || '').trim().toUpperCase();
    if (!code) return false;
    const entry = RULE_CATALOG[code];
    if (entry) return entry.ownedByComplianceEngine;
    return COMPLIANCE_OWNED_PREFIXES.some((prefix) => code.startsWith(prefix));
}

/**
 * Construye un `findingId` canónico determinista con prefijo único `cf_<24hex>`
 * apoyado en `RULE_CATALOG` para unificar IDs entre P1..P7, P8 y AlertsEngine.
 */
export function buildCanonicalFindingId(params: {
    ruleCode: string;
    pillarId?: string | null;
    field?: string | null;
    scopeEntityId?: string | null;
    dueDate?: string | null;
}): string {
    const ruleCode = String(params.ruleCode || 'PILLAR_FLAG').trim().toUpperCase().slice(0, 80);
    const entry = RULE_CATALOG[ruleCode];
    const rawPillar = String(params.pillarId || '').trim().toUpperCase();
    const resolvedPillar =
        entry?.pillarId && (!rawPillar || rawPillar === 'P8_GLOBAL')
            ? entry.pillarId
            : rawPillar || entry?.pillarId || 'P8_GLOBAL';
    const resolvedField = resolveCanonicalFieldForRule(ruleCode, params.field).toLowerCase();
    const normalizedScope = String(params.scopeEntityId || '').trim().toLowerCase();
    const normalizedDueDate = String(params.dueDate || '').trim().slice(0, 10);
    const digest = crypto
        .createHash('sha256')
        .update(`${ruleCode}|${resolvedPillar}|${resolvedField}|${normalizedScope}|${normalizedDueDate}`)
        .digest('hex')
        .slice(0, 24);
    return `cf_${digest}`;
}

export function computePillarFindingId(params: {
    pillarId: PillarFindingPillarId;
    ruleCode: string;
    field: string;
    sources?: Array<{ pillarId: string; documentId?: string; casSha256?: string; value?: string | null }>;
    scopeEntityId?: string | null;
    dueDate?: string | null;
}): string {
    const inferredScope =
        params.scopeEntityId ??
        params.sources?.find((s) => Boolean(s?.documentId))?.documentId ??
        null;
    return buildCanonicalFindingId({
        ruleCode: params.ruleCode,
        pillarId: params.pillarId,
        field: params.field,
        scopeEntityId: inferredScope,
        dueDate: params.dueDate ?? null,
    });
}

export function buildFindingFromCrossCheckFlag(params: {
    pillarId: PillarFindingPillarId;
    flag: DynamicCrossCheckFlag;
    defaultRemediationTab: RemediationTab;
    defaultField?: string;
    casSha256?: string;
    documentId?: string;
    dueDate?: string | null;
    daysRemaining?: number | null;
}): PillarFinding {
    const ruleCode = String(params.flag.flagCode || 'PILLAR_FLAG').trim().toUpperCase().slice(0, 80);
    const meta = RULE_CATALOG[ruleCode];
    const severity: PillarFindingSeverity =
        params.flag.severity === 'CRITICAL'
            ? 'CRITICAL'
            : params.flag.severity === 'ATTENTION'
            ? 'ATTENTION'
            : meta?.severity || 'NOMINAL';
    const field = resolveCanonicalFieldForRule(ruleCode, params.defaultField || meta?.field || 'document');
    const sourcePage =
        typeof params.flag.sourcePage === 'number' && params.flag.sourcePage >= 1
            ? Math.floor(params.flag.sourcePage)
            : null;
    const sources: PillarFindingSource[] = [
        {
            pillarId: params.pillarId,
            ...(params.documentId ? { documentId: params.documentId } : {}),
            ...(params.casSha256 ? { casSha256: params.casSha256.toLowerCase() } : {}),
            sourcePage,
        },
    ];
    return {
        findingId: buildCanonicalFindingId({
            ruleCode,
            pillarId: params.pillarId,
            field,
            scopeEntityId: params.documentId || null,
            dueDate: params.dueDate || null,
        }),
        kind: meta?.kind || 'WARNING',
        severity,
        ruleCode,
        pillarId: params.pillarId,
        field,
        sources,
        sourcePage,
        remediationTab:
            ruleCode === 'INVALID_CHILEAN_RUT_MOD11'
                ? params.defaultRemediationTab
                : meta?.remediationTab || params.defaultRemediationTab,
        blockingOperation: meta?.blockingOperation ?? false,
        status: 'OPEN',
        ...(params.dueDate ? { dueDate: params.dueDate } : {}),
        ...(typeof params.daysRemaining === 'number' ? { daysRemaining: params.daysRemaining } : {}),
        title: sanitizeFindingTitle(params.flag.message, ruleCode),
    };
}

export function buildMissingCriticalFinding(params: {
    pillarId: PillarFindingPillarId;
    ruleCode: string;
    field: string;
    title: string;
    remediationTab: RemediationTab;
    severity?: PillarFindingSeverity;
    blockingOperation?: boolean;
    casSha256?: string;
    documentId?: string;
    sourcePage?: number | null;
    kind?: PillarFindingKind;
}): PillarFinding {
    const ruleCode = params.ruleCode.trim().toUpperCase().slice(0, 80);
    const meta = RULE_CATALOG[ruleCode];
    const field = resolveCanonicalFieldForRule(ruleCode, params.field);
    const sourcePage =
        typeof params.sourcePage === 'number' && params.sourcePage >= 1
            ? Math.floor(params.sourcePage)
            : null;
    const sources: PillarFindingSource[] = [
        {
            pillarId: params.pillarId,
            ...(params.documentId ? { documentId: params.documentId } : {}),
            ...(params.casSha256 ? { casSha256: params.casSha256.toLowerCase() } : {}),
            value: null,
            sourcePage,
        },
    ];
    return {
        findingId: buildCanonicalFindingId({
            ruleCode,
            pillarId: params.pillarId,
            field,
            scopeEntityId: params.documentId || null,
        }),
        kind: params.kind || meta?.kind || 'MISSING_CRITICAL',
        severity: params.severity || meta?.severity || 'ATTENTION',
        ruleCode,
        pillarId: params.pillarId,
        field,
        sources,
        sourcePage,
        remediationTab: params.remediationTab || meta?.remediationTab || 'OVERVIEW',
        blockingOperation:
            params.blockingOperation !== undefined
                ? Boolean(params.blockingOperation)
                : Boolean(meta?.blockingOperation),
        status: 'OPEN',
        title: sanitizeFindingTitle(params.title, ruleCode),
    };
}

export function deduplicatePillarFindings(findings: PillarFinding[]): PillarFinding[] {
    const out: PillarFinding[] = [];
    const seen = new Set<string>();
    for (const f of findings) {
        if (seen.has(f.findingId)) continue;
        seen.add(f.findingId);
        out.push(f);
    }
    return out;
}

export type PillarId =
    | 'P1_CDV'
    | 'P2_TGR'
    | 'P3_THIRD_PARTY'
    | 'P4_SERNAGEOMIN'
    | 'P5_KYC_CLARIFICATION'
    | 'P6_ENAMI'
    | 'P7_COMPRADORES'
    | 'P8_CONSOLIDATION';

const PILLAR_ID_ALIASES: Record<string, PillarId> = {
    P1: 'P1_CDV',
    P1_CDV: 'P1_CDV',
    P2: 'P2_TGR',
    P2_TGR: 'P2_TGR',
    P2_TGR_CERT: 'P2_TGR',
    P2_TGR_RECEIPT: 'P2_TGR',
    P3: 'P3_THIRD_PARTY',
    P3_THIRD_PARTY: 'P3_THIRD_PARTY',
    P4: 'P4_SERNAGEOMIN',
    P4_SERNAGEOMIN: 'P4_SERNAGEOMIN',
    P4_INSTRUMENT: 'P4_SERNAGEOMIN',
    P5: 'P5_KYC_CLARIFICATION',
    P5_KYC: 'P5_KYC_CLARIFICATION',
    P5_CLARIFICATION: 'P5_KYC_CLARIFICATION',
    P5_KYC_CLARIFICATION: 'P5_KYC_CLARIFICATION',
    ACLARACION_DOCUMENTAL: 'P5_KYC_CLARIFICATION',
    P6: 'P6_ENAMI',
    P6_ENAMI: 'P6_ENAMI',
    P7: 'P7_COMPRADORES',
    P7_COMPRADORES: 'P7_COMPRADORES',
    P7_OFFTAKE: 'P7_COMPRADORES',
    P7_OTHER_BUYERS: 'P7_COMPRADORES',
    P8: 'P8_CONSOLIDATION',
    P8_CONSOLIDATION: 'P8_CONSOLIDATION',
};

export function normalizePillarId(raw: string): PillarId {
    const key = String(raw || '')
        .trim()
        .toUpperCase()
        .replace(/[\s-]+/g, '_');
    const resolved = PILLAR_ID_ALIASES[key];
    if (!resolved) {
        throw new Error(`Identificador de pilar minero no reconocido: "${raw}".`);
    }
    return resolved;
}

export interface PillarAgentMetadata {
    id: PillarId;
    legacyAliases: readonly string[];
    version: string;
    acceptedCategories: readonly MiningDocumentCategory[];
    extractVisuals: boolean;
    confidentialityClass: 'TENANT_PRIVATE';
    schemaName: string;
    schema: z.ZodTypeAny;
}

export const PILLAR_AGENT_REGISTRY: Record<
    Exclude<PillarId, 'P8_CONSOLIDATION'>,
    PillarAgentMetadata
> = {
    P1_CDV: {
        id: 'P1_CDV',
        legacyAliases: ['P1'],
        version: '5.0.0',
        acceptedCategories: ['CDV'],
        extractVisuals: false,
        confidentialityClass: 'TENANT_PRIVATE',
        schemaName: 'P1CdvOnlyAiSchema',
        schema: P1CdvOnlyAiSchema,
    },
    P2_TGR: {
        id: 'P2_TGR',
        legacyAliases: ['P2', 'P2_TGR_CERT', 'P2_TGR_RECEIPT'],
        version: '5.0.0',
        acceptedCategories: ['PATENTE_TGR'],
        extractVisuals: false,
        confidentialityClass: 'TENANT_PRIVATE',
        schemaName: 'P2TgrOnlyAiSchema',
        schema: P2TgrOnlyAiSchema,
    },
    P3_THIRD_PARTY: {
        id: 'P3_THIRD_PARTY',
        legacyAliases: ['P3'],
        version: '5.0.0',
        acceptedCategories: ['CONTRATO_TERCERO'],
        extractVisuals: false,
        confidentialityClass: 'TENANT_PRIVATE',
        schemaName: 'HybridThirdPartyAiSchema',
        schema: HybridThirdPartyAiSchema,
    },
    P4_SERNAGEOMIN: {
        id: 'P4_SERNAGEOMIN',
        legacyAliases: ['P4', 'P4_INSTRUMENT'],
        version: '5.2.0',
        acceptedCategories: ['RES_SERNAGEOMIN_DM', 'RES_SERNAGEOMIN_PM'],
        extractVisuals: true,
        confidentialityClass: 'TENANT_PRIVATE',
        schemaName: 'HybridInstrumentAiSchema',
        schema: HybridInstrumentAiSchema,
    },
    P5_KYC_CLARIFICATION: {
        id: 'P5_KYC_CLARIFICATION',
        legacyAliases: ['P5', 'P5_KYC', 'P5_CLARIFICATION', 'ACLARACION_DOCUMENTAL'],
        version: '5.1.0',
        acceptedCategories: ['CARPETA_SII', 'PODERES_RES_CBR', 'OTRO'],
        extractVisuals: false,
        confidentialityClass: 'TENANT_PRIVATE',
        schemaName: 'P5KycOnlyAiSchema',
        schema: P5KycOnlyAiSchema,
    },
    P6_ENAMI: {
        id: 'P6_ENAMI',
        legacyAliases: ['P6'],
        version: '5.0.0',
        acceptedCategories: [
            'ENAMI_PADRON',
            'ENAMI_CONTRACT',
            'ENAMI_CERTIFICATE',
            'ENAMI_ANEXO',
        ],
        extractVisuals: false,
        confidentialityClass: 'TENANT_PRIVATE',
        schemaName: 'EnamiDocumentAiSchema',
        schema: EnamiDocumentAiSchema,
    },
    P7_COMPRADORES: {
        id: 'P7_COMPRADORES',
        legacyAliases: ['P7', 'P7_OFFTAKE', 'P7_OTHER_BUYERS'],
        version: '5.0.0',
        acceptedCategories: ['PRIVATE_BUYER_CONTRACT', 'MAQUILA_AGREEMENT'],
        extractVisuals: false,
        confidentialityClass: 'TENANT_PRIVATE',
        schemaName: 'BuyerContractAdaptiveAiSchema',
        schema: BuyerContractAdaptiveAiSchema,
    },
};

export function resolvePillarAgentByCategory(
    category: MiningDocumentCategory
): PillarAgentMetadata {
    for (const meta of Object.values(PILLAR_AGENT_REGISTRY)) {
        if (meta.acceptedCategories.includes(category)) {
            return meta;
        }
    }
    return PILLAR_AGENT_REGISTRY.P5_KYC_CLARIFICATION;
}
