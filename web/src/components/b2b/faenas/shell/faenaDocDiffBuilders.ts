import type { TFunction } from 'i18next';
import i18n from '../../../../i18n';
import type { HitlComparisonDiffItem } from '../../../common/HitlDiffList';
import type {
    InstrumentAmendment,
    InstrumentConcessionCovered,
    InstrumentExtension,
    MiningProjectProfile,
    MiningTenure,
} from '../../../../contracts/mining-projects.contracts';

function formatLocalizedNumber(value: number): string {
    const lang = i18n.language || 'es';
    const locale = lang.startsWith('en') ? 'en-US' : lang.startsWith('pt') ? 'pt-BR' : 'es-CL';
    return value.toLocaleString(locale);
}

function formatConcessionsCoveredSummary(
    items: unknown,
    unitHa: string
): string | null {
    if (!Array.isArray(items) || items.length === 0) return null;
    const parts = (items as InstrumentConcessionCovered[])
        .map((c) => {
            if (!c || typeof c !== 'object') return null;
            const name = String(c.concessionName || '').trim();
            if (!name) return null;
            const rol = String(c.rolNacionalMinero || '').trim();
            const surf =
                typeof c.surfaceHa === 'number' && Number.isFinite(c.surfaceHa)
                    ? `${formatLocalizedNumber(c.surfaceHa)} ${unitHa}`
                    : null;
            return [name, rol || null, surf].filter(Boolean).join(' · ');
        })
        .filter((s): s is string => Boolean(s));
    return parts.length > 0 ? parts.join(' | ') : null;
}

function formatAmendmentsSummary(
    items: unknown,
    t: TFunction,
    unitTMonth: string
): string | null {
    if (!Array.isArray(items) || items.length === 0) return null;
    const resPrefix = t('b2b_faenas.field_resolution_prefix', 'Res.');
    const parts = (items as InstrumentAmendment[])
        .map((a) => {
            if (!a || typeof a !== 'object') return null;
            const resNum = a.resolutionNumber ? `${resPrefix} ${a.resolutionNumber}` : null;
            const resDate = a.resolutionDate
                ? formatIsoToChileanDate(a.resolutionDate) || a.resolutionDate
                : null;
            const summary = String(a.summary || '').trim() || null;
            const newExp = a.newExpiryDate
                ? formatIsoToChileanDate(a.newExpiryDate) || a.newExpiryDate
                : null;
            const newTpm =
                typeof a.newMonthlyTpm === 'number' && Number.isFinite(a.newMonthlyTpm)
                    ? `${formatLocalizedNumber(a.newMonthlyTpm)} ${unitTMonth}`
                    : null;
            return [resNum, resDate, summary, newExp, newTpm].filter(Boolean).join(' · ');
        })
        .filter((s): s is string => Boolean(s));
    return parts.length > 0 ? parts.join(' | ') : null;
}

function formatExtensionsSummary(items: unknown, t: TFunction): string | null {
    if (!Array.isArray(items) || items.length === 0) return null;
    const resPrefix = t('b2b_faenas.field_resolution_prefix', 'Res.');
    const parts = (items as InstrumentExtension[])
        .map((ex) => {
            if (!ex || typeof ex !== 'object') return null;
            const label = String(ex.label || '').trim() || null;
            const resNum = ex.resolutionNumber ? `${resPrefix} ${ex.resolutionNumber}` : null;
            const until = ex.extendedUntilDate
                ? formatIsoToChileanDate(ex.extendedUntilDate) || ex.extendedUntilDate
                : null;
            return [label, resNum, until].filter(Boolean).join(' · ');
        })
        .filter((s): s is string => Boolean(s));
    return parts.length > 0 ? parts.join(' | ') : null;
}
import type { TgrUploadSlotHint } from '../FaenaPatenteTab';
import type { ThirdPartyManualDraft } from '../FaenaTipoUsoTab';
import {
    formatClpAmount,
    formatIsoToChileanDate,
    formatTgrInscriptionRef,
    resolveTgrPaidYearsFromRaw,
} from '../faenasFormTypes';
import {
    hasNonEmptyValue,
    type ContextualUploadKind,
    type StructuredPatchScope,
} from './shellTypes';

export type StructuredPatchFieldMap = Map<
    string,
    { scope: StructuredPatchScope; keys: string[] }
>;

export type PushStructuredPairsFn = (
    scope: StructuredPatchScope,
    pairs: Array<{
        id: string;
        label: string;
        current: string;
        suggested: unknown;
        keys: string[];
    }>
) => void;

