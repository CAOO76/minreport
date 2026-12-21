import {
    computeEffectiveLegalExpiryDate,
    type BuyersSummary,
    type DynamicCrossCheckFlag,
    type EnamiSummary,
    type OfftakeSummary,
} from '../../../contracts/mining-projects.contracts';
import { parseChileanDateToIso } from '../ChileanLegalDateParser';
import { evaluateOfftakeCrossCheckFlags } from '../pillars/offtake-crosscheck';
import { stripAccentsUpper } from '../pillars/shared';
import { cleanPositiveNumber, cleanString, normalizeRolValue } from './normalizers';
import type {
    ConsolidatedPureInput,
    NormalizedPillarRecord,
    SetProvenanceFn,
} from './types';

export interface CommercialConsolidationInput {
    projectId: string;
    tenantId: string;
    projectData: Record<string, any>;
    existingTenure: Record<string, any>;
    projectPatch: Record<string, any>;
    tenurePatch: Record<string, any>;
    tenures: ConsolidatedPureInput['tenures'];
    offtakeDigests: ConsolidatedPureInput['offtakeDigests'];
    mergedSern: Record<string, any>;
    effectiveLegalExpiryDate: string | null;
    p5Clarification?: NormalizedPillarRecord;
    p6Enami?: NormalizedPillarRecord;
    p6EnamiRecords: NormalizedPillarRecord[];
    p7Compradores?: NormalizedPillarRecord;
    p7BuyerRecords: NormalizedPillarRecord[];
    rolByPillar: Record<string, string>;
    surfaceByPillar: Record<string, number>;
    ownerByPillar: Record<string, string>;
    nowMs: number;
    setProv: SetProvenanceFn;
}

export interface CommercialConsolidationOutput {
    enamiSummary: EnamiSummary;
    buyersSummary: BuyersSummary;
    offtakeSummary: OfftakeSummary;
    offtakeCrossCheckFlags: DynamicCrossCheckFlag[];
    mergedTenuresForCrossCheck: Record<string, any>[];
}

