import crypto from 'crypto';
import { db } from '../../config/firebase';
import {
    computeEffectiveLegalExpiryDate,
    MiningTenureSchema,
    ThirdPartyContractTypeSchema,
    type DynamicContractFact,
    type MiningTenure,
} from '../../contracts/mining-projects.contracts';
import { MiningComplianceAlertsEngine } from '../../core/mining/MiningComplianceAlertsEngine';
import { evaluateCdvFreshnessStatus } from '../../core/mining/MiningLegalDocumentExtractorService';
import type { ResolvedB2BContext } from './project-context';
import {
    cleanTgrTaxIdForCompare,
    computeTgrPatentStatusValue,
    deriveTgrReceiptPaidYear,
    inferIncomingTgrSubtype,
    normalizeIsoDateOnly,
    resolveTenureOwnershipMatch,
} from './project-helpers';

/**
 * Pasos deterministas de actualización de `mining_tenures` dentro de `commit-hitl`
 * (P2 Patente TGR, P1 CDV, P3 Título Habilitante de Terceros).
 */

export interface CommitHitlTenureStepInput {
    projectId: string;
    resourceTenantId: string;
    projectData: Record<string, any>;
    existingTenure: Record<string, any>;
    targetTenureId: string;
    patchObj: Record<string, any>;
    casSha256: string;
    casDownloadUrl: string | null;
    originalFilename?: string;
    originalBytes: number;
    optimizedBytes: number;
    savingsPct: number;
    approvedFacts: DynamicContractFact[];
    approvedDeadlines: Array<Record<string, any>>;
    privateEconomicFacts: DynamicContractFact[];
    stepUpChallengeId: string;
    nowIso: string;
    nowMs: number;
    batch: FirebaseFirestore.WriteBatch;
    projectRef: FirebaseFirestore.DocumentReference;
    ctx: ResolvedB2BContext;
}

export interface CommitHitlTenureStepResult {
    updatedTenureRecord: MiningTenure;
    projectTenurePatch: Record<string, any>;
}

