import { z } from 'zod';
import type { MediaAccessTier } from '../../../contracts/media.contracts';
import {
    ConcessionExpiryEntrySchema,
    ContractEffectiveDatesSchema,
    ContractObligationPartySchema,
    DynamicContractDeliverableSchema,
    DynamicContractFinancialTermSchema,
    DynamicContractKeyClauseSchema,
    DynamicContractObligationPartySchema,
    DynamicContractObligationSchema,
    DynamicContractPenaltySchema,
    DynamicContractSectionSchema,
    DynamicContractTableSchema,
    DynamicSectionKindSchema,
    EnamiAnexoSubtypeSchema,
    EnamiPlantQuotaSchema,
    ExpiryBasisSchema,
    InstrumentAmendmentSchema,
    InstrumentExtensionSchema,
    SupersedeRecordSchema,
    TemporalAnchorKindSchema,
    TemporalConflictSchema,
    type CdvFreshnessStatus,
    type ConcessionExpiryEntry,
    type DynamicContractDigest,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type EnamiAnexoSubtype,
    type ExtractedProjectMedia,
    type ExpiryBasis,
    type InstrumentDigest,
    type MiningDocumentCategory,
    type MiningProjectProfile,
    type MiningTenure,
    type MiningTenureEvaluationFlag,
    type PillarFinding,
    type SupersedeRecord,
    type TemporalAnchorKind,
    type TemporalConflict,
} from '../../../contracts/mining-projects.contracts';
import { isPrivateEconomicSection, isPrivateEconomicText } from './privacy';
import {
    assignIfDefined,
    buildEvidenceRef,
    clampPageNumber,
    coerceBooleanValue,
    coerceNumberValue,
    coerceOptionalString,
    computeLeapAwareYearEndFebDate,
    DynamicContractFactSchema,
    DynamicCrossCheckFlagSchema,
    DynamicExtractedDeadlineSchema,
    EnamiPadronModalitySchema,
    EvidenceRefSchema,
    ExploitationTitleTypeSchema,
    InstrumentConcessionCoveredSchema,
    isPlainObjectRecord,
    type MiningExtractionSanitizeMode,
    normalizeClosurePlanTypeEnum,
    normalizeConcessionTypeEnum,
    normalizeCrsDatumEnum,
    normalizeEnamiModalityEnum,
    normalizeExploitationTitleTypeEnum,
    normalizeInstrumentCategoryEnum,
    normalizeIsoDateString,
    normalizePatentPayerPartyEnum,
    normalizePowerRegistryTypeEnum,
    normalizeRegistroTipoEnum,
    normalizeRegulatoryStageEnum,
    recordTruncatedCollection,
    sanitizeConcessionsCoveredArray,
    sanitizeCrossCheckFlagsArray,
    sanitizeDynamicFactsArray,
    sanitizeExtractedDeadlinesArray,
    sanitizeLocationHintsRecord,
    sanitizeOptionalDateField,
    sanitizeProposedFieldsArray,
    sanitizeStringArray,
    sanitizeUtmVerticesArray,
    stripAccentsUpper,
    stripCurrencySymbolsForNumeric,
    TgrDocumentSubtypeSchema,
    type WindowExecutionStats,
    unwrapRawExtractionRoot,
} from './shared';

export const TgrPatentProposalSchema = z.object({
    documentSubtype: TgrDocumentSubtypeSchema.optional(),
    certificateNumber: z.string().trim().max(64).optional(),
    payerName: z.string().trim().max(200).optional(),
    ownerName: z.string().trim().max(180).optional(),
    ownerTaxId: z.string().trim().max(32).optional(),
    rolNacionalMinero: z.string().trim().max(64).optional(),
    concessionName: z.string().trim().max(180).optional(),
    concessionType: z.enum(['EXPLOITATION', 'EXPLORATION']).optional(),
    cantidadPertenencias: z.number().int().positive().max(10_000).optional(),
    surfaceHa: z.number().nonnegative().optional(),
    ubicacionPertenencia: z.string().trim().max(240).optional(),
    commune: z.string().trim().max(100).optional(),
    region: z.string().trim().max(100).optional(),
    regProvComunaCode: z.string().trim().max(24).optional(),
    registroTipo: z.enum(['PROPIEDAD', 'DESCUBRIMIENTOS']).optional(),
    fojas: z.string().trim().max(32).optional(),
    numero: z.string().trim().max(32).optional(),
    anio: z.number().int().min(1900).max(2100).optional(),
    conservadorComuna: z.string().trim().max(120).optional(),
    folioNumber: z.string().trim().max(80).optional(),
    dueDate: z.string().trim().optional(),
    periodStartDate: z.string().trim().optional(),
    periodEndDate: z.string().trim().optional(),
    paymentDate: z.string().trim().optional(),
    latestPaidYear: z.number().int().min(2000).max(2100).optional(),
    paidYears: z.array(z.number().int().min(2000).max(2100)).optional(),
    tasaAnual: z.string().trim().max(64).optional(),
    valorUtm: z.number().nonnegative().max(1_000_000).optional(),
    valorUtmMesPago: z.number().nonnegative().max(10_000_000).optional(),
    totalPagadoClp: z.number().nonnegative().max(100_000_000_000).optional(),
    sancionArt149Clp: z.number().nonnegative().max(100_000_000_000).optional(),
    reducedBenefit: z.boolean().optional(),
    latePaymentWithSurcharge: z.boolean().optional(),
    bankInstitution: z.string().trim().max(120).optional(),
    transactionId: z.string().trim().max(80).optional(),
    currency: z.string().trim().max(16).optional(),
});
export type TgrPatentProposal = z.infer<typeof TgrPatentProposalSchema>;

const CdvConcessionProposalSchema = z.object({
    concessionName: z.string().trim().max(180),
    concessionType: z.enum(['EXPLOITATION', 'EXPLORATION']).optional(),
    registroTipo: z.enum(['PROPIEDAD', 'DESCUBRIMIENTOS']).optional(),
    fojas: z.string().trim().max(40).optional(),
    vuelta: z.boolean().optional(),
    numero: z.string().trim().max(40).optional(),
    anio: z.number().int().min(1900).max(2100).optional(),
    cantidadPertenencias: z.number().int().positive().max(10_000).optional(),
    surfaceHa: z.number().nonnegative().optional(),
    rolNacionalMinero: z.string().trim().max(64).optional(),
    registeredOwnerName: z.string().trim().max(180).optional(),
    registeredOwnerTaxId: z.string().trim().max(32).optional(),
    commune: z.string().trim().max(100).optional(),
    region: z.string().trim().max(100).optional(),
    siteSector: z.string().trim().max(160).optional(),
    crsDatum: z.enum(['SIRGAS-Chile', 'WGS84', 'PSAD56']).optional(),
    sourcePage: z.number().int().min(1),
    verbatimExcerpt: z.string().trim().max(600).optional(),
    evidenceRef: EvidenceRefSchema.optional(),
});

const CdvGravamenProposalSchema = z.object({
    kind: z.string().trim().max(80),
    description: z.string().trim().max(500),
    beneficiary: z.string().trim().max(180).optional(),
    fojas: z.string().trim().max(40).optional(),
    numero: z.string().trim().max(40).optional(),
    anio: z.number().int().min(1900).max(2100).optional(),
    active: z.boolean().optional(),
    sourcePage: z.number().int().min(1),
    verbatimExcerpt: z.string().trim().max(600).optional(),
    evidenceRef: EvidenceRefSchema.optional(),
});

const CdvUtmVertexProposalSchema = z.object({
    label: z.string().trim().max(120),
    rawCoordinate: z.string().trim().max(200).optional(),
    utmZone: z.number().int().min(17).max(20).optional(),
    eastingM: z.number().positive().optional(),
    northingM: z.number().positive().optional(),
    datum: z.string().trim().max(32).optional(),
    sourcePage: z.number().int().min(1),
    verbatimExcerpt: z.string().trim().max(600).optional(),
    evidenceRef: EvidenceRefSchema.optional(),
});

const CdvStructuredProposalSchema = z.object({
    cdvIssueDate: z.string().trim().optional(),
    conservadorMinas: z.string().trim().max(140).optional(),
    siteSector: z.string().trim().max(160).optional(),
    concessions: z.array(CdvConcessionProposalSchema).max(60).default([]),
    gravamenes: z.array(CdvGravamenProposalSchema).max(60).default([]),
    utmVertices: z.array(CdvUtmVertexProposalSchema).max(120).default([]),
});

const ThirdPartyGrantorSchema = z.object({
    name: z.string().trim().min(1).max(180),
    taxId: z.string().trim().max(32).optional(),
    role: z.string().trim().max(80).optional(),
});

const ThirdPartyContractProposalSchema = z.object({
    contractType: ExploitationTitleTypeSchema.exclude(['OWNED']),
    customTitleLabel: z.string().trim().max(160).optional(),
    grantorName: z.string().trim().max(180).optional(),
    grantorTaxId: z.string().trim().max(32).optional(),
    grantors: z.array(ThirdPartyGrantorSchema).max(30).optional(),
    operatorName: z.string().trim().max(180).optional(),
    operatorTaxId: z.string().trim().max(32).optional(),
    startDate: z.string().trim().nullable().optional(),
    endDate: z.string().trim().nullable().optional(),
    inscriptionDate: z.string().trim().nullable().optional(),
    notificationDate: z.string().trim().nullable().optional(),
    isIndefinite: z.boolean().optional(),
    relativeTermRule: z.string().trim().max(240).optional(),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    concessionsCovered: z.array(InstrumentConcessionCoveredSchema).max(60).optional(),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    notaryOrRegistryRef: z.string().trim().max(160).optional(),
    repertorioNumber: z.string().trim().max(80).optional(),
    notarizationDate: z.string().trim().nullable().optional(),
    hipotecasInscribed: z.boolean().optional(),
    hasCommercialFacultyEnami: z.boolean().nullable().optional(),
    patentPayerParty: z.enum(['GRANTOR', 'OPERATOR', 'SHARED', 'UNSPECIFIED']).optional(),
    executiveSummary: z.string().trim().max(4000).optional(),
    criticalFacts: z.array(DynamicContractFactSchema).max(160).default([]),
    privateEconomicFacts: z.array(DynamicContractFactSchema).max(100).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(80).default([]),
});

const EnamiPadronProposalSchema = z.object({
    enrolled: z.boolean().default(true),
    padronNumber: z.string().trim().max(80).optional(),
    issueDate: z.string().trim().nullable().optional(),
    expiryDate: z.string().trim().nullable().optional(),
    authorizedMonthlyTms: z.number().nonnegative().max(1_000_000).nullable().optional(),
    enabledPlants: z.array(z.string().trim().max(120)).max(40).default([]),
    authorizedMinerals: z.array(z.string().trim().max(80)).max(20).default([]),
    modality: EnamiPadronModalitySchema.default('NONE'),
    corporateGoodStandingDate: z.string().trim().nullable().optional(),
    legalRepPowersExpiryDate: z.string().trim().nullable().optional(),
    coordsCertPre1983Attached: z.boolean().default(false),
    authorizedTransporters: z.array(z.string().trim().max(160)).max(50).default([]),
    kairosRef: z.string().trim().max(120).optional(),
    plantQuotas: z.array(EnamiPlantQuotaSchema).max(60).optional(),
    tariffScheduleRef: z.string().trim().max(160).nullable().optional(),
    contractNumber: z.string().trim().max(120).nullable().optional(),
    effectiveFrom: z.string().trim().nullable().optional(),
    effectiveTo: z.string().trim().nullable().optional(),
    renewalRule: z.string().trim().max(320).nullable().optional(),
    anexoSubtype: EnamiAnexoSubtypeSchema.nullable().optional(),
});

const LegalProposedFieldSchema = z.object({
    fieldPath: z.string().trim().min(1).max(120),
    section: z.string().trim().min(1).max(100),
    label: z.string().trim().min(1).max(160),
    value: z.string().trim().min(1).max(500),
    unit: z.string().trim().max(40).optional(),
    sourcePage: z.number().int().min(1),
    verbatimExcerpt: z.string().trim().min(1).max(600),
    confidence: z.number().min(0).max(1).nullable().optional(),
});

const UtmVertexHintSchema = z.object({
    label: z.string().trim().max(120).optional(),
    kind: z.string().trim().max(60).optional(),
    eastingM: z.number().positive(),
    northingM: z.number().positive(),
    zone: z.string().trim().max(16).optional(),
    datum: z.string().trim().max(40).optional(),
    elevationM: z.number().finite().min(-1000).max(12000).nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
});

const ExtractedLocationHintsSchema = z.object({
    utmCoordinate: z.string().trim().max(160).optional(),
    gpsCoordinate: z.string().trim().max(160).optional(),
    utmZone: z.number().int().min(17).max(20).optional(),
    eastingM: z.number().positive().optional(),
    northingM: z.number().positive().optional(),
    lat: z.number().min(-60).max(-15).optional(),
    lng: z.number().min(-80).max(-65).optional(),
    datum: z.string().trim().max(32).optional(),
    address: z.string().trim().max(260).optional(),
    commune: z.string().trim().max(100).optional(),
    region: z.string().trim().max(100).optional(),
    elevationM: z.number().finite().min(-1000).max(12000).nullable().optional(),
    utmVertices: z.array(UtmVertexHintSchema).max(120).optional(),
    siteSector: z.string().trim().max(160).nullable().optional(),
});

