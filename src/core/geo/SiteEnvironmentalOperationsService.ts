import crypto from 'node:crypto';
import { db } from '../../config/firebase';
import { env } from '../../config/env';
import { resolveGoogleMapsApiKey } from '../../config/secrets';
import {
    OperationalGateEvaluationSchema,
    SiteAirQualitySnapshotSchema,
    SiteDailyAuditRecordSchema,
    SiteDailyWeatherForecastSchema,
    SiteEnvironmentalOperationsSnapshotSchema,
    SiteHourlyWeatherPointSchema,
    SitePublicWeatherAlertSchema,
    SiteSeismicEventSchema,
    SiteWeatherSnapshotSchema,
    type OperationalGateEvaluation,
    type OperationalGateStatus,
    type SiteAirQualitySnapshot,
    type SiteDailyAuditRecord,
    type SiteDailyWeatherForecast,
    type SiteEnvironmentalOperationsSnapshot,
    type SiteGeologicalHazardProfile,
    type SiteHourlyWeatherPoint,
    type SitePublicWeatherAlert,
    type SiteSeismicEvent,
    type SiteSolarWindow,
    type SiteWeatherSnapshot,
} from '../../contracts/mining-projects.contracts';
import { wgs84ToUtm } from './wgs84UtmProjection';
import { haversineDistanceKm } from './chileReferenceDatasets';
import { computeSiteSolarWindow, getLocalDateIso } from './solarAstronomy';
import { evaluateSiteGeologicalHazards } from './chileGeologicalCatalog';

/**
 * MOTOR SOBERANO DE INTELIGENCIA AMBIENTAL, OPERACIONAL, SÍSMICA E HISTÓRICA
 * (Fases A + B + C — southamerica-west1, Ley N° 21.719 Zero-PII)
 *
 * - Jamás transmite RUT, razón social, nombres de faena ni contratos; solo `lat`/`lng` anónimos.
 * - Compuertas DS 132 / DS 594 / Ley N° 20.096 / ASME B30.5 (`CRANE_LIFT`, `BLASTING`, `FIELD_CREW`, `HAUL_ACCESS`).
 * - Redundancia sísmica CSN Chile + USGS FDSN con distancia hipocentral, MMI estimado y alerta post-sismo.
 * - Caja negra diaria encadenada con SHA-256 + backfill retroactivo Open-Meteo ERA5 + USGS.
 */

const ENV_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutos
export const ENV_CACHE_SCHEMA_VERSION = 2;
const SEISMIC_SEARCH_RADIUS_KM = 250;
const SEISMIC_DEDUP_TIME_MS = 90_000;
const SEISMIC_DEDUP_DIST_KM = 60;
const GENESIS_PREV_SHA256 = '0'.repeat(64);

export interface EnvironmentalSiteInput {
    projectId: string;
    tenantId: string;
    lat: number;
    lng: number;
    elevationM?: number | null;
    region?: string | null;
    commune?: string | null;
    forceRefresh?: boolean;
}

function isTestRuntime(): boolean {
    return env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test';
}

function toMetricWindKph(speedObj?: { value?: number; unit?: string } | null): number | null {
    const val = Number(speedObj?.value);
    if (!Number.isFinite(val) || val < 0) return null;
    const unit = String(speedObj?.unit || '').toUpperCase();
    const kph = unit === 'MILES_PER_HOUR' ? val * 1.60934 : unit === 'METERS_PER_SECOND' ? val * 3.6 : val;
    return Math.round(kph * 10) / 10;
}

function toRainMm(precipObj?: { quantity?: number; unit?: string } | null): number | null {
    const val = Number(precipObj?.quantity);
    if (!Number.isFinite(val) || val < 0) return null;
    const unit = String(precipObj?.unit || '').toUpperCase();
    const mm = unit === 'INCHES' ? val * 25.4 : unit === 'CENTIMETERS' ? val * 10 : val;
    return Math.round(mm * 10) / 10;
}

function toSnowCm(precipObj?: { quantity?: number; unit?: string } | null): number | null {
    const val = Number(precipObj?.quantity);
    if (!Number.isFinite(val) || val < 0) return null;
    const unit = String(precipObj?.unit || '').toUpperCase();
    // Google Days API reporta snowQpf equivalente agua en mm (~1 mm SWE ≈ 1 cm nieve en cordillera)
    const cm = unit === 'INCHES' ? val * 2.54 : val;
    return Math.round(cm * 10) / 10;
}

function evaluateSingleCraneGate(
    gustOrWindKph: number | null,
    thunderPct: number | null,
    hasStormCondition: boolean
): OperationalGateStatus {
    if (hasStormCondition || (thunderPct !== null && thunderPct >= 30)) {
        return 'NO_GO';
    }
    if (gustOrWindKph !== null) {
        if (gustOrWindKph >= 45) return 'NO_GO';
        if (gustOrWindKph >= 30) return 'ATTENTION';
    }
    return 'GO';
}

function evaluateSingleBlastingGate(
    gustOrWindKph: number | null,
    thunderPct: number | null,
    snowCm: number | null,
    rainMm: number | null,
    hasStormCondition: boolean
): OperationalGateStatus {
    if (
        hasStormCondition ||
        (thunderPct !== null && thunderPct >= 30) ||
        (gustOrWindKph !== null && gustOrWindKph >= 100) ||
        (snowCm !== null && snowCm > 0)
    ) {
        return 'NO_GO';
    }
    if ((gustOrWindKph !== null && gustOrWindKph >= 60) || (rainMm !== null && rainMm >= 5)) {
        return 'ATTENTION';
    }
    return 'GO';
}

function evaluateSingleFieldCrewGate(
    uvMax: number | null,
    tempMinC: number | null,
    tempMaxC: number | null,
    elevationM: number | null
): OperationalGateStatus {
    if ((uvMax !== null && uvMax >= 11) || (tempMinC !== null && tempMinC <= -10)) {
        return 'NO_GO';
    }
    if (
        (uvMax !== null && uvMax >= 8) ||
        (tempMinC !== null && tempMinC <= 0) ||
        (tempMaxC !== null && tempMaxC >= 34) ||
        (elevationM !== null && elevationM >= 3000)
    ) {
        return 'ATTENTION';
    }
    return 'GO';
}

function evaluateSingleHaulAccessGate(
    rainMm: number | null,
    snowCm: number | null,
    tempMinC: number | null,
    aridFlashFloodZone: boolean
): OperationalGateStatus {
    if (
        (snowCm !== null && snowCm >= 5) ||
        (aridFlashFloodZone && rainMm !== null && rainMm >= 10) ||
        (!aridFlashFloodZone && rainMm !== null && rainMm >= 25)
    ) {
        return 'NO_GO';
    }
    if (
        (snowCm !== null && snowCm > 0) ||
        (rainMm !== null && rainMm > 0 && tempMinC !== null && tempMinC <= 0) ||
        (aridFlashFloodZone && rainMm !== null && rainMm >= 5)
    ) {
        return 'ATTENTION';
    }
    return 'GO';
}

const SEVERE_ALERT_SEVERITIES = new Set(['SEVERE', 'EXTREME']);
const SEVERE_STORM_OR_WIND_EVENT_RE =
    /\b(THUNDERSTORM|SEVERE_THUNDERSTORM|LIGHTNING|BLIZZARD|SEVERE_WIND|HIGH_WIND_WARNING|TORMENTA\s+EL[EÉ]CTRICA|VENTISCA|VIENTO\s+(?:SEVERO|EXTREMO|HURACANADO))\b/i;

/**
 * Filtra alertas meteorológicas públicas exigiendo:
 * 1. Vigencia temporal real (`effectiveIso <= nowMs <= expiresIso` cuando existan fechas válidas).
 * 2. Severidad `SEVERE` o `EXTREME`.
 * 3. Evento real de tormenta eléctrica, ventisca o viento severo (eliminando match ciego `/WIND/i`).
 */
export function filterActiveSevereStormAlerts(
    publicAlerts?: SitePublicWeatherAlert[],
    nowMs: number = Date.now()
): SitePublicWeatherAlert[] {
    if (!Array.isArray(publicAlerts) || publicAlerts.length === 0) return [];
    return publicAlerts.filter((a) => {
        const severity = String(a?.severity || '').trim().toUpperCase();
        if (!SEVERE_ALERT_SEVERITIES.has(severity)) return false;

        if (a.effectiveIso) {
            const effMs = Date.parse(a.effectiveIso);
            if (Number.isFinite(effMs) && nowMs < effMs) return false;
        }
        if (a.expiresIso) {
            const expMs = Date.parse(a.expiresIso);
            if (Number.isFinite(expMs) && nowMs > expMs) return false;
        }

        const eventText = `${a.eventType || ''} ${a.title || ''}`;
        return SEVERE_STORM_OR_WIND_EVENT_RE.test(eventText);
    });
}

/**
 * Evalúa las 4 Compuertas Operativas Mineras Chile (`CRANE_LIFT`, `BLASTING`, `FIELD_CREW`, `HAUL_ACCESS`).
 *
 * Regla crítica `CRANE_LIFT` en vivo:
 * - Evalúa el estado inmediato estrictamente con el viento/ráfaga ACTUAL (`currentGustKph ?? currentWindKph`,
 *   con fallback a `hourlyForecast24h[0]` solo si falta `currentWeather`), JAMÁS con `todayForecast.gustMaxKph`.
 * - Si la condición actual es nominal (`GO`), pero existen ráfagas >= 45 km/h o tormenta en horas futuras de
 *   `hourlyForecast24h`, emite `ATTENTION` (no `NO_GO` actual) con cifra y hora explícita.
 * - Toda compuerta `NO_GO` o `ATTENTION` incluye `summary` y `triggerMetric` concisos y numéricos verificables.
 */
