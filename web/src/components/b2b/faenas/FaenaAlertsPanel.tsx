import React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import type { ComplianceAlert } from '../../../contracts/mining-projects.contracts';

export interface FaenaAlertsPanelProps {
    alerts: ComplianceAlert[];
}

export const FaenaAlertsPanel: React.FC<FaenaAlertsPanelProps> = ({ alerts }) => {
    const { t } = useTranslation();

    return (
        <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] rounded-none shadow-none">
            <header className="px-fib-21 py-fib-13 bg-[#F8FAFC] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between">
                <h2 className="font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                    {t('b2b_faenas.sec_alerts')}
                </h2>
                <span className="font-mono text-microcopy tabular-nums text-[#C68346]">
                    {alerts.length}
                </span>
            </header>
            {alerts.length === 0 ? (
                <div className="p-fib-21 font-mono text-data-dense text-[#94A3B8] dark:text-[#5A6072]">
                    {t('b2b_faenas.no_alerts')}
                </div>
            ) : (
                <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C] max-h-[420px] overflow-y-auto">
                    {alerts.map((al) => (
                        <div
                            key={al.alertId}
                            className={cn(
                                'px-fib-13 py-fib-13 font-mono space-y-fib-8 border-l-[3px]',
                                al.severity === 'CRITICAL'
                                    ? 'border-l-[#C68346]'
                                    : al.severity === 'ATTENTION'
                                      ? 'border-l-[#00AEEF]'
                                      : 'border-l-transparent'
                            )}
                        >
                            <div className="flex items-center justify-between gap-fib-8 text-microcopy tabular-nums">
                                <span className="uppercase text-[#475569] dark:text-[#8A93A6]">
                                    {al.category}
                                </span>
                                <span
                                    className={
                                        al.severity === 'CRITICAL'
                                            ? 'text-[#C68346] font-bold'
                                            : 'text-[#00AEEF]'
                                    }
                                >
                                    {al.dueDate} ({al.daysRemaining}d)
                                </span>
                            </div>
                            <div className="text-data-dense font-sans text-[#0F172A] dark:text-[#F3F4F6]">
                                {al.title}
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </section>
    );
};

export default FaenaAlertsPanel;
