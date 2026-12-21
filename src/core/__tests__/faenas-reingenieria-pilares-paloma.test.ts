import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Duplex } from 'node:stream';
import express from 'express';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { z } from 'zod';
import { auth, db } from '../../config/firebase';
import b2bProjectsRouter from '../../api/b2b-projects.controller';
import { DynamicContractDigestSchema } from '../../contracts/mining-projects.contracts';
import {
    addYearsPreservingLeap,
    deriveInstrumentExpiryDate,
    parseChileanDateToIso,
    parseChileanDecimalNumber,
} from '../mining/ChileanLegalDateParser';
import {
    applyClarificationResolutions,
    evaluateProjectComplianceAlerts,
    MiningComplianceAlertsEngine,
    reconcileProjectAlerts,
} from '../mining/MiningComplianceAlertsEngine';
import {
    detectTgrDocumentSubtype,
    enrichTgrPatentFromRawText,
} from '../mining/pillars/p2-tgr';
import { runP3ThirdPartyExtractor } from '../mining/pillars/p3-third-party';
import { createEphemeralLegalTokenizer } from '../privacy/ConfidentialityAirlockService';
import { ResilientAIClient } from '../resilient-ai-client';
import {
    inspectPdfCandidateVisualPages,
    PdfVisualHarvester,
} from '../media/PdfVisualHarvester';
import { CasStorageService } from '../media/CasStorageService';
import {
    computeUtmPolygonCentroid,
    extractAllChileanUtmCandidates,
    parseChileanUtmString,
    utmToWgs84WithDatum,
} from '../geo/wgs84UtmProjection';
import {
    GEO_CACHE_SCHEMA_VERSION,
    SiteGeoIntelligenceService,
} from '../geo/SiteGeoIntelligenceService';
import {
    ENV_CACHE_SCHEMA_VERSION,
    evaluateMiningOperationalGates,
} from '../geo/SiteEnvironmentalOperationsService';
import { MediaDigestorServer } from '../media/MediaDigestorServer';
import { computeEffectivePageTexts } from '../media/PdfPageExtractor';
import { consolidateProjectStatePure } from '../mining/ProjectConsolidationEngine';
import {
    PILLAR_AGENT_REGISTRY,
    normalizePillarId,
    resolvePillarAgentByCategory,
} from '../mining/pillars/registry';
import {
    BuyerContractAdaptiveAiSchema,
    EnamiDocumentAiSchema,
} from '../mining/pillars/schemas';
import {
    filterPublicFactsForOperations,
    isPrivateEconomicFact,
} from '../mining/pillars/privacy';

const REPO_ROOT = path.resolve(__dirname, '../../..');

// ---------------------------------------------------------------------------
// Helpers deterministas en memoria (Firestore mock + Express dispatcher + geo)
// ---------------------------------------------------------------------------

function haversineMeters(
    a: { lat: number; lng: number },
    b: { lat: number; lng: number }
): number {
    const R = 6371000;
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const sinHalfLat = Math.sin(dLat / 2);
    const sinHalfLng = Math.sin(dLng / 2);
    const h =
        sinHalfLat * sinHalfLat +
        Math.cos(lat1) * Math.cos(lat2) * sinHalfLng * sinHalfLng;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function createInMemoryFirestore() {
    const store = new Map<string, Map<string, Record<string, any>>>();

    const getCol = (colPath: string) => {
        let m = store.get(colPath);
        if (!m) {
            m = new Map();
            store.set(colPath, m);
        }
        return m;
    };

    const makeDocRef = (colPath: string, docId: string): any => ({
        id: docId,
        path: `${colPath}/${docId}`,
        async get() {
            const stored = getCol(colPath).get(docId);
            return {
                id: docId,
                exists: stored !== undefined,
                data: () => (stored !== undefined ? JSON.parse(JSON.stringify(stored)) : undefined),
            };
        },
        async set(payload: Record<string, any>, opts?: { merge?: boolean }) {
            const prev = opts?.merge ? { ...(getCol(colPath).get(docId) || {}) } : {};
            getCol(colPath).set(docId, JSON.parse(JSON.stringify({ ...prev, ...payload })));
        },
        async update(patch: Record<string, any>) {
            const prev = getCol(colPath).get(docId) || {};
            getCol(colPath).set(docId, JSON.parse(JSON.stringify({ ...prev, ...patch })));
        },
        async delete() {
            getCol(colPath).delete(docId);
        },
        collection(subName: string) {
            return makeColRef(`${colPath}/${docId}/${subName}`);
        },
    });

    const makeColRef = (colPath: string): any => {
        let autoSeq = 1;
        return {
            doc(docId?: string) {
                const id = docId || `auto_${autoSeq++}`;
                return makeDocRef(colPath, id);
            },
            where(field: string, op: string, value: unknown) {
                return {
                    limit() {
                        return this;
                    },
                    async get() {
                        const docs: any[] = [];
                        for (const [id, data] of getCol(colPath).entries()) {
                            if (op === '==' ? data[field] === value : true) {
                                docs.push({
                                    id,
                                    ref: makeDocRef(colPath, id),
                                    exists: true,
                                    data: () => JSON.parse(JSON.stringify(data)),
                                });
                            }
                        }
                        return { empty: docs.length === 0, size: docs.length, docs };
                    },
                };
            },
            limit() {
                return this;
            },
            async get() {
                const docs: any[] = [];
                for (const [id, data] of getCol(colPath).entries()) {
                    docs.push({
                        id,
                        ref: makeDocRef(colPath, id),
                        exists: true,
                        data: () => JSON.parse(JSON.stringify(data)),
                    });
                }
                return { empty: docs.length === 0, size: docs.length, docs };
            },
        };
    };

    return {
        store,
        getCol,
        collection: (name: string) => makeColRef(name),
    };
}

class InMemorySocket extends Duplex {
    public remoteAddress = '127.0.0.1';
    public destroyed = false;
    public writable = true;
    public readable = true;
    _read(): void {}
    _write(_chunk: any, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
        cb();
    }
    setTimeout(): this {
        return this;
    }
    setNoDelay(): this {
        return this;
    }
    setKeepAlive(): this {
        return this;
    }
    cork(): void {}
    uncork(): void {}
}

function createInProcessDispatcher(app: express.Express) {
    return async function dispatch(
        urlPath: string,
        init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
    ): Promise<{ status: number; json: any; text: string }> {
        const socket = new InMemorySocket();
        const req = new http.IncomingMessage(socket as any);
        req.method = (init.method || 'GET').toUpperCase();
        req.url = urlPath;
        req.headers = {};
        for (const [k, v] of Object.entries(init.headers || {})) {
            req.headers[k.toLowerCase()] = v;
        }
        const rawBody =
            init.body !== undefined
                ? typeof init.body === 'string'
                    ? init.body
                    : JSON.stringify(init.body)
                : '';
        const bodyBuf = Buffer.from(rawBody, 'utf8');
        if (bodyBuf.length > 0 && !req.headers['content-length']) {
            req.headers['content-length'] = String(bodyBuf.length);
        }
        if (bodyBuf.length > 0 && !req.headers['content-type']) {
            req.headers['content-type'] = 'application/json';
        }

        const res = new http.ServerResponse(req);
        res.assignSocket(socket as any);
        const chunks: Buffer[] = [];
        const origWrite = res.write.bind(res);
        const origEnd = res.end.bind(res);

        return new Promise((resolve, reject) => {
            res.write = ((chunk: any, ...rest: any[]) => {
                if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
                return origWrite(chunk, ...rest);
            }) as any;
            res.end = ((chunk?: any, ...rest: any[]) => {
                if (chunk && typeof chunk !== 'function') {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
                }
                const r = origEnd(chunk, ...rest);
                const text = Buffer.concat(chunks).toString('utf8');
                let json: any = null;
                try {
                    json = text ? JSON.parse(text) : null;
                } catch {
                    json = null;
                }
                resolve({ status: res.statusCode, json, text });
                return r;
            }) as any;

            (app as any).handle(req, res, (err: any) => {
                if (err) reject(err);
            });
            if (bodyBuf.length > 0) {
                req.push(bodyBuf);
            }
            req.push(null);
        });
    };
}

// ---------------------------------------------------------------------------
// Compuerta 1: PEC vencido Paloma + bloqueo de bypass en aclaraciones
// ---------------------------------------------------------------------------
async function testCompuerta1PecVencidoYBloqueoBypass(): Promise<void> {
    const derived = deriveInstrumentExpiryDate({
        resolutionDate: '2023-02-07',
        usefulLifeYears: 3,
        explicitExpiryDate: null,
    });
    assert.equal(derived.expiryDate, '2026-02-07');
    assert.equal(derived.expiryBasis, 'COMPUTED_FROM_USEFUL_LIFE');

    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0); // 2026-12-16 (> 2026-02-07)
    const todayUtcMs = Date.UTC(2026, 11, 16);

    const evalRes = evaluateProjectComplianceAlerts({
        projectId: 'paloma-pec-expired',
        tenantId: 'acc-paloma',
        nowMs,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: {
                resolutionNumber: 'RES-EX-120-2023',
                resolutionDate: '2023-02-07',
                usefulLifeYears: 3,
                expiryDate: null,
            },
        },
        tenures: [
            {
                id: 'ten-paloma-1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: '2026-12-01',
                    tgrPatentCasSha256: 'a'.repeat(64),
                    tgrPatentPaidYears: [2026],
                    rolNacionalMinero: '0220174689',
                    surfaceHa: 52,
                },
            },
        ],
    });

    const expiredAlert = evalRes.alerts.find((a) => a.ruleCode === 'INSTRUMENT_EXPIRED');
    assert.ok(expiredAlert, 'Debe emitir INSTRUMENT_EXPIRED para PEC vencido el 2026-02-07');
    assert.equal(expiredAlert.blocking, true);
    assert.equal(expiredAlert.dueDate, '2026-02-07');
    assert.equal(evalRes.alertsSummary.operationalEligibility, 'BLOCKED_LEGAL');
    assert.notEqual(evalRes.alertsSummary.operationalEligibility, 'ELIGIBLE');

    // Bloqueo de bypass: RESOLVED_BY_DOC sin verifiedEffectiveExpiryDate > today NO apaga INSTRUMENT_EXPIRED
    const bypassAttemptNoDate = applyClarificationResolutions(
        evalRes.alerts,
        [
            {
                docId: 'clar-bypass-null',
                linkedAlertCode: 'INSTRUMENT_EXPIRED',
                resolutionStatus: 'RESOLVED_BY_DOC',
                verifiedEffectiveExpiryDate: null,
                filename: 'escrito_sin_fecha.pdf',
            },
        ],
        todayUtcMs
    );
    assert.equal(bypassAttemptNoDate.resolvedAlertIds.length, 0);
    assert.ok(
        bypassAttemptNoDate.activeAlerts.some((a) => a.ruleCode === 'INSTRUMENT_EXPIRED'),
        'RESOLVED_BY_DOC sin verifiedEffectiveExpiryDate no debe apagar INSTRUMENT_EXPIRED'
    );

    const bypassAttemptPastDate = applyClarificationResolutions(
        evalRes.alerts,
        [
            {
                docId: 'clar-bypass-past',
                linkedAlertCode: 'INSTRUMENT_EXPIRED',
                resolutionStatus: 'RESOLVED_BY_DOC',
                verifiedEffectiveExpiryDate: '2026-02-07',
                filename: 'resolucion_vencida.pdf',
            },
        ],
        todayUtcMs
    );
    assert.equal(bypassAttemptPastDate.resolvedAlertIds.length, 0);
    assert.ok(
        bypassAttemptPastDate.activeAlerts.some((a) => a.ruleCode === 'INSTRUMENT_EXPIRED'),
        'RESOLVED_BY_DOC con verifiedEffectiveExpiryDate <= today no debe apagar INSTRUMENT_EXPIRED'
    );

    // Reconciliador en Firestore en memoria confirma bloqueo + persistencia BLOCKED_LEGAL
    const memDb = createInMemoryFirestore();
    await memDb.collection('project_profiles').doc('paloma-pec-expired').set({
        tenantId: 'acc-paloma',
        operationalStatus: 'ACTIVE',
        regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
        sernageomin: {
            resolutionNumber: 'RES-EX-120-2023',
            resolutionDate: '2023-02-07',
            usefulLifeYears: 3,
            expiryDate: null,
        },
        clarificationDocuments: [
            {
                docId: 'clar-bypass-attempt',
                linkedAlertCode: 'INSTRUMENT_EXPIRED',
                resolutionStatus: 'RESOLVED_BY_DOC',
                verifiedEffectiveExpiryDate: null,
            },
        ],
    });
    await memDb
        .collection('project_profiles')
        .doc('paloma-pec-expired')
        .collection('mining_tenures')
        .doc('ten-1')
        .set({
            concessionType: 'EXPLOITATION',
            exploitationTitleType: 'OWNED',
            cdvIssueDate: '2026-12-01',
            tgrPatentCasSha256: 'a'.repeat(64),
            tgrPatentPaidYears: [2026],
            rolNacionalMinero: '0220174689',
            surfaceHa: 52,
        });

    const reconciled = await reconcileProjectAlerts(
        memDb,
        'acc-paloma',
        'paloma-pec-expired',
        nowMs
    );
    assert.ok(
        reconciled.activeAlerts.some((a) => a.ruleCode === 'INSTRUMENT_EXPIRED' && a.blocking === true)
    );
    assert.equal(reconciled.alertsSummary.operationalEligibility, 'BLOCKED_LEGAL');

    // Con verifiedEffectiveExpiryDate > today sí resuelve
    const validResolution = applyClarificationResolutions(
        evalRes.alerts,
        [
            {
                docId: 'clar-valid-extension',
                linkedAlertCode: 'INSTRUMENT_EXPIRED',
                resolutionStatus: 'RESOLVED_BY_DOC',
                verifiedEffectiveExpiryDate: '2028-02-07',
                filename: 'resolucion_ampliacion_2028.pdf',
            },
        ],
        todayUtcMs
    );
    assert.ok(validResolution.resolvedAlertIds.includes(expiredAlert.alertId));
    assert.equal(
        validResolution.activeAlerts.some((a) => a.ruleCode === 'INSTRUMENT_EXPIRED'),
        false
    );
}

