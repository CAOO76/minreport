import { computeEffectiveLegalExpiryDate } from '../../../contracts/mining-projects.contracts';
import type { CanonicalGeoFix } from '../../../contracts/geo.contracts';
import { buildCanonicalGeoFix } from '../../geo/wgs84UtmProjection';
import { deriveInstrumentExpiryDate } from '../ChileanLegalDateParser';
import { resolveDocumentInstrumentClassification } from '../pillars/p4-instrument';
import { stripAccentsUpper } from '../pillars/shared';
import { resolveGeoCandidateFromHints } from './geo-resolver';
import {
    cleanFiniteElevation,
    cleanPositiveNumber,
    cleanString,
    cleanTaxIdCompact,
    coalesceConcessionsCovered,
    isChileanNaturalPersonRut,
    isMiningLegalEntityName,
    normalizeRolValue,
} from './normalizers';
import type {
    ConsolidatedPureOutput,
    ConsolidationPillarSource,
    FieldProvenanceMap,
    GeoResolutionCandidate,
    NormalizedPillarRecord,
    SetProvenanceFn,
} from './types';

export interface CorePillarsConsolidationInput {
    projectData: Record<string, any>;
    existingTenure: Record<string, any>;
    projectPatch: Record<string, any>;
    tenurePatch: Record<string, any>;
    prevProvenance: FieldProvenanceMap;
    p1Cdv?: NormalizedPillarRecord;
    p2Cert?: NormalizedPillarRecord;
    p2Receipt?: NormalizedPillarRecord;
    p3ThirdParty?: NormalizedPillarRecord;
    p4Instrument?: NormalizedPillarRecord;
    nowIso: string;
    preserveManualGeoFix?: boolean;
    setProv: SetProvenanceFn;
}

export interface CorePillarsConsolidationOutput {
    rolByPillar: Record<string, string>;
    surfaceByPillar: Record<string, number>;
    pertenenciasByPillar: Record<string, number>;
    ownerByPillar: Record<string, string>;
    communeByPillar: Record<string, string>;
    mergedTenure: Record<string, any>;
    mergedSern: Record<string, any>;
    mergedDigest: Record<string, any>;
    instExpiryIso: string | null;
    thirdPartyContractFinal: Record<string, any> | null;
    effectiveLegalExpiryDate: string | null;
    effectiveLegalExpirySource: ConsolidatedPureOutput['effectiveLegalExpirySource'];
    hasExactLocation: boolean;
    locationPrecision: ConsolidatedPureOutput['locationPrecision'];
}