export function evaluateMiningOperationalGates(params: {
    currentWindKph?: number | null;
    currentGustKph?: number | null;
    currentThunderstormPct?: number | null;
    currentConditionType?: string | null;
    currentStormAlert?: boolean;
    windMaxKph: number | null;
    gustMaxKph: number | null;
    windDirectionDeg: number | null;
    tempMinC: number | null;
    tempMaxC: number | null;
    rainMm: number | null;
    snowCm: number | null;
    uvMax: number | null;
    thunderstormMaxPct: number | null;
    conditionType?: string | null;
    elevationM: number | null;
    aridFlashFloodZone: boolean;
    hourlyForecast24h?: SiteHourlyWeatherPoint[];
    publicAlerts?: SitePublicWeatherAlert[];
    nowMs?: number;
    evaluationMode?: 'LIVE' | 'DAILY_HISTORICAL';
}): OperationalGateEvaluation[] {
    const hasExplicitNow = typeof params.nowMs === 'number' && Number.isFinite(params.nowMs);
    const effectiveNowMs = hasExplicitNow ? params.nowMs! : Date.now();
    const activeSevereAlerts = filterActiveSevereStormAlerts(params.publicAlerts, effectiveNowMs);
    const hasActiveSevereAlert = activeSevereAlerts.length > 0;

    const hourlyList = Array.isArray(params.hourlyForecast24h) ? params.hourlyForecast24h : [];
    const firstHour = hourlyList.length > 0 ? hourlyList[0] : null;

    const hasExplicitCurrent =
        params.evaluationMode === 'LIVE' ||
        params.currentWindKph !== undefined ||
        params.currentGustKph !== undefined ||
        params.currentConditionType !== undefined ||
        params.currentThunderstormPct !== undefined ||
        params.currentStormAlert !== undefined;
    const useCurrentSourceForCrane =
        hasExplicitCurrent || (params.evaluationMode !== 'DAILY_HISTORICAL' && firstHour !== null);

    let craneWindKph: number | null = null;
    let craneWindIsGust = false;
    let craneThunderPct: number | null = null;
    let craneCondType: string | null = null;
    let hasCurrentStormCondition = false;
    let usedFirstHourAsCurrent = false;

    if (useCurrentSourceForCrane) {
        const hasCurrentWeatherWind =
            (typeof params.currentGustKph === 'number' && Number.isFinite(params.currentGustKph)) ||
            (typeof params.currentWindKph === 'number' && Number.isFinite(params.currentWindKph));

        if (hasCurrentWeatherWind) {
            craneWindIsGust =
                typeof params.currentGustKph === 'number' && Number.isFinite(params.currentGustKph);
            craneWindKph = craneWindIsGust ? params.currentGustKph! : params.currentWindKph!;
        } else if (firstHour) {
            usedFirstHourAsCurrent = true;
            craneWindIsGust =
                typeof firstHour.windGustKph === 'number' && Number.isFinite(firstHour.windGustKph);
            craneWindKph = craneWindIsGust
                ? firstHour.windGustKph!
                : (firstHour.windKph ?? null);
        }

        craneThunderPct =
            typeof params.currentThunderstormPct === 'number' &&
            Number.isFinite(params.currentThunderstormPct)
                ? params.currentThunderstormPct
                : usedFirstHourAsCurrent
                  ? (firstHour?.thunderstormProbPct ?? null)
                  : null;

        craneCondType =
            params.currentConditionType ??
            (usedFirstHourAsCurrent ? (firstHour?.conditionType ?? null) : null);

        hasCurrentStormCondition =
            hasActiveSevereAlert ||
            Boolean(params.currentStormAlert) ||
            /THUNDERSTORM|BLIZZARD|HEAVY_SNOW|HAIL/i.test(craneCondType || '');
    } else {
        craneWindIsGust =
            typeof params.gustMaxKph === 'number' && Number.isFinite(params.gustMaxKph);
        craneWindKph = craneWindIsGust ? params.gustMaxKph : params.windMaxKph;
        craneThunderPct = params.thunderstormMaxPct;
        craneCondType = params.conditionType ?? null;
        hasCurrentStormCondition =
            hasActiveSevereAlert ||
            /THUNDERSTORM|BLIZZARD|HEAVY_SNOW|HAIL/i.test(craneCondType || '');
    }

    const immediateCraneStatus = evaluateSingleCraneGate(
        craneWindKph,
        craneThunderPct,
        hasCurrentStormCondition
    );

    let craneStatus: OperationalGateStatus = immediateCraneStatus;
    let craneReasonCode = 'CRANE_NOMINAL';
    let craneSummary: string | null =
        craneWindKph !== null ? `Viento actual ${Math.round(craneWindKph)} km/h` : 'Condición nominal';
    let craneTriggerMetric: string | null =
        craneWindKph !== null ? `${Math.round(craneWindKph)} km/h` : null;
    let craneDetail =
        craneWindKph !== null
            ? `Viento actual nominal (${Math.round(craneWindKph)} km/h) apto para izaje.`
            : 'Viento nominal apto para izaje.';
    let nextCraneGo: string | null = null;

    if (immediateCraneStatus === 'NO_GO') {
        const windExceeds = craneWindKph !== null && craneWindKph >= 45;
        const windLabel = craneWindIsGust ? 'Ráfaga actual' : 'Viento actual';
        if (windExceeds) {
            const kph = Math.round(craneWindKph!);
            const hasStormAlso =
                hasCurrentStormCondition || (craneThunderPct !== null && craneThunderPct >= 30);
            craneReasonCode = hasStormAlso ? 'CRANE_STORM_LOCK' : 'CRANE_GUST_GE_45';
            craneSummary = hasStormAlso
                ? `${windLabel} ${kph} km/h · Tormenta activa`
                : `${windLabel} ${kph} km/h`;
            craneTriggerMetric = `${windLabel} ${kph} km/h`;
            craneDetail = `Suspender izaje: ${windLabel.toLowerCase()} ${kph} km/h (>= 45 km/h)${
                hasStormAlso ? ' y tormenta eléctrica activa' : ''
            }.`;
        } else if (hasActiveSevereAlert) {
            const topAlert = activeSevereAlerts[0];
            const alertText = `${topAlert.eventType} ${topAlert.title}`;
            const isThunder = /THUNDERSTORM|LIGHTNING|TORMENTA/i.test(alertText);
            const isBlizzard = /BLIZZARD|VENTISCA/i.test(alertText);
            craneReasonCode = 'CRANE_STORM_LOCK';
            craneSummary = isThunder
                ? 'Tormenta eléctrica activa'
                : isBlizzard
                  ? 'Ventisca severa activa'
                  : 'Alerta severa de viento activa';
            craneTriggerMetric = `${topAlert.severity}: ${topAlert.title}`.slice(0, 120);
            craneDetail = `Suspender izaje: ${craneSummary} (${topAlert.title}).`;
        } else {
            craneReasonCode = 'CRANE_STORM_LOCK';
            craneSummary =
                craneThunderPct !== null && craneThunderPct >= 30
                    ? `Tormenta eléctrica activa (${Math.round(craneThunderPct)}%)`
                    : 'Tormenta eléctrica activa';
            craneTriggerMetric = craneSummary;
            craneDetail = `Suspender izaje: ${craneSummary}.`;
        }
    } else if (immediateCraneStatus === 'ATTENTION') {
        const kph = Math.round(craneWindKph ?? 0);
        const windLabel = craneWindIsGust ? 'Ráfaga actual' : 'Viento actual';
        craneReasonCode = 'CRANE_GUST_30_44';
        craneSummary = `${windLabel} ${kph} km/h`;
        craneTriggerMetric = `${windLabel} ${kph} km/h`;
        craneDetail = `${windLabel} ${kph} km/h (30–44 km/h): verificar tabla de carga ASME B30.5.`;
    } else if (hourlyList.length > 0) {
        // Condición actual GO: revisar próximas horas en pronóstico horario para emitir ATTENTION (jamás NO_GO actual)
        const startIdx = usedFirstHourAsCurrent ? 1 : 0;
        let upcomingHazard: {
            hour: SiteHourlyWeatherPoint;
            gustKph: number | null;
            isStorm: boolean;
        } | null = null;

        for (let i = startIdx; i < hourlyList.length; i += 1) {
            const h = hourlyList[i];
            if (hasExplicitNow && h.timeIso) {
                const hMs = Date.parse(h.timeIso);
                if (Number.isFinite(hMs) && hMs < effectiveNowMs - 30 * 60 * 1000) {
                    continue;
                }
            }
            const hWind = h.windGustKph ?? h.windKph;
            const hStrongGust = hWind !== null && hWind >= 45;
            const hStorm =
                /THUNDERSTORM|BLIZZARD|HEAVY_SNOW|HAIL/i.test(h.conditionType || '') ||
                (h.thunderstormProbPct !== null && h.thunderstormProbPct >= 30);
            if (hStrongGust || hStorm || h.craneLiftGate === 'NO_GO') {
                upcomingHazard = {
                    hour: h,
                    gustKph: hStrongGust ? hWind : null,
                    isStorm: hStorm,
                };
                break;
            }
        }

        if (upcomingHazard) {
            const hourLabel = upcomingHazard.hour.localHourLabel || '--:--';
            const nowWindText =
                craneWindKph !== null ? `${Math.round(craneWindKph)} km/h` : 'nominal';
            craneStatus = 'ATTENTION';
            if (upcomingHazard.gustKph !== null) {
                const peakKph = Math.round(upcomingHazard.gustKph);
                craneReasonCode = 'CRANE_FORECAST_GUST_GE_45';
                craneSummary = `Ráfagas previstas ${peakKph} km/h · ${hourLabel}`;
                craneTriggerMetric = `Ráfaga ${peakKph} km/h · ${hourLabel}`;
                craneDetail = `Viento actual nominal (${nowWindText}). Ráfagas previstas ${peakKph} km/h · ${hourLabel}.`;
            } else {
                const pct = upcomingHazard.hour.thunderstormProbPct;
                craneReasonCode = 'CRANE_FORECAST_STORM';
                craneSummary =
                    pct !== null && pct >= 30
                        ? `Tormenta prevista (${Math.round(pct)}%) · ${hourLabel}`
                        : `Tormenta prevista · ${hourLabel}`;
                craneTriggerMetric = craneSummary;
                craneDetail = `Condición actual nominal (${nowWindText}). ${craneSummary}.`;
            }
        }
    }

    if (immediateCraneStatus !== 'GO' && hourlyList.length > 0) {
        const goHours = hourlyList.filter((h) => h.craneLiftGate === 'GO');
        if (goHours.length > 0) {
            const firstGoIdx = hourlyList.indexOf(goHours[0]);
            const firstHourLabel = goHours[0].localHourLabel;
            let lastHourLabel = firstHourLabel;
            for (let i = 1; i < hourlyList.length; i += 1) {
                const candidate = hourlyList[firstGoIdx + i];
                if (candidate && candidate.craneLiftGate === 'GO') {
                    lastHourLabel = candidate.localHourLabel;
                } else {
                    break;
                }
            }
            nextCraneGo =
                firstHourLabel === lastHourLabel
                    ? firstHourLabel
                    : `${firstHourLabel}-${lastHourLabel}`;
        }
    }

    const effectiveDailyWind = params.gustMaxKph ?? params.windMaxKph;
    const hasDailyStormCondition =
        hasActiveSevereAlert ||
        /THUNDERSTORM|BLIZZARD|HEAVY_SNOW|HAIL/i.test(params.conditionType || '');

    const blastStatus = evaluateSingleBlastingGate(
        effectiveDailyWind,
        params.thunderstormMaxPct,
        params.snowCm,
        params.rainMm,
        hasDailyStormCondition
    );
    let nextBlastGo: string | null = null;
    if (blastStatus !== 'GO' && hourlyList.length > 0) {
        const firstGo = hourlyList.find((h) => h.blastingGate === 'GO');
        if (firstGo) nextBlastGo = firstGo.localHourLabel;
    }

    const blastSummary =
        blastStatus === 'NO_GO'
            ? hasDailyStormCondition || (params.thunderstormMaxPct ?? 0) >= 30
                ? (params.thunderstormMaxPct ?? 0) >= 30
                    ? `Tormenta eléctrica (${Math.round(params.thunderstormMaxPct!)}%)`
                    : 'Tormenta eléctrica activa'
                : (effectiveDailyWind ?? 0) >= 100
                  ? `Viento extremo ${Math.round(effectiveDailyWind!)} km/h`
                  : `Nieve activa ${params.snowCm ?? 0} cm`
            : blastStatus === 'ATTENTION'
              ? (effectiveDailyWind ?? 0) >= 60
                  ? `Viento ${Math.round(effectiveDailyWind!)} km/h`
                  : `Lluvia ${params.rainMm ?? 0} mm`
              : 'Condición DS 132 nominal';
    const blastTriggerMetric =
        blastStatus === 'GO' ? null : blastSummary;

    const crewStatus = evaluateSingleFieldCrewGate(
        params.uvMax,
        params.tempMinC,
        params.tempMaxC,
        params.elevationM
    );
    const crewMetricParts: string[] = [];
    if (params.uvMax !== null && params.uvMax >= 8) crewMetricParts.push(`UV ${params.uvMax}`);
    if (params.elevationM !== null && params.elevationM >= 3000) {
        crewMetricParts.push(`Altitud ${params.elevationM} m`);
    }
    if (params.tempMinC !== null && params.tempMinC <= 0) {
        crewMetricParts.push(`Mín ${params.tempMinC}°C`);
    }
    if (params.tempMaxC !== null && params.tempMaxC >= 34) {
        crewMetricParts.push(`Máx ${params.tempMaxC}°C`);
    }
    const crewSummary =
        crewStatus === 'NO_GO'
            ? (params.uvMax ?? 0) >= 11
                ? `UV extremo ${params.uvMax}`
                : `Frío extremo ${params.tempMinC}°C`
            : crewStatus === 'ATTENTION'
              ? crewMetricParts.join(' · ') || 'Precaución térmica/UV'
              : 'Condición térmica y UV nominal';
    const crewTriggerMetric =
        crewStatus === 'GO'
            ? params.uvMax !== null
                ? `UV ${params.uvMax}`
                : null
            : crewMetricParts[0] || crewSummary;

    const haulStatus = evaluateSingleHaulAccessGate(
        params.rainMm,
        params.snowCm,
        params.tempMinC,
        params.aridFlashFloodZone
    );
    const haulSummary =
        haulStatus === 'NO_GO'
            ? (params.snowCm ?? 0) >= 5
                ? `Nieve ${params.snowCm} cm`
                : `Lluvia ${params.rainMm ?? 0} mm`
            : haulStatus === 'ATTENTION'
              ? (params.snowCm ?? 0) > 0
                  ? `Nieve ${params.snowCm} cm`
                  : (params.rainMm ?? 0) > 0 && (params.tempMinC ?? 99) <= 0
                    ? `Escarcha ${params.tempMinC}°C · ${params.rainMm} mm`
                    : `Lluvia ${params.rainMm ?? 0} mm`
              : 'Rutas y rampas secas';
    const haulTriggerMetric = haulStatus === 'GO' ? null : haulSummary;

    const dirSuffix =
        typeof params.windDirectionDeg === 'number'
            ? ` (${Math.round(params.windDirectionDeg)}°)`
            : '';

    return [
        OperationalGateEvaluationSchema.parse({
            code: 'CRANE_LIFT',
            status: craneStatus,
            reasonCode: craneReasonCode,
            summary: craneSummary,
            triggerMetric: craneTriggerMetric,
            detail: craneDetail,
            nextGoWindowLocal: nextCraneGo,
        }),
        OperationalGateEvaluationSchema.parse({
            code: 'BLASTING',
            status: blastStatus,
            reasonCode:
                blastStatus === 'NO_GO'
                    ? 'DS132_BLAST_PROHIBITION'
                    : blastStatus === 'ATTENTION'
                      ? 'DS132_BLAST_CAUTION'
                      : 'DS132_BLAST_NOMINAL',
            summary: blastSummary,
            triggerMetric: blastTriggerMetric,
            detail:
                blastStatus === 'NO_GO'
                    ? `DS 132: detener carguío/tronadura (${blastSummary}).`
                    : blastStatus === 'ATTENTION'
                      ? `Precaución pluma de disparo${dirSuffix}: ${blastSummary}.`
                      : `Condición DS 132 apta para disparo${dirSuffix}.`,
            nextGoWindowLocal: nextBlastGo,
        }),
        OperationalGateEvaluationSchema.parse({
            code: 'FIELD_CREW',
            status: crewStatus,
            reasonCode:
                (params.uvMax ?? 0) >= 11
                    ? 'LEY20096_UV_EXTREME'
                    : (params.elevationM ?? 0) >= 3000
                      ? 'DS594_HYPOBARIA'
                      : (params.tempMinC ?? 99) <= 0
                        ? 'DS594_FREEZE'
                        : 'CREW_NOMINAL',
            summary: crewSummary,
            triggerMetric: crewTriggerMetric,
            detail:
                crewStatus === 'NO_GO'
                    ? `Alerta extrema: UV ${params.uvMax ?? '--'} / Temp mín ${params.tempMinC ?? '--'}°C.`
                    : crewStatus === 'ATTENTION'
                      ? `EPP UV Ley 20.096 (${params.uvMax ?? '--'})${
                            (params.elevationM ?? 0) >= 3000 ? ' + DS 594 Hipobaria' : ''
                        }${(params.tempMinC ?? 99) <= 0 ? ' + Helada' : ''}.`
                      : `Condición térmica y UV (${params.uvMax ?? '--'}) nominal para cuadrillas.`,
        }),
        OperationalGateEvaluationSchema.parse({
            code: 'HAUL_ACCESS',
            status: haulStatus,
            reasonCode:
                haulStatus === 'NO_GO'
                    ? params.aridFlashFloodZone
                        ? 'ARID_FLASH_FLOOD_RISK'
                        : 'SNOW_OR_RAIN_CLOSURE'
                    : haulStatus === 'ATTENTION'
                      ? 'RAMP_FROST_OR_WET'
                      : 'ACCESS_DRY',
            summary: haulSummary,
            triggerMetric: haulTriggerMetric,
            detail:
                haulStatus === 'NO_GO'
                    ? params.aridFlashFloodZone
                        ? `Riesgo activación de quebradas (${params.rainMm ?? 0} mm) / nieve ${params.snowCm ?? 0} cm.`
                        : `Restricción de acceso por nieve (${params.snowCm ?? 0} cm) o lluvia intensa.`
                    : haulStatus === 'ATTENTION'
                      ? `Posible escarcha o humedad en rampas (${haulSummary}); verificar motoniveladora.`
                      : 'Rutas y rampas secas, sin riesgo de corte por precipitación.',
        }),
    ];
}

