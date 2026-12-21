import { z } from 'zod';
import { CanonicalGeoFixSchema } from './geo.contracts';
import { MediaAccessTierSchema, TenantLogoDescriptorSchema } from './media.contracts';

/**
 * MINREPORT — CONTRATOS FASE 1: REGISTRO B2B Y PROYECTOS MINEROS (CHILE)
 * Compatibles con Zod 3.25 (Backend CJS) y Zod 4.6 (Frontend ESM).
 * Cumplimiento Ley N° 19.628 / Nueva Ley N° 21.719 / Código de Minería / SERNAGEOMIN / ENAMI.
 */

// ── 1. Topología Operacional y Alcances Intra-Tenant B2B ─────────────────────

export const OperationalTopologySchema = z.enum([
    'SINGLE_SITE_INTEGRATED',
    'MULTI_SITE_SEGREGATED',
]);
export type OperationalTopology = z.infer<typeof OperationalTopologySchema>;

export const B2BScopeSchema = z.enum([
    'CONTRACTUAL_ADMIN',
    'OPERATIONS_MANAGER',
    'FIELD_WORKER',
    'SITE_AUDITOR',
]);
export type B2BScope = z.infer<typeof B2BScopeSchema>;

export const FieldSpecializationSchema = z.enum([
    'STOCKPILE_FOREMAN',
    'EQUIPMENT_OPERATOR',
    'MULTI_ROLE',
]);
export type FieldSpecialization = z.infer<typeof FieldSpecializationSchema>;

export const AuditChannelSchema = z.enum(['WEB', 'MOBILE_APP', 'WHATSAPP']);
export type AuditChannel = z.infer<typeof AuditChannelSchema>;

const Sha256HexSchema = z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'SHA-256 CAS debe contener exactamente 64 caracteres hexadecimales.')
    .transform((v) => v.toLowerCase());

const IsoDateStringSchema = z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}(T.+)?$/, 'Fecha debe usar formato ISO YYYY-MM-DD.');

export const GeoCandidateKindSchema = z.enum([
    'BOCA_MINA',
    'VERTEX',
    'CAMPAMENTO',
    'CENTROID',
    'OTHER',
]);
export type GeoCandidateKind = z.infer<typeof GeoCandidateKindSchema>;

export const GeoCandidateSchema = z.object({
    label: z.string().trim().max(120).optional(),
    kind: GeoCandidateKindSchema.optional(),
    eastingM: z.number().finite(),
    northingM: z.number().finite(),
    zone: z.string().trim().max(16).optional(),
    datum: z.string().trim().max(40).optional(),
    elevationM: z.number().finite().min(-1000).max(12000).nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
});
export type GeoCandidate = z.infer<typeof GeoCandidateSchema>;

export const FieldProvenanceEntrySchema = z.object({
    pillar: z.string().trim().min(1).max(64),
    casSha256: Sha256HexSchema.nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
    verbatimExcerpt: z.string().trim().max(800).nullable().optional(),
    updatedAt: z.string().trim().max(64).optional(),
});
export type FieldProvenanceEntry = z.infer<typeof FieldProvenanceEntrySchema>;

export const DocumentSlotHintSchema = z.union([
    z.literal('CERTIFICADO_PAGO'),
    z.literal('COMPROBANTE_TRANSACCION'),
    z.string().trim().min(1).max(80),
]);
export type DocumentSlotHint = z.infer<typeof DocumentSlotHintSchema>;

export const ProjectLifecycleStateSchema = z.enum(['DRAFT', 'ACTIVE']);
export type ProjectLifecycleState = z.infer<typeof ProjectLifecycleStateSchema>;

export const ProjectLocationPrecisionSchema = z.enum([
    'EXACT_KMZ',
    'EXACT_UTM',
    'EXACT_GPS',
    'COMMUNE_CENTROID',
    'NONE',
]);
export type ProjectLocationPrecision = z.infer<typeof ProjectLocationPrecisionSchema>;

// ── 2. KYC Nivel 1 Corporativo (Chile — Ley 20.659 RES / CBR / SII / DPA) ───

export const PowerRegistryTypeSchema = z.enum(['RES', 'CBR']);
export type PowerRegistryType = z.infer<typeof PowerRegistryTypeSchema>;

export const LegalRepresentativeSchema = z.object({
    fullName: z.string().trim().min(2).max(160),
    taxId: z.string().trim().min(7).max(32),
    powerRegistryType: PowerRegistryTypeSchema,
    cveOrFolio: z.string().trim().min(2).max(80),
    powerIssueDate: IsoDateStringSchema,
    powerDocCasSha256: Sha256HexSchema.optional(),
});
export type LegalRepresentative = z.infer<typeof LegalRepresentativeSchema>;

export const CommercialContactSchema = z.object({
    fullName: z.string().trim().min(2).max(160),
    corporateEmail: z.string().trim().email().max(254),
    phoneE164: z.string().trim().min(8).max(24),
    jobTitle: z.string().trim().max(120).optional().default(''),
});
export type CommercialContact = z.infer<typeof CommercialContactSchema>;

export const ChileanAddressSchema = z.object({
    street: z.string().trim().min(2).max(200),
    commune: z.string().trim().min(2).max(100),
    region: z.string().trim().min(2).max(100),
    geoFix: CanonicalGeoFixSchema.nullable().optional(),
});
export type ChileanAddress = z.infer<typeof ChileanAddressSchema>;

export const CorporateKycLevel1Schema = z.object({
    accountId: z.string().min(1).max(128).optional(),
    countryCode: z.literal('CL').default('CL'),
    legalName: z.string().trim().min(2).max(180).optional(),
    tradeName: z.string().trim().max(180).optional().default(''),
    siiActivityCodes: z.array(z.string().trim().min(2).max(16)).max(20).optional().default([]),
    legalAddress: ChileanAddressSchema.nullable().optional(),
    legalRepresentative: LegalRepresentativeSchema,
    siiFolderCasSha256: Sha256HexSchema.optional(),
    commercialContact: CommercialContactSchema,
    commercialAddress: ChileanAddressSchema.nullable().optional(),
    dpaVersion: z.string().trim().max(40).optional(),
    dpaAcceptedAt: z.union([z.number(), z.string()]).optional(),
    kycStatus: z.enum(['DRAFT', 'COMPLETE', 'VERIFIED']).default('COMPLETE'),
    updatedAt: z.union([z.number(), z.string()]).optional(),
    updatedByUid: z.string().optional(),
    stepUpChallengeId: z.string().optional(),
});
export type CorporateKycLevel1 = z.infer<typeof CorporateKycLevel1Schema>;

export const UpdateCorporateKycPayloadSchema = z.object({
    accountId: z.string().trim().min(1).max(128).optional(),
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
    kyc: CorporateKycLevel1Schema,
});
export type UpdateCorporateKycPayload = z.infer<typeof UpdateCorporateKycPayloadSchema>;

const OptionalEmailOrEmptySchema = z
    .string()
    .trim()
    .max(254)
    .refine(
        (v) => v === '' || z.string().email().safeParse(v).success,
        'Formato de correo electrónico inválido.'
    );

