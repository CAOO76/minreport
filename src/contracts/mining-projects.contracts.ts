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

export const SernageominMetadataSchema = z.object({
    resolutionNumber: z.string().trim().max(80).optional().default(''),
    resolutionDate: IsoDateStringSchema.nullable().optional(),
    expiryDate: IsoDateStringSchema.nullable().optional(),
    authorizedMonthlyTpm: z.number().nonnegative().max(10_000_000).nullable().optional(),
    art21NoticeDate: IsoDateStringSchema.nullable().optional(),
    art21NoticeCasSha256: Sha256HexSchema.nullable().optional(),
    closurePlanResolution: z.string().trim().max(80).optional().default(''),
    closurePlanType: z.enum(['EXEMPT_DM', 'SIMPLIFIED', 'GENERAL', 'PENDING']).default('PENDING'),
    rcaNumber: z.string().trim().max(80).optional().default(''),
    financialGuaranteeExpiryDate: IsoDateStringSchema.nullable().optional(),
    quinquennialAuditDueDate: IsoDateStringSchema.nullable().optional(),
    tempSuspensionStartDate: IsoDateStringSchema.nullable().optional(),
    tempSuspensionMaxMonths: z.number().int().min(1).max(60).nullable().optional(),
    resolutionCasSha256: Sha256HexSchema.nullable().optional(),
});
export type SernageominMetadata = z.infer<typeof SernageominMetadataSchema>;

export const EnamiPadronModalitySchema = z.enum([
    'NONE',
    'TARIFA_ENAMI_SONAMI',
    'CONTRATO_ESCRITO',
    'MAQUILA',
]);
export type EnamiPadronModality = z.infer<typeof EnamiPadronModalitySchema>;

export const EnamiPadronStatusSchema = z.object({
    enrolled: z.boolean().default(false),
    padronNumber: z.string().trim().max(80).optional().default(''),
    issueDate: IsoDateStringSchema.nullable().optional(),
    expiryDate: IsoDateStringSchema.nullable().optional(),
    authorizedMonthlyTms: z.number().nonnegative().max(1_000_000).nullable().optional(),
    enabledPlants: z.array(z.string().trim().min(1).max(120)).max(20).optional().default([]),
    modality: EnamiPadronModalitySchema.default('NONE'),
    padronCasSha256: Sha256HexSchema.nullable().optional(),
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
    }),
    effectiveLegalExpiryDate: IsoDateStringSchema.nullable().optional(),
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
    region: z.string().trim().min(2).max(100),
    commune: z.string().trim().min(2).max(100),
    mineralTargets: z.array(z.string().trim().min(1).max(40)).max(12).optional().default([]),
    geoFix: CanonicalGeoFixSchema.nullable().optional(),
    regulatoryStage: RegulatoryStageSchema.default('DESIGN_NO_EXPLOITATION'),
    operationalStatus: ProjectOperationalStatusSchema.optional().default('ACTIVE'),
    primaryManagerUid: z.string().trim().max(128).nullable().optional(),
    sernageomin: SernageominMetadataSchema.partial().optional(),
    enamiPadron: EnamiPadronStatusSchema.partial().optional(),
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type CreateMiningProjectPayload = z.infer<typeof CreateMiningProjectPayloadSchema>;