export function buildThirdPartyManualDiff(params: {
    t: TFunction;
    draft: ThirdPartyManualDraft;
    prevTp: MiningTenure['thirdPartyContract'] | null | undefined;
    grantorName: string;
    grantorTaxId: string;
    resolvedStartDate: string | null;
    resolvedEndDate: string | null;
}): HitlComparisonDiffItem[] {
    const { t, draft, prevTp, grantorName, grantorTaxId, resolvedStartDate, resolvedEndDate } =
        params;
    const diffItems: HitlComparisonDiffItem[] = [];
    const addDiffIfChanged = (
        id: string,
        field: string,
        prevVal: string,
        nextVal: string
    ) => {
        if (prevVal !== nextVal && nextVal.trim()) {
            diffItems.push({ id, field, current: prevVal, suggested: nextVal });
        }
    };

    addDiffIfChanged(
        'tp_man_type',
        t('b2b_faenas.field_title_type'),
        prevTp?.contractType ? t(`b2b_faenas.title_${prevTp.contractType}`) : '',
        t(`b2b_faenas.title_${draft.contractType}`)
    );
    addDiffIfChanged(
        'tp_man_grantor',
        t('b2b_faenas.field_grantor'),
        prevTp?.grantorName || '',
        grantorName
    );
    addDiffIfChanged(
        'tp_man_rut',
        t('b2b_faenas.field_grantor_rut'),
        prevTp?.grantorTaxId || '',
        grantorTaxId
    );
    addDiffIfChanged(
        'tp_man_start',
        t('b2b_faenas.field_contract_start'),
        prevTp?.startDate ? formatIsoToChileanDate(prevTp.startDate) || prevTp.startDate : '',
        resolvedStartDate ? formatIsoToChileanDate(resolvedStartDate) || resolvedStartDate : ''
    );
    addDiffIfChanged(
        'tp_man_end',
        t('b2b_faenas.field_contract_end'),
        prevTp?.isIndefinite
            ? t('b2b_faenas.field_indefinite')
            : prevTp?.endDate
              ? formatIsoToChileanDate(prevTp.endDate) || prevTp.endDate
              : '',
        draft.isIndefinite
            ? t('b2b_faenas.field_indefinite')
            : resolvedEndDate
              ? formatIsoToChileanDate(resolvedEndDate) || resolvedEndDate
              : ''
    );
    addDiffIfChanged(
        'tp_man_hipotecas',
        t('b2b_faenas.field_hipotecas'),
        prevTp?.hipotecasInscribed
            ? t('b2b_faenas.hipoteca_inscribed')
            : t('b2b_faenas.hipoteca_not_inscribed'),
        draft.hipotecasInscribed
            ? t('b2b_faenas.hipoteca_inscribed')
            : t('b2b_faenas.hipoteca_not_inscribed')
    );
    addDiffIfChanged(
        'tp_man_enami',
        t('b2b_faenas.field_enami_faculty'),
        prevTp?.hasCommercialFacultyEnami === true
            ? t('b2b_faenas.yes_label')
            : t('b2b_faenas.no_label'),
        draft.hasCommercialFacultyEnami
            ? t('b2b_faenas.yes_label')
            : t('b2b_faenas.no_label')
    );
    addDiffIfChanged(
        'tp_man_notary',
        t('b2b_faenas.field_notary_ref'),
        [prevTp?.notaryOrRegistryRef, prevTp?.repertorioNumber].filter(Boolean).join(' · '),
        [draft.notaryOrRegistryRef.trim(), draft.repertorioNumber.trim()]
            .filter(Boolean)
            .join(' · ')
    );

    return diffItems;
}

export function createStructuredPairsPusher(
    diffItems: HitlComparisonDiffItem[],
    structuredPatchFieldMap: StructuredPatchFieldMap
): PushStructuredPairsFn {
    return (scope, pairs) => {
        pairs.forEach((p) => {
            if (hasNonEmptyValue(p.suggested)) {
                diffItems.push({
                    id: p.id,
                    field: p.label,
                    current: p.current,
                    suggested: String(p.suggested),
                });
                structuredPatchFieldMap.set(p.id, {
                    scope,
                    keys: p.keys,
                });
            }
        });
    };
}

