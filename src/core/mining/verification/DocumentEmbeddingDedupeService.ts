import {
    type EmbeddingOptions,
    ResilientAIClient,
} from '../../resilient-ai-client';

/**
 * Servicio de deduplicación y agrupación semántica de documentos mineros (Ola 5).
 *
 * Garantías ISO/IEC 27001 y Ley N° 21.719:
 * - Reutiliza `ResilientAIClient.embedText()` (`gemini-embedding-001` 768d) en `southamerica-west1`.
 * - Aislamiento estricto por `tenantId`: nunca compara ni mezcla vectores de tenants distintos.
 * - Detecta posibles versiones sucesivas / duplicados (`>= 0.92`) y agrupa anexos/adendas
 *   por afinidad semántica (`>= 0.82`).
 */

export const DOCUMENT_EMBEDDING_DIMENSION = 768;
export const DUPLICATE_OR_SUCCESSOR_THRESHOLD = 0.92;
export const AFFINITY_GROUP_THRESHOLD = 0.82;

export type DocumentEmbeddingFn = (
    text: string,
    options: EmbeddingOptions
) => Promise<number[]>;

export interface TenantScopedDocumentVector {
    documentId: string;
    tenantId: string;
    title?: string | null;
    category?: string | null;
    versionHint?: string | null;
    embedding: number[];
}

export interface DocumentSimilarityMatch {
    documentId: string;
    tenantId: string;
    title: string | null;
    category: string | null;
    similarity: number;
    relation: 'POSSIBLE_DUPLICATE_OR_SUCCESSOR' | 'RELATED_ADDENDUM_OR_ANNEX';
}

export interface FindMatchesInput {
    tenantId: string;
    candidate: TenantScopedDocumentVector;
    existing: TenantScopedDocumentVector[];
    duplicateThreshold?: number;
    affinityThreshold?: number;
    strictTenantAssertion?: boolean;
}

export interface FindMatchesResult {
    tenantId: string;
    candidateDocumentId: string;
    embeddingDimension: number;
    possibleDuplicatesOrSuccessors: DocumentSimilarityMatch[];
    relatedAddendaOrAnnexes: DocumentSimilarityMatch[];
    blockedCrossTenantCount: number;
}

export interface DocumentAffinityPair {
    sourceDocumentId: string;
    targetDocumentId: string;
    similarity: number;
    relation: 'POSSIBLE_DUPLICATE_OR_SUCCESSOR' | 'RELATED_ADDENDUM_OR_ANNEX';
}

export interface DocumentAffinityCluster {
    clusterId: string;
    tenantId: string;
    documentIds: string[];
    maxSimilarity: number;
    containsDuplicateOrSuccessor: boolean;
    pairs: DocumentAffinityPair[];
}

export interface ClusterDocumentsResult {
    tenantId: string;
    clusters: DocumentAffinityCluster[];
    duplicatePairs: DocumentAffinityPair[];
    affinityPairs: DocumentAffinityPair[];
    blockedCrossTenantCount: number;
}

export interface DocumentEmbeddingDedupeOptions {
    embedFn?: DocumentEmbeddingFn;
    outputDimensionality?: number;
    duplicateThreshold?: number;
    affinityThreshold?: number;
}

function assertValidTenantId(tenantId: string): string {
    const clean = String(tenantId || '').trim();
    if (!clean) {
        throw new Error(
            'TENANT_ID_REQUIRED: DocumentEmbeddingDedupeService exige aislamiento estricto por tenantId.'
        );
    }
    return clean;
}

function isValidNumericEmbedding(vec: unknown): vec is number[] {
    return (
        Array.isArray(vec) &&
        vec.length > 0 &&
        vec.every((n) => typeof n === 'number' && Number.isFinite(n))
    );
}

/**
 * Extrae el vector de embedding desde un documento `pillar_extraction_cache/{cacheDocId}`:
 * lee consistentemente desde la raíz (`data.embedding`) con fallback retrocompatible a `data.result?.embedding`.
 */