export function applyCommitHitlTgrPatent(input: CommitHitlTenureStepInput): CommitHitlTenureStepResult {
    const {
        projectId,
        resourceTenantId,
        projectData,
        existingTenure,
        targetTenureId,
        patchObj,
        casSha256,
        casDownloadUrl,
        originalFilename,
        originalBytes,
        optimizedBytes,
        savingsPct,
        nowIso,
        nowMs,
    } = input;

    const projectTenurePatch: Record<string, any> = {};
    const tgrPatch = (
        patchObj.tgrPatent && typeof patchObj.tgrPatent === 'object'
            ? patchObj.tgrPatent
            : patchObj
    ) as Record<string, any>;
    const tenureSubPatch = (
        patchObj.tenure && typeof patchObj.tenure === 'object' ? patchObj.tenure : {}
    ) as Record<string, any>;

    const incomingSubtype = inferIncomingTgrSubtype(tgrPatch, patchObj.documentSubtype);

    if (incomingSubtype === 'COMPROBANTE_TRANSACCION') {
        const hasPreviousCert =
            Boolean(
                existingTenure.tgrPatentCasSha256 &&
                    existingTenure.tgrDocumentSubtype !== 'COMPROBANTE_TRANSACCION'
            ) ||
            Boolean(
                existingTenure.tgrCertificateNumber ||
                    existingTenure.tgrFojas ||
                    existingTenure.tgrTasaAnual
            );

        const receiptPaymentDate =
            normalizeIsoDateOnly(
                tgrPatch.tgrReceiptPaymentDate ??
                    tgrPatch.paymentDate ??
                    tgrPatch.tgrPatentPaymentDate
            ) ??
            existingTenure.tgrReceiptPaymentDate ??
            null;
        const receiptDueDate =
            normalizeIsoDateOnly(tgrPatch.tgrReceiptDueDate ?? tgrPatch.dueDate) ??
            existingTenure.tgrReceiptDueDate ??
            null;
        const incomingPaidYears = Array.isArray(tgrPatch.paidYears)
            ? tgrPatch.paidYears
            : Array.isArray(tgrPatch.tgrPatentPaidYears)
            ? tgrPatch.tgrPatentPaidYears
            : [];
        const explicitReceiptYear =
            tgrPatch.tgrReceiptPaidYear ??
            tgrPatch.latestPaidYear ??
            tgrPatch.patenteTgrPaidYear ??
            (incomingPaidYears.length > 0
                ? Math.max(...incomingPaidYears.map((y: unknown) => Number(y) || 0))
                : undefined);
        const receiptPaidYear =
            deriveTgrReceiptPaidYear({
                explicitYear: explicitReceiptYear,
                dueDate: receiptDueDate,
                paymentDate: receiptPaymentDate,
            }) ??
            (typeof existingTenure.tgrReceiptPaidYear === 'number'
                ? existingTenure.tgrReceiptPaidYear
                : null);

        const receiptFolio =
            String(
                tgrPatch.tgrReceiptFolio ??
                    tgrPatch.folioNumber ??
                    tgrPatch.tgrPatentFolio ??
                    existingTenure.tgrReceiptFolio ??
                    ''
            ).trim() || null;
        const rawTotalPaid =
            tgrPatch.tgrReceiptTotalPaidClp ??
            tgrPatch.totalPagadoClp ??
            tgrPatch.tgrTotalPagadoClp;
        const receiptTotalPaidClp =
            typeof rawTotalPaid === 'number' && Number.isFinite(rawTotalPaid) && rawTotalPaid >= 0
                ? rawTotalPaid
                : existingTenure.tgrReceiptTotalPaidClp ?? null;
        const receiptBankInstitution =
            String(
                tgrPatch.tgrReceiptBankInstitution ??
                    tgrPatch.bankInstitution ??
                    existingTenure.tgrReceiptBankInstitution ??
                    ''
            ).trim() || null;
        const receiptTransactionId =
            String(
                tgrPatch.tgrReceiptTransactionId ??
                    tgrPatch.transactionId ??
                    existingTenure.tgrReceiptTransactionId ??
                    ''
            ).trim() || null;
        const receiptPayerTaxId =
            String(
                tgrPatch.tgrReceiptPayerTaxId ??
                    tgrPatch.ownerTaxId ??
                    tgrPatch.tgrPayerTaxId ??
                    existingTenure.tgrReceiptPayerTaxId ??
                    ''
            ).trim() || null;
        const receiptPeriodEndDate =
            normalizeIsoDateOnly(
                tgrPatch.periodEndDate ?? tgrPatch.tgrPatentPeriodEndDate
            ) ??
            (receiptPaidYear !== null
                ? `${receiptPaidYear + 1}-02-28`
                : existingTenure.tgrPatentPeriodEndDate ?? null);
        const receiptLateSurcharge =
            typeof tgrPatch.latePaymentWithSurcharge === 'boolean'
                ? tgrPatch.latePaymentWithSurcharge
                : typeof tgrPatch.tgrLatePaymentWithSurcharge === 'boolean'
                ? tgrPatch.tgrLatePaymentWithSurcharge
                : receiptPaymentDate && receiptDueDate && receiptPaymentDate > receiptDueDate
                ? true
                : existingTenure.tgrLatePaymentWithSurcharge ?? null;

        const receiptFieldsPatch = {
            tgrReceiptCasSha256: casSha256,
            tgrReceiptFilename:
                originalFilename || existingTenure.tgrReceiptFilename || null,
            tgrReceiptFolio: receiptFolio,
            tgrReceiptPaidYear: receiptPaidYear,
            tgrReceiptDueDate: receiptDueDate,
            tgrReceiptPaymentDate: receiptPaymentDate,
            tgrReceiptTotalPaidClp: receiptTotalPaidClp,
            tgrReceiptBankInstitution: receiptBankInstitution,
            tgrReceiptTransactionId: receiptTransactionId,
            tgrReceiptPayerTaxId: receiptPayerTaxId,
            tgrReceiptOriginalBytes: originalBytes,
            tgrReceiptOptimizedBytes: optimizedBytes,
            tgrReceiptSavingsPct: savingsPct,
        };

        if (hasPreviousCert) {
            const certPaidYears = Array.isArray(existingTenure.tgrPatentPaidYears)
                ? existingTenure.tgrPatentPaidYears
                      .map((y: unknown) => Number(y))
                      .filter((y: number) => Number.isInteger(y) && y >= 2000 && y <= 2100)
                : [];
            const certTaxClean = cleanTgrTaxIdForCompare(existingTenure.tgrPayerTaxId);
            const receiptTaxClean = cleanTgrTaxIdForCompare(receiptPayerTaxId);
            const sameTaxpayer =
                !certTaxClean || !receiptTaxClean || certTaxClean === receiptTaxClean;
            const yearsForStatus =
                sameTaxpayer && receiptPaidYear !== null
                    ? Array.from(new Set([...certPaidYears, receiptPaidYear]))
                    : certPaidYears;
            const nextTgrStatus = computeTgrPatentStatusValue({
                casSha256: existingTenure.tgrPatentCasSha256,
                paidYears: yearsForStatus,
                periodEndDate: existingTenure.tgrPatentPeriodEndDate ?? receiptPeriodEndDate,
                paymentDate: existingTenure.tgrPatentPaymentDate ?? receiptPaymentDate,
                explicitStatus: tgrPatch.tgrPatentStatus,
            });

            return {
                updatedTenureRecord: MiningTenureSchema.parse({
                    ...existingTenure,
                    tenureId: targetTenureId,
                    projectId,
                    tenantId: resourceTenantId,
                    tgrDocumentSubtype: existingTenure.tgrDocumentSubtype || 'CERTIFICADO_PAGO',
                    tgrPatentStatus: nextTgrStatus,
                    ...receiptFieldsPatch,
                    updatedAt: nowIso,
                }),
                projectTenurePatch,
            };
        }

        const mergedYearsSet = new Set<number>();
        for (const y of Array.isArray(existingTenure.tgrPatentPaidYears) ? existingTenure.tgrPatentPaidYears : []) {
            const n = Number(y);
            if (Number.isInteger(n) && n >= 2000 && n <= 2100) mergedYearsSet.add(n);
        }
        for (const y of incomingPaidYears) {
            const n = Number(y);
            if (Number.isInteger(n) && n >= 2000 && n <= 2100) mergedYearsSet.add(n);
        }
        if (receiptPaidYear !== null && receiptPaidYear >= 2000 && receiptPaidYear <= 2100) {
            mergedYearsSet.add(receiptPaidYear);
        }
        const mergedPaidYears = Array.from(mergedYearsSet).sort((a, b) => a - b);
        const nextTgrStatus = computeTgrPatentStatusValue({
            casSha256,
            paidYears: mergedPaidYears,
            periodEndDate: receiptPeriodEndDate,
            paymentDate: receiptPaymentDate,
            explicitStatus: tgrPatch.tgrPatentStatus,
        });

        return {
            updatedTenureRecord: MiningTenureSchema.parse({
                ...existingTenure,
                tenureId: targetTenureId,
                projectId,
                tenantId: resourceTenantId,
                rolNacionalMinero: String(existingTenure.rolNacionalMinero || '').trim(),
                surfaceHa: existingTenure.surfaceHa ?? null,
                tgrDocumentSubtype: 'COMPROBANTE_TRANSACCION',
                tgrPatentCasSha256: null,
                tgrPatentPaidYears: mergedPaidYears,
                tgrPatentFolio: receiptFolio,
                tgrPatentPaymentDate: receiptPaymentDate,
                tgrPatentPeriodEndDate: receiptPeriodEndDate,
                tgrPatentStatus: nextTgrStatus,
                tgrPayerTaxId: receiptPayerTaxId,
                tgrTotalPagadoClp: receiptTotalPaidClp,
                tgrLatePaymentWithSurcharge: receiptLateSurcharge,
                ...receiptFieldsPatch,
                updatedAt: nowIso,
            }),
            projectTenurePatch,
        };
    }

    // Documento entrante es CERTIFICADO_PAGO
    const mergedYearsSet = new Set<number>();
    for (const y of Array.isArray(existingTenure.tgrPatentPaidYears) ? existingTenure.tgrPatentPaidYears : []) {
        const n = Number(y);
        if (Number.isInteger(n) && n >= 2000 && n <= 2100) mergedYearsSet.add(n);
    }
    const incomingPaidYears = Array.isArray(tgrPatch.paidYears)
        ? tgrPatch.paidYears
        : Array.isArray(tgrPatch.tgrPatentPaidYears)
        ? tgrPatch.tgrPatentPaidYears
        : [];
    for (const y of incomingPaidYears) {
        const n = Number(y);
        if (Number.isInteger(n) && n >= 2000 && n <= 2100) mergedYearsSet.add(n);
    }
    const latestIncomingYear = Number(tgrPatch.latestPaidYear ?? tgrPatch.patenteTgrPaidYear);
    if (Number.isInteger(latestIncomingYear) && latestIncomingYear >= 2000 && latestIncomingYear <= 2100) {
        mergedYearsSet.add(latestIncomingYear);
    }
    const mergedPaidYears = Array.from(mergedYearsSet).sort((a, b) => a - b);
    const latestMergedYear =
        mergedPaidYears.length > 0 ? mergedPaidYears[mergedPaidYears.length - 1] : undefined;

    const tgrPaymentDate =
        normalizeIsoDateOnly(tgrPatch.paymentDate ?? tgrPatch.tgrPatentPaymentDate) ??
        existingTenure.tgrPatentPaymentDate ??
        null;
    const tgrPeriodEndDate =
        normalizeIsoDateOnly(tgrPatch.periodEndDate ?? tgrPatch.tgrPatentPeriodEndDate) ??
        (latestMergedYear !== undefined
            ? `${latestMergedYear + 1}-02-28`
            : existingTenure.tgrPatentPeriodEndDate ?? null);
    const tgrFolio =
        String(tgrPatch.folioNumber ?? tgrPatch.tgrPatentFolio ?? existingTenure.tgrPatentFolio ?? '').trim() ||
        null;
    const tgrConcessionName =
        String(
            tgrPatch.concessionName ??
                tgrPatch.tgrPatentConcessionName ??
                existingTenure.tgrPatentConcessionName ??
                ''
        ).trim() || null;
    const tgrCommune =
        String(tgrPatch.commune ?? tgrPatch.tgrPatentCommune ?? existingTenure.tgrPatentCommune ?? '').trim() ||
        null;
    const tgrReducedBenefit =
        typeof tgrPatch.reducedBenefit === 'boolean'
            ? tgrPatch.reducedBenefit
            : typeof tgrPatch.tgrPatentReducedBenefit === 'boolean'
            ? tgrPatch.tgrPatentReducedBenefit
            : Boolean(existingTenure.tgrPatentReducedBenefit);

    const certNumber =
        String(
            tgrPatch.certificateNumber ??
                tgrPatch.tgrCertificateNumber ??
                existingTenure.tgrCertificateNumber ??
                ''
        ).trim() || null;
    const payerName =
        String(
            tgrPatch.payerName ??
                tgrPatch.tgrPayerName ??
                tgrPatch.ownerName ??
                existingTenure.tgrPayerName ??
                ''
        ).trim() || null;
    const payerTaxId =
        String(tgrPatch.ownerTaxId ?? tgrPatch.tgrPayerTaxId ?? existingTenure.tgrPayerTaxId ?? '').trim() ||
        null;
    const cantidadPertRaw = Number(tgrPatch.cantidadPertenencias ?? tgrPatch.tgrCantidadPertenencias);
    const cantidadPertenencias =
        Number.isInteger(cantidadPertRaw) && cantidadPertRaw > 0
            ? cantidadPertRaw
            : existingTenure.tgrCantidadPertenencias ?? null;
    const ubicacionPertenencia =
        String(
            tgrPatch.ubicacionPertenencia ??
                tgrPatch.tgrUbicacionPertenencia ??
                existingTenure.tgrUbicacionPertenencia ??
                ''
        ).trim() || null;
    const registroTipo =
        tgrPatch.registroTipo ?? tgrPatch.tgrRegistroTipo ?? existingTenure.tgrRegistroTipo ?? null;
    const tgrFojas =
        String(tgrPatch.fojas ?? tgrPatch.tgrFojas ?? existingTenure.tgrFojas ?? '').trim() || null;
    const tgrNumero =
        String(tgrPatch.numero ?? tgrPatch.tgrNumero ?? existingTenure.tgrNumero ?? '').trim() || null;
    const anioRaw = Number(tgrPatch.anio ?? tgrPatch.tgrAnio);
    const tgrAnio =
        Number.isInteger(anioRaw) && anioRaw >= 1900 && anioRaw <= 2100
            ? anioRaw
            : existingTenure.tgrAnio ?? null;
    const tgrConservadorComuna =
        String(
            tgrPatch.conservadorComuna ??
                tgrPatch.tgrConservadorComuna ??
                existingTenure.tgrConservadorComuna ??
                ''
        ).trim() || null;
    const tgrTasaAnual =
        String(tgrPatch.tasaAnual ?? tgrPatch.tgrTasaAnual ?? existingTenure.tgrTasaAnual ?? '').trim() || null;
    const valorUtmRaw = Number(tgrPatch.valorUtm ?? tgrPatch.tgrValorUtm);
    const tgrValorUtm =
        Number.isFinite(valorUtmRaw) && valorUtmRaw >= 0
            ? valorUtmRaw
            : existingTenure.tgrValorUtm ?? null;
    const valorUtmMesRaw = Number(tgrPatch.valorUtmMesPago ?? tgrPatch.tgrValorUtmMesPago);
    const tgrValorUtmMesPago =
        Number.isFinite(valorUtmMesRaw) && valorUtmMesRaw >= 0
            ? valorUtmMesRaw
            : existingTenure.tgrValorUtmMesPago ?? null;
    const totalClpRaw = Number(tgrPatch.totalPagadoClp ?? tgrPatch.tgrTotalPagadoClp);
    const tgrTotalPagadoClp =
        Number.isFinite(totalClpRaw) && totalClpRaw >= 0
            ? totalClpRaw
            : existingTenure.tgrTotalPagadoClp ?? null;
    const sancionRaw = Number(tgrPatch.sancionArt149Clp ?? tgrPatch.tgrSancionArt149Clp);
    const tgrSancionArt149Clp =
        Number.isFinite(sancionRaw) && sancionRaw >= 0
            ? sancionRaw
            : existingTenure.tgrSancionArt149Clp ?? null;
    const tgrLatePaymentWithSurcharge =
        typeof tgrPatch.latePaymentWithSurcharge === 'boolean'
            ? tgrPatch.latePaymentWithSurcharge
            : typeof tgrPatch.tgrLatePaymentWithSurcharge === 'boolean'
            ? tgrPatch.tgrLatePaymentWithSurcharge
            : typeof tgrSancionArt149Clp === 'number' && tgrSancionArt149Clp > 0
            ? true
            : existingTenure.tgrLatePaymentWithSurcharge ?? null;

    const existingReceiptPaidYear = deriveTgrReceiptPaidYear({
        explicitYear: existingTenure.tgrReceiptPaidYear,
        dueDate: existingTenure.tgrReceiptDueDate,
        paymentDate: existingTenure.tgrReceiptPaymentDate,
    });
    const existingReceiptEval =
        existingReceiptPaidYear !== null
            ? MiningComplianceAlertsEngine.evaluateTgrPatentTaxPeriod(nowMs, existingReceiptPaidYear)
            : null;
    const certTaxClean = cleanTgrTaxIdForCompare(payerTaxId);
    const receiptTaxClean = cleanTgrTaxIdForCompare(existingTenure.tgrReceiptPayerTaxId);
    const sameReceiptTaxpayer =
        !certTaxClean || !receiptTaxClean || certTaxClean === receiptTaxClean;
    const keepExistingReceipt = Boolean(
        existingTenure.tgrReceiptCasSha256 &&
            existingReceiptPaidYear !== null &&
            existingReceiptEval?.status === 'VALID' &&
            (latestMergedYear === undefined || existingReceiptPaidYear > latestMergedYear) &&
            sameReceiptTaxpayer
    );

    const clearedReceiptPatch = {
        tgrReceiptCasSha256: null,
        tgrReceiptFilename: null,
        tgrReceiptFolio: null,
        tgrReceiptPaidYear: null,
        tgrReceiptDueDate: null,
        tgrReceiptPaymentDate: null,
        tgrReceiptTotalPaidClp: null,
        tgrReceiptBankInstitution: null,
        tgrReceiptTransactionId: null,
        tgrReceiptPayerTaxId: null,
        tgrReceiptOriginalBytes: null,
        tgrReceiptOptimizedBytes: null,
        tgrReceiptSavingsPct: null,
    };

    const yearsForStatus =
        keepExistingReceipt && existingReceiptPaidYear !== null
            ? Array.from(new Set([...mergedPaidYears, existingReceiptPaidYear]))
            : mergedPaidYears;
    const tgrStatus = computeTgrPatentStatusValue({
        casSha256,
        paidYears: yearsForStatus,
        periodEndDate: tgrPeriodEndDate,
        paymentDate: tgrPaymentDate,
        explicitStatus: tgrPatch.tgrPatentStatus,
    });

    const incomingRol = String(tgrPatch.rolNacionalMinero ?? tenureSubPatch.rolNacionalMinero ?? '').trim();
    const rescuedRol = incomingRol || String(existingTenure.rolNacionalMinero || '').trim();
    const incomingSurface = Number(tgrPatch.surfaceHa ?? tenureSubPatch.surfaceHa);
    const rescuedSurfaceHa =
        typeof existingTenure.surfaceHa === 'number' && existingTenure.surfaceHa > 0
            ? existingTenure.surfaceHa
            : Number.isFinite(incomingSurface) && incomingSurface > 0
            ? incomingSurface
            : existingTenure.surfaceHa ?? null;
    const incomingCommune = String(
        tgrPatch.commune ?? tgrPatch.tgrPatentCommune ?? tenureSubPatch.commune ?? ''
    ).trim();
    const rescuedCommune = String(existingTenure.commune || '').trim() || incomingCommune;
    const incomingRegion = String(tgrPatch.region ?? tenureSubPatch.region ?? '').trim();
    const rescuedRegion = String(existingTenure.region || '').trim() || incomingRegion;
    const incomingOwnerTaxId = String(
        tgrPatch.ownerTaxId ?? tgrPatch.registeredOwnerTaxId ?? tenureSubPatch.registeredOwnerTaxId ?? ''
    ).trim();
    const rescuedOwnerTaxId =
        String(existingTenure.registeredOwnerTaxId || '').trim() || incomingOwnerTaxId;

    const updatedTenureRecord = MiningTenureSchema.parse({
        ...existingTenure,
        tenureId: targetTenureId,
        projectId,
        tenantId: resourceTenantId,
        rolNacionalMinero: rescuedRol,
        surfaceHa: rescuedSurfaceHa,
        commune: rescuedCommune,
        region: rescuedRegion,
        registeredOwnerTaxId: rescuedOwnerTaxId,
        tgrDocumentSubtype: 'CERTIFICADO_PAGO',
        tgrPatentCasSha256: casSha256,
        tgrPatentDownloadUrl:
            (typeof tgrPatch.downloadUrl === 'string' && tgrPatch.downloadUrl.trim()
                ? tgrPatch.downloadUrl.trim()
                : null) ||
            (typeof tgrPatch.tgrPatentDownloadUrl === 'string' && tgrPatch.tgrPatentDownloadUrl.trim()
                ? tgrPatch.tgrPatentDownloadUrl.trim()
                : null) ||
            casDownloadUrl ||
            existingTenure.tgrPatentDownloadUrl ||
            null,
        tgrPatentFileName: originalFilename || existingTenure.tgrPatentFileName || null,
        tgrPatentOriginalBytes: originalBytes,
        tgrPatentOptimizedBytes: optimizedBytes,
        tgrPatentSavingsPct: savingsPct,
        tgrPatentFolio: tgrFolio,
        tgrPatentPaymentDate: tgrPaymentDate,
        tgrPatentPeriodEndDate: tgrPeriodEndDate,
        tgrPatentStatus: tgrStatus,
        tgrPatentConcessionName: tgrConcessionName,
        tgrPatentCommune: tgrCommune,
        tgrPatentPaidYears: mergedPaidYears,
        tgrPatentReducedBenefit: tgrReducedBenefit,
        tgrCertificateNumber: certNumber,
        tgrPayerName: payerName,
        tgrPayerTaxId: payerTaxId,
        tgrCantidadPertenencias: cantidadPertenencias,
        tgrUbicacionPertenencia: ubicacionPertenencia,
        tgrRegistroTipo: registroTipo,
        tgrFojas,
        tgrNumero,
        tgrAnio,
        tgrConservadorComuna,
        tgrTasaAnual,
        tgrValorUtm,
        tgrValorUtmMesPago,
        tgrTotalPagadoClp,
        tgrSancionArt149Clp,
        tgrLatePaymentWithSurcharge,
        ...(keepExistingReceipt ? {} : clearedReceiptPatch),
        updatedAt: nowIso,
    });

    if (!String(projectData.commune || '').trim() && rescuedCommune) {
        projectTenurePatch.commune = rescuedCommune;
    }
    if (!String(projectData.region || '').trim() && rescuedRegion) {
        projectTenurePatch.region = rescuedRegion;
    }

    return { updatedTenureRecord, projectTenurePatch };
}

