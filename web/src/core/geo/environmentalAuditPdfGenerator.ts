import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type {
    OperationalGateEvaluation,
    SiteDailyAuditRecord,
    SiteEnvironmentalOperationsSnapshot,
    SiteFuelPricesReport,
    SiteSeismicEvent,
} from '../../contracts/mining-projects.contracts';

/**
 * MINREPORT — GENERADOR DE CERTIFICADOS DE AUDITORÍA AMBIENTAL Y BOLETÍN DIARIO UV (PDF A4)
 * - Geometría Industrial 0px (`pdf-lib`, opera offline), alto contraste blanco/negro + acentos
 *   exclusivos `#C68346` (alerta / NO_GO / excepción) y `#00AEEF` (trazabilidad SHA-256).
 */

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
const MARGIN = 34;

const COLOR_BLACK = rgb(0.059, 0.09, 0.165); // #0F172A
const COLOR_MUTED = rgb(0.278, 0.333, 0.412); // #475569
const COLOR_LIGHT_BG = rgb(0.973, 0.98, 0.988); // #F8FAFC
const COLOR_BORDER = rgb(0.886, 0.91, 0.941); // #E2E8F0
const COLOR_COPPER = rgb(0.776, 0.514, 0.275); // #C68346
const COLOR_CYAN = rgb(0.0, 0.682, 0.937); // #00AEEF
const COLOR_WHITE = rgb(1, 1, 1);

