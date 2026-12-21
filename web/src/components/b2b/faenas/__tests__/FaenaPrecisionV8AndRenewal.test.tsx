import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../../../i18n';
import type {
    ComplianceAlert,
    MiningProjectProfile,
    MiningTenure,
    PillarFinding,
} from '../../../../contracts/mining-projects.contracts';

const mockService = vi.hoisted(() => ({
    sendStepUpOtpForObject: vi.fn(),
    verifyStepUpOtp: vi.fn(),
    getLocationIntelligence: vi.fn(),
    getLocationEnvironmental: vi.fn(),
    listProjectGisFeatures: vi.fn(),
}));

vi.mock('../../../../config/firebase', () => ({
    auth: {
        currentUser: {
            getIdToken: vi.fn(async () => 'mock-id-token-r5'),
        },
        authStateReady: vi.fn(async () => undefined),
    },
}));

vi.mock('../../../../services/b2bProjectsService', async () => {
    const actual = await vi.importActual<
        typeof import('../../../../services/b2bProjectsService')
    >('../../../../services/b2bProjectsService');
    return {
        ...actual,
        b2bProjectsService: {
            ...actual.b2bProjectsService,
            sendStepUpOtpForObject: mockService.sendStepUpOtpForObject,
            verifyStepUpOtp: mockService.verifyStepUpOtp,
            getLocationIntelligence: mockService.getLocationIntelligence,
            getLocationEnvironmental: mockService.getLocationEnvironmental,
            listProjectGisFeatures: mockService.listProjectGisFeatures,
        },
    };
});

vi.mock('../../../../core/geo/siteLocationOfflineCache', () => ({
    loadSiteLocationCache: vi.fn(async () => null),
    saveSiteLocationCache: vi.fn(async () => undefined),
}));

vi.mock('../../../geo/SovereignGeoMapLazy', () => ({
    SovereignGeoMapLazy: () => <div data-testid="mock-sovereign-map-2d" />,
}));

vi.mock('../../../geo/SitePhotorealistic3DStageLazy', () => ({
    SitePhotorealistic3DStageLazy: () => <div data-testid="mock-stage-3d" />,
}));

import AdminStepUpOtpModal, {
    type AdminStepUpOtpConfirmResult,
} from '../../AdminStepUpOtpModal';
import FaenaInstrumentoTab from '../FaenaInstrumentoTab';
import FaenaLocationTab from '../FaenaLocationTab';
import FaenaTipoUsoTab from '../FaenaTipoUsoTab';
import {
    coalesceConcessionsCoveredDisplay,
    mergeAndFormatPillarIssues,
} from '../faenasFormTypes';

const TENANT_SYNTH = 'tenant_quebrada_sur_r5';
const PROJECT_SYNTH = 'proj_quebrada_sur_r5';
const CONCESSION_SYNTH = 'Mina Quebrada Sur 1 al 10';
const CONCESSION_SYNTH_2 = 'Mina Quebrada Norte 1 al 5';
const ROL_SYNTH_1 = '02201-9999-1';
const ROL_SYNTH_2 = '02201-9999-2';
const RUT_SYNTH_COMPANY = '76.000.000-0';
const SHA_SYNTH_PDF = 'a'.repeat(64);
const SHA_SYNTH_CONTRACT = 'b'.repeat(64);

const FORBIDDEN_UI_JARGON_REGEX = /\b(?:Step-Up|OTP\s*6D|OTP|IA|AI|Gemini|CAS|HITL)\b/i;

