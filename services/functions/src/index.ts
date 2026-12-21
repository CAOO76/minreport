import * as crypto from "crypto";
import * as admin from "firebase-admin";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import * as logger from "firebase-functions/logger";

/**
 * Healthcheck soberano minimalista de Cloud Functions Gen 2 (`southamerica-west1`).
 */
export const systemHealthCheck = onRequest(
    {
        region: "southamerica-west1",
        cors: ["https://minreport.com", "https://www.minreport.com", "https://minreport-access.web.app"],
        maxInstances: 5,
        memory: "256MiB",
        timeoutSeconds: 30,
    },
    (request, response) => {
        if (request.method !== "GET" && request.method !== "HEAD") {
            response.status(405).json({ error: "METHOD_NOT_ALLOWED" });
            return;
        }

        const payload = {
            service: "minreport-functions-gen2",
            region: "southamerica-west1",
            timestamp: new Date().toISOString(),
        };

        logger.info("MINREPORT systemHealthCheck ejecutado", {
            region: payload.region,
            method: request.method,
        });

        response.status(200).json(payload);
    }
);

// ---------------------------------------------------------------------------
// MINREPORT · ABASTECIMIENTO — Cloud Scheduler Gen 2 (`southamerica-west1`)
// 100% auto-contenido (sin imports relativos externos a `services/functions/src`)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const LEY19983_RCV_DEADLINE_DAYS = 8;
const LEY21719_MIN_K_ANONYMITY = 5;
const DEFAULT_SCHEDULER_QUERY_LIMIT = 500;

export interface MinimalFirestoreDocSnapshot {
    id: string;
    ref: {
        set: (data: Record<string, unknown>, options?: { merge?: boolean }) => Promise<unknown>;
        delete: () => Promise<unknown>;
        collection?: (subName: string) => MinimalFirestoreCollectionLike;
    };
    data: () => Record<string, unknown> | undefined;
}

export interface MinimalFirestoreQueryLike {
    where: (field: string, op: "==", value: unknown) => MinimalFirestoreQueryLike;
    limit: (n: number) => MinimalFirestoreQueryLike;
    get: () => Promise<{ docs: MinimalFirestoreDocSnapshot[] }>;
}

export interface MinimalFirestoreCollectionLike extends MinimalFirestoreQueryLike {
    doc: (docId: string) => {
        set: (data: Record<string, unknown>, options?: { merge?: boolean }) => Promise<unknown>;
    };
}

export interface MinimalFirestoreLike {
    collection: (name: string) => MinimalFirestoreCollectionLike;
}

export interface SiiRcvDeadlineAlertSummary {
    scannedCount: number;
    ignoredNonEligibleCount: number;
    day5Warnings: number;
    day7Criticals: number;
    expired8dCount: number;
    skippedDuplicateAlerts: number;
    alertedDocIds: string[];
}

export type MarketSignalPurgeReason =
    | "K_BELOW_5"
    | "OPT_IN_UNVERIFIED"
    | "TTL_EXPIRED"
    | "SANDBOX_CONTAMINATION";

export interface MarketSignalMaintenanceSummary {
    scannedCount: number;
    retainedCount: number;
    purgedCount: number;
    purgedSignals: Array<{ signalId: string; reasons: MarketSignalPurgeReason[] }>;
}

function getDefaultFirestore(): MinimalFirestoreLike {
    if (admin.apps.length === 0) {
        admin.initializeApp();
    }
    return admin.firestore() as unknown as MinimalFirestoreLike;
}

function parseIssueDateUtcMs(rawIssueDate: unknown): number | null {
    const str = String(rawIssueDate || "").trim();
    const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!match) {
        return null;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
        return null;
    }
    return Date.UTC(year, month - 1, day);
}

function toEpochMs(value: unknown): number {
    if (typeof value === "number" && Number.isFinite(value)) {
        return value;
    }
    if (value && typeof value === "object") {
        const maybeTs = value as { toMillis?: () => number; _seconds?: number; seconds?: number };
        if (typeof maybeTs.toMillis === "function") {
            return maybeTs.toMillis();
        }
        if (typeof maybeTs._seconds === "number") {
            return maybeTs._seconds * 1000;
        }
        if (typeof maybeTs.seconds === "number") {
            return maybeTs.seconds * 1000;
        }
    }
    if (typeof value === "string" && value.trim()) {
        const parsed = Date.parse(value.trim());
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
    return 0;
}

function toEndOfDayUtcMs(value: unknown): number {
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
            const parsed = Date.parse(`${trimmed}T23:59:59.999Z`);
            if (Number.isFinite(parsed)) {
                return parsed;
            }
        }
    }
    return toEpochMs(value);
}

const AUDIT_GENESIS_PREV_HASH = "0".repeat(64);
const SIX_YEARS_MS = 6 * 365 * 24 * 60 * 60 * 1000;

function canonicalizeAuditValue(value: unknown): unknown {
    if (value === undefined) return null;
    if (value === null || typeof value !== "object") {
        if (typeof value === "number" && !Number.isFinite(value)) return null;
        return value;
    }
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map((item) => canonicalizeAuditValue(item));
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record)
        .filter((k) => record[k] !== undefined)
        .sort();
    const result: Record<string, unknown> = {};
    for (const key of sortedKeys) {
        result[key] = canonicalizeAuditValue(record[key]);
    }
    return result;
}

function canonicalAuditJsonStringify(payload: Record<string, unknown>): string {
    return JSON.stringify(canonicalizeAuditValue(payload));
}

function resolveAuditShardId(tenantId?: string | null): string {
    const clean = String(tenantId || "").trim();
    if (
        !clean ||
        clean.toLowerCase() === "global" ||
        clean === "dev-master-sandbox" ||
        clean === "admin-master-console"
    ) {
        return "global";
    }
    const safe = clean.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 96);
    return safe ? `tenant_${safe}` : "global";
}

async function recordChainedAuditLedgerEntry(
    firestoreDb: MinimalFirestoreLike & {
        runTransaction?: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
    },
    fallbackHeads: Map<string, { seq: number; lastHash: string }>,
    params: {
        docId: string;
        tenantId: string;
        actorUid: string;
        actorEmail: string;
        action: string;
        module: string;
        targetEntity: string;
        details: Record<string, unknown>;
        timestamp: number;
        createdAtIso: string;
    }
): Promise<void> {
    const shardId = resolveAuditShardId(params.tenantId);
    const sanitizedDetails = JSON.parse(
        canonicalAuditJsonStringify(params.details || {})
    ) as Record<string, unknown>;
    const ipAddress = "127.0.0.1";
    const retentionUntil = new Date(params.timestamp + SIX_YEARS_MS).toISOString();

    const buildRecord = (seq: number, prevHash: string) => {
        const canonicalPayload = canonicalAuditJsonStringify({
            v: 1,
            seq,
            tenantId: params.tenantId,
            actorUid: params.actorUid,
            actorEmail: params.actorEmail,
            action: params.action,
            module: params.module,
            targetEntity: params.targetEntity,
            ipAddress,
            timestamp: params.timestamp,
            details: sanitizedDetails,
        });
        const entryHash = crypto
            .createHash("sha256")
            .update(`${prevHash}${canonicalPayload}`, "utf8")
            .digest("hex");

        return {
            entryHash,
            ledgerDoc: {
                id: params.docId,
                shardId,
                seq,
                prevHash,
                entryHash,
                chainVersion: 1,
                tenantId: params.tenantId,
                actorUid: params.actorUid,
                actorEmail: params.actorEmail,
                action: params.action,
                module: params.module,
                targetEntity: params.targetEntity,
                details: sanitizedDetails,
                ipAddress,
                timestamp: params.timestamp,
                retentionUntil,
                createdAt: params.createdAtIso,
                immutable: true,
            },
            headDoc: {
                shardId,
                seq,
                lastHash: entryHash,
                lastEntryId: params.docId,
                updatedAt: params.timestamp,
            },
        };
    };

    if (typeof firestoreDb.runTransaction === "function") {
        const rawDb = firestoreDb as unknown as admin.firestore.Firestore;
        const headRef = rawDb.collection("audit_ledger_head").doc(shardId);
        const docRef = rawDb.collection("audit_ledger").doc(params.docId);
        await rawDb.runTransaction(async (tx) => {
            const headSnap = await tx.get(headRef);
            const headData = headSnap.exists ? headSnap.data() || {} : {};
            const prevSeq =
                typeof headData.seq === "number" && Number.isInteger(headData.seq)
                    ? headData.seq
                    : 0;
            const prevHash =
                typeof headData.lastHash === "string" && /^[a-f0-9]{64}$/i.test(headData.lastHash)
                    ? headData.lastHash
                    : AUDIT_GENESIS_PREV_HASH;
            const built = buildRecord(prevSeq + 1, prevHash);
            tx.set(docRef, built.ledgerDoc);
            tx.set(headRef, built.headDoc, { merge: true });
        });
        return;
    }

    const prevHead = fallbackHeads.get(shardId) || { seq: 0, lastHash: AUDIT_GENESIS_PREV_HASH };
    const built = buildRecord(prevHead.seq + 1, prevHead.lastHash);
    fallbackHeads.set(shardId, { seq: built.headDoc.seq, lastHash: built.entryHash });
    await firestoreDb.collection("audit_ledger").doc(params.docId).set(built.ledgerDoc);
    await firestoreDb.collection("audit_ledger_head").doc(shardId).set(built.headDoc, { merge: true });
}

function isSandboxIdentifier(raw: unknown): boolean {
    const val = String(raw || "").trim().toLowerCase();
    if (!val) {
        return false;
    }
    return (
        val.startsWith("pilot-") ||
        val.startsWith("edu-") ||
        val === "dev-master-sandbox" ||
        val.includes("dev-master-sandbox") ||
        val.includes("pilot-") ||
        val.includes("edu-sandbox")
    );
}

function hasSandboxContamination(signalId: string, data: Record<string, unknown>): boolean {
    if (isSandboxIdentifier(signalId)) {
        return true;
    }
    if (data.isSandbox === true || data.isEduSandbox === true || data.isTestPilot === true) {
        return true;
    }
    const scalarFields = ["tenantId", "accountId", "siteId", "districtCode", "sourceTenantId"];
    for (const field of scalarFields) {
        if (isSandboxIdentifier(data[field])) {
            return true;
        }
    }
    const arrayFields = ["tenantIds", "sourceTenantIds", "participatingTenantIds", "siteIds"];
    for (const field of arrayFields) {
        const list = data[field];
        if (Array.isArray(list) && list.some((entry) => isSandboxIdentifier(entry))) {
            return true;
        }
    }
    return false;
}

