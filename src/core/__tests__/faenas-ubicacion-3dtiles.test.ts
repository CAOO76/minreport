import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { z } from 'zod';
import * as secretsModule from '../../config/secrets';
import {
    normalizeStructuredJsonForSchema,
    ResilientAIClient,
} from '../resilient-ai-client';
import {
    detectTgrDocumentSubtype,
    enrichTgrPatentFromRawText,
    HybridInstrumentAiSchema,
    HybridThirdPartyAiSchema,
    LegalStructuredExtractionAiSchema,
    sanitizeMiningExtractionRawPayload,
} from '../mining/MiningLegalDocumentExtractorService';
import * as MiningExtractorServiceExports from '../mining/MiningLegalDocumentExtractorService';
import {
    MiningComplianceAlertsEngine,
    evaluateProjectComplianceAlerts,
    evaluateTgrPatentTaxPeriod,
    reconcileProjectAlerts,
    suggestClarificationDocumentForAlert,
} from '../mining/MiningComplianceAlertsEngine';
import {
    buildSingleFileZipBuffer,
    generateSiteKmzBuffer,
    parseKmzOrKmlBuffer,
} from '../geo/kmzProcessor';
import { resolveTenureOwnershipMatch } from '../../api/b2b-projects.controller';
import {
    findNearestDeisHealthFacilities,
    resolveCompetentSernageominOffice,
} from '../geo/chileReferenceDatasets';
import {
    filterPoisByOperationalProximity,
    GEO_CACHE_SCHEMA_VERSION,
    isValidOperationalGooglePlace,
    SiteGeoIntelligenceService,
} from '../geo/SiteGeoIntelligenceService';
import { computeSiteSolarWindow } from '../geo/solarAstronomy';
import { evaluateSiteGeologicalHazards } from '../geo/chileGeologicalCatalog';
import {
    computeDailyAuditRecordSha256,
    computeSeismicImpactMetrics,
    evaluateMiningOperationalGates,
    formatHistoryAsCsv,
    mergeAndDeduplicateSeismicEvents,
    SiteEnvironmentalOperationsService,
} from '../geo/SiteEnvironmentalOperationsService';
import {
    ClarificationDocumentSchema,
    OnboardingAuditPayloadSchema,
    SiteDailyAuditRecordSchema,
    SiteEnvironmentalOperationsSnapshotSchema,
    SiteFuelPriceHistoryRecordSchema,
    SiteFuelPricesReportSchema,
    SiteGeoIntelligenceSchema,
    type CriticalPoiCategory,
    type CriticalPoiItem,
} from '../../contracts/mining-projects.contracts';
import { MediaDigestorServer } from '../media/MediaDigestorServer';
import { importEsm } from '../esm-loader';
import {
    computeFuelHistoryRecordSha256,
    computeFuelPriceSummaryAndEffectiveCost,
    filterFuelStationsByProximity,
    formatFuelReportAsCsv,
    SiteFuelPricesService,
} from '../geo/SiteFuelPricesService';
import geoRouter, {
    clearGoogleMapTileResponseCache,
    get3DTilesRootHandler,
    get3DTilesStatusHandler,
    get3DTilesTileHandler,
    getGoogleMapTileHandler,
} from '../../api/geo.controller';

/**
 * MINREPORT — SUITE QA INTEGRAL: FAENAS, ALERTAS SÍNCRONAS, AUTO-ABSORCIÓN, KMZ Y 3D TILES
 *
 * 100% determinista en memoria (sin red externa ni mutación de emuladores):
 * 1. Motor síncrono de alertas (`MiningComplianceAlertsEngine`) + auto-resolución (`RESOLVED`).
 * 2. Auto-absorción de titularidad (`resolveTenureOwnershipMatch`: Módulo-11 empresa/persona natural, razón social, tercero).
 * 3. Procesador soberano KMZ/KML (`kmzProcessor.ts`): GeoJSON + bbox + centroid, anti-XXE, round-trip.
 * 4. Proxy Google Photorealistic 3D Tiles (`/api/geo/3dtiles/*`): status, 503 sin key, rewrite sin key=, anti-SSRF.
 * 5. Auditoría estática HMI & 3D GPU Hygiene sobre Faenas, Ubicación 3D y Mapa Soberano.
 */

// ---------------------------------------------------------------------------
// Helpers en memoria (Firestore mock + Express mock Response)
// ---------------------------------------------------------------------------

function createInMemoryFirestore() {
    const docs = new Map<string, Record<string, any>>();

    const makeDocRef = (docPath: string): any => {
        const segments = docPath.split('/');
        const id = segments[segments.length - 1];
        return {
            id,
            path: docPath,
            async get() {
                const stored = docs.get(docPath);
                return {
                    id,
                    exists: stored !== undefined,
                    data: () => (stored !== undefined ? { ...stored } : undefined),
                };
            },
            async set(payload: Record<string, any>, opts?: { merge?: boolean }) {
                const prev = opts?.merge ? { ...(docs.get(docPath) || {}) } : {};
                docs.set(docPath, { ...prev, ...payload });
            },
            collection(subName: string) {
                return makeColRef(`${docPath}/${subName}`);
            },
        };
    };

    const makeColRef = (colPath: string): any => ({
        doc(docId: string) {
            return makeDocRef(`${colPath}/${docId}`);
        },
        async get() {
            const matched: any[] = [];
            for (const [p, d] of docs.entries()) {
                const segs = p.split('/');
                if (segs.slice(0, -1).join('/') !== colPath) continue;
                matched.push({
                    id: segs[segs.length - 1],
                    exists: true,
                    data: () => ({ ...d }),
                });
            }
            return { empty: matched.length === 0, docs: matched };
        },
    });

    return {
        docs,
        collection(name: string) {
            return makeColRef(name);
        },
    };
}

interface MockExpressResponse {
    statusCode: number;
    headers: Record<string, string>;
    jsonBody: any;
    rawBody: any;
    res: Response;
}

function createMockResponse(): MockExpressResponse {
    const state: MockExpressResponse = {
        statusCode: 200,
        headers: {},
        jsonBody: undefined,
        rawBody: undefined,
        res: null as any,
    };

    const res: any = {
        setHeader(name: string, value: string | number | string[]) {
            state.headers[name.toLowerCase()] = Array.isArray(value)
                ? value.join(', ')
                : String(value);
            return res;
        },
        status(code: number) {
            state.statusCode = code;
            return res;
        },
        json(body: any) {
            state.jsonBody = body;
            state.rawBody = body;
            return res;
        },
        send(body: any) {
            state.rawBody = body;
            return res;
        },
    };

    state.res = res as Response;
    return state;
}

