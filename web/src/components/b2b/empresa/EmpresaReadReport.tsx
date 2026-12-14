import React from 'react';
import { useTranslation } from 'react-i18next';
import { CopyButton } from '../../common/CopyButton';
import SecureImage from '../../common/SecureImage';
import CoBrandedReportHeader from '../../common/CoBrandedReportHeader';
import { SovereignGeoMapLazy } from '../../geo/SovereignGeoMapLazy';
import type { CanonicalGeoFix } from '../../../contracts/geo.contracts';
import type { TenantLogoDescriptor } from '../../../contracts/media.contracts';
import {
    formatKbCas,
    SECTION_HEADER,
    type EmpresaProfileFormState,
} from './empresaTypes';

export interface EmpresaReadReportProps {
    accountId: string;
    accountName: string;
    form: EmpresaProfileFormState;
    isChilean: boolean;
    isEduSandbox: boolean;
    geoFix: CanonicalGeoFix | null;
    wgsFormatted: string;
    utmFormatted: string;
    effectiveReadLogoUrl: string;
    resolvedReadLogoSrc: string;
    effectiveLogoDescriptor: TenantLogoDescriptor | null;
}

export const EmpresaReadReport: React.FC<EmpresaReadReportProps> = ({
    accountId,
    accountName,
    form,
    isChilean,
    isEduSandbox,
    geoFix,
    wgsFormatted,
    utmFormatted,
    effectiveReadLogoUrl,
    resolvedReadLogoSrc,
    effectiveLogoDescriptor,
}) => {
    const { t } = useTranslation();
    const undeclaredLabel = t('core_empresa.undeclared');

    const renderReadField = (
        label: string,
        value: string,
        opts?: { mono?: boolean; copyable?: boolean }
    ) => {
        const clean = value?.trim() || '';
        return (
            <div className="py-fib-13 px-fib-21 flex flex-col sm:flex-row sm:items-center justify-between gap-fib-8">
                <span className="text-data-dense text-[#475569] dark:text-[#8A93A6]">
                    {label}
                </span>
                {clean ? (
                    <div className="inline-flex items-center gap-fib-8">
                        <span
                            className={`text-data-dense font-semibold text-[#0F172A] dark:text-[#F3F4F6] ${
                                opts?.mono ? 'font-mono tabular-nums' : ''
                            } ${opts?.copyable ? 'select-text' : ''}`}
                        >
                            {clean}
                        </span>
                        {opts?.copyable && (
                            <CopyButton
                                value={clean}
                                title={t('core_empresa.copy_field', { field: label })}
                            />
                        )}
                    </div>
                ) : (
                    <span className="text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                        {undeclaredLabel}
                    </span>
                )}
            </div>
        );
    };

    return (
        <div className="space-y-fib-21">
            <CoBrandedReportHeader
                title={t('core_empresa.report_header_title')}
                documentCode={`TENANT-${accountId.slice(0, 8).toUpperCase()}`}
                organizationName={form.razonSocial || accountName}
                coBrandingLogoUrl={effectiveReadLogoUrl || null}
                utmStamp={utmFormatted || null}
                isEduSandbox={isEduSandbox}
            />

            <div className="grid grid-cols-1 lg:grid-cols-[61.8fr_38.2fr] gap-fib-21 items-start">
                {/* ÁREA MAYOR (61.8%): Identificación Legal y Direcciones */}
                <div className="space-y-fib-21">
                    <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none">
                        <div className={SECTION_HEADER}>
                            <h2 className="text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('core_empresa.sec_legal_read')}
                            </h2>
                        </div>
                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                            {renderReadField(t('core_empresa.field_tenant_id'), accountId, {
                                mono: true,
                                copyable: true,
                            })}
                            {renderReadField(t('core_empresa.field_razon_social'), form.razonSocial)}
                            {renderReadField(
                                isChilean ? t('core_empresa.field_rut_cl') : t('core_empresa.field_tax_id'),
                                form.rut,
                                { mono: true, copyable: true }
                            )}
                            {renderReadField(t('core_empresa.field_fantasy_name'), form.nombreFantasia)}
                            {renderReadField(t('core_empresa.field_giro'), form.giro)}
                        </div>
                    </section>

                    <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none">
                        <div className={SECTION_HEADER}>
                            <h2 className="text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('core_empresa.sec_address_read')}
                            </h2>
                        </div>
                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                            {renderReadField(t('core_empresa.field_main_address'), form.direccionComercial)}
                            {renderReadField(t('core_empresa.field_commune'), form.comunaComercial)}
                            {renderReadField(t('core_empresa.field_city'), form.ciudadComercial)}
                            {renderReadField(t('core_empresa.field_region'), form.regionComercial)}
                            {renderReadField(t('core_empresa.field_postal_code'), form.postalCode, {
                                mono: true,
                                copyable: Boolean(form.postalCode),
                            })}
                            {renderReadField(t('core_empresa.field_branch_address'), form.direccionSucursal)}
                            {renderReadField(t('core_empresa.field_wgs84'), wgsFormatted, {
                                mono: true,
                                copyable: Boolean(wgsFormatted),
                            })}
                            {renderReadField(t('core_empresa.field_utm'), utmFormatted, {
                                mono: true,
                                copyable: Boolean(utmFormatted),
                            })}
                        </div>
                        <div className="p-fib-21 border-t border-[#E2E8F0] dark:border-[#12151C]">
                            <SovereignGeoMapLazy
                                fix={geoFix}
                                interactive={false}
                                label={form.razonSocial}
                            />
                        </div>
                    </section>
                </div>

                {/* ÁREA MENOR (38.2%): Contacto Oficial y Co-Branding */}
                <aside className="space-y-fib-21">
                    <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none">
                        <div className={SECTION_HEADER}>
                            <h2 className="text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('core_empresa.sec_channels_read')}
                            </h2>
                        </div>
                        <div className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                            {renderReadField(t('core_empresa.field_email_commercial'), form.emailComercial, {
                                mono: true,
                                copyable: true,
                            })}
                            {renderReadField(
                                isChilean
                                    ? t('core_empresa.field_email_dte_sii')
                                    : t('core_empresa.field_email_tax'),
                                form.emailTributario,
                                { mono: true, copyable: true }
                            )}
                            {renderReadField(t('core_empresa.field_email_domain'), form.emailDomain, {
                                mono: true,
                                copyable: true,
                            })}
                            {renderReadField(
                                t('core_empresa.field_phone_primary'),
                                form.telefonoPrincipal,
                                { mono: true, copyable: Boolean(form.telefonoPrincipal) }
                            )}
                            {renderReadField(
                                t('core_empresa.field_phone_secondary'),
                                form.telefonoSecundario,
                                { mono: true, copyable: Boolean(form.telefonoSecundario) }
                            )}
                        </div>
                    </section>

                    <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none">
                        <div className={SECTION_HEADER}>
                            <h2 className="text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('core_empresa.sec_cobranding')}
                            </h2>
                        </div>
                        <div className="p-fib-21 space-y-fib-13">
                            {isEduSandbox && (
                                <span className="block font-mono text-microcopy uppercase text-[#00AEEF]">
                                    {t('core_empresa.edu_logo_managed')}
                                </span>
                            )}
                            {resolvedReadLogoSrc ? (
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                                    <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] p-fib-13 flex flex-col items-center justify-center min-h-[96px] rounded-none">
                                        <span className="self-start font-mono text-microcopy uppercase text-[#475569] mb-fib-8">
                                            {t('core_empresa.preview_light')}
                                        </span>
                                        <SecureImage
                                            src={resolvedReadLogoSrc}
                                            alt={form.razonSocial || t('core_empresa.logo_alt_light')}
                                            className="max-h-12 max-w-[160px] object-contain"
                                        />
                                    </div>
                                    <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#000000] p-fib-13 flex flex-col items-center justify-center min-h-[96px] rounded-none">
                                        <span className="self-start font-mono text-microcopy uppercase text-[#8A93A6] mb-fib-8">
                                            {t('core_empresa.preview_dark')}
                                        </span>
                                        <SecureImage
                                            src={resolvedReadLogoSrc}
                                            alt={form.razonSocial || t('core_empresa.logo_alt_dark')}
                                            className="max-h-12 max-w-[160px] object-contain"
                                        />
                                    </div>
                                </div>
                            ) : (
                                <span className="block font-mono text-data-dense text-[#475569] dark:text-[#8A93A6]">
                                    {undeclaredLabel}
                                </span>
                            )}

                            {effectiveLogoDescriptor && (
                                <div className="pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C] font-mono text-microcopy tabular-nums text-[#475569] dark:text-[#8A93A6] space-y-fib-8">
                                    <div className="text-[#0F172A] dark:text-[#F3F4F6]">
                                        ORIG {formatKbCas(effectiveLogoDescriptor.originalBytes)} ➔ CAS{' '}
                                        {formatKbCas(effectiveLogoDescriptor.optimizedBytes)} (-
                                        {effectiveLogoDescriptor.savingsPct.toFixed(1)}%)
                                    </div>
                                    <div className="truncate text-[#475569] dark:text-[#8A93A6] select-text">
                                        SHA-256: {effectiveLogoDescriptor.sha256.slice(0, 16)}…
                                    </div>
                                </div>
                            )}
                        </div>
                    </section>
                </aside>
            </div>
        </div>
    );
};

export default EmpresaReadReport;
