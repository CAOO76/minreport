import type {
    ComplianceAlert,
    MiningProjectProfile,
    PillarFinding,
    PillarFindingsBucketKey,
} from '../../../../contracts/mining-projects.contracts';
import {
    isConflictFindingKind,
    isIssueStatusResolved,
    resolveAlertTargetTab,
    type FaenaTab,
    type PendingStepUpAction,
} from '../faenasFormTypes';

export type PendingStepUpActionWithKeyword = PendingStepUpAction & {
    confirmationKeyword?: 'ACTUALIZAR' | 'RENOVAR';
    restoreOnFinish?: PendingStepUpActionWithKeyword | null;
    onCancelAction?: () => void;
};

export type ShellTab =
    | 'OVERVIEW'
    | 'DOMINIO'
    | 'PATENTE'
    | 'TIPO_USO'
    | 'INSTRUMENTO'
    | 'ENAMI'
    | 'PODERES_COMPRA'
    | 'UBICACION';

export type ContextualUploadKind =
    | 'CDV'
    | 'PATENTE_TGR'
    | 'CONTRATO_TERCERO'
    | 'INSTRUMENTO'
    | 'ENAMI_PADRON'
    | 'ENAMI_CONTRACT'
    | 'ENAMI_CERTIFICATE'
    | 'ENAMI_ANEXO'
    | 'PRIVATE_BUYER_CONTRACT'
    | 'MAQUILA_AGREEMENT';

export type UploadingDocBucket =
    | 'CDV'
    | 'PATENTE_TGR'
    | 'CONTRATO_TERCERO'
    | 'INSTRUMENTO'
    | 'ENAMI'
    | 'PODERES_COMPRA'
    | 'ACLARACION_DOCUMENTAL'
    | null;

export type StructuredPatchScope =
    | 'tenure'
    | 'tgrPatent'
    | 'enamiPadron'
    | 'thirdPartyContract'
    | 'sernageomin'
    | 'instrumentDigest';

export type TabIndicatorStatus = 'exception' | 'verified' | 'nominal';

export const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0';

export const FLAT_COPPER_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#C68346] hover:opacity-80 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity cursor-pointer rounded-none shadow-none inline-flex items-center justify-center shrink-0';

export const TAB_TO_BUCKET: Partial<Record<ShellTab, PillarFindingsBucketKey>> = {
    DOMINIO: 'P1_CDV',
    PATENTE: 'P2_TGR',
    TIPO_USO: 'P3_THIRD_PARTY',
    INSTRUMENTO: 'P4_SERNAGEOMIN',
    ENAMI: 'P6_ENAMI',
    PODERES_COMPRA: 'P7_COMPRADORES',
    UBICACION: 'UBICACION',
};

export const CORE_DRAFT_TABS: readonly ShellTab[] = [
    'DOMINIO',
    'PATENTE',
    'TIPO_USO',
    'INSTRUMENTO',
    'UBICACION',
];

export function hasNonEmptyValue(val: unknown): boolean {
    if (val === undefined || val === null) return false;
    if (typeof val === 'string') return val.trim().length > 0;
    if (typeof val === 'number') return Number.isFinite(val);
    if (typeof val === 'boolean') return true;
    if (Array.isArray(val)) return val.length > 0;
    return true;
}

export function resolveShellTabTarget(
    tab: FaenaTab | ShellTab | 'SERNAGEOMIN' | 'COMPRADORES'
): ShellTab {
    if (tab === 'SERNAGEOMIN') return 'INSTRUMENTO';
    if (tab === 'COMPRADORES') return 'PODERES_COMPRA';
    return tab;
}

export function computeTabIndicatorStatus(params: {
    tabId: ShellTab;
    project: MiningProjectProfile | null;
    eligibility: string;
    isDraft: boolean;
    projectFindings: PillarFinding[];
    projectAlerts: ComplianceAlert[];
}): TabIndicatorStatus {
    const { tabId, project, eligibility, isDraft, projectFindings, projectAlerts } = params;
    if (tabId === 'OVERVIEW') {
        if (eligibility === 'BLOCKED_LEGAL' || eligibility === 'ELIGIBLE_WITH_GAPS') {
            return 'exception';
        }
        if (eligibility === 'ELIGIBLE' && !isDraft) return 'verified';
        return 'nominal';
    }
    const bucketKey = TAB_TO_BUCKET[tabId];
    const bucket = bucketKey ? project?.findingsSummary?.byPillar?.[bucketKey] : undefined;
    const tabFindings = projectFindings.filter(
        (f) => f.remediationTab === tabId && !isIssueStatusResolved(f.status)
    );
    const tabAlerts = projectAlerts.filter(
        (a) => !isIssueStatusResolved(a.status) && resolveAlertTargetTab(a) === tabId
    );
    const hasException =
        Boolean(
            bucket &&
                bucket.applicable !== false &&
                (bucket.criticalMissing > 0 || bucket.conflicts > 0 || bucket.blockingCount > 0)
        ) ||
        tabFindings.some(
            (f) =>
                f.blockingOperation ||
                f.severity === 'CRITICAL' ||
                f.kind === 'MISSING_CRITICAL' ||
                isConflictFindingKind(f.kind)
        ) ||
        tabAlerts.some((a) => a.blocking === true || a.severity === 'CRITICAL');
    if (hasException) return 'exception';
    if (
        bucket &&
        bucket.applicable !== false &&
        bucket.criticalMissing === 0 &&
        bucket.conflicts === 0 &&
        bucket.blockingCount === 0
    ) {
        return 'verified';
    }
    return 'nominal';
}
