import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import {
    StaffService,
    type B2BMemberRecord,
} from '../../services/StaffService';
import {
    RemoveB2BMemberPayloadSchema,
    SelfSupplyChannelPayloadSchema,
    UpsertB2BMemberPayloadSchema,
    UpdateB2BMemberPayloadSchema,
    type B2BScope,
    type FieldSpecialization,
    type MiningProjectProfile,
} from '../../contracts';
import {
    SupplyMemberProfileSchema,
    type SupplyOperationalRole,
} from '../../contracts/supply.contracts';
import M3LinearProgress from '../../components/common/M3LinearProgress';
import AdminStepUpOtpModal, {
    type AdminStepUpOtpConfirmResult,
} from '../../components/b2b/AdminStepUpOtpModal';
import {
    b2bProjectsService,
    evaluateCorporateEmailClient,
} from '../../services/b2bProjectsService';
import EquipoHeader from '../../components/b2b/equipo/EquipoHeader';
import EquipoMemberRow from '../../components/b2b/equipo/EquipoMemberRow';
import EquipoEditDrawer from '../../components/b2b/equipo/EquipoEditDrawer';
import EquipoCreateDrawer from '../../components/b2b/equipo/EquipoCreateDrawer';
import EquipoSelfChannelDrawer from '../../components/b2b/equipo/EquipoSelfChannelDrawer';
import EquipoDeleteDrawer from '../../components/b2b/equipo/EquipoDeleteDrawer';
import { FLAT_ICON_BTN } from '../../components/b2b/equipo/equipoTypes';

function stripStepUpEnvelope<T extends Record<string, unknown>>(obj: T): Omit<T, 'stepUpProof' | 'confirmationKeyword'> {
    const copy = { ...obj };
    delete copy.stepUpProof;
    delete copy.confirmationKeyword;
    return copy;
}

export interface EquipoPageProps {
    scopeMode?: 'ADMIN' | 'OPERATIONS';
}

