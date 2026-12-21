import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ChileanGeodeticDatum } from '../../../../core/geo/wgs84UtmProjection';
import { FLAT_ICON_BTN_CLASS, type LocationEditMode } from './locationHelpers';

export interface LocationCoordModalProps {
    open: boolean;
    savingLocation: boolean;
    coordMode: LocationEditMode;
    setCoordMode: (mode: LocationEditMode) => void;
    utmPasteText: string;
    onUtmPasteChange: (val: string) => void;
    eastingInput: string;
    setEastingInput: (val: string) => void;
    northingInput: string;
    setNorthingInput: (val: string) => void;
    zoneInput: number;
    setZoneInput: (val: number) => void;
    hemisphereInput: 'S' | 'N';
    setHemisphereInput: (val: 'S' | 'N') => void;
    datumInput: ChileanGeodeticDatum;
    setDatumInput: (val: ChileanGeodeticDatum) => void;
    latInput: string;
    setLatInput: (val: string) => void;
    lngInput: string;
    setLngInput: (val: string) => void;
    liveCoordPreview: { utmText: string; wgsText: string } | null;
    coordFormError: string | null;
    onClearError: () => void;
    onClose: () => void;
    onSubmit: (e: React.FormEvent) => void;
}

export const LocationCoordModal: React.FC<LocationCoordModalProps> = ({
    open,
    savingLocation,
    coordMode,
    setCoordMode,
    utmPasteText,
    onUtmPasteChange,
    eastingInput,
    setEastingInput,
    northingInput,
    setNorthingInput,
    zoneInput,
    setZoneInput,
    hemisphereInput,
    setHemisphereInput,
    datumInput,
    setDatumInput,
    latInput,
    setLatInput,
    lngInput,
    setLngInput,
    liveCoordPreview,
    coordFormError,
    onClearError,
    onClose,
    onSubmit,
}) => {
    const { t } = useTranslation();
    if (!open) return null;

    return (
        <div
            role="dialog"
            aria-modal="true"
            aria-label={t('b2b_location.coord_modal_title', 'INGRESAR COORDENADAS DE LA FAENA')}
            className="fixed inset-0 z-[150] flex items-center justify-center p-fib-21 bg-black/75 overflow-y-auto"
        >
            <div className="w-full max-w-lg bg-[#FFFFFF] dark:bg-[#07090D] border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none my-auto">
                <header className="flex items-center justify-between px-fib-21 min-h-[55px] bg-[#FFFFFF] dark:bg-[#000000] border-b border-[#E2E8F0] dark:border-[#12151C] gap-fib-8">
                    <h3 className="font-mono text-body-main font-bold uppercase tracking-wider text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_location.coord_modal_title', 'COORDENADAS EXACTAS DE FAENA')}
                    </h3>
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={savingLocation}
                        aria-label={t('b2b_location.close_modal_aria', 'Cerrar ventana')}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">close</span>
                    </button>
                </header>

                <form
                    onSubmit={onSubmit}
                    autoComplete="off"
                    spellCheck={false}
                    className="p-fib-21 space-y-fib-13"
                >
                    <div className="grid grid-cols-2 border-b border-[#E2E8F0] dark:border-[#12151C]">
                        <button
                            type="button"
                            onClick={() => {
                                setCoordMode('UTM');
                                onClearError();
                            }}
                            className={`min-h-[48px] bg-transparent border-0 border-b-2 font-mono text-body-main font-bold uppercase cursor-pointer rounded-none shadow-none ${
                                coordMode === 'UTM'
                                    ? 'border-[#0F172A] dark:border-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                    : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                            }`}
                        >
                            {t('b2b_location.coord_mode_utm', 'COORDENADAS UTM')}
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setCoordMode('WGS84');
                                onClearError();
                            }}
                            className={`min-h-[48px] bg-transparent border-0 border-b-2 font-mono text-body-main font-bold uppercase cursor-pointer rounded-none shadow-none ${
                                coordMode === 'WGS84'
                                    ? 'border-[#0F172A] dark:border-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                                    : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                            }`}
                        >
                            {t('b2b_location.coord_mode_wgs84', 'LATITUD / LONGITUD')}
                        </button>
                    </div>

                    {coordMode === 'UTM' ? (
                        <>
                            <div>
                                <label
                                    htmlFor="faena-utm-paste"
                                    className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                >
                                    {t(
                                        'b2b_location.utm_paste_label',
                                        'PEGAR TEXTO UTM COMPLETO (OPCIONAL)'
                                    )}
                                </label>
                                <input
                                    id="faena-utm-paste"
                                    type="text"
                                    value={utmPasteText}
                                    onChange={(e) => onUtmPasteChange(e.target.value)}
                                    placeholder="7.416.719 N - 375.931 E PSAD56"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-body-main font-mono text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                />
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                                <div>
                                    <label
                                        htmlFor="faena-utm-easting"
                                        className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                    >
                                        {t('b2b_location.utm_easting_label', 'ESTE (mE)')}
                                    </label>
                                    <input
                                        id="faena-utm-easting"
                                        type="text"
                                        inputMode="decimal"
                                        value={eastingInput}
                                        onChange={(e) => setEastingInput(e.target.value)}
                                        placeholder="375931"
                                        autoComplete="off"
                                        spellCheck={false}
                                        className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-h2-section font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                    />
                                </div>

                                <div>
                                    <label
                                        htmlFor="faena-utm-northing"
                                        className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                    >
                                        {t('b2b_location.utm_northing_label', 'NORTE (mN)')}
                                    </label>
                                    <input
                                        id="faena-utm-northing"
                                        type="text"
                                        inputMode="decimal"
                                        value={northingInput}
                                        onChange={(e) => setNorthingInput(e.target.value)}
                                        placeholder="7416719"
                                        autoComplete="off"
                                        spellCheck={false}
                                        className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-h2-section font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                    />
                                </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                                <div>
                                    <span className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1">
                                        {t('b2b_location.utm_zone_label', 'HUSO UTM')}
                                    </span>
                                    <div className="grid grid-cols-2 border border-[#E2E8F0] dark:border-[#12151C] divide-x divide-[#E2E8F0] dark:divide-[#12151C]">
                                        {[18, 19].map((z) => {
                                            const active =
                                                zoneInput === z && hemisphereInput === 'S';
                                            return (
                                                <button
                                                    key={z}
                                                    type="button"
                                                    onClick={() => {
                                                        setZoneInput(z);
                                                        setHemisphereInput('S');
                                                    }}
                                                    className={`min-w-[48px] min-h-[48px] font-mono text-body-main font-bold border-0 border-b-2 cursor-pointer rounded-none shadow-none ${
                                                        active
                                                            ? 'border-b-[#0F172A] dark:border-b-[#F3F4F6] bg-[#F8FAFC] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6]'
                                                            : 'border-b-transparent bg-[#FFFFFF] dark:bg-[#07090D] text-[#475569] dark:text-[#8A93A6]'
                                                    }`}
                                                >
                                                    {z}S
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>

                                <div>
                                    <label
                                        htmlFor="faena-utm-datum"
                                        className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                    >
                                        {t('b2b_location.utm_datum_label', 'DATUM GEODÉSICO')}
                                    </label>
                                    <select
                                        id="faena-utm-datum"
                                        value={datumInput}
                                        autoComplete="off"
                                        onChange={(e) =>
                                            setDatumInput(e.target.value as ChileanGeodeticDatum)
                                        }
                                        className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF]"
                                    >
                                        <option value="SIRGAS_CHILE">SIRGAS-CHILE</option>
                                        <option value="WGS84">WGS84</option>
                                        <option value="PSAD56">PSAD56 (LA CANOA)</option>
                                        <option value="SAD69">SAD69</option>
                                    </select>
                                </div>
                            </div>
                        </>
                    ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-fib-13">
                            <div>
                                <label
                                    htmlFor="faena-wgs-lat"
                                    className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                >
                                    {t('b2b_location.wgs_lat_label', 'LATITUD')}
                                </label>
                                <input
                                    id="faena-wgs-lat"
                                    type="text"
                                    inputMode="decimal"
                                    value={latInput}
                                    onChange={(e) => setLatInput(e.target.value)}
                                    placeholder="-23.356000"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-h2-section font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                />
                            </div>
                            <div>
                                <label
                                    htmlFor="faena-wgs-lng"
                                    className="block text-data-dense font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] mb-1"
                                >
                                    {t('b2b_location.wgs_lng_label', 'LONGITUD')}
                                </label>
                                <input
                                    id="faena-wgs-lng"
                                    type="text"
                                    inputMode="decimal"
                                    value={lngInput}
                                    onChange={(e) => setLngInput(e.target.value)}
                                    placeholder="-70.214000"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="w-full min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] text-h2-section font-mono tabular-nums text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                                />
                            </div>
                        </div>
                    )}

                    {liveCoordPreview && (
                        <div className="px-fib-13 py-fib-13 border-l-[3px] border-l-[#00AEEF] bg-[#F8FAFC] dark:bg-[#000000] text-body-main font-mono tabular-nums space-y-1">
                            <div className="text-[#0F172A] dark:text-[#F3F4F6] font-bold">
                                {liveCoordPreview.utmText}
                            </div>
                            <div className="text-[#475569] dark:text-[#8A93A6]">
                                {liveCoordPreview.wgsText}
                            </div>
                        </div>
                    )}

                    {coordFormError && (
                        <div
                            role="alert"
                            className="px-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] text-body-main font-mono font-semibold text-[#0F172A] dark:text-[#F3F4F6]"
                        >
                            {coordFormError}
                        </div>
                    )}

                    <div className="flex items-center justify-end gap-fib-8 pt-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C]">
                        <button
                            type="button"
                            onClick={onClose}
                            disabled={savingLocation}
                            className="min-h-[48px] px-fib-13 bg-transparent border-0 text-body-main font-mono font-bold uppercase text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] cursor-pointer rounded-none shadow-none disabled:opacity-40"
                        >
                            {t('b2b_location.btn_cancel', 'CANCELAR')}
                        </button>
                        <button
                            type="submit"
                            disabled={savingLocation}
                            className="min-h-[48px] px-fib-21 bg-[#0F172A] dark:bg-[#F3F4F6] border-0 text-[#FFFFFF] dark:text-[#000000] font-mono text-body-main font-bold uppercase cursor-pointer rounded-none shadow-none hover:opacity-90 disabled:opacity-40"
                        >
                            {t('b2b_location.btn_confirm_coords', 'AUTORIZAR Y GUARDAR')}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};
