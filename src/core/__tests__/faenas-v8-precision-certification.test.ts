/**
 * MINREPORT — Suite de Certificación Integral de Precisión Forense v8 (Olas R1–R4)
 *
 * 100% libre de PII real: utiliza únicamente faenas sintéticas ("Mina Quebrada Sur 1 al 10"),
 * RUTs sintéticos con dígito verificador Módulo-11 válido y ROLs sintéticos ("02201-9999-1").
 *
 * Ejecutar:
 *   npx ts-node --transpile-only src/core/__tests__/faenas-v8-precision-certification.test.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import sharp from 'sharp';
import {
    ConfirmThirdPartyRenewalPayloadSchema,
    StepUpActionTypeSchema,
} from '../../contracts/mining-projects.contracts';
import { db } from '../../config/firebase';
import { validateChileanRut, validateTaxId } from '../../utils/taxIdValidator';
import { importEsm } from '../esm-loader';
import {
    CasStorageService,
    buildMediaRegistryDocId,
} from '../media/CasStorageService';
import {
    MediaDigestorServer,
    PDF_RASTER_SCAN_MIN_AREA_RATIO,
    PDF_SCANNED_TEXT_THRESHOLD_CHARS,
    computeNetPdfPageTextLength,
    detectRepeatedInstitutionalLinesForPdf,
} from '../media/MediaDigestorServer';
import type { ExtractedPdfPageText } from '../media/PdfPageExtractor';
import {
    deriveInstrumentExpiryDate,
    formatIsoToChileanDateDdMmYyyy,
} from '../mining/ChileanLegalDateParser';
import { evaluateProjectComplianceAlerts } from '../mining/MiningComplianceAlertsEngine';
import { consolidateCorePillars } from '../mining/consolidation/core-pillars';
import {
    PDF_INGESTION_JOBS_COLLECTION,
    buildZeroPiiCloudTasksPayload,
    reassembleSpilledJobResult,
    spillResultIfOversized,
} from '../mining/pdf-ingestion/PdfIngestionJobService';
import { canonicalizeConcessionsCovered } from '../mining/pillars/coercers';
import {
    extractElevationMetersFromText,
    parseChileanDmsPair,
    rehydrateAndSanitizeLocationHints,
} from '../mining/pillars/geo-hints';
import {
    evaluateCdvFreshnessStatus,
    runP1CdvExtractor,
} from '../mining/pillars/p1-cdv';
import {
    computeEffectiveArt36DueDate,
    detectTgrDocumentSubtype,
    enrichTgrPatentFromRawText,
    evaluateTgrReducedBenefitFromRate,
    isPaymentLateUnderArt36AndArt149,
} from '../mining/pillars/p2-tgr-parser';
import { runP2TgrDualExtractor } from '../mining/pillars/p2-tgr';
import { runP3ThirdPartyExtractor } from '../mining/pillars/p3-third-party';
import {
    resolveDocumentInstrumentClassification,
    runP4InstrumentExtractor,
} from '../mining/pillars/p4-instrument';
import {
    filterPublicFactsForOperations,
    isPrivateEconomicFact,
    isPrivateEconomicSection,
    isPrivateEconomicText,
} from '../mining/pillars/privacy';
import {
    RULE_CATALOG,
    buildCanonicalFindingId,
} from '../mining/pillars/registry';
import {
    VerbatimFieldVerifier,
    runDeterministicExcerptCheck,
} from '../mining/verification/VerbatimFieldVerifier';
import {
    ConfidentialityAirlockService,
    createEphemeralLegalTokenizer,
} from '../privacy/ConfidentialityAirlockService';
import { ResilientAIClient } from '../resilient-ai-client';

const TENANT_SYNTH = 'tenant_quebrada_sur_r5';
const PROJECT_SYNTH = 'proj_quebrada_sur_r5';
const CONCESSION_SYNTH = 'Mina Quebrada Sur 1 al 10';
const CONCESSION_SYNTH_2 = 'Mina Quebrada Norte 1 al 5';
const ROL_SYNTH_1 = '02201-9999-1';
const ROL_SYNTH_2 = '02201-9999-2';
// RUTs sintéticos con DV Módulo-11 válido verificados matemáticamente
const RUT_SYNTH_COMPANY = '76.000.000-0';
const RUT_SYNTH_PERSON = '12.345.678-5';
const RUT_SYNTH_TABLE_UNPUNCT = '76543210-3';
const RUT_SYNTH_TABLE_UNPUNCT_2 = '1234567-4';
const NON_RUT_INVALID_MOD11 = '1234567-8';
// RUC peruano SUNAT sintético de 11 dígitos con DV Módulo-11 válido (20123456786)
const RUC_SYNTH_PE = '20123456786';
const SHA_SYNTH_1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';
const SHA_SYNTH_2 = 'b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef012';
const RAW_ISO_DATE_REGEX = /\b(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/;

let totalAssertions = 0;
function check(condition: unknown, message?: string): asserts condition {
    totalAssertions += 1;
    assert.ok(condition, message);
}

function checkEqual<T>(actual: T, expected: T, message?: string): void {
    totalAssertions += 1;
    assert.equal(actual, expected, message);
}

function checkDeepEqual<T>(actual: T, expected: T, message?: string): void {
    totalAssertions += 1;
    assert.deepEqual(actual, expected, message);
}

function createFakeFirestoreForSpill() {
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
                const cloned = JSON.parse(JSON.stringify(data));
                if (opts?.merge && store.has(docPath)) {
                    store.set(docPath, { ...store.get(docPath)!, ...cloned });
                } else {
                    store.set(docPath, cloned);
                }
            },
            collection(subName: string) {
                return makeColRef(`${docPath}/${subName}`);
            },
        };
    };

    const makeColRef = (colPath: string): any => {
        const prefix = `${colPath}/`;
        const listDirectEntries = () => {
            const out: Array<{ id: string; data: Record<string, any> }> = [];
            for (const [k, v] of store.entries()) {
                if (!k.startsWith(prefix)) continue;
                const rest = k.slice(prefix.length);
                if (rest.includes('/')) continue;
                out.push({ id: rest, data: JSON.parse(JSON.stringify(v)) });
            }
            return out;
        };

        return {
            doc(id: string) {
                return makeDocRef(`${colPath}/${id}`);
            },
            orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
                return {
                    async get() {
                        const entries = listDirectEntries().sort((a, b) => {
                            const av = Number(a.data[field] ?? 0);
                            const bv = Number(b.data[field] ?? 0);
                            return dir === 'desc' ? bv - av : av - bv;
                        });
                        return {
                            empty: entries.length === 0,
                            docs: entries.map((e) => ({
                                id: e.id,
                                exists: true,
                                data: () => e.data,
                            })),
                        };
                    },
                };
            },
            async get() {
                // Devolver en orden inverso para verificar ordenamiento explícito por orderIndex
                const entries = listDirectEntries().reverse();
                return {
                    empty: entries.length === 0,
                    docs: entries.map((e) => ({
                        id: e.id,
                        exists: true,
                        data: () => e.data,
                    })),
                };
            },
        };
    };

    return {
        store,
        collection(name: string) {
            return makeColRef(name);
        },
    };
}

function buildSyntheticCasMetadata(filename: string, sha: string = SHA_SYNTH_1) {
    return {
        casSha256: sha,
        downloadUrl: `/api/media/blob/tenant/${TENANT_SYNTH}/${sha}.pdf`,
        originalFilename: filename,
        originalBytes: 240_000,
        optimizedBytes: 96_000,
        savingsPct: 60,
        accessTier: 'PROJECT_SCOPED' as const,
    };
}

function buildSyntheticCtx(
    originalFilename: string,
    extra: Record<string, any> = {}
) {
    return {
        tenantId: TENANT_SYNTH,
        projectId: PROJECT_SYNTH,
        originalFilename,
        casSha256: SHA_SYNTH_1,
        originalBytes: 240_000,
        optimizedBytes: 96_000,
        savingsPct: 60,
        ...extra,
    };
}

function buildSyntheticPageStats(totalPages: number = 1) {
    return {
        totalPages,
        nativeTextPages: totalPages,
        scannedPagesRendered: 0,
        tokenizedPiiCount: 0,
    };
}

function buildSyntheticPages(text: string): ExtractedPdfPageText[] {
    return [
        {
            pageIndex: 0,
            pageNumber: 1,
            text,
            charCount: text.length,
            isScannedCandidate: false,
        },
    ];
}

async function withStubbedAiStructured<T>(
    stubImpl: (req: any, schema: any) => Promise<{ data: any; tierUsed: string; modelUsed: string }>,
    fn: () => Promise<T>
): Promise<T> {
    const orig = ResilientAIClient.generateStructured;
    (ResilientAIClient as any).generateStructured = stubImpl;
    try {
        return await fn();
    } finally {
        (ResilientAIClient as any).generateStructured = orig;
    }
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. TEMPORALIDAD Y REGLA PEC TRADICIONAL + CANONICALIZACIÓN (OLA R1)
// ═════════════════════════════════════════════════════════════════════════════
async function testR1TemporalityAndCanonicalization(): Promise<void> {
    // 1.1 Derivación temporal acotada sin contaminación por Art. 59 Ley 19.880
    const boilerplateArt59 =
        'Contra la presente resolución proceden los recursos administrativos establecidos en el Art. 59 de la Ley N° 19.880, los cuales deberán interponerse en el plazo de cinco días desde su notificación.';
    const rawNativePec = [
        `RESOLUCIÓN EXENTA N° 901/2023 — PLAN DE EXPLOTACIÓN Y CIERRE ${CONCESSION_SYNTH.toUpperCase()}`,
        'Fecha de resolución: 07-02-2023. Capacidad autorizada: 880 t/mes. Vida útil del proyecto: 3 años.',
        `Concesión minera: ${CONCESSION_SYNTH}, ROL Nacional Minero ${ROL_SYNTH_1}, superficie 40 ha.`,
        'Plan de Cierre Simplificado Ley 20.551 aprobado mediante Res. Ex. 901/2023 con vida útil de 3 años.',
        boilerplateArt59,
    ].join('\n');

    const directDerived = deriveInstrumentExpiryDate({
        resolutionDate: '07-02-2023',
        usefulLifeYears: 3,
        rawText: rawNativePec,
    });
    check(
        directDerived.anchorKind !== 'NOTIFICATION',
        'Art. 59 Ley 19.880 ("en el plazo de cinco días desde su notificación") NO debe marcar anchorKind = NOTIFICATION.'
    );
    checkEqual(directDerived.expiryDate, '2026-02-07', 'PEC 07-02-2023 + 3 años debe derivar 2026-02-07.');
    checkEqual(directDerived.expiryBasis, 'COMPUTED_FROM_USEFUL_LIFE');

    // Verificación end-to-end en runP4InstrumentExtractor con IA intentando mal-clasificar como DM
    const tokenizer = createEphemeralLegalTokenizer();
    try {
        const p4Res = await withStubbedAiStructured(
            async () => ({
                data: {
                    summaryTitle: `Plan de Explotación y Cierre ${CONCESSION_SYNTH}`,
                    executiveSummary: `Aprueba Plan de Explotación y Cierre ${CONCESSION_SYNTH} por 880 t/mes con vida útil de 3 años.`,
                    instrumentCategory: 'DECLARACION_MINERA',
                    regulatoryStage: 'DECLARACION_MINERA',
                    regulatorySubRegime: 'Declaración Minera (<= 1.000 t/mes)',
                    originalDocumentTitle: `Plan de Explotación y Cierre ${CONCESSION_SYNTH}`,
                    rolNacionalMinero: ROL_SYNTH_1,
                    surfaceHa: 40,
                    cantidadPertenencias: 10,
                    concessionsCovered: [
                        { concessionName: CONCESSION_SYNTH, rolNacionalMinero: ROL_SYNTH_1, surfaceHa: 40 },
                        { concessionName: 'Pertenencia Minera Quebrada Sur 1 al 10' },
                    ],
                    resolutionNumber: 'Res. Ex. 901/2023',
                    resolutionDate: '2023-02-07',
                    authorizedMonthlyTpm: 880,
                    usefulLifeYears: 3,
                    closurePlanResolution: 'Res. Ex. 901/2023',
                    closurePlanResolutionDate: '2023-02-07',
                    closurePlanUsefulLifeYears: 3,
                    closurePlanType: 'EXEMPT_DM',
                    siteCommuneDeclared: 'Taltal',
                    criticalFacts: [
                        {
                            factId: 'f_art59',
                            section: 'RECURSOS',
                            label: 'Plazo de reposición',
                            value: '5 días desde su notificación',
                            severity: 'NOMINAL',
                            sourcePage: 2,
                            verbatimExcerpt: boilerplateArt59,
                        },
                    ],
                    extractedDeadlines: [],
                },
                tierUsed: 'PRIMARY',
                modelUsed: 'mock-r5',
            }),
            async () =>
                runP4InstrumentExtractor({
                    pdfBuffer: Buffer.from('%PDF-1.4\n%%EOF'),
                    pages: buildSyntheticPages(rawNativePec),
                    singlePassMedia: [],
                    rawNativeCombined: rawNativePec,
                    tokenizer,
                    ctx: buildSyntheticCtx('pec_quebrada_sur_2023.pdf', {
                        harvestVisuals: false,
                    }),
                    effectiveCategory: 'RES_SERNAGEOMIN_DM',
                    classification: { confidence: 0.95, engineUsed: 'TEST_STUB' },
                    casMetadata: buildSyntheticCasMetadata('pec_quebrada_sur_2023.pdf'),
                    pageStats: buildSyntheticPageStats(1),
                })
        );

        const digest = p4Res.instrumentDigest!;
        check(Boolean(digest), 'P4 debe emitir instrumentDigest.');
        checkEqual(digest.instrumentCategory, 'PEC', '880 t/mes tradicional debe clasificar PEC (NO DECLARACION_MINERA).');
        checkEqual(p4Res.documentCategory, 'RES_SERNAGEOMIN_PM');
        checkEqual(p4Res.structuredProposal?.sernageomin?.regulatoryStage, 'PROYECTO_MINERO_PEQUENA');
        checkEqual(digest.closurePlanType, 'SIMPLIFIED', 'PEC tradicional no debe quedar EXEMPT_DM.');
        check(
            digest.anchorKind !== 'NOTIFICATION',
            'runP4InstrumentExtractor NO debe marcar anchorKind = NOTIFICATION por Art. 59 Ley 19.880.'
        );
        checkEqual(digest.expiryDate, '2026-02-07', 'expiryDate derivada debe ser 2026-02-07.');
        checkEqual(digest.expiryBasis, 'COMPUTED_FROM_USEFUL_LIFE');
        checkEqual(digest.closurePlanExpiryDate, '2026-02-07');
        check(
            !(p4Res.findings || []).some((f) => f.ruleCode === 'INSTRUMENT_EXPIRY_UNVERIFIED'),
            'PEC con vida útil derivable NO debe emitir INSTRUMENT_EXPIRY_UNVERIFIED.'
        );
        check(
            !(p4Res.crossCheckFlags || []).some((f) => f.flagCode === 'INSTRUMENT_EXPIRY_UNVERIFIED'),
            'crossCheckFlags NO debe contener INSTRUMENT_EXPIRY_UNVERIFIED.'
        );
        checkEqual(
            digest.concessionsCovered.length,
            1,
            'concessionsCovered de P4 debe deduplicar variantes de la misma concesión.'
        );
    } finally {
        tokenizer.destroy();
    }

    // 1.1b Clasificación directa confirmando PEC vs DM
    const pecClass = resolveDocumentInstrumentClassification({
        originalDocumentTitle: `Plan de Explotación y Cierre ${CONCESSION_SYNTH}`,
        rawNativeCombined: rawNativePec,
        aiInstrumentCategory: 'DECLARACION_MINERA',
        aiRegulatoryStage: 'DECLARACION_MINERA',
        aiClosurePlanType: 'EXEMPT_DM',
        closurePlanResolution: 'Res. Ex. 901/2023',
        authorizedMonthlyTpm: 880,
    });
    checkEqual(pecClass.instrumentCategory, 'PEC');
    checkEqual(pecClass.regulatoryStage, 'PROYECTO_MINERO_PEQUENA');

    // 1.2 RULE_CATALOG + buildCanonicalFindingId determinista (cf_<24hex>)
    const requiredCatalogRules = [
        'CDV_AGING_76_90D',
        'CDV_ACTIVE_ENCUMBRANCE',
        'RENEWAL_VERIFICATION_REQUIRED',
        'THIRD_PARTY_TITLE_EXPIRED',
        'INSTRUMENT_EXPIRED',
        'CLOSURE_PLAN_EXPIRED',
        'DS594_HYPOBARIA_3000M',
    ];
    for (const rule of requiredCatalogRules) {
        check(Boolean(RULE_CATALOG[rule]), `RULE_CATALOG debe registrar regla canónica ${rule}.`);
    }

    const cf1 = buildCanonicalFindingId({
        ruleCode: 'INSTRUMENT_EXPIRED',
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.expiryDate',
        scopeEntityId: PROJECT_SYNTH,
        dueDate: '2026-02-07',
    });
    const cf2 = buildCanonicalFindingId({
        ruleCode: 'instrument_expired',
        pillarId: 'P8_GLOBAL',
        field: 'any_alias_field',
        scopeEntityId: PROJECT_SYNTH,
        dueDate: '2026-02-07',
    });
    const cf3 = buildCanonicalFindingId({
        ruleCode: 'INSTRUMENT_EXPIRED',
        pillarId: 'P4_SERNAGEOMIN',
        field: 'sernageomin.expiryDate',
        scopeEntityId: PROJECT_SYNTH,
        dueDate: '2027-02-07',
    });
    check(/^cf_[a-f0-9]{24}$/.test(cf1), `buildCanonicalFindingId debe cumplir cf_<24hex> (recibido: ${cf1}).`);
    checkEqual(cf1, cf2, 'P4_SERNAGEOMIN y P8_GLOBAL deben converger al mismo findingId canónico.');
    check(cf1 !== cf3, 'Distinta dueDate debe producir distinto findingId canónico.');

    // 1.3 canonicalizeConcessionsCovered sin duplicados
    const canonicalConcessions = canonicalizeConcessionsCovered([
        { concessionName: CONCESSION_SYNTH },
        {
            concessionName: 'Pertenencia Minera Quebrada Sur 1 al 10',
            rolNacionalMinero: ROL_SYNTH_1,
            surfaceHa: 40,
            sourcePage: 1,
        },
        {
            concessionName: 'Concesión de Explotación "Quebrada Sur 1 al 10"',
            rolNacionalMinero: '0220199991',
        },
        {
            concessionName: CONCESSION_SYNTH_2,
            rolNacionalMinero: ROL_SYNTH_2,
            surfaceHa: 25,
        },
    ]);
    checkEqual(canonicalConcessions.length, 2, 'canonicalizeConcessionsCovered debe fusionar 3 variantes + conservar 2da distinta.');
    checkEqual(canonicalConcessions[0].rolNacionalMinero, ROL_SYNTH_1, 'Debe preferir ROL oficial con guiones.');
    checkEqual(canonicalConcessions[0].surfaceHa, 40);
    checkEqual(canonicalConcessions[1].rolNacionalMinero, ROL_SYNTH_2);

    // 1.4 core-pillars.ts generando p8_dl_instrument_expiry + p8_dl_closure_plan_expiry + alertas DD-MM-YYYY sin YYYY-MM-DD crudo
    const projectPatch: Record<string, any> = {};
    const tenurePatch: Record<string, any> = {};
    const consolidated = consolidateCorePillars({
        projectData: {
            projectId: PROJECT_SYNTH,
            tenantId: TENANT_SYNTH,
            projectName: CONCESSION_SYNTH,
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: {
                resolutionNumber: 'Res. Ex. 901/2023',
                resolutionDate: '2023-02-07',
                expiryDate: '2026-02-07',
                closurePlanResolution: 'Res. Ex. 901/2023',
                closurePlanResolutionDate: '2023-02-07',
                closurePlanExpiryDate: '2026-02-07',
                closurePlanType: 'SIMPLIFIED',
            },
            instrumentDigest: {
                instrumentCategory: 'PEC',
                resolutionNumber: 'Res. Ex. 901/2023',
                resolutionDate: '2023-02-07',
                expiryDate: '2026-02-07',
                closurePlanResolution: 'Res. Ex. 901/2023',
                closurePlanExpiryDate: '2026-02-07',
                extractedDeadlines: [],
            },
        },
        existingTenure: {},
        projectPatch,
        tenurePatch,
        prevProvenance: {},
        nowIso: '2026-06-01T12:00:00.000Z',
        setProv: () => {},
    });

    const syncedDeadlines: Array<Record<string, any>> =
        consolidated.mergedDigest.extractedDeadlines || [];
    const instDl = syncedDeadlines.find((d) => d.deadlineId === 'p8_dl_instrument_expiry');
    const closureDl = syncedDeadlines.find((d) => d.deadlineId === 'p8_dl_closure_plan_expiry');
    check(Boolean(instDl), 'core-pillars.ts debe generar p8_dl_instrument_expiry.');
    check(Boolean(closureDl), 'core-pillars.ts debe generar p8_dl_closure_plan_expiry.');
    checkEqual(instDl?.dueDate, '2026-02-07');
    checkEqual(closureDl?.dueDate, '2026-02-07');

    // Verificar formato DD-MM-YYYY en alertas sin ningún YYYY-MM-DD crudo en textos de usuario
    const alertsEval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_SYNTH,
        tenantId: TENANT_SYNTH,
        nowMs: Date.UTC(2026, 5, 1), // 01-06-2026
        projectData: {
            projectName: CONCESSION_SYNTH,
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: {
                resolutionNumber: 'Res. Ex. 901/2023',
                resolutionDate: '2023-02-07',
                expiryDate: '2026-02-07',
                authorizedMonthlyTpm: 880,
                closurePlanResolution: 'Res. Ex. 901/2023',
                closurePlanExpiryDate: '2026-02-07',
                closurePlanType: 'SIMPLIFIED',
            },
            instrumentDigest: {
                instrumentCategory: 'PEC',
                resolutionNumber: 'Res. Ex. 901/2023',
                resolutionDate: '2023-02-07',
                expiryDate: '2026-02-07',
                closurePlanExpiryDate: '2026-02-07',
                authorizedMonthlyTpm: 880,
            },
        },
        tenures: [
            {
                id: 'ten_r5_1',
                data: {
                    concessionName: CONCESSION_SYNTH,
                    rolNacionalMinero: ROL_SYNTH_1,
                    cdvIssueDate: '2026-05-01',
                    patenteTgrPaidYear: 2025,
                    tgrPatentCasSha256: SHA_SYNTH_1,
                    exploitationTitleType: 'LEASE',
                    thirdPartyContract: {
                        contractType: 'LEASE',
                        grantorName: 'Sociedad Minera Quebrada Sur Ltda.',
                        grantorTaxId: RUT_SYNTH_COMPANY,
                        startDate: '2025-01-15',
                        endDate: '2026-01-15',
                        renewable: false,
                        isIndefinite: false,
                    },
                },
            },
        ],
    });

    check(alertsEval.alerts.length >= 3, 'Debe emitir alertas vencidas para PEC, Plan de Cierre, TGR y contrato.');
    check(
        !alertsEval.alerts.some((a) => a.ruleCode === 'INSTRUMENT_EXPIRY_UNVERIFIED'),
        'Evaluador de alertas NO debe emitir INSTRUMENT_EXPIRY_UNVERIFIED con expiryDate válida.'
    );
    const instExpiredAlert = alertsEval.alerts.find((a) => a.ruleCode === 'INSTRUMENT_EXPIRED');
    check(Boolean(instExpiredAlert), 'Debe emitir INSTRUMENT_EXPIRED para 07-02-2026 en junio 2026.');
    check(
        instExpiredAlert!.title.includes(formatIsoToChileanDateDdMmYyyy('2026-02-07')),
        `Alerta INSTRUMENT_EXPIRED debe incluir 07-02-2026 (recibido: ${instExpiredAlert!.title}).`
    );
    for (const al of alertsEval.alerts) {
        check(
            !RAW_ISO_DATE_REGEX.test(al.title),
            `Título de alerta ${al.ruleCode} no debe exponer YYYY-MM-DD crudo: "${al.title}"`
        );
        check(
            !RAW_ISO_DATE_REGEX.test(al.summary || ''),
            `Resumen de alerta ${al.ruleCode} no debe exponer YYYY-MM-DD crudo: "${al.summary}"`
        );
    }

    console.log('[PASS 1/4] R1 Temporalidad, PEC vs DM, RULE_CATALOG, canonicalización y DD-MM-YYYY');
}

// ═════════════════════════════════════════════════════════════════════════════
// 2. PRIVACIDAD LEY N° 21.719 Y AIRLOCK (OLA R1)
// ═════════════════════════════════════════════════════════════════════════════
async function testR1PrivacyAndAirlock(): Promise<void> {
    // 2.1 Escaneo de directorios de prompts de pilares confirmando 0 literales PII reales residuales
    const repoRoot = process.cwd();
    const promptDirsToScan = [
        path.join(repoRoot, 'src/core/mining/pillars'),
        path.join(repoRoot, 'src/core/mining-pillars/prompts'),
    ];
    const scannedFiles: string[] = [];
    const residualPiiFindings: string[] = [];

    for (const dir of promptDirsToScan) {
        if (!fs.existsSync(dir)) continue;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
            const fullPath = path.join(dir, entry.name);
            const rel = path.relative(repoRoot, fullPath);
            scannedFiles.push(rel);
            const raw = fs.readFileSync(fullPath, 'utf8');
            const codeOnly = raw.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

            // Ningún ROL real distinto del placeholder sintético 00000-0000-0
            for (const m of codeOnly.matchAll(/\b(\d{5}-\d{4}-[\dK])\b/g)) {
                if (m[1] !== '00000-0000-0') {
                    residualPiiFindings.push(`${rel}: ROL no-placeholder (${m[1]})`);
                }
            }
            // Ningún código de proyecto RPM real distinto del placeholder RPM-00.0_00000
            for (const m of codeOnly.matchAll(/\b(RPM-\d+\.\d+_\d+)\b/gi)) {
                if (m[1].toUpperCase() !== 'RPM-00.0_00000') {
                    residualPiiFindings.push(`${rel}: código RPM no-placeholder (${m[1]})`);
                }
            }
            // Ningún RUT chileno válido Módulo-11 literal en código/prompts
            for (const m of codeOnly.matchAll(/\b(\d{1,2}\.\d{3}\.\d{3}-[\dkK])\b/g)) {
                if (validateChileanRut(m[1]).valid) {
                    residualPiiFindings.push(`${rel}: RUT real/válido en código (${m[1]})`);
                }
            }
            // Ningún teléfono +56 o correo electrónico literal en prompts de pilares
            if (/\+56\s*9?\s*\d{4}/i.test(codeOnly)) {
                residualPiiFindings.push(`${rel}: teléfono +56 literal`);
            }
            if (/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(codeOnly)) {
                residualPiiFindings.push(`${rel}: correo electrónico literal`);
            }
            // Ninguna coordenada UTM real (no redonda) en literales de prompts
            for (const m of codeOnly.matchAll(/\b(7\.\d{3}\.\d{3})\b/g)) {
                if (m[1] !== '7.000.000') {
                    residualPiiFindings.push(`${rel}: coordenada UTM no-placeholder (${m[1]})`);
                }
            }
        }
    }

    check(scannedFiles.length >= 7, `Debe escanear al menos 7 módulos de pilares (escaneados: ${scannedFiles.length}).`);
    checkDeepEqual(
        residualPiiFindings,
        [],
        `Se detectaron literales PII residuales en prompts de pilares: ${residualPiiFindings.join('; ')}`
    );

    // 2.2 ConfidentialityAirlockService: PPU reversible, RUT en tabla Mod-11 sin falsos positivos, RUC PE, fail-closed óptico
    check(validateChileanRut(RUT_SYNTH_COMPANY).valid, 'RUT sintético empresa debe pasar Módulo-11.');
    check(validateChileanRut(RUT_SYNTH_PERSON).valid, 'RUT sintético persona debe pasar Módulo-11.');
    check(validateChileanRut(RUT_SYNTH_TABLE_UNPUNCT).valid, 'RUT sintético tabla 1 debe pasar Módulo-11.');
    check(validateChileanRut(RUT_SYNTH_TABLE_UNPUNCT_2).valid, 'RUT sintético tabla 2 debe pasar Módulo-11.');
    check(!validateChileanRut(NON_RUT_INVALID_MOD11).valid, 'Número control sin DV válido debe fallar Módulo-11.');
    check(validateTaxId(RUC_SYNTH_PE, 'PE').valid, 'RUC peruano sintético debe pasar Módulo-11 SUNAT.');

    const tok = createEphemeralLegalTokenizer();
    const mixedInput = [
        'Camión tolva patente BBCD-12 y camioneta patente vehicular GFJK 45 en ruta PSAD56 con equipo PC200-8.',
        `Tabla operadores | ${RUT_SYNTH_TABLE_UNPUNCT} | ${RUT_SYNTH_TABLE_UNPUNCT_2} | ${NON_RUT_INVALID_MOD11}`,
        `Folio ${RUT_SYNTH_TABLE_UNPUNCT_2} y ROL ${RUT_SYNTH_TABLE_UNPUNCT_2} vigentes.`,
    ].join('\n');

    const tokenized = tok.tokenize(mixedInput);
    check(tokenized.categories.includes('PPU'), 'Tokenizer debe categorizar PPU.');
    check(tokenized.categories.includes('RUT'), 'Tokenizer debe categorizar RUT en tabla sin puntos.');
    check(!tokenized.tokenizedText.includes('BBCD-12'), 'PPU BBCD-12 debe tokenizarse.');
    check(!tokenized.tokenizedText.includes('GFJK 45'), 'PPU GFJK 45 con contexto vehicular debe tokenizarse.');
    check(tokenized.tokenizedText.includes('<<PPU_1>>'), 'Debe emitir marcador reversible <<PPU_1>>.');
    check(tokenized.tokenizedText.includes('<<PPU_2>>'), 'Debe emitir marcador reversible <<PPU_2>>.');
    check(tokenized.tokenizedText.includes('PSAD56'), 'Datum geodésico PSAD56 NO debe confundirse con PPU.');
    check(tokenized.tokenizedText.includes('PC200-8'), 'Modelo OEM PC200-8 NO debe confundirse con PPU.');

    check(!tokenized.tokenizedText.includes(RUT_SYNTH_TABLE_UNPUNCT), 'RUT tabla Mod-11 válido debe tokenizarse.');
    check(
        tokenized.tokenizedText.includes(NON_RUT_INVALID_MOD11),
        'Número sin DV Módulo-11 válido NO debe generar falso positivo de RUT.'
    );
    check(
        tokenized.tokenizedText.includes(`Folio ${RUT_SYNTH_TABLE_UNPUNCT_2}`),
        'Folio con contexto no-RUT NO debe tokenizarse.'
    );
    check(
        tokenized.tokenizedText.includes(`ROL ${RUT_SYNTH_TABLE_UNPUNCT_2}`),
        'ROL con contexto no-RUT NO debe tokenizarse.'
    );

    const rehydrated = tok.rehydrateValue({
        text: tokenized.tokenizedText,
        nested: ['<<PPU_1>>', '<<PPU_2>>', '<<RUT_1>>'],
    });
    checkEqual(rehydrated.text, mixedInput, 'Rehidratación reversible debe reconstruir exactamente PPU y RUT.');
    checkEqual(rehydrated.nested[0], 'BBCD-12');
    checkEqual(rehydrated.nested[1], 'GFJK 45');
    checkEqual(rehydrated.nested[2], RUT_SYNTH_TABLE_UNPUNCT);

    tok.destroy();
    checkEqual(tok.getStats().destroyed, true);
    assert.throws(() => tok.tokenize('test'), /EPHEMERAL_TOKENIZER_DESTROYED/);
    totalAssertions += 1;

    // RUC peruano SUNAT: countryCode === 'PE' redacta 11 dígitos sin etiqueta; 'CL' protege folios de 11 dígitos
    const peScrub = ConfidentialityAirlockService.scrubDeterministicPii(
        `Proveedor minero andino ${RUC_SYNTH_PE} autorizado`,
        { countryCode: 'PE' }
    );
    check(peScrub.redactedCategories.includes('RUC_IDENTIFICADOR'), 'PE debe redactar RUC de 11 dígitos.');
    check(peScrub.scrubbed.includes('[RUC_RESERVADO]'));
    check(!peScrub.scrubbed.includes(RUC_SYNTH_PE));

    const clNoLabelScrub = ConfidentialityAirlockService.scrubDeterministicPii(
        `Operación bancaria ${RUC_SYNTH_PE} confirmada`,
        { countryCode: 'CL' }
    );
    check(
        clNoLabelScrub.scrubbed.includes(RUC_SYNTH_PE),
        'En CL, 11 dígitos sin etiqueta RUC NO deben destruirse como RUC PE.'
    );
    check(!clNoLabelScrub.redactedCategories.includes('RUC_IDENTIFICADOR'));

    const clLabeledRuc = ConfidentialityAirlockService.scrubDeterministicPii(
        `Referencia tributaria RUC ${RUC_SYNTH_PE}`,
        { countryCode: 'CL' }
    );
    check(clLabeledRuc.redactedCategories.includes('RUC_IDENTIFICADOR'));
    check(clLabeledRuc.scrubbed.includes('[RUC_RESERVADO]'));

    // sanitizeImageForCommons fail-closed ante fallo del detector óptico
    const synthPng = await sharp({
        create: { width: 96, height: 96, channels: 3, background: { r: 40, g: 48, b: 56 } },
    })
        .png()
        .toBuffer();

    await withStubbedAiStructured(
        async () => {
            throw new Error('SIMULATED_VISION_503_OFFLINE');
        },
        async () => {
            let caughtErr: any = null;
            try {
                await ConfidentialityAirlockService.sanitizeImageForCommons(synthPng, TENANT_SYNTH);
            } catch (err) {
                caughtErr = err;
            }
            check(Boolean(caughtErr), 'sanitizeImageForCommons DEBE rechazar fail-closed cuando falla la inspección óptica.');
            checkEqual(caughtErr.code, 'AIRLOCK_OPTICAL_INSPECTION_FAILED');
            checkEqual(caughtErr.safeForGlobalOem, false);
            checkEqual(caughtErr.statusCode, 503);
        }
    );

    // 2.3 privacy.ts (\b): términos técnicos NO se purgan; términos económicos SÍ se segregan
    checkEqual(
        isPrivateEconomicText('Derecho real de USUFRUCTO minero inscrito en Conservador.'),
        false,
        '"USUFRUCTO" no debe activar falso positivo por "UF".'
    );
    checkEqual(
        isPrivateEconomicText('Especificación técnica: AZUFRE máximo 0,4% y CARBONO orgánico < 0,2%.'),
        false,
        '"AZUFRE" y "CARBONO" no deben activar falsos positivos por "UF" ni "BONO".'
    );
    for (const privateSample of [
        'PRECIO base referencial de venta',
        'TARIFA mensual de procesamiento',
        'REGALIA neta de fundición 2,5%',
        'MAQUILA de tratamiento en planta',
    ]) {
        checkEqual(
            isPrivateEconomicText(privateSample),
            true,
            `Término económico privado debe segregarse: "${privateSample}".`
        );
    }

    const mixedFacts = [
        { section: 'TITULO', label: 'Modalidad', value: 'USUFRUCTO sobre concesión', isPrivateEconomic: false },
        { section: 'CALIDAD', label: 'Impurezas', value: 'AZUFRE < 0,5% y CARBONO < 0,1%', isPrivateEconomic: false },
        { section: 'COMERCIAL', label: 'Cláusula reservada', value: 'Condición interna confidencial', isPrivateEconomic: true },
        { section: 'COMERCIAL', label: 'PRECIO de compra', value: 'Fórmula confidencial', isPrivateEconomic: false },
        { section: 'COMERCIAL', label: 'TARIFA de molienda', value: 'Escala pactada', isPrivateEconomic: false },
        { section: 'COMERCIAL', label: 'REGALIA', value: '3% NSR', isPrivateEconomic: false },
        { section: 'COMERCIAL', label: 'MAQUILA', value: 'Descuento planta', isPrivateEconomic: false },
    ];
    const { publicFacts, privateFacts } = filterPublicFactsForOperations(mixedFacts);
    checkEqual(publicFacts.length, 2, 'Solo USUFRUCTO y AZUFRE/CARBONO deben quedar en publicFacts.');
    checkEqual(privateFacts.length, 5, 'isPrivateEconomic=true + PRECIO/TARIFA/REGALIA/MAQUILA deben segregarse a privateFacts.');
    check(
        publicFacts.every((f) => !isPrivateEconomicFact(f)),
        'Ningún dato económico privado debe filtrarse al digest público.'
    );
    checkEqual(
        isPrivateEconomicSection({ heading: 'Especificaciones de AZUFRE y CARBONO', kind: 'QUALITY_SPECS' }),
        false
    );
    checkEqual(
        isPrivateEconomicSection({ heading: 'Condiciones Comerciales', kind: 'PRICING' }),
        true
    );

    console.log('[PASS 2/4] R1 Privacidad Ley 21.719, prompts limpios, Airlock fail-closed y privacy.ts');
}

// ═════════════════════════════════════════════════════════════════════════════
// 3. SYNC/ASYNC PDF + MEDIA/CAS (OLA R2)
// ═════════════════════════════════════════════════════════════════════════════
async function testR2PdfSpillMediaAndCas(): Promise<void> {
    // 3.1 PdfIngestionJobService: buildZeroPiiCloudTasksPayload exactamente 4 llaves + reassembleSpilledJobResult (> 900 KB)
    const zeroPiiPayload = buildZeroPiiCloudTasksPayload({
        jobId: 'pdfjob_r5_quebrada_sur',
        tenantId: TENANT_SYNTH,
        casSha256: SHA_SYNTH_1.toUpperCase(),
        windowIndex: 3,
        onlyFailedWindows: true,
    });
    checkDeepEqual(
        Object.keys(zeroPiiPayload).sort(),
        ['casSha256', 'jobId', 'tenantId', 'windowIndex'],
        'buildZeroPiiCloudTasksPayload debe exponer estrictamente 4 llaves JSON sin PII.'
    );
    checkEqual(zeroPiiPayload.casSha256, SHA_SYNTH_1);
    checkEqual(zeroPiiPayload.windowIndex, 3);

    const fakeDb = createFakeFirestoreForSpill();
    const jobId = 'pdfjob_spill_r5_01';
    const jobRef = fakeDb.collection(PDF_INGESTION_JOBS_COLLECTION).doc(jobId);

    // Construir payload real > 900 KB para disparar el umbral por defecto (900 * 1024)
    const paddingBlock = 'X'.repeat(4_800);
    const largeFacts = Array.from({ length: 120 }, (_, i) => ({
        factId: `fact_spill_${i}`,
        section: 'TECNICO',
        label: `Hecho sintético ${i}`,
        value: `Valor ${i} ${paddingBlock}`,
        sourcePage: (i % 12) + 1,
    }));
    const largeClauses = Array.from({ length: 100 }, (_, i) => ({
        clauseNumber: `CL-${i + 1}`,
        title: `Cláusula sintética ${i + 1}`,
        summary: `Resumen operativo ${i + 1} ${paddingBlock}`,
        sourcePage: (i % 12) + 1,
    }));
    const oversizedResult = {
        mode: 'ADAPTIVE_BUYER_CONTRACT',
        documentCategory: 'PRIVATE_BUYER_CONTRACT',
        summaryTitle: `Contrato ${CONCESSION_SYNTH}`,
        criticalFacts: largeFacts,
        keyClauses: largeClauses,
    };

    const { compactResult, spillPointer } = await spillResultIfOversized(jobRef, oversizedResult);
    check(Boolean(spillPointer), 'Payload > 900 KB debe disparar spillResultIfOversized.');
    check(
        (spillPointer!.originalSerializedBytes || 0) > 900 * 1024,
        `Tamaño original debe superar 900 KB (medido: ${spillPointer!.originalSerializedBytes}).`
    );
    checkEqual(spillPointer!.factsCount, 120);
    checkEqual(spillPointer!.clausesCount, 100);
    checkEqual(compactResult.criticalFacts.length, 0, 'Documento principal compactado debe vaciar criticalFacts.');
    checkEqual(compactResult.keyClauses.length, 0, 'Documento principal compactado debe vaciar keyClauses.');

    const reassembled = await reassembleSpilledJobResult(fakeDb, {
        jobId,
        tenantId: TENANT_SYNTH,
        projectId: PROJECT_SYNTH,
        casSha256: SHA_SYNTH_1,
        result: compactResult,
        resultSpilledToSubcollections: spillPointer,
    } as any);
    check(Boolean(reassembled), 'reassembleSpilledJobResult debe devolver objeto reconstruido.');
    checkEqual(reassembled!.criticalFacts.length, 120, 'Debe reensamblar los 120 hechos derramados.');
    checkEqual(reassembled!.keyClauses.length, 100, 'Debe reensamblar las 100 cláusulas derramadas.');
    checkEqual(reassembled!.criticalFacts[0].factId, 'fact_spill_0');
    checkEqual(reassembled!.criticalFacts[119].factId, 'fact_spill_119');
    checkEqual(reassembled!.keyClauses[0].clauseNumber, 'CL-1');
    checkEqual(reassembled!.keyClauses[99].clauseNumber, 'CL-100');

    // 3.2 MediaDigestorServer: inspectPdfPageRasterVsVector (CAD vectorial vs escaneada + limpieza pies institucionales)
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

    // Página 1: plano CAD vectorial puro con líneas y rectángulos (sin raster de fondo)
    const vectorPage = pdfDoc.addPage([600, 800]);
    for (let k = 0; k < 25; k++) {
        vectorPage.drawLine({
            start: { x: 40, y: 80 + k * 24 },
            end: { x: 560, y: 80 + k * 24 },
            thickness: 1,
            color: rgb(0, 0, 0),
        });
    }
    vectorPage.drawRectangle({
        x: 60,
        y: 120,
        width: 480,
        height: 520,
        borderColor: rgb(0, 0, 0),
        borderWidth: 1.5,
    });
    vectorPage.drawText('PLANO VECTORIAL CAD - MINA QUEBRADA SUR 1 AL 10', {
        x: 60,
        y: 740,
        size: 11,
        font,
    });
    vectorPage.drawText('Servicio Nacional de Geologia y Mineria - Av. Institucional 100 - Pagina 1 de 3', {
        x: 40,
        y: 25,
        size: 8,
        font,
    });

    // Página 2: página escaneada real (imagen raster cubriendo >= 90% del área + pie institucional)
    const scanWidth = 1000;
    const scanHeight = 1300;
    const rawScan = Buffer.alloc(scanWidth * scanHeight * 3);
    for (let y = 0; y < scanHeight; y++) {
        for (let x = 0; x < scanWidth; x++) {
            const idx = (y * scanWidth + x) * 3;
            const tone = 180 + ((x * 7 + y * 13) % 60);
            rawScan[idx] = tone;
            rawScan[idx + 1] = Math.max(0, tone - 10);
            rawScan[idx + 2] = Math.max(0, tone - 20);
        }
    }
    const scanPng = await sharp(rawScan, { raw: { width: scanWidth, height: scanHeight, channels: 3 } })
        .png({ compressionLevel: 0 })
        .toBuffer();
    const embeddedScan = await pdfDoc.embedPng(scanPng);
    const scannedPage = pdfDoc.addPage([600, 800]);
    scannedPage.drawImage(embeddedScan, { x: 10, y: 40, width: 580, height: 740 });
    scannedPage.drawText('Servicio Nacional de Geologia y Mineria - Av. Institucional 100 - Pagina 2 de 3', {
        x: 40,
        y: 25,
        size: 8,
        font,
    });

    // Página 3: página de texto nativo sustantivo + mismo pie institucional
    const nativeTextPage = pdfDoc.addPage([600, 800]);
    nativeTextPage.drawText(
        'RESOLUCION EXENTA 901/2023. Se aprueba el Plan de Explotacion y Cierre de la faena sintetica Mina Quebrada Sur 1 al 10 con capacidad de 880 toneladas mensuales y vida util aprobada de tres anos corridos.',
        { x: 40, y: 700, size: 10, font, maxWidth: 520 }
    );
    nativeTextPage.drawText('Servicio Nacional de Geologia y Mineria - Av. Institucional 100 - Pagina 3 de 3', {
        x: 40,
        y: 25,
        size: 8,
        font,
    });

    const hybridPdfBytes = await pdfDoc.save();
    const hybridPdfBuf = Buffer.from(hybridPdfBytes);

    const mupdfMod = await importEsm<any>('mupdf');
    const mupdf = mupdfMod.default || mupdfMod;
    let muDoc: any = null;
    try {
        muDoc = mupdf.Document.openDocument(hybridPdfBuf, 'application/pdf');
        const muVectorPage = muDoc.loadPage(0);
        const muScannedPage = muDoc.loadPage(1);
        const muNativePage = muDoc.loadPage(2);
        try {
            const vectorAnalysis = (MediaDigestorServer as any).inspectPdfPageRasterVsVector(
                mupdf,
                muVectorPage
            );
            const scanAnalysis = (MediaDigestorServer as any).inspectPdfPageRasterVsVector(
                mupdf,
                muScannedPage
            );

            checkEqual(
                vectorAnalysis.isRealScannedRaster,
                false,
                'Página CAD vectorial NO debe clasificarse como escaneada.'
            );
            check(vectorAnalysis.vectorPathOps >= 25, 'Debe contabilizar operaciones vectoriales CAD.');
            checkEqual(vectorAnalysis.significantRasterCount, 0);

            checkEqual(
                scanAnalysis.isRealScannedRaster,
                true,
                'Página con imagen de fondo completa SÍ debe detectarse como escaneada.'
            );
            check(
                scanAnalysis.rasterCoverageRatio >= PDF_RASTER_SCAN_MIN_AREA_RATIO,
                `Cobertura raster (${scanAnalysis.rasterCoverageRatio}) debe ser >= ${PDF_RASTER_SCAN_MIN_AREA_RATIO}.`
            );

            // Verificar limpieza de pies institucionales repetidos en las 3 páginas
            const extractedTexts = [muVectorPage, muScannedPage, muNativePage].map((p) => {
                const st = p.toStructuredText('preserve-whitespace');
                try {
                    return String(st?.asText?.() || '');
                } finally {
                    st?.destroy?.();
                }
            });
            const repeatedLines = detectRepeatedInstitutionalLinesForPdf(extractedTexts);
            check(repeatedLines.size >= 1, 'Debe detectar el pie institucional repetido en las 3 páginas.');
            const scannedNetLen = computeNetPdfPageTextLength(extractedTexts[1], repeatedLines);
            const nativeNetLen = computeNetPdfPageTextLength(extractedTexts[2], repeatedLines);
            check(
                scannedNetLen < PDF_SCANNED_TEXT_THRESHOLD_CHARS,
                `Página escaneada tras limpiar pie institucional debe quedar < ${PDF_SCANNED_TEXT_THRESHOLD_CHARS} chars (medido: ${scannedNetLen}).`
            );
            check(
                nativeNetLen >= PDF_SCANNED_TEXT_THRESHOLD_CHARS,
                `Página de texto nativo debe mantenerse >= ${PDF_SCANNED_TEXT_THRESHOLD_CHARS} chars (medido: ${nativeNetLen}).`
            );
        } finally {
            muVectorPage?.destroy?.();
            muScannedPage?.destroy?.();
            muNativePage?.destroy?.();
        }
    } finally {
        muDoc?.destroy?.();
    }

    // End-to-end digestPdf preserva páginas vectoriales CAD y comprime escaneo pesado
    const digestedPdf = await MediaDigestorServer.digestPdf(hybridPdfBuf, {
        profile: 'PDF_LEGAL_MINING',
        enableSelectiveRaster: true,
    });
    checkEqual(digestedPdf.pageCount, 3);
    check(
        (digestedPdf.preservedVectorPages ?? 0) >= 2,
        `digestPdf debe preservar página CAD vectorial + texto nativo sin rasterizar (preservadas: ${digestedPdf.preservedVectorPages}).`
    );

    // 3.3 CasStorageService: aislamiento estricto de variantes full vs hd_cad en clave y registro
    const fullDocId = buildMediaRegistryDocId(SHA_SYNTH_1, 'TENANT_PRIVATE', TENANT_SYNTH, 'full');
    const defaultDocId = buildMediaRegistryDocId(SHA_SYNTH_1, 'TENANT_PRIVATE', TENANT_SYNTH);
    const hdCadDocId = buildMediaRegistryDocId(SHA_SYNTH_1, 'TENANT_PRIVATE', TENANT_SYNTH, 'hd_cad');
    const thumbDocId = buildMediaRegistryDocId(SHA_SYNTH_1, 'TENANT_PRIVATE', TENANT_SYNTH, 'thumb');

    checkEqual(fullDocId, defaultDocId, 'Variante full y default comparten clave primaria canónica.');
    checkEqual(fullDocId, `tenant_${TENANT_SYNTH}_${SHA_SYNTH_1}`);
    checkEqual(hdCadDocId, `tenant_${TENANT_SYNTH}_${SHA_SYNTH_1}_hd_cad`);
    check(fullDocId !== hdCadDocId, 'Variante hd_cad jamás puede colisionar con la clave full.');
    check(hdCadDocId !== thumbDocId, 'Variante hd_cad jamás puede colisionar con thumb.');

    // Verificar aislamiento en findActiveByRawInputSha256 (mismo rawInputSha256, distinta variante)
    const registryDocs = [
        {
            id: fullDocId,
            data: () => ({
                sha256: SHA_SYNTH_1,
                rawInputSha256: SHA_SYNTH_2,
                scope: 'TENANT_PRIVATE',
                tenantId: TENANT_SYNTH,
                profile: 'IMAGE_TECHNICAL_HD',
                variant: 'full',
                storagePath: `cas_blobs/tenants/${TENANT_SYNTH}/${SHA_SYNTH_1}.webp`,
                downloadUrl: `/api/media/blob/tenant/${TENANT_SYNTH}/${SHA_SYNTH_1}.webp`,
                createdAt: '2026-01-01T00:00:00.000Z',
            }),
        },
        {
            id: hdCadDocId,
            data: () => ({
                sha256: SHA_SYNTH_2,
                rawInputSha256: SHA_SYNTH_2,
                scope: 'TENANT_PRIVATE',
                tenantId: TENANT_SYNTH,
                profile: 'IMAGE_TECHNICAL_HD',
                digestionProfile: 'IMAGE_CAD_SHARP',
                variant: 'hd_cad',
                storagePath: `cas_blobs/tenants/${TENANT_SYNTH}/${SHA_SYNTH_2}.webp`,
                downloadUrl: `/api/media/blob/tenant/${TENANT_SYNTH}/${SHA_SYNTH_2}.webp`,
                createdAt: '2026-01-01T00:00:01.000Z',
            }),
        },
    ];

    const origCollection = (db as any).collection;
    (db as any).collection = () => {
        const q: any = {
            where() {
                return q;
            },
            limit() {
                return q;
            },
            async get() {
                return { docs: registryDocs };
            },
        };
        return q;
    };
    try {
        const hitFull = await CasStorageService.findActiveByRawInputSha256(
            SHA_SYNTH_2,
            'TENANT_PRIVATE',
            TENANT_SYNTH,
            'IMAGE_TECHNICAL_HD',
            'full'
        );
        const hitHdCad = await CasStorageService.findActiveByRawInputSha256(
            SHA_SYNTH_2,
            'TENANT_PRIVATE',
            TENANT_SYNTH,
            'IMAGE_CAD_SHARP',
            'hd_cad'
        );
        const hitThumbMissing = await CasStorageService.findActiveByRawInputSha256(
            SHA_SYNTH_2,
            'TENANT_PRIVATE',
            TENANT_SYNTH,
            'IMAGE_THUMBNAIL',
            'thumb'
        );
        checkEqual(hitFull?.docId, fullDocId, 'Lookup full debe resolver su propio registro.');
        checkEqual(hitHdCad?.docId, hdCadDocId, 'Lookup hd_cad debe resolver su registro aislado.');
        checkEqual(hitThumbMissing, null, 'Variante inexistente (thumb) no debe devolver full ni hd_cad.');
    } finally {
        (db as any).collection = origCollection;
    }

    console.log('[PASS 3/4] R2 Cloud Tasks Zero-PII, spill > 900 KB, MediaDigestor CAD/scan y CAS full vs hd_cad');
}

// ═════════════════════════════════════════════════════════════════════════════
// 4. RIGOR LEGAL P1–P7 + RENOVACIÓN MANUAL "RENOVAR" + VERIFICADORES (R3 + R4)
// ═════════════════════════════════════════════════════════════════════════════
async function testR3R4LegalRigorRenewalAndVerifiers(): Promise<void> {
    const fixedNowMs = Date.UTC(2026, 5, 1); // 01-06-2026
    const daysAgoIso = (days: number, baseMs: number = Date.now()) =>
        new Date(baseMs - days * 86_400_000).toISOString().slice(0, 10);

    // 4.1 P1 (CDV): CDV_AGING_76_90D, CDV_ACTIVE_ENCUMBRANCE y rechazo de fechas OCR futuras
    checkEqual(evaluateCdvFreshnessStatus(daysAgoIso(80, fixedNowMs), fixedNowMs), 'AGING_76_90');
    checkEqual(evaluateCdvFreshnessStatus(daysAgoIso(65, fixedNowMs), fixedNowMs), 'AGING_61_75');
    checkEqual(
        evaluateCdvFreshnessStatus('2099-05-20', fixedNowMs),
        'MISSING_DATE',
        'Fecha OCR futura en CDV debe rechazarse como MISSING_DATE (jamás VALID).'
    );

    // P1 extractor: CDV 80 días + gravamen activo -> emite CDV_AGING_76_90D y CDV_ACTIVE_ENCUMBRANCE
    const cdvDate80d = daysAgoIso(80);
    const p1TokA = createEphemeralLegalTokenizer();
    try {
        const p1Res = await withStubbedAiStructured(
            async () => ({
                data: {
                    summaryTitle: `CDV ${CONCESSION_SYNTH}`,
                    proposedFields: [],
                    additionalFacts: [],
                    extractedDeadlines: [],
                    structuredProposal: {
                        tenure: {
                            conservadorMinas: 'Conservador de Minas de Taltal',
                            registroTipo: 'PROPIEDAD',
                            fojas: '120',
                            numero: '45',
                            anio: 2021,
                            concessionName: CONCESSION_SYNTH,
                            concessionType: 'EXPLOITATION',
                            commune: 'Taltal',
                            region: 'Antofagasta',
                            registeredOwnerName: 'Sociedad Minera Quebrada Sur Ltda.',
                            registeredOwnerTaxId: RUT_SYNTH_COMPANY,
                            cdvIssueDate: cdvDate80d,
                        },
                        cdv: {
                            cdvIssueDate: cdvDate80d,
                            conservadorMinas: 'Conservador de Minas de Taltal',
                            concessions: [
                                {
                                    concessionName: CONCESSION_SYNTH,
                                    concessionType: 'EXPLOITATION',
                                    registeredOwnerName: 'Sociedad Minera Quebrada Sur Ltda.',
                                    sourcePage: 1,
                                },
                            ],
                            gravamenes: [
                                {
                                    kind: 'HIPOTECA',
                                    description: 'Hipoteca minera vigente sobre concesión',
                                    beneficiary: 'Banco Sintético S.A.',
                                    active: true,
                                    sourcePage: 2,
                                },
                            ],
                            utmVertices: [],
                        },
                    },
                },
                tierUsed: 'PRIMARY',
                modelUsed: 'mock-r5',
            }),
            async () =>
                runP1CdvExtractor({
                    pdfBuffer: Buffer.from('%PDF-1.4\n%%EOF'),
                    pages: buildSyntheticPages(`CDV ${CONCESSION_SYNTH} emitido ${cdvDate80d}`),
                    singlePassMedia: [],
                    rawNativeCombined: `CDV ${CONCESSION_SYNTH} emitido ${cdvDate80d}`,
                    tokenizer: p1TokA,
                    ctx: buildSyntheticCtx('cdv_quebrada_sur.pdf'),
                    classification: { confidence: 0.96, engineUsed: 'TEST_STUB' },
                    casMetadata: buildSyntheticCasMetadata('cdv_quebrada_sur.pdf'),
                    pageStats: buildSyntheticPageStats(2),
                })
        );

        check(
            (p1Res.crossCheckFlags || []).some(
                (f) => f.flagCode === 'CDV_AGING_76_90D' && f.severity === 'CRITICAL'
            ),
            'P1 debe emitir CDV_AGING_76_90D (CRITICAL) para CDV de 80 días.'
        );
        check(
            (p1Res.crossCheckFlags || []).some(
                (f) => f.flagCode === 'CDV_ACTIVE_ENCUMBRANCE' && f.severity === 'ATTENTION'
            ),
            'P1 debe emitir CDV_ACTIVE_ENCUMBRANCE ante gravamen vigente.'
        );
        check(
            (p1Res.findings || []).some((f) => f.ruleCode === 'CDV_AGING_76_90D'),
            'P1 findings debe incluir CDV_AGING_76_90D.'
        );
        check(
            (p1Res.findings || []).some((f) => f.ruleCode === 'CDV_ACTIVE_ENCUMBRANCE'),
            'P1 findings debe incluir CDV_ACTIVE_ENCUMBRANCE.'
        );
    } finally {
        p1TokA.destroy();
    }

    // P1 extractor: fecha OCR futura -> descartada y reportada como INVALID_FORMAT (DD-MM-YYYY)
    const p1TokFuture = createEphemeralLegalTokenizer();
    try {
        const p1Future = await withStubbedAiStructured(
            async () => ({
                data: {
                    summaryTitle: `CDV OCR Futuro ${CONCESSION_SYNTH}`,
                    proposedFields: [],
                    additionalFacts: [],
                    extractedDeadlines: [],
                    structuredProposal: {
                        tenure: {
                            conservadorMinas: 'Conservador de Minas de Taltal',
                            registroTipo: 'PROPIEDAD',
                            fojas: '120',
                            numero: '45',
                            anio: 2021,
                            concessionName: CONCESSION_SYNTH,
                            concessionType: 'EXPLOITATION',
                            commune: 'Taltal',
                            region: 'Antofagasta',
                            registeredOwnerName: 'Sociedad Minera Quebrada Sur Ltda.',
                            cdvIssueDate: '2099-05-20',
                        },
                    },
                },
                tierUsed: 'PRIMARY',
                modelUsed: 'mock-r5',
            }),
            async () =>
                runP1CdvExtractor({
                    pdfBuffer: Buffer.from('%PDF-1.4\n%%EOF'),
                    pages: buildSyntheticPages(`CDV ${CONCESSION_SYNTH} fecha OCR errónea 20-05-2099`),
                    singlePassMedia: [],
                    rawNativeCombined: `CDV ${CONCESSION_SYNTH} fecha OCR errónea 20-05-2099`,
                    tokenizer: p1TokFuture,
                    ctx: buildSyntheticCtx('cdv_future_ocr.pdf'),
                    classification: { confidence: 0.9, engineUsed: 'TEST_STUB' },
                    casMetadata: buildSyntheticCasMetadata('cdv_future_ocr.pdf'),
                    pageStats: buildSyntheticPageStats(1),
                })
        );

        checkEqual(p1Future.cdvFreshnessStatus, 'MISSING_DATE', 'CDV con fecha OCR futura no puede ser VALID.');
        checkEqual(p1Future.structuredProposal?.tenure?.cdvIssueDate, undefined, 'Fecha OCR futura debe purgarse de tenure.');
        const futureFinding = (p1Future.findings || []).find((f) => f.ruleCode === 'CDV_MISSING_DATE');
        check(Boolean(futureFinding), 'Fecha OCR futura debe emitir hallazgo CDV_MISSING_DATE.');
        checkEqual(futureFinding!.kind, 'INVALID_FORMAT');
        check(futureFinding!.title.includes('20-05-2099'), 'Título debe formatear fecha futura a DD-MM-YYYY.');
    } finally {
        p1TokFuture.destroy();
    }

    // 4.2 P2 (TGR): Ley 21.649 / Art. 142 tasas, inmunidad COMPROBANTE_TRANSACCION, tolerancia Art. 36 C.T.
    checkEqual(evaluateTgrReducedBenefitFromRate({ tasaAnual: '1/30 UTM', taxYear: 2023 }), true);
    checkEqual(evaluateTgrReducedBenefitFromRate({ tasaAnual: '0,033 UTM', taxYear: 2025 }), true);
    checkEqual(evaluateTgrReducedBenefitFromRate({ tasaAnual: '4/10 UTM', taxYear: 2025 }), false);
    checkEqual(evaluateTgrReducedBenefitFromRate({ tasaAnual: '1/50 UTM', taxYear: 2025 }), false);
    checkEqual(
        evaluateTgrReducedBenefitFromRate({ tasaAnual: '1/10 UTM', taxYear: 2023 }),
        false,
        'Pre-2024: 1/10 UTM era tarifa ordinaria general (NO rebaja).'
    );
    checkEqual(
        evaluateTgrReducedBenefitFromRate({ tasaAnual: '1/10 UTM', taxYear: 2025 }),
        true,
        'Post-Ley 21.649 (>=2024): 1/10 UTM corresponde a tasa rebajada.'
    );

    // Tolerancia Art. 36 C.T. (31-03 sábado o domingo -> lunes hábil siguiente)
    checkEqual(computeEffectiveArt36DueDate('2024-03-31'), '2024-04-01', '31-03-2024 domingo corre a lunes 01-04-2024.');
    checkEqual(computeEffectiveArt36DueDate('2029-03-31'), '2029-04-02', '31-03-2029 sábado corre a lunes 02-04-2029.');
    checkEqual(
        isPaymentLateUnderArt36AndArt149({
            dueDate: '2024-03-31',
            paymentDate: '2024-04-01',
            sancionArt149Clp: 0,
        }),
        false,
        'Pago el primer día hábil siguiente (01-04-2024) con sanción $0 NO es mora (Art. 36 C.T.).'
    );
    checkEqual(
        isPaymentLateUnderArt36AndArt149({
            dueDate: '2024-03-31',
            paymentDate: '2024-04-02',
            sancionArt149Clp: 0,
        }),
        true,
        'Pago posterior al lunes hábil prorrogado SÍ es mora.'
    );

    // Inmunidad COMPROBANTE_TRANSACCION (pie menciona Certificado de Pago + sin ROL/paidYears falsos positivos)
    const rawReceiptText = [
        'COMPROBANTE DE TRANSACCION',
        'Formulario 40 - Patente Minera',
        `Rut - Rol: ${RUT_SYNTH_COMPANY}`,
        'Folio: 88001234',
        'Vencimiento: 31-03-2024',
        'Fecha de Pago: 01-04-2024 10:15:00',
        'Institución Recaudadora: Banco Sintético Chile',
        'Identificador de Transacción: 99001122-33445566',
        'Moneda de Pago: CLP',
        'Total Pagado: $385.000',
        'Este comprobante no constituye Certificado de Pago. Obtenga su Certificado de Pago en www.tgr.cl.',
    ].join('\n');

    checkEqual(detectTgrDocumentSubtype(rawReceiptText), 'COMPROBANTE_TRANSACCION');
    const enrichedReceipt = enrichTgrPatentFromRawText(
        { rolNacionalMinero: RUT_SYNTH_COMPANY },
        rawReceiptText,
        true
    );
    checkEqual(enrichedReceipt.documentSubtype, 'COMPROBANTE_TRANSACCION');
    checkEqual(enrichedReceipt.ownerTaxId, RUT_SYNTH_COMPANY);
    checkEqual(
        enrichedReceipt.rolNacionalMinero,
        undefined,
        'COMPROBANTE_TRANSACCION jamás debe escribir Rut - Rol en rolNacionalMinero.'
    );
    checkEqual(enrichedReceipt.latePaymentWithSurcharge, false, 'Pago 01-04-2024 para vencimiento 31-03-2024 no es mora.');

    const p2Tok = createEphemeralLegalTokenizer();
    try {
        const p2Res = await withStubbedAiStructured(
            async () => ({
                data: {
                    summaryTitle: 'Comprobante Transacción TGR 2024',
                    proposedFields: [],
                    additionalFacts: [],
                    extractedDeadlines: [],
                    structuredProposal: {
                        tgrPatent: {
                            documentSubtype: 'COMPROBANTE_TRANSACCION',
                            ownerTaxId: RUT_SYNTH_COMPANY,
                            folioNumber: '88001234',
                            dueDate: '2024-03-31',
                            paymentDate: '2024-04-01',
                            totalPagadoClp: 385000,
                            bankInstitution: 'Banco Sintético Chile',
                            transactionId: '99001122-33445566',
                            latestPaidYear: 2024,
                            paidYears: [2024],
                        },
                    },
                },
                tierUsed: 'PRIMARY',
                modelUsed: 'mock-r5',
            }),
            async () =>
                runP2TgrDualExtractor({
                    pdfBuffer: Buffer.from('%PDF-1.4\n%%EOF'),
                    pages: buildSyntheticPages(rawReceiptText),
                    singlePassMedia: [],
                    rawNativeCombined: rawReceiptText,
                    tokenizer: p2Tok,
                    ctx: buildSyntheticCtx('comprobante_tgr_2024.pdf', {
                        slotHint: 'COMPROBANTE_TRANSACCION',
                    }),
                    classification: { confidence: 0.95, engineUsed: 'TEST_STUB' },
                    casMetadata: buildSyntheticCasMetadata('comprobante_tgr_2024.pdf'),
                    pageStats: buildSyntheticPageStats(1),
                })
        );

        const p2RuleCodes = (p2Res.findings || []).map((f) => f.ruleCode);
        check(
            !p2RuleCodes.includes('ROL_NACIONAL_MINERO_MISSING'),
            'COMPROBANTE_TRANSACCION es inmune a ROL_NACIONAL_MINERO_MISSING (campo exclusivo de Certificado).'
        );
        check(
            !p2RuleCodes.includes('TGR_FOLIO_MISSING') && !p2RuleCodes.includes('TGR_PAID_YEARS_MISSING'),
            'COMPROBANTE_TRANSACCION no debe emitir faltantes exclusivos de CERTIFICADO_PAGO.'
        );
        check(
            !p2RuleCodes.includes('TGR_LATE_PAYMENT_SURCHARGE'),
            'Pago 01-04-2024 bajo tolerancia Art. 36 C.T. no debe emitir TGR_LATE_PAYMENT_SURCHARGE.'
        );
    } finally {
        p2Tok.destroy();
    }

    // 4.3 P3 + Renovación Manual "RENOVAR" + Contratos Zod + PURCHASE_SALE
    const renewableAlertEval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_SYNTH,
        tenantId: TENANT_SYNTH,
        nowMs: fixedNowMs,
        projectData: {
            projectName: CONCESSION_SYNTH,
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: {
                resolutionNumber: 'Res. Ex. 901/2025',
                resolutionDate: '2025-02-07',
                expiryDate: '2028-02-07',
                authorizedMonthlyTpm: 880,
                closurePlanResolution: 'Res. Ex. 901/2025',
                closurePlanExpiryDate: '2028-02-07',
                closurePlanType: 'SIMPLIFIED',
            },
        },
        tenures: [
            {
                id: 'ten_renewable_r5',
                data: {
                    concessionName: CONCESSION_SYNTH,
                    rolNacionalMinero: ROL_SYNTH_1,
                    cdvIssueDate: '2026-05-15',
                    patenteTgrPaidYear: 2026,
                    tgrPatentCasSha256: SHA_SYNTH_1,
                    exploitationTitleType: 'LEASE',
                    thirdPartyContract: {
                        contractType: 'LEASE',
                        grantorName: 'Sociedad Minera Quebrada Sur Ltda.',
                        grantorTaxId: RUT_SYNTH_COMPANY,
                        startDate: '2025-01-15',
                        endDate: '2026-01-15',
                        renewable: true,
                        isIndefinite: false,
                        patentPayerParty: 'OPERATOR',
                    },
                },
            },
        ],
    });

    const renewalAlert = renewableAlertEval.alerts.find(
        (a) => a.ruleCode === 'RENEWAL_VERIFICATION_REQUIRED'
    );
    check(Boolean(renewalAlert), 'Contrato renovable vencido debe emitir RENEWAL_VERIFICATION_REQUIRED.');
    checkEqual(renewalAlert!.severity, 'ATTENTION', 'RENEWAL_VERIFICATION_REQUIRED debe ser ATTENTION.');
    checkEqual(renewalAlert!.blocking, false, 'RENEWAL_VERIFICATION_REQUIRED NO debe bloquear operación.');
    checkEqual(renewalAlert!.blockingOperation, false);
    check(
        renewalAlert!.title.includes('15-01-2026') && renewalAlert!.title.includes('"RENOVAR"'),
        `Alerta de renovación debe mostrar fecha DD-MM-YYYY e indicar "RENOVAR" (recibido: ${renewalAlert!.title}).`
    );
    check(
        !renewableAlertEval.alerts.some((a) => a.ruleCode === 'THIRD_PARTY_TITLE_EXPIRED'),
        'Contrato renovable vencido NO debe emitir THIRD_PARTY_TITLE_EXPIRED bloqueante.'
    );

    // P3 extractor también debe emitir RENEWAL_VERIFICATION_REQUIRED (y PURCHASE_SALE exime vigencia)
    const p3Tok = createEphemeralLegalTokenizer();
    try {
        const p3Renewable = await withStubbedAiStructured(
            async () => ({
                data: {
                    summaryTitle: `Contrato Arriendo Renovable ${CONCESSION_SYNTH}`,
                    contractType: 'LEASE',
                    grantorName: 'Sociedad Minera Quebrada Sur Ltda.',
                    grantorTaxId: RUT_SYNTH_COMPANY,
                    startDate: '2025-01-15',
                    endDate: '2026-01-15',
                    isIndefinite: false,
                    renewable: true,
                    relativeTermRule: '1 año renovable tácitamente por períodos iguales',
                    notaryOrRegistryRef: 'Notaría Sintética Taltal',
                    patentPayerParty: 'OPERATOR',
                    criticalFacts: [],
                    privateEconomicFacts: [],
                    extractedDeadlines: [],
                },
                tierUsed: 'PRIMARY',
                modelUsed: 'mock-r5',
            }),
            async () =>
                runP3ThirdPartyExtractor({
                    pdfBuffer: Buffer.from('%PDF-1.4\n%%EOF'),
                    pages: buildSyntheticPages(`Contrato de arriendo renovable ${CONCESSION_SYNTH}`),
                    singlePassMedia: [],
                    rawNativeCombined: `Contrato de arriendo renovable ${CONCESSION_SYNTH}`,
                    tokenizer: p3Tok,
                    ctx: buildSyntheticCtx('arriendo_renovable_quebrada_sur.pdf'),
                    classification: { confidence: 0.94, engineUsed: 'TEST_STUB' },
                    casMetadata: buildSyntheticCasMetadata('arriendo_renovable_quebrada_sur.pdf'),
                    pageStats: buildSyntheticPageStats(1),
                })
        );

        const p3RenewalFinding = (p3Renewable.findings || []).find(
            (f) => f.ruleCode === 'RENEWAL_VERIFICATION_REQUIRED'
        );
        check(Boolean(p3RenewalFinding), 'P3 debe emitir finding RENEWAL_VERIFICATION_REQUIRED.');
        checkEqual(p3RenewalFinding!.severity, 'ATTENTION');
        checkEqual(p3RenewalFinding!.blockingOperation, false);
        check(p3RenewalFinding!.title.includes('15-01-2026') && p3RenewalFinding!.title.includes('"RENOVAR"'));
        check(!(p3Renewable.findings || []).some((f) => f.ruleCode === 'THIRD_PARTY_TITLE_EXPIRED'));
    } finally {
        p3Tok.destroy();
    }

    // Schemas Zod: ConfirmThirdPartyRenewalPayloadSchema y StepUpActionTypeSchema
    const validRenewalPayload = ConfirmThirdPartyRenewalPayloadSchema.safeParse({
        newEndDate: '2027-01-15',
        renewalNote: 'Continuidad confirmada por acta interna',
        confirmationKeyword: 'RENOVAR',
        stepUpProof: 'stepup_proof_synth_0123456789abcdef',
    });
    checkEqual(
        validRenewalPayload.success,
        true,
        'ConfirmThirdPartyRenewalPayloadSchema debe aceptar confirmationKeyword: "RENOVAR".'
    );

    const rejectedActualizarPayload = ConfirmThirdPartyRenewalPayloadSchema.safeParse({
        newEndDate: '2027-01-15',
        confirmationKeyword: 'ACTUALIZAR',
        stepUpProof: 'stepup_proof_synth_0123456789abcdef',
    });
    checkEqual(
        rejectedActualizarPayload.success,
        false,
        'ConfirmThirdPartyRenewalPayloadSchema DEBE rechazar confirmationKeyword: "ACTUALIZAR".'
    );

    checkEqual(StepUpActionTypeSchema.safeParse('THIRD_PARTY_RENEWAL_CONFIRM').success, true);
    checkEqual(StepUpActionTypeSchema.safeParse('TEMPORAL_CONFLICT_RESOLVE').success, true);

    // PURCHASE_SALE exime vigencia temporal y cláusula de pago de patente
    const purchaseSaleEval = evaluateProjectComplianceAlerts({
        projectId: PROJECT_SYNTH,
        tenantId: TENANT_SYNTH,
        nowMs: fixedNowMs,
        projectData: {
            projectName: CONCESSION_SYNTH,
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: {
                resolutionNumber: 'Res. Ex. 901/2025',
                resolutionDate: '2025-02-07',
                expiryDate: '2028-02-07',
                authorizedMonthlyTpm: 880,
                closurePlanResolution: 'Res. Ex. 901/2025',
                closurePlanExpiryDate: '2028-02-07',
                closurePlanType: 'SIMPLIFIED',
            },
        },
        tenures: [
            {
                id: 'ten_purchase_sale_r5',
                data: {
                    concessionName: CONCESSION_SYNTH,
                    rolNacionalMinero: ROL_SYNTH_1,
                    cdvIssueDate: '2026-05-15',
                    patenteTgrPaidYear: 2026,
                    tgrPatentCasSha256: SHA_SYNTH_1,
                    exploitationTitleType: 'PURCHASE_SALE',
                    thirdPartyContract: {
                        contractType: 'PURCHASE_SALE',
                        grantorName: 'Sociedad Minera Quebrada Sur Ltda.',
                        grantorTaxId: RUT_SYNTH_COMPANY,
                        startDate: '2024-03-10',
                        endDate: '2024-03-10',
                        isIndefinite: false,
                        patentPayerParty: 'UNSPECIFIED',
                    },
                },
            },
        ],
    });
    check(
        !purchaseSaleEval.alerts.some((a) => a.ruleCode === 'THIRD_PARTY_TITLE_EXPIRED'),
        'PURCHASE_SALE debe eximir vigencia temporal (nunca THIRD_PARTY_TITLE_EXPIRED).'
    );
    check(
        !purchaseSaleEval.alerts.some((a) => a.ruleCode === 'MISSING_PATENT_PAYER_CLAUSE'),
        'PURCHASE_SALE debe eximir MISSING_PATENT_PAYER_CLAUSE.'
    );

    const p3PurchaseTok = createEphemeralLegalTokenizer();
    try {
        const p3Sale = await withStubbedAiStructured(
            async () => ({
                data: {
                    summaryTitle: `Compraventa ${CONCESSION_SYNTH}`,
                    contractType: 'PURCHASE_SALE',
                    grantorName: 'Sociedad Minera Quebrada Sur Ltda.',
                    grantorTaxId: RUT_SYNTH_COMPANY,
                    startDate: '2024-03-10',
                    isIndefinite: false,
                    notaryOrRegistryRef: 'Notaría Sintética Taltal',
                    patentPayerParty: 'UNSPECIFIED',
                    criticalFacts: [],
                    privateEconomicFacts: [],
                    extractedDeadlines: [],
                },
                tierUsed: 'PRIMARY',
                modelUsed: 'mock-r5',
            }),
            async () =>
                runP3ThirdPartyExtractor({
                    pdfBuffer: Buffer.from('%PDF-1.4\n%%EOF'),
                    pages: buildSyntheticPages(`Escritura de compraventa definitiva ${CONCESSION_SYNTH}`),
                    singlePassMedia: [],
                    rawNativeCombined: `Escritura de compraventa definitiva ${CONCESSION_SYNTH}`,
                    tokenizer: p3PurchaseTok,
                    ctx: buildSyntheticCtx('compraventa_quebrada_sur.pdf'),
                    classification: { confidence: 0.96, engineUsed: 'TEST_STUB' },
                    casMetadata: buildSyntheticCasMetadata('compraventa_quebrada_sur.pdf'),
                    pageStats: buildSyntheticPageStats(1),
                })
        );
        check(
            !(p3Sale.findings || []).some((f) => f.ruleCode === 'THIRD_PARTY_EXPIRY_MISSING'),
            'PURCHASE_SALE en P3 no debe exigir endDate (exime THIRD_PARTY_EXPIRY_MISSING).'
        );
        check(
            !(p3Sale.findings || []).some((f) => f.ruleCode === 'MISSING_PATENT_PAYER_CLAUSE'),
            'PURCHASE_SALE en P3 exime MISSING_PATENT_PAYER_CLAUSE.'
        );
    } finally {
        p3PurchaseTok.destroy();
    }

    // 4.4 VerbatimFieldVerifier: 0-token short-circuit en MATCH exacto, fechas derivadas y numerales en palabras
    let modelCalls = 0;
    const verifier = new VerbatimFieldVerifier({
        tenantId: TENANT_SYNTH,
        modelInvoker: async () => {
            modelCalls += 1;
            throw new Error('NO_DEBE_INVOCAR_LLM_EN_CORTOCIRCUITO_DETERMINISTA');
        },
    });

    // a) Cortocircuito 0-tokens en MATCH exacto con confianza baja (< 0.80)
    const exactMatchRes = await verifier.verifyField({
        fieldPath: 'tenure.rolNacionalMinero',
        label: 'Rol Nacional Minero',
        value: ROL_SYNTH_1,
        verbatimExcerpt: `La concesión ${CONCESSION_SYNTH} figura bajo Rol Nacional Minero ${ROL_SYNTH_1}.`,
        confidence: 0.45,
    });
    checkEqual(exactMatchRes.verdict, 'CONFIRMED');
    checkEqual(exactMatchRes.modelCalled, false, 'MATCH exacto debe hacer cortocircuito 0-tokens.');
    checkEqual(exactMatchRes.deterministicCheck?.status, 'MATCH');
    checkEqual(modelCalls, 0);

    // b) Validación determinista de fecha derivada (resolución + "tres años")
    const derivedDateRes = await verifier.verifyField({
        fieldPath: 'sernageomin.expiryDate',
        label: 'Fecha de vencimiento',
        value: '2026-02-07',
        verbatimExcerpt:
            'Resolución Exenta dictada el 7 de febrero de 2023 que aprueba proyecto con una vigencia de tres años.',
        confidence: 0.5,
    });
    checkEqual(derivedDateRes.verdict, 'CONFIRMED');
    checkEqual(derivedDateRes.modelCalled, false, 'Fecha derivada determinista debe hacer cortocircuito 0-tokens.');
    checkEqual(derivedDateRes.deterministicCheck?.status, 'MATCH');
    checkEqual(derivedDateRes.deterministicCheck?.reasonCode, 'EXPIRY_DATE_DERIVED_FROM_EXCERPT');
    checkEqual(modelCalls, 0);

    // c) Validación determinista de numerales en palabras ("tres años")
    const wordNumeralCheck = runDeterministicExcerptCheck(
        {
            fieldPath: 'instrumentDigest.usefulLifeYears',
            label: 'Vida útil',
            value: '3',
            verbatimExcerpt: 'La vida útil estimada de la faena minera es de tres años corridos.',
            confidence: 0.4,
        },
        'usefulLifeYears'
    );
    checkEqual(wordNumeralCheck.status, 'MATCH');
    checkEqual(wordNumeralCheck.reasonCode, 'USEFUL_LIFE_CONFIRMED_IN_EXCERPT');

    const wordNumeralVerify = await verifier.verifyField({
        fieldPath: 'instrumentDigest.usefulLifeYears',
        label: 'Vida útil',
        value: '3',
        verbatimExcerpt: 'La vida útil estimada de la faena minera es de tres años corridos.',
        confidence: 0.4,
    });
    checkEqual(wordNumeralVerify.verdict, 'CONFIRMED');
    checkEqual(wordNumeralVerify.modelCalled, false);
    checkEqual(modelCalls, 0);

    // 4.5 geo-hints.ts: ignora citas legales DS 594 (3.000 m.s.n.m.) y parsea coordenadas DMS chilenas
    const ds594OnlyText =
        'En cumplimiento del D.S. N° 594 sobre hipobaria intermitente crónica aplicable sobre los 3.000 m.s.n.m. y extrema altitud sobre 5.500 m.s.n.m., el titular deberá evaluar protocolos MINSAL.';
    checkEqual(
        extractElevationMetersFromText(ds594OnlyText),
        undefined,
        'Cita legal DS 594 ("3.000 m.s.n.m.") NO debe extraerse como altitud real de faena.'
    );

    const ds594PlusRealCota = `${ds594OnlyText} La cota media efectiva de ${CONCESSION_SYNTH} es de 1.420 m.s.n.m.`;
    checkEqual(
        extractElevationMetersFromText(ds594PlusRealCota),
        1420,
        'Debe ignorar el umbral DS 594 (3.000 m.s.n.m.) y rescatar la cota real de la faena (1.420 m.s.n.m.).'
    );

    const dmsW = parseChileanDmsPair(`23°39'03" S, 70°23'51" W`);
    check(Boolean(dmsW), 'Debe parsear coordenadas DMS chilenas con W.');
    check(Math.abs(dmsW!.lat - -23.650833) < 0.00001, `Latitud DMS inesperada: ${dmsW!.lat}`);
    check(Math.abs(dmsW!.lng - -70.3975) < 0.00001, `Longitud DMS inesperada: ${dmsW!.lng}`);

    const dmsO = parseChileanDmsPair(`27º21'54" S, 70º19'56" O`);
    check(Boolean(dmsO), 'Debe parsear coordenadas DMS chilenas con hemisferio español O (Oeste).');
    check(dmsO!.lat < -27 && dmsO!.lat > -28);
    check(dmsO!.lng < -70 && dmsO!.lng > -71);

    const hydratedGeo = rehydrateAndSanitizeLocationHints({
        gpsCoordinate: `23°39'03" S, 70°23'51" W`,
        commune: 'Taltal',
    });
    check(Boolean(hydratedGeo), 'rehydrateAndSanitizeLocationHints debe aceptar DMS.');
    checkEqual(hydratedGeo!.datum, 'WGS84');
    check(Math.abs(hydratedGeo!.lat - -23.650833) < 0.00001);
    check(Math.abs(hydratedGeo!.lng - -70.3975) < 0.00001);

    console.log('[PASS 4/4] R3+R4 P1 CDV, P2 TGR Ley 21.649/Art. 36, P3 RENOVAR/PURCHASE_SALE, Verbatim 0-tokens y geo-hints DMS');
}

async function main(): Promise<void> {
    console.log('=== CERTIFICACIÓN INTEGRAL FORENSE v8 (OLAS R1–R4) — 100% SINTÉTICA ===');
    await testR1TemporalityAndCanonicalization();
    await testR1PrivacyAndAirlock();
    await testR2PdfSpillMediaAndCas();
    await testR3R4LegalRigorRenewalAndVerifiers();
    console.log(`✅ CERTIFICACIÓN R1–R4 COMPLETA: 4 suites, ${totalAssertions} assertions PASS (0 PII real).`);
}

main().catch((err) => {
    console.error('❌ FALLO EN CERTIFICACIÓN R1–R4:', err);
    process.exit(1);
});