// ---------------------------------------------------------------------------
// Compuerta 2: Aislamiento P3 Opción/Arriendo 2022 vs P1 CDV SLM
// ---------------------------------------------------------------------------
async function testCompuerta2AislamientoP3VsP1CdvSlm(): Promise<void> {
    const origGenerateStructured = ResilientAIClient.generateStructured;
    const tokenizer = createEphemeralLegalTokenizer();

    try {
        (ResilientAIClient as any).generateStructured = async () => ({
            data: {
                summaryTitle: 'Contrato de Arriendo y Opción Minera 2022',
                executiveSummary:
                    'Arriendo con opción otorgado por personas naturales sobre pertenencia Paloma 2.',
                contractType: 'LEASE',
                grantorName: 'Carlos Antonio Ocayo Ortiz',
                grantorTaxId: '10.123.456-7',
                operatorName: 'Minera Operadora SpA',
                operatorTaxId: '76.111.222-3',
                startDate: '2022-05-10',
                endDate: '2027-05-10',
                isIndefinite: false,
                hipotecasInscribed: false,
                hasCommercialFacultyEnami: true,
                patentPayerParty: 'OPERATOR',
                criticalFacts: [],
                privateEconomicFacts: [],
                extractedDeadlines: [],
                locationHints: {},
            },
        });

        // Aunque el proyecto tenga en P1 una SLM como titular CDV, P3 NO contamina grantorName
        const p3Result = await runP3ThirdPartyExtractor({
            pdfBuffer: Buffer.from('%PDF-1.4\n', 'utf8'),
            pages: [
                {
                    pageIndex: 0,
                    pageNumber: 1,
                    text: 'ESCRITURA PUBLICA DE ARRIENDO MINERO otorgado por Carlos Antonio Ocayo Ortiz a Minera Operadora SpA.',
                    charCount: 103,
                    isScannedCandidate: false,
                },
            ],
            singlePassMedia: [],
            rawNativeCombined:
                'ESCRITURA PUBLICA DE ARRIENDO MINERO otorgado por Carlos Antonio Ocayo Ortiz a Minera Operadora SpA.',
            tokenizer,
            ctx: {
                tenantId: 'acc-paloma',
                projectId: 'proj-paloma-p3',
                documentCategory: 'CONTRATO_TERCERO',
                project: {
                    tenures: [
                        {
                            registeredOwnerName:
                                'SOCIEDAD LEGAL MINERA PALOMA DOS PRIMERA DE SIERRA VALENZUELA',
                        },
                    ],
                },
            } as any,
            classification: { confidence: 0.99, engineUsed: 'DETERMINISTIC' },
            casMetadata: {
                sha256: 'c'.repeat(64),
                originalBytes: 1024,
                optimizedBytes: 512,
                savingsPct: 50,
            } as any,
            pageStats: { totalPages: 1, nativeTextPages: 1, scannedPagesRendered: 0, tokenizedPiiCount: 0 },
        });

        const extractedGrantor = p3Result.structuredProposal?.thirdPartyContract?.grantorName;
        assert.equal(extractedGrantor, 'Carlos Antonio Ocayo Ortiz');
        assert.equal(/SOCIEDAD LEGAL MINERA|\bSLM\b/i.test(String(extractedGrantor || '')), false);
    } finally {
        (ResilientAIClient as any).generateStructured = origGenerateStructured;
    }

    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
    const evalRes = MiningComplianceAlertsEngine.evaluateProjectComplianceAlerts({
        projectId: 'proj-paloma-p3',
        tenantId: 'acc-paloma',
        nowMs,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31' },
        },
        tenures: [
            {
                id: 'ten-paloma-dos',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'LEASE',
                    concessionName: 'PALOMA DOS 1 AL 14',
                    cdvCasSha256: 'a'.repeat(64),
                    cdvIssueDate: '2026-12-01',
                    registeredOwnerName:
                        'SOCIEDAD LEGAL MINERA PALOMA DOS PRIMERA DE SIERRA VALENZUELA',
                    tgrPatentCasSha256: 'b'.repeat(64),
                    tgrPatentPaidYears: [2026],
                    rolNacionalMinero: '0220174689',
                    surfaceHa: 52,
                    thirdPartyContract: {
                        contractType: 'LEASE',
                        grantorName: 'Carlos Antonio Ocayo Ortiz',
                        endDate: '2027-05-10',
                        isIndefinite: false,
                    },
                },
            },
        ],
    });

    const mismatch = evalRes.alerts.find(
        (a) => a.ruleCode === 'THIRD_PARTY_GRANTOR_CDV_MISMATCH'
    );
    assert.ok(mismatch, 'Debe emitir THIRD_PARTY_GRANTOR_CDV_MISMATCH entre persona natural y SLM');
    assert.equal(mismatch.remediationTab, 'TIPO_USO');
    assert.equal(mismatch.severity, 'ATTENTION');
}

