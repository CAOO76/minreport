import React, { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import { cn } from '../../utils/cn';
import M3LinearProgress from '../../components/common/M3LinearProgress';
import type { HitlComparisonDiffItem } from '../../components/common/HitlDiffList';
import AdminStepUpOtpModal, {
    type AdminStepUpOtpConfirmResult,
} from '../../components/b2b/AdminStepUpOtpModal';
import TopologyUpgradeDrawer from '../../components/b2b/faenas/TopologyUpgradeDrawer';
import FaenasListPanel from '../../components/b2b/faenas/FaenasListPanel';
import FaenaOverviewTab from '../../components/b2b/faenas/FaenaOverviewTab';
import FaenaDominioTab from '../../components/b2b/faenas/FaenaDominioTab';
import FaenaPatenteTab from '../../components/b2b/faenas/FaenaPatenteTab';
import FaenaTipoUsoTab from '../../components/b2b/faenas/FaenaTipoUsoTab';
import FaenaInstrumentoTab from '../../components/b2b/faenas/FaenaInstrumentoTab';
import {
    extractCoordsFromProject,
    extractUtmFromProject,
    FAENAS_FLAT_ICON_BTN,
    formatClpAmount,
    formatTgrInscriptionRef,
    hasProjectLocation,
    resolveInstrumentCategory,
    resolveTgrDocumentSubtype,
    resolveTgrPaidYearsFromRaw,
    type FaenaTab,
    type GeneralFormState,
    type PendingStepUpAction,
} from '../../components/b2b/faenas/faenasFormTypes';
import { StaffService, type B2BMemberRecord } from '../../services/StaffService';
import {
    b2bProjectsService,
    evaluateCorporateEmailClient,
    type MiningProjectDetailResponse,
} from '../../services/b2bProjectsService';
import type {
    ComplianceAlert,
    MiningDocumentCategory,
    MiningProjectProfile,
    MiningTenure,
    OperationalTopology,
} from '../../contracts/mining-projects.contracts';

const FaenaRegistrationModalLazy = React.lazy(
    () => import('../../components/b2b/faenas/FaenaRegistrationModal')
);
const FaenaLocationTabLazy = React.lazy(
    () => import('../../components/b2b/faenas/FaenaLocationTab')
);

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
    const [alerts, setAlerts] = useState<ComplianceAlert[]>([]);
    const [members, setMembers] = useState<B2BMemberRecord[]>([]);

    const [loadingList, setLoadingList] = useState(true);
    const [loadingDetail, setLoadingDetail] = useState(false);
    const [uploadingDocKind, setUploadingDocKind] = useState<
        'CDV' | 'PATENTE_TGR' | 'CONTRATO_TERCERO' | 'INSTRUMENTO' | null
    >(null);
    const [activeTab, setActiveTab] = useState<FaenaTab>('OVERVIEW');
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

    const [registrationModalOpen, setRegistrationModalOpen] = useState(false);
    const [showTopologyUpgrade, setShowTopologyUpgrade] = useState(false);
    const [upgradeManagerUid, setUpgradeManagerUid] = useState('');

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

    const [pendingStepUp, setPendingStepUp] = useState<PendingStepUpAction | null>(null);
    const [executingStepUp, setExecutingStepUp] = useState(false);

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
                return;
            }
            setLoadingDetail(true);
            setErrorMsg(null);
            try {
                const det = await b2bProjectsService.getProjectDetail(pid, accountId);
                setDetail(det);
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
            setActiveTab('OVERVIEW');
            void loadProjectDetail(selectedProjectId);
        } else {
            setDetail(null);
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
            setRegistrationModalOpen(false);
            return;
        }
        setShowTopologyUpgrade(false);
        setRegistrationModalOpen(true);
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
                setNoticeMsg(t('b2b_topology.upgrade_success'));
                await loadProjectsAndAlerts();
                setRegistrationModalOpen(true);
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

    // Renovación/carga PDF contextual con diff HITL 1-a-1 y auto-resolución síncrona de alertas
    const handleContextualPdfUpload = async (
        kind: 'CDV' | 'PATENTE_TGR' | 'CONTRATO_TERCERO' | 'INSTRUMENTO',
        file: File,
        targetTenure?: MiningTenure | null
    ) => {
        if (!selectedProjectId || !detail?.project) return;
        setErrorMsg(null);
        setNoticeMsg(null);
        setUploadingDocKind(kind);

        try {
            const accessTier: 'CONTRACTUAL_PRIVATE' | 'PROJECT_SCOPED' =
                kind === 'CONTRATO_TERCERO' ? 'CONTRACTUAL_PRIVATE' : 'PROJECT_SCOPED';
            const uploaded = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                accountId,
                projectId: selectedProjectId,
                accessTier,
            });

            const currentInstCat = resolveInstrumentCategory(detail.project);
            const previewKind =
                kind === 'CDV'
                    ? 'CDV'
                    : kind === 'PATENTE_TGR'
                      ? 'PATENTE_TGR'
                      : kind === 'CONTRATO_TERCERO'
                        ? 'CONTRATO_TERCERO'
                        : currentInstCat === 'DECLARACION_MINERA'
                          ? 'DECLARACION_MINERA'
                          : 'PEC';

            const preview = await b2bProjectsService.extractDocumentPreview(
                {
                    casSha256: uploaded.sha256,
                    documentKind: previewKind,
                    originalFilename: uploaded.filename,
                    originalBytes: uploaded.originalBytes,
                    optimizedBytes: uploaded.optimizedBytes,
                    savingsPct: uploaded.savingsPct,
                    projectNameDraft: detail.project.projectName,
                    harvestVisuals: kind === 'INSTRUMENTO',
                },
                accountId
            );

            const ext = preview.extraction;
            const facts = [
                ...(ext.instrumentDigest?.criticalFacts ||
                    ext.criticalFacts ||
                    ext.digest?.criticalFacts ||
                    ext.additionalFacts ||
                    []),
                ...(ext.privateEconomicFacts || []),
            ];
            const deadlines =
                ext.instrumentDigest?.extractedDeadlines ||
                ext.extractedDeadlines ||
                ext.digest?.extractedDeadlines ||
                [];

            const diffItems: HitlComparisonDiffItem[] = [];
            if (kind === 'CDV' && ext.structuredProposal?.tenure) {
                const rawT = ext.structuredProposal.tenure;
                const pairs: Array<[string, string, unknown]> = [
                    [
                        t('b2b_faenas.tenure_cdv_date'),
                        targetTenure?.cdvIssueDate?.slice(0, 10) || '—',
                        rawT.cdvIssueDate,
                    ],
                    [
                        t('b2b_faenas.tenure_owner_name'),
                        targetTenure?.registeredOwnerName || '—',
                        rawT.registeredOwnerName,
                    ],
                    [
                        t('b2b_faenas.tenure_rol'),
                        targetTenure?.rolNacionalMinero || '—',
                        rawT.rolNacionalMinero,
                    ],
                ];
                pairs.forEach(([label, current, suggested], idx) => {
                    if (suggested) {
                        diffItems.push({
                            id: `cdv_field_${idx}`,
                            field: label,
                            current,
                            suggested: String(suggested),
                        });
                    }
                });
            }

            if (kind === 'PATENTE_TGR' && ext.structuredProposal?.tgrPatent) {
                const rawP = ext.structuredProposal.tgrPatent;
                const subtype = resolveTgrDocumentSubtype(rawP);
                const newYearsList = resolveTgrPaidYearsFromRaw(rawP);
                const newYears = newYearsList.length > 0 ? newYearsList.join(', ') : null;

                let pairs: Array<[string, string, unknown]> = [];
                if (subtype === 'COMPROBANTE_TRANSACCION') {
                    const prevYear = targetTenure?.tgrReceiptPaidYear
                        ? String(targetTenure.tgrReceiptPaidYear)
                        : '—';
                    pairs = [
                        [
                            t('b2b_faenas.patent_payer_rut'),
                            targetTenure?.tgrReceiptPayerTaxId || targetTenure?.tgrPayerTaxId || '—',
                            rawP.ownerTaxId,
                        ],
                        [
                            t('b2b_faenas.patent_folio'),
                            targetTenure?.tgrReceiptFolio || targetTenure?.tgrPatentFolio || '—',
                            rawP.folioNumber,
                        ],
                        [t('b2b_faenas.patent_paid_years'), prevYear, newYears],
                        [
                            t('b2b_faenas.patent_payment_date'),
                            targetTenure?.tgrReceiptPaymentDate?.slice(0, 10) ||
                                targetTenure?.tgrPatentPaymentDate?.slice(0, 10) ||
                                '—',
                            rawP.paymentDate,
                        ],
                        [
                            t('b2b_faenas.patent_total_paid_clp'),
                            formatClpAmount(
                                targetTenure?.tgrReceiptTotalPaidClp ??
                                    targetTenure?.tgrTotalPagadoClp
                            ) || '—',
                            formatClpAmount(rawP.totalPagadoClp),
                        ],
                        [
                            t('b2b_faenas.patent_bank_institution'),
                            targetTenure?.tgrReceiptBankInstitution || '—',
                            rawP.bankInstitution,
                        ],
                        [
                            t('b2b_faenas.patent_transaction_id'),
                            targetTenure?.tgrReceiptTransactionId || '—',
                            rawP.transactionId,
                        ],
                    ];
                } else {
                    const prevYears = Array.isArray(targetTenure?.tgrPatentPaidYears)
                        ? targetTenure.tgrPatentPaidYears
                        : [];
                    const prevLatest = prevYears.length > 0 ? String(Math.max(...prevYears)) : '—';
                    const prevInsc = targetTenure
                        ? formatTgrInscriptionRef({
                              registroTipo: targetTenure.tgrRegistroTipo,
                              fojas: targetTenure.tgrFojas,
                              numero: targetTenure.tgrNumero,
                              anio: targetTenure.tgrAnio,
                              conservadorComuna: targetTenure.tgrConservadorComuna,
                          }) || '—'
                        : '—';
                    const newInsc = formatTgrInscriptionRef({
                        registroTipo: rawP.registroTipo,
                        fojas: rawP.fojas,
                        numero: rawP.numero,
                        anio: rawP.anio,
                        conservadorComuna: rawP.conservadorComuna,
                    });
                    pairs = [
                        [
                            t('b2b_faenas.tenure_rol'),
                            targetTenure?.rolNacionalMinero || '—',
                            rawP.rolNacionalMinero,
                        ],
                        [t('b2b_faenas.patent_paid_years'), prevLatest, newYears],
                        [
                            t('b2b_faenas.tenure_surface'),
                            typeof targetTenure?.surfaceHa === 'number'
                                ? `${targetTenure.surfaceHa} ha`
                                : '—',
                            typeof rawP.surfaceHa === 'number' ? `${rawP.surfaceHa} ha` : rawP.surfaceHa,
                        ],
                        [t('b2b_faenas.patent_inscription_tgr'), prevInsc, newInsc],
                        [
                            t('b2b_faenas.patent_folio'),
                            targetTenure?.tgrPatentFolio || '—',
                            rawP.folioNumber,
                        ],
                        [
                            t('b2b_faenas.patent_payment_date'),
                            targetTenure?.tgrPatentPaymentDate?.slice(0, 10) || '—',
                            rawP.paymentDate,
                        ],
                        [
                            t('b2b_faenas.patent_total_paid'),
                            formatClpAmount(targetTenure?.tgrTotalPagadoClp) || '—',
                            formatClpAmount(rawP.totalPagadoClp),
                        ],
                        [
                            t('b2b_faenas.patent_tasa_rebaja'),
                            targetTenure?.tgrTasaAnual || '—',
                            rawP.tasaAnual,
                        ],
                        [
                            t('b2b_faenas.patent_sancion_art149'),
                            formatClpAmount(targetTenure?.tgrSancionArt149Clp) || '—',
                            formatClpAmount(rawP.sancionArt149Clp),
                        ],
                        [
                            t('b2b_faenas.patent_cert_number'),
                            targetTenure?.tgrCertificateNumber || '—',
                            rawP.certificateNumber,
                        ],
                        [
                            t('b2b_faenas.patent_commune_region'),
                            targetTenure?.tgrPatentCommune || '—',
                            rawP.commune,
                        ],
                    ];
                }
                pairs.forEach(([label, current, suggested], idx) => {
                    if (suggested !== undefined && suggested !== null && String(suggested).trim()) {
                        diffItems.push({
                            id: `tgr_field_${idx}`,
                            field: label,
                            current,
                            suggested: String(suggested),
                        });
                    }
                });
            }

            facts.forEach((f, idx) => {
                diffItems.push({
                    id: f.factId || `fact_${idx}`,
                    field: `${f.section} · ${f.label}`,
                    current: '—',
                    suggested: `${f.value}${f.unit ? ` ${f.unit}` : ''}`,
                    sourcePage: f.sourcePage,
                    confidence: f.confidence,
                    severity: f.severity,
                });
            });

            deadlines.forEach((d, idx) => {
                diffItems.push({
                    id: d.deadlineId || `dl_${idx}`,
                    field: `HITO · ${d.label}`,
                    current: '—',
                    suggested: `${d.dueDate.slice(0, 10)} (${d.consequence})`,
                    sourcePage: d.sourcePage,
                    severity: 'ATTENTION',
                });
            });

            const documentCategory: MiningDocumentCategory =
                kind === 'CDV'
                    ? 'CDV'
                    : kind === 'PATENTE_TGR'
                      ? 'PATENTE_TGR'
                      : kind === 'CONTRATO_TERCERO'
                        ? 'CONTRATO_TERCERO'
                        : previewKind === 'DECLARACION_MINERA'
                          ? 'RES_SERNAGEOMIN_DM'
                          : 'RES_SERNAGEOMIN_PM';

            const normalizedTgrPatch =
                kind === 'PATENTE_TGR' && ext.structuredProposal?.tgrPatent
                    ? {
                          tgrPatent: {
                              ...ext.structuredProposal.tgrPatent,
                              documentSubtype: resolveTgrDocumentSubtype(
                                  ext.structuredProposal.tgrPatent
                              ),
                          },
                      }
                    : {};

            const structuredPatch: Record<string, unknown> = {
                ...(ext.structuredProposal || {}),
                ...normalizedTgrPatch,
                ...(ext.instrumentDigest ? { instrumentDigest: ext.instrumentDigest } : {}),
                ...(preview.extractedMedia.length > 0
                    ? { extractedMedia: preview.extractedMedia }
                    : {}),
                ...(targetTenure?.tenureId
                    ? { tenureId: targetTenure.tenureId, targetTenureId: targetTenure.tenureId }
                    : {}),
            };

            const baseCommitPayload = {
                documentCategory,
                accessTier,
                casSha256: uploaded.sha256,
                originalFilename: uploaded.filename,
                originalBytes: uploaded.originalBytes,
                optimizedBytes: uploaded.optimizedBytes,
                savingsPct: uploaded.savingsPct,
                approvedFacts: facts,
                approvedDeadlines: deadlines,
                approvedStructuredPatch: structuredPatch,
            };

            setPendingStepUp({
                actionType: 'DOCUMENT_COMMIT_HITL',
                title:
                    kind === 'CDV'
                        ? t('b2b_faenas.btn_renew_cdv')
                        : kind === 'PATENTE_TGR'
                          ? t('b2b_faenas.btn_upload_tgr')
                          : kind === 'CONTRATO_TERCERO'
                            ? t('b2b_faenas.btn_upload_third_party')
                            : t('b2b_faenas.btn_upload_instrument'),
                description: uploaded.filename,
                payloadForHash: baseCommitPayload,
                comparisonDiff: diffItems.length > 0 ? diffItems : undefined,
                granularSelection: diffItems.length > 0,
                execute: async (res) => {
                    const approvedMap = res.approvedMap;
                    const finalFacts = approvedMap
                        ? facts.filter((f, idx) => {
                              const k = f.factId || `fact_${idx}`;
                              return approvedMap[k] !== false;
                          })
                        : facts;
                    const finalDeadlines = approvedMap
                        ? deadlines.filter((d, idx) => {
                              const k = d.deadlineId || `dl_${idx}`;
                              return approvedMap[k] !== false;
                          })
                        : deadlines;

                    await b2bProjectsService.commitDocumentHitl(
                        selectedProjectId,
                        {
                            ...baseCommitPayload,
                            approvedFacts: finalFacts,
                            approvedDeadlines: finalDeadlines,
                            confirmationKeyword: 'ACTUALIZAR',
                            stepUpProof: res.stepUpProof,
                        },
                        accountId
                    );
                    setNoticeMsg(t('b2b_faenas.saved_ok'));
                    await Promise.all([
                        loadProjectsAndAlerts(),
                        loadProjectDetail(selectedProjectId),
                    ]);
                },
            });
        } catch (err: any) {
            setErrorMsg(err?.message || t('b2b_digest.err_extract'));
        } finally {
            setUploadingDocKind(null);
        }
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
            throw err;
        } finally {
            setExecutingStepUp(false);
        }
    };

    const projectAlerts = useMemo(() => {
        if (!selectedProjectId) return [];
        if (detail?.alerts && detail.alerts.length > 0) return detail.alerts;
        return alerts.filter((a) => a.projectId === selectedProjectId);
    }, [alerts, detail?.alerts, selectedProjectId]);

    if (!currentAccount) return null;

    // VISTA 1: LISTADO DE FAENAS (Idéntico a AssetList.tsx — sin apilar detalle ni aside)
    if (!selectedProjectId) {
        return (
            <div className="max-w-7xl mx-auto py-fib-21 px-fib-13 sm:px-fib-21 space-y-fib-21 font-sans select-none bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6]">
                {errorMsg && (
                    <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]">
                        {errorMsg}
                    </div>
                )}

                {noticeMsg && (
                    <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#00AEEF] font-mono text-data-dense text-[#00AEEF] flex items-center justify-between gap-fib-8">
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

                <FaenasListPanel
                    projects={projects}
                    alerts={alerts}
                    loading={loadingList}
                    onSelectProject={(pid) => {
                        setErrorMsg(null);
                        setNoticeMsg(null);
                        setSelectedProjectId(pid);
                    }}
                    onRequestNewSite={handleRequestNewSite}
                />

                {registrationModalOpen && (
                    <Suspense
                        fallback={
                            <div className="fixed inset-0 z-[100] bg-black/70 flex items-center justify-center p-fib-21">
                                <div className="w-full max-w-md bg-[#FFFFFF] dark:bg-[#000000] p-fib-21 rounded-none">
                                    <M3LinearProgress
                                        indeterminate
                                        ariaLabel={t('b2b_faenas.btn_new_site')}
                                    />
                                </div>
                            </div>
                        }
                    >
                        <FaenaRegistrationModalLazy
                            open={registrationModalOpen}
                            accountId={accountId}
                            accountName={currentAccount.name}
                            accountTaxId={accountTaxId}
                            onCancel={() => setRegistrationModalOpen(false)}
                            onCreated={async (createdProjectId) => {
                                setRegistrationModalOpen(false);
                                setNoticeMsg(t('b2b_faenas.saved_ok'));
                                await loadProjectsAndAlerts();
                                setSelectedProjectId(createdProjectId);
                            }}
                        />
                    </Suspense>
                )}

                <AdminStepUpOtpModal
                    open={Boolean(pendingStepUp)}
                    accountId={accountId}
                    actionType={pendingStepUp?.actionType || 'OTHER'}
                    title={pendingStepUp?.title}
                    description={pendingStepUp?.description}
                    payloadForHash={pendingStepUp?.payloadForHash}
                    comparisonDiff={pendingStepUp?.comparisonDiff}
                    granularSelection={pendingStepUp?.granularSelection}
                    loading={executingStepUp}
                    onConfirmed={handleStepUpConfirmed}
                    onCancel={() => {
                        if (!executingStepUp) setPendingStepUp(null);
                    }}
                />
            </div>
        );
    }

    // VISTA 2: DETALLE DE FAENA (Cabecera única con arrow_back + 5 pestañas base + 6ª condicional UBICACIÓN)
    const project =
        detail?.project || projects.find((p) => p.projectId === selectedProjectId) || null;
    const instrumentCat = project ? resolveInstrumentCategory(project) : 'PROYECTO';
    const showLocationTab = project ? hasProjectLocation(project) : false;
    const openCriticalCount = projectAlerts.filter(
        (a) => a.status !== 'RESOLVED' && a.severity === 'CRITICAL'
    ).length;

    const tabs: Array<{ id: FaenaTab; label: string }> = [
        { id: 'OVERVIEW', label: t('b2b_faenas.tab_overview') },
        { id: 'DOMINIO', label: t('b2b_faenas.tab_dominio') },
        { id: 'PATENTE', label: t('b2b_faenas.tab_patente') },
        { id: 'TIPO_USO', label: t('b2b_faenas.tab_tipo_uso') },
        { id: 'INSTRUMENTO', label: t(`b2b_faenas.tab_instrumento_${instrumentCat}`) },
    ];
    if (showLocationTab) {
        tabs.push({ id: 'UBICACION', label: t('b2b_faenas.tab_ubicacion') });
    }

    const subtitleParts = project
        ? [
              'CL',
              [project.commune, project.region].filter(Boolean).join(', ') || null,
              project.ownershipSummary?.label || null,
              t(`b2b_faenas.tab_instrumento_${instrumentCat}`),
              project.effectiveLegalExpiryDate
                  ? `${t('b2b_faenas.legal_expiry_prefix')} ${project.effectiveLegalExpiryDate.slice(0, 10)}`
                  : null,
          ].filter(Boolean)
        : [];

    return (
        <div className="max-w-7xl mx-auto py-fib-21 px-fib-13 sm:px-fib-21 space-y-fib-21 font-sans select-none bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6]">
            {/* Cabecera Única con arrow_back */}
            <header className="pb-fib-13 border-b border-[#E2E8F0] dark:border-[#12151C] flex items-center justify-between gap-fib-13">
                <div className="flex items-center gap-fib-13 min-w-0">
                    <button
                        type="button"
                        onClick={() => {
                            setSelectedProjectId('');
                            setEditingGeneral(false);
                            setErrorMsg(null);
                            setNoticeMsg(null);
                        }}
                        title={t('b2b_faenas.back_to_list')}
                        aria-label={t('b2b_faenas.back_to_list')}
                        className={FAENAS_FLAT_ICON_BTN}
                    >
                        <span className="material-symbols-outlined text-[20px]">arrow_back</span>
                    </button>
                    <div className="min-w-0">
                        <h1 className="text-h1-header font-semibold text-[#0F172A] dark:text-[#F3F4F6] truncate">
                            {project?.projectName || '—'}
                        </h1>
                        {subtitleParts.length > 0 && (
                            <p className="font-mono text-microcopy tabular-nums text-[#475569] dark:text-[#8A93A6] truncate">
                                {subtitleParts.join(' · ')}
                            </p>
                        )}
                    </div>
                </div>

                {openCriticalCount > 0 && (
                    <span className="inline-flex items-center gap-[4px] font-mono text-microcopy font-bold uppercase tabular-nums text-[#C68346] shrink-0">
                        <span className="material-symbols-outlined text-[16px]">warning</span>
                        <span>
                            {t('b2b_faenas.alerts_critical_short', { count: openCriticalCount })}
                        </span>
                    </span>
                )}
            </header>

            {errorMsg && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#C68346] font-mono text-data-dense text-[#C68346]">
                    {errorMsg}
                </div>
            )}

            {noticeMsg && (
                <div className="pl-fib-13 py-fib-8 border-l-[3px] border-l-[#00AEEF] font-mono text-data-dense text-[#00AEEF] flex items-center justify-between gap-fib-8">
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

            {loadingDetail && <M3LinearProgress indeterminate ariaLabel={t('b2b_faenas.title')} />}

            {project && !loadingDetail && (
                <div className="space-y-fib-21">
                    <nav
                        aria-label={project.projectName}
                        className="flex items-center overflow-x-auto border-b border-[#E2E8F0] dark:border-[#12151C]"
                    >
                        {tabs.map((tab) => (
                            <button
                                key={tab.id}
                                type="button"
                                onClick={() => setActiveTab(tab.id)}
                                className={cn(
                                    'min-h-[48px] px-fib-13 py-fib-8 font-mono text-microcopy uppercase whitespace-nowrap border-0 border-b-2 bg-transparent cursor-pointer rounded-none shadow-none transition-colors',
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
                            project={project}
                            tenures={detail?.tenures || []}
                            alerts={projectAlerts}
                            isEditing={editingGeneral}
                            onToggleEdit={() => setEditingGeneral((v) => !v)}
                            onNavigateTab={(tab) => setActiveTab(tab)}
                            form={generalForm}
                            setForm={setGeneralForm}
                            onSubmit={handleSubmitGeneralUpdate}
                        />
                    )}

                    {activeTab === 'DOMINIO' && (
                        <FaenaDominioTab
                            project={project}
                            accountId={accountId}
                            tenures={detail?.tenures || []}
                            legalDocuments={detail?.legalDocuments || []}
                            renewing={uploadingDocKind === 'CDV'}
                            onRenewCdvPdf={(file, tenure) =>
                                handleContextualPdfUpload('CDV', file, tenure)
                            }
                        />
                    )}

                    {activeTab === 'PATENTE' && (
                        <FaenaPatenteTab
                            project={project}
                            accountId={accountId}
                            tenures={detail?.tenures || []}
                            legalDocuments={detail?.legalDocuments || []}
                            uploading={uploadingDocKind === 'PATENTE_TGR'}
                            onUploadTgrPatentPdf={(file, tenure) =>
                                handleContextualPdfUpload('PATENTE_TGR', file, tenure)
                            }
                        />
                    )}

                    {activeTab === 'TIPO_USO' && (
                        <FaenaTipoUsoTab
                            project={project}
                            accountId={accountId}
                            accountName={currentAccount.name}
                            accountTaxId={accountTaxId}
                            tenures={detail?.tenures || []}
                            digests={detail?.digests || []}
                            legalDocuments={detail?.legalDocuments || []}
                            uploading={uploadingDocKind === 'CONTRATO_TERCERO'}
                            onUploadThirdPartyPdf={(file, tenure) =>
                                handleContextualPdfUpload('CONTRATO_TERCERO', file, tenure)
                            }
                        />
                    )}

                    {activeTab === 'INSTRUMENTO' && (
                        <FaenaInstrumentoTab
                            project={project}
                            accountId={accountId}
                            legalDocuments={detail?.legalDocuments || []}
                            uploading={uploadingDocKind === 'INSTRUMENTO'}
                            onUploadInstrumentPdf={(file) =>
                                handleContextualPdfUpload('INSTRUMENTO', file)
                            }
                        />
                    )}

                    {activeTab === 'UBICACION' && showLocationTab && (
                        <Suspense
                            fallback={
                                <M3LinearProgress
                                    indeterminate
                                    ariaLabel={t('b2b_faenas.tab_ubicacion')}
                                />
                            }
                        >
                            <FaenaLocationTabLazy
                                projectId={project.projectId}
                                projectName={project.projectName}
                                accountId={accountId}
                                coordinates={extractCoordsFromProject(project)}
                                utmCoordinate={extractUtmFromProject(project)}
                                region={project.region || null}
                                commune={project.commune || null}
                                readOnly={false}
                                onRequestRefreshProject={async () => {
                                    await Promise.all([
                                        loadProjectsAndAlerts(),
                                        loadProjectDetail(project.projectId),
                                    ]);
                                }}
                            />
                        </Suspense>
                    )}
                </div>
            )}

            <AdminStepUpOtpModal
                open={Boolean(pendingStepUp)}
                accountId={accountId}
                actionType={pendingStepUp?.actionType || 'OTHER'}
                title={pendingStepUp?.title}
                description={pendingStepUp?.description}
                payloadForHash={pendingStepUp?.payloadForHash}
                comparisonDiff={pendingStepUp?.comparisonDiff}
                granularSelection={pendingStepUp?.granularSelection}
                loading={executingStepUp}
                onConfirmed={handleStepUpConfirmed}
                onCancel={() => {
                    if (!executingStepUp) setPendingStepUp(null);
                }}
            />
        </div>
    );
};

export default FaenasPage;