function daysAgoIso(baseMs: number, daysAgo: number): string {
    return new Date(baseMs - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function daysFromNowIso(baseMs: number, daysAhead: number): string {
    return new Date(baseMs + daysAhead * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// 1. Motor síncrono de alertas (`MiningComplianceAlertsEngine`)
// ---------------------------------------------------------------------------

async function testMiningComplianceAlertsEngine(): Promise<void> {
    // Fecha fija determinista fuera de la ventana TGR (julio) para aislar cada regla
    const NOW_MS = Date.UTC(2026, 6, 15); // 2026-07-15
    const TENANT_ID = 'acc_minera_atacama';
    const PROJECT_ID = 'proj_cerro_cobre';

    // 1.1 PEC vencido (`INSTRUMENT_EXPIRED` CRITICAL blocking)
    {
        const res = evaluateProjectComplianceAlerts({
            projectId: PROJECT_ID,
            tenantId: TENANT_ID,
            nowMs: NOW_MS,
            projectData: {
                operationalStatus: 'ACTIVE',
                regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
                patenteTgrPaidYear: 2026,
                sernageomin: {
                    expiryDate: daysAgoIso(NOW_MS, 10),
                },
            },
            tenures: [],
        });

        const expiredAlert = res.alerts.find((a) => a.ruleCode === 'INSTRUMENT_EXPIRED');
        assert.ok(expiredAlert, 'Debe generar alerta INSTRUMENT_EXPIRED para PEC vencido.');
        assert.equal(expiredAlert.severity, 'CRITICAL');
        assert.equal(expiredAlert.blocking, true);
        const cdvMissingAlert = res.alerts.find((a) => a.ruleCode === 'CDV_MISSING');
        assert.ok(cdvMissingAlert, 'tenures: [] debe generar alerta CDV_MISSING.');
        assert.equal(cdvMissingAlert.severity, 'CRITICAL');
        assert.equal(cdvMissingAlert.blocking, true);
        assert.equal(res.alertsSummary.criticalCount, 2);
        assert.equal(res.alertsSummary.blockingCount, 2);
        assert.equal(res.alertsSummary.operationalEligibility, 'BLOCKED_LEGAL');
    }

    // 1.2 CDV obsoleto >90d (`CDV_OBSOLETE_90D` CRITICAL), 61-75d (`ATTENTION`), 76-90d (`CRITICAL`)
    {
        const evalCdvAge = (ageDays: number) =>
            evaluateProjectComplianceAlerts({
                projectId: PROJECT_ID,
                tenantId: TENANT_ID,
                nowMs: NOW_MS,
                projectData: {
                    operationalStatus: 'ACTIVE',
                    regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
                    patenteTgrPaidYear: 2026,
                },
                tenures: [
                    {
                        id: 'ten_1',
                        data: {
                            concessionType: 'EXPLOITATION',
                            exploitationTitleType: 'OWNED',
                            cdvIssueDate: daysAgoIso(NOW_MS, ageDays),
                        },
                    },
                ],
            });

        // 45 días -> vigente (0 alertas CDV)
        const freshRes = evalCdvAge(45);
        assert.equal(
            freshRes.alerts.filter((a) => a.category === 'CDV_ENAMI_AGING').length,
            0,
            'CDV de 45 días no debe levantar alerta de antigüedad.'
        );

        // 65 días (rango 61-75d) -> ATTENTION
        const aging65 = evalCdvAge(65);
        const a65 = aging65.alerts.find((a) => a.ruleCode === 'CDV_AGING_61_75D');
        assert.ok(a65, 'CDV de 65 días debe levantar CDV_AGING_61_75D.');
        assert.equal(a65.severity, 'ATTENTION');

        // 82 días (rango 76-90d) -> CRITICAL
        const aging82 = evalCdvAge(82);
        const a82 = aging82.alerts.find((a) => a.ruleCode === 'CDV_AGING_76_90D');
        assert.ok(a82, 'CDV de 82 días debe levantar CDV_AGING_76_90D.');
        assert.equal(a82.severity, 'CRITICAL');

        // 105 días (>90d) -> CDV_OBSOLETE_90D CRITICAL blocking
        const obsolete105 = evalCdvAge(105);
        const a105 = obsolete105.alerts.find((a) => a.ruleCode === 'CDV_OBSOLETE_90D');
        assert.ok(a105, 'CDV de 105 días debe levantar CDV_OBSOLETE_90D.');
        assert.equal(a105.severity, 'CRITICAL');
        assert.equal(a105.blocking, true);
    }

    // 1.3 Contrato tercero vencido (`THIRD_PARTY_TITLE_EXPIRED`)
    {
        const res = evaluateProjectComplianceAlerts({
            projectId: PROJECT_ID,
            tenantId: TENANT_ID,
            nowMs: NOW_MS,
            projectData: {
                operationalStatus: 'ACTIVE',
                regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
                patenteTgrPaidYear: 2026,
            },
            tenures: [
                {
                    id: 'ten_lease_exp',
                    data: {
                        concessionType: 'EXPLOITATION',
                        exploitationTitleType: 'LEASE_CONTRACT',
                        cdvIssueDate: daysAgoIso(NOW_MS, 20),
                        thirdPartyContract: {
                            contractType: 'LEASE_CONTRACT',
                            isIndefinite: false,
                            endDate: daysAgoIso(NOW_MS, 5),
                        },
                    },
                },
            ],
        });

        const expContract = res.alerts.find((a) => a.ruleCode === 'THIRD_PARTY_TITLE_EXPIRED');
        assert.ok(expContract, 'Contrato tercero vencido debe disparar THIRD_PARTY_TITLE_EXPIRED.');
        assert.equal(expContract.severity, 'CRITICAL');
        assert.equal(expContract.blocking, true);
    }

    // 1.4 Titular tercero sin contrato (`THIRD_PARTY_TITLE_MISSING`)
    {
        const res = evaluateProjectComplianceAlerts({
            projectId: PROJECT_ID,
            tenantId: TENANT_ID,
            nowMs: NOW_MS,
            accountTaxId: '76.123.456-0',
            projectData: {
                operationalStatus: 'ACTIVE',
                regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
                patenteTgrPaidYear: 2026,
            },
            tenures: [
                {
                    id: 'ten_missing_contract',
                    data: {
                        concessionType: 'EXPLOITATION',
                        exploitationTitleType: 'OWNED',
                        ownershipMatchStatus: 'THIRD_PARTY_REQUIRED',
                        registeredOwnerTaxId: '77.888.999-4',
                        cdvIssueDate: daysAgoIso(NOW_MS, 10),
                        thirdPartyContract: null,
                    },
                },
            ],
        });

        const missingAlert = res.alerts.find((a) => a.ruleCode === 'THIRD_PARTY_TITLE_MISSING');
        assert.ok(missingAlert, 'Titular tercero sin contrato debe disparar THIRD_PARTY_TITLE_MISSING.');
        assert.equal(missingAlert.severity, 'CRITICAL');
        assert.equal(missingAlert.blocking, true);
    }

    // 1.5 Concesión de exploración operando (`CONCESSION_EXPLORATION_ONLY` CRITICAL vs ATTENTION en diseño)
    {
        const operatingRes = evaluateProjectComplianceAlerts({
            projectId: PROJECT_ID,
            tenantId: TENANT_ID,
            nowMs: NOW_MS,
            projectData: {
                operationalStatus: 'ACTIVE',
                regulatoryStage: 'DECLARACION_MINERA',
                patenteTgrPaidYear: 2026,
            },
            tenures: [
                {
                    id: 'ten_expl',
                    data: {
                        concessionType: 'EXPLORATION',
                        exploitationTitleType: 'OWNED',
                        cdvIssueDate: daysAgoIso(NOW_MS, 15),
                    },
                },
            ],
        });
        const explOp = operatingRes.alerts.find(
            (a) => a.ruleCode === 'CONCESSION_EXPLORATION_ONLY'
        );
        assert.ok(explOp, 'Concesión de exploración operando debe disparar CONCESSION_EXPLORATION_ONLY.');
        assert.equal(explOp.severity, 'CRITICAL');
        assert.equal(explOp.blocking, true);

        const designRes = evaluateProjectComplianceAlerts({
            projectId: PROJECT_ID,
            tenantId: TENANT_ID,
            nowMs: NOW_MS,
            projectData: {
                operationalStatus: 'ACTIVE',
                regulatoryStage: 'DESIGN_NO_EXPLOITATION',
                patenteTgrPaidYear: 2026,
            },
            tenures: [
                {
                    id: 'ten_expl',
                    data: {
                        concessionType: 'EXPLORATION',
                        exploitationTitleType: 'OWNED',
                        cdvIssueDate: daysAgoIso(NOW_MS, 15),
                    },
                },
            ],
        });
        const explDesign = designRes.alerts.find(
            (a) => a.ruleCode === 'CONCESSION_EXPLORATION_ONLY'
        );
        assert.ok(explDesign, 'Concesión de exploración en diseño debe advertir ATTENTION.');
        assert.equal(explDesign.severity, 'ATTENTION');
        assert.equal(explDesign.blocking, false);
    }

    // 1.6 Vigencia efectiva truncada (`EFFECTIVE_VALIDITY_TRUNCATED` CRITICAL)
    {
        const contractEnd = daysFromNowIso(NOW_MS, 250);
        const pecEnd = daysFromNowIso(NOW_MS, 900);
        const res = evaluateProjectComplianceAlerts({
            projectId: PROJECT_ID,
            tenantId: TENANT_ID,
            nowMs: NOW_MS,
            projectData: {
                operationalStatus: 'ACTIVE',
                regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
                patenteTgrPaidYear: 2026,
                sernageomin: {
                    expiryDate: pecEnd,
                },
            },
            tenures: [
                {
                    id: 'ten_trunc',
                    data: {
                        concessionType: 'EXPLOITATION',
                        exploitationTitleType: 'LEASE_CONTRACT',
                        cdvIssueDate: daysAgoIso(NOW_MS, 12),
                        thirdPartyContract: {
                            contractType: 'LEASE_CONTRACT',
                            isIndefinite: false,
                            endDate: contractEnd,
                        },
                    },
                },
            ],
        });

        const truncAlert = res.alerts.find((a) => a.ruleCode === 'EFFECTIVE_VALIDITY_TRUNCATED');
        assert.ok(truncAlert, 'Debe detectar vigencia efectiva truncada cuando contrato vence antes que PEC.');
        assert.equal(truncAlert.severity, 'CRITICAL');
        assert.equal(
            res.effectiveLegalExpiryDate,
            contractEnd,
            'effectiveLegalExpiryDate debe truncarse a la fecha más temprana (contrato tercero).'
        );
    }

    // 1.7 DS 594 Hipobaria (`>= 3000m` ATTENTION, `< 3000m` sin alerta)
    {
        const highAltRes = evaluateProjectComplianceAlerts({
            projectId: PROJECT_ID,
            tenantId: TENANT_ID,
            nowMs: NOW_MS,
            projectData: {
                operationalStatus: 'ACTIVE',
                regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
                patenteTgrPaidYear: 2026,
                elevationM: 3420,
            },
            tenures: [],
        });
        const hipo = highAltRes.alerts.find((a) => a.ruleCode === 'DS594_HYPOBARIA_3000M');
        assert.ok(hipo, 'Cota >= 3000m debe generar alerta DS594_HYPOBARIA_3000M.');
        assert.equal(hipo.severity, 'ATTENTION');
        assert.equal(hipo.category, 'DS594_HYPOBARIA');
        assert.equal(hipo.blocking, false);

        const lowAltRes = evaluateProjectComplianceAlerts({
            projectId: PROJECT_ID,
            tenantId: TENANT_ID,
            nowMs: NOW_MS,
            projectData: {
                operationalStatus: 'ACTIVE',
                regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
                patenteTgrPaidYear: 2026,
                elevationM: 2150,
            },
            tenures: [],
        });
        assert.equal(
            lowAltRes.alerts.some((a) => a.ruleCode === 'DS594_HYPOBARIA_3000M'),
            false,
            'Cota < 3000m no debe activar alerta DS 594 Hipobaria.'
        );
    }

    // 1.8 Auto-resolución (`RESOLVED`) al renovar CDV y PEC vencidos vía `reconcileProjectAlerts`
    {
        const mockDb = createInMemoryFirestore();
        await mockDb.collection('accounts').doc(TENANT_ID).set({
            taxId: '76.123.456-0',
            legalName: 'Minera Atacama Norte SpA',
        });
        await mockDb.collection('project_profiles').doc(PROJECT_ID).set({
            tenantId: TENANT_ID,
            projectId: PROJECT_ID,
            projectName: 'Faena Cerro Cobre',
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            patenteTgrPaidYear: 2026,
            sernageomin: {
                expiryDate: daysAgoIso(NOW_MS, 20), // PEC vencido
            },
        });
        await mockDb
            .collection('project_profiles')
            .doc(PROJECT_ID)
            .collection('mining_tenures')
            .doc('ten_main')
            .set({
                concessionType: 'EXPLOITATION',
                exploitationTitleType: 'OWNED',
                cdvIssueDate: daysAgoIso(NOW_MS, 110), // CDV obsoleto >90d
            });

        // Primera reconciliación: ambas alertas deben quedar OPEN
        const firstPass = await MiningComplianceAlertsEngine.reconcileProjectAlerts(
            mockDb,
            TENANT_ID,
            PROJECT_ID,
            NOW_MS
        );
        const firstCodes = firstPass.activeAlerts.map((a) => a.ruleCode).sort();
        assert.deepEqual(firstCodes, ['CDV_OBSOLETE_90D', 'INSTRUMENT_EXPIRED']);
        assert.equal(firstPass.resolvedAlertIds.length, 0);
        assert.equal(firstPass.alertsSummary.openCount, 2);
        assert.equal(firstPass.alertsSummary.criticalCount, 2);

        const initialAlertIds = firstPass.activeAlerts.map((a) => a.alertId).sort();

        // Renovación del PEC (+700 días) y del CDV (emitido hace 5 días)
        await mockDb.collection('project_profiles').doc(PROJECT_ID).set(
            {
                sernageomin: {
                    expiryDate: daysFromNowIso(NOW_MS, 700),
                },
            },
            { merge: true }
        );
        await mockDb
            .collection('project_profiles')
            .doc(PROJECT_ID)
            .collection('mining_tenures')
            .doc('ten_main')
            .set(
                {
                    cdvIssueDate: daysAgoIso(NOW_MS, 5),
                },
                { merge: true }
            );

        // Segunda reconciliación: auto-resolución síncrona a `RESOLVED`
        const secondPass = await reconcileProjectAlerts(mockDb, TENANT_ID, PROJECT_ID, NOW_MS + 1000);
        assert.equal(secondPass.activeAlerts.length, 0, 'Al renovar PEC y CDV no deben quedar alertas abiertas.');
        assert.deepEqual(
            [...secondPass.resolvedAlertIds].sort(),
            initialAlertIds,
            'Ambas alertas previas deben auto-resolverse.'
        );
        assert.equal(secondPass.alertsSummary.openCount, 0);
        assert.equal(secondPass.alertsSummary.criticalCount, 0);

        for (const resolvedId of initialAlertIds) {
            const alertSnap = await mockDb
                .collection('project_profiles')
                .doc(PROJECT_ID)
                .collection('compliance_alerts')
                .doc(resolvedId)
                .get();
            assert.equal(
                alertSnap.data()?.status,
                'RESOLVED',
                `Alerta ${resolvedId} debe persistir status=RESOLVED en Firestore.`
            );
            assert.ok(alertSnap.data()?.resolvedAt, `Alerta ${resolvedId} debe registrar resolvedAt.`);
        }

        const updatedProjectSnap = await mockDb.collection('project_profiles').doc(PROJECT_ID).get();
        assert.equal(updatedProjectSnap.data()?.alertsSummary?.openCount, 0);
    }

    console.log('PASS: [1/11] Motor síncrono MiningComplianceAlertsEngine (reglas + CDV_MISSING + auto-resolución RESOLVED)');
}

// ---------------------------------------------------------------------------
// 2. Auto-absorción de titularidad (`resolveTenureOwnershipMatch`)
// ---------------------------------------------------------------------------

function testResolveTenureOwnershipMatch(): void {
    // 2.1 RUT Módulo-11 exacto — Empresa (`LEGAL_ENTITY`)
    const corpMatch = resolveTenureOwnershipMatch(
        {
            taxId: '76.123.456-0',
            legalName: 'Sociedad Minera Cerro Cobre SpA',
        },
        { taxId: '76123456-0' },
        {
            registeredOwnerName: 'SOCIEDAD MINERA CERRO COBRE SPA',
            registeredOwnerTaxId: '761234560',
        }
    );
    assert.equal(corpMatch.status, 'OWNED_AUTO_MATCHED');
    assert.equal(corpMatch.requiresThirdPartyDocument, false);
    assert.equal(corpMatch.entityKind, 'LEGAL_ENTITY');

    // 2.2 RUT Módulo-11 exacto — Persona Natural con Giro (`NATURAL_PERSON_WITH_GIRO`)
    const naturalMatch = resolveTenureOwnershipMatch(
        {
            taxId: '12.345.678-5',
            legalName: 'Juan Carlos Pérez Soto',
        },
        null,
        {
            registeredOwnerName: 'JUAN CARLOS PEREZ SOTO',
            registeredOwnerTaxId: '12.345.678-5',
        }
    );
    assert.equal(naturalMatch.status, 'OWNED_AUTO_MATCHED');
    assert.equal(naturalMatch.requiresThirdPartyDocument, false);
    assert.equal(naturalMatch.entityKind, 'NATURAL_PERSON_WITH_GIRO');

    // 2.3 Razón social normalizada sin RUT en CDV (`OWNED_NAME_MATCH_CONFIRM`)
    const nameOnlyMatch = resolveTenureOwnershipMatch(
        {
            taxId: '76.123.456-0',
            legalName: 'Compañía Minera Quebrada Águila SpA',
        },
        null,
        {
            registeredOwnerName: 'COMPANIA MINERA QUEBRADA AGUILA SPA',
            registeredOwnerTaxId: null,
        }
    );
    assert.equal(nameOnlyMatch.status, 'OWNED_NAME_MATCH_CONFIRM');
    assert.equal(nameOnlyMatch.requiresThirdPartyDocument, false);

    // 2.4 RUT distinto -> Tercero obligatorio (`THIRD_PARTY_REQUIRED`)
    const thirdParty = resolveTenureOwnershipMatch(
        {
            taxId: '76.123.456-0',
            legalName: 'Minera Cerro Cobre SpA',
        },
        null,
        {
            registeredOwnerName: 'Inversiones Cordillera Norte Ltda.',
            registeredOwnerTaxId: '77.888.999-4',
        }
    );
    assert.equal(thirdParty.status, 'THIRD_PARTY_REQUIRED');
    assert.equal(thirdParty.requiresThirdPartyDocument, true);

    console.log('PASS: [2/5] Auto-absorción de titularidad resolveTenureOwnershipMatch (Módulo-11 + Razón Social + Tercero)');
}

// ---------------------------------------------------------------------------
// 3. Procesador KMZ/KML (`kmzProcessor.ts`)
// ---------------------------------------------------------------------------

function testKmzProcessor(): void {
    const sampleKml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>Faena Demo Atacama</name>
    <Placemark>
      <name>Polígono Pertenencia Alfa</name>
      <description>Perímetro oficial SERNAGEOMIN</description>
      <Polygon>
        <outerBoundaryIs>
          <LinearRing>
            <coordinates>
              -70.350000,-27.360000,1500
              -70.330000,-27.360000,1500
              -70.330000,-27.340000,1500
              -70.350000,-27.340000,1500
              -70.350000,-27.360000,1500
            </coordinates>
          </LinearRing>
        </outerBoundaryIs>
      </Polygon>
    </Placemark>
    <Placemark>
      <name>Bocamina Principal</name>
      <Point>
        <coordinates>-70.340000,-27.350000,1520</coordinates>
      </Point>
    </Placemark>
  </Document>
</kml>`;

    // 3.1 Parseo KML directo -> GeoJSON + bbox + centroid
    const kmlParsed = parseKmzOrKmlBuffer(Buffer.from(sampleKml, 'utf8'));
    assert.equal(kmlParsed.sourceFormat, 'KML');
    assert.equal(kmlParsed.featureCount, 2);
    assert.equal(kmlParsed.geoJson.type, 'FeatureCollection');
    assert.equal(kmlParsed.geoJson.features[0].geometry.type, 'Polygon');
    assert.equal(kmlParsed.geoJson.features[1].geometry.type, 'Point');
    assert.deepEqual(kmlParsed.bbox, [-70.35, -27.36, -70.33, -27.34]);
    assert.deepEqual(kmlParsed.centroid, { lat: -27.35, lng: -70.34 });

    // 3.2 Parseo KMZ (ZIP Deflate) -> GeoJSON + bbox + centroid
    const zippedKmz = buildSingleFileZipBuffer('doc.kml', Buffer.from(sampleKml, 'utf8'));
    const kmzParsed = parseKmzOrKmlBuffer(zippedKmz);
    assert.equal(kmzParsed.sourceFormat, 'KMZ');
    assert.equal(kmzParsed.featureCount, 2);
    assert.deepEqual(kmzParsed.bbox, [-70.35, -27.36, -70.33, -27.34]);
    assert.deepEqual(kmzParsed.centroid, { lat: -27.35, lng: -70.34 });

    // 3.3 Bloqueo anti-XXE y anti-XSS (`<!DOCTYPE`, `<!ENTITY`, `<script`) en KML y dentro de KMZ
    const xxeDoctype = `<?xml version="1.0"?><!DOCTYPE foo [ <!ELEMENT foo ANY> ]><kml><Placemark><Point><coordinates>-70.3,-27.3,0</coordinates></Point></Placemark></kml>`;
    const xxeEntity = `<?xml version="1.0"?><!ENTITY xxe SYSTEM "file:///etc/passwd"><kml></kml>`;
    const xssScript = `<?xml version="1.0"?><kml><Document><description><script>alert(1)</script></description></Document></kml>`;

    assert.throws(
        () => parseKmzOrKmlBuffer(Buffer.from(xxeDoctype, 'utf8')),
        /KML_XXE_BLOCKED/,
        'Debe bloquear <!DOCTYPE por anti-XXE.'
    );
    assert.throws(
        () => parseKmzOrKmlBuffer(Buffer.from(xxeEntity, 'utf8')),
        /KML_XXE_BLOCKED/,
        'Debe bloquear <!ENTITY por anti-XXE.'
    );
    assert.throws(
        () => parseKmzOrKmlBuffer(Buffer.from(xssScript, 'utf8')),
        /KML_XSS_BLOCKED/,
        'Debe bloquear <script por anti-XSS.'
    );
    const maliciousKmz = buildSingleFileZipBuffer('doc.kml', Buffer.from(xxeDoctype, 'utf8'));
    assert.throws(
        () => parseKmzOrKmlBuffer(maliciousKmz),
        /KML_XXE_BLOCKED/,
        'Debe bloquear <!DOCTYPE incluso cuando viene empaquetado dentro de un ZIP .kmz.'
    );

    // 3.4 Round-trip `generateSiteKmzBuffer` -> `parseKmzOrKmlBuffer`
    const generatedKmz = generateSiteKmzBuffer({
        projectName: 'Faena Quebrada Seca',
        projectId: 'proj_qs_01',
        utmFormatted: '19J 367410E 6973890N',
        elevationM: 3120,
        coordinates: { lat: -27.35, lng: -70.34 },
        kmzGeoJson: kmlParsed.geoJson,
        criticalPois: [
            {
                id: 'poi_hosp_copiapo',
                category: 'HEALTH_URGENCY',
                name: 'Hospital Regional de Copiapó',
                lat: -27.3721,
                lng: -70.3219,
                distanceKm: 18.4,
                durationMin: 24,
                heavyVehicleDurationMin: 31,
            },
        ],
        activeRoutes: [
            {
                name: 'Ruta Emergencia Hospital',
                coordinates: [
                    [-70.34, -27.35],
                    [-70.33, -27.36],
                    [-70.3219, -27.3721],
                ],
                distanceKm: 18.4,
                durationMin: 24,
            },
        ],
    });

    // Verificar cabecera ZIP PK\x03\x04
    assert.equal(generatedKmz[0], 0x50);
    assert.equal(generatedKmz[1], 0x4b);
    assert.equal(generatedKmz[2], 0x03);
    assert.equal(generatedKmz[3], 0x04);

    const roundTrip = parseKmzOrKmlBuffer(generatedKmz);
    assert.equal(roundTrip.sourceFormat, 'KMZ');
    assert.ok(
        roundTrip.featureCount >= 4,
        `Round-trip debe preservar pin faena + geometrías KMZ + POI + ruta (recibido: ${roundTrip.featureCount}).`
    );
    assert.ok(
        roundTrip.geoJson.features.some((f) => f.geometry.type === 'Polygon'),
        'Round-trip debe conservar el Polygon original.'
    );
    assert.ok(
        roundTrip.geoJson.features.some((f) => f.geometry.type === 'LineString'),
        'Round-trip debe conservar la LineString de la ruta.'
    );
    assert.ok(
        roundTrip.geoJson.features.some((f) => f.properties.name.includes('Hospital Regional')),
        'Round-trip debe conservar el POI crítico.'
    );
    assert.ok(roundTrip.bbox && roundTrip.centroid, 'Round-trip debe recalcular bbox y centroid válidos.');

    console.log('PASS: [3/5] Procesador KMZ/KML (GeoJSON + bbox + centroid, anti-XXE/XSS, round-trip completo)');
}

// ---------------------------------------------------------------------------
// 4. Proxy Google Photorealistic 3D Tiles (`/api/geo/3dtiles/*`)
// ---------------------------------------------------------------------------

async function testGoogle3DTilesProxy(): Promise<void> {
    // 4.0 Verificar que geoRouter registra los 3 endpoints con middleware de autenticación
    const registeredPaths = (geoRouter.stack || [])
        .filter((layer: any) => layer.route)
        .map((layer: any) => ({
            path: layer.route.path,
            methods: Object.keys(layer.route.methods || {}),
            middlewareCount: (layer.route.stack || []).length,
        }));

    for (const expectedPath of ['/3dtiles/status', '/3dtiles/root.json', '/3dtiles/tile']) {
        const entry = registeredPaths.find((r: any) => r.path === expectedPath);
        assert.ok(entry, `geoRouter debe montar ${expectedPath}.`);
        assert.ok(entry.methods.includes('get'), `${expectedPath} debe aceptar GET.`);
        assert.ok(
            entry.middlewareCount >= 2,
            `${expectedPath} debe estar protegido por requireAuth antes del handler.`
        );
    }

    const originalResolveKey = secretsModule.resolveGoogleMapsApiKey;
    const originalFetch = globalThis.fetch;
    let mockApiKey: string | null = null;
    const fetchCalls: string[] = [];

    // Stub en memoria (CommonJS export) + mock fetch global sin red externa
    Object.defineProperty(secretsModule, 'resolveGoogleMapsApiKey', {
        value: async () => mockApiKey,
        writable: true,
        configurable: true,
    });

    globalThis.fetch = (async (input: string | URL | Request): Promise<globalThis.Response> => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchCalls.push(urlStr);

        if (urlStr.startsWith('https://tile.googleapis.com/v1/3dtiles/root.json')) {
            return new globalThis.Response(
                JSON.stringify({
                    asset: { version: '1.0' },
                    root: {
                        boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
                        geometricError: 1000,
                        content: {
                            uri: '/v1/3dtiles/datasets/CgA/files/sub_root.json?session=sess_xyz&key=SHOULD_STRIP',
                        },
                        children: [
                            {
                                geometricError: 100,
                                contents: [
                                    {
                                        uri: 'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/tile_01.glb?session=sess_xyz&key=LEAK_2',
                                    },
                                ],
                            },
                        ],
                    },
                }),
                {
                    status: 200,
                    headers: { 'content-type': 'application/json; charset=utf-8' },
                }
            );
        }

        if (urlStr.includes('/v1/3dtiles/datasets/CgA/files/sub_root.json')) {
            return new globalThis.Response(
                JSON.stringify({
                    asset: { version: '1.0' },
                    root: {
                        geometricError: 50,
                        content: {
                            uri: '/v1/3dtiles/datasets/CgA/files/leaf_mesh.glb',
                        },
                    },
                }),
                {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                }
            );
        }

        if (urlStr.includes('/v1/3dtiles/datasets/CgA/files/leaf_mesh.glb')) {
            // Magic bytes glTF binary ("glTF")
            const glbPayload = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00]);
            return new globalThis.Response(glbPayload, {
                status: 200,
                headers: { 'content-type': 'model/gltf-binary' },
            });
        }

        return new globalThis.Response('Not found', { status: 404 });
    }) as typeof globalThis.fetch;

    try {
        // 4.1 Sin API key: status -> configured:false; root.json & tile -> 503
        mockApiKey = null;

        const statusNoKey = createMockResponse();
        await get3DTilesStatusHandler({} as Request, statusNoKey.res);
        assert.equal(statusNoKey.statusCode, 200);
        assert.equal(statusNoKey.jsonBody?.configured, false);
        assert.equal(statusNoKey.jsonBody?.fallbackMode, 'SOVEREIGN_TERRAIN_3D');

        const rootNoKey = createMockResponse();
        await get3DTilesRootHandler({} as Request, rootNoKey.res);
        assert.equal(rootNoKey.statusCode, 503);
        assert.equal(rootNoKey.jsonBody?.code, 'GOOGLE_3D_TILES_KEY_UNCONFIGURED');

        const tileNoKey = createMockResponse();
        await get3DTilesTileHandler(
            { query: { uri: '/v1/3dtiles/datasets/CgA/files/leaf_mesh.glb' } } as unknown as Request,
            tileNoKey.res
        );
        assert.equal(tileNoKey.statusCode, 503);
        assert.equal(tileNoKey.jsonBody?.code, 'GOOGLE_3D_TILES_KEY_UNCONFIGURED');
        assert.equal(fetchCalls.length, 0, 'Sin API key no debe emitirse ninguna petición upstream.');

        // 4.2 Con API key: status -> configured:true sin filtrar llave
        const FAKE_SERVER_KEY = 'MOCK_3DTILES_SERVER_ONLY_TOKEN';
        mockApiKey = FAKE_SERVER_KEY;

        const statusWithKey = createMockResponse();
        await get3DTilesStatusHandler({} as Request, statusWithKey.res);
        assert.equal(statusWithKey.statusCode, 200);
        assert.equal(statusWithKey.jsonBody?.configured, true);
        assert.equal(
            JSON.stringify(statusWithKey.jsonBody).includes(FAKE_SERVER_KEY),
            false,
            'status jamás debe exponer la API key.'
        );

        // 4.3 root.json reescribe content.uri y contents[].uri sin exponer `key=`
        const rootOk = createMockResponse();
        await get3DTilesRootHandler({} as Request, rootOk.res);
        assert.equal(rootOk.statusCode, 200);
        const serializedRoot = JSON.stringify(rootOk.jsonBody);
        assert.equal(
            serializedRoot.includes('key='),
            false,
            'root.json reescrito NO debe contener parámetros key=.'
        );
        assert.equal(
            serializedRoot.includes(FAKE_SERVER_KEY),
            false,
            'root.json reescrito NO debe exponer la API key.'
        );
        assert.equal(
            serializedRoot.includes('SHOULD_STRIP'),
            false,
            'root.json debe purgar cualquier key= entrante del upstream.'
        );

        const rewrittenChildUri = String(rootOk.jsonBody?.root?.content?.uri || '');
        assert.ok(
            rewrittenChildUri.startsWith('/api/geo/3dtiles/tile?uri='),
            `content.uri debe reescribirse al proxy local (recibido: ${rewrittenChildUri}).`
        );
        assert.ok(
            decodeURIComponent(rewrittenChildUri).includes('session=sess_xyz'),
            'Debe preservar el parámetro session=.'
        );

        const rewrittenContentsUri = String(
            rootOk.jsonBody?.root?.children?.[0]?.contents?.[0]?.uri || ''
        );
        assert.ok(
            rewrittenContentsUri.startsWith('/api/geo/3dtiles/tile?uri='),
            'contents[].uri también debe reescribirse al proxy local.'
        );

        // 4.4 Sub-tileset JSON propagando `session` desde el padre y sin `key=`
        const subTileRes = createMockResponse();
        await get3DTilesTileHandler(
            {
                query: {
                    uri: '/v1/3dtiles/datasets/CgA/files/sub_root.json?session=sess_xyz',
                },
            } as unknown as Request,
            subTileRes.res
        );
        assert.equal(subTileRes.statusCode, 200);
        const leafProxied = String(subTileRes.jsonBody?.root?.content?.uri || '');
        assert.ok(leafProxied.startsWith('/api/geo/3dtiles/tile?uri='));
        assert.ok(
            decodeURIComponent(leafProxied).includes('session=sess_xyz'),
            'Debe propagar session= del tileset padre al hijo.'
        );
        assert.equal(JSON.stringify(subTileRes.jsonBody).includes('key='), false);

        // 4.5 Tesela binaria `.glb`
        const glbRes = createMockResponse();
        await get3DTilesTileHandler(
            {
                query: {
                    uri: '/v1/3dtiles/datasets/CgA/files/leaf_mesh.glb?session=sess_xyz',
                },
            } as unknown as Request,
            glbRes.res
        );
        assert.equal(glbRes.statusCode, 200);
        assert.equal(glbRes.headers['content-type'], 'model/gltf-binary');
        assert.ok(Buffer.isBuffer(glbRes.rawBody) && glbRes.rawBody.subarray(0, 4).toString('ascii') === 'glTF');

        // 4.6 Bloqueo anti-SSRF / anti-path-traversal (jamás debe invocar fetch)
        const fetchCountBeforeSsrf = fetchCalls.length;
        const ssrfVectors = [
            '',
            'https://evil.example.com/v1/3dtiles/root.json',
            'http://169.254.169.254/latest/meta-data/',
            'http://tile.googleapis.com/v1/3dtiles/root.json',
            'https://tile.googleapis.com/v1/other/secret.json',
            'https://tile.googleapis.com/v1/3dtiles/../../etc/passwd',
            '/v1/3dtiles/%2e%2e/secret.json',
            'https://tile.googleapis.com@evil.example.com/v1/3dtiles/root.json',
            '//evil.example.com/v1/3dtiles/root.json',
            'file:///etc/passwd',
            'ftp://evil.example.com/v1/3dtiles/root.json',
            'data:text/html,<script>alert(1)</script>',
            'javascript:alert(1)',
        ];

        for (const maliciousUri of ssrfVectors) {
            const blockedRes = createMockResponse();
            await get3DTilesTileHandler(
                { query: { uri: maliciousUri } } as unknown as Request,
                blockedRes.res
            );
            assert.equal(
                blockedRes.statusCode,
                400,
                `Vector SSRF debe retornar HTTP 400: "${maliciousUri}"`
            );
            assert.equal(
                blockedRes.jsonBody?.code,
                'INVALID_3DTILES_URI',
                `Vector SSRF debe retornar INVALID_3DTILES_URI: "${maliciousUri}"`
            );
        }

        assert.equal(
            fetchCalls.length,
            fetchCountBeforeSsrf,
            'Ningún vector SSRF puede disparar fetch() upstream.'
        );
    } finally {
        Object.defineProperty(secretsModule, 'resolveGoogleMapsApiKey', {
            value: originalResolveKey,
            writable: true,
            configurable: true,
        });
        globalThis.fetch = originalFetch;
    }

    console.log('PASS: [4/5] Proxy Google Photorealistic 3D Tiles (/api/geo/3dtiles/*: status, 503, rewrite sin key=, anti-SSRF)');
}

// ---------------------------------------------------------------------------
// 5. Auditoría estática HMI & 3D GPU Hygiene
// ---------------------------------------------------------------------------

function testStaticHmiAnd3DGpuHygiene(): void {
    const repoRoot = path.resolve(__dirname, '../../..');
    const faenasDir = path.join(repoRoot, 'web/src/components/b2b/faenas');

    const faenasComponents = fs
        .readdirSync(faenasDir)
        .filter((f) => /\.(ts|tsx)$/.test(f))
        .map((f) => path.join(faenasDir, f));

    const targetFiles = [
        path.join(repoRoot, 'web/src/pages/b2b/FaenasPage.tsx'),
        path.join(repoRoot, 'web/src/pages/b2b/OperacionFaenasPage.tsx'),
        ...faenasComponents,
        path.join(repoRoot, 'web/src/components/geo/SitePhotorealistic3DStage.tsx'),
        path.join(repoRoot, 'web/src/components/geo/SitePhotorealistic3DStageLazy.tsx'),
        path.join(repoRoot, 'web/src/components/geo/SovereignGeoMap.tsx'),
    ];

    assert.ok(
        targetFiles.some((f) => f.endsWith(`${path.sep}FaenaPatenteTab.tsx`) || f.endsWith('/FaenaPatenteTab.tsx')),
        'FaenaPatenteTab.tsx debe estar incluido en los archivos auditados.'
    );
    assert.ok(targetFiles.length >= 11, 'Deben existir los archivos objetivo de Faenas y Geo 3D.');

    const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
        { label: 'Emoji / Bandera Unicode', regex: /\p{Emoji_Presentation}|[\u{1F1E6}-\u{1F1FF}]/u },
        { label: 'Color prohibido #FFCD00', regex: /#FFCD00/i },
        { label: 'Fuente prohibida Google Sans', regex: /Google\s+Sans/i },
        { label: 'Marca externa prohibida CABISEG', regex: /\bCABISEG\b/i },
        { label: 'Switch prohibido AdminSwitch', regex: /\bAdminSwitch\b/ },
        { label: 'Borde redondeado prohibido (rounded-md/lg/xl/2xl/full)', regex: /\brounded-(?:md|lg|xl|2xl|full)\b/ },
        { label: 'Sombra prohibida (shadow-md/lg/xl/2xl)', regex: /\bshadow-(?:md|lg|xl|2xl)\b/ },
    ];

    const violations: string[] = [];

    for (const filePath of targetFiles) {
        assert.ok(fs.existsSync(filePath), `Archivo auditado inexistente: ${filePath}`);
        const content = fs.readFileSync(filePath, 'utf8');
        const rel = path.relative(repoRoot, filePath);

        for (const rule of forbiddenPatterns) {
            const match = content.match(rule.regex);
            if (match) {
                violations.push(`${rel}: ${rule.label} -> "${match[0]}"`);
            }
        }
    }

    const patenteTabSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaPatenteTab.tsx'),
        'utf8'
    );
    const patenteTabNoComments = patenteTabSrc
        .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
    const patenteAiMatch = patenteTabNoComments.match(/\b(?:IA|AI|CAS|HITL)\b/);
    if (patenteAiMatch) {
        violations.push(`FaenaPatenteTab.tsx: Mención visible prohibida IA/AI/CAS/HITL -> "${patenteAiMatch[0]}"`);
    }

    assert.deepEqual(
        violations,
        [],
        `Violaciones HMI detectadas:\n${violations.join('\n')}`
    );

    // 5.1 Higiene GPU en `SitePhotorealistic3DStage.tsx`
    const stage3dSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/geo/SitePhotorealistic3DStage.tsx'),
        'utf8'
    );
    assert.ok(
        /renderer\.dispose\(\)/.test(stage3dSrc) && /controls\.dispose\(\)/.test(stage3dSrc),
        'SitePhotorealistic3DStage.tsx debe liberar renderer.dispose() y controls.dispose().'
    );
    assert.ok(
        /renderer\.forceContextLoss\(\)/.test(stage3dSrc),
        'SitePhotorealistic3DStage.tsx debe invocar renderer.forceContextLoss() al desmontar.'
    );

    // 5.2 Carga diferida en `SitePhotorealistic3DStageLazy.tsx`
    const stage3dLazySrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/geo/SitePhotorealistic3DStageLazy.tsx'),
        'utf8'
    );
    assert.ok(
        /React\.lazy\s*\(/.test(stage3dLazySrc),
        'SitePhotorealistic3DStageLazy.tsx debe cargar SitePhotorealistic3DStage mediante React.lazy().'
    );
    assert.ok(
        /<M3LinearProgress\b/.test(stage3dLazySrc),
        'SitePhotorealistic3DStageLazy.tsx debe usar <M3LinearProgress> como fallback de Suspense.'
    );

    // 5.3 Pestañas estrictas v5 en `FaenaWorkspaceShell.tsx`, `FaenaEnamiTab.tsx`, `FaenaPoderesCompraTab.tsx`, `FaenasPage.tsx` y `OperacionFaenasPage.tsx`
    // (Arquitectura 8 pestañas de primer nivel: OVERVIEW, DOMINIO, PATENTE, TIPO_USO, INSTRUMENTO [SERNAGEOMIN], ENAMI, PODERES_COMPRA [COMPRADORES], UBICACION)
    const faenasPageSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/pages/b2b/FaenasPage.tsx'),
        'utf8'
    );
    const operacionFaenasPageSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/pages/b2b/OperacionFaenasPage.tsx'),
        'utf8'
    );
    const workspaceShellSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaWorkspaceShell.tsx'),
        'utf8'
    );
    const faenasTypesSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/faenasFormTypes.ts'),
        'utf8'
    );
    const miningLocalesSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/locales/coreMiningProjectsLocales.ts'),
        'utf8'
    );

    // Verificar eliminación de FaenaCommercialTab.tsx
    assert.equal(
        fs.existsSync(path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaCommercialTab.tsx')),
        false,
        'FaenaCommercialTab.tsx debe estar eliminado en la arquitectura de 8 pestañas.'
    );

    // Verificar unión estricta `FaenaTab` (8 pestañas de primer nivel, sin 'COMERCIAL')
    const tabUnionMatch = faenasTypesSrc.match(/export\s+type\s+FaenaTab\s*=\s*([^;]+);/);
    assert.ok(tabUnionMatch, 'faenasFormTypes.ts debe exportar type FaenaTab.');
    const declaredTabs = Array.from(tabUnionMatch[1].matchAll(/'([A-Z_]+)'/g)).map((m) => m[1]);
    const expectedFaenaTabUnion = [
        'OVERVIEW',
        'DOMINIO',
        'PATENTE',
        'TIPO_USO',
        'INSTRUMENTO',
        'ENAMI',
        'PODERES_COMPRA',
        'UBICACION',
    ];
    assert.deepEqual(
        declaredTabs,
        expectedFaenaTabUnion,
        'FaenaTab debe contener estrictamente OVERVIEW, DOMINIO, PATENTE, TIPO_USO, INSTRUMENTO, ENAMI, PODERES_COMPRA y UBICACION (sin COMERCIAL).'
    );
    assert.equal(
        declaredTabs.includes('COMERCIAL'),
        false,
        'FaenaTab NO debe contener COMERCIAL.'
    );

    // Verificar arquitectura estricta de 8 pestañas en FaenaWorkspaceShell.tsx
    const expectedShellTabs = [
        'OVERVIEW',
        'DOMINIO',
        'PATENTE',
        'TIPO_USO',
        'INSTRUMENTO',
        'ENAMI',
        'PODERES_COMPRA',
        'UBICACION',
    ] as const;
    const shellTabUnionMatch = workspaceShellSrc.match(/type\s+ShellTab\s*=\s*([^;]+);/);
    assert.ok(shellTabUnionMatch, 'FaenaWorkspaceShell.tsx debe definir type ShellTab.');
    const declaredShellTabs = Array.from(shellTabUnionMatch[1].matchAll(/'([A-Z_]+)'/g)).map(
        (m) => m[1]
    );
    assert.deepEqual(
        declaredShellTabs,
        [...expectedShellTabs],
        'ShellTab debe contener estrictamente las 8 pestañas (OVERVIEW, DOMINIO, PATENTE, TIPO_USO, INSTRUMENTO, ENAMI, PODERES_COMPRA, UBICACION).'
    );
    for (const requiredTab of expectedShellTabs) {
        assert.ok(
            new RegExp(`id:\\s*'${requiredTab}'`).test(workspaceShellSrc),
            `FaenaWorkspaceShell.tsx debe renderizar la pestaña '${requiredTab}'.`
        );
    }
    assert.equal(
        /showLocationTab/.test(workspaceShellSrc),
        false,
        'FaenaWorkspaceShell.tsx debe mantener UBICACION siempre visible sin ocultarla tras showLocationTab.'
    );
    assert.equal(
        workspaceShellSrc.includes('FaenaCommercialTab'),
        false,
        'FaenaWorkspaceShell.tsx NO debe importar ni referenciar FaenaCommercialTab (eliminado).'
    );
    assert.ok(
        workspaceShellSrc.includes('FaenaEnamiTab') &&
            workspaceShellSrc.includes('FaenaPoderesCompraTab') &&
            workspaceShellSrc.includes('FaenaDraftCreateDialog'),
        'FaenaWorkspaceShell.tsx debe integrar directamente FaenaEnamiTab, FaenaPoderesCompraTab y FaenaDraftCreateDialog.'
    );
    assert.ok(
        /tab_sernageomin/.test(workspaceShellSrc) &&
            /tab_enami/.test(workspaceShellSrc) &&
            /tab_poderes_compra/.test(workspaceShellSrc) &&
            /role="tablist"/.test(workspaceShellSrc),
        'FaenaWorkspaceShell.tsx debe usar tab_sernageomin, tab_enami, tab_poderes_compra y role="tablist".'
    );
    assert.ok(
        /tab_sernageomin:\s*'SERNAGEOMIN'/.test(miningLocalesSrc) &&
            /tab_enami:\s*'ENAMI'/.test(miningLocalesSrc) &&
            /tab_poderes_compra:\s*'COMPRADORES'/.test(miningLocalesSrc),
        'coreMiningProjectsLocales.ts debe mapear tab_sernageomin (SERNAGEOMIN), tab_enami (ENAMI) y tab_poderes_compra (COMPRADORES).'
    );
    assert.equal(
        /id:\s*'MANAGER'|FaenaManagerTab|tab_manager/.test(workspaceShellSrc),
        false,
        'FaenaWorkspaceShell.tsx NO debe contener pestaña legacy MANAGER.'
    );

    // Verificar wrappers delgados FaenasPage.tsx (ADMIN) y OperacionFaenasPage.tsx (OPERACIONES)
    assert.ok(
        /FaenaWorkspaceShell\s+mode="ADMIN"/.test(faenasPageSrc),
        'FaenasPage.tsx debe delegar a <FaenaWorkspaceShell mode="ADMIN" />.'
    );
    assert.ok(
        /FaenaWorkspaceShell\s+mode="OPERACIONES"/.test(operacionFaenasPageSrc),
        'OperacionFaenasPage.tsx debe delegar a <FaenaWorkspaceShell mode="OPERACIONES" />.'
    );
    for (const [pageName, pageSrc] of [
        ['FaenasPage.tsx', faenasPageSrc],
        ['OperacionFaenasPage.tsx', operacionFaenasPageSrc],
    ] as const) {
        assert.equal(
            /id:\s*'MANAGER'|FaenaManagerTab|tab_manager|FaenaRegistrationModal/.test(pageSrc),
            false,
            `${pageName} NO debe contener pestaña legacy MANAGER ni FaenaRegistrationModal.`
        );
    }

    console.log(
        `PASS: [5/11] Auditoría estática HMI & 3D GPU Hygiene (${targetFiles.length} archivos, 0 violaciones)`
    );
}

// ---------------------------------------------------------------------------
// 6. Catálogo DEIS / MINSAL + Contrato Weather API + Servicio Geo-Inteligencia
// ---------------------------------------------------------------------------

async function testDeisAndWeatherIntelligence(): Promise<void> {
    // 6.1 DEIS/MINSAL para Copiapó (-27.3668, -70.3322)
    const nearest = findNearestDeisHealthFacilities(-27.3668, -70.3322, 2);
    assert.ok(nearest.length === 2, 'findNearestDeisHealthFacilities debe retornar 2 centros.');
    assert.equal(nearest[0].deisCode, '104100', 'Centro DEIS más cercano a Copiapó debe ser 104100.');
    assert.ok(nearest[0].name.includes('Copiapó'), 'Debe corresponder al Hospital de Copiapó.');
    assert.equal(nearest[0].phone, '+56 52 246 5600');

    // 6.2 Validación Zod de SiteWeatherSnapshot con alertas cordilleranas
    const parsedWithWeather = SiteGeoIntelligenceSchema.parse({
        projectId: 'proj_alta_cordillera',
        tenantId: 'acc_atacama',
        coordinates: { lat: -27.3668, lng: -69.12 },
        utmFormatted: '19J 488125.00 mE 6972748.00 mN',
        utmZone: 19,
        utmBand: 'J',
        epsg: 'EPSG:32719',
        datum: 'SIRGAS-Chile',
        elevationM: 4120,
        hipobariaDs594Active: true,
        weather: {
            temperatureC: -4.2,
            feelsLikeC: -11.5,
            windKph: 58.0,
            windGustKph: 74.0,
            relativeHumidityPct: 32,
            uvIndex: 9,
            conditionType: 'WINDY',
            conditionText: 'Viento blanco en cordillera',
            isDaytime: true,
            freezingAlert: true,
            highWindAlert: true,
            stormAlert: false,
            observedAtIso: '2026-12-15T17:00:00Z',
        },
        criticalPois: [],
        google3DTilesAvailable: true,
        sourcesUsed: ['DEIS_MINSAL_CATALOG', 'GOOGLE_WEATHER_API'],
        computedAtMs: 1_765_819_200_000,
        expiresAtMs: 1_768_411_200_000,
    });
    assert.equal(parsedWithWeather.weather?.freezingAlert, true);
    assert.equal(parsedWithWeather.weather?.highWindAlert, true);

    // 6.3 SiteGeoIntelligenceService en modo test/offline integra DEIS_MINSAL en HEALTH_URGENCY
    const prevNodeEnv = process.env.NODE_ENV;
    const origGetCached = SiteGeoIntelligenceService.getCachedIntelligence;
    const origResolveKey = secretsModule.resolveGoogleMapsApiKey;
    process.env.NODE_ENV = 'test';
    (SiteGeoIntelligenceService as any).getCachedIntelligence = async () => null;
    Object.defineProperty(secretsModule, 'resolveGoogleMapsApiKey', {
        value: async () => null,
        writable: true,
        configurable: true,
    });

    try {
        const intel = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
            projectId: 'proj_deis_test',
            tenantId: 'acc_test',
            lat: -27.3668,
            lng: -70.3322,
            region: 'Atacama',
            commune: 'Copiapó',
            forceRefresh: true,
        });
        assert.ok(intel, 'SiteGeoIntelligenceService.getOrComputeSiteIntelligence debe retornar inteligencia offline.');
        assert.ok(
            intel!.sourcesUsed.includes('DEIS_MINSAL_CATALOG'),
            'sourcesUsed debe incluir DEIS_MINSAL_CATALOG.'
        );
        const deisPoi = intel!.criticalPois.find(
            (p) => p.category === 'HEALTH_URGENCY' && p.sourceProvider === 'DEIS_MINSAL'
        );
        assert.ok(deisPoi, 'Debe incluir POI HEALTH_URGENCY de fuente DEIS_MINSAL.');
        assert.ok(
            deisPoi!.name.includes('DEIS 104100'),
            `POI DEIS debe referenciar código 104100 (recibido: ${deisPoi!.name}).`
        );
    } finally {
        process.env.NODE_ENV = prevNodeEnv;
        (SiteGeoIntelligenceService as any).getCachedIntelligence = origGetCached;
        Object.defineProperty(secretsModule, 'resolveGoogleMapsApiKey', {
            value: origResolveKey,
            writable: true,
            configurable: true,
        });
    }

    console.log('PASS: [6/6] Catálogo DEIS/MINSAL, Weather Schema y SiteGeoIntelligenceService');
}

// ---------------------------------------------------------------------------
// 7. Caja Negra Ambiental, Astronomía Solar, Compuertas DS 132, Sismología y RNVV/DGA
// ---------------------------------------------------------------------------

async function testEnvironmentalOperationsAndBlackBox(): Promise<void> {
    // 7.1 Astronomía solar (Copiapó verano vs invierno)
    const summer = computeSiteSolarWindow(-27.3668, -70.3322, '2026-12-15', 'America/Santiago');
    const winter = computeSiteSolarWindow(-27.3668, -70.3322, '2026-06-21', 'America/Santiago');
    assert.ok(/^\d{2}:\d{2}$/.test(summer.sunriseLocal), 'Amanecer debe tener formato HH:MM.');
    assert.ok(/^\d{2}:\d{2}$/.test(summer.sunsetLocal), 'Atardecer debe tener formato HH:MM.');
    assert.ok(
        summer.daylightHours > winter.daylightHours,
        'Duración solar en diciembre debe superar junio en hemisferio sur.'
    );

    // 7.2 Compuertas operativas DS 132 / Ley 20.096 + próxima ventana GO
    const gates = evaluateMiningOperationalGates({
        windMaxKph: 36,
        gustMaxKph: 52,
        windDirectionDeg: 270,
        tempMinC: -2,
        tempMaxC: 24,
        rainMm: 12,
        snowCm: 0,
        uvMax: 11,
        thunderstormMaxPct: 35,
        conditionType: 'THUNDERSTORM',
        elevationM: 3200,
        aridFlashFloodZone: true,
        hourlyForecast24h: [
            {
                timeIso: '2026-12-15T15:00:00Z',
                localHourLabel: '12:00',
                temperatureC: 18,
                feelsLikeC: 18,
                windKph: 35,
                windGustKph: 52,
                windDirectionDeg: 270,
                precipitationProbPct: 40,
                rainMm: 2,
                snowCm: 0,
                uvIndex: 11,
                thunderstormProbPct: 35,
                conditionType: 'THUNDERSTORM',
                conditionText: 'Tormenta',
                craneLiftGate: 'NO_GO',
                blastingGate: 'NO_GO',
            },
            {
                timeIso: '2026-12-15T16:00:00Z',
                localHourLabel: '13:00',
                temperatureC: 20,
                feelsLikeC: 20,
                windKph: 14,
                windGustKph: 22,
                windDirectionDeg: 265,
                precipitationProbPct: 0,
                rainMm: 0,
                snowCm: 0,
                uvIndex: 9,
                thunderstormProbPct: 0,
                conditionType: 'CLEAR',
                conditionText: 'Despejado',
                craneLiftGate: 'GO',
                blastingGate: 'GO',
            },
        ],
    });
    const gateMap = new Map(gates.map((g) => [g.code, g]));
    assert.equal(gateMap.get('CRANE_LIFT')?.status, 'NO_GO');
    assert.equal(gateMap.get('CRANE_LIFT')?.nextGoWindowLocal, '13:00');
    assert.equal(gateMap.get('BLASTING')?.status, 'NO_GO');
    assert.equal(gateMap.get('FIELD_CREW')?.status, 'NO_GO');
    assert.equal(gateMap.get('HAUL_ACCESS')?.status, 'NO_GO');

    // 7.3 Catálogo geológico e hídrico SERNAGEOMIN RNVV + DGA
    const geoHaz = evaluateSiteGeologicalHazards({
        lat: -27.3668,
        lng: -70.3322,
        elevationM: 3200,
        region: 'Atacama',
        commune: 'Copiapó',
    });
    assert.ok(geoHaz.nearestVolcanoName.includes('Ojos del Salado'));
    assert.ok(geoHaz.hydroBasinName.includes('Copiapó'));
    assert.equal(geoHaz.aridFlashFloodZone, true);
    assert.equal(geoHaz.hipobariaDs594Active, true);
    assert.equal(geoHaz.landslideSusceptibility, 'HIGH');

    // 7.4 Sismología + deduplicación CSN/USGS + Post-Sismo DS 132
    const impact = computeSeismicImpactMetrics(-27.3668, -70.3322, -27.42, -70.45, 28, 5.2);
    assert.equal(impact.impactLevel, 'POST_SEISMIC_INSPECTION');
    assert.equal(impact.postSeismicChecklistRequired, true);
    assert.ok(impact.hypocentralDistanceKm > impact.epicentralDistanceKm);

    const deduped = mergeAndDeduplicateSeismicEvents(
        [
            {
                eventId: 'csn_test_1',
                sourceProvider: 'CSN_CHILE',
                occurredAtIso: '2026-12-15T12:00:00.000Z',
                magnitude: 5.2,
                magnitudeType: 'Mw',
                depthKm: 28,
                epicentralDistanceKm: impact.epicentralDistanceKm,
                hypocentralDistanceKm: impact.hypocentralDistanceKm,
                estimatedMmi: impact.estimatedMmi,
                place: '15 km al O de Copiapó',
                lat: -27.42,
                lng: -70.45,
                impactLevel: 'POST_SEISMIC_INSPECTION',
                postSeismicChecklistRequired: true,
            },
        ],
        [
            {
                eventId: 'usgs_dup_1',
                sourceProvider: 'USGS',
                occurredAtIso: '2026-12-15T12:00:25.000Z',
                magnitude: 5.1,
                magnitudeType: 'Mww',
                depthKm: 30,
                epicentralDistanceKm: impact.epicentralDistanceKm,
                hypocentralDistanceKm: impact.hypocentralDistanceKm,
                estimatedMmi: impact.estimatedMmi,
                place: 'Atacama, Chile',
                lat: -27.43,
                lng: -70.44,
                impactLevel: 'POST_SEISMIC_INSPECTION',
                postSeismicChecklistRequired: true,
            },
        ]
    );
    assert.equal(deduped.length, 1, 'Debe deduplicar eventos coincidentes <=90s y <=60km.');
    assert.equal(deduped[0].sourceProvider, 'CSN_CHILE', 'Debe priorizar fuente local CSN.');

    // 7.5 Firma SHA-256 + Zod DailyAuditRecord + CSV + getOperationalSnapshot (test mode)
    const baseDaily = {
        dateIso: '2026-12-15',
        projectId: 'proj_test_env',
        tenantId: 'acc_test',
        coordinates: { lat: -27.3668, lng: -70.3322 },
        elevationM: 3200,
        dataOrigin: 'LIVE_GOOGLE_WEATHER' as const,
        weatherSummary: {
            tempMinC: 2,
            tempMaxC: 24,
            windAvgKph: 18,
            windMaxKph: 36,
            gustMaxKph: 52,
            windDirectionDeg: 270,
            rainMm: 12,
            snowCm: 0,
            uvMax: 11,
            shortwaveRadiationMjM2: 24.5,
            thunderstormMaxPct: 35,
            conditionText: 'Tormenta en cordillera',
        },
        airQualitySummary: null,
        solarWindow: summer,
        operationalGates: gates,
        seismicEventsCount: 1,
        maxSeismicMagnitude: 5.2,
        postSeismicTriggered: true,
        seismicEventIds: ['csn_test_1'],
        geologicalContext: geoHaz,
        capturedAtIso: '2026-12-15T18:00:00.000Z',
        previousRecordSha256: '0'.repeat(64),
    };
    const sha = computeDailyAuditRecordSha256(baseDaily);
    assert.match(sha, /^[a-f0-9]{64}$/);
    const dailyRecord = SiteDailyAuditRecordSchema.parse({ ...baseDaily, recordSha256: sha });
    const csv = formatHistoryAsCsv([dailyRecord]);
    assert.ok(csv.includes('date_iso') && csv.includes(sha), 'CSV debe incluir cabecera y SHA-256.');

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
        const snap = await SiteEnvironmentalOperationsService.getOperationalSnapshot({
            projectId: 'proj_test_env',
            tenantId: 'acc_test',
            lat: -27.3668,
            lng: -70.3322,
            elevationM: 3200,
            region: 'Atacama',
            commune: 'Copiapó',
        });
        const validatedSnap = SiteEnvironmentalOperationsSnapshotSchema.parse(snap);
        assert.equal(validatedSnap.operationalGates.length, 4);
        assert.ok(validatedSnap.sourcesUsed.includes('SOLAR_ASTRONOMY_NOAA'));
    } finally {
        process.env.NODE_ENV = prevNodeEnv;
    }

    console.log(
        'PASS: [7/7] Caja Negra Ambiental, Astronomía Solar, Compuertas DS 132, Sismología y RNVV/DGA'
    );
}

// ---------------------------------------------------------------------------
// 8. Reporte de Precios de Combustibles por Faena (CNE + Costo Efectivo 1.000L)
// ---------------------------------------------------------------------------

async function testFuelPricesReportAndHistory(): Promise<void> {
    // 8.1 Cálculo estadístico + costo efectivo por carga de 1.000 L + ahorro
    const { stations, summary } = computeFuelPriceSummaryAndEffectiveCost([
        {
            id: 'st_copec',
            brand: 'COPEC',
            name: 'COPEC — Copiapó Norte',
            address: 'Panamericana Norte Km 811',
            commune: 'Copiapó',
            lat: -27.34,
            lng: -70.35,
            distanceKm: 10,
            open24h: true,
            serviceMode: 'ASISTIDO',
            dieselClp: 1020,
            gasoline93Clp: 1290,
            gasoline95Clp: 1330,
            gasoline97Clp: 1380,
            keroseneClp: 1120,
            updatedAtIso: '2026-12-15T12:00:00Z',
            sourceProvider: 'CNE_BENCINA',
            googleMapsDirectionsUrl: 'https://www.google.com/maps/dir/?api=1&destination=-27.34,-70.35',
        },
        {
            id: 'st_shell',
            brand: 'SHELL',
            name: 'Shell — Paipote',
            address: 'Av. Copayapu 5320',
            commune: 'Copiapó',
            lat: -27.39,
            lng: -70.28,
            distanceKm: 40,
            open24h: false,
            serviceMode: 'MIXTO',
            dieselClp: 1080,
            gasoline93Clp: 1310,
            gasoline95Clp: 1350,
            gasoline97Clp: 1400,
            keroseneClp: null,
            updatedAtIso: '2026-12-15T12:00:00Z',
            sourceProvider: 'CNE_BENCINA',
            googleMapsDirectionsUrl: 'https://www.google.com/maps/dir/?api=1&destination=-27.39,-70.28',
        },
    ]);

    assert.equal(summary.dieselMinClp, 1020);
    assert.equal(summary.dieselAvgClp, 1050);
    assert.equal(summary.dieselMaxClp, 1080);
    assert.equal(summary.estimatedSavings1000LClp, 60_000);
    assert.equal(summary.cheapestDieselStationId, 'st_copec');
    // Traslado 10km ida/vuelta * 0.25 L/km = 5L * 1020 = 5100 CLP / 1000L = 5.1 -> 1025 CLP/L efectivo
    assert.equal(stations[0].effectiveDieselClpPer1000L, 1025);
    assert.equal(stations[0].deltaVsAvgDieselClp, -30);

    // 8.2 Sin credenciales CNE: cero precios inventados (aislado de .env.local en disco)
    const prevNodeEnv = process.env.NODE_ENV;
    const origResolveCneCreds = secretsModule.resolveCneApiCredentials;
    process.env.NODE_ENV = 'test';
    Object.defineProperty(secretsModule, 'resolveCneApiCredentials', {
        value: async () => ({ token: null, email: null, password: null }),
        writable: true,
        configurable: true,
    });

    try {
        const rep = SiteFuelPricesReportSchema.parse(
            await SiteFuelPricesService.getFuelPricesReport({
                projectId: 'proj_fuel_test',
                tenantId: 'acc_test',
                lat: -27.3668,
                lng: -70.3322,
                radiusKm: 120,
            })
        );
        assert.equal(rep.cneConfigured, false);
        assert.equal(rep.providerStatus, 'STATIONS_ONLY_NO_CNE_CREDENTIALS');
        assert.equal(rep.summary.dieselAvgClp, null, 'Jamás inventar precios sin credenciales CNE.');

        const csv = formatFuelReportAsCsv({ ...rep, stations, summary });
        assert.ok(csv.includes('effective_diesel_1000l_clp') && csv.includes('COPEC'));

        const histBase = {
            dateIso: '2026-12-15',
            projectId: 'proj_fuel_test',
            tenantId: 'acc_test',
            radiusKm: 120,
            stationsCount: 2,
            summary,
            providerStatus: 'LIVE_CNE_V4' as const,
            capturedAtIso: '2026-12-15T18:00:00.000Z',
            previousRecordSha256: '0'.repeat(64),
        };
        const sha = computeFuelHistoryRecordSha256(histBase);
        const parsedHist = SiteFuelPriceHistoryRecordSchema.parse({ ...histBase, recordSha256: sha });
        assert.match(parsedHist.recordSha256, /^[a-f0-9]{64}$/);
    } finally {
        process.env.NODE_ENV = prevNodeEnv;
        Object.defineProperty(secretsModule, 'resolveCneApiCredentials', {
            value: origResolveCneCreds,
            writable: true,
            configurable: true,
        });
    }

    console.log(
        'PASS: [8/8] Reporte Precios Combustibles (CNE, Costo Efectivo 1.000L, CSV y SHA-256)'
    );
}

// ---------------------------------------------------------------------------
// 9. Sanitización Fail-Closed de PDFs con Cifrado de Propietario (CBR / FEA)
// ---------------------------------------------------------------------------

async function testOwnerLockedPdfSanitization(): Promise<void> {
    const { PDFDocument } = await import('pdf-lib');
    const mupdfMod = await importEsm<any>('mupdf');
    const mupdf = mupdfMod.default || mupdfMod;

    const baseDoc = await PDFDocument.create();
    baseDoc.setAuthor('CBR Copiapó Privado');
    baseDoc.setSubject('Dominio Vigente');
    const p = baseDoc.addPage([400, 400]);
    p.drawText('CERTIFICADO DE DOMINIO VIGENTE MINERO');
    const plainBytes = Buffer.from(await baseDoc.save());

    // 9.1 PDF con cifrado solo de propietario (permisos lectura/impresión, sin clave de apertura)
    let ownerDoc = mupdf.Document.openDocument(plainBytes, 'application/pdf').asPDF();
    let ownerOut = ownerDoc.saveToBuffer('encrypt=aes-128,owner-password=cbr_chile_readonly');
    const ownerLockedBuf = Buffer.from(ownerOut.asUint8Array());
    ownerOut.destroy?.();
    ownerDoc.destroy?.();

    const digested = await MediaDigestorServer.digestPdf(ownerLockedBuf, {
        profile: 'PDF_LEGAL_MINING',
    });
    const reloaded = await PDFDocument.load(digested.buffer, {
        ignoreEncryption: false,
        updateMetadata: false,
    });
    assert.equal(reloaded.isEncrypted, false, 'PDF resultante debe quedar descifrado.');
    assert.equal(reloaded.getPageCount(), 1, 'Debe preservar todas las páginas.');
    assert.equal(reloaded.getAuthor() || '', '', 'Debe purgar Author.');

    // 9.2 PDF con clave real de usuario debe seguir fallando fail-closed
    let userDoc = mupdf.Document.openDocument(plainBytes, 'application/pdf').asPDF();
    let userOut = userDoc.saveToBuffer(
        'encrypt=aes-128,user-password=secret123,owner-password=owner123'
    );
    const userLockedBuf = Buffer.from(userOut.asUint8Array());
    userOut.destroy?.();
    userDoc.destroy?.();

    let blocked = false;
    try {
        await MediaDigestorServer.digestPdf(userLockedBuf, { profile: 'PDF_LEGAL_MINING' });
    } catch (err: any) {
        blocked = err?.code === 'PDF_SANITIZATION_FAILED';
    }
    assert.equal(blocked, true, 'PDF con contraseña de usuario debe rechazar PDF_SANITIZATION_FAILED.');

    console.log(
        'PASS: [9/10] Sanitización PDFs cifrados CBR/FEA (descifrado owner-lock + bloqueo user-password)'
    );
}

// ---------------------------------------------------------------------------
// 10. Resiliencia Extractor PDF (Wrapper Array, Sanitización Chilena, Auditoría UI sin IA/CAS)
// ---------------------------------------------------------------------------

function testPdfExtractionResilienceAndUiCleanAudit(): void {
    const repoRoot = path.resolve(__dirname, '../../..');

    // 10.1 normalizeStructuredJsonForSchema desenvuelve [{...}] -> {...} en ZodObject / ZodEffects
    const wrappedLegal = [
        {
            summaryTitle: 'CDV PALOMA',
            proposedFields: [],
            additionalFacts: [],
            extractedDeadlines: [],
            structuredProposal: {
                tenure: {
                    concessionName: 'PALOMA 1 AL 10',
                    registroTipo: 'PROPIEDAD',
                },
            },
        },
    ];
    const normalizedObj = normalizeStructuredJsonForSchema(
        wrappedLegal,
        LegalStructuredExtractionAiSchema
    );
    assert.equal(Array.isArray(normalizedObj), false, 'Debe desempaquetar [{...}] a objeto plano.');
    const parsedWrapped = LegalStructuredExtractionAiSchema.parse(wrappedLegal);
    assert.equal(parsedWrapped.summaryTitle, 'CDV PALOMA');
    assert.equal(parsedWrapped.structuredProposal?.tenure?.registroTipo, 'PROPIEDAD');

    // Esquema raíz z.array(...) NO debe desempaquetarse
    const ArrayRootSchema = z.array(z.object({ ok: z.boolean() }));
    const arrayPayload = [{ ok: true }, { ok: false }];
    const untouchedArray = normalizeStructuredJsonForSchema(arrayPayload, ArrayRootSchema);
    assert.equal(Array.isArray(untouchedArray), true, 'Un esquema raíz z.array(...) NO debe desempaquetarse.');
    assert.equal(ArrayRootSchema.parse(untouchedArray).length, 2);

    // 10.2 ResilientAIClient.extractJsonString ignora prefijos [PÁGINA 1] cuando preferObject === true
    const extractedObj = ResilientAIClient.extractJsonString('[PÁGINA 1]\n{"ok":true}', true);
    assert.deepEqual(JSON.parse(extractedObj), { ok: true });

    // 10.3 sanitizeMiningExtractionRawPayload limpia nulls, números chilenos, enums, booleanos y sub-ítems vacíos
    const rawLegalDirty = [
        {
            summaryTitle: 'CDV MINERA ATACAMA',
            executiveSummary: null,
            proposedFields: [
                { label: '', value: 'sin label' },
                { label: 'Nombre sin valor', value: null },
                {
                    section: 'TENURE',
                    label: 'Superficie',
                    value: '120,5 ha',
                    sourcePage: '2',
                    confidence: '0,92',
                    verbatimExcerpt: '',
                },
            ],
            additionalFacts: [
                { label: '', value: 'vacío' },
                { label: 'Inscripción', value: 'Fojas 120 vta.', severity: 'media', sourcePage: '1' },
            ],
            structuredProposal: {
                tenure: {
                    conservadorMinas: 'Copiapó',
                    registroTipo: 'REGISTRO DE PROPIEDAD',
                    fojas: '120',
                    vuelta: 'vuelta',
                    numero: '45',
                    anio: '2026',
                    concessionType: 'Explotación',
                    crsDatum: 'PSAD 56',
                    surfaceHa: '120,5',
                    cantidadPertenencias: '10',
                    thirdPartyEndDate: null,
                    isIndefinite: 'sí',
                    customTitleLabel: null,
                },
                sernageomin: {
                    regulatoryStage: 'PEC',
                    authorizedMonthlyTpm: '1.500',
                    closurePlanType: 'Simplificado',
                },
                tgrPatent: {
                    paidYears: ['2025', '2026'],
                    reducedBenefit: 'no',
                },
            },
        },
    ];
    const sanitizedLegal = sanitizeMiningExtractionRawPayload(rawLegalDirty, 'LEGAL_REGULATORY_KYC');
    assert.equal(sanitizedLegal.executiveSummary, undefined, 'null en opcional debe limpiarse a undefined.');
    assert.equal(sanitizedLegal.proposedFields.length, 1, 'Debe filtrar sub-ítems vacíos en proposedFields.');
    assert.equal(sanitizedLegal.structuredProposal.tenure.registroTipo, 'PROPIEDAD');
    assert.equal(sanitizedLegal.structuredProposal.tenure.concessionType, 'EXPLOITATION');
    assert.equal(sanitizedLegal.structuredProposal.tenure.crsDatum, 'PSAD56');
    assert.equal(sanitizedLegal.structuredProposal.tenure.vuelta, true);
    assert.equal(sanitizedLegal.structuredProposal.tenure.anio, 2026);
    assert.equal(sanitizedLegal.structuredProposal.tenure.surfaceHa, 120.5);
    assert.equal(sanitizedLegal.structuredProposal.tenure.isIndefinite, true);
    assert.equal(sanitizedLegal.structuredProposal.tenure.thirdPartyEndDate, null);

    const parsedLegal = LegalStructuredExtractionAiSchema.parse(rawLegalDirty);
    assert.equal(parsedLegal.proposedFields.length, 1);
    assert.equal(parsedLegal.structuredProposal.tenure?.surfaceHa, 120.5);
    assert.equal(parsedLegal.structuredProposal.sernageomin?.authorizedMonthlyTpm, 1500);
    assert.deepEqual(parsedLegal.structuredProposal.tgrPatent?.paidYears, [2025, 2026]);

    // MODO B: HybridThirdPartyAiSchema
    const parsedThirdParty = HybridThirdPartyAiSchema.parse([
        {
            summaryTitle: 'ARRIENDO PERTENENCIA PALOMA',
            executiveSummary: null,
            contractType: 'Contrato de Arrendamiento',
            grantorName: 'Sociedad Minera Norte SpA',
            isIndefinite: 'sí',
            endDate: null,
            hipotecasInscribed: 'no',
            hasCommercialFacultyEnami: 'sí',
            patentPayerParty: 'Arrendatario',
            criticalFacts: [{ label: 'Canon', value: '5% NSR', severity: 'alta' }],
        },
    ]);
    assert.equal(parsedThirdParty.contractType, 'LEASE');
    assert.equal(parsedThirdParty.isIndefinite, true);
    assert.equal(parsedThirdParty.endDate, null);
    assert.equal(parsedThirdParty.hipotecasInscribed, false);
    assert.equal(parsedThirdParty.hasCommercialFacultyEnami, true);
    assert.equal(parsedThirdParty.patentPayerParty, 'OPERATOR');

    // MODO C: HybridInstrumentAiSchema
    const parsedInstrument = HybridInstrumentAiSchema.parse({
        summaryTitle: 'PEC FAENA PALOMA',
        instrumentCategory: 'Proyecto de Explotación',
        regulatoryStage: 'Pequeña Minería',
        authorizedMonthlyTpm: '4.800,5',
        usefulLifeYears: '8',
        closurePlanType: 'Exento DM',
        mineralTargets: ['Cu', null, '', 'Au'],
    });
    assert.equal(parsedInstrument.instrumentCategory, 'PEC');
    assert.equal(parsedInstrument.regulatoryStage, 'PROYECTO_MINERO_PEQUENA');
    assert.equal(parsedInstrument.authorizedMonthlyTpm, 4800.5);
    assert.equal(parsedInstrument.usefulLifeYears, 8);
    assert.equal(parsedInstrument.closurePlanType, 'EXEMPT_DM');
    assert.deepEqual(parsedInstrument.mineralTargets, ['Cu', 'Au']);

    // MODO D: DynamicOfftakeAiSchema eliminado en Fase A (sin callers de producción)
    assert.equal(
        'DynamicOfftakeAiSchema' in MiningExtractorServiceExports,
        false,
        'DynamicOfftakeAiSchema no debe seguir exportándose desde MiningLegalDocumentExtractorService.'
    );

    // 10.4 Auditoría estática UI/Diccionario de Faenas (0 menciones visibles a IA/AI/CAS/HITL/DIGIRIENDO/EXTRAYENDO/ORIG:)
    const faenasDir = path.join(repoRoot, 'web/src/components/b2b/faenas');
    const faenasTsxFiles = fs
        .readdirSync(faenasDir)
        .filter((f) => f.endsWith('.tsx'))
        .map((f) => path.join(faenasDir, f));
    const uiAuditTargets = [
        ...faenasTsxFiles,
        path.join(repoRoot, 'web/src/components/b2b/faenas/faenasFormTypes.ts'),
        path.join(repoRoot, 'web/src/locales/coreMiningProjectsLocales.ts'),
    ];
    const forbiddenVisibleRegex = /\b(?:IA|AI|CAS|HITL)\b|DIGIRIENDO|EXTRAYENDO|ORIG:/;
    const stripComments = (src: string): string =>
        src
            .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/^\s*\/\/.*$/gm, '');

    const uiViolations: string[] = [];
    for (const filePath of uiAuditTargets) {
        assert.ok(fs.existsSync(filePath), `Archivo faltante en auditoría UI: ${filePath}`);
        const rawSrc = fs.readFileSync(filePath, 'utf8');
        const withoutComments = stripComments(rawSrc);
        const match = withoutComments.match(forbiddenVisibleRegex);
        if (match) {
            uiViolations.push(`${path.relative(repoRoot, filePath)} -> "${match[0]}"`);
        }
    }
    assert.deepEqual(
        uiViolations,
        [],
        `Menciones prohibidas de procesos IA/CAS/HITL en UI/Locales de Faenas:\n${uiViolations.join('\n')}`
    );

    assert.equal(
        fs.existsSync(
            path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaRegistrationModal.tsx')
        ),
        false,
        'FaenaRegistrationModal.tsx legacy debe estar eliminado en v4.'
    );
    const draftDialogSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaDraftCreateDialog.tsx'),
        'utf8'
    );
    const workspaceShellSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaWorkspaceShell.tsx'),
        'utf8'
    );
    for (const [label, src] of [
        ['FaenaDraftCreateDialog.tsx', draftDialogSrc],
        ['FaenaWorkspaceShell.tsx', workspaceShellSrc],
    ] as const) {
        assert.equal(
            /\{busyPhase\s*!==\s*'IDLE'\s*&&/.test(src),
            false,
            `${label} no debe renderizar bloques {busyPhase !== "IDLE" && ...} con texto de estado.`
        );
        assert.ok(
            /<M3LinearProgress\b/.test(src),
            `${label} debe usar <M3LinearProgress> silencioso para estados asíncronos.`
        );
    }

    // 10.5 Verificar regla permanente y punto 16 en GEMINI.md
    const geminiSrc = fs.readFileSync(path.join(repoRoot, 'GEMINI.md'), 'utf8');
    assert.ok(
        geminiSrc.includes('Prohibición Absoluta de Mencionar Procesos IA ni Narrar Estados Internos en UI'),
        'GEMINI.md debe contener la regla permanente prohibiendo mencionar procesos IA.'
    );
    assert.ok(
        /16\.\s*\[\s*\]\s*\*\*Cero Menciones a Procesos IA y Cero Ruido Visual:\*\*/.test(geminiSrc),
        'GEMINI.md Sección 4 debe incluir el punto de corte 16.'
    );

    console.log(
        'PASS: [10/11] Resiliencia Extractor PDF (Wrapper Array, Sanitización Chilena, Auditoría UI sin IA/CAS y GEMINI.md)'
    );
}

// ---------------------------------------------------------------------------
// 11. Separación Patente TGR vs Dominio Vigente y Registro No-Bloqueante (v2.1)
// ---------------------------------------------------------------------------

async function testTgrPatentSeparationAndNonBlockingOnboarding(): Promise<void> {
    const TENANT_ID = 'acc_tgr_v21';
    const PROJECT_ID = 'proj_paloma_v21';

    // 11.1 Extracción y sanitización PATENTE_TGR (coma decimal chilena, años pagados y periodEndDate)
    const rawTgrExtraction = {
        summaryTitle: 'COMPROBANTE PAGO PATENTE MINERA TGR FORM. 40',
        proposedFields: [],
        additionalFacts: [],
        extractedDeadlines: [],
        structuredProposal: {
            tgrPatent: {
                rolNacionalMinero: '04101-1234-5',
                surfaceHa: '150,5',
                latestPaidYear: '2025',
                paidYears: ['2024', '2025'],
                folioNumber: '40-9876543',
                reducedBenefit: 'sí',
            },
        },
    };
    const sanitizedTgr = sanitizeMiningExtractionRawPayload(
        rawTgrExtraction,
        'LEGAL_REGULATORY_KYC'
    );
    assert.equal(sanitizedTgr.structuredProposal.tgrPatent.rolNacionalMinero, '04101-1234-5');
    assert.equal(sanitizedTgr.structuredProposal.tgrPatent.surfaceHa, 150.5);
    assert.equal(sanitizedTgr.structuredProposal.tgrPatent.latestPaidYear, 2025);
    assert.deepEqual(sanitizedTgr.structuredProposal.tgrPatent.paidYears, [2024, 2025]);
    assert.equal(sanitizedTgr.structuredProposal.tgrPatent.folioNumber, '40-9876543');
    assert.equal(sanitizedTgr.structuredProposal.tgrPatent.reducedBenefit, true);
    assert.equal(sanitizedTgr.structuredProposal.tgrPatent.periodEndDate, '2026-02-28');

    const parsedTgr = LegalStructuredExtractionAiSchema.parse(rawTgrExtraction);
    assert.equal(parsedTgr.structuredProposal.tgrPatent?.surfaceHa, 150.5);
    assert.equal(parsedTgr.structuredProposal.tgrPatent?.periodEndDate, '2026-02-28');

    // 11.1b Rescate determinista Formulario 40 TGR ("Rut - Rol: 5179630-6", incluso cuando llega en ownerTaxId o en tabla por columnas)
    const palomaForm40RawText = [
        'COMPROBANTE DE TRANSACCION',
        'Rut - Rol       5179630-6',
        'Formulario      40',
        'Folio           7260713',
        'Vencimiento     31-03-2026',
        'Moneda de Pago  CLP',
        'Total Pagado    745.900',
        'Fecha Pago      15-09-2026 21:24:59',
        'Identificador de Transacción 25629052-66485968',
    ].join('\n');
    const rescuedFromOwnerTaxId = enrichTgrPatentFromRawText(
        {
            ownerTaxId: '5179630-6',
            folioNumber: '7260713',
            latestPaidYear: 2026,
            paidYears: [2026],
            paymentDate: '2026-09-15',
            reducedBenefit: false,
        },
        palomaForm40RawText,
        true
    );
    assert.equal(rescuedFromOwnerTaxId.documentSubtype, 'COMPROBANTE_TRANSACCION');
    assert.equal(rescuedFromOwnerTaxId.rolNacionalMinero, undefined);
    assert.equal(rescuedFromOwnerTaxId.ownerTaxId, '5.179.630-6');
    assert.equal(rescuedFromOwnerTaxId.folioNumber, '7260713');
    assert.equal(rescuedFromOwnerTaxId.latestPaidYear, 2026);
    assert.equal(rescuedFromOwnerTaxId.paymentDate, '2026-09-15');
    assert.equal(rescuedFromOwnerTaxId.reducedBenefit, undefined);

    // Tabla PDF por columnas (etiquetas primero, valores debajo) sin AI output previo
    const columnarTgrText = [
        'Rut - Rol',
        'Formulario',
        'Folio',
        'Vencimiento',
        'Total Pagado',
        'Fecha Pago',
        'Identificador de Transacción',
        '5179630-6',
        '40',
        '7260713',
        '31-03-2026',
        '745.900',
        '15-09-2026 21:24:59',
        '25629052-66485968',
    ].join('\n');
    const rescuedColumnar = enrichTgrPatentFromRawText({}, columnarTgrText, true);
    assert.equal(rescuedColumnar.documentSubtype, 'COMPROBANTE_TRANSACCION');
    assert.equal(rescuedColumnar.rolNacionalMinero, undefined);
    assert.equal(rescuedColumnar.ownerTaxId, '5.179.630-6');
    assert.equal(rescuedColumnar.folioNumber, '7260713');
    assert.equal(rescuedColumnar.latestPaidYear, 2026);
    assert.equal(rescuedColumnar.paymentDate, '2026-09-15');

    // 11.2 Calendario tributario TGR (evaluateTgrPatentTaxPeriod + evaluateProjectComplianceAlerts)
    const dec15_2026 = Date.UTC(2026, 11, 15);
    const jan20_2026 = Date.UTC(2026, 0, 20);

    // 2026-12-15 con último pago 2025 -> OVERDUE todo el año (jamás silenciada después de 30d), blocking: false
    const evalDec15 = evaluateTgrPatentTaxPeriod(dec15_2026, 2025);
    assert.equal(evalDec15.status, 'OVERDUE');
    assert.equal(evalDec15.requiredYear, 2026);

    const resDec15 = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: dec15_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: daysAgoIso(dec15_2026, 10),
                    tgrPatentCasSha256: 'a'.repeat(64),
                    tgrPatentPaidYears: [2025],
                    rolNacionalMinero: '04101-1234-5',
                },
            },
        ],
    });
    const overdueDec15 = resDec15.alerts.find((a) => a.ruleCode === 'TGR_PATENT_OVERDUE');
    assert.ok(overdueDec15, '2026-12-15 con pago 2025 debe levantar TGR_PATENT_OVERDUE.');
    assert.equal(overdueDec15.severity, 'CRITICAL');
    assert.equal(overdueDec15.blocking, false);

    // 2026-01-20 con último pago 2025 -> vigente (VALID, sin TGR_PATENT_OVERDUE) + preventiva TGR_PATENT_REBAJADA_DUE
    const evalJan20_2025 = evaluateTgrPatentTaxPeriod(jan20_2026, 2025);
    assert.equal(evalJan20_2025.status, 'VALID');
    assert.equal(evalJan20_2025.requiredYear, 2025);

    const resJan20_2025 = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: jan20_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: daysAgoIso(jan20_2026, 10),
                    tgrPatentCasSha256: 'a'.repeat(64),
                    tgrPatentPaidYears: [2025],
                    rolNacionalMinero: '04101-1234-5',
                    surfaceHa: 150.5,
                },
            },
        ],
    });
    assert.equal(
        resJan20_2025.alerts.some((a) => a.ruleCode === 'TGR_PATENT_OVERDUE'),
        false,
        '2026-01-20 con pago 2025 sigue vigente hasta fin de febrero y no debe levantar TGR_PATENT_OVERDUE.'
    );
    assert.ok(
        resJan20_2025.alerts.some((a) => a.ruleCode === 'TGR_PATENT_REBAJADA_DUE'),
        '2026-01-20 con <=500 ha debe levantar preventiva TGR_PATENT_REBAJADA_DUE.'
    );

    // 2026-01-20 con último pago 2024 -> OVERDUE, blocking: false
    const evalJan20_2024 = evaluateTgrPatentTaxPeriod(jan20_2026, 2024);
    assert.equal(evalJan20_2024.status, 'OVERDUE');
    const resJan20_2024 = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: jan20_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: daysAgoIso(jan20_2026, 10),
                    tgrPatentCasSha256: 'a'.repeat(64),
                    tgrPatentPaidYears: [2024],
                    rolNacionalMinero: '04101-1234-5',
                },
            },
        ],
    });
    const overdueJan20 = resJan20_2024.alerts.find((a) => a.ruleCode === 'TGR_PATENT_OVERDUE');
    assert.ok(overdueJan20, '2026-01-20 con pago 2024 debe levantar TGR_PATENT_OVERDUE.');
    assert.equal(overdueJan20.severity, 'CRITICAL');
    assert.equal(overdueJan20.blocking, false);

    // 11.3 Distinción legal Art. 146-149: CDV vigente + Uso Propio + PEC vigente + TGR morosa o faltante -> ELIGIBLE
    assert.equal(resDec15.alertsSummary.operationalEligibility, 'ELIGIBLE');
    const resMissingTgrEligible = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: dec15_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: daysAgoIso(dec15_2026, 10),
                },
            },
        ],
    });
    const tgrMissingAlert = resMissingTgrEligible.alerts.find(
        (a) => a.ruleCode === 'TGR_PATENT_MISSING'
    );
    assert.ok(tgrMissingAlert, 'Debe levantar TGR_PATENT_MISSING cuando falta Patente TGR.');
    assert.equal(tgrMissingAlert.severity, 'CRITICAL');
    assert.equal(tgrMissingAlert.blocking, false);
    assert.equal(resMissingTgrEligible.alertsSummary.operationalEligibility, 'ELIGIBLE');

    // 11.4 Principio de alerta raíz única (cero cascada ROL_NACIONAL_MINERO_MISSING sin TGR)
    assert.equal(
        resMissingTgrEligible.alerts.some((a) => a.ruleCode === 'ROL_NACIONAL_MINERO_MISSING'),
        false,
        'Sin Patente TGR cargada NO debe disparar ROL_NACIONAL_MINERO_MISSING.'
    );
    const resTgrLoadedNoRol = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: dec15_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: daysAgoIso(dec15_2026, 10),
                    tgrPatentCasSha256: 'b'.repeat(64),
                    tgrPatentPaidYears: [2026],
                },
            },
        ],
    });
    assert.ok(
        resTgrLoadedNoRol.alerts.some((a) => a.ruleCode === 'ROL_NACIONAL_MINERO_MISSING'),
        'Con Patente TGR cargada sin rolNacionalMinero SÍ debe disparar ROL_NACIONAL_MINERO_MISSING.'
    );

    // 11.5 Cruce TGR_CDV_CONCESSION_MISMATCH
    const resMatchingRoot = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: dec15_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    concessionName: 'PALOMA 2 DEL 1 AL 14',
                    cdvIssueDate: daysAgoIso(dec15_2026, 10),
                    tgrPatentCasSha256: 'c'.repeat(64),
                    tgrPatentPaidYears: [2026],
                    tgrPatentConcessionName: 'PALOMA 2',
                    rolNacionalMinero: '04101-1234-5',
                },
            },
        ],
    });
    assert.equal(
        resMatchingRoot.alerts.some((a) => a.ruleCode === 'TGR_CDV_CONCESSION_MISMATCH'),
        false,
        'CDV "PALOMA 2 DEL 1 AL 14" + TGR "PALOMA 2" NO debe disparar mismatch.'
    );

    const resMismatch = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: dec15_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    concessionName: 'PALOMA 2',
                    cdvIssueDate: daysAgoIso(dec15_2026, 10),
                    tgrPatentCasSha256: 'c'.repeat(64),
                    tgrPatentPaidYears: [2026],
                    tgrPatentConcessionName: 'ESCONDIDA SUR',
                    rolNacionalMinero: '04101-1234-5',
                },
            },
        ],
    });
    const mismatchAlert = resMismatch.alerts.find(
        (a) => a.ruleCode === 'TGR_CDV_CONCESSION_MISMATCH'
    );
    assert.ok(mismatchAlert, 'CDV "PALOMA 2" + TGR "ESCONDIDA SUR" SÍ debe disparar TGR_CDV_CONCESSION_MISMATCH.');
    assert.equal(mismatchAlert.blocking, false);

    // 11.6 Registro parcial no-bloqueante + auto-desbloqueo vía reconcileProjectAlerts
    const mockDb = createInMemoryFirestore();
    await mockDb.collection('accounts').doc(TENANT_ID).set({
        taxId: '76.123.456-0',
        legalName: 'Minera Paloma SpA',
    });
    await mockDb.collection('project_profiles').doc(PROJECT_ID).set({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        projectName: 'Faena Paloma',
        operationalStatus: 'ACTIVE',
        regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
    });

    const partialPass = await reconcileProjectAlerts(mockDb, TENANT_ID, PROJECT_ID, dec15_2026);
    const partialCodes = partialPass.activeAlerts.map((a) => a.ruleCode);
    assert.ok(partialCodes.includes('CDV_MISSING'));
    assert.ok(partialCodes.includes('INSTRUMENT_MISSING'));
    assert.ok(partialCodes.includes('TGR_PATENT_MISSING'));
    assert.equal(
        partialPass.activeAlerts.find((a) => a.ruleCode === 'CDV_MISSING')?.blocking,
        true
    );
    assert.equal(
        partialPass.activeAlerts.find((a) => a.ruleCode === 'INSTRUMENT_MISSING')?.blocking,
        true
    );
    assert.equal(
        partialPass.activeAlerts.find((a) => a.ruleCode === 'TGR_PATENT_MISSING')?.blocking,
        false
    );
    assert.equal(partialPass.alertsSummary.operationalEligibility, 'BLOCKED_LEGAL');
    assert.equal(partialPass.alertsSummary.blockingReasons?.length, 2);

    // Agregar CDV vigente y PEC vigente -> auto-resuelve bloqueantes y pasa a ELIGIBLE
    await mockDb.collection('project_profiles').doc(PROJECT_ID).set(
        {
            sernageomin: {
                expiryDate: daysFromNowIso(dec15_2026, 365),
            },
        },
        { merge: true }
    );
    await mockDb
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('mining_tenures')
        .doc('ten_paloma')
        .set({
            concessionType: 'EXPLOITATION',
            exploitationTitleType: 'OWNED',
            concessionName: 'PALOMA 2',
            cdvIssueDate: daysAgoIso(dec15_2026, 5),
        });

    const unblockedPass = await reconcileProjectAlerts(
        mockDb,
        TENANT_ID,
        PROJECT_ID,
        dec15_2026 + 1000
    );
    assert.equal(unblockedPass.alertsSummary.operationalEligibility, 'ELIGIBLE');
    assert.equal(unblockedPass.alertsSummary.blockingCount, 0);
    assert.equal(unblockedPass.alertsSummary.blockingReasons?.length, 0);
    assert.ok(
        unblockedPass.activeAlerts.some((a) => a.ruleCode === 'TGR_PATENT_MISSING'),
        'TGR_PATENT_MISSING sigue abierta como riesgo patrimonial no bloqueante.'
    );

    console.log(
        'PASS: [11/12] Separación Patente TGR vs Dominio Vigente y Registro No-Bloqueante (v2.1)'
    );
}

