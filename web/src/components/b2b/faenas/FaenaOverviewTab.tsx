import React from 'react';
import { useTranslation } from 'react-i18next';
import ReportBlockEditable, { ReportFieldRow } from '../../common/ReportBlockEditable';
import { SovereignGeoMapLazy } from '../../geo/SovereignGeoMapLazy';
import type {
    MiningProjectProfile,
    ProjectOperationalStatus,
} from '../../../contracts/mining-projects.contracts';
import {
    FAENAS_INP,
    FAENAS_LBL,
    FAENAS_PRIMARY_BTN,
    REGIONS_CL,
    type GeneralFormState,
} from './faenasFormTypes';

export interface FaenaOverviewTabProps {
    project: MiningProjectProfile;
    isEditing: boolean;
    onToggleEdit: () => void;
    form: GeneralFormState;
    setForm: React.Dispatch<React.SetStateAction<GeneralFormState>>;
    onSubmit: (e: React.FormEvent) => void;
}

export const FaenaOverviewTab: React.FC<FaenaOverviewTabProps> = ({
    project,
    isEditing,
    onToggleEdit,
    form,
    setForm,
    onSubmit,
}) => {
    const { t } = useTranslation();

    return (
        <ReportBlockEditable
            title={t('b2b_faenas.sec_general')}
            code={project.projectCode || 'CL-SITE'}
            isEditing={isEditing}
            onToggleEdit={onToggleEdit}
        >
            {!isEditing ? (
                <div className="space-y-fib-21">
                    <div>
                        <ReportFieldRow
                            label={t('b2b_faenas.field_name')}
                            value={project.projectName}
                            mono={false}
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.field_code')}
                            value={project.projectCode}
                            copyable
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.field_region')}
                            value={project.region}
                            mono={false}
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.field_commune')}
                            value={project.commune}
                            mono={false}
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.field_mineral')}
                            value={(project.mineralTargets || []).join(', ')}
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.field_status')}
                            value={t(`b2b_faenas.status_${project.operationalStatus}`)}
                        />
                        <ReportFieldRow
                            label={t('b2b_faenas.field_effective_expiry')}
                            value={project.effectiveLegalExpiryDate}
                        />
                    </div>
                    <SovereignGeoMapLazy
                        fix={project.geoFix || null}
                        interactive={false}
                        heightPx={240}
                        label={project.projectName}
                    />
                </div>
            ) : (
                <form
                    onSubmit={onSubmit}
                    autoComplete="off"
                    spellCheck={false}
                    className="space-y-fib-13"
                >
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-fib-13">
                        <div>
                            <label htmlFor="edit_site_name" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_name')}
                            </label>
                            <input
                                id="edit_site_name"
                                type="text"
                                required
                                value={form.projectName}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        projectName: e.target.value,
                                    }))
                                }
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                        <div>
                            <label htmlFor="edit_site_code" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_code')}
                            </label>
                            <input
                                id="edit_site_code"
                                type="text"
                                value={form.projectCode}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        projectCode: e.target.value,
                                    }))
                                }
                                placeholder={t('b2b_faenas.ph_site_code')}
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                        <div>
                            <label htmlFor="edit_site_region" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_region')}
                            </label>
                            <select
                                id="edit_site_region"
                                value={form.region}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        region: e.target.value,
                                    }))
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
                            <label htmlFor="edit_site_commune" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_commune')}
                            </label>
                            <input
                                id="edit_site_commune"
                                type="text"
                                value={form.commune}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        commune: e.target.value,
                                    }))
                                }
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                        <div>
                            <label htmlFor="edit_site_mineral" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_mineral')}
                            </label>
                            <input
                                id="edit_site_mineral"
                                type="text"
                                value={form.mineralTargets}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        mineralTargets: e.target.value,
                                    }))
                                }
                                placeholder={t('b2b_faenas.ph_mineral')}
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                        <div>
                            <label htmlFor="edit_site_status" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_status')}
                            </label>
                            <select
                                id="edit_site_status"
                                value={form.operationalStatus}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        operationalStatus: e.target
                                            .value as ProjectOperationalStatus,
                                    }))
                                }
                                className={FAENAS_INP}
                            >
                                <option value="ACTIVE">
                                    {t('b2b_faenas.status_ACTIVE')}
                                </option>
                                <option value="TEMP_SUSPENDED">
                                    {t('b2b_faenas.status_TEMP_SUSPENDED')}
                                </option>
                                <option value="TITLE_EXPIRED">
                                    {t('b2b_faenas.status_TITLE_EXPIRED')}
                                </option>
                                <option value="CLOSED">
                                    {t('b2b_faenas.status_CLOSED')}
                                </option>
                            </select>
                        </div>
                    </div>

                    <SovereignGeoMapLazy
                        fix={form.geoFix}
                        interactive={true}
                        heightPx={220}
                        label={form.projectName}
                        onSelectCoordinates={({ fix }) =>
                            setForm((p) => ({ ...p, geoFix: fix }))
                        }
                    />

                    <div className="flex justify-end">
                        <button type="submit" className={FAENAS_PRIMARY_BTN}>
                            {t('b2b_faenas.btn_save_site')}
                        </button>
                    </div>
                </form>
            )}
        </ReportBlockEditable>
    );
};

export default FaenaOverviewTab;
