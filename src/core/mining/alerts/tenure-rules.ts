import type {
    DynamicFactSeverity,
    PillarFindingPillarId,
    RemediationTab,
} from '../../../contracts/mining-projects.contracts';
import { validateChileanRut } from '../../../utils/taxIdValidator';
import {
    addYearsPreservingLeap,
    parseChileanDateToIso,
    parseChileanDecimalNumber,
} from '../ChileanLegalDateParser';
import {
    cleanTaxId,
    concessionNamesShareRoot,
    entityNamesMatchSignificantTokens,
    extractGrantorCandidates,
    formatChileanDateDdMmYyyy,
    formatDateIso,
    isLegalEntityMiningName,
    normalizeCommuneName,
    normalizeConservadorName,
    normalizeMiningText,
    normalizeRegistryNumber,
    parseDateUtcMs,
    sanitizeIdPart,
} from './alert-helpers';
import {
    deriveTenureCertPaidYear,
    deriveTenureReceiptPaidYear,
    evaluateTgrPatentTaxPeriod,
    evaluateTgrScopeAlerts,
    extractStringFact,
    parsePositiveNumericHint,
} from './tgr-patent-rules';
import {
    DAY_MS,
    type EvaluateProjectAlertsPureInput,
    type PushAlertFn,
} from './types';

export interface TenureComplianceRulesInput {
    tenures: NonNullable<EvaluateProjectAlertsPureInput['tenures']>;
    legalDocuments: NonNullable<EvaluateProjectAlertsPureInput['legalDocuments']>;
    data: Record<string, any>;
    tenantId: string;
    projectId: string;
    pidKey: string;
    regulatoryStage: string;
    normalizedAccountTax: string;
    hasEnamiPillarActive: boolean;
    hasGlobalCdvDoc: boolean;
    hasGlobalTgrDoc: boolean;
    hasRolInProjectOrDocs: boolean;
    hasSurfaceInProjectOrDocs: boolean;
    instrumentExpiryMs: number | null;
    instrumentLabel: string;
    earliestContractEndIso: string | null;
    nowMs: number;
    todayUtcMs: number;
    currentYear: number;
    currentMonth: number;
    currentDay: number;
    pushAlert: PushAlertFn;
}

