/**
 * Test unitario Ola 2 — ConfidentialityAirlockService (Módulo-11 + no destructivo)
 * y ResilientAIClient (buildTierOrder, sin doble pasada, responseSchema/maxOutputTokens/thinkingLevel,
 * fileData gs:// y backoff exponencial con jitter).
 *
 * Ejecutar:
 *   npx ts-node src/core/__tests__/faenas-ola2-airlock.test.ts
 */

import assert from 'node:assert/strict';
import { z } from 'zod';
import {
    ConfidentialityAirlockService,
    createEphemeralLegalTokenizer,
} from '../privacy/ConfidentialityAirlockService';
import {
    type AIInferenceRequest,
    PRE_SANITIZED_PROMPT_SYMBOL,
    ResilientAIClient,
} from '../resilient-ai-client';
import { TenantMetricsService } from '../../services/tenant-metrics.service';

function testRutModulo11AndContext(): void {
    const tokenizer = createEphemeralLegalTokenizer();
    const raw = [
        'Sociedad titular RUT 76.000.000-0 y representante 12.345.678-5.',
        'Operador sin puntos RUT 76543210-3.',
        'Folio 1234567-8 y Resolución 1234567-8 con DV inválido.',
        'Resolución Exenta 1234567-4 con DV coincidente pero contexto no-RUT.',
        'Número interno sin puntos ni contexto 1234567-4.',
        'Res. Ex. 76.000.000-0 referenciada como acto administrativo.',
        'Folio 9876, RUT 76.000.000-0 válido.',
    ].join('\n');

    const tok = tokenizer.tokenize(raw);
    const lines = tok.tokenizedText.split('\n');

    // RUTs válidos Módulo-11 deben tokenizarse
    assert.ok(lines[0].includes('<<RUT_1>>'), 'RUT 76.000.000-0 con contexto RUT debe tokenizarse');
    assert.ok(lines[0].includes('<<RUT_2>>'), 'RUT 12.345.678-5 con puntos y DV válido debe tokenizarse');
    assert.equal(lines[0].includes('76.000.000-0'), false);
    assert.equal(lines[0].includes('12.345.678-5'), false);
    assert.ok(lines[1].includes('<<RUT_3>>'), 'RUT 76543210-3 sin puntos con contexto RUT y DV válido debe tokenizarse');
    assert.equal(lines[1].includes('76543210-3'), false);
    assert.ok(lines[6].includes('Folio 9876, RUT <<RUT_1>> válido.'), 'RUT válido tras coma de Folio debe reutilizar <<RUT_1>>');
    assert.ok(tok.categories.includes('RUT'));

    // Folios/resoluciones/números inválidos o con contexto NON_RUT deben quedar intactos
    assert.ok(lines[2].includes('Folio 1234567-8'), 'Folio con DV inválido NO debe tokenizarse');
    assert.ok(lines[2].includes('Resolución 1234567-8'), 'Resolución con DV inválido NO debe tokenizarse');
    assert.ok(
        lines[3].includes('Resolución Exenta 1234567-4'),
        'Resolución Exenta con DV coincidente NO debe tokenizarse'
    );
    // Regla P0 v8 Ley N° 21.719: RUT sin puntos con DV Módulo-11 válido SÍ se tokeniza salvo contexto NON_RUT
    assert.ok(
        lines[4].includes('<<RUT_4>>'),
        'RUT sin puntos con DV Módulo-11 válido (sin contexto NON_RUT) SÍ debe tokenizarse'
    );
    assert.equal(lines[4].includes('1234567-4'), false);
    assert.ok(
        lines[5].includes('Res. Ex. 76.000.000-0'),
        'Prefijo no-RUT explícito Res. Ex. NO debe tokenizarse'
    );

    // Rehidratación exacta
    const rehydrated = tokenizer.rehydrateValue({
        a: '<<RUT_1>>',
        b: '<<RUT_2>>',
        c: '<<RUT_3>>',
        d: '<<RUT_4>>',
    });
    assert.equal(rehydrated.a, '76.000.000-0');
    assert.equal(rehydrated.b, '12.345.678-5');
    assert.equal(rehydrated.c, '76543210-3');
    assert.equal(rehydrated.d, '1234567-4');
    tokenizer.destroy();

    // Scrubber determinista debe aplicar la misma regla Módulo-11 + contexto (P0 v8 Ley N° 21.719)
    const scrub = ConfidentialityAirlockService.scrubDeterministicPii(
        'Folio 1234567-8, Resolución Exenta 1234567-4, número 1234567-4, RUT 12.345.678-5, RUT 76543210-3',
        'CL'
    );
    assert.ok(scrub.scrubbed.includes('Folio 1234567-8'));
    assert.ok(scrub.scrubbed.includes('Resolución Exenta 1234567-4'));
    assert.equal(
        scrub.scrubbed.includes('número 1234567-4'),
        false,
        'RUT sin puntos con DV Módulo-11 válido sin contexto NON_RUT debe redactarse'
    );
    assert.equal(scrub.scrubbed.includes('12.345.678-5'), false);
    assert.equal(scrub.scrubbed.includes('76543210-3'), false);
    assert.ok(scrub.redactedCategories.includes('RUT_IDENTIFICADOR'));

    // Si solo hay folios inválidos o contexto NON_RUT (ROL/UTM/Folio), no debe reportar categoría RUT_IDENTIFICADOR
    const onlyInvalid = ConfidentialityAirlockService.scrubDeterministicPii(
        'Folio 1234567-8 / Resolución 1234567-8 / ROL 1234567-4',
        'CL'
    );
    assert.equal(onlyInvalid.redactedCategories.includes('RUT_IDENTIFICADOR'), false);
    assert.ok(onlyInvalid.scrubbed.includes('ROL 1234567-4'));

    // Un candidato sin puntos con DV Módulo-11 válido en tabla (sin prefijo NON_RUT) SÍ se redacta
    const tableUnpunctuatedRut = ConfidentialityAirlockService.scrubDeterministicPii(
        'Folio 1234567-8 / Resolución 1234567-8 / 1234567-4',
        'CL'
    );
    assert.ok(tableUnpunctuatedRut.redactedCategories.includes('RUT_IDENTIFICADOR'));
    assert.equal(tableUnpunctuatedRut.scrubbed.includes('1234567-4'), false);
    assert.ok(tableUnpunctuatedRut.scrubbed.includes('Folio 1234567-8'));
    assert.ok(tableUnpunctuatedRut.scrubbed.includes('Resolución 1234567-8'));

    // Fail-closed Ley N° 21.719: prefijo explícito `rut ` con DV mal tipeado debe redactarse sin tocar folios/resoluciones
    const mistypedWithPrefix = ConfidentialityAirlockService.scrubDeterministicPii(
        'consulta rut 12.345.678-9 | Folio 1234567-8 | Resolución 1234567-8',
        'CL'
    );
    assert.equal(
        mistypedWithPrefix.scrubbed.includes('12.345.678-9'),
        false,
        'RUT mal tipeado con prefijo explícito `rut ` debe redactarse fail-closed'
    );
    assert.ok(mistypedWithPrefix.redactedCategories.includes('RUT_IDENTIFICADOR'));
    assert.ok(mistypedWithPrefix.scrubbed.includes('Folio 1234567-8'));
    assert.ok(mistypedWithPrefix.scrubbed.includes('Resolución 1234567-8'));
}