function buildSyntheticProject(overrides: Record<string, unknown> = {}): MiningProjectProfile {
    return {
        projectId: PROJECT_SYNTH,
        tenantId: TENANT_SYNTH,
        projectName: CONCESSION_SYNTH,
        regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
        operationalStatus: 'ACTIVE',
        mineralTargets: ['Cu'],
        sernageomin: {
            resolutionNumber: 'Res. Ex. 901/2023',
            resolutionDate: '2023-02-07',
            expiryDate: '2026-02-07',
            authorizedMonthlyTpm: 880,
            closurePlanType: 'SIMPLIFIED',
            closurePlanResolution: 'Res. Ex. 901/2023',
            closurePlanExpiryDate: '2025-11-30',
            resolutionCasSha256: SHA_SYNTH_PDF,
        },
        instrumentDigest: {
            instrumentCategory: 'PEC',
            resolutionNumber: 'Res. Ex. 901/2023',
            resolutionDate: '2023-02-07',
            expiryDate: '2026-02-07',
            authorizedMonthlyTpm: 880,
            usefulLifeYears: 3,
            rolNacionalMinero: ROL_SYNTH_1,
            surfaceHa: 40,
            concessionsCovered: [
                {
                    concessionName: CONCESSION_SYNTH,
                    rolNacionalMinero: ROL_SYNTH_1,
                    surfaceHa: 40,
                },
            ],
            closurePlanType: 'SIMPLIFIED',
            closurePlanResolution: 'Res. Ex. 901/2023',
            closurePlanExpiryDate: '2025-11-30',
            casSha256: SHA_SYNTH_PDF,
            downloadUrl: `/api/media/blob/tenant/${TENANT_SYNTH}/${SHA_SYNTH_PDF}.pdf`,
            fileName: 'pec_quebrada_sur_2023.pdf',
            criticalFacts: [],
            extractedDeadlines: [],
            extractedMedia: [],
        },
        ...overrides,
    } as unknown as MiningProjectProfile;
}

function buildRenewableTenure(): MiningTenure {
    return {
        tenureId: 'ten_quebrada_sur_01',
        concessionName: CONCESSION_SYNTH,
        rolNacionalMinero: ROL_SYNTH_1,
        surfaceHa: 40,
        exploitationTitleType: 'LEASE',
        registeredOwnerName: 'Sociedad Minera Quebrada Sur Ltda.',
        registeredOwnerTaxId: RUT_SYNTH_COMPANY,
        thirdPartyContract: {
            contractType: 'LEASE',
            grantorName: 'Sociedad Minera Quebrada Sur Ltda.',
            grantorTaxId: RUT_SYNTH_COMPANY,
            startDate: '2025-01-15',
            endDate: '2026-01-15',
            renewable: true,
            isIndefinite: false,
            hipotecasInscribed: false,
            hasCommercialFacultyEnami: true,
            patentPayerParty: 'OPERATOR',
            notaryOrRegistryRef: 'Notaría Sintética Taltal',
            contractCasSha256: SHA_SYNTH_CONTRACT,
            fileName: 'arriendo_quebrada_sur.pdf',
            criticalFacts: [],
            extractedDeadlines: [],
        },
    } as unknown as MiningTenure;
}