export function consolidateCommercialAndOfftake(
    input: CommercialConsolidationInput
): CommercialConsolidationOutput {
    const {
        projectData,
        existingTenure,
        projectPatch,
        tenurePatch,
        tenures,
        mergedSern,
        effectiveLegalExpiryDate,
        p5Clarification,
        p6Enami,
        p6EnamiRecords,
        p7Compradores,
        p7BuyerRecords,
        rolByPillar,
        surfaceByPillar,
        ownerByPillar,
        nowMs,
        setProv,
    } = input;

    // ── 9b. P5_CLARIFICATION, P6_ENAMI, P7_COMPRADORES y `offtakeDigests` ──
    const p5ClarBlock = (p5Clarification?.raw?.clarificationDocument &&
    typeof p5Clarification.raw.clarificationDocument === 'object'
        ? p5Clarification.raw.clarificationDocument
        : p5Clarification?.raw || null) as Record<string, any> | null;

    if (p5Clarification) {
        setProv('clarification.latest', 'P5_CLARIFICATION', p5Clarification.casSha256);
        const p5VerifiedExpiry = parseChileanDateToIso(p5ClarBlock?.verifiedEffectiveExpiryDate);
        const p5VerifiedHolder = cleanString(p5ClarBlock?.verifiedGrantorOrHolderName);
        const p5VerifiedRol = normalizeRolValue(p5ClarBlock?.rolNacionalMinero);
        const p5VerifiedSurface = cleanPositiveNumber(p5ClarBlock?.surfaceHa);
        if (p5VerifiedExpiry) {
            projectPatch.verifiedEffectiveExpiryDate = p5VerifiedExpiry;
            setProv('verifiedEffectiveExpiryDate', 'P5_CLARIFICATION', p5Clarification.casSha256);
        }
        if (p5VerifiedHolder) {
            ownerByPillar.P5_CLARIFICATION = p5VerifiedHolder;
            projectPatch.verifiedGrantorOrHolderName = p5VerifiedHolder;
            setProv('verifiedGrantorOrHolderName', 'P5_CLARIFICATION', p5Clarification.casSha256);
        }
        if (p5VerifiedRol) {
            rolByPillar.P5_CLARIFICATION = p5VerifiedRol;
            if (!tenurePatch.rolNacionalMinero && !cleanString(existingTenure.rolNacionalMinero)) {
                tenurePatch.rolNacionalMinero = p5VerifiedRol;
                projectPatch.rolNacionalMinero = p5VerifiedRol;
            }
            setProv('tenure.rolNacionalMinero', 'P5_CLARIFICATION', p5Clarification.casSha256);
        }
        if (p5VerifiedSurface !== null) {
            surfaceByPillar.P5_CLARIFICATION = p5VerifiedSurface;
            if (!tenurePatch.surfaceHa && !cleanPositiveNumber(existingTenure.surfaceHa)) {
                tenurePatch.surfaceHa = p5VerifiedSurface;
                projectPatch.totalSurfaceHa = p5VerifiedSurface;
            }
            setProv('tenure.surfaceHa', 'P5_CLARIFICATION', p5Clarification.casSha256);
        }
    }

    const existingEnamiPadron =
        projectData.enamiPadron && typeof projectData.enamiPadron === 'object'
            ? (projectData.enamiPadron as Record<string, any>)
            : null;

    const p6StructuredEnami =
        p6Enami?.structured?.enamiPadron && typeof p6Enami.structured.enamiPadron === 'object'
            ? (p6Enami.structured.enamiPadron as Record<string, any>)
            : null;

    if (p6Enami || p6StructuredEnami) {
        const mergedEnamiPadron: Record<string, any> = {
            ...(existingEnamiPadron || {}),
            ...(p6StructuredEnami || {}),
            enrolled:
                p6StructuredEnami?.enrolled ??
                existingEnamiPadron?.enrolled ??
                Boolean(p6StructuredEnami?.padronNumber || existingEnamiPadron?.padronNumber),
            ...(p6Enami?.casSha256 && !p6StructuredEnami?.padronCasSha256
                ? { padronCasSha256: p6Enami.casSha256 }
                : {}),
        };
        if (
            Array.isArray(existingEnamiPadron?.documents) ||
            Array.isArray(p6StructuredEnami?.documents)
        ) {
            const seenDocSha = new Set<string>();
            const mergedDocs: any[] = [];
            for (const doc of [
                ...(Array.isArray(existingEnamiPadron?.documents) ? existingEnamiPadron!.documents : []),
                ...(Array.isArray(p6StructuredEnami?.documents) ? p6StructuredEnami!.documents : []),
            ]) {
                const key = String(doc?.casSha256 || doc?.category || '');
                if (!key || seenDocSha.has(key)) continue;
                seenDocSha.add(key);
                mergedDocs.push(doc);
            }
            mergedEnamiPadron.documents = mergedDocs;
        }
        projectPatch.enamiPadron = mergedEnamiPadron;
        setProv('enamiPadron', 'P6_ENAMI', p6Enami?.casSha256 || null);
    }
    if (p7Compradores) {
        setProv('buyers.latest', 'P7_OFFTAKE', p7Compradores.casSha256);
    }

    const isEnamiDigestDoc = (doc: Record<string, any>): boolean => {
        const cat = stripAccentsUpper(doc.documentCategory);
        return cat.startsWith('ENAMI_');
    };

    const extractDigestMonthlyTmsSafe = (d: Record<string, any>): number | null => {
        for (const cand of [
            d.monthlyVolumeLimitTms,
            d.authorizedMonthlyTms,
            d.monthlyTms,
            d.committedMonthlyTms,
        ]) {
            const n = typeof cand === 'number' ? cand : Number(cand);
            if (Number.isFinite(n) && n > 0) return n;
        }
        if (Array.isArray(d.criticalFacts)) {
            for (const f of d.criticalFacts) {
                if (!f || typeof f !== 'object') continue;
                const label = stripAccentsUpper(f.label);
                const unit = stripAccentsUpper(f.unit);
                if (/\b(CUPO|TONELAJE|VOLUMEN|TMS\/MES|TMH\/MES|MENSUAL)\b/.test(label) || /\bTMS\b/.test(unit)) {
                    const m = String(f.editedValue ?? f.value ?? '').replace(/\./g, '').replace(',', '.').match(/(\d+(?:\.\d+)?)/);
                    if (m) {
                        const n = Number(m[1]);
                        if (Number.isFinite(n) && n > 0) return n;
                    }
                }
            }
        }
        return null;
    };

    const extractDigestExpiryIsoSafe = (d: Record<string, any>): string | null => {
        const candidates: string[] = [];
        for (const cand of [
            d.effectiveTo,
            d.contractEndDate,
            d.expiryDate,
            d.endDate,
            d.enamiExpiryDate,
            d.effectiveDates?.endsAt,
        ]) {
            const iso = parseChileanDateToIso(cand);
            if (iso) candidates.push(iso);
        }
        if (Array.isArray(d.expiryByConcession)) {
            for (const entry of d.expiryByConcession) {
                const iso = parseChileanDateToIso(entry?.expiryDate);
                if (iso) candidates.push(iso);
            }
        }
        if (Array.isArray(d.extractedDeadlines)) {
            for (const dl of d.extractedDeadlines) {
                const text = stripAccentsUpper(`${dl?.label || ''} ${dl?.consequence || ''}`);
                if (/(VENCIM|EXPIR|TERMIN|FIN\s+DE\s+CONTRATO)/.test(text)) {
                    const iso = parseChileanDateToIso(dl?.dueDate);
                    if (iso) candidates.push(iso);
                }
            }
        }
        if (candidates.length === 0) return null;
        // Tomar el mínimo (más restrictivo) entre todas las fechas de vencimiento detectadas
        let earliest = candidates[0];
        for (let i = 1; i < candidates.length; i++) {
            if (candidates[i] < earliest) earliest = candidates[i];
        }
        return earliest;
    };

    const todayIsoUtc = new Date(nowMs).toISOString().slice(0, 10);
    const todayUtcMs = Date.parse(`${todayIsoUtc}T00:00:00.000Z`);

    const offtakeDigestsList = Array.isArray(input.offtakeDigests) ? input.offtakeDigests : [];
    const seenEnamiBuyers = new Set<string>();
    const enamiBuyers: string[] = [];
    const seenEnamiPlants = new Set<string>();
    const enamiPlants: string[] = [];
    let enamiActiveCount = 0;
    let enamiMonthlyTmsTotal = 0;
    let enamiHasTms = false;
    let enamiEarliestExpiry: string | null = null;

    const seenPrivateBuyers = new Set<string>();
    const privateBuyers: string[] = [];
    let privateActiveCount = 0;
    let privateMonthlyTmsTotal = 0;
    let privateHasTms = false;
    let privateEarliestExpiry: string | null = null;

    const allBuyers: string[] = [];
    const seenAllBuyers = new Set<string>();

    const allCandidateCommercialEntries: Array<{ data: Record<string, any>; isEnami: boolean }> = [];
    for (const item of offtakeDigestsList) {
        const d = item.data || {};
        allCandidateCommercialEntries.push({ data: d, isEnami: isEnamiDigestDoc(d) });
    }

    // Incorporar evidencia P6/P7 si aún no está reflejada en `offtakeDigests` por CAS SHA-256
    const digestShaSet = new Set(
        offtakeDigestsList.map((d) => cleanString(d.data?.casSha256).toLowerCase()).filter(Boolean)
    );
    for (const rec of p6EnamiRecords) {
        if (rec.casSha256 && digestShaSet.has(rec.casSha256.toLowerCase())) continue;
        allCandidateCommercialEntries.push({
            data: {
                ...(rec.raw || {}),
                ...(rec.structured?.enamiPadron || {}),
                documentCategory: rec.raw?.documentCategory || 'ENAMI_PADRON',
                buyerEntityName: rec.raw?.buyerEntityName || 'ENAMI',
            },
            isEnami: true,
        });
    }
    for (const rec of p7BuyerRecords) {
        if (rec.casSha256 && digestShaSet.has(rec.casSha256.toLowerCase())) continue;
        allCandidateCommercialEntries.push({
            data: {
                ...(rec.raw || {}),
                documentCategory: rec.raw?.documentCategory || 'PRIVATE_BUYER_CONTRACT',
            },
            isEnami: false,
        });
    }

    const pushUniqueString = (target: string[], seen: Set<string>, raw: unknown, max = 30) => {
        const val = cleanString(raw);
        if (!val) return;
        const norm = stripAccentsUpper(val);
        if (!norm || seen.has(norm) || target.length >= max) return;
        seen.add(norm);
        target.push(val.slice(0, 160));
    };

    for (const entry of allCandidateCommercialEntries) {
        const d = entry.data;
        const expiryIso = extractDigestExpiryIsoSafe(d);
        const expiryMs = expiryIso ? Date.parse(`${expiryIso}T00:00:00.000Z`) : null;
        if (expiryMs !== null && Number.isFinite(expiryMs) && expiryMs < todayUtcMs) {
            continue;
        }
        const monthlyTms = extractDigestMonthlyTmsSafe(d);
        const buyerName = cleanString(d.buyerEntityName) || (entry.isEnami ? 'ENAMI' : '');
        pushUniqueString(allBuyers, seenAllBuyers, buyerName);

        if (entry.isEnami) {
            enamiActiveCount += 1;
            pushUniqueString(enamiBuyers, seenEnamiBuyers, buyerName);
            if (Array.isArray(d.enabledPlants)) {
                for (const pl of d.enabledPlants) pushUniqueString(enamiPlants, seenEnamiPlants, pl, 30);
            }
            if (Array.isArray(d.enamiEnabledPlants)) {
                for (const pl of d.enamiEnabledPlants) pushUniqueString(enamiPlants, seenEnamiPlants, pl, 30);
            }
            if (expiryIso) {
                enamiEarliestExpiry = computeEffectiveLegalExpiryDate(enamiEarliestExpiry, expiryIso);
            }
            if (monthlyTms !== null && monthlyTms > 0) {
                enamiHasTms = true;
                enamiMonthlyTmsTotal += monthlyTms;
            }
        } else {
            privateActiveCount += 1;
            pushUniqueString(privateBuyers, seenPrivateBuyers, buyerName);
            if (expiryIso) {
                privateEarliestExpiry = computeEffectiveLegalExpiryDate(privateEarliestExpiry, expiryIso);
            }
            if (monthlyTms !== null && monthlyTms > 0) {
                privateHasTms = true;
                privateMonthlyTmsTotal += monthlyTms;
            }
        }
    }

    // Incorporar padrón ENAMI maestro en `projectData.enamiPadron` si aún no está contabilizado
    const padronSource = p6StructuredEnami || existingEnamiPadron;
    if (padronSource) {
        if (Array.isArray(padronSource.enabledPlants)) {
            for (const pl of padronSource.enabledPlants) {
                pushUniqueString(enamiPlants, seenEnamiPlants, pl, 30);
            }
        }
        if (enamiActiveCount === 0 && padronSource.enrolled === true) {
            const pExp = parseChileanDateToIso(padronSource.expiryDate ?? padronSource.effectiveTo);
            const pExpMs = pExp ? Date.parse(`${pExp}T00:00:00.000Z`) : null;
            if (pExpMs === null || pExpMs >= todayUtcMs) {
                enamiActiveCount = 1;
                pushUniqueString(enamiBuyers, seenEnamiBuyers, 'ENAMI');
                pushUniqueString(allBuyers, seenAllBuyers, 'ENAMI');
                if (pExp) {
                    enamiEarliestExpiry = computeEffectiveLegalExpiryDate(enamiEarliestExpiry, pExp);
                }
                const pTms = cleanPositiveNumber(padronSource.authorizedMonthlyTms);
                if (pTms !== null) {
                    enamiHasTms = true;
                    enamiMonthlyTmsTotal += pTms;
                }
            }
        }
    }

    const enamiSummary: EnamiSummary = {
        activeContractCount: enamiActiveCount,
        totalMonthlyTms: enamiHasTms ? Number(enamiMonthlyTmsTotal.toFixed(3)) : null,
        earliestExpiryDate: enamiEarliestExpiry,
        buyers: enamiBuyers,
        enabledPlants: enamiPlants,
    };

    const buyersSummary: BuyersSummary = {
        activeContractCount: privateActiveCount,
        totalMonthlyTms: privateHasTms ? Number(privateMonthlyTmsTotal.toFixed(3)) : null,
        earliestExpiryDate: privateEarliestExpiry,
        buyers: privateBuyers,
    };

    const combinedMonthlyTms =
        (enamiSummary.totalMonthlyTms ?? 0) + (buyersSummary.totalMonthlyTms ?? 0);
    const offtakeSummary: OfftakeSummary = {
        activeContractCount: enamiSummary.activeContractCount + buyersSummary.activeContractCount,
        buyers: allBuyers,
        totalMonthlyTms: enamiHasTms || privateHasTms ? Number(combinedMonthlyTms.toFixed(3)) : null,
        earliestExpiryDate: computeEffectiveLegalExpiryDate(
            enamiSummary.earliestExpiryDate,
            buyersSummary.earliestExpiryDate
        ),
    };

    projectPatch.enamiSummary = enamiSummary;
    projectPatch.buyersSummary = buyersSummary;
    projectPatch.offtakeSummary = offtakeSummary;

    // Ejecutar cruces deterministas P8 (cupo ENAMI/COMPRADORES vs SERNAGEOMIN, vigencia arriendo P3 vs ENAMI/contratos)
    const consolidatedProjectForCrossCheck = {
        ...projectData,
        ...projectPatch,
        projectId: input.projectId,
        tenantId: input.tenantId,
        sernageomin: mergedSern,
        effectiveLegalExpiryDate: effectiveLegalExpiryDate ?? projectData.effectiveLegalExpiryDate ?? null,
    };
    const mergedTenuresForCrossCheck = tenures.map((t, idx) =>
        idx === 0 ? { ...t.data, ...tenurePatch } : t.data
    );
    if (mergedTenuresForCrossCheck.length === 0 && Object.keys(tenurePatch).length > 0) {
        mergedTenuresForCrossCheck.push(tenurePatch);
    }

    const offtakeCrossCheckFlags: DynamicCrossCheckFlag[] = [];
    const seenCrossCodes = new Set<string>();
    const appendUniqueCrossFlag = (flag: DynamicCrossCheckFlag) => {
        if (!seenCrossCodes.has(flag.flagCode)) {
            seenCrossCodes.add(flag.flagCode);
            offtakeCrossCheckFlags.push(flag);
        }
    };

    if (enamiSummary.activeContractCount > 0 || buyersSummary.activeContractCount > 0) {
        const evaluatedFlags = evaluateOfftakeCrossCheckFlags({
            project: consolidatedProjectForCrossCheck as any,
            existingTenures: mergedTenuresForCrossCheck as any,
            contractEndDate: offtakeSummary.earliestExpiryDate,
            monthlyVolumeLimitTms: offtakeSummary.totalMonthlyTms,
        });
        for (const fl of evaluatedFlags) {
            appendUniqueCrossFlag(fl);
        }
        // También verificar específicamente si algún contrato/padrón individual supera el vencimiento legal P3/SERNAGEOMIN
        for (const entry of allCandidateCommercialEntries) {
            const singleExpiry = extractDigestExpiryIsoSafe(entry.data);
            const singleTms = extractDigestMonthlyTmsSafe(entry.data);
            if (!singleExpiry && !singleTms) continue;
            const singleFlags = evaluateOfftakeCrossCheckFlags({
                project: consolidatedProjectForCrossCheck as any,
                existingTenures: mergedTenuresForCrossCheck as any,
                contractEndDate: singleExpiry,
                monthlyVolumeLimitTms: singleTms,
                extractedDeadlines: Array.isArray(entry.data.extractedDeadlines)
                    ? entry.data.extractedDeadlines
                    : undefined,
            });
            for (const fl of singleFlags) {
                appendUniqueCrossFlag(fl);
            }
        }
    }

    projectPatch.offtakeCrossCheckFlags = offtakeCrossCheckFlags;


    return {
        enamiSummary,
        buyersSummary,
        offtakeSummary,
        offtakeCrossCheckFlags,
        mergedTenuresForCrossCheck,
    };
}
