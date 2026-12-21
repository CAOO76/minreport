import assert from 'node:assert/strict';
import {
    hasPositiveExplicitDeclaracionMinera,
    resolveDocumentInstrumentClassification,
} from '../mining/pillars/p4-instrument';
import {
    normalizeInstrumentCategoryEnum,
    normalizeRegulatoryStageEnum,
} from '../mining/pillars/coercers';
import { PILLAR_AGENT_REGISTRY } from '../mining/pillars/registry';
import { buildPillarExtractionCacheDocId } from '../mining/MiningLegalDocumentExtractorService';
import { ProjectConsolidationEngine } from '../mining/ProjectConsolidationEngine';
import { evaluateProjectComplianceAlerts } from '../mining/MiningComplianceAlertsEngine';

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

    const makeCollectionRef = (colMap: Map<string, MockDoc>) => {
        const api: any = {
            doc(docId: string) {
                return makeDocRef(colMap, docId);
            },
            limit() {
                return api;
            },
            async get() {
                const docs = Array.from(colMap.entries()).map(([id, entry]) => ({
                    id,
                    exists: Object.keys(entry.data).length > 0,
                    data: () => ({ ...entry.data }),
                }));
                return { docs, empty: docs.length === 0 };
            },
        };
        return api;
    };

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
        async delete() {
            colMap.delete(docId);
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
                delete(ref: any) {
                    ops.push(() => ref.delete());
                },
                async commit() {
                    for (const op of ops) {
                        await op();
                    }
                },
            };
        },
    };

    return db;
}

const TENANT_ID = 'tenant_pec_vs_dm';
const PROJECT_ID = 'proj_paloma_pec';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