function sanitizeCdvBlock(
    raw: unknown,
    truncatedCollections?: string[]
): Record<string, any> | undefined {
    if (!isPlainObjectRecord(raw)) return undefined;
    const out: Record<string, any> = {};
    assignIfDefined(out, 'cdvIssueDate', sanitizeOptionalDateField(raw.cdvIssueDate));
    assignIfDefined(out, 'conservadorMinas', coerceOptionalString(raw.conservadorMinas, 140));
    assignIfDefined(out, 'siteSector', coerceOptionalString(raw.siteSector, 160));

    if (Array.isArray(raw.concessions)) {
        const concessions: Array<Record<string, any>> = [];
        for (const item of raw.concessions) {
            if (!isPlainObjectRecord(item)) continue;
            const concessionName = coerceOptionalString(item.concessionName ?? item.name, 180);
            if (!concessionName) continue;
            if (concessions.length >= 60) {
                recordTruncatedCollection(truncatedCollections, 'cdv.concessions');
                break;
            }
            const sourcePage = clampPageNumber(item.sourcePage ?? item.evidenceRef?.sourcePage);
            const verbatimExcerpt = coerceOptionalString(
                item.verbatimExcerpt ?? item.evidenceRef?.verbatimExcerpt ?? concessionName,
                600
            );
            const clean: Record<string, any> = {
                concessionName,
                sourcePage,
                evidenceRef: buildEvidenceRef(item.evidenceRef, sourcePage, verbatimExcerpt),
            };
            if (verbatimExcerpt) clean.verbatimExcerpt = verbatimExcerpt;
            assignIfDefined(clean, 'concessionType', normalizeConcessionTypeEnum(item.concessionType));
            assignIfDefined(clean, 'registroTipo', normalizeRegistroTipoEnum(item.registroTipo));
            assignIfDefined(clean, 'fojas', coerceOptionalString(item.fojas, 40));
            assignIfDefined(clean, 'vuelta', coerceBooleanValue(item.vuelta));
            assignIfDefined(clean, 'numero', coerceOptionalString(item.numero, 40));
            assignIfDefined(clean, 'anio', coerceNumberValue(item.anio, { integer: true, min: 1900, max: 2100 }));
            assignIfDefined(
                clean,
                'cantidadPertenencias',
                coerceNumberValue(item.cantidadPertenencias, { integer: true, positive: true, max: 10_000 })
            );
            assignIfDefined(clean, 'surfaceHa', coerceNumberValue(item.surfaceHa, { nonnegative: true }));
            assignIfDefined(clean, 'rolNacionalMinero', coerceOptionalString(item.rolNacionalMinero, 64));
            assignIfDefined(clean, 'registeredOwnerName', coerceOptionalString(item.registeredOwnerName, 180));
            assignIfDefined(clean, 'registeredOwnerTaxId', coerceOptionalString(item.registeredOwnerTaxId, 32));
            assignIfDefined(clean, 'commune', coerceOptionalString(item.commune, 100));
            assignIfDefined(clean, 'region', coerceOptionalString(item.region, 100));
            assignIfDefined(clean, 'siteSector', coerceOptionalString(item.siteSector, 160));
            assignIfDefined(clean, 'crsDatum', normalizeCrsDatumEnum(item.crsDatum));
            concessions.push(clean);
        }
        out.concessions = concessions;
    }

    if (Array.isArray(raw.gravamenes)) {
        const gravamenes: Array<Record<string, any>> = [];
        for (const item of raw.gravamenes) {
            if (!isPlainObjectRecord(item)) continue;
            const kind = coerceOptionalString(item.kind ?? item.tipo, 80) || 'ANOTACION';
            const description = coerceOptionalString(item.description ?? item.detalle, 500);
            if (!description) continue;
            if (gravamenes.length >= 60) {
                recordTruncatedCollection(truncatedCollections, 'cdv.gravamenes');
                break;
            }
            const sourcePage = clampPageNumber(item.sourcePage ?? item.evidenceRef?.sourcePage);
            const verbatimExcerpt = coerceOptionalString(
                item.verbatimExcerpt ?? item.evidenceRef?.verbatimExcerpt ?? description,
                600
            );
            const clean: Record<string, any> = {
                kind,
                description,
                sourcePage,
                evidenceRef: buildEvidenceRef(item.evidenceRef, sourcePage, verbatimExcerpt),
            };
            if (verbatimExcerpt) clean.verbatimExcerpt = verbatimExcerpt;
            assignIfDefined(clean, 'beneficiary', coerceOptionalString(item.beneficiary, 180));
            assignIfDefined(clean, 'fojas', coerceOptionalString(item.fojas, 40));
            assignIfDefined(clean, 'numero', coerceOptionalString(item.numero, 40));
            assignIfDefined(clean, 'anio', coerceNumberValue(item.anio, { integer: true, min: 1900, max: 2100 }));
            assignIfDefined(clean, 'active', coerceBooleanValue(item.active));
            gravamenes.push(clean);
        }
        out.gravamenes = gravamenes;
    }

    if (Array.isArray(raw.utmVertices)) {
        const utmVertices: Array<Record<string, any>> = [];
        for (const item of raw.utmVertices) {
            if (!isPlainObjectRecord(item)) continue;
            const label = coerceOptionalString(item.label ?? item.vertex ?? item.hito, 120) || `V${utmVertices.length + 1}`;
            let rawCoordinate = coerceOptionalString(item.rawCoordinate ?? item.utmCoordinate, 200);
            if (!rawCoordinate) {
                for (const cand of [item.eastingM, item.northingM]) {
                    const s = coerceOptionalString(cand, 160);
                    if (s && /<<UTM_\d+>>/.test(s)) {
                        rawCoordinate = s;
                        break;
                    }
                }
            }
            const eastingM = coerceNumberValue(item.eastingM, { positive: true });
            const northingM = coerceNumberValue(item.northingM, { positive: true });
            if (!rawCoordinate && eastingM === undefined && northingM === undefined) continue;
            if (utmVertices.length >= 120) {
                recordTruncatedCollection(truncatedCollections, 'cdv.utmVertices');
                break;
            }
            const sourcePage = clampPageNumber(item.sourcePage ?? item.evidenceRef?.sourcePage);
            const verbatimExcerpt = coerceOptionalString(
                item.verbatimExcerpt ?? item.evidenceRef?.verbatimExcerpt ?? rawCoordinate,
                600
            );
            const clean: Record<string, any> = {
                label,
                sourcePage,
                evidenceRef: buildEvidenceRef(item.evidenceRef, sourcePage, verbatimExcerpt),
            };
            if (rawCoordinate) clean.rawCoordinate = rawCoordinate;
            if (verbatimExcerpt) clean.verbatimExcerpt = verbatimExcerpt;
            assignIfDefined(clean, 'utmZone', coerceNumberValue(item.utmZone, { integer: true, min: 17, max: 20 }));
            if (eastingM !== undefined) clean.eastingM = eastingM;
            if (northingM !== undefined) clean.northingM = northingM;
            assignIfDefined(clean, 'datum', coerceOptionalString(item.datum, 32));
            utmVertices.push(clean);
        }
        out.utmVertices = utmVertices;
    }

    return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeThirdPartyGrantorsArray(
    raw: unknown,
    truncatedCollections?: string[],
    collectionName: string = 'grantors'
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    const seen = new Set<string>();
    for (const item of raw) {
        let name: string | undefined;
        let taxId: string | undefined;
        let role: string | undefined;
        if (typeof item === 'string') {
            name = coerceOptionalString(item, 180);
        } else if (isPlainObjectRecord(item)) {
            name = coerceOptionalString(
                item.name ?? item.grantorName ?? item.fullName ?? item.nombre,
                180
            );
            taxId = coerceOptionalString(item.taxId ?? item.rut ?? item.grantorTaxId, 32);
            role = coerceOptionalString(item.role ?? item.rol ?? item.calidad, 80);
        }
        if (!name) continue;
        const sig = `${stripAccentsUpper(name)}|${stripAccentsUpper(taxId || '')}`;
        if (seen.has(sig)) continue;
        if (out.length >= 30) {
            recordTruncatedCollection(truncatedCollections, collectionName);
            break;
        }
        seen.add(sig);
        const clean: Record<string, any> = { name };
        if (taxId) clean.taxId = taxId;
        if (role) clean.role = role;
        out.push(clean);
    }
    return out;
}

function sanitizeThirdPartyContractBlock(
    raw: unknown,
    truncatedCollections?: string[]
): Record<string, any> | undefined {
    if (!isPlainObjectRecord(raw)) return undefined;
    const out: Record<string, any> = {};
    const isIndefinite = coerceBooleanValue(raw.isIndefinite);
    assignIfDefined(out, 'contractType', normalizeExploitationTitleTypeEnum(raw.contractType, true));
    assignIfDefined(out, 'customTitleLabel', coerceOptionalString(raw.customTitleLabel, 160));
    assignIfDefined(out, 'grantorName', coerceOptionalString(raw.grantorName, 180));
    assignIfDefined(out, 'grantorTaxId', coerceOptionalString(raw.grantorTaxId, 32));
    if (Array.isArray(raw.grantors)) {
        out.grantors = sanitizeThirdPartyGrantorsArray(
            raw.grantors,
            truncatedCollections,
            'thirdPartyContract.grantors'
        );
    }
    assignIfDefined(out, 'operatorName', coerceOptionalString(raw.operatorName, 180));
    assignIfDefined(out, 'operatorTaxId', coerceOptionalString(raw.operatorTaxId, 32));
    assignIfDefined(out, 'startDate', sanitizeOptionalDateField(raw.startDate));
    assignIfDefined(
        out,
        'endDate',
        sanitizeOptionalDateField(raw.endDate, {
            allowNullWhenIndefinite: true,
            isIndefinite: Boolean(isIndefinite),
        })
    );
    assignIfDefined(out, 'inscriptionDate', sanitizeOptionalDateField(raw.inscriptionDate));
    assignIfDefined(out, 'notificationDate', sanitizeOptionalDateField(raw.notificationDate));
    assignIfDefined(out, 'isIndefinite', isIndefinite);
    assignIfDefined(out, 'relativeTermRule', coerceOptionalString(raw.relativeTermRule, 240));
    assignIfDefined(out, 'renewable', coerceBooleanValue(raw.renewable));
    assignIfDefined(out, 'anchorKind', normalizeTemporalAnchorKindEnum(raw.anchorKind));
    if (Array.isArray(raw.concessionsCovered)) {
        out.concessionsCovered = sanitizeConcessionsCoveredArray(
            raw.concessionsCovered,
            truncatedCollections,
            'thirdPartyContract.concessionsCovered'
        );
    }
    if (Array.isArray(raw.expiryByConcession)) {
        out.expiryByConcession = sanitizeExpiryByConcessionArray(raw.expiryByConcession, truncatedCollections);
    }
    if (Array.isArray(raw.supersedes)) {
        out.supersedes = sanitizeSupersedesArray(raw.supersedes);
    }
    if (Array.isArray(raw.temporalConflicts)) {
        out.temporalConflicts = sanitizeTemporalConflictsArray(raw.temporalConflicts);
    }
    assignIfDefined(out, 'notaryOrRegistryRef', coerceOptionalString(raw.notaryOrRegistryRef, 160));
    assignIfDefined(out, 'repertorioNumber', coerceOptionalString(raw.repertorioNumber, 80));
    assignIfDefined(out, 'notarizationDate', sanitizeOptionalDateField(raw.notarizationDate));
    assignIfDefined(out, 'hipotecasInscribed', coerceBooleanValue(raw.hipotecasInscribed));
    assignIfDefined(out, 'hasCommercialFacultyEnami', coerceBooleanValue(raw.hasCommercialFacultyEnami));
    assignIfDefined(out, 'patentPayerParty', normalizePatentPayerPartyEnum(raw.patentPayerParty));
    assignIfDefined(out, 'executiveSummary', coerceOptionalString(raw.executiveSummary, 4000));
    if (Array.isArray(raw.criticalFacts)) {
        out.criticalFacts = sanitizeDynamicFactsArray(raw.criticalFacts, 160, truncatedCollections, 'thirdPartyContract.criticalFacts');
    }
    if (Array.isArray(raw.privateEconomicFacts)) {
        out.privateEconomicFacts = sanitizeDynamicFactsArray(raw.privateEconomicFacts, 100, truncatedCollections, 'thirdPartyContract.privateEconomicFacts');
    }
    if (Array.isArray(raw.extractedDeadlines)) {
        out.extractedDeadlines = sanitizeExtractedDeadlinesArray(raw.extractedDeadlines, 80, truncatedCollections, 'thirdPartyContract.extractedDeadlines');
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeEnamiAnexoSubtype(val: unknown): EnamiAnexoSubtype | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm === 'QUOTA_EXPANSION' || norm.includes('CUPO') || norm.includes('AMPLIACION')) {
        return 'QUOTA_EXPANSION';
    }
    if (norm === 'TRANSPORTERS' || norm.includes('TRANSPORT')) {
        return 'TRANSPORTERS';
    }
    if (norm === 'TARIFF' || norm.includes('TARIF')) {
        return 'TARIFF';
    }
    if (norm === 'PLANT_ENABLEMENT' || norm.includes('PLANTA') || norm.includes('HABILIT')) {
        return 'PLANT_ENABLEMENT';
    }
    if (norm === 'OTHER' || norm === 'OTRO') {
        return 'OTHER';
    }
    return undefined;
}

function sanitizeEnamiPlantQuotasArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const plantName = coerceOptionalString(item.plantName ?? item.plant ?? item.planta, 160);
        if (!plantName) continue;
        if (out.length >= 60) {
            recordTruncatedCollection(truncatedCollections, 'plantQuotas');
            break;
        }
        const clean: Record<string, any> = { plantName };
        assignIfDefined(clean, 'buyerPower', coerceOptionalString(item.buyerPower ?? item.poderCompra, 160));
        assignIfDefined(
            clean,
            'monthlyTms',
            coerceNumberValue(item.monthlyTms ?? item.cupoTms, { nonnegative: true, max: 1_000_000 })
        );
        assignIfDefined(clean, 'mineralType', coerceOptionalString(item.mineralType ?? item.mineral, 80));
        const sp = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        if (sp !== undefined) clean.sourcePage = sp;
        out.push(clean);
    }
    return out;
}

