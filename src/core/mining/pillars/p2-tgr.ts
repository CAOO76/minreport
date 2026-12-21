import {
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
} from '../../../contracts/mining-projects.contracts';
import { validateTaxId } from '../../../utils/taxIdValidator';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { type InlineMediaPart } from '../../resilient-ai-client';
import {
    P2TgrOnlyAiSchema,
    type ExtractedLocationHints,
    type LegalDeterministicValidationReport,
    type MiningDocumentExtractionContext,
    type MiningDocumentExtractionResult,
} from './schemas';
import {
    buildFindingFromCrossCheckFlag,
    buildMissingCriticalFinding,
    deduplicatePillarFindings,
} from './registry';
import {
    enrichDeadlinesWithEvidenceRef,
    enrichFactsWithEvidenceRef,
    rehydrateAndSanitizeLocationHints,
    runSegmentedOrSingleStructuredExtraction,
} from './shared';
import {
    detectTgrDocumentSubtype,
    enrichTgrPatentFromRawText,
    formatChileanRutIfValid,
    normalizeTgrSlotHint,
    type TgrDocSubtype,
} from './p2-tgr-parser';

export { detectTgrDocumentSubtype, enrichTgrPatentFromRawText, type TgrDocSubtype };

export async function runP2TgrDualExtractor(params: {
    pdfBuffer: Buffer;
    pages: ExtractedPdfPageText[];
    singlePassMedia: InlineMediaPart[];
    rawNativeCombined: string;
    tokenizer: EphemeralLegalTokenizer;
    ctx: MiningDocumentExtractionContext;
    classification: { confidence: number; engineUsed: string };
    casMetadata: MiningDocumentExtractionResult['casMetadata'];
    pageStats: MiningDocumentExtractionResult['pageStats'];
}): Promise<MiningDocumentExtractionResult> {
    const {
        pdfBuffer,
        pages,
        singlePassMedia,
        rawNativeCombined,
        tokenizer,
        ctx,
        classification,
        casMetadata,
        pageStats,
    } = params;

    const slotHintNormalized = normalizeTgrSlotHint(ctx.slotHint);
    const truncatedCollections: string[] = Array.isArray(ctx.truncatedCollections)
        ? [...ctx.truncatedCollections]
        : [];

    const { data: rawLegalData, windowStats } = await runSegmentedOrSingleStructuredExtraction({
        tenantId: ctx.tenantId,
        pages,
        pdfBuffer,
        tokenizer,
        singlePassMedia,
        singlePassRawNativeText: rawNativeCombined,
        zodSchema: P2TgrOnlyAiSchema,
        gcsUri: ctx.gcsUri,
        windowSize: ctx.windowSize,
        overlap: ctx.overlap,
        maxConcurrentWindows: ctx.maxConcurrentWindows,
        truncatedCollections,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                'Actúa como Especialista Tributario y Legal Minero en Chile (Tesorería General de la República TGR, Formulario 40 de Patente Minera, Código de Minería Art. 142-149). Pilar P2: PATENTE_TGR.',
                ...(slotHintNormalized
                    ? [
                          `CONTEXTO DE SLOT EXPLÍCITO: El usuario cargó este archivo en el canal "${slotHintNormalized}". Respeta ese subtipo en documentSubtype salvo prueba documental inequívoca en contrario (título literal "CERTIFICADO DE PAGO" / código "0013 ROL NACIONAL" vs título literal "COMPROBANTE DE TRANSACCION").`,
                      ]
                    : []),
                'REGLAS ESTRICTAS DE AISLAMIENTO P2:',
                '1. TOLERANCIA CERO A ALUCINACIONES: extrae únicamente datos literalmente presentes en el documento TGR Formulario 40.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`) tal como figuran en el texto.',
                '3. Si el documento es escaneado o imagen, incluye en `ocrTranscript` la transcripción textual literal de los rótulos/códigos TGR visibles para validación determinista.',
                '4. Cada dato en `proposedFields[]` y `additionalFacts[]` debe indicar `sourcePage` (1-based), `verbatimExcerpt` y `confidence` (0..1).',
                '5. Clasifica `documentSubtype` dentro de `structuredProposal.tgrPatent`:',
                '   - `"CERTIFICADO_PAGO"` si es Certificado de Pago oficial TGR (matriz de códigos `0003`..`0118`, `0013 ROL NACIONAL`, `Nro. certificado`).',
                '   - `"COMPROBANTE_TRANSACCION"` si es Comprobante de Transacción bancaria TGR (`Rut - Rol`, `Institución Recaudadora`, `Identificador de Transacción`, `Formulario 40` sin `0013 ROL NACIONAL`).',
                '6. REGLA CRÍTICA DE DIFERENCIACIÓN (`Rut - Rol` ≠ `Rol Nacional Minero`):',
                '   - En `CERTIFICADO_PAGO`: el código `0013` (`ROL NACIONAL`) ES `rolNacionalMinero`, y el código `0003` (`N de Rut`) ES `ownerTaxId`. Extrae además `certificateNumber`, `payerName`, `ownerName`, `folioNumber` (`0007`), `commune` (`0018`/`0008`), `concessionName` (`0009`), `regProvComunaCode` (`0012`), `periodStartDate` (`0014`), `dueDate` (`0015`), `cantidadPertenencias` (`0016`), `surfaceHa` (`0017`), `ubicacionPertenencia` (`0019`), `registroTipo` (`0028`), `fojas` (`0029`), `numero` (`0031`), `anio` (`0032`), `tasaAnual` (`0070`), `valorUtm` (`0075`), `valorUtmMesPago` (`0077`), `periodEndDate` (`0114`), `conservadorComuna` (`0118`), `paymentDate`, `transactionId`, `totalPagadoClp` (`94`) y `sancionArt149Clp` (`93`).',
                '   - En `COMPROBANTE_TRANSACCION`: `Rut - Rol` ES el RUT del contribuyente en `ownerTaxId` — JAMÁS en `rolNacionalMinero`. Extrae `folioNumber`, `dueDate`, `paymentDate`, `totalPagadoClp`, `bankInstitution`, `transactionId`, `currency`, `latestPaidYear`, `paidYears`, `periodStartDate` y `periodEndDate` (considerando 29-feb en años bisiestos).',
                '7. PROHIBIDO inventar o emitir `structuredProposal.tenure`, `thirdPartyContract`, `sernageomin` o `enamiPadron` en modo PATENTE_TGR.',
                '8. Captura en `additionalFacts[]` detalles tributarios relevantes y en `extractedDeadlines[]` cualquier vencimiento explícito en formato ISO `YYYY-MM-DD`.',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana.'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"summaryTitle":"...","executiveSummary":"","ocrTranscript":"","proposedFields":[{"fieldPath":"tgrPatent.documentSubtype","section":"PATENTE MINERA TGR","label":"Tipo Documento TGR","value":"CERTIFICADO_PAGO","sourcePage":1,"verbatimExcerpt":"...","confidence":0.95}],"additionalFacts":[],"extractedDeadlines":[],"locationHints":{},"structuredProposal":{"tgrPatent":{"documentSubtype":"CERTIFICADO_PAGO","certificateNumber":"...","payerName":"...","ownerName":"...","ownerTaxId":"...","rolNacionalMinero":"00000-0000-0","concessionName":"NOMBRE_CONCESION","cantidadPertenencias":10,"surfaceHa":100,"ubicacionPertenencia":"...","commune":"...","regProvComunaCode":"...","registroTipo":"PROPIEDAD","fojas":"...","numero":"...","anio":2020,"conservadorComuna":"...","folioNumber":"...","dueDate":"YYYY-MM-DD","periodStartDate":"YYYY-MM-DD","periodEndDate":"YYYY-MM-DD","paymentDate":"YYYY-MM-DD","latestPaidYear":2025,"paidYears":[2025],"tasaAnual":"UTM/10","valorUtm":10.0,"valorUtmMesPago":65000,"totalPagadoClp":650000,"sancionArt149Clp":0,"transactionId":"..."}}}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawLegalData);

    // Rescatar texto literal (nativo + OCR) SIN inyectar `executiveSummary` para preservar
    // la inmunidad de subtipo `COMPROBANTE_TRANSACCION` ante menciones narrativas.
    const primaryLiteralText = [rawNativeCombined, hydrated.ocrTranscript || '']
        .filter(Boolean)
        .join('\n');

    const enrichedPatent = enrichTgrPatentFromRawText(
        hydrated.structuredProposal?.tgrPatent,
        primaryLiteralText,
        true,
        [...(hydrated.proposedFields || []), ...(hydrated.additionalFacts || [])],
        ctx.slotHint
    );

    const structuredProposal: MiningDocumentExtractionResult['structuredProposal'] =
        Object.keys(enrichedPatent).length > 0 ? { tgrPatent: enrichedPatent } : {};

    const tgrProp = structuredProposal.tgrPatent;
    const taxIdChecks: LegalDeterministicValidationReport['taxIdChecks'] = [];
    if (tgrProp?.ownerTaxId?.trim()) {
        const res = validateTaxId(tgrProp.ownerTaxId, 'CL');
        taxIdChecks.push({
            field: 'tgrPatent.ownerTaxId',
            value: tgrProp.ownerTaxId,
            valid: res.valid,
            normalized: res.normalized,
        });
    }

    const crossCheckFlags: DynamicCrossCheckFlag[] = [];
    for (const chk of taxIdChecks) {
        if (!chk.valid) {
            crossCheckFlags.push({
                flagCode: 'INVALID_CHILEAN_RUT_MOD11',
                severity: 'ATTENTION',
                message: `RUT detectado en ${chk.field} (${chk.value}) no supera validación Módulo-11; requiere verificación manual.`,
            });
        }
    }

    // Aislamiento estricto P2: NO leer `ctx.project?.sernageomin?.expiryDate` (vive en P4/P8).
    const effectiveLegalExpiryDate: string | null = null;

    const additionalFacts: DynamicContractFact[] = enrichFactsWithEvidenceRef(
        hydrated.additionalFacts || [],
        'tgr_fact'
    );
    const extractedDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'tgr_dl'
    );

    // Sintetizar hito anual legal 31-03 del período siguiente (Art. 143 Código de Minería)
    const nextAnnualPatentYear =
        typeof tgrProp?.latestPaidYear === 'number' &&
        tgrProp.latestPaidYear >= 2000 &&
        tgrProp.latestPaidYear <= 2099
            ? tgrProp.latestPaidYear + 1
            : tgrProp?.periodEndDate && /^\d{4}-\d{2}-\d{2}$/.test(tgrProp.periodEndDate)
            ? Number(tgrProp.periodEndDate.slice(0, 4))
            : null;
    if (
        nextAnnualPatentYear !== null &&
        Number.isInteger(nextAnnualPatentYear) &&
        nextAnnualPatentYear >= 2001 &&
        nextAnnualPatentYear <= 2100
    ) {
        const nextAnnualDueIso = `${nextAnnualPatentYear}-03-31`;
        const alreadyHasAnnual = extractedDeadlines.some(
            (d) => d.dueDate === nextAnnualDueIso && /patente|tgr|anual|31[./-]03/i.test(d.label)
        );
        if (!alreadyHasAnnual) {
            extractedDeadlines.push({
                deadlineId: `tgr_dl_annual_${nextAnnualPatentYear}`,
                label: `Vencimiento Patente Minera TGR ${nextAnnualPatentYear}`,
                dueDate: nextAnnualDueIso,
                leadAlertDays: 45,
                consequence:
                    'Pago anual de patente minera (Art. 143 Código de Minería); evitar recargo Art. 149 y nómina de remate.',
                sourcePage: 1,
                evidenceRef: {
                    sourcePage: 1,
                    verbatimExcerpt: `Patente acreditada período ${tgrProp?.latestPaidYear ?? nextAnnualPatentYear - 1}; próximo vencimiento legal 31-03-${nextAnnualPatentYear}.`,
                },
            });
        }
    }

    const rehydratedHints = rehydrateAndSanitizeLocationHints(
        hydrated.locationHints,
        tgrProp?.region || tgrProp?.conservadorComuna
    );
    const locationHints: ExtractedLocationHints | undefined =
        rehydratedHints ||
        (tgrProp?.commune || tgrProp?.region
            ? {
                  ...(tgrProp?.commune ? { commune: tgrProp.commune } : {}),
                  ...(tgrProp?.region ? { region: tgrProp.region } : {}),
              }
            : undefined);

    const rawFindings = crossCheckFlags.map((flag) =>
        buildFindingFromCrossCheckFlag({
            pillarId: 'P2_TGR',
            flag,
            defaultRemediationTab: 'PATENTE',
            casSha256: casMetadata.casSha256,
        })
    );
    const isReceiptSubtype = tgrProp?.documentSubtype === 'COMPROBANTE_TRANSACCION';
    if (!isReceiptSubtype) {
        if (!tgrProp?.rolNacionalMinero) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P2_TGR',
                    ruleCode: 'ROL_NACIONAL_MINERO_MISSING',
                    field: 'tgrPatent.rolNacionalMinero',
                    title: 'Certificado TGR sin ROL Nacional Minero (código 0013).',
                    remediationTab: 'PATENTE',
                    severity: 'CRITICAL',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
        if (!tgrProp?.folioNumber) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P2_TGR',
                    ruleCode: 'TGR_FOLIO_MISSING',
                    field: 'tgrPatent.folioNumber',
                    title: 'Certificado TGR sin número de folio (código 0007).',
                    remediationTab: 'PATENTE',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
        if (!Array.isArray(tgrProp?.paidYears) || tgrProp.paidYears.length === 0) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P2_TGR',
                    ruleCode: 'TGR_PAID_YEARS_MISSING',
                    field: 'tgrPatent.paidYears',
                    title: 'Certificado TGR sin período tributario acreditado.',
                    remediationTab: 'PATENTE',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
    } else {
        if (!tgrProp?.folioNumber) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P2_TGR',
                    ruleCode: 'TGR_RECEIPT_FOLIO_MISSING',
                    field: 'tgrPatent.folioNumber',
                    title: 'Comprobante TGR sin número de folio.',
                    remediationTab: 'PATENTE',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
        if (!tgrProp?.paymentDate) {
            rawFindings.push(
                buildMissingCriticalFinding({
                    pillarId: 'P2_TGR',
                    ruleCode: 'TGR_RECEIPT_PAYMENT_DATE_MISSING',
                    field: 'tgrPatent.paymentDate',
                    title: 'Comprobante TGR sin fecha de pago.',
                    remediationTab: 'PATENTE',
                    severity: 'ATTENTION',
                    casSha256: casMetadata.casSha256,
                })
            );
        }
    }
    if (tgrProp?.latePaymentWithSurcharge || (typeof tgrProp?.sancionArt149Clp === 'number' && tgrProp.sancionArt149Clp > 0)) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P2_TGR',
                ruleCode: 'TGR_LATE_PAYMENT_SURCHARGE',
                field: 'tgrPatent.sancionArt149Clp',
                title: 'Patente TGR pagada fuera de plazo con sanción o recargo Art. 149.',
                remediationTab: 'PATENTE',
                severity: 'ATTENTION',
                kind: 'WARNING',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    const findings = deduplicatePillarFindings(rawFindings);
    const mergedTruncatedCollections = Array.from(
        new Set([
            ...truncatedCollections,
            ...(Array.isArray(hydrated.truncatedCollections) ? hydrated.truncatedCollections : []),
            ...(Array.isArray(windowStats?.truncatedCollections) ? windowStats.truncatedCollections : []),
        ])
    );

    return {
        mode: 'LEGAL_REGULATORY_KYC',
        documentCategory: 'PATENTE_TGR',
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle:
            hydrated.summaryTitle ||
            `PATENTE_TGR (${ctx.originalFilename || casMetadata.casSha256.slice(0, 12)})`,
        executiveSummary: hydrated.executiveSummary || undefined,
        proposedFields: hydrated.proposedFields,
        additionalFacts,
        locationHints,
        structuredProposal,
        deterministicValidations: {
            tenureFlags: [],
            crossCheckFlags,
            effectiveLegalExpiryDate,
            taxIdChecks,
        },
        extractedDeadlines,
        crossCheckFlags,
        findings,
        ...(windowStats ? { windowStats } : {}),
        ...(mergedTruncatedCollections.length > 0
            ? { truncatedCollections: mergedTruncatedCollections }
            : {}),
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
}
