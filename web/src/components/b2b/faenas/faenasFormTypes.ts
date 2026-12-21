import type { CanonicalGeoFix } from '../../../contracts/geo.contracts';
import type {
    ClarificationResolutionStatus,
    ComplianceAlert,
    MiningProjectProfile,
    OperationalEligibility,
    PillarFinding,
    ProjectOperationalStatus,
    StepUpActionType,
    TgrDocumentSubtype,
} from '../../../contracts/mining-projects.contracts';
import type { HitlComparisonDiffItem } from '../../common/HitlDiffList';
import type { AdminStepUpOtpConfirmResult } from '../AdminStepUpOtpModal';
import {
    formatBytesCompact,
    type MiningProjectDetailResponse,
    type TgrPatentStructuredProposal,
} from '../../../services/b2bProjectsService';

export const FAENAS_LBL =
    'block font-sans text-data-dense uppercase text-[#475569] dark:text-[#8A93A6] mb-fib-8';

export const FAENAS_INP =
    'w-full min-h-[48px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] px-fib-13 py-fib-8 text-body-main font-mono text-[#0F172A] dark:text-[#F3F4F6] focus:outline-none focus:border-[#C68346] rounded-none shadow-none transition-colors disabled:opacity-50 select-text';

export const FAENAS_FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed';

export const FAENAS_PRIMARY_BTN =
    'min-h-[48px] px-fib-21 py-fib-8 bg-[#C68346] hover:opacity-90 text-[#000000] font-mono text-data-dense font-bold uppercase border-0 cursor-pointer rounded-none shadow-none transition-opacity disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center justify-center gap-fib-8';

export type FaenaTab =
    | 'OVERVIEW'
    | 'DOMINIO'
    | 'PATENTE'
    | 'TIPO_USO'
    | 'INSTRUMENTO'
    | 'ENAMI'
    | 'PODERES_COMPRA'
    | 'UBICACION';

export interface PdfJobProgressView {
    jobId: string;
    status: string;
    pagesTotal: number;
    pagesDigested: number;
    pagesFailed: number;
}

export interface FaenaPillarTabSharedProps {
    findings?: PillarFinding[];
    alerts?: ComplianceAlert[];
    focusedFindingId?: string | null;
    pdfJobProgress?: PdfJobProgressView | null;
    onRetryPdfJob?: (jobId: string) => void;
    onJumpToTab?: (tab: FaenaTab, findingId?: string | null) => void;
}

export type FaenaListFilter = 'ALL' | 'ALERTS' | 'PEC' | 'DECLARACION_MINERA' | 'PROYECTO';

export type InstrumentSimpleCategory = 'PROYECTO' | 'PEC' | 'DECLARACION_MINERA';

export interface PendingStepUpAction {
    actionType: StepUpActionType;
    title: string;
    description?: string;
    payloadForHash: unknown;
    comparisonDiff?: HitlComparisonDiffItem[];
    granularSelection?: boolean;
    beforeVerify?: () => string | null;
    resolvePayloadForHash?: (approvedMap: Record<string, boolean>) => unknown;
    extraContent?: React.ReactNode;
    execute: (res: AdminStepUpOtpConfirmResult) => Promise<void>;
}

export interface GeneralFormState {
    projectName: string;
    projectCode: string;
    region: string;
    commune: string;
    mineralTargets: string;
    operationalStatus: ProjectOperationalStatus;
    geoFix: CanonicalGeoFix | null;
}

export function resolveInstrumentCategory(
    project: MiningProjectProfile
): InstrumentSimpleCategory {
    const digestCat =
        project.instrumentDigest?.instrumentCategory ||
        project.instrumentSummary?.instrumentCategory;
    if (digestCat === 'PEC') return 'PEC';
    if (digestCat === 'DECLARACION_MINERA') return 'DECLARACION_MINERA';
    if (digestCat === 'PROYECTO_DISENO') return 'PROYECTO';

    if (project.regulatoryStage === 'DECLARACION_MINERA') return 'DECLARACION_MINERA';
    if (
        project.regulatoryStage === 'PROYECTO_MINERO_PEQUENA' ||
        project.regulatoryStage === 'REGIMEN_GENERAL_MEDIANA'
    ) {
        return 'PEC';
    }
    return 'PROYECTO';
}

export function extractCoordsFromProject(
    project: MiningProjectProfile
): { lat: number; lng: number } | null {
    const fix = project.geoFix;
    if (
        fix &&
        typeof fix.lat === 'number' &&
        typeof fix.lng === 'number' &&
        Number.isFinite(fix.lat) &&
        Number.isFinite(fix.lng) &&
        (fix.lat !== 0 || fix.lng !== 0)
    ) {
        return { lat: fix.lat, lng: fix.lng };
    }
    if (project.kmzAsset?.centroid) {
        return {
            lat: project.kmzAsset.centroid.lat,
            lng: project.kmzAsset.centroid.lng,
        };
    }
    return null;
}

export function extractUtmFromProject(project: MiningProjectProfile): string | null {
    const fix = project.geoFix;
    if (!fix?.utm) return null;
    if (typeof fix.utm.formatted === 'string' && fix.utm.formatted.trim()) {
        return fix.utm.formatted.trim();
    }
    if (
        typeof fix.utm.eastingM === 'number' &&
        typeof fix.utm.northingM === 'number' &&
        Number.isFinite(fix.utm.eastingM) &&
        Number.isFinite(fix.utm.northingM)
    ) {
        return `${fix.utm.zone}${fix.utm.band || fix.utm.hemisphere} ${Math.round(fix.utm.eastingM)}E ${Math.round(fix.utm.northingM)}N`;
    }
    return null;
}

export function computeCdvAgeDays(cdvIssueDate?: string | null): number | null {
    const clean = String(cdvIssueDate || '').trim().slice(0, 10);
    if (!clean) return null;
    const ms = Date.parse(`${clean}T00:00:00.000Z`);
    if (!Number.isFinite(ms)) return null;
    return Math.max(0, Math.floor((Date.now() - ms) / (24 * 60 * 60 * 1000)));
}

export type CdvFreshnessLevel =
    | 'VALID'
    | 'AGING_61_75'
    | 'AGING_76_90'
    | 'OBSOLETE_90D'
    | 'MISSING';

export function evaluateCdvFreshness(cdvIssueDate?: string | null): {
    level: CdvFreshnessLevel;
    ageDays: number | null;
} {
    const ageDays = computeCdvAgeDays(cdvIssueDate);
    if (ageDays === null) return { level: 'MISSING', ageDays: null };
    if (ageDays > 90) return { level: 'OBSOLETE_90D', ageDays };
    if (ageDays >= 76) return { level: 'AGING_76_90', ageDays };
    if (ageDays >= 61) return { level: 'AGING_61_75', ageDays };
    return { level: 'VALID', ageDays };
}

export function isIsoDateExpired(isoDate?: string | null): boolean {
    const clean = String(isoDate || '').trim().slice(0, 10);
    if (!clean) return false;
    const ms = Date.parse(`${clean}T23:59:59.999Z`);
    return Number.isFinite(ms) && Date.now() > ms;
}

export function computeDaysUntilIso(isoDate?: string | null): number | null {
    const clean = String(isoDate || '').trim().slice(0, 10);
    if (!clean) return null;
    const ms = Date.parse(`${clean}T00:00:00.000Z`);
    if (!Number.isFinite(ms)) return null;
    return Math.ceil((ms - Date.now()) / (24 * 60 * 60 * 1000));
}

export function formatCasTelemetry(
    originalBytes?: number | null,
    optimizedBytes?: number | null,
    savingsPct?: number | null
): string | null {
    if (
        typeof originalBytes !== 'number' ||
        typeof optimizedBytes !== 'number' ||
        originalBytes <= 0
    ) {
        return null;
    }
    const pct =
        typeof savingsPct === 'number' && Number.isFinite(savingsPct)
            ? savingsPct
            : Math.max(0, Math.round((1 - optimizedBytes / originalBytes) * 1000) / 10);
    return `${formatBytesCompact(originalBytes)} ➔ ${formatBytesCompact(optimizedBytes)} (-${pct.toFixed(1)}%)`;
}