function normalizeExpiryBasisEnum(val: unknown): ExpiryBasis | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    switch (norm) {
        case 'EXPLICIT_DATE':
        case 'COMPUTED_FROM_USEFUL_LIFE':
        case 'RELATIVE_FROM_NOTIFICATION':
        case 'UNVERIFIED':
        case 'EXPLICITA_RESOLUCION':
        case 'NOTIFICACION':
        case 'INDEFINIDA_CONDICIONADA':
            return norm;
        default:
            return undefined;
    }
}

function normalizeTemporalAnchorKindEnum(val: unknown): TemporalAnchorKind | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm === 'NOTIFICATION' || norm === 'RESOLUTION' || norm === 'INSCRIPTION' || norm === 'SIGNING') {
        return norm;
    }
    return undefined;
}

function sanitizeExpiryByConcessionArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const concessionName = coerceOptionalString(item.concessionName ?? item.name, 180);
        if (!concessionName) continue;
        if (out.length >= 60) {
            recordTruncatedCollection(truncatedCollections, 'expiryByConcession');
            break;
        }
        const clean: Record<string, any> = { concessionName };
        assignIfDefined(clean, 'rolNacionalMinero', coerceOptionalString(item.rolNacionalMinero, 64));
        assignIfDefined(clean, 'surfaceHa', coerceNumberValue(item.surfaceHa, { nonnegative: true, max: 1_000_000 }));
        assignIfDefined(clean, 'expiryDate', sanitizeOptionalDateField(item.expiryDate));
        const sp = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        if (sp !== undefined) clean.sourcePage = sp;
        out.push(clean);
    }
    return out;
}

function sanitizeSupersedesArray(raw: unknown): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const field = coerceOptionalString(item.field, 120);
        if (!field) continue;
        if (out.length >= 120) break;
        const clean: Record<string, any> = {
            field,
            previousValue: item.previousValue,
            newValue: item.newValue,
        };
        assignIfDefined(clean, 'previousDate', sanitizeOptionalDateField(item.previousDate));
        assignIfDefined(clean, 'newDate', sanitizeOptionalDateField(item.newDate));
        const prevSp = coerceNumberValue(item.previousSourcePage, { integer: true, min: 1 });
        if (prevSp !== undefined) clean.previousSourcePage = prevSp;
        const newSp = coerceNumberValue(item.newSourcePage, { integer: true, min: 1 });
        if (newSp !== undefined) clean.newSourcePage = newSp;
        assignIfDefined(clean, 'previousExcerpt', coerceOptionalString(item.previousExcerpt, 800));
        assignIfDefined(clean, 'newExcerpt', coerceOptionalString(item.newExcerpt, 800));
        assignIfDefined(clean, 'reason', coerceOptionalString(item.reason, 240));
        out.push(clean);
    }
    return out;
}

function sanitizeTemporalConflictCandidate(raw: unknown): Record<string, any> | null {
    if (!isPlainObjectRecord(raw)) return null;
    const out: Record<string, any> = {};
    out.value =
        raw.value === null || raw.value === undefined
            ? null
            : coerceOptionalString(raw.value, 500) ?? String(raw.value).slice(0, 500);
    const eff = normalizeIsoDateString(raw.effectiveDate);
    out.effectiveDate = eff ?? null;
    const sp = coerceNumberValue(raw.sourcePage, { integer: true, min: 1 });
    out.sourcePage = sp ?? null;
    const sha = coerceOptionalString(raw.casSha256, 128);
    if (sha) out.casSha256 = sha;
    const excerpt = coerceOptionalString(raw.verbatimExcerpt, 800);
    out.verbatimExcerpt = excerpt ?? null;
    const isAmend = coerceBooleanValue(raw.isAmendment);
    if (isAmend !== undefined) out.isAmendment = isAmend;
    return out;
}

function sanitizeTemporalConflictsArray(raw: unknown): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const field = coerceOptionalString(item.field, 120);
        const reasonRaw = stripAccentsUpper(item.reason);
        const reason =
            reasonRaw === 'UNDATED_AMENDMENT' ||
            reasonRaw === 'DATE_TIE' ||
            reasonRaw === 'INDEFINITE_VS_END_DATE' ||
            reasonRaw === 'VERIFIER_AMBIGUOUS'
                ? reasonRaw
                : 'VERIFIER_AMBIGUOUS';
        const existing = sanitizeTemporalConflictCandidate(item.existing);
        const incoming = sanitizeTemporalConflictCandidate(item.incoming);
        if (!field || !existing || !incoming) continue;
        if (out.length >= 60) break;
        const statusRaw = stripAccentsUpper(item.status);
        out.push({
            field,
            reason,
            existing,
            incoming,
            status: statusRaw === 'RESOLVED' ? 'RESOLVED' : 'OPEN',
        });
    }
    return out;
}

function attachTemporalGraphFields(
    src: Record<string, any>,
    out: Record<string, any>,
    collector?: string[]
): void {
    assignIfDefined(out, 'renewable', coerceBooleanValue(src.renewable));
    assignIfDefined(out, 'anchorKind', normalizeTemporalAnchorKindEnum(src.anchorKind));
    if (Array.isArray(src.expiryByConcession) && src.expiryByConcession.length > 0) {
        out.expiryByConcession = sanitizeExpiryByConcessionArray(src.expiryByConcession, collector);
    }
    if (Array.isArray(src.supersedes) && src.supersedes.length > 0) {
        out.supersedes = sanitizeSupersedesArray(src.supersedes);
    }
    if (Array.isArray(src.temporalConflicts) && src.temporalConflicts.length > 0) {
        out.temporalConflicts = sanitizeTemporalConflictsArray(src.temporalConflicts);
    }
}

function sanitizeInstrumentAmendmentsArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const summary = coerceOptionalString(item.summary ?? item.detail ?? item.detalle, 1000);
        if (!summary) continue;
        if (out.length >= 60) {
            recordTruncatedCollection(truncatedCollections, 'amendments');
            break;
        }
        const clean: Record<string, any> = { summary };
        assignIfDefined(
            clean,
            'resolutionNumber',
            coerceOptionalString(item.resolutionNumber ?? item.resolucion, 120)
        );
        assignIfDefined(clean, 'resolutionDate', sanitizeOptionalDateField(item.resolutionDate));
        assignIfDefined(clean, 'newExpiryDate', sanitizeOptionalDateField(item.newExpiryDate));
        assignIfDefined(
            clean,
            'newMonthlyTpm',
            coerceNumberValue(item.newMonthlyTpm, { nonnegative: true, max: 10_000_000 })
        );
        const sp = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        if (sp !== undefined) clean.sourcePage = sp;
        out.push(clean);
    }
    return out;
}

function sanitizeInstrumentExtensionsArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const label = coerceOptionalString(item.label ?? item.title ?? item.nombre, 240);
        if (!label) continue;
        if (out.length >= 60) {
            recordTruncatedCollection(truncatedCollections, 'extensions');
            break;
        }
        const clean: Record<string, any> = { label };
        assignIfDefined(
            clean,
            'extendedUntilDate',
            sanitizeOptionalDateField(item.extendedUntilDate ?? item.untilDate)
        );
        assignIfDefined(clean, 'resolutionNumber', coerceOptionalString(item.resolutionNumber, 120));
        const sp = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        if (sp !== undefined) clean.sourcePage = sp;
        out.push(clean);
    }
    return out;
}

function normalizeDynamicSectionKind(val: unknown): z.infer<typeof DynamicSectionKindSchema> {
    const norm = stripAccentsUpper(val);
    switch (norm) {
        case 'SCOPE':
        case 'VOLUME':
        case 'QUALITY_SPECS':
        case 'DELIVERY':
        case 'SAMPLING':
        case 'PRICING':
        case 'OBLIGATIONS':
        case 'PENALTIES':
        case 'GUARANTEES':
        case 'TERMINATION':
        case 'OTHER':
            return norm;
        default:
            if (norm.includes('PRECIO') || norm.includes('TARIF') || norm.includes('PAGO')) return 'PRICING';
            if (norm.includes('VOLUM') || norm.includes('CUPO') || norm.includes('TONEL')) return 'VOLUME';
            if (norm.includes('CALIDAD') || norm.includes('LEY') || norm.includes('IMPUREZ')) return 'QUALITY_SPECS';
            if (norm.includes('ENTREG') || norm.includes('LOGIST')) return 'DELIVERY';
            if (norm.includes('MUESTR') || norm.includes('PESAJE') || norm.includes('DIRIM')) return 'SAMPLING';
            if (norm.includes('OBLIG')) return 'OBLIGATIONS';
            if (norm.includes('PENAL') || norm.includes('MULTA')) return 'PENALTIES';
            if (norm.includes('GARANT')) return 'GUARANTEES';
            if (norm.includes('TERMIN') || norm.includes('VIGENC')) return 'TERMINATION';
            if (norm.includes('OBJET') || norm.includes('ALCANC')) return 'SCOPE';
            return 'OTHER';
    }
}

function normalizeContractObligationParty(
    val: unknown
): z.infer<typeof ContractObligationPartySchema> | undefined {
    const norm = stripAccentsUpper(val);
    if (!norm) return undefined;
    if (norm === 'SELLER' || norm.includes('VENDEDOR') || norm.includes('PRODUCTOR')) return 'SELLER';
    if (norm === 'BUYER' || norm.includes('COMPRADOR') || norm.includes('PLANTA')) return 'BUYER';
    if (norm === 'BOTH' || norm.includes('AMBAS') || norm.includes('MUTU')) return 'BOTH';
    if (norm === 'OTHER' || norm.includes('OTR')) return 'OTHER';
    return undefined;
}

function normalizeStrictObligationParty(
    val: unknown
): z.infer<typeof DynamicContractObligationPartySchema> {
    const mapped = normalizeContractObligationParty(val);
    if (mapped === 'SELLER' || mapped === 'BUYER' || mapped === 'BOTH') return mapped;
    return 'BOTH';
}

function sanitizeEffectiveDatesBlock(raw: unknown): Record<string, any> | undefined {
    if (!isPlainObjectRecord(raw)) return undefined;
    const out: Record<string, any> = {};
    assignIfDefined(out, 'signedAt', sanitizeOptionalDateField(raw.signedAt));
    assignIfDefined(out, 'startsAt', sanitizeOptionalDateField(raw.startsAt));
    assignIfDefined(out, 'endsAt', sanitizeOptionalDateField(raw.endsAt));
    assignIfDefined(out, 'renewalClause', coerceOptionalString(raw.renewalClause, 500));
    return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeDynamicSectionsArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (!isPlainObjectRecord(item)) continue;
        const heading = coerceOptionalString(item.heading ?? item.title ?? item.titulo, 240);
        if (!heading) continue;
        if (out.length >= 60) {
            recordTruncatedCollection(truncatedCollections, 'dynamicSections');
            break;
        }
        const sectionId =
            coerceOptionalString(item.sectionId, 120) ||
            `sec_${i + 1}_${stripAccentsUpper(heading).replace(/[^A-Z0-9]+/g, '_').slice(0, 48)}`;
        const kind = normalizeDynamicSectionKind(item.kind);
        const isPrivateEconomic = isPrivateEconomicSection({
            heading,
            kind,
            isPrivateEconomic: coerceBooleanValue(item.isPrivateEconomic) ?? false,
        });
        const items = sanitizeDynamicFactsArray(item.items ?? item.facts, 200, truncatedCollections, 'dynamicSections.items');
        let evidenceRef: Record<string, any> | undefined;
        if (isPlainObjectRecord(item.evidenceRef)) {
            const ev: Record<string, any> = {};
            const sp = coerceNumberValue(item.evidenceRef.sourcePage, { integer: true, min: 1 });
            if (sp !== undefined) ev.sourcePage = sp;
            assignIfDefined(ev, 'verbatimExcerpt', coerceOptionalString(item.evidenceRef.verbatimExcerpt, 800));
            if (Object.keys(ev).length > 0) evidenceRef = ev;
        }
        out.push({
            sectionId,
            heading,
            kind,
            isPrivateEconomic,
            items,
            ...(evidenceRef ? { evidenceRef } : {}),
        });
    }
    return out;
}

function sanitizeKeyClausesArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const title = coerceOptionalString(item.title ?? item.titulo, 240);
        const summary = coerceOptionalString(item.summary ?? item.resumen, 2000);
        if (!title || !summary) continue;
        if (out.length >= 100) {
            recordTruncatedCollection(truncatedCollections, 'keyClauses');
            break;
        }
        const explicitPriv = coerceBooleanValue(item.isPrivateEconomic) ?? false;
        const isPrivateEconomic = explicitPriv || isPrivateEconomicText(`${title} ${summary}`);
        const clean: Record<string, any> = { title, summary, isPrivateEconomic };
        assignIfDefined(clean, 'clauseNumber', coerceOptionalString(item.clauseNumber, 64));
        assignIfDefined(clean, 'obligationParty', normalizeContractObligationParty(item.obligationParty));
        const sp = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        if (sp !== undefined) clean.sourcePage = sp;
        assignIfDefined(clean, 'verbatimExcerpt', coerceOptionalString(item.verbatimExcerpt, 800));
        out.push(clean);
    }
    return out;
}

function sanitizeFinancialTermsArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const label = coerceOptionalString(item.label, 200);
        const value = coerceOptionalString(item.value, 600);
        if (!label || !value) continue;
        if (out.length >= 100) {
            recordTruncatedCollection(truncatedCollections, 'financialTerms');
            break;
        }
        const clean: Record<string, any> = { label, value };
        assignIfDefined(clean, 'unit', coerceOptionalString(item.unit, 64));
        assignIfDefined(clean, 'notes', coerceOptionalString(item.notes, 1000));
        const sp = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        if (sp !== undefined) clean.sourcePage = sp;
        assignIfDefined(clean, 'verbatimExcerpt', coerceOptionalString(item.verbatimExcerpt, 800));
        out.push(clean);
    }
    return out;
}

function sanitizeContractTablesArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const title = coerceOptionalString(item.title ?? item.titulo, 240);
        if (!title) continue;
        if (out.length >= 40) {
            recordTruncatedCollection(truncatedCollections, 'tables');
            break;
        }
        const headers = sanitizeStringArray(item.headers, 30, 160, truncatedCollections, 'tables.headers');
        const rows: string[][] = [];
        if (Array.isArray(item.rows)) {
            for (const row of item.rows) {
                if (!Array.isArray(row)) continue;
                if (rows.length >= 200) {
                    recordTruncatedCollection(truncatedCollections, 'tables.rows');
                    break;
                }
                const cleanRow = row
                    .slice(0, 30)
                    .map((cell) => coerceOptionalString(cell, 400) ?? '');
                rows.push(cleanRow);
            }
        }
        const explicitPriv = coerceBooleanValue(item.isPrivateEconomic) ?? false;
        const isPrivateEconomic =
            explicitPriv || isPrivateEconomicText(`${title} ${headers.join(' ')}`);
        const clean: Record<string, any> = { title, headers, rows, isPrivateEconomic };
        const sp = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        if (sp !== undefined) clean.sourcePage = sp;
        out.push(clean);
    }
    return out;
}

function sanitizeDeliverablesArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const label = coerceOptionalString(item.label, 200);
        const detail = coerceOptionalString(item.detail ?? item.detalle, 1000);
        if (!label || !detail) continue;
        if (out.length >= 80) {
            recordTruncatedCollection(truncatedCollections, 'deliverables');
            break;
        }
        const clean: Record<string, any> = { label, detail };
        assignIfDefined(clean, 'frequency', coerceOptionalString(item.frequency, 120));
        const sp = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        if (sp !== undefined) clean.sourcePage = sp;
        out.push(clean);
    }
    return out;
}

function sanitizeObligationsArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const summary = coerceOptionalString(item.summary ?? item.resumen, 1200);
        if (!summary) continue;
        if (out.length >= 100) {
            recordTruncatedCollection(truncatedCollections, 'obligations');
            break;
        }
        const clean: Record<string, any> = {
            party: normalizeStrictObligationParty(item.party),
            summary,
        };
        const sp = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        if (sp !== undefined) clean.sourcePage = sp;
        out.push(clean);
    }
    return out;
}

function sanitizePenaltiesArray(
    raw: unknown,
    truncatedCollections?: string[]
): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    const out: Array<Record<string, any>> = [];
    for (const item of raw) {
        if (!isPlainObjectRecord(item)) continue;
        const trigger = coerceOptionalString(item.trigger ?? item.causal, 500);
        const consequence = coerceOptionalString(item.consequence ?? item.consecuencia, 1000);
        if (!trigger || !consequence) continue;
        if (out.length >= 80) {
            recordTruncatedCollection(truncatedCollections, 'penalties');
            break;
        }
        const explicitPriv = coerceBooleanValue(item.isPrivateEconomic) ?? false;
        const isPrivateEconomic = explicitPriv || isPrivateEconomicText(`${trigger} ${consequence}`);
        const clean: Record<string, any> = { trigger, consequence, isPrivateEconomic };
        const sp = coerceNumberValue(item.sourcePage, { integer: true, min: 1 });
        if (sp !== undefined) clean.sourcePage = sp;
        out.push(clean);
    }
    return out;
}

