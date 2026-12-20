import { z } from 'zod';
import type { MiningDocumentCategory } from '../../../contracts/mining-projects.contracts';
import {
    BuyerContractAdaptiveAiSchema,
    EnamiDocumentAiSchema,
    HybridInstrumentAiSchema,
    HybridThirdPartyAiSchema,
    LegalStructuredExtractionAiSchema,
    P1CdvOnlyAiSchema,
    P2TgrOnlyAiSchema,
} from './schemas';

export type PillarId =
    | 'P1_CDV'
    | 'P2_TGR'
    | 'P3_THIRD_PARTY'
    | 'P4_SERNAGEOMIN'
    | 'P5_KYC_CLARIFICATION'
    | 'P6_ENAMI'
    | 'P7_COMPRADORES'
    | 'P8_CONSOLIDATION';

export const PILLAR_ID_ALIASES: Record<string, PillarId> = {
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
        version: '5.0.0',
        acceptedCategories: ['RES_SERNAGEOMIN_DM', 'RES_SERNAGEOMIN_PM'],
        extractVisuals: true,
        confidentialityClass: 'TENANT_PRIVATE',
        schemaName: 'HybridInstrumentAiSchema',
        schema: HybridInstrumentAiSchema,
    },
    P5_KYC_CLARIFICATION: {
        id: 'P5_KYC_CLARIFICATION',
        legacyAliases: ['P5', 'P5_KYC', 'P5_CLARIFICATION', 'ACLARACION_DOCUMENTAL'],
        version: '5.0.0',
        acceptedCategories: ['CARPETA_SII', 'PODERES_RES_CBR', 'OTRO'],
        extractVisuals: false,
        confidentialityClass: 'TENANT_PRIVATE',
        schemaName: 'LegalStructuredExtractionAiSchema',
        schema: LegalStructuredExtractionAiSchema,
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
