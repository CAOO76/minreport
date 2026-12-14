import React from 'react';
import { useTranslation } from 'react-i18next';
import ReportBlockEditable, { ReportFieldRow } from '../../common/ReportBlockEditable';
import type {
    MiningProjectProfile,
    RegulatoryStage,
} from '../../../contracts/mining-projects.contracts';
import {
    FAENAS_INP,
    FAENAS_LBL,
    FAENAS_PRIMARY_BTN,
    type ClosurePlanType,
    type SernageominFormState,
} from './faenasFormTypes';

export interface FaenaSernageominTabProps {
    project: MiningProjectProfile;
    isEditing: boolean;
    onToggleEdit: () => void;
    form: SernageominFormState;
    setForm: React.Dispatch<React.SetStateAction<SernageominFormState>>;
    onSubmit: (e: React.FormEvent) => void;
}

export const FaenaSernageominTab: React.FC<FaenaSernageominTabProps> = ({
    project,
    isEditing,
    onToggleEdit,
    form,
    setForm,
    onSubmit,
}) => {
    const { t } = useTranslation();
    const closureType = project.sernageomin?.closurePlanType;

    return (
        <ReportBlockEditable
            title={t('b2b_faenas.sec_sernageomin')}
            code="DS-132"
            isEditing={isEditing}
            onToggleEdit={onToggleEdit}
        >
            {!isEditing ? (
                <div>
                    <ReportFieldRow
                        label={t('b2b_faenas.field_stage')}
                        value={t(`b2b_faenas.stage_${project.regulatoryStage}`)}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_res_number')}
                        value={project.sernageomin?.resolutionNumber}
                        copyable
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_res_date')}
                        value={project.sernageomin?.resolutionDate}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_permit_expiry')}
                        value={project.sernageomin?.expiryDate}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_tpm')}
                        value={project.sernageomin?.authorizedMonthlyTpm ?? null}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_art21')}
                        value={project.sernageomin?.art21NoticeDate}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_closure_plan_law')}
                        value={
                            closureType
                                ? `${t(`b2b_faenas.closure_${closureType}`)} ${project.sernageomin?.closurePlanResolution || ''}`.trim()
                                : null
                        }
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_rca_sea')}
                        value={project.sernageomin?.rcaNumber}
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
                            <label htmlFor="sern_stage" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_stage')}
                            </label>
                            <select
                                id="sern_stage"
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
                            <label htmlFor="sern_res" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_res_number')}
                            </label>
                            <input
                                id="sern_res"
                                type="text"
                                value={form.resolutionNumber}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        resolutionNumber: e.target.value,
                                    }))
                                }
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                        <div>
                            <label htmlFor="sern_res_date" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_res_date')}
                            </label>
                            <input
                                id="sern_res_date"
                                type="date"
                                value={form.resolutionDate}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        resolutionDate: e.target.value,
                                    }))
                                }
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                        <div>
                            <label htmlFor="sern_exp" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_permit_expiry')}
                            </label>
                            <input
                                id="sern_exp"
                                type="date"
                                value={form.expiryDate}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        expiryDate: e.target.value,
                                    }))
                                }
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                        <div>
                            <label htmlFor="sern_tpm" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_tpm')}
                            </label>
                            <input
                                id="sern_tpm"
                                type="number"
                                min="0"
                                value={form.authorizedMonthlyTpm}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        authorizedMonthlyTpm: e.target.value,
                                    }))
                                }
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                        <div>
                            <label htmlFor="sern_art21" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_art21')}
                            </label>
                            <input
                                id="sern_art21"
                                type="date"
                                value={form.art21NoticeDate}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        art21NoticeDate: e.target.value,
                                    }))
                                }
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                        <div>
                            <label htmlFor="sern_closure" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_closure_plan')}
                            </label>
                            <select
                                id="sern_closure"
                                value={form.closurePlanType}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        closurePlanType: e.target.value as ClosurePlanType,
                                    }))
                                }
                                className={FAENAS_INP}
                            >
                                <option value="PENDING">
                                    {t('b2b_faenas.closure_PENDING')}
                                </option>
                                <option value="EXEMPT_DM">
                                    {t('b2b_faenas.closure_EXEMPT_DM')}
                                </option>
                                <option value="SIMPLIFIED">
                                    {t('b2b_faenas.closure_SIMPLIFIED')}
                                </option>
                                <option value="GENERAL">
                                    {t('b2b_faenas.closure_GENERAL')}
                                </option>
                            </select>
                        </div>
                        <div>
                            <label htmlFor="sern_rca" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_rca_sea')}
                            </label>
                            <input
                                id="sern_rca"
                                type="text"
                                value={form.rcaNumber}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        rcaNumber: e.target.value,
                                    }))
                                }
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                    </div>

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

export default FaenaSernageominTab;
