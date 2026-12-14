import type { CanonicalGeoFix } from '../../../contracts/geo.contracts';
import type {
    ConcessionType,
    EnamiPadronModality,
    ExploitationTitleType,
    MiningCrsDatum,
    ProjectOperationalStatus,
    RegulatoryStage,
    StepUpActionType,
} from '../../../contracts/mining-projects.contracts';
import type { AdminStepUpOtpConfirmResult } from '../AdminStepUpOtpModal';

export const FAENAS_LBL =
    'block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6] mb-fib-8';

export const FAENAS_INP =
    'w-full min-h-[48px] bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] px-fib-13 py-fib-8 text-data-dense font-mono text-[#0F172A] dark:text-[#F3F4F6] focus:outline-none focus:border-[#C68346] rounded-none shadow-none transition-colors disabled:opacity-50 select-text';

export const FAENAS_FLAT_ICON_BTN =
    'min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer rounded-none shadow-none inline-flex items-center justify-center';

export const FAENAS_PRIMARY_BTN =
    'min-h-[48px] px-fib-21 py-fib-8 bg-[#C68346] hover:opacity-90 text-[#000000] font-mono text-microcopy font-bold uppercase border-0 cursor-pointer rounded-none shadow-none transition-opacity';

export type FaenaTab = 'OVERVIEW' | 'TENURES' | 'SERNAGEOMIN' | 'ENAMI' | 'MANAGER';

export interface PendingStepUpAction {
    actionType: StepUpActionType;
    title: string;
    description?: string;
    payloadForHash: unknown;
    execute: (res: AdminStepUpOtpConfirmResult) => Promise<void>;
}

export const REGIONS_CL = [
    'Arica y Parinacota',
    'Tarapacá',
    'Antofagasta',
    'Atacama',
    'Coquimbo',
    'Valparaíso',
    'Metropolitana',
    "O'Higgins",
    'Maule',
    'Ñuble',
    'Biobío',
    'La Araucanía',
    'Los Ríos',
    'Los Lagos',
    'Aysén',
    'Magallanes',
];

export interface NewSiteFormState {
    projectName: string;
    projectCode: string;
    region: string;
    commune: string;
    mineralTargets: string;
    regulatoryStage: RegulatoryStage;
    geoFix: CanonicalGeoFix | null;
}

export interface GeneralFormState {
    projectName: string;
    projectCode: string;
    region: string;
    commune: string;
    mineralTargets: string;
    operationalStatus: ProjectOperationalStatus;
    geoFix: CanonicalGeoFix | null;
}

export type ClosurePlanType = 'EXEMPT_DM' | 'SIMPLIFIED' | 'GENERAL' | 'PENDING';

export interface SernageominFormState {
    regulatoryStage: RegulatoryStage;
    resolutionNumber: string;
    resolutionDate: string;
    expiryDate: string;
    authorizedMonthlyTpm: string;
    art21NoticeDate: string;
    closurePlanType: ClosurePlanType;
    closurePlanResolution: string;
    rcaNumber: string;
    financialGuaranteeExpiryDate: string;
    quinquennialAuditDueDate: string;
    tempSuspensionStartDate: string;
}

export interface EnamiFormState {
    enrolled: boolean;
    padronNumber: string;
    issueDate: string;
    expiryDate: string;
    authorizedMonthlyTms: string;
    modality: EnamiPadronModality;
    enabledPlants: string;
}

export interface TenureFormState {
    conservadorMinas: string;
    fojas: string;
    numero: string;
    anio: string;
    concessionName: string;
    concessionType: ConcessionType;
    surfaceHa: string;
    rolNacionalMinero: string;
    crsDatum: MiningCrsDatum;
    registeredOwnerName: string;
    registeredOwnerTaxId: string;
    cdvIssueDate: string;
    tgrPatentPaidYears: string;
    tgrPatentReducedBenefit: boolean;
    exploitationTitleType: ExploitationTitleType;
    permitExpiryDate: string;
    grantorName: string;
    grantorTaxId: string;
    contractStartDate: string;
    contractEndDate: string;
    notaryOrRegistryRef: string;
    hipotecasInscribed: boolean;
}

export interface ManagerFormState {
    primaryManagerUid: string;
    actingManagerUid: string;
    actingValidUntil: string;
    reason: string;
}