export async function applyCommitHitlCdv(
    input: CommitHitlTenureStepInput
): Promise<CommitHitlTenureStepResult> {
    const {
        projectId,
        resourceTenantId,
        projectData,
        existingTenure,
        targetTenureId,
        patchObj,
        casSha256,
        casDownloadUrl,
        originalFilename,
        originalBytes,
        optimizedBytes,
        savingsPct,
        approvedFacts,
        nowIso,
        ctx,
    } = input;

    const projectTenurePatch: Record<string, any> = {};
    const cdvPatch = (
        patchObj.tenure && typeof patchObj.tenure === 'object' ? patchObj.tenure : patchObj
    ) as Record<string, any>;
    const nextCdvIssueDate =
        normalizeIsoDateOnly(cdvPatch.cdvIssueDate) ?? existingTenure.cdvIssueDate ?? null;
    const nextOwnerName = String(
        cdvPatch.registeredOwnerName ?? existingTenure.registeredOwnerName ?? ''
    ).trim();
    const nextOwnerTaxId = String(
        cdvPatch.registeredOwnerTaxId ?? existingTenure.registeredOwnerTaxId ?? ''
    ).trim();

    let nextOwnershipMatchStatus =
        cdvPatch.ownershipMatchStatus ?? existingTenure.ownershipMatchStatus ?? null;
    if (!cdvPatch.ownershipMatchStatus && (nextOwnerName || nextOwnerTaxId)) {
        const [kycSnap, accSnap] = await Promise.all([
            db
                .collection('accounts')
                .doc(resourceTenantId)
                .collection('legal_private')
                .doc('kyc')
                .get()
                .catch(() => null),
            resourceTenantId !== ctx.tenantId
                ? db.collection('accounts').doc(resourceTenantId).get().catch(() => null)
                : Promise.resolve(null),
        ]);
        const kycData = kycSnap?.exists ? kycSnap.data() || null : null;
        const resAccData = accSnap?.exists ? accSnap.data() || {} : ctx.accountData;
        const matchRes = resolveTenureOwnershipMatch(resAccData, kycData, {
            registeredOwnerName: nextOwnerName,
            registeredOwnerTaxId: nextOwnerTaxId,
        });
        nextOwnershipMatchStatus = matchRes.status;
    }

    const nextCommune = String(cdvPatch.commune ?? existingTenure.commune ?? '').trim();
    const nextRegion = String(cdvPatch.region ?? existingTenure.region ?? '').trim();
    const incomingSurface = Number(cdvPatch.surfaceHa);
    const nextSurfaceHa =
        Number.isFinite(incomingSurface) && incomingSurface >= 0
            ? incomingSurface
            : existingTenure.surfaceHa ?? null;
    const incomingAnio = Number(cdvPatch.anio);
    const nextAnio =
        Number.isInteger(incomingAnio) && incomingAnio >= 1900 && incomingAnio <= 2100
            ? incomingAnio
            : existingTenure.anio ?? null;
    const incomingPertenencias = Number(cdvPatch.cantidadPertenencias);
    const nextPertenencias =
        Number.isInteger(incomingPertenencias) && incomingPertenencias > 0
            ? incomingPertenencias
            : existingTenure.cantidadPertenencias ?? null;

    const updatedTenureRecord = MiningTenureSchema.parse({
        ...existingTenure,
        tenureId: targetTenureId,
        projectId,
        tenantId: resourceTenantId,
        conservadorMinas: String(
            cdvPatch.conservadorMinas ?? existingTenure.conservadorMinas ?? ''
        ).trim(),
        registroTipo: cdvPatch.registroTipo ?? existingTenure.registroTipo ?? null,
        fojas: String(cdvPatch.fojas ?? existingTenure.fojas ?? '').trim(),
        vuelta:
            typeof cdvPatch.vuelta === 'boolean'
                ? cdvPatch.vuelta
                : existingTenure.vuelta ?? null,
        numero: String(cdvPatch.numero ?? existingTenure.numero ?? '').trim(),
        anio: nextAnio,
        concessionName: String(cdvPatch.concessionName ?? existingTenure.concessionName ?? '').trim(),
        cantidadPertenencias: nextPertenencias,
        concessionType: cdvPatch.concessionType || existingTenure.concessionType || 'EXPLOITATION',
        commune: nextCommune,
        region: nextRegion,
        surfaceHa: nextSurfaceHa,
        rolNacionalMinero: String(
            cdvPatch.rolNacionalMinero ?? existingTenure.rolNacionalMinero ?? ''
        ).trim(),
        crsDatum: cdvPatch.crsDatum || existingTenure.crsDatum || 'SIRGAS-Chile',
        registeredOwnerName: nextOwnerName,
        registeredOwnerTaxId: nextOwnerTaxId,
        cdvIssueDate: nextCdvIssueDate,
        cdvFreshnessStatus: evaluateCdvFreshnessStatus(nextCdvIssueDate),
        cdvAdditionalFacts:
            approvedFacts.length > 0 ? approvedFacts : existingTenure.cdvAdditionalFacts || [],
        cdvCasSha256: casSha256,
        cdvDownloadUrl:
            (typeof cdvPatch.cdvDownloadUrl === 'string' && cdvPatch.cdvDownloadUrl.trim()
                ? cdvPatch.cdvDownloadUrl.trim()
                : null) ||
            casDownloadUrl ||
            existingTenure.cdvDownloadUrl ||
            null,
        cdvFileName: originalFilename || existingTenure.cdvFileName || null,
        cdvOriginalBytes: originalBytes,
        cdvOptimizedBytes: optimizedBytes,
        cdvSavingsPct: savingsPct,
        ownershipMatchStatus: nextOwnershipMatchStatus,
        updatedAt: nowIso,
    });

    if (!String(projectData.commune || '').trim() && nextCommune) {
        projectTenurePatch.commune = nextCommune;
    }
    if (!String(projectData.region || '').trim() && nextRegion) {
        projectTenurePatch.region = nextRegion;
    }

    return { updatedTenureRecord, projectTenurePatch };
}

