import {
    CanonicalGeoFixSchema,
    type CanonicalGeoFix,
} from '../../../contracts/geo.contracts';
import {
    TenantLogoDescriptorSchema,
    type TenantLogoDescriptor,
} from '../../../contracts/media.contracts';
import type { PowerRegistryType } from '../../../contracts/mining-projects.contracts';
import { getApiUrl } from '../../../utils/network';

export const LBL =
    'block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6] mb-fib-8';

export const INP =
    'w-full min-h-[48px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] px-fib-13 py-fib-8 text-data-dense text-[#0F172A] dark:text-[#F3F4F6] focus:outline-none focus:border-[#C68346] rounded-none shadow-none transition-colors disabled:opacity-50 disabled:cursor-not-allowed select-text';

export const SECTION_HEADER =
    'px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center justify-between';

export const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

export interface EmpresaProfileFormState {
    razonSocial: string;
    nombreFantasia: string;
    rut: string;
    giro: string;
    direccionComercial: string;
    comunaComercial: string;
    ciudadComercial: string;
    regionComercial: string;
    direccionSucursal: string;
    emailComercial: string;
    emailTributario: string;
    emailDomain: string;
    telefonoPrincipal: string;
    telefonoSecundario: string;
    postalCode: string;
}

export interface KycFormState {
    repFullName: string;
    repTaxId: string;
    powerRegistryType: PowerRegistryType;
    cveOrFolio: string;
    powerIssueDate: string;
    powerDocCasSha256: string;
    siiFolderCasSha256: string;
    contactFullName: string;
    contactEmail: string;
    contactPhone: string;
    contactJobTitle: string;
}

export function buildEmpresaFormFromAccount(account: Record<string, any> | null | undefined): EmpresaProfileFormState {
    return {
        razonSocial: account?.name || '',
        nombreFantasia: account?.nombreFantasia || '',
        rut: account?.taxId || '',
        giro: account?.giro || '',
        direccionComercial: account?.direccionComercial || '',
        comunaComercial: account?.commune || '',
        ciudadComercial: account?.city || '',
        regionComercial: account?.region || '',
        direccionSucursal: account?.direccionSucursal || '',
        emailComercial: account?.emailComercial || '',
        emailTributario: account?.emailTributario || '',
        emailDomain: account?.email_domain || '',
        telefonoPrincipal: account?.telefonoPrincipal || '',
        telefonoSecundario: account?.telefonoSecundario || '',
        postalCode: account?.postal_code || '',
    };
}

export function parseAccountGeoFix(account: unknown): CanonicalGeoFix | null {
    const raw = (account as { geoFix?: unknown } | null)?.geoFix;
    if (!raw) return null;
    const parsed = CanonicalGeoFixSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
}

export function parseAccountCorporateLogo(account: unknown): TenantLogoDescriptor | null {
    const raw = (account as { corporateLogo?: unknown } | null)?.corporateLogo;
    if (!raw || typeof raw !== 'object') return null;
    const parsed = TenantLogoDescriptorSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
}

export function parseAccountLegacyLogoUrl(account: unknown): string {
    const acc = account as { corporateLogo?: unknown; coBrandingLogoUrl?: unknown } | null;
    const raw =
        typeof (acc?.corporateLogo as { downloadUrl?: unknown } | undefined)?.downloadUrl === 'string'
            ? String((acc?.corporateLogo as { downloadUrl?: string }).downloadUrl)
            : typeof acc?.corporateLogo === 'string'
              ? acc.corporateLogo
              : typeof acc?.coBrandingLogoUrl === 'string'
                ? acc.coBrandingLogoUrl
                : '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:') || trimmed.includes(';base64,')) {
        return '';
    }
    return trimmed;
}

export function formatKbCas(bytes: number): string {
    return `${(bytes / 1024).toFixed(1)} KB`;
}

export function resolveDisplayLogoUrl(rawUrl: string): string {
    const clean = rawUrl.trim();
    if (!clean) return '';
    return clean.startsWith('/api/') ? getApiUrl(clean) : clean;
}