// ---------------------------------------------------------------------------
// Compuerta 3: Dual Patente TGR + Año bisiesto
// ---------------------------------------------------------------------------
function testCompuerta3DualPatenteTgrYBisiesto(): void {
    const certText = [
        'Nombre: VEGA CORTES LUIS MARTIN',
        'Orden o folio 0007 7.159.595',
        'N de Rut 0003 5.179.630-6',
        'Formulario:40',
        'Fecha vencimiento 0015 31-03-2025',
        'Fecha pago 27-06-2025',
        'Total pagado 357.682',
        'NOMBRE PERTENEC 0009 PALOMA 2 1/14',
        'ROL NACIONAL 0013 0220174689',
        'CANTIDAD PERTENENCIAS TOTAL 0016 14',
        'CANTIDAD HECTAREA TOTAL 0017 52',
        'FOJAS 0029 1018',
        'NUMERO 0031 0213',
        'AÑO 0032 2013',
        'COMUNA CONSERVADOR DE MINAS 0118 ANTOFAGASTA',
        'Nro. certificado: 6GDLR9KEYEGM28H',
    ].join('\n');

    const compText = [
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

    assert.equal(detectTgrDocumentSubtype(certText), 'CERTIFICADO_PAGO');
    assert.equal(detectTgrDocumentSubtype(compText), 'COMPROBANTE_TRANSACCION');

    const certEnriched = enrichTgrPatentFromRawText({}, certText, true);
    assert.equal(certEnriched.documentSubtype, 'CERTIFICADO_PAGO');
    assert.equal(certEnriched.rolNacionalMinero, '0220174689');
    assert.equal(certEnriched.surfaceHa, 52);

    const compEnriched = enrichTgrPatentFromRawText(
        { rolNacionalMinero: '5179630-6' },
        compText,
        true
    );
    assert.equal(compEnriched.documentSubtype, 'COMPROBANTE_TRANSACCION');
    assert.equal(compEnriched.ownerTaxId, '5.179.630-6');
    assert.equal(compEnriched.rolNacionalMinero, undefined);
    assert.equal(compEnriched.latestPaidYear, 2026);

    assert.equal(addYearsPreservingLeap('2024-02-29', 4), '2028-02-29');
    assert.equal(addYearsPreservingLeap('2024-02-29', 1), '2025-02-28');
}

// ---------------------------------------------------------------------------
// Compuerta 4: PdfVisualHarvester CAD vectorial (>2 figuras, sin tope 6/2)
// ---------------------------------------------------------------------------
async function testCompuerta4PdfVisualHarvesterCadVectorial(): Promise<void> {
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

    // Pág. 1: texto legal denso (> 1500 chars), sin imágenes ni trazos vectoriales
    const page1 = pdfDoc.addPage([595, 842]);
    const legalSentence =
        'RESOLUCION EXENTA SERNAGEOMIN APRUEBA PROYECTO DE EXPLOTACION MINERA CONFORME AL DS 132 ARTICULO 596 Y CODIGO DE MINERIA CHILENO VIGENTE. ';
    let yCursor = 790;
    for (let lineIdx = 0; lineIdx < 24; lineIdx++) {
        page1.drawText(legalSentence.slice(0, 88), {
            x: 36,
            y: yCursor,
            size: 8.5,
            font,
            color: rgb(0, 0, 0),
        });
        yCursor -= 22;
    }

    // Págs. 2-6 (y hasta pág. 8 para verificar ausencia de tope de 6 págs / 2 figuras):
    // Planos CAD vectoriales puros (`imageBlockCount === 0`, >= 25 líneas vectoriales)
    for (let p = 2; p <= 8; p++) {
        const cadPage = pdfDoc.addPage([842, 595]);
        cadPage.drawText(`PLANO PLANTA FAENA PALOMA LAMINA ${p}`, {
            x: 40,
            y: 560,
            size: 11,
            font,
            color: rgb(0, 0, 0),
        });
        for (let k = 0; k < 32; k++) {
            // Geometría CAD distinta por lámina (para que cada plano tenga dHash perceptual único)
            const variant = p - 2;
            const xStart = (40 + k * 20 + variant * 73) % 780;
            const xEnd = (120 + k * 23 + (variant % 3) * 190) % 780;
            const yStart = 60 + ((k * 17 + variant * 53) % 180);
            const yEnd = 320 + ((k * 13 + variant * 67) % 210);
            cadPage.drawLine({
                start: { x: xStart, y: yStart },
                end: { x: xEnd, y: yEnd },
                thickness: 1.5,
                color: rgb(0.1, 0.1, 0.1),
            });
        }
        // Bloque/polígono sólido distinto en cada lámina para reforzar diversidad visual
        cadPage.drawRectangle({
            x: 80 + ((p - 2) * 95) % 600,
            y: 120 + ((p - 2) * 55) % 260,
            width: 110 + ((p - 2) % 3) * 45,
            height: 90 + ((p - 2) % 2) * 55,
            color: rgb(0.15, 0.15, 0.15),
        });
    }

    const pdfBytes = await pdfDoc.save();
    const pdfBuffer = Buffer.from(pdfBytes);

    const inspection = await inspectPdfCandidateVisualPages(pdfBuffer);
    assert.equal(inspection.totalPages, 8);
    assert.equal(
        inspection.candidates.some((c) => c.pageNumber === 1),
        false,
        'Pág. 1 de texto legal denso (>1500 chars) debe excluirse'
    );
    assert.equal(
        inspection.candidates.length,
        7,
        'Las 7 láminas CAD vectoriales (págs. 2..8) deben detectarse sin tope de 6 págs'
    );
    for (const cand of inspection.candidates) {
        assert.equal(cand.imageBlockCount, 0);
        assert.ok((cand.vectorDrawOps ?? 0) >= 25, `vectorDrawOps >= 25 esperado en pág ${cand.pageNumber}`);
    }

    // Verificar defaults `maxCandidatePages >= 40` / `maxAssets >= 48` cosechando > 2 figuras con mock determinista
    const origGenerateStructured = ResilientAIClient.generateStructured;
    const origDigestAndStore = CasStorageService.digestAndStore;
    const origFindNearDuplicate = CasStorageService.findNearDuplicateByPhash;
    let storeSeq = 0;

    try {
        (CasStorageService as any).findNearDuplicateByPhash = async () => null;
        (ResilientAIClient as any).generateStructured = async (req: { media?: unknown[] }) => {
            const count = Array.isArray(req.media) ? req.media.length : 0;
            return {
                data: {
                    visuals: Array.from({ length: count }, (_, idx) => ({
                        batch_page_index: idx + 1,
                        mediaClass: 'MINE_LAYOUT_PLAN',
                        kind: 'PLAN_LAYOUT',
                        confidence: 0.92,
                        containsTable: false,
                        factKeywords: ['plano', 'planta', 'faena'],
                        caption: `Plano vectorial CAD #${idx + 1}`,
                        box_2d: [50, 50, 950, 950],
                    })),
                },
            };
        };

        (CasStorageService as any).digestAndStore = async (buf: Buffer) => {
            storeSeq += 1;
            const hexChar = storeSeq.toString(16).slice(-1);
            const sha256 = `${storeSeq.toString(16).padStart(4, '0')}${'a'.repeat(60)}`;
            const phashHex = `${hexChar.repeat(8)}${(storeSeq % 2 === 0 ? 'f' : '0').repeat(8)}`;
            return {
                descriptor: {
                    sha256,
                    phashHex,
                    downloadUrl: `https://cas.local/${sha256}.webp`,
                    mimeType: 'image/webp',
                    originalBytes: buf.length,
                    optimizedBytes: Math.max(100, Math.floor(buf.length / 4)),
                    savingsPct: 75,
                    width: 800,
                    height: 600,
                },
            };
        };

        const harvestRes = await PdfVisualHarvester.harvestVisualsFromPdf({
            pdfBuffer,
            tenantId: 'acc-paloma',
            projectId: 'proj-paloma-cad',
            originalFilename: 'pec_paloma_cad.pdf',
        });

        assert.equal(harvestRes.candidatePages.length, 7, 'Default maxCandidatePages >= 40 permite 7 págs');
        assert.equal(harvestRes.media.length, 7, 'Default maxAssets >= 48 permite > 2 figuras CAD');
        assert.ok(harvestRes.media.length > 2);
    } finally {
        (ResilientAIClient as any).generateStructured = origGenerateStructured;
        (CasStorageService as any).digestAndStore = origDigestAndStore;
        (CasStorageService as any).findNearDuplicateByPhash = origFindNearDuplicate;
    }
}

// ---------------------------------------------------------------------------
// Compuerta 5: Geodesia PSAD56 -> WGS84, COMMUNE_CENTROID y Draco /draco/
// ---------------------------------------------------------------------------
async function testCompuerta5GeodesiaPsad56CommuneCentroidYDraco(): Promise<void> {
    const wgs = utmToWgs84WithDatum(406000, 7409000, 19, 'S', 'WGS84');
    const psad = utmToWgs84WithDatum(406000, 7409000, 19, 'S', 'PSAD56');
    const shiftMeters = haversineMeters(wgs, psad);
    assert.ok(
        shiftMeters >= 300 && shiftMeters <= 450,
        `Desplazamiento PSAD56 vs WGS84 esperado 300..450m, obtenido ${shiftMeters.toFixed(1)}m`
    );

    // Solo comuna "ANTOFAGASTA" sin UTM/KMZ -> COMMUNE_CENTROID y criticalPois === []
    const communeOnly = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
        projectId: 'paloma-commune-only',
        tenantId: 'acc-paloma',
        commune: 'ANTOFAGASTA',
        forceRefresh: true,
    });
    assert.ok(communeOnly, 'Debe resolver centroide comunal soberano para ANTOFAGASTA');
    assert.equal(communeOnly.precision, 'COMMUNE_CENTROID');
    assert.equal(
        communeOnly.criticalPois.length,
        0,
        'COMMUNE_CENTROID debe bloquear criticalPois para evitar distancias falsas < 1 km'
    );

    // Coordenadas reales sector Paloma / Mantos Blancos (-23.42, -69.92) -> ~50-75 km a Antofagasta
    const palomaReal = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
        projectId: 'paloma-real-coords',
        tenantId: 'acc-paloma',
        lat: -23.42,
        lng: -69.92,
        commune: 'ANTOFAGASTA',
        forceRefresh: true,
    });
    assert.ok(palomaReal);
    assert.equal(palomaReal.precision, 'EXACT_GPS');
    assert.ok(palomaReal.criticalPois.length > 0);
    const antofagastaPoi = palomaReal.criticalPois.find(
        (p) =>
            (p.category === 'NEAREST_LOCALITY' || p.category === 'SERNAGEOMIN') &&
            /antofagasta/i.test(p.name)
    );
    assert.ok(antofagastaPoi, 'Debe incluir POI en Antofagasta');
    assert.ok(
        typeof antofagastaPoi.distanceKm === 'number' &&
            antofagastaPoi.distanceKm >= 50 &&
            antofagastaPoi.distanceKm <= 75,
        `Distancia esperada ~50..75 km a Antofagasta, obtenido ${antofagastaPoi.distanceKm} km`
    );

    // Decoders Draco locales
    const dracoWasmPath = path.join(REPO_ROOT, 'web/public/draco/draco_decoder.wasm');
    assert.equal(fs.existsSync(dracoWasmPath), true, 'Debe existir web/public/draco/draco_decoder.wasm');
}