/**
 * Calcula métricas locales de impacto sísmico en la faena (epicentral, hipocentral, MMI estimado y DS 132).
 */
export function computeSeismicImpactMetrics(
    siteLat: number,
    siteLng: number,
    quakeLat: number,
    quakeLng: number,
    depthKm: number,
    magnitude: number
): {
    epicentralDistanceKm: number;
    hypocentralDistanceKm: number;
    estimatedMmi: number;
    impactLevel: 'MONITOR' | 'POST_SEISMIC_INSPECTION';
    postSeismicChecklistRequired: boolean;
} {
    const safeDepth = Number.isFinite(depthKm) && depthKm >= 0 ? depthKm : 15;
    const epiKm = haversineDistanceKm(siteLat, siteLng, quakeLat, quakeLng);
    const hypoKm = Math.sqrt(epiKm * epiKm + safeDepth * safeDepth);

    // Relación de atenuación empírica tipo Barrientos/Chile para intensidad Mercalli (MMI 1..12)
    const rawMmi = 1.5 * magnitude - 1.8 * Math.log10(Math.max(10, hypoKm)) + 2.1;
    const estimatedMmi = Math.max(1, Math.min(12, Math.round(rawMmi * 10) / 10));

    const triggerPostSeismic =
        (magnitude >= 5.0 && epiKm <= 150) ||
        (magnitude >= 4.0 && epiKm <= 50) ||
        estimatedMmi >= 4.0;

    return {
        epicentralDistanceKm: Math.round(epiKm * 10) / 10,
        hypocentralDistanceKm: Math.round(hypoKm * 10) / 10,
        estimatedMmi,
        impactLevel: triggerPostSeismic ? 'POST_SEISMIC_INSPECTION' : 'MONITOR',
        postSeismicChecklistRequired: triggerPostSeismic,
    };
}

