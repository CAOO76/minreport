import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import { useMinReportSession } from '../../context/MinReportSessionContext';
import { auth } from '../../config/firebase';
import { isPasskeySupported, registerPasskey } from '../../services/passkeyService';
import siiActivities from '../../data/sii_activities.json';
import {
    type CanonicalGeoFix,
    type GeoResolvedCandidate,
} from '../../contracts/geo.contracts';
import {
    TenantLogoDescriptorSchema,
    type TenantLogoDescriptor,
} from '../../contracts/media.contracts';
import { geoCaptureService } from '../../core/geo/GeoCaptureService';
import { mediaDigestorClient } from '../../core/media/MediaDigestorClient';
import AdminStepUpOtpModal, {
    type AdminStepUpOtpConfirmResult,
} from '../../components/b2b/AdminStepUpOtpModal';
import {
    b2bProjectsService,
    evaluateCorporateEmailClient,
    type LegalPdfCasUploadResult,
} from '../../services/b2bProjectsService';
import {
    CorporateKycLevel1Schema,
    UpdateB2BAccountProfilePayloadSchema,
    type CorporateKycLevel1,
} from '../../contracts/mining-projects.contracts';
import {
    buildEmpresaFormFromAccount,
    parseAccountCorporateLogo,
    parseAccountGeoFix,
    parseAccountLegacyLogoUrl,
    resolveDisplayLogoUrl,
    type EmpresaProfileFormState,
    type KycFormState,
} from '../../components/b2b/empresa/empresaTypes';
import EmpresaHeader from '../../components/b2b/empresa/EmpresaHeader';
import EmpresaReadReport from '../../components/b2b/empresa/EmpresaReadReport';
import EmpresaKycSection, {
    type KycAiProposalItem,
} from '../../components/b2b/empresa/EmpresaKycSection';
import EmpresaEditForm from '../../components/b2b/empresa/EmpresaEditForm';

const ProfilePayloadForHashSchema = UpdateB2BAccountProfilePayloadSchema.omit({
    confirmationKeyword: true,
    stepUpProof: true,
});

function resolveKycFormKeyFromPath(rawPath?: string): keyof KycFormState | undefined {
    const clean = String(rawPath || '').trim().replace(/^kyc\./i, '');
    switch (clean) {
        case 'repFullName':
        case 'legalRepresentative.fullName':
            return 'repFullName';
        case 'repTaxId':
        case 'legalRepresentative.taxId':
            return 'repTaxId';
        case 'powerRegistryType':
        case 'legalRepresentative.powerRegistryType':
            return 'powerRegistryType';
        case 'cveOrFolio':
        case 'legalRepresentative.cveOrFolio':
            return 'cveOrFolio';
        case 'powerIssueDate':
        case 'legalRepresentative.powerIssueDate':
            return 'powerIssueDate';
        case 'commercialContact.fullName':
        case 'contactFullName':
            return 'contactFullName';
        case 'commercialContact.corporateEmail':
        case 'contactEmail':
            return 'contactEmail';
        case 'commercialContact.phoneE164':
        case 'contactPhone':
            return 'contactPhone';
        case 'commercialContact.jobTitle':
        case 'contactJobTitle':
            return 'contactJobTitle';
        default:
            return undefined;
    }
}