// ---------------------------------------------------------------------------
// Compuerta 6: Sección Especial Opcional ENAMI (P6)
// ---------------------------------------------------------------------------
function testCompuerta6EnamiP6Cruces(): void {
    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
    const evalRes = evaluateProjectComplianceAlerts({
        projectId: 'paloma-enami-p6',
        tenantId: 'acc-paloma',
        nowMs,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: {
                expiryDate: '2028-12-31',
                authorizedMonthlyTpm: 2000,
            },
            enamiPadron: {
                enrolled: true,
                padronNumber: 'ENAMI-ANT-0091',
                expiryDate: '2026-06-30', // vencido respecto a 2026-12-16
                authorizedMonthlyTms: 3500, // > 2000 tpm SERNAGEOMIN
                corporateGoodStandingDate: '2026-06-01', // > 90 días
                legalRepPowersExpiryDate: '2026-09-01', // vencido
            },
        },
        tenures: [
            {
                id: 'ten-enami-1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: '2026-05-01', // > 90 días
                    tgrPatentCasSha256: 'a'.repeat(64),
                    tgrPatentPaidYears: [2026],
                    rolNacionalMinero: '0220174689',
                    surfaceHa: 52,
                },
            },
        ],
    });

    const expectedCodes = [
        'CDV_EXPIRED_FOR_ENAMI',
        'ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN',
        'ENAMI_PADRON_EXPIRED',
        'ENAMI_CORP_CERT_EXPIRED_90D',
    ] as const;

    for (const code of expectedCodes) {
        const found = evalRes.alerts.find((a) => a.ruleCode === code);
        assert.ok(found, `Debe emitir alerta ENAMI ${code}`);
        assert.ok(
            found.remediationTab === 'ENAMI' || found.remediationTab === 'DOMINIO',
            `${code} debe apuntar a ENAMI o DOMINIO, obtuvo ${found.remediationTab}`
        );
    }
}

// ---------------------------------------------------------------------------
// Compuerta 7: P7 Otros Poderes + Segregación bancaria OPERACIONES
// ---------------------------------------------------------------------------
async function testCompuerta7PoderesYSegregacionOperaciones(): Promise<void> {
    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);

    // Parte A: offtakeSummary sin precios + alerta OFFTAKE_DEADLINE_* -> 'PODERES_COMPRA'
    const evalRes = evaluateProjectComplianceAlerts({
        projectId: 'paloma-p7',
        tenantId: 'acc-paloma',
        nowMs,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: { expiryDate: '2028-12-31', authorizedMonthlyTpm: 3000 },
        },
        tenures: [
            {
                id: 'ten-p7-1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: '2026-12-01',
                    tgrPatentCasSha256: 'a'.repeat(64),
                    tgrPatentPaidYears: [2026],
                    rolNacionalMinero: '0220174689',
                    surfaceHa: 52,
                },
            },
        ],
        offtakeDigests: [
            {
                id: 'offtake-priv-1',
                data: {
                    documentCategory: 'PRIVATE_BUYER_CONTRACT',
                    buyerEntityName: 'Fundición Privada Atacama SpA',
                    committedMonthlyTms: 1200,
                    tariffRates: { usdPerTon: 1450 },
                    pricingFormula: 'LME Cu - TC/RC',
                    extractedDeadlines: [
                        {
                            label: 'Vencimiento contrato offtake',
                            dueDate: '2026-12-25', // 9 días -> OFFTAKE_DEADLINE_CRITICAL
                            leadAlertDays: 30,
                        },
                    ],
                },
            },
        ],
    });

    assert.equal(evalRes.offtakeSummary.activeContractCount, 1);
    assert.deepEqual(evalRes.offtakeSummary.buyers, ['Fundición Privada Atacama SpA']);
    assert.equal(evalRes.offtakeSummary.totalMonthlyTms, 1200);
    assert.equal(evalRes.offtakeSummary.earliestExpiryDate, '2026-12-25');
    assert.deepEqual(
        Object.keys(evalRes.offtakeSummary).sort(),
        ['activeContractCount', 'buyers', 'earliestExpiryDate', 'totalMonthlyTms'],
        'offtakeSummary no debe exponer precios ni tarifas'
    );

    const offtakeAlert = evalRes.alerts.find((a) => a.ruleCode === 'OFFTAKE_DEADLINE_CRITICAL');
    assert.ok(offtakeAlert, 'Debe emitir OFFTAKE_DEADLINE_CRITICAL');
    assert.equal(offtakeAlert.remediationTab, 'PODERES_COMPRA');

    // Parte B: Segregación server-side en b2b-projects.controller.ts cuando !canAdminB2B
    const memDb = createInMemoryFirestore();
    const tokens = new Map<string, Record<string, any>>();

    const TENANT_ID = 'acc-paloma-ops';
    const PROJECT_ID = 'proj-paloma-seg';
    const OWNER_UID = 'uid-owner-paloma';
    const OPS_UID = 'uid-ops-paloma';

    await memDb.collection('accounts').doc(TENANT_ID).set({
        ownerId: OWNER_UID,
        operationalTopology: 'MULTI_SITE_SEGREGATED',
        maxSites: 10,
    });
    await memDb.collection('users').doc(OWNER_UID).set({
        uid: OWNER_UID,
        email: 'owner@paloma.cl',
        primaryAccountId: TENANT_ID,
        role: 'OWNER',
        b2bScope: 'CONTRACTUAL_ADMIN',
    });
    await memDb.collection('users').doc(OPS_UID).set({
        uid: OPS_UID,
        email: 'ops@paloma.cl',
        primaryAccountId: TENANT_ID,
        role: 'ADMIN',
        b2bScope: 'OPERATIONS_MANAGER',
        assignedProjectIds: [PROJECT_ID],
    });
    await memDb
        .collection('accounts')
        .doc(TENANT_ID)
        .collection('members')
        .doc(OPS_UID)
        .set({
            uid: OPS_UID,
            email: 'ops@paloma.cl',
            role: 'ADMIN',
            b2bScope: 'OPERATIONS_MANAGER',
            status: 'ACTIVE',
            assignedProjectIds: [PROJECT_ID],
        });

    await memDb.collection('project_profiles').doc(PROJECT_ID).set({
        projectId: PROJECT_ID,
        tenantId: TENANT_ID,
        name: 'Faena Paloma',
        operationalStatus: 'ACTIVE',
        regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
        primaryManagerUid: OPS_UID,
        enamiPadron: {
            enrolled: true,
            padronNumber: 'ENAMI-01',
            tariffRates: { usd: 99 },
            privateEconomicFacts: [{ label: 'Maquila confidencial', value: 'USD 85/t' }],
        },
        privateEconomicFacts: [{ label: 'Canon confidencial', value: 'USD 15.000/mes' }],
    });

    await memDb
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('mining_tenures')
        .doc('ten-seg-1')
        .set({
            concessionName: 'PALOMA 2',
            concessionType: 'EXPLOITATION',
            exploitationTitleType: 'LEASE',
            thirdPartyContract: {
                contractType: 'LEASE',
                grantorName: 'Carlos Ocayo',
                dynamicFactsRefId: 'ref-priv-001',
                privateEconomicFacts: [{ label: 'Renta mensual', value: 'USD 5.000' }],
                criticalFacts: [
                    {
                        factId: 'f1',
                        section: 'OPERACION',
                        label: 'Plazo arriendo',
                        value: '5 años',
                        sourcePage: 2,
                    },
                    {
                        factId: 'f2',
                        section: 'ECONOMICO',
                        label: 'Tarifa canon USD',
                        value: 'USD 5.000',
                        sourcePage: 3,
                    },
                ],
            },
        });

    await memDb
        .collection('project_profiles')
        .doc(PROJECT_ID)
        .collection('legal_private')
        .doc('priv-rec-1')
        .set({
            title: 'Anexo Económico Secreto',
            royaltyPct: 4.5,
        });

    tokens.set('tok-owner', { uid: OWNER_UID, email: 'owner@paloma.cl', role: 'OWNER' });
    tokens.set('tok-ops', { uid: OPS_UID, email: 'ops@paloma.cl', role: 'ADMIN' });

    const origCollection = db.collection.bind(db);
    const origVerifyIdToken = auth.verifyIdToken.bind(auth);

    try {
        (db as any).collection = memDb.collection;
        (auth as any).verifyIdToken = async (tok: string) => {
            const found = tokens.get(tok);
            if (!found) throw new Error('Invalid token');
            return found;
        };

        const app = express();
        app.use(express.json());
        app.use('/api/b2b', b2bProjectsRouter);
        const dispatch = createInProcessDispatcher(app);

        // 1) Admin contractual (canAdminB2B = true) SÍ recibe privateLegalRecords y privateEconomicFacts
        const adminRes = await dispatch(`/api/b2b/projects/${PROJECT_ID}`, {
            headers: {
                authorization: 'Bearer tok-owner',
                'x-active-account-id': TENANT_ID,
            },
        });
        assert.equal(adminRes.status, 200, `adminRes failed: ${adminRes.text}`);
        assert.ok(Array.isArray(adminRes.json.privateLegalRecords));
        assert.equal(adminRes.json.privateLegalRecords.length, 1);
        assert.ok(Array.isArray(adminRes.json.project.privateEconomicFacts));

        // 2) OPERACIONES (!canAdminB2B) NO debe recibir privateLegalRecords ni privateEconomicFacts ni tarifas
        const opsRes = await dispatch(`/api/b2b/projects/${PROJECT_ID}`, {
            headers: {
                authorization: 'Bearer tok-ops',
                'x-active-account-id': TENANT_ID,
            },
        });
        assert.equal(opsRes.status, 200, `opsRes failed: ${opsRes.text}`);
        assert.equal('privateLegalRecords' in opsRes.json, false);
        assert.equal('privateEconomicFacts' in opsRes.json.project, false);
        assert.equal('privateEconomicFacts' in (opsRes.json.project.enamiPadron || {}), false);
        assert.equal('tariffRates' in (opsRes.json.project.enamiPadron || {}), false);
        const opsTenure = opsRes.json.tenures?.[0];
        assert.ok(opsTenure?.thirdPartyContract);
        assert.equal('privateEconomicFacts' in opsTenure.thirdPartyContract, false);
        assert.equal('dynamicFactsRefId' in opsTenure.thirdPartyContract, false);
        assert.equal(
            opsTenure.thirdPartyContract.criticalFacts.some((f: any) =>
                /USD|Tarifa/i.test(String(f.label || ''))
            ),
            false,
            'criticalFacts económicos deben filtrarse para OPERACIONES'
        );
    } finally {
        (db as any).collection = origCollection;
        (auth as any).verifyIdToken = origVerifyIdToken;
    }
}

