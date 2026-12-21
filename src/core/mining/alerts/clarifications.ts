import { parseDateUtcMs, parseStrictIsoDateUtcMs, sanitizeIdPart } from './alert-helpers';
import { DAY_MS, type EvaluatedComplianceAlert } from './types';

export const CLARIFICATION_RULE_ALIASES: Record<string, readonly string[]> = {
    THIRD_PARTY_CONTRACT_EXPIRED: ['THIRD_PARTY_TITLE_EXPIRED'],
    THIRD_PARTY_TITLE_EXPIRED: ['THIRD_PARTY_CONTRACT_EXPIRED'],
    THIRD_PARTY_CONTRACT_EXPIRING: ['THIRD_PARTY_TITLE_30D', 'THIRD_PARTY_TITLE_90D'],
    THIRD_PARTY_TITLE_30D: ['THIRD_PARTY_CONTRACT_EXPIRING'],
    THIRD_PARTY_TITLE_90D: ['THIRD_PARTY_CONTRACT_EXPIRING'],
    INSTRUMENT_EXPIRING: ['INSTRUMENT_EXPIRING_60D', 'INSTRUMENT_EXPIRING_180D'],
    INSTRUMENT_EXPIRING_60D: ['INSTRUMENT_EXPIRING'],
    INSTRUMENT_EXPIRING_180D: ['INSTRUMENT_EXPIRING'],
    CDV_AGING_60D: ['CDV_AGING_61_75D', 'CDV_AGING_76_90D'],
    CDV_AGING_61_75D: ['CDV_AGING_60D'],
    CDV_AGING_76_90D: ['CDV_AGING_60D'],
    EXPLORATION_STAGE_MISMATCH: ['CONCESSION_EXPLORATION_ONLY'],
    CONCESSION_EXPLORATION_ONLY: ['EXPLORATION_STAGE_MISMATCH'],
};

export const EXPIRY_CLARIFICATION_RULE_CODES = new Set([
    'THIRD_PARTY_CONTRACT_EXPIRING',
    'THIRD_PARTY_CONTRACT_EXPIRED',
    'THIRD_PARTY_TITLE_EXPIRED',
    'THIRD_PARTY_TITLE_30D',
    'THIRD_PARTY_TITLE_90D',
    'RENEWAL_VERIFICATION_REQUIRED',
    'INSTRUMENT_EXPIRED',
    'CLOSURE_PLAN_EXPIRED',
    'INSTRUMENT_EXPIRY_UNVERIFIED',
    'INSTRUMENT_EXPIRING',
    'INSTRUMENT_EXPIRING_60D',
    'INSTRUMENT_EXPIRING_180D',
    'EFFECTIVE_VALIDITY_TRUNCATED',
    'CDV_OBSOLETE_90D',
    'CDV_EXPIRED_FOR_ENAMI',
    'TGR_PATENT_OVERDUE',
    'ENAMI_PADRON_EXPIRED',
    'ENAMI_CORP_CERT_EXPIRED_90D',
    'OFFTAKE_DEADLINE_EXPIRED',
    'LEGAL_DEADLINE_EXPIRED',
]);

export function doesClarificationMatchAlert(
    doc: Record<string, any>,
    alert: EvaluatedComplianceAlert
): boolean {
    const docFindingId = String(doc.findingId || '').trim();
    if (docFindingId && alert.findingId && docFindingId === alert.findingId) return true;
    const docAlertId = String(doc.linkedAlertId || '').trim();
    if (docAlertId && docAlertId === alert.alertId) return true;
    const docCode = String(doc.linkedAlertCode || '').trim().toUpperCase();
    if (!docCode) return false;
    const alertCode = String(alert.ruleCode || '').trim().toUpperCase();
    if (docCode === alertCode) return true;
    const aliases = CLARIFICATION_RULE_ALIASES[alertCode];
    return Boolean(aliases && aliases.includes(docCode));
}