export function extractCacheDocumentEmbedding(
    data: Record<string, any> | null | undefined
): number[] | null {
    if (!data || typeof data !== 'object') return null;
    if (isValidNumericEmbedding(data.embedding)) {
        return data.embedding;
    }
    if (isValidNumericEmbedding(data.result?.embedding)) {
        return data.result.embedding;
    }
    return null;
}

/**
 * Construye el parche de persistencia en la raíz del documento `pillar_extraction_cache/{cacheDocId}`
 * para garantizar que el embedding exista desde el primer documento (sin deadlock de arranque en frío).
 */
export function buildCacheRootEmbeddingPatch(
    embedding: readonly number[] | null | undefined
): { embedding?: number[] } {
    if (!isValidNumericEmbedding(embedding)) return {};
    return { embedding: [...embedding] };
}

/**
 * Extrae los vectores del caché estrictamente acotados al `tenantId` indicado,
 * leyendo `data.embedding` en raíz con fallback a `data.result?.embedding` para docs existentes.
 */
export function extractTenantVectorsFromCacheDocs(
    tenantId: string,
    docs: ReadonlyArray<{ id?: string; data?: () => Record<string, any> | undefined } | Record<string, any>>
): TenantScopedDocumentVector[] {
    const cleanTenantId = assertValidTenantId(tenantId);
    if (!Array.isArray(docs) || docs.length === 0) return [];

    const out: TenantScopedDocumentVector[] = [];
    for (const d of docs) {
        if (!d || typeof d !== 'object') continue;
        const data = typeof (d as any).data === 'function' ? (d as any).data() : (d as Record<string, any>);
        if (!data || typeof data !== 'object') continue;
        if (String(data.tenantId || '').trim() !== cleanTenantId) continue;

        const embedding = extractCacheDocumentEmbedding(data);
        if (!embedding) continue;

        const docId = String(data.casSha256 || (d as any).id || '').trim();
        if (!docId) continue;

        out.push({
            documentId: docId,
            tenantId: cleanTenantId,
            title: data.result?.summaryTitle ?? data.summaryTitle ?? null,
            category: data.documentCategory ?? data.result?.documentCategory ?? null,
            embedding,
        });
    }
    return out;
}