// ---------------------------------------------------------------------------
// Compuerta 8: ChileanLegalDateParser + Decimales chilenos
// ---------------------------------------------------------------------------
function testCompuerta8ChileanLegalDateParserYDecimales(): void {
    assert.equal(parseChileanDecimalNumber('12.5'), 12.5);
    assert.equal(parseChileanDecimalNumber('1.250,5'), 1250.5);
    assert.equal(parseChileanDecimalNumber('6.971.234'), 6971234);
    assert.equal(
        parseChileanDateToIso('siete de febrero de dos mil veintitrés'),
        '2023-02-07'
    );
}

// ---------------------------------------------------------------------------
// Compuerta 9: Cumplimiento UI / Locales 70+ sin texto prohibido
// ---------------------------------------------------------------------------
function testCompuerta9UiLocalesSinTextoProhibido(): void {
    const filesToAudit: string[] = [
        path.join(REPO_ROOT, 'web/src/locales/coreMiningProjectsLocales.ts'),
        path.join(REPO_ROOT, 'web/src/locales/coreShellLocales.ts'),
    ];
    const faenasDir = path.join(REPO_ROOT, 'web/src/components/b2b/faenas');
    for (const entry of fs.readdirSync(faenasDir)) {
        if (entry.endsWith('.tsx')) {
            filesToAudit.push(path.join(faenasDir, entry));
        }
    }

    for (const absPath of filesToAudit) {
        const src = fs.readFileSync(absPath, 'utf8');
        // Usar frontera de palabra \bHITL\b para detectar menciones visibles sin falsos positivos en enums técnicos (ej. DOCUMENT_COMMIT_HITL)
        assert.equal(
            /\bHITL\b/.test(src),
            false,
            `Texto prohibido "HITL" encontrado en ${path.relative(REPO_ROOT, absPath)}`
        );
        assert.equal(
            src.includes('[Desarrollo pendiente]'),
            false,
            `Texto prohibido "[Desarrollo pendiente]" encontrado en ${path.relative(REPO_ROOT, absPath)}`
        );
    }

    assert.equal(
        fs.existsSync(path.join(faenasDir, 'FaenaEnamiTab.tsx')),
        true,
        'Debe existir FaenaEnamiTab.tsx'
    );
    assert.equal(
        fs.existsSync(path.join(faenasDir, 'FaenaPoderesCompraTab.tsx')),
        true,
        'Debe existir FaenaPoderesCompraTab.tsx'
    );

    const overviewSrc = fs.readFileSync(path.join(faenasDir, 'FaenaOverviewTab.tsx'), 'utf8');
    for (const code of ['01', '02', '03', '04', '05', '06', '07']) {
        assert.ok(
            overviewSrc.includes(`code="${code}"`),
            `FaenaOverviewTab.tsx debe agrupar el bloque OVERVIEW ${code}`
        );
    }
}

// ---------------------------------------------------------------------------
// Compuerta 10 (v4): CAS PDF determinista (rawInputSha256) y Anti-Footer SERNAGEOMIN
// ---------------------------------------------------------------------------
async function testCompuerta10CasPdfDeterministaYAntiFooter(): Promise<void> {
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const page = pdfDoc.addPage([595, 842]);
    page.drawText('RESOLUCION EXENTA SERNAGEOMIN PALOMA DOS 1 AL 14', {
        x: 40,
        y: 780,
        size: 11,
        font,
        color: rgb(0, 0, 0),
    });
    const pdfBuffer = Buffer.from(await pdfDoc.save());

    const digestA = await MediaDigestorServer.digestPdf(pdfBuffer, {
        enableSelectiveRaster: false,
        profile: 'PDF_LEGAL_MINING',
    });
    const digestB = await MediaDigestorServer.digestPdf(pdfBuffer, {
        enableSelectiveRaster: false,
        profile: 'PDF_LEGAL_MINING',
    });

    assert.ok(digestA.rawInputSha256, 'digestA debe emitir rawInputSha256');
    assert.equal(digestA.rawInputSha256.length, 64, 'rawInputSha256 debe ser SHA-256 hex de 64 chars');
    assert.equal(digestA.rawInputSha256, digestB.rawInputSha256, 'rawInputSha256 debe ser determinista');
    assert.equal(
        digestA.sha256,
        digestB.sha256,
        'Serialización PDF CAS debe ser 100% determinista (mismo SHA-256 en dos corridas)'
    );

    // Anti-footer SERNAGEOMIN: 10 páginas escaneadas con pie institucional repetido (>250 chars brutos)
    const rawPages = Array.from({ length: 10 }, (_, idx) => ({
        pageIndex: idx,
        pageNumber: idx + 1,
        text: [
            'SERVICIO NACIONAL DE GEOLOGIA Y MINERIA - DIRECCION REGIONAL ANTOFAGASTA',
            'Av. Antonino Toro N° 956, Antofagasta - Fono: (55) 265 4000 - www.sernageomin.cl',
            `Documento oficial verificado electrónicamente - Página ${idx + 1} | 10`,
            'Res. Ex. SERNAGEOMIN',
        ].join('\n'),
    }));

    const effectivePages = computeEffectivePageTexts(rawPages);
    assert.equal(effectivePages.length, 10);
    for (const p of effectivePages) {
        assert.equal(
            p.isVisualFirst,
            true,
            `Pág. ${p.pageNumber} solo con pie SERNAGEOMIN debe marcar isVisualFirst=true (effectiveBodyChars=${p.effectiveBodyChars})`
        );
        assert.equal(
            p.isScannedCandidate,
            true,
            `Pág. ${p.pageNumber} debe marcar isScannedCandidate=true`
        );
        assert.ok(
            p.effectiveBodyChars < 250,
            `effectiveBodyChars (${p.effectiveBodyChars}) debe descontar boilerplate repetido`
        );
    }
}

// ---------------------------------------------------------------------------
// Compuerta 11 (v4): Parser UTM sufijo chileno PSAD56 -> Sierra Valenzuela + centroide L1..L6
// ---------------------------------------------------------------------------
function testCompuerta11ParserUtmSufijoChilenoYCentroideL1L6(): void {
    const parsed = parseChileanUtmString('7.416.719 N - 375.931 E PSAD56 Huso 19', 'Antofagasta');
    assert.ok(parsed, 'Debe parsear formato sufijo chileno 7.416.719 N - 375.931 E');
    assert.equal(parsed.northingM, 7416719);
    assert.equal(parsed.eastingM, 375931);
    assert.equal(parsed.zone, 19);
    assert.equal(parsed.hemisphere, 'S');
    assert.equal(parsed.datum, 'PSAD56');

    const wgs = utmToWgs84WithDatum(
        parsed.eastingM,
        parsed.northingM,
        parsed.zone,
        parsed.hemisphere,
        parsed.datum
    );
    assert.ok(
        Math.abs(wgs.lat - -23.357) < 0.01 && Math.abs(wgs.lng - -70.215) < 0.01,
        `Paloma PSAD56 debe caer en Sierra Valenzuela (~ -23.357, -70.215), obtenido (${wgs.lat}, ${wgs.lng})`
    );

    // Tabla de vértices L1..L6 en PSAD56 Huso 19
    const tableText = [
        'CUADRO DE VERTICES CONCESION PALOMA DOS 1 AL 14 (DATUM LA CANOA PSAD-56 HUSO 19S)',
        'L1  7.417.100 N - 375.600 E',
        'L2  7.417.100 N - 376.400 E',
        'L3  7.416.700 N - 376.400 E',
        'L4  7.416.400 N - 376.100 E',
        'L5  7.416.400 N - 375.600 E',
        'L6  7.416.750 N - 375.600 E',
    ].join('\n');

    const candidates = extractAllChileanUtmCandidates(tableText, {
        hintRegion: 'Antofagasta',
        defaultDatum: 'PSAD56',
        defaultZone: 19,
    });
    assert.ok(candidates.length >= 6, `Debe extraer al menos 6 vértices L1..L6, obtuvo ${candidates.length}`);

    const centroid = computeUtmPolygonCentroid(
        candidates.slice(0, 6).map((c) => ({
            eastingM: c.eastingM,
            northingM: c.northingM,
            zone: c.zone,
            hemisphere: c.hemisphere,
            datum: c.datum,
        })),
        { zone: 19, hemisphere: 'S', datum: 'PSAD56', hintRegion: 'Antofagasta' }
    );
    assert.ok(centroid, 'Debe calcular centroide geodésico L1..L6');
    assert.equal(centroid.vertexCount, 6);
    assert.equal(centroid.datum, 'PSAD56');
    assert.ok(
        Math.abs(centroid.lat - -23.356) < 0.015 && Math.abs(centroid.lng - -70.214) < 0.015,
        `Centroide L1..L6 debe caer en Sierra Valenzuela (~ -23.356, -70.214), obtenido (${centroid.lat}, ${centroid.lng})`
    );

    // Regresión: recibo TGR con RUT 5179630-6 y Total Pagado 745.900 CLP NO debe parsearse como UTM
    const tgrFalsePositive = parseChileanUtmString(
        'COMPROBANTE DE TRANSACCION Rut - Rol 5179630-6 Formulario 40 Folio 7260713 Moneda CLP Total Pagado 745.900',
        'Antofagasta'
    );
    assert.equal(
        tgrFalsePositive,
        null,
        'Comprobante TGR con RUT y monto CLP nunca debe interpretarse como coordenada UTM'
    );
}