export const UpdateB2BAccountProfilePayloadSchema = z.object({
    name: z.string().trim().min(2).max(180),
    nombreFantasia: z.string().trim().max(180).optional().default(''),
    giro: z.string().trim().max(200).optional().default(''),
    direccionComercial: z.string().trim().max(240).optional().default(''),
    commune: z.string().trim().max(100).optional().default(''),
    city: z.string().trim().max(100).optional().default(''),
    region: z.string().trim().max(100).optional().default(''),
    direccionSucursal: z.string().trim().max(240).optional().default(''),
    postal_code: z.string().trim().max(32).optional().default(''),
    emailComercial: OptionalEmailOrEmptySchema.optional().default(''),
    emailTributario: OptionalEmailOrEmptySchema.optional().default(''),
    email_domain: z.string().trim().max(120).optional().default(''),
    telefonoPrincipal: z.string().trim().max(32).optional().default(''),
    telefonoSecundario: z.string().trim().max(32).optional().default(''),
    geoFix: CanonicalGeoFixSchema.nullable().optional(),
    corporateLogo: TenantLogoDescriptorSchema.nullable().optional(),
    logoCleared: z.boolean().optional().default(false),
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type UpdateB2BAccountProfilePayload = z.infer<typeof UpdateB2BAccountProfilePayloadSchema>;

// ── 3. Proyectos / Faenas Mineras (`project_profiles`) ───────────────────────

export const RegulatoryStageSchema = z.enum([
    'DESIGN_NO_EXPLOITATION',
    'DECLARACION_MINERA',
    'PROYECTO_MINERO_PEQUENA',
    'REGIMEN_GENERAL_MEDIANA',
]);
export type RegulatoryStage = z.infer<typeof RegulatoryStageSchema>;

export const ProjectOperationalStatusSchema = z.enum([
    'ACTIVE',
    'TEMP_SUSPENDED',
    'TITLE_EXPIRED',
    'CLOSED',
]);
export type ProjectOperationalStatus = z.infer<typeof ProjectOperationalStatusSchema>;

export const InstrumentAmendmentSchema = z.object({
    resolutionNumber: z.string().trim().max(120).nullable().optional(),
    resolutionDate: IsoDateStringSchema.nullable().optional(),
    summary: z.string().trim().min(1).max(1000),
    newExpiryDate: IsoDateStringSchema.nullable().optional(),
    newMonthlyTpm: z.number().nonnegative().max(10_000_000).nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
});
export type InstrumentAmendment = z.infer<typeof InstrumentAmendmentSchema>;

export const InstrumentExtensionSchema = z.object({
    label: z.string().trim().min(1).max(240),
    extendedUntilDate: IsoDateStringSchema.nullable().optional(),
    resolutionNumber: z.string().trim().max(120).nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
});
export type InstrumentExtension = z.infer<typeof InstrumentExtensionSchema>;

export const SernageominMetadataSchema = z.object({
    resolutionNumber: z.string().trim().max(80).optional().default(''),
    resolutionDate: IsoDateStringSchema.nullable().optional(),
    notificationDate: z.string().trim().max(32).nullable().optional(),
    expiryDate: IsoDateStringSchema.nullable().optional(),
    authorizedMonthlyTpm: z.number().nonnegative().max(10_000_000).nullable().optional(),
    art21NoticeDate: IsoDateStringSchema.nullable().optional(),
    art21NoticeCasSha256: Sha256HexSchema.nullable().optional(),
    closurePlanResolution: z.string().trim().max(120).optional().default(''),
    closurePlanResolutionDate: IsoDateStringSchema.nullable().optional(),
    closurePlanExpiryDate: IsoDateStringSchema.nullable().optional(),
    closurePlanUsefulLifeYears: z.number().nonnegative().max(200).nullable().optional(),
    closurePlanType: z.enum(['EXEMPT_DM', 'SIMPLIFIED', 'GENERAL', 'PENDING']).default('PENDING'),
    closurePlanFinancialGuaranteeClpOrUf: z.string().trim().max(120).nullable().optional(),
    closurePlanAuditDueDate: IsoDateStringSchema.nullable().optional(),
    rcaNumber: z.string().trim().max(120).optional().default(''),
    financialGuaranteeExpiryDate: IsoDateStringSchema.nullable().optional(),
    quinquennialAuditDueDate: IsoDateStringSchema.nullable().optional(),
    tempSuspensionStartDate: IsoDateStringSchema.nullable().optional(),
    tempSuspensionMaxMonths: z.number().int().min(1).max(60).nullable().optional(),
    resolutionCasSha256: Sha256HexSchema.nullable().optional(),
    amendments: z.array(InstrumentAmendmentSchema).max(60).optional(),
    extensions: z.array(InstrumentExtensionSchema).max(60).optional(),
});
export type SernageominMetadata = z.infer<typeof SernageominMetadataSchema>;

export const EnamiPlantQuotaSchema = z.object({
    plantName: z.string().trim().min(1).max(160),
    buyerPower: z.string().trim().max(160).nullable().optional(),
    monthlyTms: z.number().nonnegative().max(1_000_000).nullable().optional(),
    mineralType: z.string().trim().max(80).nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
});
export type EnamiPlantQuota = z.infer<typeof EnamiPlantQuotaSchema>;

export const EnamiAnexoSubtypeSchema = z.enum([
    'QUOTA_EXPANSION',
    'TRANSPORTERS',
    'TARIFF',
    'PLANT_ENABLEMENT',
    'OTHER',
]);
export type EnamiAnexoSubtype = z.infer<typeof EnamiAnexoSubtypeSchema>;

export const EnamiPadronModalitySchema = z.enum([
    'NONE',
    'TARIFA_ENAMI_SONAMI',
    'CONTRATO_ESCRITO',
    'MAQUILA',
]);
export type EnamiPadronModality = z.infer<typeof EnamiPadronModalitySchema>;

export const EnamiPadronDocumentCategorySchema = z.enum([
    'ENAMI_PADRON',
    'ENAMI_CONTRACT',
    'ENAMI_CERTIFICATE',
    'ENAMI_ANEXO',
]);
export type EnamiPadronDocumentCategory = z.infer<typeof EnamiPadronDocumentCategorySchema>;

export const EnamiPadronDocumentSchema = z.object({
    category: EnamiPadronDocumentCategorySchema,
    casSha256: Sha256HexSchema,
    fileName: z.string().trim().max(240).optional(),
    originalBytes: z.number().int().nonnegative().optional(),
    optimizedBytes: z.number().int().nonnegative().optional(),
    savingsPct: z.number().min(0).max(100).optional(),
    uploadedAt: z.union([z.number(), z.string()]).optional(),
});
export type EnamiPadronDocument = z.infer<typeof EnamiPadronDocumentSchema>;

export const EnamiPadronStatusSchema = z.object({
    enrolled: z.boolean().default(false),
    padronNumber: z.string().trim().max(80).optional().default(''),
    issueDate: IsoDateStringSchema.nullable().optional(),
    expiryDate: IsoDateStringSchema.nullable().optional(),
    authorizedMonthlyTms: z.number().nonnegative().max(1_000_000).nullable().optional(),
    enabledPlants: z.array(z.string().trim().min(1).max(120)).max(40).optional().default([]),
    modality: EnamiPadronModalitySchema.default('NONE'),
    padronCasSha256: Sha256HexSchema.nullable().optional(),
    authorizedMinerals: z.array(z.string().trim().min(1).max(80)).max(20).optional().default([]),
    corporateGoodStandingDate: IsoDateStringSchema.nullable().optional(),
    legalRepPowersExpiryDate: IsoDateStringSchema.nullable().optional(),
    coordsCertPre1983Attached: z.boolean().optional().default(false),
    authorizedTransporters: z.array(z.string().trim().min(1).max(160)).max(50).optional().default([]),
    kairosRef: z.string().trim().max(120).optional().default(''),
    plantQuotas: z.array(EnamiPlantQuotaSchema).max(60).optional(),
    tariffScheduleRef: z.string().trim().max(160).nullable().optional(),
    contractNumber: z.string().trim().max(120).nullable().optional(),
    effectiveFrom: IsoDateStringSchema.nullable().optional(),
    effectiveTo: IsoDateStringSchema.nullable().optional(),
    renewalRule: z.string().trim().max(320).nullable().optional(),
    anexoSubtype: EnamiAnexoSubtypeSchema.nullable().optional(),
    amendments: z.array(InstrumentAmendmentSchema).max(60).optional(),
    extensions: z.array(InstrumentExtensionSchema).max(60).optional(),
    documents: z.array(EnamiPadronDocumentSchema).optional().default([]),
});
export type EnamiPadronStatus = z.infer<typeof EnamiPadronStatusSchema>;

/**
 * Frontera pasiva de solo lectura para módulos futuros (ACOPIOS, OPERMAQ, SUPPLY, WhatsApp)
 * sin modificar ningún módulo operacional en Fase 1.
 */
export const PassiveModuleSnapshotSchema = z.object({
    projectId: z.string().min(1).max(128),
    tenantId: z.string().min(1).max(128),
    projectName: z.string().trim().min(2).max(180),
    operationalStatus: ProjectOperationalStatusSchema,
    regulatoryStage: RegulatoryStageSchema,
    authorizedMonthlyTpm: z.number().nonnegative().nullable().optional().default(null),
    effectiveManagerUid: z.string().trim().max(128).nullable().default(null),
    assignedMemberIds: z.array(z.string().trim().min(1).max(128)).default([]),
    updatedAt: z.union([z.number(), z.string()]).optional(),
});
export type PassiveModuleSnapshot = z.infer<typeof PassiveModuleSnapshotSchema>;

export const DesignTargetInstrumentSchema = z.enum(['PEC', 'DECLARACION_MINERA']);
export type DesignTargetInstrument = z.infer<typeof DesignTargetInstrumentSchema>;

export const DesignModuleStatusSchema = z.enum(['PENDING_DEVELOPMENT', 'ACTIVE']);
export type DesignModuleStatus = z.infer<typeof DesignModuleStatusSchema>;

export const InstrumentCategorySchema = z.enum([
    'PROYECTO_DISENO',
    'PEC',
    'DECLARACION_MINERA',
]);
export type InstrumentCategory = z.infer<typeof InstrumentCategorySchema>;

export const ExtractedProjectMediaKindSchema = z.enum([
    'PLAN_LAYOUT',
    'LOCATION_MAP',
    'CROSS_SECTION',
    'SITE_PHOTO',
    'PROCESS_DIAGRAM',
    'CLOSURE_PLAN',
]);
export type ExtractedProjectMediaKind = z.infer<typeof ExtractedProjectMediaKindSchema>;

export const ExtractedProjectMediaClassSchema = z.enum([
    'SITE_LOCATION_MAP',
    'MINE_LAYOUT_PLAN',
    'SITE_PHOTO',
    'CROSS_SECTION',
    'PROCESS_DIAGRAM',
    'CLOSURE_PLAN',
]);
export type ExtractedProjectMediaClass = z.infer<typeof ExtractedProjectMediaClassSchema>;

export const ExtractedProjectMediaSchema = z.object({
    mediaId: z.string().trim().min(1).max(128),
    kind: ExtractedProjectMediaKindSchema,
    mediaClass: ExtractedProjectMediaClassSchema.optional(),
    confidence: z.number().min(0).max(1).optional(),
    containsTable: z.boolean().optional(),
    factKeywords: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
    bbox: z
        .tuple([
            z.number().min(0).max(1000),
            z.number().min(0).max(1000),
            z.number().min(0).max(1000),
            z.number().min(0).max(1000),
        ])
        .optional(),
    caption: z.string().trim().min(1).max(320),
    sourcePage: z.number().int().min(1),
    casSha256: Sha256HexSchema,
    downloadUrl: z.string().trim().min(1).max(1024),
    thumbDownloadUrl: z.string().trim().min(1).max(1024).optional(),
    variant: z.enum(['thumb', 'full']).optional(),
    mimeType: z.string().trim().min(3).max(80),
    originalBytes: z.number().int().nonnegative(),
    optimizedBytes: z.number().int().nonnegative(),
    savingsPct: z.number().min(0).max(100),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    phashHex: z.string().trim().max(32).optional(),
});
export type ExtractedProjectMedia = z.infer<typeof ExtractedProjectMediaSchema>;

export const OwnershipMatchStatusSchema = z.enum([
    'OWNED_AUTO_MATCHED',
    'OWNED_NAME_MATCH_CONFIRM',
    'THIRD_PARTY_REQUIRED',
]);
export type OwnershipMatchStatus = z.infer<typeof OwnershipMatchStatusSchema>;

export const OwnershipEntityKindSchema = z.enum([
    'LEGAL_ENTITY',
    'NATURAL_PERSON_WITH_GIRO',
]);
export type OwnershipEntityKind = z.infer<typeof OwnershipEntityKindSchema>;

export const OwnershipMatchResultSchema = z.object({
    status: OwnershipMatchStatusSchema,
    requiresThirdPartyDocument: z.boolean(),
    entityKind: OwnershipEntityKindSchema.optional(),
    matchedOwnerName: z.string().trim().max(200).nullable().optional(),
    matchedOwnerTaxId: z.string().trim().max(32).nullable().optional(),
    matchReason: z.string().trim().max(300).optional(),
});
export type OwnershipMatchResult = z.infer<typeof OwnershipMatchResultSchema>;

export const CdvFreshnessStatusSchema = z.enum([
    'VALID',
    'AGING_60D',
    'AGING_61_75',
    'AGING_76_90',
    'OBSOLETE_90D',
    'MISSING_DATE',
]);
export type CdvFreshnessStatus = z.infer<typeof CdvFreshnessStatusSchema>;

export const CriticalPoiCategorySchema = z.enum([
    'HEALTH_URGENCY',
    'FIRE_RESCUE',
    'POLICE',
    'SERNAGEOMIN',
    'FUEL_DIESEL',
    'NEAREST_LOCALITY',
    'ENAMI_BUYER',
]);
export type CriticalPoiCategory = z.infer<typeof CriticalPoiCategorySchema>;

export const CriticalPoiDistanceSourceSchema = z.enum([
    'GOOGLE_ROUTES',
    'HAVERSINE_ESTIMATE',
]);
export type CriticalPoiDistanceSource = z.infer<typeof CriticalPoiDistanceSourceSchema>;

export const CriticalPoiSourceProviderSchema = z.enum([
    'DEIS_MINSAL',
    'CNE_BENCINA',
    'SERNAGEOMIN_CATALOG',
    'ENAMI_CATALOG',
    'GOOGLE_PLACES',
]);
export type CriticalPoiSourceProvider = z.infer<typeof CriticalPoiSourceProviderSchema>;

export const CriticalPoiItemSchema = z.object({
    id: z.string().trim().min(1).max(160),
    category: CriticalPoiCategorySchema,
    name: z.string().trim().min(1).max(220),
    subCategory: z.string().trim().max(120).optional(),
    address: z.string().trim().max(320).optional(),
    phone: z.string().trim().max(64).optional(),
    emergencyNumber: z.string().trim().max(32).optional(),
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    distanceKm: z.number().nonnegative().nullable(),
    durationMin: z.number().nonnegative().nullable(),
    heavyVehicleDurationMin: z.number().nonnegative().nullable().optional(),
    distanceSource: CriticalPoiDistanceSourceSchema,
    routePolyline: z.string().max(100_000).nullable().optional(),
    hasUnpavedApproachWarning: z.boolean().optional(),
    sourceProvider: CriticalPoiSourceProviderSchema,
    open24h: z.boolean().nullable().optional(),
    dieselPriceClp: z.number().nonnegative().nullable().optional(),
    googleMapsDirectionsUrl: z.string().trim().min(1).max(1024),
});
export type CriticalPoiItem = z.infer<typeof CriticalPoiItemSchema>;

export const KmzGeometrySummarySchema = z.object({
    casSha256: Sha256HexSchema,
    downloadUrl: z.string().trim().min(1).max(1024),
    fileName: z.string().trim().min(1).max(240),
    originalBytes: z.number().int().nonnegative(),
    optimizedBytes: z.number().int().nonnegative(),
    savingsPct: z.number().min(0).max(100),
    featureCount: z.number().int().nonnegative(),
    bbox: z
        .tuple([
            z.number().finite(),
            z.number().finite(),
            z.number().finite(),
            z.number().finite(),
        ])
        .nullable()
        .optional(),
    centroid: z
        .object({
            lat: z.number().finite().min(-90).max(90),
            lng: z.number().finite().min(-180).max(180),
        })
        .nullable()
        .optional(),
    geoJson: z.record(z.string(), z.any()),
});
export type KmzGeometrySummary = z.infer<typeof KmzGeometrySummarySchema>;

export const SiteWeatherSnapshotSchema = z.object({
    temperatureC: z.number().finite().min(-80).max(70).nullable(),
    feelsLikeC: z.number().finite().min(-90).max(80).nullable(),
    windKph: z.number().finite().min(0).max(350).nullable(),
    windGustKph: z.number().finite().min(0).max(400).nullable(),
    relativeHumidityPct: z.number().finite().min(0).max(100).nullable(),
    uvIndex: z.number().finite().min(0).max(25).nullable(),
    conditionType: z.string().trim().max(80).nullable(),
    conditionText: z.string().trim().max(160).nullable(),
    isDaytime: z.boolean().nullable(),
    freezingAlert: z.boolean(),
    highWindAlert: z.boolean(),
    stormAlert: z.boolean(),
    observedAtIso: z.string().trim().max(64).nullable(),
});
export type SiteWeatherSnapshot = z.infer<typeof SiteWeatherSnapshotSchema>;

export const SiteGeoPrecisionSchema = z.enum([
    'EXACT_KMZ',
    'EXACT_UTM',
    'EXACT_GPS',
    'COMMUNE_CENTROID',
]);
export type SiteGeoPrecision = z.infer<typeof SiteGeoPrecisionSchema>;

export const SiteGeoIntelligenceSchema = z.object({
    projectId: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    coordinates: z.object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
    }),
    precision: SiteGeoPrecisionSchema.optional().default('COMMUNE_CENTROID'),
    hasExactLocation: z.boolean().optional(),
    utmFormatted: z.string().trim().min(1).max(120),
    utmZone: z.number().int().min(1).max(60),
    utmBand: z.string().trim().min(1).max(4),
    epsg: z.string().trim().min(4).max(32),
    datum: z.string().trim().min(2).max(40),
    elevationM: z.number().finite().min(-1000).max(12000).nullable(),
    hipobariaDs594Active: z.boolean(),
    weather: SiteWeatherSnapshotSchema.nullable().optional(),
    addressFormatted: z.string().trim().max(320).nullable().optional(),
    region: z.string().trim().max(100).nullable().optional(),
    commune: z.string().trim().max(100).nullable().optional(),
    kmzAsset: KmzGeometrySummarySchema.nullable().optional(),
    criticalPois: z.array(CriticalPoiItemSchema).max(100).default([]),
    google3DTilesAvailable: z.boolean().default(false),
    sourcesUsed: z.array(z.string().trim().min(1).max(80)).max(32).default([]),
    computedAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
});
export type SiteGeoIntelligence = z.infer<typeof SiteGeoIntelligenceSchema>;

export const OperationalGateStatusSchema = z.enum(['GO', 'ATTENTION', 'NO_GO']);
export type OperationalGateStatus = z.infer<typeof OperationalGateStatusSchema>;

export const OperationalGateCodeSchema = z.enum([
    'CRANE_LIFT',
    'BLASTING',
    'FIELD_CREW',
    'HAUL_ACCESS',
]);
export type OperationalGateCode = z.infer<typeof OperationalGateCodeSchema>;

export const OperationalGateEvaluationSchema = z.object({
    code: OperationalGateCodeSchema,
    status: OperationalGateStatusSchema,
    reasonCode: z.string().trim().min(1).max(80),
    detail: z.string().trim().min(1).max(280),
    summary: z.string().trim().max(160).nullable().optional(),
    triggerMetric: z.string().trim().max(120).nullable().optional(),
    nextGoWindowLocal: z.string().trim().max(40).nullable().optional(),
});
export type OperationalGateEvaluation = z.infer<typeof OperationalGateEvaluationSchema>;

export const SiteSolarWindowSchema = z.object({
    dateIso: IsoDateStringSchema,
    sunriseLocal: z.string().trim().max(16),
    sunsetLocal: z.string().trim().max(16),
    civilDawnLocal: z.string().trim().max(16),
    civilDuskLocal: z.string().trim().max(16),
    daylightHours: z.number().nonnegative().max(24),
    solarNoonElevationDeg: z.number().finite().min(-90).max(90),
    glareRiskMorningLocal: z.string().trim().max(32),
    glareRiskEveningLocal: z.string().trim().max(32),
});
export type SiteSolarWindow = z.infer<typeof SiteSolarWindowSchema>;

export const SiteHourlyWeatherPointSchema = z.object({
    timeIso: z.string().trim().max(64),
    localHourLabel: z.string().trim().max(16),
    temperatureC: z.number().finite().min(-80).max(70).nullable(),
    feelsLikeC: z.number().finite().min(-90).max(80).nullable(),
    windKph: z.number().finite().min(0).max(350).nullable(),
    windGustKph: z.number().finite().min(0).max(400).nullable(),
    windDirectionDeg: z.number().finite().min(0).max(360).nullable(),
    precipitationProbPct: z.number().finite().min(0).max(100).nullable(),
    rainMm: z.number().finite().min(0).max(1000).nullable(),
    snowCm: z.number().finite().min(0).max(500).nullable(),
    uvIndex: z.number().finite().min(0).max(25).nullable(),
    thunderstormProbPct: z.number().finite().min(0).max(100).nullable(),
    conditionType: z.string().trim().max(80).nullable(),
    conditionText: z.string().trim().max(160).nullable(),
    craneLiftGate: OperationalGateStatusSchema,
    blastingGate: OperationalGateStatusSchema,
});
export type SiteHourlyWeatherPoint = z.infer<typeof SiteHourlyWeatherPointSchema>;

export const SiteDailyWeatherForecastSchema = z.object({
    dateIso: IsoDateStringSchema,
    tempMinC: z.number().finite().min(-80).max(70).nullable(),
    tempMaxC: z.number().finite().min(-80).max(70).nullable(),
    windMaxKph: z.number().finite().min(0).max(350).nullable(),
    gustMaxKph: z.number().finite().min(0).max(400).nullable(),
    windDirectionDeg: z.number().finite().min(0).max(360).nullable(),
    precipitationProbPct: z.number().finite().min(0).max(100).nullable(),
    rainMm: z.number().finite().min(0).max(1000).nullable(),
    snowCm: z.number().finite().min(0).max(500).nullable(),
    uvMax: z.number().finite().min(0).max(25).nullable(),
    thunderstormMaxPct: z.number().finite().min(0).max(100).nullable(),
    conditionType: z.string().trim().max(80).nullable(),
    conditionText: z.string().trim().max(160).nullable(),
    craneLiftGate: OperationalGateStatusSchema,
    blastingGate: OperationalGateStatusSchema,
    fieldCrewGate: OperationalGateStatusSchema,
    haulAccessGate: OperationalGateStatusSchema,
});
export type SiteDailyWeatherForecast = z.infer<typeof SiteDailyWeatherForecastSchema>;

export const SitePublicWeatherAlertSchema = z.object({
    id: z.string().trim().min(1).max(120),
    title: z.string().trim().min(1).max(240),
    severity: z.string().trim().max(40),
    eventType: z.string().trim().max(80),
    effectiveIso: z.string().trim().max(64).nullable(),
    expiresIso: z.string().trim().max(64).nullable(),
    source: z.string().trim().max(160).nullable(),
});
export type SitePublicWeatherAlert = z.infer<typeof SitePublicWeatherAlertSchema>;

export const SiteAirQualitySnapshotSchema = z.object({
    universalAqi: z.number().finite().min(0).max(500).nullable(),
    localAqi: z.number().finite().min(0).max(500).nullable(),
    category: z.string().trim().max(120).nullable(),
    dominantPollutant: z.string().trim().max(32).nullable(),
    pm10UgM3: z.number().finite().min(0).max(5000).nullable(),
    pm25UgM3: z.number().finite().min(0).max(5000).nullable(),
    no2Ppb: z.number().finite().min(0).max(5000).nullable(),
    o3Ppb: z.number().finite().min(0).max(5000).nullable(),
    dustAlert: z.boolean(),
    observedAtIso: z.string().trim().max(64).nullable(),
    sourceProvider: z.string().trim().max(64),
});
export type SiteAirQualitySnapshot = z.infer<typeof SiteAirQualitySnapshotSchema>;

export const SiteSeismicEventSchema = z.object({
    eventId: z.string().trim().min(1).max(128),
    sourceProvider: z.enum(['CSN_CHILE', 'USGS']),
    occurredAtIso: z.string().trim().max(64),
    magnitude: z.number().finite().min(-2).max(10.5),
    magnitudeType: z.string().trim().max(24),
    depthKm: z.number().finite().min(0).max(800),
    epicentralDistanceKm: z.number().finite().min(0).max(25000),
    hypocentralDistanceKm: z.number().finite().min(0).max(25000),
    estimatedMmi: z.number().finite().min(1).max(12),
    place: z.string().trim().max(240),
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    impactLevel: z.enum(['MONITOR', 'POST_SEISMIC_INSPECTION']),
    postSeismicChecklistRequired: z.boolean(),
});
export type SiteSeismicEvent = z.infer<typeof SiteSeismicEventSchema>;

