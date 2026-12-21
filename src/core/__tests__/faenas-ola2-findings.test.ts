import assert from 'node:assert/strict';
import {
    CdvFreshnessStatusSchema,
    FindingsSummarySchema,
    OperationalEligibilitySchema,
    PillarExtractionRecordSchema,
    PillarFindingSchema,
    TgrPatentStatusSchema,
} from '../../contracts/mining-projects.contracts';
import {
    MiningComplianceAlertsEngine,
    evaluateCdvFreshnessUnified,
    evaluateProjectComplianceAlerts,
    evaluateTgrPatentTaxPeriod,
    reconcileProjectAlerts,
} from '../mining/MiningComplianceAlertsEngine';
import {
    ProjectConsolidationEngine,
    consolidateProjectStatePure,
} from '../mining/ProjectConsolidationEngine';
import {
    evaluateOfftakeCrossCheckFindings,
    offtakeFlagsToPillarFindings,
} from '../mining/pillars/offtake-crosscheck';

interface MockDoc {
    data: Record<string, any>;
    subcollections: Map<string, Map<string, MockDoc>>;
}

function createMockFirestore() {
    const rootCollections = new Map<string, Map<string, MockDoc>>();

    const getOrCreateDoc = (colMap: Map<string, MockDoc>, docId: string): MockDoc => {
        let entry = colMap.get(docId);
        if (!entry) {
            entry = { data: {}, subcollections: new Map() };
            colMap.set(docId, entry);
        }
        return entry;
    };

    const makeCollectionRef = (colMap: Map<string, MockDoc>) => ({
        doc(docId: string) {
            return makeDocRef(colMap, docId);
        },
        async get() {
            const docs = Array.from(colMap.entries()).map(([id, entry]) => ({
                id,
                exists: Object.keys(entry.data).length > 0,
                data: () => ({ ...entry.data }),
            }));
            return { docs };
        },
    });

    const makeDocRef = (colMap: Map<string, MockDoc>, docId: string) => ({
        id: docId,
        async get() {
            const entry = colMap.get(docId);
            const exists = Boolean(entry && Object.keys(entry.data).length > 0);
            return {
                id: docId,
                exists,
                data: () => (entry ? { ...entry.data } : undefined),
            };
        },
        async set(patch: Record<string, any>, opts?: { merge?: boolean }) {
            const entry = getOrCreateDoc(colMap, docId);
            if (opts?.merge) {
                entry.data = { ...entry.data, ...patch };
            } else {
                entry.data = { ...patch };
            }
        },
        collection(subName: string) {
            const entry = getOrCreateDoc(colMap, docId);
            let sub = entry.subcollections.get(subName);
            if (!sub) {
                sub = new Map();
                entry.subcollections.set(subName, sub);
            }
            return makeCollectionRef(sub);
        },
    });

    const db: any = {
        collection(name: string) {
            let colMap = rootCollections.get(name);
            if (!colMap) {
                colMap = new Map();
                rootCollections.set(name, colMap);
            }
            return makeCollectionRef(colMap);
        },
        batch() {
            const ops: Array<() => Promise<void>> = [];
            return {
                set(ref: any, data: Record<string, any>, opts?: { merge?: boolean }) {
                    ops.push(() => ref.set(data, opts));
                },
                async commit() {
                    for (const op of ops) await op();
                },
            };
        },
        _root: rootCollections,
    };
    return db;
}

const TENANT_ID = 'tenant_ola2_test';
const PROJECT_ID = 'proj_ola2_test';
const NOW_MS = Date.UTC(2026, 11, 21); // 2026-12-21
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);

