import {
    computeEffectiveLegalExpiryDate,
    type BuyersSummary,
    type CdvFreshnessStatus,
    type ComplianceAlertCategory,
    type ComplianceAlertStatus,
    type DynamicCrossCheckFlag,
    type DynamicFactSeverity,
    type EnamiSummary,
    type FindingsSummary,
    type OfftakeSummary,
    type OperationalEligibility,
    type PillarFindingKind,
    type PillarFindingPillarId,
    type PillarFindingsBucketKey,
    type PillarFindingsBucketSummary,
    type ProjectAlertsSummary,
    type RemediationTab,
} from '../../contracts/mining-projects.contracts';
import { validateChileanRut } from '../../utils/taxIdValidator';
import {
    addYearsPreservingLeap,
    deriveInstrumentExpiryDate,
    parseChileanDateToIso,
    parseChileanDecimalNumber,
} from './ChileanLegalDateParser';
import { buildDeterministicFindingId } from './pillars/offtake-crosscheck';

/**
 * MINREPORT — MOTOR SÍNCRONO DETERMINISTA DE ALERTAS DE CUMPLIMIENTO MINERO (CHILE)
 *
 * Evalúa de forma inmediata (al registrar, actualizar o renovar documentos de una faena)
 * todas las reglas normativas vigentes:
 * 1. PEC / Declaración Minera vencido (`INSTRUMENT_EXPIRED`) o próximo a vencer (`<=60d` CRITICAL, `61-180d` ATTENTION).
 * 2. CDV obsoleto `> 90d` (`CDV_OBSOLETE_90D`, CRITICAL) o envejeciendo (`76-90d` CRITICAL, `61-75d` ATTENTION).
 * 3. Contrato de terceros vencido (`THIRD_PARTY_TITLE_EXPIRED`, CRITICAL) o próximo a vencer (`<=30d` CRITICAL, `31-90d` ATTENTION).
 * 4. Titular tercero sin contrato habilitante (`THIRD_PARTY_TITLE_MISSING`, CRITICAL).
 * 5. Concesión de exploración (`CONCESSION_EXPLORATION_ONLY`: CRITICAL operando, ATTENTION en diseño).
 * 6. Vigencia efectiva truncada (`EFFECTIVE_VALIDITY_TRUNCATED`, CRITICAL cuando el título vence antes que PEC/DM).
 * 7. Patente Minera TGR (vencimiento 31 de marzo + rebaja 1 de marzo).
 * 8. Hitos temporales `extractedDeadlines[]` en `legal_documents`, `instrumentDigest` y `commercial_offtake_digests`.
 * 9. Hipobaria Intermitente Crónica DS 594 (`>= 3.000 m.s.n.m.`, ATTENTION).
 *
 * Además auto-resuelve (`status: 'RESOLVED'`) alertas previas cuya condición fue subsanada
 * y actualiza `alertsSummary` en `project_profiles/{projectId}` para visualización O(1) en listados.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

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

function sanitizeIdPart(raw: string): string {
    return (
        String(raw || '')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, '_')
            .slice(0, 48) || 'item'
    );
}

function cleanTaxId(raw?: unknown): string {
    return String(raw || '')
        .replace(/[\s.-]/g, '')
        .trim()
        .toUpperCase();
}

function parseDateUtcMs(raw?: unknown): number | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isFinite(ms) ? ms : null;
}

function parseStrictIsoDateUtcMs(raw?: unknown): number | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!/^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/.test(trimmed)) return null;
    const validIso = parseChileanDateToIso(trimmed.slice(0, 10));
    if (!validIso) return null;
    return parseDateUtcMs(validIso);
}

function formatDateIso(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}

function normalizeMiningText(raw?: unknown): string {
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

function normalizeCommuneName(raw?: unknown): string {
    return normalizeMiningText(raw)
        .replace(/^(COMUNA DE|ILUSTRE MUNICIPALIDAD DE|MUNICIPALIDAD DE)\s+/, '')
        .trim();
}

function concessionNamesShareRoot(cdvRaw: string, tgrRaw: string): boolean {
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

function normalizeRegistryNumber(raw?: unknown): string {
    const clean = String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toUpperCase()
        .replace(/\s+/g, ' ');
    if (!clean) return '';
    return clean.replace(/^0+(?=\d)/, '');
}

function normalizeConservadorName(raw?: unknown): string {
    return normalizeMiningText(raw)
        .replace(
            /^(?:CBR|CM|CONSERVADOR(?:\s+DE\s+BIENES\s+RAICES)?(?:\s+Y\s+MINAS)?(?:\s+DE\s+MINAS)?(?:\s+DE)?)\s+/,
            ''
        )
        .replace(/^DE\s+/, '')
        .trim();
}

const ENTITY_STOPWORDS = new Set([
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

function extractSignificantEntityTokens(raw?: unknown): string[] {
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

function entityNamesMatchSignificantTokens(ownerRaw?: unknown, grantorRaw?: unknown): boolean {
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

const CLARIFICATION_RULE_ALIASES: Record<string, readonly string[]> = {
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

const EXPIRY_CLARIFICATION_RULE_CODES = new Set([
    'THIRD_PARTY_CONTRACT_EXPIRING',
    'THIRD_PARTY_CONTRACT_EXPIRED',
    'THIRD_PARTY_TITLE_EXPIRED',
    'THIRD_PARTY_TITLE_30D',
    'THIRD_PARTY_TITLE_90D',
    'INSTRUMENT_EXPIRED',
    'CLOSURE_PLAN_EXPIRED',
    'INSTRUMENT_EXPIRY_UNVERIFIED',
    'INSTRUMENT_EXPIRING',
    'INSTRUMENT_EXPIRING_60D',
    'INSTRUMENT_EXPIRING_180D',
    'EFFECTIVE_VALIDITY_TRUNCATED',
    'CDV_OBSOLETE_90D',
    'CDV_EXPIRED_FOR_ENAMI',
    'TGR_PATENT_OVERDUE',
    'ENAMI_PADRON_EXPIRED',
    'ENAMI_CORP_CERT_EXPIRED_90D',
    'OFFTAKE_DEADLINE_EXPIRED',
    'LEGAL_DEADLINE_EXPIRED',
]);

function doesClarificationMatchAlert(
    doc: Record<string, any>,
    alert: EvaluatedComplianceAlert
): boolean {
    const docFindingId = String(doc.findingId || '').trim();
    if (docFindingId && alert.findingId && docFindingId === alert.findingId) return true;
    const docAlertId = String(doc.linkedAlertId || '').trim();
    if (docAlertId && docAlertId === alert.alertId) return true;
    const docCode = String(doc.linkedAlertCode || '').trim().toUpperCase();
    if (!docCode) return false;
    const alertCode = String(alert.ruleCode || '').trim().toUpperCase();
    if (docCode === alertCode) return true;
    const aliases = CLARIFICATION_RULE_ALIASES[alertCode];
    return Boolean(aliases && aliases.includes(docCode));
}

function extractClarificationDocsFromLegalDocuments(
    legalDocuments: Array<{ id: string; data: Record<string, any> }>
): Array<Record<string, any>> {
    const out: Array<Record<string, any>> = [];
    for (const item of legalDocuments) {
        const d = item.data || {};
        const cat = String(d.documentCategory || '').trim().toUpperCase();
        if (cat !== 'ACLARACION_DOCUMENTAL') continue;
        const block =
            d.clarificationDocument && typeof d.clarificationDocument === 'object'
                ? (d.clarificationDocument as Record<string, any>)
                : {};
        out.push({
            clarificationId: String(d.clarificationId || block.clarificationId || item.id).trim(),
            findingId: d.findingId ?? block.findingId ?? null,
            linkedAlertCode: String(
                d.linkedAlertCode || block.linkedAlertCode || d.ruleCode || ''
            ).trim(),
            linkedAlertId: String(d.linkedAlertId || block.linkedAlertId || '').trim(),
            filename: String(
                d.originalFilename || d.filename || block.filename || d.documentTitle || item.id
            ).trim(),
            documentTitle: String(d.documentTitle || block.documentTitle || d.summaryTitle || '').trim(),
            verifiedEffectiveExpiryDate:
                d.verifiedEffectiveExpiryDate ?? block.verifiedEffectiveExpiryDate ?? null,
            verifiedGrantorOrHolderName:
                d.verifiedGrantorOrHolderName ?? block.verifiedGrantorOrHolderName ?? null,
            rolNacionalMinero: d.rolNacionalMinero ?? block.rolNacionalMinero ?? null,
            surfaceHa: d.surfaceHa ?? block.surfaceHa ?? null,
            resolutionStatus: String(
                d.resolutionStatus || block.resolutionStatus || 'ATTACHED_PENDING_REVIEW'
            ).trim(),
            casSha256: d.casSha256 || block.casSha256 || undefined,
            _sourceLegalDocId: item.id,
        });
    }
    return out;
}

export function suggestClarificationDocumentForAlert(alertCode: string): string {
    const code = String(alertCode || '').trim().toUpperCase();
    switch (code) {
        case 'THIRD_PARTY_CONTRACT_EXPIRING':
        case 'THIRD_PARTY_TITLE_30D':
        case 'THIRD_PARTY_TITLE_90D':
            return 'Anexo de prórroga, renovación notariada o adenda de vigencia del título habilitante de explotación';
        case 'THIRD_PARTY_CONTRACT_EXPIRED':
        case 'THIRD_PARTY_TITLE_EXPIRED':
            return 'Nuevo contrato notariado o escritura de renovación vigente del título habilitante de explotación';
        case 'THIRD_PARTY_TITLE_MISSING':
            return 'Contrato notariado habilitante de explotación por terceros (arriendo, cesión, usufructo, opción Art. 169 o mandato)';
        case 'THIRD_PARTY_GRANTOR_CDV_MISMATCH':
            return 'Poder vigente, escritura de ratificación o certificado de personería del titular inscrito en el CDV';
        case 'ART169_NOT_INSCRIBED':
            return 'Certificado del Registro de Hipotecas y Gravámenes del Conservador de Minas que acredite inscripción Art. 169';
        case 'EFFECTIVE_VALIDITY_TRUNCATED':
            return 'Adenda de extensión de plazo contractual alineada con la vida útil de la resolución SERNAGEOMIN';
        case 'TGR_CDV_CONCESSION_MISMATCH':
            return 'Certificado de Dominio Vigente o comprobante TGR rectificado correspondiente a la concesión declarada';
        case 'TGR_CDV_INSCRIPTION_MISMATCH':
            return 'Inscripción conservatoria rectificada o certificado aclaratorio de fojas, número, año y Conservador de Minas';
        case 'TGR_RECEIPT_TAXPAYER_MISMATCH':
            return 'Comprobante de pago o certificado oficial TGR emitido al RUT del titular o pagador registrado';
        case 'TGR_CERTIFICADO_VIGENTE_PENDING':
        case 'TGR_CERTIFICADO_MISSING':
            return 'Certificado oficial de Pago de Patente Minera TGR (Formulario 40) con Rol Nacional Minero e inscripción';
        case 'TGR_PATENT_OVERDUE':
        case 'TGR_PATENT_MISSING':
        case 'TGR_PATENT_DUE_15D':
        case 'TGR_PATENT_DUE_45D':
        case 'TGR_PATENT_REBAJADA_DUE':
        case 'TGR_PATENT_REBAJADA_CRITICAL':
            return 'Certificado de Pago de Patente Minera TGR vigente o comprobante de regularización tributaria';
        case 'ROL_NACIONAL_MINERO_MISSING':
            return 'Certificado TGR o nómina oficial SERNAGEOMIN que acredite el Rol Nacional Minero de la pertenencia';
        case 'CDV_OBSOLETE_90D':
        case 'CDV_MISSING':
            return 'Certificado de Dominio Vigente (CDV) emitido por el Conservador de Minas con antigüedad menor a 90 días';
        case 'CDV_AGING_60D':
        case 'CDV_AGING_61_75D':
        case 'CDV_AGING_76_90D':
            return 'Certificado de Dominio Vigente (CDV) actualizado emitido por el Conservador de Minas';
        case 'INSTRUMENT_EXPIRED':
        case 'INSTRUMENT_EXPIRY_UNVERIFIED':
        case 'INSTRUMENT_MISSING':
            return 'Resolución Exenta SERNAGEOMIN vigente (PEC, Proyecto de Explotación o Declaración Minera)';
        case 'DM_EXCEEDS_1000_TPM_DS1_2024':
            return 'Resolución SERNAGEOMIN de Proyecto Minero / PEC (> 1.000 t/mes, D.S. N° 1/2024) o ajuste de capacidad DM';
        case 'MISSING_PATENT_PAYER_CLAUSE':
            return 'Anexo o escritura aclaratoria que establezca expresamente quién paga la Patente Minera';
        case 'INVALID_CHILEAN_RUT_MOD11':
            return 'Documento oficial rectificatorio con RUT chileno válido (Módulo-11)';
        case 'CLOSURE_PLAN_MISSING':
        case 'CLOSURE_PLAN_EXPIRY_UNVERIFIED':
        case 'CLOSURE_PLAN_EXPIRED':
        case 'CLOSURE_PLAN_EXPIRING_60D':
        case 'CLOSURE_PLAN_EXPIRING_180D':
            return 'Resolución Exenta SERNAGEOMIN que aprueba actualización o renovación de Plan de Cierre (Ley 20.551)';
        case 'CROSS_PILLAR_COMMUNE_CONFLICT':
            return 'Certificado aclaratorio de comuna/ubicación oficial SERNAGEOMIN o Conservador de Minas';
        case 'CROSS_PILLAR_ROL_CONFLICT':
            return 'Certificado de Pago TGR (Código 0013) o nómina oficial SERNAGEOMIN que rectifique el Rol Nacional Minero';
        case 'CROSS_PILLAR_SURFACE_CONFLICT':
        case 'CROSS_PILLAR_PERTENENCIAS_CONFLICT':
            return 'Acta de mensura, Certificado TGR o Resolución SERNAGEOMIN que rectifique superficie (ha) / pertenencias';
        case 'CROSS_PILLAR_OWNER_CONFLICT':
            return 'Certificado de Dominio Vigente (CDV) actualizado o poder/ratificación que acredite titularidad';
        case 'SITE_EXACT_COORDS_MISSING':
            return 'Archivo KMZ/KML oficial de la faena o ingreso de coordenadas UTM/GPS verificadas en terreno';
        case 'ENAMI_PADRON_EXPIRED':
        case 'ENAMI_PADRON_EXPIRING_30D':
            return 'Certificado de Padrón Minero ENAMI vigente o renovación de empadronamiento';
        case 'CDV_EXPIRED_FOR_ENAMI':
            return 'Certificado de Dominio Vigente (CDV) emitido dentro de los últimos 90 días para ENAMI';
        case 'ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN':
        case 'COMERCIAL_QUOTA_EXCEEDS_TPM':
            return 'Resolución SERNAGEOMIN con ampliación de capacidad (tpm) o ajuste de cupos comerciales';
        case 'ENAMI_CORP_CERT_EXPIRED_90D':
            return 'Certificado de Vigencia de Sociedad y Poderes vigente (<= 90 días) ante CBR / RES';
        case 'MISSING_ENAMI_COMMERCIAL_FACULTY':
        case 'ENAMI_THIRD_PARTY_DURATION_UNDER_1Y':
            return 'Anexo o escritura notarial de arriendo minero con vigencia >= 1 año y facultad expresa de venta ENAMI';
        case 'INSTRUMENT_EXPIRING':
        case 'INSTRUMENT_EXPIRING_60D':
        case 'INSTRUMENT_EXPIRING_180D':
            return 'Resolución de renovación, ampliación de vida útil o presentación ingresada ante SERNAGEOMIN';
        case 'EXPLORATION_STAGE_MISMATCH':
        case 'CONCESSION_EXPLORATION_ONLY':
            return 'Sentencia constitutiva o Certificado de Dominio Vigente de concesión de explotación (pertenencia mensurada)';
        case 'OFFTAKE_DEADLINE_EXPIRED':
        case 'OFFTAKE_DEADLINE_CRITICAL':
        case 'OFFTAKE_DEADLINE_UPCOMING':
        case 'LEGAL_DEADLINE_EXPIRED':
        case 'LEGAL_DEADLINE_CRITICAL':
        case 'LEGAL_DEADLINE_UPCOMING':
            return 'Documento de cumplimiento, renovación de garantía o adenda contractual que acredite vigencia del hito';
        case 'DS594_HYPOBARIA_3000M':
            return 'Programa de vigilancia médica y protocolo de aclimatación por Hipobaria Intermitente Crónica (DS 594)';
        default:
            return 'Documento oficial aclaratorio o rectificatorio emitido por la autoridad o parte habilitante';
    }
}

function extractStringFact(facts: unknown, keywords: string[]): string {
    if (!Array.isArray(facts)) return '';
    for (const f of facts) {
        if (!f || typeof f !== 'object') continue;
        const rec = f as Record<string, any>;
        const label = normalizeMiningText(`${rec.section || ''} ${rec.label || ''}`);
        if (keywords.some((kw) => label.includes(kw))) {
            const val = String(rec.editedValue ?? rec.value ?? '').trim();
            if (val) return val;
        }
    }
    return '';
}

function parsePositiveNumericHint(raw: unknown): number {
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0;
    const s = String(raw || '').trim();
    if (!s) return 0;
    const match = s.match(/(\d{1,3}(?:\.\d{3})+|\d+)(?:[.,](\d+))?/);
    if (!match) return 0;
    const intPart = match[1].replace(/\./g, '');
    const decPart = match[2] ? `.${match[2]}` : '';
    const n = Number(`${intPart}${decPart}`);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function deriveTenureCertPaidYear(t: Record<string, any>): number {
    let year = Math.max(
        Number(t.patenteTgrPaidYear || 0),
        Number(t.tgrPatentLatestPaidYear || 0)
    );
    if (Array.isArray(t.tgrPatentPaidYears)) {
        for (const y of t.tgrPatentPaidYears) {
            const yr = Number(y || 0);
            if (yr > year) year = yr;
        }
    }
    const periodEndMs = parseDateUtcMs(t.tgrPatentPeriodEndDate);
    if (periodEndMs !== null) {
        const endD = new Date(periodEndMs);
        const endYr = endD.getUTCFullYear();
        const endMo = endD.getUTCMonth() + 1;
        const derivedPeriodYear = endMo <= 2 ? endYr - 1 : endYr;
        if (derivedPeriodYear > year) year = derivedPeriodYear;
    } else {
        const paymentMs = parseDateUtcMs(t.tgrPatentPaymentDate);
        if (paymentMs !== null) {
            const payD = new Date(paymentMs);
            const payYr = payD.getUTCFullYear();
            const payMo = payD.getUTCMonth() + 1;
            const derivedPayYear = payMo >= 3 ? payYr : payYr - 1;
            if (derivedPayYear > year) year = derivedPayYear;
        }
    }
    return year;
}

function deriveTenureReceiptPaidYear(t: Record<string, any>): number {
    const explicitYear = Number(t.tgrReceiptPaidYear || 0);
    if (Number.isFinite(explicitYear) && explicitYear > 0) return Math.floor(explicitYear);
    const dueMs = parseDateUtcMs(t.tgrReceiptDueDate);
    if (dueMs !== null) {
        const dueD = new Date(dueMs);
        const dueYr = dueD.getUTCFullYear();
        const dueMo = dueD.getUTCMonth() + 1;
        return dueMo >= 3 ? dueYr : dueYr - 1;
    }
    const payMs = parseDateUtcMs(t.tgrReceiptPaymentDate);
    if (payMs !== null) {
        const payD = new Date(payMs);
        const payYr = payD.getUTCFullYear();
        const payMo = payD.getUTCMonth() + 1;
        return payMo >= 3 ? payYr : payYr - 1;
    }
    return 0;
}

/**
 * Regla tributaria chilena de Patente Minera TGR (Código de Minería Art. 142-149 + Leyes 21.420/21.649):
 * - Marzo..Diciembre año Y: período tributario exigible Y, vence Y-03-31, cobertura hasta (Y+1)-02-28/29.
 * - Enero..Febrero año Y: período pagado (Y-1) sigue legalmente vigente hasta fin de febrero de Y.
 */