function testNonDestructiveContratoAndSerial(): void {
    const sample = [
        'Referencia legal: CONTRATO 18248 y contrato 2022 de arriendo.',
        'Referencia comercial: CONTRATO-ENAMI-2026-091, CONTRATO N° 2026-091, OC-445566 y PO-2025-001.',
        'Domicilio legal: Camino Público S/N 1234, Ruta 5 Norte S/N 1200, Local S/N 18248.',
        'Placa técnica: S/N: CAT123456 y N° de serie: AB98765.',
    ].join('\n');

    const tokenizer = createEphemeralLegalTokenizer();
    const tok = tokenizer.tokenize(sample);
    assert.ok(tok.tokenizedText.includes('CONTRATO 18248'), 'Tokenizer no debe destruir CONTRATO 18248');
    assert.ok(tok.tokenizedText.includes('contrato 2022'), 'Tokenizer no debe destruir contrato 2022');
    assert.equal(tok.tokenizedText.includes('CONTRATO-ENAMI-2026-091'), false);
    assert.equal(tok.tokenizedText.includes('CONTRATO N° 2026-091'), false);
    assert.equal(tok.tokenizedText.includes('OC-445566'), false);
    assert.equal(tok.tokenizedText.includes('PO-2025-001'), false);
    assert.ok(tok.tokenizedText.includes('Camino Público S/N 1234'));
    tokenizer.destroy();

    const scrub = ConfidentialityAirlockService.scrubDeterministicPii(sample, 'CL');
    assert.ok(scrub.scrubbed.includes('CONTRATO 18248'), 'Scrubber no debe destruir CONTRATO 18248');
    assert.ok(scrub.scrubbed.includes('contrato 2022'), 'Scrubber no debe destruir contrato 2022');
    assert.equal(scrub.scrubbed.includes('CONTRATO-ENAMI-2026-091'), false);
    assert.equal(scrub.scrubbed.includes('CONTRATO N° 2026-091'), false);
    assert.equal(scrub.scrubbed.includes('OC-445566'), false);
    assert.equal(scrub.scrubbed.includes('PO-2025-001'), false);

    assert.ok(scrub.scrubbed.includes('Camino Público S/N 1234'), 'Domicilio S/N 1234 debe quedar intacto');
    assert.ok(scrub.scrubbed.includes('Ruta 5 Norte S/N 1200'), 'Domicilio S/N 1200 debe quedar intacto');
    assert.ok(scrub.scrubbed.includes('Local S/N 18248'), 'Domicilio S/N 18248 debe quedar intacto');

    assert.equal(scrub.scrubbed.includes('CAT123456'), false, 'Serie tras S/N: debe redactarse');
    assert.ok(scrub.scrubbed.includes('S/N: [SERIE_UNIDAD_RESERVADA]'), 'Debe preservar etiqueta S/N:');
    assert.equal(scrub.scrubbed.includes('AB98765'), false, 'Serie tras N° de serie: debe redactarse');
    assert.ok(scrub.scrubbed.includes('N° de serie: [SERIE_UNIDAD_RESERVADA]'));
}

