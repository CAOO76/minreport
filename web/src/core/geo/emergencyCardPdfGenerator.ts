import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type {
    CriticalPoiCategory,
    CriticalPoiItem,
    SiteGeoIntelligence,
} from '../../contracts/mining-projects.contracts';

/**
 * MINREPORT — GENERADOR DE FICHA DE UBICACIÓN Y EMERGENCIA DS 132 (PDF 1 PÁGINA A4)
 * - 100% cliente mediante `pdf-lib` (opera incluso completamente offline en faena).
 * - Estándar Industrial Puro: geometría 0px, blanco/negro de alto contraste con acentos
 *   exclusivos `#C68346` (Cobre alerta/emergencia) y `#00AEEF` (Cian técnico).
 * - Incluye: coordenadas UTM SIRGAS, WGS84, Cota m.s.n.m. + alerta DS 594 Hipobaria (>= 3.000m),
 *   diagrama vectorial de orientación de puntos críticos y tabla consolidada de emergencia/logística.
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

const CATEGORY_ORDER: CriticalPoiCategory[] = [
    'HEALTH_URGENCY',
    'FIRE_RESCUE',
    'POLICE',
    'SERNAGEOMIN',
    'NEAREST_LOCALITY',
    'FUEL_DIESEL',
    'ENAMI_BUYER',
];

const CATEGORY_LABELS: Record<CriticalPoiCategory, string> = {
    HEALTH_URGENCY: 'SALUD / URGENCIA',
    FIRE_RESCUE: 'BOMBEROS / RESCATE',
    POLICE: 'CARABINEROS',
    SERNAGEOMIN: 'SERNAGEOMIN',
    NEAREST_LOCALITY: 'LOCALIDAD BASE',
    FUEL_DIESEL: 'SERVICENTRO DIÉSEL',
    ENAMI_BUYER: 'PLANTA / PODER ENAMI',
};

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
        // Conservar ASCII imprimible + Latin-1 (tildes, ñ, grados)
        .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function truncateText(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

function formatPoiMetrics(poi: CriticalPoiItem): string {
    const kmStr =
        typeof poi.distanceKm === 'number' && Number.isFinite(poi.distanceKm)
            ? `${poi.distanceKm.toFixed(1).replace('.', ',')} km`
            : '-- km';
    const minStr =
        typeof poi.durationMin === 'number' && Number.isFinite(poi.durationMin)
            ? `${Math.round(poi.durationMin)} min`
            : '-- min';
    const tag = poi.distanceSource === 'HAVERSINE_ESTIMATE' ? ' (EST)' : '';
    return `${kmStr} / ${minStr}${tag}`;
}

function isPoiException(poi: CriticalPoiItem): boolean {
    if (poi.hasUnpavedApproachWarning) return true;
    if (
        poi.category === 'HEALTH_URGENCY' &&
        typeof poi.durationMin === 'number' &&
        poi.durationMin > 60
    ) {
        return true;
    }
    if (
        poi.category === 'FUEL_DIESEL' &&
        typeof poi.distanceKm === 'number' &&
        poi.distanceKm > 50
    ) {
        return true;
    }
    return false;
}

function drawVectorMiniMap(
    page: PDFPage,
    x: number,
    y: number,
    w: number,
    h: number,
    data: SiteGeoIntelligence,
    monoBold: PDFFont,
    monoRegular: PDFFont,
    isCommuneCentroid: boolean
): void {
    // Marco plano 0px
    page.drawRectangle({
        x,
        y,
        width: w,
        height: h,
        color: COLOR_LIGHT_BG,
        borderColor: COLOR_BORDER,
        borderWidth: 1,
    });

    // Grilla ortogonal sutil
    for (let gx = x + 24; gx < x + w; gx += 24) {
        page.drawLine({
            start: { x: gx, y },
            end: { x: gx, y: y + h },
            thickness: 0.5,
            color: COLOR_BORDER,
        });
    }
    for (let gy = y + 20; gy < y + h; gy += 20) {
        page.drawLine({
            start: { x, y: gy },
            end: { x: x + w, y: gy },
            thickness: 0.5,
            color: COLOR_BORDER,
        });
    }

    const cx = x + w * 0.5;
    const cy = y + h * 0.5;

    // Orientación Norte
    page.drawText('N', {
        x: x + w - 14,
        y: y + h - 13,
        size: 8,
        font: monoBold,
        color: COLOR_CYAN,
    });
    page.drawText(toWinAnsiSafe(data.epsg), {
        x: x + 6,
        y: y + h - 12,
        size: 7,
        font: monoRegular,
        color: COLOR_MUTED,
    });

    // Proyectar POIs relativos al centro de la faena (solo cuando la ubicación es exacta)
    if (isCommuneCentroid) {
        page.drawText('REFERENCIAL COMUNAL', {
            x: x + 10,
            y: y + 18,
            size: 7.5,
            font: monoBold,
            color: COLOR_COPPER,
        });
        page.drawText('PENDIENTE UTM / KMZ', {
            x: x + 10,
            y: y + 8,
            size: 7,
            font: monoRegular,
            color: COLOR_MUTED,
        });
    } else {
        const pois = data.criticalPois || [];
        let maxDelta = 0.02;
        for (const poi of pois) {
            const dLat = Math.abs(poi.lat - data.coordinates.lat);
            const dLng = Math.abs(poi.lng - data.coordinates.lng);
            maxDelta = Math.max(maxDelta, dLat, dLng);
        }
        const scaleX = (w * 0.38) / maxDelta;
        const scaleY = (h * 0.36) / maxDelta;

        for (const poi of pois.slice(0, 10)) {
            const px = Math.max(
                x + 8,
                Math.min(x + w - 8, cx + (poi.lng - data.coordinates.lng) * scaleX)
            );
            const py = Math.max(
                y + 8,
                Math.min(y + h - 14, cy + (poi.lat - data.coordinates.lat) * scaleY)
            );
            const isEmergency =
                poi.category === 'HEALTH_URGENCY' ||
                poi.category === 'FIRE_RESCUE' ||
                poi.category === 'POLICE' ||
                poi.category === 'SERNAGEOMIN';
            const dotColor = isEmergency ? COLOR_COPPER : COLOR_CYAN;

            page.drawLine({
                start: { x: cx, y: cy },
                end: { x: px, y: py },
                thickness: 0.6,
                color: dotColor,
                opacity: 0.55,
            });
            page.drawRectangle({
                x: px - 2.2,
                y: py - 2.2,
                width: 4.4,
                height: 4.4,
                color: dotColor,
            });
        }
    }

    // Mira central de la faena en Cobre #C68346
    page.drawLine({
        start: { x: cx - 10, y: cy },
        end: { x: cx + 10, y: cy },
        thickness: 1.2,
        color: COLOR_COPPER,
    });
    page.drawLine({
        start: { x: cx, y: cy - 10 },
        end: { x: cx, y: cy + 10 },
        thickness: 1.2,
        color: COLOR_COPPER,
    });
    page.drawRectangle({
        x: cx - 3.5,
        y: cy - 3.5,
        width: 7,
        height: 7,
        color: COLOR_COPPER,
    });
}

export async function buildDs132EmergencyCardPdfBytes(
    data: SiteGeoIntelligence,
    projectName: string
): Promise<Uint8Array> {
    const pdfDoc = await PDFDocument.create();
    pdfDoc.setTitle(`MINREPORT - Ficha Emergencia DS 132 - ${toWinAnsiSafe(projectName)}`);
    pdfDoc.setAuthor('MINREPORT');
    pdfDoc.setSubject('Ficha de Ubicacion y Emergencia DS 132 / DS 594');

    const page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
    const sansBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const sansRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const monoBold = await pdfDoc.embedFont(StandardFonts.CourierBold);
    const monoRegular = await pdfDoc.embedFont(StandardFonts.Courier);

    const contentWidth = A4_WIDTH - MARGIN * 2;
    let cursorY = A4_HEIGHT - MARGIN;

    // 1. Cabecera Industrial MINREPORT // DS 132
    const headerH = 54;
    page.drawRectangle({
        x: MARGIN,
        y: cursorY - headerH,
        width: contentWidth,
        height: headerH,
        color: COLOR_BLACK,
    });
    page.drawRectangle({
        x: MARGIN,
        y: cursorY - headerH,
        width: 5,
        height: headerH,
        color: COLOR_COPPER,
    });
    page.drawText('MINREPORT // FICHA DE UBICACIÓN Y EMERGENCIA DS 132', {
        x: MARGIN + 14,
        y: cursorY - 21,
        size: 11,
        font: monoBold,
        color: COLOR_WHITE,
    });
    const safeSiteTitle = truncateText(
        toWinAnsiSafe(projectName || data.projectId).toUpperCase(),
        52
    );
    page.drawText(`FAENA: ${safeSiteTitle}`, {
        x: MARGIN + 14,
        y: cursorY - 38,
        size: 10,
        font: sansBold,
        color: COLOR_COPPER,
    });

    const issuedIso = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const locationMeta = toWinAnsiSafe(
        [data.commune, data.region].filter(Boolean).join(', ') || data.addressFormatted || ''
    );
    page.drawText(truncateText(locationMeta || issuedIso, 34), {
        x: MARGIN + contentWidth - 190,
        y: cursorY - 21,
        size: 8,
        font: monoRegular,
        color: COLOR_WHITE,
    });
    page.drawText(`EMISIÓN: ${issuedIso}`, {
        x: MARGIN + contentWidth - 190,
        y: cursorY - 38,
        size: 7.5,
        font: monoRegular,
        color: COLOR_BORDER,
    });

    cursorY -= headerH + 14;

    // 2. Bloque Geodésico (61.8%) + Mini-Mapa Vectorial (38.2%)
    const blockH = 112;
    const leftW = Math.round(contentWidth * 0.618) - 8;
    const rightW = contentWidth - leftW - 8;

    page.drawRectangle({
        x: MARGIN,
        y: cursorY - blockH,
        width: leftW,
        height: blockH,
        color: COLOR_LIGHT_BG,
        borderColor: COLOR_BORDER,
        borderWidth: 1,
    });

    const utmLine = toWinAnsiSafe(data.utmFormatted || '[No declarada]');
    const wgsLine = `${data.coordinates.lat.toFixed(6)}, ${data.coordinates.lng.toFixed(6)}`;
    const elevLine =
        typeof data.elevationM === 'number' && Number.isFinite(data.elevationM)
            ? `${Math.round(data.elevationM)} m.s.n.m.`
            : '[No declarada]';

    const drawKvRow = (label: string, value: string, yPos: number, accent?: boolean) => {
        page.drawText(label, {
            x: MARGIN + 10,
            y: yPos,
            size: 7.5,
            font: monoBold,
            color: COLOR_MUTED,
        });
        page.drawText(truncateText(value, 44), {
            x: MARGIN + 96,
            y: yPos,
            size: 8.5,
            font: monoBold,
            color: accent ? COLOR_COPPER : COLOR_BLACK,
        });
    };

    drawKvRow('UTM SIRGAS:', utmLine, cursorY - 18);
    drawKvRow('WGS84:', `${wgsLine} (${toWinAnsiSafe(data.epsg)})`, cursorY - 36);
    drawKvRow('COTA ALTITUD:', elevLine, cursorY - 54, data.hipobariaDs594Active);
    drawKvRow(
        'COMUNA / REG:',
        toWinAnsiSafe([data.commune, data.region].filter(Boolean).join(' / ') || '--'),
        cursorY - 72
    );
    drawKvRow(
        'EMERGENCIAS CL:',
        'SAMU 131 | BOMBEROS 132 | CARABINEROS 133',
        cursorY - 92,
        true
    );

    const isCommuneCentroid = !data.coordinates || data.precision === 'COMMUNE_CENTROID';

    drawVectorMiniMap(
        page,
        MARGIN + leftW + 8,
        cursorY - blockH,
        rightW,
        blockH,
        data,
        monoBold,
        monoRegular,
        isCommuneCentroid
    );

    cursorY -= blockH + 10;

    // 2b. Bloqueo honesto cuando la ubicación es solo referencial comunal
    if (isCommuneCentroid) {
        const warnH = 34;
        page.drawRectangle({
            x: MARGIN,
            y: cursorY - warnH,
            width: contentWidth,
            height: warnH,
            color: COLOR_LIGHT_BG,
            borderColor: COLOR_COPPER,
            borderWidth: 1,
        });
        page.drawRectangle({
            x: MARGIN,
            y: cursorY - warnH,
            width: 4,
            height: warnH,
            color: COLOR_COPPER,
        });
        page.drawText(
            toWinAnsiSafe('UBICACIÓN COMUNAL REFERENCIAL · DISTANCIAS DE RESCATE OCULTAS'),
            {
                x: MARGIN + 12,
                y: cursorY - 13,
                size: 8.5,
                font: monoBold,
                color: COLOR_COPPER,
            }
        );
        page.drawText(
            toWinAnsiSafe(
                'INGRESE COORDENADAS UTM O ARCHIVO KMZ DE LA FAENA PARA CALCULAR DISTANCIAS REALES DE RESCATE.'
            ),
            {
                x: MARGIN + 12,
                y: cursorY - 26,
                size: 7.5,
                font: sansBold,
                color: COLOR_BLACK,
            }
        );
        cursorY -= warnH + 10;
    }

    // 3. Alerta DS 594 Hipobaria (>= 3.000 m.s.n.m.)
    const hipobariaActive =
        Boolean(data.hipobariaDs594Active) ||
        (typeof data.elevationM === 'number' && data.elevationM >= 3000);

    if (hipobariaActive) {
        const alertH = 30;
        page.drawRectangle({
            x: MARGIN,
            y: cursorY - alertH,
            width: contentWidth,
            height: alertH,
            color: COLOR_LIGHT_BG,
            borderColor: COLOR_COPPER,
            borderWidth: 1,
        });
        page.drawRectangle({
            x: MARGIN,
            y: cursorY - alertH,
            width: 4,
            height: alertH,
            color: COLOR_COPPER,
        });
        page.drawText('ALERTA DS 594 - HIPOBARIA INTERMITENTE CRÓNICA (>= 3.000 m.s.n.m.)', {
            x: MARGIN + 12,
            y: cursorY - 12,
            size: 8.5,
            font: monoBold,
            color: COLOR_COPPER,
        });
        page.drawText(
            'Exige vigilancia de Mutualidad, exámenes preocupacionales y protocolo de aclimatación DS 594.',
            {
                x: MARGIN + 12,
                y: cursorY - 24,
                size: 7.5,
                font: sansRegular,
                color: COLOR_BLACK,
            }
        );
        cursorY -= alertH + 12;
    } else {
        cursorY -= 4;
    }

    // 4. Tabla Consolidada de Puntos Críticos (Emergencias + Autoridad + Logística)
    page.drawText('DIRECTORIO DE PUNTOS CRÍTICOS Y RUTAS DE EVACUACIÓN / LOGÍSTICA', {
        x: MARGIN,
        y: cursorY - 10,
        size: 9,
        font: monoBold,
        color: COLOR_BLACK,
    });
    cursorY -= 18;

    // Cabecera de tabla
    const colCatW = 104;
    const colNameW = 148;
    const colMetricsW = 92;
    const colAddrW = 112;

    const colX = {
        cat: MARGIN,
        name: MARGIN + colCatW,
        metrics: MARGIN + colCatW + colNameW,
        addr: MARGIN + colCatW + colNameW + colMetricsW,
        phone: MARGIN + colCatW + colNameW + colMetricsW + colAddrW,
    };

    const thH = 20;
    page.drawRectangle({
        x: MARGIN,
        y: cursorY - thH,
        width: contentWidth,
        height: thH,
        color: COLOR_BLACK,
    });

    const thY = cursorY - 13;
    page.drawText('CATEGORÍA', { x: colX.cat + 6, y: thY, size: 7.5, font: monoBold, color: COLOR_WHITE });
    page.drawText('INSTITUCIÓN / PUNTO', { x: colX.name + 4, y: thY, size: 7.5, font: monoBold, color: COLOR_WHITE });
    page.drawText('DIST. / TIEMPO', { x: colX.metrics + 4, y: thY, size: 7.5, font: monoBold, color: COLOR_WHITE });
    page.drawText('DIRECCIÓN', { x: colX.addr + 4, y: thY, size: 7.5, font: monoBold, color: COLOR_WHITE });
    page.drawText('TELÉFONO', { x: colX.phone + 4, y: thY, size: 7.5, font: monoBold, color: COLOR_WHITE });

    cursorY -= thH;

    // Ordenar POIs por categoría operativa estándar y distancia
    const sortedPois = [...(data.criticalPois || [])].sort((a, b) => {
        const ia = CATEGORY_ORDER.indexOf(a.category);
        const ib = CATEGORY_ORDER.indexOf(b.category);
        if (ia !== ib) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        return (a.distanceKm ?? 99999) - (b.distanceKm ?? 99999);
    });

    const maxRows = 16;
    const displayRows = sortedPois.slice(0, maxRows);
    const rowH = 28;

    if (displayRows.length === 0) {
        page.drawRectangle({
            x: MARGIN,
            y: cursorY - 30,
            width: contentWidth,
            height: 30,
            borderColor: COLOR_BORDER,
            borderWidth: 0.75,
        });
        page.drawText('[Pendiente de registro de puntos críticos territoriales]', {
            x: MARGIN + 8,
            y: cursorY - 19,
            size: 8.5,
            font: monoRegular,
            color: COLOR_MUTED,
        });
        cursorY -= 30;
    } else {
        displayRows.forEach((poi, idx) => {
            if (cursorY - rowH < MARGIN + 46) return;
            const rowTop = cursorY;
            const rowBottom = cursorY - rowH;
            const exception = isPoiException(poi);

            page.drawRectangle({
                x: MARGIN,
                y: rowBottom,
                width: contentWidth,
                height: rowH,
                color: idx % 2 === 1 ? COLOR_LIGHT_BG : COLOR_WHITE,
                borderColor: COLOR_BORDER,
                borderWidth: 0.5,
            });

            if (exception) {
                page.drawRectangle({
                    x: MARGIN,
                    y: rowBottom,
                    width: 3,
                    height: rowH,
                    color: COLOR_COPPER,
                });
            }

            const catText = CATEGORY_LABELS[poi.category] || poi.category;
            const nameText = toWinAnsiSafe(poi.name);
            const metricsText = isCommuneCentroid ? 'PENDIENTE UTM/KMZ' : formatPoiMetrics(poi);
            const addrText = toWinAnsiSafe(poi.address || '--');
            const phoneText = toWinAnsiSafe(
                poi.phone || poi.emergencyNumber || '--'
            );

            page.drawText(truncateText(catText, 20), {
                x: colX.cat + 6,
                y: rowTop - 12,
                size: 7,
                font: monoBold,
                color: exception ? COLOR_COPPER : COLOR_BLACK,
            });
            if (poi.hasUnpavedApproachWarning) {
                page.drawText('HUELLA MINERA', {
                    x: colX.cat + 6,
                    y: rowTop - 22,
                    size: 6.2,
                    font: monoBold,
                    color: COLOR_COPPER,
                });
            }

            page.drawText(truncateText(nameText, 28), {
                x: colX.name + 4,
                y: rowTop - 12,
                size: 7.8,
                font: sansBold,
                color: COLOR_BLACK,
            });
            if (poi.subCategory) {
                page.drawText(truncateText(toWinAnsiSafe(poi.subCategory), 28), {
                    x: colX.name + 4,
                    y: rowTop - 22,
                    size: 6.5,
                    font: sansRegular,
                    color: COLOR_MUTED,
                });
            }

            page.drawText(truncateText(metricsText, 18), {
                x: colX.metrics + 4,
                y: rowTop - 12,
                size: 7.5,
                font: monoBold,
                color: isCommuneCentroid || exception ? COLOR_COPPER : COLOR_BLACK,
            });
            if (
                !isCommuneCentroid &&
                typeof poi.heavyVehicleDurationMin === 'number' &&
                Number.isFinite(poi.heavyVehicleDurationMin)
            ) {
                page.drawText(`PESADO ${Math.round(poi.heavyVehicleDurationMin)} min`, {
                    x: colX.metrics + 4,
                    y: rowTop - 22,
                    size: 6.5,
                    font: monoRegular,
                    color: COLOR_MUTED,
                });
            }

            page.drawText(truncateText(addrText, 24), {
                x: colX.addr + 4,
                y: rowTop - 12,
                size: 7,
                font: sansRegular,
                color: COLOR_BLACK,
            });

            page.drawText(truncateText(phoneText, 16), {
                x: colX.phone + 4,
                y: rowTop - 12,
                size: 7.5,
                font: monoBold,
                color: COLOR_CYAN,
            });
            if (poi.emergencyNumber && poi.phone && poi.emergencyNumber !== poi.phone) {
                page.drawText(`EMERG: ${toWinAnsiSafe(poi.emergencyNumber)}`, {
                    x: colX.phone + 4,
                    y: rowTop - 22,
                    size: 6.5,
                    font: monoBold,
                    color: COLOR_COPPER,
                });
            }

            cursorY = rowBottom;
        });
    }

    // 5. Pie normativo DS 132 / Ley 21.719
    const footerY = MARGIN + 10;
    page.drawLine({
        start: { x: MARGIN, y: footerY + 14 },
        end: { x: MARGIN + contentWidth, y: footerY + 14 },
        thickness: 0.75,
        color: COLOR_BORDER,
    });
    page.drawText(
        'MINREPORT // DOCUMENTO OPERATIVO DE GARITA · DS 132 (ART. 75 / TÍTULO XV) · SERNAGEOMIN +56 2 2482 5500',
        {
            x: MARGIN,
            y: footerY + 2,
            size: 7,
            font: monoRegular,
            color: COLOR_MUTED,
        }
    );
    page.drawText(
        `FUENTES: ${toWinAnsiSafe((data.sourcesUsed || []).join(', ') || 'SOBERANO')}`,
        {
            x: MARGIN,
            y: footerY - 8,
            size: 6.5,
            font: monoRegular,
            color: COLOR_MUTED,
        }
    );

    return pdfDoc.save();
}

export async function downloadDs132EmergencyCardPdf(
    data: SiteGeoIntelligence,
    projectName: string
): Promise<void> {
    const bytes = await buildDs132EmergencyCardPdfBytes(data, projectName);
    const bufferCopy = new Uint8Array(bytes.byteLength);
    bufferCopy.set(bytes);
    const blob = new Blob([bufferCopy.buffer], { type: 'application/pdf' });
    const safeSlug = String(projectName || data.projectId || 'faena')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48) || 'faena';
    const filename = `MINREPORT_DS132_EMERGENCIA_${safeSlug}.pdf`;

    if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return;
    }

    const url = URL.createObjectURL(blob);
    try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
    } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
}