function sanitizeEnamiPadronBlock(
    raw: unknown,
    truncatedCollections?: string[]
): Record<string, any> | undefined {
    if (!isPlainObjectRecord(raw)) return undefined;
    const out: Record<string, any> = {};
    assignIfDefined(out, 'enrolled', coerceBooleanValue(raw.enrolled));
    assignIfDefined(out, 'padronNumber', coerceOptionalString(raw.padronNumber, 80));
    assignIfDefined(out, 'issueDate', sanitizeOptionalDateField(raw.issueDate));
    assignIfDefined(out, 'expiryDate', sanitizeOptionalDateField(raw.expiryDate));
    assignIfDefined(
        out,
        'authorizedMonthlyTms',
        coerceNumberValue(raw.authorizedMonthlyTms, { nonnegative: true, max: 1_000_000 })
    );
    if (Array.isArray(raw.enabledPlants)) {
        out.enabledPlants = sanitizeStringArray(raw.enabledPlants, 40, 120, truncatedCollections, 'enamiPadron.enabledPlants');
    }
    if (Array.isArray(raw.authorizedMinerals)) {
        out.authorizedMinerals = sanitizeStringArray(raw.authorizedMinerals, 20, 80, truncatedCollections, 'enamiPadron.authorizedMinerals');
    }
    assignIfDefined(out, 'modality', normalizeEnamiModalityEnum(raw.modality));
    assignIfDefined(out, 'corporateGoodStandingDate', sanitizeOptionalDateField(raw.corporateGoodStandingDate));
    assignIfDefined(out, 'legalRepPowersExpiryDate', sanitizeOptionalDateField(raw.legalRepPowersExpiryDate));
    assignIfDefined(out, 'coordsCertPre1983Attached', coerceBooleanValue(raw.coordsCertPre1983Attached));
    if (Array.isArray(raw.authorizedTransporters)) {
        out.authorizedTransporters = sanitizeStringArray(raw.authorizedTransporters, 50, 160, truncatedCollections, 'enamiPadron.authorizedTransporters');
    }
    assignIfDefined(out, 'kairosRef', coerceOptionalString(raw.kairosRef, 120));
    if (Array.isArray(raw.plantQuotas)) {
        out.plantQuotas = sanitizeEnamiPlantQuotasArray(raw.plantQuotas, truncatedCollections);
    }
    assignIfDefined(out, 'tariffScheduleRef', coerceOptionalString(raw.tariffScheduleRef, 160));
    assignIfDefined(out, 'contractNumber', coerceOptionalString(raw.contractNumber, 120));
    assignIfDefined(out, 'effectiveFrom', sanitizeOptionalDateField(raw.effectiveFrom));
    assignIfDefined(out, 'effectiveTo', sanitizeOptionalDateField(raw.effectiveTo));
    assignIfDefined(out, 'renewalRule', coerceOptionalString(raw.renewalRule, 320));
    assignIfDefined(out, 'anexoSubtype', normalizeEnamiAnexoSubtype(raw.anexoSubtype));
    return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeStructuredProposalRecord(
    raw: unknown,
    truncatedCollections?: string[]
): Record<string, any> {
    if (!isPlainObjectRecord(raw)) return {};
    const out: Record<string, any> = {};

    if (isPlainObjectRecord(raw.kyc)) {
        const k = raw.kyc;
        const cleanKyc: Record<string, any> = {};
        assignIfDefined(cleanKyc, 'legalName', coerceOptionalString(k.legalName));
        assignIfDefined(cleanKyc, 'taxId', coerceOptionalString(k.taxId));
        if (Array.isArray(k.siiActivityCodes)) {
            const codes = sanitizeStringArray(k.siiActivityCodes, 40, 24);
            if (codes.length > 0) cleanKyc.siiActivityCodes = codes;
        }
        assignIfDefined(cleanKyc, 'legalAddressStreet', coerceOptionalString(k.legalAddressStreet));
        assignIfDefined(cleanKyc, 'legalAddressCommune', coerceOptionalString(k.legalAddressCommune));
        assignIfDefined(cleanKyc, 'legalAddressRegion', coerceOptionalString(k.legalAddressRegion));
        assignIfDefined(cleanKyc, 'repFullName', coerceOptionalString(k.repFullName));
        assignIfDefined(cleanKyc, 'repTaxId', coerceOptionalString(k.repTaxId));
        assignIfDefined(cleanKyc, 'powerRegistryType', normalizePowerRegistryTypeEnum(k.powerRegistryType));
        assignIfDefined(cleanKyc, 'cveOrFolio', coerceOptionalString(k.cveOrFolio));
        assignIfDefined(cleanKyc, 'powerIssueDate', sanitizeOptionalDateField(k.powerIssueDate));
        if (Object.keys(cleanKyc).length > 0) out.kyc = cleanKyc;
    }

    if (isPlainObjectRecord(raw.tenure)) {
        const t = raw.tenure;
        const cleanTenure: Record<string, any> = {};
        const isIndefinite = coerceBooleanValue(t.isIndefinite);
        assignIfDefined(cleanTenure, 'conservadorMinas', coerceOptionalString(t.conservadorMinas));
        assignIfDefined(cleanTenure, 'registroTipo', normalizeRegistroTipoEnum(t.registroTipo));
        assignIfDefined(cleanTenure, 'fojas', coerceOptionalString(t.fojas));
        assignIfDefined(cleanTenure, 'vuelta', coerceBooleanValue(t.vuelta));
        assignIfDefined(cleanTenure, 'numero', coerceOptionalString(t.numero));
        assignIfDefined(cleanTenure, 'anio', coerceNumberValue(t.anio, { integer: true, positive: true }));
        assignIfDefined(cleanTenure, 'concessionName', coerceOptionalString(t.concessionName));
        assignIfDefined(
            cleanTenure,
            'cantidadPertenencias',
            coerceNumberValue(t.cantidadPertenencias, { integer: true, positive: true })
        );
        assignIfDefined(cleanTenure, 'concessionType', normalizeConcessionTypeEnum(t.concessionType));
        assignIfDefined(cleanTenure, 'commune', coerceOptionalString(t.commune));
        assignIfDefined(cleanTenure, 'region', coerceOptionalString(t.region));
        assignIfDefined(cleanTenure, 'siteSector', coerceOptionalString(t.siteSector, 160));
        assignIfDefined(cleanTenure, 'surfaceHa', coerceNumberValue(t.surfaceHa, { positive: true }));
        assignIfDefined(cleanTenure, 'rolNacionalMinero', coerceOptionalString(t.rolNacionalMinero));
        assignIfDefined(cleanTenure, 'crsDatum', normalizeCrsDatumEnum(t.crsDatum));
        assignIfDefined(cleanTenure, 'registeredOwnerName', coerceOptionalString(t.registeredOwnerName));
        assignIfDefined(cleanTenure, 'registeredOwnerTaxId', coerceOptionalString(t.registeredOwnerTaxId));
        assignIfDefined(cleanTenure, 'cdvIssueDate', sanitizeOptionalDateField(t.cdvIssueDate));
        assignIfDefined(
            cleanTenure,
            'exploitationTitleType',
            normalizeExploitationTitleTypeEnum(t.exploitationTitleType, false)
        );
        assignIfDefined(cleanTenure, 'customTitleLabel', coerceOptionalString(t.customTitleLabel));
        assignIfDefined(cleanTenure, 'thirdPartyGrantorName', coerceOptionalString(t.thirdPartyGrantorName));
        assignIfDefined(cleanTenure, 'thirdPartyGrantorTaxId', coerceOptionalString(t.thirdPartyGrantorTaxId));
        assignIfDefined(cleanTenure, 'thirdPartyStartDate', sanitizeOptionalDateField(t.thirdPartyStartDate));
        assignIfDefined(
            cleanTenure,
            'thirdPartyEndDate',
            sanitizeOptionalDateField(t.thirdPartyEndDate, {
                allowNullWhenIndefinite: true,
                isIndefinite: Boolean(isIndefinite),
            })
        );
        assignIfDefined(cleanTenure, 'isIndefinite', isIndefinite);
        assignIfDefined(cleanTenure, 'notaryOrRegistryRef', coerceOptionalString(t.notaryOrRegistryRef));
        assignIfDefined(cleanTenure, 'repertorioNumber', coerceOptionalString(t.repertorioNumber));
        assignIfDefined(cleanTenure, 'notarizationDate', sanitizeOptionalDateField(t.notarizationDate));
        assignIfDefined(cleanTenure, 'hipotecasInscribed', coerceBooleanValue(t.hipotecasInscribed));
        assignIfDefined(cleanTenure, 'hasCommercialFacultyEnami', coerceBooleanValue(t.hasCommercialFacultyEnami));
        assignIfDefined(cleanTenure, 'patentPayerParty', normalizePatentPayerPartyEnum(t.patentPayerParty));
        if (Object.keys(cleanTenure).length > 0) out.tenure = cleanTenure;
    }

    if (isPlainObjectRecord(raw.sernageomin)) {
        const s = raw.sernageomin;
        const cleanSern: Record<string, any> = {};
        assignIfDefined(cleanSern, 'regulatoryStage', normalizeRegulatoryStageEnum(s.regulatoryStage, true));
        assignIfDefined(cleanSern, 'regulatorySubRegime', coerceOptionalString(s.regulatorySubRegime));
        assignIfDefined(cleanSern, 'originalDocumentTitle', coerceOptionalString(s.originalDocumentTitle));
        assignIfDefined(cleanSern, 'resolutionNumber', coerceOptionalString(s.resolutionNumber));
        assignIfDefined(cleanSern, 'resolutionDate', sanitizeOptionalDateField(s.resolutionDate));
        assignIfDefined(cleanSern, 'expiryDate', sanitizeOptionalDateField(s.expiryDate));
        assignIfDefined(
            cleanSern,
            'authorizedMonthlyTpm',
            coerceNumberValue(s.authorizedMonthlyTpm, { nonnegative: true })
        );
        assignIfDefined(cleanSern, 'usefulLifeYears', coerceNumberValue(s.usefulLifeYears, { nonnegative: true }));
        assignIfDefined(cleanSern, 'extractionMethod', coerceOptionalString(s.extractionMethod));
        assignIfDefined(cleanSern, 'art21NoticeDate', sanitizeOptionalDateField(s.art21NoticeDate));
        assignIfDefined(cleanSern, 'closurePlanResolution', coerceOptionalString(s.closurePlanResolution));
        assignIfDefined(
            cleanSern,
            'closurePlanResolutionDate',
            sanitizeOptionalDateField(s.closurePlanResolutionDate)
        );
        assignIfDefined(
            cleanSern,
            'closurePlanExpiryDate',
            sanitizeOptionalDateField(s.closurePlanExpiryDate)
        );
        assignIfDefined(
            cleanSern,
            'closurePlanUsefulLifeYears',
            coerceNumberValue(s.closurePlanUsefulLifeYears, { nonnegative: true, max: 200 })
        );
        assignIfDefined(cleanSern, 'closurePlanType', normalizeClosurePlanTypeEnum(s.closurePlanType));
        assignIfDefined(cleanSern, 'rcaNumber', coerceOptionalString(s.rcaNumber));
        assignIfDefined(cleanSern, 'siteCommuneDeclared', coerceOptionalString(s.siteCommuneDeclared, 100));
        assignIfDefined(cleanSern, 'contractConditionNote', coerceOptionalString(s.contractConditionNote, 400));
        if (Object.keys(cleanSern).length > 0) out.sernageomin = cleanSern;
    }

    if (isPlainObjectRecord(raw.tgrPatent)) {
        const p = raw.tgrPatent;
        const cleanPatent: Record<string, any> = {};

        const subtypeNorm = stripAccentsUpper(p.documentSubtype);
        if (subtypeNorm === 'CERTIFICADO_PAGO' || subtypeNorm.includes('CERTIFICADO')) {
            cleanPatent.documentSubtype = 'CERTIFICADO_PAGO';
        } else if (
            subtypeNorm === 'COMPROBANTE_TRANSACCION' ||
            subtypeNorm.includes('COMPROBANTE') ||
            subtypeNorm.includes('TRANSACCION')
        ) {
            cleanPatent.documentSubtype = 'COMPROBANTE_TRANSACCION';
        }

        const dueDate = sanitizeOptionalDateField(p.dueDate);
        const paymentDate = sanitizeOptionalDateField(p.paymentDate);
        let periodStartDate = sanitizeOptionalDateField(p.periodStartDate);
        let periodEndDate = sanitizeOptionalDateField(p.periodEndDate);

        const rawYears = Array.isArray(p.paidYears)
            ? p.paidYears
                  .map((y: unknown) => coerceNumberValue(y, { integer: true, min: 2000, max: 2100 }))
                  .filter((y: number | undefined): y is number => y !== undefined)
            : [];
        const rawLatestPaidYear = coerceNumberValue(p.latestPaidYear, {
            integer: true,
            min: 2000,
            max: 2100,
        });

        // No pre-congelar `latestPaidYear` antes del enriquecimiento determinista (`enrichTgrPatentFromRawText`)
        // cuando falta el valor crudo o contradice un vencimiento/período tributario real (ej. año de fecha de impresión).
        let latestPaidYear: number | undefined = rawLatestPaidYear;
        let droppedSuspiciousPrintYear = false;
        if (latestPaidYear !== undefined) {
            const periodStartYear =
                periodStartDate && /^\d{4}-03-01$/.test(periodStartDate)
                    ? Number(periodStartDate.slice(0, 4))
                    : undefined;
            const dueMarchYear =
                dueDate && /^\d{4}-03-(?:2\d|3[01])$/.test(dueDate)
                    ? Number(dueDate.slice(0, 4))
                    : undefined;
            const authoritativeTaxYear = periodStartYear ?? dueMarchYear;
            if (
                authoritativeTaxYear !== undefined &&
                latestPaidYear !== authoritativeTaxYear &&
                rawYears.length <= 1
            ) {
                latestPaidYear = undefined;
                droppedSuspiciousPrintYear = true;
            }
        }

        const yearsSet = new Set<number>(
            droppedSuspiciousPrintYear && rawYears.length === 1 && rawYears[0] === rawLatestPaidYear
                ? []
                : rawYears
        );
        if (latestPaidYear !== undefined) {
            yearsSet.add(latestPaidYear);
        }
        const sortedYears = Array.from(yearsSet).sort((a, b) => a - b);
        if (sortedYears.length > 0) {
            cleanPatent.paidYears = sortedYears;
        }
        if (latestPaidYear !== undefined) {
            cleanPatent.latestPaidYear = latestPaidYear;
            if (!periodEndDate) {
                periodEndDate = computeLeapAwareYearEndFebDate(latestPaidYear + 1);
            }
            if (!periodStartDate) {
                periodStartDate = `${latestPaidYear}-03-01`;
            }
        }

        const cleanFolioRaw = coerceOptionalString(p.folioNumber, 80);
        const cleanFolio =
            cleanFolioRaw && /^\d{1,3}(\.\d{3})+$/.test(cleanFolioRaw)
                ? cleanFolioRaw.replace(/\./g, '')
                : cleanFolioRaw;

        assignIfDefined(cleanPatent, 'certificateNumber', coerceOptionalString(p.certificateNumber, 64));
        assignIfDefined(cleanPatent, 'payerName', coerceOptionalString(p.payerName, 200));
        assignIfDefined(cleanPatent, 'ownerName', coerceOptionalString(p.ownerName, 180));
        assignIfDefined(cleanPatent, 'ownerTaxId', coerceOptionalString(p.ownerTaxId, 32));
        assignIfDefined(cleanPatent, 'rolNacionalMinero', coerceOptionalString(p.rolNacionalMinero, 64));
        assignIfDefined(cleanPatent, 'concessionName', coerceOptionalString(p.concessionName, 180));
        assignIfDefined(cleanPatent, 'concessionType', normalizeConcessionTypeEnum(p.concessionType));
        assignIfDefined(
            cleanPatent,
            'cantidadPertenencias',
            coerceNumberValue(p.cantidadPertenencias, { integer: true, positive: true, max: 10_000 })
        );
        assignIfDefined(cleanPatent, 'surfaceHa', coerceNumberValue(p.surfaceHa, { nonnegative: true }));
        assignIfDefined(cleanPatent, 'ubicacionPertenencia', coerceOptionalString(p.ubicacionPertenencia, 240));
        assignIfDefined(cleanPatent, 'commune', coerceOptionalString(p.commune, 100));
        assignIfDefined(cleanPatent, 'region', coerceOptionalString(p.region, 100));
        assignIfDefined(cleanPatent, 'regProvComunaCode', coerceOptionalString(p.regProvComunaCode, 24));
        assignIfDefined(cleanPatent, 'registroTipo', normalizeRegistroTipoEnum(p.registroTipo));
        assignIfDefined(cleanPatent, 'fojas', coerceOptionalString(p.fojas, 32));
        assignIfDefined(cleanPatent, 'numero', coerceOptionalString(p.numero, 32));
        assignIfDefined(cleanPatent, 'anio', coerceNumberValue(p.anio, { integer: true, min: 1900, max: 2100 }));
        assignIfDefined(cleanPatent, 'conservadorComuna', coerceOptionalString(p.conservadorComuna, 120));
        assignIfDefined(cleanPatent, 'folioNumber', cleanFolio);
        assignIfDefined(cleanPatent, 'dueDate', dueDate);
        assignIfDefined(cleanPatent, 'periodStartDate', periodStartDate);
        assignIfDefined(cleanPatent, 'periodEndDate', periodEndDate);
        assignIfDefined(cleanPatent, 'paymentDate', paymentDate);
        assignIfDefined(cleanPatent, 'tasaAnual', coerceOptionalString(p.tasaAnual, 64));
        assignIfDefined(
            cleanPatent,
            'valorUtm',
            coerceNumberValue(p.valorUtm, { nonnegative: true, max: 1_000_000 })
        );
        assignIfDefined(
            cleanPatent,
            'valorUtmMesPago',
            coerceNumberValue(stripCurrencySymbolsForNumeric(p.valorUtmMesPago), {
                nonnegative: true,
                max: 10_000_000,
            })
        );
        assignIfDefined(
            cleanPatent,
            'totalPagadoClp',
            coerceNumberValue(stripCurrencySymbolsForNumeric(p.totalPagadoClp), {
                nonnegative: true,
                max: 100_000_000_000,
            })
        );
        assignIfDefined(
            cleanPatent,
            'sancionArt149Clp',
            coerceNumberValue(stripCurrencySymbolsForNumeric(p.sancionArt149Clp), {
                nonnegative: true,
                max: 100_000_000_000,
            })
        );
        assignIfDefined(cleanPatent, 'reducedBenefit', coerceBooleanValue(p.reducedBenefit));
        assignIfDefined(cleanPatent, 'latePaymentWithSurcharge', coerceBooleanValue(p.latePaymentWithSurcharge));
        assignIfDefined(cleanPatent, 'bankInstitution', coerceOptionalString(p.bankInstitution, 120));
        assignIfDefined(cleanPatent, 'transactionId', coerceOptionalString(p.transactionId, 80));
        assignIfDefined(cleanPatent, 'currency', coerceOptionalString(p.currency, 16));

        if (Object.keys(cleanPatent).length > 0) out.tgrPatent = cleanPatent;
    }

    const cdvBlock = sanitizeCdvBlock(raw.cdv, truncatedCollections);
    if (cdvBlock) out.cdv = cdvBlock;

    const tpBlock = sanitizeThirdPartyContractBlock(raw.thirdPartyContract, truncatedCollections);
    if (tpBlock) out.thirdPartyContract = tpBlock;

    const enamiBlock = sanitizeEnamiPadronBlock(raw.enamiPadron, truncatedCollections);
    if (enamiBlock) out.enamiPadron = enamiBlock;

    return out;
}

/**
 * Sanitiza respuestas crudas de Gemini sobre PDFs chilenos antes de validarlas con Zod:
 * desenvuelve wrappers array raíz `[{...}]`, limpia `null`/`""` en opcionales,
 * coerce números chilenos (`"120,5"`, `"1.500"`, `"12.5"`), booleanos en español (`"sí"`, `"vuelta"`),
 * enums tolerantes y registra cualquier truncamiento de colección en `truncatedCollections[]`.
 */
export function sanitizeMiningExtractionRawPayload(
    raw: unknown,
    mode: MiningExtractionSanitizeMode,
    truncatedCollections?: string[]
): Record<string, any> {
    const src = unwrapRawExtractionRoot(raw);
    const out: Record<string, any> = {};
    const collector = truncatedCollections ?? [];

    assignIfDefined(out, 'summaryTitle', coerceOptionalString(src.summaryTitle, 220));
    assignIfDefined(out, 'executiveSummary', coerceOptionalString(src.executiveSummary, 4000));
    assignIfDefined(out, 'ocrTranscript', coerceOptionalString(src.ocrTranscript, 30_000));

    if (mode === 'LEGAL_REGULATORY_KYC') {
        out.proposedFields = sanitizeProposedFieldsArray(src.proposedFields, collector, 'proposedFields');
        out.additionalFacts = sanitizeDynamicFactsArray(src.additionalFacts, 120, collector, 'additionalFacts');
        out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 50, collector, 'extractedDeadlines');
        assignIfDefined(out, 'locationHints', sanitizeLocationHintsRecord(src.locationHints, collector));
        out.structuredProposal = sanitizeStructuredProposalRecord(src.structuredProposal, collector);
        attachTemporalGraphFields(src, out, collector);
        if (collector.length > 0) out.truncatedCollections = Array.from(new Set(collector));
        return out;
    }

    if (mode === 'HYBRID_THIRD_PARTY_CONTRACT') {
        const isIndefinite = coerceBooleanValue(src.isIndefinite);
        assignIfDefined(out, 'contractType', normalizeExploitationTitleTypeEnum(src.contractType, true));
        assignIfDefined(out, 'customTitleLabel', coerceOptionalString(src.customTitleLabel, 160));
        assignIfDefined(out, 'grantorName', coerceOptionalString(src.grantorName, 180));
        assignIfDefined(out, 'grantorTaxId', coerceOptionalString(src.grantorTaxId, 32));
        out.grantors = sanitizeThirdPartyGrantorsArray(src.grantors, collector, 'grantors');
        assignIfDefined(out, 'operatorName', coerceOptionalString(src.operatorName, 180));
        assignIfDefined(out, 'operatorTaxId', coerceOptionalString(src.operatorTaxId, 32));
        assignIfDefined(out, 'startDate', sanitizeOptionalDateField(src.startDate));
        assignIfDefined(
            out,
            'endDate',
            sanitizeOptionalDateField(src.endDate, {
                allowNullWhenIndefinite: true,
                isIndefinite: Boolean(isIndefinite),
            })
        );
        assignIfDefined(out, 'inscriptionDate', sanitizeOptionalDateField(src.inscriptionDate));
        assignIfDefined(out, 'notificationDate', sanitizeOptionalDateField(src.notificationDate));
        assignIfDefined(out, 'isIndefinite', isIndefinite);
        assignIfDefined(out, 'relativeTermRule', coerceOptionalString(src.relativeTermRule, 240));
        out.concessionsCovered = sanitizeConcessionsCoveredArray(
            src.concessionsCovered,
            collector,
            'concessionsCovered'
        );
        assignIfDefined(out, 'notaryOrRegistryRef', coerceOptionalString(src.notaryOrRegistryRef, 160));
        assignIfDefined(out, 'repertorioNumber', coerceOptionalString(src.repertorioNumber, 80));
        assignIfDefined(out, 'notarizationDate', sanitizeOptionalDateField(src.notarizationDate));
        assignIfDefined(out, 'hipotecasInscribed', coerceBooleanValue(src.hipotecasInscribed));
        assignIfDefined(out, 'hasCommercialFacultyEnami', coerceBooleanValue(src.hasCommercialFacultyEnami));
        assignIfDefined(out, 'patentPayerParty', normalizePatentPayerPartyEnum(src.patentPayerParty));
        out.criticalFacts = sanitizeDynamicFactsArray(src.criticalFacts, 160, collector, 'criticalFacts');
        out.privateEconomicFacts = sanitizeDynamicFactsArray(src.privateEconomicFacts, 100, collector, 'privateEconomicFacts');
        out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 80, collector, 'extractedDeadlines');
        assignIfDefined(out, 'locationHints', sanitizeLocationHintsRecord(src.locationHints, collector));
        attachTemporalGraphFields(src, out, collector);
        if (collector.length > 0) out.truncatedCollections = Array.from(new Set(collector));
        return out;
    }

    if (mode === 'HYBRID_SERNAGEOMIN_INSTRUMENT') {
        assignIfDefined(out, 'instrumentCategory', normalizeInstrumentCategoryEnum(src.instrumentCategory));
        assignIfDefined(out, 'regulatoryStage', normalizeRegulatoryStageEnum(src.regulatoryStage, false));
        assignIfDefined(out, 'regulatorySubRegime', coerceOptionalString(src.regulatorySubRegime, 160));
        assignIfDefined(out, 'originalDocumentTitle', coerceOptionalString(src.originalDocumentTitle, 240));
        assignIfDefined(out, 'projectCode', coerceOptionalString(src.projectCode, 40));
        assignIfDefined(out, 'rolNacionalMinero', coerceOptionalString(src.rolNacionalMinero, 64));
        assignIfDefined(out, 'surfaceHa', coerceNumberValue(src.surfaceHa, { nonnegative: true, max: 1_000_000 }));
        assignIfDefined(
            out,
            'cantidadPertenencias',
            coerceNumberValue(src.cantidadPertenencias, { integer: true, positive: true, max: 10_000 })
        );
        out.concessionsCovered = sanitizeConcessionsCoveredArray(src.concessionsCovered, collector, 'concessionsCovered');
        assignIfDefined(out, 'resolutionNumber', coerceOptionalString(src.resolutionNumber, 120));
        assignIfDefined(out, 'resolutionDate', sanitizeOptionalDateField(src.resolutionDate));
        assignIfDefined(out, 'notificationDate', sanitizeOptionalDateField(src.notificationDate));
        assignIfDefined(out, 'expiryDate', sanitizeOptionalDateField(src.expiryDate));
        assignIfDefined(out, 'rawExpiryText', coerceOptionalString(src.rawExpiryText, 400));
        assignIfDefined(
            out,
            'authorizedMonthlyTpm',
            coerceNumberValue(src.authorizedMonthlyTpm, { nonnegative: true })
        );
        assignIfDefined(out, 'usefulLifeYears', coerceNumberValue(src.usefulLifeYears, { nonnegative: true }));
        assignIfDefined(out, 'extractionMethod', coerceOptionalString(src.extractionMethod, 160));
        assignIfDefined(out, 'closurePlanResolution', coerceOptionalString(src.closurePlanResolution, 120));
        assignIfDefined(
            out,
            'closurePlanResolutionDate',
            sanitizeOptionalDateField(src.closurePlanResolutionDate)
        );
        assignIfDefined(
            out,
            'closurePlanExpiryDate',
            sanitizeOptionalDateField(src.closurePlanExpiryDate)
        );
        assignIfDefined(
            out,
            'closurePlanUsefulLifeYears',
            coerceNumberValue(src.closurePlanUsefulLifeYears, { nonnegative: true, max: 200 })
        );
        assignIfDefined(out, 'closurePlanType', normalizeClosurePlanTypeEnum(src.closurePlanType));
        assignIfDefined(
            out,
            'closurePlanFinancialGuaranteeClpOrUf',
            coerceOptionalString(src.closurePlanFinancialGuaranteeClpOrUf, 120)
        );
        assignIfDefined(
            out,
            'closurePlanAuditDueDate',
            sanitizeOptionalDateField(src.closurePlanAuditDueDate)
        );
        assignIfDefined(out, 'expiryBasis', normalizeExpiryBasisEnum(src.expiryBasis));
        if (Array.isArray(src.amendments)) {
            out.amendments = sanitizeInstrumentAmendmentsArray(src.amendments, collector);
        }
        if (Array.isArray(src.extensions)) {
            out.extensions = sanitizeInstrumentExtensionsArray(src.extensions, collector);
        }
        assignIfDefined(
            out,
            'elevationM',
            coerceNumberValue(src.elevationM, { min: -1000, max: 12000 })
        );
        assignIfDefined(out, 'siteCommuneDeclared', coerceOptionalString(src.siteCommuneDeclared, 100));
        out.concessionVerticesUtm = sanitizeUtmVerticesArray(src.concessionVerticesUtm, collector, 'concessionVerticesUtm');
        assignIfDefined(out, 'contractConditionNote', coerceOptionalString(src.contractConditionNote, 400));
        assignIfDefined(out, 'rcaNumber', coerceOptionalString(src.rcaNumber, 120));
        assignIfDefined(out, 'art21NoticeDate', sanitizeOptionalDateField(src.art21NoticeDate));
        out.mineralTargets = sanitizeStringArray(src.mineralTargets, 12, 40, collector, 'mineralTargets');
        out.criticalFacts = sanitizeDynamicFactsArray(src.criticalFacts, 180, collector, 'criticalFacts');
        out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 100, collector, 'extractedDeadlines');
        assignIfDefined(out, 'locationHints', sanitizeLocationHintsRecord(src.locationHints, collector));
        attachTemporalGraphFields(src, out, collector);
        if (collector.length > 0) out.truncatedCollections = Array.from(new Set(collector));
        return out;
    }

    if (mode === 'CLARIFICATION_DOCUMENT') {
        assignIfDefined(
            out,
            'documentTitle',
            coerceOptionalString(src.documentTitle ?? src.summaryTitle, 200)
        );
        assignIfDefined(out, 'executiveSummary', coerceOptionalString(src.executiveSummary, 1000));
        const cleanExpiry = normalizeIsoDateString(src.verifiedEffectiveExpiryDate);
        if (cleanExpiry) {
            out.verifiedEffectiveExpiryDate = cleanExpiry;
        } else if (src.verifiedEffectiveExpiryDate === null) {
            out.verifiedEffectiveExpiryDate = null;
        }
        const grantorOrHolder = coerceOptionalString(src.verifiedGrantorOrHolderName, 200);
        if (grantorOrHolder) {
            out.verifiedGrantorOrHolderName = grantorOrHolder;
        } else if (src.verifiedGrantorOrHolderName === null) {
            out.verifiedGrantorOrHolderName = null;
        }
        const rol = coerceOptionalString(src.rolNacionalMinero, 64);
        if (rol) {
            out.rolNacionalMinero = rol;
        } else if (src.rolNacionalMinero === null) {
            out.rolNacionalMinero = null;
        }
        const surf = coerceNumberValue(src.surfaceHa, { positive: true, max: 1_000_000 });
        if (surf !== undefined) {
            out.surfaceHa = surf;
        } else if (src.surfaceHa === null) {
            out.surfaceHa = null;
        }
        out.proposedFields = sanitizeProposedFieldsArray(src.proposedFields, collector, 'proposedFields');
        out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 40, collector, 'extractedDeadlines');
        if (collector.length > 0) out.truncatedCollections = Array.from(new Set(collector));
        return out;
    }

    // DYNAMIC_OFFTAKE_DIGEST (P6 ENAMI y P7 Poderes de Compra Privados / Maquila)
    assignIfDefined(out, 'buyerEntityName', coerceOptionalString(src.buyerEntityName, 200));
    assignIfDefined(out, 'modality', coerceOptionalString(src.modality, 160));
    assignIfDefined(out, 'enamiModality', normalizeEnamiModalityEnum(src.enamiModality));
    assignIfDefined(out, 'contractEndDate', sanitizeOptionalDateField(src.contractEndDate));
    assignIfDefined(
        out,
        'monthlyVolumeLimitTms',
        coerceNumberValue(src.monthlyVolumeLimitTms, { nonnegative: true })
    );
    assignIfDefined(out, 'enamiPadronNumber', coerceOptionalString(src.enamiPadronNumber, 80));
    assignIfDefined(out, 'enamiIssueDate', sanitizeOptionalDateField(src.enamiIssueDate));
    assignIfDefined(out, 'enamiExpiryDate', sanitizeOptionalDateField(src.enamiExpiryDate));
    if (Array.isArray(src.enamiEnabledPlants)) {
        const plants = sanitizeStringArray(src.enamiEnabledPlants, 40, 120, collector, 'enamiEnabledPlants');
        if (plants.length > 0) out.enamiEnabledPlants = plants;
    }
    if (Array.isArray(src.authorizedMinerals)) {
        const mins = sanitizeStringArray(src.authorizedMinerals, 20, 80, collector, 'authorizedMinerals');
        if (mins.length > 0) out.authorizedMinerals = mins;
    }
    assignIfDefined(out, 'corporateGoodStandingDate', sanitizeOptionalDateField(src.corporateGoodStandingDate));
    assignIfDefined(out, 'legalRepPowersExpiryDate', sanitizeOptionalDateField(src.legalRepPowersExpiryDate));
    assignIfDefined(out, 'coordsCertPre1983Attached', coerceBooleanValue(src.coordsCertPre1983Attached));
    if (Array.isArray(src.authorizedTransporters)) {
        const transporters = sanitizeStringArray(src.authorizedTransporters, 50, 160, collector, 'authorizedTransporters');
        if (transporters.length > 0) out.authorizedTransporters = transporters;
    }
    assignIfDefined(out, 'kairosRef', coerceOptionalString(src.kairosRef, 120));
    if (Array.isArray(src.plantQuotas)) {
        out.plantQuotas = sanitizeEnamiPlantQuotasArray(src.plantQuotas, collector);
    }
    assignIfDefined(out, 'tariffScheduleRef', coerceOptionalString(src.tariffScheduleRef, 160));
    assignIfDefined(out, 'contractNumber', coerceOptionalString(src.contractNumber, 120));
    assignIfDefined(out, 'effectiveFrom', sanitizeOptionalDateField(src.effectiveFrom));
    assignIfDefined(out, 'effectiveTo', sanitizeOptionalDateField(src.effectiveTo));
    assignIfDefined(out, 'renewalRule', coerceOptionalString(src.renewalRule, 320));
    assignIfDefined(out, 'anexoSubtype', normalizeEnamiAnexoSubtype(src.anexoSubtype));
    assignIfDefined(out, 'documentSummary', coerceOptionalString(src.documentSummary, 4000));
    const cleanEnamiPadron = sanitizeEnamiPadronBlock(src.enamiPadron, collector);
    if (cleanEnamiPadron) out.enamiPadron = cleanEnamiPadron;

    out.tables = sanitizeContractTablesArray(src.tables, collector);
    out.keyClauses = sanitizeKeyClausesArray(src.keyClauses, collector);
    if (Array.isArray(src.amendments)) {
        out.amendments = sanitizeInstrumentAmendmentsArray(src.amendments, collector);
    }
    if (Array.isArray(src.extensions)) {
        out.extensions = sanitizeInstrumentExtensionsArray(src.extensions, collector);
    }
    out.criticalFacts = sanitizeDynamicFactsArray(src.criticalFacts, 200, collector, 'criticalFacts');
    out.privateEconomicFacts = sanitizeDynamicFactsArray(src.privateEconomicFacts, 120, collector, 'privateEconomicFacts');
    out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 100, collector, 'extractedDeadlines');
    out.aiCrossCheckFlags = sanitizeCrossCheckFlagsArray(src.aiCrossCheckFlags, 40, collector, 'aiCrossCheckFlags');
    assignIfDefined(out, 'locationHints', sanitizeLocationHintsRecord(src.locationHints, collector));
    attachTemporalGraphFields(src, out, collector);
    if (collector.length > 0) out.truncatedCollections = Array.from(new Set(collector));
    return out;
}

