import {
    DynamicContractDigestSchema,
    type DynamicContractFact,
    type DynamicContractKeyClause,
    type DynamicContractTable,
    type DynamicExtractedDeadline,
    type EnamiPadronModality,
    type InstrumentAmendment,
    type InstrumentExtension,
    type MiningDocumentCategory,
} from '../../../contracts/mining-projects.contracts';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { type InlineMediaPart } from '../../resilient-ai-client';
import { evaluateOfftakeCrossCheckFlags } from './offtake-crosscheck';
import {
    filterPublicFactsForOperations,
    isPrivateEconomicFact,
    isPrivateEconomicText,
} from './privacy';
import {
    buildFindingFromCrossCheckFlag,
    buildMissingCriticalFinding,
    deduplicatePillarFindings,
} from './registry';
import {
    EnamiDocumentAiSchema,
    type MiningDocumentExtractionContext,
    type MiningDocumentExtractionResult,
} from './schemas';
import {
    enrichDeadlinesWithEvidenceRef,
    enrichFactsWithEvidenceRef,
    normalizeEnamiModalityEnum,
    normalizeIsoDateOrNull,
    parseDateMs,
    rehydrateAndSanitizeLocationHints,
    runSegmentedOrSingleStructuredExtraction,
    stripAccentsUpper,
} from './shared';

const DAY_MS = 24 * 60 * 60 * 1000;

const EXPLICIT_MONETARY_EXCERPT_REGEX =
    /\b(?:c?USD|US\$|CLP|EUR)\s*[\d.,]+|\b\d[\d.,]*\s*(?:c?USD|US\$|USD\/TMS|USD\/t|CLP\/t|UF\/mes|¢\/lb)\b/i;

const ENAMI_NOT_ENROLLED_SIGNAL_REGEX =
    /\b(?:NO\s+(?:SE\s+ENCUENTRA\s+)?INSCRIT[OA]|NO\s+EMPADRONAD[OA]|SIN\s+EMPADRONAMIENTO|SIN\s+PADRON\s+VIGENTE|PADRON\s+(?:RECHAZADO|CADUCADO|VENCIDO|REVOCADO|SUSPENDIDO|CANCELADO|INACTIVO|ELIMINADO)|(?:INSCRIPCION|EMPADRONAMIENTO|SOLICITUD)\s+(?:DE\s+PADRON\s+)?(?:RECHAZAD[OA]|CADUCAD[OA]|DENEGAD[OA]|REVOCAD[OA])|CADUCIDAD\s+DEL\s+PADRON|RECHAZA\s+(?:LA\s+)?(?:INSCRIPCION|SOLICITUD|EMPADRONAMIENTO)|DESHABILITAD[OA]\s+(?:EN\s+)?ENAMI)\b/;

function segregateEnamiFacts(
    critical: DynamicContractFact[],
    privateEcon: DynamicContractFact[]
): { criticalFacts: DynamicContractFact[]; privateEconomicFacts: DynamicContractFact[] } {
    const { publicFacts, privateFacts: detectedPrivate } = filterPublicFactsForOperations(critical);
    const cleanCritical: DynamicContractFact[] = [];
    const combinedPrivate: DynamicContractFact[] = [];
    const seenPrivate = new Set<string>();

    const pushPrivate = (f: DynamicContractFact) => {
        const sig = `${stripAccentsUpper(f.label)}|${stripAccentsUpper(f.value)}`;
        if (!seenPrivate.has(sig)) {
            seenPrivate.add(sig);
            combinedPrivate.push({ ...f, isPrivateEconomic: true });
        }
    };

    for (const f of privateEcon) {
        pushPrivate(f);
    }
    for (const f of detectedPrivate) {
        pushPrivate(f);
    }
    for (const f of publicFacts) {
        if (
            isPrivateEconomicFact(f) ||
            EXPLICIT_MONETARY_EXCERPT_REGEX.test(
                `${f.label} ${f.value} ${f.unit || ''} ${f.verbatimExcerpt || ''}`
            )
        ) {
            pushPrivate(f);
        } else {
            cleanCritical.push({ ...f, isPrivateEconomic: false });
        }
    }

    return { criticalFacts: cleanCritical, privateEconomicFacts: combinedPrivate };
}

