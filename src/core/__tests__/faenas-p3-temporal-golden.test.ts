import assert from 'assert';
import { PDFDocument } from 'pdf-lib';
import {
    PillarFindingSchema,
    type PillarFinding,
} from '../../contracts/mining-projects.contracts';
import {
    deriveInstrumentExpiryDate,
    parseChileanDateToIso,
    sanitizeOcrDateText,
} from '../mining/ChileanLegalDateParser';
import {
    buildFindingsSummaryAndRealEligibility,
    inferAlertKindFromRuleCode,
} from '../mining/alerts/eligibility-summary';
import { consolidateCommercialAndOfftake } from '../mining/consolidation/commercial-consolidation';
import { consolidateCorePillars } from '../mining/consolidation/core-pillars';
import { runPostExtractionVerifiersAndDedupe } from '../mining/MiningLegalDocumentExtractorService';
import { enqueuePillarPdfExtraction, getPdfIngestionJob } from '../mining/pdf-ingestion/PdfIngestionJobService';
import {
    deriveEndDateFromRelativeRule,
    parseRelativeTermRuleMetadata,
} from '../mining/pillars/coercers';
import { stripHistoricalStatutoryCitations } from '../mining/pillars/p4-instrument';
import { mergeRawObjectsConservatively } from '../mining/pillars/pdf-windowing';
import {
    HybridInstrumentAiSchema,
    HybridThirdPartyAiSchema,
    LegalStructuredExtractionAiSchema,
} from '../mining/pillars/schemas';
import {
    DocumentEmbeddingDedupeService,
    type TenantScopedDocumentVector,
} from '../mining/verification/DocumentEmbeddingDedupeService';
import {
    classifyCriticalFieldKind,
    runDeterministicExcerptCheck,
    VerbatimFieldVerifier,
} from '../mining/verification/VerbatimFieldVerifier';
import type { ExtractedPdfPageText } from '../media/PdfPageExtractor';

const SYNTH_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';
const SYNTH_SHA_2 = 'b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef012';
const FORBIDDEN_UI_REGEX = /\b(?:IA|AI|Gemini|CAS|HITL)\b/i;

function createFakeFirestore() {
    const store = new Map<string, Record<string, any>>();
    const makeDocRef = (docPath: string): any => {
        const id = docPath.split('/').pop()!;
        return {
            id,
            path: docPath,
            async get() {
                const data = store.get(docPath);
                return {
                    id,
                    exists: data !== undefined,
                    data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined),
                };
            },
            async set(data: Record<string, any>, opts?: { merge?: boolean }) {
                if (opts?.merge && store.has(docPath)) {
                    store.set(docPath, {
                        ...store.get(docPath)!,
                        ...JSON.parse(JSON.stringify(data)),
                    });
                } else {
                    store.set(docPath, JSON.parse(JSON.stringify(data)));
                }
            },
            collection(subName: string) {
                return makeColRef(`${docPath}/${subName}`);
            },
        };
    };
    const makeColRef = (colPath: string): any => ({
        doc(id: string) {
            return makeDocRef(`${colPath}/${id}`);
        },
        limit() {
            return {
                async get() {
                    return { empty: true, docs: [] };
                },
            };
        },
    });
    return {
        store,
        collection(name: string) {
            return makeColRef(name);
        },
    };
}

function makeUnitVector(dim: number, dominantIndex: number, boost = 1, noiseIndex?: number, noise = 0): number[] {
    const v = new Array(dim).fill(0);
    v[dominantIndex] = boost;
    if (noiseIndex !== undefined) v[noiseIndex] = noise;
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return v.map((x) => x / norm);
}

