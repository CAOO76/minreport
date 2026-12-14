import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import { cn } from '../../utils/cn';
import M3LinearProgress from '../../components/common/M3LinearProgress';
import AdminStepUpOtpModal, {
    type AdminStepUpOtpConfirmResult,
} from '../../components/b2b/AdminStepUpOtpModal';
import DynamicContractDigestPanel from '../../components/b2b/DynamicContractDigestPanel';
import TopologyUpgradeDrawer from '../../components/b2b/faenas/TopologyUpgradeDrawer';
import CreateSiteDrawer from '../../components/b2b/faenas/CreateSiteDrawer';
import FaenasListPanel from '../../components/b2b/faenas/FaenasListPanel';
import FaenaOverviewTab from '../../components/b2b/faenas/FaenaOverviewTab';
import FaenaTenuresTab from '../../components/b2b/faenas/FaenaTenuresTab';
import FaenaSernageominTab from '../../components/b2b/faenas/FaenaSernageominTab';
import FaenaEnamiTab from '../../components/b2b/faenas/FaenaEnamiTab';
import FaenaManagerTab from '../../components/b2b/faenas/FaenaManagerTab';
import FaenaAlertsPanel from '../../components/b2b/faenas/FaenaAlertsPanel';
import {
    FAENAS_FLAT_ICON_BTN,
    type EnamiFormState,
    type FaenaTab,
    type GeneralFormState,
    type ManagerFormState,
    type NewSiteFormState,
    type PendingStepUpAction,
    type SernageominFormState,
    type TenureFormState,
} from '../../components/b2b/faenas/faenasFormTypes';
import { StaffService, type B2BMemberRecord } from '../../services/StaffService';
import {
    b2bProjectsService,
    evaluateCorporateEmailClient,
    type MiningProjectDetailResponse,
} from '../../services/b2bProjectsService';
import {
    computeEffectiveLegalExpiryDate,
    type ComplianceAlert,
    type EnamiReadinessReport,
    type MiningProjectProfile,
    type OperationalTopology,
} from '../../contracts/mining-projects.contracts';

