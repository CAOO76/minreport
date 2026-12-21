/**
 * Test unitario Ola 5 — Módulos IA Ad Hoc:
 * 1) VerbatimFieldVerifier: segunda pasada determinista + focalizada solo en campos
 *    críticos con confianza real `< 0.80` o `null` y cita presente; omite alta confianza
 *    y no-críticos; detecta discrepancias en `verbatimExcerpt`.
 * 2) DocumentEmbeddingDedupeService: similitud coseno, detección de versiones sucesivas
 *    (`>= 0.92`), agrupación de adendas/anexos (`>= 0.82`) y aislamiento estricto multi-tenant.
 *
 * Ejecutar:
 *   npx ts-node src/core/__tests__/faenas-ola5-ai-adhoc.test.ts
 */

import assert from 'node:assert/strict';
import {
    VerbatimFieldVerifier,
    type VerbatimModelInvokerInput,
    runDeterministicExcerptCheck,
} from '../mining/verification/VerbatimFieldVerifier';
import {
    DOCUMENT_EMBEDDING_DIMENSION,
    DocumentEmbeddingDedupeService,
    cosineSimilarity,
} from '../mining/verification/DocumentEmbeddingDedupeService';

function buildUnitVector(dim: number, weights: Record<number, number>): number[] {
    const vec = new Array<number>(dim).fill(0);
    for (const [idxStr, val] of Object.entries(weights)) {
        vec[Number(idxStr)] = val;
    }
    const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
    return norm === 0 ? vec : vec.map((v) => v / norm);
}

/** Construye un vector unitario con similitud coseno exacta `targetCos` respecto de `base` (e0). */
function buildVectorAtCosine(dim: number, targetCos: number, orthoIndex: number): number[] {
    const sin = Math.sqrt(Math.max(0, 1 - targetCos * targetCos));
    return buildUnitVector(dim, { 0: targetCos, [orthoIndex]: sin });
}