export function appendCdvDiffPairs(params: {
    t: TFunction;
    rawT: Record<string, any>;
    effectiveTenure: MiningTenure | null;
    project: MiningProjectProfile;
    pushStructuredPairs: PushStructuredPairsFn;
}): void {
    const { t, rawT, effectiveTenure, project, pushStructuredPairs } = params;
    const prevInsc = [
        effectiveTenure?.fojas ? `Fs. ${effectiveTenure.fojas}` : null,
        effectiveTenure?.numero ? `N° ${effectiveTenure.numero}` : null,
        effectiveTenure?.anio ? `${effectiveTenure.anio}` : null,
    ]
        .filter(Boolean)
        .join(' · ');
    const nextInsc = [
        rawT.fojas ? `Fs. ${rawT.fojas}` : null,
        rawT.numero ? `N° ${rawT.numero}` : null,
        rawT.anio ? `${rawT.anio}` : null,
    ]
        .filter(Boolean)
        .join(' · ');

    pushStructuredPairs('tenure', [
        {
            id: 'cdv_issue_date',
            label: t('b2b_faenas.tenure_cdv_date'),
            current: formatIsoToChileanDate(effectiveTenure?.cdvIssueDate) || '',
            suggested: rawT.cdvIssueDate
                ? formatIsoToChileanDate(String(rawT.cdvIssueDate)) || String(rawT.cdvIssueDate)
                : null,
            keys: ['cdvIssueDate'],
        },
        {
            id: 'cdv_owner_name',
            label: t('b2b_faenas.tenure_owner_name'),
            current: effectiveTenure?.registeredOwnerName || '',
            suggested: rawT.registeredOwnerName,
            keys: ['registeredOwnerName'],
        },
        {
            id: 'cdv_owner_rut',
            label: t('b2b_faenas.tenure_owner_rut'),
            current: effectiveTenure?.registeredOwnerTaxId || '',
            suggested: rawT.registeredOwnerTaxId,
            keys: ['registeredOwnerTaxId'],
        },
        {
            id: 'cdv_concession',
            label: t('b2b_faenas.tenure_name'),
            current: effectiveTenure?.concessionName || '',
            suggested: rawT.concessionName,
            keys: ['concessionName'],
        },
        {
            id: 'cdv_concession_type',
            label: t('b2b_faenas.tenure_type'),
            current: effectiveTenure?.concessionType
                ? t(`b2b_faenas.tenure_type_${effectiveTenure.concessionType}`)
                : '',
            suggested: rawT.concessionType
                ? t(`b2b_faenas.tenure_type_${rawT.concessionType}`)
                : null,
            keys: ['concessionType'],
        },
        {
            id: 'cdv_rol',
            label: t('b2b_faenas.tenure_rol'),
            current: effectiveTenure?.rolNacionalMinero || '',
            suggested: rawT.rolNacionalMinero,
            keys: ['rolNacionalMinero'],
        },
        {
            id: 'cdv_conservador',
            label: t('b2b_faenas.tenure_conservador'),
            current: effectiveTenure?.conservadorMinas || '',
            suggested: rawT.conservadorMinas,
            keys: ['conservadorMinas'],
        },
        {
            id: 'cdv_insc',
            label: t('b2b_faenas.overview_conservador_insc'),
            current: prevInsc,
            suggested: nextInsc || null,
            keys: ['fojas', 'numero', 'anio', 'registroTipo', 'vuelta'],
        },
        {
            id: 'cdv_commune',
            label: t('b2b_faenas.field_commune'),
            current: effectiveTenure?.commune || project.commune || '',
            suggested: rawT.commune,
            keys: ['commune'],
        },
        {
            id: 'cdv_region',
            label: t('b2b_faenas.field_region'),
            current: effectiveTenure?.region || project.region || '',
            suggested: rawT.region,
            keys: ['region'],
        },
        {
            id: 'cdv_surface',
            label: t('b2b_faenas.tenure_surface'),
            current:
                typeof effectiveTenure?.surfaceHa === 'number'
                    ? `${formatLocalizedNumber(effectiveTenure.surfaceHa)} ${t('b2b_faenas.unit_ha', 'ha')}`
                    : '',
            suggested:
                typeof rawT.surfaceHa === 'number'
                    ? `${formatLocalizedNumber(rawT.surfaceHa)} ${t('b2b_faenas.unit_ha', 'ha')}`
                    : rawT.surfaceHa,
            keys: ['surfaceHa'],
        },
        {
            id: 'cdv_datum',
            label: t('b2b_faenas.tenure_datum'),
            current: effectiveTenure?.crsDatum || '',
            suggested: rawT.crsDatum,
            keys: ['crsDatum'],
        },
    ]);
}

