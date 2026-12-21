import type {
    CdvFreshnessStatus,
    DynamicFactSeverity,
} from '../../../contracts/mining-projects.contracts';
import { parseChileanDateToIso } from '../ChileanLegalDateParser';
import { DAY_MS, type EvaluatedComplianceAlert } from './types';


/**
 * Evaluador unificado de frescura de CDV (`AGING_61_75` / `AGING_76_90`).
 */
export function evaluateCdvFreshnessUnified(
    cdvIssueDate?: string | null,
    nowMs: number = Date.now()
): CdvFreshnessStatus {
    const ms = parseDateUtcMs(cdvIssueDate);
    if (ms === null) return 'MISSING_DATE';
    const d = new Date(nowMs);
    const todayUtcMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const ageDays = Math.floor((todayUtcMs - ms) / DAY_MS);
    if (ageDays > 90) return 'OBSOLETE_90D';
    if (ageDays >= 76) return 'AGING_76_90';
    if (ageDays >= 61) return 'AGING_61_75';
    return 'VALID';
}


export function sanitizeIdPart(raw: string): string {
    return (
        String(raw || '')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, '_')
            .slice(0, 48) || 'item'
    );
}

export function cleanTaxId(raw?: unknown): string {
    return String(raw || '')
        .replace(/[\s.-]/g, '')
        .trim()
        .toUpperCase();
}

export function parseDateUtcMs(raw?: unknown): number | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isFinite(ms) ? ms : null;
}

export function parseStrictIsoDateUtcMs(raw?: unknown): number | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!/^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/.test(trimmed)) return null;
    const validIso = parseChileanDateToIso(trimmed.slice(0, 10));
    if (!validIso) return null;
    return parseDateUtcMs(validIso);
}

