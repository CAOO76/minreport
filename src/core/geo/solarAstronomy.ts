import { SiteSolarWindowSchema, type SiteSolarWindow } from '../../contracts/mining-projects.contracts';

/**
 * ASTRONOMÍA SOLAR SOBERANA — 100% OFFLINE (ALGORITMO NOAA)
 *
 * Calcula salida/puesta de sol, crepúsculo civil (inicio/fin de labores sin iluminación
 * artificial), elevación solar al mediodía y franjas de encandilamiento rasante en rampas E-O.
 */

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

function toRadians(deg: number): number {
    return deg * DEG_TO_RAD;
}

function toDegrees(rad: number): number {
    return rad * RAD_TO_DEG;
}

function normalizeDegrees(deg: number): number {
    const mod = deg % 360;
    return mod < 0 ? mod + 360 : mod;
}

function computeJulianDay(year: number, month: number, day: number): number {
    let y = year;
    let m = month;
    if (m <= 2) {
        y -= 1;
        m += 12;
    }
    const A = Math.floor(y / 100);
    const B = 2 - A + Math.floor(A / 4);
    return Math.floor(365.25 * (y + 4716)) + Math.floor(30.6001 * (m + 1)) + day + B - 1524.5;
}

function computeSolarDeclinationAndEqTime(julianCentury: number): {
    declinationRad: number;
    eqOfTimeMin: number;
} {
    const geomMeanLongSunDeg = normalizeDegrees(
        280.46646 + julianCentury * (36000.76983 + julianCentury * 0.0003032)
    );
    const geomMeanAnomSunDeg = 357.52911 + julianCentury * (35999.05029 - 0.0001537 * julianCentury);
    const eccentEarthOrbit = 0.016708634 - julianCentury * (0.000042037 + 0.0000001267 * julianCentury);

    const sunEqOfCtr =
        Math.sin(toRadians(geomMeanAnomSunDeg)) *
            (1.914602 - julianCentury * (0.004817 + 0.000014 * julianCentury)) +
        Math.sin(toRadians(2 * geomMeanAnomSunDeg)) * (0.019993 - 0.000101 * julianCentury) +
        Math.sin(toRadians(3 * geomMeanAnomSunDeg)) * 0.000289;

    const sunTrueLongDeg = geomMeanLongSunDeg + sunEqOfCtr;
    const sunAppLongDeg =
        sunTrueLongDeg - 0.00569 - 0.00478 * Math.sin(toRadians(125.04 - 1934.136 * julianCentury));

    const meanObliqEclipticDeg =
        23 +
        (26 +
            (21.448 -
                julianCentury * (46.815 + julianCentury * (0.00059 - julianCentury * 0.001813))) /
                60) /
            60;
    const obliqCorrDeg =
        meanObliqEclipticDeg + 0.00256 * Math.cos(toRadians(125.04 - 1934.136 * julianCentury));

    const declinationRad = Math.asin(
        Math.sin(toRadians(obliqCorrDeg)) * Math.sin(toRadians(sunAppLongDeg))
    );

    const varY = Math.pow(Math.tan(toRadians(obliqCorrDeg / 2)), 2);
    const eqOfTimeMin =
        4 *
        toDegrees(
            varY * Math.sin(2 * toRadians(geomMeanLongSunDeg)) -
                2 * eccentEarthOrbit * Math.sin(toRadians(geomMeanAnomSunDeg)) +
                4 *
                    eccentEarthOrbit *
                    varY *
                    Math.sin(toRadians(geomMeanAnomSunDeg)) *
                    Math.cos(2 * toRadians(geomMeanLongSunDeg)) -
                0.5 * varY * varY * Math.sin(4 * toRadians(geomMeanLongSunDeg)) -
                1.25 * eccentEarthOrbit * eccentEarthOrbit * Math.sin(2 * toRadians(geomMeanAnomSunDeg))
        );

    return { declinationRad, eqOfTimeMin };
}

function computeHourAngleDeg(latDeg: number, declinationRad: number, zenithDeg: number): number | null {
    const latRad = toRadians(latDeg);
    const cosHa =
        Math.cos(toRadians(zenithDeg)) / (Math.cos(latRad) * Math.cos(declinationRad)) -
        Math.tan(latRad) * Math.tan(declinationRad);
    if (!Number.isFinite(cosHa) || cosHa < -1 || cosHa > 1) {
        return null;
    }
    return toDegrees(Math.acos(cosHa));
}