function toWinAnsiSafe(raw: string | null | undefined): string {
    if (!raw) return '';
    return String(raw)
        .replace(/[\u2013\u2014]/g, '-')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/\u2192|\u2794/g, '->')
        .replace(/\u2022|\u00B7/g, ' | ')
        .replace(/\u2265/g, '>=')
        .replace(/\u2264/g, '<=')
        .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function truncateText(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

function gateLabel(code: OperationalGateEvaluation['code']): string {
    switch (code) {
        case 'CRANE_LIFT':
            return 'IZAJE Y GRUAS';
        case 'BLASTING':
            return 'TRONADURA (DS 132)';
        case 'FIELD_CREW':
            return 'PERSONAL / UV (LEY 20.096)';
        case 'HAUL_ACCESS':
            return 'ACCESOS Y QUEBRADAS';
        default:
            return code;
    }
}

function triggerPdfDownload(bytes: Uint8Array, filename: string): void {
    const bufferCopy = new Uint8Array(bytes.byteLength);
    bufferCopy.set(bytes);
    const blob = new Blob([bufferCopy.buffer], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    try {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
}

function drawGateSection(
    page: PDFPage,
    gates: OperationalGateEvaluation[],
    startY: number,
    fontBold: PDFFont,
    fontRegular: PDFFont,
    fontMono: PDFFont
): number {
    const contentW = A4_WIDTH - MARGIN * 2;
    page.drawText(toWinAnsiSafe('COMPUERTAS OPERATIVAS NORMATIVAS (DS 132 / DS 594 / LEY 20.096)'), {
        x: MARGIN,
        y: startY,
        size: 8.5,
        font: fontBold,
        color: COLOR_MUTED,
    });
    let y = startY - 10;

    for (const g of gates.slice(0, 4)) {
        const rowH = 30;
        const isAlert = g.status !== 'GO';
        page.drawRectangle({
            x: MARGIN,
            y: y - rowH,
            width: contentW,
            height: rowH,
            borderColor: COLOR_BORDER,
            borderWidth: 0.75,
            color: COLOR_WHITE,
        });
        if (isAlert) {
            page.drawRectangle({
                x: MARGIN,
                y: y - rowH,
                width: 3,
                height: rowH,
                color: COLOR_COPPER,
            });
        }
        page.drawText(toWinAnsiSafe(gateLabel(g.code)), {
            x: MARGIN + 8,
            y: y - 12,
            size: 8.5,
            font: fontBold,
            color: COLOR_BLACK,
        });
        page.drawText(toWinAnsiSafe(g.status === 'GO' ? 'APTO (GO)' : g.status), {
            x: MARGIN + contentW - 85,
            y: y - 12,
            size: 8.5,
            font: fontMono,
            color: isAlert ? COLOR_COPPER : COLOR_CYAN,
        });
        page.drawText(
            truncateText(
                toWinAnsiSafe(
                    `${g.detail}${g.nextGoWindowLocal ? ` | Prox. ventana: ${g.nextGoWindowLocal}` : ''}`
                ),
                96
            ),
            {
                x: MARGIN + 8,
                y: y - 23,
                size: 7.5,
                font: fontRegular,
                color: COLOR_MUTED,
            }
        );
        y -= rowH;
    }

    return y - 14;
}

/**
 * Descarga el Boletín Diario Operacional y Radiación UV (Ley N° 20.096 / DS 132).
 */
export async function downloadDailyOperationalBulletinPdf(
    snapshot: SiteEnvironmentalOperationsSnapshot,
    projectName: string
): Promise<void> {
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontMono = await pdfDoc.embedFont(StandardFonts.CourierBold);

    const contentW = A4_WIDTH - MARGIN * 2;
    let y = A4_HEIGHT - MARGIN;

    page.drawRectangle({ x: MARGIN, y: y - 4, width: contentW, height: 4, color: COLOR_COPPER });
    y -= 22;

    page.drawText(toWinAnsiSafe('MINREPORT | BOLETIN DIARIO OPERACIONAL Y RADIACION UV (LEY 20.096)'), {
        x: MARGIN,
        y,
        size: 11,
        font: fontBold,
        color: COLOR_BLACK,
    });
    y -= 16;
    page.drawText(
        truncateText(toWinAnsiSafe(`FAENA: ${projectName} | FECHA: ${snapshot.solarWindow.dateIso}`), 76),
        { x: MARGIN, y, size: 9, font: fontBold, color: COLOR_MUTED }
    );
    y -= 18;

    // Caja resumen geo + solar + clima actual
    const boxH = 74;
    page.drawRectangle({
        x: MARGIN,
        y: y - boxH,
        width: contentW,
        height: boxH,
        borderColor: COLOR_BORDER,
        borderWidth: 1,
        color: COLOR_LIGHT_BG,
    });

    const cw = snapshot.currentWeather;
    const aq = snapshot.airQuality;
    const col1 = [
        `UTM: ${snapshot.utmFormatted}`,
        `COTA: ${snapshot.elevationM ?? '--'} m.s.n.m. | ${snapshot.geologicalHazards.hipobariaDs594Active ? 'DS 594 HIPOBARIA ACTIVA' : 'ALTITUD NOMINAL'}`,
        `SOL: ${snapshot.solarWindow.sunriseLocal} - ${snapshot.solarWindow.sunsetLocal} (${snapshot.solarWindow.daylightHours}h) | CREP: ${snapshot.solarWindow.civilDawnLocal}-${snapshot.solarWindow.civilDuskLocal}`,
    ];
    const col2 = [
        `TEMP: ${cw?.temperatureC ?? '--'} C | VIENTO: ${cw?.windKph ?? '--'} km/h (RAFAGA ${cw?.windGustKph ?? '--'} km/h)`,
        `UV ACTUAL: ${cw?.uvIndex ?? '--'} | COND: ${cw?.conditionText ?? 'N/D'}`,
        `AIRE: UAQI ${aq?.universalAqi ?? '--'} | MP10 ${aq?.pm10UgM3 ?? '--'} ug/m3 | MP2.5 ${aq?.pm25UgM3 ?? '--'} ug/m3`,
    ];

    col1.forEach((line, idx) => {
        page.drawText(truncateText(toWinAnsiSafe(line), 88), {
            x: MARGIN + 8,
            y: y - 16 - idx * 12,
            size: 7.5,
            font: fontMono,
            color: COLOR_BLACK,
        });
    });
    col2.forEach((line, idx) => {
        page.drawText(truncateText(toWinAnsiSafe(line), 88), {
            x: MARGIN + 8,
            y: y - 50 - idx * 9,
            size: 7.2,
            font: fontRegular,
            color: COLOR_MUTED,
        });
    });

    y -= boxH + 18;
    y = drawGateSection(page, snapshot.operationalGates, y, fontBold, fontRegular, fontMono);

    // Tabla pronóstico horario próximo (primeras 12 horas)
    page.drawText(toWinAnsiSafe('VENTANA HORARIA PROXIMA (IZAJE Y TRONADURA)'), {
        x: MARGIN,
        y,
        size: 8.5,
        font: fontBold,
        color: COLOR_MUTED,
    });
    y -= 10;

    for (const h of snapshot.hourlyForecast24h.slice(0, 12)) {
        const rowH = 16;
        page.drawRectangle({
            x: MARGIN,
            y: y - rowH,
            width: contentW,
            height: rowH,
            borderColor: COLOR_BORDER,
            borderWidth: 0.5,
            color: COLOR_WHITE,
        });
        const rowText = `${h.localHourLabel} | TEMP ${h.temperatureC ?? '--'} C | VIENTO ${h.windKph ?? '--'} / RAF ${h.windGustKph ?? '--'} km/h | UV ${h.uvIndex ?? '--'} | IZAJE: ${h.craneLiftGate} | TRON: ${h.blastingGate}`;
        page.drawText(toWinAnsiSafe(rowText), {
            x: MARGIN + 6,
            y: y - 11,
            size: 7.2,
            font: fontMono,
            color: h.craneLiftGate === 'NO_GO' ? COLOR_COPPER : COLOR_BLACK,
        });
        y -= rowH;
    }

    // Medidas Ley 20.096
    y -= 16;
    page.drawText(
        toWinAnsiSafe(
            'LEY 20.096 OBLIGATORIO: Protector solar FPS >=30/50+, lentes filtro UV, cubre nuca y pausa sombra 10:00-16:00 en UV >=8.'
        ),
        { x: MARGIN, y, size: 7.5, font: fontBold, color: COLOR_BLACK }
    );

    const bytes = await pdfDoc.save();
    const safeSlug = projectName.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'faena';
    triggerPdfDownload(
        bytes,
        `minreport_boletin_uv_${safeSlug}_${snapshot.solarWindow.dateIso}.pdf`
    );
}

/**
 * Descarga el Certificado Histórico Ambiental y Sísmico de Auditoría para cualquier fecha (`YYYY-MM-DD`).
 */
export async function downloadHistoricalAuditCertificatePdf(
    record: SiteDailyAuditRecord,
    seismicEvents: SiteSeismicEvent[],
    projectName: string,
    utmFormatted: string
): Promise<void> {
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontMono = await pdfDoc.embedFont(StandardFonts.CourierBold);

    const contentW = A4_WIDTH - MARGIN * 2;
    let y = A4_HEIGHT - MARGIN;

    page.drawRectangle({ x: MARGIN, y: y - 4, width: contentW, height: 4, color: COLOR_CYAN });
    y -= 22;

    page.drawText(toWinAnsiSafe('MINREPORT | CERTIFICADO AUDITORIA AMBIENTAL Y SISMICA (CAJA NEGRA)'), {
        x: MARGIN,
        y,
        size: 11,
        font: fontBold,
        color: COLOR_BLACK,
    });
    y -= 16;
    page.drawText(
        toWinAnsiSafe(`FAENA: ${projectName} | FECHA AUDITADA: ${record.dateIso} | ORIGEN: ${record.dataOrigin}`),
        { x: MARGIN, y, size: 8.5, font: fontBold, color: COLOR_MUTED }
    );
    y -= 18;

    const ws = record.weatherSummary;
    const summaryLines = [
        `COORDENADAS: ${utmFormatted} (WGS84 ${record.coordinates.lat.toFixed(5)}, ${record.coordinates.lng.toFixed(5)}) | COTA: ${record.elevationM ?? '--'} m`,
        `TEMPERATURA MIN/MAX: ${ws.tempMinC ?? '--'} C / ${ws.tempMaxC ?? '--'} C | VIENTO MAX: ${ws.windMaxKph ?? '--'} km/h | RAFAGA MAX: ${ws.gustMaxKph ?? '--'} km/h (${ws.windDirectionDeg ?? '--'} deg)`,
        `PRECIPITACION: LLUVIA ${ws.rainMm ?? 0} mm | NIEVE ${ws.snowCm ?? 0} cm | UV MAX: ${ws.uvMax ?? '--'} | RAD. SOLAR: ${ws.shortwaveRadiationMjM2 ?? '--'} MJ/m2`,
        `SOLAR: ${record.solarWindow.sunriseLocal} - ${record.solarWindow.sunsetLocal} (${record.solarWindow.daylightHours}h) | ENCANDILAMIENTO: ${record.solarWindow.glareRiskMorningLocal} y ${record.solarWindow.glareRiskEveningLocal}`,
        `GEOLOGIA/HIDRO: ${record.geologicalContext.nearestVolcanoName} (${record.geologicalContext.nearestVolcanoDistanceKm} km) | ${record.geologicalContext.hydroBasinName}`,
    ];

    const boxH = summaryLines.length * 14 + 14;
    page.drawRectangle({
        x: MARGIN,
        y: y - boxH,
        width: contentW,
        height: boxH,
        borderColor: COLOR_BORDER,
        borderWidth: 1,
        color: COLOR_LIGHT_BG,
    });
    summaryLines.forEach((line, idx) => {
        page.drawText(truncateText(toWinAnsiSafe(line), 95), {
            x: MARGIN + 8,
            y: y - 16 - idx * 14,
            size: 7.4,
            font: fontMono,
            color: COLOR_BLACK,
        });
    });

    y -= boxH + 18;
    y = drawGateSection(page, record.operationalGates, y, fontBold, fontRegular, fontMono);

    // Sismicidad del día
    page.drawText(
        toWinAnsiSafe(
            `ACTIVIDAD SISMICA EN RADIO 250 KM (${record.seismicEventsCount} EVENTO(S) | MAX MW: ${record.maxSeismicMagnitude ?? '--'} | POST-SISMO: ${record.postSeismicTriggered ? 'SI' : 'NO'})`
        ),
        {
            x: MARGIN,
            y,
            size: 8.5,
            font: fontBold,
            color: record.postSeismicTriggered ? COLOR_COPPER : COLOR_MUTED,
        }
    );
    y -= 10;

    if (seismicEvents.length === 0) {
        page.drawText(toWinAnsiSafe('Sin eventos sismicos >= M2.5 registrados en radio de 250 km para la fecha.'), {
            x: MARGIN,
            y: y - 12,
            size: 7.5,
            font: fontRegular,
            color: COLOR_MUTED,
        });
        y -= 24;
    } else {
        for (const ev of seismicEvents.slice(0, 8)) {
            const rowH = 16;
            page.drawRectangle({
                x: MARGIN,
                y: y - rowH,
                width: contentW,
                height: rowH,
                borderColor: COLOR_BORDER,
                borderWidth: 0.5,
                color: COLOR_WHITE,
            });
            page.drawText(
                truncateText(
                    toWinAnsiSafe(
                        `${ev.occurredAtIso.slice(11, 19)} UTC | ${ev.magnitudeType} ${ev.magnitude} | PROF ${ev.depthKm} km | DIST ${ev.epicentralDistanceKm} km | MMI ${ev.estimatedMmi} | ${ev.place} (${ev.sourceProvider})`
                    ),
                    96
                ),
                {
                    x: MARGIN + 6,
                    y: y - 11,
                    size: 7.1,
                    font: fontMono,
                    color: ev.postSeismicChecklistRequired ? COLOR_COPPER : COLOR_BLACK,
                }
            );
            y -= rowH;
        }
        y -= 12;
    }

    // Sello criptográfico SHA-256
    const sealH = 44;
    page.drawRectangle({
        x: MARGIN,
        y: Math.max(MARGIN + 20, y - sealH),
        width: contentW,
        height: sealH,
        borderColor: COLOR_CYAN,
        borderWidth: 0.75,
        color: COLOR_LIGHT_BG,
    });
    const sealTop = Math.max(MARGIN + 20 + sealH, y);
    page.drawText(toWinAnsiSafe(`SHA-256 REGISTRO: ${record.recordSha256}`), {
        x: MARGIN + 8,
        y: sealTop - 15,
        size: 7.2,
        font: fontMono,
        color: COLOR_BLACK,
    });
    page.drawText(toWinAnsiSafe(`SHA-256 PREVIO:   ${record.previousRecordSha256 || 'GENESIS'} | CAPTURADO: ${record.capturedAtIso}`), {
        x: MARGIN + 8,
        y: sealTop - 28,
        size: 6.8,
        font: fontMono,
        color: COLOR_MUTED,
    });

    const bytes = await pdfDoc.save();
    const safeSlug = projectName.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'faena';
    triggerPdfDownload(bytes, `minreport_auditoria_${safeSlug}_${record.dateIso}.pdf`);
}

/**
 * Descarga Reporte Comparativo de Precios de Combustibles por Faena (PDF 1 pág A4).
 */
export async function downloadFuelPricesReportPdf(
    report: SiteFuelPricesReport,
    projectName: string,
    utmFormatted: string
): Promise<void> {
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontMono = await pdfDoc.embedFont(StandardFonts.CourierBold);

    const contentW = A4_WIDTH - MARGIN * 2;
    let y = A4_HEIGHT - MARGIN;

    page.drawRectangle({ x: MARGIN, y: y - 4, width: contentW, height: 4, color: COLOR_COPPER });
    y -= 22;

    page.drawText(toWinAnsiSafe('MINREPORT | REPORTE DE PRECIOS DE COMBUSTIBLES POR FAENA'), {
        x: MARGIN,
        y,
        size: 11,
        font: fontBold,
        color: COLOR_BLACK,
    });
    y -= 16;
    page.drawText(
        toWinAnsiSafe(
            `FAENA: ${projectName} | FECHA: ${report.dateIso} | RADIO: ${report.radiusKm} KM | ESTADO: ${report.providerStatus}`
        ),
        { x: MARGIN, y, size: 8.5, font: fontBold, color: COLOR_MUTED }
    );
    y -= 18;

    const sum = report.summary;
    const summaryLines = [
        `UBICACION: ${utmFormatted}`,
        `DIESEL (CLP/L): MIN ${sum.dieselMinClp ?? '--'} | PROM ${sum.dieselAvgClp ?? '--'} | MAX ${sum.dieselMaxClp ?? '--'}`,
        `OTROS PROMEDIO: 93 OCT ${sum.gasoline93AvgClp ?? '--'} | 95 OCT ${sum.gasoline95AvgClp ?? '--'} | 97 OCT ${sum.gasoline97AvgClp ?? '--'} | KEROSENE ${sum.keroseneAvgClp ?? '--'}`,
        `AHORRO ESTIMADO (1.000 L): $${sum.estimatedSavings1000LClp !== null ? sum.estimatedSavings1000LClp.toLocaleString('es-CL') : '--'} CLP | MAS ECONOMICO: ${sum.cheapestDieselStationName ?? 'N/D'}`,
    ];

    const boxH = summaryLines.length * 14 + 14;
    page.drawRectangle({
        x: MARGIN,
        y: y - boxH,
        width: contentW,
        height: boxH,
        borderColor: COLOR_BORDER,
        borderWidth: 1,
        color: COLOR_LIGHT_BG,
    });
    summaryLines.forEach((line, idx) => {
        page.drawText(truncateText(toWinAnsiSafe(line), 96), {
            x: MARGIN + 8,
            y: y - 16 - idx * 14,
            size: 7.4,
            font: fontMono,
            color: COLOR_BLACK,
        });
    });

    y -= boxH + 18;
    page.drawText(toWinAnsiSafe('ESTACIONES CERCANAS (ORDENADAS POR COSTO EFECTIVO EN 1.000 L)'), {
        x: MARGIN,
        y,
        size: 8.5,
        font: fontBold,
        color: COLOR_MUTED,
    });
    y -= 10;

    for (const st of report.stations.slice(0, 18)) {
        const rowH = 26;
        const isCheapest = Boolean(sum.cheapestDieselStationId && st.id === sum.cheapestDieselStationId);
        page.drawRectangle({
            x: MARGIN,
            y: y - rowH,
            width: contentW,
            height: rowH,
            borderColor: COLOR_BORDER,
            borderWidth: 0.6,
            color: COLOR_WHITE,
        });
        if (isCheapest) {
            page.drawRectangle({ x: MARGIN, y: y - rowH, width: 3, height: rowH, color: COLOR_CYAN });
        }
        page.drawText(
            truncateText(
                toWinAnsiSafe(
                    `${st.name} (${st.distanceKm} km) | DIESEL $${st.dieselClp ?? '--'} | EFECT. $${st.effectiveDieselClpPer1000L ?? '--'}`
                ),
                92
            ),
            {
                x: MARGIN + 8,
                y: y - 11,
                size: 7.5,
                font: fontBold,
                color: isCheapest ? COLOR_CYAN : COLOR_BLACK,
            }
        );
        page.drawText(
            truncateText(
                toWinAnsiSafe(
                    `${st.address || st.commune} | 93: ${st.gasoline93Clp ?? '--'} | 95: ${st.gasoline95Clp ?? '--'} | 97: ${st.gasoline97Clp ?? '--'} | ${st.sourceProvider}`
                ),
                96
            ),
            {
                x: MARGIN + 8,
                y: y - 21,
                size: 7,
                font: fontRegular,
                color: COLOR_MUTED,
            }
        );
        y -= rowH;
    }

    const bytes = await pdfDoc.save();
    const safeSlug = projectName.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'faena';
    triggerPdfDownload(bytes, `minreport_combustibles_${safeSlug}_${report.dateIso}.pdf`);
}
