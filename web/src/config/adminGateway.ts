export const DEFAULT_ADMIN_GATEWAY_PATH = '/mr-admin-vault';

const RESERVED_PUBLIC_PATHS = new Set([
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
 * Retorna la ruta secreta dedicada de la pasarela 2º ADMIN.
 * Lee `VITE_ADMIN_GATEWAY_PATH` y rechaza cualquier ruta pública predecible.
 */
export function getAdminGatewayPath(): string {
    const raw = String(import.meta.env.VITE_ADMIN_GATEWAY_PATH || DEFAULT_ADMIN_GATEWAY_PATH).trim();
    if (!raw) return DEFAULT_ADMIN_GATEWAY_PATH;
    const withLeadingSlash = raw.startsWith('/') ? raw : `/${raw}`;
    const normalized = withLeadingSlash.replace(/\/+$/, '') || DEFAULT_ADMIN_GATEWAY_PATH;
    if (RESERVED_PUBLIC_PATHS.has(normalized.toLowerCase())) {
        return DEFAULT_ADMIN_GATEWAY_PATH;
    }
    return normalized;
}
