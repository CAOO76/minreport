import React from 'react';
import { useTranslation } from 'react-i18next';
import { CopyButton } from '../../common/CopyButton';
import SecureImage from '../../common/SecureImage';
import M3LinearProgress from '../../common/M3LinearProgress';
import { SovereignGeoMapLazy } from '../../geo/SovereignGeoMapLazy';
import type { CanonicalGeoFix, GeoResolvedCandidate } from '../../../contracts/geo.contracts';
import type { TenantLogoDescriptor } from '../../../contracts/media.contracts';
import {
    FLAT_ICON_BTN,
    formatKbCas,
    INP,
    LBL,
    type EmpresaProfileFormState,
} from './empresaTypes';

export interface EmpresaEditFormProps {
    form: EmpresaProfileFormState;
    onChangeField: (k: keyof EmpresaProfileFormState, v: string) => void;
    isChilean: boolean;
    isEduSandbox: boolean;
    searchTerm: string;
    setSearchTerm: (v: string) => void;
    showDropdown: boolean;
    setShowDropdown: (v: boolean) => void;
    dropdownRef: React.RefObject<HTMLDivElement | null>;
    filteredActivities: Array<{ code: string; label: string }>;
    addressSearchTerm: string;
    setAddressSearchTerm: (v: string) => void;
    showAddressDropdown: boolean;
    setShowAddressDropdown: (v: boolean) => void;
    addressDropdownRef: React.RefObject<HTMLDivElement | null>;
    addressLoading: boolean;
    addressPredictions: GeoResolvedCandidate[];
    onSelectAddressCandidate: (cand: GeoResolvedCandidate) => void;
    geoFix: CanonicalGeoFix | null;
    setGeoFix: (fix: CanonicalGeoFix | null) => void;
    capturingGps: boolean;
    onCaptureCurrentPosition: () => void;
    geoNotice: string | null;
    setGeoNotice: (v: string | null) => void;
    wgsFormatted: string;
    utmFormatted: string;
    resolvedReadLogoSrc: string;
    effectiveLogoDescriptor: TenantLogoDescriptor | null;
    logoUploading: boolean;
    logoUploadError: string | null;
    onLogoUpload: (e: React.ChangeEvent<HTMLInputElement>) => void;
    onResetLogo: () => void;
    saving: boolean;
    onSubmit: (e: React.FormEvent) => void;
    onCancel: () => void;
}

