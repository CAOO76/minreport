import type { CanonicalGeoFix } from '../../../contracts/geo.contracts';
import type {
    ClarificationResolutionStatus,
    MiningProjectProfile,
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
 * Derivación local determinista de vencimiento para instrumentos SERNAGEOMIN
 * cuando el extractor entrega `resolutionDate` / `art21NoticeDate` + `usefulLifeYears`.
 */
export function deriveInstrumentExpiryLocal(input: {
    explicitExpiryDate?: string | null;
    resolutionDate?: string | null;
    notificationDate?: string | null;
    usefulLifeYears?: unknown;
}): {
    expiryDate: string | null;
    expiryBasis: 'EXPLICIT_DATE' | 'COMPUTED_FROM_USEFUL_LIFE' | 'RELATIVE_FROM_NOTIFICATION' | 'UNVERIFIED';
} {
    const cleanExplicit = String(input.explicitExpiryDate || '').trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(cleanExplicit)) {
        return { expiryDate: cleanExplicit, expiryBasis: 'EXPLICIT_DATE' };
    }
    const years = parseChileanDecimalNumber(input.usefulLifeYears);
    if (years !== null && years > 0 && years <= 200) {
        const cleanRes = String(input.resolutionDate || '').trim().slice(0, 10);
        const cleanNotif = String(input.notificationDate || '').trim().slice(0, 10);
        const months = Math.round(years * 12);
        if (/^\d{4}-\d{2}-\d{2}$/.test(cleanRes)) {
            const derived = addMonthsPreservingEndClient(cleanRes, months);
            if (derived) return { expiryDate: derived, expiryBasis: 'COMPUTED_FROM_USEFUL_LIFE' };
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(cleanNotif)) {
            const derived = addMonthsPreservingEndClient(cleanNotif, months);
            if (derived) return { expiryDate: derived, expiryBasis: 'RELATIVE_FROM_NOTIFICATION' };
        }
    }
    return { expiryDate: null, expiryBasis: 'UNVERIFIED' };
}

export type GlobalGapUploadTarget =
    | 'CDV'
    | 'TGR_CERTIFICADO'
    | 'TGR_COMPROBANTE'
    | 'THIRD_PARTY'
    | 'INSTRUMENT';

export interface LocationHintsLike {
    utmCoordinate?: string | null;
    gpsCoordinate?: string | null;
    lat?: number | null;
    lng?: number | null;
    crsDatum?: string | null;
    datum?: string | null;
    utmZone?: number | string | null;
    eastingM?: number | null;
    northingM?: number | null;
    elevationM?: number | null;
    utmVertices?: Array<Record<string, unknown>> | null;
    commune?: string | null;
    region?: string | null;
    siteSector?: string | null;
    address?: string | null;
    [key: string]: unknown;
}

export interface MergedLocationHints {
    utmCoordinate?: string;
    gpsCoordinate?: string;
    lat?: number;
    lng?: number;
    crsDatum?: string;
    datum?: string;
    utmZone?: number | string;
    eastingM?: number;
    northingM?: number;
    elevationM?: number;
    utmVertices?: Array<Record<string, unknown>>;
    commune?: string;
    region?: string;
    siteSector?: string;
    address?: string;
}

function cleanHintString(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function cleanFiniteCoord(raw: unknown, maxAbs: number): number | undefined {
    if (typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw) <= maxAbs) {
        return raw;
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
        const parsed = parseChileanDecimalNumber(raw);
        if (parsed !== null && Number.isFinite(parsed) && Math.abs(parsed) <= maxAbs) {
            return parsed;
        }
    }
    return undefined;
}

function cleanFiniteElevation(raw: unknown): number | undefined {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= -500 && raw <= 9000) {
        return raw;
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
        const parsed = parseChileanDecimalNumber(raw);
        if (parsed !== null && Number.isFinite(parsed) && parsed >= -500 && parsed <= 9000) {
            return parsed;
        }
    }
    return undefined;
}

function cleanUtmZone(raw: unknown): number | string | undefined {
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 60) {
        return raw;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim().toUpperCase();
        if (trimmed.length > 0) return trimmed;
    }
    return undefined;
}

function cleanPositiveUtmScalar(raw: unknown): number | undefined {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw;
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
        const parsed = parseChileanDecimalNumber(raw);
        if (parsed !== null && Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    }
    return undefined;
}

/**
 * Combina objetos `locationHints` de múltiples pilares campo a campo en orden de precedencia,
 * evitando cortocircuitos destructivos (`||`) que descarten coordenadas o vértices al existir
 * un objeto parcial con solo `commune`.
 */
