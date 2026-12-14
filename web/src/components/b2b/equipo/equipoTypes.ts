import type { B2BSeatRole } from '../../../contracts';
import type { SupplyOperationalRole } from '../../../contracts/supply.contracts';
import type { B2BMemberRecord, WhatsAppOptInStatus } from '../../../services/StaffService';

export const COUNTRY_OPTIONS = [
    { code: 'CL', taxPlaceholder: '12.345.678-9' },
    { code: 'PE', taxPlaceholder: '20123456789' },
    { code: 'BR', taxPlaceholder: '11.222.333/0001-81' },
    { code: 'AR', taxPlaceholder: '20-12345678-9' },
    { code: 'US', taxPlaceholder: '12-3456789' },
    { code: 'AU', taxPlaceholder: '51824753556' },
    { code: 'CA', taxPlaceholder: '123456789RC0001' },
    { code: 'MX', taxPlaceholder: 'MIN260101ABC' },
    { code: 'CO', taxPlaceholder: '900123456-1' },
    { code: 'ES', taxPlaceholder: 'ESB12345678' },
    { code: 'INTL', taxPlaceholder: 'TAX-ID-0001' },
];

export const SUPPLY_ROLE_OPTIONS: readonly SupplyOperationalRole[] = [
    'CAMP_MANAGER',
    'MECHANIC_TECH',
    'OPS_FOREMAN',
    'WAREHOUSE_KEEPER',
    'HSEC_OFFICER',
    'BUYER',
    'SITE_ADMIN',
    'OWNER_EXEC',
];

export const LBL =
    'block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6] mb-fib-8';

export const INP =
    'w-full min-h-[48px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] px-fib-13 py-fib-8 text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6] focus:outline-none focus:border-[#C68346] rounded-none shadow-none transition-colors disabled:opacity-50 disabled:cursor-not-allowed select-text';

export const FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center disabled:opacity-30 disabled:cursor-not-allowed';

export function deriveOptInStatus(member: B2BMemberRecord): WhatsAppOptInStatus {
    if (member.whatsappOptInStatus) return member.whatsappOptInStatus;
    if (member.whatsappOptInAt) return 'ACTIVE';
    if (member.phoneE164) return 'PENDING_DOUBLE_OPT_IN';
    return 'UNSET';
}

export function roleTextClass(role: B2BSeatRole): string {
    switch (role) {
        case 'OWNER':
            return 'text-[#C68346] font-bold';
        case 'ADMIN':
            return 'text-[#00AEEF] font-bold';
        case 'OPERATOR':
            return 'text-[#0F172A] dark:text-[#F3F4F6]';
        case 'VIEWER':
            return 'text-[#475569] dark:text-[#8A93A6]';
        default:
            return 'text-[#475569] dark:text-[#8A93A6]';
    }
}

export function optInStatusClass(status: WhatsAppOptInStatus): string {
    switch (status) {
        case 'ACTIVE':
            return 'text-[#00AEEF]';
        case 'PENDING_DOUBLE_OPT_IN':
        case 'REVOKED':
            return 'text-[#C68346]';
        default:
            return 'text-[#475569] dark:text-[#8A93A6]';
    }
}
