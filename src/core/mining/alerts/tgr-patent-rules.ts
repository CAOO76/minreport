import type { DynamicFactSeverity } from '../../../contracts/mining-projects.contracts';
import { parseChileanDateToIso } from '../ChileanLegalDateParser';
import {
    formatChileanDateDdMmYyyy,
    formatDateIso,
    normalizeMiningText,
    parseDateUtcMs,
} from './alert-helpers';
import { DAY_MS, type EvaluatedComplianceAlert, type TgrPatentTaxPeriodEvaluation } from './types';

export function extractStringFact(facts: unknown, keywords: string[]): string {
    if (!Array.isArray(facts)) return '';
    for (const f of facts) {
        if (!f || typeof f !== 'object') continue;
        const rec = f as Record<string, any>;
        const label = normalizeMiningText(`${rec.section || ''} ${rec.label || ''}`);
        if (keywords.some((kw) => label.includes(kw))) {
            const val = String(rec.editedValue ?? rec.value ?? '').trim();
            if (val) return val;
        }
    }
    return '';
}

export function parsePositiveNumericHint(raw: unknown): number {
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0;
    const s = String(raw || '').trim();
    if (!s) return 0;
    const match = s.match(/(\d{1,3}(?:\.\d{3})+|\d+)(?:[.,](\d+))?/);
    if (!match) return 0;
    const intPart = match[1].replace(/\./g, '');
    const decPart = match[2] ? `.${match[2]}` : '';
    const n = Number(`${intPart}${decPart}`);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

export function deriveTenureCertPaidYear(t: Record<string, any>): number {
    let year = Math.max(
        Number(t.patenteTgrPaidYear || 0),
        Number(t.tgrPatentLatestPaidYear || 0)
    );
    if (Array.isArray(t.tgrPatentPaidYears)) {
        for (const y of t.tgrPatentPaidYears) {
            const yr = Number(y || 0);
            if (yr > year) year = yr;
        }
    }
    const periodEndMs = parseDateUtcMs(t.tgrPatentPeriodEndDate);
    if (periodEndMs !== null) {
        const endD = new Date(periodEndMs);
        const endYr = endD.getUTCFullYear();
        const endMo = endD.getUTCMonth() + 1;
        const derivedPeriodYear = endMo <= 2 ? endYr - 1 : endYr;
        if (derivedPeriodYear > year) year = derivedPeriodYear;
    } else {
        const paymentMs = parseDateUtcMs(t.tgrPatentPaymentDate);
        if (paymentMs !== null) {
            const payD = new Date(paymentMs);
            const payYr = payD.getUTCFullYear();
            const payMo = payD.getUTCMonth() + 1;
            const derivedPayYear = payMo >= 3 ? payYr : payYr - 1;
            if (derivedPayYear > year) year = derivedPayYear;
        }
    }
    return year;
}

export function deriveTenureReceiptPaidYear(t: Record<string, any>): number {
    const explicitYear = Number(t.tgrReceiptPaidYear || 0);
    if (Number.isFinite(explicitYear) && explicitYear > 0) return Math.floor(explicitYear);
    const dueMs = parseDateUtcMs(t.tgrReceiptDueDate);
    if (dueMs !== null) {
        const dueD = new Date(dueMs);
        const dueYr = dueD.getUTCFullYear();
        const dueMo = dueD.getUTCMonth() + 1;
        return dueMo >= 3 ? dueYr : dueYr - 1;
    }
    const payMs = parseDateUtcMs(t.tgrReceiptPaymentDate);
    if (payMs !== null) {
        const payD = new Date(payMs);
        const payYr = payD.getUTCFullYear();
        const payMo = payD.getUTCMonth() + 1;
        return payMo >= 3 ? payYr : payYr - 1;
    }
    return 0;
}

/**
 * Regla tributaria chilena de Patente Minera TGR (Código de Minería Art. 142-149 + Leyes 21.420/21.649):
 * - Marzo..Diciembre año Y: período tributario exigible Y, vence Y-03-31, cobertura hasta (Y+1)-02-28/29.
 * - Enero..Febrero año Y: período pagado (Y-1) sigue legalmente vigente hasta fin de febrero de Y.
 */
export function evaluateTgrPatentTaxPeriod(
    nowMs: number,
    latestPaidYear: number
): TgrPatentTaxPeriodEvaluation {
    const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const d = new Date(safeNowMs);
    const Y = d.getUTCFullYear();
    const M = d.getUTCMonth() + 1; // 1..12
    const D = d.getUTCDate();
    const todayUtcMs = Date.UTC(Y, d.getUTCMonth(), D);
    const paidYear = Number.isFinite(latestPaidYear) ? Math.floor(latestPaidYear) : 0;

    if (M >= 3) {
        const requiredYear = Y;
        const march31Ms = Date.UTC(Y, 2, 31);
        const dueDateIso = `${Y}-03-31`;
        const coverageEndIso = formatDateIso(Date.UTC(Y + 1, 2, 0));
        const daysRemaining = Math.floor((march31Ms - todayUtcMs) / DAY_MS);

        if (paidYear >= Y) {
            return {
                status: 'VALID',
                requiredYear,
                currentYear: Y,
                dueDateIso,
                coverageEndIso,
                daysRemaining,
            };
        }
        if (todayUtcMs > march31Ms) {
            return {
                status: 'OVERDUE',
                requiredYear,
                currentYear: Y,
                dueDateIso,
                coverageEndIso,
                daysRemaining,
            };
        }
        return {
            status: 'DUE_MARCH',
            requiredYear,
            currentYear: Y,
            dueDateIso,
            coverageEndIso,
            daysRemaining,
        };
    }

    const requiredYear = Y - 1;
    const coverageEndIso = formatDateIso(Date.UTC(Y, 2, 0));
    if (paidYear < Y - 1) {
        const prevMarch31Ms = Date.UTC(Y - 1, 2, 31);
        return {
            status: 'OVERDUE',
            requiredYear,
            currentYear: Y,
            dueDateIso: `${Y - 1}-03-31`,
            coverageEndIso,
            daysRemaining: Math.floor((prevMarch31Ms - todayUtcMs) / DAY_MS),
        };
    }

    const march31Ms = Date.UTC(Y, 2, 31);
    return {
        status: 'VALID',
        requiredYear,
        currentYear: Y,
        dueDateIso: `${Y}-03-31`,
        coverageEndIso,
        daysRemaining: Math.floor((march31Ms - todayUtcMs) / DAY_MS),
    };
}


export function evaluateTgrScopeAlerts(params: {
    pushAlert: (alert: EvaluatedComplianceAlert) => void;
    pidKey: string;
    scopeKey: string | null;
    scopeLabel: string;
    tenantId: string;
    projectId: string;
    sourceRef: string;
    sourceEntityId?: string;
    nowMs: number;
    todayUtcMs: number;
    currentYear: number;
    currentMonth: number;
    currentDay: number;
    hasTgrDoc: boolean;
    paidYear: number;
    explicitOverdue: boolean;
    rebajadaRequestedYear: number;
    surfaceHa: number;
    hasRol: boolean;
    skipRolMissing: boolean;
}): void {
    const {
        pushAlert,
        pidKey,
        scopeKey,
        scopeLabel,
        tenantId,
        projectId,
        sourceRef,
        sourceEntityId,
        nowMs,
        todayUtcMs,
        currentYear,
        currentMonth,
        currentDay,
        hasTgrDoc,
        paidYear,
        explicitOverdue,
        rebajadaRequestedYear,
        surfaceHa,
        hasRol,
        skipRolMissing,
    } = params;
    const prefix = scopeKey ? `${pidKey}_${scopeKey}` : pidKey;
    const suffix = scopeLabel ? ` (${scopeLabel})` : '';
    const entityFields = sourceEntityId ? { sourceEntityId } : {};

    if (!hasTgrDoc && !(paidYear > 0)) {
        const msg = `Patente Minera TGR no cargada${suffix}: riesgo patrimonial y rescate de Rol Nacional Minero pendiente (no bloquea operación).`;
        pushAlert({
            alertId: `${prefix}_tgr_patent_missing`,
            tenantId,
            projectId,
            category: 'TGR_PATENT',
            ruleCode: 'TGR_PATENT_MISSING',
            severity: 'CRITICAL',
            blocking: false,
            remediationTab: 'PATENTE',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef,
            ...entityFields,
        });
        return;
    }

    const tgrEval = evaluateTgrPatentTaxPeriod(nowMs, paidYear);
    const isOverdue = (paidYear > 0 && tgrEval.status === 'OVERDUE') || explicitOverdue;

    if (isOverdue) {
        const overdueYear = paidYear > 0 ? tgrEval.requiredYear : currentYear;
        const dueIso = paidYear > 0 ? tgrEval.dueDateIso : `${currentYear}-03-31`;
        const daysRem =
            paidYear > 0
                ? tgrEval.daysRemaining
                : Math.floor((Date.UTC(currentYear, 2, 31) - todayUtcMs) / DAY_MS);
        const msg = `Patente Minera TGR vencida${suffix} (período ${overdueYear}, vencimiento ${formatChileanDateDdMmYyyy(dueIso)}): recargo 100% Art. 149 y riesgo de remate judicial Art. 146; conserva Dominio Vigente.`;
        pushAlert({
            alertId: `${prefix}_tgr_${overdueYear}_overdue`,
            tenantId,
            projectId,
            category: 'TGR_PATENT',
            ruleCode: 'TGR_PATENT_OVERDUE',
            severity: 'CRITICAL',
            blocking: false,
            remediationTab: 'PATENTE',
            title: msg,
            summary: msg,
            dueDate: dueIso,
            daysRemaining: daysRem,
            status: 'OPEN',
            sourceRef,
            ...entityFields,
        });
    } else if (paidYear > 0 && paidYear < currentYear) {
        const march31Ms = Date.UTC(currentYear, 2, 31);
        const tgrDaysRemaining = Math.floor((march31Ms - todayUtcMs) / DAY_MS);
        const eligibleSmallMining = surfaceHa === 0 || surfaceHa <= 500;

        if (
            currentMonth === 1 &&
            currentDay >= 15 &&
            eligibleSmallMining &&
            rebajadaRequestedYear < currentYear
        ) {
            const rebajaDueIso = `${currentYear}-03-01`;
            const msg = `Postulación Patente Minera Rebajada TGR (0,1 UTM/ha)${suffix} vence el ${formatChileanDateDdMmYyyy(rebajaDueIso)}.`;
            pushAlert({
                alertId: `${prefix}_tgr_${currentYear}_rebaja_jan15`,
                tenantId,
                projectId,
                category: 'TGR_PATENT',
                ruleCode: 'TGR_PATENT_REBAJADA_DUE',
                severity: 'ATTENTION',
                blocking: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: rebajaDueIso,
                daysRemaining: Math.floor((Date.UTC(currentYear, 2, 1) - todayUtcMs) / DAY_MS),
                status: 'OPEN',
                sourceRef,
                ...entityFields,
            });
        } else if (
            currentMonth === 2 &&
            currentDay >= 15 &&
            eligibleSmallMining &&
            rebajadaRequestedYear < currentYear
        ) {
            const rebajaDueIso = `${currentYear}-03-01`;
            const msg = `Cierre inminente nómina Patente Minera Rebajada TGR${suffix} (${formatChileanDateDdMmYyyy(rebajaDueIso)}).`;
            pushAlert({
                alertId: `${prefix}_tgr_${currentYear}_rebaja_feb15`,
                tenantId,
                projectId,
                category: 'TGR_PATENT',
                ruleCode: 'TGR_PATENT_REBAJADA_CRITICAL',
                severity: 'CRITICAL',
                blocking: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: rebajaDueIso,
                daysRemaining: Math.floor((Date.UTC(currentYear, 2, 1) - todayUtcMs) / DAY_MS),
                status: 'OPEN',
                sourceRef,
                ...entityFields,
            });
        }

        if (tgrDaysRemaining >= 0 && tgrDaysRemaining <= 45) {
            const severity: DynamicFactSeverity = tgrDaysRemaining <= 15 ? 'CRITICAL' : 'ATTENTION';
            const ruleCode = tgrDaysRemaining <= 15 ? 'TGR_PATENT_DUE_15D' : 'TGR_PATENT_DUE_45D';
            const dueIso = `${currentYear}-03-31`;
            const msg = `Pago Patente Minera TGR${suffix} vence el ${formatChileanDateDdMmYyyy(dueIso)} (restan ${tgrDaysRemaining} días).`;
            pushAlert({
                alertId: `${prefix}_tgr_${currentYear}_due`,
                tenantId,
                projectId,
                category: 'TGR_PATENT',
                ruleCode,
                severity,
                blocking: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: dueIso,
                daysRemaining: tgrDaysRemaining,
                status: 'OPEN',
                sourceRef,
                ...entityFields,
            });
        }
    }

    if (hasTgrDoc && !hasRol && !skipRolMissing) {
        const msg = `Rol Nacional Minero (SERNAGEOMIN) no registrado${suffix} tras carga de Patente TGR.`;
        pushAlert({
            alertId: `${prefix}_rol_nacional_minero_missing`,
            tenantId,
            projectId,
            category: 'TGR_PATENT',
            ruleCode: 'ROL_NACIONAL_MINERO_MISSING',
            severity: 'ATTENTION',
            blocking: false,
            remediationTab: 'PATENTE',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef,
            ...entityFields,
        });
    }
}