export const SiteGeologicalHazardProfileSchema = z.object({
    nearestVolcanoName: z.string().trim().max(120),
    nearestVolcanoRegion: z.string().trim().max(120),
    nearestVolcanoDistanceKm: z.number().finite().min(0).max(25000),
    volcanoProximityAlert: z.boolean(),
    hydroBasinName: z.string().trim().max(160),
    aridFlashFloodZone: z.boolean(),
    landslideSusceptibility: z.enum(['LOW', 'MODERATE', 'HIGH']),
    hipobariaDs594Active: z.boolean(),
    elevationM: z.number().finite().min(-1000).max(12000).nullable(),
    sourceCatalogs: z.array(z.string().trim().max(80)).max(16),
});
export type SiteGeologicalHazardProfile = z.infer<typeof SiteGeologicalHazardProfileSchema>;

export const SiteDailyAuditRecordSchema = z.object({
    dateIso: IsoDateStringSchema,
    projectId: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    coordinates: z.object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
    }),
    elevationM: z.number().finite().min(-1000).max(12000).nullable(),
    dataOrigin: z.enum(['LIVE_GOOGLE_WEATHER', 'HISTORICAL_ERA5_REANALYSIS', 'MIXED']),
    weatherSummary: z.object({
        tempMinC: z.number().finite().min(-80).max(70).nullable(),
        tempMaxC: z.number().finite().min(-80).max(70).nullable(),
        windAvgKph: z.number().finite().min(0).max(350).nullable(),
        windMaxKph: z.number().finite().min(0).max(350).nullable(),
        gustMaxKph: z.number().finite().min(0).max(400).nullable(),
        windDirectionDeg: z.number().finite().min(0).max(360).nullable(),
        rainMm: z.number().finite().min(0).max(1000).nullable(),
        snowCm: z.number().finite().min(0).max(500).nullable(),
        uvMax: z.number().finite().min(0).max(25).nullable(),
        shortwaveRadiationMjM2: z.number().finite().min(0).max(100).nullable().optional(),
        thunderstormMaxPct: z.number().finite().min(0).max(100).nullable(),
        conditionText: z.string().trim().max(160).nullable(),
    }),
    airQualitySummary: SiteAirQualitySnapshotSchema.nullable().optional(),
    solarWindow: SiteSolarWindowSchema,
    operationalGates: z.array(OperationalGateEvaluationSchema).max(8),
    seismicEventsCount: z.number().int().nonnegative(),
    maxSeismicMagnitude: z.number().finite().min(0).max(10.5).nullable(),
    postSeismicTriggered: z.boolean(),
    seismicEventIds: z.array(z.string().trim().max(128)).max(100).default([]),
    geologicalContext: SiteGeologicalHazardProfileSchema,
    capturedAtIso: z.string().trim().max(64),
    recordSha256: Sha256HexSchema,
    previousRecordSha256: Sha256HexSchema.nullable(),
});
export type SiteDailyAuditRecord = z.infer<typeof SiteDailyAuditRecordSchema>;

export const SiteEnvironmentalOperationsSnapshotSchema = z.object({
    projectId: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    coordinates: z.object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
    }),
    elevationM: z.number().finite().min(-1000).max(12000).nullable(),
    utmFormatted: z.string().trim().min(1).max(120),
    solarWindow: SiteSolarWindowSchema,
    currentWeather: SiteWeatherSnapshotSchema.nullable(),
    hourlyForecast24h: z.array(SiteHourlyWeatherPointSchema).max(48).default([]),
    dailyForecast7d: z.array(SiteDailyWeatherForecastSchema).max(10).default([]),
    publicAlerts: z.array(SitePublicWeatherAlertSchema).max(20).default([]),
    airQuality: SiteAirQualitySnapshotSchema.nullable(),
    operationalGates: z.array(OperationalGateEvaluationSchema).max(8),
    seismicEvents: z.array(SiteSeismicEventSchema).max(50).default([]),
    geologicalHazards: SiteGeologicalHazardProfileSchema,
    sourcesUsed: z.array(z.string().trim().min(1).max(80)).max(32).default([]),
    computedAtMs: z.number().int().nonnegative(),
});
export type SiteEnvironmentalOperationsSnapshot = z.infer<
    typeof SiteEnvironmentalOperationsSnapshotSchema
>;

export const FuelServiceModeSchema = z.enum(['ASISTIDO', 'AUTOSERVICIO', 'MIXTO']);
export type FuelServiceMode = z.infer<typeof FuelServiceModeSchema>;

export const FuelStationPriceItemSchema = z.object({
    id: z.string().trim().min(1).max(160),
    brand: z.string().trim().min(1).max(120),
    name: z.string().trim().min(1).max(220),
    address: z.string().trim().max(320),
    commune: z.string().trim().max(100),
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    distanceKm: z.number().nonnegative(),
    open24h: z.boolean().nullable(),
    serviceMode: FuelServiceModeSchema.nullable(),
    dieselClp: z.number().nonnegative().max(20_000).nullable(),
    gasoline93Clp: z.number().nonnegative().max(20_000).nullable(),
    gasoline95Clp: z.number().nonnegative().max(20_000).nullable(),
    gasoline97Clp: z.number().nonnegative().max(20_000).nullable(),
    keroseneClp: z.number().nonnegative().max(20_000).nullable(),
    effectiveDieselClpPer1000L: z.number().nonnegative().max(30_000).nullable(),
    deltaVsAvgDieselClp: z.number().finite().min(-10_000).max(10_000).nullable(),
    updatedAtIso: z.string().trim().max(64).nullable(),
    sourceProvider: z.enum(['CNE_BENCINA', 'GOOGLE_PLACES']),
    googleMapsDirectionsUrl: z.string().trim().min(1).max(1024),
});
export type FuelStationPriceItem = z.infer<typeof FuelStationPriceItemSchema>;

export const FuelPriceSummaryStatsSchema = z.object({
    dieselMinClp: z.number().nonnegative().nullable(),
    dieselAvgClp: z.number().nonnegative().nullable(),
    dieselMaxClp: z.number().nonnegative().nullable(),
    gasoline93AvgClp: z.number().nonnegative().nullable(),
    gasoline95AvgClp: z.number().nonnegative().nullable(),
    gasoline97AvgClp: z.number().nonnegative().nullable(),
    keroseneAvgClp: z.number().nonnegative().nullable(),
    estimatedSavings1000LClp: z.number().nonnegative().nullable(),
    cheapestDieselStationId: z.string().trim().max(160).nullable(),
    cheapestDieselStationName: z.string().trim().max(220).nullable(),
});
export type FuelPriceSummaryStats = z.infer<typeof FuelPriceSummaryStatsSchema>;

export const FuelPricesProviderStatusSchema = z.enum([
    'LIVE_CNE_V4',
    'STATIONS_ONLY_NO_CNE_CREDENTIALS',
    'CNE_UPSTREAM_UNAVAILABLE',
]);
export type FuelPricesProviderStatus = z.infer<typeof FuelPricesProviderStatusSchema>;

export const SiteFuelPricesReportSchema = z.object({
    projectId: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    dateIso: IsoDateStringSchema,
    radiusKm: z.number().positive().max(500),
    cneConfigured: z.boolean(),
    providerStatus: FuelPricesProviderStatusSchema,
    summary: FuelPriceSummaryStatsSchema,
    stations: z.array(FuelStationPriceItemSchema).max(30).default([]),
    sourcesUsed: z.array(z.string().trim().min(1).max(80)).max(16).default([]),
    computedAtMs: z.number().int().nonnegative(),
});
export type SiteFuelPricesReport = z.infer<typeof SiteFuelPricesReportSchema>;

export const SiteFuelPriceHistoryRecordSchema = z.object({
    dateIso: IsoDateStringSchema,
    projectId: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    radiusKm: z.number().positive().max(500),
    stationsCount: z.number().int().nonnegative(),
    summary: FuelPriceSummaryStatsSchema,
    providerStatus: FuelPricesProviderStatusSchema,
    capturedAtIso: z.string().trim().max(64),
    recordSha256: Sha256HexSchema,
    previousRecordSha256: Sha256HexSchema.nullable(),
});
export type SiteFuelPriceHistoryRecord = z.infer<typeof SiteFuelPriceHistoryRecordSchema>;

export const EvidenceRefSchema = z.object({
    sourcePage: z.number().int().min(1).optional(),
    verbatimExcerpt: z.string().trim().max(400).optional(),
    casSha256: Sha256HexSchema.optional(),
});
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

export const ExpiryBasisSchema = z.enum([
    'EXPLICIT_DATE',
    'COMPUTED_FROM_USEFUL_LIFE',
    'RELATIVE_FROM_NOTIFICATION',
    'UNVERIFIED',
    'EXPLICITA_RESOLUCION',
    'NOTIFICACION',
    'INDEFINIDA_CONDICIONADA',
]);
export type ExpiryBasis = z.infer<typeof ExpiryBasisSchema>;

export const DynamicFactSeveritySchema = z.enum(['NOMINAL', 'ATTENTION', 'CRITICAL']);
export type DynamicFactSeverity = z.infer<typeof DynamicFactSeveritySchema>;

export const DynamicContractFactSchema = z.object({
    factId: z.string().trim().min(1).max(80).optional(),
    section: z.string().trim().min(1).max(120),
    label: z.string().trim().min(1).max(160),
    value: z.string().trim().min(1).max(500),
    unit: z.string().trim().max(40).optional(),
    severity: DynamicFactSeveritySchema.default('NOMINAL'),
    sourcePage: z.number().int().min(1),
    verbatimExcerpt: z.string().trim().min(1).max(800),
    confidence: z.number().min(0).max(1).nullable().optional(),
    hitlApproved: z.boolean().optional(),
    editedValue: z.string().trim().max(500).optional(),
    evidenceRef: EvidenceRefSchema.optional(),
    isPrivateEconomic: z.boolean().optional(),
    linkedMediaIds: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
});
export type DynamicContractFact = z.infer<typeof DynamicContractFactSchema>;

export const DynamicExtractedDeadlineSchema = z.object({
    deadlineId: z.string().trim().min(1).max(80).optional(),
    label: z.string().trim().min(2).max(180),
    dueDate: IsoDateStringSchema,
    leadAlertDays: z.number().int().min(1).max(365).default(30),
    consequence: z.string().trim().min(2).max(300),
    sourcePage: z.number().int().min(1),
    hitlApproved: z.boolean().optional(),
    evidenceRef: EvidenceRefSchema.optional(),
});
export type DynamicExtractedDeadline = z.infer<typeof DynamicExtractedDeadlineSchema>;

export const DynamicContractDeadlineSchema = DynamicExtractedDeadlineSchema;
export type DynamicContractDeadline = DynamicExtractedDeadline;

export const TemporalAnchorKindSchema = z.enum([
    'NOTIFICATION',
    'RESOLUTION',
    'INSCRIPTION',
    'SIGNING',
]);
export type TemporalAnchorKind = z.infer<typeof TemporalAnchorKindSchema>;

export const SupersedeRecordSchema = z.object({
    field: z.string().trim().min(1).max(120),
    previousValue: z.unknown(),
    newValue: z.unknown(),
    previousDate: IsoDateStringSchema.nullable().optional(),
    newDate: IsoDateStringSchema.nullable().optional(),
    previousSourcePage: z.number().int().min(1).nullable().optional(),
    newSourcePage: z.number().int().min(1).nullable().optional(),
    previousExcerpt: z.string().trim().max(800).nullable().optional(),
    newExcerpt: z.string().trim().max(800).nullable().optional(),
    reason: z.string().trim().max(240).optional(),
});
export type SupersedeRecord = z.infer<typeof SupersedeRecordSchema>;

export const TemporalConflictCandidateSchema = z.object({
    value: z.string().nullable().optional(),
    effectiveDate: IsoDateStringSchema.nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
    casSha256: z.string().optional(),
    verbatimExcerpt: z.string().trim().max(800).nullable().optional(),
    isAmendment: z.boolean().optional(),
});
export type TemporalConflictCandidate = z.infer<typeof TemporalConflictCandidateSchema>;

export const TemporalConflictSchema = z.object({
    field: z.string().trim().min(1).max(120),
    reason: z.enum([
        'UNDATED_AMENDMENT',
        'DATE_TIE',
        'INDEFINITE_VS_END_DATE',
        'VERIFIER_AMBIGUOUS',
    ]),
    existing: TemporalConflictCandidateSchema,
    incoming: TemporalConflictCandidateSchema,
    status: z.enum(['OPEN', 'RESOLVED']).optional().default('OPEN'),
});
export type TemporalConflict = z.infer<typeof TemporalConflictSchema>;

export const ConcessionExpiryEntrySchema = z.object({
    concessionName: z.string().trim().min(1).max(180),
    rolNacionalMinero: z.string().trim().max(64).optional(),
    surfaceHa: z.number().nonnegative().nullable().optional(),
    expiryDate: IsoDateStringSchema.nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
});
export type ConcessionExpiryEntry = z.infer<typeof ConcessionExpiryEntrySchema>;

export const InstrumentConcessionCoveredSchema = z.object({
    concessionName: z.string().trim().max(180),
    rolNacionalMinero: z.string().trim().max(64).optional(),
    surfaceHa: z.number().nonnegative().nullable().optional(),
    expiryDate: IsoDateStringSchema.nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
});
export type InstrumentConcessionCovered = z.infer<typeof InstrumentConcessionCoveredSchema>;

export const InstrumentDigestSchema = z.object({
    instrumentCategory: InstrumentCategorySchema,
    regulatorySubRegime: z.string().trim().max(160).nullable().optional(),
    originalDocumentTitle: z.string().trim().max(240).nullable().optional(),
    resolutionNumber: z.string().trim().max(120).nullable().optional(),
    resolutionDate: IsoDateStringSchema.nullable().optional(),
    notificationDate: z.string().trim().max(32).nullable().optional(),
    expiryDate: IsoDateStringSchema.nullable().optional(),
    expiryBasis: ExpiryBasisSchema.optional(),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    authorizedMonthlyTpm: z.number().nonnegative().max(10_000_000).nullable().optional(),
    usefulLifeYears: z.number().nonnegative().max(200).nullable().optional(),
    rolNacionalMinero: z.string().trim().max(64).nullable().optional(),
    surfaceHa: z.number().nonnegative().max(1_000_000).nullable().optional(),
    cantidadPertenencias: z.number().int().positive().max(10_000).nullable().optional(),
    concessionsCovered: z.array(InstrumentConcessionCoveredSchema).default([]),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    mineralTargets: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
    projectCode: z.string().trim().max(40).nullable().optional(),
    closurePlanResolution: z.string().trim().max(120).nullable().optional(),
    closurePlanResolutionDate: IsoDateStringSchema.nullable().optional(),
    closurePlanExpiryDate: IsoDateStringSchema.nullable().optional(),
    closurePlanUsefulLifeYears: z.number().nonnegative().max(200).nullable().optional(),
    closurePlanType: z.enum(['EXEMPT_DM', 'SIMPLIFIED', 'GENERAL', 'PENDING']).nullable().optional(),
    closurePlanFinancialGuaranteeClpOrUf: z.string().trim().max(120).nullable().optional(),
    closurePlanAuditDueDate: IsoDateStringSchema.nullable().optional(),
    amendments: z.array(InstrumentAmendmentSchema).max(60).optional(),
    extensions: z.array(InstrumentExtensionSchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    concessionVerticesUtm: z.array(GeoCandidateSchema).max(200).optional(),
    elevationM: z.number().finite().min(-1000).max(12000).nullable().optional(),
    siteCommuneDeclared: z.string().trim().max(120).nullable().optional(),
    contractConditionNote: z.string().trim().max(400).nullable().optional(),
    rcaNumber: z.string().trim().max(120).nullable().optional(),
    art21NoticeDate: IsoDateStringSchema.nullable().optional(),
    extractionMethod: z.string().trim().max(160).nullable().optional(),
    executiveSummary: z.string().trim().max(4000).nullable().optional(),
    criticalFacts: z.array(DynamicContractFactSchema).max(200).default([]),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).default([]),
    extractedMedia: z.array(ExtractedProjectMediaSchema).default([]),
    visualPagesFailed: z.array(z.number().int().min(1)).optional(),
    casSha256: Sha256HexSchema.nullable().optional(),
    downloadUrl: z.string().trim().max(1024).nullable().optional(),
    fileName: z.string().trim().max(240).nullable().optional(),
    originalBytes: z.number().int().nonnegative().optional(),
    optimizedBytes: z.number().int().nonnegative().optional(),
    savingsPct: z.number().min(0).max(100).optional(),
});
export type InstrumentDigest = z.infer<typeof InstrumentDigestSchema>;