function daysAgoIso(days: number): string {
    return new Date(NOW_MS - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function run() {
    // 1. Contratos Zod: PillarFindingSchema sin max(2000), PillarExtractionRecordSchema, enums unificados
    const bigPageFinding = PillarFindingSchema.parse({
        findingId: 'f_big_page_test',
        kind: 'REGULATORY_LIMIT',
        severity: 'CRITICAL',
        ruleCode: 'DM_EXCEEDS_1000_TPM_DS1_2024',
        pillarId: 'P4_SERNAGEOMIN',
        field: 'authorizedMonthlyTpm',
        sources: [{ pillarId: 'P4_SERNAGEOMIN', documentId: 'doc_1', sourcePage: 2540, value: '1500' }],
        sourcePage: 2540,
        remediationTab: 'INSTRUMENTO',
        blockingOperation: true,
        status: 'OPEN',
        title: 'Capacidad supera el límite D.S. N° 1/2024 de 1.000 t/mes.',
    });
    assert.equal(bigPageFinding.sourcePage, 2540, 'sourcePage no debe truncarse/rechazarse > 2000.');

    const extractionRecord = PillarExtractionRecordSchema.parse({
        extractionId: 'ext_1',
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        pillar: 'P4_SERNAGEOMIN',
        documentCategory: 'RES_SERNAGEOMIN_DM',
        casSha256: SHA_A,
        extractorVersion: 'v4.0',
        extractedAt: '2026-12-21T00:00:00.000Z',
        findings: [bigPageFinding],
        deterministicValidations: {
            tenureFlags: [],
            crossCheckFlags: [],
            effectiveLegalExpiryDate: '2030-01-01',
            taxIdChecks: [{ field: 'rut', value: '76.123.456-7', valid: false, normalized: '761234567' }],
            cdvFreshnessStatus: 'AGING_61_75',
        },
    });
    assert.equal(extractionRecord.findings?.length, 1);
    assert.equal(CdvFreshnessStatusSchema.parse('AGING_61_75'), 'AGING_61_75');
    assert.equal(CdvFreshnessStatusSchema.parse('AGING_76_90'), 'AGING_76_90');
    assert.equal(TgrPatentStatusSchema.parse('DUE_MARCH'), 'DUE_MARCH');
    assert.equal(OperationalEligibilitySchema.parse('ELIGIBLE_WITH_GAPS'), 'ELIGIBLE_WITH_GAPS');
    console.log('PASS [1]: Contratos PillarFinding, PillarExtractionRecord y enums unificados');

    // 2. DM > 1000 t/mes genera alerta bloqueante persistida (DM_EXCEEDS_1000_TPM_DS1_2024) y BLOCKED_LEGAL
    const dbDm = createMockFirestore();
    await dbDm.collection('project_profiles').doc(PROJECT_ID).set({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        projectName: 'Faena DM Excedida',
        operationalStatus: 'ACTIVE',
        regulatoryStage: 'DECLARACION_MINERA',
        commune: 'Copiapó',
        hasExactLocation: true,
        locationPrecision: 'EXACT_UTM',
        geoFix: { lat: -27.36, lng: -70.33 },
        sernageomin: {
            resolutionNumber: 'RES-DM-101',
            resolutionDate: '2025-01-10',
            expiryDate: '2030-01-10',
            authorizedMonthlyTpm: 1500,
            closurePlanType: 'EXEMPT_DM',
        },
    });
    await dbDm
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('mining_tenures')
        .doc('ten_1')
        .set({
            concessionName: 'ALFA 1',
            concessionType: 'EXPLOITATION',
            exploitationTitleType: 'OWNED',
            registeredOwnerName: 'MINERA ALFA SPA',
            conservadorMinas: 'CBR Copiapó',
            fojas: '10',
            numero: '20',
            anio: 2020,
            commune: 'Copiapó',
            surfaceHa: 100,
            rolNacionalMinero: '03101-1234-5',
            cdvIssueDate: daysAgoIso(10),
            tgrPatentCasSha256: SHA_A,
            tgrPatentPaidYears: [2026],
        });

    const dmReconciled = await reconcileProjectAlerts(dbDm, TENANT_ID, PROJECT_ID, NOW_MS);
    const dmAlert = dmReconciled.activeAlerts.find(
        (a) => a.ruleCode === 'DM_EXCEEDS_1000_TPM_DS1_2024'
    );
    assert.ok(dmAlert, 'Debe generar DM_EXCEEDS_1000_TPM_DS1_2024 cuando DM > 1000 t/mes.');
    assert.equal(dmAlert.severity, 'CRITICAL');
    assert.equal(dmAlert.blocking, true);
    assert.equal(dmAlert.blockingOperation, true);
    assert.equal(dmReconciled.realEligibility, 'BLOCKED_LEGAL');
    const dmAlertPersisted = await dbDm
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('compliance_alerts')
        .doc(dmAlert.alertId)
        .get();
    assert.equal(dmAlertPersisted.exists, true, 'La alerta DM debe persistirse en compliance_alerts.');
    console.log('PASS [2]: DM_EXCEEDS_1000_TPM_DS1_2024 persistida y BLOCKED_LEGAL');

    // 3. offtakeCrossCheckFlags persisten en P8 y aparecen en compliance_alerts
    const dbOfftake = createMockFirestore();
    await dbOfftake.collection('project_profiles').doc(PROJECT_ID).set({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        projectName: 'Faena Offtake Persist',
        operationalStatus: 'ACTIVE',
        regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
        commune: 'Taltal',
        sernageomin: {
            resolutionNumber: 'RES-PEC-200',
            resolutionDate: '2024-01-01',
            expiryDate: '2028-12-31',
            authorizedMonthlyTpm: 1000,
            closurePlanResolution: 'RES-PC-200',
            closurePlanExpiryDate: '2028-12-31',
            closurePlanType: 'SIMPLIFIED',
        },
    });
    await dbOfftake
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('mining_tenures')
        .doc('ten_off')
        .set({
            concessionName: 'BETA 1',
            concessionType: 'EXPLOITATION',
            exploitationTitleType: 'OWNED',
            registeredOwnerName: 'MINERA BETA SPA',
            conservadorMinas: 'CBR Taltal',
            fojas: '12',
            numero: '24',
            anio: 2021,
            commune: 'Taltal',
            surfaceHa: 80,
            rolNacionalMinero: '02104-5555-K',
            cdvIssueDate: daysAgoIso(10),
            tgrPatentCasSha256: SHA_A,
            tgrPatentPaidYears: [2026],
        });
    await dbOfftake
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('commercial_offtake_digests')
        .doc('dig_p7')
        .set({
            documentCategory: 'PRIVATE_BUYER_CONTRACT',
            buyerEntityName: 'COMPRADOR PRIVADO SA',
            monthlyVolumeLimitTms: 1200,
            contractEndDate: '2031-06-30',
            casSha256: SHA_B,
        });

    const p8Res = await ProjectConsolidationEngine.consolidateProject(
        dbOfftake,
        TENANT_ID,
        PROJECT_ID,
        { nowMs: NOW_MS }
    );
    assert.ok(
        p8Res.offtakeCrossCheckFlags.some((f) => f.flagCode === 'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY'),
        'P8 debe emitir OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY.'
    );
    assert.ok(
        p8Res.projectPatch.offtakeCrossCheckFlags.length >= 1,
        'P8 debe persistir offtakeCrossCheckFlags en projectPatch.'
    );
    assert.ok(
        p8Res.findings.some((f) => f.ruleCode === 'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY'),
        'P8 debe persistir findings derivados de offtakeCrossCheckFlags.'
    );
    assert.ok(
        p8Res.reconciliation?.activeAlerts.some(
            (a) => a.ruleCode === 'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY'
        ),
        'compliance_alerts debe persistir OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY.'
    );

    const helperOut = evaluateOfftakeCrossCheckFindings({
        project: {
            projectId: PROJECT_ID,
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { resolutionNumber: 'R1', expiryDate: '2028-12-31', authorizedMonthlyTpm: 500, closurePlanResolution: '', closurePlanType: 'PENDING', rcaNumber: '' },
        },
        contractEndDate: '2030-01-01',
        monthlyVolumeLimitTms: 700,
        pillarId: 'P7_COMPRADORES',
        casSha256: SHA_B,
    });
    assert.equal(helperOut.findings.length, 2);
    assert.equal(helperOut.findings[0].remediationTab, 'PODERES_COMPRA');
    const converted = offtakeFlagsToPillarFindings(helperOut.flags, { pillarId: 'P6_ENAMI' });
    assert.equal(converted[0].remediationTab, 'ENAMI');
    console.log('PASS [3]: offtakeCrossCheckFlags persistidos en P8, findings y compliance_alerts');

    // 4. Cuota sumada P6 + P7 > sernaTpm (aunque cada una por separado <= sernaTpm)
    const combinedQuotaEval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: NOW_MS,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            commune: 'Taltal',
            hasExactLocation: true,
            locationPrecision: 'EXACT_UTM',
            geoFix: { lat: -25.4, lng: -70.48 },
            sernageomin: {
                resolutionNumber: 'RES-PEC-300',
                resolutionDate: '2024-01-01',
                expiryDate: '2028-12-31',
                authorizedMonthlyTpm: 1000,
                closurePlanResolution: 'PC-300',
                closurePlanExpiryDate: '2028-12-31',
                closurePlanType: 'SIMPLIFIED',
            },
            enamiPadron: {
                enrolled: true,
                padronNumber: 'EN-123',
                expiryDate: '2028-12-31',
                authorizedMonthlyTms: 600,
                corporateGoodStandingDate: daysAgoIso(10),
            },
        },
        tenures: [
            {
                id: 'ten_q',
                data: {
                    concessionName: 'GAMMA 1',
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    registeredOwnerName: 'MINERA GAMMA SPA',
                    conservadorMinas: 'CBR Taltal',
                    fojas: '1',
                    numero: '2',
                    anio: 2022,
                    commune: 'Taltal',
                    surfaceHa: 50,
                    rolNacionalMinero: '02104-9999-1',
                    cdvIssueDate: daysAgoIso(10),
                    tgrPatentCasSha256: SHA_A,
                    tgrPatentPaidYears: [2026],
                },
            },
        ],
        offtakeDigests: [
            {
                id: 'dig_priv',
                data: {
                    documentCategory: 'PRIVATE_BUYER_CONTRACT',
                    buyerEntityName: 'COMPRADOR X',
                    monthlyVolumeLimitTms: 550,
                    contractEndDate: '2028-06-30',
                },
            },
        ],
    });
    assert.ok(
        combinedQuotaEval.alerts.some((a) => a.ruleCode === 'COMERCIAL_QUOTA_EXCEEDS_TPM'),
        'P6 (600) + P7 (550) = 1150 > 1000 debe disparar COMERCIAL_QUOTA_EXCEEDS_TPM.'
    );
    assert.equal(
        combinedQuotaEval.alerts.some((a) => a.ruleCode === 'ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN'),
        false,
        'ENAMI individual (600 <= 1000) no debe disparar ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN.'
    );
    console.log('PASS [4]: Cuota sumada P6 + P7 > sernaTpm detectada');

    // 5. Conflicto surfaceHa P1 vs P2, pertenencias, titular cruzado + propagación P8 completa
    const p8ConflictOut = consolidateProjectStatePure({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        nowMs: NOW_MS,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            commune: 'Vallenar',
            sernageomin: {
                resolutionNumber: 'RES-400',
                resolutionDate: '2024-01-01',
                expiryDate: '2029-12-31',
                authorizedMonthlyTpm: 2000,
                closurePlanResolution: 'PC-400',
                closurePlanExpiryDate: '2029-12-31',
                closurePlanType: 'SIMPLIFIED',
            },
        },
        tenures: [
            {
                id: 'ten_1',
                data: {
                    registeredOwnerTaxId: '76.123.456-0', // No es RUT persona natural TGR -> no debe blanquearse
                    registeredOwnerName: 'MINERA ORIGINAL SPA',
                    exploitationTitleType: 'LEASE',
                },
            },
        ],
        legalDocuments: [],
        pillarExtractions: [
            {
                id: 'pe_p1',
                data: {
                    pillar: 'P1_CDV',
                    casSha256: SHA_A,
                    extractedAt: NOW_MS,
                    structuredProposal: {
                        tenure: {
                            registeredOwnerName: 'MINERA ORIGINAL SPA',
                            concessionName: 'DELTA 1',
                            surfaceHa: 120,
                            cantidadPertenencias: 24,
                            commune: 'Vallenar',
                            cdvIssueDate: daysAgoIso(15),
                            conservadorMinas: 'CBR Vallenar',
                            fojas: '100',
                            numero: '50',
                            anio: 2019,
                        },
                        cdv: {
                            gravamenes: [{ kind: 'HIPOTECA', detail: 'Inscripción Fs. 20 N° 10' }],
                            concessions: [
                                { concessionName: 'DELTA 1', surfaceHa: 120, cantidadPertenencias: 24 },
                                { concessionName: 'DELTA 2', surfaceHa: 80, cantidadPertenencias: 16 },
                            ],
                        },
                    },
                },
            },
            {
                id: 'pe_p2',
                data: {
                    pillar: 'P2_TGR_CERT',
                    casSha256: SHA_B,
                    extractedAt: NOW_MS,
                    structuredProposal: {
                        tgrPatent: {
                            rolNacionalMinero: '03301-1111-1',
                            surfaceHa: 185,
                            cantidadPertenencias: 37,
                            currency: 'CLP',
                            latePaymentWithSurcharge: true,
                            paidYears: [2026],
                        },
                    },
                },
            },
            {
                id: 'pe_p3',
                data: {
                    pillar: 'P3_THIRD_PARTY',
                    casSha256: SHA_C,
                    extractedAt: NOW_MS,
                    structuredProposal: {
                        thirdPartyContract: {
                            contractType: 'LEASE',
                            grantorName: 'MINERA ORIGINAL SPA',
                            operatorName: 'OPERADORA ANDES SPA',
                            operatorTaxId: '77.111.222-3',
                            endDate: '2029-12-31',
                            patentPayerParty: 'UNSPECIFIED',
                        },
                    },
                },
            },
            {
                id: 'pe_p4',
                data: {
                    pillar: 'P4_SERNAGEOMIN',
                    casSha256: SHA_D,
                    extractedAt: NOW_MS,
                    instrumentDigest: {
                        instrumentCategory: 'PEC',
                        resolutionNumber: 'RES-400',
                        resolutionDate: '2024-01-01',
                        expiryDate: '2029-12-31',
                        authorizedMonthlyTpm: 2000,
                        surfaceHa: 120,
                        concessionsCovered: [{ concessionName: 'DELTA 1', ownerName: 'COMPAÑIA AJENA SA' }],
                    },
                },
            },
            {
                id: 'pe_p6',
                data: {
                    pillar: 'P6_ENAMI',
                    casSha256: 'e'.repeat(64),
                    extractedAt: NOW_MS,
                    structuredProposal: {
                        enamiPadron: {
                            enrolled: true,
                            padronNumber: 'EN-999',
                            expiryDate: '2028-12-31',
                            authorizedMonthlyTms: 500,
                        },
                    },
                },
            },
        ],
        offtakeDigests: [],
    });

    assert.equal(
        p8ConflictOut.tenurePatches[0].patch.registeredOwnerTaxId,
        undefined,
        'No debe blanquear registeredOwnerTaxId cuando no hay contaminación TGR probada.'
    );
    assert.equal(p8ConflictOut.tenurePatches[0].patch.cdvGravamenes.length, 1);
    assert.equal(p8ConflictOut.tenurePatches[0].patch.additionalConcessions.length, 1);
    assert.equal(p8ConflictOut.tenurePatches[0].patch.tgrCurrency, 'CLP');
    assert.equal(p8ConflictOut.tenurePatches[0].patch.tgrLatePaymentWithSurcharge, true);
    assert.equal(
        p8ConflictOut.tenurePatches[0].patch.thirdPartyContract.operatorName,
        'OPERADORA ANDES SPA'
    );
    assert.equal(
        p8ConflictOut.tenurePatches[0].patch.thirdPartyContract.operatorTaxId,
        '77.111.222-3'
    );
    assert.equal(p8ConflictOut.projectPatch.enamiPadron.padronNumber, 'EN-999');
    assert.ok(
        p8ConflictOut.findings.some((f) => f.ruleCode === 'CROSS_PILLAR_SURFACE_CONFLICT'),
        'Debe detectar conflicto de surfaceHa P1 (120) vs P2 (185).'
    );
    assert.ok(
        p8ConflictOut.findings.some((f) => f.ruleCode === 'CROSS_PILLAR_PERTENENCIAS_CONFLICT'),
        'Debe detectar conflicto de cantidadPertenencias P1 (24) vs P2 (37).'
    );
    assert.ok(
        p8ConflictOut.findings.some((f) => f.ruleCode === 'CROSS_PILLAR_OWNER_CONFLICT'),
        'Debe detectar conflicto de titular cruzado P1 vs P4.'
    );
    assert.ok(
        p8ConflictOut.findings.some((f) => f.ruleCode === 'MISSING_PATENT_PAYER_CLAUSE'),
        'Debe detectar MISSING_PATENT_PAYER_CLAUSE.'
    );
    assert.ok(
        p8ConflictOut.findings.some((f) => f.ruleCode === 'INVALID_CHILEAN_RUT_MOD11'),
        'Debe detectar INVALID_CHILEAN_RUT_MOD11 en operatorTaxId inválido.'
    );
    assert.ok(FindingsSummarySchema.parse(p8ConflictOut.findingsSummary));
    assert.equal(p8ConflictOut.realEligibility, 'ELIGIBLE_WITH_GAPS');
    console.log('PASS [5]: Propagación P8 + conflictos surfaceHa/pertenencias/owner + RUT/patentPayer');

    // 6. realEligibility: ELIGIBLE_WITH_GAPS (faltantes no bloqueantes) vs BLOCKED_LEGAL (INSTRUMENT_EXPIRED) vs ELIGIBLE
    const gapsEval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: NOW_MS,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            commune: 'Copiapó',
            sernageomin: {
                resolutionNumber: 'RES-500',
                resolutionDate: '2024-01-01',
                expiryDate: '2029-12-31',
                authorizedMonthlyTpm: 1500,
                closurePlanResolution: '', // -> CLOSURE_PLAN_MISSING
            },
        },
        tenures: [
            {
                id: 'ten_g',
                data: {
                    concessionName: 'EPSILON 1',
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    registeredOwnerName: 'MINERA EPSILON SPA',
                    conservadorMinas: 'CBR Copiapó',
                    fojas: '10',
                    numero: '20',
                    anio: 2020,
                    commune: 'Copiapó',
                    surfaceHa: 100,
                    cdvIssueDate: daysAgoIso(10),
                    tgrPatentCasSha256: SHA_A,
                    tgrPatentPaidYears: [2026],
                    // sin rolNacionalMinero -> ROL_NACIONAL_MINERO_MISSING
                },
            },
        ],
    });
    assert.ok(gapsEval.alerts.some((a) => a.ruleCode === 'ROL_NACIONAL_MINERO_MISSING'));
    assert.ok(gapsEval.alerts.some((a) => a.ruleCode === 'CLOSURE_PLAN_MISSING'));
    assert.equal(gapsEval.alertsSummary.operationalEligibility, 'ELIGIBLE');
    assert.equal(gapsEval.realEligibility, 'ELIGIBLE_WITH_GAPS');

    const expiredEval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: NOW_MS,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: {
                resolutionNumber: 'RES-EXP',
                resolutionDate: '2020-01-01',
                expiryDate: '2025-01-01',
                authorizedMonthlyTpm: 1000,
            },
        },
        tenures: [
            {
                id: 'ten_e',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: daysAgoIso(10),
                },
            },
        ],
    });
    assert.equal(expiredEval.realEligibility, 'BLOCKED_LEGAL');

    const cleanEval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        nowMs: NOW_MS,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            commune: 'Copiapó',
            hasExactLocation: true,
            locationPrecision: 'EXACT_UTM',
            geoFix: { lat: -27.36, lng: -70.33 },
            sernageomin: {
                resolutionNumber: 'RES-OK',
                resolutionDate: '2024-01-01',
                expiryDate: '2029-12-31',
                authorizedMonthlyTpm: 1000,
                closurePlanResolution: 'PC-OK',
                closurePlanExpiryDate: '2029-12-31',
                closurePlanType: 'SIMPLIFIED',
            },
        },
        tenures: [
            {
                id: 'ten_ok',
                data: {
                    concessionName: 'ZETA 1',
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    registeredOwnerName: 'MINERA ZETA SPA',
                    conservadorMinas: 'CBR Copiapó',
                    fojas: '10',
                    numero: '20',
                    anio: 2020,
                    commune: 'Copiapó',
                    surfaceHa: 100,
                    rolNacionalMinero: '03101-1234-5',
                    cdvIssueDate: daysAgoIso(10),
                    tgrPatentCasSha256: SHA_A,
                    tgrPatentPaidYears: [2026],
                },
            },
        ],
    });
    assert.equal(cleanEval.realEligibility, 'ELIGIBLE');
    console.log('PASS [6]: realEligibility (ELIGIBLE_WITH_GAPS / BLOCKED_LEGAL / ELIGIBLE)');

    // 7. ACLARACION_DOCUMENTAL en legal_documents: OPEN -> CLARIFIED_PENDING_REVIEW -> RESOLVED_BY_DOC
    const dbClar = createMockFirestore();
    await dbClar.collection('project_profiles').doc(PROJECT_ID).set({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        projectName: 'Faena Aclaracion',
        operationalStatus: 'ACTIVE',
        regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
        commune: 'Copiapó',
        hasExactLocation: true,
        locationPrecision: 'EXACT_UTM',
        geoFix: { lat: -27.36, lng: -70.33 },
        sernageomin: {
            resolutionNumber: 'RES-CL',
            resolutionDate: '2020-01-01',
            expiryDate: '2025-12-31', // vencido
            authorizedMonthlyTpm: 1000,
            closurePlanResolution: 'PC-CL',
            closurePlanExpiryDate: '2029-12-31',
            closurePlanType: 'SIMPLIFIED',
        },
    });
    await dbClar
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('mining_tenures')
        .doc('ten_cl')
        .set({
            concessionName: 'OMEGA 1',
            concessionType: 'EXPLOITATION',
            exploitationTitleType: 'OWNED',
            registeredOwnerName: 'MINERA OMEGA SPA',
            conservadorMinas: 'CBR Copiapó',
            fojas: '10',
            numero: '20',
            anio: 2020,
            commune: 'Copiapó',
            surfaceHa: 100,
            rolNacionalMinero: '03101-7777-K',
            cdvIssueDate: daysAgoIso(10),
            tgrPatentCasSha256: SHA_A,
            tgrPatentPaidYears: [2026],
        });

    const pass1 = await reconcileProjectAlerts(dbClar, TENANT_ID, PROJECT_ID, NOW_MS);
    const expAlert = pass1.activeAlerts.find((a) => a.ruleCode === 'INSTRUMENT_EXPIRED');
    assert.ok(expAlert && expAlert.status === 'OPEN');

    await dbClar
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('legal_documents')
        .doc('doc_clar_1')
        .set({
            documentCategory: 'ACLARACION_DOCUMENTAL',
            linkedAlertCode: 'INSTRUMENT_EXPIRED',
            originalFilename: 'PRORROGA_PENDIENTE.pdf',
            resolutionStatus: 'ATTACHED_PENDING_REVIEW',
            casSha256: SHA_C,
        });

    const pass2 = await reconcileProjectAlerts(dbClar, TENANT_ID, PROJECT_ID, NOW_MS + 1000);
    const expPending = pass2.activeAlerts.find((a) => a.ruleCode === 'INSTRUMENT_EXPIRED');
    assert.ok(expPending);
    assert.equal(expPending.status, 'CLARIFIED_PENDING_REVIEW');
    const persistedPending = await dbClar
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('compliance_alerts')
        .doc(expPending.alertId)
        .get();
    assert.equal(persistedPending.data().status, 'CLARIFIED_PENDING_REVIEW');

    await dbClar
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('legal_documents')
        .doc('doc_clar_1')
        .set(
            {
                resolutionStatus: 'RESOLVED_BY_DOC',
                verifiedEffectiveExpiryDate: '2030-06-30',
            },
            { merge: true }
        );

    const pass3 = await reconcileProjectAlerts(dbClar, TENANT_ID, PROJECT_ID, NOW_MS + 2000);
    assert.equal(
        pass3.activeAlerts.some((a) => a.ruleCode === 'INSTRUMENT_EXPIRED'),
        false,
        'INSTRUMENT_EXPIRED debe resolverse al verificar prórroga futura.'
    );
    assert.ok(pass3.resolvedByDocAlertIds?.includes(expAlert.alertId));
    const persistedResolved = await dbClar
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('compliance_alerts')
        .doc(expAlert.alertId)
        .get();
    assert.equal(persistedResolved.data().status, 'RESOLVED_BY_DOC');
    assert.equal(persistedResolved.data().clarificationDocId, 'doc_clar_1');
    console.log('PASS [7]: Transición ACLARACION_DOCUMENTAL OPEN -> CLARIFIED_PENDING_REVIEW -> RESOLVED_BY_DOC');

    // 8. Frescura CDV unificada + DUE_MARCH consistente + cero menciones prohibidas en títulos
    assert.equal(evaluateCdvFreshnessUnified(daysAgoIso(30), NOW_MS), 'VALID');
    assert.equal(evaluateCdvFreshnessUnified(daysAgoIso(65), NOW_MS), 'AGING_61_75');
    assert.equal(evaluateCdvFreshnessUnified(daysAgoIso(80), NOW_MS), 'AGING_76_90');
    assert.equal(evaluateCdvFreshnessUnified(daysAgoIso(95), NOW_MS), 'OBSOLETE_90D');
    assert.equal(MiningComplianceAlertsEngine.evaluateCdvFreshnessUnified(null, NOW_MS), 'MISSING_DATE');
    assert.equal(evaluateTgrPatentTaxPeriod(Date.UTC(2026, 2, 15), 2025).status, 'DUE_MARCH');

    const forbidden = /(?<![\p{L}])(IA|AI|Gemini|CAS|HITL)(?![\p{L}])/u;
    for (const a of [...dmReconciled.activeAlerts, ...combinedQuotaEval.alerts, ...gapsEval.alerts]) {
        assert.equal(forbidden.test(a.title), false, `Título no debe mencionar IA/AI/Gemini/CAS/HITL: ${a.title}`);
    }
    for (const f of p8ConflictOut.findings) {
        assert.equal(forbidden.test(f.title), false, `Finding no debe mencionar IA/AI/Gemini/CAS/HITL: ${f.title}`);
    }
    console.log('PASS [8]: Frescura CDV, DUE_MARCH y cero menciones IA/AI/Gemini/CAS/HITL');
    console.log('ALL faenas-ola2-findings TESTS PASSED');
}

run().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