export const EquipoPage: React.FC<EquipoPageProps> = ({ scopeMode = 'ADMIN' }) => {
    const { t } = useTranslation();
    const undeclaredLabel = t('core_equipo.undeclared');
    const { user, currentAccount } = useAuth();

    const [members, setMembers] = useState<B2BMemberRecord[]>([]);
    const [accountProjects, setAccountProjects] = useState<MiningProjectProfile[]>([]);
    const [loading, setLoading] = useState<boolean>(true);
    const [loadError, setLoadError] = useState<string | null>(null);

    // Drawer colapsable de alta (Modo Informe por defecto: cerrado hasta activar `person_add`)
    const [createDrawerOpen, setCreateDrawerOpen] = useState<boolean>(false);
    const [createRole, setCreateRole] = useState<'ADMIN' | 'OPERATOR' | 'VIEWER'>('OPERATOR');
    const [createB2bScope, setCreateB2bScope] = useState<B2BScope>(
        scopeMode === 'OPERATIONS' ? 'FIELD_WORKER' : 'OPERATIONS_MANAGER'
    );
    const [createFieldSpecialization, setCreateFieldSpecialization] =
        useState<FieldSpecialization>('STOCKPILE_FOREMAN');
    const [createAssignedProjectIds, setCreateAssignedProjectIds] = useState<string[]>([]);
    const [email, setEmail] = useState<string>('');
    const [displayName, setDisplayName] = useState<string>('');
    const [countryCode, setCountryCode] = useState<string>(
        String((currentAccount as any)?.countryCode || (currentAccount as any)?.country || 'CL').toUpperCase()
    );
    const [taxId, setTaxId] = useState<string>('');
    const [jobTitle, setJobTitle] = useState<string>('');
    const [modOpermaq, setModOpermaq] = useState<boolean>(true);
    const [modStockpile, setModStockpile] = useState<boolean>(false);
    const [modSupply, setModSupply] = useState<boolean>(false);
    const [canViewBilling, setCanViewBilling] = useState<boolean>(false);
    const [createPhoneE164, setCreatePhoneE164] = useState<string>('');
    const [createSupplyRole, setCreateSupplyRole] = useState<SupplyOperationalRole>('CAMP_MANAGER');
    const [createCanDirectPurchase, setCreateCanDirectPurchase] = useState<boolean>(false);
    const [createAllowCapex, setCreateAllowCapex] = useState<boolean>(false);
    const [submittingCreate, setSubmittingCreate] = useState<boolean>(false);
    const [createFeedback, setCreateFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

    // Edición quirúrgica de tercero
    const [editingMember, setEditingMember] = useState<B2BMemberRecord | null>(null);
    const [editRole, setEditRole] = useState<'ADMIN' | 'OPERATOR' | 'VIEWER'>('OPERATOR');
    const [editB2bScope, setEditB2bScope] = useState<B2BScope>('OPERATIONS_MANAGER');
    const [editAssignedProjectIds, setEditAssignedProjectIds] = useState<string[]>([]);
    const [editJobTitle, setEditJobTitle] = useState<string>('');
    const [editModOpermaq, setEditModOpermaq] = useState<boolean>(true);
    const [editModStockpile, setEditModStockpile] = useState<boolean>(false);
    const [editModSupply, setEditModSupply] = useState<boolean>(false);
    const [editCanViewBilling, setEditCanViewBilling] = useState<boolean>(false);
    const [editStatus, setEditStatus] = useState<'ACTIVE' | 'SUSPENDED'>('ACTIVE');
    const [editPhoneE164, setEditPhoneE164] = useState<string>('');
    const [editSupplyRole, setEditSupplyRole] = useState<SupplyOperationalRole>('CAMP_MANAGER');
    const [editCanDirectPurchase, setEditCanDirectPurchase] = useState<boolean>(false);
    const [editAllowCapex, setEditAllowCapex] = useState<boolean>(false);
    const [submittingEdit, setSubmittingEdit] = useState<boolean>(false);
    const [editError, setEditError] = useState<string | null>(null);

    // Auto-enrolamiento del propio titular
    const [selfPanelOpen, setSelfPanelOpen] = useState<boolean>(false);
    const [selfPhoneE164, setSelfPhoneE164] = useState<string>('');
    const [selfOptInAccepted, setSelfOptInAccepted] = useState<boolean>(false);
    const [selfSupplyRole, setSelfSupplyRole] = useState<SupplyOperationalRole>('OWNER_EXEC');
    const [selfCanDirectPurchase, setSelfCanDirectPurchase] = useState<boolean>(true);
    const [selfAllowCapex, setSelfAllowCapex] = useState<boolean>(true);
    const [submittingSelf, setSubmittingSelf] = useState<boolean>(false);
    const [selfError, setSelfError] = useState<string | null>(null);

    // Desvinculación vía Step-Up OTP
    const [deletingMember, setDeletingMember] = useState<B2BMemberRecord | null>(null);
    const [submittingDelete, setSubmittingDelete] = useState<boolean>(false);
    const [deleteError, setDeleteError] = useState<string | null>(null);

    const [listNotice, setListNotice] = useState<string | null>(null);
    const [pendingStaffStepUp, setPendingStaffStepUp] = useState<{
        title: string;
        description: string;
        payloadForHash: unknown;
        execute: (res: AdminStepUpOtpConfirmResult) => Promise<void>;
    } | null>(null);
    const [executingStepUp, setExecutingStepUp] = useState<boolean>(false);

    const currentMemberRecord = useMemo(
        () => (user?.uid ? members.find((m) => m.uid === user.uid) || null : null),
        [members, user?.uid]
    );

    const canCurrentUserEditOwnSupplyProfile = useMemo(() => {
        if (!currentMemberRecord) {
            return Boolean(user?.uid && currentAccount?.ownerId === user.uid);
        }
        return currentMemberRecord.role === 'OWNER' || currentMemberRecord.role === 'ADMIN';
    }, [currentMemberRecord, currentAccount?.ownerId, user?.uid]);

    const fetchMembers = useCallback(async () => {
        if (!currentAccount?.id) {
            setMembers([]);
            setLoading(false);
            return;
        }
        setLoading(true);
        setLoadError(null);
        try {
            const [list, projRes] = await Promise.all([
                StaffService.listMembers(currentAccount.id),
                (scopeMode === 'OPERATIONS'
                    ? b2bProjectsService.listAssignedProjects(currentAccount.id)
                    : b2bProjectsService.listProjects(currentAccount.id)
                ).catch(() => ({ projects: [] })),
            ]);
            setMembers(list);
            setAccountProjects(projRes.projects);
            if (scopeMode === 'OPERATIONS' && projRes.projects.length === 1) {
                setCreateAssignedProjectIds((prev) =>
                    prev.length > 0 ? prev : [projRes.projects[0].projectId]
                );
            }
        } catch (err: any) {
            setLoadError(err?.message || t('core_equipo.err_fetch_members'));
        } finally {
            setLoading(false);
        }
    }, [currentAccount?.id, scopeMode, t]);

    useEffect(() => {
        if (scopeMode === 'OPERATIONS') {
            setCreateRole('OPERATOR');
            setCreateB2bScope('FIELD_WORKER');
        }
    }, [scopeMode]);

    useEffect(() => {
        void fetchMembers();
    }, [fetchMembers]);

    useEffect(() => {
        if (createRole === 'ADMIN') {
            setModOpermaq(true);
            setModStockpile(true);
            setModSupply(true);
            setCanViewBilling(true);
        } else if (createRole === 'OPERATOR') {
            setCanViewBilling(false);
        }
    }, [createRole]);

    useEffect(() => {
        if (editRole === 'ADMIN') {
            setEditModOpermaq(true);
            setEditModStockpile(true);
            setEditModSupply(true);
            setEditCanViewBilling(true);
        } else if (editRole === 'OPERATOR') {
            setEditCanViewBilling(false);
        }
    }, [editRole]);

    const openSelfEnrollment = (member?: B2BMemberRecord | null) => {
        const target = member || currentMemberRecord;
        setEditingMember(null);
        setDeletingMember(null);
        setSelfPanelOpen(true);
        setSelfPhoneE164(target?.phoneE164 || '');
        setSelfOptInAccepted(Boolean(target?.whatsappOptInAt));
        const defaultRole: SupplyOperationalRole =
            target?.supplyProfile?.role ||
            (target?.role === 'OWNER' ? 'OWNER_EXEC' : target?.role === 'ADMIN' ? 'SITE_ADMIN' : 'CAMP_MANAGER');
        setSelfSupplyRole(defaultRole);
        setSelfCanDirectPurchase(
            target?.supplyProfile?.canRecordDirectPurchase !== undefined
                ? Boolean(target.supplyProfile.canRecordDirectPurchase)
                : defaultRole === 'OWNER_EXEC' || defaultRole === 'SITE_ADMIN' || defaultRole === 'BUYER'
        );
        setSelfAllowCapex(
            target?.supplyProfile?.allowCapex !== undefined
                ? Boolean(target.supplyProfile.allowCapex)
                : defaultRole === 'OWNER_EXEC' || defaultRole === 'SITE_ADMIN'
        );
        setSelfError(null);
    };

    const openEditMember = (member: B2BMemberRecord) => {
        if (member.role === 'OWNER') return;
        setSelfPanelOpen(false);
        setDeletingMember(null);
        setDeleteError(null);
        setEditingMember(member);
        const safeRole: 'ADMIN' | 'OPERATOR' | 'VIEWER' =
            member.role === 'ADMIN' || member.role === 'VIEWER' ? member.role : 'OPERATOR';
        setEditRole(safeRole);
        setEditB2bScope(
            member.b2bScope ||
                (safeRole === 'ADMIN'
                    ? 'CONTRACTUAL_ADMIN'
                    : safeRole === 'VIEWER'
                      ? 'SITE_AUDITOR'
                      : 'OPERATIONS_MANAGER')
        );
        setEditAssignedProjectIds(
            Array.isArray(member.assignedProjectIds) ? member.assignedProjectIds : []
        );
        setEditJobTitle(member.jobTitle || '');
        setEditModOpermaq(safeRole === 'ADMIN' ? true : Boolean(member.allowedModules?.opermaq ?? true));
        setEditModStockpile(safeRole === 'ADMIN' ? true : Boolean(member.allowedModules?.stockpile ?? false));
        setEditModSupply(safeRole === 'ADMIN' ? true : Boolean(member.allowedModules?.supply ?? false));
        setEditCanViewBilling(
            safeRole === 'ADMIN' ? true : safeRole === 'VIEWER' ? Boolean(member.canViewBilling) : false
        );
        setEditStatus(String(member.status || '').toUpperCase() === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE');
        setEditPhoneE164(member.phoneE164 || '');
        setEditSupplyRole(member.supplyProfile?.role || (safeRole === 'ADMIN' ? 'SITE_ADMIN' : 'CAMP_MANAGER'));
        setEditCanDirectPurchase(Boolean(member.supplyProfile?.canRecordDirectPurchase));
        setEditAllowCapex(Boolean(member.supplyProfile?.allowCapex));
        setEditError(null);
    };

    const openDeleteMember = (member: B2BMemberRecord) => {
        if (member.role === 'OWNER') return;
        setSelfPanelOpen(false);
        setEditingMember(null);
        setEditError(null);
        setDeletingMember(member);
        setDeleteError(null);
    };

    const handleCreateMember = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!currentAccount?.id) return;

        setCreateFeedback(null);
        setListNotice(null);

        const effectiveCreateRole = scopeMode === 'OPERATIONS' ? 'OPERATOR' : createRole;
        const effectiveCreateB2bScope: B2BScope =
            scopeMode === 'OPERATIONS' ? 'FIELD_WORKER' : createB2bScope;

        const accountName =
            currentAccount.name || (currentAccount as any).companyName || currentAccount.id;
        const effectiveSupplyEnabled = effectiveCreateRole === 'ADMIN' ? true : modSupply;
        const trimmedPhone = createPhoneE164.trim();

        const resolvedSupplyProfile =
            effectiveSupplyEnabled || trimmedPhone
                ? SupplyMemberProfileSchema.parse({
                      role: createSupplyRole,
                      canRecordDirectPurchase: createCanDirectPurchase,
                      autoApproveDirectPurchase: createSupplyRole === 'OWNER_EXEC',
                      allowCapex: createAllowCapex,
                  })
                : undefined;

        const trimmedEmail =
            effectiveCreateB2bScope === 'FIELD_WORKER' ? '' : email.trim().toLowerCase();
        if (effectiveCreateB2bScope !== 'FIELD_WORKER') {
            const emailPolicy = evaluateCorporateEmailClient(trimmedEmail);
            if (!emailPolicy.validFormat || emailPolicy.blocked) {
                setCreateFeedback({
                    type: 'err',
                    text: emailPolicy.blocked
                        ? t('b2b_equipo_ext.personal_email_error')
                        : t('core_equipo.err_validation_invalid'),
                });
                return;
            }
        } else if (!taxId.trim() || !trimmedPhone) {
            setCreateFeedback({
                type: 'err',
                text: t('b2b_equipo_ext.field_no_email_notice'),
            });
            return;
        }

        const rawPayload = {
            accountId: currentAccount.id,
            accountName,
            email: trimmedEmail,
            displayName: displayName.trim(),
            taxId: taxId.trim(),
            countryCode: countryCode.trim().toUpperCase(),
            role: effectiveCreateRole,
            b2bScope: effectiveCreateB2bScope,
            ...(effectiveCreateB2bScope === 'FIELD_WORKER'
                ? { fieldSpecialization: createFieldSpecialization }
                : {}),
            assignedProjectIds: createAssignedProjectIds,
            jobTitle: jobTitle.trim(),
            allowedModules:
                effectiveCreateRole === 'ADMIN'
                    ? { opermaq: true, stockpile: true, supply: true }
                    : { opermaq: modOpermaq, stockpile: modStockpile, supply: modSupply },
            canViewBilling:
                effectiveCreateRole === 'ADMIN'
                    ? true
                    : effectiveCreateRole === 'VIEWER'
                      ? canViewBilling
                      : false,
            ...(trimmedPhone ? { phoneE164: trimmedPhone } : {}),
            ...(resolvedSupplyProfile ? { supplyProfile: resolvedSupplyProfile } : {}),
        };

        const validated = UpsertB2BMemberPayloadSchema.safeParse(rawPayload);
        if (!validated.success) {
            const firstIssue = validated.error.issues[0];
            setCreateFeedback({
                type: 'err',
                text: `${firstIssue?.path?.join('.') || t('core_equipo.err_field_fallback')}: ${firstIssue?.message || t('core_equipo.err_validation_invalid')}`,
            });
            return;
        }

        const payloadForHash = stripStepUpEnvelope(validated.data);
        setPendingStaffStepUp({
            title: t('core_equipo.create_title'),
            description: `${validated.data.displayName} · ${createB2bScope}`,
            payloadForHash,
            execute: async (stepUpRes) => {
                setSubmittingCreate(true);
                try {
                    const res = await StaffService.upsertMember({
                        ...validated.data,
                        stepUpProof: stepUpRes.stepUpProof,
                    });
                    setCreateFeedback({
                        type: 'ok',
                        text: res.message || t('core_equipo.msg_member_linked', { uid: res.uid }),
                    });
                    setEmail('');
                    setDisplayName('');
                    setTaxId('');
                    setJobTitle('');
                    setCreatePhoneE164('');
                    setCreateAssignedProjectIds([]);
                    setCreateSupplyRole('CAMP_MANAGER');
                    setCreateCanDirectPurchase(false);
                    setCreateAllowCapex(false);
                    if (createRole !== 'ADMIN') {
                        setModOpermaq(true);
                        setModStockpile(false);
                        setModSupply(false);
                        setCanViewBilling(false);
                    }
                    await fetchMembers();
                } catch (err: any) {
                    setCreateFeedback({
                        type: 'err',
                        text: err?.message || t('core_equipo.err_create_member'),
                    });
                    throw err;
                } finally {
                    setSubmittingCreate(false);
                }
            },
        });
    };

    const handleSaveEdit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!currentAccount?.id || !editingMember) return;
        setEditError(null);

        const trimmedPhone = editPhoneE164.trim();
        const effectiveSupplyEnabled = editRole === 'ADMIN' ? true : editModSupply;
        const resolvedSupplyProfile =
            effectiveSupplyEnabled || trimmedPhone || editingMember.supplyProfile
                ? SupplyMemberProfileSchema.parse({
                      ...(editingMember.supplyProfile || {}),
                      role: editSupplyRole,
                      canRecordDirectPurchase: editCanDirectPurchase,
                      autoApproveDirectPurchase: editSupplyRole === 'OWNER_EXEC',
                      allowCapex: editAllowCapex,
                  })
                : undefined;

        const rawUpdate = {
            accountId: currentAccount.id,
            confirmationKeyword: 'ACTUALIZAR' as const,
            role: editRole,
            b2bScope: editB2bScope,
            assignedProjectIds: editAssignedProjectIds,
            jobTitle: editJobTitle.trim(),
            allowedModules:
                editRole === 'ADMIN'
                    ? { opermaq: true, stockpile: true, supply: true }
                    : { opermaq: editModOpermaq, stockpile: editModStockpile, supply: editModSupply },
            canViewBilling: editRole === 'ADMIN' ? true : editRole === 'VIEWER' ? editCanViewBilling : false,
            status: editStatus,
            phoneE164: trimmedPhone || null,
            ...(resolvedSupplyProfile ? { supplyProfile: resolvedSupplyProfile } : {}),
        };

        const parsed = UpdateB2BMemberPayloadSchema.safeParse(rawUpdate);
        if (!parsed.success) {
            setEditError(t('core_equipo.err_edit_hitl'));
            return;
        }

        const targetMember = editingMember;
        const payloadForHash = stripStepUpEnvelope(parsed.data);
        setPendingStaffStepUp({
            title: t('core_equipo.edit_kicker'),
            description: `${targetMember.fullName || targetMember.email} · ${editB2bScope}`,
            payloadForHash,
            execute: async (stepUpRes) => {
                setSubmittingEdit(true);
                try {
                    await StaffService.updateMember(currentAccount.id, targetMember.uid, {
                        ...parsed.data,
                        stepUpProof: stepUpRes.stepUpProof,
                    });
                    setListNotice(
                        t('core_equipo.msg_permissions_updated', {
                            target: targetMember.fullName || targetMember.email,
                        })
                    );
                    setEditingMember(null);
                    await fetchMembers();
                } catch (err: any) {
                    setEditError(err?.message || t('core_equipo.err_update_member'));
                    throw err;
                } finally {
                    setSubmittingEdit(false);
                }
            },
        });
    };

    const handleSaveSelfSupplyChannel = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!currentAccount?.id) return;
        setSelfError(null);

        const trimmedPhone = selfPhoneE164.trim();
        const nextProfile = canCurrentUserEditOwnSupplyProfile
            ? SupplyMemberProfileSchema.parse({
                  ...(currentMemberRecord?.supplyProfile || {}),
                  role: selfSupplyRole,
                  canRecordDirectPurchase: selfCanDirectPurchase,
                  autoApproveDirectPurchase: selfSupplyRole === 'OWNER_EXEC',
                  allowCapex: selfAllowCapex,
              })
            : undefined;

        const parsed = SelfSupplyChannelPayloadSchema.safeParse({
            accountId: currentAccount.id,
            confirmationKeyword: 'ACTUALIZAR',
            phoneE164: trimmedPhone || null,
            whatsappOptInAccepted: selfOptInAccepted,
            ...(nextProfile ? { supplyProfile: nextProfile } : {}),
        });
        if (!parsed.success) {
            setSelfError(parsed.error.issues[0]?.message || t('core_supply_console.self_enroll_err'));
            return;
        }

        const payloadForHash = stripStepUpEnvelope(parsed.data);
        setPendingStaffStepUp({
            title: t('core_supply_console.self_enroll_title'),
            description: t('core_supply_console.self_enroll_kicker'),
            payloadForHash,
            execute: async (stepUpRes) => {
                setSubmittingSelf(true);
                try {
                    await StaffService.updateSelfSupplyChannel({
                        ...parsed.data,
                        accountId: currentAccount.id,
                        stepUpProof: stepUpRes.stepUpProof,
                    });
                    setListNotice(t('core_supply_console.self_enroll_saved'));
                    setSelfPanelOpen(false);
                    await fetchMembers();
                } catch (err: any) {
                    setSelfError(err?.message || t('core_supply_console.self_enroll_err'));
                    throw err;
                } finally {
                    setSubmittingSelf(false);
                }
            },
        });
    };

    const handleConfirmDelete = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!currentAccount?.id || !deletingMember) return;
        setDeleteError(null);

        const parsed = RemoveB2BMemberPayloadSchema.safeParse({
            accountId: currentAccount.id,
            confirmationKeyword: 'ACTUALIZAR',
        });
        if (!parsed.success) {
            setDeleteError(t('core_equipo.err_remove_member'));
            return;
        }

        const targetMember = deletingMember;
        const payloadForHash = stripStepUpEnvelope(parsed.data);
        setPendingStaffStepUp({
            title: t('core_equipo.delete_kicker'),
            description: `${targetMember.fullName || targetMember.email}`,
            payloadForHash,
            execute: async (stepUpRes) => {
                setSubmittingDelete(true);
                try {
                    await StaffService.removeMember(
                        currentAccount.id,
                        targetMember.uid,
                        'ACTUALIZAR',
                        stepUpRes.stepUpProof
                    );
                    setListNotice(
                        t('core_equipo.msg_member_removed', {
                            target: targetMember.fullName || targetMember.email,
                        })
                    );
                    setDeletingMember(null);
                    await fetchMembers();
                } catch (err: any) {
                    setDeleteError(err?.message || t('core_equipo.err_remove_member'));
                    throw err;
                } finally {
                    setSubmittingDelete(false);
                }
            },
        });
    };

    if (!currentAccount) return null;

    return (
        <div className="max-w-7xl mx-auto py-fib-21 px-fib-13 sm:px-fib-21 space-y-fib-21 font-sans select-none bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6]">
            <EquipoHeader
                accountId={currentAccount.id}
                scopeMode={scopeMode}
                createOpen={createDrawerOpen}
                onToggleCreate={() => setCreateDrawerOpen((prev) => !prev)}
                onOpenSelfEnrollment={() => openSelfEnrollment(currentMemberRecord)}
                onRefresh={() => void fetchMembers()}
            />

            <div
                className={
                    createDrawerOpen
                        ? 'grid grid-cols-1 lg:grid-cols-[61.8fr_38.2fr] gap-fib-21 items-start'
                        : 'space-y-fib-21'
                }
            >
                {/* MODO INFORME POR DEFECTO (NÓMINA + PANELES QUIRÚRGICOS CONTEXTUALES) */}
                <section className="space-y-fib-21">
                    <div className="border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none">
                        <div className="px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] flex items-center justify-between">
                            <h2 className="text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                                {t('core_equipo.roster_title')}
                            </h2>
                            <span className="text-microcopy font-mono tabular-nums text-[#475569] dark:text-[#8A93A6]">
                                {t('core_equipo.records_count', { count: members.length })}
                            </span>
                        </div>

                        {loading && (
                            <div className="p-fib-21 space-y-fib-8">
                                <M3LinearProgress indeterminate ariaLabel={t('core_equipo.loading_aria')} />
                                <span className="block text-microcopy font-mono uppercase text-[#475569] dark:text-[#8A93A6]">
                                    {t('core_equipo.loading_roster')}
                                </span>
                            </div>
                        )}

                        {loadError && !loading && (
                            <div className="p-fib-21 border-b border-[#E2E8F0] dark:border-[#12151C] text-data-dense font-mono text-[#C68346]">
                                {loadError}
                            </div>
                        )}

                        {listNotice && (
                            <div className="px-fib-21 py-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] text-data-dense font-mono text-[#00AEEF] flex items-center justify-between">
                                <span>{listNotice}</span>
                                <button
                                    type="button"
                                    onClick={() => setListNotice(null)}
                                    title={t('core_equipo.btn_close_notice')}
                                    aria-label={t('core_equipo.btn_close_notice')}
                                    className={FLAT_ICON_BTN}
                                >
                                    <span className="material-symbols-outlined text-[16px]">close</span>
                                </button>
                            </div>
                        )}

                        {!loading && members.length === 0 && !loadError && (
                            <div className="p-fib-34 text-center">
                                <span className="block text-data-dense font-mono text-[#475569] dark:text-[#8A93A6]">
                                    {undeclaredLabel}
                                </span>
                            </div>
                        )}

                        {!loading && members.length > 0 && (
                            <div className="overflow-x-auto">
                                <table className="w-full text-left border-collapse font-mono text-data-dense tabular-nums">
                                    <thead>
                                        <tr className="border-b border-[#E2E8F0] dark:border-[#12151C] bg-[#FFFFFF] dark:bg-[#000000] text-microcopy uppercase text-[#475569] dark:text-[#8A93A6]">
                                            <th className="py-fib-13 px-fib-13">{t('core_equipo.col_member')}</th>
                                            <th className="py-fib-13 px-fib-13">{t('core_equipo.col_role')}</th>
                                            <th className="py-fib-13 px-fib-13">{t('core_equipo.col_modules')}</th>
                                            <th className="py-fib-13 px-fib-13">{t('core_equipo.col_billing')}</th>
                                            <th className="py-fib-13 px-fib-13">{t('core_equipo.col_status')}</th>
                                            <th className="py-fib-13 px-fib-13 text-right">{t('core_equipo.col_actions')}</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#12151C]">
                                        {members.map((member) => (
                                            <EquipoMemberRow
                                                key={member.uid}
                                                member={member}
                                                currentUserUid={user?.uid}
                                                onOpenSelfEnrollment={openSelfEnrollment}
                                                onOpenEdit={openEditMember}
                                                onOpenDelete={openDeleteMember}
                                            />
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>

                    {selfPanelOpen && scopeMode !== 'OPERATIONS' && (
                        <EquipoSelfChannelDrawer
                            selfPhoneE164={selfPhoneE164}
                            setSelfPhoneE164={setSelfPhoneE164}
                            selfOptInAccepted={selfOptInAccepted}
                            setSelfOptInAccepted={setSelfOptInAccepted}
                            canEditOwnSupplyProfile={canCurrentUserEditOwnSupplyProfile}
                            selfSupplyRole={selfSupplyRole}
                            setSelfSupplyRole={setSelfSupplyRole}
                            selfCanDirectPurchase={selfCanDirectPurchase}
                            setSelfCanDirectPurchase={setSelfCanDirectPurchase}
                            selfAllowCapex={selfAllowCapex}
                            setSelfAllowCapex={setSelfAllowCapex}
                            submitting={submittingSelf}
                            error={selfError}
                            onSubmit={handleSaveSelfSupplyChannel}
                            onClose={() => {
                                setSelfPanelOpen(false);
                                setSelfError(null);
                            }}
                        />
                    )}

                    {editingMember && (
                        <EquipoEditDrawer
                            scopeMode={scopeMode}
                            member={editingMember}
                            accountProjects={accountProjects}
                            editRole={editRole}
                            setEditRole={setEditRole}
                            editB2bScope={editB2bScope}
                            setEditB2bScope={setEditB2bScope}
                            editAssignedProjectIds={editAssignedProjectIds}
                            setEditAssignedProjectIds={setEditAssignedProjectIds}
                            editJobTitle={editJobTitle}
                            setEditJobTitle={setEditJobTitle}
                            editModOpermaq={editModOpermaq}
                            setEditModOpermaq={setEditModOpermaq}
                            editModStockpile={editModStockpile}
                            setEditModStockpile={setEditModStockpile}
                            editModSupply={editModSupply}
                            setEditModSupply={setEditModSupply}
                            editCanViewBilling={editCanViewBilling}
                            setEditCanViewBilling={setEditCanViewBilling}
                            editStatus={editStatus}
                            setEditStatus={setEditStatus}
                            editPhoneE164={editPhoneE164}
                            setEditPhoneE164={setEditPhoneE164}
                            editSupplyRole={editSupplyRole}
                            setEditSupplyRole={setEditSupplyRole}
                            editCanDirectPurchase={editCanDirectPurchase}
                            setEditCanDirectPurchase={setEditCanDirectPurchase}
                            editAllowCapex={editAllowCapex}
                            setEditAllowCapex={setEditAllowCapex}
                            submitting={submittingEdit}
                            error={editError}
                            onSubmit={handleSaveEdit}
                            onClose={() => {
                                setEditingMember(null);
                                setEditError(null);
                            }}
                        />
                    )}

                    {deletingMember && (
                        <EquipoDeleteDrawer
                            member={deletingMember}
                            submitting={submittingDelete}
                            error={deleteError}
                            onConfirm={handleConfirmDelete}
                            onClose={() => {
                                setDeletingMember(null);
                                setDeleteError(null);
                            }}
                        />
                    )}
                </section>

                {createDrawerOpen && (
                    <EquipoCreateDrawer
                        scopeMode={scopeMode}
                        accountProjects={accountProjects}
                        createRole={createRole}
                        setCreateRole={setCreateRole}
                        createB2bScope={createB2bScope}
                        setCreateB2bScope={setCreateB2bScope}
                        createFieldSpecialization={createFieldSpecialization}
                        setCreateFieldSpecialization={setCreateFieldSpecialization}
                        createAssignedProjectIds={createAssignedProjectIds}
                        setCreateAssignedProjectIds={setCreateAssignedProjectIds}
                        email={email}
                        setEmail={setEmail}
                        displayName={displayName}
                        setDisplayName={setDisplayName}
                        countryCode={countryCode}
                        setCountryCode={setCountryCode}
                        taxId={taxId}
                        setTaxId={setTaxId}
                        jobTitle={jobTitle}
                        setJobTitle={setJobTitle}
                        modOpermaq={modOpermaq}
                        setModOpermaq={setModOpermaq}
                        modStockpile={modStockpile}
                        setModStockpile={setModStockpile}
                        modSupply={modSupply}
                        setModSupply={setModSupply}
                        canViewBilling={canViewBilling}
                        setCanViewBilling={setCanViewBilling}
                        createPhoneE164={createPhoneE164}
                        setCreatePhoneE164={setCreatePhoneE164}
                        createSupplyRole={createSupplyRole}
                        setCreateSupplyRole={setCreateSupplyRole}
                        createCanDirectPurchase={createCanDirectPurchase}
                        setCreateCanDirectPurchase={setCreateCanDirectPurchase}
                        createAllowCapex={createAllowCapex}
                        setCreateAllowCapex={setCreateAllowCapex}
                        submitting={submittingCreate}
                        feedback={createFeedback}
                        onSubmit={handleCreateMember}
                        onClose={() => setCreateDrawerOpen(false)}
                    />
                )}
            </div>

            <AdminStepUpOtpModal
                open={Boolean(pendingStaffStepUp)}
                accountId={currentAccount.id}
                actionType="STAFF_MUTATION"
                payloadForHash={pendingStaffStepUp?.payloadForHash || {}}
                title={pendingStaffStepUp?.title}
                description={pendingStaffStepUp?.description}
                loading={executingStepUp}
                onConfirmed={async (res) => {
                    if (!pendingStaffStepUp) return;
                    setExecutingStepUp(true);
                    try {
                        await pendingStaffStepUp.execute(res);
                        setPendingStaffStepUp(null);
                    } finally {
                        setExecutingStepUp(false);
                    }
                }}
                onCancel={() => setPendingStaffStepUp(null)}
            />
        </div>
    );
};

export default EquipoPage;