export const OperationalEligibilitySchema = z.enum([
    'ELIGIBLE',
    'ELIGIBLE_WITH_GAPS',
    'BLOCKED_LEGAL',
    'DESIGN_ONLY',
]);
export type OperationalEligibility = z.infer<typeof OperationalEligibilitySchema>;

export const RemediationTabSchema = z.enum([
    'OVERVIEW',
    'DOMINIO',
    'PATENTE',
    'TIPO_USO',
    'INSTRUMENTO',
    'UBICACION',
    'ENAMI',
    'PODERES_COMPRA',
]);
export type RemediationTab = z.infer<typeof RemediationTabSchema>;

export const PillarFindingKindSchema = z.enum([
    'MISSING_CRITICAL',
    'CONFLICT_CROSS_PILLAR',
    'CONFLICT_TEMPORAL_AMBIGUOUS',
    'EXPIRY',
    'REGULATORY_LIMIT',
    'INVALID_FORMAT',
    'WARNING',
]);
export type PillarFindingKind = z.infer<typeof PillarFindingKindSchema>;

export const PillarFindingSeveritySchema = z.enum(['CRITICAL', 'ATTENTION', 'NOMINAL']);
export type PillarFindingSeverity = z.infer<typeof PillarFindingSeveritySchema>;

export const PillarFindingPillarIdSchema = z.enum([
    'P1_CDV',
    'P2_TGR',
    'P3_THIRD_PARTY',
    'P4_SERNAGEOMIN',
    'P5_KYC',
    'P6_ENAMI',
    'P7_COMPRADORES',
    'P8_GLOBAL',
]);
export type PillarFindingPillarId = z.infer<typeof PillarFindingPillarIdSchema>;

export const PillarFindingStatusSchema = z.enum([
    'OPEN',
    'CLARIFIED_PENDING_REVIEW',
    'RESOLVED_BY_DOC',
    'RESOLVED_AUTO',
]);
export type PillarFindingStatus = z.infer<typeof PillarFindingStatusSchema>;

export const PillarFindingSourceSchema = z.object({
    pillarId: z.string(),
    documentId: z.string().optional(),
    casSha256: z.string().optional(),
    value: z.string().nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
    verbatimExcerpt: z.string().trim().max(800).nullable().optional(),
});
export type PillarFindingSource = z.infer<typeof PillarFindingSourceSchema>;

export const PillarFindingSchema = z.object({
    findingId: z.string().min(1).max(160),
    kind: PillarFindingKindSchema,
    severity: PillarFindingSeveritySchema,
    ruleCode: z.string().min(2).max(80),
    pillarId: PillarFindingPillarIdSchema,
    field: z.string().min(1).max(120),
    sources: z.array(PillarFindingSourceSchema).default([]),
    sourcePage: z.number().int().min(1).nullable().optional(),
    remediationTab: RemediationTabSchema,
    blockingOperation: z.boolean(),
    status: PillarFindingStatusSchema,
    clarificationDocId: z.string().nullable().optional(),
    dueDate: IsoDateStringSchema.nullable().optional(),
    daysRemaining: z.number().int().nullable().optional(),
    title: z.string().min(2).max(220),
});
export type PillarFinding = z.infer<typeof PillarFindingSchema>;

export const PillarFindingsBucketKeySchema = z.enum([
    'P1_CDV',
    'P2_TGR',
    'P3_THIRD_PARTY',
    'P4_SERNAGEOMIN',
    'P5_KYC',
    'P6_ENAMI',
    'P7_COMPRADORES',
    'UBICACION',
]);
export type PillarFindingsBucketKey = z.infer<typeof PillarFindingsBucketKeySchema>;

export const PillarFindingsBucketSummarySchema = z.object({
    criticalPresent: z.number().int().nonnegative(),
    criticalTotal: z.number().int().nonnegative(),
    criticalMissing: z.number().int().nonnegative(),
    conflicts: z.number().int().nonnegative(),
    blockingCount: z.number().int().nonnegative(),
    clarificationsPending: z.number().int().nonnegative(),
    openFindingsCount: z.number().int().nonnegative().optional(),
    remediationTab: RemediationTabSchema,
    applicable: z.boolean().optional(),
});
export type PillarFindingsBucketSummary = z.infer<typeof PillarFindingsBucketSummarySchema>;

export const FindingsSummarySchema = z.object({
    byPillar: z.object({
        P1_CDV: PillarFindingsBucketSummarySchema,
        P2_TGR: PillarFindingsBucketSummarySchema,
        P3_THIRD_PARTY: PillarFindingsBucketSummarySchema,
        P4_SERNAGEOMIN: PillarFindingsBucketSummarySchema,
        P5_KYC: PillarFindingsBucketSummarySchema,
        P6_ENAMI: PillarFindingsBucketSummarySchema,
        P7_COMPRADORES: PillarFindingsBucketSummarySchema,
        UBICACION: PillarFindingsBucketSummarySchema,
    }),
    totalCriticalPresent: z.number().int().nonnegative(),
    totalCriticalRequired: z.number().int().nonnegative(),
    totalCriticalMissing: z.number().int().nonnegative(),
    totalConflicts: z.number().int().nonnegative(),
    totalBlocking: z.number().int().nonnegative(),
    totalClarificationsPending: z.number().int().nonnegative(),
    evaluatedAtMs: z.number().int().nonnegative(),
});
export type FindingsSummary = z.infer<typeof FindingsSummarySchema>;

export const TgrPatentStatusSchema = z.enum(['VALID', 'DUE_MARCH', 'OVERDUE', 'MISSING']);
export type TgrPatentStatus = z.infer<typeof TgrPatentStatusSchema>;

export const TgrDocumentSubtypeSchema = z.enum(['CERTIFICADO_PAGO', 'COMPROBANTE_TRANSACCION']);
export type TgrDocumentSubtype = z.infer<typeof TgrDocumentSubtypeSchema>;

export const ExploitationTitleTypeSchema = z.enum([
    'OWNED',
    'LEASE',
    'SUBLEASE',
    'CESSION',
    'PURCHASE_SALE',
    'PROMISE_OF_SALE',
    'PURCHASE_OPTION_ART169',
    'UNILATERAL_PURCHASE_OPTION',
    'EXPLOITATION_CONTRACT',
    'USUFRUCT',
    'COMODATO',
    'SPECIAL_MANDATE',
    'MANDATE_OR_CESSION',
    'OTHER_NOTARIZED_TITLE',
]);
export type ExploitationTitleType = z.infer<typeof ExploitationTitleTypeSchema>;

export const ThirdPartyContractTypeSchema = z.enum([
    'LEASE',
    'SUBLEASE',
    'CESSION',
    'PURCHASE_SALE',
    'PROMISE_OF_SALE',
    'PURCHASE_OPTION_ART169',
    'UNILATERAL_PURCHASE_OPTION',
    'EXPLOITATION_CONTRACT',
    'USUFRUCT',
    'COMODATO',
    'SPECIAL_MANDATE',
    'MANDATE_OR_CESSION',
    'OTHER_NOTARIZED_TITLE',
]);
export type ThirdPartyContractType = z.infer<typeof ThirdPartyContractTypeSchema>;

export const ProjectAlertSummaryItemSchema = z.object({
    alertId: z.string().trim().min(1).max(128),
    category: z.string().trim().min(1).max(80),
    ruleCode: z.string().trim().max(80).optional(),
    severity: DynamicFactSeveritySchema,
    blocking: z.boolean().optional(),
    remediationTab: RemediationTabSchema.optional(),
    title: z.string().trim().min(1).max(220),
    dueDate: IsoDateStringSchema.nullable().optional(),
    daysRemaining: z.number().int().nullable().optional(),
});
export type ProjectAlertSummaryItem = z.infer<typeof ProjectAlertSummaryItemSchema>;

export const ProjectAlertsSummarySchema = z.object({
    openCount: z.number().int().nonnegative(),
    criticalCount: z.number().int().nonnegative(),
    attentionCount: z.number().int().nonnegative(),
    blockingCount: z.number().int().nonnegative().optional(),
    openGapsCount: z.number().int().nonnegative().optional(),
    operationalEligibility: OperationalEligibilitySchema.optional(),
    realEligibility: OperationalEligibilitySchema.optional(),
    findingsSummary: FindingsSummarySchema.nullable().optional(),
    blockingReasons: z
        .array(
            z.object({
                ruleCode: z.string().trim().max(80),
                title: z.string().trim().max(240),
                remediationTab: RemediationTabSchema.optional(),
            })
        )
        .max(20)
        .optional(),
    topAlerts: z.array(ProjectAlertSummaryItemSchema).max(20).optional(),
    evaluatedAtMs: z.number().int().nonnegative(),
});
export type ProjectAlertsSummary = z.infer<typeof ProjectAlertsSummarySchema>;

export const ProjectOwnershipSummarySchema = z.object({
    isOwn: z.boolean(),
    titleType: ExploitationTitleTypeSchema,
    label: z.string().trim().min(1).max(160),
    cdvIssueDate: IsoDateStringSchema.nullable().optional(),
    cdvObsolete: z.boolean().optional(),
    registeredOwnerName: z.string().trim().max(180).nullable().optional(),
    rolNacionalMinero: z.string().trim().max(64).nullable().optional(),
});
export type ProjectOwnershipSummary = z.infer<typeof ProjectOwnershipSummarySchema>;

export const ProjectInstrumentSummarySchema = z.object({
    instrumentCategory: InstrumentCategorySchema,
    label: z.string().trim().min(1).max(160),
    resolutionNumber: z.string().trim().max(120).nullable().optional(),
    expiryDate: IsoDateStringSchema.nullable().optional(),
    authorizedMonthlyTpm: z.number().nonnegative().nullable().optional(),
    isExpired: z.boolean().optional(),
});
export type ProjectInstrumentSummary = z.infer<typeof ProjectInstrumentSummarySchema>;

export const ClarificationResolutionStatusSchema = z.enum([
    'RESOLVED_BY_DOC',
    'ATTACHED_PENDING_REVIEW',
]);
export type ClarificationResolutionStatus = z.infer<
    typeof ClarificationResolutionStatusSchema
>;

export const ClarificationDocumentSchema = z.object({
    clarificationId: z.string().trim().min(1).max(80).optional(),
    findingId: z.string().trim().max(160).nullable().optional(),
    linkedAlertCode: z.string().trim().min(2).max(80),
    linkedAlertId: z.string().trim().max(120).optional(),
    casSha256: Sha256HexSchema,
    filename: z.string().trim().min(1).max(240),
    originalBytes: z.number().int().nonnegative(),
    optimizedBytes: z.number().int().nonnegative(),
    savingsPct: z.number().min(0).max(100),
    documentTitle: z.string().trim().max(200).optional(),
    extractedSummary: z.string().trim().max(1000).optional(),
    verifiedEffectiveExpiryDate: IsoDateStringSchema.nullable().optional(),
    verifiedGrantorOrHolderName: z.string().trim().max(200).nullable().optional(),
    rolNacionalMinero: z.string().trim().max(64).nullable().optional(),
    surfaceHa: z.number().nonnegative().max(1_000_000).nullable().optional(),
    resolutionStatus: ClarificationResolutionStatusSchema.default('ATTACHED_PENDING_REVIEW'),
    uploadedAtIso: z.string().trim().max(40).optional(),
});
export type ClarificationDocument = z.infer<typeof ClarificationDocumentSchema>;

export const OfftakeSummarySchema = z.object({
    activeContractCount: z.number().int().nonnegative().default(0),
    buyers: z.array(z.string().trim().max(160)).max(30).default([]),
    totalMonthlyTms: z.number().nonnegative().nullable().optional().default(null),
    earliestExpiryDate: IsoDateStringSchema.nullable().optional().default(null),
});
export type OfftakeSummary = z.infer<typeof OfftakeSummarySchema>;

export const EnamiSummarySchema = z.object({
    activeContractCount: z.number().int().nonnegative().default(0),
    totalMonthlyTms: z.number().nonnegative().nullable().optional().default(null),
    earliestExpiryDate: IsoDateStringSchema.nullable().optional().default(null),
    buyers: z.array(z.string().trim().max(160)).max(30).optional(),
    enabledPlants: z.array(z.string().trim().max(120)).max(30).optional(),
});
export type EnamiSummary = z.infer<typeof EnamiSummarySchema>;

export const BuyersSummarySchema = z.object({
    activeContractCount: z.number().int().nonnegative().default(0),
    totalMonthlyTms: z.number().nonnegative().nullable().optional().default(null),
    earliestExpiryDate: IsoDateStringSchema.nullable().optional().default(null),
    buyers: z.array(z.string().trim().max(160)).max(30).optional(),
    enabledPlants: z.array(z.string().trim().max(120)).max(30).optional(),
});
export type BuyersSummary = z.infer<typeof BuyersSummarySchema>;

export const MiningProjectProfileSchema = z.object({
    projectId: z.string().min(1).max(128),
    tenantId: z.string().min(1).max(128),
    projectName: z.string().trim().min(2).max(180),
    projectCode: z.string().trim().max(40).optional().default(''),
    countryCode: z.literal('CL').default('CL'),
    region: z.string().trim().max(100).optional().default(''),
    commune: z.string().trim().max(100).optional().default(''),
    mineralTargets: z.array(z.string().trim().min(1).max(40)).max(12).optional().default([]),
    geoFix: CanonicalGeoFixSchema.nullable().optional(),
    regulatoryStage: RegulatoryStageSchema.default('DESIGN_NO_EXPLOITATION'),
    designTargetInstrument: DesignTargetInstrumentSchema.nullable().optional(),
    designModuleStatus: DesignModuleStatusSchema.optional(),
    operationalStatus: ProjectOperationalStatusSchema.default('ACTIVE'),
    primaryManagerUid: z.string().trim().max(128).nullable().default(null),
    actingManagerUid: z.string().trim().max(128).nullable().default(null),
    actingValidUntil: IsoDateStringSchema.nullable().default(null),
    effectiveManagerUid: z.string().trim().max(128).nullable().default(null),
    assignedMemberIds: z.array(z.string().trim().min(1).max(128)).optional().default([]),
    sernageomin: SernageominMetadataSchema.optional().default({
        resolutionNumber: '',
        closurePlanResolution: '',
        closurePlanType: 'PENDING',
        rcaNumber: '',
    }),
    enamiPadron: EnamiPadronStatusSchema.optional().default({
        enrolled: false,
        padronNumber: '',
        enabledPlants: [],
        modality: 'NONE',
        authorizedMinerals: [],
        coordsCertPre1983Attached: false,
        authorizedTransporters: [],
        kairosRef: '',
        documents: [],
    }),
    offtakeSummary: OfftakeSummarySchema.optional(),
    enamiSummary: EnamiSummarySchema.optional(),
    buyersSummary: BuyersSummarySchema.optional(),
    instrumentDigest: InstrumentDigestSchema.nullable().optional(),
    alertsSummary: ProjectAlertsSummarySchema.nullable().optional(),
    findings: z.array(PillarFindingSchema).optional(),
    findingsSummary: FindingsSummarySchema.nullable().optional(),
    operationalEligibility: OperationalEligibilitySchema.optional(),
    realEligibility: OperationalEligibilitySchema.optional(),
    ownershipSummary: ProjectOwnershipSummarySchema.nullable().optional(),
    instrumentSummary: ProjectInstrumentSummarySchema.nullable().optional(),
    hasLocation: z.boolean().optional(),
    lifecycleState: ProjectLifecycleStateSchema.optional(),
    hasExactLocation: z.boolean().optional(),
    locationPrecision: ProjectLocationPrecisionSchema.optional(),
    fieldProvenance: z.record(z.string(), FieldProvenanceEntrySchema).optional(),
    elevationM: z.number().finite().min(-1000).max(12000).nullable().optional(),
    hipobariaDs594Active: z.boolean().optional(),
    coverMediaUrl: z.string().trim().max(1024).nullable().optional(),
    kmzAsset: KmzGeometrySummarySchema.nullable().optional(),
    effectiveLegalExpiryDate: IsoDateStringSchema.nullable().optional(),
    effectiveLegalExpirySource: z
        .enum(['INSTRUMENT', 'CLOSURE_PLAN', 'THIRD_PARTY_CONTRACT'])
        .nullable()
        .optional(),
    clarificationDocuments: z.array(ClarificationDocumentSchema).max(20).optional(),
    passiveModuleSnapshot: PassiveModuleSnapshotSchema.optional(),
    createdAt: z.union([z.number(), z.string()]).optional(),
    updatedAt: z.union([z.number(), z.string()]).optional(),
    createdByUid: z.string().optional(),
});
export type MiningProjectProfile = z.infer<typeof MiningProjectProfileSchema>;

