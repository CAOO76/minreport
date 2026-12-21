import {
    computeEffectiveLegalExpiryDate,
    ExtractedProjectMediaSchema,
    GeoCandidateSchema,
    OwnershipMatchResultSchema,
    PillarExtractionRecordSchema,
    type DocumentSlotHint,
    type ExtractedProjectMedia,
    type GeoCandidate,
    type InstrumentCategory,
    type InstrumentDigest,
    type MiningTenure,
    type OwnershipEntityKind,
    type OwnershipMatchResult,
    type PillarFinding,
    type ProjectInstrumentSummary,
    type ProjectOwnershipSummary,
} from '../../contracts/mining-projects.contracts';
import { deriveInstrumentExpiryDate } from '../../core/mining/ChileanLegalDateParser';
import { MiningComplianceAlertsEngine } from '../../core/mining/MiningComplianceAlertsEngine';
import { evaluateCdvFreshnessStatus } from '../../core/mining/MiningLegalDocumentExtractorService';
import { sanitizeUtmVerticesArray } from '../../core/mining/pillars/shared';
import { validateTaxId } from '../../utils/taxIdValidator';

/**
 * Helpers compartidos de titularidad CDV, patente TGR, vigencia de instrumentos,
 * construcción de `pillar_extractions`, selección de portada y enriquecimiento de faenas.
 */

const CORPORATE_NAME_STOPWORDS = new Set([
    'sociedad',
    'soc',
    'compania',
    'cia',
    'minera',
    'empresa',
    'spa',
    'ltda',
    'limitada',
    'sa',
    's',
    'a',
    'eirl',
    'slm',
    'contractual',
    'legal',
    'inversiones',
    'servicios',
    'de',
    'del',
    'la',
    'el',
    'los',
    'las',
    'y',
]);

