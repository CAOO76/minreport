import type {
    BuyersSummary,
    ComplianceAlertCategory,
    ComplianceAlertStatus,
    DynamicCrossCheckFlag,
    DynamicFactSeverity,
    EnamiSummary,
    FindingsSummary,
    OfftakeSummary,
    OperationalEligibility,
    PillarFindingKind,
    PillarFindingPillarId,
    ProjectAlertsSummary,
    RemediationTab,
} from '../../../contracts/mining-projects.contracts';

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface EvaluatedComplianceAlert {
    alertId: string;
    findingId?: string;
    tenantId: string;
    projectId: string;
    category: ComplianceAlertCategory;
    kind?: PillarFindingKind;
    ruleCode: string;
    pillarId?: PillarFindingPillarId;
    field?: string;
    severity: DynamicFactSeverity;
    blocking: boolean;
    blockingOperation?: boolean;
    remediationTab?: RemediationTab;
    title: string;
    summary: string;
    dueDate: string | null;
    daysRemaining: number | null;
    status: ComplianceAlertStatus;
    clarificationDocId?: string | null;
    sourceRef?: string;
    sourceEntityId?: string;
    metadata?: Record<string, unknown>;
}

export interface TgrPatentTaxPeriodEvaluation {
    status: 'VALID' | 'DUE_MARCH' | 'OVERDUE';
    requiredYear: number;
    currentYear: number;
    dueDateIso: string;
    coverageEndIso: string;
    daysRemaining: number;
}

export interface ReconcileProjectAlertsResult {
    projectId: string;
    tenantId: string;
    activeAlerts: EvaluatedComplianceAlert[];
    resolvedAlertIds: string[];
    resolvedByDocAlertIds?: string[];
    alertsSummary: ProjectAlertsSummary;
    findingsSummary: FindingsSummary;
    realEligibility: OperationalEligibility;
    effectiveLegalExpiryDate: string | null;
    offtakeSummary?: OfftakeSummary;
    enamiSummary?: EnamiSummary;
    buyersSummary?: BuyersSummary;
    evaluatedAtMs: number;
}

export interface EvaluateProjectAlertsPureInput {
    projectId: string;
    tenantId: string;
    projectData: Record<string, any>;
    tenures: Array<{ id: string; data: Record<string, any> }>;
    legalDocuments?: Array<{ id: string; data: Record<string, any> }>;
    pillarExtractions?: Array<{ id: string; data: Record<string, any> }>;
    offtakeDigests?: Array<{ id: string; data: Record<string, any> }>;
    offtakeCrossCheckFlags?: DynamicCrossCheckFlag[];
    clarificationDocuments?: Array<Record<string, any>>;
    accountTaxId?: string | null;
    nowMs?: number;
}


export type PushAlertFn = (alert: EvaluatedComplianceAlert) => void;
