import {
    computeEffectiveLegalExpiryDate,
    type BuyersSummary,
    type EnamiSummary,
    type OfftakeSummary,
} from '../../../contracts/mining-projects.contracts';
import { parseChileanDateToIso, parseChileanDecimalNumber } from '../ChileanLegalDateParser';
import { normalizeMiningText, parseDateUtcMs } from './alert-helpers';
import { parsePositiveNumericHint } from './tgr-patent-rules';
import { DAY_MS } from './types';

const PRIVATE_ECONOMIC_FACT_TERMS = [
    'PRECIO',
    'TARIFA',
    'MAQUILA',
    'REGALIA',
    'NSR',
    'PENALIDAD',
    'DEDUCCION',
    'USD',
    'CLP',
    '$',
    '%',
    'LEY',
    'RECUPERACION',
    'HUMEDAD',
    'ANTICIPO',
    'MULTA',
    'GARANTIA',
];

const VOLUME_TMS_FACT_TERMS = [
    'CUPO',
    'VOLUMEN',
    'TONELAJE',
    'CUOTA',
    'TMS',
    'TMH',
    'TONELADAS',
    'CAPACIDAD MENSUAL',
    'ENTREGA MENSUAL',
];

const EXPIRY_DEADLINE_TERMS = [
    'TERMINO',
    'VENCIMIENTO',
    'VIGENCIA',
    'EXPIR',
    'PLAZO CONTRATO',
    'FIN CONTRATO',
    'FIN DE CONTRATO',
];

export function extractDigestMonthlyTms(digest: Record<string, any>): number | null {
    const directCandidates = [
        digest.monthlyVolumeLimitTms,
        digest.authorizedMonthlyTms,
        digest.monthlyTms,
        digest.committedMonthlyTms,
    ];
    for (const raw of directCandidates) {
        const parsed = parseChileanDecimalNumber(raw);
        if (parsed !== null && parsed >= 0) return parsed;
    }
    if (!Array.isArray(digest.criticalFacts)) return null;
    for (const rawFact of digest.criticalFacts) {
        if (!rawFact || typeof rawFact !== 'object') continue;
        const fact = rawFact as Record<string, any>;
        const meta = normalizeMiningText(`${fact.section || ''} ${fact.label || ''} ${fact.unit || ''}`);
        if (!meta) continue;
        if (PRIVATE_ECONOMIC_FACT_TERMS.some((term) => meta.includes(term))) continue;
        if (!VOLUME_TMS_FACT_TERMS.some((term) => meta.includes(term))) continue;
        const parsed = parsePositiveNumericHint(fact.editedValue ?? fact.value);
        if (parsed > 0) return parsed;
    }
    return null;
}

export function extractDigestExpiryIso(digest: Record<string, any>): string | null {
    const directCandidates = [
        digest.contractEndDate,
        digest.expiryDate,
        digest.endDate,
        digest.enamiExpiryDate,
    ];
    for (const raw of directCandidates) {
        const iso = parseChileanDateToIso(raw);
        if (iso) return iso;
    }
    if (Array.isArray(digest.extractedDeadlines)) {
        for (const rawDl of digest.extractedDeadlines) {
            if (!rawDl || typeof rawDl !== 'object') continue;
            const dl = rawDl as Record<string, any>;
            const dlText = normalizeMiningText(`${dl.label || ''} ${dl.consequence || ''}`);
            if (EXPIRY_DEADLINE_TERMS.some((term) => dlText.includes(term))) {
                const iso = parseChileanDateToIso(dl.dueDate);
                if (iso) return iso;
            }
        }
    }
    return null;
}