const LegalTenureProposalSchema = z
    .object({
        conservadorMinas: z.string().trim().optional(),
        registroTipo: z.enum(['PROPIEDAD', 'DESCUBRIMIENTOS']).optional(),
        fojas: z.string().trim().optional(),
        vuelta: z.boolean().optional(),
        numero: z.string().trim().optional(),
        anio: z.number().int().optional(),
        concessionName: z.string().trim().optional(),
        cantidadPertenencias: z.number().int().positive().optional(),
        concessionType: z.enum(['EXPLOITATION', 'EXPLORATION']).optional(),
        commune: z.string().trim().optional(),
        region: z.string().trim().optional(),
        siteSector: z.string().trim().max(160).optional(),
        surfaceHa: z.number().positive().optional(),
        rolNacionalMinero: z.string().trim().optional(),
        crsDatum: z.enum(['SIRGAS-Chile', 'WGS84', 'PSAD56']).optional(),
        registeredOwnerName: z.string().trim().optional(),
        registeredOwnerTaxId: z.string().trim().optional(),
        cdvIssueDate: z.string().trim().optional(),
        exploitationTitleType: ExploitationTitleTypeSchema.optional(),
        customTitleLabel: z.string().trim().optional(),
        thirdPartyGrantorName: z.string().trim().optional(),
        thirdPartyGrantorTaxId: z.string().trim().optional(),
        thirdPartyStartDate: z.string().trim().optional(),
        thirdPartyEndDate: z.string().trim().nullable().optional(),
        isIndefinite: z.boolean().optional(),
        notaryOrRegistryRef: z.string().trim().optional(),
        repertorioNumber: z.string().trim().optional(),
        notarizationDate: z.string().trim().optional(),
        hipotecasInscribed: z.boolean().optional(),
        hasCommercialFacultyEnami: z.boolean().optional(),
        patentPayerParty: z.enum(['GRANTOR', 'OPERATOR', 'SHARED', 'UNSPECIFIED']).optional(),
    })
    .optional();