export function consolidateCorePillars(
    input: CorePillarsConsolidationInput
): CorePillarsConsolidationOutput {
    const {
        projectData,
        existingTenure,
        projectPatch,
        tenurePatch,
        prevProvenance,
        p1Cdv,
        p2Cert,
        p2Receipt,
        p3ThirdParty,
        p4Instrument,
        nowIso,
        preserveManualGeoFix,
        setProv,
    } = input;

    // ── 1. P1_CDV: Titularidad Conservador de Minas (Aislamiento Absoluto, Cero RUT de TGR) ──
    const cdvPrimaryConcession = Array.isArray(p1Cdv?.cdv?.concessions)
        ? p1Cdv!.cdv!.concessions[0]
        : undefined;
    const p1OwnerName = cleanString(
        p1Cdv?.tenure?.registeredOwnerName || cdvPrimaryConcession?.registeredOwnerName
    );
    const p1OwnerTaxId = cleanString(
        p1Cdv?.tenure?.registeredOwnerTaxId || cdvPrimaryConcession?.registeredOwnerTaxId
    );
    const p1ConcessionName = cleanString(
        p1Cdv?.tenure?.concessionName || cdvPrimaryConcession?.concessionName
    );
    const p1Conservador = cleanString(
        p1Cdv?.tenure?.conservadorMinas || p1Cdv?.cdv?.conservadorMinas
    );
    const p1CdvIssueDate = cleanString(p1Cdv?.tenure?.cdvIssueDate || p1Cdv?.cdv?.cdvIssueDate);
    const p1Commune = cleanString(p1Cdv?.tenure?.commune || cdvPrimaryConcession?.commune);
    const p1Region = cleanString(p1Cdv?.tenure?.region || cdvPrimaryConcession?.region);
    const p1SiteSector = cleanString(
        p1Cdv?.tenure?.siteSector ||
            p1Cdv?.cdv?.siteSector ||
            cdvPrimaryConcession?.siteSector ||
            p1Cdv?.locationHints?.siteSector
    );
    const p1Fojas = cleanString(p1Cdv?.tenure?.fojas || cdvPrimaryConcession?.fojas);
    const p1Numero = cleanString(p1Cdv?.tenure?.numero || cdvPrimaryConcession?.numero);
    const p1Anio = cleanPositiveNumber(p1Cdv?.tenure?.anio ?? cdvPrimaryConcession?.anio);
    const p1RegistroTipo = cleanString(p1Cdv?.tenure?.registroTipo || cdvPrimaryConcession?.registroTipo);
    const p1CrsDatum = cleanString(p1Cdv?.tenure?.crsDatum || cdvPrimaryConcession?.crsDatum);
    const p1ConcessionType = cleanString(
        p1Cdv?.tenure?.concessionType || cdvPrimaryConcession?.concessionType
    );

    if (p1Cdv) {
        if (p1OwnerName) {
            tenurePatch.registeredOwnerName = p1OwnerName;
            setProv('tenure.registeredOwnerName', 'P1_CDV', p1Cdv.casSha256);
        }
        // Aislamiento estricto: `registeredOwnerTaxId` SOLO desde `P1_CDV`.
        // Si el CDV no imprime RUT, NO blanquear a ciegas; limpiar solo si hay contaminación TGR probada.
        if (p1OwnerTaxId) {
            tenurePatch.registeredOwnerTaxId = p1OwnerTaxId;
            setProv('tenure.registeredOwnerTaxId', 'P1_CDV', p1Cdv.casSha256);
        } else {
            const existingOwnerTax = cleanTaxIdCompact(existingTenure.registeredOwnerTaxId);
            const tgrTaxIds = new Set(
                [
                    existingTenure.tgrPayerTaxId,
                    existingTenure.tgrReceiptPayerTaxId,
                    p2Cert?.tgrPatent?.ownerTaxId,
                    p2Receipt?.tgrPatent?.ownerTaxId,
                ]
                    .map(cleanTaxIdCompact)
                    .filter(Boolean)
            );
            const ownerForCheck = p1OwnerName || cleanString(existingTenure.registeredOwnerName);
            const isProvenTgrContamination =
                Boolean(existingOwnerTax) &&
                (tgrTaxIds.has(existingOwnerTax) ||
                    (isMiningLegalEntityName(ownerForCheck) &&
                        isChileanNaturalPersonRut(existingOwnerTax)));
            if (isProvenTgrContamination) {
                tenurePatch.registeredOwnerTaxId = '';
                setProv('tenure.registeredOwnerTaxId', 'P1_CDV', p1Cdv.casSha256);
            }
        }
        // Propagar `cdv.gravamenes[]` y `concessions[1..n]` (antes descartados en P8)
        if (Array.isArray(p1Cdv.cdv?.gravamenes)) {
            tenurePatch.cdvGravamenes = p1Cdv.cdv!.gravamenes;
            projectPatch.cdvGravamenesCount = p1Cdv.cdv!.gravamenes.length;
            setProv('tenure.cdvGravamenes', 'P1_CDV', p1Cdv.casSha256);
        }
        if (Array.isArray(p1Cdv.cdv?.concessions) && p1Cdv.cdv!.concessions.length > 0) {
            tenurePatch.concessions = p1Cdv.cdv!.concessions;
            if (p1Cdv.cdv!.concessions.length > 1) {
                tenurePatch.additionalConcessions = p1Cdv.cdv!.concessions.slice(1);
                setProv('tenure.additionalConcessions', 'P1_CDV', p1Cdv.casSha256);
            }
        }
        if (p1ConcessionName) {
            tenurePatch.concessionName = p1ConcessionName;
            setProv('tenure.concessionName', 'P1_CDV', p1Cdv.casSha256);
        }
        if (p1Conservador) {
            tenurePatch.conservadorMinas = p1Conservador;
            setProv('tenure.conservadorMinas', 'P1_CDV', p1Cdv.casSha256);
        }
        if (p1CdvIssueDate) {
            tenurePatch.cdvIssueDate = p1CdvIssueDate;
            setProv('tenure.cdvIssueDate', 'P1_CDV', p1Cdv.casSha256);
        }
        if (p1Fojas) tenurePatch.fojas = p1Fojas;
        if (p1Numero) tenurePatch.numero = p1Numero;
        if (p1Anio) tenurePatch.anio = Math.round(p1Anio);
        if (p1RegistroTipo) tenurePatch.registroTipo = p1RegistroTipo;
        if (p1CrsDatum) tenurePatch.crsDatum = p1CrsDatum;
        if (p1ConcessionType) tenurePatch.concessionType = p1ConcessionType;
        if (p1Commune) {
            tenurePatch.commune = p1Commune;
            setProv('tenure.commune', 'P1_CDV', p1Cdv.casSha256);
        }
        if (p1Region) {
            tenurePatch.region = p1Region;
            setProv('tenure.region', 'P1_CDV', p1Cdv.casSha256);
        }
        if (p1Cdv.casSha256) {
            tenurePatch.cdvCasSha256 = p1Cdv.casSha256;
        }
    } else {
        // Incluso sin `pillar_extraction` P1 nueva, limpiar contaminación conocida de RUT persona natural TGR en SLM/SpA
        const existingOwnerName = cleanString(existingTenure.registeredOwnerName);
        const existingOwnerTax = cleanTaxIdCompact(existingTenure.registeredOwnerTaxId);
        const tgrTaxIds = new Set(
            [
                existingTenure.tgrPayerTaxId,
                existingTenure.tgrReceiptPayerTaxId,
                p2Cert?.tgrPatent?.ownerTaxId,
                p2Receipt?.tgrPatent?.ownerTaxId,
            ]
                .map(cleanTaxIdCompact)
                .filter(Boolean)
        );
        if (
            existingOwnerTax &&
            ((isMiningLegalEntityName(existingOwnerName) && isChileanNaturalPersonRut(existingOwnerTax)) ||
                (tgrTaxIds.has(existingOwnerTax) && isMiningLegalEntityName(existingOwnerName)))
        ) {
            tenurePatch.registeredOwnerTaxId = '';
            setProv('tenure.registeredOwnerTaxId', 'P1_CDV', existingTenure.cdvCasSha256 || null);
        }
    }

    // ── 2. P2_TGR (Dual Certificado vs Comprobante) ──
    if (p2Cert?.tgrPatent) {
        const tp = p2Cert.tgrPatent;
        tenurePatch.tgrDocumentSubtype = 'CERTIFICADO_PAGO';
        if (p2Cert.casSha256) tenurePatch.tgrPatentCasSha256 = p2Cert.casSha256;
        if (tp.certificateNumber) tenurePatch.tgrCertificateNumber = tp.certificateNumber;
        if (tp.payerName) tenurePatch.tgrPayerName = tp.payerName;
        if (tp.ownerTaxId) tenurePatch.tgrPayerTaxId = tp.ownerTaxId;
        if (tp.concessionName) tenurePatch.tgrPatentConcessionName = tp.concessionName;
        if (tp.commune) tenurePatch.tgrPatentCommune = tp.commune;
        if (tp.folioNumber) tenurePatch.tgrPatentFolio = tp.folioNumber;
        if (tp.paymentDate) tenurePatch.tgrPatentPaymentDate = tp.paymentDate;
        if (tp.periodEndDate) tenurePatch.tgrPatentPeriodEndDate = tp.periodEndDate;
        if (Array.isArray(tp.paidYears) && tp.paidYears.length > 0) {
            tenurePatch.tgrPatentPaidYears = tp.paidYears;
        }
        if (tp.tasaAnual) tenurePatch.tgrTasaAnual = tp.tasaAnual;
        if (typeof tp.valorUtm === 'number') tenurePatch.tgrValorUtm = tp.valorUtm;
        if (typeof tp.valorUtmMesPago === 'number') tenurePatch.tgrValorUtmMesPago = tp.valorUtmMesPago;
        if (typeof tp.totalPagadoClp === 'number') tenurePatch.tgrTotalPagadoClp = tp.totalPagadoClp;
        if (typeof tp.sancionArt149Clp === 'number') tenurePatch.tgrSancionArt149Clp = tp.sancionArt149Clp;
        if (typeof tp.reducedBenefit === 'boolean') tenurePatch.tgrPatentReducedBenefit = tp.reducedBenefit;
        if (typeof tp.latePaymentWithSurcharge === 'boolean') {
            tenurePatch.tgrLatePaymentWithSurcharge = tp.latePaymentWithSurcharge;
        }
        if (cleanString(tp.currency)) {
            tenurePatch.tgrCurrency = cleanString(tp.currency);
        }
        if (tp.fojas) tenurePatch.tgrFojas = tp.fojas;
        if (tp.numero) tenurePatch.tgrNumero = tp.numero;
        if (typeof tp.anio === 'number') tenurePatch.tgrAnio = tp.anio;
        if (tp.conservadorComuna) tenurePatch.tgrConservadorComuna = tp.conservadorComuna;
        if (typeof tp.cantidadPertenencias === 'number') {
            tenurePatch.tgrCantidadPertenencias = tp.cantidadPertenencias;
        }
        if (tp.ubicacionPertenencia) tenurePatch.tgrUbicacionPertenencia = tp.ubicacionPertenencia;
    }

    if (p2Receipt?.tgrPatent) {
        const rp = p2Receipt.tgrPatent;
        if (p2Receipt.casSha256) tenurePatch.tgrReceiptCasSha256 = p2Receipt.casSha256;
        if (rp.folioNumber) tenurePatch.tgrReceiptFolio = rp.folioNumber;
        if (typeof rp.latestPaidYear === 'number') tenurePatch.tgrReceiptPaidYear = rp.latestPaidYear;
        if (rp.dueDate) tenurePatch.tgrReceiptDueDate = rp.dueDate;
        if (rp.paymentDate) tenurePatch.tgrReceiptPaymentDate = rp.paymentDate;
        if (typeof rp.totalPagadoClp === 'number') tenurePatch.tgrReceiptTotalPaidClp = rp.totalPagadoClp;
        if (rp.bankInstitution) tenurePatch.tgrReceiptBankInstitution = rp.bankInstitution;
        if (rp.transactionId) tenurePatch.tgrReceiptTransactionId = rp.transactionId;
        if (rp.ownerTaxId) tenurePatch.tgrReceiptPayerTaxId = rp.ownerTaxId;
        if (typeof rp.latePaymentWithSurcharge === 'boolean' && tenurePatch.tgrLatePaymentWithSurcharge === undefined) {
            tenurePatch.tgrLatePaymentWithSurcharge = rp.latePaymentWithSurcharge;
        }
        if (cleanString(rp.currency) && !tenurePatch.tgrCurrency) {
            tenurePatch.tgrCurrency = cleanString(rp.currency);
        }
        if (!p2Cert && !existingTenure.tgrPatentCasSha256) {
            tenurePatch.tgrDocumentSubtype = 'COMPROBANTE_TRANSACCION';
        }
    }

    // ── 3. P3_THIRD_PARTY: Contrato de Tercero (Exclusivo P3, Prohibido Fallback CDV) ──
    const existingThirdParty =
        existingTenure.thirdPartyContract && typeof existingTenure.thirdPartyContract === 'object'
            ? { ...(existingTenure.thirdPartyContract as Record<string, any>) }
            : null;

    if (p3ThirdParty?.thirdPartyContract) {
        const tp = p3ThirdParty.thirdPartyContract;
        const cleanGrantor = cleanString(tp.grantorName);
        const isFakePlaceholder = stripAccentsUpper(cleanGrantor) === 'NO DECLARADO EN CONTRATO';
        const mergedContract: Record<string, any> = {
            ...(existingThirdParty || {}),
            contractType: tp.contractType || existingThirdParty?.contractType || 'OTHER_NOTARIZED_TITLE',
            ...(tp.customTitleLabel ? { customTitleLabel: tp.customTitleLabel } : {}),
            ...(cleanGrantor && !isFakePlaceholder ? { grantorName: cleanGrantor } : {}),
            ...(cleanString(tp.grantorTaxId) ? { grantorTaxId: cleanString(tp.grantorTaxId) } : {}),
            ...(cleanString(tp.operatorName) ? { operatorName: cleanString(tp.operatorName) } : {}),
            ...(cleanString(tp.operatorTaxId) ? { operatorTaxId: cleanString(tp.operatorTaxId) } : {}),
            ...(tp.startDate !== undefined ? { startDate: tp.startDate } : {}),
            ...(tp.endDate !== undefined ? { endDate: tp.endDate } : {}),
            ...(typeof tp.isIndefinite === 'boolean' ? { isIndefinite: tp.isIndefinite } : {}),
            ...(cleanString(tp.relativeTermRule)
                ? { relativeTermRule: cleanString(tp.relativeTermRule) }
                : {}),
            ...(typeof tp.renewable === 'boolean' ? { renewable: tp.renewable } : {}),
            ...(tp.anchorKind ? { anchorKind: tp.anchorKind } : {}),
            ...(Array.isArray(tp.expiryByConcession) && tp.expiryByConcession.length > 0
                ? { expiryByConcession: tp.expiryByConcession }
                : {}),
            ...(Array.isArray(tp.supersedes) && tp.supersedes.length > 0
                ? { supersedes: tp.supersedes }
                : {}),
            ...(Array.isArray(tp.temporalConflicts) && tp.temporalConflicts.length > 0
                ? { temporalConflicts: tp.temporalConflicts }
                : {}),
            ...(cleanString(tp.notaryOrRegistryRef)
                ? { notaryOrRegistryRef: cleanString(tp.notaryOrRegistryRef) }
                : {}),
            ...(cleanString(tp.repertorioNumber)
                ? { repertorioNumber: cleanString(tp.repertorioNumber) }
                : {}),
            ...(tp.notarizationDate !== undefined ? { notarizationDate: tp.notarizationDate } : {}),
            ...(typeof tp.hipotecasInscribed === 'boolean'
                ? { hipotecasInscribed: tp.hipotecasInscribed }
                : {}),
            ...(tp.hasCommercialFacultyEnami !== undefined
                ? { hasCommercialFacultyEnami: tp.hasCommercialFacultyEnami }
                : {}),
            ...(tp.patentPayerParty ? { patentPayerParty: tp.patentPayerParty } : {}),
            ...(cleanString(tp.executiveSummary)
                ? { executiveSummary: cleanString(tp.executiveSummary) }
                : {}),
            ...(Array.isArray(tp.criticalFacts) ? { criticalFacts: tp.criticalFacts } : {}),
            ...(Array.isArray(tp.extractedDeadlines)
                ? { extractedDeadlines: tp.extractedDeadlines }
                : {}),
            ...(p3ThirdParty.casSha256 ? { contractCasSha256: p3ThirdParty.casSha256 } : {}),
        };
        // Nunca filtrar `privateEconomicFacts` al objeto público `thirdPartyContract`
        delete mergedContract.privateEconomicFacts;
        tenurePatch.thirdPartyContract = mergedContract;
        tenurePatch.exploitationTitleType = mergedContract.contractType;
        setProv('tenure.thirdPartyContract', 'P3_THIRD_PARTY', p3ThirdParty.casSha256);
        if (mergedContract.grantorName) {
            setProv('tenure.thirdPartyContract.grantorName', 'P3_THIRD_PARTY', p3ThirdParty.casSha256);
        }
        if (mergedContract.endDate) {
            setProv('tenure.thirdPartyContract.endDate', 'P3_THIRD_PARTY', p3ThirdParty.casSha256);
        }
    } else if (existingThirdParty) {
        if (stripAccentsUpper(existingThirdParty.grantorName) === 'NO DECLARADO EN CONTRATO') {
            tenurePatch.thirdPartyContract = { ...existingThirdParty, grantorName: '' };
        }
    }

    // ── 4. P4_INSTRUMENT: PEC / DM / Plan de Cierre Ley 20.551 / Minerales / Código Proyecto ──
    const existingSern =
        projectData.sernageomin && typeof projectData.sernageomin === 'object'
            ? { ...(projectData.sernageomin as Record<string, any>) }
            : {};
    const existingDigest =
        projectData.instrumentDigest && typeof projectData.instrumentDigest === 'object'
            ? { ...(projectData.instrumentDigest as Record<string, any>) }
            : {};

    const p4Digest = p4Instrument?.instrumentDigest || null;
    const p4Sern = p4Instrument?.sernageomin || null;

    const nextSern: Record<string, any> = { ...existingSern };
    const nextDigest: Record<string, any> = { ...existingDigest };

    if (p4Instrument && (p4Digest || p4Sern)) {
        const resNum = cleanString(p4Digest?.resolutionNumber || p4Sern?.resolutionNumber);
        const resDate = cleanString(p4Digest?.resolutionDate || p4Sern?.resolutionDate) || null;
        const notifDate = cleanString(p4Digest?.notificationDate || p4Sern?.notificationDate) || null;
        const usefulLife = cleanPositiveNumber(p4Digest?.usefulLifeYears ?? p4Sern?.usefulLifeYears);
        const explicitExp = cleanString(p4Digest?.expiryDate || p4Sern?.expiryDate) || null;

        const derivedInstExp = deriveInstrumentExpiryDate({
            explicitExpiryDate: explicitExp,
            resolutionDate: resDate,
            notificationDate: notifDate,
            usefulLifeYears: usefulLife,
            rawText: cleanString(p4Digest?.executiveSummary || p4Instrument.raw?.rawExpiryText) || null,
        });

        const closureRes = cleanString(p4Digest?.closurePlanResolution || p4Sern?.closurePlanResolution);
        const closureResDate =
            cleanString(p4Digest?.closurePlanResolutionDate || p4Sern?.closurePlanResolutionDate) || null;
        const closureUsefulLife = cleanPositiveNumber(
            p4Digest?.closurePlanUsefulLifeYears ?? p4Sern?.closurePlanUsefulLifeYears
        );
        const explicitClosureExp =
            cleanString(p4Digest?.closurePlanExpiryDate || p4Sern?.closurePlanExpiryDate) || null;

        const derivedClosureExp =
            closureRes || explicitClosureExp || closureResDate || closureUsefulLife !== null
                ? deriveInstrumentExpiryDate({
                      explicitExpiryDate: explicitClosureExp,
                      resolutionDate: closureResDate,
                      usefulLifeYears: closureUsefulLife,
                  })
                : { expiryDate: null, expiryBasis: 'UNVERIFIED' as const };

        if (resNum) {
            nextSern.resolutionNumber = resNum;
            nextDigest.resolutionNumber = resNum;
            setProv('sernageomin.resolutionNumber', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (resDate) {
            nextSern.resolutionDate = resDate;
            nextDigest.resolutionDate = resDate;
            setProv('sernageomin.resolutionDate', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (notifDate) {
            nextSern.notificationDate = notifDate;
            nextDigest.notificationDate = notifDate;
            setProv('sernageomin.notificationDate', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (derivedInstExp.expiryDate) {
            nextSern.expiryDate = derivedInstExp.expiryDate;
            nextDigest.expiryDate = derivedInstExp.expiryDate;
            nextDigest.expiryBasis = derivedInstExp.expiryBasis;
            setProv('sernageomin.expiryDate', 'P4_INSTRUMENT', p4Instrument.casSha256);
        } else if (p4Digest?.expiryBasis) {
            nextDigest.expiryBasis = p4Digest.expiryBasis;
        }
        if (p4Digest?.closurePlanFinancialGuaranteeClpOrUf || p4Sern?.closurePlanFinancialGuaranteeClpOrUf) {
            const guar = cleanString(
                p4Digest?.closurePlanFinancialGuaranteeClpOrUf || p4Sern?.closurePlanFinancialGuaranteeClpOrUf
            );
            if (guar) {
                nextSern.closurePlanFinancialGuaranteeClpOrUf = guar;
                nextDigest.closurePlanFinancialGuaranteeClpOrUf = guar;
            }
        }
        if (p4Digest?.closurePlanAuditDueDate || p4Sern?.closurePlanAuditDueDate) {
            const auditDue = cleanString(
                p4Digest?.closurePlanAuditDueDate || p4Sern?.closurePlanAuditDueDate
            );
            if (auditDue) {
                nextSern.closurePlanAuditDueDate = auditDue;
                nextDigest.closurePlanAuditDueDate = auditDue;
            }
        }
        if (Array.isArray(p4Digest?.amendments) && p4Digest!.amendments.length > 0) {
            const seenAmend = new Set<string>();
            const mergedAmendments: any[] = [];
            for (const a of [
                ...(Array.isArray(existingSern.amendments) ? existingSern.amendments : []),
                ...(Array.isArray(existingDigest.amendments) ? existingDigest.amendments : []),
                ...p4Digest!.amendments,
            ]) {
                if (!a || typeof a !== 'object') continue;
                const sig = `${stripAccentsUpper(a.resolutionNumber)}|${stripAccentsUpper(a.resolutionDate)}|${stripAccentsUpper(a.summary)}`;
                if (seenAmend.has(sig)) continue;
                seenAmend.add(sig);
                mergedAmendments.push(a);
            }
            nextSern.amendments = mergedAmendments;
            nextDigest.amendments = mergedAmendments;
        }
        if (Array.isArray(p4Digest?.extensions) && p4Digest!.extensions.length > 0) {
            const seenExt = new Set<string>();
            const mergedExtensions: any[] = [];
            for (const e of [
                ...(Array.isArray(existingSern.extensions) ? existingSern.extensions : []),
                ...(Array.isArray(existingDigest.extensions) ? existingDigest.extensions : []),
                ...p4Digest!.extensions,
            ]) {
                if (!e || typeof e !== 'object') continue;
                const sig = `${stripAccentsUpper(e.label)}|${stripAccentsUpper(e.extendedUntilDate)}|${stripAccentsUpper(e.resolutionNumber)}`;
                if (seenExt.has(sig)) continue;
                seenExt.add(sig);
                mergedExtensions.push(e);
            }
            nextSern.extensions = mergedExtensions;
            nextDigest.extensions = mergedExtensions;
        }
        if (Array.isArray(p4Digest?.expiryByConcession) && p4Digest!.expiryByConcession.length > 0) {
            const seenExpC = new Set<string>();
            const mergedExpC: any[] = [];
            for (const entry of [
                ...(Array.isArray(existingDigest.expiryByConcession) ? existingDigest.expiryByConcession : []),
                ...p4Digest!.expiryByConcession,
            ]) {
                if (!entry || typeof entry !== 'object') continue;
                const sig = `${stripAccentsUpper(entry.concessionName)}|${stripAccentsUpper(entry.rolNacionalMinero)}|${stripAccentsUpper(entry.expiryDate)}`;
                if (seenExpC.has(sig)) continue;
                seenExpC.add(sig);
                mergedExpC.push(entry);
            }
            nextDigest.expiryByConcession = mergedExpC;
        }
        if (typeof p4Digest?.renewable === 'boolean') {
            nextDigest.renewable = p4Digest.renewable;
        }
        if (p4Digest?.anchorKind) {
            nextDigest.anchorKind = p4Digest.anchorKind;
        }
        if (Array.isArray(p4Digest?.supersedes) && p4Digest!.supersedes.length > 0) {
            nextDigest.supersedes = p4Digest.supersedes;
        }
        if (Array.isArray(p4Digest?.temporalConflicts) && p4Digest!.temporalConflicts.length > 0) {
            nextDigest.temporalConflicts = p4Digest.temporalConflicts;
        }
        const monthlyTpm = cleanPositiveNumber(
            p4Digest?.authorizedMonthlyTpm ?? p4Sern?.authorizedMonthlyTpm
        );
        if (monthlyTpm !== null) {
            nextSern.authorizedMonthlyTpm = monthlyTpm;
            nextDigest.authorizedMonthlyTpm = monthlyTpm;
            setProv('sernageomin.authorizedMonthlyTpm', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (usefulLife !== null) {
            nextSern.usefulLifeYears = usefulLife;
            nextDigest.usefulLifeYears = usefulLife;
        }
        if (closureRes) {
            nextSern.closurePlanResolution = closureRes;
            nextDigest.closurePlanResolution = closureRes;
            setProv('sernageomin.closurePlanResolution', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (closureResDate) {
            nextSern.closurePlanResolutionDate = closureResDate;
            nextDigest.closurePlanResolutionDate = closureResDate;
        }
        if (closureUsefulLife !== null) {
            nextSern.closurePlanUsefulLifeYears = closureUsefulLife;
            nextDigest.closurePlanUsefulLifeYears = closureUsefulLife;
        }
        if (derivedClosureExp.expiryDate) {
            nextSern.closurePlanExpiryDate = derivedClosureExp.expiryDate;
            nextDigest.closurePlanExpiryDate = derivedClosureExp.expiryDate;
            setProv('sernageomin.closurePlanExpiryDate', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        const closureType = cleanString(p4Digest?.closurePlanType || p4Sern?.closurePlanType);
        if (closureType) {
            nextSern.closurePlanType = closureType;
            nextDigest.closurePlanType = closureType;
        } else if (closureRes && (!nextSern.closurePlanType || nextSern.closurePlanType === 'PENDING')) {
            nextSern.closurePlanType = 'SIMPLIFIED';
            nextDigest.closurePlanType = 'SIMPLIFIED';
        }
        const rcaNumber = cleanString(p4Digest?.rcaNumber || p4Sern?.rcaNumber);
        if (rcaNumber) {
            nextSern.rcaNumber = rcaNumber;
            nextDigest.rcaNumber = rcaNumber;
        }
        const art21 = cleanString(p4Digest?.art21NoticeDate || p4Sern?.art21NoticeDate);
        if (art21) {
            nextSern.art21NoticeDate = art21;
            nextDigest.art21NoticeDate = art21;
        }
        const extractionMethod = cleanString(p4Digest?.extractionMethod || p4Sern?.extractionMethod);
        if (extractionMethod) {
            nextSern.extractionMethod = extractionMethod;
            nextDigest.extractionMethod = extractionMethod;
        }
        const contractConditionNote = cleanString(
            p4Digest?.contractConditionNote || p4Sern?.contractConditionNote
        );
        if (contractConditionNote) {
            nextSern.contractConditionNote = contractConditionNote;
            nextDigest.contractConditionNote = contractConditionNote;
            setProv('sernageomin.contractConditionNote', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        const siteCommuneDeclared = cleanString(
            p4Digest?.siteCommuneDeclared || p4Sern?.siteCommuneDeclared
        );
        if (siteCommuneDeclared) {
            nextSern.siteCommuneDeclared = siteCommuneDeclared;
            nextDigest.siteCommuneDeclared = siteCommuneDeclared;
            projectPatch.siteCommuneDeclared = siteCommuneDeclared;
            setProv('sernageomin.siteCommuneDeclared', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }
        if (p4Instrument.casSha256) {
            nextSern.resolutionCasSha256 = p4Instrument.casSha256;
            nextDigest.casSha256 = p4Instrument.casSha256;
        }
        if (p4Digest?.instrumentCategory) nextDigest.instrumentCategory = p4Digest.instrumentCategory;
        if (p4Digest?.originalDocumentTitle) nextDigest.originalDocumentTitle = p4Digest.originalDocumentTitle;
        if (p4Digest?.regulatorySubRegime) nextDigest.regulatorySubRegime = p4Digest.regulatorySubRegime;
        if (p4Digest?.executiveSummary) nextDigest.executiveSummary = p4Digest.executiveSummary;
        if (Array.isArray(p4Digest?.criticalFacts) && p4Digest.criticalFacts.length > 0) {
            nextDigest.criticalFacts = p4Digest.criticalFacts;
        }
        if (Array.isArray(p4Digest?.extractedDeadlines) && p4Digest.extractedDeadlines.length > 0) {
            nextDigest.extractedDeadlines = p4Digest.extractedDeadlines;
        }
        if (Array.isArray(p4Digest?.extractedMedia) && p4Digest.extractedMedia.length > 0) {
            nextDigest.extractedMedia = p4Digest.extractedMedia;
        }
        if (Array.isArray(p4Digest?.concessionsCovered) && p4Digest.concessionsCovered.length > 0) {
            nextDigest.concessionsCovered = coalesceConcessionsCovered(p4Digest.concessionsCovered);
        }

        const p4ProjectCode = cleanString(p4Digest?.projectCode || p4Instrument.raw?.projectCode);
        if (p4ProjectCode) {
            projectPatch.projectCode = p4ProjectCode;
            nextDigest.projectCode = p4ProjectCode;
            setProv('projectCode', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }

        const p4Minerals: string[] = Array.isArray(p4Digest?.mineralTargets)
            ? p4Digest!.mineralTargets.map((m: unknown) => cleanString(m)).filter(Boolean)
            : [];
        if (p4Minerals.length > 0) {
            projectPatch.mineralTargets = p4Minerals.slice(0, 12);
            nextDigest.mineralTargets = p4Minerals.slice(0, 12);
            setProv('mineralTargets', 'P4_INSTRUMENT', p4Instrument.casSha256);
        }

        const resolvedP4Class = resolveDocumentInstrumentClassification({
            originalDocumentTitle:
                cleanString(
                    p4Digest?.originalDocumentTitle ||
                        p4Sern?.originalDocumentTitle ||
                        nextDigest.originalDocumentTitle
                ) || null,
            summaryTitle: cleanString(p4Instrument.raw?.summaryTitle) || null,
            originalFilename:
                cleanString(p4Instrument.raw?.originalFilename || nextDigest.fileName) || null,
            executiveSummary: cleanString(p4Digest?.executiveSummary || nextDigest.executiveSummary) || null,
            criticalFacts: Array.isArray(p4Digest?.criticalFacts)
                ? p4Digest.criticalFacts
                : Array.isArray(nextDigest.criticalFacts)
                ? nextDigest.criticalFacts
                : undefined,
            aiInstrumentCategory: (cleanString(p4Digest?.instrumentCategory || nextDigest.instrumentCategory) || null) as
                | 'PEC'
                | 'DECLARACION_MINERA'
                | null,
            aiRegulatoryStage: (cleanString(p4Sern?.regulatoryStage || projectData.regulatoryStage) || null) as any,
            aiClosurePlanType: (cleanString(nextDigest.closurePlanType || nextSern.closurePlanType) || null) as any,
            closurePlanResolution:
                cleanString(nextDigest.closurePlanResolution || nextSern.closurePlanResolution) || null,
            regulatorySubRegime:
                cleanString(p4Digest?.regulatorySubRegime || nextDigest.regulatorySubRegime) || null,
            authorizedMonthlyTpm:
                cleanPositiveNumber(
                    nextSern.authorizedMonthlyTpm ?? nextDigest.authorizedMonthlyTpm
                ) ?? null,
        });

        nextDigest.instrumentCategory = resolvedP4Class.instrumentCategory;
        nextDigest.regulatorySubRegime = resolvedP4Class.regulatorySubRegime;
        if (resolvedP4Class.closurePlanType !== null) {
            nextDigest.closurePlanType = resolvedP4Class.closurePlanType;
            nextSern.closurePlanType = resolvedP4Class.closurePlanType;
        }
        if (resolvedP4Class.instrumentCategory === 'PEC') {
            projectPatch.regulatoryStage =
                p4Sern?.regulatoryStage && p4Sern.regulatoryStage !== 'DECLARACION_MINERA'
                    ? p4Sern.regulatoryStage
                    : resolvedP4Class.regulatoryStage;
        } else {
            projectPatch.regulatoryStage = resolvedP4Class.regulatoryStage;
        }

        projectPatch.sernageomin = nextSern;
        if (nextDigest.instrumentCategory) {
            projectPatch.instrumentDigest = nextDigest;
        }
    } else {
        const derivedExistingInst = deriveInstrumentExpiryDate({
            explicitExpiryDate: existingSern.expiryDate ?? existingDigest.expiryDate ?? null,
            resolutionDate: existingSern.resolutionDate ?? existingDigest.resolutionDate ?? null,
            notificationDate:
                existingSern.notificationDate ?? existingDigest.notificationDate ?? null,
            usefulLifeYears:
                existingDigest.usefulLifeYears ?? existingSern.usefulLifeYears ?? null,
            rawText: cleanString(existingDigest.executiveSummary) || null,
        });
        if (derivedExistingInst.expiryDate) {
            let instRepaired = false;
            if (!cleanString(nextSern.expiryDate)) {
                nextSern.expiryDate = derivedExistingInst.expiryDate;
                instRepaired = true;
            }
            if (!cleanString(nextDigest.expiryDate)) {
                nextDigest.expiryDate = derivedExistingInst.expiryDate;
                instRepaired = true;
            }
            const prevBasis = cleanString(nextDigest.expiryBasis);
            if (
                nextDigest.instrumentCategory &&
                (!prevBasis ||
                    prevBasis === 'UNVERIFIED' ||
                    prevBasis === 'RELATIVE_FROM_NOTIFICATION')
            ) {
                nextDigest.expiryBasis = derivedExistingInst.expiryBasis;
                instRepaired = true;
            }
            if (instRepaired) {
                projectPatch.sernageomin = nextSern;
                if (nextDigest.instrumentCategory) {
                    projectPatch.instrumentDigest = nextDigest;
                }
            }
        }

        if (
            existingSern.closurePlanResolutionDate ||
            existingSern.closurePlanUsefulLifeYears ||
            existingDigest.closurePlanResolutionDate ||
            existingDigest.closurePlanUsefulLifeYears
        ) {
            const derivedClosure = deriveInstrumentExpiryDate({
                explicitExpiryDate: existingSern.closurePlanExpiryDate ?? existingDigest.closurePlanExpiryDate,
                resolutionDate:
                    existingSern.closurePlanResolutionDate ??
                    existingDigest.closurePlanResolutionDate,
                usefulLifeYears:
                    existingSern.closurePlanUsefulLifeYears ?? existingDigest.closurePlanUsefulLifeYears,
            });
            if (derivedClosure.expiryDate && !existingSern.closurePlanExpiryDate) {
                nextSern.closurePlanExpiryDate = derivedClosure.expiryDate;
                projectPatch.sernageomin = nextSern;
                if (nextDigest.instrumentCategory && !nextDigest.closurePlanExpiryDate) {
                    nextDigest.closurePlanExpiryDate = derivedClosure.expiryDate;
                    projectPatch.instrumentDigest = nextDigest;
                }
                setProv('sernageomin.closurePlanExpiryDate', 'SYSTEM_DERIVED');
            }
        }

        const hasExistingTextEvidence = Boolean(
            cleanString(existingDigest.originalDocumentTitle) ||
                cleanString(existingDigest.executiveSummary) ||
                (Array.isArray(existingDigest.criticalFacts) && existingDigest.criticalFacts.length > 0) ||
                cleanString(existingDigest.closurePlanResolution || existingSern.closurePlanResolution) ||
                cleanString(existingDigest.fileName)
        );
        const existingFlaggedAsDm =
            cleanString(existingDigest.instrumentCategory) === 'DECLARACION_MINERA' ||
            cleanString(projectData.regulatoryStage) === 'DECLARACION_MINERA';
        if (hasExistingTextEvidence && existingFlaggedAsDm) {
            const repairedClass = resolveDocumentInstrumentClassification({
                originalDocumentTitle: cleanString(existingDigest.originalDocumentTitle) || null,
                originalFilename: cleanString(existingDigest.fileName) || null,
                executiveSummary: cleanString(existingDigest.executiveSummary) || null,
                criticalFacts: Array.isArray(existingDigest.criticalFacts)
                    ? existingDigest.criticalFacts
                    : undefined,
                aiInstrumentCategory: (cleanString(existingDigest.instrumentCategory) || null) as any,
                aiRegulatoryStage: (cleanString(projectData.regulatoryStage) || null) as any,
                aiClosurePlanType: (cleanString(
                    existingDigest.closurePlanType || existingSern.closurePlanType
                ) || null) as any,
                closurePlanResolution:
                    cleanString(
                        existingDigest.closurePlanResolution || existingSern.closurePlanResolution
                    ) || null,
                regulatorySubRegime: cleanString(existingDigest.regulatorySubRegime) || null,
                authorizedMonthlyTpm:
                    cleanPositiveNumber(
                        existingSern.authorizedMonthlyTpm ?? existingDigest.authorizedMonthlyTpm
                    ) ?? null,
            });
            if (repairedClass.instrumentCategory === 'PEC') {
                nextDigest.instrumentCategory = 'PEC';
                nextDigest.regulatorySubRegime = repairedClass.regulatorySubRegime;
                if (repairedClass.closurePlanType !== null) {
                    nextDigest.closurePlanType = repairedClass.closurePlanType;
                    nextSern.closurePlanType = repairedClass.closurePlanType;
                }
                projectPatch.regulatoryStage = repairedClass.regulatoryStage;
                projectPatch.instrumentDigest = nextDigest;
                projectPatch.sernageomin = nextSern;
                setProv('instrumentDigest.instrumentCategory', 'SYSTEM_DERIVED');
            }
        }
    }

    // Reparación y sincronización determinista sobre `nextDigest` (aplica también a fichas ya almacenadas)
    if (Array.isArray(nextDigest.concessionsCovered) && nextDigest.concessionsCovered.length > 0) {
        const coalesced = coalesceConcessionsCovered(nextDigest.concessionsCovered);
        const changed =
            coalesced.length !== nextDigest.concessionsCovered.length ||
            JSON.stringify(coalesced) !== JSON.stringify(nextDigest.concessionsCovered);
        nextDigest.concessionsCovered = coalesced;
        if (changed && nextDigest.instrumentCategory) {
            projectPatch.instrumentDigest = nextDigest;
        }
    }

    if (nextDigest.instrumentCategory) {
        const existingDeadlines: Array<Record<string, any>> = Array.isArray(
            nextDigest.extractedDeadlines
        )
            ? nextDigest.extractedDeadlines.filter((d: unknown) => Boolean(d && typeof d === 'object'))
            : [];
        const baseDeadlines = existingDeadlines.filter((d) => {
            const id = cleanString(d.deadlineId);
            return (
                id !== 'p8_dl_instrument_expiry' &&
                id !== 'p8_dl_closure_plan_expiry' &&
                id !== 'p8_dl_closure_plan_audit'
            );
        });
        const syncedDeadlines = [...baseDeadlines];

        const resolvedDigestExpiry = cleanString(nextDigest.expiryDate || nextSern.expiryDate);
        if (resolvedDigestExpiry) {
            const hasInstDeadline = syncedDeadlines.some((d) => {
                const due = cleanString(d.dueDate).slice(0, 10);
                if (due !== resolvedDigestExpiry.slice(0, 10)) return false;
                const normLbl = stripAccentsUpper(d.label);
                return (
                    !normLbl.includes('CIERRE') &&
                    !normLbl.includes('AUDITORIA') &&
                    /(VENCIMIENTO|EXPIRACION|TERMINO|VIGENCIA|PEC|DECLARACION\s+MINERA|SERNAGEOMIN|RESOLUCION|PERMISO|INSTRUMENTO)/.test(
                        normLbl
                    )
                );
            });
            if (!hasInstDeadline) {
                syncedDeadlines.push({
                    deadlineId: 'p8_dl_instrument_expiry',
                    label:
                        nextDigest.instrumentCategory === 'DECLARACION_MINERA'
                            ? 'Vencimiento Declaración Minera SERNAGEOMIN'
                            : 'Vencimiento PEC SERNAGEOMIN',
                    dueDate: resolvedDigestExpiry.slice(0, 10),
                    leadAlertDays: 90,
                    consequence: 'Expiración de autorización de explotación SERNAGEOMIN.',
                    sourcePage: 1,
                });
            }
        }

        const resolvedClosureExpiry = cleanString(
            nextDigest.closurePlanExpiryDate || nextSern.closurePlanExpiryDate
        );
        if (resolvedClosureExpiry) {
            const hasClosureDeadline = syncedDeadlines.some((d) => {
                const due = cleanString(d.dueDate).slice(0, 10);
                if (due !== resolvedClosureExpiry.slice(0, 10)) return false;
                const normLbl = stripAccentsUpper(d.label);
                return (
                    !normLbl.includes('AUDITORIA') &&
                    /(PLAN\s+DE\s+CIERRE|LEY\s*20\.?551|CIERRE)/.test(normLbl)
                );
            });
            if (!hasClosureDeadline) {
                syncedDeadlines.push({
                    deadlineId: 'p8_dl_closure_plan_expiry',
                    label: 'Vencimiento Plan de Cierre Ley 20.551',
                    dueDate: resolvedClosureExpiry.slice(0, 10),
                    leadAlertDays: 90,
                    consequence: 'Expiración de vigencia del Plan de Cierre Ley 20.551 ante SERNAGEOMIN.',
                    sourcePage: 1,
                });
            }
        }

        const resolvedClosureAudit = cleanString(
            nextDigest.closurePlanAuditDueDate || nextSern.closurePlanAuditDueDate
        );
        if (resolvedClosureAudit) {
            const hasAuditDeadline = syncedDeadlines.some((d) => {
                const due = cleanString(d.dueDate).slice(0, 10);
                if (due !== resolvedClosureAudit.slice(0, 10)) return false;
                const normLbl = stripAccentsUpper(d.label);
                return /(AUDITORIA|QUINQUENAL)/.test(normLbl);
            });
            if (!hasAuditDeadline) {
                syncedDeadlines.push({
                    deadlineId: 'p8_dl_closure_plan_audit',
                    label: 'Auditoría Plan de Cierre Ley 20.551',
                    dueDate: resolvedClosureAudit.slice(0, 10),
                    leadAlertDays: 90,
                    consequence: 'Vencimiento de auditoría periódica del Plan de Cierre Ley 20.551.',
                    sourcePage: 1,
                });
            }
        }

        const deadlinesChanged =
            syncedDeadlines.length !== existingDeadlines.length ||
            JSON.stringify(syncedDeadlines) !== JSON.stringify(existingDeadlines);
        if (deadlinesChanged || projectPatch.instrumentDigest) {
            nextDigest.extractedDeadlines = syncedDeadlines;
            projectPatch.instrumentDigest = nextDigest;
        }
    }

    // ── 5. ROL Nacional Minero: `P2_TGR_CERT > P1_CDV > P4_INSTRUMENT > P3_THIRD_PARTY` ──
    const rolCandidates: Array<{ pillar: ConsolidationPillarSource; value: string; casSha256: string | null }> = [];
    const pushRol = (pillar: ConsolidationPillarSource, rawVal: unknown, casSha256: string | null) => {
        const v = normalizeRolValue(rawVal);
        if (v) rolCandidates.push({ pillar, value: v, casSha256 });
    };

    pushRol('P2_TGR_CERT', p2Cert?.tgrPatent?.rolNacionalMinero, p2Cert?.casSha256 || null);
    pushRol(
        'P1_CDV',
        p1Cdv?.tenure?.rolNacionalMinero || cdvPrimaryConcession?.rolNacionalMinero,
        p1Cdv?.casSha256 || null
    );
    pushRol(
        'P4_INSTRUMENT',
        p4Digest?.rolNacionalMinero ||
            p4Instrument?.tenure?.rolNacionalMinero ||
            p4Digest?.concessionsCovered?.[0]?.rolNacionalMinero ||
            existingDigest.rolNacionalMinero,
        p4Instrument?.casSha256 || existingDigest.casSha256 || null
    );
    pushRol(
        'P3_THIRD_PARTY',
        p3ThirdParty?.tenure?.rolNacionalMinero || p3ThirdParty?.thirdPartyContract?.rolNacionalMinero,
        p3ThirdParty?.casSha256 || null
    );

    const rolByPillar: Record<string, string> = {};
    for (const c of rolCandidates) {
        if (!rolByPillar[c.pillar]) rolByPillar[c.pillar] = c.value;
    }

    if (rolCandidates.length > 0) {
        const winningRol = rolCandidates[0];
        tenurePatch.rolNacionalMinero = winningRol.value;
        projectPatch.rolNacionalMinero = winningRol.value;
        setProv('tenure.rolNacionalMinero', winningRol.pillar, winningRol.casSha256);
    }

    // ── 6. Superficie (`surfaceHa`) y Cantidad de Pertenencias: `P2_TGR_CERT > P1_CDV > P4_INSTRUMENT` ──
    const surfaceCandidates: Array<{ pillar: ConsolidationPillarSource; value: number; casSha256: string | null }> = [];
    const pushSurface = (pillar: ConsolidationPillarSource, rawVal: unknown, casSha256: string | null) => {
        const n = cleanPositiveNumber(rawVal);
        if (n !== null) surfaceCandidates.push({ pillar, value: n, casSha256 });
    };
    pushSurface('P2_TGR_CERT', p2Cert?.tgrPatent?.surfaceHa, p2Cert?.casSha256 || null);
    pushSurface(
        'P1_CDV',
        p1Cdv?.tenure?.surfaceHa ?? cdvPrimaryConcession?.surfaceHa,
        p1Cdv?.casSha256 || null
    );
    pushSurface(
        'P4_INSTRUMENT',
        p4Digest?.surfaceHa ??
            p4Instrument?.tenure?.surfaceHa ??
            p4Digest?.concessionsCovered?.[0]?.surfaceHa ??
            existingDigest.surfaceHa,
        p4Instrument?.casSha256 || existingDigest.casSha256 || null
    );

    const surfaceByPillar: Record<string, number> = {};
    for (const c of surfaceCandidates) {
        if (!surfaceByPillar[c.pillar]) surfaceByPillar[c.pillar] = c.value;
    }

    if (surfaceCandidates.length > 0) {
        const winningSurf = surfaceCandidates[0];
        tenurePatch.surfaceHa = winningSurf.value;
        projectPatch.totalSurfaceHa = winningSurf.value;
        setProv('tenure.surfaceHa', winningSurf.pillar, winningSurf.casSha256);
    }

    const pertCandidates: Array<{ pillar: ConsolidationPillarSource; value: number; casSha256: string | null }> = [];
    const pushPert = (pillar: ConsolidationPillarSource, rawVal: unknown, casSha256: string | null) => {
        const n = cleanPositiveNumber(rawVal);
        if (n !== null && Number.isInteger(Math.round(n))) {
            pertCandidates.push({ pillar, value: Math.round(n), casSha256 });
        }
    };
    pushPert('P2_TGR_CERT', p2Cert?.tgrPatent?.cantidadPertenencias, p2Cert?.casSha256 || null);
    pushPert(
        'P1_CDV',
        p1Cdv?.tenure?.cantidadPertenencias ?? cdvPrimaryConcession?.cantidadPertenencias,
        p1Cdv?.casSha256 || null
    );
    pushPert(
        'P4_INSTRUMENT',
        p4Digest?.cantidadPertenencias ?? p4Instrument?.tenure?.cantidadPertenencias ?? existingDigest.cantidadPertenencias,
        p4Instrument?.casSha256 || existingDigest.casSha256 || null
    );

    const pertenenciasByPillar: Record<string, number> = {};
    for (const c of pertCandidates) {
        if (!pertenenciasByPillar[c.pillar]) pertenenciasByPillar[c.pillar] = c.value;
    }

    if (pertCandidates.length > 0) {
        const winningPert = pertCandidates[0];
        tenurePatch.cantidadPertenencias = winningPert.value;
        setProv('tenure.cantidadPertenencias', winningPert.pillar, winningPert.casSha256);
    }

    // Evidencia cruzada de titularidad (`ownerByPillar`): CDV vs P4 `concessionsCovered` vs P5 aclaración
    const ownerByPillar: Record<string, string> = {};
    const ownerP1 = cleanString(p1OwnerName || existingTenure.registeredOwnerName);
    if (ownerP1) ownerByPillar.P1_CDV = ownerP1;
    const ownerP4 = cleanString(
        p4Digest?.concessionsCovered?.[0]?.ownerName ||
            p4Digest?.ownerName ||
            p4Instrument?.tenure?.registeredOwnerName
    );
    if (ownerP4) ownerByPillar.P4_INSTRUMENT = ownerP4;
    const p2PayerForOwner = cleanString(p2Cert?.tgrPatent?.ownerName || p2Cert?.tgrPatent?.payerName);
    if (p2PayerForOwner && cleanString(p2Cert?.tgrPatent?.ownerName)) {
        ownerByPillar.P2_TGR_CERT = cleanString(p2Cert!.tgrPatent!.ownerName);
    }

    // ── 7. Comuna y Región + Registro de Evidencia Cruzada Comunal ──
    const communeByPillar: Record<string, string> = {};
    if (p1Commune) communeByPillar.P1_CDV = p1Commune;
    else if (cleanString(existingTenure.commune)) communeByPillar.P1_CDV = cleanString(existingTenure.commune);
    if (cleanString(p2Cert?.tgrPatent?.commune)) {
        communeByPillar.P2_TGR_CERT = cleanString(p2Cert!.tgrPatent!.commune);
    } else if (cleanString(existingTenure.tgrPatentCommune)) {
        communeByPillar.P2_TGR_CERT = cleanString(existingTenure.tgrPatentCommune);
    }
    const p4DeclaredCommune = cleanString(
        p4Digest?.siteCommuneDeclared ||
            p4Sern?.siteCommuneDeclared ||
            nextSern.siteCommuneDeclared ||
            p4Instrument?.locationHints?.commune
    );
    if (p4DeclaredCommune) communeByPillar.P4_INSTRUMENT = p4DeclaredCommune;

    const effectiveCommune =
        cleanString(tenurePatch.commune) ||
        cleanString(existingTenure.commune) ||
        cleanString(projectData.commune) ||
        cleanString(p2Cert?.tgrPatent?.commune) ||
        p4DeclaredCommune ||
        '';
    const effectiveRegion =
        cleanString(tenurePatch.region) ||
        cleanString(existingTenure.region) ||
        cleanString(projectData.region) ||
        cleanString(p4Instrument?.locationHints?.region) ||
        '';

    if (effectiveCommune && !cleanString(projectData.commune)) {
        projectPatch.commune = effectiveCommune;
    }
    if (effectiveRegion && !cleanString(projectData.region)) {
        projectPatch.region = effectiveRegion;
    }

    // ── 8. Ubicación Exacta (`geoFix` + `elevationM` + `locationPrecision` + `concessionPolygon`) ──
    // Precedencia: `KMZ_USER > MANUAL_VERIFIED > P4_INSTRUMENT > P1_CDV > P3_THIRD_PARTY`
    let winningGeo: GeoResolutionCandidate | null = null;

    // 8a. KMZ_USER
    const kmzCentroid = projectData.kmzAsset?.centroid;
    if (
        kmzCentroid &&
        typeof kmzCentroid.lat === 'number' &&
        Number.isFinite(kmzCentroid.lat) &&
        typeof kmzCentroid.lng === 'number' &&
        Number.isFinite(kmzCentroid.lng)
    ) {
        winningGeo = {
            sourcePillar: 'KMZ_USER',
            precision: 'EXACT_KMZ',
            lat: Number(kmzCentroid.lat.toFixed(6)),
            lng: Number(kmzCentroid.lng.toFixed(6)),
            elevationM: cleanFiniteElevation(projectData.elevationM),
            siteSector: cleanString(projectData.siteSector) || null,
            concessionPolygon: null,
            casSha256: cleanString(projectData.kmzAsset?.casSha256) || null,
            sourcePage: null,
        };
    }

    // 8b. MANUAL_VERIFIED (solo si existe `geoFix` real y NO fue marcado `COMMUNE_CENTROID`)
    if (!winningGeo && preserveManualGeoFix !== false) {
        const existingGeoFix = projectData.geoFix as CanonicalGeoFix | null | undefined;
        const prevPrec = stripAccentsUpper(projectData.locationPrecision);
        const prevGeoSource = prevProvenance['geoFix']?.sourcePillar;
        const isManualConfirmed =
            existingGeoFix &&
            typeof existingGeoFix.lat === 'number' &&
            typeof existingGeoFix.lng === 'number' &&
            prevPrec !== 'COMMUNE_CENTROID' &&
            prevPrec !== 'NONE' &&
            (prevGeoSource === 'MANUAL_VERIFIED' ||
                existingGeoFix.source === 'MANUAL_INPUT' ||
                existingGeoFix.source === 'CAPACITOR_GNSS' ||
                prevPrec === 'EXACT_GPS');
        if (isManualConfirmed) {
            winningGeo = {
                sourcePillar: 'MANUAL_VERIFIED',
                precision: prevPrec === 'EXACT_UTM' ? 'EXACT_UTM' : 'EXACT_GPS',
                lat: Number(existingGeoFix.lat.toFixed(6)),
                lng: Number(existingGeoFix.lng.toFixed(6)),
                forcedZone: existingGeoFix.utm?.zone,
                elevationM:
                    cleanFiniteElevation(existingGeoFix.altitudeM) ??
                    cleanFiniteElevation(projectData.elevationM),
                siteSector: cleanString(projectData.siteSector) || null,
                concessionPolygon: null,
                casSha256: null,
                sourcePage: null,
            };
        }
    }

    // 8c. Pilares documentales: P4_INSTRUMENT > P1_CDV > P3_THIRD_PARTY
    const p4Geo = resolveGeoCandidateFromHints(
        {
            ...(p4Instrument?.locationHints || {}),
            ...(p4Digest?.elevationM !== undefined && p4Instrument?.locationHints?.elevationM === undefined
                ? { elevationM: p4Digest.elevationM }
                : {}),
            ...(Array.isArray(p4Digest?.concessionVerticesUtm) &&
            p4Digest!.concessionVerticesUtm.length > 0 &&
            (!Array.isArray(p4Instrument?.locationHints?.utmVertices) ||
                p4Instrument!.locationHints!.utmVertices.length === 0)
                ? { utmVertices: p4Digest!.concessionVerticesUtm }
                : {}),
        },
        'P4_INSTRUMENT',
        p4Instrument?.casSha256 || existingDigest.casSha256 || null,
        effectiveRegion || null
    );
    const p1Geo = resolveGeoCandidateFromHints(
        p1Cdv?.locationHints,
        'P1_CDV',
        p1Cdv?.casSha256 || null,
        effectiveRegion || null
    );
    const p3Geo = resolveGeoCandidateFromHints(
        p3ThirdParty?.locationHints,
        'P3_THIRD_PARTY',
        p3ThirdParty?.casSha256 || null,
        effectiveRegion || null
    );

    if (!winningGeo) {
        winningGeo = p4Geo || p1Geo || p3Geo || null;
    }

    // Merge por campo para `elevationM`, `siteSector` y `concessionPolygon`
    const resolvedElevationM: number | null = winningGeo
        ? winningGeo.elevationM ??
          p4Geo?.elevationM ??
          cleanFiniteElevation(p4Digest?.elevationM) ??
          cleanFiniteElevation(p4Instrument?.locationHints?.elevationM) ??
          p1Geo?.elevationM ??
          p3Geo?.elevationM ??
          null
        : null;

    const resolvedSiteSector: string | null =
        winningGeo?.siteSector ||
        cleanString(p4Instrument?.locationHints?.siteSector) ||
        p1SiteSector ||
        cleanString(p3ThirdParty?.locationHints?.siteSector) ||
        cleanString(projectData.siteSector) ||
        null;

    const resolvedPolygon =
        winningGeo?.concessionPolygon ||
        p4Geo?.concessionPolygon ||
        p1Geo?.concessionPolygon ||
        p3Geo?.concessionPolygon ||
        null;

    let locationPrecision: ConsolidatedPureOutput['locationPrecision'];
    let hasExactLocation: boolean;

    if (winningGeo) {
        const canonicalFix = buildCanonicalGeoFix({
            lat: winningGeo.lat,
            lng: winningGeo.lng,
            altitudeM: resolvedElevationM,
            source: 'MANUAL_INPUT',
            forcedZone: winningGeo.forcedZone,
            capturedAt: nowIso,
        });
        locationPrecision = winningGeo.precision;
        hasExactLocation = true;
        projectPatch.geoFix = canonicalFix;
        projectPatch.hasLocation = true;
        projectPatch.hasExactLocation = true;
        projectPatch.locationPrecision = locationPrecision;
        projectPatch.elevationM = resolvedElevationM;
        projectPatch.hipobariaDs594Active =
            typeof resolvedElevationM === 'number' && resolvedElevationM >= 3000;
        if (resolvedSiteSector) projectPatch.siteSector = resolvedSiteSector;
        if (resolvedPolygon) projectPatch.concessionPolygon = resolvedPolygon;
        setProv('geoFix', winningGeo.sourcePillar, winningGeo.casSha256, winningGeo.sourcePage);
        if (resolvedElevationM !== null) {
            setProv('elevationM', p4Geo?.elevationM !== null ? 'P4_INSTRUMENT' : winningGeo.sourcePillar, winningGeo.casSha256);
        }
    } else {
        locationPrecision = effectiveCommune ? 'COMMUNE_CENTROID' : 'NONE';
        hasExactLocation = false;
        projectPatch.geoFix = null;
        projectPatch.hasLocation = false;
        projectPatch.hasExactLocation = false;
        projectPatch.locationPrecision = locationPrecision;
        projectPatch.elevationM = null;
        projectPatch.hipobariaDs594Active = false;
        if (resolvedSiteSector) projectPatch.siteSector = resolvedSiteSector;
    }

    // ── 9. Vigencia Legal Efectiva: `min(PEC/DM expiryDate, closurePlanExpiryDate, thirdPartyContract.endDate)` ──
    const mergedTenure = { ...existingTenure, ...tenurePatch };
    const mergedSern = { ...existingSern, ...(projectPatch.sernageomin || {}) };
    const mergedDigest = { ...existingDigest, ...(projectPatch.instrumentDigest || {}) };

    const instExpiryIso = deriveInstrumentExpiryDate({
        explicitExpiryDate: mergedSern.expiryDate ?? mergedDigest.expiryDate,
        resolutionDate: mergedSern.resolutionDate ?? mergedDigest.resolutionDate,
        notificationDate: mergedSern.notificationDate ?? mergedDigest.notificationDate,
        usefulLifeYears: mergedDigest.usefulLifeYears ?? mergedSern.usefulLifeYears,
    }).expiryDate;

    const closureExpiryIso =
        mergedSern.closurePlanExpiryDate ||
        mergedDigest.closurePlanExpiryDate ||
        (mergedSern.closurePlanResolutionDate ||
        mergedSern.closurePlanUsefulLifeYears ||
        mergedDigest.closurePlanResolutionDate ||
        mergedDigest.closurePlanUsefulLifeYears
            ? deriveInstrumentExpiryDate({
                  explicitExpiryDate: null,
                  resolutionDate:
                      mergedSern.closurePlanResolutionDate ??
                      mergedDigest.closurePlanResolutionDate,
                  usefulLifeYears:
                      mergedSern.closurePlanUsefulLifeYears ?? mergedDigest.closurePlanUsefulLifeYears,
              }).expiryDate
            : null);

    // También considerar el mínimo entre vencimientos por pertenencia (`expiryByConcession[]`)
    let earliestConcessionExpiry: string | null = null;
    if (Array.isArray(mergedDigest.expiryByConcession)) {
        for (const c of mergedDigest.expiryByConcession) {
            if (c?.expiryDate) {
                earliestConcessionExpiry = computeEffectiveLegalExpiryDate(
                    earliestConcessionExpiry,
                    String(c.expiryDate)
                );
            }
        }
    }

    const thirdPartyContractFinal =
        mergedTenure.thirdPartyContract && typeof mergedTenure.thirdPartyContract === 'object'
            ? (mergedTenure.thirdPartyContract as Record<string, any>)
            : null;
    // Conservador: si existe endDate explícito, no ocultarlo silenciosamente aunque isIndefinite === true
    const contractEndIso =
        thirdPartyContractFinal
            ? cleanString(thirdPartyContractFinal.endDate) || null
            : null;

    const effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
        computeEffectiveLegalExpiryDate(
            computeEffectiveLegalExpiryDate(instExpiryIso, earliestConcessionExpiry),
            closureExpiryIso
        ),
        contractEndIso
    );

    let effectiveLegalExpirySource: ConsolidatedPureOutput['effectiveLegalExpirySource'] = null;
    if (effectiveLegalExpiryDate) {
        if (closureExpiryIso && effectiveLegalExpiryDate === closureExpiryIso) {
            effectiveLegalExpirySource = 'CLOSURE_PLAN';
        } else if (contractEndIso && effectiveLegalExpiryDate === contractEndIso) {
            effectiveLegalExpirySource = 'THIRD_PARTY_CONTRACT';
        } else if (instExpiryIso && effectiveLegalExpiryDate === instExpiryIso) {
            effectiveLegalExpirySource = 'INSTRUMENT';
        }
        projectPatch.effectiveLegalExpiryDate = effectiveLegalExpiryDate;
        projectPatch.effectiveLegalExpirySource = effectiveLegalExpirySource;
        setProv('effectiveLegalExpiryDate', 'SYSTEM_DERIVED');
    }


    return {
        rolByPillar,
        surfaceByPillar,
        pertenenciasByPillar,
        ownerByPillar,
        communeByPillar,
        mergedTenure,
        mergedSern,
        mergedDigest,
        instExpiryIso,
        thirdPartyContractFinal,
        effectiveLegalExpiryDate,
        effectiveLegalExpirySource,
        hasExactLocation,
        locationPrecision,
    };
}