export function computeOfftakeSummaryAndTms(
    offtakeDigests: Array<{ id: string; data: Record<string, any> }>,
    todayUtcMs: number
): {
    offtakeSummary: OfftakeSummary;
    enamiSummary: EnamiSummary;
    buyersSummary: BuyersSummary;
    p6DigestTms: number;
    p7DigestTms: number;
} {
    const buyers: string[] = [];
    const seenBuyers = new Set<string>();
    const enamiBuyers: string[] = [];
    const seenEnamiBuyers = new Set<string>();
    const enamiPlants: string[] = [];
    const seenEnamiPlants = new Set<string>();
    const privateBuyers: string[] = [];
    const seenPrivateBuyers = new Set<string>();

    let activeContractCount = 0;
    let totalMonthlyTms = 0;
    let hasAnyTms = false;
    let earliestExpiryDate: string | null = null;

    let enamiActiveCount = 0;
    let p6DigestTms = 0;
    let hasEnamiTms = false;
    let enamiEarliestExpiryDate: string | null = null;

    let privateActiveCount = 0;
    let p7DigestTms = 0;
    let hasPrivateTms = false;
    let privateEarliestExpiryDate: string | null = null;

    const pushUnique = (list: string[], seen: Set<string>, raw: unknown) => {
        const val = String(raw || '').trim();
        if (!val) return;
        const norm = normalizeMiningText(val);
        if (norm && !seen.has(norm) && list.length < 30) {
            seen.add(norm);
            list.push(val.slice(0, 160));
        }
    };

    for (const item of offtakeDigests) {
        const d = item.data || {};
        const expiryIso = extractDigestExpiryIso(d);
        const expiryMs = expiryIso ? parseDateUtcMs(expiryIso) : null;
        if (expiryMs !== null && expiryMs < todayUtcMs) {
            continue;
        }
        activeContractCount += 1;

        const cat = String(d.documentCategory || '').trim().toUpperCase();
        const isEnami =
            cat === 'ENAMI_PADRON' ||
            cat === 'ENAMI_CONTRACT' ||
            cat === 'ENAMI_CERTIFICATE' ||
            cat === 'ENAMI_ANEXO';

        const buyerName = String(d.buyerEntityName || (isEnami ? 'ENAMI' : '')).trim();
        pushUnique(buyers, seenBuyers, buyerName);

        if (expiryIso) {
            earliestExpiryDate = computeEffectiveLegalExpiryDate(earliestExpiryDate, expiryIso);
        }

        const monthlyTms = extractDigestMonthlyTms(d);
        if (monthlyTms !== null && monthlyTms > 0) {
            hasAnyTms = true;
            totalMonthlyTms += monthlyTms;
        }

        if (isEnami) {
            enamiActiveCount += 1;
            pushUnique(enamiBuyers, seenEnamiBuyers, buyerName);
            if (Array.isArray(d.enabledPlants)) {
                for (const pl of d.enabledPlants) pushUnique(enamiPlants, seenEnamiPlants, pl);
            }
            if (Array.isArray(d.enamiEnabledPlants)) {
                for (const pl of d.enamiEnabledPlants) pushUnique(enamiPlants, seenEnamiPlants, pl);
            }
            if (expiryIso) {
                enamiEarliestExpiryDate = computeEffectiveLegalExpiryDate(
                    enamiEarliestExpiryDate,
                    expiryIso
                );
            }
            if (monthlyTms !== null && monthlyTms > 0) {
                hasEnamiTms = true;
                p6DigestTms += monthlyTms;
            }
        } else {
            privateActiveCount += 1;
            pushUnique(privateBuyers, seenPrivateBuyers, buyerName);
            if (expiryIso) {
                privateEarliestExpiryDate = computeEffectiveLegalExpiryDate(
                    privateEarliestExpiryDate,
                    expiryIso
                );
            }
            if (monthlyTms !== null && monthlyTms > 0) {
                hasPrivateTms = true;
                p7DigestTms += monthlyTms;
            }
        }
    }

    return {
        offtakeSummary: {
            activeContractCount,
            buyers,
            totalMonthlyTms: hasAnyTms ? Number(totalMonthlyTms.toFixed(3)) : null,
            earliestExpiryDate,
        },
        enamiSummary: {
            activeContractCount: enamiActiveCount,
            totalMonthlyTms: hasEnamiTms ? Number(p6DigestTms.toFixed(3)) : null,
            earliestExpiryDate: enamiEarliestExpiryDate,
            buyers: enamiBuyers,
            enabledPlants: enamiPlants,
        },
        buyersSummary: {
            activeContractCount: privateActiveCount,
            totalMonthlyTms: hasPrivateTms ? Number(p7DigestTms.toFixed(3)) : null,
            earliestExpiryDate: privateEarliestExpiryDate,
            buyers: privateBuyers,
        },
        p6DigestTms: Number(p6DigestTms.toFixed(3)),
        p7DigestTms: Number(p7DigestTms.toFixed(3)),
    };
}