export function appendTgrDiffPairs(params: {
    t: TFunction;
    rawP: Record<string, any>;
    effectiveTenure: MiningTenure | null;
    effectiveTgrSubtype: TgrUploadSlotHint | undefined;
    pushStructuredPairs: PushStructuredPairsFn;
}): void {
    const { t, rawP, effectiveTenure, effectiveTgrSubtype, pushStructuredPairs } = params;
    const newYearsList = resolveTgrPaidYearsFromRaw(rawP);
    const newYears = newYearsList.length > 0 ? newYearsList.join(', ') : null;

    if (effectiveTgrSubtype === 'COMPROBANTE_TRANSACCION') {
        const prevYear = effectiveTenure?.tgrReceiptPaidYear
            ? String(effectiveTenure.tgrReceiptPaidYear)
            : '';
        pushStructuredPairs('tgrPatent', [
            {
                id: 'tgr_rec_0',
                label: t('b2b_faenas.patent_payer_rut'),
                current:
                    effectiveTenure?.tgrReceiptPayerTaxId ||
                    effectiveTenure?.tgrPayerTaxId ||
                    '',
                suggested: rawP.ownerTaxId,
                keys: ['ownerTaxId', 'tgrReceiptPayerTaxId', 'tgrPayerTaxId'],
            },
            {
                id: 'tgr_rec_1',
                label: t('b2b_faenas.patent_folio'),
                current:
                    effectiveTenure?.tgrReceiptFolio || effectiveTenure?.tgrPatentFolio || '',
                suggested: rawP.folioNumber,
                keys: ['folioNumber', 'tgrReceiptFolio', 'tgrPatentFolio'],
            },
            {
                id: 'tgr_rec_2',
                label: t('b2b_faenas.patent_paid_years'),
                current: prevYear,
                suggested: newYears,
                keys: ['paidYears', 'latestPaidYear', 'tgrReceiptPaidYear'],
            },
            {
                id: 'tgr_rec_3',
                label: t('b2b_faenas.patent_payment_date'),
                current:
                    formatIsoToChileanDate(
                        effectiveTenure?.tgrReceiptPaymentDate ||
                            effectiveTenure?.tgrPatentPaymentDate
                    ) || '',
                suggested: rawP.paymentDate
                    ? formatIsoToChileanDate(String(rawP.paymentDate)) || String(rawP.paymentDate)
                    : null,
                keys: ['paymentDate', 'tgrReceiptPaymentDate', 'tgrPatentPaymentDate'],
            },
            {
                id: 'tgr_rec_4',
                label: t('b2b_faenas.patent_total_paid_clp'),
                current:
                    formatClpAmount(
                        effectiveTenure?.tgrReceiptTotalPaidClp ??
                            effectiveTenure?.tgrTotalPagadoClp
                    ) || '',
                suggested: formatClpAmount(rawP.totalPagadoClp),
                keys: ['totalPagadoClp', 'tgrReceiptTotalPaidClp', 'tgrTotalPagadoClp'],
            },
            {
                id: 'tgr_rec_5',
                label: t('b2b_faenas.patent_bank_institution'),
                current: effectiveTenure?.tgrReceiptBankInstitution || '',
                suggested: rawP.bankInstitution,
                keys: ['bankInstitution', 'tgrReceiptBankInstitution'],
            },
            {
                id: 'tgr_rec_6',
                label: t('b2b_faenas.patent_transaction_id'),
                current: effectiveTenure?.tgrReceiptTransactionId || '',
                suggested: rawP.transactionId,
                keys: ['transactionId', 'tgrReceiptTransactionId'],
            },
        ]);
        return;
    }

    const prevYears = Array.isArray(effectiveTenure?.tgrPatentPaidYears)
        ? effectiveTenure.tgrPatentPaidYears
        : [];
    const prevLatest = prevYears.length > 0 ? String(Math.max(...prevYears)) : '';
    const prevInsc = effectiveTenure
        ? formatTgrInscriptionRef({
              registroTipo: effectiveTenure.tgrRegistroTipo,
              fojas: effectiveTenure.tgrFojas,
              numero: effectiveTenure.tgrNumero,
              anio: effectiveTenure.tgrAnio,
              conservadorComuna: effectiveTenure.tgrConservadorComuna,
          }) || ''
        : '';
    const newInsc = formatTgrInscriptionRef({
        registroTipo: rawP.registroTipo,
        fojas: rawP.fojas,
        numero: rawP.numero,
        anio: rawP.anio,
        conservadorComuna: rawP.conservadorComuna,
    });
    pushStructuredPairs('tgrPatent', [
        {
            id: 'tgr_cert_0',
            label: t('b2b_faenas.tenure_rol'),
            current: effectiveTenure?.rolNacionalMinero || '',
            suggested: rawP.rolNacionalMinero,
            keys: ['rolNacionalMinero'],
        },
        {
            id: 'tgr_cert_1',
            label: t('b2b_faenas.patent_paid_years'),
            current: prevLatest,
            suggested: newYears,
            keys: ['paidYears', 'latestPaidYear'],
        },
        {
            id: 'tgr_cert_2',
            label: t('b2b_faenas.tenure_surface'),
            current:
                typeof effectiveTenure?.surfaceHa === 'number'
                    ? `${formatLocalizedNumber(effectiveTenure.surfaceHa)} ${t('b2b_faenas.unit_ha', 'ha')}`
                    : '',
            suggested:
                typeof rawP.surfaceHa === 'number'
                    ? `${formatLocalizedNumber(rawP.surfaceHa)} ${t('b2b_faenas.unit_ha', 'ha')}`
                    : rawP.surfaceHa,
            keys: ['surfaceHa'],
        },
        {
            id: 'tgr_cert_3',
            label: t('b2b_faenas.patent_inscription_tgr'),
            current: prevInsc,
            suggested: newInsc,
            keys: ['registroTipo', 'fojas', 'numero', 'anio', 'conservadorComuna'],
        },
        {
            id: 'tgr_cert_4',
            label: t('b2b_faenas.patent_folio'),
            current: effectiveTenure?.tgrPatentFolio || '',
            suggested: rawP.folioNumber,
            keys: ['folioNumber'],
        },
        {
            id: 'tgr_cert_5',
            label: t('b2b_faenas.patent_payment_date'),
            current: formatIsoToChileanDate(effectiveTenure?.tgrPatentPaymentDate) || '',
            suggested: rawP.paymentDate
                ? formatIsoToChileanDate(String(rawP.paymentDate)) || String(rawP.paymentDate)
                : null,
            keys: ['paymentDate'],
        },
        {
            id: 'tgr_cert_6',
            label: t('b2b_faenas.patent_total_paid'),
            current: formatClpAmount(effectiveTenure?.tgrTotalPagadoClp) || '',
            suggested: formatClpAmount(rawP.totalPagadoClp),
            keys: ['totalPagadoClp'],
        },
        {
            id: 'tgr_cert_7',
            label: t('b2b_faenas.patent_tasa_rebaja'),
            current: effectiveTenure?.tgrTasaAnual || '',
            suggested: rawP.tasaAnual,
            keys: ['tasaAnual'],
        },
        {
            id: 'tgr_cert_8',
            label: t('b2b_faenas.patent_sancion_art149'),
            current: formatClpAmount(effectiveTenure?.tgrSancionArt149Clp) || '',
            suggested: formatClpAmount(rawP.sancionArt149Clp),
            keys: ['sancionArt149Clp'],
        },
        {
            id: 'tgr_cert_9',
            label: t('b2b_faenas.patent_cert_number'),
            current: effectiveTenure?.tgrCertificateNumber || '',
            suggested: rawP.certificateNumber,
            keys: ['certificateNumber'],
        },
        {
            id: 'tgr_cert_10',
            label: t('b2b_faenas.patent_commune_region'),
            current: effectiveTenure?.tgrPatentCommune || '',
            suggested: rawP.commune,
            keys: ['commune'],
        },
    ]);
}

