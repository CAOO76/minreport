import type { CanonicalGeoFix } from '../../../contracts/geo.contracts';
import type {
    ClarificationDocument,
    ClarificationResolutionStatus,
    InstrumentCategory,
    MiningProjectProfile,
    ProjectOperationalStatus,
    StepUpActionType,
    TgrDocumentSubtype,
} from '../../../contracts/mining-projects.contracts';
import type { HitlComparisonDiffItem } from '../../common/HitlDiffList';
import type { AdminStepUpOtpConfirmResult } from '../AdminStepUpOtpModal';
import {
    formatBytesCompact,
    type DocumentExtractionPreviewResponse,
    type MiningProjectDetailResponse,
    type OnboardingAuditAlertItem,
    type TgrPatentStructuredProposal,
} from '../../../services/b2bProjectsService';

export const FAENAS_LBL =
    'block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6] mb-fib-8';

export const FAENAS_INP =
    'w-full min-h-[48px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] px-fib-13 py-fib-8 text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6] focus:outline-none focus:border-[#C68346] rounded-none shadow-none transition-colors disabled:opacity-50 select-text';

export const FAENAS_FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed';

export const FAENAS_PRIMARY_BTN =
    'min-h-[48px] px-fib-21 py-fib-8 bg-[#C68346] hover:opacity-90 text-[#000000] font-mono text-microcopy font-bold uppercase border-0 cursor-pointer rounded-none shadow-none transition-opacity disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center justify-center gap-fib-8';

export type FaenaTab =
    | 'OVERVIEW'
    | 'DOMINIO'
    | 'PATENTE'
    | 'TIPO_USO'
    | 'INSTRUMENTO'
    | 'UBICACION';

export type FaenaListFilter = 'ALL' | 'ALERTS' | 'PEC' | 'DECLARACION_MINERA' | 'PROYECTO';

export type InstrumentSimpleCategory = 'PROYECTO' | 'PEC' | 'DECLARACION_MINERA';

export interface PendingStepUpAction {
    actionType: StepUpActionType;
    title: string;
    description?: string;
    payloadForHash: unknown;
    comparisonDiff?: HitlComparisonDiffItem[];
    granularSelection?: boolean;
    execute: (res: AdminStepUpOtpConfirmResult) => Promise<void>;
}

export const REGIONS_CL = [
    'Arica y Parinacota',
    'Tarapacá',
    'Antofagasta',
    'Atacama',
    'Coquimbo',
    'Valparaíso',
    'Metropolitana',
    "O'Higgins",
    'Maule',
    'Ñuble',
    'Biobío',
    'La Araucanía',
    'Los Ríos',
    'Los Lagos',
    'Aysén',
    'Magallanes',
] as const;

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

