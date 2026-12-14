import React from 'react';
import { useTranslation } from 'react-i18next';
import { SovereignGeoMapLazy } from '../../geo/SovereignGeoMapLazy';
import type { RegulatoryStage } from '../../../contracts/mining-projects.contracts';
import {
    FAENAS_FLAT_ICON_BTN,
    FAENAS_INP,
    FAENAS_LBL,
    FAENAS_PRIMARY_BTN,
    REGIONS_CL,
    type NewSiteFormState,
} from './faenasFormTypes';

export interface CreateSiteDrawerProps {
    form: NewSiteFormState;
    setForm: React.Dispatch<React.SetStateAction<NewSiteFormState>>;
    onSubmit: (e: React.FormEvent) => void;
    onClose: () => void;
}

export const CreateSiteDrawer: React.FC<CreateSiteDrawerProps> = ({
    form,
    setForm,
    onSubmit,
    onClose,
}) => {
    const { t } = useTranslation();

    return (
        <form
            onSubmit={onSubmit}
            autoComplete="off"
            spellCheck={false}
            className="border border-[#C68346] bg-[#F8FAFC] dark:bg-[#07090D] p-fib-21 space-y-fib-13 rounded-none shadow-none"
        >
            <div className="flex items-center justify-between border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-8">
                <span className="font-mono text-microcopy uppercase font-bold text-[#C68346]">
                    {t('b2b_faenas.btn_new_site')} · CL
                </span>
                <button
                    type="button"
                    onClick={onClose}
                    title={t('core_common.close')}
                    aria-label={t('core_common.close')}
                    className={FAENAS_FLAT_ICON_BTN}
                >
                    <span className="material-symbols-outlined text-[18px]">close</span>
                </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-fib-13">
                <div>
                    <label htmlFor="new_site_name" className={FAENAS_LBL}>
                        {t('b2b_faenas.field_name')} *
                    </label>
                    <input
                        id="new_site_name"
                        type="text"
                        required
                        value={form.projectName}
                        onChange={(e) =>
                            setForm((p) => ({ ...p, projectName: e.target.value }))
                        }
                        autoComplete="off"
                        spellCheck={false}
                        className={FAENAS_INP}
                    />
                </div>
                <div>
                    <label htmlFor="new_site_code" className={FAENAS_LBL}>
                        {t('b2b_faenas.field_code')}
                    </label>
                    <input
                        id="new_site_code"
                        type="text"
                        value={form.projectCode}
                        onChange={(e) =>
                            setForm((p) => ({ ...p, projectCode: e.target.value }))
                        }
                        placeholder={t('b2b_faenas.ph_site_code')}
                        autoComplete="off"
                        spellCheck={false}
                        className={FAENAS_INP}
                    />
                </div>
                <div>
                    <label htmlFor="new_site_stage" className={FAENAS_LBL}>
                        {t('b2b_faenas.field_stage')}
                    </label>
                    <select
                        id="new_site_stage"
                        value={form.regulatoryStage}
                        onChange={(e) =>
                            setForm((p) => ({
                                ...p,
                                regulatoryStage: e.target.value as RegulatoryStage,
                            }))
                        }
                        className={FAENAS_INP}
                    >
                        <option value="DESIGN_NO_EXPLOITATION">
                            {t('b2b_faenas.stage_DESIGN_NO_EXPLOITATION')}
                        </option>
                        <option value="DECLARACION_MINERA">
                            {t('b2b_faenas.stage_DECLARACION_MINERA')}
                        </option>
                        <option value="PROYECTO_MINERO_PEQUENA">
                            {t('b2b_faenas.stage_PROYECTO_MINERO_PEQUENA')}
                        </option>
                        <option value="REGIMEN_GENERAL_MEDIANA">
                            {t('b2b_faenas.stage_REGIMEN_GENERAL_MEDIANA')}
                        </option>
                    </select>
                </div>
                <div>
                    <label htmlFor="new_site_region" className={FAENAS_LBL}>
                        {t('b2b_faenas.field_region')} *
                    </label>
                    <select
                        id="new_site_region"
                        value={form.region}
                        onChange={(e) =>
                            setForm((p) => ({ ...p, region: e.target.value }))
                        }
                        className={FAENAS_INP}
                    >
                        {REGIONS_CL.map((r) => (
                            <option key={r} value={r}>
                                {r}
                            </option>
                        ))}
                    </select>
                </div>
                <div>
                    <label htmlFor="new_site_commune" className={FAENAS_LBL}>
                        {t('b2b_faenas.field_commune')} *
                    </label>
                    <input
                        id="new_site_commune"
                        type="text"
                        required
                        value={form.commune}
                        onChange={(e) =>
                            setForm((p) => ({ ...p, commune: e.target.value }))
                        }
                        autoComplete="off"
                        spellCheck={false}
                        className={FAENAS_INP}
                    />
                </div>
                <div>
                    <label htmlFor="new_site_mineral" className={FAENAS_LBL}>
                        {t('b2b_faenas.field_mineral')}
                    </label>
                    <input
                        id="new_site_mineral"
                        type="text"
                        value={form.mineralTargets}
                        onChange={(e) =>
                            setForm((p) => ({ ...p, mineralTargets: e.target.value }))
                        }
                        placeholder={t('b2b_faenas.ph_mineral')}
                        autoComplete="off"
                        spellCheck={false}
                        className={FAENAS_INP}
                    />
                </div>
            </div>

            <SovereignGeoMapLazy
                fix={form.geoFix}
                interactive={true}
                heightPx={220}
                label={form.projectName || 'CL'}
                onSelectCoordinates={({ fix }) =>
                    setForm((p) => ({ ...p, geoFix: fix }))
                }
            />

            <div className="flex justify-end">
                <button type="submit" className={FAENAS_PRIMARY_BTN}>
                    {t('b2b_faenas.btn_create_site')}
                </button>
            </div>
        </form>
    );
};

export default CreateSiteDrawer;