export function appendThirdPartyDiffPairs(params: {
    t: TFunction;
    rawTp: Record<string, any>;
    effectiveTenure: MiningTenure | null;
    pushStructuredPairs: PushStructuredPairsFn;
}): void {
    const { t, rawTp, effectiveTenure, pushStructuredPairs } = params;
    const prevTp = effectiveTenure?.thirdPartyContract;
    pushStructuredPairs('thirdPartyContract', [
        {
            id: 'tp_type',
            label: t('b2b_faenas.field_title_type'),
            current: prevTp?.contractType ? t(`b2b_faenas.title_${prevTp.contractType}`) : '',
            suggested: rawTp.contractType ? t(`b2b_faenas.title_${rawTp.contractType}`) : null,
            keys: ['contractType', 'exploitationTitleType'],
        },
        {
            id: 'tp_grantor',
            label: t('b2b_faenas.field_grantor'),
            current: prevTp?.grantorName || '',
            suggested: rawTp.grantorName,
            keys: ['grantorName', 'thirdPartyGrantorName'],
        },
        {
            id: 'tp_rut',
            label: t('b2b_faenas.field_grantor_rut'),
            current: prevTp?.grantorTaxId || '',
            suggested: rawTp.grantorTaxId,
            keys: ['grantorTaxId', 'thirdPartyGrantorTaxId'],
        },
        {
            id: 'tp_start',
            label: t('b2b_faenas.field_contract_start'),
            current: formatIsoToChileanDate(prevTp?.startDate) || '',
            suggested: rawTp.startDate
                ? formatIsoToChileanDate(String(rawTp.startDate)) || String(rawTp.startDate)
                : null,
            keys: ['startDate', 'thirdPartyStartDate'],
        },
        {
            id: 'tp_end',
            label: t('b2b_faenas.field_contract_end'),
            current: prevTp?.isIndefinite
                ? t('b2b_faenas.field_indefinite')
                : formatIsoToChileanDate(prevTp?.endDate) || '',
            suggested:
                rawTp.isIndefinite === true
                    ? t('b2b_faenas.field_indefinite')
                    : rawTp.endDate
                      ? formatIsoToChileanDate(String(rawTp.endDate)) || String(rawTp.endDate)
                      : null,
            keys: ['endDate', 'thirdPartyEndDate', 'isIndefinite'],
        },
        {
            id: 'tp_notary',
            label: t('b2b_faenas.field_notary_ref'),
            current: prevTp?.notaryOrRegistryRef || '',
            suggested: rawTp.notaryOrRegistryRef,
            keys: ['notaryOrRegistryRef', 'repertorioNumber', 'notarizationDate'],
        },
        {
            id: 'tp_hipotecas',
            label: t('b2b_faenas.field_hipotecas'),
            current:
                typeof prevTp?.hipotecasInscribed === 'boolean'
                    ? prevTp.hipotecasInscribed
                        ? t('b2b_faenas.hipoteca_inscribed')
                        : t('b2b_faenas.hipoteca_not_inscribed')
                    : '',
            suggested:
                typeof rawTp.hipotecasInscribed === 'boolean'
                    ? rawTp.hipotecasInscribed
                        ? t('b2b_faenas.hipoteca_inscribed')
                        : t('b2b_faenas.hipoteca_not_inscribed')
                    : null,
            keys: ['hipotecasInscribed'],
        },
        {
            id: 'tp_enami',
            label: t('b2b_faenas.field_enami_faculty'),
            current:
                typeof prevTp?.hasCommercialFacultyEnami === 'boolean'
                    ? prevTp.hasCommercialFacultyEnami
                        ? t('b2b_faenas.yes_label')
                        : t('b2b_faenas.no_label')
                    : '',
            suggested:
                typeof rawTp.hasCommercialFacultyEnami === 'boolean'
                    ? rawTp.hasCommercialFacultyEnami
                        ? t('b2b_faenas.yes_label')
                        : t('b2b_faenas.no_label')
                    : null,
            keys: ['hasCommercialFacultyEnami'],
        },
        {
            id: 'tp_payer',
            label: t('b2b_faenas.field_patent_payer_party'),
            current: prevTp?.patentPayerParty
                ? t(`b2b_faenas.patent_payer_${prevTp.patentPayerParty}`)
                : '',
            suggested: rawTp.patentPayerParty
                ? t(`b2b_faenas.patent_payer_${rawTp.patentPayerParty}`)
                : null,
            keys: ['patentPayerParty'],
        },
    ]);
}