// ---------------------------------------------------------------------------
// Compuerta 12 (v4): ProjectConsolidationEngine P8 (RUT TGR en CDV, P3, Plan Cierre y Conflicto Comuna)
// ---------------------------------------------------------------------------
function testCompuerta12ProjectConsolidationEngineP8(): void {
    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);

    const pureOut = consolidateProjectStatePure({
        tenantId: 'acc-paloma-v4',
        projectId: 'proj-paloma-v4',
        nowMs,
        projectData: {
            projectName: 'Paloma',
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            region: 'Antofagasta',
            commune: 'Antofagasta',
        },
        tenures: [
            {
                id: 'ten-paloma-main',
                data: {
                    concessionName: 'PALOMA DOS 1 AL 14',
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'LEASE',
                    cdvCasSha256: '1'.repeat(64),
                    cdvIssueDate: '2026-12-01',
                    registeredOwnerName:
                        'SOCIEDAD LEGAL MINERA PALOMA DOS PRIMERA DE SIERRA VALENZUELA',
                    // Contaminación histórica desde TGR (RUT persona natural pagadora pegado al CDV de una SLM)
                    registeredOwnerTaxId: '5.179.630-6',
                    tgrPatentCasSha256: '2'.repeat(64),
                    tgrPatentPaidYears: [2026],
                    tgrCertOwnerTaxId: '5.179.630-6',
                    rolNacionalMinero: '02201-7468-9',
                    surfaceHa: 52,
                    cantidadPertenencias: 14,
                    commune: 'Antofagasta',
                    thirdPartyContract: {
                        contractType: 'LEASE',
                        grantorName: 'NO DECLARADO EN CONTRATO',
                        endDate: '2027-05-10',
                    },
                },
            },
        ],
        legalDocuments: [],
        offtakeDigests: [],
        pillarExtractions: [
            {
                id: 'ext-p1-cdv',
                data: {
                    pillar: 'P1_CDV',
                    documentCategory: 'CDV',
                    casSha256: '1'.repeat(64),
                    extractedAt: '2026-12-10T10:00:00Z',
                    structuredProposal: {
                        tenure: {
                            concessionName: 'PALOMA DOS 1 AL 14',
                            registeredOwnerName:
                                'SOCIEDAD LEGAL MINERA PALOMA DOS PRIMERA DE SIERRA VALENZUELA',
                            registeredOwnerTaxId: '',
                            cdvIssueDate: '2026-12-01',
                            commune: 'Antofagasta',
                        },
                    },
                    locationHints: {
                        commune: 'Antofagasta',
                        region: 'Antofagasta',
                        siteSector: 'Sierra Valenzuela',
                    },
                },
            },
            {
                id: 'ext-p2-tgr',
                data: {
                    pillar: 'P2_TGR_CERT',
                    documentCategory: 'PATENTE_TGR',
                    casSha256: '2'.repeat(64),
                    extractedAt: '2026-12-10T10:05:00Z',
                    structuredProposal: {
                        tgrPatent: {
                            documentSubtype: 'CERTIFICADO_PAGO',
                            rolNacionalMinero: '02201-7468-9',
                            surfaceHa: 52,
                            cantidadPertenencias: 14,
                            ownerTaxId: '5.179.630-6',
                            latestPaidYear: 2026,
                            paidYears: [2025, 2026],
                            commune: 'Antofagasta',
                        },
                    },
                },
            },
            {
                id: 'ext-p3-third',
                data: {
                    pillar: 'P3_THIRD_PARTY',
                    documentCategory: 'CONTRATO_TERCERO',
                    casSha256: '3'.repeat(64),
                    extractedAt: '2026-12-10T10:10:00Z',
                    structuredProposal: {
                        thirdPartyContract: {
                            contractType: 'LEASE',
                            grantorName: 'Carlos Antonio Ocayo Ortiz',
                            endDate: '2027-05-10',
                            isIndefinite: false,
                        },
                    },
                },
            },
            {
                id: 'ext-p4-pec',
                data: {
                    pillar: 'P4_INSTRUMENT',
                    documentCategory: 'RES_SERNAGEOMIN_PM',
                    casSha256: '4'.repeat(64),
                    extractedAt: '2026-12-10T10:15:00Z',
                    instrumentDigest: {
                        instrumentCategory: 'PEC',
                        resolutionNumber: 'RES-EX-120-2023',
                        resolutionDate: '2023-02-07',
                        usefulLifeYears: 3,
                        expiryDate: '2026-02-07',
                        closurePlanResolution: 'RES-EX-085-2022',
                        closurePlanResolutionDate: '2022-02-07',
                        closurePlanUsefulLifeYears: 3,
                        closurePlanExpiryDate: '2025-02-07',
                        elevationM: 1350,
                        siteCommuneDeclared: 'Mejillones',
                    },
                    locationHints: {
                        utmCoordinate: '7.416.719 N - 375.931 E',
                        crsDatum: 'PSAD56',
                        utmZone: 19,
                        elevationM: 1350,
                        commune: 'Mejillones',
                        region: 'Antofagasta',
                        siteSector: 'Sierra Valenzuela',
                    },
                },
            },
        ],
    });

    // 1) Limpieza RUT TGR contaminado en CDV y aislamiento P3 sin fallback CDV
    const mainTenurePatch = pureOut.tenurePatches[0]?.patch || {};
    assert.equal(
        mainTenurePatch.registeredOwnerTaxId || '',
        '',
        'P8 debe limpiar registeredOwnerTaxId contaminado con el RUT pagador de TGR'
    );
    assert.equal(
        mainTenurePatch.thirdPartyContract?.grantorName,
        'Carlos Antonio Ocayo Ortiz',
        'P8 debe preservar el otorgante real de P3 sin fallback a la SLM del CDV'
    );
    assert.equal(
        /SOCIEDAD LEGAL MINERA|\bSLM\b/i.test(
            String(mainTenurePatch.thirdPartyContract?.grantorName || '')
        ),
        false
    );

    // 2) Ubicación real exacta en Sierra Valenzuela y effectiveLegalExpiryDate = min(PEC, Plan Cierre)
    assert.equal(pureOut.hasExactLocation, true);
    assert.notEqual(pureOut.locationPrecision, 'COMMUNE_CENTROID');
    assert.ok(
        pureOut.projectPatch.geoFix &&
            Math.abs(pureOut.projectPatch.geoFix.lat - -23.357) < 0.015 &&
            Math.abs(pureOut.projectPatch.geoFix.lng - -70.215) < 0.015,
        'P8 debe proyectar PSAD56 de P4 a Sierra Valenzuela'
    );
    assert.equal(pureOut.effectiveLegalExpiryDate, '2025-02-07');
    assert.equal(pureOut.effectiveLegalExpirySource, 'CLOSURE_PLAN');

    // 3) Alertas v4: CLOSURE_PLAN_EXPIRED (2025-02-07) + CROSS_PILLAR_COMMUNE_CONFLICT (Mejillones vs Antofagasta)
    const mergedProject = {
        operationalStatus: 'ACTIVE',
        regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
        region: 'Antofagasta',
        commune: 'Antofagasta',
        ...pureOut.projectPatch,
        crossPillarEvidence: pureOut.crossPillarEvidence,
    };
    const mergedTenures = [
        {
            id: 'ten-paloma-main',
            data: {
                concessionName: 'PALOMA DOS 1 AL 14',
                concessionType: 'EXPLOITATION',
                exploitationTitleType: 'LEASE',
                cdvCasSha256: '1'.repeat(64),
                cdvIssueDate: '2026-12-01',
                tgrPatentCasSha256: '2'.repeat(64),
                tgrPatentPaidYears: [2026],
                rolNacionalMinero: '02201-7468-9',
                surfaceHa: 52,
                commune: 'Antofagasta',
                ...mainTenurePatch,
            },
        },
    ];

    const alertsRes = evaluateProjectComplianceAlerts({
        projectId: 'proj-paloma-v4',
        tenantId: 'acc-paloma-v4',
        nowMs,
        projectData: mergedProject,
        tenures: mergedTenures,
    });

    const closureExpired = alertsRes.alerts.find((a) => a.ruleCode === 'CLOSURE_PLAN_EXPIRED');
    assert.ok(closureExpired, 'Debe emitir CLOSURE_PLAN_EXPIRED para Plan de Cierre vencido 2025-02-07');
    assert.equal(closureExpired.blocking, true);
    assert.equal(closureExpired.severity, 'CRITICAL');
    assert.equal(closureExpired.dueDate, '2025-02-07');
    assert.equal(alertsRes.alertsSummary.operationalEligibility, 'BLOCKED_LEGAL');

    const communeConflict = alertsRes.alerts.find(
        (a) => a.ruleCode === 'CROSS_PILLAR_COMMUNE_CONFLICT'
    );
    assert.ok(
        communeConflict,
        'Debe emitir CROSS_PILLAR_COMMUNE_CONFLICT entre Mejillones (P4) y Antofagasta (CDV/TGR)'
    );
    assert.equal(communeConflict.severity, 'ATTENTION');
    assert.equal(communeConflict.remediationTab, 'UBICACION');
}