export interface PrivacyInspectableFact {
    section?: string | null;
    label?: string | null;
    value?: string | null;
    unit?: string | null;
    isPrivateEconomic?: boolean | null;
}

export interface PrivacyInspectableSection {
    heading?: string | null;
    kind?: string | null;
    isPrivateEconomic?: boolean | null;
}

export const PRIVATE_ECONOMIC_PATTERN =
    /USD|CLP|UF|US\$|\$|ANTICIPO|TC\s*\/\s*RC|MAQUILA|BONO|PENALIDAD\s+ECON|DEDUCCI[OÓ]N\s+METAL|PROVISIONALIDAD|TARIFA|PRECIO|REGAL[IÍ]A|ROYALTY|DESCUENTO|FACTOR\s+DE\s+PAGO|FLETE|CARGO\s+DE\s+TRATAMIENTO|LIQUIDACI[OÓ]N|ESCALADOR|RENTA\s+DE\s+ARRENDAMIENTO|CANON|COMISI[OÓ]N/i;

export function isPrivateEconomicText(text?: string | null): boolean {
    if (!text) return false;
    return PRIVATE_ECONOMIC_PATTERN.test(text);
}

export function isPrivateEconomicFact(
    sectionOrFact?: string | null | PrivacyInspectableFact,
    label?: string | null,
    value?: string | null,
    unit?: string | null,
    isPrivateEconomic?: boolean | null
): boolean {
    if (sectionOrFact && typeof sectionOrFact === 'object') {
        if (sectionOrFact.isPrivateEconomic === true) return true;
        const combined = [
            sectionOrFact.section ?? '',
            sectionOrFact.label ?? '',
            sectionOrFact.value ?? '',
            sectionOrFact.unit ?? '',
        ]
            .join(' ')
            .trim();
        return isPrivateEconomicText(combined);
    }
    if (isPrivateEconomic === true) return true;
    const combined = [
        sectionOrFact ?? '',
        label ?? '',
        value ?? '',
        unit ?? '',
    ]
        .join(' ')
        .trim();
    return isPrivateEconomicText(combined);
}

export function isPrivateCommercialFact(
    sectionOrFact?: string | null | PrivacyInspectableFact,
    label?: string | null,
    value?: string | null,
    unit?: string | null,
    isPrivateEconomic?: boolean | null
): boolean {
    return isPrivateEconomicFact(sectionOrFact, label, value, unit, isPrivateEconomic);
}

export function isPrivateEconomicSection(section: PrivacyInspectableSection): boolean {
    if (section.isPrivateEconomic === true) return true;
    if (String(section.kind ?? '').trim().toUpperCase() === 'PRICING') return true;
    return isPrivateEconomicText(section.heading ?? '');
}

export type TgrPatentClientStatusCode = 'VALID' | 'DUE_MARCH' | 'OVERDUE' | 'MISSING';

export interface TgrPatentClientEvaluation {
    status: TgrPatentClientStatusCode;
    requiredYear: number;
    latestPaidYear: number | null;
    coveredFrom: string | null;
    coveredUntil: string | null;
}

function formatLastDayOfFebIso(year: number): string {
    return new Date(Date.UTC(year, 2, 0)).toISOString().slice(0, 10);
}

/**
 * Calendario tributario chileno de Patente Minera TGR (Art. 142-149 Código de Minería):
 * - Mar..Dic año Y: requiredYear = Y; >= Y -> VALID (hasta último día de feb de Y+1);
 *   < Y y pasó Y-03-31 -> OVERDUE; <= Y-03-31 -> DUE_MARCH.
 * - Ene..Feb año Y: requiredYear = Y - 1 (vigente hasta último día de feb de Y);
 *   >= Y - 1 -> VALID; < Y - 1 -> OVERDUE.
 * - Sin años válidos -> MISSING.
 */
export function evaluateTgrPatentClientStatus(
    paidYears?: number[] | null,
    nowMs: number = Date.now()
): TgrPatentClientEvaluation {
    const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const d = new Date(safeNowMs);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1; // 1..12
    const day = d.getUTCDate();
    const todayUtcMs = Date.UTC(year, d.getUTCMonth(), day);

    const validYears = Array.isArray(paidYears)
        ? paidYears
              .map((y) => Math.floor(Number(y)))
              .filter((y) => Number.isInteger(y) && y >= 2000 && y <= 2100)
        : [];
    const latestPaidYear = validYears.length > 0 ? Math.max(...validYears) : null;
    const requiredYear = month >= 3 ? year : year - 1;

    if (latestPaidYear === null) {
        return {
            status: 'MISSING',
            requiredYear,
            latestPaidYear: null,
            coveredFrom: null,
            coveredUntil: null,
        };
    }

    const coveredFrom = `${latestPaidYear}-03-01`;
    const coveredUntil = formatLastDayOfFebIso(latestPaidYear + 1);

    if (month >= 3) {
        if (latestPaidYear >= year) {
            return {
                status: 'VALID',
                requiredYear,
                latestPaidYear,
                coveredFrom,
                coveredUntil,
            };
        }
        const march31Ms = Date.UTC(year, 2, 31);
        return {
            status: todayUtcMs > march31Ms ? 'OVERDUE' : 'DUE_MARCH',
            requiredYear,
            latestPaidYear,
            coveredFrom,
            coveredUntil,
        };
    }

    return {
        status: latestPaidYear >= year - 1 ? 'VALID' : 'OVERDUE',
        requiredYear,
        latestPaidYear,
        coveredFrom,
        coveredUntil,
    };
}