export function appendInstrumentDiffPairs(params: {
    t: TFunction;
    rawSern: Record<string, any>;
    rawDigest: Record<string, any>;
    project: MiningProjectProfile;
    effectiveTenure: MiningTenure | null;
    pushStructuredPairs: PushStructuredPairsFn;
}): void {
    const { t, rawSern, rawDigest, project, effectiveTenure, pushStructuredPairs } = params;
    const prevSern = project.sernageomin;
    const prevDig = project.instrumentDigest;
    const unitHa = t('b2b_faenas.unit_ha', 'ha');
    const unitTMonth = t('b2b_faenas.unit_t_month', 't/mes');

    const prevMinerals =
        Array.isArray(prevDig?.mineralTargets) && prevDig.mineralTargets.length > 0
            ? prevDig.mineralTargets.join(', ')
            : (project.mineralTargets || []).join(', ');
    const nextMineralsArr = Array.isArray(rawDigest.mineralTargets)
        ? rawDigest.mineralTargets
        : Array.isArray(rawSern.mineralTargets)
          ? rawSern.mineralTargets
          : null;
    const nextMinerals =
        nextMineralsArr && nextMineralsArr.length > 0 ? nextMineralsArr.join(', ') : null;

    const prevClosureType =
        prevSern?.closurePlanType && prevSern.closurePlanType !== 'PENDING'
            ? t(`b2b_faenas.closure_${prevSern.closurePlanType}`, prevSern.closurePlanType)
            : prevDig?.closurePlanType && prevDig.closurePlanType !== 'PENDING'
              ? t(`b2b_faenas.closure_${prevDig.closurePlanType}`, prevDig.closurePlanType)
              : '';
    const nextClosureTypeRaw = rawSern.closurePlanType || rawDigest.closurePlanType;
    const nextClosureType =
        nextClosureTypeRaw && nextClosureTypeRaw !== 'PENDING'
            ? t(`b2b_faenas.closure_${nextClosureTypeRaw}`, String(nextClosureTypeRaw))
            : null;

    const prevSurfaceVal =
        typeof prevDig?.surfaceHa === 'number'
            ? prevDig.surfaceHa
            : typeof effectiveTenure?.surfaceHa === 'number'
              ? effectiveTenure.surfaceHa
              : null;
    const nextSurfaceVal = rawDigest.surfaceHa ?? rawSern.surfaceHa;

    pushStructuredPairs('sernageomin', [
        {
            id: 'inst_res_num',
            label: t('b2b_faenas.field_res_number'),
            current: prevSern?.resolutionNumber || prevDig?.resolutionNumber || '',
            suggested: rawSern.resolutionNumber || rawDigest.resolutionNumber,
            keys: ['resolutionNumber'],
        },
        {
            id: 'inst_res_date',
            label: t('b2b_faenas.field_res_date'),
            current: formatIsoToChileanDate(prevSern?.resolutionDate || prevDig?.resolutionDate) || '',
            suggested:
                rawSern.resolutionDate || rawDigest.resolutionDate
                    ? formatIsoToChileanDate(
                          String(rawSern.resolutionDate || rawDigest.resolutionDate)
                      ) || String(rawSern.resolutionDate || rawDigest.resolutionDate)
                    : null,
            keys: ['resolutionDate'],
        },
        {
            id: 'inst_expiry',
            label: t('b2b_faenas.field_permit_expiry'),
            current: formatIsoToChileanDate(prevSern?.expiryDate || prevDig?.expiryDate) || '',
            suggested:
                rawSern.expiryDate || rawDigest.expiryDate
                    ? formatIsoToChileanDate(String(rawSern.expiryDate || rawDigest.expiryDate)) ||
                      String(rawSern.expiryDate || rawDigest.expiryDate)
                    : null,
            keys: ['expiryDate'],
        },
        {
            id: 'inst_tpm',
            label: t('b2b_faenas.field_tpm'),
            current:
                typeof prevSern?.authorizedMonthlyTpm === 'number'
                    ? `${formatLocalizedNumber(prevSern.authorizedMonthlyTpm)} ${unitTMonth}`
                    : '',
            suggested:
                typeof (rawSern.authorizedMonthlyTpm ?? rawDigest.authorizedMonthlyTpm) === 'number'
                    ? `${formatLocalizedNumber(Number(rawSern.authorizedMonthlyTpm ?? rawDigest.authorizedMonthlyTpm))} ${unitTMonth}`
                    : null,
            keys: ['authorizedMonthlyTpm'],
        },
        {
            id: 'inst_useful_life',
            label: t('b2b_faenas.field_useful_life'),
            current:
                typeof prevDig?.usefulLifeYears === 'number'
                    ? formatLocalizedNumber(prevDig.usefulLifeYears)
                    : '',
            suggested:
                typeof rawDigest.usefulLifeYears === 'number'
                    ? formatLocalizedNumber(rawDigest.usefulLifeYears)
                    : null,
            keys: ['usefulLifeYears'],
        },
        {
            id: 'inst_rol',
            label: t('b2b_faenas.tenure_rol'),
            current: prevDig?.rolNacionalMinero || effectiveTenure?.rolNacionalMinero || '',
            suggested: rawDigest.rolNacionalMinero || rawSern.rolNacionalMinero,
            keys: ['rolNacionalMinero'],
        },
        {
            id: 'inst_concessions_covered',
            label: t('b2b_faenas.field_concessions_covered', 'Concesiones Cubiertas'),
            current: formatConcessionsCoveredSummary(prevDig?.concessionsCovered, unitHa) || '',
            suggested: formatConcessionsCoveredSummary(
                rawDigest.concessionsCovered ?? rawSern.concessionsCovered,
                unitHa
            ),
            keys: ['concessionsCovered'],
        },
        {
            id: 'inst_surface_ha',
            label: t('b2b_faenas.tenure_surface'),
            current:
                prevSurfaceVal !== null ? `${formatLocalizedNumber(prevSurfaceVal)} ${unitHa}` : '',
            suggested:
                typeof nextSurfaceVal === 'number' && Number.isFinite(nextSurfaceVal)
                    ? `${formatLocalizedNumber(nextSurfaceVal)} ${unitHa}`
                    : null,
            keys: ['surfaceHa'],
        },
        {
            id: 'inst_mineral_targets',
            label: t('b2b_faenas.field_mineral'),
            current: prevMinerals,
            suggested: nextMinerals,
            keys: ['mineralTargets'],
        },
        {
            id: 'inst_extraction_method',
            label: t('b2b_faenas.field_extraction_method'),
            current: prevDig?.extractionMethod || '',
            suggested: rawDigest.extractionMethod || rawSern.extractionMethod || null,
            keys: ['extractionMethod'],
        },
        {
            id: 'inst_art21_notice',
            label: t('b2b_faenas.field_art21_notice', 'Aviso Art. 21'),
            current:
                formatIsoToChileanDate(prevSern?.art21NoticeDate || prevDig?.art21NoticeDate) || '',
            suggested:
                rawSern.art21NoticeDate || rawDigest.art21NoticeDate
                    ? formatIsoToChileanDate(
                          String(rawSern.art21NoticeDate || rawDigest.art21NoticeDate)
                      ) || String(rawSern.art21NoticeDate || rawDigest.art21NoticeDate)
                    : null,
            keys: ['art21NoticeDate'],
        },
        {
            id: 'inst_closure_type',
            label: t('b2b_faenas.field_closure_plan'),
            current: prevClosureType,
            suggested: nextClosureType,
            keys: ['closurePlanType'],
        },
        {
            id: 'inst_closure_res',
            label: t('b2b_faenas.field_closure_plan_resolution'),
            current: prevSern?.closurePlanResolution || prevDig?.closurePlanResolution || '',
            suggested: rawSern.closurePlanResolution || rawDigest.closurePlanResolution,
            keys: ['closurePlanResolution'],
        },
        {
            id: 'inst_closure_date',
            label: t('b2b_faenas.field_closure_plan_date'),
            current:
                formatIsoToChileanDate(
                    prevSern?.closurePlanResolutionDate || prevDig?.closurePlanResolutionDate
                ) || '',
            suggested:
                rawSern.closurePlanResolutionDate || rawDigest.closurePlanResolutionDate
                    ? formatIsoToChileanDate(
                          String(
                              rawSern.closurePlanResolutionDate ||
                                  rawDigest.closurePlanResolutionDate
                          )
                      ) ||
                      String(
                          rawSern.closurePlanResolutionDate || rawDigest.closurePlanResolutionDate
                      )
                    : null,
            keys: ['closurePlanResolutionDate'],
        },
        {
            id: 'inst_closure_expiry',
            label: t('b2b_faenas.field_closure_plan_expiry'),
            current:
                formatIsoToChileanDate(
                    prevSern?.closurePlanExpiryDate || prevDig?.closurePlanExpiryDate
                ) || '',
            suggested:
                rawSern.closurePlanExpiryDate || rawDigest.closurePlanExpiryDate
                    ? formatIsoToChileanDate(
                          String(
                              rawSern.closurePlanExpiryDate || rawDigest.closurePlanExpiryDate
                          )
                      ) ||
                      String(rawSern.closurePlanExpiryDate || rawDigest.closurePlanExpiryDate)
                    : null,
            keys: ['closurePlanExpiryDate', 'closurePlanUsefulLifeYears'],
        },
        {
            id: 'inst_rca',
            label: t('b2b_faenas.field_rca_sea'),
            current: prevSern?.rcaNumber || prevDig?.rcaNumber || '',
            suggested: rawSern.rcaNumber || rawDigest.rcaNumber,
            keys: ['rcaNumber'],
        },
        {
            id: 'inst_amendments',
            label: t('b2b_faenas.field_amendment', 'Modificación'),
            current:
                formatAmendmentsSummary(
                    prevSern?.amendments || prevDig?.amendments,
                    t,
                    unitTMonth
                ) || '',
            suggested: formatAmendmentsSummary(
                rawSern.amendments || rawDigest.amendments,
                t,
                unitTMonth
            ),
            keys: ['amendments'],
        },
        {
            id: 'inst_extensions',
            label: t('b2b_faenas.field_extension', 'Prórroga'),
            current: formatExtensionsSummary(prevSern?.extensions || prevDig?.extensions, t) || '',
            suggested: formatExtensionsSummary(rawSern.extensions || rawDigest.extensions, t),
            keys: ['extensions'],
        },
    ]);
}