export const UpdateMiningProjectPayloadSchema = z.object({
    projectName: z.string().trim().min(2).max(180).optional(),
    projectCode: z.string().trim().max(40).optional(),
    region: z.string().trim().min(2).max(100).optional(),
    commune: z.string().trim().min(2).max(100).optional(),
    mineralTargets: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
    geoFix: CanonicalGeoFixSchema.nullable().optional(),
    regulatoryStage: RegulatoryStageSchema.optional(),
    operationalStatus: ProjectOperationalStatusSchema.optional(),
    sernageomin: SernageominMetadataSchema.partial().optional(),
    enamiPadron: EnamiPadronStatusSchema.partial().optional(),
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type UpdateMiningProjectPayload = z.infer<typeof UpdateMiningProjectPayloadSchema>;

// ── 4. Propiedad Minera y Explotación por Terceros (`mining_tenures`) ────────

export const ConcessionTypeSchema = z.enum(['EXPLOITATION', 'EXPLORATION']);
export type ConcessionType = z.infer<typeof ConcessionTypeSchema>;

export const MiningCrsDatumSchema = z.enum(['SIRGAS-Chile', 'WGS84', 'PSAD56']);
export type MiningCrsDatum = z.infer<typeof MiningCrsDatumSchema>;

export const ExploitationTitleTypeSchema = z.enum([
    'OWNED',
    'LEASE',
    'EXPLOITATION_CONTRACT',
    'PURCHASE_OPTION_ART169',
    'USUFRUCT',
    'MANDATE_OR_CESSION',
]);
export type ExploitationTitleType = z.infer<typeof ExploitationTitleTypeSchema>;

export const ThirdPartyMiningContractSchema = z.object({
    contractType: z.enum([
        'LEASE',
        'EXPLOITATION_CONTRACT',
        'PURCHASE_OPTION_ART169',
        'USUFRUCT',
        'MANDATE_OR_CESSION',
    ]),
    grantorName: z.string().trim().min(2).max(180),
    grantorTaxId: z.string().trim().min(7).max(32),
    startDate: IsoDateStringSchema,
    endDate: IsoDateStringSchema,
    notaryOrRegistryRef: z.string().trim().max(160).optional().default(''),
    hipotecasInscribed: z.boolean().default(false),
    contractCasSha256: Sha256HexSchema.nullable().optional(),
});
export type ThirdPartyMiningContract = z.infer<typeof ThirdPartyMiningContractSchema>;

export const MiningTenureSchema = z
    .object({
        tenureId: z.string().min(1).max(128).optional(),
        projectId: z.string().min(1).max(128),
        tenantId: z.string().min(1).max(128).optional(),
        conservadorMinas: z.string().trim().min(2).max(140),
        fojas: z.string().trim().min(1).max(40),
        numero: z.string().trim().min(1).max(40),
        anio: z.number().int().min(1900).max(2100),
        concessionName: z.string().trim().min(2).max(180),
        concessionType: ConcessionTypeSchema,
        commune: z.string().trim().max(100).optional().default(''),
        region: z.string().trim().max(100).optional().default(''),
        surfaceHa: z.number().positive().max(1_000_000),
        rolNacionalMinero: z.string().trim().max(64).optional().default(''),
        crsDatum: MiningCrsDatumSchema.default('SIRGAS-Chile'),
        registeredOwnerName: z.string().trim().min(2).max(180),
        registeredOwnerTaxId: z.string().trim().min(7).max(32),
        cdvIssueDate: IsoDateStringSchema,
        cdvCasSha256: Sha256HexSchema.nullable().optional(),
        hipotecasCertCasSha256: Sha256HexSchema.nullable().optional(),
        mensuraCasSha256: Sha256HexSchema.nullable().optional(),
        tgrPatentPaidYears: z.array(z.number().int().min(2000).max(2100)).max(10).optional().default([]),
        tgrPatentReducedBenefit: z.boolean().optional().default(false),
        exploitationTitleType: ExploitationTitleTypeSchema.default('OWNED'),
        thirdPartyContract: ThirdPartyMiningContractSchema.nullable().optional(),
        permitExpiryDate: IsoDateStringSchema.nullable().optional(),
        effectiveLegalExpiryDate: IsoDateStringSchema.nullable().optional(),
        createdAt: z.union([z.number(), z.string()]).optional(),
        updatedAt: z.union([z.number(), z.string()]).optional(),
    })
    .superRefine((data, ctx) => {
        if (data.exploitationTitleType !== 'OWNED' && !data.thirdPartyContract) {
            ctx.addIssue({
                code: 'custom',
                path: ['thirdPartyContract'],
                message:
                    'Cuando exploitationTitleType no es OWNED se requiere declarar thirdPartyContract vigente.',
            });
        }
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

export const UpsertMiningTenurePayloadSchema = z.object({
    tenure: MiningTenureSchema,
    confirmationKeyword: z.literal('ACTUALIZAR'),
    stepUpProof: z.string().trim().min(16).max(256),
});
export type UpsertMiningTenurePayload = z.infer<typeof UpsertMiningTenurePayloadSchema>;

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

    if (tenure.thirdPartyContract?.endDate) {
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
    'PRIVATE_BUYER_CONTRACT',
    'MAQUILA_AGREEMENT',
    'OTRO',
]);
export type MiningDocumentCategory = z.infer<typeof MiningDocumentCategorySchema>;

export const DynamicFactSeveritySchema = z.enum(['NOMINAL', 'ATTENTION', 'CRITICAL']);
export type DynamicFactSeverity = z.infer<typeof DynamicFactSeveritySchema>;

export const DynamicContractFactSchema = z.object({
    factId: z.string().trim().min(1).max(80).optional(),
    section: z.string().trim().min(1).max(120),
    label: z.string().trim().min(1).max(160),
    value: z.string().trim().min(1).max(500),
    unit: z.string().trim().max(40).optional(),
    severity: DynamicFactSeveritySchema.default('NOMINAL'),
    sourcePage: z.number().int().min(1).max(2000),
    verbatimExcerpt: z.string().trim().min(1).max(800),
    confidence: z.number().min(0).max(1),
    hitlApproved: z.boolean().optional(),
    editedValue: z.string().trim().max(500).optional(),
});
export type DynamicContractFact = z.infer<typeof DynamicContractFactSchema>;

export const DynamicExtractedDeadlineSchema = z.object({
    deadlineId: z.string().trim().min(1).max(80).optional(),
    label: z.string().trim().min(2).max(180),
    dueDate: IsoDateStringSchema,
    leadAlertDays: z.number().int().min(1).max(365).default(30),
    consequence: z.string().trim().min(2).max(300),
    sourcePage: z.number().int().min(1).max(2000),
    hitlApproved: z.boolean().optional(),
});
export type DynamicExtractedDeadline = z.infer<typeof DynamicExtractedDeadlineSchema>;

export const DynamicCrossCheckFlagSchema = z.object({
    flagCode: z.string().trim().min(2).max(80),
    severity: DynamicFactSeveritySchema,
    message: z.string().trim().min(2).max(400),
    relatedEntity: z.string().trim().max(120).optional(),
    sourcePage: z.number().int().min(1).max(2000).optional(),
});
export type DynamicCrossCheckFlag = z.infer<typeof DynamicCrossCheckFlagSchema>;

export const DynamicContractDigestSchema = z.object({
    digestId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    tenantId: z.string().trim().min(1).max(128).optional(),
    documentCategory: MiningDocumentCategorySchema,
    buyerEntityName: z.string().trim().min(1).max(200),
    modality: z.string().trim().min(1).max(160),
    summaryTitle: z.string().trim().max(220).optional(),
    criticalFacts: z.array(DynamicContractFactSchema).max(200),
    extractedDeadlines: z.array(DynamicExtractedDeadlineSchema).max(100).default([]),
    crossCheckFlags: z.array(DynamicCrossCheckFlagSchema).max(100).default([]),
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
    accessTier: MediaAccessTierSchema.optional().default('CONTRACTUAL_PRIVATE'),
});
export type ExtractProjectDocumentPayload = z.infer<typeof ExtractProjectDocumentPayloadSchema>;

export const CommitHitlDocumentPayloadSchema = z.object({
    documentCategory: MiningDocumentCategorySchema,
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
    'CDV_ENAMI_AGING',
    'ENAMI_PADRON',
    'BUYER_CONTRACT_DEADLINE',
    'TGR_PATENT',
    'SIMIN_MONTHLY',
    'TEMP_SUSPENSION_CLOSURE',
    'ACTING_MANAGER_EXPIRY',
]);
export type ComplianceAlertCategory = z.infer<typeof ComplianceAlertCategorySchema>;

export const ComplianceAlertStatusSchema = z.enum([
    'OPEN',
    'ACKNOWLEDGED',
    'RESOLVED',
    'EXPIRED',
]);
export type ComplianceAlertStatus = z.infer<typeof ComplianceAlertStatusSchema>;

export const ComplianceAlertSchema = z.object({
    alertId: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    projectId: z.string().trim().min(1).max(128),
    category: ComplianceAlertCategorySchema,
    ruleCode: z.string().trim().min(2).max(80),
    severity: DynamicFactSeveritySchema,
    title: z.string().trim().min(2).max(220),
    dueDate: IsoDateStringSchema,
    daysRemaining: z.number().int(),
    status: ComplianceAlertStatusSchema.default('OPEN'),
    sourceRef: z.string().trim().max(200).optional(),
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
    'TENURE_UPSERT',
    'DOCUMENT_COMMIT_HITL',
    'MANAGER_ASSIGN',
    'STAFF_MUTATION',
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
