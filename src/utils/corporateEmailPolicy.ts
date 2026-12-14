import crypto from 'crypto';

/**
 * MINREPORT — Política Estricta "Cero Emails Particulares" (Fase 1 B2B Chile)
 *
 * Bloquea determinísticamente dominios gratuitos/personales para roles corporativos web
 * (`CONTRACTUAL_ADMIN`, `OPERATIONS_MANAGER`, postulación B2B), soporta excepción
 * auditada explícita de `SUPER_ADMIN`, y provee alias técnico no ruteable para personal
 * de terreno sin correo corporativo (`rut_<sha256_16>@internal.minreport.local`).
 */

export const INTERNAL_FIELD_EMAIL_DOMAIN = 'internal.minreport.local';

export const BLOCKED_PERSONAL_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
    'gmail.com',
    'googlemail.com',
    'hotmail.com',
    'hotmail.cl',
    'hotmail.es',
    'hotmail.com.ar',
    'hotmail.co.uk',
    'outlook.com',
    'outlook.cl',
    'outlook.es',
    'live.com',
    'live.cl',
    'live.com.mx',
    'msn.com',
    'yahoo.com',
    'yahoo.es',
    'yahoo.cl',
    'yahoo.com.ar',
    'yahoo.com.mx',
    'yahoo.com.br',
    'ymail.com',
    'rocketmail.com',
    'icloud.com',
    'me.com',
    'mac.com',
    'proton.me',
    'protonmail.com',
    'pm.me',
    'gmx.com',
    'gmx.net',
    'gmx.de',
    'gmx.es',
    'aol.com',
    'zoho.com',
    'zohomail.com',
    'mail.com',
    'tutanota.com',
    'tuta.io',
    'fastmail.com',
    'yandex.com',
    'yandex.ru',
    'vtr.net',
    'terra.cl',
    'mi.cl',
    '123.cl',
    'mailinator.com',
    'guerrillamail.com',
    'yopmail.com',
    'tempmail.com',
]);

const BLOCKED_PERSONAL_DOMAIN_PATTERNS: readonly RegExp[] = [
    /^yahoo\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^hotmail\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^outlook\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^live\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^gmx\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^yandex\.[a-z]{2,6}(\.[a-z]{2})?$/i,
    /^msn\.[a-z]{2,6}(\.[a-z]{2})?$/i,
];

export interface CorporateEmailAuditedException {
    approvedBySuperAdminUid: string;
    approvedAt: number | string;
    reason: string;
    auditLedgerId?: string;
    allowedEmail?: string;
    consumedAt?: number | string | null;
}

export interface CorporateEmailPolicyOptions {
    auditedException?: CorporateEmailAuditedException | null;
    allowInternalSynthetic?: boolean;
}

export type CorporateEmailPolicyCode =
    | 'CORPORATE_DOMAIN_ALLOWED'
    | 'SUPER_ADMIN_AUDITED_EXCEPTION'
    | 'INTERNAL_FIELD_ALIAS_ALLOWED'
    | 'INVALID_EMAIL_FORMAT'
    | 'PERSONAL_DOMAIN_BLOCKED'
    | 'INTERNAL_DOMAIN_NOT_ALLOWED';

export interface CorporateEmailPolicyResult {
    allowed: boolean;
    normalizedEmail: string;
    domain: string;
    code: CorporateEmailPolicyCode;
    isPersonalDomain: boolean;
    isInternalSynthetic: boolean;
    exceptionApplied: boolean;
    reason?: string;
}

export function extractEmailDomain(emailOrDomain: string): string {
    const clean = String(emailOrDomain || '').trim().toLowerCase();
    if (!clean) return '';
    const atIndex = clean.lastIndexOf('@');
    if (atIndex >= 0) {
        return clean.slice(atIndex + 1).trim();
    }
    return clean;
}

export function isInternalFieldWorkerEmail(email: string): boolean {
    const clean = String(email || '').trim().toLowerCase();
    return /^rut_[a-f0-9]{16}@internal\.minreport\.local$/.test(clean);
}

export function isInternalSyntheticDomain(emailOrDomain: string): boolean {
    const domain = extractEmailDomain(emailOrDomain);
    return domain === INTERNAL_FIELD_EMAIL_DOMAIN || domain.endsWith(`.${INTERNAL_FIELD_EMAIL_DOMAIN}`);
}

/**
 * Determina si un correo o dominio pertenece a un proveedor particular/gratuito bloqueado.
 */