export function evaluateTenureComplianceAlerts(input: TenureComplianceRulesInput): string | null {
    const {
        tenures,
        legalDocuments,
        data,
        tenantId,
        projectId,
        pidKey,
        regulatoryStage,
        normalizedAccountTax,
        hasEnamiPillarActive,
        hasGlobalCdvDoc,
        hasGlobalTgrDoc,
        hasRolInProjectOrDocs,
        hasSurfaceInProjectOrDocs,
        instrumentExpiryMs,
        instrumentLabel,
        nowMs,
        todayUtcMs,
        currentYear,
        currentMonth,
        currentDay,
        pushAlert,
    } = input;
    let earliestContractEndIso: string | null = input.earliestContractEndIso;

    for (const tenure of tenures) {
        const t = tenure.data || {};
        const tidKey = sanitizeIdPart(tenure.id);
        const sourceRef = `mining_tenures/${tenure.id}`;
        const concessionLabel = String(t.concessionName || '').trim();
        const tenureSuffix = tenures.length > 1 && concessionLabel ? concessionLabel : '';

        const hasTenureCdv =
            Boolean(t.cdvIssueDate || t.cdvCasSha256 || t.cdvDownloadUrl) ||
            (tenures.length === 1 && hasGlobalCdvDoc);
        if (!hasTenureCdv) {
            const msg = tenureSuffix
                ? `Certificado de Dominio Vigente (CDV) no cargado para pertenencia ${tenureSuffix}.`
                : 'Certificado de Dominio Vigente (CDV) no cargado: acredite vigencia de la concesión en el Conservador de Minas.';
            pushAlert({
                alertId:
                    tenures.length === 1
                        ? `${pidKey}_cdv_missing`
                        : `${pidKey}_${tidKey}_cdv_missing`,
                tenantId,
                projectId,
                category: 'CDV_ENAMI_AGING',
                ruleCode: 'CDV_MISSING',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'DOMINIO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        const subtype = String(t.tgrDocumentSubtype || '').trim().toUpperCase();
        const hasPatentSlot = Boolean(t.tgrPatentCasSha256);
        const hasReceiptSlot = Boolean(t.tgrReceiptCasSha256);
        const isPairWithReceipt =
            hasPatentSlot &&
            hasReceiptSlot &&
            (t.tgrPatentCasSha256 !== t.tgrReceiptCasSha256 ||
                subtype !== 'COMPROBANTE_TRANSACCION');
        const isReceiptOnly =
            !isPairWithReceipt &&
            ((hasReceiptSlot && !hasPatentSlot) || subtype === 'COMPROBANTE_TRANSACCION');

        const certPaidYear = deriveTenureCertPaidYear(t);
        const rawReceiptPaidYear = deriveTenureReceiptPaidYear(t);
        const receiptPaidYear =
            rawReceiptPaidYear > 0 ? rawReceiptPaidYear : isReceiptOnly ? certPaidYear : 0;

        const tenureHasOwnRol =
            String(t.rolNacionalMinero || '').trim().length > 0 ||
            String(t.thirdPartyContract?.rolNacionalMinero || '').trim().length > 0 ||
            extractStringFact(t.thirdPartyContract?.criticalFacts, [
                'ROL NACIONAL',
                'ROL MINERO',
            ]).length > 0;
        const tenureHasRol = tenureHasOwnRol || (tenures.length === 1 && hasRolInProjectOrDocs);

        const tenureHasOwnSurface =
            Number(t.surfaceHa || 0) > 0 ||
            parsePositiveNumericHint(
                extractStringFact(t.thirdPartyContract?.criticalFacts, [
                    'SUPERFICIE',
                    'HECTAREA',
                ])
            ) > 0;
        const tenureHasSurface =
            tenureHasOwnSurface || (tenures.length === 1 && hasSurfaceInProjectOrDocs);

        const fallbackProjectTgrYear =
            tenures.length === 1 ? Number(data.patenteTgrPaidYear || 0) : 0;
        let tenurePaidYear = fallbackProjectTgrYear;
        let tenureHasCertDoc = hasPatentSlot;
        let tenureEmittedCertMissing = false;
        let tenureResolvedByReceipt = false;

        if (isPairWithReceipt) {
            tenureHasCertDoc = true;
            const certPayerTax = cleanTaxId(t.tgrPayerTaxId);
            const receiptPayerTax = cleanTaxId(t.tgrReceiptPayerTaxId);
            const hasTaxpayerMismatch = Boolean(
                certPayerTax && receiptPayerTax && certPayerTax !== receiptPayerTax
            );

            if (hasTaxpayerMismatch) {
                const msg = `RUT pagador del Comprobante TGR (${t.tgrReceiptPayerTaxId}) difiere del Certificado TGR (${t.tgrPayerTaxId}).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_tgr_receipt_taxpayer_mismatch`,
                    tenantId,
                    projectId,
                    category: 'TGR_PATENT',
                    ruleCode: 'TGR_RECEIPT_TAXPAYER_MISMATCH',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'PATENTE',
                    title: msg,
                    summary: msg,
                    dueDate: null,
                    daysRemaining: null,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
                tenurePaidYear = certPaidYear || fallbackProjectTgrYear;
            } else {
                tenurePaidYear = Math.max(certPaidYear || 0, receiptPaidYear || 0) || fallbackProjectTgrYear;

                if (receiptPaidYear > 0) {
                    const receiptEval = evaluateTgrPatentTaxPeriod(nowMs, receiptPaidYear);
                    if (receiptEval.status === 'VALID' && certPaidYear < receiptEval.requiredYear) {
                        tenureResolvedByReceipt = true;
                        const msg = `Pago TGR ${receiptPaidYear} acreditado con comprobante de transacción; pendiente adjuntar Certificado de Pago vigente (${receiptEval.requiredYear}).`;
                        pushAlert({
                            alertId: `${pidKey}_${tidKey}_tgr_certificado_vigente_pending`,
                            tenantId,
                            projectId,
                            category: 'TGR_PATENT',
                            ruleCode: 'TGR_CERTIFICADO_VIGENTE_PENDING',
                            severity: 'ATTENTION',
                            blocking: false,
                            remediationTab: 'PATENTE',
                            title: msg,
                            summary: msg,
                            dueDate: null,
                            daysRemaining: null,
                            status: 'OPEN',
                            sourceRef,
                            sourceEntityId: tenure.id,
                        });
                    }
                }
            }
        } else if (isReceiptOnly) {
            if (receiptPaidYear > 0) {
                const receiptEval = evaluateTgrPatentTaxPeriod(nowMs, receiptPaidYear);
                tenurePaidYear = receiptPaidYear;
                if (receiptEval.status === 'VALID') {
                    tenureResolvedByReceipt = true;
                }
            }

            if (!tenureHasRol) {
                tenureEmittedCertMissing = true;
                const msg =
                    'Comprobante de Transacción TGR sin Certificado de Pago ni Rol Nacional Minero acreditado en la faena.';
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_tgr_certificado_missing`,
                    tenantId,
                    projectId,
                    category: 'TGR_PATENT',
                    ruleCode: 'TGR_CERTIFICADO_MISSING',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'PATENTE',
                    title: msg,
                    summary: msg,
                    dueDate: null,
                    daysRemaining: null,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            } else {
                const receiptValidOrUnknown =
                    receiptPaidYear === 0 ||
                    evaluateTgrPatentTaxPeriod(nowMs, receiptPaidYear).status === 'VALID';
                if (receiptValidOrUnknown && (tenureHasSurface || tenureHasRol)) {
                    const msg =
                        receiptPaidYear > 0
                            ? `Comprobante de Transacción TGR ${receiptPaidYear} cargado; pendiente adjuntar Certificado de Pago oficial.`
                            : 'Comprobante de Transacción TGR cargado; pendiente adjuntar Certificado de Pago oficial.';
                    pushAlert({
                        alertId: `${pidKey}_${tidKey}_tgr_certificado_vigente_pending`,
                        tenantId,
                        projectId,
                        category: 'TGR_PATENT',
                        ruleCode: 'TGR_CERTIFICADO_VIGENTE_PENDING',
                        severity: 'ATTENTION',
                        blocking: false,
                        remediationTab: 'PATENTE',
                        title: msg,
                        summary: msg,
                        dueDate: null,
                        daysRemaining: null,
                        status: 'OPEN',
                        sourceRef,
                        sourceEntityId: tenure.id,
                    });
                }
            }
        } else {
            tenurePaidYear = certPaidYear || fallbackProjectTgrYear;
        }

        let tenureRebajadaYear = Math.max(
            Number(t.patenteTgrRebajadaRequestedYear || 0),
            tenures.length === 1 ? Number(data.patenteTgrRebajadaRequestedYear || 0) : 0
        );
        if (t.tgrPatentReducedBenefit === true && tenurePaidYear >= currentYear) {
            tenureRebajadaYear = Math.max(tenureRebajadaYear, currentYear);
        }

        const hasTenureTgrDoc =
            Boolean(hasPatentSlot || hasReceiptSlot || subtype === 'COMPROBANTE_TRANSACCION') ||
            (tenures.length === 1 && hasGlobalTgrDoc);
        const tenureExplicitOverdue =
            !tenureResolvedByReceipt &&
            String(t.tgrPatentStatus || '').trim().toUpperCase() === 'OVERDUE';
        const tenureSurfaceHa =
            Number(t.surfaceHa || 0) > 0
                ? Number(t.surfaceHa)
                : tenures.length === 1
                ? Number(data.totalSurfaceHa || 0)
                : 0;

        evaluateTgrScopeAlerts({
            pushAlert,
            pidKey,
            scopeKey: tenures.length === 1 ? null : tidKey,
            scopeLabel: tenureSuffix,
            tenantId,
            projectId,
            sourceRef,
            sourceEntityId: tenure.id,
            nowMs,
            todayUtcMs,
            currentYear,
            currentMonth,
            currentDay,
            hasTgrDoc: hasTenureTgrDoc,
            paidYear: tenurePaidYear,
            explicitOverdue: tenureExplicitOverdue,
            rebajadaRequestedYear: tenureRebajadaYear,
            surfaceHa: tenureSurfaceHa,
            hasRol: tenureHasRol,
            skipRolMissing: tenureEmittedCertMissing && !tenureHasCertDoc,
        });

        // 2. Antigüedad CDV (>90d OBSOLETE CRITICAL, 76-90d CRITICAL, 61-75d ATTENTION + cruce ENAMI)
        const cdvIssueMs = parseDateUtcMs(t.cdvIssueDate);
        if (cdvIssueMs !== null) {
            const cdvAgeDays = Math.floor((todayUtcMs - cdvIssueMs) / DAY_MS);
            const cdvDeadlineMs = cdvIssueMs + 90 * DAY_MS;
            const cdvDeadlineIso = formatDateIso(cdvDeadlineMs);
            const daysRemaining = 90 - cdvAgeDays;

            if (cdvAgeDays > 90) {
                const msg = `CDV obsoleto (${cdvAgeDays} días desde emisión; tope legal SERNAGEOMIN/ENAMI: 90 días).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_cdv_obsolete_90d`,
                    tenantId,
                    projectId,
                    category: 'CDV_ENAMI_AGING',
                    ruleCode: 'CDV_OBSOLETE_90D',
                    severity: 'CRITICAL',
                    blocking: regulatoryStage !== 'DESIGN_NO_EXPLOITATION',
                    remediationTab: 'DOMINIO',
                    title: msg,
                    summary: msg,
                    dueDate: cdvDeadlineIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });

                if (hasEnamiPillarActive) {
                    const enamiCdvMsg = `CDV vencido para Padrón ENAMI (${cdvAgeDays} días > límite 90 días)${tenureSuffix ? ` en ${tenureSuffix}` : ''}.`;
                    pushAlert({
                        alertId: `${pidKey}_${tidKey}_cdv_expired_for_enami`,
                        tenantId,
                        projectId,
                        category: 'CDV_ENAMI_AGING',
                        ruleCode: 'CDV_EXPIRED_FOR_ENAMI',
                        severity: 'CRITICAL',
                        blocking: false,
                        remediationTab: 'DOMINIO',
                        title: enamiCdvMsg,
                        summary: enamiCdvMsg,
                        dueDate: cdvDeadlineIso,
                        daysRemaining,
                        status: 'OPEN',
                        sourceRef,
                        sourceEntityId: tenure.id,
                        metadata: { blocksEnamiDispatch: true },
                    });
                }
            } else if (cdvAgeDays >= 76) {
                const msg = `CDV próximo a caducar (${cdvAgeDays} días desde emisión; restan ${daysRemaining} días del tope 90d).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_cdv_aging_76_90d`,
                    tenantId,
                    projectId,
                    category: 'CDV_ENAMI_AGING',
                    ruleCode: 'CDV_AGING_76_90D',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'DOMINIO',
                    title: msg,
                    summary: msg,
                    dueDate: cdvDeadlineIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            } else if (cdvAgeDays >= 61) {
                const msg = `CDV envejeciendo (${cdvAgeDays} días desde emisión; restan ${daysRemaining} días del tope 90d).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_cdv_aging_61_75d`,
                    tenantId,
                    projectId,
                    category: 'CDV_ENAMI_AGING',
                    ruleCode: 'CDV_AGING_61_75D',
                    severity: 'ATTENTION',
                    blocking: false,
                    remediationTab: 'DOMINIO',
                    title: msg,
                    summary: msg,
                    dueDate: cdvDeadlineIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            }
        }

        // 3. Concesión de Exploración operando (CRITICAL en operación / ATTENTION en diseño)
        const concessionType = String(t.concessionType || 'EXPLOITATION').trim().toUpperCase();
        if (concessionType === 'EXPLORATION') {
            const isOperating = regulatoryStage !== 'DESIGN_NO_EXPLOITATION';
            const msg = isOperating
                ? 'Concesión de exploración (pedimento/manifestación) no habilita explotación minera productiva.'
                : 'Concesión en etapa de exploración: requiere constitución de explotación antes de extraer.';
            pushAlert({
                alertId: `${pidKey}_${tidKey}_concession_exploration_only`,
                tenantId,
                projectId,
                category: 'CONCESSION_STATUS',
                ruleCode: 'CONCESSION_EXPLORATION_ONLY',
                severity: isOperating ? 'CRITICAL' : 'ATTENTION',
                blocking: isOperating,
                remediationTab: 'DOMINIO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        // 4. Titularidad tercero sin contrato habilitante (`THIRD_PARTY_TITLE_MISSING`)
        const titleType = String(t.exploitationTitleType || 'OWNED').trim().toUpperCase();
        const thirdPartyContract =
            t.thirdPartyContract && typeof t.thirdPartyContract === 'object'
                ? (t.thirdPartyContract as Record<string, any>)
                : null;
        const ownerTaxClean = cleanTaxId(t.registeredOwnerTaxId);
        const rutMismatchOwn =
            Boolean(normalizedAccountTax && ownerTaxClean && ownerTaxClean !== normalizedAccountTax) &&
            titleType === 'OWNED';
        const requiresThirdPartyDoc =
            t.ownershipMatchStatus === 'THIRD_PARTY_REQUIRED' ||
            titleType !== 'OWNED' ||
            rutMismatchOwn;

        if (requiresThirdPartyDoc && !thirdPartyContract) {
            const msg =
                'Titular del CDV corresponde a un tercero sin contrato notariado habilitante cargado.';
            pushAlert({
                alertId: `${pidKey}_${tidKey}_third_party_title_missing`,
                tenantId,
                projectId,
                category: 'THIRD_PARTY_CONTRACT',
                ruleCode: 'THIRD_PARTY_TITLE_MISSING',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'TIPO_USO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        // 4b. Cruce otorgante(s) del título tercero vs titular inscrito en CDV (`THIRD_PARTY_GRANTOR_CDV_MISMATCH`)
        const registeredOwnerName = String(t.registeredOwnerName || '').trim();
        const grantorCandidates = extractGrantorCandidates(thirdPartyContract);
        if (
            titleType !== 'OWNED' &&
            thirdPartyContract &&
            registeredOwnerName &&
            grantorCandidates.length > 0
        ) {
            const ownerTax = cleanTaxId(t.registeredOwnerTaxId);
            const ownerIsLegalEntity = isLegalEntityMiningName(registeredOwnerName);
            const anyGrantorMatchesOwner = grantorCandidates.some((g) => {
                const grantorTax = cleanTaxId(g.taxId);
                if (ownerTax && grantorTax && ownerTax === grantorTax) return true;
                if (!g.name) return false;
                if (ownerIsLegalEntity && !isLegalEntityMiningName(g.name)) return false;
                return entityNamesMatchSignificantTokens(registeredOwnerName, g.name);
            });
            if (!anyGrantorMatchesOwner) {
                const grantorDisplay = grantorCandidates
                    .map((g) => g.name || g.taxId)
                    .filter(Boolean)
                    .join(', ');
                const msg = `Otorgante (${grantorDisplay}) difiere del titular inscrito en CDV (${registeredOwnerName}): acreditar Poder, Ratificación o Personería.`.slice(
                    0,
                    220
                );
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_third_party_grantor_cdv_mismatch`,
                    tenantId,
                    projectId,
                    category: 'THIRD_PARTY_TITLE',
                    ruleCode: 'THIRD_PARTY_GRANTOR_CDV_MISMATCH',
                    severity: 'ATTENTION',
                    blocking: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: `El otorgante del título habilitante (${grantorDisplay}) no coincide con el titular inscrito en el CDV (${registeredOwnerName}). Adjunte Poder, Ratificación o Personería vigente del titular inscrito.`,
                    dueDate: null,
                    daysRemaining: null,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            }
        }

        // 4c. Opción de Compra Art. 169 Código de Minería sin inscripción en Registro de Hipotecas y Gravámenes
        const effectiveThirdPartyContractType = String(
            thirdPartyContract?.contractType || titleType || ''
        )
            .trim()
            .toUpperCase();
        if (
            (titleType === 'PURCHASE_OPTION_ART169' ||
                effectiveThirdPartyContractType === 'PURCHASE_OPTION_ART169') &&
            thirdPartyContract &&
            thirdPartyContract.hipotecasInscribed !== true
        ) {
            const msg =
                'Opción de compra Art. 169 C. Minería requiere inscripción en Registro de Hipotecas y Gravámenes del Conservador de Minas.';
            pushAlert({
                alertId: `${pidKey}_${tidKey}_art169_not_inscribed`,
                tenantId,
                projectId,
                category: 'THIRD_PARTY_CONTRACT',
                ruleCode: 'ART169_NOT_INSCRIBED',
                severity: 'CRITICAL',
                blocking: true,
                remediationTab: 'TIPO_USO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        // 4d. Cláusula de pago de Patente Minera no especificada en contrato de terceros
        // Exime compraventa definitiva (`PURCHASE_SALE`) donde se transfiere el dominio al operador.
        const isPurchaseSaleTitle =
            titleType === 'PURCHASE_SALE' || effectiveThirdPartyContractType === 'PURCHASE_SALE';
        if (
            titleType !== 'OWNED' &&
            !isPurchaseSaleTitle &&
            thirdPartyContract &&
            (!thirdPartyContract.patentPayerParty ||
                String(thirdPartyContract.patentPayerParty).trim().toUpperCase() === 'UNSPECIFIED')
        ) {
            const msg =
                'El contrato de tercero no estipula expresamente quién paga la Patente Minera.';
            pushAlert({
                alertId: `${pidKey}_${tidKey}_missing_patent_payer_clause`,
                tenantId,
                projectId,
                category: 'THIRD_PARTY_CONTRACT',
                kind: 'MISSING_CRITICAL',
                ruleCode: 'MISSING_PATENT_PAYER_CLAUSE',
                pillarId: 'P3_THIRD_PARTY',
                field: 'thirdPartyContract.patentPayerParty',
                severity: 'ATTENTION',
                blocking: false,
                blockingOperation: false,
                remediationTab: 'TIPO_USO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        // 4e. Validación determinista Módulo-11 de RUTs chilenos en pertenencia y contrato
        const rutCandidates: Array<{ field: string; value: unknown; tab: RemediationTab; pillarId: PillarFindingPillarId }> = [
            { field: 'tenure.registeredOwnerTaxId', value: t.registeredOwnerTaxId, tab: 'DOMINIO', pillarId: 'P1_CDV' },
            { field: 'tenure.tgrPayerTaxId', value: t.tgrPayerTaxId, tab: 'PATENTE', pillarId: 'P2_TGR' },
            { field: 'tenure.tgrReceiptPayerTaxId', value: t.tgrReceiptPayerTaxId, tab: 'PATENTE', pillarId: 'P2_TGR' },
            { field: 'thirdPartyContract.grantorTaxId', value: thirdPartyContract?.grantorTaxId, tab: 'TIPO_USO', pillarId: 'P3_THIRD_PARTY' },
            { field: 'thirdPartyContract.operatorTaxId', value: thirdPartyContract?.operatorTaxId, tab: 'TIPO_USO', pillarId: 'P3_THIRD_PARTY' },
        ];
        for (const cand of rutCandidates) {
            const rawRut = String(cand.value || '').trim();
            if (!rawRut) continue;
            const res = validateChileanRut(rawRut);
            if (!res.valid) {
                const msg = `RUT inválido según Módulo-11 en ${cand.field} (${rawRut}).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_invalid_rut_${sanitizeIdPart(cand.field)}`,
                    tenantId,
                    projectId,
                    category: cand.tab === 'PATENTE' ? 'TGR_PATENT' : cand.tab === 'TIPO_USO' ? 'THIRD_PARTY_CONTRACT' : 'CDV_ENAMI_AGING',
                    kind: 'INVALID_FORMAT',
                    ruleCode: 'INVALID_CHILEAN_RUT_MOD11',
                    pillarId: cand.pillarId,
                    field: cand.field,
                    severity: 'ATTENTION',
                    blocking: false,
                    blockingOperation: false,
                    remediationTab: cand.tab,
                    title: msg,
                    summary: msg,
                    dueDate: null,
                    daysRemaining: null,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                    metadata: { invalidValue: rawRut, field: cand.field },
                });
            }
        }

        // 5. Contrato de tercero vencido o por vencer (`THIRD_PARTY_TITLE_EXPIRED`)
        const isIndefinite =
            thirdPartyContract?.isIndefinite === true ||
            String(thirdPartyContract?.contractType || '').toUpperCase() === 'PURCHASE_SALE';
        const contractEndRaw = thirdPartyContract?.endDate ?? t.contractEndDate;
        const contractEndMs = !isIndefinite ? parseDateUtcMs(contractEndRaw) : null;

        // 5b. Cruce ENAMI vs Contrato de Terceros (facultad expresa ENAMI y duración mínima 1 año)
        if (hasEnamiPillarActive && requiresThirdPartyDoc && thirdPartyContract) {
            if (thirdPartyContract.hasCommercialFacultyEnami === false) {
                const msg =
                    'Título habilitante de tercero sin facultad expresa de comercialización en ENAMI / poderes de compra.';
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_missing_enami_commercial_faculty`,
                    tenantId,
                    projectId,
                    category: 'ENAMI_PADRON',
                    ruleCode: 'MISSING_ENAMI_COMMERCIAL_FACULTY',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: null,
                    daysRemaining: null,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                    metadata: { blocksEnamiDispatch: true },
                });
            }

            if (!isIndefinite) {
                const startIso = parseChileanDateToIso(thirdPartyContract.startDate);
                const endIso = parseChileanDateToIso(contractEndRaw);
                if (endIso) {
                    const oneYearMinIso = addYearsPreservingLeap(
                        startIso ?? formatDateIso(todayUtcMs),
                        1
                    );
                    if (oneYearMinIso && endIso < oneYearMinIso) {
                        const endMs = parseDateUtcMs(endIso);
                        const daysRem =
                            endMs !== null ? Math.floor((endMs - todayUtcMs) / DAY_MS) : null;
                        const msg = `Contrato de tercero con duración menor a 1 año (vence ${formatChileanDateDdMmYyyy(endIso)}): insuficiente para Padrón ENAMI.`;
                        pushAlert({
                            alertId: `${pidKey}_${tidKey}_enami_third_party_duration_under_1y`,
                            tenantId,
                            projectId,
                            category: 'ENAMI_PADRON',
                            ruleCode: 'ENAMI_THIRD_PARTY_DURATION_UNDER_1Y',
                            severity: 'CRITICAL',
                            blocking: false,
                            remediationTab: 'ENAMI',
                            title: msg,
                            summary: msg,
                            dueDate: endIso,
                            daysRemaining: daysRem,
                            status: 'OPEN',
                            sourceRef,
                            sourceEntityId: tenure.id,
                            metadata: { blocksEnamiDispatch: true },
                        });
                    }
                }
            }
        }

        if (titleType !== 'OWNED' && contractEndMs !== null) {
            const contractEndIso = formatDateIso(contractEndMs);
            const contractEndCl = formatChileanDateDdMmYyyy(contractEndIso);
            if (!earliestContractEndIso || contractEndIso < earliestContractEndIso) {
                earliestContractEndIso = contractEndIso;
            }
            const daysRemaining = Math.floor((contractEndMs - todayUtcMs) / DAY_MS);
            const isTacitlyRenewable = thirdPartyContract?.renewable === true;

            if (isTacitlyRenewable && daysRemaining <= 60) {
                const msg = `Renovación tácita pendiente de confirmación (ciclo ${contractEndCl}): confirme escribiendo "RENOVAR" y código dinámico por correo.`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_renewal_verification_required`,
                    tenantId,
                    projectId,
                    category: 'THIRD_PARTY_CONTRACT',
                    kind: 'EXPIRY',
                    ruleCode: 'RENEWAL_VERIFICATION_REQUIRED',
                    pillarId: 'P3_THIRD_PARTY',
                    field: 'thirdPartyContract.endDate',
                    severity: 'ATTENTION',
                    blocking: false,
                    blockingOperation: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: contractEndIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                    metadata: {
                        tenureId: tenure.id,
                        renewable: true,
                        cycleEndDate: contractEndIso,
                        confirmationKeyword: 'RENOVAR',
                    },
                });
            } else if (daysRemaining <= 0) {
                const msg = `Título habilitante de tercero vencido (${contractEndCl}) — operación bloqueada.`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_third_party_title_expired`,
                    tenantId,
                    projectId,
                    category: 'THIRD_PARTY_CONTRACT',
                    ruleCode: 'THIRD_PARTY_TITLE_EXPIRED',
                    severity: 'CRITICAL',
                    blocking: true,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: contractEndIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            } else if (daysRemaining <= 30) {
                const msg = `Título habilitante de tercero vence en ${daysRemaining} días (${contractEndCl}).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_third_party_title_30d`,
                    tenantId,
                    projectId,
                    category: 'THIRD_PARTY_CONTRACT',
                    ruleCode: 'THIRD_PARTY_TITLE_30D',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: contractEndIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            } else if (daysRemaining <= 90) {
                const msg = `Título habilitante de tercero vence en ${daysRemaining} días (${contractEndCl}).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_third_party_title_90d`,
                    tenantId,
                    projectId,
                    category: 'THIRD_PARTY_CONTRACT',
                    ruleCode: 'THIRD_PARTY_TITLE_90D',
                    severity: 'ATTENTION',
                    blocking: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: contractEndIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            }

            // 6. Vigencia efectiva truncada (título vence antes que vida útil PEC/DM — Art. 596 DS 132)
            if (instrumentExpiryMs !== null && contractEndMs < instrumentExpiryMs) {
                const msg = `Vigencia efectiva truncada: título tercero (${contractEndCl}) vence antes que ${instrumentLabel} (${formatChileanDateDdMmYyyy(formatDateIso(instrumentExpiryMs))}).`;
                pushAlert({
                    alertId: `${pidKey}_${tidKey}_effective_validity_truncated`,
                    tenantId,
                    projectId,
                    category: 'EFFECTIVE_VALIDITY',
                    ruleCode: 'EFFECTIVE_VALIDITY_TRUNCATED',
                    severity: 'CRITICAL',
                    blocking: false,
                    remediationTab: 'TIPO_USO',
                    title: msg,
                    summary: msg,
                    dueDate: contractEndIso,
                    daysRemaining,
                    status: 'OPEN',
                    sourceRef,
                    sourceEntityId: tenure.id,
                });
            }
        }

        // 6b. Cero Manzanas a un Platanar: cruce CDV vs Patente TGR (concesión / comuna)
        const cdvConcessionName = String(t.concessionName || '').trim();
        const tgrConcessionName = String(t.tgrPatentConcessionName || '').trim();
        const cdvCommuneNorm = normalizeCommuneName(t.commune);
        const tgrCommuneNorm = normalizeCommuneName(t.tgrPatentCommune);
        const nameMismatch =
            Boolean(cdvConcessionName && tgrConcessionName) &&
            !concessionNamesShareRoot(cdvConcessionName, tgrConcessionName);
        const communeMismatch =
            Boolean(cdvCommuneNorm && tgrCommuneNorm) && cdvCommuneNorm !== tgrCommuneNorm;

        if (nameMismatch || communeMismatch) {
            const msg = communeMismatch && !nameMismatch
                ? `Comuna de Patente TGR (${t.tgrPatentCommune}) difiere de la comuna declarada en CDV (${t.commune}).`
                : `Concesión de Patente TGR (${tgrConcessionName}) no coincide con concesión del CDV (${cdvConcessionName}).`;
            pushAlert({
                alertId: `${pidKey}_${tidKey}_tgr_cdv_concession_mismatch`,
                tenantId,
                projectId,
                category: 'TGR_PATENT',
                ruleCode: 'TGR_CDV_CONCESSION_MISMATCH',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }

        // 6c. Cruce forense de 4 llaves registrales: CDV vs Certificado TGR (fojas, número, año, conservador)
        const cdvFojasNorm = normalizeRegistryNumber(t.fojas);
        const tgrFojasNorm = normalizeRegistryNumber(t.tgrFojas);
        const cdvNumeroNorm = normalizeRegistryNumber(t.numero);
        const tgrNumeroNorm = normalizeRegistryNumber(t.tgrNumero);
        const cdvAnioNum = Number(t.anio || 0);
        const tgrAnioNum = Number(t.tgrAnio || 0);
        const cdvConservadorNorm = normalizeConservadorName(t.conservadorMinas);
        const tgrConservadorNorm = normalizeConservadorName(t.tgrConservadorComuna);

        const inscriptionMismatches: string[] = [];
        if (cdvFojasNorm && tgrFojasNorm && cdvFojasNorm !== tgrFojasNorm) {
            inscriptionMismatches.push(`Fojas CDV (${t.fojas}) ≠ TGR (${t.tgrFojas})`);
        }
        if (cdvNumeroNorm && tgrNumeroNorm && cdvNumeroNorm !== tgrNumeroNorm) {
            inscriptionMismatches.push(`N° CDV (${t.numero}) ≠ TGR (${t.tgrNumero})`);
        }
        if (
            Number.isInteger(cdvAnioNum) &&
            cdvAnioNum > 0 &&
            Number.isInteger(tgrAnioNum) &&
            tgrAnioNum > 0 &&
            cdvAnioNum !== tgrAnioNum
        ) {
            inscriptionMismatches.push(`Año CDV (${cdvAnioNum}) ≠ TGR (${tgrAnioNum})`);
        }
        if (cdvConservadorNorm && tgrConservadorNorm && cdvConservadorNorm !== tgrConservadorNorm) {
            inscriptionMismatches.push(
                `Conservador CDV (${t.conservadorMinas}) ≠ TGR (${t.tgrConservadorComuna})`
            );
        }

        if (inscriptionMismatches.length > 0) {
            const msg = `Discrepancia registral CDV vs Certificado TGR: ${inscriptionMismatches.join(', ')}.`.slice(
                0,
                220
            );
            pushAlert({
                alertId: `${pidKey}_${tidKey}_tgr_cdv_inscription_mismatch`,
                tenantId,
                projectId,
                category: 'TGR_PATENT',
                ruleCode: 'TGR_CDV_INSCRIPTION_MISMATCH',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef,
                sourceEntityId: tenure.id,
            });
        }
    }

    if (
        tenures.length === 0 &&
        String(data.declaredOwnershipMode || '').trim().toUpperCase() === 'THIRD_PARTY' &&
        !legalDocuments.some((d) => d.data?.documentCategory === 'CONTRATO_TERCERO')
    ) {
        const msg =
            'Uso por tercero declarado sin contrato notariado habilitante cargado.';
        pushAlert({
            alertId: `${pidKey}_third_party_title_missing`,
            tenantId,
            projectId,
            category: 'THIRD_PARTY_CONTRACT',
            ruleCode: 'THIRD_PARTY_TITLE_MISSING',
            severity: 'CRITICAL',
            blocking: true,
            remediationTab: 'TIPO_USO',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    }


    return earliestContractEndIso;
}
