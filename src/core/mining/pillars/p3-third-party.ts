import {
    computeEffectiveLegalExpiryDate,
    type ConcessionExpiryEntry,
    type DynamicContractFact,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type TemporalConflict,
} from '../../../contracts/mining-projects.contracts';
import { validateTaxId } from '../../../utils/taxIdValidator';
import { type EphemeralLegalTokenizer } from '../../privacy/ConfidentialityAirlockService';
import { type InlineMediaPart } from '../../resilient-ai-client';
import { formatIsoToChileanDateDdMmYyyy } from '../ChileanLegalDateParser';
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
    deduplicatePillarFindings,
} from './registry';
import {
    canonicalizeConcessionsCovered,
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
        norm === 'NO ESPECIFICADO' ||
        norm === 'NO ESPECIFICADO EN CONTRATO' ||
        norm === 'NO INDICADO' ||
        norm === 'NO CONSTA' ||
        norm === 'DESCONOCIDO' ||
        norm === 'SIN INFORMACION' ||
        norm === 'PENDIENTE' ||
        norm === 'N/A'
    ) {
        return undefined;
    }
    return trimmed;
}

/**
 * Extrae uno o varios RUT chilenos desde un campo (soportando co-otorgantes concatenados
 * como `"10.123.456-7 / 11.222.333-4"` sin romper la validación Módulo-11).
 */
