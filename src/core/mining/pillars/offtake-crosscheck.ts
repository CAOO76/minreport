import { createHash } from 'crypto';
import {
    computeEffectiveLegalExpiryDate,
    type DynamicCrossCheckFlag,
    type DynamicExtractedDeadline,
    type MiningProjectProfile,
    type MiningTenure,
    type PillarFinding,
    type PillarFindingKind,
    type PillarFindingPillarId,
    type PillarFindingSource,
    type RemediationTab,
} from '../../../contracts/mining-projects.contracts';
import { normalizeIsoDateOrNull, parseDateMs } from './shared';

/**
 * Construye un `findingId` determinista SHA-256 (truncado a 40 hex con prefijo `f_`).
 */
export function buildDeterministicFindingId(
    pillarId: PillarFindingPillarId | string,
    ruleCode: string,
    field: string,
    sources: PillarFindingSource[] = []
): string {
    const sourceKey = sources
        .map((s) => `${s.pillarId}:${s.documentId || ''}:${s.casSha256 || ''}:${s.value ?? ''}`)
        .sort()
        .join(',');
    const digest = createHash('sha256')
        .update(`${pillarId}|${ruleCode}|${field}|${sourceKey}`)
        .digest('hex')
        .slice(0, 32);
    return `f_${digest}`;
}

function resolveOfftakeRuleMeta(
    flagCode: string,
    defaultPillarId: PillarFindingPillarId
): {
    kind: PillarFindingKind;
    field: string;
    remediationTab: RemediationTab;
    blockingOperation: boolean;
} {
    const code = String(flagCode || '').trim().toUpperCase();
    switch (code) {
        case 'PROJECT_IN_DESIGN_NO_EXPLOITATION':
            return {
                kind: 'REGULATORY_LIMIT',
                field: 'regulatoryStage',
                remediationTab: 'INSTRUMENTO',
                blockingOperation: true,
            };
        case 'PROJECT_TITLE_EXPIRED':
            return {
                kind: 'EXPIRY',
                field: 'operationalStatus',
                remediationTab: 'DOMINIO',
                blockingOperation: true,
            };
        case 'EXPLORATION_CONCESSION_NO_EXPLOITATION':
            return {
                kind: 'REGULATORY_LIMIT',
                field: 'concessionType',
                remediationTab: 'DOMINIO',
                blockingOperation: true,
            };
        case 'OFFTAKE_EXCEEDS_LEASE_OR_PERMIT_EXPIRY':
            return {
                kind: 'CONFLICT_CROSS_PILLAR',
                field: 'contractEndDate',
                remediationTab: defaultPillarId === 'P6_ENAMI' ? 'ENAMI' : 'PODERES_COMPRA',
                blockingOperation: false,
            };
        case 'OFFTAKE_QUOTA_EXCEEDS_SERNAGEOMIN_TPM':
            return {
                kind: 'REGULATORY_LIMIT',
                field: 'monthlyVolumeLimitTms',
                remediationTab: defaultPillarId === 'P6_ENAMI' ? 'ENAMI' : 'PODERES_COMPRA',
                blockingOperation: false,
            };
        default:
            return {
                kind: 'WARNING',
                field: 'offtake',
                remediationTab: defaultPillarId === 'P6_ENAMI' ? 'ENAMI' : 'PODERES_COMPRA',
                blockingOperation: false,
            };
    }
}

/**
 * Convierte `DynamicCrossCheckFlag[]` generados por cruces comerciales (P6, P7, P8)
 * en `PillarFinding[]` deterministas persistibles.
 */
export function offtakeFlagsToPillarFindings(
    flags: DynamicCrossCheckFlag[],
    opts: {
        pillarId?: PillarFindingPillarId;
        documentId?: string;
        casSha256?: string;
        remediationTab?: RemediationTab;
    } = {}
): PillarFinding[] {
    const pillarId: PillarFindingPillarId = opts.pillarId || 'P8_GLOBAL';
    const seen = new Set<string>();
    const findings: PillarFinding[] = [];

    for (const flag of flags) {
        const meta = resolveOfftakeRuleMeta(flag.flagCode, pillarId);
        const sources: PillarFindingSource[] = [
            {
                pillarId,
                ...(opts.documentId ? { documentId: opts.documentId } : {}),
                ...(opts.casSha256 ? { casSha256: opts.casSha256 } : {}),
                ...(flag.relatedEntity ? { value: flag.relatedEntity } : {}),
                ...(typeof flag.sourcePage === 'number' ? { sourcePage: flag.sourcePage } : {}),
            },
        ];
        const findingId = buildDeterministicFindingId(pillarId, flag.flagCode, meta.field, sources);
        if (seen.has(findingId)) continue;
        seen.add(findingId);

        findings.push({
            findingId,
            kind: meta.kind,
            severity: flag.severity,
            ruleCode: flag.flagCode,
            pillarId,
            field: meta.field,
            sources,
            sourcePage: typeof flag.sourcePage === 'number' ? flag.sourcePage : null,
            remediationTab: opts.remediationTab || meta.remediationTab,
            blockingOperation: meta.blockingOperation,
            status: 'OPEN',
            title: String(flag.message || flag.flagCode).slice(0, 220),
        });
    }

    return findings;
}

/**
 * Evalúa coherencia cruzada determinista para poderes de compra / contratos ENAMI y privados
 * contra vigencia del arriendo/título minero y tope mensual autorizado SERNAGEOMIN.
 * Reutilizable desde P6, P7 y P8.
 */
export function evaluateOfftakeCrossCheckFlags(params: {
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
    contractEndDate?: string | null;
    monthlyVolumeLimitTms?: number | null;
    extractedDeadlines?: DynamicExtractedDeadline[];
    aiFlags?: DynamicCrossCheckFlag[];
    pillarId?: PillarFindingPillarId;
    remediationTab?: RemediationTab;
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

/**
 * Atajo para P6, P7 y P8 que retorna tanto los `flags` legacy como `findings` (`PillarFinding[]`).
 */
export function evaluateOfftakeCrossCheckFindings(params: {
    project?: Partial<MiningProjectProfile> | null;
    existingTenures?: Array<Partial<MiningTenure>>;
    contractEndDate?: string | null;
    monthlyVolumeLimitTms?: number | null;
    extractedDeadlines?: DynamicExtractedDeadline[];
    aiFlags?: DynamicCrossCheckFlag[];
    pillarId?: PillarFindingPillarId;
    documentId?: string;
    casSha256?: string;
    remediationTab?: RemediationTab;
}): {
    flags: DynamicCrossCheckFlag[];
    findings: PillarFinding[];
} {
    const flags = evaluateOfftakeCrossCheckFlags(params);
    const findings = offtakeFlagsToPillarFindings(flags, {
        pillarId: params.pillarId || 'P8_GLOBAL',
        documentId: params.documentId,
        casSha256: params.casSha256,
        remediationTab: params.remediationTab,
    });
    return { flags, findings };
}