export function normalizeLegalEntityName(raw?: string | null): string {
    return String(raw || '')
        .trim()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function extractCoreEntityTokens(raw?: string | null): string[] {
    return normalizeLegalEntityName(raw)
        .split(' ')
        .filter((t) => t.length >= 2 && !CORPORATE_NAME_STOPWORDS.has(t));
}

export function detectOwnershipEntityKind(
    accountTaxIdNormalized?: string | null,
    accountData?: Record<string, any>
): OwnershipEntityKind {
    const rawType = String(accountData?.entityKind || accountData?.entityType || '').trim().toUpperCase();
    if (rawType === 'NATURAL_PERSON_WITH_GIRO' || rawType === 'NATURAL_PERSON') {
        return 'NATURAL_PERSON_WITH_GIRO';
    }
    const clean = String(accountTaxIdNormalized || '').replace(/[^0-9]/g, '');
    if (clean.length >= 7) {
        const bodyDigits = Number(clean.slice(0, -1));
        if (Number.isFinite(bodyDigits) && bodyDigits > 0 && bodyDigits < 50_000_000) {
            return 'NATURAL_PERSON_WITH_GIRO';
        }
    }
    return 'LEGAL_ENTITY';
}

/**
 * Cruce determinista de titularidad CDV vs Cuenta B2B (Empresa o Persona Natural con Giro):
 * - Nivel 1: Coincidencia exacta de RUT Módulo-11.
 * - Nivel 2: Coincidencia de razón social / nombre completo normalizado cuando el CDV no imprime RUT.
 */
export function resolveTenureOwnershipMatch(
    accountData: Record<string, any> | null | undefined,
    kycData: Record<string, any> | null | undefined,
    extractedCdv: {
        registeredOwnerName?: string | null;
        registeredOwnerTaxId?: string | null;
    } | null | undefined
): OwnershipMatchResult {
    const acc = accountData || {};
    const kyc = kycData || {};
    const cdvOwnerName = String(extractedCdv?.registeredOwnerName || '').trim();
    const cdvOwnerTaxRaw = String(extractedCdv?.registeredOwnerTaxId || '').trim();

    const accountTaxRaw = String(acc.taxId || acc.rut || kyc.taxId || '').trim();
    const accountRutCheck = accountTaxRaw ? validateTaxId(accountTaxRaw, 'CL') : null;
    const accountTaxNorm = accountRutCheck?.normalized || accountTaxRaw.replace(/[\s.-]/g, '').toUpperCase();
    const entityKind = detectOwnershipEntityKind(accountTaxNorm, acc);

    const candidateAccountRuts = new Set<string>();
    if (accountTaxNorm) candidateAccountRuts.add(accountTaxNorm);
    if (kyc.taxId) {
        const kChk = validateTaxId(String(kyc.taxId), 'CL');
        if (kChk.normalized) candidateAccountRuts.add(kChk.normalized);
    }
    if (entityKind === 'NATURAL_PERSON_WITH_GIRO' && kyc.legalRepresentative?.taxId) {
        const repChk = validateTaxId(String(kyc.legalRepresentative.taxId), 'CL');
        if (repChk.normalized) candidateAccountRuts.add(repChk.normalized);
    }

    // Nivel 1: Cruce exacto por RUT Módulo-11
    if (cdvOwnerTaxRaw) {
        const cdvRutCheck = validateTaxId(cdvOwnerTaxRaw, 'CL');
        const cdvTaxNorm = cdvRutCheck.normalized || cdvOwnerTaxRaw.replace(/[\s.-]/g, '').toUpperCase();
        if (cdvTaxNorm && candidateAccountRuts.has(cdvTaxNorm)) {
            return OwnershipMatchResultSchema.parse({
                status: 'OWNED_AUTO_MATCHED',
                requiresThirdPartyDocument: false,
                entityKind,
                matchedOwnerName: cdvOwnerName || String(acc.legalName || acc.name || '').trim() || null,
                matchedOwnerTaxId: cdvRutCheck.formatted || cdvOwnerTaxRaw,
                matchReason: 'Coincidencia exacta de RUT Módulo-11 entre titular del CDV y cuenta B2B.',
            });
        }
        // Si el CDV trae RUT explícito y NO coincide con ningún RUT de la cuenta → Tercero obligatorio
        if (cdvTaxNorm && candidateAccountRuts.size > 0) {
            return OwnershipMatchResultSchema.parse({
                status: 'THIRD_PARTY_REQUIRED',
                requiresThirdPartyDocument: true,
                entityKind,
                matchedOwnerName: cdvOwnerName || null,
                matchedOwnerTaxId: cdvRutCheck.formatted || cdvOwnerTaxRaw,
                matchReason: 'El RUT del titular inscrito en el CDV difiere del RUT de la cuenta B2B.',
            });
        }
    }

    // Nivel 2: Cruce por razón social / nombre completo normalizado (cuando el CDV no imprime RUT)
    if (cdvOwnerName) {
        const cdvNorm = normalizeLegalEntityName(cdvOwnerName);
        const cdvCoreTokens = extractCoreEntityTokens(cdvOwnerName);
        const accountNameCandidates = [
            acc.legalName,
            acc.name,
            acc.companyName,
            acc.tradeName,
            acc.nombreFantasia,
            kyc.legalName,
            kyc.tradeName,
            ...(entityKind === 'NATURAL_PERSON_WITH_GIRO' ? [kyc.legalRepresentative?.fullName] : []),
        ]
            .map((v) => String(v || '').trim())
            .filter((v) => v.length >= 2);

        for (const cand of accountNameCandidates) {
            const candNorm = normalizeLegalEntityName(cand);
            if (!candNorm) continue;
            if (candNorm === cdvNorm) {
                return OwnershipMatchResultSchema.parse({
                    status: 'OWNED_NAME_MATCH_CONFIRM',
                    requiresThirdPartyDocument: false,
                    entityKind,
                    matchedOwnerName: cdvOwnerName,
                    matchedOwnerTaxId: accountRutCheck?.formatted || accountTaxRaw || null,
                    matchReason:
                        'Coincidencia exacta de razón social/nombre entre CDV (sin RUT impreso) y cuenta B2B.',
                });
            }
            const candCore = extractCoreEntityTokens(cand);
            if (cdvCoreTokens.length >= 2 && candCore.length >= 2) {
                const candSet = new Set(candCore);
                const overlap = cdvCoreTokens.filter((t) => candSet.has(t)).length;
                const ratio = overlap / Math.max(cdvCoreTokens.length, candCore.length);
                if (ratio >= 0.85) {
                    return OwnershipMatchResultSchema.parse({
                        status: 'OWNED_NAME_MATCH_CONFIRM',
                        requiresThirdPartyDocument: false,
                        entityKind,
                        matchedOwnerName: cdvOwnerName,
                        matchedOwnerTaxId: accountRutCheck?.formatted || accountTaxRaw || null,
                        matchReason:
                            'Coincidencia normalizada de titular entre CDV (sin RUT impreso) y cuenta B2B; confirmar titularidad propia.',
                    });
                }
            }
        }
    }

    return OwnershipMatchResultSchema.parse({
        status: 'THIRD_PARTY_REQUIRED',
        requiresThirdPartyDocument: true,
        entityKind,
        matchedOwnerName: cdvOwnerName || null,
        matchedOwnerTaxId: cdvOwnerTaxRaw || null,
        matchReason:
            'El titular inscrito en el CDV no coincide con la cuenta B2B; requiere título notariado habilitante de tercero.',
    });
}

export function buildOwnershipSummaryFromTenure(
    tenure?: Partial<MiningTenure> | null
): ProjectOwnershipSummary | null {
    if (!tenure) return null;
    const titleType = tenure.exploitationTitleType || 'OWNED';
    const isOwn = titleType === 'OWNED';
    const labelMap: Record<string, string> = {
        OWNED: 'PROPIO',
        LEASE: 'ARRIENDO',
        SUBLEASE: 'SUBARRIENDO',
        CESSION: 'CESIÓN',
        PURCHASE_SALE: 'COMPRAVENTA',
        PROMISE_OF_SALE: 'PROMESA COMPRAVENTA',
        PURCHASE_OPTION_ART169: 'OPCIÓN ART. 169',
        UNILATERAL_PURCHASE_OPTION: 'OPCIÓN UNILATERAL',
        EXPLOITATION_CONTRACT: 'CONTRATO EXPLOTACIÓN',
        USUFRUCT: 'USUFRUCTO',
        COMODATO: 'COMODATO',
        SPECIAL_MANDATE: 'MANDATO ESPECIAL',
        MANDATE_OR_CESSION: 'MANDATO / CESIÓN',
        OTHER_NOTARIZED_TITLE: tenure.thirdPartyContract?.customTitleLabel || 'TÍTULO TERCERO',
    };
    const freshness = evaluateCdvFreshnessStatus(tenure.cdvIssueDate);
    return {
        isOwn,
        titleType,
        label: labelMap[titleType] || titleType,
        cdvIssueDate: tenure.cdvIssueDate || null,
        cdvObsolete: freshness === 'OBSOLETE_90D',
        registeredOwnerName: tenure.registeredOwnerName || null,
        rolNacionalMinero: tenure.rolNacionalMinero || null,
    };
}

export function normalizeIsoDateOnly(raw?: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const clean = raw.trim();
    const m = clean.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
    const cl = clean.match(/^(\d{2})[\/\-](\d{2})[\/\-](\d{4})$/);
    if (cl) return `${cl[3]}-${cl[2]}-${cl[1]}`;
    return null;
}

export function computeTgrPatentStatusValue(params: {
    casSha256?: string | null;
    paidYears?: number[];
    periodEndDate?: string | null;
    paymentDate?: string | null;
    explicitStatus?: unknown;
}): 'VALID' | 'OVERDUE' | 'MISSING' {
    let latestPaidYear = 0;
    for (const y of params.paidYears || []) {
        const n = Number(y);
        if (Number.isInteger(n) && n >= 2000 && n <= 2100 && n > latestPaidYear) {
            latestPaidYear = n;
        }
    }
    const periodEndIso = normalizeIsoDateOnly(params.periodEndDate);
    if (periodEndIso) {
        const d = new Date(`${periodEndIso}T00:00:00.000Z`);
        const yr = d.getUTCFullYear();
        const mo = d.getUTCMonth() + 1;
        const derived = mo <= 2 ? yr - 1 : yr;
        if (derived > latestPaidYear) latestPaidYear = derived;
    } else {
        const payIso = normalizeIsoDateOnly(params.paymentDate);
        if (payIso) {
            const d = new Date(`${payIso}T00:00:00.000Z`);
            const yr = d.getUTCFullYear();
            const mo = d.getUTCMonth() + 1;
            const derived = mo >= 3 ? yr : yr - 1;
            if (derived > latestPaidYear) latestPaidYear = derived;
        }
    }
    if (!params.casSha256 && latestPaidYear <= 0) {
        return 'MISSING';
    }
    if (latestPaidYear > 0) {
        const evalRes = MiningComplianceAlertsEngine.evaluateTgrPatentTaxPeriod(Date.now(), latestPaidYear);
        return evalRes.status === 'OVERDUE' ? 'OVERDUE' : 'VALID';
    }
    const exp = String(params.explicitStatus || '').trim().toUpperCase();
    if (exp === 'OVERDUE') return 'OVERDUE';
    if (exp === 'VALID') return 'VALID';
    return params.casSha256 ? 'VALID' : 'MISSING';
}

export function cleanTgrTaxIdForCompare(raw?: unknown): string {
    return String(raw || '')
        .replace(/[\s.-]/g, '')
        .trim()
        .toUpperCase();
}

export function parsePositiveNumericHintForTenure(raw: unknown): number | null {
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
    const s = String(raw || '').trim();
    if (!s) return null;
    const match = s.match(/(\d{1,3}(?:\.\d{3})+|\d+)(?:[.,](\d+))?/);
    if (!match) return null;
    const intPart = match[1].replace(/\./g, '');
    const decPart = match[2] ? `.${match[2]}` : '';
    const n = Number(`${intPart}${decPart}`);
    return Number.isFinite(n) && n > 0 ? n : null;
}

export function deriveTgrReceiptPaidYear(params: {
    explicitYear?: unknown;
    dueDate?: string | null;
    paymentDate?: string | null;
}): number | null {
    const exp = Number(params.explicitYear || 0);
    if (Number.isInteger(exp) && exp >= 1990 && exp <= 2100) return exp;
    const dueIso = normalizeIsoDateOnly(params.dueDate);
    if (dueIso) {
        const dy = Number(dueIso.slice(0, 4));
        const dm = Number(dueIso.slice(5, 7));
        const yr = dm <= 2 ? dy - 1 : dy;
        if (Number.isInteger(yr) && yr >= 1990 && yr <= 2100) return yr;
    }
    const payIso = normalizeIsoDateOnly(params.paymentDate);
    if (payIso) {
        const py = Number(payIso.slice(0, 4));
        const pm = Number(payIso.slice(5, 7));
        const yr = pm >= 3 ? py : py - 1;
        if (Number.isInteger(yr) && yr >= 1990 && yr <= 2100) return yr;
    }
    return null;
}

export function inferIncomingTgrSubtype(
    patch: Record<string, any>,
    explicitFallback?: unknown
): 'CERTIFICADO_PAGO' | 'COMPROBANTE_TRANSACCION' {
    const raw = String(
        patch.documentSubtype ?? patch.tgrDocumentSubtype ?? explicitFallback ?? ''
    )
        .trim()
        .toUpperCase();
    if (raw === 'COMPROBANTE_TRANSACCION') return 'COMPROBANTE_TRANSACCION';
    if (raw === 'CERTIFICADO_PAGO') return 'CERTIFICADO_PAGO';

    const hasCertFields = Boolean(
        patch.certificateNumber ||
            patch.tgrCertificateNumber ||
            patch.fojas ||
            patch.tgrFojas ||
            patch.tasaAnual ||
            patch.tgrTasaAnual ||
            patch.registroTipo ||
            patch.tgrRegistroTipo ||
            patch.regProvComunaCode
    );
    if (hasCertFields) return 'CERTIFICADO_PAGO';

    const hasReceiptFields = Boolean(
        patch.bankInstitution ||
            patch.tgrReceiptBankInstitution ||
            patch.tgrReceiptCasSha256 ||
            (patch.transactionId && !patch.certificateNumber && !patch.fojas)
    );
    if (hasReceiptFields) return 'COMPROBANTE_TRANSACCION';

    return 'CERTIFICADO_PAGO';
}

export function isIsoDateExpiredUtc(iso: unknown): boolean {
    const clean = typeof iso === 'string' ? iso.trim().slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return false;
    const expMs = Date.parse(`${clean}T23:59:59.999Z`);
    return Number.isFinite(expMs) && Date.now() > expMs;
}

export function buildInstrumentSummaryFromProject(
    project: Record<string, any>
): ProjectInstrumentSummary {
    const digest = project.instrumentDigest as InstrumentDigest | null | undefined;
    const stage = String(project.regulatoryStage || 'DESIGN_NO_EXPLOITATION');
    const instrumentCategory: InstrumentCategory =
        digest?.instrumentCategory ||
        (stage === 'DESIGN_NO_EXPLOITATION'
            ? 'PROYECTO_DISENO'
            : stage === 'DECLARACION_MINERA'
            ? 'DECLARACION_MINERA'
            : 'PEC');

    const derived = deriveInstrumentExpiryDate({
        explicitExpiryDate: digest?.expiryDate || project.sernageomin?.expiryDate || null,
        resolutionDate: digest?.resolutionDate || project.sernageomin?.resolutionDate || null,
        notificationDate:
            (digest as any)?.notificationDate || project.sernageomin?.notificationDate || null,
        usefulLifeYears: digest?.usefulLifeYears ?? project.sernageomin?.usefulLifeYears ?? null,
    });
    const expiryDate = derived.expiryDate || null;
    const isExpired = isIsoDateExpiredUtc(expiryDate);

    const label =
        instrumentCategory === 'PROYECTO_DISENO'
            ? project.designTargetInstrument === 'DECLARACION_MINERA'
                ? 'PROYECTO (DM)'
                : project.designTargetInstrument === 'PEC'
                ? 'PROYECTO (PEC)'
                : 'PROYECTO (DISEÑO)'
            : instrumentCategory === 'DECLARACION_MINERA'
            ? 'DECLARACIÓN MINERA'
            : 'PEC';

    return {
        instrumentCategory,
        label,
        resolutionNumber: digest?.resolutionNumber || project.sernageomin?.resolutionNumber || null,
        expiryDate,
        authorizedMonthlyTpm:
            digest?.authorizedMonthlyTpm ?? project.sernageomin?.authorizedMonthlyTpm ?? null,
        isExpired,
    };
}

export function normalizeFieldProvenanceMap(
    raw: unknown
): Record<
    string,
    {
        pillar: string;
        sourcePillar?: string;
        casSha256?: string | null;
        sourcePage?: number | null;
        verbatimExcerpt?: string | null;
        updatedAt?: string;
        updatedAtIso?: string;
    }
> | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const out: Record<string, any> = {};
    for (const [key, val] of Object.entries(raw as Record<string, any>)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
        const pillar = String(val.pillar || val.sourcePillar || '').trim();
        if (!pillar) continue;
        const updatedAt =
            typeof val.updatedAt === 'string' && val.updatedAt.trim()
                ? val.updatedAt.trim()
                : typeof val.updatedAtIso === 'string' && val.updatedAtIso.trim()
                ? val.updatedAtIso.trim()
                : undefined;
        out[key] = {
            ...val,
            pillar,
            ...(updatedAt ? { updatedAt } : {}),
        };
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

export function resolveCanonicalPillarForExtraction(params: {
    documentCategory?: string | null;
    slotHint?: string | null;
    documentSubtype?: string | null;
    hasRolOrCert?: boolean;
}): string {
    const slot = String(params.slotHint || '').trim().toUpperCase();
    if (slot === 'P1_CDV' || slot === 'CDV') return 'P1_CDV';
    if (slot === 'P2_TGR_CERT' || slot === 'CERTIFICADO_PAGO') return 'P2_TGR_CERT';
    if (slot === 'P2_TGR_RECEIPT' || slot === 'COMPROBANTE_TRANSACCION') return 'P2_TGR_RECEIPT';
    if (slot === 'P3_THIRD_PARTY' || slot === 'CONTRATO_TERCERO') return 'P3_THIRD_PARTY';
    if (
        slot === 'P4_INSTRUMENT' ||
        slot === 'PEC' ||
        slot === 'DECLARACION_MINERA' ||
        slot === 'RES_SERNAGEOMIN_PM' ||
        slot === 'RES_SERNAGEOMIN_DM'
    ) {
        return 'P4_INSTRUMENT';
    }
    if (slot === 'P5_CLARIFICATION' || slot === 'ACLARACION_DOCUMENTAL') return 'P5_CLARIFICATION';
    if (slot === 'P6_ENAMI') return 'P6_ENAMI';
    if (slot === 'P7_OFFTAKE') return 'P7_OFFTAKE';

    const cat = String(params.documentCategory || '').trim().toUpperCase();
    if (cat === 'CDV') return 'P1_CDV';
    if (cat === 'CONTRATO_TERCERO') return 'P3_THIRD_PARTY';
    if (cat === 'RES_SERNAGEOMIN_PM' || cat === 'RES_SERNAGEOMIN_DM') return 'P4_INSTRUMENT';
    if (cat === 'PATENTE_TGR') {
        const sub = String(params.documentSubtype || '').trim().toUpperCase();
        if (sub === 'COMPROBANTE_TRANSACCION') return 'P2_TGR_RECEIPT';
        if (sub === 'CERTIFICADO_PAGO') return 'P2_TGR_CERT';
        return params.hasRolOrCert === false ? 'P2_TGR_RECEIPT' : 'P2_TGR_CERT';
    }
    if (cat === 'ACLARACION_DOCUMENTAL') return 'P5_CLARIFICATION';
    if (cat.startsWith('ENAMI_')) return 'P6_ENAMI';
    if (cat === 'PRIVATE_BUYER_CONTRACT' || cat === 'MAQUILA_AGREEMENT') return 'P7_OFFTAKE';
    return cat || 'P5_CLARIFICATION';
}

export function buildGeoCandidatesFromExtraction(
    locationHints?: Record<string, any> | null,
    instrumentDigest?: Record<string, any> | null
): GeoCandidate[] {
    const rawVertices: unknown[] = [];
    if (Array.isArray(locationHints?.utmVertices)) {
        rawVertices.push(...locationHints!.utmVertices);
    }
    if (Array.isArray(instrumentDigest?.concessionVerticesUtm)) {
        rawVertices.push(...instrumentDigest!.concessionVerticesUtm);
    }
    const sanitized = sanitizeUtmVerticesArray(rawVertices);
    const out: GeoCandidate[] = [];
    const seen = new Set<string>();

    const pushCandidate = (cand: Record<string, unknown>) => {
        const parsed = GeoCandidateSchema.safeParse(cand);
        if (!parsed.success) return;
        const sig = `${Math.round(parsed.data.eastingM)}_${Math.round(parsed.data.northingM)}_${String(parsed.data.label || '').toUpperCase()}`;
        if (seen.has(sig)) return;
        seen.add(sig);
        out.push(parsed.data);
    };

    for (const v of sanitized) {
        pushCandidate({
            ...(v.label ? { label: v.label } : {}),
            ...(v.kind ? { kind: v.kind } : {}),
            eastingM: v.eastingM,
            northingM: v.northingM,
            ...(v.zone ? { zone: v.zone } : {}),
            ...(v.datum ? { datum: v.datum } : {}),
            ...(v.elevationM !== undefined ? { elevationM: v.elevationM } : {}),
            ...(v.sourcePage !== undefined ? { sourcePage: v.sourcePage } : {}),
        });
    }

    const eScalar = Number(locationHints?.eastingM);
    const nScalar = Number(locationHints?.northingM);
    if (
        Number.isFinite(eScalar) &&
        Number.isFinite(nScalar) &&
        eScalar >= 100_000 &&
        eScalar <= 900_000 &&
        nScalar >= 1_000_000 &&
        nScalar <= 10_000_000
    ) {
        pushCandidate({
            label: 'COORD_PRINCIPAL',
            kind: 'UTM_SCALAR',
            eastingM: eScalar,
            northingM: nScalar,
            ...(locationHints?.utmZone ? { zone: `${locationHints.utmZone}S` } : {}),
            ...(locationHints?.datum ? { datum: String(locationHints.datum) } : {}),
            ...(typeof locationHints?.elevationM === 'number'
                ? { elevationM: locationHints.elevationM }
                : {}),
        });
    }

    return out.slice(0, 200);
}

export function buildPillarExtractionFirestoreDoc(params: {
    extractionId: string;
    tenantId: string;
    projectId: string;
    pillar: string;
    documentCategory: string;
    slotHint?: DocumentSlotHint | string | null;
    documentSubtype?: string | null;
    casSha256: string;
    rawInputSha256?: string | null;
    originalFilename?: string | null;
    extractorVersion?: string;
    extractedAtIso: string;
    structuredProposal?: Record<string, any> | null;
    instrumentDigest?: Record<string, any> | null;
    locationHints?: Record<string, any> | null;
    geoCandidates?: GeoCandidate[];
    deadlines?: unknown[];
    criticalFacts?: unknown[];
    privateEconomicFacts?: unknown[];
    extractedMedia?: unknown[];
    executiveSummary?: string | null;
    findings?: PillarFinding[] | unknown[];
    deterministicValidations?: Record<string, any> | null;
}): Record<string, any> {
    const cleanSlotHint =
        typeof params.slotHint === 'string' && params.slotHint.trim()
            ? params.slotHint.trim().slice(0, 80)
            : null;
    const safeGeoCandidates =
        Array.isArray(params.geoCandidates) && params.geoCandidates.length > 0
            ? params.geoCandidates
            : buildGeoCandidatesFromExtraction(params.locationHints, params.instrumentDigest);

    const safeExtractedMedia: ExtractedProjectMedia[] = [];
    const rawMediaSources = [
        ...(Array.isArray(params.extractedMedia) ? params.extractedMedia : []),
        ...(Array.isArray(params.instrumentDigest?.extractedMedia)
            ? params.instrumentDigest!.extractedMedia
            : []),
    ];
    const seenMediaHashes = new Set<string>();
    for (const m of rawMediaSources) {
        const parsedM = ExtractedProjectMediaSchema.safeParse(m);
        if (!parsedM.success) continue;
        const mKey = `${parsedM.data.casSha256}_${parsedM.data.sourcePage}`;
        if (seenMediaHashes.has(mKey)) continue;
        seenMediaHashes.add(mKey);
        safeExtractedMedia.push(parsedM.data);
    }

    const baseCandidate: Record<string, any> = {
        extractionId: params.extractionId,
        tenantId: params.tenantId,
        projectId: params.projectId,
        pillar: params.pillar,
        documentCategory: params.documentCategory,
        slotHint: cleanSlotHint,
        casSha256: params.casSha256.toLowerCase(),
        rawInputSha256:
            typeof params.rawInputSha256 === 'string' &&
            /^[a-f0-9]{64}$/i.test(params.rawInputSha256.trim())
                ? params.rawInputSha256.trim().toLowerCase()
                : null,
        originalFilename: params.originalFilename ? String(params.originalFilename).slice(0, 240) : null,
        extractorVersion: params.extractorVersion || 'v4.0',
        extractedAt: params.extractedAtIso,
        structuredProposal:
            params.structuredProposal && typeof params.structuredProposal === 'object'
                ? params.structuredProposal
                : {},
        locationHints:
            params.locationHints && typeof params.locationHints === 'object'
                ? params.locationHints
                : null,
        geoCandidates: safeGeoCandidates,
        deadlines: Array.isArray(params.deadlines) ? params.deadlines.slice(0, 100) : [],
        criticalFacts: Array.isArray(params.criticalFacts) ? params.criticalFacts.slice(0, 200) : [],
        privateEconomicFacts: Array.isArray(params.privateEconomicFacts)
            ? params.privateEconomicFacts.slice(0, 120)
            : [],
        extractedMedia: safeExtractedMedia,
        executiveSummary:
            typeof params.executiveSummary === 'string' && params.executiveSummary.trim()
                ? params.executiveSummary.trim().slice(0, 4000)
                : null,
        ...(Array.isArray(params.findings) ? { findings: params.findings } : {}),
        ...(params.deterministicValidations && typeof params.deterministicValidations === 'object'
            ? { deterministicValidations: params.deterministicValidations }
            : {}),
    };

    const parsed = PillarExtractionRecordSchema.safeParse(baseCandidate);
    const validatedRecord: Record<string, any> = parsed.success ? { ...parsed.data } : baseCandidate;

    return {
        ...validatedRecord,
        ...(Array.isArray(params.findings) ? { findings: params.findings } : {}),
        ...(params.deterministicValidations && typeof params.deterministicValidations === 'object'
            ? { deterministicValidations: params.deterministicValidations }
            : {}),
        ...(params.documentSubtype ? { documentSubtype: params.documentSubtype } : {}),
        ...(params.instrumentDigest && typeof params.instrumentDigest === 'object'
            ? {
                  instrumentDigest: {
                      ...params.instrumentDigest,
                      ...(safeExtractedMedia.length > 0 &&
                      (!Array.isArray(params.instrumentDigest.extractedMedia) ||
                          params.instrumentDigest.extractedMedia.length === 0)
                          ? { extractedMedia: safeExtractedMedia }
                          : {}),
                  },
              }
            : {}),
        updatedAt: params.extractedAtIso,
    };
}

const ALLOWED_COVER_MEDIA_CLASSES = new Set([
    'SITE_LOCATION_MAP',
    'MINE_LAYOUT_PLAN',
    'SITE_PHOTO',
]);
const MIN_COVER_MEDIA_CONFIDENCE = 0.85;

/**
 * Promueve `coverMediaUrl` EXCLUSIVAMENTE desde activos verificados de clase
 * `SITE_LOCATION_MAP`, `MINE_LAYOUT_PLAN` o `SITE_PHOTO` con `confidence >= 0.85`.
 * Nunca promueve `extractedMedia[0]` a ciegas ni activos `LOGO`/`REJECT`/baja confianza.
 */
export function selectEligibleCoverMediaUrl(mediaList: unknown): string | null {
    if (!Array.isArray(mediaList) || mediaList.length === 0) return null;

    const candidates: Array<{ url: string; confidence: number; classRank: number }> = [];
    for (const item of mediaList) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, any>;
        const rawMediaClass = String(rec.mediaClass || '').trim().toUpperCase();
        const rawKind = String(rec.kind || '').trim().toUpperCase();

        if (
            rawMediaClass &&
            (rawMediaClass.startsWith('REJECT') || !ALLOWED_COVER_MEDIA_CLASSES.has(rawMediaClass))
        ) {
            continue;
        }
        const normalizedClass =
            rawMediaClass ||
            (rawKind === 'LOCATION_MAP'
                ? 'SITE_LOCATION_MAP'
                : rawKind === 'PLAN_LAYOUT'
                ? 'MINE_LAYOUT_PLAN'
                : rawKind === 'SITE_PHOTO'
                ? 'SITE_PHOTO'
                : '');
        if (!ALLOWED_COVER_MEDIA_CLASSES.has(normalizedClass)) continue;

        const confidence =
            typeof rec.confidence === 'number' && Number.isFinite(rec.confidence)
                ? rec.confidence
                : null;
        if (confidence === null || confidence < MIN_COVER_MEDIA_CONFIDENCE) continue;

        const url = typeof rec.downloadUrl === 'string' ? rec.downloadUrl.trim() : '';
        if (!url) continue;

        const classRank =
            normalizedClass === 'SITE_PHOTO'
                ? 3
                : normalizedClass === 'MINE_LAYOUT_PLAN'
                ? 2
                : 1;
        candidates.push({ url, confidence, classRank });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.confidence - a.confidence || b.classRank - a.classRank);
    return candidates[0].url;
}

export function enrichProjectListRecord(raw: Record<string, any>): Record<string, any> {
    const rawPrecision = String(raw.locationPrecision || '').trim().toUpperCase();
    const hasExactGeoCoords = Boolean(
        (raw.geoFix &&
            typeof raw.geoFix.lat === 'number' &&
            Number.isFinite(raw.geoFix.lat) &&
            typeof raw.geoFix.lng === 'number' &&
            Number.isFinite(raw.geoFix.lng) &&
            rawPrecision !== 'COMMUNE_CENTROID' &&
            rawPrecision !== 'NONE') ||
            raw.kmzAsset?.centroid
    );
    const hasExactLocation =
        typeof raw.hasExactLocation === 'boolean'
            ? raw.hasExactLocation && rawPrecision !== 'COMMUNE_CENTROID' && rawPrecision !== 'NONE'
            : hasExactGeoCoords;

    const locationPrecision: 'EXACT_KMZ' | 'EXACT_UTM' | 'EXACT_GPS' | 'COMMUNE_CENTROID' | 'NONE' =
        rawPrecision === 'EXACT_KMZ' ||
        rawPrecision === 'EXACT_UTM' ||
        rawPrecision === 'EXACT_GPS' ||
        rawPrecision === 'COMMUNE_CENTROID' ||
        rawPrecision === 'NONE'
            ? rawPrecision
            : raw.kmzAsset?.centroid
            ? 'EXACT_KMZ'
            : hasExactLocation
            ? 'EXACT_UTM'
            : typeof raw.commune === 'string' && raw.commune.trim().length > 0
            ? 'COMMUNE_CENTROID'
            : 'NONE';

    const hasLocation = hasExactLocation;
    const elevationM = !hasExactLocation
        ? null
        : typeof raw.elevationM === 'number'
        ? raw.elevationM
        : typeof raw.geoFix?.altitudeM === 'number'
        ? raw.geoFix.altitudeM
        : null;
    const hipobariaDs594Active = !hasExactLocation
        ? false
        : typeof raw.hipobariaDs594Active === 'boolean'
        ? raw.hipobariaDs594Active
        : elevationM !== null && elevationM >= 3000;
    const coverMediaUrl =
        raw.coverMediaUrl ??
        selectEligibleCoverMediaUrl(raw.instrumentDigest?.extractedMedia) ??
        null;

    const computedInstrumentSummary = buildInstrumentSummaryFromProject(raw);
    const rawInstSummary =
        raw.instrumentSummary && typeof raw.instrumentSummary === 'object'
            ? (raw.instrumentSummary as Record<string, any>)
            : null;
    const effectiveInstExpiry =
        rawInstSummary?.expiryDate || computedInstrumentSummary.expiryDate || null;
    const mergedInstrumentSummary: ProjectInstrumentSummary = {
        ...computedInstrumentSummary,
        ...(rawInstSummary || {}),
        expiryDate: effectiveInstExpiry,
        isExpired:
            Boolean(rawInstSummary?.isExpired) ||
            computedInstrumentSummary.isExpired ||
            isIsoDateExpiredUtc(effectiveInstExpiry),
    };

    const explicitClosureExpiry =
        normalizeIsoDateOnly(raw.sernageomin?.closurePlanExpiryDate) ??
        normalizeIsoDateOnly(raw.instrumentDigest?.closurePlanExpiryDate) ??
        null;
    const derivedClosureExpiry =
        explicitClosureExpiry ||
        (raw.sernageomin?.closurePlanResolutionDate ||
        raw.sernageomin?.closurePlanUsefulLifeYears ||
        raw.instrumentDigest?.closurePlanResolutionDate ||
        raw.instrumentDigest?.closurePlanUsefulLifeYears
            ? deriveInstrumentExpiryDate({
                  explicitExpiryDate: null,
                  resolutionDate:
                      raw.sernageomin?.closurePlanResolutionDate ??
                      raw.instrumentDigest?.closurePlanResolutionDate ??
                      null,
                  usefulLifeYears:
                      raw.sernageomin?.closurePlanUsefulLifeYears ??
                      raw.instrumentDigest?.closurePlanUsefulLifeYears ??
                      null,
              }).expiryDate
            : null);

    const isClosurePlanExpired = isIsoDateExpiredUtc(derivedClosureExpiry);

    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
        raw.effectiveLegalExpiryDate || effectiveInstExpiry || null,
        derivedClosureExpiry
    );
    const hasBlockingState =
        mergedInstrumentSummary.isExpired ||
        isClosurePlanExpired ||
        (raw.alertsSummary?.blockingCount ?? 0) > 0 ||
        isIsoDateExpiredUtc(effectiveLegalExpiryDate) ||
        String(raw.operationalStatus || '').toUpperCase() === 'TITLE_EXPIRED';

    const operationalEligibility = hasBlockingState
        ? 'BLOCKED_LEGAL'
        : raw.operationalEligibility ??
          raw.alertsSummary?.operationalEligibility ??
          (String(raw.regulatoryStage || '').toUpperCase() === 'DESIGN_NO_EXPLOITATION'
              ? 'DESIGN_ONLY'
              : undefined);

    const enrichedInstrumentDigest =
        raw.instrumentDigest && typeof raw.instrumentDigest === 'object'
            ? {
                  ...raw.instrumentDigest,
                  expiryDate: raw.instrumentDigest.expiryDate || effectiveInstExpiry,
                  ...(derivedClosureExpiry && !raw.instrumentDigest.closurePlanExpiryDate
                      ? { closurePlanExpiryDate: derivedClosureExpiry }
                      : {}),
              }
            : raw.instrumentDigest;

    const enrichedSernageomin =
        raw.sernageomin && typeof raw.sernageomin === 'object'
            ? {
                  ...raw.sernageomin,
                  expiryDate: raw.sernageomin.expiryDate || effectiveInstExpiry,
                  ...(derivedClosureExpiry && !raw.sernageomin.closurePlanExpiryDate
                      ? { closurePlanExpiryDate: derivedClosureExpiry }
                      : {}),
              }
            : raw.sernageomin;

    const lifecycleState: 'DRAFT' | 'ACTIVE' =
        String(raw.lifecycleState || '').trim().toUpperCase() === 'DRAFT' ? 'DRAFT' : 'ACTIVE';
    const normalizedProvenance = normalizeFieldProvenanceMap(raw.fieldProvenance);
    const resolvedFindings = Array.isArray(raw.findings) ? raw.findings : undefined;
    const resolvedFindingsSummary =
        raw.findingsSummary && typeof raw.findingsSummary === 'object'
            ? raw.findingsSummary
            : raw.alertsSummary?.findingsSummary &&
              typeof raw.alertsSummary.findingsSummary === 'object'
            ? raw.alertsSummary.findingsSummary
            : undefined;
    const rawRealEligibility =
        raw.realEligibility ?? raw.alertsSummary?.realEligibility ?? undefined;
    const realEligibility = hasBlockingState
        ? 'BLOCKED_LEGAL'
        : rawRealEligibility ?? operationalEligibility;

    return {
        ...raw,
        lifecycleState,
        alertsSummary: raw.alertsSummary ?? null,
        ...(operationalEligibility ? { operationalEligibility } : {}),
        ...(realEligibility ? { realEligibility } : {}),
        ...(resolvedFindings ? { findings: resolvedFindings } : {}),
        ...(resolvedFindingsSummary ? { findingsSummary: resolvedFindingsSummary } : {}),
        ownershipSummary: raw.ownershipSummary ?? null,
        instrumentSummary: mergedInstrumentSummary,
        ...(enrichedInstrumentDigest ? { instrumentDigest: enrichedInstrumentDigest } : {}),
        ...(enrichedSernageomin ? { sernageomin: enrichedSernageomin } : {}),
        ...(normalizedProvenance ? { fieldProvenance: normalizedProvenance } : {}),
        effectiveLegalExpiryDate,
        hasLocation,
        hasExactLocation,
        locationPrecision,
        elevationM,
        hipobariaDs594Active,
        coverMediaUrl,
    };
}

export function extractPositivePageCount(raw: unknown): number | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const obj = raw as Record<string, any>;
    const candidate = obj.pageCount ?? obj.totalPages ?? obj.pageStats?.totalPages;
    const n = Number(candidate);
    if (Number.isInteger(n) && n > 0 && n <= 5000) {
        return n;
    }
    return undefined;
}