/**
 * Lógica pura y testeable del Semáforo Ley N° 19.983 (RCV 8 días para DTE 33 y 34):
 * - Día 5 (`daysElapsed === 5` / `daysRemaining === 3`): alerta `RCV_DAY_5_WARNING`.
 * - Día 7 (`daysElapsed === 7` / `daysRemaining === 1`): alerta crítica `RCV_DAY_7_CRITICAL`.
 * - Día >= 8 (`daysRemaining <= 0`): marca `rcvStatus: 'AUTO_ACCEPTED_EXPIRED'` + alerta `RCV_EXPIRED_8D`.
 * - Idempotente por `rcvAlertsSent`; ignora DTE 39, 41, 52, 61 y 0; cero PII en `supply_policy_audit`.
 */
export async function evaluateSiiRcvDeadlineAlerts(
    firestoreDb: MinimalFirestoreLike,
    options?: { nowMs?: number; limit?: number }
): Promise<SiiRcvDeadlineAlertSummary> {
    const nowMs =
        typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
            ? options.nowMs
            : Date.now();
    const limit =
        typeof options?.limit === "number" && options.limit > 0
            ? Math.min(500, Math.floor(options.limit))
            : DEFAULT_SCHEDULER_QUERY_LIMIT;
    const nowDate = new Date(nowMs);
    const todayUtcMs = Date.UTC(
        nowDate.getUTCFullYear(),
        nowDate.getUTCMonth(),
        nowDate.getUTCDate()
    );
    const nowIso = nowDate.toISOString();

    const [reviewSnap, acceptanceSnap] = await Promise.all([
        firestoreDb
            .collection("supply_sii_documents")
            .where("rcvStatus", "==", "PENDING_REVIEW")
            .limit(limit)
            .get(),
        firestoreDb
            .collection("supply_sii_documents")
            .where("rcvStatus", "==", "PENDING_ACCEPTANCE")
            .limit(limit)
            .get(),
    ]);

    const seenIds = new Set<string>();
    const docs: MinimalFirestoreDocSnapshot[] = [];
    for (const doc of [...reviewSnap.docs, ...acceptanceSnap.docs]) {
        if (!seenIds.has(doc.id) && docs.length < limit) {
            seenIds.add(doc.id);
            docs.push(doc);
        }
    }

    const summary: SiiRcvDeadlineAlertSummary = {
        scannedCount: docs.length,
        ignoredNonEligibleCount: 0,
        day5Warnings: 0,
        day7Criticals: 0,
        expired8dCount: 0,
        skippedDuplicateAlerts: 0,
        alertedDocIds: [],
    };

    for (const doc of docs) {
        const data = doc.data() || {};
        const dteType = Number(data.documentType ?? data.dteType ?? 0);

        // Ley N° 19.983 (plazo 8 días RCV) aplica exclusivamente a Factura Afecta (33) y Factura Exenta (34)
        if (dteType !== 33 && dteType !== 34) {
            summary.ignoredNonEligibleCount += 1;
            continue;
        }

        const issueUtcMs = parseIssueDateUtcMs(data.issueDate);
        if (issueUtcMs === null) {
            summary.ignoredNonEligibleCount += 1;
            continue;
        }

        const daysElapsed = Math.floor((todayUtcMs - issueUtcMs) / DAY_MS);
        const daysRemaining = LEY19983_RCV_DEADLINE_DAYS - daysElapsed;
        const sentAlerts = new Set<string>(
            Array.isArray(data.rcvAlertsSent)
                ? data.rcvAlertsSent.map((v) => String(v))
                : []
        );

        let policyCode: "RCV_DAY_5_WARNING" | "RCV_DAY_7_CRITICAL" | "RCV_EXPIRED_8D" | null = null;
        let severity: "HIGH" | "CRITICAL" = "HIGH";
        let nextRcvStatus: string | null = null;

        if (daysRemaining <= 0) {
            policyCode = "RCV_EXPIRED_8D";
            severity = "CRITICAL";
            nextRcvStatus = "AUTO_ACCEPTED_EXPIRED";
        } else if (daysElapsed === 7 || daysRemaining === 1) {
            policyCode = "RCV_DAY_7_CRITICAL";
            severity = "CRITICAL";
        } else if (daysElapsed === 5 || daysRemaining === 3) {
            policyCode = "RCV_DAY_5_WARNING";
            severity = "HIGH";
        }

        if (!policyCode) {
            continue;
        }

        if (sentAlerts.has(policyCode)) {
            summary.skippedDuplicateAlerts += 1;
            continue;
        }

        sentAlerts.add(policyCode);
        const tenantId = String(data.tenantId || "unknown");
        const siteId = typeof data.siteId === "string" ? data.siteId : undefined;
        const auditId = `paud_rcv_${nowMs.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

        await firestoreDb
            .collection("supply_policy_audit")
            .doc(auditId)
            .set({
                auditId,
                tenantId,
                ...(siteId ? { siteId } : {}),
                actorUid: "system:supplySiiRcvDeadlineMonitor",
                eventType: "SII_FISCAL_WARNING",
                policyCode,
                severity,
                entityId: doc.id,
                details: {
                    documentType: dteType,
                    folio: Number(data.folio || 0),
                    issueDate: String(data.issueDate || ""),
                    daysElapsed,
                    daysRemaining: Math.max(0, daysRemaining),
                    lawReference: "LEY_19983_RCV_8D",
                },
                createdAt: nowIso,
            });

        const docPatch: Record<string, unknown> = {
            rcvAlertsSent: Array.from(sentAlerts),
            rcvDaysRemaining: Math.max(0, daysRemaining),
            updatedAt: nowIso,
        };
        if (nextRcvStatus) {
            docPatch.rcvStatus = nextRcvStatus;
        }

        await doc.ref.set(docPatch, { merge: true });

        if (policyCode === "RCV_DAY_5_WARNING") {
            summary.day5Warnings += 1;
        } else if (policyCode === "RCV_DAY_7_CRITICAL") {
            summary.day7Criticals += 1;
        } else {
            summary.expired8dCount += 1;
        }
        summary.alertedDocIds.push(doc.id);
    }

    return summary;
}

/**
 * Lógica pura y testeable de mantenimiento continuo `k >= 5` y Ley N° 21.719 en `market_demand_signals`:
 * purga señales con `participatingEntitiesCount < 5`, `optInVerified !== true`, expiradas por `ttlExpiresAt`
 * o con cualquier rastro de sandbox (`pilot-*`, `dev-master-sandbox`, `edu-*`).
 */
export async function maintainMarketDemandSignalsK5(
    firestoreDb: MinimalFirestoreLike,
    options?: { nowMs?: number; limit?: number }
): Promise<MarketSignalMaintenanceSummary> {
    const nowMs =
        typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
            ? options.nowMs
            : Date.now();
    const limit =
        typeof options?.limit === "number" && options.limit > 0
            ? Math.min(500, Math.floor(options.limit))
            : DEFAULT_SCHEDULER_QUERY_LIMIT;

    const snap = await firestoreDb
        .collection("market_demand_signals")
        .limit(limit)
        .get();

    const summary: MarketSignalMaintenanceSummary = {
        scannedCount: snap.docs.length,
        retainedCount: 0,
        purgedCount: 0,
        purgedSignals: [],
    };

    for (const doc of snap.docs) {
        const data = doc.data() || {};
        const reasons: MarketSignalPurgeReason[] = [];

        const participatingCount = Number(data.participatingEntitiesCount ?? 0);
        if (!Number.isFinite(participatingCount) || participatingCount < LEY21719_MIN_K_ANONYMITY) {
            reasons.push("K_BELOW_5");
        }

        if (data.optInVerified !== true) {
            reasons.push("OPT_IN_UNVERIFIED");
        }

        const ttlMs = toEpochMs(data.ttlExpiresAt);
        if (ttlMs > 0 && ttlMs <= nowMs) {
            reasons.push("TTL_EXPIRED");
        }

        if (hasSandboxContamination(doc.id, data)) {
            reasons.push("SANDBOX_CONTAMINATION");
        }

        if (reasons.length > 0) {
            await doc.ref.delete();
            summary.purgedCount += 1;
            summary.purgedSignals.push({ signalId: doc.id, reasons });
        } else {
            summary.retainedCount += 1;
        }
    }

    return summary;
}

/**
 * Cloud Scheduler Gen 2 (`southamerica-west1`) — Semáforo Diario RCV 8 Días (Ley N° 19.983).
 */
export const supplySiiRcvDeadlineMonitor = onSchedule(
    {
        schedule: "0 8 * * *",
        timeZone: "America/Santiago",
        region: "southamerica-west1",
        maxInstances: 2,
        memory: "256MiB",
        timeoutSeconds: 120,
        retryCount: 3,
    },
    async () => {
        const result = await evaluateSiiRcvDeadlineAlerts(getDefaultFirestore());
        logger.info("MINREPORT supplySiiRcvDeadlineMonitor ejecutado", result);
    }
);

/**
 * Cloud Scheduler Gen 2 (`southamerica-west1`) — Higiene Diaria `market_demand_signals` (`k >= 5` Ley N° 21.719).
 */
export const supplyMarketDemandSignalsMaintainer = onSchedule(
    {
        schedule: "0 3 * * *",
        timeZone: "America/Santiago",
        region: "southamerica-west1",
        maxInstances: 2,
        memory: "256MiB",
        timeoutSeconds: 120,
        retryCount: 3,
    },
    async () => {
        const result = await maintainMarketDemandSignalsK5(getDefaultFirestore());
        logger.info("MINREPORT supplyMarketDemandSignalsMaintainer ejecutado", result);
    }
);

// ---------------------------------------------------------------------------
// MINREPORT · PROYECTOS MINEROS B2B CHILE — Motor de Alertas Regulatorias & Comerciales
// Cloud Scheduler Gen 2 (`southamerica-west1`, diario)
// ---------------------------------------------------------------------------

export type MiningComplianceAlertCategory =
    | "SERNAGEOMIN_RESOLUTION"
    | "THIRD_PARTY_CONTRACT"
    | "CDV_ENAMI_AGING"
    | "ENAMI_PADRON"
    | "BUYER_CONTRACT_DEADLINE"
    | "TGR_PATENT"
    | "SIMIN_MONTHLY"
    | "TEMP_SUSPENSION_CLOSURE"
    | "ACTING_MANAGER_EXPIRY"
    | "CONCESSION_STATUS"
    | "EFFECTIVE_VALIDITY"
    | "DS594_HYPOBARIA"
    | "LEGAL_DOCUMENT_DEADLINE";

export type MiningComplianceAlertSeverity = "NOMINAL" | "ATTENTION" | "CRITICAL";

export interface GeneratedMiningComplianceAlert {
    alertId: string;
    projectId: string;
    tenantId: string;
    category: MiningComplianceAlertCategory;
    ruleCode: string;
    severity: MiningComplianceAlertSeverity;
    blocking?: boolean;
    title: string;
    dueDate: string | null;
    daysRemaining: number | null;
    status: "OPEN";
    summary: string;
    sourceRef?: string;
    sourceEntityId?: string;
    sourcePage?: number;
}

export interface MiningComplianceAlertSummary {
    scannedProjects: number;
    alertsGenerated: number;
    titleExpiredTransitions: number;
    actingManagersExpired: number;
    alerts: GeneratedMiningComplianceAlert[];
}

function formatUtcDateIso(utcMs: number): string {
    return new Date(utcMs).toISOString().slice(0, 10);
}

function sanitizeAlertIdPart(raw: string): string {
    return String(raw || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "_")
        .slice(0, 48);
}

async function readOptionalSubcollectionDocs(
    projectDoc: MinimalFirestoreDocSnapshot,
    subName: string,
    inlineFallback: unknown
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
    if (typeof projectDoc.ref.collection === "function") {
        try {
            const snap = await projectDoc.ref.collection(subName).limit(200).get();
            if (snap && Array.isArray(snap.docs) && snap.docs.length > 0) {
                return snap.docs.map((d) => ({ id: d.id, data: d.data() || {} }));
            }
        } catch {
            // Fallback a arreglo inline si la subcolección no existe en mock
        }
    }
    if (Array.isArray(inlineFallback)) {
        return inlineFallback
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
            .map((item, idx) => ({
                id: String(item.id || item.tenureId || item.digestId || `${subName}_${idx}`),
                data: item,
            }));
    }
    return [];
}

/**
 * Motor determinista y testeable de cumplimiento regulatorio minero Chile (`evaluateMiningComplianceAlerts`):
 * 1. Resoluciones SERNAGEOMIN (DM / PM / Vida Útil): 180 / 90 / 30 / <=15 días / vencida.
 * 2. Contratos de Terceros (Arriendo / Pirquén / Opción): 90 / 60 / 30 días ➔ `TITLE_EXPIRED` al vencer.
 * 3. Antigüedad CDV para ENAMI: alerta preventiva día 75 (tope 90 días).
 * 4. Padrón Minero ENAMI: 60 / 30 / 15 días antes de su vencimiento semestral.
 * 5. Vencimientos dinámicos `extractedDeadlines[]` de poderes de compra (caso a caso).
 * 6. Patente Minera TGR: 15 ene / 15 feb (rebaja 1 mar) y 1 / 15 / 25 mar (vencimiento 31 mar).
 * 7. Reportabilidad Mensual SIMIN (E-100/E-200/E-300): días 5 / 10 / 13 (plazo legal día 15).
 * 8. Paralización Temporal Art. 24 Ley 20.551 (18 / 54 meses) y Auditoría/Garantía cierre (>10.000 tpm, 180/90d).
 * 9. Auto-expiración de `actingManagerUid` al vencer `actingValidUntil`, sellando `audit_ledger`.
 */
export async function evaluateMiningComplianceAlerts(
    firestoreDb: MinimalFirestoreLike,
    options?: { nowMs?: number; limit?: number }
): Promise<MiningComplianceAlertSummary> {
    const nowMs =
        typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
            ? options.nowMs
            : Date.now();
    const limit =
        typeof options?.limit === "number" && options.limit > 0
            ? Math.min(500, Math.floor(options.limit))
            : DEFAULT_SCHEDULER_QUERY_LIMIT;

    const nowDate = new Date(nowMs);
    const currentYear = nowDate.getUTCFullYear();
    const currentMonth = nowDate.getUTCMonth() + 1; // 1..12
    const currentDay = nowDate.getUTCDate(); // 1..31
    const todayUtcMs = Date.UTC(currentYear, nowDate.getUTCMonth(), currentDay);
    const nowIso = nowDate.toISOString();

    const projectsSnap = await firestoreDb
        .collection("project_profiles")
        .limit(limit)
        .get();

    const summary: MiningComplianceAlertSummary = {
        scannedProjects: projectsSnap.docs.length,
        alertsGenerated: 0,
        titleExpiredTransitions: 0,
        actingManagersExpired: 0,
        alerts: [],
    };
    const fallbackAuditHeads = new Map<string, { seq: number; lastHash: string }>();

    const persistAlert = async (
        projectDoc: MinimalFirestoreDocSnapshot,
        alert: GeneratedMiningComplianceAlert,
        projectAlertsSink?: GeneratedMiningComplianceAlert[]
    ) => {
        const alertPayload: Record<string, unknown> = {
            ...alert,
            status: "OPEN",
            evaluatedAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
        };

        if (typeof projectDoc.ref.collection === "function") {
            await projectDoc.ref
                .collection("compliance_alerts")
                .doc(alert.alertId)
                .set(alertPayload, { merge: true });
        } else {
            await firestoreDb
                .collection("mining_compliance_alerts")
                .doc(alert.alertId)
                .set(alertPayload, { merge: true });
        }

        summary.alertsGenerated += 1;
        summary.alerts.push(alert);
        if (projectAlertsSink) {
            projectAlertsSink.push(alert);
        }
    };

    for (const projectDoc of projectsSnap.docs) {
        const data = projectDoc.data() || {};
        const projectId = projectDoc.id;
        const tenantId = String(data.tenantId || data.accountId || "").trim();
        if (!tenantId || isSandboxIdentifier(tenantId)) {
            continue;
        }

        const operationalStatus = String(data.operationalStatus || "ACTIVE").trim().toUpperCase();
        const regulatoryStage = String(data.regulatoryStage || "DESIGN_NO_EXPLOITATION").trim().toUpperCase();
        if (operationalStatus === "CLOSED") {
            continue;
        }

        const sernageomin = (data.sernageomin && typeof data.sernageomin === "object"
            ? data.sernageomin
            : {}) as Record<string, unknown>;
        const instrumentDigest = (data.instrumentDigest && typeof data.instrumentDigest === "object"
            ? data.instrumentDigest
            : {}) as Record<string, unknown>;
        const enamiPadron = (data.enamiPadron && typeof data.enamiPadron === "object"
            ? data.enamiPadron
            : {}) as Record<string, unknown>;

        const projectAlerts: GeneratedMiningComplianceAlert[] = [];
        const emitProjectAlert = (alert: GeneratedMiningComplianceAlert) =>
            persistAlert(projectDoc, alert, projectAlerts);

        const projectPatch: Record<string, unknown> = {};
        let shouldTransitionTitleExpired = false;
        let titleExpiredReason = "";

        // 1. Resoluciones SERNAGEOMIN (PEC / DM / PM / Vida Útil): 180 / 90 / 30 / <=15d / vencida
        const sernageominExpiryRaw =
            sernageomin.expiryDate ??
            instrumentDigest.expiryDate ??
            sernageomin.permitExpiryDate ??
            sernageomin.usefulLifeExpiryDate ??
            sernageomin.resolutionExpiryDate ??
            data.permitExpiryDate;
        const sernageominExpiryMs = parseIssueDateUtcMs(sernageominExpiryRaw);
        if (sernageominExpiryMs !== null) {
            const daysRemaining = Math.floor((sernageominExpiryMs - todayUtcMs) / DAY_MS);
            let ruleCode: string | null = null;
            let severity: MiningComplianceAlertSeverity = "ATTENTION";
            let blocking = false;
            if (daysRemaining <= 0) {
                ruleCode = "SERNAGEOMIN_EXPIRED";
                severity = "CRITICAL";
                blocking = true;
                if (
                    regulatoryStage === "DECLARACION_MINERA" ||
                    regulatoryStage === "PROYECTO_MINERO_PEQUENA"
                ) {
                    shouldTransitionTitleExpired = true;
                    titleExpiredReason = "SERNAGEOMIN_RESOLUTION_EXPIRED";
                }
            } else if (daysRemaining <= 15) {
                ruleCode = "SERNAGEOMIN_15D";
                severity = "CRITICAL";
            } else if (daysRemaining <= 30) {
                ruleCode = "SERNAGEOMIN_30D";
                severity = "ATTENTION";
            } else if (daysRemaining <= 90) {
                ruleCode = "SERNAGEOMIN_90D";
                severity = "ATTENTION";
            } else if (daysRemaining <= 180) {
                ruleCode = "SERNAGEOMIN_180D";
                severity = "ATTENTION";
            }

            if (ruleCode) {
                const msg =
                    daysRemaining <= 0
                        ? `Resolución SERNAGEOMIN vencida (${formatUtcDateIso(sernageominExpiryMs)}).`
                        : `Resolución SERNAGEOMIN vence en ${daysRemaining} días (${formatUtcDateIso(sernageominExpiryMs)}).`;
                await emitProjectAlert({
                    alertId: `${sanitizeAlertIdPart(projectId)}_${ruleCode.toLowerCase()}`,
                    projectId,
                    tenantId,
                    category: "SERNAGEOMIN_RESOLUTION",
                    ruleCode,
                    severity,
                    blocking,
                    title: msg,
                    dueDate: formatUtcDateIso(sernageominExpiryMs),
                    daysRemaining,
                    status: "OPEN",
                    summary: msg,
                });
            }
        }

        // 2 & 3. Propiedad Minera (`mining_tenures`): Contratos de Terceros (90/60/30d -> TITLE_EXPIRED) + CDV ENAMI (75d / 90d) + TGR
        const tenures = await readOptionalSubcollectionDocs(
            projectDoc,
            "mining_tenures",
            data.miningTenures ?? data.tenures
        );

        let tenuresSurfaceHa = 0;
        let latestTgrPaidYear = Number(data.patenteTgrPaidYear || 0);
        let tgrRebajadaRequestedYear = Number(data.patenteTgrRebajadaRequestedYear || 0);

        for (const tenure of tenures) {
            const t = tenure.data;
            const surfaceHa = Number(t.surfaceHa || 0);
            if (Number.isFinite(surfaceHa) && surfaceHa > 0) {
                tenuresSurfaceHa += surfaceHa;
            }
            const tPaidYear = Number(t.patenteTgrPaidYear || 0);
            if (tPaidYear > latestTgrPaidYear) latestTgrPaidYear = tPaidYear;
            if (Array.isArray(t.tgrPatentPaidYears)) {
                for (const y of t.tgrPatentPaidYears) {
                    const yr = Number(y || 0);
                    if (yr > latestTgrPaidYear) latestTgrPaidYear = yr;
                }
            }
            const tRebYear = Number(t.patenteTgrRebajadaRequestedYear || 0);
            if (tRebYear > tgrRebajadaRequestedYear) tgrRebajadaRequestedYear = tRebYear;
            if (t.tgrPatentReducedBenefit === true && latestTgrPaidYear >= currentYear) {
                tgrRebajadaRequestedYear = Math.max(tgrRebajadaRequestedYear, currentYear);
            }

            // 2. Contratos de Terceros + Concesión de Exploración + Vigencia Efectiva Truncada
            const titleType = String(t.exploitationTitleType || "OWNED").trim().toUpperCase();
            const hasThirdPartyObj = Boolean(
                t.thirdPartyContract && typeof t.thirdPartyContract === "object"
            );
            const thirdPartyContract = (hasThirdPartyObj
                ? t.thirdPartyContract
                : {}) as Record<string, unknown>;
            const isIndefiniteContract =
                thirdPartyContract.isIndefinite === true ||
                String(thirdPartyContract.contractType || "").toUpperCase() === "PURCHASE_SALE";
            const contractEndRaw = !isIndefiniteContract
                ? thirdPartyContract.endDate ?? t.contractEndDate
                : null;
            const contractEndMs = parseIssueDateUtcMs(contractEndRaw);

            // 2a. Titular tercero sin contrato habilitante cargado
            if (
                (t.ownershipMatchStatus === "THIRD_PARTY_REQUIRED" || titleType !== "OWNED") &&
                !hasThirdPartyObj &&
                contractEndMs === null
            ) {
                const msg =
                    "Titular del CDV corresponde a un tercero sin contrato notariado habilitante cargado.";
                await emitProjectAlert({
                    alertId: `${sanitizeAlertIdPart(projectId)}_${sanitizeAlertIdPart(tenure.id)}_third_party_title_missing`,
                    projectId,
                    tenantId,
                    category: "THIRD_PARTY_CONTRACT",
                    ruleCode: "THIRD_PARTY_TITLE_MISSING",
                    severity: "CRITICAL",
                    blocking: true,
                    title: msg,
                    dueDate: null,
                    daysRemaining: null,
                    status: "OPEN",
                    sourceRef: `mining_tenures/${tenure.id}`,
                    sourceEntityId: tenure.id,
                    summary: msg,
                });
            }

            // 2b. Concesión de exploración operando o en diseño
            const concessionType = String(t.concessionType || "EXPLOITATION").trim().toUpperCase();
            if (concessionType === "EXPLORATION") {
                const isOperating = regulatoryStage !== "DESIGN_NO_EXPLOITATION";
                const msg = isOperating
                    ? "Concesión de exploración (pedimento/manifestación) no habilita explotación minera productiva."
                    : "Concesión en etapa de exploración: requiere constitución de explotación antes de extraer.";
                await emitProjectAlert({
                    alertId: `${sanitizeAlertIdPart(projectId)}_${sanitizeAlertIdPart(tenure.id)}_concession_exploration_only`,
                    projectId,
                    tenantId,
                    category: "CONCESSION_STATUS",
                    ruleCode: "CONCESSION_EXPLORATION_ONLY",
                    severity: isOperating ? "CRITICAL" : "ATTENTION",
                    blocking: isOperating,
                    title: msg,
                    dueDate: null,
                    daysRemaining: null,
                    status: "OPEN",
                    sourceRef: `mining_tenures/${tenure.id}`,
                    sourceEntityId: tenure.id,
                    summary: msg,
                });
            }

            if (titleType !== "OWNED" && contractEndMs !== null) {
                const daysRemaining = Math.floor((contractEndMs - todayUtcMs) / DAY_MS);
                let ruleCode: string | null = null;
                let severity: MiningComplianceAlertSeverity = "ATTENTION";
                let blocking = false;
                if (daysRemaining <= 0) {
                    ruleCode = "THIRD_PARTY_CONTRACT_EXPIRED";
                    severity = "CRITICAL";
                    blocking = true;
                    shouldTransitionTitleExpired = true;
                    titleExpiredReason = `THIRD_PARTY_CONTRACT_EXPIRED:${tenure.id}`;
                } else if (daysRemaining <= 30) {
                    ruleCode = "THIRD_PARTY_CONTRACT_30D";
                    severity = "CRITICAL";
                } else if (daysRemaining <= 60) {
                    ruleCode = "THIRD_PARTY_CONTRACT_60D";
                    severity = "ATTENTION";
                } else if (daysRemaining <= 90) {
                    ruleCode = "THIRD_PARTY_CONTRACT_90D";
                    severity = "ATTENTION";
                }

                if (ruleCode) {
                    const msg =
                        daysRemaining <= 0
                            ? `Título de explotación de tercero vencido (${formatUtcDateIso(contractEndMs)}) — faena pasa a TITLE_EXPIRED.`
                            : `Contrato de tercero vence en ${daysRemaining} días (${formatUtcDateIso(contractEndMs)}).`;
                    await emitProjectAlert({
                        alertId: `${sanitizeAlertIdPart(projectId)}_${sanitizeAlertIdPart(tenure.id)}_${ruleCode.toLowerCase()}`,
                        projectId,
                        tenantId,
                        category: "THIRD_PARTY_CONTRACT",
                        ruleCode,
                        severity,
                        blocking,
                        title: msg,
                        dueDate: formatUtcDateIso(contractEndMs),
                        daysRemaining,
                        status: "OPEN",
                        sourceRef: `mining_tenures/${tenure.id}`,
                        sourceEntityId: tenure.id,
                        summary: msg,
                    });
                }

                // 2c. Vigencia efectiva truncada (contrato vence antes que vida útil PEC/DM)
                if (sernageominExpiryMs !== null && contractEndMs < sernageominExpiryMs) {
                    const msg = `Vigencia efectiva truncada: título tercero (${formatUtcDateIso(contractEndMs)}) vence antes que permiso SERNAGEOMIN (${formatUtcDateIso(sernageominExpiryMs)}).`;
                    await emitProjectAlert({
                        alertId: `${sanitizeAlertIdPart(projectId)}_${sanitizeAlertIdPart(tenure.id)}_effective_validity_truncated`,
                        projectId,
                        tenantId,
                        category: "EFFECTIVE_VALIDITY",
                        ruleCode: "EFFECTIVE_VALIDITY_TRUNCATED",
                        severity: "CRITICAL",
                        blocking: false,
                        title: msg,
                        dueDate: formatUtcDateIso(contractEndMs),
                        daysRemaining,
                        status: "OPEN",
                        sourceRef: `mining_tenures/${tenure.id}`,
                        sourceEntityId: tenure.id,
                        summary: msg,
                    });
                }
            }

            // 3. Antigüedad CDV para SERNAGEOMIN / ENAMI (61-74d aging, 75-90d alerta 75d, >90d obsoleto)
            const cdvIssueMs = parseIssueDateUtcMs(t.cdvIssueDate);
            if (cdvIssueMs !== null) {
                const cdvAgeDays = Math.floor((todayUtcMs - cdvIssueMs) / DAY_MS);
                const cdvDeadlineMs = cdvIssueMs + 90 * DAY_MS;
                const daysRemaining = 90 - cdvAgeDays;
                if (cdvAgeDays > 90) {
                    const msg = `CDV supera tope ENAMI de 90 días (${cdvAgeDays} días desde emisión).`;
                    await emitProjectAlert({
                        alertId: `${sanitizeAlertIdPart(projectId)}_${sanitizeAlertIdPart(tenure.id)}_cdv_enami_expired_90d`,
                        projectId,
                        tenantId,
                        category: "CDV_ENAMI_AGING",
                        ruleCode: "CDV_ENAMI_EXPIRED_90D",
                        severity: "CRITICAL",
                        blocking: regulatoryStage !== "DESIGN_NO_EXPLOITATION",
                        title: msg,
                        dueDate: formatUtcDateIso(cdvDeadlineMs),
                        daysRemaining,
                        status: "OPEN",
                        sourceRef: `mining_tenures/${tenure.id}`,
                        sourceEntityId: tenure.id,
                        summary: msg,
                    });
                } else if (cdvAgeDays >= 75) {
                    const msg = `CDV alcanza ${cdvAgeDays} días desde emisión (tope ENAMI: 90 días; restan ${daysRemaining} días).`;
                    await emitProjectAlert({
                        alertId: `${sanitizeAlertIdPart(projectId)}_${sanitizeAlertIdPart(tenure.id)}_cdv_enami_75d`,
                        projectId,
                        tenantId,
                        category: "CDV_ENAMI_AGING",
                        ruleCode: "CDV_ENAMI_75D",
                        severity: cdvAgeDays >= 76 ? "CRITICAL" : "ATTENTION",
                        blocking: false,
                        title: msg,
                        dueDate: formatUtcDateIso(cdvDeadlineMs),
                        daysRemaining,
                        status: "OPEN",
                        sourceRef: `mining_tenures/${tenure.id}`,
                        sourceEntityId: tenure.id,
                        summary: msg,
                    });
                } else if (cdvAgeDays >= 61) {
                    const msg = `CDV envejeciendo (${cdvAgeDays} días desde emisión; restan ${daysRemaining} días del tope 90d).`;
                    await emitProjectAlert({
                        alertId: `${sanitizeAlertIdPart(projectId)}_${sanitizeAlertIdPart(tenure.id)}_cdv_aging_61_75d`,
                        projectId,
                        tenantId,
                        category: "CDV_ENAMI_AGING",
                        ruleCode: "CDV_AGING_61_75D",
                        severity: "ATTENTION",
                        blocking: false,
                        title: msg,
                        dueDate: formatUtcDateIso(cdvDeadlineMs),
                        daysRemaining,
                        status: "OPEN",
                        sourceRef: `mining_tenures/${tenure.id}`,
                        sourceEntityId: tenure.id,
                        summary: msg,
                    });
                }
            }
        }

        // 4. Padrón Minero ENAMI (60 / 30 / 15d / vencido)
        const enamiExpiryRaw = enamiPadron.expiryDate ?? enamiPadron.validUntil ?? data.enamiPadronExpiryDate;
        const enamiExpiryMs = parseIssueDateUtcMs(enamiExpiryRaw);
        if (enamiExpiryMs !== null) {
            const daysRemaining = Math.floor((enamiExpiryMs - todayUtcMs) / DAY_MS);
            let ruleCode: string | null = null;
            let severity: MiningComplianceAlertSeverity = "ATTENTION";
            if (daysRemaining <= 0) {
                ruleCode = "ENAMI_PADRON_EXPIRED";
                severity = "CRITICAL";
            } else if (daysRemaining <= 15) {
                ruleCode = "ENAMI_PADRON_15D";
                severity = "CRITICAL";
            } else if (daysRemaining <= 30) {
                ruleCode = "ENAMI_PADRON_30D";
                severity = "ATTENTION";
            } else if (daysRemaining <= 60) {
                ruleCode = "ENAMI_PADRON_60D";
                severity = "ATTENTION";
            }

            if (ruleCode) {
                const msg =
                    daysRemaining <= 0
                        ? `Padrón Minero ENAMI vencido (${formatUtcDateIso(enamiExpiryMs)}).`
                        : `Padrón Minero ENAMI vence en ${daysRemaining} días (${formatUtcDateIso(enamiExpiryMs)}).`;
                await emitProjectAlert({
                    alertId: `${sanitizeAlertIdPart(projectId)}_${ruleCode.toLowerCase()}`,
                    projectId,
                    tenantId,
                    category: "ENAMI_PADRON",
                    ruleCode,
                    severity,
                    title: msg,
                    dueDate: formatUtcDateIso(enamiExpiryMs),
                    daysRemaining,
                    status: "OPEN",
                    summary: msg,
                });
            }
        }

        // 5. Vencimientos Dinámicos (`extractedDeadlines[]`) de Poderes de Compra y Documentos Legales (`legal_documents`)
        const offtakeDigests = await readOptionalSubcollectionDocs(
            projectDoc,
            "commercial_offtake_digests",
            data.commercialOfftakeDigests ?? data.offtakeDigests
        );

        for (const digest of offtakeDigests) {
            const deadlines = Array.isArray(digest.data.extractedDeadlines)
                ? digest.data.extractedDeadlines
                : [];
            for (let idx = 0; idx < deadlines.length; idx++) {
                const dl = deadlines[idx] as Record<string, unknown> | undefined;
                if (!dl || typeof dl !== "object") continue;
                const dueMs = parseIssueDateUtcMs(dl.dueDate);
                if (dueMs === null) continue;
                const leadDays =
                    typeof dl.leadAlertDays === "number" && Number.isFinite(dl.leadAlertDays) && dl.leadAlertDays > 0
                        ? Math.floor(dl.leadAlertDays)
                        : 30;
                const daysRemaining = Math.floor((dueMs - todayUtcMs) / DAY_MS);
                if (daysRemaining > leadDays) continue;

                const ruleCode =
                    daysRemaining <= 0
                        ? "OFFTAKE_DEADLINE_EXPIRED"
                        : daysRemaining <= 15
                        ? "OFFTAKE_DEADLINE_CRITICAL"
                        : "OFFTAKE_DEADLINE_UPCOMING";
                const severity: MiningComplianceAlertSeverity =
                    daysRemaining <= 15 ? "CRITICAL" : "ATTENTION";
                const label = String(dl.label || "Hito contractual de poder de compra").trim();
                const sourcePage = typeof dl.sourcePage === "number" ? dl.sourcePage : undefined;
                const msg =
                    daysRemaining <= 0
                        ? `${label} vencido (${formatUtcDateIso(dueMs)}).`
                        : `${label} vence en ${daysRemaining} días (${formatUtcDateIso(dueMs)}).`;

                await emitProjectAlert({
                    alertId: `${sanitizeAlertIdPart(projectId)}_${sanitizeAlertIdPart(digest.id)}_dl_${idx}_${ruleCode.toLowerCase()}`,
                    projectId,
                    tenantId,
                    category: "BUYER_CONTRACT_DEADLINE",
                    ruleCode,
                    severity,
                    blocking: daysRemaining <= 0,
                    title: msg,
                    dueDate: formatUtcDateIso(dueMs),
                    daysRemaining,
                    status: "OPEN",
                    sourceRef: `commercial_offtake_digests/${digest.id}`,
                    sourceEntityId: digest.id,
                    ...(sourcePage !== undefined ? { sourcePage } : {}),
                    summary: msg,
                });
            }
        }

        const legalDocs = await readOptionalSubcollectionDocs(
            projectDoc,
            "legal_documents",
            data.legalDocuments
        );
        for (const legalDoc of legalDocs) {
            const deadlines = Array.isArray(legalDoc.data.extractedDeadlines)
                ? legalDoc.data.extractedDeadlines
                : [];
            for (let idx = 0; idx < deadlines.length; idx++) {
                const dl = deadlines[idx] as Record<string, unknown> | undefined;
                if (!dl || typeof dl !== "object") continue;
                const dueMs = parseIssueDateUtcMs(dl.dueDate);
                if (dueMs === null) continue;
                const leadDays =
                    typeof dl.leadAlertDays === "number" && Number.isFinite(dl.leadAlertDays) && dl.leadAlertDays > 0
                        ? Math.floor(dl.leadAlertDays)
                        : 30;
                const daysRemaining = Math.floor((dueMs - todayUtcMs) / DAY_MS);
                if (daysRemaining > leadDays) continue;

                const ruleCode =
                    daysRemaining <= 0
                        ? "LEGAL_DEADLINE_EXPIRED"
                        : daysRemaining <= 15
                        ? "LEGAL_DEADLINE_CRITICAL"
                        : "LEGAL_DEADLINE_UPCOMING";
                const severity: MiningComplianceAlertSeverity =
                    daysRemaining <= 15 ? "CRITICAL" : "ATTENTION";
                const label = String(dl.label || "Hito regulatorio / contractual").trim();
                const sourcePage = typeof dl.sourcePage === "number" ? dl.sourcePage : undefined;
                const msg =
                    daysRemaining <= 0
                        ? `${label} vencido (${formatUtcDateIso(dueMs)}).`
                        : `${label} vence en ${daysRemaining} días (${formatUtcDateIso(dueMs)}).`;

                await emitProjectAlert({
                    alertId: `${sanitizeAlertIdPart(projectId)}_${sanitizeAlertIdPart(legalDoc.id)}_dl_${idx}`,
                    projectId,
                    tenantId,
                    category: "LEGAL_DOCUMENT_DEADLINE",
                    ruleCode,
                    severity,
                    blocking: daysRemaining <= 0,
                    title: msg,
                    dueDate: formatUtcDateIso(dueMs),
                    daysRemaining,
                    status: "OPEN",
                    sourceRef: `legal_documents/${legalDoc.id}`,
                    sourceEntityId: legalDoc.id,
                    ...(sourcePage !== undefined ? { sourcePage } : {}),
                    summary: msg,
                });
            }
        }

        // 5b. Hipobaria Intermitente Crónica DS 594 (`>= 3.000 m.s.n.m.`, ATTENTION)
        const geoFixObj = (data.geoFix && typeof data.geoFix === "object"
            ? data.geoFix
            : {}) as Record<string, unknown>;
        const elevationVal =
            typeof data.elevationM === "number" && Number.isFinite(data.elevationM)
                ? data.elevationM
                : typeof geoFixObj.altitudeM === "number" && Number.isFinite(geoFixObj.altitudeM)
                ? geoFixObj.altitudeM
                : null;
        if (data.hipobariaDs594Active === true || (elevationVal !== null && elevationVal >= 3000)) {
            const elevText =
                elevationVal !== null ? `${Math.round(elevationVal)} m.s.n.m.` : "≥ 3.000 m.s.n.m.";
            const msg = `Faena en Gran Altitud (${elevText}): aplica vigilancia DS 594 Hipobaria Intermitente Crónica.`;
            await emitProjectAlert({
                alertId: `${sanitizeAlertIdPart(projectId)}_ds594_hipobaria_3000m`,
                projectId,
                tenantId,
                category: "DS594_HYPOBARIA",
                ruleCode: "DS594_HYPOBARIA_3000M",
                severity: "ATTENTION",
                blocking: false,
                title: msg,
                dueDate: null,
                daysRemaining: null,
                status: "OPEN",
                sourceRef: `project_profiles/${projectId}`,
                summary: msg,
            });
        }

        const maxSurfaceHa = tenuresSurfaceHa > 0 ? tenuresSurfaceHa : Number(data.totalSurfaceHa || 0);
        // 6. Patente Minera TGR (15 ene / 15 feb rebaja antes 1 mar; 1 / 15 / 25 mar vencimiento 31 mar)
        const hasTenuresOrActiveMining = tenures.length > 0 || regulatoryStage !== "DESIGN_NO_EXPLOITATION";
        if (hasTenuresOrActiveMining && latestTgrPaidYear < currentYear) {
            const march31Ms = Date.UTC(currentYear, 2, 31);
            const tgrDaysRemaining = Math.floor((march31Ms - todayUtcMs) / DAY_MS);
            const eligibleSmallMining = maxSurfaceHa === 0 || maxSurfaceHa <= 500;

            if (currentMonth === 1 && currentDay >= 15 && eligibleSmallMining && tgrRebajadaRequestedYear < currentYear) {
                const msg = `Postulación Patente Minera Rebajada TGR (0,1 UTM/ha) vence el 1 de marzo de ${currentYear}.`;
                await emitProjectAlert({
                    alertId: `${sanitizeAlertIdPart(projectId)}_tgr_${currentYear}_jan15`,
                    projectId,
                    tenantId,
                    category: "TGR_PATENT",
                    ruleCode: "TGR_PATENTE_REBAJADA_JAN15",
                    severity: "ATTENTION",
                    title: msg,
                    dueDate: `${currentYear}-03-01`,
                    daysRemaining: Math.floor((Date.UTC(currentYear, 2, 1) - todayUtcMs) / DAY_MS),
                    status: "OPEN",
                    summary: msg,
                });
            } else if (currentMonth === 2 && currentDay >= 15 && eligibleSmallMining && tgrRebajadaRequestedYear < currentYear) {
                const msg = `Cierre inminente de nómina Patente Minera Rebajada TGR (1 de marzo de ${currentYear}).`;
                await emitProjectAlert({
                    alertId: `${sanitizeAlertIdPart(projectId)}_tgr_${currentYear}_feb15`,
                    projectId,
                    tenantId,
                    category: "TGR_PATENT",
                    ruleCode: "TGR_PATENTE_REBAJADA_FEB15",
                    severity: "CRITICAL",
                    title: msg,
                    dueDate: `${currentYear}-03-01`,
                    daysRemaining: Math.floor((Date.UTC(currentYear, 2, 1) - todayUtcMs) / DAY_MS),
                    status: "OPEN",
                    summary: msg,
                });
            } else if (currentMonth === 3) {
                const ruleCode =
                    currentDay >= 25
                        ? "TGR_PATENTE_MAR25"
                        : currentDay >= 15
                        ? "TGR_PATENTE_MAR15"
                        : "TGR_PATENTE_MAR01";
                const severity: MiningComplianceAlertSeverity = currentDay >= 25 ? "CRITICAL" : "ATTENTION";
                const msg = `Pago Patente Minera TGR vence el 31 de marzo de ${currentYear} (restan ${Math.max(0, tgrDaysRemaining)} días).`;
                await emitProjectAlert({
                    alertId: `${sanitizeAlertIdPart(projectId)}_tgr_${currentYear}_${ruleCode.toLowerCase()}`,
                    projectId,
                    tenantId,
                    category: "TGR_PATENT",
                    ruleCode,
                    severity,
                    title: msg,
                    dueDate: `${currentYear}-03-31`,
                    daysRemaining: tgrDaysRemaining,
                    status: "OPEN",
                    summary: msg,
                });
            }
        }

        // 7. Reportabilidad Mensual SIMIN (E-100 / E-200 / E-300 — días 5 / 10 / 13; plazo legal día 15)
        if (regulatoryStage !== "DESIGN_NO_EXPLOITATION" && operationalStatus === "ACTIVE") {
            const monthKey = `${currentYear}-${String(currentMonth).padStart(2, "0")}`;
            const siminDueMs = Date.UTC(currentYear, currentMonth - 1, 15);
            const siminDaysRemaining = Math.floor((siminDueMs - todayUtcMs) / DAY_MS);

            let siminRuleCode: string | null = null;
            let siminSeverity: MiningComplianceAlertSeverity = "ATTENTION";
            if (currentDay >= 13 && currentDay <= 15) {
                siminRuleCode = "SIMIN_MONTHLY_DAY13";
                siminSeverity = "CRITICAL";
            } else if (currentDay >= 10 && currentDay < 13) {
                siminRuleCode = "SIMIN_MONTHLY_DAY10";
                siminSeverity = "ATTENTION";
            } else if (currentDay >= 5 && currentDay < 10) {
                siminRuleCode = "SIMIN_MONTHLY_DAY05";
                siminSeverity = "ATTENTION";
            }

            if (siminRuleCode) {
                const msg = `Declaración mensual SIMIN (E-100/E-200/E-300) vence el 15 de ${monthKey} (plazo legal SERNAGEOMIN).`;
                await emitProjectAlert({
                    alertId: `${sanitizeAlertIdPart(projectId)}_simin_${monthKey}_${siminRuleCode.toLowerCase()}`,
                    projectId,
                    tenantId,
                    category: "SIMIN_MONTHLY",
                    ruleCode: siminRuleCode,
                    severity: siminSeverity,
                    title: msg,
                    dueDate: `${monthKey}-15`,
                    daysRemaining: siminDaysRemaining,
                    status: "OPEN",
                    summary: msg,
                });
            }
        }

        // 8. Paralización Temporal (18 / 54 meses Art. 24 Ley 20.551) + Auditoría/Garantía Cierre (>10.000 tpm)
        if (operationalStatus === "TEMP_SUSPENDED") {
            const suspensionStartMs = parseIssueDateUtcMs(
                sernageomin.tempSuspensionStartDate ??
                    data.tempSuspensionStartedAt ??
                    sernageomin.tempSuspensionStartedAt
            );
            if (suspensionStartMs !== null) {
                const monthsElapsed = (todayUtcMs - suspensionStartMs) / (30.4375 * DAY_MS);
                if (monthsElapsed >= 54) {
                    const msg = `Paralización temporal alcanza ${Math.floor(monthsElapsed)} meses (límite máximo legal 60 meses, Art. 24 Ley 20.551).`;
                    await emitProjectAlert({
                        alertId: `${sanitizeAlertIdPart(projectId)}_temp_suspension_54m`,
                        projectId,
                        tenantId,
                        category: "TEMP_SUSPENSION_CLOSURE",
                        ruleCode: "TEMP_SUSPENSION_54M",
                        severity: "CRITICAL",
                        title: msg,
                        dueDate: formatUtcDateIso(suspensionStartMs + Math.round(60 * 30.4375 * DAY_MS)),
                        daysRemaining: Math.round((60 - monthsElapsed) * 30.4375),
                        status: "OPEN",
                        summary: msg,
                    });
                } else if (monthsElapsed >= 18) {
                    const msg = `Paralización temporal alcanza ${Math.floor(monthsElapsed)} meses (límite inicial 24 meses, Art. 24 Ley 20.551).`;
                    await emitProjectAlert({
                        alertId: `${sanitizeAlertIdPart(projectId)}_temp_suspension_18m`,
                        projectId,
                        tenantId,
                        category: "TEMP_SUSPENSION_CLOSURE",
                        ruleCode: "TEMP_SUSPENSION_18M",
                        severity: "ATTENTION",
                        title: msg,
                        dueDate: formatUtcDateIso(suspensionStartMs + Math.round(24 * 30.4375 * DAY_MS)),
                        daysRemaining: Math.round((24 - monthsElapsed) * 30.4375),
                        status: "OPEN",
                        summary: msg,
                    });
                }
            }
        }

        const authorizedMonthlyTpm = Number(data.authorizedMonthlyTpm ?? sernageomin.authorizedMonthlyTpm ?? 0);
        if (authorizedMonthlyTpm > 10000) {
            const auditDueMs = parseIssueDateUtcMs(
                sernageomin.quinquennialAuditDueDate ??
                    sernageomin.financialGuaranteeExpiryDate ??
                    sernageomin.closureAuditOrGuaranteeDueDate ??
                    data.closureAuditOrGuaranteeDueDate
            );
            if (auditDueMs !== null) {
                const daysRemaining = Math.floor((auditDueMs - todayUtcMs) / DAY_MS);
                if (daysRemaining <= 180) {
                    const ruleCode =
                        daysRemaining <= 0
                            ? "CLOSURE_AUDIT_EXPIRED"
                            : daysRemaining <= 90
                            ? "CLOSURE_AUDIT_90D"
                            : "CLOSURE_AUDIT_180D";
                    const msg = `Auditoría quinquenal / garantía Plan de Cierre (>10.000 tpm) vence en ${daysRemaining} días.`;
                    await emitProjectAlert({
                        alertId: `${sanitizeAlertIdPart(projectId)}_${ruleCode.toLowerCase()}`,
                        projectId,
                        tenantId,
                        category: "TEMP_SUSPENSION_CLOSURE",
                        ruleCode,
                        severity: daysRemaining <= 90 ? "CRITICAL" : "ATTENTION",
                        title: msg,
                        dueDate: formatUtcDateIso(auditDueMs),
                        daysRemaining,
                        status: "OPEN",
                        summary: msg,
                    });
                }
            }
        }

        // 9. Auto-expiración de `actingManagerUid` al vencer `actingValidUntil` (sella `audit_ledger`)
        const actingManagerUid =
            typeof data.actingManagerUid === "string" && data.actingManagerUid.trim()
                ? data.actingManagerUid.trim()
                : null;
        const actingValidUntilRaw = data.actingValidUntil;
        const actingValidUntilMs = toEndOfDayUtcMs(actingValidUntilRaw);
        if (actingManagerUid && actingValidUntilMs > 0 && actingValidUntilMs < nowMs) {
            const primaryManagerUid =
                typeof data.primaryManagerUid === "string" && data.primaryManagerUid.trim()
                    ? data.primaryManagerUid.trim()
                    : null;
            const prevAssignedMembers = Array.isArray(data.assignedMemberIds)
                ? data.assignedMemberIds.map((u) => String(u || "").trim()).filter(Boolean)
                : [];
            const nextAssignedMembers = Array.from(
                new Set([
                    ...prevAssignedMembers.filter(
                        (u) => u !== actingManagerUid || u === primaryManagerUid
                    ),
                    ...(primaryManagerUid ? [primaryManagerUid] : []),
                ])
            );
            projectPatch.actingManagerUid = null;
            projectPatch.actingValidUntil = null;
            projectPatch.effectiveManagerUid = primaryManagerUid;
            projectPatch.assignedMemberIds = nextAssignedMembers;
            projectPatch.updatedAt = nowIso;

            if (actingManagerUid !== primaryManagerUid) {
                try {
                    const memberDocRef = firestoreDb
                        .collection("accounts")
                        .doc(tenantId) as unknown as {
                        collection?: (sub: string) => {
                            doc: (id: string) => {
                                get?: () => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
                                set: (d: Record<string, unknown>, opts?: { merge?: boolean }) => Promise<unknown>;
                            };
                        };
                    };
                    if (typeof memberDocRef.collection === "function") {
                        const actingMemberRef = memberDocRef.collection("members").doc(actingManagerUid);
                        if (typeof actingMemberRef.get === "function") {
                            const actingSnap = await actingMemberRef.get();
                            if (actingSnap.exists) {
                                const prevIds = Array.isArray(actingSnap.data()?.assignedProjectIds)
                                    ? (actingSnap.data()!.assignedProjectIds as unknown[]).map((x) =>
                                          String(x || "").trim()
                                      )
                                    : [];
                                await actingMemberRef.set(
                                    {
                                        assignedProjectIds: prevIds.filter((id) => id !== projectId),
                                        updatedAt: nowIso,
                                    },
                                    { merge: true }
                                );
                            }
                        }
                    }

                    const userRef = firestoreDb.collection("users").doc(actingManagerUid) as unknown as {
                        get?: () => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
                        set: (d: Record<string, unknown>, opts?: { merge?: boolean }) => Promise<unknown>;
                    };
                    if (typeof userRef.get === "function") {
                        const userSnap = await userRef.get();
                        if (userSnap.exists) {
                            const uData = userSnap.data() || {};
                            const memberships = Array.isArray(uData.memberships) ? uData.memberships : [];
                            const updatedMemberships = memberships.map((m: any) => {
                                if (m?.accountId !== tenantId) return m;
                                const prevIds = Array.isArray(m?.assignedProjectIds)
                                    ? m.assignedProjectIds.map((x: unknown) => String(x || "").trim())
                                    : [];
                                return {
                                    ...m,
                                    assignedProjectIds: prevIds.filter((id: string) => id !== projectId),
                                    updatedAt: nowMs,
                                };
                            });
                            await userRef.set(
                                {
                                    memberships: updatedMemberships,
                                    updatedAt: nowMs,
                                },
                                { merge: true }
                            );
                        }
                    }
                } catch {
                    // No bloquear cierre de suplencia ante falla de lectura auxiliar en mock/emulador
                }
            }

            const auditDocId = `aud_acting_exp_${nowMs.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
            const auditDetails = {
                projectId,
                expiredActingManagerUid: actingManagerUid,
                actingValidUntil: String(actingValidUntilRaw || ""),
                restoredPrimaryManagerUid: primaryManagerUid,
            };

            await recordChainedAuditLedgerEntry(firestoreDb, fallbackAuditHeads, {
                docId: auditDocId,
                tenantId,
                actorUid: "system:evaluateMiningComplianceAlerts",
                actorEmail: "system@minreport.internal",
                action: "B2B_ACTING_MANAGER_AUTO_EXPIRED",
                module: "b2b-core",
                targetEntity: `project_profiles/${projectId}`,
                details: auditDetails,
                timestamp: nowMs,
                createdAtIso: nowIso,
            });

            summary.actingManagersExpired += 1;
        }

        if (shouldTransitionTitleExpired && operationalStatus !== "TITLE_EXPIRED") {
            projectPatch.operationalStatus = "TITLE_EXPIRED";
            projectPatch.titleExpiredReason = titleExpiredReason;
            projectPatch.updatedAt = nowIso;
            summary.titleExpiredTransitions += 1;

            const auditDocId = `aud_title_exp_${nowMs.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
            await recordChainedAuditLedgerEntry(firestoreDb, fallbackAuditHeads, {
                docId: auditDocId,
                tenantId,
                actorUid: "system:evaluateMiningComplianceAlerts",
                actorEmail: "system@minreport.internal",
                action: "B2B_PROJECT_TITLE_EXPIRED",
                module: "b2b-core",
                targetEntity: `project_profiles/${projectId}`,
                details: { projectId, previousStatus: operationalStatus, reason: titleExpiredReason },
                timestamp: nowMs,
                createdAtIso: nowIso,
            });
        }

        // Auto-resolución de alertas previas que ya no aplican + actualización de `alertsSummary`
        const activeAlertIdSet = new Set(projectAlerts.map((a) => a.alertId));
        if (typeof projectDoc.ref.collection === "function") {
            try {
                const existingAlertsSnap = await projectDoc.ref
                    .collection("compliance_alerts")
                    .limit(200)
                    .get();
                for (const exDoc of existingAlertsSnap.docs || []) {
                    const exData = exDoc.data() || {};
                    const st = String(exData.status || "OPEN").toUpperCase();
                    if ((st === "OPEN" || st === "ACKNOWLEDGED") && !activeAlertIdSet.has(exDoc.id)) {
                        await projectDoc.ref
                            .collection("compliance_alerts")
                            .doc(exDoc.id)
                            .set(
                                {
                                    status: "RESOLVED",
                                    resolvedAt: nowIso,
                                    updatedAt: nowIso,
                                },
                                { merge: true }
                            );
                    }
                }
            } catch {
                // No bloquear en mocks mínimos
            }
        }

        const criticalCount = projectAlerts.filter((a) => a.severity === "CRITICAL").length;
        const attentionCount = projectAlerts.filter((a) => a.severity === "ATTENTION").length;
        const blockingCount = projectAlerts.filter((a) => a.blocking === true).length;
        projectPatch.alertsSummary = {
            openCount: projectAlerts.length,
            criticalCount,
            attentionCount,
            blockingCount,
            topAlerts: [...projectAlerts]
                .sort((a, b) => {
                    const aBlock = a.blocking ? 0 : 1;
                    const bBlock = b.blocking ? 0 : 1;
                    if (aBlock !== bBlock) return aBlock - bBlock;
                    const aSev = a.severity === "CRITICAL" ? 0 : a.severity === "ATTENTION" ? 1 : 2;
                    const bSev = b.severity === "CRITICAL" ? 0 : b.severity === "ATTENTION" ? 1 : 2;
                    if (aSev !== bSev) return aSev - bSev;
                    return (a.daysRemaining ?? 999999) - (b.daysRemaining ?? 999999);
                })
                .slice(0, 6)
                .map((a) => ({
                    alertId: a.alertId,
                    category: a.category,
                    ruleCode: a.ruleCode,
                    severity: a.severity,
                    title: a.title,
                    dueDate: a.dueDate,
                    daysRemaining: a.daysRemaining,
                })),
            evaluatedAtMs: nowMs,
        };

        if (Object.keys(projectPatch).length > 0) {
            const nextStatus = String(projectPatch.operationalStatus || operationalStatus);
            const nextEffectiveManager =
                projectPatch.effectiveManagerUid !== undefined
                    ? (projectPatch.effectiveManagerUid as string | null)
                    : (typeof data.effectiveManagerUid === "string" && data.effectiveManagerUid.trim()
                          ? data.effectiveManagerUid.trim()
                          : typeof data.primaryManagerUid === "string" && data.primaryManagerUid.trim()
                          ? data.primaryManagerUid.trim()
                          : null);
            const nextAssignedMembers = Array.isArray(projectPatch.assignedMemberIds)
                ? (projectPatch.assignedMemberIds as string[])
                : Array.isArray(data.assignedMemberIds)
                ? data.assignedMemberIds.map((u) => String(u || "").trim()).filter(Boolean)
                : [];
            projectPatch.passiveModuleSnapshot = {
                projectId,
                tenantId,
                projectName: String(data.projectName || projectId),
                operationalStatus: nextStatus,
                regulatoryStage,
                authorizedMonthlyTpm:
                    typeof sernageomin.authorizedMonthlyTpm === "number"
                        ? sernageomin.authorizedMonthlyTpm
                        : null,
                effectiveManagerUid: nextEffectiveManager,
                assignedMemberIds: nextAssignedMembers,
                updatedAt: nowIso,
            };
            await projectDoc.ref.set(projectPatch, { merge: true });
        }
    }

    return summary;
}

/**
 * Cloud Scheduler Gen 2 (`southamerica-west1`) — Monitor Diario de Cumplimiento Minero Chile
 * (SERNAGEOMIN, Contratos Terceros, CDV 75d, Padrón ENAMI, Poderes de Compra, Patente TGR, SIMIN y Suplencias).
 */
export const miningComplianceAlertsMonitor = onSchedule(
    {
        schedule: "0 7 * * *",
        timeZone: "America/Santiago",
        region: "southamerica-west1",
        maxInstances: 2,
        memory: "512MiB",
        timeoutSeconds: 300,
        retryCount: 3,
    },
    async () => {
        const result = await evaluateMiningComplianceAlerts(getDefaultFirestore());
        logger.info("MINREPORT miningComplianceAlertsMonitor ejecutado", {
            scannedProjects: result.scannedProjects,
            alertsGenerated: result.alertsGenerated,
            titleExpiredTransitions: result.titleExpiredTransitions,
            actingManagersExpired: result.actingManagersExpired,
        });
    }
);

// ---------------------------------------------------------------------------
// MINREPORT · CAJA NEGRA AMBIENTAL Y SÍSMICA POR FAENA (`southamerica-west1`)
// 100% auto-contenido: captura 06:30 CLT (inicio turno) y 23:30 CLT (cierre real)
// ---------------------------------------------------------------------------

function haversineKmFn(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * 6371.0 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getSantiagoDateIsoFn(now: Date = new Date()): string {
    try {
        const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "America/Santiago",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        }).formatToParts(now);
        const y = parts.find((p) => p.type === "year")?.value;
        const m = parts.find((p) => p.type === "month")?.value;
        const d = parts.find((p) => p.type === "day")?.value;
        if (y && m && d) return `${y}-${m}-${d}`;
    } catch {
        // Fallback UTC
    }
    return now.toISOString().slice(0, 10);
}

export async function captureDailySiteEnvironmentalHistory(
    firestoreDb: MinimalFirestoreLike,
    options: { now?: Date } = {}
): Promise<{ scannedSites: number; persistedCount: number; seismicPersisted: number }> {
    const now = options.now ?? new Date();
    const dateIso = getSantiagoDateIsoFn(now);
    const capturedAtIso = now.toISOString();

    const allDocsSnap = await firestoreDb.collection("project_profiles").limit(300).get();

    let scannedSites = 0;
    let persistedCount = 0;
    let seismicPersisted = 0;

    for (const doc of allDocsSnap.docs || []) {
        const data = (doc.data() || {}) as Record<string, any>;
        const opStatus = String(data.operationalStatus || "ACTIVE").toUpperCase();
        if (opStatus !== "ACTIVE" && opStatus !== "DESIGN") continue;

        const geoFix = (data.geoFix || null) as Record<string, any> | null;
        const kmzAsset = (data.kmzAsset || null) as Record<string, any> | null;
        const kmzCentroid = (kmzAsset?.centroid || null) as Record<string, any> | null;
        const lat = Number(geoFix?.lat ?? kmzCentroid?.lat);
        const lng = Number(geoFix?.lng ?? kmzCentroid?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

        scannedSites += 1;
        const projectId = doc.id;
        const tenantId = String(data.tenantId || data.accountId || "").trim() || "UNKNOWN_TENANT";
        const elevationM =
            typeof geoFix?.altitudeM === "number"
                ? Math.round(geoFix.altitudeM)
                : typeof data.elevationM === "number"
                  ? Math.round(data.elevationM)
                  : null;

        try {
            const meteoUrl = new URL("https://api.open-meteo.com/v1/forecast");
            meteoUrl.searchParams.set("latitude", lat.toFixed(6));
            meteoUrl.searchParams.set("longitude", lng.toFixed(6));
            meteoUrl.searchParams.set(
                "daily",
                "temperature_2m_min,temperature_2m_max,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,rain_sum,snowfall_sum,uv_index_max,shortwave_radiation_sum"
            );
            meteoUrl.searchParams.set("timezone", "America/Santiago");
            meteoUrl.searchParams.set("start_date", dateIso);
            meteoUrl.searchParams.set("end_date", dateIso);

            const usgsUrl = new URL("https://earthquake.usgs.gov/fdsnws/event/1/query");
            usgsUrl.searchParams.set("format", "geojson");
            usgsUrl.searchParams.set("latitude", lat.toFixed(6));
            usgsUrl.searchParams.set("longitude", lng.toFixed(6));
            usgsUrl.searchParams.set("maxradiuskm", "250");
            usgsUrl.searchParams.set("starttime", `${dateIso}T00:00:00Z`);
            usgsUrl.searchParams.set("endtime", `${dateIso}T23:59:59Z`);
            usgsUrl.searchParams.set("minmagnitude", "2.5");
            usgsUrl.searchParams.set("limit", "25");

            const [meteoRes, usgsRes] = await Promise.all([
                fetch(meteoUrl.toString(), { signal: AbortSignal.timeout(4000) }).catch(() => null),
                fetch(usgsUrl.toString(), { signal: AbortSignal.timeout(4000) }).catch(() => null),
            ]);

            const meteoJson = meteoRes?.ok ? ((await meteoRes.json()) as any) : null;
            const d = meteoJson?.daily || {};
            const pick = (k: string): number | null => {
                const n = Number(d?.[k]?.[0]);
                return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
            };

            const tempMinC = pick("temperature_2m_min");
            const tempMaxC = pick("temperature_2m_max");
            const windMaxKph = pick("wind_speed_10m_max");
            const gustMaxKph = pick("wind_gusts_10m_max");
            const windDirectionDeg = pick("wind_direction_10m_dominant");
            const rainMm = pick("rain_sum");
            const snowCm = pick("snowfall_sum");
            const uvMax = pick("uv_index_max");
            const shortwaveRadiationMjM2 = pick("shortwave_radiation_sum");

            const usgsJson = usgsRes?.ok ? ((await usgsRes.json()) as any) : null;
            const features = Array.isArray(usgsJson?.features) ? usgsJson.features : [];
            const seismicIds: string[] = [];
            let maxMw: number | null = null;
            let postSeismicTriggered = false;

            if (typeof doc.ref.collection === "function") {
                for (const f of features) {
                    const coords = Array.isArray(f?.geometry?.coordinates) ? f.geometry.coordinates : [];
                    const qLng = Number(coords[0]);
                    const qLat = Number(coords[1]);
                    const depthKm = Number(coords[2] ?? 15);
                    const mag = Number(f?.properties?.mag);
                    if (!Number.isFinite(qLat) || !Number.isFinite(qLng) || !Number.isFinite(mag)) continue;

                    const epiKm = Math.round(haversineKmFn(lat, lng, qLat, qLng) * 10) / 10;
                    const hypoKm = Math.round(Math.sqrt(epiKm * epiKm + depthKm * depthKm) * 10) / 10;
                    const estMmi = Math.max(
                        1,
                        Math.min(12, Math.round((1.5 * mag - 1.8 * Math.log10(Math.max(10, hypoKm)) + 2.1) * 10) / 10)
                    );
                    const postSeis =
                        (mag >= 5.0 && epiKm <= 150) || (mag >= 4.0 && epiKm <= 50) || estMmi >= 4.0;
                    if (postSeis) postSeismicTriggered = true;
                    if (maxMw === null || mag > maxMw) maxMw = Math.round(mag * 10) / 10;

                    const eventId = `usgs_${String(f?.id || Date.now())}`;
                    seismicIds.push(eventId);
                    await doc.ref
                        .collection("seismic_events")
                        .doc(eventId)
                        .set(
                            {
                                eventId,
                                sourceProvider: "USGS",
                                occurredAtIso: new Date(Number(f?.properties?.time || now.getTime())).toISOString(),
                                magnitude: Math.round(mag * 10) / 10,
                                magnitudeType: String(f?.properties?.magType || "Mw"),
                                depthKm: Math.round(Math.max(0, depthKm) * 10) / 10,
                                epicentralDistanceKm: epiKm,
                                hypocentralDistanceKm: hypoKm,
                                estimatedMmi: estMmi,
                                place: String(f?.properties?.place || "Chile").slice(0, 240),
                                lat: qLat,
                                lng: qLng,
                                impactLevel: postSeis ? "POST_SEISMIC_INSPECTION" : "MONITOR",
                                postSeismicChecklistRequired: postSeis,
                            },
                            { merge: true }
                        );
                    seismicPersisted += 1;
                }

                const arid = lat > -31.5;
                const effWind = gustMaxKph ?? windMaxKph ?? 0;
                const payloadWithoutSha = {
                    dateIso,
                    projectId,
                    tenantId,
                    coordinates: { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) },
                    elevationM,
                    dataOrigin: "MIXED",
                    weatherSummary: {
                        tempMinC,
                        tempMaxC,
                        windAvgKph: windMaxKph,
                        windMaxKph,
                        gustMaxKph,
                        windDirectionDeg,
                        rainMm,
                        snowCm,
                        uvMax,
                        shortwaveRadiationMjM2,
                        thunderstormMaxPct: null,
                        conditionText: "Captura Scheduler Diario",
                    },
                    airQualitySummary: null,
                    solarWindow: {
                        dateIso,
                        sunriseLocal: "--:--",
                        sunsetLocal: "--:--",
                        civilDawnLocal: "--:--",
                        civilDuskLocal: "--:--",
                        daylightHours: 12,
                        solarNoonElevationDeg: 0,
                        glareRiskMorningLocal: "--:--",
                        glareRiskEveningLocal: "--:--",
                    },
                    operationalGates: [
                        {
                            code: "CRANE_LIFT",
                            status: effWind >= 45 ? "NO_GO" : effWind >= 30 ? "ATTENTION" : "GO",
                            reasonCode: effWind >= 45 ? "CRANE_GUST_GE_45" : effWind >= 30 ? "CRANE_GUST_30_44" : "CRANE_NOMINAL",
                            detail: `Ráfaga máx ${effWind} km/h`,
                        },
                        {
                            code: "BLASTING",
                            status: effWind >= 100 || (snowCm ?? 0) > 0 ? "NO_GO" : effWind >= 60 ? "ATTENTION" : "GO",
                            reasonCode: "DS132_BLAST_SCHEDULED",
                            detail: `Condición tronadura registrada`,
                        },
                        {
                            code: "FIELD_CREW",
                            status: (uvMax ?? 0) >= 11 ? "NO_GO" : (uvMax ?? 0) >= 8 || (elevationM ?? 0) >= 3000 ? "ATTENTION" : "GO",
                            reasonCode: "LEY20096_DS594_DAILY",
                            detail: `UV máx ${uvMax ?? "--"}`,
                        },
                        {
                            code: "HAUL_ACCESS",
                            status: (snowCm ?? 0) >= 5 || (arid && (rainMm ?? 0) >= 10) ? "NO_GO" : (rainMm ?? 0) >= 5 ? "ATTENTION" : "GO",
                            reasonCode: "ACCESS_DAILY",
                            detail: `Lluvia ${rainMm ?? 0} mm · Nieve ${snowCm ?? 0} cm`,
                        },
                    ],
                    seismicEventsCount: seismicIds.length,
                    maxSeismicMagnitude: maxMw,
                    postSeismicTriggered,
                    seismicEventIds: seismicIds,
                    geologicalContext: {
                        nearestVolcanoName: "RNVV-Chile",
                        nearestVolcanoRegion: String(data.region || "Chile"),
                        nearestVolcanoDistanceKm: 0,
                        volcanoProximityAlert: false,
                        hydroBasinName: "Cuenca DGA Regional",
                        aridFlashFloodZone: arid,
                        landslideSusceptibility: elevationM !== null && elevationM >= 3000 ? "HIGH" : "MODERATE",
                        hipobariaDs594Active: elevationM !== null && elevationM >= 3000,
                        elevationM,
                        sourceCatalogs: ["SCHEDULER_DAILY_CL", "USGS_FDSN"],
                    },
                    capturedAtIso,
                    previousRecordSha256: AUDIT_GENESIS_PREV_HASH,
                };
                const recordSha256 = crypto
                    .createHash("sha256")
                    .update(JSON.stringify(canonicalizeAuditValue(payloadWithoutSha)), "utf8")
                    .digest("hex");

                await doc.ref.collection("environmental_history").doc(dateIso).set(
                    {
                        ...payloadWithoutSha,
                        recordSha256,
                    },
                    { merge: true }
                );
                persistedCount += 1;
            }
        } catch {
            // Continuar con siguiente faena sin detener el scheduler global
        }
    }

    return { scannedSites, persistedCount, seismicPersisted };
}

export const siteEnvironmentalHistoryCapture = onSchedule(
    {
        schedule: "30 6,23 * * *",
        timeZone: "America/Santiago",
        region: "southamerica-west1",
        maxInstances: 2,
        memory: "256MiB",
        timeoutSeconds: 180,
        retryCount: 3,
    },
    async () => {
        const result = await captureDailySiteEnvironmentalHistory(getDefaultFirestore());
        logger.info("MINREPORT siteEnvironmentalHistoryCapture ejecutado", result);
    }
);