const P1CdvOnlyTenureProposalSchema = z
    .object({
        conservadorMinas: z.string().trim().optional(),
        registroTipo: z.enum(['PROPIEDAD', 'DESCUBRIMIENTOS']).optional(),
        fojas: z.string().trim().optional(),
        vuelta: z.boolean().optional(),
        numero: z.string().trim().optional(),
        anio: z.number().int().optional(),
        concessionName: z.string().trim().optional(),
        cantidadPertenencias: z.number().int().positive().optional(),
        concessionType: z.enum(['EXPLOITATION', 'EXPLORATION']).optional(),
        commune: z.string().trim().optional(),
        region: z.string().trim().optional(),
        siteSector: z.string().trim().max(160).optional(),
        surfaceHa: z.number().positive().optional(),
        rolNacionalMinero: z.string().trim().optional(),
        crsDatum: z.enum(['SIRGAS-Chile', 'WGS84', 'PSAD56']).optional(),
        registeredOwnerName: z.string().trim().optional(),
        registeredOwnerTaxId: z.string().trim().optional(),
        cdvIssueDate: z.string().trim().optional(),
    })
    .optional();

const LegalStructuredExtractionAiBaseSchema = z.object({
    summaryTitle: z.string().trim().max(220).optional().default(''),
    executiveSummary: z.string().trim().max(4000).optional(),
    ocrTranscript: z.string().trim().max(30_000).optional(),
    proposedFields: z.array(LegalProposedFieldSchema).max(160).default([]),
    additionalFacts: z.array(DynamicContractFactSchema).max(120).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(50).default([]),
    locationHints: ExtractedLocationHintsSchema.optional(),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    truncatedCollections: z.array(z.string()).optional(),
    structuredProposal: z
        .object({
            kyc: z
                .object({
                    legalName: z.string().trim().optional(),
                    taxId: z.string().trim().optional(),
                    siiActivityCodes: z.array(z.string().trim()).optional(),
                    legalAddressStreet: z.string().trim().optional(),
                    legalAddressCommune: z.string().trim().optional(),
                    legalAddressRegion: z.string().trim().optional(),
                    repFullName: z.string().trim().optional(),
                    repTaxId: z.string().trim().optional(),
                    powerRegistryType: z.enum(['RES', 'CBR']).optional(),
                    cveOrFolio: z.string().trim().optional(),
                    powerIssueDate: z.string().trim().optional(),
                })
                .optional(),
            tenure: LegalTenureProposalSchema,
            sernageomin: z
                .object({
                    regulatoryStage: z
                        .enum([
                            'DESIGN_NO_EXPLOITATION',
                            'DECLARACION_MINERA',
                            'PROYECTO_MINERO_PEQUENA',
                            'REGIMEN_GENERAL_MEDIANA',
                        ])
                        .optional(),
                    regulatorySubRegime: z.string().trim().optional(),
                    originalDocumentTitle: z.string().trim().optional(),
                    resolutionNumber: z.string().trim().optional(),
                    resolutionDate: z.string().trim().optional(),
                    expiryDate: z.string().trim().optional(),
                    authorizedMonthlyTpm: z.number().nonnegative().optional(),
                    usefulLifeYears: z.number().nonnegative().optional(),
                    extractionMethod: z.string().trim().optional(),
                    art21NoticeDate: z.string().trim().optional(),
                    closurePlanResolution: z.string().trim().optional(),
                    closurePlanResolutionDate: z.string().trim().optional(),
                    closurePlanExpiryDate: z.string().trim().optional(),
                    closurePlanUsefulLifeYears: z.number().nonnegative().max(200).optional(),
                    closurePlanType: z.enum(['EXEMPT_DM', 'SIMPLIFIED', 'GENERAL', 'PENDING']).optional(),
                    rcaNumber: z.string().trim().optional(),
                    siteCommuneDeclared: z.string().trim().max(100).optional(),
                    contractConditionNote: z.string().trim().max(400).optional(),
                })
                .optional(),
            tgrPatent: TgrPatentProposalSchema.optional(),
            cdv: CdvStructuredProposalSchema.optional(),
            thirdPartyContract: ThirdPartyContractProposalSchema.optional(),
            enamiPadron: EnamiPadronProposalSchema.optional(),
        })
        .optional()
        .default({}),
});

export const LegalStructuredExtractionAiSchema = z.preprocess(
    (val) => sanitizeMiningExtractionRawPayload(val, 'LEGAL_REGULATORY_KYC'),
    LegalStructuredExtractionAiBaseSchema
);

const P1CdvOnlyStructuredProposalSchema = z.object({
    tenure: P1CdvOnlyTenureProposalSchema,
    cdv: CdvStructuredProposalSchema.optional(),
});

const P1CdvOnlyAiBaseSchema = z.object({
    summaryTitle: z.string().trim().max(220).optional().default(''),
    executiveSummary: z.string().trim().max(4000).optional(),
    ocrTranscript: z.string().trim().max(30_000).optional(),
    proposedFields: z.array(LegalProposedFieldSchema).max(160).default([]),
    additionalFacts: z.array(DynamicContractFactSchema).max(120).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(50).default([]),
    locationHints: ExtractedLocationHintsSchema.optional(),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    truncatedCollections: z.array(z.string()).optional(),
    structuredProposal: P1CdvOnlyStructuredProposalSchema.optional().default({}),
});

export const P1CdvOnlyAiSchema = z.preprocess(
    (val) => {
        const clean = sanitizeMiningExtractionRawPayload(val, 'LEGAL_REGULATORY_KYC');
        const sp = isPlainObjectRecord(clean.structuredProposal) ? clean.structuredProposal : {};
        return {
            ...clean,
            structuredProposal: {
                ...(sp.tenure ? { tenure: sp.tenure } : {}),
                ...(sp.cdv ? { cdv: sp.cdv } : {}),
            },
        };
    },
    P1CdvOnlyAiBaseSchema
);

const P2TgrOnlyStructuredProposalSchema = z.object({
    tgrPatent: TgrPatentProposalSchema.optional(),
});

const P2TgrOnlyAiBaseSchema = z.object({
    summaryTitle: z.string().trim().max(220).optional().default(''),
    executiveSummary: z.string().trim().max(4000).optional(),
    ocrTranscript: z.string().trim().max(30_000).optional(),
    proposedFields: z.array(LegalProposedFieldSchema).max(160).default([]),
    additionalFacts: z.array(DynamicContractFactSchema).max(120).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(50).default([]),
    locationHints: ExtractedLocationHintsSchema.optional(),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    truncatedCollections: z.array(z.string()).optional(),
    structuredProposal: P2TgrOnlyStructuredProposalSchema.optional().default({}),
});

export const P2TgrOnlyAiSchema = z.preprocess(
    (val) => {
        const clean = sanitizeMiningExtractionRawPayload(val, 'LEGAL_REGULATORY_KYC');
        const sp = isPlainObjectRecord(clean.structuredProposal) ? clean.structuredProposal : {};
        return {
            ...clean,
            structuredProposal: {
                ...(sp.tgrPatent ? { tgrPatent: sp.tgrPatent } : {}),
            },
        };
    },
    P2TgrOnlyAiBaseSchema
);

const HybridThirdPartyAiBaseSchema = z.object({
    summaryTitle: z.string().trim().max(220).optional().default(''),
    executiveSummary: z.string().trim().max(4000).optional().default(''),
    contractType: ExploitationTitleTypeSchema.exclude(['OWNED']).optional().default('OTHER_NOTARIZED_TITLE'),
    customTitleLabel: z.string().trim().max(160).optional(),
    grantorName: z.string().trim().max(180).optional(),
    grantorTaxId: z.string().trim().max(32).optional(),
    grantors: z.array(ThirdPartyGrantorSchema).max(30).optional().default([]),
    operatorName: z.string().trim().max(180).optional(),
    operatorTaxId: z.string().trim().max(32).optional(),
    startDate: z.string().trim().nullable().optional(),
    endDate: z.string().trim().nullable().optional(),
    inscriptionDate: z.string().trim().nullable().optional(),
    notificationDate: z.string().trim().nullable().optional(),
    isIndefinite: z.boolean().optional().default(false),
    relativeTermRule: z.string().trim().max(240).optional(),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    concessionsCovered: z.array(InstrumentConcessionCoveredSchema).max(60).optional().default([]),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    notaryOrRegistryRef: z.string().trim().max(160).optional(),
    repertorioNumber: z.string().trim().max(80).optional(),
    notarizationDate: z.string().trim().nullable().optional(),
    hipotecasInscribed: z.boolean().optional().default(false),
    hasCommercialFacultyEnami: z.boolean().nullable().optional(),
    patentPayerParty: z.enum(['GRANTOR', 'OPERATOR', 'SHARED', 'UNSPECIFIED']).optional().default('UNSPECIFIED'),
    criticalFacts: z.array(DynamicContractFactSchema).max(160).default([]),
    privateEconomicFacts: z.array(DynamicContractFactSchema).max(100).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(80).default([]),
    locationHints: ExtractedLocationHintsSchema.optional(),
    truncatedCollections: z.array(z.string()).optional(),
});

export const HybridThirdPartyAiSchema = z.preprocess(
    (val) => sanitizeMiningExtractionRawPayload(val, 'HYBRID_THIRD_PARTY_CONTRACT'),
    HybridThirdPartyAiBaseSchema
);

const HybridInstrumentAiBaseSchema = z.object({
    summaryTitle: z.string().trim().max(220).optional().default(''),
    executiveSummary: z.string().trim().max(4000).optional().default(''),
    instrumentCategory: z.enum(['PEC', 'DECLARACION_MINERA']).optional(),
    regulatoryStage: z
        .enum(['DECLARACION_MINERA', 'PROYECTO_MINERO_PEQUENA', 'REGIMEN_GENERAL_MEDIANA'])
        .optional(),
    regulatorySubRegime: z.string().trim().max(160).optional(),
    originalDocumentTitle: z.string().trim().max(240).optional(),
    projectCode: z.string().trim().max(40).optional(),
    rolNacionalMinero: z.string().trim().max(64).optional(),
    surfaceHa: z.number().nonnegative().max(1_000_000).nullable().optional(),
    cantidadPertenencias: z.number().int().positive().max(10_000).nullable().optional(),
    concessionsCovered: z.array(InstrumentConcessionCoveredSchema).max(60).optional().default([]),
    resolutionNumber: z.string().trim().max(120).optional(),
    resolutionDate: z.string().trim().nullable().optional(),
    notificationDate: z.string().trim().nullable().optional(),
    expiryDate: z.string().trim().nullable().optional(),
    rawExpiryText: z.string().trim().max(400).optional(),
    authorizedMonthlyTpm: z.number().nonnegative().nullable().optional(),
    usefulLifeYears: z.number().nonnegative().nullable().optional(),
    extractionMethod: z.string().trim().max(160).optional(),
    closurePlanResolution: z.string().trim().max(120).optional(),
    closurePlanResolutionDate: z.string().trim().nullable().optional(),
    closurePlanExpiryDate: z.string().trim().nullable().optional(),
    closurePlanUsefulLifeYears: z.number().nonnegative().max(200).nullable().optional(),
    closurePlanType: z.enum(['EXEMPT_DM', 'SIMPLIFIED', 'GENERAL', 'PENDING']).optional(),
    closurePlanFinancialGuaranteeClpOrUf: z.string().trim().max(120).nullable().optional(),
    closurePlanAuditDueDate: z.string().trim().nullable().optional(),
    expiryBasis: ExpiryBasisSchema.optional(),
    amendments: z.array(InstrumentAmendmentSchema).max(60).optional(),
    extensions: z.array(InstrumentExtensionSchema).max(60).optional(),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    elevationM: z.number().finite().min(-1000).max(12000).nullable().optional(),
    siteCommuneDeclared: z.string().trim().max(100).nullable().optional(),
    concessionVerticesUtm: z.array(UtmVertexHintSchema).max(120).optional().default([]),
    contractConditionNote: z.string().trim().max(400).nullable().optional(),
    rcaNumber: z.string().trim().max(120).optional(),
    art21NoticeDate: z.string().trim().nullable().optional(),
    mineralTargets: z.array(z.string().trim().max(40)).max(12).optional().default([]),
    criticalFacts: z.array(DynamicContractFactSchema).max(180).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).default([]),
    locationHints: ExtractedLocationHintsSchema.optional(),
    truncatedCollections: z.array(z.string()).optional(),
});

