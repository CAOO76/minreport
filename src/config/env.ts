import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ path: '.env.local' });
dotenv.config();

const envSchema = z.object({
    RESEND_API_KEY: z.string().optional().default(''),
    GEMINI_API_KEY: z.string().optional().default(''),
    GEMINI_DEV_API_KEY: z.string().optional().default(''),
    GOOGLE_API_KEY: z.string().optional().default(''),
    GOOGLE_GEOCODING_API_KEY: z.string().optional().default(''),
    GOOGLE_MAPS_API_KEY: z.string().optional().default(''),
    CNE_API_TOKEN: z.string().optional().default(''),
    CNE_API_EMAIL: z.string().optional().default(''),
    CNE_API_PASSWORD: z.string().optional().default(''),
    USE_VERTEX_AI: z.string().optional().default(''),
    PORT: z.string().default('8080'),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    MINREPORT_RELEASE_STAGE: z.enum(['DEV_PRIVATE', 'FULL']).default('FULL'),
    GCP_PROJECT_ID: z.string().default('minreport-8f2a8'),
    GCP_LOCATION: z.string().default('southamerica-west1'),
    VERTEX_AI_LOCATION: z
        .string()
        .optional()
        .transform((val) => val?.trim() || 'global'),
    CLOUD_TASKS_LOCATION: z
        .string()
        .optional()
        .transform((val) => val?.trim() || 'southamerica-east1'),
    STORAGE_BUCKET: z.string().default('minreport-8f2a8.firebasestorage.app'),
    CLOUD_TASKS_QUEUE: z.string().default('opermaq-hunt-queue'),
    PDF_INGESTION_QUEUE: z
        .string()
        .optional()
        .transform((val) => val?.trim() || 'pdf-ingestion-queue'),
    TRUST_PROXY_HOPS: z
        .string()
        .optional()
        .transform((val) => val?.trim() || '2'),
    SUPPLY_CLOUD_TASKS_QUEUE: z
        .string()
        .optional()
        .transform((val) => val?.trim() || 'supply-whatsapp-queue'),
    WORKER_SERVICE_URL: z.string().optional(),
    WORKER_SA_EMAIL: z.string().optional(),
    FIREBASE_API_KEY: z.string().optional().default(''),
    SUPER_ADMIN_EMAIL: z.string().email().default('admin@minreport.com'),
    ADMIN_NOTIFICATION_EMAIL: z.string().optional().default(''),
    ADMIN_GATEWAY_PATH: z.string().optional().default('/mr-admin-vault'),
    SUPER_ADMIN_PASSWORD: z.string().optional().default(''),
    DEV_ROOT_EMAIL: z.string().optional().default('dev@minreport.com'),
    DEV_NOTIFICATION_EMAIL: z.string().optional().default(''),
    DEV_ROOT_PASSWORD: z.string().optional().default(''),
    X402_HMAC_SECRET: z.string().optional().default(''),
    X402_TREASURY_ACCOUNT: z.string().optional().default(''),
    SUPPLY_WHATSAPP_DEV_ENABLED: z.string().optional().default(''),
    SUPPLY_WHATSAPP_DEV_ALLOWLIST: z.string().optional().default(''),
    WHATSAPP_ACCESS_TOKEN: z.string().optional().default(''),
    WHATSAPP_APP_SECRET: z.string().optional().default(''),
    WHATSAPP_VERIFY_TOKEN: z.string().optional().default(''),
    WHATSAPP_PHONE_NUMBER_ID: z.string().optional().default(''),
    WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().optional().default(''),
    WHATSAPP_FLOWS_PRIVATE_KEY: z.string().optional().default(''),
    WHATSAPP_FLOWS_PASSPHRASE: z.string().optional().default(''),
    WEB_URL: z.string().optional().default(''),
    API_URL: z.string().optional().default(''),
    AI_GATEWAY_BASE_URL: z.string().optional().default(''),
    WEBAUTHN_RP_ID: z.string().optional().default(''),
    WEBAUTHN_RP_NAME: z.string().default('MINREPORT'),
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
    console.error('[CONFIG] Variables de entorno inválidas:', parsedEnv.error.format());
    process.exit(1);
}

export const env = parsedEnv.data;

/**
 * Validación fail-fast de entorno de producción (NUNCA ejecutar `process.exit(1)` al importar `env.ts`,
 * para no romper tests que mutan `process.env.NODE_ENV = 'production'` dinámicamente).
 * Invocar únicamente desde el arranque del servidor (`src/index.ts`).
 */
export function assertProductionRuntimeEnv(
    envOverrides?: Partial<Record<string, string | undefined>>
): void {
    const readVal = (key: keyof typeof env | string): string => {
        if (envOverrides && Object.prototype.hasOwnProperty.call(envOverrides, key)) {
            return String(envOverrides[key] ?? '').trim();
        }
        const fromProcess = process.env[key];
        if (fromProcess !== undefined) return String(fromProcess).trim();
        return String((env as Record<string, unknown>)[key] ?? '').trim();
    };

    if (readVal('NODE_ENV') !== 'production') {
        return;
    }

    const errors: string[] = [];

    const workerUrl = readVal('WORKER_SERVICE_URL');
    if (!workerUrl) {
        errors.push('WORKER_SERVICE_URL es obligatorio en producción.');
    } else if (!workerUrl.startsWith('https://')) {
        errors.push(`WORKER_SERVICE_URL debe usar https:// (recibido: ${workerUrl}).`);
    } else if (/\/+$/.test(workerUrl)) {
        errors.push(`WORKER_SERVICE_URL no debe terminar con "/" (recibido: ${workerUrl}).`);
    } else {
        try {
            const parsedUrl = new URL(workerUrl);
            if (parsedUrl.protocol !== 'https:') {
                errors.push(`WORKER_SERVICE_URL debe tener protocolo https: (recibido: ${workerUrl}).`);
            }
        } catch {
            errors.push(`WORKER_SERVICE_URL no es una URL válida (recibido: ${workerUrl}).`);
        }
    }

    const workerSaEmail = readVal('WORKER_SA_EMAIL');
    if (!workerSaEmail || !workerSaEmail.includes('@')) {
        errors.push('WORKER_SA_EMAIL es obligatorio y debe ser un correo de Service Account válido.');
    }

    const useVertexAi = readVal('USE_VERTEX_AI');
    if (useVertexAi !== 'true') {
        errors.push(`USE_VERTEX_AI debe ser "true" en producción (recibido: ${useVertexAi || '<vacío>'}).`);
    }

    const vertexAiLocation = readVal('VERTEX_AI_LOCATION');
    if (!vertexAiLocation) {
        errors.push('VERTEX_AI_LOCATION no puede estar vacío en producción.');
    }

    const cloudTasksLocation = readVal('CLOUD_TASKS_LOCATION');
    if (!cloudTasksLocation) {
        errors.push('CLOUD_TASKS_LOCATION no puede estar vacío en producción.');
    } else if (cloudTasksLocation.toLowerCase() === 'southamerica-west1') {
        errors.push(
            'CLOUD_TASKS_LOCATION="southamerica-west1" no está soportado por Google Cloud Tasks; use "southamerica-east1".'
        );
    }

    const pdfQueue = readVal('PDF_INGESTION_QUEUE');
    if (!pdfQueue) {
        errors.push('PDF_INGESTION_QUEUE no puede estar vacío en producción.');
    }

    if (errors.length > 0) {
        throw new Error(
            `[CONFIG] Configuración de producción inválida:\n- ${errors.join('\n- ')}`
        );
    }
}

export function isDevPrivateReleaseStage(): boolean {
    return (
        String(process.env.MINREPORT_RELEASE_STAGE || env.MINREPORT_RELEASE_STAGE || 'FULL')
            .trim()
            .toUpperCase() === 'DEV_PRIVATE'
    );
}

/**
 * Retorna la URL base canónica del frontend sin confiar en el header Host del cliente.
 */
export function getCanonicalWebUrl(): string {
    const configured = (env.WEB_URL || process.env.WEB_URL || '').trim();
    if (configured) {
        return configured.replace(/\/+$/, '');
    }
    return env.NODE_ENV === 'production'
        ? 'https://minreport.com'
        : 'http://localhost:5173';
}

/**
 * Retorna la URL base canónica del backend sin confiar en el header Host del cliente.
 */
export function getCanonicalApiUrl(): string {
    const configured = (env.API_URL || process.env.API_URL || '').trim();
    if (configured) {
        return configured.replace(/\/+$/, '');
    }
    return env.NODE_ENV === 'production'
        ? 'https://minreport.com'
        : `http://localhost:${env.PORT || '8080'}`;
}

export const DEFAULT_ADMIN_GATEWAY_PATH = '/mr-admin-vault';

const RESERVED_PUBLIC_ADMIN_PATHS = new Set([
    '/',
    '/admin',
    '/access',
    '/login',
    '/register',
    '/dashboard',
    '/dev',
    '/pilot',
]);

/**
 * Retorna la ruta secreta canónica para la pasarela soberana 2º ADMIN.
 * Nunca permite rutas públicas o predecibles como `/admin`, `/access` o `/login`.
 */
export function getCanonicalAdminGatewayPath(): string {
    const raw = String(
        process.env.ADMIN_GATEWAY_PATH || env.ADMIN_GATEWAY_PATH || DEFAULT_ADMIN_GATEWAY_PATH
    ).trim();
    if (!raw) return DEFAULT_ADMIN_GATEWAY_PATH;
    const withLeadingSlash = raw.startsWith('/') ? raw : `/${raw}`;
    const normalized = withLeadingSlash.replace(/\/+$/, '') || DEFAULT_ADMIN_GATEWAY_PATH;
    if (RESERVED_PUBLIC_ADMIN_PATHS.has(normalized.toLowerCase())) {
        return DEFAULT_ADMIN_GATEWAY_PATH;
    }
    return normalized;
}
