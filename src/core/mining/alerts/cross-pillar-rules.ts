import { parseChileanDecimalNumber } from '../ChileanLegalDateParser';
import {
    entityNamesMatchSignificantTokens,
    normalizeCommuneName,
    normalizeMiningText,
    sanitizeIdPart,
} from './alert-helpers';
import type { EvaluateProjectAlertsPureInput, PushAlertFn } from './types';

export interface CrossPillarRulesInput {
    tenures: NonNullable<EvaluateProjectAlertsPureInput['tenures']>;
    legalDocuments: NonNullable<EvaluateProjectAlertsPureInput['legalDocuments']>;
    pillarExtractions: NonNullable<EvaluateProjectAlertsPureInput['pillarExtractions']>;
    data: Record<string, any>;
    sernageomin: Record<string, any>;
    instrumentDigest: Record<string, any>;
    tenantId: string;
    projectId: string;
    pidKey: string;
    regulatoryStage: string;
    pushAlert: PushAlertFn;
}

export function evaluateCrossPillarAlerts(params: CrossPillarRulesInput): void {
    const {
        tenures,
        legalDocuments,
        pillarExtractions,
        data,
        sernageomin,
        instrumentDigest,
        tenantId,
        projectId,
        pidKey,
        regulatoryStage,
        pushAlert,
    } = params;

    // 9. Hipobaria Intermitente Crónica DS 594 (`>= 3.000 m.s.n.m.`, ATTENTION)
    const elevationRaw =
        typeof data.elevationM === 'number' && Number.isFinite(data.elevationM)
            ? data.elevationM
            : typeof data.geoFix?.altitudeM === 'number' && Number.isFinite(data.geoFix.altitudeM)
            ? data.geoFix.altitudeM
            : null;
    const isHipobariaActive =
        data.hipobariaDs594Active === true || (elevationRaw !== null && elevationRaw >= 3000);
    if (isHipobariaActive) {
        const elevText =
            elevationRaw !== null ? `${Math.round(elevationRaw)} m.s.n.m.` : '≥ 3.000 m.s.n.m.';
        const msg = `Faena en Gran Altitud (${elevText}): aplica vigilancia DS 594 Hipobaria Intermitente Crónica.`;
        pushAlert({
            alertId: `${pidKey}_ds594_hipobaria_3000m`,
            tenantId,
            projectId,
            category: 'DS594_HYPOBARIA',
            ruleCode: 'DS594_HYPOBARIA_3000M',
            severity: 'ATTENTION',
            blocking: false,
            remediationTab: 'UBICACION',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
        });
    }

    // 9b. Conflicto comunal cruzado entre pilares (`CROSS_PILLAR_COMMUNE_CONFLICT`, ATTENTION)
    const primaryTenureCommune = String(
        tenures[0]?.data?.commune ||
            data.crossPillarEvidence?.communeByPillar?.P1_CDV ||
            data.commune ||
            ''
    ).trim();
    const pecDeclaredCommune = String(
        sernageomin.siteCommuneDeclared ||
            instrumentDigest.siteCommuneDeclared ||
            data.siteCommuneDeclared ||
            data.crossPillarEvidence?.communeByPillar?.P4_INSTRUMENT ||
            ''
    ).trim();
    const normPrimaryCommune = normalizeCommuneName(primaryTenureCommune);
    const normPecCommune = normalizeCommuneName(pecDeclaredCommune);
    if (normPrimaryCommune && normPecCommune && normPrimaryCommune !== normPecCommune) {
        const msg = `Conflicto comunal entre pilares: instrumento SERNAGEOMIN declara ${pecDeclaredCommune} y CDV/faena declara ${primaryTenureCommune}.`.slice(
            0,
            220
        );
        pushAlert({
            alertId: `${pidKey}_cross_pillar_commune_conflict`,
            tenantId,
            projectId,
            category: 'CONCESSION_STATUS',
            ruleCode: 'CROSS_PILLAR_COMMUNE_CONFLICT',
            severity: 'ATTENTION',
            blocking: false,
            remediationTab: 'UBICACION',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: {
                cdvCommune: primaryTenureCommune,
                instrumentCommune: pecDeclaredCommune,
            },
        });
    }

    // 9c. Conflicto de ROL Nacional Minero entre pilares (`CROSS_PILLAR_ROL_CONFLICT`, CRITICAL no bloqueante)
    const normalizeRolComparable = (raw?: unknown): string =>
        String(raw || '')
            .replace(/[\s.-]/g, '')
            .trim()
            .toUpperCase();
    const rolDeclarations = new Map<string, { pillar: string; raw: string }>();
    const addRolDeclaration = (pillar: string, raw?: unknown) => {
        const s = String(raw || '').trim();
        const norm = normalizeRolComparable(s);
        if (!norm || norm.length < 4) return;
        if (!rolDeclarations.has(norm)) {
            rolDeclarations.set(norm, { pillar, raw: s });
        }
    };
    if (
        data.crossPillarEvidence?.rolByPillar &&
        typeof data.crossPillarEvidence.rolByPillar === 'object'
    ) {
        for (const [pKey, rVal] of Object.entries(data.crossPillarEvidence.rolByPillar)) {
            addRolDeclaration(pKey, rVal);
        }
    }
    for (const tenure of tenures) {
        addRolDeclaration('TENURE', tenure.data?.rolNacionalMinero);
        addRolDeclaration('P3_THIRD_PARTY', tenure.data?.thirdPartyContract?.rolNacionalMinero);
    }
    addRolDeclaration('P4_INSTRUMENT', instrumentDigest.rolNacionalMinero);
    if (Array.isArray(instrumentDigest.concessionsCovered)) {
        for (const cov of instrumentDigest.concessionsCovered) {
            addRolDeclaration('P4_INSTRUMENT', cov?.rolNacionalMinero);
        }
    }
    for (const docItem of legalDocuments) {
        const d = docItem.data || {};
        const cat = String(d.documentCategory || '').trim().toUpperCase();
        const sub = String(
            d.documentSubtype || d.structuredProposal?.tgrPatent?.documentSubtype || ''
        )
            .trim()
            .toUpperCase();
        if (cat === 'PATENTE_TGR' && sub === 'COMPROBANTE_TRANSACCION') continue;
        addRolDeclaration(
            cat || 'LEGAL_DOC',
            d.rolNacionalMinero ||
                d.structuredProposal?.tgrPatent?.rolNacionalMinero ||
                d.structuredProposal?.tenure?.rolNacionalMinero
        );
    }
    if (rolDeclarations.size >= 2) {
        const entries = Array.from(rolDeclarations.values());
        const detailStr = entries.map((e) => `${e.pillar}: ${e.raw}`).join(' vs ');
        const msg = `Conflicto de ROL Nacional Minero entre pilares (${detailStr}).`.slice(0, 220);
        pushAlert({
            alertId: `${pidKey}_cross_pillar_rol_conflict`,
            tenantId,
            projectId,
            category: 'TGR_PATENT',
            ruleCode: 'CROSS_PILLAR_ROL_CONFLICT',
            severity: 'CRITICAL',
            blocking: false,
            remediationTab: 'PATENTE',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: {
                rolDeclarations: entries,
            },
        });
    }

    // 9d. Coordenadas exactas de faena faltantes (`SITE_EXACT_COORDS_MISSING`, ATTENTION no bloqueante)
    const hasLocationFieldsDeclared =
        'geoFix' in data ||
        'hasExactLocation' in data ||
        'hasLocation' in data ||
        'locationPrecision' in data ||
        Boolean(String(data.commune || '').trim());
    const locationPrecisionUpper = String(data.locationPrecision || '').trim().toUpperCase();
    const hasValidGeoFixCoords = Boolean(
        data.geoFix &&
            typeof data.geoFix === 'object' &&
            typeof data.geoFix.lat === 'number' &&
            Number.isFinite(data.geoFix.lat) &&
            typeof data.geoFix.lng === 'number' &&
            Number.isFinite(data.geoFix.lng)
    );
    const hasExactLocationResolved =
        data.hasExactLocation === true ||
        (hasValidGeoFixCoords &&
            locationPrecisionUpper !== 'COMMUNE_CENTROID' &&
            locationPrecisionUpper !== 'NONE');

    if (hasLocationFieldsDeclared && !hasExactLocationResolved) {
        const msg =
            'Coordenadas exactas de la faena (UTM / GPS / KMZ) pendientes de acreditación: inteligencia geoespacial y emergencias en espera.';
        pushAlert({
            alertId: `${pidKey}_site_exact_coords_missing`,
            tenantId,
            projectId,
            category: 'CONCESSION_STATUS',
            ruleCode: 'SITE_EXACT_COORDS_MISSING',
            severity: 'ATTENTION',
            blocking: false,
            remediationTab: 'UBICACION',
            title: msg,
            summary: msg,
            dueDate: null,
            daysRemaining: null,
            status: 'OPEN',
            sourceRef: `project_profiles/${projectId}`,
            metadata: {
                locationPrecision: locationPrecisionUpper || 'NONE',
            },
        });
    }

    // 9e. Conflicto de superficie (`surfaceHa`) entre P1 / P2 / P4 (`CROSS_PILLAR_SURFACE_CONFLICT`)
    const surfaceByPillar: Record<string, number> = {};
    if (
        data.crossPillarEvidence?.surfaceByPillar &&
        typeof data.crossPillarEvidence.surfaceByPillar === 'object'
    ) {
        for (const [k, v] of Object.entries(data.crossPillarEvidence.surfaceByPillar)) {
            const n = Number(v);
            if (Number.isFinite(n) && n > 0) surfaceByPillar[k] = n;
        }
    }
    if (!surfaceByPillar.P1_CDV && tenures[0]?.data?.surfaceHa) {
        const n = Number(tenures[0].data.surfaceHa);
        if (Number.isFinite(n) && n > 0) surfaceByPillar.P1_CDV = n;
    }
    if (!surfaceByPillar.P4_INSTRUMENT && instrumentDigest.surfaceHa) {
        const n = Number(instrumentDigest.surfaceHa);
        if (Number.isFinite(n) && n > 0) surfaceByPillar.P4_INSTRUMENT = n;
    }
    for (const pe of pillarExtractions) {
        const d = pe.data || {};
        const p = String(d.pillar || '').toUpperCase();
        const surfCand = Number(
            d.structuredProposal?.tgrPatent?.surfaceHa ??
                d.structuredProposal?.tenure?.surfaceHa ??
                d.structuredProposal?.cdv?.concessions?.[0]?.surfaceHa ??
                d.instrumentDigest?.surfaceHa
        );
        if (Number.isFinite(surfCand) && surfCand > 0) {
            if (p.includes('TGR')) surfaceByPillar.P2_TGR_CERT = surfCand;
            else if (p.includes('CDV')) surfaceByPillar.P1_CDV = surfCand;
            else if (p.includes('SERN') || p.includes('INSTR')) surfaceByPillar.P4_INSTRUMENT = surfCand;
        }
    }
    const surfaceEntries = Object.entries(surfaceByPillar);
    if (surfaceEntries.length >= 2) {
        const vals = surfaceEntries.map(([, v]) => v);
        const minS = Math.min(...vals);
        const maxS = Math.max(...vals);
        const tol = Math.max(0.5, maxS * 0.01);
        if (maxS - minS > tol) {
            const detail = surfaceEntries.map(([p, v]) => `${p}: ${v} ha`).join(' vs ');
            const msg = `Conflicto de superficie entre pilares (${detail}).`.slice(0, 220);
            pushAlert({
                alertId: `${pidKey}_cross_pillar_surface_conflict`,
                tenantId,
                projectId,
                category: 'CROSS_PILLAR_CONFLICT',
                kind: 'CONFLICT_CROSS_PILLAR',
                ruleCode: 'CROSS_PILLAR_SURFACE_CONFLICT',
                pillarId: 'P8_GLOBAL',
                field: 'surfaceHa',
                severity: 'CRITICAL',
                blocking: false,
                blockingOperation: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { surfaceByPillar },
            });
        }
    }

    // 9f. Conflicto de cantidad de pertenencias entre P1 / P2 / P4 (`CROSS_PILLAR_PERTENENCIAS_CONFLICT`)
    const pertByPillar: Record<string, number> = {};
    if (
        data.crossPillarEvidence?.pertenenciasByPillar &&
        typeof data.crossPillarEvidence.pertenenciasByPillar === 'object'
    ) {
        for (const [k, v] of Object.entries(data.crossPillarEvidence.pertenenciasByPillar)) {
            const n = Math.round(Number(v));
            if (Number.isFinite(n) && n > 0) pertByPillar[k] = n;
        }
    }
    if (!pertByPillar.P1_CDV && tenures[0]?.data?.cantidadPertenencias) {
        const n = Math.round(Number(tenures[0].data.cantidadPertenencias));
        if (Number.isFinite(n) && n > 0) pertByPillar.P1_CDV = n;
    }
    if (!pertByPillar.P2_TGR_CERT && tenures[0]?.data?.tgrCantidadPertenencias) {
        const n = Math.round(Number(tenures[0].data.tgrCantidadPertenencias));
        if (Number.isFinite(n) && n > 0) pertByPillar.P2_TGR_CERT = n;
    }
    const pertEntries = Object.entries(pertByPillar);
    if (pertEntries.length >= 2) {
        const uniquePerts = new Set(pertEntries.map(([, v]) => v));
        if (uniquePerts.size >= 2) {
            const detail = pertEntries.map(([p, v]) => `${p}: ${v}`).join(' vs ');
            const msg = `Conflicto de cantidad de pertenencias entre pilares (${detail}).`.slice(0, 220);
            pushAlert({
                alertId: `${pidKey}_cross_pillar_pertenencias_conflict`,
                tenantId,
                projectId,
                category: 'CROSS_PILLAR_CONFLICT',
                kind: 'CONFLICT_CROSS_PILLAR',
                ruleCode: 'CROSS_PILLAR_PERTENENCIAS_CONFLICT',
                pillarId: 'P8_GLOBAL',
                field: 'cantidadPertenencias',
                severity: 'ATTENTION',
                blocking: false,
                blockingOperation: false,
                remediationTab: 'PATENTE',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { pertenenciasByPillar: pertByPillar },
            });
        }
    }

    // 9g. Conflicto de titular cruzado (CDV vs P4/P5/P2 cuando está explícito en `crossPillarEvidence.ownerByPillar`)
    const ownerByPillar: Record<string, string> = {};
    if (
        data.crossPillarEvidence?.ownerByPillar &&
        typeof data.crossPillarEvidence.ownerByPillar === 'object'
    ) {
        for (const [k, v] of Object.entries(data.crossPillarEvidence.ownerByPillar)) {
            const s = String(v || '').trim();
            if (s) ownerByPillar[k] = s;
        }
    }
    const cdvOwner = ownerByPillar.P1_CDV || String(tenures[0]?.data?.registeredOwnerName || '').trim();
    if (cdvOwner) {
        const discordantOwners: string[] = [];
        for (const [pKey, pOwner] of Object.entries(ownerByPillar)) {
            if (pKey === 'P1_CDV') continue;
            if (!entityNamesMatchSignificantTokens(cdvOwner, pOwner)) {
                discordantOwners.push(`${pKey}: ${pOwner}`);
            }
        }
        if (discordantOwners.length > 0) {
            const msg = `Conflicto de titularidad cruzada: P1_CDV (${cdvOwner}) vs ${discordantOwners.join(' | ')}.`.slice(
                0,
                220
            );
            pushAlert({
                alertId: `${pidKey}_cross_pillar_owner_conflict`,
                tenantId,
                projectId,
                category: 'CROSS_PILLAR_CONFLICT',
                kind: 'CONFLICT_CROSS_PILLAR',
                ruleCode: 'CROSS_PILLAR_OWNER_CONFLICT',
                pillarId: 'P8_GLOBAL',
                field: 'registeredOwnerName',
                severity: 'CRITICAL',
                blocking: false,
                blockingOperation: false,
                remediationTab: 'DOMINIO',
                title: msg,
                summary: msg,
                dueDate: null,
                daysRemaining: null,
                status: 'OPEN',
                sourceRef: `project_profiles/${projectId}`,
                metadata: { cdvOwner, ownerByPillar },
            });
        }
    }

}