/**
 * Similitud coseno pura entre dos vectores numéricos.
 * Lanza `EMBEDDING_DIMENSION_MISMATCH` si los tamaños no coinciden.
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
    if (a.length === 0 || b.length === 0) return 0;
    if (a.length !== b.length) {
        throw new Error(
            `EMBEDDING_DIMENSION_MISMATCH: Se recibieron vectores de dimensión ${a.length} y ${b.length}.`
        );
    }

    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
        const va = a[i];
        const vb = b[i];
        if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
        dot += va * vb;
        normA += va * va;
        normB += vb * vb;
    }

    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    if (denom === 0 || !Number.isFinite(denom)) return 0;
    const raw = dot / denom;
    if (raw > 1) return 1;
    if (raw < -1) return -1;
    return raw;
}

export class DocumentEmbeddingDedupeService {
    private readonly embedFn: DocumentEmbeddingFn;
    private readonly outputDimensionality: number;
    private readonly duplicateThreshold: number;
    private readonly affinityThreshold: number;

    constructor(options: DocumentEmbeddingDedupeOptions = {}) {
        this.embedFn =
            options.embedFn ||
            ((text, embedOpts) => ResilientAIClient.embedText(text, embedOpts));
        this.outputDimensionality =
            options.outputDimensionality || DOCUMENT_EMBEDDING_DIMENSION;
        this.duplicateThreshold =
            typeof options.duplicateThreshold === 'number'
                ? options.duplicateThreshold
                : DUPLICATE_OR_SUCCESSOR_THRESHOLD;
        this.affinityThreshold =
            typeof options.affinityThreshold === 'number'
                ? options.affinityThreshold
                : AFFINITY_GROUP_THRESHOLD;
    }

    /**
     * Genera el embedding 768d acotado estrictamente al `tenantId`.
     * La sanitización PII Ley N° 21.719 la aplica `ResilientAIClient.embedText`.
     */
    public async embedDocument(input: {
        tenantId: string;
        documentId: string;
        text: string;
        title?: string | null;
        category?: string | null;
        versionHint?: string | null;
        bypassCache?: boolean;
    }): Promise<TenantScopedDocumentVector> {
        const tenantId = assertValidTenantId(input.tenantId);
        const compositeText = [
            input.category ? `CATEGORIA: ${input.category}` : '',
            input.title ? `TITULO: ${input.title}` : '',
            String(input.text || '').trim(),
        ]
            .filter(Boolean)
            .join('\n')
            .slice(0, 16000);

        const embedding = await this.embedFn(compositeText, {
            tenantId,
            taskType: 'SEMANTIC_SIMILARITY',
            outputDimensionality: this.outputDimensionality,
            title: input.title || undefined,
            bypassCache: input.bypassCache,
        });

        return {
            documentId: String(input.documentId || '').trim(),
            tenantId,
            title: input.title ?? null,
            category: input.category ?? null,
            versionHint: input.versionHint ?? null,
            embedding,
        };
    }

    /**
     * Busca posibles versiones sucesivas/duplicados (`>= 0.92`) y anexos/adendas afines (`>= 0.82`)
     * estrictamente dentro del mismo `tenantId`.
     */
    public findVersionAndAffinityMatches(input: FindMatchesInput): FindMatchesResult {
        const tenantId = assertValidTenantId(input.tenantId);
        const candidateTenant = assertValidTenantId(input.candidate.tenantId);
        if (candidateTenant !== tenantId) {
            throw new Error(
                `CROSS_TENANT_ACCESS_BLOCKED: El documento candidato pertenece a otro tenant (${candidateTenant} != ${tenantId}).`
            );
        }

        const dupThreshold =
            typeof input.duplicateThreshold === 'number'
                ? input.duplicateThreshold
                : this.duplicateThreshold;
        const affThreshold =
            typeof input.affinityThreshold === 'number'
                ? input.affinityThreshold
                : this.affinityThreshold;

        const possibleDuplicatesOrSuccessors: DocumentSimilarityMatch[] = [];
        const relatedAddendaOrAnnexes: DocumentSimilarityMatch[] = [];
        let blockedCrossTenantCount = 0;

        for (const doc of input.existing) {
            const docTenant = String(doc.tenantId || '').trim();
            if (docTenant !== tenantId) {
                blockedCrossTenantCount += 1;
                if (input.strictTenantAssertion) {
                    throw new Error(
                        `CROSS_TENANT_ACCESS_BLOCKED: Registro ajeno bloqueado para ${doc.documentId}.`
                    );
                }
                continue;
            }
            if (doc.documentId === input.candidate.documentId) continue;

            const similarity = cosineSimilarity(input.candidate.embedding, doc.embedding);
            if (similarity >= dupThreshold) {
                possibleDuplicatesOrSuccessors.push({
                    documentId: doc.documentId,
                    tenantId,
                    title: doc.title ?? null,
                    category: doc.category ?? null,
                    similarity: Number(similarity.toFixed(6)),
                    relation: 'POSSIBLE_DUPLICATE_OR_SUCCESSOR',
                });
            } else if (similarity >= affThreshold) {
                relatedAddendaOrAnnexes.push({
                    documentId: doc.documentId,
                    tenantId,
                    title: doc.title ?? null,
                    category: doc.category ?? null,
                    similarity: Number(similarity.toFixed(6)),
                    relation: 'RELATED_ADDENDUM_OR_ANNEX',
                });
            }
        }

        possibleDuplicatesOrSuccessors.sort((a, b) => b.similarity - a.similarity);
        relatedAddendaOrAnnexes.sort((a, b) => b.similarity - a.similarity);

        return {
            tenantId,
            candidateDocumentId: input.candidate.documentId,
            embeddingDimension: input.candidate.embedding.length,
            possibleDuplicatesOrSuccessors,
            relatedAddendaOrAnnexes,
            blockedCrossTenantCount,
        };
    }

    /**
     * Agrupa documentos de un mismo `tenantId` en clusters semánticos (`>= 0.82`)
     * identificando pares de duplicado/versión sucesiva (`>= 0.92`).
     */
    public clusterDocumentsByAffinity(input: {
        tenantId: string;
        documents: TenantScopedDocumentVector[];
        duplicateThreshold?: number;
        affinityThreshold?: number;
        strictTenantAssertion?: boolean;
    }): ClusterDocumentsResult {
        const tenantId = assertValidTenantId(input.tenantId);
        const dupThreshold =
            typeof input.duplicateThreshold === 'number'
                ? input.duplicateThreshold
                : this.duplicateThreshold;
        const affThreshold =
            typeof input.affinityThreshold === 'number'
                ? input.affinityThreshold
                : this.affinityThreshold;

        const scopedDocs: TenantScopedDocumentVector[] = [];
        let blockedCrossTenantCount = 0;

        for (const doc of input.documents) {
            const docTenant = String(doc.tenantId || '').trim();
            if (docTenant !== tenantId) {
                blockedCrossTenantCount += 1;
                if (input.strictTenantAssertion) {
                    throw new Error(
                        `CROSS_TENANT_ACCESS_BLOCKED: Documento ajeno bloqueado para ${doc.documentId}.`
                    );
                }
                continue;
            }
            scopedDocs.push(doc);
        }

        const n = scopedDocs.length;
        const parent = Array.from({ length: n }, (_, i) => i);
        const find = (x: number): number => {
            while (parent[x] !== x) {
                parent[x] = parent[parent[x]];
                x = parent[x];
            }
            return x;
        };
        const union = (a: number, b: number) => {
            const ra = find(a);
            const rb = find(b);
            if (ra !== rb) parent[rb] = ra;
        };

        const duplicatePairs: DocumentAffinityPair[] = [];
        const affinityPairs: DocumentAffinityPair[] = [];
        const allPairs: DocumentAffinityPair[] = [];

        for (let i = 0; i < n; i++) {
            for (let j = i + 1; j < n; j++) {
                const sim = cosineSimilarity(
                    scopedDocs[i].embedding,
                    scopedDocs[j].embedding
                );
                if (sim >= affThreshold) {
                    union(i, j);
                    const rounded = Number(sim.toFixed(6));
                    const isDup = sim >= dupThreshold;
                    const pair: DocumentAffinityPair = {
                        sourceDocumentId: scopedDocs[i].documentId,
                        targetDocumentId: scopedDocs[j].documentId,
                        similarity: rounded,
                        relation: isDup
                            ? 'POSSIBLE_DUPLICATE_OR_SUCCESSOR'
                            : 'RELATED_ADDENDUM_OR_ANNEX',
                    };
                    allPairs.push(pair);
                    if (isDup) {
                        duplicatePairs.push(pair);
                    } else {
                        affinityPairs.push(pair);
                    }
                }
            }
        }

        const groups = new Map<number, TenantScopedDocumentVector[]>();
        for (let i = 0; i < n; i++) {
            const root = find(i);
            const list = groups.get(root) || [];
            list.push(scopedDocs[i]);
            groups.set(root, list);
        }

        const clusters: DocumentAffinityCluster[] = [];
        let clusterIdx = 1;
        for (const members of groups.values()) {
            const docIds = members.map((m) => m.documentId);
            const idSet = new Set(docIds);
            const clusterPairs = allPairs.filter(
                (p) => idSet.has(p.sourceDocumentId) && idSet.has(p.targetDocumentId)
            );
            const maxSimilarity =
                clusterPairs.length > 0
                    ? Math.max(...clusterPairs.map((p) => p.similarity))
                    : 1;
            clusters.push({
                clusterId: `cluster-${clusterIdx++}`,
                tenantId,
                documentIds: docIds,
                maxSimilarity,
                containsDuplicateOrSuccessor: clusterPairs.some(
                    (p) => p.relation === 'POSSIBLE_DUPLICATE_OR_SUCCESSOR'
                ),
                pairs: clusterPairs.sort((a, b) => b.similarity - a.similarity),
            });
        }

        clusters.sort((a, b) => b.documentIds.length - a.documentIds.length);
        duplicatePairs.sort((a, b) => b.similarity - a.similarity);
        affinityPairs.sort((a, b) => b.similarity - a.similarity);

        return {
            tenantId,
            clusters,
            duplicatePairs,
            affinityPairs,
            blockedCrossTenantCount,
        };
    }
}