export const HybridInstrumentAiSchema = z.preprocess(
    (val) => sanitizeMiningExtractionRawPayload(val, 'HYBRID_SERNAGEOMIN_INSTRUMENT'),
    HybridInstrumentAiBaseSchema
);

const EnamiDocumentAiBaseSchema = z.object({
    buyerEntityName: z.string().trim().max(200).optional().default('ENAMI'),
    modality: z.string().trim().max(160).optional().default(''),
    summaryTitle: z.string().trim().max(220).optional(),
    contractEndDate: z.string().trim().optional(),
    monthlyVolumeLimitTms: z.number().nonnegative().optional(),
    enamiModality: EnamiPadronModalitySchema.optional(),
    enamiPadronNumber: z.string().trim().max(80).optional(),
    enamiIssueDate: z.string().trim().optional(),
    enamiExpiryDate: z.string().trim().optional(),
    enamiEnabledPlants: z.array(z.string().trim().max(120)).max(40).optional(),
    authorizedMinerals: z.array(z.string().trim().max(80)).max(20).optional(),
    corporateGoodStandingDate: z.string().trim().optional(),
    legalRepPowersExpiryDate: z.string().trim().optional(),
    coordsCertPre1983Attached: z.boolean().optional(),
    authorizedTransporters: z.array(z.string().trim().max(160)).max(50).optional(),
    kairosRef: z.string().trim().max(120).optional(),
    plantQuotas: z.array(EnamiPlantQuotaSchema).max(60).optional(),
    tariffScheduleRef: z.string().trim().max(160).nullable().optional(),
    contractNumber: z.string().trim().max(120).nullable().optional(),
    effectiveFrom: z.string().trim().nullable().optional(),
    effectiveTo: z.string().trim().nullable().optional(),
    renewalRule: z.string().trim().max(320).nullable().optional(),
    anexoSubtype: EnamiAnexoSubtypeSchema.nullable().optional(),
    enamiPadron: EnamiPadronProposalSchema.optional(),
    tables: z.array(DynamicContractTableSchema).max(40).optional().default([]),
    keyClauses: z.array(DynamicContractKeyClauseSchema).max(100).optional().default([]),
    amendments: z.array(InstrumentAmendmentSchema).max(60).optional(),
    extensions: z.array(InstrumentExtensionSchema).max(60).optional(),
    criticalFacts: z.array(DynamicContractFactSchema).max(200).default([]),
    privateEconomicFacts: z.array(DynamicContractFactSchema).max(120).optional().default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).default([]),
    aiCrossCheckFlags: z.array(DynamicCrossCheckFlagSchema).max(40).optional().default([]),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    documentSummary: z.string().trim().max(4000).optional(),
    locationHints: ExtractedLocationHintsSchema.optional(),
    truncatedCollections: z.array(z.string()).optional(),
});

export const EnamiDocumentAiSchema = z.preprocess(
    (val) => sanitizeMiningExtractionRawPayload(val, 'DYNAMIC_OFFTAKE_DIGEST'),
    EnamiDocumentAiBaseSchema
);

function sanitizeBuyerContractAdaptiveRawPayload(
    raw: unknown,
    truncatedCollections?: string[]
): Record<string, any> {
    const src = unwrapRawExtractionRoot(raw);
    const out: Record<string, any> = {};
    const collector = truncatedCollections ?? [];

    assignIfDefined(out, 'buyerEntityName', coerceOptionalString(src.buyerEntityName, 200));
    assignIfDefined(out, 'modality', coerceOptionalString(src.modality, 160));
    assignIfDefined(out, 'summaryTitle', coerceOptionalString(src.summaryTitle, 220));
    assignIfDefined(out, 'documentSummary', coerceOptionalString(src.documentSummary, 4000));
    assignIfDefined(out, 'contractTitle', coerceOptionalString(src.contractTitle, 240));
    assignIfDefined(out, 'contractTypeLabel', coerceOptionalString(src.contractTypeLabel, 160));
    assignIfDefined(out, 'documentLanguage', coerceOptionalString(src.documentLanguage, 16));
    assignIfDefined(out, 'contractEndDate', sanitizeOptionalDateField(src.contractEndDate));
    assignIfDefined(
        out,
        'monthlyVolumeLimitTms',
        coerceNumberValue(src.monthlyVolumeLimitTms, { nonnegative: true })
    );
    assignIfDefined(out, 'effectiveDates', sanitizeEffectiveDatesBlock(src.effectiveDates));

    out.dynamicSections = sanitizeDynamicSectionsArray(src.dynamicSections, collector);
    out.keyClauses = sanitizeKeyClausesArray(src.keyClauses, collector);
    out.financialTerms = sanitizeFinancialTermsArray(src.financialTerms, collector);
    out.tables = sanitizeContractTablesArray(src.tables, collector);
    out.deliverables = sanitizeDeliverablesArray(src.deliverables, collector);
    out.obligations = sanitizeObligationsArray(src.obligations, collector);
    out.penalties = sanitizePenaltiesArray(src.penalties, collector);
    out.extractedDeadlines = sanitizeExtractedDeadlinesArray(src.extractedDeadlines, 100, collector, 'extractedDeadlines');
    out.tables = sanitizeContractTablesArray(src.tables, collector);
    out.keyClauses = sanitizeKeyClausesArray(src.keyClauses, collector);
    if (Array.isArray(src.amendments)) {
        out.amendments = sanitizeInstrumentAmendmentsArray(src.amendments, collector);
    }
    if (Array.isArray(src.extensions)) {
        out.extensions = sanitizeInstrumentExtensionsArray(src.extensions, collector);
    }
    out.criticalFacts = sanitizeDynamicFactsArray(src.criticalFacts, 200, collector, 'criticalFacts');
    out.privateEconomicFacts = sanitizeDynamicFactsArray(src.privateEconomicFacts, 120, collector, 'privateEconomicFacts');
    out.aiCrossCheckFlags = sanitizeCrossCheckFlagsArray(src.aiCrossCheckFlags, 40, collector, 'aiCrossCheckFlags');
    assignIfDefined(out, 'locationHints', sanitizeLocationHintsRecord(src.locationHints, collector));
    attachTemporalGraphFields(src, out, collector);
    if (collector.length > 0) out.truncatedCollections = Array.from(new Set(collector));
    return out;
}

const BuyerContractAdaptiveAiBaseSchema = z.object({
    buyerEntityName: z.string().trim().max(200).optional(),
    modality: z.string().trim().max(160).optional(),
    summaryTitle: z.string().trim().max(220).optional(),
    documentSummary: z.string().trim().max(4000).optional(),
    contractTitle: z.string().trim().max(240).nullable().optional(),
    contractTypeLabel: z.string().trim().max(160).nullable().optional(),
    documentLanguage: z.string().trim().max(16).nullable().optional(),
    contractEndDate: z.string().trim().optional(),
    monthlyVolumeLimitTms: z.number().nonnegative().optional(),
    effectiveDates: ContractEffectiveDatesSchema.nullable().optional(),
    dynamicSections: z.array(DynamicContractSectionSchema).max(60).default([]),
    keyClauses: z.array(DynamicContractKeyClauseSchema).max(100).default([]),
    financialTerms: z.array(DynamicContractFinancialTermSchema).max(100).default([]),
    tables: z.array(DynamicContractTableSchema).max(40).default([]),
    deliverables: z.array(DynamicContractDeliverableSchema).max(80).default([]),
    obligations: z.array(DynamicContractObligationSchema).max(100).default([]),
    penalties: z.array(DynamicContractPenaltySchema).max(80).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).default([]),
    criticalFacts: z.array(DynamicContractFactSchema).max(200).default([]),
    privateEconomicFacts: z.array(DynamicContractFactSchema).max(120).optional().default([]),
    aiCrossCheckFlags: z.array(DynamicCrossCheckFlagSchema).max(40).optional().default([]),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    locationHints: ExtractedLocationHintsSchema.optional(),
    truncatedCollections: z.array(z.string()).optional(),
});

export const BuyerContractAdaptiveAiSchema = z.preprocess(
    (val) => sanitizeBuyerContractAdaptiveRawPayload(val),
    BuyerContractAdaptiveAiBaseSchema
);

const ClarificationDocumentAiBaseSchema = z.object({
    documentTitle: z.string().trim().max(200).optional().default(''),
    executiveSummary: z.string().trim().max(1000).optional().default(''),
    verifiedEffectiveExpiryDate: z
        .string()
        .trim()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional(),
    verifiedGrantorOrHolderName: z.string().trim().max(200).nullable().optional(),
    rolNacionalMinero: z.string().trim().max(64).nullable().optional(),
    surfaceHa: z.number().nonnegative().max(1_000_000).nullable().optional(),
    proposedFields: z.array(LegalProposedFieldSchema).max(160).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(40).default([]),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    truncatedCollections: z.array(z.string()).optional(),
});

export const ClarificationDocumentAiSchema = z.preprocess(
    (val) => sanitizeMiningExtractionRawPayload(val, 'CLARIFICATION_DOCUMENT'),
    ClarificationDocumentAiBaseSchema
);

export interface ClarificationExtractionBlock {
    documentTitle: string;
    executiveSummary: string;
    verifiedEffectiveExpiryDate: string | null;
    verifiedGrantorOrHolderName: string | null;
    rolNacionalMinero: string | null;
    surfaceHa: number | null;
}

export interface LegalProposedField extends z.infer<typeof LegalProposedFieldSchema> {}
export interface ExtractedLocationHints extends z.infer<typeof ExtractedLocationHintsSchema> {}

export interface LegalDeterministicValidationReport {
    tenureFlags: MiningTenureEvaluationFlag[];
    crossCheckFlags: DynamicCrossCheckFlag[];
    effectiveLegalExpiryDate: string | null;
    taxIdChecks: Array<{ field: string; value: string; valid: boolean; normalized: string }>;
    cdvFreshnessStatus?: CdvFreshnessStatus;
}

export interface MiningDocumentExtractionContext {
    tenantId: string;
    projectId?: string;
    actorUid?: string;
    accountTaxId?: string | null;
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
    casSha256: string;
    downloadUrl?: string;
    originalFilename?: string;
    originalBytes: number;
    optimizedBytes: number;
    savingsPct: number;
    accessTier?: MediaAccessTier;
    hintCategory?: MiningDocumentCategory | 'ACLARACION_DOCUMENTAL';
    slotHint?: 'CERTIFICADO_PAGO' | 'COMPROBANTE_TRANSACCION' | string;
    maxPages?: number;
    harvestVisuals?: boolean;
    gcsUri?: string;
    windowSize?: number;
    overlap?: number;
    maxConcurrentWindows?: number;
    truncatedCollections?: string[];
}

export interface MiningDocumentExtractionResult {
    mode:
        | 'LEGAL_REGULATORY_KYC'
        | 'DYNAMIC_OFFTAKE_DIGEST'
        | 'HYBRID_THIRD_PARTY_CONTRACT'
        | 'HYBRID_SERNAGEOMIN_INSTRUMENT'
        | 'CLARIFICATION_DOCUMENT';
    documentCategory: MiningDocumentCategory;
    classificationConfidence: number;
    classificationEngine: string;
    summaryTitle: string;
    executiveSummary?: string;
    proposedFields: LegalProposedField[];
    clarificationDocument?: ClarificationExtractionBlock;
    additionalFacts?: DynamicContractFact[];
    criticalFacts?: DynamicContractFact[];
    privateEconomicFacts?: DynamicContractFact[];
    cdvFreshnessStatus?: CdvFreshnessStatus;
    locationHints?: ExtractedLocationHints;
    extractedMedia?: ExtractedProjectMedia[];
    instrumentDigest?: InstrumentDigest;
    structuredProposal?: z.infer<typeof LegalStructuredExtractionAiSchema>['structuredProposal'];
    deterministicValidations?: LegalDeterministicValidationReport;
    digest?: DynamicContractDigest;
    extractedDeadlines: DynamicExtractedDeadline[];
    crossCheckFlags: DynamicCrossCheckFlag[];
    findings?: PillarFinding[];
    supersedes?: SupersedeRecord[];
    temporalConflicts?: TemporalConflict[];
    expiryByConcession?: ConcessionExpiryEntry[];
    renewable?: boolean;
    anchorKind?: TemporalAnchorKind;
    truncatedCollections?: string[];
    windowStats?: WindowExecutionStats;
    casMetadata: {
        casSha256: string;
        downloadUrl?: string;
        originalFilename?: string;
        originalBytes: number;
        optimizedBytes: number;
        savingsPct: number;
        accessTier: MediaAccessTier;
    };
    pageStats: {
        totalPages: number;
        nativeTextPages: number;
        scannedPagesRendered: number;
        tokenizedPiiCount: number;
    };
}