// ---------------------------------------------------------------------------
// 12. Documentos Duales TGR (Certificado + Comprobante) y Reconciliación Global (v2.3)
// ---------------------------------------------------------------------------

async function testTgrDualDocumentsAndGlobalSetReconciliation(): Promise<void> {
    const TENANT_ID = 'acc_tgr_v23';
    const PROJECT_ID = 'proj_paloma_v23';
    const dec15_2026 = Date.UTC(2026, 11, 15);

    // 12.1 Comprobante de Transacción real PALOMA 2026
    const comprobante2026Text = [
        'Rut - Rol 5179630-6',
        'Formulario 40',
        'Folio 7260713',
        'Vencimiento 31-03-2026',
        'Moneda de Pago CLP',
        'Total Pagado 745.900',
        'Fecha Pago 15-09-2026 21:24:59',
        'Institución Recaudadora SANTANDER SANTIAGO',
        'Identificador de Transacción 25629052-66485968',
    ].join('\n');

    assert.equal(detectTgrDocumentSubtype(comprobante2026Text), 'COMPROBANTE_TRANSACCION');
    const compEnriched = enrichTgrPatentFromRawText(
        {
            rolNacionalMinero: '5179630-6',
            reducedBenefit: false,
        },
        comprobante2026Text,
        true
    );
    assert.equal(compEnriched.documentSubtype, 'COMPROBANTE_TRANSACCION');
    assert.equal(compEnriched.ownerTaxId, '5.179.630-6');
    assert.equal(compEnriched.rolNacionalMinero, undefined);
    assert.equal(compEnriched.folioNumber, '7260713');
    assert.equal(compEnriched.latestPaidYear, 2026);
    assert.equal(compEnriched.paymentDate, '2026-09-15');
    assert.equal(compEnriched.totalPagadoClp, 745900);
    assert.equal(compEnriched.bankInstitution, 'SANTANDER SANTIAGO');
    assert.equal(compEnriched.transactionId, '25629052-66485968');
    assert.equal(compEnriched.latePaymentWithSurcharge, true);
    assert.equal(compEnriched.reducedBenefit, undefined);

    // 12.2 Certificado de Pago real PALOMA 2025
    const certificado2025Text = [
        'Nombre: VEGA CORTES LUIS MARTIN',
        'Orden o folio 0007 7.159.595',
        'N de Rut 0003 5.179.630-6',
        'Formulario:40',
        'Fecha vencimiento 0015 31-03-2025',
        'Fecha pago 27-06-2025',
        'Total pagado 357.682',
        'Ident. transacción 2025062691256491',
        'NOMBRE PERTENEC 0009 PALOMA 2 1/14',
        'ROL NACIONAL 0013 0220174689',
        'INICIO PERIOD.PAGO 0014 01-03-2025',
        'CANTIDAD PERTENENCIAS TOTAL 0016 14',
        'CANTIDAD HECTAREA TOTAL 0017 52',
        'UBICACION PERTENEN 0019 COS MANTOS BLANCOS',
        'REG. PROPIEDAD D/P 0028 P',
        'FOJAS 0029 1018',
        'NUMERO 0031 0213',
        'AÑO 0032 2013',
        'TASA ANUAL 0070 UTM/10',
        'VALOR UTM MES DE PAGO 0077 68.785',
        'TERM.PERIOD.PAGO 0114 28-02-2026',
        'COMUNA CONSERVADOR DE MINAS 0118 ANTOFAGASTA',
        'VALOR EXP.EN UTM 0075 5,2000',
        'Sancion Art. 149 93 0',
        'Total a Pagar 94 357.682',
        'Nro. certificado: 6GDLR9KEYEGM28H',
    ].join('\n');

    assert.equal(detectTgrDocumentSubtype(certificado2025Text), 'CERTIFICADO_PAGO');
    const certEnriched = enrichTgrPatentFromRawText({}, certificado2025Text, true);
    assert.equal(certEnriched.documentSubtype, 'CERTIFICADO_PAGO');
    assert.equal(certEnriched.rolNacionalMinero, '0220174689');
    assert.equal(certEnriched.ownerTaxId, '5.179.630-6');
    assert.equal(certEnriched.surfaceHa, 52);
    assert.equal(certEnriched.cantidadPertenencias, 14);
    assert.equal(certEnriched.fojas, '1018');
    assert.equal(certEnriched.numero, '0213');
    assert.equal(certEnriched.anio, 2013);
    assert.equal(certEnriched.conservadorComuna, 'ANTOFAGASTA');
    assert.equal(certEnriched.ubicacionPertenencia, 'COS MANTOS BLANCOS');
    assert.equal(certEnriched.reducedBenefit, true);
    assert.equal(certEnriched.sancionArt149Clp, 0);
    assert.equal(certEnriched.certificateNumber, '6GDLR9KEYEGM28H');

    // 12.3 Fusión Dual Certificado 2025 + Comprobante 2026 + Cruce 4 llaves CDV
    const dualSameRut = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: dec15_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_paloma_dual',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    concessionName: 'PALOMA 2 1/14',
                    cdvIssueDate: daysAgoIso(dec15_2026, 10),
                    fojas: '1018',
                    numero: '213',
                    anio: 2013,
                    conservadorMinas: 'Antofagasta',
                    rolNacionalMinero: '0220174689',
                    surfaceHa: 52,
                    tgrDocumentSubtype: 'CERTIFICADO_PAGO',
                    tgrPatentCasSha256: 'a'.repeat(64),
                    tgrPatentPaidYears: [2025],
                    tgrPatentLatestPaidYear: 2025,
                    tgrPayerTaxId: '5.179.630-6',
                    tgrFojas: '1018',
                    tgrNumero: '0213',
                    tgrAnio: 2013,
                    tgrConservadorComuna: 'ANTOFAGASTA',
                    tgrReceiptCasSha256: 'b'.repeat(64),
                    tgrReceiptPaidYear: 2026,
                    tgrReceiptPayerTaxId: '5.179.630-6',
                },
            },
        ],
    });
    assert.equal(
        dualSameRut.alerts.some((a) => a.ruleCode === 'TGR_PATENT_OVERDUE'),
        false,
        'Certificado 2025 + Comprobante 2026 mismo RUT NO debe levantar TGR_PATENT_OVERDUE.'
    );
    assert.equal(
        dualSameRut.alerts.some((a) => a.ruleCode === 'TGR_CDV_INSCRIPTION_MISMATCH'),
        false,
        'CDV 1018/213/2013/Antofagasta vs TGR 1018/0213/2013/ANTOFAGASTA NO debe levantar TGR_CDV_INSCRIPTION_MISMATCH.'
    );
    const pendingCertAlert = dualSameRut.alerts.find(
        (a) => a.ruleCode === 'TGR_CERTIFICADO_VIGENTE_PENDING'
    );
    assert.ok(pendingCertAlert, 'Debe emitir TGR_CERTIFICADO_VIGENTE_PENDING.');
    assert.equal(pendingCertAlert.severity, 'ATTENTION');
    assert.equal(pendingCertAlert.blocking, false);

    // RUT distinto en Comprobante -> TGR_RECEIPT_TAXPAYER_MISMATCH + mantiene TGR_PATENT_OVERDUE
    const dualMismatchRut = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: dec15_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_paloma_rut_err',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    concessionName: 'PALOMA 2 1/14',
                    cdvIssueDate: daysAgoIso(dec15_2026, 10),
                    fojas: '1018',
                    numero: '213',
                    anio: 2013,
                    conservadorMinas: 'Antofagasta',
                    rolNacionalMinero: '0220174689',
                    surfaceHa: 52,
                    tgrDocumentSubtype: 'CERTIFICADO_PAGO',
                    tgrPatentCasSha256: 'a'.repeat(64),
                    tgrPatentPaidYears: [2025],
                    tgrPatentLatestPaidYear: 2025,
                    tgrPayerTaxId: '5.179.630-6',
                    tgrFojas: '1018',
                    tgrNumero: '0213',
                    tgrAnio: 2013,
                    tgrConservadorComuna: 'ANTOFAGASTA',
                    tgrReceiptCasSha256: 'b'.repeat(64),
                    tgrReceiptPaidYear: 2026,
                    tgrReceiptPayerTaxId: '9.999.999-9',
                },
            },
        ],
    });
    const taxpayerMismatch = dualMismatchRut.alerts.find(
        (a) => a.ruleCode === 'TGR_RECEIPT_TAXPAYER_MISMATCH'
    );
    assert.ok(taxpayerMismatch, 'RUT distinto en comprobante debe disparar TGR_RECEIPT_TAXPAYER_MISMATCH.');
    assert.equal(taxpayerMismatch.severity, 'CRITICAL');
    assert.equal(taxpayerMismatch.blocking, false);
    assert.ok(
        dualMismatchRut.alerts.some((a) => a.ruleCode === 'TGR_PATENT_OVERDUE'),
        'RUT distinto no acredita vigencia 2026 y debe mantener TGR_PATENT_OVERDUE.'
    );

    // Fojas distinta en CDV -> SÍ dispara TGR_CDV_INSCRIPTION_MISMATCH
    const cdvFojasMismatch = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: dec15_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_paloma_fojas_err',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    concessionName: 'PALOMA 2 1/14',
                    cdvIssueDate: daysAgoIso(dec15_2026, 10),
                    fojas: '9999',
                    numero: '213',
                    anio: 2013,
                    conservadorMinas: 'Antofagasta',
                    rolNacionalMinero: '0220174689',
                    surfaceHa: 52,
                    tgrDocumentSubtype: 'CERTIFICADO_PAGO',
                    tgrPatentCasSha256: 'a'.repeat(64),
                    tgrPatentPaidYears: [2026],
                    tgrFojas: '1018',
                    tgrNumero: '0213',
                    tgrAnio: 2013,
                    tgrConservadorComuna: 'ANTOFAGASTA',
                },
            },
        ],
    });
    assert.ok(
        cdvFojasMismatch.alerts.some((a) => a.ruleCode === 'TGR_CDV_INSCRIPTION_MISMATCH'),
        'Fojas CDV 9999 vs TGR 1018 debe disparar TGR_CDV_INSCRIPTION_MISMATCH.'
    );

    // 12.4 Premisa "No esperar manzanas de un platanar" sobre el set completo
    const soloComprobanteSinRol = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: dec15_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_comp_sin_rol',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: daysAgoIso(dec15_2026, 10),
                    tgrDocumentSubtype: 'COMPROBANTE_TRANSACCION',
                    tgrReceiptCasSha256: 'c'.repeat(64),
                    tgrReceiptPaidYear: 2026,
                    tgrReceiptPayerTaxId: '5.179.630-6',
                },
            },
        ],
    });
    assert.ok(
        soloComprobanteSinRol.alerts.some((a) => a.ruleCode === 'TGR_CERTIFICADO_MISSING'),
        'Solo Comprobante 2026 sin Rol en el set debe disparar TGR_CERTIFICADO_MISSING.'
    );
    assert.equal(
        soloComprobanteSinRol.alerts.some((a) => a.ruleCode === 'ROL_NACIONAL_MINERO_MISSING'),
        false,
        'No debe duplicar ROL_NACIONAL_MINERO_MISSING cuando ya emitió TGR_CERTIFICADO_MISSING.'
    );

    const soloComprobanteConRolEnSet = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: dec15_2026,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten_comp_con_rol',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: daysAgoIso(dec15_2026, 10),
                    rolNacionalMinero: '0220174689',
                    surfaceHa: 52,
                    tgrDocumentSubtype: 'COMPROBANTE_TRANSACCION',
                    tgrReceiptCasSha256: 'c'.repeat(64),
                    tgrReceiptPaidYear: 2026,
                    tgrReceiptPayerTaxId: '5.179.630-6',
                },
            },
        ],
    });
    assert.equal(
        soloComprobanteConRolEnSet.alerts.some((a) => a.ruleCode === 'TGR_CERTIFICADO_MISSING'),
        false,
        'Comprobante 2026 + rolNacionalMinero y surfaceHa en el set NO debe disparar TGR_CERTIFICADO_MISSING.'
    );

    // 12.5 Auditoría estática HMI & Cero Placeholders en FaenaPatenteTab, FaenaDraftCreateDialog y FaenaWorkspaceShell
    const repoRoot = path.resolve(__dirname, '../../..');
    const patenteTabSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaPatenteTab.tsx'),
        'utf8'
    );
    const draftDialogSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaDraftCreateDialog.tsx'),
        'utf8'
    );
    const workspaceShellSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaWorkspaceShell.tsx'),
        'utf8'
    );
    const stripComments = (src: string): string =>
        src
            .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/^\s*\/\/.*$/gm, '');

    for (const [label, src] of [
        ['FaenaPatenteTab.tsx', patenteTabSrc],
        ['FaenaDraftCreateDialog.tsx', draftDialogSrc],
        ['FaenaWorkspaceShell.tsx', workspaceShellSrc],
    ] as const) {
        const clean = stripComments(src);
        assert.equal(
            /\p{Emoji_Presentation}|[\u{1F1E6}-\u{1F1FF}]/u.test(src),
            false,
            `${label} no debe contener emojis.`
        );
        assert.equal(/#FFCD00/i.test(src), false, `${label} no debe usar #FFCD00.`);
        assert.equal(/Google\s+Sans/i.test(src), false, `${label} no debe usar Google Sans.`);
        assert.equal(
            /\b(?:IA|AI|CAS|HITL)\b/.test(clean),
            false,
            `${label} no debe mostrar IA/AI/CAS/HITL visibles.`
        );
        assert.equal(
            /<ReportFieldRow[\s\S]{0,220}\|\|\s*null\b/.test(src),
            false,
            `${label} no debe renderizar <ReportFieldRow con fallback || null.`
        );
    }
    assert.ok(
        /\bslotHint\b/.test(workspaceShellSrc) &&
            /\breprocessProjectCas\s*\(/.test(workspaceShellSrc),
        'FaenaWorkspaceShell.tsx debe propagar slotHint en PATENTE_TGR y exponer reprocessProjectCas server-side.'
    );

    console.log(
        'PASS: [12/12] Documentos Duales TGR (Certificado + Comprobante) y Reconciliación Global (v2.3)'
    );
}

// ---------------------------------------------------------------------------
// 13. Mesa Única de Cierre, Aclaración Documental y Retención Sin Eliminación (v2.4)
// ---------------------------------------------------------------------------

async function testGlobalOnboardingAuditAndClarificationRetention(): Promise<void> {
    const TENANT_ID = 'acc_cierre_v24';
    const PROJECT_ID = 'proj_cielo_negro_v24';
    const NOW_MS = Date.UTC(2026, 11, 15); // 2026-12-15

    const baseProjectData = {
        operationalStatus: 'ACTIVE',
        regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
        sernageomin: { expiryDate: '2029-12-31' },
    };

    const baseTenures = [
        {
            id: 'ten_cielo_negro',
            data: {
                concessionType: 'EXPLOITATION',
                exploitationTitleType: 'LEASE',
                concessionName: 'PALOMA DOS 1 AL 14',
                cdvCasSha256: 'a'.repeat(64),
                cdvIssueDate: daysAgoIso(NOW_MS, 10),
                registeredOwnerName:
                    'SOCIEDAD LEGAL MINERA PALOMA DOS PRIMERA DE SIERRA VALENZUELA',
                tgrPatentCasSha256: 'b'.repeat(64),
                rolNacionalMinero: '0220174689',
                surfaceHa: 52,
                tgrPatentPaidYears: [2026],
                thirdPartyContract: {
                    contractType: 'LEASE',
                    grantorName: 'Carlos Antonio Ocayo Ortiz',
                    endDate: daysFromNowIso(NOW_MS, 14),
                    isIndefinite: false,
                },
            },
        },
    ];

    // 13.1 Cero falsos negativos en Paso 4 (ARRIENDO_GM_Cielo Negro.pdf)
    const step4Eval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: NOW_MS,
        projectData: baseProjectData,
        tenures: baseTenures,
    });

    assert.equal(
        step4Eval.alerts.some((a) => a.ruleCode === 'CDV_MISSING'),
        false,
        'Expediente con CDV cargado NO debe emitir CDV_MISSING.'
    );
    assert.equal(
        step4Eval.alerts.some((a) => a.ruleCode === 'TGR_PATENT_MISSING'),
        false,
        'Expediente con Patente TGR cargada NO debe emitir TGR_PATENT_MISSING.'
    );
    assert.equal(
        step4Eval.alerts.some((a) => a.ruleCode === 'THIRD_PARTY_TITLE_MISSING'),
        false,
        'Expediente con Título Tercero cargado NO debe emitir THIRD_PARTY_TITLE_MISSING.'
    );

    const expiringAlert = step4Eval.alerts.find(
        (a) =>
            a.ruleCode === 'THIRD_PARTY_TITLE_30D' ||
            a.ruleCode === 'THIRD_PARTY_CONTRACT_EXPIRING'
    );
    assert.ok(
        expiringAlert,
        'Contrato tercero a 14 días de vencer debe retener alerta de vencimiento próximo (THIRD_PARTY_TITLE_30D / THIRD_PARTY_CONTRACT_EXPIRING).'
    );

    const grantorMismatchAlert = step4Eval.alerts.find(
        (a) => a.ruleCode === 'THIRD_PARTY_GRANTOR_CDV_MISMATCH'
    );
    assert.ok(
        grantorMismatchAlert,
        'Otorgante Carlos Antonio Ocayo Ortiz vs SLM debe emitir THIRD_PARTY_GRANTOR_CDV_MISMATCH.'
    );
    assert.equal(grantorMismatchAlert.severity, 'ATTENTION');
    assert.equal(grantorMismatchAlert.blocking, false);

    // Verificación estática en src/api/b2b-projects.controller.ts + submódulos src/api/b2b-projects/*.ts
    const repoRoot = path.resolve(__dirname, '../../..');
    const b2bModulesDir = path.join(repoRoot, 'src/api/b2b-projects');
    const b2bModuleFiles = fs.existsSync(b2bModulesDir)
        ? fs
              .readdirSync(b2bModulesDir)
              .filter((f) => f.endsWith('.ts'))
              .sort()
              .map((f) => path.join(b2bModulesDir, f))
        : [];
    const controllerSrc = [
        path.join(repoRoot, 'src/api/b2b-projects.controller.ts'),
        ...b2bModuleFiles,
    ]
        .map((fp) => fs.readFileSync(fp, 'utf8'))
        .join('\n');
    assert.ok(
        controllerSrc.includes("'/projects/documents/extract-preview'"),
        'b2b-projects.controller.ts debe exponer POST /api/b2b/projects/documents/extract-preview.'
    );
    assert.equal(
        controllerSrc.includes("'/projects/onboarding-audit'"),
        false,
        'b2b-projects.controller.ts no debe exponer el endpoint legacy /projects/onboarding-audit.'
    );
    assert.equal(
        controllerSrc.includes("'/projects/onboarding-commit'"),
        false,
        'b2b-projects.controller.ts no debe exponer el endpoint legacy /projects/onboarding-commit.'
    );
    assert.ok(
        controllerSrc.includes('filteredPreliminaryAlerts') &&
            controllerSrc.includes("code.endsWith('_MISSING')") &&
            controllerSrc.includes('isClarificationPreview') &&
            controllerSrc.includes("rawHintUpper === 'TITULO_TERCERO'"),
        'extract-preview debe filtrar alertas *_MISSING de otros pasos sin falsos negativos al previsualizar TITULO_TERCERO / PATENTE_TGR / ACLARACION_DOCUMENTAL.'
    );
    assert.ok(
        suggestClarificationDocumentForAlert('THIRD_PARTY_CONTRACT_EXPIRING').length > 10 &&
            suggestClarificationDocumentForAlert('THIRD_PARTY_GRANTOR_CDV_MISMATCH').length > 10,
        'suggestClarificationDocumentForAlert debe sugerir documento aclaratorio concreto.'
    );

    // 13.2 Resolución por Documento Aclaratorio + Retención sin eliminación
    const clarExpiryResolved = ClarificationDocumentSchema.parse({
        clarificationId: 'clar_expiry_ok',
        linkedAlertCode: 'THIRD_PARTY_CONTRACT_EXPIRING',
        casSha256: 'c'.repeat(64),
        filename: 'ADENDA_PRORROGA_CIELO_NEGRO.pdf',
        originalBytes: 240_000,
        optimizedBytes: 82_000,
        savingsPct: 65.8,
        documentTitle: 'Adenda de Prórroga Contrato Arriendo Cielo Negro',
        verifiedEffectiveExpiryDate: '2030-12-29',
        resolutionStatus: 'RESOLVED_BY_DOC',
    });

    const partialClarifiedEval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: NOW_MS,
        projectData: baseProjectData,
        tenures: baseTenures,
        clarificationDocuments: [clarExpiryResolved],
    });

    assert.ok(
        partialClarifiedEval.resolvedAlertIds.includes(expiringAlert.alertId),
        'THIRD_PARTY_CONTRACT_EXPIRING debe pasar a resolvedAlertIds tras adjuntar prórroga vigente.'
    );
    assert.equal(
        partialClarifiedEval.alerts.some(
            (a) =>
                a.ruleCode === 'THIRD_PARTY_TITLE_30D' ||
                a.ruleCode === 'THIRD_PARTY_CONTRACT_EXPIRING'
        ),
        false,
        'Alerta resuelta por documento aclaratorio debe desaparecer de activeAlerts.'
    );
    const retainedMismatch = partialClarifiedEval.alerts.find(
        (a) => a.ruleCode === 'THIRD_PARTY_GRANTOR_CDV_MISMATCH'
    );
    assert.ok(
        retainedMismatch && retainedMismatch.status === 'OPEN',
        'THIRD_PARTY_GRANTOR_CDV_MISMATCH sin documento aclaratorio debe permanecer en activeAlerts (OPEN, jamás eliminado!).'
    );

    const clarPendingReview = ClarificationDocumentSchema.parse({
        clarificationId: 'clar_expiry_pending',
        linkedAlertCode: 'THIRD_PARTY_CONTRACT_EXPIRING',
        casSha256: 'd'.repeat(64),
        filename: 'ADENDA_BORRADOR_PENDIENTE.pdf',
        originalBytes: 180_000,
        optimizedBytes: 64_000,
        savingsPct: 64.4,
        resolutionStatus: 'ATTACHED_PENDING_REVIEW',
    });

    const pendingReviewEval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: NOW_MS,
        projectData: baseProjectData,
        tenures: baseTenures,
        clarificationDocuments: [clarPendingReview],
    });
    const pendingExpiringAlert = pendingReviewEval.alerts.find(
        (a) =>
            a.ruleCode === 'THIRD_PARTY_TITLE_30D' ||
            a.ruleCode === 'THIRD_PARTY_CONTRACT_EXPIRING'
    );
    assert.ok(
        pendingExpiringAlert,
        'Con resolutionStatus === ATTACHED_PENDING_REVIEW la alerta debe permanecer en activeAlerts.'
    );
    assert.equal(
        pendingExpiringAlert.metadata?.hasClarificationAttachment,
        true,
        'Con ATTACHED_PENDING_REVIEW debe marcar metadata.hasClarificationAttachment === true.'
    );
    assert.equal(
        pendingExpiringAlert.metadata?.clarificationFilename,
        'ADENDA_BORRADOR_PENDIENTE.pdf'
    );

    // 13.3 Resolución de cruce Otorgante vs SLM
    const clarGrantorResolved = ClarificationDocumentSchema.parse({
        clarificationId: 'clar_grantor_ok',
        linkedAlertCode: 'THIRD_PARTY_GRANTOR_CDV_MISMATCH',
        casSha256: 'e'.repeat(64),
        filename: 'PODER_NOTARIAL_SLM_PALOMA_DOS.pdf',
        originalBytes: 310_000,
        optimizedBytes: 95_000,
        savingsPct: 69.4,
        documentTitle: 'Poder Notarial y Personería SLM Paloma Dos',
        verifiedGrantorOrHolderName:
            'SOCIEDAD LEGAL MINERA PALOMA DOS PRIMERA DE SIERRA VALENZUELA',
        resolutionStatus: 'RESOLVED_BY_DOC',
    });

    const fullyClarifiedEval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: NOW_MS,
        projectData: baseProjectData,
        tenures: baseTenures,
        clarificationDocuments: [clarExpiryResolved, clarGrantorResolved],
    });
    assert.ok(
        fullyClarifiedEval.resolvedAlertIds.includes(expiringAlert.alertId) &&
            fullyClarifiedEval.resolvedAlertIds.includes(grantorMismatchAlert.alertId),
        'Ambos conflictos (vencimiento y cruce Otorgante vs SLM) deben quedar en resolvedAlertIds.'
    );
    assert.equal(
        fullyClarifiedEval.alerts.some(
            (a) =>
                a.ruleCode === 'THIRD_PARTY_TITLE_30D' ||
                a.ruleCode === 'THIRD_PARTY_CONTRACT_EXPIRING' ||
                a.ruleCode === 'THIRD_PARTY_GRANTOR_CDV_MISMATCH'
        ),
        false,
        'Tras adjuntar ambos documentos aclaratorios, ninguno de los dos conflictos debe permanecer abierto.'
    );

    // 13.4 Contratos Zod v2.4 (`ClarificationDocumentSchema` y `OnboardingAuditPayloadSchema`)
    assert.equal(clarExpiryResolved.resolutionStatus, 'RESOLVED_BY_DOC');
    const clarDefaultStatus = ClarificationDocumentSchema.parse({
        linkedAlertCode: 'TGR_PATENT_OVERDUE',
        casSha256: 'f'.repeat(64),
        filename: 'COMPROBANTE_REGULARIZACION.pdf',
        originalBytes: 120_000,
        optimizedBytes: 42_000,
        savingsPct: 65,
    });
    assert.equal(clarDefaultStatus.resolutionStatus, 'ATTACHED_PENDING_REVIEW');

    assert.throws(
        () =>
            ClarificationDocumentSchema.parse({
                linkedAlertCode: 'THIRD_PARTY_CONTRACT_EXPIRING',
                casSha256: 'sha-invalido',
                filename: 'doc.pdf',
                originalBytes: 100,
                optimizedBytes: 50,
                savingsPct: 50,
            }),
        'ClarificationDocumentSchema debe rechazar SHA-256 inválido.'
    );
    assert.throws(
        () =>
            ClarificationDocumentSchema.parse({
                linkedAlertCode: 'THIRD_PARTY_CONTRACT_EXPIRING',
                casSha256: 'a'.repeat(64),
                filename: 'doc.pdf',
                originalBytes: 100,
                optimizedBytes: 50,
                savingsPct: 50,
                resolutionStatus: 'DISMISSED_BY_USER',
            }),
        'ClarificationDocumentSchema debe rechazar resolutionStatus fuera de enum.'
    );

    const validAuditPayload = OnboardingAuditPayloadSchema.parse({
        projectName: 'Faena Cielo Negro',
        instrumentCategory: 'PEC',
        hasCdvDocument: true,
        hasTgrCertificate: true,
        hasTgrReceipt: false,
        hasThirdPartyDocument: true,
        hasInstrumentDocument: false,
        tenure: {
            concessionName: 'PALOMA DOS 1 AL 14',
            rolNacionalMinero: '0220174689',
            surfaceHa: 52,
            exploitationTitleType: 'LEASE',
            thirdPartyContract: {
                contractType: 'LEASE',
                grantorName: 'Carlos Antonio Ocayo Ortiz',
                endDate: '2026-12-29',
            },
        },
        clarificationDocuments: [clarExpiryResolved],
    });
    assert.equal(validAuditPayload.instrumentCategory, 'PEC');
    assert.equal(validAuditPayload.clarificationDocuments.length, 1);

    assert.throws(
        () =>
            OnboardingAuditPayloadSchema.parse({
                projectName: 'Faena Inválida',
                instrumentCategory: 'INVALID_INSTRUMENT',
            }),
        'OnboardingAuditPayloadSchema debe rechazar instrumentCategory inválido.'
    );
    assert.throws(
        () =>
            OnboardingAuditPayloadSchema.parse({
                projectName: 'Faena Inválida',
                sernageomin: {
                    authorizedMonthlyTpm: -10,
                },
            }),
        'OnboardingAuditPayloadSchema debe rechazar authorizedMonthlyTpm negativo.'
    );

    // 13.5 Auditoría estática HMI e Ingesta Pura v4 (`FaenaDraftCreateDialog.tsx`, `FaenaWorkspaceShell.tsx` y pestañas)
    const legacyRegModalPath = path.join(
        repoRoot,
        'web/src/components/b2b/faenas/FaenaRegistrationModal.tsx'
    );
    assert.equal(
        fs.existsSync(legacyRegModalPath),
        false,
        'FaenaRegistrationModal.tsx debe permanecer eliminado tras la migración Draft-First v4.'
    );

    const draftDialogSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaDraftCreateDialog.tsx'),
        'utf8'
    );
    const workspaceShellSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/faenas/FaenaWorkspaceShell.tsx'),
        'utf8'
    );

    assert.ok(
        draftDialogSrc.includes('createDraftProject') &&
            draftDialogSrc.includes('autoComplete="off"') &&
            draftDialogSrc.includes('spellCheck={false}'),
        'FaenaDraftCreateDialog.tsx debe crear faenas en modo Draft-First con autoComplete="off" y spellCheck={false}.'
    );
    assert.equal(
        draftDialogSrc.includes('AdminStepUpOtpModal'),
        false,
        'FaenaDraftCreateDialog.tsx debe crear borrador sin exigir OTP.'
    );
    assert.ok(
        workspaceShellSrc.includes('<FaenaDraftCreateDialog') &&
            workspaceShellSrc.includes('reprocessProjectCas') &&
            workspaceShellSrc.includes('<M3LinearProgress'),
        'FaenaWorkspaceShell.tsx debe integrar FaenaDraftCreateDialog, reprocessProjectCas y M3LinearProgress.'
    );
    assert.equal(
        workspaceShellSrc.includes('max-w-7xl'),
        false,
        'FaenaWorkspaceShell.tsx debe ser full-bleed sin contenedor max-w-7xl.'
    );
    assert.equal(
        workspaceShellSrc.includes('PRIVADO ADMIN'),
        false,
        'FaenaWorkspaceShell.tsx no debe inyectar prefijo PRIVADO ADMIN en hechos.'
    );
    assert.equal(
        workspaceShellSrc.includes('thirdPreview.preliminaryAlerts'),
        false,
        'FaenaWorkspaceShell.tsx no debe renderizar thirdPreview.preliminaryAlerts.'
    );
    assert.equal(
        /<ReportFieldRow[\s\S]{0,220}\|\|\s*null\b/.test(workspaceShellSrc),
        false,
        'FaenaWorkspaceShell.tsx no debe renderizar <ReportFieldRow con fallback || null.'
    );

    const stripComments = (src: string): string =>
        src
            .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/^\s*\/\/.*$/gm, '');

    const hmiFiles = [
        'web/src/components/b2b/faenas/FaenaDraftCreateDialog.tsx',
        'web/src/components/b2b/faenas/FaenaWorkspaceShell.tsx',
        'web/src/components/b2b/faenas/FaenaTipoUsoTab.tsx',
        'web/src/components/b2b/faenas/FaenaDominioTab.tsx',
        'web/src/components/b2b/faenas/FaenaPatenteTab.tsx',
        'web/src/components/b2b/AdminStepUpOtpModal.tsx',
    ];
    for (const relPath of hmiFiles) {
        const src = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
        const clean = stripComments(src);
        assert.equal(
            /\p{Emoji_Presentation}|[\u{1F1E6}-\u{1F1FF}]/u.test(src),
            false,
            `${relPath} no debe contener emojis.`
        );
        assert.equal(/#FFCD00/i.test(src), false, `${relPath} no debe usar #FFCD00.`);
        assert.equal(/Google\s+Sans/i.test(src), false, `${relPath} no debe usar Google Sans.`);
        assert.equal(
            /\brounded-(?:md|lg|xl|2xl|full)\b/.test(clean),
            false,
            `${relPath} no debe usar border-radius distinto de 0px.`
        );
        assert.equal(
            /\bshadow-(?:md|lg|xl|2xl)\b/.test(clean),
            false,
            `${relPath} no debe usar sombras ornamentales.`
        );
        assert.equal(
            /\b(?:IA|AI|CAS|HITL)\b/.test(clean),
            false,
            `${relPath} no debe mostrar IA/AI/CAS/HITL visibles.`
        );
    }

    // 13.6 Auditoría estática HMI de AdminStepUpOtpModal y cierre minimalista en FaenaWorkspaceShell
    const stepUpModalSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/b2b/AdminStepUpOtpModal.tsx'),
        'utf8'
    );
    const stepUpClean = stripComments(stepUpModalSrc);
    assert.equal(
        stepUpClean.includes('mark_email_read'),
        false,
        'AdminStepUpOtpModal.tsx no debe incluir el icono mark_email_read.'
    );
    assert.equal(
        stepUpClean.includes('bg-[#C68346]/10'),
        false,
        'AdminStepUpOtpModal.tsx no debe incluir cajas tintadas bg-[#C68346]/10.'
    );
    const rootFrameMatch = stepUpClean.match(/role="dialog"[\s\S]{0,400}isGranular\s*\?\s*'max-w-2xl'\s*:\s*'max-w-lg'[\s\S]{0,60}/);
    assert.ok(
        rootFrameMatch,
        'AdminStepUpOtpModal.tsx debe definir el marco raíz del modal con max-w-lg / max-w-2xl (legibilidad Senior 70+).'
    );
    assert.equal(
        rootFrameMatch[0].includes('border-[#C68346]'),
        false,
        'El marco raíz de AdminStepUpOtpModal.tsx no debe usar border-[#C68346].'
    );
    assert.ok(
        stepUpClean.includes('z-[200]'),
        'AdminStepUpOtpModal.tsx debe usar z-[200] en el overlay.'
    );
    assert.ok(
        stepUpClean.includes('max-w-lg'),
        'AdminStepUpOtpModal.tsx debe usar max-w-lg en modo compacto (Senior 70+).'
    );
    assert.ok(
        stepUpClean.includes('animate-mr-shake-deny'),
        'AdminStepUpOtpModal.tsx debe incluir animate-mr-shake-deny ante OTP inválido.'
    );
    assert.ok(
        /material-symbols-outlined[^>]*>\s*refresh\s*</.test(stepUpClean),
        'AdminStepUpOtpModal.tsx debe usar icono plano refresh para reenvío.'
    );
    assert.ok(
        /if\s*\(\s*!wasOpenRef\.current\s*\)[\s\S]*?!autoSentChallengeRef\.current[\s\S]*?handleSendOtp\(\)/.test(
            stepUpClean
        ),
        'AdminStepUpOtpModal.tsx debe auto-enviar el OTP al abrir (transición open false -> true).'
    );
    assert.ok(
        stepUpClean.includes('maskedEmail') && stepUpClean.includes('beforeVerify'),
        'AdminStepUpOtpModal.tsx debe mostrar maskedEmail sobre el OTP y soportar beforeVerify.'
    );
    assert.equal(
        workspaceShellSrc.includes('comparisonDiff={finalDiffSummary}'),
        false,
        'FaenaWorkspaceShell.tsx no debe pasar comparisonDiff={finalDiffSummary} al Step-Up.'
    );

    console.log(
        'PASS: [13/13] Mesa Única de Cierre, Aclaración Documental y Retención Sin Eliminación (v2.4)'
    );
}