// ---------------------------------------------------------------------------
// Compuerta 13 (v4): Blindaje COMMUNE_CENTROID y Fix IZAJE (GO / ATTENTION / NO_GO)
// ---------------------------------------------------------------------------
async function testCompuerta13BlindajeCommuneCentroidYFixIzaje(): Promise<void> {
    assert.ok(GEO_CACHE_SCHEMA_VERSION >= 4, `GEO_CACHE_SCHEMA_VERSION debe ser >= 4, obtenido ${GEO_CACHE_SCHEMA_VERSION}`);
    assert.ok(ENV_CACHE_SCHEMA_VERSION >= 2, `ENV_CACHE_SCHEMA_VERSION debe ser >= 2, obtenido ${ENV_CACHE_SCHEMA_VERSION}`);

    // 1) Blindaje COMMUNE_CENTROID: sin elevación, sin clima, sin POIs, sin 3D Tiles
    const communeRes = await SiteGeoIntelligenceService.getOrComputeSiteIntelligence({
        projectId: 'paloma-v4-commune-shield',
        tenantId: 'acc-paloma-v4',
        commune: 'ANTOFAGASTA',
        forceRefresh: true,
    });
    assert.ok(communeRes);
    assert.equal(communeRes.precision, 'COMMUNE_CENTROID');
    assert.equal(communeRes.hasExactLocation, false);
    assert.equal(communeRes.elevationM, null, 'COMMUNE_CENTROID no debe devolver elevationM falsa');
    assert.equal(communeRes.weather, null, 'COMMUNE_CENTROID no debe devolver clima falso');
    assert.equal(communeRes.criticalPois.length, 0);
    assert.equal(communeRes.google3DTilesAvailable, false);
    assert.equal(communeRes.hipobariaDs594Active, false);

    // 2) Fix IZAJE en vivo:
    // 2a) 6 km/h actual (aunque gustMaxKph del día sea 52) -> GO
    const baseGateParams = {
        evaluationMode: 'LIVE' as const,
        nowMs: Date.UTC(2026, 11, 16, 15, 0, 0),
        windMaxKph: 18,
        gustMaxKph: 52,
        windDirectionDeg: 210,
        tempMinC: 10,
        tempMaxC: 24,
        rainMm: 0,
        snowCm: 0,
        uvMax: 8,
        thunderstormMaxPct: 0,
        elevationM: 1350,
        aridFlashFloodZone: true,
    };

    const gatesGo = evaluateMiningOperationalGates({
        ...baseGateParams,
        currentWindKph: 6,
        currentGustKph: 6,
        hourlyForecast24h: [
            {
                timeIso: '2026-12-16T16:00:00Z',
                localHourLabel: '13:00',
                temperatureC: 21,
                feelsLikeC: 21,
                windKph: 10,
                windGustKph: 16,
                windDirectionDeg: 210,
                precipitationProbPct: 0,
                rainMm: 0,
                snowCm: 0,
                thunderstormProbPct: 0,
                uvIndex: 7,
                conditionType: 'CLEAR',
                conditionText: 'Despejado',
                craneLiftGate: 'GO',
                blastingGate: 'GO',
            },
        ],
    });
    const craneGo = gatesGo.find((g) => g.code === 'CRANE_LIFT');
    assert.ok(craneGo, 'Debe evaluar compuerta CRANE_LIFT');
    assert.equal(craneGo.status, 'GO', 'Con 6 km/h actuales sin ráfagas previstas debe ser GO');

    // 2b) 6 km/h actual + ráfaga futura 48 km/h -> ATTENTION (nunca NO_GO) con summary/triggerMetric
    const gatesAttention = evaluateMiningOperationalGates({
        ...baseGateParams,
        currentWindKph: 6,
        currentGustKph: 6,
        hourlyForecast24h: [
            {
                timeIso: '2026-12-16T19:00:00Z',
                localHourLabel: '16:00',
                temperatureC: 22,
                feelsLikeC: 22,
                windKph: 26,
                windGustKph: 48,
                windDirectionDeg: 220,
                precipitationProbPct: 0,
                rainMm: 0,
                snowCm: 0,
                thunderstormProbPct: 0,
                uvIndex: 6,
                conditionType: 'WINDY',
                conditionText: 'Ventoso',
                craneLiftGate: 'NO_GO',
                blastingGate: 'GO',
            },
        ],
    });
    const craneAttention = gatesAttention.find((g) => g.code === 'CRANE_LIFT');
    assert.ok(craneAttention);
    assert.equal(
        craneAttention.status,
        'ATTENTION',
        'Con 6 km/h actual y ráfaga futura 48 km/h debe emitir ATTENTION (no NO_GO)'
    );
    assert.ok(craneAttention.summary && craneAttention.summary.includes('48'));
    assert.ok(craneAttention.triggerMetric && craneAttention.triggerMetric.includes('48'));

    // 2c) Ráfaga actual 52 km/h -> NO_GO con summary y triggerMetric verificables
    const gatesNoGo = evaluateMiningOperationalGates({
        ...baseGateParams,
        currentWindKph: 34,
        currentGustKph: 52,
    });
    const craneNoGo = gatesNoGo.find((g) => g.code === 'CRANE_LIFT');
    assert.ok(craneNoGo);
    assert.equal(craneNoGo.status, 'NO_GO', 'Con ráfaga actual 52 km/h debe emitir NO_GO');
    assert.ok(craneNoGo.summary && craneNoGo.summary.includes('52'));
    assert.ok(craneNoGo.triggerMetric && craneNoGo.triggerMetric.includes('52'));
}

function unwrapZodObjectShape(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> {
    let current: z.ZodTypeAny = schema;
    while (current instanceof z.ZodEffects) {
        current = current._def.schema;
    }
    assert.ok(current instanceof z.ZodObject, 'Schema debe envolver un ZodObject.');
    return (current as z.ZodObject<any>).shape;
}

// ---------------------------------------------------------------------------
// Compuerta 14 (v5): Registro PillarAgent y schemas exclusivos P6 vs P7
// ---------------------------------------------------------------------------
function testCompuerta14RegistroPilaresYSchemasP6P7(): void {
    const expectedPillars = [
        'P1_CDV',
        'P2_TGR',
        'P3_THIRD_PARTY',
        'P4_SERNAGEOMIN',
        'P5_KYC_CLARIFICATION',
        'P6_ENAMI',
        'P7_COMPRADORES',
    ] as const;
    assert.deepEqual(
        Object.keys(PILLAR_AGENT_REGISTRY).sort(),
        [...expectedPillars].sort(),
        'PILLAR_AGENT_REGISTRY debe definir exactamente los pilares P1..P7.'
    );
    assert.equal(normalizePillarId('P4_INSTRUMENT'), 'P4_SERNAGEOMIN');
    assert.equal(normalizePillarId('P7_OFFTAKE'), 'P7_COMPRADORES');
    assert.equal(resolvePillarAgentByCategory('ENAMI_CONTRACT').id, 'P6_ENAMI');
    assert.equal(resolvePillarAgentByCategory('PRIVATE_BUYER_CONTRACT').id, 'P7_COMPRADORES');
    assert.equal(resolvePillarAgentByCategory('RES_SERNAGEOMIN_DM').id, 'P4_SERNAGEOMIN');

    const buyerShapeKeys = Object.keys(unwrapZodObjectShape(BuyerContractAdaptiveAiSchema));
    const enamiLeakKeys = buyerShapeKeys.filter((k) => /^enami/i.test(k));
    assert.deepEqual(
        enamiLeakKeys,
        [],
        `BuyerContractAdaptiveAiSchema NO debe incluir campos enami*: ${enamiLeakKeys.join(', ')}`
    );

    const enamiShapeKeys = Object.keys(unwrapZodObjectShape(EnamiDocumentAiSchema));
    for (const requiredKey of ['plantQuotas', 'enamiPadronNumber', 'tariffScheduleRef']) {
        assert.ok(
            enamiShapeKeys.includes(requiredKey),
            `EnamiDocumentAiSchema debe incluir el campo '${requiredKey}'.`
        );
    }
}

// ---------------------------------------------------------------------------
// Compuerta 15 (v5): Routing alertas ENAMI/COMPRADORES y Plan Cierre preventivo
// ---------------------------------------------------------------------------
function testCompuerta15RoutingAlertasYPlanCierrePreventivo(): void {
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0); // 2026-12-20

    const routingEval = evaluateProjectComplianceAlerts({
        projectId: 'proj-routing-v5',
        tenantId: 'acc-routing-v5',
        nowMs,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: {
                expiryDate: '2028-12-31',
                closurePlanExpiryDate: '2027-02-03', // +45 días -> <= 60d
            },
        },
        tenures: [
            {
                id: 'ten-routing-1',
                data: {
                    concessionType: 'EXPLOITATION',
                    exploitationTitleType: 'OWNED',
                    cdvIssueDate: '2026-12-01',
                    tgrPatentCasSha256: 'a'.repeat(64),
                    tgrPatentPaidYears: [2026],
                    rolNacionalMinero: '0220174689',
                    surfaceHa: 52,
                },
            },
        ],
        offtakeDigests: [
            {
                id: 'dig-enami-1',
                data: {
                    documentCategory: 'ENAMI_CONTRACT',
                    buyerEntityName: 'ENAMI',
                    extractedDeadlines: [
                        {
                            label: 'Renovación anexo cupo ENAMI',
                            dueDate: '2026-12-30',
                            leadAlertDays: 30,
                        },
                    ],
                },
            },
            {
                id: 'dig-buyer-1',
                data: {
                    documentCategory: 'PRIVATE_BUYER_CONTRACT',
                    buyerEntityName: 'Fundición Privada SpA',
                    extractedDeadlines: [
                        {
                            label: 'Confirmación embarque comprador',
                            dueDate: '2026-12-30',
                            leadAlertDays: 30,
                        },
                    ],
                },
            },
        ],
    });

    const enamiDeadlineAlert = routingEval.alerts.find(
        (a) => a.sourceEntityId === 'dig-enami-1' && a.category === 'BUYER_CONTRACT_DEADLINE'
    );
    assert.ok(enamiDeadlineAlert, 'Debe emitir alerta para ENAMI_CONTRACT en commercial_offtake_digests.');
    assert.equal(enamiDeadlineAlert.remediationTab, 'ENAMI');

    const buyerDeadlineAlert = routingEval.alerts.find(
        (a) => a.sourceEntityId === 'dig-buyer-1' && a.category === 'BUYER_CONTRACT_DEADLINE'
    );
    assert.ok(buyerDeadlineAlert, 'Debe emitir alerta para PRIVATE_BUYER_CONTRACT en commercial_offtake_digests.');
    assert.equal(buyerDeadlineAlert.remediationTab, 'PODERES_COMPRA');

    const closure60 = routingEval.alerts.find((a) => a.ruleCode === 'CLOSURE_PLAN_EXPIRING_60D');
    assert.ok(closure60, 'Debe emitir CLOSURE_PLAN_EXPIRING_60D cuando faltan <= 60 días.');
    assert.equal(closure60.severity, 'CRITICAL');
    assert.equal(closure60.blocking, false);
    assert.equal(closure60.remediationTab, 'INSTRUMENTO');

    const eval180 = evaluateProjectComplianceAlerts({
        projectId: 'proj-closure-180',
        tenantId: 'acc-routing-v5',
        nowMs,
        projectData: {
            operationalStatus: 'ACTIVE',
            regulatoryStage: 'PROYECTO_MINERO_PEQUENA',
            sernageomin: {
                expiryDate: '2028-12-31',
                closurePlanExpiryDate: '2027-04-19', // +120 días -> <= 180d
            },
        },
        tenures: [],
    });
    const closure180 = eval180.alerts.find((a) => a.ruleCode === 'CLOSURE_PLAN_EXPIRING_180D');
    assert.ok(closure180, 'Debe emitir CLOSURE_PLAN_EXPIRING_180D cuando faltan entre 61 y 180 días.');
    assert.equal(closure180.severity, 'ATTENTION');
    assert.equal(closure180.blocking, false);
    assert.equal(closure180.remediationTab, 'INSTRUMENTO');
}