export const CreateMiningProjectPayloadSchema = z.object({
    projectName: z.string().trim().min(2).max(180),
    projectCode: z.string().trim().max(40).optional().default(''),
    countryCode: z.literal('CL').default('CL'),
    region: z.string().trim().max(100).optional().default(''),
    commune: z.string().trim().max(100).optional().default(''),
    mineralTargets: z.array(z.string().trim().min(1).max(40)).max(12).optional().default([]),
    geoFix: CanonicalGeoFixSchema.nullable().optional(),
    regulatoryStage: RegulatoryStageSchema.default('DESIGN_NO_EXPLOITATION'),
    designTargetInstrument: DesignTargetInstrumentSchema.nullable().optional(),
    designModuleStatus: DesignModuleStatusSchema.optional(),
    operationalStatus: ProjectOperationalStatusSchema.optional().default('ACTIVE'),
    primaryManagerUid: z.string().trim().max(128).nullable().optional(),
    sernageomin: SernageominMetadataSchema.partial().optional(),
    enamiPadron: EnamiPadronStatusSchema.partial().optional(),
    instrumentDigest: InstrumentDigestSchema.nullable().optional(),
    kmzAsset: KmzGeometrySummarySchema.nullable().optional(),
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type CreateMiningProjectPayload = z.infer<typeof CreateMiningProjectPayloadSchema>;

export const CreateDraftProjectPayloadSchema = z.object({
    projectName: z.string().trim().min(2).max(160),
    region: z.string().trim().max(100).optional(),
    commune: z.string().trim().max(100).optional(),
    regulatoryStage: RegulatoryStageSchema.optional(),
});
export type CreateDraftProjectPayload = z.infer<typeof CreateDraftProjectPayloadSchema>;

export const UpdateMiningProjectPayloadSchema = z.object({
    projectName: z.string().trim().min(2).max(180).optional(),
    projectCode: z.string().trim().max(40).optional(),
    region: z.string().trim().max(100).optional(),
    commune: z.string().trim().max(100).optional(),
    mineralTargets: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
    geoFix: CanonicalGeoFixSchema.nullable().optional(),
    regulatoryStage: RegulatoryStageSchema.optional(),
    designTargetInstrument: DesignTargetInstrumentSchema.nullable().optional(),
    designModuleStatus: DesignModuleStatusSchema.optional(),
    operationalStatus: ProjectOperationalStatusSchema.optional(),
    sernageomin: SernageominMetadataSchema.partial().optional(),
    enamiPadron: EnamiPadronStatusSchema.partial().optional(),
    instrumentDigest: InstrumentDigestSchema.nullable().optional(),
    kmzAsset: KmzGeometrySummarySchema.nullable().optional(),
    elevationM: z.number().finite().min(-1000).max(12000).nullable().optional(),
    hipobariaDs594Active: z.boolean().optional(),
    coverMediaUrl: z.string().trim().max(1024).nullable().optional(),
    activateDraft: z.boolean().optional(),
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type UpdateMiningProjectPayload = z.infer<typeof UpdateMiningProjectPayloadSchema>;

// ── 4. Propiedad Minera y Explotación por Terceros (`mining_tenures`) ────────

export const ConcessionTypeSchema = z.enum(['EXPLOITATION', 'EXPLORATION']);
export type ConcessionType = z.infer<typeof ConcessionTypeSchema>;

export const MiningCrsDatumSchema = z.enum(['SIRGAS-Chile', 'WGS84', 'PSAD56']);
export type MiningCrsDatum = z.infer<typeof MiningCrsDatumSchema>;

export const ThirdPartyMiningContractSchema = z.object({
    contractType: ThirdPartyContractTypeSchema,
    customTitleLabel: z.string().trim().max(160).nullable().optional(),
    grantorName: z.string().trim().min(2).max(180),
    grantorTaxId: z.string().trim().max(32).optional().default(''),
    operatorName: z.string().trim().max(180).nullable().optional(),
    operatorTaxId: z.string().trim().max(32).nullable().optional(),
    startDate: IsoDateStringSchema.nullable().optional(),
    endDate: IsoDateStringSchema.nullable().optional(),
    isIndefinite: z.boolean().optional(),
    relativeTermRule: z.string().trim().max(240).optional(),
    renewable: z.boolean().optional(),
    inscriptionDate: z.string().trim().max(32).nullable().optional(),
    notificationDate: z.string().trim().max(32).nullable().optional(),
    lastRenewalConfirmedAt: z.string().trim().max(48).nullable().optional(),
    lastRenewalConfirmedBy: z.string().trim().max(128).nullable().optional(),
    renewalConfirmations: z
        .array(
            z.object({
                confirmedAt: z.string(),
                confirmedByUid: z.string(),
                confirmedByEmail: z.string().optional(),
                previousEndDate: z.string().nullable().optional(),
                newEndDate: z.string(),
                note: z.string().max(300).optional(),
                stepUpChallengeId: z.string().optional(),
            })
        )
        .max(30)
        .optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    notaryOrRegistryRef: z.string().trim().max(160).optional().default(''),
    repertorioNumber: z.string().trim().max(80).nullable().optional(),
    notarizationDate: IsoDateStringSchema.nullable().optional(),
    hipotecasInscribed: z.boolean().default(false),
    hasCommercialFacultyEnami: z.boolean().nullable().optional(),
    patentPayerParty: z.enum(['GRANTOR', 'OPERATOR', 'SHARED', 'UNSPECIFIED']).nullable().optional(),
    executiveSummary: z.string().trim().max(4000).nullable().optional(),
    dynamicFactsRefId: z.string().trim().max(128).nullable().optional(),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    criticalFacts: z.array(DynamicContractFactSchema).max(200).optional(),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).optional(),
    contractCasSha256: Sha256HexSchema.nullable().optional(),
    downloadUrl: z.string().trim().max(1024).nullable().optional(),
    fileName: z.string().trim().max(240).nullable().optional(),
    originalBytes: z.number().int().nonnegative().optional(),
    optimizedBytes: z.number().int().nonnegative().optional(),
    savingsPct: z.number().min(0).max(100).optional(),
});
export type ThirdPartyMiningContract = z.infer<typeof ThirdPartyMiningContractSchema>;
export const ThirdPartyContractSchema = ThirdPartyMiningContractSchema;
export type ThirdPartyContract = ThirdPartyMiningContract;

export const MiningTenureSchema = z
    .object({
        tenureId: z.string().min(1).max(128).optional(),
        projectId: z.string().min(1).max(128),
        tenantId: z.string().min(1).max(128).optional(),
        conservadorMinas: z.string().trim().max(140).optional().default(''),
        registroTipo: z.enum(['PROPIEDAD', 'DESCUBRIMIENTOS']).nullable().optional(),
        fojas: z.string().trim().max(40).optional().default(''),
        vuelta: z.boolean().nullable().optional(),
        numero: z.string().trim().max(40).optional().default(''),
        anio: z.number().int().min(1900).max(2100).nullable().optional(),
        concessionName: z.string().trim().max(180).optional().default(''),
        cantidadPertenencias: z.number().int().positive().max(10_000).nullable().optional(),
        concessionType: ConcessionTypeSchema.default('EXPLOITATION'),
        commune: z.string().trim().max(100).optional().default(''),
        region: z.string().trim().max(100).optional().default(''),
        surfaceHa: z.number().nonnegative().max(1_000_000).nullable().optional(),
        rolNacionalMinero: z.string().trim().max(64).optional().default(''),
        crsDatum: MiningCrsDatumSchema.default('SIRGAS-Chile'),
        registeredOwnerName: z.string().trim().max(180).optional().default(''),
        registeredOwnerTaxId: z.string().trim().max(32).optional().default(''),
        cdvIssueDate: IsoDateStringSchema.nullable().optional(),
        cdvFreshnessStatus: CdvFreshnessStatusSchema.nullable().optional(),
        cdvAdditionalFacts: z.array(DynamicContractFactSchema).max(100).optional(),
        cdvCasSha256: Sha256HexSchema.nullable().optional(),
        cdvDownloadUrl: z.string().trim().max(1024).nullable().optional(),
        cdvFileName: z.string().trim().max(240).nullable().optional(),
        cdvOriginalBytes: z.number().int().nonnegative().optional(),
        cdvOptimizedBytes: z.number().int().nonnegative().optional(),
        cdvSavingsPct: z.number().min(0).max(100).optional(),
        hipotecasCertCasSha256: Sha256HexSchema.nullable().optional(),
        mensuraCasSha256: Sha256HexSchema.nullable().optional(),
        tgrPatentPaidYears: z.array(z.number().int().min(2000).max(2100)).max(10).optional().default([]),
        tgrPatentReducedBenefit: z.boolean().optional().default(false),
        tgrPatentCasSha256: Sha256HexSchema.nullable().optional(),
        tgrPatentDownloadUrl: z.string().trim().max(1024).nullable().optional(),
        tgrPatentFileName: z.string().trim().max(240).nullable().optional(),
        tgrPatentOriginalBytes: z.number().int().nonnegative().optional(),
        tgrPatentOptimizedBytes: z.number().int().nonnegative().optional(),
        tgrPatentSavingsPct: z.number().min(0).max(100).optional(),
        tgrPatentFolio: z.string().trim().max(80).nullable().optional(),
        tgrPatentPaymentDate: IsoDateStringSchema.nullable().optional(),
        tgrPatentPeriodEndDate: IsoDateStringSchema.nullable().optional(),
        tgrPatentStatus: TgrPatentStatusSchema.nullable().optional(),
        tgrPatentConcessionName: z.string().trim().max(180).nullable().optional(),
        tgrPatentCommune: z.string().trim().max(100).nullable().optional(),
        tgrDocumentSubtype: TgrDocumentSubtypeSchema.nullable().optional(),
        tgrCertificateNumber: z.string().trim().max(64).nullable().optional(),
        tgrPayerName: z.string().trim().max(200).nullable().optional(),
        tgrPayerTaxId: z.string().trim().max(32).nullable().optional(),
        tgrCantidadPertenencias: z.number().int().positive().max(10000).nullable().optional(),
        tgrUbicacionPertenencia: z.string().trim().max(240).nullable().optional(),
        tgrRegistroTipo: z.enum(['PROPIEDAD', 'DESCUBRIMIENTOS']).nullable().optional(),
        tgrFojas: z.string().trim().max(32).nullable().optional(),
        tgrNumero: z.string().trim().max(32).nullable().optional(),
        tgrAnio: z.number().int().min(1900).max(2100).nullable().optional(),
        tgrConservadorComuna: z.string().trim().max(120).nullable().optional(),
        tgrTasaAnual: z.string().trim().max(64).nullable().optional(),
        tgrValorUtm: z.number().nonnegative().max(1_000_000).nullable().optional(),
        tgrValorUtmMesPago: z.number().nonnegative().max(10_000_000).nullable().optional(),
        tgrTotalPagadoClp: z.number().nonnegative().max(100_000_000_000).nullable().optional(),
        tgrSancionArt149Clp: z.number().nonnegative().max(100_000_000_000).nullable().optional(),
        tgrLatePaymentWithSurcharge: z.boolean().nullable().optional(),
        tgrCurrency: z.string().trim().max(16).nullable().optional(),
        tgrReceiptCasSha256: Sha256HexSchema.nullable().optional(),
        tgrReceiptFilename: z.string().trim().max(240).nullable().optional(),
        tgrReceiptFolio: z.string().trim().max(64).nullable().optional(),
        tgrReceiptPaidYear: z.number().int().min(1990).max(2100).nullable().optional(),
        tgrReceiptDueDate: IsoDateStringSchema.nullable().optional(),
        tgrReceiptPaymentDate: IsoDateStringSchema.nullable().optional(),
        tgrReceiptTotalPaidClp: z.number().nonnegative().max(100_000_000_000).nullable().optional(),
        tgrReceiptBankInstitution: z.string().trim().max(120).nullable().optional(),
        tgrReceiptTransactionId: z.string().trim().max(80).nullable().optional(),
        tgrReceiptPayerTaxId: z.string().trim().max(32).nullable().optional(),
        tgrReceiptOriginalBytes: z.number().int().nonnegative().nullable().optional(),
        tgrReceiptOptimizedBytes: z.number().int().nonnegative().nullable().optional(),
        tgrReceiptSavingsPct: z.number().min(0).max(100).nullable().optional(),
        ownershipMatchStatus: OwnershipMatchStatusSchema.nullable().optional(),
        exploitationTitleType: ExploitationTitleTypeSchema.default('OWNED'),
        thirdPartyContract: ThirdPartyMiningContractSchema.nullable().optional(),
        permitExpiryDate: IsoDateStringSchema.nullable().optional(),
        effectiveLegalExpiryDate: IsoDateStringSchema.nullable().optional(),
        createdAt: z.union([z.number(), z.string()]).optional(),
        updatedAt: z.union([z.number(), z.string()]).optional(),
    })
    .superRefine((data, ctx) => {
        if (
            data.exploitationTitleType === 'PURCHASE_OPTION_ART169' &&
            data.thirdPartyContract &&
            data.thirdPartyContract.hipotecasInscribed !== true
        ) {
            ctx.addIssue({
                code: 'custom',
                path: ['thirdPartyContract', 'hipotecasInscribed'],
                message:
                    'Opción de Compra Art. 169 del Código de Minería requiere inscripción en Registro de Hipotecas y Gravámenes.',
            });
        }
    });
export type MiningTenure = z.infer<typeof MiningTenureSchema>;
export const MiningTenureRecordSchema = MiningTenureSchema;
export type MiningTenureRecord = MiningTenure;

export const OnboardingTenureInputSchema = z.object({
    conservadorMinas: z.string().trim().max(140).optional().default(''),
    registroTipo: z.enum(['PROPIEDAD', 'DESCUBRIMIENTOS']).nullable().optional(),
    fojas: z.string().trim().max(40).optional().default(''),
    vuelta: z.boolean().nullable().optional(),
    numero: z.string().trim().max(40).optional().default(''),
    anio: z.number().int().min(1900).max(2100).nullable().optional(),
    concessionName: z.string().trim().max(180).optional().default(''),
    cantidadPertenencias: z.number().int().positive().max(10_000).nullable().optional(),
    concessionType: ConcessionTypeSchema.optional().default('EXPLOITATION'),
    commune: z.string().trim().max(100).optional().default(''),
    region: z.string().trim().max(100).optional().default(''),
    surfaceHa: z.number().nonnegative().max(1_000_000).nullable().optional(),
    rolNacionalMinero: z.string().trim().max(64).optional().default(''),
    crsDatum: MiningCrsDatumSchema.optional().default('SIRGAS-Chile'),
    registeredOwnerName: z.string().trim().max(180).optional().default(''),
    registeredOwnerTaxId: z.string().trim().max(32).optional().default(''),
    cdvIssueDate: IsoDateStringSchema.nullable().optional(),
    cdvFreshnessStatus: CdvFreshnessStatusSchema.nullable().optional(),
    cdvAdditionalFacts: z.array(DynamicContractFactSchema).max(100).optional(),
    cdvCasSha256: Sha256HexSchema.nullable().optional(),
    cdvDownloadUrl: z.string().trim().max(1024).nullable().optional(),
    cdvFileName: z.string().trim().max(240).nullable().optional(),
    cdvOriginalBytes: z.number().int().nonnegative().optional(),
    cdvOptimizedBytes: z.number().int().nonnegative().optional(),
    cdvSavingsPct: z.number().min(0).max(100).optional(),
    tgrPatentPaidYears: z.array(z.number().int().min(2000).max(2100)).max(10).optional().default([]),
    tgrPatentReducedBenefit: z.boolean().optional().default(false),
    tgrPatentCasSha256: Sha256HexSchema.nullable().optional(),
    tgrPatentDownloadUrl: z.string().trim().max(1024).nullable().optional(),
    tgrPatentFileName: z.string().trim().max(240).nullable().optional(),
    tgrPatentOriginalBytes: z.number().int().nonnegative().optional(),
    tgrPatentOptimizedBytes: z.number().int().nonnegative().optional(),
    tgrPatentSavingsPct: z.number().min(0).max(100).optional(),
    tgrPatentFolio: z.string().trim().max(80).nullable().optional(),
    tgrPatentPaymentDate: IsoDateStringSchema.nullable().optional(),
    tgrPatentPeriodEndDate: IsoDateStringSchema.nullable().optional(),
    tgrPatentStatus: TgrPatentStatusSchema.nullable().optional(),
    tgrPatentConcessionName: z.string().trim().max(180).nullable().optional(),
    tgrPatentCommune: z.string().trim().max(100).nullable().optional(),
    tgrDocumentSubtype: TgrDocumentSubtypeSchema.nullable().optional(),
    tgrCertificateNumber: z.string().trim().max(64).nullable().optional(),
    tgrPayerName: z.string().trim().max(200).nullable().optional(),
    tgrPayerTaxId: z.string().trim().max(32).nullable().optional(),
    tgrCantidadPertenencias: z.number().int().positive().max(10000).nullable().optional(),
    tgrUbicacionPertenencia: z.string().trim().max(240).nullable().optional(),
    tgrRegistroTipo: z.enum(['PROPIEDAD', 'DESCUBRIMIENTOS']).nullable().optional(),
    tgrFojas: z.string().trim().max(32).nullable().optional(),
    tgrNumero: z.string().trim().max(32).nullable().optional(),
    tgrAnio: z.number().int().min(1900).max(2100).nullable().optional(),
    tgrConservadorComuna: z.string().trim().max(120).nullable().optional(),
    tgrTasaAnual: z.string().trim().max(64).nullable().optional(),
    tgrValorUtm: z.number().nonnegative().max(1_000_000).nullable().optional(),
    tgrValorUtmMesPago: z.number().nonnegative().max(10_000_000).nullable().optional(),
    tgrTotalPagadoClp: z.number().nonnegative().max(100_000_000_000).nullable().optional(),
    tgrSancionArt149Clp: z.number().nonnegative().max(100_000_000_000).nullable().optional(),
    tgrLatePaymentWithSurcharge: z.boolean().nullable().optional(),
    tgrReceiptCasSha256: Sha256HexSchema.nullable().optional(),
    tgrReceiptFilename: z.string().trim().max(240).nullable().optional(),
    tgrReceiptFolio: z.string().trim().max(64).nullable().optional(),
    tgrReceiptPaidYear: z.number().int().min(1990).max(2100).nullable().optional(),
    tgrReceiptDueDate: IsoDateStringSchema.nullable().optional(),
    tgrReceiptPaymentDate: IsoDateStringSchema.nullable().optional(),
    tgrReceiptTotalPaidClp: z.number().nonnegative().max(100_000_000_000).nullable().optional(),
    tgrReceiptBankInstitution: z.string().trim().max(120).nullable().optional(),
    tgrReceiptTransactionId: z.string().trim().max(80).nullable().optional(),
    tgrReceiptPayerTaxId: z.string().trim().max(32).nullable().optional(),
    tgrReceiptOriginalBytes: z.number().int().nonnegative().nullable().optional(),
    tgrReceiptOptimizedBytes: z.number().int().nonnegative().nullable().optional(),
    tgrReceiptSavingsPct: z.number().min(0).max(100).nullable().optional(),
    ownershipMatchStatus: OwnershipMatchStatusSchema.nullable().optional(),
    exploitationTitleType: ExploitationTitleTypeSchema.optional().default('OWNED'),
    thirdPartyContract: ThirdPartyMiningContractSchema.nullable().optional(),
});
export type OnboardingTenureInput = z.infer<typeof OnboardingTenureInputSchema>;

const OnboardingTgrDocumentSchema = z.object({
    casSha256: Sha256HexSchema,
    downloadUrl: z.string().trim().max(1024).nullable().optional(),
    fileName: z.string().trim().max(240).nullable().optional(),
    originalBytes: z.number().int().nonnegative(),
    optimizedBytes: z.number().int().nonnegative(),
    savingsPct: z.number().min(0).max(100),
    documentSubtype: TgrDocumentSubtypeSchema.nullable().optional(),
    extractedFacts: z.array(DynamicContractFactSchema).max(120).optional(),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(50).optional(),
});

export const ProjectOnboardingCommitPayloadSchema = z
    .object({
        // Paso 1: Identificación base
        projectName: z.string().trim().min(2).max(180),
        projectCode: z.string().trim().max(40).optional().default(''),
        countryCode: z.literal('CL').default('CL'),
        region: z.string().trim().max(100).optional().default(''),
        commune: z.string().trim().max(100).optional().default(''),
        mineralTargets: z.array(z.string().trim().min(1).max(40)).max(12).optional().default([]),
        geoFix: CanonicalGeoFixSchema.nullable().optional(),
        // Paso 2: CDV + cruce automático de titularidad
        tenure: OnboardingTenureInputSchema.nullable().optional(),
        ownershipMatch: OwnershipMatchResultSchema.nullable().optional(),
        cdvDocument: z
            .object({
                casSha256: Sha256HexSchema,
                downloadUrl: z.string().trim().max(1024).nullable().optional(),
                fileName: z.string().trim().max(240).nullable().optional(),
                originalBytes: z.number().int().nonnegative(),
                optimizedBytes: z.number().int().nonnegative(),
                savingsPct: z.number().min(0).max(100),
                extractedFacts: z.array(DynamicContractFactSchema).max(120).optional(),
                extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(50).optional(),
            })
            .nullable()
            .optional(),
        declaredOwnershipMode: z.enum(['OWNED', 'THIRD_PARTY']).optional(),
        // Canal separado: Patente Minera TGR
        tgrPatentDocument: OnboardingTgrDocumentSchema.nullable().optional(),
        tgrReceiptDocument: OnboardingTgrDocumentSchema.nullable().optional(),
        // Paso 3 (opcional si tercero): Título Notariado Habilitante ad-hoc
        thirdPartyContract: ThirdPartyMiningContractSchema.nullable().optional(),
        thirdPartyDocument: z
            .object({
                casSha256: Sha256HexSchema,
                downloadUrl: z.string().trim().max(1024).nullable().optional(),
                fileName: z.string().trim().max(240).nullable().optional(),
                originalBytes: z.number().int().nonnegative(),
                optimizedBytes: z.number().int().nonnegative(),
                savingsPct: z.number().min(0).max(100),
                executiveSummary: z.string().trim().max(4000).nullable().optional(),
                criticalFacts: z.array(DynamicContractFactSchema).max(200).optional(),
                privateEconomicFacts: z.array(DynamicContractFactSchema).max(120).optional(),
                extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).optional(),
            })
            .nullable()
            .optional(),
        // Paso 4: Etapa / Instrumento (PROYECTO_DISENO | PEC | DECLARACION_MINERA)
        instrumentCategory: InstrumentCategorySchema,
        regulatoryStage: RegulatoryStageSchema.optional(),
        designTargetInstrument: DesignTargetInstrumentSchema.nullable().optional(),
        designModuleStatus: DesignModuleStatusSchema.optional(),
        sernageomin: SernageominMetadataSchema.partial().optional(),
        instrumentDigest: InstrumentDigestSchema.nullable().optional(),
        // Opcional: KMZ / KML cargado durante el alta
        kmzAsset: KmzGeometrySummarySchema.nullable().optional(),
        // Paso 6: Mesa Única de Cierre y Aclaración Documental
        clarificationDocuments: z.array(ClarificationDocumentSchema).max(20).optional().default([]),
        // HITL + Step-Up OTP único
        confirmationKeyword: z.literal('ACTUALIZAR'),
        stepUpProof: z.string().trim().min(16).max(256),
    })
    .superRefine((data, ctx) => {
        if (data.instrumentCategory === 'PROYECTO_DISENO' && !data.designTargetInstrument) {
            ctx.addIssue({
                code: 'custom',
                path: ['designTargetInstrument'],
                message:
                    'Cuando instrumentCategory es PROYECTO_DISENO debe declarar designTargetInstrument (PEC o DECLARACION_MINERA).',
            });
        }
    });
export type ProjectOnboardingCommitPayload = z.input<typeof ProjectOnboardingCommitPayloadSchema>;

export const OnboardingAuditPayloadSchema = z.object({
    projectName: z.string().trim().max(180).optional().default(''),
    instrumentCategory: InstrumentCategorySchema.optional().default('PROYECTO_DISENO'),
    designTargetInstrument: DesignTargetInstrumentSchema.nullable().optional(),
    tenure: OnboardingTenureInputSchema.nullable().optional(),
    hasCdvDocument: z.boolean().optional().default(false),
    hasTgrCertificate: z.boolean().optional().default(false),
    hasTgrReceipt: z.boolean().optional().default(false),
    hasThirdPartyDocument: z.boolean().optional().default(false),
    hasInstrumentDocument: z.boolean().optional().default(false),
    sernageomin: z
        .object({
            resolutionNumber: z.string().trim().max(80).optional(),
            resolutionDate: IsoDateStringSchema.nullable().optional(),
            expiryDate: IsoDateStringSchema.nullable().optional(),
            authorizedMonthlyTpm: z.number().nonnegative().nullable().optional(),
        })
        .nullable()
        .optional(),
    clarificationDocuments: z.array(ClarificationDocumentSchema).max(20).optional().default([]),
});
export type OnboardingAuditPayload = z.infer<typeof OnboardingAuditPayloadSchema>;

export const ExtractDocumentPreviewPayloadSchema = z.object({
    casSha256: Sha256HexSchema,
    documentKind: z
        .enum([
            'CDV',
            'PATENTE_TGR',
            'CONTRATO_TERCERO',
            'PEC',
            'DECLARACION_MINERA',
            'ACLARACION_DOCUMENTAL',
        ])
        .optional(),
    hintCategory: z.string().trim().max(64).optional(),
    slotHint: DocumentSlotHintSchema.nullable().optional(),
    originalFilename: z.string().trim().max(240).optional(),
    originalBytes: z.number().int().nonnegative().optional(),
    optimizedBytes: z.number().int().nonnegative().optional(),
    savingsPct: z.number().min(0).max(100).optional(),
    projectNameDraft: z.string().trim().max(180).optional(),
    harvestVisuals: z.boolean().optional().default(true),
});
export type ExtractDocumentPreviewPayload = z.infer<typeof ExtractDocumentPreviewPayloadSchema>;

export const UpsertMiningTenurePayloadSchema = z.object({
    tenure: MiningTenureSchema,
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type UpsertMiningTenurePayload = z.infer<typeof UpsertMiningTenurePayloadSchema>;

export const ConfirmThirdPartyRenewalPayloadSchema = z.object({
    newEndDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/),
    renewalNote: z.string().trim().max(300).optional(),
    confirmationKeyword: z.literal('RENOVAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type ConfirmThirdPartyRenewalPayload = z.infer<
    typeof ConfirmThirdPartyRenewalPayloadSchema
>;

export const ResolveTemporalConflictPayloadSchema = z.object({
    findingId: z.string().trim().min(1).max(160),
    field: z.string().trim().min(1).max(120),
    chosenValue: z.string().trim().min(1).max(400),
    sourcePage: z.number().int().min(1).nullable().optional(),
    casSha256: z.string().trim().max(128).nullable().optional(),
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type ResolveTemporalConflictPayload = z.infer<
    typeof ResolveTemporalConflictPayloadSchema
>;

/**
 * Regla vinculante: `effectiveLegalExpiryDate = min(permitExpiryDate, contractEndDate)`.
 * Retorna fecha ISO `YYYY-MM-DD` más restrictiva, o `null` si ninguna fecha está definida.
 */
export function computeEffectiveLegalExpiryDate(
    permitExpiryDate?: string | null,
    contractEndDate?: string | null
): string | null {
    const normalizeDate = (raw?: string | null): { iso: string; ms: number } | null => {
        const clean = String(raw || '').trim();
        if (!clean) return null;
        const dateOnly = clean.slice(0, 10);
        const ms = Date.parse(`${dateOnly}T00:00:00.000Z`);
        if (!Number.isFinite(ms)) return null;
        return { iso: dateOnly, ms };
    };

    const p = normalizeDate(permitExpiryDate);
    const c = normalizeDate(contractEndDate);
    if (p && c) {
        return p.ms <= c.ms ? p.iso : c.iso;
    }
    return p?.iso ?? c?.iso ?? null;
}

export interface MiningTenureEvaluationFlag {
    code:
        | 'EXPLORATION_CANNOT_EXPLOIT'
        | 'THIRD_PARTY_TITLE_REQUIRED'
        | 'CDV_AGING_ENAMI_WARNING'
        | 'CDV_EXPIRED_FOR_ENAMI'
        | 'DATUM_SHIFT_PSAD56'
        | 'CONTRACT_EXPIRED';
    severity: 'ATTENTION' | 'CRITICAL';
    blocking: boolean;
    message: string;
}

/**
 * Valida determinísticamente reglas legales de propiedad minera chilena sobre una pertenencia.
 */
export function evaluateMiningTenureFlags(
    tenure: Pick<
        MiningTenure,
        | 'concessionType'
        | 'registeredOwnerTaxId'
        | 'exploitationTitleType'
        | 'thirdPartyContract'
        | 'cdvIssueDate'
        | 'crsDatum'
    >,
    accountTaxId?: string | null,
    nowMs: number = Date.now()
): MiningTenureEvaluationFlag[] {
    const flags: MiningTenureEvaluationFlag[] = [];
    const cleanTax = (v?: string | null) => String(v || '').replace(/[\s.-]/g, '').toUpperCase();

    if (tenure.concessionType === 'EXPLORATION') {
        flags.push({
            code: 'EXPLORATION_CANNOT_EXPLOIT',
            severity: 'CRITICAL',
            blocking: true,
            message:
                'Concesión de exploración (pedimento/manifestación) no habilita explotación minera productiva.',
        });
    }

    const cleanOwner = cleanTax(tenure.registeredOwnerTaxId);
    const cleanAccount = cleanTax(accountTaxId);
    if (
        cleanAccount &&
        cleanOwner &&
        cleanOwner !== cleanAccount &&
        tenure.exploitationTitleType === 'OWNED'
    ) {
        flags.push({
            code: 'THIRD_PARTY_TITLE_REQUIRED',
            severity: 'CRITICAL',
            blocking: true,
            message:
                'Titular inscrito en CDV difiere del RUT B2B: debe cargar título de explotación por terceros.',
        });
    }

    const cdvMs = Date.parse(`${String(tenure.cdvIssueDate || '').slice(0, 10)}T00:00:00.000Z`);
    if (Number.isFinite(cdvMs)) {
        const ageDays = Math.floor((nowMs - cdvMs) / (24 * 60 * 60 * 1000));
        if (ageDays > 90) {
            flags.push({
                code: 'CDV_EXPIRED_FOR_ENAMI',
                severity: 'CRITICAL',
                blocking: false,
                message: `CDV emitido hace ${ageDays} días supera el tope ENAMI de 90 días.`,
            });
        } else if (ageDays >= 75) {
            flags.push({
                code: 'CDV_AGING_ENAMI_WARNING',
                severity: 'ATTENTION',
                blocking: false,
                message: `CDV emitido hace ${ageDays} días se aproxima al tope ENAMI de 90 días.`,
            });
        }
    }

    if (tenure.crsDatum === 'PSAD56') {
        flags.push({
            code: 'DATUM_SHIFT_PSAD56',
            severity: 'ATTENTION',
            blocking: false,
            message:
                'Datum PSAD56 declarado en acta/mensura: considerar desfase aproximado de 300 m respecto a SIRGAS-Chile / WGS84.',
        });
    }

    if (tenure.thirdPartyContract?.endDate && tenure.thirdPartyContract.renewable !== true) {
        const endMs = Date.parse(`${tenure.thirdPartyContract.endDate.slice(0, 10)}T23:59:59.999Z`);
        if (Number.isFinite(endMs) && nowMs > endMs) {
            flags.push({
                code: 'CONTRACT_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                message:
                    'Contrato de explotación por terceros vencido: la faena debe pasar a estado TITLE_EXPIRED.',
            });
        }
    }

    return flags;
}

// ── 5. Motor Dinámico Caso a Caso (ENAMI & Poderes de Compra — Cero Forms) ───

export const MiningDocumentCategorySchema = z.enum([
    'CARPETA_SII',
    'PODERES_RES_CBR',
    'CDV',
    'CONTRATO_TERCERO',
    'RES_SERNAGEOMIN_DM',
    'RES_SERNAGEOMIN_PM',
    'PATENTE_TGR',
    'ENAMI_PADRON',
    'ENAMI_CONTRACT',
    'ENAMI_CERTIFICATE',
    'ENAMI_ANEXO',
    'PRIVATE_BUYER_CONTRACT',
    'MAQUILA_AGREEMENT',
    'OTRO',
]);
export type MiningDocumentCategory = z.infer<typeof MiningDocumentCategorySchema>;

export const DynamicCrossCheckFlagSchema = z.object({
    flagCode: z.string().trim().min(2).max(80),
    severity: DynamicFactSeveritySchema,
    message: z.string().trim().min(2).max(400),
    relatedEntity: z.string().trim().max(120).optional(),
    sourcePage: z.number().int().min(1).optional(),
});
export type DynamicCrossCheckFlag = z.infer<typeof DynamicCrossCheckFlagSchema>;

export const ContractEffectiveDatesSchema = z.object({
    signedAt: IsoDateStringSchema.nullable().optional(),
    startsAt: IsoDateStringSchema.nullable().optional(),
    endsAt: IsoDateStringSchema.nullable().optional(),
    renewalClause: z.string().trim().max(500).nullable().optional(),
});
export type ContractEffectiveDates = z.infer<typeof ContractEffectiveDatesSchema>;

export const DynamicSectionKindSchema = z.enum([
    'SCOPE',
    'VOLUME',
    'QUALITY_SPECS',
    'DELIVERY',
    'SAMPLING',
    'PRICING',
    'OBLIGATIONS',
    'PENALTIES',
    'GUARANTEES',
    'TERMINATION',
    'OTHER',
]);
export type DynamicSectionKind = z.infer<typeof DynamicSectionKindSchema>;

export const DynamicSectionEvidenceRefSchema = z.object({
    sourcePage: z.number().int().min(1).nullable().optional(),
    verbatimExcerpt: z.string().trim().max(800).nullable().optional(),
});
export type DynamicSectionEvidenceRef = z.infer<typeof DynamicSectionEvidenceRefSchema>;

export const DynamicContractSectionSchema = z.object({
    sectionId: z.string().trim().min(1).max(120),
    heading: z.string().trim().min(1).max(240),
    kind: DynamicSectionKindSchema,
    isPrivateEconomic: z.boolean(),
    items: z.array(DynamicContractFactSchema).max(200).default([]),
    evidenceRef: DynamicSectionEvidenceRefSchema.nullable().optional(),
});
export type DynamicContractSection = z.infer<typeof DynamicContractSectionSchema>;

export const ContractObligationPartySchema = z.enum(['SELLER', 'BUYER', 'BOTH', 'OTHER']);
export type ContractObligationParty = z.infer<typeof ContractObligationPartySchema>;

export const DynamicContractKeyClauseSchema = z.object({
    clauseNumber: z.string().trim().max(64).nullable().optional(),
    title: z.string().trim().min(1).max(240),
    summary: z.string().trim().min(1).max(2000),
    obligationParty: ContractObligationPartySchema.nullable().optional(),
    isPrivateEconomic: z.boolean(),
    sourcePage: z.number().int().min(1).nullable().optional(),
    verbatimExcerpt: z.string().trim().max(800).nullable().optional(),
});
export type DynamicContractKeyClause = z.infer<typeof DynamicContractKeyClauseSchema>;

export const DynamicContractFinancialTermSchema = z.object({
    label: z.string().trim().min(1).max(200),
    value: z.string().trim().min(1).max(600),
    unit: z.string().trim().max(64).nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
    verbatimExcerpt: z.string().trim().max(800).nullable().optional(),
});
export type DynamicContractFinancialTerm = z.infer<typeof DynamicContractFinancialTermSchema>;

export const DynamicContractTableSchema = z.object({
    title: z.string().trim().min(1).max(240),
    headers: z.array(z.string().trim().max(160)).max(30).default([]),
    rows: z.array(z.array(z.string().trim().max(400)).max(30)).max(200).default([]),
    isPrivateEconomic: z.boolean(),
    sourcePage: z.number().int().min(1).nullable().optional(),
});
export type DynamicContractTable = z.infer<typeof DynamicContractTableSchema>;

export const DynamicContractDeliverableSchema = z.object({
    label: z.string().trim().min(1).max(200),
    detail: z.string().trim().min(1).max(1000),
    frequency: z.string().trim().max(120).nullable().optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
});
export type DynamicContractDeliverable = z.infer<typeof DynamicContractDeliverableSchema>;

export const DynamicContractObligationPartySchema = z.enum(['SELLER', 'BUYER', 'BOTH']);
export type DynamicContractObligationParty = z.infer<typeof DynamicContractObligationPartySchema>;

export const DynamicContractObligationSchema = z.object({
    party: DynamicContractObligationPartySchema,
    summary: z.string().trim().min(1).max(1200),
    sourcePage: z.number().int().min(1).nullable().optional(),
});
export type DynamicContractObligation = z.infer<typeof DynamicContractObligationSchema>;

export const DynamicContractPenaltySchema = z.object({
    trigger: z.string().trim().min(1).max(500),
    consequence: z.string().trim().min(1).max(1000),
    isPrivateEconomic: z.boolean(),
    sourcePage: z.number().int().min(1).nullable().optional(),
});
export type DynamicContractPenalty = z.infer<typeof DynamicContractPenaltySchema>;

export const DynamicContractDigestSchema = z.object({
    digestId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    tenantId: z.string().trim().min(1).max(128).optional(),
    documentCategory: MiningDocumentCategorySchema,
    buyerEntityName: z.string().trim().max(200).default(''),
    modality: z.string().trim().min(1).max(160),
    summaryTitle: z.string().trim().max(220).optional(),
    contractTitle: z.string().trim().max(240).nullable().optional(),
    contractTypeLabel: z.string().trim().max(160).nullable().optional(),
    documentLanguage: z.string().trim().max(16).nullable().optional(),
    effectiveDates: ContractEffectiveDatesSchema.nullable().optional(),
    monthlyVolumeLimitTms: z.number().nonnegative().max(10_000_000).nullable().optional(),
    documentSummary: z.string().trim().max(4000).nullable().optional(),
    dynamicSections: z.array(DynamicContractSectionSchema).max(60).optional(),
    keyClauses: z.array(DynamicContractKeyClauseSchema).max(100).optional(),
    financialTerms: z.array(DynamicContractFinancialTermSchema).max(100).optional(),
    tables: z.array(DynamicContractTableSchema).max(40).optional(),
    deliverables: z.array(DynamicContractDeliverableSchema).max(80).optional(),
    obligations: z.array(DynamicContractObligationSchema).max(100).optional(),
    penalties: z.array(DynamicContractPenaltySchema).max(80).optional(),
    amendments: z.array(InstrumentAmendmentSchema).max(60).optional(),
    extensions: z.array(InstrumentExtensionSchema).max(60).optional(),
    criticalFacts: z.array(DynamicContractFactSchema).max(200),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).default([]),
    crossCheckFlags: z.array(DynamicCrossCheckFlagSchema).max(100).default([]),
    supersedes: z.array(SupersedeRecordSchema).max(120).optional(),
    temporalConflicts: z.array(TemporalConflictSchema).max(60).optional(),
    expiryByConcession: z.array(ConcessionExpiryEntrySchema).max(60).optional(),
    renewable: z.boolean().optional(),
    anchorKind: TemporalAnchorKindSchema.optional(),
    casSha256: Sha256HexSchema,
    originalFilename: z.string().trim().max(240).optional(),
    originalBytes: z.number().int().nonnegative(),
    optimizedBytes: z.number().int().nonnegative(),
    savingsPct: z.number().min(0).max(100),
    accessTier: MediaAccessTierSchema.optional().default('CONTRACTUAL_PRIVATE'),
    hitlConfirmed: z.boolean().optional().default(false),
    hitlConfirmedAt: z.union([z.number(), z.string()]).optional(),
    hitlConfirmedByUid: z.string().optional(),
    stepUpChallengeId: z.string().optional(),
    createdAt: z.union([z.number(), z.string()]).optional(),
    updatedAt: z.union([z.number(), z.string()]).optional(),
});
export type DynamicContractDigest = z.infer<typeof DynamicContractDigestSchema>;

export const ExtractProjectDocumentPayloadSchema = z.object({
    casSha256: Sha256HexSchema,
    originalFilename: z.string().trim().max(240).optional(),
    originalBytes: z.number().int().nonnegative().optional(),
    optimizedBytes: z.number().int().nonnegative().optional(),
    savingsPct: z.number().min(0).max(100).optional(),
    hintCategory: MiningDocumentCategorySchema.optional(),
    slotHint: DocumentSlotHintSchema.nullable().optional(),
    accessTier: MediaAccessTierSchema.optional().default('CONTRACTUAL_PRIVATE'),
});
export type ExtractProjectDocumentPayload = z.infer<typeof ExtractProjectDocumentPayloadSchema>;

export const CommitHitlDocumentPayloadSchema = z.object({
    documentCategory: MiningDocumentCategorySchema,
    slotHint: DocumentSlotHintSchema.nullable().optional(),
    accessTier: MediaAccessTierSchema.default('CONTRACTUAL_PRIVATE'),
    casSha256: Sha256HexSchema,
    originalFilename: z.string().trim().max(240).optional(),
    originalBytes: z.number().int().nonnegative(),
    optimizedBytes: z.number().int().nonnegative(),
    savingsPct: z.number().min(0).max(100),
    digest: DynamicContractDigestSchema.optional(),
    approvedFacts: z.array(DynamicContractFactSchema).optional(),
    approvedDeadlines: z.array(DynamicExtractedDeadlineSchema).optional(),
    approvedStructuredPatch: z.record(z.string(), z.unknown()).optional(),
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type CommitHitlDocumentPayload = z.infer<typeof CommitHitlDocumentPayloadSchema>;

// ── 6. Alertas de Cumplimiento, Asignación Gerentes, Step-Up OTP y Topología ─

export const ComplianceAlertCategorySchema = z.enum([
    'SERNAGEOMIN_RESOLUTION',
    'THIRD_PARTY_CONTRACT',
    'THIRD_PARTY_TITLE',
    'CDV_ENAMI_AGING',
    'ENAMI_PADRON',
    'BUYER_CONTRACT_DEADLINE',
    'TGR_PATENT',
    'SIMIN_MONTHLY',
    'TEMP_SUSPENSION_CLOSURE',
    'ACTING_MANAGER_EXPIRY',
    'CONCESSION_STATUS',
    'EFFECTIVE_VALIDITY',
    'DS594_HYPOBARIA',
    'LEGAL_DOCUMENT_DEADLINE',
    'SITE_LOCATION',
    'CROSS_PILLAR_CONFLICT',
]);
export type ComplianceAlertCategory = z.infer<typeof ComplianceAlertCategorySchema>;

export const KnownComplianceAlertRuleCodeSchema = z.enum([
    'INSTRUMENT_EXPIRED',
    'INSTRUMENT_EXPIRING_SOON',
    'INSTRUMENT_EXPIRY_UNVERIFIED',
    'DM_EXCEEDS_1000_TPM_DS1_2024',
    'CLOSURE_PLAN_MISSING',
    'CLOSURE_PLAN_EXPIRED',
    'CLOSURE_PLAN_EXPIRY_UNVERIFIED',
    'CDV_OBSOLETE_90D',
    'CDV_AGING_61_75D',
    'CDV_AGING_76_90D',
    'CDV_ACTIVE_ENCUMBRANCE',
    'THIRD_PARTY_TITLE_MISSING',
    'THIRD_PARTY_TITLE_EXPIRED',
    'RENEWAL_VERIFICATION_REQUIRED',
    'THIRD_PARTY_GRANTOR_CDV_MISMATCH',
    'MISSING_PATENT_PAYER_CLAUSE',
    'INVALID_CHILEAN_RUT_MOD11',
    'POWER_EXPIRED_90D',
    'CONCESSION_EXPLORATION_ONLY',
    'EFFECTIVE_VALIDITY_TRUNCATED',
    'TEMPORAL_CONFLICT_AMBIGUOUS',
    'TGR_PATENT_OVERDUE',
    'COMERCIAL_QUOTA_EXCEEDS_TPM',
    'CROSS_PILLAR_COMMUNE_CONFLICT',
    'CROSS_PILLAR_ROL_CONFLICT',
    'CROSS_PILLAR_SURFACE_CONFLICT',
    'CROSS_PILLAR_PERTENENCIAS_CONFLICT',
    'CROSS_PILLAR_OWNER_CONFLICT',
    'SITE_EXACT_COORDS_MISSING',
    'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY',
    'OFFTAKE_QUOTA_EXCEEDS_SERNAGEOMIN_TPM',
    'PROJECT_IN_DESIGN_NO_EXPLOITATION',
    'PROJECT_TITLE_EXPIRED',
    'EXPLORATION_CONCESSION_NO_EXPLOITATION',
]);
export type KnownComplianceAlertRuleCode = z.infer<typeof KnownComplianceAlertRuleCodeSchema>;

export const ComplianceAlertStatusSchema = z.enum([
    'OPEN',
    'ACKNOWLEDGED',
    'CLARIFIED_PENDING_REVIEW',
    'RESOLVED_BY_DOC',
    'RESOLVED',
    'EXPIRED',
]);
export type ComplianceAlertStatus = z.infer<typeof ComplianceAlertStatusSchema>;

export const ComplianceAlertSchema = z.object({
    alertId: z.string().trim().min(1).max(128),
    findingId: z.string().trim().min(1).max(160).optional(),
    tenantId: z.string().trim().min(1).max(128),
    projectId: z.string().trim().min(1).max(128),
    category: ComplianceAlertCategorySchema,
    kind: PillarFindingKindSchema.optional(),
    ruleCode: z.string().trim().min(2).max(80),
    pillarId: PillarFindingPillarIdSchema.optional(),
    field: z.string().trim().max(120).optional(),
    sources: z.array(PillarFindingSourceSchema).optional(),
    sourcePage: z.number().int().min(1).nullable().optional(),
    severity: DynamicFactSeveritySchema,
    blocking: z.boolean().optional(),
    blockingOperation: z.boolean().optional(),
    remediationTab: RemediationTabSchema.optional(),
    title: z.string().trim().min(2).max(220),
    summary: z.string().trim().max(400).optional(),
    dueDate: IsoDateStringSchema.nullable().optional(),
    daysRemaining: z.number().int().nullable().optional(),
    status: ComplianceAlertStatusSchema.default('OPEN'),
    clarificationDocId: z.string().trim().max(160).nullable().optional(),
    sourceRef: z.string().trim().max(200).optional(),
    sourceEntityId: z.string().trim().max(128).optional(),
    createdAt: z.union([z.number(), z.string()]).optional(),
    updatedAt: z.union([z.number(), z.string()]).optional(),
});
export type ComplianceAlert = z.infer<typeof ComplianceAlertSchema>;

export const AssignProjectManagerSchema = z.object({
    primaryManagerUid: z.string().trim().min(1).max(128),
    actingManagerUid: z.string().trim().min(1).max(128).nullable().optional(),
    actingValidUntil: IsoDateStringSchema.nullable().optional(),
    reason: z.string().trim().max(300).optional().default(''),
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type AssignProjectManagerPayload = z.infer<typeof AssignProjectManagerSchema>;

export const StepUpActionTypeSchema = z.enum([
    'ACCOUNT_PROFILE_UPDATE',
    'KYC_UPDATE',
    'TOPOLOGY_UPGRADE',
    'PROJECT_CREATE',
    'PROJECT_UPDATE',
    'PROJECT_MUTATION',
    'PROJECT_ONBOARDING_COMMIT',
    'TENURE_UPSERT',
    'THIRD_PARTY_RENEWAL_CONFIRM',
    'TEMPORAL_CONFLICT_RESOLVE',
    'DOCUMENT_COMMIT_HITL',
    'MANAGER_ASSIGN',
    'STAFF_MUTATION',
    'GIS_FEATURE_CRITICAL',
    'OTHER',
]);
export type StepUpActionType = z.infer<typeof StepUpActionTypeSchema>;

export const StepUpOtpSendSchema = z.object({
    tenantId: z.string().trim().min(1).max(128).optional(),
    actionType: StepUpActionTypeSchema,
    payloadHash: z
        .string()
        .trim()
        .regex(/^[a-f0-9]{64}$/i, 'payloadHash debe ser SHA-256 hexadecimal de 64 caracteres.')
        .transform((v) => v.toLowerCase()),
});
export type StepUpOtpSendPayload = z.infer<typeof StepUpOtpSendSchema>;

export const StepUpOtpVerifySchema = z.object({
    challengeId: z.string().trim().min(4).max(128),
    code: z
        .string()
        .trim()
        .regex(/^\d{6}$/, 'El código Step-Up OTP debe contener exactamente 6 dígitos numéricos.'),
    actionType: StepUpActionTypeSchema.optional(),
    payloadHash: z
        .string()
        .trim()
        .regex(/^[a-f0-9]{64}$/i)
        .transform((v) => v.toLowerCase())
        .optional(),
});
export type StepUpOtpVerifyPayload = z.infer<typeof StepUpOtpVerifySchema>;

export const UpgradeTopologySchema = z.object({
    targetTopology: z.literal('MULTI_SITE_SEGREGATED'),
    designatedManagerUid: z.string().trim().min(1).max(128).optional(),
    designatedManagerEmail: z.string().trim().email().max(254).optional(),
    designatedManagerName: z.string().trim().min(2).max(140).optional(),
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type UpgradeTopologyPayload = z.infer<typeof UpgradeTopologySchema>;

export const EnamiReadinessItemSchema = z.object({
    key: z.enum([
        'CDV_UNDER_90D',
        'TGR_PATENT_2Y',
        'SERNAGEOMIN_RESOLUTION',
        'THIRD_PARTY_CONTRACT',
        'CORPORATE_POWERS_KYC1',
        'ENAMI_PADRON_ACTIVE',
    ]),
    required: z.boolean(),
    ready: z.boolean(),
    severity: DynamicFactSeveritySchema,
    statusCode: z.string().trim().min(2).max(60),
    casSha256: Sha256HexSchema.nullable().optional(),
    expiryDate: IsoDateStringSchema.nullable().optional(),
    detail: z.string().trim().max(300),
});
export type EnamiReadinessItem = z.infer<typeof EnamiReadinessItemSchema>;

export const EnamiReadinessReportSchema = z.object({
    projectId: z.string().min(1).max(128),
    tenantId: z.string().min(1).max(128),
    overallReady: z.boolean(),
    readyCount: z.number().int().nonnegative(),
    requiredCount: z.number().int().nonnegative(),
    items: z.array(EnamiReadinessItemSchema),
    evaluatedAt: z.string(),
});
export type EnamiReadinessReport = z.infer<typeof EnamiReadinessReportSchema>;

// ── 7. Evidencia Inmutable por Pilar (`pillar_extractions`) y Re-Proceso CAS ─

export const PillarTaxIdCheckSchema = z.object({
    field: z.string().min(1).max(120),
    value: z.string().max(120),
    valid: z.boolean(),
    normalized: z.string().max(120),
});
export type PillarTaxIdCheck = z.infer<typeof PillarTaxIdCheckSchema>;

export const PillarDeterministicValidationsSchema = z.object({
    tenureFlags: z
        .array(
            z.object({
                code: z.string().min(1).max(80),
                severity: z.enum(['ATTENTION', 'CRITICAL']),
                blocking: z.boolean(),
                message: z.string().max(500),
            })
        )
        .default([]),
    crossCheckFlags: z.array(DynamicCrossCheckFlagSchema).default([]),
    effectiveLegalExpiryDate: IsoDateStringSchema.nullable().optional(),
    taxIdChecks: z.array(PillarTaxIdCheckSchema).default([]),
    cdvFreshnessStatus: CdvFreshnessStatusSchema.optional(),
});
export type PillarDeterministicValidations = z.infer<typeof PillarDeterministicValidationsSchema>;

export const PillarExtractionRecordSchema = z.object({
    extractionId: z.string().trim().min(1).max(160),
    tenantId: z.string().trim().min(1).max(128),
    projectId: z.string().trim().min(1).max(128),
    pillar: z.string().trim().min(1).max(64),
    documentCategory: z.string().trim().min(1).max(80),
    slotHint: DocumentSlotHintSchema.nullable().optional(),
    casSha256: Sha256HexSchema,
    rawInputSha256: Sha256HexSchema.nullable().optional(),
    originalFilename: z.string().trim().max(240).nullable().optional(),
    extractorVersion: z.string().trim().min(1).max(64),
    extractedAt: z.union([z.number(), z.string()]),
    structuredProposal: z.record(z.string(), z.unknown()).default({}),
    locationHints: z.record(z.string(), z.unknown()).nullable().optional(),
    geoCandidates: z.array(GeoCandidateSchema).max(200).optional(),
    deadlines: z.array(DynamicExtractedDeadlineSchema).max(100).optional(),
    criticalFacts: z.array(DynamicContractFactSchema).max(200).optional(),
    privateEconomicFacts: z.array(DynamicContractFactSchema).max(120).optional(),
    extractedMedia: z.array(ExtractedProjectMediaSchema).optional(),
    executiveSummary: z.string().trim().max(4000).nullable().optional(),
    findings: z.array(PillarFindingSchema).optional(),
    deterministicValidations: PillarDeterministicValidationsSchema.optional(),
});
export type PillarExtractionRecord = z.infer<typeof PillarExtractionRecordSchema>;

export const ReprocessCasDocumentOutcomeSchema = z.object({
    docId: z.string().trim().min(1).max(160).optional(),
    pillar: z.string().trim().min(1).max(64),
    documentCategory: z.string().trim().min(1).max(80),
    casSha256: Sha256HexSchema,
    status: z.enum(['REPROCESSED', 'SKIPPED', 'ERROR']),
    errorMessage: z.string().trim().max(400).optional(),
});
export type ReprocessCasDocumentOutcome = z.infer<typeof ReprocessCasDocumentOutcomeSchema>;

export const ReprocessCasResponseSchema = z.object({
    ok: z.boolean(),
    projectId: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    processedCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative().optional().default(0),
    errorCount: z.number().int().nonnegative().optional().default(0),
    outcomes: z.array(ReprocessCasDocumentOutcomeSchema).default([]),
    consolidatedAt: z.string().trim().max(64),
    project: MiningProjectProfileSchema.optional(),
    alertsSummary: ProjectAlertsSummarySchema.nullable().optional(),
    effectiveLegalExpiryDate: IsoDateStringSchema.nullable().optional(),
});
export type ReprocessCasResponse = z.infer<typeof ReprocessCasResponseSchema>;

// ── 8. Capas Operacionales GIS de Faena, Rutas y Perfil de Elevación ─────────

export const SiteWaypointCategorySchema = z.enum([
    'BOCAMINA',
    'ACOPIO',
    'BOTADERO',
    'POLVORIN',
    'ZONA_SEGURIDAD',
    'ACCESO',
    'PLANTA',
]);
export type SiteWaypointCategory = z.infer<typeof SiteWaypointCategorySchema>;

export const SiteGisFeatureKindSchema = z.enum([
    'WAYPOINT',
    'FREE_TRACK',
    'ROAD_ROUTE',
    'POLYGON',
    'BLAST_RADIUS',
]);
export type SiteGisFeatureKind = z.infer<typeof SiteGisFeatureKindSchema>;

export const SiteGisFeatureSourceSchema = z.enum([
    'MANUAL',
    'GOOGLE_ROUTES',
    'GOOGLE_ELEVATION',
    'KMZ_IMPORT',
    'HAVERSINE_ESTIMATE',
]);
export type SiteGisFeatureSource = z.infer<typeof SiteGisFeatureSourceSchema>;

export const SiteGisVertexSchema = z.object({
    lat: z.number().finite().min(-85.05112878).max(85.05112878),
    lng: z.number().finite().min(-180).max(180),
    altM: z.number().finite().nullable().optional(),
    utmFormatted: z.string().trim().max(120).optional(),
});
export type SiteGisVertex = z.infer<typeof SiteGisVertexSchema>;

export const SiteGisMetricsSchema = z.object({
    distanceM: z.number().nonnegative().optional(),
    areaM2: z.number().nonnegative().optional(),
    areaHa: z.number().nonnegative().optional(),
    perimeterM: z.number().nonnegative().optional(),
    bearingDeg: z.number().min(0).max(360).optional(),
    elevationGainM: z.number().nonnegative().optional(),
    elevationLossM: z.number().nonnegative().optional(),
    maxGradePct: z.number().nonnegative().optional(),
    maxSlopeDeg: z.number().min(0).max(90).optional(),
    durationMin: z.number().nonnegative().optional(),
    heavyVehicleDurationMin: z.number().nonnegative().optional(),
    hasUnpavedApproachWarning: z.boolean().optional(),
});
export type SiteGisMetrics = z.infer<typeof SiteGisMetricsSchema>;

export const SiteGisFeatureSchema = z.object({
    id: z.string().trim().min(1).max(128),
    projectId: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    kind: SiteGisFeatureKindSchema,
    name: z.string().trim().min(1).max(160),
    category: SiteWaypointCategorySchema.nullable().optional(),
    radiusM: z.number().positive().max(50_000).nullable().optional(),
    vertices: z.array(SiteGisVertexSchema).min(1).max(500),
    encodedPolyline: z.string().max(100_000).nullable().optional(),
    metrics: SiteGisMetricsSchema,
    gradeAlert: z.boolean().optional(),
    rampCriticalAlert: z.boolean().optional(),
    slopeAlert: z.boolean().optional(),
    notes: z.string().trim().max(600).nullable().optional(),
    source: SiteGisFeatureSourceSchema,
    createdByUid: z.string().trim().min(1).max(128),
    createdByRole: z.string().trim().max(64).optional(),
    createdAtIso: z.string().trim().min(10).max(64),
    updatedAtIso: z.string().trim().min(10).max(64),
});
export type SiteGisFeature = z.infer<typeof SiteGisFeatureSchema>;

export const CreateSiteGisFeaturePayloadSchema = z.object({
    kind: SiteGisFeatureKindSchema,
    name: z.string().trim().min(1).max(160),
    category: SiteWaypointCategorySchema.nullable().optional(),
    radiusM: z.number().positive().max(50_000).nullable().optional(),
    vertices: z.array(SiteGisVertexSchema).min(1).max(500),
    encodedPolyline: z.string().max(100_000).nullable().optional(),
    metrics: SiteGisMetricsSchema.optional(),
    notes: z.string().trim().max(600).nullable().optional(),
    source: SiteGisFeatureSourceSchema.optional().default('MANUAL'),
    confirmationKeyword: z.literal('ACTUALIZAR').optional(),
    stepUpProof: z.string().trim().min(16).max(256).optional(),
});
export type CreateSiteGisFeaturePayload = z.infer<typeof CreateSiteGisFeaturePayloadSchema>;

export const UpdateSiteGisFeaturePayloadSchema = z.object({
    name: z.string().trim().min(1).max(160).optional(),
    category: SiteWaypointCategorySchema.nullable().optional(),
    radiusM: z.number().positive().max(50_000).nullable().optional(),
    vertices: z.array(SiteGisVertexSchema).min(1).max(500).optional(),
    encodedPolyline: z.string().max(100_000).nullable().optional(),
    metrics: SiteGisMetricsSchema.optional(),
    notes: z.string().trim().max(600).nullable().optional(),
    source: SiteGisFeatureSourceSchema.optional(),
    confirmationKeyword: z.literal('ACTUALIZAR').optional(),
    stepUpProof: z.string().trim().min(16).max(256).optional(),
});
export type UpdateSiteGisFeaturePayload = z.infer<typeof UpdateSiteGisFeaturePayloadSchema>;

export const DeleteSiteGisFeaturePayloadSchema = z.object({
    confirmationKeyword: z.literal('ACTUALIZAR').optional(),
    stepUpProof: z.string().trim().min(16).max(256).optional(),
});
export type DeleteSiteGisFeaturePayload = z.infer<typeof DeleteSiteGisFeaturePayloadSchema>;

export function isCriticalSiteGisFeature(
    kind: SiteGisFeatureKind,
    category?: SiteWaypointCategory | null
): boolean {
    return kind === 'BLAST_RADIUS' || category === 'POLVORIN' || category === 'ZONA_SEGURIDAD';
}

const GeoLatLngPointSchema = z.object({
    lat: z.number().finite().min(-85.05112878).max(85.05112878),
    lng: z.number().finite().min(-180).max(180),
});

export const GeoRouteRequestSchema = z.object({
    origin: GeoLatLngPointSchema,
    destination: GeoLatLngPointSchema,
    intermediates: z.array(GeoLatLngPointSchema).max(10).optional().default([]),
});
export type GeoRouteRequest = z.infer<typeof GeoRouteRequestSchema>;

export const GeoRouteResponseSchema = z.object({
    ok: z.boolean(),
    cached: z.boolean().optional(),
    distanceM: z.number().nonnegative(),
    distanceKm: z.number().nonnegative(),
    durationMin: z.number().nonnegative(),
    heavyVehicleDurationMin: z.number().nonnegative(),
    encodedPolyline: z.string().max(100_000).nullable(),
    hasUnpavedApproachWarning: z.boolean(),
    source: z.enum(['GOOGLE_ROUTES', 'HAVERSINE_ESTIMATE']),
});
export type GeoRouteResponse = z.infer<typeof GeoRouteResponseSchema>;

export const GeoElevationProfileRequestSchema = z.object({
    points: z.array(GeoLatLngPointSchema).min(2).max(50),
    samples: z.number().int().min(2).max(128).optional().default(32),
});
export type GeoElevationProfileRequest = z.infer<typeof GeoElevationProfileRequestSchema>;

export const GeoElevationProfileSampleSchema = z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    distM: z.number().nonnegative(),
    elevationM: z.number().finite(),
    resolutionM: z.number().nonnegative().nullable().optional(),
});
export type GeoElevationProfileSample = z.infer<typeof GeoElevationProfileSampleSchema>;

export const GeoElevationProfileResponseSchema = z.object({
    ok: z.boolean(),
    cached: z.boolean().optional(),
    samples: z.array(GeoElevationProfileSampleSchema).max(128),
    source: z.enum(['GOOGLE_ELEVATION', 'UNAVAILABLE']),
});
export type GeoElevationProfileResponse = z.infer<typeof GeoElevationProfileResponseSchema>;