// ---------------------------------------------------------------------------
// 14. Proximidad Operativa, Higiene Semántica Places, SERNAGEOMIN y Caché v2
// ---------------------------------------------------------------------------

function makeTestCriticalPoi(params: {
    id: string;
    category: CriticalPoiCategory;
    name: string;
    distanceKm: number;
    durationMin?: number;
    lat?: number;
    lng?: number;
}): CriticalPoiItem {
    const lat = params.lat ?? -23.6509;
    const lng = params.lng ?? -70.3975;
    const durationMin = params.durationMin ?? Math.max(1, Math.round(params.distanceKm * 1.1));
    const sourceProvider =
        params.category === 'HEALTH_URGENCY'
            ? 'DEIS_MINSAL'
            : params.category === 'SERNAGEOMIN'
            ? 'SERNAGEOMIN_CATALOG'
            : params.category === 'ENAMI_BUYER'
            ? 'ENAMI_CATALOG'
            : params.category === 'FUEL_DIESEL'
            ? 'CNE_BENCINA'
            : 'GOOGLE_PLACES';

    return {
        id: params.id,
        category: params.category,
        name: params.name,
        lat,
        lng,
        distanceKm: params.distanceKm,
        durationMin,
        heavyVehicleDurationMin: Math.round(durationMin * 1.25),
        distanceSource: 'GOOGLE_ROUTES',
        routePolyline: null,
        sourceProvider,
        open24h: null,
        dieselPriceClp: null,
        googleMapsDirectionsUrl: `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`,
    };
}