export function extractClarificationDocsFromLegalDocuments(
    legalDocuments: Array<{ id: string; data: Record<string, any> }>
): Array<Record<string, any>> {
    const out: Array<Record<string, any>> = [];
    for (const item of legalDocuments) {
        const d = item.data || {};
        const cat = String(d.documentCategory || '').trim().toUpperCase();
        const slot = String(d.slotHint || '').trim().toUpperCase();
        const hasClarificationBlock = Boolean(
            d.clarificationDocument && typeof d.clarificationDocument === 'object'
        );
        if (
            cat !== 'ACLARACION_DOCUMENTAL' &&
            slot !== 'ACLARACION_DOCUMENTAL' &&
            !hasClarificationBlock
        ) {
            continue;
        }
        const block = hasClarificationBlock
            ? (d.clarificationDocument as Record<string, any>)
            : {};
        out.push({
            clarificationId: String(d.clarificationId || block.clarificationId || item.id).trim(),
            findingId: d.findingId ?? block.findingId ?? null,
            linkedAlertCode: String(
                d.linkedAlertCode || block.linkedAlertCode || d.ruleCode || ''
            ).trim(),
            linkedAlertId: String(d.linkedAlertId || block.linkedAlertId || '').trim(),
            filename: String(
                d.originalFilename || d.filename || block.filename || d.documentTitle || item.id
            ).trim(),
            documentTitle: String(d.documentTitle || block.documentTitle || d.summaryTitle || '').trim(),
            verifiedEffectiveExpiryDate:
                d.verifiedEffectiveExpiryDate ?? block.verifiedEffectiveExpiryDate ?? null,
            verifiedGrantorOrHolderName:
                d.verifiedGrantorOrHolderName ?? block.verifiedGrantorOrHolderName ?? null,
            rolNacionalMinero: d.rolNacionalMinero ?? block.rolNacionalMinero ?? null,
            surfaceHa: d.surfaceHa ?? block.surfaceHa ?? null,
            resolutionStatus: String(
                d.resolutionStatus || block.resolutionStatus || 'ATTACHED_PENDING_REVIEW'
            ).trim(),
            casSha256: d.casSha256 || block.casSha256 || undefined,
            _sourceLegalDocId: item.id,
        });
    }
    return out;
}