function inferEnamiModality(
    rawEnamiModality: EnamiPadronModality | undefined,
    modalityText: string | undefined,
    docCategory: MiningDocumentCategory
): EnamiPadronModality {
    if (rawEnamiModality && rawEnamiModality !== 'NONE') return rawEnamiModality;
    const fromText = normalizeEnamiModalityEnum(modalityText);
    if (fromText && fromText !== 'NONE') return fromText;
    if (docCategory === 'ENAMI_CONTRACT') return 'CONTRATO_ESCRITO';
    if (docCategory === 'ENAMI_PADRON' || docCategory === 'ENAMI_CERTIFICATE' || docCategory === 'ENAMI_ANEXO') {
        return 'TARIFA_ENAMI_SONAMI';
    }
    return 'NONE';
}

export async function runP6EnamiExtractor(params: {
    pdfBuffer: Buffer;
    pages: ExtractedPdfPageText[];
    singlePassMedia: InlineMediaPart[];
    rawNativeCombined: string;
    tokenizer: EphemeralLegalTokenizer;
    ctx: MiningDocumentExtractionContext;
    effectiveCategory: MiningDocumentCategory;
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
        effectiveCategory,
        classification,
        casMetadata,
        pageStats,
    } = params;

    const truncatedCollector: string[] = Array.isArray(ctx.truncatedCollections)
        ? [...ctx.truncatedCollections]
        : [];
    const { data: rawAiData, windowStats } = await runSegmentedOrSingleStructuredExtraction({
        tenantId: ctx.tenantId,
        pages,
        pdfBuffer,
        tokenizer,
        singlePassMedia,
        singlePassRawNativeText: rawNativeCombined,
        zodSchema: EnamiDocumentAiSchema,
        gcsUri: ctx.gcsUri,
        windowSize: ctx.windowSize,
        overlap: ctx.overlap,
        maxConcurrentWindows: ctx.maxConcurrentWindows,
        truncatedCollections: truncatedCollector,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                `Actúa como Abogado Minero y Especialista Comercial ENAMI / Ventanilla Minera / Kairos en Chile. Pilar P6 (${effectiveCategory}).`,
                'REGLAS INVIOLABLES DE AISLAMIENTO P6 ENAMI:',
                '1. TOLERANCIA CERO A ALUCINACIONES: extrae ÚNICAMENTE hechos reales explícitamente presentes en el PDF.',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<PPU_1>>`, `<<CONTRACT_1>>`, `<<EMAIL_1>>`, `<<TEL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`).',
                '3. Completa `enamiPadron` y los campos de Padrón/Contrato/Anexo ENAMI en el JSON raíz:',
                '   - `enamiPadron.enrolled`: false si el documento acredita rechazo, caducidad, suspensión o no inscripción; true únicamente si acredita empadronamiento o contrato vigente.',
                '   - `enamiPadronNumber` / `enamiPadron.padronNumber`: número de padrón o código Kairos.',
                '   - `enamiIssueDate` / `enamiPadron.issueDate` y `enamiExpiryDate` / `enamiPadron.expiryDate` (ISO `YYYY-MM-DD`).',
                '   - `monthlyVolumeLimitTms` / `enamiPadron.authorizedMonthlyTms`: cupo mensual autorizado en TMS/mes.',
                '   - `enamiEnabledPlants` / `enamiPadron.enabledPlants`: plantas o poderes de compra habilitados (ej. Matta, Vallenar, Salado, Taltal, Paipote).',
                '   - `plantQuotas[]` / `enamiPadron.plantQuotas[]`: cupo desglosado por planta/poder de compra (`plantName`, `buyerPower`, `monthlyTms`, `mineralType`, `sourcePage`).',
                '   - `authorizedMinerals` / `enamiPadron.authorizedMinerals`: minerales autorizados (ej. Cu, Au, Ag, óxidos, sulfuros).',
                '   - `enamiModality` / `enamiPadron.modality`: "TARIFA_ENAMI_SONAMI" | "CONTRATO_ESCRITO" | "MAQUILA" | "NONE".',
                '   - `corporateGoodStandingDate` / `enamiPadron.corporateGoodStandingDate`: fecha certificado vigencia sociedad/CBR/RES (ISO).',
                '   - `legalRepPowersExpiryDate` / `enamiPadron.legalRepPowersExpiryDate`: fecha vigencia/vencimiento poderes representante legal (ISO).',
                '   - `coordsCertPre1983Attached` / `enamiPadron.coordsCertPre1983Attached`: true si acredita o adjunta certificado de coordenadas o pertenencia pre-1983.',
                '   - `authorizedTransporters` / `enamiPadron.authorizedTransporters`: transportistas o patentes autorizadas en Kairos/padrón.',
                '   - `kairosRef` / `enamiPadron.kairosRef`: referencia/folio Ventanilla Minera / Kairos.',
                '   - `tariffScheduleRef`, `contractNumber`, `effectiveFrom`, `effectiveTo`, `renewalRule`, `anexoSubtype` ("QUOTA_EXPANSION" | "TRANSPORTERS" | "TARIFF" | "PLANT_ENABLEMENT" | "OTHER").',
                '   - `tables[]`, `keyClauses[]`, `amendments[]`, `extensions[]`: si el documento contiene tablas de cupos/condiciones, cláusulas relevantes, modificaciones o prórrogas.',
                '   - `documentSummary`: resumen técnico breve (máx. 4 líneas, cero marketing).',
                '4. Separa estrictamente:',
                '   - `criticalFacts[]`: hechos operacionales, habilitaciones, cupos TMS/mes, plantas, minerales, vigencia, transportistas, requisitos de inscripción y cláusulas de entrega, con `sourcePage` y `verbatimExcerpt`.',
                '   - `privateEconomicFacts[]`: tarifas USD/TMS, descuentos, cargos de tratamiento/refinación (TC/RC), maquilas, bonos, fletes o anticipos, marcando `isPrivateEconomic: true`, con `sourcePage` y `verbatimExcerpt`.',
                '5. Extrae en `extractedDeadlines[]` todo vencimiento temporal (vigencia padrón, renovación certificado vigencia sociedad, expiración poderes, vencimiento contrato/anexo) en formato ISO `YYYY-MM-DD`, `leadAlertDays`, `consequence` y `sourcePage`.',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana.'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"buyerEntityName":"ENAMI","modality":"Tarifa ENAMI-SONAMI","enamiModality":"TARIFA_ENAMI_SONAMI","summaryTitle":"...","documentSummary":"","contractNumber":"","effectiveFrom":"YYYY-MM-DD","effectiveTo":"YYYY-MM-DD","renewalRule":"","tariffScheduleRef":"","anexoSubtype":"OTHER","contractEndDate":"YYYY-MM-DD","monthlyVolumeLimitTms":1000,"enamiPadronNumber":"","enamiIssueDate":"YYYY-MM-DD","enamiExpiryDate":"YYYY-MM-DD","enamiEnabledPlants":[],"plantQuotas":[],"authorizedMinerals":[],"corporateGoodStandingDate":"YYYY-MM-DD","legalRepPowersExpiryDate":"YYYY-MM-DD","coordsCertPre1983Attached":false,"authorizedTransporters":[],"kairosRef":"","tables":[],"keyClauses":[],"amendments":[],"extensions":[],"enamiPadron":{"enrolled":true,"padronNumber":"","issueDate":"YYYY-MM-DD","expiryDate":"YYYY-MM-DD","authorizedMonthlyTms":1000,"enabledPlants":[],"plantQuotas":[],"authorizedMinerals":[],"modality":"TARIFA_ENAMI_SONAMI","corporateGoodStandingDate":"YYYY-MM-DD","legalRepPowersExpiryDate":"YYYY-MM-DD","coordsCertPre1983Attached":false,"authorizedTransporters":[],"kairosRef":"","tariffScheduleRef":"","contractNumber":"","effectiveFrom":"YYYY-MM-DD","effectiveTo":"YYYY-MM-DD","renewalRule":"","anexoSubtype":"OTHER"},"criticalFacts":[],"privateEconomicFacts":[],"extractedDeadlines":[],"aiCrossCheckFlags":[]}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawAiData);
    const hydratedAny = hydrated as Record<string, any>;

    const ep = hydrated.enamiPadron;
    const padronNumber = (ep?.padronNumber || hydrated.enamiPadronNumber || '').trim();
    const issueDate = normalizeIsoDateOrNull(ep?.issueDate ?? hydrated.enamiIssueDate);
    const effectiveFrom = normalizeIsoDateOrNull(ep?.effectiveFrom ?? hydrated.effectiveFrom ?? issueDate);
    const effectiveTo = normalizeIsoDateOrNull(
        ep?.effectiveTo ?? hydrated.effectiveTo ?? ep?.expiryDate ?? hydrated.enamiExpiryDate ?? hydrated.contractEndDate
    );
    const expiryDate = normalizeIsoDateOrNull(
        ep?.expiryDate ?? hydrated.enamiExpiryDate ?? effectiveTo ?? hydrated.contractEndDate
    );
    const plantQuotas =
        ep?.plantQuotas && ep.plantQuotas.length > 0
            ? ep.plantQuotas
            : hydrated.plantQuotas || [];
    const plantQuotaPositiveValues = plantQuotas
        .map((pq) =>
            typeof pq?.monthlyTms === 'number' && Number.isFinite(pq.monthlyTms) && pq.monthlyTms > 0
                ? pq.monthlyTms
                : 0
        )
        .filter((v) => v > 0);
    const summedPlantQuotasTms =
        plantQuotaPositiveValues.length > 0
            ? Number(plantQuotaPositiveValues.reduce((acc, v) => acc + v, 0).toFixed(3))
            : null;
    const directMonthlyTms = ep?.authorizedMonthlyTms ?? hydrated.monthlyVolumeLimitTms ?? null;
    const authorizedMonthlyTms =
        typeof directMonthlyTms === 'number' && Number.isFinite(directMonthlyTms) && directMonthlyTms > 0
            ? directMonthlyTms
            : summedPlantQuotasTms;

    const rawEnabledPlants =
        ep?.enabledPlants && ep.enabledPlants.length > 0
            ? ep.enabledPlants
            : hydrated.enamiEnabledPlants || [];
    const enabledPlants =
        rawEnabledPlants.length > 0
            ? rawEnabledPlants
            : Array.from(
                  new Set(
                      plantQuotas
                          .map((pq) => String(pq?.plantName || '').trim())
                          .filter((name) => name.length > 0)
                  )
              ).slice(0, 40);
    const authorizedMinerals =
        ep?.authorizedMinerals && ep.authorizedMinerals.length > 0
            ? ep.authorizedMinerals
            : hydrated.authorizedMinerals || [];
    const modalityCode = inferEnamiModality(
        ep?.modality ?? hydrated.enamiModality,
        hydrated.modality,
        effectiveCategory
    );
    const corporateGoodStandingDate = normalizeIsoDateOrNull(
        ep?.corporateGoodStandingDate ?? hydrated.corporateGoodStandingDate
    );
    const legalRepPowersExpiryDate = normalizeIsoDateOrNull(
        ep?.legalRepPowersExpiryDate ?? hydrated.legalRepPowersExpiryDate
    );
    const coordsCertPre1983Attached = Boolean(
        ep?.coordsCertPre1983Attached ?? hydrated.coordsCertPre1983Attached
    );
    const authorizedTransporters =
        ep?.authorizedTransporters && ep.authorizedTransporters.length > 0
            ? ep.authorizedTransporters
            : hydrated.authorizedTransporters || [];
    const kairosRef = (ep?.kairosRef || hydrated.kairosRef || '').trim();
    const tariffScheduleRef = (ep?.tariffScheduleRef ?? hydrated.tariffScheduleRef ?? '').toString().trim() || null;
    const contractNumber = (ep?.contractNumber ?? hydrated.contractNumber ?? '').toString().trim() || null;
    const renewalRule = (ep?.renewalRule ?? hydrated.renewalRule ?? '').toString().trim() || null;
    const anexoSubtype = ep?.anexoSubtype ?? hydrated.anexoSubtype ?? null;

    // Evaluar `enrolled` honestamente: nunca forzar `true` si el documento indica rechazo, caducidad o no inscripción
    const enamiCorpusNorm = stripAccentsUpper(
        [
            hydrated.summaryTitle,
            hydrated.documentSummary,
            rawNativeCombined,
            ...(hydrated.criticalFacts || []).map(
                (f) => `${f.label || ''} ${f.value || ''} ${f.verbatimExcerpt || ''}`
            ),
        ]
            .filter(Boolean)
            .join('\n')
    );
    const hasNegativeEnrollmentSignal = ENAMI_NOT_ENROLLED_SIGNAL_REGEX.test(enamiCorpusNorm);
    const expiryMsForEnrollment = expiryDate ? Date.parse(`${expiryDate}T23:59:59.999Z`) : NaN;
    const isExpiredByDate =
        Number.isFinite(expiryMsForEnrollment) && Date.now() > expiryMsForEnrollment;
    const hasPositiveEnrollmentEvidence = Boolean(
        padronNumber ||
            kairosRef ||
            enabledPlants.length > 0 ||
            (authorizedMonthlyTms !== null && authorizedMonthlyTms > 0) ||
            effectiveCategory === 'ENAMI_CONTRACT'
    );
    const resolvedEnrolled =
        ep?.enrolled === false || hasNegativeEnrollmentSignal || isExpiredByDate
            ? false
            : typeof ep?.enrolled === 'boolean'
            ? ep.enrolled && hasPositiveEnrollmentEvidence
            : hasPositiveEnrollmentEvidence;

    const rawTables: DynamicContractTable[] = Array.isArray(hydratedAny.tables)
        ? (hydratedAny.tables as DynamicContractTable[]).map((tb) => {
              const headersText = (tb.headers || []).join(' ');
              const rowsText = (tb.rows || [])
                  .map((row) => (Array.isArray(row) ? row.join(' ') : String(row ?? '')))
                  .join(' ');
              return {
                  ...tb,
                  isPrivateEconomic:
                      Boolean(tb.isPrivateEconomic) ||
                      isPrivateEconomicText(`${tb.title} ${headersText} ${rowsText}`),
              };
          })
        : [];
    const rawKeyClauses: DynamicContractKeyClause[] = Array.isArray(hydratedAny.keyClauses)
        ? (hydratedAny.keyClauses as DynamicContractKeyClause[]).map((cl) => ({
              ...cl,
              isPrivateEconomic:
                  Boolean(cl.isPrivateEconomic) ||
                  isPrivateEconomicText(`${cl.title} ${cl.summary} ${cl.verbatimExcerpt || ''}`),
          }))
        : [];
    const amendments: InstrumentAmendment[] = Array.isArray(hydratedAny.amendments)
        ? (hydratedAny.amendments as InstrumentAmendment[])
        : [];
    const extensions: InstrumentExtension[] = Array.isArray(hydratedAny.extensions)
        ? (hydratedAny.extensions as InstrumentExtension[])
        : [];

    const publicTables = rawTables
        .filter((tb) => !tb.isPrivateEconomic)
        .map((tb) => ({
            ...tb,
            rows: (tb.rows || []).filter(
                (row) => !isPrivateEconomicText(Array.isArray(row) ? row.join(' ') : String(row ?? ''))
            ),
        }));
    const publicKeyClauses = rawKeyClauses.filter((cl) => !cl.isPrivateEconomic);

    const synthesizedPrivateClauseFacts: DynamicContractFact[] = rawKeyClauses
        .filter((cl) => cl.isPrivateEconomic)
        .map((cl, idx) => ({
            factId: `enami_clause_econ_${idx + 1}`,
            section: 'CLAUSULAS ECONOMICAS',
            label: (cl.clauseNumber ? `Cláusula ${cl.clauseNumber}: ${cl.title}` : cl.title).slice(
                0,
                160
            ),
            value: cl.summary.slice(0, 500),
            severity: 'ATTENTION' as const,
            sourcePage: cl.sourcePage ?? 1,
            verbatimExcerpt: (cl.verbatimExcerpt || `${cl.title}: ${cl.summary}`).slice(0, 600),
            confidence: null,
            isPrivateEconomic: true,
            hitlApproved: false,
        }));
    const synthesizedPrivateTableFacts: DynamicContractFact[] = rawTables
        .filter((tb) => tb.isPrivateEconomic)
        .map((tb, idx) => ({
            factId: `enami_table_econ_${idx + 1}`,
            section: 'TABLAS ECONOMICAS',
            label: tb.title.slice(0, 160),
            value: ((tb.headers || []).join(' | ') || tb.title).slice(0, 500),
            severity: 'NOMINAL' as const,
            sourcePage: tb.sourcePage ?? 1,
            verbatimExcerpt: `${tb.title}: ${(tb.headers || []).join(' | ')}`.slice(0, 600),
            confidence: null,
            isPrivateEconomic: true,
            hitlApproved: false,
        }));

    const enamiPadronStructured = {
        enrolled: resolvedEnrolled,
        ...(padronNumber ? { padronNumber } : { padronNumber: '' }),
        issueDate,
        expiryDate,
        authorizedMonthlyTms,
        enabledPlants,
        authorizedMinerals,
        modality: modalityCode,
        corporateGoodStandingDate,
        legalRepPowersExpiryDate,
        coordsCertPre1983Attached,
        authorizedTransporters,
        ...(kairosRef ? { kairosRef } : { kairosRef: '' }),
        ...(plantQuotas.length > 0 ? { plantQuotas } : {}),
        ...(tariffScheduleRef ? { tariffScheduleRef } : {}),
        ...(contractNumber ? { contractNumber } : {}),
        ...(effectiveFrom ? { effectiveFrom } : {}),
        ...(effectiveTo ? { effectiveTo } : {}),
        ...(renewalRule ? { renewalRule } : {}),
        ...(anexoSubtype ? { anexoSubtype } : {}),
        ...(amendments.length > 0 ? { amendments } : {}),
        ...(extensions.length > 0 ? { extensions } : {}),
    };

    const rawCritical = enrichFactsWithEvidenceRef(hydrated.criticalFacts || [], 'enami_fact');
    const rawPrivate = enrichFactsWithEvidenceRef(
        hydrated.privateEconomicFacts || [],
        'enami_econ'
    ).map((f) => ({ ...f, isPrivateEconomic: true }));
    const { criticalFacts, privateEconomicFacts } = segregateEnamiFacts(rawCritical, [
        ...rawPrivate,
        ...synthesizedPrivateClauseFacts,
        ...synthesizedPrivateTableFacts,
    ]);

    const extractedDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'enami_dl'
    );

    const buyerEntityName = hydrated.buyerEntityName || 'ENAMI';
    const modalityLabel = hydrated.modality || modalityCode;

    // Sintetizar hitos deterministas desde `expiryDate`, `corporateGoodStandingDate` (+90d) y `legalRepPowersExpiryDate`
    if (
        expiryDate &&
        !extractedDeadlines.some(
            (d) => d.dueDate === expiryDate && /padron|enami|contrato|vigencia|vencim|termin/i.test(d.label)
        )
    ) {
        extractedDeadlines.push({
            deadlineId: 'enami_dl_padron_expiry',
            label: 'Vencimiento Padrón / Contrato ENAMI',
            dueDate: expiryDate,
            leadAlertDays: 30,
            consequence: 'Suspensión de recepción y comercialización en plantas ENAMI.',
            sourcePage: 1,
            evidenceRef: {
                sourcePage: 1,
                verbatimExcerpt: `${padronNumber || buyerEntityName} (${expiryDate})`.slice(0, 400),
            },
        });
    }
    if (corporateGoodStandingDate) {
        const corpMs = parseDateMs(corporateGoodStandingDate);
        if (corpMs !== null) {
            const corpDueIso = new Date(corpMs + 90 * DAY_MS).toISOString().slice(0, 10);
            if (
                !extractedDeadlines.some(
                    (d) => d.dueDate === corpDueIso && /vigencia|sociedad|cbr|res/i.test(d.label)
                )
            ) {
                extractedDeadlines.push({
                    deadlineId: 'enami_dl_corp_good_standing_90d',
                    label: 'Vencimiento Certificado Vigencia Sociedad ENAMI (90 días)',
                    dueDate: corpDueIso,
                    leadAlertDays: 30,
                    consequence: 'Caducidad del certificado de vigencia social ante ENAMI (tope 90 días).',
                    sourcePage: 1,
                    evidenceRef: {
                        sourcePage: 1,
                        verbatimExcerpt: `Certificado vigencia sociedad emitido el ${corporateGoodStandingDate} (+90 días: ${corpDueIso})`.slice(
                            0,
                            400
                        ),
                    },
                });
            }
        }
    }
    if (
        legalRepPowersExpiryDate &&
        !extractedDeadlines.some(
            (d) => d.dueDate === legalRepPowersExpiryDate && /poder|representant/i.test(d.label)
        )
    ) {
        extractedDeadlines.push({
            deadlineId: 'enami_dl_rep_powers_expiry',
            label: 'Vencimiento Poderes Representante Legal ENAMI',
            dueDate: legalRepPowersExpiryDate,
            leadAlertDays: 30,
            consequence: 'Caducidad de poderes del representante legal para operar ante ENAMI.',
            sourcePage: 1,
            evidenceRef: {
                sourcePage: 1,
                verbatimExcerpt: `Vigencia poderes representante legal hasta ${legalRepPowersExpiryDate}`.slice(
                    0,
                    400
                ),
            },
        });
    }

    const crossCheckFlags = evaluateOfftakeCrossCheckFlags({
        project: ctx.project,
        existingTenures: ctx.existingTenures,
        contractEndDate: expiryDate || hydrated.contractEndDate,
        monthlyVolumeLimitTms: authorizedMonthlyTms ?? undefined,
        extractedDeadlines,
        aiFlags: hydrated.aiCrossCheckFlags,
    });

    const digest = DynamicContractDigestSchema.parse({
        projectId: ctx.projectId,
        tenantId: ctx.tenantId,
        documentCategory: effectiveCategory,
        buyerEntityName,
        modality: modalityLabel,
        summaryTitle: hydrated.summaryTitle || `${buyerEntityName} — ${modalityLabel}`,
        ...(hydrated.documentSummary ? { documentSummary: hydrated.documentSummary } : {}),
        ...(typeof authorizedMonthlyTms === 'number' && authorizedMonthlyTms > 0
            ? { monthlyVolumeLimitTms: authorizedMonthlyTms }
            : {}),
        ...(publicKeyClauses.length > 0 ? { keyClauses: publicKeyClauses } : {}),
        ...(publicTables.length > 0 ? { tables: publicTables } : {}),
        ...(amendments.length > 0 ? { amendments } : {}),
        ...(extensions.length > 0 ? { extensions } : {}),
        ...(Array.isArray(hydrated.supersedes) && hydrated.supersedes.length > 0
            ? { supersedes: hydrated.supersedes }
            : {}),
        ...(Array.isArray(hydrated.temporalConflicts) && hydrated.temporalConflicts.length > 0
            ? { temporalConflicts: hydrated.temporalConflicts }
            : {}),
        ...(Array.isArray(hydrated.expiryByConcession) && hydrated.expiryByConcession.length > 0
            ? { expiryByConcession: hydrated.expiryByConcession }
            : {}),
        ...(typeof hydrated.renewable === 'boolean' ? { renewable: hydrated.renewable } : {}),
        ...(hydrated.anchorKind ? { anchorKind: hydrated.anchorKind } : {}),
        criticalFacts,
        extractedDeadlines,
        crossCheckFlags,
        casSha256: casMetadata.casSha256,
        originalFilename: casMetadata.originalFilename,
        originalBytes: casMetadata.originalBytes,
        optimizedBytes: casMetadata.optimizedBytes,
        savingsPct: casMetadata.savingsPct,
        accessTier: casMetadata.accessTier,
        hitlConfirmed: false,
    });

    const rehydratedLocationHints = rehydrateAndSanitizeLocationHints(
        hydrated.locationHints,
        hydrated.locationHints?.region
    );

    const rawFindings = crossCheckFlags.map((flag) =>
        buildFindingFromCrossCheckFlag({
            pillarId: 'P6_ENAMI',
            flag,
            defaultRemediationTab: 'ENAMI',
            casSha256: casMetadata.casSha256,
        })
    );
    if (!padronNumber) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P6_ENAMI',
                ruleCode: 'ENAMI_PADRON_NUMBER_MISSING',
                field: 'enamiPadron.padronNumber',
                title: 'Documento ENAMI sin número de padrón o código Kairos.',
                remediationTab: 'ENAMI',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!expiryDate) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P6_ENAMI',
                ruleCode: 'ENAMI_EXPIRY_DATE_MISSING',
                field: 'enamiPadron.expiryDate',
                title: 'Documento ENAMI sin fecha de vencimiento acreditada.',
                remediationTab: 'ENAMI',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (authorizedMonthlyTms === null || authorizedMonthlyTms <= 0) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P6_ENAMI',
                ruleCode: 'ENAMI_QUOTA_MISSING',
                field: 'enamiPadron.authorizedMonthlyTms',
                title: 'Documento ENAMI sin cupo mensual autorizado (TMS/mes).',
                remediationTab: 'ENAMI',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!corporateGoodStandingDate) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P6_ENAMI',
                ruleCode: 'ENAMI_CORP_CERT_MISSING',
                field: 'enamiPadron.corporateGoodStandingDate',
                title: 'Padrón ENAMI sin fecha de certificado de vigencia social.',
                remediationTab: 'ENAMI',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!legalRepPowersExpiryDate) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P6_ENAMI',
                ruleCode: 'ENAMI_REP_POWERS_MISSING',
                field: 'enamiPadron.legalRepPowersExpiryDate',
                title: 'Padrón ENAMI sin fecha de vigencia de poderes de representante legal.',
                remediationTab: 'ENAMI',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    const findings = deduplicatePillarFindings(rawFindings);
    const mergedTruncatedCollections = Array.from(
        new Set([
            ...truncatedCollector,
            ...(Array.isArray(windowStats?.truncatedCollections)
                ? windowStats.truncatedCollections
                : []),
            ...(Array.isArray(hydratedAny.truncatedCollections)
                ? (hydratedAny.truncatedCollections as string[])
                : []),
        ])
    );

    return {
        mode: 'DYNAMIC_OFFTAKE_DIGEST',
        documentCategory: effectiveCategory,
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle: digest.summaryTitle || buyerEntityName,
        executiveSummary: hydrated.documentSummary || undefined,
        criticalFacts,
        privateEconomicFacts,
        locationHints: rehydratedLocationHints,
        structuredProposal: {
            enamiPadron: enamiPadronStructured,
        },
        proposedFields: criticalFacts.map((f) => ({
            fieldPath: `enamiPadron.criticalFacts.${f.factId}`,
            section: f.section,
            label: f.label,
            value: f.value,
            unit: f.unit,
            sourcePage: f.sourcePage,
            verbatimExcerpt: f.verbatimExcerpt,
            confidence: f.confidence,
        })),
        digest,
        extractedDeadlines,
        crossCheckFlags,
        findings,
        ...(Array.isArray(hydrated.supersedes) && hydrated.supersedes.length > 0
            ? { supersedes: hydrated.supersedes }
            : {}),
        ...(Array.isArray(hydrated.temporalConflicts) && hydrated.temporalConflicts.length > 0
            ? { temporalConflicts: hydrated.temporalConflicts }
            : {}),
        ...(Array.isArray(hydrated.expiryByConcession) && hydrated.expiryByConcession.length > 0
            ? { expiryByConcession: hydrated.expiryByConcession }
            : {}),
        ...(typeof hydrated.renewable === 'boolean' ? { renewable: hydrated.renewable } : {}),
        ...(hydrated.anchorKind ? { anchorKind: hydrated.anchorKind } : {}),
        ...(windowStats ? { windowStats } : {}),
        ...(mergedTruncatedCollections.length > 0
            ? { truncatedCollections: mergedTruncatedCollections }
            : {}),
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
}