export function formatDateIso(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Formatea una fecha ISO (`YYYY-MM-DD` o timestamp ISO) al estándar chileno `DD-MM-YYYY`
 * para mensajes humanos (`title`, `summary`, `message`, `detail`).
 * Los campos estructurados `dueDate` / `expiryDate` permanecen en ISO `YYYY-MM-DD`.
 */
export function formatChileanDateDdMmYyyy(iso?: string | null): string {
    const clean = String(iso || '').trim();
    if (!clean) return '';
    const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    const cl = clean.match(/^(\d{2})[/-](\d{2})[/-](\d{4})/);
    if (cl) return `${cl[1]}-${cl[2]}-${cl[3]}`;
    return clean;
}

const ISO_DATE_IN_TEXT_REGEX = /\b((?:19|20)\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g;

export function replaceIsoDatesWithChilean(text: string): string {
    return String(text || '').replace(
        ISO_DATE_IN_TEXT_REGEX,
        (_match, yyyy: string, mm: string, dd: string) => `${dd}-${mm}-${yyyy}`
    );
}

export function normalizeMiningText(raw?: unknown): string {
    return String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .replace(/\b(\d+)\s*\/\s*(\d+)\b.*$/g, '')
        .replace(/[.,;:/\-()[\]"'°º]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function extractConcessionRoot(normName: string): string {
    return normName
        .replace(/\bDEL\s+\d+\s+AL\s+\d+\b.*$/i, '')
        .replace(/\b\d+\s+AL\s+\d+\b.*$/i, '')
        .replace(/\bPERTENENCIAS?\b.*$/i, '')
        .replace(/\bGRUPO\b.*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
}

export function normalizeCommuneName(raw?: unknown): string {
    return normalizeMiningText(raw)
        .replace(/^(COMUNA DE|ILUSTRE MUNICIPALIDAD DE|MUNICIPALIDAD DE)\s+/, '')
        .trim();
}

export function concessionNamesShareRoot(cdvRaw: string, tgrRaw: string): boolean {
    const cdvNorm = normalizeMiningText(cdvRaw);
    const tgrNorm = normalizeMiningText(tgrRaw);
    if (!cdvNorm || !tgrNorm) return true;
    if (cdvNorm === tgrNorm) return true;
    if (cdvNorm.startsWith(`${tgrNorm} `) || tgrNorm.startsWith(`${cdvNorm} `)) return true;

    const cdvRoot = extractConcessionRoot(cdvNorm);
    const tgrRoot = extractConcessionRoot(tgrNorm);
    if (!cdvRoot || !tgrRoot) return true;
    if (cdvRoot === tgrRoot) return true;
    if (cdvRoot.startsWith(`${tgrRoot} `) || tgrRoot.startsWith(`${cdvRoot} `)) return true;

    const minLen = Math.min(cdvRoot.length, tgrRoot.length);
    if (minLen >= 6 && (cdvRoot.startsWith(tgrRoot) || tgrRoot.startsWith(cdvRoot))) {
        return true;
    }
    return false;
}

export function normalizeRegistryNumber(raw?: unknown): string {
    const clean = String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toUpperCase()
        .replace(/\s+/g, ' ');
    if (!clean) return '';
    return clean.replace(/^0+(?=\d)/, '');
}

export function normalizeConservadorName(raw?: unknown): string {
    return normalizeMiningText(raw)
        .replace(
            /^(?:CBR|CM|CONSERVADOR(?:\s+DE\s+BIENES\s+RAICES)?(?:\s+Y\s+MINAS)?(?:\s+DE\s+MINAS)?(?:\s+DE)?)\s+/,
            ''
        )
        .replace(/^DE\s+/, '')
        .trim();
}

export const ENTITY_STOPWORDS = new Set([
    'SLM',
    'SPA',
    'LTDA',
    'LIMITADA',
    'SA',
    'EIRL',
    'MINERA',
    'CIA',
    'COMPANIA',
    'DE',
    'DEL',
    'LA',
    'LAS',
    'LOS',
    'Y',
]);

export function extractSignificantEntityTokens(raw?: unknown): string[] {
    let norm = String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .replace(/[.,;:/\-()[\]"'°º]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!norm) return [];
    norm = norm
        .replace(/\bSOCIEDAD\s+LEGAL\s+MINERA\b/g, ' ')
        .replace(/\bS\s+L\s+M\b/g, ' ')
        .replace(/\bS\s+P\s+A\b/g, ' ')
        .replace(/\bE\s+I\s+R\s+L\b/g, ' ')
        .replace(/\bS\s+A\b/g, ' ');
    const tokens = norm
        .split(/\s+/)
        .map((tok) => tok.trim())
        .filter((tok) => tok.length > 0 && !ENTITY_STOPWORDS.has(tok));
    return Array.from(new Set(tokens));
}

export function entityNamesMatchSignificantTokens(ownerRaw?: unknown, grantorRaw?: unknown): boolean {
    const ownerTokens = extractSignificantEntityTokens(ownerRaw);
    const grantorTokens = extractSignificantEntityTokens(grantorRaw);
    const minCount = Math.min(ownerTokens.length, grantorTokens.length);
    if (minCount === 0) return false;
    const grantorSet = new Set(grantorTokens);
    let shared = 0;
    for (const token of ownerTokens) {
        if (grantorSet.has(token)) shared += 1;
    }
    const requiredMatches = minCount === 1 ? 1 : 2;
    return shared >= requiredMatches;
}


export function severityRank(severity: DynamicFactSeverity): number {
    if (severity === 'CRITICAL') return 0;
    if (severity === 'ATTENTION') return 1;
    return 2;
}

export function sortAlertsForSummary(alerts: EvaluatedComplianceAlert[]): EvaluatedComplianceAlert[] {
    return [...alerts].sort((a, b) => {
        if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
        const sevDiff = severityRank(a.severity) - severityRank(b.severity);
        if (sevDiff !== 0) return sevDiff;
        const aDays = typeof a.daysRemaining === 'number' ? a.daysRemaining : Number.MAX_SAFE_INTEGER;
        const bDays = typeof b.daysRemaining === 'number' ? b.daysRemaining : Number.MAX_SAFE_INTEGER;
        if (aDays !== bDays) return aDays - bDays;
        return a.alertId.localeCompare(b.alertId);
    });
}


export function isLegalEntityMiningName(raw?: unknown): boolean {
    const norm = String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase();
    return /\b(?:SLM|S\s*\.?\s*L\s*\.?\s*M\s*\.?|SOCIEDAD\s+LEGAL\s+MINERA|SPA|S\s*\.?\s*P\s*\.?\s*A\s*\.?|LTDA|LIMITADA|EIRL|S\s*\.?\s*A\s*\.?|SOCIEDAD\s+CONTRACTUAL\s+MINERA|SCM|COMUNIDAD\s+MINERA)\b/.test(
        norm
    );
}

export function extractGrantorCandidates(
    thirdPartyContract: Record<string, any> | null
): Array<{ name: string; taxId: string }> {
    if (!thirdPartyContract) return [];
    const candidates: Array<{ name: string; taxId: string }> = [];
    if (Array.isArray(thirdPartyContract.grantors)) {
        for (const item of thirdPartyContract.grantors) {
            if (typeof item === 'string' && item.trim()) {
                candidates.push({ name: item.trim(), taxId: '' });
            } else if (item && typeof item === 'object') {
                const name = String(item.grantorName || item.fullName || item.name || '').trim();
                const taxId = String(item.grantorTaxId || item.taxId || item.rut || '').trim();
                if (name || taxId) candidates.push({ name, taxId });
            }
        }
    }
    const primaryName = String(thirdPartyContract.grantorName || '').trim();
    const primaryTaxId = String(thirdPartyContract.grantorTaxId || '').trim();
    if (primaryName || primaryTaxId) {
        const alreadyIncluded = candidates.some(
            (c) =>
                (primaryName && normalizeMiningText(c.name) === normalizeMiningText(primaryName)) ||
                (primaryTaxId && cleanTaxId(c.taxId) === cleanTaxId(primaryTaxId))
        );
        if (!alreadyIncluded) {
            candidates.unshift({ name: primaryName, taxId: primaryTaxId });
        }
    }
    return candidates;
}