export function appendEnamiDiffPairs(params: {
    t: TFunction;
    rawE: Record<string, any>;
    project: MiningProjectProfile;
    pushStructuredPairs: PushStructuredPairsFn;
}): void {
    const { t, rawE, project, pushStructuredPairs } = params;
    const prevE = project.enamiPadron;
    const unitTmsMonth = t('b2b_faenas.unit_tms_month', 'TMS/mes');
    pushStructuredPairs('enamiPadron', [
        {
            id: 'enami_field_0',
            label: t('b2b_faenas.enami_padron_number'),
            current: prevE?.padronNumber || '',
            suggested: rawE.padronNumber ? String(rawE.padronNumber) : null,
            keys: ['padronNumber'],
        },
        {
            id: 'enami_field_1',
            label: t('b2b_faenas.enami_validity'),
            current: formatIsoToChileanDate(prevE?.expiryDate) || '',
            suggested: rawE.expiryDate
                ? formatIsoToChileanDate(rawE.expiryDate) || rawE.expiryDate
                : null,
            keys: ['expiryDate'],
        },
        {
            id: 'enami_field_2',
            label: t('b2b_faenas.enami_monthly_quota'),
            current:
                typeof prevE?.authorizedMonthlyTms === 'number'
                    ? `${formatLocalizedNumber(prevE.authorizedMonthlyTms)} ${unitTmsMonth}`
                    : '',
            suggested:
                typeof rawE.authorizedMonthlyTms === 'number'
                    ? `${formatLocalizedNumber(rawE.authorizedMonthlyTms)} ${unitTmsMonth}`
                    : null,
            keys: ['authorizedMonthlyTms'],
        },
        {
            id: 'enami_field_3',
            label: t('b2b_faenas.enami_modality'),
            current: prevE?.modality && prevE.modality !== 'NONE' ? prevE.modality : '',
            suggested: rawE.modality && rawE.modality !== 'NONE' ? rawE.modality : null,
            keys: ['modality'],
        },
        {
            id: 'enami_field_4',
            label: t('b2b_faenas.enami_plants'),
            current: prevE?.enabledPlants?.join(', ') || '',
            suggested:
                Array.isArray(rawE.enabledPlants) && rawE.enabledPlants.length > 0
                    ? rawE.enabledPlants.join(', ')
                    : null,
            keys: ['enabledPlants'],
        },
        {
            id: 'enami_field_5',
            label: t('b2b_faenas.enami_minerals'),
            current: prevE?.authorizedMinerals?.join(', ') || '',
            suggested:
                Array.isArray(rawE.authorizedMinerals) && rawE.authorizedMinerals.length > 0
                    ? rawE.authorizedMinerals.join(', ')
                    : null,
            keys: ['authorizedMinerals'],
        },
    ]);
}

export function isEnamiUploadKind(
    kind: ContextualUploadKind
): kind is 'ENAMI_PADRON' | 'ENAMI_CONTRACT' | 'ENAMI_CERTIFICATE' | 'ENAMI_ANEXO' {
    return (
        kind === 'ENAMI_PADRON' ||
        kind === 'ENAMI_CONTRACT' ||
        kind === 'ENAMI_CERTIFICATE' ||
        kind === 'ENAMI_ANEXO'
    );
}

export function isOfftakeUploadKind(
    kind: ContextualUploadKind
): kind is 'PRIVATE_BUYER_CONTRACT' | 'MAQUILA_AGREEMENT' {
    return kind === 'PRIVATE_BUYER_CONTRACT' || kind === 'MAQUILA_AGREEMENT';
}