export function hasProjectLocation(project: MiningProjectProfile): boolean {
    if (project.hasLocation === true) return true;
    if (extractCoordsFromProject(project)) return true;
    if (extractUtmFromProject(project)) return true;
    if (Boolean(project.commune && project.commune.trim().length >= 2)) return true;
    return false;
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

const PRIVATE_ECONOMIC_PATTERN =
    /ECONOM|CANON|REGAL|NSR|PRECIO|TARIF|PAGO|MONTO|VALOR|CUOTA|RENTA|COMERCIAL_PRIV|ROYALTY/i;

export function isPrivateEconomicFact(section?: string, label?: string): boolean {
    return (
        PRIVATE_ECONOMIC_PATTERN.test(section || '') ||
        PRIVATE_ECONOMIC_PATTERN.test(label || '')
    );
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

function parsePositiveNumber(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
    if (typeof raw !== 'string') return null;
    const cleaned = raw
        .replace(/ha|hect[aá]reas?/gi, '')
        .replace(/\./g, '')
        .replace(',', '.')
        .trim();
    const m = cleaned.match(/\d+(?:\.\d+)?/);
    if (!m) return null;
    const n = Number(m[0]);
    return Number.isFinite(n) && n > 0 ? n : null;
}

function extractRolAndSurfaceFromPreview(
    preview?: DocumentExtractionPreviewResponse | null,
    isTgrDoc: boolean = false
): { rol: string | null; surfaceHa: number | null } {
    if (!preview?.extraction) return { rol: null, surfaceHa: null };
    const ext = preview.extraction;
    const sp = ext.structuredProposal || {};
    const tgrRaw = (sp.tgrPatent || {}) as Record<string, any>;
    const tenureRaw = (sp.tenure || {}) as Record<string, any>;
    const sernRaw = (sp.sernageomin || {}) as Record<string, any>;

    let rol: string | null = null;
    let surfaceHa: number | null = null;

    if (isTgrDoc) {
        const subtype = resolveTgrDocumentSubtype(tgrRaw);
        if (subtype !== 'COMPROBANTE_TRANSACCION') {
            const candidate = String(tgrRaw.rolNacionalMinero || '').trim();
            if (candidate) rol = candidate;
            const s = parsePositiveNumber(tgrRaw.surfaceHa);
            if (s !== null) surfaceHa = s;
        }
    }

    if (!rol) {
        const tRol = String(tenureRaw.rolNacionalMinero || sernRaw.rolNacionalMinero || '').trim();
        if (tRol) rol = tRol;
    }
    if (surfaceHa === null) {
        const tSurf = parsePositiveNumber(tenureRaw.surfaceHa ?? sernRaw.surfaceHa);
        if (tSurf !== null) surfaceHa = tSurf;
    }

    const candidates: Array<{ fieldPath?: string; field?: string; label?: string; value?: unknown; suggested?: unknown }> = [
        ...(Array.isArray(ext.proposedFields) ? ext.proposedFields : []),
        ...(Array.isArray(ext.criticalFacts) ? ext.criticalFacts : []),
        ...(Array.isArray(ext.additionalFacts) ? ext.additionalFacts : []),
        ...(Array.isArray(ext.digest?.criticalFacts) ? ext.digest.criticalFacts : []),
        ...(Array.isArray(ext.instrumentDigest?.criticalFacts) ? ext.instrumentDigest.criticalFacts : []),
    ];

    for (const item of candidates) {
        const path = String(item.fieldPath || item.field || '').toLowerCase();
        const label = String(item.label || '').toLowerCase();
        const rawVal = item.value ?? item.suggested;
        const valStr = String(rawVal || '').trim();
        if (!valStr) continue;

        if (!rol) {
            const isExplicitRolPath = path.includes('rolnacionalminero');
            const isExplicitRolLabel =
                /\brol\s+nacional\s+minero\b|\brol\s+minero\b/i.test(label) &&
                !/\brut\b/i.test(label);
            if ((isExplicitRolPath || isExplicitRolLabel) && !isTgrDoc) {
                rol = valStr;
            } else if (
                (isExplicitRolPath || isExplicitRolLabel) &&
                isTgrDoc &&
                resolveTgrDocumentSubtype(tgrRaw) !== 'COMPROBANTE_TRANSACCION'
            ) {
                rol = valStr;
            }
        }

        if (surfaceHa === null) {
            const isSurfPath = path.includes('surfaceha');
            const isSurfLabel = /superficie|hect[aá]rea/i.test(label);
            if (isSurfPath || isSurfLabel) {
                const parsed = parsePositiveNumber(rawVal);
                if (parsed !== null) surfaceHa = parsed;
            }
        }
    }

    return { rol, surfaceHa };
}

export type GlobalGapCode =
    | 'MISSING_CDV'
    | 'MISSING_TGR_CERTIFICATE'
    | 'MISSING_TGR_CURRENT_PERIOD'
    | 'MISSING_THIRD_PARTY_TITLE'
    | 'MISSING_SERNAGEOMIN_INSTRUMENT';

export type GlobalGapUploadTarget =
    | 'CDV'
    | 'TGR_CERTIFICADO'
    | 'TGR_COMPROBANTE'
    | 'THIRD_PARTY'
    | 'INSTRUMENT';

export interface GlobalRegistrationGap {
    code: GlobalGapCode;
    uploadTarget: GlobalGapUploadTarget;
    missingFields: string[];
    severity: 'CRITICAL' | 'ATTENTION';
    requiredYear?: number;
}

export interface GlobalRegistrationGapInput {
    cdvPreview?: DocumentExtractionPreviewResponse | null;
    tgrPreview?: DocumentExtractionPreviewResponse | null;
    tgrComplementPreview?: DocumentExtractionPreviewResponse | null;
    thirdPreview?: DocumentExtractionPreviewResponse | null;
    instPreview?: DocumentExtractionPreviewResponse | null;
    isThirdPartyFlow?: boolean;
    instrumentCategory?: InstrumentCategory;
    nowMs?: number;
}

export interface GlobalRegistrationGapResult {
    gaps: GlobalRegistrationGap[];
    resolvedRol: string | null;
    resolvedSurfaceHa: number | null;
    combinedPaidYears: number[];
    tgrEval: TgrPatentClientEvaluation;
    hasReceiptTaxIdMismatch: boolean;
}

export function evaluateGlobalRegistrationGaps(
    input: GlobalRegistrationGapInput
): GlobalRegistrationGapResult {
    const {
        cdvPreview,
        tgrPreview,
        tgrComplementPreview,
        thirdPreview,
        instPreview,
        isThirdPartyFlow = false,
        instrumentCategory = 'PROYECTO_DISENO',
        nowMs = Date.now(),
    } = input;

    const extracted = [
        extractRolAndSurfaceFromPreview(tgrPreview, true),
        extractRolAndSurfaceFromPreview(tgrComplementPreview, true),
        extractRolAndSurfaceFromPreview(cdvPreview, false),
        extractRolAndSurfaceFromPreview(thirdPreview, false),
        extractRolAndSurfaceFromPreview(instPreview, false),
    ];

    const resolvedRol = extracted.find((e) => Boolean(e.rol))?.rol || null;
    const resolvedSurfaceHa = extracted.find((e) => e.surfaceHa !== null)?.surfaceHa ?? null;

    const tgrPreviews = [tgrPreview, tgrComplementPreview].filter(
        (p): p is DocumentExtractionPreviewResponse => Boolean(p)
    );
    const certPreview =
        tgrPreviews.find(
            (p) =>
                resolveTgrDocumentSubtype(p.extraction.structuredProposal?.tgrPatent) ===
                'CERTIFICADO_PAGO'
        ) || null;
    const receiptPreview =
        tgrPreviews.find(
            (p) =>
                resolveTgrDocumentSubtype(p.extraction.structuredProposal?.tgrPatent) ===
                'COMPROBANTE_TRANSACCION'
        ) || null;

    const certTaxId = cleanTaxIdSimple(certPreview?.extraction.structuredProposal?.tgrPatent?.ownerTaxId);
    const receiptTaxId = cleanTaxIdSimple(
        receiptPreview?.extraction.structuredProposal?.tgrPatent?.ownerTaxId
    );
    const hasReceiptTaxIdMismatch = Boolean(certTaxId && receiptTaxId && certTaxId !== receiptTaxId);

    const yearSet = new Set<number>();
    if (hasReceiptTaxIdMismatch && certPreview) {
        resolveTgrPaidYearsFromRaw(certPreview.extraction.structuredProposal?.tgrPatent).forEach((y) =>
            yearSet.add(y)
        );
    } else {
        for (const p of tgrPreviews) {
            resolveTgrPaidYearsFromRaw(p.extraction.structuredProposal?.tgrPatent).forEach((y) =>
                yearSet.add(y)
            );
        }
    }
    const combinedPaidYears = Array.from(yearSet).sort((a, b) => a - b);
    const tgrEval = evaluateTgrPatentClientStatus(combinedPaidYears, nowMs);

    const gaps: GlobalRegistrationGap[] = [];

    if (!cdvPreview) {
        gaps.push({
            code: 'MISSING_CDV',
            uploadTarget: 'CDV',
            missingFields: ['CDV'],
            severity: 'CRITICAL',
        });
    }

    if (!resolvedRol || resolvedSurfaceHa === null) {
        const missingFields: string[] = [];
        if (!resolvedRol) missingFields.push('ROL_NACIONAL_MINERO');
        if (resolvedSurfaceHa === null) missingFields.push('SURFACE_HA');
        gaps.push({
            code: 'MISSING_TGR_CERTIFICATE',
            uploadTarget: 'TGR_CERTIFICADO',
            missingFields,
            severity: 'CRITICAL',
        });
    }

    const hasAnyTgr = tgrPreviews.length > 0;
    const needsCurrentTgrPeriod = hasAnyTgr
        ? tgrEval.status === 'OVERDUE' || tgrEval.status === 'MISSING'
        : instrumentCategory !== 'PROYECTO_DISENO';

    if (needsCurrentTgrPeriod) {
        gaps.push({
            code: 'MISSING_TGR_CURRENT_PERIOD',
            uploadTarget: 'TGR_COMPROBANTE',
            missingFields: ['PATENT_PERIOD'],
            severity: 'CRITICAL',
            requiredYear: tgrEval.requiredYear,
        });
    }

    if (isThirdPartyFlow && !thirdPreview) {
        gaps.push({
            code: 'MISSING_THIRD_PARTY_TITLE',
            uploadTarget: 'THIRD_PARTY',
            missingFields: ['THIRD_PARTY_TITLE'],
            severity: 'CRITICAL',
        });
    }

    if (instrumentCategory !== 'PROYECTO_DISENO' && !instPreview) {
        gaps.push({
            code: 'MISSING_SERNAGEOMIN_INSTRUMENT',
            uploadTarget: 'INSTRUMENT',
            missingFields: ['SERNAGEOMIN_INSTRUMENT'],
            severity: 'CRITICAL',
        });
    }

    return {
        gaps,
        resolvedRol,
        resolvedSurfaceHa,
        combinedPaidYears,
        tgrEval,
        hasReceiptTaxIdMismatch,
    };
}

export interface ClarificationAttachmentDraft {
    clarificationId?: string;
    linkedAlertCode: string;
    linkedAlertId?: string;
    casSha256: string;
    filename: string;
    originalBytes: number;
    optimizedBytes: number;
    savingsPct: number;
    documentTitle?: string;
    extractedSummary?: string;
    verifiedEffectiveExpiryDate?: string | null;
    verifiedGrantorOrHolderName?: string | null;
    resolutionStatus: ClarificationResolutionStatus;
    uploadedAtIso?: string;
}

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
};

export function resolveAlertClarificationMeta(alertCode?: string | null): AlertClarificationMapping {
    const code = String(alertCode || '').trim().toUpperCase();
    const mapped = ALERT_CLARIFICATION_RULE_MAP[code];
    if (mapped) {
        return { ruleCode: code, ...mapped };
    }
    if (code.startsWith('THIRD_PARTY') || code.includes('VALIDITY')) {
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
    if (code.startsWith('INSTRUMENT')) {
        return {
            ruleCode: code,
            remediationTab: 'INSTRUMENTO',
            suggestionKey: 'b2b_faenas.clarify_doc_default',
        };
    }
    return {
        ruleCode: code,
        remediationTab: 'OVERVIEW',
        suggestionKey: 'b2b_faenas.clarify_doc_default',
    };
}

export function isAlertForFaenaTab(alertCode: string | undefined | null, tab: FaenaTab): boolean {
    if (!alertCode) return false;
    return resolveAlertClarificationMeta(alertCode).remediationTab === tab;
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

const CLARIFICATION_ALIASES_LOCAL: Record<string, readonly string[]> = {
    THIRD_PARTY_CONTRACT_EXPIRED: ['THIRD_PARTY_TITLE_EXPIRED'],
    THIRD_PARTY_TITLE_EXPIRED: ['THIRD_PARTY_CONTRACT_EXPIRED'],
    THIRD_PARTY_CONTRACT_EXPIRING: ['THIRD_PARTY_TITLE_30D', 'THIRD_PARTY_TITLE_90D'],
    THIRD_PARTY_TITLE_30D: ['THIRD_PARTY_CONTRACT_EXPIRING'],
    THIRD_PARTY_TITLE_90D: ['THIRD_PARTY_CONTRACT_EXPIRING'],
    INSTRUMENT_EXPIRING: ['INSTRUMENT_EXPIRING_60D', 'INSTRUMENT_EXPIRING_180D'],
    INSTRUMENT_EXPIRING_60D: ['INSTRUMENT_EXPIRING'],
    INSTRUMENT_EXPIRING_180D: ['INSTRUMENT_EXPIRING'],
    CDV_AGING_60D: ['CDV_AGING_61_75D', 'CDV_AGING_76_90D'],
    CDV_AGING_61_75D: ['CDV_AGING_60D'],
    CDV_AGING_76_90D: ['CDV_AGING_60D'],
    EXPLORATION_STAGE_MISMATCH: ['CONCESSION_EXPLORATION_ONLY'],
    CONCESSION_EXPLORATION_ONLY: ['EXPLORATION_STAGE_MISMATCH'],
};

const LOCAL_ENTITY_STOPWORDS = new Set([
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

function extractSignificantEntityTokensLocal(raw?: string | null): string[] {
    const norm = normalizeMiningText(raw)
        .replace(/\bSOCIEDAD\s+LEGAL\s+MINERA\b/g, ' ')
        .replace(/\bS\s+L\s+M\b/g, ' ')
        .replace(/\bS\s+P\s+A\b/g, ' ')
        .replace(/\bE\s+I\s+R\s+L\b/g, ' ')
        .replace(/\bS\s+A\b/g, ' ');
    return Array.from(
        new Set(
            norm
                .split(/\s+/)
                .map((tok) => tok.trim())
                .filter((tok) => tok.length > 0 && !LOCAL_ENTITY_STOPWORDS.has(tok))
        )
    );
}

function entityNamesMatchLocal(ownerRaw?: string | null, grantorRaw?: string | null): boolean {
    const ownerTokens = extractSignificantEntityTokensLocal(ownerRaw);
    const grantorTokens = extractSignificantEntityTokensLocal(grantorRaw);
    const minLen = Math.min(ownerTokens.length, grantorTokens.length);
    if (minLen === 0) return false;
    const set = new Set(grantorTokens);
    let shared = 0;
    for (const tok of ownerTokens) {
        if (set.has(tok)) shared += 1;
    }
    return shared >= (minLen === 1 ? 1 : 2);
}

export function evaluateLocalCrossDocumentConflicts(input: {
    cdvPreview?: DocumentExtractionPreviewResponse | null;
    tgrPreview?: DocumentExtractionPreviewResponse | null;
    tgrComplementPreview?: DocumentExtractionPreviewResponse | null;
    instPreview?: DocumentExtractionPreviewResponse | null;
    isThirdPartyFlow?: boolean;
    thirdGrantorName?: string | null;
    thirdGrantorTaxId?: string | null;
    thirdEndDate?: string | null;
    thirdIsIndefinite?: boolean;
    instrumentCategory?: InstrumentCategory;
    clarificationDocs?: ClarificationDocument[];
}): OnboardingAuditAlertItem[] {
    const candidates: OnboardingAuditAlertItem[] = [];
    const cdvTenure = (input.cdvPreview?.extraction.structuredProposal?.tenure || {}) as Record<
        string,
        any
    >;
    const tgrRaw = (input.tgrPreview?.extraction.structuredProposal?.tgrPatent || {}) as Record<
        string,
        any
    >;
    const tgrCompRaw = (input.tgrComplementPreview?.extraction.structuredProposal?.tgrPatent ||
        {}) as Record<string, any>;

    const cdvFresh = evaluateCdvFreshness(String(cdvTenure.cdvIssueDate || '').slice(0, 10));
    if (
        cdvFresh.level === 'OBSOLETE_90D' ||
        input.cdvPreview?.extraction.cdvFreshnessStatus === 'OBSOLETE_90D'
    ) {
        candidates.push({
            alertId: 'local_cdv_obsolete_90d',
            category: 'CDV_ENAMI_AGING',
            ruleCode: 'CDV_OBSOLETE_90D',
            severity: 'CRITICAL',
            blocking: input.instrumentCategory !== 'PROYECTO_DISENO',
            remediationTab: 'DOMINIO',
            title: `CDV emitido hace ${cdvFresh.ageDays ?? '> 90'} días supera el tope de 90 días.`,
        });
    } else if (cdvFresh.level === 'AGING_76_90' || cdvFresh.level === 'AGING_61_75') {
        candidates.push({
            alertId: 'local_cdv_aging',
            category: 'CDV_ENAMI_AGING',
            ruleCode: cdvFresh.level === 'AGING_76_90' ? 'CDV_AGING_76_90D' : 'CDV_AGING_61_75D',
            severity: cdvFresh.level === 'AGING_76_90' ? 'CRITICAL' : 'ATTENTION',
            blocking: false,
            remediationTab: 'DOMINIO',
            title: `CDV emitido hace ${cdvFresh.ageDays} días próximo al tope de 90 días.`,
        });
    }

    if (String(cdvTenure.concessionType || '').toUpperCase() === 'EXPLORATION') {
        candidates.push({
            alertId: 'local_exploration_stage',
            category: 'CONCESSION_STATUS',
            ruleCode: 'CONCESSION_EXPLORATION_ONLY',
            severity: input.instrumentCategory !== 'PROYECTO_DISENO' ? 'CRITICAL' : 'ATTENTION',
            blocking: input.instrumentCategory !== 'PROYECTO_DISENO',
            remediationTab: 'DOMINIO',
            title: 'Concesión de exploración (pedimento/manifestación) no habilita explotación minera.',
        });
    }

    const gapEval = evaluateGlobalRegistrationGaps({
        cdvPreview: input.cdvPreview,
        tgrPreview: input.tgrPreview,
        tgrComplementPreview: input.tgrComplementPreview,
        instPreview: input.instPreview,
        isThirdPartyFlow: input.isThirdPartyFlow,
        instrumentCategory: input.instrumentCategory,
    });

    if (gapEval.hasReceiptTaxIdMismatch) {
        candidates.push({
            alertId: 'local_tgr_receipt_taxpayer_mismatch',
            category: 'TGR_PATENT',
            ruleCode: 'TGR_RECEIPT_TAXPAYER_MISMATCH',
            severity: 'CRITICAL',
            blocking: false,
            remediationTab: 'PATENTE',
            title: 'RUT contribuyente del Comprobante TGR difiere del Certificado TGR.',
        });
    }

    const certRaw =
        resolveTgrDocumentSubtype(tgrRaw) === 'CERTIFICADO_PAGO'
            ? tgrRaw
            : resolveTgrDocumentSubtype(tgrCompRaw) === 'CERTIFICADO_PAGO'
              ? tgrCompRaw
              : null;

    if (input.cdvPreview && certRaw) {
        const mismatch = evaluateCdvTgrMismatch(
            cdvTenure.concessionName,
            cdvTenure.commune,
            certRaw.concessionName,
            certRaw.commune
        );
        if (mismatch.hasMismatch) {
            candidates.push({
                alertId: 'local_tgr_cdv_concession_mismatch',
                category: 'TGR_PATENT',
                ruleCode: 'TGR_CDV_CONCESSION_MISMATCH',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'PATENTE',
                title: `Cruce CDV ↔ TGR: concesión o comuna TGR (${certRaw.concessionName || certRaw.commune || '—'}) difiere del CDV (${cdvTenure.concessionName || cdvTenure.commune || '—'}).`,
            });
        }
    }

    if (
        (input.tgrPreview || input.tgrComplementPreview) &&
        gapEval.tgrEval.status === 'OVERDUE'
    ) {
        candidates.push({
            alertId: 'local_tgr_patent_overdue',
            category: 'TGR_PATENT',
            ruleCode: 'TGR_PATENT_OVERDUE',
            severity: 'CRITICAL',
            blocking: false,
            remediationTab: 'PATENTE',
            title: `Patente Minera TGR morosa para período ${gapEval.tgrEval.requiredYear} (Art. 146–149).`,
        });
    }

    if (input.isThirdPartyFlow && input.thirdGrantorName) {
        const ownerName = String(cdvTenure.registeredOwnerName || '').trim();
        const ownerTax = cleanTaxIdSimple(cdvTenure.registeredOwnerTaxId);
        const grantorTax = cleanTaxIdSimple(input.thirdGrantorTaxId);
        const sameTax = Boolean(ownerTax && grantorTax && ownerTax === grantorTax);
        if (
            ownerName &&
            !sameTax &&
            !entityNamesMatchLocal(ownerName, input.thirdGrantorName)
        ) {
            candidates.push({
                alertId: 'local_third_party_grantor_mismatch',
                category: 'THIRD_PARTY_TITLE',
                ruleCode: 'THIRD_PARTY_GRANTOR_CDV_MISMATCH',
                severity: 'ATTENTION',
                blocking: false,
                remediationTab: 'TIPO_USO',
                title: `Otorgante (${input.thirdGrantorName}) difiere del titular inscrito en CDV (${ownerName}).`,
            });
        }
    }

    if (input.isThirdPartyFlow && !input.thirdIsIndefinite && input.thirdEndDate) {
        const days = computeDaysUntilIso(input.thirdEndDate);
        if (days !== null && days <= 0) {
            candidates.push({
                alertId: 'local_third_party_expired',
                category: 'THIRD_PARTY_CONTRACT',
                ruleCode: 'THIRD_PARTY_TITLE_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'TIPO_USO',
                title: `Título habilitante de tercero vencido (${input.thirdEndDate.slice(0, 10)}).`,
            });
        } else if (days !== null && days <= 90) {
            candidates.push({
                alertId: 'local_third_party_expiring',
                category: 'THIRD_PARTY_CONTRACT',
                ruleCode: days <= 30 ? 'THIRD_PARTY_TITLE_30D' : 'THIRD_PARTY_TITLE_90D',
                severity: days <= 30 ? 'CRITICAL' : 'ATTENTION',
                blocking: false,
                remediationTab: 'TIPO_USO',
                title: `Título habilitante de tercero vence en ${days} días (${input.thirdEndDate.slice(0, 10)}).`,
            });
        }
    }

    const instExpiry = String(
        input.instPreview?.extraction.instrumentDigest?.expiryDate ||
            input.instPreview?.extraction.structuredProposal?.sernageomin?.expiryDate ||
            ''
    ).slice(0, 10);
    if (instExpiry) {
        const instDays = computeDaysUntilIso(instExpiry);
        if (instDays !== null && instDays <= 0) {
            candidates.push({
                alertId: 'local_instrument_expired',
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'INSTRUMENT_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'INSTRUMENTO',
                title: `Instrumento SERNAGEOMIN vencido (${instExpiry}).`,
            });
        } else if (instDays !== null && instDays <= 180) {
            candidates.push({
                alertId: 'local_instrument_expiring',
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: instDays <= 60 ? 'INSTRUMENT_EXPIRING_60D' : 'INSTRUMENT_EXPIRING_180D',
                severity: instDays <= 60 ? 'CRITICAL' : 'ATTENTION',
                blocking: false,
                remediationTab: 'INSTRUMENTO',
                title: `Instrumento SERNAGEOMIN vence en ${instDays} días (${instExpiry}).`,
            });
        }
    }

    const docs = input.clarificationDocs || [];
    return candidates.filter((al) => {
        const codeUpper = al.ruleCode.toUpperCase();
        const aliases = CLARIFICATION_ALIASES_LOCAL[codeUpper] || [];
        const matched = docs.find((d) => {
            const dCode = String(d.linkedAlertCode || '').trim().toUpperCase();
            return dCode === codeUpper || aliases.includes(dCode);
        });
        if (!matched) return true;
        return matched.resolutionStatus !== 'RESOLVED_BY_DOC';
    });
}
