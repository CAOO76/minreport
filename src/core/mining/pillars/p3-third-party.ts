import {
    computeEffectiveLegalExpiryDate,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type ExtractedProjectMedia,
    type PillarFinding,
    type TemporalConflict,
} from '../../../contracts/mining-projects.contracts';
import { validateTaxId } from '../../../utils/taxIdValidator';
import { type ExtractedPdfPageText } from '../../media/PdfPageExtractor';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { type InlineMediaPart } from '../../resilient-ai-client';
import { parseRelativeTermRuleMetadata } from './coercers';
import { isPrivateEconomicFact } from './privacy';
import {
    HybridThirdPartyAiSchema,
    type LegalDeterministicValidationReport,
    type LegalProposedField,
    type MiningDocumentExtractionContext,
    type MiningDocumentExtractionResult,
} from './schemas';
import {
    buildFindingFromCrossCheckFlag,
    buildMissingCriticalFinding,
    computePillarFindingId,
    deduplicatePillarFindings,
    sanitizeFindingTitle,
} from './registry';
import {
    deriveEndDateFromRelativeRule,
    enrichDeadlinesWithEvidenceRef,
    enrichFactsWithEvidenceRef,
    extractRolAndSurfaceFromFacts,
    normalizeIsoDateOrNull,
    rehydrateAndSanitizeLocationHints,
    runSegmentedOrSingleStructuredExtraction,
    stripAccentsUpper,
    type PdfPageTextLike,
} from './shared';

function segregateThirdPartyEconomicFacts(
    critical: DynamicContractFact[],
    privateEcon: DynamicContractFact[]
): { criticalFacts: DynamicContractFact[]; privateEconomicFacts: DynamicContractFact[] } {
    const cleanCritical: DynamicContractFact[] = [];
    const combinedPrivate: DynamicContractFact[] = [...privateEcon];
    const seenPrivate = new Set<string>(
        combinedPrivate.map((f) => `${stripAccentsUpper(f.label)}|${stripAccentsUpper(f.value)}`)
    );

    for (const f of critical) {
        if (isPrivateEconomicFact(f)) {
            const sig = `${stripAccentsUpper(f.label)}|${stripAccentsUpper(f.value)}`;
            if (!seenPrivate.has(sig)) {
                seenPrivate.add(sig);
                combinedPrivate.push(f);
            }
            continue;
        }
        cleanCritical.push(f);
    }

    return { criticalFacts: cleanCritical, privateEconomicFacts: combinedPrivate };
}

function cleanGrantorPlaceholder(raw?: string | null): string | undefined {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return undefined;
    const norm = stripAccentsUpper(trimmed);
    if (
        norm === 'NO DECLARADO EN CONTRATO' ||
        norm === 'NO DECLARADO' ||
        norm === 'PENDIENTE' ||
        norm === 'N/A'
    ) {
        return undefined;
    }
    return trimmed;
}