export function evaluateTgrPatentTaxPeriod(
    nowMs: number,
    latestPaidYear: number
): TgrPatentTaxPeriodEvaluation {
    const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const d = new Date(safeNowMs);
    const Y = d.getUTCFullYear();
    const M = d.getUTCMonth() + 1; // 1..12
    const D = d.getUTCDate();
    const todayUtcMs = Date.UTC(Y, d.getUTCMonth(), D);
    const paidYear = Number.isFinite(latestPaidYear) ? Math.floor(latestPaidYear) : 0;

    if (M >= 3) {
        const requiredYear = Y;
        const march31Ms = Date.UTC(Y, 2, 31);
        const dueDateIso = `${Y}-03-31`;
        const coverageEndIso = formatDateIso(Date.UTC(Y + 1, 2, 0));
        const daysRemaining = Math.floor((march31Ms - todayUtcMs) / DAY_MS);

        if (paidYear >= Y) {
            return {
                status: 'VALID',
                requiredYear,
                currentYear: Y,
                dueDateIso,
                coverageEndIso,
                daysRemaining,
            };
        }
        if (todayUtcMs > march31Ms) {
            return {
                status: 'OVERDUE',
                requiredYear,
                currentYear: Y,
                dueDateIso,
                coverageEndIso,
                daysRemaining,
            };
        }
        return {
            status: 'DUE_MARCH',
            requiredYear,
            currentYear: Y,
            dueDateIso,
            coverageEndIso,
            daysRemaining,
        };
    }

    const requiredYear = Y - 1;
    const coverageEndIso = formatDateIso(Date.UTC(Y, 2, 0));
    if (paidYear < Y - 1) {
        const prevMarch31Ms = Date.UTC(Y - 1, 2, 31);
        return {
            status: 'OVERDUE',
            requiredYear,
            currentYear: Y,
            dueDateIso: `${Y - 1}-03-31`,
            coverageEndIso,
            daysRemaining: Math.floor((prevMarch31Ms - todayUtcMs) / DAY_MS),
        };
    }

    const march31Ms = Date.UTC(Y, 2, 31);
    return {
        status: 'VALID',
        requiredYear,
        currentYear: Y,
        dueDateIso: `${Y}-03-31`,
        coverageEndIso,
        daysRemaining: Math.floor((march31Ms - todayUtcMs) / DAY_MS),
    };
}

function severityRank(severity: DynamicFactSeverity): number {
    if (severity === 'CRITICAL') return 0;
    if (severity === 'ATTENTION') return 1;
    return 2;
}