export const EmpresaEditForm: React.FC<EmpresaEditFormProps> = ({
    form,
    onChangeField,
    isChilean,
    isEduSandbox,
    searchTerm,
    setSearchTerm,
    showDropdown,
    setShowDropdown,
    dropdownRef,
    filteredActivities,
    addressSearchTerm,
    setAddressSearchTerm,
    showAddressDropdown,
    setShowAddressDropdown,
    addressDropdownRef,
    addressLoading,
    addressPredictions,
    onSelectAddressCandidate,
    geoFix,
    setGeoFix,
    capturingGps,
    onCaptureCurrentPosition,
    geoNotice,
    setGeoNotice,
    wgsFormatted,
    utmFormatted,
    resolvedReadLogoSrc,
    effectiveLogoDescriptor,
    logoUploading,
    logoUploadError,
    onLogoUpload,
    onResetLogo,
    saving,
    onSubmit,
    onCancel,
}) => {
    const { t } = useTranslation();
    const undeclaredLabel = t('core_empresa.undeclared');

    return (
        <form
            onSubmit={onSubmit}
            autoComplete="off"
            spellCheck={false}
            className="space-y-fib-21"
        >
            <div className="grid grid-cols-1 lg:grid-cols-[61.8fr_38.2fr] gap-fib-21 items-start">
                {/* ÁREA MAYOR (61.8%): Edición Legal y Direcciones */}
                <div className="space-y-fib-21">
                    <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] p-fib-21 rounded-none shadow-none space-y-fib-13">
                        <h2 className="text-microcopy font-mono uppercase text-[#C68346] border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-8">
                            {t('core_empresa.edit_sec_1')}
                        </h2>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-fib-13">
                            <div className="md:col-span-2">
                                <label htmlFor="empresa_razon_social" className={LBL}>
                                    {t('core_empresa.field_razon_social')} *
                                </label>
                                <input
                                    id="empresa_razon_social"
                                    type="text"
                                    required
                                    autoComplete="off"
                                    spellCheck={false}
                                    value={form.razonSocial}
                                    onChange={(e) => onChangeField('razonSocial', e.target.value)}
                                    className={INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="empresa_rut" className={LBL}>
                                    {isChilean
                                        ? t('core_empresa.field_rut_cl')
                                        : t('core_empresa.field_tax_id_short')}
                                </label>
                                <div className="flex items-center gap-fib-8">
                                    <input
                                        id="empresa_rut"
                                        type="text"
                                        disabled
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={form.rut}
                                        className={`${INP} font-mono tabular-nums`}
                                    />
                                    {form.rut.trim() && (
                                        <CopyButton
                                            value={form.rut}
                                            title={t('core_empresa.copy_field', {
                                                field: isChilean
                                                    ? t('core_empresa.field_rut_cl')
                                                    : t('core_empresa.field_tax_id_short'),
                                            })}
                                        />
                                    )}
                                </div>
                            </div>
                            <div>
                                <label htmlFor="empresa_nombre_fantasia" className={LBL}>
                                    {t('core_empresa.field_fantasy_name')}
                                </label>
                                <input
                                    id="empresa_nombre_fantasia"
                                    type="text"
                                    autoComplete="off"
                                    spellCheck={false}
                                    value={form.nombreFantasia}
                                    onChange={(e) => onChangeField('nombreFantasia', e.target.value)}
                                    className={INP}
                                />
                            </div>
                            <div className="md:col-span-2">
                                <label htmlFor="empresa_giro" className={LBL}>
                                    {isChilean
                                        ? t('core_empresa.field_giro_sii')
                                        : t('core_empresa.field_giro')}
                                </label>
                                {isChilean ? (
                                    <div className="relative" ref={dropdownRef}>
                                        <input
                                            id="empresa_giro"
                                            type="text"
                                            autoComplete="off"
                                            spellCheck={false}
                                            placeholder={t('core_empresa.sii_search_placeholder')}
                                            value={searchTerm || form.giro}
                                            onFocus={() => setShowDropdown(true)}
                                            onChange={(e) => {
                                                setSearchTerm(e.target.value);
                                                setShowDropdown(true);
                                                if (!e.target.value) onChangeField('giro', '');
                                            }}
                                            className={INP}
                                        />
                                        {showDropdown && (
                                            <div className="absolute z-[100] w-full mt-fib-8 bg-[#FFFFFF] dark:bg-[#07090D] border border-[#E2E8F0] dark:border-[#12151C] shadow-none max-h-60 overflow-y-auto rounded-none">
                                                {filteredActivities.length > 0 ? (
                                                    filteredActivities.map((act) => (
                                                        <button
                                                            key={act.code}
                                                            type="button"
                                                            onClick={() => {
                                                                onChangeField('giro', act.label);
                                                                setSearchTerm(act.label);
                                                                setShowDropdown(false);
                                                            }}
                                                            className="w-full min-h-[48px] text-left px-fib-13 py-fib-8 hover:bg-[#F8FAFC] dark:hover:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] last:border-0 transition-colors flex items-start justify-between gap-fib-8 cursor-pointer rounded-none shadow-none"
                                                        >
                                                            <div className="flex flex-col">
                                                                <span className="text-microcopy font-mono tabular-nums text-[#C68346]">
                                                                    {act.code}
                                                                </span>
                                                                <span className="text-data-dense text-[#0F172A] dark:text-[#F3F4F6] mt-fib-8">
                                                                    {act.label}
                                                                </span>
                                                            </div>
                                                        </button>
                                                    ))
                                                ) : (
                                                    <div className="px-fib-13 py-fib-13 text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                                                        {t('core_empresa.sii_no_matches')}
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                ) : (
                                    <input
                                        id="empresa_giro"
                                        type="text"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={form.giro}
                                        onChange={(e) => onChangeField('giro', e.target.value)}
                                        className={INP}
                                    />
                                )}
                            </div>
                        </div>
                    </section>

                    <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] p-fib-21 rounded-none shadow-none space-y-fib-13">
                        <div className="flex items-center justify-between border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-8">
                            <h2 className="text-microcopy font-mono uppercase text-[#C68346]">
                                {t('core_empresa.edit_sec_2')}
                            </h2>
                            <button
                                type="button"
                                onClick={onCaptureCurrentPosition}
                                disabled={capturingGps}
                                title={t('core_empresa.btn_capture_gnss')}
                                aria-label={t('core_empresa.btn_capture_gnss')}
                                className={FLAT_ICON_BTN}
                            >
                                <span
                                    className={`material-symbols-outlined text-[20px] ${
                                        capturingGps ? 'text-[#C68346]' : 'text-[#00AEEF]'
                                    }`}
                                >
                                    my_location
                                </span>
                            </button>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-fib-13">
                            <div className="md:col-span-2" ref={addressDropdownRef}>
                                <label htmlFor="empresa_direccion_comercial" className={LBL}>
                                    {t('core_empresa.field_main_address')}
                                </label>
                                <div className="relative">
                                    <input
                                        id="empresa_direccion_comercial"
                                        type="text"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={
                                            showAddressDropdown
                                                ? addressSearchTerm
                                                : form.direccionComercial
                                        }
                                        onFocus={() => {
                                            setAddressSearchTerm(form.direccionComercial);
                                            setShowAddressDropdown(true);
                                        }}
                                        onChange={(e) => {
                                            setAddressSearchTerm(e.target.value);
                                            onChangeField('direccionComercial', e.target.value);
                                            setShowAddressDropdown(true);
                                        }}
                                        className={INP}
                                    />
                                    {showAddressDropdown &&
                                        addressSearchTerm.trim().length >= 2 &&
                                        (addressLoading || addressPredictions.length > 0) && (
                                            <div className="absolute z-[100] w-full mt-fib-8 bg-[#FFFFFF] dark:bg-[#07090D] border border-[#E2E8F0] dark:border-[#12151C] shadow-none max-h-60 overflow-y-auto rounded-none">
                                                {addressLoading ? (
                                                    <div className="px-fib-13 py-fib-13 text-microcopy font-mono text-[#475569] dark:text-[#8A93A6]">
                                                        {t('core_empresa.resolving_address')}
                                                    </div>
                                                ) : (
                                                    addressPredictions.map((cand) => (
                                                        <button
                                                            key={cand.placeId}
                                                            type="button"
                                                            onClick={() => onSelectAddressCandidate(cand)}
                                                            className="w-full min-h-[48px] text-left px-fib-13 py-fib-8 hover:bg-[#F8FAFC] dark:hover:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] last:border-0 transition-colors cursor-pointer rounded-none shadow-none"
                                                        >
                                                            <span className="block text-data-dense font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                                                                {cand.formattedAddress}
                                                            </span>
                                                            <span className="block text-microcopy font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] truncate">
                                                                {cand.utm.formatted}
                                                            </span>
                                                        </button>
                                                    ))
                                                )}
                                            </div>
                                        )}
                                </div>
                                {geoNotice && (
                                    <span className="block text-microcopy font-mono text-[#475569] dark:text-[#8A93A6] mt-fib-8">
                                        {geoNotice}
                                    </span>
                                )}
                            </div>
                            <div>
                                <label htmlFor="empresa_postal_code" className={LBL}>
                                    {t('core_empresa.field_postal_code')}
                                </label>
                                <div className="flex items-center gap-fib-8">
                                    <input
                                        id="empresa_postal_code"
                                        type="text"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={form.postalCode}
                                        onChange={(e) => onChangeField('postalCode', e.target.value)}
                                        className={`${INP} font-mono tabular-nums`}
                                    />
                                    {form.postalCode.trim() && (
                                        <CopyButton
                                            value={form.postalCode}
                                            title={t('core_empresa.copy_field', {
                                                field: t('core_empresa.field_postal_code'),
                                            })}
                                        />
                                    )}
                                </div>
                            </div>
                            <div>
                                <label htmlFor="empresa_comuna" className={LBL}>
                                    {t('core_empresa.field_commune')}
                                </label>
                                <input
                                    id="empresa_comuna"
                                    type="text"
                                    autoComplete="off"
                                    spellCheck={false}
                                    value={form.comunaComercial}
                                    onChange={(e) => onChangeField('comunaComercial', e.target.value)}
                                    className={INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="empresa_ciudad" className={LBL}>
                                    {t('core_empresa.field_city')}
                                </label>
                                <input
                                    id="empresa_ciudad"
                                    type="text"
                                    autoComplete="off"
                                    spellCheck={false}
                                    value={form.ciudadComercial}
                                    onChange={(e) => onChangeField('ciudadComercial', e.target.value)}
                                    className={INP}
                                />
                            </div>
                            <div>
                                <label htmlFor="empresa_region" className={LBL}>
                                    {t('core_empresa.field_region')}
                                </label>
                                <input
                                    id="empresa_region"
                                    type="text"
                                    autoComplete="off"
                                    spellCheck={false}
                                    value={form.regionComercial}
                                    onChange={(e) => onChangeField('regionComercial', e.target.value)}
                                    className={INP}
                                />
                            </div>
                            <div className="md:col-span-3">
                                <label htmlFor="empresa_direccion_sucursal" className={LBL}>
                                    {t('core_empresa.field_branch_address')}
                                </label>
                                <input
                                    id="empresa_direccion_sucursal"
                                    type="text"
                                    autoComplete="off"
                                    spellCheck={false}
                                    value={form.direccionSucursal}
                                    onChange={(e) => onChangeField('direccionSucursal', e.target.value)}
                                    className={INP}
                                />
                            </div>
                        </div>

                        <div className="pt-fib-13 border-t border-[#E2E8F0] dark:border-[#12151C] space-y-fib-13">
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-fib-13">
                                <div className="p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] rounded-none shadow-none flex items-center justify-between gap-fib-8">
                                    <span className="text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                                        {t('core_empresa.field_wgs84')}
                                    </span>
                                    {wgsFormatted ? (
                                        <div className="inline-flex items-center gap-fib-8">
                                            <span className="text-data-dense font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                                {wgsFormatted}
                                            </span>
                                            <CopyButton
                                                value={wgsFormatted}
                                                title={t('core_empresa.copy_wgs84')}
                                            />
                                        </div>
                                    ) : (
                                        <span className="text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                                            {undeclaredLabel}
                                        </span>
                                    )}
                                </div>
                                <div className="p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] rounded-none shadow-none flex items-center justify-between gap-fib-8">
                                    <span className="text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                                        {t('core_empresa.field_utm')}
                                    </span>
                                    {utmFormatted ? (
                                        <div className="inline-flex items-center gap-fib-8">
                                            <span className="text-data-dense font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] select-text">
                                                {utmFormatted}
                                            </span>
                                            <CopyButton
                                                value={utmFormatted}
                                                title={t('core_empresa.copy_utm')}
                                            />
                                        </div>
                                    ) : (
                                        <span className="text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                                            {undeclaredLabel}
                                        </span>
                                    )}
                                </div>
                            </div>

                            <SovereignGeoMapLazy
                                fix={geoFix}
                                interactive={true}
                                label={form.razonSocial}
                                onSelectCoordinates={(coords) => {
                                    setGeoFix(coords.fix);
                                    setGeoNotice(null);
                                }}
                                onCaptureCurrent={onCaptureCurrentPosition}
                            />
                        </div>
                    </section>
                </div>

                {/* ÁREA MENOR (38.2%): Contacto Oficial, Co-Branding CAS y Autorización Step-Up */}
                <div className="space-y-fib-21">
                    <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] p-fib-21 rounded-none shadow-none space-y-fib-13">
                        <h2 className="text-microcopy font-mono uppercase text-[#C68346] border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-8">
                            {t('core_empresa.edit_sec_3')}
                        </h2>
                        <div className="space-y-fib-13">
                            <div>
                                <label htmlFor="empresa_email_comercial" className={LBL}>
                                    {t('core_empresa.field_email_commercial')}
                                </label>
                                <div className="flex items-center gap-fib-8">
                                    <input
                                        id="empresa_email_comercial"
                                        type="email"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={form.emailComercial}
                                        onChange={(e) => onChangeField('emailComercial', e.target.value)}
                                        className={`${INP} font-mono`}
                                    />
                                    {form.emailComercial.trim() && (
                                        <CopyButton
                                            value={form.emailComercial}
                                            title={t('core_empresa.copy_field', {
                                                field: t('core_empresa.field_email_commercial'),
                                            })}
                                        />
                                    )}
                                </div>
                            </div>
                            <div>
                                <label htmlFor="empresa_email_tributario" className={LBL}>
                                    {isChilean
                                        ? t('core_empresa.field_email_dte_sii')
                                        : t('core_empresa.field_email_tax')}
                                </label>
                                <div className="flex items-center gap-fib-8">
                                    <input
                                        id="empresa_email_tributario"
                                        type="email"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={form.emailTributario}
                                        onChange={(e) => onChangeField('emailTributario', e.target.value)}
                                        className={`${INP} font-mono`}
                                    />
                                    {form.emailTributario.trim() && (
                                        <CopyButton
                                            value={form.emailTributario}
                                            title={t('core_empresa.copy_field', {
                                                field: isChilean
                                                    ? t('core_empresa.field_email_dte_sii')
                                                    : t('core_empresa.field_email_tax'),
                                            })}
                                        />
                                    )}
                                </div>
                            </div>
                            <div>
                                <label htmlFor="empresa_email_domain" className={LBL}>
                                    {t('core_empresa.field_email_domain')}
                                </label>
                                <div className="flex items-center gap-fib-8">
                                    <input
                                        id="empresa_email_domain"
                                        type="text"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={form.emailDomain}
                                        onChange={(e) => onChangeField('emailDomain', e.target.value)}
                                        className={`${INP} font-mono`}
                                    />
                                    {form.emailDomain.trim() && (
                                        <CopyButton
                                            value={form.emailDomain}
                                            title={t('core_empresa.copy_field', {
                                                field: t('core_empresa.field_email_domain'),
                                            })}
                                        />
                                    )}
                                </div>
                            </div>
                            <div>
                                <label htmlFor="empresa_telefono_principal" className={LBL}>
                                    {t('core_empresa.field_phone_primary')}
                                </label>
                                <div className="flex items-center gap-fib-8">
                                    <input
                                        id="empresa_telefono_principal"
                                        type="tel"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={form.telefonoPrincipal}
                                        onChange={(e) => onChangeField('telefonoPrincipal', e.target.value)}
                                        className={`${INP} font-mono tabular-nums`}
                                    />
                                    {form.telefonoPrincipal.trim() && (
                                        <CopyButton
                                            value={form.telefonoPrincipal}
                                            title={t('core_empresa.copy_field', {
                                                field: t('core_empresa.field_phone_primary'),
                                            })}
                                        />
                                    )}
                                </div>
                            </div>
                            <div>
                                <label htmlFor="empresa_telefono_secundario" className={LBL}>
                                    {t('core_empresa.field_phone_secondary')}
                                </label>
                                <div className="flex items-center gap-fib-8">
                                    <input
                                        id="empresa_telefono_secundario"
                                        type="tel"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={form.telefonoSecundario}
                                        onChange={(e) => onChangeField('telefonoSecundario', e.target.value)}
                                        className={`${INP} font-mono tabular-nums`}
                                    />
                                    {form.telefonoSecundario.trim() && (
                                        <CopyButton
                                            value={form.telefonoSecundario}
                                            title={t('core_empresa.copy_field', {
                                                field: t('core_empresa.field_phone_secondary'),
                                            })}
                                        />
                                    )}
                                </div>
                            </div>
                        </div>
                    </section>

                    {!isEduSandbox ? (
                        <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#07090D] p-fib-21 rounded-none shadow-none space-y-fib-13">
                            <h2 className="text-microcopy font-mono uppercase text-[#C68346] border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-8">
                                {t('core_empresa.edit_sec_4')}
                            </h2>

                            {logoUploading && (
                                <div className="space-y-fib-8">
                                    <M3LinearProgress indeterminate ariaLabel={t('core_empresa.logo_digest_aria')} />
                                    <span className="block font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                        {t('core_empresa.logo_digesting_msg')}
                                    </span>
                                </div>
                            )}

                            {logoUploadError && (
                                <div className="p-fib-8 border border-[#C68346] bg-[#C68346]/10 font-mono text-microcopy text-[#C68346] rounded-none">
                                    {logoUploadError}
                                </div>
                            )}

                            {resolvedReadLogoSrc ? (
                                <div className="p-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] flex items-center justify-between gap-fib-13 rounded-none">
                                    <SecureImage
                                        src={resolvedReadLogoSrc}
                                        alt={form.razonSocial || t('core_empresa.logo_alt_cas')}
                                        className="h-10 max-w-[140px] object-contain"
                                    />
                                    {effectiveLogoDescriptor && (
                                        <span className="font-mono text-microcopy tabular-nums text-[#0F172A] dark:text-[#F3F4F6]">
                                            {t('b2b_kyc.cas_trace_line', {
                                                orig: formatKbCas(effectiveLogoDescriptor.originalBytes),
                                                opt: formatKbCas(effectiveLogoDescriptor.optimizedBytes),
                                                pct: effectiveLogoDescriptor.savingsPct.toFixed(1),
                                            })}
                                        </span>
                                    )}
                                </div>
                            ) : (
                                <span className="block font-mono text-data-dense text-[#475569] dark:text-[#8A93A6]">
                                    {undeclaredLabel}
                                </span>
                            )}

                            <div className="flex flex-wrap items-center gap-fib-8">
                                <label htmlFor="empresa_logo_file_input" className="relative cursor-pointer">
                                    <input
                                        id="empresa_logo_file_input"
                                        type="file"
                                        accept=".svg,.png,.webp"
                                        aria-label={t('core_empresa.logo_file_input_aria')}
                                        autoComplete="off"
                                        spellCheck={false}
                                        disabled={logoUploading || saving}
                                        onChange={onLogoUpload}
                                        className="sr-only"
                                    />
                                    <span className="min-h-[48px] inline-flex items-center px-fib-13 py-fib-8 border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#000000] hover:border-[#C68346] font-mono text-microcopy uppercase text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none">
                                        {resolvedReadLogoSrc
                                            ? t('core_empresa.btn_replace_logo')
                                            : t('core_empresa.btn_upload_logo')}
                                    </span>
                                </label>

                                {resolvedReadLogoSrc && (
                                    <button
                                        type="button"
                                        disabled={logoUploading || saving}
                                        onClick={onResetLogo}
                                        className="min-h-[48px] px-fib-13 py-fib-8 border border-[#E2E8F0] dark:border-[#12151C] bg-transparent hover:border-[#C68346] hover:text-[#C68346] font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6] rounded-none shadow-none cursor-pointer disabled:opacity-40"
                                    >
                                        {t('core_empresa.btn_reset_logo')}
                                    </button>
                                )}
                            </div>
                        </section>
                    ) : (
                        <section className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 rounded-none shadow-none">
                            <span className="block font-mono text-microcopy uppercase text-[#00AEEF]">
                                {t('core_empresa.edu_logo_locked')}
                            </span>
                        </section>
                    )}

                    <section className="border border-[#C68346]/40 bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 rounded-none shadow-none space-y-fib-13">
                        <span className="block text-microcopy font-mono uppercase text-[#C68346]">
                            {t('b2b_equipo_ext.err_stepup_required')}
                        </span>
                        {saving && (
                            <M3LinearProgress indeterminate ariaLabel={t('core_empresa.btn_saving')} />
                        )}
                        <div className="flex items-center gap-fib-8">
                            <button
                                type="button"
                                onClick={onCancel}
                                disabled={saving}
                                className="flex-1 min-h-[48px] py-fib-8 px-fib-13 border border-[#E2E8F0] dark:border-[#12151C] bg-transparent text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] rounded-none shadow-none cursor-pointer disabled:opacity-40"
                            >
                                {t('core_empresa.btn_cancel')}
                            </button>
                            <button
                                type="submit"
                                disabled={saving}
                                className="flex-1 min-h-[48px] py-fib-8 px-fib-13 bg-[#C68346] hover:opacity-90 disabled:opacity-30 disabled:cursor-not-allowed text-[#000000] text-microcopy font-mono font-bold uppercase rounded-none shadow-none cursor-pointer transition-opacity"
                            >
                                {saving ? t('core_empresa.btn_saving') : t('core_empresa.btn_consolidate')}
                            </button>
                        </div>
                    </section>
                </div>
            </div>
        </form>
    );
};

export default EmpresaEditForm;