export const EmpresaPage: React.FC = () => {
    const { t } = useTranslation();
    const { user, profile, currentAccount } = useAuth();
    const { session } = useMinReportSession();
    const isEduSandbox = Boolean(session?.isEduSandbox);
    const membership = profile?.memberships?.find((m: any) => m.accountId === currentAccount?.id);
    const membershipRole = String(membership?.role || '').toUpperCase();
    const effectiveRole = String(session?.role || membershipRole || '').toUpperCase();
    const isLegacyBillingOnly =
        membershipRole === 'BILLING_ONLY' || membershipRole === 'SUBSCRIPTION_ADMIN';
    const canEditEmpresa = Boolean(
        !isEduSandbox &&
            (session?.isDevRoot ||
                session?.isSuperAdmin ||
                (currentAccount && user && currentAccount.ownerId === user.uid) ||
                (!isLegacyBillingOnly &&
                    (effectiveRole === 'OWNER' ||
                        effectiveRole === 'ADMIN' ||
                        membershipRole === 'OWNER' ||
                        membershipRole === 'ADMIN')))
    );

    const [editing, setEditing] = useState(false);
    const [enrollingPasskey, setEnrollingPasskey] = useState(false);
    const [saving, setSaving] = useState(false);
    const [saveSuccess, setSaveSuccess] = useState(false);
    const [saveError, setSaveError] = useState<string | null>(null);
    const [stampStatus, setStampStatus] = useState<string | null>(null);
    const [profileStepUpOpen, setProfileStepUpOpen] = useState(false);

    const [searchTerm, setSearchTerm] = useState('');
    const [showDropdown, setShowDropdown] = useState(false);
    const dropdownRef = useRef<HTMLDivElement>(null);

    const [addressSearchTerm, setAddressSearchTerm] = useState('');
    const [showAddressDropdown, setShowAddressDropdown] = useState(false);
    const [addressPredictions, setAddressPredictions] = useState<GeoResolvedCandidate[]>([]);
    const [addressLoading, setAddressLoading] = useState(false);
    const addressDropdownRef = useRef<HTMLDivElement>(null);

    const [geoFix, setGeoFix] = useState<CanonicalGeoFix | null>(() =>
        parseAccountGeoFix(currentAccount)
    );
    const [capturingGps, setCapturingGps] = useState(false);
    const [geoNotice, setGeoNotice] = useState<string | null>(null);
    const [corporateLogo, setCorporateLogo] = useState<TenantLogoDescriptor | null>(() =>
        parseAccountCorporateLogo(currentAccount)
    );
    const [logoCleared, setLogoCleared] = useState(false);
    const [logoUploading, setLogoUploading] = useState(false);
    const [logoUploadError, setLogoUploadError] = useState<string | null>(null);

    const [form, setForm] = useState<EmpresaProfileFormState>(() =>
        buildEmpresaFormFromAccount(currentAccount)
    );

    const [kycData, setKycData] = useState<CorporateKycLevel1 | null>(null);
    const [kycLoading, setKycLoading] = useState(false);
    const [kycEditing, setKycEditing] = useState(false);
    const [kycUploadingDoc, setKycUploadingDoc] = useState<'SII' | 'POWER' | null>(null);
    const [kycSiiCasTrace, setKycSiiCasTrace] = useState<LegalPdfCasUploadResult | null>(null);
    const [kycPowerCasTrace, setKycPowerCasTrace] = useState<LegalPdfCasUploadResult | null>(null);
    const [kycError, setKycError] = useState<string | null>(null);
    const [kycSavedOk, setKycSavedOk] = useState(false);
    const [kycStepUpOpen, setKycStepUpOpen] = useState(false);
    const [kycSaving, setKycSaving] = useState(false);
    const [kycExtractingAi, setKycExtractingAi] = useState(false);
    const [kycAiProposals, setKycAiProposals] = useState<KycAiProposalItem[]>([]);
    const [kycAiModalOpen, setKycAiModalOpen] = useState(false);
    const [kycForm, setKycForm] = useState<KycFormState>({
        repFullName: '',
        repTaxId: '',
        powerRegistryType: 'RES',
        cveOrFolio: '',
        powerIssueDate: '',
        powerDocCasSha256: '',
        siiFolderCasSha256: '',
        contactFullName: '',
        contactEmail: '',
        contactPhone: '',
        contactJobTitle: '',
    });

    const fallbackCommercialContact = useMemo(() => {
        const accountEmail =
            form.emailComercial.trim() ||
            (currentAccount as any)?.emailComercial ||
            '';
        const accountPhone =
            form.telefonoPrincipal.trim() ||
            (currentAccount as any)?.telefonoPrincipal ||
            '';
        const ownerName =
            profile?.displayName ||
            (currentAccount as any)?.applicantName ||
            '';
        const ownerJob = (membership as any)?.jobTitle || '';
        return {
            fullName: String(ownerName || '').trim(),
            corporateEmail: String(accountEmail || '').trim(),
            phoneE164: String(accountPhone || '').trim(),
            jobTitle: String(ownerJob || '').trim(),
        };
    }, [
        currentAccount,
        form.emailComercial,
        form.telefonoPrincipal,
        membership,
        profile?.displayName,
    ]);

    const loadKycLevel1 = useCallback(async () => {
        if (!currentAccount?.id || isEduSandbox) return;
        setKycLoading(true);
        setKycError(null);
        try {
            const res = await b2bProjectsService.getAccountKyc(currentAccount.id);
            setKycData(res.kyc);
            setKycForm({
                repFullName: res.kyc?.legalRepresentative?.fullName || '',
                repTaxId: res.kyc?.legalRepresentative?.taxId || '',
                powerRegistryType: res.kyc?.legalRepresentative?.powerRegistryType || 'RES',
                cveOrFolio: res.kyc?.legalRepresentative?.cveOrFolio || '',
                powerIssueDate: res.kyc?.legalRepresentative?.powerIssueDate || '',
                powerDocCasSha256: res.kyc?.legalRepresentative?.powerDocCasSha256 || '',
                siiFolderCasSha256: res.kyc?.siiFolderCasSha256 || '',
                contactFullName:
                    res.kyc?.commercialContact?.fullName || fallbackCommercialContact.fullName,
                contactEmail:
                    res.kyc?.commercialContact?.corporateEmail ||
                    fallbackCommercialContact.corporateEmail,
                contactPhone:
                    res.kyc?.commercialContact?.phoneE164 || fallbackCommercialContact.phoneE164,
                contactJobTitle:
                    res.kyc?.commercialContact?.jobTitle || fallbackCommercialContact.jobTitle,
            });
        } catch {
            // KYC Nivel 1 aún no registrado o sin permisos contractuales
        } finally {
            setKycLoading(false);
        }
    }, [
        currentAccount?.id,
        fallbackCommercialContact.corporateEmail,
        fallbackCommercialContact.fullName,
        fallbackCommercialContact.jobTitle,
        fallbackCommercialContact.phoneE164,
        isEduSandbox,
    ]);

    useEffect(() => {
        void loadKycLevel1();
    }, [loadKycLevel1]);

    const handleKycPdfUpload = async (
        kind: 'SII' | 'POWER',
        e: React.ChangeEvent<HTMLInputElement>
    ) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || !currentAccount?.id) return;
        setKycError(null);
        setKycUploadingDoc(kind);
        try {
            const uploaded = await b2bProjectsService.digestAndUploadLegalPdf(file, {
                accountId: currentAccount.id,
                accessTier: 'CONTRACTUAL_PRIVATE',
            });
            if (kind === 'SII') {
                setKycSiiCasTrace(uploaded);
                setKycForm((p) => ({ ...p, siiFolderCasSha256: uploaded.sha256 }));
            } else {
                setKycPowerCasTrace(uploaded);
                setKycForm((p) => ({ ...p, powerDocCasSha256: uploaded.sha256 }));
            }

            setKycExtractingAi(true);
            try {
                const extracted = await b2bProjectsService.extractAccountKycDocument(
                    {
                        casSha256: uploaded.sha256,
                        originalFilename: uploaded.filename,
                        originalBytes: uploaded.originalBytes,
                        optimizedBytes: uploaded.optimizedBytes,
                        savingsPct: uploaded.savingsPct,
                        hintCategory: kind === 'SII' ? 'CARPETA_SII' : 'PODERES_RES_CBR',
                        accessTier: 'CONTRACTUAL_PRIVATE',
                    },
                    currentAccount.id
                );

                const pendingLabel = t('b2b_kyc.pending_value');
                const proposals: KycAiProposalItem[] = [];
                const seenKeys = new Set<string>();

                const structuredKyc = extracted.structuredProposal?.kyc;
                if (structuredKyc) {
                    const structuredEntries: Array<{
                        formKey: keyof KycFormState;
                        label: string;
                        suggested?: string;
                    }> = [
                        {
                            formKey: 'repFullName',
                            label: t('b2b_kyc.rep_name'),
                            suggested: structuredKyc.repFullName,
                        },
                        {
                            formKey: 'repTaxId',
                            label: t('b2b_kyc.rep_rut'),
                            suggested: structuredKyc.repTaxId,
                        },
                        {
                            formKey: 'powerRegistryType',
                            label: t('b2b_kyc.power_type'),
                            suggested: structuredKyc.powerRegistryType,
                        },
                        {
                            formKey: 'cveOrFolio',
                            label: t('b2b_kyc.cve_folio'),
                            suggested: structuredKyc.cveOrFolio,
                        },
                        {
                            formKey: 'powerIssueDate',
                            label: t('b2b_kyc.power_date'),
                            suggested: structuredKyc.powerIssueDate,
                        },
                    ];

                    for (const entry of structuredEntries) {
                        const suggestedVal = String(entry.suggested || '').trim();
                        if (!suggestedVal) continue;
                        const currentVal = String(kycForm[entry.formKey] || '').trim();
                        if (currentVal === suggestedVal) continue;
                        seenKeys.add(entry.formKey);
                        proposals.push({
                            id: `kyc.${entry.formKey}`,
                            formKey: entry.formKey,
                            field: entry.label,
                            current: currentVal || pendingLabel,
                            suggested: suggestedVal,
                        });
                    }
                }

                if (Array.isArray(extracted.proposedFields)) {
                    extracted.proposedFields.slice(0, 20).forEach((pf, idx) => {
                        const suggestedVal = String(pf.value || pf.suggested || '').trim();
                        if (!suggestedVal) return;
                        const mappedKey = resolveKycFormKeyFromPath(pf.fieldPath || pf.field);
                        if (mappedKey && seenKeys.has(mappedKey)) return;
                        if (mappedKey) seenKeys.add(mappedKey);

                        const currentVal = mappedKey
                            ? String(kycForm[mappedKey] || '').trim()
                            : '';
                        if (mappedKey && currentVal === suggestedVal) return;

                        proposals.push({
                            id: pf.fieldPath || `kyc_ai_${idx}`,
                            ...(mappedKey ? { formKey: mappedKey } : {}),
                            field:
                                pf.label ||
                                pf.fieldPath ||
                                pf.field ||
                                t('b2b_kyc.field_fallback', { index: idx + 1 }),
                            current: currentVal || pendingLabel,
                            suggested: suggestedVal,
                            sourcePage: pf.sourcePage,
                            confidence: pf.confidence,
                        });
                    });
                }

                setKycAiProposals(proposals);
                if (proposals.length > 0) {
                    setKycAiModalOpen(true);
                }
            } catch {
                // La carga CAS es válida incluso si el extractor IA no devuelve sugerencias
            } finally {
                setKycExtractingAi(false);
            }
        } catch (err: any) {
            setKycError(err?.message || t('b2b_kyc.err_save'));
        } finally {
            setKycUploadingDoc(null);
        }
    };

    const handleApplyAiApprovedMap = (approvedMap?: Record<string, boolean>) => {
        if (kycAiProposals.length > 0) {
            setKycForm((prev) => {
                const next = { ...prev };
                for (const item of kycAiProposals) {
                    const approved = approvedMap ? approvedMap[item.id] === true : true;
                    if (!approved || !item.formKey) continue;
                    if (item.formKey === 'powerRegistryType') {
                        const upper = item.suggested.trim().toUpperCase();
                        if (upper === 'RES' || upper === 'CBR') {
                            next.powerRegistryType = upper;
                        }
                    } else {
                        next[item.formKey] = item.suggested;
                    }
                }
                return next;
            });
        }
        setKycAiModalOpen(false);
        setKycAiProposals([]);
    };

    const kycDraftObject: CorporateKycLevel1 = useMemo(
        () => ({
            accountId: currentAccount?.id,
            countryCode: 'CL',
            legalName: form.razonSocial.trim() || currentAccount?.name || undefined,
            tradeName: form.nombreFantasia.trim(),
            siiActivityCodes: [],
            legalAddress:
                form.direccionComercial.trim() &&
                form.comunaComercial.trim() &&
                form.regionComercial.trim()
                    ? {
                          street: form.direccionComercial.trim(),
                          commune: form.comunaComercial.trim(),
                          region: form.regionComercial.trim(),
                          geoFix: geoFix || null,
                      }
                    : null,
            legalRepresentative: {
                fullName: kycForm.repFullName.trim(),
                taxId: kycForm.repTaxId.trim(),
                powerRegistryType: kycForm.powerRegistryType,
                cveOrFolio: kycForm.cveOrFolio.trim(),
                powerIssueDate: kycForm.powerIssueDate.trim(),
                ...(kycForm.powerDocCasSha256 ? { powerDocCasSha256: kycForm.powerDocCasSha256 } : {}),
            },
            ...(kycForm.siiFolderCasSha256 ? { siiFolderCasSha256: kycForm.siiFolderCasSha256 } : {}),
            commercialContact: {
                fullName: kycForm.contactFullName.trim(),
                corporateEmail: kycForm.contactEmail.trim().toLowerCase(),
                phoneE164: kycForm.contactPhone.trim(),
                jobTitle: kycForm.contactJobTitle.trim(),
            },
            kycStatus: 'COMPLETE',
        }),
        [currentAccount?.id, currentAccount?.name, form, geoFix, kycForm]
    );

    const kycStepUpPayload = useMemo(() => {
        const parsed = CorporateKycLevel1Schema.safeParse(kycDraftObject);
        return {
            accountId: currentAccount?.id,
            kyc: parsed.success ? parsed.data : kycDraftObject,
        };
    }, [currentAccount?.id, kycDraftObject]);

    const handleRequestKycSave = (e: React.FormEvent) => {
        e.preventDefault();
        setKycError(null);
        const emailEval = evaluateCorporateEmailClient(kycForm.contactEmail);
        if (!emailEval.validFormat || emailEval.blocked) {
            setKycError(
                emailEval.blocked
                    ? t('b2b_topology.personal_email_blocked', { domain: emailEval.domain })
                    : t('b2b_kyc.err_save')
            );
            return;
        }
        const parsed = CorporateKycLevel1Schema.safeParse(kycDraftObject);
        if (!parsed.success) {
            setKycError(parsed.error.issues[0]?.message || t('b2b_kyc.err_save'));
            return;
        }
        setKycStepUpOpen(true);
    };

    const handleKycStepUpConfirmed = async (res: AdminStepUpOtpConfirmResult) => {
        if (!currentAccount?.id) return;
        setKycSaving(true);
        setKycError(null);
        try {
            const kycToPersist = CorporateKycLevel1Schema.parse(kycDraftObject);
            if (res.approvedMap && kycAiProposals.length > 0) {
                for (const item of kycAiProposals) {
                    if (res.approvedMap[item.id] !== true || !item.formKey) continue;
                    if (item.formKey === 'repFullName') kycToPersist.legalRepresentative.fullName = item.suggested;
                    if (item.formKey === 'repTaxId') kycToPersist.legalRepresentative.taxId = item.suggested;
                    if (item.formKey === 'cveOrFolio') kycToPersist.legalRepresentative.cveOrFolio = item.suggested;
                    if (item.formKey === 'powerIssueDate') kycToPersist.legalRepresentative.powerIssueDate = item.suggested;
                    if (item.formKey === 'powerRegistryType') {
                        const upper = item.suggested.trim().toUpperCase();
                        if (upper === 'RES' || upper === 'CBR') {
                            kycToPersist.legalRepresentative.powerRegistryType = upper;
                        }
                    }
                }
            }

            const out = await b2bProjectsService.updateAccountKyc(
                {
                    accountId: currentAccount.id,
                    confirmationKeyword: 'ACTUALIZAR',
                    stepUpProof: res.stepUpProof,
                    kyc: kycToPersist,
                },
                currentAccount.id
            );
            setKycData(out.kyc);
            setKycStepUpOpen(false);
            setKycEditing(false);
            setKycAiProposals([]);
            setKycSavedOk(true);
            setTimeout(() => setKycSavedOk(false), 4000);
        } catch (err: any) {
            setKycError(err?.message || t('b2b_kyc.err_save'));
        } finally {
            setKycSaving(false);
        }
    };

    useEffect(() => {
        if (currentAccount) {
            setForm(buildEmpresaFormFromAccount(currentAccount));
            setGeoFix(parseAccountGeoFix(currentAccount));
            setCorporateLogo(parseAccountCorporateLogo(currentAccount));
            setLogoCleared(false);
            setLogoUploading(false);
            setLogoUploadError(null);
        }
    }, [currentAccount]);

    const isChilean = useMemo(() => {
        const rutPattern = /^\d{1,2}\.\d{3}\.\d{3}-[\dkK]$/;
        return rutPattern.test(form.rut);
    }, [form.rut]);

    const countryCode = useMemo(() => {
        const rawCode = String((currentAccount as any)?.countryCode || '')
            .trim()
            .toUpperCase();
        if (/^[A-Z]{2}$/.test(rawCode)) return rawCode;
        return isChilean ? 'CL' : undefined;
    }, [currentAccount, isChilean]);

    const filteredActivities = useMemo(() => {
        const list = Array.isArray(siiActivities)
            ? siiActivities
            : (siiActivities as any).default || [];
        if (!searchTerm) return list.slice(0, 10);
        const term = searchTerm.toLowerCase();
        return (list as any[])
            .filter((a) => a.label.toLowerCase().includes(term) || a.code.includes(term))
            .slice(0, 15);
    }, [searchTerm]);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
                setShowDropdown(false);
            }
            if (
                addressDropdownRef.current &&
                !addressDropdownRef.current.contains(event.target as Node)
            ) {
                setShowAddressDropdown(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    useEffect(() => {
        if (!editing || !showAddressDropdown) {
            setAddressPredictions([]);
            setAddressLoading(false);
            return;
        }
        const query = addressSearchTerm.trim();
        if (query.length < 2) {
            setAddressPredictions([]);
            setAddressLoading(false);
            return;
        }

        let active = true;
        const timer = window.setTimeout(async () => {
            setAddressLoading(true);
            try {
                const res = await geoCaptureService.resolveAddress({
                    mode: 'FORWARD',
                    query,
                    countryCode,
                    limit: 5,
                });
                if (active) setAddressPredictions(res.candidates);
            } catch {
                if (active) setAddressPredictions([]);
            } finally {
                if (active) setAddressLoading(false);
            }
        }, 320);

        return () => {
            active = false;
            window.clearTimeout(timer);
        };
    }, [editing, addressSearchTerm, showAddressDropdown, countryCode]);

    const handleFieldChange = (k: keyof EmpresaProfileFormState, v: string) =>
        setForm((prev) => ({ ...prev, [k]: v }));

    const handleSelectCandidate = (candidate: GeoResolvedCandidate) => {
        const composedStreet = `${candidate.street} ${candidate.streetNumber}`.trim();
        const resolvedAddress = composedStreet || candidate.formattedAddress;

        setForm((prev) => ({
            ...prev,
            direccionComercial: resolvedAddress,
            comunaComercial: candidate.locality || prev.comunaComercial,
            ciudadComercial: candidate.locality || prev.ciudadComercial,
            regionComercial: candidate.region || prev.regionComercial,
            postalCode: candidate.postalCode || prev.postalCode,
        }));

        const nextFix = geoCaptureService.fromCoordinates(candidate.lat, candidate.lng, {
            source: 'BACKEND_GEOCODER',
        });
        setGeoFix(nextFix);
        setAddressSearchTerm(resolvedAddress);
        setShowAddressDropdown(false);
        setGeoNotice(null);
    };

    const handleCaptureCurrentPosition = useCallback(async () => {
        if (!currentAccount?.id) return;
        setCapturingGps(true);
        setGeoNotice(null);
        try {
            const captured = await geoCaptureService.captureCurrentPosition({
                tenantId: currentAccount.id,
            });
            setGeoFix(captured);

            const hasEmptyDomicile =
                !form.direccionComercial.trim() ||
                !form.comunaComercial.trim() ||
                !form.ciudadComercial.trim() ||
                !form.regionComercial.trim();

            if (hasEmptyDomicile) {
                const rev = await geoCaptureService.resolveAddress({
                    mode: 'REVERSE',
                    lat: captured.lat,
                    lng: captured.lng,
                    countryCode,
                    limit: 1,
                });
                const top = rev.candidates[0];
                if (top) {
                    const streetLine =
                        `${top.street} ${top.streetNumber}`.trim() || top.formattedAddress;
                    setForm((prev) => ({
                        ...prev,
                        direccionComercial: prev.direccionComercial.trim() || streetLine,
                        comunaComercial: prev.comunaComercial.trim() || top.locality,
                        ciudadComercial: prev.ciudadComercial.trim() || top.locality,
                        regionComercial: prev.regionComercial.trim() || top.region,
                        postalCode: prev.postalCode.trim() || top.postalCode,
                    }));
                }
            }
        } catch (err: any) {
            setGeoNotice(err?.message || t('core_empresa.geo_capture_fallback'));
        } finally {
            setCapturingGps(false);
        }
    }, [
        countryCode,
        currentAccount?.id,
        form.ciudadComercial,
        form.comunaComercial,
        form.direccionComercial,
        form.regionComercial,
        t,
    ]);

    const handleCancelEdit = () => {
        if (currentAccount) {
            setForm(buildEmpresaFormFromAccount(currentAccount));
            setGeoFix(parseAccountGeoFix(currentAccount));
            setCorporateLogo(parseAccountCorporateLogo(currentAccount));
            setLogoCleared(false);
            setLogoUploading(false);
            setLogoUploadError(null);
        }
        setSearchTerm('');
        setShowDropdown(false);
        setAddressSearchTerm('');
        setShowAddressDropdown(false);
        setAddressPredictions([]);
        setEditing(false);
        setProfileStepUpOpen(false);
        setSaveError(null);
        setGeoNotice(null);
    };

    const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file || !currentAccount?.id || isEduSandbox) {
            e.target.value = '';
            return;
        }

        if (typeof navigator !== 'undefined' && !navigator.onLine) {
            setLogoUploadError(t('core_empresa.err_logo_offline'));
            e.target.value = '';
            return;
        }

        const lowerName = file.name.toLowerCase();
        const isSvg = file.type === 'image/svg+xml' || lowerName.endsWith('.svg');
        const isValidType =
            isSvg ||
            file.type === 'image/png' ||
            file.type === 'image/webp' ||
            lowerName.endsWith('.png') ||
            lowerName.endsWith('.webp');

        if (!isValidType) {
            setLogoUploadError(t('core_empresa.err_logo_format'));
            e.target.value = '';
            return;
        }

        setLogoUploading(true);
        setLogoUploadError(null);

        try {
            const profileKind: 'VECTOR_SVG_CLEAN' | 'IMAGE_ISO_SYMBOL' = isSvg
                ? 'VECTOR_SVG_CLEAN'
                : 'IMAGE_ISO_SYMBOL';

            const { descriptor } = await mediaDigestorClient.digestAndUploadCas(file, {
                profile: profileKind,
                scope: 'SYMBOLOGY_MASTER',
                tenantId: currentAccount.id,
            });

            const url = String(descriptor.downloadUrl || '').trim();
            if (
                !url ||
                url.startsWith('blob:') ||
                url.startsWith('data:') ||
                url.includes(';base64,') ||
                !(url.startsWith('/api/media/') || url.startsWith('https://'))
            ) {
                throw new Error(t('core_empresa.err_logo_temp_url'));
            }

            const savingsPct =
                typeof descriptor.savingsPct === 'number'
                    ? descriptor.savingsPct
                    : Math.round((descriptor.savingsRatio || 0) * 1000) / 10;

            const normalizedDescriptor = TenantLogoDescriptorSchema.parse({
                sha256: descriptor.sha256,
                downloadUrl: url,
                mimeType: (descriptor.mimeType || (isSvg ? 'image/svg+xml' : 'image/webp')).slice(0, 64),
                ...(descriptor.extension ? { extension: descriptor.extension.slice(0, 16) } : {}),
                profile: profileKind,
                originalBytes: descriptor.originalBytes,
                optimizedBytes: descriptor.optimizedBytes,
                savingsPct,
                updatedAt: new Date().toISOString(),
            });

            setCorporateLogo(normalizedDescriptor);
            setLogoCleared(false);
        } catch (err: any) {
            setLogoUploadError(err?.message || t('core_empresa.err_logo_digest'));
        } finally {
            setLogoUploading(false);
            e.target.value = '';
        }
    };

    const handleResetLogo = () => {
        if (isEduSandbox) return;
        setCorporateLogo(null);
        setLogoCleared(true);
        setLogoUploadError(null);
    };

    const handleEnrollPasskey = async () => {
        if (!canEditEmpresa || !isPasskeySupported() || enrollingPasskey) return;
        setSaveError(null);
        setStampStatus(null);
        setEnrollingPasskey(true);
        try {
            const idToken = await auth.currentUser?.getIdToken();
            if (!idToken) {
                throw new Error(t('core_empresa.passkey_enroll_err'));
            }
            await registerPasskey(idToken, form.razonSocial.trim() || 'Terminal B2B MINREPORT');
            setStampStatus(t('core_empresa.passkey_enrolled_ok'));
        } catch (err: any) {
            if (err?.name !== 'NotAllowedError') {
                setSaveError(err?.message || t('core_empresa.passkey_enroll_err'));
            }
        } finally {
            setEnrollingPasskey(false);
        }
    };

    const buildNormalizedProfileBase = useCallback(() => {
        const base: Record<string, unknown> = {
            name: form.razonSocial.trim(),
            nombreFantasia: form.nombreFantasia.trim(),
            giro: form.giro.trim(),
            direccionComercial: form.direccionComercial.trim(),
            commune: form.comunaComercial.trim(),
            city: form.ciudadComercial.trim(),
            region: form.regionComercial.trim(),
            direccionSucursal: form.direccionSucursal.trim(),
            postal_code: form.postalCode.trim(),
            emailComercial: form.emailComercial.trim(),
            emailTributario: form.emailTributario.trim(),
            email_domain: form.emailDomain.trim(),
            telefonoPrincipal: form.telefonoPrincipal.trim(),
            telefonoSecundario: form.telefonoSecundario.trim(),
            logoCleared: false,
        };

        if (geoFix) {
            base.geoFix = geoFix;
        }

        if (!isEduSandbox) {
            if (corporateLogo) {
                base.corporateLogo = TenantLogoDescriptorSchema.parse(corporateLogo);
                base.logoCleared = false;
            } else if (logoCleared) {
                base.corporateLogo = null;
                base.logoCleared = true;
            }
        }

        return ProfilePayloadForHashSchema.parse(base);
    }, [corporateLogo, form, geoFix, isEduSandbox, logoCleared]);

    const profilePayloadForHash = useMemo(() => {
        try {
            return buildNormalizedProfileBase();
        } catch {
            return {};
        }
    }, [buildNormalizedProfileBase]);

    const handleRequestProfileSave = (e: React.FormEvent) => {
        e.preventDefault();
        if (!canEditEmpresa) return;
        if (!currentAccount?.id) {
            setSaveError(t('core_empresa.err_no_account'));
            return;
        }
        if (!form.razonSocial.trim()) {
            setSaveError(t('core_empresa.err_razon_social_required'));
            return;
        }

        if (!isEduSandbox && corporateLogo) {
            const url = String(corporateLogo.downloadUrl || '').trim();
            if (
                url.startsWith('blob:') ||
                url.startsWith('data:') ||
                url.includes(';base64,') ||
                !(url.startsWith('/api/media/') || url.startsWith('https://'))
            ) {
                setSaveError(t('core_empresa.err_logo_invalid_url'));
                return;
            }
        }

        const parsed = ProfilePayloadForHashSchema.safeParse(profilePayloadForHash);
        if (!parsed.success) {
            setSaveError(parsed.error.issues[0]?.message || t('b2b_errors.invalid_payload'));
            return;
        }

        setSaveError(null);
        setStampStatus(null);
        setProfileStepUpOpen(true);
    };

    const handleProfileStepUpConfirmed = async (res: AdminStepUpOtpConfirmResult) => {
        if (!currentAccount?.id) return;
        setSaving(true);
        setSaveError(null);
        setStampStatus(null);
        try {
            const validatedBase = buildNormalizedProfileBase();
            await b2bProjectsService.updateAccountProfile(
                {
                    ...validatedBase,
                    confirmationKeyword: 'ACTUALIZAR',
                    stepUpProof: res.stepUpProof,
                },
                currentAccount.id
            );

            if (geoFix) {
                try {
                    const stampRes = await geoCaptureService.issueGeoReportStamp({
                        accountId: currentAccount.id,
                        moduleId: 'b2b-core',
                        entityType: 'TENANT_HQ_LOCATION',
                        entityId: currentAccount.id,
                        fix: geoFix,
                        label: validatedBase.name || currentAccount.name,
                    });
                    setStampStatus(
                        stampRes.synced
                            ? t('core_empresa.stamp_synced', { id: stampRes.stamp.stampId })
                            : t('core_empresa.stamp_offline', { id: stampRes.stamp.stampId })
                    );
                } catch {
                    setStampStatus(t('core_empresa.stamp_pending'));
                }
            }

            setProfileStepUpOpen(false);
            setSaveSuccess(true);
            setEditing(false);
            setSearchTerm('');
            setShowDropdown(false);
            setAddressSearchTerm('');
            setShowAddressDropdown(false);
            setGeoNotice(null);
            setTimeout(() => setSaveSuccess(false), 3500);
        } catch (err: any) {
            setSaveError(
                t('core_empresa.err_save_legal', {
                    detail: err?.message || t('core_empresa.err_check_permissions'),
                })
            );
        } finally {
            setSaving(false);
        }
    };

    if (!currentAccount) return null;

    const wgsFormatted = geoFix
        ? `${geoFix.lat.toFixed(6)}, ${geoFix.lng.toFixed(6)}`
        : '';
    const utmFormatted = geoFix ? geoFix.utm.formatted : '';
    const legacyAccountLogoUrl = parseAccountLegacyLogoUrl(currentAccount);
    const effectiveLogoDescriptor = logoCleared ? null : corporateLogo;
    const effectiveReadLogoUrl = isEduSandbox
        ? session?.coBrandingLogoUrl || ''
        : logoCleared
          ? ''
          : effectiveLogoDescriptor?.downloadUrl || legacyAccountLogoUrl;
    const resolvedReadLogoSrc = resolveDisplayLogoUrl(effectiveReadLogoUrl);

    return (
        <div className="max-w-6xl mx-auto py-fib-34 px-fib-21 space-y-fib-34 font-sans select-none bg-[#FFFFFF] dark:bg-[#000000] text-[#0F172A] dark:text-[#F3F4F6]">
            <EmpresaHeader
                editing={editing}
                canEdit={canEditEmpresa}
                saveSuccess={saveSuccess}
                passkeySupported={isPasskeySupported()}
                enrollingPasskey={enrollingPasskey}
                onEnrollPasskey={handleEnrollPasskey}
                onStartEdit={() => setEditing(true)}
                onCancelEdit={handleCancelEdit}
            />

            {saveError && (
                <div className="p-fib-13 bg-[#C68346]/10 border border-[#C68346] rounded-none shadow-none text-data-dense text-[#C68346] font-mono">
                    {saveError}
                </div>
            )}

            {stampStatus && (
                <div className="p-fib-13 bg-[#F8FAFC] dark:bg-[#07090D] border border-[#00AEEF]/40 rounded-none shadow-none text-microcopy font-mono text-[#00AEEF]">
                    {stampStatus}
                </div>
            )}

            {!editing ? (
                <div className="space-y-fib-21">
                    <EmpresaReadReport
                        accountId={currentAccount.id}
                        accountName={currentAccount.name}
                        form={form}
                        isChilean={isChilean}
                        isEduSandbox={isEduSandbox}
                        geoFix={geoFix}
                        wgsFormatted={wgsFormatted}
                        utmFormatted={utmFormatted}
                        effectiveReadLogoUrl={effectiveReadLogoUrl}
                        resolvedReadLogoSrc={resolvedReadLogoSrc}
                        effectiveLogoDescriptor={effectiveLogoDescriptor}
                    />

                    {!isEduSandbox && (
                        <EmpresaKycSection
                            accountId={currentAccount.id}
                            canEdit={canEditEmpresa}
                            kycData={kycData}
                            kycLoading={kycLoading}
                            kycEditing={kycEditing}
                            onToggleEdit={() => {
                                setKycEditing((prev) => !prev);
                                setKycError(null);
                            }}
                            kycUploadingDoc={kycUploadingDoc}
                            kycExtractingAi={kycExtractingAi}
                            kycSiiCasTrace={kycSiiCasTrace}
                            kycPowerCasTrace={kycPowerCasTrace}
                            kycError={kycError}
                            kycSavedOk={kycSavedOk}
                            kycForm={kycForm}
                            setKycForm={setKycForm}
                            fallbackCommercialContact={fallbackCommercialContact}
                            kycAiProposals={kycAiProposals}
                            kycAiModalOpen={kycAiModalOpen}
                            onOpenAiModal={() => setKycAiModalOpen(true)}
                            onCloseAiModal={() => setKycAiModalOpen(false)}
                            onApplyAiApprovedMap={handleApplyAiApprovedMap}
                            kycStepUpOpen={kycStepUpOpen}
                            kycSaving={kycSaving}
                            kycStepUpPayload={kycStepUpPayload}
                            onRequestKycSave={handleRequestKycSave}
                            onKycPdfUpload={handleKycPdfUpload}
                            onKycStepUpConfirmed={handleKycStepUpConfirmed}
                            onCloseStepUp={() => setKycStepUpOpen(false)}
                        />
                    )}
                </div>
            ) : (
                <>
                    <EmpresaEditForm
                        form={form}
                        onChangeField={handleFieldChange}
                        isChilean={isChilean}
                        isEduSandbox={isEduSandbox}
                        searchTerm={searchTerm}
                        setSearchTerm={setSearchTerm}
                        showDropdown={showDropdown}
                        setShowDropdown={setShowDropdown}
                        dropdownRef={dropdownRef}
                        filteredActivities={filteredActivities}
                        addressSearchTerm={addressSearchTerm}
                        setAddressSearchTerm={setAddressSearchTerm}
                        showAddressDropdown={showAddressDropdown}
                        setShowAddressDropdown={setShowAddressDropdown}
                        addressDropdownRef={addressDropdownRef}
                        addressLoading={addressLoading}
                        addressPredictions={addressPredictions}
                        onSelectAddressCandidate={handleSelectCandidate}
                        geoFix={geoFix}
                        setGeoFix={setGeoFix}
                        capturingGps={capturingGps}
                        onCaptureCurrentPosition={handleCaptureCurrentPosition}
                        geoNotice={geoNotice}
                        setGeoNotice={setGeoNotice}
                        wgsFormatted={wgsFormatted}
                        utmFormatted={utmFormatted}
                        resolvedReadLogoSrc={resolvedReadLogoSrc}
                        effectiveLogoDescriptor={effectiveLogoDescriptor}
                        logoUploading={logoUploading}
                        logoUploadError={logoUploadError}
                        onLogoUpload={handleLogoUpload}
                        onResetLogo={handleResetLogo}
                        saving={saving}
                        onSubmit={handleRequestProfileSave}
                        onCancel={handleCancelEdit}
                    />

                    <AdminStepUpOtpModal
                        open={profileStepUpOpen}
                        accountId={currentAccount.id}
                        actionType="ACCOUNT_PROFILE_UPDATE"
                        payloadForHash={profilePayloadForHash}
                        title={t('core_empresa.btn_consolidate')}
                        description={t('core_empresa.header_title')}
                        loading={saving}
                        onConfirmed={handleProfileStepUpConfirmed}
                        onCancel={() => setProfileStepUpOpen(false)}
                    />
                </>
            )}
        </div>
    );
};

export default EmpresaPage;
