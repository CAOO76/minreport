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

export function computePillarFindingId(params: {
    pillarId: PillarFindingPillarId;
    ruleCode: string;
    field: string;
    sources?: Array<{ pillarId: string; documentId?: string; casSha256?: string; value?: string | null }>;
}): string {
    const sourceKey = (params.sources || [])
        .map((s) => `${s.pillarId}:${s.documentId || ''}:${s.casSha256 || ''}:${s.value ?? ''}`)
        .sort()
        .join('|');
    const digest = crypto
        .createHash('sha256')
        .update(`${params.pillarId}|${params.ruleCode}|${params.field}|${sourceKey}`)
        .digest('hex')
        .slice(0, 24);
    return `pf_${digest}`;
}

interface FlagFindingMeta {
    kind: PillarFindingKind;
    severity?: PillarFindingSeverity;
    field: string;
    remediationTab: RemediationTab;
    blockingOperation: boolean;
}

const FLAG_FINDING_META: Record<string, FlagFindingMeta> = {
    CDV_MISSING: {
        kind: 'MISSING_CRITICAL',
        severity: 'CRITICAL',
        field: 'cdv.document',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
    },
    CDV_MISSING_DATE: {
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        field: 'cdv.cdvIssueDate',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
    },
    CDV_AGING_60D: {
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        field: 'cdv.cdvIssueDate',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
    },
    CDV_AGING_61_75D: {
        kind: 'EXPIRY',
        severity: 'ATTENTION',
        field: 'cdv.cdvIssueDate',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
    },
    CDV_AGING_76_90D: {
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        field: 'cdv.cdvIssueDate',
        remediationTab: 'DOMINIO',
        blockingOperation: false,
    },
    CDV_OBSOLETE_90D: {
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        field: 'cdv.cdvIssueDate',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
    },
    CDV_EXPIRED: {
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        field: 'cdv.cdvIssueDate',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
    },
    EXPLORATION_CONCESSION_NO_EXPLOITATION: {
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        field: 'tenure.concessionType',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
    },
    EXPLORATION_NO_EXPLOITATION: {
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        field: 'tenure.concessionType',
        remediationTab: 'DOMINIO',
        blockingOperation: true,
    },
    OWNER_MISMATCH_THIRD_PARTY_REQUIRED: {
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        field: 'tenure.registeredOwnerTaxId',
        remediationTab: 'TIPO_USO',
        blockingOperation: true,
    },
    INVALID_CHILEAN_RUT_MOD11: {
        kind: 'INVALID_FORMAT',
        severity: 'ATTENTION',
        field: 'taxId',
        remediationTab: 'OVERVIEW',
        blockingOperation: false,
    },
    THIRD_PARTY_TITLE_EXPIRED: {
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        field: 'thirdPartyContract.endDate',
        remediationTab: 'TIPO_USO',
        blockingOperation: true,
    },
    MISSING_ENAMI_COMMERCIAL_FACULTY: {
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        field: 'thirdPartyContract.hasCommercialFacultyEnami',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
    },
    MISSING_PATENT_PAYER_CLAUSE: {
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        field: 'thirdPartyContract.patentPayerParty',
        remediationTab: 'TIPO_USO',
        blockingOperation: false,
    },
    ART169_NOT_INSCRIBED: {
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        field: 'thirdPartyContract.hipotecasInscribed',
        remediationTab: 'TIPO_USO',
        blockingOperation: true,
    },
    INSTRUMENT_EXPIRED: {
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        field: 'sernageomin.expiryDate',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
    },
    INSTRUMENT_EXPIRY_UNVERIFIED: {
        kind: 'MISSING_CRITICAL',
        severity: 'CRITICAL',
        field: 'sernageomin.expiryDate',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
    },
    CLOSURE_PLAN_EXPIRED: {
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        field: 'sernageomin.closurePlanExpiryDate',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
    },
    CLOSURE_PLAN_MISSING: {
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        field: 'sernageomin.closurePlanResolution',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
    },
    CLOSURE_PLAN_EXPIRY_UNVERIFIED: {
        kind: 'MISSING_CRITICAL',
        severity: 'ATTENTION',
        field: 'sernageomin.closurePlanExpiryDate',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: false,
    },
    DM_EXCEEDS_1000_TPM_DS1_2024: {
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        field: 'sernageomin.authorizedMonthlyTpm',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
    },
    PROJECT_IN_DESIGN_NO_EXPLOITATION: {
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        field: 'project.regulatoryStage',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
    },
    PROJECT_TITLE_EXPIRED: {
        kind: 'EXPIRY',
        severity: 'CRITICAL',
        field: 'project.effectiveLegalExpiryDate',
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
    },
    OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY: {
        kind: 'CONFLICT_CROSS_PILLAR',
        severity: 'CRITICAL',
        field: 'contractEndDate',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: true,
    },
    OFFTAKE_QUOTA_EXCEEDS_SERNAGEOMIN_TPM: {
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        field: 'monthlyVolumeLimitTms',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: true,
    },
    ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN: {
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        field: 'enamiPadron.authorizedMonthlyTms',
        remediationTab: 'ENAMI',
        blockingOperation: true,
    },
    COMERCIAL_QUOTA_EXCEEDS_TPM: {
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        field: 'monthlyVolumeLimitTms',
        remediationTab: 'PODERES_COMPRA',
        blockingOperation: true,
    },
};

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
    const meta = FLAG_FINDING_META[ruleCode];
    const severity: PillarFindingSeverity =
        params.flag.severity === 'CRITICAL'
            ? 'CRITICAL'
            : params.flag.severity === 'ATTENTION'
            ? 'ATTENTION'
            : meta?.severity || 'NOMINAL';
    const field = (params.defaultField || meta?.field || 'document').slice(0, 120);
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
        findingId: computePillarFindingId({
            pillarId: params.pillarId,
            ruleCode,
            field,
            sources,
        }),
        kind: meta?.kind || 'WARNING',
        severity,
        ruleCode,
        pillarId: params.pillarId,
        field,
        sources,
        sourcePage,
        remediationTab:
            params.flag.flagCode === 'INVALID_CHILEAN_RUT_MOD11'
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
    const field = params.field.trim().slice(0, 120);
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
        findingId: computePillarFindingId({
            pillarId: params.pillarId,
            ruleCode,
            field,
            sources,
        }),
        kind: params.kind || 'MISSING_CRITICAL',
        severity: params.severity || 'ATTENTION',
        ruleCode,
        pillarId: params.pillarId,
        field,
        sources,
        sourcePage,
        remediationTab: params.remediationTab,
        blockingOperation: Boolean(params.blockingOperation),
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
        version: '5.1.0',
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