export const FaenasPage: React.FC = () => {
    const { t } = useTranslation();
    const { user, currentAccount } = useAuth();
    const accountId = currentAccount?.id || '';
    const accountTaxId = String((currentAccount as any)?.taxId || '');

    const [projects, setProjects] = useState<MiningProjectProfile[]>([]);
    const [topology, setTopology] = useState<OperationalTopology>(
        ((currentAccount as any)?.operationalTopology as OperationalTopology) ||
            'SINGLE_SITE_INTEGRATED'
    );
    const [selectedProjectId, setSelectedProjectId] = useState<string>('');
    const [detail, setDetail] = useState<MiningProjectDetailResponse | null>(null);
    const [enamiReport, setEnamiReport] = useState<EnamiReadinessReport | null>(null);
    const [alerts, setAlerts] = useState<ComplianceAlert[]>([]);
    const [members, setMembers] = useState<B2BMemberRecord[]>([]);

    const [loadingList, setLoadingList] = useState(true);
    const [loadingDetail, setLoadingDetail] = useState(false);
    const [activeTab, setActiveTab] = useState<FaenaTab>('OVERVIEW');
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

    const [creatingNewSite, setCreatingNewSite] = useState(false);
    const [showTopologyUpgrade, setShowTopologyUpgrade] = useState(false);
    const [upgradeManagerUid, setUpgradeManagerUid] = useState('');

    const [newSiteForm, setNewSiteForm] = useState<NewSiteFormState>({
        projectName: '',
        projectCode: '',
        region: 'Antofagasta',
        commune: '',
        mineralTargets: 'Cu',
        regulatoryStage: 'DESIGN_NO_EXPLOITATION',
        geoFix: null,
    });

    const [editingGeneral, setEditingGeneral] = useState(false);
    const [generalForm, setGeneralForm] = useState<GeneralFormState>({
        projectName: '',
        projectCode: '',
        region: '',
        commune: '',
        mineralTargets: '',
        operationalStatus: 'ACTIVE',
        geoFix: null,
    });

    const [editingSernageomin, setEditingSernageomin] = useState(false);
    const [sernageominForm, setSernageominForm] = useState<SernageominFormState>({
        regulatoryStage: 'DESIGN_NO_EXPLOITATION',
        resolutionNumber: '',
        resolutionDate: '',
        expiryDate: '',
        authorizedMonthlyTpm: '',
        art21NoticeDate: '',
        closurePlanType: 'PENDING',
        closurePlanResolution: '',
        rcaNumber: '',
        financialGuaranteeExpiryDate: '',
        quinquennialAuditDueDate: '',
        tempSuspensionStartDate: '',
    });

    const [editingEnami, setEditingEnami] = useState(false);
    const [enamiForm, setEnamiForm] = useState<EnamiFormState>({
        enrolled: false,
        padronNumber: '',
        issueDate: '',
        expiryDate: '',
        authorizedMonthlyTms: '',
        modality: 'NONE',
        enabledPlants: '',
    });

    const [addingTenure, setAddingTenure] = useState(false);
    const [tenureForm, setTenureForm] = useState<TenureFormState>({
        conservadorMinas: '',
        fojas: '',
        numero: '',
        anio: String(new Date().getFullYear()),
        concessionName: '',
        concessionType: 'EXPLOITATION',
        surfaceHa: '10',
        rolNacionalMinero: '',
        crsDatum: 'SIRGAS-Chile',
        registeredOwnerName: currentAccount?.name || '',
        registeredOwnerTaxId: accountTaxId,
        cdvIssueDate: new Date().toISOString().slice(0, 10),
        tgrPatentPaidYears: String(new Date().getFullYear()),
        tgrPatentReducedBenefit: false,
        exploitationTitleType: 'OWNED',
        permitExpiryDate: '',
        grantorName: '',
        grantorTaxId: '',
        contractStartDate: '',
        contractEndDate: '',
        notaryOrRegistryRef: '',
        hipotecasInscribed: false,
    });

    const [editingManager, setEditingManager] = useState(false);
    const [managerForm, setManagerForm] = useState<ManagerFormState>({
        primaryManagerUid: '',
        actingManagerUid: '',
        actingValidUntil: '',
        reason: '',
    });

    const [pendingStepUp, setPendingStepUp] = useState<PendingStepUpAction | null>(null);
    const [executingStepUp, setExecutingStepUp] = useState(false);

    // Sincronizar titular CDV por defecto cuando cambia la cuenta B2B activa
    useEffect(() => {
        setTenureForm((prev) => ({
            ...prev,
            registeredOwnerName: currentAccount?.name || '',
            registeredOwnerTaxId: accountTaxId,
        }));
    }, [accountId, currentAccount?.name, accountTaxId]);

    const loadProjectsAndAlerts = useCallback(async () => {
        if (!accountId) return;
        setLoadingList(true);
        setErrorMsg(null);
        try {
            const [projRes, alertsRes, staffRes] = await Promise.all([
                b2bProjectsService.listProjects(accountId),
                b2bProjectsService.listComplianceAlerts({ accountId }).catch(() => []),
                StaffService.listMembers(accountId).catch(() => []),
            ]);
            setProjects(projRes.projects);
            if (projRes.operationalTopology) {
                setTopology(projRes.operationalTopology);
            }
            setAlerts(alertsRes);
            setMembers(staffRes);
            setSelectedProjectId((prev) => {
                if (prev && projRes.projects.some((p) => p.projectId === prev)) return prev;
                return projRes.projects[0]?.projectId || '';
            });
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_faenas.err_load_projects'));
        } finally {
            setLoadingList(false);
        }
    }, [accountId, t]);

    const loadProjectDetail = useCallback(
        async (pid: string) => {
            if (!accountId || !pid) {
                setDetail(null);
                setEnamiReport(null);
                return;
            }
            setLoadingDetail(true);
            try {
                const [det, enami] = await Promise.all([
                    b2bProjectsService.getProjectDetail(pid, accountId),
                    b2bProjectsService.getEnamiReadiness(pid, accountId).catch(() => null),
                ]);
                setDetail(det);
                setEnamiReport(enami);

                const p = det.project;
                setGeneralForm({
                    projectName: p.projectName || '',
                    projectCode: p.projectCode || '',
                    region: p.region || '',
                    commune: p.commune || '',
                    mineralTargets: (p.mineralTargets || []).join(', '),
                    operationalStatus: p.operationalStatus || 'ACTIVE',
                    geoFix: p.geoFix || null,
                });
                setSernageominForm({
                    regulatoryStage: p.regulatoryStage || 'DESIGN_NO_EXPLOITATION',
                    resolutionNumber: p.sernageomin?.resolutionNumber || '',
                    resolutionDate: p.sernageomin?.resolutionDate || '',
                    expiryDate: p.sernageomin?.expiryDate || '',
                    authorizedMonthlyTpm:
                        p.sernageomin?.authorizedMonthlyTpm !== null &&
                        p.sernageomin?.authorizedMonthlyTpm !== undefined
                            ? String(p.sernageomin.authorizedMonthlyTpm)
                            : '',
                    art21NoticeDate: p.sernageomin?.art21NoticeDate || '',
                    closurePlanType: p.sernageomin?.closurePlanType || 'PENDING',
                    closurePlanResolution: p.sernageomin?.closurePlanResolution || '',
                    rcaNumber: p.sernageomin?.rcaNumber || '',
                    financialGuaranteeExpiryDate:
                        p.sernageomin?.financialGuaranteeExpiryDate || '',
                    quinquennialAuditDueDate: p.sernageomin?.quinquennialAuditDueDate || '',
                    tempSuspensionStartDate: p.sernageomin?.tempSuspensionStartDate || '',
                });
                setEnamiForm({
                    enrolled: Boolean(p.enamiPadron?.enrolled),
                    padronNumber: p.enamiPadron?.padronNumber || '',
                    issueDate: p.enamiPadron?.issueDate || '',
                    expiryDate: p.enamiPadron?.expiryDate || '',
                    authorizedMonthlyTms:
                        p.enamiPadron?.authorizedMonthlyTms !== null &&
                        p.enamiPadron?.authorizedMonthlyTms !== undefined
                            ? String(p.enamiPadron.authorizedMonthlyTms)
                            : '',
                    modality: p.enamiPadron?.modality || 'NONE',
                    enabledPlants: (p.enamiPadron?.enabledPlants || []).join(', '),
                });
                setManagerForm({
                    primaryManagerUid: p.primaryManagerUid || '',
                    actingManagerUid: p.actingManagerUid || '',
                    actingValidUntil: p.actingValidUntil || '',
                    reason: '',
                });
            } catch (err: any) {
                setErrorMsg(err?.message || t('b2b_faenas.err_load_detail'));
            } finally {
                setLoadingDetail(false);
            }
        },
        [accountId, t]
    );

    useEffect(() => {
        void loadProjectsAndAlerts();
    }, [loadProjectsAndAlerts]);

    useEffect(() => {
        if (selectedProjectId) {
            setEditingGeneral(false);
            setEditingSernageomin(false);
            setEditingEnami(false);
            setEditingManager(false);
            setAddingTenure(false);
            void loadProjectDetail(selectedProjectId);
        } else {
            setDetail(null);
            setEnamiReport(null);
        }
    }, [selectedProjectId, loadProjectDetail]);

    const eligibleUpgradeManagers = useMemo(() => {
        return members.filter((m) => {
            if (user?.uid && m.uid === user.uid) return false;
            const scope = (m as any).b2bScope;
            if (scope === 'FIELD_WORKER') return false;
            if (!m.email || String(m.email).endsWith('@internal.minreport.local')) return false;
            return m.status !== 'SUSPENDED' && m.status !== 'REVOKED';
        });
    }, [members, user?.uid]);

    const handleRequestNewSite = () => {
        setErrorMsg(null);
        setNoticeMsg(null);
        if (topology === 'SINGLE_SITE_INTEGRATED' && projects.length >= 1) {
            setShowTopologyUpgrade(true);
            setCreatingNewSite(false);
            return;
        }
        setShowTopologyUpgrade(false);
        setCreatingNewSite((prev) => !prev);
    };

    const handleSubmitTopologyUpgrade = (e: React.FormEvent) => {
        e.preventDefault();
        setErrorMsg(null);
        if (!upgradeManagerUid) {
            setErrorMsg(t('b2b_faenas.err_select_manager'));
            return;
        }
        const selectedMember = eligibleUpgradeManagers.find((m) => m.uid === upgradeManagerUid);
        if (!selectedMember) {
            setErrorMsg(t('b2b_faenas.err_select_manager'));
            return;
        }
        if (selectedMember.email) {
            const emailPolicy = evaluateCorporateEmailClient(selectedMember.email);
            if (emailPolicy.blocked) {
                setErrorMsg(
                    t('b2b_topology.personal_email_blocked', { domain: emailPolicy.domain })
                );
                return;
            }
        }

        const bodyBase = {
            targetTopology: 'MULTI_SITE_SEGREGATED' as const,
            designatedManagerUid: upgradeManagerUid,
        };
        setPendingStepUp({
            actionType: 'TOPOLOGY_UPGRADE',
            title: t('b2b_topology.upgrade_title'),
            description: `${selectedMember.fullName} (${selectedMember.email})`,
            payloadForHash: bodyBase,
            execute: async (res) => {
                await b2bProjectsService.upgradeTopology(
                    {
                        ...bodyBase,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    },
                    accountId
                );
                setTopology('MULTI_SITE_SEGREGATED');
                setShowTopologyUpgrade(false);
                setUpgradeManagerUid('');
                setCreatingNewSite(true);
                setNoticeMsg(t('b2b_topology.upgrade_success'));
                await loadProjectsAndAlerts();
            },
        });
    };

    const handleSubmitCreateSite = (e: React.FormEvent) => {
        e.preventDefault();
        if (!newSiteForm.projectName.trim() || !newSiteForm.commune.trim()) return;
        const payloadBase = {
            projectName: newSiteForm.projectName.trim(),
            projectCode: newSiteForm.projectCode.trim(),
            countryCode: 'CL' as const,
            region: newSiteForm.region,
            commune: newSiteForm.commune.trim(),
            mineralTargets: newSiteForm.mineralTargets
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            geoFix: newSiteForm.geoFix,
            regulatoryStage: newSiteForm.regulatoryStage,
            operationalStatus: 'ACTIVE' as const,
        };
        setPendingStepUp({
            actionType: 'PROJECT_CREATE',
            title: t('b2b_faenas.btn_create_site'),
            description: `${payloadBase.projectName} · ${payloadBase.commune}, ${payloadBase.region}`,
            payloadForHash: payloadBase,
            execute: async (res) => {
                const created = await b2bProjectsService.createProject(
                    {
                        ...payloadBase,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    },
                    accountId
                );
                setCreatingNewSite(false);
                setNewSiteForm({
                    projectName: '',
                    projectCode: '',
                    region: 'Antofagasta',
                    commune: '',
                    mineralTargets: 'Cu',
                    regulatoryStage: 'DESIGN_NO_EXPLOITATION',
                    geoFix: null,
                });
                setNoticeMsg(t('b2b_faenas.saved_ok'));
                await loadProjectsAndAlerts();
                if (created.project?.projectId) {
                    setSelectedProjectId(created.project.projectId);
                }
            },
        });
    };

    const handleSubmitGeneralUpdate = (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedProjectId) return;
        const payloadBase = {
            projectName: generalForm.projectName.trim(),
            projectCode: generalForm.projectCode.trim(),
            region: generalForm.region.trim(),
            commune: generalForm.commune.trim(),
            mineralTargets: generalForm.mineralTargets
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            operationalStatus: generalForm.operationalStatus,
            geoFix: generalForm.geoFix,
        };
        setPendingStepUp({
            actionType: 'PROJECT_UPDATE',
            title: t('b2b_faenas.sec_general'),
            description: payloadBase.projectName,
            payloadForHash: payloadBase,
            execute: async (res) => {
                await b2bProjectsService.updateProject(
                    selectedProjectId,
                    {
                        ...payloadBase,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    },
                    accountId
                );
                setEditingGeneral(false);
                setNoticeMsg(t('b2b_faenas.saved_ok'));
                await Promise.all([loadProjectsAndAlerts(), loadProjectDetail(selectedProjectId)]);
            },
        });
    };

    const handleSubmitSernageominUpdate = (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedProjectId) return;
        const tpmNum = sernageominForm.authorizedMonthlyTpm.trim()
            ? Number(sernageominForm.authorizedMonthlyTpm)
            : null;
        const payloadBase = {
            regulatoryStage: sernageominForm.regulatoryStage,
            sernageomin: {
                resolutionNumber: sernageominForm.resolutionNumber.trim(),
                resolutionDate: sernageominForm.resolutionDate.trim() || null,
                expiryDate: sernageominForm.expiryDate.trim() || null,
                authorizedMonthlyTpm: Number.isFinite(tpmNum as number) ? tpmNum : null,
                art21NoticeDate: sernageominForm.art21NoticeDate.trim() || null,
                closurePlanType: sernageominForm.closurePlanType,
                closurePlanResolution: sernageominForm.closurePlanResolution.trim(),
                rcaNumber: sernageominForm.rcaNumber.trim(),
                financialGuaranteeExpiryDate:
                    sernageominForm.financialGuaranteeExpiryDate.trim() || null,
                quinquennialAuditDueDate: sernageominForm.quinquennialAuditDueDate.trim() || null,
                tempSuspensionStartDate: sernageominForm.tempSuspensionStartDate.trim() || null,
            },
        };
        setPendingStepUp({
            actionType: 'PROJECT_UPDATE',
            title: t('b2b_faenas.sec_sernageomin'),
            description: `${payloadBase.regulatoryStage} · ${payloadBase.sernageomin.resolutionNumber || 'S/N'}`,
            payloadForHash: payloadBase,
            execute: async (res) => {
                await b2bProjectsService.updateProject(
                    selectedProjectId,
                    {
                        ...payloadBase,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    },
                    accountId
                );
                setEditingSernageomin(false);
                setNoticeMsg(t('b2b_faenas.saved_ok'));
                await Promise.all([loadProjectsAndAlerts(), loadProjectDetail(selectedProjectId)]);
            },
        });
    };

    const handleSubmitEnamiUpdate = (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedProjectId) return;
        const tmsNum = enamiForm.authorizedMonthlyTms.trim()
            ? Number(enamiForm.authorizedMonthlyTms)
            : null;
        const payloadBase = {
            enamiPadron: {
                enrolled: enamiForm.enrolled,
                padronNumber: enamiForm.padronNumber.trim(),
                issueDate: enamiForm.issueDate.trim() || null,
                expiryDate: enamiForm.expiryDate.trim() || null,
                authorizedMonthlyTms: Number.isFinite(tmsNum as number) ? tmsNum : null,
                modality: enamiForm.modality,
                enabledPlants: enamiForm.enabledPlants
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean),
            },
        };
        setPendingStepUp({
            actionType: 'PROJECT_UPDATE',
            title: t('b2b_faenas.sec_enami_monitor'),
            description: payloadBase.enamiPadron.padronNumber || 'ENAMI',
            payloadForHash: payloadBase,
            execute: async (res) => {
                await b2bProjectsService.updateProject(
                    selectedProjectId,
                    {
                        ...payloadBase,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    },
                    accountId
                );
                setEditingEnami(false);
                setNoticeMsg(t('b2b_faenas.saved_ok'));
                await loadProjectDetail(selectedProjectId);
            },
        });
    };

    const tenureIsThirdParty = useMemo(() => {
        const cleanTax = (v: string) => v.replace(/[\s.-]/g, '').toUpperCase();
        const ownerDiffers =
            Boolean(accountTaxId) &&
            Boolean(tenureForm.registeredOwnerTaxId.trim()) &&
            cleanTax(tenureForm.registeredOwnerTaxId) !== cleanTax(accountTaxId);
        return ownerDiffers || tenureForm.exploitationTitleType !== 'OWNED';
    }, [accountTaxId, tenureForm.registeredOwnerTaxId, tenureForm.exploitationTitleType]);

    const handleSubmitTenure = (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedProjectId) return;
        const paidYears = tenureForm.tgrPatentPaidYears
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n >= 2000 && n <= 2100);
        const thirdPartyContract =
            tenureForm.exploitationTitleType !== 'OWNED'
                ? {
                      contractType: tenureForm.exploitationTitleType as
                          | 'LEASE'
                          | 'EXPLOITATION_CONTRACT'
                          | 'PURCHASE_OPTION_ART169'
                          | 'USUFRUCT'
                          | 'MANDATE_OR_CESSION',
                      grantorName:
                          tenureForm.grantorName.trim() || tenureForm.registeredOwnerName.trim(),
                      grantorTaxId:
                          tenureForm.grantorTaxId.trim() || tenureForm.registeredOwnerTaxId.trim(),
                      startDate: tenureForm.contractStartDate.trim(),
                      endDate: tenureForm.contractEndDate.trim(),
                      notaryOrRegistryRef: tenureForm.notaryOrRegistryRef.trim(),
                      hipotecasInscribed: tenureForm.hipotecasInscribed,
                  }
                : null;

        const tenurePayload = {
            projectId: selectedProjectId,
            conservadorMinas: tenureForm.conservadorMinas.trim(),
            fojas: tenureForm.fojas.trim(),
            numero: tenureForm.numero.trim(),
            anio: Number(tenureForm.anio) || new Date().getFullYear(),
            concessionName: tenureForm.concessionName.trim(),
            concessionType: tenureForm.concessionType,
            commune: detail?.project.commune || '',
            region: detail?.project.region || '',
            surfaceHa: Number(tenureForm.surfaceHa) || 1,
            rolNacionalMinero: tenureForm.rolNacionalMinero.trim(),
            crsDatum: tenureForm.crsDatum,
            registeredOwnerName: tenureForm.registeredOwnerName.trim(),
            registeredOwnerTaxId: tenureForm.registeredOwnerTaxId.trim(),
            cdvIssueDate: tenureForm.cdvIssueDate.trim(),
            tgrPatentPaidYears: paidYears,
            tgrPatentReducedBenefit: tenureForm.tgrPatentReducedBenefit,
            exploitationTitleType: tenureForm.exploitationTitleType,
            thirdPartyContract,
            permitExpiryDate: tenureForm.permitExpiryDate.trim() || null,
            effectiveLegalExpiryDate: computeEffectiveLegalExpiryDate(
                tenureForm.permitExpiryDate || detail?.project.sernageomin?.expiryDate,
                thirdPartyContract?.endDate
            ),
        };

        setPendingStepUp({
            actionType: 'TENURE_UPSERT',
            title: t('b2b_faenas.btn_save_tenure'),
            description: `${tenurePayload.concessionName} · ${tenurePayload.conservadorMinas}`,
            payloadForHash: { tenure: tenurePayload },
            execute: async (res) => {
                await b2bProjectsService.upsertTenure(
                    selectedProjectId,
                    {
                        tenure: tenurePayload,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    },
                    accountId
                );
                setAddingTenure(false);
                setNoticeMsg(t('b2b_faenas.saved_ok'));
                await loadProjectDetail(selectedProjectId);
            },
        });
    };

    const handleSubmitAssignManager = (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedProjectId || !managerForm.primaryManagerUid) return;
        const payloadBase = {
            primaryManagerUid: managerForm.primaryManagerUid,
            actingManagerUid: managerForm.actingManagerUid || null,
            actingValidUntil: managerForm.actingValidUntil.trim() || null,
            reason: managerForm.reason.trim(),
        };
        setPendingStepUp({
            actionType: 'MANAGER_ASSIGN',
            title: t('b2b_faenas.btn_assign_manager'),
            description: detail?.project.projectName || selectedProjectId,
            payloadForHash: payloadBase,
            execute: async (res) => {
                await b2bProjectsService.assignProjectManager(
                    selectedProjectId,
                    {
                        ...payloadBase,
                        confirmationKeyword: 'ACTUALIZAR',
                        stepUpProof: res.stepUpProof,
                    },
                    accountId
                );
                setEditingManager(false);
                setNoticeMsg(t('b2b_faenas.saved_ok'));
                await Promise.all([loadProjectsAndAlerts(), loadProjectDetail(selectedProjectId)]);
            },
        });
    };

    const handleStepUpConfirmed = async (res: AdminStepUpOtpConfirmResult) => {
        if (!pendingStepUp) return;
        setExecutingStepUp(true);
        setErrorMsg(null);
        try {
            await pendingStepUp.execute(res);
            setPendingStepUp(null);
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_faenas.err_authorized_op'));
        } finally {
            setExecutingStepUp(false);
        }
    };

    const memberLabelByUid = useCallback(
        (uid?: string | null) => {
            if (!uid) return '';
            const m = members.find((x) => x.uid === uid);
            return m ? `${m.fullName} (${m.email})` : uid;
        },
        [members]
    );

    // Aislamiento estricto por faena seleccionada (sin fuga de alertas globales de otras faenas)
    const projectAlerts = useMemo(() => {
        if (!selectedProjectId) return alerts;
        return alerts.filter((a) => a.projectId === selectedProjectId);
    }, [alerts, selectedProjectId]);

    if (!currentAccount) return null;

    return (
        <div className="max-w-7xl mx-auto py-fib-21 px-fib-13 sm:px-fib-21 space-y-fib-21 font-sans select-none bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6]">
            {/* CABECERA INDUSTRIAL */}
            <header className="border-b border-[#E2E8F0] dark:border-[#12151C] pb-fib-21 flex flex-col sm:flex-row sm:items-end justify-between gap-fib-13">
                <div>
                    <span className="block font-mono text-microcopy uppercase text-[#C68346] mb-fib-8">
                        {t('b2b_faenas.kicker')}
                    </span>
                    <h1 className="text-h1-header font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6]">
                        {t('b2b_faenas.title')}
                    </h1>
                </div>

                <div className="flex flex-wrap items-center gap-fib-13">
                    <span className="min-h-[48px] px-fib-13 py-fib-8 border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] font-mono text-microcopy uppercase text-[#475569] dark:text-[#8A93A6] inline-flex items-center gap-fib-8 rounded-none shadow-none">
                        <span>{t('b2b_faenas.topology_label')}:</span>
                        <span className="text-[#0F172A] dark:text-[#F3F4F6] font-bold">
                            {topology === 'MULTI_SITE_SEGREGATED'
                                ? t('b2b_topology.multi_title')
                                : t('b2b_topology.single_title')}
                        </span>
                    </span>
                    <button
                        type="button"
                        onClick={handleRequestNewSite}
                        title={t('b2b_faenas.btn_new_site')}
                        aria-label={t('b2b_faenas.btn_new_site')}
                        className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none p-fib-8 text-[#C68346] hover:opacity-80 transition-opacity cursor-pointer rounded-none shadow-none inline-flex items-center justify-center"
                    >
                        <span className="material-symbols-outlined text-[22px]">add</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => void loadProjectsAndAlerts()}
                        title={t('b2b_faenas.btn_refresh')}
                        aria-label={t('b2b_faenas.btn_refresh')}
                        className={FAENAS_FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[20px]">refresh</span>
                    </button>
                </div>
            </header>

            {errorMsg && (
                <div className="p-fib-13 border border-[#C68346] bg-[#C68346]/10 font-mono text-data-dense text-[#C68346] rounded-none shadow-none">
                    {errorMsg}
                </div>
            )}

            {noticeMsg && (
                <div className="p-fib-13 border border-[#00AEEF]/40 bg-[#00AEEF]/5 font-mono text-data-dense text-[#00AEEF] flex items-center justify-between rounded-none shadow-none">
                    <span>{noticeMsg}</span>
                    <button
                        type="button"
                        onClick={() => setNoticeMsg(null)}
                        title={t('core_common.close')}
                        aria-label={t('core_common.close')}
                        className={FAENAS_FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[16px]">close</span>
                    </button>
                </div>
            )}

            {showTopologyUpgrade && (
                <TopologyUpgradeDrawer
                    members={eligibleUpgradeManagers}
                    upgradeManagerUid={upgradeManagerUid}
                    onChangeManagerUid={setUpgradeManagerUid}
                    onSubmit={handleSubmitTopologyUpgrade}
                    onClose={() => setShowTopologyUpgrade(false)}
                />
            )}

            {creatingNewSite && (
                <CreateSiteDrawer
                    form={newSiteForm}
                    setForm={setNewSiteForm}
                    onSubmit={handleSubmitCreateSite}
                    onClose={() => setCreatingNewSite(false)}
                />
            )}

            {/* MACRO-LAYOUT PROPORCIÓN ÁUREA: 61.8% FICHA / TABLA + 38.2% DRAWER CONTEXTUAL */}
            <div className="phi-elastic-grid items-start">
                <div className="space-y-fib-21 min-w-0">
                    <FaenasListPanel
                        projects={projects}
                        selectedProjectId={selectedProjectId}
                        loading={loadingList}
                        onSelectProject={setSelectedProjectId}
                    />

                    {loadingDetail && (
                        <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.title')} />
                    )}

                    {detail && !loadingDetail && (
                        <div className="space-y-fib-21">
                            <nav
                                aria-label={t('b2b_faenas.title')}
                                className="flex flex-wrap border-b border-[#E2E8F0] dark:border-[#12151C]"
                            >
                                {(
                                    [
                                        { id: 'OVERVIEW', label: t('b2b_faenas.tab_overview') },
                                        { id: 'TENURES', label: t('b2b_faenas.tab_tenures') },
                                        { id: 'SERNAGEOMIN', label: t('b2b_faenas.tab_sernageomin') },
                                        { id: 'ENAMI', label: t('b2b_faenas.tab_enami') },
                                        { id: 'MANAGER', label: t('b2b_faenas.tab_manager') },
                                    ] as const
                                ).map((tab) => (
                                    <button
                                        key={tab.id}
                                        type="button"
                                        onClick={() => setActiveTab(tab.id)}
                                        className={cn(
                                            'min-h-[48px] px-fib-13 py-fib-8 font-mono text-microcopy uppercase border-b-2 bg-transparent cursor-pointer rounded-none shadow-none transition-colors',
                                            activeTab === tab.id
                                                ? 'border-[#C68346] text-[#0F172A] dark:text-[#F3F4F6] font-bold'
                                                : 'border-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                        )}
                                    >
                                        {tab.label}
                                    </button>
                                ))}
                            </nav>

                            {activeTab === 'OVERVIEW' && (
                                <FaenaOverviewTab
                                    project={detail.project}
                                    isEditing={editingGeneral}
                                    onToggleEdit={() => setEditingGeneral((v) => !v)}
                                    form={generalForm}
                                    setForm={setGeneralForm}
                                    onSubmit={handleSubmitGeneralUpdate}
                                />
                            )}

                            {activeTab === 'TENURES' && (
                                <FaenaTenuresTab
                                    project={detail.project}
                                    tenures={detail.tenures}
                                    accountTaxId={accountTaxId}
                                    addingTenure={addingTenure}
                                    onToggleAdd={() => setAddingTenure((v) => !v)}
                                    form={tenureForm}
                                    setForm={setTenureForm}
                                    isThirdParty={tenureIsThirdParty}
                                    onSubmit={handleSubmitTenure}
                                />
                            )}

                            {activeTab === 'SERNAGEOMIN' && (
                                <FaenaSernageominTab
                                    project={detail.project}
                                    isEditing={editingSernageomin}
                                    onToggleEdit={() => setEditingSernageomin((v) => !v)}
                                    form={sernageominForm}
                                    setForm={setSernageominForm}
                                    onSubmit={handleSubmitSernageominUpdate}
                                />
                            )}

                            {activeTab === 'ENAMI' && (
                                <FaenaEnamiTab
                                    project={detail.project}
                                    enamiReport={enamiReport}
                                    digests={detail.digests}
                                    isEditing={editingEnami}
                                    onToggleEdit={() => setEditingEnami((v) => !v)}
                                    form={enamiForm}
                                    setForm={setEnamiForm}
                                    onSubmit={handleSubmitEnamiUpdate}
                                />
                            )}

                            {activeTab === 'MANAGER' && (
                                <FaenaManagerTab
                                    project={detail.project}
                                    members={members}
                                    memberLabelByUid={memberLabelByUid}
                                    isEditing={editingManager}
                                    onToggleEdit={() => setEditingManager((v) => !v)}
                                    form={managerForm}
                                    setForm={setManagerForm}
                                    onSubmit={handleSubmitAssignManager}
                                />
                            )}
                        </div>
                    )}
                </div>

                {/* ÁREA MENOR (38.2%): DRAWER CONTEXTUAL CAS PDF DINÁMICO + ALERTAS */}
                <aside className="space-y-fib-21 min-w-0">
                    {selectedProjectId && (
                        <DynamicContractDigestPanel
                            projectId={selectedProjectId}
                            accountId={accountId}
                            onCommitted={async () => {
                                await Promise.all([
                                    loadProjectDetail(selectedProjectId),
                                    loadProjectsAndAlerts(),
                                ]);
                            }}
                        />
                    )}

                    <FaenaAlertsPanel alerts={projectAlerts} />
                </aside>
            </div>

            <AdminStepUpOtpModal
                open={Boolean(pendingStepUp)}
                accountId={accountId}
                actionType={pendingStepUp?.actionType || 'OTHER'}
                payloadForHash={pendingStepUp?.payloadForHash || {}}
                title={pendingStepUp?.title}
                description={pendingStepUp?.description}
                loading={executingStepUp}
                onConfirmed={handleStepUpConfirmed}
                onCancel={() => setPendingStepUp(null)}
            />
        </div>
    );
};

export default FaenasPage;