async function testVerbatimFieldVerifierGatingAndDiscrepancies(): Promise<void> {
    const capturedCalls: VerbatimModelInvokerInput[] = [];

    const verifier = new VerbatimFieldVerifier({
        tenantId: 'tenant-faena-a',
        modelInvoker: async (input) => {
            capturedCalls.push(input);
            if (input.fieldPath === 'instrument.expiryDate') {
                return {
                    verdict: 'DISCREPANCY',
                    excerptSupportsValue: false,
                    suggestedValue: '2027-06-30',
                    rationale: 'La cita indica 30 de junio de 2027 y no 2029-06-30.',
                };
            }
            if (input.fieldPath === 'tgrPatent.totalPagadoClp') {
                return {
                    verdict: 'CONFIRMED',
                    excerptSupportsValue: true,
                    suggestedValue: null,
                    rationale: 'El monto CLP coincide con el comprobante citado.',
                };
            }
            return {
                verdict: 'CONFIRMED',
                excerptSupportsValue: true,
                suggestedValue: null,
                rationale: 'Valor respaldado literalmente por la cita.',
            };
        },
    });

    // 1. Campo crítico con confianza alta (>= 0.80) -> DEBE omitirse (0 llamadas)
    const highConf = await verifier.verifyField({
        fieldPath: 'instrument.authorizedMonthlyTpm',
        value: '850',
        unit: 'TPM',
        verbatimExcerpt: 'Capacidad autorizada de 850 toneladas por mes.',
        confidence: 0.91,
    });
    assert.equal(highConf.verdict, 'SKIPPED');
    assert.equal(highConf.modelCalled, false);
    assert.equal(highConf.skipReason, 'CONFIDENCE_SUFFICIENT');

    // 2. Campo crítico con confianza exacta en umbral (0.80) -> DEBE omitirse
    const thresholdConf = await verifier.verifyField({
        fieldPath: 'tenure.ownerTaxId',
        value: '76.000.000-0',
        verbatimExcerpt: 'Titular RUT 76.000.000-0 según inscripción.',
        confidence: 0.8,
    });
    assert.equal(thresholdConf.verdict, 'SKIPPED');
    assert.equal(thresholdConf.modelCalled, false);

    // 3. Campo NO crítico con confianza baja y cita -> DEBE omitirse
    const nonCritical = await verifier.verifyField({
        fieldPath: 'tenure.concessionName',
        value: 'SANTA TERESA 1',
        verbatimExcerpt: 'Concesión minera denominada SANTA TERESA 1.',
        confidence: 0.35,
    });
    assert.equal(nonCritical.verdict, 'SKIPPED');
    assert.equal(nonCritical.modelCalled, false);
    assert.equal(nonCritical.skipReason, 'NOT_CRITICAL');

    // 4. Campo crítico con confianza null pero SIN verbatimExcerpt -> DEBE omitirse
    const missingExcerpt = await verifier.verifyField({
        fieldPath: 'tenure.rolNacionalMinero',
        value: '04101-1234-5',
        verbatimExcerpt: '   ',
        confidence: null,
    });
    assert.equal(missingExcerpt.verdict, 'SKIPPED');
    assert.equal(missingExcerpt.modelCalled, false);
    assert.equal(missingExcerpt.skipReason, 'MISSING_EXCERPT');

    assert.equal(capturedCalls.length, 0, 'Ningún caso omitido debe invocar el modelo');

    // 5. Campo crítico con confianza baja y discrepancia de fecha en verbatimExcerpt -> DISCREPANCY
    const expiryMismatch = await verifier.verifyField({
        fieldPath: 'instrument.expiryDate',
        value: '2029-06-30',
        verbatimExcerpt: 'Vigencia aprobada hasta el 30 de junio de 2027 según resolución.',
        confidence: 0.62,
    });
    assert.equal(expiryMismatch.modelCalled, true);
    assert.equal(expiryMismatch.verdict, 'DISCREPANCY');
    assert.equal(expiryMismatch.requiresManualReview, true);
    assert.equal(expiryMismatch.deterministicCheck?.status, 'MISMATCH');
    assert.equal(expiryMismatch.suggestedValue, '2027-06-30');

    // 6. Verificar parámetros seguros en la llamada al cliente resiliente
    const expiryReq = capturedCalls[0].request;
    assert.equal(expiryReq.thinkingLevel, 'low');
    assert.equal(expiryReq.useGoogleSearch, false);
    assert.equal(expiryReq.useUrlContext, false);
    assert.equal(expiryReq.dataClassification, 'TENANT_PRIVATE');
    assert.equal(expiryReq.bypassCache, true);
    assert.equal(expiryReq.tenantId, 'tenant-faena-a');

    // 7. Campo crítico RUT (ownerTaxId) con confianza null y MATCH determinista -> cortocircuito 0-tokens
    const rutCheck = await verifier.verifyField({
        fieldPath: 'tenure.ownerTaxId',
        value: '76.000.000-0',
        verbatimExcerpt: 'Propiedad inscrita a nombre de titular RUT 76.000.000-0.',
        confidence: null,
    });
    assert.equal(rutCheck.triggered, true);
    assert.equal(rutCheck.modelCalled, false, 'MATCH determinista debe cortocircuitar con 0 tokens');
    assert.equal(rutCheck.verdict, 'CONFIRMED');
    assert.equal(rutCheck.requiresManualReview, false);
    assert.equal(rutCheck.deterministicCheck?.status, 'MATCH');

    // 7b. Campo crítico RUT con MISMATCH determinista -> invoca modelo con RUT tokenizado (Ley N° 21.719)
    const rutMismatchCallsBefore = capturedCalls.length;
    const rutMismatchCheck = await verifier.verifyField({
        fieldPath: 'tenure.ownerTaxId',
        value: '76.000.000-0',
        verbatimExcerpt: 'Propiedad inscrita a nombre de titular RUT 12.345.678-5.',
        confidence: null,
    });
    assert.equal(rutMismatchCheck.modelCalled, true);
    assert.equal(rutMismatchCheck.deterministicCheck?.status, 'MISMATCH');
    assert.equal(rutMismatchCheck.verdict, 'DISCREPANCY');
    assert.equal(rutMismatchCheck.requiresManualReview, true);
    assert.equal(
        capturedCalls[rutMismatchCallsBefore].request.prompt.includes('76.000.000-0'),
        false,
        'El RUT propuesto debe tokenizarse antes de salir en el prompt (Ley N° 21.719)'
    );
    assert.equal(
        capturedCalls[rutMismatchCallsBefore].request.prompt.includes('12.345.678-5'),
        false,
        'El RUT de la cita debe tokenizarse antes de salir en el prompt (Ley N° 21.719)'
    );

    // 7c. Campo crítico RUT con INVALID_FORMAT determinista -> cortocircuito 0-tokens fail-closed
    const rutInvalidCallsBefore = capturedCalls.length;
    const rutInvalidCheck = await verifier.verifyField({
        fieldPath: 'tenure.ownerTaxId',
        value: '76.000.000-9',
        verbatimExcerpt: 'Propiedad inscrita a nombre de titular RUT 76.000.000-0.',
        confidence: null,
    });
    assert.equal(rutInvalidCheck.triggered, true);
    assert.equal(
        rutInvalidCheck.modelCalled,
        false,
        'INVALID_FORMAT determinista debe cortocircuitar con 0 tokens'
    );
    assert.equal(rutInvalidCheck.deterministicCheck?.status, 'INVALID_FORMAT');
    assert.equal(rutInvalidCheck.verdict, 'DISCREPANCY');
    assert.equal(rutInvalidCheck.requiresManualReview, true);
    assert.equal(capturedCalls.length, rutInvalidCallsBefore);

    // 8. Campo crítico CLP con confianza null y MATCH determinista -> cortocircuito 0-tokens
    const clpCheck = await verifier.verifyField({
        fieldPath: 'tgrPatent.totalPagadoClp',
        value: '1250000',
        unit: 'CLP',
        verbatimExcerpt: 'Total pagado en tesorería: $ 1.250.000 CLP.',
        confidence: null,
    });
    assert.equal(clpCheck.triggered, true);
    assert.equal(clpCheck.modelCalled, false, 'MATCH determinista CLP debe cortocircuitar con 0 tokens');
    assert.equal(clpCheck.verdict, 'CONFIRMED');
    assert.equal(clpCheck.requiresManualReview, false);
    assert.equal(clpCheck.deterministicCheck?.status, 'MATCH');

    // 9. Fail-closed determinista: aunque el modelo dijera CONFIRMED, mismatch numérico (TPM) prevalece
    const tpmFailClosed = await verifier.verifyField({
        fieldPath: 'instrument.authorizedMonthlyTpm',
        value: '1500',
        unit: 'TPM',
        verbatimExcerpt: 'Se autoriza una explotación máxima de 950 tpm mensuales.',
        confidence: 0.45,
    });
    assert.equal(tpmFailClosed.modelCalled, true);
    assert.equal(tpmFailClosed.deterministicCheck?.status, 'MISMATCH');
    assert.equal(tpmFailClosed.verdict, 'DISCREPANCY');
    assert.equal(tpmFailClosed.requiresManualReview, true);

    // 10. Rol Nacional Minero determinista puro
    const rolMatch = runDeterministicExcerptCheck(
        {
            fieldPath: 'tenure.rolNacionalMinero',
            value: '04101-1234-5',
            verbatimExcerpt: 'Concesión individualizada bajo ROL 04101-1234-5 de Copiapó.',
            confidence: null,
        },
        'rolNacionalMinero'
    );
    assert.equal(rolMatch.status, 'MATCH');

    // 11. Discrepancia de moneda USD vs CLP
    const currencyMismatch = runDeterministicExcerptCheck(
        {
            fieldPath: 'contract.amountUsd',
            value: '50000',
            unit: 'USD',
            verbatimExcerpt: 'Monto pactado de $50.000 CLP por servicio.',
            confidence: 0.5,
        },
        'monetaryAmount'
    );
    assert.equal(currencyMismatch.status, 'MISMATCH');
    assert.equal(currencyMismatch.reasonCode, 'MONETARY_CURRENCY_MISMATCH');

    // 12. Verificación por lote reporta exactamente las llamadas realizadas
    const batch = await verifier.verifyFields([
        {
            fieldPath: 'tenure.concessionName',
            value: 'AURORA',
            verbatimExcerpt: 'Concesión AURORA.',
            confidence: 0.2,
        },
        {
            fieldPath: 'instrument.expiryDate',
            value: '2029-06-30',
            verbatimExcerpt: 'Vigencia hasta el 30 de junio de 2027.',
            confidence: 0.5,
        },
        {
            fieldPath: 'tgrPatent.totalPagadoClp',
            value: '1250000',
            unit: 'CLP',
            verbatimExcerpt: 'Total pagado: $ 1.250.000 CLP.',
            confidence: 0.95,
        },
    ]);
    assert.equal(batch.modelCallsExecuted, 1);
    assert.equal(batch.discrepancies.length, 1);
    assert.equal(batch.discrepancies[0].fieldPath, 'instrument.expiryDate');
}