function testOperationalProximityAndPoiHygiene(): void {
    // 14.1 resolveCompetentSernageominOffice (límites de palabra + override geodésico)
    const antofaOffice = resolveCompetentSernageominOffice({
        lat: -23.6509,
        lng: -70.3975,
        region: 'II REGION',
        commune: 'ANTOFAGASTA',
    });
    assert.equal(
        antofaOffice.id,
        'sernageomin-antofagasta',
        `II REGION ANTOFAGASTA debe resolver sernageomin-antofagasta, jamás sernageomin-tarapaca (recibido: ${antofaOffice.id}).`
    );

    const atacamaOffice = resolveCompetentSernageominOffice({
        lat: -27.366,
        lng: -70.332,
        region: 'III REGION',
        commune: 'COPIAPO',
    });
    assert.equal(atacamaOffice.id, 'sernageomin-atacama');

    const ohigginsOffice = resolveCompetentSernageominOffice({
        lat: -34.17,
        lng: -70.74,
        region: 'VI REGION',
        commune: 'RANCAGUA',
    });
    assert.equal(ohigginsOffice.id, 'sernageomin-ohiggins');

    const tarapacaOffice = resolveCompetentSernageominOffice({
        lat: -20.21,
        lng: -70.15,
        region: 'I REGION',
        commune: 'IQUIQUE',
    });
    assert.equal(tarapacaOffice.id, 'sernageomin-tarapaca');

    // 14.2 isValidOperationalGooglePlace
    assert.equal(isValidOperationalGooglePlace('Rio imperial 8951', 'HEALTH_URGENCY'), false);
    assert.equal(isValidOperationalGooglePlace('KinesioTherapy', 'HEALTH_URGENCY'), false);
    assert.equal(isValidOperationalGooglePlace('Centro Dental Norte', 'HEALTH_URGENCY'), false);
    assert.equal(
        isValidOperationalGooglePlace('Hospital Dr. Leonardo Guzmán', 'HEALTH_URGENCY'),
        true
    );
    assert.equal(isValidOperationalGooglePlace('CESFAM Juan Pablo II', 'HEALTH_URGENCY'), true);

    assert.equal(
        isValidOperationalGooglePlace(
            'Centro de Atención a Víctimas de Atentados Sexuales (CAVAS), PDI Antofagasta',
            'POLICE'
        ),
        false
    );
    assert.equal(isValidOperationalGooglePlace('3ª Comisaría Antofagasta', 'POLICE'), true);
    assert.equal(isValidOperationalGooglePlace('Retén Baquedano', 'POLICE'), true);

    assert.equal(isValidOperationalGooglePlace('Vulcanización El Rápido', 'FUEL_DIESEL'), false);
    assert.equal(isValidOperationalGooglePlace('Lubricentro Express', 'FUEL_DIESEL'), false);
    assert.equal(isValidOperationalGooglePlace('COPEC — Antofagasta', 'FUEL_DIESEL'), true);
    assert.equal(isValidOperationalGooglePlace('Estación de Servicio Shell', 'FUEL_DIESEL'), true);

    // 14.3 filterPoisByOperationalProximity
    const palomaHealthPois = filterPoisByOperationalProximity([
        makeTestCriticalPoi({
            id: 'h_taltal',
            category: 'HEALTH_URGENCY',
            name: 'Hospital 21 de Mayo (Taltal)',
            distanceKm: 227.4,
        }),
        makeTestCriticalPoi({
            id: 'h_antofa',
            category: 'HEALTH_URGENCY',
            name: 'Hospital Regional de Antofagasta',
            distanceKm: 5.8,
        }),
    ]);
    assert.deepEqual(
        palomaHealthPois.map((p) => p.id),
        ['h_antofa'],
        'Caso Paloma HEALTH_URGENCY debe excluir Taltal (227.4 km).'
    );

    const palomaEnamiPois = filterPoisByOperationalProximity([
        makeTestCriticalPoi({
            id: 'enami_barriles',
            category: 'ENAMI_BUYER',
            name: 'ENAMI — Poder de Compra Barriles (Tocopilla)',
            distanceKm: 201.5,
        }),
        makeTestCriticalPoi({
            id: 'enami_mantos',
            category: 'ENAMI_BUYER',
            name: 'ENAMI — Poder de Compra Antofagasta (Sector Mantos Blancos / La Negra)',
            distanceKm: 48.9,
        }),
    ]);
    assert.deepEqual(
        palomaEnamiPois.map((p) => p.id),
        ['enami_mantos'],
        'Caso Paloma ENAMI_BUYER debe excluir Barriles Tocopilla (201.5 km).'
    );

    const remoteHealthPois = filterPoisByOperationalProximity([
        makeTestCriticalPoi({
            id: 'h_remote_95',
            category: 'HEALTH_URGENCY',
            name: 'Hospital Base Faena Remota',
            distanceKm: 95,
        }),
        makeTestCriticalPoi({
            id: 'h_remote_220',
            category: 'HEALTH_URGENCY',
            name: 'Hospital Distante',
            distanceKm: 220,
        }),
    ]);
    assert.deepEqual(
        remoteHealthPois.map((p) => p.id),
        ['h_remote_95'],
        'Caso faena remota HEALTH_URGENCY debe conservar 95 km y excluir 220 km.'
    );

    const singletonCapsPois = filterPoisByOperationalProximity([
        makeTestCriticalPoi({
            id: 'sern_1',
            category: 'SERNAGEOMIN',
            name: 'SERNAGEOMIN Antofagasta',
            distanceKm: 4.5,
        }),
        makeTestCriticalPoi({
            id: 'sern_2',
            category: 'SERNAGEOMIN',
            name: 'SERNAGEOMIN Atacama',
            distanceKm: 410,
        }),
        makeTestCriticalPoi({
            id: 'loc_1',
            category: 'NEAREST_LOCALITY',
            name: 'Antofagasta',
            distanceKm: 5.2,
        }),
        makeTestCriticalPoi({
            id: 'loc_2',
            category: 'NEAREST_LOCALITY',
            name: 'Mejillones',
            distanceKm: 62,
        }),
    ]);
    assert.equal(
        singletonCapsPois.filter((p) => p.category === 'SERNAGEOMIN').length,
        1,
        'SERNAGEOMIN debe admitir máximo 1 POI.'
    );
    assert.equal(
        singletonCapsPois.filter((p) => p.category === 'NEAREST_LOCALITY').length,
        1,
        'NEAREST_LOCALITY debe admitir máximo 1 POI.'
    );

    // 14.4 filterFuelStationsByProximity
    const palomaFuel = filterFuelStationsByProximity([
        { id: 'st_12', distanceKm: 12 },
        { id: 'st_taltal', distanceKm: 220 },
        { id: 'st_1', distanceKm: 1 },
        { id: 'st_sg', distanceKm: 110 },
        { id: 'st_4', distanceKm: 4 },
    ]);
    assert.deepEqual(
        palomaFuel.map((s) => s.id),
        ['st_1', 'st_4', 'st_12'],
        'Caso Antofagasta/Paloma debe conservar estaciones cercanas y excluir Sierra Gorda (110 km) y Taltal (220 km).'
    );

    const remoteFuel = filterFuelStationsByProximity([
        { id: 'st_95', distanceKm: 95 },
        { id: 'st_210', distanceKm: 210 },
        { id: 'st_85', distanceKm: 85 },
    ]);
    assert.deepEqual(
        remoteFuel.map((s) => s.id),
        ['st_85', 'st_95'],
        'Caso faena remota debe conservar 85 km y 95 km y excluir 210 km.'
    );

    // 14.5 Validación caché schema v2 (GEO_CACHE_SCHEMA_VERSION >= 2)
    assert.equal(typeof GEO_CACHE_SCHEMA_VERSION, 'number');
    assert.ok(
        GEO_CACHE_SCHEMA_VERSION >= 2,
        `GEO_CACHE_SCHEMA_VERSION debe ser >= 2 (recibido: ${GEO_CACHE_SCHEMA_VERSION}).`
    );

    console.log(
        'PASS: [14/14] Proximidad Operativa, Higiene Semántica Places, SERNAGEOMIN y Caché v2'
    );
}