async function runGoldenTests() {
    console.log('=== TEST OLA P3: GRAFO TEMPORAL + VERIFICADORES + GOLDEN CORPUS ===');

    // ── CASE 1: Adenda sin fecha -> CONFLICT_TEMPORAL_AMBIGUOUS (nunca pisa doc base) ──
    const mergedUndated = mergeRawObjectsConservatively([
        {
            _windowStartPage: 1,
            summaryTitle: 'Resolución Base SERNAGEOMIN',
            resolutionDate: '2023-02-07',
            expiryDate: '2026-02-07',
            rawExpiryText: 'Vigencia hasta 2026-02-07',
        },
        {
            _windowStartPage: 14,
            summaryTitle: 'Adenda Modificatoria de Plazo',
            isAmendmentWindow: true,
            expiryDate: '2029-12-31',
            rawExpiryText: 'Se extiende plazo sin indicar fecha de emisión.',
        },
    ]);
    assert.strictEqual(mergedUndated.expiryDate, '2026-02-07', 'adenda sin fecha NO debe pisar doc fechado');
    assert.ok(Array.isArray(mergedUndated.temporalConflicts) && mergedUndated.temporalConflicts.length >= 1);
    assert.strictEqual(mergedUndated.temporalConflicts[0].reason, 'UNDATED_AMENDMENT');
    assert.strictEqual(mergedUndated.temporalConflicts[0].existing.value, '2026-02-07');
    assert.strictEqual(mergedUndated.temporalConflicts[0].incoming.value, '2029-12-31');

    // Date tie no debe adivinar por orderIndex
    const mergedTie = mergeRawObjectsConservatively([
        { _windowStartPage: 2, resolutionDate: '2024-05-10', expiryDate: '2027-05-10' },
        { _windowStartPage: 12, resolutionDate: '2024-05-10', expiryDate: '2028-05-10' },
    ]);
    assert.strictEqual(mergedTie.expiryDate, '2027-05-10', 'empate de fecha NO debe pisar por orderIndex');
    assert.ok(mergedTie.temporalConflicts.some((c: any) => c.reason === 'DATE_TIE'));

    // effectiveDocDate estrictamente separado de targetExpiryDate (newExpiryDate futura NO gana precedencia)
    const mergedSeparated = mergeRawObjectsConservatively([
        {
            _windowStartPage: 1,
            resolutionDate: '2025-01-10',
            expiryDate: '2026-06-30',
        },
        {
            _windowStartPage: 11,
            resolutionDate: '2020-01-10',
            expiryDate: '2035-12-31',
            amendments: [{ summary: 'Antigua modificación', resolutionDate: '2020-01-10', newExpiryDate: '2035-12-31', sourcePage: 11 }],
        },
    ]);
    assert.strictEqual(
        mergedSeparated.expiryDate,
        '2026-06-30',
        'newExpiryDate futura de un doc más antiguo (2020) NO debe ganarle a resolutionDate 2025'
    );

    // Base contract mencionando "futuras modificaciones" NO es falsamente detectado como adenda
    const mergedBaseContract = mergeRawObjectsConservatively([
        {
            _windowStartPage: 1,
            summaryTitle: 'Contrato Base de Arrendamiento',
            executiveSummary: 'El contrato permite futuras modificaciones por acuerdo escrito y prohíbe prórroga tácita.',
            resolutionDate: '2024-01-10',
            expiryDate: '2027-01-10',
        },
        {
            _windowStartPage: 12,
            summaryTitle: 'Contrato Base de Arrendamiento',
            executiveSummary: 'Cláusula accesoria con mención a modificaciones.',
            resolutionDate: '2022-01-10',
            expiryDate: '2025-01-10',
        },
    ]);
    assert.strictEqual(mergedBaseContract.expiryDate, '2027-01-10');
    console.log('[OK] Golden 1: adenda sin fecha, empate, separación effectiveDocDate vs targetExpiryDate y regex endurecido');

    // ── CASE 2: Resolución citando D.S. 132/2004 + Ley 20.551 con vigencia 2026+ sin contaminación ──
    const noisyStatutoryText =
        'Conforme al D.S. 132/2004 del Ministerio de Minería, modificado por D.S. N° 1/2024, y la Ley 20.551 de cierre de faenas, la presente resolución tiene una vida útil de 4 años.';
    const strippedText = stripHistoricalStatutoryCitations(noisyStatutoryText);
    assert.ok(!strippedText.includes('2004'), 'D.S. 132/2004 debe quedar aislado');
    assert.ok(!strippedText.includes('20.551'), 'Ley 20.551 debe quedar aislada');
    const derivedCase2 = deriveInstrumentExpiryDate({
        resolutionDate: '2023-08-15',
        usefulLifeYears: 4,
        rawText: strippedText,
    });
    assert.strictEqual(derivedCase2.expiryDate, '2027-08-15');
    assert.strictEqual(derivedCase2.expiryBasis, 'COMPUTED_FROM_USEFUL_LIFE');

    // Verificar que Plan de Cierre NO hereda silenciosamente resolutionDate del instrumento principal
    const provMap = new Map<string, any>();
    const closureNoInherit = consolidateCorePillars({
        projectData: { projectName: 'Faena Sintética Sur', commune: 'Taltal', region: 'Antofagasta' },
        existingTenure: {},
        projectPatch: {},
        tenurePatch: {},
        prevProvenance: {},
        p4Instrument: {
            pillar: 'P4_INSTRUMENT',
            casSha256: SYNTH_SHA,
            raw: {},
            structured: {},
            instrumentDigest: {
                instrumentCategory: 'PEC',
                resolutionNumber: 'RES-SINT-101',
                resolutionDate: '2023-08-15',
                expiryDate: '2027-08-15',
                closurePlanResolution: 'RES-CIERRE-05',
                closurePlanResolutionDate: null,
                closurePlanUsefulLifeYears: 2,
                amendments: [{ resolutionNumber: 'A1', resolutionDate: '2023-09-01', summary: 'Base' }],
            },
            sernageomin: {
                resolutionNumber: 'RES-SINT-101',
                resolutionDate: '2023-08-15',
                expiryDate: '2027-08-15',
                closurePlanResolution: 'RES-CIERRE-05',
                closurePlanUsefulLifeYears: 2,
            },
        } as any,
        nowIso: '2026-06-01T00:00:00.000Z',
        setProv: (k, p) => {
            provMap.set(k, p);
        },
    });
    assert.strictEqual(
        closureNoInherit.mergedSern.closurePlanExpiryDate,
        undefined,
        'Plan de Cierre sin closurePlanResolutionDate NO debe heredar resolutionDate del instrumento'
    );
    console.log('[OK] Golden 2: citas históricas D.S. 132/2004 + Ley 20.551 aisladas y Plan de Cierre sin herencia silenciosa');

    // ── CASE 3: "4 años renovables" / "desde notificación" sin notificationDate -> fail-closed ──
    const notifFailClosed = deriveInstrumentExpiryDate({
        resolutionDate: '2023-02-07',
        notificationDate: null,
        rawText: 'Vigencia de 4 años renovables contados desde la notificación de la presente resolución.',
    });
    assert.strictEqual(notifFailClosed.expiryDate, null, 'sin notificationDate debe fallar cerrado (null)');
    assert.strictEqual(notifFailClosed.expiryBasis, 'RELATIVE_FROM_NOTIFICATION');
    assert.strictEqual(notifFailClosed.renewable, true);
    assert.strictEqual(notifFailClosed.anchorKind, 'NOTIFICATION');

    const notifWithDate = deriveInstrumentExpiryDate({
        resolutionDate: '2023-02-07',
        notificationDate: '2023-03-10',
        rawText: 'Vigencia de 4 años renovables contados desde la notificación.',
    });
    assert.strictEqual(notifWithDate.expiryDate, '2027-03-10');
    assert.strictEqual(notifWithDate.renewable, true);
    assert.strictEqual(notifWithDate.anchorKind, 'NOTIFICATION');

    // Numerales en palabras hasta 200 en coercers.deriveEndDateFromRelativeRule
    assert.strictEqual(
        deriveEndDateFromRelativeRule('2023-01-15', 'treinta y seis meses renovables tácitamente'),
        '2026-01-15'
    );
    assert.strictEqual(
        deriveEndDateFromRelativeRule('2023-01-15', 'sesenta meses'),
        '2028-01-15'
    );
    assert.strictEqual(
        deriveEndDateFromRelativeRule('2023-01-15', 'ciento veinte meses'),
        '2033-01-15'
    );
    assert.strictEqual(
        deriveEndDateFromRelativeRule('2023-01-15', 'cuarenta y ocho meses contados desde la notificación'),
        null,
        'deriveEndDateFromRelativeRule fail-closed sin notificationDate'
    );
    assert.strictEqual(
        deriveEndDateFromRelativeRule('2023-01-15', 'cuarenta y ocho meses contados desde la notificación', {
            notificationDate: '2023-04-01',
        }),
        '2027-04-01'
    );
    assert.strictEqual(
        deriveEndDateFromRelativeRule('2023-01-15', 'treinta y seis meses desde la inscripción'),
        null,
        'deriveEndDateFromRelativeRule fail-closed sin inscriptionDate'
    );
    assert.strictEqual(
        deriveEndDateFromRelativeRule('2023-01-15', 'treinta y seis meses desde la inscripción', {
            inscriptionDate: '2023-05-20',
        }),
        '2026-05-20'
    );
    const metaRule = parseRelativeTermRuleMetadata('cuarenta y ocho meses renovables desde la notificación');
    assert.strictEqual(metaRule?.amount, 48);
    assert.strictEqual(metaRule?.unit, 'months');
    assert.strictEqual(metaRule?.renewable, true);
    assert.strictEqual(metaRule?.anchorKind, 'NOTIFICATION');
    console.log('[OK] Golden 3: fail-closed desde notificación/inscripción, numerales hasta 200, renewable/anchorKind');

    // ── CASE 4: Multi-pertenencia con 2 vencimientos sin descarte + min() en commercial-consolidation ──
    const mergedMulti = mergeRawObjectsConservatively([
        {
            _windowStartPage: 1,
            concessionsCovered: [
                { concessionName: 'Pertenencia Norte A', rolNacionalMinero: '02101-1001-1', expiryDate: '2027-01-15', sourcePage: 3 },
            ],
        },
        {
            _windowStartPage: 12,
            concessionsCovered: [
                { concessionName: 'Pertenencia Norte A', rolNacionalMinero: '02101-1001-1', surfaceHa: 45, sourcePage: 12 },
                { concessionName: 'Pertenencia Sur B', rolNacionalMinero: '02101-1002-2', surfaceHa: 30, expiryDate: '2026-04-30', sourcePage: 14 },
            ],
        },
    ]);
    assert.strictEqual(mergedMulti.concessionsCovered.length, 2, 'ambas pertenencias preservadas');
    assert.strictEqual(mergedMulti.concessionsCovered[0].surfaceHa, 45, 'superficie fusionada sin descarte');
    assert.strictEqual(mergedMulti.expiryByConcession.length, 2, 'expiryByConcession debe conservar ambos vencimientos');

    // core-pillars propaga expiryByConcession + toma min + fusiona amendments por firma + propaga relativeTermRule
    const coreMulti = consolidateCorePillars({
        projectData: {
            projectName: 'Faena Multi',
            sernageomin: {
                amendments: [{ resolutionNumber: 'A0', resolutionDate: '2022-01-01', summary: 'Prev' }],
            },
            instrumentDigest: {
                instrumentCategory: 'PEC',
                amendments: [{ resolutionNumber: 'A0', resolutionDate: '2022-01-01', summary: 'Prev' }],
            },
        },
        existingTenure: {},
        projectPatch: {},
        tenurePatch: {},
        prevProvenance: {},
        p3ThirdParty: {
            pillar: 'P3_THIRD_PARTY',
            casSha256: SYNTH_SHA_2,
            raw: {},
            structured: {},
            thirdPartyContract: {
                contractType: 'LEASE',
                grantorName: 'Sociedad Sintética Uno',
                startDate: '2024-01-01',
                endDate: '2028-01-01',
                relativeTermRule: '4 años renovables',
                renewable: true,
                anchorKind: 'SIGNING',
            },
        } as any,
        p4Instrument: {
            pillar: 'P4_INSTRUMENT',
            casSha256: SYNTH_SHA,
            raw: {},
            structured: {},
            instrumentDigest: {
                instrumentCategory: 'PEC',
                expiryDate: '2027-09-01',
                expiryByConcession: mergedMulti.expiryByConcession,
                amendments: [{ resolutionNumber: 'A1', resolutionDate: '2024-05-01', summary: 'Modificación' }],
            },
        } as any,
        nowIso: '2026-01-10T00:00:00.000Z',
        setProv: () => {},
    });
    assert.strictEqual(coreMulti.effectiveLegalExpiryDate, '2026-04-30', 'effectiveLegalExpiryDate debe usar min con expiryByConcession');
    assert.strictEqual(coreMulti.mergedSern.amendments.length, 2, 'amendments[] debe fusionarse sin sobrescribir A0');
    assert.strictEqual(coreMulti.thirdPartyContractFinal?.relativeTermRule, '4 años renovables');
    assert.strictEqual(coreMulti.thirdPartyContractFinal?.renewable, true);

    // commercial-consolidation toma min entre múltiples fechas
    const commRes = consolidateCommercialAndOfftake({
        projectId: 'proj-gold-4',
        tenantId: 'tenant-gold',
        projectData: {},
        existingTenure: {},
        projectPatch: {},
        tenurePatch: {},
        tenures: [],
        offtakeDigests: [
            {
                id: 'dig-1',
                data: {
                    documentCategory: 'PRIVATE_BUYER_CONTRACT',
                    buyerEntityName: 'Comprador Sintético',
                    effectiveTo: '2029-12-31',
                    expiryDate: '2027-06-15',
                    enamiExpiryDate: '2028-01-01',
                    extractedDeadlines: [
                        { label: 'Vencimiento tramo A', dueDate: '2026-09-30', consequence: 'Término' },
                    ],
                },
            },
        ],
        mergedSern: {},
        effectiveLegalExpiryDate: '2029-01-01',
        p6EnamiRecords: [],
        p7BuyerRecords: [],
        rolByPillar: {},
        surfaceByPillar: {},
        ownerByPillar: {},
        nowMs: Date.parse('2026-01-15T00:00:00.000Z'),
        setProv: () => {},
    });
    assert.strictEqual(
        commRes.buyersSummary.earliestExpiryDate,
        '2026-09-30',
        'extractDigestExpiryIsoSafe debe retornar el mínimo, no el primero'
    );
    console.log('[OK] Golden 4: multi-pertenencia expiryByConcession, merge amendments y min() comercial');

    // ── CASE 5: Sello notarial "07. FEB. 2023" y saneamiento OCR acotado ──
    assert.strictEqual(parseChileanDateToIso('07. FEB. 2023'), '2023-02-07');
    assert.strictEqual(parseChileanDateToIso('O7. FEB. 2O23'), '2023-02-07');
    assert.strictEqual(parseChileanDateToIso('1l/O2/26'), '2026-02-11');
    assert.strictEqual(parseChileanDateToIso('siete de febrero de dosmil veintitres'), '2023-02-07');
    assert.strictEqual(parseChileanDateToIso('15 de marzo de2026'), '2026-03-15');
    assert.strictEqual(sanitizeOcrDateText('dosmil veintiseis de2026'), 'dos mil veintiseis de 2026');

    assert.strictEqual(classifyCriticalFieldKind({ fieldPath: 'sernageomin.closurePlanExpiryDate', value: '2027-02-07' }), 'expiryDate');
    assert.strictEqual(classifyCriticalFieldKind({ fieldPath: 'thirdPartyContract.endDate', value: '2027-02-07' }), 'expiryDate');
    assert.strictEqual(classifyCriticalFieldKind({ fieldPath: 'enamiExpiryDate', value: '2027-02-07' }), 'expiryDate');
    assert.strictEqual(classifyCriticalFieldKind({ fieldPath: 'resolutionDate', value: '2023-02-07' }), 'expiryDate');
    assert.strictEqual(classifyCriticalFieldKind({ fieldPath: 'notificationDate', value: '2023-03-01' }), 'expiryDate');
    assert.strictEqual(classifyCriticalFieldKind({ fieldPath: 'usefulLifeYears', value: '4' }), 'usefulLifeYears');

    const detWord = runDeterministicExcerptCheck(
        {
            fieldPath: 'sernageomin.resolutionDate',
            value: '2023-02-07',
            confidence: 0.6,
            verbatimExcerpt: 'Emitida en Antofagasta el siete de febrero de dos mil veintitrés.',
        },
        'expiryDate'
    );
    assert.strictEqual(detWord.status, 'MATCH');
    const detStamp = runDeterministicExcerptCheck(
        {
            fieldPath: 'thirdPartyContract.endDate',
            value: '2023-02-07',
            confidence: 0.6,
            verbatimExcerpt: 'Sello notarial: O7. FEB. 2O23, Repertorio 123.',
        },
        'expiryDate'
    );
    assert.strictEqual(detStamp.status, 'MATCH');
    console.log('[OK] Golden 5: sello notarial, OCR O/0 l/1 dosmil/de2026 y VerbatimFieldVerifier ampliado');

    // ── CASE 6: endDate explícita vs isIndefinite: true -> CONFLICT_TEMPORAL_AMBIGUOUS ──
    const p3ConflictInput: any = {
        mode: 'HYBRID_THIRD_PARTY_CONTRACT',
        documentCategory: 'CONTRATO_TERCERO',
        classificationConfidence: 0.95,
        classificationEngine: 'TEST',
        summaryTitle: 'Contrato Sintético Contradictorio',
        proposedFields: [],
        criticalFacts: [],
        extractedDeadlines: [],
        crossCheckFlags: [],
        findings: [],
        temporalConflicts: [
            {
                field: 'thirdPartyContract.endDate',
                reason: 'INDEFINITE_VS_END_DATE',
                existing: {
                    value: '2026-11-30',
                    effectiveDate: '2024-01-10',
                    sourcePage: 4,
                    casSha256: SYNTH_SHA,
                    verbatimExcerpt: 'El plazo vencerá el 30 de noviembre de 2026.',
                },
                incoming: {
                    value: 'Indefinido',
                    effectiveDate: '2024-01-10',
                    sourcePage: 9,
                    casSha256: SYNTH_SHA,
                    verbatimExcerpt: 'El contrato tendrá vigencia indefinida salvo aviso.',
                },
                status: 'OPEN',
            },
        ],
        casMetadata: {
            casSha256: SYNTH_SHA,
            originalBytes: 1000,
            optimizedBytes: 500,
            savingsPct: 50,
            accessTier: 'CONTRACTUAL_PRIVATE',
        },
        pageStats: { totalPages: 10, nativeTextPages: 10, scannedPagesRendered: 0, tokenizedPiiCount: 0 },
    };

    const verifierModelCalledFor: string[] = [];
    const testVerifier = new VerbatimFieldVerifier({
        tenantId: 'tenant-gold',
        modelInvoker: async ({ fieldPath }) => {
            verifierModelCalledFor.push(fieldPath);
            return {
                verdict: 'INSUFFICIENT_EVIDENCE',
                excerptSupportsValue: false,
                suggestedValue: null,
                rationale: 'Ambas cláusulas coexisten sin fecha de prevalencia.',
            };
        },
    });
    const dedupeService = new DocumentEmbeddingDedupeService();
    const existingVectors: TenantScopedDocumentVector[] = [
        {
            documentId: 'prev-doc-same-tenant',
            tenantId: 'tenant-gold',
            title: 'Contrato Anterior',
            category: 'CONTRATO_TERCERO',
            embedding: makeUnitVector(8, 0, 1, 1, 0.1),
        },
        {
            documentId: 'other-tenant-secret',
            tenantId: 'tenant-other-blocked',
            title: 'Doc Ajeno',
            category: 'CONTRATO_TERCERO',
            embedding: makeUnitVector(8, 0, 1),
        },
    ];

    const verifiedRes: any = await runPostExtractionVerifiersAndDedupe({
        result: p3ConflictInput,
        tenantId: 'tenant-gold',
        casSha256: SYNTH_SHA_2,
        documentCategory: 'CONTRATO_TERCERO',
        agentId: 'P3_THIRD_PARTY',
        dedupeService,
        existingDocumentVectors: existingVectors,
        candidateEmbedding: makeUnitVector(8, 0, 1),
        verifier: testVerifier,
        allowModelVerification: true,
    });

    assert.ok(verifierModelCalledFor.includes('thirdPartyContract.endDate'), 'VerbatimFieldVerifier debe ejecutarse');
    assert.strictEqual(verifiedRes.versionAffinityMatches.blockedCrossTenantCount, 1, 'cross-tenant debe bloquearse');
    assert.strictEqual(verifiedRes.versionAffinityMatches.possibleDuplicatesOrSuccessors.length, 1);

    const conflictFinding: PillarFinding | undefined = verifiedRes.findings.find(
        (f: PillarFinding) => f.kind === 'CONFLICT_TEMPORAL_AMBIGUOUS'
    );
    assert.ok(conflictFinding, 'debe emitir PillarFinding CONFLICT_TEMPORAL_AMBIGUOUS');
    assert.strictEqual(conflictFinding!.severity, 'CRITICAL');
    assert.strictEqual(conflictFinding!.blockingOperation, true);
    assert.strictEqual(conflictFinding!.sources.length, 2);
    assert.strictEqual(conflictFinding!.sources[0].verbatimExcerpt, 'El plazo vencerá el 30 de noviembre de 2026.');
    assert.strictEqual(conflictFinding!.sources[1].value, 'Indefinido');
    assert.ok(!FORBIDDEN_UI_REGEX.test(conflictFinding!.title), 'prohibidos tokens IA/AI/Gemini/CAS/HITL en title');
    assert.ok(PillarFindingSchema.safeParse(conflictFinding).success, 'PillarFinding válido contra contrato');
    console.log('[OK] Golden 6: endDate vs isIndefinite + enganche real Dedupe/Verifier');

    // ── SCHEMA PRESERVATION: supersedes[] y temporalConflicts[] sobreviven zodSchema.parse ──
    const parsedInst = HybridInstrumentAiSchema.parse({
        instrumentCategory: 'PEC',
        expiryDate: '2027-02-07',
        renewable: true,
        anchorKind: 'NOTIFICATION',
        supersedes: [{ field: 'expiryDate', previousValue: '2026-02-07', newValue: '2027-02-07', previousSourcePage: 2, newSourcePage: 12 }],
        temporalConflicts: mergedUndated.temporalConflicts,
        expiryByConcession: mergedMulti.expiryByConcession,
    });
    assert.strictEqual(parsedInst.supersedes?.length, 1, 'HybridInstrumentAiSchema preserva supersedes[]');
    assert.strictEqual(parsedInst.temporalConflicts?.length, 1, 'HybridInstrumentAiSchema preserva temporalConflicts[]');
    assert.strictEqual(parsedInst.expiryByConcession?.length, 2);
    assert.strictEqual(parsedInst.renewable, true);
    assert.strictEqual(parsedInst.anchorKind, 'NOTIFICATION');

    const parsedTp = HybridThirdPartyAiSchema.parse({
        contractType: 'LEASE',
        supersedes: [{ field: 'endDate', previousValue: '2026-01-01', newValue: '2028-01-01' }],
        temporalConflicts: p3ConflictInput.temporalConflicts,
    });
    assert.strictEqual(parsedTp.supersedes?.length, 1, 'HybridThirdPartyAiSchema preserva supersedes[]');
    assert.strictEqual(parsedTp.temporalConflicts?.length, 1, 'HybridThirdPartyAiSchema preserva temporalConflicts[]');

    const parsedLegal = LegalStructuredExtractionAiSchema.parse({
        supersedes: [{ field: 'expiryDate', previousValue: '2025-01-01', newValue: '2026-01-01' }],
    });
    assert.strictEqual(parsedLegal.supersedes?.length, 1, 'LegalStructuredExtractionAiSchema preserva supersedes[]');

    // ── PdfIngestionJobService enganche real de CONFLICT_TEMPORAL_AMBIGUOUS + Dedupe ──
    const pdf24 = await PDFDocument.create();
    for (let i = 0; i < 24; i++) pdf24.addPage([120, 120]);
    const pdf24Buf = Buffer.from(await pdf24.save({ useObjectStreams: true }));
    const pages24: ExtractedPdfPageText[] = Array.from({ length: 24 }, (_, i) => ({
        pageIndex: i,
        pageNumber: i + 1,
        text: `Página sintética ${i + 1}`,
        charCount: 30,
        effectiveBodyChars: 300,
        isVisualFirst: false,
        isScannedCandidate: false,
    }));
    const jobDb = createFakeFirestore();
    const jobEnq = await enqueuePillarPdfExtraction({
        tenantId: 'tenant-gold',
        projectId: 'proj-gold',
        casSha256: SYNTH_SHA,
        originalBytes: pdf24Buf.length,
        optimizedBytes: pdf24Buf.length,
        savingsPct: 0,
        pdfBuffer: pdf24Buf,
        pagesOverride: pages24,
        db: jobDb,
        runSync: true,
        dedupeService,
        existingDocumentVectors: existingVectors,
        candidateEmbedding: makeUnitVector(8, 0, 1),
        verifier: testVerifier,
        allowModelVerification: true,
        windowRunner: async ({ windowState }) => {
            if (windowState.windowIndex === 1) {
                return {
                    summaryTitle: 'Resolución Base',
                    resolutionDate: '2023-02-07',
                    expiryDate: '2026-02-07',
                    rawExpiryText: 'Vence 2026-02-07',
                };
            }
            return {
                summaryTitle: 'Adenda Modificatoria Sin Fecha',
                isAmendmentWindow: true,
                expiryDate: '2030-01-01',
                rawExpiryText: 'Se extiende plazo sin fecha de suscripción.',
            };
        },
    });
    assert.strictEqual(jobEnq.status, 'COMPLETED');
    const savedJob = await getPdfIngestionJob(jobEnq.jobId, { tenantId: 'tenant-gold', db: jobDb });
    const jobConflict = savedJob?.result?.findings?.find(
        (f: PillarFinding) => f.kind === 'CONFLICT_TEMPORAL_AMBIGUOUS'
    );
    assert.ok(jobConflict, 'PdfIngestionJobService debe emitir CONFLICT_TEMPORAL_AMBIGUOUS');
    assert.ok(savedJob?.result?.versionAffinityMatches, 'PdfIngestionJobService debe ejecutar Dedupe');

    // ── eligibility-summary contabiliza CONFLICT_TEMPORAL_AMBIGUOUS como conflicto crítico ──
    assert.strictEqual(inferAlertKindFromRuleCode('TEMPORAL_CONFLICT_AMBIGUOUS'), 'CONFLICT_TEMPORAL_AMBIGUOUS');
    const summaryRes = buildFindingsSummaryAndRealEligibility({
        projectData: { projectName: 'Faena Gold', regulatoryStage: 'PROYECTO_MINERO_PEQUENA', commune: 'Taltal' },
        tenures: [],
        alerts: [
            {
                alertId: 'a-temp-1',
                ruleCode: 'TEMPORAL_CONFLICT_AMBIGUOUS',
                kind: 'CONFLICT_TEMPORAL_AMBIGUOUS',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'INSTRUMENTO',
                category: 'SERNAGEOMIN_RESOLUTION',
                title: 'Conflicto temporal sin fecha documental concluyente.',
            } as any,
        ],
        evaluatedAtMs: Date.now(),
    });
    assert.strictEqual(summaryRes.findingsSummary.byPillar.P4_SERNAGEOMIN.conflicts, 1);
    assert.strictEqual(summaryRes.findingsSummary.totalConflicts, 1);
    assert.strictEqual(summaryRes.realEligibility, 'BLOCKED_LEGAL');

    console.log('[OK] Todos los tests de Ola P3 Golden Corpus pasaron 100%.');
}

runGoldenTests()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('FAIL faenas-p3-temporal-golden:', err);
        process.exit(1);
    });
