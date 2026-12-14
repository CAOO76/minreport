import React from 'react';
import { useTranslation } from 'react-i18next';
import ReportBlockEditable, { ReportFieldRow } from '../../common/ReportBlockEditable';
import type { B2BMemberRecord } from '../../../services/StaffService';
import type { MiningProjectProfile } from '../../../contracts/mining-projects.contracts';
import {
    FAENAS_INP,
    FAENAS_LBL,
    FAENAS_PRIMARY_BTN,
    type ManagerFormState,
} from './faenasFormTypes';

export interface FaenaManagerTabProps {
    project: MiningProjectProfile;
    members: B2BMemberRecord[];
    memberLabelByUid: (uid?: string | null) => string;
    isEditing: boolean;
    onToggleEdit: () => void;
    form: ManagerFormState;
    setForm: React.Dispatch<React.SetStateAction<ManagerFormState>>;
    onSubmit: (e: React.FormEvent) => void;
}

export const FaenaManagerTab: React.FC<FaenaManagerTabProps> = ({
    project,
    members,
    memberLabelByUid,
    isEditing,
    onToggleEdit,
    form,
    setForm,
    onSubmit,
}) => {
    const { t } = useTranslation();

    return (
        <ReportBlockEditable
            title={t('b2b_faenas.sec_manager')}
            code="1:N"
            isEditing={isEditing}
            onToggleEdit={onToggleEdit}
        >
            {!isEditing ? (
                <div>
                    <ReportFieldRow
                        label={t('b2b_faenas.field_primary_mgr')}
                        value={memberLabelByUid(project.primaryManagerUid)}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_acting_mgr')}
                        value={memberLabelByUid(project.actingManagerUid)}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_acting_until')}
                        value={project.actingValidUntil}
                    />
                    <ReportFieldRow
                        label={t('b2b_faenas.field_effective_mgr')}
                        value={memberLabelByUid(project.effectiveManagerUid)}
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
                            <label htmlFor="mgr_primary" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_primary_mgr')} *
                            </label>
                            <select
                                id="mgr_primary"
                                required
                                value={form.primaryManagerUid}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        primaryManagerUid: e.target.value,
                                    }))
                                }
                                className={FAENAS_INP}
                            >
                                <option value="">—</option>
                                {members.map((m) => (
                                    <option key={m.uid} value={m.uid}>
                                        {m.fullName} ({m.email})
                                    </option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label htmlFor="mgr_acting" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_acting_mgr')}
                            </label>
                            <select
                                id="mgr_acting"
                                value={form.actingManagerUid}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        actingManagerUid: e.target.value,
                                    }))
                                }
                                className={FAENAS_INP}
                            >
                                <option value="">—</option>
                                {members.map((m) => (
                                    <option key={m.uid} value={m.uid}>
                                        {m.fullName} ({m.email})
                                    </option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label htmlFor="mgr_until" className={FAENAS_LBL}>
                                {t('b2b_faenas.field_acting_until')}
                            </label>
                            <input
                                id="mgr_until"
                                type="date"
                                value={form.actingValidUntil}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        actingValidUntil: e.target.value,
                                    }))
                                }
                                autoComplete="off"
                                spellCheck={false}
                                className={FAENAS_INP}
                            />
                        </div>
                        <div>
                            <label htmlFor="mgr_reason" className={FAENAS_LBL}>
                                {t('b2b_faenas.manager_reason_label')}
                            </label>
                            <input
                                id="mgr_reason"
                                type="text"
                                value={form.reason}
                                onChange={(e) =>
                                    setForm((p) => ({
                                        ...p,
                                        reason: e.target.value,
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
                            {t('b2b_faenas.btn_assign_manager')}
                        </button>
                    </div>
                </form>
            )}
        </ReportBlockEditable>
    );
};

export default FaenaManagerTab;