function normalizeMiningText(raw?: string | null): string {
    return String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .replace(/\b(\d+)\s*\/\s*(\d+)\b.*$/g, '')
        .replace(/[.,;:/\-()[\]"'°º]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractConcessionRoot(normName: string): string {
    return normName
        .replace(/\bDEL\s+\d+\s+AL\s+\d+\b.*$/i, '')
        .replace(/\b\d+\s+AL\s+\d+\b.*$/i, '')
        .replace(/\bPERTENENCIAS?\b.*$/i, '')
        .replace(/\bGRUPO\b.*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeCommuneName(raw?: string | null): string {
    return normalizeMiningText(raw)
        .replace(/^(COMUNA DE|ILUSTRE MUNICIPALIDAD DE|MUNICIPALIDAD DE)\s+/, '')
        .trim();
}

export function evaluateCdvTgrMismatch(
    cdvConcessionName?: string | null,
    cdvCommune?: string | null,
    tgrConcessionName?: string | null,
    tgrCommune?: string | null
): { hasMismatch: boolean; nameMismatch: boolean; communeMismatch: boolean } {
    let nameMismatch = false;
    const cdvNorm = normalizeMiningText(cdvConcessionName);
    const tgrNorm = normalizeMiningText(tgrConcessionName);
    if (cdvNorm && tgrNorm) {
        const directMatch =
            cdvNorm === tgrNorm ||
            cdvNorm.startsWith(`${tgrNorm} `) ||
            tgrNorm.startsWith(`${cdvNorm} `);
        if (!directMatch) {
            const cdvRoot = extractConcessionRoot(cdvNorm);
            const tgrRoot = extractConcessionRoot(tgrNorm);
            if (cdvRoot && tgrRoot) {
                const rootMatch =
                    cdvRoot === tgrRoot ||
                    cdvRoot.startsWith(`${tgrRoot} `) ||
                    tgrRoot.startsWith(`${cdvRoot} `) ||
                    (Math.min(cdvRoot.length, tgrRoot.length) >= 6 &&
                        (cdvRoot.startsWith(tgrRoot) || tgrRoot.startsWith(cdvRoot)));
                nameMismatch = !rootMatch;
            }
        }
    }

    let communeMismatch = false;
    const cdvComNorm = normalizeCommuneName(cdvCommune);
    const tgrComNorm = normalizeCommuneName(tgrCommune);
    if (cdvComNorm && tgrComNorm && cdvComNorm !== tgrComNorm) {
        communeMismatch = true;
    }

    return {
        hasMismatch: nameMismatch || communeMismatch,
        nameMismatch,
        communeMismatch,
    };
}

export function formatIsoToChileanDate(isoDate?: string | null): string | null {
    const clean = String(isoDate || '').trim().slice(0, 10);
    const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    return `${m[3]}-${m[2]}-${m[1]}`;
}

export function formatIsoDatesInTextToChilean(text: string): string {
    if (!text) return '';
    return String(text).replace(
        /\b(20\d{2}|19\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g,
        '$3-$2-$1'
    );
}

export function isIssueStatusResolved(status?: string | null): boolean {
    const normalized = String(status || '').trim().toUpperCase();
    return (
        normalized === 'RESOLVED' ||
        normalized === 'RESOLVED_BY_DOC' ||
        normalized === 'RESOLVED_AUTO'
    );
}

export interface MergedPillarIssue {
    id: string;
    title: string;
    severity: PillarFinding['severity'];
    status: string;
    blocking: boolean;
    sourcePage: number | null;
    ruleCode: string;
    dueDate: string | null;
}

export interface MergePillarIssuesOptions {
    suppressInstrumentExpiryUnverified?: boolean;
}

const ISSUE_SEVERITY_RANK: Record<string, number> = {
    CRITICAL: 3,
    ATTENTION: 2,
    NOMINAL: 1,
};

function extractNormalizedIssueDueDate(
    explicitDueDate?: string | null,
    title?: string | null
): string | null {
    const explicitClean = String(explicitDueDate || '').trim().slice(0, 10);
    if (/^(20\d{2}|19\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(explicitClean)) {
        return explicitClean;
    }
    const rawTitle = String(title || '');
    const isoMatch = rawTitle.match(/\b(20\d{2}|19\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/);
    if (isoMatch) {
        return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    }
    const clMatch = rawTitle.match(/\b(0[1-9]|[12]\d|3[01])-(0[1-9]|1[0-2])-(20\d{2}|19\d{2})\b/);
    if (clMatch) {
        return `${clMatch[3]}-${clMatch[2]}-${clMatch[1]}`;
    }
    return null;
}

function isTypedExpiryAlertRuleCode(ruleCode: string): boolean {
    return (
        ruleCode === 'INSTRUMENT_EXPIRED' ||
        ruleCode === 'CLOSURE_PLAN_EXPIRED' ||
        ruleCode === 'THIRD_PARTY_TITLE_EXPIRED' ||
        ruleCode === 'THIRD_PARTY_CONTRACT_EXPIRED' ||
        ruleCode === 'ENAMI_PADRON_EXPIRED' ||
        ruleCode === 'INSTRUMENT_EXPIRING' ||
        ruleCode.startsWith('INSTRUMENT_EXPIRING_') ||
        ruleCode.startsWith('CLOSURE_PLAN_EXPIRING_') ||
        ruleCode === 'THIRD_PARTY_TITLE_30D' ||
        ruleCode === 'THIRD_PARTY_TITLE_90D' ||
        ruleCode === 'THIRD_PARTY_CONTRACT_EXPIRING' ||
        ruleCode.startsWith('ENAMI_PADRON_EXPIRING_')
    );
}

function isGenericLegalDeadlineRuleCode(ruleCode: string): boolean {
    return (
        ruleCode === 'LEGAL_DEADLINE_EXPIRED' ||
        ruleCode === 'LEGAL_DEADLINE_EXPIRING' ||
        ruleCode.startsWith('LEGAL_DEADLINE_EXPIRING_') ||
        ruleCode === 'LEGAL_DEADLINE_CRITICAL' ||
        ruleCode === 'LEGAL_DEADLINE_UPCOMING'
    );
}

export function mergeAndFormatPillarIssues(
    findings: PillarFinding[] = [],
    alerts: ComplianceAlert[] = [],
    options?: MergePillarIssuesOptions
): MergedPillarIssue[] {
    const safeFindings = Array.isArray(findings) ? findings : [];
    const safeAlerts = Array.isArray(alerts) ? alerts : [];
    const rawItems: MergedPillarIssue[] = [];

    for (const f of safeFindings) {
        if (!f || isIssueStatusResolved(f.status)) continue;
        const ruleCode = String(f.ruleCode || '').trim().toUpperCase();
        const dueDate = extractNormalizedIssueDueDate(f.dueDate, f.title);
        const sourcePage =
            typeof f.sourcePage === 'number' && Number.isFinite(f.sourcePage) && f.sourcePage >= 1
                ? Math.floor(f.sourcePage)
                : null;
        rawItems.push({
            id: f.findingId,
            title: formatIsoDatesInTextToChilean(String(f.title || '').trim()),
            severity: f.severity,
            status: String(f.status || 'OPEN'),
            blocking: Boolean(f.blockingOperation),
            sourcePage,
            ruleCode,
            dueDate,
        });
    }

    for (const al of safeAlerts) {
        if (!al || isIssueStatusResolved(al.status)) continue;
        const ruleCode = String(al.ruleCode || '').trim().toUpperCase();
        const dueDate = extractNormalizedIssueDueDate(al.dueDate, al.title);
        const sourcePage =
            typeof al.sourcePage === 'number' && Number.isFinite(al.sourcePage) && al.sourcePage >= 1
                ? Math.floor(al.sourcePage)
                : null;
        rawItems.push({
            id: al.findingId || al.alertId,
            title: formatIsoDatesInTextToChilean(String(al.title || '').trim()),
            severity: al.severity,
            status: String(al.status || 'OPEN'),
            blocking: Boolean(al.blockingOperation ?? al.blocking),
            sourcePage,
            ruleCode,
            dueDate,
        });
    }

    const deduped: MergedPillarIssue[] = [];
    const byId = new Map<string, MergedPillarIssue>();
    const bySemanticKey = new Map<string, MergedPillarIssue>();
    const byRuleOnly = new Map<string, MergedPillarIssue>();

    for (const item of rawItems) {
        const semanticKey = item.ruleCode ? `${item.ruleCode}|${item.dueDate || ''}` : null;
        const isGenericDeadline = isGenericLegalDeadlineRuleCode(item.ruleCode);
        let existing =
            (item.id ? byId.get(item.id) : undefined) ||
            (semanticKey ? bySemanticKey.get(semanticKey) : undefined);

        if (!existing && item.ruleCode && !isGenericDeadline) {
            if (item.dueDate !== null) {
                existing = bySemanticKey.get(`${item.ruleCode}|`);
            } else {
                existing = byRuleOnly.get(item.ruleCode);
            }
        }

        if (!existing) {
            const clone: MergedPillarIssue = { ...item };
            deduped.push(clone);
            if (clone.id) byId.set(clone.id, clone);
            if (semanticKey) bySemanticKey.set(semanticKey, clone);
            if (clone.ruleCode && !isGenericDeadline && !byRuleOnly.has(clone.ruleCode)) {
                byRuleOnly.set(clone.ruleCode, clone);
            }
            continue;
        }

        if (
            (ISSUE_SEVERITY_RANK[item.severity] ?? 0) >
            (ISSUE_SEVERITY_RANK[existing.severity] ?? 0)
        ) {
            existing.severity = item.severity;
        }
        if (item.blocking && !existing.blocking) {
            existing.blocking = true;
        }
        if (existing.sourcePage === null && item.sourcePage !== null) {
            existing.sourcePage = item.sourcePage;
        }
        if (existing.dueDate === null && item.dueDate !== null) {
            existing.dueDate = item.dueDate;
            if (existing.ruleCode) {
                bySemanticKey.set(`${existing.ruleCode}|${item.dueDate}`, existing);
            }
            const clDate = formatIsoToChileanDate(item.dueDate);
            if (clDate && !existing.title.includes(clDate) && item.title.includes(clDate)) {
                existing.title = item.title;
            }
        }
        if (!existing.title && item.title) {
            existing.title = item.title;
        }
        if (item.id && !byId.has(item.id)) {
            byId.set(item.id, existing);
        }
    }

    const typedDueDates = new Set<string>();
    for (const item of deduped) {
        if (isTypedExpiryAlertRuleCode(item.ruleCode) && item.dueDate) {
            typedDueDates.add(item.dueDate);
        }
    }

    const afterAbsorption = deduped.filter((item) => {
        if (
            isGenericLegalDeadlineRuleCode(item.ruleCode) &&
            item.dueDate &&
            typedDueDates.has(item.dueDate)
        ) {
            return false;
        }
        return true;
    });

    const hasActiveInstrumentExpiry = afterAbsorption.some(
        (item) =>
            item.ruleCode === 'INSTRUMENT_EXPIRED' ||
            item.ruleCode === 'INSTRUMENT_EXPIRING' ||
            item.ruleCode.startsWith('INSTRUMENT_EXPIRING_')
    );

    if (options?.suppressInstrumentExpiryUnverified || hasActiveInstrumentExpiry) {
        return afterAbsorption.filter((item) => item.ruleCode !== 'INSTRUMENT_EXPIRY_UNVERIFIED');
    }

    return afterAbsorption;
}

function normalizeConcessionDisplayKey(rawName?: string | null): string {
    const base = String(rawName || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .replace(/[.,;:/\-()[\]"'°º]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!base) return '';
    const stripped = base
        .replace(
            /^(?:(?:GRUPO\s+DE\s+)?(?:CONCESION(?:ES)?|PERTENENCIA(?:S)?|MINA(?:S)?)(?:\s+MINERA(?:S)?)?(?:\s+DE\s+(?:EXPLOTACION|EXPLORACION))?\s+)+/,
            ''
        )
        .replace(/\b(?:DEL\s+)?(\d+)\s+AL\s+(\d+)\b/g, '$1 $2')
        .replace(/\s+/g, ' ')
        .trim();
    return stripped || base;
}

function normalizeConcessionRolKey(rol?: string | null): string {
    return String(rol || '')
        .replace(/[^A-Z0-9]/gi, '')
        .toUpperCase()
        .trim();
}

function scoreConcessionDisplayEntry(item: {
    concessionName: string;
    rolNacionalMinero?: string | null;
    surfaceHa?: number | null;
}): number {
    const hasRol = Boolean(String(item.rolNacionalMinero || '').trim());
    const hasSurface =
        typeof item.surfaceHa === 'number' &&
        Number.isFinite(item.surfaceHa) &&
        item.surfaceHa > 0;
    return (hasRol ? 4 : 0) + (hasSurface ? 2 : 0);
}

function mergeConcessionDisplayEntries<
    T extends {
        concessionName: string;
        rolNacionalMinero?: string | null;
        surfaceHa?: number | null;
    },
>(primary: T, secondary: T): T {
    const merged: Record<string, unknown> = { ...primary };
    for (const [key, val] of Object.entries(secondary)) {
        const cur = merged[key];
        const curMissing =
            cur === undefined ||
            cur === null ||
            (typeof cur === 'string' && !cur.trim()) ||
            (key === 'surfaceHa' &&
                (typeof cur !== 'number' || !Number.isFinite(cur) || cur <= 0));
        const nextValid =
            val !== undefined &&
            val !== null &&
            !(typeof val === 'string' && !val.trim()) &&
            !(
                key === 'surfaceHa' &&
                (typeof val !== 'number' || !Number.isFinite(val) || val <= 0)
            );
        if (curMissing && nextValid) {
            merged[key] = val;
        }
    }
    return merged as T;
}

export function coalesceConcessionsCoveredDisplay<
    T extends {
        concessionName: string;
        rolNacionalMinero?: string | null;
        surfaceHa?: number | null;
    },
>(items: T[]): T[] {
    if (!Array.isArray(items) || items.length === 0) return [];
    const groups: Array<{ normName: string; normRol: string; entry: T }> = [];

    for (const item of items) {
        if (!item || !String(item.concessionName || '').trim()) continue;
        const normName = normalizeConcessionDisplayKey(item.concessionName);
        if (!normName) continue;
        const normRol = normalizeConcessionRolKey(item.rolNacionalMinero);

        const exactRolMatch = normRol
            ? groups.find((g) => g.normName === normName && g.normRol === normRol)
            : undefined;
        const compatibleMatches = exactRolMatch
            ? [exactRolMatch]
            : groups.filter((g) => g.normName === normName && (!g.normRol || !normRol));
        const match = compatibleMatches.length === 1 ? compatibleMatches[0] : exactRolMatch;

        if (!match) {
            groups.push({ normName, normRol, entry: { ...item } });
            continue;
        }

        const incomingScore = scoreConcessionDisplayEntry(item);
        const existingScore = scoreConcessionDisplayEntry(match.entry);
        const [primary, secondary] =
            incomingScore > existingScore ? [item, match.entry] : [match.entry, item];
        match.entry = mergeConcessionDisplayEntries(primary, secondary);
        match.normRol = normalizeConcessionRolKey(match.entry.rolNacionalMinero);
    }

    return groups.map((g) => g.entry);
}

export function cleanTaxIdSimple(raw?: string | null): string {
    return String(raw || '')
        .replace(/[\s.-]/g, '')
        .toUpperCase()
        .trim();
}

export function formatClpAmount(amount?: number | null): string | null {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null;
    return `$${Math.round(amount).toLocaleString('es-CL')} CLP`;
}

export function formatTgrInscriptionRef(params: {
    registroTipo?: string | null;
    fojas?: string | null;
    numero?: string | null;
    anio?: number | null;
    conservadorComuna?: string | null;
}): string | null {
    const reg =
        params.registroTipo === 'DESCUBRIMIENTOS'
            ? 'Descubrimientos'
            : params.registroTipo === 'PROPIEDAD'
              ? 'Propiedad'
              : null;
    const fojas = String(params.fojas || '').trim();
    const numero = String(params.numero || '').trim();
    const anio =
        typeof params.anio === 'number' && Number.isInteger(params.anio) && params.anio >= 1900
            ? String(params.anio)
            : null;
    const conservador = String(params.conservadorComuna || '').trim();
    const parts = [
        reg,
        fojas ? `Fs. ${fojas}` : null,
        numero ? `N° ${numero}` : null,
        anio,
        conservador || null,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : null;
}

export function resolveTgrDocumentSubtype(
    raw?: TgrPatentStructuredProposal | Record<string, any> | null
): TgrDocumentSubtype {
    if (!raw) return 'CERTIFICADO_PAGO';
    if (raw.documentSubtype === 'COMPROBANTE_TRANSACCION') return 'COMPROBANTE_TRANSACCION';
    if (raw.documentSubtype === 'CERTIFICADO_PAGO') return 'CERTIFICADO_PAGO';
    const hasCertMarkers = Boolean(
        String(raw.certificateNumber || '').trim() ||
            String(raw.rolNacionalMinero || '').trim() ||
            String(raw.fojas || '').trim() ||
            String(raw.tasaAnual || '').trim()
    );
    if (hasCertMarkers) return 'CERTIFICADO_PAGO';
    if (String(raw.bankInstitution || '').trim() || String(raw.transactionId || '').trim()) {
        return 'COMPROBANTE_TRANSACCION';
    }
    return 'CERTIFICADO_PAGO';
}

export function resolveTgrPaidYearsFromRaw(
    raw?: TgrPatentStructuredProposal | Record<string, any> | null
): number[] {
    if (!raw) return [];
    const list = Array.isArray(raw.paidYears) ? raw.paidYears : [];
    const latest = Number(raw.latestPaidYear);
    const dueMatch = String(raw.dueDate || '').trim().match(/^(\d{4})-/);
    const dueYear = dueMatch ? Number(dueMatch[1]) : NaN;
    const startMatch = String(raw.periodStartDate || '').trim().match(/^(\d{4})-/);
    const startYear = startMatch ? Number(startMatch[1]) : NaN;

    return Array.from(
        new Set(
            [...list, latest, dueYear, startYear]
                .map((y) => Math.floor(Number(y)))
                .filter((y) => Number.isInteger(y) && y >= 2000 && y <= 2100)
        )
    ).sort((a, b) => a - b);
}

export function parseChileanDecimalNumber(raw: unknown): number | null {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw : null;
    }
    if (typeof raw !== 'string') return null;

    const trimmed = raw.replace(/\u00a0/g, ' ').trim();
    if (!trimmed || !/^[+-]?\d+(?:[.,]\d+)*$/.test(trimmed)) {
        return null;
    }

    const sign = trimmed.startsWith('-') ? '-' : '';
    const unsigned = trimmed.replace(/^[+-]/, '');
    const hasDot = unsigned.includes('.');
    const hasComma = unsigned.includes(',');

    let normalizedNumeric: string;

    if (hasDot && hasComma) {
        if (unsigned.lastIndexOf(',') > unsigned.lastIndexOf('.')) {
            normalizedNumeric = unsigned.replace(/\./g, '').replace(',', '.');
        } else {
            normalizedNumeric = unsigned.replace(/,/g, '');
        }
    } else if (hasComma) {
        const parts = unsigned.split(',');
        if (parts.length === 2) {
            normalizedNumeric = `${parts[0]}.${parts[1]}`;
        } else if (
            parts[0].length >= 1 &&
            parts[0].length <= 3 &&
            parts.slice(1).every((g) => g.length === 3)
        ) {
            normalizedNumeric = parts.join('');
        } else {
            return null;
        }
    } else if (hasDot) {
        const parts = unsigned.split('.');
        if (parts.length === 2) {
            const [intPart, fracPart] = parts;
            if (intPart === '0' || intPart.length > 3 || fracPart.length !== 3) {
                normalizedNumeric = unsigned;
            } else {
                normalizedNumeric = `${intPart}${fracPart}`;
            }
        } else if (
            parts[0].length >= 1 &&
            parts[0].length <= 3 &&
            parts.slice(1).every((g) => g.length === 3)
        ) {
            normalizedNumeric = parts.join('');
        } else {
            return null;
        }
    } else {
        normalizedNumeric = unsigned;
    }

    const parsed = Number(`${sign}${normalizedNumeric}`);
    return Number.isFinite(parsed) ? parsed : null;
}

function addMonthsPreservingEndClient(isoDate: string, monthsToAdd: number): string | null {
    const clean = isoDate.slice(0, 10);
    const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match || !Number.isFinite(monthsToAdd) || monthsToAdd <= 0) return null;
    const baseYear = Number(match[1]);
    const baseMonth = Number(match[2]);
    const baseDay = Number(match[3]);
    const totalMonths = baseYear * 12 + (baseMonth - 1) + Math.round(monthsToAdd);
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonthIndex = ((totalMonths % 12) + 12) % 12;
    const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
    const clampedDay = Math.min(baseDay, lastDayOfTargetMonth);
    return new Date(Date.UTC(targetYear, targetMonthIndex, clampedDay)).toISOString().slice(0, 10);
}

/**
 * Alineado 1:1 con `ChileanLegalDateParser.addYearsPreservingLeap`.
 */
export function addYearsPreservingLeap(isoDate: string, years: number): string | null {
    const clean = isoDate.slice(0, 10);
    const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match || !Number.isFinite(years) || years <= 0) return null;
    if (!Number.isInteger(years)) {
        return addMonthsPreservingEndClient(clean, Math.round(years * 12));
    }
    const targetYear = Number(match[1]) + years;
    const month = Number(match[2]);
    const day = Number(match[3]);
    const maxDay = new Date(Date.UTC(targetYear, month, 0)).getUTCDate();
    const clampedDay = Math.min(day, maxDay);
    return new Date(Date.UTC(targetYear, month - 1, clampedDay)).toISOString().slice(0, 10);
}

const SPANISH_INT_WORDS: Record<string, number> = {
    un: 1,
    uno: 1,
    una: 1,
    dos: 2,
    tres: 3,
    cuatro: 4,
    cinco: 5,
    seis: 6,
    siete: 7,
    ocho: 8,
    nueve: 9,
    diez: 10,
    once: 11,
    doce: 12,
    trece: 13,
    catorce: 14,
    quince: 15,
    dieciseis: 16,
    diecisiete: 17,
    dieciocho: 18,
    diecinueve: 19,
    veinte: 20,
    veinticuatro: 24,
    treinta: 30,
};

function extractRelativeDurationClient(
    rawText?: string | null
): { amount: number; unit: 'years' | 'months'; fromNotification: boolean } | null {
    if (typeof rawText !== 'string' || !rawText.trim()) return null;
    const norm = rawText
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
    const numTok =
        '(\\d+(?:[.,]\\d+)?|un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieciseis|diecisiete|dieciocho|diecinueve|veinte|veinticuatro|treinta)';

    const notifMatch = new RegExp(
        `${numTok}\\s+(anos?|mes(?:es)?)\\s+(?:contad[oa]s?\\s+)?(?:desde|a\\s+contar\\s+de|a\\s+partir\\s+de)\\s+(?:la\\s+)?(?:fecha\\s+de\\s+)?(?:su\\s+)?notificacion`
    ).exec(norm);
    if (notifMatch) {
        const amt = parseChileanDecimalNumber(notifMatch[1]) ?? SPANISH_INT_WORDS[notifMatch[1]] ?? null;
        if (amt !== null && amt > 0 && amt <= 200) {
            return {
                amount: amt,
                unit: notifMatch[2].startsWith('mes') ? 'months' : 'years',
                fromNotification: true,
            };
        }
    }

    const lifeMatch = new RegExp(
        `(?:vida\\s+util(?:\\s+estimada)?|plazo\\s+de\\s+vigencia|vigencia|duracion)(?:\\s+(?:de|del\\s+proyecto\\s+de|estimada\\s+de))?\\s+${numTok}\\s+(anos?|mes(?:es)?)`
    ).exec(norm);
    if (lifeMatch) {
        const amt = parseChileanDecimalNumber(lifeMatch[1]) ?? SPANISH_INT_WORDS[lifeMatch[1]] ?? null;
        if (amt !== null && amt > 0 && amt <= 200) {
            return {
                amount: amt,
                unit: lifeMatch[2].startsWith('mes') ? 'months' : 'years',
                fromNotification:
                    /desde\s+(?:la\s+)?notificacion/.test(norm) && !/vida\s+util/.test(lifeMatch[0]),
            };
        }
    }

    const resMatch = new RegExp(
        `${numTok}\\s+(anos?|mes(?:es)?)\\s+(?:contad[oa]s?\\s+)?(?:desde|a\\s+contar\\s+de|a\\s+partir\\s+de)\\s+(?:la\\s+)?(?:fecha\\s+de\\s+)?(?:la\\s+)?(?:presente\\s+)?resolucion`
    ).exec(norm);
    if (resMatch) {
        const amt = parseChileanDecimalNumber(resMatch[1]) ?? SPANISH_INT_WORDS[resMatch[1]] ?? null;
        if (amt !== null && amt > 0 && amt <= 200) {
            return {
                amount: amt,
                unit: resMatch[2].startsWith('mes') ? 'months' : 'years',
                fromNotification: false,
            };
        }
    }
    return null;
}

/**
 * Derivación local determinista alineada 1:1 con `ChileanLegalDateParser.deriveInstrumentExpiryDate`
 * (`addYearsPreservingLeap` + plazo relativo legal desde notificación/resolución).
 */
export function deriveInstrumentExpiryLocal(input: {
    explicitExpiryDate?: string | null;
    resolutionDate?: string | null;
    notificationDate?: string | null;
    usefulLifeYears?: unknown;
    rawText?: string | null;
}): {
    expiryDate: string | null;
    expiryBasis: 'EXPLICIT_DATE' | 'COMPUTED_FROM_USEFUL_LIFE' | 'RELATIVE_FROM_NOTIFICATION' | 'UNVERIFIED';
} {
    const cleanExplicit = String(input.explicitExpiryDate || '').trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(cleanExplicit)) {
        return { expiryDate: cleanExplicit, expiryBasis: 'EXPLICIT_DATE' };
    }
    const cleanRes = String(input.resolutionDate || '').trim().slice(0, 10);
    const cleanNotif = String(input.notificationDate || '').trim().slice(0, 10);
    const hasRes = /^\d{4}-\d{2}-\d{2}$/.test(cleanRes);
    const hasNotif = /^\d{4}-\d{2}-\d{2}$/.test(cleanNotif);
    const years = parseChileanDecimalNumber(input.usefulLifeYears);
    const textDuration = extractRelativeDurationClient(input.rawText);

    if (years !== null && years > 0 && years <= 200) {
        const prefersNotif =
            hasNotif &&
            (textDuration?.fromNotification === true ||
                (!hasRes && typeof input.rawText === 'string' && /notificaci[oó]n/i.test(input.rawText)));
        if (prefersNotif) {
            const derived = addYearsPreservingLeap(cleanNotif, years);
            if (derived) return { expiryDate: derived, expiryBasis: 'RELATIVE_FROM_NOTIFICATION' };
        }
        if (hasRes) {
            const derived = addYearsPreservingLeap(cleanRes, years);
            if (derived) return { expiryDate: derived, expiryBasis: 'COMPUTED_FROM_USEFUL_LIFE' };
        }
        if (hasNotif) {
            const derived = addYearsPreservingLeap(cleanNotif, years);
            if (derived) return { expiryDate: derived, expiryBasis: 'RELATIVE_FROM_NOTIFICATION' };
        }
    }

    if (textDuration) {
        if (textDuration.fromNotification && hasNotif) {
            const derived =
                textDuration.unit === 'months'
                    ? addMonthsPreservingEndClient(cleanNotif, textDuration.amount)
                    : addYearsPreservingLeap(cleanNotif, textDuration.amount);
            if (derived) return { expiryDate: derived, expiryBasis: 'RELATIVE_FROM_NOTIFICATION' };
        } else if (hasRes || hasNotif) {
            const baseIso = hasRes ? cleanRes : cleanNotif;
            const derived =
                textDuration.unit === 'months'
                    ? addMonthsPreservingEndClient(baseIso, textDuration.amount)
                    : addYearsPreservingLeap(baseIso, textDuration.amount);
            if (derived) {
                return {
                    expiryDate: derived,
                    expiryBasis:
                        !hasRes && hasNotif
                            ? 'RELATIVE_FROM_NOTIFICATION'
                            : 'COMPUTED_FROM_USEFUL_LIFE',
                };
            }
        }
    }
    return { expiryDate: null, expiryBasis: 'UNVERIFIED' };
}

export function isConflictFindingKind(kind?: string | null): boolean {
    return kind === 'CONFLICT_CROSS_PILLAR' || kind === 'CONFLICT_TEMPORAL_AMBIGUOUS';
}

/**
 * Evaluación honesta de habilitación operacional compartida entre `RESUMEN` y `FaenasListPanel`.
 * Nunca devuelve `ELIGIBLE` si existen hallazgos críticos, conflictos o alertas críticas abiertas.
 */
export function resolveProjectRealEligibility(
    project: MiningProjectProfile,
    alerts: ComplianceAlert[] = [],
    findings: PillarFinding[] = []
): OperationalEligibility {
    const isDraft = project.lifecycleState === 'DRAFT';
    const activeAlerts = alerts.filter((a) => !isIssueStatusResolved(a.status));
    const openFindings = findings.filter((f) => !isIssueStatusResolved(f.status));
    const summaryTop = Array.isArray(project.alertsSummary?.topAlerts)
        ? project.alertsSummary.topAlerts
        : [];
    const findingsSummary = project.findingsSummary ?? null;
    const digestWithNotif = project.instrumentDigest as
        | (NonNullable<MiningProjectProfile['instrumentDigest']> & {
              notificationDate?: string | null;
          })
        | null
        | undefined;
    const sernaWithNotif = project.sernageomin as
        | (NonNullable<MiningProjectProfile['sernageomin']> & {
              notificationDate?: string | null;
          })
        | null
        | undefined;

    const derivedExpiry = deriveInstrumentExpiryLocal({
        explicitExpiryDate:
            project.instrumentSummary?.expiryDate ||
            project.instrumentDigest?.expiryDate ||
            project.sernageomin?.expiryDate ||
            null,
        resolutionDate:
            project.instrumentDigest?.resolutionDate ||
            project.sernageomin?.resolutionDate ||
            null,
        notificationDate:
            digestWithNotif?.notificationDate ||
            sernaWithNotif?.notificationDate ||
            null,
        usefulLifeYears: project.instrumentDigest?.usefulLifeYears ?? null,
    }).expiryDate;

    const isClosurePlanExpired =
        isIsoDateExpired(project.instrumentDigest?.closurePlanExpiryDate) ||
        isIsoDateExpired(project.sernageomin?.closurePlanExpiryDate);

    const blockingRuleCodes = new Set([
        'INSTRUMENT_EXPIRED',
        'INSTRUMENT_EXPIRY_UNVERIFIED',
        'CLOSURE_PLAN_EXPIRED',
        'DM_EXCEEDS_1000_TPM_DS1_2024',
    ]);

    const explicit =
        project.operationalEligibility || project.alertsSummary?.operationalEligibility;

    const hasBlockingFlag =
        !isDraft &&
        (isIsoDateExpired(project.effectiveLegalExpiryDate) ||
            isIsoDateExpired(project.instrumentSummary?.expiryDate) ||
            isIsoDateExpired(project.instrumentDigest?.expiryDate) ||
            isIsoDateExpired(project.sernageomin?.expiryDate) ||
            isIsoDateExpired(derivedExpiry) ||
            isClosurePlanExpired ||
            Boolean(project.instrumentSummary?.isExpired) ||
            project.operationalStatus === 'TITLE_EXPIRED' ||
            explicit === 'BLOCKED_LEGAL' ||
            (project.alertsSummary?.blockingCount ?? 0) > 0 ||
            (findingsSummary?.totalBlocking ?? 0) > 0 ||
            activeAlerts.some(
                (a) => a.blocking === true || blockingRuleCodes.has(String(a.ruleCode || '').toUpperCase())
            ) ||
            summaryTop.some(
                (a) => a.blocking === true || blockingRuleCodes.has(String(a.ruleCode || '').toUpperCase())
            ) ||
            openFindings.some((f) => f.blockingOperation === true));

    if (hasBlockingFlag) {
        return 'BLOCKED_LEGAL';
    }
    if (
        project.regulatoryStage === 'DESIGN_NO_EXPLOITATION' ||
        explicit === 'DESIGN_ONLY'
    ) {
        return 'DESIGN_ONLY';
    }

    const hasGaps =
        explicit === 'ELIGIBLE_WITH_GAPS' ||
        (findingsSummary?.totalCriticalMissing ?? 0) > 0 ||
        (findingsSummary?.totalConflicts ?? 0) > 0 ||
        (project.alertsSummary?.criticalCount ?? 0) > 0 ||
        activeAlerts.some((a) => a.severity === 'CRITICAL') ||
        summaryTop.some((a) => a.severity === 'CRITICAL') ||
        openFindings.some(
            (f) =>
                f.severity === 'CRITICAL' ||
                f.kind === 'MISSING_CRITICAL' ||
                isConflictFindingKind(f.kind)
        );

    if (hasGaps) {
        return 'ELIGIBLE_WITH_GAPS';
    }
    return 'ELIGIBLE';
}

export type GlobalGapUploadTarget =
    | 'CDV'
    | 'TGR_CERTIFICADO'
    | 'TGR_COMPROBANTE'
    | 'THIRD_PARTY'
    | 'INSTRUMENT';

export interface AlertClarificationMapping {
    ruleCode: string;
    remediationTab: FaenaTab;
    suggestionKey: string;
    gapTarget?: GlobalGapUploadTarget;
}

const ALERT_CLARIFICATION_RULE_MAP: Record<
    string,
    Omit<AlertClarificationMapping, 'ruleCode'>
> = {
    THIRD_PARTY_CONTRACT_EXPIRING: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_third_party_expiring',
    },
    THIRD_PARTY_TITLE_30D: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_third_party_expiring',
    },
    THIRD_PARTY_TITLE_90D: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_third_party_expiring',
    },
    THIRD_PARTY_CONTRACT_EXPIRED: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_third_party_expired',
    },
    THIRD_PARTY_TITLE_EXPIRED: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_third_party_expired',
    },
    THIRD_PARTY_TITLE_MISSING: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_third_party_missing',
        gapTarget: 'THIRD_PARTY',
    },
    THIRD_PARTY_GRANTOR_CDV_MISMATCH: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_grantor_mismatch',
    },
    EFFECTIVE_VALIDITY_TRUNCATED: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_validity_truncated',
    },
    TEMPORAL_CONFLICT_AMBIGUOUS: {
        remediationTab: 'OVERVIEW',
        suggestionKey: 'b2b_faenas.clarify_doc_default',
    },
    TGR_CDV_CONCESSION_MISMATCH: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_concession_mismatch',
    },
    TGR_CDV_INSCRIPTION_MISMATCH: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_inscription_mismatch',
    },
    TGR_RECEIPT_TAXPAYER_MISMATCH: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_taxpayer_mismatch',
    },
    TGR_CERTIFICADO_VIGENTE_PENDING: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_cert_missing',
        gapTarget: 'TGR_CERTIFICADO',
    },
    TGR_CERTIFICADO_MISSING: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_cert_missing',
        gapTarget: 'TGR_CERTIFICADO',
    },
    TGR_PATENT_MISSING: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_overdue',
        gapTarget: 'TGR_COMPROBANTE',
    },
    TGR_PATENT_OVERDUE: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_overdue',
    },
    TGR_PATENT_DUE_15D: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_overdue',
    },
    TGR_PATENT_DUE_45D: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_overdue',
    },
    TGR_PATENT_REBAJADA_DUE: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_overdue',
    },
    TGR_PATENT_REBAJADA_CRITICAL: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_tgr_overdue',
    },
    ROL_NACIONAL_MINERO_MISSING: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_rol_missing',
        gapTarget: 'TGR_CERTIFICADO',
    },
    CDV_MISSING: {
        remediationTab: 'DOMINIO',
        suggestionKey: 'b2b_faenas.clarify_doc_cdv_obsolete',
        gapTarget: 'CDV',
    },
    CDV_OBSOLETE_90D: {
        remediationTab: 'DOMINIO',
        suggestionKey: 'b2b_faenas.clarify_doc_cdv_obsolete',
    },
    CDV_AGING_60D: {
        remediationTab: 'DOMINIO',
        suggestionKey: 'b2b_faenas.clarify_doc_cdv_aging',
    },
    CDV_AGING_61_75D: {
        remediationTab: 'DOMINIO',
        suggestionKey: 'b2b_faenas.clarify_doc_cdv_aging',
    },
    CDV_AGING_76_90D: {
        remediationTab: 'DOMINIO',
        suggestionKey: 'b2b_faenas.clarify_doc_cdv_aging',
    },
    EXPLORATION_STAGE_MISMATCH: {
        remediationTab: 'DOMINIO',
        suggestionKey: 'b2b_faenas.clarify_doc_exploration',
    },
    CONCESSION_EXPLORATION_ONLY: {
        remediationTab: 'DOMINIO',
        suggestionKey: 'b2b_faenas.clarify_doc_exploration',
    },
    DATUM_SHIFT_PSAD56: {
        remediationTab: 'DOMINIO',
        suggestionKey: 'b2b_faenas.clarify_doc_default',
    },
    INSTRUMENT_MISSING: {
        remediationTab: 'INSTRUMENTO',
        suggestionKey: 'b2b_faenas.clarify_doc_instrument_expired',
        gapTarget: 'INSTRUMENT',
    },
    INSTRUMENT_EXPIRED: {
        remediationTab: 'INSTRUMENTO',
        suggestionKey: 'b2b_faenas.clarify_doc_instrument_expired',
    },
    INSTRUMENT_EXPIRING: {
        remediationTab: 'INSTRUMENTO',
        suggestionKey: 'b2b_faenas.clarify_doc_instrument_expiring',
    },
    INSTRUMENT_EXPIRING_60D: {
        remediationTab: 'INSTRUMENTO',
        suggestionKey: 'b2b_faenas.clarify_doc_instrument_expiring',
    },
    INSTRUMENT_EXPIRING_180D: {
        remediationTab: 'INSTRUMENTO',
        suggestionKey: 'b2b_faenas.clarify_doc_instrument_expiring',
    },
    INSTRUMENT_EXPIRY_UNVERIFIED: {
        remediationTab: 'INSTRUMENTO',
        suggestionKey: 'b2b_faenas.clarify_doc_instrument_unverified',
    },
    CLOSURE_PLAN_EXPIRED: {
        remediationTab: 'INSTRUMENTO',
        suggestionKey: 'b2b_faenas.clarify_doc_instrument_expired',
    },
    CROSS_PILLAR_ROL_CONFLICT: {
        remediationTab: 'PATENTE',
        suggestionKey: 'b2b_faenas.clarify_doc_rol_missing',
    },
    CROSS_PILLAR_COMMUNE_CONFLICT: {
        remediationTab: 'UBICACION',
        suggestionKey: 'b2b_faenas.clarify_doc_default',
    },
    SITE_EXACT_COORDS_MISSING: {
        remediationTab: 'UBICACION',
        suggestionKey: 'b2b_faenas.clarify_doc_default',
    },
    ART169_NOT_INSCRIBED: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_art169',
    },
    MISSING_ENAMI_COMMERCIAL_FACULTY: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_enami',
    },
    CDV_EXPIRED_FOR_ENAMI: {
        remediationTab: 'DOMINIO',
        suggestionKey: 'b2b_faenas.clarify_doc_cdv_obsolete',
    },
    ENAMI_PADRON_EXPIRED: {
        remediationTab: 'ENAMI',
        suggestionKey: 'b2b_faenas.clarify_doc_enami',
    },
    ENAMI_PADRON_EXPIRING_30D: {
        remediationTab: 'ENAMI',
        suggestionKey: 'b2b_faenas.clarify_doc_enami',
    },
    ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN: {
        remediationTab: 'ENAMI',
        suggestionKey: 'b2b_faenas.clarify_doc_enami',
    },
    ENAMI_CORP_CERT_EXPIRED_90D: {
        remediationTab: 'ENAMI',
        suggestionKey: 'b2b_faenas.clarify_doc_enami',
    },
    ENAMI_THIRD_PARTY_DURATION_UNDER_1Y: {
        remediationTab: 'ENAMI',
        suggestionKey: 'b2b_faenas.clarify_doc_enami',
    },
    COMERCIAL_QUOTA_EXCEEDS_TPM: {
        remediationTab: 'PODERES_COMPRA',
        suggestionKey: 'b2b_faenas.clarify_doc_offtake',
    },
    OFFTAKE_DEADLINE_EXPIRED: {
        remediationTab: 'PODERES_COMPRA',
        suggestionKey: 'b2b_faenas.clarify_doc_offtake',
    },
    DM_EXCEEDS_1000_TPM_DS1_2024: {
        remediationTab: 'INSTRUMENTO',
        suggestionKey: 'b2b_faenas.clarify_doc_instrument_expired',
    },
    CLOSURE_PLAN_MISSING: {
        remediationTab: 'INSTRUMENTO',
        suggestionKey: 'b2b_faenas.clarify_doc_instrument_unverified',
    },
    CLOSURE_PLAN_EXPIRY_UNVERIFIED: {
        remediationTab: 'INSTRUMENTO',
        suggestionKey: 'b2b_faenas.clarify_doc_instrument_unverified',
    },
    MISSING_PATENT_PAYER_CLAUSE: {
        remediationTab: 'TIPO_USO',
        suggestionKey: 'b2b_faenas.clarify_doc_default',
    },
    INVALID_CHILEAN_RUT_MOD11: {
        remediationTab: 'DOMINIO',
        suggestionKey: 'b2b_faenas.clarify_doc_default',
    },
};

