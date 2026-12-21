import type { TFunction } from 'i18next';
import type { HitlComparisonDiffItem } from '../../../common/HitlDiffList';
import type {
    b2bProjectsService,
    CommitHitlDocumentExtendedPayload,
} from '../../../../services/b2bProjectsService';
import type {
    DynamicContractDigest,
    DynamicContractFact,
    DynamicExtractedDeadline,
    MiningDocumentCategory,
    MiningProjectProfile,
    MiningTenure,
} from '../../../../contracts/mining-projects.contracts';
import type { TgrUploadSlotHint } from '../FaenaPatenteTab';
import {
    formatIsoToChileanDate,
    isPrivateEconomicFact,
    resolveTgrDocumentSubtype,
} from '../faenasFormTypes';
import {
    appendCdvDiffPairs,
    appendEnamiDiffPairs,
    appendInstrumentDiffPairs,
    appendTgrDiffPairs,
    appendThirdPartyDiffPairs,
    createStructuredPairsPusher,
    isEnamiUploadKind,
    isOfftakeUploadKind,
    type StructuredPatchFieldMap,
} from './faenaDocDiffBuilders';
import type { ContextualUploadKind } from './shellTypes';

export interface ContextualDocumentReviewResult {
    diffItems: HitlComparisonDiffItem[];
    actionTitle: string;
    basePayloadForOtp: Omit<
        CommitHitlDocumentExtendedPayload,
        'confirmationKeyword' | 'stepUpProof'
    >;
    buildFilteredCommitPayload: (
        approvedMap: Record<string, boolean>
    ) => Omit<CommitHitlDocumentExtendedPayload, 'confirmationKeyword' | 'stepUpProof'>;
}