/**
 * Fusiona y deduplica eventos CSN Chile + USGS (`<= 90 s` y `<= 60 km`), priorizando CSN local.
 */
export function mergeAndDeduplicateSeismicEvents(
    csnEvents: SiteSeismicEvent[],
    usgsEvents: SiteSeismicEvent[]
): SiteSeismicEvent[] {
    const merged: SiteSeismicEvent[] = [...csnEvents];
    for (const u of usgsEvents) {
        const uMs = Date.parse(u.occurredAtIso) || 0;
        const dup = merged.some((c) => {
            const cMs = Date.parse(c.occurredAtIso) || 0;
            const timeDiff = Math.abs(cMs - uMs);
            const distKm = haversineDistanceKm(c.lat, c.lng, u.lat, u.lng);
            return timeDiff <= SEISMIC_DEDUP_TIME_MS && distKm <= SEISMIC_DEDUP_DIST_KM;
        });
        if (!dup) {
            merged.push(u);
        }
    }
    return merged.sort((a, b) => Date.parse(b.occurredAtIso) - Date.parse(a.occurredAtIso));
}

function sortKeysCanonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortKeysCanonical);
    if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(obj).sort()) {
            if (obj[k] !== undefined) {
                out[k] = sortKeysCanonical(obj[k]);
            }
        }
        return out;
    }
    return value;
}

/**
 * Firma SHA-256 determinista del registro diario de caja negra (incluyendo `previousRecordSha256`).
 */
