import { z } from 'zod';

/**
 * MINREPORT MEDIA DIGESTOR & CAS CONTRACTS v4.0
 * Contratos canónicos transversales (Core, OPERMAQ, STOCKPILE CONTROL, Offline PWA)
 * Regla soberana: Ningún binario crudo se persiste sin digestión y huella SHA-256.
 */

export const MediaDigestionProfileSchema = z.enum([
    'PDF_HYBRID_OEM',
    'PDF_LEGAL_MINING',
    'IMAGE_TECHNICAL_HD',
    'IMAGE_FIELD_EVIDENCE',
    'IMAGE_THUMBNAIL',
    'IMAGE_ISO_SYMBOL',
    'VECTOR_SVG_CLEAN',
    'XML_DTE_DOCUMENT',
    'VIDEO_FIELD_COMPACT',
    'MESH_3D_GLB',
    'SPATIAL_SESSION_BUNDLE',
]);

export type MediaDigestionProfile = z.infer<typeof MediaDigestionProfileSchema>;

export const CasStorageScopeSchema = z.enum(['GLOBAL_OEM', 'TENANT_PRIVATE', 'SYMBOLOGY_MASTER']);
export type CasStorageScope = z.infer<typeof CasStorageScopeSchema>;

export const MediaAccessTierSchema = z.enum([
    'TENANT_OPERATIONAL',
    'PROJECT_SCOPED',
    'CONTRACTUAL_PRIVATE',
]);
export type MediaAccessTier = z.infer<typeof MediaAccessTierSchema>;

export const DigestedMediaDescriptorSchema = z.object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    phashHex: z.string().regex(/^[a-f0-9]{16}$/).optional(),
    scope: CasStorageScopeSchema,
    tenantId: z.string().optional(),
    accessTier: MediaAccessTierSchema.optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    profile: MediaDigestionProfileSchema,
    mimeType: z.string().min(3),
    extension: z.string().min(2).max(8),
    originalFilename: z.string().optional(),
    originalBytes: z.number().int().nonnegative(),
    optimizedBytes: z.number().int().nonnegative(),
    savingsRatio: z.number().min(0).max(1),
    savingsPct: z.number().min(0).max(100).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    pageCount: z.number().int().positive().optional(),
    resampledPages: z.number().int().nonnegative().optional(),
    preservedVectorPages: z.number().int().nonnegative().optional(),
    durationSec: z.number().nonnegative().optional(),
    storagePath: z.string().min(1),
    downloadUrl: z.string().min(1),
    deduplicatedHit: z.boolean().default(false),
    nearDuplicateOf: z.string().optional(),
    createdAt: z.string(),
});

export type DigestedMediaDescriptor = z.infer<typeof DigestedMediaDescriptorSchema>;
export type CasMediaDescriptor = DigestedMediaDescriptor;

export const CasSha256HexSchema = z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'SHA-256 debe tener exactamente 64 caracteres hexadecimales.')
    .transform((v) => v.toLowerCase());

export const CasPreflightBatchRequestSchema = z.object({
    hashes: z.array(CasSha256HexSchema).min(1).max(64),
    scope: CasStorageScopeSchema.optional().default('TENANT_PRIVATE'),
    profile: MediaDigestionProfileSchema.optional(),
});

export type CasPreflightBatchRequest = z.infer<typeof CasPreflightBatchRequestSchema>;

export const CasPreflightBatchItemResultSchema = z.object({
    exists: z.boolean(),
    descriptor: DigestedMediaDescriptorSchema.optional(),
});

export const CasPreflightBatchResponseSchema = z.object({
    results: z.record(z.string(), CasPreflightBatchItemResultSchema),
});

export type CasPreflightBatchResponse = z.infer<typeof CasPreflightBatchResponseSchema>;

export const DigestUploadQuerySchema = z.object({
    profile: MediaDigestionProfileSchema.optional().default('IMAGE_FIELD_EVIDENCE'),
    scope: CasStorageScopeSchema.optional().default('TENANT_PRIVATE'),
    accessTier: MediaAccessTierSchema.optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    clientOriginalBytes: z.coerce
        .number()
        .int()
        .nonnegative()
        .max(500 * 1024 * 1024)
        .optional(),
    enableSelectivePdfRaster: z
        .union([z.boolean(), z.enum(['true', 'false'])])
        .optional()
        .transform((v) => v === true || v === 'true'),
});

export const TenantLogoDescriptorSchema = z.object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    downloadUrl: z
        .string()
        .min(1)
        .max(512)
        .refine(
            (url) =>
                (url.startsWith('/api/media/') || url.startsWith('https://')) &&
                !url.toLowerCase().includes('data:') &&
                !url.toLowerCase().includes(';base64,'),
            'downloadUrl debe iniciar con /api/media/ o https:// y no puede contener data: ni ;base64,'
        ),
    mimeType: z.string().min(3).max(64),
    extension: z.string().min(2).max(16).optional(),
    profile: z.enum(['IMAGE_ISO_SYMBOL', 'VECTOR_SVG_CLEAN']),
    originalBytes: z.number().nonnegative().max(104857600),
    optimizedBytes: z.number().nonnegative().max(20971520),
    savingsPct: z.number().min(0).max(100),
    updatedAt: z.union([z.number(), z.string().max(64)]).optional(),
});

export type TenantLogoDescriptor = z.infer<typeof TenantLogoDescriptorSchema>;

