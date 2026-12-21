import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../../../i18n';
import type {
    ComplianceAlert,
    MiningProjectProfile,
    PillarFinding,
} from '../../../../contracts/mining-projects.contracts';
import FaenaOverviewTab from '../FaenaOverviewTab';
import {
    addYearsPreservingLeap,
    deriveInstrumentExpiryLocal,
    evaluateCdvFreshness,
    evaluateTgrPatentClientStatus,
    resolveAlertTargetTab,
    resolveProjectRealEligibility,
} from '../faenasFormTypes';

function buildMinimalProject(
    overrides: Partial<MiningProjectProfile> = {}
): MiningProjectProfile {
    return {
        projectId: 'proj-matrix-01',
        tenantId: 'tenant-test-01',
        projectName: 'Faena Matriz Norte',
        regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
        operationalStatus: 'ACTIVE',
        mineralTargets: ['Cu'],
        sernageomin: {
            resolutionNumber: 'RES-2026-100',
            resolutionDate: '2026-01-10',
            expiryDate: '2030-01-10',
            authorizedMonthlyTpm: 900,
            closurePlanType: 'SIMPLIFIED',
            closurePlanResolution: 'RES-PC-100',
            closurePlanExpiryDate: '2030-01-10',
        },
        ...overrides,
    } as MiningProjectProfile;
}