function sortAlertsForSummary(alerts: EvaluatedComplianceAlert[]): EvaluatedComplianceAlert[] {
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

export function inferAlertKindFromRuleCode(ruleCode: string): PillarFindingKind {
    const code = String(ruleCode || '').trim().toUpperCase();
    if (
        code.endsWith('_MISSING') ||
        code === 'INSTRUMENT_EXPIRY_UNVERIFIED' ||
        code === 'CLOSURE_PLAN_EXPIRY_UNVERIFIED' ||
        code === 'MISSING_PATENT_PAYER_CLAUSE' ||
        code === 'MISSING_ENAMI_COMMERCIAL_FACULTY'
    ) {
        return 'MISSING_CRITICAL';
    }
    if (
        code.includes('CONFLICT') ||
        code.includes('MISMATCH') ||
        code === 'EFFECTIVE_VALIDITY_TRUNCATED' ||
        code === 'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY'
    ) {
        return 'CONFLICT_CROSS_PILLAR';
    }
    if (
        code === 'DM_EXCEEDS_1000_TPM_DS1_2024' ||
        code === 'CONCESSION_EXPLORATION_ONLY' ||
        code === 'EXPLORATION_CONCESSION_NO_EXPLOITATION' ||
        code === 'PROJECT_IN_DESIGN_NO_EXPLOITATION' ||
        code === 'ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN' ||
        code === 'COMERCIAL_QUOTA_EXCEEDS_TPM' ||
        code === 'OFFTAKE_QUOTA_EXCEEDS_SERNAGEOMIN_TPM' ||
        code === 'ENAMI_THIRD_PARTY_DURATION_UNDER_1Y' ||
        code === 'ART169_NOT_INSCRIBED' ||
        code === 'DS594_HYPOBARIA_3000M'
    ) {
        return 'REGULATORY_LIMIT';
    }
    if (code === 'INVALID_CHILEAN_RUT_MOD11') {
        return 'INVALID_FORMAT';
    }
    if (
        code.includes('EXPIRED') ||
        code.includes('EXPIRING') ||
        code.includes('AGING') ||
        code.includes('OBSOLETE') ||
        code.includes('OVERDUE') ||
        code.includes('DUE_') ||
        code.includes('DEADLINE')
    ) {
        return 'EXPIRY';
    }
    return 'WARNING';
}

export function inferPillarBucketForAlert(
    alert: Pick<EvaluatedComplianceAlert, 'ruleCode' | 'remediationTab' | 'category'>
): PillarFindingsBucketKey {
    const code = String(alert.ruleCode || '').trim().toUpperCase();
    if (code === 'INVALID_CHILEAN_RUT_MOD11' && alert.remediationTab === 'OVERVIEW') return 'P5_KYC';
    const tab = alert.remediationTab;
    if (tab === 'DOMINIO') return 'P1_CDV';
    if (tab === 'PATENTE') return 'P2_TGR';
    if (tab === 'TIPO_USO') return 'P3_THIRD_PARTY';
    if (tab === 'INSTRUMENTO') return 'P4_SERNAGEOMIN';
    if (tab === 'ENAMI') return 'P6_ENAMI';
    if (tab === 'PODERES_COMPRA') return 'P7_COMPRADORES';
    if (tab === 'UBICACION') return 'UBICACION';
    if (alert.category === 'CDV_ENAMI_AGING' || alert.category === 'CONCESSION_STATUS') return 'P1_CDV';
    if (alert.category === 'TGR_PATENT') return 'P2_TGR';
    if (alert.category === 'THIRD_PARTY_CONTRACT' || alert.category === 'THIRD_PARTY_TITLE') return 'P3_THIRD_PARTY';
    if (alert.category === 'SERNAGEOMIN_RESOLUTION' || alert.category === 'TEMP_SUSPENSION_CLOSURE') return 'P4_SERNAGEOMIN';
    if (alert.category === 'ENAMI_PADRON') return 'P6_ENAMI';
    if (alert.category === 'BUYER_CONTRACT_DEADLINE') return 'P7_COMPRADORES';
    if (alert.category === 'DS594_HYPOBARIA' || alert.category === 'SITE_LOCATION') return 'UBICACION';
    return 'P5_KYC';
}

export function buildFindingsSummaryAndRealEligibility(params: {
    projectData: Record<string, any>;
    tenures: Array<{ id: string; data: Record<string, any> }>;
    legalDocuments?: Array<{ id: string; data: Record<string, any> }>;
    offtakeDigests?: Array<{ id: string; data: Record<string, any> }>;
    alerts: EvaluatedComplianceAlert[];
    evaluatedAtMs: number;
    regulatoryStage?: string | null;
    accountTaxId?: string | null;
}): {
    findingsSummary: FindingsSummary;
    realEligibility: OperationalEligibility;
} {
    const data = params.projectData || {};
    const tenures = params.tenures || [];
    const primaryTenure = tenures[0]?.data || {};
    const legalDocuments = params.legalDocuments || [];
    const offtakeDigests = params.offtakeDigests || [];
    const alerts = params.alerts || [];
    const normalizedStage = String(
        params.regulatoryStage ?? data.regulatoryStage ?? 'DESIGN_NO_EXPLOITATION'
    )
        .trim()
        .toUpperCase();
    const sern = (data.sernageomin && typeof data.sernageomin === 'object'
        ? data.sernageomin
        : {}) as Record<string, any>;
    const digest = (data.instrumentDigest && typeof data.instrumentDigest === 'object'
        ? data.instrumentDigest
        : {}) as Record<string, any>;
    const enamiPadron = (data.enamiPadron && typeof data.enamiPadron === 'object'
        ? data.enamiPadron
        : {}) as Record<string, any>;

    const makeEmptyBucket = (
        remediationTab: RemediationTab,
        applicable = true
    ): PillarFindingsBucketSummary => ({
        criticalPresent: 0,
        criticalTotal: 0,
        criticalMissing: 0,
        conflicts: 0,
        blockingCount: 0,
        clarificationsPending: 0,
        openFindingsCount: 0,
        remediationTab,
        applicable,
    });

    const byPillar: FindingsSummary['byPillar'] = {
        P1_CDV: makeEmptyBucket('DOMINIO', true),
        P2_TGR: makeEmptyBucket('PATENTE', true),
        P3_THIRD_PARTY: makeEmptyBucket('TIPO_USO', false),
        P4_SERNAGEOMIN: makeEmptyBucket('INSTRUMENTO', normalizedStage !== 'DESIGN_NO_EXPLOITATION'),
        P5_KYC: makeEmptyBucket('OVERVIEW', false),
        P6_ENAMI: makeEmptyBucket('ENAMI', false),
        P7_COMPRADORES: makeEmptyBucket('PODERES_COMPRA', false),
        UBICACION: makeEmptyBucket('UBICACION', true),
    };

    const countCheck = (key: PillarFindingsBucketKey, ok: boolean) => {
        const b = byPillar[key];
        b.criticalTotal += 1;
        if (ok) b.criticalPresent += 1;
        else b.criticalMissing += 1;
    };

    const hasAlertRule = (codes: string[]) =>
        alerts.some((a) => codes.includes(String(a.ruleCode || '').toUpperCase()));

    // P1: CDV / DOMINIO
    const hasGlobalCdvDoc = legalDocuments.some((d) => d.data?.documentCategory === 'CDV');
    const hasCdvDoc = Boolean(
        primaryTenure.cdvIssueDate || primaryTenure.cdvCasSha256 || primaryTenure.cdvDownloadUrl || hasGlobalCdvDoc
    );
    const cdvFresh = evaluateCdvFreshnessUnified(primaryTenure.cdvIssueDate, params.evaluatedAtMs);
    countCheck('P1_CDV', hasCdvDoc);
    countCheck('P1_CDV', Boolean(primaryTenure.cdvIssueDate) && cdvFresh !== 'OBSOLETE_90D' && cdvFresh !== 'MISSING_DATE');
    countCheck('P1_CDV', Boolean(String(primaryTenure.concessionName || '').trim()));
    countCheck('P1_CDV', String(primaryTenure.concessionType || 'EXPLOITATION').toUpperCase() === 'EXPLOITATION');
    countCheck('P1_CDV', Boolean(String(primaryTenure.registeredOwnerName || '').trim()));
    countCheck(
        'P1_CDV',
        Boolean(
            String(primaryTenure.conservadorMinas || '').trim() &&
                String(primaryTenure.fojas || '').trim() &&
                String(primaryTenure.numero || '').trim() &&
                primaryTenure.anio
        )
    );
    countCheck(
        'P1_CDV',
        Boolean(String(primaryTenure.commune || data.commune || '').trim())
    );

    // P2: TGR / PATENTE
    const hasGlobalTgr = legalDocuments.some((d) => d.data?.documentCategory === 'PATENTE_TGR') || Boolean(data.tgrPatentCasSha256);
    const hasTgrCert = Boolean(primaryTenure.tgrPatentCasSha256 || hasGlobalTgr);
    const hasRol = Boolean(
        String(primaryTenure.rolNacionalMinero || data.rolNacionalMinero || digest.rolNacionalMinero || '').trim()
    );
    const hasSurfaceOrPert = Boolean(
        Number(primaryTenure.surfaceHa || data.totalSurfaceHa || data.surfaceHa || 0) > 0 ||
            Number(primaryTenure.cantidadPertenencias || 0) > 0
    );
    countCheck('P2_TGR', hasTgrCert && !hasAlertRule(['TGR_CERTIFICADO_MISSING']));
    countCheck('P2_TGR', hasRol && !hasAlertRule(['ROL_NACIONAL_MINERO_MISSING']));
    countCheck('P2_TGR', !hasAlertRule(['TGR_PATENT_OVERDUE', 'TGR_PATENT_MISSING']));
    countCheck('P2_TGR', hasSurfaceOrPert);

    // P3: TIPO_USO (condicional cuando NO es propio)
    const titleType = String(primaryTenure.exploitationTitleType || 'OWNED').toUpperCase();
    const tp = primaryTenure.thirdPartyContract && typeof primaryTenure.thirdPartyContract === 'object'
        ? (primaryTenure.thirdPartyContract as Record<string, any>)
        : null;
    const needsThirdParty =
        primaryTenure.ownershipMatchStatus === 'THIRD_PARTY_REQUIRED' ||
        titleType !== 'OWNED' ||
        String(data.declaredOwnershipMode || '').toUpperCase() === 'THIRD_PARTY' ||
        Boolean(tp);
    byPillar.P3_THIRD_PARTY.applicable = needsThirdParty;
    if (needsThirdParty) {
        countCheck('P3_THIRD_PARTY', Boolean(tp));
        countCheck('P3_THIRD_PARTY', Boolean(String(tp?.grantorName || '').trim()));
        countCheck('P3_THIRD_PARTY', Boolean(tp?.isIndefinite === true || tp?.endDate));
        countCheck(
            'P3_THIRD_PARTY',
            Boolean(tp?.patentPayerParty && String(tp.patentPayerParty).toUpperCase() !== 'UNSPECIFIED')
        );
        if (titleType === 'PURCHASE_OPTION_ART169' || tp?.contractType === 'PURCHASE_OPTION_ART169') {
            countCheck('P3_THIRD_PARTY', tp?.hipotecasInscribed === true);
        }
    }

    // P4: SERNAGEOMIN (aplicable si no está en diseño sin explotación)
    if (normalizedStage !== 'DESIGN_NO_EXPLOITATION') {
        const hasInst = Boolean(
            sern.resolutionCasSha256 ||
                digest.casSha256 ||
                sern.resolutionNumber ||
                digest.resolutionNumber ||
                sern.expiryDate ||
                digest.expiryDate
        );
        const tpmVal = Number(sern.authorizedMonthlyTpm ?? digest.authorizedMonthlyTpm ?? 0);
        const closureExempt =
            String(sern.closurePlanType || digest.closurePlanType || '').toUpperCase() === 'EXEMPT_DM';
        const hasClosure =
            closureExempt ||
            Boolean(
                sern.closurePlanResolution ||
                    digest.closurePlanResolution ||
                    sern.closurePlanExpiryDate ||
                    digest.closurePlanExpiryDate
            );
        countCheck('P4_SERNAGEOMIN', hasInst && !hasAlertRule(['INSTRUMENT_MISSING']));
        countCheck('P4_SERNAGEOMIN', Boolean(String(sern.resolutionNumber || digest.resolutionNumber || '').trim()));
        countCheck('P4_SERNAGEOMIN', Boolean(sern.resolutionDate || digest.resolutionDate));
        countCheck(
            'P4_SERNAGEOMIN',
            !hasAlertRule(['INSTRUMENT_EXPIRY_UNVERIFIED', 'INSTRUMENT_EXPIRED', 'INSTRUMENT_MISSING'])
        );
        countCheck('P4_SERNAGEOMIN', tpmVal > 0 && !hasAlertRule(['DM_EXCEEDS_1000_TPM_DS1_2024']));
        countCheck('P4_SERNAGEOMIN', hasClosure && !hasAlertRule(['CLOSURE_PLAN_MISSING']));
        if (!closureExempt && hasClosure) {
            countCheck(
                'P4_SERNAGEOMIN',
                !hasAlertRule(['CLOSURE_PLAN_EXPIRY_UNVERIFIED', 'CLOSURE_PLAN_EXPIRED'])
            );
        }
    }

    // P5: KYC (aplicable cuando hay RUT de cuenta, vigencia societaria ENAMI o alertas KYC)
    const hasKycContext = Boolean(
        params.accountTaxId ||
            enamiPadron.corporateGoodStandingDate ||
            enamiPadron.legalRepPowersExpiryDate ||
            hasAlertRule(['INVALID_CHILEAN_RUT_MOD11'])
    );
    byPillar.P5_KYC.applicable = hasKycContext;
    if (hasKycContext) {
        if (params.accountTaxId) {
            countCheck('P5_KYC', validateChileanRut(params.accountTaxId).valid);
        }
        if (enamiPadron.corporateGoodStandingDate || enamiPadron.legalRepPowersExpiryDate) {
            countCheck('P5_KYC', !hasAlertRule(['ENAMI_CORP_CERT_EXPIRED_90D']));
        }
    }

    // P6: ENAMI (condicional)
    const hasEnamiDocs =
        enamiPadron.enrolled === true ||
        (Array.isArray(enamiPadron.documents) && enamiPadron.documents.length > 0) ||
        Boolean(enamiPadron.padronCasSha256) ||
        offtakeDigests.some((d) => String(d.data?.documentCategory || '').toUpperCase().startsWith('ENAMI_'));
    byPillar.P6_ENAMI.applicable = hasEnamiDocs;
    if (hasEnamiDocs) {
        countCheck('P6_ENAMI', Boolean(String(enamiPadron.padronNumber || '').trim()));
        countCheck('P6_ENAMI', Boolean(enamiPadron.expiryDate) && !hasAlertRule(['ENAMI_PADRON_EXPIRED']));
        countCheck('P6_ENAMI', Number(enamiPadron.authorizedMonthlyTms || 0) > 0);
        countCheck('P6_ENAMI', Boolean(enamiPadron.corporateGoodStandingDate) && !hasAlertRule(['ENAMI_CORP_CERT_EXPIRED_90D']));
    }

    // P7: COMPRADORES (condicional)
    const privateDigests = offtakeDigests.filter(
        (d) => !String(d.data?.documentCategory || '').toUpperCase().startsWith('ENAMI_')
    );
    byPillar.P7_COMPRADORES.applicable = privateDigests.length > 0;
    if (privateDigests.length > 0) {
        const allHaveBuyer = privateDigests.every((d) => Boolean(String(d.data?.buyerEntityName || '').trim()));
        const allHaveExpiry = privateDigests.every((d) => Boolean(extractDigestExpiryIso(d.data || {})));
        const allHaveTms = privateDigests.every((d) => {
            const v = extractDigestMonthlyTms(d.data || {});
            return v !== null && v > 0;
        });
        countCheck('P7_COMPRADORES', allHaveBuyer);
        countCheck('P7_COMPRADORES', allHaveExpiry);
        countCheck('P7_COMPRADORES', allHaveTms);
    }

    // UBICACION
    const hasExactCoords =
        data.hasExactLocation === true ||
        (data.geoFix &&
            typeof data.geoFix.lat === 'number' &&
            typeof data.geoFix.lng === 'number' &&
            String(data.locationPrecision || '').toUpperCase() !== 'COMMUNE_CENTROID' &&
            String(data.locationPrecision || '').toUpperCase() !== 'NONE');
    countCheck('UBICACION', Boolean(hasExactCoords) && !hasAlertRule(['SITE_EXACT_COORDS_MISSING']));
    countCheck('UBICACION', Boolean(String(data.commune || primaryTenure.commune || '').trim()));

    // Agregar conteos de alertas activas / conflictos / bloqueos / aclaraciones por bucket
    let blockingAlertsCount = 0;
    let criticalNonBlockingCount = 0;
    for (const a of alerts) {
        const bucketKey = inferPillarBucketForAlert(a);
        const b = byPillar[bucketKey];
        const kind = a.kind || inferAlertKindFromRuleCode(a.ruleCode);
        b.openFindingsCount = (b.openFindingsCount || 0) + 1;
        if (kind === 'CONFLICT_CROSS_PILLAR') b.conflicts += 1;
        if (a.blocking || a.blockingOperation) {
            b.blockingCount += 1;
            blockingAlertsCount += 1;
        } else if (a.severity === 'CRITICAL') {
            criticalNonBlockingCount += 1;
        }
        if (a.status === 'CLARIFIED_PENDING_REVIEW' || a.metadata?.hasClarificationAttachment === true) {
            b.clarificationsPending += 1;
        }
    }

    let totalCriticalPresent = 0;
    let totalCriticalRequired = 0;
    let totalCriticalMissing = 0;
    let totalConflicts = 0;
    let totalBlocking = 0;
    let totalClarificationsPending = 0;

    for (const b of Object.values(byPillar)) {
        totalCriticalPresent += b.criticalPresent;
        totalCriticalRequired += b.criticalTotal;
        totalCriticalMissing += b.criticalMissing;
        totalConflicts += b.conflicts;
        totalBlocking += b.blockingCount;
        totalClarificationsPending += b.clarificationsPending;
    }

    const findingsSummary: FindingsSummary = {
        byPillar,
        totalCriticalPresent,
        totalCriticalRequired,
        totalCriticalMissing,
        totalConflicts,
        totalBlocking,
        totalClarificationsPending,
        evaluatedAtMs: params.evaluatedAtMs,
    };

    const realEligibility: OperationalEligibility =
        normalizedStage === 'DESIGN_NO_EXPLOITATION'
            ? 'DESIGN_ONLY'
            : blockingAlertsCount > 0
            ? 'BLOCKED_LEGAL'
            : totalCriticalMissing > 0 || totalConflicts > 0 || criticalNonBlockingCount > 0
            ? 'ELIGIBLE_WITH_GAPS'
            : 'ELIGIBLE';

    return { findingsSummary, realEligibility };
}

export function buildAlertsSummaryFromList(
    alerts: EvaluatedComplianceAlert[],
    evaluatedAtMs: number,
    regulatoryStage?: string | null,
    extra?: {
        findingsSummary?: FindingsSummary;
        realEligibility?: OperationalEligibility;
    }
): ProjectAlertsSummary {
    const sorted = sortAlertsForSummary(alerts);
    let criticalCount = 0;
    let attentionCount = 0;
    let blockingCount = 0;
    let openGapsCount = 0;

    for (const a of sorted) {
        if (a.severity === 'CRITICAL') criticalCount += 1;
        else if (a.severity === 'ATTENTION') attentionCount += 1;
        if (a.blocking || a.blockingOperation) blockingCount += 1;
        else if (
            a.severity === 'CRITICAL' ||
            (a.kind || inferAlertKindFromRuleCode(a.ruleCode)) === 'MISSING_CRITICAL' ||
            (a.kind || inferAlertKindFromRuleCode(a.ruleCode)) === 'CONFLICT_CROSS_PILLAR'
        ) {
            openGapsCount += 1;
        }
    }

    const normalizedStage = String(regulatoryStage || '').trim().toUpperCase();
    const operationalEligibility: OperationalEligibility =
        normalizedStage === 'DESIGN_NO_EXPLOITATION'
            ? 'DESIGN_ONLY'
            : blockingCount > 0
            ? 'BLOCKED_LEGAL'
            : 'ELIGIBLE';

    const realEligibility: OperationalEligibility =
        extra?.realEligibility ||
        (normalizedStage === 'DESIGN_NO_EXPLOITATION'
            ? 'DESIGN_ONLY'
            : blockingCount > 0
            ? 'BLOCKED_LEGAL'
            : openGapsCount > 0
            ? 'ELIGIBLE_WITH_GAPS'
            : 'ELIGIBLE');

    const blockingReasons = sorted
        .filter((a) => a.blocking)
        .slice(0, 20)
        .map((a) => ({
            ruleCode: a.ruleCode,
            title: a.title.slice(0, 240),
            ...(a.remediationTab ? { remediationTab: a.remediationTab } : {}),
        }));

    return {
        openCount: sorted.length,
        criticalCount,
        attentionCount,
        blockingCount,
        openGapsCount,
        operationalEligibility,
        realEligibility,
        ...(extra?.findingsSummary ? { findingsSummary: extra.findingsSummary } : {}),
        blockingReasons,
        topAlerts: sorted.slice(0, 6).map((a) => ({
            alertId: a.alertId,
            category: a.category,
            ruleCode: a.ruleCode,
            severity: a.severity,
            blocking: a.blocking,
            ...(a.remediationTab ? { remediationTab: a.remediationTab } : {}),
            title: a.title,
            dueDate: a.dueDate,
            daysRemaining: a.daysRemaining,
        })),
        evaluatedAtMs,
    };
}

function isLegalEntityMiningName(raw?: unknown): boolean {
    const norm = String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase();
    return /\b(?:SLM|S\s*\.?\s*L\s*\.?\s*M\s*\.?|SOCIEDAD\s+LEGAL\s+MINERA|SPA|S\s*\.?\s*P\s*\.?\s*A\s*\.?|LTDA|LIMITADA|EIRL|S\s*\.?\s*A\s*\.?|SOCIEDAD\s+CONTRACTUAL\s+MINERA|SCM|COMUNIDAD\s+MINERA)\b/.test(
        norm
    );
}

function extractGrantorCandidates(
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

const PRIVATE_ECONOMIC_FACT_TERMS = [
    'PRECIO',
    'TARIFA',
    'MAQUILA',
    'REGALIA',
    'NSR',
    'PENALIDAD',
    'DEDUCCION',
    'USD',
    'CLP',
    '$',
    '%',
    'LEY',
    'RECUPERACION',
    'HUMEDAD',
    'ANTICIPO',
    'MULTA',
    'GARANTIA',
];

const VOLUME_TMS_FACT_TERMS = [
    'CUPO',
    'VOLUMEN',
    'TONELAJE',
    'CUOTA',
    'TMS',
    'TMH',
    'TONELADAS',
    'CAPACIDAD MENSUAL',
    'ENTREGA MENSUAL',
];

const EXPIRY_DEADLINE_TERMS = [
    'TERMINO',
    'VENCIMIENTO',
    'VIGENCIA',
    'EXPIR',
    'PLAZO CONTRATO',
    'FIN CONTRATO',
    'FIN DE CONTRATO',
];

function extractDigestMonthlyTms(digest: Record<string, any>): number | null {
    const directCandidates = [
        digest.monthlyVolumeLimitTms,
        digest.authorizedMonthlyTms,
        digest.monthlyTms,
        digest.committedMonthlyTms,
    ];
    for (const raw of directCandidates) {
        const parsed = parseChileanDecimalNumber(raw);
        if (parsed !== null && parsed >= 0) return parsed;
    }
    if (!Array.isArray(digest.criticalFacts)) return null;
    for (const rawFact of digest.criticalFacts) {
        if (!rawFact || typeof rawFact !== 'object') continue;
        const fact = rawFact as Record<string, any>;
        const meta = normalizeMiningText(`${fact.section || ''} ${fact.label || ''} ${fact.unit || ''}`);
        if (!meta) continue;
        if (PRIVATE_ECONOMIC_FACT_TERMS.some((term) => meta.includes(term))) continue;
        if (!VOLUME_TMS_FACT_TERMS.some((term) => meta.includes(term))) continue;
        const parsed = parsePositiveNumericHint(fact.editedValue ?? fact.value);
        if (parsed > 0) return parsed;
    }
    return null;
}

function extractDigestExpiryIso(digest: Record<string, any>): string | null {
    const directCandidates = [
        digest.contractEndDate,
        digest.expiryDate,
        digest.endDate,
        digest.enamiExpiryDate,
    ];
    for (const raw of directCandidates) {
        const iso = parseChileanDateToIso(raw);
        if (iso) return iso;
    }
    if (Array.isArray(digest.extractedDeadlines)) {
        for (const rawDl of digest.extractedDeadlines) {
            if (!rawDl || typeof rawDl !== 'object') continue;
            const dl = rawDl as Record<string, any>;
            const dlText = normalizeMiningText(`${dl.label || ''} ${dl.consequence || ''}`);
            if (EXPIRY_DEADLINE_TERMS.some((term) => dlText.includes(term))) {
                const iso = parseChileanDateToIso(dl.dueDate);
                if (iso) return iso;
            }
        }
    }
    return null;
}

function computeOfftakeSummaryAndTms(
    offtakeDigests: Array<{ id: string; data: Record<string, any> }>,
    todayUtcMs: number
): {
    offtakeSummary: OfftakeSummary;
    enamiSummary: EnamiSummary;
    buyersSummary: BuyersSummary;
    p6DigestTms: number;
    p7DigestTms: number;
} {
    const buyers: string[] = [];
    const seenBuyers = new Set<string>();
    const enamiBuyers: string[] = [];
    const seenEnamiBuyers = new Set<string>();
    const enamiPlants: string[] = [];
    const seenEnamiPlants = new Set<string>();
    const privateBuyers: string[] = [];
    const seenPrivateBuyers = new Set<string>();

    let activeContractCount = 0;
    let totalMonthlyTms = 0;
    let hasAnyTms = false;
    let earliestExpiryDate: string | null = null;

    let enamiActiveCount = 0;
    let p6DigestTms = 0;
    let hasEnamiTms = false;
    let enamiEarliestExpiryDate: string | null = null;

    let privateActiveCount = 0;
    let p7DigestTms = 0;
    let hasPrivateTms = false;
    let privateEarliestExpiryDate: string | null = null;

    const pushUnique = (list: string[], seen: Set<string>, raw: unknown) => {
        const val = String(raw || '').trim();
        if (!val) return;
        const norm = normalizeMiningText(val);
        if (norm && !seen.has(norm) && list.length < 30) {
            seen.add(norm);
            list.push(val.slice(0, 160));
        }
    };

    for (const item of offtakeDigests) {
        const d = item.data || {};
        const expiryIso = extractDigestExpiryIso(d);
        const expiryMs = expiryIso ? parseDateUtcMs(expiryIso) : null;
        if (expiryMs !== null && expiryMs < todayUtcMs) {
            continue;
        }
        activeContractCount += 1;

        const cat = String(d.documentCategory || '').trim().toUpperCase();
        const isEnami =
            cat === 'ENAMI_PADRON' ||
            cat === 'ENAMI_CONTRACT' ||
            cat === 'ENAMI_CERTIFICATE' ||
            cat === 'ENAMI_ANEXO';

        const buyerName = String(d.buyerEntityName || (isEnami ? 'ENAMI' : '')).trim();
        pushUnique(buyers, seenBuyers, buyerName);

        if (expiryIso) {
            earliestExpiryDate = computeEffectiveLegalExpiryDate(earliestExpiryDate, expiryIso);
        }

        const monthlyTms = extractDigestMonthlyTms(d);
        if (monthlyTms !== null && monthlyTms > 0) {
            hasAnyTms = true;
            totalMonthlyTms += monthlyTms;
        }

        if (isEnami) {
            enamiActiveCount += 1;
            pushUnique(enamiBuyers, seenEnamiBuyers, buyerName);
            if (Array.isArray(d.enabledPlants)) {
                for (const pl of d.enabledPlants) pushUnique(enamiPlants, seenEnamiPlants, pl);
            }
            if (Array.isArray(d.enamiEnabledPlants)) {
                for (const pl of d.enamiEnabledPlants) pushUnique(enamiPlants, seenEnamiPlants, pl);
            }
            if (expiryIso) {
                enamiEarliestExpiryDate = computeEffectiveLegalExpiryDate(
                    enamiEarliestExpiryDate,
                    expiryIso
                );
            }
            if (monthlyTms !== null && monthlyTms > 0) {
                hasEnamiTms = true;
                p6DigestTms += monthlyTms;
            }
        } else {
            privateActiveCount += 1;
            pushUnique(privateBuyers, seenPrivateBuyers, buyerName);
            if (expiryIso) {
                privateEarliestExpiryDate = computeEffectiveLegalExpiryDate(
                    privateEarliestExpiryDate,
                    expiryIso
                );
            }
            if (monthlyTms !== null && monthlyTms > 0) {
                hasPrivateTms = true;
                p7DigestTms += monthlyTms;
            }
        }
    }

    return {
        offtakeSummary: {
            activeContractCount,
            buyers,
            totalMonthlyTms: hasAnyTms ? Number(totalMonthlyTms.toFixed(3)) : null,
            earliestExpiryDate,
        },
        enamiSummary: {
            activeContractCount: enamiActiveCount,
            totalMonthlyTms: hasEnamiTms ? Number(p6DigestTms.toFixed(3)) : null,
            earliestExpiryDate: enamiEarliestExpiryDate,
            buyers: enamiBuyers,
            enabledPlants: enamiPlants,
        },
        buyersSummary: {
            activeContractCount: privateActiveCount,
            totalMonthlyTms: hasPrivateTms ? Number(p7DigestTms.toFixed(3)) : null,
            earliestExpiryDate: privateEarliestExpiryDate,
            buyers: privateBuyers,
        },
        p6DigestTms: Number(p6DigestTms.toFixed(3)),
        p7DigestTms: Number(p7DigestTms.toFixed(3)),
    };
}

function evaluateTgrScopeAlerts(params: {
    pushAlert: (alert: EvaluatedComplianceAlert) => void;
    pidKey: string;
    scopeKey: string | null;
    scopeLabel: string;
    tenantId: string;
    projectId: string;
    sourceRef: string;
    sourceEntityId?: string;
    nowMs: number;
    todayUtcMs: number;
    currentYear: number;
    currentMonth: number;
    currentDay: number;
    hasTgrDoc: boolean;
    paidYear: number;
    explicitOverdue: boolean;
    rebajadaRequestedYear: number;
    surfaceHa: number;
    hasRol: boolean;
    skipRolMissing: boolean;
}): void {
    const {
        pushAlert,
        pidKey,
        scopeKey,
        scopeLabel,
        tenantId,
        projectId,
        sourceRef,
        sourceEntityId,
        nowMs,
        todayUtcMs,
        currentYear,
        currentMonth,
        currentDay,
        hasTgrDoc,
        paidYear,
        explicitOverdue,
        rebajadaRequestedYear,
        surfaceHa,
        hasRol,
        skipRolMissing,
    } = params;
    const prefix = scopeKey ? `${pidKey}_${scopeKey}` : pidKey;
    const suffix = scopeLabel ? ` (${scopeLabel})` : '';
    const entityFields = sourceEntityId ? { sourceEntityId } : {};

    if (!hasTgrDoc && !(paidYear > 0)) {
        const msg = `Patente Minera TGR no cargada${suffix}: riesgo patrimonial y rescate de Rol Nacional Minero pendiente (no bloquea operación).`;
        pushAlert({
            alertId: `${prefix}_tgr_patent_missing`,
            tenantId,
            projectId,
            category: 'TGR_PATENT',
            ruleCode: 'TGR_PATENT_MISSING',
            severity: 'CRITICAL',
            blocking: false,
            remediationTab: 'PATENTE',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef,
            ...entityFields,
        });
        return;
    }

    const tgrEval = evaluateTgrPatentTaxPeriod(nowMs, paidYear);
    const isOverdue = (paidYear > 0 && tgrEval.status === 'OVERDUE') || explicitOverdue;

    if (isOverdue) {
        const overdueYear = paidYear > 0 ? tgrEval.requiredYear : currentYear;
        const dueIso = paidYear > 0 ? tgrEval.dueDateIso : `${currentYear}-03-31`;
        const daysRem =
            paidYear > 0
                ? tgrEval.daysRemaining
                : Math.floor((Date.UTC(currentYear, 2, 31) - todayUtcMs) / DAY_MS);
        const msg = `Patente Minera TGR vencida${suffix} (período ${overdueYear}, vencimiento ${dueIso}): recargo 100% Art. 149 y riesgo de remate judicial Art. 146; conserva Dominio Vigente.`;
        pushAlert({
            alertId: `${prefix}_tgr_${overdueYear}_overdue`,
            tenantId,
            projectId,
            category: 'TGR_PATENT',
            ruleCode: 'TGR_PATENT_OVERDUE',
            severity: 'CRITICAL',
            blocking: false,
            remediationTab: 'PATENTE',
            title: msg,
            summary: msg,
            dueDate: dueIso,
            daysRemaining: daysRem,
            status: 'OPEN',
            sourceRef,
            ...entityFields,
        });
    } else if (paidYear > 0 && paidYear < currentYear) {
        const march31Ms = Date.UTC(currentYear, 2, 31);
        const tgrDaysRemaining = Math.floor((march31Ms - todayUtcMs) / DAY_MS);
        const eligibleSmallMining = surfaceHa === 0 || surfaceHa <= 500;

        if (
            currentMonth === 1 &&
            currentDay >= 15 &&
            eligibleSmallMining &&
            rebajadaRequestedYear < currentYear
        ) {
            const msg = `Postulación Patente Minera Rebajada TGR (0,1 UTM/ha)${suffix} vence el 1 de marzo de ${currentYear}.`;
            pushAlert({
                alertId: `${prefix}_tgr_${currentYear}_rebaja_jan15`,
                tenantId,
                projectId,
                category: 'TGR_PATENT',
                ruleCode: 'TGR_PATENT_REBAJADA_DUE',
                severity: 'ATTENTION',
                blocking: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: `${currentYear}-03-01`,
                daysRemaining: Math.floor((Date.UTC(currentYear, 2, 1) - todayUtcMs) / DAY_MS),
                status: 'OPEN',
                sourceRef,
                ...entityFields,
            });
        } else if (
            currentMonth === 2 &&
            currentDay >= 15 &&
            eligibleSmallMining &&
            rebajadaRequestedYear < currentYear
        ) {
            const msg = `Cierre inminente nómina Patente Minera Rebajada TGR${suffix} (1 de marzo de ${currentYear}).`;
            pushAlert({
                alertId: `${prefix}_tgr_${currentYear}_rebaja_feb15`,
                tenantId,
                projectId,
                category: 'TGR_PATENT',
                ruleCode: 'TGR_PATENT_REBAJADA_CRITICAL',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: `${currentYear}-03-01`,
                daysRemaining: Math.floor((Date.UTC(currentYear, 2, 1) - todayUtcMs) / DAY_MS),
                status: 'OPEN',
                sourceRef,
                ...entityFields,
            });
        }

        if (tgrDaysRemaining >= 0 && tgrDaysRemaining <= 45) {
            const severity: DynamicFactSeverity = tgrDaysRemaining <= 15 ? 'CRITICAL' : 'ATTENTION';
            const ruleCode = tgrDaysRemaining <= 15 ? 'TGR_PATENT_DUE_15D' : 'TGR_PATENT_DUE_45D';
            const msg = `Pago Patente Minera TGR${suffix} vence el 31 de marzo de ${currentYear} (restan ${tgrDaysRemaining} días).`;
            pushAlert({
                alertId: `${prefix}_tgr_${currentYear}_due`,
                tenantId,
                projectId,
                category: 'TGR_PATENT',
                ruleCode,
                severity,
                blocking: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: `${currentYear}-03-31`,
                daysRemaining: tgrDaysRemaining,
                status: 'OPEN',
                sourceRef,
                ...entityFields,
            });
        }
    }

    if (hasTgrDoc && !hasRol && !skipRolMissing) {
        const msg = `Rol Nacional Minero (SERNAGEOMIN) no registrado${suffix} tras carga de Patente TGR.`;
        pushAlert({
            alertId: `${prefix}_rol_nacional_minero_missing`,
            tenantId,
            projectId,
            category: 'TGR_PATENT',
            ruleCode: 'ROL_NACIONAL_MINERO_MISSING',
            severity: 'ATTENTION',
            blocking: false,
            remediationTab: 'PATENTE',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef,
            ...entityFields,
        });
    }
}

export function applyClarificationResolutions(
    alerts: EvaluatedComplianceAlert[],
    clarificationDocs: Array<Record<string, any>>,
    todayUtcMs: number
): {
    activeAlerts: EvaluatedComplianceAlert[];
    resolvedAlertIds: string[];
    resolvedByDocAlertIds: string[];
    resolvedByDocMap: Record<string, string>;
} {
    const activeAlerts: EvaluatedComplianceAlert[] = [];
    const resolvedAlertIds: string[] = [];
    const resolvedByDocAlertIds: string[] = [];
    const resolvedByDocMap: Record<string, string> = {};

    for (const alert of alerts) {
        const matchingDocs = clarificationDocs.filter((doc) =>
            doesClarificationMatchAlert(doc, alert)
        );
        if (matchingDocs.length === 0) {
            activeAlerts.push(alert);
            continue;
        }

        const alertCodeUpper = String(alert.ruleCode || '').trim().toUpperCase();
        const requiresValidFutureExpiry = EXPIRY_CLARIFICATION_RULE_CODES.has(alertCodeUpper);
        const resolvedDoc = matchingDocs.find((doc) => {
            const status = String(doc.resolutionStatus || 'ATTACHED_PENDING_REVIEW')
                .trim()
                .toUpperCase();
            if (status !== 'RESOLVED_BY_DOC') return false;
            if (requiresValidFutureExpiry) {
                const verifiedExpiryMs = parseStrictIsoDateUtcMs(doc.verifiedEffectiveExpiryDate);
                return verifiedExpiryMs !== null && verifiedExpiryMs > todayUtcMs;
            }
            if (alertCodeUpper === 'CROSS_PILLAR_ROL_CONFLICT') {
                return (
                    String(doc.rolNacionalMinero || '').trim().length >= 4 ||
                    status === 'RESOLVED_BY_DOC'
                );
            }
            if (
                alertCodeUpper === 'CROSS_PILLAR_SURFACE_CONFLICT' ||
                alertCodeUpper === 'CROSS_PILLAR_PERTENENCIAS_CONFLICT'
            ) {
                const surf = Number(doc.surfaceHa);
                return (Number.isFinite(surf) && surf > 0) || status === 'RESOLVED_BY_DOC';
            }
            return true;
        });

        if (resolvedDoc) {
            const clarId = String(
                resolvedDoc.clarificationId || resolvedDoc._sourceLegalDocId || resolvedDoc.casSha256 || ''
            ).trim();
            resolvedAlertIds.push(alert.alertId);
            resolvedByDocAlertIds.push(alert.alertId);
            if (clarId) resolvedByDocMap[alert.alertId] = clarId;
            continue;
        }

        const latestAttachment = matchingDocs[matchingDocs.length - 1];
        const clarificationFilename = String(
            latestAttachment.filename || latestAttachment.documentTitle || ''
        ).trim();
        const clarificationDocId =
            String(
                latestAttachment.clarificationId ||
                    latestAttachment._sourceLegalDocId ||
                    latestAttachment.casSha256 ||
                    ''
            ).trim() || null;
        activeAlerts.push({
            ...alert,
            status: 'CLARIFIED_PENDING_REVIEW',
            clarificationDocId,
            metadata: {
                ...(alert.metadata || {}),
                hasClarificationAttachment: true,
                ...(clarificationFilename ? { clarificationFilename } : {}),
            },
        });
    }

    return { activeAlerts, resolvedAlertIds, resolvedByDocAlertIds, resolvedByDocMap };
}

/**
 * Evaluador puro determinista (sin I/O Firestore) reutilizable en pre-visualización,
 * pruebas unitarias y motor de reconciliación síncrono.
 */
export function evaluateProjectComplianceAlerts(
    input: EvaluateProjectAlertsPureInput
): {
    alerts: EvaluatedComplianceAlert[];
    resolvedAlertIds: string[];
    resolvedByDocAlertIds: string[];
    resolvedByDocMap: Record<string, string>;
    alertsSummary: ProjectAlertsSummary;
    findingsSummary: FindingsSummary;
    realEligibility: OperationalEligibility;
    effectiveLegalExpiryDate: string | null;
    offtakeSummary: OfftakeSummary;
    enamiSummary: EnamiSummary;
    buyersSummary: BuyersSummary;
} {
    const nowMs =
        typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const nowDate = new Date(nowMs);
    const currentYear = nowDate.getUTCFullYear();
    const currentMonth = nowDate.getUTCMonth() + 1; // 1..12
    const currentDay = nowDate.getUTCDate();
    const todayUtcMs = Date.UTC(currentYear, nowDate.getUTCMonth(), currentDay);

    const projectId = input.projectId;
    const tenantId = input.tenantId;
    const data = input.projectData || {};
    const operationalStatus = String(data.operationalStatus || 'ACTIVE').trim().toUpperCase();
    const regulatoryStage = String(data.regulatoryStage || 'DESIGN_NO_EXPLOITATION').trim().toUpperCase();

    if (operationalStatus === 'CLOSED') {
        const emptyFindings = buildFindingsSummaryAndRealEligibility({
            projectData: data,
            tenures: [],
            legalDocuments: [],
            offtakeDigests: [],
            alerts: [],
            evaluatedAtMs: nowMs,
            regulatoryStage,
        });
        return {
            alerts: [],
            resolvedAlertIds: [],
            resolvedByDocAlertIds: [],
            resolvedByDocMap: {},
            alertsSummary: buildAlertsSummaryFromList([], nowMs, regulatoryStage, emptyFindings),
            findingsSummary: emptyFindings.findingsSummary,
            realEligibility: emptyFindings.realEligibility,
            effectiveLegalExpiryDate: null,
            offtakeSummary: {
                activeContractCount: 0,
                buyers: [],
                totalMonthlyTms: null,
                earliestExpiryDate: null,
            },
            enamiSummary: {
                activeContractCount: 0,
                totalMonthlyTms: null,
                earliestExpiryDate: null,
                buyers: [],
                enabledPlants: [],
            },
            buyersSummary: {
                activeContractCount: 0,
                totalMonthlyTms: null,
                earliestExpiryDate: null,
                buyers: [],
            },
        };
    }

    const legalDocuments = Array.isArray(input.legalDocuments) ? input.legalDocuments : [];
    const pillarExtractions = Array.isArray(input.pillarExtractions) ? input.pillarExtractions : [];
    const clarificationDocsFromLegal = extractClarificationDocsFromLegalDocuments(legalDocuments);
    const clarificationDocs: Array<Record<string, any>> = [
        ...(Array.isArray(data.clarificationDocuments) ? data.clarificationDocuments : []),
        ...(Array.isArray(input.clarificationDocuments) ? input.clarificationDocuments : []),
        ...clarificationDocsFromLegal,
    ].filter((doc): doc is Record<string, any> => Boolean(doc && typeof doc === 'object'));

    const alerts: EvaluatedComplianceAlert[] = [];
    const seenIds = new Set<string>();
    const pushAlert = (alert: EvaluatedComplianceAlert) => {
        if (seenIds.has(alert.alertId)) return;
        seenIds.add(alert.alertId);
        const kind = alert.kind || inferAlertKindFromRuleCode(alert.ruleCode);
        const inferredBucket = inferPillarBucketForAlert(alert);
        const pillarId: PillarFindingPillarId =
            alert.pillarId || (inferredBucket === 'UBICACION' ? 'P8_GLOBAL' : inferredBucket);
        const field = alert.field || alert.ruleCode.toLowerCase();
        const findingId =
            alert.findingId ||
            buildDeterministicFindingId(pillarId, alert.ruleCode, field, [
                { pillarId, documentId: alert.sourceEntityId || alert.projectId },
            ]);
        alerts.push({
            ...alert,
            findingId,
            kind,
            pillarId,
            field,
            blockingOperation: alert.blockingOperation ?? alert.blocking,
        });
    };

    const pidKey = sanitizeIdPart(projectId);
    const sernageomin = (
        data.sernageomin && typeof data.sernageomin === 'object' ? data.sernageomin : {}
    ) as Record<string, any>;
    const instrumentDigest = (
        data.instrumentDigest && typeof data.instrumentDigest === 'object' ? data.instrumentDigest : {}
    ) as Record<string, any>;

    // 1. Instrumento PEC / Declaración Minera (faltante, vencido, sin vigencia acreditada o próximo a vencer)
    const instrumentLegalDoc = legalDocuments.find(
        (d) =>
            d.data?.documentCategory === 'RES_SERNAGEOMIN_DM' ||
            d.data?.documentCategory === 'RES_SERNAGEOMIN_PM'
    )?.data;
    const explicitInstrumentExpiryRaw =
        sernageomin.expiryDate ??
        instrumentDigest.expiryDate ??
        sernageomin.permitExpiryDate ??
        sernageomin.resolutionExpiryDate ??
        data.permitExpiryDate ??
        instrumentLegalDoc?.expiryDate;
    const instrumentResolutionDateRaw =
        sernageomin.resolutionDate ??
        instrumentDigest.resolutionDate ??
        data.resolutionDate ??
        instrumentLegalDoc?.resolutionDate;
    const instrumentNotificationDateRaw =
        sernageomin.notificationDate ??
        instrumentDigest.notificationDate ??
        instrumentLegalDoc?.notificationDate;
    const instrumentUsefulLifeRaw =
        instrumentDigest.usefulLifeYears ??
        sernageomin.usefulLifeYears ??
        data.usefulLifeYears ??
        instrumentLegalDoc?.usefulLifeYears;
    const instrumentRawText =
        [
            instrumentDigest.executiveSummary,
            sernageomin.executiveSummary,
            extractStringFact(instrumentDigest.criticalFacts, ['VIDA UTIL', 'VIGENCIA', 'PLAZO']),
        ]
            .filter(Boolean)
            .join('\n') || null;

    const derivedInstrumentExpiry = deriveInstrumentExpiryDate({
        explicitExpiryDate: explicitInstrumentExpiryRaw,
        resolutionDate: instrumentResolutionDateRaw,
        notificationDate: instrumentNotificationDateRaw,
        usefulLifeYears: instrumentUsefulLifeRaw,
        rawText: instrumentRawText,
    });
    const instrumentExpiryMs = derivedInstrumentExpiry.expiryDate
        ? parseDateUtcMs(derivedInstrumentExpiry.expiryDate)
        : null;
    const instrumentIsIndefinite =
        instrumentDigest.isIndefinite === true ||
        sernageomin.isIndefinite === true ||
        data.instrumentIsIndefinite === true;

    const instrumentLabel =
        regulatoryStage === 'DECLARACION_MINERA' ||
        instrumentDigest.instrumentCategory === 'DECLARACION_MINERA'
            ? 'Declaración Minera SERNAGEOMIN'
            : 'PEC / Resolución SERNAGEOMIN';

    const hasInstrumentLoaded = Boolean(
        instrumentDigest.casSha256 ||
            sernageomin.resolutionCasSha256 ||
            sernageomin.resolutionNumber ||
            sernageomin.resolutionDate ||
            instrumentDigest.resolutionNumber ||
            instrumentDigest.resolutionDate ||
            sernageomin.expiryDate ||
            instrumentDigest.expiryDate ||
            instrumentLegalDoc
    );

    if (regulatoryStage !== 'DESIGN_NO_EXPLOITATION' && !hasInstrumentLoaded) {
        const msg = `${instrumentLabel} no cargado: acredite Resolución SERNAGEOMIN o Declaración Minera vigente para operar.`;
        pushAlert({
            alertId: `${pidKey}_instrument_missing`,
            tenantId,
            projectId,
            category: 'SERNAGEOMIN_RESOLUTION',
            ruleCode: 'INSTRUMENT_MISSING',
            severity: 'CRITICAL',
            blocking: true,
            remediationTab: 'INSTRUMENTO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    } else if (
        regulatoryStage !== 'DESIGN_NO_EXPLOITATION' &&
        hasInstrumentLoaded &&
        instrumentExpiryMs === null &&
        !instrumentIsIndefinite
    ) {
        const msg = `${instrumentLabel} sin fecha de vencimiento acreditada ni vida útil computable.`;
        pushAlert({
            alertId: `${pidKey}_instrument_expiry_unverified`,
            tenantId,
            projectId,
            category: 'SERNAGEOMIN_RESOLUTION',
            ruleCode: 'INSTRUMENT_EXPIRY_UNVERIFIED',
            severity: 'CRITICAL',
            blocking: true,
            remediationTab: 'INSTRUMENTO',
            title: msg,
            summary: `${msg} Acredite fecha de vencimiento explícita o vida útil desde resolución/notificación (Art. 596 DS 132).`,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: { expiryBasis: derivedInstrumentExpiry.expiryBasis },
        });
    }

    if (instrumentExpiryMs !== null) {
        const daysRemaining = Math.floor((instrumentExpiryMs - todayUtcMs) / DAY_MS);
        const dueIso = formatDateIso(instrumentExpiryMs);
        const expiryMeta = { expiryBasis: derivedInstrumentExpiry.expiryBasis };

        if (daysRemaining <= 0) {
            const msg = `${instrumentLabel} vencido (${dueIso}).`;
            pushAlert({
                alertId: `${pidKey}_instrument_expired`,
                tenantId,
                projectId,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'INSTRUMENT_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: expiryMeta,
            });
        } else if (daysRemaining <= 60) {
            const msg = `${instrumentLabel} vence en ${daysRemaining} días (${dueIso}).`;
            pushAlert({
                alertId: `${pidKey}_instrument_expiring_60d`,
                tenantId,
                projectId,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'INSTRUMENT_EXPIRING_60D',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: expiryMeta,
            });
        } else if (daysRemaining <= 180) {
            const msg = `${instrumentLabel} vence en ${daysRemaining} días (${dueIso}).`;
            pushAlert({
                alertId: `${pidKey}_instrument_expiring_180d`,
                tenantId,
                projectId,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'INSTRUMENT_EXPIRING_180D',
                severity: 'ATTENTION',
                blocking: false,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: expiryMeta,
            });
        }
    }

    // 1b. Plan de Cierre Ley 20.551 vencido (`CLOSURE_PLAN_EXPIRED`, CRITICAL + blocking)
    const explicitClosureExpiryRaw =
        sernageomin.closurePlanExpiryDate ??
        instrumentDigest.closurePlanExpiryDate ??
        data.closurePlanExpiryDate;
    const closureResDateRaw =
        sernageomin.closurePlanResolutionDate ??
        instrumentDigest.closurePlanResolutionDate ??
        instrumentResolutionDateRaw;
    const closureUsefulLifeRaw =
        sernageomin.closurePlanUsefulLifeYears ??
        instrumentDigest.closurePlanUsefulLifeYears;
    const hasClosurePlanEvidence = Boolean(
        explicitClosureExpiryRaw ||
            sernageomin.closurePlanResolutionDate ||
            instrumentDigest.closurePlanResolutionDate ||
            (closureUsefulLifeRaw !== undefined && closureUsefulLifeRaw !== null)
    );
    const closurePlanTypeUpper = String(
        sernageomin.closurePlanType || instrumentDigest.closurePlanType || ''
    )
        .trim()
        .toUpperCase();
    const closurePlanResolutionText = String(
        sernageomin.closurePlanResolution || instrumentDigest.closurePlanResolution || ''
    ).trim();
    const isClosurePlanExempt = closurePlanTypeUpper === 'EXEMPT_DM';

    const derivedClosureExpiry = hasClosurePlanEvidence
        ? deriveInstrumentExpiryDate({
              explicitExpiryDate: explicitClosureExpiryRaw,
              resolutionDate: closureResDateRaw,
              usefulLifeYears: closureUsefulLifeRaw,
          })
        : { expiryDate: null, expiryBasis: 'UNVERIFIED' as const };
    const closurePlanExpiryMs = derivedClosureExpiry.expiryDate
        ? parseDateUtcMs(derivedClosureExpiry.expiryDate)
        : null;

    const hasInstrumentDocumentOrResolution = Boolean(
        instrumentDigest.casSha256 ||
            sernageomin.resolutionCasSha256 ||
            sernageomin.resolutionNumber ||
            instrumentDigest.resolutionNumber ||
            instrumentLegalDoc ||
            closurePlanTypeUpper === 'PENDING'
    );
    const isInstrumentExpired =
        instrumentExpiryMs !== null && Math.floor((instrumentExpiryMs - todayUtcMs) / DAY_MS) <= 0;

    if (
        regulatoryStage !== 'DESIGN_NO_EXPLOITATION' &&
        hasInstrumentDocumentOrResolution &&
        !isInstrumentExpired &&
        !isClosurePlanExempt &&
        !closurePlanResolutionText &&
        closurePlanExpiryMs === null
    ) {
        const isDm =
            regulatoryStage === 'DECLARACION_MINERA' ||
            instrumentDigest.instrumentCategory === 'DECLARACION_MINERA';
        const msg =
            'Plan de Cierre Ley 20.551 no acreditado: registre resolución aprobatoria o exención aplicable.';
        pushAlert({
            alertId: `${pidKey}_closure_plan_missing`,
            tenantId,
            projectId,
            category: 'TEMP_SUSPENSION_CLOSURE',
            kind: 'MISSING_CRITICAL',
            ruleCode: 'CLOSURE_PLAN_MISSING',
            pillarId: 'P4_SERNAGEOMIN',
            field: 'closurePlanResolution',
            severity: isDm ? 'ATTENTION' : 'CRITICAL',
            blocking: false,
            blockingOperation: false,
            remediationTab: 'INSTRUMENTO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    } else if (
        regulatoryStage !== 'DESIGN_NO_EXPLOITATION' &&
        !isClosurePlanExempt &&
        closurePlanResolutionText &&
        closurePlanExpiryMs === null
    ) {
        const msg = `Plan de Cierre Ley 20.551 (${closurePlanResolutionText}) sin fecha de vencimiento verificada ni vida útil computable.`;
        pushAlert({
            alertId: `${pidKey}_closure_plan_expiry_unverified`,
            tenantId,
            projectId,
            category: 'TEMP_SUSPENSION_CLOSURE',
            kind: 'MISSING_CRITICAL',
            ruleCode: 'CLOSURE_PLAN_EXPIRY_UNVERIFIED',
            pillarId: 'P4_SERNAGEOMIN',
            field: 'closurePlanExpiryDate',
            severity: 'ATTENTION',
            blocking: false,
            blockingOperation: false,
            remediationTab: 'INSTRUMENTO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    }

    if (closurePlanExpiryMs !== null) {
        const closureDaysRemaining = Math.floor((closurePlanExpiryMs - todayUtcMs) / DAY_MS);
        const closureDueIso = formatDateIso(closurePlanExpiryMs);
        const closureResRef = String(
            sernageomin.closurePlanResolution || instrumentDigest.closurePlanResolution || ''
        ).trim();
        const closureLabel = closureResRef
            ? `Plan de Cierre Ley 20.551 (${closureResRef})`
            : 'Plan de Cierre Ley 20.551';
        if (closureDaysRemaining <= 0) {
            const msg = `${closureLabel} vencido (${closureDueIso}).`;
            pushAlert({
                alertId: `${pidKey}_closure_plan_expired`,
                tenantId,
                projectId,
                category: 'TEMP_SUSPENSION_CLOSURE',
                ruleCode: 'CLOSURE_PLAN_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: `${msg} Requiere actualización o renovación aprobada por SERNAGEOMIN para operar legalmente.`,
                dueDate: closureDueIso,
                daysRemaining: closureDaysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { expiryBasis: derivedClosureExpiry.expiryBasis },
            });
        } else if (closureDaysRemaining <= 60) {
            const msg = `${closureLabel} vence en ${closureDaysRemaining} días (${closureDueIso}).`;
            pushAlert({
                alertId: `${pidKey}_closure_plan_expiring_60d`,
                tenantId,
                projectId,
                category: 'TEMP_SUSPENSION_CLOSURE',
                ruleCode: 'CLOSURE_PLAN_EXPIRING_60D',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: `${msg} Gestione actualización o prórroga ante SERNAGEOMIN antes del vencimiento.`,
                dueDate: closureDueIso,
                daysRemaining: closureDaysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { expiryBasis: derivedClosureExpiry.expiryBasis },
            });
        } else if (closureDaysRemaining <= 180) {
            const msg = `${closureLabel} vence en ${closureDaysRemaining} días (${closureDueIso}).`;
            pushAlert({
                alertId: `${pidKey}_closure_plan_expiring_180d`,
                tenantId,
                projectId,
                category: 'TEMP_SUSPENSION_CLOSURE',
                ruleCode: 'CLOSURE_PLAN_EXPIRING_180D',
                severity: 'ATTENTION',
                blocking: false,
                remediationTab: 'INSTRUMENTO',
                title: msg,
                summary: `${msg} Planifique revisión preventiva del Plan de Cierre Ley 20.551 ante SERNAGEOMIN.`,
                dueDate: closureDueIso,
                daysRemaining: closureDaysRemaining,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { expiryBasis: derivedClosureExpiry.expiryBasis },
            });
        }
    }

    // 2..6. Propiedad Minera (`mining_tenures`): CDV, Contratos Terceros, Exploración, Vigencia Truncada, TGR (evaluación 1:N sin enmascaramiento)
    const tenures = Array.isArray(input.tenures) ? input.tenures : [];
    const normalizedAccountTax = cleanTaxId(input.accountTaxId);
    const enamiPadron = (
        data.enamiPadron && typeof data.enamiPadron === 'object' ? data.enamiPadron : {}
    ) as Record<string, any>;
    const enamiDocs = Array.isArray(enamiPadron.documents) ? enamiPadron.documents : [];
    const hasEnamiPillarActive = Boolean(
        enamiPadron.enrolled === true ||
            enamiDocs.length > 0 ||
            enamiPadron.padronCasSha256
    );
    const sernMonthlyTpm =
        parseChileanDecimalNumber(
            sernageomin.authorizedMonthlyTpm ??
                instrumentDigest.authorizedMonthlyTpm ??
                data.authorizedMonthlyTpm
        ) ?? 0;

    // 1c. Tope legal Declaración Minera D.S. N° 1/2024 (> 1.000 t/mes -> CRITICAL bloqueante)
    const isDeclaracionMinera =
        regulatoryStage === 'DECLARACION_MINERA' ||
        String(instrumentDigest.instrumentCategory || '').trim().toUpperCase() ===
            'DECLARACION_MINERA';
    if (isDeclaracionMinera && sernMonthlyTpm > 1000) {
        const msg = `Capacidad (${sernMonthlyTpm} t/mes) supera el tope D.S. N° 1/2024 de 1.000 t/mes para Declaración Minera; corresponde Proyecto Minero / PEC.`;
        pushAlert({
            alertId: `${pidKey}_dm_exceeds_1000_tpm_ds1_2024`,
            tenantId,
            projectId,
            category: 'SERNAGEOMIN_RESOLUTION',
            kind: 'REGULATORY_LIMIT',
            ruleCode: 'DM_EXCEEDS_1000_TPM_DS1_2024',
            pillarId: 'P4_SERNAGEOMIN',
            field: 'authorizedMonthlyTpm',
            severity: 'CRITICAL',
            blocking: true,
            blockingOperation: true,
            remediationTab: 'INSTRUMENTO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: {
                authorizedMonthlyTpm: sernMonthlyTpm,
                legalLimitTpm: 1000,
                decree: 'D.S. N° 1/2024',
            },
        });
    }

    let earliestContractEndIso: string | null = null;

    const hasRolInProjectOrDocs =
        String(data.rolNacionalMinero || '').trim().length > 0 ||
        String(instrumentDigest.rolNacionalMinero || '').trim().length > 0 ||
        extractStringFact(instrumentDigest.criticalFacts, ['ROL NACIONAL', 'ROL MINERO']).length > 0 ||
        legalDocuments.some(
            (d) =>
                String(
                    d.data?.rolNacionalMinero ||
                        d.data?.structuredProposal?.tenure?.rolNacionalMinero ||
                        d.data?.structuredProposal?.tgrPatent?.rolNacionalMinero ||
                        ''
                ).trim().length > 0 ||
                extractStringFact(d.data?.criticalFacts || d.data?.extractedFacts, [
                    'ROL NACIONAL',
                    'ROL MINERO',
                ]).length > 0
        );

    const hasSurfaceInProjectOrDocs =
        Number(data.totalSurfaceHa || data.surfaceHa || 0) > 0 ||
        Number(sernageomin.surfaceHa || 0) > 0 ||
        Number(instrumentDigest.surfaceHa || 0) > 0 ||
        parsePositiveNumericHint(
            extractStringFact(instrumentDigest.criticalFacts, ['SUPERFICIE', 'HECTAREA'])
        ) > 0 ||
        legalDocuments.some(
            (d) =>
                parsePositiveNumericHint(
                    d.data?.surfaceHa ??
                        d.data?.structuredProposal?.tenure?.surfaceHa ??
                        d.data?.structuredProposal?.tgrPatent?.surfaceHa
                ) > 0 ||
                parsePositiveNumericHint(
                    extractStringFact(d.data?.criticalFacts || d.data?.extractedFacts, [
                        'SUPERFICIE',
                        'HECTAREA',
                    ])
                ) > 0
        );

    const hasGlobalCdvDoc = legalDocuments.some((d) => d.data?.documentCategory === 'CDV');
    const hasGlobalTgrDoc =
        legalDocuments.some((d) => d.data?.documentCategory === 'PATENTE_TGR') ||
        Boolean(data.tgrPatentCasSha256 || data.tgrReceiptCasSha256);

    if (tenures.length === 0 && !hasGlobalCdvDoc) {
        const msg =
            'Certificado de Dominio Vigente (CDV) no cargado: acredite vigencia de la concesión en el Conservador de Minas.';
        pushAlert({
            alertId: `${pidKey}_cdv_missing`,
            tenantId,
            projectId,
            category: 'CDV_ENAMI_AGING',
            ruleCode: 'CDV_MISSING',
            severity: 'CRITICAL',
            blocking: true,
            remediationTab: 'DOMINIO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    }

    for (const tenure of tenures) {
        const t = tenure.data || {};
        const tidKey = sanitizeIdPart(tenure.id);
        const sourceRef = `mining_tenures/${tenure.id}`;
        const concessionLabel = String(t.concessionName || '').trim();
        const tenureSuffix = tenures.length > 1 && concessionLabel ? concessionLabel : '';

        const hasTenureCdv =
            Boolean(t.cdvIssueDate || t.cdvCasSha256 || t.cdvDownloadUrl) ||
            (tenures.length === 1 && hasGlobalCdvDoc);
        if (!hasTenureCdv) {
            const msg = tenureSuffix
                ? `Certificado de Dominio Vigente (CDV) no cargado para pertenencia ${tenureSuffix}.`
                : 'Certificado de Dominio Vigente (CDV) no cargado: acredite vigencia de la concesión en el Conservador de Minas.';
            pushAlert({
                alertId:
                    tenures.length === 1
                        ? `${pidKey}_cdv_missing`
                        : `${pidKey}_${tidKey}_cdv_missing`,
                tenantId,
                projectId,
                category: 'CDV_ENAMI_AGING',
                ruleCode: 'CDV_MISSING',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'DOMINIO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        const subtype = String(t.tgrDocumentSubtype || '').trim().toUpperCase();
        const hasPatentSlot = Boolean(t.tgrPatentCasSha256);
        const hasReceiptSlot = Boolean(t.tgrReceiptCasSha256);
        const isPairWithReceipt =
            hasPatentSlot &&
            hasReceiptSlot &&
            (t.tgrPatentCasSha256 !== t.tgrReceiptCasSha256 ||
                subtype !== 'COMPROBANTE_TRANSACCION');
        const isReceiptOnly =
            !isPairWithReceipt &&
            ((hasReceiptSlot && !hasPatentSlot) || subtype === 'COMPROBANTE_TRANSACCION');

        const certPaidYear = deriveTenureCertPaidYear(t);
        const rawReceiptPaidYear = deriveTenureReceiptPaidYear(t);
        const receiptPaidYear =
            rawReceiptPaidYear > 0 ? rawReceiptPaidYear : isReceiptOnly ? certPaidYear : 0;

        const tenureHasOwnRol =
            String(t.rolNacionalMinero || '').trim().length > 0 ||
            String(t.thirdPartyContract?.rolNacionalMinero || '').trim().length > 0 ||
            extractStringFact(t.thirdPartyContract?.criticalFacts, [
                'ROL NACIONAL',
                'ROL MINERO',
            ]).length > 0;
        const tenureHasRol = tenureHasOwnRol || (tenures.length === 1 && hasRolInProjectOrDocs);

        const tenureHasOwnSurface =
            Number(t.surfaceHa || 0) > 0 ||
            parsePositiveNumericHint(
                extractStringFact(t.thirdPartyContract?.criticalFacts, [
                    'SUPERFICIE',
                    'HECTAREA',
                ])
            ) > 0;
        const tenureHasSurface =
            tenureHasOwnSurface || (tenures.length === 1 && hasSurfaceInProjectOrDocs);

        const fallbackProjectTgrYear =
            tenures.length === 1 ? Number(data.patenteTgrPaidYear || 0) : 0;
        let tenurePaidYear = fallbackProjectTgrYear;
        let tenureHasCertDoc = hasPatentSlot;
        let tenureEmittedCertMissing = false;
        let tenureResolvedByReceipt = false;

        if (isPairWithReceipt) {
            tenureHasCertDoc = true;
            const certPayerTax = cleanTaxId(t.tgrPayerTaxId);
            const receiptPayerTax = cleanTaxId(t.tgrReceiptPayerTaxId);
            const hasTaxpayerMismatch = Boolean(
                certPayerTax && receiptPayerTax && certPayerTax !== receiptPayerTax
            );

            if (hasTaxpayerMismatch) {
                const msg = `RUT pagador del Comprobante TGR (${t.tgrReceiptPayerTaxId}) difiere del Certificado TGR (${t.tgrPayerTaxId}).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_tgr_receipt_taxpayer_mismatch`,
                    tenantId,
                    projectId,
                    category: 'TGR_PATENT',
                    ruleCode: 'TGR_RECEIPT_TAXPAYER_MISMATCH',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'PATENTE',
                    title: msg,
                    summary: msg,
                    dueDate: null,
                    daysRemaining: null,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
                tenurePaidYear = certPaidYear || fallbackProjectTgrYear;
            } else {
                tenurePaidYear = Math.max(certPaidYear || 0, receiptPaidYear || 0) || fallbackProjectTgrYear;

                if (receiptPaidYear > 0) {
                    const receiptEval = evaluateTgrPatentTaxPeriod(nowMs, receiptPaidYear);
                    if (receiptEval.status === 'VALID' && certPaidYear < receiptEval.requiredYear) {
                        tenureResolvedByReceipt = true;
                        const msg = `Pago TGR ${receiptPaidYear} acreditado con comprobante de transacción; pendiente adjuntar Certificado de Pago vigente (${receiptEval.requiredYear}).`;
                        pushAlert({
                            alertId: `${pidKey}_${tidKey}_tgr_certificado_vigente_pending`,
                            tenantId,
                            projectId,
                            category: 'TGR_PATENT',
                            ruleCode: 'TGR_CERTIFICADO_VIGENTE_PENDING',
                            severity: 'ATTENTION',
                            blocking: false,
                            remediationTab: 'PATENTE',
                            title: msg,
                            summary: msg,
                            dueDate: null,
                            daysRemaining: null,
                            status: 'OPEN',
                            sourceRef,
                            sourceEntityId: tenure.id,
                        });
                    }
                }
            }
        } else if (isReceiptOnly) {
            if (receiptPaidYear > 0) {
                const receiptEval = evaluateTgrPatentTaxPeriod(nowMs, receiptPaidYear);
                tenurePaidYear = receiptPaidYear;
                if (receiptEval.status === 'VALID') {
                    tenureResolvedByReceipt = true;
                }
            }

            if (!tenureHasRol) {
                tenureEmittedCertMissing = true;
                const msg =
                    'Comprobante de Transacción TGR sin Certificado de Pago ni Rol Nacional Minero acreditado en la faena.';
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_tgr_certificado_missing`,
                    tenantId,
                    projectId,
                    category: 'TGR_PATENT',
                    ruleCode: 'TGR_CERTIFICADO_MISSING',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'PATENTE',
                    title: msg,
                    summary: msg,
                    dueDate: null,
                    daysRemaining: null,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            } else {
                const receiptValidOrUnknown =
                    receiptPaidYear === 0 ||
                    evaluateTgrPatentTaxPeriod(nowMs, receiptPaidYear).status === 'VALID';
                if (receiptValidOrUnknown && (tenureHasSurface || tenureHasRol)) {
                    const msg =
                        receiptPaidYear > 0
                            ? `Comprobante de Transacción TGR ${receiptPaidYear} cargado; pendiente adjuntar Certificado de Pago oficial.`
                            : 'Comprobante de Transacción TGR cargado; pendiente adjuntar Certificado de Pago oficial.';
                    pushAlert({
                        alertId: `${pidKey}_${tidKey}_tgr_certificado_vigente_pending`,
                        tenantId,
                        projectId,
                        category: 'TGR_PATENT',
                        ruleCode: 'TGR_CERTIFICADO_VIGENTE_PENDING',
                        severity: 'ATTENTION',
                        blocking: false,
                        remediationTab: 'PATENTE',
                        title: msg,
                        summary: msg,
                        dueDate: null,
                        daysRemaining: null,
                        status: 'OPEN',
                        sourceRef,
                        sourceEntityId: tenure.id,
                    });
                }
            }
        } else {
            tenurePaidYear = certPaidYear || fallbackProjectTgrYear;
        }

        let tenureRebajadaYear = Math.max(
            Number(t.patenteTgrRebajadaRequestedYear || 0),
            tenures.length === 1 ? Number(data.patenteTgrRebajadaRequestedYear || 0) : 0
        );
        if (t.tgrPatentReducedBenefit === true && tenurePaidYear >= currentYear) {
            tenureRebajadaYear = Math.max(tenureRebajadaYear, currentYear);
        }

        const hasTenureTgrDoc =
            Boolean(hasPatentSlot || hasReceiptSlot || subtype === 'COMPROBANTE_TRANSACCION') ||
            (tenures.length === 1 && hasGlobalTgrDoc);
        const tenureExplicitOverdue =
            !tenureResolvedByReceipt &&
            String(t.tgrPatentStatus || '').trim().toUpperCase() === 'OVERDUE';
        const tenureSurfaceHa =
            Number(t.surfaceHa || 0) > 0
                ? Number(t.surfaceHa)
                : tenures.length === 1
                ? Number(data.totalSurfaceHa || 0)
                : 0;

        evaluateTgrScopeAlerts({
            pushAlert,
            pidKey,
            scopeKey: tenures.length === 1 ? null : tidKey,
            scopeLabel: tenureSuffix,
            tenantId,
            projectId,
            sourceRef,
            sourceEntityId: tenure.id,
            nowMs,
            todayUtcMs,
            currentYear,
            currentMonth,
            currentDay,
            hasTgrDoc: hasTenureTgrDoc,
            paidYear: tenurePaidYear,
            explicitOverdue: tenureExplicitOverdue,
            rebajadaRequestedYear: tenureRebajadaYear,
            surfaceHa: tenureSurfaceHa,
            hasRol: tenureHasRol,
            skipRolMissing: tenureEmittedCertMissing && !tenureHasCertDoc,
        });

        // 2. Antigüedad CDV (>90d OBSOLETE CRITICAL, 76-90d CRITICAL, 61-75d ATTENTION + cruce ENAMI)
        const cdvIssueMs = parseDateUtcMs(t.cdvIssueDate);
        if (cdvIssueMs !== null) {
            const cdvAgeDays = Math.floor((todayUtcMs - cdvIssueMs) / DAY_MS);
            const cdvDeadlineMs = cdvIssueMs + 90 * DAY_MS;
            const cdvDeadlineIso = formatDateIso(cdvDeadlineMs);
            const daysRemaining = 90 - cdvAgeDays;

            if (cdvAgeDays > 90) {
                const msg = `CDV obsoleto (${cdvAgeDays} días desde emisión; tope legal SERNAGEOMIN/ENAMI: 90 días).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_cdv_obsolete_90d`,
                    tenantId,
                    projectId,
                    category: 'CDV_ENAMI_AGING',
                    ruleCode: 'CDV_OBSOLETE_90D',
                    severity: 'CRITICAL',
                    blocking: regulatoryStage !== 'DESIGN_NO_EXPLOITATION',
                    remediationTab: 'DOMINIO',
                    title: msg,
                    summary: msg,
                    dueDate: cdvDeadlineIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });

                if (hasEnamiPillarActive) {
                    const enamiCdvMsg = `CDV vencido para Padrón ENAMI (${cdvAgeDays} días > límite 90 días)${tenureSuffix ? ` en ${tenureSuffix}` : ''}.`;
                    pushAlert({
                        alertId: `${pidKey}_${tidKey}_cdv_expired_for_enami`,
                        tenantId,
                        projectId,
                        category: 'CDV_ENAMI_AGING',
                        ruleCode: 'CDV_EXPIRED_FOR_ENAMI',
                        severity: 'CRITICAL',
                        blocking: false,
                        remediationTab: 'DOMINIO',
                        title: enamiCdvMsg,
                        summary: enamiCdvMsg,
                        dueDate: cdvDeadlineIso,
                        daysRemaining,
                        status: 'OPEN',
                        sourceRef,
                        sourceEntityId: tenure.id,
                        metadata: { blocksEnamiDispatch: true },
                    });
                }
            } else if (cdvAgeDays >= 76) {
                const msg = `CDV próximo a caducar (${cdvAgeDays} días desde emisión; restan ${daysRemaining} días del tope 90d).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_cdv_aging_76_90d`,
                    tenantId,
                    projectId,
                    category: 'CDV_ENAMI_AGING',
                    ruleCode: 'CDV_AGING_76_90D',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'DOMINIO',
                    title: msg,
                    summary: msg,
                    dueDate: cdvDeadlineIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            } else if (cdvAgeDays >= 61) {
                const msg = `CDV envejeciendo (${cdvAgeDays} días desde emisión; restan ${daysRemaining} días del tope 90d).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_cdv_aging_61_75d`,
                    tenantId,
                    projectId,
                    category: 'CDV_ENAMI_AGING',
                    ruleCode: 'CDV_AGING_61_75D',
                    severity: 'ATTENTION',
                    blocking: false,
                    remediationTab: 'DOMINIO',
                    title: msg,
                    summary: msg,
                    dueDate: cdvDeadlineIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            }
        }

        // 3. Concesión de Exploración operando (CRITICAL en operación / ATTENTION en diseño)
        const concessionType = String(t.concessionType || 'EXPLOITATION').trim().toUpperCase();
        if (concessionType === 'EXPLORATION') {
            const isOperating = regulatoryStage !== 'DESIGN_NO_EXPLOITATION';
            const msg = isOperating
                ? 'Concesión de exploración (pedimento/manifestación) no habilita explotación minera productiva.'
                : 'Concesión en etapa de exploración: requiere constitución de explotación antes de extraer.';
            pushAlert({
                alertId: `${pidKey}_${tidKey}_concession_exploration_only`,
                tenantId,
                projectId,
                category: 'CONCESSION_STATUS',
                ruleCode: 'CONCESSION_EXPLORATION_ONLY',
                severity: isOperating ? 'CRITICAL' : 'ATTENTION',
                blocking: isOperating,
                remediationTab: 'DOMINIO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        // 4. Titularidad tercero sin contrato habilitante (`THIRD_PARTY_TITLE_MISSING`)
        const titleType = String(t.exploitationTitleType || 'OWNED').trim().toUpperCase();
        const thirdPartyContract =
            t.thirdPartyContract && typeof t.thirdPartyContract === 'object'
                ? (t.thirdPartyContract as Record<string, any>)
                : null;
        const ownerTaxClean = cleanTaxId(t.registeredOwnerTaxId);
        const rutMismatchOwn =
            Boolean(normalizedAccountTax && ownerTaxClean && ownerTaxClean !== normalizedAccountTax) &&
            titleType === 'OWNED';
        const requiresThirdPartyDoc =
            t.ownershipMatchStatus === 'THIRD_PARTY_REQUIRED' ||
            titleType !== 'OWNED' ||
            rutMismatchOwn;

        if (requiresThirdPartyDoc && !thirdPartyContract) {
            const msg =
                'Titular del CDV corresponde a un tercero sin contrato notariado habilitante cargado.';
            pushAlert({
                alertId: `${pidKey}_${tidKey}_third_party_title_missing`,
                tenantId,
                projectId,
                category: 'THIRD_PARTY_CONTRACT',
                ruleCode: 'THIRD_PARTY_TITLE_MISSING',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'TIPO_USO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        // 4b. Cruce otorgante(s) del título tercero vs titular inscrito en CDV (`THIRD_PARTY_GRANTOR_CDV_MISMATCH`)
        const registeredOwnerName = String(t.registeredOwnerName || '').trim();
        const grantorCandidates = extractGrantorCandidates(thirdPartyContract);
        if (
            titleType !== 'OWNED' &&
            thirdPartyContract &&
            registeredOwnerName &&
            grantorCandidates.length > 0
        ) {
            const ownerTax = cleanTaxId(t.registeredOwnerTaxId);
            const ownerIsLegalEntity = isLegalEntityMiningName(registeredOwnerName);
            const anyGrantorMatchesOwner = grantorCandidates.some((g) => {
                const grantorTax = cleanTaxId(g.taxId);
                if (ownerTax && grantorTax && ownerTax === grantorTax) return true;
                if (!g.name) return false;
                if (ownerIsLegalEntity && !isLegalEntityMiningName(g.name)) return false;
                return entityNamesMatchSignificantTokens(registeredOwnerName, g.name);
            });
            if (!anyGrantorMatchesOwner) {
                const grantorDisplay = grantorCandidates
                    .map((g) => g.name || g.taxId)
                    .filter(Boolean)
                    .join(', ');
                const msg = `Otorgante (${grantorDisplay}) difiere del titular inscrito en CDV (${registeredOwnerName}): acreditar Poder, Ratificación o Personería.`.slice(
                    0,
                    220
                );
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_third_party_grantor_cdv_mismatch`,
                    tenantId,
                    projectId,
                    category: 'THIRD_PARTY_TITLE',
                    ruleCode: 'THIRD_PARTY_GRANTOR_CDV_MISMATCH',
                    severity: 'ATTENTION',
                    blocking: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: `El otorgante del título habilitante (${grantorDisplay}) no coincide con el titular inscrito en el CDV (${registeredOwnerName}). Adjunte Poder, Ratificación o Personería vigente del titular inscrito.`,
                    dueDate: null,
                    daysRemaining: null,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            }
        }

        // 4c. Opción de Compra Art. 169 Código de Minería sin inscripción en Registro de Hipotecas y Gravámenes
        const effectiveThirdPartyContractType = String(
            thirdPartyContract?.contractType || titleType || ''
        )
            .trim()
            .toUpperCase();
        if (
            (titleType === 'PURCHASE_OPTION_ART169' ||
                effectiveThirdPartyContractType === 'PURCHASE_OPTION_ART169') &&
            thirdPartyContract &&
            thirdPartyContract.hipotecasInscribed !== true
        ) {
            const msg =
                'Opción de compra Art. 169 C. Minería requiere inscripción en Registro de Hipotecas y Gravámenes del Conservador de Minas.';
            pushAlert({
                alertId: `${pidKey}_${tidKey}_art169_not_inscribed`,
                tenantId,
                projectId,
                category: 'THIRD_PARTY_CONTRACT',
                ruleCode: 'ART169_NOT_INSCRIBED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'TIPO_USO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        // 4d. Cláusula de pago de Patente Minera no especificada en contrato de terceros
        if (
            titleType !== 'OWNED' &&
            thirdPartyContract &&
            (!thirdPartyContract.patentPayerParty ||
                String(thirdPartyContract.patentPayerParty).trim().toUpperCase() === 'UNSPECIFIED')
        ) {
            const msg =
                'El contrato de tercero no estipula expresamente quién paga la Patente Minera.';
            pushAlert({
                alertId: `${pidKey}_${tidKey}_missing_patent_payer_clause`,
                tenantId,
                projectId,
                category: 'THIRD_PARTY_CONTRACT',
                kind: 'MISSING_CRITICAL',
                ruleCode: 'MISSING_PATENT_PAYER_CLAUSE',
                pillarId: 'P3_THIRD_PARTY',
                field: 'thirdPartyContract.patentPayerParty',
                severity: 'ATTENTION',
                blocking: false,
                blockingOperation: false,
                remediationTab: 'TIPO_USO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        // 4e. Validación determinista Módulo-11 de RUTs chilenos en pertenencia y contrato
        const rutCandidates: Array<{ field: string; value: unknown; tab: RemediationTab; pillarId: PillarFindingPillarId }> = [
            { field: 'tenure.registeredOwnerTaxId', value: t.registeredOwnerTaxId, tab: 'DOMINIO', pillarId: 'P1_CDV' },
            { field: 'tenure.tgrPayerTaxId', value: t.tgrPayerTaxId, tab: 'PATENTE', pillarId: 'P2_TGR' },
            { field: 'tenure.tgrReceiptPayerTaxId', value: t.tgrReceiptPayerTaxId, tab: 'PATENTE', pillarId: 'P2_TGR' },
            { field: 'thirdPartyContract.grantorTaxId', value: thirdPartyContract?.grantorTaxId, tab: 'TIPO_USO', pillarId: 'P3_THIRD_PARTY' },
            { field: 'thirdPartyContract.operatorTaxId', value: thirdPartyContract?.operatorTaxId, tab: 'TIPO_USO', pillarId: 'P3_THIRD_PARTY' },
        ];
        for (const cand of rutCandidates) {
            const rawRut = String(cand.value || '').trim();
            if (!rawRut) continue;
            const res = validateChileanRut(rawRut);
            if (!res.valid) {
                const msg = `RUT inválido según Módulo-11 en ${cand.field} (${rawRut}).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_invalid_rut_${sanitizeIdPart(cand.field)}`,
                    tenantId,
                    projectId,
                    category: cand.tab === 'PATENTE' ? 'TGR_PATENT' : cand.tab === 'TIPO_USO' ? 'THIRD_PARTY_CONTRACT' : 'CDV_ENAMI_AGING',
                    kind: 'INVALID_FORMAT',
                    ruleCode: 'INVALID_CHILEAN_RUT_MOD11',
                    pillarId: cand.pillarId,
                    field: cand.field,
                    severity: 'ATTENTION',
                    blocking: false,
                    blockingOperation: false,
                    remediationTab: cand.tab,
                    title: msg,
                    summary: msg,
                    dueDate: null,
                    daysRemaining: null,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                    metadata: { invalidValue: rawRut, field: cand.field },
                });
            }
        }

        // 5. Contrato de tercero vencido o por vencer (`THIRD_PARTY_TITLE_EXPIRED`)
        const isIndefinite =
            thirdPartyContract?.isIndefinite === true ||
            String(thirdPartyContract?.contractType || '').toUpperCase() === 'PURCHASE_SALE';
        const contractEndRaw = thirdPartyContract?.endDate ?? t.contractEndDate;
        const contractEndMs = !isIndefinite ? parseDateUtcMs(contractEndRaw) : null;

        // 5b. Cruce ENAMI vs Contrato de Terceros (facultad expresa ENAMI y duración mínima 1 año)
        if (hasEnamiPillarActive && requiresThirdPartyDoc && thirdPartyContract) {
            if (thirdPartyContract.hasCommercialFacultyEnami === false) {
                const msg =
                    'Título habilitante de tercero sin facultad expresa de comercialización en ENAMI / poderes de compra.';
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_missing_enami_commercial_faculty`,
                    tenantId,
                    projectId,
                    category: 'ENAMI_PADRON',
                    ruleCode: 'MISSING_ENAMI_COMMERCIAL_FACULTY',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: null,
                    daysRemaining: null,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                    metadata: { blocksEnamiDispatch: true },
                });
            }

            if (!isIndefinite) {
                const startIso = parseChileanDateToIso(thirdPartyContract.startDate);
                const endIso = parseChileanDateToIso(contractEndRaw);
                if (endIso) {
                    const oneYearMinIso = addYearsPreservingLeap(
                        startIso ?? formatDateIso(todayUtcMs),
                        1
                    );
                    if (oneYearMinIso && endIso < oneYearMinIso) {
                        const endMs = parseDateUtcMs(endIso);
                        const daysRem =
                            endMs !== null ? Math.floor((endMs - todayUtcMs) / DAY_MS) : null;
                        const msg = `Contrato de tercero con duración menor a 1 año (vence ${endIso}): insuficiente para Padrón ENAMI.`;
                        pushAlert({
                            alertId: `${pidKey}_${tidKey}_enami_third_party_duration_under_1y`,
                            tenantId,
                            projectId,
                            category: 'ENAMI_PADRON',
                            ruleCode: 'ENAMI_THIRD_PARTY_DURATION_UNDER_1Y',
                            severity: 'CRITICAL',
                            blocking: false,
                            remediationTab: 'ENAMI',
                            title: msg,
                            summary: msg,
                            dueDate: endIso,
                            daysRemaining: daysRem,
                            status: 'OPEN',
                            sourceRef,
                            sourceEntityId: tenure.id,
                            metadata: { blocksEnamiDispatch: true },
                        });
                    }
                }
            }
        }

        if (titleType !== 'OWNED' && contractEndMs !== null) {
            const contractEndIso = formatDateIso(contractEndMs);
            if (!earliestContractEndIso || contractEndIso < earliestContractEndIso) {
                earliestContractEndIso = contractEndIso;
            }
            const daysRemaining = Math.floor((contractEndMs - todayUtcMs) / DAY_MS);

            if (daysRemaining <= 0) {
                const msg = `Título habilitante de tercero vencido (${contractEndIso}) — operación bloqueada.`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_third_party_title_expired`,
                    tenantId,
                    projectId,
                    category: 'THIRD_PARTY_CONTRACT',
                    ruleCode: 'THIRD_PARTY_TITLE_EXPIRED',
                    severity: 'CRITICAL',
                    blocking: true,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: contractEndIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            } else if (daysRemaining <= 30) {
                const msg = `Título habilitante de tercero vence en ${daysRemaining} días (${contractEndIso}).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_third_party_title_30d`,
                    tenantId,
                    projectId,
                    category: 'THIRD_PARTY_CONTRACT',
                    ruleCode: 'THIRD_PARTY_TITLE_30D',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: contractEndIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            } else if (daysRemaining <= 90) {
                const msg = `Título habilitante de tercero vence en ${daysRemaining} días (${contractEndIso}).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_third_party_title_90d`,
                    tenantId,
                    projectId,
                    category: 'THIRD_PARTY_CONTRACT',
                    ruleCode: 'THIRD_PARTY_TITLE_90D',
                    severity: 'ATTENTION',
                    blocking: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: contractEndIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            }

            // 6. Vigencia efectiva truncada (título vence antes que vida útil PEC/DM — Art. 596 DS 132)
            if (instrumentExpiryMs !== null && contractEndMs < instrumentExpiryMs) {
                const msg = `Vigencia efectiva truncada: título tercero (${contractEndIso}) vence antes que ${instrumentLabel} (${formatDateIso(instrumentExpiryMs)}).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_effective_validity_truncated`,
                    tenantId,
                    projectId,
                    category: 'EFFECTIVE_VALIDITY',
                    ruleCode: 'EFFECTIVE_VALIDITY_TRUNCATED',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: contractEndIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            }
        }

        // 6b. Cero Manzanas a un Platanar: cruce CDV vs Patente TGR (concesión / comuna)
        const cdvConcessionName = String(t.concessionName || '').trim();
        const tgrConcessionName = String(t.tgrPatentConcessionName || '').trim();
        const cdvCommuneNorm = normalizeCommuneName(t.commune);
        const tgrCommuneNorm = normalizeCommuneName(t.tgrPatentCommune);
        const nameMismatch =
            Boolean(cdvConcessionName && tgrConcessionName) &&
            !concessionNamesShareRoot(cdvConcessionName, tgrConcessionName);
        const communeMismatch =
            Boolean(cdvCommuneNorm && tgrCommuneNorm) && cdvCommuneNorm !== tgrCommuneNorm;

        if (nameMismatch || communeMismatch) {
            const msg = communeMismatch && !nameMismatch
                ? `Comuna de Patente TGR (${t.tgrPatentCommune}) difiere de la comuna declarada en CDV (${t.commune}).`
                : `Concesión de Patente TGR (${tgrConcessionName}) no coincide con concesión del CDV (${cdvConcessionName}).`;
            pushAlert({
                alertId: `${pidKey}_${tidKey}_tgr_cdv_concession_mismatch`,
                tenantId,
                projectId,
                category: 'TGR_PATENT',
                ruleCode: 'TGR_CDV_CONCESSION_MISMATCH',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        // 6c. Cruce forense de 4 llaves registrales: CDV vs Certificado TGR (fojas, número, año, conservador)
        const cdvFojasNorm = normalizeRegistryNumber(t.fojas);
        const tgrFojasNorm = normalizeRegistryNumber(t.tgrFojas);
        const cdvNumeroNorm = normalizeRegistryNumber(t.numero);
        const tgrNumeroNorm = normalizeRegistryNumber(t.tgrNumero);
        const cdvAnioNum = Number(t.anio || 0);
        const tgrAnioNum = Number(t.tgrAnio || 0);
        const cdvConservadorNorm = normalizeConservadorName(t.conservadorMinas);
        const tgrConservadorNorm = normalizeConservadorName(t.tgrConservadorComuna);

        const inscriptionMismatches: string[] = [];
        if (cdvFojasNorm && tgrFojasNorm && cdvFojasNorm !== tgrFojasNorm) {
            inscriptionMismatches.push(`Fojas CDV (${t.fojas}) ≠ TGR (${t.tgrFojas})`);
        }
        if (cdvNumeroNorm && tgrNumeroNorm && cdvNumeroNorm !== tgrNumeroNorm) {
            inscriptionMismatches.push(`N° CDV (${t.numero}) ≠ TGR (${t.tgrNumero})`);
        }
        if (
            Number.isInteger(cdvAnioNum) &&
            cdvAnioNum > 0 &&
            Number.isInteger(tgrAnioNum) &&
            tgrAnioNum > 0 &&
            cdvAnioNum !== tgrAnioNum
        ) {
            inscriptionMismatches.push(`Año CDV (${cdvAnioNum}) ≠ TGR (${tgrAnioNum})`);
        }
        if (cdvConservadorNorm && tgrConservadorNorm && cdvConservadorNorm !== tgrConservadorNorm) {
            inscriptionMismatches.push(
                `Conservador CDV (${t.conservadorMinas}) ≠ TGR (${t.tgrConservadorComuna})`
            );
        }

        if (inscriptionMismatches.length > 0) {
            const msg = `Discrepancia registral CDV vs Certificado TGR: ${inscriptionMismatches.join(', ')}.`.slice(
                0,
                220
            );
            pushAlert({
                alertId: `${pidKey}_${tidKey}_tgr_cdv_inscription_mismatch`,
                tenantId,
                projectId,
                category: 'TGR_PATENT',
                ruleCode: 'TGR_CDV_INSCRIPTION_MISMATCH',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }
    }

    if (
        tenures.length === 0 &&
        String(data.declaredOwnershipMode || '').trim().toUpperCase() === 'THIRD_PARTY' &&
        !legalDocuments.some((d) => d.data?.documentCategory === 'CONTRATO_TERCERO')
    ) {
        const msg =
            'Uso por tercero declarado sin contrato notariado habilitante cargado.';
        pushAlert({
            alertId: `${pidKey}_third_party_title_missing`,
            tenantId,
            projectId,
            category: 'THIRD_PARTY_CONTRACT',
            ruleCode: 'THIRD_PARTY_TITLE_MISSING',
            severity: 'CRITICAL',
            blocking: true,
            remediationTab: 'TIPO_USO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    }

    // 7. Patente Minera TGR cuando no hay pertenencias registradas (faena activa sin `tenures[]`)
    if (tenures.length === 0 && regulatoryStage !== 'DESIGN_NO_EXPLOITATION') {
        const projectTgrPaidYear = Number(data.patenteTgrPaidYear || 0);
        const projectRebajadaYear = Number(data.patenteTgrRebajadaRequestedYear || 0);
        const projectSurfaceHa = Number(data.totalSurfaceHa || data.surfaceHa || 0);
        evaluateTgrScopeAlerts({
            pushAlert,
            pidKey,
            scopeKey: null,
            scopeLabel: '',
            tenantId,
            projectId,
            sourceRef: `project_profiles/${projectId}`,
            nowMs,
            todayUtcMs,
            currentYear,
            currentMonth,
            currentDay,
            hasTgrDoc: hasGlobalTgrDoc,
            paidYear: projectTgrPaidYear,
            explicitOverdue: false,
            rebajadaRequestedYear: projectRebajadaYear,
            surfaceHa: projectSurfaceHa,
            hasRol: hasRolInProjectOrDocs,
            skipRolMissing: false,
        });
    }

    // 7b. Pilar Opcional ENAMI (`P6`): Padrón, Cupo vs TPM SERNAGEOMIN, Vigencia Sociedad / Poderes 90d
    const enamiMonthlyTms = hasEnamiPillarActive
        ? parseChileanDecimalNumber(enamiPadron.authorizedMonthlyTms) ?? 0
        : 0;
    if (hasEnamiPillarActive) {
        const padronExpMs = parseStrictIsoDateUtcMs(enamiPadron.expiryDate);
        if (padronExpMs !== null) {
            const daysRemaining = Math.floor((padronExpMs - todayUtcMs) / DAY_MS);
            const dueIso = formatDateIso(padronExpMs);
            if (daysRemaining <= 0) {
                const msg = `Padrón Minero ENAMI vencido (${dueIso}): despacho a plantas ENAMI bloqueado.`;
                pushAlert({
                    alertId: `${pidKey}_enami_padron_expired`,
                    tenantId,
                    projectId,
                    category: 'ENAMI_PADRON',
                    ruleCode: 'ENAMI_PADRON_EXPIRED',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'ENAMI',
                    title: msg,
                    summary: msg,
                    dueDate: dueIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef: `project_profiles/${projectId}`,
                    metadata: { blocksEnamiDispatch: true },
                });
            } else if (daysRemaining <= 30) {
                const msg = `Padrón Minero ENAMI vence en ${daysRemaining} días (${dueIso}).`;
                pushAlert({
                    alertId: `${pidKey}_enami_padron_expiring_30d`,
                    tenantId,
                    projectId,
                    category: 'ENAMI_PADRON',
                    ruleCode: 'ENAMI_PADRON_EXPIRING_30D',
                    severity: 'ATTENTION',
                    blocking: false,
                    remediationTab: 'ENAMI',
                    title: msg,
                    summary: msg,
                    dueDate: dueIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef: `project_profiles/${projectId}`,
                });
            }
        }

        if (sernMonthlyTpm > 0 && enamiMonthlyTms > sernMonthlyTpm) {
            const msg = `Cupo mensual ENAMI (${enamiMonthlyTms} TMS/mes) excede capacidad autorizada SERNAGEOMIN (${sernMonthlyTpm} tpm).`;
            pushAlert({
                alertId: `${pidKey}_enami_quota_exceeds_sernageomin`,
                tenantId,
                projectId,
                category: 'ENAMI_PADRON',
                ruleCode: 'ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'ENAMI',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: {
                    blocksEnamiDispatch: true,
                    authorizedMonthlyTms: enamiMonthlyTms,
                    authorizedMonthlyTpm: sernMonthlyTpm,
                },
            });
        }

        const corpDateMs = parseStrictIsoDateUtcMs(enamiPadron.corporateGoodStandingDate);
        const corpAgeDays =
            corpDateMs !== null ? Math.floor((todayUtcMs - corpDateMs) / DAY_MS) : null;
        const corpExpired = corpAgeDays !== null && corpAgeDays > 90;

        const powersExpMs = parseStrictIsoDateUtcMs(enamiPadron.legalRepPowersExpiryDate);
        const powersDaysRemaining =
            powersExpMs !== null ? Math.floor((powersExpMs - todayUtcMs) / DAY_MS) : null;
        const powersExpired = powersDaysRemaining !== null && powersDaysRemaining <= 0;

        if (corpExpired || powersExpired) {
            const reasons: string[] = [];
            if (corpExpired && corpAgeDays !== null) {
                reasons.push(`Vigencia sociedad (${corpAgeDays} días > 90 días)`);
            }
            if (powersExpired && powersExpMs !== null) {
                reasons.push(`Poderes representante vencidos (${formatDateIso(powersExpMs)})`);
            }
            const dueIso =
                powersExpired && powersExpMs !== null
                    ? formatDateIso(powersExpMs)
                    : corpDateMs !== null
                    ? formatDateIso(corpDateMs + 90 * DAY_MS)
                    : null;
            const daysRem =
                powersExpired && powersDaysRemaining !== null
                    ? powersDaysRemaining
                    : corpAgeDays !== null
                    ? 90 - corpAgeDays
                    : null;
            const msg = `Certificado de Vigencia de Sociedad / Poderes ENAMI caducado: ${reasons.join(' y ')}.`;
            pushAlert({
                alertId: `${pidKey}_enami_corp_cert_expired_90d`,
                tenantId,
                projectId,
                category: 'ENAMI_PADRON',
                ruleCode: 'ENAMI_CORP_CERT_EXPIRED_90D',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'ENAMI',
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining: daysRem,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { blocksEnamiDispatch: true },
            });
        }
    }

    // 8. Hitos temporales `extractedDeadlines[]` en `legal_documents`, `instrumentDigest` y `commercial_offtake_digests`
    const resolveDocRemediationTab = (
        sourceKind: 'legal_documents' | 'instrument_digest' | 'commercial_offtake_digests',
        docCategory?: unknown
    ): RemediationTab => {
        if (sourceKind === 'instrument_digest') return 'INSTRUMENTO';
        const cat = String(docCategory || '').trim().toUpperCase();
        if (sourceKind === 'commercial_offtake_digests') {
            if (cat.startsWith('ENAMI_')) return 'ENAMI';
            return 'PODERES_COMPRA';
        }
        if (cat === 'CDV') return 'DOMINIO';
        if (cat === 'PATENTE_TGR') return 'PATENTE';
        if (cat === 'CONTRATO_TERCERO') return 'TIPO_USO';
        if (cat === 'RES_SERNAGEOMIN_DM' || cat === 'RES_SERNAGEOMIN_PM') return 'INSTRUMENTO';
        if (
            cat === 'ENAMI_PADRON' ||
            cat === 'ENAMI_CONTRACT' ||
            cat === 'ENAMI_CERTIFICATE' ||
            cat === 'ENAMI_ANEXO'
        ) {
            return 'ENAMI';
        }
        if (cat === 'PRIVATE_BUYER_CONTRACT' || cat === 'MAQUILA_AGREEMENT') {
            return 'PODERES_COMPRA';
        }
        return 'OVERVIEW';
    };

    const evaluateDeadlineList = (
        deadlines: unknown[],
        sourceKind: 'legal_documents' | 'instrument_digest' | 'commercial_offtake_digests',
        sourceEntityId: string,
        docCategory?: unknown
    ) => {
        const remediationTab = resolveDocRemediationTab(sourceKind, docCategory);
        for (let idx = 0; idx < deadlines.length; idx++) {
            const dl = deadlines[idx] as Record<string, any> | undefined;
            if (!dl || typeof dl !== 'object') continue;
            const dueMs = parseDateUtcMs(dl.dueDate);
            if (dueMs === null) continue;
            const leadDays =
                typeof dl.leadAlertDays === 'number' && Number.isFinite(dl.leadAlertDays) && dl.leadAlertDays > 0
                    ? Math.floor(dl.leadAlertDays)
                    : 30;
            const daysRemaining = Math.floor((dueMs - todayUtcMs) / DAY_MS);
            if (daysRemaining > leadDays) continue;

            const dueIso = formatDateIso(dueMs);
            const label = String(dl.label || 'Hito regulatorio / contractual').trim();
            const isOfftake = sourceKind === 'commercial_offtake_digests';
            const category: ComplianceAlertCategory = isOfftake
                ? 'BUYER_CONTRACT_DEADLINE'
                : 'LEGAL_DOCUMENT_DEADLINE';
            const ruleCode =
                daysRemaining <= 0
                    ? isOfftake
                        ? 'OFFTAKE_DEADLINE_EXPIRED'
                        : 'LEGAL_DEADLINE_EXPIRED'
                    : daysRemaining <= 15
                    ? isOfftake
                        ? 'OFFTAKE_DEADLINE_CRITICAL'
                        : 'LEGAL_DEADLINE_CRITICAL'
                    : isOfftake
                    ? 'OFFTAKE_DEADLINE_UPCOMING'
                    : 'LEGAL_DEADLINE_UPCOMING';
            const severity: DynamicFactSeverity = daysRemaining <= 15 ? 'CRITICAL' : 'ATTENTION';
            const msg =
                daysRemaining <= 0
                    ? `${label} vencido (${dueIso}).`
                    : `${label} vence en ${daysRemaining} días (${dueIso}).`;

            pushAlert({
                alertId: `${pidKey}_${sanitizeIdPart(sourceEntityId)}_dl_${idx}`,
                tenantId,
                projectId,
                category,
                ruleCode,
                severity,
                blocking: daysRemaining <= 0,
                remediationTab,
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining,
                status: 'OPEN',
                sourceRef: `${sourceKind}/${sourceEntityId}`,
                sourceEntityId,
            });
        }
    };

    if (Array.isArray(instrumentDigest.extractedDeadlines)) {
        evaluateDeadlineList(instrumentDigest.extractedDeadlines, 'instrument_digest', 'instrument');
    }
    for (const docItem of legalDocuments) {
        if (Array.isArray(docItem.data?.extractedDeadlines)) {
            evaluateDeadlineList(
                docItem.data.extractedDeadlines,
                'legal_documents',
                docItem.id,
                docItem.data?.documentCategory
            );
        }
    }
    const offtakeDigests = Array.isArray(input.offtakeDigests) ? input.offtakeDigests : [];
    for (const digest of offtakeDigests) {
        if (Array.isArray(digest.data?.extractedDeadlines)) {
            evaluateDeadlineList(
                digest.data.extractedDeadlines,
                'commercial_offtake_digests',
                digest.id,
                digest.data?.documentCategory
            );
        }
    }

    const { offtakeSummary, enamiSummary, buyersSummary, p6DigestTms, p7DigestTms } =
        computeOfftakeSummaryAndTms(offtakeDigests, todayUtcMs);
    const p6CommittedTms = Math.max(enamiMonthlyTms, p6DigestTms);
    const totalCommittedCommercialTms = Number((p6CommittedTms + p7DigestTms).toFixed(3));
    if (
        sernMonthlyTpm > 0 &&
        totalCommittedCommercialTms > sernMonthlyTpm &&
        (p6CommittedTms > 0 || p7DigestTms > 0)
    ) {
        const msg = `Cupo comercial sumado P6+P7 (${totalCommittedCommercialTms} TMS/mes: ENAMI ${p6CommittedTms} + Compradores ${p7DigestTms}) supera capacidad autorizada SERNAGEOMIN (${sernMonthlyTpm} tpm).`;
        pushAlert({
            alertId: `${pidKey}_comercial_quota_exceeds_tpm`,
            tenantId,
            projectId,
            category: 'BUYER_CONTRACT_DEADLINE',
            kind: 'REGULATORY_LIMIT',
            ruleCode: 'COMERCIAL_QUOTA_EXCEEDS_TPM',
            pillarId: p7DigestTms > 0 ? 'P7_COMPRADORES' : 'P6_ENAMI',
            field: 'monthlyVolumeLimitTms',
            severity: 'ATTENTION',
            blocking: false,
            blockingOperation: false,
            remediationTab: p7DigestTms > 0 ? 'PODERES_COMPRA' : 'ENAMI',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: {
                p6CommittedTms,
                p7CommittedTms: p7DigestTms,
                committedMonthlyTms: totalCommittedCommercialTms,
                authorizedMonthlyTpm: sernMonthlyTpm,
            },
        });
    }

    // 8b. Persistir `offtakeCrossCheckFlags` calculados por P8 (antes efímeros)
    const persistedOfftakeFlags: DynamicCrossCheckFlag[] = [
        ...(Array.isArray(input.offtakeCrossCheckFlags) ? input.offtakeCrossCheckFlags : []),
        ...(Array.isArray(data.offtakeCrossCheckFlags) ? data.offtakeCrossCheckFlags : []),
    ];
    for (const fl of persistedOfftakeFlags) {
        if (!fl || typeof fl !== 'object' || !fl.flagCode) continue;
        const codeUpper = String(fl.flagCode).trim().toUpperCase();
        const isBlockingFlag =
            codeUpper === 'PROJECT_IN_DESIGN_NO_EXPLOITATION' ||
            codeUpper === 'PROJECT_TITLE_EXPIRED' ||
            codeUpper === 'EXPLORATION_CONCESSION_NO_EXPLOITATION';
        const targetTab: RemediationTab =
            codeUpper === 'PROJECT_IN_DESIGN_NO_EXPLOITATION'
                ? 'INSTRUMENTO'
                : codeUpper === 'PROJECT_TITLE_EXPIRED' ||
                  codeUpper === 'EXPLORATION_CONCESSION_NO_EXPLOITATION'
                ? 'DOMINIO'
                : buyersSummary.activeContractCount > 0
                ? 'PODERES_COMPRA'
                : 'ENAMI';
        pushAlert({
            alertId: `${pidKey}_offtake_${sanitizeIdPart(codeUpper)}`,
            tenantId,
            projectId,
            category: isBlockingFlag ? 'CONCESSION_STATUS' : 'BUYER_CONTRACT_DEADLINE',
            kind: inferAlertKindFromRuleCode(codeUpper),
            ruleCode: codeUpper,
            pillarId: 'P8_GLOBAL',
            field: 'offtakeCrossCheckFlags',
            severity: fl.severity || 'CRITICAL',
            blocking: isBlockingFlag,
            blockingOperation: isBlockingFlag,
            remediationTab: targetTab,
            title: String(fl.message || codeUpper).slice(0, 220),
            summary: String(fl.message || codeUpper).slice(0, 400),
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    }

    // 8c. Propagar taxIdChecks inválidos desde `pillarExtractions`
    for (const pe of pillarExtractions) {
        const checks = pe.data?.deterministicValidations?.taxIdChecks;
        if (!Array.isArray(checks)) continue;
        for (const chk of checks) {
            if (!chk || chk.valid !== false || !chk.value) continue;
            const field = String(chk.field || 'taxId');
            const msg = `RUT inválido según Módulo-11 en ${field} (${chk.value}).`;
            pushAlert({
                alertId: `${pidKey}_pe_invalid_rut_${sanitizeIdPart(field)}`,
                tenantId,
                projectId,
                category: 'CROSS_PILLAR_CONFLICT',
                kind: 'INVALID_FORMAT',
                ruleCode: 'INVALID_CHILEAN_RUT_MOD11',
                pillarId: 'P5_KYC',
                field,
                severity: 'ATTENTION',
                blocking: false,
                blockingOperation: false,
                remediationTab: 'OVERVIEW',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef: `pillar_extractions/${pe.id}`,
                sourceEntityId: pe.id,
            });
        }
    }

    // 9. Hipobaria Intermitente Crónica DS 594 (`>= 3.000 m.s.n.m.`, ATTENTION)
    const elevationRaw =
        typeof data.elevationM === 'number' && Number.isFinite(data.elevationM)
            ? data.elevationM
            : typeof data.geoFix?.altitudeM === 'number' && Number.isFinite(data.geoFix.altitudeM)
            ? data.geoFix.altitudeM
            : null;
    const isHipobariaActive =
        data.hipobariaDs594Active === true || (elevationRaw !== null && elevationRaw >= 3000);
    if (isHipobariaActive) {
        const elevText =
            elevationRaw !== null ? `${Math.round(elevationRaw)} m.s.n.m.` : '≥ 3.000 m.s.n.m.';
        const msg = `Faena en Gran Altitud (${elevText}): aplica vigilancia DS 594 Hipobaria Intermitente Crónica.`;
        pushAlert({
            alertId: `${pidKey}_ds594_hipobaria_3000m`,
            tenantId,
            projectId,
            category: 'DS594_HYPOBARIA',
            ruleCode: 'DS594_HYPOBARIA_3000M',
            severity: 'ATTENTION',
            blocking: false,
            remediationTab: 'UBICACION',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    }

    // 9b. Conflicto comunal cruzado entre pilares (`CROSS_PILLAR_COMMUNE_CONFLICT`, ATTENTION)
    const primaryTenureCommune = String(
        tenures[0]?.data?.commune ||
            data.crossPillarEvidence?.communeByPillar?.P1_CDV ||
            data.commune ||
            ''
    ).trim();
    const pecDeclaredCommune = String(
        sernageomin.siteCommuneDeclared ||
            instrumentDigest.siteCommuneDeclared ||
            data.siteCommuneDeclared ||
            data.crossPillarEvidence?.communeByPillar?.P4_INSTRUMENT ||
            ''
    ).trim();
    const normPrimaryCommune = normalizeCommuneName(primaryTenureCommune);
    const normPecCommune = normalizeCommuneName(pecDeclaredCommune);
    if (normPrimaryCommune && normPecCommune && normPrimaryCommune !== normPecCommune) {
        const msg = `Conflicto comunal entre pilares: instrumento SERNAGEOMIN declara ${pecDeclaredCommune} y CDV/faena declara ${primaryTenureCommune}.`.slice(
            0,
            220
        );
        pushAlert({
            alertId: `${pidKey}_cross_pillar_commune_conflict`,
            tenantId,
            projectId,
            category: 'CONCESSION_STATUS',
            ruleCode: 'CROSS_PILLAR_COMMUNE_CONFLICT',
            severity: 'ATTENTION',
            blocking: false,
            remediationTab: 'UBICACION',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: {
                cdvCommune: primaryTenureCommune,
                instrumentCommune: pecDeclaredCommune,
            },
        });
    }

    // 9c. Conflicto de ROL Nacional Minero entre pilares (`CROSS_PILLAR_ROL_CONFLICT`, CRITICAL no bloqueante)
    const normalizeRolComparable = (raw?: unknown): string =>
        String(raw || '')
            .replace(/[\s.-]/g, '')
            .trim()
            .toUpperCase();
    const rolDeclarations = new Map<string, { pillar: string; raw: string }>();
    const addRolDeclaration = (pillar: string, raw?: unknown) => {
        const s = String(raw || '').trim();
        const norm = normalizeRolComparable(s);
        if (!norm || norm.length < 4) return;
        if (!rolDeclarations.has(norm)) {
            rolDeclarations.set(norm, { pillar, raw: s });
        }
    };
    if (
        data.crossPillarEvidence?.rolByPillar &&
        typeof data.crossPillarEvidence.rolByPillar === 'object'
    ) {
        for (const [pKey, rVal] of Object.entries(data.crossPillarEvidence.rolByPillar)) {
            addRolDeclaration(pKey, rVal);
        }
    }
    for (const tenure of tenures) {
        addRolDeclaration('TENURE', tenure.data?.rolNacionalMinero);
        addRolDeclaration('P3_THIRD_PARTY', tenure.data?.thirdPartyContract?.rolNacionalMinero);
    }
    addRolDeclaration('P4_INSTRUMENT', instrumentDigest.rolNacionalMinero);
    if (Array.isArray(instrumentDigest.concessionsCovered)) {
        for (const cov of instrumentDigest.concessionsCovered) {
            addRolDeclaration('P4_INSTRUMENT', cov?.rolNacionalMinero);
        }
    }
    for (const docItem of legalDocuments) {
        const d = docItem.data || {};
        const cat = String(d.documentCategory || '').trim().toUpperCase();
        const sub = String(
            d.documentSubtype || d.structuredProposal?.tgrPatent?.documentSubtype || ''
        )
            .trim()
            .toUpperCase();
        if (cat === 'PATENTE_TGR' && sub === 'COMPROBANTE_TRANSACCION') continue;
        addRolDeclaration(
            cat || 'LEGAL_DOC',
            d.rolNacionalMinero ||
                d.structuredProposal?.tgrPatent?.rolNacionalMinero ||
                d.structuredProposal?.tenure?.rolNacionalMinero
        );
    }
    if (rolDeclarations.size >= 2) {
        const entries = Array.from(rolDeclarations.values());
        const detailStr = entries.map((e) => `${e.pillar}: ${e.raw}`).join(' vs ');
        const msg = `Conflicto de ROL Nacional Minero entre pilares (${detailStr}).`.slice(0, 220);
        pushAlert({
            alertId: `${pidKey}_cross_pillar_rol_conflict`,
            tenantId,
            projectId,
            category: 'TGR_PATENT',
            ruleCode: 'CROSS_PILLAR_ROL_CONFLICT',
            severity: 'CRITICAL',
            blocking: false,
            remediationTab: 'PATENTE',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: {
                rolDeclarations: entries,
            },
        });
    }

    // 9d. Coordenadas exactas de faena faltantes (`SITE_EXACT_COORDS_MISSING`, ATTENTION no bloqueante)
    const hasLocationFieldsDeclared =
        'geoFix' in data ||
        'hasExactLocation' in data ||
        'hasLocation' in data ||
        'locationPrecision' in data ||
        Boolean(String(data.commune || '').trim());
    const locationPrecisionUpper = String(data.locationPrecision || '').trim().toUpperCase();
    const hasValidGeoFixCoords = Boolean(
        data.geoFix &&
            typeof data.geoFix === 'object' &&
            typeof data.geoFix.lat === 'number' &&
            Number.isFinite(data.geoFix.lat) &&
            typeof data.geoFix.lng === 'number' &&
            Number.isFinite(data.geoFix.lng)
    );
    const hasExactLocationResolved =
        data.hasExactLocation === true ||
        (hasValidGeoFixCoords &&
            locationPrecisionUpper !== 'COMMUNE_CENTROID' &&
            locationPrecisionUpper !== 'NONE');

    if (hasLocationFieldsDeclared && !hasExactLocationResolved) {
        const msg =
            'Coordenadas exactas de la faena (UTM / GPS / KMZ) pendientes de acreditación: inteligencia geoespacial y emergencias en espera.';
        pushAlert({
            alertId: `${pidKey}_site_exact_coords_missing`,
            tenantId,
            projectId,
            category: 'CONCESSION_STATUS',
            ruleCode: 'SITE_EXACT_COORDS_MISSING',
            severity: 'ATTENTION',
            blocking: false,
            remediationTab: 'UBICACION',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: {
                locationPrecision: locationPrecisionUpper || 'NONE',
            },
        });
    }

    // 9e. Conflicto de superficie (`surfaceHa`) entre P1 / P2 / P4 (`CROSS_PILLAR_SURFACE_CONFLICT`)
    const surfaceByPillar: Record<string, number> = {};
    if (
        data.crossPillarEvidence?.surfaceByPillar &&
        typeof data.crossPillarEvidence.surfaceByPillar === 'object'
    ) {
        for (const [k, v] of Object.entries(data.crossPillarEvidence.surfaceByPillar)) {
            const n = Number(v);
            if (Number.isFinite(n) && n > 0) surfaceByPillar[k] = n;
        }
    }
    if (!surfaceByPillar.P1_CDV && tenures[0]?.data?.surfaceHa) {
        const n = Number(tenures[0].data.surfaceHa);
        if (Number.isFinite(n) && n > 0) surfaceByPillar.P1_CDV = n;
    }
    if (!surfaceByPillar.P4_INSTRUMENT && instrumentDigest.surfaceHa) {
        const n = Number(instrumentDigest.surfaceHa);
        if (Number.isFinite(n) && n > 0) surfaceByPillar.P4_INSTRUMENT = n;
    }
    for (const pe of pillarExtractions) {
        const d = pe.data || {};
        const p = String(d.pillar || '').toUpperCase();
        const surfCand = Number(
            d.structuredProposal?.tgrPatent?.surfaceHa ??
                d.structuredProposal?.tenure?.surfaceHa ??
                d.structuredProposal?.cdv?.concessions?.[0]?.surfaceHa ??
                d.instrumentDigest?.surfaceHa
        );
        if (Number.isFinite(surfCand) && surfCand > 0) {
            if (p.includes('TGR')) surfaceByPillar.P2_TGR_CERT = surfCand;
            else if (p.includes('CDV')) surfaceByPillar.P1_CDV = surfCand;
            else if (p.includes('SERN') || p.includes('INSTR')) surfaceByPillar.P4_INSTRUMENT = surfCand;
        }
    }
    const surfaceEntries = Object.entries(surfaceByPillar);
    if (surfaceEntries.length >= 2) {
        const vals = surfaceEntries.map(([, v]) => v);
        const minS = Math.min(...vals);
        const maxS = Math.max(...vals);
        const tol = Math.max(0.5, maxS * 0.01);
        if (maxS - minS > tol) {
            const detail = surfaceEntries.map(([p, v]) => `${p}: ${v} ha`).join(' vs ');
            const msg = `Conflicto de superficie entre pilares (${detail}).`.slice(0, 220);
            pushAlert({
                alertId: `${pidKey}_cross_pillar_surface_conflict`,
                tenantId,
                projectId,
                category: 'CROSS_PILLAR_CONFLICT',
                kind: 'CONFLICT_CROSS_PILLAR',
                ruleCode: 'CROSS_PILLAR_SURFACE_CONFLICT',
                pillarId: 'P8_GLOBAL',
                field: 'surfaceHa',
                severity: 'CRITICAL',
                blocking: false,
                blockingOperation: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { surfaceByPillar },
            });
        }
    }

    // 9f. Conflicto de cantidad de pertenencias entre P1 / P2 / P4 (`CROSS_PILLAR_PERTENENCIAS_CONFLICT`)
    const pertByPillar: Record<string, number> = {};
    if (
        data.crossPillarEvidence?.pertenenciasByPillar &&
        typeof data.crossPillarEvidence.pertenenciasByPillar === 'object'
    ) {
        for (const [k, v] of Object.entries(data.crossPillarEvidence.pertenenciasByPillar)) {
            const n = Math.round(Number(v));
            if (Number.isFinite(n) && n > 0) pertByPillar[k] = n;
        }
    }
    if (!pertByPillar.P1_CDV && tenures[0]?.data?.cantidadPertenencias) {
        const n = Math.round(Number(tenures[0].data.cantidadPertenencias));
        if (Number.isFinite(n) && n > 0) pertByPillar.P1_CDV = n;
    }
    if (!pertByPillar.P2_TGR_CERT && tenures[0]?.data?.tgrCantidadPertenencias) {
        const n = Math.round(Number(tenures[0].data.tgrCantidadPertenencias));
        if (Number.isFinite(n) && n > 0) pertByPillar.P2_TGR_CERT = n;
    }
    const pertEntries = Object.entries(pertByPillar);
    if (pertEntries.length >= 2) {
        const uniquePerts = new Set(pertEntries.map(([, v]) => v));
        if (uniquePerts.size >= 2) {
            const detail = pertEntries.map(([p, v]) => `${p}: ${v}`).join(' vs ');
            const msg = `Conflicto de cantidad de pertenencias entre pilares (${detail}).`.slice(0, 220);
            pushAlert({
                alertId: `${pidKey}_cross_pillar_pertenencias_conflict`,
                tenantId,
                projectId,
                category: 'CROSS_PILLAR_CONFLICT',
                kind: 'CONFLICT_CROSS_PILLAR',
                ruleCode: 'CROSS_PILLAR_PERTENENCIAS_CONFLICT',
                pillarId: 'P8_GLOBAL',
                field: 'cantidadPertenencias',
                severity: 'ATTENTION',
                blocking: false,
                blockingOperation: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { pertenenciasByPillar: pertByPillar },
            });
        }
    }

    // 9g. Conflicto de titular cruzado (CDV vs P4/P5/P2 cuando está explícito en `crossPillarEvidence.ownerByPillar`)
    const ownerByPillar: Record<string, string> = {};
    if (
        data.crossPillarEvidence?.ownerByPillar &&
        typeof data.crossPillarEvidence.ownerByPillar === 'object'
    ) {
        for (const [k, v] of Object.entries(data.crossPillarEvidence.ownerByPillar)) {
            const s = String(v || '').trim();
            if (s) ownerByPillar[k] = s;
        }
    }
    const cdvOwner = ownerByPillar.P1_CDV || String(tenures[0]?.data?.registeredOwnerName || '').trim();
    if (cdvOwner) {
        const discordantOwners: string[] = [];
        for (const [pKey, pOwner] of Object.entries(ownerByPillar)) {
            if (pKey === 'P1_CDV') continue;
            if (!entityNamesMatchSignificantTokens(cdvOwner, pOwner)) {
                discordantOwners.push(`${pKey}: ${pOwner}`);
            }
        }
        if (discordantOwners.length > 0) {
            const msg = `Conflicto de titularidad cruzada: P1_CDV (${cdvOwner}) vs ${discordantOwners.join(' | ')}.`.slice(
                0,
                220
            );
            pushAlert({
                alertId: `${pidKey}_cross_pillar_owner_conflict`,
                tenantId,
                projectId,
                category: 'CROSS_PILLAR_CONFLICT',
                kind: 'CONFLICT_CROSS_PILLAR',
                ruleCode: 'CROSS_PILLAR_OWNER_CONFLICT',
                pillarId: 'P8_GLOBAL',
                field: 'registeredOwnerName',
                severity: 'CRITICAL',
                blocking: false,
                blockingOperation: false,
                remediationTab: 'DOMINIO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { cdvOwner, ownerByPillar },
            });
        }
    }

    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
        computeEffectiveLegalExpiryDate(
            instrumentExpiryMs !== null ? formatDateIso(instrumentExpiryMs) : null,
            closurePlanExpiryMs !== null ? formatDateIso(closurePlanExpiryMs) : null
        ),
        earliestContractEndIso
    );

    const { activeAlerts, resolvedAlertIds, resolvedByDocAlertIds, resolvedByDocMap } =
        applyClarificationResolutions(alerts, clarificationDocs, todayUtcMs);

    const sortedActiveAlerts = sortAlertsForSummary(activeAlerts);
    const { findingsSummary, realEligibility } = buildFindingsSummaryAndRealEligibility({
        projectData: data,
        tenures,
        legalDocuments,
        offtakeDigests,
        alerts: sortedActiveAlerts,
        evaluatedAtMs: nowMs,
        regulatoryStage,
        accountTaxId: input.accountTaxId,
    });

    const alertsSummary = buildAlertsSummaryFromList(sortedActiveAlerts, nowMs, regulatoryStage, {
        findingsSummary,
        realEligibility,
    });

    return {
        alerts: sortedActiveAlerts,
        resolvedAlertIds,
        resolvedByDocAlertIds,
        resolvedByDocMap,
        alertsSummary,
        findingsSummary,
        realEligibility,
        effectiveLegalExpiryDate,
        offtakeSummary,
        enamiSummary,
        buyersSummary,
    };
}

/**
 * Reconciliación síncrona en Cloud Firestore:
 * - Lee `project_profiles/{projectId}`, `mining_tenures`, `legal_documents`, `commercial_offtake_digests` y `accounts/{tenantId}`.
 * - Persiste alertas activas en `project_profiles/{projectId}/compliance_alerts/{alertId}`.
 * - Auto-resuelve (`status: 'RESOLVED'`) alertas previas que dejaron de aplicar tras una renovación.
 * - Actualiza `alertsSummary` y `effectiveLegalExpiryDate` en `project_profiles/{projectId}`.
 */
export async function reconcileProjectAlerts(
    firestoreDb: FirebaseFirestore.Firestore | any,
    tenantId: string,
    projectId: string,
    nowMs: number = Date.now()
): Promise<ReconcileProjectAlertsResult> {
    const cleanTenantId = String(tenantId || '').trim();
    const cleanProjectId = String(projectId || '').trim();
    if (!cleanTenantId || !cleanProjectId) {
        throw new Error('reconcileProjectAlerts requiere tenantId y projectId.');
    }

    const nowIso = new Date(nowMs).toISOString();
    const projectRef = firestoreDb.collection('project_profiles').doc(cleanProjectId);
    const projectSnap = await projectRef.get();

    if (!projectSnap.exists) {
        const emptyFindings = buildFindingsSummaryAndRealEligibility({
            projectData: {},
            tenures: [],
            legalDocuments: [],
            offtakeDigests: [],
            alerts: [],
            evaluatedAtMs: nowMs,
        });
        return {
            projectId: cleanProjectId,
            tenantId: cleanTenantId,
            activeAlerts: [],
            resolvedAlertIds: [],
            resolvedByDocAlertIds: [],
            alertsSummary: buildAlertsSummaryFromList([], nowMs, undefined, emptyFindings),
            findingsSummary: emptyFindings.findingsSummary,
            realEligibility: emptyFindings.realEligibility,
            effectiveLegalExpiryDate: null,
            evaluatedAtMs: nowMs,
        };
    }

    const projectData = projectSnap.data() || {};
    const regulatoryStage = String(projectData.regulatoryStage || 'DESIGN_NO_EXPLOITATION')
        .trim()
        .toUpperCase();
    const docTenantId = String(projectData.tenantId || projectData.accountId || cleanTenantId).trim();
    if (docTenantId !== cleanTenantId) {
        throw new Error('TENANT_MISMATCH: El proyecto no pertenece al tenant especificado.');
    }

    const [tenuresSnap, legalDocsSnap, pillarExtractionsSnap, offtakeSnap, existingAlertsSnap, accountSnap] =
        await Promise.all([
            projectRef
                .collection('mining_tenures')
                .get()
                .catch(() => ({ docs: [] })),
            projectRef
                .collection('legal_documents')
                .get()
                .catch(() => ({ docs: [] })),
            projectRef
                .collection('pillar_extractions')
                .get()
                .catch(() => ({ docs: [] })),
            projectRef
                .collection('commercial_offtake_digests')
                .get()
                .catch(() => ({ docs: [] })),
            projectRef
                .collection('compliance_alerts')
                .get()
                .catch(() => ({ docs: [] })),
            firestoreDb
                .collection('accounts')
                .doc(cleanTenantId)
                .get()
                .catch(() => null),
        ]);

    const tenures = (tenuresSnap.docs || []).map((d: any) => ({
        id: d.id,
        data: d.data() || {},
    }));
    const legalDocuments = (legalDocsSnap.docs || []).map((d: any) => ({
        id: d.id,
        data: d.data() || {},
    }));
    const pillarExtractions = (pillarExtractionsSnap.docs || []).map((d: any) => ({
        id: d.id,
        data: d.data() || {},
    }));
    const offtakeDigests = (offtakeSnap.docs || []).map((d: any) => ({
        id: d.id,
        data: d.data() || {},
    }));
    const accountTaxId = accountSnap?.exists
        ? String(accountSnap.data()?.taxId || accountSnap.data()?.rut || '').trim() || null
        : null;

    const {
        alerts,
        resolvedAlertIds: clarificationResolvedIds,
        resolvedByDocAlertIds,
        resolvedByDocMap,
        alertsSummary,
        findingsSummary,
        realEligibility,
        effectiveLegalExpiryDate,
        offtakeSummary,
        enamiSummary,
        buyersSummary,
    } = evaluateProjectComplianceAlerts({
        projectId: cleanProjectId,
        tenantId: cleanTenantId,
        projectData,
        tenures,
        legalDocuments,
        pillarExtractions,
        offtakeDigests,
        offtakeCrossCheckFlags: Array.isArray(projectData.offtakeCrossCheckFlags)
            ? projectData.offtakeCrossCheckFlags
            : undefined,
        accountTaxId,
        nowMs,
    });

    const activeIdSet = new Set(alerts.map((a) => a.alertId));
    const alertsCol = projectRef.collection('compliance_alerts');

    // Persistir alertas activas (incl. `CLARIFIED_PENDING_REVIEW` con `clarificationDocId`)
    for (const alert of alerts) {
        const persistedStatus: ComplianceAlertStatus =
            alert.status === 'CLARIFIED_PENDING_REVIEW' ? 'CLARIFIED_PENDING_REVIEW' : 'OPEN';
        await alertsCol.doc(alert.alertId).set(
            {
                ...alert,
                status: persistedStatus,
                evaluatedAt: nowIso,
                updatedAt: nowIso,
                createdAt: nowIso,
            },
            { merge: true }
        );
    }

    // Marcar explícitamente alertas resueltas por `ACLARACION_DOCUMENTAL` (`RESOLVED_BY_DOC`)
    for (const docResolvedId of resolvedByDocAlertIds) {
        await alertsCol.doc(docResolvedId).set(
            {
                status: 'RESOLVED_BY_DOC',
                clarificationDocId: resolvedByDocMap[docResolvedId] || null,
                resolvedAt: nowIso,
                updatedAt: nowIso,
            },
            { merge: true }
        );
    }

    // Auto-resolver alertas previas cuya condición fue subsanada
    const resolvedAlertIds: string[] = [...clarificationResolvedIds];
    const seenResolved = new Set(resolvedAlertIds);
    for (const existingDoc of existingAlertsSnap.docs || []) {
        const existingData = existingDoc.data() || {};
        const prevStatus = String(existingData.status || 'OPEN').toUpperCase();
        if (
            (prevStatus === 'OPEN' ||
                prevStatus === 'ACKNOWLEDGED' ||
                prevStatus === 'CLARIFIED_PENDING_REVIEW') &&
            !activeIdSet.has(existingDoc.id) &&
            !seenResolved.has(existingDoc.id)
        ) {
            await alertsCol.doc(existingDoc.id).set(
                {
                    status: 'RESOLVED',
                    resolvedAt: nowIso,
                    updatedAt: nowIso,
                },
                { merge: true }
            );
            seenResolved.add(existingDoc.id);
            resolvedAlertIds.push(existingDoc.id);
        }
    }

    const resolvedEligibility: OperationalEligibility =
        alertsSummary.operationalEligibility ||
        (regulatoryStage === 'DESIGN_NO_EXPLOITATION'
            ? 'DESIGN_ONLY'
            : (alertsSummary.blockingCount ?? 0) > 0
            ? 'BLOCKED_LEGAL'
            : 'ELIGIBLE');

    const authorizedMonthlyTpmRaw =
        projectData.sernageomin?.authorizedMonthlyTpm ??
        projectData.instrumentDigest?.authorizedMonthlyTpm ??
        null;
    const authorizedMonthlyTpm =
        typeof authorizedMonthlyTpmRaw === 'number' && Number.isFinite(authorizedMonthlyTpmRaw)
            ? authorizedMonthlyTpmRaw
            : null;

    const passiveModuleSnapshot = {
        ...(projectData.passiveModuleSnapshot && typeof projectData.passiveModuleSnapshot === 'object'
            ? projectData.passiveModuleSnapshot
            : {}),
        projectId: cleanProjectId,
        tenantId: cleanTenantId,
        projectName: String(projectData.projectName || cleanProjectId),
        operationalStatus: projectData.operationalStatus || 'ACTIVE',
        regulatoryStage: projectData.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
        operationalEligibility: resolvedEligibility,
        realEligibility,
        authorizedMonthlyTpm,
        effectiveManagerUid:
            projectData.effectiveManagerUid ?? projectData.primaryManagerUid ?? null,
        assignedMemberIds: Array.isArray(projectData.assignedMemberIds)
            ? projectData.assignedMemberIds
            : [],
        updatedAt: nowIso,
    };

    const projectPatch: Record<string, any> = {
        alertsSummary,
        findingsSummary,
        operationalEligibility: resolvedEligibility,
        realEligibility,
        passiveModuleSnapshot,
        offtakeSummary,
        enamiSummary,
        buyersSummary,
        updatedAt: nowIso,
    };
    if (effectiveLegalExpiryDate !== null) {
        projectPatch.effectiveLegalExpiryDate = effectiveLegalExpiryDate;
    }

    await projectRef.set(projectPatch, { merge: true });

    return {
        projectId: cleanProjectId,
        tenantId: cleanTenantId,
        activeAlerts: alerts,
        resolvedAlertIds,
        resolvedByDocAlertIds,
        alertsSummary,
        findingsSummary,
        realEligibility,
        effectiveLegalExpiryDate,
        offtakeSummary,
        enamiSummary,
        buyersSummary,
        evaluatedAtMs: nowMs,
    };
}

export class MiningComplianceAlertsEngine {
    public static readonly evaluateProjectComplianceAlerts = evaluateProjectComplianceAlerts;
    public static readonly reconcileProjectAlerts = reconcileProjectAlerts;
    public static readonly buildAlertsSummaryFromList = buildAlertsSummaryFromList;
    public static readonly buildFindingsSummaryAndRealEligibility =
        buildFindingsSummaryAndRealEligibility;
    public static readonly evaluateCdvFreshnessUnified = evaluateCdvFreshnessUnified;
    public static readonly evaluateTgrPatentTaxPeriod = evaluateTgrPatentTaxPeriod;
    public static readonly applyClarificationResolutions = applyClarificationResolutions;
    public static readonly suggestClarificationDocumentForAlert =
        suggestClarificationDocumentForAlert;
}
