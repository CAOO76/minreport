import { describe, it, expect } from 'vitest';
import {
    computeCanonicalPayloadHash,
    validateStepUpOutboundPayload,
} from '../b2bProjectsService';
import {
    ProjectOnboardingCommitPayloadSchema,
    type ProjectOnboardingCommitPayload,
} from '../../contracts/mining-projects.contracts';

describe('b2bProjectsService Step-Up SHA-256 parity', () => {
    it('preserves exact SHA-256 hash parity without Zod .default() mutation on onboarding commit', async () => {
        // Payload real de alta de faena omitiendo campos con .default(...)
        // (countryCode, projectCode, region, commune, mineralTargets, clarificationDocuments,
        // instrumentDigest.criticalFacts / extractedDeadlines / extractedMedia, etc.)
        const onboardingBasePayload: Omit<
            ProjectOnboardingCommitPayload,
            'confirmationKeyword' | 'stepUpProof'
        > = {
            projectName: 'Faena Cielo Negro Sur',
            geoFix: {
                lat: -27.3665,
                lng: -70.3322,
                capturedAt: '2026-12-15T12:00:00.000Z',
                source: 'MANUAL_INPUT',
                utm: {
                    zone: 19,
                    band: 'J',
                    hemisphere: 'S',
                    eastingM: 368180.12,
                    northingM: 6972010.34,
                    epsg: 'EPSG:32719',
                    formatted: '19J 368180.12 mE 6972010.34 mN',
                },
            },
            tenure: {
                concessionName: 'PALOMA DOS 1 AL 14',
                rolNacionalMinero: '0220174689',
                surfaceHa: 52,
                cdvCasSha256: 'a'.repeat(64),
                cdvIssueDate: '2026-12-01',
                registeredOwnerName: 'MINERA CIELO NEGRO SPA',
                registeredOwnerTaxId: '76.123.456-0',
            },
            cdvDocument: {
                casSha256: 'a'.repeat(64),
                fileName: 'CDV_PALOMA_DOS.pdf',
                originalBytes: 245_000,
                optimizedBytes: 84_200,
                savingsPct: 65.6,
            },
            declaredOwnershipMode: 'OWNED',
            instrumentCategory: 'PEC',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: {
                resolutionNumber: 'RES-EX-1420/2026',
                resolutionDate: '2026-06-15',
                expiryDate: '2029-12-31',
                authorizedMonthlyTpm: 4500,
                resolutionCasSha256: 'b'.repeat(64),
            },
            instrumentDigest: {
                instrumentCategory: 'PEC',
                resolutionNumber: 'RES-EX-1420/2026',
                resolutionDate: '2026-06-15',
                expiryDate: '2029-12-31',
                authorizedMonthlyTpm: 4500,
                casSha256: 'b'.repeat(64),
                fileName: 'PEC_RESOLUCION_1420.pdf',
                originalBytes: 512_000,
                optimizedBytes: 140_000,
                savingsPct: 72.7,
            },
        };

        const hashChallenge = await computeCanonicalPayloadHash(onboardingBasePayload);

        const wireBody = validateStepUpOutboundPayload(ProjectOnboardingCommitPayloadSchema, {
            ...onboardingBasePayload,
            confirmationKeyword: 'ACTUALIZAR',
            stepUpProof: 'stp_1234567890abcdef',
        });

        expect('clarificationDocuments' in wireBody).toBe(false);
        expect('countryCode' in wireBody).toBe(false);
        expect('projectCode' in wireBody).toBe(false);
        expect('mineralTargets' in wireBody).toBe(false);
        expect(wireBody.instrumentDigest).toBeTruthy();
        expect('extractedMedia' in (wireBody.instrumentDigest as Record<string, unknown>)).toBe(false);
        expect('criticalFacts' in (wireBody.instrumentDigest as Record<string, unknown>)).toBe(false);
        expect('extractedDeadlines' in (wireBody.instrumentDigest as Record<string, unknown>)).toBe(false);

        // Réplica exacta de requestJson + computeCanonicalRequestStepUpHash
        const serverCanonicalBody: Record<string, unknown> = { ...(wireBody as Record<string, unknown>) };
        delete serverCanonicalBody.stepUpProof;
        delete serverCanonicalBody.confirmationKeyword;
        delete serverCanonicalBody.confirmKeyword;

        const hashWire = await computeCanonicalPayloadHash(serverCanonicalBody);
        expect(hashWire).toBe(hashChallenge);
    });

    it('throws coded error INVALID_PAYLOAD when projectName is empty', () => {
        let caught: (Error & { code?: string }) | undefined;
        try {
            validateStepUpOutboundPayload(ProjectOnboardingCommitPayloadSchema, {
                projectName: '',
                instrumentCategory: 'PEC',
                confirmationKeyword: 'ACTUALIZAR',
                stepUpProof: 'stp_1234567890abcdef',
            });
        } catch (err) {
            caught = err as Error & { code?: string };
        }

        expect(caught).toBeInstanceOf(Error);
        expect(caught?.code).toBe('INVALID_PAYLOAD');
    });
});
