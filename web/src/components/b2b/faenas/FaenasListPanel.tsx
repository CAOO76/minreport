import React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import M3LinearProgress from '../../common/M3LinearProgress';
import type { MiningProjectProfile } from '../../../contracts/mining-projects.contracts';

export interface FaenasListPanelProps {
    projects: MiningProjectProfile[];
    selectedProjectId: string;
    loading: boolean;
    onSelectProject: (projectId: string) => void;
}

export const FaenasListPanel: React.FC<FaenasListPanelProps> = ({
    projects,
    selectedProjectId,
    loading,
    onSelectProject,
}) => {
    const { t } = useTranslation();

    return (
        <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none">
            <div className="px-fib-21 py-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between">
                <h2 className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                    {t('b2b_faenas.sites_list_title')}
                </h2>
                <span className="font-mono text-microcopy tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                    {projects.length}
                </span>
            </div>
            {loading ? (
                <div className="p-fib-21">
                    <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.title')} />
                </div>
            ) : projects.length === 0 ? (
                <div className="p-fib-21 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                    {t('b2b_faenas.sites_empty')}
                </div>
            ) : (
                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                    {projects.map((proj) => {
                        const isSelected = proj.projectId === selectedProjectId;
                        const isCriticalStatus =
                            proj.operationalStatus === 'TITLE_EXPIRED' ||
                            proj.operationalStatus === 'CLOSED';
                        return (
                            <button
                                key={proj.projectId}
                                type="button"
                                onClick={() => onSelectProject(proj.projectId)}
                                className={cn(
                                    'w-full min-h-[48px] text-left px-fib-21 py-fib-13 flex flex-wrap items-center justify-between gap-fib-13 transition-colors cursor-pointer rounded-none shadow-none border-0 border-l-[3px]',
                                    isSelected
                                        ? 'bg-[#FFFFFF] dark:bg-[#000000] border-l-[#C68346]'
                                        : isCriticalStatus
                                          ? 'bg-transparent border-l-[#C68346] hover:bg-[#FFFFFF]/60 dark:hover:bg-[#000000]/60'
                                          : 'bg-transparent border-l-transparent hover:bg-[#FFFFFF]/60 dark:hover:bg-[#000000]/60'
                                )}
                            >
                                <div className="min-w-0">
                                    <div className="font-semibold text-body-main text-[#0F172A] dark:text-[#F3F4F6] truncate flex items-center gap-fib-8">
                                        <span className="truncate">{proj.projectName}</span>
                                        {proj.projectCode && (
                                            <span className="font-mono text-microcopy text-[#475569] dark:text-[#8A93A6] shrink-0">
                                                [{proj.projectCode}]
                                            </span>
                                        )}
                                    </div>
                                    <div className="font-mono text-microcopy text-[#475569] dark:text-[#8A93A6] tabular-nums">
                                        CL · {proj.commune || '—'}, {proj.region || '—'} ·{' '}
                                        {t(`b2b_faenas.stage_${proj.regulatoryStage}`)}
                                    </div>
                                </div>
                                <div className="flex items-center gap-fib-13 font-mono text-microcopy uppercase tabular-nums shrink-0">
                                    {proj.sernageomin?.authorizedMonthlyTpm ? (
                                        <span className="text-[#475569] dark:text-[#8A93A6]">
                                            {proj.sernageomin.authorizedMonthlyTpm}{' '}
                                            {t('b2b_operacion.tpm_short')}
                                        </span>
                                    ) : null}
                                    <span
                                        className={cn(
                                            'font-bold',
                                            proj.operationalStatus === 'ACTIVE'
                                                ? 'text-[#00AEEF]'
                                                : 'text-[#C68346]'
                                        )}
                                    >
                                        {t(`b2b_faenas.status_${proj.operationalStatus}`)}
                                    </span>
                                </div>
                            </button>
                        );
                    })}
                </div>
            )}
        </section>
    );
};

export default FaenasListPanel;
