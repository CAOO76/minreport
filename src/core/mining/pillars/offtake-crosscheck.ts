import {
    computeEffectiveLegalExpiryDate,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type MiningProjectProfile,
    type MiningTenure,
} from '../../../contracts/mining-projects.contracts';
import { normalizeIsoDateOrNull, parseDateMs } from './shared';

/**
 * Evalúa coherencia cruzada determinista para poderes de compra / contratos ENAMI y privados
 * contra vigencia del arriendo/título minero y tope mensual autorizado SERNAGEOMIN.
 */
export function evaluateOfftakeCrossCheckFlags(params: {
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
    contractEndDate?: string | null;
    monthlyVolumeLimitTms?: number | null;
    extractedDeadlines?: DynamicExtractedDeadline[];
    aiFlags?: DynamicCrossCheckFlag[];
}): DynamicCrossCheckFlag[] {
    const flags: DynamicCrossCheckFlag[] = [...(params.aiFlags || [])];
    const seenCodes = new Set<string>(flags.map((f) => f.flagCode));
    const pushUnique = (flag: DynamicCrossCheckFlag) => {
        if (!seenCodes.has(flag.flagCode)) {
            seenCodes.add(flag.flagCode);
            flags.push(flag);
        }
    };

    const project = params.project;
    const tenures = params.existingTenures || [];

    if (project?.regulatoryStage === 'DESIGN_NO_EXPLOITATION') {
        pushUnique({
            flagCode: 'PROJECT_IN_DESIGN_NO_EXPLOITATION',
            severity: 'CRITICAL',
            message:
                'La faena se encuentra en estado DESIGN_NO_EXPLOITATION (sin resolución SERNAGEOMIN vigente para entrega comercial).',
            relatedEntity: project.projectId,
        });
    }

    if (project?.operationalStatus === 'TITLE_EXPIRED') {
        pushUnique({
            flagCode: 'PROJECT_TITLE_EXPIRED',
            severity: 'CRITICAL',
            message:
                'La faena figura en estado TITLE_EXPIRED: título habilitante o permiso SERNAGEOMIN vencido.',
            relatedEntity: project.projectId,
        });
    }

    if (tenures.some((t) => t.concessionType === 'EXPLORATION')) {
        pushUnique({
            flagCode: 'EXPLORATION_CONCESSION_NO_EXPLOITATION',
            severity: 'CRITICAL',
            message:
                'Existe al menos una concesión de EXPLORACIÓN (pedimento/manifestación) en la faena que no habilita explotación.',
            relatedEntity: project?.projectId,
        });
    }

    const leaseExpiryDates: string[] = [];
    for (const t of tenures) {
        if (t.thirdPartyContract?.endDate) {
            const iso = normalizeIsoDateOrNull(t.thirdPartyContract.endDate);
            if (iso) leaseExpiryDates.push(iso);
        }
        if (t.effectiveLegalExpiryDate) {
            const iso = normalizeIsoDateOrNull(t.effectiveLegalExpiryDate);
            if (iso) leaseExpiryDates.push(iso);
        }
    }
    if (project?.effectiveLegalExpiryDate) {
        const iso = normalizeIsoDateOrNull(project.effectiveLegalExpiryDate);
        if (iso) leaseExpiryDates.push(iso);
    }
    if (project?.sernageomin?.expiryDate) {
        const iso = normalizeIsoDateOrNull(project.sernageomin.expiryDate);
        if (iso) leaseExpiryDates.push(iso);
    }

    let earliestLegalExpiryIso: string | null = null;
    for (const iso of leaseExpiryDates) {
        earliestLegalExpiryIso = computeEffectiveLegalExpiryDate(earliestLegalExpiryIso, iso);
    }

    const candidateContractDates: Array<{ iso: string; sourcePage?: number }> = [];
    const directEnd = normalizeIsoDateOrNull(params.contractEndDate);
    if (directEnd) {
        candidateContractDates.push({ iso: directEnd });
    }
    for (const dl of params.extractedDeadlines || []) {
        const dlIso = normalizeIsoDateOrNull(dl.dueDate);
        if (dlIso) {
            candidateContractDates.push({ iso: dlIso, sourcePage: dl.sourcePage });
        }
    }

    const legalExpiryMs = parseDateMs(earliestLegalExpiryIso);
    if (legalExpiryMs !== null && candidateContractDates.length > 0) {
        for (const cand of candidateContractDates) {
            const candMs = parseDateMs(cand.iso);
            if (candMs !== null && candMs > legalExpiryMs) {
                pushUnique({
                    flagCode: 'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY',
                    severity: 'CRITICAL',
                    message: `La vigencia del contrato de compra/padrón (${cand.iso}) excede la expiración legal habilitante de la faena (${earliestLegalExpiryIso}).`,
                    relatedEntity: project?.projectId,
                    ...(cand.sourcePage ? { sourcePage: cand.sourcePage } : {}),
                });
                break;
            }
        }
    }

    const authorizedTpm = Number(project?.sernageomin?.authorizedMonthlyTpm ?? 0);
    const contractMonthlyTms = Number(params.monthlyVolumeLimitTms ?? 0);
    if (authorizedTpm > 0 && contractMonthlyTms > authorizedTpm) {
        pushUnique({
            flagCode: 'OFFTAKE_QUOTA_EXCEEDS_SERNAGEOMIN_TPM',
            severity: 'CRITICAL',
            message: `Cupo mensual del poder de compra (${contractMonthlyTms} TMS/mes) excede el tope autorizado SERNAGEOMIN de la faena (${authorizedTpm} tpm).`,
            relatedEntity: project?.projectId,
        });
    }

    return flags;
}