export function isPersonalOrFreeEmailDomain(emailOrDomain: string): boolean {
    const domain = extractEmailDomain(emailOrDomain);
    if (!domain) return false;
    if (BLOCKED_PERSONAL_EMAIL_DOMAINS.has(domain)) {
        return true;
    }
    return BLOCKED_PERSONAL_DOMAIN_PATTERNS.some((pattern) => pattern.test(domain));
}

function isValidAuditedException(
    normalizedEmail: string,
    ex?: CorporateEmailAuditedException | null
): boolean {
    if (!ex) return false;
    const approver = String(ex.approvedBySuperAdminUid || '').trim();
    const reason = String(ex.reason || '').trim();
    const allowedEmail = String(ex.allowedEmail || '').trim().toLowerCase();
    if (!approver || reason.length < 3 || !allowedEmail) return false;
    if (ex.consumedAt) return false;
    if (allowedEmail !== normalizedEmail) {
        return false;
    }
    return true;
}

/**
 * Evalúa la política de correo corporativo MINREPORT Fase 1.
 */
export function evaluateCorporateEmailPolicy(
    rawEmail: string,
    options: CorporateEmailPolicyOptions = {}
): CorporateEmailPolicyResult {
    const normalizedEmail = String(rawEmail || '').trim().toLowerCase();
    const emailSyntaxOk = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizedEmail);
    const domain = extractEmailDomain(normalizedEmail);

    if (!emailSyntaxOk || !domain) {
        return {
            allowed: false,
            normalizedEmail,
            domain,
            code: 'INVALID_EMAIL_FORMAT',
            isPersonalDomain: false,
            isInternalSynthetic: false,
            exceptionApplied: false,
            reason: 'Formato de correo electrónico inválido.',
        };
    }

    const internalSynthetic = isInternalSyntheticDomain(domain);
    if (internalSynthetic) {
        if (options.allowInternalSynthetic && isInternalFieldWorkerEmail(normalizedEmail)) {
            return {
                allowed: true,
                normalizedEmail,
                domain,
                code: 'INTERNAL_FIELD_ALIAS_ALLOWED',
                isPersonalDomain: false,
                isInternalSynthetic: true,
                exceptionApplied: false,
            };
        }
        return {
            allowed: false,
            normalizedEmail,
            domain,
            code: 'INTERNAL_DOMAIN_NOT_ALLOWED',
            isPersonalDomain: false,
            isInternalSynthetic: true,
            exceptionApplied: false,
            reason: 'El dominio técnico interno no está habilitado para acceso web corporativo.',
        };
    }

    const personal = isPersonalOrFreeEmailDomain(domain);
    if (personal) {
        if (isValidAuditedException(normalizedEmail, options.auditedException)) {
            return {
                allowed: true,
                normalizedEmail,
                domain,
                code: 'SUPER_ADMIN_AUDITED_EXCEPTION',
                isPersonalDomain: true,
                isInternalSynthetic: false,
                exceptionApplied: true,
            };
        }
        return {
            allowed: false,
            normalizedEmail,
            domain,
            code: 'PERSONAL_DOMAIN_BLOCKED',
            isPersonalDomain: true,
            isInternalSynthetic: false,
            exceptionApplied: false,
            reason: `Política MINREPORT Cero Emails Particulares: el dominio "${domain}" no está permitido para cuentas B2B. Utilice un correo corporativo institucional o solicite excepción auditada a SUPER_ADMIN.`,
        };
    }

    return {
        allowed: true,
        normalizedEmail,
        domain,
        code: 'CORPORATE_DOMAIN_ALLOWED',
        isPersonalDomain: false,
        isInternalSynthetic: false,
        exceptionApplied: false,
    };
}

/**
 * Genera el identificador técnico no ruteable para personal de terreno sin correo corporativo:
 * `rut_<sha256_16>@internal.minreport.local`.
 */
export function buildInternalFieldWorkerEmail(rawTaxId: string): string {
    const canonical = String(rawTaxId || '')
        .replace(/[\s.-]/g, '')
        .trim()
        .toUpperCase();
    if (!canonical) {
        throw new Error('Se requiere un RUT/identificador válido para generar el alias técnico de terreno.');
    }
    const sha256Hex = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
    const hash16 = sha256Hex.slice(0, 16);
    return `rut_${hash16}@${INTERNAL_FIELD_EMAIL_DOMAIN}`;
}

/**
 * Calcula un hash SHA-256 determinista del RUT para trazabilidad sin PII en AuditLedger.
 */
export function computeRutAuditHash(rawTaxId?: string | null): string | null {
    const canonical = String(rawTaxId || '')
        .replace(/[\s.-]/g, '')
        .trim()
        .toUpperCase();
    if (!canonical) return null;
    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}
