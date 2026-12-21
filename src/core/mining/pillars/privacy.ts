/**
 * MINREPORT — Fuente única server-side de privacidad económica (`legal_private` vs `OPERACIONES`).
 * Detecta y aísla términos económicos/financieros sensibles para que jamás se filtren a perfiles
 * de operación en terreno (`OPERATIONS_MANAGER`, `FIELD_WORKER`), bajo Ley N° 21.719.
 */

export const PRIVATE_ECONOMIC_PATTERN =
    /\b(?:USD|CLP|UF|BONOS?|LME|COCHILCO|LBMA|COMEX|QP|QUOTATIONAL\s+PERIOD|REFINACI[OÓ]N|PAGO\s+PROVISIONAL|CUENTA\s+CORRIENTE|INTER[EÉ]S|INTERESES|SPREAD|FOB|CIF)\b|US\$|\$|ANTICIPO|TC\s*\/\s*RC|MAQUILA|PENALIDAD\s+ECON|DEDUCCI[OÓ]N\s+METAL|PROVISIONALIDAD|TARIFA|PRECIO|REGAL[IÍ]A|ROYALTY|DESCUENTO|FACTOR\s+DE\s+PAGO|FLETE|CARGO\s+DE\s+TRATAMIENTO|LIQUIDACI[OÓ]N|ESCALADOR|RENTA\s+DE\s+ARRENDAMIENTO|CANON|\bCOMISI[OÓ]N\b(?!\s+(?:CHILENA|DE\s+EVALUACI[OÓ]N|REGIONAL)\b)/i;

export interface PrivacyInspectableFact {
    section?: string | null;
    label?: string | null;
    value?: string | null;
    unit?: string | null;
    isPrivateEconomic?: boolean | null;
}

export interface PrivacyInspectableSection {
    heading?: string | null;
    kind?: string | null;
    isPrivateEconomic?: boolean | null;
}

export function isPrivateEconomicText(text: string): boolean {
    if (!text) return false;
    return PRIVATE_ECONOMIC_PATTERN.test(text);
}

export function isPrivateEconomicFact(fact: PrivacyInspectableFact): boolean {
    if (fact.isPrivateEconomic === true) {
        return true;
    }
    const combined = [
        fact.section ?? '',
        fact.label ?? '',
        fact.value ?? '',
        fact.unit ?? '',
    ]
        .join(' ')
        .trim();
    return isPrivateEconomicText(combined);
}

export function isPrivateEconomicSection(section: PrivacyInspectableSection): boolean {
    if (section.isPrivateEconomic === true) {
        return true;
    }
    if (String(section.kind ?? '').trim().toUpperCase() === 'PRICING') {
        return true;
    }
    return isPrivateEconomicText(section.heading ?? '');
}

export function filterPublicFactsForOperations<T extends PrivacyInspectableFact>(
    facts: readonly T[]
): { publicFacts: T[]; privateFacts: T[] } {
    const publicFacts: T[] = [];
    const privateFacts: T[] = [];
    for (const fact of facts) {
        if (isPrivateEconomicFact(fact)) {
            privateFacts.push(fact);
        } else {
            publicFacts.push(fact);
        }
    }
    return { publicFacts, privateFacts };
}