function formatUtcMinutesAsLocalHm(
    year: number,
    month: number,
    day: number,
    utcMinutes: number,
    timeZone: string
): string {
    const baseMs = Date.UTC(year, month - 1, day, 0, 0, 0) + Math.round(utcMinutes * 60_000);
    try {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone,
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }).formatToParts(new Date(baseMs));
        const hh = parts.find((p) => p.type === 'hour')?.value || '00';
        const mm = parts.find((p) => p.type === 'minute')?.value || '00';
        return `${hh === '24' ? '00' : hh}:${mm}`;
    } catch {
        const d = new Date(baseMs);
        const hh = String(d.getUTCHours()).padStart(2, '0');
        const mm = String(d.getUTCMinutes()).padStart(2, '0');
        return `${hh}:${mm}`;
    }
}

export function getLocalDateIso(date: Date = new Date(), timeZone: string = 'America/Santiago'): string {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).formatToParts(date);
        const y = parts.find((p) => p.type === 'year')?.value;
        const m = parts.find((p) => p.type === 'month')?.value;
        const d = parts.find((p) => p.type === 'day')?.value;
        if (y && m && d) return `${y}-${m}-${d}`;
    } catch {
        // Fallback UTC
    }
    return date.toISOString().slice(0, 10);
}

/**
 * Calcula la ventana solar y crepúsculo civil de una coordenada y fecha (`YYYY-MM-DD`).
 */
export function computeSiteSolarWindow(
    lat: number,
    lng: number,
    dateIso: string,
    timeZone: string = 'America/Santiago'
): SiteSolarWindow {
    const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(dateIso)
        ? dateIso
        : getLocalDateIso(new Date(), timeZone);
    const [yearStr, monthStr, dayStr] = cleanDate.split('-');
    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);

    const jd = computeJulianDay(year, month, day) + 0.5; // mediodía UTC
    const jc = (jd - 2451545.0) / 36525.0;
    const { declinationRad, eqOfTimeMin } = computeSolarDeclinationAndEqTime(jc);

    const solarNoonUtcMin = 720 - 4 * lng - eqOfTimeMin;
    const sunHa = computeHourAngleDeg(lat, declinationRad, 90.833);
    const civilHa = computeHourAngleDeg(lat, declinationRad, 96.0);

    const sunriseUtcMin = sunHa !== null ? solarNoonUtcMin - sunHa * 4 : solarNoonUtcMin - 360;
    const sunsetUtcMin = sunHa !== null ? solarNoonUtcMin + sunHa * 4 : solarNoonUtcMin + 360;
    const civilDawnUtcMin = civilHa !== null ? solarNoonUtcMin - civilHa * 4 : sunriseUtcMin - 26;
    const civilDuskUtcMin = civilHa !== null ? solarNoonUtcMin + civilHa * 4 : sunsetUtcMin + 26;

    const daylightHours = Math.max(
        0,
        Math.min(24, Math.round(((sunsetUtcMin - sunriseUtcMin) / 60) * 100) / 100)
    );

    const noonElevationDeg = Math.round(
        (90 - Math.abs(lat - toDegrees(declinationRad))) * 10
    ) / 10;

    const sunriseLocal = formatUtcMinutesAsLocalHm(year, month, day, sunriseUtcMin, timeZone);
    const sunriseGlareEnd = formatUtcMinutesAsLocalHm(
        year,
        month,
        day,
        sunriseUtcMin + 45,
        timeZone
    );
    const sunsetGlareStart = formatUtcMinutesAsLocalHm(
        year,
        month,
        day,
        sunsetUtcMin - 45,
        timeZone
    );
    const sunsetLocal = formatUtcMinutesAsLocalHm(year, month, day, sunsetUtcMin, timeZone);

    return SiteSolarWindowSchema.parse({
        dateIso: cleanDate,
        sunriseLocal,
        sunsetLocal,
        civilDawnLocal: formatUtcMinutesAsLocalHm(year, month, day, civilDawnUtcMin, timeZone),
        civilDuskLocal: formatUtcMinutesAsLocalHm(year, month, day, civilDuskUtcMin, timeZone),
        daylightHours,
        solarNoonElevationDeg: Math.max(-90, Math.min(90, noonElevationDeg)),
        glareRiskMorningLocal: `${sunriseLocal}-${sunriseGlareEnd}`,
        glareRiskEveningLocal: `${sunsetGlareStart}-${sunsetLocal}`,
    });
}