function resolveAlertTabByCategory(category?: string | null): FaenaTab | null {
    switch (String(category || '').toUpperCase()) {
        case 'ENAMI_PADRON':
            return 'ENAMI';
        case 'BUYER_CONTRACT_DEADLINE':
            return 'PODERES_COMPRA';
        case 'TGR_PATENT':
        case 'CROSS_PILLAR_CONFLICT':
            return 'PATENTE';
        case 'CDV_ENAMI_AGING':
        case 'CONCESSION_STATUS':
            return 'DOMINIO';
        case 'THIRD_PARTY_CONTRACT':
        case 'THIRD_PARTY_TITLE':
            return 'TIPO_USO';
        case 'SERNAGEOMIN_RESOLUTION':
            return 'INSTRUMENTO';
        case 'DS594_HYPOBARIA':
        case 'SITE_LOCATION':
            return 'UBICACION';
        default:
            return null;
    }
}

/**
 * Fuente única cliente para enrutar alertas/hallazgos a su pestaña de remediación
 * y documento aclaratorio sugerido (unifica `resolveAlertClarificationMeta` + `resolveAlertTargetTab`).
 */
export function resolveAlertClarificationMeta(
    alertOrCode?: string | Partial<ComplianceAlert> | null
): AlertClarificationMapping {
    const isObj = Boolean(alertOrCode && typeof alertOrCode === 'object');
    const code = String(isObj ? (alertOrCode as Partial<ComplianceAlert>).ruleCode || '' : alertOrCode || '')
        .trim()
        .toUpperCase();
    const explicitTab = isObj
        ? ((alertOrCode as Partial<ComplianceAlert>).remediationTab as FaenaTab | undefined)
        : undefined;
    const categoryTab = isObj
        ? resolveAlertTabByCategory((alertOrCode as Partial<ComplianceAlert>).category)
        : null;

    const mapped = ALERT_CLARIFICATION_RULE_MAP[code];
    if (mapped) {
        return {
            ruleCode: code,
            ...mapped,
            remediationTab: explicitTab || mapped.remediationTab,
        };
    }

    const suggestionKey =
        code.startsWith('ENAMI_')
            ? 'b2b_faenas.clarify_doc_enami'
            : code.startsWith('OFFTAKE_') || code.startsWith('COMERCIAL_')
              ? 'b2b_faenas.clarify_doc_offtake'
              : 'b2b_faenas.clarify_doc_default';

    if (explicitTab) {
        return { ruleCode: code, remediationTab: explicitTab, suggestionKey };
    }
    if (categoryTab) {
        return { ruleCode: code, remediationTab: categoryTab, suggestionKey };
    }
    if (code.startsWith('THIRD_PARTY') || code.includes('VALIDITY') || code.includes('ART169')) {
        return {
            ruleCode: code,
            remediationTab: 'TIPO_USO',
            suggestionKey: 'b2b_faenas.clarify_doc_default',
        };
    }
    if (code.startsWith('TGR_') || code.includes('PATENT') || code.includes('ROL_')) {
        return {
            ruleCode: code,
            remediationTab: 'PATENTE',
            suggestionKey: 'b2b_faenas.clarify_doc_default',
        };
    }
    if (code.startsWith('CDV_') || code.includes('EXPLORATION') || code.includes('DATUM')) {
        return {
            ruleCode: code,
            remediationTab: 'DOMINIO',
            suggestionKey: 'b2b_faenas.clarify_doc_default',
        };
    }
    if (code.startsWith('INSTRUMENT') || code.includes('CLOSURE_PLAN') || code.startsWith('DM_EXCEEDS')) {
        return {
            ruleCode: code,
            remediationTab: 'INSTRUMENTO',
            suggestionKey: 'b2b_faenas.clarify_doc_default',
        };
    }
    if (
        code.includes('COORD') ||
        code.includes('COMMUNE_CONFLICT') ||
        code.includes('LOCATION') ||
        code.includes('HIPOBARIA')
    ) {
        return {
            ruleCode: code,
            remediationTab: 'UBICACION',
            suggestionKey: 'b2b_faenas.clarify_doc_default',
        };
    }
    if (code.startsWith('ENAMI_')) {
        return {
            ruleCode: code,
            remediationTab: 'ENAMI',
            suggestionKey: 'b2b_faenas.clarify_doc_enami',
        };
    }
    if (code.startsWith('OFFTAKE_') || code.startsWith('COMERCIAL_')) {
        return {
            ruleCode: code,
            remediationTab: 'PODERES_COMPRA',
            suggestionKey: 'b2b_faenas.clarify_doc_offtake',
        };
    }
    return {
        ruleCode: code,
        remediationTab: 'OVERVIEW',
        suggestionKey: 'b2b_faenas.clarify_doc_default',
    };
}