export function mergeLocationHintsByField(
    hintsList: ReadonlyArray<LocationHintsLike | Record<string, unknown> | null | undefined>
): MergedLocationHints | null {
    const validHints = (hintsList || []).filter(
        (item): item is LocationHintsLike => Boolean(item && typeof item === 'object')
    );
    if (validHints.length === 0) return null;

    const merged: MergedLocationHints = {};

    // Primero buscar pares completos (lat, lng) y (eastingM, northingM) del mismo documento
    for (const hint of validHints) {
        if (merged.lat === undefined && merged.lng === undefined) {
            const lat = cleanFiniteCoord(hint.lat, 90);
            const lng = cleanFiniteCoord(hint.lng, 180);
            if (lat !== undefined && lng !== undefined && (lat !== 0 || lng !== 0)) {
                merged.lat = lat;
                merged.lng = lng;
            }
        }
        if (merged.eastingM === undefined && merged.northingM === undefined) {
            const easting = cleanPositiveUtmScalar(hint.eastingM);
            const northing = cleanPositiveUtmScalar(hint.northingM);
            if (easting !== undefined && northing !== undefined) {
                merged.eastingM = easting;
                merged.northingM = northing;
            }
        }
    }

    // Fusión campo a campo por precedencia sin pisar valores ya resueltos
    for (const hint of validHints) {
        if (merged.utmCoordinate === undefined) {
            const utmCoordinate = cleanHintString(hint.utmCoordinate);
            if (utmCoordinate) merged.utmCoordinate = utmCoordinate;
        }
        if (merged.gpsCoordinate === undefined) {
            const gpsCoordinate = cleanHintString(hint.gpsCoordinate);
            if (gpsCoordinate) merged.gpsCoordinate = gpsCoordinate;
        }
        if (merged.lat === undefined) {
            const lat = cleanFiniteCoord(hint.lat, 90);
            if (lat !== undefined && lat !== 0) merged.lat = lat;
        }
        if (merged.lng === undefined) {
            const lng = cleanFiniteCoord(hint.lng, 180);
            if (lng !== undefined && lng !== 0) merged.lng = lng;
        }
        if (merged.eastingM === undefined) {
            const easting = cleanPositiveUtmScalar(hint.eastingM);
            if (easting !== undefined) merged.eastingM = easting;
        }
        if (merged.northingM === undefined) {
            const northing = cleanPositiveUtmScalar(hint.northingM);
            if (northing !== undefined) merged.northingM = northing;
        }
        if (merged.crsDatum === undefined) {
            const resolvedDatum = cleanHintString(hint.crsDatum) || cleanHintString(hint.datum);
            if (resolvedDatum) {
                merged.crsDatum = resolvedDatum;
                merged.datum = resolvedDatum;
            }
        }
        if (merged.utmZone === undefined) {
            const utmZone = cleanUtmZone(hint.utmZone);
            if (utmZone !== undefined) merged.utmZone = utmZone;
        }
        if (merged.elevationM === undefined) {
            const elevationM = cleanFiniteElevation(hint.elevationM);
            if (elevationM !== undefined) merged.elevationM = elevationM;
        }
        if (merged.utmVertices === undefined && Array.isArray(hint.utmVertices)) {
            const cleanVertices = hint.utmVertices.filter(
                (v): v is Record<string, unknown> => Boolean(v && typeof v === 'object')
            );
            if (cleanVertices.length > 0) {
                merged.utmVertices = cleanVertices;
            }
        }
        if (merged.commune === undefined) {
            const commune = cleanHintString(hint.commune);
            if (commune) merged.commune = commune;
        }
        if (merged.region === undefined) {
            const region = cleanHintString(hint.region);
            if (region) merged.region = region;
        }
        if (merged.siteSector === undefined) {
            const siteSector = cleanHintString(hint.siteSector);
            if (siteSector) merged.siteSector = siteSector;
        }
        if (merged.address === undefined) {
            const address = cleanHintString(hint.address);
            if (address) merged.address = address;
        }
    }

    return Object.keys(merged).length > 0 ? merged : null;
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
};

export function resolveAlertClarificationMeta(alertCode?: string | null): AlertClarificationMapping {
    const code = String(alertCode || '').trim().toUpperCase();
    const mapped = ALERT_CLARIFICATION_RULE_MAP[code];
    if (mapped) {
        return { ruleCode: code, ...mapped };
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
    if (code.startsWith('INSTRUMENT') || code.includes('CLOSURE_PLAN')) {
        return {
            ruleCode: code,
            remediationTab: 'INSTRUMENTO',
            suggestionKey: 'b2b_faenas.clarify_doc_default',
        };
    }
    if (
        code.includes('COORD') ||
        code.includes('COMMUNE_CONFLICT') ||
        code.includes('LOCATION')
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