export function computeDailyAuditRecordSha256(
    recordWithoutHash: Omit<SiteDailyAuditRecord, 'recordSha256'>
): string {
    const canonical = JSON.stringify(sortKeysCanonical(recordWithoutHash));
    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function escapeCsvCell(val: unknown): string {
    const raw = val === null || val === undefined ? '' : String(val);
    if (/[",\n\r]/.test(raw)) {
        return `"${raw.replace(/"/g, '""')}"`;
    }
    return raw;
}

export function formatHistoryAsCsv(records: SiteDailyAuditRecord[]): string {
    const headers = [
        'date_iso',
        'project_id',
        'data_origin',
        'temp_min_c',
        'temp_max_c',
        'wind_max_kph',
        'gust_max_kph',
        'wind_dir_deg',
        'rain_mm',
        'snow_cm',
        'uv_max',
        'shortwave_mj_m2',
        'thunderstorm_max_pct',
        'sunrise_local',
        'sunset_local',
        'gate_crane_lift',
        'gate_blasting',
        'gate_field_crew',
        'gate_haul_access',
        'universal_aqi',
        'pm10_ug_m3',
        'pm25_ug_m3',
        'seismic_events_count',
        'max_seismic_mw',
        'post_seismic_triggered',
        'record_sha256',
        'previous_record_sha256',
    ];
    const lines = [headers.join(',')];
    for (const r of records) {
        const gateMap = new Map(r.operationalGates.map((g) => [g.code, g.status]));
        lines.push(
            [
                r.dateIso,
                r.projectId,
                r.dataOrigin,
                r.weatherSummary.tempMinC ?? '',
                r.weatherSummary.tempMaxC ?? '',
                r.weatherSummary.windMaxKph ?? '',
                r.weatherSummary.gustMaxKph ?? '',
                r.weatherSummary.windDirectionDeg ?? '',
                r.weatherSummary.rainMm ?? '',
                r.weatherSummary.snowCm ?? '',
                r.weatherSummary.uvMax ?? '',
                r.weatherSummary.shortwaveRadiationMjM2 ?? '',
                r.weatherSummary.thunderstormMaxPct ?? '',
                r.solarWindow.sunriseLocal,
                r.solarWindow.sunsetLocal,
                gateMap.get('CRANE_LIFT') ?? '',
                gateMap.get('BLASTING') ?? '',
                gateMap.get('FIELD_CREW') ?? '',
                gateMap.get('HAUL_ACCESS') ?? '',
                r.airQualitySummary?.universalAqi ?? '',
                r.airQualitySummary?.pm10UgM3 ?? '',
                r.airQualitySummary?.pm25UgM3 ?? '',
                r.seismicEventsCount,
                r.maxSeismicMagnitude ?? '',
                r.postSeismicTriggered ? 'TRUE' : 'FALSE',
                r.recordSha256,
                r.previousRecordSha256 ?? '',
            ]
                .map(escapeCsvCell)
                .join(',')
        );
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Clientes HTTP externos (Zero-PII: solo lat/lng anónimos)
// ---------------------------------------------------------------------------

async function fetchGoogleWeatherCurrentFull(
    lat: number,
    lng: number,
    apiKey: string
): Promise<SiteWeatherSnapshot | null> {
    try {
        const url = new URL('https://weather.googleapis.com/v1/currentConditions:lookup');
        url.searchParams.set('location.latitude', lat.toFixed(6));
        url.searchParams.set('location.longitude', lng.toFixed(6));
        url.searchParams.set('languageCode', 'es');
        url.searchParams.set('unitsSystem', 'METRIC');
        url.searchParams.set('key', apiKey);
        const res = await fetch(url.toString(), { method: 'GET', signal: AbortSignal.timeout(3500) });
        if (!res.ok) return null;
        const j = (await res.json()) as any;
        const tempRaw = Number(j?.temperature?.degrees);
        const temperatureC = Number.isFinite(tempRaw) ? Math.round(tempRaw * 10) / 10 : null;
        const feelsRaw = Number(j?.feelsLikeTemperature?.degrees);
        const feelsLikeC = Number.isFinite(feelsRaw) ? Math.round(feelsRaw * 10) / 10 : null;
        const windKph = toMetricWindKph(j?.wind?.speed);
        const windGustKph = toMetricWindKph(j?.wind?.gust);
        const humRaw = Number(j?.relativeHumidity);
        const relativeHumidityPct = Number.isFinite(humRaw) ? Math.round(humRaw) : null;
        const uvRaw = Number(j?.uvIndex);
        const uvIndex = Number.isFinite(uvRaw) ? Math.round(uvRaw * 10) / 10 : null;
        const conditionType = j?.weatherCondition?.type ? String(j.weatherCondition.type).trim() : null;
        const conditionText = j?.weatherCondition?.description?.text
            ? String(j.weatherCondition.description.text).trim()
            : null;
        const thunderProb = Number(j?.thunderstormProbability ?? 0);

        return SiteWeatherSnapshotSchema.parse({
            temperatureC,
            feelsLikeC,
            windKph,
            windGustKph,
            relativeHumidityPct,
            uvIndex,
            conditionType,
            conditionText,
            isDaytime: typeof j?.isDaytime === 'boolean' ? j.isDaytime : null,
            freezingAlert: temperatureC !== null && temperatureC <= 0,
            highWindAlert: (windGustKph ?? windKph ?? 0) >= 50,
            stormAlert:
                (Number.isFinite(thunderProb) && thunderProb >= 40) ||
                /THUNDERSTORM|BLIZZARD|HEAVY_SNOW|HAIL/i.test(conditionType || ''),
            observedAtIso: j?.currentTime ? String(j.currentTime).trim() : null,
        });
    } catch {
        return null;
    }
}

async function fetchGoogleWeatherHourly24h(
    lat: number,
    lng: number,
    apiKey: string
): Promise<SiteHourlyWeatherPoint[]> {
    try {
        const url = new URL('https://weather.googleapis.com/v1/forecast/hours:lookup');
        url.searchParams.set('location.latitude', lat.toFixed(6));
        url.searchParams.set('location.longitude', lng.toFixed(6));
        url.searchParams.set('hours', '24');
        url.searchParams.set('pageSize', '24');
        url.searchParams.set('languageCode', 'es');
        url.searchParams.set('unitsSystem', 'METRIC');
        url.searchParams.set('key', apiKey);
        const res = await fetch(url.toString(), { method: 'GET', signal: AbortSignal.timeout(4000) });
        if (!res.ok) return [];
        const json = (await res.json()) as { forecastHours?: any[] };
        const rows = Array.isArray(json?.forecastHours) ? json.forecastHours : [];

        return rows.slice(0, 24).map((h) => {
            const startTime = String(h?.interval?.startTime || '');
            const hr = typeof h?.displayDateTime?.hours === 'number'
                ? `${String(h.displayDateTime.hours).padStart(2, '0')}:00`
                : startTime.slice(11, 16) || '00:00';
            const windKph = toMetricWindKph(h?.wind?.speed);
            const windGustKph = toMetricWindKph(h?.wind?.gust);
            const thunderPct = Number.isFinite(Number(h?.thunderstormProbability))
                ? Math.round(Number(h.thunderstormProbability))
                : null;
            const rainMm = toRainMm(h?.precipitation?.qpf);
            const snowCm = toSnowCm(h?.precipitation?.snowQpf);
            const condType = h?.weatherCondition?.type ? String(h.weatherCondition.type).trim() : null;
            const hasStorm = /THUNDERSTORM|BLIZZARD|HEAVY_SNOW|HAIL/i.test(condType || '');
            const effWind = windGustKph ?? windKph;

            return SiteHourlyWeatherPointSchema.parse({
                timeIso: startTime,
                localHourLabel: hr,
                temperatureC: Number.isFinite(Number(h?.temperature?.degrees))
                    ? Math.round(Number(h.temperature.degrees) * 10) / 10
                    : null,
                feelsLikeC: Number.isFinite(Number(h?.feelsLikeTemperature?.degrees))
                    ? Math.round(Number(h.feelsLikeTemperature.degrees) * 10) / 10
                    : null,
                windKph,
                windGustKph,
                windDirectionDeg: Number.isFinite(Number(h?.wind?.direction?.degrees))
                    ? Math.round(Number(h.wind.direction.degrees))
                    : null,
                precipitationProbPct: Number.isFinite(Number(h?.precipitation?.probability?.percent))
                    ? Math.round(Number(h.precipitation.probability.percent))
                    : null,
                rainMm,
                snowCm,
                uvIndex: Number.isFinite(Number(h?.uvIndex)) ? Math.round(Number(h.uvIndex)) : null,
                thunderstormProbPct: thunderPct,
                conditionType: condType,
                conditionText: h?.weatherCondition?.description?.text
                    ? String(h.weatherCondition.description.text).trim()
                    : null,
                craneLiftGate: evaluateSingleCraneGate(effWind, thunderPct, hasStorm),
                blastingGate: evaluateSingleBlastingGate(effWind, thunderPct, snowCm, rainMm, hasStorm),
            });
        });
    } catch {
        return [];
    }
}

async function fetchGoogleWeatherDaily7d(
    lat: number,
    lng: number,
    apiKey: string,
    elevationM: number | null,
    aridFlashFloodZone: boolean
): Promise<SiteDailyWeatherForecast[]> {
    try {
        const url = new URL('https://weather.googleapis.com/v1/forecast/days:lookup');
        url.searchParams.set('location.latitude', lat.toFixed(6));
        url.searchParams.set('location.longitude', lng.toFixed(6));
        url.searchParams.set('days', '7');
        url.searchParams.set('pageSize', '7');
        url.searchParams.set('languageCode', 'es');
        url.searchParams.set('unitsSystem', 'METRIC');
        url.searchParams.set('key', apiKey);
        const res = await fetch(url.toString(), { method: 'GET', signal: AbortSignal.timeout(4000) });
        if (!res.ok) return [];
        const json = (await res.json()) as { forecastDays?: any[] };
        const rows = Array.isArray(json?.forecastDays) ? json.forecastDays : [];

        return rows.slice(0, 7).map((d) => {
            const yr = String(d?.displayDate?.year || '2026');
            const mo = String(d?.displayDate?.month || '01').padStart(2, '0');
            const dy = String(d?.displayDate?.day || '01').padStart(2, '0');
            const dateIso = `${yr}-${mo}-${dy}`;
            const dayPart = d?.daytimeForecast || {};
            const nightPart = d?.nighttimeForecast || {};

            const tempMinC = Number.isFinite(Number(d?.minTemperature?.degrees))
                ? Math.round(Number(d.minTemperature.degrees) * 10) / 10
                : null;
            const tempMaxC = Number.isFinite(Number(d?.maxTemperature?.degrees))
                ? Math.round(Number(d.maxTemperature.degrees) * 10) / 10
                : null;
            const dayWind = toMetricWindKph(dayPart?.wind?.speed);
            const nightWind = toMetricWindKph(nightPart?.wind?.speed);
            const windMaxKph =
                dayWind !== null || nightWind !== null
                    ? Math.max(dayWind ?? 0, nightWind ?? 0)
                    : null;
            const dayGust = toMetricWindKph(dayPart?.wind?.gust);
            const nightGust = toMetricWindKph(nightPart?.wind?.gust);
            const gustMaxKph =
                dayGust !== null || nightGust !== null
                    ? Math.max(dayGust ?? 0, nightGust ?? 0)
                    : null;
            const windDirectionDeg = Number.isFinite(Number(dayPart?.wind?.direction?.degrees))
                ? Math.round(Number(dayPart.wind.direction.degrees))
                : null;

            const dayRain = toRainMm(dayPart?.precipitation?.qpf) ?? 0;
            const nightRain = toRainMm(nightPart?.precipitation?.qpf) ?? 0;
            const rainMm = Math.round((dayRain + nightRain) * 10) / 10;

            const daySnow = toSnowCm(dayPart?.precipitation?.snowQpf) ?? 0;
            const nightSnow = toSnowCm(nightPart?.precipitation?.snowQpf) ?? 0;
            const snowCm = Math.round((daySnow + nightSnow) * 10) / 10;

            const precipitationProbPct = Math.max(
                Number(dayPart?.precipitation?.probability?.percent ?? 0),
                Number(nightPart?.precipitation?.probability?.percent ?? 0)
            );
            const uvMax = Number.isFinite(Number(dayPart?.uvIndex))
                ? Math.round(Number(dayPart.uvIndex))
                : null;
            const thunderstormMaxPct = Math.max(
                Number(dayPart?.thunderstormProbability ?? 0),
                Number(nightPart?.thunderstormProbability ?? 0)
            );
            const conditionType = dayPart?.weatherCondition?.type
                ? String(dayPart.weatherCondition.type).trim()
                : null;
            const conditionText = dayPart?.weatherCondition?.description?.text
                ? String(dayPart.weatherCondition.description.text).trim()
                : null;
            const hasStorm = /THUNDERSTORM|BLIZZARD|HEAVY_SNOW|HAIL/i.test(conditionType || '');
            const effWind = gustMaxKph ?? windMaxKph;

            return SiteDailyWeatherForecastSchema.parse({
                dateIso,
                tempMinC,
                tempMaxC,
                windMaxKph,
                gustMaxKph,
                windDirectionDeg,
                precipitationProbPct: Number.isFinite(precipitationProbPct) ? precipitationProbPct : null,
                rainMm,
                snowCm,
                uvMax,
                thunderstormMaxPct: Number.isFinite(thunderstormMaxPct) ? thunderstormMaxPct : null,
                conditionType,
                conditionText,
                craneLiftGate: evaluateSingleCraneGate(effWind, thunderstormMaxPct, hasStorm),
                blastingGate: evaluateSingleBlastingGate(
                    effWind,
                    thunderstormMaxPct,
                    snowCm,
                    rainMm,
                    hasStorm
                ),
                fieldCrewGate: evaluateSingleFieldCrewGate(uvMax, tempMinC, tempMaxC, elevationM),
                haulAccessGate: evaluateSingleHaulAccessGate(
                    rainMm,
                    snowCm,
                    tempMinC,
                    aridFlashFloodZone
                ),
            });
        });
    } catch {
        return [];
    }
}

async function fetchGooglePublicAlerts(
    lat: number,
    lng: number,
    apiKey: string
): Promise<SitePublicWeatherAlert[]> {
    try {
        const url = new URL('https://weather.googleapis.com/v1/publicAlerts:lookup');
        url.searchParams.set('location.latitude', lat.toFixed(6));
        url.searchParams.set('location.longitude', lng.toFixed(6));
        url.searchParams.set('languageCode', 'es');
        url.searchParams.set('key', apiKey);
        const res = await fetch(url.toString(), { method: 'GET', signal: AbortSignal.timeout(3000) });
        if (!res.ok) return [];
        const json = (await res.json()) as { weatherAlerts?: any[] };
        const rows = Array.isArray(json?.weatherAlerts) ? json.weatherAlerts : [];
        return rows.slice(0, 10).map((a, idx) =>
            SitePublicWeatherAlertSchema.parse({
                id: String(a?.alertId || `alert_${idx}`),
                title: String(a?.alertTitle?.text || a?.headline || a?.eventType || 'Alerta Oficial').slice(0, 240),
                severity: String(a?.severity || 'MODERATE'),
                eventType: String(a?.eventType || 'WEATHER_ALERT'),
                effectiveIso: a?.effectiveTime ? String(a.effectiveTime) : null,
                expiresIso: a?.expirationTime ? String(a.expirationTime) : null,
                source: a?.dataSource?.authority ? String(a.dataSource.authority) : null,
            })
        );
    } catch {
        return [];
    }
}

async function fetchGoogleAirQuality(
    lat: number,
    lng: number,
    apiKey: string
): Promise<SiteAirQualitySnapshot | null> {
    try {
        const res = await fetch(
            `https://airquality.googleapis.com/v1/currentConditions:lookup?key=${encodeURIComponent(apiKey)}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    location: { latitude: lat, longitude: lng },
                    extraComputations: ['POLLUTANT_CONCENTRATION', 'LOCAL_AQI'],
                    universalAqi: true,
                    languageCode: 'es',
                }),
                signal: AbortSignal.timeout(3500),
            }
        );
        if (!res.ok) return null;
        const j = (await res.json()) as {
            dateTime?: string;
            indexes?: Array<{ code?: string; aqi?: number; category?: string; dominantPollutant?: string }>;
            pollutants?: Array<{ code?: string; concentration?: { value?: number } }>;
        };

        const indexes = Array.isArray(j?.indexes) ? j.indexes : [];
        const uaqiIdx = indexes.find((i) => i.code === 'uaqi') || indexes[0] || null;
        const localIdx = indexes.find((i) => i.code !== 'uaqi') || null;
        const findPol = (code: string): number | null => {
            const p = (j?.pollutants || []).find((x) => String(x.code || '').toLowerCase() === code);
            const v = Number(p?.concentration?.value);
            return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
        };

        const universalAqi = typeof uaqiIdx?.aqi === 'number' ? uaqiIdx.aqi : null;
        const pm10UgM3 = findPol('pm10');
        const pm25UgM3 = findPol('pm25');
        const dustAlert =
            (pm10UgM3 !== null && pm10UgM3 >= 150) ||
            (pm25UgM3 !== null && pm25UgM3 >= 50) ||
            (universalAqi !== null && universalAqi <= 40);

        return SiteAirQualitySnapshotSchema.parse({
            universalAqi,
            localAqi: typeof localIdx?.aqi === 'number' ? localIdx.aqi : null,
            category: uaqiIdx?.category ? String(uaqiIdx.category) : null,
            dominantPollutant: uaqiIdx?.dominantPollutant
                ? String(uaqiIdx.dominantPollutant).toUpperCase()
                : null,
            pm10UgM3,
            pm25UgM3,
            no2Ppb: findPol('no2'),
            o3Ppb: findPol('o3'),
            dustAlert,
            observedAtIso: j?.dateTime ? String(j.dateTime) : null,
            sourceProvider: 'GOOGLE_AIR_QUALITY_API',
        });
    } catch {
        return null;
    }
}

async function fetchCsnRecentEarthquakes(lat: number, lng: number): Promise<SiteSeismicEvent[]> {
    try {
        const res = await fetch('https://api.boostr.cl/earthquakes/recent.json', {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return [];
        const payload = (await res.json()) as { data?: any[] };
        const rows = Array.isArray(payload?.data) ? payload.data : [];
        const events: SiteSeismicEvent[] = [];

        for (const r of rows) {
            const qLat = Number(r?.latitude);
            const qLng = Number(r?.longitude);
            const mag = Number(String(r?.magnitude || '').replace(/[^\d.-]/g, ''));
            if (!Number.isFinite(qLat) || !Number.isFinite(qLng) || !Number.isFinite(mag)) continue;

            const depthKm = Number(String(r?.depth || '15').replace(/[^\d.]/g, '')) || 15;
            const impact = computeSeismicImpactMetrics(lat, lng, qLat, qLng, depthKm, mag);
            if (impact.epicentralDistanceKm > SEISMIC_SEARCH_RADIUS_KM) continue;

            const dateStr = String(r?.date || '').trim();
            const hourStr = String(r?.hour || '00:00:00').trim();
            const isoAttempt = /^\d{4}-\d{2}-\d{2}$/.test(dateStr)
                ? `${dateStr}T${hourStr}-03:00`
                : new Date().toISOString();

            events.push(
                SiteSeismicEventSchema.parse({
                    eventId: `csn_${dateStr}_${hourStr.replace(/:/g, '')}_${Math.round(mag * 10)}`,
                    sourceProvider: 'CSN_CHILE',
                    occurredAtIso: new Date(Date.parse(isoAttempt) || Date.now()).toISOString(),
                    magnitude: Math.round(mag * 10) / 10,
                    magnitudeType: 'Mw',
                    depthKm: Math.round(depthKm * 10) / 10,
                    epicentralDistanceKm: impact.epicentralDistanceKm,
                    hypocentralDistanceKm: impact.hypocentralDistanceKm,
                    estimatedMmi: impact.estimatedMmi,
                    place: String(r?.place || 'Chile').slice(0, 240),
                    lat: qLat,
                    lng: qLng,
                    impactLevel: impact.impactLevel,
                    postSeismicChecklistRequired: impact.postSeismicChecklistRequired,
                })
            );
        }
        return events;
    } catch {
        return [];
    }
}

async function fetchUsgsEarthquakes(
    lat: number,
    lng: number,
    options: { startTimeIso: string; endTimeIso?: string; minMagnitude?: number }
): Promise<SiteSeismicEvent[]> {
    try {
        const url = new URL('https://earthquake.usgs.gov/fdsnws/event/1/query');
        url.searchParams.set('format', 'geojson');
        url.searchParams.set('latitude', lat.toFixed(6));
        url.searchParams.set('longitude', lng.toFixed(6));
        url.searchParams.set('maxradiuskm', String(SEISMIC_SEARCH_RADIUS_KM));
        url.searchParams.set('starttime', options.startTimeIso);
        if (options.endTimeIso) {
            url.searchParams.set('endtime', options.endTimeIso);
        }
        url.searchParams.set('minmagnitude', String(options.minMagnitude ?? 2.5));
        url.searchParams.set('limit', '40');

        const res = await fetch(url.toString(), { method: 'GET', signal: AbortSignal.timeout(4000) });
        if (!res.ok) return [];
        const json = (await res.json()) as { features?: any[] };
        const features = Array.isArray(json?.features) ? json.features : [];
        const events: SiteSeismicEvent[] = [];

        for (const f of features) {
            const coords = Array.isArray(f?.geometry?.coordinates) ? f.geometry.coordinates : [];
            const qLng = Number(coords[0]);
            const qLat = Number(coords[1]);
            const depthKm = Number(coords[2] ?? 15);
            const mag = Number(f?.properties?.mag);
            if (!Number.isFinite(qLat) || !Number.isFinite(qLng) || !Number.isFinite(mag)) continue;

            const impact = computeSeismicImpactMetrics(lat, lng, qLat, qLng, depthKm, mag);
            const timeMs = Number(f?.properties?.time || Date.now());

            events.push(
                SiteSeismicEventSchema.parse({
                    eventId: `usgs_${String(f?.id || timeMs)}`,
                    sourceProvider: 'USGS',
                    occurredAtIso: new Date(timeMs).toISOString(),
                    magnitude: Math.round(mag * 10) / 10,
                    magnitudeType: String(f?.properties?.magType || 'Mw').slice(0, 24),
                    depthKm: Math.round(Math.max(0, depthKm) * 10) / 10,
                    epicentralDistanceKm: impact.epicentralDistanceKm,
                    hypocentralDistanceKm: impact.hypocentralDistanceKm,
                    estimatedMmi: impact.estimatedMmi,
                    place: String(f?.properties?.place || 'Chile').slice(0, 240),
                    lat: qLat,
                    lng: qLng,
                    impactLevel: impact.impactLevel,
                    postSeismicChecklistRequired: impact.postSeismicChecklistRequired,
                })
            );
        }
        return events;
    } catch {
        return [];
    }
}

async function fetchOpenMeteoHistoricalDay(
    lat: number,
    lng: number,
    dateIso: string
): Promise<{
    tempMinC: number | null;
    tempMaxC: number | null;
    windMaxKph: number | null;
    gustMaxKph: number | null;
    windDirectionDeg: number | null;
    rainMm: number | null;
    snowCm: number | null;
    shortwaveRadiationMjM2: number | null;
    uvMax: number | null;
} | null> {
    try {
        const url = new URL('https://archive-api.open-meteo.com/v1/archive');
        url.searchParams.set('latitude', lat.toFixed(6));
        url.searchParams.set('longitude', lng.toFixed(6));
        url.searchParams.set('start_date', dateIso);
        url.searchParams.set('end_date', dateIso);
        url.searchParams.set(
            'daily',
            'temperature_2m_min,temperature_2m_max,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,rain_sum,snowfall_sum,shortwave_radiation_sum'
        );
        url.searchParams.set('timezone', 'America/Santiago');

        const res = await fetch(url.toString(), { method: 'GET', signal: AbortSignal.timeout(4500) });
        if (!res.ok) return null;
        const json = (await res.json()) as { daily?: Record<string, Array<number | null>> };
        const d = json?.daily;
        if (!d) return null;

        const pick = (k: string): number | null => {
            const v = Number(d[k]?.[0]);
            return Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
        };
        const shortwave = pick('shortwave_radiation_sum');
        // Estimación conservadora de índice UV máximo desde radiación solar diaria ERA5 (MJ/m2)
        const estimatedUv =
            shortwave !== null ? Math.max(1, Math.min(15, Math.round(shortwave * 0.42))) : null;

        return {
            tempMinC: pick('temperature_2m_min'),
            tempMaxC: pick('temperature_2m_max'),
            windMaxKph: pick('wind_speed_10m_max'),
            gustMaxKph: pick('wind_gusts_10m_max'),
            windDirectionDeg: pick('wind_direction_10m_dominant'),
            rainMm: pick('rain_sum'),
            snowCm: pick('snowfall_sum'),
            shortwaveRadiationMjM2: shortwave,
            uvMax: estimatedUv,
        };
    } catch {
        return null;
    }
}

export class SiteEnvironmentalOperationsService {
    private static readonly GEO_INTEL_SUBCOLLECTION = 'geo_intelligence';
    private static readonly CURRENT_DOC_ID = 'environmental_current';
    private static readonly HISTORY_SUBCOLLECTION = 'environmental_history';
    private static readonly SEISMIC_SUBCOLLECTION = 'seismic_events';

    private static async getLatestPreviousRecordSha(
        projectId: string,
        beforeDateIso: string
    ): Promise<string | null> {
        if (isTestRuntime()) return null;
        try {
            const snap = await db
                .collection('project_profiles')
                .doc(projectId)
                .collection(this.HISTORY_SUBCOLLECTION)
                .where('dateIso', '<', beforeDateIso)
                .orderBy('dateIso', 'desc')
                .limit(1)
                .get();
            const prev = snap.docs?.[0]?.data();
            return typeof prev?.recordSha256 === 'string' && /^[a-f0-9]{64}$/.test(prev.recordSha256)
                ? prev.recordSha256
                : null;
        } catch {
            return null;
        }
    }

    private static async persistDailyAuditRecord(
        projectId: string,
        record: SiteDailyAuditRecord,
        seismicEvents: SiteSeismicEvent[]
    ): Promise<void> {
        if (isTestRuntime()) return;
        try {
            const projRef = db.collection('project_profiles').doc(projectId);
            const batch = db.batch();
            batch.set(
                projRef.collection(this.HISTORY_SUBCOLLECTION).doc(record.dateIso),
                record,
                { merge: false }
            );
            for (const ev of seismicEvents.slice(0, 20)) {
                batch.set(projRef.collection(this.SEISMIC_SUBCOLLECTION).doc(ev.eventId), ev, {
                    merge: true,
                });
            }
            await batch.commit();
        } catch (err) {
            console.warn('[SITE-ENV-OPS] Advertencia persistiendo caja negra ambiental:', err);
        }
    }

    public static async getOperationalSnapshot(
        input: EnvironmentalSiteInput
    ): Promise<SiteEnvironmentalOperationsSnapshot> {
        const nowMs = Date.now();
        const todayIso = getLocalDateIso(new Date(nowMs), 'America/Santiago');
        // Normalizar coordenadas a 6 decimales ANTES de proyectar UTM para coincidencia exacta al centímetro
        const normLat = Number(input.lat.toFixed(6));
        const normLng = Number(input.lng.toFixed(6));
        const utm = wgs84ToUtm(normLat, normLng);
        const elevationM =
            typeof input.elevationM === 'number' && Number.isFinite(input.elevationM)
                ? Math.round(input.elevationM)
                : null;
        const geologicalHazards: SiteGeologicalHazardProfile = evaluateSiteGeologicalHazards({
            lat: normLat,
            lng: normLng,
            elevationM,
            region: input.region,
            commune: input.commune,
        });
        const solarWindow: SiteSolarWindow = computeSiteSolarWindow(
            normLat,
            normLng,
            todayIso,
            'America/Santiago'
        );

        if (!input.forceRefresh && !isTestRuntime()) {
            try {
                const cachedSnap = await db
                    .collection('project_profiles')
                    .doc(input.projectId)
                    .collection(this.GEO_INTEL_SUBCOLLECTION)
                    .doc(this.CURRENT_DOC_ID)
                    .get();
                if (cachedSnap.exists) {
                    const data = cachedSnap.data() as any;
                    if (
                        data?.cacheVersion === ENV_CACHE_SCHEMA_VERSION &&
                        typeof data?.computedAtMs === 'number' &&
                        nowMs - data.computedAtMs < ENV_CACHE_TTL_MS &&
                        haversineDistanceKm(
                            Number(data?.coordinates?.lat ?? 0),
                            Number(data?.coordinates?.lng ?? 0),
                            normLat,
                            normLng
                        ) <= 0.1
                    ) {
                        const parsed = SiteEnvironmentalOperationsSnapshotSchema.safeParse(data);
                        if (parsed.success) return parsed.data;
                    }
                }
            } catch {
                // Continuar hacia cálculo fresco
            }
        }

        const apiKey = await resolveGoogleMapsApiKey();
        const liveKey = isTestRuntime() ? null : apiKey;
        const sourcesUsed = new Set<string>([
            'SOLAR_ASTRONOMY_NOAA',
            'SERNAGEOMIN_RNVV',
            'DGA_CUENCAS_CL',
        ]);

        const sevenDaysAgoIso = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();

        const [
            currentWeather,
            hourlyForecast24h,
            dailyForecast7d,
            publicAlerts,
            airQuality,
            csnEvents,
            usgsEvents,
        ] = await Promise.all([
            liveKey ? fetchGoogleWeatherCurrentFull(input.lat, input.lng, liveKey) : Promise.resolve(null),
            liveKey ? fetchGoogleWeatherHourly24h(input.lat, input.lng, liveKey) : Promise.resolve([]),
            liveKey
                ? fetchGoogleWeatherDaily7d(
                      input.lat,
                      input.lng,
                      liveKey,
                      elevationM,
                      geologicalHazards.aridFlashFloodZone
                  )
                : Promise.resolve([]),
            liveKey ? fetchGooglePublicAlerts(input.lat, input.lng, liveKey) : Promise.resolve([]),
            liveKey ? fetchGoogleAirQuality(input.lat, input.lng, liveKey) : Promise.resolve(null),
            isTestRuntime() ? Promise.resolve([]) : fetchCsnRecentEarthquakes(input.lat, input.lng),
            isTestRuntime()
                ? Promise.resolve([])
                : fetchUsgsEarthquakes(input.lat, input.lng, { startTimeIso: sevenDaysAgoIso }),
        ]);

        if (currentWeather || dailyForecast7d.length > 0) sourcesUsed.add('GOOGLE_WEATHER_API');
        if (airQuality) sourcesUsed.add('GOOGLE_AIR_QUALITY_API');
        if (csnEvents.length > 0) sourcesUsed.add('CSN_CHILE');
        if (usgsEvents.length > 0) sourcesUsed.add('USGS_FDSN');

        const seismicEvents = mergeAndDeduplicateSeismicEvents(csnEvents, usgsEvents);
        const todayForecast =
            dailyForecast7d.find((d) => d.dateIso === todayIso) || dailyForecast7d[0] || null;

        const operationalGates = evaluateMiningOperationalGates({
            evaluationMode: 'LIVE',
            nowMs,
            currentWindKph: currentWeather?.windKph ?? null,
            currentGustKph: currentWeather?.windGustKph ?? null,
            currentConditionType: currentWeather?.conditionType ?? null,
            currentStormAlert: currentWeather?.stormAlert ?? false,
            windMaxKph: todayForecast?.windMaxKph ?? currentWeather?.windKph ?? null,
            gustMaxKph: todayForecast?.gustMaxKph ?? currentWeather?.windGustKph ?? null,
            windDirectionDeg: todayForecast?.windDirectionDeg ?? null,
            tempMinC: todayForecast?.tempMinC ?? currentWeather?.temperatureC ?? null,
            tempMaxC: todayForecast?.tempMaxC ?? currentWeather?.temperatureC ?? null,
            rainMm: todayForecast?.rainMm ?? null,
            snowCm: todayForecast?.snowCm ?? null,
            uvMax: todayForecast?.uvMax ?? currentWeather?.uvIndex ?? null,
            thunderstormMaxPct: todayForecast?.thunderstormMaxPct ?? null,
            conditionType: todayForecast?.conditionType ?? currentWeather?.conditionType ?? null,
            elevationM,
            aridFlashFloodZone: geologicalHazards.aridFlashFloodZone,
            hourlyForecast24h,
            publicAlerts,
        });

        const snapshot = SiteEnvironmentalOperationsSnapshotSchema.parse({
            projectId: input.projectId,
            tenantId: input.tenantId,
            coordinates: {
                lat: normLat,
                lng: normLng,
            },
            elevationM,
            utmFormatted: utm.formatted,
            solarWindow,
            currentWeather,
            hourlyForecast24h,
            dailyForecast7d,
            publicAlerts,
            airQuality,
            operationalGates,
            seismicEvents,
            geologicalHazards,
            sourcesUsed: Array.from(sourcesUsed),
            computedAtMs: nowMs,
        });

        if (!isTestRuntime()) {
            const todayQuakes = seismicEvents.filter((e) => e.occurredAtIso.startsWith(todayIso));
            const maxMw = todayQuakes.reduce<number | null>(
                (acc, q) => (acc === null || q.magnitude > acc ? q.magnitude : acc),
                null
            );
            const prevSha = await this.getLatestPreviousRecordSha(input.projectId, todayIso);
            const baseRecord: Omit<SiteDailyAuditRecord, 'recordSha256'> = {
                dateIso: todayIso,
                projectId: input.projectId,
                tenantId: input.tenantId,
                coordinates: snapshot.coordinates,
                elevationM,
                dataOrigin: 'LIVE_GOOGLE_WEATHER',
                weatherSummary: {
                    tempMinC: todayForecast?.tempMinC ?? currentWeather?.temperatureC ?? null,
                    tempMaxC: todayForecast?.tempMaxC ?? currentWeather?.temperatureC ?? null,
                    windAvgKph: currentWeather?.windKph ?? null,
                    windMaxKph: todayForecast?.windMaxKph ?? currentWeather?.windKph ?? null,
                    gustMaxKph: todayForecast?.gustMaxKph ?? currentWeather?.windGustKph ?? null,
                    windDirectionDeg: todayForecast?.windDirectionDeg ?? null,
                    rainMm: todayForecast?.rainMm ?? null,
                    snowCm: todayForecast?.snowCm ?? null,
                    uvMax: todayForecast?.uvMax ?? currentWeather?.uvIndex ?? null,
                    shortwaveRadiationMjM2: null,
                    thunderstormMaxPct: todayForecast?.thunderstormMaxPct ?? null,
                    conditionText:
                        todayForecast?.conditionText ?? currentWeather?.conditionText ?? null,
                },
                airQualitySummary: airQuality,
                solarWindow,
                operationalGates,
                seismicEventsCount: todayQuakes.length,
                maxSeismicMagnitude: maxMw,
                postSeismicTriggered: todayQuakes.some((q) => q.postSeismicChecklistRequired),
                seismicEventIds: todayQuakes.map((q) => q.eventId),
                geologicalContext: geologicalHazards,
                capturedAtIso: new Date(nowMs).toISOString(),
                previousRecordSha256: prevSha ?? GENESIS_PREV_SHA256,
            };
            const dailyRecord = SiteDailyAuditRecordSchema.parse({
                ...baseRecord,
                recordSha256: computeDailyAuditRecordSha256(baseRecord),
            });

            await Promise.all([
                db
                    .collection('project_profiles')
                    .doc(input.projectId)
                    .collection(this.GEO_INTEL_SUBCOLLECTION)
                    .doc(this.CURRENT_DOC_ID)
                    .set({ ...snapshot, cacheVersion: ENV_CACHE_SCHEMA_VERSION }, { merge: false })
                    .catch(() => null),
                this.persistDailyAuditRecord(input.projectId, dailyRecord, seismicEvents),
            ]);
        }

        return snapshot;
    }

    public static async listEnvironmentalHistory(
        projectId: string,
        options: { from?: string; to?: string; limit?: number } = {}
    ): Promise<{ records: SiteDailyAuditRecord[]; seismicEvents: SiteSeismicEvent[] }> {
        if (isTestRuntime()) {
            return { records: [], seismicEvents: [] };
        }
        const limit = Math.max(1, Math.min(365, options.limit ?? 90));
        const projRef = db.collection('project_profiles').doc(projectId);

        let histQuery: any = projRef.collection(this.HISTORY_SUBCOLLECTION);
        if (options.from) histQuery = histQuery.where('dateIso', '>=', options.from);
        if (options.to) histQuery = histQuery.where('dateIso', '<=', options.to);
        histQuery = histQuery.orderBy('dateIso', 'desc').limit(limit);

        const [histSnap, seisSnap] = await Promise.all([
            histQuery.get(),
            projRef
                .collection(this.SEISMIC_SUBCOLLECTION)
                .orderBy('occurredAtIso', 'desc')
                .limit(50)
                .get(),
        ]);

        const records: SiteDailyAuditRecord[] = [];
        for (const doc of histSnap.docs || []) {
            const parsed = SiteDailyAuditRecordSchema.safeParse(doc.data());
            if (parsed.success) records.push(parsed.data);
        }
        const seismicEvents: SiteSeismicEvent[] = [];
        for (const doc of seisSnap.docs || []) {
            const parsed = SiteSeismicEventSchema.safeParse(doc.data());
            if (parsed.success) seismicEvents.push(parsed.data);
        }

        return { records, seismicEvents };
    }

    public static async getOrBackfillDailyAuditRecord(
        input: EnvironmentalSiteInput,
        dateIso: string
    ): Promise<{ record: SiteDailyAuditRecord; seismicEvents: SiteSeismicEvent[] } | null> {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) {
            throw new Error('Formato de fecha inválido. Debe ser YYYY-MM-DD.');
        }

        const todayIso = getLocalDateIso(new Date(), 'America/Santiago');
        if (dateIso > todayIso) {
            throw new Error('Solo se permite auditar fechas hasta el día de hoy.');
        }

        const projRef = db.collection('project_profiles').doc(input.projectId);
        if (!isTestRuntime()) {
            try {
                const existing = await projRef
                    .collection(this.HISTORY_SUBCOLLECTION)
                    .doc(dateIso)
                    .get();
                if (existing.exists) {
                    const parsed = SiteDailyAuditRecordSchema.safeParse(existing.data());
                    if (parsed.success) {
                        const dayQuakes = await fetchUsgsEarthquakes(input.lat, input.lng, {
                            startTimeIso: `${dateIso}T00:00:00Z`,
                            endTimeIso: `${dateIso}T23:59:59Z`,
                        });
                        return { record: parsed.data, seismicEvents: dayQuakes };
                    }
                }
            } catch {
                // Continuar a reconstrucción forense
            }
        }

        // Si es hoy, aprovechar snapshot actual
        if (dateIso === todayIso) {
            const snap = await this.getOperationalSnapshot({ ...input, forceRefresh: false });
            const todayDoc = await projRef
                .collection(this.HISTORY_SUBCOLLECTION)
                .doc(todayIso)
                .get()
                .catch(() => null);
            if (todayDoc?.exists) {
                const parsed = SiteDailyAuditRecordSchema.safeParse(todayDoc.data());
                if (parsed.success) {
                    return {
                        record: parsed.data,
                        seismicEvents: snap.seismicEvents.filter((e) =>
                            e.occurredAtIso.startsWith(todayIso)
                        ),
                    };
                }
            }
        }

        const elevationM =
            typeof input.elevationM === 'number' && Number.isFinite(input.elevationM)
                ? Math.round(input.elevationM)
                : null;
        const geologicalHazards = evaluateSiteGeologicalHazards({
            lat: input.lat,
            lng: input.lng,
            elevationM,
            region: input.region,
            commune: input.commune,
        });
        const solarWindow = computeSiteSolarWindow(input.lat, input.lng, dateIso, 'America/Santiago');

        const [era5, usgsDay] = isTestRuntime()
            ? [null, []]
            : await Promise.all([
                  fetchOpenMeteoHistoricalDay(input.lat, input.lng, dateIso),
                  fetchUsgsEarthquakes(input.lat, input.lng, {
                      startTimeIso: `${dateIso}T00:00:00Z`,
                      endTimeIso: `${dateIso}T23:59:59Z`,
                  }),
              ]);

        const operationalGates = evaluateMiningOperationalGates({
            evaluationMode: 'DAILY_HISTORICAL',
            windMaxKph: era5?.windMaxKph ?? null,
            gustMaxKph: era5?.gustMaxKph ?? null,
            windDirectionDeg: era5?.windDirectionDeg ?? null,
            tempMinC: era5?.tempMinC ?? null,
            tempMaxC: era5?.tempMaxC ?? null,
            rainMm: era5?.rainMm ?? null,
            snowCm: era5?.snowCm ?? null,
            uvMax: era5?.uvMax ?? null,
            thunderstormMaxPct: null,
            conditionType: null,
            elevationM,
            aridFlashFloodZone: geologicalHazards.aridFlashFloodZone,
        });

        const prevSha = await this.getLatestPreviousRecordSha(input.projectId, dateIso);
        const maxMw = usgsDay.reduce<number | null>(
            (acc, q) => (acc === null || q.magnitude > acc ? q.magnitude : acc),
            null
        );

        const baseRecord: Omit<SiteDailyAuditRecord, 'recordSha256'> = {
            dateIso,
            projectId: input.projectId,
            tenantId: input.tenantId,
            coordinates: {
                lat: Number(input.lat.toFixed(6)),
                lng: Number(input.lng.toFixed(6)),
            },
            elevationM,
            dataOrigin: 'HISTORICAL_ERA5_REANALYSIS',
            weatherSummary: {
                tempMinC: era5?.tempMinC ?? null,
                tempMaxC: era5?.tempMaxC ?? null,
                windAvgKph: era5?.windMaxKph ?? null,
                windMaxKph: era5?.windMaxKph ?? null,
                gustMaxKph: era5?.gustMaxKph ?? null,
                windDirectionDeg: era5?.windDirectionDeg ?? null,
                rainMm: era5?.rainMm ?? null,
                snowCm: era5?.snowCm ?? null,
                uvMax: era5?.uvMax ?? null,
                shortwaveRadiationMjM2: era5?.shortwaveRadiationMjM2 ?? null,
                thunderstormMaxPct: null,
                conditionText: era5
                    ? `Reanálisis ERA5 (${era5.shortwaveRadiationMjM2 ?? '--'} MJ/m²)`
                    : 'Sin cobertura ERA5 disponible',
            },
            airQualitySummary: null,
            solarWindow,
            operationalGates,
            seismicEventsCount: usgsDay.length,
            maxSeismicMagnitude: maxMw,
            postSeismicTriggered: usgsDay.some((q) => q.postSeismicChecklistRequired),
            seismicEventIds: usgsDay.map((q) => q.eventId),
            geologicalContext: geologicalHazards,
            capturedAtIso: new Date().toISOString(),
            previousRecordSha256: prevSha ?? GENESIS_PREV_SHA256,
        };

        const record = SiteDailyAuditRecordSchema.parse({
            ...baseRecord,
            recordSha256: computeDailyAuditRecordSha256(baseRecord),
        });

        await this.persistDailyAuditRecord(input.projectId, record, usgsDay);
        return { record, seismicEvents: usgsDay };
    }
}