function splitTaxIdCandidatesForValidation(raw: string): string[] {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return [];
    const matches = trimmed.match(/\b\d{1,2}(?:\.?\d{3}){2}-[\dkK]\b|\b\d{7,8}-[\dkK]\b/g);
    if (matches && matches.length >= 2) {
        return Array.from(new Set(matches.map((m) => m.trim())));
    }
    return [trimmed];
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

    const truncatedCollections: string[] = Array.isArray(ctx.truncatedCollections)
        ? [...ctx.truncatedCollections]
        : [];

    const { data: rawThirdParty, windowStats } = await runSegmentedOrSingleStructuredExtraction({
        tenantId: ctx.tenantId,
        pages,
        pdfBuffer,
        tokenizer,
        singlePassMedia,
        singlePassRawNativeText: rawNativeCombined,
        zodSchema: HybridThirdPartyAiSchema,
        gcsUri: ctx.gcsUri,
        windowSize: ctx.windowSize,
        overlap: ctx.overlap,
        maxConcurrentWindows: ctx.maxConcurrentWindows,
        truncatedCollections,
        buildPrompt: ({ windowHeader, tokenizedNativeText, isPdfMultimodal }) =>
            [
                'Actúa como Abogado Especialista en Derecho Minero Chileno (Código de Minería Ley 18.248 Art. 169/171, DS 132 Art. 596, Reglamento ENAMI). Pilar P3: CONTRATO_TERCERO.',
                'Analiza el 100% de las páginas de esta escritura/título habilitante de terceros (del folio 1 hasta notaría/repertorio/inscripción/cierre y anexos).',
                'REGLAS INVIOLABLES DE AISLAMIENTO P3:',
                '1. TOLERANCIA CERO A ALUCINACIONES Y AISLAMIENTO ABSOLUTO: extrae ÚNICAMENTE hechos reales verificables presentes en este PDF. JAMÁS uses fallback ni copies `grantorName` / `grantorTaxId` desde el CDV ni inventes el literal "NO DECLARADO EN CONTRATO".',
                '2. Conserva EXACTAMENTE los marcadores de tokenización (`<<RUT_1>>`, `<<TEL_1>>`, `<<EMAIL_1>>`, `<<UTM_1>>`, `<<GPS_1>>`, `<<CONTRACT_1>>`).',
                '3. Clasifica `contractType` entre: LEASE, SUBLEASE, CESSION, PURCHASE_SALE, PROMISE_OF_SALE, PURCHASE_OPTION_ART169, UNILATERAL_PURCHASE_OPTION, EXPLOITATION_CONTRACT, USUFRUCT, COMODATO, SPECIAL_MANDATE, MANDATE_OR_CESSION, OTHER_NOTARIZED_TITLE. Si es atípico o específico (ej. "Autorización y Ratificación Contrato de Arriendo"), pon el título exacto en `customTitleLabel`.',
                '4. Extrae explícitamente las partes REALES firmantes/otorgantes/ratificantes del documento: `grantorName`, `grantorTaxId` (otorgante principal), `grantors[]` (todos los co-otorgantes/comuneros/sucesión con `{name, taxId, role}`), `operatorName`, `operatorTaxId` (arrendatario/operador/cesionario/optante).',
                '5. Extrae vigencia y solemnidades: `startDate`, `endDate`, `inscriptionDate` (fecha de inscripción en Conservador de Minas si consta), `notificationDate` (fecha de notificación si consta), `isIndefinite`, `relativeTermRule` (ej. "4 años renovables tácitamente" o "3 años contados desde la inscripción"), `renewable` (true si contempla renovación tácita/automática), `concessionsCovered[]` (`{concessionName, rolNacionalMinero, surfaceHa, expiryDate}`), `notaryOrRegistryRef` (notaría, notario y/o Conservador de Minas), `repertorioNumber`, `notarizationDate`, `hipotecasInscribed` (true solo si consta inscripción en Registro de Hipotecas y Gravámenes), `hasCommercialFacultyEnami`, `patentPayerParty` ("GRANTOR"|"OPERATOR"|"SHARED"|"UNSPECIFIED").',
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
                '{"summaryTitle":"...","executiveSummary":"...","contractType":"LEASE","customTitleLabel":"","grantorName":"...","grantorTaxId":"","grantors":[{"name":"...","taxId":"","role":"ARRENDADOR"}],"operatorName":"...","operatorTaxId":"","startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","inscriptionDate":"YYYY-MM-DD","notificationDate":"YYYY-MM-DD","isIndefinite":false,"relativeTermRule":"","renewable":false,"concessionsCovered":[],"notaryOrRegistryRef":"","repertorioNumber":"","notarizationDate":"YYYY-MM-DD","hipotecasInscribed":false,"hasCommercialFacultyEnami":true,"patentPayerParty":"OPERATOR","criticalFacts":[],"privateEconomicFacts":[],"extractedDeadlines":[],"locationHints":{}}',
            ].join('\n'),
    });

    const hydrated = tokenizer.rehydrateValue(rawThirdParty);
    const cleanGrantors = Array.isArray(hydrated.grantors)
        ? hydrated.grantors
              .map((g) => {
                  const name = cleanGrantorPlaceholder(g?.name);
                  if (!name) return null;
                  const taxId = g?.taxId?.trim() || undefined;
                  const role = g?.role?.trim() || undefined;
                  return {
                      name,
                      ...(taxId ? { taxId } : {}),
                      ...(role ? { role } : {}),
                  };
              })
              .filter(
                  (g): g is { name: string; taxId?: string; role?: string } => g !== null
              )
        : [];
    const cleanGrantorName =
        cleanGrantorPlaceholder(hydrated.grantorName) ?? cleanGrantors[0]?.name;
    const cleanGrantorTaxId =
        hydrated.grantorTaxId?.trim() || cleanGrantors[0]?.taxId || undefined;
    const cleanOperatorName = cleanGrantorPlaceholder(hydrated.operatorName);
    const cleanOperatorTaxId = hydrated.operatorTaxId?.trim() || undefined;

    const taxIdChecks: LegalDeterministicValidationReport['taxIdChecks'] = [];
    const validatedGrantorRuts = new Set<string>();
    if (cleanGrantorTaxId) {
        const grantorRutParts = splitTaxIdCandidatesForValidation(cleanGrantorTaxId);
        grantorRutParts.forEach((rutPart, idx) => {
            const chk = validateTaxId(rutPart, 'CL');
            const field =
                grantorRutParts.length > 1
                    ? `thirdPartyContract.grantors[${idx}].taxId`
                    : 'thirdPartyContract.grantorTaxId';
            taxIdChecks.push({
                field,
                value: rutPart,
                valid: chk.valid,
                normalized: chk.normalized,
            });
            validatedGrantorRuts.add(chk.normalized || rutPart.toUpperCase());
        });
    }
    cleanGrantors.forEach((grantor, idx) => {
        if (!grantor.taxId) return;
        for (const rutPart of splitTaxIdCandidatesForValidation(grantor.taxId)) {
            const chk = validateTaxId(rutPart, 'CL');
            const key = chk.normalized || rutPart.toUpperCase();
            if (validatedGrantorRuts.has(key)) continue;
            taxIdChecks.push({
                field: `thirdPartyContract.grantors[${idx}].taxId`,
                value: rutPart,
                valid: chk.valid,
                normalized: chk.normalized,
            });
            validatedGrantorRuts.add(key);
        }
    });
    if (cleanOperatorTaxId) {
        const opRutParts = splitTaxIdCandidatesForValidation(cleanOperatorTaxId);
        opRutParts.forEach((rutPart, idx) => {
            const chk = validateTaxId(rutPart, 'CL');
            taxIdChecks.push({
                field:
                    opRutParts.length > 1
                        ? `thirdPartyContract.operatorTaxId[${idx}]`
                        : 'thirdPartyContract.operatorTaxId',
                value: rutPart,
                valid: chk.valid,
                normalized: chk.normalized,
            });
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
    const cleanInscriptionDate = normalizeIsoDateOrNull(hydrated.inscriptionDate);
    const cleanNotificationDate = normalizeIsoDateOrNull(hydrated.notificationDate);
    const explicitEndDateIso = normalizeIsoDateOrNull(hydrated.endDate);
    const relativeRuleMeta = parseRelativeTermRuleMetadata(hydrated.relativeTermRule);
    const hasIndefiniteVsEndDateConflict = Boolean(hydrated.isIndefinite && explicitEndDateIso);

    // NUNCA borrar silenciosamente un endDate explícito cuando isIndefinite === true.
    // Propagar `inscriptionDate` y `notificationDate` cuando existan en el contrato.
    const cleanEndDate: string | null =
        explicitEndDateIso ??
        (hydrated.isIndefinite
            ? null
            : deriveEndDateFromRelativeRule(
                  cleanStartDate || cleanNotarizationDate,
                  hydrated.relativeTermRule,
                  {
                      inscriptionDate: cleanInscriptionDate,
                      notificationDate: cleanNotificationDate,
                  }
              ));

    const resolvedRenewable: boolean | undefined =
        typeof hydrated.renewable === 'boolean'
            ? hydrated.renewable
            : relativeRuleMeta
            ? relativeRuleMeta.renewable
            : undefined;
    const resolvedAnchorKind = hydrated.anchorKind ?? relativeRuleMeta?.anchorKind ?? undefined;

    const normalizedCasSha = (casMetadata.casSha256 || '').toLowerCase();
    const temporalConflicts: TemporalConflict[] = Array.isArray(hydrated.temporalConflicts)
        ? hydrated.temporalConflicts.map((tc) => ({
              ...tc,
              existing: {
                  ...tc.existing,
                  ...(tc.existing?.casSha256
                      ? { casSha256: tc.existing.casSha256.toLowerCase() }
                      : normalizedCasSha
                      ? { casSha256: normalizedCasSha }
                      : {}),
              },
              incoming: {
                  ...tc.incoming,
                  ...(tc.incoming?.casSha256
                      ? { casSha256: tc.incoming.casSha256.toLowerCase() }
                      : normalizedCasSha
                      ? { casSha256: normalizedCasSha }
                      : {}),
              },
          }))
        : [];
    if (
        hasIndefiniteVsEndDateConflict &&
        explicitEndDateIso &&
        !temporalConflicts.some(
            (c) =>
                c.reason === 'INDEFINITE_VS_END_DATE' &&
                c.field === 'thirdPartyContract.endDate'
        )
    ) {
        const endDateFact = criticalFacts.find(
            (f) =>
                /vigencia|t[eé]rmino|plazo|vencim/i.test(`${f.label} ${f.value}`) &&
                f.value.includes(explicitEndDateIso.slice(0, 4))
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
                ...(normalizedCasSha ? { casSha256: normalizedCasSha } : {}),
                verbatimExcerpt:
                    endDateFact?.verbatimExcerpt ??
                    `Fecha de término explícita: ${explicitEndDateIso}`,
            },
            incoming: {
                value: 'Indefinido',
                effectiveDate: cleanStartDate ?? cleanNotarizationDate ?? null,
                sourcePage: indefFact?.sourcePage ?? null,
                ...(normalizedCasSha ? { casSha256: normalizedCasSha } : {}),
                verbatimExcerpt:
                    indefFact?.verbatimExcerpt ?? 'Cláusula declara plazo indefinido.',
            },
            status: 'OPEN',
        });
    }

    // Sintetizar `cleanEndDate` (explícita o derivada) en `extractedDeadlines[]` si no está presente
    if (cleanEndDate) {
        const alreadyHasContractEnd = extractedDeadlines.some(
            (d) =>
                d.dueDate === cleanEndDate &&
                /t[eé]rmino|vencimiento|contrato|vigencia|arriendo|opci[oó]n|renovaci[oó]n|t[ií]tulo/i.test(
                    d.label
                )
        );
        if (!alreadyHasContractEnd) {
            const titleLabel = hydrated.customTitleLabel || hydrated.contractType;
            extractedDeadlines.push({
                deadlineId: `tp_dl_end_${extractedDeadlines.length + 1}`,
                label: resolvedRenewable
                    ? `Vencimiento ciclo renovable (${titleLabel})`.slice(0, 180)
                    : `Vencimiento título tercero (${titleLabel})`.slice(0, 180),
                dueDate: cleanEndDate,
                leadAlertDays: 60,
                consequence: resolvedRenewable
                    ? 'Término de ciclo contractual con renovación tácita; requiere confirmación manual de continuidad.'
                    : 'Expiración del título habilitante de explotación por terceros.',
                sourcePage: 1,
                evidenceRef: {
                    sourcePage: 1,
                    verbatimExcerpt: (
                        hydrated.relativeTermRule ||
                        hydrated.executiveSummary?.slice(0, 260) ||
                        `Término acreditado: ${formatIsoToChileanDateDdMmYyyy(cleanEndDate)}`
                    ).slice(0, 400),
                },
            });
        }
    }

    // P3 aislado: no cruzar anticipadamente contra `ctx.project.sernageomin.expiryDate` (vive en P8).
    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(null, cleanEndDate);

    const isPurchaseSale = hydrated.contractType === 'PURCHASE_SALE';
    const ratificationCorpus = [
        hydrated.customTitleLabel,
        hydrated.summaryTitle,
        ctx.originalFilename,
        hydrated.contractType === 'OTHER_NOTARIZED_TITLE' ? hydrated.executiveSummary : undefined,
    ]
        .filter(Boolean)
        .join(' ');
    const isRatification = /\bRATIFICACI[OÓ]N\b/i.test(ratificationCorpus);

    const crossCheckFlags: DynamicCrossCheckFlag[] = [];
    const flagFieldHints = new WeakMap<DynamicCrossCheckFlag, string>();
    let endDateDaysRemaining: number | undefined;
    if (cleanEndDate) {
        const endMs = Date.parse(`${cleanEndDate}T23:59:59.999Z`);
        if (Number.isFinite(endMs)) {
            const nowMs = Date.now();
            endDateDaysRemaining = Math.ceil((endMs - nowMs) / (24 * 60 * 60 * 1000));
            const ddMmYyyy = formatIsoToChileanDateDdMmYyyy(cleanEndDate);
            if (resolvedRenewable === true && endDateDaysRemaining <= 60) {
                const renewalFlag: DynamicCrossCheckFlag = {
                    flagCode: 'RENEWAL_VERIFICATION_REQUIRED',
                    severity: 'ATTENTION',
                    message: `Renovación tácita pendiente de confirmación (ciclo ${ddMmYyyy}): confirme escribiendo "RENOVAR" y código dinámico por correo.`,
                    relatedEntity: ctx.projectId,
                };
                flagFieldHints.set(renewalFlag, 'thirdPartyContract.endDate');
                crossCheckFlags.push(renewalFlag);
            } else if (nowMs > endMs) {
                const expiredFlag: DynamicCrossCheckFlag = {
                    flagCode: 'THIRD_PARTY_TITLE_EXPIRED',
                    severity: 'CRITICAL',
                    message: `El título habilitante de tercero venció el ${ddMmYyyy}.`,
                    relatedEntity: ctx.projectId,
                };
                flagFieldHints.set(expiredFlag, 'thirdPartyContract.endDate');
                crossCheckFlags.push(expiredFlag);
            }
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
    if (hydrated.patentPayerParty === 'UNSPECIFIED' && !isPurchaseSale && !isRatification) {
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
            const rutFlag: DynamicCrossCheckFlag = {
                flagCode: 'INVALID_CHILEAN_RUT_MOD11',
                severity: 'ATTENTION',
                message: `RUT detectado en ${chk.field} (${chk.value}) no supera validación Módulo-11; requiere verificación manual.`,
            };
            flagFieldHints.set(rutFlag, chk.field);
            crossCheckFlags.push(rutFlag);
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

    const concessionsCovered = canonicalizeConcessionsCovered(hydrated.concessionsCovered || []);
    const resolvedExpiryByConcession: ConcessionExpiryEntry[] = Array.isArray(
        hydrated.expiryByConcession
    )
        ? [...hydrated.expiryByConcession]
        : [];
    for (const cc of concessionsCovered) {
        if (!cc.expiryDate) continue;
        const alreadyListed = resolvedExpiryByConcession.some(
            (e) =>
                stripAccentsUpper(e.concessionName) === stripAccentsUpper(cc.concessionName) &&
                e.expiryDate === cc.expiryDate
        );
        if (!alreadyListed) {
            resolvedExpiryByConcession.push({
                concessionName: cc.concessionName,
                ...(cc.rolNacionalMinero ? { rolNacionalMinero: cc.rolNacionalMinero } : {}),
                ...(typeof cc.surfaceHa === 'number' ? { surfaceHa: cc.surfaceHa } : {}),
                expiryDate: cc.expiryDate,
                ...(typeof cc.sourcePage === 'number' ? { sourcePage: cc.sourcePage } : {}),
            });
        }
    }

    // Poblar `structuredProposal.thirdPartyContract` directamente + compatibilidad `tenure` SIN fallback a CDV
    const thirdPartyContractStructured = {
        contractType: hydrated.contractType,
        ...(hydrated.customTitleLabel ? { customTitleLabel: hydrated.customTitleLabel } : {}),
        ...(cleanGrantorName ? { grantorName: cleanGrantorName } : {}),
        ...(cleanGrantorTaxId ? { grantorTaxId: cleanGrantorTaxId } : {}),
        ...(cleanGrantors.length > 0 ? { grantors: cleanGrantors } : {}),
        ...(cleanOperatorName ? { operatorName: cleanOperatorName } : {}),
        ...(cleanOperatorTaxId ? { operatorTaxId: cleanOperatorTaxId } : {}),
        startDate: cleanStartDate,
        endDate: cleanEndDate,
        ...(cleanInscriptionDate ? { inscriptionDate: cleanInscriptionDate } : {}),
        ...(cleanNotificationDate ? { notificationDate: cleanNotificationDate } : {}),
        isIndefinite: Boolean(hydrated.isIndefinite),
        ...(hydrated.relativeTermRule ? { relativeTermRule: hydrated.relativeTermRule } : {}),
        ...(typeof resolvedRenewable === 'boolean' ? { renewable: resolvedRenewable } : {}),
        ...(resolvedAnchorKind ? { anchorKind: resolvedAnchorKind } : {}),
        ...(concessionsCovered.length > 0 ? { concessionsCovered } : {}),
        ...(resolvedExpiryByConcession.length > 0
            ? { expiryByConcession: resolvedExpiryByConcession }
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

    const rawFindings = crossCheckFlags.map((flag) => {
        const isEndDateFlag =
            flag.flagCode === 'THIRD_PARTY_TITLE_EXPIRED' ||
            flag.flagCode === 'RENEWAL_VERIFICATION_REQUIRED';
        const built = buildFindingFromCrossCheckFlag({
            pillarId: 'P3_THIRD_PARTY',
            flag,
            defaultRemediationTab: 'TIPO_USO',
            defaultField: flagFieldHints.get(flag),
            casSha256: casMetadata.casSha256,
            dueDate: isEndDateFlag ? cleanEndDate : undefined,
            daysRemaining: isEndDateFlag ? endDateDaysRemaining : undefined,
        });
        if (flag.flagCode === 'RENEWAL_VERIFICATION_REQUIRED') {
            return {
                ...built,
                kind: 'EXPIRY' as const,
                severity: 'ATTENTION' as const,
                blockingOperation: false,
            };
        }
        return built;
    });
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
    if (!hydrated.isIndefinite && !cleanEndDate && !isPurchaseSale) {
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
    // Nota: `INDEFINITE_VS_END_DATE` queda registrado en `temporalConflicts[]` (con `casSha256.toLowerCase()`)
    // para que `runPostExtractionVerifiersAndDedupe` lo verifique y emita `CONFLICT_TEMPORAL_AMBIGUOUS` sin duplicación.
    const findings = deduplicatePillarFindings(rawFindings);
    const mergedTruncatedCollections = Array.from(
        new Set([
            ...truncatedCollections,
            ...(Array.isArray(hydrated.truncatedCollections) ? hydrated.truncatedCollections : []),
            ...(Array.isArray(windowStats?.truncatedCollections) ? windowStats.truncatedCollections : []),
        ])
    );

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
        ...(resolvedExpiryByConcession.length > 0
            ? { expiryByConcession: resolvedExpiryByConcession }
            : {}),
        ...(typeof resolvedRenewable === 'boolean' ? { renewable: resolvedRenewable } : {}),
        ...(resolvedAnchorKind ? { anchorKind: resolvedAnchorKind } : {}),
        ...(windowStats ? { windowStats } : {}),
        ...(mergedTruncatedCollections.length > 0
            ? { truncatedCollections: mergedTruncatedCollections }
            : {}),
        casMetadata,
        pageStats,
    } as MiningDocumentExtractionResult;
}