export function buildContextualDocumentReview(params: {
    t: TFunction;
    kind: ContextualUploadKind;
    selectedProjectId: string;
    accountId: string;
    project: MiningProjectProfile;
    effectiveTenure: MiningTenure | null;
    slotHint?: TgrUploadSlotHint;
    accessTier: 'CONTRACTUAL_PRIVATE' | 'PROJECT_SCOPED';
    uploaded: {
        sha256: string;
        filename: string;
        originalBytes: number;
        optimizedBytes: number;
        savingsPct: number;
    };
    ext: Awaited<ReturnType<typeof b2bProjectsService.extractProjectDocument>>;
    extractedMediaList: NonNullable<
        Awaited<ReturnType<typeof b2bProjectsService.extractProjectDocument>>['extractedMedia']
    >;
}): ContextualDocumentReviewResult {
    const {
        t,
        kind,
        selectedProjectId,
        accountId,
        project,
        effectiveTenure,
        slotHint,
        accessTier,
        uploaded,
        ext,
        extractedMediaList,
    } = params;

    const isEnamiKind = isEnamiUploadKind(kind);
    const isOfftakeKind = isOfftakeUploadKind(kind);

    const rawCandidateFacts: DynamicContractFact[] = [
        ...(ext.instrumentDigest?.criticalFacts ||
            ext.criticalFacts ||
            ext.digest?.criticalFacts ||
            ext.additionalFacts ||
            []),
    ];
    const publicFacts: DynamicContractFact[] = rawCandidateFacts.filter(
        (f) => !isPrivateEconomicFact(f)
    );
    const privateEconFacts: DynamicContractFact[] = [
        ...(ext.privateEconomicFacts || []),
        ...rawCandidateFacts.filter((f) => isPrivateEconomicFact(f)),
    ];
    const deadlines: DynamicExtractedDeadline[] =
        ext.instrumentDigest?.extractedDeadlines ||
        ext.extractedDeadlines ||
        ext.digest?.extractedDeadlines ||
        [];

    const diffItems: HitlComparisonDiffItem[] = [];
    const structuredPatchFieldMap: StructuredPatchFieldMap = new Map();
    const pushStructuredPairs = createStructuredPairsPusher(diffItems, structuredPatchFieldMap);

    if (kind === 'CDV' && ext.structuredProposal?.tenure) {
        appendCdvDiffPairs({
            t,
            rawT: ext.structuredProposal.tenure as Record<string, any>,
            effectiveTenure,
            project,
            pushStructuredPairs,
        });
    }

    const effectiveTgrSubtype: TgrUploadSlotHint | undefined =
        kind === 'PATENTE_TGR'
            ? slotHint ||
              (ext.structuredProposal?.tgrPatent
                  ? resolveTgrDocumentSubtype(ext.structuredProposal.tgrPatent)
                  : 'CERTIFICADO_PAGO')
            : undefined;

    if (kind === 'PATENTE_TGR' && ext.structuredProposal?.tgrPatent) {
        appendTgrDiffPairs({
            t,
            rawP: ext.structuredProposal.tgrPatent as Record<string, any>,
            effectiveTenure,
            effectiveTgrSubtype,
            pushStructuredPairs,
        });
    }

    if (kind === 'CONTRATO_TERCERO' && ext.structuredProposal?.thirdPartyContract) {
        appendThirdPartyDiffPairs({
            t,
            rawTp: ext.structuredProposal.thirdPartyContract as Record<string, any>,
            effectiveTenure,
            pushStructuredPairs,
        });
    }

    const rawSern = (ext.structuredProposal?.sernageomin || {}) as Record<string, any>;
    const rawDigest = (ext.instrumentDigest || {}) as Record<string, any>;
    if (kind === 'INSTRUMENTO') {
        appendInstrumentDiffPairs({
            t,
            rawSern,
            rawDigest,
            project,
            effectiveTenure,
            pushStructuredPairs,
        });
    }

    if (isEnamiKind && ext.structuredProposal?.enamiPadron) {
        appendEnamiDiffPairs({
            t,
            rawE: ext.structuredProposal.enamiPadron as Record<string, any>,
            project,
            pushStructuredPairs,
        });
    }

    const publicFactKeys: string[] = [];
    publicFacts.forEach((f, idx) => {
        const k = f.factId || `fact_${idx}`;
        publicFactKeys.push(k);
        diffItems.push({
            id: k,
            field: `${f.section} · ${f.label}`,
            current: '',
            suggested: `${f.value}${f.unit ? ` ${f.unit}` : ''}`,
            sourcePage: f.sourcePage,
            severity: f.severity,
        });
    });

    const privateFactKeys: string[] = [];
    privateEconFacts.forEach((f, idx) => {
        const k = `priv_${f.factId || idx}`;
        privateFactKeys.push(k);
        diffItems.push({
            id: k,
            field: `${f.section} · ${f.label}`,
            current: '',
            suggested: `${f.value}${f.unit ? ` ${f.unit}` : ''}`,
            sourcePage: f.sourcePage,
            severity: f.severity,
        });
    });

    const deadlineKeys: string[] = [];
    deadlines.forEach((d, idx) => {
        const k = d.deadlineId || `dl_${idx}`;
        deadlineKeys.push(k);
        diffItems.push({
            id: k,
            field: `${t('b2b_digest.deadline_prefix')} · ${d.label}`,
            current: '',
            suggested: `${formatIsoToChileanDate(d.dueDate) || d.dueDate.slice(0, 10)} (${d.consequence})`,
            sourcePage: d.sourcePage,
            severity: 'ATTENTION',
        });
    });

    const resolveFinalInstrumentDocCategory = (): MiningDocumentCategory => {
        if (ext.instrumentDigest?.instrumentCategory === 'PEC') {
            return 'RES_SERNAGEOMIN_PM';
        }
        if (ext.instrumentDigest?.instrumentCategory === 'DECLARACION_MINERA') {
            return 'RES_SERNAGEOMIN_DM';
        }
        if (rawSern.regulatoryStage === 'DECLARACION_MINERA') {
            return 'RES_SERNAGEOMIN_DM';
        }
        if (
            rawSern.regulatoryStage === 'PROYECTO_MINERO_PEQUENA' ||
            rawSern.regulatoryStage === 'REGIMEN_GENERAL_MEDIANA'
        ) {
            return 'RES_SERNAGEOMIN_PM';
        }
        if (ext.documentCategory === 'RES_SERNAGEOMIN_DM') {
            return 'RES_SERNAGEOMIN_DM';
        }
        if (ext.documentCategory === 'RES_SERNAGEOMIN_PM') {
            return 'RES_SERNAGEOMIN_PM';
        }
        return 'RES_SERNAGEOMIN_PM';
    };

    const documentCategory: MiningDocumentCategory =
        isEnamiUploadKind(kind) || isOfftakeUploadKind(kind)
            ? kind
            : kind === 'CDV'
              ? 'CDV'
              : kind === 'PATENTE_TGR'
                ? 'PATENTE_TGR'
                : kind === 'CONTRATO_TERCERO'
                  ? 'CONTRATO_TERCERO'
                  : resolveFinalInstrumentDocCategory();

    const normalizedTgrPatch =
        kind === 'PATENTE_TGR' && ext.structuredProposal?.tgrPatent
            ? {
                  tgrPatent: {
                      ...ext.structuredProposal.tgrPatent,
                      documentSubtype: effectiveTgrSubtype,
                  },
              }
            : {};

    const mergedClosureSernageomin =
        kind === 'INSTRUMENTO'
            ? {
                  ...rawSern,
                  ...(rawDigest.closurePlanResolution && !rawSern.closurePlanResolution
                      ? { closurePlanResolution: rawDigest.closurePlanResolution }
                      : {}),
                  ...(rawDigest.closurePlanResolutionDate && !rawSern.closurePlanResolutionDate
                      ? { closurePlanResolutionDate: rawDigest.closurePlanResolutionDate }
                      : {}),
                  ...(rawDigest.closurePlanExpiryDate && !rawSern.closurePlanExpiryDate
                      ? { closurePlanExpiryDate: rawDigest.closurePlanExpiryDate }
                      : {}),
                  ...(rawDigest.closurePlanUsefulLifeYears && !rawSern.closurePlanUsefulLifeYears
                      ? { closurePlanUsefulLifeYears: rawDigest.closurePlanUsefulLifeYears }
                      : {}),
                  ...(rawDigest.closurePlanType && !rawSern.closurePlanType
                      ? { closurePlanType: rawDigest.closurePlanType }
                      : {}),
              }
            : ext.structuredProposal?.sernageomin;

    const mergedInstrumentDigest = ext.instrumentDigest
        ? {
              ...ext.instrumentDigest,
              ...(extractedMediaList.length > 0 ? { extractedMedia: extractedMediaList } : {}),
              ...(mergedClosureSernageomin?.closurePlanResolution &&
              !ext.instrumentDigest.closurePlanResolution
                  ? { closurePlanResolution: mergedClosureSernageomin.closurePlanResolution }
                  : {}),
              ...(mergedClosureSernageomin?.closurePlanResolutionDate &&
              !ext.instrumentDigest.closurePlanResolutionDate
                  ? {
                        closurePlanResolutionDate:
                            mergedClosureSernageomin.closurePlanResolutionDate,
                    }
                  : {}),
              ...(mergedClosureSernageomin?.closurePlanExpiryDate &&
              !ext.instrumentDigest.closurePlanExpiryDate
                  ? { closurePlanExpiryDate: mergedClosureSernageomin.closurePlanExpiryDate }
                  : {}),
              ...(mergedClosureSernageomin?.closurePlanUsefulLifeYears &&
              !ext.instrumentDigest.closurePlanUsefulLifeYears
                  ? {
                        closurePlanUsefulLifeYears:
                            mergedClosureSernageomin.closurePlanUsefulLifeYears,
                    }
                  : {}),
          }
        : undefined;

    const baseStructuredPatch: Record<string, any> = {
        ...(ext.structuredProposal || {}),
        ...normalizedTgrPatch,
        ...(mergedClosureSernageomin ? { sernageomin: mergedClosureSernageomin } : {}),
        ...(mergedInstrumentDigest ? { instrumentDigest: mergedInstrumentDigest } : {}),
        ...(ext.locationHints ? { locationHints: ext.locationHints } : {}),
        ...(extractedMediaList.length > 0 ? { extractedMedia: extractedMediaList } : {}),
        ...(effectiveTenure?.tenureId
            ? { tenureId: effectiveTenure.tenureId, targetTenureId: effectiveTenure.tenureId }
            : {}),
    };

    const buildFilteredCommitPayload = (
        approvedMap: Record<string, boolean>
    ): Omit<CommitHitlDocumentExtendedPayload, 'confirmationKeyword' | 'stepUpProof'> => {
        const finalFacts = publicFacts.filter(
            (_, idx) => approvedMap[publicFactKeys[idx]] !== false
        );
        const finalPrivateFacts = privateEconFacts.filter(
            (_, idx) => approvedMap[privateFactKeys[idx]] !== false
        );
        const finalDeadlines = deadlines.filter(
            (_, idx) => approvedMap[deadlineKeys[idx]] !== false
        );

        const clonedPatch: Record<string, any> = {
            ...baseStructuredPatch,
            ...(baseStructuredPatch.tenure ? { tenure: { ...baseStructuredPatch.tenure } } : {}),
            ...(baseStructuredPatch.tgrPatent
                ? { tgrPatent: { ...baseStructuredPatch.tgrPatent } }
                : {}),
            ...(baseStructuredPatch.enamiPadron
                ? { enamiPadron: { ...baseStructuredPatch.enamiPadron } }
                : {}),
            ...(baseStructuredPatch.thirdPartyContract
                ? { thirdPartyContract: { ...baseStructuredPatch.thirdPartyContract } }
                : {}),
            ...(baseStructuredPatch.sernageomin
                ? { sernageomin: { ...baseStructuredPatch.sernageomin } }
                : {}),
            ...(baseStructuredPatch.instrumentDigest
                ? { instrumentDigest: { ...baseStructuredPatch.instrumentDigest } }
                : {}),
        };

        structuredPatchFieldMap.forEach((mapping, diffId) => {
            if (approvedMap[diffId] === false) {
                const bucket = clonedPatch[mapping.scope];
                if (bucket && typeof bucket === 'object') {
                    mapping.keys.forEach((k) => {
                        delete bucket[k];
                    });
                }
                if (mapping.scope === 'sernageomin' && clonedPatch.instrumentDigest) {
                    mapping.keys.forEach((k) => {
                        delete clonedPatch.instrumentDigest[k];
                    });
                }
                if (mapping.scope === 'thirdPartyContract' && clonedPatch.tenure) {
                    mapping.keys.forEach((k) => {
                        delete clonedPatch.tenure[k];
                    });
                }
            }
        });

        if (finalPrivateFacts.length > 0) {
            clonedPatch.privateEconomicFacts = finalPrivateFacts;
        } else {
            delete clonedPatch.privateEconomicFacts;
        }

        let sanitizedDigest: DynamicContractDigest | undefined;
        if (ext.digest) {
            sanitizedDigest = {
                ...ext.digest,
                projectId: selectedProjectId,
                tenantId: accountId || project.tenantId,
                criticalFacts: finalFacts,
                extractedDeadlines: finalDeadlines,
                hitlConfirmed: false,
            };
        }

        return {
            documentCategory,
            ...(kind === 'PATENTE_TGR' && effectiveTgrSubtype
                ? { slotHint: effectiveTgrSubtype }
                : {}),
            accessTier,
            casSha256: uploaded.sha256,
            originalFilename: uploaded.filename,
            originalBytes: uploaded.originalBytes,
            optimizedBytes: uploaded.optimizedBytes,
            savingsPct: uploaded.savingsPct,
            ...(sanitizedDigest ? { digest: sanitizedDigest } : {}),
            approvedFacts: finalFacts,
            approvedDeadlines: finalDeadlines,
            approvedStructuredPatch: clonedPatch,
            ...(ext.locationHints ? { locationHints: ext.locationHints } : {}),
            ...(extractedMediaList.length > 0 ? { extractedMedia: extractedMediaList } : {}),
            ...(finalPrivateFacts.length > 0 ? { privateEconomicFacts: finalPrivateFacts } : {}),
            ...(ext.executiveSummary ? { executiveSummary: ext.executiveSummary } : {}),
        };
    };

    const actionTitle = isEnamiKind
        ? t('b2b_faenas.tab_enami')
        : isOfftakeKind
          ? t('b2b_faenas.tab_poderes_compra')
          : kind === 'CDV'
            ? t('b2b_faenas.btn_renew_cdv')
            : kind === 'PATENTE_TGR'
              ? t('b2b_faenas.btn_upload_tgr')
              : kind === 'CONTRATO_TERCERO'
                ? t('b2b_faenas.btn_upload_third_party')
                : t('b2b_faenas.btn_upload_instrument');

    return {
        diffItems,
        actionTitle,
        basePayloadForOtp: buildFilteredCommitPayload({}),
        buildFilteredCommitPayload,
    };
}