export function resolveAlertTargetTab(al: Partial<ComplianceAlert>): FaenaTab | null {
    const tab = resolveAlertClarificationMeta(al).remediationTab;
    return tab === 'OVERVIEW' && !al.remediationTab ? null : tab;
}

export function isAlertForFaenaTab(alertCode: string | undefined | null, tab: FaenaTab): boolean {
    if (!alertCode) return false;
    const target = resolveAlertClarificationMeta(alertCode).remediationTab;
    return target === tab;
}

export interface TabClarificationDisplayItem {
    key: string;
    title: string;
    linkedAlertCode: string;
    resolutionStatus: ClarificationResolutionStatus;
    casSha256: string;
    originalBytes: number;
    optimizedBytes: number;
    savingsPct: number;
}

export function collectClarificationDocsForTab(
    tab: FaenaTab,
    project: MiningProjectProfile,
    legalDocuments: MiningProjectDetailResponse['legalDocuments'] = []
): TabClarificationDisplayItem[] {
    const byKey = new Map<string, TabClarificationDisplayItem>();

    const projectDocs = Array.isArray(project.clarificationDocuments)
        ? project.clarificationDocuments
        : [];
    for (const doc of projectDocs) {
        if (!isAlertForFaenaTab(doc.linkedAlertCode, tab)) continue;
        const key = `${doc.casSha256}_${doc.linkedAlertCode}`;
        byKey.set(key, {
            key,
            title: doc.documentTitle || doc.filename,
            linkedAlertCode: doc.linkedAlertCode,
            resolutionStatus: doc.resolutionStatus || 'ATTACHED_PENDING_REVIEW',
            casSha256: doc.casSha256,
            originalBytes: doc.originalBytes,
            optimizedBytes: doc.optimizedBytes,
            savingsPct: doc.savingsPct,
        });
    }

    for (const ld of legalDocuments || []) {
        if (String(ld.documentCategory) !== 'ACLARACION_DOCUMENTAL') continue;
        if (!isAlertForFaenaTab(ld.linkedAlertCode, tab)) continue;
        const alertCode = String(ld.linkedAlertCode || '').trim();
        const key = `${ld.casSha256}_${alertCode}`;
        if (!byKey.has(key)) {
            byKey.set(key, {
                key,
                title: ld.documentTitle || ld.originalFilename || `DOC_${ld.casSha256.slice(0, 8)}.pdf`,
                linkedAlertCode: alertCode,
                resolutionStatus: ld.resolutionStatus || 'ATTACHED_PENDING_REVIEW',
                casSha256: ld.casSha256,
                originalBytes: ld.originalBytes,
                optimizedBytes: ld.optimizedBytes,
                savingsPct: ld.savingsPct,
            });
        }
    }

    return Array.from(byKey.values());
}