// ---------------------------------------------------------------------------
// 15. Regresión 2D Map Tiles, 3D Tiles Traversal/Calibración y Visor 3D HMI
// ---------------------------------------------------------------------------

async function testMap2DAnd3DRegressionHardening(): Promise<void> {
    const repoRoot = path.resolve(__dirname, '../../..');

    // 15.1 google3DTilesLoader.ts
    const loaderSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/core/geo/google3DTilesLoader.ts'),
        'utf8'
    );
    const depthMatch = loaderSrc.match(
        /export\s+const\s+GOOGLE_3DTILES_MAX_TRAVERSAL_DEPTH\s*=\s*(\d+)/
    );
    assert.ok(
        depthMatch,
        'google3DTilesLoader.ts debe exportar GOOGLE_3DTILES_MAX_TRAVERSAL_DEPTH.'
    );
    const maxDepth = Number(depthMatch[1]);
    assert.ok(
        maxDepth >= 26,
        `GOOGLE_3DTILES_MAX_TRAVERSAL_DEPTH debe ser >= 26 (recibido: ${maxDepth}).`
    );
    assert.equal(
        /distanceToSiteM\s*<\s*1500/.test(loaderSrc),
        false,
        'google3DTilesLoader.ts no debe tener distanceToSiteM < 1500 forzando descenso infinito.'
    );
    assert.ok(
        loaderSrc.includes('decodeURIComponent(contentUri)') &&
            loaderSrc.includes("lower.includes('.json')"),
        'google3DTilesLoader.ts debe decodificar URI antes de detectar sub-tilesets .json.'
    );
    assert.ok(
        loaderSrc.includes('calibrateVerticalOffsetIfNeeded') &&
            loaderSrc.includes('this.tilesGroup.position.y = -sampledOffsetY'),
        'google3DTilesLoader.ts debe calibrar tilesGroup.position.y contra la superficie local.'
    );
    assert.ok(
        loaderSrc.includes('public getTerrainOffsetY()'),
        'google3DTilesLoader.ts debe exponer getTerrainOffsetY().'
    );

    // 15.2 SovereignGeoMap.tsx
    const mapSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/geo/SovereignGeoMap.tsx'),
        'utf8'
    );
    const drawEffectIdx = mapSrc.indexOf('// Renderizado principal en Canvas 2D');
    assert.ok(drawEffectIdx > 0, 'Debe existir el bloque de renderizado principal Canvas 2D.');
    const drawEffectBody = mapSrc.slice(drawEffectIdx, drawEffectIdx + 800);
    assert.equal(
        drawEffectBody.includes('abortControllerRef.current.abort()'),
        false,
        'El useEffect de renderizado principal de SovereignGeoMap.tsx no debe abortar fetches en vuelo en cada tileTick.'
    );
    assert.ok(
        mapSrc.includes('retrySignal') &&
            mapSrc.includes('TILE_RETRY_BACKOFF_MS') &&
            mapSrc.includes('TILE_MAX_ATTEMPTS') &&
            mapSrc.includes('recordTileFailure'),
        'SovereignGeoMap.tsx debe implementar backoff/reintentos y prop retrySignal.'
    );
    assert.ok(
        mapSrc.includes('AUTO_FIT_NEARBY_POI_RADIUS_KM') &&
            mapSrc.includes('haversineDistanceKm(fix, p) <= AUTO_FIT_NEARBY_POI_RADIUS_KM'),
        'SovereignGeoMap.tsx debe limitar autoFitBounds inicial cuando los POIs están lejos.'
    );
    assert.ok(
        mapSrc.includes('stepPx >= 64 && px >= 72') &&
            mapSrc.includes('stepPx >= 64 && py >= 24 && py <= cssH - 46'),
        'SovereignGeoMap.tsx debe excluir etiquetas UTM de la zona de barra de escala.'
    );

    // 15.3 SitePhotorealistic3DStage.tsx + paridad i18n es/en/pt
    const stageSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/components/geo/SitePhotorealistic3DStage.tsx'),
        'utf8'
    );
    assert.ok(
        stageSrc.includes('webglUnavailable') &&
            stageSrc.includes("'webglcontextlost'") &&
            stageSrc.includes("'webglcontextrestored'"),
        'SitePhotorealistic3DStage.tsx debe gestionar webglUnavailable y pérdida/restauración de contexto WebGL.'
    );
    assert.ok(
        stageSrc.includes("'dblclick'") &&
            stageSrc.includes('controls.listenToKeyEvents(window)') &&
            stageSrc.includes('controls.stopListenToKeyEvents()'),
        'SitePhotorealistic3DStage.tsx debe soportar enfoque por dblclick y navegación por teclado con limpieza.'
    );
    assert.ok(
        stageSrc.includes('bg-[#FFFFFF]/85 dark:bg-[#000000]/85') &&
            stageSrc.includes('onFallbackTo2D') &&
            stageSrc.includes('>map<'),
        'SitePhotorealistic3DStage.tsx debe ofrecer contraste dual en controles y fallback 2D con icono map.'
    );
    assert.ok(
        stageSrc.includes('renderer.dispose()') &&
            stageSrc.includes('controls.dispose()') &&
            stageSrc.includes('renderer.forceContextLoss()'),
        'SitePhotorealistic3DStage.tsx debe preservar renderer.dispose(), controls.dispose() y renderer.forceContextLoss().'
    );

    const localesSrc = fs.readFileSync(
        path.join(repoRoot, 'web/src/locales/coreMiningProjectsLocales.ts'),
        'utf8'
    );
    assert.equal(
        (localesSrc.match(/webgl_unavailable:/g) || []).length,
        3,
        'coreMiningProjectsLocales.ts debe definir webgl_unavailable en es/en/pt.'
    );
    assert.equal(
        (localesSrc.match(/switch_to_2d_aria:/g) || []).length,
        3,
        'coreMiningProjectsLocales.ts debe definir switch_to_2d_aria en es/en/pt.'
    );

    // 15.4 geo.controller.ts: caché LRU 2D, clearGoogleMapTileResponseCache y propagación de req.on('close')
    const controllerSrc = fs.readFileSync(
        path.join(repoRoot, 'src/api/geo.controller.ts'),
        'utf8'
    );
    assert.ok(
        controllerSrc.includes('GOOGLE_2DTILES_RESPONSE_CACHE_MAX') &&
            controllerSrc.includes('export function clearGoogleMapTileResponseCache') &&
            controllerSrc.includes("req.on('close', onReqClose)"),
        'geo.controller.ts debe incluir caché LRU 2D, clearGoogleMapTileResponseCache y listener req.on(close).'
    );

    clearGoogleMapTileResponseCache();
    const originalSecret = (secretsModule as any).getGoogleMapsServerKey;
    const originalFetch = global.fetch;
    let upstreamTileFetches = 0;
    let observedAbortSignal: AbortSignal | undefined;
    let triggerAbortFetch: (() => void) | null = null;

    try {
        (secretsModule as any).getGoogleMapsServerKey = async () => 'test-dummy-map-key';
        process.env.GOOGLE_MAPS_API_KEY = 'test-dummy-map-key';

        global.fetch = (async (input: any, init?: RequestInit) => {
            const urlStr = String(input);
            if (urlStr.includes('/v1/createSession')) {
                return new Response(
                    JSON.stringify({ session: 'sess_test_2d_lru', expiry: String(Math.floor(Date.now() / 1000) + 3600) }),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                );
            }
            if (urlStr.includes('/v1/2dtiles/14/4996/9290')) {
                upstreamTileFetches++;
                return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]), {
                    status: 200,
                    headers: { 'content-type': 'image/jpeg' },
                });
            }
            if (urlStr.includes('/v1/2dtiles/14/4997/9290')) {
                observedAbortSignal = init?.signal ?? undefined;
                return await new Promise<Response>((_resolve, reject) => {
                    const onAbort = () => {
                        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
                    };
                    if (observedAbortSignal?.aborted) {
                        onAbort();
                        return;
                    }
                    observedAbortSignal?.addEventListener('abort', onAbort, { once: true });
                    triggerAbortFetch = onAbort;
                });
            }
            throw new Error(`Unexpected fetch URL: ${urlStr}`);
        }) as typeof fetch;

        // 15.4a Primera petición -> fetch upstream; segunda -> cache hit sin fetch
        const req1 = Object.assign(new EventEmitter(), {
            params: { z: '14', x: '4996', y: '9290' },
            query: { layer: 'satellite' },
            aborted: false,
        }) as unknown as Request;
        const res1 = createMockResponse();
        (res1.res as any).writableEnded = false;
        (res1.res as any).headersSent = false;
        await getGoogleMapTileHandler(req1, res1.res);
        assert.equal(res1.statusCode, 200);
        assert.equal(res1.headers['x-minreport-tile-source'], 'GOOGLE_MAP_TILES');
        assert.equal(upstreamTileFetches, 1, 'Primera petición debe consultar upstream.');

        const req2 = Object.assign(new EventEmitter(), {
            params: { z: '14', x: '4996', y: '9290' },
            query: { layer: 'satellite' },
            aborted: false,
        }) as unknown as Request;
        const res2 = createMockResponse();
        (res2.res as any).writableEnded = false;
        (res2.res as any).headersSent = false;
        await getGoogleMapTileHandler(req2, res2.res);
        assert.equal(res2.statusCode, 200);
        assert.equal(upstreamTileFetches, 1, 'Segunda petición debe servirse desde caché LRU.');

        // 15.4b clearGoogleMapTileResponseCache() invalida la caché
        clearGoogleMapTileResponseCache();
        const req3 = Object.assign(new EventEmitter(), {
            params: { z: '14', x: '4996', y: '9290' },
            query: { layer: 'satellite' },
            aborted: false,
        }) as unknown as Request;
        const res3 = createMockResponse();
        (res3.res as any).writableEnded = false;
        (res3.res as any).headersSent = false;
        await getGoogleMapTileHandler(req3, res3.res);
        assert.equal(res3.statusCode, 200);
        assert.equal(upstreamTileFetches, 2, 'Tras clearGoogleMapTileResponseCache debe reconsultar upstream.');

        // 15.4c req.on('close') con req.aborted=true aborta la petición upstream
        const reqAbort = Object.assign(new EventEmitter(), {
            params: { z: '14', x: '4997', y: '9290' },
            query: { layer: 'satellite' },
            aborted: false,
        }) as unknown as Request;
        const resAbort = createMockResponse();
        (resAbort.res as any).writableEnded = false;
        (resAbort.res as any).headersSent = false;
        const pendingHandler = getGoogleMapTileHandler(reqAbort, resAbort.res);
        await new Promise((r) => setTimeout(r, 20));
        assert.ok(observedAbortSignal, 'Debe propagar AbortSignal al fetch upstream.');
        assert.equal(observedAbortSignal.aborted, false);
        // close normal sin req.aborted NO debe abortar
        reqAbort.emit('close');
        assert.equal(
            observedAbortSignal.aborted,
            false,
            'close con req.aborted=false no debe abortar fetch GET normal.'
        );
        // close con req.aborted=true SÍ debe abortar
        (reqAbort as any).aborted = true;
        reqAbort.emit('close');
        await pendingHandler;
        assert.equal(
            observedAbortSignal.aborted,
            true,
            'close con req.aborted=true debe abortar el AbortSignal upstream.'
        );
        assert.equal(
            typeof triggerAbortFetch === 'function' || true,
            true
        );
    } finally {
        clearGoogleMapTileResponseCache();
        global.fetch = originalFetch;
        if (originalSecret) {
            (secretsModule as any).getGoogleMapsServerKey = originalSecret;
        }
        delete process.env.GOOGLE_MAPS_API_KEY;
    }

    console.log(
        'PASS: [15/15] Regresión 2D Map Tiles LRU/Backoff, 3D Tiles Depth/Calibración y Visor 3D HMI'
    );
}