async function testDocumentEmbeddingDedupeAndTenantIsolation(): Promise<void> {
    const dim = DOCUMENT_EMBEDDING_DIMENSION;
    const embedCalls: Array<{ text: string; tenantId?: string; dim?: number }> = [];

    const service = new DocumentEmbeddingDedupeService({
        embedFn: async (text, opts) => {
            embedCalls.push({
                text,
                tenantId: opts.tenantId,
                dim: opts.outputDimensionality,
            });
            if (text.includes('v2')) return buildVectorAtCosine(dim, 0.95, 1);
            return buildUnitVector(dim, { 0: 1 });
        },
    });

    // Cosine similarity básica
    const baseVec = buildUnitVector(dim, { 0: 1 });
    const vSuccessor = buildVectorAtCosine(dim, 0.95, 1);
    const vAddendum = buildVectorAtCosine(dim, 0.85, 2);
    const vUnrelated = buildVectorAtCosine(dim, 0.4, 3);
    assert.ok(Math.abs(cosineSimilarity(baseVec, vSuccessor) - 0.95) < 1e-6);
    assert.ok(Math.abs(cosineSimilarity(baseVec, vAddendum) - 0.85) < 1e-6);
    assert.throws(() => cosineSimilarity([1, 0], [1, 0, 0]), /EMBEDDING_DIMENSION_MISMATCH/);

    // Embed scoped strictly by tenantId + 768d
    const embeddedCandidate = await service.embedDocument({
        tenantId: 'tenant-alpha',
        documentId: 'doc-pec-v2',
        title: 'Contrato Compra v2',
        category: 'OFFTAKE',
        text: 'Contrato de compraventa de minerales v2',
    });
    assert.equal(embeddedCandidate.tenantId, 'tenant-alpha');
    assert.equal(embeddedCandidate.embedding.length, dim);
    assert.equal(embedCalls[0].tenantId, 'tenant-alpha');
    assert.equal(embedCalls[0].dim, 768);

    // Rechazar tenantId vacío
    await assert.rejects(
        () =>
            service.embedDocument({
                tenantId: '   ',
                documentId: 'x',
                text: 'texto',
            }),
        /TENANT_ID_REQUIRED/
    );

    // Buscar matches: debe detectar v1 como sucesor/duplicado, adenda como afín,
    // y BLOQUEAR/AISLAR un documento idéntico (sim = 1.0) de otro tenant
    const matches = service.findVersionAndAffinityMatches({
        tenantId: 'tenant-alpha',
        candidate: {
            documentId: 'doc-pec-v2',
            tenantId: 'tenant-alpha',
            title: 'PEC v2',
            embedding: vSuccessor,
        },
        existing: [
            {
                documentId: 'doc-pec-v1',
                tenantId: 'tenant-alpha',
                title: 'PEC v1',
                embedding: baseVec,
            },
            {
                documentId: 'doc-anexo-1',
                tenantId: 'tenant-alpha',
                title: 'Anexo 1 Tarifa',
                embedding: vAddendum,
            },
            {
                documentId: 'doc-otro-tema',
                tenantId: 'tenant-alpha',
                title: 'Plano acceso',
                embedding: vUnrelated,
            },
            {
                documentId: 'doc-foreign-secret',
                tenantId: 'tenant-beta',
                title: 'Documento secreto otro cliente',
                embedding: vSuccessor,
            },
        ],
    });

    assert.equal(matches.blockedCrossTenantCount, 1, 'Debe aislar el documento de tenant-beta');
    assert.equal(matches.possibleDuplicatesOrSuccessors.length, 1);
    assert.equal(matches.possibleDuplicatesOrSuccessors[0].documentId, 'doc-pec-v1');
    assert.ok(matches.possibleDuplicatesOrSuccessors[0].similarity >= 0.92);

    // Verificar relación entre base y adenda (0.85) directamente
    const addendumMatch = service.findVersionAndAffinityMatches({
        tenantId: 'tenant-alpha',
        candidate: {
            documentId: 'doc-pec-v1',
            tenantId: 'tenant-alpha',
            embedding: baseVec,
        },
        existing: [
            {
                documentId: 'doc-anexo-1',
                tenantId: 'tenant-alpha',
                embedding: vAddendum,
            },
            {
                documentId: 'doc-foreign-leak',
                tenantId: 'tenant-beta',
                embedding: baseVec,
            },
        ],
    });
    assert.equal(addendumMatch.possibleDuplicatesOrSuccessors.length, 0);
    assert.equal(addendumMatch.relatedAddendaOrAnnexes.length, 1);
    assert.equal(addendumMatch.relatedAddendaOrAnnexes[0].documentId, 'doc-anexo-1');
    assert.equal(addendumMatch.blockedCrossTenantCount, 1);

    // Rechazar candidato de otro tenant
    assert.throws(
        () =>
            service.findVersionAndAffinityMatches({
                tenantId: 'tenant-alpha',
                candidate: {
                    documentId: 'foreign-cand',
                    tenantId: 'tenant-beta',
                    embedding: baseVec,
                },
                existing: [],
            }),
        /CROSS_TENANT_ACCESS_BLOCKED/
    );

    // Modo strictTenantAssertion bloquea con excepción si se mezcla un tenant ajeno
    assert.throws(
        () =>
            service.findVersionAndAffinityMatches({
                tenantId: 'tenant-alpha',
                strictTenantAssertion: true,
                candidate: {
                    documentId: 'doc-pec-v1',
                    tenantId: 'tenant-alpha',
                    embedding: baseVec,
                },
                existing: [
                    {
                        documentId: 'doc-foreign',
                        tenantId: 'tenant-beta',
                        embedding: baseVec,
                    },
                ],
            }),
        /CROSS_TENANT_ACCESS_BLOCKED/
    );

    // Clustering semántico por afinidad (>= 0.82) y detección de duplicados (>= 0.92) sin mezclar tenants
    const clustering = service.clusterDocumentsByAffinity({
        tenantId: 'tenant-alpha',
        documents: [
            { documentId: 'a-v1', tenantId: 'tenant-alpha', embedding: baseVec },
            { documentId: 'a-v2', tenantId: 'tenant-alpha', embedding: vSuccessor },
            { documentId: 'a-anexo', tenantId: 'tenant-alpha', embedding: vAddendum },
            { documentId: 'a-otro', tenantId: 'tenant-alpha', embedding: vUnrelated },
            { documentId: 'b-leaked', tenantId: 'tenant-beta', embedding: baseVec },
        ],
    });
    assert.equal(clustering.blockedCrossTenantCount, 1);
    assert.equal(clustering.duplicatePairs.length, 1);
    assert.deepEqual(
        [
            clustering.duplicatePairs[0].sourceDocumentId,
            clustering.duplicatePairs[0].targetDocumentId,
        ].sort(),
        ['a-v1', 'a-v2']
    );
    assert.equal(clustering.clusters.length, 2);
    assert.deepEqual(clustering.clusters[0].documentIds.sort(), ['a-anexo', 'a-v1', 'a-v2']);
    assert.equal(clustering.clusters[0].containsDuplicateOrSuccessor, true);
    assert.deepEqual(clustering.clusters[1].documentIds, ['a-otro']);
    assert.equal(
        clustering.clusters.some((c) => c.documentIds.includes('b-leaked')),
        false,
        'Ningún cluster de tenant-alpha debe incluir documentos de tenant-beta'
    );
}

async function main(): Promise<void> {
    await testVerbatimFieldVerifierGatingAndDiscrepancies();
    await testDocumentEmbeddingDedupeAndTenantIsolation();
    console.log('PASS: faenas-ola5-ai-adhoc.test.ts');
    process.exit(0);
}

main().catch((err) => {
    console.error('FAIL: faenas-ola5-ai-adhoc.test.ts', err);
    process.exit(1);
});