describe('Certificación UI Olas R1–R4: Precisión v8, Renovación RENOVAR y Ergonomía Senior 70+', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        await i18n.changeLanguage('es');

        mockService.sendStepUpOtpForObject.mockResolvedValue({
            challenge: {
                challengeId: 'chg-renovar-r5-01',
                maskedEmail: 'op***@quebradasur.cl',
                expiresInSeconds: 300,
            },
            payloadHash: 'c'.repeat(64),
        });
        mockService.verifyStepUpOtp.mockResolvedValue({
            success: true,
            verified: true,
            challengeId: 'chg-renovar-r5-01',
            stepUpProof: 'proof_renovar_synth_0123456789abcdef',
        });
        mockService.getLocationIntelligence.mockResolvedValue({
            projectId: PROJECT_SYNTH,
            commune: 'Taltal',
            region: 'Antofagasta',
            hasExactLocation: true,
            precision: 'EXACT_GPS',
            coordinates: { lat: -23.650833, lng: -70.3975 },
            elevationM: 3450,
            hipobariaDs594Active: true,
            utmFormatted: '19S 350000 E 7380000 N',
            criticalPois: [],
            kmzAsset: null,
        });
        mockService.getLocationEnvironmental.mockResolvedValue({
            currentWeather: null,
            operationalGates: [],
            seismicEvents: [],
        });
        mockService.listProjectGisFeatures.mockResolvedValue([]);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    // 1. mergeAndFormatPillarIssues
    it('mergeAndFormatPillarIssues deduplica por ruleCode, oculta RESOLVED/RESOLVED_BY_DOC/RESOLVED_AUTO y formatea fechas DD-MM-YYYY', () => {
        const findings: PillarFinding[] = [
            {
                findingId: 'cf_dup_inst_expired_1',
                kind: 'EXPIRY',
                severity: 'ATTENTION',
                ruleCode: 'INSTRUMENT_EXPIRED',
                pillarId: 'P4_SERNAGEOMIN',
                field: 'sernageomin.expiryDate',
                sources: [],
                sourcePage: 2,
                remediationTab: 'INSTRUMENTO',
                blockingOperation: false,
                status: 'OPEN',
                dueDate: '2026-02-07',
                title: 'PEC vencido el 2026-02-07 en resolución vigente.',
            },
            {
                findingId: 'cf_unverified_suppressed',
                kind: 'MISSING_CRITICAL',
                severity: 'CRITICAL',
                ruleCode: 'INSTRUMENT_EXPIRY_UNVERIFIED',
                pillarId: 'P4_SERNAGEOMIN',
                field: 'sernageomin.expiryDate',
                sources: [],
                remediationTab: 'INSTRUMENTO',
                blockingOperation: true,
                status: 'OPEN',
                title: 'Instrumento sin fecha de vencimiento acreditada.',
            },
            {
                findingId: 'cf_resolved_doc',
                kind: 'WARNING',
                severity: 'ATTENTION',
                ruleCode: 'THIRD_PARTY_GRANTOR_CDV_MISMATCH',
                pillarId: 'P3_THIRD_PARTY',
                field: 'grantorName',
                sources: [],
                remediationTab: 'TIPO_USO',
                blockingOperation: false,
                status: 'RESOLVED_BY_DOC',
                title: 'Resuelto por documento aclaratorio.',
            },
            {
                findingId: 'cf_resolved_auto',
                kind: 'WARNING',
                severity: 'ATTENTION',
                ruleCode: 'ROL_NACIONAL_MINERO_MISSING',
                pillarId: 'P2_TGR',
                field: 'rolNacionalMinero',
                sources: [],
                remediationTab: 'PATENTE',
                blockingOperation: false,
                status: 'RESOLVED_AUTO',
                title: 'Resuelto automáticamente.',
            },
        ];

        const alerts: ComplianceAlert[] = [
            {
                alertId: 'al_inst_expired_dup',
                findingId: 'cf_dup_inst_expired_alert',
                tenantId: TENANT_SYNTH,
                projectId: PROJECT_SYNTH,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'INSTRUMENT_EXPIRED',
                severity: 'CRITICAL',
                blocking: true,
                title: 'PEC / Resolución SERNAGEOMIN vencido el 2026-02-07.',
                dueDate: '2026-02-07',
                status: 'OPEN',
            },
            {
                alertId: 'al_generic_deadline_same_date',
                tenantId: TENANT_SYNTH,
                projectId: PROJECT_SYNTH,
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'LEGAL_DEADLINE_EXPIRED',
                severity: 'CRITICAL',
                blocking: false,
                title: 'Hito vencido el 2026-02-07.',
                dueDate: '2026-02-07',
                status: 'OPEN',
            },
            {
                alertId: 'al_resolved_manual_alert',
                tenantId: TENANT_SYNTH,
                projectId: PROJECT_SYNTH,
                category: 'CDV_ENAMI_AGING',
                ruleCode: 'CDV_AGING_61_75D',
                severity: 'ATTENTION',
                blocking: false,
                title: 'Alerta resuelta manualmente.',
                status: 'RESOLVED',
            },
            {
                alertId: 'al_resolved_doc_alert',
                tenantId: TENANT_SYNTH,
                projectId: PROJECT_SYNTH,
                category: 'TGR_PATENT',
                ruleCode: 'TGR_PATENT_MISSING',
                severity: 'CRITICAL',
                blocking: false,
                title: 'Patente TGR resuelta.',
                status: 'RESOLVED_BY_DOC',
            },
        ];

        const merged = mergeAndFormatPillarIssues(findings, alerts);

        // Solo debe quedar 1 elemento unificado (INSTRUMENT_EXPIRED)
        expect(merged).toHaveLength(1);
        expect(merged[0].ruleCode).toBe('INSTRUMENT_EXPIRED');
        expect(merged[0].severity).toBe('CRITICAL');
        expect(merged[0].blocking).toBe(true);
        expect(merged[0].sourcePage).toBe(2);
        expect(merged[0].title).toContain('07-02-2026');
        expect(merged[0].title).not.toContain('2026-02-07');
    });

    // 2. coalesceConcessionsCoveredDisplay
    it('coalesceConcessionsCoveredDisplay elimina duplicación redundante de Mina Quebrada Sur 1 al 10', () => {
        const coalesced = coalesceConcessionsCoveredDisplay([
            {
                concessionName: CONCESSION_SYNTH,
                rolNacionalMinero: null,
                surfaceHa: null,
            },
            {
                concessionName: 'Pertenencia Minera Quebrada Sur 1 al 10',
                rolNacionalMinero: ROL_SYNTH_1,
                surfaceHa: 40,
            },
            {
                concessionName: 'Concesión de Explotación Quebrada Sur 1 al 10',
                rolNacionalMinero: '0220199991',
                surfaceHa: null,
            },
            {
                concessionName: CONCESSION_SYNTH_2,
                rolNacionalMinero: ROL_SYNTH_2,
                surfaceHa: 25,
            },
        ]);

        expect(coalesced).toHaveLength(2);
        expect(coalesced[0].rolNacionalMinero).toBe(ROL_SYNTH_1);
        expect(coalesced[0].surfaceHa).toBe(40);
        expect(coalesced[1].concessionName).toBe(CONCESSION_SYNTH_2);
        expect(coalesced[1].rolNacionalMinero).toBe(ROL_SYNTH_2);
    });

    // 3. AdminStepUpOtpModal con confirmationKeyword="RENOVAR"
    it('AdminStepUpOtpModal con RENOVAR muestra etiquetas visibles Senior 70+, bloquea ACTUALIZAR, muestra otp_invalid_error y omite jerga prohibida', async () => {
        const onConfirmed = vi.fn();
        const onCancel = vi.fn();

        const { container } = render(
            <I18nextProvider i18n={i18n}>
                <AdminStepUpOtpModal
                    open={true}
                    accountId={TENANT_SYNTH}
                    actionType="THIRD_PARTY_RENEWAL_CONFIRM"
                    confirmationKeyword="RENOVAR"
                    title="CONFIRMAR RENOVACIÓN DE CONTRATO"
                    payloadForHash={{ newEndDate: '2028-01-15' }}
                    onConfirmed={onConfirmed}
                    onCancel={onCancel}
                />
            </I18nextProvider>
        );

        await waitFor(() => {
            expect(mockService.sendStepUpOtpForObject).toHaveBeenCalledTimes(1);
        });
        expect(mockService.sendStepUpOtpForObject).toHaveBeenCalledWith(
            'THIRD_PARTY_RENEWAL_CONFIRM',
            { newEndDate: '2028-01-15' },
            TENANT_SYNTH
        );

        // Etiquetas visibles Senior 70+ (NO sr-only)
        const dialog = screen.getByRole('dialog');
        const labels = Array.from(dialog.querySelectorAll('label'));
        expect(labels.length).toBeGreaterThanOrEqual(2);
        for (const lbl of labels) {
            expect(lbl.className).not.toContain('sr-only');
            expect((lbl.textContent || '').trim().length).toBeGreaterThan(0);
        }

        const otpInput = screen.getByPlaceholderText('000000') as HTMLInputElement;
        const kwInput = screen.getByPlaceholderText('RENOVAR') as HTMLInputElement;
        const confirmBtn = screen.getByRole('button', {
            name: /verificar código|confirmar/i,
        }) as HTMLButtonElement;

        await waitFor(() => {
            expect(otpInput.disabled).toBe(false);
        });

        // Con código 6D + "ACTUALIZAR" debe permanecer bloqueado
        fireEvent.change(otpInput, { target: { value: '123456' } });
        fireEvent.change(kwInput, { target: { value: 'ACTUALIZAR' } });
        expect(confirmBtn.disabled).toBe(true);

        // Con código 6D + "RENOVAR" se habilita el envío
        fireEvent.change(kwInput, { target: { value: 'RENOVAR' } });
        expect(confirmBtn.disabled).toBe(false);

        // Rechazo de código inválido -> muestra error visible otp_invalid_error sin jerga prohibida
        mockService.verifyStepUpOtp.mockRejectedValueOnce(
            Object.assign(new Error('STEPUP_INVALID_OTP'), {
                code: 'STEPUP_INVALID_OTP',
                status: 401,
            })
        );
        fireEvent.click(confirmBtn);

        const alertBanner = await screen.findByRole('alert');
        expect(alertBanner.textContent).toContain(
            'Código de verificación de 6 dígitos inválido o expirado.'
        );
        expect(onConfirmed).not.toHaveBeenCalled();

        // Cero jerga prohibida en todo el modal (Step-Up, OTP 6D, IA, AI, CAS, HITL)
        const modalText = container.textContent || '';
        expect(modalText).not.toMatch(FORBIDDEN_UI_JARGON_REGEX);

        // Reintento válido con código 6D + RENOVAR completa la confirmación
        fireEvent.change(otpInput, { target: { value: '654321' } });
        expect(confirmBtn.disabled).toBe(false);
        fireEvent.click(confirmBtn);

        await waitFor(() => {
            expect(onConfirmed).toHaveBeenCalledTimes(1);
        });
        expect(onConfirmed).toHaveBeenCalledWith(
            expect.objectContaining({
                stepUpProof: 'proof_renovar_synth_0123456789abcdef',
                challengeId: 'chg-renovar-r5-01',
                confirmationKeyword: 'RENOVAR',
            })
        );
    });

    // 4. FaenaTipoUsoTab: alerta RENEWAL_VERIFICATION_REQUIRED -> autorenew -> nueva fecha -> flujo RENOVAR
    it('FaenaTipoUsoTab muestra acción autorenew ante RENEWAL_VERIFICATION_REQUIRED, permite nueva fecha y dispara flujo de renovación RENOVAR', async () => {
        const onConfirmRenewalSpy = vi.fn();
        const onConfirmedWithKeywordSpy = vi.fn();
        const futureRenewalDate = `${new Date().getUTCFullYear() + 2}-01-15`;

        const renewalAlert: ComplianceAlert = {
            alertId: 'al_renewal_quebrada_sur',
            tenantId: TENANT_SYNTH,
            projectId: PROJECT_SYNTH,
            category: 'THIRD_PARTY_CONTRACT',
            ruleCode: 'RENEWAL_VERIFICATION_REQUIRED',
            severity: 'ATTENTION',
            blocking: false,
            title: 'Renovación tácita pendiente de confirmación (ciclo 15-01-2026): confirme escribiendo "RENOVAR" y código dinámico por correo.',
            dueDate: '2026-01-15',
            status: 'OPEN',
        };

        const RenewalIntegrationHarness: React.FC = () => {
            const [pendingPayload, setPendingPayload] = useState<{
                newEndDate: string;
                renewalNote?: string;
            } | null>(null);

            return (
                <>
                    <FaenaTipoUsoTab
                        project={buildSyntheticProject()}
                        accountId={TENANT_SYNTH}
                        tenures={[buildRenewableTenure()]}
                        alerts={[renewalAlert]}
                        onConfirmThirdPartyRenewal={(params) => {
                            onConfirmRenewalSpy(params);
                            setPendingPayload({
                                newEndDate: params.newEndDate,
                                renewalNote: params.renewalNote,
                            });
                        }}
                    />
                    <AdminStepUpOtpModal
                        open={Boolean(pendingPayload)}
                        accountId={TENANT_SYNTH}
                        actionType="THIRD_PARTY_RENEWAL_CONFIRM"
                        confirmationKeyword="RENOVAR"
                        title="CONFIRMAR RENOVACIÓN DE CONTRATO"
                        payloadForHash={pendingPayload}
                        onConfirmed={(res: AdminStepUpOtpConfirmResult) => {
                            onConfirmedWithKeywordSpy(res, pendingPayload);
                            setPendingPayload(null);
                        }}
                        onCancel={() => setPendingPayload(null)}
                    />
                </>
            );
        };

        render(
            <I18nextProvider i18n={i18n}>
                <RenewalIntegrationHarness />
            </I18nextProvider>
        );

        const panel = screen.getByTestId('third-party-renewal-panel');
        expect(panel).toBeInTheDocument();
        expect(panel.textContent).toContain('autorenew');

        const dateInput = document.getElementById('tp_renewal_new_end_date') as HTMLInputElement;
        const noteInput = document.getElementById('tp_renewal_note') as HTMLInputElement;
        expect(dateInput).not.toBeNull();
        expect(noteInput).not.toBeNull();

        fireEvent.change(dateInput, { target: { value: futureRenewalDate } });
        fireEvent.change(noteInput, { target: { value: 'Prórroga tácita verificada 2026-2028' } });

        const submitRenewalBtn = panel.querySelector('button[type="submit"]') as HTMLButtonElement;
        expect(submitRenewalBtn).not.toBeNull();
        expect(submitRenewalBtn.disabled).toBe(false);
        fireEvent.click(submitRenewalBtn);

        expect(onConfirmRenewalSpy).toHaveBeenCalledTimes(1);
        expect(onConfirmRenewalSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                newEndDate: futureRenewalDate,
                renewalNote: 'Prórroga tácita verificada 2026-2028',
            })
        );

        // El flujo abre el modal de confirmación exigiendo palabra clave RENOVAR
        await waitFor(() => {
            expect(screen.getByRole('dialog')).toBeInTheDocument();
        });
        const otpInput = screen.getByPlaceholderText('000000') as HTMLInputElement;
        const kwInput = screen.getByPlaceholderText('RENOVAR') as HTMLInputElement;
        await waitFor(() => {
            expect(otpInput.disabled).toBe(false);
        });
        fireEvent.change(otpInput, { target: { value: '778899' } });
        fireEvent.change(kwInput, { target: { value: 'RENOVAR' } });
        fireEvent.click(
            within(screen.getByRole('dialog')).getByRole('button', {
                name: /verificar código|confirmar/i,
            })
        );

        await waitFor(() => {
            expect(onConfirmedWithKeywordSpy).toHaveBeenCalledTimes(1);
        });
        expect(onConfirmedWithKeywordSpy).toHaveBeenCalledWith(
            expect.objectContaining({ confirmationKeyword: 'RENOVAR' }),
            {
                newEndDate: futureRenewalDate,
                renewalNote: 'Prórroga tácita verificada 2026-2028',
            }
        );
    });

    // 5. FaenaInstrumentoTab: PEC + Plan de Cierre vencidos -> UN solo banner unificado sin texto repetido
    it('FaenaInstrumentoTab con PEC y Plan de Cierre vencidos muestra UN solo banner unificado sin texto repetido', () => {
        const expiredProject = buildSyntheticProject();

        const { container } = render(
            <I18nextProvider i18n={i18n}>
                <FaenaInstrumentoTab
                    project={expiredProject}
                    accountId={TENANT_SYNTH}
                    readOnly
                />
            </I18nextProvider>
        );

        const alertBanners = screen.getAllByRole('alert');
        expect(alertBanners).toHaveLength(1);

        const bannerText = alertBanners[0].textContent || '';
        expect(bannerText).toContain('07-02-2026');
        expect(bannerText).toContain('30-11-2025');

        const disabledSuffixMatches = bannerText.match(/FAENA NO HABILITADA PARA OPERAR/gi) || [];
        expect(disabledSuffixMatches).toHaveLength(1);

        expect(container.textContent || '').not.toMatch(FORBIDDEN_UI_JARGON_REGEX);
    });

    // 6. FaenaLocationTab: renderiza alerta DS594_HYPOBARIA_3000M sin descartarla
    it('FaenaLocationTab renderiza la alerta DS594_HYPOBARIA_3000M en las alertas de ubicación', async () => {
        const hypobariaTitle =
            'Faena en Gran Altitud (3.450 m.s.n.m.): aplica vigilancia DS 594 Hipobaria Intermitente Crónica.';
        const hypobariaAlert: ComplianceAlert = {
            alertId: `${PROJECT_SYNTH}_ds594_hipobaria_3000m`,
            tenantId: TENANT_SYNTH,
            projectId: PROJECT_SYNTH,
            category: 'DS594_HYPOBARIA',
            ruleCode: 'DS594_HYPOBARIA_3000M',
            severity: 'ATTENTION',
            blocking: false,
            remediationTab: 'UBICACION',
            title: hypobariaTitle,
            status: 'OPEN',
        };

        const { container } = render(
            <I18nextProvider i18n={i18n}>
                <FaenaLocationTab
                    projectId={PROJECT_SYNTH}
                    projectName={CONCESSION_SYNTH}
                    accountId={TENANT_SYNTH}
                    coordinates={{ lat: -23.650833, lng: -70.3975 }}
                    region="Antofagasta"
                    commune="Taltal"
                    locationPrecision="EXACT_GPS"
                    hasExactLocation={true}
                    readOnly={true}
                    alerts={[hypobariaAlert]}
                />
            </I18nextProvider>
        );

        await waitFor(() => {
            expect(screen.getByText(hypobariaTitle)).toBeInTheDocument();
        });
        expect(container.textContent || '').not.toMatch(FORBIDDEN_UI_JARGON_REGEX);
    });
});