export function suggestClarificationDocumentForAlert(alertCode: string): string {
    const code = String(alertCode || '').trim().toUpperCase();
    switch (code) {
        case 'THIRD_PARTY_CONTRACT_EXPIRING':
        case 'THIRD_PARTY_TITLE_30D':
        case 'THIRD_PARTY_TITLE_90D':
            return 'Anexo de prórroga, renovación notariada o adenda de vigencia del título habilitante de explotación';
        case 'THIRD_PARTY_CONTRACT_EXPIRED':
        case 'THIRD_PARTY_TITLE_EXPIRED':
            return 'Nuevo contrato notariado o escritura de renovación vigente del título habilitante de explotación';
        case 'RENEWAL_VERIFICATION_REQUIRED':
            return 'Confirmación manual de renovación tácita ("RENOVAR" y código dinámico por correo) o anexo de prórroga vigente';
        case 'CDV_ACTIVE_ENCUMBRANCE':
            return 'Certificado de alzamiento o escritura aclaratoria de gravámenes, hipotecas o prohibiciones vigentes';
        case 'POWER_EXPIRED_90D':
            return 'Certificado de vigencia de poderes actualizado (<= 90 días) emitido por RES o Conservador de Bienes Raíces';
        case 'THIRD_PARTY_TITLE_MISSING':
            return 'Contrato notariado habilitante de explotación por terceros (arriendo, cesión, usufructo, opción Art. 169 o mandato)';
        case 'THIRD_PARTY_GRANTOR_CDV_MISMATCH':
            return 'Poder vigente, escritura de ratificación o certificado de personería del titular inscrito en el CDV';
        case 'ART169_NOT_INSCRIBED':
            return 'Certificado del Registro de Hipotecas y Gravámenes del Conservador de Minas que acredite inscripción Art. 169';
        case 'EFFECTIVE_VALIDITY_TRUNCATED':
            return 'Adenda de extensión de plazo contractual alineada con la vida útil de la resolución SERNAGEOMIN';
        case 'TGR_CDV_CONCESSION_MISMATCH':
            return 'Certificado de Dominio Vigente o comprobante TGR rectificado correspondiente a la concesión declarada';
        case 'TGR_CDV_INSCRIPTION_MISMATCH':
            return 'Inscripción conservatoria rectificada o certificado aclaratorio de fojas, número, año y Conservador de Minas';
        case 'TGR_RECEIPT_TAXPAYER_MISMATCH':
            return 'Comprobante de pago o certificado oficial TGR emitido al RUT del titular o pagador registrado';
        case 'TGR_CERTIFICADO_VIGENTE_PENDING':
        case 'TGR_CERTIFICADO_MISSING':
            return 'Certificado oficial de Pago de Patente Minera TGR (Formulario 40) con Rol Nacional Minero e inscripción';
        case 'TGR_PATENT_OVERDUE':
        case 'TGR_PATENT_MISSING':
        case 'TGR_PATENT_DUE_15D':
        case 'TGR_PATENT_DUE_45D':
        case 'TGR_PATENT_REBAJADA_DUE':
        case 'TGR_PATENT_REBAJADA_CRITICAL':
            return 'Certificado de Pago de Patente Minera TGR vigente o comprobante de regularización tributaria';
        case 'ROL_NACIONAL_MINERO_MISSING':
            return 'Certificado TGR o nómina oficial SERNAGEOMIN que acredite el Rol Nacional Minero de la pertenencia';
        case 'CDV_OBSOLETE_90D':
        case 'CDV_MISSING':
            return 'Certificado de Dominio Vigente (CDV) emitido por el Conservador de Minas con antigüedad menor a 90 días';
        case 'CDV_AGING_60D':
        case 'CDV_AGING_61_75D':
        case 'CDV_AGING_76_90D':
            return 'Certificado de Dominio Vigente (CDV) actualizado emitido por el Conservador de Minas';
        case 'INSTRUMENT_EXPIRED':
        case 'INSTRUMENT_EXPIRY_UNVERIFIED':
        case 'INSTRUMENT_MISSING':
            return 'Resolución Exenta SERNAGEOMIN vigente (PEC, Proyecto de Explotación o Declaración Minera)';
        case 'DM_EXCEEDS_1000_TPM_DS1_2024':
            return 'Resolución SERNAGEOMIN de Proyecto Minero / PEC (> 1.000 t/mes, D.S. N° 1/2024) o ajuste de capacidad DM';
        case 'MISSING_PATENT_PAYER_CLAUSE':
            return 'Anexo o escritura aclaratoria que establezca expresamente quién paga la Patente Minera';
        case 'INVALID_CHILEAN_RUT_MOD11':
            return 'Documento oficial rectificatorio con RUT chileno válido (Módulo-11)';
        case 'CLOSURE_PLAN_MISSING':
        case 'CLOSURE_PLAN_EXPIRY_UNVERIFIED':
        case 'CLOSURE_PLAN_EXPIRED':
        case 'CLOSURE_PLAN_EXPIRING_60D':
        case 'CLOSURE_PLAN_EXPIRING_180D':
            return 'Resolución Exenta SERNAGEOMIN que aprueba actualización o renovación de Plan de Cierre (Ley 20.551)';
        case 'CROSS_PILLAR_COMMUNE_CONFLICT':
            return 'Certificado aclaratorio de comuna/ubicación oficial SERNAGEOMIN o Conservador de Minas';
        case 'CROSS_PILLAR_ROL_CONFLICT':
            return 'Certificado de Pago TGR (Código 0013) o nómina oficial SERNAGEOMIN que rectifique el Rol Nacional Minero';
        case 'CROSS_PILLAR_SURFACE_CONFLICT':
        case 'CROSS_PILLAR_PERTENENCIAS_CONFLICT':
            return 'Acta de mensura, Certificado TGR o Resolución SERNAGEOMIN que rectifique superficie (ha) / pertenencias';
        case 'CROSS_PILLAR_OWNER_CONFLICT':
            return 'Certificado de Dominio Vigente (CDV) actualizado o poder/ratificación que acredite titularidad';
        case 'SITE_EXACT_COORDS_MISSING':
            return 'Archivo KMZ/KML oficial de la faena o ingreso de coordenadas UTM/GPS verificadas en terreno';
        case 'ENAMI_PADRON_EXPIRED':
        case 'ENAMI_PADRON_EXPIRING_30D':
            return 'Certificado de Padrón Minero ENAMI vigente o renovación de empadronamiento';
        case 'CDV_EXPIRED_FOR_ENAMI':
            return 'Certificado de Dominio Vigente (CDV) emitido dentro de los últimos 90 días para ENAMI';
        case 'ENAMI_QUOTA_EXCEEDS_SERNAGEOMIN':
        case 'COMERCIAL_QUOTA_EXCEEDS_TPM':
            return 'Resolución SERNAGEOMIN con ampliación de capacidad (tpm) o ajuste de cupos comerciales';
        case 'ENAMI_CORP_CERT_EXPIRED_90D':
            return 'Certificado de Vigencia de Sociedad y Poderes vigente (<= 90 días) ante CBR / RES';
        case 'MISSING_ENAMI_COMMERCIAL_FACULTY':
        case 'ENAMI_THIRD_PARTY_DURATION_UNDER_1Y':
            return 'Anexo o escritura notarial de arriendo minero con vigencia >= 1 año y facultad expresa de venta ENAMI';
        case 'INSTRUMENT_EXPIRING':
        case 'INSTRUMENT_EXPIRING_60D':
        case 'INSTRUMENT_EXPIRING_180D':
            return 'Resolución de renovación, ampliación de vida útil o presentación ingresada ante SERNAGEOMIN';
        case 'EXPLORATION_STAGE_MISMATCH':
        case 'CONCESSION_EXPLORATION_ONLY':
            return 'Sentencia constitutiva o Certificado de Dominio Vigente de concesión de explotación (pertenencia mensurada)';
        case 'OFFTAKE_DEADLINE_EXPIRED':
        case 'OFFTAKE_DEADLINE_CRITICAL':
        case 'OFFTAKE_DEADLINE_UPCOMING':
        case 'LEGAL_DEADLINE_EXPIRED':
        case 'LEGAL_DEADLINE_CRITICAL':
        case 'LEGAL_DEADLINE_UPCOMING':
            return 'Documento de cumplimiento, renovación de garantía o adenda contractual que acredite vigencia del hito';
        case 'DS594_HYPOBARIA_3000M':
            return 'Programa de vigilancia médica y protocolo de aclimatación por Hipobaria Intermitente Crónica (DS 594)';
        default:
            return 'Documento oficial aclaratorio o rectificatorio emitido por la autoridad o parte habilitante';
    }
}