export async function runP3ThirdPartyExtractor(params: {
    pdfBuffer: Buffer;
    pages: PdfPageTextLike[];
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

    const { data: rawThirdParty } = await runSegmentedOrSingleStructuredExtraction({
        tenantId: ctx.tenantId,
        pages,
        pdfBuffer,
        tokenizer,
        singlePassMedia,
        singlePassRawNativeText: rawNativeCombined,
        zodSchema: HybridThirdPartyAiSchema,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                'Actúa como Abogado Especialista en Derecho Minero Chileno (Código de Minería Ley 18.248 Art. 169/171, DS 132 Art. 596, Reglamento ENAMI). Pilar P3: CONTRATO_TERCERO.',
                'Analiza el 100% de las páginas de esta escritura/título habilitante de terceros (del folio 1 hasta notaría/repertorio/inscripción/cierre y anexos).',
                'REGLAS INVIOLABLES DE AISLAMIENTO P3:',
                '1. TOLERANCIA CERO A ALUCINACIONES Y AISLAMIENTO ABSOLUTO: extrae ÚNICAMENTE hechos reales verificables presentes en este PDF. JAMÁS uses fallback ni copies `grantorName` / `grantorTaxId` desde el CDV ni inventes el literal "NO DECLARADO EN CONTRATO".',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`).',
                '3. Clasifica `contractType` entre: LEASE, SUBLEASE, CESSION, PURCHASE_SALE, PROMISE_OF_SALE, PURCHASE_OPTION_ART169, UNILATERAL_PURCHASE_OPTION, EXPLOITATION_CONTRACT, USUFRUCT, COMODATO, SPECIAL_MANDATE, MANDATE_OR_CESSION, OTHER_NOTARIZED_TITLE. Si es atípico o específico (ej. "Autorización y Ratificación Contrato de Arriendo"), pon el título exacto en `customTitleLabel`.',
                '4. Extrae explícitamente las partes REALES firmantes/otorgantes/ratificantes del documento: `grantorName`, `grantorTaxId` (personas naturales o jurídicas que otorgan, arriendan, ceden o ratifican exactamente como figuran en comparecencia/firmas), `operatorName`, `operatorTaxId` (arrendatario/operador/cesionario/optante).',
                '5. Extrae vigencia y solemnidades: `startDate`, `endDate`, `isIndefinite`, `relativeTermRule` (ej. "4 años renovables tácitamente" o "3 años contados desde la firma"), `notaryOrRegistryRef` (notaría, notario y/o Conservador de Minas), `repertorioNumber`, `notarizationDate`, `hipotecasInscribed` (true solo si consta inscripción en Registro de Hipotecas y Gravámenes), `hasCommercialFacultyEnami`, `patentPayerParty` ("GRANTOR"|"OPERATOR"|"SHARED"|"UNSPECIFIED").',
                '6. Redacta `executiveSummary` técnico y aséptico (máx. 5 líneas, cero marketing) resumiendo objeto, partes firmantes, vigencia y alcance operacional.',
                '7. Separa ESTRICTAMENTE los hechos dinámicos en:',
                '   - `criticalFacts[]`: hechos legales/operativos visibles para operación (concesiones cubiertas, ROL Nacional Minero, notaría/repertorio, facultades de explotar/vender ENAMI, responsable patente minera, restricciones técnicas, inscripción Hipotecas y Gravámenes, prórrogas, aviso de término), cada uno con `sourcePage` y `verbatimExcerpt`.',
                '   - `privateEconomicFacts[]`: AISLA ESTRICTAMENTE aquí toda cláusula económica confidencial reservada para ADMIN B2B (canon, renta mensual, regalía NSR, % sobre venta bruta, precios de opción/compraventa, anticipos, multas pecuniarias, garantías bancarias), cada uno con `sourcePage` y `verbatimExcerpt`.',
                '8. Extrae en `extractedDeadlines[]` todo plazo, término de contrato, fecha de aviso de no renovación, ejercicio de opción o hito con fecha ISO `YYYY-MM-DD`, `leadAlertDays`, `consequence` y `sourcePage`.',
                '9. Si el contrato indica explícitamente plazo indefinido o compraventa definitiva sin fecha término, marca `isIndefinite: true` y `endDate: null`.',
                '10. Si aparecen coordenadas UTM/GPS o ubicación de pertenencias en la escritura, inclúyelas en `locationHints`.',
                windowHeader,
                tokenizedNativeText
                    ? `\nTEXTO NATIVO DEL DOCUMENTO:\n"""\n${tokenizedNativeText}\n"""`
                    : isPdfMultimodal
                    ? '\nDOCUMENTO PDF ADJUNTO: analiza íntegramente todas las páginas de esta ventana (partes, cláusulas, anexos, notaría y timbre de inscripción).'
                    : '\nDOCUMENTO ESCANEADO: analiza las imágenes PNG adjuntas página por página.',
                '\nDevuelve ÚNICAMENTE un único objeto JSON plano raíz {...} (NUNCA envuelto en un array [...], omite claves sin datos en vez de usar null):',
                '{"summaryTitle":"...","executiveSummary":"...","contractType":"LEASE","customTitleLabel":"","grantorName":"...","grantorTaxId":"","operatorName":"...","operatorTaxId":"","startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","isIndefinite":false,"relativeTermRule":"","notaryOrRegistryRef":"","repertorioNumber":"","notarizationDate":"YYYY-MM-DD","hipotecasInscribed":false,"hasCommercialFacultyEnami":true,"patentPayerParty":"OPERATOR","criticalFacts":[],"privateEconomicFacts":[],"extractedDeadlines":[],"locationHints":{}}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawThirdParty);
    const cleanGrantorName = cleanGrantorPlaceholder(hydrated.grantorName);
    const cleanGrantorTaxId = hydrated.grantorTaxId?.trim() || undefined;

    const taxIdChecks: LegalDeterministicValidationReport['taxIdChecks'] = [];
    if (cleanGrantorTaxId) {
        const chk = validateTaxId(cleanGrantorTaxId, 'CL');
        taxIdChecks.push({
            field: 'thirdPartyContract.grantorTaxId',
            value: cleanGrantorTaxId,
            valid: chk.valid,
            normalized: chk.normalized,
        });
    }
    if (hydrated.operatorTaxId?.trim()) {
        const chk = validateTaxId(hydrated.operatorTaxId, 'CL');
        taxIdChecks.push({
            field: 'thirdPartyContract.operatorTaxId',
            value: hydrated.operatorTaxId,
            valid: chk.valid,
            normalized: chk.normalized,
        });
    }

    const rawCriticalFacts: DynamicContractFact[] = enrichFactsWithEvidenceRef(
        hydrated.criticalFacts || [],
        'tp_fact'
    );
    const rawPrivateEconomicFacts: DynamicContractFact[] = enrichFactsWithEvidenceRef(
        hydrated.privateEconomicFacts || [],
        'tp_econ'
    );
    const { criticalFacts, privateEconomicFacts } = segregateThirdPartyEconomicFacts(
        rawCriticalFacts,
        rawPrivateEconomicFacts
    );
    const extractedDeadlines: DynamicExtractedDeadline[] = enrichDeadlinesWithEvidenceRef(
        hydrated.extractedDeadlines || [],
        'tp_dl'
    );

    const cleanStartDate = normalizeIsoDateOrNull(hydrated.startDate);
    const cleanNotarizationDate = normalizeIsoDateOrNull(hydrated.notarizationDate);
    const explicitEndDateIso = normalizeIsoDateOrNull(hydrated.endDate);
    const relativeRuleMeta = parseRelativeTermRuleMetadata(hydrated.relativeTermRule);
    const hasIndefiniteVsEndDateConflict = Boolean(hydrated.isIndefinite && explicitEndDateIso);

    // NUNCA borrar silenciosamente un endDate explícito cuando isIndefinite === true
    let cleanEndDate: string | null =
        explicitEndDateIso ??
        (hydrated.isIndefinite
            ? null
            : deriveEndDateFromRelativeRule(
                  cleanStartDate || cleanNotarizationDate,
                  hydrated.relativeTermRule
              ));

    const temporalConflicts: TemporalConflict[] = Array.isArray(hydrated.temporalConflicts)
        ? [...hydrated.temporalConflicts]
        : [];
    if (hasIndefiniteVsEndDateConflict && explicitEndDateIso) {
        const endDateFact = criticalFacts.find((f) =>
            /vigencia|t[eé]rmino|plazo|vencim/i.test(`${f.label} ${f.value}`) && f.value.includes(explicitEndDateIso.slice(0, 4))
        );
        const indefFact = criticalFacts.find((f) =>
            /indefinid/i.test(`${f.label} ${f.value} ${f.verbatimExcerpt}`)
        );
        temporalConflicts.push({
            field: 'thirdPartyContract.endDate',
            reason: 'INDEFINITE_VS_END_DATE',
            existing: {
                value: explicitEndDateIso,
                effectiveDate: cleanStartDate ?? cleanNotarizationDate ?? null,
                sourcePage: endDateFact?.sourcePage ?? 1,
                casSha256: casMetadata.casSha256,
                verbatimExcerpt: endDateFact?.verbatimExcerpt ?? `Fecha de término explícita: ${explicitEndDateIso}`,
            },
            incoming: {
                value: 'Indefinido',
                effectiveDate: cleanStartDate ?? cleanNotarizationDate ?? null,
                sourcePage: indefFact?.sourcePage ?? null,
                casSha256: casMetadata.casSha256,
                verbatimExcerpt: indefFact?.verbatimExcerpt ?? 'Cláusula declara plazo indefinido.',
            },
            status: 'OPEN',
        });
    }

    // P3 aislado: no cruzar anticipadamente contra `ctx.project.sernageomin.expiryDate` (vive en P8).
    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(null, cleanEndDate);

    const crossCheckFlags: DynamicCrossCheckFlag[] = [];
    if (cleanEndDate) {
        const endMs = Date.parse(`${cleanEndDate}T23:59:59.999Z`);
        if (Number.isFinite(endMs) && Date.now() > endMs) {
            crossCheckFlags.push({
                flagCode: 'THIRD_PARTY_TITLE_EXPIRED',
                severity: 'CRITICAL',
                message: `El título habilitante de tercero venció el ${cleanEndDate}.`,
                relatedEntity: ctx.projectId,
            });
        }
    }
    if (hydrated.hasCommercialFacultyEnami === false) {
        crossCheckFlags.push({
            flagCode: 'MISSING_ENAMI_COMMERCIAL_FACULTY',
            severity: 'ATTENTION',
            message:
                'El título habilitante no acredita facultad expresa de comercialización en ENAMI / poderes de compra.',
            relatedEntity: ctx.projectId,
        });
    }
    if (hydrated.patentPayerParty === 'UNSPECIFIED') {
        crossCheckFlags.push({
            flagCode: 'MISSING_PATENT_PAYER_CLAUSE',
            severity: 'ATTENTION',
            message:
                'El contrato no estipula expresamente quién paga la Patente Minera (requisito ENAMI).',
            relatedEntity: ctx.projectId,
        });
    }
    if (hydrated.contractType === 'PURCHASE_OPTION_ART169' && !hydrated.hipotecasInscribed) {
        crossCheckFlags.push({
            flagCode: 'ART169_NOT_INSCRIBED',
            severity: 'CRITICAL',
            message:
                'Opción de compra Art. 169 C. Minería requiere inscripción en Registro de Hipotecas y Gravámenes.',
            relatedEntity: ctx.projectId,
        });
    }
    for (const chk of taxIdChecks) {
        if (!chk.valid) {
            crossCheckFlags.push({
                flagCode: 'INVALID_CHILEAN_RUT_MOD11',
                severity: 'ATTENTION',
                message: `RUT detectado en ${chk.field} (${chk.value}) no supera validación Módulo-11; requiere verificación manual.`,
            });
        }
    }

    const proposedFields: LegalProposedField[] = criticalFacts.map((f) => ({
        fieldPath: `thirdPartyContract.criticalFacts.${f.factId}`,
        section: f.section,
        label: f.label,
        value: f.value,
        unit: f.unit,
        sourcePage: f.sourcePage,
        verbatimExcerpt: f.verbatimExcerpt,
        confidence: f.confidence,
    }));

    const rehydratedLocationHints = rehydrateAndSanitizeLocationHints(
        hydrated.locationHints,
        hydrated.locationHints?.region
    );
    const thirdPartyRolSurface = extractRolAndSurfaceFromFacts(criticalFacts);

    // Poblar `structuredProposal.thirdPartyContract` directamente + compatibilidad `tenure` SIN fallback a CDV
    const thirdPartyContractStructured = {
        contractType: hydrated.contractType,
        ...(hydrated.customTitleLabel ? { customTitleLabel: hydrated.customTitleLabel } : {}),
        ...(cleanGrantorName ? { grantorName: cleanGrantorName } : {}),
        ...(cleanGrantorTaxId ? { grantorTaxId: cleanGrantorTaxId } : {}),
        ...(hydrated.operatorName ? { operatorName: hydrated.operatorName } : {}),
        ...(hydrated.operatorTaxId ? { operatorTaxId: hydrated.operatorTaxId } : {}),
        startDate: cleanStartDate,
        endDate: cleanEndDate,
        isIndefinite: Boolean(hydrated.isIndefinite),
        ...(hydrated.relativeTermRule ? { relativeTermRule: hydrated.relativeTermRule } : {}),
        ...(typeof hydrated.renewable === 'boolean'
            ? { renewable: hydrated.renewable }
            : relativeRuleMeta
            ? { renewable: relativeRuleMeta.renewable }
            : {}),
        ...(hydrated.anchorKind
            ? { anchorKind: hydrated.anchorKind }
            : relativeRuleMeta?.anchorKind
            ? { anchorKind: relativeRuleMeta.anchorKind }
            : {}),
        ...(Array.isArray(hydrated.expiryByConcession) && hydrated.expiryByConcession.length > 0
            ? { expiryByConcession: hydrated.expiryByConcession }
            : {}),
        ...(Array.isArray(hydrated.supersedes) && hydrated.supersedes.length > 0
            ? { supersedes: hydrated.supersedes }
            : {}),
        ...(temporalConflicts.length > 0 ? { temporalConflicts } : {}),
        ...(hydrated.notaryOrRegistryRef ? { notaryOrRegistryRef: hydrated.notaryOrRegistryRef } : {}),
        ...(hydrated.repertorioNumber ? { repertorioNumber: hydrated.repertorioNumber } : {}),
        notarizationDate: cleanNotarizationDate,
        hipotecasInscribed: Boolean(hydrated.hipotecasInscribed),
        hasCommercialFacultyEnami: hydrated.hasCommercialFacultyEnami ?? undefined,
        patentPayerParty: hydrated.patentPayerParty,
        ...(hydrated.executiveSummary ? { executiveSummary: hydrated.executiveSummary } : {}),
        criticalFacts,
        privateEconomicFacts,
        extractedDeadlines,
    };

    const legacyCompatibleTenure = {
        exploitationTitleType: hydrated.contractType,
        ...(hydrated.customTitleLabel ? { customTitleLabel: hydrated.customTitleLabel } : {}),
        ...(cleanGrantorName ? { thirdPartyGrantorName: cleanGrantorName } : {}),
        ...(cleanGrantorTaxId ? { thirdPartyGrantorTaxId: cleanGrantorTaxId } : {}),
        ...(cleanStartDate ? { thirdPartyStartDate: cleanStartDate } : {}),
        thirdPartyEndDate: cleanEndDate,
        isIndefinite: Boolean(hydrated.isIndefinite),
        ...(hydrated.notaryOrRegistryRef ? { notaryOrRegistryRef: hydrated.notaryOrRegistryRef } : {}),
        ...(hydrated.repertorioNumber ? { repertorioNumber: hydrated.repertorioNumber } : {}),
        ...(cleanNotarizationDate ? { notarizationDate: cleanNotarizationDate } : {}),
        hipotecasInscribed: Boolean(hydrated.hipotecasInscribed),
        hasCommercialFacultyEnami: hydrated.hasCommercialFacultyEnami ?? undefined,
        patentPayerParty: hydrated.patentPayerParty,
        ...(rehydratedLocationHints?.commune ? { commune: rehydratedLocationHints.commune } : {}),
        ...(rehydratedLocationHints?.region ? { region: rehydratedLocationHints.region } : {}),
        ...thirdPartyRolSurface,
    };

    const rawFindings = crossCheckFlags.map((flag) =>
        buildFindingFromCrossCheckFlag({
            pillarId: 'P3_THIRD_PARTY',
            flag,
            defaultRemediationTab: 'TIPO_USO',
            casSha256: casMetadata.casSha256,
        })
    );
    if (!cleanGrantorName) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P3_THIRD_PARTY',
                ruleCode: 'THIRD_PARTY_GRANTOR_MISSING',
                field: 'thirdPartyContract.grantorName',
                title: 'Título de tercero sin otorgante/arrendador identificado.',
                remediationTab: 'TIPO_USO',
                severity: 'CRITICAL',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!hydrated.isIndefinite && !cleanEndDate) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P3_THIRD_PARTY',
                ruleCode: 'THIRD_PARTY_EXPIRY_MISSING',
                field: 'thirdPartyContract.endDate',
                title: 'Título de tercero sin fecha de término acreditada.',
                remediationTab: 'TIPO_USO',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (!hydrated.notaryOrRegistryRef) {
        rawFindings.push(
            buildMissingCriticalFinding({
                pillarId: 'P3_THIRD_PARTY',
                ruleCode: 'THIRD_PARTY_REGISTRY_REF_MISSING',
                field: 'thirdPartyContract.notaryOrRegistryRef',
                title: 'Título de tercero sin referencia notarial o registral.',
                remediationTab: 'TIPO_USO',
                severity: 'ATTENTION',
                casSha256: casMetadata.casSha256,
            })
        );
    }
    if (hasIndefiniteVsEndDateConflict && explicitEndDateIso) {
        const conflictSources: PillarFinding['sources'] = [
            {
                pillarId: 'P3_THIRD_PARTY',
                casSha256: casMetadata.casSha256,
                value: explicitEndDateIso,
                sourcePage: temporalConflicts[temporalConflicts.length - 1]?.existing.sourcePage ?? 1,
                verbatimExcerpt:
                    temporalConflicts[temporalConflicts.length - 1]?.existing.verbatimExcerpt ??
                    `Fecha de término explícita: ${explicitEndDateIso}`,
            },
            {
                pillarId: 'P3_THIRD_PARTY',
                casSha256: casMetadata.casSha256,
                value: 'Indefinido',
                sourcePage: temporalConflicts[temporalConflicts.length - 1]?.incoming.sourcePage ?? null,
                verbatimExcerpt:
                    temporalConflicts[temporalConflicts.length - 1]?.incoming.verbatimExcerpt ??
                    'Cláusula declara plazo indefinido.',
            },
        ];
        rawFindings.push({
            findingId: computePillarFindingId({
                pillarId: 'P3_THIRD_PARTY',
                ruleCode: 'TEMPORAL_CONFLICT_AMBIGUOUS',
                field: 'thirdPartyContract.endDate',
                sources: conflictSources,
            }),
            kind: 'CONFLICT_TEMPORAL_AMBIGUOUS',
            severity: 'CRITICAL',
            ruleCode: 'TEMPORAL_CONFLICT_AMBIGUOUS',
            pillarId: 'P3_THIRD_PARTY',
            field: 'thirdPartyContract.endDate',
            sources: conflictSources,
            sourcePage: conflictSources[0].sourcePage ?? null,
            remediationTab: 'TIPO_USO',
            blockingOperation: true,
            status: 'OPEN',
            title: sanitizeFindingTitle(
                'Conflicto temporal: contrato declara plazo indefinido y fecha de término explícita.'
            ),
        });
    }
    const findings = deduplicatePillarFindings(rawFindings);

    return {
        mode: 'HYBRID_THIRD_PARTY_CONTRACT',
        documentCategory: 'CONTRATO_TERCERO',
        classificationConfidence: classification.confidence,
        classificationEngine: classification.engineUsed,
        summaryTitle:
            hydrated.summaryTitle ||
            hydrated.customTitleLabel ||
            `Título Tercero (${hydrated.contractType})`,
        executiveSummary: hydrated.executiveSummary || undefined,
        proposedFields,
        criticalFacts,
        privateEconomicFacts,
        locationHints: rehydratedLocationHints,
        structuredProposal: {
            thirdPartyContract: thirdPartyContractStructured,
            tenure: legacyCompatibleTenure,
        },
        deterministicValidations: {
            tenureFlags: [],
            crossCheckFlags,
            effectiveLegalExpiryDate,
            taxIdChecks,
        },
        extractedDeadlines,
        crossCheckFlags,
        findings,
        ...(Array.isArray(hydrated.supersedes) && hydrated.supersedes.length > 0
            ? { supersedes: hydrated.supersedes }
            : {}),
        ...(temporalConflicts.length > 0 ? { temporalConflicts } : {}),
        ...(typeof hydrated.renewable === 'boolean'
            ? { renewable: hydrated.renewable }
            : relativeRuleMeta
            ? { renewable: relativeRuleMeta.renewable }
            : {}),
        ...(hydrated.anchorKind
            ? { anchorKind: hydrated.anchorKind }
            : relativeRuleMeta?.anchorKind
            ? { anchorKind: relativeRuleMeta.anchorKind }
            : {}),
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
}