async function run() {
    // 1. PEC tradicional 880 t/mes con IA alucinando DECLARACION_MINERA + EXEMPT_DM + sub-régimen DM
    const case1 = resolveDocumentInstrumentClassification({
        originalDocumentTitle: 'Plan de Explotación y Cierre Faena Paloma',
        summaryTitle: 'PEC Faena Paloma 880 t/mes',
        originalFilename: 'PEC_Paloma_2023.pdf',
        executiveSummary: 'Aprueba Plan de Explotación y Cierre por 880 t/mes con Res. Ex. 063/2023.',
        rawNativeCombined: 'Resolución Exenta aprueba Plan de Explotación y Cierre (PEC) de la faena Paloma.',
        aiInstrumentCategory: 'DECLARACION_MINERA',
        aiRegulatoryStage: 'DECLARACION_MINERA',
        aiClosurePlanType: 'EXEMPT_DM',
        closurePlanResolution: 'Res. Ex. 063/2023',
        regulatorySubRegime: 'Declaración Minera (<= 1.000 t/mes)',
        authorizedMonthlyTpm: 880,
    });
    assert.equal(case1.instrumentCategory, 'PEC');
    assert.equal(case1.regulatoryStage, 'PROYECTO_MINERO_PEQUENA');
    assert.equal(case1.documentCategory, 'RES_SERNAGEOMIN_PM');
    assert.equal(case1.closurePlanType, 'SIMPLIFIED');
    assert.equal(case1.regulatorySubRegime, null);
    console.log('PASS [1]: PEC tradicional 880 t/mes corrige alucinación DM / EXEMPT_DM / sub-régimen');

    // 2. PEC tradicional 500 t/mes que menciona "Declaración de Impacto Ambiental (DIA)"
    const case2 = resolveDocumentInstrumentClassification({
        originalDocumentTitle: 'Proyecto de Explotación Mina Sur',
        rawNativeCombined:
            'El titular cuenta con Declaración de Impacto Ambiental (DIA) aprobada y método de explotación subterráneo por 500 t/mes.',
        aiInstrumentCategory: 'DECLARACION_MINERA',
        aiRegulatoryStage: 'DECLARACION_MINERA',
        aiClosurePlanType: 'EXEMPT_DM',
        authorizedMonthlyTpm: 500,
    });
    assert.equal(case2.instrumentCategory, 'PEC');
    assert.equal(case2.regulatoryStage, 'PROYECTO_MINERO_PEQUENA');
    assert.equal(case2.documentCategory, 'RES_SERNAGEOMIN_PM');
    assert.equal(case2.closurePlanType, 'PENDING');
    assert.equal(
        hasPositiveExplicitDeclaracionMinera(
            'El titular presenta Declaración de Impacto Ambiental y declaración jurada.'
        ),
        false
    );
    assert.equal(
        hasPositiveExplicitDeclaracionMinera(
            'La presente resolución no corresponde a una Declaración Minera sino a un PEC.'
        ),
        false
    );
    console.log('PASS [2]: DIA / declaración jurada / negación explícita nunca clasifican como DM');

    // 3. Resolución Exenta <= 1.000 t/mes sin mención a DM ni PEC => fail-closed a PEC
    const case3 = resolveDocumentInstrumentClassification({
        originalDocumentTitle: 'Resolución Exenta N° 120/2022',
        rawNativeCombined: 'Autoriza faena minera con capacidad de 600 t/mes bajo D.S. N° 132/2004.',
        aiInstrumentCategory: 'DECLARACION_MINERA',
        aiRegulatoryStage: 'DECLARACION_MINERA',
        authorizedMonthlyTpm: 600,
    });
    assert.equal(case3.instrumentCategory, 'PEC');
    assert.equal(case3.regulatoryStage, 'PROYECTO_MINERO_PEQUENA');
    assert.equal(case3.documentCategory, 'RES_SERNAGEOMIN_PM');
    console.log('PASS [3]: <= 1.000 t/mes sin texto explícito de Declaración Minera resuelve PEC');

    // 4. Verdadera Declaración Minera D.S. N° 1/2024 de 850 t/mes => DECLARACION_MINERA + EXEMPT_DM
    const case4 = resolveDocumentInstrumentClassification({
        originalDocumentTitle: 'Declaración Minera Faena Cuarzo Norte',
        rawNativeCombined:
            'Formulario de Declaración Minera acogido a D.S. N° 1/2024 con extracción de 850 t/mes.',
        aiInstrumentCategory: 'DECLARACION_MINERA',
        aiRegulatoryStage: 'DECLARACION_MINERA',
        aiClosurePlanType: 'EXEMPT_DM',
        authorizedMonthlyTpm: 850,
    });
    assert.equal(case4.instrumentCategory, 'DECLARACION_MINERA');
    assert.equal(case4.regulatoryStage, 'DECLARACION_MINERA');
    assert.equal(case4.documentCategory, 'RES_SERNAGEOMIN_DM');
    assert.equal(case4.closurePlanType, 'EXEMPT_DM');
    console.log('PASS [4]: Declaración Minera explícita D.S. 1/2024 (850 t/mes) conserva DM + EXEMPT_DM');

    // 5. Verdadera Declaración Minera D.S. N° 1/2024 de 1.500 t/mes => DM + alerta bloqueante
    const case5 = resolveDocumentInstrumentClassification({
        originalDocumentTitle: 'Declaración Minera D.S. N° 1/2024 Sector Alto',
        rawNativeCombined:
            'Se ingresa Declaración Minera conforme a D.S. N° 1/2024 con capacidad de 1.500 t/mes.',
        aiInstrumentCategory: 'DECLARACION_MINERA',
        aiRegulatoryStage: 'DECLARACION_MINERA',
        aiClosurePlanType: 'EXEMPT_DM',
        authorizedMonthlyTpm: 1500,
    });
    assert.equal(case5.instrumentCategory, 'DECLARACION_MINERA');
    const dmAlertEval = evaluateProjectComplianceAlerts({
        projectId: 'proj_dm_over',
        tenantId: TENANT_ID,
        projectData: {
            projectName: 'Sector Alto',
            operationalStatus: 'ACTIVE',
            regulatoryStage: case5.regulatoryStage,
            sernageomin: {
                resolutionNumber: 'RES-DM-99',
                resolutionDate: '2025-01-10',
                expiryDate: '2030-01-10',
                authorizedMonthlyTpm: 1500,
                closurePlanType: case5.closurePlanType,
            },
            instrumentDigest: {
                instrumentCategory: case5.instrumentCategory,
                authorizedMonthlyTpm: 1500,
                closurePlanType: case5.closurePlanType,
            },
        },
        tenures: [],
    });
    assert.ok(
        dmAlertEval.alerts.some(
            (a) => a.ruleCode === 'DM_EXCEEDS_1000_TPM_DS1_2024' && a.blockingOperation === true
        ),
        'DM real > 1.000 t/mes debe seguir disparando DM_EXCEEDS_1000_TPM_DS1_2024.'
    );
    console.log('PASS [5]: DM explícita > 1.000 t/mes dispara DM_EXCEEDS_1000_TPM_DS1_2024 bloqueante');

    // 6. Coercers estrictos
    assert.equal(normalizeInstrumentCategoryEnum('Declaración de Impacto Ambiental'), undefined);
    assert.equal(normalizeRegulatoryStageEnum('Declaración de Impacto Ambiental', true), undefined);
    assert.equal(normalizeInstrumentCategoryEnum('Declaración Minera'), 'DECLARACION_MINERA');
    assert.equal(normalizeRegulatoryStageEnum('Declaración Minera', true), 'DECLARACION_MINERA');
    assert.equal(normalizeInstrumentCategoryEnum('Plan de Explotación y Cierre'), 'PEC');
    assert.equal(normalizeRegulatoryStageEnum('PEC', true), 'PROYECTO_MINERO_PEQUENA');
    console.log('PASS [6]: Coercers distinguen DIA vs Declaración Minera vs PEC');

    // 7a. Consolidación P8 con nueva extracción P4 corrige proyecto previamente envenenado como DM
    const dbWithP4 = createMockFirestore();
    await dbWithP4.collection('project_profiles').doc(PROJECT_ID).set({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        projectName: 'Paloma',
        operationalStatus: 'ACTIVE',
        regulatoryStage: 'DECLARACION_MINERA',
        commune: 'Antofagasta',
        region: 'II Región',
        sernageomin: {
            resolutionNumber: 'RES-215',
            authorizedMonthlyTpm: 880,
            closurePlanResolution: 'Res. Ex. 063/2023',
            closurePlanType: 'EXEMPT_DM',
        },
        instrumentDigest: {
            instrumentCategory: 'DECLARACION_MINERA',
            originalDocumentTitle: 'Plan de Explotación y Cierre Faena Paloma',
            authorizedMonthlyTpm: 880,
            closurePlanResolution: 'Res. Ex. 063/2023',
            closurePlanType: 'EXEMPT_DM',
            regulatorySubRegime: 'Declaración Minera (<= 1.000 t/mes)',
        },
    });
    await dbWithP4
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('pillar_extractions')
        .doc('pext_p4_instrument')
        .set({
            extractionId: 'pext_p4_instrument',
            tenantId: TENANT_ID,
            projectId: PROJECT_ID,
            pillar: 'P4_INSTRUMENT',
            documentCategory: 'RES_SERNAGEOMIN_DM',
            casSha256: SHA_B,
            originalFilename: 'PEC_Paloma.pdf',
            extractedAt: '2026-12-21T12:00:00.000Z',
            instrumentDigest: {
                instrumentCategory: 'DECLARACION_MINERA',
                originalDocumentTitle: 'Plan de Explotación y Cierre Faena Paloma',
                authorizedMonthlyTpm: 880,
                closurePlanResolution: 'Res. Ex. 063/2023',
                closurePlanType: 'EXEMPT_DM',
                regulatorySubRegime: 'Declaración Minera (<= 1.000 t/mes)',
                executiveSummary: 'Aprueba PEC tradicional por 880 t/mes.',
            },
            structuredProposal: {
                sernageomin: {
                    regulatoryStage: 'DECLARACION_MINERA',
                    authorizedMonthlyTpm: 880,
                    closurePlanResolution: 'Res. Ex. 063/2023',
                    closurePlanType: 'EXEMPT_DM',
                },
            },
        });
    const consWithP4 = await ProjectConsolidationEngine.consolidateProject(
        dbWithP4,
        TENANT_ID,
        PROJECT_ID
    );
    const savedWithP4 = (await dbWithP4.collection('project_profiles').doc(PROJECT_ID).get()).data();
    assert.equal(savedWithP4.regulatoryStage, 'PROYECTO_MINERO_PEQUENA');
    assert.equal(savedWithP4.instrumentDigest.instrumentCategory, 'PEC');
    assert.equal(savedWithP4.instrumentDigest.closurePlanType, 'SIMPLIFIED');
    assert.notEqual(savedWithP4.sernageomin.closurePlanType, 'EXEMPT_DM');
    assert.equal(savedWithP4.instrumentDigest.regulatorySubRegime, null);
    assert.equal(consWithP4.projectPatch.instrumentSummary.instrumentCategory, 'PEC');
    console.log('PASS [7a]: P8 con extracción P4 corrige proyecto y elimina EXEMPT_DM');

    // 7b. Consolidación P8 SIN nueva extracción P4 también repara ficha histórica mal clasificada
    const dbLegacy = createMockFirestore();
    await dbLegacy.collection('project_profiles').doc(PROJECT_ID).set({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        projectName: 'Paloma',
        operationalStatus: 'ACTIVE',
        regulatoryStage: 'DECLARACION_MINERA',
        commune: 'Antofagasta',
        region: 'II Región',
        sernageomin: {
            resolutionNumber: 'RES-215',
            authorizedMonthlyTpm: 880,
            closurePlanResolution: 'Res. Ex. 063/2023',
            closurePlanType: 'EXEMPT_DM',
        },
        instrumentDigest: {
            instrumentCategory: 'DECLARACION_MINERA',
            originalDocumentTitle: 'Plan de Explotación y Cierre Faena Paloma',
            fileName: 'PEC_Paloma.pdf',
            authorizedMonthlyTpm: 880,
            closurePlanResolution: 'Res. Ex. 063/2023',
            closurePlanType: 'EXEMPT_DM',
            regulatorySubRegime: 'Declaración Minera (<= 1.000 t/mes)',
        },
    });
    const consLegacy = await ProjectConsolidationEngine.consolidateProject(
        dbLegacy,
        TENANT_ID,
        PROJECT_ID
    );
    const savedLegacy = (await dbLegacy.collection('project_profiles').doc(PROJECT_ID).get()).data();
    assert.equal(savedLegacy.regulatoryStage, 'PROYECTO_MINERO_PEQUENA');
    assert.equal(savedLegacy.instrumentDigest.instrumentCategory, 'PEC');
    assert.equal(savedLegacy.instrumentDigest.closurePlanType, 'SIMPLIFIED');
    assert.notEqual(savedLegacy.sernageomin.closurePlanType, 'EXEMPT_DM');
    assert.equal(consLegacy.projectPatch.instrumentSummary.instrumentCategory, 'PEC');
    console.log('PASS [7b]: P8 sin nueva extracción P4 repara ficha histórica mal clasificada');

    // 8. Bump de versión P4_SERNAGEOMIN a 5.2.0 invalida caché anterior (5.0.0 y 5.1.0)
    assert.equal(PILLAR_AGENT_REGISTRY.P4_SERNAGEOMIN.version, '5.2.0');
    const oldCacheId50 = buildPillarExtractionCacheDocId({
        casSha256: SHA_A,
        agentId: 'P4_SERNAGEOMIN',
        agentVersion: '5.0.0',
        documentCategory: 'RES_SERNAGEOMIN_DM',
        slotHint: 'P4_INSTRUMENT',
    });
    const oldCacheId51 = buildPillarExtractionCacheDocId({
        casSha256: SHA_A,
        agentId: 'P4_SERNAGEOMIN',
        agentVersion: '5.1.0',
        documentCategory: 'RES_SERNAGEOMIN_DM',
        slotHint: 'P4_INSTRUMENT',
    });
    const newCacheId = buildPillarExtractionCacheDocId({
        casSha256: SHA_A,
        agentId: 'P4_SERNAGEOMIN',
        agentVersion: PILLAR_AGENT_REGISTRY.P4_SERNAGEOMIN.version,
        documentCategory: 'RES_SERNAGEOMIN_DM',
        slotHint: 'P4_INSTRUMENT',
    });
    assert.notEqual(oldCacheId50, newCacheId, 'El bump a 5.2.0 debe invalidar el caché 5.0.0.');
    assert.notEqual(oldCacheId51, newCacheId, 'El bump a 5.2.0 debe invalidar el caché 5.1.0.');
    console.log('PASS [8]: P4_SERNAGEOMIN v5.2.0 invalida entradas antiguas en caché (5.0.0 y 5.1.0)');

    console.log('\nALL PEC vs DM CLASSIFICATION TESTS PASSED (8/8).');
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
