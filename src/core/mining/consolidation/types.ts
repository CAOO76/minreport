import {
    type BuyersSummary,
    type DynamicCrossCheckFlag,
    type EnamiSummary,
    type FindingsSummary,
    type OfftakeSummary,
    type OperationalEligibility,
    type PassiveModuleSnapshot,
    type PillarFinding,
    type ProjectInstrumentSummary,
    type ProjectOwnershipSummary,
} from '../../../contracts/mining-projects.contracts';
import type { ChileanGeodeticDatum } from '../../geo/wgs84UtmProjection';
import type { ReconcileProjectAlertsResult } from '../MiningComplianceAlertsEngine';

export type ConsolidationPillarSource =
    | 'KMZ_USER'
    | 'MANUAL_VERIFIED'
    | 'P1_CDV'
    | 'P2_TGR_CERT'
    | 'P2_TGR_RECEIPT'
    | 'P3_THIRD_PARTY'
    | 'P4_INSTRUMENT'
    | 'P5_CLARIFICATION'
    | 'P6_ENAMI'
    | 'P7_OFFTAKE'
    | 'P7_COMPRADORES'
    | 'SYSTEM_DERIVED';

export interface FieldProvenanceEntry {
    sourcePillar: ConsolidationPillarSource;
    casSha256?: string | null;
    sourcePage?: number | null;
    verbatimExcerpt?: string | null;
    updatedAtIso: string;
}

export type FieldProvenanceMap = Record<string, FieldProvenanceEntry>;

export interface ProjectConsolidationOptions {
    nowMs?: number;
    skipAlertReconciliation?: boolean;
    preserveManualGeoFix?: boolean;
}

export interface ConsolidatedPureInput {
    tenantId: string;
    projectId: string;
    projectData: Record<string, any>;
    tenures: Array<{ id: string; data: Record<string, any> }>;
    legalDocuments: Array<{ id: string; data: Record<string, any> }>;
    pillarExtractions: Array<{ id: string; data: Record<string, any> }>;
    offtakeDigests: Array<{ id: string; data: Record<string, any> }>;
    nowMs?: number;
    preserveManualGeoFix?: boolean;
}

export interface ConsolidatedPureOutput {
    projectPatch: Record<string, any>;
    tenurePatches: Array<{ tenureId: string; patch: Record<string, any>; isNew?: boolean }>;
    fieldProvenance: FieldProvenanceMap;
    effectiveLegalExpiryDate: string | null;
    effectiveLegalExpirySource: 'INSTRUMENT' | 'CLOSURE_PLAN' | 'THIRD_PARTY_CONTRACT' | null;
    locationPrecision: 'EXACT_KMZ' | 'EXACT_UTM' | 'EXACT_GPS' | 'COMMUNE_CENTROID' | 'NONE';
    hasExactLocation: boolean;
    enamiSummary: EnamiSummary;
    buyersSummary: BuyersSummary;
    offtakeSummary: OfftakeSummary;
    offtakeCrossCheckFlags: DynamicCrossCheckFlag[];
    findings: PillarFinding[];
    findingsSummary: FindingsSummary;
    realEligibility: OperationalEligibility;
    crossPillarEvidence: {
        rolByPillar: Record<string, string>;
        communeByPillar: Record<string, string>;
        surfaceByPillar: Record<string, number>;
        pertenenciasByPillar: Record<string, number>;
        ownerByPillar: Record<string, string>;
    };
}

export interface ProjectConsolidationResult extends ConsolidatedPureOutput {
    projectId: string;
    tenantId: string;
    reconciliation?: ReconcileProjectAlertsResult;
    consolidatedAtIso: string;
}

export interface NormalizedPillarRecord {
    id: string;
    pillar: ConsolidationPillarSource;
    casSha256: string | null;
    timestampMs: number;
    raw: Record<string, any>;
    structured: Record<string, any>;
    locationHints: Record<string, any> | null;
    instrumentDigest: Record<string, any> | null;
    thirdPartyContract: Record<string, any> | null;
    tgrPatent: Record<string, any> | null;
    cdv: Record<string, any> | null;
    tenure: Record<string, any> | null;
    sernageomin: Record<string, any> | null;
}


export interface GeoResolutionCandidate {
    sourcePillar: ConsolidationPillarSource;
    precision: 'EXACT_KMZ' | 'EXACT_UTM' | 'EXACT_GPS';
    lat: number;
    lng: number;
    forcedZone?: number;
    elevationM: number | null;
    siteSector: string | null;
    concessionPolygon: Array<{ label: string; lat: number; lng: number; eastingM?: number; northingM?: number }> | null;
    casSha256: string | null;
    sourcePage: number | null;
}


export type SetProvenanceFn = (
    fieldPath: string,
    sourcePillar: ConsolidationPillarSource,
    casSha256?: string | null,
    sourcePage?: number | null,
    verbatimExcerpt?: string | null
) => void;