export function applyClarificationResolutions(
    alerts: EvaluatedComplianceAlert[],
    clarificationDocs: Array<Record<string, any>>,
    todayUtcMs: number
): {
    activeAlerts: EvaluatedComplianceAlert[];
    resolvedAlertIds: string[];
    resolvedByDocAlertIds: string[];
    resolvedByDocMap: Record<string, string>;
} {
    const activeAlerts: EvaluatedComplianceAlert[] = [];
    const resolvedAlertIds: string[] = [];
    const resolvedByDocAlertIds: string[] = [];
    const resolvedByDocMap: Record<string, string> = {};

    for (const alert of alerts) {
        const matchingDocs = clarificationDocs.filter((doc) =>
            doesClarificationMatchAlert(doc, alert)
        );
        if (matchingDocs.length === 0) {
            activeAlerts.push(alert);
            continue;
        }

        const alertCodeUpper = String(alert.ruleCode || '').trim().toUpperCase();
        const requiresValidFutureExpiry = EXPIRY_CLARIFICATION_RULE_CODES.has(alertCodeUpper);
        const resolvedDoc = matchingDocs.find((doc) => {
            const status = String(doc.resolutionStatus || 'ATTACHED_PENDING_REVIEW')
                .trim()
                .toUpperCase();
            if (status !== 'RESOLVED_BY_DOC') return false;
            if (requiresValidFutureExpiry) {
                const verifiedExpiryMs = parseStrictIsoDateUtcMs(doc.verifiedEffectiveExpiryDate);
                return verifiedExpiryMs !== null && verifiedExpiryMs > todayUtcMs;
            }
            if (alertCodeUpper === 'CROSS_PILLAR_ROL_CONFLICT') {
                return (
                    String(doc.rolNacionalMinero || '').trim().length >= 4 ||
                    status === 'RESOLVED_BY_DOC'
                );
            }
            if (
                alertCodeUpper === 'CROSS_PILLAR_SURFACE_CONFLICT' ||
                alertCodeUpper === 'CROSS_PILLAR_PERTENENCIAS_CONFLICT'
            ) {
                const surf = Number(doc.surfaceHa);
                return (Number.isFinite(surf) && surf > 0) || status === 'RESOLVED_BY_DOC';
            }
            return true;
        });

        if (resolvedDoc) {
            const clarId = String(
                resolvedDoc.clarificationId || resolvedDoc._sourceLegalDocId || resolvedDoc.casSha256 || ''
            ).trim();
            resolvedAlertIds.push(alert.alertId);
            resolvedByDocAlertIds.push(alert.alertId);
            if (clarId) resolvedByDocMap[alert.alertId] = clarId;
            continue;
        }

        const latestAttachment = matchingDocs[matchingDocs.length - 1];
        const clarificationFilename = String(
            latestAttachment.filename || latestAttachment.documentTitle || ''
        ).trim();
        const clarificationDocId =
            String(
                latestAttachment.clarificationId ||
                    latestAttachment._sourceLegalDocId ||
                    latestAttachment.casSha256 ||
                    ''
            ).trim() || null;
        activeAlerts.push({
            ...alert,
            status: 'CLARIFIED_PENDING_REVIEW',
            clarificationDocId,
            metadata: {
                ...(alert.metadata || {}),
                hasClarificationAttachment: true,
                ...(clarificationFilename ? { clarificationFilename } : {}),
            },
        });
    }

    return { activeAlerts, resolvedAlertIds, resolvedByDocAlertIds, resolvedByDocMap };
}

/**
 * Evaluador puro determinista (sin I/O Firestore) reutilizable en pre-visualización,
 * pruebas unitarias y motor de reconciliación síncrono.
 */