// ---------------------------------------------------------------------------
// Compuerta 16 (v5): Compat retroactiva Digest, privacidad unificada y paridad contratos
// ---------------------------------------------------------------------------
function testCompuerta16CompatDigestAdaptativoPrivacidadYParidadContratos(): void {
    const sha = 'd'.repeat(64);
    const legacyPalomaDigest = DynamicContractDigestSchema.parse({
        digestId: 'dig-paloma-legacy',
        documentCategory: 'PRIVATE_BUYER_CONTRACT',
        buyerEntityName: 'Comprador Legacy SpA',
        modality: 'Compra Directa',
        criticalFacts: [
            {
                factId: 'f-leg-1',
                section: 'OPERACION',
                label: 'Puerto de entrega',
                value: 'Antofagasta',
                severity: 'NOMINAL',
                sourcePage: 1,
                verbatimExcerpt: 'Entrega en puerto de Antofagasta.',
                confidence: 0.95,
            },
        ],
        casSha256: sha,
        originalBytes: 120000,
        optimizedBytes: 42000,
        savingsPct: 65,
    });
    assert.equal(legacyPalomaDigest.buyerEntityName, 'Comprador Legacy SpA');
    assert.equal(legacyPalomaDigest.dynamicSections, undefined);
    assert.equal(legacyPalomaDigest.keyClauses, undefined);
    assert.equal(legacyPalomaDigest.financialTerms, undefined);
    assert.equal(legacyPalomaDigest.tables, undefined);

    const adaptiveDigest = DynamicContractDigestSchema.parse({
        digestId: 'dig-adaptive-v5',
        documentCategory: 'MAQUILA_AGREEMENT',
        buyerEntityName: 'Planta Privada Norte SpA',
        modality: 'Maquila por lotes',
        contractTitle: 'Contrato Marco de Maquila 2027',
        contractTypeLabel: 'Maquila con cláusulas variables',
        documentLanguage: 'es',
        effectiveDates: {
            signedAt: '2026-12-01',
            startsAt: '2027-01-01',
            endsAt: '2027-12-31',
            renewalClause: 'Renovación tácita anual salvo aviso 60 días.',
        },
        dynamicSections: [
            {
                sectionId: 'sec-entrega',
                heading: 'Programa de entregas',
                kind: 'DELIVERY',
                isPrivateEconomic: false,
                items: [
                    {
                        factId: 'f-del-1',
                        section: 'ENTREGA',
                        label: 'Horario recepción romana',
                        value: '08:00 a 17:00',
                        severity: 'NOMINAL',
                        sourcePage: 3,
                        verbatimExcerpt: 'Recepción de lunes a viernes.',
                        confidence: 0.94,
                    },
                ],
                evidenceRef: { sourcePage: 3, verbatimExcerpt: 'Recepción de lunes a viernes.' },
            },
            {
                sectionId: 'sec-pricing',
                heading: 'Fórmula de precio',
                kind: 'PRICING',
                isPrivateEconomic: true,
                items: [],
            },
        ],
        keyClauses: [
            {
                clauseNumber: '4.1',
                title: 'Tolerancia granulométrica',
                summary: 'Máximo 12 pulgadas en chancador primario.',
                obligationParty: 'SELLER',
                isPrivateEconomic: false,
                sourcePage: 4,
            },
        ],
        financialTerms: [
            {
                label: 'TC/RC base',
                value: 'USD 85/TMS',
                unit: 'USD/TMS',
                sourcePage: 6,
            },
        ],
        tables: [
            {
                title: 'Matriz de muestreo',
                headers: ['Parámetro', 'Método'],
                rows: [['Ley Cu', 'ISO 12743']],
                isPrivateEconomic: false,
                sourcePage: 5,
            },
        ],
        deliverables: [
            {
                label: 'Guía de despacho',
                detail: 'Emisión por camión en romana',
                frequency: 'Por lote',
                sourcePage: 3,
            },
        ],
        obligations: [
            {
                party: 'SELLER',
                summary: 'Entregar lotes con trazabilidad de origen.',
                sourcePage: 4,
            },
        ],
        penalties: [
            {
                trigger: 'Contaminación fuera de norma',
                consequence: 'Rechazo del lote o cargo por reproceso.',
                isPrivateEconomic: true,
                sourcePage: 7,
            },
        ],
        criticalFacts: [],
        casSha256: sha,
        originalBytes: 240000,
        optimizedBytes: 80000,
        savingsPct: 66.67,
    });
    assert.equal(adaptiveDigest.dynamicSections?.length, 2);
    assert.equal(adaptiveDigest.keyClauses?.length, 1);
    assert.equal(adaptiveDigest.financialTerms?.length, 1);
    assert.equal(adaptiveDigest.tables?.length, 1);
    assert.equal(adaptiveDigest.dynamicSections?.[1].isPrivateEconomic, true);

    const sensitiveTerms = [
        'USD/TMS',
        'ANTICIPO',
        'TC/RC',
        'MAQUILA',
        'DEDUCCIÓN METALÚRGICA',
        'PROVISIONALIDAD',
        'REGALÍA',
        'TARIFA',
    ];
    for (const term of sensitiveTerms) {
        assert.equal(
            isPrivateEconomicFact({ label: term, value: 'Referencia contractual' }),
            true,
            `isPrivateEconomicFact debe detectar término sensible '${term}'.`
        );
    }

    const mixedFacts = [
        { id: 'pub-1', label: 'Plazo de entrega', value: '5 días hábiles' },
        { id: 'pub-2', label: 'Horario de recepción', value: '08:00 a 17:00' },
        ...sensitiveTerms.map((term, idx) => ({
            id: `priv-${idx}`,
            label: term,
            value: 'Confidencial',
        })),
    ];
    const segregated = filterPublicFactsForOperations(mixedFacts);
    assert.deepEqual(
        segregated.publicFacts.map((f) => f.id),
        ['pub-1', 'pub-2'],
        'filterPublicFactsForOperations debe conservar solo hechos operativos públicos.'
    );
    assert.equal(
        segregated.privateFacts.length,
        sensitiveTerms.length,
        'filterPublicFactsForOperations debe aislar todos los términos económicos privados.'
    );

    const coreContractsBuf = fs.readFileSync(
        path.join(REPO_ROOT, 'src/contracts/mining-projects.contracts.ts')
    );
    const webContractsBuf = fs.readFileSync(
        path.join(REPO_ROOT, 'web/src/contracts/mining-projects.contracts.ts')
    );
    assert.equal(
        coreContractsBuf.equals(webContractsBuf),
        true,
        'src/contracts/mining-projects.contracts.ts y web/src/contracts/mining-projects.contracts.ts deben ser idénticos byte-a-byte.'
    );
}

async function run(): Promise<void> {
    await testCompuerta1PecVencidoYBloqueoBypass();
    await testCompuerta2AislamientoP3VsP1CdvSlm();
    testCompuerta3DualPatenteTgrYBisiesto();
    await testCompuerta4PdfVisualHarvesterCadVectorial();
    await testCompuerta5GeodesiaPsad56CommuneCentroidYDraco();
    testCompuerta6EnamiP6Cruces();
    await testCompuerta7PoderesYSegregacionOperaciones();
    testCompuerta8ChileanLegalDateParserYDecimales();
    testCompuerta9UiLocalesSinTextoProhibido();
    await testCompuerta10CasPdfDeterministaYAntiFooter();
    testCompuerta11ParserUtmSufijoChilenoYCentroideL1L6();
    testCompuerta12ProjectConsolidationEngineP8();
    await testCompuerta13BlindajeCommuneCentroidYFixIzaje();
    testCompuerta14RegistroPilaresYSchemasP6P7();
    testCompuerta15RoutingAlertasYPlanCierrePreventivo();
    testCompuerta16CompatDigestAdaptativoPrivacidadYParidadContratos();

    console.log(
        'PASS faenas-reingenieria-pilares-paloma.test.ts: 16/16 compuertas verificadas (incl. v4 y v5).'
    );
}

run().catch((err) => {
    console.error('FAIL faenas-reingenieria-pilares-paloma.test.ts:', err);
    process.exit(1);
});