function testBuildTierOrderAndBackoff(): void {
    assert.deepEqual(ResilientAIClient.buildTierOrder('SECONDARY'), [
        'SECONDARY',
        'PRIMARY',
        'ANCHOR_HA',
    ]);
    assert.deepEqual(ResilientAIClient.buildTierOrder('PRIMARY'), [
        'PRIMARY',
        'SECONDARY',
        'ANCHOR_HA',
    ]);
    assert.deepEqual(ResilientAIClient.buildTierOrder('ANCHOR_HA'), [
        'ANCHOR_HA',
        'SECONDARY',
    ]);

    for (let n = 0; n <= 6; n++) {
        const expectedBase = Math.min(32000, 2000 * Math.pow(2, n));
        for (let i = 0; i < 10; i++) {
            const delay = ResilientAIClient.computeBackoffMs(n);
            assert.ok(
                delay >= expectedBase && delay <= expectedBase + 1000,
                `Backoff n=${n} fuera de rango: ${delay} (esperado [${expectedBase}, ${expectedBase + 1000}])`
            );
        }
    }
}

async function testGenerateNoDoublePassAndParams(): Promise<void> {
    const origGetSdkClient = (ResilientAIClient as any).getSDKClient;
    const origAssertPaidTier = (ResilientAIClient as any).assertPaidTierCdpa;
    const origEnrichPilot = (ResilientAIClient as any).enrichSystemInstructionWithPilotFeedback;
    const origRecordAiUsage = TenantMetricsService.recordAiUsage;
    const calls: Array<{ parts: any[]; config: Record<string, any> }> = [];

    (ResilientAIClient as any).assertPaidTierCdpa = async () => {};
    (ResilientAIClient as any).enrichSystemInstructionWithPilotFeedback = async (
        _module: string,
        baseInstruction?: string
    ) => baseInstruction;
    (TenantMetricsService as any).recordAiUsage = async () => {};
    (ResilientAIClient as any).getSDKClient = async () => ({
        models: {
            generateContent: async (args: any) => {
                calls.push({
                    parts: args?.contents?.[0]?.parts || [],
                    config: args?.config || {},
                });
                return {
                    text: JSON.stringify({ ok: true }),
                    candidates: [{ groundingMetadata: {} }],
                };
            },
        },
    });

    try {
        const examplePrompt =
            'Extrae datos <<RUT_1>> usando formato {"utmCoordinate":"7.416.719 N - 375.931 E PSAD56 Huso 19"}';
        const sampleSchema = {
            type: 'OBJECT',
            properties: { ok: { type: 'BOOLEAN' } },
            required: ['ok'],
        };

        // 1. Con promptPreSanitized: true -> ejemplo UTM intacto + schema/maxOutputTokens/thinkingLevel/fileParts + useGoogleSearch=false
        await ResilientAIClient.generate({
            module: 'core',
            tenantId: 'acc-test-ola2',
            dataClassification: 'TENANT_PRIVATE',
            countryCode: 'CL',
            temperature: 0,
            promptPreSanitized: true,
            preferredTier: 'SECONDARY',
            thinkingLevel: 'medium',
            maxOutputTokens: 4096,
            responseMimeType: 'application/json',
            responseSchema: sampleSchema,
            fileParts: [
                {
                    fileUri: 'gs://minreport-8f2a8-cas/cas_blobs/tenants/acc-test-ola2/sample.pdf',
                    mimeType: 'application/pdf',
                },
            ],
            prompt: examplePrompt,
        });

        assert.equal(calls.length, 1);
        const call1Text = calls[0].parts.find((p) => typeof p.text === 'string')?.text || '';
        assert.ok(
            call1Text.includes('7.416.719 N - 375.931 E'),
            'Ejemplo UTM en prompt pre-saneado debe permanecer intacto tras generate()'
        );
        assert.ok(
            calls[0].parts.some(
                (p) =>
                    p.fileData?.fileUri ===
                        'gs://minreport-8f2a8-cas/cas_blobs/tenants/acc-test-ola2/sample.pdf' &&
                    p.fileData?.mimeType === 'application/pdf'
            ),
            'fileParts gs:// debe enviarse como fileData intacto'
        );
        assert.equal(calls[0].config.maxOutputTokens, 4096);
        assert.deepEqual(calls[0].config.responseSchema, sampleSchema);
        assert.equal(calls[0].config.tools, undefined, 'useGoogleSearch debe ser false por defecto');
        assert.ok(calls[0].config.thinkingConfig?.thinkingLevel, 'thinkingLevel explícito debe aplicarse');

        // 2. Con símbolo interno markRequestPreSanitized() vía generateStructured() y sin thinkingLevel explícito -> default 'low' (no MINIMAL)
        const markedReq: AIInferenceRequest = ResilientAIClient.markRequestPreSanitized({
            module: 'core' as const,
            tenantId: 'acc-test-ola2',
            dataClassification: 'TENANT_PRIVATE' as const,
            countryCode: 'CL',
            temperature: 0,
            prompt: examplePrompt,
        });
        assert.equal(markedReq[PRE_SANITIZED_PROMPT_SYMBOL], true);
        assert.equal(
            Object.keys(markedReq).includes('promptPreSanitized'),
            false,
            'Marcador símbolo debe ser no enumerable'
        );

        await ResilientAIClient.generateStructured(markedReq, z.object({ ok: z.boolean() }));
        assert.equal(calls.length, 2);
        const call2Text = calls[1].parts.find((p) => typeof p.text === 'string')?.text || '';
        assert.ok(
            call2Text.includes('7.416.719 N - 375.931 E'),
            'Ejemplo UTM marcado con símbolo debe permanecer intacto tras generateStructured()'
        );
        assert.equal(calls[1].config.tools, undefined);
        assert.equal(
            String(calls[1].config.thinkingConfig?.thinkingLevel || '').toUpperCase(),
            'LOW',
            'TENANT_PRIVATE JSON sin thinkingLevel explícito no debe caer a MINIMAL'
        );

        // 3. Sin marcador -> doble pasada/esclusa siempre activa por defecto
        await ResilientAIClient.generate({
            module: 'core',
            tenantId: 'acc-test-ola2',
            dataClassification: 'TENANT_PRIVATE',
            countryCode: 'CL',
            temperature: 0,
            prompt: examplePrompt,
        });
        const call3Text = calls[2].parts.find((p) => typeof p.text === 'string')?.text || '';
        assert.equal(
            call3Text.includes('7.416.719 N - 375.931 E'),
            false,
            'Sin flag pre-saneado, generate() debe seguir sanitizando UTM por seguridad'
        );
        assert.ok(call3Text.includes('[UTM_FAENA_RESERVADA]'));

        // 4. Fail-closed Ley N° 21.719: incluso con promptPreSanitized: true, useGoogleSearch: true SIEMPRE sanitiza
        await ResilientAIClient.generate({
            module: 'core',
            tenantId: 'acc-test-ola2',
            countryCode: 'CL',
            temperature: 0,
            promptPreSanitized: true,
            useGoogleSearch: true,
            bypassCache: true,
            prompt: examplePrompt,
        });
        const call4Text = calls[3].parts.find((p) => typeof p.text === 'string')?.text || '';
        assert.equal(
            call4Text.includes('7.416.719 N - 375.931 E'),
            false,
            'Con useGoogleSearch=true nunca se debe omitir scrubDeterministicPii'
        );
    } finally {
        (ResilientAIClient as any).getSDKClient = origGetSdkClient;
        (ResilientAIClient as any).assertPaidTierCdpa = origAssertPaidTier;
        (ResilientAIClient as any).enrichSystemInstructionWithPilotFeedback = origEnrichPilot;
        (TenantMetricsService as any).recordAiUsage = origRecordAiUsage;
    }
}

async function main(): Promise<void> {
    testRutModulo11AndContext();
    console.log('✓ [1/4] Airlock RUT Módulo-11 + contexto OK');

    testNonDestructiveContratoAndSerial();
    console.log('✓ [2/4] Airlock CONTRATO y S/N no destructivos OK');

    testBuildTierOrderAndBackoff();
    console.log('✓ [3/4] ResilientAIClient buildTierOrder + backoff OK');

    await testGenerateNoDoublePassAndParams();
    console.log('✓ [4/4] ResilientAIClient sin doble pasada + params + fileData OK');

    console.log('ALL faenas-ola2-airlock TESTS PASSED');
    process.exit(0);
}

main().catch((err) => {
    console.error('❌ faenas-ola2-airlock FAILED:', err);
    process.exit(1);
});