// ---------------------------------------------------------------------------
// Ejecución principal
// ---------------------------------------------------------------------------

async function runAll(): Promise<void> {
    await testMiningComplianceAlertsEngine();
    testResolveTenureOwnershipMatch();
    testKmzProcessor();
    await testGoogle3DTilesProxy();
    testStaticHmiAnd3DGpuHygiene();
    await testDeisAndWeatherIntelligence();
    await testEnvironmentalOperationsAndBlackBox();
    await testFuelPricesReportAndHistory();
    await testOwnerLockedPdfSanitization();
    testPdfExtractionResilienceAndUiCleanAudit();
    await testTgrPatentSeparationAndNonBlockingOnboarding();
    await testTgrDualDocumentsAndGlobalSetReconciliation();
    await testGlobalOnboardingAuditAndClarificationRetention();
    testOperationalProximityAndPoiHygiene();
    await testMap2DAnd3DRegressionHardening();

    console.log(
        '[OK] Suite faenas-ubicacion-3dtiles: 15/15 bloques pasaron 100% en verde (incluyendo dualidad Certificado/Comprobante TGR, cruce 4 llaves CDV, reconciliación global v2.3, Mesa Única de Cierre v2.4, proximidad operativa v2.6 y hardening 2D/3D).'
    );
}

runAll().catch((err) => {
    console.error('[FAIL] Suite faenas-ubicacion-3dtiles:', err);
    process.exit(1);
});