export function applyCommitHitlThirdPartyContract(
    input: CommitHitlTenureStepInput
): CommitHitlTenureStepResult {
    const {
        projectId,
        resourceTenantId,
        projectData,
        existingTenure,
        targetTenureId,
        patchObj,
        casSha256,
        casDownloadUrl,
        originalFilename,
        originalBytes,
        optimizedBytes,
        savingsPct,
        approvedFacts,
        approvedDeadlines,
        privateEconomicFacts,
        stepUpChallengeId,
        nowIso,
        batch,
        projectRef,
    } = input;

    const projectTenurePatch: Record<string, any> = {};
    const tpPatch = (
        patchObj.thirdPartyContract && typeof patchObj.thirdPartyContract === 'object'
            ? patchObj.thirdPartyContract
            : patchObj.tenure && typeof patchObj.tenure === 'object'
            ? patchObj.tenure
            : patchObj
    ) as Record<string, any>;

    const rawType =
        tpPatch.contractType ||
        tpPatch.exploitationTitleType ||
        (existingTenure.exploitationTitleType !== 'OWNED'
            ? existingTenure.exploitationTitleType
            : undefined);
    const parsedContractType = ThirdPartyContractTypeSchema.safeParse(rawType);
    const resolvedContractType = parsedContractType.success
        ? parsedContractType.data
        : 'OTHER_NOTARIZED_TITLE';

    const resolvedGrantorName =
        String(
            tpPatch.grantorName ??
                tpPatch.thirdPartyGrantorName ??
                existingTenure.thirdPartyContract?.grantorName ??
                ''
        ).trim() || 'Titular Tercero';
    const resolvedEndDate =
        tpPatch.isIndefinite === true
            ? null
            : normalizeIsoDateOnly(tpPatch.endDate ?? tpPatch.thirdPartyEndDate) ??
              existingTenure.thirdPartyContract?.endDate ??
              null;
    const resolvedStartDate =
        normalizeIsoDateOnly(tpPatch.startDate ?? tpPatch.thirdPartyStartDate) ??
        existingTenure.thirdPartyContract?.startDate ??
        null;
    const resolvedNotarizationDate =
        normalizeIsoDateOnly(tpPatch.notarizationDate) ??
        existingTenure.thirdPartyContract?.notarizationDate ??
        null;

    let privateDocRefId: string | null =
        existingTenure.thirdPartyContract?.dynamicFactsRefId || null;
    if (privateEconomicFacts.length > 0) {
        privateDocRefId = privateDocRefId || `lpriv_${crypto.randomBytes(6).toString('hex')}`;
        batch.set(
            projectRef.collection('legal_private').doc(privateDocRefId),
            {
                recordId: privateDocRefId,
                documentCategory: 'CONTRATO_TERCERO',
                casSha256,
                privateEconomicFacts,
                executiveSummary:
                    tpPatch.executiveSummary ??
                    existingTenure.thirdPartyContract?.executiveSummary ??
                    null,
                stepUpChallengeId,
                updatedAt: nowIso,
            },
            { merge: true }
        );
    }

    const nextThirdPartyContract = {
        ...(existingTenure.thirdPartyContract || {}),
        contractType: resolvedContractType,
        customTitleLabel:
            tpPatch.customTitleLabel ?? existingTenure.thirdPartyContract?.customTitleLabel ?? null,
        grantorName: resolvedGrantorName.length >= 2 ? resolvedGrantorName : 'Titular Tercero',
        grantorTaxId: String(
            tpPatch.grantorTaxId ??
                tpPatch.thirdPartyGrantorTaxId ??
                existingTenure.thirdPartyContract?.grantorTaxId ??
                ''
        ).trim(),
        startDate: resolvedStartDate,
        endDate: resolvedEndDate,
        isIndefinite: Boolean(
            tpPatch.isIndefinite ?? existingTenure.thirdPartyContract?.isIndefinite
        ),
        notaryOrRegistryRef: String(
            tpPatch.notaryOrRegistryRef ??
                existingTenure.thirdPartyContract?.notaryOrRegistryRef ??
                ''
        ).trim(),
        repertorioNumber:
            tpPatch.repertorioNumber ?? existingTenure.thirdPartyContract?.repertorioNumber ?? null,
        notarizationDate: resolvedNotarizationDate,
        hipotecasInscribed: Boolean(
            tpPatch.hipotecasInscribed ?? existingTenure.thirdPartyContract?.hipotecasInscribed ?? false
        ),
        hasCommercialFacultyEnami:
            typeof tpPatch.hasCommercialFacultyEnami === 'boolean'
                ? tpPatch.hasCommercialFacultyEnami
                : existingTenure.thirdPartyContract?.hasCommercialFacultyEnami ?? null,
        patentPayerParty:
            tpPatch.patentPayerParty ?? existingTenure.thirdPartyContract?.patentPayerParty ?? 'UNSPECIFIED',
        executiveSummary:
            tpPatch.executiveSummary ?? existingTenure.thirdPartyContract?.executiveSummary ?? null,
        dynamicFactsRefId: privateDocRefId,
        criticalFacts:
            approvedFacts.length > 0
                ? approvedFacts
                : existingTenure.thirdPartyContract?.criticalFacts || [],
        extractedDeadlines:
            approvedDeadlines.length > 0
                ? approvedDeadlines
                : existingTenure.thirdPartyContract?.extractedDeadlines || [],
        contractCasSha256: casSha256,
        downloadUrl:
            (typeof tpPatch.downloadUrl === 'string' && tpPatch.downloadUrl.trim()
                ? tpPatch.downloadUrl.trim()
                : null) ||
            casDownloadUrl ||
            existingTenure.thirdPartyContract?.downloadUrl ||
            null,
        fileName: originalFilename || existingTenure.thirdPartyContract?.fileName || null,
        originalBytes,
        optimizedBytes,
        savingsPct,
    };

    const nextEffectiveExpiry = computeEffectiveLegalExpiryDate(
        existingTenure.permitExpiryDate ?? projectData.sernageomin?.expiryDate ?? null,
        resolvedEndDate
    );

    const updatedTenureRecord = MiningTenureSchema.parse({
        ...existingTenure,
        tenureId: targetTenureId,
        projectId,
        tenantId: resourceTenantId,
        exploitationTitleType: resolvedContractType,
        thirdPartyContract: nextThirdPartyContract,
        effectiveLegalExpiryDate: nextEffectiveExpiry,
        updatedAt: nowIso,
    });

    projectTenurePatch.effectiveLegalExpiryDate = computeEffectiveLegalExpiryDate(
        projectData.sernageomin?.expiryDate ?? null,
        nextEffectiveExpiry
    );

    return { updatedTenureRecord, projectTenurePatch };
}