describe('FaenaOverviewTab — Matriz de Completitud y Conflictos + Helpers alineados', () => {
    beforeEach(async () => {
        await i18n.changeLanguage('es');
    });

    it('renderiza las 8 filas de la Matriz y navega con arrow_forward pasando focusedFindingId', () => {
        const onJumpToTab = vi.fn();
        const findings: PillarFinding[] = [
            {
                findingId: 'find-tgr-rol-1',
                kind: 'CONFLICT_CROSS_PILLAR',
                severity: 'CRITICAL',
                ruleCode: 'CROSS_PILLAR_ROL_CONFLICT',
                pillarId: 'P2_TGR',
                field: 'rolNacionalMinero',
                sources: [],
                remediationTab: 'PATENTE',
                blockingOperation: false,
                status: 'OPEN',
                title: 'Conflicto de Rol Nacional Minero entre P1 y P2',
            },
        ];

        const project = buildMinimalProject({
            findingsSummary: {
                byPillar: {
                    P1_CDV: { criticalPresent: 5, criticalTotal: 5, criticalMissing: 0, conflicts: 0, blockingCount: 0, clarificationsPending: 0, remediationTab: 'DOMINIO', applicable: true },
                    P2_TGR: { criticalPresent: 3, criticalTotal: 4, criticalMissing: 1, conflicts: 1, blockingCount: 0, clarificationsPending: 1, remediationTab: 'PATENTE', applicable: true },
                    P3_THIRD_PARTY: { criticalPresent: 0, criticalTotal: 0, criticalMissing: 0, conflicts: 0, blockingCount: 0, clarificationsPending: 0, remediationTab: 'TIPO_USO', applicable: false },
                    P4_SERNAGEOMIN: { criticalPresent: 6, criticalTotal: 6, criticalMissing: 0, conflicts: 0, blockingCount: 0, clarificationsPending: 0, remediationTab: 'INSTRUMENTO', applicable: true },
                    P5_KYC: { criticalPresent: 3, criticalTotal: 3, criticalMissing: 0, conflicts: 0, blockingCount: 0, clarificationsPending: 0, remediationTab: 'OVERVIEW', applicable: true },
                    P6_ENAMI: { criticalPresent: 0, criticalTotal: 0, criticalMissing: 0, conflicts: 0, blockingCount: 0, clarificationsPending: 0, remediationTab: 'ENAMI', applicable: false },
                    P7_COMPRADORES: { criticalPresent: 0, criticalTotal: 0, criticalMissing: 0, conflicts: 0, blockingCount: 0, clarificationsPending: 0, remediationTab: 'PODERES_COMPRA', applicable: false },
                    UBICACION: { criticalPresent: 2, criticalTotal: 2, criticalMissing: 0, conflicts: 0, blockingCount: 0, clarificationsPending: 0, remediationTab: 'UBICACION', applicable: true },
                },
                totalCriticalPresent: 19,
                totalCriticalRequired: 20,
                totalCriticalMissing: 1,
                totalConflicts: 1,
                totalBlocking: 0,
                totalClarificationsPending: 1,
                evaluatedAtMs: Date.now(),
            },
        });

        const { container } = render(
            <I18nextProvider i18n={i18n}>
                <FaenaOverviewTab
                    project={project}
                    tenures={[]}
                    alerts={[]}
                    findings={findings}
                    onJumpToTab={onJumpToTab}
                />
            </I18nextProvider>
        );

        const buckets = [
            'P1_CDV',
            'P2_TGR',
            'P3_THIRD_PARTY',
            'P4_SERNAGEOMIN',
            'P5_KYC',
            'P6_ENAMI',
            'P7_COMPRADORES',
            'UBICACION',
        ];
        for (const b of buckets) {
            expect(screen.getByTestId(`matrix-row-${b}`)).toBeTruthy();
        }

        // Debe reportar CON BRECHAS (ELIGIBLE_WITH_GAPS), nunca HABILITADA optimista
        expect(screen.getByTestId('overview-real-eligibility').textContent).toContain(
            'CON BRECHAS'
        );
        expect(screen.getByTestId('overview-real-eligibility').textContent).not.toContain(
            'HABILITADA'
        );

        // No debe mostrar "Dominio propio vigente" ni asumir PROPIO sin primaryTenure/ownershipSummary
        const text = container.textContent || '';
        expect(text).not.toContain('Dominio propio vigente');
        expect(text).not.toContain('Vigencia dominio propio');

        // Salto arrow_forward desde P2_TGR enfoca find-tgr-rol-1 en PATENTE
        const p2Row = screen.getByTestId('matrix-row-P2_TGR');
        const jumpBtn = p2Row.querySelector('button');
        expect(jumpBtn).toBeTruthy();
        fireEvent.click(jumpBtn!);
        expect(onJumpToTab).toHaveBeenCalledWith('PATENTE', 'find-tgr-rol-1');

        // Cero tokens prohibidos visibles en interfaz
        expect(text).not.toMatch(/\b(IA|AI|Gemini|CAS|HITL)\b/);
    });

    it('muestra Bloques 06/07 si constan en legalDocuments aunque falte enamiSummary/buyersSummary', () => {
        const project = buildMinimalProject();
        render(
            <I18nextProvider i18n={i18n}>
                <FaenaOverviewTab
                    project={project}
                    tenures={[]}
                    alerts={[]}
                    legalDocuments={[
                        {
                            documentCategory: 'ENAMI_PADRON',
                            casSha256: 'a'.repeat(64),
                            originalBytes: 100000,
                            optimizedBytes: 50000,
                            savingsPct: 50,
                        },
                        {
                            documentCategory: 'PRIVATE_BUYER_CONTRACT',
                            casSha256: 'b'.repeat(64),
                            originalBytes: 100000,
                            optimizedBytes: 60000,
                            savingsPct: 40,
                        },
                    ]}
                />
            </I18nextProvider>
        );
        expect(screen.getByText('ENAMI')).toBeTruthy();
        expect(screen.getByText('COMPRADORES')).toBeTruthy();
    });

    it('helpers unificados alineados con semántica server (BLOCKED_LEGAL, ELIGIBLE_WITH_GAPS, DUE_MARCH, AGING_61_75/76_90, bisiesto)', () => {
        const base = buildMinimalProject();

        const criticalNonBlocking: PillarFinding[] = [
            {
                findingId: 'f1',
                kind: 'MISSING_CRITICAL',
                severity: 'CRITICAL',
                ruleCode: 'ROL_NACIONAL_MINERO_MISSING',
                pillarId: 'P2_TGR',
                field: 'rolNacionalMinero',
                sources: [],
                remediationTab: 'PATENTE',
                blockingOperation: false,
                status: 'OPEN',
                title: 'Falta Rol',
            },
        ];
        expect(resolveProjectRealEligibility(base, [], criticalNonBlocking)).toBe(
            'ELIGIBLE_WITH_GAPS'
        );

        const blockingAlert: ComplianceAlert[] = [
            {
                alertId: 'a1',
                tenantId: 'tenant-test-01',
                projectId: 'proj-matrix-01',
                category: 'SERNAGEOMIN_RESOLUTION',
                ruleCode: 'DM_EXCEEDS_1000_TPM_DS1_2024',
                severity: 'CRITICAL',
                blocking: true,
                title: 'DM supera 1000 t/mes',
                status: 'OPEN',
            },
        ];
        expect(resolveProjectRealEligibility(base, blockingAlert, [])).toBe('BLOCKED_LEGAL');
        expect(resolveAlertTargetTab(blockingAlert[0])).toBe('INSTRUMENTO');

        // Bisiesto + duración relativa
        expect(addYearsPreservingLeap('2024-02-29', 4)).toBe('2028-02-29');
        expect(addYearsPreservingLeap('2024-02-29', 1)).toBe('2025-02-28');
        expect(
            deriveInstrumentExpiryLocal({
                notificationDate: '2024-02-29',
                rawText: 'Vigencia de cuatro años contados desde la notificación.',
            })
        ).toEqual({ expiryDate: '2028-02-29', expiryBasis: 'RELATIVE_FROM_NOTIFICATION' });

        // TGR DUE_MARCH antes de 31 de marzo
        const mar15 = Date.UTC(2026, 2, 15);
        expect(evaluateTgrPatentClientStatus([2025], mar15).status).toBe('DUE_MARCH');

        // CDV AGING_61_75 y AGING_76_90
        const d65 = new Date(Date.now() - 65 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const d80 = new Date(Date.now() - 80 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        expect(evaluateCdvFreshness(d65).level).toBe('AGING_61_75');
        expect(evaluateCdvFreshness(d80).level).toBe('AGING_76_90');
    });
});
