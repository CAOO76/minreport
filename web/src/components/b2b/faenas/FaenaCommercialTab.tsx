import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import type { MiningProjectDetailResponse } from '../../../services/b2bProjectsService';
import type {
    DynamicContractDigest,
    MiningProjectProfile,
    MiningTenure,
} from '../../../contracts/mining-projects.contracts';
import type { FaenaTab } from './faenasFormTypes';
import FaenaEnamiTab from './FaenaEnamiTab';
import FaenaPoderesCompraTab from './FaenaPoderesCompraTab';

export type CommercialSubTab = 'ENAMI' | 'COMPRADORES';

export interface FaenaCommercialTabProps {
    project: MiningProjectProfile;
    accountId: string;
    tenures: MiningTenure[];
    legalDocuments?: MiningProjectDetailResponse['legalDocuments'];
    digests?: DynamicContractDigest[];
    privateLegalRecords?: MiningProjectDetailResponse['privateLegalRecords'];
    readOnly?: boolean;
    hidePrivateEconomicTerms?: boolean;
    uploadingEnami?: boolean;
    uploadingOfftake?: boolean;
    initialSubTab?: CommercialSubTab;
    activeSubTab?: CommercialSubTab;
    onChangeSubTab?: (subTab: CommercialSubTab) => void;
    onUploadEnamiPdf?: (
        file: File,
        category: 'ENAMI_PADRON' | 'ENAMI_CONTRACT' | 'ENAMI_CERTIFICATE' | 'ENAMI_ANEXO'
    ) => Promise<void> | void;
    onUploadOfftakePdf?: (
        file: File,
        category: 'PRIVATE_BUYER_CONTRACT' | 'MAQUILA_AGREEMENT'
    ) => Promise<void> | void;
    onNavigateTab?: (tab: FaenaTab) => void;
}

export const FaenaCommercialTab: React.FC<FaenaCommercialTabProps> = ({
    project,
    accountId,
    tenures,
    legalDocuments = [],
    digests = [],
    privateLegalRecords = [],
    readOnly = false,
    hidePrivateEconomicTerms = false,
    uploadingEnami = false,
    uploadingOfftake = false,
    initialSubTab = 'ENAMI',
    activeSubTab: controlledSubTab,
    onChangeSubTab,
    onUploadEnamiPdf,
    onUploadOfftakePdf,
    onNavigateTab,
}) => {
    const { t } = useTranslation();
    const [internalSubTab, setInternalSubTab] = useState<CommercialSubTab>(initialSubTab);

    useEffect(() => {
        if (!controlledSubTab) {
            setInternalSubTab(initialSubTab);
        }
    }, [initialSubTab, controlledSubTab]);

    const currentSubTab = controlledSubTab ?? internalSubTab;

    const handleSelectSubTab = (next: CommercialSubTab) => {
        if (!controlledSubTab) {
            setInternalSubTab(next);
        }
        onChangeSubTab?.(next);
    };

    const subTabs: Array<{ id: CommercialSubTab; label: string }> = [
        { id: 'ENAMI', label: t('b2b_faenas.commercial_subtab_enami') },
        { id: 'COMPRADORES', label: t('b2b_faenas.commercial_subtab_buyers') },
    ];

    return (
        <div className="flex flex-col min-h-full bg-[#FFFFFF] dark:bg-[#000000] rounded-none shadow-none">
            <nav
                aria-label={t('b2b_faenas.commercial_nav_aria')}
                className="px-fib-21 lg:px-fib-34 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center gap-fib-21 shrink-0"
            >
                {subTabs.map((item) => {
                    const isActive = currentSubTab === item.id;
                    return (
                        <button
                            key={item.id}
                            type="button"
                            role="tab"
                            aria-selected={isActive}
                            onClick={() => handleSelectSubTab(item.id)}
                            className={cn(
                                'min-h-[48px] px-fib-8 bg-transparent border-0 border-b-2 outline-none font-mono text-data-dense uppercase tracking-wider whitespace-nowrap transition-colors cursor-pointer rounded-none shadow-none',
                                isActive
                                    ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                    : 'border-transparent text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                            )}
                        >
                            {item.label}
                        </button>
                    );
                })}
            </nav>

            <div className="flex-1 min-h-0">
                {currentSubTab === 'ENAMI' ? (
                    <FaenaEnamiTab
                        project={project}
                        accountId={accountId}
                        tenures={tenures}
                        legalDocuments={legalDocuments}
                        digests={digests}
                        readOnly={readOnly}
                        hidePrivateEconomicTerms={hidePrivateEconomicTerms}
                        uploading={uploadingEnami}
                        onUploadEnamiPdf={onUploadEnamiPdf}
                        onNavigateTab={onNavigateTab}
                    />
                ) : (
                    <FaenaPoderesCompraTab
                        project={project}
                        accountId={accountId}
                        digests={digests}
                        privateLegalRecords={privateLegalRecords}
                        legalDocuments={legalDocuments}
                        readOnly={readOnly}
                        hidePrivateEconomicTerms={hidePrivateEconomicTerms}
                        uploading={uploadingOfftake}
                        onUploadOfftakePdf={onUploadOfftakePdf}
                    />
                )}
            </div>
        </div>
    );
};

export default FaenaCommercialTab;
